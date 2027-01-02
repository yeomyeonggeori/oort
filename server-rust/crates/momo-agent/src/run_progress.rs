//! The honest read side of a hosted agent's run (ADR-0200 D1 / D2 / D3, #3741).
//!
//! Everything a client used to guess — "is it working?", "did it lose the
//! signal?" — is answered here from server facts only: the run row, the delivery
//! job's lease, and the run event ledger (`agent_run_event`, migration 128).
//!
//! ## What this module does not do
//!
//! * It never returns a raw ledger `seq`. The sequence is global across tenants,
//!   so a raw value or the gap between two of them is another tenant's activity
//!   volume. Events leave as an ordered list with a per-run **ordinal**, and the
//!   whole ledger (at most 200 rows) is re-read instead of resumed from a cursor.
//! * It never reads or returns `detail`, `textDelta`, or any free text the agent
//!   did not report as a stage marker.
//! * It names no run, requester, channel or title the viewer cannot see: the
//!   queue answer for a channel the viewer is not in is a **count** only.
//! * It names no approval (its id or its deadline) raised in a channel the viewer is not
//!   an active member of, whichever channel the run itself is in. The run's event ledger
//!   holds the same ids — and who asked or decided them and how they ended — and follows the
//!   same rule ([`approval_is_named_to_viewer`], [`redact_unseen_approvals_in_tx`]).
//! * It never carries a plan's text (ADR-0222 증보 2026-12-22 K6): two counts of the newest
//!   plan are computed in SQL and the plan itself is not selected. The steps are read only
//!   from the ledger, behind `include=activity`.
//! * It says **that** a run has a work item (`work_item_id`), never which: the route asks the
//!   work item's own visibility predicate before a number is named.
//! * It gives a guest no number about the queue at all, and the number of turns ahead
//!   (`turns_ahead`, ADR-0245 CQ7) to nobody but the person who asked.
//!
//! ## Why the delivery job is an input, not a query
//!
//! This crate owns no `outbox` SQL (see Cargo.toml). The route layer reads the job
//! lease and the claimable queue from `momo-outbox` — the claim's own predicate —
//! and hands plain facts to [`assemble_run_progress`], which is pure.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use momo_db::DbError;
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::run::{decode_run_summary, AgentRunSummaryRow, SUMMARY_COLS};

/// ADR-0200 D1 `phase`, derived — never stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunPhase {
    /// Nobody has taken the job.
    Queued,
    /// An agent leased the job; the run has not reported progress yet.
    Claimed,
    Running,
    AwaitingApproval,
    Paused,
    Succeeded,
    Failed,
    TimedOut,
    Cancelled,
}

impl RunPhase {
    /// `leased`: an agent has taken the run's delivery job.
    pub fn of(status: crate::run::RunStatus, leased: bool) -> Self {
        use crate::run::RunStatus;
        match status {
            RunStatus::Queued if leased => RunPhase::Claimed,
            RunStatus::Queued => RunPhase::Queued,
            RunStatus::Running => RunPhase::Running,
            RunStatus::AwaitingApproval => RunPhase::AwaitingApproval,
            RunStatus::Paused => RunPhase::Paused,
            RunStatus::Succeeded => RunPhase::Succeeded,
            RunStatus::Failed => RunPhase::Failed,
            RunStatus::TimedOut => RunPhase::TimedOut,
            RunStatus::Cancelled => RunPhase::Cancelled,
        }
    }

    pub fn as_wire(self) -> &'static str {
        match self {
            RunPhase::Queued => "queued",
            RunPhase::Claimed => "claimed",
            RunPhase::Running => "running",
            RunPhase::AwaitingApproval => "awaiting_approval",
            RunPhase::Paused => "paused",
            RunPhase::Succeeded => "succeeded",
            RunPhase::Failed => "failed",
            RunPhase::TimedOut => "timed_out",
            RunPhase::Cancelled => "cancelled",
        }
    }
}

/// The delivery job's lease, a server fact and orthogonal to [`RunPhase`].
/// `Stale` means "expired and nobody re-claimed it" — an agent MAY still return
/// (ADR-0162 증보 3 부록 A3), so it is "lease not renewed", not "disconnected".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseState {
    Live,
    Stale,
    None,
}

impl LeaseState {
    pub fn as_wire(self) -> &'static str {
        match self {
            LeaseState::Live => "live",
            LeaseState::Stale => "stale",
            LeaseState::None => "none",
        }
    }
}

/// Whether the viewer may call the agent again for a run nobody has taken (ADR-0162 증보 27).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecallOffer {
    Now,
    /// Not before this moment: the call is too young, or the connection was called again lately.
    From(DateTime<Utc>),
}

/// A run ahead in the same agent's queue that the viewer is allowed to name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AheadRun {
    pub run_id: Uuid,
    pub channel_id: Uuid,
}

/// The newest plan as two numbers (ADR-0222 증보 2026-12-22 K6). No plan, or one the agent
/// cleared (`[]`), has none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlanCounts {
    pub done: i32,
    pub total: i32,
}

/// What an ended run left behind (ADR-0222 증보 2026-12-22 K6).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunResultFacts {
    /// `output.artifacts` as stored. The route reduces it to the closed result fields (the
    /// team board's own reducer); nothing else of it leaves the server.
    pub agent_report: Option<Value>,
    /// The agent's newest live text message of this run: the row the team board calls
    /// `resultMessageId`.
    pub message_id: Option<Uuid>,
}

#[derive(Debug, Clone)]
pub struct RunProgressRow {
    pub summary: AgentRunSummaryRow,
    pub agent_member_id: Uuid,
    pub phase: RunPhase,
    pub lease_state: LeaseState,
    pub step_count: i32,
    pub claimed_at: Option<DateTime<Utc>>,
    pub latest_stage: Option<String>,
    pub last_event_at: Option<DateTime<Utc>>,
    /// The pending approval the run is parked on, named only when the viewer is an active
    /// member of the channel the approval was raised in (the rule `bundle` follows).
    pub approval_id: Option<Uuid>,
    /// The deadline of [`RunProgressRow::approval_id`], under the same rule.
    pub approval_expires_at: Option<DateTime<Utc>>,
    /// A closed machine code (`approval_expired`, …) for a finished run.
    pub end_reason: Option<String>,
    /// `Some(n)` only for an unclaimed run the agent can actually claim (1 = next).
    pub queue_position: Option<i64>,
    /// Unclaimed runs ahead of this one in the agent's queue, in ANY channel.
    pub ahead_total: i64,
    /// The subset of those the viewer can see (channels the viewer is a member of).
    pub ahead: Vec<AheadRun>,
    /// `include=waiting` (ADR-0245 CQ7), a run that waits for **our worker**: how many jobs must end
    /// before its turn. Only for the person who asked — with a per-person limit it says something
    /// about them — and only while the job is in line.
    pub turns_ahead: Option<i64>,
    /// Why a run nobody has taken may still wait (ADR-0162 증보 22 WK9), only for whoever manages the agent's connection. The
    /// pure assembly leaves it `None`; the route fills it for a run that has a [`RunProgressRow::queue_position`].
    pub waiting_reason: Option<crate::wake_state::WaitingReason>,
    /// Only for whoever may call the agent again for it, and only while they may. The pure assembly leaves it `None`; the route
    /// fills it.
    pub recall: Option<RecallOffer>,
    /// Only for whoever may call the agent again for it: nothing wakes the agent and it does not look (ADR-0162 증보 30). The
    /// pure assembly leaves it `None`; the route fills it.
    pub asleep: Option<crate::wake_state::Asleep>,
    /// What the run has spent, **only for a team-AI task run** (ADR-0201 증보 v3 B12; one run, never
    /// a person — [`crate::team_ai_task::RunSpent`]). The pure assembly leaves it `None`; the route
    /// fills it from the ledger in the same transaction as the read.
    pub spent: Option<crate::team_ai_task::RunSpent>,
    pub plan: Option<PlanCounts>,
    /// `Some` exactly when the run has ended, even if it left nothing behind.
    pub result: Option<RunResultFacts>,
    /// The work item this run belongs to. Whether there is one may be told to whoever sees the
    /// run; which one only through [`RunProgressRow::work_item_number`].
    pub work_item_id: Option<Uuid>,
    /// Its number, only for a viewer who can see the item. The pure assembly leaves it `None`;
    /// the route fills it (this crate reads no `work_item` row).
    pub work_item_number: Option<i64>,
}

/// The run-side half of a progress row: everything that lives in `agent_run`,
/// `agent_run_event` and `approval`. The delivery job's lease is not here.
#[derive(Debug, Clone)]
pub struct RunProgressBase {
    pub summary: AgentRunSummaryRow,
    pub agent_member_id: Uuid,
    pub step_count: i32,
    pub end_reason: Option<String>,
    pub claimed_at: Option<DateTime<Utc>>,
    pub latest_stage: Option<String>,
    pub last_event_at: Option<DateTime<Utc>>,
    pub approval_id: Option<Uuid>,
    /// The channel the pending approval was raised in: it need not be the run's own, and
    /// it is what decides whether a viewer may be told of the approval
    /// ([`assemble_run_progress`]).
    pub approval_channel_id: Option<Uuid>,
    pub approval_expires_at: Option<DateTime<Utc>>,
    pub plan: Option<PlanCounts>,
    /// Empty while the run has not ended.
    pub result: RunResultFacts,
    pub work_item_id: Option<Uuid>,
}

/// The delivery job behind a run, as plain facts (read from `momo-outbox`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JobFacts {
    pub job_id: i64,
    pub leased: bool,
    pub lease_live: bool,
}

/// One entry of an agent's claimable queue, in claim order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueueEntry {
    pub job_id: i64,
    pub agent_member_id: Uuid,
    pub run_id: Uuid,
    pub channel_id: Uuid,
}

impl QueueEntry {
    /// `None` when the payload does not carry two uuids (the claim refuses such a
    /// job too, so it is not in the queue either).
    pub fn from_payload(job_id: i64, agent_member_id: Uuid, payload: &Value) -> Option<QueueEntry> {
        let uuid_of = |key: &str| {
            payload
                .get(key)
                .and_then(Value::as_str)
                .and_then(|raw| Uuid::parse_str(raw).ok())
        };
        Some(QueueEntry {
            job_id,
            agent_member_id,
            run_id: uuid_of("run_id")?,
            channel_id: uuid_of("channel_id")?,
        })
    }
}

/// The columns every progress read selects: the run summary, the agent, the
/// counters and the ledger-derived facts. Shared by the channel read and the
/// workspace "running now" read (R1) so the two cannot disagree about what a
/// row means. Expects `agent_run r` and is followed by [`PROGRESS_APPROVAL_JOIN`] and
/// [`PROGRESS_PLAN_JOIN`].
///
/// The result message follows the team board's predicate (`momo_t3::work_board`), so the two
/// screens point at one message. `message`'s own policy hides a row below the viewer's history
/// floor, and then there is no id.
fn progress_select_sql() -> String {
    format!(
        "SELECT {SUMMARY_COLS}, r.agent_member_id, r.step_count, \
                (SELECT max(e.created_at) FROM agent_run_event e \
                  WHERE e.workspace_id = r.workspace_id AND e.run_id = r.id \
                    AND e.kind = 'claimed') AS claimed_at, \
                (SELECT e.stage FROM agent_run_event e \
                  WHERE e.workspace_id = r.workspace_id AND e.run_id = r.id \
                    AND e.kind = 'stage' ORDER BY e.seq DESC LIMIT 1) AS latest_stage, \
                (SELECT max(e.created_at) FROM agent_run_event e \
                  WHERE e.workspace_id = r.workspace_id AND e.run_id = r.id \
                    AND e.kind <> 'doorbell_rung') AS last_event_at, \
                ap.id AS approval_id, ap.channel_id AS approval_channel_id, \
                ap.expires_at AS approval_expires_at, \
                pl.plan_done, pl.plan_total, r.work_item_id, \
                CASE WHEN {RUN_ENDED} \
                      AND jsonb_typeof(r.output -> 'artifacts') = 'object' \
                     THEN r.output -> 'artifacts' END AS agent_report, \
                CASE WHEN {RUN_ENDED} THEN \
                  (SELECT m.id FROM message m \
                    WHERE m.workspace_id = r.workspace_id AND m.run_id = r.id \
                      AND m.channel_id = r.channel_id AND m.author_member_id = r.agent_member_id \
                      AND m.type = 'text' AND m.deleted_at IS NULL \
                    ORDER BY m.seq DESC LIMIT 1) END AS result_message_id "
    )
}

/// A run that is over.
const RUN_ENDED: &str = "r.status IN ('succeeded','failed','timed_out','cancelled')";

/// The newest `plan` row of the run as two numbers. The newest one whatever it holds: a plan
/// cleared with `[]` counts nothing, it does not bring the one before it back.
const PROGRESS_PLAN_JOIN: &str = "LEFT JOIN LATERAL ( \
                SELECT jsonb_array_length(newest.plan) AS plan_total, \
                       (SELECT count(*)::int FROM jsonb_array_elements(newest.plan) AS s(step) \
                         WHERE step ->> 'status' = 'completed') AS plan_done \
                  FROM (SELECT e.plan FROM agent_run_event e \
                         WHERE e.workspace_id = r.workspace_id AND e.run_id = r.id \
                           AND e.kind = 'plan' ORDER BY e.seq DESC LIMIT 1) newest \
           ) pl ON true ";

/// The pending approval of an `awaiting_approval` run (at most one row), with the channel
/// it was raised in. The row is not filtered by who is asking: **the assembly drops it for a
/// viewer who is not in that channel** ([`assemble_run_progress`]).
const PROGRESS_APPROVAL_JOIN: &str = "LEFT JOIN LATERAL ( \
                SELECT a.id, a.channel_id, a.expires_at FROM approval a \
                 WHERE r.status = 'awaiting_approval' \
                   AND a.workspace_id = r.workspace_id AND a.run_id = r.id \
                   AND a.status = 'pending' \
                 ORDER BY a.created_at DESC, a.id DESC LIMIT 1 \
           ) ap ON true ";

fn decode_progress_base(row: &sqlx::postgres::PgRow) -> Result<RunProgressBase, DbError> {
    let plan_total: Option<i32> = row.try_get("plan_total")?;
    let plan_done: Option<i32> = row.try_get("plan_done")?;
    Ok(RunProgressBase {
        summary: decode_run_summary(row).map_err(DbError::from)?,
        agent_member_id: row.try_get("agent_member_id")?,
        step_count: row.try_get("step_count")?,
        end_reason: row.try_get("end_reason")?,
        claimed_at: row.try_get("claimed_at")?,
        latest_stage: row.try_get("latest_stage")?,
        last_event_at: row.try_get("last_event_at")?,
        approval_id: row.try_get("approval_id")?,
        approval_channel_id: row.try_get("approval_channel_id")?,
        approval_expires_at: row.try_get("approval_expires_at")?,
        plan: plan_total
            .filter(|total| *total > 0)
            .zip(plan_done)
            .map(|(total, done)| PlanCounts { done, total }),
        result: RunResultFacts {
            agent_report: row.try_get("agent_report")?,
            message_id: row.try_get("result_message_id")?,
        },
        work_item_id: row.try_get("work_item_id")?,
    })
}

/// Hosted-agent runs of one channel (mention runs and work runs alike), newest
/// first, WITHOUT their delivery-job facts. The caller has already proven the
/// viewer is an active member of `channel_id`. Only runs whose agent has a hosted
/// connection are listed (the ledger's lifecycle rows exist for no other kind, ADR-0200 D6) —
/// **and the team AI's task runs** (ADR-0201 증보 v3.3, #4968): a run with a `team_ai_task` row is
/// the one managed-agent run that keeps its own ledger rows (a progress line per step, its
/// activities and its plan) and lives for minutes, so it is the one that needs a progress line.
/// The team AI's quick answers (no row; seconds) stay out, exactly as every other managed or BYOA
/// run does — until they have to wait: `waiting` are runs to list while they are `queued`, whoever
/// runs them (ADR-0245 CQ7, `include=waiting`). Empty is the read as it was.
///
/// A run nobody called for ([`crate::dm_listen::LISTEN_ADDRESSING`]) is listed once it has begun, as in
/// the "running now" read: nobody waits for one that has not, and it may well end without a word.
pub async fn list_channel_run_progress_base_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    active_only: bool,
    waiting: &[Uuid],
    limit: i64,
) -> Result<Vec<RunProgressBase>, DbError> {
    let sql = format!(
        "{select} \
           FROM agent_run r \
           {PROGRESS_APPROVAL_JOIN} \
           {PROGRESS_PLAN_JOIN} \
          WHERE r.workspace_id = $1 AND r.channel_id = $2 \
            AND (agent_run_event_is_hosted(r.workspace_id, r.agent_member_id) \
                 OR EXISTS (SELECT 1 FROM team_ai_task t \
                             WHERE t.workspace_id = r.workspace_id AND t.run_id = r.id) \
                 OR (r.status = 'queued' AND r.id = ANY($5))) \
            AND NOT (r.status = 'queued' AND COALESCE(r.input->>'addressing' = 'dm_listen', false)) \
            AND ($3::boolean = false OR r.status IN ('queued','running','awaiting_approval','paused')) \
          ORDER BY r.created_at DESC, r.id DESC \
          LIMIT $4",
        select = progress_select_sql(),
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(active_only)
        .bind(limit)
        .bind(waiting)
        .fetch_all(&mut *conn)
        .await?;
    let mut base = Vec::with_capacity(rows.len());
    for row in &rows {
        base.push(decode_progress_base(row)?);
    }
    Ok(base)
}

/// The newest `limit` runs of a channel that have not begun and are no outside agent's, as
/// `(run, agent)`. Which of them wait for our worker is the outbox's to say.
pub async fn queued_channel_runs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    limit: i64,
) -> Result<Vec<(Uuid, Uuid)>, DbError> {
    Ok(sqlx::query_as(
        "SELECT r.id, r.agent_member_id FROM agent_run r \
          WHERE r.workspace_id = $1 AND r.channel_id = $2 AND r.status = 'queued' \
            AND NOT agent_run_event_is_hosted(r.workspace_id, r.agent_member_id) \
          ORDER BY r.created_at DESC, r.id DESC LIMIT $3",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(limit)
    .fetch_all(&mut *conn)
    .await?)
}

// ---------------------------------------------------------------------------
// R1 — "running now" across the viewer's channels (ADR-0200 증보 2026-10-15)
// ---------------------------------------------------------------------------

/// The page cap of the "running now" read (R1: `limit ≤ 100`).
pub const ACTIVE_RUN_PAGE_MAX: i64 = 100;

/// `?limit=` for the "running now" read. Like [`crate::validated_run_limit`] an
/// unparsable value falls back to the default rather than 400ing, but the cap is
/// R1's 100, not the history reads' 200.
pub fn validated_active_run_limit(raw: Option<&str>) -> i64 {
    raw.and_then(|raw| raw.trim().parse::<i64>().ok())
        .unwrap_or(50)
        .clamp(1, ACTIVE_RUN_PAGE_MAX)
}

/// `scope=` of the "running now" read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActiveRunScope {
    /// Every visible run (the default — channels the viewer is a member of).
    Team,
    /// Only runs the viewer requested: the author of a mention run's trigger
    /// message, or the actor of a work run's `agent.work.queued` audit row (the
    /// run has no requester column — the same source the team board reads).
    Mine,
}

impl ActiveRunScope {
    fn is_mine(self) -> bool {
        matches!(self, ActiveRunScope::Mine)
    }
}

/// The viewer (`$2`) asked for the run `r`: they wrote the message that called the agent, or queued the work.
const ASKED_BY_VIEWER: &str = "(EXISTS (SELECT 1 FROM message tm \
                   WHERE tm.workspace_id = r.workspace_id AND tm.id = r.trigger_message_id \
                     AND tm.author_member_id = $2) \
          OR EXISTS (SELECT 1 FROM audit_log al \
                      WHERE al.workspace_id = r.workspace_id AND al.run_id = r.id \
                        AND al.action = 'agent.work.queued' AND al.actor_member_id = $2))";

/// The ONE predicate that decides which runs the "running now" read may show:
/// a non-terminal run whose channel is unarchived and has the viewer as an
/// active member (`left_at IS NULL` — a DM's runs are therefore its two
/// people's), optionally narrowed to runs the viewer requested. Every agent
/// kind (hosted, managed, BYOA, team AI) and every trigger (mention, work)
/// counts. The page and the per-agent counts both read through it, so a row
/// can never be counted that cannot be listed, or listed that is not counted.
///
/// A run nobody called for ([`crate::dm_listen::LISTEN_ADDRESSING`]) is seen once it has begun: nobody
/// waits for one that has not, and it may well end without a word (ADR-0217 증보 3, #8097).
///
/// Binds: `$1` workspace, `$2` viewer member, `$3` mine-only flag.
const ACTIVE_VISIBLE_FROM: &str = "FROM agent_run r \
     JOIN channel c \
       ON c.workspace_id = r.workspace_id AND c.id = r.channel_id AND c.archived_at IS NULL \
     JOIN membership vm \
       ON vm.workspace_id = r.workspace_id AND vm.channel_id = r.channel_id \
      AND vm.member_id = $2 AND vm.left_at IS NULL ";

fn active_visible_where() -> String {
    format!(
        "WHERE r.workspace_id = $1 \
      AND r.status IN ('queued','running','awaiting_approval','paused') \
      AND NOT (r.status = 'queued' AND COALESCE(r.input->>'addressing' = 'dm_listen', false)) \
      AND ($3::boolean = false OR {ASKED_BY_VIEWER}) "
    )
}

/// Which of `runs` the viewer asked for. It is the `scope=mine` filter itself: who is told how many
/// jobs are ahead (ADR-0245 CQ7-4) is whoever would find the run under 「내가 시킨 것」.
pub async fn active_runs_asked_by_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    runs: &[Uuid],
) -> Result<HashSet<Uuid>, DbError> {
    if runs.is_empty() {
        return Ok(HashSet::new());
    }
    let sql = format!(
        "SELECT r.id {ACTIVE_VISIBLE_FROM} {visible} AND r.id = ANY($4)",
        visible = active_visible_where(),
    );
    Ok(sqlx::query_scalar::<_, Uuid>(&sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(ActiveRunScope::Mine.is_mine())
        .bind(runs)
        .fetch_all(&mut *conn)
        .await?
        .into_iter()
        .collect())
}

/// A run as somebody in its channel sees it, over or not.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SeenRun {
    pub agent_member_id: Uuid,
    pub status: crate::run::RunStatus,
    /// The viewer asked for it, in the sense of `scope=mine`.
    pub asked_by_viewer: bool,
}

/// The run, or `None` when there is none the viewer sees now: it is of a channel they are not in, or one nobody called for that
/// has not begun.
pub async fn run_seen_by_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    run_id: Uuid,
) -> Result<Option<SeenRun>, DbError> {
    let sql = format!(
        "SELECT r.agent_member_id, r.status::text AS status_label, {ASKED_BY_VIEWER} AS asked \
           {ACTIVE_VISIBLE_FROM} \
          WHERE r.workspace_id = $1 AND r.id = $3 \
            AND NOT (r.status = 'queued' AND COALESCE(r.input->>'addressing' = 'dm_listen', false))"
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(run_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let label: String = row.try_get("status_label")?;
    let status = crate::run::RunStatus::from_db_label(&label)
        .ok_or_else(|| sqlx::Error::Decode(format!("unknown run_status '{label}'").into()))?;
    Ok(Some(SeenRun {
        agent_member_id: row.try_get("agent_member_id")?,
        status,
        asked_by_viewer: row.try_get("asked")?,
    }))
}

/// Keep the run's status as it is until this transaction ends. Never waits: `false` when somebody is changing the run at this
/// moment. A stop takes the run first and its agent's connection later, so whoever holds the connection may not queue here.
pub async fn hold_run_if_free_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<bool, DbError> {
    let held: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM agent_run WHERE workspace_id = $1 AND id = $2 FOR SHARE SKIP LOCKED",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(held.is_some())
}

/// The `(created_at, id)` keyset position of `cursor`, or `None` when that run is
/// not in a channel the viewer can see (the caller answers 400, not an empty
/// page). The run need not still be active: a run that finished between two
/// page reads is still a valid place to resume from.
pub async fn active_run_cursor_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    cursor: Uuid,
) -> Result<Option<(DateTime<Utc>, Uuid)>, DbError> {
    let row = sqlx::query(
        "SELECT r.created_at, r.id FROM agent_run r \
           JOIN membership vm \
             ON vm.workspace_id = r.workspace_id AND vm.channel_id = r.channel_id \
            AND vm.member_id = $2 AND vm.left_at IS NULL \
          WHERE r.workspace_id = $1 AND r.id = $3",
    )
    .bind(workspace_id)
    .bind(viewer_member_id)
    .bind(cursor)
    .fetch_optional(&mut *conn)
    .await?;
    match row {
        Some(row) => Ok(Some((row.try_get("created_at")?, row.try_get("id")?))),
        None => Ok(None),
    }
}

/// One keyset page of the "running now" read, newest first, without delivery-job
/// facts. `next_cursor` is `Some` only when a further page exists (the query
/// reads `limit + 1`).
pub async fn list_active_run_progress_base_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    scope: ActiveRunScope,
    after: Option<(DateTime<Utc>, Uuid)>,
    limit: i64,
) -> Result<(Vec<RunProgressBase>, Option<Uuid>), DbError> {
    let sql = format!(
        "{select} \
           {ACTIVE_VISIBLE_FROM} \
           {PROGRESS_APPROVAL_JOIN} \
           {PROGRESS_PLAN_JOIN} \
           {visible} \
            AND ($4::timestamptz IS NULL OR (r.created_at, r.id) < ($4, $5)) \
          ORDER BY r.created_at DESC, r.id DESC \
          LIMIT $6",
        select = progress_select_sql(),
        visible = active_visible_where(),
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(scope.is_mine())
        .bind(after.map(|(at, _)| at))
        .bind(after.map(|(_, id)| id))
        .bind(limit + 1)
        .fetch_all(&mut *conn)
        .await?;
    let mut base = Vec::with_capacity(rows.len());
    for row in &rows {
        base.push(decode_progress_base(row)?);
    }
    let next_cursor = if base.len() as i64 > limit {
        base.truncate(limit as usize);
        base.last().map(|run| run.summary.id)
    } else {
        None
    };
    Ok((base, next_cursor))
}

/// Per-agent counts of the runs the "running now" read can show — over the
/// WHOLE visible set, never the page, so `limit=1` does not shrink them.
/// `queued` is the raw status: the route moves the leased ones to `claimed`
/// with the outbox facts (this crate owns no outbox SQL), which is why the
/// queued run ids come along.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VisibleAgentRunCounts {
    pub agent_member_id: Uuid,
    pub queued: i64,
    pub running: i64,
    pub awaiting_approval: i64,
    pub paused: i64,
    pub queued_run_ids: Vec<Uuid>,
}

/// [`VisibleAgentRunCounts`] for every agent with at least one visible run in
/// `scope`, ordered by agent id. An agent with no visible run is not listed at
/// all — naming it would tell the viewer it is busy in rooms they cannot see.
pub async fn visible_active_run_counts_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    scope: ActiveRunScope,
) -> Result<Vec<VisibleAgentRunCounts>, DbError> {
    let sql = format!(
        "SELECT r.agent_member_id, \
                count(*) FILTER (WHERE r.status = 'queued') AS queued, \
                count(*) FILTER (WHERE r.status = 'running') AS running, \
                count(*) FILTER (WHERE r.status = 'awaiting_approval') AS awaiting_approval, \
                count(*) FILTER (WHERE r.status = 'paused') AS paused, \
                COALESCE(array_agg(r.id) FILTER (WHERE r.status = 'queued'), '{{}}'::uuid[]) \
                  AS queued_run_ids \
           {ACTIVE_VISIBLE_FROM} \
           {visible} \
          GROUP BY r.agent_member_id \
          ORDER BY r.agent_member_id",
        visible = active_visible_where(),
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(scope.is_mine())
        .fetch_all(&mut *conn)
        .await?;
    let mut counts = Vec::with_capacity(rows.len());
    for row in &rows {
        counts.push(VisibleAgentRunCounts {
            agent_member_id: row.try_get("agent_member_id")?,
            queued: row.try_get("queued")?,
            running: row.try_get("running")?,
            awaiting_approval: row.try_get("awaiting_approval")?,
            paused: row.try_get("paused")?,
            queued_run_ids: row.try_get("queued_run_ids")?,
        });
    }
    Ok(counts)
}

/// Each listed agent's non-terminal runs in the WHOLE workspace — every
/// channel, every requester — as one number (R1 `activeTotal`). The same class
/// of leak as D3's `ahead_total` ("this agent is busy"), and nothing else: no
/// id, channel, requester or title of a run the viewer cannot see.
///
/// A run that only holds a request to let its agent into a DM is no work of the agent's and is not counted (ADR-0217 증보 2,
/// #8126): it can wait for a day, and nobody outside that DM is told that an agent was called into one. Nor is one that
/// nobody called for and that has not begun.
pub async fn workspace_active_run_totals_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agents: &[Uuid],
) -> Result<HashMap<Uuid, i64>, DbError> {
    if agents.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query(
        "SELECT r.agent_member_id, count(*) AS total FROM agent_run r \
          WHERE r.workspace_id = $1 AND r.agent_member_id = ANY($2) \
            AND r.status IN ('queued','running','awaiting_approval','paused') \
            AND NOT (r.status = 'awaiting_approval' AND r.input->>'dm_admission_id' IS NOT NULL) \
            AND NOT (r.status = 'queued' AND COALESCE(r.input->>'addressing' = $3, false)) \
          GROUP BY r.agent_member_id",
    )
    .bind(workspace_id)
    .bind(agents)
    .bind(crate::dm_listen::LISTEN_ADDRESSING)
    .fetch_all(&mut *conn)
    .await?;
    let mut totals = HashMap::with_capacity(rows.len());
    for row in &rows {
        totals.insert(row.try_get("agent_member_id")?, row.try_get("total")?);
    }
    Ok(totals)
}

/// Which of `channels` the viewer is an active member of.
pub async fn visible_channels_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    channels: &[Uuid],
) -> Result<HashSet<Uuid>, DbError> {
    if channels.is_empty() {
        return Ok(HashSet::new());
    }
    Ok(sqlx::query_scalar::<_, Uuid>(
        "SELECT channel_id FROM membership \
          WHERE workspace_id = $1 AND member_id = $2 AND left_at IS NULL \
            AND channel_id = ANY($3)",
    )
    .bind(workspace_id)
    .bind(viewer_member_id)
    .bind(channels)
    .fetch_all(&mut *conn)
    .await?
    .into_iter()
    .collect())
}

/// Preliminary channel filter. The route also requires the exact visible card in the bundle.
pub fn approval_is_named_to_viewer(
    approval_channel_id: Option<Uuid>,
    visible: &HashSet<Uuid>,
) -> bool {
    approval_channel_id.is_some_and(|channel| visible.contains(&channel))
}

/// Join the run-side facts with the delivery-job facts and the claimable queue.
/// Pure: no SQL, so the honesty rules below are testable without a database.
///
/// * `jobs` is keyed by run id; a run with no pending job simply has no entry.
/// * `queue` is every agent's claimable queue in claim order.
/// * `visible` is the set of channels the viewer may name runs **and approvals** from: a
///   run's pending approval is named (`approval_id`, `approval_expires_at`) only when
///   [`approval_is_named_to_viewer`] says so for the channel it was raised in, the rule the
///   `bundle` follows. The caller asks for the queue's channels and the approvals' channels
///   in one go.
/// * `turns_ahead` holds the viewer's own runs only: whoever reads it here is told.
/// * `guest`: a guest is told no number about the queue, not even the ones a
///   teammate gets (ADR-0219 P-7 · A-13).
pub fn assemble_run_progress(
    base: Vec<RunProgressBase>,
    jobs: &HashMap<Uuid, JobFacts>,
    queue: &[QueueEntry],
    turns_ahead: &HashMap<Uuid, i64>,
    visible: &HashSet<Uuid>,
    guest: bool,
) -> Vec<RunProgressRow> {
    use crate::run::RunStatus;
    let mut by_agent: HashMap<Uuid, Vec<&QueueEntry>> = HashMap::new();
    for entry in queue {
        by_agent
            .entry(entry.agent_member_id)
            .or_default()
            .push(entry);
    }
    base.into_iter()
        .map(|run| {
            let job = jobs.get(&run.summary.id).copied();
            let status = run.summary.status;
            let phase = RunPhase::of(status, job.is_some_and(|job| job.leased));
            let lease_state = match job {
                Some(job) if job.leased && job.lease_live => LeaseState::Live,
                Some(job) if job.leased => LeaseState::Stale,
                _ => LeaseState::None,
            };
            let (queue_position, ahead_total, ahead) = match job {
                Some(job) if status == RunStatus::Queued && !job.leased && !guest => {
                    position_in_queue(job.job_id, by_agent.get(&run.agent_member_id), visible)
                }
                _ => (None, 0, Vec::new()),
            };
            let approval_is_theirs = approval_is_named_to_viewer(run.approval_channel_id, visible);
            RunProgressRow {
                phase,
                lease_state,
                step_count: run.step_count,
                claimed_at: run.claimed_at,
                latest_stage: run.latest_stage,
                last_event_at: run.last_event_at,
                approval_id: run.approval_id.filter(|_| approval_is_theirs),
                approval_expires_at: run.approval_expires_at.filter(|_| approval_is_theirs),
                end_reason: run.end_reason,
                queue_position,
                ahead_total,
                ahead,
                turns_ahead: turns_ahead.get(&run.summary.id).copied().filter(|_| !guest),
                waiting_reason: None,
                recall: None,
                asleep: None,
                agent_member_id: run.agent_member_id,
                summary: run.summary,
                spent: None,
                plan: run.plan,
                result: status.is_terminal().then_some(run.result),
                work_item_id: run.work_item_id,
                work_item_number: None,
            }
        })
        .collect()
}

fn position_in_queue(
    job_id: i64,
    queue: Option<&Vec<&QueueEntry>>,
    visible: &HashSet<Uuid>,
) -> (Option<i64>, i64, Vec<AheadRun>) {
    let Some(queue) = queue else {
        return (None, 0, Vec::new());
    };
    // The run's own job is not claimable (connection not active, token revoked,
    // channel not approved, not yet available): there is no honest position, so
    // none is given.
    let Some(index) = queue.iter().position(|entry| entry.job_id == job_id) else {
        return (None, 0, Vec::new());
    };
    let ahead: Vec<AheadRun> = queue[..index]
        .iter()
        .filter(|entry| visible.contains(&entry.channel_id))
        .map(|entry| AheadRun {
            run_id: entry.run_id,
            channel_id: entry.channel_id,
        })
        .collect();
    (Some(index as i64 + 1), index as i64, ahead)
}

/// One ledger row as a client may see it. No `seq`, no free text beyond the agent-reported
/// `stage`, activity label / id and plan step.
#[derive(Debug, Clone)]
pub struct RunEventRow {
    /// 1-based position in this run's ledger — an ordering aid, not a counter of
    /// anything outside this run.
    pub ordinal: i64,
    pub kind: String,
    pub stage: Option<String>,
    /// As the ledger stores it. On a row that names an approval (`approval_decided`: how it
    /// ended) it goes with [`RunEventRow::approval_id`] — see [`redact_unseen_approvals_in_tx`].
    pub code: Option<String>,
    /// As the ledger stores it. Whoever hands it to a person first passes the rows through
    /// [`redact_unseen_approvals_in_tx`], which keeps it only where
    /// [`approval_is_named_to_viewer`] says the viewer may be told (the events route does).
    pub approval_id: Option<Uuid>,
    /// Who did it: the agent that asked, the person who decided. On a row that names an
    /// approval it goes with [`RunEventRow::approval_id`] — see
    /// [`redact_unseen_approvals_in_tx`].
    pub actor_member_id: Option<Uuid>,
    /// `tool_call` rows only: the oort tool name (ADR-0200 증보 2026-10-15 T1).
    pub tool: Option<String>,
    /// `tool_call` rows only: the server-measured duration.
    pub duration_ms: Option<i32>,
    /// `activity` rows only, and only with [`RunEventInclude::activity`]: the newest state of
    /// one activity id (ADR-0200 증보 7 7-7). Agent-reported plain text.
    pub activity: Option<ActivityView>,
    /// `plan` rows only, and only with [`RunEventInclude::activity`]: the newest whole plan.
    pub plan: Option<Vec<PlanStepView>>,
    /// An `activity` row: the time of its last update (the first report is
    /// [`ActivityView::started_at`]).
    pub created_at: DateTime<Utc>,
}

/// One activity as its newest report left it (ADR-0200 증보 7 7-7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivityView {
    pub id: String,
    pub kind: String,
    pub label: Option<String>,
    pub status: String,
    pub n: i32,
    /// The id's FIRST report, carried on every later row.
    pub started_at: DateTime<Utc>,
}

/// One step of the newest plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanStepView {
    pub text: String,
    pub status: String,
}

/// Which opt-in ledger kinds a read asks for. Clients built before a kind reject a
/// ledger holding a kind they do not know, so every kind added after the first
/// release is returned only on request (`?include=`).
///
/// `Default` is **everything off**. That default is what keeps the helper's read tool
/// (`get_agent_run`, `RunEventInclude::default()`) from ever carrying an agent's activity
/// label or plan text into a model's context (ADR-0200 증보 7 7-7, 7-8).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RunEventInclude {
    /// `doorbell_rung` rows (ADR-0200 증보 2026-10-14).
    pub doorbell: bool,
    /// `tool_call` rows plus the tally (ADR-0200 증보 2026-10-15 T4).
    pub tools: bool,
    /// `activity` / `plan` rows (folded to the newest) plus the activity total
    /// (ADR-0200 증보 7 7-7).
    pub activity: bool,
}

/// Per-tool totals of one run's oort calls (`agent_run_tool_tally`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolTallyRow {
    pub tool: String,
    pub ok: i64,
    pub error: i64,
    pub duration_ms_sum: i64,
}

/// The units of ENDED activities of one kind (`agent_run_activity_tally`): the agent's own
/// report, not a count oort made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivityTallyRow {
    pub kind: String,
    pub completed: i64,
    pub failed: i64,
}

/// One run's ledger as a viewer may read it.
#[derive(Debug, Clone, Default)]
pub struct RunLedger {
    pub events: Vec<RunEventRow>,
    /// `Some` only when [`RunEventInclude::tools`] was asked for.
    pub tool_tally: Option<Vec<ToolTallyRow>>,
    /// `Some` only with `tools`: whether calls were counted past the row cap (the tally
    /// holds more calls than the ledger has `tool_call` rows).
    pub tool_call_rows_capped: Option<bool>,
    /// `Some` only with [`RunEventInclude::activity`]: the ended units per kind, in the
    /// vocabulary's order, kinds with nothing ended left out.
    pub activity_tally: Option<Vec<ActivityTallyRow>>,
    /// `Some` only with `activity`: the total is larger than the ended activities still
    /// shown, so part of it survives only as a total (the roll removed the rest).
    pub activity_rows_trimmed: Option<bool>,
}

/// The whole ledger of one run (≤ 200 rows), oldest first — or `None` when the run
/// is not in this workspace or the viewer is not an active member of its channel.
/// Both are the same `None`, so the answer is no existence oracle (ADR-0200 D3).
///
/// `doorbell_rung` rows (ADR-0200 증보 2026-10-14) are returned only when the caller asks
/// (`include_doorbell`): clients built before that kind reject a ledger with a kind they
/// do not know, so the default read must stay what they can parse. `tool_call` and
/// `activity`/`plan` rows are never returned here — see [`list_run_ledger_in_tx`].
pub async fn list_run_events_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    viewer_member_id: Uuid,
    include_doorbell: bool,
) -> Result<Option<Vec<RunEventRow>>, DbError> {
    Ok(list_run_ledger_in_tx(
        conn,
        workspace_id,
        run_id,
        viewer_member_id,
        RunEventInclude {
            doorbell: include_doorbell,
            tools: false,
            activity: false,
        },
    )
    .await?
    .map(|ledger| ledger.events))
}

/// [`list_run_events_in_tx`] with every opt-in kind selectable. With `tools`, the
/// `tool_call` rows (≤ 100 per run, ADR-0200 증보 T3) ride along — so the row bound is
/// 300 — and the run's per-tool tally is returned beside them. With `activity`, the
/// agent-reported rows ride along **folded**: one row per activity id (the newest, ≤ 100
/// ids by the roll of migration 168) and the newest plan (1) — so the bound is
/// `200 + (tools: 100) + (activity: 100 + 1)` — beside the ended-unit total. The folded rows
/// have their own bound and are not cut by the oldest-first `LIMIT` of the rest.
///
/// Without `activity` not one `activity` or `plan` row leaves this function.
///
/// The rows carry `approval_id`, `actor_member_id` and `code` as stored, and this read touches
/// no `approval` row: the team AI's `get_agent_run` calls it as `momo_helper_read`, a role with
/// no SELECT on `approval` whose answer shows stage names only. A reader that names an approval
/// to a person redacts the rows with [`redact_unseen_approvals_in_tx`] first.
pub async fn list_run_ledger_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    viewer_member_id: Uuid,
    include: RunEventInclude,
) -> Result<Option<RunLedger>, DbError> {
    // `expired`: the run finished past retention, so its ledger answers empty even before
    // the sweep has deleted it (ADR-0200 D2). `None` = not in this workspace / not a member.
    let visible: Option<bool> = sqlx::query_scalar(
        "SELECT (r.finished_at IS NOT NULL \
                 AND r.finished_at < clock_timestamp() - make_interval(days => $4)) AS expired \
           FROM agent_run r \
           JOIN membership m \
             ON m.workspace_id = r.workspace_id AND m.channel_id = r.channel_id \
            AND m.member_id = $3 AND m.left_at IS NULL \
          WHERE r.workspace_id = $1 AND r.id = $2",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(viewer_member_id)
    .bind(crate::run_event::RUN_EVENT_RETENTION_DAYS)
    .fetch_optional(&mut *conn)
    .await?;
    let empty_tools = || include.tools.then(Vec::new);
    match visible {
        None => return Ok(None),
        Some(true) => {
            return Ok(Some(RunLedger {
                events: Vec::new(),
                tool_tally: empty_tools(),
                tool_call_rows_capped: include.tools.then_some(false),
                activity_tally: include.activity.then(Vec::new),
                activity_rows_trimmed: include.activity.then_some(false),
            }))
        }
        Some(false) => {}
    }
    let limit: i64 = if include.tools {
        200 + crate::run_event::TOOL_CALL_ROWS_PER_RUN
    } else {
        200
    };
    // The agent-reported kinds never ride this query: they are folded and bounded below,
    // and only when asked for.
    let rows = sqlx::query(
        "SELECT e.seq, e.kind, e.stage, e.code, e.approval_id, e.actor_member_id, \
                e.tool, e.duration_ms, e.created_at \
           FROM agent_run_event e \
          WHERE e.workspace_id = $1 AND e.run_id = $2 \
            AND e.kind NOT IN ('activity', 'plan') \
            AND ($3 OR e.kind <> 'doorbell_rung') \
            AND ($4 OR e.kind <> 'tool_call') \
          ORDER BY e.seq ASC \
          LIMIT $5",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(include.doorbell)
    .bind(include.tools)
    .bind(limit)
    .fetch_all(&mut *conn)
    .await?;
    // `seq` orders the merge below and goes no further: it is not a client value.
    let mut keyed: Vec<(i64, RunEventRow)> = Vec::with_capacity(rows.len());
    for row in &rows {
        keyed.push((
            row.try_get("seq")?,
            RunEventRow {
                ordinal: 0,
                kind: row.try_get("kind")?,
                stage: row.try_get("stage")?,
                code: row.try_get("code")?,
                approval_id: row.try_get("approval_id")?,
                actor_member_id: row.try_get("actor_member_id")?,
                tool: row.try_get("tool")?,
                duration_ms: row.try_get("duration_ms")?,
                activity: None,
                plan: None,
                created_at: row.try_get("created_at")?,
            },
        ));
    }

    let mut activity_tally = None;
    let mut activity_rows_trimmed = None;
    if include.activity {
        // The newest row of each activity id; `ORDER BY seq DESC LIMIT` keeps the newest
        // ids if the roll ever left more than its bound.
        let folded = sqlx::query(
            "SELECT * FROM ( \
               SELECT DISTINCT ON (e.activity_id) \
                      e.seq, e.actor_member_id, e.activity_id, e.activity_kind, e.label, \
                      e.activity_status, e.activity_n, e.activity_started_at, e.created_at \
                 FROM agent_run_event e \
                WHERE e.workspace_id = $1 AND e.run_id = $2 AND e.kind = 'activity' \
                ORDER BY e.activity_id, e.seq DESC) newest \
              ORDER BY newest.seq DESC \
              LIMIT $3",
        )
        .bind(workspace_id)
        .bind(run_id)
        .bind(crate::run_activity::ACTIVITY_ROWS_PER_RUN)
        .fetch_all(&mut *conn)
        .await?;
        let mut ended_shown: i64 = 0;
        for row in &folded {
            let status: String = row.try_get("activity_status")?;
            let n: i32 = row.try_get("activity_n")?;
            if status == "completed" || status == "failed" {
                ended_shown += i64::from(n);
            }
            keyed.push((
                row.try_get("seq")?,
                RunEventRow {
                    ordinal: 0,
                    kind: "activity".to_string(),
                    stage: None,
                    code: None,
                    approval_id: None,
                    actor_member_id: row.try_get("actor_member_id")?,
                    tool: None,
                    duration_ms: None,
                    activity: Some(ActivityView {
                        id: row.try_get("activity_id")?,
                        kind: row.try_get("activity_kind")?,
                        label: row.try_get("label")?,
                        status,
                        n,
                        started_at: row.try_get("activity_started_at")?,
                    }),
                    plan: None,
                    created_at: row.try_get("created_at")?,
                },
            ));
        }
        // The newest whole plan; the older ones are superseded and never read.
        let newest_plan = sqlx::query(
            "SELECT e.seq, e.actor_member_id, e.plan, e.created_at \
               FROM agent_run_event e \
              WHERE e.workspace_id = $1 AND e.run_id = $2 AND e.kind = 'plan' \
              ORDER BY e.seq DESC LIMIT 1",
        )
        .bind(workspace_id)
        .bind(run_id)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some(row) = newest_plan {
            let stored: serde_json::Value = row.try_get("plan")?;
            let steps = stored
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            Some(PlanStepView {
                                text: item.get("text")?.as_str()?.to_string(),
                                status: item.get("status")?.as_str()?.to_string(),
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            keyed.push((
                row.try_get("seq")?,
                RunEventRow {
                    ordinal: 0,
                    kind: "plan".to_string(),
                    stage: None,
                    code: None,
                    approval_id: None,
                    actor_member_id: row.try_get("actor_member_id")?,
                    tool: None,
                    duration_ms: None,
                    activity: None,
                    plan: Some(steps),
                    created_at: row.try_get("created_at")?,
                },
            ));
        }
        let total_rows = sqlx::query(
            "SELECT kind, completed_units, failed_units \
               FROM agent_run_activity_tally \
              WHERE workspace_id = $1 AND run_id = $2",
        )
        .bind(workspace_id)
        .bind(run_id)
        .fetch_all(&mut *conn)
        .await?;
        let mut totals: Vec<ActivityTallyRow> = Vec::with_capacity(total_rows.len());
        for row in &total_rows {
            let completed: i64 = row.try_get("completed_units")?;
            let failed: i64 = row.try_get("failed_units")?;
            if completed > 0 || failed > 0 {
                totals.push(ActivityTallyRow {
                    kind: row.try_get("kind")?,
                    completed,
                    failed,
                });
            }
        }
        // The vocabulary's order, so the wire order does not depend on the table's.
        totals.sort_by_key(|row| {
            crate::run_activity::ACTIVITY_KINDS
                .iter()
                .position(|kind| *kind == row.kind)
                .unwrap_or(usize::MAX)
        });
        let counted: i64 = totals.iter().map(|row| row.completed + row.failed).sum();
        activity_rows_trimmed = Some(counted > ended_shown);
        activity_tally = Some(totals);
    }

    keyed.sort_by_key(|(seq, _)| *seq);
    let mut events: Vec<RunEventRow> = Vec::with_capacity(keyed.len());
    for (index, (_, mut event)) in keyed.into_iter().enumerate() {
        event.ordinal = index as i64 + 1;
        events.push(event);
    }
    if !include.tools {
        return Ok(Some(RunLedger {
            events,
            tool_tally: None,
            tool_call_rows_capped: None,
            activity_tally,
            activity_rows_trimmed,
        }));
    }
    let tally_rows = sqlx::query(
        "SELECT tool, ok_count, error_count, duration_ms_sum \
           FROM agent_run_tool_tally \
          WHERE workspace_id = $1 AND run_id = $2 \
          ORDER BY tool",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut tally = Vec::with_capacity(tally_rows.len());
    for row in &tally_rows {
        tally.push(ToolTallyRow {
            tool: row.try_get("tool")?,
            ok: row.try_get("ok_count")?,
            error: row.try_get("error_count")?,
            duration_ms_sum: row.try_get("duration_ms_sum")?,
        });
    }
    let counted: i64 = tally.iter().map(|row| row.ok + row.error).sum();
    let written = events.iter().filter(|e| e.kind == "tool_call").count() as i64;
    Ok(Some(RunLedger {
        events,
        tool_tally: Some(tally),
        tool_call_rows_capped: Some(counted > written),
        activity_tally,
        activity_rows_trimmed,
    }))
}

/// Narrow the approval facts of each row of a run's ledger to what `viewer_member_id` may be
/// told (#5007): an approval is named only from a channel the viewer is an active member
/// of — [`approval_is_named_to_viewer`], the rule the run progress read and the `bundle`
/// follow — whichever channel the run itself is in. Each row is judged by **its own**
/// approval, so one ledger can name the approvals of one room and not the next.
///
/// A row whose approval the viewer may not be told loses its `approval_id`, and with it who
/// asked or decided it (`actor_member_id`) and how it ended (`code`), by the same verdict:
/// those are the approval's room's business too. The row itself stays — kind, time, order and
/// ordinal, like every row that names no approval, are the same for everyone who may read the
/// run.
///
/// A step after [`list_run_ledger_in_tx`], not a join inside it: that read also serves the
/// team AI's `get_agent_run`, which runs as `momo_helper_read` and cannot read `approval`.
/// The caller has already proven the viewer may read the run.
pub async fn redact_unseen_approvals_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    events: &mut [RunEventRow],
) -> Result<(), DbError> {
    let named: Vec<Uuid> = events
        .iter()
        .filter_map(|event| event.approval_id)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if named.is_empty() {
        return Ok(());
    }
    let visible =
        crate::approval::visible_approvals_in_tx(conn, workspace_id, viewer_member_id, &named)
            .await?;
    redact_ledger_approvals(events, &visible);
    Ok(())
}

fn redact_ledger_approvals(events: &mut [RunEventRow], visible: &HashSet<Uuid>) {
    for event in events {
        let Some(approval) = event.approval_id else {
            continue;
        };
        if !visible.contains(&approval) {
            event.approval_id = None;
            event.actor_member_id = None;
            event.code = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::RunStatus;

    fn at(secs: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(secs, 0).expect("a timestamp")
    }

    /// A run of channel `own`, parked on `approval` = `(id, the channel it was raised in)`.
    fn parked(own: Uuid, approval: Option<(Uuid, Uuid)>) -> RunProgressBase {
        RunProgressBase {
            summary: AgentRunSummaryRow {
                id: Uuid::new_v4(),
                channel_id: own,
                trigger_message_id: None,
                trigger_summary: None,
                status: RunStatus::AwaitingApproval,
                end_reason: None,
                started_at: Some(at(1)),
                finished_at: None,
                created_at: at(1),
                updated_at: at(2),
            },
            agent_member_id: Uuid::new_v4(),
            step_count: 1,
            end_reason: None,
            claimed_at: None,
            latest_stage: None,
            last_event_at: None,
            approval_id: approval.map(|(id, _)| id),
            approval_channel_id: approval.map(|(_, channel)| channel),
            approval_expires_at: approval.map(|_| at(3_600)),
            plan: None,
            result: RunResultFacts::default(),
            work_item_id: None,
        }
    }

    fn assemble(base: Vec<RunProgressBase>, visible: &[Uuid]) -> Vec<RunProgressRow> {
        let visible: HashSet<Uuid> = visible.iter().copied().collect();
        assemble_run_progress(base, &HashMap::new(), &[], &HashMap::new(), &visible, false)
    }

    #[test]
    fn a_pending_approval_is_named_only_from_a_room_the_viewer_is_in() {
        let (own, raised_in, other) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        let approval = Uuid::from_u128(10);

        // The approval's room is the viewer's: named, with its deadline.
        let rows = assemble(
            vec![parked(own, Some((approval, raised_in)))],
            &[own, raised_in],
        );
        assert_eq!(rows[0].approval_id, Some(approval));
        assert_eq!(rows[0].approval_expires_at, Some(at(3_600)));

        // The run's room is the viewer's but the approval's is not: neither field.
        let rows = assemble(
            vec![parked(own, Some((approval, raised_in)))],
            &[own, other],
        );
        assert_eq!(rows[0].approval_id, None);
        assert_eq!(rows[0].approval_expires_at, None);

        // The approval's room decides, not the run's: seen from the approval's room alone, it
        // is named even though the run's own room is not the viewer's.
        let rows = assemble(vec![parked(own, Some((approval, raised_in)))], &[raised_in]);
        assert_eq!(rows[0].approval_id, Some(approval));

        // A run parked on nothing names nothing, in whatever rooms.
        let rows = assemble(vec![parked(own, None)], &[own, raised_in]);
        assert_eq!(rows[0].approval_id, None);
        assert_eq!(rows[0].approval_expires_at, None);
    }

    #[test]
    fn a_guest_is_told_no_number_about_a_queue() {
        let here = Uuid::from_u128(1);
        let told = |guest: bool| {
            let mut run = parked(here, None);
            run.summary.status = RunStatus::Queued;
            let (id, agent) = (run.summary.id, run.agent_member_id);
            let job = JobFacts {
                job_id: 2,
                leased: false,
                lease_live: false,
            };
            let entry = |job_id, run_id| QueueEntry {
                job_id,
                agent_member_id: agent,
                run_id,
                channel_id: here,
            };
            let rows = assemble_run_progress(
                vec![run],
                &HashMap::from([(id, job)]),
                &[entry(1, Uuid::new_v4()), entry(2, id)],
                &HashMap::from([(id, 3)]),
                &HashSet::from([here]),
                guest,
            );
            assert_eq!(rows[0].phase, RunPhase::Queued, "that it waits is told");
            (
                rows[0].queue_position,
                rows[0].ahead_total,
                rows[0].ahead.len(),
                rows[0].turns_ahead,
            )
        };
        assert_eq!(told(false), (Some(2), 1, 1, Some(3)));
        assert_eq!(told(true), (None, 0, 0, None));
    }

    /// The actor of a ledger row: every row has one, so that a row that loses its actor is
    /// seen to, and a row that keeps it is too.
    fn actor_of(ordinal: i64) -> Uuid {
        Uuid::from_u128(900 + ordinal as u128)
    }

    /// A ledger row as the table holds it.
    fn ledger_row(
        ordinal: i64,
        kind: &str,
        code: Option<&str>,
        approval: Option<Uuid>,
    ) -> RunEventRow {
        RunEventRow {
            ordinal,
            kind: kind.to_string(),
            stage: None,
            code: code.map(str::to_string),
            approval_id: approval,
            actor_member_id: Some(actor_of(ordinal)),
            tool: None,
            duration_ms: None,
            activity: None,
            plan: None,
            created_at: at(ordinal),
        }
    }

    /// `rooms` = `(approval, the channel it was raised in)`; `visible` = the viewer's channels.
    fn redact(events: &mut [RunEventRow], rooms: &[(Uuid, Uuid)], visible: &[Uuid]) {
        let ids = rooms
            .iter()
            .filter(|(_, room)| visible.contains(room))
            .map(|(id, _)| *id)
            .collect();
        redact_ledger_approvals(events, &ids);
    }

    /// What a viewer is shown of a row: `(ordinal, kind, code, actor, approval)`.
    type Shown = (i64, String, Option<String>, Option<Uuid>, Option<Uuid>);

    fn shown(events: &[RunEventRow]) -> Vec<Shown> {
        events
            .iter()
            .map(|event| {
                (
                    event.ordinal,
                    event.kind.clone(),
                    event.code.clone(),
                    event.actor_member_id,
                    event.approval_id,
                )
            })
            .collect()
    }

    /// A row as stored, and the same row with its approval withheld.
    fn whole(ordinal: i64, kind: &str, code: Option<&str>, approval: Option<Uuid>) -> Shown {
        (
            ordinal,
            kind.to_string(),
            code.map(str::to_string),
            Some(actor_of(ordinal)),
            approval,
        )
    }

    fn bare(ordinal: i64, kind: &str) -> Shown {
        (ordinal, kind.to_string(), None, None, None)
    }

    #[test]
    fn a_ledger_names_an_approval_only_from_a_room_the_viewer_is_in() {
        let (here, away) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let (asked_here, asked_away, orphan) = (
            Uuid::from_u128(11),
            Uuid::from_u128(12),
            Uuid::from_u128(13),
        );
        // `orphan` is a soft reference to an approval that is not there (no foreign key).
        let rooms = [(asked_here, here), (asked_away, away)];
        let ledger = || {
            vec![
                ledger_row(1, "queued", None, None),
                ledger_row(2, "approval_requested", None, Some(asked_here)),
                ledger_row(3, "approval_decided", Some("approved"), Some(asked_here)),
                ledger_row(4, "approval_requested", None, Some(asked_away)),
                ledger_row(5, "approval_decided", Some("rejected"), Some(orphan)),
                // A row that names no approval keeps its code and actor, whoever reads it.
                ledger_row(6, "timed_out", Some("approval_expired"), None),
            ]
        };
        let shown_to = |viewer_in: &[Uuid]| {
            let mut events = ledger();
            redact(&mut events, &rooms, viewer_in);
            shown(&events)
        };
        let queued = whole(1, "queued", None, None);
        let ended = whole(6, "timed_out", Some("approval_expired"), None);
        let asked = |ordinal: i64, approval: Uuid| {
            whole(ordinal, "approval_requested", None, Some(approval))
        };
        let decided = |ordinal: i64, code: &str, approval: Uuid| {
            whole(ordinal, "approval_decided", Some(code), Some(approval))
        };

        // One ledger, each row judged by its own approval, and one verdict for the whole row.
        // The room the viewer is in is told on both of its rows — id, asker, decider and
        // outcome. The other room's, and an approval with no known room (a room's member
        // included), lose all of it together. A row that names no approval is not touched.
        assert_eq!(
            shown_to(&[here]),
            [
                queued.clone(),
                asked(2, asked_here),
                decided(3, "approved", asked_here),
                bare(4, "approval_requested"),
                bare(5, "approval_decided"),
                ended.clone(),
            ]
        );
        assert_eq!(
            shown_to(&[here, away]),
            [
                queued.clone(),
                asked(2, asked_here),
                decided(3, "approved", asked_here),
                asked(4, asked_away),
                bare(5, "approval_decided"),
                ended.clone(),
            ]
        );
        assert_eq!(
            shown_to(&[]),
            [
                queued,
                bare(2, "approval_requested"),
                bare(3, "approval_decided"),
                bare(4, "approval_requested"),
                bare(5, "approval_decided"),
                ended,
            ]
        );
        assert_eq!(
            shown_to(&[Uuid::from_u128(3)]),
            shown_to(&[]),
            "a room that holds none of these approvals tells none of them"
        );

        // The rows themselves do not move: same rows, same order, same times.
        let before = ledger();
        let mut after = ledger();
        redact(&mut after, &rooms, &[]);
        assert_eq!(after.len(), before.len());
        for (after, before) in after.iter().zip(&before) {
            assert_eq!(
                (after.ordinal, &after.kind, after.created_at),
                (before.ordinal, &before.kind, before.created_at)
            );
        }
    }

    /// The progress read and the ledger put the same question to the same facts: whichever
    /// rooms the viewer is in, they name an approval together or not at all, and it is the
    /// approval's room that decides — not the run's.
    #[test]
    fn the_progress_read_and_the_ledger_name_an_approval_to_the_same_viewers() {
        let (own, raised_in, other) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        let approval = Uuid::from_u128(10);
        let rooms = [own, raised_in, other];
        for mask in 0u8..8 {
            let viewer_in: Vec<Uuid> = rooms
                .iter()
                .enumerate()
                .filter(|&(index, _)| mask & (1u8 << index) != 0)
                .map(|(_, room)| *room)
                .collect();
            let progress = assemble(vec![parked(own, Some((approval, raised_in)))], &viewer_in);
            let mut ledger = vec![ledger_row(1, "approval_requested", None, Some(approval))];
            redact(&mut ledger, &[(approval, raised_in)], &viewer_in);
            assert_eq!(
                progress[0].approval_id, ledger[0].approval_id,
                "the viewer is in {viewer_in:?}"
            );
            assert_eq!(
                ledger[0].approval_id.is_some(),
                viewer_in.contains(&raised_in),
                "the viewer is in {viewer_in:?}"
            );
        }
    }
}
