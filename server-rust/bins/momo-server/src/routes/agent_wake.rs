//! ADR-0162 증보 22 — the wake address of an outside agent (#8092).
//!
//! A small script in the agent's own app looks at an address every few seconds and starts the agent's AI only for a value it
//! has not seen. Three doors, and nothing else touches `hosted_agent_wake_address`:
//!
//! | door | who | what |
//! |---|---|---|
//! | `GET /v1/agent-wake?k=…` ([`look`]) | whoever has the address | is there a reason to wake (WK1 ~ WK4) |
//! | `oort_wake_setup` ([`setup`]) and the invite's answer ([`give_with_invite_in_tx`]) | the agent | an address (WK5) |
//! | `DELETE …/hosted-agent-connections/{connection}/wake-address` ([`end`]) | whoever manages the connection | end it |
//!
//! Beside the doors, two things other answers carry while the switch is on: what the agent does now ([`with_next`], WK6), and
//! what people are told of an agent that comes when it is called ([`woken_in_tx`] · [`waiting_reasons_in_tx`], WK9).
//!
//! **A look is a look** (WK3). It is worked out in a transaction that cannot write; the one thing written, when the address was
//! looked at, is written in another. The inbox read is not used here: it closes work and records that the agent is alive.
//!
//! **The address is written nowhere.** Nothing here logs it, an error says what the database said and not what it was asked,
//! and the two audit rows name the connection.
//!
//! **What a look costs is counted, not who asks** ([`WakeDoor`], WK4). An address this server did not sign costs one HMAC. The
//! rest have a pool of their own, and one workspace has one seat in it at a time.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use axum::extract::{Path, RawQuery, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_agent::wake_state::{look_is_confirmed, waiting_reason, WaitingReason, Woken, WokenBy};
use momo_agent::wake_value::{
    decided_proposals_in_tx, next_step, wake_moment, Answered, NextStep, WaitingCall, WakeReasons,
    AT_WORK_FOR,
};
use momo_auth::agent_wake::{
    end_wake_address_in_tx, hold_connection_for_waking_in_tx, hold_live_wake_address_in_tx,
    make_wake_address_in_tx, note_agent_call_in_tx, note_wake_look_in_tx, push_path_stands_in_tx,
    read_wake_address_in_tx, wake_address_may_be_remade_in_tx, wake_facts_of_connections_in_tx,
    AgentCallNote, AgentWakeKeys, ConnectionWakeFacts, SignedWakeAddress, WakeAddressEnd,
    WakeAddressState, WakeAddressVia,
};
use momo_auth::{
    HostedToolIdentity, Principal, SCOPE_AGENT_JOBS_READ, SCOPE_AGENT_RUNS_CALLBACK,
    SCOPE_MESSAGES_READ,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{sqlx, with_tenant_tx, DbError, PgConnection, PgPool};
use momo_mcp::ToolFailure;
use serde_json::{json, Value};
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

use crate::dto::{AgentWakeDto, HostedAgentWakeDto};
use crate::error::ApiError;
use crate::routes::agent_port_tools::{authorize_in_tx, has_scope, internal, HostedCaller};
use crate::routes::join_page::Recurring;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, require_human, settle_db,
    workspace_scope,
};
use crate::AppState;

/// The connections of the pool only this door uses, and so how many looks reach the database at once (WK4).
pub const WAKE_DOOR_CONNECTIONS: u32 = 3;
/// How long a look waits for a seat, and how long it may take (WK4).
const SEAT_WITHIN: Duration = Duration::from_secs(1);
const LOOK_WITHIN: Duration = Duration::from_secs(2);
/// The same address asked again within this gets the same answer (WK4), so an address that ended says so no later than this.
const SAME_ANSWER_FOR: Duration = Duration::from_secs(3);
/// What a script is told to wait when the door is full or the database is slow. It looks again on its own clock anyway.
const LOOK_AGAIN_SECONDS: &str = "5";
/// How many addresses that are over the door answers for without asking. Past this the oldest is asked about once more.
const REMEMBERED_ENDED: usize = 4_096;
/// How many entries the other two memories may reach before what nobody needs any more is swept out.
const SWEEP_AT: usize = 1_024;

/// What a look is answered with.
#[derive(Debug, Clone, PartialEq, Eq)]
enum WakeAnswer {
    /// A reason to wake, or none.
    Value(Option<String>),
    /// The address is over, or its connection cannot be used any more.
    Ended { connection_ended: bool },
    /// Signed by this server, and there is no such row: the workspace or the connection is gone.
    Unknown,
}

impl IntoResponse for WakeAnswer {
    /// Nothing here says `no-store`: every `/v1` answer does (`crate::unstored`), the 404 of an unknown path too, and this one
    /// has to be that one.
    fn into_response(self) -> Response {
        match self {
            Self::Value(value) => Json(json!({ "v": value })).into_response(),
            Self::Ended { connection_ended } => (
                StatusCode::GONE,
                Json(json!({ "connectionEnded": connection_ended })),
            )
                .into_response(),
            Self::Unknown => StatusCode::NOT_FOUND.into_response(),
        }
    }
}

fn look_again_later() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [(
            header::RETRY_AFTER,
            HeaderValue::from_static(LOOK_AGAIN_SECONDS),
        )],
    )
        .into_response()
}

/// Everything behind the address: the keys that sign it, the pool its looks use, and what they were answered lately. There is
/// one while the operator's switch is on (`MOMO_AGENT_WAKE_ENABLED`) and none otherwise.
pub struct WakeDoor {
    pool: PgPool,
    keys: AgentWakeKeys,
    seats: Seats,
    same_answer_for: Duration,
    answers: Mutex<Answers>,
    failed: Recurring,
}

/// One workspace has one seat, and the door has as many as its pool has connections. A workspace waits in its own line, so
/// however many of its addresses come at once, they take one of the three.
struct Seats {
    door: Arc<Semaphore>,
    workspaces: Mutex<HashMap<Uuid, Arc<Semaphore>>>,
}

type Seat = (OwnedSemaphorePermit, OwnedSemaphorePermit);

/// What was answered, by address. Never the address itself: its hash.
#[derive(Default)]
struct Answers {
    lately: HashMap<[u8; 32], (Instant, WakeAnswer)>,
    /// Addresses whose row has ended. That is for good, unlike a credential that is not good now.
    over: HashMap<[u8; 32], bool>,
    over_in_order: VecDeque<[u8; 32]>,
}

fn locked<T>(what: &Mutex<T>) -> MutexGuard<'_, T> {
    what.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Seats {
    async fn take(&self, workspace_id: Uuid) -> Option<Seat> {
        let own = {
            let mut lines = locked(&self.workspaces);
            if lines.len() >= SWEEP_AT {
                // Whoever holds or waits for a seat holds the line too.
                lines.retain(|_, line| Arc::strong_count(line) > 1);
            }
            let line = lines
                .entry(workspace_id)
                .or_insert_with(|| Arc::new(Semaphore::new(1)));
            Arc::clone(line)
        };
        let door = Arc::clone(&self.door);
        tokio::time::timeout(SEAT_WITHIN, async move {
            let own = own.acquire_owned().await.ok()?;
            Some((own, door.acquire_owned().await.ok()?))
        })
        .await
        .ok()
        .flatten()
    }
}

impl WakeDoor {
    /// `pool` has [`WAKE_DOOR_CONNECTIONS`] connections and no other user.
    pub fn new(pool: PgPool, keys: AgentWakeKeys) -> Self {
        WakeDoor {
            pool,
            keys,
            seats: Seats {
                door: Arc::new(Semaphore::new(WAKE_DOOR_CONNECTIONS as usize)),
                workspaces: Mutex::default(),
            },
            same_answer_for: SAME_ANSWER_FOR,
            answers: Mutex::default(),
            failed: Recurring::default(),
        }
    }

    /// Conformance tests: how long the same answer is given again. Zero asks the database for every look.
    pub fn with_same_answer_for(mut self, same_answer_for: Duration) -> Self {
        self.same_answer_for = same_answer_for;
        self
    }

    fn answered(&self, address: &SignedWakeAddress) -> Option<WakeAnswer> {
        let answers = locked(&self.answers);
        if let Some(connection_ended) = answers.over.get(&address.hash) {
            return Some(WakeAnswer::Ended {
                connection_ended: *connection_ended,
            });
        }
        let (since, answer) = answers.lately.get(&address.hash)?;
        (since.elapsed() < self.same_answer_for).then(|| answer.clone())
    }

    /// Remember an answer read from `since` on. `over`: its row has ended.
    fn remember(
        &self,
        address: &SignedWakeAddress,
        since: Instant,
        answer: &WakeAnswer,
        over: bool,
    ) {
        let mut answers = locked(&self.answers);
        if let (true, WakeAnswer::Ended { connection_ended }) = (over, answer) {
            if answers
                .over
                .insert(address.hash, *connection_ended)
                .is_none()
            {
                answers.over_in_order.push_back(address.hash);
            }
            if answers.over_in_order.len() > REMEMBERED_ENDED {
                if let Some(oldest) = answers.over_in_order.pop_front() {
                    answers.over.remove(&oldest);
                }
            }
            answers.lately.remove(&address.hash);
            return;
        }
        if answers.lately.len() >= SWEEP_AT {
            let same_answer_for = self.same_answer_for;
            answers
                .lately
                .retain(|_, (since, _)| since.elapsed() < same_answer_for);
        }
        answers.lately.insert(address.hash, (since, answer.clone()));
    }

    /// What `address` answers now. `None`: there was no seat, or the database did not say in time.
    ///
    /// The seat is the look's and not the request's: it is kept when whoever asked hangs up, and given back when the database
    /// is done, the note of the look included.
    async fn ask(self: &Arc<Self>, address: SignedWakeAddress) -> Option<WakeAnswer> {
        if let Some(answer) = self.answered(&address) {
            return Some(answer);
        }
        let seat = self.seats.take(address.workspace_id).await?;
        // Whoever had the seat before may have asked the same.
        if let Some(answer) = self.answered(&address) {
            return Some(answer);
        }
        let since = Instant::now();
        let (tell, told) = oneshot::channel();
        let door = Arc::clone(self);
        tokio::spawn(async move {
            if let Some((answer, over, note)) = door.in_time(door.read(&address)).await {
                door.remember(&address, since, &answer, over);
                let _ = tell.send(answer);
                if let Some(address_id) = note {
                    let noted = door.note(address.workspace_id, address_id);
                    door.in_time(noted).await;
                }
            }
            drop(seat);
        });
        tokio::time::timeout(LOOK_WITHIN, told).await.ok()?.ok()
    }

    /// `work` of the database, if it was done in the time a look has. Late work is given up and waited for as long again, by when
    /// the database has given up on the statement it was at and the connection is free.
    async fn in_time<T>(&self, work: impl Future<Output = Result<T, DbError>>) -> Option<T> {
        let done = tokio::time::timeout(LOOK_WITHIN, work).await;
        // This door is open to anybody with an address, so what goes wrong often is written down once in a while.
        let failed = |error: &dyn std::fmt::Display| {
            if let Some(unwritten) = self.failed.again(Instant::now()) {
                tracing::warn!(error = %error, unwritten, "a wake address could not be looked at");
            }
        };
        match done {
            Ok(Ok(done)) => Some(done),
            Ok(Err(error)) => {
                failed(&error);
                None
            }
            Err(late) => {
                failed(&late);
                tokio::time::sleep(LOOK_WITHIN).await;
                None
            }
        }
    }

    /// The database's part of a look: the answer, whether the address is over for good, and the row whose last look is to be
    /// noted once the answer is out. The first look is noted here, before anybody is told anything (WK3).
    async fn read(
        &self,
        address: &SignedWakeAddress,
    ) -> Result<(WakeAnswer, bool, Option<Uuid>), DbError> {
        let of = *address;
        let read = with_tenant_tx(&self.pool, of.workspace_id, move |conn| {
            Box::pin(async move {
                within(conn, true).await?;
                let Some(state) = read_wake_address_in_tx(conn, &of).await? else {
                    return Ok(None);
                };
                let moment = if state.ended.is_none() && state.connection_stands {
                    wake_moment(&reasons_in_tx(conn, of.workspace_id, &state).await?)
                } else {
                    None
                };
                Ok(Some((state, moment)))
            })
        })
        .await?;
        let Some((state, moment)) = read else {
            return Ok((WakeAnswer::Unknown, false, None));
        };
        if let Some(end) = state.ended {
            let connection_ended = end == WakeAddressEnd::Connection;
            return Ok((WakeAnswer::Ended { connection_ended }, true, None));
        }
        if !state.connection_stands {
            let connection_ended = true;
            return Ok((WakeAnswer::Ended { connection_ended }, false, None));
        }
        if !state.seen_before {
            self.note(of.workspace_id, state.id).await?;
        }
        let value = moment.map(|moment| self.keys.value(address, moment));
        let note = state.note_is_old.then_some(state.id);
        Ok((WakeAnswer::Value(value), false, note))
    }

    async fn note(&self, workspace_id: Uuid, address_id: Uuid) -> Result<(), DbError> {
        with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                within(conn, false).await?;
                Ok(note_wake_look_in_tx(conn, workspace_id, address_id).await?)
            })
        })
        .await
    }
}

/// For the rest of this transaction no statement runs longer than a look may take, and if `read_only` nothing can be written.
/// The planner's estimate for the claim's condition is high enough to have it compiled, which takes ten times as long as
/// answering it: a look is short and frequent, so it is not compiled.
async fn within(conn: &mut PgConnection, read_only: bool) -> Result<(), DbError> {
    sqlx::query(
        "SELECT set_config('transaction_read_only', $1, true), set_config('statement_timeout', $2, true), \
                set_config('jit', 'off', true)",
    )
    .bind(if read_only { "on" } else { "off" })
    .bind(format!("{}ms", LOOK_WITHIN.as_millis()))
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Everything that waits for this agent now (WK2). An agent nothing wakes is not asked about.
async fn reasons_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    state: &WakeAddressState,
) -> Result<WakeReasons, DbError> {
    let mut reasons = WakeReasons {
        now: state.now,
        may_work: state.entered && !state.stopped && state.takes_jobs,
        quiet_until: state.quiet_until,
        address_made_at: state.made_at,
        confirmed: state.confirmed,
        calls: Vec::new(),
        recalled_at: Vec::new(),
        decided_at: Vec::new(),
    };
    if !reasons.may_work || reasons.quiet_until.is_some_and(|until| state.now < until) {
        return Ok(reasons);
    }
    let (agent, connection) = (state.agent_member_id, state.connection_id);
    let calls =
        momo_outbox::waiting_hosted_calls_in_tx(conn, workspace_id, agent, connection).await?;
    reasons.calls = calls
        .into_iter()
        .map(|call| WaitingCall {
            since: call.since,
            taken: call.taken,
        })
        .collect();
    if !reasons.calls.is_empty() {
        reasons.recalled_at =
            momo_webhook::ring_requests_in_tx(conn, workspace_id, connection).await?;
    }
    if state.reads_messages {
        let told = state.told_decision_at;
        let decided = decided_proposals_in_tx(conn, workspace_id, agent, connection, told).await?;
        reasons.decided_at = decided.iter().map(|decided| decided.decided_at).collect();
    }
    Ok(reasons)
}

/// `GET /v1/agent-wake?k=momo_wake_v1.{workspace}.{signature}.{key}`. Mounted only while the switch is on.
///
/// In the order of WK1: the method, the shape and the signature, `Origin`, the database. `k` comes alone and as it was given,
/// nothing escaped, so that everything that is not an address this server signed is one answer, the one of a path that does not
/// exist. `Authorization` is not read.
pub async fn look(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    // axum hands a `HEAD` to the handler of `GET`.
    if method != Method::GET {
        let allow = [(header::ALLOW, HeaderValue::from_static("GET"))];
        return (StatusCode::METHOD_NOT_ALLOWED, allow).into_response();
    }
    let Some(door) = state.agent_wake.as_ref() else {
        return WakeAnswer::Unknown.into_response();
    };
    let address = query.as_deref().and_then(|query| query.strip_prefix("k="));
    let Some(address) = address.and_then(|raw| door.keys.open(raw)) else {
        return WakeAnswer::Unknown.into_response();
    };
    if crate::routes::agent_port::origin_is_refused(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    match door.ask(address).await {
        Some(answer) => answer.into_response(),
        None => look_again_later(),
    }
}

/// Whether `oort_wake_setup` is there for this caller: the switch is on, the connection holds a fixed credential, may take a job
/// and answer it, and nothing pushes to it (WK5 · WK7). Asked for every listing and every call; a failed read is a no.
pub(crate) async fn setup_is_offered(
    state: &AppState,
    caller: HostedCaller,
    identity: &HostedToolIdentity,
) -> bool {
    if state.agent_wake.is_none() || !may_be_given_an_address(identity) {
        return false;
    }
    let connection_id = identity.connection_id;
    let pushed_to = with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            Ok(push_path_stands_in_tx(conn, caller.workspace_id, connection_id).await?)
        })
    })
    .await;
    match pushed_to {
        Ok(pushed_to) => !pushed_to,
        Err(error) => {
            tracing::error!(error = %error, "the wake address tool is not offered: the read failed");
            false
        }
    }
}

fn may_be_given_an_address(identity: &HostedToolIdentity) -> bool {
    !identity.oauth && may_work(identity)
}

/// It may take a job and answer it.
fn may_work(identity: &HostedToolIdentity) -> bool {
    has_scope(identity, SCOPE_AGENT_JOBS_READ) && has_scope(identity, SCOPE_AGENT_RUNS_CALLBACK)
}

/// `oort_wake_setup` (WK5): a new address in the place of the one before.
///
/// Its transaction holds the connection from its first statement that locks, so two calls at once make one address after the
/// other, and a push path that stands up meanwhile is seen. The proof of the caller comes after that lock: it takes the same
/// row more weakly, and two that went from the weak lock to the strong one would wait for each other.
pub(crate) async fn setup(state: &AppState, caller: HostedCaller) -> Result<Value, ToolFailure> {
    let Some(door) = state.agent_wake.as_ref() else {
        return Err(ToolFailure::NotAuthorized);
    };
    let (workspace_id, agent) = (caller.workspace_id, caller.agent_member_id);
    let address = door
        .keys
        .mint(workspace_id)
        .map_err(|error| internal("agent_wake.mint", error.into()))?;
    let path = address.path();
    let made = with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let connection =
                momo_auth::active_hosted_connection_in_tx(conn, workspace_id, agent).await?;
            let Some(connection_id) = connection else {
                return Ok(Err(ToolFailure::NotAuthorized));
            };
            hold_connection_for_waking_in_tx(conn, workspace_id, connection_id).await?;
            let identity = match authorize_in_tx(conn, caller, SCOPE_AGENT_JOBS_READ).await? {
                Ok(identity) => identity,
                Err(refused) => return Ok(Err(refused)),
            };
            if identity.connection_id != connection_id || !may_be_given_an_address(&identity) {
                return Ok(Err(ToolFailure::NotAuthorized));
            }
            if push_path_stands_in_tx(conn, workspace_id, connection_id).await?
                || !wake_address_may_be_remade_in_tx(conn, workspace_id, connection_id).await?
            {
                return Ok(Err(ToolFailure::Conflict));
            }
            let via = WakeAddressVia::Tool;
            let ended =
                make_wake_address_in_tx(conn, workspace_id, connection_id, via, &address).await?;
            let by = (agent, Some(caller.token_id));
            if ended {
                let end = WakeAddressEnd::Remade;
                audit_ended_in_tx(conn, workspace_id, connection_id, by, end).await?;
            }
            audit_made_in_tx(conn, workspace_id, connection_id, by, via).await?;
            Ok(Ok(()))
        })
    })
    .await
    .map_err(|error| internal("agent_wake.setup", error))?;
    made.map(|()| json!({ "wakePath": path }))
}

/// The answer of a tool the agent works with, and in it what the agent does now (WK6): `next`, the one tool to call, or null,
/// and `nextChannelId` where that is to read a conversation. So it need not ask whether there is more. As it was while the
/// switch is off, and for every tool but `oort_job_start` and `oort_run_complete`.
///
/// The same call leaves its mark on the connection's address: the first check is answered, the agent is at work for a minute
/// (WK2), a decision was told. A claim of several jobs at once (`oort_jobs_claim`) leaves the second one too.
///
/// **After the tool's transaction, in a short one of its own.** The answer stands by then: a job was given, or a reply posted
/// under its channel's sequence, and none of it waits for this or fails with it. An answer without `next` that gave no job is
/// one the agent stops at (WK8, step 5), and what still waits wakes it again. A job it was just given waits no more, so that one
/// it is told to finish also when nothing could be written.
pub(crate) async fn with_next(
    state: &AppState,
    caller: HostedCaller,
    tool: &'static str,
    mut answer: Value,
) -> Value {
    let Some(answered) = answered(tool, &answer).filter(|_| state.agent_wake.is_some()) else {
        return answer;
    };
    let told = with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move { tell_next_in_tx(conn, caller, tool, answered).await })
    })
    .await;
    let next = match told {
        Ok(Some(next)) => next,
        Ok(None) => return answer,
        Err(error) => {
            tracing::error!(error = %error, tool, "an agent is not told what it does next");
            match answered {
                Answered::GotJob => Some(NextStep::FinishJob),
                Answered::FoundNone | Answered::JobOver => return answer,
            }
        }
    };
    if tool == momo_mcp::TOOL_JOBS_CLAIM {
        return answer;
    }
    answer["next"] = json!(next.map(|next| match next {
        NextStep::FinishJob => momo_mcp::TOOL_RUN_COMPLETE,
        NextStep::TakeJob => momo_mcp::TOOL_JOB_START,
        NextStep::ReadChannel(_) => momo_mcp::TOOL_CONVERSATION_READ,
    }));
    if let Some(NextStep::ReadChannel(decided)) = next {
        answer["nextChannelId"] = json!(decided.channel_id);
    }
    answer
}

/// What the agent has just been answered, for the tools it works with.
fn answered(tool: &str, answer: &Value) -> Option<Answered> {
    match tool {
        momo_mcp::TOOL_JOB_START if !answer["job"].is_null() => Some(Answered::GotJob),
        momo_mcp::TOOL_JOB_START if answer.get("closed").is_none() => Some(Answered::FoundNone),
        momo_mcp::TOOL_JOB_START | momo_mcp::TOOL_RUN_COMPLETE => Some(Answered::JobOver),
        momo_mcp::TOOL_JOBS_CLAIM => {
            let took = answer["jobs"]
                .as_array()
                .is_some_and(|jobs| !jobs.is_empty());
            took.then_some(Answered::GotJob)
        }
        _ => None,
    }
}

/// What the agent does now, written down where its address is. `None`: it is not the agent it was when it called.
///
/// A decision is told only to a connection whose address keeps that it was told. Any other would hear of it all day.
async fn tell_next_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
    tool: &str,
    answered: Answered,
) -> Result<Option<Option<NextStep>>, DbError> {
    within(conn, false).await?;
    let scope = match tool {
        momo_mcp::TOOL_RUN_COMPLETE => SCOPE_AGENT_RUNS_CALLBACK,
        _ => SCOPE_AGENT_JOBS_READ,
    };
    let Ok(identity) = authorize_in_tx(conn, caller, scope).await? else {
        return Ok(None);
    };
    let (workspace_id, agent) = (caller.workspace_id, caller.agent_member_id);
    let connection = identity.connection_id;
    let job_waits = answered == Answered::JobOver
        && may_work(&identity)
        && !momo_outbox::list_claimable_hosted_jobs_in_tx(conn, workspace_id, agent, 1)
            .await?
            .is_empty();
    let address = hold_live_wake_address_in_tx(conn, workspace_id, connection).await?;
    let decided = match address {
        Some(address) if has_scope(&identity, SCOPE_MESSAGES_READ) => {
            let told = address.told_decision_at;
            let news = decided_proposals_in_tx(conn, workspace_id, agent, connection, told).await?;
            news.first().copied()
        }
        _ => None,
    };
    let next = next_step(answered, job_waits, decided);
    if let Some(address) = address {
        let note = AgentCallNote {
            asked_for_work: tool == momo_mcp::TOOL_JOB_START,
            goes_on_for: next.map(|_| AT_WORK_FOR),
            told_decision_at: match next {
                Some(NextStep::ReadChannel(decided)) => Some(decided.decided_at),
                _ => None,
            },
        };
        note_agent_call_in_tx(conn, workspace_id, address.id, note).await?;
    }
    Ok(Some(next))
}

/// What is said of a connection that something wakes (WK9).
pub(crate) struct WokenConnection(ConnectionWakeFacts);

impl WokenConnection {
    fn woken(&self) -> Woken {
        Woken {
            by: match self.0.signal {
                Some(signal) => WokenBy::Signal {
                    missed: signal.missed,
                    stopped: signal.stopped,
                },
                None => WokenBy::Look {
                    last: self.0.live_look_at,
                },
            },
            attached: self.0.attached,
        }
    }

    /// To everybody who sees whether the agent is there: which of the three it is, and what wakes it. Not when.
    pub(crate) fn to_members(&self) -> AgentWakeDto {
        let woken = self.woken();
        let (by, stopped) = match woken.by {
            WokenBy::Look { .. } => ("look", false),
            WokenBy::Signal { stopped, .. } => ("signal", stopped),
        };
        AgentWakeDto {
            state: woken.state(self.0.now).as_wire(),
            by,
            stopped: stopped.then_some(true),
        }
    }

    /// To whoever manages the connection: also when its script last looked, and whether it was seen to be set up (WK5).
    pub(crate) fn to_managers(&self) -> HostedAgentWakeDto {
        let looks = self.0.signal.is_none();
        HostedAgentWakeDto {
            wake: self.to_members(),
            last_look_at_ms: self.0.last_look_at.filter(|_| looks).map(epoch_ms),
            confirmed: looks
                .then(|| look_is_confirmed(self.0.answered_check_at, self.0.live_look_at)),
        }
    }
}

/// Which of `connections` something wakes, and what is said of them. None of them while the switch is off (`on`): their labels
/// are the ones they were.
pub(crate) async fn woken_in_tx(
    on: bool,
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connections: &[Uuid],
) -> Result<HashMap<Uuid, WokenConnection>, DbError> {
    if !on {
        return Ok(HashMap::new());
    }
    let facts = wake_facts_of_connections_in_tx(conn, workspace_id, connections).await?;
    Ok(facts
        .into_iter()
        .map(|(connection, facts)| (connection, WokenConnection(facts)))
        .collect())
}

/// The live connection of each agent that has one, and what is known of those that something wakes. Read once for everything one
/// answer says of them.
#[derive(Default)]
pub(crate) struct AgentWakes {
    pub(crate) connections: HashMap<Uuid, Uuid>,
    pub(crate) facts: HashMap<Uuid, ConnectionWakeFacts>,
}

impl AgentWakes {
    /// Two statements, however many agents.
    pub(crate) async fn read_in_tx(
        conn: &mut PgConnection,
        workspace_id: Uuid,
        agents: &[Uuid],
    ) -> Result<Self, DbError> {
        let connections =
            momo_auth::active_hosted_connections_in_tx(conn, workspace_id, agents).await?;
        let ids: Vec<Uuid> = connections.values().copied().collect();
        let facts = wake_facts_of_connections_in_tx(conn, workspace_id, &ids).await?;
        Ok(AgentWakes { connections, facts })
    }

    pub(crate) fn of(&self, agent: Uuid) -> Option<(Uuid, ConnectionWakeFacts)> {
        let connection = *self.connections.get(&agent)?;
        Some((connection, *self.facts.get(&connection)?))
    }
}

/// Why a call nobody has taken may still wait, by agent (WK9): for those of `agents` that something wakes. The caller names only
/// agents whose connection the viewer manages: nobody else is told a reason. An agent that somebody paused has a plainer one than
/// these.
pub(crate) async fn waiting_reasons_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agents: &[Uuid],
    wakes: &AgentWakes,
) -> Result<HashMap<Uuid, WaitingReason>, DbError> {
    let woken: Vec<(Uuid, WokenConnection)> = agents
        .iter()
        .filter_map(|agent| Some((*agent, WokenConnection(wakes.of(*agent)?.1))))
        .filter(|(_, said)| !said.0.paused)
        .collect();
    if woken.is_empty() {
        return Ok(HashMap::new());
    }
    let ids: Vec<Uuid> = woken.iter().map(|(agent, _)| *agent).collect();
    let holding = momo_outbox::agents_holding_a_job_in_tx(conn, workspace_id, &ids).await?;
    Ok(woken
        .into_iter()
        .filter_map(|(agent, said)| {
            let state = said.woken().state(said.0.now);
            Some((agent, waiting_reason(state, holding.contains(&agent))?))
        })
        .collect())
}

/// The address an invite's answer carries (WK5): `wakePath`, or `None` while the switch is off. The caller has just given the
/// connection its credential, and holds the connection.
pub(crate) async fn give_with_invite_in_tx(
    door: Option<&WakeDoor>,
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<String>, DbError> {
    let Some(door) = door else {
        return Ok(None);
    };
    if push_path_stands_in_tx(conn, workspace_id, connection_id).await? {
        return Ok(None);
    }
    let address = door.keys.mint(workspace_id)?;
    let via = WakeAddressVia::Invite;
    let ended = make_wake_address_in_tx(conn, workspace_id, connection_id, via, &address).await?;
    let by = (agent_member_id, None);
    if ended {
        let end = WakeAddressEnd::Remade;
        audit_ended_in_tx(conn, workspace_id, connection_id, by, end).await?;
    }
    audit_made_in_tx(conn, workspace_id, connection_id, by, via).await?;
    Ok(Some(address.path()))
}

/// A push path has just stood up on this connection: its address ends with it, whatever the switch says (WK7). The caller holds
/// the connection.
pub(crate) async fn end_for_push_path_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<(), DbError> {
    let by = (actor_member_id, via_token_id);
    end_in_tx(conn, workspace_id, connection_id, by, WakeAddressEnd::Push).await
}

/// `DELETE /v1/workspaces/{ws}/hosted-agent-connections/{connection}/wake-address`: whoever manages the connection ends its
/// address, the switch on or off. `204` also when there was none.
pub async fn end(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let (actor, via_token_id) = (principal.member_id, audit_via_token_id(&principal));
    let ended = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let manages =
                crate::routes::hosted_agent_connections::require_hosted_connection_manager_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    actor,
                )
                .await?;
            if let Err(refused) = manages {
                return Ok(Err(refused));
            }
            hold_connection_for_waking_in_tx(conn, workspace_id, connection_id).await?;
            let by = (actor, via_token_id);
            end_in_tx(
                conn,
                workspace_id,
                connection_id,
                by,
                WakeAddressEnd::Person,
            )
            .await?;
            Ok(Ok(()))
        })
    })
    .await;
    settle_db("agent_wake.end", ended)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Who did it, and the credential it was done with.
type By = (Uuid, Option<Uuid>);

async fn end_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    by: By,
    end: WakeAddressEnd,
) -> Result<(), DbError> {
    if end_wake_address_in_tx(conn, workspace_id, connection_id, end).await? {
        audit_ended_in_tx(conn, workspace_id, connection_id, by, end).await?;
    }
    Ok(())
}

async fn audit_made_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    by: By,
    via: WakeAddressVia,
) -> Result<(), DbError> {
    let what = ("made", json!({ "via": via.as_str() }));
    audit_in_tx(conn, workspace_id, connection_id, by, what).await
}

/// The audit of an address that ended and left its connection standing. One that ended with its connection is told by the
/// connection's own row.
async fn audit_ended_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    by: By,
    end: WakeAddressEnd,
) -> Result<(), DbError> {
    let what = ("ended", json!({ "reason": end.as_str() }));
    audit_in_tx(conn, workspace_id, connection_id, by, what).await
}

async fn audit_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    (actor, via_token_id): By,
    (what, detail): (&str, Value),
) -> Result<(), DbError> {
    let entry = AuditEntry::new(workspace_id, format!("hosted_agent.wake_address.{what}"))
        .by(actor)
        .target("hosted_agent_connection", connection_id)
        .via_token(via_token_id)
        .with_schema(&format!("momo.hosted_agent.wake_address.{what}.v1"), detail);
    write_audit(conn, &entry).await?;
    Ok(())
}
