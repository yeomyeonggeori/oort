//! `event_subscription` — every statement, in one place.
//!
//! Ports Swift `Routes/EventSubscriptionRoutes.swift` (the four management
//! operations) and the subscription half of `relay/OutboxRelay/.../RelayService.swift`
//! (the delivery-time read, the failure ledger, the auto-disable).
//!
//! ## The three boundaries migration 033 and #6690 draw, restated here so a caller cannot miss them
//!
//! 1. **Scope is the workspace or selected live public channels (#6690, #7719).**
//!    `enqueue_event_subscription_delivery` gates every delivery through
//!    `event_subscription_delivery_eligible` (live public channel only — no private
//!    channels, 1:1 DMs, group DMs, archived channels, or connector-marked messages)
//!    and `event_subscription_scope_allows` (workspace or selected `channel_ids`).
//!    The sender re-checks both DB predicates right before HTTP egress
//!    ([`is_delivery_eligible`]).
//! 2. **The payload leaves the workspace.** The mention and approval projections
//!    carry `body` — the message text — to a third-party address. That is
//!    ADR-0150 / #1204 territory and the reason [`record_delivery_audit`] exists.
//! 3. **The signing secret is answered once.** The row stores `secret_ref`,
//!    which is derivation material and not a secret; the secret itself is
//!    computed on demand and never selected, stored or logged. No function here
//!    returns `secret_ref` to a route — [`load_delivery_target`] hands it only
//!    to the sender, which needs it to sign.

use chrono::{DateTime, Utc};
use momo_db::DbError;
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// New opt-in channel-post event kind (#7720, ADR-0233 D2 · D3).
pub const MESSAGE_CREATED_EVENT_KIND: &str = "message.created";
/// New opt-in approval-resolution event kind (#7734, ADR-0233 D2 · D3).
pub const APPROVAL_RESOLVED_EVENT_KIND: &str = "approval.resolved";
/// New opt-in auto-disable notification event kind (#7734, ADR-0233 D2 · D7).
pub const SUBSCRIPTION_DISABLED_EVENT_KIND: &str = "subscription.disabled";

/// Server-only `props.kind` for private-channel subscription notices (#7732, ADR-0233 D4).
pub const EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND: &str = "event_subscription_channel_notice";

/// The closed set `event_subscription_event_kinds_ck` accepts, in the order the
/// panel offers them.
pub const EVENT_KINDS: [&str; 6] = [
    "mention",
    "approval_request",
    "work.status_changed",
    MESSAGE_CREATED_EVENT_KIND,
    APPROVAL_RESOLVED_EVENT_KIND,
    SUBSCRIPTION_DISABLED_EVENT_KIND,
];

/// The closed set `event_subscription_format_ck` accepts (ADR-0233 D9 / #6714).
pub const SUBSCRIPTION_FORMATS: [&str; 3] = ["oort", "slack", "discord"];

/// Closed `disabled_reason` written when Slack/Discord signals that the
/// webhook endpoint no longer exists (`404`/`410`/`no_service` family).
pub const DISABLED_REASON_DESTINATION_GONE: &str = "destination_gone";
/// Closed `disabled_reason` written when a private-channel subscription has
/// zero active human workspace owners/admins left in that channel (#7733, ADR-0233 D4).
pub const DISABLED_REASON_NO_CHANNEL_ADMIN: &str = "no_channel_admin";
/// Admin inbox notice kind when a subscription creator loses admin/channel standing (#7733).
pub const NOTICE_KIND_ORPHANED: &str = "orphaned";
/// Admin inbox notice kind when a private-channel subscription auto-pauses with 0 channel admins (#7733).
pub const NOTICE_KIND_AUTO_PAUSED_NO_CHANNEL_ADMIN: &str = "auto_paused_no_channel_admin";
pub const MAX_SUBSCRIPTIONS_PER_WORKSPACE: i64 = 20;
pub const MAX_SUBSCRIPTION_CHANNELS: usize = 20;

pub fn channel_subscriptions_enabled() -> bool {
    std::env::var("MOMO_EVENT_SUBSCRIPTION_CHANNEL_SCOPE_ENABLED")
        .ok()
        .as_deref()
        .map(str::trim)
        == Some("true")
}

pub fn validated_channel_ids(raw: &[String]) -> Option<Vec<Uuid>> {
    let mut ids: Vec<Uuid> = raw
        .iter()
        .map(|s| Uuid::parse_str(s).ok())
        .collect::<Option<_>>()?;
    ids.sort();
    ids.dedup();
    (!ids.is_empty() && ids.len() <= MAX_SUBSCRIPTION_CHANNELS).then_some(ids)
}

/// Outbound delivery format for an event subscription (ADR-0233 D9 / #6714).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SubscriptionFormat {
    #[default]
    Oort,
    Slack,
    Discord,
}

impl SubscriptionFormat {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "oort" => Some(Self::Oort),
            "slack" => Some(Self::Slack),
            "discord" => Some(Self::Discord),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Oort => "oort",
            Self::Slack => "slack",
            Self::Discord => "discord",
        }
    }

    /// True when the destination URL is an unsigned bearer secret that must be
    /// AEAD-sealed at rest and masked on every management/audit/log surface.
    pub fn seals_url(self) -> bool {
        matches!(self, Self::Slack | Self::Discord)
    }
}

impl std::fmt::Display for SubscriptionFormat {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Destination payload accepted by [`create_subscription`], split by storage
/// contract so a `slack`/`discord` row can never accidentally write plaintext
/// into `url` or mint a signing `secret_ref`.
#[derive(Debug, Clone, Copy)]
pub enum SubscriptionDestination<'a> {
    Oort {
        url: &'a str,
        secret_ref: &'a str,
    },
    Sealed {
        format: SubscriptionFormat,
        url_sealed: &'a [u8],
        url_masked: &'a str,
    },
}

/// Destination update payload for [`update_subscription`].
#[derive(Debug, Clone, Copy)]
pub enum UpdateDestination<'a> {
    Oort {
        url: &'a str,
    },
    Sealed {
        url_sealed: &'a [u8],
        url_masked: &'a str,
    },
}

/// One accepted event kind. A newtype over the wire token rather than an enum
/// with a `From<&str>`, because the DB constraint — not this crate — is the
/// authority, and a value that survived [`EventKind::parse`] is one the
/// constraint will also accept.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct EventKind(String);

impl EventKind {
    pub fn parse(raw: &str) -> Option<EventKind> {
        EVENT_KINDS
            .iter()
            .find(|kind| **kind == raw)
            .map(|kind| EventKind((*kind).to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Validate a caller's `eventKinds`: de-duplicated, sorted, non-empty, and every
/// member known.
///
/// Sorting is Swift's (`Array(Set(raw)).sorted()`) and is kept because the list
/// is echoed back on every read: an unsorted round-trip would make two identical
/// subscriptions look different in the panel.
pub fn validated_kinds(raw: &[String]) -> Option<Vec<String>> {
    let mut kinds: Vec<String> = raw
        .iter()
        .map(|value| EventKind::parse(value).map(|kind| kind.0))
        .collect::<Option<Vec<_>>>()?;
    kinds.sort();
    kinds.dedup();
    if kinds.is_empty() || kinds.len() > EVENT_KINDS.len() {
        return None;
    }
    Some(kinds)
}

/// One subscription as every read returns it. **There is no `secret_ref` and
/// no `url_sealed` field**: a struct that cannot hold derivation material or
/// sealed destination URLs is one fewer place either can be serialized from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubscriptionRow {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub format: SubscriptionFormat,
    pub channel_ids: Vec<Uuid>,
    /// Single private channel explicitly approved while private (#7732).
    pub approved_private_channel_id: Option<Uuid>,
    /// Plaintext URL for `oort` format; `None` for `slack`/`discord`.
    pub url: Option<String>,
    /// Masked host + last 4 chars for `slack`/`discord`; `None` for `oort`.
    pub url_masked: Option<String>,
    pub event_kinds: Vec<String>,
    pub include_body: bool,
    pub enabled: bool,
    pub delivery_failure_count: i32,
    pub disabled_at: Option<DateTime<Utc>>,
    pub disabled_reason: Option<String>,
    pub created_by: Uuid,
    pub updated_by: Uuid,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl SubscriptionRow {
    pub fn scope(&self) -> &'static str {
        if self.channel_ids.is_empty() {
            "workspace"
        } else {
            "channels"
        }
    }

    /// Non-secret destination for API responses and display: the plaintext URL
    /// for `oort`, or `host/••••XXXX` for `slack`/`discord`.
    pub fn display_url(&self) -> String {
        match self.format {
            SubscriptionFormat::Oort => self.url.clone().unwrap_or_default(),
            SubscriptionFormat::Slack | SubscriptionFormat::Discord => self
                .url_masked
                .clone()
                .unwrap_or_else(|| "••••".to_string()),
        }
    }

    /// Host-only destination for private-channel notices (no scheme, path, query, or secret).
    pub fn destination_host(&self) -> String {
        match self.format {
            SubscriptionFormat::Oort => self
                .url
                .as_deref()
                .and_then(|raw| crate::outbound::parse_outbound_url(raw, true).ok())
                .map(|parsed| parsed.host)
                .unwrap_or_default(),
            SubscriptionFormat::Slack | SubscriptionFormat::Discord => self
                .url_masked
                .as_deref()
                .and_then(|masked| masked.split('/').next())
                .unwrap_or_default()
                .to_string(),
        }
    }
}

/// The column list every management statement below returns, spelled once.
/// Never selects `secret_ref` or `url_sealed`.
const PROJECTION: &str = "id, workspace_id, format, channel_ids, approved_private_channel_id, \
     url, url_masked, event_kinds, include_body, enabled, delivery_failure_count, disabled_at, \
     disabled_reason, created_by, updated_by, created_at, updated_at";

fn decode_format(raw: &str) -> Result<SubscriptionFormat, sqlx::Error> {
    SubscriptionFormat::parse(raw).ok_or_else(|| {
        sqlx::Error::Decode(Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("unknown event_subscription format: {raw}"),
        )))
    })
}

fn decode(row: &sqlx::postgres::PgRow) -> Result<SubscriptionRow, sqlx::Error> {
    let raw_format: String = row.try_get("format")?;
    Ok(SubscriptionRow {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        format: decode_format(&raw_format)?,
        channel_ids: row.try_get("channel_ids")?,
        approved_private_channel_id: row.try_get("approved_private_channel_id")?,
        url: row.try_get("url")?,
        url_masked: row.try_get("url_masked")?,
        event_kinds: row.try_get("event_kinds")?,
        include_body: row.try_get("include_body")?,
        enabled: row.try_get("enabled")?,
        delivery_failure_count: row.try_get("delivery_failure_count")?,
        disabled_at: row.try_get("disabled_at")?,
        disabled_reason: row.try_get("disabled_reason")?,
        created_by: row.try_get("created_by")?,
        updated_by: row.try_get("updated_by")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

/// Look up an existing subscription's immutable format and envelope version
/// inside a tenant transaction before running validation on `PUT`.
pub async fn load_subscription_meta(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
) -> Result<Option<(SubscriptionFormat, String)>, DbError> {
    let row = sqlx::query(
        "SELECT format, envelope_version FROM event_subscription \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(subscription_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let raw_format: String = row.try_get("format").map_err(DbError::from)?;
    Ok(Some((
        decode_format(&raw_format).map_err(DbError::from)?,
        row.try_get("envelope_version").map_err(DbError::from)?,
    )))
}

/// Look up an existing subscription's immutable format inside a tenant
/// transaction before running format-specific URL validation on `PUT`.
pub async fn load_subscription_format(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
) -> Result<Option<SubscriptionFormat>, DbError> {
    let raw: Option<String> = sqlx::query_scalar(
        "SELECT format FROM event_subscription WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(subscription_id)
    .fetch_optional(&mut *conn)
    .await?;
    raw.as_deref()
        .map(decode_format)
        .transpose()
        .map_err(DbError::from)
}

pub async fn lock_and_count_subscriptions(
    conn: &mut PgConnection,
    ws: Uuid,
) -> Result<i64, DbError> {
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('event-subscription-cap:' || $1::text, 0))",
    )
    .bind(ws)
    .execute(&mut *conn)
    .await?;
    Ok(sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM event_subscription WHERE workspace_id = $1",
    )
    .bind(ws)
    .fetch_one(&mut *conn)
    .await?)
}

/// Outcome of checking target `channel_ids` for an admin (#7732, #7839, ADR-0233 D4 · ADR-0231 D5/D6 · ADR-0229 R19/R83).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelSelectionError {
    /// Missing, foreign, or non-public channel the caller is not an active member of (shared 404).
    NotFound,
    /// Visible channel that cannot be subscribed (DM, group DM, archived, confidential, or private mixed with others).
    Ineligible,
}

/// Pure classifier for channel selection rows `(id, kind, archived, is_member, is_confidential)`.
pub fn classify_channel_selection(
    requested: &[Uuid],
    rows: &[(Uuid, String, bool, bool, bool)],
) -> Result<Option<Uuid>, ChannelSelectionError> {
    if rows.len() != requested.len()
        || rows
            .iter()
            .any(|(_, kind, _, is_member, _)| kind != "public" && !*is_member)
    {
        return Err(ChannelSelectionError::NotFound);
    }
    if rows.iter().any(|(_, kind, archived, _, is_confidential)| {
        *archived || *is_confidential || (kind != "public" && kind != "private")
    }) {
        return Err(ChannelSelectionError::Ineligible);
    }
    let private: Vec<Uuid> = rows
        .iter()
        .filter(|(_, kind, _, _, _)| kind == "private")
        .map(|(id, _, _, _, _)| *id)
        .collect();
    if private.is_empty() {
        Ok(None)
    } else if requested.len() == 1 && private.len() == 1 {
        Ok(Some(private[0]))
    } else {
        Err(ChannelSelectionError::Ineligible)
    }
}

/// Lock target channels and their `channel_file_policy` rows `FOR SHARE`, then validate
/// visibility + eligibility (kind, archive, membership, confidentiality) for `actor_member_id`.
/// Returns `Ok(Some(private_channel_id))` for a single active non-confidential private channel
/// the actor is in, or `Ok(None)` for active non-confidential public channels (or workspace scope).
pub async fn validate_subscription_channels(
    conn: &mut PgConnection,
    ws: Uuid,
    actor_member_id: Uuid,
    ids: &[Uuid],
) -> Result<Result<Option<Uuid>, ChannelSelectionError>, DbError> {
    if ids.is_empty() {
        return Ok(Ok(None));
    }
    sqlx::query(
        "SELECT 1 FROM channel \
          WHERE workspace_id = $1 AND id = ANY($2::uuid[]) \
          ORDER BY id \
          FOR SHARE",
    )
    .bind(ws)
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    sqlx::query(
        "SELECT 1 FROM channel_file_policy \
          WHERE workspace_id = $1 AND channel_id = ANY($2::uuid[]) \
          ORDER BY channel_id \
          FOR SHARE",
    )
    .bind(ws)
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    let rows: Vec<(Uuid, String, bool, bool, bool)> = sqlx::query_as(
        "SELECT c.id, c.kind::text, c.archived_at IS NOT NULL, \
                EXISTS (SELECT 1 FROM membership m \
                         WHERE m.workspace_id = c.workspace_id AND m.channel_id = c.id \
                           AND m.member_id = $3 AND m.left_at IS NULL), \
                EXISTS (SELECT 1 FROM channel_file_policy cfp \
                         WHERE cfp.workspace_id = c.workspace_id AND cfp.channel_id = c.id \
                           AND cfp.is_confidential) \
           FROM channel c \
          WHERE c.workspace_id = $1 AND c.id = ANY($2::uuid[]) \
          ORDER BY c.id",
    )
    .bind(ws)
    .bind(ids)
    .bind(actor_member_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(classify_channel_selection(ids, &rows))
}

/// Active non-archived private channel among `ids`, used to emit detach notices cleanly.
pub async fn active_private_channel_for_notice(
    conn: &mut PgConnection,
    ws: Uuid,
    ids: &[Uuid],
) -> Result<Option<Uuid>, DbError> {
    if ids.is_empty() {
        return Ok(None);
    }
    Ok(sqlx::query_scalar(
        "SELECT c.id FROM channel c \
          WHERE c.workspace_id = $1 AND c.id = ANY($2::uuid[]) \
            AND c.kind = 'private'::channel_kind AND c.archived_at IS NULL \
          LIMIT 1",
    )
    .bind(ws)
    .bind(ids)
    .fetch_optional(&mut *conn)
    .await?)
}

pub async fn all_channels_eligible(
    conn: &mut PgConnection,
    ws: Uuid,
    ids: &[Uuid],
) -> Result<bool, DbError> {
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM unnest($2::uuid[]) AS c WHERE public.event_subscription_channel_eligible($1, c)",
    )
    .bind(ws).bind(ids).fetch_one(&mut *conn).await?;
    Ok(n == ids.len() as i64)
}

/// Newest first, hiding subscriptions targeting any non-public channel `actor_member_id` is not in.
pub async fn list_subscriptions_visible_to(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Vec<SubscriptionRow>, DbError> {
    let rows = sqlx::query(&format!(
        "SELECT {PROJECTION} FROM event_subscription s \
          WHERE s.workspace_id = $1 \
            AND NOT EXISTS ( \
              SELECT 1 FROM unnest(s.channel_ids) AS cid \
                JOIN channel c ON c.workspace_id = s.workspace_id AND c.id = cid \
               WHERE c.kind <> 'public'::channel_kind \
                 AND NOT EXISTS ( \
                   SELECT 1 FROM membership m \
                    WHERE m.workspace_id = s.workspace_id AND m.channel_id = c.id \
                      AND m.member_id = $2 AND m.left_at IS NULL \
                 ) \
            ) \
          ORDER BY s.created_at DESC, s.id DESC"
    ))
    .bind(workspace_id)
    .bind(actor_member_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(decode)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

/// True iff the subscription exists in `workspace_id` and `actor_member_id` is an active member
/// of every non-public channel it targets (ADR-0229 R19 · ADR-0233 D4).
pub async fn subscription_visible_to_member(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
    actor_member_id: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM event_subscription s \
            WHERE s.workspace_id = $1 AND s.id = $2 \
              AND NOT EXISTS ( \
                SELECT 1 FROM unnest(s.channel_ids) AS cid \
                  JOIN channel c ON c.workspace_id = s.workspace_id AND c.id = cid \
                 WHERE c.kind <> 'public'::channel_kind \
                   AND NOT EXISTS ( \
                     SELECT 1 FROM membership m \
                      WHERE m.workspace_id = s.workspace_id AND m.channel_id = c.id \
                        AND m.member_id = $3 AND m.left_at IS NULL \
                   ) \
              ) \
         )",
    )
    .bind(workspace_id)
    .bind(subscription_id)
    .bind(actor_member_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// Lock one subscription `FOR UPDATE` only if visible to `actor_member_id` (else `None` -> 404).
pub async fn load_subscription_for_update_visible_to(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Option<SubscriptionRow>, DbError> {
    let row = sqlx::query(&format!(
        "SELECT {PROJECTION} FROM event_subscription s \
          WHERE s.workspace_id = $1 AND s.id = $2 \
            AND NOT EXISTS ( \
              SELECT 1 FROM unnest(s.channel_ids) AS cid \
                JOIN channel c ON c.workspace_id = s.workspace_id AND c.id = cid \
               WHERE c.kind <> 'public'::channel_kind \
                 AND NOT EXISTS ( \
                   SELECT 1 FROM membership m \
                    WHERE m.workspace_id = s.workspace_id AND m.channel_id = c.id \
                      AND m.member_id = $3 AND m.left_at IS NULL \
                 ) \
            ) \
          FOR UPDATE OF s"
    ))
    .bind(workspace_id)
    .bind(subscription_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode).transpose().map_err(DbError::from)
}

/// Newest first — the ordering Swift promises and the panel renders.
pub async fn list_subscriptions(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Vec<SubscriptionRow>, DbError> {
    let rows = sqlx::query(&format!(
        "SELECT {PROJECTION} FROM event_subscription \
          WHERE workspace_id = $1 \
          ORDER BY created_at DESC, id DESC"
    ))
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(decode)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

/// Optional private-channel approval and create-idempotency metadata (#7732).
#[derive(Debug, Clone, Copy, Default)]
pub struct CreateSubscriptionOptions<'a> {
    pub approved_private_channel_id: Option<Uuid>,
    pub client_request_id: Option<&'a str>,
    pub client_request_fingerprint: Option<&'a str>,
}

/// Canonical SHA-256 fingerprint of a create-subscription request so replayed
/// `clientRequestId` calls can verify parameter equality without storing
/// plaintext Slack/Discord URLs outside the sealed column (#7732).
pub fn subscription_create_fingerprint(
    format: SubscriptionFormat,
    channel_ids: &[Uuid],
    url_absolute: &str,
    event_kinds: &[String],
    include_body: bool,
    enabled: bool,
) -> String {
    let mut channels: Vec<Uuid> = channel_ids.to_vec();
    channels.sort();
    channels.dedup();
    let mut kinds: Vec<&str> = event_kinds.iter().map(String::as_str).collect();
    kinds.sort();
    kinds.dedup();
    let scope = if channels.is_empty() {
        "workspace"
    } else {
        "channels"
    };
    let mut buf = String::new();
    buf.push_str("momo.event_subscription.create.v1\n");
    buf.push_str(format.as_str());
    buf.push('\n');
    buf.push_str(scope);
    buf.push('\n');
    buf.push_str(&channels.len().to_string());
    buf.push(':');
    for (idx, id) in channels.iter().enumerate() {
        if idx > 0 {
            buf.push(',');
        }
        buf.push_str(&id.to_string());
    }
    buf.push('\n');
    buf.push_str(&kinds.len().to_string());
    buf.push(':');
    for (idx, kind) in kinds.iter().enumerate() {
        if idx > 0 {
            buf.push(',');
        }
        buf.push_str(kind);
    }
    buf.push('\n');
    buf.push_str(if include_body { "1" } else { "0" });
    buf.push(':');
    buf.push_str(if enabled { "1" } else { "0" });
    buf.push('\n');
    buf.push_str(&url_absolute.len().to_string());
    buf.push(':');
    buf.push_str(url_absolute);
    crate::crypto::sha256_hex(buf.as_bytes())
}

/// Look up an existing subscription created by `actor_member_id` with
/// `client_request_id`, returning `(row, stored_fingerprint)` if present.
pub async fn find_subscription_by_client_request(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    client_request_id: &str,
) -> Result<Option<(SubscriptionRow, String)>, DbError> {
    let row = sqlx::query(&format!(
        "SELECT {PROJECTION}, client_request_fingerprint \
           FROM event_subscription \
          WHERE workspace_id = $1 AND created_by = $2 AND client_request_id = $3"
    ))
    .bind(workspace_id)
    .bind(actor_member_id)
    .bind(client_request_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let fingerprint: String = row
        .try_get("client_request_fingerprint")
        .map_err(DbError::from)?;
    Ok(Some((decode(&row).map_err(DbError::from)?, fingerprint)))
}

/// Insert one subscription.
///
/// * `oort` stores plaintext `url` + non-secret `secret_ref` (NULL `url_sealed`/`url_masked`).
/// * `slack` and `discord` store AEAD-sealed `url_sealed` + `url_masked` (NULL `url`/`secret_ref`).
///
/// A subscription created disabled records `disabled_at`/`disabled_reason` in
/// the same insert, because `event_subscription_disable_ck` allows a disabled
/// row with no reason but the panel would then have nothing to show.
#[allow(clippy::too_many_arguments)]
pub async fn create_subscription(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    destination: SubscriptionDestination<'_>,
    channel_ids: &[Uuid],
    event_kinds: &[String],
    include_body: bool,
    enabled: bool,
    actor_member_id: Uuid,
) -> Result<SubscriptionRow, DbError> {
    create_subscription_with_options(
        conn,
        workspace_id,
        destination,
        channel_ids,
        event_kinds,
        include_body,
        enabled,
        actor_member_id,
        CreateSubscriptionOptions::default(),
    )
    .await
}

/// Insert one subscription with optional private-channel approval and create-idempotency fields.
#[allow(clippy::too_many_arguments)]
pub async fn create_subscription_with_options(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    destination: SubscriptionDestination<'_>,
    channel_ids: &[Uuid],
    event_kinds: &[String],
    include_body: bool,
    enabled: bool,
    actor_member_id: Uuid,
    options: CreateSubscriptionOptions<'_>,
) -> Result<SubscriptionRow, DbError> {
    let (format, url, url_sealed, url_masked, secret_ref) = match destination {
        SubscriptionDestination::Oort { url, secret_ref } => (
            SubscriptionFormat::Oort,
            Some(url),
            None,
            None,
            Some(secret_ref),
        ),
        SubscriptionDestination::Sealed {
            format,
            url_sealed,
            url_masked,
        } => {
            debug_assert!(
                format.seals_url(),
                "sealed destination requires slack/discord format"
            );
            (format, None, Some(url_sealed), Some(url_masked), None)
        }
    };
    let row = sqlx::query(&format!(
        "INSERT INTO event_subscription \
           (workspace_id, format, scope, channel_ids, approved_private_channel_id, \
            client_request_id, client_request_fingerprint, url, url_sealed, url_masked, \
            secret_ref, event_kinds, include_body, enabled, disabled_at, disabled_reason, \
            created_by, updated_by) \
         VALUES ($1, $2, CASE WHEN cardinality($11::uuid[]) = 0 THEN 'workspace' ELSE 'channels' END, \
                 $11, $12, $13, $14, $3, $4, $5, $6, $7, $8, $9, \
                 CASE WHEN $9 THEN NULL ELSE clock_timestamp() END, \
                 CASE WHEN $9 THEN NULL ELSE 'disabled_by_admin' END, \
                 $10, $10) \
         RETURNING {PROJECTION}"
    ))
    .bind(workspace_id)
    .bind(format.as_str())
    .bind(url)
    .bind(url_sealed)
    .bind(url_masked)
    .bind(secret_ref)
    .bind(event_kinds)
    .bind(include_body)
    .bind(enabled)
    .bind(actor_member_id)
    .bind(channel_ids)
    .bind(options.approved_private_channel_id)
    .bind(options.client_request_id)
    .bind(options.client_request_fingerprint)
    .fetch_one(&mut *conn)
    .await?;
    decode(&row).map_err(DbError::from)
}

/// Partial update. `None` means "leave alone" for destination, kinds, and
/// enabled, so one statement updates without a read-modify-write window.
///
/// **Re-enabling clears the failure ledger** (`delivery_failure_count = 0`,
/// `disabled_at`/`disabled_reason` NULL).
///
/// `expected_format` pins the `WHERE` predicate so a destination shape can
/// never land on a row of the wrong format.
#[allow(clippy::too_many_arguments)]
pub async fn update_subscription(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
    expected_format: SubscriptionFormat,
    destination: Option<UpdateDestination<'_>>,
    channel_ids: Option<&[Uuid]>,
    approved_private_channel_id: Option<Uuid>,
    event_kinds: Option<&[String]>,
    include_body: Option<bool>,
    enabled: Option<bool>,
    actor_member_id: Uuid,
) -> Result<Option<(SubscriptionRow, bool)>, DbError> {
    let (url, url_sealed, url_masked) = match destination {
        None => (None, None, None),
        Some(UpdateDestination::Oort { url }) => {
            debug_assert_eq!(expected_format, SubscriptionFormat::Oort);
            (Some(url), None, None)
        }
        Some(UpdateDestination::Sealed {
            url_sealed,
            url_masked,
        }) => {
            debug_assert!(expected_format.seals_url());
            (None, Some(url_sealed), Some(url_masked))
        }
    };
    let Some(previous_include_body): Option<bool> = sqlx::query_scalar(
        "SELECT include_body FROM event_subscription \
          WHERE workspace_id = $1 AND id = $2 AND format = $3 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(subscription_id)
    .bind(expected_format.as_str())
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(None);
    };
    let row = sqlx::query(&format!(
        "UPDATE event_subscription \
            SET scope = CASE WHEN $11::uuid[] IS NULL THEN scope WHEN cardinality($11::uuid[]) = 0 THEN 'workspace' ELSE 'channels' END, \
                channel_ids = COALESCE($11, channel_ids), \
                approved_private_channel_id = CASE WHEN $11::uuid[] IS NULL THEN approved_private_channel_id ELSE $12 END, \
                url = COALESCE($4, url), \
                url_sealed = COALESCE($5, url_sealed), \
                url_masked = COALESCE($6, url_masked), \
                event_kinds = COALESCE($7, event_kinds), \
                include_body = COALESCE($8, include_body), \
                enabled = COALESCE($9, enabled), \
                delivery_failure_count = CASE \
                  WHEN $9 IS TRUE THEN 0 ELSE delivery_failure_count END, \
                disabled_at = CASE \
                  WHEN $9 IS TRUE THEN NULL \
                  WHEN $9 IS FALSE THEN COALESCE(disabled_at, clock_timestamp()) \
                  ELSE disabled_at END, \
                disabled_reason = CASE \
                  WHEN $9 IS TRUE THEN NULL \
                  WHEN $9 IS FALSE THEN 'disabled_by_admin' \
                  ELSE disabled_reason END, \
                updated_by = $10, \
                updated_at = clock_timestamp() \
          WHERE workspace_id = $1 AND id = $2 AND format = $3 \
        RETURNING {PROJECTION}"
    ))
    .bind(workspace_id)
    .bind(subscription_id)
    .bind(expected_format.as_str())
    .bind(url)
    .bind(url_sealed)
    .bind(url_masked)
    .bind(event_kinds)
    .bind(include_body)
    .bind(enabled)
    .bind(actor_member_id)
    .bind(channel_ids)
    .bind(approved_private_channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref()
        .map(decode)
        .transpose()
        .map(|opt| opt.map(|updated| (updated, previous_include_body)))
        .map_err(DbError::from)
}

/// Delete, returning the snapshot the response and the audit row both describe.
///
/// Deleting does **not** cancel already-enqueued `webhook_delivery` rows. The
/// sender settles those as `done` with `subscription missing` rather than
/// sending them, which is the property that makes the delete safe to answer
/// immediately: the queue drains itself into nothing instead of into the address
/// an admin just removed.
pub async fn delete_subscription(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
) -> Result<Option<SubscriptionRow>, DbError> {
    let row = sqlx::query(&format!(
        "DELETE FROM event_subscription \
          WHERE workspace_id = $1 AND id = $2 \
        RETURNING {PROJECTION}"
    ))
    .bind(workspace_id)
    .bind(subscription_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode).transpose().map_err(DbError::from)
}

// ---------------------------------------------------------------------------
// The sender's half
//
// These three run under the BYPASSRLS sender role with an explicit
// workspace_id, exactly like the relay's — the drain crosses every tenant by
// design, and the id is carried in the payload rather than inferred.
// ---------------------------------------------------------------------------

/// What the sender needs to deliver one payload, and nothing else.
///
/// `secret_ref` and `url_sealed` live here because only the sender signs or
/// opens sealed third-party webhook URLs. Neither exists on [`SubscriptionRow`],
/// and the hand-written [`std::fmt::Debug`] below redacts them so a `{:?}` in
/// logs can never emit a sealed box, plaintext URL, or derivation reference.
#[derive(Clone, PartialEq, Eq)]
pub struct DeliveryTarget {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub format: SubscriptionFormat,
    pub channel_scoped: bool,
    pub url: Option<String>,
    pub url_sealed: Option<Vec<u8>>,
    pub url_masked: Option<String>,
    pub secret_ref: Option<String>,
    pub enabled: bool,
}

impl std::fmt::Debug for DeliveryTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeliveryTarget")
            .field("id", &self.id)
            .field("workspace_id", &self.workspace_id)
            .field("format", &self.format)
            .field("channel_scoped", &self.channel_scoped)
            .field("url_masked", &self.url_masked)
            .field("has_url", &self.url.is_some())
            .field("has_url_sealed", &self.url_sealed.is_some())
            .field("has_secret_ref", &self.secret_ref.is_some())
            .field("enabled", &self.enabled)
            .finish()
    }
}

/// The closed set of event kinds handled by workspace outbound subscriptions
/// (#6690, matching `event_subscription_event_kinds_ck`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryEventKind {
    Mention,
    ApprovalRequest,
    WorkStatusChanged,
    MessageCreated,
    ApprovalResolved,
    SubscriptionDisabled,
}

impl DeliveryEventKind {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "mention" => Some(Self::Mention),
            "approval_request" => Some(Self::ApprovalRequest),
            "work.status_changed" => Some(Self::WorkStatusChanged),
            "message.created" => Some(Self::MessageCreated),
            "approval.resolved" => Some(Self::ApprovalResolved),
            "subscription.disabled" => Some(Self::SubscriptionDisabled),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Mention => "mention",
            Self::ApprovalRequest => "approval_request",
            Self::WorkStatusChanged => "work.status_changed",
            Self::MessageCreated => "message.created",
            Self::ApprovalResolved => "approval.resolved",
            Self::SubscriptionDisabled => "subscription.disabled",
        }
    }
}

/// DB coordinates extracted from a `momo.webhook_delivery.v1` event envelope so
/// the sender can re-verify channel & message eligibility immediately before
/// HTTP egress (#6690).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeliveryEventScope {
    pub workspace_id: Uuid,
    pub event_kind: DeliveryEventKind,
    pub event_id: Uuid,
    pub channel_id: Option<Uuid>,
    pub message_id: Option<Uuid>,
}

/// Why [`extract_delivery_event_scope`] refused to proceed with a delivery.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryScopeRejection {
    /// Missing/malformed scope coordinates, unsupported event kind, or
    /// workspace/id disagreement with the outbox row.
    InvalidScope(&'static str),
    /// The event payload itself carries a server-owned connector marker
    /// (`appsUsed` / `apps_used`, ADR-0113 aug.2 E8 / ADR-0211 D7).
    ConnectorMarkedPayload,
}

fn parse_uuid_field(
    object: &serde_json::Map<String, Value>,
    key: &str,
    missing_reason: &'static str,
) -> Result<Uuid, DeliveryScopeRejection> {
    object
        .get(key)
        .and_then(Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
        .ok_or(DeliveryScopeRejection::InvalidScope(missing_reason))
}

/// Mirror of SQL `event_subscription_message_has_connector_marker` for an
/// embedded `props` JSON object (`appsUsed` / `apps_used`).
pub fn props_has_connector_marker(props: &Value) -> bool {
    let Some(map) = props.as_object() else {
        return false;
    };
    ["appsUsed", "apps_used"].iter().any(|key| {
        map.get(*key).is_some_and(|value| match value {
            Value::Null => false,
            Value::Bool(flag) => *flag,
            Value::Array(items) => !items.is_empty(),
            Value::Object(obj) => !obj.is_empty(),
            Value::String(text) => !text.is_empty(),
            Value::Number(_) => true,
        })
    })
}

/// Parse and cross-check the scope coordinates of a claimed `momo.event.v0`
/// payload against the authoritative `outbox.workspace_id` (#6690).
///
/// Fails closed on any missing/malformed UUID, unsupported kind, workspace or
/// entity-id mismatch, or connector-marked `data.props`.
pub fn extract_delivery_event_scope(
    event: &Value,
    row_workspace_id: Uuid,
) -> Result<DeliveryEventScope, DeliveryScopeRejection> {
    let event_obj = event
        .as_object()
        .ok_or(DeliveryScopeRejection::InvalidScope(
            "event must be a JSON object",
        ))?;

    let event_workspace_id =
        parse_uuid_field(event_obj, "workspace_id", "missing or invalid workspace_id")?;
    if event_workspace_id != row_workspace_id {
        return Err(DeliveryScopeRejection::InvalidScope(
            "event workspace_id does not match outbox row",
        ));
    }

    let event_kind = event_obj
        .get("kind")
        .and_then(Value::as_str)
        .and_then(DeliveryEventKind::parse)
        .ok_or(DeliveryScopeRejection::InvalidScope(
            "unsupported or missing event kind",
        ))?;

    let event_id = parse_uuid_field(event_obj, "id", "missing or invalid event id")?;

    let data_obj = event_obj.get("data").and_then(Value::as_object).ok_or(
        DeliveryScopeRejection::InvalidScope("event data must be a JSON object"),
    )?;

    let (channel_id, message_id) = match event_kind {
        DeliveryEventKind::Mention
        | DeliveryEventKind::ApprovalRequest
        | DeliveryEventKind::MessageCreated => {
            let channel_id =
                parse_uuid_field(data_obj, "channel_id", "missing or invalid channel_id")?;
            let msg_id = parse_uuid_field(data_obj, "message_id", "missing or invalid message_id")?;
            if msg_id != event_id {
                return Err(DeliveryScopeRejection::InvalidScope(
                    "event message_id does not match event id",
                ));
            }
            if let Some(props) = data_obj.get("props") {
                if props_has_connector_marker(props) {
                    return Err(DeliveryScopeRejection::ConnectorMarkedPayload);
                }
            }
            (Some(channel_id), Some(msg_id))
        }
        DeliveryEventKind::WorkStatusChanged => {
            let channel_id =
                parse_uuid_field(data_obj, "channel_id", "missing or invalid channel_id")?;
            if let Some(raw_session_id) = data_obj.get("work_session_id") {
                let parsed = raw_session_id
                    .as_str()
                    .and_then(|raw| Uuid::parse_str(raw).ok())
                    .ok_or(DeliveryScopeRejection::InvalidScope(
                        "invalid work_session_id",
                    ))?;
                if parsed != event_id {
                    return Err(DeliveryScopeRejection::InvalidScope(
                        "event work_session_id does not match event id",
                    ));
                }
            }
            let root = match data_obj.get("root_message_id") {
                None | Some(Value::Null) => None,
                Some(raw_root) => {
                    let parsed = raw_root
                        .as_str()
                        .and_then(|raw| Uuid::parse_str(raw).ok())
                        .ok_or(DeliveryScopeRejection::InvalidScope(
                            "invalid root_message_id",
                        ))?;
                    Some(parsed)
                }
            };
            (Some(channel_id), root)
        }
        DeliveryEventKind::ApprovalResolved => {
            let channel_id =
                parse_uuid_field(data_obj, "channel_id", "missing or invalid channel_id")?;
            let approval_id =
                parse_uuid_field(data_obj, "approval_id", "missing or invalid approval_id")?;
            if approval_id != event_id {
                return Err(DeliveryScopeRejection::InvalidScope(
                    "event approval_id does not match event id",
                ));
            }
            (Some(channel_id), None)
        }
        DeliveryEventKind::SubscriptionDisabled => {
            let sub_id = parse_uuid_field(
                data_obj,
                "subscription_id",
                "missing or invalid subscription_id",
            )?;
            if sub_id != event_id {
                return Err(DeliveryScopeRejection::InvalidScope(
                    "event subscription_id does not match event id",
                ));
            }
            (None, None)
        }
    };

    Ok(DeliveryEventScope {
        workspace_id: row_workspace_id,
        event_kind,
        event_id,
        channel_id,
        message_id,
    })
}

/// Re-check right before HTTP egress whether a claimed delivery is still
/// eligible under the single canonical DB predicate (#6690).
///
/// Calls `public.event_subscription_delivery_eligible` — the exact same SQL
/// function that gates `enqueue_event_subscription_delivery` — so a channel that
/// turned private/archived or a message that became connector-marked
/// or deleted while queued is settled `done` without sending.
pub async fn is_delivery_eligible(
    conn: &mut PgConnection,
    scope: &DeliveryEventScope,
    subscription_id: Uuid,
) -> Result<bool, DbError> {
    if scope.event_kind == DeliveryEventKind::SubscriptionDisabled {
        if subscription_id == scope.event_id {
            return Ok(false);
        }
        let eligible: bool = sqlx::query_scalar(
            "SELECT public.event_subscription_delivery_eligible($1, $2, $3, NULL, NULL) \
                AND EXISTS ( \
                  SELECT 1 FROM public.event_subscription s \
                   WHERE s.workspace_id = $1 AND s.id = $4 AND s.scope = 'workspace' \
                )",
        )
        .bind(scope.workspace_id)
        .bind(scope.event_kind.as_str())
        .bind(scope.event_id)
        .bind(subscription_id)
        .fetch_one(&mut *conn)
        .await?;
        return Ok(eligible);
    }
    let Some(channel_id) = scope.channel_id else {
        return Ok(false);
    };
    let eligible: bool = sqlx::query_scalar(
        "SELECT public.event_subscription_delivery_eligible($1, $2, $3, $4, $5) \
            AND public.event_subscription_scope_allows($1, $6, $4)",
    )
    .bind(scope.workspace_id)
    .bind(scope.event_kind.as_str())
    .bind(scope.event_id)
    .bind(channel_id)
    .bind(scope.message_id)
    .bind(subscription_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(eligible)
}

/// Read the destination for a claimed `webhook_delivery` row.
///
/// `Ok(None)` = the subscription was deleted between enqueue and drain, which is
/// a settled row and not an error.
pub async fn load_delivery_target(
    conn: &mut PgConnection,
    subscription_id: Uuid,
    event: &Value,
) -> Result<Option<(DeliveryTarget, Option<Value>)>, DbError> {
    // Resolve service identities from tenant-owned relations, never caller props.
    // The notifier enqueue trigger needs no additional access to those tables.
    let row = sqlx::query(
        "SELECT s.id, s.workspace_id, s.format, (s.scope = 'channels') AS channel_scoped, s.url, s.url_sealed, s.url_masked, s.secret_ref, s.enabled,
           CASE WHEN s.envelope_version = 'v1' AND s.format = 'oort' THEN jsonb_build_object(
             'actor', jsonb_build_object('member_id', m.id, 'kind',
               CASE WHEN w.id IS NOT NULL OR g.author_member_id IS NOT NULL THEN 'service'
                    WHEN m.kind IN ('human','agent') THEN m.kind::text ELSE 'service' END),
             'origin', CASE WHEN w.id IS NOT NULL THEN jsonb_build_object('kind','webhook','address_id',w.id)
               WHEN g.author_member_id IS NOT NULL THEN jsonb_build_object('kind','github',
                 'address_id',msg.props->>'github_installation_id') END,
             'channel_kind', ch.kind::text,
             'message_body', CASE WHEN s.include_body AND $3 = 'message.created' THEN msg.body END) END AS context
         FROM event_subscription s
         LEFT JOIN message msg ON msg.workspace_id = s.workspace_id AND msg.id = $2
             AND $3::text IN ('mention','approval_request','message.created')
         LEFT JOIN work_session ws ON ws.workspace_id = s.workspace_id AND ws.id = $2
             AND $3 = 'work.status_changed'
         LEFT JOIN approval ap ON ap.workspace_id = s.workspace_id AND ap.id = $2
             AND $3 = 'approval.resolved'
         LEFT JOIN channel ch ON ch.workspace_id = s.workspace_id AND ch.id = COALESCE(msg.channel_id, ws.channel_id, ap.channel_id)
         LEFT JOIN member m ON m.workspace_id = s.workspace_id AND m.id = COALESCE(msg.author_member_id,ws.member_id,ap.decided_by)
         LEFT JOIN LATERAL (SELECT id FROM webhook_installation
             WHERE workspace_id = s.workspace_id AND author_member_id = msg.author_member_id
             ORDER BY created_at, id LIMIT 1) w ON true
         LEFT JOIN github_workspace_author g ON g.workspace_id = s.workspace_id AND g.author_member_id = msg.author_member_id
         WHERE s.id = $1",
    )
    .bind(subscription_id)
    .bind(event["id"].as_str().and_then(|id| Uuid::parse_str(id).ok()))
    .bind(event["kind"].as_str())
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let raw_format: String = row.try_get("format").map_err(DbError::from)?;
    let target = DeliveryTarget {
        id: row.try_get("id").map_err(DbError::from)?,
        workspace_id: row.try_get("workspace_id").map_err(DbError::from)?,
        format: decode_format(&raw_format).map_err(DbError::from)?,
        channel_scoped: row.try_get("channel_scoped").map_err(DbError::from)?,
        url: row.try_get("url").map_err(DbError::from)?,
        url_sealed: row.try_get("url_sealed").map_err(DbError::from)?,
        url_masked: row.try_get("url_masked").map_err(DbError::from)?,
        secret_ref: row.try_get("secret_ref").map_err(DbError::from)?,
        enabled: row.try_get("enabled").map_err(DbError::from)?,
    };
    let mut context: Option<Value> = row.try_get("context")?;
    // This copy of the message leaves the server: no invite link goes with it (#4965).
    if let Some(Value::String(body)) = context.as_mut().and_then(|c| c.get_mut("message_body")) {
        *body = momo_wire::invite_link::mask_links(body).into_owned();
    }
    Ok(Some((target, context)))
}

/// A success settles the failure ledger back to zero.
///
/// `updated_at` only moves when the count actually changed, so a healthy
/// subscription's timestamp does not tick on every delivery — Swift's
/// `markWebhookDone` shape, kept because the panel shows that column.
pub async fn reset_delivery_failures(
    conn: &mut PgConnection,
    subscription_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE event_subscription \
            SET delivery_failure_count = 0, \
                updated_at = CASE WHEN delivery_failure_count = 0 \
                                  THEN updated_at ELSE clock_timestamp() END \
          WHERE id = $1 AND enabled",
    )
    .bind(subscription_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// What [`register_delivery_failure`] decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegisteredFailure {
    /// The subscription is gone; the queued row has nowhere to go.
    Missing,
    /// The subscription is already off; the queued row is stale.
    Disabled,
    /// Counted. `failure_count` is the new total.
    Counted { failure_count: i32 },
    /// Counted, and the threshold tripped: the subscription is now off and an
    /// `event_subscription.auto_disabled` audit row names why. A gone
    /// destination switches off without adding one (#6951).
    AutoDisabled {
        failure_count: i32,
        reason: &'static str,
    },
}

/// Count one destination-side 5xx against the subscription, disabling it once
/// `disable_after` consecutive failures have accumulated.
///
/// Takes `FOR UPDATE` on the row: two sender workers draining two events for the
/// same subscription must not both read `4` and both write `5`, because the
/// threshold would then be crossed twice and never observed once.
///
/// Call this inside the caller's transaction together with the outbox
/// settlement, so "the subscription was disabled" and "this row was failed"
/// commit as one fact.
pub async fn register_delivery_failure(
    conn: &mut PgConnection,
    subscription_id: Uuid,
    http_status: i32,
    outbox_id: i64,
    disable_after: i32,
) -> Result<RegisteredFailure, DbError> {
    // #6746: one ledger implementation. This is the legacy (5xx-only) rule,
    // spelled through the general one so the two cannot drift.
    crate::deliveries::register_failure(
        conn,
        subscription_id,
        crate::deliveries::FailureClass::ServerError,
        Some(http_status),
        None,
        outbox_id,
        crate::deliveries::DisableRule::LegacyServer5xx,
        disable_after,
    )
    .await
}

/// Record that one payload left this workspace for an external host (#1204,
/// ADR-0150 D3 symmetry).
///
/// **This function takes no body and cannot be given one**, because the SQL
/// function it calls has no such parameter (063). That is the contract, not an
/// oversight: `audit_log` is read at workspace-admin level while a message is
/// read at channel level, so an audit row carrying the body would be a second
/// copy of the conversation behind a *wider* permission. What is recorded is
/// when, which subscription, which kind, which host — and `target_host` is the
/// host alone, because a path or query can carry a token the subscriber put
/// there.
///
/// Call it **outside** the settlement transaction. The settlement says what the
/// queue does next; this says what already happened on the wire, and a rollback
/// caused by a queue-side conflict must not erase the record of an egress that
/// really occurred.
#[allow(clippy::too_many_arguments)]
pub async fn record_delivery_audit(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
    event_kind: &str,
    event_id: Option<Uuid>,
    target_host: &str,
    outbox_id: i64,
    attempt: i32,
    http_status: i32,
) -> Result<Uuid, DbError> {
    let id: Uuid = sqlx::query_scalar(
        "SELECT record_event_subscription_delivery($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(workspace_id)
    .bind(subscription_id)
    .bind(event_kind)
    .bind(event_id)
    .bind(target_host)
    .bind(outbox_id)
    .bind(attempt)
    .bind(http_status)
    .fetch_one(&mut *conn)
    .await?;
    Ok(id)
}

/// One persisted admin inbox notice for an orphaned or auto-paused subscription (#7733).
/// Carries no channel name, channel id, destination URL, signing secret, or message body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventSubscriptionNoticeRow {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub kind: String,
    /// Present only for `orphaned`; always `None` for `auto_paused_no_channel_admin` (ADR-0229 R19).
    pub subscription_id: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    pub read_at: Option<DateTime<Utc>>,
}

/// Pure decision for an enabled subscription after a member leaves a channel or loses workspace admin standing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubscriptionOwnershipAction {
    None,
    NotifyOrphaned { recipients: Vec<Uuid> },
    AutoPauseNoChannelAdmin { recipients: Vec<Uuid> },
}

/// Classify the ownership transition for one enabled subscription (#7733, ADR-0233 D4 · ADR-0229 R19/R24/R33/R83).
pub fn classify_subscription_ownership_change(
    is_private_channel: bool,
    creator_lost_standing: bool,
    in_channel_admins: &[Uuid],
    workspace_admins: &[Uuid],
) -> SubscriptionOwnershipAction {
    if is_private_channel {
        if in_channel_admins.is_empty() {
            SubscriptionOwnershipAction::AutoPauseNoChannelAdmin {
                recipients: workspace_admins.to_vec(),
            }
        } else if creator_lost_standing {
            SubscriptionOwnershipAction::NotifyOrphaned {
                recipients: in_channel_admins.to_vec(),
            }
        } else {
            SubscriptionOwnershipAction::None
        }
    } else if creator_lost_standing {
        SubscriptionOwnershipAction::NotifyOrphaned {
            recipients: workspace_admins.to_vec(),
        }
    } else {
        SubscriptionOwnershipAction::None
    }
}

/// Reconcile enabled subscriptions in the same tenant transaction as a channel leave/removal
/// (`channel_filter = Some(channel_id)`) or workspace admin demotion/suspend/leave/removal
/// (`channel_filter = None`). Caller must hold `lock_membership_mutation`.
pub async fn reconcile_subscriptions_after_admin_loss_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    affected_member_id: Uuid,
    channel_filter: Option<Uuid>,
) -> Result<usize, DbError> {
    type CandidateSubRow = (Uuid, Uuid, Option<Uuid>, String, Option<String>);
    let candidates: Vec<CandidateSubRow> = sqlx::query_as(
        "SELECT s.id, s.created_by, s.approved_private_channel_id, s.format, s.url_masked \
           FROM event_subscription s \
          WHERE s.workspace_id = $1 \
            AND s.enabled \
            AND ( \
              ($3::uuid IS NOT NULL AND s.approved_private_channel_id = $3) \
              OR ($3::uuid IS NULL AND (s.created_by = $2 OR s.approved_private_channel_id IS NOT NULL)) \
            ) \
          ORDER BY s.id ASC \
          FOR UPDATE OF s",
    )
    .bind(workspace_id)
    .bind(affected_member_id)
    .bind(channel_filter)
    .fetch_all(&mut *conn)
    .await?;
    if candidates.is_empty() {
        return Ok(0);
    }

    let workspace_admins: Vec<Uuid> = sqlx::query_scalar(
        "SELECT m.id \
           FROM member m \
           JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
            AND wm.role IN ('owner', 'admin') \
          ORDER BY m.id ASC",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut noticed_subs = 0usize;
    for (sub_id, created_by, private_channel_id, format, url_masked) in candidates {
        let in_channel_admins: Vec<Uuid> = match private_channel_id {
            Some(ch_id) => {
                sqlx::query_scalar(
                    "SELECT m.id \
                       FROM membership ms \
                       JOIN member m \
                         ON m.workspace_id = ms.workspace_id AND m.id = ms.member_id \
                       JOIN workspace_membership wm \
                         ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
                      WHERE ms.workspace_id = $1 \
                        AND ms.channel_id = $2 \
                        AND ms.left_at IS NULL \
                        AND m.kind = 'human' \
                        AND m.status = 'active' \
                        AND m.deleted_at IS NULL \
                        AND wm.role IN ('owner', 'admin') \
                      ORDER BY m.id ASC",
                )
                .bind(workspace_id)
                .bind(ch_id)
                .fetch_all(&mut *conn)
                .await?
            }
            None => Vec::new(),
        };

        match classify_subscription_ownership_change(
            private_channel_id.is_some(),
            created_by == affected_member_id,
            &in_channel_admins,
            &workspace_admins,
        ) {
            SubscriptionOwnershipAction::None => {}
            SubscriptionOwnershipAction::NotifyOrphaned { recipients } => {
                let already: bool = sqlx::query_scalar(
                    "SELECT EXISTS ( \
                       SELECT 1 FROM event_subscription_notice \
                        WHERE workspace_id = $1 AND subscription_id = $2 AND kind = $3 \
                     )",
                )
                .bind(workspace_id)
                .bind(sub_id)
                .bind(NOTICE_KIND_ORPHANED)
                .fetch_one(&mut *conn)
                .await?;
                if already || recipients.is_empty() {
                    continue;
                }
                sqlx::query(
                    "INSERT INTO event_subscription_notice \
                       (workspace_id, subscription_id, recipient_member_id, kind) \
                     SELECT $1, $2, r, $3 FROM unnest($4::uuid[]) AS r \
                     ON CONFLICT DO NOTHING",
                )
                .bind(workspace_id)
                .bind(sub_id)
                .bind(NOTICE_KIND_ORPHANED)
                .bind(&recipients)
                .execute(&mut *conn)
                .await?;
                let mut detail = serde_json::json!({
                    "format": format,
                    "notified_count": recipients.len(),
                });
                if let Some(masked) = url_masked {
                    detail["url_masked"] = Value::String(masked);
                }
                let entry =
                    momo_db::audit::AuditEntry::new(workspace_id, "event_subscription.orphaned")
                        .target("event_subscription", sub_id)
                        .with_schema("momo.event_subscription.orphaned.v1", detail);
                momo_db::audit::write_audit(conn, &entry).await?;
                noticed_subs += 1;
            }
            SubscriptionOwnershipAction::AutoPauseNoChannelAdmin { recipients } => {
                let updated = sqlx::query(
                    "UPDATE event_subscription \
                        SET enabled = false, \
                            disabled_at = clock_timestamp(), \
                            disabled_reason = $3, \
                            updated_at = clock_timestamp() \
                      WHERE workspace_id = $1 AND id = $2 AND enabled",
                )
                .bind(workspace_id)
                .bind(sub_id)
                .bind(DISABLED_REASON_NO_CHANNEL_ADMIN)
                .execute(&mut *conn)
                .await?;
                if updated.rows_affected() == 0 {
                    continue;
                }
                if !recipients.is_empty() {
                    sqlx::query(
                        "INSERT INTO event_subscription_notice \
                           (workspace_id, subscription_id, recipient_member_id, kind) \
                         SELECT $1, $2, r, $3 FROM unnest($4::uuid[]) AS r",
                    )
                    .bind(workspace_id)
                    .bind(sub_id)
                    .bind(NOTICE_KIND_AUTO_PAUSED_NO_CHANNEL_ADMIN)
                    .bind(&recipients)
                    .execute(&mut *conn)
                    .await?;
                }
                let mut detail = serde_json::json!({
                    "reason": DISABLED_REASON_NO_CHANNEL_ADMIN,
                    "format": format,
                });
                if let Some(masked) = url_masked {
                    detail["url_masked"] = Value::String(masked);
                }
                let entry = momo_db::audit::AuditEntry::new(
                    workspace_id,
                    "event_subscription.auto_disabled",
                )
                .target("event_subscription", sub_id)
                .with_schema("momo.event_subscription.auto_disabled.v1", detail);
                momo_db::audit::write_audit(conn, &entry).await?;
                noticed_subs += 1;
            }
        }
    }
    Ok(noticed_subs)
}

const NOTICE_VISIBILITY_PREDICATE: &str = "\
    n.workspace_id = $1 \
    AND n.recipient_member_id = $2 \
    AND EXISTS ( \
      SELECT 1 FROM member m \
        JOIN workspace_membership wm \
          ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
       WHERE m.workspace_id = $1 AND m.id = $2 \
         AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL \
         AND wm.role IN ('owner', 'admin') \
    ) \
    AND ( \
      n.kind = 'auto_paused_no_channel_admin' \
      OR NOT EXISTS ( \
        SELECT 1 FROM unnest(s.channel_ids) AS cid \
          LEFT JOIN channel c ON c.workspace_id = s.workspace_id AND c.id = cid \
         WHERE (c.id IS NULL OR c.kind <> 'public'::channel_kind) \
           AND NOT EXISTS ( \
             SELECT 1 FROM membership ms \
              WHERE ms.workspace_id = s.workspace_id AND ms.channel_id = c.id \
                AND ms.member_id = $2 AND ms.left_at IS NULL \
           ) \
      ) \
    )";

/// List visible event-subscription admin notices for `member_id` (newest first).
pub async fn list_event_subscription_notices_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    limit: i64,
) -> Result<Vec<EventSubscriptionNoticeRow>, DbError> {
    let rows = sqlx::query(&format!(
        "SELECT n.id, n.workspace_id, n.kind, n.subscription_id, n.created_at, n.read_at \
           FROM event_subscription_notice n \
           JOIN event_subscription s \
             ON s.workspace_id = n.workspace_id AND s.id = n.subscription_id \
          WHERE {NOTICE_VISIBILITY_PREDICATE} \
          ORDER BY n.created_at DESC, n.id DESC \
          LIMIT $3"
    ))
    .bind(workspace_id)
    .bind(member_id)
    .bind(limit.clamp(1, 200))
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            let kind: String = row.try_get("kind")?;
            let subscription_id = if kind == NOTICE_KIND_ORPHANED {
                Some(row.try_get("subscription_id")?)
            } else {
                None
            };
            Ok(EventSubscriptionNoticeRow {
                id: row.try_get("id")?,
                workspace_id: row.try_get("workspace_id")?,
                kind,
                subscription_id,
                created_at: row.try_get("created_at")?,
                read_at: row.try_get("read_at")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()
        .map_err(DbError::from)
}

/// Count unread visible event-subscription admin notices for `member_id`.
pub async fn unread_event_subscription_notices_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<i64, DbError> {
    Ok(sqlx::query_scalar(&format!(
        "SELECT COUNT(*)::bigint \
           FROM event_subscription_notice n \
           JOIN event_subscription s \
             ON s.workspace_id = n.workspace_id AND s.id = n.subscription_id \
          WHERE {NOTICE_VISIBILITY_PREDICATE} AND n.read_at IS NULL"
    ))
    .bind(workspace_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// Mark one visible event-subscription admin notice read (idempotent).
pub async fn mark_event_subscription_notice_read_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    notice_id: Uuid,
) -> Result<Option<DateTime<Utc>>, DbError> {
    Ok(sqlx::query_scalar(&format!(
        "UPDATE event_subscription_notice n \
            SET read_at = COALESCE(n.read_at, GREATEST(clock_timestamp(), n.created_at)) \
           FROM event_subscription s \
          WHERE s.workspace_id = n.workspace_id AND s.id = n.subscription_id \
            AND n.id = $3 \
            AND {NOTICE_VISIBILITY_PREDICATE} \
          RETURNING n.read_at"
    ))
    .bind(workspace_id)
    .bind(member_id)
    .bind(notice_id)
    .fetch_optional(&mut *conn)
    .await?)
}

/// Mark every unread visible event-subscription admin notice for `member_id` read.
pub async fn mark_all_event_subscription_notices_read_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<i64, DbError> {
    let result = sqlx::query(&format!(
        "UPDATE event_subscription_notice n \
            SET read_at = GREATEST(clock_timestamp(), n.created_at) \
           FROM event_subscription s \
          WHERE s.workspace_id = n.workspace_id AND s.id = n.subscription_id \
            AND n.read_at IS NULL \
            AND {NOTICE_VISIBILITY_PREDICATE}"
    ))
    .bind(workspace_id)
    .bind(member_id)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_are_deduplicated_sorted_and_closed() {
        assert_eq!(
            validated_kinds(&[
                "work.status_changed".into(),
                "message.created".into(),
                "approval.resolved".into(),
                "subscription.disabled".into(),
                "mention".into(),
                "mention".into()
            ]),
            Some(vec![
                "approval.resolved".to_string(),
                "mention".to_string(),
                "message.created".to_string(),
                "subscription.disabled".to_string(),
                "work.status_changed".to_string()
            ])
        );
        assert_eq!(validated_kinds(&[]), None);
        assert_eq!(validated_kinds(&["nope".into()]), None);
        assert_eq!(
            validated_kinds(&["mention".into(), "MENTION".into()]),
            None,
            "the DB constraint is case sensitive; accepting a variant here would be a 500 later"
        );
    }

    /// The fields that separate what a route may return from what the sender
    /// needs. Neither `secret_ref` nor `url_sealed` may ever enter `PROJECTION`.
    #[test]
    fn the_route_projection_names_no_derivation_material_or_sealed_urls() {
        assert!(
            !PROJECTION.contains("secret_ref"),
            "no management response may select secret_ref: it is answered once, at create, \
             and recomputed nowhere else"
        );
        assert!(
            !PROJECTION.contains("url_sealed"),
            "no management response may select url_sealed: sealed URLs are opened only in \
             momo-webhook-sender"
        );
    }

    #[test]
    fn subscription_format_parsing_is_closed_and_case_sensitive() {
        assert_eq!(
            SubscriptionFormat::parse("oort"),
            Some(SubscriptionFormat::Oort)
        );
        assert_eq!(
            SubscriptionFormat::parse("slack"),
            Some(SubscriptionFormat::Slack)
        );
        assert_eq!(
            SubscriptionFormat::parse("discord"),
            Some(SubscriptionFormat::Discord)
        );
        assert!(!SubscriptionFormat::Oort.seals_url());
        assert!(SubscriptionFormat::Slack.seals_url());
        assert!(SubscriptionFormat::Discord.seals_url());
        for bad in ["", "SLACK", "Discord", "teams", "webhook"] {
            assert_eq!(SubscriptionFormat::parse(bad), None, "must reject {bad}");
        }
    }

    #[test]
    fn delivery_target_debug_redacts_sealed_url_plaintext_url_and_secret_ref() {
        let marker_url = "https://hooks.slack.com/services/T1/B1/SECRET_MARKER_9999";
        let marker_ref = "REF_SECRET_MARKER_1234567890123456789012345";
        let target = DeliveryTarget {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            format: SubscriptionFormat::Slack,
            channel_scoped: false,
            url: Some(marker_url.to_string()),
            url_sealed: Some(marker_url.as_bytes().to_vec()),
            url_masked: Some("hooks.slack.com/••••9999".to_string()),
            secret_ref: Some(marker_ref.to_string()),
            enabled: true,
        };
        let rendered = format!("{target:?}");
        assert!(!rendered.contains("SECRET_MARKER_9999"), "{rendered}");
        assert!(!rendered.contains("REF_SECRET_MARKER"), "{rendered}");
        assert!(rendered.contains("hooks.slack.com/••••9999"), "{rendered}");
    }

    #[test]
    fn delivery_scope_accepts_all_three_event_kinds_and_preserves_coordinates() {
        let ws = Uuid::from_u128(10);
        let ch = Uuid::from_u128(20);
        let msg = Uuid::from_u128(30);
        let sess = Uuid::from_u128(40);

        let mention = serde_json::json!({
            "schema": "momo.event.v0",
            "id": msg.to_string(),
            "kind": "mention",
            "workspace_id": ws.to_string(),
            "data": {
                "message_id": msg.to_string(),
                "channel_id": ch.to_string(),
                "body": "@alice hello"
            }
        });
        assert_eq!(
            extract_delivery_event_scope(&mention, ws),
            Ok(DeliveryEventScope {
                workspace_id: ws,
                event_kind: DeliveryEventKind::Mention,
                event_id: msg,
                channel_id: Some(ch),
                message_id: Some(msg),
            })
        );

        let approval = serde_json::json!({
            "schema": "momo.event.v0",
            "id": msg.to_string(),
            "kind": "approval_request",
            "workspace_id": ws.to_string(),
            "data": {
                "message_id": msg.to_string(),
                "channel_id": ch.to_string(),
                "props": { "approval_id": "abc", "appsUsed": [] }
            }
        });
        assert_eq!(
            extract_delivery_event_scope(&approval, ws),
            Ok(DeliveryEventScope {
                workspace_id: ws,
                event_kind: DeliveryEventKind::ApprovalRequest,
                event_id: msg,
                channel_id: Some(ch),
                message_id: Some(msg),
            })
        );

        let work = serde_json::json!({
            "schema": "momo.event.v0",
            "id": sess.to_string(),
            "kind": "work.status_changed",
            "workspace_id": ws.to_string(),
            "data": {
                "work_session_id": sess.to_string(),
                "channel_id": ch.to_string(),
                "root_message_id": msg.to_string(),
                "status": "ended"
            }
        });
        assert_eq!(
            extract_delivery_event_scope(&work, ws),
            Ok(DeliveryEventScope {
                workspace_id: ws,
                event_kind: DeliveryEventKind::WorkStatusChanged,
                event_id: sess,
                channel_id: Some(ch),
                message_id: Some(msg),
            })
        );

        let work_without_root = serde_json::json!({
            "schema": "momo.event.v0",
            "id": sess.to_string(),
            "kind": "work.status_changed",
            "workspace_id": ws.to_string(),
            "data": {
                "work_session_id": sess.to_string(),
                "channel_id": ch.to_string()
            }
        });
        assert_eq!(
            extract_delivery_event_scope(&work_without_root, ws),
            Ok(DeliveryEventScope {
                workspace_id: ws,
                event_kind: DeliveryEventKind::WorkStatusChanged,
                event_id: sess,
                channel_id: Some(ch),
                message_id: None,
            })
        );

        let created = serde_json::json!({
            "schema": "momo.event.v0",
            "id": msg.to_string(),
            "kind": "message.created",
            "workspace_id": ws.to_string(),
            "data": { "message_id": msg.to_string(), "channel_id": ch.to_string(), "seq": 7 }
        });
        assert_eq!(
            extract_delivery_event_scope(&created, ws),
            Ok(DeliveryEventScope {
                workspace_id: ws,
                event_kind: DeliveryEventKind::MessageCreated,
                event_id: msg,
                channel_id: Some(ch),
                message_id: Some(msg),
            })
        );

        let resolved = serde_json::json!({
            "schema": "momo.event.v0",
            "id": sess.to_string(),
            "kind": "approval.resolved",
            "workspace_id": ws.to_string(),
            "data": { "approval_id": sess.to_string(), "channel_id": ch.to_string(), "result": "approved" }
        });
        assert_eq!(
            extract_delivery_event_scope(&resolved, ws),
            Ok(DeliveryEventScope {
                workspace_id: ws,
                event_kind: DeliveryEventKind::ApprovalResolved,
                event_id: sess,
                channel_id: Some(ch),
                message_id: None,
            })
        );

        let disabled = serde_json::json!({
            "schema": "momo.event.v0",
            "id": sess.to_string(),
            "kind": "subscription.disabled",
            "workspace_id": ws.to_string(),
            "data": { "subscription_id": sess.to_string(), "reason": "destination_gone" }
        });
        assert_eq!(
            extract_delivery_event_scope(&disabled, ws),
            Ok(DeliveryEventScope {
                workspace_id: ws,
                event_kind: DeliveryEventKind::SubscriptionDisabled,
                event_id: sess,
                channel_id: None,
                message_id: None,
            })
        );
    }

    #[test]
    fn delivery_scope_rejects_workspace_mismatch_missing_channel_and_bad_ids() {
        let ws = Uuid::from_u128(10);
        let other_ws = Uuid::from_u128(11);
        let ch = Uuid::from_u128(20);
        let msg = Uuid::from_u128(30);
        let other_msg = Uuid::from_u128(31);

        let cases = [
            serde_json::json!("not-an-object"),
            serde_json::json!({
                "id": msg.to_string(),
                "kind": "mention",
                "workspace_id": other_ws.to_string(),
                "data": { "message_id": msg.to_string(), "channel_id": ch.to_string() }
            }),
            serde_json::json!({
                "id": msg.to_string(),
                "kind": "unknown_kind",
                "workspace_id": ws.to_string(),
                "data": { "message_id": msg.to_string(), "channel_id": ch.to_string() }
            }),
            serde_json::json!({
                "id": msg.to_string(),
                "kind": "mention",
                "workspace_id": ws.to_string(),
                "data": { "message_id": msg.to_string() }
            }),
            serde_json::json!({
                "id": msg.to_string(),
                "kind": "mention",
                "workspace_id": ws.to_string(),
                "data": { "message_id": other_msg.to_string(), "channel_id": ch.to_string() }
            }),
            serde_json::json!({
                "id": msg.to_string(),
                "kind": "work.status_changed",
                "workspace_id": ws.to_string(),
                "data": {
                    "work_session_id": other_msg.to_string(),
                    "channel_id": ch.to_string()
                }
            }),
            serde_json::json!({
                "id": msg.to_string(),
                "kind": "work.status_changed",
                "workspace_id": ws.to_string(),
                "data": {
                    "work_session_id": msg.to_string(),
                    "channel_id": ch.to_string(),
                    "root_message_id": "not-a-uuid"
                }
            }),
        ];
        for case in cases {
            assert!(
                matches!(
                    extract_delivery_event_scope(&case, ws),
                    Err(DeliveryScopeRejection::InvalidScope(_))
                ),
                "expected InvalidScope for {case}"
            );
        }
    }

    #[test]
    fn props_connector_marker_distinguishes_marked_and_clean_payloads() {
        for marked in [
            serde_json::json!({"appsUsed": [{"pluginId": "gmail", "tool": "read", "calls": 1}]}),
            serde_json::json!({"apps_used": [{"pluginId": "google-drive", "tool": "get", "calls": 1}]}),
            serde_json::json!({"appsUsed": true}),
            serde_json::json!({"apps_used": "gmail"}),
            serde_json::json!({"appsUsed": {"pluginId": "gmail"}}),
            serde_json::json!({"appsUsed": 1}),
        ] {
            assert!(
                props_has_connector_marker(&marked),
                "expected connector marker for {marked}"
            );
        }

        for clean in [
            serde_json::json!({}),
            serde_json::json!(null),
            serde_json::json!({"appsUsed": null}),
            serde_json::json!({"appsUsed": []}),
            serde_json::json!({"appsUsed": false}),
            serde_json::json!({"appsUsed": {}}),
            serde_json::json!({"appsUsed": ""}),
            serde_json::json!({"apps_used": []}),
            serde_json::json!({"mention_member_ids": ["00000000-0000-0000-0000-000000000001"]}),
            serde_json::json!({"app_notice": {"kind": "site_off"}}),
            serde_json::json!({"requestedApps": ["gmail"]}),
        ] {
            assert!(
                !props_has_connector_marker(&clean),
                "expected clean props for {clean}"
            );
        }
    }

    #[test]
    fn delivery_scope_rejects_connector_marked_approval_payload() {
        let ws = Uuid::from_u128(10);
        let ch = Uuid::from_u128(20);
        let msg = Uuid::from_u128(30);
        for key in ["appsUsed", "apps_used"] {
            let approval = serde_json::json!({
                "schema": "momo.event.v0",
                "id": msg.to_string(),
                "kind": "approval_request",
                "workspace_id": ws.to_string(),
                "data": {
                    "message_id": msg.to_string(),
                    "channel_id": ch.to_string(),
                    "props": {
                        "approval_id": "abc",
                        key: [{"pluginId": "google-drive", "tool": "read_file", "calls": 1}]
                    }
                }
            });
            assert_eq!(
                extract_delivery_event_scope(&approval, ws),
                Err(DeliveryScopeRejection::ConnectorMarkedPayload),
                "expected ConnectorMarkedPayload for key={key}"
            );
        }
    }

    #[test]
    fn validated_channel_ids_sorts_dedups_and_bounds() {
        let (a, b) = (Uuid::from_u128(2), Uuid::from_u128(1));
        assert_eq!(
            validated_channel_ids(&[a.to_string(), b.to_string(), a.to_string()]),
            Some(vec![b, a])
        );
        assert_eq!(validated_channel_ids(&[]), None);
        assert_eq!(validated_channel_ids(&["bad".into()]), None);
        let over: Vec<String> = (1..=21u128)
            .map(|n| Uuid::from_u128(n).to_string())
            .collect();
        assert_eq!(validated_channel_ids(&over), None);
    }

    #[test]
    fn classify_channel_selection_enforces_private_single_membership_confidential_and_dm_refusal() {
        let (p1, p2, priv1, priv2, dm) = (
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            Uuid::from_u128(3),
            Uuid::from_u128(4),
            Uuid::from_u128(5),
        );
        // Active member on single non-confidential private channel succeeds; public multi succeeds.
        assert_eq!(
            classify_channel_selection(&[priv1], &[(priv1, "private".into(), false, true, false)]),
            Ok(Some(priv1))
        );
        assert_eq!(
            classify_channel_selection(
                &[p1, p2],
                &[
                    (p1, "public".into(), false, false, false),
                    (p2, "public".into(), false, false, false),
                ],
            ),
            Ok(None)
        );
        // Non-member private (regular or confidential, alone or mixed) shares NotFound with missing.
        assert_eq!(
            classify_channel_selection(&[priv1], &[]),
            Err(ChannelSelectionError::NotFound)
        );
        assert_eq!(
            classify_channel_selection(&[priv1], &[(priv1, "private".into(), false, false, false)]),
            Err(ChannelSelectionError::NotFound)
        );
        assert_eq!(
            classify_channel_selection(&[priv1], &[(priv1, "private".into(), false, false, true)]),
            Err(ChannelSelectionError::NotFound)
        );
        assert_eq!(
            classify_channel_selection(
                &[p1, priv1],
                &[
                    (p1, "public".into(), false, true, false),
                    (priv1, "private".into(), false, false, true),
                ],
            ),
            Err(ChannelSelectionError::NotFound)
        );
        // Mixed private + other, archived, DM, and visible confidential channels are refused.
        assert_eq!(
            classify_channel_selection(
                &[p1, priv1],
                &[
                    (p1, "public".into(), false, true, false),
                    (priv1, "private".into(), false, true, false),
                ],
            ),
            Err(ChannelSelectionError::Ineligible)
        );
        assert_eq!(
            classify_channel_selection(
                &[priv1, priv2],
                &[
                    (priv1, "private".into(), false, true, false),
                    (priv2, "private".into(), false, true, false),
                ],
            ),
            Err(ChannelSelectionError::Ineligible)
        );
        assert_eq!(
            classify_channel_selection(&[dm], &[(dm, "dm".into(), false, true, false)]),
            Err(ChannelSelectionError::Ineligible)
        );
        assert_eq!(
            classify_channel_selection(&[priv1], &[(priv1, "private".into(), true, true, false)]),
            Err(ChannelSelectionError::Ineligible)
        );
        assert_eq!(
            classify_channel_selection(&[p1], &[(p1, "public".into(), false, true, true)]),
            Err(ChannelSelectionError::Ineligible)
        );
        assert_eq!(
            classify_channel_selection(&[priv1], &[(priv1, "private".into(), false, true, true)]),
            Err(ChannelSelectionError::Ineligible)
        );
        assert_eq!(
            classify_channel_selection(
                &[p1, p2],
                &[
                    (p1, "public".into(), false, true, false),
                    (p2, "public".into(), false, true, true),
                ],
            ),
            Err(ChannelSelectionError::Ineligible)
        );
    }

    #[test]
    fn destination_host_strips_path_query_and_masked_tail() {
        let now = Utc::now();
        let oort = SubscriptionRow {
            id: Uuid::nil(),
            workspace_id: Uuid::nil(),
            format: SubscriptionFormat::Oort,
            channel_ids: vec![],
            approved_private_channel_id: None,
            url: Some("https://hooks.example.org:8443/v1/private-path?a=b".into()),
            url_masked: None,
            event_kinds: vec!["mention".into()],
            include_body: false,
            enabled: true,
            delivery_failure_count: 0,
            disabled_at: None,
            disabled_reason: None,
            created_by: Uuid::nil(),
            updated_by: Uuid::nil(),
            created_at: now,
            updated_at: now,
        };
        assert_eq!(oort.destination_host(), "hooks.example.org");
        let slack = SubscriptionRow {
            format: SubscriptionFormat::Slack,
            url: None,
            url_masked: Some("hooks.slack.com/••••9999".into()),
            ..oort.clone()
        };
        assert_eq!(slack.destination_host(), "hooks.slack.com");
        let discord = SubscriptionRow {
            format: SubscriptionFormat::Discord,
            url: None,
            url_masked: Some("discord.com/••••1234".into()),
            ..oort
        };
        assert_eq!(discord.destination_host(), "discord.com");
    }

    #[test]
    fn create_fingerprint_is_order_independent_and_sensitive_to_every_field() {
        let (a, b) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let kinds = vec!["mention".to_string(), "approval_request".to_string()];
        let kinds_rev = vec!["approval_request".to_string(), "mention".to_string()];
        let fp1 = subscription_create_fingerprint(
            SubscriptionFormat::Oort,
            &[a, b],
            "https://example.com/hook",
            &kinds,
            false,
            true,
        );
        let fp2 = subscription_create_fingerprint(
            SubscriptionFormat::Oort,
            &[b, a, a],
            "https://example.com/hook",
            &kinds_rev,
            false,
            true,
        );
        assert_eq!(fp1, fp2);
        assert_eq!(fp1.len(), 64);
        assert_ne!(
            fp1,
            subscription_create_fingerprint(
                SubscriptionFormat::Slack,
                &[a, b],
                "https://example.com/hook",
                &kinds,
                false,
                true,
            )
        );
        assert_ne!(
            fp1,
            subscription_create_fingerprint(
                SubscriptionFormat::Oort,
                &[a],
                "https://example.com/hook",
                &kinds,
                false,
                true,
            )
        );
        assert_ne!(
            fp1,
            subscription_create_fingerprint(
                SubscriptionFormat::Oort,
                &[a, b],
                "https://example.com/other",
                &kinds,
                false,
                true,
            )
        );
        assert_ne!(
            fp1,
            subscription_create_fingerprint(
                SubscriptionFormat::Oort,
                &[a, b],
                "https://example.com/hook",
                &["mention".to_string()],
                false,
                true,
            )
        );
        assert_ne!(
            fp1,
            subscription_create_fingerprint(
                SubscriptionFormat::Oort,
                &[a, b],
                "https://example.com/hook",
                &kinds,
                true,
                true,
            )
        );
        assert_ne!(
            fp1,
            subscription_create_fingerprint(
                SubscriptionFormat::Oort,
                &[a, b],
                "https://example.com/hook",
                &kinds,
                false,
                false,
            )
        );
    }

    #[test]
    fn classify_subscription_ownership_change_enforces_private_zero_admin_and_in_channel_scope() {
        let in_admin = Uuid::from_u128(1);
        let out_admin = Uuid::from_u128(2);
        let ws_admins = vec![in_admin, out_admin];

        // Public/workspace subscription: creator loss notifies all workspace admins; non-creator is no-op.
        assert_eq!(
            classify_subscription_ownership_change(false, true, &[], &ws_admins),
            SubscriptionOwnershipAction::NotifyOrphaned {
                recipients: ws_admins.clone()
            }
        );
        assert_eq!(
            classify_subscription_ownership_change(false, false, &[], &ws_admins),
            SubscriptionOwnershipAction::None
        );

        // Private channel with another active workspace admin inside: notify ONLY in-channel admins.
        assert_eq!(
            classify_subscription_ownership_change(true, true, &[in_admin], &ws_admins),
            SubscriptionOwnershipAction::NotifyOrphaned {
                recipients: vec![in_admin]
            }
        );
        assert_eq!(
            classify_subscription_ownership_change(true, false, &[in_admin], &ws_admins),
            SubscriptionOwnershipAction::None
        );

        // Private channel with 0 active workspace admins: auto-pause regardless of creator flag.
        assert_eq!(
            classify_subscription_ownership_change(true, true, &[], &ws_admins),
            SubscriptionOwnershipAction::AutoPauseNoChannelAdmin {
                recipients: ws_admins.clone()
            }
        );
        assert_eq!(
            classify_subscription_ownership_change(true, false, &[], &ws_admins),
            SubscriptionOwnershipAction::AutoPauseNoChannelAdmin {
                recipients: ws_admins
            }
        );
    }

    #[test]
    fn notice_visibility_predicate_fails_closed_on_missing_or_non_public_channel() {
        assert!(
            NOTICE_VISIBILITY_PREDICATE.contains("LEFT JOIN channel c"),
            "visibility predicate must LEFT JOIN channel so missing rows fail closed"
        );
        assert!(
            NOTICE_VISIBILITY_PREDICATE
                .contains("c.id IS NULL OR c.kind <> 'public'::channel_kind"),
            "visibility predicate must treat missing channel rows as non-public (fail-closed)"
        );
    }
}
