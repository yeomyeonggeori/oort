//! Attachments — the `attachment` table's every statement (ADR-0151 D1).
//!
//! Ported from Swift `Routes/AttachmentRoutes.swift` and the attachment half of
//! `Routes/MessageRoutes.swift` (`linkAttachments` :1320-1389, the projections
//! at :440-470 / :585-605 / :1015-1037). The wire is frozen: `docs/api/openapi.yaml`
//! already specifies these three operations and the `attachments` array on a
//! `Message`, so nothing here chooses a shape.
//!
//! ## Why the SQL is in this crate and not in the route module
//!
//! Same rule the rest of the tree follows: `momo-server` owns no SQL. But there
//! is a second reason specific to attachments — **the binding is part of the
//! message's own transaction.** `link_attachments_in_tx` runs between the
//! message insert and the broadcast, so a refused attachment rolls the message
//! back with it and the realtime payload describes the attachments the row
//! actually has. A route-level copy of these statements would be a second write
//! path onto `message` in all but name.
//!
//! ## The lifecycle, and where each transition is enforced
//!
//! ```text
//!  POST …/attachments/uploads      → pending   (create_pending_upload_in_tx)
//!  POST …/attachments/{id}/complete → complete | failed  (settle_upload_in_tx)
//!  POST …/messages { attachmentIds } → message_id set    (link_attachments_in_tx)
//! ```
//!
//! Four properties the DB — not the client — owns:
//!
//! 1. **Only the uploader can complete or bind.** Both statements scope on
//!    `uploader_member_id`, so a member who learns another's attachment id can
//!    neither finish it nor attach it to a message of their own.
//! 2. **An attachment binds to exactly one message.** `message_id IS NULL` is
//!    checked under `FOR UPDATE`, so two concurrent sends cannot both claim it.
//! 3. **Only `complete` rows of a live message are ever projected.** Every read
//!    filters `status = 'complete'`, so a pending or failed upload is invisible to
//!    history, to the send echo, and to the realtime rail alike — and a message
//!    that was deleted projects **no** attachments at all (rule 5).
//! 4. **A file no message carries is its uploader's alone to read.** The content
//!    route's load ([`load_readable_attachment_in_tx`]) requires a **live** message to
//!    carry the file (rule 5) *or* the reader to be the uploader of a file **no**
//!    message carries, so a draft in a composer tray — or one a scheduled message
//!    holds until its deadline — is not open to the channel before it is sent
//!    (ADR-0208 남는 위험 8, #4233).
//! 5. **A file a deleted message carried is nobody's to read or to see listed.**
//!    The tombstone keeps `message_id`, so the content load and every projection
//!    join the message and require it to be alive (`state <> 'deleted' AND
//!    deleted_at IS NULL` — both halves, like `LockedMessage::is_deleted`). The
//!    author, the uploader and a workspace admin are not exceptions: the refusal is
//!    the same flat 404 an unknown id gets (ADR-0151 증보 2, #4443). A message that
//!    is *hard*-deleted is a different case on purpose — `ON DELETE SET NULL` hands
//!    the file back as a draft (rule 4) and the reclaim sweep collects it
//!    ([`crate::attachment_reclaim`]).
//!
//! RLS FORCE (migration 017) is the tenant boundary underneath all of it: every
//! function here takes a connection whose `app.workspace_id` GUC was bound by
//! [`momo_db::with_tenant_tx`], and none of them sets it.

use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{DbError, PgConnection};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

/// The 100 MB ceiling. Agrees with `attachment_size_ck` (migration 017), Swift
/// `AttachmentRoutes.maximumSizeBytes`, and `momo_drive::MAX_ATTACHMENT_BYTES`.
pub const MAX_ATTACHMENT_BYTES: i64 = 100 * 1024 * 1024;

/// Swift `linkAttachments`' cap (:1327). A message with more than twenty files
/// is a client bug or an attempt to make one send do twenty row locks.
pub const MAX_ATTACHMENTS_PER_MESSAGE: usize = 20;

/// `name` / `mime` length ceiling — `attachment_name_ck` / `attachment_mime_ck`.
pub const ATTACHMENT_TEXT_MAX_CHARS: usize = 255;

/// One attachment row as the three routes project it (openapi `Attachment`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attachment {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub uploader_member_id: Uuid,
    pub message_id: Option<Uuid>,
    /// Drive's own identifier. **Never projected onto the wire** — the openapi
    /// `Attachment` schema has no field for it, and ADR-0151 D3 keeps archive
    /// identifiers server-side so the only way to the bytes is the content
    /// proxy.
    pub drive_file_id: Option<String>,
    pub name: String,
    pub mime: String,
    pub size_bytes: i64,
    pub status: String,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

/// The four fields a message carries about each of its attachments (openapi
/// `MessageAttachment`).
///
/// Deliberately not the whole row: `status` is always `complete` by
/// construction, `channelId` is the message's, and the uploader is the author.
/// Projecting them again would be three more chances to disagree.
///
/// `Deserialize` is here for one caller only — [`decode_paged_attachments`],
/// which reads the aggregate SQL built. That makes the SQL's key names and this
/// struct's one contract: rename `sizeBytes` on either side and the page
/// projection fails loudly at decode instead of quietly returning empty arrays.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MessageAttachment {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size_bytes: i64,
    /// The media summary (ADR-0151 증보 5 D5, #4673 for a video; 증보 9, #5469 for a photo or GIF):
    /// **only** on an attachment whose sender put a length and size (video) or a size (picture)
    /// on it (`PUT …/media`), so the key is absent for everything else — a document, and a
    /// photo or video from a client that does not declare one. A client that has never heard of
    /// the `image` kind drops the summary and keeps the attachment (`attachmentMediaFromWire`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media: Option<AttachmentMedia>,
}

/// The kind word of a video summary. A closed word, not a mime: the card draws a video the same
/// whichever container it came in.
pub const MEDIA_KIND_VIDEO: &str = "video";

/// The kind word of a still-picture summary (ADR-0151 증보 9): a photo or a GIF. One word for
/// every format the closed list holds, as for video.
pub const MEDIA_KIND_IMAGE: &str = "image";

/// What a message's attachment card learns about a file before it opens it (openapi
/// `AttachmentMedia`, ADR-0151 증보 5 D5 and 증보 9): a **video** (length, size, whether there is
/// a poster) or a **still picture** (size only). `kind` is the wire's discriminator.
///
/// **Never the poster itself.** `has_poster` says whether `GET …/poster` has something to
/// serve; the bytes ride that route alone — no projection, no realtime frame, no outbox row
/// carries them (`a_poster_is_never_in_a_payload`). The numbers are the sender's declaration,
/// checked for range only, so a client clamps what it draws from them. A picture has no length
/// and no poster, and says neither (`{kind, width, height}` and nothing else).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum AttachmentMedia {
    #[serde(rename_all = "camelCase")]
    Video {
        duration_ms: i64,
        width: i64,
        height: i64,
        has_poster: bool,
    },
    Image {
        width: i64,
        height: i64,
    },
}

impl AttachmentMedia {
    /// The wire's `kind` word of this summary.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Video { .. } => MEDIA_KIND_VIDEO,
            Self::Image { .. } => MEDIA_KIND_IMAGE,
        }
    }

    /// A summary from the (nullable) columns a `LEFT JOIN attachment_media` yields: `None` when
    /// the join found no row. **A row without a length is a still picture** (migration 178: the
    /// length is the one column that is null, and `width` is never null, so `width` is the
    /// presence signal).
    pub(crate) fn from_joined(
        duration_ms: Option<i32>,
        width: Option<i32>,
        height: Option<i32>,
        has_poster: bool,
    ) -> Option<Self> {
        let (width, height) = (i64::from(width?), i64::from(height?));
        Some(match duration_ms {
            Some(duration_ms) => Self::Video {
                duration_ms: i64::from(duration_ms),
                width,
                height,
                has_poster,
            },
            None => Self::Image { width, height },
        })
    }
}

/// Why an attachment name or mime was refused (Swift `validatedName` /
/// `validatedMime`, both 400).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum AttachmentSpecInvalid {
    #[error("attachment name is invalid")]
    Name,
    #[error("attachment mime is invalid")]
    Mime,
}

/// Trim and validate a file name.
///
/// The rejected characters are the path separators and NUL — not because the
/// name is ever used as a path here (it is not; Drive owns the layout), but
/// because it is echoed back to clients that *will* use it as a download
/// filename.
pub fn validate_attachment_name(raw: &str) -> Result<String, AttachmentSpecInvalid> {
    let value = raw.trim();
    if value.is_empty()
        || value.chars().count() > ATTACHMENT_TEXT_MAX_CHARS
        || value.contains('/')
        || value.contains('\\')
        || value.contains('\0')
    {
        return Err(AttachmentSpecInvalid::Name);
    }
    Ok(value.to_string())
}

/// Trim, lowercase and validate a media type against Swift's
/// `^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$` (`AttachmentRoutes.swift:465`).
///
/// Lowercasing is part of the contract, not a convenience: the stored value is
/// what `complete` compares Drive's report against, and a case difference would
/// fail a verification that should have passed.
pub fn validate_attachment_mime(raw: &str) -> Result<String, AttachmentSpecInvalid> {
    let value = raw.trim().to_lowercase();
    if value.is_empty() || value.chars().count() > ATTACHMENT_TEXT_MAX_CHARS {
        return Err(AttachmentSpecInvalid::Mime);
    }
    let token = |part: &str| {
        !part.is_empty()
            && part.bytes().all(|byte| {
                byte.is_ascii_lowercase()
                    || byte.is_ascii_digit()
                    || matches!(
                        byte,
                        b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-'
                    )
            })
    };
    let mut parts = value.splitn(2, '/');
    match (parts.next(), parts.next()) {
        (Some(kind), Some(subtype)) if token(kind) && token(subtype) => Ok(value),
        _ => Err(AttachmentSpecInvalid::Mime),
    }
}

const ATTACHMENT_COLS: &str = "id, channel_id, uploader_member_id, message_id, drive_file_id, \
     name, mime, size_bytes, status, created_at";

/// [`ATTACHMENT_COLS`] with the `a.` alias, for the statements that join `message`
/// (whose own `id`, `channel_id` and `created_at` would otherwise be ambiguous).
const ATTACHMENT_COLS_A: &str = "a.id, a.channel_id, a.uploader_member_id, a.message_id, \
     a.drive_file_id, a.name, a.mime, a.size_bytes, a.status, a.created_at";

fn decode_attachment(row: &sqlx::postgres::PgRow) -> Result<Attachment, sqlx::Error> {
    Ok(Attachment {
        id: row.try_get("id")?,
        channel_id: row.try_get("channel_id")?,
        uploader_member_id: row.try_get("uploader_member_id")?,
        message_id: row.try_get("message_id")?,
        drive_file_id: row.try_get("drive_file_id")?,
        name: row.try_get("name")?,
        mime: row.try_get("mime")?,
        size_bytes: row.try_get("size_bytes")?,
        status: row.try_get("status")?,
        created_at: row.try_get("created_at")?,
    })
}

/// The attachment surface's channel-membership predicate (Swift
/// `AttachmentRoutes.requireChannelMember`, :371-398).
///
/// **Stricter than [`crate::identity::is_channel_member`], and deliberately so.**
/// That one answers "is there a live membership row"; this one additionally
/// requires the channel to be unarchived, in the named workspace, and the member
/// to be `active` and not soft-deleted. Uploading into an archived channel, or
/// as a suspended member, is exactly the case the extra clauses close — and
/// widening the general predicate to match would change every other route's
/// authorization along with this one.
pub async fn is_attachment_channel_member(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS( \
           SELECT 1 \
             FROM channel c \
             JOIN membership ms ON ms.channel_id = c.id \
                               AND ms.member_id = $3 \
                               AND ms.left_at IS NULL \
             JOIN member m ON m.id = ms.member_id \
                          AND m.workspace_id = c.workspace_id \
                          AND m.status = 'active' \
                          AND m.deleted_at IS NULL \
            WHERE c.id = $2 \
              AND c.workspace_id = $1 \
              AND c.archived_at IS NULL)",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(exists)
}

/// Insert the `pending` row for a resumable session, with its audit record, in
/// the caller's transaction.
///
/// Called **after** the archive session exists, so the row can name the Drive
/// file it is waiting for from the moment it is written — and so a Drive failure
/// leaves no orphan row at all rather than one to reap.
#[allow(clippy::too_many_arguments)]
pub async fn create_pending_upload_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    uploader_member_id: Uuid,
    via_token_id: Option<Uuid>,
    drive_file_id: &str,
    name: &str,
    mime: &str,
    size_bytes: i64,
) -> Result<Uuid, DbError> {
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO attachment \
           (workspace_id, channel_id, uploader_member_id, drive_file_id, \
            name, mime, size_bytes, status) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending') \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(uploader_member_id)
    .bind(drive_file_id)
    .bind(name)
    .bind(mime)
    .bind(size_bytes)
    .fetch_one(&mut *conn)
    .await?;

    // **No file name in the detail** (ADR-0151 증보 2, #4443; schema v2). A name can
    // be a person's (`급여명세서.pdf`), the audit trail is read by admins and kept
    // longer than the file — the reclaim sweep deletes the row, and the name would
    // otherwise survive there as the last copy. The attachment id is the join key
    // while the row exists; mime and size are enough to reason about an upload
    // without knowing what it was called. A hash was rejected: a file name is short
    // and guessable, so an unkeyed hash is a dictionary away from the name, and a
    // keyed one is a new secret with a rotation problem.
    write_audit(
        &mut *conn,
        &AuditEntry::new(workspace_id, "attachment.upload_started")
            .by(uploader_member_id)
            .about_optional(None)
            .target("attachment", id)
            .via_token(via_token_id)
            .with_schema(
                "momo.attachment.upload_started.v2",
                json!({
                    "channel_id": channel_id.to_string(),
                    "mime": mime,
                    // A string, like Swift's detail dictionary: an int64 that
                    // round-trips through a JSON reader with a float type would
                    // lose precision at the top of the range.
                    "size_bytes": size_bytes.to_string(),
                }),
            ),
    )
    .await?;
    Ok(id)
}

/// Read one attachment **as its uploader**, optionally locked: the write-side
/// load (the `complete` route), where the attachment has to be the caller's own.
///
/// The uploader scope is required, not optional: there is no mode of this
/// function that reads someone else's attachment. Reading it *to see it* is a
/// different question with a different rule —
/// [`load_readable_attachment_in_tx`].
pub async fn load_attachment_in_tx(
    conn: &mut PgConnection,
    attachment_id: Uuid,
    channel_id: Uuid,
    uploader_member_id: Uuid,
    for_update: bool,
) -> Result<Option<Attachment>, DbError> {
    let lock = if for_update { " FOR UPDATE" } else { "" };
    let sql = format!(
        "SELECT {ATTACHMENT_COLS} FROM attachment \
          WHERE id = $1 AND channel_id = $2 AND uploader_member_id = $3{lock}"
    );
    let row = sqlx::query(&sql)
        .bind(attachment_id)
        .bind(channel_id)
        .bind(uploader_member_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_attachment)
        .transpose()
        .map_err(DbError::from)
}

/// Read one attachment on behalf of the member asking to **see** it — the
/// content route's load (ADR-0208 남는 위험 8, #4233).
///
/// **An attachment is readable when a message carries it, or when the reader is
/// the one who uploaded it.** `message_id IS NOT NULL` is "carried": a file a
/// message carries belongs to the conversation, and the channel-membership check
/// that precedes this call decides who the conversation is. A file **no** message
/// carries is a draft — in a composer tray, or held by a scheduled message until
/// its deadline (up to 120 days) — and it belongs to whoever is still writing the
/// message: its uploader reads it, and no one else does, a workspace owner
/// included. Before this narrowing every active member of the channel read a
/// completed draft the moment it finished uploading.
///
/// The uploader's own read is not a courtesy. The sender's pending row (the web's
/// `PendingRow`, the phone's optimistic echo) opens its attachment cards while the
/// send is still in flight, and the send is what carries them.
///
/// **A message that was deleted carries nothing** (ADR-0151 증보 2, #4443). The
/// soft delete leaves `message_id` on the file, so "carried" is not `message_id IS
/// NOT NULL` alone: the message has to be alive too (`state <> 'deleted' AND
/// deleted_at IS NULL`). The uploader is **not** an exception to that — her own
/// delete is what ended the conversation's claim on the file, and a deleted
/// message is not a draft she is still writing. Neither is a workspace admin. The
/// two branches are separate `AND` groups on purpose: `(carried AND alive) OR
/// uploader` would hand a deleted message's file back to its uploader.
///
/// A refusal is an absent row, so the caller answers the same flat 404 it gives an
/// id that never existed and the route is no oracle for other people's drafts —
/// or for deleted messages.
/// `status` is deliberately **not** filtered here: whether the file is `complete`
/// is the caller's answer to give (`pending` and `failed` are not content for
/// anyone, their uploader included).
pub async fn load_readable_attachment_in_tx(
    conn: &mut PgConnection,
    attachment_id: Uuid,
    channel_id: Uuid,
    reader_member_id: Uuid,
) -> Result<Option<Attachment>, DbError> {
    let sql = format!(
        "SELECT {ATTACHMENT_COLS_A} FROM attachment a \
           LEFT JOIN message m ON m.workspace_id = a.workspace_id AND m.id = a.message_id \
          WHERE a.id = $1 AND a.channel_id = $2 \
            AND ( (a.message_id IS NOT NULL AND m.state <> 'deleted' AND m.deleted_at IS NULL) \
               OR (a.message_id IS NULL AND a.uploader_member_id = $3 \
                   AND NOT EXISTS (SELECT 1 FROM file_vault_original v \
                                    WHERE v.workspace_id = a.workspace_id \
                                      AND v.attachment_id = a.id)) )"
    );
    let row = sqlx::query(&sql)
        .bind(attachment_id)
        .bind(channel_id)
        .bind(reader_member_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_attachment)
        .transpose()
        .map_err(DbError::from)
}

/// Read one attachment that a report holds (ADR-0241 D3, #8175). **Whoever calls it has checked that a case the reader may see
/// holds this very file.** Neither their seat in the room nor whether the message is still there counts: a file stays with its
/// case until the case is emptied.
///
/// A channel that is confidential now gives up no file, not even by its name (ADR-0231 D5), whatever it was when the message was
/// reported.
pub(crate) async fn load_reported_attachment_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    attachment_id: Uuid,
) -> Result<Option<Attachment>, DbError> {
    Ok(
        reported_attachments_in_tx(conn, workspace_id, &[attachment_id])
            .await?
            .pop(),
    )
}

/// [`load_reported_attachment_in_tx`] for all the files of a case. Files that never finished uploading are left out.
pub async fn reported_attachments_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    attachment_ids: &[Uuid],
) -> Result<Vec<Attachment>, DbError> {
    let sql = format!(
        "SELECT {ATTACHMENT_COLS_A} FROM attachment a \
          WHERE a.workspace_id = $1 AND a.id = ANY ($2) AND a.status = 'complete' \
            AND NOT EXISTS (SELECT 1 FROM channel_file_policy fp \
                             WHERE fp.workspace_id = a.workspace_id AND fp.channel_id = a.channel_id \
                               AND fp.is_confidential) \
          ORDER BY a.created_at, a.id"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(attachment_ids)
        .fetch_all(&mut *conn)
        .await?;
    rows.iter()
        .map(decode_attachment)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

/// Move a pending row to `complete` or `failed`, recording what Drive reported
/// against what was declared.
///
/// On `complete`, `size_bytes` is overwritten with the archive's measured
/// length — the create-time declaration is a hint, not the row's source of
/// truth. A `failed` row keeps the declaration so the audit trail still names
/// what was promised.
///
/// **The `failed` write is not a rollback.** Swift commits the transition and
/// *then* answers 409 (`AttachmentRoutes.swift:206-208`), so a mismatch leaves a
/// durable, audited record of the divergence rather than a row that stays
/// `pending` forever and a client that was told "no" with nothing to show for
/// it. This function reproduces that: the caller commits, then decides the
/// status code from `matched`.
#[allow(clippy::too_many_arguments)]
pub async fn settle_upload_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    attachment_id: Uuid,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
    matched: bool,
    expected: (&str, i64),
    actual: (&str, i64),
    sha256: Option<[u8; 32]>,
) -> Result<(), DbError> {
    let status = if matched { "complete" } else { "failed" };
    if matched {
        sqlx::query(
            "UPDATE attachment SET status = $2, size_bytes = $3, content_sha256 = $4 \
              WHERE id = $1 AND status = 'pending'",
        )
        .bind(attachment_id)
        .bind(status)
        .bind(actual.1)
        .bind(sha256.as_ref().map(|bytes| bytes.as_slice()))
        .execute(&mut *conn)
        .await?;
    } else {
        sqlx::query("UPDATE attachment SET status = $2 WHERE id = $1 AND status = 'pending'")
            .bind(attachment_id)
            .bind(status)
            .execute(&mut *conn)
            .await?;
    }

    let action = if matched {
        "attachment.upload_completed"
    } else {
        "attachment.upload_failed"
    };
    write_audit(
        &mut *conn,
        &AuditEntry::new(workspace_id, action)
            .by(actor_member_id)
            .about_optional(None)
            .target("attachment", attachment_id)
            .via_token(via_token_id)
            .with_schema(
                &format!("momo.{action}.v1"),
                json!({
                    "channel_id": channel_id.to_string(),
                    "expected_mime": expected.0,
                    "actual_mime": actual.0,
                    "expected_size_bytes": expected.1.to_string(),
                    "actual_size_bytes": actual.1.to_string(),
                }),
            ),
    )
    .await?;
    Ok(())
}

/// Why an `attachmentIds` binding was refused (Swift `linkAttachments`).
///
/// One variant per Swift `throw`, because the route's status table is keyed on
/// them and a merged variant would merge two statuses — notably the two 403s,
/// which say different things to a client that is debugging.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum AttachmentLinkRejected {
    #[error("attachmentIds must not contain duplicates")]
    Duplicate,
    #[error("attachmentIds must contain at most 20 items")]
    TooMany,
    #[error("attachment not found")]
    NotFound,
    #[error("attachment upload is not complete")]
    NotComplete,
    #[error("attachment belongs to another uploader")]
    ForeignUploader,
    #[error("attachment belongs to another channel")]
    ForeignChannel,
    #[error("attachment is already linked")]
    AlreadyLinked,
}

/// Bind completed attachments to a freshly inserted message, in that message's
/// own transaction (Swift `MessageRoutes.linkAttachments`, :1320-1389).
///
/// A rejection travels in the `Ok` half; the **caller must roll back**, because
/// every refusal here has to take the message with it. Swift gets this by
/// throwing out of the transaction closure; the message it refused is never
/// sent, which is the only honest outcome — a message that shipped without the
/// file its author attached is worse than one that failed to send.
///
/// The row lock is what makes rule 2 of the module docs true: `FOR UPDATE`
/// precedes the `message_id IS NULL` check, so of two concurrent sends naming
/// the same attachment exactly one commits and the other is told
/// [`AttachmentLinkRejected::AlreadyLinked`].
/// The two refusals a binding can make **before touching the database**: a
/// duplicate id, and more ids than one message may carry.
///
/// Separated from [`link_attachments_in_tx`] so both are assertable without a
/// connection, and so the ordering is visible: a 21-id request is refused before
/// it takes twenty row locks, and a list naming the same attachment twice is
/// refused before the first lock — which matters, because the second occurrence
/// would otherwise be told the attachment is "already linked" by the request
/// that was linking it.
pub fn validate_attachment_id_list(ids: &[Uuid]) -> Result<(), AttachmentLinkRejected> {
    if ids.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        return Err(AttachmentLinkRejected::TooMany);
    }
    let mut seen = std::collections::HashSet::with_capacity(ids.len());
    if !ids.iter().all(|id| seen.insert(*id)) {
        return Err(AttachmentLinkRejected::Duplicate);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn link_attachments_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    message_id: Uuid,
    message_seq: i64,
    uploader_member_id: Uuid,
    via_token_id: Option<Uuid>,
    attachment_ids: &[Uuid],
) -> Result<Result<(), AttachmentLinkRejected>, DbError> {
    link_attachments_in_tx_inner(
        conn,
        workspace_id,
        channel_id,
        message_id,
        message_seq,
        uploader_member_id,
        via_token_id,
        attachment_ids,
        false,
    )
    .await
}

/// REST message send variant of [`link_attachments_in_tx`] (runs on the `momo_app` pool) that
/// additionally refuses any attachment already published (or tombstoned) in `file_vault_original`
/// so a vault original can never be hijacked or resurrected into a chat message (#6702).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn link_attachments_for_message_send_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    message_id: Uuid,
    message_seq: i64,
    uploader_member_id: Uuid,
    via_token_id: Option<Uuid>,
    attachment_ids: &[Uuid],
) -> Result<Result<(), AttachmentLinkRejected>, DbError> {
    link_attachments_in_tx_inner(
        conn,
        workspace_id,
        channel_id,
        message_id,
        message_seq,
        uploader_member_id,
        via_token_id,
        attachment_ids,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn link_attachments_in_tx_inner(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    message_id: Uuid,
    message_seq: i64,
    uploader_member_id: Uuid,
    via_token_id: Option<Uuid>,
    attachment_ids: &[Uuid],
    forbid_vault_originals: bool,
) -> Result<Result<(), AttachmentLinkRejected>, DbError> {
    if let Err(rejected) = validate_attachment_id_list(attachment_ids) {
        return Ok(Err(rejected));
    }

    for attachment_id in attachment_ids {
        let row = sqlx::query(
            "SELECT status, uploader_member_id, channel_id, message_id \
               FROM attachment WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
        )
        .bind(attachment_id)
        .bind(workspace_id)
        .fetch_optional(&mut *conn)
        .await?;
        // An id in another tenant is "not found" — the same answer as an id that never existed,
        // so a sender cannot probe for attachments outside their workspace. Two layers say so:
        // RLS hides the row from the api's non-bypass role, and the `workspace_id` condition above
        // does the same for a BYPASSRLS caller (the agent-worker's picture answer, ADR-0151 증보 8
        // L1), which RLS does not bind.
        let Some(row) = row else {
            return Ok(Err(AttachmentLinkRejected::NotFound));
        };
        let status: String = row.try_get("status").map_err(DbError::from)?;
        let uploader: Uuid = row.try_get("uploader_member_id").map_err(DbError::from)?;
        let attachment_channel: Uuid = row.try_get("channel_id").map_err(DbError::from)?;
        let existing_message: Option<Uuid> = row.try_get("message_id").map_err(DbError::from)?;

        if status != "complete" {
            return Ok(Err(AttachmentLinkRejected::NotComplete));
        }
        if uploader != uploader_member_id {
            return Ok(Err(AttachmentLinkRejected::ForeignUploader));
        }
        if attachment_channel != channel_id {
            return Ok(Err(AttachmentLinkRejected::ForeignChannel));
        }
        if existing_message.is_some() {
            return Ok(Err(AttachmentLinkRejected::AlreadyLinked));
        }
        if forbid_vault_originals {
            let is_vault_original: bool = sqlx::query_scalar(
                "SELECT EXISTS ( \
                   SELECT 1 FROM file_vault_original \
                    WHERE workspace_id = $1 AND attachment_id = $2 \
                 )",
            )
            .bind(workspace_id)
            .bind(attachment_id)
            .fetch_one(&mut *conn)
            .await?;
            if is_vault_original {
                return Ok(Err(AttachmentLinkRejected::AlreadyLinked));
            }
        }

        // The message's `seq` rides the same UPDATE (ADR-0151 증보 11 VD9): the channel's media list
        // orders by it, and `message.seq` never changes, so the copy cannot drift. Order only — the
        // list reads the seq it answers with off the joined message row.
        sqlx::query(
            "UPDATE attachment SET message_id = $2, message_seq = $4 \
              WHERE id = $1 AND workspace_id = $3",
        )
        .bind(attachment_id)
        .bind(message_id)
        .bind(workspace_id)
        .bind(message_seq)
        .execute(&mut *conn)
        .await?;
        write_audit(
            &mut *conn,
            &AuditEntry::new(workspace_id, "attachment.message_linked")
                .by(uploader_member_id)
                .about_optional(None)
                .target("attachment", *attachment_id)
                .via_token(via_token_id)
                .with_schema(
                    "momo.attachment.message_linked.v1",
                    json!({
                        "channel_id": channel_id.to_string(),
                        "message_id": message_id.to_string(),
                    }),
                ),
        )
        .await?;
    }
    Ok(Ok(()))
}

/// The `attachments` projection for one message, ordered oldest-first.
///
/// `status = 'complete'` is the filter that makes the array safe to hand to a
/// client: a `pending` row names a file that may never arrive, and a `failed`
/// one names bytes that did not match what was declared.
///
/// **A deleted message projects nothing** (ADR-0151 증보 2, #4443): the join to
/// `message` requires it alive. The case that reaches this on a tombstone is the
/// idempotent replay of a send whose message was deleted afterwards — the replay
/// echoes the stored row, and the file cards it used to carry must not come back.
pub async fn message_attachments_in_tx(
    conn: &mut PgConnection,
    message_id: Uuid,
) -> Result<Vec<MessageAttachment>, DbError> {
    // The media summary (a video's, or a picture's: a row without a length) rides the same
    // statement (`LEFT JOIN attachment_media`): one read, one snapshot, and the poster's bytes are
    // not in the select list (`a_poster_is_never_in_a_payload`).
    let rows = sqlx::query(
        "SELECT a.id, a.name, a.mime, a.size_bytes, \
                am.duration_ms AS media_duration_ms, am.width AS media_width, \
                am.height AS media_height, (am.poster_mime IS NOT NULL) AS media_has_poster \
           FROM attachment a \
           JOIN message m ON m.workspace_id = a.workspace_id AND m.id = a.message_id \
           LEFT JOIN attachment_media am \
                  ON am.workspace_id = a.workspace_id AND am.attachment_id = a.id \
          WHERE a.message_id = $1 AND a.status = 'complete' \
            AND m.state <> 'deleted' AND m.deleted_at IS NULL \
          ORDER BY a.created_at ASC, a.id ASC",
    )
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(MessageAttachment {
                id: row.try_get::<Uuid, _>("id")?.to_string(),
                name: row.try_get("name")?,
                mime: row.try_get("mime")?,
                size_bytes: row.try_get("size_bytes")?,
                media: AttachmentMedia::from_joined(
                    row.try_get("media_duration_ms")?,
                    row.try_get("media_width")?,
                    row.try_get("media_height")?,
                    row.try_get("media_has_poster")?,
                ),
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()
        .map_err(DbError::from)
}

/// [`message_attachments_in_tx`] **without** the video summary: the same rows (complete, on a live
/// message, oldest first) and the same four keys, read from `attachment` and `message` alone.
///
/// For the agent-worker's answer (ADR-0151 증보 8 W9, #5371). The worker's database role holds nothing on
/// `attachment_media` (the `attachment-media-lockdown` keeps every tenant's video frames from the BYPASSRLS
/// roles), and a statement that names the table fails for a role without the privilege **whether or not a row
/// matches**, so the worker cannot run the projection above. A picture the worker wrote is never a video: the
/// route stores a re-encoded png or jpeg, and an `attachment_media` row is only ever written by `PUT …/media`
/// for the uploader's own video. So no `media` summary is lost, and the key stays absent exactly as it is for
/// every photo.
pub async fn message_attachments_without_media_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<Vec<MessageAttachment>, DbError> {
    // The caller is the agent-worker's role, which skips RLS (BYPASSRLS): the workspace is asked for
    // in the statement itself, like `link_attachments_in_tx` does for the same reason (review L-2). A
    // message id of another tenant reads nothing here.
    let rows = sqlx::query(
        "SELECT a.id, a.name, a.mime, a.size_bytes \
           FROM attachment a \
           JOIN message m ON m.workspace_id = a.workspace_id AND m.id = a.message_id \
          WHERE a.workspace_id = $2 AND m.workspace_id = $2 \
            AND a.message_id = $1 AND a.status = 'complete' \
            AND m.state <> 'deleted' AND m.deleted_at IS NULL \
          ORDER BY a.created_at ASC, a.id ASC",
    )
    .bind(message_id)
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(MessageAttachment {
                id: row.try_get::<Uuid, _>("id")?.to_string(),
                name: row.try_get("name")?,
                mime: row.try_get("mime")?,
                size_bytes: row.try_get("size_bytes")?,
                media: None,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()
        .map_err(DbError::from)
}

/// The default page of the channel media list (ADR-0151 증보 11 VD7): three columns of twenty rows.
pub const CHANNEL_MEDIA_PAGE_DEFAULT: i64 = 60;

/// The largest page of the channel media list (VD7). A larger `limit` is brought down to this, not
/// refused.
pub const CHANNEL_MEDIA_PAGE_MAX: i64 = 100;

/// How far the first page's `total` counts (VD8). Past it the answer is this number and `totalCapped`.
pub const CHANNEL_MEDIA_TOTAL_CAP: i64 = 5000;

/// VD7: a `limit` the list cannot use is brought into 1..=100, never refused — absent or not a number is
/// the default, below 1 is 1, above the ceiling is the ceiling.
pub fn clamp_channel_media_limit(raw: Option<&str>) -> i64 {
    let Some(raw) = raw.map(str::trim) else {
        return CHANNEL_MEDIA_PAGE_DEFAULT;
    };
    match raw.parse::<i64>() {
        Ok(number) => number.clamp(1, CHANNEL_MEDIA_PAGE_MAX),
        // A whole number the 64-bit range cannot hold is still a number, and still above or below
        // the range: it is brought to the ceiling or to 1, not read as "not a number".
        Err(_) => match raw.strip_prefix(['+', '-']) {
            Some(digits) if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) => {
                if raw.starts_with('-') {
                    1
                } else {
                    CHANNEL_MEDIA_PAGE_MAX
                }
            }
            _ if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) => {
                CHANNEL_MEDIA_PAGE_MAX
            }
            _ => CHANNEL_MEDIA_PAGE_DEFAULT,
        },
    }
}

/// One line of the channel media list (ADR-0151 증보 11 VD5): the attachment exactly as a message
/// carries it, and the five facts of the message that carries it. The `seq` and the time are the
/// **joined message row's** — never the copy on `attachment`, which only orders.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelMediaItem {
    pub attachment: MessageAttachment,
    pub message_id: Uuid,
    pub message_seq: i64,
    pub author_member_id: Uuid,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub root_id: Option<Uuid>,
}

/// One page of the channel media list. `next` is the place of the page's last line (its ordering
/// seq and id) when another line exists; `None` is the end.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelMediaPage {
    pub items: Vec<ChannelMediaItem>,
    pub next: Option<(i64, Uuid)>,
}

/// The rows the channel media list reads and counts (ADR-0151 증보 11 VD3 · VD4), shared by the page
/// and the count so the two are one condition (VI3).
///
/// - **Through `message`, in the same statement**: the join is what puts the `message` read policy
///   (`dm_leave_history_floor`, ADR-0177 D17) on every line — a file below the requester's floor has
///   no readable message and drops out. No floor value is compared here by hand.
/// - **Carried by a live message, complete**: the same condition the message projections use
///   ([`message_attachments_in_tx`], [`PAGED_ATTACHMENT_JOIN`]). A file no message carries (a draft, a
///   file a scheduled message holds) is in nobody's list, its uploader's included.
/// - **This channel**, on the file and on the message.
/// - **A picture or a video**: `image/` but not `image/svg`, or `video/` — the client core's rule.
///   The status, seq and mime conditions repeat the partial index's predicate
///   (`attachment_channel_media_seq_idx`) word for word, as literals, so the planner can use it.
///
/// **The message is read per line, from the attachment side** (`CROSS JOIN LATERAL … OFFSET 0`). The
/// `OFFSET 0` keeps the subquery from being pulled up into a plain join: the planner estimates the
/// `message` read policies as very selective, and with a plain join it drives from `message` — every
/// message of the conversation, then a sort — which is the walk a sparse conversation must not pay
/// (measured on a real database: 10,000 messages read for three pictures). From the attachment side the
/// page is the new index in order, one primary-key probe per line, and no sort.
const CHANNEL_MEDIA_SOURCE: &str = "FROM attachment a \
       CROSS JOIN LATERAL ( \
         SELECT mm.id, mm.seq, mm.author_member_id, mm.created_at, mm.root_id \
           FROM message mm \
          WHERE mm.workspace_id = a.workspace_id AND mm.id = a.message_id \
            AND mm.channel_id = a.channel_id \
            AND mm.state <> 'deleted' AND mm.deleted_at IS NULL \
         OFFSET 0) m";

/// The `WHERE` half of [`CHANNEL_MEDIA_SOURCE`] (`$1` = the channel).
const CHANNEL_MEDIA_WHERE: &str = "a.channel_id = $1 \
       AND a.message_seq IS NOT NULL \
       AND a.status = 'complete' \
       AND (a.mime LIKE 'image/%' OR a.mime LIKE 'video/%') \
       AND a.mime NOT LIKE 'image/svg%'";

/// Keep the planner off sequential scans for the rest of this transaction (`SET LOCAL`, so it is gone at
/// commit or rollback and a pooler cannot carry it over). The list and its count must read the partial
/// index `attachment_channel_media_seq_idx` and the joined message by its key: the planner's row
/// estimate for one conversation is low (the workspace and channel conditions are estimated as if they
/// were independent), and on a small or freshly loaded table that makes a walk of the whole table look
/// cheapest — measured as a sequential scan of `attachment` under the count. It only raises the cost of
/// a sequential scan; a plan that has no other way still runs. The caller is the read-only snapshot
/// transaction of the list route, and so is the plan test (the plan it reads is the plan that runs).
pub async fn keep_media_list_off_sequential_scans_in_tx(
    conn: &mut PgConnection,
) -> Result<(), DbError> {
    sqlx::query("SET LOCAL enable_seqscan = off")
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// The statement of one page ([`list_channel_media_in_tx`]): `$1` = the channel, `$2` = the page's
/// size plus one, and `$3`, `$4` = the place to continue after when `after` is set. The function
/// runs exactly this text; it is public so the plan of the statement that really runs can be read.
pub fn channel_media_list_sql(after: bool) -> String {
    let after_clause = if after {
        "AND (a.message_seq, a.id) < ($3, $4)"
    } else {
        ""
    };
    format!(
        "SELECT a.id, a.name, a.mime, a.size_bytes, a.message_seq AS order_seq, \
                am.duration_ms AS media_duration_ms, am.width AS media_width, \
                am.height AS media_height, (am.poster_mime IS NOT NULL) AS media_has_poster, \
                m.id AS message_id, m.seq AS message_seq, m.author_member_id, \
                m.created_at AS message_created_at, m.root_id \
           {CHANNEL_MEDIA_SOURCE} \
           LEFT JOIN attachment_media am \
                  ON am.workspace_id = a.workspace_id AND am.attachment_id = a.id \
          WHERE {CHANNEL_MEDIA_WHERE} {after_clause} \
          ORDER BY {CHANNEL_MEDIA_ORDER} \
          LIMIT $2"
    )
}

/// The statement of the first page's count ([`count_channel_media_in_tx`]): `$1` = the channel,
/// `$2` = the cap plus one. The inner `LIMIT` has the **list's own order** in front of it, so the
/// planner reads the partial index in order and stops at the cap; without an order it may choose a
/// walk of the whole table that merely stops early (measured: a sequential scan of `attachment`).
/// Public for the same reason as [`channel_media_list_sql`].
pub fn channel_media_count_sql() -> String {
    format!(
        "SELECT count(*) FROM ( \
           SELECT 1 {CHANNEL_MEDIA_SOURCE} WHERE {CHANNEL_MEDIA_WHERE} \
            ORDER BY {CHANNEL_MEDIA_ORDER} LIMIT $2 \
         ) capped"
    )
}

/// The list's order, newest message first, ties broken by the attachment id (VD6). It is the order of
/// the partial index `attachment_channel_media_seq_idx`.
const CHANNEL_MEDIA_ORDER: &str = "a.message_seq DESC, a.id DESC";

/// One page of a channel's pictures and videos, newest message first (ADR-0151 증보 11 VD6:
/// (seq, id) descending), in the caller's tenant transaction.
///
/// **The caller has already judged the reader** ([`is_attachment_channel_member`], the content route's
/// predicate) in the same transaction. `after` is a place only: whatever it names, every line still
/// passes [`CHANNEL_MEDIA_WHERE`] and the `message` read policy (VI7). One line more than the page is
/// read so whether there is a next page is a fact, not a guess. Reads only; the poster's bytes are not
/// in the select list.
pub async fn list_channel_media_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    after: Option<(i64, Uuid)>,
    limit: i64,
) -> Result<ChannelMediaPage, DbError> {
    let limit = limit.clamp(1, CHANNEL_MEDIA_PAGE_MAX);
    let sql = channel_media_list_sql(after.is_some());
    let mut query = sqlx::query(&sql).bind(channel_id).bind(limit + 1);
    if let Some((seq, id)) = after {
        query = query.bind(seq).bind(id);
    }
    let rows = query.fetch_all(&mut *conn).await?;
    let mut items = Vec::with_capacity(rows.len());
    let mut places = Vec::with_capacity(rows.len());
    for row in &rows {
        let id: Uuid = row.try_get("id")?;
        places.push((row.try_get::<i64, _>("order_seq")?, id));
        items.push(ChannelMediaItem {
            attachment: MessageAttachment {
                id: id.to_string(),
                name: row.try_get("name")?,
                mime: row.try_get("mime")?,
                size_bytes: row.try_get("size_bytes")?,
                media: AttachmentMedia::from_joined(
                    row.try_get("media_duration_ms")?,
                    row.try_get("media_width")?,
                    row.try_get("media_height")?,
                    row.try_get("media_has_poster")?,
                ),
            },
            message_id: row.try_get("message_id")?,
            message_seq: row.try_get("message_seq")?,
            author_member_id: row.try_get("author_member_id")?,
            created_at: row.try_get("message_created_at")?,
            root_id: row.try_get("root_id")?,
        });
    }
    let page = usize::try_from(limit).unwrap_or(usize::MAX);
    let next = if items.len() > page {
        items.truncate(page);
        places.get(page - 1).copied()
    } else {
        None
    };
    Ok(ChannelMediaPage { items, next })
}

/// How many lines [`list_channel_media_in_tx`] would read to the end, counted with the same
/// condition in the caller's transaction (ADR-0151 증보 11 VD8 · VI3), up to
/// [`CHANNEL_MEDIA_TOTAL_CAP`]: `(count, capped)`. Nothing is kept between requests — every reader's
/// floor is different, so there is no count to keep.
pub async fn count_channel_media_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<(i64, bool), DbError> {
    let counted: i64 = sqlx::query_scalar(&channel_media_count_sql())
        .bind(channel_id)
        .bind(CHANNEL_MEDIA_TOTAL_CAP + 1)
        .fetch_one(&mut *conn)
        .await?;
    Ok(if counted > CHANNEL_MEDIA_TOTAL_CAP {
        (CHANNEL_MEDIA_TOTAL_CAP, true)
    } else {
        (counted, false)
    })
}

/// The `LEFT JOIN LATERAL` that carries the same projection through a **page**
/// of messages (Swift `MessageRoutes.swift:455-470`).
///
/// One statement per page whether it holds no attachments or a hundred — the
/// same reasoning as the quote join: reading ids off the rows and then fetching
/// per message would cost one round trip per attached message, and would read
/// them under a different snapshot than the page.
///
/// **A tombstone row carries no attachments** (ADR-0151 증보 2, #4443): the page
/// keeps deleted messages visible (so a reconnecting client converges on the
/// deletion), but `m.state <> 'deleted' AND m.deleted_at IS NULL` here is what
/// stops the row from listing the file names, sizes and ids of what its author
/// removed. The aggregate is then `NULL`, which [`decode_paged_attachments`] reads
/// as "none" and the DTO omits.
///
/// **The media summary rides the same aggregate** (ADR-0151 증보 5 D5, #4673; 증보 9, #5469): an
/// attachment with an `attachment_media` row gets a `media` object — a video's (`kind`,
/// `durationMs`, `width`, `height`, `hasPoster`) or, **when the row has no length** (a still
/// picture, migration 178), a picture's (`kind`, `width`, `height`) — and every other attachment
/// keeps the four keys it always had. `hasPoster` is read off `poster_mime`, **not** the bytes:
/// this statement never names the poster's bytes, so no page can carry them, and the team AI's
/// read role (which may not read that column) can run it. Every column named here is one that
/// role may read, which is why the picture's kind is `duration_ms IS NULL` and not a new column.
pub(crate) const PAGED_ATTACHMENT_JOIN: &str = "LEFT JOIN LATERAL ( \
       SELECT jsonb_agg( \
                jsonb_build_object( \
                  'id', a.id::text, 'name', a.name, 'mime', a.mime, \
                  'sizeBytes', a.size_bytes \
                ) || CASE WHEN am.attachment_id IS NULL THEN '{}'::jsonb \
                          WHEN am.duration_ms IS NULL THEN jsonb_build_object('media', \
                                 jsonb_build_object('kind', 'image', \
                                   'width', am.width, 'height', am.height)) \
                          ELSE jsonb_build_object('media', jsonb_build_object( \
                                 'kind', 'video', 'durationMs', am.duration_ms, \
                                 'width', am.width, 'height', am.height, \
                                 'hasPoster', am.poster_mime IS NOT NULL)) END \
                ORDER BY a.created_at ASC, a.id ASC \
              ) AS items \
         FROM attachment a \
         LEFT JOIN attachment_media am \
                ON am.workspace_id = a.workspace_id AND am.attachment_id = a.id \
        WHERE a.message_id = m.id AND a.status = 'complete' \
          AND m.state <> 'deleted' AND m.deleted_at IS NULL \
     ) att ON true";

/// The column the join above contributes, aliased for [`decode_paged_attachments`].
pub(crate) const PAGED_ATTACHMENT_COL: &str = "att.items AS attachments_json";

/// Decode the lateral join's aggregate. `NULL` (no attachments) and `[]` both
/// become an empty vector, which the DTO then omits.
pub(crate) fn decode_paged_attachments(
    row: &sqlx::postgres::PgRow,
) -> Result<Vec<MessageAttachment>, sqlx::Error> {
    let items: Option<serde_json::Value> = row.try_get("attachments_json")?;
    let Some(items) = items else {
        return Ok(Vec::new());
    };
    serde_json::from_value::<Vec<MessageAttachment>>(items)
        .map_err(|error| sqlx::Error::Decode(Box::new(error)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_media_list_limit_is_brought_into_range_whatever_its_size() {
        for (raw, want) in [
            (None, 60),
            (Some("abc"), 60),
            (Some(""), 60),
            (Some("1.5"), 60),
            (Some("-"), 60),
            (Some("0"), 1),
            (Some("-3"), 1),
            (Some("7"), 7),
            (Some(" 25 "), 25),
            (Some("101"), 100),
            (Some("9223372036854775807"), 100),
            // whole numbers the 64-bit range cannot hold are still above / below the range
            (Some("9223372036854775808"), 100),
            (Some("+99999999999999999999999"), 100),
            (Some("-9223372036854775809"), 1),
        ] {
            assert_eq!(clamp_channel_media_limit(raw), want, "{raw:?}");
        }
    }

    #[test]
    fn a_name_is_trimmed_and_kept_off_the_filesystem() {
        assert_eq!(
            validate_attachment_name("  보고서.pdf "),
            Ok("보고서.pdf".into())
        );
        for bad in ["", "   ", "a/b.txt", "a\\b.txt", "a\0b"] {
            assert_eq!(
                validate_attachment_name(bad),
                Err(AttachmentSpecInvalid::Name),
                "{bad:?}"
            );
        }
        // The ceiling counts characters, not bytes — a 255-character Korean
        // filename is legal and a 256-character ASCII one is not.
        assert!(validate_attachment_name(&"가".repeat(255)).is_ok());
        assert!(validate_attachment_name(&"a".repeat(256)).is_err());
    }

    #[test]
    fn a_mime_is_lowercased_because_the_stored_value_is_what_drive_is_compared_against() {
        assert_eq!(
            validate_attachment_mime(" IMAGE/PNG "),
            Ok("image/png".into())
        );
        assert_eq!(
            validate_attachment_mime("application/vnd.ms-excel"),
            Ok("application/vnd.ms-excel".into())
        );
        for bad in [
            "",
            "image",
            "image/",
            "/png",
            "image/png; charset=utf-8",
            "image png",
            "image/p*g",
            "image/png/extra",
        ] {
            assert_eq!(
                validate_attachment_mime(bad),
                Err(AttachmentSpecInvalid::Mime),
                "{bad:?}"
            );
        }
    }

    /// The wire keys are camelCase (#1040 규율) and `sizeBytes` is the one that
    /// differs from the column name — a rename here silently empties every file
    /// card in the client.
    #[test]
    fn the_message_attachment_wire_keys_are_camel_case() {
        let json = serde_json::to_value(MessageAttachment {
            id: "11111111-1111-1111-1111-111111111111".into(),
            name: "보고서.pdf".into(),
            mime: "application/pdf".into(),
            size_bytes: 1234,
            media: None,
        })
        .expect("serialize");
        assert_eq!(json["sizeBytes"], 1234);
        assert_eq!(json["name"], "보고서.pdf");
        assert!(json.get("size_bytes").is_none(), "{json}");
        assert!(
            json.get("driveFileId").is_none() && json.get("status").is_none(),
            "an archive identifier must never reach a client: {json}"
        );
    }

    /// ADR-0151 증보 5 D5: the video summary is five camel-case keys, absent when the attachment
    /// has none, and the four keys a page row had before it still decode (a page written by an
    /// older server, a fixture).
    #[test]
    fn the_media_summary_has_five_camel_case_keys_and_is_absent_without_media() {
        let attachment = |media| MessageAttachment {
            id: "11111111-1111-1111-1111-111111111111".into(),
            name: "clip.mp4".into(),
            mime: "video/mp4".into(),
            size_bytes: 2048,
            media,
        };
        let with = serde_json::to_value(attachment(Some(AttachmentMedia::Video {
            duration_ms: 4200,
            width: 1280,
            height: 720,
            has_poster: true,
        })))
        .expect("serialize");
        assert_eq!(
            with["media"],
            json!({
                "kind": "video", "durationMs": 4200, "width": 1280, "height": 720,
                "hasPoster": true
            })
        );
        assert_eq!(with["media"].as_object().expect("object").len(), 5);
        let back: MessageAttachment = serde_json::from_value(with).expect("round trip");
        assert_eq!(
            back.media,
            Some(AttachmentMedia::Video {
                duration_ms: 4200,
                width: 1280,
                height: 720,
                has_poster: true
            })
        );

        let without = serde_json::to_value(attachment(None)).expect("serialize");
        assert!(
            without.get("media").is_none(),
            "no media, no key: {without}"
        );
        let old_row: MessageAttachment = serde_json::from_value(json!({
            "id": "11111111-1111-1111-1111-111111111111", "name": "a.pdf",
            "mime": "application/pdf", "sizeBytes": 1
        }))
        .expect("a four-key row still decodes");
        assert_eq!(old_row.media, None);
        // and a stray key is still refused: the decoder is the SQL's contract
        assert!(serde_json::from_value::<MessageAttachment>(json!({
            "id": "11111111-1111-1111-1111-111111111111", "name": "a.pdf",
            "mime": "application/pdf", "sizeBytes": 1, "posterBytes": "AAAA"
        }))
        .is_err());
    }

    /// ADR-0151 증보 9: a still picture's summary is **three** keys — `kind`, `width`, `height` —
    /// and says nothing about a length or a poster. It decodes from its own wire form (the page's
    /// SQL builds it) and refuses a key that is a video's.
    #[test]
    fn a_picture_summary_is_three_keys_and_never_a_length_or_a_poster() {
        let picture = AttachmentMedia::Image {
            width: 4032,
            height: 3024,
        };
        let wire = serde_json::to_value(&picture).expect("serialize");
        assert_eq!(
            wire,
            json!({"kind": "image", "width": 4032, "height": 3024})
        );
        assert_eq!(wire.as_object().expect("object").len(), 3);
        assert_eq!(picture.kind(), MEDIA_KIND_IMAGE);
        let back: AttachmentMedia = serde_json::from_value(wire).expect("round trip");
        assert_eq!(back, picture);
        // the page decoder is closed: a picture that carries a video's key is a contract break,
        // and so is a video that lost its length
        for stray in [
            json!({"kind": "image", "width": 1, "height": 1, "durationMs": 5}),
            json!({"kind": "image", "width": 1, "height": 1, "hasPoster": false}),
            json!({"kind": "video", "width": 1, "height": 1, "hasPoster": false}),
            json!({"kind": "audio", "width": 1, "height": 1}),
            json!({"width": 1, "height": 1}),
        ] {
            assert!(
                serde_json::from_value::<AttachmentMedia>(stray.clone()).is_err(),
                "{stray}"
            );
        }
        // the attachment around it keeps its four keys and gains one
        let attachment = MessageAttachment {
            id: "11111111-1111-1111-1111-111111111111".into(),
            name: "photo.jpg".into(),
            mime: "image/jpeg".into(),
            size_bytes: 2048,
            media: Some(picture),
        };
        let wire = serde_json::to_value(&attachment).expect("serialize");
        assert_eq!(wire.as_object().expect("object").len(), 5);
        assert_eq!(
            wire["media"],
            json!({"kind": "image", "width": 4032, "height": 3024})
        );
    }

    /// ADR-0151 증보 9 I4: the joined columns say which summary a row is. No row is no summary; a
    /// row without a length is a picture; a row with one is a video (and says whether it has a
    /// poster). `width` is the presence signal because it is the one numeric column that is
    /// never null.
    #[test]
    fn a_row_without_a_length_is_a_picture_and_no_row_is_no_summary() {
        assert_eq!(AttachmentMedia::from_joined(None, None, None, false), None);
        assert_eq!(
            AttachmentMedia::from_joined(None, Some(640), Some(480), false),
            Some(AttachmentMedia::Image {
                width: 640,
                height: 480
            })
        );
        assert_eq!(
            AttachmentMedia::from_joined(Some(4200), Some(1280), Some(720), true),
            Some(AttachmentMedia::Video {
                duration_ms: 4200,
                width: 1280,
                height: 720,
                has_poster: true
            })
        );
        // a poster flag on a row with no length is not a picture's: the picture has no poster
        assert_eq!(
            AttachmentMedia::from_joined(None, Some(1), Some(1), true),
            Some(AttachmentMedia::Image {
                width: 1,
                height: 1
            })
        );
    }

    #[test]
    fn a_duplicate_or_oversized_binding_is_refused_before_any_row_is_locked() {
        let id = |n: u128| Uuid::from_u128(n + 1);
        assert_eq!(validate_attachment_id_list(&[]), Ok(()));
        let full: Vec<Uuid> = (0..MAX_ATTACHMENTS_PER_MESSAGE as u128).map(id).collect();
        assert_eq!(validate_attachment_id_list(&full), Ok(()), "20 is allowed");

        let over: Vec<Uuid> = (0..=MAX_ATTACHMENTS_PER_MESSAGE as u128).map(id).collect();
        assert_eq!(
            validate_attachment_id_list(&over),
            Err(AttachmentLinkRejected::TooMany),
            "21 is not — and it is refused before twenty row locks are taken"
        );
        assert_eq!(
            validate_attachment_id_list(&[id(0), id(1), id(0)]),
            Err(AttachmentLinkRejected::Duplicate),
            "a repeated id must not be told it is 'already linked' by the very \
             request that is linking it"
        );
    }

    #[test]
    fn every_link_refusal_has_its_own_sentence() {
        let sentences: Vec<String> = [
            AttachmentLinkRejected::Duplicate,
            AttachmentLinkRejected::TooMany,
            AttachmentLinkRejected::NotFound,
            AttachmentLinkRejected::NotComplete,
            AttachmentLinkRejected::ForeignUploader,
            AttachmentLinkRejected::ForeignChannel,
            AttachmentLinkRejected::AlreadyLinked,
        ]
        .iter()
        .map(ToString::to_string)
        .collect();
        let unique: std::collections::HashSet<&String> = sentences.iter().collect();
        assert_eq!(unique.len(), sentences.len(), "{sentences:?}");
        // Swift's exact wording — clients and the send probe read these.
        assert_eq!(
            AttachmentLinkRejected::ForeignUploader.to_string(),
            "attachment belongs to another uploader"
        );
    }

    #[test]
    fn the_page_projection_reads_the_lateral_aggregate_and_hides_incomplete_rows() {
        assert!(PAGED_ATTACHMENT_JOIN.contains("a.status = 'complete'"));
        assert!(PAGED_ATTACHMENT_JOIN.contains("a.message_id = m.id"));
        // A tombstone lists nothing — both halves of "deleted" (#4443). The PG test
        // `a_deleted_messages_attachments_are_not_listed_anywhere` is the proof;
        // this pins the spelling the other tombstone guards use.
        assert!(PAGED_ATTACHMENT_JOIN.contains("m.state <> 'deleted'"));
        assert!(PAGED_ATTACHMENT_JOIN.contains("m.deleted_at IS NULL"));
        assert!(PAGED_ATTACHMENT_JOIN.contains("ORDER BY a.created_at ASC, a.id ASC"));
        assert_eq!(PAGED_ATTACHMENT_COL, "att.items AS attachments_json");
        // 'sizeBytes' inside the aggregate is the wire key, not the column —
        // the projection is built in SQL, so this is where that contract lives.
        assert!(PAGED_ATTACHMENT_JOIN.contains("'sizeBytes', a.size_bytes"));
        // the media summary rides the aggregate (ADR-0151 증보 5 D5) and the poster's bytes do not:
        // `hasPoster` is read off the label column. That no source outside `attachment_media.rs`
        // names the bytes column — this constant included — is
        // `tests/attachment_media_static_guards.rs::only_one_module_names_the_posters_bytes`.
        assert!(PAGED_ATTACHMENT_JOIN.contains("LEFT JOIN attachment_media am"));
        assert!(PAGED_ATTACHMENT_JOIN.contains("'hasPoster', am.poster_mime IS NOT NULL"));
        // ADR-0151 증보 9: a row without a length is a picture, and its object has exactly the
        // three keys (a `hasPoster` or `durationMs` there would be a video's key on a picture)
        assert!(PAGED_ATTACHMENT_JOIN.contains("WHEN am.duration_ms IS NULL THEN"));
        assert!(PAGED_ATTACHMENT_JOIN.contains("jsonb_build_object('kind', 'image',"));
        let picture_branch = PAGED_ATTACHMENT_JOIN
            .split("WHEN am.duration_ms IS NULL THEN")
            .nth(1)
            .and_then(|rest| rest.split("ELSE").next())
            .expect("the picture branch");
        assert!(
            !picture_branch.contains("hasPoster") && !picture_branch.contains("durationMs"),
            "{picture_branch}"
        );
    }

    #[test]
    fn the_ceilings_agree_with_the_check_constraint() {
        assert_eq!(MAX_ATTACHMENT_BYTES, 104_857_600);
        assert_eq!(MAX_ATTACHMENT_BYTES, momo_drive_ceiling());
        assert_eq!(MAX_ATTACHMENTS_PER_MESSAGE, 20);
        assert_eq!(ATTACHMENT_TEXT_MAX_CHARS, 255);
    }

    /// `momo-drive` is not a dependency of this crate (the archive and the
    /// ledger stay apart), so the shared ceiling is restated rather than
    /// imported — and this is where the two are held equal.
    fn momo_drive_ceiling() -> i64 {
        100 * 1024 * 1024
    }
}
