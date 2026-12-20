//! ADR-0204 LA4. A registration is its own durable pending delivery. Notifications
//! are hints only. Never queue a snapshot, a decision, or a token in the outbox.

use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};
use momo_agent::RunStatus;
use momo_db::{DbError, PgConnection};
use sqlx::{postgres::PgRow, Row};
use uuid::Uuid;

use crate::{
    ended_live_activity_content_state, live_activity::UPSERT_RUN_VISIBILITY_SQL,
    live_activity_dispatch::LiveActivityTarget, resolve_live_activity_status_in_tx,
    LiveActivityContentState, LiveActivityStatus as Status,
};

const LIVE_ACTIVITY_COALESCE_WINDOW_SECS: i64 = 30;
const LIVE_ACTIVITY_RECHECK_INTERVAL_SECS: i64 = 240;
const LIVE_ACTIVITY_TERMINAL_DISMISS_SECS: i64 = 300;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActivityOutcome {
    Delivered,
    InvalidActivityToken,
    Transient,
    Refused,
    RelayUnsupported,
}

#[async_trait]
pub trait ActivitySender: Send + Sync {
    async fn send(&self, target: LiveActivityTarget) -> ActivityOutcome;
}

/// The entire cross-tenant read. Even registration IDs stay inside the app pool.
pub async fn delivery_workspaces(
    conn: &mut PgConnection,
    after: Option<Uuid>,
    batch: i64,
    include_history: bool,
) -> Result<Vec<Uuid>, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT DISTINCT workspace_id FROM live_activity_registration
          WHERE ($1::uuid IS NULL OR workspace_id > $1)
            AND ($3 OR ended_at IS NULL OR ended_at > now() - interval '5 minutes')
          ORDER BY workspace_id LIMIT $2",
    )
    .bind(after)
    .bind(batch)
    .bind(include_history)
    .fetch_all(conn)
    .await?)
}

// Re-read only changed ledgers on an empty commit signal. No tenant IDs
// need to cross the LISTEN boundary. The full sweep also covers authorization
// changes and expired leases that have no corresponding ledger write.
const LEDGER: &str = "
    FROM live_activity_registration la
    JOIN agent_run r ON r.workspace_id = la.workspace_id AND r.id = la.run_id
    LEFT JOIN LATERAL (
        SELECT e.seq FROM agent_run_event e
         WHERE e.workspace_id = la.workspace_id AND e.run_id = la.run_id
         ORDER BY e.seq DESC LIMIT 1
    ) ev ON true
    LEFT JOIN LATERAL (
        SELECT a.id FROM approval a
         WHERE r.status = 'awaiting_approval' AND a.workspace_id = la.workspace_id
           AND a.run_id = la.run_id AND a.status = 'pending'
           AND (a.expires_at IS NULL OR a.expires_at > clock_timestamp())
         ORDER BY a.created_at DESC, a.id DESC LIMIT 1
    ) ap ON true";

pub async fn candidates_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    full: bool,
    enabled: bool,
    after: Option<Uuid>,
    batch: i64,
) -> Result<Vec<Uuid>, DbError> {
    let sql = format!(
        "SELECT la.id {LEDGER}
          WHERE la.workspace_id = $1 AND ($2::uuid IS NULL OR la.id > $2)
            AND ((la.ended_at IS NULL AND (la.expires_at <= now()
                  OR (r.status IN ('succeeded','cancelled','failed','timed_out')
                      AND coalesce(r.finished_at, r.updated_at) <= now() - interval '5 minutes')
                  OR ($3 AND ($4 OR la.delivery_check_at <= now()
                      OR la.observed_status IS DISTINCT FROM r.status::text
                      OR la.observed_event_seq <> coalesce(ev.seq, 0)
                      OR la.observed_approval_id IS DISTINCT FROM ap.id))))
              OR (la.pending_end_token IS NOT NULL AND ($3 OR la.ended_at <= now() - interval '5 minutes'))
              OR (la.ended_at <= now() - interval '5 minutes'
                  AND (la.activity_push_token IS NOT NULL OR la.token_hash IS NOT NULL))
              OR la.ended_at <= now() - interval '7 days')
          ORDER BY la.id LIMIT $5");
    Ok(sqlx::query_scalar(&sql)
        .bind(ws)
        .bind(after)
        .bind(enabled)
        .bind(full)
        .bind(batch)
        .fetch_all(conn)
        .await?)
}

#[derive(Default)]
struct History {
    sent: Option<DateTime<Utc>>,
    confirmed: Option<DateTime<Utc>>,
    status: Option<String>,
    retry: Option<DateTime<Utc>>,
    retry_status: Option<String>,
    attempts: i32,
    timestamp: i64,
}

#[derive(Debug, PartialEq, Eq)]
enum Due {
    Wait(DateTime<Utc>),
    Send { recheck: bool },
    Close,
}

impl History {
    fn due(&self, now: DateTime<Utc>, status: Status, finished: Option<DateTime<Utc>>) -> Due {
        use Due::*;
        if status == Status::Ended {
            return Send { recheck: false };
        }
        let retry_same = self.retry_status.as_deref() == Some(status.as_wire());
        if self
            .retry_status
            .as_deref()
            .and_then(RunStatus::from_db_label)
            .is_some_and(|s| s.is_terminal())
            && !status.is_terminal()
        {
            return Close;
        }
        // A permanent rejection settles that update, not a future approval
        // or terminal transition. Only an unsupported endpoint stops the feed.
        if retry_same && self.retry.is_none() {
            return Wait(now + Duration::seconds(LIVE_ACTIVITY_RECHECK_INTERVAL_SECS));
        }
        if let Some(end) = finished {
            let cutoff = end + Duration::seconds(LIVE_ACTIVITY_TERMINAL_DISMISS_SECS);
            if self.attempts > 0 && retry_same && now >= cutoff {
                return Close;
            }
            if let Some(retry) = self.retry.filter(|at| retry_same && *at > now) {
                return Wait(retry.min(cutoff));
            }
            return Send { recheck: false };
        }
        if let Some(at) = self.retry.filter(|at| retry_same && *at > now) {
            return Wait(at);
        }
        let Some(sent) = self.sent else {
            return Send { recheck: false };
        };
        let same = self.status.as_deref() == Some(status.as_wire());
        if same {
            let confirmed = if status == Status::Delayed {
                sent
            } else {
                self.confirmed.unwrap_or(sent)
            };
            let heartbeat = confirmed + Duration::seconds(LIVE_ACTIVITY_RECHECK_INTERVAL_SECS);
            if now < heartbeat {
                return Wait(heartbeat);
            }
            return Send { recheck: true };
        }
        let window = sent + Duration::seconds(LIVE_ACTIVITY_COALESCE_WINDOW_SECS);
        if status != Status::AwaitingApproval && now < window {
            return Wait(window);
        }
        Send { recheck: false }
    }
}

struct Snapshot {
    content: LiveActivityContentState,
    finished: Option<DateTime<Utc>>,
    reason: Option<&'static str>,
}

impl Snapshot {
    fn dismiss(reason: &'static str) -> Self {
        Self {
            content: ended_live_activity_content_state(),
            finished: None,
            reason: Some(reason),
        }
    }
}

/// Lock in registration order. In particular a committed logout, leave, role
/// change or run end must be visible before a content-bearing dispatch starts.
async fn authorize(
    conn: &mut PgConnection,
    ws: Uuid,
    row: &PgRow,
) -> Result<Option<&'static str>, DbError> {
    let member = row.try_get("member_id")?;
    let run: Uuid = row.try_get("run_id")?;
    if !momo_auth::lock_live_session_lineage(conn, ws, member, row.try_get("session_id")?).await? {
        return Ok(Some("session_ended"));
    }
    let active = sqlx::query(
        "SELECT d.id FROM device d
           JOIN member m ON m.workspace_id = d.workspace_id AND m.id = d.member_id
           JOIN push_token pt ON pt.workspace_id = d.workspace_id AND pt.device_id = d.id
             AND pt.member_id = m.id AND pt.invalidated_at IS NULL AND pt.env::text = $4
           JOIN workspace_membership wm ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id
          WHERE d.workspace_id = $1 AND d.id = $2 AND d.member_id = $3 AND d.platform = 'ios'
            AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL
          FOR SHARE OF d, m, wm, pt",
    )
    .bind(ws)
    .bind(row.try_get::<Uuid, _>("device_id")?)
    .bind(member)
    .bind(row.try_get::<String, _>("env")?)
    .fetch_optional(&mut *conn)
    .await?;
    if active.is_none() {
        return Ok(Some("permission_revoked"));
    }
    let visible = sqlx::query(UPSERT_RUN_VISIBILITY_SQL)
        .bind(ws)
        .bind(member)
        .bind(run)
        .fetch_optional(&mut *conn)
        .await?;
    if let Some(visible) = visible {
        if visible.try_get::<bool, _>("is_requester")?
            && visible.try_get::<Uuid, _>("channel_id")? == row.try_get::<Uuid, _>("channel_id")?
        {
            return Ok(None);
        }
    }
    Ok(Some("permission_revoked"))
}

async fn snapshot(
    conn: &mut PgConnection,
    ws: Uuid,
    row: &PgRow,
    now: DateTime<Utc>,
) -> Result<Snapshot, DbError> {
    let member: Uuid = row.try_get("member_id")?;
    let run: Uuid = row.try_get("run_id")?;
    let agent: Uuid = row.try_get("agent_member_id")?;
    // The approval may belong to a different room. Serialize with the
    // decision and that room's removal/archive just as for run visibility.
    let mut approval_live = false;
    if let Some(approval) = row.try_get::<Option<Uuid>, _>("approval_id")? {
        approval_live = sqlx::query(
            "SELECT a.id FROM approval a
               JOIN channel c ON c.workspace_id = a.workspace_id AND c.id = a.channel_id
               JOIN membership m ON m.workspace_id = c.workspace_id AND m.channel_id = c.id
              WHERE a.workspace_id = $1 AND a.run_id = $2 AND a.id = $3 AND m.member_id = $4
                AND a.status = 'pending' AND (a.expires_at IS NULL OR a.expires_at > clock_timestamp())
                AND m.left_at IS NULL AND c.archived_at IS NULL
              FOR SHARE OF a, c, m NOWAIT"
        ).bind(ws).bind(run).bind(approval).bind(member).fetch_optional(&mut *conn).await?.is_some();
    }
    let job = momo_outbox::pending_job_facts_for_runs_in_tx(conn, ws, &[(run, agent)])
        .await?
        .into_iter()
        .next();
    let Some(resolved) =
        resolve_live_activity_status_in_tx(conn, ws, run, member, job.is_some_and(|j| j.leased))
            .await?
    else {
        return Ok(Snapshot::dismiss("permission_revoked"));
    };
    let delayed = job.is_some_and(|j| j.leased && !j.lease_live)
        && matches!(resolved.raw_status, RunStatus::Queued | RunStatus::Running);
    let selected = row.try_get::<DateTime<Utc>, _>("selected_at")?;
    let finished = if resolved.status.is_terminal() {
        Some(
            row.try_get::<Option<DateTime<Utc>>, _>("finished_at")?
                .unwrap_or(row.try_get("run_updated_at")?)
                .clamp(selected, now.max(selected)),
        )
    } else {
        None
    };
    Ok(Snapshot {
        content: LiveActivityContentState {
            status: if resolved.status == Status::AwaitingApproval && !approval_live {
                Status::Running
            } else if delayed {
                Status::Delayed
            } else {
                resolved.status
            },
            selected_at: selected.timestamp(),
            last_confirmed_at: if delayed {
                row.try_get::<DateTime<Utc>, _>("last_confirmed_at")?
                    .timestamp()
            } else {
                now.timestamp()
            },
        },
        finished,
        reason: finished.map(|_| "run_finished"),
    })
}

/// The sender has a bounded HTTP timeout. Keep the authorization and generation
/// locks until the attempt settles. Never reuse a target across transactions.
pub async fn deliver_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    id: Uuid,
    sender: Option<&dyn ActivitySender>,
    max_attempts: i32,
) -> Result<Option<ActivityOutcome>, DbError> {
    sqlx::query("SET LOCAL lock_timeout = '3s'")
        .execute(&mut *conn)
        .await?;
    let Some(binding) = sqlx::query(
        "SELECT device_id, member_id, session_id, run_id, channel_id, apns_env::text AS env, ended_at IS NULL AS active
           FROM live_activity_registration WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(None);
    };
    let denied = if sender.is_some() && binding.try_get("active")? {
        authorize(conn, ws, &binding).await?
    } else {
        None
    };
    let sql = format!(
        "SELECT la.member_id, la.run_id, la.selected_at, la.expires_at, la.last_confirmed_at,
                la.ended_at, la.pending_end_token IS NOT NULL AS pending, la.delivery_stopped,
                la.last_dispatched_at, la.last_dispatched_status, la.last_push_timestamp,
                la.retry_at, la.retry_status, la.delivery_attempts,
                r.agent_member_id, r.finished_at, r.updated_at AS run_updated_at,
                r.status::text AS raw_status, coalesce(ev.seq,0) AS seq, ap.id AS approval_id,
                la.observed_approval_id IS DISTINCT FROM ap.id AS new_approval
            {LEDGER}
          WHERE la.workspace_id = $1 AND la.id = $2
          FOR UPDATE OF la SKIP LOCKED FOR SHARE OF r SKIP LOCKED"
    );
    let Some(row) = sqlx::query(&sql)
        .bind(ws)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?
    else {
        return Ok(None);
    };
    let now = Utc::now();
    let mut history = History {
        sent: row.try_get("last_dispatched_at")?,
        confirmed: row.try_get("last_confirmed_at")?,
        status: row.try_get("last_dispatched_status")?,
        retry: row.try_get("retry_at")?,
        retry_status: row.try_get("retry_status")?,
        attempts: row.try_get("delivery_attempts")?,
        timestamp: row.try_get("last_push_timestamp")?,
    };
    if let Some(ended) = row.try_get::<Option<DateTime<Utc>>, _>("ended_at")? {
        if ended <= now - Duration::days(7) {
            sqlx::query("DELETE FROM live_activity_registration WHERE workspace_id = $1 AND id = $2 AND ended_at <= now() - interval '7 days'")
                .bind(ws).bind(id).execute(conn).await?;
            return Ok(None);
        }
        if ended <= now - Duration::minutes(5) {
            sqlx::query(
                "UPDATE live_activity_registration SET pending_end_token = NULL,
                        activity_push_token = NULL, token_hash = NULL
                  WHERE workspace_id = $1 AND id = $2 AND ended_at IS NOT NULL",
            )
            .bind(ws)
            .bind(id)
            .execute(conn)
            .await?;
            return Ok(None);
        }
        if !row.try_get::<bool, _>("pending")? || sender.is_none() {
            return Ok(None);
        }
        let mut outcome = None;
        if let Some(sender) = sender {
            if let Some(mut target) = LiveActivityTarget::dismissal_in_tx(conn, ws, id).await? {
                target.dispatch_timestamp = Some(Utc::now().timestamp().max(history.timestamp + 1));
                outcome = Some(sender.send(target).await);
            }
        }
        sqlx::query("UPDATE live_activity_registration SET pending_end_token = NULL WHERE workspace_id = $1 AND id = $2")
            .bind(ws).bind(id).execute(conn).await?;
        return Ok(outcome);
    }
    let expired = row.try_get::<DateTime<Utc>, _>("expires_at")? <= now;
    if sender.is_none() && !expired {
        // A disabled transport must still retire a missed terminal retry.
        // Leave its five-minute delivery window to a sending replica.
        let status = RunStatus::from_db_label(row.try_get("raw_status")?);
        let end = row
            .try_get::<Option<DateTime<Utc>>, _>("finished_at")?
            .unwrap_or(row.try_get("run_updated_at")?);
        if status.is_some_and(|s| s.is_terminal())
            && end + Duration::seconds(LIVE_ACTIVITY_TERMINAL_DISMISS_SECS) <= now
        {
            close(conn, ws, id, "run_finished").await?;
        }
        return Ok(None);
    }
    let current = if expired {
        Snapshot::dismiss("ttl_expired")
    } else if let Some(reason) = denied {
        Snapshot::dismiss(reason)
    } else {
        snapshot(conn, ws, &row, now).await?
    };
    let status = current.content.status;
    // The user may have decided one card and received a second within the
    // same coalescing window. The ID is a local cursor only, never push data.
    if status == Status::AwaitingApproval && row.try_get("new_approval")? {
        history.status = None;
        history.retry_status = None;
    }
    sqlx::query(
        "UPDATE live_activity_registration
                 SET observed_status = $3, observed_event_seq = $4, observed_approval_id = $5
                 WHERE workspace_id = $1 AND id = $2
                   AND (observed_status, observed_event_seq, observed_approval_id)
                       IS DISTINCT FROM ($3, $4, $5)",
    )
    .bind(ws)
    .bind(id)
    .bind(row.try_get::<String, _>("raw_status")?)
    .bind(row.try_get::<i64, _>("seq")?)
    .bind(row.try_get::<Option<Uuid>, _>("approval_id")?)
    .execute(&mut *conn)
    .await?;
    let stopped = row.try_get::<bool, _>("delivery_stopped")?;
    if stopped || sender.is_none() {
        if let Some(reason) = current.reason {
            close(conn, ws, id, reason).await?;
        } else {
            defer(
                conn,
                ws,
                id,
                now + Duration::seconds(LIVE_ACTIVITY_RECHECK_INTERVAL_SECS),
            )
            .await?;
        }
        return Ok(None);
    }
    let recheck = match history.due(now, status, current.finished) {
        Due::Wait(at) => {
            defer(conn, ws, id, at).await?;
            return Ok(None);
        }
        Due::Close => {
            close(conn, ws, id, "run_finished").await?;
            return Ok(None);
        }
        Due::Send { recheck } => recheck,
    };
    let Some(mut target) = LiveActivityTarget::load_in_tx(
        conn,
        ws,
        id,
        row.try_get("run_id")?,
        current.content,
        current.finished.map(|t| t.timestamp()),
    )
    .await?
    else {
        close(conn, ws, id, current.reason.unwrap_or("permission_revoked")).await?;
        return Ok(None);
    };
    // ActivityKit orders by whole seconds. A same-second end must outrank
    // even an update whose acknowledgement was lost.
    let timestamp = Utc::now().timestamp().max(history.timestamp + 1);
    target.dispatch_timestamp = Some(timestamp);
    target.recheck = recheck;
    let outcome = sender.expect("enabled above").send(target).await;
    let attempts = if history.retry_status.as_deref() == Some(status.as_wire()) {
        history.attempts + 1
    } else {
        1
    };
    let retry =
        outcome == ActivityOutcome::Transient && status != Status::Ended && attempts < max_attempts;
    if outcome == ActivityOutcome::InvalidActivityToken {
        close(conn, ws, id, "apns_invalidated").await?;
    } else if let Some(reason) = current.reason.filter(|_| !retry) {
        close(conn, ws, id, reason).await?;
    } else {
        let sent = outcome == ActivityOutcome::Delivered;
        let retry_at =
            retry.then(|| Utc::now() + Duration::seconds(momo_outbox::backoff_seconds(attempts)));
        let mut next =
            retry_at.unwrap_or(now + Duration::seconds(LIVE_ACTIVITY_RECHECK_INTERVAL_SECS));
        if let Some(end) = current.finished {
            next = next.min(end + Duration::seconds(LIVE_ACTIVITY_TERMINAL_DISMISS_SECS));
        }
        sqlx::query(
            "UPDATE live_activity_registration SET
                last_push_timestamp = $3,
                last_dispatched_at = CASE WHEN $4 THEN clock_timestamp() ELSE last_dispatched_at END,
                last_dispatched_status = CASE WHEN $4 THEN $6 WHEN $11 THEN NULL
                                              ELSE last_dispatched_status END,
                last_confirmed_at = CASE WHEN $4 AND $6 <> 'delayed' THEN $5 ELSE last_confirmed_at END,
                retry_at = $7, retry_status = CASE WHEN NOT $4 THEN $6 END,
                delivery_attempts = $8, delivery_stopped = $9, delivery_check_at = $10
              WHERE workspace_id = $1 AND id = $2 AND ended_at IS NULL"
        ).bind(ws).bind(id).bind(timestamp).bind(sent).bind(now).bind(status.as_wire())
            .bind(retry_at).bind(if retry { attempts } else { 0 }).bind(outcome == ActivityOutcome::RelayUnsupported).bind(next)
            .bind(status == Status::AwaitingApproval && row.try_get::<bool,_>("new_approval")?)
            .execute(conn).await?;
    }
    Ok(Some(outcome))
}

async fn defer(
    conn: &mut PgConnection,
    ws: Uuid,
    id: Uuid,
    at: DateTime<Utc>,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE live_activity_registration SET delivery_check_at = $3
                 WHERE workspace_id = $1 AND id = $2 AND delivery_check_at IS DISTINCT FROM $3",
    )
    .bind(ws)
    .bind(id)
    .bind(at)
    .execute(conn)
    .await?;
    Ok(())
}

async fn close(conn: &mut PgConnection, ws: Uuid, id: Uuid, reason: &str) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE live_activity_registration SET ended_at = clock_timestamp(), end_reason = $3,
           activity_push_token = NULL, token_hash = NULL, pending_end_token = NULL,
           delivery_stopped = true, retry_at = NULL, retry_status = NULL, updated_at = clock_timestamp()
         WHERE workspace_id = $1 AND id = $2 AND ended_at IS NULL"
    ).bind(ws).bind(id).bind(reason).execute(conn).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use Due::*;
    use Status::*;

    fn clock(second: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(1_800_000_000 + second, 0).unwrap()
    }

    fn after_delivery(status: Status, second: i64) -> History {
        History {
            sent: Some(clock(second)),
            status: Some(status.as_wire().into()),
            ..Default::default()
        }
    }

    #[test]
    fn ten_changes_collapse_to_the_latest_and_reverting_cancels_the_send() {
        let history = after_delivery(Queued, 0);
        let changes = [
            Running, Paused, Running, Paused, Running, Paused, Running, Paused, Running, Paused,
        ];
        for (i, status) in changes.into_iter().enumerate() {
            assert_eq!(
                history.due(clock(2 + i as i64 * 3), status, None),
                Wait(clock(30))
            );
        }
        assert_eq!(
            history.due(clock(30), Paused, None),
            Send { recheck: false }
        );
        assert_eq!(history.due(clock(30), Queued, None), Wait(clock(240)));
        assert_eq!(
            after_delivery(Paused, 30).due(clock(30), Paused, None),
            Wait(clock(270))
        );
    }

    #[test]
    fn twenty_minutes_of_receipts_then_one_stale_edge() {
        for status in [Running, Paused, AwaitingApproval] {
            let mut h = after_delivery(status, 0);
            let mut receipts = Vec::new();
            let mut stale_at = crate::live_activity_dispatch::stale_date(0, 0);
            let mut edges = Vec::new();
            for second in 1..=1501 {
                if second <= 1200 && h.due(clock(second), status, None) == (Send { recheck: true })
                {
                    receipts.push(second);
                    h = after_delivery(status, second);
                    stale_at = crate::live_activity_dispatch::stale_date(second, second);
                }
                if second == stale_at {
                    edges.push(second);
                }
            }
            assert_eq!(receipts, [240, 480, 720, 960, 1200]);
            assert_eq!(edges, [1500]);
        }
    }

    #[test]
    fn only_approval_entry_and_end_bypass_the_window_and_a_progress_retry() {
        let mut h = after_delivery(Running, 0);
        h.retry = Some(clock(45));
        h.retry_status = Some("paused".into());
        assert_eq!(h.due(clock(1), Paused, None), Wait(clock(45)));
        assert_eq!(
            h.due(clock(1), AwaitingApproval, None),
            Send { recheck: false }
        );
        assert_eq!(
            after_delivery(AwaitingApproval, 1).due(clock(2), AwaitingApproval, None),
            Wait(clock(241))
        );
        for status in [Succeeded, Cancelled, Failed, TimedOut] {
            assert_eq!(
                h.due(clock(0), status, Some(clock(0))),
                Send { recheck: false }
            );
        }
        assert_eq!(h.due(clock(0), Ended, None), Send { recheck: false });
    }

    #[test]
    fn transient_end_retries_stop_at_original_dismissal_deadline() {
        let h = History {
            retry: Some(clock(320)),
            retry_status: Some("succeeded".into()),
            attempts: 2,
            ..Default::default()
        };
        assert_eq!(
            h.due(clock(280), Succeeded, Some(clock(1))),
            Wait(clock(301))
        );
        assert_eq!(h.due(clock(301), Succeeded, Some(clock(1))), Close);
        assert_eq!(h.due(clock(282), Running, None), Close);
        assert_eq!(h.due(clock(281), Ended, None), Send { recheck: false });
    }
}
