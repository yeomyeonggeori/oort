//! File collections and channel file list reads (ADR-0231 D1 · D6 · D7, #6648).
//!
//! Single-copy storage contract: attachment bytes live once in Drive and metadata lives once in
//! `attachment`; `file_collection_item` stores only a workspace-bound reference
//! `(workspace_id, collection_id, attachment_id)`.
//!
//! ## Authorization and ordering invariants
//!
//! Every query in this module runs inside a tenant transaction opened through
//! [`momo_db::with_tenant_tx_prelude`] (binding both `app.workspace_id` and
//! `app.requester_member_id`) and enforces **all four layers before counting or paging**:
//!
//! 1. **Tenant RLS (`FORCE ROW LEVEL SECURITY`)** plus explicit `workspace_id = $1` predicates.
//! 2. **Live channel membership** (`membership.left_at IS NULL`) and active non-deleted human
//!    viewer (`member.kind = 'human' AND status = 'active' AND deleted_at IS NULL`) on the
//!    original attachment's channel — archived channels stay readable to their current members
//!    (ADR-0231 D2).
//! 3. **Per-message read floor** (`membership.history_from_seq IS NULL OR m.seq >=
//!    membership.history_from_seq`) explicitly inside SQL **and** via the `message` table's
//!    `RESTRICTIVE` `dm_leave_history_floor` RLS policy (both guest read floors and 1:1 DM leave
//!    floors use `membership.history_from_seq`).
//! 4. **Completed attachment on a live message** (`attachment.status = 'complete'`,
//!    `attachment.message_id IS NOT NULL`, `message.state <> 'deleted' AND message.deleted_at IS
//!    NULL`): drafts, pending uploads, failed uploads, and attachments on deleted messages yield
//!    0 rows and add 0 to every total.
//!
//! Totals (`total`, `item_count`, `total_collections`, `total_items`) are computed strictly over
//! the authorized rows in the same `REPEATABLE READ, READ ONLY` transaction snapshot.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use momo_db::{DbError, PgConnection};
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::attachment::{AttachmentMedia, MessageAttachment};
use crate::search::literal_like_pattern;

/// Default page size for channel file listings and collection listings.
pub const FILE_LIST_PAGE_DEFAULT: i64 = 50;

/// Maximum page size for channel file listings, collection listings, and per-collection items.
pub const FILE_LIST_PAGE_MAX: i64 = 100;

/// Maximum number of readable rows counted for `ChannelFileListResponse.total`.
pub const CHANNEL_FILES_TOTAL_CAP: i64 = 5000;

/// Maximum UTF-8 character length of a file-name search query (`q`).
pub const FILE_SEARCH_QUERY_MAX_CHARS: usize = 120;

const CHANNEL_FILE_CURSOR_VERSION: &str = "fc-files-v1";
const COLLECTION_CURSOR_VERSION: &str = "fc-cols-v1";

/// Closed file-kind filter categories for channel file listings and collection reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FileKindFilter {
    Image,
    Video,
    Audio,
    Document,
    Archive,
    Other,
}

impl FileKindFilter {
    pub const ALL_WORDS: [&'static str; 6] =
        ["image", "video", "audio", "document", "archive", "other"];

    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Video => "video",
            Self::Audio => "audio",
            Self::Document => "document",
            Self::Archive => "archive",
            Self::Other => "other",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "image" => Some(Self::Image),
            "video" => Some(Self::Video),
            "audio" => Some(Self::Audio),
            "document" => Some(Self::Document),
            "archive" => Some(Self::Archive),
            "other" => Some(Self::Other),
            _ => None,
        }
    }

    /// Classify a stored lowercase MIME type using the exact same partition as [`FILE_KIND_SQL`].
    pub fn classify_mime(mime: &str) -> Self {
        let lower = mime.trim().to_ascii_lowercase();
        if lower.starts_with("image/") {
            return Self::Image;
        }
        if lower.starts_with("video/") {
            return Self::Video;
        }
        if lower.starts_with("audio/") {
            return Self::Audio;
        }
        if lower == "application/pdf"
            || lower.starts_with("text/")
            || DOCUMENT_MIMES.contains(&lower.as_str())
        {
            return Self::Document;
        }
        if ARCHIVE_MIMES.contains(&lower.as_str()) {
            return Self::Archive;
        }
        Self::Other
    }
}

const DOCUMENT_MIMES: &[&str] = &[
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.presentation",
    "application/rtf",
    "application/json",
    "application/xml",
    "application/x-hwp",
    "application/haansofthwp",
    "application/vnd.hancom.hwp",
    "application/vnd.hancom.hwpx",
];

const ARCHIVE_MIMES: &[&str] = &[
    "application/zip",
    "application/x-zip-compressed",
    "application/gzip",
    "application/x-gzip",
    "application/x-tar",
    "application/x-7z-compressed",
    "application/x-rar-compressed",
    "application/vnd.rar",
    "application/x-bzip2",
    "application/x-xz",
];

/// Closed scope word stored in `file_collection.scope`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileCollectionScope {
    Channel(Uuid),
    Workspace,
}

impl FileCollectionScope {
    fn cursor_tag(self) -> String {
        match self {
            Self::Channel(ch) => format!("channel:{ch}"),
            Self::Workspace => "workspace".to_string(),
        }
    }
}

/// Filter parameters shared by channel file reads and collection reads.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FileItemFilters {
    /// Narrow workspace vault reads to items originating from one channel.
    pub origin_channel_id: Option<Uuid>,
    pub kind: Option<FileKindFilter>,
    pub uploader_member_id: Option<Uuid>,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    /// Trimmed non-empty substring matched literally against `attachment.name`.
    pub query: Option<String>,
}

impl FileItemFilters {
    pub fn has_any(&self) -> bool {
        self.origin_channel_id.is_some()
            || self.kind.is_some()
            || self.uploader_member_id.is_some()
            || self.from_ms.is_some()
            || self.to_ms.is_some()
            || self.query.is_some()
    }

    pub fn from_timestamp(&self) -> Option<DateTime<Utc>> {
        self.from_ms.and_then(DateTime::from_timestamp_millis)
    }

    /// Exclusive upper timestamp (`to_ms + 1ms`) so microsecond timestamps within the inclusive
    /// `to_ms` millisecond are never dropped.
    pub fn to_timestamp_exclusive(&self) -> Option<DateTime<Utc>> {
        self.to_ms
            .and_then(|ms| ms.checked_add(1))
            .and_then(DateTime::from_timestamp_millis)
    }

    pub fn like_pattern(&self) -> Option<String> {
        self.query.as_deref().map(literal_like_pattern)
    }

    /// Short deterministic fingerprint sealed into cursors so changing filters mid-walk is
    /// refused with 400 rather than silently mixing two different result sets.
    pub fn cursor_fingerprint(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(
            self.origin_channel_id
                .map(|id| id.to_string())
                .unwrap_or_default()
                .as_bytes(),
        );
        hasher.update(b"\x1f");
        hasher.update(
            self.kind
                .map(FileKindFilter::as_wire)
                .unwrap_or_default()
                .as_bytes(),
        );
        hasher.update(b"\x1f");
        hasher.update(
            self.uploader_member_id
                .map(|id| id.to_string())
                .unwrap_or_default()
                .as_bytes(),
        );
        hasher.update(b"\x1f");
        hasher.update(
            self.from_ms
                .map(|v| v.to_string())
                .unwrap_or_default()
                .as_bytes(),
        );
        hasher.update(b"\x1f");
        hasher.update(
            self.to_ms
                .map(|v| v.to_string())
                .unwrap_or_default()
                .as_bytes(),
        );
        hasher.update(b"\x1f");
        hasher.update(self.query.as_deref().unwrap_or_default().as_bytes());
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(16);
        for byte in &digest[..8] {
            use std::fmt::Write as _;
            let _ = write!(&mut hex, "{byte:02x}");
        }
        hex
    }
}

/// Clamp a page size string into `1..=100`, defaulting to [`FILE_LIST_PAGE_DEFAULT`] when absent
/// or unparseable (same convention as [`crate::clamp_channel_media_limit`]).
pub fn clamp_file_list_limit(raw: Option<&str>) -> i64 {
    let Some(raw) = raw.map(str::trim) else {
        return FILE_LIST_PAGE_DEFAULT;
    };
    match raw.parse::<i64>() {
        Ok(n) => n.clamp(1, FILE_LIST_PAGE_MAX),
        Err(_) => match raw.strip_prefix(['+', '-']) {
            Some(digits) if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) => {
                if raw.starts_with('-') {
                    1
                } else {
                    FILE_LIST_PAGE_MAX
                }
            }
            _ if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) => FILE_LIST_PAGE_MAX,
            _ => FILE_LIST_PAGE_DEFAULT,
        },
    }
}

/// Normalize an optional file-name search string: `None` or blank → `Ok(None)`; length above
/// [`FILE_SEARCH_QUERY_MAX_CHARS`] → `Err`.
pub fn normalize_file_search_query(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > FILE_SEARCH_QUERY_MAX_CHARS {
        return Err("q must be at most 120 characters");
    }
    Ok(Some(trimmed.to_string()))
}

/// Encode an opaque keyset cursor for `GET …/channels/{ch}/files`.
pub fn encode_channel_file_cursor(
    channel_id: Uuid,
    filters: &FileItemFilters,
    place: (i64, Uuid),
) -> String {
    let fp = filters.cursor_fingerprint();
    URL_SAFE_NO_PAD.encode(
        format!(
            "{CHANNEL_FILE_CURSOR_VERSION}|{channel_id}|{fp}|{}|{}",
            place.0, place.1
        )
        .as_bytes(),
    )
}

/// Decode and scope-verify a channel file cursor. Returns `None` on malformed input, wrong
/// channel, or changed filters.
pub fn decode_channel_file_cursor(
    raw: &str,
    channel_id: Uuid,
    filters: &FileItemFilters,
) -> Option<(i64, Uuid)> {
    let bytes = URL_SAFE_NO_PAD.decode(raw.trim()).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let mut parts = text.split('|');
    let (version, ch, fp, seq, id) = (
        parts.next()?,
        parts.next()?,
        parts.next()?,
        parts.next()?,
        parts.next()?,
    );
    if parts.next().is_some()
        || version != CHANNEL_FILE_CURSOR_VERSION
        || Uuid::parse_str(ch).ok()? != channel_id
        || fp != filters.cursor_fingerprint()
    {
        return None;
    }
    let seq: i64 = seq.parse().ok()?;
    if seq < 1 {
        return None;
    }
    let id = Uuid::parse_str(id).ok()?;
    Some((seq, id))
}

/// Encode an opaque keyset cursor for channel/workspace collection listings.
pub fn encode_file_collection_cursor(
    scope: FileCollectionScope,
    filters: &FileItemFilters,
    place: (DateTime<Utc>, Uuid),
) -> String {
    let tag = scope.cursor_tag();
    let fp = filters.cursor_fingerprint();
    URL_SAFE_NO_PAD.encode(
        format!(
            "{COLLECTION_CURSOR_VERSION}|{tag}|{fp}|{}|{}",
            place.0.timestamp_micros(),
            place.1
        )
        .as_bytes(),
    )
}

/// Decode and scope-verify a collection listing cursor.
pub fn decode_file_collection_cursor(
    raw: &str,
    scope: FileCollectionScope,
    filters: &FileItemFilters,
) -> Option<(DateTime<Utc>, Uuid)> {
    let bytes = URL_SAFE_NO_PAD.decode(raw.trim()).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let mut parts = text.split('|');
    let (version, tag, fp, micros, id) = (
        parts.next()?,
        parts.next()?,
        parts.next()?,
        parts.next()?,
        parts.next()?,
    );
    if parts.next().is_some()
        || version != COLLECTION_CURSOR_VERSION
        || tag != scope.cursor_tag()
        || fp != filters.cursor_fingerprint()
    {
        return None;
    }
    let micros: i64 = micros.parse().ok()?;
    let at = DateTime::from_timestamp_micros(micros)?;
    let id = Uuid::parse_str(id).ok()?;
    Some((at, id))
}

/// The caller's verified channel access for a channel-scoped file read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelFileAccess {
    /// `public`, `private`, or `dm`.
    pub channel_kind: String,
    /// Caller's read floor in this channel (`membership.history_from_seq`), if any.
    pub history_from_seq: Option<i64>,
}

impl ChannelFileAccess {
    /// Whether this channel may hold named collections (`public` or `private` — ADR-0231 D2 keeps
    /// DM / group DM to the plain file list alone).
    pub fn supports_collections(&self) -> bool {
        matches!(self.channel_kind.as_str(), "public" | "private")
    }
}

/// Original message reference carried by every channel file row and every collection item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileMessageRef {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub channel_name: Option<String>,
    pub seq: i64,
    pub author_member_id: Uuid,
    pub created_at: DateTime<Utc>,
    pub root_id: Option<Uuid>,
}

/// One row of `GET /v1/workspaces/{ws}/channels/{ch}/files`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelFileItem {
    pub attachment: MessageAttachment,
    pub uploader_member_id: Uuid,
    pub message: FileMessageRef,
}

/// One page of `GET /v1/workspaces/{ws}/channels/{ch}/files`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelFilePage {
    pub items: Vec<ChannelFileItem>,
    pub next: Option<(i64, Uuid)>,
    pub total: i64,
    pub total_capped: bool,
}

/// One authorized item inside a `file_collection`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileCollectionItemView {
    pub id: Uuid,
    pub collection_id: Uuid,
    pub attachment: MessageAttachment,
    pub uploader_member_id: Uuid,
    pub added_by_member_id: Uuid,
    pub confirmed_by_member_id: Option<Uuid>,
    pub reason: Option<String>,
    pub added_at: DateTime<Utc>,
    pub message: FileMessageRef,
}

/// One authorized `file_collection` with its readable item count and readable items.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileCollectionView {
    pub id: Uuid,
    pub scope: String,
    pub channel_id: Option<Uuid>,
    pub name: String,
    pub kind: String,
    pub created_by_member_id: Uuid,
    pub revision: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub item_count: i64,
    pub items: Vec<FileCollectionItemView>,
}

/// One page of `GET …/channels/{ch}/file-collections` or `GET …/file-collections`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileCollectionPage {
    pub collections: Vec<FileCollectionView>,
    pub next: Option<(DateTime<Utc>, Uuid)>,
    pub total_collections: i64,
    pub total_items: i64,
}

/// Verify that `viewer_member_id` is an active, non-deleted human who currently belongs to
/// `channel_id` (`membership.left_at IS NULL`) inside `workspace_id`.
///
/// Archived channels remain readable to their current members (ADR-0231 D2).
pub async fn load_channel_file_access_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    viewer_member_id: Uuid,
) -> Result<Option<ChannelFileAccess>, DbError> {
    let row = sqlx::query(
        "SELECT c.kind::text AS kind, ms.history_from_seq \
           FROM channel c \
           JOIN membership ms \
             ON ms.workspace_id = c.workspace_id \
            AND ms.channel_id = c.id \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
           JOIN member viewer \
             ON viewer.workspace_id = c.workspace_id \
            AND viewer.id = $3 \
            AND viewer.kind = 'human' \
            AND viewer.status = 'active' \
            AND viewer.deleted_at IS NULL \
          WHERE c.workspace_id = $1 \
            AND c.id = $2",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(viewer_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.map(|row| -> Result<ChannelFileAccess, sqlx::Error> {
        Ok(ChannelFileAccess {
            channel_kind: row.try_get("kind")?,
            history_from_seq: row.try_get("history_from_seq")?,
        })
    })
    .transpose()
    .map_err(DbError::from)
}

/// SQL predicate matching [`FileKindFilter::classify_mime`] against `lower(a.mime)` using parameter `$k`.
fn file_kind_predicate(param: &str) -> String {
    format!(
        "({param}::text IS NULL \
         OR ({param} = 'image' AND lower(a.mime) LIKE 'image/%') \
         OR ({param} = 'video' AND lower(a.mime) LIKE 'video/%') \
         OR ({param} = 'audio' AND lower(a.mime) LIKE 'audio/%') \
         OR ({param} = 'document' AND ( \
              lower(a.mime) = 'application/pdf' \
              OR lower(a.mime) LIKE 'text/%' \
              OR lower(a.mime) IN ( \
                'application/msword', \
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document', \
                'application/vnd.ms-excel', \
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', \
                'application/vnd.ms-powerpoint', \
                'application/vnd.openxmlformats-officedocument.presentationml.presentation', \
                'application/vnd.oasis.opendocument.text', \
                'application/vnd.oasis.opendocument.spreadsheet', \
                'application/vnd.oasis.opendocument.presentation', \
                'application/rtf', \
                'application/json', \
                'application/xml', \
                'application/x-hwp', \
                'application/haansofthwp', \
                'application/vnd.hancom.hwp', \
                'application/vnd.hancom.hwpx' \
              ) \
            )) \
         OR ({param} = 'archive' AND lower(a.mime) IN ( \
              'application/zip', \
              'application/x-zip-compressed', \
              'application/gzip', \
              'application/x-gzip', \
              'application/x-tar', \
              'application/x-7z-compressed', \
              'application/x-rar-compressed', \
              'application/vnd.rar', \
              'application/x-bzip2', \
              'application/x-xz' \
            )) \
         OR ({param} = 'other' AND NOT ( \
              lower(a.mime) LIKE 'image/%' \
              OR lower(a.mime) LIKE 'video/%' \
              OR lower(a.mime) LIKE 'audio/%' \
              OR lower(a.mime) = 'application/pdf' \
              OR lower(a.mime) LIKE 'text/%' \
              OR lower(a.mime) IN ( \
                'application/msword', \
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document', \
                'application/vnd.ms-excel', \
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', \
                'application/vnd.ms-powerpoint', \
                'application/vnd.openxmlformats-officedocument.presentationml.presentation', \
                'application/vnd.oasis.opendocument.text', \
                'application/vnd.oasis.opendocument.spreadsheet', \
                'application/vnd.oasis.opendocument.presentation', \
                'application/rtf', \
                'application/json', \
                'application/xml', \
                'application/x-hwp', \
                'application/haansofthwp', \
                'application/vnd.hancom.hwp', \
                'application/vnd.hancom.hwpx', \
                'application/zip', \
                'application/x-zip-compressed', \
                'application/gzip', \
                'application/x-gzip', \
                'application/x-tar', \
                'application/x-7z-compressed', \
                'application/x-rar-compressed', \
                'application/vnd.rar', \
                'application/x-bzip2', \
                'application/x-xz' \
              ) \
            )))"
    )
}

/// Shared authorized FROM/JOIN for `GET /v1/workspaces/{ws}/channels/{ch}/files`.
///
/// Joins `message` (under `dm_leave_history_floor` RESTRICTIVE RLS), `channel`, active
/// `membership` (`left_at IS NULL`), and active human `member` so permission and read-floor
/// filtering run before counting or ordering. Both existing messages (including rows where
/// `attachment.message_seq` was never populated) and newly posted messages are ordered by
/// `m.seq DESC, a.id DESC`.
const CHANNEL_FILE_SOURCE: &str = "FROM attachment a \
     JOIN message m \
       ON m.workspace_id = a.workspace_id \
      AND m.id = a.message_id \
      AND m.channel_id = a.channel_id \
      AND m.state <> 'deleted' \
      AND m.deleted_at IS NULL \
     JOIN channel c \
       ON c.workspace_id = a.workspace_id \
      AND c.id = a.channel_id \
     JOIN membership ms \
       ON ms.workspace_id = a.workspace_id \
      AND ms.channel_id = a.channel_id \
      AND ms.member_id = $2 \
      AND ms.left_at IS NULL \
     JOIN member viewer \
       ON viewer.workspace_id = a.workspace_id \
      AND viewer.id = $2 \
      AND viewer.kind = 'human' \
      AND viewer.status = 'active' \
      AND viewer.deleted_at IS NULL";

/// Shared authorized WHERE for `GET /v1/workspaces/{ws}/channels/{ch}/files`:
/// `$1` = workspace_id, `$2` = viewer_member_id, `$3` = channel_id, `$4` = kind,
/// `$5` = uploader_member_id, `$6` = from_ts, `$7` = to_ts_exclusive, `$8` = like_pattern.
fn channel_file_where_sql() -> String {
    let kind_pred = file_kind_predicate("$4");
    format!(
        "a.workspace_id = $1 \
         AND a.channel_id = $3 \
         AND a.status = 'complete' \
         AND a.message_id IS NOT NULL \
         AND (ms.history_from_seq IS NULL OR m.seq >= ms.history_from_seq) \
         AND {kind_pred} \
         AND ($5::uuid IS NULL OR a.uploader_member_id = $5) \
         AND ($6::timestamptz IS NULL OR m.created_at >= $6) \
         AND ($7::timestamptz IS NULL OR m.created_at < $7) \
         AND ($8::text IS NULL OR a.name ILIKE $8 ESCAPE '\\')"
    )
}

/// Read one page + readable total of completed live-message attachments in `channel_id`,
/// newest message first (`m.seq DESC, a.id DESC`).
///
/// Caller runs inside a `REPEATABLE READ, READ ONLY` tenant transaction with `app.workspace_id`
/// and `app.requester_member_id` bound, after verifying [`load_channel_file_access_in_tx`].
pub async fn list_channel_files_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    channel_id: Uuid,
    filters: &FileItemFilters,
    after: Option<(i64, Uuid)>,
    limit: i64,
) -> Result<ChannelFilePage, DbError> {
    let limit = limit.clamp(1, FILE_LIST_PAGE_MAX);
    let where_sql = channel_file_where_sql();
    let kind_word = filters.kind.map(FileKindFilter::as_wire);
    let from_ts = filters.from_timestamp();
    let to_ts = filters.to_timestamp_exclusive();
    let like_pat = filters.like_pattern();

    // 1. Authorized total (capped at CHANNEL_FILES_TOTAL_CAP) using the exact same predicate.
    let count_sql = format!(
        "SELECT count(*)::bigint FROM ( \
           SELECT 1 {CHANNEL_FILE_SOURCE} \
            WHERE {where_sql} \
            ORDER BY m.seq DESC, a.id DESC \
            LIMIT $9 \
         ) capped"
    );
    let counted: i64 = sqlx::query_scalar(&count_sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(channel_id)
        .bind(kind_word)
        .bind(filters.uploader_member_id)
        .bind(from_ts)
        .bind(to_ts)
        .bind(like_pat.as_deref())
        .bind(CHANNEL_FILES_TOTAL_CAP + 1)
        .fetch_one(&mut *conn)
        .await?;
    let (total, total_capped) = if counted > CHANNEL_FILES_TOTAL_CAP {
        (CHANNEL_FILES_TOTAL_CAP, true)
    } else {
        (counted, false)
    };

    // 2. One page, newest first, joining attachment_media for optional image/video summary.
    let list_sql = format!(
        "SELECT a.id, a.name, a.mime, a.size_bytes, a.uploader_member_id, \
                am.duration_ms AS media_duration_ms, am.width AS media_width, \
                am.height AS media_height, (am.poster_mime IS NOT NULL) AS media_has_poster, \
                m.id AS message_id, m.channel_id AS message_channel_id, \
                c.name AS message_channel_name, m.seq AS message_seq, \
                m.author_member_id, m.created_at AS message_created_at, m.root_id \
           {CHANNEL_FILE_SOURCE} \
           LEFT JOIN attachment_media am \
             ON am.workspace_id = a.workspace_id \
            AND am.attachment_id = a.id \
          WHERE {where_sql} \
            AND ($9::bigint IS NULL OR (m.seq, a.id) < ($9, $10)) \
          ORDER BY m.seq DESC, a.id DESC \
          LIMIT $11"
    );
    let rows = sqlx::query(&list_sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(channel_id)
        .bind(kind_word)
        .bind(filters.uploader_member_id)
        .bind(from_ts)
        .bind(to_ts)
        .bind(like_pat.as_deref())
        .bind(after.map(|(seq, _)| seq))
        .bind(after.map(|(_, id)| id))
        .bind(limit + 1)
        .fetch_all(&mut *conn)
        .await?;

    let mut items = Vec::with_capacity(rows.len());
    let mut places = Vec::with_capacity(rows.len());
    for row in &rows {
        let att_id: Uuid = row.try_get("id")?;
        let seq: i64 = row.try_get("message_seq")?;
        places.push((seq, att_id));
        let channel_name: Option<String> = row.try_get("message_channel_name")?;
        items.push(ChannelFileItem {
            attachment: MessageAttachment {
                id: att_id.to_string(),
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
            uploader_member_id: row.try_get("uploader_member_id")?,
            message: FileMessageRef {
                id: row.try_get("message_id")?,
                channel_id: row.try_get("message_channel_id")?,
                channel_name: channel_name.filter(|s| !s.is_empty()),
                seq,
                author_member_id: row.try_get("author_member_id")?,
                created_at: row.try_get("message_created_at")?,
                root_id: row.try_get("root_id")?,
            },
        });
    }

    let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
    let next = if items.len() > page_len {
        items.truncate(page_len);
        places.get(page_len - 1).copied()
    } else {
        None
    };

    Ok(ChannelFilePage {
        items,
        next,
        total,
        total_capped,
    })
}

/// Shared authorized FROM/JOIN for `file_collection_item` reads across both channel collections
/// and workspace vault collections.
///
/// Enforces tenant binding, complete bound attachment, live original message (under
/// `dm_leave_history_floor` RESTRICTIVE RLS), active live membership in the attachment's origin
/// channel (`ms.left_at IS NULL`), and active human viewer BEFORE any count, collection
/// visibility decision, or ordering runs.
const COLLECTION_ITEM_AUTHORIZED_FROM: &str = "FROM file_collection_item fci \
     JOIN attachment a \
       ON a.workspace_id = fci.workspace_id \
      AND a.id = fci.attachment_id \
      AND a.status = 'complete' \
      AND a.message_id IS NOT NULL \
     JOIN message m \
       ON m.workspace_id = a.workspace_id \
      AND m.id = a.message_id \
      AND m.channel_id = a.channel_id \
      AND m.state <> 'deleted' \
      AND m.deleted_at IS NULL \
     JOIN channel c \
       ON c.workspace_id = a.workspace_id \
      AND c.id = a.channel_id \
     JOIN membership ms \
       ON ms.workspace_id = a.workspace_id \
      AND ms.channel_id = a.channel_id \
      AND ms.member_id = $2 \
      AND ms.left_at IS NULL \
     JOIN member viewer \
       ON viewer.workspace_id = a.workspace_id \
      AND viewer.id = $2 \
      AND viewer.kind = 'human' \
      AND viewer.status = 'active' \
      AND viewer.deleted_at IS NULL";

/// Shared WHERE for authorized collection items:
/// `$1` = workspace_id, `$2` = viewer_member_id, `$3` = origin_channel_id filter,
/// `$4` = kind, `$5` = uploader_member_id, `$6` = from_ts, `$7` = to_ts_exclusive,
/// `$8` = like_pattern.
fn collection_item_where_sql() -> String {
    let kind_pred = file_kind_predicate("$4");
    format!(
        "fci.workspace_id = $1 \
         AND (ms.history_from_seq IS NULL OR m.seq >= ms.history_from_seq) \
         AND ($3::uuid IS NULL OR a.channel_id = $3) \
         AND {kind_pred} \
         AND ($5::uuid IS NULL OR a.uploader_member_id = $5) \
         AND ($6::timestamptz IS NULL OR m.created_at >= $6) \
         AND ($7::timestamptz IS NULL OR m.created_at < $7) \
         AND ($8::text IS NULL OR a.name ILIKE $8 ESCAPE '\\')"
    )
}

/// Shared CTE defining `visible_collection`: collections in scope whose items have already been
/// filtered by authorization and active query filters.
///
/// Parameters:
/// - `$1..$8`: [`collection_item_where_sql`]
/// - `$9`: `scope_text` (`'channel'` or `'workspace'`)
/// - `$10`: `scope_channel_id` (`Option<Uuid>`: `Some(ch)` for channel scope, `None` for workspace)
/// - `$11`: `has_item_filter` (`bool`)
/// - `$12`: `allow_empty_others` (`bool`: `false` when caller has a read floor in the channel,
///   preventing pre-join empty collection names from leaking)
fn visible_collection_cte_sql() -> String {
    let item_where = collection_item_where_sql();
    format!(
        "WITH readable_counts AS ( \
           SELECT fci.collection_id, count(*)::bigint AS item_count \
             {COLLECTION_ITEM_AUTHORIZED_FROM} \
            WHERE {item_where} \
              AND ($9 <> 'channel' OR a.channel_id = $10) \
            GROUP BY fci.collection_id \
         ), \
         visible_collection AS ( \
           SELECT fc.id, fc.scope, fc.channel_id, fc.name, fc.kind, \
                  fc.created_by_member_id, fc.revision, fc.created_at, fc.updated_at, \
                  COALESCE(rc.item_count, 0)::bigint AS item_count \
             FROM file_collection fc \
             LEFT JOIN readable_counts rc ON rc.collection_id = fc.id \
            WHERE fc.workspace_id = $1 \
              AND fc.scope = $9 \
              AND ( \
                ($9 = 'channel' AND fc.channel_id = $10) \
                OR ($9 = 'workspace' AND fc.channel_id IS NULL) \
              ) \
              AND ( \
                COALESCE(rc.item_count, 0) > 0 \
                OR ( \
                  NOT $11 \
                  AND NOT EXISTS ( \
                    SELECT 1 \
                      FROM file_collection_item any_fci \
                     WHERE any_fci.workspace_id = fc.workspace_id \
                       AND any_fci.collection_id = fc.id \
                  ) \
                  AND ($12 OR fc.created_by_member_id = $2) \
                ) \
              ) \
         )"
    )
}

/// Read one page of channel or workspace collections together with their authorized items and
/// readable-only totals (`total_collections`, `total_items`), inside a single `REPEATABLE READ,
/// READ ONLY` tenant transaction.
#[allow(clippy::too_many_arguments)]
pub async fn list_collections_with_items_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    scope: FileCollectionScope,
    allow_empty_others: bool,
    filters: &FileItemFilters,
    after: Option<(DateTime<Utc>, Uuid)>,
    limit: i64,
    item_limit: i64,
) -> Result<FileCollectionPage, DbError> {
    let limit = limit.clamp(1, FILE_LIST_PAGE_MAX);
    let item_limit = item_limit.clamp(1, FILE_LIST_PAGE_MAX);
    let (scope_text, scope_channel_id) = match scope {
        FileCollectionScope::Channel(ch) => ("channel", Some(ch)),
        FileCollectionScope::Workspace => ("workspace", None),
    };
    let has_item_filter = filters.has_any();
    let kind_word = filters.kind.map(FileKindFilter::as_wire);
    let from_ts = filters.from_timestamp();
    let to_ts = filters.to_timestamp_exclusive();
    let like_pat = filters.like_pattern();
    let cte = visible_collection_cte_sql();

    // 1. Readable-only totals across all visible collections in this scope.
    let totals_sql = format!(
        "{cte} \
         SELECT count(*)::bigint AS total_collections, \
                COALESCE(sum(item_count), 0)::bigint AS total_items \
           FROM visible_collection"
    );
    let totals_row = sqlx::query(&totals_sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(filters.origin_channel_id)
        .bind(kind_word)
        .bind(filters.uploader_member_id)
        .bind(from_ts)
        .bind(to_ts)
        .bind(like_pat.as_deref())
        .bind(scope_text)
        .bind(scope_channel_id)
        .bind(has_item_filter)
        .bind(allow_empty_others)
        .fetch_one(&mut *conn)
        .await?;
    let total_collections: i64 = totals_row.try_get("total_collections")?;
    let total_items: i64 = totals_row.try_get("total_items")?;

    // 2. One page of visible collections ordered newest-updated first, ties broken by id DESC.
    let page_sql = format!(
        "{cte} \
         SELECT id, scope, channel_id, name, kind, created_by_member_id, \
                revision, created_at, updated_at, item_count \
           FROM visible_collection \
          WHERE ($13::timestamptz IS NULL OR (updated_at, id) < ($13, $14)) \
          ORDER BY updated_at DESC, id DESC \
          LIMIT $15"
    );
    let col_rows = sqlx::query(&page_sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(filters.origin_channel_id)
        .bind(kind_word)
        .bind(filters.uploader_member_id)
        .bind(from_ts)
        .bind(to_ts)
        .bind(like_pat.as_deref())
        .bind(scope_text)
        .bind(scope_channel_id)
        .bind(has_item_filter)
        .bind(allow_empty_others)
        .bind(after.map(|(at, _)| at))
        .bind(after.map(|(_, id)| id))
        .bind(limit + 1)
        .fetch_all(&mut *conn)
        .await?;

    let mut collections = Vec::with_capacity(col_rows.len());
    let mut places = Vec::with_capacity(col_rows.len());
    for row in &col_rows {
        let id: Uuid = row.try_get("id")?;
        let updated_at: DateTime<Utc> = row.try_get("updated_at")?;
        places.push((updated_at, id));
        collections.push(FileCollectionView {
            id,
            scope: row.try_get("scope")?,
            channel_id: row.try_get("channel_id")?,
            name: row.try_get("name")?,
            kind: row.try_get("kind")?,
            created_by_member_id: row.try_get("created_by_member_id")?,
            revision: row.try_get("revision")?,
            created_at: row.try_get("created_at")?,
            updated_at,
            item_count: row.try_get("item_count")?,
            items: Vec::new(),
        });
    }

    let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
    let next = if collections.len() > page_len {
        collections.truncate(page_len);
        places.get(page_len - 1).copied()
    } else {
        None
    };

    if collections.is_empty() {
        return Ok(FileCollectionPage {
            collections,
            next,
            total_collections,
            total_items,
        });
    }

    // 3. Fetch authorized items for the returned collections, bounded per collection by
    //    `item_limit` in `added_at DESC, id DESC` order, with the exact same permission predicate.
    let collection_ids: Vec<Uuid> = collections.iter().map(|c| c.id).collect();
    let item_where = collection_item_where_sql();
    let items_sql = format!(
        "WITH ranked AS ( \
           SELECT fci.id AS item_id, fci.collection_id, fci.added_by_member_id, \
                  fci.confirmed_by_member_id, fci.reason, fci.added_at, \
                  a.id AS attachment_id, a.name AS attachment_name, a.mime AS attachment_mime, \
                  a.size_bytes AS attachment_size_bytes, a.uploader_member_id, \
                  am.duration_ms AS media_duration_ms, am.width AS media_width, \
                  am.height AS media_height, (am.poster_mime IS NOT NULL) AS media_has_poster, \
                  m.id AS message_id, m.channel_id AS message_channel_id, \
                  c.name AS message_channel_name, m.seq AS message_seq, \
                  m.author_member_id, m.created_at AS message_created_at, m.root_id, \
                  row_number() OVER ( \
                    PARTITION BY fci.collection_id \
                    ORDER BY fci.added_at DESC, fci.id DESC \
                  ) AS rn \
             {COLLECTION_ITEM_AUTHORIZED_FROM} \
             LEFT JOIN attachment_media am \
               ON am.workspace_id = a.workspace_id \
              AND am.attachment_id = a.id \
            WHERE {item_where} \
              AND fci.collection_id = ANY($9::uuid[]) \
              AND ($11::uuid IS NULL OR a.channel_id = $11) \
         ) \
         SELECT item_id, collection_id, added_by_member_id, confirmed_by_member_id, \
                reason, added_at, attachment_id, attachment_name, attachment_mime, \
                attachment_size_bytes, uploader_member_id, media_duration_ms, media_width, \
                media_height, media_has_poster, message_id, message_channel_id, \
                message_channel_name, message_seq, author_member_id, message_created_at, root_id \
           FROM ranked \
          WHERE rn <= $10 \
          ORDER BY added_at DESC, item_id DESC"
    );
    let item_rows = sqlx::query(&items_sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(filters.origin_channel_id)
        .bind(kind_word)
        .bind(filters.uploader_member_id)
        .bind(from_ts)
        .bind(to_ts)
        .bind(like_pat.as_deref())
        .bind(&collection_ids)
        .bind(item_limit)
        .bind(scope_channel_id)
        .fetch_all(&mut *conn)
        .await?;

    let mut by_collection: std::collections::HashMap<Uuid, Vec<FileCollectionItemView>> =
        std::collections::HashMap::with_capacity(collections.len());
    for row in &item_rows {
        let collection_id: Uuid = row.try_get("collection_id")?;
        let attachment_id: Uuid = row.try_get("attachment_id")?;
        let channel_name: Option<String> = row.try_get("message_channel_name")?;
        by_collection
            .entry(collection_id)
            .or_default()
            .push(FileCollectionItemView {
                id: row.try_get("item_id")?,
                collection_id,
                attachment: MessageAttachment {
                    id: attachment_id.to_string(),
                    name: row.try_get("attachment_name")?,
                    mime: row.try_get("attachment_mime")?,
                    size_bytes: row.try_get("attachment_size_bytes")?,
                    media: AttachmentMedia::from_joined(
                        row.try_get("media_duration_ms")?,
                        row.try_get("media_width")?,
                        row.try_get("media_height")?,
                        row.try_get("media_has_poster")?,
                    ),
                },
                uploader_member_id: row.try_get("uploader_member_id")?,
                added_by_member_id: row.try_get("added_by_member_id")?,
                confirmed_by_member_id: row.try_get("confirmed_by_member_id")?,
                reason: row.try_get("reason")?,
                added_at: row.try_get("added_at")?,
                message: FileMessageRef {
                    id: row.try_get("message_id")?,
                    channel_id: row.try_get("message_channel_id")?,
                    channel_name: channel_name.filter(|s| !s.is_empty()),
                    seq: row.try_get("message_seq")?,
                    author_member_id: row.try_get("author_member_id")?,
                    created_at: row.try_get("message_created_at")?,
                    root_id: row.try_get("root_id")?,
                },
            });
    }

    for collection in &mut collections {
        if let Some(items) = by_collection.remove(&collection.id) {
            collection.items = items;
        }
    }

    Ok(FileCollectionPage {
        collections,
        next,
        total_collections,
        total_items,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_kind_parse_and_classify_cover_closed_partition() {
        for word in FileKindFilter::ALL_WORDS {
            let parsed = FileKindFilter::parse(word).expect("known kind parses");
            assert_eq!(parsed.as_wire(), word);
            assert_eq!(FileKindFilter::parse(&word.to_uppercase()), Some(parsed));
        }
        for bad in ["", "all", "media", "pdf", "spreadsheet", "unknown"] {
            assert_eq!(FileKindFilter::parse(bad), None, "{bad:?} must be refused");
        }

        assert_eq!(
            FileKindFilter::classify_mime("image/png"),
            FileKindFilter::Image
        );
        assert_eq!(
            FileKindFilter::classify_mime("video/mp4"),
            FileKindFilter::Video
        );
        assert_eq!(
            FileKindFilter::classify_mime("audio/mpeg"),
            FileKindFilter::Audio
        );
        assert_eq!(
            FileKindFilter::classify_mime("application/pdf"),
            FileKindFilter::Document
        );
        assert_eq!(
            FileKindFilter::classify_mime("text/markdown"),
            FileKindFilter::Document
        );
        assert_eq!(
            FileKindFilter::classify_mime("application/vnd.hancom.hwpx"),
            FileKindFilter::Document
        );
        assert_eq!(
            FileKindFilter::classify_mime("application/zip"),
            FileKindFilter::Archive
        );
        assert_eq!(
            FileKindFilter::classify_mime("application/octet-stream"),
            FileKindFilter::Other
        );
    }

    #[test]
    fn file_list_limit_clamps_without_refusing() {
        for (raw, want) in [
            (None, 50),
            (Some("abc"), 50),
            (Some(""), 50),
            (Some("0"), 1),
            (Some("-10"), 1),
            (Some("25"), 25),
            (Some("100"), 100),
            (Some("101"), 100),
            (Some("99999999999999999999999"), 100),
            (Some("-99999999999999999999999"), 1),
        ] {
            assert_eq!(clamp_file_list_limit(raw), want, "{raw:?}");
        }
    }

    #[test]
    fn search_query_normalization_trims_and_caps_length() {
        assert_eq!(normalize_file_search_query(None), Ok(None));
        assert_eq!(normalize_file_search_query(Some("   ")), Ok(None));
        assert_eq!(
            normalize_file_search_query(Some("  견적서.pdf  ")),
            Ok(Some("견적서.pdf".to_string()))
        );
        assert!(normalize_file_search_query(Some(&"가".repeat(120))).is_ok());
        assert!(normalize_file_search_query(Some(&"가".repeat(121))).is_err());
    }

    #[test]
    fn channel_file_cursor_is_bound_to_channel_and_filters() {
        let ch_a = Uuid::from_u128(1);
        let ch_b = Uuid::from_u128(2);
        let att = Uuid::from_u128(3);
        let filters = FileItemFilters {
            kind: Some(FileKindFilter::Document),
            query: Some("report".to_string()),
            ..Default::default()
        };
        let encoded = encode_channel_file_cursor(ch_a, &filters, (42, att));
        assert_eq!(
            decode_channel_file_cursor(&encoded, ch_a, &filters),
            Some((42, att))
        );
        // Different channel → refused.
        assert_eq!(decode_channel_file_cursor(&encoded, ch_b, &filters), None);
        // Changed filter → refused.
        let different_filters = FileItemFilters {
            kind: Some(FileKindFilter::Image),
            ..filters.clone()
        };
        assert_eq!(
            decode_channel_file_cursor(&encoded, ch_a, &different_filters),
            None
        );
        // Garbage or non-positive seq → refused.
        assert_eq!(decode_channel_file_cursor("!!!", ch_a, &filters), None);
        let zero_seq = encode_channel_file_cursor(ch_a, &filters, (0, att));
        assert_eq!(decode_channel_file_cursor(&zero_seq, ch_a, &filters), None);
    }

    #[test]
    fn collection_cursor_is_bound_to_scope_channel_and_filters_with_microsecond_precision() {
        let ch_a = Uuid::from_u128(10);
        let col = Uuid::from_u128(20);
        let at = DateTime::from_timestamp_micros(1_765_000_000_123_456).expect("valid ts");
        let filters = FileItemFilters {
            query: Some("budget".to_string()),
            ..Default::default()
        };
        let ws_cursor =
            encode_file_collection_cursor(FileCollectionScope::Workspace, &filters, (at, col));
        assert_eq!(
            decode_file_collection_cursor(&ws_cursor, FileCollectionScope::Workspace, &filters),
            Some((at, col))
        );
        // Swapping workspace cursor onto channel scope → refused.
        assert_eq!(
            decode_file_collection_cursor(&ws_cursor, FileCollectionScope::Channel(ch_a), &filters),
            None
        );
        // Swapping filter → refused.
        assert_eq!(
            decode_file_collection_cursor(
                &ws_cursor,
                FileCollectionScope::Workspace,
                &FileItemFilters::default()
            ),
            None
        );
    }

    #[test]
    fn sql_templates_always_enforce_membership_and_history_floor_before_count_and_order() {
        let ch_where = channel_file_where_sql();
        assert!(CHANNEL_FILE_SOURCE.contains("ms.left_at IS NULL"));
        assert!(CHANNEL_FILE_SOURCE.contains("viewer.kind = 'human'"));
        assert!(CHANNEL_FILE_SOURCE.contains("m.state <> 'deleted'"));
        assert!(CHANNEL_FILE_SOURCE.contains("m.deleted_at IS NULL"));
        assert!(ch_where.contains("a.status = 'complete'"));
        assert!(ch_where.contains("a.message_id IS NOT NULL"));
        assert!(ch_where.contains("ms.history_from_seq IS NULL OR m.seq >= ms.history_from_seq"));

        let cte = visible_collection_cte_sql();
        assert!(COLLECTION_ITEM_AUTHORIZED_FROM.contains("ms.left_at IS NULL"));
        assert!(COLLECTION_ITEM_AUTHORIZED_FROM.contains("viewer.kind = 'human'"));
        assert!(COLLECTION_ITEM_AUTHORIZED_FROM.contains("m.state <> 'deleted'"));
        assert!(COLLECTION_ITEM_AUTHORIZED_FROM.contains("a.status = 'complete'"));
        assert!(COLLECTION_ITEM_AUTHORIZED_FROM.contains("a.message_id IS NOT NULL"));
        assert!(cte.contains("ms.history_from_seq IS NULL OR m.seq >= ms.history_from_seq"));
        assert!(cte.contains("NOT EXISTS"));
    }
}
