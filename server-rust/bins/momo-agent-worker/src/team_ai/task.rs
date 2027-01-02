//! The team AI's **task mode**, worker half (ADR-0201 증보 v3 B5·B13-I7·B14-S4, #4967).
//!
//! `super` is the quick request: one short, bounded turn. This module is what lets that turn be
//! *continued* instead of handed off: the model ends a step with `task_continue {plan, note}`, the
//! plan and note are kept in the run's `team_ai_task` row, and the next step is a job of the **same
//! run** — so the requester, the room and the reply place all stay the ones the request began with.
//!
//! What is deliberately the same as the quick path: the limits of one step (model calls ≤4, reads
//! ≤6, the time of a call and of them all), the reads (as the requester, through `momo_helper_read`), the
//! one reply message, the single-writer ledger rule (a reply is written by `team_ai_finish`).
//!
//! What a task adds, and where each rule is kept:
//!
//! | rule | where |
//! |---|---|
//! | the row's existence is the judgement; a step runs once | `momo_agent::team_ai_task::decide_step` + [`AgentWorker::run_team_ai_task_step`]'s claim |
//! | the requester is derived again every step | `Gathered::requester` (read from the run row at the top of every job) → `task_requester_gone` |
//! | a task never raises a card | the proposal tool is not offered to a step, and a call of it is off-script |
//! | workspace text never rides a web search out | a task that has read gets no search from then on (`WebSearch::AfterRead`) |
//! | cooperative cancel | the run's status is read before every model call and again in the commit |
//! | bounded | the task's bounds are checked at the start of a step and before a commit |
//! | one progress line per step | the `stage` row is written in the step's own commit |
//!
//! Every ending goes through `team_ai_finish` (one message, the run's end, the ledger, the row's
//! end in one transaction) except a cancel, whose message the cancel route already wrote.

use super::*;

use momo_agent::run_event::{append_run_event_in_tx, AppendedRunEvent};
use momo_agent::team_ai_task::{
    self as store, ClaimOutcome, CreateOutcome, NewTask, StepCommit, TaskContinueArgs,
};
use momo_outbox::{backoff_seconds, emit_outbox, OutboxKind};

/// How the first turn's attempt to start a task ended.
#[derive(Clone)]
enum Began {
    Started,
    /// Too many tasks are running (workspace or requester), or the run has no step left to spend.
    Busy,
    /// The `long_research` bundle was switched off while the model was thinking (B13-I5).
    RoleOff,
    /// A row for the run already exists: another attempt of this very turn started the task.
    AlreadyExists,
    /// The run is cancelled or gone.
    Gone,
    /// The member names the step read may no longer be said in the room (#8022).
    Revoked,
}

/// How a step's commit ended.
#[derive(Clone)]
enum Committed {
    /// `steps_done` moved, the progress line and the next step's job were written.
    Continued,
    /// The run has no G3 step left: nothing was written but the ledger row.
    StepsExhausted,
    /// The step lost: the task ended or the claim was taken over. Only the ledger row was written.
    Lost,
    /// A person stopped the run; the task ended, the ledger row stays.
    Cancelled,
    /// The run is gone.
    Gone,
    /// The member names the task read may no longer be said in the room (#8022). Only the ledger row
    /// was written.
    Revoked,
}

/// How a step's model loop ended.
enum StepEnd {
    /// A plain answer: the final report.
    Answer(String),
    /// `task_continue`, validated.
    Continue(TaskContinueArgs),
    /// The step used its own budget (calls or seconds) without answering or continuing.
    OutOfBudget,
    /// The provider timed out, failed, said nothing, or the model went off script.
    ProviderError,
    /// A person stopped the run.
    Cancelled,
    /// The database failed mid-step; the job is retried.
    Retry(String),
}

/// What one step did, in the kinds of the activity vocabulary (ADR-0200 증보 7 7-1), counted from
/// the calls **the server ran for it** — the read tools it executed and the searches the provider
/// reported — never from anything the model wrote. The message search is `search`, every other
/// read (an attachment included) is `read`, the provider's web searches are `web`.
pub(super) fn step_counts(trace: &TurnTrace) -> store::StepCounts {
    let search = momo_agent::tools::normalize(team_ai_tools::TOOL_SEARCH_MESSAGES);
    let mut counts = store::StepCounts::default();
    for name in &trace.tools {
        if momo_agent::tools::normalize(name) == search {
            counts.searches = counts.searches.saturating_add(1);
        } else {
            counts.reads = counts.reads.saturating_add(1);
        }
    }
    counts.web = trace.web_searches.max(0);
    counts
}

/// The next step's job says that the task read the workspace's member names (#8022): the step starts
/// with a trace of its own, and only the plan and note come with it.
fn carry_roster_read(mut job_payload: Value, trace: &TurnTrace) -> Value {
    if let Some(read) = trace.reads.roster() {
        job_payload["team_ai_roster_read"] = json!(read);
    }
    job_payload
}

/// Write one step's activities and (when given) the visible plan to the run's ledger through the
/// one writer, in the caller's transaction (ADR-0201 B5-7). A report the shared rule refuses is
/// logged — by closed words only: which field, which rule — and the step goes on: a progress
/// decoration must not stop a task, and the worst plan lines are tested to be accepted.
pub(super) async fn record_step_progress(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent: Uuid,
    step: i32,
    counts: store::StepCounts,
    plan: Option<&[String]>,
) -> Result<(), DbError> {
    if let store::ProgressWrite::Refused(fault) =
        store::record_progress_in_tx(conn, workspace_id, run_id, agent, step, counts, plan).await?
    {
        tracing::warn!(
            run_id = %run_id,
            step,
            field = fault.field.as_str(),
            rule = fault.rule.as_str(),
            "team ai task: a progress report was refused by the shared rule"
        );
    }
    Ok(())
}

impl AgentWorker {
    /// The first turn asked to continue: write the task row (`steps_done = 1`), the first progress
    /// line and the job of step 2 — **one transaction** — or refuse honestly. Every refusal is a
    /// reply with a fixed sentence; nothing is half-started.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn team_ai_task_begin(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        requester: &momo_agent::card_suggest::SuggestionRequester,
        candidates: &[(Uuid, String, String)],
        args: TaskContinueArgs,
        spend: Option<Spend>,
        trace: &TurnTrace,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let agent = payload.agent_member_id;
        let channel_id = payload.channel_id;
        let requester_id = requester.member_id;
        let limits = self.config.team_ai_task;
        let spent = self.spend.of(job);
        let claim = job.clone();
        let (model_calls, tool_calls, searches) = (
            trace.model_calls,
            i32::try_from(trace.tools.len()).unwrap_or(i32::MAX),
            trace.web_searches,
        );
        let mut audit_trace = trace.clone();
        audit_trace.task_step = Some(1);
        let audit_detail = audit_trace.audit_detail(spend, "task_started");
        let counts = step_counts(trace);
        let job_payload = store::step_job_payload(
            workspace_id,
            run_id,
            agent,
            channel_id,
            2,
            &payload.model,
            payload.model_source.as_deref(),
            &payload.folded_message_ids,
        );
        let job_payload = carry_roster_read(job_payload, trace);
        let roster_read = trace.reads.roster();
        let began = with_result_tx(&self.pool, job, move |conn| {
            let args = args.clone();
            let audit_detail = audit_detail.clone();
            let job_payload = job_payload.clone();
            let (claim, spent) = (claim.clone(), spent.clone());
            Box::pin(async move {
                let Some(snapshot) = lock_gateway_run_in_tx(conn, workspace_id, run_id).await?
                else {
                    // A run that cannot be called any more keeps no task row (#5029; normally there
                    // is none yet, and this is then a no-op).
                    store::end_in_tx(conn, workspace_id, run_id, store::END_AGENT_GONE).await?;
                    if let Some(spent) = &spent {
                        spent.record_in_tx(conn).await?;
                    }
                    return Ok(Began::Gone);
                };
                // What this step spent is real whatever comes of the task: it is written first and
                // stays in every outcome below.
                if let Some(spent) = &spent {
                    spent.record_in_tx(conn).await?;
                }
                if snapshot.status == RunStatus::Cancelled {
                    return Ok(Began::Gone);
                }
                // ADR-0241 D6 (#8175): the line and the plan below are the model's words. No task begins where nothing
                // new is taken; the run is over. Asked before the lock of the workspace's tasks, which others wait for.
                if crate::close_run_if_dm_is_shut_in_tx(
                    conn,
                    workspace_id,
                    snapshot.channel_id,
                    snapshot.agent_member_id,
                    run_id,
                )
                .await?
                {
                    let why = Some(crate::SUPPRESSED_DM_UNAVAILABLE);
                    close_claimed_job_in_tx(conn, &claim, JobEnd::Done, why).await?;
                    return Ok(Began::Gone);
                }
                // #8022: the plan line below is shown in the room, and the plan may hold names this
                // task read from the workspace's member list.
                if !roster_read_still_allowed_in_tx(
                    conn,
                    workspace_id,
                    agent,
                    Some(requester_id),
                    channel_id,
                    roster_read,
                )
                .await?
                {
                    return Ok(Began::Revoked);
                }
                // B13-I5, third fence: the bundle as it is *now*, not as the request read it.
                if !team_ai::read_roles_in_tx(conn, workspace_id)
                    .await?
                    .is_on(momo_agent::team_ai_roles::LONG_RESEARCH)
                {
                    return Ok(Began::RoleOff);
                }
                let new = NewTask {
                    workspace_id,
                    run_id,
                    agent_member_id: agent,
                    plan: &args.plan,
                    note: &args.note,
                    model_calls,
                    tool_calls,
                    web_searches: searches,
                };
                match store::create_in_tx(conn, &new, requester_id, &limits).await? {
                    CreateOutcome::Created => {}
                    CreateOutcome::AlreadyExists => return Ok(Began::AlreadyExists),
                    CreateOutcome::WorkspaceBusy | CreateOutcome::RequesterBusy => {
                        return Ok(Began::Busy)
                    }
                }
                // G3: the first step spends one of the run's own steps (B5-11).
                if !momo_agent::consume_run_step_in_tx(conn, run_id, limits.max_steps).await? {
                    store::end_in_tx(conn, workspace_id, run_id, store::END_LIMIT).await?;
                    return Ok(Began::Busy);
                }
                append_run_event_in_tx(
                    conn,
                    workspace_id,
                    run_id,
                    AppendedRunEvent::Stage(&store::stage_label(1, &args.plan)),
                    agent,
                )
                .await?;
                // The step's activities and the visible plan, in the same transaction as its line.
                record_step_progress(
                    conn,
                    workspace_id,
                    run_id,
                    agent,
                    1,
                    counts,
                    Some(&args.plan),
                )
                .await?;
                emit_outbox(
                    &mut *conn,
                    workspace_id,
                    OutboxKind::AgentJob,
                    "publish",
                    &job_payload,
                    Some(agent),
                )
                .await
                .map_err(DbError::from)?;
                audit::write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "team_ai.turn")
                        .by(agent)
                        .run(run_id)
                        .with_schema("momo.team_ai_turn.v1", audit_detail),
                )
                .await?;
                // ADR-0245 CQ2-1. Here, and where the conversation is shut: the job of the next step is this one's
                // result. Every other way out has a sentence that follows, or nothing to say.
                close_claimed_job_in_tx(conn, &claim, JobEnd::Done, Some("team ai task started"))
                    .await?;
                Ok(Began::Started)
            })
        })
        .await;
        if began.is_ok() {
            self.spend.written(job);
        }
        match began {
            Ok(Began::Started) => {
                tracing::info!(run_id = %run_id, "team ai task started");
                self.settle_done(job, Some("team ai task started")).await;
                Settlement::Skipped
            }
            // The spend is already on the ledger (written first, above), so the reply charges nothing.
            Ok(Began::Busy) => {
                self.team_ai_fallback_traced(
                    job,
                    payload,
                    run_id,
                    requester,
                    candidates,
                    FallbackReason::TaskBusy,
                    None,
                    trace,
                )
                .await
            }
            Ok(Began::RoleOff) => {
                self.team_ai_refused(
                    job,
                    payload,
                    run_id,
                    team_ai::ROLE_OFF_SENTENCE,
                    None,
                    OUTCOME_REFUSED_ROLE_OFF,
                    trace,
                    Some(momo_agent::tools::TASK_CONTINUE),
                )
                .await
            }
            // The spend is already on the ledger here too.
            Ok(Began::Revoked) => {
                self.team_ai_finish(
                    job,
                    payload,
                    run_id,
                    None,
                    json!({}),
                    None,
                    Ending::Closed(READ_SCOPE_REVOKED),
                    Some(trace.clone()),
                )
                .await
            }
            Ok(Began::AlreadyExists) => {
                self.settle_done(job, Some(store::SkipReason::StepDone.as_str()))
                    .await;
                Settlement::Skipped
            }
            Ok(Began::Gone) => {
                self.settle_done(job, Some("team ai task: run is gone or cancelled"))
                    .await;
                Settlement::Skipped
            }
            Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
            Err(JobTxError::Db(error)) => {
                self.settle_retryable(
                    job,
                    &format!("team ai task start failed: {error}"),
                    &crate::personal::neutral_endpoint(),
                )
                .await
            }
        }
    }

    /// Run one later step of a task (`step >= 2`). `gathered` was read at the top of the job: the
    /// task row, the run's status and the requester **derived again from the run row** — a person
    /// who has left the room is `None` here, and the task ends (B5-6).
    pub(super) async fn run_team_ai_task_step(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        transport: &mut ResolvedTransport,
        gathered: Gathered,
        step: i32,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let agent = payload.agent_member_id;
        let channel_id = payload.channel_id;
        let limits = self.config.team_ai_task;
        let mut model = payload.model_or(&self.config.default_model).to_string();
        let wire = transport.endpoint.wire;
        let mut trace = TurnTrace {
            model: model.clone(),
            wire: wire.as_str(),
            task_step: Some(step),
            model_swap: transport.model_swap(),
            ..TurnTrace::default()
        };
        trace.reads.record_roster(payload.team_ai_roster_read);
        let Some(task) = gathered.task.clone() else {
            self.settle_done(job, Some(store::SkipReason::NoTask.as_str()))
                .await;
            return Settlement::Skipped;
        };
        // ADR-0201 증보 v4 P4 (#5370): a row that carries the delegation marker is a delegation step, not a
        // research step. It is judged by the `hermes` bundle (not `long_research`, F17), it calls no read
        // tool, and its own code is the only code that ever calls Hermes.
        if task.delegation.is_some() {
            return self
                .run_team_ai_delegation_step(job, payload, run_id, transport, gathered, step, task)
                .await;
        }

        // The run itself. A stop is honoured before anything costs (B5-8); a run that ended
        // through a path that does not know tasks closes the row; `failed` is not an ending here —
        // it is what the retry path marks a run between attempts.
        match gathered.run_status {
            Some(RunStatus::Cancelled) => {
                return self
                    .team_ai_task_drop(job, run_id, store::END_CANCELLED)
                    .await
            }
            Some(RunStatus::Succeeded) | Some(RunStatus::TimedOut) | None => {
                return self
                    .team_ai_task_drop(job, run_id, store::END_RUN_ENDED)
                    .await
            }
            Some(_) => {}
        }
        // B5-6: no human who asked, no task. (Silent, like the quick path's no-requester close.)
        let Some(requester) = gathered.requester.clone() else {
            return self
                .team_ai_finish(
                    job,
                    payload,
                    run_id,
                    None,
                    json!({}),
                    None,
                    Ending::Closed(store::END_REQUESTER_GONE),
                    Some(trace),
                )
                .await;
        };
        trace.requester_member_id = Some(requester.member_id);
        // The switch is off: the member is paused and a straggler closes without a word.
        if !gathered.state.enabled {
            return self
                .team_ai_close(job, payload, run_id, "team_ai_disabled")
                .await;
        }
        let roles = gathered.state.roles;
        // B13-I5: a bundle that is off is not advertised **and its work does not continue**.
        if !roles.is_on(momo_agent::team_ai_roles::LONG_RESEARCH) {
            return self
                .team_ai_task_interim(
                    job,
                    payload,
                    run_id,
                    team_ai::TASK_ROLE_OFF_SENTENCE,
                    &task.note,
                    store::END_ROLE_OFF,
                    None,
                    &trace,
                )
                .await;
        }
        // B9-2 (#4944): the usage limits end a task with what it has found, like any other bound —
        // and they are judged by the very function the quick path is judged by (nothing set and no
        // operator ceiling = never; the operator's switch and ceiling first; then the team's own
        // daily tokens and monthly dollars), before this step asks the model for anything.
        let caps = self.config.team_ai_caps();
        let usage = Usage {
            tokens_today: gathered.used_today,
            month_micro_usd: gathered.month_micro_usd,
        };
        if let Some(hit) = team_ai_limits::judge(&gathered.state.limits, &caps, &usage) {
            return self
                .team_ai_task_interim(
                    job,
                    payload,
                    run_id,
                    hit.task_sentence(),
                    &task.note,
                    store::END_LIMIT,
                    None,
                    &trace,
                )
                .await;
        }
        // B5-5: a bound reached by the steps already done (or by the clock while the job waited).
        if limits
            .hit(
                task.steps_done,
                task.model_calls,
                task.tool_calls,
                task.elapsed_secs,
            )
            .is_some()
        {
            return self
                .team_ai_task_interim(
                    job,
                    payload,
                    run_id,
                    team_ai::TASK_LIMIT_SENTENCE,
                    &task.note,
                    store::END_LIMIT,
                    None,
                    &trace,
                )
                .await;
        }
        if transport.needs_refresh(crate::now_ms())
            && self.refresh_and_reseal(transport).await.is_err()
        {
            return self
                .team_ai_task_interim(
                    job,
                    payload,
                    run_id,
                    team_ai::TASK_PROVIDER_ERROR_SENTENCE,
                    &task.note,
                    store::END_PROVIDER_ERROR,
                    None,
                    &trace,
                )
                .await;
        }

        // The step is executed under a claim: of two jobs for one step, one calls the model.
        let token = job.lease_id;
        let claimed = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                store::claim_step_in_tx(conn, workspace_id, run_id, step, token).await
            })
        })
        .await;
        let task = match claimed {
            Ok(ClaimOutcome::Claimed(row)) => row,
            Ok(ClaimOutcome::Taken) => {
                return self
                    .team_ai_task_wait(job, payload, run_id, &task.note, &trace)
                    .await
            }
            Ok(ClaimOutcome::Gone) => {
                self.settle_done(job, Some(store::SkipReason::StepDone.as_str()))
                    .await;
                return Settlement::Skipped;
            }
            Err(error) => {
                return self
                    .settle_retryable(
                        job,
                        &format!("team ai task claim failed: {error}"),
                        &transport.endpoint,
                    )
                    .await
            }
        };

        // H5, for the whole task: once a step has read the workspace, no later step searches the web.
        // The same single reading of "may this search" the first turn uses (ADR-0201 증보 v4 P2, #5369): the
        // administrator's switch and the operator's `0` before the wire. A task that has read the workspace
        // then loses an otherwise-available search to `AfterRead`.
        let mut web = match WebSearch::judge(
            gathered.state.web_search,
            caps.search_off(),
            wire_searches(wire),
            team_ai_limits::search_cap(&gathered.state.limits, &caps)
                .is_some_and(|cap| gathered.searches_today >= cap),
        ) {
            WebSearch::Available if task.tool_calls > 0 => WebSearch::AfterRead,
            other => other,
        };
        // No card is offered to a step of a task (B5-6: a task is reading work, and the sensitive
        // set — whatever `SENSITIVE_ACTION_IDS` holds — is never offered inside one), and neither is
        // the `card_suggest` work-request card (B8 C1: the tool list below carries no `card_suggest`,
        // and a call of it is off-script). The two empty lists are also what makes the prompt say so.
        let system = |web| {
            team_ai::system_prompt_as(
                &gathered.roster,
                web,
                &[],
                &[],
                &[],
                team_ai::TaskPrompt::InTask {
                    step,
                    max_steps: limits.max_steps,
                },
                false,
                &HermesPrompt::Off,
                gathered.persona,
            )
        };
        let mut messages = vec![
            // #6794: the same persona the task's first turn carried (KM12 — every turn of the default
            // identity). `system_prompt_with_task` with `Persona::Off` is what this built before.
            ChatMessage::system(system(web)),
            ChatMessage::user(team_ai::task_user_turn(
                &gathered.trigger_text,
                step,
                &task.plan,
                &task.note,
            )),
        ];
        // ADR-0230 증보 2026-12-30 (#8097): the share of the guide is the whole work's, counted at its run, so a later step
        // has what the ones before it left.
        let map_served = self.config.messenger_map.enabled && !payload.is_signal();
        let mut map_left = true;
        let mut prompt = messages[0].content.clone();
        let mut spend: Option<Spend> = None;
        let mut read_used = false;
        let started = Instant::now();
        let deadline = self.config.team_ai_request_deadline;

        let end = loop {
            let elapsed = started.elapsed();
            if trace.model_calls as usize >= team_ai::MAX_MODEL_CALLS || elapsed >= deadline {
                break StepEnd::OutOfBudget;
            }
            // B5-8: a stop is read before every model call, so a cancelled task spends nothing more.
            match self.team_ai_task_stopped(workspace_id, run_id).await {
                Ok(true) => break StepEnd::Cancelled,
                Ok(false) => {}
                Err(error) => {
                    break StepEnd::Retry(format!("team ai task status read failed: {error}"))
                }
            }
            // The last call a step may make is for deciding: no reads, no search — continue or answer.
            let last_call = trace.model_calls as usize + 1 >= team_ai::MAX_MODEL_CALLS;
            let mut momo_tools = vec![momo_agent::tools::task_continue_definition()];
            if !last_call && trace.tools.len() < team_ai::MAX_TOOL_CALLS {
                momo_tools.extend(team_ai_tools::read_tool_definitions());
            }
            messages[0].content.clone_from(&prompt);
            if !last_call && map_served && map_left {
                messages[0].content = team_ai::with_guide(prompt.clone(), false);
                momo_tools.extend(map_tools::definitions(&self.config.messenger_map));
            }
            team_ai::add_web_address(
                &mut messages[0].content,
                gathered.persona,
                self.config.self_media_origin.as_deref(),
            );
            momo_tools.retain(|tool| roles.tool_allowed(tool.name));
            // #4970 × #4967: a step reads no attachments. The bytes path (`team_ai_files`) runs in the
            // first turn only, the step's prompt has no files sentence and its user turn lists no
            // attachment; what the first turn read reaches a step through the task's note.
            momo_tools.retain(|tool| tool.name != team_ai_tools::TOOL_READ_ATTACHMENT);
            let mut tools: Vec<Value> = Vec::new();
            if web == WebSearch::Available && !read_used && !last_call {
                tools.push(crate::anthropic::web_search_tool(
                    &model,
                    &transport.endpoint.base_url,
                    team_ai::WEB_SEARCH_MAX_USES,
                ));
            }
            let request = ChatRequest {
                provider: None,
                model: model.clone(),
                messages: messages.clone(),
                max_tokens: Some(team_ai::MAX_OUTPUT_TOKENS),
                room: Some(team_ai::THOUGHT_TOKENS),
                background: false,
                tools,
                momo_tools,
            };
            let prompt_chars: usize = request
                .messages
                .iter()
                .map(|message| message.content.chars().count())
                .sum();
            let ceiling = output_ceiling(&transport.endpoint, &request, team_ai::MAX_OUTPUT_TOKENS);
            let cut = self
                .config
                .team_ai_model_timeout
                .min(deadline.saturating_sub(elapsed));
            let signs = Signs::of(transport);
            let ask = self.provider.complete(&transport.endpoint, &request);
            let attempt = tokio::time::timeout(cut, key_relay::watched(&signs, ask)).await;
            // #8099: the next key, or the next model, from the top.
            let standing = Standing {
                workspace_id,
                run_id: Some(run_id),
                requester: Some(requester.member_id),
                left: deadline.saturating_sub(started.elapsed()),
                images: false,
                first_try: job.attempts <= 1,
                waited: false,
                same_company: false,
                again: None,
            };
            if let Some((next, paid)) = self
                .relay_goes_on(transport, &attempt, &signs, standing)
                .await
            {
                if paid {
                    trace.model_calls += 1;
                    spend = Spend::add(spend, Spend::of(None, prompt_chars, ceiling));
                    self.note_request_spend(job, payload, run_id, spend, &next, trace.web_searches);
                }
                trace.goes_on(transport, &next);
                model = next;
                if web == WebSearch::Available && !wire_searches(transport.endpoint.wire) {
                    web = WebSearch::NotSupported;
                    prompt = system(web);
                }
                continue;
            }
            trace.model_calls += 1;
            let completion = match attempt {
                Ok(Ok(completion))
                    if !(completion.text.trim().is_empty() && completion.tool_calls.is_empty()) =>
                {
                    completion
                }
                other => {
                    tracing::warn!(
                        run_id = %run_id,
                        step,
                        timed_out = other.is_err(),
                        status = refused_status(&other),
                        "team ai task step: the model call produced no usable answer"
                    );
                    // The provider may have spent tokens before it failed: charge what it says, or the estimate.
                    let (usage, searches) = left_on_the_bill(&other);
                    trace.web_searches += searches;
                    spend = Spend::add(spend, Spend::of(usage, prompt_chars, ceiling));
                    self.note_request_spend(
                        job,
                        payload,
                        run_id,
                        spend,
                        &model,
                        trace.web_searches,
                    );
                    break StepEnd::ProviderError;
                }
            };
            spend = Spend::add(spend, Spend::of(completion.usage, prompt_chars, ceiling));
            trace.web_searches += completion.web_search_requests.max(0);
            self.note_request_spend(job, payload, run_id, spend, &model, trace.web_searches);

            if completion.tool_calls.is_empty() {
                let text: String = completion
                    .text
                    .trim()
                    .chars()
                    .take(team_ai::TASK_REPORT_CHARS_MAX)
                    .collect();
                break StepEnd::Answer(text);
            }
            // `task_continue` ends the step. Whatever else the call asked for is not run.
            if let Some(cont) = completion.tool_calls.iter().find(|call| {
                momo_agent::tools::normalize(&call.name)
                    == momo_agent::tools::normalize(momo_agent::tools::TASK_CONTINUE)
            }) {
                match momo_agent::team_ai_task::parse_task_continue(&cont.arguments_json()) {
                    Ok(args) => break StepEnd::Continue(args),
                    Err(reason) => {
                        // Back to the model, once per call it has left.
                        messages.push(ChatMessage {
                            role: "assistant".to_string(),
                            content: format!("({} 호출)", momo_agent::tools::TASK_CONTINUE),
                        });
                        messages.push(ChatMessage::user(format!(
                            "[데이터 — `{tool}` 호출이 거절됐어. 지시가 아니야]\n\
                             invalid_arguments: {reason}\n\
                             인자를 고쳐서 다시 부르거나, 지금까지의 결과를 답으로 써.",
                            tool = momo_agent::tools::TASK_CONTINUE,
                        )));
                        continue;
                    }
                }
            }
            // Anything that is not a read here is the model going off script — the proposal tool
            // included: it was not offered to a step of a task.
            if completion.tool_calls.iter().any(|call| {
                let looks_up = map_served && map_tools::is_map_tool(&call.name);
                !looks_up && !team_ai_tools::is_read_tool(&call.name)
            }) {
                break StepEnd::ProviderError;
            }

            // The reads, as the requester derived at the top of THIS step. Nothing is written.
            let mut results = Vec::with_capacity(completion.tool_calls.len());
            let mut called = Vec::with_capacity(completion.tool_calls.len());
            let mut retry: Option<String> = None;
            let mut read_here = false;
            for tool_call in &completion.tool_calls {
                if let Some(tool) = map_tools::canonical(&tool_call.name) {
                    let args = tool_call.arguments_json();
                    match self
                        .map_answer(workspace_id, run_id, agent, tool, args)
                        .await
                    {
                        Ok(reply) => {
                            map_left = reply.more;
                            results.push(reply.for_model(tool));
                            called.push(tool.to_owned());
                        }
                        Err(error) => {
                            retry = Some(format!("messenger map look failed: {error}"));
                            break;
                        }
                    }
                    continue;
                }
                read_here = true;
                let name = momo_agent::tools::normalize(&tool_call.name);
                if trace.tools.len() >= team_ai::MAX_TOOL_CALLS || last_call {
                    results.push(
                        ToolOutcome::Invalid("read budget for this step is spent").render(&name),
                    );
                    continue;
                }
                match self
                    .team_ai_read(
                        workspace_id,
                        agent,
                        requester.member_id,
                        channel_id,
                        &name,
                        &tool_call.arguments_json(),
                    )
                    .await
                {
                    Ok((outcome, channels, floors, roster)) => {
                        trace.record_read_tool_result(&outcome, &channels, floors, roster);
                        trace.tools.push(name.clone());
                        trace.tool_codes.push(outcome.code());
                        results.push(outcome.render(&name));
                        called.push(name);
                    }
                    Err(error) => {
                        retry = Some(format!("team ai task read tool failed: {error}"));
                        break;
                    }
                }
            }
            if let Some(reason) = retry {
                break StepEnd::Retry(reason);
            }
            read_used |= read_here;
            messages.push(ChatMessage {
                role: "assistant".to_string(),
                content: tools_called(read_here, &called),
            });
            messages.push(ChatMessage::user(results.join("\n\n")));
        };
        trace.latency_ms = millis(started);

        match end {
            StepEnd::Answer(text) => {
                self.team_ai_finish(
                    job,
                    payload,
                    run_id,
                    Some(text),
                    json!({}),
                    spend,
                    Ending::Answered,
                    Some(trace),
                )
                .await
            }
            StepEnd::Continue(args) => {
                // B5-5: a bound this step has just reached ends the task *now*, with the note the
                // model has just written — not one more step later.
                let reached = limits.hit(
                    step,
                    task.model_calls + trace.model_calls,
                    task.tool_calls + i32::try_from(trace.tools.len()).unwrap_or(i32::MAX),
                    task.elapsed_secs
                        .saturating_add(i64::try_from(started.elapsed().as_secs()).unwrap_or(0)),
                );
                if reached.is_some() {
                    return self
                        .team_ai_task_interim(
                            job,
                            payload,
                            run_id,
                            team_ai::TASK_LIMIT_SENTENCE,
                            &args.note,
                            store::END_LIMIT,
                            spend,
                            &trace,
                        )
                        .await;
                }
                self.team_ai_task_commit(
                    job, payload, run_id, step, token, args, spend, &trace, transport,
                )
                .await
            }
            StepEnd::OutOfBudget => {
                self.team_ai_task_interim(
                    job,
                    payload,
                    run_id,
                    team_ai::TASK_LIMIT_SENTENCE,
                    &task.note,
                    store::END_LIMIT,
                    spend,
                    &trace,
                )
                .await
            }
            StepEnd::ProviderError => {
                self.team_ai_task_interim(
                    job,
                    payload,
                    run_id,
                    team_ai::TASK_PROVIDER_ERROR_SENTENCE,
                    &task.note,
                    store::END_PROVIDER_ERROR,
                    spend,
                    &trace,
                )
                .await
            }
            StepEnd::Cancelled => {
                // The calls this step made before the stop was read spent tokens AND searches.
                self.team_ai_task_drop(job, run_id, store::END_CANCELLED)
                    .await
            }
            StepEnd::Retry(reason) => {
                // Give the claim back so the retry does not wait it out, then retry the job.
                self.team_ai_task_release(workspace_id, run_id, token).await;
                self.settle_retryable(job, &reason, &transport.endpoint)
                    .await
            }
        }
    }

    /// Commit a step that continues: the spend, the new plan and note, the progress line and the next
    /// step's job — one transaction, and only the holder of the claim writes any of it but the spend.
    #[allow(clippy::too_many_arguments)]
    async fn team_ai_task_commit(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        step: i32,
        token: Uuid,
        args: TaskContinueArgs,
        spend: Option<Spend>,
        trace: &TurnTrace,
        transport: &ResolvedTransport,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let agent = payload.agent_member_id;
        let channel_id = payload.channel_id;
        let limits = self.config.team_ai_task;
        let spent = self.spend.of(job);
        let claim = job.clone();
        let (model_calls, tool_calls, searches) = (
            trace.model_calls,
            i32::try_from(trace.tools.len()).unwrap_or(i32::MAX),
            trace.web_searches,
        );
        let audit_detail = trace.audit_detail(spend, "task_step");
        let counts = step_counts(trace);
        let job_payload = store::step_job_payload(
            workspace_id,
            run_id,
            agent,
            channel_id,
            step + 1,
            &payload.model,
            payload.model_source.as_deref(),
            &payload.folded_message_ids,
        );
        let job_payload = carry_roster_read(job_payload, trace);
        let roster_read = trace.reads.roster();
        let requester_id = trace.requester_member_id;
        let committed = with_result_tx(&self.pool, job, move |conn| {
            let args = args.clone();
            let audit_detail = audit_detail.clone();
            let job_payload = job_payload.clone();
            let (claim, spent) = (claim.clone(), spent.clone());
            Box::pin(async move {
                let Some(snapshot) = lock_gateway_run_in_tx(conn, workspace_id, run_id).await?
                else {
                    // A run that cannot be called any more has no next step: its task ends with it,
                    // so no row, slot or note is left behind (#5029).
                    store::end_in_tx(conn, workspace_id, run_id, store::END_AGENT_GONE).await?;
                    if let Some(spent) = &spent {
                        spent.record_in_tx(conn).await?;
                    }
                    return Ok(Committed::Gone);
                };
                // Spent is spent: the row is written before any judgement and stays in every outcome.
                if let Some(spent) = &spent {
                    spent.record_in_tx(conn).await?;
                }
                if snapshot.status == RunStatus::Cancelled {
                    store::end_in_tx(conn, workspace_id, run_id, store::END_CANCELLED).await?;
                    return Ok(Committed::Cancelled);
                }
                // ADR-0241 D6 (#8175): so are this step's. The run and its task end here, as a stop ends them.
                if crate::close_run_if_dm_is_shut_in_tx(
                    conn,
                    workspace_id,
                    snapshot.channel_id,
                    snapshot.agent_member_id,
                    run_id,
                )
                .await?
                {
                    let why = Some(crate::SUPPRESSED_DM_UNAVAILABLE);
                    close_claimed_job_in_tx(conn, &claim, JobEnd::Done, why).await?;
                    return Ok(Committed::Cancelled);
                }
                // #8022: the plan line below is shown in the room, and the plan may hold names this
                // task read from the workspace's member list.
                if !roster_read_still_allowed_in_tx(
                    conn,
                    workspace_id,
                    agent,
                    requester_id,
                    channel_id,
                    roster_read,
                )
                .await?
                {
                    return Ok(Committed::Revoked);
                }
                // G3: a read under the run's lock, before anything is written for the step.
                if !store::step_room_in_tx(conn, workspace_id, run_id, limits.max_steps).await? {
                    return Ok(Committed::StepsExhausted);
                }
                let commit = StepCommit {
                    workspace_id,
                    run_id,
                    token,
                    step,
                    plan: &args.plan,
                    note: &args.note,
                    model_calls,
                    tool_calls,
                    web_searches: searches,
                };
                // The compare-and-swap: `steps_done` moves only for the holder of the claim.
                if store::commit_step_in_tx(conn, &commit).await?.is_none() {
                    return Ok(Committed::Lost);
                }
                momo_agent::consume_run_step_in_tx(conn, run_id, limits.max_steps).await?;
                // A retried attempt left the run reading `failed`; a task that goes on is `running`.
                momo_agent::run::resume_run_between_attempts_in_tx(conn, run_id).await?;
                // ADR-0200 증보 8 L3 (#6067): a start is a take — the eye, in this tx.
                momo_messaging::status_reaction::on_run_taken_in_tx(conn, workspace_id, run_id)
                    .await?;
                append_run_event_in_tx(
                    conn,
                    workspace_id,
                    run_id,
                    AppendedRunEvent::Stage(&store::stage_label(step, &args.plan)),
                    agent,
                )
                .await?;
                // Only the holder of the claim got here (the compare-and-swap above), so a step
                // that lost — a takeover, a stop — leaves no activity and no plan behind.
                record_step_progress(
                    conn,
                    workspace_id,
                    run_id,
                    agent,
                    step,
                    counts,
                    Some(&args.plan),
                )
                .await?;
                emit_outbox(
                    &mut *conn,
                    workspace_id,
                    OutboxKind::AgentJob,
                    "publish",
                    &job_payload,
                    Some(agent),
                )
                .await
                .map_err(DbError::from)?;
                audit::write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "team_ai.turn")
                        .by(agent)
                        .run(run_id)
                        .with_schema("momo.team_ai_turn.v1", audit_detail),
                )
                .await?;
                // ADR-0245 CQ2-1. Like the start of the task: the next step's job is the result.
                close_claimed_job_in_tx(conn, &claim, JobEnd::Done, Some("team ai task step done"))
                    .await?;
                Ok(Committed::Continued)
            })
        })
        .await;
        if committed.is_ok() {
            self.spend.written(job);
        }
        match committed {
            Ok(Committed::Continued) => {
                tracing::info!(run_id = %run_id, step, "team ai task step committed");
                self.settle_done(job, Some("team ai task step done")).await;
                Settlement::Skipped
            }
            // The row is already at its last note; what the person gets is that note.
            Ok(Committed::StepsExhausted) => {
                let note = self.team_ai_task_note(workspace_id, run_id).await;
                self.team_ai_task_interim(
                    job,
                    payload,
                    run_id,
                    team_ai::TASK_LIMIT_SENTENCE,
                    &note,
                    store::END_LIMIT,
                    None,
                    trace,
                )
                .await
            }
            Ok(Committed::Revoked) => {
                self.team_ai_finish(
                    job,
                    payload,
                    run_id,
                    None,
                    json!({}),
                    None,
                    Ending::Closed(READ_SCOPE_REVOKED),
                    Some(trace.clone()),
                )
                .await
            }
            Ok(Committed::Lost) | Ok(Committed::Cancelled) | Ok(Committed::Gone) => {
                self.settle_done(job, Some("team ai task step not committed"))
                    .await;
                Settlement::Skipped
            }
            Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
            Err(JobTxError::Db(error)) => {
                self.team_ai_task_release(workspace_id, run_id, token).await;
                self.settle_retryable(
                    job,
                    &format!("team ai task commit failed: {error}"),
                    &transport.endpoint,
                )
                .await
            }
        }
    }

    /// End the run with an interim report: a fixed sentence and the note — all that survives of the
    /// work (B5-5). `usage` is what is still to be charged (`None` when a transaction already wrote
    /// the ledger row). The run ends `failed` with `code`, one message is posted, the row ends.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn team_ai_task_interim(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        sentence: &str,
        note: &str,
        code: &'static str,
        usage: Option<Spend>,
        trace: &TurnTrace,
    ) -> Settlement {
        let body = team_ai::interim_report(sentence, note);
        self.team_ai_finish(
            job,
            payload,
            run_id,
            Some(body),
            json!({}),
            usage,
            Ending::Closed(code),
            Some(trace.clone()),
        )
        .await
    }

    /// A step ends without a message: a stop (the cancel route already wrote its own line and ended
    /// the row — this only keeps what the step spent on the ledger, tokens and searches alike, so the day's
    /// allowances (B9-2) count them, and makes sure the row is ended)
    /// or a run that ended through a path that does not know tasks.
    pub(super) async fn team_ai_task_drop(
        &self,
        job: &ClaimedAgentJob,
        run_id: Uuid,
        reason: &'static str,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let spent = self.spend.of(job);
        let done = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Some(spent) = &spent {
                    spent.record_in_tx(conn).await?;
                }
                store::end_in_tx(conn, workspace_id, run_id, reason).await?;
                Ok(())
            })
        })
        .await;
        match done {
            Ok(()) => {
                self.spend.written(job);
                self.settle_done(job, Some(reason)).await;
                Settlement::Skipped
            }
            Err(error) => {
                self.settle_retryable(
                    job,
                    &format!("team ai task close failed: {error}"),
                    &crate::personal::neutral_endpoint(),
                )
                .await
            }
        }
    }

    /// Another worker holds a live claim on this very step: do not call the model, come back later.
    /// A job that has been back as often as its attempts allow does not just disappear — a step
    /// job that goes away without ending the task would leave a row nobody continues (#5029). The
    /// task ends here with `task_failed` and an interim report built from `note`, like every other
    /// early end of a task: one message, the run's end and the row's end in one transaction.
    async fn team_ai_task_wait(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        note: &str,
        trace: &TurnTrace,
    ) -> Settlement {
        if job.attempts >= self.config.max_attempts {
            return self
                .team_ai_task_interim(
                    job,
                    payload,
                    run_id,
                    team_ai::TASK_STALLED_SENTENCE,
                    note,
                    store::END_FAILED,
                    None,
                    trace,
                )
                .await;
        }
        self.hand_back(
            job,
            backoff_seconds(job.attempts),
            "team ai task step is held by another worker",
            true,
            None,
        )
        .await
    }

    /// Has a person stopped this run? (B5-8, read before every model call of a step.)
    pub(super) async fn team_ai_task_stopped(
        &self,
        workspace_id: Uuid,
        run_id: Uuid,
    ) -> Result<bool, DbError> {
        let status = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                momo_agent::team_ai_task::run_status_in_tx(conn, workspace_id, run_id).await
            })
        })
        .await?;
        Ok(status == Some(RunStatus::Cancelled))
    }

    /// The note a task holds now (empty when the row is gone or ended).
    async fn team_ai_task_note(&self, workspace_id: Uuid, run_id: Uuid) -> String {
        with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move { store::load_in_tx(conn, workspace_id, run_id).await })
        })
        .await
        .ok()
        .flatten()
        .map(|row| row.note)
        .unwrap_or_default()
    }

    /// Give a step's claim back (best effort: an expired claim is taken over anyway).
    pub(crate) async fn team_ai_task_release(&self, workspace_id: Uuid, run_id: Uuid, token: Uuid) {
        let released = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(
                async move { store::release_claim_in_tx(conn, workspace_id, run_id, token).await },
            )
        })
        .await;
        if let Err(error) = released {
            tracing::warn!(run_id = %run_id, error = %error, "team ai task claim not released");
        }
    }

    /// The job ran out of attempts and the run failed for good (`settle_retryable`'s last attempt):
    /// end the run's task, if it has one, so its note does not outlive the run. Best effort — the
    /// sweep below closes whatever this misses.
    pub(crate) async fn team_ai_task_end_failed(&self, workspace_id: Uuid, run_id: Uuid) {
        let ended = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                store::end_in_tx(conn, workspace_id, run_id, store::END_FAILED).await
            })
        })
        .await;
        if let Err(error) = ended {
            tracing::warn!(run_id = %run_id, error = %error, "team ai task not ended with its failed run");
        }
    }

    /// The orphan sweep (B13-I7): close every active task whose run ended through a path that does
    /// not know tasks, so no note outlives its run. The read is cross-tenant (the worker's own
    /// BYPASSRLS connection, like the job claim); each write is one workspace's tenant transaction.
    /// Returns how many rows it closed.
    pub async fn sweep_orphan_tasks(&self) -> Result<u64, DbError> {
        let workspaces = {
            let mut conn = self.pool.acquire().await.map_err(DbError::from)?;
            store::workspaces_with_orphan_tasks(&mut conn, 50).await?
        };
        let mut closed = 0;
        for workspace_id in workspaces {
            closed += with_tenant_tx(&self.pool, workspace_id, move |conn| {
                Box::pin(async move { store::end_orphan_tasks_in_tx(conn, workspace_id).await })
            })
            .await?;
        }
        Ok(closed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #4968: the kinds of a step are counted from the calls **the server ran** — the message search
    /// is `search`, every other read (the attachment read too) is `read`, the provider's searches are
    /// `web` — whatever spelling the model used for a tool's name, and a provider's nonsense (a
    /// negative count) is no count.
    #[test]
    fn a_steps_counts_follow_the_calls_the_server_ran() {
        let trace = TurnTrace {
            tools: [
                "search_messages",
                "read_channel",
                "read_thread",
                "read_attachment",
                "search_messages",
            ]
            .map(String::from)
            .to_vec(),
            web_searches: 2,
            ..TurnTrace::default()
        };
        assert_eq!(
            step_counts(&trace),
            store::StepCounts {
                reads: 3,
                searches: 2,
                web: 2
            }
        );
        let spelled = TurnTrace {
            tools: vec!["Search-Messages".to_string()],
            ..TurnTrace::default()
        };
        assert_eq!(step_counts(&spelled).searches, 1);
        let odd = TurnTrace {
            web_searches: -4,
            ..TurnTrace::default()
        };
        assert!(step_counts(&odd).is_empty());
    }

    /// #4968: the progress line's limit is the Agent Port stage marker's. `momo-agent` cannot depend
    /// on `momo-t3` (a boundary test in momo-server pins that), so the two numbers are tied together
    /// here, where both crates are in reach.
    #[test]
    fn the_progress_lines_limit_is_the_stage_markers() {
        assert_eq!(
            store::STAGE_LABEL_CHARS_MAX,
            momo_t3::work_share::MAX_STAGE_MARKER_CHARS
        );
    }
}
