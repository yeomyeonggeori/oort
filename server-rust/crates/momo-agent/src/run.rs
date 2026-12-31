//! The `agent_run` state machine — creation, the trigger-bound idempotency key,
//! the gateway's row lock, and the two terminal transitions.
//!
//! **This module owns every `agent_run` write in the workspace**, the same way
//! `momo-outbox` owns `outbox` and `momo-auth` owns `token`. Two B7.2 companions
//! *read* the table beside it and are named here so the ownership claim stays
//! literally true: [`crate::a2a::load_a2a_gate_snapshot_in_tx`] (the delegation
//! counters) and [`crate::usage::chain_usage_in_tx`] (the `parent_run_id` walk a
//! chain's spend is summed over). Both are `SELECT`-only, both live in this same
//! crate, and neither has a second copy of a statement that appears here.
//!
//! Three statements here **read** tables this crate does not own —
//! [`linked_work_session_ids_in_tx`] and the control-window hold pair read
//! `audit_log`/`work_control`, and the resume additionally reads
//! `display_control_window` (076). The alternative is raw SQL in a route
//! handler, which this server allows nowhere; none of them writes, and none has
//! a second copy anywhere in the workspace.
//!
//! Measured against `001_init.sql:267-297` (the table), Swift
//! `AgentRunRoutes.create` (:29-250, the work trigger) and
//! `MessageRoutes.recordMentionRun` (:1988-2025, the mention trigger), plus
//! `AgentGatewayRoutes.lockGatewayRun` (:1186-1233) and the completion
//! transitions (:970-996).

use chrono::{DateTime, Utc};
use momo_db::DbError;
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::provisioning::ModelSource;

/// The `run_status` enum (`001_init.sql:19-21`), in declaration order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunStatus {
    Queued,
    Running,
    AwaitingApproval,
    Paused,
    Succeeded,
    Failed,
    Cancelled,
    TimedOut,
}

impl RunStatus {
    pub fn as_db_label(self) -> &'static str {
        match self {
            RunStatus::Queued => "queued",
            RunStatus::Running => "running",
            RunStatus::AwaitingApproval => "awaiting_approval",
            RunStatus::Paused => "paused",
            RunStatus::Succeeded => "succeeded",
            RunStatus::Failed => "failed",
            RunStatus::Cancelled => "cancelled",
            RunStatus::TimedOut => "timed_out",
        }
    }

    pub fn from_db_label(label: &str) -> Option<RunStatus> {
        Some(match label {
            "queued" => RunStatus::Queued,
            "running" => RunStatus::Running,
            "awaiting_approval" => RunStatus::AwaitingApproval,
            "paused" => RunStatus::Paused,
            "succeeded" => RunStatus::Succeeded,
            "failed" => RunStatus::Failed,
            "cancelled" => RunStatus::Cancelled,
            "timed_out" => RunStatus::TimedOut,
            _ => return None,
        })
    }

    /// Swift `isTerminalRunStatus` (:1290-1293). A terminal run accepts no new
    /// work — only the replay of a completion it already recorded.
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            RunStatus::Succeeded | RunStatus::Failed | RunStatus::Cancelled | RunStatus::TimedOut
        )
    }

    /// Swift `isApprovalHeldRunStatus` (:1295-1297).
    ///
    /// Checked **before** the lease (`completionPreLeaseDisposition`, :1299-1303)
    /// for a reason worth keeping: a run parked on a human decision must answer
    /// "a human has to decide" even to a gateway whose lease already expired.
    /// Ordering it after the lease check would turn the answer into "your lease is
    /// stale", which is true but useless — and would invite a retry loop that can
    /// never succeed.
    pub fn is_approval_held(self) -> bool {
        matches!(self, RunStatus::AwaitingApproval | RunStatus::Paused)
    }

    /// The live statuses — the `agent_run_active_idx` predicate
    /// (`001_init.sql:293-295`) and the concurrency-cap count Swift runs
    /// (`AgentRunRoutes.swift:667-668`).
    pub const LIVE: [RunStatus; 4] = [
        RunStatus::Queued,
        RunStatus::Running,
        RunStatus::AwaitingApproval,
        RunStatus::Paused,
    ];

    /// Swift `isCancellableRunStatus` (`AgentRunRoutes.swift:609-611`): the set a
    /// human "멈춰라" may still act on.
    ///
    /// It is the same four statuses as [`Self::LIVE`] and it is written as its
    /// own predicate anyway, because the two answer different questions. `LIVE`
    /// asks "does this run occupy a concurrency slot"; this asks "is there still
    /// something to stop". They coincide today and a future status (a run parked
    /// on something that is not an approval, say) could easily belong to one and
    /// not the other — at which point a single shared constant would silently
    /// pick a side.
    pub fn is_cancellable(self) -> bool {
        matches!(
            self,
            RunStatus::Queued
                | RunStatus::Running
                | RunStatus::AwaitingApproval
                | RunStatus::Paused
        )
    }
}

/// How a run was triggered, and therefore what makes a re-trigger the *same*
/// run.
///
/// `agent_run.idempotency_key` is `UNIQUE (workspace_id, idempotency_key)`
/// (`001_init.sql:290`), and both Swift writers derive it from the trigger:
///
/// | trigger | key | source |
/// |---|---|---|
/// | a mention | `mention:<message>:<agent>` | `MessageRoutes.swift:1988` |
/// | a work request | `work:<channel>:<actor>:<agent>:<clientRun>` | `AgentRunRoutes.swift:974` |
///
/// That is the whole idempotency story: **one trigger message produces at most
/// one run** (the schema comment at `001_init.sql:288`), enforced by the unique
/// index rather than by a read-then-write anybody could race.
/// ADR-0181 D4 marker kind for a welcome kickoff run.
///
/// `Closer` is reserved (v1 does not enqueue it).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WelcomeKind {
    Opener,
    ProviderRequired,
    Closer,
}

impl WelcomeKind {
    pub fn as_key(self) -> &'static str {
        match self {
            WelcomeKind::Opener => "opener",
            WelcomeKind::ProviderRequired => "provider-required",
            WelcomeKind::Closer => "closer",
        }
    }
}

/// The `agent_run.idempotency_key` prefix of an unasked card's run. The key is
/// `agent_initiated:<AGENT>:<ID>` (ADR-0186 증보 v5 U-a); the rate window of PR B counts rows by
/// this prefix, so it is one constant rather than a literal in two places.
pub const AGENT_INITIATED_KEY_PREFIX: &str = "agent_initiated:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunTrigger {
    /// A message that mentioned the agent. The message id is also written to
    /// `agent_run.trigger_message_id`, so the run and the utterance that caused
    /// it stay joined in the database, not just in a payload.
    Mention {
        message_id: Uuid,
        agent_member_id: Uuid,
    },
    /// ADR-0162 증보 5 W1~W2 (#3851): a human's plain reply in a thread the
    /// agent opened. Like [`Self::Mention`] it *is* a message, so the reply's id
    /// lands in `agent_run.trigger_message_id` too; its own key prefix is what
    /// keeps "one run per reply" (W2) independent of the mention key — a reply
    /// is either a mention or a wake, never both, but the two facts stay
    /// distinguishable at the SoT.
    ThreadReply {
        message_id: Uuid,
        agent_member_id: Uuid,
    },
    /// An explicit work request from a human, keyed by the client's run id.
    Work {
        channel_id: Uuid,
        actor_member_id: Uuid,
        agent_member_id: Uuid,
        client_run_id: Uuid,
    },
    /// A human member's first join (ADR-0181). Keyed per workspace + member +
    /// kind so UNIQUE(`workspace_id`, `idempotency_key`) is the marker table.
    Welcome {
        workspace_id: Uuid,
        member_id: Uuid,
        agent_member_id: Uuid,
        channel_id: Uuid,
        kind: WelcomeKind,
    },
    /// An approval card an agent raised **nobody asked for** (ADR-0186 증보 v5 U-a, #4704):
    /// `oort_action_initiate`. There is no trigger message and no job — the run is born
    /// `awaiting_approval` and ends only by the decision, the expiry sweep or a person's stop.
    /// The key is the agent plus the `clientRequestId` it chose, so a retry of one proposal is the
    /// same run (`agent_run_idem_uniq` is the data authority) and a different id is another.
    AgentInitiated {
        agent_member_id: Uuid,
        client_request_id: Uuid,
    },
    /// ADR-0235 D4 (#7175): a signal an inbound address posted, taken by the address's assigned
    /// agent. The signal message is `agent_run.trigger_message_id` — the row the signal ceilings
    /// count (`momo_webhook::count_signal_runs`) — and the key makes one run per signal and agent.
    Signal {
        message_id: Uuid,
        agent_member_id: Uuid,
    },
}

impl RunTrigger {
    /// The `agent_run.idempotency_key` for this trigger.
    pub fn idempotency_key(&self) -> String {
        match self {
            RunTrigger::Mention {
                message_id,
                agent_member_id,
            } => format!(
                "mention:{}:{}",
                message_id.to_string().to_uppercase(),
                agent_member_id.to_string().to_uppercase()
            ),
            RunTrigger::ThreadReply {
                message_id,
                agent_member_id,
            } => format!(
                "thread_reply:{}:{}",
                message_id.to_string().to_uppercase(),
                agent_member_id.to_string().to_uppercase()
            ),
            RunTrigger::Work {
                channel_id,
                actor_member_id,
                agent_member_id,
                client_run_id,
            } => format!(
                "work:{}:{}:{}:{}",
                channel_id.to_string().to_uppercase(),
                actor_member_id.to_string().to_uppercase(),
                agent_member_id.to_string().to_uppercase(),
                client_run_id.to_string().to_uppercase()
            ),
            RunTrigger::Welcome {
                workspace_id,
                member_id,
                kind,
                ..
            } => format!(
                "welcome:{}:{}:{}:v1",
                workspace_id.to_string().to_uppercase(),
                member_id.to_string().to_uppercase(),
                kind.as_key()
            ),
            RunTrigger::AgentInitiated {
                agent_member_id,
                client_request_id,
            } => format!(
                "{}{}:{}",
                AGENT_INITIATED_KEY_PREFIX,
                agent_member_id.to_string().to_uppercase(),
                client_request_id.to_string().to_uppercase()
            ),
            RunTrigger::Signal {
                message_id,
                agent_member_id,
            } => format!(
                "signal:{}:{}",
                message_id.to_string().to_uppercase(),
                agent_member_id.to_string().to_uppercase()
            ),
        }
    }

    /// The `trigger_message_id` column value — `Some` only for a mention, which
    /// is the only trigger that *is* a message (`AgentRunRoutes.create` leaves
    /// the column NULL, `MessageRoutes.swift:2021` writes it).
    pub fn trigger_message_id(&self) -> Option<Uuid> {
        match self {
            RunTrigger::Mention { message_id, .. }
            | RunTrigger::ThreadReply { message_id, .. }
            | RunTrigger::Signal { message_id, .. } => Some(*message_id),
            RunTrigger::Work { .. }
            | RunTrigger::Welcome { .. }
            | RunTrigger::AgentInitiated { .. } => None,
        }
    }

    pub fn agent_member_id(&self) -> Uuid {
        match self {
            RunTrigger::Mention {
                agent_member_id, ..
            }
            | RunTrigger::ThreadReply {
                agent_member_id, ..
            }
            | RunTrigger::Work {
                agent_member_id, ..
            }
            | RunTrigger::Welcome {
                agent_member_id, ..
            }
            | RunTrigger::AgentInitiated {
                agent_member_id, ..
            }
            | RunTrigger::Signal {
                agent_member_id, ..
            } => *agent_member_id,
        }
    }
}

/// Everything an `agent_run` INSERT needs beyond its trigger.
#[derive(Debug, Clone)]
pub struct NewAgentRun {
    pub channel_id: Uuid,
    pub trigger: RunTrigger,
    pub parent_run_id: Option<Uuid>,
    /// `agent.max_run_steps` — the per-agent cap, not a constant.
    pub max_steps: i32,
    /// A2A hop depth. `agent_run_depth_a2a_cap_ck` (007) rejects > 4 at the SoT.
    pub depth: i32,
    pub input: Value,
}

/// The result of a create attempt. `created == false` is an **idempotency hit**,
/// not a failure: the caller is holding the run its trigger already produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedRun {
    pub id: Uuid,
    pub created: bool,
}

/// A run row as the read surfaces project it.
#[derive(Debug, Clone)]
pub struct AgentRunRow {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub agent_member_id: Uuid,
    pub channel_id: Uuid,
    pub trigger_message_id: Option<Uuid>,
    pub parent_run_id: Option<Uuid>,
    pub status: RunStatus,
    pub step_count: i32,
    pub max_steps: i32,
    pub depth: i32,
    pub input: Value,
    pub output: Option<Value>,
    pub error: Option<Value>,
    pub idempotency_key: Option<String>,
    pub started_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

const RUN_COLS: &str = "id, workspace_id, agent_member_id, channel_id, trigger_message_id, \
     parent_run_id, status::text AS status_label, step_count, max_steps, depth, input, output, \
     error, idempotency_key, started_at, finished_at, created_at, updated_at";

fn decode_run(row: &sqlx::postgres::PgRow) -> Result<AgentRunRow, sqlx::Error> {
    let label: String = row.try_get("status_label")?;
    let status = RunStatus::from_db_label(&label)
        .ok_or_else(|| sqlx::Error::Decode(format!("unknown run_status '{label}'").into()))?;
    Ok(AgentRunRow {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        channel_id: row.try_get("channel_id")?,
        trigger_message_id: row.try_get("trigger_message_id")?,
        parent_run_id: row.try_get("parent_run_id")?,
        status,
        step_count: row.try_get("step_count")?,
        max_steps: row.try_get("max_steps")?,
        depth: row.try_get("depth")?,
        input: row.try_get("input")?,
        output: row.try_get("output")?,
        error: row.try_get("error")?,
        idempotency_key: row.try_get("idempotency_key")?,
        started_at: row.try_get("started_at")?,
        finished_at: row.try_get("finished_at")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

/// The person a new run acts for — `agent_run.on_behalf_of_member_id` (ADR-0222 D2's column,
/// written from here on by ADR-0226 D3).
///
/// Read only from rows the server itself committed, never from the job payload, an agent's
/// argument or `message.run_id`:
///
/// * a run with a parent (a delegated turn — the only writer of `parent_run_id` is the worker's
///   own commit) carries its **parent's** value, which by the same rule is the root run's;
/// * otherwise the author of the message that woke it, when that member is a **human** (the same
///   judgement the column's guard trigger makes, `work_item_member_is_human`) — so a run woken by
///   an agent's message, a webhook's (an agent-kind author) or nothing at all (a work request, a
///   welcome, a proposal nobody asked for) acts for nobody;
/// * a run woken by a plain reply in a thread the agent opened ([`RunTrigger::ThreadReply`]) acts
///   for nobody either: only someone who called the agent directly — a mention, or a 1:1 — is the
///   one who asked (owner decision 2026-12-03, #6184);
/// * a signal run ([`RunTrigger::Signal`]) acts for nobody: no one asked (ADR-0235 D6).
///
/// * a run woken by a fixed text the server wrote in a person's name (`message.sent_via =
///   'server_template'`, ADR-0222 증보 2026-12-14 H2 · 검수 r1 M3) acts for nobody: the person
///   did not type it, so every place that derives a requester from this column reads none.
///
/// A trigger message this transaction cannot see answers `None`: closed, never guessed.
async fn on_behalf_of_for_new_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: &NewAgentRun,
) -> Result<Option<Uuid>, DbError> {
    if let Some(parent_run_id) = input.parent_run_id {
        let inherited: Option<Option<Uuid>> = sqlx::query_scalar(
            "SELECT on_behalf_of_member_id FROM agent_run WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(parent_run_id)
        .fetch_optional(&mut *conn)
        .await?;
        return Ok(inherited.flatten());
    }
    if matches!(
        input.trigger,
        RunTrigger::ThreadReply { .. } | RunTrigger::Signal { .. }
    ) {
        return Ok(None);
    }
    let Some(message_id) = input.trigger.trigger_message_id() else {
        return Ok(None);
    };
    let author: Option<Uuid> = sqlx::query_scalar(
        "SELECT m.author_member_id FROM message m \
          WHERE m.workspace_id = $1 AND m.id = $2 \
            AND m.sent_via IS DISTINCT FROM 'server_template' \
            AND public.work_item_member_is_human($1, m.author_member_id)",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(author)
}

/// The work item a new **root** run belongs to — `agent_run.work_item_id` (ADR-0222 증보
/// 2026-12-14 H1 · H2, #7263).
///
/// Only one trigger names a work item: the fixed call the server writes in a person's name when
/// that person adds an agent to a work item (`message.sent_via = 'server_template'`, a value no
/// request body can choose). The item is read from that stored message and must still agree with
/// three server-written facts: the item's home channel is the message's channel, the woken agent
/// is a participant of the item (`work_item_participant`), and the message is the server
/// template. Anything else — a person's own mention, an agent's message, a run with a parent
/// (the 187 trigger copies the parent's item) — answers `None`, exactly as before.
///
/// **Two steps, on purpose.** This function runs for every root run with a trigger message,
/// whichever role creates it, and the worker's role holds nothing on `work_item` or
/// `work_item_participant` (their lockdown blocks). PostgreSQL checks table privileges for every
/// table a statement names, even when no row would match, so one joined statement would fail with
/// 42501 on the worker's connection. The first step reads `message` only (which every run creator
/// already reads); the work-item tables are named only for a server template, which only the api
/// writes and wakes.
async fn work_item_for_new_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: &NewAgentRun,
) -> Result<Option<Uuid>, DbError> {
    if input.parent_run_id.is_some() {
        return Ok(None);
    }
    let Some(message_id) = input.trigger.trigger_message_id() else {
        return Ok(None);
    };
    let template: Option<(Uuid, Option<String>)> = sqlx::query_as(
        "SELECT m.channel_id, m.props ->> 'workItemId' FROM message m \
          WHERE m.workspace_id = $1 AND m.id = $2 \
            AND m.sent_via = 'server_template'",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((channel_id, Some(raw_item))) = template else {
        return Ok(None);
    };
    let Ok(item_id) = Uuid::parse_str(&raw_item) else {
        return Ok(None);
    };
    let item: Option<Uuid> = sqlx::query_scalar(
        "SELECT p.work_item_id \
           FROM work_item w \
           JOIN work_item_participant p \
             ON p.workspace_id = w.workspace_id \
            AND p.work_item_id = w.id \
            AND p.member_id = $4 \
          WHERE w.workspace_id = $1 AND w.id = $2 AND w.home_channel_id = $3",
    )
    .bind(workspace_id)
    .bind(item_id)
    .bind(channel_id)
    .bind(input.trigger.agent_member_id())
    .fetch_optional(&mut *conn)
    .await?;
    Ok(item)
}

/// What the **server** knows about how a new run was asked for, beyond its trigger (#8071, ADR-0222
/// 증보 2026-12-22 K1 · K4). The default is "nothing": [`create_agent_run_in_tx`] and
/// [`create_held_agent_run_in_tx`] pass it, so a new way of making a run that says nothing here gets
/// no stamp — and a run with no stamp never makes, joins or moves a work item.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RunOrigin {
    /// A person on a full app session called this run just now: `agent_run.called_via = 'app'`. True on
    /// exactly three paths (the app's message send, 「지금 보내기」, 「맡기기」). It never widens what a run
    /// may do and is carried by no response, frame or audit row. An agent that came in by an invite is told
    /// one thing made from it, and only of its inviter's own call (`work.askedByInviter`, ADR-0162 증보 22,
    /// [`crate::invited_request`]).
    pub called_from_app: bool,
    /// 「맡기기」 only: the person who sent the request (`agent_run.requested_by_member_id`). A record of
    /// who asked; `on_behalf_of_member_id` stays empty, so no action permission is judged from it.
    pub requested_by_member_id: Option<Uuid>,
}

impl RunOrigin {
    fn called_via(&self) -> Option<&'static str> {
        self.called_from_app.then_some("app")
    }
}

/// Create the run for a trigger, or return the run that trigger already made.
///
/// `ON CONFLICT (workspace_id, idempotency_key) DO NOTHING` + re-select is the
/// port of both Swift writers (`AgentRunRoutes.swift:121-142`,
/// `MessageRoutes.swift:2024`). The conflict target is the **unique index**, so
/// two concurrent triggers of the same message cannot both insert: one wins, the
/// other reads the winner's row. A `SELECT`-then-`INSERT` would be racy in
/// exactly the window that matters — a client retrying a timed-out request.
pub async fn create_agent_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewAgentRun,
) -> Result<CreatedRun, DbError> {
    create_agent_run_from_in_tx(conn, workspace_id, input, RunOrigin::default()).await
}

/// [`create_agent_run_in_tx`] for a caller that knows how the run was asked for ([`RunOrigin`]).
pub async fn create_agent_run_from_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewAgentRun,
    origin: RunOrigin,
) -> Result<CreatedRun, DbError> {
    let idempotency_key = input.trigger.idempotency_key();
    let on_behalf_of = on_behalf_of_for_new_run_in_tx(conn, workspace_id, &input).await?;
    let work_item = work_item_for_new_run_in_tx(conn, workspace_id, &input).await?;
    let inserted: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO agent_run \
           (workspace_id, agent_member_id, channel_id, trigger_message_id, parent_run_id, \
            status, step_count, max_steps, depth, input, idempotency_key, on_behalf_of_member_id, \
            work_item_id, called_via, requested_by_member_id) \
         VALUES ($1, $2, $3, $4, $5, 'queued', 0, $6, $7, $8, $9, $10, $11, $12, $13) \
         ON CONFLICT (workspace_id, idempotency_key) DO NOTHING \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(input.trigger.agent_member_id())
    .bind(input.channel_id)
    .bind(input.trigger.trigger_message_id())
    .bind(input.parent_run_id)
    .bind(input.max_steps)
    .bind(input.depth)
    .bind(&input.input)
    .bind(&idempotency_key)
    .bind(on_behalf_of)
    .bind(work_item)
    .bind(origin.called_via())
    .bind(origin.requested_by_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    if let Some(id) = inserted {
        return Ok(CreatedRun { id, created: true });
    }

    let existing: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM agent_run \
          WHERE workspace_id = $1 AND idempotency_key = $2 \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(&idempotency_key)
    .fetch_optional(&mut *conn)
    .await?;
    // No insert and no row means the conflict was on something else entirely —
    // surface it rather than inventing a run id.
    let id = existing.ok_or_else(|| DbError::from(sqlx::Error::RowNotFound))?;
    Ok(CreatedRun { id, created: false })
}

/// Create a mention run that is **born held on an approval** — ADR-0162 증보 5
/// G2's in-place channel grant (#3857).
///
/// The same `ON CONFLICT (workspace_id, idempotency_key)` shape as
/// [`create_agent_run_in_tx`], with two differences that are the point:
///
/// * the row is inserted as `awaiting_approval` with its `deadline_at`, never as
///   `queued`. The run ledger's INSERT trigger (migration 128) maps
///   `awaiting_approval` to no row, and the approval INSERT that follows writes
///   `approval_requested` — so the ledger never claims a `queued`/`started` turn
///   that nothing will start until a person says yes;
/// * no job exists for it. [`requeue_run_from_approval_in_tx`] is the only way
///   out to `queued`, and the decision route writes the job only when that
///   guarded update succeeds.
///
/// `created == false` is the same idempotency hit as the queued sibling: the
/// trigger already produced a run, and the caller writes nothing more.
pub async fn create_held_agent_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewAgentRun,
    deadline_at: DateTime<Utc>,
) -> Result<CreatedRun, DbError> {
    create_held_agent_run_from_in_tx(conn, workspace_id, input, deadline_at, RunOrigin::default())
        .await
}

/// [`create_held_agent_run_in_tx`] for a caller that knows how the run was asked for ([`RunOrigin`]).
pub async fn create_held_agent_run_from_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: NewAgentRun,
    deadline_at: DateTime<Utc>,
    origin: RunOrigin,
) -> Result<CreatedRun, DbError> {
    let idempotency_key = input.trigger.idempotency_key();
    let on_behalf_of = on_behalf_of_for_new_run_in_tx(conn, workspace_id, &input).await?;
    let work_item = work_item_for_new_run_in_tx(conn, workspace_id, &input).await?;
    let inserted: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO agent_run \
           (workspace_id, agent_member_id, channel_id, trigger_message_id, parent_run_id, \
            status, step_count, max_steps, depth, input, idempotency_key, deadline_at, \
            on_behalf_of_member_id, work_item_id, called_via, requested_by_member_id) \
         VALUES ($1, $2, $3, $4, $5, 'awaiting_approval', 0, $6, $7, $8, $9, $10, $11, $12, $13, $14) \
         ON CONFLICT (workspace_id, idempotency_key) DO NOTHING \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(input.trigger.agent_member_id())
    .bind(input.channel_id)
    .bind(input.trigger.trigger_message_id())
    .bind(input.parent_run_id)
    .bind(input.max_steps)
    .bind(input.depth)
    .bind(&input.input)
    .bind(&idempotency_key)
    .bind(deadline_at)
    .bind(on_behalf_of)
    .bind(work_item)
    .bind(origin.called_via())
    .bind(origin.requested_by_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    if let Some(id) = inserted {
        return Ok(CreatedRun { id, created: true });
    }
    let existing: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM agent_run \
          WHERE workspace_id = $1 AND idempotency_key = $2 \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(&idempotency_key)
    .fetch_optional(&mut *conn)
    .await?;
    let id = existing.ok_or_else(|| DbError::from(sqlx::Error::RowNotFound))?;
    Ok(CreatedRun { id, created: false })
}

/// Load a run by id (tenant-scoped by the caller's GUC).
pub async fn load_agent_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Option<AgentRunRow>, DbError> {
    let sql = format!("SELECT {RUN_COLS} FROM agent_run WHERE id = $1 AND workspace_id = $2");
    let row = sqlx::query(&sql)
        .bind(run_id)
        .bind(workspace_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_run)
        .transpose()
        .map_err(DbError::from)
}

// ---------------------------------------------------------------------------
// the read surfaces (#1223)
//
// Every write above has had a reader on the client since the Swift server:
// `agent_run` rows have been accumulating on this server all along, and the
// three statements below are the first ones that let a person see them. They
// are `SELECT`-only and they live here rather than in the binary for the reason
// the module header gives — one place holds the `agent_run` vocabulary, so the
// list's visibility predicate and the detail's cannot drift apart.
// ---------------------------------------------------------------------------

/// The bounded, credential-free projection of a run (MOMO-653 — openapi
/// `AgentRunSummary`).
///
/// **What is missing is the feature.** No `input`, no `output`, no `error`, no
/// idempotency key: a workspace-global history is read by anyone who shares a
/// room with the agent, and the brief a person typed into one channel is not
/// theirs to read from another. `trigger_summary` is the one sentence that
/// crosses, bounded to [`TRIGGER_SUMMARY_LIMIT`] characters, and it is derived
/// inside [`decode_run_summary`] so the struct has nowhere to keep the raw
/// object even by accident.
#[derive(Debug, Clone)]
pub struct AgentRunSummaryRow {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub trigger_message_id: Option<Uuid>,
    pub trigger_summary: Option<String>,
    pub status: RunStatus,
    /// Why a finished run ended, as a closed code (`approval_expired`, `stayed_quiet`, …): the one word of its error that
    /// crosses.
    pub end_reason: Option<String>,
    pub started_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// One keyset page of [`AgentRunSummaryRow`], newest first.
///
/// `next_cursor` is `Some` only when a further page genuinely exists — the query
/// asks for `limit + 1` rows and reports the cursor only if the extra one came
/// back. A cursor that is always present would make a client page forever
/// through an empty tail.
#[derive(Debug, Clone)]
pub struct AgentRunSummaryPage {
    pub runs: Vec<AgentRunSummaryRow>,
    pub next_cursor: Option<Uuid>,
}

/// The character cap on `trigger_summary` (Swift `runSummaryFieldsSQL`
/// `left(…, 200)`, and openapi's `maxLength: 200`).
pub const TRIGGER_SUMMARY_LIMIT: usize = 200;

/// The one sentence a summary may carry about why a run exists.
///
/// Both shapes of trigger are covered because both reach the same column: a work
/// run stores the person's `title`, a mention run stores the `prompt`. Anything
/// else summarizes to `None` rather than to a guess — an unknown input shape is
/// exactly the case where reaching into it would leak a field nobody vetted.
///
/// Shared with the full detail projection (`routes::shared::run_response`) on
/// purpose: two derivations of "the excerpt a client shows" is how a channel
/// list and an agent hub come to disagree about what the same run was for.
pub fn trigger_summary(input: &Value) -> Option<String> {
    let raw = match input.get("type").and_then(Value::as_str) {
        Some("work") => input.get("title").and_then(Value::as_str),
        _ => match input.get("surface").and_then(Value::as_str) {
            Some("mention") => input.get("prompt").and_then(Value::as_str),
            _ => None,
        },
    };
    raw.map(str::trim)
        .filter(|value| !value.is_empty())
        // Masked before the cut: an invite link is not in the summary, whole or in part (#4965).
        .map(|value| {
            momo_wire::invite_link::mask_links(value)
                .chars()
                .take(TRIGGER_SUMMARY_LIMIT)
                .collect()
        })
}

/// `?limit=` for both history reads (Swift `validatedLimit`, :614-616).
///
/// An unparsable value falls back to the default instead of 400ing, matching
/// Swift's `flatMap(Int.init)`: a client that sends `limit=all` gets a page, not
/// a refusal it cannot act on.
pub fn validated_run_limit(raw: Option<&str>) -> i64 {
    raw.and_then(|raw| raw.trim().parse::<i64>().ok())
        .unwrap_or(50)
        .clamp(1, 200)
}

/// Qualified with the `r` alias, unlike [`RUN_COLS`], because the only statement
/// that uses it joins `membership` — and `channel_id` is a column of both tables,
/// so a bare list is an ambiguous-reference error at runtime rather than a
/// compile-time one.
pub(crate) const SUMMARY_COLS: &str = "r.id, r.channel_id, r.trigger_message_id, \
     r.status::text AS status_label, r.input, r.started_at, r.finished_at, \
     r.created_at, r.updated_at, \
     CASE WHEN r.status IN ('succeeded','failed','timed_out','cancelled') \
           AND jsonb_typeof(r.error -> 'code') = 'string' \
           AND (r.error ->> 'code') ~ '^[a-z0-9_]{1,64}$' \
          THEN r.error ->> 'code' END AS end_reason";

pub(crate) fn decode_run_summary(
    row: &sqlx::postgres::PgRow,
) -> Result<AgentRunSummaryRow, sqlx::Error> {
    let label: String = row.try_get("status_label")?;
    let status = RunStatus::from_db_label(&label)
        .ok_or_else(|| sqlx::Error::Decode(format!("unknown run_status '{label}'").into()))?;
    // `input` is read and immediately reduced to the bounded excerpt. It is a
    // local, never a field: the struct this returns cannot carry the object out
    // of this function even if a later caller wanted it to.
    let input: Value = row.try_get("input")?;
    Ok(AgentRunSummaryRow {
        id: row.try_get("id")?,
        channel_id: row.try_get("channel_id")?,
        trigger_message_id: row.try_get("trigger_message_id")?,
        trigger_summary: trigger_summary(&input),
        status,
        end_reason: row.try_get("end_reason")?,
        started_at: row.try_get("started_at")?,
        finished_at: row.try_get("finished_at")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

/// One channel's **work** runs, newest first (Swift `list`, :253-296).
///
/// `agent_scope` is `Some(member)` when the caller is an agent bearer, and it
/// narrows the page to that agent's own runs. It is `None` for a human, who sees
/// every work run in a room they are in. The membership check itself is the
/// caller's — this statement is the projection, not the door.
///
/// `input->>'type' = 'work'` is the same predicate the create route writes
/// against, and it is why a mention run never appears here: the channel list is
/// the work surface's history, and a mention's history is the timeline itself.
pub async fn list_channel_work_runs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_scope: Option<Uuid>,
    limit: i64,
) -> Result<Vec<AgentRunRow>, DbError> {
    let sql = format!(
        "SELECT {RUN_COLS} FROM agent_run \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND input->>'type' = 'work' \
            AND ($3::uuid IS NULL OR agent_member_id = $3::uuid) \
          ORDER BY created_at DESC, id DESC \
          LIMIT $4"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(agent_scope)
        .bind(limit)
        .fetch_all(&mut *conn)
        .await?;
    rows.iter()
        .map(decode_run)
        .collect::<Result<Vec<_>, sqlx::Error>>()
        .map_err(DbError::from)
}

/// Is this cursor a run the viewer could have been handed? (Swift :336-356.)
///
/// Checked before the page query so an unknown or invisible cursor is a **400**
/// rather than a silently empty page. The distinction is the whole reason this
/// is a separate statement: an empty page means "you have reached the end", and
/// answering that to someone holding a cursor from another agent's history would
/// be a lie about their own data.
///
/// It carries the same `JOIN membership` the page carries, so a cursor naming a
/// run in a room the viewer has left is "not found" and not "found but hidden".
pub async fn agent_run_cursor_is_visible_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    viewer_member_id: Uuid,
    cursor: Uuid,
) -> Result<bool, DbError> {
    let found: Option<i32> = sqlx::query_scalar(
        "SELECT 1 \
           FROM agent_run r \
           JOIN membership visible \
             ON visible.workspace_id = r.workspace_id \
            AND visible.channel_id = r.channel_id \
            AND visible.member_id = $3 \
            AND visible.left_at IS NULL \
          WHERE r.workspace_id = $1 \
            AND r.agent_member_id = $2 \
            AND r.id = $4 \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(viewer_member_id)
    .bind(cursor)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

/// One agent's workspace-global history, restricted to rooms the viewer is in
/// (Swift `listByAgent`, :304-390 — MOMO-653).
///
/// ## The visibility join is the authorization
///
/// `JOIN membership visible` is not an optimization: an agent hub is reachable
/// by any workspace member, and this agent has been working in rooms the reader
/// may never have been in. Filtering after the fact would still have read those
/// rows into the process; joining makes "runs in rooms I am in" the *only* set
/// the statement can produce.
///
/// ## Why the keyset is `(created_at, id)` and not an offset
///
/// Runs are inserted while a person pages. An `OFFSET` would show a row twice or
/// skip one every time a new run lands between two requests. The pair is a total
/// order (`id` breaks ties inside one clock tick), so a page boundary keeps
/// meaning the same row no matter what else was written.
pub async fn list_agent_run_summaries_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    viewer_member_id: Uuid,
    cursor: Option<Uuid>,
    limit: i64,
) -> Result<AgentRunSummaryPage, DbError> {
    let sql = format!(
        "SELECT {SUMMARY_COLS} \
           FROM agent_run r \
           JOIN membership visible \
             ON visible.workspace_id = r.workspace_id \
            AND visible.channel_id = r.channel_id \
            AND visible.member_id = $3 \
            AND visible.left_at IS NULL \
          WHERE r.workspace_id = $1 \
            AND r.agent_member_id = $2 \
            AND ($4::uuid IS NULL OR (r.created_at, r.id) < ( \
                  SELECT cursor_row.created_at, cursor_row.id \
                    FROM agent_run cursor_row \
                   WHERE cursor_row.workspace_id = $1 \
                     AND cursor_row.agent_member_id = $2 \
                     AND cursor_row.id = $4::uuid \
                )) \
          ORDER BY r.created_at DESC, r.id DESC \
          LIMIT $5"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(agent_member_id)
        .bind(viewer_member_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *conn)
        .await?;
    let mut decoded = rows
        .iter()
        .map(decode_run_summary)
        .collect::<Result<Vec<_>, sqlx::Error>>()
        .map_err(DbError::from)?;

    // The extra row is a probe, never a result: it answers "is there more?" and
    // is then dropped, so a page is exactly `limit` long or is the last one.
    let has_more = decoded.len() as i64 > limit;
    decoded.truncate(limit.max(0) as usize);
    let next_cursor = if has_more {
        decoded.last().map(|run| run.id)
    } else {
        None
    };
    Ok(AgentRunSummaryPage {
        runs: decoded,
        next_cursor,
    })
}

/// A run plus **whether the caller is in the room it belongs to** (Swift
/// `detail`, :393-434).
///
/// The membership is read in the same statement as the row rather than in a
/// second query, because the two answers have to be about the same instant: a
/// caller who left the channel between the two reads would otherwise be served a
/// run out of a room they are no longer in.
///
/// Returning the pair instead of `Option<AgentRunRow>` keeps the *decision* in
/// the route, where the difference between "no such run" (404) and "not your
/// room" (403) is a product sentence and needs the caller's principal kind,
/// which this crate deliberately does not know.
pub async fn load_agent_run_with_visibility_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    viewer_member_id: Uuid,
) -> Result<Option<(AgentRunRow, bool)>, DbError> {
    let sql = format!(
        "SELECT {RUN_COLS}, \
                EXISTS ( \
                  SELECT 1 FROM membership ms \
                   WHERE ms.workspace_id = r.workspace_id \
                     AND ms.channel_id = r.channel_id \
                     AND ms.member_id = $3 \
                     AND ms.left_at IS NULL \
                ) AS has_channel_membership \
           FROM agent_run r \
          WHERE r.id = $1 AND r.workspace_id = $2 \
          LIMIT 1"
    );
    let row = sqlx::query(&sql)
        .bind(run_id)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else { return Ok(None) };
    let visible: bool = row
        .try_get("has_channel_membership")
        .map_err(DbError::from)?;
    let run = decode_run(&row).map_err(DbError::from)?;
    Ok(Some((run, visible)))
}

/// Why a REST write's `runId` was refused (ADR-0158 D5).
///
/// Two variants and not three, and the missing one is the point: "no such run"
/// and "a run in another workspace" are **one answer** here, because under RLS
/// they are one observation. A tenant transaction cannot see another tenant's
/// `agent_run` row at all, so a third variant would be a branch no request could
/// ever reach and a sentence that confirmed the existence of rows the caller may
/// not see. The workspace predicate in [`authorize_run_binding_in_tx`] is still
/// written out explicitly — see there for why belt and braces are both worn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum RunBindingRejected {
    /// No run with this id is visible to this workspace.
    #[error("runId names no agent run in this workspace")]
    Unknown,
    /// The run exists here, but the caller is not the agent it belongs to.
    #[error("runId belongs to another member's agent run")]
    NotRunAgent,
}

/// May this caller bind a message to this run? (ADR-0158 D5.)
///
/// **Fail-closed, and the closure is the whole feature.** Until now
/// `POST …/messages` refused every `runId` outright, which cost an out-of-process
/// adapter (prime, hermes) the one name that lets a *server-side* close find the
/// message its run left open (ADR-0155 — see
/// [`momo_messaging::open_stream_message_for_run_in_tx`], which is keyed on the
/// `run_id` column). Serving the field means the column stops being
/// server-authored, so every property a reader draws from it has to be re-earned
/// at this door:
///
/// | check | what a missing check would let through |
/// |---|---|
/// | the run exists | a message bound to an id nobody issued — `runEnded` would answer "not ended" forever, and the tail #1166 draws would never appear |
/// | in **this** workspace | a cross-tenant handle in a tenant's own timeline. `message.run_id`'s FK (`schema_v0.sql:302`) is global — it names `agent_run(id)` with no workspace pair — so **nothing below this function stops it**: the FK is satisfied, and RLS never sees the value because an INSERT of a uuid into a column is not a read of the row it points at |
/// | the caller **is** that run's agent | any member could claim authorship of any agent's turn, and the close path would then be closing a stream on behalf of a producer that never opened one |
///
/// The third check is an identity comparison rather than a
/// `PrincipalKind::Agent` test, deliberately: `agent_run.agent_member_id` always
/// names a `member` with `kind = 'agent'`, so equality with it *is* the agent
/// check. A second, separate kind test would be a second thing to keep in
/// agreement with the first.
///
/// ## Why the workspace predicate is written twice
///
/// `load_agent_run_in_tx` carries `AND workspace_id = $2` and the transaction
/// carries RLS, so inside a tenant transaction the predicate is redundant today.
/// It stays because the redundancy is one-directional: RLS protects the *read*,
/// while what this function authorizes is a *write of a foreign uuid into a
/// column*, and those two are only the same thing for as long as the lookup
/// stays inside the tenant transaction. A caller that ever hoisted it out would
/// lose RLS silently and keep the predicate.
pub async fn authorize_run_binding_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    member_id: Uuid,
) -> Result<Result<(), RunBindingRejected>, DbError> {
    let Some(run) = load_agent_run_in_tx(conn, workspace_id, run_id).await? else {
        return Ok(Err(RunBindingRejected::Unknown));
    };
    // Unreachable while the lookup above keeps its own predicate; asserted
    // anyway, because "unreachable" is a property of today's call sites.
    if run.workspace_id != workspace_id {
        return Ok(Err(RunBindingRejected::Unknown));
    }
    if run.agent_member_id != member_id {
        return Ok(Err(RunBindingRejected::NotRunAgent));
    }
    Ok(Ok(()))
}

/// Which of these runs have **ended** — the durable half of ADR-0155's
/// defensive render (#1166).
///
/// One statement for a whole page, because the caller's question is about a
/// page: a per-message `load_agent_run_in_tx` would put an N+1 inside the read
/// transaction of the busiest route in the product.
///
/// **Only terminal ids come back, and an unknown id simply is not in the set.**
/// A run this workspace cannot see (RLS), a run id a client invented in its own
/// props, and a run still queued are the same answer here — *not ended* — which
/// is the only answer that keeps "absence ≠ ended" true on the wire the way
/// `endedRuns.ts` keeps it true in a session. [`RunStatus::is_terminal`] decides,
/// so this route and the cancel path can never disagree about what "ended"
/// means.
pub async fn terminal_run_ids_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_ids: &[Uuid],
) -> Result<std::collections::HashSet<Uuid>, DbError> {
    if run_ids.is_empty() {
        return Ok(std::collections::HashSet::new());
    }
    let rows = sqlx::query(
        "SELECT id, status::text AS status FROM agent_run \
          WHERE workspace_id = $1 AND id = ANY($2)",
    )
    .bind(workspace_id)
    .bind(run_ids)
    .fetch_all(&mut *conn)
    .await?;
    let mut ended = std::collections::HashSet::new();
    for row in &rows {
        let id: Uuid = row.try_get("id").map_err(DbError::from)?;
        let status: String = row.try_get("status").map_err(DbError::from)?;
        // An unparseable label is a status this build does not know; treating it
        // as non-terminal keeps a future enum value from being announced as an
        // ending by a server that has never heard of it.
        if RunStatus::from_db_label(&status).is_some_and(RunStatus::is_terminal) {
            ended.insert(id);
        }
    }
    Ok(ended)
}

/// Load a run by its trigger's idempotency key.
pub async fn find_agent_run_by_trigger_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    trigger: &RunTrigger,
) -> Result<Option<AgentRunRow>, DbError> {
    let sql = format!(
        "SELECT {RUN_COLS} FROM agent_run \
          WHERE workspace_id = $1 AND idempotency_key = $2 LIMIT 1"
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(trigger.idempotency_key())
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_run)
        .transpose()
        .map_err(DbError::from)
}

/// How many live runs an agent has right now — the concurrency cap's input
/// (Swift `AgentRunRoutes.swift:662-669`).
///
/// A run held for an in-place channel grant (ADR-0162 증보 5 G2,
/// `input.hold = "channel_grant"`) is **not** counted: it has no job, nothing
/// of it has reached the agent, and counting it against the default cap of 1
/// would let one unanswered card in one room refuse every work request to that
/// agent for up to an hour. The same holds for a card the agent raised unasked
/// (`input.hold = "agent_initiated"`, ADR-0186 증보 v5 U-a): it waits up to a day for its
/// owner, and without this one unanswered card would answer 409 to every work request.
///
/// Nor is the run behind a hosted expression card ([`RUN_HOLD_EXPRESSION_CARD`], ADR-0218 §22 R11): its
/// turn is over, the picture is on the card, and the decision ends the run without another job.
///
/// Nor is any hold whose deadline has passed: nobody can answer it any more, and it only waits to be
/// closed (the notifier's sweep, or the agent-worker's a minute later, #8197).
///
/// `COALESCE`, not a bare `IN`: an ordinary approval-held run has **no** `hold` key, `NULL IN (…)` is
/// `NULL`, and `NOT (TRUE AND NULL)` is `NULL` — which `WHERE` drops, so every plain
/// `awaiting_approval` run would have silently left the cap (the original `IS NOT DISTINCT FROM`
/// was null-safe for the same reason).
///
/// A run in the team AI's **task mode** (a `team_ai_task` row exists, ADR-0201 증보 v3 B5-11, #4967)
/// is not counted either. Between its steps the run reads `running` for up to an hour; counted, one
/// long task would hold the helper's `max_concurrent_runs` (default 1) and every other member's quick
/// request would be refused for as long. How many tasks may run is its own bound
/// (`team_ai_task::TaskLimits`: three per workspace, one per requester), so the count only shrinks.
/// The test is the row's **existence**, not a key in `input`: the run is `running`, not parked, and
/// nothing writes a `hold` for it. **G3 (`agent.max_run_steps`) is a different counter** — see
/// `team_ai_task`: a task step consumes one of the run's G3 steps and the run keeps its ceiling.
pub async fn live_run_count_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<i64, DbError> {
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM agent_run \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
            AND status IN ('queued','running','awaiting_approval','paused') \
            AND NOT (status = 'awaiting_approval' \
                     AND (COALESCE(input->>'hold', '') IN ('channel_grant', 'agent_initiated', 'expression_card') \
                          OR COALESCE(deadline_at <= now(), false))) \
            AND NOT EXISTS (SELECT 1 FROM team_ai_task t \
                             WHERE t.workspace_id = agent_run.workspace_id \
                               AND t.run_id = agent_run.id)",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(count)
}

// ---------------------------------------------------------------------------
// eligibility predicates
//
// These read `member`/`agent`/`agent_profile`/`membership` rather than
// `agent_run`, and they live here anyway: "may this agent take a run" and "may
// this human start one" are agent-run preconditions, and the alternative is raw
// SQL in a route handler (which this server allows nowhere).
// ---------------------------------------------------------------------------

/// The agent facts run creation needs (Swift `EligibleWorkAgent`,
/// `AgentRunRoutes.swift:651-709`).
#[derive(Debug, Clone)]
pub struct EligibleAgent {
    /// `agent.model` — the ledger's fallback and the job payload's instruction.
    pub model: String,
    /// `agent.model_source` (#3147) — rides on the work payload as `model_source`.
    pub model_source: ModelSource,
    pub max_run_steps: i32,
    pub max_concurrent_runs: i32,
    /// `agent_profile.paused`, defaulted to `false` when the agent has no
    /// profile row: an agent nobody has configured is not a paused agent.
    pub paused: bool,
    /// A `hosted_agent_connection` row exists for the agent (any status). ADR-0162
    /// 증보 3 D10 (#3515): such an agent takes a work run only through the hosted
    /// conditions below, never through the managed/BYOA delivery selector.
    pub has_hosted_connection: bool,
    /// The agent is `owner_only` and either a subscription agent (no
    /// `uses_owner_key`, #2924) or a personal-key agent that also has a hosted
    /// connection. D10 4: no hosted work run for any `owner_only` agent whatever
    /// its brain — the mention path's `hosted_delivery_disabled` is the same rule,
    /// so the two entrances cannot diverge (#3531 review M1). Kept as its own fact so that
    /// opening the hosted conditions cannot open this boundary (the old single
    /// `hosted_delivery_disabled` boolean merged the two reasons).
    pub owner_only_blocked: bool,
    /// The agent's attached connection (`momo_wire::hosted_attached_sql`) — the same
    /// predicate the mention path reads (`hosted_active_connection_id`).
    /// `None` when there is no connection or it is not attached.
    pub hosted_active_connection_id: Option<Uuid>,
    /// The requesting channel is in the connection's approved set
    /// (`hosted_connection_channel_ids`: approved channels ∪ owner DM ∪ approved
    /// DMs, ADR-0162 증보 2 B5) — one predicate shared with mention delivery.
    pub hosted_channel_approved: bool,
    /// `agent.tool_schema` — the operator's own provider-format function defs
    /// (goal SRV-B5a). Read here so a **work** run carries the same two tool
    /// sources a mention does; before this the work payload had no `tools` key
    /// at all, so an agent that could use a tool when mentioned silently could
    /// not when started from the work surface.
    pub tool_schema: Value,
    /// `agent_profile.enabled_tools` — the names the profile turned on. Raw, for
    /// the same reason the mention path keeps them raw: the intersection with
    /// what a build can run belongs to `momo_agent::tools`, resolved by whichever
    /// worker claims the job.
    pub enabled_tools: Vec<String>,
}

/// [`momo_db::guest::is_guest_in_tx`], for the callers that name the room as well. The room does not
/// change the answer.
pub async fn is_guest_in_channel_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    _channel_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    momo_db::guest::is_guest_in_tx(conn, workspace_id, member_id).await
}

/// Load the agent's run-eligibility facts, or `None` when it may not take a run
/// in this channel at all.
///
/// Membership is part of the query, not a follow-up check, so there is no window
/// between "is it a member" and "create the run". `FOR UPDATE OF a` locks the
/// `agent` row only — that is what serializes two concurrent creates against the
/// same agent's concurrency cap without also locking the member or the channel.
pub async fn load_eligible_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<EligibleAgent>, DbError> {
    let row = sqlx::query(concat!(
        "SELECT a.model, a.model_source, a.max_run_steps, a.max_concurrent_runs, \
                a.tool_schema, ap.enabled_tools, \
                COALESCE(ap.paused, false) AS paused \
                , EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                           WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id) \
                    AS has_hosted_connection, \
                (a.invocation_scope = 'owner_only' \
                 AND (NOT a.uses_owner_key \
                      OR EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                                  WHERE hc.workspace_id = m.workspace_id \
                                    AND hc.agent_member_id = m.id))) \
                    AS owner_only_blocked, \
                (SELECT hc.id FROM hosted_agent_connection hc \
                   JOIN token t ON t.workspace_id = hc.workspace_id \
                                AND t.id = hc.active_token_id \
                  WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id \
                    AND ",
        momo_wire::hosted_attached_sql!(),
        " \
                  ORDER BY hc.id LIMIT 1) AS hosted_active_connection_id, \
                EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                   JOIN token t ON t.workspace_id = hc.workspace_id \
                                AND t.id = hc.active_token_id \
                  WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id \
                    AND ",
        momo_wire::hosted_attached_sql!(),
        " \
                    AND $2 = ANY(hosted_connection_channel_ids(hc.workspace_id, hc.id))) \
                    AS hosted_channel_approved \
           FROM member m \
           JOIN agent a ON a.member_id = m.id AND a.workspace_id = m.workspace_id \
           JOIN membership ms \
             ON ms.workspace_id = m.workspace_id \
            AND ms.channel_id = $2 \
            AND ms.member_id = m.id \
            AND ms.left_at IS NULL \
           LEFT JOIN agent_profile ap \
             ON ap.workspace_id = a.workspace_id AND ap.agent_member_id = a.member_id \
          WHERE m.id = $3 \
            AND m.workspace_id = $1 \
            AND m.kind = 'agent' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
          LIMIT 1 \
          FOR UPDATE OF a",
    ))
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else { return Ok(None) };
    // Both tool columns fail **closed** on anything unexpected: a NULL profile,
    // a non-array value, a non-string entry. The alternative to "no tools" here
    // is "some tool nobody verified", on the surface whose one executable tool
    // is irreversible.
    let enabled_tools: Option<Value> = row.try_get("enabled_tools")?;
    let enabled_tools: Vec<String> = enabled_tools
        .as_ref()
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| entry.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    Ok(Some(EligibleAgent {
        model: row.try_get("model")?,
        model_source: ModelSource::from_column(&row.try_get::<String, _>("model_source")?),
        max_run_steps: row.try_get("max_run_steps")?,
        max_concurrent_runs: row.try_get("max_concurrent_runs")?,
        paused: row.try_get("paused")?,
        has_hosted_connection: row.try_get("has_hosted_connection")?,
        owner_only_blocked: row.try_get("owner_only_blocked")?,
        hosted_active_connection_id: row.try_get("hosted_active_connection_id")?,
        hosted_channel_approved: row.try_get("hosted_channel_approved")?,
        tool_schema: row.try_get("tool_schema")?,
        enabled_tools,
    }))
}

/// Is this member an active **human** member of the channel? (Swift
/// `hasActiveHumanMembership`, :711-735.)
///
/// `kind = 'human'` is the check, not an assumption about the credential: an
/// agent must not be able to start another agent even if it somehow reached this
/// route.
pub async fn is_active_human_channel_member_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    let found: Option<i32> = sqlx::query_scalar(
        "SELECT 1 \
           FROM member m \
           JOIN membership ms \
             ON ms.workspace_id = m.workspace_id \
            AND ms.member_id = m.id \
            AND ms.channel_id = $1 \
            AND ms.left_at IS NULL \
          WHERE m.id = $2 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
          LIMIT 1",
    )
    .bind(channel_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

/// Is this an active agent of the workspace? (Swift `isActiveAgent`,
/// :1438-1461.)
///
/// The gateway's job-claim gate: a deactivated agent's queue stops draining, so
/// revoking an agent stops its work even if a credential leaked.
pub async fn is_active_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let found: Option<i32> = sqlx::query_scalar(
        "SELECT 1 \
           FROM member m \
           JOIN agent a ON a.member_id = m.id AND a.workspace_id = m.workspace_id \
          WHERE m.id = $2 \
            AND m.workspace_id = $1 \
            AND m.kind = 'agent' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
            AND NOT EXISTS ( \
              SELECT 1 FROM team_agent_lifecycle tal \
               WHERE tal.workspace_id = m.workspace_id \
                 AND tal.agent_member_id = m.id \
                 AND tal.archived_at IS NOT NULL \
            ) \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

/// The run facts a gateway callback needs, read on a row it has just locked —
/// Swift `lockGatewayRun` (:1186-1233).
#[derive(Debug, Clone)]
pub struct GatewayRunSnapshot {
    pub agent_member_id: Uuid,
    pub channel_id: Uuid,
    pub status: RunStatus,
    /// The utterance that started this run — `agent_run.trigger_message_id`,
    /// `NULL` for a run nobody said anything to raise (a work run, an operator
    /// start).
    ///
    /// Projected since ADR-0148 because it is what an agent's answer **points
    /// at**: `reply_to_id` on the final message. Read from the locked run row
    /// rather than from the job payload, so the worker and the gateway quote the
    /// same message, and so a resumed run still answers the mention it started
    /// from — `resume_job_payload` carries no trigger, but the run row never
    /// stopped holding one.
    pub trigger_message_id: Option<Uuid>,
    /// The thread root every line this run writes belongs under — its **final answer**, its
    /// cards and tool lines, its refusal and closing lines — or `None` for the channel's main
    /// flow (#4622 for a request made inside a thread, #4646 for a request made at the top
    /// level; ADR-0148 증보 2026-11-05, ADR-0186 증보 v6 R-c).
    ///
    /// The name is the field's first meaning (the thread the trigger was said in) and the value
    /// is now wider: [`answer_place_root`] decides it from facts read in the locked statement,
    /// and it is one of three things.
    ///
    /// * the thread's own root, when the trigger sits inside a thread whose root is still a
    ///   **live top-level message of this run's channel** (the test the REST send applies to a
    ///   reply, `momo_messaging::validate_thread_root_in_tx`, state `Live`);
    /// * **the trigger itself**, when it is a live top-level message of a channel, or of a DM
    ///   with three or more people, or when Cometto was asked to reply in a thread. The
    ///   request becomes the root of a new thread and the answer its first reply;
    /// * `None` — the main flow — for a 1:1 DM (the DM is the work room), for a DM with at most
    ///   two people (#8097: what the agent answers there is what the two are looking at), a run
    ///   with no trigger (a work run), and a trigger or thread root that was deleted since: a
    ///   line a person could not have posted there falls back to where it always went, instead
    ///   of failing the turn.
    ///
    /// The value is made here, in the statement that locks the run, because the lines are
    /// written on the raw spine, whose thread-rollup bump trusts its caller to have validated
    /// the root. Every writer of a final answer (gateway completion, the managed worker's
    /// commit **and** its streamed opening write, the team AI) already reads this row, so the
    /// place is decided in one spot and the paths cannot drift. The streamed opening write
    /// matters most: it is the write that creates the message, and the commit's send is a
    /// dedupe onto it. Writers that hold no snapshot ask [`run_answer_root_in_tx`], which reads
    /// the same facts.
    pub trigger_root_id: Option<Uuid>,
    /// `agent.model` — the ledger's fallback when the adapter reports none.
    pub model: String,
    /// ADR-0134 D2 ledger fallbacks, read on the already-locked row: what the run
    /// requested (`input.routing.effort`) and the agent-tier preference behind it.
    pub requested_effort: Option<String>,
    pub profile_effort_pref: Option<String>,
    /// When the run row was created (`agent_run.created_at`). Used by
    /// pre-publish channel read-grant revocation checks (#7758 · R28).
    pub created_at: DateTime<Utc>,
    /// When the run actually began — `agent_run.started_at`, stamped once by
    /// [`mark_run_started_in_tx`] and never moved after (`COALESCE`).
    ///
    /// Projected since #1454 because it is the **only server-observed** answer to
    /// "how long did this take", which the completion report card prints as its
    /// 성과 단위 (「24분 28초」). Read off the row rather than from any worker's own
    /// clock on purpose: a run can be paused on an approval for an hour, have its
    /// lease taken over by a second worker, or be re-claimed after a restart, and
    /// in every one of those the elapsed a *process* watched is shorter than the
    /// elapsed the *run* took. The card must not report the shorter one.
    ///
    /// `None` only for a run no writer has started yet, which a caller that just
    /// marked it started will not see.
    pub started_at: Option<DateTime<Utc>>,
    /// The **database's** clock at the moment this row was read — Postgres
    /// `now()`, the reading transaction's start.
    ///
    /// Projected beside [`GatewayRunSnapshot::started_at`] on purpose and in the
    /// same statement, because the only honest way to subtract two instants is
    /// to read them from **one clock** (#1454 L-1). `started_at` is written by
    /// the database; measuring it against a worker process's own wall clock
    /// makes every elapsed carry that host's skew against Postgres — inflating
    /// every turn on a host that runs fast and, on one that runs slow, driving
    /// short turns negative so the card silently drops its duration. Neither is
    /// visible to anyone reading the card, which is what makes it worth a column.
    pub observed_at: DateTime<Utc>,
}

/// The facts [`answer_place_root`] decides from: one trigger, its thread, and the conversation it
/// was said in. Everything here is read in one statement ([`ANSWER_PLACE_JOINS`] and
/// [`answer_place_columns`]), so the locking read ([`lock_gateway_run_in_tx`]) and the plain read
/// ([`run_answer_root_in_tx`]) cannot disagree about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnswerPlaceFacts {
    /// `agent_run.trigger_message_id` of a trigger that lives in the run's own channel; `None` for
    /// a run nobody said anything to raise (a work run).
    pub trigger_message_id: Option<Uuid>,
    /// The trigger itself can be a thread root: top-level (no `root_id`) and not deleted — the
    /// test `momo_messaging::validate_thread_root_in_tx` applies, spelled by `deleted_at` **and**
    /// `state`.
    pub trigger_is_live_top_level: bool,
    /// The trigger is a reply (`message.root_id` is set), whether or not that root still stands.
    pub trigger_in_thread: bool,
    /// The root of the thread the trigger is in, when it is still a live top-level message of the
    /// run's channel.
    pub live_thread_root: Option<Uuid>,
    /// The run's channel is a 1:1 DM ([`is_one_to_one_dm`]).
    pub one_to_one_dm: bool,
    /// How many people sit in the run's channel now, when that is a DM ([`momo_db::small_dm`]).
    pub seated_people: Option<i64>,
    /// Cometto accepted an explicit request for a threaded answer on this run only.
    pub reply_in_thread: bool,
}

/// **The one rule** for where a run's lines go (#4646, ADR-0148 증보 2026-11-05, ADR-0186 증보 v6
/// R-c, #8097 ADR-0148 증보 2026-12-28): `Some(root)` = write under that thread root, `None` = the
/// channel's main flow.
///
/// | trigger | root |
/// |---|---|
/// | none (a work run) | `None` |
/// | inside a thread | the thread's root if it still stands, else `None` |
/// | live top-level, Cometto asked to reply in thread (ADR-0148, 2026-12-31) | **the trigger itself** |
/// | top-level in a 1:1 DM | `None` — the DM is the work room |
/// | top-level in a DM with at most two people | `None` — both of them are looking at it |
/// | top-level, live, anywhere else (a channel; a DM with more people) | **the trigger itself** |
/// | top-level but deleted since | `None` |
///
/// A pure function of [`AnswerPlaceFacts`], so the truth table is pinned without a database and
/// each DM exception is a single line to break.
pub fn answer_place_root(facts: &AnswerPlaceFacts) -> Option<Uuid> {
    let trigger = facts.trigger_message_id?;
    if facts.trigger_in_thread {
        return facts.live_thread_root;
    }
    if !facts.reply_in_thread
        && (facts.one_to_one_dm || momo_db::small_dm::holds(facts.seated_people))
    {
        return None;
    }
    facts.trigger_is_live_top_level.then_some(trigger)
}

/// Is this conversation a **1:1 DM**: exactly two seats, and never a group?
///
/// It is not loosened for the DM two people share with an agent (#8097). That one is a conversation of
/// three, and [`answer_place_root`] asks how many people sit in it.
///
/// The rule is written as an exception for the 1:1 DM, not as "DMs": ADR-0221 keeps
/// `channel.kind = 'dm'` for a group DM, so asking the kind alone would leave every group
/// conversation in the main flow. A DM is a group when its `dm_key` starts with `group:`
/// (ADR-0221 D2) or `admitted:` (ADR-0217 — an agent admitted into a human DM, which already
/// exists), or when three or more members are active (ADR-0221 D1's `dm_is_group`). `active_members`
/// counts `membership.left_at IS NULL`, the count ADR-0221 fixes, and is only read for a DM.
///
/// This mirrors ADR-0221 D1 until its SQL function lands; replace the body with that function then.
pub fn is_one_to_one_dm(kind: &str, dm_key: Option<&str>, active_members: Option<i64>) -> bool {
    kind == "dm"
        && !dm_key.is_some_and(|key| key.starts_with("group:") || key.starts_with("admitted:"))
        && active_members.is_some_and(|count| count <= 2)
}

/// The joins that bring [`AnswerPlaceFacts`] into a statement over `agent_run r` (`$1` = workspace).
/// `trig_root` is a **live top-level** message of the run's channel — the same test a person's
/// reply must pass.
const ANSWER_PLACE_JOINS: &str = "\
           LEFT JOIN message trig \
             ON trig.id = r.trigger_message_id \
            AND trig.workspace_id = $1 \
            AND trig.channel_id = r.channel_id \
           LEFT JOIN message trig_root \
             ON trig_root.id = trig.root_id \
            AND trig_root.workspace_id = $1 \
            AND trig_root.channel_id = r.channel_id \
            AND trig_root.root_id IS NULL \
            AND trig_root.deleted_at IS NULL \
            AND trig_root.state::text <> 'deleted' \
           JOIN channel place_ch \
             ON place_ch.id = r.channel_id \
            AND place_ch.workspace_id = $1";

/// The columns [`answer_place_from_row`] reads, over [`ANSWER_PLACE_JOINS`].
fn answer_place_columns() -> String {
    format!(
        "{ANSWER_PLACE_COLUMNS}, \
         CASE WHEN place_ch.kind::text = 'dm' THEN {} END AS place_seated_people",
        momo_db::small_dm::seated_people_sql("$1", "r.channel_id")
    )
}

const ANSWER_PLACE_COLUMNS: &str = "\
                (r.input @> '{\"cometto_reply_in_thread\":true}'::jsonb) AS place_reply_in_thread, \
                trig.id AS place_trigger_id, \
                (trig.id IS NOT NULL AND trig.root_id IS NULL \
                   AND trig.deleted_at IS NULL AND trig.state::text <> 'deleted') AS place_trigger_live_top, \
                (trig.root_id IS NOT NULL) AS place_trigger_in_thread, \
                trig_root.id AS place_live_root, \
                place_ch.kind::text AS place_channel_kind, \
                place_ch.dm_key AS place_dm_key, \
                CASE WHEN place_ch.kind::text = 'dm' THEN ( \
                  SELECT count(*) FROM membership place_ms \
                   WHERE place_ms.workspace_id = $1 \
                     AND place_ms.channel_id = r.channel_id \
                     AND place_ms.left_at IS NULL) END AS place_active_members";

/// Decode the [`answer_place_columns`] of one row.
fn answer_place_from_row(row: &sqlx::postgres::PgRow) -> Result<AnswerPlaceFacts, sqlx::Error> {
    let kind: String = row.try_get("place_channel_kind")?;
    let dm_key: Option<String> = row.try_get("place_dm_key")?;
    let active_members: Option<i64> = row.try_get("place_active_members")?;
    Ok(AnswerPlaceFacts {
        trigger_message_id: row.try_get("place_trigger_id")?,
        trigger_is_live_top_level: row.try_get("place_trigger_live_top")?,
        trigger_in_thread: row.try_get("place_trigger_in_thread")?,
        live_thread_root: row.try_get("place_live_root")?,
        one_to_one_dm: is_one_to_one_dm(&kind, dm_key.as_deref(), active_members),
        seated_people: row.try_get("place_seated_people")?,
        reply_in_thread: row.try_get("place_reply_in_thread")?,
    })
}

/// Record Cometto's choice, never a model-supplied address (ADR-0148, 2026-12-31).
/// The worker verifies the default identity. Serialize with the first post on the run lock,
/// then look for a started answer in a fresh statement, including a streaming placeholder.
/// The final writer checks the place again, so deleting a request keeps the usual fallback.
pub async fn request_cometto_reply_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    cometto: Uuid,
) -> Result<bool, DbError> {
    let sql = format!(
        "SELECT {} FROM agent_run r {ANSWER_PLACE_JOINS} \
         WHERE r.workspace_id = $1 AND r.id = $2 AND r.agent_member_id = $3 \
           AND r.status IN ('queued', 'running') FOR UPDATE OF r",
        answer_place_columns()
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(run_id)
        .bind(cometto)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else { return Ok(false) };
    let place = answer_place_from_row(&row)?;
    if answer_place_root(&place).is_some() {
        return Ok(true);
    }
    if !place.trigger_is_live_top_level {
        return Ok(false);
    }
    let changed = sqlx::query(
        "UPDATE agent_run SET input = input || '{\"cometto_reply_in_thread\":true}'::jsonb \
         WHERE workspace_id = $1 AND id = $2 \
           AND NOT EXISTS (SELECT 1 FROM message WHERE workspace_id = $1 AND run_id = $2 \
                           AND type IN ('text', 'approval_request'))",
    )
    .bind(workspace_id)
    .bind(run_id)
    .execute(&mut *conn)
    .await?;
    Ok(changed.rows_affected() == 1)
}

/// Where `run_id`'s lines belong — [`answer_place_root`] over the facts of a **plain read** (no row
/// lock), for a writer that holds no [`GatewayRunSnapshot`]: the managed worker's tool lines, the
/// team AI's helper card, a hosted expression's approval card.
///
/// `None` also when no such run is in this workspace, which every caller already treats as "main
/// flow". The statement is the locking read's own ([`lock_gateway_run_in_tx`]) minus the lock and
/// the agent-membership gate, so a card written while the agent is mid-removal still lands next to
/// its run's answer rather than in a different room.
pub async fn run_answer_root_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let sql = format!(
        "SELECT {} \
           FROM agent_run r {ANSWER_PLACE_JOINS} \
          WHERE r.id = $2 AND r.workspace_id = $1",
        answer_place_columns()
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(run_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else { return Ok(None) };
    Ok(answer_place_root(&answer_place_from_row(&row)?))
}

/// Is the run over? Asked by whoever is about to publish what a model still says. The answer holds until this transaction
/// ends: a delete of the message behind the run takes the run's row `FOR UPDATE` before it ends it (ADR-0241 D7 ④, #8175),
/// so it waits for the words, or they see that it was there. A run that does not exist is over.
pub async fn run_is_over_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<bool, DbError> {
    let status: Option<String> = sqlx::query_scalar(
        "SELECT status::text FROM agent_run WHERE workspace_id = $1 AND id = $2 FOR KEY SHARE",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(status
        .as_deref()
        .and_then(RunStatus::from_db_label)
        .is_none_or(RunStatus::is_terminal))
}

/// Lock the run and read the gateway's view of it, or `None` when no such run is
/// *callable*.
///
/// `None` covers more than "no row": the joins require the run's agent to still
/// be an **active agent member** and to still be **a member of the run's
/// channel** (`membership … left_at IS NULL`). An agent removed from a channel
/// mid-run therefore cannot post its result into that channel — the 404 is the
/// authorization, and it is re-evaluated at callback time rather than trusted
/// from when the run started.
///
/// `FOR UPDATE OF r` locks only `agent_run`: the joined `member`/`agent` rows are
/// read for facts, and locking them would serialize every concurrent run of the
/// same agent behind one another.
pub async fn lock_gateway_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Option<GatewayRunSnapshot>, DbError> {
    let sql = format!(
        "SELECT r.agent_member_id, r.channel_id, r.status::text AS status_label, \
                r.trigger_message_id, {place}, \
                r.created_at, r.started_at, now() AS observed_at, a.model, \
                r.input->'routing'->>'effort' AS requested_effort, \
                ap.effort_pref AS profile_effort_pref \
           FROM agent_run r \
           JOIN member m \
             ON m.id = r.agent_member_id \
            AND m.workspace_id = $1 \
            AND m.kind = 'agent' \
            AND m.status = 'active' \
           JOIN agent a \
             ON a.member_id = m.id \
            AND a.workspace_id = $1 \
           LEFT JOIN agent_profile ap \
             ON ap.workspace_id = a.workspace_id \
            AND ap.agent_member_id = a.member_id \
           {ANSWER_PLACE_JOINS} \
          WHERE r.id = $2 \
            AND r.workspace_id = $1 \
            AND EXISTS ( \
              SELECT 1 FROM membership ms \
               WHERE ms.workspace_id = $1 \
                 AND ms.channel_id = r.channel_id \
                 AND ms.member_id = r.agent_member_id \
                 AND ms.left_at IS NULL \
            ) \
          FOR UPDATE OF r",
        place = answer_place_columns()
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(run_id)
        .fetch_optional(&mut *conn)
        .await?;

    let Some(row) = row else { return Ok(None) };
    let label: String = row.try_get("status_label")?;
    let status = RunStatus::from_db_label(&label)
        .ok_or_else(|| sqlx::Error::Decode(format!("unknown run_status '{label}'").into()))?;
    let place = answer_place_from_row(&row)?;
    Ok(Some(GatewayRunSnapshot {
        agent_member_id: row.try_get("agent_member_id")?,
        channel_id: row.try_get("channel_id")?,
        status,
        trigger_message_id: row.try_get("trigger_message_id")?,
        trigger_root_id: answer_place_root(&place),
        model: row.try_get("model")?,
        requested_effort: row.try_get("requested_effort")?,
        profile_effort_pref: row.try_get("profile_effort_pref")?,
        created_at: row.try_get("created_at")?,
        started_at: row.try_get("started_at")?,
        observed_at: row.try_get("observed_at")?,
    }))
}

/// The `message.props` key by which a run's **closing line** says which message it
/// answers (ADR-0204 D8, #3929).
///
/// A final answer already points at the request with `reply_to_id` (ADR-0148 rule 6)
/// and the push judgment reads that. The other two lines a run can end on — the
/// approval-expiry result and the stall notice — are written by sweeps and carry no
/// `reply_to_id`, because a quote would add a block to cards that show none today
/// (the clients render `reply_to_id` for every message). They carry this key
/// instead: the same fact, `agent_run.trigger_message_id`, in a place no client
/// renders. `momo_push::judge_targets` reads both, so one rule — "an agent's line that
/// answers a person's message pushes that person" — covers all three.
///
/// It is written by the producers only for a run that has a trigger. A work run has
/// none (it is pushed as `work_run_done`, ADR-0162 증보 3 D14), and the other agent
/// lines that name `props.trigger_message_id` for their own reasons (the hosted-skip
/// notice) deliberately do **not** use this key and stay silent.
pub const PROP_ANSWERS_MESSAGE_ID: &str = "answers_message_id";

/// The utterance that started `run_id` (`agent_run.trigger_message_id`) — `None` for
/// a run nobody said anything to raise (a work run, a welcome) or a run this
/// workspace does not have.
///
/// A plain read, no lock: the sweeps that stamp [`PROP_ANSWERS_MESSAGE_ID`] have just
/// written the run row in the same transaction, and the column never changes after
/// the run is created.
pub async fn run_trigger_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let trigger: Option<Option<Uuid>> = sqlx::query_scalar(
        "SELECT trigger_message_id FROM agent_run WHERE id = $2 AND workspace_id = $1",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(trigger.flatten())
}

/// `queued → running` on the first progress event (Swift :376-389).
///
/// The `WHERE status IN ('queued','running')` guard plus the `CASE` make this
/// idempotent *and* non-regressive: a late event cannot drag a run back out of
/// `awaiting_approval` or a terminal state, and `started_at` is set once
/// (`COALESCE`) so the first event stamps the start, not the last.
pub async fn mark_run_started_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE agent_run \
            SET status = CASE WHEN status = 'queued' THEN 'running'::run_status ELSE status END, \
                started_at = COALESCE(started_at, now()), \
                updated_at = now() \
          WHERE id = $1 \
            AND status IN ('queued','running')",
    )
    .bind(run_id)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() > 0)
}

/// `running → queued` for a turn that had begun, and whose job goes back in line before it asks anybody (ADR-0245
/// CQ6-7): nobody is at work on it. A run in any other state is left as it is.
pub async fn put_run_back_in_line_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE agent_run SET status = 'queued'::run_status, updated_at = now() \
          WHERE workspace_id = $1 AND id = $2 AND status = 'running'",
    )
    .bind(workspace_id)
    .bind(run_id)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() > 0)
}

/// `failed → running` for the attempt that is running **now**, when its job was re-claimed after a
/// transient failure (#4820 C2b 2부).
///
/// Between attempts a run reads `failed` ([`finish_run_in_tx`] with `succeeded = false`, written by the
/// worker's retry path) while its job waits to be claimed again — a mark, not a verdict. An ordinary
/// turn never needs it back: its commit ends the run whatever it read. A turn that **parks** the run
/// (the hosted expression door's card) does, because [`park_run_for_approval_in_tx`] only parks a
/// `running` run. A run a person cancelled, or one that has already succeeded, is not touched, and the
/// error left by the failed attempt is cleared with the status.
pub async fn resume_run_between_attempts_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE agent_run \
            SET status = 'running'::run_status, error = NULL, finished_at = NULL, \
                updated_at = now() \
          WHERE id = $1 AND status = 'failed'",
    )
    .bind(run_id)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() > 0)
}

/// Spend one of the run's steps, atomically, or report that it has none left
/// (B7.2 — the G3 half that has to be a write).
///
/// Swift's gate "consumes one step (`step_count + 1` in the proceed UPDATE), so
/// the cap is actually enforced at runtime" (`LoopGuards.swift:29-32`). Read
/// then write would be a race with the run's other consumers; the predicate is
/// therefore *in* the UPDATE, and its `rows_affected() > 0` **is** the verdict.
///
/// `LEAST(max_steps, $2)` is the same tightening Swift applies
/// (`min(runMaxSteps, MAX_STEPS)`), and it is also what makes this write safe
/// against `agent_run_step_cap_ck` (`001_init.sql:289`, `step_count <=
/// max_steps`): the guard admits only `step_count < max_steps`, so the increment
/// can never produce the row the CHECK would reject — which matters here more
/// than usual, because a CHECK violation inside the agent worker's turn
/// transaction would roll back the reply and the ledger row with it.
///
/// Returns `false` for a run that does not exist, which is the same refusal a
/// spent budget gets: no run, no step.
pub async fn consume_run_step_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
    max_steps_ceiling: i32,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE agent_run \
            SET step_count = step_count + 1, \
                updated_at = now() \
          WHERE id = $1 \
            AND step_count < LEAST(max_steps, $2)",
    )
    .bind(run_id)
    .bind(max_steps_ceiling)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() > 0)
}

/// The terminal transition a completion writes (Swift :970-996).
///
/// Only `succeeded` and `failed` are reachable here — [`completion_status`] maps
/// every gateway-reported status onto one of the two, because a gateway saying
/// "cancelled" is reporting *its* outcome for a run momo never cancelled.
pub async fn finish_run_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
    succeeded: bool,
    output: &Value,
    error: Option<&Value>,
) -> Result<bool, DbError> {
    let workspace_id: Option<Uuid> = sqlx::query_scalar(
        "UPDATE agent_run \
            SET status = CASE WHEN $2 THEN 'succeeded'::run_status ELSE 'failed'::run_status END, \
                output = $3, \
                error = $4, \
                updated_at = now(), \
                finished_at = now() \
          WHERE id = $1 \
         RETURNING workspace_id",
    )
    .bind(run_id)
    .bind(succeeded)
    .bind(output)
    .bind(error)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(workspace_id) = workspace_id {
        crate::team_subscription::settle_turn_on_run_end_in_tx(
            conn,
            workspace_id,
            run_id,
            true,
            None,
        )
        .await?;
        Ok(true)
    } else {
        Ok(false)
    }
}

// ---------------------------------------------------------------------------
// the approval hold (goal SRV-T1)
//
// Before this batch, `agent_run.status` had exactly three writers — the INSERT
// (`queued`), `mark_run_started_in_tx` (`running`) and `finish_run_in_tx`
// (`succeeded`/`failed`). `awaiting_approval`, `paused`, `cancelled` and
// `timed_out` were reachable in the enum and unreachable in the database. The
// three statements below are the missing transitions, and they are separate
// statements rather than parameters on the existing ones for one reason:
// `mark_run_started_in_tx`'s `WHERE status IN ('queued','running')` guard is
// what stops a late progress event from dragging a run back OUT of an approval
// hold, and widening it to serve a resume would have destroyed that guard.
// ---------------------------------------------------------------------------

/// `running` → `awaiting_approval`, with the deadline that bounds the hold.
///
/// The guard is `status = 'running'`: only the turn that is executing may park
/// itself. A job re-claimed after a lease takeover finds the run already parked
/// and gets `false`, which is what keeps a retried turn from raising a second
/// approval for the same tool call.
///
/// `deadline_at` is written here and nowhere else. `001_init.sql:284` declared
/// the column "for timed_out" and nothing had ever written it; an approval hold
/// is precisely the state that needs one, because
/// [`live_run_count_in_tx`] counts `awaiting_approval` against
/// `agent.max_concurrent_runs` — which **defaults to 1**. Without a deadline the
/// first unanswered approval silences the agent permanently.
pub async fn park_run_for_approval_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
    deadline_at: DateTime<Utc>,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE agent_run \
            SET status = 'awaiting_approval'::run_status, \
                deadline_at = $2, \
                updated_at = now() \
          WHERE id = $1 \
            AND status = 'running'",
    )
    .bind(run_id)
    .bind(deadline_at)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() > 0)
}

/// `agent_run.input.hold` of a run whose turn is **finished** and whose hosted expression card waits for
/// a person (ADR-0218 §22 R11, #8136). Approving stores the picture and ends the run in the same
/// transaction; declining and lapsing end it too. No job ever follows, so the run holds neither the
/// agent's concurrency slot ([`live_run_count_in_tx`]) nor its requester's turn on a team subscription
/// (the claim gates of `momo_outbox`, `team_subscription::recheck_and_acquire_team_subscription_turn_in_tx`).
/// Any other parked run resumes with work to do and keeps holding both.
pub const RUN_HOLD_EXPRESSION_CARD: &str = "expression_card";

/// [`park_run_for_approval_in_tx`] for a turn that is over: the same guard and the same deadline, plus
/// the mark that says nothing resumes behind this card.
pub async fn park_finished_run_on_expression_card_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
    deadline_at: DateTime<Utc>,
) -> Result<bool, DbError> {
    if !park_run_for_approval_in_tx(conn, run_id, deadline_at).await? {
        return Ok(false);
    }
    sqlx::query("UPDATE agent_run SET input = input || jsonb_build_object($2::text, $3::text) WHERE id = $1")
        .bind(run_id)
        .bind(crate::in_place_grant::RUN_HOLD_KEY)
        .bind(RUN_HOLD_EXPRESSION_CARD)
        .execute(&mut *conn)
        .await?;
    Ok(true)
}

/// `awaiting_approval` → `queued` (Swift `enqueueResume` :704-714).
///
/// Swift clears `error` and `finished_at`; this also clears `deadline_at`,
/// because the hold that deadline bounded is over and leaving it set would make
/// the run look overdue to any future reader of that column.
///
/// The `status = 'awaiting_approval'` guard is what makes a replayed decision
/// safe: the second one finds the run already requeued (or already finished) and
/// changes nothing, so an approval cannot resurrect a run that has since been
/// rejected, expired or cancelled.
pub async fn requeue_run_from_approval_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE agent_run \
            SET status = 'queued'::run_status, \
                error = NULL, \
                finished_at = NULL, \
                deadline_at = NULL, \
                updated_at = now() \
          WHERE id = $1 \
            AND status = 'awaiting_approval'",
    )
    .bind(run_id)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() > 0)
}

/// End a parked run without a completion — a rejection (`cancelled`, Swift
/// `cancelRunAndAppendToolResult` :822-836) or an expiry (`timed_out`, Swift
/// `recordExpiredClick` :930-943).
///
/// This is the statement that **releases the concurrency gate**: the run leaves
/// `RunStatus::LIVE`, so `live_run_count_in_tx` stops counting it and the agent
/// can take work again. Guarded on `awaiting_approval` so it can only ever end a
/// run that is actually parked.
///
/// `finish_run_in_tx` cannot serve this: it writes only `succeeded`/`failed` and
/// carries no status guard at all.
pub async fn end_parked_run_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
    status: RunStatus,
    error: &Value,
) -> Result<bool, DbError> {
    debug_assert!(
        matches!(status, RunStatus::Cancelled | RunStatus::TimedOut),
        "an approval hold ends as cancelled (rejected) or timed_out (expired)"
    );
    let updated = sqlx::query(
        "UPDATE agent_run \
            SET status = $2::run_status, \
                error = $3, \
                deadline_at = NULL, \
                updated_at = now(), \
                finished_at = now() \
          WHERE id = $1 \
            AND status = 'awaiting_approval'",
    )
    .bind(run_id)
    .bind(status.as_db_label())
    .bind(error)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() > 0)
}

/// End a run the stall sweep found abandoned (ADR-0200 D1-4): `timed_out` with a closed
/// code (`lease_abandoned` / `unclaimed_expired` / `woken_not_collected`). Guarded on `queued`/`running` so it can
/// only end a run that is actually live and not parked on a human (an `awaiting_approval`
/// run is the approval sweep's, with its own deadline). Returns whether it ended one.
pub async fn end_stalled_run_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
    code: &str,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE agent_run \
            SET status = 'timed_out'::run_status, \
                error = jsonb_build_object('code', $2::text), \
                deadline_at = NULL, \
                updated_at = now(), \
                finished_at = now() \
          WHERE id = $1 \
            AND status IN ('queued', 'running')",
    )
    .bind(run_id)
    .bind(code)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() > 0)
}

/// End a parked run **with** a completion — ADR-0186 D2's approve arm.
///
/// The third member of the family, and it exists for the reason the other two
/// do: the guard is the contract. A workspace action is executed by the decision
/// transaction itself, so the run it was proposed from ends `succeeded` right
/// there, carrying `{actionId, ref}` as its output — and it must only be able to
/// end a run that is genuinely still parked.
///
/// [`finish_run_in_tx`] cannot serve this: it carries **no status guard at all**
/// (`WHERE id = $1`), so a run a human had already stopped, or one the expiry
/// sweep had already timed out, would be dragged back to `succeeded` by a
/// decision that arrived a moment later.
///
/// `false` is not "nothing to do" here, and callers must not treat it as such:
/// unlike [`crate::requeue_run_from_approval_in_tx`] — where a lost race merely
/// means no job is enqueued — this statement runs **after** the action has
/// already been executed in the same transaction. A `false` therefore means a
/// real invite was minted for a run that is no longer waiting for it, and the
/// only honest answer is to roll the whole decision back.
pub async fn succeed_parked_run_in_tx(
    conn: &mut PgConnection,
    run_id: Uuid,
    output: &Value,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE agent_run \
            SET status = 'succeeded'::run_status, \
                output = $2, \
                error = NULL, \
                deadline_at = NULL, \
                updated_at = now(), \
                finished_at = now() \
          WHERE id = $1 \
            AND status = 'awaiting_approval'",
    )
    .bind(run_id)
    .bind(output)
    .execute(&mut *conn)
    .await?;
    Ok(updated.rows_affected() > 0)
}

// ---------------------------------------------------------------------------
// the human stop (goal SRV-C2 — ADR-0132 휴먼 정지권)
//
// The transitions above all belong to the machine: a gateway reports, an
// approval resolves, a deadline passes. This one belongs to a person, and that
// is why its authorization is different from every other write in this module —
// **any active member of the run's channel** may stop it, not the agent's owner
// and not a workspace admin. Being in the room is the right to stop what is
// happening in the room.
//
// `cancel_run_in_tx` is a separate statement from `end_parked_run_in_tx` for the
// same reason that one is separate from `finish_run_in_tx`: the guard is the
// contract. `end_parked_run_in_tx` may only end a run that is parked on an
// approval; a human stop must reach a run that is `queued`, `running`, parked,
// or `paused`, and widening the approval statement to serve it would have
// removed the guard that keeps a rejection from ending a run nobody parked.
// ---------------------------------------------------------------------------

/// The locked run row a cancel decides on — Swift's `SELECT … FOR UPDATE`
/// (`AgentRunRoutes.swift:441-464`).
#[derive(Debug, Clone)]
pub struct CancellableRun {
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
    pub status: RunStatus,
    /// Swift's `can_cancel`: is the caller an active member of the run's
    /// channel (`membership … left_at IS NULL`)?
    ///
    /// Read in the **same statement** as the row lock rather than as a
    /// follow-up, so a membership that ends between the two cannot be the
    /// difference between a refusal and a cancellation. `member.kind` is not
    /// checked here and Swift does not check it either: the route already
    /// requires a human principal, and repeating the test in SQL would suggest
    /// this predicate is the human gate when it is the *room* gate.
    pub caller_is_channel_member: bool,
    /// The run has an **active** `team_ai_task` row (ADR-0201 증보 v3 B5, #4967/#5029): a task of
    /// the team AI that is still going on. Read in the same statement as the row lock, like the
    /// membership above ([`CancellableRun::is_stoppable`]).
    pub task_active: bool,
}

impl CancellableRun {
    /// May a person's stop act on this run? [`RunStatus::is_cancellable`] — and one more case:
    /// a run that reads `failed` **while its task is still active**. `failed` is not the end of a
    /// task that goes on (its next attempt turns the run `running` again), so a stop is taken
    /// instead of answering "already failed" (#5029). Every other status keeps its contract: a
    /// `failed` run with no task, or whose task has ended, a `succeeded` or `timed_out` run —
    /// whatever a stray active row says — are still refused.
    pub fn is_stoppable(&self) -> bool {
        self.status.is_cancellable() || (self.status == RunStatus::Failed && self.task_active)
    }
}

/// Lock the run for a cancel and read the two facts the decision needs.
///
/// The row lock on `agent_run` is what serializes two people tapping 중지 at
/// once: the second waits, then reads `status = 'cancelled'` and takes the
/// idempotent path instead of writing a second system line. `FOR NO KEY UPDATE`,
/// because a stop does not touch the key: a message that joins this turn names the
/// run on its audit row, and holds the channel's counter while it does (ADR-0245
/// CQ2-7).
///
/// `None` is "no such run **in this tenant**" — the workspace predicate is in
/// the statement beside RLS, so another tenant's run id is a 404 rather than a
/// 403 that would confirm it exists.
pub async fn lock_run_for_cancel_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    member_id: Uuid,
) -> Result<Option<CancellableRun>, DbError> {
    let row = sqlx::query(
        "SELECT r.channel_id, r.agent_member_id, r.status::text AS status_label, \
                EXISTS ( \
                  SELECT 1 FROM membership ms \
                   WHERE ms.workspace_id = $1 \
                     AND ms.channel_id = r.channel_id \
                     AND ms.member_id = $3 \
                     AND ms.left_at IS NULL \
                ) AS can_cancel, \
                EXISTS ( \
                  SELECT 1 FROM team_ai_task t \
                   WHERE t.workspace_id = $1 \
                     AND t.run_id = r.id \
                     AND t.state = 'active' \
                ) AS task_active \
           FROM agent_run r \
          WHERE r.workspace_id = $1 AND r.id = $2 \
          FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else { return Ok(None) };
    let label: String = row.try_get("status_label")?;
    let status = RunStatus::from_db_label(&label)
        .ok_or_else(|| sqlx::Error::Decode(format!("unknown run_status '{label}'").into()))?;
    Ok(Some(CancellableRun {
        channel_id: row.try_get("channel_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        status,
        caller_is_channel_member: row.try_get("can_cancel")?,
        task_active: row.try_get("task_active")?,
    }))
}

/// `queued|running|awaiting_approval|paused` → `cancelled` (Swift :489-503), and a `failed` run
/// whose team-AI task is still active (#5029, [`CancellableRun::is_stoppable`]).
///
/// The status guard is in the `WHERE` even though the caller has already read it
/// under the row lock: the lock makes the read authoritative, and the predicate
/// makes the *statement* safe to call from anywhere. The `failed` arm carries its own
/// condition (an active `team_ai_task` row of this very run) for the same reason: a `failed`
/// run with no task, or with an ended one, stays out of this statement. `deadline_at` is cleared
/// like [`end_parked_run_in_tx`] does — a cancelled run is not overdue, it is
/// over — which is one column more than Swift writes and cannot change any
/// answer, since nothing reads `deadline_at` on a terminal run.
///
/// Returns `false` when the run had already left the cancellable set, which the
/// caller must treat as "somebody else ended it", never as a failure.
pub async fn cancel_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    error: &Value,
) -> Result<bool, DbError> {
    let updated = sqlx::query(
        "UPDATE agent_run \
            SET status = 'cancelled'::run_status, \
                error = $3, \
                deadline_at = NULL, \
                updated_at = now(), \
                finished_at = now() \
          WHERE workspace_id = $1 \
            AND id = $2 \
            AND (status IN ('queued','running','awaiting_approval','paused') \
                 OR (status = 'failed' \
                     AND EXISTS (SELECT 1 FROM team_ai_task t \
                                  WHERE t.workspace_id = agent_run.workspace_id \
                                    AND t.run_id = agent_run.id \
                                    AND t.state = 'active')))",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(error)
    .execute(&mut *conn)
    .await?;
    let cancelled = updated.rows_affected() > 0;
    if cancelled {
        // ADR-0201 증보 v3 B5-8 (#4967): a stop ends the run's task in the same transaction — its
        // plan and note go with it, and no step job is left with anything to continue (the cancel
        // route retires the pending one). A run that is not in task mode has no row: a no-op.
        crate::team_ai_task::end_in_tx(
            conn,
            workspace_id,
            run_id,
            crate::team_ai_task::END_CANCELLED,
        )
        .await?;
        crate::team_subscription::settle_turn_on_run_end_in_tx(
            conn,
            workspace_id,
            run_id,
            false,
            error.get("code").and_then(Value::as_str),
        )
        .await?;
    }
    Ok(cancelled)
}

/// The `work_session` ids this run's `work_control` records touched — Swift's
/// `audit_log ⋈ work_control` join (:468-486).
///
/// It reads two tables this crate does not own, for the same reason the
/// eligibility predicates above read `member`/`membership`: the alternative is
/// raw SQL in a route handler, which this server allows nowhere. Nothing here
/// writes, and neither table has a second copy of this statement.
///
/// **What the answer means today (runtime-unverified):** `work_control` is not
/// ported to this server — no Rust path writes a row — so the list is empty in
/// practice and the response's `workSessionsTerminated: false` is the literal
/// truth rather than a promise deferred. The query is ported verbatim anyway so
/// that the field starts telling the truth the moment the work-control dispatch
/// lands, instead of being a stub someone has to remember to fill in.
pub async fn linked_work_session_ids_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT wc.session_id \
           FROM audit_log al \
           JOIN work_control wc \
             ON wc.workspace_id = al.workspace_id \
            AND wc.id = al.target_id \
            AND al.target_type = 'work_control' \
          WHERE al.workspace_id = $1 \
            AND al.run_id = $2 \
            AND wc.session_id IS NOT NULL \
          ORDER BY wc.session_id",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(ids)
}

// ---------------------------------------------------------------------------
// the control-window hold (ADR-0004 증보 3 D6 — 「사용자 개입 대기」)
//
// LIVE-3 (#1424) opened the boundary and wrote the ledger for it: while a person
// holds a live session's keyboard, `display_control_window` stands and the two
// gates in `momo_t3::work_control` refuse the agent that session. What LIVE-3
// deliberately did **not** write is the other half of 증보 3 D6 — 「정지되는
// 것은 에이전트 런 층 … 토큰 소진 0」. `RunStatus::Paused` was reachable in the
// enum, counted by [`RunStatus::LIVE`], held by [`RunStatus::is_approval_held`]
// and stoppable by [`RunStatus::is_cancellable`]; nothing anywhere wrote it.
//
// These two statements are that writer, and they are a **pair**: the same
// relation decides who is parked and who is resumed, and both guards are exact
// so either may be replayed. Everything they touch about `Paused` was already
// true before this batch — that is the point. Parking a run does not teach the
// gateway a new refusal, it walks the run into the refusal the gateway has
// always had for a held run (`agent_gateway`:345, :567), which is what makes
// 「토큰 소진 0」 a property of the ledger rather than a promise: a parked run
// cannot record a progress event, cannot complete, and therefore cannot write a
// `usage_ledger` row.
//
// ## What is NOT parked, and why each absence is deliberate
//
// * `awaiting_approval` — that hold belongs to a human decision and its resume
//   is `requeue_run_from_approval_in_tx`, guarded on `awaiting_approval`.
//   Parking it would move the run out from under that guard and a later
//   approval would silently do nothing. 증보 3 does not get to break the
//   approval contract to enforce its own.
// * `queued` — a run that has not started is spending nothing, which is the
//   subject of D6. It is also the status a resume restores *to* in the approval
//   path, so parking it would need a column remembering which live status to
//   put back, and `agent_run` has none. What protects the session from a queued
//   run that starts mid-window is the pair of gates LIVE-3 landed, neither of
//   which reads the run's status at all.
// * anything terminal — there is nothing to hold.
// ---------------------------------------------------------------------------

/// The one relation that joins a run to the work sessions it drives.
///
/// It is [`linked_work_session_ids_in_tx`]'s join read the other way round —
/// same tables, same predicate, one place — because "which sessions did this run
/// touch" and "which runs touched this session" are one fact and must not become
/// two statements that agree today. `audit_log.run_id` is written by
/// `routes::work_controls::create` on every control an agent requests, so this
/// is the ledger's own record of the reach 증보 3 D3 is about, not an inference
/// from membership or ownership.
///
/// `$1` is the workspace. The caller appends its own session clause.
const RUN_DRIVES_SESSION: &str = "\
    SELECT DISTINCT al.run_id, wc.session_id \
       FROM audit_log al \
       JOIN work_control wc \
         ON wc.workspace_id = al.workspace_id \
        AND wc.id = al.target_id \
      WHERE al.workspace_id = $1 \
        AND al.target_type = 'work_control' \
        AND al.run_id IS NOT NULL \
        AND wc.session_id IS NOT NULL";

/// Take `FOR UPDATE` on every run this session's control window can move, and
/// hold it to the end of the caller's transaction.
///
/// ## The hole this closes
///
/// A run may drive more than one session (that is the whole reason the resume
/// below asks its second question), and two sessions are two *different* rows
/// for every lock this area already takes: `lock_attach_target_in_tx` serializes
/// window work **within one session**, and nothing serialized window work on
/// session A against window work on session B. The two statements below both
/// decide from a `display_control_window` read, and under READ COMMITTED that
/// read sees only *committed* windows — so two transactions on two sessions of
/// one run could each decide against a world the other was in the middle of
/// changing:
///
/// 1. **a live window with a running run.** B's `open` + park is in flight and
///    uncommitted; the park moves nothing because the run is already `paused`
///    under A's window, so before this lock it took no lock at all and simply
///    passed through. A's return (or its lapse sweep) then resumes: its `held`
///    subquery cannot see B's uncommitted window, so the run goes back to
///    `running` while somebody is typing into B. That is the gateway hold
///    coming off mid-keyboard — ADR-0004 증보 3 D6's 토큰 소진 0 broken by an
///    interleaving, not by a missing statement.
/// 2. **a permanently parked run.** A and B close at the same time; each
///    resume sees the *other* window still open (the other close is
///    uncommitted) and skips. Both windows end, the run stays `paused`, and
///    there is no path back: the sweep only looks at open windows, and a
///    replayed close finds nothing to close. The agent is silent forever.
///
/// The lock is what makes those two orderings impossible. Whichever transaction
/// takes it first finishes its window write and its run write together; the
/// second one waits, and the statement it runs *after* waiting takes a fresh
/// snapshot that contains the first one's window. Both interleavings then land
/// on the same answer they would have if the two had been run one after the
/// other, which is the definition being asked for.
///
/// ## Why it is a separate statement, and status-blind
///
/// **Separate** because a `FOR UPDATE` inside the park/resume statement itself
/// would share that statement's snapshot: the waiter would re-check the locked
/// row and then judge `held` against the snapshot it took *before* blocking —
/// exactly the stale read this is here to prevent. Only a lock taken in its own
/// statement gives the next statement a snapshot from after the wait.
///
/// **Status-blind** because the lock set has to be a function of the ledger
/// relation and not of a status that is itself racing. Case (1) above is a park
/// that moves **no rows** — an already-`paused` run — so a lock narrowed to what
/// the caller intends to update would lock nothing in precisely the case that
/// needs it most.
///
/// ## Lock order (the contract every caller of the pair keeps)
///
/// > `work_session`/`work_host` → `display_control_window` → `agent_run`
///
/// * `issue_in_tx` — session lock, lapsed-window close, then park/resume.
/// * `return_control_in_tx` — session lock, close, then resume.
/// * `work_controls::create_in_tx` — lapsed-window close, then resume (it holds
///   no session lock; it does not need one, because the run lock is what
///   serializes the resume and the window close is its own row lock).
/// * `work_sessions`' end/resume paths — session lock, close, then resume.
/// * `momo-notifier`'s `settle_lapsed_in_tx` — window close (`FOR UPDATE SKIP
///   LOCKED`, so it never waits on a window), then resume.
///
/// Every one of them closes or opens the window **before** it reaches this
/// lock, which is what makes the waiter's fresh snapshot contain the fact it
/// has to see. `ORDER BY r.id` orders the rows *within* one lock set, so two
/// sessions whose driver runs overlap cannot deadlock against each other.
///
/// The one residual is the notifier sweep, which settles several windows —
/// several lock sets — in one transaction and could in principle cross with
/// another sweep replica taking two sets in the opposite order. PostgreSQL
/// aborts one of them, `sweep_lapsed_control_windows` logs it per workspace and
/// the next tick retries an unchanged state, so the cost is one late resume
/// rather than a lost one.
async fn lock_driver_runs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(&format!(
        "WITH driver AS ({RUN_DRIVES_SESSION} AND wc.session_id = $2) \
         SELECT r.id \
           FROM agent_run r \
           JOIN driver d \
             ON d.run_id = r.id \
          WHERE r.workspace_id = $1 \
          ORDER BY r.id \
            FOR UPDATE OF r"
    ))
    .bind(workspace_id)
    .bind(session_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(())
}

/// A run this batch moved, in the shape a caller needs to announce it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParkedRun {
    pub run_id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
}

fn decode_parked(row: &sqlx::postgres::PgRow) -> Result<ParkedRun, sqlx::Error> {
    Ok(ParkedRun {
        run_id: row.try_get("id")?,
        channel_id: row.try_get("channel_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
    })
}

/// `running` → `paused` for every run driving this session — the writer ADR-0004
/// 증보 3 D6 asks for, called in the same transaction as the window that causes
/// it.
///
/// Idempotent by its guard: a re-take that rebinds a standing window (the client
/// retry `open_control_window_in_tx` is built for) finds the runs already
/// `paused` and moves nothing, so 「정지 시각」 stays the one the window row
/// carries.
///
/// `deadline_at` is deliberately **not** written, which is the one place this
/// hold differs from the approval hold and the difference is the argument:
/// `park_run_for_approval_in_tx` sets a deadline because an approval nobody
/// answers would otherwise silence the agent forever. A control window cannot do
/// that — it carries its own 90-second lease, renewed only while a producer
/// keeps saying the stream is up, and the lapse of that lease is what resumes
/// the run. A second clock here would either fight the lease or resume the agent
/// mid-login, which is the failure 증보 3 D3 exists to prevent.
///
/// Takes `lock_driver_runs_in_tx` first, **including on the idempotent path
/// where it will move nothing**: a re-take whose runs are already `paused` is
/// case (1) in that function's docs, and a park that passed through unlocked is
/// what let a concurrent resume on another session of the same run hand the
/// agent back its reach into the screen this window stands on.
pub async fn park_runs_for_control_window_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<Vec<ParkedRun>, DbError> {
    lock_driver_runs_in_tx(conn, workspace_id, session_id).await?;
    let rows = sqlx::query(&format!(
        "WITH driver AS ({RUN_DRIVES_SESSION} AND wc.session_id = $2) \
         UPDATE agent_run r \
            SET status = 'paused'::run_status, \
                updated_at = now() \
           FROM driver d \
          WHERE r.workspace_id = $1 \
            AND r.id = d.run_id \
            AND r.status = 'running' \
        RETURNING r.id, r.channel_id, r.agent_member_id"
    ))
    .bind(workspace_id)
    .bind(session_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(decode_parked)
        .collect::<Result<Vec<_>, _>>()
        .map_err(DbError::from)
}

/// `paused` → `running` for every run this session's closing window was holding.
///
/// The inverse of [`park_runs_for_control_window_in_tx`], and `running` rather
/// than `queued` because it is the exact status the park took away: the turn was
/// in flight, its gateway was refused for the duration, and 「사용자 개입 완료」
/// means it may speak again — not that it must be scheduled afresh. Resuming to
/// `queued` would also be indistinguishable from a run that had never started,
/// which is a different fact.
///
/// ## The second window clause, and the bug it exists to prevent
///
/// A run may drive more than one session. Closing one window while another still
/// stands must not resume it — that would hand the agent back its reach into a
/// screen somebody is still typing into, by the door of a session they finished
/// with. So the resume asks the question the park never had to: is any window
/// this run is held by still open? A run held by two windows is resumed by the
/// second close, not the first.
///
/// Idempotent both ways. A replayed close finds the runs already `running` and
/// changes nothing; a run that was cancelled while parked
/// ([`RunStatus::is_cancellable`] admits `paused`, and `cancel_run_in_tx` names
/// it) is left terminal, because `status = 'paused'` no longer matches. A close
/// must never resurrect a run a human stopped.
///
/// The second window clause is a **read of another transaction's writes**, which
/// is why this takes `lock_driver_runs_in_tx` first: the clause is only as
/// good as the snapshot it runs on, and every caller closes its own window
/// before reaching this, so the waiter's post-lock snapshot carries the close
/// the winner just committed. Without that, two closes racing each see the
/// other's window standing and skip — the permanent `paused` in case (2) of
/// that function's docs.
pub async fn resume_runs_from_control_window_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<Vec<ParkedRun>, DbError> {
    lock_driver_runs_in_tx(conn, workspace_id, session_id).await?;
    let rows = sqlx::query(&format!(
        "WITH driver AS ({RUN_DRIVES_SESSION} AND wc.session_id = $2), \
              held AS ( \
                SELECT DISTINCT l.run_id \
                  FROM ({RUN_DRIVES_SESSION}) l \
                  JOIN display_control_window w \
                    ON w.workspace_id = $1 \
                   AND w.work_session_id = l.session_id \
                   AND w.ended_at IS NULL \
                   AND w.lease_expires_at > clock_timestamp() \
              ) \
         UPDATE agent_run r \
            SET status = 'running'::run_status, \
                updated_at = now() \
           FROM driver d \
          WHERE r.workspace_id = $1 \
            AND r.id = d.run_id \
            AND r.status = 'paused' \
            AND NOT EXISTS (SELECT 1 FROM held h WHERE h.run_id = r.id) \
        RETURNING r.id, r.channel_id, r.agent_member_id"
    ))
    .bind(workspace_id)
    .bind(session_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(decode_parked)
        .collect::<Result<Vec<_>, _>>()
        .map_err(DbError::from)
}

/// Why a gateway completion was refused, or the status it resolved to — Swift
/// `normalizedCompletionStatus` (:1476-1495).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum CompletionStatusError {
    /// 400 — `status: "succeeded"` together with a non-empty `error`. The two
    /// halves contradict each other, and guessing which one is true would either
    /// bill a failure as a success or lose the error.
    #[error("successful completion cannot include an error")]
    SuccessWithError,
    #[error("unknown gateway completion status")]
    Unknown,
}

/// Resolve the reported `(status, error)` pair to `succeeded` (`true`) or
/// `failed` (`false`).
///
/// The table is Swift's verbatim, including the two conveniences an adapter
/// relies on: an **omitted** status means "succeeded unless you sent an error",
/// and `cancelled`/`timed_out` reported *by the gateway* land on `failed` —
/// momo's own `cancelled` is a human act recorded elsewhere, so a gateway must
/// not be able to write it here.
pub fn completion_status(
    raw: Option<&str>,
    error: Option<&str>,
) -> Result<bool, CompletionStatusError> {
    let has_error = error.map(|value| !value.trim().is_empty()).unwrap_or(false);
    let status = raw.map(|value| value.trim().to_ascii_lowercase());
    match status.as_deref() {
        None | Some("") => Ok(!has_error),
        Some("failed" | "error" | "cancelled" | "timed_out") => Ok(false),
        Some("succeeded" | "success" | "done") => {
            if has_error {
                Err(CompletionStatusError::SuccessWithError)
            } else {
                Ok(true)
            }
        }
        Some(_) => Err(CompletionStatusError::Unknown),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(
        in_thread: bool,
        live_top: bool,
        live_root: Option<Uuid>,
        one_to_one: bool,
        trigger: Option<Uuid>,
    ) -> AnswerPlaceFacts {
        AnswerPlaceFacts {
            trigger_message_id: trigger,
            trigger_is_live_top_level: live_top,
            trigger_in_thread: in_thread,
            live_thread_root: live_root,
            one_to_one_dm: one_to_one,
            seated_people: None,
            reply_in_thread: false,
        }
    }

    /// [`facts`] of a DM that is no 1:1, where `people` sit.
    fn in_a_dm_of(people: i64, place: AnswerPlaceFacts) -> AnswerPlaceFacts {
        AnswerPlaceFacts {
            seated_people: Some(people),
            ..place
        }
    }

    #[test]
    fn cometto_reply_in_thread_cannot_revive_or_nest_a_thread() {
        let trigger = Uuid::from_u128(1);
        let root = Uuid::from_u128(2);
        let requested = |place| {
            answer_place_root(&AnswerPlaceFacts {
                reply_in_thread: true,
                ..place
            })
        };
        assert_eq!(
            requested(facts(false, true, None, true, Some(trigger))),
            Some(trigger)
        );
        assert_eq!(
            requested(in_a_dm_of(
                2,
                facts(false, true, None, false, Some(trigger))
            )),
            Some(trigger)
        );
        assert_eq!(
            requested(facts(false, false, None, true, Some(trigger))),
            None
        );
        assert_eq!(
            requested(facts(true, false, Some(root), true, Some(trigger))),
            Some(root)
        );
        assert_eq!(
            requested(facts(true, false, None, true, Some(trigger))),
            None
        );
        assert_eq!(requested(facts(false, false, None, false, None)), None);
    }

    /// #4646 — the whole place rule as a truth table. Each row is a behaviour somebody could
    /// relax by accident: the DM exception, the live-trigger test, the "root is gone" fallback.
    #[test]
    fn the_place_rule_is_the_adr_table() {
        let trigger = Uuid::from_u128(1);
        let root = Uuid::from_u128(2);
        // a channel's top level: the request is the root of a new thread
        assert_eq!(
            answer_place_root(&facts(false, true, None, false, Some(trigger))),
            Some(trigger)
        );
        // a DM that is no 1:1 goes by how many people sit in it (#8097): two at most, main flow
        for people in [1, 2] {
            let small = in_a_dm_of(people, facts(false, true, None, false, Some(trigger)));
            assert_eq!(answer_place_root(&small), None, "{people}");
        }
        // three and more: a thread, like a channel
        let three = in_a_dm_of(3, facts(false, true, None, false, Some(trigger)));
        assert_eq!(answer_place_root(&three), Some(trigger));
        // asked inside a thread there, however few they are: that thread
        let inside = in_a_dm_of(2, facts(true, false, Some(root), false, Some(trigger)));
        assert_eq!(answer_place_root(&inside), Some(root));
        // a 1:1 DM: the DM is the work room, main flow
        assert_eq!(
            answer_place_root(&facts(false, true, None, true, Some(trigger))),
            None
        );
        // inside a thread that still stands: that thread, in a channel and in a DM alike
        assert_eq!(
            answer_place_root(&facts(true, false, Some(root), false, Some(trigger))),
            Some(root)
        );
        assert_eq!(
            answer_place_root(&facts(true, false, Some(root), true, Some(trigger))),
            Some(root)
        );
        // inside a thread whose root was deleted since: main flow, never the trigger
        assert_eq!(
            answer_place_root(&facts(true, false, None, false, Some(trigger))),
            None
        );
        // a top-level trigger deleted since: nothing a person could reply under
        assert_eq!(
            answer_place_root(&facts(false, false, None, false, Some(trigger))),
            None
        );
        // no trigger (a work run): nothing to belong to
        assert_eq!(
            answer_place_root(&facts(false, false, None, false, None)),
            None
        );
    }

    /// #4646 — what a 1:1 DM is. A group DM keeps `kind = 'dm'` (ADR-0221 D1, ADR-0217), so the kind
    /// alone must not decide it; and a DM two people share with an agent is none (#8097).
    #[test]
    fn only_a_one_to_one_dm_is_the_exception() {
        assert!(is_one_to_one_dm("dm", Some("9f2c"), Some(2)));
        assert!(is_one_to_one_dm("dm", Some("9f2c"), Some(1)));
        // an agent admitted into a human DM (ADR-0217) — three members and its own key
        assert!(!is_one_to_one_dm("dm", Some("admitted:01a1"), Some(3)));
        // ADR-0221's group, and the shapes it can shrink to
        assert!(!is_one_to_one_dm("dm", Some("group:01a1"), Some(3)));
        assert!(!is_one_to_one_dm("dm", Some("group:01a1"), Some(2)));
        assert!(!is_one_to_one_dm("dm", Some("9f2c"), Some(3)));
        // channels are never the exception
        assert!(!is_one_to_one_dm("public", None, None));
        assert!(!is_one_to_one_dm("private", None, None));
        // an unread member count is not a reason to call it 1:1
        assert!(!is_one_to_one_dm("dm", Some("9f2c"), None));
    }

    #[test]
    fn every_run_status_label_round_trips() {
        for status in [
            RunStatus::Queued,
            RunStatus::Running,
            RunStatus::AwaitingApproval,
            RunStatus::Paused,
            RunStatus::Succeeded,
            RunStatus::Failed,
            RunStatus::Cancelled,
            RunStatus::TimedOut,
        ] {
            assert_eq!(RunStatus::from_db_label(status.as_db_label()), Some(status));
        }
        assert_eq!(RunStatus::from_db_label("nope"), None);
    }

    /// The three groups the gateway branches on must not overlap, or a run could
    /// be both "already finished" and "still accepting work".
    #[test]
    fn terminal_and_approval_held_are_disjoint_and_leave_the_live_pair() {
        for status in [
            RunStatus::Succeeded,
            RunStatus::Failed,
            RunStatus::Cancelled,
            RunStatus::TimedOut,
        ] {
            assert!(status.is_terminal());
            assert!(!status.is_approval_held());
        }
        for status in [RunStatus::AwaitingApproval, RunStatus::Paused] {
            assert!(status.is_approval_held());
            assert!(!status.is_terminal());
        }
        for status in [RunStatus::Queued, RunStatus::Running] {
            assert!(!status.is_terminal() && !status.is_approval_held());
        }
        // `LIVE` is the `agent_run_active_idx` predicate (001:293-295).
        assert_eq!(
            RunStatus::LIVE.map(RunStatus::as_db_label),
            ["queued", "running", "awaiting_approval", "paused"]
        );
    }

    /// Swift's `isCancellableRunStatus` set, and its complement: every terminal
    /// status must be **un**-cancellable, or the route's 409 arm becomes
    /// unreachable and a run that already succeeded would answer "stopped".
    #[test]
    fn only_a_live_run_can_be_stopped() {
        for status in [
            RunStatus::Queued,
            RunStatus::Running,
            RunStatus::AwaitingApproval,
            RunStatus::Paused,
        ] {
            assert!(status.is_cancellable(), "{status:?} is stoppable");
        }
        for status in [
            RunStatus::Succeeded,
            RunStatus::Failed,
            RunStatus::Cancelled,
            RunStatus::TimedOut,
        ] {
            assert!(
                !status.is_cancellable(),
                "{status:?} is terminal — there is nothing left to stop"
            );
            assert!(status.is_terminal());
        }
        // Today the cancellable set and the live set coincide; the assertion is
        // written so that a future divergence is a decision someone made on
        // purpose rather than a silent one.
        assert_eq!(
            RunStatus::LIVE.map(RunStatus::as_db_label),
            ["queued", "running", "awaiting_approval", "paused"]
        );
        assert!(RunStatus::LIVE
            .iter()
            .copied()
            .all(RunStatus::is_cancellable));
    }

    /// #5029: the stop's reach is `is_cancellable` plus exactly one case — a `failed` run whose team-AI
    /// task is still active. Every other status keeps its contract whatever a stray active row says.
    #[test]
    fn a_failed_run_is_stoppable_only_while_its_task_is_active() {
        let run = |status: RunStatus, task_active: bool| CancellableRun {
            channel_id: Uuid::nil(),
            agent_member_id: Uuid::nil(),
            status,
            caller_is_channel_member: true,
            task_active,
        };
        for status in RunStatus::LIVE {
            for task_active in [false, true] {
                assert!(
                    run(status, task_active).is_stoppable(),
                    "{status:?} is stoppable with or without a task"
                );
            }
        }
        assert!(
            run(RunStatus::Failed, true).is_stoppable(),
            "a failed run whose task is still active is not over"
        );
        for (status, task_active) in [
            (RunStatus::Failed, false),
            (RunStatus::Succeeded, true),
            (RunStatus::Succeeded, false),
            (RunStatus::TimedOut, true),
            (RunStatus::TimedOut, false),
            (RunStatus::Cancelled, true),
            (RunStatus::Cancelled, false),
        ] {
            assert!(
                !run(status, task_active).is_stoppable(),
                "{status:?} (task active: {task_active}) keeps its 409"
            );
        }
    }

    /// #1425 gave `Paused` a writer. It gave it nothing else, and this is the
    /// assertion that says so.
    ///
    /// Every predicate below was already true before the control-window hold
    /// existed — `Paused` has been in the enum, in [`RunStatus::LIVE`], in
    /// `is_approval_held` and in `is_cancellable` since the approval batch, and
    /// the gateway's two doors (`agent_gateway`:345, :567) and the cancel route
    /// have been reading them all along. Parking a run therefore does not teach
    /// the system a new rule; it walks a run into rules that were waiting.
    ///
    /// That is exactly why this test is worth having. The tempting "cleanup"
    /// after this batch is to give the control-window hold a status of its own,
    /// or to drop `Paused` out of `is_approval_held` because "it is not an
    /// approval" — and either one silently reopens the gateway to a run whose
    /// screen a person is typing into, which is 「토큰 소진 0」 undone. The
    /// consequences are named here, in one place, so that change cannot be made
    /// by accident.
    #[test]
    fn the_control_window_hold_borrows_the_approval_holds_meaning_unchanged() {
        // The gateway refuses a held run on BOTH doors — that pair is what makes
        // 「토큰 소진 0」 a property of the ledger: no progress event, no
        // completion, and therefore no `usage_ledger` row.
        assert!(
            RunStatus::Paused.is_approval_held(),
            "the gateway's refusal is the enforcement; ADR-0004 증보 3 D6"
        );
        // A person may still stop a parked run. A hold that made 중지
        // unreachable would trap the run behind a window nobody has to close.
        assert!(RunStatus::Paused.is_cancellable());
        // …and the concurrency slot stays occupied, because the run is not over.
        assert!(RunStatus::LIVE.contains(&RunStatus::Paused));
        // It is not terminal, which is what makes the resume representable at
        // all: `resume_runs_from_control_window_in_tx` guards on `paused`.
        assert!(!RunStatus::Paused.is_terminal());

        // The park's guard and the resume's target are the same status, and it
        // is the one status that means "a turn is in flight". `queued` is
        // deliberately outside the pair (see the module comment above the two
        // statements), so an assertion that it stays a *separate* live status is
        // the guard against a future "tidy" that merges them.
        assert!(!RunStatus::Running.is_approval_held());
        assert!(!RunStatus::Queued.is_approval_held());
        assert_ne!(RunStatus::Queued, RunStatus::Running);

        // And the approval hold's own resume is still keyed to its own status,
        // so a control window can never satisfy an approval nobody answered.
        assert!(RunStatus::AwaitingApproval.is_approval_held());
        assert_ne!(RunStatus::AwaitingApproval, RunStatus::Paused);
    }

    /// One relation, read in two directions, spelled once.
    ///
    /// The park/resume pair and [`linked_work_session_ids_in_tx`] answer the two
    /// halves of the same question ("which sessions did this run touch" / "which
    /// runs touched this session"), and the day those become two different joins
    /// is the day a run is parked by a window that will never resume it. The
    /// fragment is asserted rather than merely shared so that editing it into
    /// something the other direction no longer matches is a red test.
    #[test]
    fn the_run_session_relation_is_the_audit_log_work_control_join() {
        for needle in [
            "audit_log",
            "work_control",
            "al.target_type = 'work_control'",
            "wc.id = al.target_id",
            "al.run_id IS NOT NULL",
            "wc.session_id IS NOT NULL",
        ] {
            assert!(
                RUN_DRIVES_SESSION.contains(needle),
                "the run↔session relation lost `{needle}`"
            );
        }
    }

    /// The whole idempotency contract in one assertion: same trigger → same key
    /// → (with the UNIQUE index) one run.
    #[test]
    fn the_same_trigger_yields_the_same_idempotency_key() {
        let message = Uuid::from_u128(11);
        let agent = Uuid::from_u128(12);
        let first = RunTrigger::Mention {
            message_id: message,
            agent_member_id: agent,
        };
        let retry = RunTrigger::Mention {
            message_id: message,
            agent_member_id: agent,
        };
        assert_eq!(first.idempotency_key(), retry.idempotency_key());
        assert!(first.idempotency_key().starts_with("mention:"));
        assert_eq!(first.trigger_message_id(), Some(message));

        // A different agent mentioned in the SAME message is a different run —
        // "@a @b do X" must start two.
        let other_agent = RunTrigger::Mention {
            message_id: message,
            agent_member_id: Uuid::from_u128(13),
        };
        assert_ne!(first.idempotency_key(), other_agent.idempotency_key());
    }

    /// ADR-0162 증보 5 W2: one wake per (reply, agent), binding the reply as the
    /// trigger message, under a key that can never collide with a mention's.
    #[test]
    fn a_thread_reply_trigger_keys_on_the_reply_and_binds_it() {
        let message = Uuid::from_u128(21);
        let agent = Uuid::from_u128(22);
        let wake = RunTrigger::ThreadReply {
            message_id: message,
            agent_member_id: agent,
        };
        let replay = RunTrigger::ThreadReply {
            message_id: message,
            agent_member_id: agent,
        };
        assert_eq!(wake.idempotency_key(), replay.idempotency_key());
        assert!(wake.idempotency_key().starts_with("thread_reply:"));
        assert_eq!(wake.trigger_message_id(), Some(message));
        assert_eq!(wake.agent_member_id(), agent);
        let mention = RunTrigger::Mention {
            message_id: message,
            agent_member_id: agent,
        };
        assert_ne!(wake.idempotency_key(), mention.idempotency_key());
    }

    /// ADR-0235 D4 (#7175): a signal run binds the signal message as its trigger — the row the
    /// signal ceilings count — under its own key, one run per (signal, agent).
    #[test]
    fn a_signal_trigger_binds_the_signal_message_under_its_own_key() {
        let message = Uuid::from_u128(31);
        let agent = Uuid::from_u128(32);
        let signal = RunTrigger::Signal {
            message_id: message,
            agent_member_id: agent,
        };
        assert_eq!(signal.trigger_message_id(), Some(message));
        assert_eq!(signal.agent_member_id(), agent);
        assert!(signal.idempotency_key().starts_with("signal:"));
        let mention = RunTrigger::Mention {
            message_id: message,
            agent_member_id: agent,
        };
        assert_ne!(signal.idempotency_key(), mention.idempotency_key());
    }

    #[test]
    fn a_work_trigger_keys_on_the_client_run_id_and_binds_no_message() {
        let work = RunTrigger::Work {
            channel_id: Uuid::from_u128(1),
            actor_member_id: Uuid::from_u128(2),
            agent_member_id: Uuid::from_u128(3),
            client_run_id: Uuid::from_u128(4),
        };
        assert!(work.idempotency_key().starts_with("work:"));
        assert_eq!(
            work.trigger_message_id(),
            None,
            "AgentRunRoutes.create leaves trigger_message_id NULL"
        );
        let resent = RunTrigger::Work {
            channel_id: Uuid::from_u128(1),
            actor_member_id: Uuid::from_u128(2),
            agent_member_id: Uuid::from_u128(3),
            client_run_id: Uuid::from_u128(4),
        };
        assert_eq!(work.idempotency_key(), resent.idempotency_key());
        let different_client_run = RunTrigger::Work {
            channel_id: Uuid::from_u128(1),
            actor_member_id: Uuid::from_u128(2),
            agent_member_id: Uuid::from_u128(3),
            client_run_id: Uuid::from_u128(5),
        };
        assert_ne!(
            work.idempotency_key(),
            different_client_run.idempotency_key()
        );
    }

    #[test]
    fn a_welcome_trigger_keys_per_member_and_kind() {
        let workspace = Uuid::from_u128(1);
        let member = Uuid::from_u128(2);
        let agent = Uuid::from_u128(3);
        let channel = Uuid::from_u128(4);
        let opener = RunTrigger::Welcome {
            workspace_id: workspace,
            member_id: member,
            agent_member_id: agent,
            channel_id: channel,
            kind: WelcomeKind::Opener,
        };
        let retry = RunTrigger::Welcome {
            workspace_id: workspace,
            member_id: member,
            agent_member_id: agent,
            channel_id: channel,
            kind: WelcomeKind::Opener,
        };
        assert_eq!(opener.idempotency_key(), retry.idempotency_key());
        assert_eq!(
            opener.idempotency_key(),
            format!(
                "welcome:{}:{}:opener:v1",
                workspace.to_string().to_uppercase(),
                member.to_string().to_uppercase()
            )
        );
        assert_eq!(opener.trigger_message_id(), None);
        let provider_required = RunTrigger::Welcome {
            workspace_id: workspace,
            member_id: member,
            agent_member_id: agent,
            channel_id: channel,
            kind: WelcomeKind::ProviderRequired,
        };
        assert_ne!(
            opener.idempotency_key(),
            provider_required.idempotency_key(),
            "provider-required must not consume the opener marker"
        );
    }

    #[test]
    fn completion_status_matches_the_swift_table() {
        assert_eq!(completion_status(None, None), Ok(true));
        assert_eq!(completion_status(Some(""), None), Ok(true));
        assert_eq!(completion_status(None, Some("boom")), Ok(false));
        assert_eq!(
            completion_status(None, Some("   ")),
            Ok(true),
            "a whitespace-only error is no error"
        );
        for label in ["succeeded", "success", "done", "  DONE  "] {
            assert_eq!(completion_status(Some(label), None), Ok(true));
        }
        for label in ["failed", "error", "cancelled", "timed_out"] {
            assert_eq!(
                completion_status(Some(label), None),
                Ok(false),
                "a gateway-reported {label} is a failure, never momo's own cancellation"
            );
        }
        assert_eq!(
            completion_status(Some("succeeded"), Some("boom")),
            Err(CompletionStatusError::SuccessWithError)
        );
        assert_eq!(
            completion_status(Some("weird"), None),
            Err(CompletionStatusError::Unknown)
        );
    }

    #[test]
    fn completion_status_messages_match_swift() {
        assert_eq!(
            CompletionStatusError::SuccessWithError.to_string(),
            "successful completion cannot include an error"
        );
        assert_eq!(
            CompletionStatusError::Unknown.to_string(),
            "unknown gateway completion status"
        );
    }

    // ---- the read surfaces (#1223) ----------------------------------------

    /// The excerpt reads **both** trigger shapes, because both write the same
    /// column: a work run's `title` and a mention run's `prompt`.
    #[test]
    fn the_trigger_excerpt_covers_both_shapes_of_run() {
        assert_eq!(
            trigger_summary(&serde_json::json!({"type": "work", "title": "  배포 준비  "})),
            Some("배포 준비".to_string()),
            "trimmed, like the projection Swift computes in SQL"
        );
        assert_eq!(
            trigger_summary(&serde_json::json!({"surface": "mention", "prompt": "이거 고쳐줘"})),
            Some("이거 고쳐줘".to_string())
        );
        for before in [0, TRIGGER_SUMMARY_LIMIT - 10] {
            let prompt = format!("{} https://oort.example/join?code=Ab3", "가".repeat(before));
            let run = serde_json::json!({"surface": "mention", "prompt": prompt});
            assert!(!trigger_summary(&run).expect("words").contains("http"));
        }
        // Every shape the app takes for a person's invite (ADR-0243 D12).
        for (kind, words) in [("type", "title"), ("surface", "prompt")] {
            let excerpt = |text: &str| {
                let input = serde_json::json!({
                    kind: if kind == "type" { "work" } else { "mention" }, words: text
                });
                trigger_summary(&input).expect("words")
            };
            let shown = momo_test_support::shapes_shown_by(excerpt);
            assert_eq!(shown, Vec::<String>::new(), "{words}");
        }
    }

    /// An unrecognized input shape summarizes to **nothing**, and that is the
    /// safety property: reaching into an object nobody vetted is how a raw brief
    /// ends up in a list view of a room its author never posted to.
    #[test]
    fn an_unknown_input_shape_summarizes_to_nothing() {
        for input in [
            serde_json::json!({"type": "work", "title": "   "}),
            serde_json::json!({"type": "work"}),
            serde_json::json!({"type": "something_new", "title": "t", "secret": "s"}),
            serde_json::json!({"surface": "mention"}),
            serde_json::json!("a bare string"),
            serde_json::Value::Null,
        ] {
            assert_eq!(trigger_summary(&input), None, "{input}");
        }
    }

    /// The cap is on **characters**, not bytes: a Korean title truncated by byte
    /// length would either cut a syllable in half or overshoot the openapi
    /// `maxLength: 200` depending on which end you measured.
    #[test]
    fn the_excerpt_is_capped_in_characters() {
        let long = "가".repeat(TRIGGER_SUMMARY_LIMIT + 50);
        let summary = trigger_summary(&serde_json::json!({"type": "work", "title": long}))
            .expect("a long title still summarizes");
        assert_eq!(summary.chars().count(), TRIGGER_SUMMARY_LIMIT);
        assert!(summary.ends_with('가'), "no half-character at the boundary");
    }

    /// Swift's `validatedLimit` clamps rather than refuses, and an unparsable
    /// value falls back to the default: a client that sends `limit=all` gets a
    /// page it can render, not a 400 it cannot act on.
    #[test]
    fn the_limit_clamps_instead_of_refusing() {
        assert_eq!(validated_run_limit(None), 50);
        assert_eq!(validated_run_limit(Some("all")), 50, "unparsable = default");
        assert_eq!(validated_run_limit(Some(" 20 ")), 20);
        assert_eq!(validated_run_limit(Some("0")), 1, "the floor is one row");
        assert_eq!(validated_run_limit(Some("-5")), 1);
        assert_eq!(
            validated_run_limit(Some("100000")),
            200,
            "the ceiling is openapi's maximum, so a page cannot be asked to be a dump"
        );
    }
}
