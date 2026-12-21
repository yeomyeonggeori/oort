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
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{DbError, PgConnection};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::attachment::{Attachment, AttachmentMedia, MessageAttachment};
use crate::identity::WorkspaceRole;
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
const VAULT_ORIGINAL_CURSOR_VERSION: &str = "fc-vault-v1";

/// Closed ingestion source stored in `file_vault_original.source`
/// (ADR-0231 증보 #6249 1절 · #6702).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum VaultFileSource {
    /// Uploaded directly from a person's device into the workspace vault.
    DirectUpload,
    /// Extracted from an uploaded zip archive.
    ZipExtract,
    /// Copied from an external storage provider (e.g. Google Drive).
    DriveCopy,
}

impl VaultFileSource {
    pub const ALL_WORDS: [&'static str; 3] = ["direct_upload", "zip_extract", "drive_copy"];

    pub fn as_wire(self) -> &'static str {
        match self {
            Self::DirectUpload => "direct_upload",
            Self::ZipExtract => "zip_extract",
            Self::DriveCopy => "drive_copy",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "direct_upload" => Some(Self::DirectUpload),
            "zip_extract" => Some(Self::ZipExtract),
            "drive_copy" => Some(Self::DriveCopy),
            _ => None,
        }
    }
}

/// Filter parameters for `GET /v1/workspaces/{ws}/file-vault/originals`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VaultFileOriginalFilters {
    pub anchor_channel_id: Option<Uuid>,
    pub source: Option<VaultFileSource>,
    pub kind: Option<FileKindFilter>,
    pub uploader_member_id: Option<Uuid>,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    pub query: Option<String>,
}

impl VaultFileOriginalFilters {
    pub fn from_timestamp(&self) -> Option<DateTime<Utc>> {
        self.from_ms.and_then(DateTime::from_timestamp_millis)
    }

    pub fn to_timestamp_exclusive(&self) -> Option<DateTime<Utc>> {
        self.to_ms
            .and_then(|ms| ms.checked_add(1))
            .and_then(DateTime::from_timestamp_millis)
    }

    pub fn like_pattern(&self) -> Option<String> {
        self.query.as_deref().map(literal_like_pattern)
    }

    pub fn cursor_fingerprint(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(
            self.anchor_channel_id
                .map(|id| id.to_string())
                .unwrap_or_default()
                .as_bytes(),
        );
        hasher.update(b"\x1f");
        hasher.update(
            self.source
                .map(VaultFileSource::as_wire)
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

/// Encode an opaque keyset cursor for `GET /v1/workspaces/{ws}/file-vault/originals`.
pub fn encode_vault_original_cursor(
    workspace_id: Uuid,
    filters: &VaultFileOriginalFilters,
    place: (DateTime<Utc>, Uuid),
) -> String {
    let fp = filters.cursor_fingerprint();
    URL_SAFE_NO_PAD.encode(
        format!(
            "{VAULT_ORIGINAL_CURSOR_VERSION}|{workspace_id}|{fp}|{}|{}",
            place.0.timestamp_micros(),
            place.1
        )
        .as_bytes(),
    )
}

/// Decode and scope-verify a workspace vault original listing cursor.
pub fn decode_vault_original_cursor(
    raw: &str,
    workspace_id: Uuid,
    filters: &VaultFileOriginalFilters,
) -> Option<(DateTime<Utc>, Uuid)> {
    let bytes = URL_SAFE_NO_PAD.decode(raw.trim()).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let mut parts = text.split('|');
    let (version, ws, fp, micros, id) = (
        parts.next()?,
        parts.next()?,
        parts.next()?,
        parts.next()?,
        parts.next()?,
    );
    if parts.next().is_some()
        || version != VAULT_ORIGINAL_CURSOR_VERSION
        || Uuid::parse_str(ws).ok()? != workspace_id
        || fp != filters.cursor_fingerprint()
    {
        return None;
    }
    let micros: i64 = micros.parse().ok()?;
    let at = DateTime::from_timestamp_micros(micros)?;
    let id = Uuid::parse_str(id).ok()?;
    Some((at, id))
}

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

/// Vault-original metadata carried on collection items whose source is a messageless
/// workspace vault original rather than a chat message (ADR-0231 증보 #6249 · #6702).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultFileOriginRef {
    pub id: Uuid,
    pub source: VaultFileSource,
    pub anchor_channel_id: Uuid,
    pub anchor_channel_name: Option<String>,
    pub version_no: i32,
    pub published_by_member_id: Uuid,
    pub published_by_active: bool,
    pub published_at: DateTime<Utc>,
}

/// One authorized item inside a `file_collection`.
///
/// Exactly one of [`message`](Self::message) or [`vault_original`](Self::vault_original) is `Some`.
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
    pub message: Option<FileMessageRef>,
    pub vault_original: Option<VaultFileOriginRef>,
}

/// One authorized messageless original in `GET /v1/workspaces/{ws}/file-vault/originals`
/// and `GET /v1/workspaces/{ws}/file-vault/originals/{id}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultFileOriginalView {
    pub id: Uuid,
    pub source: VaultFileSource,
    pub anchor_channel_id: Uuid,
    pub anchor_channel_name: Option<String>,
    pub version_no: i32,
    pub published_by_member_id: Uuid,
    pub published_by_active: bool,
    pub published_at: DateTime<Utc>,
    pub attachment: MessageAttachment,
}

/// One page of `GET /v1/workspaces/{ws}/file-vault/originals`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultFileOriginalPage {
    pub items: Vec<VaultFileOriginalView>,
    pub next: Option<(DateTime<Utc>, Uuid)>,
    pub total: i64,
}

/// Published row returned by [`publish_vault_original_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishedVaultOriginal {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub attachment_id: Uuid,
    pub source: VaultFileSource,
    pub anchor_channel_id: Uuid,
    pub version_no: i32,
    pub published_by_member_id: Uuid,
    pub published_at: DateTime<Utc>,
}

/// Why [`publish_vault_original_in_tx`] refused to publish a completed attachment as a
/// workspace vault original (ADR-0231 증보 #6249 1절 · #6702).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum VaultOriginalPublishError {
    #[error("publisher must be an active non-guest human member")]
    PublisherNotEligible,
    #[error("anchor channel not found")]
    AnchorChannelNotFound,
    #[error("anchor channel must be a regular channel, not a DM or group DM")]
    AnchorChannelNotRegular,
    #[error("anchor channel is archived")]
    AnchorChannelArchived,
    #[error("anchor channel is confidential")]
    AnchorChannelConfidential,
    #[error("publisher must be an active non-guest member of the anchor channel")]
    NotAnchorChannelMember,
    #[error("attachment not found")]
    AttachmentNotFound,
    #[error("attachment upload is not complete")]
    AttachmentNotComplete,
    #[error("attachment belongs to another uploader")]
    ForeignUploader,
    #[error("attachment is already bound to a message")]
    AttachmentAlreadyBoundToMessage,
    #[error("attachment is reserved by a scheduled message")]
    AttachmentReserved,
    #[error("attachment does not belong to the anchor channel")]
    AnchorChannelMismatch,
    #[error("attachment is already published as a vault original")]
    AlreadyPublished,
}

/// How an authorized deletion of a messageless vault original was granted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultDeleteMode {
    /// One of the three primary deleters inside the anchor channel (non-guest uploader in anchor
    /// channel, anchor channel admin/owner, or workspace admin/owner in anchor channel).
    Primary,
    /// Workspace admin/owner outside the anchor channel acting ONLY because all three primary
    /// deleters are absent. File name and anchor channel name MUST be redacted.
    WorkspaceAdminFallback,
}

impl VaultDeleteMode {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::WorkspaceAdminFallback => "workspace_admin_fallback",
        }
    }
}

/// Pure authorization verdict for deleting a messageless vault original
/// (ADR-0231 증보 #6249 1절 「원본 지우기와 회수」 · 나, #6702).
///
/// Separated from SQL so every `(workspace_role, is_uploader, anchor_channel_role,
/// any_primary_deleter_exists)` combination is pinned by unit tests without a database.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultDeleteDecision {
    AllowPrimary,
    AllowWorkspaceAdminFallback,
    RefusePrimaryDeleterPresent,
    RefuseForbidden,
    RefuseNotFound,
}

/// Judge whether an active human member may delete a messageless vault original.
///
/// * Workspace guests and anchor-channel guests are always `RefuseForbidden`.
/// * Inside the anchor channel (live non-guest membership): the uploader, an anchor channel
///   owner/admin, or a workspace owner/admin gets `AllowPrimary`; an ordinary member gets
///   `RefuseForbidden`.
/// * Outside the anchor channel: a workspace owner/admin gets `AllowWorkspaceAdminFallback`
///   **only** when `any_primary_deleter_exists == false`; otherwise `RefusePrimaryDeleterPresent`.
///   Non-admins outside the anchor channel (including admins of other channels) get
///   `RefuseNotFound` so private anchor channel originals never leak existence.
pub fn judge_vault_original_delete(
    actor_workspace_role: WorkspaceRole,
    actor_is_uploader: bool,
    actor_anchor_channel_role: Option<WorkspaceRole>,
    any_primary_deleter_exists: bool,
) -> VaultDeleteDecision {
    if actor_workspace_role == WorkspaceRole::Guest {
        return VaultDeleteDecision::RefuseForbidden;
    }
    if actor_anchor_channel_role == Some(WorkspaceRole::Guest) {
        return VaultDeleteDecision::RefuseForbidden;
    }
    if let Some(channel_role) = actor_anchor_channel_role {
        if actor_is_uploader || channel_role.is_admin() || actor_workspace_role.is_admin() {
            return VaultDeleteDecision::AllowPrimary;
        }
        return VaultDeleteDecision::RefuseForbidden;
    }
    if actor_workspace_role.is_admin() {
        if any_primary_deleter_exists {
            VaultDeleteDecision::RefusePrimaryDeleterPresent
        } else {
            VaultDeleteDecision::AllowWorkspaceAdminFallback
        }
    } else {
        VaultDeleteDecision::RefuseNotFound
    }
}

/// Outcome of [`check_vault_original_deletion_in_tx`].
///
/// Invariant: when `mode == VaultDeleteMode::WorkspaceAdminFallback`, `file_name`,
/// `anchor_channel_id`, and `anchor_channel_name` are ALWAYS `None`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VaultDeleteCheckOutcome {
    Allowed {
        original_id: Uuid,
        version_no: i32,
        mode: VaultDeleteMode,
        open_reference_count: i64,
        file_name: Option<String>,
        anchor_channel_id: Option<Uuid>,
        anchor_channel_name: Option<String>,
    },
    RefusePrimaryDeleterPresent,
    RefuseForbidden,
    NotFound,
}

/// Outcome of [`delete_vault_original_in_tx`]. Never carries file name or channel name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VaultDeleteOutcome {
    Deleted {
        original_id: Uuid,
        version_no: i32,
        deleted_at: DateTime<Utc>,
        closed_reference_count: i64,
        mode: VaultDeleteMode,
    },
    RefusePrimaryDeleterPresent,
    RefuseForbidden,
    NotFound,
}

/// Why [`add_file_collection_item_in_tx`] or [`remove_file_collection_item_in_tx`] refused a write.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum FileCollectionItemWriteError {
    #[error("actor is not eligible to modify this file collection")]
    NotEligible,
    #[error("file collection not found")]
    CollectionNotFound,
    #[error("channel is archived")]
    CollectionArchived,
    #[error("attachment is not readable by the caller")]
    AttachmentNotReadable,
    #[error("attachment does not belong to this channel collection")]
    ChannelMismatch,
    #[error("attachment is already in this collection")]
    DuplicateItem,
    #[error("collection item not found")]
    ItemNotFound,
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
/// Enforces tenant binding, complete attachment, either:
///   1. a live original message (`a.message_id IS NOT NULL`, `m.state <> 'deleted'`,
///      `m.deleted_at IS NULL`, under `dm_leave_history_floor` RESTRICTIVE RLS) with live
///      origin-channel membership (`ms.left_at IS NULL`) and read floor (`history_from_seq`); OR
///   2. an active messageless workspace vault original (`fvo.deleted_at IS NULL`,
///      `a.message_id IS NULL`) in workspace scope with live non-guest membership in
///      `fvo.anchor_channel_id` (`ms.left_at IS NULL`, `ms.role <> 'guest'`,
///      `viewer_wm.role <> 'guest'`).
///
/// All authorization runs BEFORE any count, collection visibility decision, or ordering.
const COLLECTION_ITEM_AUTHORIZED_FROM: &str = "FROM file_collection_item fci \
     JOIN attachment a \
       ON a.workspace_id = fci.workspace_id \
      AND a.id = fci.attachment_id \
      AND a.status = 'complete' \
     LEFT JOIN message m \
       ON m.workspace_id = a.workspace_id \
      AND m.id = a.message_id \
      AND m.channel_id = a.channel_id \
      AND a.message_id IS NOT NULL \
      AND m.state <> 'deleted' \
      AND m.deleted_at IS NULL \
     LEFT JOIN file_vault_original fvo \
       ON fvo.workspace_id = a.workspace_id \
      AND fvo.attachment_id = a.id \
      AND fvo.deleted_at IS NULL \
     LEFT JOIN member fvo_pub \
       ON fvo_pub.workspace_id = fvo.workspace_id \
      AND fvo_pub.id = fvo.published_by_member_id \
     JOIN channel c \
       ON c.workspace_id = a.workspace_id \
      AND c.id = COALESCE(fvo.anchor_channel_id, m.channel_id) \
     JOIN membership ms \
       ON ms.workspace_id = a.workspace_id \
      AND ms.channel_id = c.id \
      AND ms.member_id = $2 \
      AND ms.left_at IS NULL \
     JOIN member viewer \
       ON viewer.workspace_id = a.workspace_id \
      AND viewer.id = $2 \
      AND viewer.kind = 'human' \
      AND viewer.status = 'active' \
      AND viewer.deleted_at IS NULL \
     LEFT JOIN workspace_membership viewer_wm \
       ON viewer_wm.workspace_id = a.workspace_id \
      AND viewer_wm.member_id = $2";

/// Shared WHERE for authorized collection items:
/// `$1` = workspace_id, `$2` = viewer_member_id, `$3` = origin_channel_id filter,
/// `$4` = kind, `$5` = uploader_member_id, `$6` = from_ts, `$7` = to_ts_exclusive,
/// `$8` = like_pattern, `scope_param` = `'channel'` | `'workspace'`.
fn collection_item_where_sql(scope_param: &str) -> String {
    let kind_pred = file_kind_predicate("$4");
    format!(
        "fci.workspace_id = $1 \
         AND ( \
           ( \
             a.message_id IS NOT NULL \
             AND m.id IS NOT NULL \
             AND fvo.id IS NULL \
             AND (ms.history_from_seq IS NULL OR m.seq >= ms.history_from_seq) \
           ) \
           OR ( \
             {scope_param} = 'workspace' \
             AND a.message_id IS NULL \
             AND fvo.id IS NOT NULL \
             AND viewer_wm.role IS NOT NULL \
             AND viewer_wm.role <> 'guest' \
             AND ms.role <> 'guest' \
           ) \
         ) \
         AND ($3::uuid IS NULL OR c.id = $3) \
         AND {kind_pred} \
         AND ($5::uuid IS NULL OR COALESCE(fvo.published_by_member_id, a.uploader_member_id) = $5) \
         AND ($6::timestamptz IS NULL OR COALESCE(fvo.published_at, m.created_at) >= $6) \
         AND ($7::timestamptz IS NULL OR COALESCE(fvo.published_at, m.created_at) < $7) \
         AND ($8::text IS NULL OR a.name ILIKE $8 ESCAPE '\\')"
    )
}

/// Shared CTE defining `visible_collection`: collections in scope whose items and visible item
/// events have already been filtered by authorization and active query filters.
///
/// Only item add/remove/delete events whose underlying item is currently authorized for the viewer
/// advance `revision` and `updated_at` (#6648 security review / #6702): adding or removing a
/// hidden item leaves a non-reader's observed `revision`, `updated_at`, and sort order unchanged.
///
/// Parameters:
/// - `$1..$8`: [`collection_item_where_sql`]
/// - `$9`: `scope_text` (`'channel'` or `'workspace'`)
/// - `$10`: `scope_channel_id` (`Option<Uuid>`: `Some(ch)` for channel scope, `None` for workspace)
/// - `$11`: `has_item_filter` (`bool`)
/// - `$12`: `allow_empty_others` (`bool`: `false` when caller has a read floor in the channel,
///   preventing pre-join empty collection names from leaking)
fn visible_collection_cte_sql() -> String {
    let item_where = collection_item_where_sql("$9");
    format!(
        "WITH readable_counts AS ( \
           SELECT fci.collection_id, count(*)::bigint AS item_count \
             {COLLECTION_ITEM_AUTHORIZED_FROM} \
            WHERE {item_where} \
              AND ($9 <> 'channel' OR c.id = $10) \
            GROUP BY fci.collection_id \
         ), \
         visible_item_events AS ( \
           SELECT target_col.collection_id, \
                  count(*)::bigint AS event_count, \
                  max(e.created_at) AS last_event_at \
             FROM file_collection_event e \
             JOIN attachment ea \
               ON ea.workspace_id = e.workspace_id \
              AND ea.id = e.attachment_id \
             LEFT JOIN message em \
               ON em.workspace_id = ea.workspace_id \
              AND em.id = ea.message_id \
              AND em.channel_id = ea.channel_id \
              AND ea.message_id IS NOT NULL \
              AND em.state <> 'deleted' \
              AND em.deleted_at IS NULL \
             LEFT JOIN file_vault_original efvo \
               ON efvo.workspace_id = e.workspace_id \
              AND efvo.id = e.vault_original_id \
             JOIN membership ems \
               ON ems.workspace_id = e.workspace_id \
              AND ems.channel_id = COALESCE(efvo.anchor_channel_id, em.channel_id) \
              AND ems.member_id = $2 \
              AND ems.left_at IS NULL \
             JOIN member eviewer \
               ON eviewer.workspace_id = e.workspace_id \
              AND eviewer.id = $2 \
              AND eviewer.kind = 'human' \
              AND eviewer.status = 'active' \
              AND eviewer.deleted_at IS NULL \
             LEFT JOIN workspace_membership ewm \
               ON ewm.workspace_id = e.workspace_id \
              AND ewm.member_id = $2 \
             CROSS JOIN LATERAL ( \
               SELECT e.collection_id AS collection_id \
                WHERE e.collection_id IS NOT NULL \
               UNION ALL \
               SELECT cid AS collection_id \
                 FROM unnest(e.closed_collection_ids) AS cid \
             ) target_col \
            WHERE e.workspace_id = $1 \
              AND ( \
                ( \
                  e.vault_original_id IS NULL \
                  AND ea.message_id IS NOT NULL \
                  AND em.id IS NOT NULL \
                  AND (ems.history_from_seq IS NULL OR em.seq >= ems.history_from_seq) \
                  AND ($9 <> 'channel' OR em.channel_id = $10) \
                ) \
                OR ( \
                  e.vault_original_id IS NOT NULL \
                  AND efvo.id IS NOT NULL \
                  AND $9 = 'workspace' \
                  AND ewm.role IS NOT NULL \
                  AND ewm.role <> 'guest' \
                  AND ems.role <> 'guest' \
                ) \
              ) \
            GROUP BY target_col.collection_id \
         ), \
         visible_collection AS ( \
           SELECT fc.id, fc.scope, fc.channel_id, fc.name, fc.kind, \
                  fc.created_by_member_id, \
                  (fc.revision + COALESCE(ve.event_count, 0))::bigint AS revision, \
                  fc.created_at, \
                  GREATEST(fc.updated_at, COALESCE(ve.last_event_at, fc.updated_at)) AS updated_at, \
                  COALESCE(rc.item_count, 0)::bigint AS item_count \
             FROM file_collection fc \
             LEFT JOIN readable_counts rc ON rc.collection_id = fc.id \
             LEFT JOIN visible_item_events ve ON ve.collection_id = fc.id \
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
    let item_where = collection_item_where_sql("$12");
    let items_sql = format!(
        "WITH ranked AS ( \
           SELECT fci.id AS item_id, fci.collection_id, fci.added_by_member_id, \
                  fci.confirmed_by_member_id, fci.reason, fci.added_at, \
                  a.id AS attachment_id, a.name AS attachment_name, a.mime AS attachment_mime, \
                  a.size_bytes AS attachment_size_bytes, \
                  COALESCE(fvo.published_by_member_id, a.uploader_member_id) AS uploader_member_id, \
                  am.duration_ms AS media_duration_ms, am.width AS media_width, \
                  am.height AS media_height, (am.poster_mime IS NOT NULL) AS media_has_poster, \
                  c.name AS resolved_channel_name, \
                  m.id AS message_id, m.channel_id AS message_channel_id, \
                  m.seq AS message_seq, m.author_member_id, \
                  m.created_at AS message_created_at, m.root_id, \
                  fvo.id AS fvo_id, fvo.source AS fvo_source, \
                  fvo.anchor_channel_id AS fvo_anchor_channel_id, \
                  fvo.version_no AS fvo_version_no, \
                  fvo.published_by_member_id AS fvo_published_by_member_id, \
                  COALESCE(fvo_pub.status = 'active' AND fvo_pub.deleted_at IS NULL, false) AS fvo_published_by_active, \
                  fvo.published_at AS fvo_published_at, \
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
              AND ($11::uuid IS NULL OR c.id = $11) \
         ) \
         SELECT item_id, collection_id, added_by_member_id, confirmed_by_member_id, \
                reason, added_at, attachment_id, attachment_name, attachment_mime, \
                attachment_size_bytes, uploader_member_id, media_duration_ms, media_width, \
                media_height, media_has_poster, resolved_channel_name, \
                message_id, message_channel_id, message_seq, author_member_id, \
                message_created_at, root_id, \
                fvo_id, fvo_source, fvo_anchor_channel_id, fvo_version_no, \
                fvo_published_by_member_id, fvo_published_by_active, fvo_published_at \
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
        .bind(scope_text)
        .fetch_all(&mut *conn)
        .await?;

    let mut by_collection: std::collections::HashMap<Uuid, Vec<FileCollectionItemView>> =
        std::collections::HashMap::with_capacity(collections.len());
    for row in &item_rows {
        let collection_id: Uuid = row.try_get("collection_id")?;
        let attachment_id: Uuid = row.try_get("attachment_id")?;
        let channel_name: Option<String> = row.try_get("resolved_channel_name")?;
        let channel_name = channel_name.filter(|s| !s.is_empty());

        let message_id: Option<Uuid> = row.try_get("message_id")?;
        let message = if let Some(mid) = message_id {
            Some(FileMessageRef {
                id: mid,
                channel_id: row.try_get("message_channel_id")?,
                channel_name: channel_name.clone(),
                seq: row.try_get("message_seq")?,
                author_member_id: row.try_get("author_member_id")?,
                created_at: row.try_get("message_created_at")?,
                root_id: row.try_get("root_id")?,
            })
        } else {
            None
        };

        let fvo_id: Option<Uuid> = row.try_get("fvo_id")?;
        let vault_original = if let Some(vid) = fvo_id {
            let source_raw: String = row.try_get("fvo_source")?;
            let source = VaultFileSource::parse(&source_raw).ok_or_else(|| {
                DbError::Sqlx(sqlx::Error::Decode(Box::new(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!("unexpected file_vault_original.source: {source_raw}"),
                ))))
            })?;
            Some(VaultFileOriginRef {
                id: vid,
                source,
                anchor_channel_id: row.try_get("fvo_anchor_channel_id")?,
                anchor_channel_name: channel_name,
                version_no: row.try_get("fvo_version_no")?,
                published_by_member_id: row.try_get("fvo_published_by_member_id")?,
                published_by_active: row.try_get("fvo_published_by_active")?,
                published_at: row.try_get("fvo_published_at")?,
            })
        } else {
            None
        };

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
                message,
                vault_original,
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

// ===========================================================================
// Messageless workspace vault originals (ADR-0231 증보 #6249 · #6702)
// ===========================================================================

/// Shared authorized FROM/JOIN for reading active messageless workspace vault originals.
///
/// Enforces tenant binding, complete messageless attachment, live anchor-channel non-guest
/// membership (`ms.left_at IS NULL AND ms.role <> 'guest'`), active non-deleted human viewer,
/// non-guest workspace membership, and `channel_file_policy` (`cfp`) BEFORE any count, page
/// boundary, metadata, or byte read. Archived regular anchor channels stay readable to current
/// non-guest members (ADR-0231 D2 / D5 / 증보 §1 / ADR-0229 R20). The uploader is LEFT JOINed.
const VAULT_ORIGINAL_AUTHORIZED_FROM: &str = "FROM file_vault_original fvo \
     JOIN attachment a \
       ON a.workspace_id = fvo.workspace_id \
      AND a.id = fvo.attachment_id \
      AND a.status = 'complete' \
      AND a.message_id IS NULL \
     JOIN channel c \
       ON c.workspace_id = fvo.workspace_id \
      AND c.id = fvo.anchor_channel_id \
      AND c.kind IN ('public', 'private') \
     JOIN membership ms \
       ON ms.workspace_id = fvo.workspace_id \
      AND ms.channel_id = fvo.anchor_channel_id \
      AND ms.member_id = $2 \
      AND ms.left_at IS NULL \
      AND ms.role <> 'guest' \
     JOIN member viewer \
       ON viewer.workspace_id = fvo.workspace_id \
      AND viewer.id = $2 \
      AND viewer.kind = 'human' \
      AND viewer.status = 'active' \
      AND viewer.deleted_at IS NULL \
     JOIN workspace_membership viewer_wm \
       ON viewer_wm.workspace_id = fvo.workspace_id \
      AND viewer_wm.member_id = $2 \
      AND viewer_wm.role <> 'guest' \
     LEFT JOIN channel_file_policy cfp \
       ON cfp.workspace_id = fvo.workspace_id \
      AND cfp.channel_id = fvo.anchor_channel_id \
     LEFT JOIN member pub \
       ON pub.workspace_id = fvo.workspace_id \
      AND pub.id = fvo.published_by_member_id";

/// Anchor-channel policy predicate for workspace vault reads (ADR-0231 D5 · D6 · 증보 §1):
/// confidential channels and `channel_only` export channels stay closed in the workspace vault
/// even for live anchor-channel members; channels with no policy row keep the regular default.
const VAULT_ORIGINAL_ANCHOR_POLICY_OPEN: &str =
    "NOT COALESCE(cfp.is_confidential, false) AND COALESCE(cfp.export_scope, 'workspace') = 'workspace'";

/// Shared WHERE for authorized workspace vault original reads:
/// `$1` = workspace_id, `$2` = viewer_member_id, `$3` = anchor_channel_id filter,
/// `$4` = source filter, `$5` = kind filter, `$6` = uploader_member_id,
/// `$7` = from_ts, `$8` = to_ts_exclusive, `$9` = like_pattern.
fn vault_original_where_sql() -> String {
    let kind_pred = file_kind_predicate("$5");
    format!(
        "fvo.workspace_id = $1 \
         AND fvo.deleted_at IS NULL \
         AND {VAULT_ORIGINAL_ANCHOR_POLICY_OPEN} \
         AND ($3::uuid IS NULL OR fvo.anchor_channel_id = $3) \
         AND ($4::text IS NULL OR fvo.source = $4) \
         AND {kind_pred} \
         AND ($6::uuid IS NULL OR fvo.published_by_member_id = $6) \
         AND ($7::timestamptz IS NULL OR fvo.published_at >= $7) \
         AND ($8::timestamptz IS NULL OR fvo.published_at < $8) \
         AND ($9::text IS NULL OR a.name ILIKE $9 ESCAPE '\\')"
    )
}

/// Anchor-channel policy check for [`publish_vault_original_in_tx`] (ADR-0231 D5 · D6 · #7828).
fn vault_original_publish_policy_blocked_sql() -> String {
    let publish_policy = VAULT_ORIGINAL_ANCHOR_POLICY_OPEN;
    format!(
        "SELECT NOT ({publish_policy}) FROM channel_file_policy cfp \
          WHERE cfp.workspace_id = $1 AND cfp.channel_id = $2 FOR SHARE"
    )
}

/// Storage-layer publish function: promotes one completed messageless attachment into a single
/// published workspace vault original (`version_no = 1`) bound to one workspace, one closed source,
/// and one regular non-archived non-confidential anchor channel the publisher currently belongs to
/// (ADR-0231 D5 · D6 · 증보 #6249 1절 · #6702 · #7828).
///
/// Multi-file batch jobs, storage quota reservations, and upload HTTP routes belong to the next
/// slice.
pub async fn publish_vault_original_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    publisher_member_id: Uuid,
    attachment_id: Uuid,
    anchor_channel_id: Uuid,
    source: VaultFileSource,
    via_token_id: Option<Uuid>,
) -> Result<Result<PublishedVaultOriginal, VaultOriginalPublishError>, DbError> {
    // 1. Publisher must be an active non-deleted non-guest human in this workspace.
    //    Lock FOR SHARE (matching file_policy.rs lock order: wm/m -> channel -> membership -> cfp)
    //    so concurrent workspace revocation/demotion serializes before publication.
    let publisher_role: Option<String> = sqlx::query_scalar(
        "SELECT wm.role::text \
           FROM workspace_membership wm \
           JOIN member m \
             ON m.workspace_id = wm.workspace_id \
            AND m.id = wm.member_id \
          WHERE wm.workspace_id = $1 \
            AND wm.member_id = $2 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
          FOR SHARE OF wm, m",
    )
    .bind(workspace_id)
    .bind(publisher_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(ws_role) = publisher_role
        .as_deref()
        .and_then(WorkspaceRole::from_db_label)
    else {
        return Ok(Err(VaultOriginalPublishError::PublisherNotEligible));
    };
    if ws_role == WorkspaceRole::Guest {
        return Ok(Err(VaultOriginalPublishError::PublisherNotEligible));
    }

    // 2. Lock anchor channel FOR UPDATE so concurrent archives or first-time confidential policy
    //    inserts (which hold FOR KEY SHARE on channel via FK) serialize cleanly.
    let ch_row = sqlx::query(
        "SELECT c.kind::text AS kind, c.archived_at \
           FROM channel c \
          WHERE c.workspace_id = $1 \
            AND c.id = $2 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(anchor_channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(ch_row) = ch_row else {
        return Ok(Err(VaultOriginalPublishError::AnchorChannelNotFound));
    };
    let ch_kind: String = ch_row.try_get("kind")?;
    let archived_at: Option<DateTime<Utc>> = ch_row.try_get("archived_at")?;

    // Check live membership (FOR SHARE so concurrent leave/kick/demote serializes) before channel
    // kind, archived state, and confidential policy so non-members cannot probe private channels.
    let channel_role_raw: Option<String> = sqlx::query_scalar(
        "SELECT ms.role::text \
           FROM membership ms \
          WHERE ms.workspace_id = $1 \
            AND ms.channel_id = $2 \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(anchor_channel_id)
    .bind(publisher_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(channel_role) = channel_role_raw
        .as_deref()
        .and_then(WorkspaceRole::from_db_label)
    else {
        return Ok(Err(VaultOriginalPublishError::NotAnchorChannelMember));
    };
    if channel_role == WorkspaceRole::Guest {
        return Ok(Err(VaultOriginalPublishError::PublisherNotEligible));
    }
    if !matches!(ch_kind.as_str(), "public" | "private") {
        return Ok(Err(VaultOriginalPublishError::AnchorChannelNotRegular));
    }
    if archived_at.is_some() {
        return Ok(Err(VaultOriginalPublishError::AnchorChannelArchived));
    }

    // Refuse confidential or channel_only anchor channels inside the same transaction; FOR SHARE
    // serializes against concurrent UPDATE channel_file_policy transactions.
    let policy_sql = vault_original_publish_policy_blocked_sql();
    let policy_blocked = sqlx::query_scalar::<_, bool>(&policy_sql)
        .bind(workspace_id)
        .bind(anchor_channel_id)
        .fetch_optional(&mut *conn)
        .await?
        .unwrap_or(false);
    if policy_blocked {
        return Ok(Err(VaultOriginalPublishError::AnchorChannelConfidential));
    }

    // 3. Lock the target attachment FOR UPDATE so concurrent message binds, schedules, or reclaim
    //    sweeps serialize cleanly against publication.
    let att_row = sqlx::query(
        "SELECT a.status, a.uploader_member_id, a.channel_id, a.message_id, a.reserved, \
                a.drive_file_id \
           FROM attachment a \
          WHERE a.workspace_id = $1 \
            AND a.id = $2 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(attachment_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(att_row) = att_row else {
        return Ok(Err(VaultOriginalPublishError::AttachmentNotFound));
    };
    let status: String = att_row.try_get("status")?;
    let uploader: Uuid = att_row.try_get("uploader_member_id")?;
    let att_channel: Uuid = att_row.try_get("channel_id")?;
    let message_id: Option<Uuid> = att_row.try_get("message_id")?;
    let reserved: bool = att_row.try_get("reserved")?;
    let drive_file_id: Option<String> = att_row.try_get("drive_file_id")?;

    if status != "complete" || drive_file_id.is_none() {
        return Ok(Err(VaultOriginalPublishError::AttachmentNotComplete));
    }
    if uploader != publisher_member_id {
        return Ok(Err(VaultOriginalPublishError::ForeignUploader));
    }
    if message_id.is_some() {
        return Ok(Err(
            VaultOriginalPublishError::AttachmentAlreadyBoundToMessage,
        ));
    }
    if reserved {
        return Ok(Err(VaultOriginalPublishError::AttachmentReserved));
    }
    if att_channel != anchor_channel_id {
        return Ok(Err(VaultOriginalPublishError::AnchorChannelMismatch));
    }

    // 4. Refuse duplicate publication of the same attachment.
    let already_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS( \
           SELECT 1 FROM file_vault_original \
            WHERE workspace_id = $1 AND attachment_id = $2 \
         )",
    )
    .bind(workspace_id)
    .bind(attachment_id)
    .fetch_one(&mut *conn)
    .await?;
    if already_exists {
        return Ok(Err(VaultOriginalPublishError::AlreadyPublished));
    }

    // 5. Insert single original row (version_no = 1) + audit trail (no file name).
    let inserted = sqlx::query(
        "INSERT INTO file_vault_original \
           (workspace_id, attachment_id, source, anchor_channel_id, version_no, published_by_member_id) \
         VALUES ($1, $2, $3, $4, 1, $5) \
         RETURNING id, version_no, published_at",
    )
    .bind(workspace_id)
    .bind(attachment_id)
    .bind(source.as_wire())
    .bind(anchor_channel_id)
    .bind(publisher_member_id)
    .fetch_one(&mut *conn)
    .await?;

    let id: Uuid = inserted.try_get("id")?;
    let version_no: i32 = inserted.try_get("version_no")?;
    let published_at: DateTime<Utc> = inserted.try_get("published_at")?;

    write_audit(
        &mut *conn,
        &AuditEntry::new(workspace_id, "file_vault_original.published")
            .by(publisher_member_id)
            .about_optional(None)
            .target("file_vault_original", id)
            .via_token(via_token_id)
            .with_schema(
                "momo.file_vault_original.published.v1",
                json!({
                    "attachment_id": attachment_id.to_string(),
                    "anchor_channel_id": anchor_channel_id.to_string(),
                    "source": source.as_wire(),
                    "version_no": version_no,
                }),
            ),
    )
    .await?;

    Ok(Ok(PublishedVaultOriginal {
        id,
        workspace_id,
        attachment_id,
        source,
        anchor_channel_id,
        version_no,
        published_by_member_id: publisher_member_id,
        published_at,
    }))
}

fn decode_vault_original_view(
    row: &sqlx::postgres::PgRow,
) -> Result<VaultFileOriginalView, DbError> {
    let source_raw: String = row.try_get("source")?;
    let source = VaultFileSource::parse(&source_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("unexpected file_vault_original.source: {source_raw}"),
        ))))
    })?;
    let att_id: Uuid = row.try_get("attachment_id")?;
    let channel_name: Option<String> = row.try_get("anchor_channel_name")?;
    Ok(VaultFileOriginalView {
        id: row.try_get("id")?,
        source,
        anchor_channel_id: row.try_get("anchor_channel_id")?,
        anchor_channel_name: channel_name.filter(|s| !s.is_empty()),
        version_no: row.try_get("version_no")?,
        published_by_member_id: row.try_get("published_by_member_id")?,
        published_by_active: row.try_get("published_by_active")?,
        published_at: row.try_get("published_at")?,
        attachment: MessageAttachment {
            id: att_id.to_string(),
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
    })
}

/// Read one page + readable-only total of active messageless workspace vault originals for
/// `viewer_member_id` inside a `REPEATABLE READ, READ ONLY` tenant snapshot.
pub async fn list_vault_originals_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    filters: &VaultFileOriginalFilters,
    after: Option<(DateTime<Utc>, Uuid)>,
    limit: i64,
) -> Result<VaultFileOriginalPage, DbError> {
    let limit = limit.clamp(1, FILE_LIST_PAGE_MAX);
    let where_sql = vault_original_where_sql();
    let source_word = filters.source.map(VaultFileSource::as_wire);
    let kind_word = filters.kind.map(FileKindFilter::as_wire);
    let from_ts = filters.from_timestamp();
    let to_ts = filters.to_timestamp_exclusive();
    let like_pat = filters.like_pattern();

    // 1. Readable-only total (hidden channels and deleted originals add 0).
    let count_sql =
        format!("SELECT count(*)::bigint {VAULT_ORIGINAL_AUTHORIZED_FROM} WHERE {where_sql}");
    let total: i64 = sqlx::query_scalar(&count_sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(filters.anchor_channel_id)
        .bind(source_word)
        .bind(kind_word)
        .bind(filters.uploader_member_id)
        .bind(from_ts)
        .bind(to_ts)
        .bind(like_pat.as_deref())
        .fetch_one(&mut *conn)
        .await?;

    // 2. One page ordered newest published first (`published_at DESC, id DESC`).
    let list_sql = format!(
        "SELECT fvo.id, fvo.source, fvo.anchor_channel_id, c.name AS anchor_channel_name, \
                fvo.version_no, fvo.published_by_member_id, \
                COALESCE(pub.status = 'active' AND pub.deleted_at IS NULL, false) AS published_by_active, \
                fvo.published_at, \
                a.id AS attachment_id, a.name AS attachment_name, a.mime AS attachment_mime, \
                a.size_bytes AS attachment_size_bytes, \
                am.duration_ms AS media_duration_ms, am.width AS media_width, \
                am.height AS media_height, (am.poster_mime IS NOT NULL) AS media_has_poster \
           {VAULT_ORIGINAL_AUTHORIZED_FROM} \
           LEFT JOIN attachment_media am \
             ON am.workspace_id = a.workspace_id \
            AND am.attachment_id = a.id \
          WHERE {where_sql} \
            AND ($10::timestamptz IS NULL OR (fvo.published_at, fvo.id) < ($10, $11)) \
          ORDER BY fvo.published_at DESC, fvo.id DESC \
          LIMIT $12"
    );
    let rows = sqlx::query(&list_sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(filters.anchor_channel_id)
        .bind(source_word)
        .bind(kind_word)
        .bind(filters.uploader_member_id)
        .bind(from_ts)
        .bind(to_ts)
        .bind(like_pat.as_deref())
        .bind(after.map(|(at, _)| at))
        .bind(after.map(|(_, id)| id))
        .bind(limit + 1)
        .fetch_all(&mut *conn)
        .await?;

    let mut items = Vec::with_capacity(rows.len());
    let mut places = Vec::with_capacity(rows.len());
    for row in &rows {
        let view = decode_vault_original_view(row)?;
        places.push((view.published_at, view.id));
        items.push(view);
    }

    let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
    let next = if items.len() > page_len {
        items.truncate(page_len);
        places.get(page_len - 1).copied()
    } else {
        None
    };

    Ok(VaultFileOriginalPage { items, next, total })
}

/// Read metadata for one active messageless vault original if and only if `viewer_member_id` is
/// currently an active non-guest human member of its anchor channel and the anchor channel's
/// current file policy allows workspace vault reads (not confidential / not `channel_only`).
pub async fn load_readable_vault_original_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    original_id: Uuid,
) -> Result<Option<VaultFileOriginalView>, DbError> {
    let sql = format!(
        "SELECT fvo.id, fvo.source, fvo.anchor_channel_id, c.name AS anchor_channel_name, \
                fvo.version_no, fvo.published_by_member_id, \
                COALESCE(pub.status = 'active' AND pub.deleted_at IS NULL, false) AS published_by_active, \
                fvo.published_at, \
                a.id AS attachment_id, a.name AS attachment_name, a.mime AS attachment_mime, \
                a.size_bytes AS attachment_size_bytes, \
                am.duration_ms AS media_duration_ms, am.width AS media_width, \
                am.height AS media_height, (am.poster_mime IS NOT NULL) AS media_has_poster \
           {VAULT_ORIGINAL_AUTHORIZED_FROM} \
           LEFT JOIN attachment_media am \
             ON am.workspace_id = a.workspace_id \
            AND am.attachment_id = a.id \
          WHERE fvo.workspace_id = $1 \
            AND fvo.id = $3 \
            AND fvo.deleted_at IS NULL \
            AND {VAULT_ORIGINAL_ANCHOR_POLICY_OPEN}"
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(original_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref().map(decode_vault_original_view).transpose()
}

/// Load the underlying complete [`Attachment`] for one active messageless vault original if and
/// only if `viewer_member_id` is currently an active non-guest human member of its anchor channel
/// and the anchor channel's current file policy allows workspace vault reads.
///
/// Used by `GET|HEAD /v1/workspaces/{ws}/file-vault/originals/{id}/content`.
pub async fn load_readable_vault_original_attachment_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    original_id: Uuid,
) -> Result<Option<Attachment>, DbError> {
    let content_policy = VAULT_ORIGINAL_ANCHOR_POLICY_OPEN;
    let sql = format!(
        "SELECT a.id, a.channel_id, a.uploader_member_id, a.message_id, a.drive_file_id, \
                a.name, a.mime, a.size_bytes, a.status, a.created_at \
           {VAULT_ORIGINAL_AUTHORIZED_FROM} \
          WHERE fvo.workspace_id = $1 \
            AND fvo.id = $3 \
            AND fvo.deleted_at IS NULL \
            AND {content_policy}"
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(original_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.map(|row| -> Result<Attachment, sqlx::Error> {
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
    })
    .transpose()
    .map_err(DbError::from)
}

struct VaultOriginalDeleteContext {
    original_id: Uuid,
    attachment_id: Uuid,
    anchor_channel_id: Uuid,
    version_no: i32,
    decision: VaultDeleteDecision,
}

async fn inspect_vault_original_delete_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    original_id: Uuid,
    for_update: bool,
) -> Result<Option<VaultOriginalDeleteContext>, DbError> {
    let actor_ws_role_raw: Option<String> = sqlx::query_scalar(
        "SELECT wm.role::text \
           FROM workspace_membership wm \
           JOIN member m \
             ON m.workspace_id = wm.workspace_id \
            AND m.id = wm.member_id \
          WHERE wm.workspace_id = $1 \
            AND wm.member_id = $2 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(actor_ws_role) = actor_ws_role_raw
        .as_deref()
        .and_then(WorkspaceRole::from_db_label)
    else {
        return Ok(Some(VaultOriginalDeleteContext {
            original_id,
            attachment_id: Uuid::nil(),
            anchor_channel_id: Uuid::nil(),
            version_no: 0,
            decision: VaultDeleteDecision::RefuseForbidden,
        }));
    };
    if actor_ws_role == WorkspaceRole::Guest {
        return Ok(Some(VaultOriginalDeleteContext {
            original_id,
            attachment_id: Uuid::nil(),
            anchor_channel_id: Uuid::nil(),
            version_no: 0,
            decision: VaultDeleteDecision::RefuseForbidden,
        }));
    }

    let lock_sql = if for_update { " FOR UPDATE" } else { "" };
    let target_sql = format!(
        "SELECT id, attachment_id, anchor_channel_id, version_no, published_by_member_id, \
                deleted_at \
           FROM file_vault_original \
          WHERE workspace_id = $1 \
            AND id = $2{lock_sql}"
    );
    let target = sqlx::query(&target_sql)
        .bind(workspace_id)
        .bind(original_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(target) = target else {
        return Ok(None);
    };
    let deleted_at: Option<DateTime<Utc>> = target.try_get("deleted_at")?;
    if deleted_at.is_some() {
        return Ok(None);
    }

    let attachment_id: Uuid = target.try_get("attachment_id")?;
    let anchor_channel_id: Uuid = target.try_get("anchor_channel_id")?;
    let version_no: i32 = target.try_get("version_no")?;
    let published_by: Uuid = target.try_get("published_by_member_id")?;

    let actor_channel_role_raw: Option<String> = sqlx::query_scalar(
        "SELECT ms.role::text \
           FROM membership ms \
          WHERE ms.workspace_id = $1 \
            AND ms.channel_id = $2 \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(anchor_channel_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let actor_channel_role = actor_channel_role_raw
        .as_deref()
        .and_then(WorkspaceRole::from_db_label);

    let any_primary_deleter_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 \
             FROM member p \
             JOIN workspace_membership pwm \
               ON pwm.workspace_id = p.workspace_id \
              AND pwm.member_id = p.id \
              AND pwm.role <> 'guest' \
             JOIN membership pms \
               ON pms.workspace_id = p.workspace_id \
              AND pms.channel_id = $2 \
              AND pms.member_id = p.id \
              AND pms.left_at IS NULL \
              AND pms.role <> 'guest' \
            WHERE p.workspace_id = $1 \
              AND p.kind = 'human' \
              AND p.status = 'active' \
              AND p.deleted_at IS NULL \
              AND ( \
                p.id = $3 \
                OR pms.role IN ('owner', 'admin') \
                OR pwm.role IN ('owner', 'admin') \
              ) \
         )",
    )
    .bind(workspace_id)
    .bind(anchor_channel_id)
    .bind(published_by)
    .fetch_one(&mut *conn)
    .await?;

    let decision = judge_vault_original_delete(
        actor_ws_role,
        actor_member_id == published_by,
        actor_channel_role,
        any_primary_deleter_exists,
    );

    Ok(Some(VaultOriginalDeleteContext {
        original_id,
        attachment_id,
        anchor_channel_id,
        version_no,
        decision,
    }))
}

/// Evaluate deletion eligibility and confirmation preview for one messageless vault original
/// inside a `REPEATABLE READ, READ ONLY` transaction.
///
/// For `VaultDeleteMode::WorkspaceAdminFallback` (all 3 primary deleters absent), file name and
/// anchor channel name are never fetched and always returned as `None` (ADR-0231 증보 #6249 나 ·
/// #6702 AC-7).
pub async fn check_vault_original_deletion_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    original_id: Uuid,
) -> Result<VaultDeleteCheckOutcome, DbError> {
    let Some(ctx) = inspect_vault_original_delete_in_tx(
        conn,
        workspace_id,
        actor_member_id,
        original_id,
        false,
    )
    .await?
    else {
        return Ok(VaultDeleteCheckOutcome::NotFound);
    };

    let mode = match ctx.decision {
        VaultDeleteDecision::AllowPrimary => VaultDeleteMode::Primary,
        VaultDeleteDecision::AllowWorkspaceAdminFallback => VaultDeleteMode::WorkspaceAdminFallback,
        VaultDeleteDecision::RefusePrimaryDeleterPresent => {
            return Ok(VaultDeleteCheckOutcome::RefusePrimaryDeleterPresent);
        }
        VaultDeleteDecision::RefuseForbidden => {
            return Ok(VaultDeleteCheckOutcome::RefuseForbidden);
        }
        VaultDeleteDecision::RefuseNotFound => {
            return Ok(VaultDeleteCheckOutcome::NotFound);
        }
    };

    let open_reference_count: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint \
           FROM file_collection_item \
          WHERE workspace_id = $1 \
            AND attachment_id = $2",
    )
    .bind(workspace_id)
    .bind(ctx.attachment_id)
    .fetch_one(&mut *conn)
    .await?;

    // Primary deleters already sit in the anchor channel; fallback workspace admins outside the
    // channel must receive 0 occurrences of file name and channel name.
    let (file_name, anchor_channel_id, anchor_channel_name) = match mode {
        VaultDeleteMode::Primary => {
            let meta = sqlx::query(
                "SELECT a.name AS file_name, c.name AS channel_name \
                   FROM attachment a \
                   JOIN channel c \
                     ON c.workspace_id = a.workspace_id \
                    AND c.id = $3 \
                  WHERE a.workspace_id = $1 \
                    AND a.id = $2",
            )
            .bind(workspace_id)
            .bind(ctx.attachment_id)
            .bind(ctx.anchor_channel_id)
            .fetch_optional(&mut *conn)
            .await?;
            match meta {
                Some(row) => {
                    let fname: String = row.try_get("file_name")?;
                    let cname: Option<String> = row.try_get("channel_name")?;
                    (
                        Some(fname),
                        Some(ctx.anchor_channel_id),
                        cname.filter(|s| !s.is_empty()),
                    )
                }
                None => (None, Some(ctx.anchor_channel_id), None),
            }
        }
        VaultDeleteMode::WorkspaceAdminFallback => (None, None, None),
    };

    Ok(VaultDeleteCheckOutcome::Allowed {
        original_id: ctx.original_id,
        version_no: ctx.version_no,
        mode,
        open_reference_count,
        file_name,
        anchor_channel_id,
        anchor_channel_name,
    })
}

/// Delete one active messageless vault original inside a writable tenant transaction.
///
/// Enforces the exact 3-primary-deleters + 0-of-3 redacted workspace-admin fallback rule under
/// `FOR UPDATE`, immediately closes all open `file_collection_item` references for that version's
/// attachment, records exactly one `original_deleted` row in `file_collection_event` (actor,
/// timestamp, version — never file name or channel name), and appends an `audit_log` entry.
pub async fn delete_vault_original_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    original_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<VaultDeleteOutcome, DbError> {
    let Some(ctx) =
        inspect_vault_original_delete_in_tx(conn, workspace_id, actor_member_id, original_id, true)
            .await?
    else {
        return Ok(VaultDeleteOutcome::NotFound);
    };

    let mode = match ctx.decision {
        VaultDeleteDecision::AllowPrimary => VaultDeleteMode::Primary,
        VaultDeleteDecision::AllowWorkspaceAdminFallback => VaultDeleteMode::WorkspaceAdminFallback,
        VaultDeleteDecision::RefusePrimaryDeleterPresent => {
            return Ok(VaultDeleteOutcome::RefusePrimaryDeleterPresent);
        }
        VaultDeleteDecision::RefuseForbidden => {
            return Ok(VaultDeleteOutcome::RefuseForbidden);
        }
        VaultDeleteDecision::RefuseNotFound => {
            return Ok(VaultDeleteOutcome::NotFound);
        }
    };

    let is_fallback = mode == VaultDeleteMode::WorkspaceAdminFallback;
    let deleted_at: Option<DateTime<Utc>> = sqlx::query_scalar(
        "UPDATE file_vault_original \
            SET deleted_at = now(), \
                deleted_by_member_id = $3, \
                deleted_via_fallback = $4 \
          WHERE workspace_id = $1 \
            AND id = $2 \
            AND deleted_at IS NULL \
         RETURNING deleted_at",
    )
    .bind(workspace_id)
    .bind(ctx.original_id)
    .bind(actor_member_id)
    .bind(is_fallback)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(deleted_at) = deleted_at else {
        return Ok(VaultDeleteOutcome::NotFound);
    };

    let closed_collection_ids: Vec<Uuid> = sqlx::query_scalar(
        "DELETE FROM file_collection_item \
          WHERE workspace_id = $1 \
            AND attachment_id = $2 \
         RETURNING collection_id",
    )
    .bind(workspace_id)
    .bind(ctx.attachment_id)
    .fetch_all(&mut *conn)
    .await?;
    let closed_reference_count = i64::try_from(closed_collection_ids.len()).unwrap_or(i64::MAX);

    // One change-log row carrying actor, timestamp, and version — zero file or channel names.
    sqlx::query(
        "INSERT INTO file_collection_event \
           (workspace_id, event_kind, collection_id, attachment_id, vault_original_id, \
            version_no, actor_member_id, closed_collection_ids, detail, created_at) \
         VALUES ($1, 'original_deleted', NULL, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(workspace_id)
    .bind(ctx.attachment_id)
    .bind(ctx.original_id)
    .bind(ctx.version_no)
    .bind(actor_member_id)
    .bind(&closed_collection_ids)
    .bind(json!({
        "mode": mode.as_wire(),
        "closed_reference_count": closed_reference_count,
    }))
    .bind(deleted_at)
    .execute(&mut *conn)
    .await?;

    write_audit(
        &mut *conn,
        &AuditEntry::new(workspace_id, "file_vault_original.deleted")
            .by(actor_member_id)
            .about_optional(None)
            .target("file_vault_original", ctx.original_id)
            .via_token(via_token_id)
            .with_schema(
                "momo.file_vault_original.deleted.v1",
                json!({
                    "attachment_id": ctx.attachment_id.to_string(),
                    "version_no": ctx.version_no,
                    "mode": mode.as_wire(),
                    "closed_reference_count": closed_reference_count,
                }),
            ),
    )
    .await?;

    Ok(VaultDeleteOutcome::Deleted {
        original_id: ctx.original_id,
        version_no: ctx.version_no,
        deleted_at,
        closed_reference_count,
        mode,
    })
}

// ===========================================================================
// Storage-layer collection item add/remove with read-floor + event isolation
// (#6648 security review / #6702 AC-4 · AC-16 · AC-17)
// ===========================================================================

struct AuthorizedItemSource {
    channel_id: Uuid,
    vault_original_id: Option<Uuid>,
    version_no: Option<i32>,
}

async fn load_authorized_item_source_for_write_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    collection_scope: &str,
    attachment_id: Uuid,
) -> Result<Option<AuthorizedItemSource>, DbError> {
    let row = sqlx::query(
        "SELECT c.id AS resolved_channel_id, fvo.id AS vault_original_id, fvo.version_no \
           FROM attachment a \
           LEFT JOIN message m \
             ON m.workspace_id = a.workspace_id \
            AND m.id = a.message_id \
            AND m.channel_id = a.channel_id \
            AND a.message_id IS NOT NULL \
            AND m.state <> 'deleted' \
            AND m.deleted_at IS NULL \
           LEFT JOIN file_vault_original fvo \
             ON fvo.workspace_id = a.workspace_id \
            AND fvo.attachment_id = a.id \
            AND fvo.deleted_at IS NULL \
           JOIN channel c \
             ON c.workspace_id = a.workspace_id \
            AND c.id = COALESCE(fvo.anchor_channel_id, m.channel_id) \
           JOIN membership ms \
             ON ms.workspace_id = a.workspace_id \
            AND ms.channel_id = c.id \
            AND ms.member_id = $2 \
            AND ms.left_at IS NULL \
           JOIN member viewer \
             ON viewer.workspace_id = a.workspace_id \
            AND viewer.id = $2 \
            AND viewer.kind = 'human' \
            AND viewer.status = 'active' \
            AND viewer.deleted_at IS NULL \
           LEFT JOIN workspace_membership viewer_wm \
             ON viewer_wm.workspace_id = a.workspace_id \
            AND viewer_wm.member_id = $2 \
          WHERE a.workspace_id = $1 \
            AND a.id = $3 \
            AND a.status = 'complete' \
            AND ( \
              ( \
                a.message_id IS NOT NULL \
                AND m.id IS NOT NULL \
                AND fvo.id IS NULL \
                AND c.kind IN ('public', 'private') \
                AND (ms.history_from_seq IS NULL OR m.seq >= ms.history_from_seq) \
              ) \
              OR ( \
                $4 = 'workspace' \
                AND a.message_id IS NULL \
                AND fvo.id IS NOT NULL \
                AND c.kind IN ('public', 'private') \
                AND viewer_wm.role IS NOT NULL \
                AND viewer_wm.role <> 'guest' \
                AND ms.role <> 'guest' \
              ) \
            ) \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .bind(attachment_id)
    .bind(collection_scope)
    .fetch_optional(&mut *conn)
    .await?;

    row.map(|r| -> Result<AuthorizedItemSource, sqlx::Error> {
        Ok(AuthorizedItemSource {
            channel_id: r.try_get("resolved_channel_id")?,
            vault_original_id: r.try_get("vault_original_id")?,
            version_no: r.try_get("version_no")?,
        })
    })
    .transpose()
    .map_err(DbError::from)
}

/// Add one readable attachment (live message attachment or active workspace vault original) to a
/// `file_collection` inside a tenant transaction.
///
/// Enforces target collection authorization, origin-channel live membership, and per-message
/// `history_from_seq` read floor (AC-17). Records one `item_added` event in
/// `file_collection_event` without mutating `file_collection.revision` or `updated_at`, so adding
/// a hidden item never leaks through revision numbers or timestamps to non-readers (AC-16).
pub async fn add_file_collection_item_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    collection_id: Uuid,
    attachment_id: Uuid,
    reason: Option<&str>,
) -> Result<Result<Uuid, FileCollectionItemWriteError>, DbError> {
    let actor_ws_role_raw: Option<String> = sqlx::query_scalar(
        "SELECT wm.role::text \
           FROM workspace_membership wm \
           JOIN member m \
             ON m.workspace_id = wm.workspace_id \
            AND m.id = wm.member_id \
          WHERE wm.workspace_id = $1 \
            AND wm.member_id = $2 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(actor_ws_role) = actor_ws_role_raw
        .as_deref()
        .and_then(WorkspaceRole::from_db_label)
    else {
        return Ok(Err(FileCollectionItemWriteError::NotEligible));
    };

    let col_row = sqlx::query(
        "SELECT fc.scope, fc.channel_id, fc.kind, c.archived_at, c.kind::text AS ch_kind, \
                ms.role::text AS actor_ch_role \
           FROM file_collection fc \
           LEFT JOIN channel c \
             ON c.workspace_id = fc.workspace_id \
            AND c.id = fc.channel_id \
           LEFT JOIN membership ms \
             ON ms.workspace_id = fc.workspace_id \
            AND ms.channel_id = fc.channel_id \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
          WHERE fc.workspace_id = $1 \
            AND fc.id = $2 \
          FOR SHARE OF fc",
    )
    .bind(workspace_id)
    .bind(collection_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(col_row) = col_row else {
        return Ok(Err(FileCollectionItemWriteError::CollectionNotFound));
    };
    let scope: String = col_row.try_get("scope")?;
    let col_channel_id: Option<Uuid> = col_row.try_get("channel_id")?;
    let col_kind: String = col_row.try_get("kind")?;
    let archived_at: Option<DateTime<Utc>> = col_row.try_get("archived_at")?;
    let ch_kind: Option<String> = col_row.try_get("ch_kind")?;
    let actor_ch_role_raw: Option<String> = col_row.try_get("actor_ch_role")?;

    if scope == "workspace" {
        if actor_ws_role == WorkspaceRole::Guest {
            return Ok(Err(FileCollectionItemWriteError::NotEligible));
        }
    } else {
        if !matches!(ch_kind.as_deref(), Some("public" | "private")) {
            return Ok(Err(FileCollectionItemWriteError::CollectionNotFound));
        }
        let Some(actor_ch_role) = actor_ch_role_raw
            .as_deref()
            .and_then(WorkspaceRole::from_db_label)
        else {
            return Ok(Err(FileCollectionItemWriteError::CollectionNotFound));
        };
        if archived_at.is_some() {
            return Ok(Err(FileCollectionItemWriteError::CollectionArchived));
        }
        if (actor_ws_role == WorkspaceRole::Guest || actor_ch_role == WorkspaceRole::Guest)
            && col_kind != "manual"
        {
            return Ok(Err(FileCollectionItemWriteError::NotEligible));
        }
    }

    let Some(source) = load_authorized_item_source_for_write_in_tx(
        conn,
        workspace_id,
        actor_member_id,
        &scope,
        attachment_id,
    )
    .await?
    else {
        return Ok(Err(FileCollectionItemWriteError::AttachmentNotReadable));
    };

    if scope == "channel" && col_channel_id != Some(source.channel_id) {
        return Ok(Err(FileCollectionItemWriteError::ChannelMismatch));
    }

    let item_id = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO file_collection_item \
           (workspace_id, collection_id, attachment_id, added_by_member_id, reason) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (workspace_id, collection_id, attachment_id) DO NOTHING \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(collection_id)
    .bind(attachment_id)
    .bind(actor_member_id)
    .bind(reason)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(item_id) = item_id else {
        return Ok(Err(FileCollectionItemWriteError::DuplicateItem));
    };

    sqlx::query(
        "INSERT INTO file_collection_event \
           (workspace_id, event_kind, collection_id, attachment_id, vault_original_id, \
            version_no, actor_member_id) \
         VALUES ($1, 'item_added', $2, $3, $4, $5, $6)",
    )
    .bind(workspace_id)
    .bind(collection_id)
    .bind(attachment_id)
    .bind(source.vault_original_id)
    .bind(source.version_no)
    .bind(actor_member_id)
    .execute(&mut *conn)
    .await?;

    Ok(Ok(item_id))
}

/// Remove one item from a `file_collection` inside a tenant transaction.
///
/// Enforces collection edit authority (ADR-0231 D2) AND origin-channel live membership + read
/// floor on the target item (AC-17). Records one `item_removed` event in `file_collection_event`
/// without mutating `file_collection.revision` or `updated_at`, so removing a hidden item never
/// leaks through revision numbers or timestamps to non-readers (AC-16).
pub async fn remove_file_collection_item_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    collection_id: Uuid,
    attachment_id: Uuid,
) -> Result<Result<(), FileCollectionItemWriteError>, DbError> {
    let actor_ws_role_raw: Option<String> = sqlx::query_scalar(
        "SELECT wm.role::text \
           FROM workspace_membership wm \
           JOIN member m \
             ON m.workspace_id = wm.workspace_id \
            AND m.id = wm.member_id \
          WHERE wm.workspace_id = $1 \
            AND wm.member_id = $2 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(actor_ws_role) = actor_ws_role_raw
        .as_deref()
        .and_then(WorkspaceRole::from_db_label)
    else {
        return Ok(Err(FileCollectionItemWriteError::NotEligible));
    };

    let col_row = sqlx::query(
        "SELECT fc.scope, fc.channel_id, fc.kind, fc.created_by_member_id, \
                ms.role::text AS actor_ch_role \
           FROM file_collection fc \
           LEFT JOIN membership ms \
             ON ms.workspace_id = fc.workspace_id \
            AND ms.channel_id = fc.channel_id \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
          WHERE fc.workspace_id = $1 \
            AND fc.id = $2 \
          FOR SHARE OF fc",
    )
    .bind(workspace_id)
    .bind(collection_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(col_row) = col_row else {
        return Ok(Err(FileCollectionItemWriteError::CollectionNotFound));
    };
    let scope: String = col_row.try_get("scope")?;
    let col_kind: String = col_row.try_get("kind")?;
    let created_by: Uuid = col_row.try_get("created_by_member_id")?;
    let actor_ch_role = col_row
        .try_get::<Option<String>, _>("actor_ch_role")?
        .as_deref()
        .and_then(WorkspaceRole::from_db_label);

    let can_edit = if scope == "workspace" {
        actor_ws_role != WorkspaceRole::Guest
            && (created_by == actor_member_id || actor_ws_role.is_admin())
    } else {
        let Some(ch_role) = actor_ch_role else {
            return Ok(Err(FileCollectionItemWriteError::CollectionNotFound));
        };
        if actor_ws_role == WorkspaceRole::Guest || ch_role == WorkspaceRole::Guest {
            created_by == actor_member_id && col_kind == "manual"
        } else {
            created_by == actor_member_id || ch_role.is_admin() || actor_ws_role.is_admin()
        }
    };
    if !can_edit {
        return Ok(Err(FileCollectionItemWriteError::NotEligible));
    }

    // Target item must be readable by the actor (live channel membership + read floor).
    let Some(source) = load_authorized_item_source_for_write_in_tx(
        conn,
        workspace_id,
        actor_member_id,
        &scope,
        attachment_id,
    )
    .await?
    else {
        return Ok(Err(FileCollectionItemWriteError::ItemNotFound));
    };

    let deleted = sqlx::query(
        "DELETE FROM file_collection_item \
          WHERE workspace_id = $1 \
            AND collection_id = $2 \
            AND attachment_id = $3",
    )
    .bind(workspace_id)
    .bind(collection_id)
    .bind(attachment_id)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    if deleted == 0 {
        return Ok(Err(FileCollectionItemWriteError::ItemNotFound));
    }

    sqlx::query(
        "INSERT INTO file_collection_event \
           (workspace_id, event_kind, collection_id, attachment_id, vault_original_id, \
            version_no, actor_member_id) \
         VALUES ($1, 'item_removed', $2, $3, $4, $5, $6)",
    )
    .bind(workspace_id)
    .bind(collection_id)
    .bind(attachment_id)
    .bind(source.vault_original_id)
    .bind(source.version_no)
    .bind(actor_member_id)
    .execute(&mut *conn)
    .await?;

    Ok(Ok(()))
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
        assert!(COLLECTION_ITEM_AUTHORIZED_FROM.contains("fvo.deleted_at IS NULL"));
        assert!(cte.contains("ms.history_from_seq IS NULL OR m.seq >= ms.history_from_seq"));
        assert!(cte.contains("NOT EXISTS"));
        assert!(cte.contains("viewer_wm.role <> 'guest'"));
        assert!(cte.contains("ms.role <> 'guest'"));
        assert!(cte.contains("visible_item_events"));

        let vault_where = vault_original_where_sql();
        assert!(VAULT_ORIGINAL_AUTHORIZED_FROM.contains("ms.left_at IS NULL"));
        assert!(VAULT_ORIGINAL_AUTHORIZED_FROM.contains("ms.role <> 'guest'"));
        assert!(VAULT_ORIGINAL_AUTHORIZED_FROM.contains("viewer.kind = 'human'"));
        assert!(VAULT_ORIGINAL_AUTHORIZED_FROM.contains("viewer_wm.role <> 'guest'"));
        assert!(VAULT_ORIGINAL_AUTHORIZED_FROM.contains("a.status = 'complete'"));
        assert!(VAULT_ORIGINAL_AUTHORIZED_FROM.contains("a.message_id IS NULL"));
        assert!(VAULT_ORIGINAL_AUTHORIZED_FROM.contains("LEFT JOIN channel_file_policy cfp"));
        assert!(VAULT_ORIGINAL_AUTHORIZED_FROM.contains("cfp.workspace_id = fvo.workspace_id"));
        assert!(VAULT_ORIGINAL_AUTHORIZED_FROM.contains("cfp.channel_id = fvo.anchor_channel_id"));
        assert!(vault_where.contains("fvo.deleted_at IS NULL"));
        assert!(vault_where.contains("NOT COALESCE(cfp.is_confidential, false)"));
        assert!(vault_where.contains("COALESCE(cfp.export_scope, 'workspace') = 'workspace'"));

        let pub_policy = vault_original_publish_policy_blocked_sql();
        assert!(pub_policy.contains("FROM channel_file_policy cfp"));
        assert!(pub_policy.contains("cfp.workspace_id = $1 AND cfp.channel_id = $2"));
        assert!(pub_policy.contains("NOT COALESCE(cfp.is_confidential, false)"));
        assert!(pub_policy.contains("COALESCE(cfp.export_scope, 'workspace') = 'workspace'"));
        assert!(pub_policy.contains("FOR SHARE"));
        assert_eq!(
            VaultOriginalPublishError::AnchorChannelConfidential.to_string(),
            "anchor channel is confidential"
        );
    }

    #[test]
    fn vault_source_parse_accepts_only_closed_three_words() {
        for word in VaultFileSource::ALL_WORDS {
            let parsed = VaultFileSource::parse(word).expect("known source parses");
            assert_eq!(parsed.as_wire(), word);
            assert_eq!(VaultFileSource::parse(&word.to_uppercase()), Some(parsed));
        }
        for bad in [
            "",
            "message",
            "upload",
            "zip",
            "google_drive",
            "s3",
            "other",
        ] {
            assert_eq!(VaultFileSource::parse(bad), None, "{bad:?} must be refused");
        }
    }

    #[test]
    fn vault_original_cursor_is_bound_to_workspace_and_filters() {
        let ws_a = Uuid::from_u128(101);
        let ws_b = Uuid::from_u128(102);
        let orig = Uuid::from_u128(103);
        let at = DateTime::from_timestamp_micros(1_765_000_000_654_321).expect("valid ts");
        let filters = VaultFileOriginalFilters {
            source: Some(VaultFileSource::DirectUpload),
            kind: Some(FileKindFilter::Document),
            ..Default::default()
        };
        let encoded = encode_vault_original_cursor(ws_a, &filters, (at, orig));
        assert_eq!(
            decode_vault_original_cursor(&encoded, ws_a, &filters),
            Some((at, orig))
        );
        assert_eq!(decode_vault_original_cursor(&encoded, ws_b, &filters), None);
        let changed = VaultFileOriginalFilters {
            source: Some(VaultFileSource::ZipExtract),
            ..filters
        };
        assert_eq!(decode_vault_original_cursor(&encoded, ws_a, &changed), None);
        assert_eq!(decode_vault_original_cursor("!!!", ws_a, &changed), None);
    }

    /// Exhaustive 80-cell truth table for ADR-0231 증보 #6249 1절 「원본 지우기와 회수」 · 나 (#6702).
    #[test]
    fn vault_original_delete_judgment_covers_all_role_and_fallback_combinations() {
        let ws_roles = [
            WorkspaceRole::Owner,
            WorkspaceRole::Admin,
            WorkspaceRole::Member,
            WorkspaceRole::Guest,
        ];
        let ch_roles = [
            None,
            Some(WorkspaceRole::Owner),
            Some(WorkspaceRole::Admin),
            Some(WorkspaceRole::Member),
            Some(WorkspaceRole::Guest),
        ];
        for ws_role in ws_roles {
            for is_uploader in [false, true] {
                for ch_role in ch_roles {
                    for any_primary in [false, true] {
                        let got =
                            judge_vault_original_delete(ws_role, is_uploader, ch_role, any_primary);
                        let want = if ws_role == WorkspaceRole::Guest
                            || ch_role == Some(WorkspaceRole::Guest)
                        {
                            VaultDeleteDecision::RefuseForbidden
                        } else if let Some(cr) = ch_role {
                            if is_uploader || cr.is_admin() || ws_role.is_admin() {
                                VaultDeleteDecision::AllowPrimary
                            } else {
                                VaultDeleteDecision::RefuseForbidden
                            }
                        } else if ws_role.is_admin() {
                            if any_primary {
                                VaultDeleteDecision::RefusePrimaryDeleterPresent
                            } else {
                                VaultDeleteDecision::AllowWorkspaceAdminFallback
                            }
                        } else {
                            VaultDeleteDecision::RefuseNotFound
                        };
                        assert_eq!(
                            got, want,
                            "ws={ws_role:?} uploader={is_uploader} ch={ch_role:?} any_primary={any_primary}"
                        );
                    }
                }
            }
        }
    }
}
