//! ADR-0162 증보 12 · ADR-0171 #6744 증보 (#6767) — the Agent Port event subscription.
//!
//! A host on an **active OAuth connection** may subscribe to one event,
//! [`EVENT_NAME`], by handing a callback address and a Standard Webhooks
//! signing secret. When delegated work or a run notice reaches that
//! connection's hosted inbox, the sender posts a **content-free** signed signal
//! there; the work itself still flows only through the authenticated
//! `oort_inbox_read`.
//!
//! This module is the pure half (address rules, signing, ids, body bytes, the
//! send decision) plus every SQL statement of the feature. It holds **no HTTP
//! client** (see this crate's `Cargo.toml` NOTE): both outbound requests — the
//! first verification and every delivery — are made by `momo-webhook-sender`,
//! which pins the connection to the address this module vetted.
//!
//! Closed conditions (EV2), each a separate gate so removing one turns its own
//! test red:
//!
//! 1. active OAuth connection only — [`door_open_in_tx`] and the liveness join of
//!    [`claim_event_batch`];
//! 2. receiving-host allowlist, https, port list, no user info, no IP literal,
//!    every resolved address public, pinned — [`vet_callback_url`] +
//!    [`vet_and_pin`];
//! 3. content zero — [`event_body`] (`data = {}`, random ids);
//! 4. per-connection caps — [`decide_event_send`] and the attempt ledger;
//! 5. signature — [`standard_webhook_signature`].

use std::net::{IpAddr, SocketAddr};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use chrono::{DateTime, SecondsFormat, Utc};
use hmac::{Hmac, Mac};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::DbError;
use sha2::Sha256;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::crypto::{open_doorbell_secret, seal_doorbell_secret, DoorbellSealError};
use crate::outbound::{
    parse_outbound_url, validated_resolved_addresses, HostResolver, OutboundUrl,
};

type HmacSha256 = Hmac<Sha256>;

/// The one event this door offers (EV1, [제안 이름]).
pub const EVENT_NAME: &str = "oort.work_waiting";
/// The one delivery mode the host may ask for.
pub const DELIVERY_MODE: &str = "webhook";
/// P18 — the closed port list. Widening it is an ADR change, not an env value.
pub const ALLOWED_PORTS: &[u16] = &[443];
/// P6 — sends per connection.
pub const SENDS_PER_HOUR: i64 = 25;
pub const SENDS_PER_DAY: i64 = 500;
/// P6 — subscription lifetime (EV4). A host asking for less gets less.
pub const SUBSCRIPTION_TTL_SECONDS: i64 = 24 * 60 * 60;
/// P6 — the shortest lifetime granted (EV4). A host may bring a new secret with every refresh, and
/// each one is then a verification ([`VERIFY_ATTEMPTS_PER_HOUR`]), so a shorter one would be
/// refreshed into that cap and then end by itself. On this one, even a host that refreshes halfway
/// through is verified 4 times an hour.
pub const SUBSCRIPTION_TTL_FLOOR_SECONDS: i64 = 30 * 60;
/// P6 — one delivery's deadline and its bounded retries (EV7).
pub const SEND_TIMEOUT_SECONDS: u64 = 10;
pub const SEND_RETRIES: u32 = 2;
/// P6 — attempt caps (EV3). Counted whatever the outcome.
pub const SUBSCRIBE_ATTEMPTS_PER_HOUR: i64 = 10;
pub const VERIFY_ATTEMPTS_PER_HOUR: i64 = 5;
pub const VERIFY_FAILURES_BEFORE_BLOCK: i64 = 3;
pub const VERIFY_BLOCK_SECONDS: i64 = 60 * 60;
/// How long a subscribe call waits for the sender's first verification.
pub const VERIFY_DEADLINE_SECONDS: i64 = 15;
/// EV7 — consecutive failed deliveries after which the subscription stops itself.
/// The ADR names the rule; five is the number settled for this change.
pub const SUSPEND_AFTER_CONSECUTIVE_FAILURES: i32 = 5;
/// The Standard Webhooks secret envelope (the MCP Events page: `whsec_` and
/// 24..=64 decoded bytes).
pub const SECRET_PREFIX: &str = "whsec_";
pub const SECRET_MIN_BYTES: usize = 24;
pub const SECRET_MAX_BYTES: usize = 64;
/// Bounds the host-supplied strings (EV-T12).
pub const MAX_CALLBACK_URL_BYTES: usize = 2_048;
pub const MAX_SECRET_CHARS: usize = 128;
/// The JSON-RPC code the MCP Events page names for a failed callback check.
pub const CALLBACK_ENDPOINT_ERROR: i64 = -32015;
/// The subscription-id header.
pub const SUBSCRIPTION_ID_HEADER: &str = "X-MCP-Subscription-Id";

// ---------------------------------------------------------------------------
// Address rules (EV2 ②)
// ---------------------------------------------------------------------------

/// Why a callback address was refused. Closed, and never carries the address.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum CallbackRefusal {
    #[error("callback address is malformed")]
    Malformed,
    #[error("callback address must use https")]
    NotHttps,
    #[error("callback address carries user information")]
    UserInfo,
    #[error("callback address names a port outside the closed list")]
    Port,
    #[error("callback host is an address literal")]
    IpLiteral,
    #[error("callback host is not on the operator allowlist")]
    NotAllowlisted,
    #[error("callback host resolves to a non-public address")]
    PrivateAddress,
    #[error("callback host could not be resolved")]
    Unresolvable,
}

impl CallbackRefusal {
    /// Closed audit token.
    pub fn code(self) -> &'static str {
        match self {
            CallbackRefusal::Malformed => "malformed",
            CallbackRefusal::NotHttps => "not_https",
            CallbackRefusal::UserInfo => "user_info",
            CallbackRefusal::Port => "port",
            CallbackRefusal::IpLiteral => "ip_literal",
            CallbackRefusal::NotAllowlisted => "not_allowlisted",
            CallbackRefusal::PrivateAddress => "private_address",
            CallbackRefusal::Unresolvable => "unresolvable",
        }
    }
}

/// The operator allowlist (`MOMO_AGENT_PORT_EVENTS_ALLOWED_HOSTS`, P8): comma or
/// whitespace separated host **names**, compared exactly (lower-cased, one
/// trailing dot dropped). An entry that is not a plain name (a literal, a port, a
/// path, user info, a wildcard) is dropped, so it can never widen the list.
pub fn parse_allowed_hosts(raw: &str) -> Vec<String> {
    let mut hosts: Vec<String> = raw
        .split(|c: char| c == ',' || c.is_whitespace())
        .map(|entry| entry.trim().trim_end_matches('.').to_ascii_lowercase())
        .filter(|entry| !entry.is_empty() && is_plain_dns_name(entry) && !is_ip_literal_like(entry))
        .collect();
    hosts.sort();
    hosts.dedup();
    hosts
}

fn is_plain_dns_name(host: &str) -> bool {
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        })
}

/// Any spelling a resolver might read as an address rather than a name: a v4 or
/// v6 literal, a bracketed form, a bare decimal (`2130706433`), a hex or octal
/// part (`0x7f.1`, `0177.0.0.1`), or an all-numeric dotted form.
pub fn is_ip_literal_like(host: &str) -> bool {
    let bare = host.trim_matches(|c| c == '[' || c == ']');
    if bare.contains(':') || bare.parse::<IpAddr>().is_ok() {
        return true;
    }
    let labels: Vec<&str> = bare.split('.').filter(|label| !label.is_empty()).collect();
    if labels.is_empty() {
        return false;
    }
    let numeric = |label: &str| {
        let lower = label.to_ascii_lowercase();
        if let Some(hex) = lower.strip_prefix("0x") {
            return hex.chars().all(|c| c.is_ascii_hexdigit());
        }
        lower.chars().all(|c| c.is_ascii_digit())
    };
    // The last label decides for a name (`a.b.123` is not a TLD); every label
    // numeric is an address spelling.
    labels.iter().all(|label| numeric(label)) || numeric(labels[labels.len() - 1])
}

/// The shape half of EV2 ②, no DNS: https only, no user info, a port from
/// [`ALLOWED_PORTS`] (or none), a host that is a name and not a literal, and that
/// name exactly on `allowed_hosts`. An empty allowlist refuses everything.
pub fn vet_callback_url(
    raw: &str,
    allowed_hosts: &[String],
) -> Result<OutboundUrl, CallbackRefusal> {
    let value = raw.trim();
    if value.is_empty() || value.len() > MAX_CALLBACK_URL_BYTES || value != raw {
        return Err(CallbackRefusal::Malformed);
    }
    let Some((scheme, rest)) = value.split_once("://") else {
        return Err(CallbackRefusal::Malformed);
    };
    if !scheme.eq_ignore_ascii_case("https") {
        return Err(CallbackRefusal::NotHttps);
    }
    let authority = match rest.find(['/', '?', '#']) {
        Some(index) => &rest[..index],
        None => rest,
    };
    if authority.contains('@') {
        return Err(CallbackRefusal::UserInfo);
    }
    if authority.starts_with('[') {
        return Err(CallbackRefusal::IpLiteral);
    }
    let url = parse_outbound_url(value, false).map_err(|_| CallbackRefusal::Malformed)?;
    if url.scheme != "https" {
        return Err(CallbackRefusal::NotHttps);
    }
    if let Some(port) = url.port {
        if !ALLOWED_PORTS.contains(&port) {
            return Err(CallbackRefusal::Port);
        }
    }
    let host = url.host.trim_end_matches('.').to_ascii_lowercase();
    if is_ip_literal_like(&host) {
        return Err(CallbackRefusal::IpLiteral);
    }
    if !is_plain_dns_name(&host) {
        return Err(CallbackRefusal::Malformed);
    }
    if !allowed_hosts.iter().any(|allowed| allowed == &host) {
        return Err(CallbackRefusal::NotAllowlisted);
    }
    Ok(url)
}

/// The DNS half, run **immediately before every outbound request** (subscribe
/// verification and each delivery): shape again, resolve, refuse the whole name
/// if **any** answer is non-public, and return the one checked address the
/// connection is pinned to. The caller dials exactly this address and never
/// resolves the name again (EV2 ② 「검사한 주소로 연결을 고정」).
pub async fn vet_and_pin<R: HostResolver>(
    raw: &str,
    allowed_hosts: &[String],
    resolver: &R,
) -> Result<(OutboundUrl, SocketAddr), CallbackRefusal> {
    let url = vet_callback_url(raw, allowed_hosts)?;
    let addresses =
        validated_resolved_addresses(&url, resolver)
            .await
            .map_err(|error| match error {
                crate::outbound::OutboundUrlError::PrivateAddress => {
                    CallbackRefusal::PrivateAddress
                }
                crate::outbound::OutboundUrlError::ResolutionFailed => {
                    CallbackRefusal::Unresolvable
                }
                _ => CallbackRefusal::Malformed,
            })?;
    let ip = *addresses.first().ok_or(CallbackRefusal::Unresolvable)?;
    Ok((url.clone(), SocketAddr::new(ip, url.port.unwrap_or(443))))
}

// ---------------------------------------------------------------------------
// Secret, signature, ids, bodies (EV2 ③ ⑤)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SecretRefusal {
    #[error("signing secret must be whsec_ followed by base64 of 24 to 64 bytes")]
    Shape,
}

/// `whsec_<base64>` → key bytes (24..=64). Anything else is the one closed refusal.
pub fn parse_signing_secret(raw: &str) -> Result<Vec<u8>, SecretRefusal> {
    if raw.len() > MAX_SECRET_CHARS {
        return Err(SecretRefusal::Shape);
    }
    let encoded = raw
        .strip_prefix(SECRET_PREFIX)
        .ok_or(SecretRefusal::Shape)?;
    let key = STANDARD.decode(encoded).map_err(|_| SecretRefusal::Shape)?;
    if !(SECRET_MIN_BYTES..=SECRET_MAX_BYTES).contains(&key.len()) {
        return Err(SecretRefusal::Shape);
    }
    Ok(key)
}

/// Standard Webhooks symmetric signature: `v1,` + base64(HMAC-SHA256(key,
/// `{id}.{timestamp}.{body}`)).
pub fn standard_webhook_signature(
    key: &[u8],
    webhook_id: &str,
    timestamp: i64,
    body: &[u8],
) -> String {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(webhook_id.as_bytes());
    mac.update(b".");
    mac.update(timestamp.to_string().as_bytes());
    mac.update(b".");
    mac.update(body);
    format!("v1,{}", STANDARD.encode(mac.finalize().into_bytes()))
}

fn random_token(prefix: &str) -> String {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).expect("OS randomness is available");
    let mut out = String::with_capacity(prefix.len() + 32);
    out.push_str(prefix);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// `eventId` (== `webhook-id` of a delivery). 128 random bits; derived from
/// nothing (EV2 ③, EV-T3). A retry reuses the value it was given.
pub fn new_event_id() -> String {
    random_token("evt_")
}

/// Domain label of [`subscription_id_for`]. Every other use of the master key hashes under a label of
/// its own (`crate::crypto`), so none of them can be made to print this value, nor this one theirs.
const SUBSCRIPTION_ID_DOMAIN: &[u8] = b"momo.agent_port.event_subscription_id.v1\n";

/// The subscription id the host sees (EV4 · EV2 ③, ADR-0162 증보 21 DP6): one connection and one
/// address have one id, also after the subscription ended and its row is gone. A host files its
/// signing secret under the id it was given, so subscribing again under a fresh id would have it
/// answer the check with a secret it can no longer find.
///
/// It is a keyed value, so it says nothing: without this server's master key nobody can read the
/// connection or the address out of it, or test a guess of them against it. `callback_url` is the
/// normalized address ([`normalized_callback_url`]). The two uuids have a fixed length and come
/// first, so no two inputs run together.
pub fn subscription_id_for(
    master_key: &str,
    workspace_id: Uuid,
    connection_id: Uuid,
    callback_url: &str,
) -> String {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(master_key.as_bytes())
        .expect("HMAC accepts any key length");
    mac.update(SUBSCRIPTION_ID_DOMAIN);
    mac.update(workspace_id.as_bytes());
    mac.update(connection_id.as_bytes());
    mac.update(callback_url.as_bytes());
    let code = mac.finalize().into_bytes();
    format!("sub_{}", hex::encode(&code[..16]))
}

/// A one-shot verification value (EV3).
pub fn new_challenge() -> String {
    random_token("chl_")
}

/// The `webhook-id` of a verification request.
pub fn new_message_id() -> String {
    random_token("msg_")
}

/// The delivery body. Key set fixed: `eventId`, `name`, `timestamp`, `data`,
/// `cursor`; `data` is `{}` and `cursor` carries no resume marker (always
/// `null`). Built from these two values only — there is no
/// parameter through which a channel, message, person, count, workspace or inbox
/// number could enter.
pub fn event_body(event_id: &str, timestamp: DateTime<Utc>) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "eventId": event_id,
        "name": EVENT_NAME,
        "timestamp": timestamp.to_rfc3339_opts(SecondsFormat::Millis, true),
        "data": {},
        "cursor": serde_json::Value::Null,
    }))
    .expect("JSON value serialization is infallible")
}

/// The verification body (MCP Events: `type = "verification"` and `challenge`).
pub fn verification_body(challenge: &str) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "type": "verification",
        "challenge": challenge,
    }))
    .expect("JSON value serialization is infallible")
}

/// Did the host echo the value? The answer must be a JSON object whose
/// `challenge` string equals ours, compared in constant time.
pub fn verification_echo_matches(response_body: &[u8], challenge: &str) -> bool {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(response_body) else {
        return false;
    };
    let Some(echoed) = value.get("challenge").and_then(serde_json::Value::as_str) else {
        return false;
    };
    constant_time_eq(echoed.as_bytes(), challenge.as_bytes())
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// Seal the host's secret for storage (same AEAD framing and master key as the
/// doorbell, ADR-0171 D1).
pub fn seal_signing_secret(secret: &str, master_key: &str) -> Result<Vec<u8>, DoorbellSealError> {
    seal_doorbell_secret(secret, master_key)
}

pub fn open_signing_secret(sealed: &[u8], master_key: &str) -> Result<Vec<u8>, DoorbellSealError> {
    let secret = open_doorbell_secret(sealed, master_key)?;
    parse_signing_secret(&secret).map_err(|_| DoorbellSealError::MalformedCiphertext)
}

/// The spelling a callback address is stored and matched in (what subscribe
/// stores: [`OutboundUrl::absolute`]). An address that does not parse is kept
/// as given, so it simply matches nothing.
pub fn normalized_callback_url(raw: &str) -> String {
    parse_outbound_url(raw, false)
        .map(|url| url.absolute)
        .unwrap_or_else(|_| raw.to_string())
}

/// The host of a stored callback, for status and audit (never the path).
pub fn callback_host(raw: &str) -> Option<String> {
    parse_outbound_url(raw, false).ok().map(|url| url.host)
}

// ---------------------------------------------------------------------------
// The send decision (EV2 ④, ADR-0171 #6709 증보 결정 1)
// ---------------------------------------------------------------------------

/// Inputs of one claimed subscription.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SendInput {
    /// A new inbox event newer than the subscription's mark exists at all.
    pub new_events: bool,
    /// Among them, delegated work (`agent_job`) or a run notice (`agent_run`).
    pub new_wake_event: bool,
    /// Among them, delegated work specifically (the urgent-gap rule).
    pub new_job_event: bool,
    pub pending_trailing: bool,
    pub window_open: bool,
    pub urgent_gap_open: bool,
    pub sent_last_hour: i64,
    pub sent_last_day: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendDecision {
    /// Send now.
    Send,
    /// A wake inside the open window: remember a trailing send.
    MarkTrailing,
    /// Delegated work inside the urgent gap: decide again next poll.
    Defer,
    /// Only plain messages are new: advance the mark, send nothing.
    AdvanceOnly,
    /// A send is due but a cap is reached: advance the mark, send nothing (the
    /// work stays in the inbox).
    Capped,
    Idle,
}

/// Plain messages never send; delegated work and run notices keep the doorbell's
/// spacing (leading edge, a trailing send at the end of the window, delegated
/// work no closer than the urgent gap); the hourly and daily caps sit in front of
/// every send.
pub fn decide_event_send(input: SendInput) -> SendDecision {
    let due = if input.new_events && input.new_wake_event {
        if input.window_open {
            if input.new_job_event {
                if input.urgent_gap_open {
                    return SendDecision::Defer;
                }
                true
            } else {
                return SendDecision::MarkTrailing;
            }
        } else {
            true
        }
    } else if input.pending_trailing && !input.window_open {
        true
    } else if input.new_events {
        return SendDecision::AdvanceOnly;
    } else {
        return SendDecision::Idle;
    };
    debug_assert!(due);
    if input.sent_last_hour >= SENDS_PER_HOUR || input.sent_last_day >= SENDS_PER_DAY {
        return SendDecision::Capped;
    }
    SendDecision::Send
}

/// One delivery attempt's verdict (EV7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EventAttempt {
    Delivered(u16),
    /// Timeout, transport error, 408, 429, 5xx: try again within the budget.
    Retry(String),
    /// `410`: the host says the subscription is gone. Delete it, never resend.
    Gone,
    /// `413`: never resend.
    TooLarge,
    /// A refused address, a redirect, any other 4xx.
    GiveUp(String),
}

pub fn classify_event_status(status: u16) -> EventAttempt {
    match status {
        200..=299 => EventAttempt::Delivered(status),
        410 => EventAttempt::Gone,
        413 => EventAttempt::TooLarge,
        408 | 429 => EventAttempt::Retry(format!("http_{status}")),
        500..=599 => EventAttempt::Retry(format!("http_{status}")),
        _ => EventAttempt::GiveUp(format!("http_{status}")),
    }
}

/// Exponential backoff between retries.
pub fn event_backoff(attempt: u32) -> std::time::Duration {
    std::time::Duration::from_millis(500 * 2u64.pow(attempt.min(6)))
}

// ---------------------------------------------------------------------------
// SQL — the door (EV1 · EV2 ① · EV8)
// ---------------------------------------------------------------------------

/// The facts the door needs about the caller's own connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DoorFacts {
    pub connection_id: Uuid,
}

/// Is the event door open for this credential? `Some` only when: the token is a
/// live OAuth access credential of an `auth_mode='oauth'` · `active` · proved
/// connection, `agent:inbox:read` is on both the token and the approval, the
/// dedicated agent is an active, unpaused member, and the workspace switch is on.
/// The install switch is the caller's (it must not cost a query when off).
pub async fn door_open_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    token_id: Uuid,
) -> Result<Option<DoorFacts>, DbError> {
    let row = sqlx::query(
        "SELECT hc.id \
           FROM hosted_agent_connection hc \
           JOIN token t ON t.workspace_id = hc.workspace_id AND t.hosted_connection_id = hc.id \
           JOIN member m ON m.workspace_id = hc.workspace_id AND m.id = hc.agent_member_id \
           JOIN agent_profile ap \
             ON ap.workspace_id = hc.workspace_id AND ap.agent_member_id = hc.agent_member_id \
           JOIN agent_port_event_switch sw ON sw.workspace_id = hc.workspace_id \
          WHERE hc.workspace_id = $1 AND hc.agent_member_id = $2 AND t.id = $3 \
            AND hc.auth_mode = 'oauth' AND hc.status = 'active' AND hc.proved_at IS NOT NULL \
            AND t.kind = 'agent_bearer' AND t.credential_class = 'hosted_oauth_access' \
            AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now()) \
            AND t.actor_member_id = hc.agent_member_id \
            AND 'agent:inbox:read' = ANY(t.scopes) \
            AND 'agent:inbox:read' = ANY(hc.approved_scopes) \
            AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
            AND ap.paused = false \
            AND NOT EXISTS ( \
              SELECT 1 FROM team_agent_lifecycle tal \
               WHERE tal.workspace_id = hc.workspace_id \
                 AND tal.agent_member_id = hc.agent_member_id \
                 AND tal.archived_at IS NOT NULL \
            ) \
            AND sw.enabled",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(token_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match row {
        Some(row) => Some(DoorFacts {
            connection_id: row.try_get("id")?,
        }),
        None => None,
    })
}

/// The workspace switch as it is kept: `None` when no admin has ever set it.
pub async fn workspace_switch_row_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Option<bool>, DbError> {
    Ok(
        sqlx::query_scalar("SELECT enabled FROM agent_port_event_switch WHERE workspace_id = $1")
            .bind(workspace_id)
            .fetch_optional(&mut *conn)
            .await?,
    )
}

/// The workspace switch (EV8, P7: off when no row).
pub async fn workspace_switch_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<bool, DbError> {
    Ok(workspace_switch_row_in_tx(conn, workspace_id)
        .await?
        .unwrap_or(false))
}

/// Open the workspace switch if no admin has ever set it (ADR-0162 증보 23 AS2 · AS3). A row is an
/// admin's word, on or off, and stays as it is. Returns whether this call opened the switch.
pub async fn open_unset_workspace_switch_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
) -> Result<bool, DbError> {
    let opened = sqlx::query(
        "INSERT INTO agent_port_event_switch (workspace_id, enabled, updated_by, updated_at) \
         VALUES ($1, true, $2, now()) ON CONFLICT (workspace_id) DO NOTHING",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .execute(&mut *conn)
    .await?;
    Ok(opened.rows_affected() == 1)
}

/// How many connections of the workspace that came by a sign-in are attached now
/// ([`momo_wire::hosted_attached_sql`]): the ones the workspace switch reaches besides one that is
/// still waiting for its approval (ADR-0162 증보 23 AS1).
pub async fn count_attached_sign_ins_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<i64, DbError> {
    Ok(sqlx::query_scalar(concat!(
        "SELECT count(*) FROM hosted_agent_connection hc \
           JOIN token t ON t.workspace_id = hc.workspace_id AND t.id = hc.active_token_id \
          WHERE hc.workspace_id = $1 AND hc.auth_mode = 'oauth' AND ",
        momo_wire::hosted_attached_sql!(),
    ))
    .bind(workspace_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// Set the workspace switch. Turning it off ends every subscription and pending
/// verification of the workspace **in this transaction** (EV6), with one
/// [`AUDIT_ENDED`] line for each connection it ended. Returns
/// `(previous, subscriptions_ended)`; `previous` is `None` when no admin had set it.
pub async fn set_workspace_switch_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    enabled: bool,
    actor_member_id: Uuid,
) -> Result<(Option<bool>, u64), DbError> {
    let previous = workspace_switch_row_in_tx(conn, workspace_id).await?;
    sqlx::query(
        "INSERT INTO agent_port_event_switch (workspace_id, enabled, updated_by, updated_at) \
         VALUES ($1, $2, $3, now()) \
         ON CONFLICT (workspace_id) DO UPDATE SET \
            enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()",
    )
    .bind(workspace_id)
    .bind(enabled)
    .bind(actor_member_id)
    .execute(&mut *conn)
    .await?;
    let mut ended = 0;
    if !enabled {
        let rows = sqlx::query(
            "DELETE FROM agent_port_event_subscription WHERE workspace_id = $1 \
             RETURNING connection_id, callback_host",
        )
        .bind(workspace_id)
        .fetch_all(&mut *conn)
        .await?;
        ended = rows.len() as u64;
        for row in &rows {
            record_end(
                conn,
                workspace_id,
                row.try_get("connection_id")?,
                &row.try_get::<String, _>("callback_host")?,
                EndReason::SwitchOff,
                Some(actor_member_id),
            )
            .await?;
        }
        sqlx::query("DELETE FROM agent_port_event_verification WHERE workspace_id = $1")
            .bind(workspace_id)
            .execute(&mut *conn)
            .await?;
    }
    Ok((previous, ended))
}

/// Does this connection carry a subscription? (EV9, the doorbell side.)
pub async fn has_event_subscription_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, DbError> {
    let found: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM agent_port_event_subscription WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

/// Why a subscription ended without its host asking for it (EV10), as [`AUDIT_ENDED`] says it.
/// A host that unsubscribes and one that answers `410` have lines of their own
/// (`agent_port.events.unsubscribed` · `agent_port.events.gone`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EndReason {
    /// Its lifetime ran out (EV4).
    Expired,
    /// The workspace switch went off (EV8).
    SwitchOff,
    /// A person ended the connection, or its owner left (EV6).
    Disconnected,
    /// The sign-in behind the connection is gone: its host revoked it, a code or a refresh token was
    /// used twice, or a call came in on a credential that no longer stands (EV6).
    GrantRevoked,
}

impl EndReason {
    /// Closed audit token.
    pub fn code(self) -> &'static str {
        match self {
            EndReason::Expired => "expired",
            EndReason::SwitchOff => "switch_off",
            EndReason::Disconnected => "disconnected",
            EndReason::GrantRevoked => "grant_revoked",
        }
    }
}

/// The one line of a subscription that ended (EV10): the host's name and why, nothing else.
pub const AUDIT_ENDED: &str = "agent_port.events.ended";

/// Write [`AUDIT_ENDED`] in the transaction that ended the subscription. `by` is the person whose
/// act it was, when there is one.
async fn record_end(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    callback_host: &str,
    reason: EndReason,
    by: Option<Uuid>,
) -> Result<(), DbError> {
    let mut entry = AuditEntry::new(workspace_id, AUDIT_ENDED)
        .target("hosted_agent_connection", connection_id)
        .with_schema(
            "momo.agent_port.events.ended.v1",
            serde_json::json!({"host": callback_host, "reason": reason.code()}),
        );
    if let Some(member) = by {
        entry = entry.by(member);
    }
    write_audit(conn, &entry).await.map(|_| ())
}

/// End a connection's subscription and pending verification, and say why (EV6 · EV10). Returns
/// whether there was a subscription.
///
/// Called **before** the change that makes the connection ineligible, in the same transaction: that
/// change's trigger would take the row away with no line. Migration 222's triggers stay the rule for
/// every other road, and an ineligible connection never carries a row, so calling this for one is a
/// no-op. The connection is locked first, as every step of a subscribe call locks it.
pub async fn end_event_subscription_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    reason: EndReason,
    by: Option<Uuid>,
) -> Result<bool, DbError> {
    sqlx::query(
        "SELECT 1 FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    let host: Option<String> = sqlx::query_scalar(
        "DELETE FROM agent_port_event_subscription WHERE workspace_id = $1 AND connection_id = $2 \
         RETURNING callback_host",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    sqlx::query(
        "DELETE FROM agent_port_event_verification WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .execute(&mut *conn)
    .await?;
    if let Some(host) = &host {
        record_end(conn, workspace_id, connection_id, host, reason, by).await?;
    }
    Ok(host.is_some())
}

// ---------------------------------------------------------------------------
// SQL — subscribe / unsubscribe (EV3 · EV4 · EV9 · EV10)
// ---------------------------------------------------------------------------

/// EV4 — the lifetime granted for the one the host asked for, in milliseconds. `None` (it named none,
/// or asked for no expiry) gets this server's own. A wish is never refused for its length: it is
/// cut to the two bounds, and the host reads what it got from `refreshBefore`.
pub fn granted_ttl_seconds(requested_ms: Option<u64>) -> i64 {
    // Rounded down, so the grant is not longer than the wish. The quotient always fits.
    requested_ms
        .map_or(SUBSCRIPTION_TTL_SECONDS, |ms| (ms / 1_000) as i64)
        .clamp(SUBSCRIPTION_TTL_FLOOR_SECONDS, SUBSCRIPTION_TTL_SECONDS)
}

/// Attempt kinds in the ledger.
pub const ATTEMPT_SUBSCRIBE: &str = "subscribe";
pub const ATTEMPT_VERIFY: &str = "verify";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BeginSubscribe {
    /// Same address and secret as the live, not suspended subscription: lifetime
    /// extended, no verification needed. A suspended subscription never takes
    /// this path; it goes through a new verification instead.
    Refreshed {
        subscription_id: String,
        expires_at: DateTime<Utc>,
    },
    /// A verification row is waiting for the sender.
    Verifying { verification_id: Uuid },
    /// Subscribe or verification attempts reached the hourly cap.
    AttemptCapped,
    /// Verification failed too often; subscribing is blocked for a while.
    Blocked,
    /// A doorbell is registered on this connection (EV9).
    DoorbellPresent,
    /// The connection vanished or is no longer active under the lock.
    NotActive,
}

/// Count one subscribe attempt (also for refusals before any outbound request) and
/// say whether the hourly subscribe cap was already reached.
///
/// The caller commits this transaction before anything else happens, so a
/// refused or failed attempt still counts (EV3 「성패와 상관없이 센다」).
pub async fn count_subscribe_attempt_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, DbError> {
    // Serialize on the connection row (no outbound request is made while it is held).
    sqlx::query(
        "SELECT 1 FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    let used = attempts_in_last_hour(conn, workspace_id, connection_id, ATTEMPT_SUBSCRIBE).await?;
    record_attempt(conn, workspace_id, connection_id, ATTEMPT_SUBSCRIBE, None).await?;
    Ok(used >= SUBSCRIBE_ATTEMPTS_PER_HOUR)
}

async fn attempts_in_last_hour(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    kind: &str,
) -> Result<i64, DbError> {
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_port_event_attempt \
          WHERE workspace_id = $1 AND connection_id = $2 AND kind = $3 \
            AND attempted_at > now() - interval '1 hour'",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(kind)
    .fetch_one(&mut *conn)
    .await?;
    Ok(count)
}

async fn record_attempt(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    kind: &str,
    ok: Option<bool>,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO agent_port_event_attempt (workspace_id, connection_id, kind, ok, attempted_at) \
         VALUES ($1, $2, $3, $4, now())",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(kind)
    .bind(ok)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "DELETE FROM agent_port_event_attempt \
          WHERE workspace_id = $1 AND connection_id = $2 AND attempted_at < now() - interval '1 day'",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Is subscribing blocked after consecutive verification failures?
async fn verification_blocked(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, DbError> {
    // The last N verification outcomes inside the block window; N failures in a
    // row (no success in between) block until the block window passes.
    let recent: Vec<Option<bool>> = sqlx::query_scalar(
        "SELECT ok FROM agent_port_event_attempt \
          WHERE workspace_id = $1 AND connection_id = $2 AND kind = 'verify' AND ok IS NOT NULL \
            AND attempted_at > now() - ($3::bigint * interval '1 second') \
          ORDER BY attempted_at DESC LIMIT $4",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(VERIFY_BLOCK_SECONDS)
    .bind(VERIFY_FAILURES_BEFORE_BLOCK)
    .fetch_all(&mut *conn)
    .await?;
    Ok(recent.len() as i64 >= VERIFY_FAILURES_BEFORE_BLOCK
        && recent.iter().all(|ok| *ok == Some(false)))
}

/// Second step of a subscribe call, after the address passed [`vet_callback_url`]:
/// under the connection lock, apply the block and the verification cap, refuse
/// a connection with a doorbell, extend an identical live subscription, or queue
/// one verification for the sender. Nothing leaves the process here.
///
/// The id belongs to the connection and the address (EV4). Both event documents fix it by address, and
/// a receiver that has accepted a subscription answers a later check only under the id it already
/// knows: while the row is there (a stopped subscription, one past its end, a changed secret) the id
/// on it is kept, and once it is gone [`subscription_id_for`] gives the same id again.
#[allow(clippy::too_many_arguments)]
pub async fn begin_subscribe_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    callback_url: &str,
    secret: &str,
    master_key: &str,
    ttl_seconds: i64,
) -> Result<BeginSubscribe, DbError> {
    let status: Option<String> = sqlx::query_scalar(
        "SELECT hc.status::text FROM hosted_agent_connection hc \
          WHERE hc.workspace_id = $1 AND hc.id = $2 AND hc.auth_mode = 'oauth' \
            AND NOT EXISTS ( \
              SELECT 1 FROM team_agent_lifecycle tal \
               WHERE tal.workspace_id = hc.workspace_id \
                 AND tal.agent_member_id = hc.agent_member_id \
                 AND tal.archived_at IS NOT NULL \
            ) \
          FOR NO KEY UPDATE OF hc",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    if status.as_deref() != Some("active") {
        return Ok(BeginSubscribe::NotActive);
    }
    let doorbell: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM hosted_agent_doorbell WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    if doorbell.is_some() {
        return Ok(BeginSubscribe::DoorbellPresent);
    }
    if verification_blocked(conn, workspace_id, connection_id).await? {
        return Ok(BeginSubscribe::Blocked);
    }
    // Same address and same secret: extend the lifetime (EV4), no new verification.
    // A subscription past its end is over even while its row waits for the sender's
    // sweep, so it is verified like a new one.
    // A subscription that stopped itself after consecutive delivery failures is
    // never refreshed: it resumes only through a fresh verification round trip
    // (the upsert in `finish_subscribe_in_tx` then clears the stop and the
    // failure count), so a refresh can neither answer "subscribed" for a
    // subscription that sends nothing nor keep a stopped one alive past its
    // lifetime.
    let existing = sqlx::query(
        "SELECT subscription_id, callback_url, secret_sealed, suspended_at IS NOT NULL AS suspended, \
                expires_at <= now() AS expired \
           FROM agent_port_event_subscription \
          WHERE workspace_id = $1 AND connection_id = $2 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    let mut kept_id: Option<String> = None;
    if let Some(existing) = existing {
        let stored_url: String = existing.try_get("callback_url")?;
        let sealed: Vec<u8> = existing.try_get("secret_sealed")?;
        let suspended: bool = existing.try_get("suspended")?;
        let expired: bool = existing.try_get("expired")?;
        let subscription_id: String = existing.try_get("subscription_id")?;
        let same_secret = open_doorbell_secret(&sealed, master_key)
            .map(|stored| constant_time_eq(stored.as_bytes(), secret.as_bytes()))
            .unwrap_or(false);
        if !suspended && !expired && stored_url == callback_url && same_secret {
            let expires_at: DateTime<Utc> = sqlx::query_scalar(
                "UPDATE agent_port_event_subscription \
                    SET expires_at = now() + ($3::bigint * interval '1 second'), updated_at = now() \
                  WHERE workspace_id = $1 AND connection_id = $2 RETURNING expires_at",
            )
            .bind(workspace_id)
            .bind(connection_id)
            .bind(ttl_seconds)
            .fetch_one(&mut *conn)
            .await?;
            return Ok(BeginSubscribe::Refreshed {
                subscription_id,
                expires_at,
            });
        }
        kept_id = (stored_url == callback_url).then_some(subscription_id);
    }
    let used = attempts_in_last_hour(conn, workspace_id, connection_id, ATTEMPT_VERIFY).await?;
    if used >= VERIFY_ATTEMPTS_PER_HOUR {
        return Ok(BeginSubscribe::AttemptCapped);
    }
    let sealed = match seal_signing_secret(secret, master_key) {
        Ok(sealed) => sealed,
        // The caller parsed the secret first; a seal failure is a server fault.
        Err(_) => {
            return Err(DbError::from(sqlx::Error::Protocol(
                "secret seal failed".into(),
            )))
        }
    };
    // One pending verification per connection: a newer call replaces an older one.
    sqlx::query(
        "DELETE FROM agent_port_event_verification WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .execute(&mut *conn)
    .await?;
    let verification_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_port_event_verification \
           (id, workspace_id, connection_id, subscription_id, callback_url, secret_sealed, \
            challenge, ttl_seconds, state, deadline_at, created_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', \
                 now() + ($9::bigint * interval '1 second'), now())",
    )
    .bind(verification_id)
    .bind(workspace_id)
    .bind(connection_id)
    .bind(kept_id.unwrap_or_else(|| {
        subscription_id_for(master_key, workspace_id, connection_id, callback_url)
    }))
    .bind(callback_url)
    .bind(sealed)
    .bind(new_challenge())
    .bind(ttl_seconds)
    .bind(VERIFY_DEADLINE_SECONDS)
    .execute(&mut *conn)
    .await?;
    // Counted when queued, whatever the outcome (EV3).
    record_attempt(conn, workspace_id, connection_id, ATTEMPT_VERIFY, None).await?;
    Ok(BeginSubscribe::Verifying { verification_id })
}

/// A verification as the waiting subscribe call sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerificationState {
    Pending,
    Verified,
    Failed(String),
    /// The row is gone (a newer call replaced it, or teardown ended it).
    Missing,
}

pub async fn verification_state_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    verification_id: Uuid,
) -> Result<VerificationState, DbError> {
    let row = sqlx::query(
        "SELECT state, failure, deadline_at < now() AS overdue FROM agent_port_event_verification \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(verification_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(VerificationState::Missing);
    };
    let state: String = row.try_get("state")?;
    let overdue: bool = row.try_get("overdue")?;
    Ok(match state.as_str() {
        "verified" => VerificationState::Verified,
        "failed" => VerificationState::Failed(
            row.try_get::<Option<String>, _>("failure")?
                .unwrap_or_else(|| "challenge_failed".into()),
        ),
        _ if overdue => VerificationState::Failed("timeout".into()),
        _ => VerificationState::Pending,
    })
}

/// The finished subscription as the host sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Subscribed {
    pub subscription_id: String,
    pub expires_at: DateTime<Utc>,
}

/// Turn a verified row into the connection's one subscription (upsert, EV2 ④),
/// or record a failed verification. The caller re-checked the door in this same
/// transaction.
///
/// The connection is locked first, as in every step before this one and on every road that ends it
/// ([`end_event_subscription_in_tx`]). Whichever is second waits: a road that ended the connection took
/// the verification with it, so nothing is made here, and this step cannot hold the verification
/// while such a road, and the revocation in it, waits for that row.
pub async fn finish_subscribe_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    verification_id: Uuid,
    verified: bool,
) -> Result<Option<Subscribed>, DbError> {
    sqlx::query(
        "SELECT 1 FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    let row = sqlx::query(
        "DELETE FROM agent_port_event_verification \
          WHERE workspace_id = $1 AND connection_id = $2 AND id = $3 \
        RETURNING subscription_id, callback_url, secret_sealed, ttl_seconds",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(verification_id)
    .fetch_optional(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE agent_port_event_attempt SET ok = $4 \
          WHERE workspace_id = $1 AND connection_id = $2 AND kind = 'verify' AND ok IS NULL \
            AND attempted_at = (SELECT max(attempted_at) FROM agent_port_event_attempt \
                                 WHERE workspace_id = $1 AND connection_id = $2 \
                                   AND kind = 'verify' AND ok IS NULL) \
            AND $3::uuid IS NOT NULL",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(verification_id)
    .bind(verified)
    .execute(&mut *conn)
    .await?;
    let (Some(row), true) = (row, verified) else {
        return Ok(None);
    };
    let subscription_id: String = row.try_get("subscription_id")?;
    let callback_url: String = row.try_get("callback_url")?;
    let secret_sealed: Vec<u8> = row.try_get("secret_sealed")?;
    let ttl_seconds: i64 = row.try_get("ttl_seconds")?;
    let current_seq: i64 = sqlx::query_scalar(
        "SELECT COALESCE((SELECT last_seq FROM hosted_agent_inbox_counter \
                           WHERE workspace_id = $1 AND connection_id = $2), 0)",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_one(&mut *conn)
    .await?;
    // The row this one takes the place of may be past its end and only waiting for the sweep. It ended
    // all the same (EV4), so its line is written here, where the sweep will no longer find it.
    let expired: Option<String> = sqlx::query_scalar(
        "SELECT callback_host FROM agent_port_event_subscription \
          WHERE workspace_id = $1 AND connection_id = $2 AND expires_at <= now() FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(host) = &expired {
        let reason = EndReason::Expired;
        record_end(conn, workspace_id, connection_id, host, reason, None).await?;
    }
    let host = callback_host(&callback_url).unwrap_or_default();
    let saved = sqlx::query(
        "INSERT INTO agent_port_event_subscription \
           (workspace_id, connection_id, subscription_id, callback_url, callback_host, \
            secret_sealed, expires_at, last_seen_inbox_seq, created_at, updated_at) \
         VALUES ($1, $2, $3, $4, $5, $6, now() + ($7::bigint * interval '1 second'), $8, now(), now()) \
         ON CONFLICT (connection_id) DO UPDATE SET \
            subscription_id = EXCLUDED.subscription_id, \
            callback_url = EXCLUDED.callback_url, \
            callback_host = EXCLUDED.callback_host, \
            secret_sealed = EXCLUDED.secret_sealed, \
            expires_at = EXCLUDED.expires_at, \
            consecutive_failures = 0, suspended_at = NULL, \
            updated_at = now() \
         RETURNING subscription_id, expires_at",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(&subscription_id)
    .bind(&callback_url)
    .bind(&host)
    .bind(secret_sealed)
    .bind(ttl_seconds)
    .bind(current_seq)
    .fetch_one(&mut *conn)
    .await?;
    Ok(Some(Subscribed {
        subscription_id: saved.try_get("subscription_id")?,
        expires_at: saved.try_get("expires_at")?,
    }))
}

/// `events/unsubscribe` — idempotent. Matches the connection's subscription by
/// its callback address (the MCP Events page sends no subscription id). The
/// address is compared in the same normalized spelling subscribe stores.
pub async fn unsubscribe_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    callback_url: &str,
) -> Result<Option<String>, DbError> {
    let callback_url = normalized_callback_url(callback_url);
    let host: Option<String> = sqlx::query_scalar(
        "DELETE FROM agent_port_event_subscription \
          WHERE workspace_id = $1 AND connection_id = $2 AND callback_url = $3 \
        RETURNING callback_host",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(callback_url)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(host)
}

/// Hold the connection's subscription, if it sends: neither stopped nor past its end. The sender, the end of a delivery and
/// every road that ends a subscription write on this row without holding the connection, so what is read of it before
/// ([`event_caps_free_at_in_tx`]) and what is asked of it after ([`rearm_event_signal_in_tx`]) only go together under this lock.
/// After the connection, as in [`begin_subscribe_in_tx`]. `false`: there is none.
pub async fn hold_sending_subscription_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, DbError> {
    let held: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM agent_port_event_subscription \
          WHERE workspace_id = $1 AND connection_id = $2 \
            AND suspended_at IS NULL AND expires_at > clock_timestamp() FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(held.is_some())
}

/// A person calls the agent again (ADR-0162 증보 27): have the sender send this subscription's signal on its next drain, whatever
/// window is open, as [`crate::rearm_doorbell_in_tx`] does for a doorbell. The caps of EV2 ④ stay in front of it
/// ([`event_caps_free_at_in_tx`]). The caller holds it ([`hold_sending_subscription_in_tx`]). `false`: there is no subscription
/// that sends, and nothing was asked of anybody.
pub async fn rearm_event_signal_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, DbError> {
    let rearmed = sqlx::query(
        "UPDATE agent_port_event_subscription \
            SET pending_trailing = true, window_started_at = NULL, updated_at = now() \
          WHERE workspace_id = $1 AND connection_id = $2 \
            AND suspended_at IS NULL AND expires_at > clock_timestamp()",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .execute(&mut *conn)
    .await?;
    Ok(rearmed.rows_affected() > 0)
}

/// Of `connections`, the ones whose subscription has sent as much as the caps allow, and when the next signal may go
/// ([`decide_event_send`]). A signal asked for before then would be dropped by the sender. `coming`: that many more are about to
/// be sent.
pub async fn event_caps_free_at_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connections: &[Uuid],
    coming: i64,
) -> Result<std::collections::HashMap<Uuid, DateTime<Utc>>, DbError> {
    if connections.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    // The last but (cap - 1) of the sends still counts until its hour, or its day, is over.
    let rows: Vec<(Uuid, DateTime<Utc>)> = sqlx::query_as(
        "SELECT capped.id, capped.until FROM ( \
           SELECT s.connection_id AS id, GREATEST( \
                    (SELECT t + interval '1 hour' FROM unnest(s.recent_sent_at) t ORDER BY t DESC OFFSET $3 LIMIT 1), \
                    (SELECT t + interval '1 day' FROM unnest(s.recent_sent_at) t ORDER BY t DESC OFFSET $4 LIMIT 1) \
                  ) AS until \
             FROM agent_port_event_subscription s \
            WHERE s.workspace_id = $1 AND s.connection_id = ANY($2)) capped \
          WHERE capped.until > clock_timestamp()",
    )
    .bind(workspace_id)
    .bind(connections)
    .bind(SENDS_PER_HOUR - 1 - coming)
    .bind(SENDS_PER_DAY - 1 - coming)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// Signal status for the connection detail read (EV10). Host only, never the
/// path, never the secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventSignalStatus {
    pub subscribed: bool,
    pub callback_host: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
    pub last_sent_at: Option<DateTime<Utc>>,
    pub last_result: Option<String>,
    pub sent_today: i64,
    pub daily_cap: i64,
    pub hourly_cap: i64,
    pub suspended: bool,
}

pub async fn load_event_signal_status_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<EventSignalStatus, DbError> {
    let row = sqlx::query(
        "SELECT callback_host, expires_at, last_sent_at, last_result, suspended_at IS NOT NULL AS suspended, \
                (SELECT count(*) FROM unnest(recent_sent_at) s WHERE s > now() - interval '1 day') AS sent_today \
           FROM agent_port_event_subscription WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match row {
        None => EventSignalStatus {
            subscribed: false,
            callback_host: None,
            expires_at: None,
            last_sent_at: None,
            last_result: None,
            sent_today: 0,
            daily_cap: SENDS_PER_DAY,
            hourly_cap: SENDS_PER_HOUR,
            suspended: false,
        },
        Some(row) => EventSignalStatus {
            subscribed: true,
            callback_host: row.try_get("callback_host")?,
            expires_at: row.try_get("expires_at")?,
            last_sent_at: row.try_get("last_sent_at")?,
            last_result: row.try_get("last_result")?,
            sent_today: row.try_get("sent_today")?,
            daily_cap: SENDS_PER_DAY,
            hourly_cap: SENDS_PER_HOUR,
            suspended: row.try_get("suspended")?,
        },
    })
}

// ---------------------------------------------------------------------------
// SQL — the sender (BYPASSRLS drain; every row re-bound to its workspace)
// ---------------------------------------------------------------------------

/// A verification the sender must perform.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerificationClaim {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub connection_id: Uuid,
    pub subscription_id: String,
    pub callback_url: String,
    pub secret_sealed: Vec<u8>,
    pub challenge: String,
}

/// Claim pending, not-overdue verifications (marks them `sending` so a second
/// sender does not repeat the request).
pub async fn claim_verifications(
    conn: &mut PgConnection,
    batch_size: i64,
) -> Result<Vec<VerificationClaim>, DbError> {
    let rows = sqlx::query(
        "UPDATE agent_port_event_verification v SET state = 'sending' \
          WHERE v.id IN (SELECT v2.id FROM agent_port_event_verification v2 \
                           JOIN hosted_agent_connection hc \
                             ON hc.workspace_id = v2.workspace_id AND hc.id = v2.connection_id \
                          WHERE v2.state = 'pending' AND v2.deadline_at > now() \
                            AND NOT EXISTS ( \
                              SELECT 1 FROM team_agent_lifecycle tal \
                               WHERE tal.workspace_id = hc.workspace_id \
                                 AND tal.agent_member_id = hc.agent_member_id \
                                 AND tal.archived_at IS NOT NULL \
                            ) \
                          ORDER BY v2.created_at FOR UPDATE OF v2 SKIP LOCKED LIMIT $1) \
        RETURNING v.id, v.workspace_id, v.connection_id, v.subscription_id, v.callback_url, \
                  v.secret_sealed, v.challenge",
    )
    .bind(batch_size)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        out.push(VerificationClaim {
            id: row.try_get("id")?,
            workspace_id: row.try_get("workspace_id")?,
            connection_id: row.try_get("connection_id")?,
            subscription_id: row.try_get("subscription_id")?,
            callback_url: row.try_get("callback_url")?,
            secret_sealed: row.try_get("secret_sealed")?,
            challenge: row.try_get("challenge")?,
        });
    }
    Ok(out)
}

/// Record the verification outcome (`failure` is a closed token, never a body).
pub async fn record_verification_result(
    conn: &mut PgConnection,
    verification_id: Uuid,
    verified: bool,
    failure: Option<&str>,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE agent_port_event_verification SET state = $2, failure = $3 \
          WHERE id = $1 AND state = 'sending'",
    )
    .bind(verification_id)
    .bind(if verified { "verified" } else { "failed" })
    .bind(failure)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// One claimed subscription with the facts the send decision needs. Only rows
/// whose connection is **still live under every EV2 ① condition** are claimed:
/// the send-time re-check of EV6 「보낼 때마다 연결이 살아 있는지 다시 봐요」.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventClaim {
    pub workspace_id: Uuid,
    pub connection_id: Uuid,
    pub subscription_id: String,
    pub callback_url: String,
    pub secret_sealed: Vec<u8>,
    pub last_seen_inbox_seq: i64,
    pub inbox_last_seq: i64,
    pub pending_trailing: bool,
    pub window_started_at: Option<DateTime<Utc>>,
    pub has_new_wake: bool,
    pub has_new_job: bool,
    pub sent_last_hour: i64,
    pub sent_last_day: i64,
}

/// The liveness predicate shared by the claim (aliases: `s` subscription, `hc`).
/// A live OAuth **refresh** credential stands for the grant: an access token
/// lapsing between refreshes is normal for an idle host and must not stop the
/// signal, while a revoked grant must.
const LIVE_CONNECTION_SQL: &str = "hc.auth_mode = 'oauth' AND hc.status = 'active' \
    AND hc.proved_at IS NOT NULL \
    AND 'agent:inbox:read' = ANY(hc.approved_scopes) \
    AND EXISTS (SELECT 1 FROM token rt \
                 WHERE rt.workspace_id = hc.workspace_id AND rt.hosted_connection_id = hc.id \
                   AND rt.credential_class = 'hosted_oauth_refresh' AND rt.revoked_at IS NULL \
                   AND (rt.expires_at IS NULL OR rt.expires_at > now()) \
                   AND 'agent:inbox:read' = ANY(rt.scopes)) \
    AND EXISTS (SELECT 1 FROM member m JOIN agent_profile ap \
                    ON ap.workspace_id = m.workspace_id AND ap.agent_member_id = m.id \
                 WHERE m.workspace_id = hc.workspace_id AND m.id = hc.agent_member_id \
                   AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
                   AND ap.paused = false) \
    AND NOT EXISTS (SELECT 1 FROM team_agent_lifecycle tal \
                     WHERE tal.workspace_id = hc.workspace_id \
                       AND tal.agent_member_id = hc.agent_member_id \
                       AND tal.archived_at IS NOT NULL) \
    AND EXISTS (SELECT 1 FROM agent_port_event_switch sw \
                 WHERE sw.workspace_id = hc.workspace_id AND sw.enabled) \
    AND NOT EXISTS (SELECT 1 FROM hosted_agent_doorbell d \
                     WHERE d.workspace_id = hc.workspace_id AND d.connection_id = hc.id) \
    AND s.expires_at > now() AND s.suspended_at IS NULL";

/// Claim subscriptions with new inbox events or a due trailing send.
///
/// A connection whose verification is under way is left alone until the verdict is written, or until
/// its deadline: its host may already hold the next secret under the same id, and a signal signed
/// with the old one would be refused with its read mark spent (EV4). The mark does not move
/// meanwhile, so the wake leaves on a later pass with the secret the subscription then has.
pub async fn claim_event_batch(
    conn: &mut PgConnection,
    batch_size: i64,
    cooldown_ms: i64,
) -> Result<Vec<EventClaim>, DbError> {
    let sql = format!(
        "WITH claimed AS ( \
             SELECT s.connection_id FROM agent_port_event_subscription s \
               JOIN hosted_agent_connection hc \
                 ON hc.workspace_id = s.workspace_id AND hc.id = s.connection_id \
               LEFT JOIN hosted_agent_inbox_counter c \
                 ON c.workspace_id = s.workspace_id AND c.connection_id = s.connection_id \
              WHERE {LIVE_CONNECTION_SQL} \
                AND NOT EXISTS (SELECT 1 FROM agent_port_event_verification v \
                                 WHERE v.workspace_id = s.workspace_id \
                                   AND v.connection_id = s.connection_id \
                                   AND v.deadline_at > now()) \
                AND ( COALESCE(c.last_seq, 0) > s.last_seen_inbox_seq \
                   OR (s.pending_trailing AND (s.window_started_at IS NULL \
                       OR s.window_started_at <= now() - ($2::bigint * interval '1 millisecond'))) ) \
              ORDER BY s.connection_id FOR UPDATE OF s SKIP LOCKED LIMIT $1) \
         SELECT s.workspace_id, s.connection_id, s.subscription_id, s.callback_url, s.secret_sealed, \
                s.last_seen_inbox_seq, s.pending_trailing, s.window_started_at, \
                COALESCE(c.last_seq, 0) AS inbox_last_seq, \
                EXISTS (SELECT 1 FROM hosted_agent_inbox_event e \
                         WHERE e.workspace_id = s.workspace_id AND e.connection_id = s.connection_id \
                           AND e.inbox_seq > s.last_seen_inbox_seq \
                           AND e.event_kind IN ('agent_job', 'agent_run')) AS has_new_wake, \
                EXISTS (SELECT 1 FROM hosted_agent_inbox_event e \
                         WHERE e.workspace_id = s.workspace_id AND e.connection_id = s.connection_id \
                           AND e.inbox_seq > s.last_seen_inbox_seq \
                           AND e.event_kind = 'agent_job') AS has_new_job, \
                (SELECT count(*) FROM unnest(s.recent_sent_at) t WHERE t > now() - interval '1 hour') AS sent_last_hour, \
                (SELECT count(*) FROM unnest(s.recent_sent_at) t WHERE t > now() - interval '1 day') AS sent_last_day \
           FROM agent_port_event_subscription s JOIN claimed x ON x.connection_id = s.connection_id \
           LEFT JOIN hosted_agent_inbox_counter c \
             ON c.workspace_id = s.workspace_id AND c.connection_id = s.connection_id"
    );
    let rows = sqlx::query(&sql)
        .bind(batch_size)
        .bind(cooldown_ms)
        .fetch_all(&mut *conn)
        .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        out.push(EventClaim {
            workspace_id: row.try_get("workspace_id")?,
            connection_id: row.try_get("connection_id")?,
            subscription_id: row.try_get("subscription_id")?,
            callback_url: row.try_get("callback_url")?,
            secret_sealed: row.try_get("secret_sealed")?,
            last_seen_inbox_seq: row.try_get("last_seen_inbox_seq")?,
            inbox_last_seq: row.try_get("inbox_last_seq")?,
            pending_trailing: row.try_get("pending_trailing")?,
            window_started_at: row.try_get("window_started_at")?,
            has_new_wake: row.try_get("has_new_wake")?,
            has_new_job: row.try_get("has_new_job")?,
            sent_last_hour: row.try_get("sent_last_hour")?,
            sent_last_day: row.try_get("sent_last_day")?,
        });
    }
    Ok(out)
}

/// Is the connection still live right now, with the secret the claim read? (Re-read
/// immediately before each outbound request, outside the claim transaction.)
///
/// The id alone does not tell: a changed secret keeps it (EV4). The sealed value does, because every
/// verification seals anew and a refresh leaves it as it is.
pub async fn subscription_still_live(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    subscription_id: &str,
    secret_sealed: &[u8],
) -> Result<bool, DbError> {
    let sql = format!(
        "SELECT 1 FROM agent_port_event_subscription s \
           JOIN hosted_agent_connection hc ON hc.workspace_id = s.workspace_id AND hc.id = s.connection_id \
          WHERE s.workspace_id = $1 AND s.connection_id = $2 AND s.subscription_id = $3 \
            AND s.secret_sealed = $4 \
            AND {LIVE_CONNECTION_SQL}"
    );
    let found: Option<i32> = sqlx::query_scalar(&sql)
        .bind(workspace_id)
        .bind(connection_id)
        .bind(subscription_id)
        .bind(secret_sealed)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(found.is_some())
}

/// Apply a non-send decision: advance the mark (plain messages, cap) or mark a
/// trailing send.
pub async fn settle_without_send_in_tx(
    conn: &mut PgConnection,
    claim: &EventClaim,
    decision: SendDecision,
) -> Result<(), DbError> {
    let (pending, result) = match decision {
        SendDecision::MarkTrailing => (Some(true), None),
        SendDecision::AdvanceOnly => (None, None),
        SendDecision::Capped => (Some(false), Some("capped")),
        _ => return Ok(()),
    };
    sqlx::query(
        "UPDATE agent_port_event_subscription \
            SET last_seen_inbox_seq = GREATEST(last_seen_inbox_seq, $3), \
                pending_trailing = COALESCE($4, pending_trailing), \
                last_result = COALESCE($5, last_result), \
                updated_at = now() \
          WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(claim.workspace_id)
    .bind(claim.connection_id)
    .bind(claim.inbox_last_seq)
    .bind(pending)
    .bind(result)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Consume the wake and open the window **before** the HTTP hop, counting the
/// send against the hourly and daily caps.
pub async fn consume_for_send_in_tx(
    conn: &mut PgConnection,
    claim: &EventClaim,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE agent_port_event_subscription \
            SET last_seen_inbox_seq = GREATEST(last_seen_inbox_seq, $3), \
                pending_trailing = false, window_started_at = now(), \
                recent_sent_at = array_append( \
                    ARRAY(SELECT t FROM unnest(recent_sent_at) t WHERE t > now() - interval '1 day'), now()), \
                updated_at = now() \
          WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(claim.workspace_id)
    .bind(claim.connection_id)
    .bind(claim.inbox_last_seq)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// What a finished delivery did to the subscription row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryEffect {
    /// Delivered: failures reset.
    Delivered,
    /// Failed (retries spent, 413, refused address): one more consecutive
    /// failure; at the threshold the subscription suspends itself.
    Failed,
    /// `410`: the row is deleted.
    Gone,
}

/// Record what became of `claim`'s delivery, unless the subscription's secret has changed since it was
/// claimed: the answer to the old signature says nothing about the changed subscription (see
/// [`subscription_still_live`]). Returns `true` when this write suspended the subscription.
pub async fn record_event_delivery(
    conn: &mut PgConnection,
    claim: &EventClaim,
    result: &str,
    effect: DeliveryEffect,
) -> Result<bool, DbError> {
    match effect {
        DeliveryEffect::Gone => {
            sqlx::query(
                "DELETE FROM agent_port_event_subscription \
                  WHERE workspace_id = $1 AND connection_id = $2 AND subscription_id = $3 \
                    AND secret_sealed = $4",
            )
            .bind(claim.workspace_id)
            .bind(claim.connection_id)
            .bind(&claim.subscription_id)
            .bind(&claim.secret_sealed)
            .execute(&mut *conn)
            .await?;
            Ok(false)
        }
        DeliveryEffect::Delivered => {
            sqlx::query(
                "UPDATE agent_port_event_subscription \
                    SET last_sent_at = now(), last_result = $5, consecutive_failures = 0, updated_at = now() \
                  WHERE workspace_id = $1 AND connection_id = $2 AND subscription_id = $3 \
                    AND secret_sealed = $4",
            )
            .bind(claim.workspace_id)
            .bind(claim.connection_id)
            .bind(&claim.subscription_id)
            .bind(&claim.secret_sealed)
            .bind(result)
            .execute(&mut *conn)
            .await?;
            Ok(false)
        }
        DeliveryEffect::Failed => {
            let suspended: Option<bool> = sqlx::query_scalar(
                "UPDATE agent_port_event_subscription \
                    SET last_sent_at = now(), last_result = $5, \
                        consecutive_failures = consecutive_failures + 1, \
                        suspended_at = CASE WHEN consecutive_failures + 1 >= $6 \
                                            THEN COALESCE(suspended_at, now()) ELSE suspended_at END, \
                        updated_at = now() \
                  WHERE workspace_id = $1 AND connection_id = $2 AND subscription_id = $3 \
                    AND secret_sealed = $4 \
                RETURNING suspended_at IS NOT NULL",
            )
            .bind(claim.workspace_id)
            .bind(claim.connection_id)
            .bind(&claim.subscription_id)
            .bind(&claim.secret_sealed)
            .bind(result)
            .bind(SUSPEND_AFTER_CONSECUTIVE_FAILURES)
            .fetch_optional(&mut *conn)
            .await?;
            Ok(suspended.unwrap_or(false))
        }
    }
}

/// Subscriptions past their lifetime end by themselves (EV4), each with one [`AUDIT_ENDED`] line.
/// The caller holds a transaction, so no row goes without its line.
pub async fn delete_expired_subscriptions(conn: &mut PgConnection) -> Result<u64, DbError> {
    let rows = sqlx::query(
        "DELETE FROM agent_port_event_subscription WHERE expires_at <= now() \
         RETURNING workspace_id, connection_id, callback_host",
    )
    .fetch_all(&mut *conn)
    .await?;
    for row in &rows {
        record_end(
            conn,
            row.try_get("workspace_id")?,
            row.try_get("connection_id")?,
            &row.try_get::<String, _>("callback_host")?,
            EndReason::Expired,
            None,
        )
        .await?;
    }
    let ended = rows.len() as u64;
    sqlx::query(
        "DELETE FROM agent_port_event_verification WHERE deadline_at < now() - interval '1 hour'",
    )
    .execute(&mut *conn)
    .await?;
    Ok(ended)
}

#[cfg(test)]
mod tests;
