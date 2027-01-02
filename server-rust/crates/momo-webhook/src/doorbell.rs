//! ADR-0171 hosted-connection doorbell — the SQL half.
//!
//! Registration is tenant-scoped. Dispatch is a BYPASSRLS poll of this table
//! against `hosted_agent_inbox_counter`, not an outbox producer. Nothing here
//! inserts into `outbox`.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::crypto::{
    masked_doorbell_secret, open_doorbell_secret, seal_doorbell_secret, DoorbellSealError,
};

/// Constant wake body (ADR-0171 D2). No message id, no workspace, no cursor.
pub const DOORBELL_BODY: &[u8] = br#"{"kind":"oort.doorbell.v1"}"#;

pub const DOORBELL_KIND: &str = "oort.doorbell.v1";

/// ADR-0171 증보 (#6712): inbox event kinds that represent delegated work or
/// run-state notices (everything except plain `'message'` chatter).
pub const DOORBELL_WAKE_EVENT_KINDS: [&str; 2] = ["agent_job", "agent_run"];

/// ADR-0171 증보 (#6712): default maximum automatic doorbell fires per
/// connection in any sliding 1-hour window (`MOMO_DOORBELL_HOURLY_CAP`).
pub const DEFAULT_DOORBELL_HOURLY_CAP: u32 = 30;

/// GET/list projection. **There is no sealed or plaintext secret field.**
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoorbellProjection {
    pub url: String,
    pub secret_masked: String,
    pub last_fired_at: Option<DateTime<Utc>>,
    pub last_status: Option<String>,
    /// When this address and key were registered. Another registration of the same connection has another.
    pub registered_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoalesceAction {
    /// First event of a window: fire now.
    Leading,
    /// Window is open: remember a trailing fire, send nothing.
    MarkTrailing,
    /// Window expired with pending events: fire once.
    Trailing,
    /// #3822: a tracked `agent_job` arrived inside an open window and the urgent
    /// minimum gap has passed: fire now instead of waiting for the trailing edge.
    Urgent,
    /// #3822: an `agent_job` arrived inside the urgent minimum gap. Nothing is
    /// consumed; the next poll re-decides (so the job fires as soon as the gap ends).
    Defer,
    /// #6712: only plain `'message'` events arrived while work-only narrowing is on.
    /// Advance `last_seen_inbox_seq` without ringing or changing `pending_trailing`
    /// / `window_started_at`.
    AdvanceOnly,
    /// #6712: an automatic wake would have fired (or armed a trailing wake), but
    /// this connection has reached its sliding 1-hour cap. Consume the watermark
    /// and clear automatic `pending_trailing` without ringing.
    CapSuppressed,
    /// Nothing to do.
    Idle,
}

impl CoalesceAction {
    /// The ledger edge token (`doorbell_rung.code` prefix), `None` for non-fires.
    pub fn edge(self) -> Option<&'static str> {
        match self {
            CoalesceAction::Leading => Some("leading"),
            CoalesceAction::Trailing => Some("trailing"),
            CoalesceAction::Urgent => Some("urgent"),
            _ => None,
        }
    }
}

/// #3822: tracked work (`agent_job`) must not wait out the message cooldown, but a flood
/// of jobs must not become a flood of webhooks either: inside an open window a job fires
/// at most once per `urgent_gap` (the caller passes whether that gap is still running).
/// Plain message events keep ADR-0171 D4 coalescing unchanged.
pub fn coalesce_action_with_jobs(
    new_events: bool,
    new_job_event: bool,
    pending_trailing: bool,
    window_open: bool,
    urgent_gap_open: bool,
) -> CoalesceAction {
    if new_events && new_job_event && window_open {
        return if urgent_gap_open {
            CoalesceAction::Defer
        } else {
            CoalesceAction::Urgent
        };
    }
    coalesce_action(new_events, pending_trailing, window_open)
}

/// Leading-edge + trailing coalescing (ADR-0171 D4).
///
/// RED of the unguarded path is [`CoalesceAction::Leading`] on every
/// `new_events` regardless of `window_open` — a burst then fires once per
/// event instead of ≤2.
pub fn coalesce_action(
    new_events: bool,
    pending_trailing: bool,
    window_open: bool,
) -> CoalesceAction {
    if window_open {
        if new_events {
            return CoalesceAction::MarkTrailing;
        }
        return CoalesceAction::Idle;
    }
    if new_events {
        return CoalesceAction::Leading;
    }
    if pending_trailing {
        return CoalesceAction::Trailing;
    }
    CoalesceAction::Idle
}

/// The unguarded "fire every new event" decision. Exists so AC3 can name the
/// failure mode rather than only the passing one.
pub fn unguarded_fire_every_new_event(new_events: bool) -> bool {
    new_events
}

/// Inputs to [`decide_doorbell_action`] (ADR-0171 증보 / #6712).
///
/// Every narrowing, coalescing, manual-ring, and hourly-cap input is explicit
/// so unit tests and tamper proofs can falsify one condition at a time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DoorbellDecisionInput {
    /// Any new inbox event (`inbox_last_seq > last_seen_inbox_seq`).
    pub has_any_new_event: bool,
    /// New `'agent_job'` or `'agent_run'` event since `last_seen_inbox_seq`.
    pub has_new_wake_event: bool,
    /// New `'agent_job'` event since `last_seen_inbox_seq`.
    pub has_new_job_event: bool,
    /// `hosted_agent_doorbell.pending_trailing`.
    pub pending_trailing: bool,
    /// True only when a human requested 「다시 깨우기」 (`pending_trailing && window_started_at.is_none()`).
    /// Manual rings have their own 60 s / 5-per-hour bound (`hosted_agent_doorbell_ring`)
    /// and are never suppressed by plain-message narrowing or the automatic hourly cap.
    pub manual_ring_pending: bool,
    /// Inside the D4 cooldown window (`window_started_at` within `doorbell_cooldown`).
    pub window_open: bool,
    /// Inside the #3822 urgent minimum gap (`window_started_at` within `doorbell_urgent_gap`).
    pub urgent_gap_open: bool,
    /// #6712: when true, plain `'message'` events alone never ring.
    pub work_only: bool,
    /// #6712: number of automatic fires recorded for this connection in the last hour.
    pub fires_in_last_hour: u32,
    /// #6712: configured maximum automatic fires per connection per sliding hour.
    pub hourly_cap: u32,
}

/// Full per-claim doorbell decision composing ADR-0171 D4, #3822 urgent jobs,
/// ADR-0200 D4 manual rings, and #6712 work-only narrowing + sliding hourly cap.
pub fn decide_doorbell_action(input: DoorbellDecisionInput) -> CoalesceAction {
    if input.manual_ring_pending {
        return CoalesceAction::Trailing;
    }

    let effective_new_events = if input.work_only {
        input.has_new_wake_event
    } else {
        input.has_any_new_event
    };

    let base = coalesce_action_with_jobs(
        effective_new_events,
        input.has_new_job_event,
        input.pending_trailing,
        input.window_open,
        input.urgent_gap_open,
    );

    let hourly_cap_reached = input.fires_in_last_hour >= input.hourly_cap;
    match base {
        CoalesceAction::Leading
        | CoalesceAction::Trailing
        | CoalesceAction::Urgent
        | CoalesceAction::MarkTrailing
        | CoalesceAction::Defer => {
            if hourly_cap_reached {
                CoalesceAction::CapSuppressed
            } else {
                base
            }
        }
        CoalesceAction::Idle => {
            if input.has_any_new_event {
                CoalesceAction::AdvanceOnly
            } else {
                CoalesceAction::Idle
            }
        }
        CoalesceAction::AdvanceOnly | CoalesceAction::CapSuppressed => base,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoorbellClaim {
    pub workspace_id: Uuid,
    pub connection_id: Uuid,
    pub url: String,
    pub secret_sealed: Vec<u8>,
    pub last_seen_inbox_seq: i64,
    pub pending_trailing: bool,
    pub window_started_at: Option<DateTime<Utc>>,
    pub inbox_last_seq: i64,
    /// An `agent_job` inbox event newer than `last_seen_inbox_seq` exists (#3822).
    pub has_new_job: bool,
    /// An `agent_job` or `agent_run` inbox event newer than `last_seen_inbox_seq` exists (#6712).
    pub has_new_wake_event: bool,
    /// Number of automatic fires recorded for this connection in the last hour (#6712).
    pub fires_in_last_hour: i64,
    /// Database transaction clock (`now()`), so window/gap math matches SQL timestamps.
    pub db_now: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DoorbellRegisterError {
    #[error("hosted connection not found")]
    NotFound,
    #[error("doorbell requires an active hosted connection")]
    NotActive,
    #[error("{0}")]
    Seal(DoorbellSealError),
}

pub async fn register_doorbell_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    actor_member_id: Uuid,
    url: &str,
    secret: &str,
    master_key: &str,
) -> Result<Result<DoorbellProjection, DoorbellRegisterError>, DbError> {
    let row = sqlx::query(
        "SELECT hc.status::text AS status, \
                EXISTS ( \
                  SELECT 1 FROM team_agent_lifecycle tal \
                   WHERE tal.workspace_id = hc.workspace_id \
                     AND tal.agent_member_id = hc.agent_member_id \
                     AND tal.archived_at IS NOT NULL \
                ) AS agent_archived \
           FROM hosted_agent_connection hc \
          WHERE hc.workspace_id = $1 AND hc.id = $2 \
          FOR UPDATE OF hc",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(Err(DoorbellRegisterError::NotFound));
    };
    let status: String = row.try_get("status")?;
    let agent_archived: bool = row.try_get("agent_archived")?;
    if status != "active" || agent_archived {
        return Ok(Err(DoorbellRegisterError::NotActive));
    }
    let sealed = match seal_doorbell_secret(secret, master_key) {
        Ok(sealed) => sealed,
        Err(error) => return Ok(Err(DoorbellRegisterError::Seal(error))),
    };
    let masked = masked_doorbell_secret(secret);
    let current_seq: i64 = sqlx::query_scalar(
        "SELECT COALESCE( \
            (SELECT last_seq FROM hosted_agent_inbox_counter \
              WHERE workspace_id = $1 AND connection_id = $2), \
            0)",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_one(&mut *conn)
    .await?;
    let row = sqlx::query(
        "INSERT INTO hosted_agent_doorbell \
           (workspace_id, connection_id, url, secret_sealed, secret_masked, \
            registered_by, last_seen_inbox_seq, pending_trailing, window_started_at, \
            last_fired_at, last_status, updated_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, false, NULL, NULL, NULL, now()) \
         ON CONFLICT (connection_id) DO UPDATE SET \
            url = EXCLUDED.url, \
            secret_sealed = EXCLUDED.secret_sealed, \
            secret_masked = EXCLUDED.secret_masked, \
            registered_by = EXCLUDED.registered_by, \
            registered_at = now(), \
            last_seen_inbox_seq = EXCLUDED.last_seen_inbox_seq, \
            pending_trailing = false, \
            window_started_at = NULL, \
            last_fired_at = NULL, \
            last_status = NULL, \
            updated_at = now() \
         RETURNING url, secret_masked, last_fired_at, last_status, registered_at",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(url)
    .bind(sealed)
    .bind(&masked)
    .bind(actor_member_id)
    .bind(current_seq)
    .fetch_one(&mut *conn)
    .await?;
    Ok(Ok(decode_projection(&row)?))
}

/// Whether a doorbell that was just registered is rung to try it (ADR-0171 증보, #8092).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FirstRing {
    /// The sender's next drain rings it.
    Asked,
    /// This connection was rung too lately. It is registered all the same.
    TooSoon { next_allowed_at: DateTime<Utc> },
}

/// Ask for the ring that tries a new registration, in its transaction. The caller holds the doorbell's row, having just written
/// it. It is counted with the rings people ask for ([`RingWindow`]): registering again and again is not a way around the bound.
pub async fn ask_first_ring_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    actor_member_id: Uuid,
) -> Result<FirstRing, DbError> {
    let window = ring_window_in_tx(conn, workspace_id, connection_id).await?;
    if let Some(next_allowed_at) = window.next_allowed_at() {
        return Ok(FirstRing::TooSoon { next_allowed_at });
    }
    rearm_doorbell_in_tx(conn, workspace_id, connection_id).await?;
    record_ring_in_tx(conn, workspace_id, connection_id, actor_member_id, window).await?;
    Ok(FirstRing::Asked)
}

pub async fn unregister_doorbell_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<Option<DoorbellProjection>, DbError> {
    let row = sqlx::query(
        "DELETE FROM hosted_agent_doorbell \
          WHERE workspace_id = $1 AND connection_id = $2 \
        RETURNING url, secret_masked, last_fired_at, last_status, registered_at",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref()
        .map(decode_projection)
        .transpose()
        .map_err(DbError::from)
}

/// ADR-0200 D4 「다시 깨우기」 abuse bound: at most one manual ring per minute and five
/// per hour, per connection.
pub const RING_COOLDOWN_SECONDS: i64 = 60;
pub const RING_HOURLY_LIMIT: i64 = 5;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RingOutcome {
    /// The doorbell is re-armed; the sender's next drain fires it. `next_allowed_at`
    /// is when the next one may be asked for: after the cooldown, and after the fifth in an
    /// hour when the first of them is an hour old.
    Requested {
        requested_at: DateTime<Utc>,
        next_allowed_at: DateTime<Utc>,
    },
    NotFound,
    /// Not an active member who is an admin, the connection's creator or the agent's owner.
    NotAllowed,
    NotActive,
    NotRegistered,
    /// Too soon after the last ring (`retry_after_seconds` ≥ 1).
    Cooldown {
        retry_after_seconds: i64,
    },
    /// Five already in the last hour.
    HourlyLimit {
        retry_after_seconds: i64,
    },
}

/// A person asks the doorbell to ring NOW, ahead of any new inbox event.
///
/// Allowed for a workspace admin, the person who created the connection, or the
/// agent's recorded owner — `actor_is_admin` is the caller's verdict on the first, this reads
/// the second. Locks are taken in the order the disconnect takes them (HAP-E6): the
/// connection row `FOR KEY SHARE` first (compatible with a claim's `FOR SHARE`, conflicts
/// with a disconnect's `FOR UPDATE`), the doorbell row `FOR UPDATE` second — which also
/// serializes concurrent rings so the cooldown cannot be raced. A ring re-arms the existing row (`pending_trailing = true`,
/// `window_started_at = NULL`); the sender then fires the same content-free signal
/// through the same egress policy as any other ring. Nothing is sent from here.
pub async fn request_manual_ring_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    actor_member_id: Uuid,
    actor_is_admin: bool,
) -> Result<RingOutcome, DbError> {
    let connection = sqlx::query(
        "SELECT hc.status::text AS status, hc.created_by, a.owner_human_id, \
                EXISTS ( \
                  SELECT 1 FROM team_agent_lifecycle tal \
                   WHERE tal.workspace_id = hc.workspace_id \
                     AND tal.agent_member_id = hc.agent_member_id \
                     AND tal.archived_at IS NOT NULL \
                ) AS agent_archived \
           FROM hosted_agent_connection hc \
           LEFT JOIN agent a \
             ON a.workspace_id = hc.workspace_id AND a.member_id = hc.agent_member_id \
          WHERE hc.workspace_id = $1 AND hc.id = $2 \
          FOR KEY SHARE OF hc",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(connection) = connection else {
        return Ok(RingOutcome::NotFound);
    };
    let created_by: Option<Uuid> = connection.try_get("created_by")?;
    let owner: Option<Uuid> = connection.try_get("owner_human_id")?;
    if !actor_is_admin && created_by != Some(actor_member_id) && owner != Some(actor_member_id) {
        return Ok(RingOutcome::NotAllowed);
    }
    let status: String = connection.try_get("status")?;
    let agent_archived: bool = connection.try_get("agent_archived")?;
    if status != "active" || agent_archived {
        return Ok(RingOutcome::NotActive);
    }
    if !hold_doorbell_in_tx(conn, workspace_id, connection_id).await? {
        return Ok(RingOutcome::NotRegistered);
    }

    let window = ring_window_in_tx(conn, workspace_id, connection_id).await?;
    if let Some(refused) = window.refused() {
        return Ok(refused);
    }
    rearm_doorbell_in_tx(conn, workspace_id, connection_id).await?;
    let next_allowed_at =
        record_ring_in_tx(conn, workspace_id, connection_id, actor_member_id, window).await?;
    Ok(RingOutcome::Requested {
        requested_at: window.now,
        next_allowed_at,
    })
}

/// Whole seconds from `now` until `at`, what a `Retry-After` says: never fewer than there are.
pub fn seconds_until(at: DateTime<Utc>, now: DateTime<Utc>) -> i64 {
    ((at - now).num_milliseconds() + 999)
        .div_euclid(1_000)
        .max(1)
}

/// How often people have lately asked for one connection to be woken, on the database's clock. **The one count**: 「다시 깨우기」
/// and 「다시 부르기」 (ADR-0162 증보 27) are both in `hosted_agent_doorbell_ring`, so going from one to the other gains nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RingWindow {
    pub now: DateTime<Utc>,
    pub last_at: Option<DateTime<Utc>>,
    pub hour_count: i64,
    pub oldest_in_hour: Option<DateTime<Utc>>,
}

impl RingWindow {
    /// When the minute after the last one is over, and when the first of five is an hour old.
    fn bounds(&self) -> (Option<DateTime<Utc>>, Option<DateTime<Utc>>) {
        let rested = self
            .last_at
            .map(|last| last + chrono::Duration::seconds(RING_COOLDOWN_SECONDS));
        let freed = self
            .oldest_in_hour
            .filter(|_| self.hour_count >= RING_HOURLY_LIMIT)
            .map(|oldest| oldest + chrono::Duration::hours(1));
        (rested, freed)
    }

    /// When the next one is allowed, the later of the two bounds. `None`: now. Whoever is refused is refused until this very
    /// moment.
    pub fn next_allowed_at(&self) -> Option<DateTime<Utc>> {
        let (rested, freed) = self.bounds();
        rested.max(freed).filter(|at| *at > self.now)
    }

    /// What 「다시 깨우기」 is refused with, named after the bound that holds it longest.
    fn refused(&self) -> Option<RingOutcome> {
        let next = self.next_allowed_at()?;
        let retry_after_seconds = seconds_until(next, self.now);
        let (_, freed) = self.bounds();
        Some(if freed == Some(next) {
            RingOutcome::HourlyLimit {
                retry_after_seconds,
            }
        } else {
            RingOutcome::Cooldown {
                retry_after_seconds,
            }
        })
    }

    /// The window with one more in it, asked for now.
    fn and_one(self) -> Self {
        RingWindow {
            now: self.now,
            last_at: Some(self.now),
            hour_count: self.hour_count + 1,
            oldest_in_hour: self.oldest_in_hour.or(Some(self.now)),
        }
    }
}

/// The windows of `connections`, every one of them, in one statement.
pub async fn ring_windows_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connections: &[Uuid],
) -> Result<HashMap<Uuid, RingWindow>, DbError> {
    if connections.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query(
        "SELECT c.id, clock.now, max(g.requested_at) AS last_at, \
                count(g.id) FILTER (WHERE g.requested_at > clock.now - interval '1 hour') AS hour_count, \
                min(g.requested_at) FILTER (WHERE g.requested_at > clock.now - interval '1 hour') AS oldest_in_hour \
           FROM (SELECT clock_timestamp() AS now) clock \
          CROSS JOIN unnest($2::uuid[]) AS c(id) \
           LEFT JOIN hosted_agent_doorbell_ring g ON g.workspace_id = $1 AND g.connection_id = c.id \
          GROUP BY c.id, clock.now",
    )
    .bind(workspace_id)
    .bind(connections)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            let window = RingWindow {
                now: row.try_get("now")?,
                last_at: row.try_get("last_at")?,
                hour_count: row.try_get("hour_count")?,
                oldest_in_hour: row.try_get("oldest_in_hour")?,
            };
            Ok((row.try_get("id")?, window))
        })
        .collect()
}

/// The window of one connection. Whoever goes on to [`record_ring_in_tx`] holds a lock that everybody else who does so for this
/// connection waits for, so two at once see each other: the doorbell row where there is a doorbell, and otherwise the
/// connection `FOR NO KEY UPDATE`. The window is read after the lock, in a statement of its own.
pub async fn ring_window_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<RingWindow, DbError> {
    let windows = ring_windows_in_tx(conn, workspace_id, &[connection_id]).await?;
    let window = windows.get(&connection_id).copied();
    Ok(window.ok_or(sqlx::Error::RowNotFound)?)
}

/// Count one more in `window`, which has room for it ([`RingWindow::next_allowed_at`] is `None`). Returns when the next is
/// allowed.
pub async fn record_ring_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    actor_member_id: Uuid,
    window: RingWindow,
) -> Result<DateTime<Utc>, DbError> {
    sqlx::query(
        "INSERT INTO hosted_agent_doorbell_ring (workspace_id, connection_id, requested_by, requested_at) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(actor_member_id)
    .bind(window.now)
    .execute(&mut *conn)
    .await?;
    // A row counts for an hour here, and for as long as a call waits in what a wake address answers: a day.
    sqlx::query(
        "DELETE FROM hosted_agent_doorbell_ring \
          WHERE workspace_id = $1 AND connection_id = $2 \
            AND requested_at < now() - interval '1 day'",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .execute(&mut *conn)
    .await?;
    Ok(window.and_one().next_allowed_at().unwrap_or(window.now))
}

/// When people asked for this connection to be woken, the last day's.
pub async fn ring_requests_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<Vec<DateTime<Utc>>, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT requested_at FROM hosted_agent_doorbell_ring \
          WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_all(&mut *conn)
    .await?)
}

/// Hold the connection's doorbell, as everybody who rings it does. `false`: there is none.
pub async fn hold_doorbell_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, DbError> {
    let registered: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM hosted_agent_doorbell \
          WHERE workspace_id = $1 AND connection_id = $2 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(registered.is_some())
}

/// Have the sender fire this doorbell on its next drain, whatever window is open.
pub async fn rearm_doorbell_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE hosted_agent_doorbell \
            SET pending_trailing = true, window_started_at = NULL, updated_at = now() \
          WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

pub async fn load_doorbell_projection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<Option<DoorbellProjection>, DbError> {
    let row = sqlx::query(
        "SELECT url, secret_masked, last_fired_at, last_status, registered_at \
           FROM hosted_agent_doorbell \
          WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref()
        .map(decode_projection)
        .transpose()
        .map_err(DbError::from)
}

pub async fn list_doorbell_projections_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Vec<(Uuid, DoorbellProjection)>, DbError> {
    let rows = sqlx::query(
        "SELECT connection_id, url, secret_masked, last_fired_at, last_status, registered_at \
           FROM hosted_agent_doorbell WHERE workspace_id = $1",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        out.push((row.try_get("connection_id")?, decode_projection(row)?));
    }
    Ok(out)
}

fn decode_projection(row: &sqlx::postgres::PgRow) -> Result<DoorbellProjection, sqlx::Error> {
    Ok(DoorbellProjection {
        url: row.try_get("url")?,
        secret_masked: row.try_get("secret_masked")?,
        last_fired_at: row.try_get("last_fired_at")?,
        last_status: row.try_get("last_status")?,
        registered_at: row.try_get("registered_at")?,
    })
}

/// Claim doorbells that have new inbox events or an expired trailing window.
///
/// `urgent_gap_ms` keeps a connection whose only news is a job inside the urgent gap out of the
/// claim set altogether when it is still below `hourly_cap` (the sender would `Defer` it without
/// consuming anything, and a batch of such rows would be re-claimed in a hot loop, starving the
/// connections behind them). Connections already at or above `hourly_cap` are still claimed once
/// so the sender can consume their watermark via `CapSuppressed` without firing.
/// `cooldown_ms` is the D4 window. The sender re-checks `window_open` in
/// process against `db_now` because the SQL prefilter is a wake set, not the decision.
pub async fn claim_doorbell_batch(
    conn: &mut PgConnection,
    batch_size: i64,
    cooldown_ms: i64,
    urgent_gap_ms: i64,
    hourly_cap: i64,
) -> Result<Vec<DoorbellClaim>, sqlx::Error> {
    let rows = sqlx::query(
        "WITH claimed AS ( \
             SELECT d.connection_id \
               FROM hosted_agent_doorbell d \
               JOIN hosted_agent_connection hc \
                 ON hc.workspace_id = d.workspace_id AND hc.id = d.connection_id \
               LEFT JOIN hosted_agent_inbox_counter c \
                 ON c.workspace_id = d.workspace_id AND c.connection_id = d.connection_id \
              WHERE hc.status = 'active' \
                AND NOT EXISTS ( \
                  SELECT 1 FROM team_agent_lifecycle tal \
                   WHERE tal.workspace_id = hc.workspace_id \
                     AND tal.agent_member_id = hc.agent_member_id \
                     AND tal.archived_at IS NOT NULL \
                ) \
                AND ( \
                      COALESCE(c.last_seq, 0) > d.last_seen_inbox_seq \
                   OR (d.pending_trailing AND ( \
                         d.window_started_at IS NULL \
                      OR d.window_started_at <= now() - ($2::bigint * interval '1 millisecond') \
                   )) \
                ) \
                AND NOT ( \
                      COALESCE(d.window_started_at > now() - ($3::bigint * interval '1 millisecond'), false) \
                  AND (SELECT count(*)::bigint \
                         FROM unnest(d.recent_fired_at) AS ts \
                        WHERE ts > now() - interval '1 hour') < $4 \
                  AND EXISTS (SELECT 1 FROM hosted_agent_inbox_event je \
                               WHERE je.workspace_id = d.workspace_id \
                                 AND je.connection_id = d.connection_id \
                                 AND je.inbox_seq > d.last_seen_inbox_seq \
                                 AND je.inbox_seq <= COALESCE(c.last_seq, 0) \
                                 AND je.event_kind = 'agent_job') \
                ) \
              ORDER BY d.connection_id \
              FOR UPDATE OF d SKIP LOCKED \
              LIMIT $1 \
         ) \
         SELECT d.workspace_id, d.connection_id, d.url, d.secret_sealed, \
                d.last_seen_inbox_seq, d.pending_trailing, d.window_started_at, \
                COALESCE(c.last_seq, 0) AS inbox_last_seq, \
                EXISTS (SELECT 1 FROM hosted_agent_inbox_event e \
                         WHERE e.workspace_id = d.workspace_id \
                           AND e.connection_id = d.connection_id \
                           AND e.inbox_seq > d.last_seen_inbox_seq \
                           AND e.inbox_seq <= COALESCE(c.last_seq, 0) \
                           AND e.event_kind = 'agent_job') AS has_new_job, \
                EXISTS (SELECT 1 FROM hosted_agent_inbox_event e \
                         WHERE e.workspace_id = d.workspace_id \
                           AND e.connection_id = d.connection_id \
                           AND e.inbox_seq > d.last_seen_inbox_seq \
                           AND e.inbox_seq <= COALESCE(c.last_seq, 0) \
                           AND e.event_kind IN ('agent_job', 'agent_run')) AS has_new_wake_event, \
                (SELECT count(*)::bigint \
                   FROM unnest(d.recent_fired_at) AS ts \
                  WHERE ts > now() - interval '1 hour') AS fires_in_last_hour, \
                now() AS db_now \
           FROM hosted_agent_doorbell d \
           JOIN claimed x ON x.connection_id = d.connection_id \
           LEFT JOIN hosted_agent_inbox_counter c \
             ON c.workspace_id = d.workspace_id AND c.connection_id = d.connection_id",
    )
    .bind(batch_size)
    .bind(cooldown_ms)
    .bind(urgent_gap_ms)
    .bind(hourly_cap.max(1))
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        out.push(DoorbellClaim {
            workspace_id: row.try_get("workspace_id")?,
            connection_id: row.try_get("connection_id")?,
            url: row.try_get("url")?,
            secret_sealed: row.try_get("secret_sealed")?,
            last_seen_inbox_seq: row.try_get("last_seen_inbox_seq")?,
            pending_trailing: row.try_get("pending_trailing")?,
            window_started_at: row.try_get("window_started_at")?,
            inbox_last_seq: row.try_get("inbox_last_seq")?,
            has_new_job: row.try_get("has_new_job")?,
            has_new_wake_event: row.try_get("has_new_wake_event")?,
            fires_in_last_hour: row.try_get("fires_in_last_hour")?,
            db_now: row.try_get("db_now")?,
        });
    }
    Ok(out)
}

pub fn open_claimed_secret(
    claim: &DoorbellClaim,
    master_key: &str,
) -> Result<String, DoorbellSealError> {
    open_doorbell_secret(&claim.secret_sealed, master_key)
}

pub async fn mark_trailing_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    last_seen_inbox_seq: i64,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE hosted_agent_doorbell \
            SET last_seen_inbox_seq = $3, \
                pending_trailing = true, \
                updated_at = now() \
          WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(last_seen_inbox_seq)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Advance `last_seen_inbox_seq` for plain-message-only updates when work-only
/// narrowing is on (#6712). Preserves `pending_trailing`, `window_started_at`,
/// `recent_fired_at`, and `last_fired_at`.
pub async fn advance_seen_only_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    last_seen_inbox_seq: i64,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE hosted_agent_doorbell \
            SET last_seen_inbox_seq = GREATEST(last_seen_inbox_seq, $3), \
                updated_at = now() \
          WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(last_seen_inbox_seq)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Suppress an automatic wake because the connection has reached its sliding
/// 1-hour fire cap (#6712). Advances `last_seen_inbox_seq` and clears automatic
/// `pending_trailing` so events stay in the inbox without ringing; leaves
/// `window_started_at`, `recent_fired_at`, and `last_fired_at` untouched.
pub async fn suppress_for_cap_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    last_seen_inbox_seq: i64,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE hosted_agent_doorbell \
            SET last_seen_inbox_seq = GREATEST(last_seen_inbox_seq, $3), \
                pending_trailing = false, \
                updated_at = now() \
          WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(last_seen_inbox_seq)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Consume the wake and start the cooldown window **before** the HTTP hop, so
/// two senders cannot both fire the same leading edge. `last_fired_at` is
/// written afterwards by [`record_doorbell_fire_in_tx`]. When
/// `record_hourly_fire` is true (automatic fires, not manual 「다시 깨우기」),
/// prunes timestamps older than 1 hour from `recent_fired_at` and appends
/// `now()` in the same statement (#6712).
pub async fn consume_for_fire_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    last_seen_inbox_seq: i64,
    record_hourly_fire: bool,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE hosted_agent_doorbell \
            SET last_seen_inbox_seq = $3, \
                pending_trailing = false, \
                window_started_at = now(), \
                recent_fired_at = CASE \
                  WHEN $4 THEN array_append( \
                    COALESCE( \
                      ARRAY( \
                        SELECT ts FROM unnest(recent_fired_at) AS ts \
                         WHERE ts > now() - interval '1 hour' \
                      ), \
                      '{}'::timestamptz[] \
                    ), \
                    now() \
                  ) \
                  ELSE recent_fired_at \
                END, \
                updated_at = now() \
          WHERE workspace_id = $1 AND connection_id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(last_seen_inbox_seq)
    .bind(record_hourly_fire)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// How a ring went. Only for the registration that was rung (`secret_sealed`, sealed anew by each): while the ring was under way
/// somebody may have registered another address or key, and it says nothing about that one.
pub async fn record_doorbell_fire_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    secret_sealed: &[u8],
    last_status: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE hosted_agent_doorbell \
            SET last_fired_at = now(), \
                last_status = $3, \
                updated_at = now() \
          WHERE workspace_id = $1 AND connection_id = $2 AND secret_sealed = $4",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(last_status)
    .bind(secret_sealed)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// At most this many `doorbell_rung` rows per run (#3822): a run that waits for hours must
/// not grow its ledger by one row per cooldown.
pub const DOORBELL_RUNG_PER_RUN_CAP: i64 = 10;
/// At most this many waiting runs get a row per ring.
pub const DOORBELL_RUNG_RUNS_PER_RING: i64 = 20;

/// Closed `doorbell_rung.code`: `<edge>_<ok|failed>`. No HTTP status, host or reason
/// (those stay on `hosted_agent_doorbell.last_status` and the audit log).
pub fn doorbell_rung_code(edge: &str, delivered: bool) -> String {
    format!("{edge}_{}", if delivered { "ok" } else { "failed" })
}

/// Record a ring on every run of this connection's agent that is still waiting to be
/// claimed (`queued`, no `claimed` row), through `agent_run_event_append` (SECURITY
/// INVOKER, no lock). Bounded per run and per ring. Returns the rows written.
pub async fn record_doorbell_rung_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    edge: &str,
    delivered: bool,
) -> Result<u64, DbError> {
    sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
        .bind(workspace_id.to_string())
        .execute(&mut *conn)
        .await?;
    let code = doorbell_rung_code(edge, delivered);
    let rows = sqlx::query(
        "SELECT agent_run_event_append(r.workspace_id, r.id, 'doorbell_rung', NULL, $3, NULL, NULL) \
           FROM agent_run r \
           JOIN hosted_agent_connection hc \
             ON hc.workspace_id = r.workspace_id AND hc.agent_member_id = r.agent_member_id \
          WHERE r.workspace_id = $1 AND hc.id = $2 \
            AND r.status = 'queued' \
            AND NOT EXISTS (SELECT 1 FROM agent_run_event c \
                             WHERE c.workspace_id = r.workspace_id AND c.run_id = r.id \
                               AND c.kind = 'claimed') \
            AND (SELECT count(*) FROM agent_run_event d \
                  WHERE d.workspace_id = r.workspace_id AND d.run_id = r.id \
                    AND d.kind = 'doorbell_rung') < $4 \
          ORDER BY r.created_at DESC \
          LIMIT $5",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(code)
    .bind(DOORBELL_RUNG_PER_RUN_CAP)
    .bind(DOORBELL_RUNG_RUNS_PER_RING)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.len() as u64)
}

/// The payload bytes that leave the process. Typed serialization is forbidden:
/// a struct round-trip could add an identifier and break D2.
pub fn doorbell_body() -> &'static [u8] {
    DOORBELL_BODY
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_burst_inside_an_open_window_is_two_fires_not_one_per_event() {
        // tick 0: first event, window closed → leading
        assert_eq!(coalesce_action(true, false, false), CoalesceAction::Leading);
        // ticks 1..n: more events, window open → trailing mark, no fire
        assert_eq!(
            coalesce_action(true, false, true),
            CoalesceAction::MarkTrailing
        );
        assert_eq!(
            coalesce_action(true, true, true),
            CoalesceAction::MarkTrailing
        );
        // window expired with pending → one trailing fire
        assert_eq!(
            coalesce_action(false, true, false),
            CoalesceAction::Trailing
        );
    }

    /// RED of AC3: dropping the `window_open` guard fires once per event.
    #[test]
    fn removing_coalesce_would_fire_every_event_in_a_burst() {
        let events = 5;
        let mut guarded = 0;
        let mut unguarded = 0;
        let mut pending = false;
        let mut window_open = false;
        for i in 0..events {
            if unguarded_fire_every_new_event(true) {
                unguarded += 1;
            }
            match coalesce_action(true, pending, window_open) {
                CoalesceAction::Leading | CoalesceAction::Trailing => {
                    guarded += 1;
                    window_open = true;
                    pending = false;
                }
                CoalesceAction::MarkTrailing => pending = true,
                CoalesceAction::Idle => {}
                CoalesceAction::Urgent
                | CoalesceAction::Defer
                | CoalesceAction::AdvanceOnly
                | CoalesceAction::CapSuppressed => {
                    unreachable!("coalesce_action never returns job-only or #6712 actions")
                }
            }
            if i == 0 {
                window_open = true;
            }
        }
        // expire window
        if coalesce_action(false, pending, false) == CoalesceAction::Trailing {
            guarded += 1;
        }
        assert_eq!(
            unguarded, 5,
            "the unguarded path is the red: 5 events, 5 fires"
        );
        assert_eq!(
            guarded, 2,
            "removing coalesce_action would fail this assertion"
        );
    }

    #[test]
    fn a_job_skips_the_cooldown_but_not_the_urgent_gap() {
        // window open, a job arrives, the gap has passed -> fire now
        assert_eq!(
            coalesce_action_with_jobs(true, true, false, true, false),
            CoalesceAction::Urgent
        );
        // inside the urgent gap -> defer (not consumed, so not lost)
        assert_eq!(
            coalesce_action_with_jobs(true, true, false, true, true),
            CoalesceAction::Defer
        );
        // a message-only event keeps ADR-0171 D4: coalesced
        assert_eq!(
            coalesce_action_with_jobs(true, false, false, true, false),
            CoalesceAction::MarkTrailing
        );
        // window closed: ordinary leading edge, job or not
        assert_eq!(
            coalesce_action_with_jobs(true, true, false, false, false),
            CoalesceAction::Leading
        );
    }

    /// RED of the flood bound: a burst of jobs inside one window must fire at most once
    /// per urgent gap. The unbounded variant (`Urgent` whenever a job is new) fires per job.
    #[test]
    fn a_job_burst_is_bounded_by_the_urgent_gap_not_one_fire_per_job() {
        let mut fires = 0;
        let mut gap_open = false;
        for tick in 0..20 {
            // 20 ticks, a new job each tick, window open the whole time; the gap closes
            // every 10th tick (fire resets it).
            match coalesce_action_with_jobs(true, true, false, true, gap_open) {
                CoalesceAction::Urgent => {
                    fires += 1;
                    gap_open = true;
                }
                CoalesceAction::Defer => {}
                other => panic!("unexpected {other:?}"),
            }
            if tick % 10 == 9 {
                gap_open = false;
            }
        }
        assert_eq!(fires, 2, "unbounded would be 20");
    }

    #[test]
    fn the_rung_code_is_a_closed_token_that_fits_the_ledger_check() {
        for edge in ["leading", "trailing", "urgent"] {
            for delivered in [true, false] {
                let code = doorbell_rung_code(edge, delivered);
                assert!(
                    !code.is_empty()
                        && code.len() <= 64
                        && code
                            .chars()
                            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'),
                    "{code}"
                );
            }
        }
        assert_eq!(doorbell_rung_code("urgent", false), "urgent_failed");
    }

    #[test]
    fn the_payload_is_the_constant_and_names_no_identifier() {
        let body = std::str::from_utf8(doorbell_body()).expect("utf8");
        assert_eq!(body, r#"{"kind":"oort.doorbell.v1"}"#);
        for forbidden in ["workspace", "message", "connection", "inbox", "id"] {
            assert!(
                !body.to_ascii_lowercase().contains(forbidden),
                "D2 forbids identifiers in the payload; found {forbidden} in {body}"
            );
        }
    }

    /// One a minute and five an hour, and the moment the next is allowed is the later of the two.
    #[test]
    fn the_next_turn_is_after_a_minute_and_after_the_fifth_when_the_first_is_an_hour_old() {
        let now = Utc::now();
        let ago = |seconds: i64| now - chrono::Duration::seconds(seconds);
        let window = |last: Option<i64>, hour_count, oldest: Option<i64>| RingWindow {
            now,
            last_at: last.map(ago),
            hour_count,
            oldest_in_hour: oldest.map(ago),
        };
        for (window, next, refused) in [
            (window(None, 0, None), None, None),
            (window(Some(7_200), 0, None), None, None),
            (
                window(Some(59), 1, Some(59)),
                Some(1),
                Some(RingOutcome::Cooldown {
                    retry_after_seconds: 1,
                }),
            ),
            (window(Some(60), 4, Some(3_000)), None, None),
            (
                window(Some(60), 5, Some(3_000)),
                Some(600),
                Some(RingOutcome::HourlyLimit {
                    retry_after_seconds: 600,
                }),
            ),
            // The fifth was a moment ago and the first ten minutes: it is the hour that holds, and that is said.
            (
                window(Some(10), 5, Some(600)),
                Some(3_000),
                Some(RingOutcome::HourlyLimit {
                    retry_after_seconds: 3_000,
                }),
            ),
            (
                window(Some(10), 5, Some(3_590)),
                Some(50),
                Some(RingOutcome::Cooldown {
                    retry_after_seconds: 50,
                }),
            ),
        ] {
            let next = next.map(|seconds| now + chrono::Duration::seconds(seconds));
            assert_eq!(window.next_allowed_at(), next, "{window:?}");
            assert_eq!(window.refused(), refused, "{window:?}");
        }
        // Never fewer seconds than there are: whoever comes back when told to is not refused again.
        for (millis, seconds) in [(1, 1), (999, 1), (1_000, 1), (1_001, 2), (59_400, 60)] {
            let at = now + chrono::Duration::milliseconds(millis);
            assert_eq!(seconds_until(at, now), seconds, "{millis}");
        }
        // The one that was just taken counts: after the fifth the next is not a minute away.
        let fifth = window(Some(60), 4, Some(3_000)).and_one();
        let when = now + chrono::Duration::seconds(600);
        assert_eq!(fifth.next_allowed_at(), Some(when));
        let first = window(None, 0, None).and_one();
        let when = now + chrono::Duration::seconds(RING_COOLDOWN_SECONDS);
        assert_eq!(first.next_allowed_at(), Some(when));
    }

    #[test]
    fn migration_080_adds_no_outbox_producer_trigger() {
        let sql = include_str!("../../../../server/Migrations/080_hosted_agent_doorbell.sql");
        let uncommented: String = sql
            .lines()
            .filter(|line| !line.trim_start().starts_with("--"))
            .collect();
        let upper = uncommented.to_ascii_uppercase();
        let lower = uncommented.to_ascii_lowercase();
        assert!(
            !upper.contains("CREATE TRIGGER"),
            "AC7: adding a trigger to 080 is the red — doorbell dispatch must poll, not enqueue"
        );
        assert!(
            !lower.contains("insert into outbox"),
            "AC7: 080 must not write outbox rows"
        );
        assert!(
            !lower.contains("enqueue_"),
            "AC7: 080 must not grow an enqueue helper"
        );
    }

    // -- ADR-0171 증보 (#6712): work-only narrowing + sliding hourly cap ----

    fn base_decision() -> DoorbellDecisionInput {
        DoorbellDecisionInput {
            has_any_new_event: false,
            has_new_wake_event: false,
            has_new_job_event: false,
            pending_trailing: false,
            manual_ring_pending: false,
            window_open: false,
            urgent_gap_open: false,
            work_only: true,
            fires_in_last_hour: 0,
            hourly_cap: DEFAULT_DOORBELL_HOURLY_CAP,
        }
    }

    /// AC1 + AC7: plain message-only inbox updates never ring when work_only is on
    /// (both outside and inside an open cooldown window), and advance the watermark
    /// without arming a trailing wake. Removing the `work_only` check turns this RED.
    #[test]
    fn plain_message_only_does_not_ring_when_narrowing_is_on() {
        let mut outside = base_decision();
        outside.has_any_new_event = true;
        assert_eq!(
            decide_doorbell_action(outside),
            CoalesceAction::AdvanceOnly,
            "AC1/AC7 red: removing work_only narrowing would return Leading"
        );
        assert_eq!(decide_doorbell_action(outside).edge(), None);

        let mut inside_window = base_decision();
        inside_window.has_any_new_event = true;
        inside_window.window_open = true;
        assert_eq!(
            decide_doorbell_action(inside_window),
            CoalesceAction::AdvanceOnly,
            "AC1/AC7 red: plain messages inside an open window must not arm MarkTrailing"
        );

        // An existing pending trailing wake from an earlier agent_run still fires once the
        // window expires, even if only a plain message arrived meanwhile.
        let mut prior_trailing_due = base_decision();
        prior_trailing_due.has_any_new_event = true;
        prior_trailing_due.pending_trailing = true;
        prior_trailing_due.window_open = false;
        assert_eq!(
            decide_doorbell_action(prior_trailing_due),
            CoalesceAction::Trailing
        );
    }

    /// AC2: delegated work (`agent_job`) and run notices (`agent_run`) keep the
    /// exact existing cadence rules when narrowing is on.
    #[test]
    fn work_jobs_and_run_notices_keep_existing_cadence_when_narrowing_is_on() {
        // agent_job: window closed -> Leading
        let mut job = base_decision();
        job.has_any_new_event = true;
        job.has_new_wake_event = true;
        job.has_new_job_event = true;
        assert_eq!(decide_doorbell_action(job), CoalesceAction::Leading);

        // agent_job: window open + urgent_gap open -> Defer
        job.window_open = true;
        job.urgent_gap_open = true;
        assert_eq!(decide_doorbell_action(job), CoalesceAction::Defer);

        // agent_job: window open + urgent_gap closed -> Urgent
        job.urgent_gap_open = false;
        assert_eq!(decide_doorbell_action(job), CoalesceAction::Urgent);

        // agent_run (cancel / approval decision): window closed -> Leading
        let mut run_notice = base_decision();
        run_notice.has_any_new_event = true;
        run_notice.has_new_wake_event = true;
        assert_eq!(decide_doorbell_action(run_notice), CoalesceAction::Leading);

        // agent_run: window open -> MarkTrailing, then Trailing when window expires
        run_notice.window_open = true;
        assert_eq!(
            decide_doorbell_action(run_notice),
            CoalesceAction::MarkTrailing
        );
        let mut run_trailing = base_decision();
        run_trailing.pending_trailing = true;
        assert_eq!(
            decide_doorbell_action(run_trailing),
            CoalesceAction::Trailing
        );
    }

    /// AC3 + AC7: once `fires_in_last_hour >= hourly_cap`, every automatic wake
    /// path (Leading, Urgent, Trailing, MarkTrailing, Defer) is suppressed without
    /// firing. Removing the hourly cap check turns this RED.
    #[test]
    fn hourly_cap_suppresses_automatic_wakes_once_reached() {
        let cap = 3;
        let mut fires = 0_u32;
        let mut suppressed = 0_u32;
        for _ in 0..5 {
            let mut input = base_decision();
            input.has_any_new_event = true;
            input.has_new_wake_event = true;
            input.has_new_job_event = true;
            input.fires_in_last_hour = fires;
            input.hourly_cap = cap;
            match decide_doorbell_action(input) {
                CoalesceAction::Leading => fires += 1,
                CoalesceAction::CapSuppressed => suppressed += 1,
                other => panic!("unexpected {other:?}"),
            }
        }
        assert_eq!(
            fires, cap,
            "AC3/AC7 red: removing the hourly cap guard would fire 5 times"
        );
        assert_eq!(suppressed, 2);

        // At cap: Urgent, Trailing, MarkTrailing, and Defer all settle to CapSuppressed.
        for (job, pending, window_open, urgent_gap_open) in [
            (true, false, true, false),  // would be Urgent
            (true, false, true, true),   // would be Defer
            (false, false, true, false), // would be MarkTrailing (agent_run)
            (false, true, false, false), // would be Trailing
        ] {
            let input = DoorbellDecisionInput {
                has_any_new_event: !pending,
                has_new_wake_event: !pending,
                has_new_job_event: job,
                pending_trailing: pending,
                manual_ring_pending: false,
                window_open,
                urgent_gap_open,
                work_only: true,
                fires_in_last_hour: cap,
                hourly_cap: cap,
            };
            assert_eq!(
                decide_doorbell_action(input),
                CoalesceAction::CapSuppressed,
                "case ({job}, {pending}, {window_open}, {urgent_gap_open})"
            );
        }
    }

    /// AC5: human 「다시 깨우기」 keeps its own 60 s / 5-per-hour bound and still
    /// rings even when narrowing is on with no inbox events or when the automatic
    /// hourly cap has been reached.
    #[test]
    fn manual_ring_is_unaffected_by_narrowing_or_automatic_hourly_cap() {
        assert_eq!(RING_COOLDOWN_SECONDS, 60);
        assert_eq!(RING_HOURLY_LIMIT, 5);

        let mut manual = base_decision();
        manual.pending_trailing = true;
        manual.manual_ring_pending = true;
        manual.fires_in_last_hour = DEFAULT_DOORBELL_HOURLY_CAP;
        assert_eq!(decide_doorbell_action(manual), CoalesceAction::Trailing);
    }

    /// AC6: turning `work_only` off restores the legacy every-message behavior.
    #[test]
    fn disabling_narrowing_restores_plain_message_wakes() {
        let mut plain = base_decision();
        plain.work_only = false;
        plain.has_any_new_event = true;
        assert_eq!(decide_doorbell_action(plain), CoalesceAction::Leading);

        plain.window_open = true;
        assert_eq!(decide_doorbell_action(plain), CoalesceAction::MarkTrailing);
    }
}
