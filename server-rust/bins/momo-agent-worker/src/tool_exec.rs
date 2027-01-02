//! Executing an approved tool call (goal SRV-T1).
//!
//! ## The authority question, and the answer that adds no new policy
//!
//! A tool runs **as the human who approved it** — `approved_by` on the resume
//! payload, which is `approval.decided_by`.
//!
//! The alternative was to run it as the agent and invent a rule for what an
//! agent may do to someone else's work session. That rule would be new
//! security policy, written by this batch, reviewable only by reasoning about
//! it. Running as the approver needs no new rule at all: [`end_session`] calls
//! the same domain functions `routes::work_sessions::end` calls, with the same
//! `member_id`, so the tool can do **exactly** what that person could have done
//! by tapping the button themselves — no more, and no less. A non-owner who
//! approves gets the route's own 403, surfaced as a failed `tool_result`.
//!
//! The agent gains nothing it did not have. It proposed; a person acted. Both
//! halves are in the audit trail: `approval.requested` names the agent,
//! `tool.executed` names the approver.
//!
//! ## One transaction for a call (ADR-0245 CQ6-1)
//!
//! What a tool does, the `tool_result` line that says so, and the look at the job it is done for are one
//! transaction ([`ToolTx`]). A tool therefore runs once for its job, whatever dies in between: either all
//! of it is there, and whoever takes the job next finds the line, or none of it is. The one exception is
//! `memory_suggest`, which writes as another database role: its proposal stands before the line does. Made again it
//! is the same one to the database, and in other words a second one — which nobody has unless a person accepts it.
//!
//! So a line is never left out by itself: whoever takes the job next would not find it, and would run the tool a second
//! time. In a conversation that takes nothing new (ADR-0241 D6, #8175) no tool is run at all ([`Before::Shut`]), and if one
//! is shut while a tool is at work its line is refused, and what the tool did is undone with it.
//!
//! ## Why the lock ladder is re-derived here
//!
//! `momo_t3::with_t3_lifecycle_tx` must be entered with the cloud host id
//! resolved **before** the transaction opens, and re-checked inside it — the
//! same two-step `routes::work_sessions::end` performs (and the same 409 when
//! the two disagree). Skipping the ladder for a T3 session would write a
//! settlement outside the advisory that orders settlements, so the branch is
//! reproduced rather than simplified away ([`Ready::machine`]).
//!
//! ## What this module does not do
//!
//! It does not call a provider, hold a credential, or read one (ADR-0004): the
//! whole execution is a local Postgres lifecycle transition. That is one of the
//! three properties that chose this tool — see `momo_agent::tools`.

use momo_agent::tools::{
    ToolCall, ToolResult, CARD_SUGGEST, MEMORY_SUGGEST, WORK_SESSION_END,
    WORK_SESSION_LOGIN_HANDOFF, WORK_SESSION_SPAWN,
};
use momo_db::{sqlx, DbError, PgConnection, PgPool};
use momo_messaging::{
    cent_channel, dm_unavailable_in_tx, find_client_message_in_tx, lock_channel_counter_in_tx,
    send_message_in_tx, send_run_line_in_tx, send_thread_notice_in_tx, DmWriter, MessageType,
    NewMessage, DM_UNAVAILABLE_MESSAGE,
};
use momo_outbox::{emit_outbox, hold_claimed_job_in_tx, ClaimedAgentJob, OutboxKind};
use momo_t3::work_control::{
    bind_control_session_in_tx, control_event_payload, insert_work_control_in_tx,
    mark_control_dispatched_in_tx, remote_host_owner_in_tx, remote_host_refuses_tool_in_tx,
    spawn_host_ineligible_reason_in_tx, validated_label, validated_tool_key, NewWorkControl,
    KIND_SPAWN, STATUS_APPROVED,
};
use momo_t3::{
    acquire_slot_in_tx, allocate_uuid_v7, card_props, cloud_host_id_for_host,
    cloud_host_id_for_host_in_tx, cloud_host_id_for_session_in_tx,
    create_work_session_with_id_in_tx, end_work_session_in_tx, is_active_channel_member_in_tx,
    latest_control_window_in_tx, lifecycle_payload, lock_work_session_detail_in_tx,
    resolve_cloud_host_id, start_usage_in_tx, terminate_in_tx, update_session_card_props_in_tx,
    work_session_scope_in_tx, work_tool_is_enabled_in_tx, ControlWindowEndReason, NewWorkSession,
    T3Error, T3LockLadder, TerminationReason,
};
use uuid::Uuid;

use crate::job_tx::{with_job_tx, with_tool_tx, JobTxError};
use crate::t3_as_db;

/// Everything an execution needs to name itself in the timeline.
#[derive(Debug, Clone)]
pub struct ToolContext {
    pub workspace_id: Uuid,
    pub run_id: Uuid,
    pub channel_id: Uuid,
    /// The agent — the `tool_result` message's author, because the tool call was
    /// the agent's utterance and its outcome belongs to the same speaker.
    pub agent_member_id: Uuid,
    /// The human whose authority the tool runs with.
    pub approved_by: Uuid,
    /// ADR-0125 D6-A (#1114) — the host the approver chose, when the approval
    /// asked. `None` means the call's own `host_id` argument stands.
    pub approved_host_id: Option<Uuid>,
    /// `MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED` (#3431, ADR-0193 D18): off
    /// keeps Claude Code off every shared (workspace-scoped or cloud) host.
    pub claude_subscription_agents_enabled: bool,
}

/// Whose call it is (ADR-0245 CQ6-1). The call id makes the difference.
#[derive(Debug, Clone)]
pub(crate) enum CallOf {
    /// A person approved it, so it stands on the job, the same at every attempt: what it returned can be looked for.
    Approved(ClaimedAgentJob),
    /// It needed nobody's word, or was refused without asking anybody, and the model made its id up for this attempt.
    /// So the job is told the id, and whoever takes the job over answers with that call's result
    /// (`AgentWorker::end_what_was_left`). An approved call must not leave its id there: after it the model goes on.
    Turn(ClaimedAgentJob),
}

impl CallOf {
    fn job(&self) -> &ClaimedAgentJob {
        match self {
            CallOf::Approved(job) | CallOf::Turn(job) => job,
        }
    }
}

/// Run an approved tool call and record its `tool_result` in the channel, in one
/// transaction — for nobody's job.
///
/// Never returns `Err` for a *tool* failure — a refused or impossible tool call
/// is a [`ToolResult`] with `is_error: true`, because that is what the model
/// must be shown next. `Err` is reserved for a database failure, which is the
/// worker's problem and gets the worker's retry. Nor for a conversation that takes
/// nothing new, which is told in its own sentence and in no line.
pub async fn execute(
    pool: &PgPool,
    context: &ToolContext,
    call: &ToolCall,
) -> Result<ToolResult, DbError> {
    let cap = momo_agent::DEFAULT_TOOL_RESULT_MAX_CHARS;
    match execute_with_output_cap(pool, context, call, cap, None).await {
        Ok(result) => {
            Ok(result.unwrap_or_else(|| ToolResult::error(&call.call_id, DM_UNAVAILABLE_MESSAGE)))
        }
        Err(JobTxError::Db(error)) => Err(error),
        // there is no job it could have lost
        Err(JobTxError::NotMine) => Err(DbError::from(sqlx::Error::RowNotFound)),
    }
}

/// Like [`execute`], for a job, and with an explicit character cap on the `tool_result`
/// channel message (`props.output` and `body`, #7366). The returned
/// [`ToolResult`] of a call that has just run preserves the original uncapped `output` so model
/// continuations and direct tool answers are never truncated.
///
/// `None`: nothing new can be said in the conversation (ADR-0241 D6, #8175). The tool has not run, no line says so, and the
/// caller ends the turn.
pub(crate) async fn execute_with_output_cap(
    pool: &PgPool,
    context: &ToolContext,
    call: &ToolCall,
    max_output_chars: usize,
    of: Option<CallOf>,
) -> Result<Option<ToolResult>, JobTxError> {
    let tx = ToolTx {
        context: context.clone(),
        call_id: call.call_id.clone(),
        max_output_chars,
        of,
    };
    match tx.look_before(pool).await? {
        Before::Shut => return Ok(None),
        Before::Returned(returned) => return Ok(Some(returned)),
        Before::Nothing => {}
    }
    let ready = prepare(pool, context, call).await?;
    tx.run(pool, ready).await.map(Some)
}

/// Record a call that is refused **before** any approval (ADR-0188 R0.1 A′, `ToolDisposition::Refused`): the
/// answer stands beside the call exactly as an executed one's does.
pub(crate) async fn record_refusal(
    pool: &PgPool,
    context: &ToolContext,
    refusal: ToolResult,
    max_output_chars: usize,
    job: &ClaimedAgentJob,
) -> Result<ToolResult, JobTxError> {
    let tx = ToolTx {
        context: context.clone(),
        call_id: refusal.call_id.clone(),
        max_output_chars,
        of: Some(CallOf::Turn(job.clone())),
    };
    tx.run(pool, Ready::Said(refusal)).await
}

/// The one transaction of a call: what the tool does, the line that says so, and last of all the job.
#[derive(Clone)]
struct ToolTx {
    context: ToolContext,
    call_id: String,
    max_output_chars: usize,
    /// `None`: nobody's.
    of: Option<CallOf>,
}

/// What the model hears of an approved call whose line somebody has deleted.
const RESULT_DELETED: &str = "This call has already run once, and its result was deleted from the \
     conversation. It is not run again.";

/// What is known of a call ahead of everything that is read, refused or locked for it.
enum Before {
    /// Nothing new can be said in the conversation: the tool does not run.
    Shut,
    /// An approved call has run at an earlier attempt of its job, and returned this. What was true of it then need not be
    /// true any more.
    Returned(ToolResult),
    /// It is still to be run.
    Nothing,
}

/// The line of a call in the room.
enum ResultLine {
    /// It stands there: the call ran at an earlier attempt of its job, and returned this.
    Stands(ToolResult),
    /// It is still to be written, under this `client_msg_id`.
    ToWrite(Uuid),
}

impl ToolTx {
    async fn run(&self, pool: &PgPool, ready: Ready) -> Result<ToolResult, JobTxError> {
        let job = self.of.as_ref().map(CallOf::job);
        let machine = ready.machine();
        let workspace_id = self.context.workspace_id;
        with_tool_tx(pool, workspace_id, job, machine.as_ref(), |conn| {
            let (tx, ready) = (self.clone(), ready.clone());
            Box::pin(async move { tx.run_in_tx(conn, ready).await })
        })
        .await
    }

    /// The database may undo this and have it written again, so nothing here reaches out of it.
    async fn run_in_tx(
        &self,
        conn: &mut PgConnection,
        ready: Ready,
    ) -> Result<ToolResult, JobTxError> {
        let result = match self.result_line_in_tx(conn).await? {
            ResultLine::Stands(returned) => returned,
            ResultLine::ToWrite(line) => {
                let result = ready.run_in_tx(conn, &self.context, &self.call_id).await?;
                let cap = self.max_output_chars;
                write_result_in_tx(conn, &self.context, &result, cap, line).await?;
                result
            }
        };
        self.hold_job_in_tx(conn).await?;
        Ok(result)
    }

    /// The last statement. The work of an owner that has lost the job meanwhile is undone here, all of it.
    async fn hold_job_in_tx(&self, conn: &mut PgConnection) -> Result<(), JobTxError> {
        match &self.of {
            Some(CallOf::Approved(job)) => hold_claimed_job_in_tx(conn, job, None).await?,
            Some(CallOf::Turn(job)) => {
                hold_claimed_job_in_tx(conn, job, Some(&self.call_id)).await?;
            }
            None => {}
        }
        Ok(())
    }

    /// The look before the call. It is a transaction of its own: `memory_suggest` does its part before the one of the call
    /// opens, and in that one whoever ends a session or opens one has the session, or a place for it, before the room's
    /// counter.
    async fn look_before(&self, pool: &PgPool) -> Result<Before, JobTxError> {
        let tx = self.clone();
        with_job_tx(pool, self.context.workspace_id, move |conn| {
            Box::pin(async move {
                let (workspace, room) = (tx.context.workspace_id, tx.context.channel_id);
                if dm_unavailable_in_tx(conn, workspace, room, DmWriter::AgentOrServer).await? {
                    return Ok(Before::Shut);
                }
                let ResultLine::Stands(returned) = tx.result_line_in_tx(conn).await? else {
                    return Ok(Before::Nothing);
                };
                tx.hold_job_in_tx(conn).await?;
                Ok(Before::Returned(returned))
            })
        })
        .await
    }

    /// The line of this call. An approved one may have it already, from an earlier attempt of its job; it goes by the
    /// call's id. A line that is older than the job is another call's: some providers number their calls from the start in
    /// every answer, and this one was only asked for, and approved, after that line was written. Then the line of this
    /// one goes by the id and the job.
    async fn result_line_in_tx(&self, conn: &mut PgConnection) -> Result<ResultLine, DbError> {
        let key = |name: &str| result_message_id(self.context.run_id, name);
        let by_id = key(&self.call_id);
        let Some(CallOf::Approved(job)) = &self.of else {
            return Ok(ResultLine::ToWrite(by_id));
        };
        let by_job = key(&format!("{} of job {}", self.call_id, job.id));
        for line in [by_id, by_job] {
            let (channel, agent) = (self.context.channel_id, self.context.agent_member_id);
            let Some(stands) = find_client_message_in_tx(conn, channel, agent, line).await? else {
                return Ok(ResultLine::ToWrite(line));
            };
            if stands.created_at >= job.created_at {
                // 방에 남은 줄이 결과의 유일한 기록이라(실행과 승인에는 결과가 없어요) 금칙어가 있는 공간에서는 다시 시작한
                // 일감이 가린 글을 받아요. 처음에 이어서 받는 결과는 적힌 그대로예요 (ADR-0241 10절, #8175).
                return Ok(ResultLine::Stands(match stands.body {
                    Some(output) => ToolResult {
                        call_id: self.call_id.clone(),
                        output,
                        is_error: stands.props["is_error"] == serde_json::Value::Bool(true),
                    },
                    None => ToolResult::error(&self.call_id, RESULT_DELETED),
                }));
            }
        }
        Ok(ResultLine::ToWrite(by_job))
    }
}

/// A call about which everything is read. What is left of it is one transaction.
#[derive(Clone)]
enum Ready {
    /// Only to say this: the call is refused, or its tool has done its part already (`memory_suggest`).
    Said(ToolResult),
    EndSession {
        session_id: Uuid,
        cloud_host_id: Option<Uuid>,
    },
    LoginHandoff {
        session_id: Uuid,
    },
    Spawn(Box<SpawnInTx>),
    Suggest(momo_agent::card_suggest::ValidatedSuggestion),
}

/// Read what a call needs, and refuse one that cannot run.
async fn prepare(pool: &PgPool, context: &ToolContext, call: &ToolCall) -> Result<Ready, DbError> {
    // An unknown tool is answered, not executed. The catalog is deliberately one
    // entry (see `momo_agent::tools`), so this is the arm every *other* declared
    // tool takes — by name, so the model learns what happened rather than
    // seeing a silent success.
    if !momo_agent::is_executable(&call.name) {
        return Ok(Ready::Said(ToolResult::error(
            &call.call_id,
            format!(
                "Tool `{}` is declared but this server cannot execute it.",
                call.name
            ),
        )));
    }

    match momo_agent::tools::normalize(&call.name).as_str() {
        name if name == momo_agent::tools::normalize(WORK_SESSION_END) => {
            end_session(pool, context, call).await
        }
        name if name == momo_agent::tools::normalize(WORK_SESSION_SPAWN) => {
            spawn_session(pool, context, call).await
        }
        name if name == momo_agent::tools::normalize(WORK_SESSION_LOGIN_HANDOFF) => {
            Ok(login_handoff(call))
        }
        name if name == momo_agent::tools::normalize(CARD_SUGGEST) => Ok(card_suggest(call)),
        name if name == momo_agent::tools::normalize(MEMORY_SUGGEST) => {
            memory_suggest(pool, context, call).await.map(Ready::Said)
        }
        // Unreachable while the catalog has one entry, and deliberately not a
        // `panic!`: a catalog entry added without an executor must degrade to a
        // message, never take the worker down.
        _ => Ok(Ready::Said(ToolResult::error(
            &call.call_id,
            format!("Tool `{}` has no executor.", call.name),
        ))),
    }
}

impl Ready {
    /// The locks of the paid machine this call touches, taken before anything else. The same ladders
    /// `routes::work_sessions` takes: an end may reach `t3_terminate`, which appends a `credit_entry`; a session on
    /// such a machine takes one of the workspace's places (`lockWorkPool: targetCloudHostID != nil`).
    fn machine(&self) -> Option<T3LockLadder> {
        match self {
            Ready::EndSession { cloud_host_id, .. } => {
                Some(T3LockLadder::host((*cloud_host_id)?).with_workspace_credit())
            }
            Ready::Spawn(spawn) => {
                Some(T3LockLadder::host(spawn.expected_cloud_host_id?).with_work_pool())
            }
            Ready::Said(_) | Ready::LoginHandoff { .. } | Ready::Suggest(_) => None,
        }
    }

    /// Do it. A tool that fails is undone by itself, and the failure is its result; when the database could not do it
    /// ([`Self::failure`]), the whole transaction is undone.
    async fn run_in_tx(
        self,
        conn: &mut PgConnection,
        context: &ToolContext,
        call_id: &str,
    ) -> Result<ToolResult, JobTxError> {
        if let Ready::Said(result) = self {
            return Ok(result);
        }
        let mut savepoint = sqlx::Connection::begin(&mut *conn).await?;
        let error = match self
            .clone()
            .attempt_in_tx(&mut savepoint, context, call_id)
            .await
        {
            Ok(result) => {
                savepoint.commit().await?;
                return Ok(result);
            }
            Err(error) => error,
        };
        let Some(failure) = self.failure(call_id, &error) else {
            return Err(error.into());
        };
        savepoint.rollback().await?;
        Ok(failure)
    }

    async fn attempt_in_tx(
        self,
        conn: &mut PgConnection,
        context: &ToolContext,
        call_id: &str,
    ) -> Result<ToolResult, T3Error> {
        match self {
            Ready::Said(result) => Ok(result),
            Ready::EndSession {
                session_id,
                cloud_host_id,
            } => {
                end_session_in_tx(
                    conn,
                    context.workspace_id,
                    context.approved_by,
                    session_id,
                    cloud_host_id,
                    call_id,
                    context.channel_id,
                )
                .await
            }
            Ready::LoginHandoff { session_id } => {
                Ok(login_handoff_in_tx(conn, context.workspace_id, session_id, call_id).await?)
            }
            Ready::Spawn(spawn) => spawn_session_in_tx(conn, *spawn).await,
            Ready::Suggest(suggestion) => {
                Ok(card_suggest_in_tx(conn, context, call_id, &suggestion).await?)
            }
        }
    }

    /// What the model hears of a tool that failed, phrased without internals. `None`: the database could not do it
    /// now — a deadlock, a connection that broke — which says nothing about the call.
    fn failure(&self, call_id: &str, error: &T3Error) -> Option<ToolResult> {
        if matches!(error, T3Error::Db(error) if !refuses_the_statement(error)) {
            return None;
        }
        let output = match self {
            Ready::EndSession { .. } => format!("Could not end the work session: {error}"),
            Ready::Spawn(_) => format!("Could not start the work session: {error}"),
            // A read that failed says so. Guessing 「완료」 here would be the worst
            // possible direction, for exactly the reason `expired` has its own
            // sentence.
            Ready::LoginHandoff { .. } => {
                "Could not read the control window ledger for this session. \
                 Re-check the screen before assuming the sign-in completed."
                    .to_string()
            }
            Ready::Said(_) | Ready::Suggest(_) => return None,
        };
        Some(ToolResult::error(call_id, output))
    }
}

/// Does the database refuse the statement itself — its data, a constraint, a right, a trigger? Then it would refuse it
/// again (SQLSTATE classes 22, 23, 42 and P0).
fn refuses_the_statement(error: &DbError) -> bool {
    let DbError::Sqlx(sqlx::Error::Database(error)) = error else {
        return false;
    };
    let class = error
        .code()
        .and_then(|code| code.get(..2).map(str::to_owned));
    matches!(class.as_deref(), Some("22" | "23" | "42" | "P0"))
}

/// `card_suggest` — post a client-command card for the person who asked
/// (ADR-0186 증보 G1~G3, GC-6 #2947).
///
/// The worker half of the pair whose hosted half is `oort_card_suggest`, and it
/// calls the same `momo_agent::card_suggest` functions for everything that
/// decides *what* is posted: the argument gate, the requester, the props, the
/// label. What differs is only plumbing the worker already owns:
///
/// * **where** — the trigger message's channel and thread (G1 「트리거 메시지
///   자리」), read from the run row with the requester, and required to be the
///   run's own channel;
/// * **the key** — `momo_agent::card_suggest::worker_card_client_msg_id(run,
///   call_id)`, a third key space beside this module's `call_message_id` and
///   `result_message_id`, so a replayed turn re-posts nothing and none of the
///   three rows can swallow another.
///
/// It runs with no approval card (`ApprovalReason::SuggestionOnly`) because it
/// writes one message and runs nothing: no PTY, no provider link, no settings
/// route. The card's single write is `send_thread_notice_in_tx` (seq + message + outbox),
/// and the `tool_result` stands beside it in the same transaction, as for every other tool.
///
/// Refusals are `ToolResult::error` — the model must read them — and write no
/// card: a bad argument is refused before the transaction, and a run with no human
/// requester (an agent-to-agent delegation, a work run) is refused inside it
/// before the send.
fn card_suggest(call: &ToolCall) -> Ready {
    use momo_agent::card_suggest::{suggestion_refusal_output, validate_suggestion};

    match validate_suggestion(&call.arguments, &[]) {
        Ok(suggestion) => Ready::Suggest(suggestion),
        Err(refusal) => Ready::Said(ToolResult::error(
            &call.call_id,
            suggestion_refusal_output(refusal),
        )),
    }
}

async fn card_suggest_in_tx(
    conn: &mut PgConnection,
    context: &ToolContext,
    call_id: &str,
    suggestion: &momo_agent::card_suggest::ValidatedSuggestion,
) -> Result<ToolResult, DbError> {
    use momo_agent::card_suggest::{
        suggestion_refusal_output, suggestion_requester_in_tx, suggestion_tool_output,
        worker_card_client_msg_id, SuggestionRefusal,
    };
    use momo_workspace_actions::card_suggest::command_suggest_props_in_tx;

    let workspace_id = context.workspace_id;
    let run_id = context.run_id;
    let channel_id = context.channel_id;
    let agent_member_id = context.agent_member_id;
    let refused = |refusal| {
        Ok(ToolResult::error(
            call_id,
            suggestion_refusal_output(refusal),
        ))
    };

    let Some(requester) = suggestion_requester_in_tx(conn, workspace_id, run_id).await? else {
        return refused(SuggestionRefusal::NoHumanRequester);
    };
    let props = match command_suggest_props_in_tx(
        conn,
        workspace_id,
        channel_id,
        requester.member_id,
        agent_member_id,
        suggestion,
    )
    .await?
    {
        Ok(props) => props,
        Err(refusal) => return refused(refusal),
    };
    // #4646 (ADR-0148 증보, ADR-0186 증보 v6 R-c): the chip stands where the run's answer
    // stands, decided in one place (`momo_agent::answer_place_root`): the request's thread,
    // a new thread under the request at a channel's top level, the main flow in a 1:1 DM
    // or when the thread's root (or the request) was deleted since (#2959 M1). A trigger
    // in another channel (not a shape any producer writes today) has no thread here, so
    // the place function, which only reads a trigger of the run's own channel, says
    // main flow rather than guessing.
    let root_id = if requester.channel_id == channel_id {
        momo_agent::run_answer_root_in_tx(conn, workspace_id, run_id).await?
    } else {
        None
    };
    // With the thread rollup + `thread.updated` when it is a reply.
    // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요.
    let line = momo_messaging::mask_agent_line_in_tx(
        conn,
        workspace_id,
        NewMessage {
            channel_id,
            author_member_id: agent_member_id,
            message_type: MessageType::Text,
            body: Some(suggestion.body().to_string()),
            props,
            root_id,
            reply_to_id: None,
            client_msg_id: Some(worker_card_client_msg_id(run_id, call_id)),
            run_id: Some(run_id),
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;
    send_thread_notice_in_tx(conn, workspace_id, line).await?;
    Ok(ToolResult::ok(
        call_id,
        suggestion_tool_output(
            &requester.display_name,
            suggestion.label(),
            suggestion.command_id(),
        ),
    ))
}

/// `memory_suggest` — propose 「기억해 둘게요」 (ADR-0196 D4, #3169).
///
/// The agent proposes; a person decides. Two steps, on purpose in two different sessions:
///
/// 1. **read tx** (the worker's own session, tenant explicit in the statement): the `#numbers` the
///    model cited become message ids **of the run's channel** ([`momo_agent::memory_suggest::resolve_evidence`]).
///    This is a handle→id translation, not a permission check: a number from any other channel
///    resolves to nothing and the call is refused before the database is asked to store anything.
/// 2. **memory tx** (`SET LOCAL ROLE momo_memory`): `mem_propose_item`. The agent, the channel and
///    the requester are the run row's; the database re-checks every evidence message (this run's
///    channel, near the trigger, live, unedited, written by a person), the switches and the rate
///    limit. No `mem_*` row is ever touched with the bypass bit on (ADR-0196 D6-6).
///
/// No card of its own (`ApprovalReason::SuggestionOnly`): the one write is a *pending* proposal that
/// nothing reads until a person accepts it. Refusals are `ToolResult::error` — the model must read
/// them — and store nothing.
///
/// The one tool whose work is not in the transaction of its `tool_result` (ADR-0245 CQ6-1): `momo_memory` may not
/// write that line.
async fn memory_suggest(
    pool: &PgPool,
    context: &ToolContext,
    call: &ToolCall,
) -> Result<ToolResult, DbError> {
    use momo_agent::memory as mem;
    use momo_agent::memory_suggest as ms;

    let suggestion = match ms::validate_suggestion(&call.arguments) {
        Ok(suggestion) => suggestion,
        Err(ms::InvalidArguments) => {
            return Ok(ToolResult::error(
                &call.call_id,
                ms::OUTPUT_INVALID_ARGUMENTS,
            ))
        }
    };
    let (workspace_id, run_id, channel_id) =
        (context.workspace_id, context.run_id, context.channel_id);

    let seqs = suggestion.evidence_seqs.clone();
    let resolved = momo_db::with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move { ms::resolve_evidence(conn, workspace_id, channel_id, &seqs).await })
    })
    .await?;
    let Some(evidence_ids) = resolved else {
        return Ok(ToolResult::error(
            &call.call_id,
            ms::OUTPUT_UNKNOWN_EVIDENCE,
        ));
    };

    let sensitive_kind = mem::detect_sensitive_shape(&suggestion.text).or_else(|| {
        suggestion
            .subject
            .as_deref()
            .and_then(mem::detect_sensitive_shape)
    });
    let proposed = mem::with_memory_tx_bounded(pool, workspace_id, 2_000, 10_000, move |conn| {
        Box::pin(async move { ms::propose(conn, run_id, &suggestion, &evidence_ids).await })
    })
    .await;
    match proposed {
        Ok(Some(_)) => Ok(ToolResult::ok(&call.call_id, ms::OUTPUT_PROPOSED)),
        Ok(None) => Ok(ToolResult::ok(&call.call_id, ms::OUTPUT_DUPLICATE)),
        Err(error) => match ms::Refusal::classify(&error) {
            Some(refusal) => {
                if refusal == ms::Refusal::Content {
                    if let Some(kind) = sensitive_kind {
                        tracing::info!(
                            run_id = %run_id,
                            channel_id = %channel_id,
                            kind = kind.as_str(),
                            "memory_suggest: proposal refused by sensitive input filter"
                        );
                    }
                }
                Ok(ToolResult::error(
                    &call.call_id,
                    ms::refusal_output(refusal),
                ))
            }
            None => Err(error),
        },
    }
}

/// `work.session.login_handoff` — report how the person's intervention ended
/// (LIVE-4 / ADR-0004 증보 3 D3).
///
/// ## What "executing" means for a tool whose action is a person
///
/// Nothing here opens a window, dials a screen or touches a run. By the time
/// this runs a human has already decided — approving the card is what resumed
/// the agent — and the only thing left to do is tell the model **which of the
/// three boundary endings happened**, because they are not interchangeable:
///
/// * `returned` and a bare approval both mean the person said they finished.
///   The design canon's 명시 버튼 주동선 makes those the same signal, and the
///   card a reader is looking at says the same thing, so this must not disagree
///   with it.
/// * `expired` means the lease lapsed with nobody saying they were done. That is
///   「중단·완료 불확실」 and the sentence has to forbid the assumption, or the
///   agent walks on across a login screen it never got past.
/// * `session_ended` means there is nothing left to go back to.
///
/// ## Why it reads the ledger rather than trusting the decision
///
/// The approval only records that a person pressed a button. Whether a control
/// window stood, and how it closed, is a fact only 076 holds — and the ledger is
/// the SoT, the boundary envelope merely its transport. A tool result derived
/// from the decision alone would report `returned` for a window that had
/// actually lapsed underneath it.
///
/// Every settled branch is `ToolResult::ok`. None of them is a tool failure: an
/// intervention that lapsed is news the model must act on, not an error it
/// should retry, and marking it `is_error` would paint a person walking away as
/// a fault (ADR-0132's rule about silence, one surface over).
fn login_handoff(call: &ToolCall) -> Ready {
    match session_id_argument(call) {
        Some(session_id) => Ready::LoginHandoff { session_id },
        None => Ready::Said(ToolResult::error(
            &call.call_id,
            "work.session.login_handoff requires a `session_id` argument containing a UUID.",
        )),
    }
}

fn session_id_argument(call: &ToolCall) -> Option<Uuid> {
    let raw = call.arguments.get("session_id")?.as_str()?;
    Uuid::parse_str(raw.trim()).ok()
}

async fn login_handoff_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
    call_id: &str,
) -> Result<ToolResult, DbError> {
    let output = match latest_control_window_in_tx(conn, workspace_id, session_id).await? {
        None => {
            "The person reported the intervention complete. No control window was opened in \
             this deployment, so continue from the session's own screen state."
        }
        Some(window) if window.ended_at_ms.is_none() => {
            "A person still holds this session's screen. Wait for the boundary event before \
             acting on the session."
        }
        Some(window) => match window.end_reason {
            Some(ControlWindowEndReason::Returned) => {
                "The person finished and handed the screen back. Continue as signed in."
            }
            Some(ControlWindowEndReason::Expired) => {
                "The handoff lapsed with no completion signal. Do NOT assume the sign-in \
                 succeeded: re-check the screen and only then continue."
            }
            Some(ControlWindowEndReason::SessionEnded) => {
                "The work session ended while the handoff was open, so the sign-in did not \
                 complete here."
            }
            // 076's CHECK makes an ended window without a reason
            // unrepresentable. Answering the unreachable branch with the
            // cautious sentence rather than the confident one keeps the failure
            // direction right if that ever stops being true.
            None => {
                "The handoff ended without a recorded reason. Re-check the screen before \
                 assuming the sign-in succeeded."
            }
        },
    };

    Ok(ToolResult::ok(call_id, output))
}

/// `work.session.end` — end a work session, settling its T3 ledger.
async fn end_session(
    pool: &PgPool,
    context: &ToolContext,
    call: &ToolCall,
) -> Result<Ready, DbError> {
    let Some(session_id) = session_id_argument(call) else {
        return Ok(Ready::Said(ToolResult::error(
            &call.call_id,
            "work.session.end requires a `session_id` argument containing a UUID.",
        )));
    };
    // Resolved without a lock; the transaction re-reads it under the ladder and
    // refuses if it moved (`routes::work_sessions::end`).
    let cloud_host_id = resolve_cloud_host_id(pool, context.workspace_id, session_id)
        .await
        .map_err(t3_as_db)?;
    Ok(Ready::EndSession {
        session_id,
        cloud_host_id,
    })
}

/// The authorization + settlement, mirroring `work_sessions::end_in_tx`.
#[allow(clippy::too_many_arguments)]
async fn end_session_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    session_id: Uuid,
    expected_cloud_host_id: Option<Uuid>,
    call_id: &str,
    run_channel_id: Uuid,
) -> Result<ToolResult, T3Error> {
    if cloud_host_id_for_session_in_tx(conn, workspace_id, session_id).await?
        != expected_cloud_host_id
    {
        return Ok(ToolResult::error(
            call_id,
            "Work session cloud lifecycle changed; ask again.",
        ));
    }

    if expected_cloud_host_id.is_some() {
        // Authorization WITHOUT the session row lock — `t3_terminate` owns the
        // `usage → session` rungs and must take them after this prelude's
        // `credit → cloud host`. Taking the session row here inverts that order.
        let Some((owner_member_id, _host_id, channel_id)) =
            work_session_scope_in_tx(conn, workspace_id, session_id).await?
        else {
            return Ok(ToolResult::error(call_id, "Work session not found."));
        };
        if owner_member_id != actor_member_id {
            return Ok(ToolResult::error(
                call_id,
                "Only the session owner can end it, and the approver is not the owner.",
            ));
        }
        if !is_active_channel_member_in_tx(conn, workspace_id, channel_id, owner_member_id).await? {
            return Ok(ToolResult::error(
                call_id,
                "Active channel membership required.",
            ));
        }
        terminate_in_tx(conn, workspace_id, session_id, TerminationReason::Ended).await?;
    }

    let Some((existing, root_seq)) =
        lock_work_session_detail_in_tx(conn, workspace_id, session_id).await?
    else {
        return Ok(ToolResult::error(call_id, "Work session not found."));
    };
    // ADR-0190 D4 (#2793): ending is a control. A shared local pane accepts
    // none from an agent — the person closes their own pane.
    if existing.origin == "local_pty" {
        return Ok(ToolResult::error(
            call_id,
            "A shared local session accepts no work control.",
        ));
    }
    if existing.member_id != actor_member_id {
        return Ok(ToolResult::error(
            call_id,
            "Only the session owner can end it, and the approver is not the owner.",
        ));
    }
    if !is_active_channel_member_in_tx(conn, workspace_id, existing.channel_id, existing.member_id)
        .await?
    {
        return Ok(ToolResult::error(
            call_id,
            "Active channel membership required.",
        ));
    }
    // Already ended: the same idempotent success the route answers with. A tool
    // call retried after a lease takeover must not read as a failure.
    if existing.status == "ended" {
        return Ok(ToolResult::ok(
            call_id,
            format!("Work session `{}` was already ended.", existing.label),
        ));
    }
    // The run's channel is not the session's: the agent is reaching outside the
    // room it was asked in. Refused even though the approver is the owner,
    // because the approval card a person read named this channel.
    if existing.channel_id != run_channel_id {
        return Ok(ToolResult::error(
            call_id,
            "Work session belongs to a different channel than this run.",
        ));
    }

    // The room's counter before the card of the session, like every write in a room (CQ2-7): the line that says what
    // happened here needs it at the end.
    lock_channel_counter_in_tx(conn, existing.channel_id).await?;
    let Some(ended) = end_work_session_in_tx(conn, workspace_id, session_id, None).await? else {
        return Ok(ToolResult::error(
            call_id,
            "Work session state changed; ask again.",
        ));
    };

    let props = card_props(
        ended.id,
        &ended.tool,
        &ended.label,
        "ended",
        ended.ended_at_ms,
        ended.exit_code,
        None,
        None,
    );
    update_session_card_props_in_tx(
        conn,
        workspace_id,
        ended.root_message_id,
        &props.to_string(),
    )
    .await?;

    emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &lifecycle_payload(
            &cent_channel(workspace_id, ended.channel_id),
            "work.session.ended",
            &ended,
            root_seq,
        ),
        Some(ended.channel_id),
    )
    .await
    .map_err(|error| T3Error::from(DbError::from(error)))?;

    Ok(ToolResult::ok(
        call_id,
        format!("Ended work session `{}` ({}).", ended.label, ended.tool),
    ))
}

// ---------------------------------------------------------------------------
// work.session.spawn (#1114)
// ---------------------------------------------------------------------------

/// The validated arguments of a `work.session.spawn` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnArguments {
    pub tool: String,
    pub label: String,
    /// The host the **model** proposed, which the approver may replace.
    pub host_id: Option<Uuid>,
}

/// The argument validator (the second of the three pieces #1114 required).
///
/// It answers a `&'static str` rather than an error type because every rejection
/// here becomes a `tool_result` the model reads: the sentence *is* the return
/// value, and one that says "which host?" is what makes the next turn better
/// than the last.
///
/// `host_id` is deliberately permissive about absence and strict about shape: a
/// missing host is the normal case (the approver picks), while a present one
/// that is not a uuid is a model mistake worth naming rather than dropping.
pub fn spawn_arguments(arguments: &serde_json::Value) -> Result<SpawnArguments, &'static str> {
    let Some(object) = arguments.as_object() else {
        return Err("work.session.spawn requires an arguments object.");
    };
    let Some(tool) = object.get("tool").and_then(serde_json::Value::as_str) else {
        return Err("work.session.spawn requires a `tool` argument, e.g. \"codex\".");
    };
    let tool = validated_tool_key(tool)
        .map_err(|_| "`tool` must be a lowercase tool key such as `codex` or `claude`.")?;
    let Some(label) = object.get("label").and_then(serde_json::Value::as_str) else {
        return Err("work.session.spawn requires a `label` argument naming the session.");
    };
    let label = validated_label(label).map_err(|_| "`label` must contain 1 to 120 characters.")?;

    let host_id = match object.get("host_id") {
        None | Some(serde_json::Value::Null) => None,
        Some(value) => {
            let Some(host_id) = value
                .as_str()
                .map(str::trim)
                .and_then(|raw| Uuid::parse_str(raw).ok())
            else {
                return Err(
                    "`host_id` must be a work host UUID, or omitted so the approver picks.",
                );
            };
            Some(host_id)
        }
    };
    Ok(SpawnArguments {
        tool,
        label,
        host_id,
    })
}

/// `work.session.spawn` — start a tool in a new work session on a chosen host.
///
/// ## Why the session is created here and not by a daemon
///
/// The REST ledger's spawn is a message to a host: the daemon starts the tool,
/// creates the session, and acks. That path stays exactly as Swift has it. This
/// executor is the **in-process** half the tool loop needs, and it does what
/// Swift's `resume` does (`WorkSessionRoutes.swift:1940-1959`): create the
/// session first, then write the `work_control` spawn row **bound to it**, so a
/// daemon watching `work.control.dispatched` is told which session to attach the
/// tool it starts to. One ledger, two orders of arrival — not two ledgers.
///
/// ## The three authorities, kept apart
///
/// * the **agent** proposed it (`context.agent_member_id` authors the result);
/// * a **human** authorised it, and chose where (`context.approved_host_id`);
/// * the session belongs to the agent's **owner human**, which is the member
///   every check below is made for. That is Swift's `sessionOwnerMemberID =
///   binding.ownerHumanID`, and it is why an approver from another team cannot
///   turn a colleague's agent into a session on their own laptop.
async fn spawn_session(
    pool: &PgPool,
    context: &ToolContext,
    call: &ToolCall,
) -> Result<Ready, DbError> {
    let refused = |message| Ok(Ready::Said(ToolResult::error(&call.call_id, message)));
    let arguments = match spawn_arguments(&call.arguments) {
        Ok(arguments) => arguments,
        Err(message) => return refused(message),
    };
    // The human's pick wins over the model's proposal. Both absent is a refusal
    // rather than a guess: picking a host on the agent's behalf would make the
    // approval card decorative.
    let Some(host_id) = context.approved_host_id.or(arguments.host_id) else {
        return refused(
            "No work host was chosen for this spawn. Ask the person approving to \
             pick a host, or name one with `host_id`.",
        );
    };

    let workspace_id = context.workspace_id;
    let agent_member_id = context.agent_member_id;
    let owner = momo_db::with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            momo_t3::work_control::agent_owner_human_in_tx(conn, workspace_id, agent_member_id)
                .await
                .map_err(t3_as_db)
        })
    })
    .await?;
    let Some(owner_member_id) = owner else {
        return refused("This agent has no active human owner, so it cannot own a work session.");
    };

    // Resolved without a lock; the transaction re-reads it under the ladder and
    // refuses if it moved — the same two-step `routes::work_sessions::create`
    // performs.
    let expected_cloud_host_id = cloud_host_id_for_host(pool, workspace_id, host_id)
        .await
        .map_err(t3_as_db)?;

    Ok(Ready::Spawn(Box::new(SpawnInTx {
        workspace_id,
        owner_member_id,
        agent_member_id,
        approved_by: context.approved_by,
        channel_id: context.channel_id,
        host_id,
        expected_cloud_host_id,
        arguments,
        call_id: call.call_id.clone(),
        claude_subscription_agents_enabled: context.claude_subscription_agents_enabled,
    })))
}

#[derive(Clone)]
struct SpawnInTx {
    workspace_id: Uuid,
    owner_member_id: Uuid,
    agent_member_id: Uuid,
    /// Whose authority opened the gate: the person who decided the card, the
    /// owner whose standing auto-approval did, or — for a G6 exemption — the
    /// agent itself (`ToolContext::approved_by`).
    approved_by: Uuid,
    channel_id: Uuid,
    host_id: Uuid,
    expected_cloud_host_id: Option<Uuid>,
    arguments: SpawnArguments,
    call_id: String,
    claude_subscription_agents_enabled: bool,
}

/// The eligibility re-check, the session, and the control row — one transaction.
///
/// Order is the REST route's: every refusal is answered before the first write,
/// so a refused spawn leaves no card, no session and no ledger row behind.
async fn spawn_session_in_tx(
    conn: &mut PgConnection,
    input: SpawnInTx,
) -> Result<ToolResult, T3Error> {
    let call_id = input.call_id.as_str();

    if cloud_host_id_for_host_in_tx(conn, input.workspace_id, input.host_id).await?
        != input.expected_cloud_host_id
    {
        return Ok(ToolResult::error(
            call_id,
            "Work host cloud lifecycle changed; ask again.",
        ));
    }
    // **Red proof #2 lives here.** The picker's answer was computed when the
    // card was drawn; this is the answer now, for the member who will own the
    // session. A host that belongs to someone else, was revoked, went quiet, or
    // is the reserved T3 slot is refused by name.
    if let Some(reason) = spawn_host_ineligible_reason_in_tx(
        conn,
        input.workspace_id,
        input.host_id,
        input.owner_member_id,
    )
    .await?
    {
        return Ok(ToolResult::error(
            call_id,
            format!("That work host cannot run this session ({reason})."),
        ));
    }
    // **ADR-0188 R0 — the remote host, at the last gate before a session.**
    //
    // The decision route already refuses these before a card can be approved
    // (`routes::approvals`). They are asked again here because this executor
    // has callers that never pass through a card: a standing auto-approval
    // (which R0 closes for remote hosts upstream) and a G6 exemption, whose
    // `approved_by` is the agent itself. The owner and shell refusals keep their
    // own words first; since R0.1 (A′) the block then refuses outright — an
    // agent's spawn never lands on somebody's own machine, whoever said yes.
    if let Some(host_owner) =
        remote_host_owner_in_tx(conn, input.workspace_id, input.host_id).await?
    {
        if input.approved_by != host_owner {
            return Ok(ToolResult::error(
                call_id,
                "That work host is its owner's own machine, and only they can \
                 approve work on it (remote_host_owner_required).",
            ));
        }
        if remote_host_refuses_tool_in_tx(
            conn,
            input.workspace_id,
            input.host_id,
            &input.arguments.tool,
        )
        .await?
        {
            return Ok(ToolResult::error(
                call_id,
                "A shell cannot be started on a member's own work host \
                 (remote_host_shell_refused).",
            ));
        }
        // ADR-0188 R0.1 (A′) — and not at all as an agent's spawn, whoever
        // approved it. This executor only ever runs an agent's call (the row
        // below names the agent as its requester), and 「에이전트 컨트롤은
        // member-scope host에 kill만」 means such a row may not be made: the
        // poll would withhold it and the card would read as done. The decision
        // route and the tool's own request check refuse this first; what reaches
        // here is an approval granted before them, or a path that bypassed both.
        return Ok(ToolResult::error(
            call_id,
            format!(
                "That work host is a member's own machine, and an agent's work is never \
                 started there, whoever approved it ({}). Ask for it on a workspace host.",
                momo_t3::work_control::REFUSAL_MEMBER_HOST_AGENT_CONTROL
            ),
        ));
    }
    if !work_tool_is_enabled_in_tx(conn, input.workspace_id, &input.arguments.tool).await? {
        return Ok(ToolResult::error(
            call_id,
            format!(
                "`{}` is not enabled in this workspace.",
                input.arguments.tool
            ),
        ));
    }
    // #7238 (ADR-0188 §8.14 X4) — nor Grok Build or Antigravity on a shared
    // host, whatever the Claude opt-in says (a standing auto-approval or a G6
    // exemption reaches here without a card).
    if momo_t3::work_control::host_refuses_personal_tool_in_tx(
        conn,
        input.workspace_id,
        input.host_id,
        input.agent_member_id,
        &input.arguments.tool,
    )
    .await?
    {
        return Ok(ToolResult::error(
            call_id,
            format!(
                "{} ({})",
                momo_t3::work_control::PERSONAL_HOST_ONLY_TOOL_MESSAGE,
                momo_t3::work_control::REFUSAL_PERSONAL_HOST_ONLY_TOOL
            ),
        ));
    }
    // #3431 (ADR-0193 D18) — the last gate before a session: no Claude Code on a
    // shared (workspace-scoped or cloud) host while the Claude opt-in is off,
    // whoever approved. The callers that reach here without a card (a standing
    // auto-approval, a G6 exemption) are why it is asked again.
    if !input.claude_subscription_agents_enabled
        && momo_t3::work_control::shared_host_refuses_claude_in_tx(
            conn,
            input.workspace_id,
            input.host_id,
            &input.arguments.tool,
        )
        .await?
    {
        return Ok(ToolResult::error(
            call_id,
            format!(
                "{} ({})",
                momo_t3::work_control::CLAUDE_SHARED_HOST_PAUSED_MESSAGE,
                momo_t3::work_control::REFUSAL_CLAUDE_SUBSCRIPTION_PAUSED
            ),
        ));
    }
    if !is_active_channel_member_in_tx(
        conn,
        input.workspace_id,
        input.channel_id,
        input.owner_member_id,
    )
    .await?
    {
        return Ok(ToolResult::error(
            call_id,
            "The session owner is not an active member of this channel.",
        ));
    }
    // Slot admission (ADR-0125 D5). Its vocabulary is the REST route's.
    if let Err(error) = acquire_slot_in_tx(
        conn,
        input.workspace_id,
        input.owner_member_id,
        input.host_id,
    )
    .await
    {
        return Ok(match error {
            T3Error::SlotsExhausted { .. } => ToolResult::error(
                call_id,
                "This workspace has no free work session slots right now.",
            ),
            T3Error::MemberSlotLimit { .. } => ToolResult::error(
                call_id,
                "The session owner has reached their concurrent work session limit.",
            ),
            other => return Err(other),
        });
    }

    // ---- writes ------------------------------------------------------------
    let session_id = allocate_uuid_v7(conn).await?;
    let props = card_props(
        session_id,
        &input.arguments.tool,
        &input.arguments.label,
        "running",
        None,
        None,
        None,
        None,
    );
    // The card goes through the message spine, so the seq bump, the row and its
    // `message.new` broadcast keep one implementation (invariants #3/#4).
    // `client_msg_id = session_id` makes the card idempotent per session, the
    // same key `routes::work_sessions::create` uses.
    let card = send_message_in_tx(
        conn,
        input.workspace_id,
        NewMessage {
            channel_id: input.channel_id,
            author_member_id: input.owner_member_id,
            message_type: MessageType::System,
            body: None,
            props,
            root_id: None,
            reply_to_id: None,
            client_msg_id: Some(session_id),
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await
    .map_err(T3Error::from)?;

    let session = create_work_session_with_id_in_tx(
        conn,
        input.workspace_id,
        session_id,
        NewWorkSession {
            channel_id: input.channel_id,
            member_id: input.owner_member_id,
            host_id: input.host_id,
            root_message_id: card.message.id,
            tool: input.arguments.tool.clone(),
            label: input.arguments.label.clone(),
        },
    )
    .await?;
    start_usage_in_tx(conn, input.workspace_id, session.id, input.host_id).await?;

    // The ledger row a host consumes. It is born `approved` — a human already
    // said yes to *this* spawn, and the row records the delivery rather than
    // re-asking the question.
    let control = insert_work_control_in_tx(
        conn,
        input.workspace_id,
        NewWorkControl {
            channel_id: input.channel_id,
            requester_member_id: input.agent_member_id,
            target_host_id: input.host_id,
            session_id: None,
            kind: KIND_SPAWN.to_string(),
            payload: serde_json::json!({
                "tool": input.arguments.tool,
                "label": input.arguments.label,
            }),
            status: STATUS_APPROVED.to_string(),
            human: None,
        },
    )
    .await?;
    let control = bind_control_session_in_tx(conn, input.workspace_id, control.id, session.id)
        .await?
        .unwrap_or(control);
    let Some(dispatched) =
        mark_control_dispatched_in_tx(conn, input.workspace_id, control.id).await?
    else {
        return Err(T3Error::IllegalTransition(
            "spawn control could not be dispatched".to_string(),
        ));
    };

    let detail = lock_work_session_detail_in_tx(conn, input.workspace_id, session.id)
        .await?
        .ok_or(T3Error::SessionNotFound)?;
    for payload in [
        lifecycle_payload(
            &cent_channel(input.workspace_id, input.channel_id),
            "work.session.started",
            &detail.0,
            card.message.seq,
        ),
        control_event_payload(
            &cent_channel(input.workspace_id, input.channel_id),
            "work.control.dispatched",
            &dispatched,
            None,
            None,
        ),
    ] {
        emit_outbox(
            &mut *conn,
            input.workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &payload,
            Some(input.channel_id),
        )
        .await
        .map_err(|error| T3Error::from(DbError::from(error)))?;
    }

    Ok(ToolResult::ok(
        call_id,
        format!(
            "Started work session `{}` ({}) on host {}.",
            input.arguments.label, input.arguments.tool, input.host_id
        ),
    ))
}

/// Write the `tool_result` into the channel through the message spine.
///
/// `client_msg_id` is derived from the **provider's `call_id`**: a job of an
/// approved call that is re-claimed after a lease takeover produces the same key,
/// so the line is there to be found ([`ToolTx::result_line_in_tx`]), and the
/// spine's `(channel, author, client_msg_id)` guard returns the existing row
/// instead of posting a second result.
///
/// It is [`result_message_id`], **not** [`call_message_id`] — see #1133. The two
/// rows share a channel and an author (the agent said both things), so sharing a
/// key too made the guard treat the result as a retry of the card and fold it
/// away: the room saw the ask and never the answer.
///
/// `props.output` and `body` are capped at `max_output_chars` (#7366).
async fn write_result_in_tx(
    conn: &mut PgConnection,
    context: &ToolContext,
    result: &ToolResult,
    max_output_chars: usize,
    line: Uuid,
) -> Result<(), DbError> {
    let capped = result.capped_for_message(max_output_chars);
    // #4646 (ADR-0148 증보, ADR-0186 증보 v6 R-c): a line written after the card stood
    // follows the **card row's** `root_id`, not a fresh reading of the request — so a
    // request deleted while the tool ran does not split one call across two rooms. The call
    // card is always written first (`record_tool_call`), so its row is the bundle's place;
    // a result with no card on file (not a shape any path writes) asks for the run's place.
    let root_id = match find_client_message_in_tx(
        conn,
        context.channel_id,
        context.agent_member_id,
        call_message_id(context.run_id, &result.call_id),
    )
    .await?
    {
        Some(card) => card.root_id,
        None => {
            momo_agent::run_answer_root_in_tx(conn, context.workspace_id, context.run_id).await?
        }
    };
    // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요. 결과는 본문과 `output`이 같은 말이에요.
    let mut line = momo_messaging::mask_agent_line_in_tx(
        conn,
        context.workspace_id,
        NewMessage {
            channel_id: context.channel_id,
            author_member_id: context.agent_member_id,
            message_type: MessageType::ToolResult,
            body: Some(capped.message_body()),
            props: capped.message_props(),
            root_id,
            reply_to_id: None,
            client_msg_id: Some(line),
            run_id: Some(context.run_id),
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;
    line.props["output"] = serde_json::json!(line.body);
    // In the thread, uncounted (`counts_as_thread_reply`): like the call card, it is a trace.
    send_run_line_in_tx(conn, context.workspace_id, line).await?;
    Ok(())
}

/// A stable v5-style id for one `(run, call_id)` pair — the **`tool_call` card**.
///
/// `client_msg_id` is a `uuid` column, and a provider's `call_id` is an
/// arbitrary string, so the string is hashed into a uuid rather than parsed as
/// one. Deterministic on purpose — that is the whole idempotency guarantee.
pub fn call_message_id(run_id: Uuid, call_id: &str) -> Uuid {
    Uuid::new_v5(&run_id, call_id.as_bytes())
}

/// The namespace the `tool_result` key space hangs off (#1133).
///
/// The card's key space is `Uuid::new_v5(&run_id, …)`, so a *separate* namespace
/// is what makes the result's key space disjoint — and disjoint **by
/// construction**, not by luck. The near miss worth naming: prefixing the name
/// instead (`"tool_result:" + call_id`) leaves both spaces rooted at the same
/// namespace, so a provider that happened to emit the `call_id`
/// `tool_result:x` would land back on top of another call's card. A name is
/// attacker- and vendor-controlled; a namespace is not.
///
/// The bytes are ASCII, which makes the constant readable in a hexdump and
/// pins the argument: byte 6 is `o` (`0x6f`), so its version nibble is 6, and
/// `agent_run.id` is `uuidv7()` at every insert site (`momo_agent::run`,
/// `schema_v0.sql:268`). No run id can ever equal this namespace, so the two
/// key spaces cannot meet at their roots either.
const TOOL_RESULT_NAMESPACE: Uuid = Uuid::from_bytes(*b"momo.tool_result");

/// A stable v5-style id for one `(run, call_id)` pair — the **`tool_result` row**.
///
/// Deterministic for the same reason [`call_message_id`] is: a resume replayed
/// after a lease takeover re-derives this key, the spine's
/// `(channel, author, client_msg_id)` guard finds the row it wrote the first
/// time, and the channel keeps exactly one result line per call. What changed in
/// #1133 is only *which* key space it is deterministic in.
///
/// `run_id` occupies a fixed 16-byte prefix of the hashed name, so the mapping
/// from `(run_id, call_id)` is injective — no `call_id` can borrow bytes from a
/// neighbouring run's id and alias onto it.
pub fn result_message_id(run_id: Uuid, call_id: &str) -> Uuid {
    let mut name = Vec::with_capacity(16 + call_id.len());
    name.extend_from_slice(run_id.as_bytes());
    name.extend_from_slice(call_id.as_bytes());
    Uuid::new_v5(&TOOL_RESULT_NAMESPACE, &name)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Idempotency hangs off this being a pure function of the pair — a retried
    /// turn must derive the same key or the spine's guard cannot deduplicate.
    #[test]
    fn the_result_key_is_deterministic_per_run_and_call() {
        let run = Uuid::from_u128(1);
        for key in [call_message_id, result_message_id] {
            assert_eq!(key(run, "call_a"), key(run, "call_a"));
            assert_ne!(key(run, "call_a"), key(run, "call_b"));
            assert_ne!(key(run, "call_a"), key(Uuid::from_u128(2), "call_a"));
        }
    }

    /// #1133. The card and the result are two messages by one author in one
    /// channel, so the spine's `(channel, author, client_msg_id)` guard folds
    /// them the moment their keys agree — and the room loses the answer while
    /// keeping the question. Reverting `write_result` to `call_message_id`
    /// fails here first.
    /// ADR-0186 증보 G1 — `card_suggest` adds a **third** message by the same
    /// author in the same channel for one `(run, call_id)`: the tool_call card,
    /// the suggestion card and the tool_result. Any two keys agreeing would let
    /// the spine's `(channel, author, client_msg_id)` guard drop one silently.
    #[test]
    fn the_three_messages_of_one_card_suggest_call_hold_three_keys() {
        let card = momo_agent::card_suggest::worker_card_client_msg_id;
        for run in [Uuid::from_u128(1), Uuid::new_v4()] {
            for call in ["call_a", "", "momo.card_suggst", "tool_result:call_a"] {
                let keys = [
                    call_message_id(run, call),
                    card(run, call),
                    result_message_id(run, call),
                ];
                assert_ne!(keys[0], keys[1], "{call}");
                assert_ne!(keys[1], keys[2], "{call}");
                assert_ne!(keys[0], keys[2], "{call}");
                assert_ne!(
                    keys[1], run,
                    "the card is not keyed on the run (the reply is)"
                );
            }
        }
    }

    #[test]
    fn a_call_and_its_result_never_share_a_key() {
        let run = Uuid::from_u128(1);
        assert_ne!(
            call_message_id(run, "call_a"),
            result_message_id(run, "call_a")
        );
    }

    /// The namespace is what makes that separation structural rather than
    /// probable: no `call_id` a provider can emit — including one that spells
    /// the prefix a name-based scheme would have used — walks one key space
    /// into the other.
    #[test]
    fn no_call_id_can_forge_a_result_key() {
        let run = Uuid::from_u128(1);
        for forged in [
            "tool_result:call_a",
            "tool_result",
            "result:call_a",
            // The 16 raw bytes of the namespace itself, and of a run id.
            "momo.tool_result",
            "\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{1}",
        ] {
            assert_ne!(
                call_message_id(run, forged),
                result_message_id(run, "call_a"),
                "`{forged}` reached the result key space through the card's"
            );
        }
    }

    /// The 16-byte `run_id` prefix is what keeps the concatenated name
    /// injective: two different pairs cannot hash the same bytes by sliding the
    /// boundary between them.
    #[test]
    fn the_result_key_cannot_slide_its_run_boundary() {
        // `run_a` + "bcall" vs `run_b` + "call" — same tail letters, different
        // pairs, and the fixed-width prefix keeps them apart.
        let run_a = Uuid::from_bytes([0xaa; 16]);
        let run_b = Uuid::from_bytes([0xbb; 16]);
        assert_ne!(
            result_message_id(run_a, "bcall"),
            result_message_id(run_b, "call")
        );
    }

    /// The namespace is a v6-shaped constant and every `agent_run.id` is
    /// `uuidv7()`, so the two key spaces cannot share a root either.
    #[test]
    fn the_namespace_is_not_a_shape_any_run_id_takes() {
        assert_eq!(TOOL_RESULT_NAMESPACE.get_version_num(), 6);
        assert_ne!(TOOL_RESULT_NAMESPACE.get_version_num(), 7);
    }

    /// A `tool_result` for a failure is still a result, and its props keep the
    /// schema's three keys plus nothing that could leak internals.
    #[test]
    fn a_failed_tool_is_a_result_not_an_error() {
        let ending = Ready::EndSession {
            session_id: Uuid::nil(),
            cloud_host_id: None,
        };
        let result = ending
            .failure("c1", &T3Error::SessionNotFound)
            .expect("the model hears of it");
        assert!(result.is_error);
        assert_eq!(result.call_id, "c1");
        let props = result.message_props();
        assert_eq!(props["is_error"], serde_json::json!(true));
        assert_eq!(props["call_id"], "c1");
    }
}
