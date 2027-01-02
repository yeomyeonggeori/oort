//! The `token` table — issuance records and revocation state (MOMO-300).
//!
//! Ports Swift `Auth/TokenStore.swift` (`record` :50-71, `state` :74-91,
//! `requireActive` :93-106). A JWT signature only proves the token was *issued*;
//! the row proves the session is still *alive*. Without this check a logout or a
//! rotation cannot kill an outstanding token, so the whole revocation story is
//! decorative.
//!
//! **Fail-closed**, exactly like Swift:
//!   * row missing        → 401 `unknown token` (pre-revocation tokens die)
//!   * `revoked_at` set   → 401 `token has been revoked`
//!   * `expires_at` past  → 401 `token has expired` (JWT `exp` already covers
//!     this; the row is belt-and-braces)
//!
//! **Only `sha256(jwt)` is stored** (`token.token_hash bytea`), computed by
//! pgcrypto's `digest()` *inside Postgres* — the raw token never crosses into a
//! table, a log line, or this module's return values.
//!
//! Ownership: this module is the **only** place in the workspace that contains
//! `token` table SQL, mirroring how `momo-outbox` owns `outbox` SQL. It takes a
//! `&mut PgConnection` rather than a pool so the caller opens the tenant scope
//! through `momo_db::with_tenant_tx` — the sole RLS GUC seam stays in `momo-db`
//! (invariant #6), and this crate keeps no DB-topology knowledge. Swift does the
//! same: `TokenStore` runs every query inside `withTenantConnection`, which is
//! literally `withTenantTransaction` (`DB/Database.swift:157-162`) on the api
//! role, scoped by the workspace claimed in the JWT.

use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// Why a presented token is not usable. Each variant carries the Swift 401
/// message verbatim so clients see an unchanged contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenRejection {
    Revoked,
    Expired,
    Unknown,
    /// ADR-0180 D4: the session exists but the issuer has not confirmed SAS.
    Pending,
}

impl TokenRejection {
    /// The exact message Swift's `requireActive` throws.
    pub fn message(self) -> &'static str {
        match self {
            TokenRejection::Revoked => "token has been revoked",
            TokenRejection::Expired => "token has expired",
            TokenRejection::Unknown => "unknown token",
            TokenRejection::Pending => "token has not been activated",
        }
    }
}

impl std::fmt::Display for TokenRejection {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for TokenRejection {}

/// Outcome of looking a presented token up in the `token` table (Swift
/// `TokenStore.TokenState`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenState {
    Active { id: Uuid },
    Revoked { id: Uuid },
    Expired { id: Uuid },
    Pending { id: Uuid },
    Unknown,
}

impl TokenState {
    /// The `requireActive` decision, split from the DB call so the 401 mapping
    /// is unit-testable without a database.
    pub fn require_active(self) -> Result<Uuid, TokenRejection> {
        match self {
            TokenState::Active { id } => Ok(id),
            TokenState::Revoked { .. } => Err(TokenRejection::Revoked),
            TokenState::Expired { .. } => Err(TokenRejection::Expired),
            TokenState::Pending { .. } => Err(TokenRejection::Pending),
            TokenState::Unknown => Err(TokenRejection::Unknown),
        }
    }

    /// The row id, when the token is known at all (for audit callers).
    pub fn token_id(self) -> Option<Uuid> {
        match self {
            TokenState::Active { id }
            | TokenState::Revoked { id }
            | TokenState::Expired { id }
            | TokenState::Pending { id } => Some(id),
            TokenState::Unknown => None,
        }
    }
}

/// The `label` values Swift records for the two halves of a session
/// (`AuthRoutes.recordSessionTokens` :412-426). `hasActiveRealtimeCredential`
/// (`TokenStore.swift:333`) keys off `label = 'access'`, so these strings are
/// load-bearing, not cosmetic.
pub const SESSION_LABEL_ACCESS: &str = "access";
pub const SESSION_LABEL_REFRESH: &str = "refresh";

/// Look up a presented token's revocation state.
///
/// The revoked/expired decision is made **in SQL** so this crate needs no
/// timestamp decoding (and so expiry is judged by the DB clock, the same
/// authority `hasActiveSessionToken` uses).
///
/// `conn` must already carry the tenant GUC (open it with
/// `momo_db::with_tenant_tx`), so the row is only visible inside its own
/// workspace — a token minted for workspace A is `Unknown` when presented with a
/// workspace B scope.
pub async fn token_state(
    conn: &mut PgConnection,
    raw_token: &str,
) -> Result<TokenState, sqlx::Error> {
    // The one and only `token` lookup in the workspace. `digest(text,'sha256')`
    // is pgcrypto's — the raw token is hashed by Postgres, never by us, and
    // never stored.
    let row = sqlx::query(
        "SELECT id, \
                revoked_at IS NOT NULL AS revoked, \
                (expires_at IS NOT NULL AND expires_at < now()) AS expired, \
                pending_sas AS pending \
           FROM token \
          WHERE token_hash = digest($1::text, 'sha256') \
          LIMIT 1",
    )
    .bind(raw_token)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(TokenState::Unknown);
    };
    let id: Uuid = row.try_get("id")?;
    if row.try_get::<bool, _>("revoked")? {
        return Ok(TokenState::Revoked { id });
    }
    if row.try_get::<bool, _>("expired")? {
        return Ok(TokenState::Expired { id });
    }
    if row.try_get::<bool, _>("pending")? {
        return Ok(TokenState::Pending { id });
    }
    Ok(TokenState::Active { id })
}

// ---------------------------------------------------------------------------
// session lineage (#2677)
// ---------------------------------------------------------------------------
//
// A *session* is what a person signs in to and later signs out of. On the wire
// it is an access/refresh pair, but the pair is replaced on every refresh, so
// no single `token.id` names the session for longer than ~15 minutes. The
// lineage id does: both halves of a sign-in carry the same `token.session_id`,
// and every rotation copies it onto the replacement pair.
//
// Authentication never reads it. It exists so something registered *under* a
// session — today a phone's push token — can be ended *with* that session:
// logout and the linked-device disconnect end one lineage, a password change or
// a membership exit ends all of the member's.

/// A fresh lineage for a session that did not exist before this request
/// (login, join, claim, password change, device-link redeem). A refresh must
/// NOT call this: it inherits the lineage of the pair it replaces
/// ([`session_id_of`]), or a logout after the first rotation would end a
/// lineage no registration was ever bound to.
pub fn new_session_id() -> Uuid {
    Uuid::new_v4()
}

/// The lineage of one `token` row. `None` for an unknown id and for a row
/// minted before migration 088 — a legacy session receives a lineage at its
/// next rotation (`refresh` falls back to [`new_session_id`]).
pub async fn session_id_of(
    conn: &mut PgConnection,
    token_id: Uuid,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar::<_, Option<Uuid>>("SELECT session_id FROM token WHERE id = $1")
        .bind(token_id)
        .fetch_optional(&mut *conn)
        .await
        .map(|value| value.flatten())
}

/// Is the app session a request came from still there? For work that goes on after the request was answered (ADR-0218 §23.2):
/// the lineage still holds a refresh row that can rotate. A session from before lineages is its own row. Reads only, so it
/// does not join the session-row lock order. `conn` must carry the tenant GUC.
pub async fn app_session_live(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    token_id: Uuid,
    session_id: Option<Uuid>,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM token \
          WHERE workspace_id = $1 AND actor_member_id = $2 AND kind = 'session' \
            AND CASE WHEN $4::uuid IS NULL THEN id = $3 ELSE session_id = $4 AND label = 'refresh' END \
            AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()))",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(token_id)
    .bind(session_id)
    .fetch_one(&mut *conn)
    .await
}

/// What the credential behind a push registration says about its session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegistrationSession {
    /// A live session row, now share-locked for the rest of the transaction.
    /// `None` is a pre-088 row: live, but with no lineage to bind to.
    Live(Option<Uuid>),
    /// A session row revoked after the auth middleware accepted it — a logout
    /// (or disconnect, or password change) committed in between.
    Ended,
    /// Not a session credential at all (an agent bearer, say). Nothing to bind.
    NotASession,
}

/// Share-lock the calling session's token row and read its lineage.
///
/// `FOR SHARE` is what closes the race with a concurrent logout. Logout takes
/// `FOR UPDATE` on the same access row (`lock_member_session_tokens_by_ids`)
/// before it revokes and invalidates:
///   * registration first → logout waits for this transaction to commit, then
///     invalidates the row this registration wrote;
///   * logout first → this read waits, re-reads the committed row, and sees
///     `revoked_at` set → [`RegistrationSession::Ended`].
///
/// That holds for the access row the logout itself revokes — and only that
/// row. A plain rotation does not revoke the access half it replaces, so an
/// OLDER access token of the same lineage still authenticates for the rest of
/// its 15 minutes after the logout has ended the lineage. It finds its own row
/// live here and binds a new registration to the dead lineage (review L1,
/// measured as REVIEW-R3). Not a regression — before #2677 every registration
/// outlived its session for good — but not closed either: that needs a lineage
/// liveness check in this lock, or lineage-wide access revocation at logout
/// (a token-model change, so an ADR). Follow-up #2696.
///
/// One row, so it cannot invert the id-ordered multi-row locks logout and
/// refresh share.
const LOCK_SESSION_FOR_REGISTRATION_SQL: &str = "SELECT session_id, \
            revoked_at IS NOT NULL AS revoked \
       FROM token \
      WHERE id = $1 \
        AND workspace_id = $2 \
        AND actor_member_id = $3 \
        AND kind = 'session' \
      FOR SHARE";

/// See [`LOCK_SESSION_FOR_REGISTRATION_SQL`]. `conn` must carry the tenant GUC.
pub async fn lock_session_for_registration(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    token_id: Uuid,
) -> Result<RegistrationSession, sqlx::Error> {
    let row = sqlx::query(LOCK_SESSION_FOR_REGISTRATION_SQL)
        .bind(token_id)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(RegistrationSession::NotASession);
    };
    if row.try_get::<bool, _>("revoked")? {
        return Ok(RegistrationSession::Ended);
    }
    Ok(RegistrationSession::Live(row.try_get("session_id")?))
}

/// Record a freshly issued session JWT so it can be revoked later (Swift
/// `TokenStore.record`).
///
/// `expires_at_unix` is the JWT's `exp` in unix seconds — the same value
/// [`crate::IssuedToken`] returns, so the row and the token can never disagree.
/// Every App JWT carries a unique `jti` — random, or for a rotation's
/// successor derived from the spent token, which the single-use gate lets
/// rotate once (#3074) — so `ON CONFLICT (token_hash) DO NOTHING` is a
/// defensive guard against a (practically impossible) sha256 collision, not a
/// dedupe path. `session_id` is the lineage both halves of the
/// pair share (#2677).
#[allow(clippy::too_many_arguments)]
pub async fn record_session_token(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    raw_token: &str,
    label: &str,
    scopes: &[String],
    expires_at_unix: i64,
    session_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO token \
           (workspace_id, kind, actor_member_id, token_hash, scopes, label, expires_at, \
            session_id) \
         VALUES \
           ($1, 'session', $2, digest($3::text, 'sha256'), $4, $5, to_timestamp($6), $7) \
         ON CONFLICT (token_hash) DO NOTHING",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(raw_token)
    .bind(scopes)
    .bind(label)
    .bind(expires_at_unix as f64)
    .bind(session_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// ADR-0180 extras on a freshly minted session row, plus the #2677 lineage.
pub struct DeviceSessionRecord<'a> {
    pub raw_token: &'a str,
    pub label: &'a str,
    pub scopes: &'a [String],
    pub expires_at_unix: i64,
    pub device_label: Option<&'a str>,
    pub pending_sas: bool,
    /// Same value on both halves of the pair; inherited on rotation.
    pub session_id: Uuid,
}

/// Record a session token with the ADR-0180 device-link extras: an optional
/// device label and a pending-SAS gate. Returns the new `token.id` so the
/// link row can name the pair it just minted.
pub async fn record_session_token_with_device(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    record: DeviceSessionRecord<'_>,
) -> Result<Uuid, sqlx::Error> {
    let inserted: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO token \
           (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
            expires_at, device_label, pending_sas, session_id) \
         VALUES \
           ($1, 'session', $2, digest($3::text, 'sha256'), $4, $5, to_timestamp($6), $7, $8, \
            $9) \
         ON CONFLICT (token_hash) DO NOTHING \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(record.raw_token)
    .bind(record.scopes)
    .bind(record.label)
    .bind(record.expires_at_unix as f64)
    .bind(record.device_label)
    .bind(record.pending_sas)
    .bind(record.session_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(id) = inserted {
        return Ok(id);
    }
    sqlx::query_scalar("SELECT id FROM token WHERE token_hash = digest($1::text, 'sha256') LIMIT 1")
        .bind(record.raw_token)
        .fetch_one(&mut *conn)
        .await
}

// ---------------------------------------------------------------------------
// revocation (B1.6) — the write side of the MOMO-300 story
// ---------------------------------------------------------------------------

/// Result of a revoke attempt (Swift `TokenStore.revoke`'s
/// `(id: UUID?, revokedNow: Bool)`).
///
/// `revoked_now == false` means the row was **already** revoked or was never
/// recorded — logout stays idempotent (200), while refresh treats it as the
/// single-use gate failing (401).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RevokeOutcome {
    /// The affected `token.id`, when the token is known at all (for auditing).
    pub id: Option<Uuid>,
    /// Whether *this* call is the one that flipped `revoked_at`.
    pub revoked_now: bool,
}

/// Revoke the presented token (idempotent). Ports Swift `TokenStore.revoke`
/// (`TokenStore.swift:215-245`).
///
/// The `UPDATE … WHERE revoked_at IS NULL RETURNING id` is **the atomic
/// single-use gate**, not a convenience: under concurrent presentations of the
/// same refresh token exactly one caller sees `revoked_now == true` and may mint
/// a replacement pair; every loser sees `false`. A read-then-write
/// (`token_state` → update) would be TOCTOU-racy and let N concurrent replays
/// all rotate — the exact MOMO-300 review finding recorded in
/// `AuthRoutes.swift:169-176`.
pub async fn revoke_token(
    conn: &mut PgConnection,
    raw_token: &str,
) -> Result<RevokeOutcome, sqlx::Error> {
    let revoked: Option<Uuid> = sqlx::query_scalar(
        "UPDATE token \
            SET revoked_at = now() \
          WHERE token_hash = digest($1::text, 'sha256') \
            AND revoked_at IS NULL \
        RETURNING id",
    )
    .bind(raw_token)
    .fetch_optional(&mut *conn)
    .await?;

    if let Some(id) = revoked {
        return Ok(RevokeOutcome {
            id: Some(id),
            revoked_now: true,
        });
    }

    // Already revoked (or never recorded) — resolve the id for auditing.
    let existing: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM token \
          WHERE token_hash = digest($1::text, 'sha256') \
          LIMIT 1",
    )
    .bind(raw_token)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(RevokeOutcome {
        id: existing,
        revoked_now: false,
    })
}

/// The instance-privileged scopes (Swift `AuthRoutes.privilegedScopes` :17 =
/// `["platform:read", CloudCreditRoutes.writeScope]`, and
/// `CloudCreditRoutes.swift:23` = `"platform:credits:write"`).
///
/// This list and the `ANY(scopes)` predicate in
/// [`revoke_privileged_session_tokens`] must always name the same set; the unit
/// test below asserts it, so adding a scope here without widening the sweep (or
/// vice versa) fails the build's test step rather than silently leaving a
/// privileged session alive.
pub const PRIVILEGED_SCOPES: [&str; 2] = ["platform:read", "platform:credits:write"];

/// The bulk privileged-session sweep, kept as a `const` so the unit test can
/// assert it mentions every [`PRIVILEGED_SCOPES`] entry.
const REVOKE_PRIVILEGED_SQL: &str = "UPDATE token \
        SET revoked_at = COALESCE(revoked_at, now()) \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'session' \
        AND revoked_at IS NULL \
        AND ( \
          'platform:read' = ANY(scopes) \
          OR 'platform:credits:write' = ANY(scopes) \
        ) \
    RETURNING id";

/// Revoke every still-live **session** token of one member (access + refresh).
/// Agent bearers are left alone — password rotation is not a member exile.
///
/// The member's **developer tokens** (ADR-0216, `kind = 'dev'`: cards and
/// every login lineage) end here too, in the same transaction — a password
/// change or reset must not leave a CLI credential alive (D7, the trap R9
/// names). They are swept inside this function rather than at its call sites
/// so no caller can forget them. The returned count is still sessions only
/// (the audit's `sessions_revoked`).
///
/// Ending every session also ends everything registered under them: the
/// route that commits this must invalidate the member's push registrations in
/// the same transaction (`momo_push::invalidate_member_push_tokens_in_tx`,
/// #2677). This crate cannot do it itself — `push_token` SQL is momo-push's.
pub async fn revoke_member_session_tokens(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<u64, sqlx::Error> {
    // #3109: one member-wide sweep at a time, then every row it will flip in
    // one id-ordered acquisition, before the `UPDATE` (whose own lock order is
    // scan order, not id order).
    lock_member_wide_sweep_in_tx(conn, workspace_id, member_id).await?;
    // ADR-0216 D7: under the same sweep lock (re-entrant), the developer rows
    // are taken in their own id-ordered acquisition and revoked. Every other
    // multi-row developer lock holds this sweep lock too, so the two
    // acquisitions cannot be interleaved by another sweeper.
    crate::dev_token::revoke_member_dev_tokens_in_tx(conn, workspace_id, member_id).await?;
    lock_member_live_session_rows_in_tx(conn, workspace_id, member_id, false).await?;
    let rows = sqlx::query(REVOKE_MEMBER_SESSION_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.len() as u64)
}

/// The bulk member-session sweep, kept as a `const` so unit tests can assert
/// the owner + kind predicates. ADR-0180 D5's per-device revoke uses the same
/// `UPDATE` shape, narrowed by id.
const REVOKE_MEMBER_SESSION_SQL: &str = "UPDATE token \
        SET revoked_at = COALESCE(revoked_at, now()) \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'session' \
        AND revoked_at IS NULL \
    RETURNING id";

/// Same sweep as [`revoke_member_session_tokens`], restricted to an explicit
/// id set. The `actor_member_id` predicate is load-bearing: a caller cannot
/// revoke another member's rows by guessing ids (ADR-0180 D5 / #2029).
const REVOKE_MEMBER_SESSION_BY_IDS_SQL: &str = "UPDATE token \
        SET revoked_at = COALESCE(revoked_at, now()) \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'session' \
        AND revoked_at IS NULL \
        AND id = ANY($3::uuid[]) \
    RETURNING id";

/// Revoke the still-live **session** tokens in `ids` that belong to `member_id`.
/// Returns how many rows this call flipped. Foreign ids are silently skipped
/// (the owner filter), so a 404 mapping belongs at the route.
pub async fn revoke_member_session_tokens_by_ids(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    ids: &[Uuid],
) -> Result<u64, sqlx::Error> {
    if ids.is_empty() {
        return Ok(0);
    }
    let rows = sqlx::query(REVOKE_MEMBER_SESSION_BY_IDS_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(ids)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.len() as u64)
}

/// # Session-row lock order (#3107) — the one rule
///
/// Every transaction that locks `token` **session** rows takes them in ONE
/// acquisition, in **id order**, through [`lock_session_rows_in_tx`]:
///
/// 1. the `device_link_token` row first, when the path touches a QR link
///    (`momo_auth::device_link::lock_linked_device_in_tx`) — it is what
///    serializes a link's binding, and no path locks it after a `token` row;
/// 2. then every session row the transaction will lock: the named ids (the
///    bound pair, a logout's pair) **and** every still-live row of the lineage
///    they belong to, in a single `ORDER BY id FOR UPDATE`;
/// 3. whatever the transaction locks later (a lineage sweep's `UPDATE`, the
///    recovery's re-read, a rebind that revokes the old access half) is a row
///    it already holds or a row it inserted itself.
///
/// Why one acquisition and not "the pair, then the lineage": two id-ordered
/// acquisitions in a row are not id-ordered together. A linked path that
/// held the bound pair (the lineage's highest ids) and then locked the
/// lineage waited on a lower live row while holding the pair — and a sweep
/// that does not pass through the link row (reuse, `end_lineage`, sign-out)
/// holds that lower row and needs the pair: 40P01 (#3105 review, Low).
///
/// Why link → tokens and not tokens → link: the link row is the only lock
/// that keeps the binding (which pair, hence which lineage) still while it is
/// read; lineage-first would have to guess the lineage from an unlocked read
/// and retry when it moved. Paths without a link never take the link row, so
/// they cannot close a cycle through it.
///
/// Member-wide sweeps (`revoke_member_session_tokens`,
/// `revoke_privileged_session_tokens`) span many lineages. A bare `UPDATE`
/// locks rows in scan order, so they take their rows first through
/// [`lock_member_live_session_rows_in_tx`] — the same `ORDER BY id FOR UPDATE`
/// — and queue behind each other per member ([`lock_member_wide_sweep_in_tx`]):
/// a sweeper that already holds a lineage cannot be ordered against another
/// one's (#3109).
///
/// `lock_live_session_lineage` (device keys) is the same rule at `FOR SHARE`:
/// an id-ordered subset (the lineage's refresh rows) of the same total order,
/// kept shared so concurrent signers do not queue behind each other.
const LOCK_SESSION_ROWS_SQL: &str = "SELECT id, \
            (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS live \
       FROM token \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'session' \
        AND ( \
              id = ANY($3::uuid[]) \
           OR ($4::uuid IS NOT NULL AND session_id = $4 AND revoked_at IS NULL) \
            ) \
      ORDER BY id \
        FOR UPDATE";

/// One locked session row: its id, and whether it is live (unrevoked and
/// unexpired) as of the lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LockedSessionRow {
    pub id: Uuid,
    pub live: bool,
}

/// THE session-row lock (see [`LOCK_SESSION_ROWS_SQL`] for the rule): `ids`
/// (revoked or not — a revoked sibling still serializes) plus every
/// still-live row of `lineage`, in one id-ordered `FOR UPDATE`. Missing and
/// foreign ids are skipped (the owner filter). `lineage = None` (a pre-088
/// pair) locks `ids` alone.
///
/// SABOTAGE(pair-first): have `lock_linked_device_in_tx` pass `None` here —
/// `a_linked_recovery_and_a_lineage_sweep_never_deadlock` goes RED (40P01).
pub async fn lock_session_rows_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    lineage: Option<Uuid>,
    ids: &[Uuid],
) -> Result<Vec<LockedSessionRow>, sqlx::Error> {
    if ids.is_empty() && lineage.is_none() {
        return Ok(Vec::new());
    }
    let mut ordered = ids.to_vec();
    ordered.sort_unstable();
    ordered.dedup();
    let rows: Vec<(Uuid, bool)> = sqlx::query_as(LOCK_SESSION_ROWS_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(&ordered)
        .bind(lineage)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows
        .into_iter()
        .map(|(id, live)| LockedSessionRow { id, live })
        .collect())
}

/// # Member-wide sweeps — one at a time per member (#3109)
///
/// A member-wide sweep ends every live session row of the member, so it needs
/// rows the caller's own lineage lock did not cover. A rotation that
/// downgrades a privileged session holds its lineage and THEN sweeps: two of
/// them on two devices each hold their own lineage and want the other's
/// (`{5,9}` vs `{2,12}`) — and a second id-ordered acquisition after the
/// lineage one is not id-ordered together with it. So the sweepers queue on a
/// per-member transaction lock, taken **before the transaction's first
/// `token` lock** (after the `device_link_token` row is fine: no sweeper waits
/// on a link row while holding this).
///
/// Everything else that locks session rows takes them in ONE acquisition and
/// wants nothing afterwards, so it can wait for a sweeper but never close a
/// cycle with one. [`revoke_member_session_tokens`] and
/// [`revoke_privileged_session_tokens`] call this themselves (re-entrant); a
/// caller that locks token rows before sweeping must call it first.
///
/// SABOTAGE(no-queue): make this a no-op —
/// `two_downgrading_rotations_on_two_lineages_never_deadlock` goes RED (40P01).
pub async fn lock_member_wide_sweep_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(MEMBER_WIDE_SWEEP_LOCK_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// The key is the pair of ids, hashed to 64 bits by Postgres (`hashtextextended`,
/// so no client-side hash to drift). A collision only over-serializes.
const MEMBER_WIDE_SWEEP_LOCK_SQL: &str = "SELECT pg_advisory_xact_lock( \
       hashtextextended('member-session-sweep:' || $1::text || ':' || $2::text, 0))";

/// The member-wide lock: the member's live session rows (or, when
/// `privileged_only`, the live ones carrying an instance-privileged scope) in
/// one `ORDER BY id FOR UPDATE` — the same total order as
/// [`LOCK_SESSION_ROWS_SQL`]. Under READ COMMITTED the predicate is re-checked
/// after a wait, so a row a concurrent sweep already revoked drops out.
const LOCK_MEMBER_LIVE_SESSION_ROWS_SQL: &str = "SELECT id \
       FROM token \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'session' \
        AND revoked_at IS NULL \
        AND ( \
          NOT $3::boolean \
          OR 'platform:read' = ANY(scopes) \
          OR 'platform:credits:write' = ANY(scopes) \
        ) \
      ORDER BY id \
        FOR UPDATE";

/// See [`LOCK_MEMBER_LIVE_SESSION_ROWS_SQL`]. Returns the locked ids.
///
/// SABOTAGE(unordered): make `revoke_member_session_tokens` skip this call —
/// `a_member_wide_sweep_and_a_lineage_sweep_never_deadlock` goes RED (40P01).
pub async fn lock_member_live_session_rows_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    privileged_only: bool,
) -> Result<Vec<Uuid>, sqlx::Error> {
    sqlx::query_scalar(LOCK_MEMBER_LIVE_SESSION_ROWS_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(privileged_only)
        .fetch_all(&mut *conn)
        .await
}

/// The lineage sweep. The member predicate is belt-and-braces (a lineage never
/// spans members); `revoked_at IS NULL` keeps a repeat a no-op that reports 0.
const REVOKE_SESSION_LINEAGE_SQL: &str = "UPDATE token \
        SET revoked_at = COALESCE(revoked_at, now()) \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'session' \
        AND session_id = $3 \
        AND revoked_at IS NULL \
    RETURNING id";

/// Revoke every still-live **session** token of one lineage (`token.session_id`,
/// #2677) — every access and refresh half that sign-in ever minted, however
/// many rotations ago. The R1 half of #3022: a refresh token presented after it
/// was spent means two parties hold the lineage, and neither may keep it
/// (ADR-0188 §4 R1 「재사용이 보이면 그 기기의 세션 계열을 전부 폐기」).
///
/// Ending the lineage ends what was registered under it: the caller runs the
/// push and device-key halves in the same transaction. Returns how many rows
/// this call flipped.
pub async fn revoke_session_lineage_tokens(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    session_id: Uuid,
) -> Result<u64, sqlx::Error> {
    // The one rule (#3107): the lineage's rows in one id-ordered acquisition
    // before the sweep flips them.
    lock_session_rows_in_tx(conn, workspace_id, member_id, Some(session_id), &[]).await?;
    let rows = sqlx::query(REVOKE_SESSION_LINEAGE_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(session_id)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.len() as u64)
}

/// Share-lock the live refresh half(s) of one lineage, in id order.
///
/// A lineage is alive while it can still rotate: some refresh row of it is
/// unrevoked and unexpired. An access token alone is not enough — a plain
/// rotation leaves the older access halves live for their 15 minutes, so an
/// access token can outlive the logout that ended its lineage (#2696). A
/// device key bound to such a lineage would outlive the sign-in it claims to
/// belong to, so key registration asks this instead of the access row.
///
/// `FOR SHARE` in id order serializes with every sweep that ends the lineage
/// (logout, unlink, the reuse sweep, the member-wide sweeps all take `FOR
/// UPDATE` or `UPDATE` on these rows): whichever commits first, the other sees
/// it.
const LOCK_LIVE_LINEAGE_SQL: &str = "SELECT id \
       FROM token \
      WHERE workspace_id = $1 \
        AND actor_member_id = $2 \
        AND kind = 'session' \
        AND session_id = $3 \
        AND label = 'refresh' \
        AND revoked_at IS NULL \
        AND (expires_at IS NULL OR expires_at > now()) \
      ORDER BY id \
        FOR SHARE";

/// See [`LOCK_LIVE_LINEAGE_SQL`]. `true` when the lineage can still rotate.
pub async fn lock_live_session_lineage(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    session_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let rows = sqlx::query(LOCK_LIVE_LINEAGE_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .bind(session_id)
        .fetch_all(&mut *conn)
        .await?;
    Ok(!rows.is_empty())
}

/// Take `FOR UPDATE` on `ids` in id order — [`lock_session_rows_in_tx`] with
/// no lineage. Logout's pair. Empty input is a no-op.
pub async fn lock_member_session_tokens_by_ids(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    ids: &[Uuid],
) -> Result<(), sqlx::Error> {
    lock_session_rows_in_tx(conn, workspace_id, member_id, None, ids).await?;
    Ok(())
}

/// `token.device_label` on a session row, when present. Used by refresh to
/// copy ADR-0180 device metadata onto the rotated pair.
pub async fn session_device_label(
    conn: &mut PgConnection,
    token_id: Uuid,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar::<_, Option<String>>("SELECT device_label FROM token WHERE id = $1")
        .bind(token_id)
        .fetch_optional(&mut *conn)
        .await
        .map(|value| value.flatten())
}

/// Revoke every still-live **session** token of one member that carries an
/// instance-privileged scope, returning how many rows this call killed. Ports
/// Swift `TokenStore.revokePrivilegedSessionTokens` (`TokenStore.swift:254-277`).
///
/// Ordinary `messages:*`-only sessions are deliberately preserved: losing
/// operator standing must end the operator's *privileged* sessions, not log the
/// human out of the messenger. Swift calls this from two places — a fresh login
/// (bulk rotation of the previous privileged generation) and a refresh that
/// discovers the member is no longer eligible; the Rust refresh route uses the
/// second (`routes::auth_routes::refresh`).
pub async fn revoke_privileged_session_tokens(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<u64, sqlx::Error> {
    // #3109: as `revoke_member_session_tokens`, narrowed to the privileged rows.
    lock_member_wide_sweep_in_tx(conn, workspace_id, member_id).await?;
    lock_member_live_session_rows_in_tx(conn, workspace_id, member_id, true).await?;
    let rows = sqlx::query(REVOKE_PRIVILEGED_SQL)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.len() as u64)
}

/// Whether `scopes` carries any instance-privileged scope (Swift
/// `carriedPrivilegedScopes` :183-185).
pub fn carries_privileged_scope(scopes: &[String]) -> bool {
    scopes
        .iter()
        .any(|scope| PRIVILEGED_SCOPES.contains(&scope.as_str()))
}

/// `scopes` minus every privileged scope — Swift `AuthRoutes.refreshedScopes`
/// (`AuthRoutes.swift:361-368`) with `remainsPrivileged == false`. Order is
/// preserved so a refreshed token's scope list stays comparable to the original.
pub fn without_privileged_scopes(scopes: &[String]) -> Vec<String> {
    scopes
        .iter()
        .filter(|scope| !PRIVILEGED_SCOPES.contains(&scope.as_str()))
        .cloned()
        .collect()
}

/// The scope an **agent** bearer must carry to hold a realtime connection
/// (Swift `TokenStore.hasActiveRealtimeCredential` :336 and
/// `AuthRoutes.realtimeToken` :311-313).
pub const SCOPE_REALTIME_SUBSCRIBE: &str = "realtime:subscribe";

/// The realtime-credential liveness predicate, kept as a `const` so the unit
/// test can assert it still names both credential shapes and the
/// [`SCOPE_REALTIME_SUBSCRIBE`] literal.
const ACTIVE_REALTIME_CREDENTIAL_SQL: &str = "SELECT EXISTS( \
       SELECT 1 \
         FROM token t \
         JOIN member m \
           ON m.id = t.actor_member_id \
          AND m.workspace_id = t.workspace_id \
          AND m.status = 'active' \
          AND m.deleted_at IS NULL \
        WHERE t.id = $1 \
          AND t.actor_member_id = $2 \
          AND t.workspace_id = $3 \
          AND t.revoked_at IS NULL \
          AND NOT t.pending_sas \
          AND (t.expires_at IS NULL OR t.expires_at > now()) \
          AND ( \
            (m.kind = 'human' AND t.kind = 'session' AND t.label = 'access') \
            OR \
            (m.kind = 'agent' AND t.kind = 'agent_bearer' \
             AND 'realtime:subscribe' = ANY(t.scopes)) \
          ))";

/// Is the credential a Centrifugo connection token was minted from **still
/// alive**? Ports Swift `TokenStore.hasActiveRealtimeCredential`
/// (`TokenStore.swift:312-344`) predicate for predicate.
///
/// This is the reason a revocation takes effect on the realtime rail at all. A
/// Centrifugo connection JWT lives for minutes and the broker will happily keep
/// a connection open for its whole TTL; the subscribe proxy calls this on every
/// subscribe attempt, so a logged-out session cannot open a *new* subscription
/// even while its connection token is still cryptographically valid.
///
/// It also refuses to let one credential borrow another's liveness: the row must
/// belong to `member_id` in `workspace_id`, be the member's own credential shape
/// (a human's session **access** row, or an agent bearer carrying
/// `realtime:subscribe`), and still be unrevoked and unexpired.
///
/// `conn` must already carry the tenant GUC (`momo_db::with_tenant_tx`).
pub async fn has_active_realtime_credential(
    conn: &mut PgConnection,
    token_id: Uuid,
    member_id: Uuid,
    workspace_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(ACTIVE_REALTIME_CREDENTIAL_SQL)
        .bind(token_id)
        .bind(member_id)
        .bind(workspace_id)
        .fetch_one(&mut *conn)
        .await
}

/// Seconds of life the credential a connection token binds to has left, by the
/// DB clock (`None` = the row has no expiry). `Some(0)` when the row is missing
/// or already expired, so a caller treats "gone" like "about to expire" (#4311).
/// Floor-rounded: it must never promise more life than the row has.
///
/// `conn` must already carry the tenant GUC.
pub async fn credential_remaining_seconds(
    conn: &mut PgConnection,
    token_id: Uuid,
    member_id: Uuid,
    workspace_id: Uuid,
) -> Result<Option<i64>, sqlx::Error> {
    let row: Option<Option<f64>> = sqlx::query_scalar(
        "SELECT EXTRACT(EPOCH FROM (expires_at - now()))::float8 \
           FROM token \
          WHERE id = $1 AND actor_member_id = $2 AND workspace_id = $3",
    )
    .bind(token_id)
    .bind(member_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match row {
        None => Some(0),
        Some(None) => None,
        Some(Some(seconds)) => Some((seconds.floor() as i64).max(0)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejection_messages_match_swift() {
        assert_eq!(TokenRejection::Revoked.message(), "token has been revoked");
        assert_eq!(TokenRejection::Expired.message(), "token has expired");
        assert_eq!(TokenRejection::Unknown.message(), "unknown token");
        assert_eq!(
            TokenRejection::Pending.message(),
            "token has not been activated"
        );
    }

    #[test]
    fn only_an_active_row_authenticates() {
        let id = Uuid::from_u128(42);
        assert_eq!(TokenState::Active { id }.require_active(), Ok(id));
        assert_eq!(
            TokenState::Revoked { id }.require_active(),
            Err(TokenRejection::Revoked)
        );
        assert_eq!(
            TokenState::Expired { id }.require_active(),
            Err(TokenRejection::Expired)
        );
        // Fail closed: a token with no row is rejected, not waved through.
        assert_eq!(
            TokenState::Unknown.require_active(),
            Err(TokenRejection::Unknown)
        );
        assert_eq!(
            TokenState::Pending { id }.require_active(),
            Err(TokenRejection::Pending)
        );
    }

    #[test]
    fn session_labels_match_swift() {
        assert_eq!(SESSION_LABEL_ACCESS, "access");
        assert_eq!(SESSION_LABEL_REFRESH, "refresh");
    }

    #[test]
    fn privileged_scopes_match_swift() {
        // Swift AuthRoutes.privilegedScopes :17 + CloudCreditRoutes.writeScope :23.
        assert_eq!(
            PRIVILEGED_SCOPES,
            ["platform:read", "platform:credits:write"]
        );
    }

    /// Drift guard: the Rust-side scope predicate and the SQL sweep must name
    /// the same set, or a scope could be stripped from a refreshed token while
    /// its sibling sessions stay alive (or vice versa).
    #[test]
    fn member_session_revoke_is_owner_and_kind_scoped() {
        for needle in [
            "actor_member_id = $2",
            "kind = 'session'",
            "revoked_at IS NULL",
        ] {
            assert!(
                REVOKE_MEMBER_SESSION_SQL.contains(needle),
                "revoke_member_session_tokens lost `{needle}`"
            );
            assert!(
                REVOKE_MEMBER_SESSION_BY_IDS_SQL.contains(needle),
                "revoke_member_session_tokens_by_ids lost `{needle}`"
            );
        }
        assert!(
            REVOKE_MEMBER_SESSION_BY_IDS_SQL.contains("id = ANY($3::uuid[])"),
            "per-device revoke must name the id set"
        );
    }

    /// #2677 — the registration lock must stay a *share* lock on the caller's
    /// own session row. Drop `FOR SHARE` and a logout can commit between the
    /// read and the registration's write, leaving a live push token under a
    /// dead session; drop the owner/kind predicates and a registration could
    /// bind to someone else's lineage.
    #[test]
    fn the_registration_lock_is_a_share_lock_on_the_callers_session_row() {
        for needle in [
            "id = $1",
            "workspace_id = $2",
            "actor_member_id = $3",
            "kind = 'session'",
            "FOR SHARE",
        ] {
            assert!(
                LOCK_SESSION_FOR_REGISTRATION_SQL.contains(needle),
                "lock_session_for_registration lost `{needle}`"
            );
        }
        assert!(
            !LOCK_SESSION_FOR_REGISTRATION_SQL.contains("revoked_at IS NULL"),
            "an ended session must be SEEN (and refused), not filtered into NotASession"
        );
    }

    #[test]
    fn a_fresh_lineage_is_never_reused() {
        assert_ne!(
            new_session_id(),
            new_session_id(),
            "two sign-ins must never share a lineage"
        );
    }

    #[test]
    fn linked_session_lock_orders_ids_and_keeps_the_owner_filter() {
        for needle in [
            "actor_member_id = $2",
            "kind = 'session'",
            "id = ANY($3::uuid[])",
            "ORDER BY id",
            "FOR UPDATE",
        ] {
            assert!(
                LOCK_SESSION_ROWS_SQL.contains(needle),
                "lock_session_rows_in_tx lost `{needle}`"
            );
        }
        // A named id is locked whether revoked or not (an already-revoked
        // sibling still serializes refresh and revoke); only the lineage arm
        // is narrowed to live rows.
        assert!(
            LOCK_SESSION_ROWS_SQL
                .contains("OR ($4::uuid IS NOT NULL AND session_id = $4 AND revoked_at IS NULL)"),
            "the named ids and the lineage's live rows must be ONE id-ordered acquisition (#3107)"
        );
    }

    #[test]
    fn the_sweep_sql_covers_every_privileged_scope() {
        for scope in PRIVILEGED_SCOPES {
            assert!(
                REVOKE_PRIVILEGED_SQL.contains(&format!("'{scope}' = ANY(scopes)")),
                "revoke_privileged_session_tokens must sweep '{scope}'"
            );
        }
        assert!(
            REVOKE_PRIVILEGED_SQL.contains("kind = 'session'"),
            "the sweep is scoped to session tokens (agent bearers are not touched)"
        );
    }

    #[test]
    fn the_member_wide_lock_orders_ids_and_names_every_privileged_scope() {
        for needle in [
            "actor_member_id = $2",
            "kind = 'session'",
            "revoked_at IS NULL",
            "ORDER BY id",
            "FOR UPDATE",
        ] {
            assert!(
                LOCK_MEMBER_LIVE_SESSION_ROWS_SQL.contains(needle),
                "lock_member_live_session_rows_in_tx lost `{needle}`"
            );
        }
        for scope in PRIVILEGED_SCOPES {
            assert!(
                LOCK_MEMBER_LIVE_SESSION_ROWS_SQL.contains(&format!("'{scope}' = ANY(scopes)")),
                "the privileged lock must cover '{scope}' like the sweep does"
            );
        }
    }

    #[test]
    fn only_privileged_scopes_are_stripped() {
        let scopes = vec![
            "messages:write".to_string(),
            "platform:read".to_string(),
            "messages:read".to_string(),
            "platform:credits:write".to_string(),
        ];
        assert!(carries_privileged_scope(&scopes));
        assert_eq!(
            without_privileged_scopes(&scopes),
            vec!["messages:write".to_string(), "messages:read".to_string()],
            "ordinary scopes survive a downgrade, in order"
        );

        let ordinary = vec!["messages:write".to_string(), "messages:read".to_string()];
        assert!(!carries_privileged_scope(&ordinary));
        assert_eq!(
            without_privileged_scopes(&ordinary),
            ordinary,
            "a non-privileged token is unchanged by the filter"
        );
    }

    #[test]
    fn revoke_outcome_distinguishes_the_first_call() {
        let id = Uuid::from_u128(7);
        let first = RevokeOutcome {
            id: Some(id),
            revoked_now: true,
        };
        let repeat = RevokeOutcome {
            id: Some(id),
            revoked_now: false,
        };
        assert_ne!(
            first, repeat,
            "logout idempotency and the refresh single-use gate both read revoked_now"
        );
    }

    /// The realtime predicate must keep naming BOTH credential shapes and the
    /// agent scope literal. Dropping the `label = 'access'` clause would let a
    /// refresh token hold a realtime connection; dropping the scope clause would
    /// let any agent bearer subscribe.
    #[test]
    fn the_realtime_predicate_names_both_credential_shapes() {
        for needle in [
            "kind = 'session'",
            "t.label = 'access'",
            "t.kind = 'agent_bearer'",
            SCOPE_REALTIME_SUBSCRIBE,
            "t.revoked_at IS NULL",
            "NOT t.pending_sas",
            "m.status = 'active'",
        ] {
            assert!(
                ACTIVE_REALTIME_CREDENTIAL_SQL.contains(needle),
                "realtime credential predicate lost `{needle}`"
            );
        }
    }
}
