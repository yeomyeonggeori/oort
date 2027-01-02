//! ADR-0162 hosted-agent static-bearer pairing and activation ledger.
//!
//! This is the sole owner of hosted connection/challenge/token SQL. Callers
//! supply a tenant-scoped transaction and write their audit row before commit.
//! Raw material is generated locally, hashed by PostgreSQL, and returned only
//! from the create/regenerate/confirm mutation that minted it.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde_json::{Map, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::{mint_agent_bearer, AgentBearerIdentity};

pub const HOSTED_PAIRING_PREFIX: &str = "momo_pair_v1";
pub const HOSTED_AGENT_PORT_AUDIENCE: &str = "/v1/mcp/agent-port";
pub const HOSTED_PAIRING_TTL_SECONDS: i64 = 15 * 60;
/// ADR-0162 증보 11 OA1 · P1 — how long a waiting `oauth` connection stays
/// consentable after it is created. Past it the connection is `expired`: it is
/// no consent candidate and a late decision on it is refused. The authorization
/// code that a consent mints keeps its own ten-minute life (증보 21 DP9).
pub const HOSTED_OAUTH_PENDING_TTL_SECONDS: i64 = 15 * 60;
/// The closed refusal code for asking an `oauth` connection for a pairing
/// challenge (ADR-0162 증보 11 OA1): its mode was chosen once, at creation, and
/// it has no static material to regenerate.
pub const HOSTED_OAUTH_NO_PAIRING_CODE: &str = "hosted_oauth_no_pairing";
pub const HOSTED_AGENT_MODEL: &str = "hosted-agent";
pub const HOSTED_AGENT_INERT_BASE_URL: &str = "https://hosted-agent.invalid/disabled";
/// The closed hosted ceiling — the only scopes a human may approve on a hosted
/// connection and the only ones its credential may carry.
///
/// `workspace:propose` (ADR-0186 D2) is the seventh and the first one that is
/// **not** about reading or speaking. `workspace:initiate` (ADR-0186 증보 v5 U-b,
/// #4704) is the eighth: the first scope that lets an agent raise a card **nobody
/// asked for**. An existing connection's approval is unchanged by its arrival
/// (migration 154 only widens the vocabulary). It is here because a scope a human cannot
/// approve is a tool nobody can ever reach; it is *not* in
/// `momo_auth::agent_credential`'s grantable set, because generic agent bearers
/// never reach Agent Port tools at all
/// ([`resolve_hosted_tool_identity_in_tx`] requires a hosted credential class).
/// Neither of the two is in the pairing request the client makes by default (ADR-0186
/// D2: 기본 페어링은 요청하지 않는다). A host that signs in is told all eight by the
/// 401, and the person who approves takes out what it should not have (ADR-0162
/// 증보 21 DP1).
pub const HOSTED_AGENT_SCOPES: [&str; 8] = [
    "agent:port:connect",
    "agent:inbox:read",
    "messages:read",
    "messages:write",
    "agent:jobs:read",
    "agent:runs:callback",
    "workspace:propose",
    "workspace:initiate",
];

const SECRET_BYTES: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostedConnection {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub agent_member_id: Uuid,
    pub status: String,
    pub auth_mode: String,
    pub audience: String,
    pub detected_client_name: Option<String>,
    pub detected_client_version: Option<String>,
    pub approved_channel_ids: Vec<Uuid>,
    pub approved_scopes: Vec<String>,
    pub active_token_id: Option<Uuid>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    /// The row's pairing / consent deadline, when it has one. Read so a waiting
    /// `oauth` connection can report its consent deadline (ADR-0162 증보 11
    /// OA1); the server's DTO decides which rows show it.
    pub pairing_expires_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostedPairingIssuance {
    pub connection: HostedConnection,
    pub pairing_credential: String,
    pub pairing_expires_at_ms: i64,
}

/// A freshly created waiting `oauth` connection (ADR-0162 증보 11 OA1). There
/// is no secret in it: the connection waits for a human's consent, and the
/// only number it carries is the deadline for that consent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostedOauthPendingIssuance {
    pub connection: HostedConnection,
    pub authorization_expires_at_ms: i64,
}

/// One waiting `oauth` connection the deadline sweep moved to `expired`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExpiredOauthConnection {
    pub connection_id: Uuid,
    pub agent_member_id: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostedActivationIssuance {
    pub connection: HostedConnection,
    pub credential_id: Uuid,
    pub credential: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostedConnectionApproval {
    pub agent_member_id: Uuid,
    pub auth_mode: String,
    pub audience: String,
    pub channel_ids: Vec<Uuid>,
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostedMutation<T> {
    Applied(T),
    NotFound,
    WrongState,
    InvalidApproval,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostedProof {
    Rejected,
    Allowed,
    Activated,
    /// Rejected, and the connection stands on nothing (HAP-E6): it is `active`, and
    /// the credential it names, its agent or the agent's membership is no longer
    /// live. Nothing is written here and the connection is locked. The caller must
    /// end it in this same transaction
    /// ([`crate::hosted_disconnect::reconcile_hosted_connection_in_tx`]): what that
    /// takes away has to be written down first. Admission is refused either way.
    Fallen,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum HostedInputError {
    #[error("authMode must equal static_bearer")]
    AuthMode,
    #[error("hosted scopes must be a non-empty subset of the closed hosted scope set and include agent:port:connect")]
    Scopes,
    #[error("approvedChannelIds must be unique")]
    Channels,
    #[error("detected client metadata exceeds the hosted pairing bounds")]
    Observation,
    #[error("credential entropy unavailable")]
    Entropy,
}

pub fn validate_hosted_scopes(scopes: &[String]) -> Result<Vec<String>, HostedInputError> {
    if scopes.is_empty() {
        return Err(HostedInputError::Scopes);
    }
    let mut normalized = Vec::with_capacity(scopes.len());
    for scope in scopes {
        let scope = scope.trim();
        if !HOSTED_AGENT_SCOPES.contains(&scope) || normalized.iter().any(|item| item == scope) {
            return Err(HostedInputError::Scopes);
        }
        normalized.push(scope.to_string());
    }
    if !normalized.iter().any(|scope| scope == "agent:port:connect") {
        return Err(HostedInputError::Scopes);
    }
    Ok(normalized)
}

pub fn validate_channel_ids(channels: &[Uuid]) -> Result<(), HostedInputError> {
    let mut sorted = channels.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    if sorted.len() == channels.len() {
        Ok(())
    } else {
        Err(HostedInputError::Channels)
    }
}

pub fn pairing_workspace_id(raw: &str) -> Option<Uuid> {
    let mut parts = raw.split('.');
    let prefix = parts.next()?;
    let workspace = parts.next()?;
    let secret = parts.next()?;
    if prefix != HOSTED_PAIRING_PREFIX
        || parts.next().is_some()
        || secret.len() < 43
        || !secret
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    Uuid::parse_str(workspace).ok()
}

fn mint_pairing(workspace_id: Uuid) -> Result<String, HostedInputError> {
    let mut secret = [0_u8; SECRET_BYTES];
    getrandom::getrandom(&mut secret).map_err(|_| HostedInputError::Entropy)?;
    Ok(format!(
        "{HOSTED_PAIRING_PREFIX}.{}.{}",
        workspace_id.to_string().to_ascii_lowercase(),
        URL_SAFE_NO_PAD.encode(secret)
    ))
}

const PROJECTION: &str = "id, workspace_id, agent_member_id, status, auth_mode, audience, \
    detected_client_name, detected_client_version, approved_channel_ids, approved_scopes, \
    active_token_id, (EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at_ms, \
    (EXTRACT(EPOCH FROM updated_at) * 1000)::bigint AS updated_at_ms, \
    (EXTRACT(EPOCH FROM pairing_expires_at) * 1000)::bigint AS pairing_expires_at_ms";

fn decode(row: &sqlx::postgres::PgRow) -> Result<HostedConnection, sqlx::Error> {
    Ok(HostedConnection {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        status: row.try_get("status")?,
        auth_mode: row.try_get("auth_mode")?,
        audience: row.try_get("audience")?,
        detected_client_name: row.try_get("detected_client_name")?,
        detected_client_version: row.try_get("detected_client_version")?,
        approved_channel_ids: row.try_get("approved_channel_ids")?,
        approved_scopes: row.try_get("approved_scopes")?,
        active_token_id: row.try_get("active_token_id")?,
        created_at_ms: row.try_get("created_at_ms")?,
        updated_at_ms: row.try_get("updated_at_ms")?,
        pairing_expires_at_ms: row.try_get("pairing_expires_at_ms")?,
    })
}

pub async fn create_hosted_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    created_by: Uuid,
) -> Result<HostedPairingIssuance, sqlx::Error> {
    let raw =
        mint_pairing(workspace_id).map_err(|error| sqlx::Error::Protocol(error.to_string()))?;
    let sql = format!(
        "INSERT INTO hosted_agent_connection \
           (workspace_id, agent_member_id, pairing_challenge_hash, pairing_expires_at, created_by) \
         VALUES ($1, $2, digest($3::text, 'sha256'), now() + ($4::bigint * interval '1 second'), $5) \
         RETURNING {PROJECTION}"
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(agent_member_id)
        .bind(&raw)
        .bind(HOSTED_PAIRING_TTL_SECONDS)
        .bind(created_by)
        .fetch_one(&mut *conn)
        .await?;
    Ok(HostedPairingIssuance {
        connection: decode(&row)?,
        pairing_credential: raw,
        pairing_expires_at_ms: row.try_get("pairing_expires_at_ms")?,
    })
}

/// ADR-0162 증보 11 OA1 — the waiting OAuth connection's starting point.
///
/// `auth_mode='oauth'`, `pairing_pending`, and **no pairing challenge**: the
/// hash stays NULL (migration 074's per-mode shape), so nothing a client could
/// present ever matches this row on the static arm. The deadline is the one
/// thing written beside it; the mode is never written again by any path.
pub async fn create_hosted_oauth_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    created_by: Uuid,
    product: Option<&str>,
) -> Result<HostedOauthPendingIssuance, sqlx::Error> {
    let sql = format!(
        "INSERT INTO hosted_agent_connection \
           (workspace_id, agent_member_id, auth_mode, pairing_expires_at, created_by, product) \
         VALUES ($1, $2, 'oauth', now() + ($3::bigint * interval '1 second'), $4, $5) \
         RETURNING {PROJECTION}, \
           (EXTRACT(EPOCH FROM pairing_expires_at) * 1000)::bigint AS authorization_expires_at_ms"
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(agent_member_id)
        .bind(HOSTED_OAUTH_PENDING_TTL_SECONDS)
        .bind(created_by)
        .bind(product)
        .fetch_one(&mut *conn)
        .await?;
    Ok(HostedOauthPendingIssuance {
        connection: decode(&row)?,
        authorization_expires_at_ms: row.try_get("authorization_expires_at_ms")?,
    })
}

/// The connection's mode, locked `FOR UPDATE` — the first lock of the hosted
/// canon, so a caller may go on to any ledger mutation of the same row.
pub async fn lock_hosted_connection_auth_mode_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT auth_mode FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await
}

/// ADR-0162 증보 11 OA1 — the deadline of the waiting OAuth connection.
///
/// Every `oauth` connection of this workspace still `pairing_pending` past its
/// deadline becomes `expired` here, with the same invalidation the static arm
/// uses (live hosted credentials revoked — there are none before consent — and
/// the dedicated agent paused). A missing deadline counts as passed: a waiting
/// OAuth row with no deadline was never made by [`create_hosted_oauth_connection_in_tx`]
/// and must not wait forever.
///
/// The rows are locked in id order before anything is written, and a row a
/// concurrent sweep already moved no longer matches when its lock is granted,
/// so each connection is returned — and audited by the caller — exactly once.
pub async fn expire_stale_oauth_pending_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Vec<ExpiredOauthConnection>, sqlx::Error> {
    let stale: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT id, agent_member_id FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND auth_mode = 'oauth' AND status = 'pairing_pending' \
            AND (pairing_expires_at IS NULL OR pairing_expires_at <= now()) \
          ORDER BY id FOR UPDATE",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut expired = Vec::with_capacity(stale.len());
    for (connection_id, agent_member_id) in stale {
        invalidate_hosted_lifecycle_in_tx(conn, workspace_id, connection_id, agent_member_id)
            .await?;
        expired.push(ExpiredOauthConnection {
            connection_id,
            agent_member_id,
        });
    }
    Ok(expired)
}

pub async fn get_hosted_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<Option<HostedConnection>, sqlx::Error> {
    let sql = format!(
        "SELECT {PROJECTION} FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2"
    );
    sqlx::query(&sql)
        .bind(workspace_id)
        .bind(connection_id)
        .fetch_optional(&mut *conn)
        .await?
        .as_ref()
        .map(decode)
        .transpose()
}

/// The newest connection of one agent (any status), locked `FOR UPDATE`.
/// #3392: the register endpoint decides reuse from it.
pub async fn latest_hosted_connection_for_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<HostedConnection>, sqlx::Error> {
    let sql = format!(
        "SELECT {PROJECTION} FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
          ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE"
    );
    sqlx::query(&sql)
        .bind(workspace_id)
        .bind(agent_member_id)
        .fetch_optional(&mut *conn)
        .await?
        .as_ref()
        .map(decode)
        .transpose()
}

/// Choose what an agent is, or with `None` take the choice back (ADR-0162 증보 28 PR1, #8092). `None`: it never had a
/// connection. Otherwise what it was before, as the roster has it.
///
/// The choice stands on the newest connection, ended or not. The others lose theirs: the roster shows the newest choice there
/// is, so one left on an older connection would come back when this one is taken back.
pub async fn choose_agent_product_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    product: Option<&str>,
) -> Result<Option<Option<String>>, sqlx::Error> {
    let connections: Vec<(Uuid, Option<String>)> = sqlx::query_as(
        "SELECT id, product FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
          ORDER BY created_at DESC, id DESC FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_all(&mut *conn)
    .await?;
    let Some((newest, _)) = connections.first() else {
        return Ok(None);
    };
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET product = CASE WHEN id = $3 THEN $4 END \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
            AND product IS DISTINCT FROM CASE WHEN id = $3 THEN $4 END",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(newest)
    .bind(product)
    .execute(&mut *conn)
    .await?;
    Ok(Some(connections.into_iter().find_map(|(_, chosen)| chosen)))
}

pub async fn list_hosted_connections_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Vec<HostedConnection>, sqlx::Error> {
    let sql = format!(
        "SELECT {PROJECTION} FROM hosted_agent_connection WHERE workspace_id = $1 \
         ORDER BY created_at DESC, id DESC LIMIT 100"
    );
    sqlx::query(&sql)
        .bind(workspace_id)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(decode)
        .collect()
}

pub async fn regenerate_pairing_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<HostedMutation<HostedPairingIssuance>, sqlx::Error> {
    let raw =
        mint_pairing(workspace_id).map_err(|error| sqlx::Error::Protocol(error.to_string()))?;
    let locked_status: Option<(String, Uuid, String)> = sqlx::query_as(
        "SELECT status::text, agent_member_id, auth_mode FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((status, agent_member_id, auth_mode)) = locked_status else {
        return Ok(HostedMutation::NotFound);
    };
    // ADR-0162 증보 11 OA1: an `oauth` connection has no pairing challenge and
    // its mode never changes. Refused here, before the revoke below, so no
    // caller can turn it into a static pairing (migration 074's shape CHECK
    // would also refuse the UPDATE, but only after the revoke had run).
    if auth_mode != "static_bearer" {
        return Ok(HostedMutation::WrongState);
    }
    if !matches!(status.as_str(), "pairing_pending" | "detected" | "expired") {
        return Ok(HostedMutation::WrongState);
    }
    // #3567 (ADR-0198 증보 1 D2): a converted (personal) or retired agent's lane is
    // closed for good. Answer WrongState here, before the revoke and the
    // transition, instead of letting migration 125's trigger abort the statement.
    let closed: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM agent \
                         WHERE workspace_id = $1 AND member_id = $2 \
                           AND (personal_agent OR subscription_retired_at IS NOT NULL))",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;
    if closed {
        return Ok(HostedMutation::WrongState);
    }
    // This must be a statement after the connection lock. A data-modifying CTE
    // would retain the snapshot from before a concurrent confirm finished and
    // could miss the token that confirm inserted while regeneration waited.
    sqlx::query(
        "UPDATE token SET revoked_at = COALESCE(revoked_at, now()) \
          WHERE workspace_id = $1 AND hosted_connection_id = $2 AND revoked_at IS NULL",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .execute(&mut *conn)
    .await?;
    let sql = format!(
        "UPDATE hosted_agent_connection SET status = 'pairing_pending', \
           pairing_challenge_hash = digest($3::text, 'sha256'), \
           pairing_expires_at = now() + ($4::bigint * interval '1 second'), \
           pairing_consumed_at = NULL, detected_at = NULL, detected_by = NULL, detected_client_name = NULL, \
           detected_client_version = NULL, detected_capabilities = '{{}}'::jsonb, \
           confirmed_by = NULL, confirmed_at = NULL, approved_channel_ids = '{{}}', \
           approved_dm_channel_ids = '{{}}', approved_scopes = '{{}}', active_token_id = NULL, proved_at = NULL, proved_by = NULL, updated_at = now() \
          WHERE workspace_id = $1 AND id = $2 \
          RETURNING {PROJECTION}"
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(connection_id)
        .bind(&raw)
        .bind(HOSTED_PAIRING_TTL_SECONDS)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(HostedMutation::NotFound);
    };
    Ok(HostedMutation::Applied(HostedPairingIssuance {
        connection: decode(&row)?,
        pairing_credential: raw,
        pairing_expires_at_ms: row.try_get("pairing_expires_at_ms")?,
    }))
}

pub async fn detect_pairing_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    raw: &str,
    _client_name: Option<&str>,
    _client_version: Option<&str>,
    capabilities: &Value,
) -> Result<HostedMutation<AgentBearerIdentity>, sqlx::Error> {
    // Raw clientInfo is never persisted. Even a plausible name/version is an
    // untrusted string channel and cannot be proven non-secret. Protocol era
    // and foundation method are already server-derived elsewhere; only the
    // finite boolean capability projection below is retained.
    let client_name: Option<String> = None;
    let client_version: Option<String> = None;
    let capabilities = sanitize_capabilities(capabilities);
    // The connection id travels with the member id because the invalidation
    // below is connection-scoped (#1374) — and this `FOR UPDATE` is the lock
    // that makes that scoping safe: the row the invalidation writes is already
    // this transaction's.
    let live: Option<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT id, agent_member_id FROM hosted_agent_connection \
          WHERE workspace_id=$1 AND status='pairing_pending' \
            AND pairing_challenge_hash=digest($2::text, 'sha256') FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(raw)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some((connection_id, agent_member_id)) = live {
        if !hosted_identity_is_live_in_tx(conn, workspace_id, agent_member_id).await? {
            invalidate_hosted_lifecycle_in_tx(conn, workspace_id, connection_id, agent_member_id)
                .await?;
            return Ok(HostedMutation::Expired);
        }
    }
    let row = sqlx::query(
        "WITH expired AS ( \
           UPDATE hosted_agent_connection SET status = 'expired', updated_at = now() \
            WHERE workspace_id = $1 AND status = 'pairing_pending' \
              AND pairing_expires_at <= now() \
              AND pairing_challenge_hash = digest($2::text, 'sha256') \
         ) UPDATE hosted_agent_connection SET status = 'detected', pairing_consumed_at = now(), \
           detected_at = now(), detected_by = agent_member_id, detected_client_name = $3, detected_client_version = $4, \
           detected_capabilities = $5, updated_at = now() \
         WHERE workspace_id = $1 AND status = 'pairing_pending' \
           AND pairing_expires_at > now() \
           AND pairing_challenge_hash = digest($2::text, 'sha256') \
         RETURNING id, agent_member_id",
    )
    .bind(workspace_id)
    .bind(raw)
    .bind(client_name)
    .bind(client_version)
    .bind(capabilities)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        let expired: Option<i32> = sqlx::query_scalar(
            "SELECT 1 FROM hosted_agent_connection WHERE workspace_id = $1 AND status = 'expired' \
               AND pairing_challenge_hash = digest($2::text, 'sha256') LIMIT 1",
        )
        .bind(workspace_id)
        .bind(raw)
        .fetch_optional(&mut *conn)
        .await?;
        if expired.is_some() {
            return Ok(HostedMutation::Expired);
        }
        return Ok(HostedMutation::NotFound);
    };
    Ok(HostedMutation::Applied(AgentBearerIdentity {
        token_id: row.try_get("id")?,
        member_id: row.try_get("agent_member_id")?,
        workspace_id,
        scopes: vec!["agent:port:connect".to_string()],
        hosted_connection_id: Some(row.try_get("id")?),
        audience: Some(HOSTED_AGENT_PORT_AUDIENCE.to_string()),
    }))
}

/// Resolve and lock a valid one-time pairing credential without consuming it.
/// The Agent Port uses this stable identity for admission before calling
/// [`detect_pairing_in_tx`], so a 429 never advances the lifecycle.
pub async fn resolve_pairing_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    raw: &str,
) -> Result<HostedMutation<AgentBearerIdentity>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, agent_member_id, pairing_expires_at <= now() AS expired \
           FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND status = 'pairing_pending' \
            AND pairing_challenge_hash = digest($2::text, 'sha256') \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(raw)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(HostedMutation::NotFound);
    };
    let connection_id: Uuid = row.try_get("id")?;
    let agent_member_id: Uuid = row.try_get("agent_member_id")?;
    if row.try_get::<bool, _>("expired")?
        || !hosted_identity_is_live_in_tx(conn, workspace_id, agent_member_id).await?
    {
        invalidate_hosted_lifecycle_in_tx(conn, workspace_id, connection_id, agent_member_id)
            .await?;
        return Ok(HostedMutation::Expired);
    }
    Ok(HostedMutation::Applied(AgentBearerIdentity {
        token_id: row.try_get("id")?,
        member_id: agent_member_id,
        workspace_id,
        scopes: vec!["agent:port:connect".to_string()],
        hosted_connection_id: Some(row.try_get("id")?),
        audience: Some(HOSTED_AGENT_PORT_AUDIENCE.to_string()),
    }))
}

fn insert_capability_bool(
    source: &Value,
    target: &mut Map<String, Value>,
    parent: &str,
    child: &str,
) {
    let Some(value) = source
        .get(parent)
        .and_then(Value::as_object)
        .and_then(|object| object.get(child))
        .and_then(Value::as_bool)
    else {
        return;
    };
    let nested = target
        .entry(parent.to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if let Some(nested) = nested.as_object_mut() {
        nested.insert(child.to_string(), Value::Bool(value));
    }
}

fn sanitize_capabilities(value: &Value) -> Value {
    // This is deliberately a closed vocabulary. Even harmless-looking unknown
    // keys are not persisted because arbitrary provider-controlled names can
    // themselves be credential material.
    let mut projected = Map::new();
    if let Some(value) = value.get("sampling").and_then(Value::as_bool) {
        projected.insert("sampling".to_string(), Value::Bool(value));
    }
    for (parent, child) in [
        ("tools", "listChanged"),
        ("resources", "subscribe"),
        ("resources", "listChanged"),
        ("prompts", "listChanged"),
        ("roots", "listChanged"),
    ] {
        insert_capability_bool(value, &mut projected, parent, child);
    }
    Value::Object(projected)
}

pub(crate) async fn hosted_identity_is_live_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let live: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM member m \
           JOIN workspace_membership wm ON wm.workspace_id=m.workspace_id AND wm.member_id=m.id \
           JOIN agent a ON a.workspace_id=m.workspace_id AND a.member_id=m.id \
          WHERE m.workspace_id=$1 AND m.id=$2 AND m.kind='agent' \
            AND m.status='active' AND m.deleted_at IS NULL \
            AND NOT EXISTS ( \
              SELECT 1 FROM team_agent_lifecycle tal \
               WHERE tal.workspace_id=m.workspace_id \
                 AND tal.agent_member_id=m.id \
                 AND tal.archived_at IS NOT NULL \
            ) \
          FOR UPDATE OF m, wm, a",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(live.is_some())
}

/// Retire ONE hosted connection: its credentials, its row, and the dedicated
/// sentinel's pause.
///
/// ## Why this is connection-scoped rather than member-scoped (#1374)
///
/// Until this repair the first two statements were keyed by `actor_member_id`
/// and swept **every** hosted connection and credential the agent owned. That
/// is the wrong half of an AB-BA pair. The canonical hosted lock order is
/// `connection → token → member → membership → profile` — the order
/// [`resolve_hosted_tool_identity_in_tx`] takes, the order every inbox
/// statement takes (`momo_messaging::hosted_inbox`, `FOR SHARE OF
/// hc,t,m,wm,ap,cm`), and the order [`crate::hosted_disconnect`] takes. A
/// member-scoped sweep runs the other way: [`prove_hosted_binding_in_tx`]
/// reaches it holding `member`/`workspace_membership` `FOR UPDATE` and then
/// asks for a *sibling* connection's token, while a concurrent inbox append
/// holds that token `FOR SHARE` and waits for the same member row. 40P01.
///
/// The two available repairs were "scope the writes to the current connection"
/// and "make prove take token before member". The second is not actually
/// available: prove already probes token before member, and the inversion is
/// created by this function reaching *back* for rows outside the connection the
/// caller locked — reordering prove cannot fix a write set that widens after
/// every probe. Taking every sibling token `FOR UPDATE` up front would fix the
/// order at the price of serializing unrelated connections and blocking their
/// inbox appends, which is a throughput regression bought with a lock the
/// transaction does not need.
///
/// Scoping is therefore the repair, and it makes the safety argument local:
/// **every caller already holds this connection's row `FOR UPDATE`** —
/// [`detect_pairing_in_tx`], [`resolve_pairing_in_tx`],
/// `expire_stale_detected_in_tx`, [`confirm_hosted_connection_in_tx`] and
/// [`prove_hosted_binding_in_tx`] all take it before they get here — so after
/// this change the function's whole write set is rows the caller owns plus the
/// agent's single profile row. Nothing here reaches a row a concurrent reader
/// could be holding, in any order, so no interleaving with the inbox/tool paths
/// can close a cycle. It is also the shape [`regenerate_pairing_in_tx`] and
/// `hosted_disconnect::revoke_and_pause_in_tx` already have — this was the last
/// member-scoped write in the hosted lifecycle.
///
/// Nothing is lost by narrowing. The 069 partial unique index
/// (`hosted_agent_connection_workspace_agent_live_uniq`) permits an agent at
/// most one connection outside `expired`/`disconnected`, so "the agent's other
/// live connection" is not a state that exists; and every path that retires a
/// connection — this one, `regenerate_pairing_in_tx`, the disconnect and the
/// reconcile — revokes that connection's credentials on the way out, so a
/// terminal connection never keeps a live one for a later sweep to find. A
/// credential that somehow survived on a retired connection is inert anyway:
/// [`prove_hosted_binding_in_tx`] admits a bearer only while it still IS its
/// connection's `active_token_id` and that connection is `detected`/`active`.
///
/// Public for one more caller (#6760, ADR-0162 증보 13 PX1): a member's own external connection
/// still `pairing_pending` when its owner stops standing is retired here, under the same
/// precondition — the caller locks the connection row `FOR UPDATE` first.
pub async fn invalidate_hosted_lifecycle_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    agent_member_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE token SET revoked_at=COALESCE(revoked_at, now()) \
          WHERE workspace_id=$1 AND hosted_connection_id=$2 \
            AND credential_class IN ('hosted_active','hosted_oauth_access','hosted_oauth_refresh') \
            AND revoked_at IS NULL",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE hosted_agent_connection SET status='expired', active_token_id=NULL, updated_at=now() \
          WHERE workspace_id=$1 AND id=$2 AND agent_member_id=$3 \
            AND status IN ('pairing_pending','detected')",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(agent_member_id)
    .execute(&mut *conn)
    .await?;
    // The dedicated sentinel has exactly one profile row, so this one is
    // member-keyed by nature rather than by scope. It is last, after the member
    // and membership rows the caller may hold — the canonical order's tail — so
    // a reader that holds the profile already holds everything above it and
    // cannot be waiting on this transaction.
    sqlx::query(
        "UPDATE agent_profile SET paused=true, version=version + CASE WHEN paused THEN 0 ELSE 1 END, \
           updated_at=now() WHERE workspace_id=$1 AND agent_member_id=$2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The static arm's deadline on a `detected` row. An `oauth` row is never its
/// to expire (ADR-0162 증보 11 OA1): the OAuth arm's `detected` is a human's
/// consent waiting on a ten-minute code, and a static confirm must leave it as
/// it found it. Nor is an invite's (ADR-0162 증보 18): the invite ends together with its connection,
/// and only the invite's own paths can do both.
async fn expire_stale_detected_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let agent_member_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT agent_member_id FROM hosted_agent_connection \
          WHERE workspace_id=$1 AND id=$2 AND status='detected' \
            AND auth_mode='static_bearer' AND entry_path='pairing' \
            AND pairing_expires_at <= now() FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(agent_member_id) = agent_member_id {
        invalidate_hosted_lifecycle_in_tx(conn, workspace_id, connection_id, agent_member_id)
            .await?;
        return Ok(true);
    }
    Ok(false)
}

pub async fn confirm_hosted_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    actor_member_id: Uuid,
    approval: &HostedConnectionApproval,
) -> Result<HostedMutation<HostedActivationIssuance>, sqlx::Error> {
    if expire_stale_detected_in_tx(conn, workspace_id, connection_id).await? {
        return Ok(HostedMutation::Expired);
    }
    let detected_member: Option<Uuid> = sqlx::query_scalar(
        "SELECT agent_member_id FROM hosted_agent_connection \
          WHERE workspace_id=$1 AND id=$2 AND status='detected' FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(agent_member_id) = detected_member {
        if !hosted_identity_is_live_in_tx(conn, workspace_id, agent_member_id).await? {
            invalidate_hosted_lifecycle_in_tx(conn, workspace_id, connection_id, agent_member_id)
                .await?;
            return Ok(HostedMutation::Expired);
        }
    }
    let raw = mint_agent_bearer(workspace_id)
        .map_err(|error| sqlx::Error::Protocol(error.to_string()))?;
    let sql = format!(
        "WITH locked AS ( \
           SELECT id, agent_member_id FROM hosted_agent_connection \
            WHERE workspace_id = $1 AND id = $2 AND status = 'detected' \
              AND confirmed_at IS NULL AND agent_member_id = $4 \
              AND auth_mode = $5 AND audience = $6 FOR UPDATE \
         ), valid_channels AS ( \
           SELECT count(*)::bigint AS count FROM unnest($7::uuid[]) channel_id \
            WHERE EXISTS (SELECT 1 FROM channel c WHERE c.workspace_id = $1 AND c.id = channel_id \
                            AND c.archived_at IS NULL AND c.kind <> 'dm' AND {open}) \
         ), memberships AS ( \
           INSERT INTO membership (workspace_id, channel_id, member_id, role) \
           SELECT $1, channel_id, agent_member_id, 'member' FROM locked \
             CROSS JOIN unnest($7::uuid[]) channel_id \
            WHERE (SELECT count FROM valid_channels) = cardinality($7::uuid[]) \
           ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL \
             WHERE membership.workspace_id = EXCLUDED.workspace_id \
           RETURNING id \
         ), inserted AS ( \
           INSERT INTO token (workspace_id, actor_member_id, kind, token_hash, scopes, label, \
                              credential_class, hosted_connection_id, audience, created_by) \
           SELECT $1, agent_member_id, 'agent_bearer', digest($9::text, 'sha256'), $8, \
                  'hosted agent port', 'hosted_active', id, $6, $3 FROM locked \
            WHERE (SELECT count FROM valid_channels) = cardinality($7::uuid[]) \
              AND (SELECT count(*) FROM memberships) >= 0 \
           RETURNING id \
         ), updated AS ( \
           UPDATE hosted_agent_connection SET confirmed_by = $3, confirmed_at = now(), \
             approved_channel_ids = $7, approved_scopes = $8, \
             approved_dm_channel_ids = CASE WHEN EXISTS ( \
               SELECT 1 FROM agent a WHERE a.workspace_id = $1 AND a.member_id = $4 \
                  AND a.owner_human_id = $3) \
               THEN approved_dm_channel_ids ELSE '{{}}'::uuid[] END, \
             active_token_id = (SELECT id FROM inserted), updated_at = now() \
            WHERE id IN (SELECT id FROM locked) AND EXISTS (SELECT 1 FROM inserted) \
           RETURNING * \
         ) \
         SELECT {PROJECTION}, (SELECT id FROM inserted) AS credential_id FROM updated",
        open = crate::channel_open::channel_open_to_member_sql("c", "$4"),
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(connection_id)
        .bind(actor_member_id)
        .bind(approval.agent_member_id)
        .bind(&approval.auth_mode)
        .bind(&approval.audience)
        .bind(&approval.channel_ids)
        .bind(&approval.scopes)
        .bind(&raw)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        let state: Option<(String, Uuid, String, String, bool)> = sqlx::query_as(
            "SELECT status::text, agent_member_id, auth_mode, audience, confirmed_at IS NULL \
               FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(connection_id)
        .fetch_optional(&mut *conn)
        .await?;
        return Ok(match state {
            None => HostedMutation::NotFound,
            Some((status, member, auth_mode, audience, unconfirmed))
                if status == "detected"
                    && unconfirmed
                    && member == approval.agent_member_id
                    && auth_mode == approval.auth_mode
                    && audience == approval.audience =>
            {
                HostedMutation::InvalidApproval
            }
            Some(_) => HostedMutation::WrongState,
        });
    };
    Ok(HostedMutation::Applied(HostedActivationIssuance {
        credential_id: row.try_get("credential_id")?,
        connection: decode(&row)?,
        credential: raw,
    }))
}

/// First admitted active call proves possession and unpauses atomically.
///
/// A `detected` connection an **invite** made is refused here with nothing written: its first
/// connection also needs the invite's conditions judged again and its channel seated, which only
/// [`prove_invited_binding_in_tx`]'s caller does (ADR-0162 증보 18 IV5).
pub async fn prove_hosted_binding_in_tx(
    conn: &mut PgConnection,
    identity: &AgentBearerIdentity,
    foundation_request: bool,
) -> Result<HostedProof, sqlx::Error> {
    prove_binding_in_tx(conn, identity, foundation_request, false).await
}

/// The same proof for the first connection of an invited agent. The caller holds the connection, the
/// channel's `channel_seq`, the invite, the credential and the member locked, has judged every
/// condition of the invite under those locks, and seats the agent in the same transaction.
pub async fn prove_invited_binding_in_tx(
    conn: &mut PgConnection,
    identity: &AgentBearerIdentity,
) -> Result<HostedProof, sqlx::Error> {
    prove_binding_in_tx(conn, identity, true, true).await
}

async fn prove_binding_in_tx(
    conn: &mut PgConnection,
    identity: &AgentBearerIdentity,
    foundation_request: bool,
    invite_judged: bool,
) -> Result<HostedProof, sqlx::Error> {
    let Some(connection_id) = identity.hosted_connection_id else {
        return Ok(HostedProof::Allowed);
    };
    if identity.audience.as_deref() != Some(HOSTED_AGENT_PORT_AUDIENCE) {
        return Ok(HostedProof::Rejected);
    }
    if expire_stale_detected_in_tx(conn, identity.workspace_id, connection_id).await? {
        return Ok(HostedProof::Rejected);
    }
    // Lock order below is the hosted canon: `connection → token → member →
    // workspace_membership → agent_profile → membership`. Everything that
    // touches a hosted connection takes that prefix and nothing takes it
    // backwards:
    //
    // * `regenerate_pairing_in_tx` — connection, then that connection's tokens,
    //   which is why proof and regeneration cannot form a connection↔token
    //   cycle;
    // * `resolve_hosted_tool_identity_in_tx` (the Agent Port tool authority)
    //   and every inbox statement — `momo_messaging::hosted_inbox`'s appends
    //   (:217, :494), the fan-out recipient scan (:330) and the cursor read
    //   (:645) — take the whole prefix in ONE statement as `FOR SHARE OF
    //   hc,t,m,wm,ap,cm`, so an inbox transaction that holds this agent's token
    //   necessarily already holds its connection, and it waits for the
    //   `FOR UPDATE` below instead of racing it;
    // * `hosted_disconnect`'s revoke/pause and reconcile take token → member →
    //   membership → profile under the connection lock they already hold.
    //
    // The tail of this function must obey the same order, which is what
    // `invalidate_hosted_lifecycle_in_tx` being connection-scoped buys (#1374):
    // a member-scoped revocation would reach a sibling connection's token
    // *after* the member/membership locks below, and an inbox append holding
    // that token `FOR SHARE` while waiting for the same member row closes the
    // AB-BA.
    let status: Option<String> = sqlx::query_scalar(
        "SELECT status::text FROM hosted_agent_connection WHERE workspace_id=$1 AND id=$2 \
          AND agent_member_id=$3 AND active_token_id=$4 AND confirmed_at IS NOT NULL \
          AND (($5 AND status IN ('detected','active')) OR (NOT $5 AND status='active')) \
          AND (status='active' OR entry_path='pairing' OR $6) FOR UPDATE",
    )
    .bind(identity.workspace_id)
    .bind(connection_id)
    .bind(identity.member_id)
    .bind(identity.token_id)
    .bind(foundation_request)
    .bind(invite_judged)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(status) = status else {
        return Ok(HostedProof::Rejected);
    };
    // #6760 (ADR-0162 증보 13 PX1): a member's own external connection stops answering the
    // moment its owner is no longer an active non-guest person here (left · suspended · guest).
    // The same answer as a dead credential, and nothing is written: the connection itself is
    // not torn down here (the same-transaction stop at the owner's departure is a later step).
    if !personal_external_owner_stands_in_tx(conn, identity.workspace_id, identity.member_id)
        .await?
    {
        return Ok(HostedProof::Rejected);
    }
    let token_live: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM token WHERE workspace_id=$1 AND id=$2 AND actor_member_id=$3 \
          AND kind='agent_bearer' \
          AND credential_class IN ('hosted_active','hosted_oauth_access') \
          AND hosted_connection_id=$4 AND audience=$5 AND 'agent:port:connect'=ANY(scopes) \
          AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE",
    )
    .bind(identity.workspace_id)
    .bind(identity.token_id)
    .bind(identity.member_id)
    .bind(connection_id)
    .bind(HOSTED_AGENT_PORT_AUDIENCE)
    .fetch_optional(&mut *conn)
    .await?;
    let member_live: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM member WHERE workspace_id=$1 AND id=$2 AND kind='agent' \
          AND status='active' AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(identity.workspace_id)
    .bind(identity.member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let membership_live: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM workspace_membership WHERE workspace_id=$1 AND member_id=$2 FOR UPDATE",
    )
    .bind(identity.workspace_id)
    .bind(identity.member_id)
    .fetch_optional(&mut *conn)
    .await?;
    if token_live.is_none() || member_live.is_none() || membership_live.is_none() {
        // HAP-E6. An `active` connection whose OWN `active_token_id` has stopped
        // being live — an expiry, an operator emergency revoke, a suspended
        // member, a lost membership — is a split state, not merely a refused
        // call: the connection still claims capability nobody can exercise, and
        // the dedicated agent is still unpaused. The caller reconciles it into
        // `cleanup_pending`, fail-closed, in this same transaction.
        //
        // The trigger is deliberately narrow. Everything above already proved
        // the presented credential IS `active_token_id`, so a holder of a
        // *superseded* credential cannot reach this branch and cannot use a dead
        // token to force a live connection down.
        //
        // `detected` keeps HAP-E3's `expired` invalidation: nothing was ever
        // confirmed into service there, so there is no cleanup to confirm.
        if status == "active" {
            return Ok(HostedProof::Fallen);
        }
        // #1374: connection-scoped. This branch is the one that reaches the
        // invalidation holding `member`/`workspace_membership` locks, so it is
        // the branch a member-scoped revocation would have inverted.
        invalidate_hosted_lifecycle_in_tx(
            conn,
            identity.workspace_id,
            connection_id,
            identity.member_id,
        )
        .await?;
        return Ok(HostedProof::Rejected);
    }
    let activated: bool = sqlx::query_scalar(
        "WITH touched AS ( \
           UPDATE token SET last_used_at = now() \
            WHERE workspace_id = $2 AND id = $4 \
            RETURNING id \
         ), unpaused AS ( \
           UPDATE agent_profile SET paused = false, version = version + 1, updated_at = now() \
            WHERE $5 AND $6 = 'detected' AND workspace_id = $2 AND agent_member_id = $3 \
              AND EXISTS (SELECT 1 FROM touched) \
            RETURNING agent_member_id \
         ), activated AS ( \
           UPDATE hosted_agent_connection SET status = 'active', proved_at = now(), \
             proved_by = agent_member_id, updated_at = now() \
            WHERE workspace_id = $2 AND id = $1 AND status = 'detected' \
              AND agent_member_id IN (SELECT agent_member_id FROM unpaused) \
            RETURNING id \
         ) \
         SELECT EXISTS (SELECT 1 FROM activated)",
    )
    .bind(connection_id)
    .bind(identity.workspace_id)
    .bind(identity.member_id)
    .bind(identity.token_id)
    .bind(foundation_request)
    .bind(&status)
    .fetch_one(&mut *conn)
    .await?;
    if activated {
        Ok(HostedProof::Activated)
    } else if status == "detected" {
        // The detected→active transaction requires exactly one profile UPDATE.
        // Returning an error makes the tenant transaction roll back the token
        // touch as well as every lifecycle write when the row is absent.
        Err(sqlx::Error::RowNotFound)
    } else {
        Ok(HostedProof::Allowed)
    }
}

/// #6760 (ADR-0162 증보 13 PX1): `false` only for a member's own external connection whose owner
/// is no longer an active non-guest person of the workspace. Every other agent: `true`.
async fn personal_external_owner_stands_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT NOT EXISTS ( \
           SELECT 1 FROM agent pa \
            WHERE pa.workspace_id = $1 AND pa.member_id = $2 \
              AND pa.personal_external_owner_id IS NOT NULL \
              AND NOT EXISTS ( \
                SELECT 1 FROM member po \
                  JOIN workspace_membership pwm \
                    ON pwm.workspace_id = po.workspace_id AND pwm.member_id = po.id \
                 WHERE po.workspace_id = pa.workspace_id AND po.id = pa.personal_external_owner_id \
                   AND po.kind = 'human' AND po.status = 'active' AND po.deleted_at IS NULL \
                   AND pwm.role <> 'guest'))",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await
}

/// The live capability projection one authenticated Agent Port request has —
/// the connection it is bound to, plus both halves of the scope intersection
/// (ADR-0162 / HAP-E5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostedToolIdentity {
    pub connection_id: Uuid,
    pub agent_member_id: Uuid,
    pub token_id: Uuid,
    /// What the credential still carries.
    pub token_scopes: Vec<String>,
    /// What a human actually confirmed on this connection.
    pub approved_scopes: Vec<String>,
    pub approved_channel_ids: Vec<Uuid>,
    /// ADR-0162 증보 11 OA4 (P-A): the connection was made for OAuth (`auth_mode='oauth'`).
    /// Its `tools/list` carries the read-only hint; a static connection's does not. A listing
    /// fact only — no authorization reads it.
    pub oauth: bool,
}

/// Resolve the connection behind an already-authenticated Agent Port bearer, or
/// `None` when there is no live one.
///
/// `None` is the fail-closed answer for **every** way this can go wrong, and it
/// is what makes an inactive hosted agent see an empty tool catalog rather than
/// a partially-open one: a revoked/expired token, a token that is no longer the
/// connection's `active_token_id`, a token minted for another audience, a token
/// whose actor is not the connection's agent, a suspended member, a lost
/// workspace membership, or a paused profile all take this exit.
///
/// The three axes worth naming, because 070's SQL asserted them and nothing
/// exercised them: `audience` (a generic bearer cannot address the Agent Port),
/// `actor_member_id` (a token minted for another member cannot borrow this
/// connection), and `hosted_connection_id`/`active_token_id` (a token belonging
/// to a previous connection era cannot be replayed against the current one).
///
/// Lock order is HAP-E4's: connection → token → member → membership → profile.
/// Any other order here would reopen the AB-BA pair #1374 closed.
///
/// #6760 (ADR-0162 증보 13 PX1): a member's own external connection
/// (`agent.personal_external_owner_id`) also takes this exit while its owner is not an active
/// non-guest person of the workspace — left, suspended or made a guest. The owner rows are read,
/// not locked: they are not part of the hosted lock prefix.
pub async fn resolve_hosted_tool_identity_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    token_id: Uuid,
) -> Result<Option<HostedToolIdentity>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT hc.id AS connection_id, hc.agent_member_id, t.id AS token_id,                 t.scopes AS token_scopes, hc.approved_scopes, hosted_connection_channel_ids(hc.workspace_id, hc.id) AS approved_channel_ids,                 hc.auth_mode='oauth' AS oauth            FROM hosted_agent_connection hc            JOIN token t ON t.workspace_id=hc.workspace_id AND t.id=hc.active_token_id            JOIN member m ON m.workspace_id=hc.workspace_id AND m.id=hc.agent_member_id            JOIN workspace_membership wm              ON wm.workspace_id=hc.workspace_id AND wm.member_id=hc.agent_member_id            JOIN agent_profile ap              ON ap.workspace_id=hc.workspace_id AND ap.agent_member_id=hc.agent_member_id           WHERE hc.workspace_id=$1 AND hc.agent_member_id=$2 AND t.id=$3             AND hc.status='active' AND hc.proved_at IS NOT NULL             AND t.kind='agent_bearer'             AND t.credential_class IN ('hosted_active','hosted_oauth_access')             AND t.revoked_at IS NULL             AND (t.expires_at IS NULL OR t.expires_at > now())             AND t.hosted_connection_id=hc.id AND t.actor_member_id=hc.agent_member_id             AND t.audience=$4             AND 'agent:port:connect'=ANY(t.scopes)             AND 'agent:port:connect'=ANY(hc.approved_scopes)             AND m.kind='agent' AND m.status='active' AND m.deleted_at IS NULL             AND ap.paused=false             AND NOT EXISTS (SELECT 1 FROM team_agent_lifecycle tal WHERE tal.workspace_id=hc.workspace_id AND tal.agent_member_id=hc.agent_member_id AND tal.archived_at IS NOT NULL)             AND NOT EXISTS (SELECT 1 FROM agent pa                              WHERE pa.workspace_id=hc.workspace_id AND pa.member_id=hc.agent_member_id                                AND pa.personal_external_owner_id IS NOT NULL                                AND NOT EXISTS (SELECT 1 FROM member po                                                  JOIN workspace_membership pwm                                                    ON pwm.workspace_id=po.workspace_id AND pwm.member_id=po.id                                                 WHERE po.workspace_id=pa.workspace_id                                                   AND po.id=pa.personal_external_owner_id                                                   AND po.kind='human' AND po.status='active'                                                   AND po.deleted_at IS NULL AND pwm.role<>'guest'))           FOR SHARE OF hc,t,m,wm,ap",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(token_id)
    .bind(HOSTED_AGENT_PORT_AUDIENCE)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    Ok(Some(HostedToolIdentity {
        connection_id: row.try_get("connection_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        token_id: row.try_get("token_id")?,
        token_scopes: row.try_get("token_scopes")?,
        approved_scopes: row.try_get("approved_scopes")?,
        approved_channel_ids: row.try_get("approved_channel_ids")?,
        oauth: row.try_get("oauth")?,
    }))
}

/// The agent's attached hosted connection id, if it has one
/// ([`momo_wire::hosted_attached_sql`]).
///
/// A narrower answer than [`resolve_hosted_tool_identity_in_tx`] for producers
/// that are acting on the agent's behalf rather than as it: there is no bearer
/// in hand here, so the token half of the check is the connection's own
/// `active_token_id` rather than a presented credential.
/// This is a freshness check for live producers, not a managed/hosted classifier;
/// human action decisions use [`hosted_action_connection_in_tx`] instead.
pub async fn active_hosted_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar(concat!(
        "SELECT hc.id FROM hosted_agent_connection hc \
           JOIN token t ON t.workspace_id=hc.workspace_id AND t.id=hc.active_token_id \
          WHERE hc.workspace_id=$1 AND hc.agent_member_id=$2 \
            AND ",
        momo_wire::hosted_attached_sql!(),
        " \
            AND NOT EXISTS (SELECT 1 FROM team_agent_lifecycle tal \
                             WHERE tal.workspace_id=hc.workspace_id \
                               AND tal.agent_member_id=hc.agent_member_id \
                               AND tal.archived_at IS NOT NULL) \
          ORDER BY hc.id LIMIT 1",
    ))
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await
}

/// [`active_hosted_connection_in_tx`] of each of `agents` that has one, by agent, in one statement.
pub async fn active_hosted_connections_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agents: &[Uuid],
) -> Result<std::collections::HashMap<Uuid, Uuid>, sqlx::Error> {
    if agents.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    let rows: Vec<(Uuid, Uuid)> = sqlx::query_as(concat!(
        "SELECT DISTINCT ON (hc.agent_member_id) hc.agent_member_id, hc.id \
           FROM hosted_agent_connection hc \
           JOIN token t ON t.workspace_id=hc.workspace_id AND t.id=hc.active_token_id \
          WHERE hc.workspace_id=$1 AND hc.agent_member_id=ANY($2) \
            AND ",
        momo_wire::hosted_attached_sql!(),
        " \
            AND NOT EXISTS (SELECT 1 FROM team_agent_lifecycle tal \
                             WHERE tal.workspace_id=hc.workspace_id \
                               AND tal.agent_member_id=hc.agent_member_id \
                               AND tal.archived_at IS NOT NULL) \
          ORDER BY hc.agent_member_id, hc.id",
    ))
    .bind(workspace_id)
    .bind(agents)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// Is `connection_id` still `agent_member_id`'s own connection — `active`, proved, and its current
/// credential **not revoked**? The one question a long-waiting card must ask of the connection it
/// was raised through (ADR-0186 증보 v5 U-d 「재증명」).
///
/// It is [`active_hosted_connection_in_tx`] with the one clause a long-waiting card may not meet
/// taken out: the credential's **end** — of the access token and of what would renew it alike. An
/// OAuth connection's `active_token_id` is a 30-minute access token that is renewed when the agent
/// next calls, so by the time a person taps a card that waited for them it has long lapsed — and a
/// lapsed credential is routine, not a reason to refuse the person's yes. A **revoked** one is deliberate (an operator's emergency revoke, a refresh-token
/// reuse, a disconnect) and still ends the card; so does a connection that is no longer `active`,
/// not proved, another agent's, or a different id (a connection torn down and made again is another
/// connection). Nothing here reads the bearer: the caller holds none (a person is deciding).
pub async fn hosted_connection_stands_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, sqlx::Error> {
    Ok(
        standing_connections_in_tx(conn, workspace_id, &[connection_id])
            .await?
            .contains(&(connection_id, agent_member_id)),
    )
}

/// (Connection, agent) pairs that still stand at decision time. Credential expiry is separate.
pub async fn standing_connections_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    ids: &[Uuid],
) -> Result<std::collections::HashSet<(Uuid, Uuid)>, sqlx::Error> {
    Ok(sqlx::query_as(
        "SELECT hc.id, hc.agent_member_id FROM hosted_agent_connection hc \
             JOIN token t ON t.workspace_id=hc.workspace_id AND t.id=hc.active_token_id \
            WHERE hc.workspace_id=$1 AND hc.id=ANY($2) \
              AND hc.status='active' AND hc.proved_at IS NOT NULL \
              AND t.kind='agent_bearer' \
              AND t.credential_class IN ('hosted_active','hosted_oauth_access') \
              AND t.revoked_at IS NULL \
              AND t.hosted_connection_id=hc.id AND t.actor_member_id=hc.agent_member_id \
              AND t.audience=$3",
    )
    .bind(workspace_id)
    .bind(ids)
    .bind(HOSTED_AGENT_PORT_AUDIENCE)
    .fetch_all(conn)
    .await?
    .into_iter()
    .collect())
}

/// A human's pending action must distinguish a non-hosted proposer from a hosted
/// connection that has ended. Credential expiry alone does not end a connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostedActionConnection {
    Managed,
    Standing(Uuid),
    Unavailable,
}

/// Find and lock the proposer's own connection before any action writes (ADR-0186
/// D2/V3). Check its standing, including revoke, without requiring a fresh access
/// token. A missing connection for a hosted sentinel is unavailable, never managed.
/// The connection is locked first, following the hosted lock order; a disconnect
/// that wins this lock is observed before the action can create any rows.
pub async fn hosted_action_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<HostedActionConnection, sqlx::Error> {
    // ADR-0198 D7 conversion preserves terminal hosted history on the same
    // member, but its current runtime is the owner's member-host agent.
    let member_host: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM agent WHERE workspace_id=$1 AND member_id=$2 \
          AND config->>'execution_mode'='member_host' \
          AND invocation_scope='owner_only' AND personal_agent)",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;
    if member_host {
        return Ok(HostedActionConnection::Managed);
    }
    let connection: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM hosted_agent_connection \
          WHERE workspace_id=$1 AND agent_member_id=$2 \
          ORDER BY (status='active') DESC, created_at DESC, id DESC LIMIT 1 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(connection_id) = connection {
        return Ok(
            if hosted_connection_stands_in_tx(conn, workspace_id, agent_member_id, connection_id)
                .await?
            {
                HostedActionConnection::Standing(connection_id)
            } else {
                HostedActionConnection::Unavailable
            },
        );
    }
    let hosted: Option<bool> = sqlx::query_scalar(
        "SELECT COALESCE(config->>'execution_mode', '') = 'hosted_dial_in' \
           FROM agent WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match hosted {
        Some(false) => HostedActionConnection::Managed,
        Some(true) | None => HostedActionConnection::Unavailable,
    })
}

/// One hosted connection may name at most this many approved channels
/// (ADR-0186 증보 V5). `confirm`/`consent` never had a ceiling; the grant paths
/// that widen a connection *after* the human's confirm do, so a connection's
/// reach cannot be grown without bound one approval at a time.
pub const MAX_HOSTED_APPROVED_CHANNELS: usize = 50;

/// Lock the agent's live hosted connection `FOR UPDATE` and say how many
/// channels it already covers. `None` also includes an expired or revoked hosted
/// credential: it must never mean "managed" in a human decision. Use
/// [`hosted_action_connection_in_tx`] for those decisions.
///
/// **Lock order.** A connection is the *first* lock of the hosted canon
/// (`connection → token → member → workspace_membership → agent_profile →
/// membership`, see `prove_hosted_binding_in_tx`), so a caller that is also going
/// to write `membership` rows takes this lock *before* them, never after.
pub async fn lock_active_hosted_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<(Uuid, usize)>, sqlx::Error> {
    let Some(connection_id) =
        active_hosted_connection_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(None);
    };
    Ok(
        lock_hosted_connection_in_tx(conn, workspace_id, agent_member_id, connection_id)
            .await?
            .map(|count| (connection_id, count)),
    )
}

/// [`lock_active_hosted_connection_in_tx`] for a connection the caller has **already named and
/// proved** (by [`hosted_connection_stands_in_tx`]): lock that very row `FOR UPDATE` and say how
/// many channels it covers, or `None` if it is not the agent's `active`, proved connection. The
/// lock order is the same (the connection is the first lock of the hosted canon).
///
/// For the decision of a card that waited for its owner: the connection it was raised through is
/// the one to write coverage onto, whether or not the agent's credential has lapsed meanwhile.
pub async fn lock_hosted_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    connection_id: Uuid,
) -> Result<Option<usize>, sqlx::Error> {
    let count: Option<i32> = sqlx::query_scalar(
        "SELECT cardinality(approved_channel_ids) FROM hosted_agent_connection \
          WHERE workspace_id=$1 AND id=$2 AND agent_member_id=$3 \
            AND status='active' AND proved_at IS NOT NULL FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(count.map(|count| usize::try_from(count).unwrap_or(usize::MAX)))
}

fn grant_hosted_channels_qualifying_sql() -> String {
    format!(
        "SELECT c.id, \
                (c.archived_at IS NULL AND c.kind IN ('public', 'private')) AS channel_live, \
                {} AS open_to_people \
           FROM channel c \
          WHERE c.workspace_id = $1 AND c.id = ANY($2) \
          ORDER BY c.id \
          FOR SHARE OF c",
        crate::channel_open::channel_open_to_people_sql("c"),
    )
}

fn grant_hosted_channels_target_membership_sql() -> &'static str {
    "SELECT (m.left_at IS NULL) \
       FROM membership m \
      WHERE m.workspace_id = $1 \
        AND m.channel_id = ANY($2) \
        AND m.member_id = $3 \
      ORDER BY m.channel_id \
      FOR NO KEY UPDATE OF m"
}

/// Widen a **live** hosted connection's approved channels by `channel_ids` and
/// seat its agent in each (ADR-0186 증보 V5: `hosted.channels.grant`).
///
/// One function, one transaction, in the canonical lock order: target `channel`
/// rows `FOR SHARE OF c` in id order (projecting live qualification and
/// `open_to_people` so a concurrent archive blocks and re-evaluates before any
/// write), then the connection row `FOR UPDATE` (only an `active`, proved
/// connection bound to `agent_member_id` qualifies), then for any private or
/// unlisted channel (`!open_to_people`) the agent's target `membership` rows
/// `FOR NO KEY UPDATE OF m` in channel id order (projecting `left_at IS NULL`
/// so a concurrent channel removal blocks and re-evaluates before any write and
/// can never be resurrected), then the array, then `membership` upsert for
/// `open_to_people` channels only. Every channel must be a live, non-DM channel
/// of this workspace that is **open to people or one the agent is already a
/// live member of** (ADR-0224 D13, [`crate::channel_open`]) — the caller's
/// visibility rule, enforced here too so no future caller can seat an agent in
/// a room it cannot see.
/// Returns the new approved set, or `None` when the connection is not live, a
/// channel does not qualify, or the result would pass
/// [`MAX_HOSTED_APPROVED_CHANNELS`] — and nothing is written then.
///
/// What it does **not** touch: `confirmed_by`, `confirmed_at`, `active_token_id`,
/// `approved_scopes`, `approved_dm_channel_ids` (the DM rule of ADR-0162 증보 2
/// B6 reads them). With [`confirm_hosted_connection_in_tx`] and the OAuth consent
/// this is one of the **three** writers that widen `approved_channel_ids`
/// ([`withdraw_channel_approval_in_tx`] is the one that narrows it); the SQL
/// function `hosted_connection_channel_ids` stays the one definition of what a
/// connection covers, so no reader changes.
pub async fn grant_hosted_channels_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    agent_member_id: Uuid,
    channel_ids: &[Uuid],
) -> Result<Option<Vec<Uuid>>, sqlx::Error> {
    if channel_ids.is_empty() {
        return Ok(None);
    }
    let mut distinct = channel_ids.to_vec();
    distinct.sort_unstable();
    distinct.dedup();
    // Lock target `channel` rows in id order (`FOR SHARE OF c`) BEFORE locking
    // `hosted_agent_connection` (`FOR UPDATE`), matching the canonical
    // `channel -> hosted_agent_connection` order of `hosted_team_quick_add` and
    // `decide_seat_request`. Projecting qualification rather than filtering on
    // `archived_at` guarantees a concurrent archive (`FOR UPDATE` or
    // `FOR NO KEY UPDATE`) blocks this read and PostgreSQL READ COMMITTED
    // re-evaluates `archived_at` on the committed row before any write occurs.
    let qualifying_sql = grant_hosted_channels_qualifying_sql();
    let channel_rows: Vec<(Uuid, bool, bool)> = sqlx::query_as(&qualifying_sql)
        .bind(workspace_id)
        .bind(&distinct)
        .fetch_all(&mut *conn)
        .await?;
    if channel_rows.len() != distinct.len()
        || channel_rows
            .iter()
            .any(|(_, channel_live, _)| !*channel_live)
    {
        return Ok(None);
    }
    let mut open_to_people_ids = Vec::with_capacity(channel_rows.len());
    let mut membership_required_ids = Vec::new();
    for (channel_id, _, open_to_people) in channel_rows {
        if open_to_people {
            open_to_people_ids.push(channel_id);
        } else {
            membership_required_ids.push(channel_id);
        }
    }
    let locked: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM hosted_agent_connection \
          WHERE workspace_id=$1 AND id=$2 AND agent_member_id=$3 \
            AND status='active' AND proved_at IS NOT NULL FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    if locked.is_none() {
        return Ok(None);
    }
    // ADR-0224 D13 (#7526 r4 High 1): for private or unlisted channels where
    // pre-existing active agent membership is mandatory, lock the target
    // `membership` rows in channel id order (`FOR NO KEY UPDATE OF m`) and
    // re-evaluate `left_at IS NULL` via projection BEFORE any write. A
    // concurrent `remove_channel_member_in_tx` / `leave_channel_in_tx` holds
    // `FOR NO KEY UPDATE` / `FOR UPDATE` on the same row, so this blocks until
    // the removal commits and refuses cleanly with zero writes instead of
    // resurrecting `left_at = NULL`.
    if !membership_required_ids.is_empty() {
        let live_flags: Vec<bool> =
            sqlx::query_scalar(grant_hosted_channels_target_membership_sql())
                .bind(workspace_id)
                .bind(&membership_required_ids)
                .bind(agent_member_id)
                .fetch_all(&mut *conn)
                .await?;
        if live_flags.len() != membership_required_ids.len()
            || live_flags.into_iter().any(|live| !live)
        {
            return Ok(None);
        }
    }
    // The array first: its UPDATE is the step that can refuse (the ceiling), and a
    // refusal must have written nothing.
    let Some(approved) =
        append_approved_channels_in_tx(conn, workspace_id, connection_id, &distinct).await?
    else {
        return Ok(None);
    };
    // The agent reads a room only when it is BOTH approved and a member
    // (`hosted_inbox.rs`), so the membership is part of the grant. Only
    // `open_to_people` channels may create or re-seat a membership row here;
    // private/unlisted channels were already locked and proved live above, so
    // `DO UPDATE SET left_at = NULL` never runs on them.
    if !open_to_people_ids.is_empty() {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             SELECT $1, c, $3, 'member'::membership_role FROM unnest($2::uuid[]) c \
             ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL \
               WHERE membership.workspace_id = EXCLUDED.workspace_id",
        )
        .bind(workspace_id)
        .bind(&open_to_people_ids)
        .bind(agent_member_id)
        .execute(&mut *conn)
        .await?;
    }
    Ok(Some(approved))
}

/// Add `channel_ids` to a connection's `approved_channel_ids` (set union, order
/// kept), refusing when the result would pass [`MAX_HOSTED_APPROVED_CHANNELS`].
/// Returns the new array, or `None` when the connection is not live or the cap
/// would be passed (nothing is written either way).
///
/// This is a **path that widens the array** besides `confirm` and `consent`
/// (ADR-0186 증보 V5: 「쓰기 경로 = confirm·consent·grant 셋」), and it
/// deliberately leaves `confirmed_by`, `confirmed_at`, `active_token_id`,
/// `approved_scopes` and `approved_dm_channel_ids` alone — the DM rule of ADR-0162
/// 증보 2 B6 hangs on them. The caller is responsible for the channels being
/// non-DM and unarchived (it already resolved them) and for the agent's own
/// `membership`: an agent reads a room only when it is *both* approved and a
/// member (`hosted_inbox.rs`).
pub async fn append_approved_channels_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    channel_ids: &[Uuid],
) -> Result<Option<Vec<Uuid>>, sqlx::Error> {
    sqlx::query_scalar(
        "UPDATE hosted_agent_connection hc SET \
                approved_channel_ids = hc.approved_channel_ids || ARRAY( \
                    SELECT DISTINCT c FROM unnest($3::uuid[]) c \
                     WHERE c <> ALL(hc.approved_channel_ids)), \
                updated_at = now() \
          WHERE hc.workspace_id=$1 AND hc.id=$2 \
            AND hc.status='active' AND hc.proved_at IS NOT NULL \
            AND cardinality(hc.approved_channel_ids || ARRAY( \
                    SELECT DISTINCT c FROM unnest($3::uuid[]) c \
                     WHERE c <> ALL(hc.approved_channel_ids))) <= $4 \
        RETURNING hc.approved_channel_ids",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(channel_ids)
    .bind(MAX_HOSTED_APPROVED_CHANNELS as i32)
    .fetch_optional(&mut *conn)
    .await
}

/// An agent's one live connection, locked — what its seat in a channel is judged against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveHostedConnection {
    pub id: Uuid,
    /// `active` and proved: the agent answers through it, and [`grant_hosted_channels_in_tx`] can widen it.
    pub answers: bool,
    pub approved_channel_ids: Vec<Uuid>,
    /// `messages:read` is approved for the connection and carried by its current credential.
    pub reads_messages: bool,
}

/// Lock the agent's live connection (`detected` or `active`) `FOR UPDATE`. `None` for a person, a managed agent,
/// or one whose connection has ended or was never approved — and nothing is locked then.
///
/// A connection is the first lock of the hosted canon, so whoever is about to write the agent's `membership` row
/// takes this before it. It is the whole live row and not only one that lists the channel in hand: a grant in
/// flight holds this lock too, and has to be over before anybody reads what the connection covers.
pub async fn lock_live_hosted_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<LiveHostedConnection>, sqlx::Error> {
    let row: Option<(Uuid, bool, Vec<Uuid>, bool)> = sqlx::query_as(
        "SELECT hc.id, (hc.status = 'active' AND hc.proved_at IS NOT NULL), hc.approved_channel_ids, \
                'messages:read' = ANY(hc.approved_scopes) \
                  AND EXISTS (SELECT 1 FROM token t \
                               WHERE t.workspace_id = hc.workspace_id AND t.id = hc.active_token_id \
                                 AND 'messages:read' = ANY(t.scopes)) \
           FROM hosted_agent_connection hc \
          WHERE hc.workspace_id = $1 AND hc.agent_member_id = $2 \
            AND hc.status IN ('detected', 'active') \
          ORDER BY hc.id LIMIT 1 FOR UPDATE OF hc",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(
        |(id, answers, approved_channel_ids, reads_messages)| LiveHostedConnection {
            id,
            answers,
            approved_channel_ids,
            reads_messages,
        },
    ))
}

/// Take one channel off what a live connection is approved for (ADR-0162 증보 20 SY4): the approval ends with the
/// seat it was for, and the next seat there needs a person's yes of its own. `false` = it was not on the list.
///
/// The one path that **narrows** the array while the connection lives. The caller holds the connection
/// ([`lock_live_hosted_connection_in_tx`]). Migration 222 ends the connection's event subscription with any
/// approval that is taken back, this one included.
pub async fn withdraw_channel_approval_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    channel_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let narrowed = sqlx::query(
        "UPDATE hosted_agent_connection \
            SET approved_channel_ids = array_remove(approved_channel_ids, $3), updated_at = now() \
          WHERE workspace_id = $1 AND id = $2 AND status IN ('detected', 'active') \
            AND $3 = ANY(approved_channel_ids)",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(channel_id)
    .execute(&mut *conn)
    .await?;
    Ok(narrowed.rows_affected() == 1)
}

pub async fn is_hosted_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let found: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM hosted_agent_connection WHERE workspace_id = $1 AND agent_member_id = $2 LIMIT 1",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

/// Whether the hosted identity has completed the proof-bound activation that
/// exclusively authorizes unpausing it. `paused=false` before this point would
/// split the lifecycle transition across two transactions.
pub async fn is_hosted_agent_activated_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<bool>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM hosted_agent_connection \
            WHERE workspace_id = $1 AND agent_member_id = $2 \
              AND status = 'active' AND proved_at IS NOT NULL \
         ) WHERE EXISTS ( \
           SELECT 1 FROM hosted_agent_connection \
            WHERE workspace_id = $1 AND agent_member_id = $2 \
         )",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `momo-wire` spells the audience and the classes itself (it depends on nothing here).
    #[test]
    fn the_shared_attached_condition_names_this_ports_credentials() {
        let condition = momo_wire::hosted_attached_sql!();
        assert!(condition.contains(&format!("t.audience = '{HOSTED_AGENT_PORT_AUDIENCE}'")));
        assert!(condition.contains("('hosted_active', 'hosted_oauth_access')"));
        assert!(condition.contains("'hosted_oauth_refresh'"));
    }

    #[test]
    fn pairing_envelope_is_strict_and_round_trips_workspace() {
        let workspace = Uuid::new_v4();
        let raw = mint_pairing(workspace).unwrap();
        assert_eq!(pairing_workspace_id(&raw), Some(workspace));
        assert_eq!(pairing_workspace_id(&format!("{raw}.extra")), None);
        assert_eq!(
            pairing_workspace_id(&raw.replace("momo_pair_v1", "momo_agent_v1")),
            None
        );
    }

    #[test]
    fn hosted_scope_set_is_closed_and_requires_connect() {
        assert!(validate_hosted_scopes(&["agent:port:connect".into()]).is_ok());
        assert!(validate_hosted_scopes(&["messages:write".into()]).is_err());
        assert!(
            validate_hosted_scopes(&["agent:port:connect".into(), "work:control".into()]).is_err()
        );
    }

    #[test]
    fn observation_projection_keeps_only_finite_capability_booleans() {
        let projected = sanitize_capabilities(&serde_json::json!({
            "tools": {"listChanged": true, "tokenEndpoint": true, "note": "momo_pair_v1.leak"},
            "authorization": {"enabled": true},
            "sampling": false,
            "telemetry": true,
            "experimental": {"safeLookingUnknown": true},
            "values": ["secret"],
            "count": 7
        }));
        assert_eq!(
            projected,
            serde_json::json!({"tools":{"listChanged":true},"sampling":false})
        );
        assert!(!projected.to_string().contains("momo_pair_v1"));
        assert!(!projected.to_string().contains("tokenEndpoint"));
    }

    #[test]
    fn grant_hosted_channels_locks_channels_for_share_and_projects_qualification() {
        let sql = grant_hosted_channels_qualifying_sql();
        let (select_part, tail) = sql
            .rsplit_once("WHERE ")
            .expect("qualifying SQL must contain outer WHERE");
        assert!(
            select_part.contains("c.archived_at IS NULL"),
            "must project live channel check: {select_part}"
        );
        assert!(
            select_part.contains("c.kind IN ('public', 'private')"),
            "must project non-DM channel kind check: {select_part}"
        );
        assert!(
            tail.contains("c.workspace_id = $1 AND c.id = ANY($2)"),
            "must scope to workspace_id and channel id list: {tail}"
        );
        assert!(
            tail.contains("ORDER BY c.id"),
            "must lock channels in deterministic id order: {tail}"
        );
        assert!(
            tail.trim_end().ends_with("FOR SHARE OF c"),
            "must lock channel rows FOR SHARE OF c before writing grants: {tail}"
        );
        assert!(
            !tail.contains("archived_at"),
            "must not filter archived_at in outer WHERE so post-wait EPQ re-evaluates committed archive state: {tail}"
        );
    }

    #[test]
    fn grant_hosted_channels_locks_target_membership_and_projects_live_flag() {
        let sql = grant_hosted_channels_target_membership_sql();
        let (select_part, tail) = sql
            .rsplit_once("WHERE ")
            .expect("target membership SQL must contain WHERE");
        assert!(
            select_part.contains("m.left_at IS NULL"),
            "must project live membership check: {select_part}"
        );
        assert!(
            tail.contains("m.workspace_id = $1")
                && tail.contains("m.channel_id = ANY($2)")
                && tail.contains("m.member_id = $3"),
            "must scope to workspace_id, channel id list, and agent member_id: {tail}"
        );
        assert!(
            tail.contains("ORDER BY m.channel_id"),
            "must lock target membership rows in deterministic channel id order: {tail}"
        );
        assert!(
            tail.trim_end().ends_with("FOR NO KEY UPDATE OF m"),
            "must lock target membership rows FOR NO KEY UPDATE OF m before writing grants: {tail}"
        );
        assert!(
            !tail.contains("left_at"),
            "must not filter left_at in WHERE so post-wait EPQ re-evaluates committed removal state: {tail}"
        );
    }
}
