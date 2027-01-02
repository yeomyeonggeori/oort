//! The team AI's **delegation to Hermes**, worker half (ADR-0201 증보 v4 P3~P9, #5370 = P14-S2).
//!
//! S1 (#5369) built the door: whether `ask_hermes` is on a request, and what a call is checked against. This
//! is what sits behind it. A delegation is **one step of the task mode** — not a wait inside the helper's
//! short turn (F3: the turn is short, Hermes is an agent loop; F4: a wait would hold the helper's only
//! concurrent slot):
//!
//! 1. **The first turn ends** ([`AgentWorker::team_ai_delegation_begin`]): one transaction writes the task
//!    row with the delegation marker `pending` and the one request sentence, the progress line, the
//!    `delegate` activity and the resume job. The turn's own spend is on the ledger.
//! 2. **The resume step** ([`AgentWorker::run_team_ai_delegation_step`]) is the only code that calls Hermes:
//!    claim the step → re-judge the things that can change (the bundle, the target, the declarations, the
//!    pin) → **one transaction under the workspace lock** that re-judges the limits and writes `called`
//!    (the at-most-once marker, before any byte leaves) and stretches the claim to the worst time of what
//!    follows → **one request to Hermes** under its own deadline → the merging model call (no tools) →
//!    **one finishing transaction**: the message, the run's end, the helper's ledger row, the Hermes
//!    ledger row, the marker's move, the audit row, the row's end (the sentence gone).
//!
//! | rule | where |
//! |---|---|
//! | `called` before the call; a claim that meets it never calls (A12) | [`mark_called_in_tx`](momo_agent::team_ai_task::mark_called_in_tx) — the `delegation_state = 'pending'` predicate is the guard |
//! | a live claim on a `called` step is waited out, for as long as the lease lives and no longer | [`AgentWorker::team_ai_delegation_wait`] (the review's Low: not 8 attempts) |
//! | an expired claim on a `called` step ends `failed`, once, without a call | [`AgentWorker::team_ai_delegation_reclaimed`] |
//! | our own Hermes is asked for one thing at a time (ADR-0245 CQ6-7) | [`crate::hermes_door`], before `called` |
//! | the limits are judged again under the lock (A9) | [`AgentWorker::delegation_commit_called`] |
//! | the body to Hermes: fixed instruction, clock, random mark, the sentence | [`momo_workspace_actions::team_ai_hermes_exec::system_message`] — and a [`ChatRequest`] with **no tools** |
//! | the answer is data; the merging call has no tools (A6) | [`merge`](AgentWorker::delegation_merge) |
//! | every ending of a `called` delegation writes one Hermes ledger row (A8, A13) | the settlement in `team_ai_finish`, and `end_in_tx` for the paths that never meet the answer |

use super::*;

use momo_agent::run_event::{append_run_event_in_tx, AppendedRunEvent};
use momo_agent::team_ai_task::{
    self as store, ClaimOutcome, CreateOutcome, DelegationMark, DelegationState, NewDelegation,
    NewTask, TaskRow,
};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_workspace_actions::team_ai_hermes_exec as exec;

use std::sync::atomic::{AtomicBool, Ordering};

use crate::agent_picture::{PictureRefusal, PictureWriter};
use crate::hermes_door;
use crate::provider::DeltaSink;

/// Room kept between the stretched claim and the end of the job's own lease: a job that is re-claimed after
/// its lease expired must find the dead worker's claim expired too, or it would wait for nothing.
const LEASE_MARGIN_SECS: i64 = 15;
/// Seconds the stretched claim keeps beyond the worst time of the call and the merging (the commit, the
/// scheduler, a slow disk).
const CLAIM_SLACK_SECS: u64 = 30;
/// The activity of a delegation is one ledger id for its whole life (`s1_delegate`): `in_progress` at the
/// start, then `completed` or `failed`. It is the first step's id by design, whatever step ends it.
const ACTIVITY_STEP: i32 = 1;

/// The seconds the task claim is stretched to when `called` is written, for `job` at `now`: the call's
/// own deadline, the merging's two attempts and a slack — and never past the end of **this job's own
/// lease** less [`LEASE_MARGIN_SECS`]. A job that is re-claimed can only come after its lease has ended,
/// so a claim that ends before that has expired by then and the re-claimed job has nothing to wait for
/// (F18). The lease is the one the job was really claimed with (`WORKER_LEASE_SECONDS`, 300 s by
/// default; `lease_expires_at`) less what has already passed since — not the default as a constant: an
/// operator who shortens the lease, or a step that reached its commit late, gets a shorter claim instead
/// of one that outlives the lease (the security review's L2). If the lease is shorter than the worst time
/// of the call plus the margin, the claim ends before the call can: a re-claim then ends the delegation
/// `failed` without calling again (the CAS on `called` keeps it at most once) and a late answer is
/// dropped — safe, but the answer is lost.
///
/// An `image` delegation has one more thing after the merging call that takes time: the picture's upload
/// (S4, ADR-0151 증보 8 W7, [`crate::agent_picture::WRITE_DEADLINE`], 40 s), so its worst case is that much
/// longer: 120 + 2 × 40 + 30 + 40 = 270 s with the defaults, and a job is leased for 300.
///
/// `min` then `max`, never `clamp`: with a lease nearly gone the upper bound is below the lower one, and
/// `clamp` panics on that. One second is the floor (a valid interval; a re-claim finds it expired).
fn claim_secs_for(
    config: &crate::WorkerConfig,
    kind: HermesKind,
    job: &ClaimedAgentJob,
    now: chrono::DateTime<chrono::Utc>,
) -> i64 {
    let upload = if kind.draws() {
        crate::agent_picture::WRITE_DEADLINE.as_secs()
    } else {
        0
    };
    let worst = config.hermes_deadlines.of(kind).as_secs()
        + 2 * config.team_ai_model_timeout.as_secs()
        + CLAIM_SLACK_SECS
        + upload;
    let lease_left_secs = (job.lease_expires_at - now).num_seconds();
    i64::try_from(worst)
        .unwrap_or(i64::MAX)
        .min(lease_left_secs.saturating_sub(LEASE_MARGIN_SECS))
        .max(1)
}

/// The word of a stored kind as a `&'static str`: a kind's own name, or that this code does not know it.
pub(super) fn kind_word(kind: &str) -> &'static str {
    HermesKind::parse(kind).map_or("unknown", HermesKind::as_str)
}

/// Hears how the merging call ended: whether a message without a word is the model's last. One that would not go on, or
/// whose thought took the whole limit, says the same when it is asked the same (#8097).
#[derive(Default)]
struct HowItEnded {
    for_good: AtomicBool,
}

impl DeltaSink for HowItEnded {
    fn text_delta(&self, _delta: &str) {}

    fn stopped(&self, reason: &str) {
        let for_good = matches!(reason, "refusal" | "max_tokens");
        self.for_good.store(for_good, Ordering::SeqCst);
    }
}

/// What the first turn hands to [`AgentWorker::team_ai_delegation_begin`]: the accepted call.
pub(super) struct DelegationStart {
    pub kind: HermesKind,
    /// The cleaned request sentence (2~1,200 characters). Lives in this value and in the task row.
    pub request: String,
    /// The Hermes's current display name, for the progress line (never for the body sent to Hermes).
    pub display_name: String,
}

impl std::fmt::Debug for DelegationStart {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "DelegationStart {{ kind: {:?}, request: <{} chars> }}",
            self.kind,
            self.request.chars().count()
        )
    }
}

/// How a delegation ended, as the transaction that finishes the run needs it — names and numbers only.
#[derive(Debug, Clone)]
pub(super) struct HermesSettlement {
    pub kind: &'static str,
    pub target: Uuid,
    /// The audit row's closed word: `ok` or one of [`DelegateCode`]'s.
    pub code: &'static str,
    /// `Some(done | failed)`: the marker moves and the Hermes ledger row is written. `None`: the
    /// delegation never reached `called` (nothing to settle, one audit row only).
    pub to: Option<DelegationState>,
    pub ms: i64,
    /// The ledger row: the label Hermes is known by and the tokens it reported, or an estimate.
    pub model: String,
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
    pub estimated: bool,
    /// The target's current display name, for the 「위임 결과 수신」 line.
    pub display_name: String,
    /// `Some(bytes)` — the size of the attachment the api stored for this delegation — when a picture was
    /// written, `None` when none was. Its presence (not its value) is what tells the finishing transaction to
    /// post the answer **with** the run's picture (P6): a number, never a byte, and never a number standing
    /// in for "there is one".
    pub picture_bytes: Option<i64>,
}

/// One `team_ai.delegate` audit row (P11): run, kind, closed result code, ms, picture bytes (the size of the
/// attachment the api stored; `0` for none), the target agent's id. **Never the request sentence, an
/// answer, a picture or a `MEDIA` line** (H9-I10).
#[allow(clippy::too_many_arguments)]
pub(super) async fn write_delegate_audit(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent: Uuid,
    kind: &str,
    target: Uuid,
    code: &str,
    ms: i64,
    picture_bytes: i64,
) -> Result<(), DbError> {
    audit::write_audit(
        conn,
        &AuditEntry::new(workspace_id, team_ai_hermes::AUDIT_DELEGATE)
            .by(agent)
            .about(target)
            .run(run_id)
            .with_schema(
                team_ai_hermes::AUDIT_DELEGATE_SCHEMA,
                json!({
                    "kind": kind,
                    "code": code,
                    "target": target.to_string(),
                    "ms": ms,
                    "picture_bytes": picture_bytes,
                }),
            ),
    )
    .await?;
    Ok(())
}

/// The progress line and the activity of a delegation that ended: 「위임 결과 수신: …」 when the answer came,
/// and the `delegate` activity `completed` / `failed`. A report the shared rule refuses is logged by
/// closed words and the delegation goes on — a decoration must not stop the run.
pub(super) async fn write_delegate_progress(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent: Uuid,
    settle: &HermesSettlement,
    to: DelegationState,
) -> Result<(), DbError> {
    if to == DelegationState::Done {
        append_run_event_in_tx(
            conn,
            workspace_id,
            run_id,
            AppendedRunEvent::Stage(&store::delegation_stage_label(
                &settle.display_name,
                settle.kind,
                true,
            )),
            agent,
        )
        .await?;
    }
    let status = if to == DelegationState::Done {
        "completed"
    } else {
        "failed"
    };
    if let store::ProgressWrite::Refused(fault) = store::record_delegate_activity_in_tx(
        conn,
        workspace_id,
        run_id,
        agent,
        ACTIVITY_STEP,
        status,
    )
    .await?
    {
        tracing::warn!(
            run_id = %run_id,
            field = fault.field.as_str(),
            rule = fault.rule.as_str(),
            "team ai delegation: a progress report was refused by the shared rule"
        );
    }
    Ok(())
}

/// How the first turn's attempt to start a delegation ended.
#[derive(Clone)]
enum Began {
    Started,
    /// Too many tasks are running, or the run has no step left to spend.
    Busy,
    /// The `hermes` bundle was switched off while the model was thinking (B13-I5).
    RoleOff,
    /// A row for the run already exists: another attempt of this very turn started it.
    AlreadyExists,
    /// The run is cancelled or gone.
    Gone,
}

/// What the `called` commit decided.
enum Called {
    /// This step owns the call: the sentence, the Hermes it goes to, the label to write on its ledger row.
    Go {
        request: String,
        target: Uuid,
        display_name: String,
    },
    /// A limit closed the door at the moment of the commit (P2 G6, judged under the lock).
    Limit(DelegateCode),
    /// A gate that can change (the target, the bundle's pin) no longer holds.
    Unavailable,
    /// The `hermes` bundle is off now (B13-I5).
    RoleOff,
    /// A person stopped the run.
    Cancelled,
    /// The run or the helper is gone.
    Gone,
    /// The marker was not `pending` for this claim any more: someone else holds or has made the call.
    Lost,
}

/// What came back from the one request to Hermes.
pub(crate) enum HermesReply {
    Answer {
        text: String,
        usage: Option<ChatUsage>,
        ms: i64,
        /// The label the Hermes ledger row carries (the pin's model, or the worker's default).
        label: String,
    },
    Failed {
        code: DelegateCode,
        ms: i64,
        label: String,
    },
}

/// The merging call's outcome.
enum Merged {
    Text(String),
    /// The model called a tool it was not offered, or both attempts produced nothing usable.
    Failed,
}

/// The `Ending::Closed` code of a delegation that ends in a fixed sentence — a closed word per code, so a
/// run's error code tells an operator what happened without a line of Hermes's words.
fn closed_code(code: DelegateCode) -> &'static str {
    match code {
        DelegateCode::CapReached => "hermes_cap_reached",
        DelegateCode::RateLimited => "hermes_rate_limited",
        DelegateCode::Busy => "hermes_busy",
        DelegateCode::Timeout => "hermes_timeout",
        DelegateCode::Unavailable => "hermes_unavailable",
        DelegateCode::NoTool => "hermes_no_tool",
        DelegateCode::Refused => "hermes_refused",
        DelegateCode::PictureFailed => "hermes_picture_failed",
        _ => "hermes_failed",
    }
}

/// A transport or HTTP failure of the one request, as the closed code a person is told (P9). Hermes's own
/// words are never kept: the status number is all that is read.
///
/// An answer larger than the provider's body cap ([`ProviderError::BodyTooLarge`], 12 MiB — sized for a 5 MiB
/// picture in base64 and nothing bigger) is, for an `image` delegation, a picture past the size limit (P6:
/// over the limit is `picture_failed`); for a search it is a plain `failed`.
fn reply_code(error: &ProviderError, kind: HermesKind) -> DelegateCode {
    match error {
        ProviderError::BodyTooLarge { .. } if kind.draws() => DelegateCode::PictureFailed,
        ProviderError::TimedOut(_) => DelegateCode::Timeout,
        // A busy Hermes says so with 429/503 (T5): "a moment later", not "it broke".
        ProviderError::HttpStatus(429 | 503, _) => DelegateCode::Busy,
        ProviderError::Unreachable(_) | ProviderError::EgressDenied(_) => DelegateCode::Unavailable,
        ProviderError::HttpStatus(status, _) if *status >= 500 => DelegateCode::Unavailable,
        _ => DelegateCode::Failed,
    }
}

impl AgentWorker {
    /// The first turn's call of `ask_hermes` passed every check: **start the delegation** — one
    /// transaction, or a fixed sentence. Nothing is half-started, and **Hermes is not called here**.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn team_ai_delegation_begin(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        requester: &momo_agent::card_suggest::SuggestionRequester,
        candidates: &[(Uuid, String, String)],
        start: DelegationStart,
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
        let audit_detail = audit_trace.audit_detail(spend, "delegation_started");
        let stage = store::delegation_stage_label(&start.display_name, start.kind.as_str(), false);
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
        let began = with_result_tx(&self.pool, job, move |conn| {
            let audit_detail = audit_detail.clone();
            let job_payload = job_payload.clone();
            let stage = stage.clone();
            let request = start.request.clone();
            let kind = start.kind;
            let (claim, spent) = (claim.clone(), spent.clone());
            Box::pin(async move {
                let Some(snapshot) = lock_gateway_run_in_tx(conn, workspace_id, run_id).await?
                else {
                    store::end_in_tx(conn, workspace_id, run_id, store::END_AGENT_GONE).await?;
                    if let Some(spent) = &spent {
                        spent.record_in_tx(conn).await?;
                    }
                    return Ok(Began::Gone);
                };
                // What this turn spent is real whatever comes of the delegation: written first.
                if let Some(spent) = &spent {
                    spent.record_in_tx(conn).await?;
                }
                if snapshot.status == RunStatus::Cancelled {
                    return Ok(Began::Gone);
                }
                // ADR-0241 D6 (#8175): nobody would read what comes back, so nothing is asked of Hermes.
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
                // B13-I5, third fence — and the bundle that matters to a delegation is `hermes`, not
                // `long_research` (F17, P4-4): read as it is NOW.
                if !team_ai::read_roles_in_tx(conn, workspace_id)
                    .await?
                    .is_on(momo_agent::team_ai_roles::HERMES)
                {
                    return Ok(Began::RoleOff);
                }
                let new = NewTask {
                    workspace_id,
                    run_id,
                    agent_member_id: agent,
                    plan: &[],
                    note: "",
                    model_calls,
                    tool_calls,
                    web_searches: searches,
                };
                let delegation = NewDelegation {
                    kind: kind.as_str(),
                    request: &request,
                };
                match store::create_with_delegation_in_tx(
                    conn,
                    &new,
                    requester_id,
                    &limits,
                    Some(&delegation),
                )
                .await?
                {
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
                    AppendedRunEvent::Stage(&stage),
                    agent,
                )
                .await?;
                if let store::ProgressWrite::Refused(fault) = store::record_delegate_activity_in_tx(
                    conn,
                    workspace_id,
                    run_id,
                    agent,
                    ACTIVITY_STEP,
                    "in_progress",
                )
                .await?
                {
                    tracing::warn!(
                        run_id = %run_id,
                        field = fault.field.as_str(),
                        rule = fault.rule.as_str(),
                        "team ai delegation: a progress report was refused by the shared rule"
                    );
                }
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
                // ADR-0245 CQ2-1. Here, and where the conversation is shut: the job that will call Hermes is this
                // one's result. Every other way out has a sentence that follows, or nothing to say.
                close_claimed_job_in_tx(
                    conn,
                    &claim,
                    JobEnd::Done,
                    Some("team ai delegation started"),
                )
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
                tracing::info!(run_id = %run_id, "team ai delegation started");
                self.settle_done(job, Some("team ai delegation started"))
                    .await;
                Settlement::Skipped
            }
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
                    Some(momo_agent::tools::ASK_HERMES),
                )
                .await
            }
            Ok(Began::AlreadyExists) => {
                self.settle_done(job, Some(store::SkipReason::StepDone.as_str()))
                    .await;
                Settlement::Skipped
            }
            Ok(Began::Gone) => {
                self.settle_done(job, Some("team ai delegation: run is gone or cancelled"))
                    .await;
                Settlement::Skipped
            }
            Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
            Err(JobTxError::Db(error)) => {
                self.settle_retryable(
                    job,
                    &format!("team ai delegation start failed: {error}"),
                    &crate::personal::neutral_endpoint(),
                )
                .await
            }
        }
    }

    /// The seconds the claim is stretched to when `called` is written: see [`claim_secs_for`].
    fn delegation_claim_secs(&self, kind: HermesKind, job: &ClaimedAgentJob) -> i64 {
        claim_secs_for(&self.config, kind, job, chrono::Utc::now())
    }

    /// Run the delegation step (`step >= 2` of a row that carries the marker). `gathered` was read at the
    /// top of the job: the task row, the run's status and the requester derived again from the run row.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run_team_ai_delegation_step(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        transport: &mut ResolvedTransport,
        gathered: Gathered,
        step: i32,
        task: TaskRow,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let agent = payload.agent_member_id;
        let model = payload.model_or(&self.config.default_model).to_string();
        let wire = transport.endpoint.wire;
        let mut trace = TurnTrace {
            model: model.clone(),
            wire: wire.as_str(),
            task_step: Some(step),
            ..TurnTrace::default()
        };
        let Some(mark) = task.delegation.clone() else {
            self.settle_done(job, Some(store::SkipReason::NoTask.as_str()))
                .await;
            return Settlement::Skipped;
        };

        // The run itself: a stop is honoured before anything costs; a run that ended through a path that
        // does not know tasks closes the row (`end_in_tx` settles a called delegation on the way).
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
        // B5-6: no human who asked, no delegation. (Silent, like the quick path's no-requester close.)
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
        if !gathered.state.enabled {
            return self
                .team_ai_close(job, payload, run_id, "team_ai_disabled")
                .await;
        }
        // A marker that already finished while the row is still active is not a thing this code writes
        // (the marker and the row end in one transaction); close the row rather than run anything.
        if matches!(mark.state, DelegationState::Done | DelegationState::Failed) {
            return self.team_ai_task_drop(job, run_id, store::END_FAILED).await;
        }
        if mark.state == DelegationState::Pending
            && transport.needs_refresh(crate::now_ms())
            && self.refresh_and_reseal(transport).await.is_err()
        {
            return self
                .team_ai_task_interim(
                    job,
                    payload,
                    run_id,
                    team_ai::TASK_PROVIDER_ERROR_SENTENCE,
                    "",
                    store::END_PROVIDER_ERROR,
                    None,
                    &trace,
                )
                .await;
        }

        // The step is executed under a claim: of two jobs for one step, one proceeds.
        let token = job.lease_id;
        let claimed = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                store::claim_step_in_tx(conn, workspace_id, run_id, step, token).await
            })
        })
        .await;
        let claimed_row = match claimed {
            Ok(ClaimOutcome::Claimed(row)) => row,
            Ok(ClaimOutcome::Taken) => {
                return self
                    .team_ai_delegation_wait(job, workspace_id, run_id)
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
                        &format!("team ai delegation claim failed: {error}"),
                        &transport.endpoint,
                    )
                    .await
            }
        };
        let Some(mark) = claimed_row.delegation.clone() else {
            self.settle_done(job, Some(store::SkipReason::NoTask.as_str()))
                .await;
            return Settlement::Skipped;
        };
        let kind = HermesKind::parse(&mark.kind);

        // I5: the marker says a call may have happened. This claim is the one that outlived the first
        // worker's — it never calls again; the honest ending is `failed` (T7: no picture twice).
        if mark.state != DelegationState::Pending {
            return self
                .team_ai_delegation_reclaimed(job, payload, run_id, &mark, trace)
                .await;
        }
        let Some(kind) = kind else {
            return self
                .team_ai_delegation_unavailable(job, payload, run_id, trace, &mark, None)
                .await;
        };

        // The team's own usage limits (B9) judge the merging call this step is about to make, exactly as
        // they judge any step.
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
                    "",
                    store::END_LIMIT,
                    None,
                    &trace,
                )
                .await;
        }

        // P4-5: the gates that can change between the advertisement and now, judged again. The bundle and
        // the target are read inside the `called` transaction; what the process itself holds (the
        // declarations, the kind, the search switches) and the pin are judged here, right before it.
        let web = WebSearch::judge(
            gathered.state.web_search,
            caps.search_off(),
            wire_searches(wire),
            team_ai_limits::search_cap(&gathered.state.limits, &caps)
                .is_some_and(|cap| gathered.searches_today >= cap),
        );
        // #5372 (P14-S4): the writer an `image` delegation posts its picture with. The door offered `image` by
        // the code constant and the operator's declaration alone (P6, A10); what **this process** can really
        // do is judged here with the other gates that can change, right before Hermes is called — no private
        // origin (or no client) means the picture could not be posted, and a subscription call whose result
        // nobody can post is not made: the delegation ends `unavailable`, no `called`, no ledger row, no
        // count. (A missing origin is not a closed door at the advertisement: it is an operator's mistake
        // this step turns into a fixed sentence instead of a wasted picture.)
        let writer: Option<PictureWriter> = kind
            .draws()
            .then(|| PictureWriter::new(self.config.api_internal_origin.as_deref()))
            .flatten();
        let gates_hold = self.config.hermes.g4().is_ok()
            && self.config.hermes.declares(kind)
            // `image` needs the code constant (S4 turned it on) and a writer: it is never callable without
            && (!kind.draws()
                || (team_ai_hermes::ATTACHMENT_WRITE_PATH_READY && writer.is_some()))
            // …and the operator's oort-side attestation that Hermes delivers media strictly — the very one the
            // hosted expression door opens on (security review M1 of #5372). Without it a `MEDIA:` line the
            // model names could be turned into any file Hermes can read, on a volume every workspace shares;
            // Hermes's own boot gate is the first lock, this is the second, and a worker that cannot see the
            // first does not call on its word alone. Judged here, like the writer: not an advertisement switch
            && (!kind.draws() || self.config.hosted_media_strict)
            // ADR-0240 D3: and an app icon needs the feature itself
            && (kind != HermesKind::AppIcon || self.config.app_icons)
            // T14: the administrator's search switch and the operator's `0` close Hermes's search too,
            // also for a request that was already on its way when they were thrown
            && (kind != HermesKind::WebSearch
                || !matches!(web, WebSearch::Off | WebSearch::OperatorOff));
        let pre_target = if gates_hold {
            self.delegation_pre_target(workspace_id, agent, requester.member_id)
                .await
        } else {
            None
        };
        let Some(pre_target) = pre_target else {
            return self
                .team_ai_delegation_unavailable(job, payload, run_id, trace, &mark, Some(kind))
                .await;
        };

        // ADR-0245 CQ6-7 (#8097) — a place with our own Hermes, before the marker: a step that finds none has called
        // nobody. It lets go of the step and stands in line again. The run stays `running`, as in
        // `AgentWorker::wait_for_hermes`: this work is under way.
        let Some(place) = self.hermes_door.enter(token) else {
            self.team_ai_task_release(workspace_id, run_id, token).await;
            let delay = hermes_door::come_back_in(token);
            return self
                .hand_back(job, delay, hermes_door::BUSY, false, None)
                .await;
        };

        // The `called` commit (the at-most-once marker) under the workspace lock.
        let claim_secs = self.delegation_claim_secs(kind, job);
        let called = self
            .delegation_commit_called(
                workspace_id,
                agent,
                run_id,
                token,
                &requester,
                pre_target,
                claim_secs,
                &caps,
                kind,
            )
            .await;
        let (request, target, display_name) = match called {
            Ok(Called::Go {
                request,
                target,
                display_name,
            }) => (request, target, display_name),
            Ok(Called::Limit(code)) => {
                return self
                    .team_ai_delegation_ended_without_call(
                        job, payload, run_id, trace, &mark, kind, code,
                    )
                    .await
            }
            Ok(Called::Unavailable) => {
                return self
                    .team_ai_delegation_unavailable(job, payload, run_id, trace, &mark, Some(kind))
                    .await
            }
            Ok(Called::RoleOff) => {
                return self
                    .team_ai_finish(
                        job,
                        payload,
                        run_id,
                        Some(team_ai::ROLE_OFF_SENTENCE.to_string()),
                        json!({}),
                        None,
                        Ending::Closed(store::END_ROLE_OFF),
                        Some(trace),
                    )
                    .await
            }
            Ok(Called::Cancelled) => {
                return self
                    .team_ai_task_drop(job, run_id, store::END_CANCELLED)
                    .await
            }
            Ok(Called::Gone) | Ok(Called::Lost) => {
                self.settle_done(job, Some("team ai delegation: not ours to call"))
                    .await;
                return Settlement::Skipped;
            }
            Err(error) => {
                self.team_ai_task_release(workspace_id, run_id, token).await;
                return self
                    .settle_retryable(
                        job,
                        &format!("team ai delegation commit failed: {error}"),
                        &transport.endpoint,
                    )
                    .await;
            }
        };

        // From here the sentence has left the database for this worker's memory, and the marker says
        // `called`: whatever happens, nothing in this job (or any other) sends it again.
        let started = Instant::now();
        // A stop that landed between the commit and the request: nothing is sent (the cancel route has
        // already ended the row and settled the ledger).
        if self
            .team_ai_task_stopped(workspace_id, run_id)
            .await
            .unwrap_or(false)
        {
            return self
                .team_ai_task_drop(job, run_id, store::END_CANCELLED)
                .await;
        }
        let reply = self
            .delegation_call(workspace_id, target, kind, &request)
            .await;
        drop(place); // what follows is the helper's own work
        trace.hermes = Some(HermesTrace {
            offered: vec![kind.as_str()],
            ..HermesTrace::default()
        });

        // The picture of an `image` delegation, as bytes — and nowhere else (#5372). It lives in this local
        // from the raw answer to the writer: not in the model's input, not in a log line (`PictureBytes` prints
        // a length), not in the audit row, not in the task row.
        let mut picture: Option<exec::PictureBytes> = None;
        // An app icon was asked for and only words came back.
        let mut only_words = false;
        let (code, to, usage_row, merge_input) = match reply {
            HermesReply::Failed { code, ms, label } => {
                if kind == HermesKind::AppIcon {
                    self.note_icon_drawing(
                        workspace_id,
                        run_id,
                        momo_agent::drawing::DrawingOutcome::NoPicture,
                    )
                    .await;
                }
                let settle = HermesSettlement {
                    kind: kind.as_str(),
                    target,
                    code: code.as_str(),
                    to: Some(DelegationState::Failed),
                    ms,
                    model: label,
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    estimated: true,
                    display_name,
                    picture_bytes: None,
                };
                if let Some(hermes) = trace.hermes.as_mut() {
                    hermes.results.push(code.as_str());
                    hermes.settle = Some(settle);
                }
                trace.latency_ms = millis(started);
                return self
                    .team_ai_finish(
                        job,
                        payload,
                        run_id,
                        Some(exec::fixed_sentence(code).to_string()),
                        json!({}),
                        None,
                        Ending::Closed(closed_code(code)),
                        Some(trace),
                    )
                    .await;
            }
            HermesReply::Answer {
                text,
                usage,
                ms,
                label: hermes_label,
            } => {
                // #5372: what an `image` delegation drew, taken from the RAW answer (the cleaning below reads at
                // most 400,000 characters and a 5 MiB picture is ~7 million) before any of it is cleaned. Not
                // an image delegation: nothing is taken, whatever its text holds (S3 review I3).
                let drew = exec::picture_of(kind, &text);
                let mut answer = exec::clean_answer(&text);
                let (prompt_tokens, completion_tokens, estimated) = match usage {
                    Some(usage) => (usage.prompt_tokens, usage.completion_tokens, false),
                    None => {
                        // an estimate of what Hermes SAID: a picture's base64 is millions of characters and
                        // no tokens, so for an image only the words count
                        let spoken = if kind.draws() {
                            answer.text.chars().count()
                        } else {
                            text.chars().count()
                        };
                        (
                            i32::try_from(request.chars().count() / 3 + 1).unwrap_or(i32::MAX),
                            i32::try_from(spoken / 3 + 1).unwrap_or(i32::MAX),
                            true,
                        )
                    }
                };
                let usage_row = (
                    hermes_label,
                    prompt_tokens,
                    completion_tokens,
                    estimated,
                    ms,
                );
                if let Err(code) = drew {
                    // Nothing says a picture was made. (One that came and could not be used says nothing against it.)
                    if kind == HermesKind::AppIcon && code == DelegateCode::Failed {
                        only_words = !answer.is_empty();
                        self.note_icon_drawing(
                            workspace_id,
                            run_id,
                            momo_agent::drawing::DrawingOutcome::NoPicture,
                        )
                        .await;
                    }
                    // an image delegation whose answer holds no usable picture: `picture_failed` when
                    // Hermes handed something over that cannot be used (or said it drew one), `failed` when
                    // nothing says a picture was made — no merging call either way (P6, P9, A10)
                    (code, DelegationState::Failed, usage_row, None)
                } else if let Ok(Some(found)) = drew {
                    // one picture: the model is told a count (`pictures: 1`) and the words, never a byte
                    // or an address; an answer of only a picture is still an answer
                    picture = Some(found);
                    answer.pictures = 1;
                    let shown =
                        exec::result_for_model(kind, &answer).render(momo_agent::tools::ASK_HERMES);
                    (
                        DelegateCode::Failed,
                        DelegationState::Done,
                        usage_row,
                        Some(shown),
                    )
                } else if answer.is_empty() {
                    (
                        DelegateCode::Failed,
                        DelegationState::Failed,
                        usage_row,
                        None,
                    )
                } else {
                    let shown =
                        exec::result_for_model(kind, &answer).render(momo_agent::tools::ASK_HERMES);
                    (
                        DelegateCode::Failed,
                        DelegationState::Done,
                        usage_row,
                        Some(shown),
                    )
                }
            }
        };
        let (label, prompt_tokens, completion_tokens, estimated, ms) = usage_row;
        let settle_for = |code: &'static str, to: DelegationState, picture_bytes: Option<i64>| {
            HermesSettlement {
                kind: kind.as_str(),
                target,
                code,
                to: Some(to),
                ms,
                model: label.clone(),
                prompt_tokens,
                completion_tokens,
                estimated,
                display_name: display_name.clone(),
                picture_bytes,
            }
        };

        // Hermes answered nothing usable: the fixed `failed` sentence, no merging call.
        let Some(shown) = merge_input else {
            if let Some(hermes) = trace.hermes.as_mut() {
                hermes.results.push(code.as_str());
                hermes.settle = Some(settle_for(code.as_str(), to, None));
            }
            trace.latency_ms = millis(started);
            let sentence = if only_words {
                crate::hosted_door::ICON_ONLY_WORDS_SENTENCE
            } else {
                exec::fixed_sentence(code)
            };
            return self
                .team_ai_finish(
                    job,
                    payload,
                    run_id,
                    Some(sentence.to_string()),
                    json!({}),
                    None,
                    Ending::Closed(closed_code(code)),
                    Some(trace),
                )
                .await;
        };

        // P4-7: the merging call. A stop is read first; the call has NO tool of any kind.
        if self
            .team_ai_task_stopped(workspace_id, run_id)
            .await
            .unwrap_or(false)
        {
            return self
                .team_ai_finish(
                    job,
                    payload,
                    run_id,
                    None,
                    json!({}),
                    None,
                    Ending::Closed(store::END_CANCELLED),
                    Some(trace),
                )
                .await;
        }
        let mut spend: Option<Spend> = None;
        // An app icon has nothing to write up: one fixed sentence, and no model reads what Hermes said (ADR-0240 D2).
        let merged = if kind == HermesKind::AppIcon {
            Merged::Text(momo_agent::app_icon::CARD_SENTENCE.to_string())
        } else {
            self.delegation_merge(
                job,
                payload,
                run_id,
                transport,
                &model,
                (requester.member_id, &gathered.trigger_text),
                &shown,
                &mut trace,
                &mut spend,
            )
            .await
        };
        trace.latency_ms = millis(started);
        // What the person is told. A write-up that failed (a tool call, two empty answers) loses nothing
        // when the picture is in hand: the picture goes up with the fixed sentence (P16-D ⑪). A write-up
        // that failed on a search is the `failed` sentence, as before.
        let body: Option<String> = match merged {
            Merged::Text(text) => Some(text.chars().take(team_ai::ANSWER_CHARS_MAX).collect()),
            Merged::Failed if picture.is_some() => Some(exec::PICTURE_MADE_SENTENCE.to_string()),
            Merged::Failed => None,
        };
        let Some(body) = body else {
            // Hermes answered but the helper could not write it up: the delegation counts as failed for the
            // person (a fixed sentence — Hermes's words are never posted as they are).
            if let Some(hermes) = trace.hermes.as_mut() {
                hermes.results.push(DelegateCode::Failed.as_str());
                hermes.settle = Some(settle_for(
                    DelegateCode::Failed.as_str(),
                    DelegationState::Failed,
                    None,
                ));
            }
            return self
                .team_ai_finish(
                    job,
                    payload,
                    run_id,
                    Some(exec::fixed_sentence(DelegateCode::Failed).to_string()),
                    json!({}),
                    spend,
                    Ending::Closed(closed_code(DelegateCode::Failed)),
                    Some(trace),
                )
                .await;
        };

        // #5372 (P14-S4): the picture goes up **now** — after the merging call, right before the finishing
        // transaction (ADR-0151 증보 8 L3: a stop that lands while the helper writes up finds no row yet, and
        // the row write's own check refuses a later one), while the run is still `running` (S2's
        // measurement). A stop is read first: the person who stopped it gets no attachment. One write, no
        // retry: a failed one is `picture_failed` (a second token is a second picture).
        let mut picture_bytes: Option<i64> = None;
        if let Some(found) = picture.take() {
            if self
                .team_ai_task_stopped(workspace_id, run_id)
                .await
                .unwrap_or(false)
            {
                return self
                    .team_ai_finish(
                        job,
                        payload,
                        run_id,
                        None,
                        json!({}),
                        spend,
                        Ending::Closed(store::END_CANCELLED),
                        Some(trace),
                    )
                    .await;
            }
            let written = match writer.as_ref() {
                Some(writer) => {
                    writer
                        .write(&self.pool, workspace_id, run_id, agent, found.into_bytes())
                        .await
                }
                // unreachable by the gate above (an image step without a writer ended `unavailable`)
                None => Err(PictureRefusal::NoToken),
            };
            // An icon card is four pictures or no card (ADR-0240 D4).
            let written = written.and_then(|written| {
                if kind == HermesKind::AppIcon
                    && written.pictures != momo_messaging::AGENT_ICON_SHEET_PICTURES
                {
                    Err(PictureRefusal::Failed("not_a_sheet"))
                } else {
                    Ok(written)
                }
            });
            match written {
                Ok(written) => picture_bytes = Some(written.size_bytes),
                Err(refusal) => {
                    // closed words only: the refusal holds no token, no address, no message of the api
                    tracing::warn!(
                        %run_id,
                        cause = ?refusal,
                        "team ai delegation: the picture could not be posted"
                    );
                    if let Some(hermes) = trace.hermes.as_mut() {
                        hermes.results.push(DelegateCode::PictureFailed.as_str());
                        hermes.settle = Some(settle_for(
                            DelegateCode::PictureFailed.as_str(),
                            DelegationState::Failed,
                            None,
                        ));
                    }
                    return self
                        .team_ai_finish(
                            job,
                            payload,
                            run_id,
                            Some(exec::fixed_sentence(DelegateCode::PictureFailed).to_string()),
                            json!({}),
                            spend,
                            Ending::Closed(closed_code(DelegateCode::PictureFailed)),
                            Some(trace),
                        )
                        .await;
                }
            }
        }
        if let Some(hermes) = trace.hermes.as_mut() {
            hermes.results.push(team_ai_hermes::AUDIT_CODE_OK);
            hermes.settle = Some(settle_for(
                team_ai_hermes::AUDIT_CODE_OK,
                DelegationState::Done,
                picture_bytes,
            ));
        }
        // P8: the chip. A key only the server writes (`DELEGATED_PROPS_KEY` is stripped from every
        // person's and webhook's props).
        let mut props = json!({
            momo_agent::team_ai_task::DELEGATED_PROPS_KEY: [
                {"kind": kind.as_str(), "agent_member_id": target}
            ]
        });
        if kind == HermesKind::AppIcon {
            // the card's three keys, all the server's own; whose it is comes from the run
            if let (Some(props), Value::Object(card)) = (
                props.as_object_mut(),
                momo_agent::app_icon::card_props(requester.member_id),
            ) {
                props.extend(card);
            }
            self.note_icon_drawing(
                workspace_id,
                run_id,
                momo_agent::drawing::DrawingOutcome::Drew,
            )
            .await;
        }
        self.team_ai_finish(
            job,
            payload,
            run_id,
            Some(body),
            props,
            spend,
            Ending::Answered,
            Some(trace),
        )
        .await
    }

    /// G3 (+G5) right before the commit: the one Hermes this requester's delegation goes to, and whether
    /// its `operator_env` pin still resolves — `None` when either fails.
    async fn delegation_pre_target(
        &self,
        workspace_id: Uuid,
        helper: Uuid,
        requester: Uuid,
    ) -> Option<Uuid> {
        let pinned = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                team_ai_hermes::pinned_agents_in_tx(conn, workspace_id, helper).await
            })
        })
        .await
        .ok()?;
        let TargetResolution::One(one) = team_ai_hermes::resolve_target(&pinned, requester) else {
            return None;
        };
        match self.resolve_agent_pin(workspace_id, one.member_id).await {
            crate::PinOutcome::Applied(_, _, momo_settings::PinKind::OperatorEnv) => {
                Some(one.member_id)
            }
            _ => None,
        }
    }

    /// **The `called` commit** (ADR-0201 증보 v4 P4-5, P7): one transaction that, under the workspace lock,
    /// re-judges the bundle and the target, re-counts the day's, the requester's and the concurrent
    /// delegations (a delegation in flight counts — the count reads the marker, not the ledger) and — only
    /// if there is room — writes `called` and stretches the claim. The lock is what makes the overshoot
    /// zero: two delegations that reach the last free slot together are serialised here, and the second
    /// one sees the first one's `called`.
    #[allow(clippy::too_many_arguments)]
    async fn delegation_commit_called(
        &self,
        workspace_id: Uuid,
        helper: Uuid,
        run_id: Uuid,
        token: Uuid,
        requester: &momo_agent::card_suggest::SuggestionRequester,
        pre_target: Uuid,
        claim_secs: i64,
        caps: &team_ai_limits::OperatorCaps,
        kind: HermesKind,
    ) -> Result<Called, DbError> {
        let requester_id = requester.member_id;
        let channel_id = requester.channel_id;
        let caps = *caps;
        let bounds_base = (
            team_ai_hermes::REQUESTER_WINDOW_MAX,
            team_ai_hermes::CONCURRENT_MAX,
            self.config.team_ai_task.max_per_workspace,
            self.config.team_ai_task.max_per_requester,
        );
        with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // The same order as the start (the run's row, then the workspace lock): no deadlock between
                // the two writers of a delegation.
                let Some(snapshot) = lock_gateway_run_in_tx(conn, workspace_id, run_id).await?
                else {
                    store::end_in_tx(conn, workspace_id, run_id, store::END_AGENT_GONE).await?;
                    return Ok(Called::Gone);
                };
                if snapshot.status == RunStatus::Cancelled {
                    return Ok(Called::Cancelled);
                }
                // G1, as it is now.
                let state = team_ai::read_state_in_tx(conn, workspace_id).await?;
                if !state.roles.is_on(momo_agent::team_ai_roles::HERMES) {
                    return Ok(Called::RoleOff);
                }
                // G3, as it is now: exactly one Hermes, and the one the pin was checked for.
                let pinned =
                    team_ai_hermes::pinned_agents_in_tx(conn, workspace_id, helper).await?;
                let TargetResolution::One(target) =
                    team_ai_hermes::resolve_target(&pinned, requester_id)
                else {
                    return Ok(Called::Unavailable);
                };
                if target.member_id != pre_target {
                    return Ok(Called::Unavailable);
                }
                // G6, the authoritative judgement, under the workspace lock: counts from the marker, bounds
                // as they are now. The two task bounds were enforced when the row was created under this
                // same lock and a delegation is itself the task they count, so they are not asked again.
                let bounds = team_ai_hermes::DelegationBounds {
                    day_cap: team_ai_limits::delegation_cap(&state.limits, &caps),
                    requester_window_max: bounds_base.0,
                    concurrent_max: bounds_base.1,
                    tasks_workspace_max: bounds_base.2,
                    tasks_requester_max: bounds_base.3,
                };
                // ADR-0240 D2 · D6: an app icon is drawn for a member who is no guest, in a conversation that is still of
                // two, and every call is counted for that person over both roads. Judged and written in this commit, so a
                // refusal calls nothing and a commit that is lost counts nothing.
                if kind == HermesKind::AppIcon {
                    if !momo_messaging::is_one_to_one_in_tx(conn, workspace_id, channel_id).await?
                        || momo_agent::is_guest_in_channel_in_tx(
                            conn,
                            workspace_id,
                            channel_id,
                            requester_id,
                        )
                        .await?
                    {
                        return Ok(Called::Unavailable);
                    }
                    if let Err(refused) = crate::hosted_door::take_icon_call_in_tx(
                        conn,
                        workspace_id,
                        run_id,
                        requester_id,
                    )
                    .await?
                    {
                        return Ok(Called::Limit(match refused {
                            momo_agent::app_icon::IconRefused::Window => DelegateCode::RateLimited,
                            _ => DelegateCode::CapReached,
                        }));
                    }
                }
                let committed = store::commit_called_in_tx(
                    conn,
                    workspace_id,
                    run_id,
                    token,
                    requester_id,
                    target.member_id,
                    claim_secs,
                    team_ai_hermes::REQUESTER_WINDOW_SECS,
                    |counts| {
                        let usage = team_ai_hermes::DelegationUsage {
                            today: counts.today,
                            requester_recent: counts.requester_recent,
                            in_flight: counts.in_flight,
                            tasks_workspace: 0,
                            tasks_requester: 0,
                        };
                        team_ai_hermes::judge_limits(&bounds, &usage)
                            .err()
                            .map(|problem| match problem {
                                team_ai_hermes::LimitProblem::RequesterRate => {
                                    DelegateCode::RateLimited
                                }
                                team_ai_hermes::LimitProblem::Concurrent => DelegateCode::Busy,
                                _ => DelegateCode::CapReached,
                            })
                    },
                )
                .await?;
                if kind == HermesKind::AppIcon && !matches!(committed, store::CalledCommit::Go(_)) {
                    momo_agent::app_icon::give_call_back_in_tx(conn, workspace_id, run_id).await?;
                }
                // A retried attempt left the run reading `failed` (the worker's retry path marks a run
                // between attempts); a delegation that is going to call Hermes is `running` while it does —
                // the state a picture write (S4) and the run's own reads judge by.
                if matches!(committed, store::CalledCommit::Go(_)) {
                    momo_agent::run::resume_run_between_attempts_in_tx(conn, run_id).await?;
                    // ADR-0200 증보 8 L3 (#6067): a start is a take — the eye, in this tx.
                    momo_messaging::status_reaction::on_run_taken_in_tx(conn, workspace_id, run_id)
                        .await?;
                }
                Ok(match committed {
                    store::CalledCommit::Go(request) => Called::Go {
                        request,
                        target: target.member_id,
                        display_name: target.display_name,
                    },
                    store::CalledCommit::Refused(code) => Called::Limit(code),
                    store::CalledCommit::Lost => Called::Lost,
                })
            })
        })
        .await
    }

    /// **The one request to Hermes** (P3): a new conversation, `[system, user]`, no history, no `tools`, no
    /// `user` field, no session header — the shipped chat/completions body of an empty-tools request, plus
    /// the pin's `provider` when it chose one. Under its own deadline (kind-wise), once: no retry, whatever
    /// the failure (I5: a repeat is a second picture, a second search, a second charge on the subscription).
    ///
    /// The co-hosted Hermes asked directly for app icon candidates goes through here too, as its own target
    /// (ADR-0240 D2, `hosted_door`): the same body, the same mark, the same deadline.
    pub(crate) async fn delegation_call(
        &self,
        workspace_id: Uuid,
        target: Uuid,
        kind: HermesKind,
        request: &str,
    ) -> HermesReply {
        let started = Instant::now();
        let pin = self.resolve_agent_pin(workspace_id, target).await;
        let crate::PinOutcome::Applied(hermes, route, momo_settings::PinKind::OperatorEnv) = pin
        else {
            return HermesReply::Failed {
                code: DelegateCode::Unavailable,
                ms: millis(started),
                label: store::HERMES_LEDGER_MODEL.to_string(),
            };
        };
        let (provider, model) = match route {
            Some(route) => (Some(route.provider), route.model),
            None => (None, self.model_to_send(&hermes.endpoint, "")),
        };
        let label = model.clone();
        let mark = Uuid::new_v4().simple().to_string();
        let system = exec::system_message(
            kind,
            &crate::context::now_context_block(crate::now_ms(), self.config.utc_offset_minutes),
            &mark,
        );
        let chat = ChatRequest {
            provider,
            model,
            messages: vec![
                ChatMessage::system(system),
                ChatMessage::user(exec::user_message(request)),
            ],
            max_tokens: Some(exec::HERMES_MAX_TOKENS),
            room: None,
            background: false,
            tools: Vec::new(),
            momo_tools: Vec::new(),
        };
        let deadline = self.config.hermes_deadlines.of(kind);
        let attempt =
            tokio::time::timeout(deadline, self.provider.complete(&hermes.endpoint, &chat)).await;
        let ms = millis(started);
        match attempt {
            Err(_elapsed) => HermesReply::Failed {
                code: DelegateCode::Timeout,
                ms,
                label,
            },
            Ok(Err(error)) => {
                // names only: the error's own words may echo Hermes's body
                tracing::warn!(
                    run_target = %target,
                    code = reply_code(&error, kind).as_str(),
                    "team ai delegation: the request to Hermes failed"
                );
                HermesReply::Failed {
                    code: reply_code(&error, kind),
                    ms,
                    label,
                }
            }
            Ok(Ok(completion)) => HermesReply::Answer {
                text: completion.text,
                usage: completion.usage,
                ms,
                label,
            },
        }
    }

    /// **The merging call** (P4-7, A6): the second model call, and it has no tool of any kind — no read, no
    /// web search, no `task_continue`, no card, no proposal. Hermes's answer reaches it as the fenced data
    /// block and nothing else; a model that calls a tool anyway ends the delegation with the fixed
    /// `failed` sentence. At most two attempts: the first one failed on the provider's side, or came back without a
    /// word and not for good ([`HowItEnded`]).
    #[allow(clippy::too_many_arguments)]
    async fn delegation_merge(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        transport: &mut ResolvedTransport,
        model: &str,
        (requester, trigger_text): (Uuid, &str),
        shown: &str,
        trace: &mut TurnTrace,
        spend: &mut Option<Spend>,
    ) -> Merged {
        let mut model = model.to_string();
        trace.model_swap = transport.model_swap();
        let started = Instant::now();
        let mut tries = 0;
        let mut messages = vec![
            ChatMessage::system(exec::MERGE_SYSTEM_PROMPT.to_string()),
            ChatMessage::user(team_ai::user_turn(trigger_text)),
            ChatMessage {
                role: "assistant".to_string(),
                content: format!("({} 호출)", momo_agent::tools::ASK_HERMES),
            },
            ChatMessage::user(shown.to_string()),
        ];
        while tries < 2 {
            let prompt_chars: usize = messages
                .iter()
                .map(|message| message.content.chars().count())
                .sum();
            let request = ChatRequest {
                provider: None,
                model: model.clone(),
                messages: messages.clone(),
                max_tokens: Some(team_ai::MAX_OUTPUT_TOKENS),
                room: Some(team_ai::THOUGHT_TOKENS),
                background: false,
                tools: Vec::new(),
                momo_tools: Vec::new(),
            };
            let ceiling = output_ceiling(&transport.endpoint, &request, team_ai::MAX_OUTPUT_TOKENS);
            let ended = HowItEnded::default();
            let signs = Signs::of(transport);
            let asking = self
                .provider
                .complete_streaming(&transport.endpoint, &request, &ended);
            let attempt = tokio::time::timeout(
                self.config.team_ai_model_timeout,
                key_relay::watched(&signs, asking),
            )
            .await;
            trace.model_calls += 1;
            // #8099: what Hermes said, written up on the next key or by the next model. Hermes itself is not asked again.
            let standing = Standing {
                workspace_id: job.workspace_id,
                run_id: Some(run_id),
                requester: Some(requester),
                left: (self.config.team_ai_request_deadline).saturating_sub(started.elapsed()),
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
                    *spend = Spend::add(*spend, Spend::of(None, prompt_chars, ceiling));
                    self.note_request_spend(
                        job,
                        payload,
                        run_id,
                        *spend,
                        &next,
                        trace.web_searches,
                    );
                }
                trace.goes_on(transport, &next);
                model = next;
                continue;
            }
            tries += 1;
            match attempt {
                Ok(Ok(completion)) => {
                    *spend = Spend::add(*spend, Spend::of(completion.usage, prompt_chars, ceiling));
                    trace.web_searches += completion.web_search_requests.max(0);
                    self.note_request_spend(
                        job,
                        payload,
                        run_id,
                        *spend,
                        &model,
                        trace.web_searches,
                    );
                    if !completion.tool_calls.is_empty() {
                        // Offered nothing, so any call is off-script: no second chance.
                        return Merged::Failed;
                    }
                    let text = completion.text.trim().to_string();
                    if !text.is_empty() {
                        return Merged::Text(text);
                    }
                    if ended.for_good.load(Ordering::SeqCst) {
                        return Merged::Failed;
                    }
                    // A Claude may end its turn right behind a result, and goes on once it is told to:
                    // <https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons>
                    if transport.endpoint.wire == ProviderWire::AnthropicMessages {
                        messages.push(ChatMessage::user("(이어서 답해 주세요)"));
                    }
                }
                other => {
                    tracing::warn!(
                        run_id = %run_id,
                        timed_out = other.is_err(),
                        status = refused_status(&other),
                        "team ai delegation: the merging call produced no usable answer"
                    );
                    *spend = Spend::add(*spend, Spend::of(None, prompt_chars, ceiling));
                    self.note_request_spend(
                        job,
                        payload,
                        run_id,
                        *spend,
                        &model,
                        trace.web_searches,
                    );
                }
            }
        }
        Merged::Failed
    }

    /// Another worker holds a live claim on this very step. **Wait out the lease and not one attempt
    /// longer, nor shorter** (the review's Low): the job comes back when the claim has expired — all of what
    /// is left of it and a second — and the wait is not an attempt (ADR-0245 CQ3-4 · 6): it costs none, or a
    /// delegation that waited eight times would be taken for one that failed eight times while the first
    /// worker's claim was still alive and its answer on the way. The claim is bounded (`mark_called_in_tx`
    /// never stretches it past the outbox lease), so the wait is too.
    async fn team_ai_delegation_wait(
        &self,
        job: &ClaimedAgentJob,
        workspace_id: Uuid,
        run_id: Uuid,
    ) -> Settlement {
        let remaining = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(
                async move { store::claim_remaining_secs_in_tx(conn, workspace_id, run_id).await },
            )
        })
        .await
        .ok()
        .flatten();
        // No claim to wait for any more, or it could not be read: look again at once.
        let delay = remaining.map_or(1, |left| left.max(0).saturating_add(1));
        self.hand_back(
            job,
            delay,
            "team ai delegation step is held by another worker",
            false,
            None,
        )
        .await
    }

    /// A claim that is ours and a marker that is not `pending`: a worker went before us and may or may not
    /// have called Hermes. **No call, ever** — the delegation ends `failed` with the fixed sentence, once,
    /// and the Hermes ledger row is written by the settlement (T7, A12).
    async fn team_ai_delegation_reclaimed(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        mark: &DelegationMark,
        mut trace: TurnTrace,
    ) -> Settlement {
        let kind = kind_word(&mark.kind);
        if let Some(target) = mark.target {
            trace.hermes = Some(HermesTrace {
                offered: vec![kind],
                results: vec![DelegateCode::Failed.as_str()],
                settle: Some(HermesSettlement {
                    kind,
                    target,
                    code: DelegateCode::Failed.as_str(),
                    to: Some(DelegationState::Failed),
                    ms: 0,
                    model: store::HERMES_LEDGER_MODEL.to_string(),
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    estimated: true,
                    display_name: String::new(),
                    picture_bytes: None,
                }),
            });
        }
        self.team_ai_finish(
            job,
            payload,
            run_id,
            Some(exec::fixed_sentence(DelegateCode::Failed).to_string()),
            json!({}),
            None,
            Ending::Closed(closed_code(DelegateCode::Failed)),
            Some(trace),
        )
        .await
    }

    /// A gate that can change no longer holds (the target, the declarations, the pin, a switch): Hermes is
    /// not called and the person gets the fixed `unavailable` sentence (P4-5). The marker is `pending`, so
    /// there is no ledger row; the audit row says how it ended.
    async fn team_ai_delegation_unavailable(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        trace: TurnTrace,
        mark: &DelegationMark,
        kind: Option<HermesKind>,
    ) -> Settlement {
        let kind = kind
            .or_else(|| HermesKind::parse(&mark.kind))
            .unwrap_or(HermesKind::WebSearch);
        self.team_ai_delegation_ended_without_call(
            job,
            payload,
            run_id,
            trace,
            mark,
            kind,
            DelegateCode::Unavailable,
        )
        .await
    }

    /// The delegation ends with a fixed sentence and **without a call** — a limit, or a gate that closed
    /// (`pending` marker: nothing to settle, one audit row).
    #[allow(clippy::too_many_arguments)]
    async fn team_ai_delegation_ended_without_call(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        mut trace: TurnTrace,
        mark: &DelegationMark,
        kind: HermesKind,
        code: DelegateCode,
    ) -> Settlement {
        let target = mark.target;
        // An icon's limits are the person's own and the day's pictures: no administrator can raise them.
        let sentence = match (kind, code) {
            (HermesKind::AppIcon, DelegateCode::CapReached | DelegateCode::RateLimited) => {
                crate::hosted_door::ICON_LIMIT_SENTENCE
            }
            _ => exec::fixed_sentence(code),
        };
        trace.hermes = Some(HermesTrace {
            offered: vec![kind.as_str()],
            results: vec![code.as_str()],
            // The audit row needs a target; the marker has none until `called`. The row names the helper's
            // own member when no Hermes was ever resolved — it is an id, not a name.
            settle: Some(HermesSettlement {
                kind: kind.as_str(),
                target: target.unwrap_or(payload.agent_member_id),
                code: code.as_str(),
                to: None,
                ms: 0,
                model: store::HERMES_LEDGER_MODEL.to_string(),
                prompt_tokens: 0,
                completion_tokens: 0,
                estimated: true,
                display_name: String::new(),
                picture_bytes: None,
            }),
        });
        self.team_ai_finish(
            job,
            payload,
            run_id,
            Some(sentence.to_string()),
            json!({}),
            None,
            Ending::Closed(closed_code(code)),
            Some(trace),
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{DateTime, Duration as Span, Utc};

    /// A claimed job whose lease ends `left_secs` after `now`.
    fn job_with_lease_left(now: DateTime<Utc>, left_secs: i64) -> ClaimedAgentJob {
        ClaimedAgentJob {
            id: 1,
            workspace_id: Uuid::nil(),
            attempts: 1,
            method: "agent.turn".to_string(),
            payload: "{}".to_string(),
            partition_key: None,
            lease_id: Uuid::nil(),
            lease_expires_at: now + Span::seconds(left_secs),
            created_at: now,
            taken_over: false,
        }
    }

    fn config_with_lease(lease_seconds: i64) -> crate::WorkerConfig {
        let mut config = crate::WorkerConfig::for_target("postgres://unused");
        config.lease_seconds = lease_seconds;
        config
    }

    /// The worst time of the call and the merging on the default deadlines: the search 60 s, the picture
    /// 120 s, two merging attempts of 40 s, a 30 s slack — and, for the picture only, the upload's own 40 s
    /// (S4, #5372: `WRITE_DEADLINE`).
    const SEARCH_WORST: i64 = 170;
    const IMAGE_WORST: i64 = 230 + 40;

    /// #8097: the clocks stand inside each other, by the numbers the worker is shipped with. Whoever raises one of them
    /// reads here what it runs into.
    #[test]
    fn the_clocks_of_the_helper_stand_inside_each_other() {
        let call = team_ai::MODEL_TIMEOUT_SECS;
        let limit = team_ai::MAX_OUTPUT_TOKENS + team_ai::THOUGHT_TOKENS;
        assert!(
            u64::from(limit.unsigned_abs()) <= 75 * call,
            "what a call may write is written before the call is cut off"
        );
        let step = team_ai::TOOL_PATH_DEADLINE_SECS + 30;
        assert!(
            step <= store::STEP_CLAIM_SECS.unsigned_abs(),
            "a step and its commit are over before its claim is"
        );
        let picture = exec::IMAGE_DEADLINE_SECS
            + 2 * call
            + CLAIM_SLACK_SECS
            + crate::agent_picture::WRITE_DEADLINE.as_secs();
        let lease = momo_outbox::DEFAULT_WORKER_LEASE_SECONDS - LEASE_MARGIN_SECS;
        assert!(
            picture <= lease.unsigned_abs(),
            "a picture that takes all the time it has is up before its job is anybody else's"
        );
    }

    /// A job on the default 300 s lease keeps the whole worst time: nothing about the default changes.
    #[test]
    fn a_job_on_the_default_lease_keeps_the_whole_worst_time() {
        // the picture's extra is exactly the upload's deadline, not a number of its own
        assert_eq!(
            IMAGE_WORST - SEARCH_WORST - 60,
            crate::agent_picture::WRITE_DEADLINE.as_secs() as i64
        );
        let now = Utc::now();
        let config = config_with_lease(300);
        let job = job_with_lease_left(now, 300);
        assert_eq!(
            claim_secs_for(&config, HermesKind::WebSearch, &job, now),
            SEARCH_WORST
        );
        assert_eq!(
            claim_secs_for(&config, HermesKind::Image, &job, now),
            IMAGE_WORST
        );
    }

    /// The review's L2: the cap is the job's real lease, not 300 s as a constant. A job claimed just now
    /// under a short `WORKER_LEASE_SECONDS` must get a claim that ends a margin before its lease does —
    /// the old constant gave the search 130 s under a 100 s lease.
    #[test]
    fn the_claim_never_outlives_a_short_lease_less_the_margin() {
        let now = Utc::now();
        for lease in [20, 40, 60, 100, 145, 200] {
            let config = config_with_lease(lease);
            let job = job_with_lease_left(now, config.lease_seconds);
            for (kind, worst) in [
                (HermesKind::WebSearch, SEARCH_WORST),
                (HermesKind::Image, IMAGE_WORST),
            ] {
                let claim = claim_secs_for(&config, kind, &job, now);
                assert!(
                    claim <= lease - LEASE_MARGIN_SECS,
                    "{kind:?} under a {lease} s lease: a claim of {claim} s outlives it less the margin"
                );
                assert_eq!(claim, worst.min(lease - LEASE_MARGIN_SECS));
            }
        }
    }

    /// The other half of L2: a step that reached its commit late (the lease is already partly spent) gets
    /// the rest of the lease, not the lease it started with.
    #[test]
    fn a_step_that_reaches_its_commit_late_gets_what_is_left_of_the_lease() {
        let now = Utc::now();
        let config = config_with_lease(300);
        let job = job_with_lease_left(now, 300 - 200);
        assert_eq!(
            claim_secs_for(&config, HermesKind::WebSearch, &job, now),
            300 - 200 - LEASE_MARGIN_SECS
        );
    }

    /// A lease that is nearly gone, or gone, leaves a one-second claim — and does not panic: `clamp(1, cap)`
    /// panics when `cap < 1`, which is exactly a lease with under a margin left.
    #[test]
    fn a_lease_that_is_nearly_gone_or_gone_leaves_a_one_second_claim() {
        let now = Utc::now();
        let config = config_with_lease(300);
        for left in [16, 15, 10, 1, 0, -5, -3_600] {
            let job = job_with_lease_left(now, left);
            assert_eq!(
                claim_secs_for(&config, HermesKind::WebSearch, &job, now),
                1,
                "{left} s of lease left"
            );
        }
    }
}
