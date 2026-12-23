//! #4820 C2a — the short-lived, single-use address of the requester's **own** picture
//! (ADR-0218 증보 G4·G8, ADR-0203 증보 I2·I4; owner 10-30 결정 ①).
//!
//! The co-hosted Hermes' picture tool reads its source through `image_url`, so oort hands it
//! one address: `{origin}/v1/self-media/{workspace}/{token}`. This module is both halves of
//! that address and nothing else:
//!
//! * [`mint_for_run_in_tx`] — the agent-worker, inside a tenant transaction, right before it
//!   builds the hosted request. The picture is the first complete image of the run's **trigger
//!   message**, written by the run's requester in the run's conversation
//!   ([`find_requester_attachment_in_tx`]'s rule, the one the avatar flow uses). The token is
//!   32 random bytes; only its SHA-256 is stored.
//! * [`redeem_in_tx`] — the api's public route, inside a tenant transaction the **path's**
//!   workspace binds. One `UPDATE … WHERE used_at IS NULL AND expires_at > now() AND the run is
//!   still in flight` spends the token; the binding is then re-proved at redeem time (the
//!   message may have been deleted since). Every refusal is the same `None`: unknown, other
//!   workspace, expired, spent, run over, somebody else's file, deleted — the caller answers one
//!   404 and learns nothing from which it was.
//!
//! What is deliberately not here: any Drive URL (the route proxies the bytes itself), any
//! token or Drive id in a log line, an audit row or the outbox (the token table is the record,
//! hash only; [`redact_self_media_urls`] is the scrub every error string passes), and any way
//! to hand a **model** an address for an attachment that is not the trigger message's
//! ([`mint_for_run_in_tx`] takes no attachment id: not from the agent, not from the model, not
//! from a request).
//!
//! ## The second mint: the worker's own read (#4934, ADR-0151 증보 3)
//!
//! On Railway the api and the agent-worker are different services and the `local` archive is a
//! volume only the api can mount, so the worker cannot read the picture a person asked to have
//! turned into a profile image. [`mint_for_attachment_in_tx`] is the same token for that read: the
//! worker mints it, **spends it itself** against the api's private address, and the bytes come back
//! over the one route above. It names an attachment, which is the one widening of this module's old
//! rule, and it is bounded by the same predicate the direct-Drive read has always used:
//!
//! * the id is the one the proposal arguments carry, and it passes
//!   [`find_requester_attachment_in_tx`] — complete, an image, within the ceiling, on a live message
//!   **the run's requester wrote in the run's own conversation** — before a row is written, and again
//!   at [`redeem_in_tx`];
//! * the token never becomes text a model reads (the worker holds it for one request and it is not in
//!   any payload, message or error it writes), so nothing a model can say reaches the route;
//! * it lives [`SELF_MEDIA_INTERNAL_TTL_SECS`], not five minutes: the read happens right after the
//!   mint, and a token nobody spent is dead almost at once.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{DateTime, Utc};
use momo_db::DbError;
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::agent_avatar::{
    find_requester_attachment_for_in_tx, find_requester_attachment_in_tx, requester_of_run_in_tx,
    RequesterAttachmentUse,
};
use crate::identity::is_channel_member;

/// The fixed path prefix of the address. The Hermes guard plugin pins the same literal.
pub const SELF_MEDIA_PATH_PREFIX: &str = "/v1/self-media/";
/// How long a minted address lives. The table's own ceiling is ten minutes.
pub const SELF_MEDIA_TTL_SECS: i64 = 300;
/// How long the worker's own read address lives (#4934): minted right before the worker spends it, so
/// it covers the read deadline with room to spare and nothing more.
pub const SELF_MEDIA_INTERNAL_TTL_SECS: i64 = 60;
/// The same input ceiling a picture moved inside the server has (ADR-0218 G3.2).
pub const SELF_MEDIA_MAX_BYTES: i64 = 5 * 1024 * 1024;
/// 32 random bytes in unpadded URL-safe base64.
pub const SELF_MEDIA_TOKEN_CHARS: usize = 43;

/// The recorded media types of a picture the helper may look at (the avatar's three).
pub const READ_IMAGE_MIMES: [&str; 3] = ["image/png", "image/jpeg", "image/webp"];
/// The recorded media types of a text file the helper may read. A closed list: the stored value is
/// what an uploader declared, and a type that is not here (`text/html`, `text/xml`, a word-processor
/// file) is not read at all.
pub const READ_TEXT_MIMES: [&str; 4] = [
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
];
/// The one PDF media type.
pub const READ_PDF_MIME: &str = "application/pdf";
/// Everything [`RequesterAttachmentUse::Read`] accepts (ADR-0151 증보 4).
pub const READ_MIMES: [&str; 8] = [
    "image/png",
    "image/jpeg",
    "image/webp",
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "application/pdf",
];

/// What kind of thing a recorded media type is to the reader: a picture to look at, letters to read,
/// or a PDF to pull letters out of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadKind {
    Image,
    Text,
    Pdf,
}

/// The [`ReadKind`] of a recorded media type, or `None` for one the helper does not read.
pub fn read_kind(mime: &str) -> Option<ReadKind> {
    if READ_IMAGE_MIMES.contains(&mime) {
        Some(ReadKind::Image)
    } else if READ_TEXT_MIMES.contains(&mime) {
        Some(ReadKind::Text)
    } else if mime == READ_PDF_MIME {
        Some(ReadKind::Pdf)
    } else {
        None
    }
}
/// Spent and expired rows stay a day (they are the record), then the next mint in that workspace drops them.
const CLEANUP_AFTER_SECS: f64 = 86_400.0;

/// A freshly minted address: the token (shown once, never stored) and when it dies.
///
/// `Debug` is written by hand: the token is the whole credential until it is spent, so a stray
/// `{:?}` (a `tracing::debug!(?grant)`, an `unwrap()` message) must not be where it leaks. It prints
/// `<redacted>` and the expiry, nothing else.
#[derive(Clone, PartialEq, Eq)]
pub struct SelfMediaGrant {
    pub token: String,
    pub expires_at: DateTime<Utc>,
}

impl std::fmt::Debug for SelfMediaGrant {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Destructured so that a field added later has to be decided on here, not skipped silently.
        let SelfMediaGrant {
            token: _,
            expires_at,
        } = self;
        formatter
            .debug_struct("SelfMediaGrant")
            .field("token", &"<redacted>")
            .field("expires_at", expires_at)
            .finish()
    }
}

/// What a redeemed token lets the route read: one Drive file, its declared size and mime.
///
/// Not `Debug`-derived, like [`SelfMediaGrant`]: `drive_file_id` is the archive's own name for the file
/// (#4970 review, L5).
#[derive(Clone, PartialEq, Eq)]
pub struct SelfMediaSource {
    pub drive_file_id: String,
    pub size_bytes: i64,
    pub mime: String,
}

impl std::fmt::Debug for SelfMediaSource {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Destructured so that a field added later has to be decided on here, not skipped silently.
        let SelfMediaSource {
            drive_file_id: _,
            size_bytes,
            mime,
        } = self;
        formatter
            .debug_struct("SelfMediaSource")
            .field("drive_file_id", &"<redacted>")
            .field("size_bytes", size_bytes)
            .field("mime", mime)
            .finish()
    }
}

/// The configured public origin, accepted only in the one canonical form the guard plugin and the
/// lock gate accept (`infra/hermes/self_media_vectors.json` holds the shared accept/reject list):
/// `https://` + a lowercase ASCII host of at least two dot-separated labels (letters, digits,
/// inner hyphens; the last label starts with a letter, so no numeric/IP-looking host) + an
/// optional explicit port that is 1..=65535 without leading zeros and is not the default 443.
/// No userinfo, path, slash, query, fragment, whitespace, uppercase or non-ASCII. The bytes are
/// compared as written, so anything that merely *normalizes* to the same origin is not it.
pub fn canonical_origin(raw: &str) -> Option<&str> {
    let rest = raw.strip_prefix("https://")?;
    let (host, port) = match rest.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (rest, None),
    };
    if let Some(port) = port {
        if port.is_empty()
            || port.len() > 5
            || port.starts_with('0')
            || !port.bytes().all(|byte| byte.is_ascii_digit())
        {
            return None;
        }
        let number: u32 = port.parse().ok()?;
        if number == 0 || number > 65_535 || number == 443 {
            return None;
        }
    }
    if host.is_empty() || host.len() > 253 {
        return None;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return None;
    }
    for (index, label) in labels.iter().enumerate() {
        let bytes = label.as_bytes();
        if bytes.is_empty() || bytes.len() > 63 {
            return None;
        }
        if !bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
        {
            return None;
        }
        if bytes[0] == b'-' || bytes[bytes.len() - 1] == b'-' {
            return None;
        }
        if index == labels.len() - 1 && !bytes[0].is_ascii_lowercase() {
            return None;
        }
    }
    Some(raw)
}

/// `{origin}/v1/self-media/{workspace}/{token}`. The caller passes a [`canonical_origin`].
pub fn self_media_url(origin: &str, workspace_id: Uuid, token: &str) -> String {
    format!("{origin}{SELF_MEDIA_PATH_PREFIX}{workspace_id}/{token}")
}

/// Exactly the token alphabet and length [`new_token`] produces. Nothing else reaches the database.
pub fn token_is_well_formed(token: &str) -> bool {
    token.len() == SELF_MEDIA_TOKEN_CHARS
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// The SHA-256 of the token's own text (the string is the credential, not its decoded bytes, so two
/// spellings of the same bytes are two different, mostly never-minted, tokens).
pub fn token_hash(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

pub(crate) fn new_token() -> Option<String> {
    let mut secret = [0u8; 32];
    getrandom::getrandom(&mut secret).ok()?;
    Some(URL_SAFE_NO_PAD.encode(secret))
}

/// Does `bytes` start like the image its row says it is? The route serves what an uploader chose
/// to store, from the api's own origin, so it refuses bytes that are not the declared picture.
///
/// ADR-0151 증보 4 widens this from the three pictures to what [`READ_MIMES`] names: a PDF starts with
/// `%PDF-`, and a text file has no magic, so it is **not empty and holds no NUL byte** (a binary file
/// that merely claims `text/plain` is refused). Whether the text is UTF-8 or a Korean legacy encoding
/// is the reader's question, not the route's.
pub fn bytes_match_mime(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "image/webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        READ_PDF_MIME => bytes.starts_with(b"%PDF-"),
        text if READ_TEXT_MIMES.contains(&text) => !bytes.is_empty() && !bytes.contains(&0),
        _ => false,
    }
}

/// Mint the address for a run (production TTL). `None` — no picture to hand over, or any rule not
/// met — means the hosted request simply carries no address.
pub async fn mint_for_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<SelfMediaGrant>, DbError> {
    mint_with_ttl_in_tx(
        conn,
        workspace_id,
        run_id,
        agent_member_id,
        SELF_MEDIA_TTL_SECS,
    )
    .await
}

/// The photo a run's trigger message carries, as the database proves it: who asked, where, and
/// the one attachment. Everything is the server's reading of rows; no id comes from outside.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TriggerPhoto {
    /// The live human who wrote the trigger message.
    pub requester: Uuid,
    pub channel_id: Uuid,
    /// The first complete image of the trigger message itself.
    pub attachment_id: Uuid,
}

/// The requester's own photo on the run's trigger message, or `None` when there is none or any
/// rule is not met: a live human wrote the trigger, the agent and that person are both in the
/// conversation, and the trigger's first complete image passes the one ownership rule every
/// requester-attachment read follows ([`find_requester_attachment_in_tx`]: complete, an image,
/// within the size ceiling, on a live message the requester wrote, in this conversation).
///
/// **The one definition of "a photo on the trigger"**: the address mint ([`mint_with_ttl_in_tx`]) and
/// the hosted expression door (`momo_workspace_actions::hosted_expression`) both ask this, so the two
/// can never disagree about which picture a turn is about.
pub async fn trigger_photo_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<TriggerPhoto>, DbError> {
    // Who asked, and where: the author of the run's trigger message, a live human (the avatar flow's
    // rule), in a conversation both they and the agent are still in.
    let Some((requester, channel_id)) =
        requester_in_conversation_in_tx(conn, workspace_id, run_id, agent_member_id).await?
    else {
        return Ok(None);
    };
    // The picture: the first complete image of the trigger message itself. No id comes from outside.
    let attachment_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT a.id FROM attachment a \
           JOIN agent_run r ON r.workspace_id = a.workspace_id AND r.trigger_message_id = a.message_id \
          WHERE r.workspace_id = $1 AND r.id = $2 AND a.status = 'complete' \
            AND a.mime IN ('image/png', 'image/jpeg', 'image/webp') \
          ORDER BY a.created_at ASC, a.id ASC LIMIT 1",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(attachment_id) = attachment_id else {
        return Ok(None);
    };
    // The one ownership rule every requester-attachment read follows.
    if find_requester_attachment_in_tx(
        conn,
        workspace_id,
        requester,
        channel_id,
        attachment_id,
        SELF_MEDIA_MAX_BYTES,
    )
    .await?
    .is_none()
    {
        return Ok(None);
    }
    Ok(Some(TriggerPhoto {
        requester,
        channel_id,
        attachment_id,
    }))
}

/// The person a run was raised by and the conversation it is in, **only while both that person and
/// the agent are still members of it**. The one head of both mints: a hosted turn's trigger photo and
/// the worker's own read begin from the same "who asked, and where".
pub(crate) async fn requester_in_conversation_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<(Uuid, Uuid)>, DbError> {
    let Some((requester, channel_id)) =
        requester_of_run_in_tx(conn, workspace_id, run_id, agent_member_id).await?
    else {
        return Ok(None);
    };
    if !is_channel_member(conn, channel_id, agent_member_id).await?
        || !is_channel_member(conn, channel_id, requester).await?
    {
        return Ok(None);
    }
    Ok(Some((requester, channel_id)))
}

/// [`mint_for_run_in_tx`] with an explicit TTL (seconds). The table refuses anything over ten
/// minutes or not positive, so a wrong value here is an error, not a long-lived token.
pub async fn mint_with_ttl_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    ttl_secs: i64,
) -> Result<Option<SelfMediaGrant>, DbError> {
    let Some(photo) = trigger_photo_in_tx(conn, workspace_id, run_id, agent_member_id).await?
    else {
        return Ok(None);
    };
    let TriggerPhoto {
        requester,
        channel_id,
        attachment_id,
    } = photo;
    insert_token_in_tx(
        conn,
        workspace_id,
        run_id,
        agent_member_id,
        requester,
        channel_id,
        attachment_id,
        ttl_secs,
    )
    .await
}

/// Mint the worker's own read address (#4934) for the attachment `attachment_id` of this run's
/// requester, with the production read TTL ([`SELF_MEDIA_INTERNAL_TTL_SECS`]). `None` — no live human
/// requester, either of them gone from the conversation, or an attachment that is not the requester's
/// complete image on a live message in this conversation — is every refusal alike, and writes nothing.
///
/// The caller is the agent-worker, and the token is for **its own** request to the api's private
/// address: it must never be put into text a model reads (that is [`mint_for_run_in_tx`]'s address and
/// nothing else's).
pub async fn mint_for_attachment_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    attachment_id: Uuid,
) -> Result<Option<SelfMediaGrant>, DbError> {
    mint_for_attachment_with_ttl_in_tx(
        conn,
        workspace_id,
        run_id,
        agent_member_id,
        attachment_id,
        SELF_MEDIA_INTERNAL_TTL_SECS,
    )
    .await
}

/// [`mint_for_attachment_in_tx`] with an explicit TTL (seconds); the table's ten-minute ceiling and
/// positivity check apply exactly as for [`mint_with_ttl_in_tx`].
///
/// The ownership rule is the one every requester-attachment read follows
/// ([`find_requester_attachment_in_tx`]), asked **before** any row is written, so a refused id leaves
/// no trace in the table; [`redeem_in_tx`] asks it again.
pub async fn mint_for_attachment_with_ttl_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    attachment_id: Uuid,
    ttl_secs: i64,
) -> Result<Option<SelfMediaGrant>, DbError> {
    mint_for_use_with_ttl_in_tx(
        conn,
        workspace_id,
        run_id,
        agent_member_id,
        attachment_id,
        RequesterAttachmentUse::Avatar,
        ttl_secs,
    )
    .await
}

/// The worker's own read address (#4970, ADR-0151 증보 4) for a **file the helper was asked to read**:
/// the same single-use, 60-second, hash-only token as [`mint_for_attachment_in_tx`], judged by
/// [`RequesterAttachmentUse::Read`] (the three pictures, text and PDF) instead of the avatar's three.
/// `None` is every refusal alike — no live human requester, either of them gone from the conversation,
/// or an attachment that is not the requester's complete, readable-type file on a live message in this
/// conversation within [`SELF_MEDIA_MAX_BYTES`] — and writes nothing.
pub async fn mint_for_read_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    attachment_id: Uuid,
) -> Result<Option<SelfMediaGrant>, DbError> {
    mint_for_read_with_ttl_in_tx(
        conn,
        workspace_id,
        run_id,
        agent_member_id,
        attachment_id,
        SELF_MEDIA_INTERNAL_TTL_SECS,
    )
    .await
}

/// [`mint_for_read_in_tx`] with an explicit TTL (seconds).
pub async fn mint_for_read_with_ttl_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    attachment_id: Uuid,
    ttl_secs: i64,
) -> Result<Option<SelfMediaGrant>, DbError> {
    mint_for_use_with_ttl_in_tx(
        conn,
        workspace_id,
        run_id,
        agent_member_id,
        attachment_id,
        RequesterAttachmentUse::Read,
        ttl_secs,
    )
    .await
}

/// The one body of both worker mints: who asked, where, and — **before a row is written** — whether
/// the id passes the requester-attachment rule for `usage`.
async fn mint_for_use_with_ttl_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    attachment_id: Uuid,
    usage: RequesterAttachmentUse,
    ttl_secs: i64,
) -> Result<Option<SelfMediaGrant>, DbError> {
    let Some((requester, channel_id)) =
        requester_in_conversation_in_tx(conn, workspace_id, run_id, agent_member_id).await?
    else {
        return Ok(None);
    };
    if find_requester_attachment_for_in_tx(
        conn,
        workspace_id,
        requester,
        channel_id,
        attachment_id,
        SELF_MEDIA_MAX_BYTES,
        usage,
    )
    .await?
    .is_none()
    {
        return Ok(None);
    }
    insert_token_in_tx(
        conn,
        workspace_id,
        run_id,
        agent_member_id,
        requester,
        channel_id,
        attachment_id,
        ttl_secs,
    )
    .await
}

/// Write one token row (hash only) for a binding the caller has **already proved**, after dropping the
/// workspace's day-old rows. `None` only when the system has no entropy to make a token from.
#[allow(clippy::too_many_arguments)]
async fn insert_token_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    requester: Uuid,
    channel_id: Uuid,
    attachment_id: Uuid,
    ttl_secs: i64,
) -> Result<Option<SelfMediaGrant>, DbError> {
    let Some(token) = new_token() else {
        return Ok(None);
    };
    sqlx::query(
        "DELETE FROM self_media_token \
          WHERE workspace_id = $1 AND expires_at < clock_timestamp() - make_interval(secs => $2)",
    )
    .bind(workspace_id)
    .bind(CLEANUP_AFTER_SECS)
    .execute(&mut *conn)
    .await?;
    let expires_at: DateTime<Utc> = sqlx::query_scalar(
        "INSERT INTO self_media_token \
            (workspace_id, token_hash, run_id, agent_member_id, requester_member_id, channel_id, \
             attachment_id, created_at, expires_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp(), \
                 clock_timestamp() + make_interval(secs => $8)) \
         RETURNING expires_at",
    )
    .bind(workspace_id)
    .bind(token_hash(&token).to_vec())
    .bind(run_id)
    .bind(agent_member_id)
    .bind(requester)
    .bind(channel_id)
    .bind(attachment_id)
    .bind(ttl_secs as f64)
    .fetch_one(&mut *conn)
    .await?;
    Ok(Some(SelfMediaGrant { token, expires_at }))
}

/// Spend a token and name the file it was minted for. `None` is every refusal alike.
///
/// The spend is one statement, so two requests with the same token can never both win. It commits
/// even when a later rule refuses (the token is gone either way). The binding is proved again here:
/// the requester must still be in the conversation, the agent too, and the file must still be a
/// complete image on a live message the requester wrote ([`find_requester_attachment_in_tx`]).
pub async fn redeem_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    token: &str,
) -> Result<Option<SelfMediaSource>, DbError> {
    if !token_is_well_formed(token) {
        return Ok(None);
    }
    let bound: Option<(Uuid, Uuid, Uuid, Uuid)> = sqlx::query_as(
        "UPDATE self_media_token t SET used_at = clock_timestamp() \
          WHERE t.workspace_id = $1 AND t.token_hash = $2 \
            AND t.used_at IS NULL AND t.expires_at > clock_timestamp() \
            AND EXISTS (SELECT 1 FROM agent_run r \
                         WHERE r.workspace_id = t.workspace_id AND r.id = t.run_id \
                           AND r.agent_member_id = t.agent_member_id \
                           AND r.status IN ('queued', 'running')) \
          RETURNING t.requester_member_id, t.channel_id, t.attachment_id, t.agent_member_id",
    )
    .bind(workspace_id)
    .bind(token_hash(token).to_vec())
    .fetch_optional(&mut *conn)
    .await?;
    let Some((requester, channel_id, attachment_id, agent_member_id)) = bound else {
        return Ok(None);
    };
    if !is_channel_member(conn, channel_id, agent_member_id).await?
        || !is_channel_member(conn, channel_id, requester).await?
    {
        return Ok(None);
    }
    // ADR-0151 증보 4: judged as a **read** — the three pictures every token has always been for, and
    // the text and PDF types only the helper's own mint (`mint_for_read_in_tx`) ever binds a token to.
    // For a picture this is the question it has always been asked; no token's reach grows.
    let Some(source) = find_requester_attachment_for_in_tx(
        conn,
        workspace_id,
        requester,
        channel_id,
        attachment_id,
        SELF_MEDIA_MAX_BYTES,
        RequesterAttachmentUse::Read,
    )
    .await?
    else {
        return Ok(None);
    };
    Ok(Some(SelfMediaSource {
        drive_file_id: source.drive_file_id,
        size_bytes: source.size_bytes,
        mime: source.mime,
    }))
}

/// Scrub every `…self-media/{workspace}/{token}` from a string that is about to be logged, stored
/// (`outbox.last_error`, `agent_run.error`) or shown: the token part becomes `<redacted>`, the rest
/// of the string is untouched. A provider may echo the address inside an error body; the scrub
/// also understands the JSON-escaped (`\/`) and percent-encoded (`%2F`) separators.
pub fn redact_self_media_urls(text: &str) -> String {
    // ADR-0151 증보 8 W2: the worker's write address (`…/agent-media/{workspace}/{token}`) has the same
    // shape behind a second mark, and the same scrub covers it. ADR-0151 증보 10 P12 (#6013): so does the
    // Agent Port agent's public upload address (`…/agent-uploads/{workspace}/{token}`), a third mark.
    redact_after_mark(
        &redact_after_mark(&redact_after_mark(text, "self-media"), "agent-media"),
        "agent-uploads",
    )
}

/// [`redact_self_media_urls`] for one mark: every `{mark}/{workspace}/{token}` in `text` loses its token.
fn redact_after_mark(text: &str, mark: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(mark) {
        let after_mark = at + mark.len();
        out.push_str(&rest[..after_mark]);
        rest = &rest[after_mark..];
        let Some(workspace_at) = skip_separator(rest) else {
            continue;
        };
        let workspace_len = rest[workspace_at..]
            .bytes()
            .take_while(|byte| byte.is_ascii_hexdigit() || *byte == b'-')
            .count();
        if workspace_len == 0 {
            continue;
        }
        let after_workspace = workspace_at + workspace_len;
        let Some(token_offset) = skip_separator(&rest[after_workspace..]) else {
            continue;
        };
        let token_at = after_workspace + token_offset;
        let token_len = rest[token_at..]
            .bytes()
            .take_while(|byte| byte.is_ascii_alphanumeric() || *byte == b'-' || *byte == b'_')
            .count();
        if token_len == 0 {
            continue;
        }
        out.push_str(&rest[..token_at]);
        out.push_str("<redacted>");
        rest = &rest[token_at + token_len..];
    }
    out.push_str(rest);
    out
}

/// The length of one path separator at the start of `text` — `/`, JSON's `\/`, or `%2F` — or `None`.
fn skip_separator(text: &str) -> Option<usize> {
    if text.starts_with('/') {
        Some(1)
    } else if text.starts_with("\\/") {
        Some(2)
    } else if text.len() >= 3 && text.is_char_boundary(3) && text[..3].eq_ignore_ascii_case("%2f") {
        Some(3)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Vectors {
        origin: OriginVectors,
    }
    #[derive(serde::Deserialize)]
    struct OriginVectors {
        accept: Vec<String>,
        reject: Vec<String>,
    }

    fn vectors() -> Vectors {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../infra/hermes/self_media_vectors.json"
        );
        serde_json::from_str(&std::fs::read_to_string(path).expect("shared vector file"))
            .expect("vector file parses")
    }

    /// The Rust half of the origin grammar agrees with the shared list the Python half (the lock
    /// gate and the plugin) is held to: a worker must never emit an address the guard would refuse,
    /// and must never accept an origin the gate would refuse to start with.
    #[test]
    fn the_origin_grammar_matches_the_shared_vectors() {
        let vectors = vectors();
        assert!(vectors.origin.accept.len() >= 4);
        assert!(vectors.origin.reject.len() >= 25);
        for good in &vectors.origin.accept {
            assert_eq!(canonical_origin(good), Some(good.as_str()), "{good:?}");
        }
        for bad in &vectors.origin.reject {
            assert_eq!(canonical_origin(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn a_token_is_43_url_safe_characters_and_nothing_else() {
        let token = new_token().expect("entropy");
        assert_eq!(token.len(), SELF_MEDIA_TOKEN_CHARS);
        assert!(token_is_well_formed(&token));
        assert_ne!(token, new_token().unwrap(), "two mints never repeat");
        for bad in [
            "",
            "short",
            &"A".repeat(42),
            &"A".repeat(44),
            &format!("{}=", "A".repeat(42)),
            &format!("{}/", "A".repeat(42)),
            &format!("{}.", "A".repeat(42)),
            &format!("{}%", "A".repeat(42)),
            &format!("{}\n", "A".repeat(42)),
            &format!("{}é", "A".repeat(41)),
        ] {
            assert!(!token_is_well_formed(bad), "{bad:?}");
        }
    }

    #[test]
    fn the_address_is_origin_prefix_workspace_token() {
        let ws = Uuid::from_u128(0x0123_4567_89ab_cdef_0123_4567_89ab_cdef);
        let token = "A".repeat(43);
        assert_eq!(
            self_media_url("https://oort.example.com", ws, &token),
            format!("https://oort.example.com/v1/self-media/{ws}/{token}")
        );
    }

    #[test]
    fn the_hash_is_of_the_text_and_is_32_bytes() {
        let digest = token_hash("abc");
        assert_eq!(digest.len(), 32);
        let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(
            hex,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn the_scrub_replaces_only_the_token_in_every_spelling() {
        let uuid = "01234567-89ab-cdef-0123-456789abcdef";
        let token = "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo";
        let plain = format!("GET https://oort.example.com/v1/self-media/{uuid}/{token} failed");
        let cleaned = redact_self_media_urls(&plain);
        assert!(!cleaned.contains(token), "{cleaned}");
        assert!(cleaned.contains(&format!("/v1/self-media/{uuid}/<redacted> failed")));
        let escaped = format!(
            "{{\"url\":\"https:\\/\\/o.example.com\\/v1\\/self-media\\/{uuid}\\/{token}\"}}"
        );
        assert!(!redact_self_media_urls(&escaped).contains(token));
        let encoded = format!("https://o.example.com/v1/self-media%2F{uuid}%2f{token}?x=1");
        let cleaned = redact_self_media_urls(&encoded);
        assert!(!cleaned.contains(token), "{cleaned}");
        assert!(cleaned.ends_with("<redacted>?x=1"), "{cleaned}");
        // twice in one string, and text without the mark is returned as it was
        let twice = format!("{plain} / {plain}");
        assert!(!redact_self_media_urls(&twice).contains(token));
        assert_eq!(redact_self_media_urls("nothing to see"), "nothing to see");
        assert_eq!(
            redact_self_media_urls("self-media is a word"),
            "self-media is a word"
        );
    }

    /// ADR-0151 증보 8 W2 (WA15): the worker's **write** address has the same shape behind a second
    /// mark and the same scrub covers it, in every spelling and next to a read address in one string.
    #[test]
    fn the_scrub_covers_the_write_address_as_well() {
        let uuid = "01234567-89ab-cdef-0123-456789abcdef";
        // Two real-shaped tokens (43 URL-safe characters, as `new_token` makes them), built at run time from
        // fixed bytes so the source holds no long random-looking literal for the secret scan to take for a key.
        let token = URL_SAFE_NO_PAD.encode([0x5au8; 32]);
        let other = URL_SAFE_NO_PAD.encode([0xa5u8; 32]);
        assert!(token_is_well_formed(&token) && token_is_well_formed(&other) && token != other);
        let (token, other) = (token.as_str(), other.as_str());
        let plain = format!("PUT http://api:8080/v1/agent-media/{uuid}/{token} failed");
        let cleaned = redact_self_media_urls(&plain);
        assert!(!cleaned.contains(token), "{cleaned}");
        assert!(cleaned.contains(&format!("/v1/agent-media/{uuid}/<redacted> failed")));
        let escaped =
            format!("{{\"url\":\"http:\\/\\/api\\/v1\\/agent-media\\/{uuid}\\/{token}\"}}");
        assert!(!redact_self_media_urls(&escaped).contains(token));
        let encoded = format!("http://api/v1/agent-media%2F{uuid}%2f{token}?x=1");
        let cleaned = redact_self_media_urls(&encoded);
        assert!(!cleaned.contains(token), "{cleaned}");
        assert!(cleaned.ends_with("<redacted>?x=1"), "{cleaned}");
        // both marks in one string: each loses its own token
        let both =
            format!("read /v1/self-media/{uuid}/{other} then write /v1/agent-media/{uuid}/{token}");
        let cleaned = redact_self_media_urls(&both);
        assert!(
            !cleaned.contains(token) && !cleaned.contains(other),
            "{cleaned}"
        );
        assert_eq!(cleaned.matches("<redacted>").count(), 2);
        assert_eq!(
            redact_self_media_urls("agent-media is a word"),
            "agent-media is a word"
        );
        // #6013 (ADR-0151 증보 10 P12): the Agent Port agent's public upload address is the third mark
        let upload = format!("curl -T a.png https://oort.example/v1/agent-uploads/{uuid}/{token}");
        let cleaned = redact_self_media_urls(&upload);
        assert!(!cleaned.contains(token), "{cleaned}");
        assert!(cleaned.ends_with(&format!("/v1/agent-uploads/{uuid}/<redacted>")));
    }

    /// The grant carries the live token, so no `{:?}` — plain or pretty, the value or a container of
    /// it — may print it. The expiry and the marker must still be there: an empty `Debug` would pass
    /// the first half of this test and tell a reader nothing.
    #[test]
    fn a_grant_never_prints_its_token_in_debug() {
        let token = new_token().expect("entropy");
        let expires_at = DateTime::<Utc>::from_timestamp(1_900_000_000, 0).expect("a timestamp");
        let grant = SelfMediaGrant {
            token: token.clone(),
            expires_at,
        };
        let rendered = [
            format!("{grant:?}"),
            format!("{grant:#?}"),
            format!("{:?}", Some(&grant)),
            format!("{:?}", vec![grant.clone()]),
        ];
        for text in &rendered {
            assert!(!text.contains(&token), "the token leaked: {text}");
            assert!(text.contains("SelfMediaGrant"), "{text}");
            assert!(text.contains("<redacted>"), "{text}");
            assert!(
                text.contains("2030-03-17"),
                "the expiry is still shown: {text}"
            );
        }
        // the credential itself is untouched: the field is public and `PartialEq` still sees it
        assert_eq!(grant.token, token);
        assert_ne!(
            grant,
            SelfMediaGrant {
                token: new_token().expect("entropy"),
                expires_at
            }
        );
    }

    /// The worker's own read (#4934) asks the direct-Drive path's question with the route's ceiling, and
    /// the route answers with its own: if the two numbers ever drifted, a picture the proposal accepted
    /// would be one the route refuses (or the reverse). They are one number.
    #[test]
    fn the_route_and_the_avatar_read_share_one_size_ceiling() {
        assert_eq!(
            SELF_MEDIA_MAX_BYTES,
            crate::agent_avatar::AGENT_AVATAR_IN_MAX_BYTES_ATTACHMENT as i64
        );
        // the read address lives 60 seconds (ADR-0151 증보 3 D4): shorter than the hosted one's 300 and inside
        // the table's own ten-minute ceiling — a change of the number is a change of the ADR and of this test
        assert_eq!(SELF_MEDIA_INTERNAL_TTL_SECS, 60);
        assert_eq!(SELF_MEDIA_TTL_SECS, 300);
    }

    #[test]
    fn the_sniff_checks_the_declared_image_type() {
        assert!(bytes_match_mime("image/png", b"\x89PNG\r\n\x1a\nxxxx"));
        assert!(bytes_match_mime("image/jpeg", &[0xFF, 0xD8, 0xFF, 0xE0, 0]));
        assert!(bytes_match_mime("image/webp", b"RIFF\0\0\0\0WEBPVP8 "));
        assert!(!bytes_match_mime("image/png", b"<html>"));
        assert!(!bytes_match_mime("image/jpeg", b"\x89PNG\r\n\x1a\n"));
        assert!(!bytes_match_mime("image/webp", b"RIFF\0\0\0\0WAVE"));
        assert!(!bytes_match_mime("image/gif", b"GIF89a"));
        assert!(!bytes_match_mime("text/html", b"<html>"));
    }

    /// ADR-0151 증보 4: a PDF starts with `%PDF-`; text has no magic, so it is non-empty and holds no
    /// NUL; a type outside [`READ_MIMES`] is never served whatever its bytes look like.
    #[test]
    fn the_sniff_checks_pdf_and_text_too() {
        assert!(bytes_match_mime("application/pdf", b"%PDF-1.7\n%\xe2\xe3"));
        assert!(!bytes_match_mime("application/pdf", b"<html>%PDF-"));
        assert!(!bytes_match_mime("application/pdf", b""));
        for text in READ_TEXT_MIMES {
            assert!(bytes_match_mime(text, "안녕 hello\n".as_bytes()), "{text}");
            assert!(!bytes_match_mime(text, b""), "{text}");
            assert!(!bytes_match_mime(text, b"binary\0inside"), "{text}");
            assert!(!bytes_match_mime(text, b"\x89PNG\r\n\x1a\n\0"), "{text}");
        }
        for refused in [
            "text/html",
            "text/xml",
            "application/zip",
            "application/octet-stream",
            "image/svg+xml",
            "image/gif",
            "",
        ] {
            assert!(!bytes_match_mime(refused, b"plain words"), "{refused}");
        }
        // every type the Read use accepts is one the sniff can judge, and is classified
        for mime in READ_MIMES {
            assert!(read_kind(mime).is_some(), "{mime}");
        }
        assert_eq!(read_kind("image/png"), Some(ReadKind::Image));
        assert_eq!(read_kind("text/csv"), Some(ReadKind::Text));
        assert_eq!(read_kind("application/pdf"), Some(ReadKind::Pdf));
        assert_eq!(read_kind("image/gif"), None);
        assert_eq!(
            RequesterAttachmentUse::Read.mimes(),
            &READ_MIMES,
            "the use and the sniff name the same eight types"
        );
        assert_eq!(READ_MIMES.len(), 3 + READ_TEXT_MIMES.len() + 1);
    }

    /// #4970 review L5: the archive's name for a file is in no `{:?}`, like the token in [`SelfMediaGrant`].
    #[test]
    fn a_redeemed_source_never_prints_the_archives_name_for_the_file() {
        let source = SelfMediaSource {
            drive_file_id: "DRIVE-NAME-4970".to_string(),
            size_bytes: 7,
            mime: "text/plain".to_string(),
        };
        let printed = format!("{source:?} {source:#?}");
        assert!(!printed.contains("DRIVE-NAME-4970"), "{printed}");
        assert!(printed.contains("text/plain") && printed.contains('7'));
    }
}
