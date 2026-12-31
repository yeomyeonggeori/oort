//! ADR-0162 증보 22 — the wake address of a hosted connection (#8092).
//!
//! An address a small script in the outside agent's own app looks at, so that the agent's AI is started only when there is
//! something to start it for. It is not a credential: whoever has it learns when work comes and goes and whether the
//! connection ended, and can read, take or change nothing (WK4). This module owns the shape of the address, the two server keys
//! behind it, and every statement on `hosted_agent_wake_address`. What a value stands for is `momo_agent::wake_value`; the door,
//! the tool and the audit rows are the server crate's (`routes::agent_wake`).
//!
//! ## The address
//!
//! `momo_wake_v1.{workspace}.{signature}.{key}`. The key is 256 random bits and the row keeps the SHA-256 of the whole. The
//! signature says that this server made it, before anything is asked of the database: an address nobody made costs one HMAC.
//! It is an oort envelope (`momo_wire::oort_envelope`), so whatever hides those hides this one, and the secret part is last.
//!
//! ## Lock order
//!
//! The connection, then its address. Whoever makes an address holds the connection `FOR NO KEY UPDATE` or stronger from the
//! start of its transaction; a push path that stands up does too, so one connection never ends up with both (WK7). The agent's
//! own call, which holds the connection by its proof, notes what it was told on the address after that. A look takes no lock but
//! the row it notes the look on.
//!
//! ## Who writes what
//!
//! A look writes when it was ([`note_wake_look_in_tx`]) and nothing else. That the agent answered the first check, that it is
//! at work and which decision it was told of are written by its own calls ([`note_agent_call_in_tx`]).

use std::collections::HashMap;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, Duration, Utc};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::hosted_quick_add::hkdf_sha256_32;
use crate::HOSTED_AGENT_PORT_AUDIENCE;

type HmacSha256 = Hmac<Sha256>;

/// The envelope of a wake address. No door but the wake door reads it.
pub const AGENT_WAKE_PREFIX: &str = "momo_wake_v1";
/// Where it is looked at.
pub const AGENT_WAKE_PATH: &str = "/v1/agent-wake";
/// Addresses one connection may ask for in 24 hours with `oort_wake_setup` (WK4). The one its invite gave is not counted.
pub const AGENT_WAKE_REMAKES_PER_DAY: i64 = 5;
/// How long a note of the last look stands before another look writes a new one (WK3).
pub const AGENT_WAKE_SEEN_AGAIN_SECONDS: i64 = 30;

const KEY_BYTES: usize = 32;
const KEY_CHARS: usize = 43;
/// Half an HMAC-SHA256: 128 bits, in the signature and in the value.
const HALF: usize = 16;
const HALF_CHARS: usize = 22;

const ADDRESS_KEY_INFO: &[u8] = b"oort.agent_wake.address.v1";
const VALUE_KEY_INFO: &[u8] = b"oort.agent_wake.value.v1";

/// The keys of the wake door, drawn from the server's own secret. They sign nothing else.
#[derive(Clone)]
pub struct AgentWakeKeys {
    address: [u8; 32],
    /// The address key of the secret before this one: it opens the addresses that secret signed and signs none.
    previous_address: Option<[u8; 32]>,
    value: [u8; 32],
}

impl std::fmt::Debug for AgentWakeKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AgentWakeKeys([REDACTED])")
    }
}

/// An address the server signed, as a look brings it: whose workspace it names, and what its row is found by. Whether there is
/// such a row is not known yet.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct SignedWakeAddress {
    pub workspace_id: Uuid,
    pub hash: [u8; 32],
}

/// A new address. This is the only place its text is.
pub struct MintedWakeAddress {
    raw: String,
    hash: [u8; 32],
}

impl MintedWakeAddress {
    /// What the agent is given: the path and the query, without the server's own address, which the server does not know.
    pub fn path(&self) -> String {
        format!("{AGENT_WAKE_PATH}?k={}", self.raw)
    }
}

impl AgentWakeKeys {
    pub fn new(secret: &[u8], previous_secret: Option<&[u8]>) -> Self {
        let key = |secret: &[u8], info: &[u8]| hkdf_sha256_32(&[], secret, info);
        AgentWakeKeys {
            address: key(secret, ADDRESS_KEY_INFO),
            previous_address: previous_secret.map(|secret| key(secret, ADDRESS_KEY_INFO)),
            value: key(secret, VALUE_KEY_INFO),
        }
    }

    pub fn mint(&self, workspace_id: Uuid) -> Result<MintedWakeAddress, sqlx::Error> {
        let mut key = [0_u8; KEY_BYTES];
        getrandom::getrandom(&mut key).map_err(|error| {
            sqlx::Error::Protocol(format!("no entropy for a wake address: {error}"))
        })?;
        let key = URL_SAFE_NO_PAD.encode(key);
        let signature = signature(&self.address, workspace_id, &key).finalize();
        let signature = URL_SAFE_NO_PAD.encode(&signature.into_bytes()[..HALF]);
        let raw = format!("{AGENT_WAKE_PREFIX}.{workspace_id}.{signature}.{key}");
        let hash = Sha256::digest(raw.as_bytes()).into();
        Ok(MintedWakeAddress { raw, hash })
    }

    /// The address `raw` is, if this server signed it. Everything else is `None`, whatever is wrong with it.
    pub fn open(&self, raw: &str) -> Option<SignedWakeAddress> {
        let mut parts = raw.strip_prefix(AGENT_WAKE_PREFIX)?.split('.');
        let ("", workspace, signed, key, None) = (
            parts.next()?,
            parts.next()?,
            parts.next()?,
            parts.next()?,
            parts.next(),
        ) else {
            return None;
        };
        // One spelling each: a second one would be another address to the row and the same one to the signature.
        let workspace_id = Uuid::parse_str(workspace)
            .ok()
            .filter(|id| id.to_string() == workspace)?;
        if signed.len() != HALF_CHARS || key.len() != KEY_CHARS {
            return None;
        }
        let signed = URL_SAFE_NO_PAD.decode(signed).ok()?;
        URL_SAFE_NO_PAD.decode(key).ok()?;
        let ours = |with: &[u8; 32]| {
            signature(with, workspace_id, key)
                .verify_truncated_left(&signed)
                .is_ok()
        };
        if !ours(&self.address) && !self.previous_address.as_ref().is_some_and(ours) {
            return None;
        }
        Some(SignedWakeAddress {
            workspace_id,
            hash: Sha256::digest(raw.as_bytes()).into(),
        })
    }

    /// What the address answers for a value given at `moment` (WK2): 22 characters that say neither the moment nor what waits.
    pub fn value(&self, address: &SignedWakeAddress, moment: DateTime<Utc>) -> String {
        let mut value = mac(&self.value);
        value.update(&address.hash);
        value.update(&moment.timestamp_micros().to_be_bytes());
        URL_SAFE_NO_PAD.encode(&value.finalize().into_bytes()[..HALF])
    }
}

fn mac(key: &[u8; 32]) -> HmacSha256 {
    <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key length")
}

fn signature(with: &[u8; 32], workspace_id: Uuid, key: &str) -> HmacSha256 {
    let mut signature = mac(with);
    signature.update(format!("{AGENT_WAKE_PREFIX}.{workspace_id}.{key}").as_bytes());
    signature
}

/// How a connection came by its address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeAddressVia {
    /// In the answer that exchanged an invite code.
    Invite,
    /// `oort_wake_setup`.
    Tool,
}

impl WakeAddressVia {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Invite => "invite",
            Self::Tool => "tool",
        }
    }
}

/// Why an address ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeAddressEnd {
    /// The connection got another one.
    Remade,
    /// Somebody who manages the connection ended it.
    Person,
    /// A push path stood up on the connection (WK7).
    Push,
    /// The connection ended. Only the database writes this one.
    Connection,
}

impl WakeAddressEnd {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Remade => "remade",
            Self::Person => "person",
            Self::Push => "push",
            Self::Connection => "connection",
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        [Self::Remade, Self::Person, Self::Push, Self::Connection]
            .into_iter()
            .find(|end| end.as_str() == raw)
    }
}

/// End the connection's live address. `false` when it has none.
pub async fn end_wake_address_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    end: WakeAddressEnd,
) -> Result<bool, sqlx::Error> {
    let ended = sqlx::query(
        "UPDATE hosted_agent_wake_address SET ended_at = clock_timestamp(), end_reason = $3 \
          WHERE workspace_id = $1 AND connection_id = $2 AND ended_at IS NULL",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(end.as_str())
    .execute(&mut *conn)
    .await?;
    Ok(ended.rows_affected() > 0)
}

/// Put `address` in the place of whatever the connection has. The caller holds the connection (module docs). What the agent was
/// already told of its proposals goes over to the new row, so that nothing is told twice. Returns whether an older one ended.
pub async fn make_wake_address_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    via: WakeAddressVia,
    address: &MintedWakeAddress,
) -> Result<bool, sqlx::Error> {
    let ended =
        end_wake_address_in_tx(conn, workspace_id, connection_id, WakeAddressEnd::Remade).await?;
    sqlx::query(
        "INSERT INTO hosted_agent_wake_address \
           (workspace_id, connection_id, address_hash, made_via, told_decision_at) \
         SELECT $1, $2, $3, $4, max(older.told_decision_at) FROM hosted_agent_wake_address older \
          WHERE older.workspace_id = $1 AND older.connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(address.hash.as_slice())
    .bind(via.as_str())
    .execute(&mut *conn)
    .await?;
    Ok(ended)
}

/// May the connection ask for another address now (WK4)? The caller holds the connection.
pub async fn wake_address_may_be_remade_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT count(*) < $3 FROM hosted_agent_wake_address \
          WHERE workspace_id = $1 AND connection_id = $2 AND made_via = 'tool' \
            AND created_at > clock_timestamp() - interval '24 hours'",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(AGENT_WAKE_REMAKES_PER_DAY)
    .fetch_one(&mut *conn)
    .await
}

/// Does something already push to this connection: an event subscription or a doorbell (WK7)? The caller holds the connection
/// when it goes on to make an address.
pub async fn push_path_stands_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM hosted_agent_doorbell WHERE workspace_id = $1 AND connection_id = $2) \
             OR EXISTS (SELECT 1 FROM agent_port_event_subscription WHERE workspace_id = $1 AND connection_id = $2)",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_one(&mut *conn)
    .await
}

/// Hold the connection against anybody else who gives it a way to be woken (module docs). `false` when there is none.
pub async fn hold_connection_for_waking_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let held: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(held.is_some())
}

/// The row of one address and its connection, as they are at one moment of the database's clock. Nothing is locked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeAddressState {
    pub id: Uuid,
    pub now: DateTime<Utc>,
    pub connection_id: Uuid,
    pub agent_member_id: Uuid,
    pub ended: Option<WakeAddressEnd>,
    /// The connection stands and its credential is good. Judged at every look: a credential that was only taken away ends no row,
    /// and a role that may not touch the row can end a connection past it.
    pub connection_stands: bool,
    /// It made its first connection.
    pub entered: bool,
    /// Paused by its owner or an admin, or archived. The address lives on.
    pub stopped: bool,
    /// It may take a job and answer it: `agent:jobs:read` and `agent:runs:callback`, approved and in the credential.
    pub takes_jobs: bool,
    /// It may read a conversation: `messages:read`, both ways too.
    pub reads_messages: bool,
    pub made_at: DateTime<Utc>,
    pub seen_before: bool,
    /// The note of the last look is old enough to be written again.
    pub note_is_old: bool,
    pub confirmed: bool,
    pub quiet_until: Option<DateTime<Utc>>,
    pub told_decision_at: Option<DateTime<Utc>>,
}

/// The address a look brought, or `None` when the workspace has no such row. Runs bound to the workspace the address names.
pub async fn read_wake_address_in_tx(
    conn: &mut PgConnection,
    address: &SignedWakeAddress,
) -> Result<Option<WakeAddressState>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT a.id, clock.now, a.connection_id, hc.agent_member_id, a.end_reason, a.created_at, \
                a.first_seen_at IS NOT NULL AS seen_before, a.confirmed_at IS NOT NULL AS confirmed, \
                COALESCE(a.last_seen_at <= clock.now - make_interval(secs => $4), false) AS note_is_old, \
                a.quiet_until, a.told_decision_at, \
                hc.status = 'active' AS entered, \
                COALESCE(ap.paused, true) OR EXISTS ( \
                  SELECT 1 FROM team_agent_lifecycle tal \
                   WHERE tal.workspace_id = hc.workspace_id AND tal.agent_member_id = hc.agent_member_id \
                     AND tal.archived_at IS NOT NULL) AS stopped, \
                COALESCE( \
                  ((hc.status = 'active' AND hc.proved_at IS NOT NULL) \
                    OR (hc.status = 'detected' AND hc.pairing_expires_at > clock.now)) \
                  AND t.kind = 'agent_bearer' \
                  AND t.credential_class IN ('hosted_active', 'hosted_oauth_access') \
                  AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > clock.now) \
                  AND t.hosted_connection_id = hc.id AND t.actor_member_id = hc.agent_member_id \
                  AND t.audience = $3 \
                  AND 'agent:port:connect' = ANY(t.scopes) AND 'agent:port:connect' = ANY(hc.approved_scopes) \
                  AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
                  AND wm.member_id IS NOT NULL \
                  AND NOT EXISTS ( \
                    SELECT 1 FROM agent pa \
                     WHERE pa.workspace_id = hc.workspace_id AND pa.member_id = hc.agent_member_id \
                       AND pa.personal_external_owner_id IS NOT NULL \
                       AND NOT EXISTS ( \
                         SELECT 1 FROM member po \
                           JOIN workspace_membership pwm \
                             ON pwm.workspace_id = po.workspace_id AND pwm.member_id = po.id \
                          WHERE po.workspace_id = pa.workspace_id AND po.id = pa.personal_external_owner_id \
                            AND po.kind = 'human' AND po.status = 'active' AND po.deleted_at IS NULL \
                            AND pwm.role <> 'guest')), \
                  false) AS connection_stands, \
                COALESCE(ARRAY['agent:jobs:read', 'agent:runs:callback'] <@ t.scopes \
                  AND ARRAY['agent:jobs:read', 'agent:runs:callback'] <@ hc.approved_scopes, false) AS takes_jobs, \
                COALESCE('messages:read' = ANY(t.scopes) AND 'messages:read' = ANY(hc.approved_scopes), false) \
                  AS reads_messages \
           FROM (SELECT clock_timestamp() AS now) clock \
           JOIN hosted_agent_wake_address a ON a.workspace_id = $1 AND a.address_hash = $2 \
           JOIN hosted_agent_connection hc ON hc.workspace_id = a.workspace_id AND hc.id = a.connection_id \
           LEFT JOIN token t ON t.workspace_id = hc.workspace_id AND t.id = hc.active_token_id \
           LEFT JOIN member m ON m.workspace_id = hc.workspace_id AND m.id = hc.agent_member_id \
           LEFT JOIN workspace_membership wm \
             ON wm.workspace_id = hc.workspace_id AND wm.member_id = hc.agent_member_id \
           LEFT JOIN agent_profile ap \
             ON ap.workspace_id = hc.workspace_id AND ap.agent_member_id = hc.agent_member_id",
    )
    .bind(address.workspace_id)
    .bind(address.hash.as_slice())
    .bind(HOSTED_AGENT_PORT_AUDIENCE)
    .bind(AGENT_WAKE_SEEN_AGAIN_SECONDS as f64)
    .fetch_optional(&mut *conn)
    .await?;
    row.map(|row| {
        let end_reason: Option<String> = row.try_get("end_reason")?;
        let ended = end_reason
            .map(|raw| {
                WakeAddressEnd::parse(&raw)
                    .ok_or_else(|| sqlx::Error::Protocol(format!("unknown end_reason {raw}")))
            })
            .transpose()?;
        Ok(WakeAddressState {
            id: row.try_get("id")?,
            now: row.try_get("now")?,
            connection_id: row.try_get("connection_id")?,
            agent_member_id: row.try_get("agent_member_id")?,
            ended,
            connection_stands: row.try_get("connection_stands")?,
            entered: row.try_get("entered")?,
            stopped: row.try_get("stopped")?,
            takes_jobs: row.try_get("takes_jobs")?,
            reads_messages: row.try_get("reads_messages")?,
            made_at: row.try_get("created_at")?,
            seen_before: row.try_get("seen_before")?,
            note_is_old: row.try_get("note_is_old")?,
            confirmed: row.try_get("confirmed")?,
            quiet_until: row.try_get("quiet_until")?,
            told_decision_at: row.try_get("told_decision_at")?,
        })
    })
    .transpose()
}

/// Note a look (WK3): the first one, or one that finds the last note [`AGENT_WAKE_SEEN_AGAIN_SECONDS`] old. Any other writes
/// nothing, and neither does a look at an address that has ended meanwhile. This is all a look ever writes.
pub async fn note_wake_look_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    address_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE hosted_agent_wake_address \
            SET first_seen_at = COALESCE(first_seen_at, seen.at), last_seen_at = seen.at \
           FROM (SELECT clock_timestamp() AS at) seen \
          WHERE workspace_id = $1 AND id = $2 AND ended_at IS NULL \
            AND (last_seen_at IS NULL OR last_seen_at <= seen.at - make_interval(secs => $3))",
    )
    .bind(workspace_id)
    .bind(address_id)
    .bind(AGENT_WAKE_SEEN_AGAIN_SECONDS as f64)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The address the connection has now, held until the transaction ends, so that two calls of one agent are told one after the
/// other. The caller has proved the agent, and holds the connection by that (module docs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LiveWakeAddress {
    pub id: Uuid,
    pub told_decision_at: Option<DateTime<Utc>>,
}

pub async fn hold_live_wake_address_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<Option<LiveWakeAddress>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, told_decision_at FROM hosted_agent_wake_address \
          WHERE workspace_id = $1 AND connection_id = $2 AND ended_at IS NULL FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.map(|row| {
        Ok(LiveWakeAddress {
            id: row.try_get("id")?,
            told_decision_at: row.try_get("told_decision_at")?,
        })
    })
    .transpose()
}

/// What a call of the agent leaves on its address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentCallNote {
    /// It asked for work. The first time it does so after its address was looked at answers the first check (WK5).
    pub asked_for_work: bool,
    /// It was given something to do, and is left alone for this long. `None`: nothing is left, and it may be woken at once.
    pub goes_on_for: Option<Duration>,
    /// The answer told it of the proposal decided at this moment.
    pub told_decision_at: Option<DateTime<Utc>>,
}

/// Write `note` on a held address ([`hold_live_wake_address_in_tx`]).
pub async fn note_agent_call_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    address_id: Uuid,
    note: AgentCallNote,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE hosted_agent_wake_address \
            SET confirmed_at = COALESCE(confirmed_at, CASE WHEN $3 AND first_seen_at IS NOT NULL THEN call.at END), \
                quiet_until = call.at + make_interval(secs => $4), \
                told_decision_at = GREATEST(told_decision_at, $5) \
           FROM (SELECT clock_timestamp() AS at) call \
          WHERE workspace_id = $1 AND id = $2 AND ended_at IS NULL",
    )
    .bind(workspace_id)
    .bind(address_id)
    .bind(note.asked_for_work)
    .bind(note.goes_on_for.map(|time| time.num_seconds() as f64))
    .bind(note.told_decision_at)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// What wakes a connection, and whether it still can be woken (WK9): the facts `momo_agent::wake_state` words.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConnectionWakeFacts {
    /// The database's clock, which wrote every moment here.
    pub now: DateTime<Utc>,
    /// The connection stands, and its credential is good or can still be renewed ([`momo_wire::hosted_attached_sql`]). Not one
    /// of an agent that was suspended or put out: its address says the connection ended ([`read_wake_address_in_tx`]).
    pub attached: bool,
    /// Somebody paused the agent.
    pub paused: bool,
    /// It may take a job and answer it, as [`WakeAddressState::takes_jobs`]: nothing wakes it at its address otherwise.
    pub takes_jobs: bool,
    /// oort sends it a signal: an event subscription that has not run out, or a doorbell.
    pub signal: Option<SignalFacts>,
    /// When the address that lives was last looked at. One that ended says nothing about what the script looks at now.
    pub live_look_at: Option<DateTime<Utc>>,
    /// When any address of the connection was last looked at.
    pub last_look_at: Option<DateTime<Utc>>,
    /// When the agent answered the first check of the address that lives.
    pub answered_check_at: Option<DateTime<Utc>>,
}

/// Which of the two ways oort sends a signal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalPath {
    Doorbell,
    Subscription,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignalFacts {
    pub path: SignalPath,
    /// The last one was not received. The hourly cap sends none and so misses none.
    pub missed: bool,
    pub stopped: bool,
}

/// The facts of those of `connections` that made their first connection and that something wakes: oort sends them a signal, or an
/// address of theirs was looked at. The others are not in the answer. One statement for all of them.
pub async fn wake_facts_of_connections_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connections: &[Uuid],
) -> Result<HashMap<Uuid, ConnectionWakeFacts>, sqlx::Error> {
    if connections.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query(concat!(
        "SELECT hc.id, clock.now, COALESCE(m.status = 'active' AND m.deleted_at IS NULL AND ",
        momo_wire::hosted_attached_sql!(),
        ", false) AS attached, COALESCE(ap.paused, false) AS paused, \
                COALESCE(ARRAY['agent:jobs:read', 'agent:runs:callback'] <@ t.scopes \
                  AND ARRAY['agent:jobs:read', 'agent:runs:callback'] <@ hc.approved_scopes, false) AS takes_jobs, \
                d.connection_id IS NOT NULL AS has_doorbell, \
                s.connection_id IS NOT NULL AS has_subscription, \
                COALESCE(d.last_status NOT LIKE 'ok\\_2%', false) AS doorbell_missed, \
                COALESCE(s.consecutive_failures > 0, false) AS event_missed, \
                s.suspended_at IS NOT NULL AS stopped, \
                looks.live_look_at, looks.last_look_at, looks.answered_check_at \
           FROM (SELECT clock_timestamp() AS now) clock \
          CROSS JOIN hosted_agent_connection hc \
           LEFT JOIN member m ON m.workspace_id = hc.workspace_id AND m.id = hc.agent_member_id \
           LEFT JOIN agent_profile ap ON ap.workspace_id = hc.workspace_id AND ap.agent_member_id = hc.agent_member_id \
           LEFT JOIN token t ON t.workspace_id = hc.workspace_id AND t.id = hc.active_token_id \
           LEFT JOIN hosted_agent_doorbell d ON d.workspace_id = hc.workspace_id AND d.connection_id = hc.id \
           LEFT JOIN agent_port_event_subscription s \
             ON s.workspace_id = hc.workspace_id AND s.connection_id = hc.id AND s.expires_at > clock.now \
          CROSS JOIN LATERAL ( \
                SELECT max(a.last_seen_at) AS last_look_at, \
                       max(a.last_seen_at) FILTER (WHERE a.ended_at IS NULL) AS live_look_at, \
                       max(a.confirmed_at) FILTER (WHERE a.ended_at IS NULL) AS answered_check_at \
                  FROM hosted_agent_wake_address a \
                 WHERE a.workspace_id = hc.workspace_id AND a.connection_id = hc.id) looks \
          WHERE hc.workspace_id = $1 AND hc.id = ANY($2) AND hc.proved_at IS NOT NULL \
            AND (d.connection_id IS NOT NULL OR s.connection_id IS NOT NULL OR looks.last_look_at IS NOT NULL)"
    ))
    .bind(workspace_id)
    .bind(connections)
    .fetch_all(&mut *conn)
    .await?;
    let mut facts = HashMap::with_capacity(rows.len());
    for row in &rows {
        let has = |column: &str| row.try_get::<bool, _>(column);
        let path = if has("has_doorbell")? {
            Some(SignalPath::Doorbell)
        } else {
            has("has_subscription")?.then_some(SignalPath::Subscription)
        };
        let signal = path
            .map(|path| {
                Ok::<_, sqlx::Error>(SignalFacts {
                    path,
                    missed: has("doorbell_missed")? || has("event_missed")?,
                    stopped: has("stopped")?,
                })
            })
            .transpose()?;
        facts.insert(
            row.try_get("id")?,
            ConnectionWakeFacts {
                now: row.try_get("now")?,
                attached: has("attached")?,
                paused: has("paused")?,
                takes_jobs: has("takes_jobs")?,
                signal,
                live_look_at: row.try_get("live_look_at")?,
                last_look_at: row.try_get("last_look_at")?,
                answered_check_at: row.try_get("answered_check_at")?,
            },
        );
    }
    Ok(facts)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &[u8] = b"a-server-secret-of-more-than-thirty-two-bytes";
    const OTHER: &[u8] = b"another-server-secret-of-more-than-32-bytes!";

    fn raw(keys: &AgentWakeKeys, workspace: Uuid) -> String {
        let minted = keys.mint(workspace).expect("entropy");
        let path = minted.path();
        let raw = path
            .strip_prefix("/v1/agent-wake?k=")
            .expect("the key is after the question mark, not in the path");
        assert_eq!(keys.open(raw).expect("ours").hash, minted.hash);
        raw.to_string()
    }

    /// WK4: an address is good when this server signed exactly it. Whatever is changed in it, wherever, makes it nobody's.
    #[test]
    fn only_the_exact_address_the_server_signed_opens() {
        let workspace = Uuid::from_u128(0x2b);
        let keys = AgentWakeKeys::new(SECRET, None);
        let good = raw(&keys, workspace);
        assert_eq!(good.len(), 116);
        assert_eq!(keys.open(&good).expect("ours").workspace_id, workspace);

        let bytes = good.as_bytes();
        for at in 0..bytes.len() {
            for other in [b'A', b'B', b'0', b'-', b'_', b'.', b'%', b'~', b' '] {
                if bytes[at] == other {
                    continue;
                }
                let mut changed = bytes.to_vec();
                changed[at] = other;
                let changed = String::from_utf8(changed).unwrap();
                assert!(keys.open(&changed).is_none(), "{at} {}", char::from(other));
            }
        }
        for changed in [
            String::new(),
            good[1..].to_string(),
            good[..good.len() - 1].to_string(),
            format!("{good}A"),
            format!("{good}."),
            format!("{good}.x"),
            format!(".{good}"),
            good.to_uppercase(),
            good.replace(&workspace.to_string(), &Uuid::from_u128(0x2c).to_string()),
            good.replace(&workspace.to_string(), &workspace.simple().to_string()),
            good.replace(&workspace.to_string(), &format!("{{{workspace}}}")),
            good.replace("momo_wake_v1", "momo_wake_v2"),
            good.replace("momo_wake_v1", "momo_ainv_v1"),
            good.replace("momo_wake_v1", ""),
        ] {
            assert!(keys.open(&changed).is_none(), "{changed}");
        }
        // No other envelope's reader takes it.
        assert_eq!(crate::agent_bearer_workspace_id(&good), None);
        assert_eq!(crate::pairing_workspace_id(&good), None);
        assert_eq!(crate::agent_invite_code_workspace_id(&good), None);
    }

    /// WK4: while the server's secret changes, the one before it still opens what it signed and signs nothing new.
    #[test]
    fn the_secret_before_this_one_opens_its_own_addresses_and_signs_none() {
        let workspace = Uuid::from_u128(7);
        let before = AgentWakeKeys::new(OTHER, None);
        let during = AgentWakeKeys::new(SECRET, Some(OTHER));
        let after = AgentWakeKeys::new(SECRET, None);
        let old = raw(&before, workspace);
        assert!(during.open(&old).is_some());
        assert!(after.open(&old).is_none());
        let new = raw(&during, workspace);
        assert!(after.open(&new).is_some());
        assert!(before.open(&new).is_none());
    }

    /// WK2: a value is bound to its address and its moment, says neither, and is another one under another secret.
    #[test]
    fn a_value_is_bound_to_its_address_its_moment_and_the_secret() {
        let keys = AgentWakeKeys::new(SECRET, None);
        let open = |keys: &AgentWakeKeys| keys.open(&raw(keys, Uuid::from_u128(1))).unwrap();
        let (one, two) = (open(&keys), open(&keys));
        let moment = DateTime::<Utc>::from_timestamp_micros(1_798_000_000_123_456).unwrap();
        let value = keys.value(&one, moment);
        assert_eq!(value.len(), HALF_CHARS);
        assert!(value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        assert_eq!(keys.value(&one, moment), value);
        assert_ne!(keys.value(&two, moment), value);
        assert_ne!(
            keys.value(&one, moment + chrono::Duration::microseconds(1)),
            value
        );
        assert_ne!(AgentWakeKeys::new(OTHER, None).value(&one, moment), value);
        // The previous secret opens addresses; it says no values.
        assert_eq!(
            AgentWakeKeys::new(SECRET, Some(OTHER)).value(&one, moment),
            value
        );
    }

    /// The two keys are not each other's, and neither is the server's secret or a key drawn from it for something else.
    #[test]
    fn the_keys_are_the_wake_doors_alone() {
        let keys = AgentWakeKeys::new(SECRET, None);
        assert_ne!(keys.address, keys.value);
        let preview = crate::derive_preview_key_hkdf_sha256(SECRET);
        assert!(keys.address != preview && keys.value != preview);
        assert_eq!(format!("{keys:?}"), "AgentWakeKeys([REDACTED])");
    }
}
