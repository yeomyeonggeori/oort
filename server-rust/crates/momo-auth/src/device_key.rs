//! A person's device signing keys — ADR-0146 개정 2026-09-28 (R2-E2, #3022).
//!
//! Store and rules for `member_device_key` (migration 094). The bytes a key
//! signs are E1's ([`momo_wire::human_control`]); this module decides which
//! rows those bytes are rebuilt from and what a verified letter changes.
//!
//! ## Rules the server holds (advisory — workd is the boundary, D-10)
//!
//! * **Own keys only.** Every write names the caller's member id, never one
//!   from the request. A key live under another member cannot be registered
//!   again (the live-key unique index), a letter cannot name another member's
//!   key, and neither can a root.
//! * **Lineage-bound.** A key is registered under the caller's session lineage
//!   and only while that lineage can still rotate
//!   ([`crate::lock_live_session_lineage`]), and signs only while it can. A
//!   logout, unlinking the device and every member-wide session end revoke it
//!   ([`revoke_session_device_keys_in_tx`], [`revoke_member_device_keys_in_tx`]).
//!   A refresh-token reuse does **not** (#3097, ADR-0146 D-7 증보): it ends the
//!   tokens only, and the key — like one whose sign-in simply expired — stays
//!   live but mute until the device moves it onto its new sign-in with a
//!   letter the key itself signs ([`rebind_device_key_in_tx`]).
//! * **Root candidate** = a live `macos` key with no endorsement (D-6 ①). The
//!   server cannot tell the host Mac's key from any other Mac's; workd pins the
//!   real root over its local socket. What the server refuses is every shape
//!   the chain can never have.
//! * **Endorsement** (D-6 ②): a `device_endorse.v1` letter from a live root
//!   candidate of the same member, over a live, unendorsed `ios` key of that
//!   member. The bytes are rebuilt from the **stored** rows (target key, alg,
//!   label; root key), never from the request, and the canonical low-s
//!   signature E1 returns is what is stored.
//! * **Revocation** (D-7): a `device_revoke.v2` (or v1) letter (#3068) from a live root
//!   candidate, or a logout / unlink / member-wide end of the key's session
//!   lineage. Rows are never deleted.
//! * **host_register** (D-8): [`verify_host_register_in_tx`] — the root
//!   candidate's `momo.human.control.v2` statement over the host key, host id
//!   candidate and label.
//!
//! ## State
//!
//! [`DeviceKeyState`] is derived per read: `revoked`, `root` (candidate),
//! `endorsed` (letter verified and its root still live) or `unendorsed` —
//! 「지시 불가」. Only `root` and `endorsed` can instruct.

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use momo_wire::human_control::{
    check_control_window, parse_p256_public_key, ControlContent, DeviceEndorse, DeviceKeyAlg,
    DeviceRebind, DeviceRevoke, HumanControl, MAX_CLOCK_SKEW_MS, P256_PUBLIC_KEY_LEN,
};
use sqlx::{PgConnection, Row};

use crate::token_store::lock_live_session_lineage;
use uuid::Uuid;

pub const DEVICE_KEY_ALG_P256: &str = "p256";
pub const DEVICE_KEY_PLATFORM_MACOS: &str = "macos";
pub const DEVICE_KEY_PLATFORM_IOS: &str = "ios";
/// `member_device_key_label_ck`.
pub const DEVICE_KEY_LABEL_MAX_CHARS: usize = 80;

/// Named refusal codes (ADR-0146 D-10 names the first three).
pub const REFUSAL_DEVICE_SIGNATURE_REQUIRED: &str = "device_signature_required";
pub const REFUSAL_DEVICE_SIGNATURE_INVALID: &str = "device_signature_invalid";
pub const REFUSAL_DEVICE_KEY_REVOKED: &str = "device_key_revoked";
pub const REFUSAL_DEVICE_KEY_NOT_FOUND: &str = "device_key_not_found";
pub const REFUSAL_DEVICE_KEY_MEMBER_MISMATCH: &str = "device_key_member_mismatch";
pub const REFUSAL_DEVICE_ROOT_NOT_ELIGIBLE: &str = "device_root_not_eligible";
pub const REFUSAL_DEVICE_KEY_NOT_ENDORSABLE: &str = "device_key_not_endorsable";
pub const REFUSAL_DEVICE_KEY_ALREADY_REGISTERED: &str = "device_key_already_registered";
pub const REFUSAL_SESSION_LINEAGE_ENDED: &str = "session_lineage_ended";
/// A root (`macos`) key needs the caller's password re-entered (review H1).
pub const REFUSAL_DEVICE_ROOT_PASSWORD_REQUIRED: &str = "device_root_password_required";
/// A root key cannot come from a QR-linked (labelled) session: that is a phone.
pub const REFUSAL_DEVICE_ROOT_LINKED_SESSION: &str = "device_root_linked_session";
/// The public key is live under the caller, on a sign-in that can no longer
/// rotate: send a `device_rebind.v1` letter to move it onto this one (#3097).
pub const REFUSAL_DEVICE_KEY_REBIND_REQUIRED: &str = "device_key_rebind_required";
/// A phone (`ios`) key is registered, moved or approved only on a QR-linked
/// session lineage (#3119, ADR-0146 D-6 증보 2026-09-29 「QR 연결로만 등록」).
pub const REFUSAL_DEVICE_KEY_REQUIRES_LINKED_SESSION: &str = "device_key_requires_linked_session";
/// A phone key whose QR link was issued from a sign-in that never held a Mac
/// (root) key is not approved: a web tab — or a stolen web token — can issue a
/// QR, but only the Mac's sign-in holds a root (#3119).
pub const REFUSAL_DEVICE_KEY_LINK_NOT_FROM_MAC: &str = "device_key_link_not_from_mac";
/// A second live `ios` key on one sign-in lineage (#3127): register, rebind
/// and endorse all refuse it.
pub const REFUSAL_DEVICE_KEY_LINEAGE_HAS_PHONE_KEY: &str = "device_key_lineage_has_phone_key";

/// Why a key ended (`member_device_key_revoked_ck`). The CHECK also allows
/// `refresh_reuse`: rows a reuse revoked before #3097. Nothing writes it now —
/// a reuse ends the tokens, not the key (ADR-0146 D-7 증보).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceKeyRevocationReason {
    /// A `device_revoke.v2` (or v1) letter from the root (#3068).
    Signed,
    /// The session logged out.
    Logout,
    /// The linked device was disconnected (ADR-0180 D5).
    DeviceUnlinked,
    /// Every session of the member ended (password change or reset,
    /// suspension, removal, leaving, owner takeover).
    MemberSessionsEnded,
}

impl DeviceKeyRevocationReason {
    pub fn as_str(self) -> &'static str {
        match self {
            DeviceKeyRevocationReason::Signed => "signed",
            DeviceKeyRevocationReason::Logout => "logout",
            DeviceKeyRevocationReason::DeviceUnlinked => "device_unlinked",
            DeviceKeyRevocationReason::MemberSessionsEnded => "member_sessions_ended",
        }
    }
}

/// The derived trust state of one key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceKeyState {
    /// A live `macos` key with no endorsement — a root candidate.
    Root,
    /// A live key whose endorsement verified and whose root is still live.
    Endorsed,
    /// A live key with no (live) endorsement: 「지시 불가」.
    Unendorsed,
    Revoked,
}

impl DeviceKeyState {
    pub fn as_str(self) -> &'static str {
        match self {
            DeviceKeyState::Root => "root",
            DeviceKeyState::Endorsed => "endorsed",
            DeviceKeyState::Unendorsed => "unendorsed",
            DeviceKeyState::Revoked => "revoked",
        }
    }

    /// Whether a statement signed by this key may authorize an instruction.
    pub fn can_instruct(self) -> bool {
        matches!(self, DeviceKeyState::Root | DeviceKeyState::Endorsed)
    }
}

/// One `member_device_key` row plus whether its endorser is still live.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceKeyRecord {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub member_id: Uuid,
    pub session_id: Uuid,
    pub alg: String,
    pub public_key: String,
    pub platform: String,
    pub label: String,
    pub endorsed_by_key_id: Option<Uuid>,
    pub endorsement_sig: Option<String>,
    pub endorsed_at_ms: Option<i64>,
    /// The endorser row is live (NULL endorsement → `false`).
    pub endorser_live: bool,
    /// The key's own sign-in can still rotate (#3097). A live key on an ended
    /// lineage signs nothing until [`rebind_device_key_in_tx`] moves it.
    pub lineage_live: bool,
    /// The key's sign-in was minted by redeeming a QR device link
    /// (`linked_lineage_sql!`, #3119). A phone key that is not is never a
    /// candidate for approval; one approved before #3119 keeps its approval
    /// and is shown as 「QR 아님」.
    pub linked_session: bool,
    /// That QR link was issued from a sign-in that holds (or held) a `macos`
    /// key of the same member (`link_issuer_mac_sql!`, #3119).
    pub linked_from_mac: bool,
    pub created_at_ms: i64,
    pub revoked_at_ms: Option<i64>,
    pub revoked_reason: Option<String>,
    pub revoked_by_key_id: Option<Uuid>,
    pub revocation_sig: Option<String>,
    /// The time inside the signed revocation letter.
    pub revocation_signed_at_ms: Option<i64>,
}

impl DeviceKeyRecord {
    pub fn is_live(&self) -> bool {
        self.revoked_at_ms.is_none()
    }

    /// A live `macos` key nobody endorsed (D-6 ①).
    pub fn is_root_candidate(&self) -> bool {
        self.is_live()
            && self.platform == DEVICE_KEY_PLATFORM_MACOS
            && self.endorsed_by_key_id.is_none()
    }

    pub fn state(&self) -> DeviceKeyState {
        if !self.is_live() {
            DeviceKeyState::Revoked
        } else if self.is_root_candidate() {
            DeviceKeyState::Root
        } else if self.endorsed_by_key_id.is_some() && self.endorser_live {
            DeviceKeyState::Endorsed
        } else {
            DeviceKeyState::Unendorsed
        }
    }

    fn public_key_bytes(&self) -> Vec<u8> {
        BASE64.decode(&self.public_key).unwrap_or_default()
    }
}

/// A validated registration input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewDeviceKey {
    pub alg: String,
    pub public_key: String,
    pub platform: String,
    pub label: String,
}

/// A registration input that cannot become a row (400).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DeviceKeyInputError {
    #[error("alg must be p256")]
    Alg,
    #[error("publicKey must be the base64 of a 33-byte compressed P-256 point")]
    PublicKey,
    #[error("platform must be macos or ios")]
    Platform,
    #[error("label must be at most 80 characters without control characters")]
    Label,
}

/// Validate a registration. The public key must be the **canonical** base64
/// of a compressed point on the curve — the exact text E1 puts in signed bytes.
pub fn validated_new_device_key(
    alg: &str,
    public_key: &str,
    platform: &str,
    label: Option<&str>,
) -> Result<NewDeviceKey, DeviceKeyInputError> {
    if alg != DEVICE_KEY_ALG_P256 {
        return Err(DeviceKeyInputError::Alg);
    }
    let bytes = BASE64
        .decode(public_key)
        .map_err(|_| DeviceKeyInputError::PublicKey)?;
    if bytes.len() != P256_PUBLIC_KEY_LEN
        || BASE64.encode(&bytes) != public_key
        || parse_p256_public_key(&bytes).is_err()
    {
        return Err(DeviceKeyInputError::PublicKey);
    }
    if platform != DEVICE_KEY_PLATFORM_MACOS && platform != DEVICE_KEY_PLATFORM_IOS {
        return Err(DeviceKeyInputError::Platform);
    }
    let label = label.unwrap_or("").trim().to_string();
    if label.chars().count() > DEVICE_KEY_LABEL_MAX_CHARS || label.chars().any(char::is_control) {
        return Err(DeviceKeyInputError::Label);
    }
    Ok(NewDeviceKey {
        alg: alg.to_string(),
        public_key: public_key.to_string(),
        platform: platform.to_string(),
        label,
    })
}

/// A refusal a route maps to a named HTTP error.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceKeyRefusal {
    /// No such key in this workspace.
    NotFound,
    /// The key (target or root) belongs to another member.
    MemberMismatch,
    /// The named root is not a live root candidate of the caller.
    RootNotEligible,
    /// The target cannot be endorsed (revoked, a Mac, or already endorsed).
    NotEndorsable,
    /// A rebind of a key whose sign-in is still live (#3097): it stays where
    /// it is, and the public key reads as registered.
    LineageLive,
    /// A rebind of a root (`macos`) key into a QR-linked (phone) session.
    RootLinkedSession,
    /// A phone (`ios`) key on — or moved to or from — a sign-in that did not
    /// come from a QR link (#3119).
    RequiresLinkedSession,
    /// Endorsing a phone key whose QR link no Mac sign-in issued (#3119).
    LinkNotFromMac,
    /// The sign-in lineage already holds another live `ios` key (#3127): one
    /// phone key per lineage. The old key is revoked by the Mac (D-7), or the
    /// phone links by QR again, before a new key can take its place.
    LineageHasPhoneKey,
    /// The target key is already revoked and already carries a letter.
    Revoked,
    /// The signature does not verify, or the statement is stale or malformed.
    SignatureInvalid,
}

impl DeviceKeyRefusal {
    pub fn code(self) -> &'static str {
        match self {
            DeviceKeyRefusal::NotFound => REFUSAL_DEVICE_KEY_NOT_FOUND,
            DeviceKeyRefusal::MemberMismatch => REFUSAL_DEVICE_KEY_MEMBER_MISMATCH,
            DeviceKeyRefusal::RootNotEligible => REFUSAL_DEVICE_ROOT_NOT_ELIGIBLE,
            DeviceKeyRefusal::NotEndorsable => REFUSAL_DEVICE_KEY_NOT_ENDORSABLE,
            DeviceKeyRefusal::LineageLive => REFUSAL_DEVICE_KEY_ALREADY_REGISTERED,
            DeviceKeyRefusal::RootLinkedSession => REFUSAL_DEVICE_ROOT_LINKED_SESSION,
            DeviceKeyRefusal::RequiresLinkedSession => REFUSAL_DEVICE_KEY_REQUIRES_LINKED_SESSION,
            DeviceKeyRefusal::LinkNotFromMac => REFUSAL_DEVICE_KEY_LINK_NOT_FROM_MAC,
            DeviceKeyRefusal::LineageHasPhoneKey => REFUSAL_DEVICE_KEY_LINEAGE_HAS_PHONE_KEY,
            DeviceKeyRefusal::Revoked => REFUSAL_DEVICE_KEY_REVOKED,
            DeviceKeyRefusal::SignatureInvalid => REFUSAL_DEVICE_SIGNATURE_INVALID,
        }
    }
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

/// "Key `e` is a live root": unrevoked, and its sign-in can still rotate (a
/// live, unexpired refresh row of its lineage). One definition for the
/// endorser state every read derives and for the re-endorse rule, so a phone
/// whose root lapsed reads `unendorsed` and can be approved again (review M4
/// residual, L9).
macro_rules! endorser_live_sql {
    () => {
        "(e.id IS NOT NULL AND e.revoked_at IS NULL AND EXISTS ( \
            SELECT 1 FROM token t \
             WHERE t.workspace_id = e.workspace_id AND t.actor_member_id = e.member_id \
               AND t.kind = 'session' AND t.session_id = e.session_id \
               AND t.label = 'refresh' AND t.revoked_at IS NULL \
               AND (t.expires_at IS NULL OR t.expires_at > now())))"
    };
}

/// "The sign-in of key `k` can still rotate" — `endorser_live_sql!`'s lineage
/// half, for the key itself (#3097).
macro_rules! own_lineage_live_sql {
    () => {
        "EXISTS ( \
            SELECT 1 FROM token t \
             WHERE t.workspace_id = k.workspace_id AND t.actor_member_id = k.member_id \
               AND t.kind = 'session' AND t.session_id = k.session_id \
               AND t.label = 'refresh' AND t.revoked_at IS NULL \
               AND (t.expires_at IS NULL OR t.expires_at > now()))"
    };
}

/// "The sign-in of key `k` was minted by redeeming a QR device link"
/// (ADR-0180, #3119). The origin is the `device_link_token` row itself: its
/// redeemed token halves (moved along on every rotation, and kept once
/// consumed — only unconsumed rows are ever deleted) carry the lineage id
/// `consume_device_link_in_tx` gave the phone. No other route mints such a row,
/// and no request field can name one.
macro_rules! linked_lineage_sql {
    ($member:literal, $session:literal) => {
        concat!(
            "EXISTS ( \
            SELECT 1 FROM device_link_token d \
              JOIN token r ON r.workspace_id = d.workspace_id \
                          AND r.id IN (d.redeemed_access_token_id, d.redeemed_refresh_token_id) \
             WHERE d.workspace_id = k.workspace_id AND d.member_id = ",
            $member,
            " AND d.consumed_at IS NOT NULL AND r.session_id = ",
            $session,
            ")"
        )
    };
}

/// "The QR link that minted key `k`'s sign-in was issued from a sign-in that
/// holds, or held, a `macos` key of the same member" (#3119). A root needs the
/// password re-entered (review H1), so a stolen web token can issue a QR and
/// redeem it itself, but its issuing sign-in never carries a Mac key. Revoked
/// Mac keys count: a desktop that logged out and back in keeps its old row on
/// the lineage that issued its phones' links.
macro_rules! link_issuer_mac_sql {
    () => {
        "EXISTS ( \
            SELECT 1 FROM device_link_token d \
              JOIN token r ON r.workspace_id = d.workspace_id \
                          AND r.id IN (d.redeemed_access_token_id, d.redeemed_refresh_token_id) \
              JOIN token i ON i.workspace_id = d.workspace_id AND i.id = d.issued_session_token_id \
              JOIN member_device_key m ON m.workspace_id = d.workspace_id \
                                      AND m.member_id = d.member_id \
                                      AND m.platform = 'macos' AND m.session_id = i.session_id \
             WHERE d.workspace_id = k.workspace_id AND d.member_id = k.member_id \
               AND d.consumed_at IS NOT NULL AND r.session_id = k.session_id)"
    };
}

const KEY_COLUMNS: &str = concat!("k.id, k.workspace_id, k.member_id, k.session_id, k.alg, \
     k.public_key, k.platform, k.label, k.endorsed_by_key_id, k.endorsement_sig, \
     (extract(epoch FROM k.endorsed_at) * 1000)::bigint AS endorsed_at_ms, \
     ", endorser_live_sql!(), " AS endorser_live, \
     ", own_lineage_live_sql!(), " AS lineage_live, \
     ", linked_lineage_sql!("k.member_id", "k.session_id"), " AS linked_session, \
     ", link_issuer_mac_sql!(), " AS linked_from_mac, \
     (extract(epoch FROM k.created_at) * 1000)::bigint AS created_at_ms, \
     (extract(epoch FROM k.revoked_at) * 1000)::bigint AS revoked_at_ms, \
     k.revoked_reason, k.revoked_by_key_id, k.revocation_sig, k.revoked_at_ms AS revocation_signed_at_ms");

const KEY_FROM: &str = "FROM member_device_key k \
     LEFT JOIN member_device_key e ON e.id = k.endorsed_by_key_id";

fn decode_key(row: &sqlx::postgres::PgRow) -> Result<DeviceKeyRecord, sqlx::Error> {
    Ok(DeviceKeyRecord {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        member_id: row.try_get("member_id")?,
        session_id: row.try_get("session_id")?,
        alg: row.try_get("alg")?,
        public_key: row.try_get("public_key")?,
        platform: row.try_get("platform")?,
        label: row.try_get("label")?,
        endorsed_by_key_id: row.try_get("endorsed_by_key_id")?,
        endorsement_sig: row.try_get("endorsement_sig")?,
        endorsed_at_ms: row.try_get("endorsed_at_ms")?,
        endorser_live: row.try_get("endorser_live")?,
        lineage_live: row.try_get("lineage_live")?,
        linked_session: row.try_get("linked_session")?,
        linked_from_mac: row.try_get("linked_from_mac")?,
        created_at_ms: row.try_get("created_at_ms")?,
        revoked_at_ms: row.try_get("revoked_at_ms")?,
        revoked_reason: row.try_get("revoked_reason")?,
        revoked_by_key_id: row.try_get("revoked_by_key_id")?,
        revocation_sig: row.try_get("revocation_sig")?,
        revocation_signed_at_ms: row.try_get("revocation_signed_at_ms")?,
    })
}

/// Insert a key under `session_id`. `None` when the same public key is already
/// live in this workspace (under this member or any other).
pub async fn insert_device_key_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    session_id: Uuid,
    new: &NewDeviceKey,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO member_device_key \
           (workspace_id, member_id, session_id, alg, public_key, platform, label) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) \
         ON CONFLICT (workspace_id, public_key) WHERE revoked_at IS NULL DO NOTHING \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(session_id)
    .bind(&new.alg)
    .bind(&new.public_key)
    .bind(&new.platform)
    .bind(&new.label)
    .fetch_optional(&mut *conn)
    .await
}

/// Serialise everything that decides "this lineage holds one phone key"
/// (#3127): a transaction-scoped advisory lock on the lineage id. Two
/// registrations on a lineage with no phone key would otherwise both pass the
/// check (the lineage share lock does not serialise them). Taken by register,
/// rebind and endorse, always **after** the lineage's token rows and any key
/// row lock, and never held across another wait, so it adds no lock cycle.
async fn lock_phone_key_slot(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))")
        .bind(format!("phone-key-slot:{workspace_id}:{session_id}"))
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Another live `ios` key on the lineage `session_id`, other than `exclude`
/// (#3127). Callers hold [`lock_phone_key_slot`] first.
async fn other_live_phone_key_id(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
    exclude: Option<Uuid>,
    exclude_public_key: Option<&str>,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT id FROM member_device_key \
          WHERE workspace_id = $1 AND session_id = $2 AND platform = 'ios' \
            AND revoked_at IS NULL AND ($3::uuid IS NULL OR id <> $3) \
            AND ($4::text IS NULL OR public_key <> $4) \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(session_id)
    .bind(exclude)
    .bind(exclude_public_key)
    .fetch_optional(&mut *conn)
    .await
}

/// Register-side gate (#3127): take the lineage's phone-key slot and report
/// whether it is already held by a live `ios` key **other than the one being
/// registered** — the same public key on the same lineage is a retry after a
/// lost response and reaches the insert's `already registered` answer.
pub async fn lineage_has_live_phone_key_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
    registering_public_key: &str,
) -> Result<bool, sqlx::Error> {
    lock_phone_key_slot(conn, workspace_id, session_id).await?;
    Ok(other_live_phone_key_id(
        conn,
        workspace_id,
        session_id,
        None,
        Some(registering_public_key),
    )
    .await?
    .is_some())
}

/// Whether the sign-in `session_id` of `member_id` was minted by redeeming a
/// QR device link (#3119) — the one origin test for both directions: a phone
/// key must come from such a sign-in, a root key never may.
pub async fn session_is_device_linked_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    session_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let sql = format!(
        "SELECT {} FROM (SELECT $1::uuid AS workspace_id) k",
        linked_lineage_sql!("$2", "$3")
    );
    sqlx::query_scalar(&sql)
        .bind(workspace_id)
        .bind(member_id)
        .bind(session_id)
        .fetch_one(&mut *conn)
        .await
}

/// Read one key (RLS confines it to the transaction's workspace).
pub async fn load_device_key_in_tx(
    conn: &mut PgConnection,
    key_id: Uuid,
) -> Result<Option<DeviceKeyRecord>, sqlx::Error> {
    let sql = format!("SELECT {KEY_COLUMNS} {KEY_FROM} WHERE k.id = $1");
    let row = sqlx::query(&sql)
        .bind(key_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref().map(decode_key).transpose()
}

/// Lock rows in id order (`FOR UPDATE`) so two letters over the same pair of
/// keys cannot deadlock, then read them.
async fn lock_keys_in_tx(conn: &mut PgConnection, ids: &[Uuid]) -> Result<(), sqlx::Error> {
    sqlx::query(
        "SELECT id FROM member_device_key WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(())
}

/// Every key of one member, newest first.
pub async fn list_member_device_keys_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Vec<DeviceKeyRecord>, sqlx::Error> {
    let sql = format!(
        "SELECT {KEY_COLUMNS} {KEY_FROM} \
          WHERE k.workspace_id = $1 AND k.member_id = $2 \
          ORDER BY k.created_at DESC, k.id DESC"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_all(&mut *conn)
        .await?;
    rows.iter().map(decode_key).collect()
}

/// Whether the named root key's session lineage can still rotate, with that
/// lineage's refresh rows share-locked for the rest of the transaction
/// (review M4). A key whose sign-in expired on its own is never swept by a
/// session end, so `revoked_at` alone would let it sign forever.
///
/// Called **before** any `member_device_key` row lock: every session end
/// locks `token` rows first and `member_device_key` rows second, and so must
/// this path, or the two can deadlock. `session_id` is read unlocked. It
/// changes in one place only, [`rebind_device_key_in_tx`], and only from a
/// lineage that can no longer rotate to a live one (#3097). A reader that
/// read the old value therefore finds a dead lineage and refuses (fail-closed,
/// the caller signs again). A lineage it found live is moved away only if it
/// expires on its own in between (the rebind judges expiry at its own
/// `now()`); the reader then re-reads the key on the owner's new live sign-in,
/// which the key's own letter authorised — never on a dead one. `false` when the key is not
/// the caller's (the caller then refuses on the locked read).
pub(crate) async fn lock_root_lineage(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    root_key_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let session: Option<Uuid> = sqlx::query_scalar(
        "SELECT session_id FROM member_device_key \
          WHERE id = $1 AND workspace_id = $2 AND member_id = $3",
    )
    .bind(root_key_id)
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    match session {
        Some(session_id) => {
            lock_live_session_lineage(conn, workspace_id, member_id, session_id).await
        }
        None => Ok(false),
    }
}

/// ADR-0250 D9. A stop can be signed on any of the owner's signed-in devices.
/// Hold the session and key against revocation until the request or delivery commits.
pub async fn pane_stop_public_key_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    owner: Uuid,
    id: Uuid,
) -> Result<Option<String>, sqlx::Error> {
    if !lock_root_lineage(conn, ws, owner, id).await? {
        return Ok(None);
    }
    sqlx::query_scalar(
        "SELECT public_key FROM member_device_key
        WHERE workspace_id=$1 AND member_id=$2 AND id=$3 AND alg='p256'
          AND revoked_at IS NULL FOR SHARE",
    )
    .bind(ws)
    .bind(owner)
    .bind(id)
    .fetch_optional(conn)
    .await
}

/// A root key the caller named, checked against the caller.
fn eligible_root(
    root: Option<DeviceKeyRecord>,
    member_id: Uuid,
    lineage_live: bool,
) -> Result<DeviceKeyRecord, DeviceKeyRefusal> {
    let root = root.ok_or(DeviceKeyRefusal::RootNotEligible)?;
    if root.member_id != member_id {
        return Err(DeviceKeyRefusal::MemberMismatch);
    }
    if !root.is_live() || !lineage_live {
        return Err(DeviceKeyRefusal::Revoked);
    }
    if !root.is_root_candidate() || root.alg != DEVICE_KEY_ALG_P256 {
        return Err(DeviceKeyRefusal::RootNotEligible);
    }
    Ok(root)
}

/// Record a `device_endorse.v1` letter (D-6 ②). The letter is rebuilt from the
/// stored target and root rows; `signature_b64` is the raw `r‖s` in base64.
pub async fn endorse_device_key_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    target_id: Uuid,
    root_key_id: Uuid,
    signature_b64: &str,
) -> Result<Result<DeviceKeyRecord, DeviceKeyRefusal>, sqlx::Error> {
    let lineage_live = lock_root_lineage(conn, workspace_id, member_id, root_key_id).await?;
    lock_keys_in_tx(conn, &[target_id, root_key_id]).await?;
    let Some(target) = load_device_key_in_tx(conn, target_id).await? else {
        return Ok(Err(DeviceKeyRefusal::NotFound));
    };
    if target.member_id != member_id {
        return Ok(Err(DeviceKeyRefusal::MemberMismatch));
    }
    let root = match eligible_root(
        load_device_key_in_tx(conn, root_key_id).await?,
        member_id,
        lineage_live,
    ) {
        Ok(root) => root,
        Err(refusal) => return Ok(Err(refusal)),
    };
    if !target.is_live()
        || target.platform != DEVICE_KEY_PLATFORM_IOS
        // An endorsement whose root is gone may be replaced (D-6: 「맥에서 다시
        // 승인」); a live one may not.
        || (target.endorsed_by_key_id.is_some() && target.endorser_live)
        || target.alg != DEVICE_KEY_ALG_P256
    {
        return Ok(Err(DeviceKeyRefusal::NotEndorsable));
    }
    // #3119 (「QR 연결로만 등록」): a phone key registered on any other sign-in
    // — before the rule, or never — is not a candidate, and neither is one
    // whose QR no Mac sign-in issued.
    if !target.linked_session {
        return Ok(Err(DeviceKeyRefusal::RequiresLinkedSession));
    }
    if !target.linked_from_mac {
        return Ok(Err(DeviceKeyRefusal::LinkNotFromMac));
    }
    // #3127: one candidate per lineage. A second live phone key on the target's
    // sign-in — planted with a stolen refresh token, or left by a registration
    // race or from before the rule — is never approved while the other lives.
    // The Mac revokes one (D-7) and approves the one it means.
    lock_phone_key_slot(conn, workspace_id, target.session_id).await?;
    if other_live_phone_key_id(conn, workspace_id, target.session_id, Some(target.id), None)
        .await?
        .is_some()
    {
        return Ok(Err(DeviceKeyRefusal::LineageHasPhoneKey));
    }

    let letter = DeviceEndorse {
        workspace_id,
        member_id,
        root_key_id: root.id,
        target_alg: DeviceKeyAlg::P256,
        target_public_key_b64: &target.public_key,
        label: &target.label,
    };
    let Ok(signature) = BASE64.decode(signature_b64) else {
        return Ok(Err(DeviceKeyRefusal::SignatureInvalid));
    };
    let canonical = match letter.verify(&root.public_key_bytes(), &signature) {
        Ok(canonical) => canonical,
        Err(_) => return Ok(Err(DeviceKeyRefusal::SignatureInvalid)),
    };
    // A letter is used once (review M3). The endorse bytes name no target row
    // and no time, so a letter for a key that was later revoked would
    // otherwise endorse the same public key again once it is re-registered.
    // The stored form is canonical low-s, so both encodings of one signature
    // compare equal here.
    let canonical_b64 = BASE64.encode(canonical);
    let spent: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM member_device_key \
                         WHERE workspace_id = $1 AND endorsement_sig = $2)",
    )
    .bind(workspace_id)
    .bind(&canonical_b64)
    .fetch_one(&mut *conn)
    .await?;
    if spent {
        return Ok(Err(DeviceKeyRefusal::NotEndorsable));
    }

    sqlx::query(concat!(
        "UPDATE member_device_key k \
            SET endorsed_by_key_id = $2, endorsement_sig = $3, endorsed_at = now() \
          WHERE k.id = $1 AND k.revoked_at IS NULL \
            AND (k.endorsed_by_key_id IS NULL \
                 OR NOT EXISTS (SELECT 1 FROM member_device_key e \
                                 WHERE e.id = k.endorsed_by_key_id AND ",
        endorser_live_sql!(),
        "))"
    ))
    .bind(target.id)
    .bind(root.id)
    .bind(&canonical_b64)
    .execute(&mut *conn)
    .await?;
    let record = load_device_key_in_tx(conn, target.id)
        .await?
        .ok_or(sqlx::Error::RowNotFound)?;
    Ok(Ok(record))
}

/// Record a `device_revoke.v2` or v1 letter (D-7, #3068). A key the session end already
/// revoked still takes the letter once, so workd can be handed it.
#[allow(clippy::too_many_arguments)]
pub async fn revoke_device_key_signed_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    target_id: Uuid,
    root_key_id: Uuid,
    revoked_at_ms: i64,
    signature_b64: &str,
    now_ms: i64,
) -> Result<Result<DeviceKeyRecord, DeviceKeyRefusal>, sqlx::Error> {
    let lineage_live = lock_root_lineage(conn, workspace_id, member_id, root_key_id).await?;
    lock_keys_in_tx(conn, &[target_id, root_key_id]).await?;
    let Some(target) = load_device_key_in_tx(conn, target_id).await? else {
        return Ok(Err(DeviceKeyRefusal::NotFound));
    };
    if target.member_id != member_id {
        return Ok(Err(DeviceKeyRefusal::MemberMismatch));
    }
    let root = match eligible_root(
        load_device_key_in_tx(conn, root_key_id).await?,
        member_id,
        lineage_live,
    ) {
        Ok(root) => root,
        Err(refusal) => return Ok(Err(refusal)),
    };
    if target.revocation_sig.is_some() {
        return Ok(Err(DeviceKeyRefusal::Revoked));
    }
    // A letter dated in the future would be a revocation the host is told to
    // apply before it happened; one from before the key existed names a key
    // that was not there. The skew allowance is D-9's.
    if revoked_at_ms <= 0
        || revoked_at_ms > now_ms.saturating_add(MAX_CLOCK_SKEW_MS)
        || revoked_at_ms < target.created_at_ms.saturating_sub(MAX_CLOCK_SKEW_MS)
    {
        return Ok(Err(DeviceKeyRefusal::SignatureInvalid));
    }

    let letter = DeviceRevoke {
        workspace_id,
        member_id,
        root_key_id: root.id,
        target_key_id: target.id,
        revoked_at_ms,
    };
    let Ok(signature) = BASE64.decode(signature_b64) else {
        return Ok(Err(DeviceKeyRefusal::SignatureInvalid));
    };
    // #3068: `device_revoke.v2` (the root names the revoked public key, so
    // the relayed letter binds key and id for the host), or v1 — what the
    // desktop app (E5 #3076) signs today. A host that is relayed a v1 letter
    // revokes the id only; the local socket carries the key (workd
    // `human_trust`).
    let canonical = match letter
        .verify_v2(&target.public_key, &root.public_key_bytes(), &signature)
        .or_else(|_| letter.verify(&root.public_key_bytes(), &signature))
    {
        Ok(canonical) => canonical,
        Err(_) => return Ok(Err(DeviceKeyRefusal::SignatureInvalid)),
    };

    sqlx::query(
        "UPDATE member_device_key \
            SET revoked_at = COALESCE(revoked_at, now()), \
                revoked_reason = COALESCE(revoked_reason, 'signed'), \
                revoked_by_key_id = $2, revocation_sig = $3, revoked_at_ms = $4 \
          WHERE id = $1 AND revocation_sig IS NULL",
    )
    .bind(target.id)
    .bind(root.id)
    .bind(BASE64.encode(canonical))
    .bind(revoked_at_ms)
    .execute(&mut *conn)
    .await?;
    let record = load_device_key_in_tx(conn, target.id)
        .await?
        .ok_or(sqlx::Error::RowNotFound)?;
    Ok(Ok(record))
}

/// A stored `device_revoke` letter (v2, or v1), in the shape workd (E4 #3024) takes
/// from `pendingControls.deviceRevocations[]`: the letter's own fields plus the
/// revoked public key, which workd needs to refuse the key under any id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevocationLetter {
    pub workspace_id: Uuid,
    pub member_id: Uuid,
    pub root_key_id: Uuid,
    pub target_key_id: Uuid,
    pub revoked_at_ms: i64,
    pub signature: String,
    pub target_public_key: String,
}

/// Every signed revocation letter of one member (D-7: the server relays what
/// the root signed; a session-end revocation has no letter and is not relayed —
/// workd never trusted a key the server alone vouched for).
pub async fn list_revocation_letters_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Vec<RevocationLetter>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT id, revoked_by_key_id, revoked_at_ms, revocation_sig, public_key \
           FROM member_device_key \
          WHERE workspace_id = $1 AND member_id = $2 AND revocation_sig IS NOT NULL \
          ORDER BY revoked_at DESC, id \
          LIMIT 256",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(RevocationLetter {
                workspace_id,
                member_id,
                root_key_id: row.try_get("revoked_by_key_id")?,
                target_key_id: row.try_get("id")?,
                revoked_at_ms: row.try_get("revoked_at_ms")?,
                signature: row.try_get("revocation_sig")?,
                target_public_key: row.try_get("public_key")?,
            })
        })
        .collect()
}

/// One lineage ended: its live keys end with it (D-7). Runs in the caller's
/// tenant transaction next to the token revocation and the push invalidation,
/// so the session, its registrations and its keys end in one commit. Never
/// `DELETE`. Returns how many rows this call flipped.
pub async fn revoke_session_device_keys_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    session_id: Uuid,
    reason: DeviceKeyRevocationReason,
) -> Result<u64, sqlx::Error> {
    Ok(sqlx::query(
        "UPDATE member_device_key \
            SET revoked_at = now(), revoked_reason = $4 \
          WHERE workspace_id = $1 AND member_id = $2 AND session_id = $3 \
            AND revoked_at IS NULL",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(session_id)
    .bind(reason.as_str())
    .execute(&mut *conn)
    .await?
    .rows_affected())
}

/// The caller's live key row for `public_key`, if the public key is live in
/// this workspace under the caller on a sign-in other than `caller_session`
/// that can no longer rotate — the shape a register answers with
/// [`REFUSAL_DEVICE_KEY_REBIND_REQUIRED`] rather than "already registered".
pub async fn rebindable_key_id_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    caller_session: Uuid,
    public_key: &str,
) -> Result<Option<Uuid>, sqlx::Error> {
    let sql = concat!(
        "SELECT k.id FROM member_device_key k \
          WHERE k.workspace_id = $1 AND k.member_id = $2 AND k.public_key = $3 \
            AND k.revoked_at IS NULL AND k.session_id <> $4 AND NOT ",
        own_lineage_live_sql!()
    );
    sqlx::query_scalar(sql)
        .bind(workspace_id)
        .bind(member_id)
        .bind(public_key)
        .bind(caller_session)
        .fetch_optional(&mut *conn)
        .await
}

/// A `device_rebind.v1` letter (#3097, ADR-0146 D-7 증보): move the caller's
/// live key for `public_key` onto the caller's own sign-in `caller_session`.
///
/// The caller (the register route) has already share-locked `caller_session`
/// as live ([`crate::lock_live_session_lineage`]) — token rows first, then the
/// key row here, the order every session end takes.
///
/// Refused unless all hold:
///   * the public key is live in this workspace, under the caller
///     (`NotFound` / `MemberMismatch`);
///   * the key's own lineage can no longer rotate (`LineageLive`): a live
///     sign-in keeps its key, and a lineage never becomes live again, which is
///     what makes the letter single-use (see [`DeviceRebind`]);
///   * a root (`macos`) key is not moved into a QR-linked session
///     (`RootLinkedSession`), as at registration;
///   * `signed_at_ms` is within ±[`MAX_CLOCK_SKEW_MS`] of `now_ms`, and the
///     letter — rebuilt from the **stored** key id and public key plus the
///     caller's workspace, member and sign-in — verifies under that same key
///     (`SignatureInvalid`).
///
/// No password: the proof is the key itself, which is what the root
/// password step-up (review H1) stands in for when a key is *new*. The id,
/// the endorsement letter and everything signed under the id stay, so a phone
/// keeps its approval and workd keeps its pin. Moving the key onto the caller's
/// own lineage already in place is a no-op that still needs a valid letter.
#[allow(clippy::too_many_arguments)]
pub async fn rebind_device_key_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    caller_session: Uuid,
    caller_linked: bool,
    public_key: &str,
    signed_at_ms: i64,
    signature_b64: &str,
    now_ms: i64,
) -> Result<Result<DeviceKeyRecord, DeviceKeyRefusal>, sqlx::Error> {
    let found: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM member_device_key \
          WHERE workspace_id = $1 AND public_key = $2 AND revoked_at IS NULL",
    )
    .bind(workspace_id)
    .bind(public_key)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(key_id) = found else {
        return Ok(Err(DeviceKeyRefusal::NotFound));
    };
    lock_keys_in_tx(conn, &[key_id]).await?;
    let Some(key) = load_device_key_in_tx(conn, key_id).await? else {
        return Ok(Err(DeviceKeyRefusal::NotFound));
    };
    if !key.is_live() {
        return Ok(Err(DeviceKeyRefusal::NotFound));
    }
    if key.member_id != member_id {
        return Ok(Err(DeviceKeyRefusal::MemberMismatch));
    }
    if key.alg != DEVICE_KEY_ALG_P256 {
        return Ok(Err(DeviceKeyRefusal::SignatureInvalid));
    }
    if key.session_id != caller_session && key.lineage_live {
        return Ok(Err(DeviceKeyRefusal::LineageLive));
    }
    if key.platform == DEVICE_KEY_PLATFORM_MACOS && caller_linked {
        return Ok(Err(DeviceKeyRefusal::RootLinkedSession));
    }
    // #3119: a phone key moves only from a QR-linked sign-in to a QR-linked
    // sign-in. One registered elsewhere (before the rule) stays where it is and
    // ends with its lineage; its phone links by QR and registers anew.
    if key.platform == DEVICE_KEY_PLATFORM_IOS && (!caller_linked || !key.linked_session) {
        return Ok(Err(DeviceKeyRefusal::RequiresLinkedSession));
    }
    // #3127: the destination lineage keeps one phone key.
    if key.platform == DEVICE_KEY_PLATFORM_IOS && key.session_id != caller_session {
        lock_phone_key_slot(conn, workspace_id, caller_session).await?;
        if other_live_phone_key_id(conn, workspace_id, caller_session, Some(key.id), None)
            .await?
            .is_some()
        {
            return Ok(Err(DeviceKeyRefusal::LineageHasPhoneKey));
        }
    }
    if signed_at_ms <= 0 || signed_at_ms.abs_diff(now_ms) > MAX_CLOCK_SKEW_MS as u64 {
        return Ok(Err(DeviceKeyRefusal::SignatureInvalid));
    }
    let letter = DeviceRebind {
        workspace_id,
        member_id,
        key_id: key.id,
        public_key_b64: &key.public_key,
        session_id: caller_session,
        signed_at_ms,
    };
    let Ok(signature) = BASE64.decode(signature_b64) else {
        return Ok(Err(DeviceKeyRefusal::SignatureInvalid));
    };
    if letter.verify(&signature).is_err() {
        return Ok(Err(DeviceKeyRefusal::SignatureInvalid));
    }
    if key.session_id == caller_session {
        return Ok(Ok(key));
    }
    let moved = sqlx::query(
        "UPDATE member_device_key SET session_id = $2 \
          WHERE id = $1 AND revoked_at IS NULL AND session_id = $3",
    )
    .bind(key.id)
    .bind(caller_session)
    .bind(key.session_id)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    // The row is locked above and was just read live on `key.session_id`.
    if moved != 1 {
        return Err(sqlx::Error::RowNotFound);
    }
    let record = load_device_key_in_tx(conn, key.id)
        .await?
        .ok_or(sqlx::Error::RowNotFound)?;
    Ok(Ok(record))
}

/// Every session of the member ended: every live key of the member ends.
pub async fn revoke_member_device_keys_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<u64, sqlx::Error> {
    Ok(sqlx::query(
        "UPDATE member_device_key \
            SET revoked_at = now(), revoked_reason = 'member_sessions_ended' \
          WHERE workspace_id = $1 AND member_id = $2 AND revoked_at IS NULL",
    )
    .bind(workspace_id)
    .bind(member_id)
    .execute(&mut *conn)
    .await?
    .rows_affected())
}

/// Re-check the caller's password without changing anything — the step-up a
/// root registration needs (review H1: a stolen refresh token alone must not
/// mint a root). `false` for a wrong password or a member with none.
pub async fn verify_own_password_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    password: &str,
) -> Result<bool, sqlx::Error> {
    let ok: Option<Option<bool>> = sqlx::query_scalar(
        "SELECT CASE WHEN h.password_hash IS NULL OR h.password_hash = '' THEN false \
                     ELSE momo_password_verify($3, h.password_hash) END \
           FROM human h \
          WHERE h.member_id = $1 AND h.workspace_id = $2",
    )
    .bind(member_id)
    .bind(workspace_id)
    .bind(password)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(ok.flatten() == Some(true))
}

// ---------------------------------------------------------------------------
// host_register (D-8)
// ---------------------------------------------------------------------------

/// The signature half of a member-scoped host registration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostRegisterProof {
    pub device_key_id: Uuid,
    /// The host id candidate; the host row is inserted under this id, so a
    /// replayed statement collides with the row it created.
    pub host_id: Uuid,
    pub nonce: Uuid,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    /// base64 raw `r‖s`.
    pub signature_b64: String,
}

/// A `host_register` statement that verified: what `action_signature` keeps
/// (#3023 records it as the person's provenance of the registration).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedHostRegister {
    /// The canonical low-s signature.
    pub signature: [u8; 64],
    /// The 13 lines that verified.
    pub signed_bytes: Vec<u8>,
    /// The root key's stored public key (base64).
    pub public_key_b64: String,
}

/// Verify a `host_register` statement against the caller's live root
/// candidate. `host_public_key_b64` and `label` are the values the host row
/// will store (already normalized); `instance_id` is the server's own, never
/// the caller's. The nonce is not spent here: the route spends it
/// (`human_control::consume_human_nonce_in_tx`) once it knows the host id is
/// free, so a replay still reads `host_register_replayed`.
#[allow(clippy::too_many_arguments)]
pub async fn verify_host_register_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    instance_id: &str,
    proof: &HostRegisterProof,
    host_public_key_b64: &str,
    label: &str,
    now_ms: i64,
) -> Result<Result<VerifiedHostRegister, DeviceKeyRefusal>, sqlx::Error> {
    // Lineage first (token rows), then the root row — the order every session
    // end takes — and both share-locked, so a concurrent end cannot commit
    // between this check and the host insert.
    let lineage_live =
        lock_root_lineage(conn, workspace_id, member_id, proof.device_key_id).await?;
    sqlx::query("SELECT id FROM member_device_key WHERE id = $1 FOR SHARE")
        .bind(proof.device_key_id)
        .fetch_optional(&mut *conn)
        .await?;
    let root = load_device_key_in_tx(conn, proof.device_key_id).await?;
    let root = match root {
        None => return Ok(Err(DeviceKeyRefusal::NotFound)),
        Some(root) if root.member_id != member_id => {
            return Ok(Err(DeviceKeyRefusal::MemberMismatch))
        }
        Some(root) if !root.is_live() || !lineage_live => {
            return Ok(Err(DeviceKeyRefusal::Revoked))
        }
        Some(root) => root,
    };
    if !root.is_root_candidate() || root.alg != DEVICE_KEY_ALG_P256 {
        return Ok(Err(DeviceKeyRefusal::RootNotEligible));
    }
    if check_control_window(proof.issued_at_ms, proof.expires_at_ms, now_ms).is_err() {
        return Ok(Err(DeviceKeyRefusal::SignatureInvalid));
    }
    let statement = HumanControl {
        instance_id,
        workspace_id,
        member_id,
        device_key_id: root.id,
        host_id: proof.host_id,
        session_id: None,
        nonce: proof.nonce,
        issued_at_ms: proof.issued_at_ms,
        expires_at_ms: proof.expires_at_ms,
        content: ControlContent::HostRegister {
            host_public_key_b64,
            host_id: proof.host_id,
            label,
        },
    };
    let Ok(signature) = BASE64.decode(&proof.signature_b64) else {
        return Ok(Err(DeviceKeyRefusal::SignatureInvalid));
    };
    // v2, or v1 (same bytes but the first line, #3027).
    match statement.verify_any(&root.public_key_bytes(), &signature) {
        Ok(verified) => Ok(Ok(VerifiedHostRegister {
            signature: verified.signature,
            signed_bytes: verified.signed_bytes,
            public_key_b64: root.public_key.clone(),
        })),
        Err(_) => Ok(Err(DeviceKeyRefusal::SignatureInvalid)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The WebCrypto test key of `docs/api/human-control-signing.vectors.json`.
    const KEY: &str = "Al5MJdwsIiT7groXgUDS9kC6VMwSS1QutnuZEZlbxi5S";

    fn record(platform: &str) -> DeviceKeyRecord {
        DeviceKeyRecord {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            member_id: Uuid::from_u128(3),
            session_id: Uuid::from_u128(4),
            alg: "p256".into(),
            public_key: KEY.into(),
            platform: platform.into(),
            label: String::new(),
            endorsed_by_key_id: None,
            endorsement_sig: None,
            endorsed_at_ms: None,
            endorser_live: false,
            lineage_live: true,
            linked_session: false,
            linked_from_mac: false,
            created_at_ms: 0,
            revoked_at_ms: None,
            revoked_reason: None,
            revoked_by_key_id: None,
            revocation_sig: None,
            revocation_signed_at_ms: None,
        }
    }

    #[test]
    fn state_is_root_endorsed_unendorsed_or_revoked() {
        assert_eq!(record("macos").state(), DeviceKeyState::Root);
        let phone = record("ios");
        assert_eq!(phone.state(), DeviceKeyState::Unendorsed);
        assert!(!phone.state().can_instruct());
        let mut endorsed = record("ios");
        endorsed.endorsed_by_key_id = Some(Uuid::from_u128(9));
        endorsed.endorser_live = true;
        assert_eq!(endorsed.state(), DeviceKeyState::Endorsed);
        assert!(endorsed.state().can_instruct());
        // The root that endorsed it is gone: the phone falls back to 지시 불가.
        endorsed.endorser_live = false;
        assert_eq!(endorsed.state(), DeviceKeyState::Unendorsed);
        let mut revoked = record("macos");
        revoked.revoked_at_ms = Some(1);
        assert_eq!(revoked.state(), DeviceKeyState::Revoked);
        assert!(!revoked.state().can_instruct());
    }

    #[test]
    fn registration_input_takes_only_a_canonical_compressed_point() {
        assert!(validated_new_device_key("p256", KEY, "ios", Some(" 폰 ")).is_ok());
        assert_eq!(
            validated_new_device_key("ed25519", KEY, "ios", None),
            Err(DeviceKeyInputError::Alg)
        );
        assert_eq!(
            validated_new_device_key("p256", KEY, "android", None),
            Err(DeviceKeyInputError::Platform)
        );
        // 33 bytes that name no point: x = 2^256 − 1 is not a field element.
        let mut off_curve = [0xFFu8; 33];
        off_curve[0] = 2;
        let off_curve = BASE64.encode(off_curve);
        assert_eq!(
            validated_new_device_key("p256", &off_curve, "ios", None),
            Err(DeviceKeyInputError::PublicKey)
        );
        // The uncompressed form of a key is refused: one stored form per key.
        assert_eq!(
            validated_new_device_key("p256", &BASE64.encode([4u8; 65]), "ios", None),
            Err(DeviceKeyInputError::PublicKey)
        );
        assert_eq!(
            validated_new_device_key("p256", "not base64", "ios", None),
            Err(DeviceKeyInputError::PublicKey)
        );
        assert_eq!(
            validated_new_device_key("p256", KEY, "ios", Some("a\nb")),
            Err(DeviceKeyInputError::Label)
        );
    }
}
