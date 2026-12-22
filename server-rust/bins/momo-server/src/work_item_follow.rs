//! Work items that come out of a run (#8071, ADR-0222 증보 2026-12-22 K1 · K2 · K3 · K7).
//!
//! A person calls an agent from the app; when the agent asks something, names a step or hands in a
//! result, the call becomes a work item, and the item's state follows its runs. **This process does it,
//! after the fact.** The run side (an agent's report, an approval, a turn's end — written by three
//! different roles) only leaves a row naming the run in `work_item_follow_signal`, by trigger, in its own
//! transaction. This tick reads those rows as `momo_app` and works each run in one transaction. So a
//! failure here never fails a report or an answer, and no role but `momo_app` needs anything on
//! `work_item`.
//!
//! ## One run = one transaction ([`follow_run_in_tx`])
//!
//! ```text
//!  claim    the run's rows, FOR UPDATE SKIP LOCKED; remember their seqs
//!  lock     membership → member → message → key (advisory) → work_item → agent_run
//!  read     the facts, in new statements, after the lock that protects them
//!  write    item · attach (whole chain, one statement) · line · audit · frame
//!  forget   exactly the claimed seqs — a row committed while we worked stays for the next look
//! ```
//!
//! ## What makes an item, what joins one, what moves one
//!
//! * **Only a stamped root run** (`called_via = 'app'`) does any of the three.
//! * **Making** needs the claimed row *itself* to be a signal ([`rows_are_a_signal_in_tx`]), never
//!   "there is a signal somewhere in this run's past": rows of the time the switch was off are thrown
//!   away, and what they said must not come back through a later row.
//! * **Joining** needs no signal: a call in the thread of a living item is that item's.
//! * **Moving** is [`decide`], computed from the runs' present facts every time. Order and repetition do
//!   not matter.
//!
//! ## What keeps one bad row from stopping the rest
//!
//! Each run is worked in its own task and transaction. A failure adds an attempt and a longer wait to
//! that run's rows; after [`MAX_ATTEMPTS`] they stay as they are and `oort doctor` counts them. Lock
//! contention is not a failure at first: the rows wait, longer the older they are, and lose no attempt
//! until they are ten minutes old. The due list takes 25 runs
//! per workspace, workspaces interleaved.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use momo_agent::RunStatus;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::{self, Row as _};
use momo_db::{DbError, PgConnection, PgPool};
use serde_json::{json, Value};
use tokio::sync::watch;
use tokio::time::Instant;
use uuid::Uuid;

use crate::attachment_reclaim::TouchedWorkspaces;
use crate::routes::shared::futures_box::BoxFuture;
use crate::routes::work_item_events::{
    record_run_follow_in_tx, CODE_RUN_CANCELLED, CODE_RUN_DONE, CODE_RUN_IN_PROGRESS,
};
use crate::routes::work_item_handoffs::{
    is_eligible_work_item_assignee_in_tx, retryable_lock_sqlstate,
};
use crate::routes::work_items::{emit_work_item_changed_frame_in_tx, TITLE_PLACEHOLDER};
use crate::work_item_title::{
    names_in_message_in_tx, title_from, SOURCE_BLANK, SOURCE_MESSAGE, SOURCE_REMOVED,
    SOURCE_REQUEST,
};

/// How often the list is looked at (K7 「보통 2초」 **[추정]**). The look is the wake *and* the sweep: the
/// triggers do nothing but add a row (invariant 4), so there is no wake-up message to lose.
pub const TICK: Duration = Duration::from_secs(2);
/// One look may work this long.
const TICK_BUDGET: Duration = Duration::from_secs(20);
const DUE_LIMIT: i32 = 100;
/// Failures after which a run's rows are left alone (K7 **[추정]**). Written into migration 308 too.
pub const MAX_ATTEMPTS: i32 = 5;
/// K1 **[추정]**: items made this way in 24 hours, per channel and per person in a channel.
pub const DAILY_ITEMS_PER_CHANNEL: i64 = 100;
pub const DAILY_ITEMS_PER_PERSON: i64 = 30;
/// A `failed` run whose next attempt is still due writes no row when that attempt is given up, so its
/// item is looked at again after this long.
const RETRY_PENDING_LOOK_AGAIN: &str = "60 seconds";
/// A run whose locks somebody else holds waits a quarter of the time it has waited already, within these
/// bounds, so that a handful of long-blocked runs cannot use up every look ([`LOCK_TIMEOUT`] each). Past
/// the last one a conflict also counts as a failure: the rows then stop like any other's and `oort
/// doctor` counts them.
const LOCK_CONFLICT_WAIT_MIN: &str = "2 seconds";
const LOCK_CONFLICT_WAIT_MAX: &str = "60 seconds";
const LOCK_CONFLICT_IS_A_FAILURE_AFTER: &str = "10 minutes";
const LOCK_TIMEOUT: &str = "3s";
const STATEMENT_TIMEOUT: &str = "15s";
/// How often a candidate item may change between being picked and being locked.
const PICK_ATTEMPTS: usize = 4;

/// A `stage` row `e` that is the agent's own word: not the first `stage` after a `claimed` row, which is
/// the start report the server writes for every pickup (K1). A team-AI turn has no `claimed` row, and
/// its first stage counts.
const REAL_STAGE: &str = "(e.kind = 'stage' AND ( \
     NOT EXISTS (SELECT 1 FROM agent_run_event c \
                  WHERE c.workspace_id = e.workspace_id AND c.run_id = e.run_id \
                    AND c.kind = 'claimed' AND c.seq < e.seq) \
     OR EXISTS (SELECT 1 FROM agent_run_event p \
                 WHERE p.workspace_id = e.workspace_id AND p.run_id = e.run_id \
                   AND p.kind = 'stage' AND p.seq < e.seq \
                   AND p.seq > (SELECT max(c.seq) FROM agent_run_event c \
                                 WHERE c.workspace_id = e.workspace_id AND c.run_id = e.run_id \
                                   AND c.kind = 'claimed' AND c.seq < e.seq))))";
/// A plan of two steps or more (K1 **[추정]**).
const REAL_PLAN: &str = "(e.kind = 'plan' AND jsonb_array_length(e.plan) >= 2)";
/// A card `a` the agent asked for. The three origins are cards the server raises on its own.
const AGENT_ASKED: &str = "COALESCE(a.payload->>'origin', '') \
     NOT IN ('server_in_place', 'dm_agent_admission', 'agent_initiated')";

// ---------------------------------------------------------------------------
// the decision (K3), without I/O
// ---------------------------------------------------------------------------

/// One run attached to an item, as it is now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunFact {
    pub id: Uuid,
    pub parent: Option<Uuid>,
    pub agent: Uuid,
    pub status: RunStatus,
    /// A `failed` run with an attempt left is not over.
    pub retry_pending: bool,
    /// A person on the app called it (`called_via = 'app'`).
    pub from_app: bool,
    /// Root runs: who called.
    pub caller: Option<Uuid>,
    /// `error.code = human_cancelled`: who pressed stop, and whether they were an admin then.
    pub stopped_by: Option<Uuid>,
    pub stopped_by_admin: bool,
    pub created_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

impl RunFact {
    fn over(&self) -> bool {
        match self.status {
            RunStatus::Succeeded | RunStatus::TimedOut | RunStatus::Cancelled => true,
            RunStatus::Failed => !self.retry_pending,
            RunStatus::Queued
            | RunStatus::Running
            | RunStatus::AwaitingApproval
            | RunStatus::Paused => false,
        }
    }
}

/// What the runs say the item is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// Nothing to say: no counted run, or a run that is not counted still goes on.
    Hold,
    /// A counted run goes on — or it is over and something went wrong (「문제 있음」 stays open).
    InProgress,
    Done,
    Cancelled,
}

/// K3's table. `runs` are every run attached to the item; the counted ones are the stamped roots whose
/// caller is the item's **present** assignee, and what they started.
pub fn decide(assignee: Uuid, runs: &[RunFact]) -> Verdict {
    let mut counted: HashSet<Uuid> = runs
        .iter()
        .filter(|run| run.parent.is_none() && run.from_app && run.caller == Some(assignee))
        .map(|run| run.id)
        .collect();
    if counted.is_empty() {
        return Verdict::Hold;
    }
    // Root of every counted run, so a late failure is blamed on the right root.
    let mut root_of: HashMap<Uuid, Uuid> = counted.iter().map(|id| (*id, *id)).collect();
    loop {
        let before = counted.len();
        for run in runs {
            if let Some(root) = run.parent.and_then(|parent| root_of.get(&parent)).copied() {
                if counted.insert(run.id) {
                    root_of.insert(run.id, root);
                }
            }
        }
        if counted.len() == before {
            break;
        }
    }
    if runs
        .iter()
        .any(|run| counted.contains(&run.id) && !run.over())
    {
        return Verdict::InProgress;
    }
    if runs.iter().any(|run| !run.over()) {
        return Verdict::Hold;
    }
    let mut last_root: HashMap<Uuid, &RunFact> = HashMap::new();
    for run in runs
        .iter()
        .filter(|run| run.parent.is_none() && counted.contains(&run.id))
    {
        let slot = last_root.entry(run.agent).or_insert(run);
        if (run.created_at, run.id) > (slot.created_at, slot.id) {
            *slot = run;
        }
    }
    let stopped = |run: &RunFact| {
        run.status == RunStatus::Cancelled
            && (run.stopped_by == Some(assignee)
                || (run.stopped_by.is_some() && run.stopped_by_admin))
    };
    if last_root.values().all(|run| stopped(run)) {
        return Verdict::Cancelled;
    }
    let failed_after = |root: &RunFact| {
        runs.iter().any(|run| {
            run.id != root.id
                && root_of.get(&run.id) == Some(&root.id)
                && matches!(run.status, RunStatus::Failed | RunStatus::TimedOut)
                && run.finished_at > root.finished_at
        })
    };
    let fine =
        |run: &RunFact| (run.status == RunStatus::Succeeded || stopped(run)) && !failed_after(run);
    if last_root.values().all(|run| fine(run)) {
        Verdict::Done
    } else {
        Verdict::InProgress
    }
}

/// K1 「결과물」: `output.artifacts` names a pull request, a branch or a finished change. `no_change` and
/// tool counts alone are not a result.
fn hands_in_a_result(artifacts: Option<&Value>) -> bool {
    let Some(artifacts) = artifacts.and_then(Value::as_object) else {
        return false;
    };
    let text = |key: &str| {
        artifacts
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    matches!(
        text("resultKind"),
        Some("pr_opened" | "branch_only" | "vm_only")
    ) || text("prUrl").is_some()
        || text("branch").is_some()
}

// ---------------------------------------------------------------------------
// one run
// ---------------------------------------------------------------------------

/// What one transaction did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Followed {
    pub created: bool,
    pub attached: bool,
    pub moved: bool,
}

/// The claimed rows of one run.
#[derive(Debug, Default)]
struct Claimed {
    seqs: Vec<i64>,
    event_seqs: Vec<i64>,
    approvals: Vec<Uuid>,
    started: bool,
    ended: bool,
}

/// The run a row names, with the message that called it.
struct CalledRun {
    parent: Option<Uuid>,
    work_item: Option<Uuid>,
    from_app: bool,
    channel: Uuid,
    /// A public or private channel that is not archived.
    in_open_channel: bool,
    status: RunStatus,
    is_work: bool,
    work_title: Option<String>,
    artifacts: Option<Value>,
    on_behalf_of: Option<Uuid>,
    requested_by: Option<Uuid>,
    message: Option<CallMessage>,
}

struct CallMessage {
    id: Uuid,
    author: Uuid,
    thread_root: Uuid,
    seq: i64,
}

impl CalledRun {
    /// 부른 사람: the author of the message that called, or who sent 「맡기기」.
    fn caller(&self) -> Option<Uuid> {
        match &self.message {
            Some(message) => Some(message.author),
            None if self.is_work => self.requested_by,
            None => None,
        }
    }

    /// K1 conditions 1 · 2 and the 「아니요」 rows of its table. A plain reply that woke the agent has no
    /// `on_behalf_of_member_id`: it may join an item, never make one.
    fn may_make_an_item(&self) -> bool {
        self.in_open_channel
            && match &self.message {
                Some(message) => self.on_behalf_of == Some(message.author),
                None => self.is_work && self.requested_by.is_some(),
            }
    }
}

fn status_of(row: &sqlx::postgres::PgRow) -> Result<RunStatus, sqlx::Error> {
    let label: String = row.try_get("status")?;
    RunStatus::from_db_label(&label)
        .ok_or_else(|| sqlx::Error::Decode(format!("unknown run_status '{label}'").into()))
}

async fn claim_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Claimed, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT seq, reason, event_seq, approval_id FROM work_item_follow_signal \
          WHERE workspace_id = $1 AND run_id = $2 ORDER BY seq FOR UPDATE SKIP LOCKED",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut claimed = Claimed::default();
    for row in &rows {
        claimed.seqs.push(row.try_get("seq")?);
        claimed
            .event_seqs
            .extend(row.try_get::<Option<i64>, _>("event_seq")?);
        claimed
            .approvals
            .extend(row.try_get::<Option<Uuid>, _>("approval_id")?);
        match row.try_get::<&str, _>("reason")? {
            "run_started" => claimed.started = true,
            "run_ended" => claimed.ended = true,
            _ => {}
        }
    }
    Ok(claimed)
}

async fn load_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Option<CalledRun>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT r.parent_run_id, r.work_item_id, r.called_via, r.channel_id, r.status::text AS status, \
                (r.input->>'type') IS NOT DISTINCT FROM 'work' AS is_work, r.input->>'title' AS work_title, \
                r.output->'artifacts' AS artifacts, r.on_behalf_of_member_id, r.requested_by_member_id, \
                (c.kind IN ('public', 'private') AND c.archived_at IS NULL) AS in_open_channel, \
                m.id AS message_id, m.author_member_id, COALESCE(m.root_id, m.id) AS thread_root, m.seq \
           FROM agent_run r \
           JOIN channel c ON c.workspace_id = r.workspace_id AND c.id = r.channel_id \
           LEFT JOIN message m ON m.workspace_id = r.workspace_id AND m.id = r.trigger_message_id \
          WHERE r.workspace_id = $1 AND r.id = $2",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let message = match row.try_get::<Option<Uuid>, _>("message_id")? {
        Some(id) => Some(CallMessage {
            id,
            author: row.try_get("author_member_id")?,
            thread_root: row.try_get("thread_root")?,
            seq: row.try_get("seq")?,
        }),
        None => None,
    };
    Ok(Some(CalledRun {
        parent: row.try_get("parent_run_id")?,
        work_item: row.try_get("work_item_id")?,
        from_app: row.try_get::<Option<&str>, _>("called_via")? == Some("app"),
        channel: row.try_get("channel_id")?,
        in_open_channel: row.try_get("in_open_channel")?,
        status: status_of(&row)?,
        is_work: row.try_get("is_work")?,
        work_title: row.try_get("work_title")?,
        artifacts: row.try_get("artifacts")?,
        on_behalf_of: row.try_get("on_behalf_of_member_id")?,
        requested_by: row.try_get("requested_by_member_id")?,
        message,
    }))
}

/// Is one of the claimed rows itself a signal (K1)? The rows, not the run's past — see the module docs.
async fn rows_are_a_signal_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    run: &CalledRun,
    claimed: &Claimed,
) -> Result<bool, sqlx::Error> {
    // 「맡기기」 has a title a person typed: starting is enough.
    if run.is_work && claimed.started {
        return Ok(true);
    }
    if claimed.ended && run.status.is_terminal() && hands_in_a_result(run.artifacts.as_ref()) {
        return Ok(true);
    }
    if claimed.event_seqs.is_empty() && claimed.approvals.is_empty() {
        return Ok(false);
    }
    sqlx::query_scalar(&format!(
        "SELECT EXISTS (SELECT 1 FROM agent_run_event e \
                         WHERE e.workspace_id = $1 AND e.run_id = $2 AND e.seq = ANY($3) \
                           AND ({REAL_STAGE} OR {REAL_PLAN})) \
             OR EXISTS (SELECT 1 FROM approval a \
                         WHERE a.workspace_id = $1 AND a.run_id = $2 AND a.id = ANY($4) \
                           AND {AGENT_ASKED})"
    ))
    .bind(workspace_id)
    .bind(run_id)
    .bind(&claimed.event_seqs)
    .bind(&claimed.approvals)
    .fetch_one(&mut *conn)
    .await
}

/// Of `runs`, those that gave a signal at any time (K1, by the facts as they are now). Only for opening
/// again an item the server closed.
async fn runs_with_a_signal_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    runs: &[Uuid],
) -> Result<HashSet<Uuid>, sqlx::Error> {
    let rows = sqlx::query(&format!(
        "SELECT r.id, r.status::text AS status, r.output->'artifacts' AS artifacts, \
                ((r.input->>'type') IS NOT DISTINCT FROM 'work' AND r.started_at IS NOT NULL) \
             OR EXISTS (SELECT 1 FROM agent_run_event e \
                         WHERE e.workspace_id = r.workspace_id AND e.run_id = r.id \
                           AND ({REAL_STAGE} OR {REAL_PLAN})) \
             OR EXISTS (SELECT 1 FROM approval a \
                         WHERE a.workspace_id = r.workspace_id AND a.run_id = r.id AND {AGENT_ASKED}) \
                AS signalled \
           FROM agent_run r WHERE r.workspace_id = $1 AND r.id = ANY($2)"
    ))
    .bind(workspace_id)
    .bind(runs)
    .fetch_all(&mut *conn)
    .await?;
    let mut found = HashSet::new();
    for row in &rows {
        let artifacts: Option<Value> = row.try_get("artifacts")?;
        if row.try_get::<bool, _>("signalled")?
            || (status_of(row)?.is_terminal() && hands_in_a_result(artifacts.as_ref()))
        {
            found.insert(row.try_get("id")?);
        }
    }
    Ok(found)
}

/// K1 「붙일 업무를 찾는 차례」 1 and 2, for a call by `caller` in the thread `root`. An item counts while it
/// is open or was closed by the server; one a person closed is finished work.
async fn item_to_join_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel: Uuid,
    root: Uuid,
    caller: Uuid,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT w.id FROM work_item w \
          WHERE w.workspace_id = $1 AND w.home_channel_id = $2 AND ( \
                (w.created_via = 'run' AND w.source_root_message_id = $3 \
                 AND (w.state = 'open' OR w.closed_via = 'run') \
                 AND (w.assignee_member_id = $4 OR w.created_by_member_id = $4)) \
             OR (w.state = 'open' AND w.created_via IS DISTINCT FROM 'run' \
                 AND EXISTS (SELECT 1 FROM agent_run r \
                               JOIN message t ON t.workspace_id = r.workspace_id AND t.id = r.trigger_message_id \
                              WHERE r.workspace_id = w.workspace_id AND r.work_item_id = w.id \
                                AND r.parent_run_id IS NULL AND r.called_via = 'app' \
                                AND t.author_member_id = $4 AND COALESCE(t.root_id, t.id) = $3))) \
          ORDER BY (w.created_via IS NOT DISTINCT FROM 'run' AND w.assignee_member_id = $4) DESC, \
                   w.number DESC \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(channel)
    .bind(root)
    .bind(caller)
    .fetch_optional(&mut *conn)
    .await
}

/// Lock `roots` and everything they started, `FOR UPDATE`: that is the lock a new child's foreign key
/// (`KEY SHARE` on its parent) waits for, so no child can be born with an empty item while its parent
/// gets one. Repeated until a look finds nothing new. Returns the whole chain, or `None` when
/// `roots[0]` already belongs to an item (somebody else won).
async fn lock_chains_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    roots: &[Uuid],
) -> Result<Option<Vec<Uuid>>, sqlx::Error> {
    let mut locked: HashSet<Uuid> = HashSet::new();
    let mut taken: HashSet<Uuid> = HashSet::new();
    loop {
        let free: Vec<Uuid> = roots
            .iter()
            .copied()
            .filter(|root| !taken.contains(root))
            .collect();
        let chain: Vec<Uuid> = sqlx::query_scalar(
            "WITH RECURSIVE chain (id) AS ( \
               SELECT r.id FROM agent_run r WHERE r.workspace_id = $1 AND r.id = ANY($2) \
               UNION \
               SELECT c.id FROM agent_run c JOIN chain p ON c.parent_run_id = p.id \
                WHERE c.workspace_id = $1) \
             SELECT id FROM chain ORDER BY id",
        )
        .bind(workspace_id)
        .bind(&free)
        .fetch_all(&mut *conn)
        .await?;
        let new: Vec<Uuid> = chain
            .iter()
            .copied()
            .filter(|id| !locked.contains(id))
            .collect();
        if new.is_empty() {
            return Ok(Some(chain));
        }
        let rows: Vec<(Uuid, bool)> = sqlx::query_as(
            "SELECT id, work_item_id IS NOT NULL FROM agent_run \
              WHERE workspace_id = $1 AND id = ANY($2) ORDER BY id FOR UPDATE",
        )
        .bind(workspace_id)
        .bind(&new)
        .fetch_all(&mut *conn)
        .await?;
        for (id, has_item) in rows {
            locked.insert(id);
            if has_item && roots.contains(&id) {
                taken.insert(id);
            }
        }
        if roots.first().is_some_and(|root| taken.contains(root)) {
            return Ok(None);
        }
    }
}

/// Attach the locked `chain` in one statement (H10): the database refuses a chain moved in parts.
async fn attach_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: Uuid,
    chain: &[Uuid],
) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE agent_run SET work_item_id = $2 WHERE workspace_id = $1 AND id = ANY($3)")
        .bind(workspace_id)
        .bind(item)
        .bind(chain)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// The other runs this item is about, when it is made: every agent the same message called, and any
/// earlier call by the same person in the thread that is still going. Without them an item could close
/// while a second agent the same sentence called is still at work.
async fn siblings_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    message: &CallMessage,
) -> Result<Vec<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT r.id FROM agent_run r \
           JOIN message t ON t.workspace_id = r.workspace_id AND t.id = r.trigger_message_id \
          WHERE r.workspace_id = $1 AND r.id <> $2 AND r.parent_run_id IS NULL \
            AND r.called_via = 'app' AND r.work_item_id IS NULL \
            AND t.author_member_id = $3 AND (t.id = $4 OR t.root_id = $4) \
            AND (t.id = $5 OR r.status IN ('queued', 'running', 'awaiting_approval', 'paused')) \
          ORDER BY r.id",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(message.author)
    .bind(message.thread_root)
    .bind(message.id)
    .fetch_all(&mut *conn)
    .await
}

async fn under_the_daily_cap_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel: Uuid,
    caller: Uuid,
) -> Result<bool, sqlx::Error> {
    let (channel_count, person_count): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE created_by_member_id = $3) FROM work_item \
          WHERE workspace_id = $1 AND home_channel_id = $2 AND created_via = 'run' \
            AND created_at > now() - interval '24 hours'",
    )
    .bind(workspace_id)
    .bind(channel)
    .bind(caller)
    .fetch_one(&mut *conn)
    .await?;
    Ok(channel_count < DAILY_ITEMS_PER_CHANNEL && person_count < DAILY_ITEMS_PER_PERSON)
}

/// The title's text, where it came from, and the message it is tied to.
struct Title {
    text: String,
    source: &'static str,
    message: Option<Uuid>,
    seq: Option<i64>,
}

async fn title_for_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run: &CalledRun,
) -> Result<Title, sqlx::Error> {
    let Some(message) = &run.message else {
        let title = run
            .work_title
            .as_deref()
            .and_then(|raw| title_from(raw, &[]));
        return Ok(Title {
            source: if title.is_some() {
                SOURCE_REQUEST
            } else {
                SOURCE_BLANK
            },
            text: title.unwrap_or_else(|| TITLE_PLACEHOLDER.to_string()),
            message: None,
            seq: None,
        });
    };
    // Read now, under the message lock: an edit or a deletion that came first is seen, one that comes
    // later waits for this item and then changes its title itself.
    let (body, deleted): (Option<String>, bool) = sqlx::query_as(
        "SELECT body, deleted_at IS NOT NULL FROM message WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(message.id)
    .fetch_one(&mut *conn)
    .await?;
    if deleted {
        return Ok(Title {
            text: TITLE_PLACEHOLDER.to_string(),
            source: SOURCE_REMOVED,
            message: None,
            seq: Some(message.seq),
        });
    }
    let names = names_in_message_in_tx(conn, workspace_id, message.id).await?;
    let title = body.as_deref().and_then(|body| title_from(body, &names));
    Ok(Title {
        source: if title.is_some() {
            SOURCE_MESSAGE
        } else {
            SOURCE_BLANK
        },
        text: title.unwrap_or_else(|| TITLE_PLACEHOLDER.to_string()),
        message: Some(message.id),
        seq: Some(message.seq),
    })
}

/// Work one run (see the module docs). `seen` receives the claimed seqs before anything can fail, so
/// the caller can put a failed attempt on exactly those rows.
async fn follow_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    seen: &Mutex<Vec<i64>>,
) -> Result<Followed, DbError> {
    let claimed = claim_in_tx(conn, workspace_id, run_id).await?;
    if claimed.seqs.is_empty() {
        return Ok(Followed::default());
    }
    *seen
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = claimed.seqs.clone();

    let mut done = Followed::default();
    let mut look_again = false;
    if let Some(run) = load_run_in_tx(conn, workspace_id, run_id).await? {
        let item = match run.work_item {
            Some(item) => Some(item),
            // A child carries its root's item; alone it neither makes nor joins one.
            None if run.parent.is_some() || !run.from_app => None,
            None => join_or_make_in_tx(conn, workspace_id, run_id, &claimed, &mut done).await?,
        };
        if let Some(item) = item {
            look_again = move_item_in_tx(conn, workspace_id, item, Some(run_id), &mut done).await?;
        }
    }

    // Only what was claimed. A row somebody committed while this ran names a fact this may not have
    // read; it is still there for the next look.
    let keep = look_again.then(|| claimed.seqs.last().copied()).flatten();
    sqlx::query(
        "DELETE FROM work_item_follow_signal \
          WHERE workspace_id = $1 AND seq = ANY($2) AND seq IS DISTINCT FROM $3",
    )
    .bind(workspace_id)
    .bind(&claimed.seqs)
    .bind(keep)
    .execute(&mut *conn)
    .await?;
    if let Some(seq) = keep {
        sqlx::query(
            // Worked, only to be looked at again: its age and its tries start over.
            "UPDATE work_item_follow_signal \
                SET next_attempt_at = now() + $3::interval, enqueued_at = now(), attempts = 0 \
              WHERE workspace_id = $1 AND seq = $2",
        )
        .bind(workspace_id)
        .bind(seq)
        .bind(RETRY_PENDING_LOOK_AGAIN)
        .execute(&mut *conn)
        .await?;
    }
    Ok(done)
}

/// A stamped root run with no item yet: the locks in K7's order, then join, make, or neither.
async fn join_or_make_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    claimed: &Claimed,
    done: &mut Followed,
) -> Result<Option<Uuid>, DbError> {
    let Some(run) = load_run_in_tx(conn, workspace_id, run_id).await? else {
        return Ok(None);
    };
    let Some(caller) = run.caller() else {
        return Ok(None);
    };
    // membership → workspace_membership → member (the order a removal writes them in): leaving the
    // channel, a change of workspace role and leaving the workspace either finished before this and are
    // seen below, or wait until this commits.
    sqlx::query(
        "SELECT id FROM membership \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 ORDER BY id FOR SHARE",
    )
    .bind(workspace_id)
    .bind(run.channel)
    .bind(caller)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "SELECT member_id FROM workspace_membership \
          WHERE workspace_id = $1 AND member_id = $2 FOR SHARE",
    )
    .bind(workspace_id)
    .bind(caller)
    .execute(&mut *conn)
    .await?;
    let eligible =
        is_eligible_work_item_assignee_in_tx(conn, workspace_id, run.channel, caller).await?;
    if let Some(message) = &run.message {
        sqlx::query("SELECT id FROM message WHERE workspace_id = $1 AND id = $2 FOR SHARE")
            .bind(workspace_id)
            .bind(message.id)
            .execute(&mut *conn)
            .await?;
    }
    // One maker at a time per key: (thread, caller), or the run itself for 「맡기기」.
    let key = match &run.message {
        Some(message) => format!(
            "work-follow:{workspace_id}:{}:{caller}",
            message.thread_root
        ),
        None => format!("work-follow:{workspace_id}:run:{run_id}"),
    };
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))")
        .bind(key)
        .execute(&mut *conn)
        .await?;
    // Everything read before the key may be old by now.
    let Some(run) = load_run_in_tx(conn, workspace_id, run_id).await? else {
        return Ok(None);
    };
    if let Some(item) = run.work_item {
        return Ok(Some(item));
    }

    if let Some(message) = &run.message {
        if let Some(item) =
            lock_item_to_join_in_tx(conn, workspace_id, run.channel, message.thread_root, caller)
                .await?
        {
            let Some(chain) = lock_chains_in_tx(conn, workspace_id, &[run_id]).await? else {
                return Ok(run_item_in_tx(conn, workspace_id, run_id).await?);
            };
            attach_in_tx(conn, workspace_id, item, &chain).await?;
            done.attached = true;
            return Ok(Some(item));
        }
    }

    // Every refusal comes before the INSERT: the numbering trigger counts even an attempt.
    if !eligible
        || !run.may_make_an_item()
        || !rows_are_a_signal_in_tx(conn, workspace_id, run_id, &run, claimed).await?
        || !under_the_daily_cap_in_tx(conn, workspace_id, run.channel, caller).await?
    {
        return Ok(None);
    }
    let mut roots = vec![run_id];
    if let Some(message) = &run.message {
        roots.extend(siblings_in_tx(conn, workspace_id, run_id, message).await?);
    }
    let Some(chain) = lock_chains_in_tx(conn, workspace_id, &roots).await? else {
        return Ok(run_item_in_tx(conn, workspace_id, run_id).await?);
    };
    let title = title_for_in_tx(conn, workspace_id, &run).await?;
    // 진행(`doer_member_id`)은 비운다: 채우면 그 에이전트가 링크를 붙일 자격을 얻는다 (K2 · R99).
    let (item, number): (Uuid, i64) = sqlx::query_as(
        "INSERT INTO work_item (workspace_id, number, home_channel_id, title, assignee_member_id, \
                                requested_by_member_id, on_behalf_of_member_id, created_by_member_id, \
                                created_via, open_status, source_root_message_id, title_message_id, \
                                title_message_seq, title_source) \
         VALUES ($1, 0, $2, $3, $4, $4, $4, $4, 'run', 'in_progress', $5, $6, $7, $8) \
         RETURNING id, number",
    )
    .bind(workspace_id)
    .bind(run.channel)
    .bind(&title.text)
    .bind(caller)
    .bind(run.message.as_ref().map(|message| message.thread_root))
    .bind(title.message)
    .bind(title.seq)
    .bind(title.source)
    .fetch_one(&mut *conn)
    .await?;
    attach_in_tx(conn, workspace_id, item, &chain).await?;
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "work_item.created")
            .about(caller)
            .target("work_item", item)
            .run(run_id)
            .with_schema(
                "momo.work_item.created.v1",
                json!({
                    "number": number,
                    "home_channel_id": run.channel.to_string(),
                    "created_via": "run",
                }),
            ),
    )
    .await?;
    record_run_follow_in_tx(
        conn,
        workspace_id,
        item,
        number,
        run.channel,
        CODE_RUN_IN_PROGRESS,
        Some(run_id),
    )
    .await?;
    done.created = true;
    done.attached = true;
    Ok(Some(item))
}

async fn run_item_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Option<Uuid>, sqlx::Error> {
    let item: Option<Option<Uuid>> = sqlx::query_scalar(
        "SELECT work_item_id FROM agent_run WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(item.flatten())
}

/// Pick the item, lock it, and pick again: a hand-over or a close that finished while this waited may
/// have made another one the right answer (or none).
async fn lock_item_to_join_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel: Uuid,
    root: Uuid,
    caller: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let mut locked: Option<Uuid> = None;
    for _ in 0..PICK_ATTEMPTS {
        let picked = item_to_join_in_tx(conn, workspace_id, channel, root, caller).await?;
        if picked.is_none() || picked == locked {
            return Ok(picked);
        }
        sqlx::query(
            "SELECT id FROM work_item WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE",
        )
        .bind(workspace_id)
        .bind(picked)
        .execute(&mut *conn)
        .await?;
        locked = picked;
    }
    Err(DbError::from(sqlx::Error::Protocol(
        "work item follow: the item to join kept changing".into(),
    )))
}

struct FollowedItem {
    number: i64,
    home_channel: Uuid,
    assignee: Uuid,
    state: String,
    closed_at: Option<DateTime<Utc>>,
    created_via: Option<String>,
    closed_via: Option<String>,
    set_by_a_person: bool,
}

impl FollowedItem {
    /// 「따라가는 업무」 as far as the row itself says (K3).
    fn follows(&self) -> bool {
        self.created_via.as_deref() == Some("run")
            && !self.set_by_a_person
            && (self.state == "open" || self.closed_via.as_deref() == Some("run"))
    }
}

/// Recompute `item` from its runs and move it if they say so. `cause` is the run whose row brought this
/// here, `None` for the recount after a start. Returns whether a `failed` run with an
/// attempt left was among them, in which case the caller looks again later.
async fn move_item_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item_id: Uuid,
    cause: Option<Uuid>,
    done: &mut Followed,
) -> Result<bool, DbError> {
    // The item first, the facts after: whoever comes second reads newer facts, so an old reading can
    // never be written over a new one.
    let row = sqlx::query(
        "SELECT number, home_channel_id, assignee_member_id, state, closed_at, created_via, \
                closed_via, status_set_at IS NOT NULL AS set_by_a_person \
           FROM work_item WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(item_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(false) };
    let item = FollowedItem {
        number: row.try_get("number")?,
        home_channel: row.try_get("home_channel_id")?,
        assignee: row.try_get("assignee_member_id")?,
        state: row.try_get("state")?,
        closed_at: row.try_get("closed_at")?,
        created_via: row.try_get("created_via")?,
        closed_via: row.try_get("closed_via")?,
        set_by_a_person: row.try_get("set_by_a_person")?,
    };
    let mut look_again = false;
    if item.follows() && assignee_still_holds_it_in_tx(conn, workspace_id, item_id, &item).await? {
        let runs = load_facts_in_tx(conn, workspace_id, item_id).await?;
        look_again = runs.iter().any(|run| run.retry_pending);
        let verdict = decide(item.assignee, &runs);
        done.moved = apply_in_tx(conn, workspace_id, item_id, &item, &runs, verdict, cause).await?;
    }
    if done.created || done.moved {
        emit_work_item_changed_frame_in_tx(
            conn,
            workspace_id,
            item.home_channel,
            item_id,
            item.number,
        )
        .await?;
    }
    Ok(look_again)
}

/// The assignee is an active non-guest person of the home channel now, and nobody waits to take the
/// item over from them.
async fn assignee_still_holds_it_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item_id: Uuid,
    item: &FollowedItem,
) -> Result<bool, DbError> {
    // A plain read, unlike the one before making an item: `member` comes before `work_item` in the lock
    // order and the item is already held. Somebody leaving at this very moment is a person whose item
    // was closed a moment before they left.
    Ok(sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM member m \
             JOIN channel c ON c.workspace_id = m.workspace_id AND c.id = $3 AND c.archived_at IS NULL \
             JOIN membership ms ON ms.workspace_id = m.workspace_id AND ms.member_id = m.id \
              AND ms.channel_id = $3 AND ms.left_at IS NULL \
             JOIN workspace_membership wm ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
              AND wm.role <> 'guest' \
            WHERE m.workspace_id = $1 AND m.id = $2 AND m.kind = 'human' \
              AND m.status = 'active' AND m.deleted_at IS NULL) \
         AND NOT EXISTS (SELECT 1 FROM work_item_handoff h \
                          WHERE h.workspace_id = $1 AND h.work_item_id = $4 AND h.status = 'pending')",
    )
    .bind(workspace_id)
    .bind(item.assignee)
    .bind(item.home_channel)
    .bind(item_id)
    .fetch_one(&mut *conn)
    .await?)
}

async fn load_facts_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item_id: Uuid,
) -> Result<Vec<RunFact>, DbError> {
    let rows = sqlx::query(
        "SELECT r.id, r.parent_run_id, r.agent_member_id, r.status::text AS status, \
                r.called_via IS NOT DISTINCT FROM 'app' AS from_app, r.created_at, r.finished_at, \
                CASE WHEN r.error->>'code' = 'human_cancelled' THEN r.error->>'cancelled_by' END AS stopped_by, \
                (r.error->>'cancelled_by_admin') IS NOT DISTINCT FROM 'true' AS stopped_by_admin, \
                COALESCE(m.author_member_id, r.requested_by_member_id) AS caller, \
                (r.status = 'failed' AND EXISTS ( \
                   SELECT 1 FROM team_ai_task t \
                    WHERE t.workspace_id = r.workspace_id AND t.run_id = r.id AND t.state = 'active')) \
                  AS task_active \
           FROM agent_run r \
           LEFT JOIN message m ON m.workspace_id = r.workspace_id AND m.id = r.trigger_message_id \
          WHERE r.workspace_id = $1 AND r.work_item_id = $2 \
          ORDER BY r.created_at, r.id",
    )
    .bind(workspace_id)
    .bind(item_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut runs = Vec::with_capacity(rows.len());
    for row in &rows {
        runs.push(RunFact {
            id: row.try_get("id")?,
            parent: row.try_get("parent_run_id")?,
            agent: row.try_get("agent_member_id")?,
            status: status_of(row)?,
            retry_pending: row.try_get("task_active")?,
            from_app: row.try_get("from_app")?,
            caller: row.try_get("caller")?,
            stopped_by: row
                .try_get::<Option<String>, _>("stopped_by")?
                .and_then(|raw| Uuid::parse_str(&raw).ok()),
            stopped_by_admin: row.try_get("stopped_by_admin")?,
            created_at: row.try_get("created_at")?,
            finished_at: row.try_get("finished_at")?,
        });
    }
    let failed: Vec<(Uuid, Uuid)> = runs
        .iter()
        .filter(|run| run.status == RunStatus::Failed)
        .map(|run| (run.id, run.agent))
        .collect();
    let unfinished =
        momo_outbox::stalled::runs_with_unfinished_job_in_tx(conn, workspace_id, &failed).await?;
    for run in &mut runs {
        run.retry_pending |= unfinished.contains(&run.id);
    }
    Ok(runs)
}

/// Write what the verdict says, if it differs from what the item is. `true` when the item moved.
async fn apply_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item_id: Uuid,
    item: &FollowedItem,
    runs: &[RunFact],
    verdict: Verdict,
    cause: Option<Uuid>,
) -> Result<bool, DbError> {
    let (state, code) = match verdict {
        Verdict::Hold => return Ok(false),
        Verdict::InProgress => ("open", CODE_RUN_IN_PROGRESS),
        Verdict::Done => ("done", CODE_RUN_DONE),
        Verdict::Cancelled => ("cancelled", CODE_RUN_CANCELLED),
    };
    if state == item.state {
        return Ok(false);
    }
    // An item the server closed is taken up again by one thing only: a counted run from after the
    // close that gave a signal. A short answer leaves it closed, however it ended. "After" is by the
    // run's end as well as its start, so a call that was committed while the item was being closed is
    // not lost; a run the close already counted ended before it.
    if let Some(closed_at) = item.closed_at {
        let after: Vec<Uuid> = runs
            .iter()
            .filter(|run| {
                run.parent.is_none()
                    && run.from_app
                    && run.caller == Some(item.assignee)
                    && (run.created_at > closed_at
                        || run.finished_at.is_none_or(|ended| ended > closed_at))
            })
            .map(|run| run.id)
            .collect();
        if after.is_empty()
            || runs_with_a_signal_in_tx(conn, workspace_id, &after)
                .await?
                .is_empty()
        {
            return Ok(false);
        }
    }
    // `clock_timestamp()`: the close is later than every end this transaction read.
    sqlx::query(
        "UPDATE work_item SET state = $3, \
                open_status = CASE WHEN $3 = 'open' THEN 'in_progress' END, \
                closed_at = CASE WHEN $3 = 'open' THEN NULL ELSE clock_timestamp() END, \
                closed_via = CASE WHEN $3 = 'open' THEN NULL ELSE 'run' END, \
                closed_by_member_id = NULL, updated_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(item_id)
    .bind(state)
    .execute(&mut *conn)
    .await?;
    let mut audit = AuditEntry::new(workspace_id, "work_item.followed")
        .target("work_item", item_id)
        .with_schema(
            "momo.work_item.followed.v1",
            json!({ "number": item.number, "state": state }),
        );
    audit.run_id = cause;
    write_audit(conn, &audit).await?;
    record_run_follow_in_tx(
        conn,
        workspace_id,
        item_id,
        item.number,
        item.home_channel,
        code,
        cause,
    )
    .await?;
    Ok(true)
}

// ---------------------------------------------------------------------------
// the tick
// ---------------------------------------------------------------------------

/// What one look did — ids and counts only.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct FollowReport {
    pub runs: usize,
    pub created: usize,
    pub attached: usize,
    pub moved: usize,
    /// Left for a moment: somebody else held a lock.
    pub deferred: usize,
    pub failed: usize,
    pub discarded: u64,
}

impl FollowReport {
    fn is_quiet(&self) -> bool {
        self.created + self.attached + self.moved + self.deferred + self.failed == 0
    }
}

async fn follow_tx<T, F>(pool: &PgPool, workspace_id: Uuid, body: F) -> Result<T, DbError>
where
    T: Send,
    F: for<'c> FnOnce(&'c mut PgConnection) -> BoxFuture<'c, Result<T, DbError>> + Send,
{
    momo_db::with_tenant_tx_prelude(
        pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |conn| {
            Box::pin(async move {
                sqlx::query(
                    "SELECT set_config('lock_timeout', $1, true), \
                            set_config('statement_timeout', $2, true)",
                )
                .bind(LOCK_TIMEOUT)
                .bind(STATEMENT_TIMEOUT)
                .execute(&mut *conn)
                .await?;
                Ok(())
            })
        },
        body,
    )
    .await
}

async fn due_in(pool: &PgPool) -> Result<Vec<(Uuid, Uuid)>, DbError> {
    let mut conn = pool.acquire().await.map_err(DbError::from)?;
    Ok(sqlx::query_as(
        "SELECT workspace_id, run_id FROM momo_work_follow_private.due_work_item_runs($1)",
    )
    .bind(DUE_LIMIT)
    .fetch_all(&mut *conn)
    .await?)
}

/// Put a failed attempt (or, for a lock conflict, only a short wait) on the rows that were claimed.
async fn put_back(
    pool: &PgPool,
    workspace_id: Uuid,
    seqs: Vec<i64>,
    lock_conflict: bool,
) -> Result<(), DbError> {
    follow_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let sql = if lock_conflict {
                "UPDATE work_item_follow_signal \
                    SET attempts = attempts + (enqueued_at < now() - $5::interval)::int, \
                        next_attempt_at = now() \
                          + least(greatest((now() - enqueued_at) / 4, $3::interval), $4::interval) \
                  WHERE workspace_id = $1 AND seq = ANY($2)"
            } else {
                // 5 s · 15 s · 45 s · 2 min 15 s, then left alone.
                "UPDATE work_item_follow_signal \
                    SET attempts = attempts + 1, \
                        next_attempt_at = now() + interval '5 seconds' * power(3, least(attempts, 5)) \
                  WHERE workspace_id = $1 AND seq = ANY($2) AND $3 || $4 || $5 <> ''"
            };
            sqlx::query(sql)
                .bind(workspace_id)
                .bind(&seqs)
                .bind(LOCK_CONFLICT_WAIT_MIN)
                .bind(LOCK_CONFLICT_WAIT_MAX)
                .bind(LOCK_CONFLICT_IS_A_FAILURE_AFTER)
                .execute(&mut *conn)
                .await?;
            Ok(())
        })
    })
    .await
}

fn sqlstate(error: &DbError) -> String {
    match error {
        DbError::Sqlx(sqlx::Error::Database(db)) => {
            db.code().map(|code| code.to_string()).unwrap_or_default()
        }
        _ => String::new(),
    }
}

enum Worked {
    Done(Followed),
    /// Somebody else held a lock; the rows wait a moment.
    Busy,
    Failed,
}

/// One run in its own task, so a panic is that run's alone.
async fn follow_isolated(pool: &PgPool, workspace_id: Uuid, run_id: Uuid) -> Worked {
    let seen: Arc<Mutex<Vec<i64>>> = Arc::default();
    let (task_pool, task_seen) = (pool.clone(), Arc::clone(&seen));
    let task = tokio::spawn(async move {
        follow_tx(&task_pool, workspace_id, move |conn| {
            Box::pin(async move { follow_run_in_tx(conn, workspace_id, run_id, &task_seen).await })
        })
        .await
    });
    let (lock_conflict, state) = match task.await {
        Ok(Ok(followed)) => return Worked::Done(followed),
        Ok(Err(error)) => (retryable_lock_sqlstate(&error).is_some(), sqlstate(&error)),
        Err(_) => (false, "panic".to_string()),
    };
    if lock_conflict {
        tracing::debug!(run = %run_id, sqlstate = %state, "work item follow: busy, looking again shortly");
    } else {
        tracing::warn!(run = %run_id, sqlstate = %state, "work item follow failed");
    }
    let seqs = std::mem::take(
        &mut *seen
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner),
    );
    if !seqs.is_empty() {
        if let Err(error) = put_back(pool, workspace_id, seqs, lock_conflict).await {
            tracing::warn!(run = %run_id, sqlstate = %sqlstate(&error), "work item follow: could not record the attempt");
        }
    }
    if lock_conflict {
        Worked::Busy
    } else {
        Worked::Failed
    }
}

/// One look with the switch **on**: work every due run once, for at most [`TICK_BUDGET`].
pub async fn follow_once(pool: &PgPool) -> Result<FollowReport, DbError> {
    let (_keep, stop) = watch::channel(false);
    follow_until(pool, Instant::now() + TICK_BUDGET, &stop).await
}

async fn follow_until(
    pool: &PgPool,
    until: Instant,
    stop: &watch::Receiver<bool>,
) -> Result<FollowReport, DbError> {
    let mut report = FollowReport::default();
    let mut tried: HashSet<(Uuid, Uuid)> = HashSet::new();
    loop {
        let fresh: Vec<(Uuid, Uuid)> = due_in(pool)
            .await?
            .into_iter()
            .filter(|target| tried.insert(*target))
            .collect();
        if fresh.is_empty() {
            return Ok(report);
        }
        for (workspace_id, run_id) in fresh {
            if Instant::now() >= until || *stop.borrow() {
                return Ok(report);
            }
            report.runs += 1;
            match follow_isolated(pool, workspace_id, run_id).await {
                Worked::Done(followed) => {
                    report.created += usize::from(followed.created);
                    report.attached += usize::from(followed.attached);
                    report.moved += usize::from(followed.moved);
                }
                Worked::Busy => report.deferred += 1,
                Worked::Failed => report.failed += 1,
            }
        }
    }
}

/// One look with the switch **off**: throw the rows away unjudged, so that turning the switch on later
/// does not pour out what happened meanwhile (K7 「소급하지 않는다」).
pub async fn discard_once(pool: &PgPool) -> Result<FollowReport, DbError> {
    let started = Instant::now();
    let mut report = FollowReport::default();
    loop {
        let workspaces: HashSet<Uuid> = due_in(pool).await?.into_iter().map(|(ws, _)| ws).collect();
        let mut discarded = 0;
        for workspace_id in workspaces {
            discarded += follow_tx(pool, workspace_id, move |conn| {
                Box::pin(async move {
                    Ok(
                        sqlx::query("DELETE FROM work_item_follow_signal WHERE workspace_id = $1")
                            .bind(workspace_id)
                            .execute(&mut *conn)
                            .await?
                            .rows_affected(),
                    )
                })
            })
            .await?;
        }
        report.discarded += discarded;
        if discarded == 0 || started.elapsed() >= TICK_BUDGET {
            return Ok(report);
        }
    }
}

/// What a recount did, and the items it did not get to: busy, failed, or out of time.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Recounted {
    pub moved: usize,
    pub left: Vec<Uuid>,
}

/// Recompute every open item of `workspace_id` the server still follows; nothing is made and nothing is
/// attached. Run once per workspace after a start with the switch on: a run that ended while it was off
/// left no row, and its item would stay 「진행 중」.
pub async fn recount_workspace(pool: &PgPool, workspace_id: Uuid) -> Result<Recounted, DbError> {
    let (_keep, stop) = watch::channel(false);
    let items = followed_items(pool, workspace_id).await?;
    Ok(recount_items(
        pool,
        workspace_id,
        items,
        Instant::now() + TICK_BUDGET,
        &stop,
    )
    .await)
}

async fn followed_items(pool: &PgPool, workspace_id: Uuid) -> Result<Vec<Uuid>, DbError> {
    follow_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            Ok(sqlx::query_scalar(
                "SELECT id FROM work_item \
                  WHERE workspace_id = $1 AND created_via = 'run' AND state = 'open' \
                    AND status_set_at IS NULL ORDER BY number",
            )
            .bind(workspace_id)
            .fetch_all(&mut *conn)
            .await?)
        })
    })
    .await
}

async fn recount_items(
    pool: &PgPool,
    workspace_id: Uuid,
    items: Vec<Uuid>,
    until: Instant,
    stop: &watch::Receiver<bool>,
) -> Recounted {
    let mut done = Recounted::default();
    for item in items {
        if Instant::now() >= until || *stop.borrow() {
            done.left.push(item);
            continue;
        }
        let outcome = follow_tx(pool, workspace_id, move |conn| {
            Box::pin(async move {
                let mut done = Followed::default();
                move_item_in_tx(conn, workspace_id, item, None, &mut done).await?;
                Ok(done.moved)
            })
        })
        .await;
        match outcome {
            Ok(did) => done.moved += usize::from(did),
            Err(error) => {
                tracing::warn!(work_item = %item, sqlstate = %sqlstate(&error), "work item recount failed; trying it again");
                done.left.push(item);
            }
        }
    }
    done
}

/// Which workspaces the recount after a start is through with, and what is left of the others.
#[derive(Default)]
struct RecountList {
    done: HashSet<Uuid>,
    left: HashMap<Uuid, RecountLeft>,
}

struct RecountLeft {
    /// `None` when the workspace's items could not even be listed.
    items: Option<Vec<Uuid>>,
    tries: u32,
    after: Instant,
}

/// Recount the workspaces this process has served since it started. It cannot list tenants (it is
/// RLS-bound), and nobody has looked at the others through it — the bound of the status-eye and
/// attachment sweeps ([`TouchedWorkspaces`]). A workspace is done only when none of its items is left;
/// what is left comes back alone, after a wait that doubles up to about four minutes.
async fn recount_touched(
    pool: &PgPool,
    touched: &TouchedWorkspaces,
    list: &mut RecountList,
    until: Instant,
    stop: &watch::Receiver<bool>,
) {
    if touched.len() == list.done.len() {
        return;
    }
    for workspace_id in touched.next_batch(None, usize::MAX) {
        let now = Instant::now();
        if now >= until || *stop.borrow() {
            return;
        }
        if list.done.contains(&workspace_id)
            || list
                .left
                .get(&workspace_id)
                .is_some_and(|left| left.after > now)
        {
            continue;
        }
        let (items, tries) = match list.left.remove(&workspace_id) {
            Some(left) => (left.items, left.tries),
            None => (None, 0),
        };
        let items = match items {
            Some(items) => Ok(items),
            None => followed_items(pool, workspace_id).await,
        };
        let left = match items {
            Ok(items) => {
                let counted = recount_items(pool, workspace_id, items, until, stop).await;
                if counted.moved > 0 {
                    tracing::info!(moved = counted.moved, "work items recounted after start");
                }
                if counted.left.is_empty() {
                    list.done.insert(workspace_id);
                    continue;
                }
                Some(counted.left)
            }
            Err(error) => {
                tracing::warn!(sqlstate = %sqlstate(&error), "work item recount could not read a workspace");
                None
            }
        };
        list.left.insert(
            workspace_id,
            RecountLeft {
                items: left,
                tries: tries + 1,
                after: Instant::now() + TICK * 2_u32.pow(tries.min(7)),
            },
        );
    }
}

/// Start the tick. `enabled` is the operator's switch; with it off the tick still runs, only to empty
/// the list. Refuses (returns `None`) a pool whose role skips row-level security: every write here must
/// be held by the tenant policies like a request's.
pub async fn start(
    pool: PgPool,
    enabled: bool,
    touched: Arc<TouchedWorkspaces>,
    stop: watch::Receiver<bool>,
) -> Option<tokio::task::JoinHandle<()>> {
    if let Err(error) = momo_messaging::avatar_reclaim::ensure_write_pool_rls_bound(&pool).await {
        let error: DbError = error;
        tracing::error!(
            error = %error,
            "work item follow is NOT running: its database role could not be confirmed as \
             row-level-security bound"
        );
        return None;
    }
    Some(tokio::spawn(run_loop(pool, enabled, touched, stop)))
}

async fn run_loop(
    pool: PgPool,
    enabled: bool,
    touched: Arc<TouchedWorkspaces>,
    mut stop: watch::Receiver<bool>,
) {
    tracing::info!(enabled, "work item follow started");
    let mut recounted = RecountList::default();
    loop {
        let look = if enabled {
            // Half of the look at most, so that new signals are worked while a recount goes on.
            let started = Instant::now();
            recount_touched(
                &pool,
                &touched,
                &mut recounted,
                started + TICK_BUDGET / 2,
                &stop,
            )
            .await;
            follow_until(&pool, started + TICK_BUDGET, &stop).await
        } else {
            discard_once(&pool).await
        };
        match look {
            Ok(report) if !report.is_quiet() => tracing::info!(
                runs = report.runs,
                created = report.created,
                attached = report.attached,
                moved = report.moved,
                deferred = report.deferred,
                failed = report.failed,
                "work item follow"
            ),
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(sqlstate = %sqlstate(&error), "work item follow could not look")
            }
        }
        tokio::select! {
            changed = stop.changed() => {
                if changed.is_err() {
                    break;
                }
            }
            _ = tokio::time::sleep(TICK) => {}
        }
        if *stop.borrow() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: Uuid = Uuid::from_u128(1);
    const OTHER: Uuid = Uuid::from_u128(2);
    const AGENT: Uuid = Uuid::from_u128(10);
    const AGENT_2: Uuid = Uuid::from_u128(11);

    fn at(second: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(1_700_000_000 + second, 0).unwrap()
    }

    fn root(id: u128, agent: Uuid, status: RunStatus, from: i64, to: i64) -> RunFact {
        RunFact {
            id: Uuid::from_u128(id),
            parent: None,
            agent,
            status,
            retry_pending: false,
            from_app: true,
            caller: Some(ME),
            stopped_by: None,
            stopped_by_admin: false,
            created_at: at(from),
            finished_at: status.is_terminal().then(|| at(to)),
        }
    }

    fn child(id: u128, parent: u128, status: RunStatus, from: i64, to: i64) -> RunFact {
        RunFact {
            parent: Some(Uuid::from_u128(parent)),
            caller: None,
            from_app: false,
            ..root(id, AGENT_2, status, from, to)
        }
    }

    fn stopped(mut run: RunFact, by: Uuid, admin: bool) -> RunFact {
        run.status = RunStatus::Cancelled;
        run.stopped_by = Some(by);
        run.stopped_by_admin = admin;
        run
    }

    fn verdict(runs: &[RunFact]) -> Verdict {
        let forward = decide(ME, runs);
        let mut reversed = runs.to_vec();
        reversed.reverse();
        assert_eq!(decide(ME, &reversed), forward, "order must not matter");
        forward
    }

    /// K3 「표보다 먼저 보는 둘」 and the four rows of the table.
    #[test]
    fn the_table_reads_the_runs_as_they_are() {
        use RunStatus::*;
        assert_eq!(verdict(&[]), Verdict::Hold);
        for live in [Queued, Running, AwaitingApproval, Paused] {
            assert_eq!(
                verdict(&[root(100, AGENT, live, 0, 0)]),
                Verdict::InProgress
            );
        }
        assert_eq!(verdict(&[root(100, AGENT, Succeeded, 0, 5)]), Verdict::Done);
        for bad in [Failed, TimedOut, Cancelled] {
            assert_eq!(verdict(&[root(100, AGENT, bad, 0, 5)]), Verdict::InProgress);
        }
        // The last run of each agent decides, and every agent's must be fine.
        assert_eq!(
            verdict(&[
                root(100, AGENT, Failed, 0, 5),
                root(101, AGENT, Succeeded, 6, 9)
            ]),
            Verdict::Done
        );
        assert_eq!(
            verdict(&[
                root(100, AGENT, Succeeded, 0, 5),
                root(101, AGENT_2, Failed, 0, 5)
            ]),
            Verdict::InProgress
        );
    }

    #[test]
    fn only_the_assignee_or_an_admin_of_that_moment_cancels_by_stopping() {
        let run = || root(100, AGENT, RunStatus::Succeeded, 0, 5);
        assert_eq!(verdict(&[stopped(run(), ME, false)]), Verdict::Cancelled);
        assert_eq!(verdict(&[stopped(run(), OTHER, true)]), Verdict::Cancelled);
        assert_eq!(
            verdict(&[stopped(run(), OTHER, false)]),
            Verdict::InProgress
        );
        // One stopped, one finished: done.
        assert_eq!(
            verdict(&[
                stopped(run(), ME, false),
                root(101, AGENT_2, RunStatus::Succeeded, 0, 5)
            ]),
            Verdict::Done
        );
    }

    #[test]
    fn children_hold_the_item_and_a_late_failure_is_a_problem() {
        use RunStatus::*;
        let done = root(100, AGENT, Succeeded, 0, 5);
        assert_eq!(
            verdict(&[done.clone(), child(200, 100, Running, 1, 0)]),
            Verdict::InProgress
        );
        assert_eq!(
            verdict(&[done.clone(), child(200, 100, Failed, 1, 9)]),
            Verdict::InProgress,
            "a child that failed after its root ended"
        );
        assert_eq!(
            verdict(&[done.clone(), child(200, 100, Failed, 1, 3)]),
            Verdict::Done,
            "the root saw this failure and still succeeded"
        );
        assert_eq!(
            verdict(&[
                done,
                child(200, 100, Succeeded, 1, 3),
                child(201, 200, Failed, 2, 9)
            ]),
            Verdict::InProgress,
            "a grandchild counts too"
        );
    }

    #[test]
    fn a_failed_run_with_an_attempt_left_is_not_over() {
        let mut run = root(100, AGENT, RunStatus::Failed, 0, 5);
        run.retry_pending = true;
        let other = root(101, AGENT_2, RunStatus::Succeeded, 0, 5);
        assert_eq!(verdict(&[run, other]), Verdict::InProgress);
    }

    #[test]
    fn a_run_that_is_not_counted_only_ever_holds() {
        use RunStatus::*;
        let theirs = |status, to| RunFact {
            caller: Some(OTHER),
            ..root(300, AGENT_2, status, 0, to)
        };
        let unstamped = |status, to| RunFact {
            from_app: false,
            ..root(301, AGENT_2, status, 0, to)
        };
        let mine = root(100, AGENT, Succeeded, 0, 5);
        // Handed over mid-run: nothing is counted, and an empty set is not "all done".
        assert_eq!(verdict(&[theirs(Succeeded, 5)]), Verdict::Hold);
        assert_eq!(verdict(&[theirs(Cancelled, 5)]), Verdict::Hold);
        assert_eq!(verdict(&[unstamped(Succeeded, 5)]), Verdict::Hold);
        for other in [theirs(Running, 0), unstamped(Running, 0)] {
            assert_eq!(verdict(&[mine.clone(), other]), Verdict::Hold);
        }
        for other in [theirs(Failed, 9), unstamped(Failed, 9)] {
            assert_eq!(verdict(&[mine.clone(), other]), Verdict::Done);
        }
    }

    #[test]
    fn a_result_is_a_change_someone_can_open() {
        for yes in [
            json!({"resultKind": "pr_opened"}),
            json!({"resultKind": "branch_only"}),
            json!({"resultKind": "vm_only"}),
            json!({"prUrl": "https://github.com/a/b/pull/1"}),
            json!({"branch": "feat/x"}),
        ] {
            assert!(hands_in_a_result(Some(&yes)), "{yes}");
        }
        for no in [
            json!({"resultKind": "no_change"}),
            json!({"toolCounts": {"run": 3}}),
            json!({"branch": " ", "prUrl": null}),
            json!({}),
            json!("pr_opened"),
        ] {
            assert!(!hands_in_a_result(Some(&no)), "{no}");
        }
        assert!(!hands_in_a_result(None));
    }
}
