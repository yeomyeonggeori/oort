//! The team AI's turn (ADR-0201): a short, bounded model call whose only tool
//! raises an ADR-0186 approval card.
//!
//! Everything that *decides* lives in `momo_workspace_actions::team_ai` (allow-list, context
//! builder, proposal transaction, fallback copy). This module is the plumbing the
//! worker owns: read the switch, enforce the daily ceiling, call the model under
//! the cut of a call ([`team_ai::MODEL_TIMEOUT_SECS`]), and settle the job.
//!
//! What this turn deliberately does **not** do, compared with an ordinary agent
//! turn: no channel history in the prompt (in a conversation of at most two people
//! it knows the lines before the request, [`conversation`]), no memory block, no
//! streaming, no completion-report protocol, no A2A routing of what it says. Its text is
//! posted by [`AgentWorker::team_ai_finish`], which writes one message and the
//! ledger row and routes nothing.
//!
//! ## ADR-0201 증보 v2 (#3894): a bounded read loop
//!
//! The helper may now read before it answers (H4) and, on a wire that has one,
//! let the provider search the web (H5). The loop is bounded on every axis
//! (H9-I11, H10): at most [`team_ai::MAX_MODEL_CALLS`] model calls, at most
//! [`team_ai::MAX_TOOL_CALLS`] read calls, each call under that cut and
//! the whole request under [`crate::WorkerConfig::team_ai_request_deadline`]. A 429 that names its wait
//! (`Retry-After`) is waited out once a request, inside that same deadline (ADR-0245 CQ16-2, #8097).
//!
//! * Each read runs in its own transaction **as the requester**:
//!   `SET LOCAL ROLE momo_helper_read` first (NOBYPASSRLS, SELECT only), then the
//!   same domain function the REST read uses, with the requester id the server
//!   decided. Nothing is written in that transaction.
//! * A result goes back to the model as a fenced data block in a user turn — the
//!   one shape all three wires carry without adapter changes. The fence says it
//!   is data; [`team_ai_tools::data_text`] makes it impossible to close.
//! * Once any workspace read has happened in a request, no later call in that
//!   request is offered web search (H5: workspace text never rides a search
//!   query out).
//! * Tool names, counts and token sums are recorded (audit `team_ai.turn`,
//!   `via_ai` on a card); prompts, results and answers are not (H9-I10).
//!
//! ## ADR-0201 증보 v3 B5 (#4967): the task mode
//!
//! A request that cannot finish inside this short turn may end it with `task_continue {plan,
//! note}` (offered only while the `long_research` bundle is on). That starts a **task**: the
//! `team_ai_task` row and the first resume job are written in one transaction
//! ([`AgentWorker::team_ai_task_begin`]), and every later step is a job of the same run
//! ([`AgentWorker::run_team_ai_task_step`], in the child module). Whether a job is a first turn, a
//! step to run or a duplicate to drop is the **row's** verdict (`decide_step`), read at the top of
//! [`AgentWorker::run_team_ai_turn`].

mod conversation;
mod delegate;
pub(crate) use delegate::HermesReply;
mod listen;
pub use listen::gate_request;
mod listen_turn;
mod quiet;
mod reply;
mod task;

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use momo_agent::{finish_run_in_tx, lock_gateway_run_in_tx, RunStatus, RunUsageReport};
use momo_db::audit::{self, AuditEntry};
use momo_db::{with_tenant_tx, DbError, PgConnection};
use momo_messaging::{send_thread_notice_in_tx, MessageType, NewMessage};
use momo_outbox::{close_claimed_job_in_tx, ClaimedAgentJob, JobEnd};
use momo_workspace_actions::cometto_persona::{self, Persona};
use momo_workspace_actions::messenger_map_tools as map_tools;
use momo_workspace_actions::team_ai::{
    self, FallbackReason, ProposalContext, ProposalOk, ProposalRefusal, TeamAiWorkspace, ViaAi,
    WebSearch,
};
use momo_workspace_actions::team_ai_attachments as team_ai_files;
use momo_workspace_actions::team_ai_conversation::{ConversationPrompt, Place};
use momo_workspace_actions::team_ai_hermes::{
    self, DelegateCode, DelegationBounds, DelegationUsage, DoorFacts, HermesKind, HermesPrompt,
    PinnedAgent, RequesterFacts, TargetResolution,
};
use momo_workspace_actions::team_ai_hermes_request::{self, CallVerdict, IdentityContext};
use momo_workspace_actions::team_ai_limits::{self, LimitHit, Usage};
use momo_workspace_actions::team_ai_quiet;
use momo_workspace_actions::team_ai_request::{self, RequestText};
use momo_workspace_actions::team_ai_tools::{self, ToolOutcome};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::job_tx::{with_result_tx, JobTxError};
use crate::key_relay::{self, Signs, Standing};
use crate::payload::AgentJobPayload;
use crate::provider::{
    ChatCompletion, ChatMessage, ChatRequest, ChatUsage, ModelImage, ProviderError,
    ProviderToolCall, ProviderWire,
};
use crate::spend::Spent;
use crate::thinking::output_ceiling;
use crate::{
    emit_awaiting_approval_agent_status, emit_terminal_agent_status, AgentWorker,
    ResolvedTransport, Settlement,
};

/// A plain answer is posted once. Keep only the output-limit signal from this call.
#[derive(Default)]
struct OutputLimit(AtomicBool);

impl crate::provider::DeltaSink for OutputLimit {
    fn text_delta(&self, _: &str) {}

    fn stopped(&self, reason: &str) {
        self.0.store(
            matches!(reason, "length" | "max_tokens" | "max_output_tokens"),
            Ordering::Relaxed,
        );
    }
}

fn plain_answer(text: &str, limited: bool) -> String {
    // The same words as timeline.streamStop.cutOff. A single post has no open stream to close.
    const MARK: &str = "\n\n[응답이 끊김]";
    let text = text.trim();
    let max = team_ai::ANSWER_CHARS_MAX;
    if limited || text.chars().nth(max).is_some() {
        let mut body: String = text.chars().take(max - MARK.chars().count()).collect();
        body.push_str(MARK);
        body
    } else {
        text.to_owned()
    }
}

/// What the first read of a team-AI turn found.
struct Gathered {
    opener: bool,
    state: TeamAiWorkspace,
    requester: Option<momo_agent::card_suggest::SuggestionRequester>,
    trigger_text: String,
    /// ADR-0201 증보 2026-12-28 CV (#8097): the DM the turn was asked in, whose lines it may know. `None` for a channel
    /// and for a step of a long work: nothing is looked at there.
    place: Option<Place>,
    /// ADR-0217 증보 2026-12-29 (#8097): nobody called the helper with this message, so the turn may end without a word.
    may_stay_quiet: bool,
    /// A human asked Cometto and the answer would otherwise go to the main flow.
    offer_reply: bool,
    used_today: i64,
    /// This month's list-price spend in micro-dollars — read only when the workspace set a monthly
    /// dollar limit (B9), otherwise `0` and never queried.
    month_micro_usd: i64,
    roster: team_ai::Roster,
    candidates: Vec<(Uuid, String, String)>,
    recent_requests: i64,
    searches_today: i64,
    /// B5-2 (#4967): the run's task row — **its existence is task mode** — and the run's status as
    /// this job reads it (the cooperative cancel check).
    task: Option<momo_agent::team_ai_task::TaskRow>,
    run_status: Option<RunStatus>,
    /// ADR-0201 증보 v4 (#5369): what the delegation door reads from the database — present only when
    /// the operator opened the delegation on this process, the `hermes` bundle is on and a human asked
    /// ([`HermesGather::wanted`]). `None` is a closed door that was not even looked at.
    hermes: Option<HermesGather>,
    /// ADR-0240 D2 (#8158): the trigger is a person's marked request for app icon candidates. No model is asked anything.
    icon_request: bool,
    /// ADR-0201 증보 2026-12-10 KM12 (#6794): is this team AI the workspace's default identity
    /// (KM-V1)? Judged from the `workspace.settings` row this transaction already read for [`Self::state`].
    default_identity: bool,
    /// The fixed persona this team AI carries — the default identity's, or [`Persona::Off`] (nothing
    /// added) for every other team AI. Settled once per job, right after this read (the team memory
    /// switch is read in its own memory tx only when it can matter, B7-4), and given to every prompt
    /// this job builds (first call, after-read rebuild, task step).
    persona: Persona,
}

/// What the delegation door reads from the database (ADR-0201 증보 v4 P2, #5369), in the request's first
/// read transaction. Read-only; every query is a tenant read under RLS.
struct HermesGather {
    /// The workspace's agents pinned to the operator's own link (G3's input).
    pinned: Vec<PinnedAgent>,
    /// The requester is a guest of the workspace or of the channel (G2).
    guest: bool,
    /// The conversation is of two: the only place an app icon is drawn in (ADR-0240 D2).
    one_to_one: bool,
    /// The workspace's own name, for the identity filter's list of names that only the context holds.
    workspace_name: String,
    /// What the requester **wrote** — the raw words of every message this turn answers
    /// ([`RequestText::words`]), without the lines the server appends to the trigger turn (ids, types,
    /// sizes). The only text a name may legitimately come from (P1).
    trigger_body: String,
    /// Tasks running in this workspace / for this requester (G6's task bounds; a delegation is a task).
    tasks_workspace: i64,
    tasks_requester: i64,
    /// ADR-0201 증보 v4 P7 (#5370): the day's, the requester's last ten minutes' and the running
    /// delegations, from the marker on the task rows. An advertisement-time estimate (no lock); the `called`
    /// commit counts again under the workspace lock.
    delegations: momo_agent::team_ai_task::DelegationCounts,
}

impl HermesGather {
    /// Read the door's inputs. Called only when the operator opened the delegation on this process, the
    /// bundle is on and a human asked: otherwise the door is shut whatever the database says, and nothing
    /// is read (an instance that never opted in pays nothing).
    async fn read(
        conn: &mut momo_db::PgConnection,
        workspace_id: Uuid,
        helper: Uuid,
        requester: &momo_agent::card_suggest::SuggestionRequester,
        trigger_body: String,
    ) -> Result<HermesGather, DbError> {
        let pinned = team_ai_hermes::pinned_agents_in_tx(conn, workspace_id, helper).await?;
        let guest = momo_agent::is_guest_in_channel_in_tx(
            conn,
            workspace_id,
            requester.channel_id,
            requester.member_id,
        )
        .await?;
        let one_to_one =
            momo_messaging::is_one_to_one_in_tx(conn, workspace_id, requester.channel_id).await?;
        let workspace_name: String =
            momo_db::sqlx::query_scalar("SELECT name FROM workspace WHERE id = $1")
                .bind(workspace_id)
                .fetch_optional(&mut *conn)
                .await?
                .unwrap_or_default();
        let (tasks_workspace, tasks_requester) = momo_agent::team_ai_task::running_counts_in_tx(
            conn,
            workspace_id,
            requester.member_id,
            None,
        )
        .await?;
        let delegations = momo_agent::team_ai_task::delegation_counts_in_tx(
            conn,
            workspace_id,
            requester.member_id,
            team_ai_hermes::REQUESTER_WINDOW_SECS,
        )
        .await?;
        Ok(HermesGather {
            pinned,
            guest,
            one_to_one,
            workspace_name,
            trigger_body,
            tasks_workspace,
            tasks_requester,
            delegations,
        })
    }
}

/// What the delegation door did in one request, as names and numbers only (H9-I10, P11): the kinds it
/// offered, and the closed word of what happened to a call of the tool. **Never the request sentence, a
/// result, or the target's name.**
#[derive(Debug, Clone, Default)]
struct HermesTrace {
    /// The kinds this request was offered at any call.
    offered: Vec<&'static str>,
    /// How the request's calls of `ask_hermes` went, in order: `not_offered`, `invalid_arguments`, and the
    /// one that ends the turn — `accepted` (the call became the delegation step) or, in the step itself,
    /// the delegation's own closed word. Closed words from [`DelegateCode`] and the two audit words.
    results: Vec<&'static str>,
    /// How the delegation ended, for the transaction that finishes the run: one `team_ai.delegate` audit
    /// row, the marker's move and the Hermes ledger row (ADR-0201 증보 v4 P4-8, P11).
    settle: Option<delegate::HermesSettlement>,
}

/// What one request did, for the audit row and `via_ai` (H9-I10). Names and
/// numbers only — never a prompt, a result or an answer.
#[derive(Debug, Clone, Default)]
struct TurnTrace {
    model: String,
    wire: &'static str,
    tools: Vec<String>,
    tool_codes: Vec<&'static str>,
    /// #5873: the channels this request read (ids) and how many reads were refused, by kind.
    reads: team_ai_tools::ReadAudit,
    model_calls: i32,
    web_searches: i32,
    latency_ms: i64,
    /// The registry id of a card the helper refused to raise (a bundle that is off, a card after
    /// a read). It comes from the registry's own `&'static str`, never from the model's text.
    refused_action: Option<&'static str>,
    /// B5 (#4967): the step of a task this request is (`None` for an ordinary request and for the
    /// first turn that starts a task). A task's replies are answers the whole task read for, so
    /// they never get link previews, whatever this one step called.
    task_step: Option<i32>,
    /// The `card_suggest` command id of the card this turn ended with (`work.request.open` or
    /// `appearance.*`): the registry's `&'static str`, so a count of suggestions needs no text.
    /// **Never the prompt** the card carries, and never the card's label or body (H9-I10).
    suggested_command: Option<&'static str>,
    /// ADR-0201 증보 v4 (#5369): what the delegation door offered and how a call of `ask_hermes` went.
    /// `None` (the default, and every request of an instance that did not open the delegation) adds
    /// nothing to the audit row.
    hermes: Option<HermesTrace>,
    /// ADR-0201 증보 2026-12-28 CV4 (#8097): how much of the conversation went out, in numbers.
    carried: conversation::Carried,
    /// #7788: verified human requester and per-channel read-floor snapshots captured at helper
    /// read-tool time for pre-publish revocation recheck (not written to audit JSON).
    requester_member_id: Option<Uuid>,
    read_floors: Vec<(Uuid, crate::read_floor::ReadFloorSnapshot)>,
    /// #8099: another model than the one that was picked is answering, for the props of the answer.
    model_swap: Option<Value>,
}

impl TurnTrace {
    fn goes_on(&mut self, transport: &ResolvedTransport, model: &str) {
        self.model = model.to_string();
        self.wire = transport.endpoint.wire.as_str();
        self.model_swap = transport.model_swap();
    }

    fn record_read_tool_result(
        &mut self,
        outcome: &ToolOutcome,
        channels: &[Uuid],
        floors: Vec<(Uuid, crate::read_floor::ReadFloorSnapshot)>,
        roster: Option<team_ai_tools::RosterRead>,
    ) {
        self.reads.record(outcome, channels);
        self.reads.record_roster(roster);
        for (ch, snap) in floors {
            if !self.read_floors.iter().any(|(seen, _)| *seen == ch) {
                self.read_floors.push((ch, snap));
            }
        }
    }

    fn audit_detail(&self, spend: Option<Spend>, outcome: &str) -> Value {
        let mut detail = json!({
            "schema": "momo.team_ai_turn.v1",
            "outcome": outcome,
            "model": self.model,
            "wire": self.wire,
            "tools": self.tools,
            "tool_results": self.tool_codes,
            "reads": self.reads.to_json(),
            "model_calls": self.model_calls,
            "web_searches": self.web_searches,
            "latency_ms": self.latency_ms,
            "prompt_tokens": spend.map(|s| s.usage.prompt_tokens),
            "completion_tokens": spend.map(|s| s.usage.completion_tokens),
        });
        if let Some(action) = self.refused_action {
            detail["refused_action"] = json!(action);
        }
        if let Some(step) = self.task_step {
            detail["task_step"] = json!(step);
        }
        if let Some(command) = self.suggested_command {
            detail["suggested_command"] = json!(command);
        }
        if let Some(hermes) = &self.hermes {
            // names and closed words only — never the request sentence, a result or a target's name
            detail["hermes"] = json!({"offered": hermes.offered, "results": hermes.results});
        }
        if let Some(carried) = self.carried.to_json() {
            detail["context"] = carried;
        }
        detail
    }
}

/// The model's own call, in words. The prompt says what is lost after a read, so a look at the guide is not called one.
fn tools_called(read: bool, names: &[String]) -> String {
    let what = if read {
        "읽기"
    } else if names.iter().any(|name| name == reply::NAME) {
        "답글"
    } else {
        "안내"
    };
    format!("({what} 도구 호출: {})", names.join(", "))
}

/// H5: can this wire search on the provider's side? Decided by the wire, never
/// by a provider's name. `Responses` stays "no" until its tool type is verified
/// against the live API (runtime-unverified follow-up).
fn wire_searches(wire: ProviderWire) -> bool {
    matches!(wire, ProviderWire::AnthropicMessages)
}

/// [`team_ai_hermes_request::judge_call`] under the name this module's loop reads it by.
use team_ai_hermes_request::judge_call as team_ai_request_judge;

/// How a run ends when what it read may no longer be said in the reply room (#7788).
const READ_SCOPE_REVOKED: &str = "read_scope_revoked";
/// How a run ends when the message that called it is deleted while it works: the word the delete route gives such a run.
const REQUEST_DELETED: &str = "message_deleted";

/// #8022: may words that rest on the workspace's member names still go to the reply room? `true` for a
/// turn that never read them; without a requester to judge by, no.
async fn roster_read_still_allowed_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    helper: Uuid,
    requester: Option<Uuid>,
    reply_channel: Uuid,
    read: Option<team_ai_tools::RosterRead>,
) -> Result<bool, DbError> {
    let Some(read) = read else {
        return Ok(true);
    };
    let Some(requester) = requester else {
        return Ok(false);
    };
    team_ai_tools::verify_roster_read_still_allowed_in_tx(
        conn,
        workspace_id,
        helper,
        requester,
        reply_channel,
        read,
    )
    .await
}

/// `team_ai.turn`'s `outcome` for a card the helper refused to raise (B13-I5, B4-3): a reason
/// code and nothing else, so refusals can be counted.
const OUTCOME_REFUSED_ROLE_OFF: &str = "refused_role_off";
const OUTCOME_REFUSED_AFTER_READ: &str = "refused_after_read";
/// B4-4 구현 확정 (#4965): an admin invite link, which a person makes on the screen.
const OUTCOME_REFUSED_INVITE_ROLE: &str = "refused_invite_role";
/// `team_ai.turn`'s `outcome` for a turn that ended with a `card_suggest` card (B8 C1, #4972).
const OUTCOME_SUGGESTED_CARD: &str = "suggested_card";
/// `team_ai.turn`'s `outcome` for a turn that ended with an approval card (#5873).
const OUTCOME_PROPOSED: &str = "proposed";

/// Pending `card_suggest` payload carried into [`AgentWorker::team_ai_finish`] so props assembly
/// and every transaction-scoped precondition (e.g. wallpaper provenance) run through
/// `momo_workspace_actions::card_suggest::command_suggest_props_in_tx` inside the finishing
/// tenant transaction (#6543).
#[derive(Clone)]
struct SuggestedCard {
    suggestion: momo_agent::card_suggest::ValidatedSuggestion,
    requester_member_id: Uuid,
    fallback_props: Value,
}

/// How a settled team-AI turn ends the run.
enum Ending {
    /// A reply was posted and the run succeeded.
    Answered,
    /// A reply was posted and the run succeeded, and the reply is a refusal of the card the model
    /// proposed: the audit row's `outcome` is this reason code.
    Refused(&'static str),
    /// A reply was posted with a `card_suggest` card and the run succeeded. **The finishing
    /// transaction judges the card once more** against the role switches as they are by then
    /// (B13-I5, the wall a suggestion has in place of the proposal transaction's) and builds its
    /// props through `command_suggest_props_in_tx`: a bundle switched off while the model thought
    /// turns the card into the refusal sentence, and a tx-gate refusal turns it into the hand-off
    /// line.
    Suggested(Box<SuggestedCard>),
    /// The run ends as a hand-off / refusal (`failed` with a code), nothing else to do.
    Closed(&'static str),
}

impl AgentWorker {
    /// `None` means "this agent is not the workspace's team AI — run the ordinary
    /// turn". `Some(settlement)` means the team-AI path handled (and settled) it.
    pub(crate) async fn run_team_ai_turn(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        transport: &mut ResolvedTransport,
    ) -> Option<Settlement> {
        let workspace_id = job.workspace_id;
        let agent = payload.agent_member_id;
        let channel_id = payload.channel_id;
        let trigger_message_id = payload.trigger_message_id;
        let folded_message_ids = payload.folded_message_ids.clone();
        let unasked = payload.is_listen();
        let recipient = payload.author_member_id.filter(|_| payload.is_welcome());

        // ADR-0201 증보 v4 (#5369): has the operator opened the delegation on this process? Without it the
        // door is shut whatever the database says, so nothing of it is read.
        let hermes_delegation_opened = self.config.hermes_delegation_opened();
        let app_icons = self.config.app_icons;
        let gathered = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            let folded_message_ids = folded_message_ids.clone();
            Box::pin(async move {
                // One read of the settings row: the team AI state and the default-identity keys (#6794).
                let (state, settings) =
                    team_ai::read_state_and_settings_in_tx(conn, workspace_id).await?;
                if !state.is_team_ai(agent) {
                    return Ok(None);
                }
                let default_identity = settings
                    .as_ref()
                    .is_some_and(|settings| cometto_persona::is_default_identity(settings, agent));
                // The team memory switch is not read yet: `false` until the memory tx below says so.
                let persona = Persona::for_turn(default_identity, &state.roles, false);
                let requester = momo_agent::card_suggest::suggestion_requester_in_tx(
                    conn,
                    workspace_id,
                    run_id,
                )
                .await?;
                // #4970: the trigger turn lists the message's readable files — ids, types, sizes —
                // only while the `files` bundle is on (no sentence, no id for a bundle that is off).
                // A task step (#4967: no trigger in its payload) reads no attachments, so it lists none.
                let files_on = state.roles.is_on(momo_agent::team_ai_roles::FILES)
                    && trigger_message_id.is_some();
                // A step job carries no trigger (B5-1: the requester and the request text come
                // from the **run row**, the one place they are derived), so read it from there.
                let trigger_message_id = match trigger_message_id {
                    Some(id) => Some(id),
                    None => {
                        momo_agent::run_trigger_message_in_tx(conn, workspace_id, run_id).await?
                    }
                };
                // The request's own text, from the database (not from the job payload, which carries
                // a window of other people's messages): the trigger and what was folded into it.
                let request = match trigger_message_id.filter(|_| !unasked) {
                    Some(id) => {
                        team_ai_request::request_text_in_tx(
                            conn,
                            workspace_id,
                            id,
                            &folded_message_ids,
                            files_on,
                        )
                        .await?
                    }
                    None => RequestText::default(),
                };
                let task = momo_agent::team_ai_task::load_in_tx(conn, workspace_id, run_id).await?;
                let place = match (&requester, trigger_message_id) {
                    (Some(requester), Some(message)) if task.is_none() => {
                        let place = Place {
                            workspace_id,
                            room: channel_id,
                            helper: agent,
                            requester: requester.member_id,
                            message,
                            folded: folded_message_ids,
                            unasked,
                        };
                        place.if_a_dm_in_tx(conn).await?
                    }
                    _ => None,
                };
                let offer_reply = default_identity
                    && !unasked
                    && requester.is_some()
                    && trigger_message_id.is_some()
                    && task.is_none()
                    && momo_agent::run_answer_root_in_tx(conn, workspace_id, run_id)
                        .await?
                        .is_none();
                let may_stay_quiet = place.is_some()
                    && team_ai_quiet::may_stay_quiet_in_tx(conn, workspace_id, run_id).await?;
                let run_status =
                    momo_agent::team_ai_task::run_status_in_tx(conn, workspace_id, run_id).await?;
                let used_today =
                    team_ai::tokens_used_today_in_tx(conn, workspace_id, agent).await?;
                let month_micro_usd = team_ai_limits::month_spend_if_limited_in_tx(
                    conn,
                    workspace_id,
                    agent,
                    &state.limits,
                )
                .await?
                .cost_micro_usd;
                let (roster, candidates) = match &requester {
                    Some(requester) => (
                        team_ai::load_roster_in_tx(
                            conn,
                            workspace_id,
                            requester.member_id,
                            channel_id,
                        )
                        .await?,
                        team_ai::delegation_candidates_in_tx(
                            conn,
                            workspace_id,
                            agent,
                            channel_id,
                            requester.member_id,
                        )
                        .await?,
                    ),
                    None => (team_ai::Roster::default(), Vec::new()),
                };
                let searches_today =
                    team_ai::searches_used_today_in_tx(conn, workspace_id, agent).await?;
                let recent_requests = match &requester {
                    Some(requester) => {
                        team_ai::recent_requests_by_in_tx(
                            conn,
                            workspace_id,
                            agent,
                            requester.member_id,
                        )
                        .await?
                    }
                    None => 0,
                };
                let hermes = match &requester {
                    Some(requester)
                        if hermes_delegation_opened
                            && state.roles.is_on(momo_agent::team_ai_roles::HERMES) =>
                    {
                        Some(
                            HermesGather::read(
                                conn,
                                workspace_id,
                                agent,
                                requester,
                                request.words.clone(),
                            )
                            .await?,
                        )
                    }
                    _ => None,
                };
                let icon_request = app_icons
                    && momo_messaging::trigger_make_request_in_tx(
                        conn,
                        workspace_id,
                        run_id,
                        agent,
                        momo_messaging::MakeRequest::AppIcon,
                    )
                    .await?;
                let opener = match recipient {
                    Some(person) if default_identity => {
                        crate::cometto::opener_in_tx(
                            conn,
                            workspace_id,
                            run_id,
                            agent,
                            channel_id,
                            person,
                        )
                        .await?
                    }
                    _ => false,
                };
                Ok(Some(Gathered {
                    opener,
                    icon_request,
                    searches_today,
                    recent_requests,
                    state,
                    requester,
                    trigger_text: request.turn,
                    place,
                    may_stay_quiet,
                    offer_reply,
                    used_today,
                    month_micro_usd,
                    roster,
                    candidates,
                    task,
                    run_status,
                    hermes,
                    default_identity,
                    persona,
                }))
            })
        })
        .await;
        let mut gathered = match gathered {
            Ok(None) if unasked => {
                return self
                    .end_unasked(job, payload, momo_agent::dm_listen::WhyNot::AgentAway)
                    .await
            }
            Ok(None) => return None,
            Ok(Some(gathered)) => gathered,
            Err(error) => {
                return Some(
                    self.settle_retryable(
                        job,
                        &format!("team ai read failed: {error}"),
                        &transport.endpoint,
                    )
                    .await,
                )
            }
        };

        // #6794 (B7-4): the correction line rides only while team memory is switched on for this
        // channel. `mem_settings` is not `momo_worker`'s to read, so the switch is read in a memory tx
        // (`SET LOCAL ROLE momo_memory`) — and only for the default identity with the `memory` bundle
        // on, so every other turn reads nothing more. Unreadable = off: no line, the turn goes on.
        if !gathered.opener
            && Persona::reads_team_memory_switch(gathered.default_identity, &gathered.state.roles)
        {
            let team_memory_on = match momo_agent::memory::with_memory_tx(
                &self.pool,
                workspace_id,
                move |conn| {
                    Box::pin(
                        async move { momo_agent::memory::channel_switch(conn, channel_id).await },
                    )
                },
            )
            .await
            {
                Ok(on) => on,
                Err(error) => {
                    tracing::warn!(
                        run_id = %run_id,
                        error = %error,
                        "team ai persona: team memory switch unreadable; correction line left out"
                    );
                    false
                }
            };
            gathered.persona = Persona::for_turn(
                gathered.default_identity,
                &gathered.state.roles,
                team_memory_on,
            );
        }

        // ADR-0217 증보 3 (#8097): nobody called for this turn. It has a loop of its own, and none of what follows.
        if let Some(heard) = listen_turn::heard_by(job, payload) {
            let turn = self.team_ai_listen_turn(job, payload, run_id, transport, (heard, gathered));
            return Some(Box::pin(turn).await);
        }

        // ADR-0201 증보 v3 B5-2 (#4967): is this job a first turn, a task step to run, or a job to
        // drop? The row of the run decides — not the payload — so a re-claimed first-turn job
        // (its task already started), a duplicated step job and a late job of an ended task read
        // the same row and none of them runs a step twice.
        match momo_agent::team_ai_task::decide_step(gathered.task.as_ref(), payload.task_step()) {
            momo_agent::team_ai_task::StepDecision::FirstTurn => {}
            momo_agent::team_ai_task::StepDecision::Skip(reason) => {
                tracing::info!(
                    run_id = %run_id,
                    step = payload.task_step(),
                    reason = reason.as_str(),
                    "team ai task job dropped: the run's row says there is nothing to run"
                );
                self.settle_done(job, Some(reason.as_str())).await;
                return Some(Settlement::Skipped);
            }
            momo_agent::team_ai_task::StepDecision::RunStep(step) => {
                return Some(
                    self.run_team_ai_task_step(job, payload, run_id, transport, gathered, step)
                        .await,
                );
            }
        }

        // The switch is off (or the job outlived it): the member is paused, so a
        // new mention never reaches here; a straggler is closed without a word.
        if !gathered.state.enabled {
            return Some(
                self.team_ai_close(job, payload, run_id, "team_ai_disabled")
                    .await,
            );
        }
        let caps = self.config.team_ai_caps();
        let usage = Usage {
            tokens_today: gathered.used_today,
            month_micro_usd: gathered.month_micro_usd,
        };
        let limit = team_ai_limits::judge(&gathered.state.limits, &caps, &usage);
        // KM6-10: this is the worker's ordinary opener, not an instruction.
        // No human principal, delegation candidates, or team-AI tool loop.
        if gathered.opener {
            let hit = limit?;
            return Some(
                self.team_ai_finish(
                    job,
                    payload,
                    run_id,
                    Some(hit.sentence().to_string()),
                    json!({"limit":{"source":hit.source(),"window":hit.window()}}),
                    None,
                    Ending::Closed(FallbackReason::OverBudget.as_str()),
                    None,
                )
                .await,
            );
        }
        // D6-5: only a human's own message is an instruction. An agent-authored
        // trigger (or a human who left the channel) ends the run silently — this is
        // also the loop guard between agents.
        let Some(requester) = gathered.requester.clone() else {
            return Some(
                self.team_ai_close(job, payload, run_id, "team_ai_no_human_requester")
                    .await,
            );
        };
        // ADR-0201 증보 v3 B9 (#4944): BYOK — the team decides. With no limit set and no operator
        // ceiling nothing here ever stops a turn; the limits are judged BEFORE the model is asked,
        // so a limit that is hit means zero model calls.
        if let Some(hit) = limit {
            return Some(
                self.team_ai_limit_reached(
                    job,
                    payload,
                    run_id,
                    &requester,
                    &gathered.candidates,
                    hit,
                    None,
                    None,
                )
                .await,
            );
        }

        // D6-5: asking faster than a person plausibly does is refused before any
        // model call (the count includes this run, hence `>`).
        if gathered.recent_requests > team_ai::MAX_REQUESTS_PER_10_MIN {
            return Some(
                self.team_ai_fallback(
                    job,
                    payload,
                    run_id,
                    &requester,
                    &gathered.candidates,
                    FallbackReason::RateLimited,
                    None,
                )
                .await,
            );
        }

        // ADR-0240 D2 (#8158): a person asked for app icon candidates with the form. It is handed on as they wrote it and
        // no model of the team's is called, here or in the step that follows.
        if gathered.icon_request {
            return Some(
                self.team_ai_icon_request(job, payload, run_id, &requester, &gathered, &caps)
                    .await,
            );
        }

        // D4 pre-flight for an OAuth link (internal dogfood only): refresh first.
        let renews = transport.needs_refresh(crate::now_ms());
        if renews {
            if let Err(error) = self.refresh_and_reseal(transport).await {
                use crate::oauth::RefreshError;
                let reason = match error {
                    RefreshError::Rejected(_) | RefreshError::HttpStatus(401 | 403) => {
                        FallbackReason::ProviderAuthFailed
                    }
                    RefreshError::HttpStatus(429) => FallbackReason::ProviderRateLimited,
                    _ => FallbackReason::ProviderFailed,
                };
                return Some(
                    self.team_ai_fallback(
                        job,
                        payload,
                        run_id,
                        &requester,
                        &gathered.candidates,
                        reason,
                        None,
                    )
                    .await,
                );
            }
        }
        // #8092: and then read. Nothing is written up to here, and the request may have been edited or deleted while the
        // login's company was waited for.
        if renews && !transport.needs_refresh(crate::now_ms()) {
            return Box::pin(self.run_team_ai_turn(job, payload, run_id, transport)).await;
        }

        let mut model = payload.model_or(&self.config.default_model).to_string();
        let wire = transport.endpoint.wire;
        // ADR-0201 증보 v4 P2 (#5369): one reading of "may this request search", shared with the task
        // steps. The administrator's switch and the operator's `0` come BEFORE the wire, so a wire that
        // cannot search never turns a switch into `NotSupported` (the state Hermes may answer, T14).
        let web = WebSearch::judge(
            gathered.state.web_search,
            caps.search_off(),
            wire_searches(wire),
            team_ai_limits::search_cap(&gathered.state.limits, &caps)
                .is_some_and(|cap| gathered.searches_today >= cap),
        );
        // ADR-0201 증보 v4 (#5369): the delegation door for this request — judged by ONE function over
        // ten gates, from facts gathered once. `None` = the operator did not open the delegation on this
        // process (or the bundle is off, or nobody human asked): the tool is not on any call of this
        // request and the prompt says nothing about Hermes.
        let door = match (&gathered.hermes, &gathered.requester) {
            (Some(hermes), Some(requester)) => Some(
                self.hermes_door_facts(
                    workspace_id,
                    &gathered.state,
                    &caps,
                    requester,
                    hermes,
                    web,
                )
                .await,
            ),
            _ => None,
        };
        let identity = gathered
            .hermes
            .as_ref()
            .map(|hermes| IdentityContext::from_roster(&gathered.roster, &hermes.workspace_name))
            .unwrap_or_default();
        let mut trace = TurnTrace {
            model: model.clone(),
            wire: wire.as_str(),
            requester_member_id: Some(requester.member_id),
            model_swap: transport.model_swap(),
            ..TurnTrace::default()
        };
        // #8099: the key that takes over may be one that cannot search.
        let cannot_search = AtomicBool::new(false);
        let web = || match cannot_search.load(Ordering::SeqCst) {
            true if web == WebSearch::Available => WebSearch::NotSupported,
            _ => web,
        };
        // ADR-0201 증보 v3 B3: the workspace's role bundles, as this request read them. What the
        // model is offered (the tool's `actionId` enum, the tool list, the prompt) is built from
        // them; the proposal transaction and the decision read them again.
        //
        // The system prompt of a call is built before anything is read from `advertised_action_ids(false)`.
        // Once the request has read something (B4-3) it is built from the same function with
        // `tainted = true`, and from nothing else: the sensitive sentences leave it and the one
        // sentence to answer with takes their place (`team_ai::system_prompt_for`). The task-mode
        // sentence stays: `task_continue` is reading work, not behind the read rule, so the later
        // prompts get the same `task_prompt` the first call got (merge of #4965 and #4967).
        // `a10_text_inside_a_read_is_never_an_instruction` pins that nothing the read returned is in
        // either prompt. The tool's enum, below, is cut by the same function on the same boolean.
        let roles = gathered.state.roles;
        // B5-3 / B15-A16: the task-mode sentences exist only while the bundle that owns the tool is on.
        let task_prompt = if roles.tool_allowed(momo_agent::tools::TASK_CONTINUE) {
            team_ai::TaskPrompt::Offer
        } else {
            team_ai::TaskPrompt::Off
        };
        // B8 C1 · ADR-0186 증보 v10 C10-5 (#6653): the `card_suggest` commands this request is
        // offered (`code` on = `work.request.open` + 10 `appearance.*`; all bundles off = 10
        // `appearance.*`; unreadable settings = 0). The tool, the prompt and the check on what the
        // model names all read this one list.
        let card_commands = roles.advertised_command_ids();
        let hermes_prompt = |tainted: bool| match &door {
            Some(door) => door.prompt(tainted),
            None => HermesPrompt::Off,
        };
        // The prompt of a call: before the request has read anything, and after (`withheld` is what the read took away).
        let system = |tainted: bool, conversation: ConversationPrompt| {
            let withheld = match tainted {
                true => roles.withheld_by_read(),
                false => Vec::new(),
            };
            ChatMessage::system(team_ai::system_prompt_within(
                &gathered.roster,
                web(),
                &roles.advertised_action_ids(tainted),
                &card_commands,
                &withheld,
                task_prompt,
                roles.is_on(momo_agent::team_ai_roles::FILES),
                &hermes_prompt(tainted),
                gathered.persona,
                conversation,
            ))
        };
        // CV (#8097): what is known of the conversation is looked at before every call, so the first two messages are
        // written anew for each: the prompt, then the request with what the person said before under it.
        let mut talk = conversation::Talk::at(gathered.place.clone());
        let mut messages = vec![
            system(false, talk.prompt()),
            ChatMessage::user(team_ai::user_turn(&gathered.trigger_text)),
        ];
        let mut spend: Option<Spend> = None;
        let mut read_used = false;
        // ADR-0230 증보 2026-12-30 (#8097): the product's own guide. It is no read of the workspace, so nothing below that
        // asks `read_used` hears of it. `map_left` is what the last look said of this work's share.
        let map_served = self.config.messenger_map.enabled && !payload.is_signal();
        let mut map_left = true;
        let can_reply = gathered.default_identity
            && !unasked
            && !payload.is_signal()
            && trigger_message_id.is_some();
        let mut offer_reply = can_reply && gathered.offer_reply;
        // #4970: the one picture this request may hold. It rides **every** model call after the read
        // (the call re-sends it), so there is at most one, and it is dropped with this function.
        let mut attached: Vec<ModelImage> = Vec::new();
        let started = Instant::now();
        let deadline = self.config.team_ai_request_deadline;
        let mut waited = false;

        let mut card_call: Option<ProviderToolCall> = None;
        // ADR-0201 증보 v4 P4-4 (#5370): a call of the delegation tool that passed every check ends this
        // turn and starts the delegation step (kind, the cleaned sentence, the Hermes it goes to).
        let mut hermes_call: Option<(HermesKind, String, Uuid)> = None;
        let (completion, call) = loop {
            let elapsed = started.elapsed();
            if trace.model_calls as usize >= team_ai::MAX_MODEL_CALLS || elapsed >= deadline {
                trace.latency_ms = millis(started);
                return Some(
                    self.team_ai_fallback_traced(
                        job,
                        payload,
                        run_id,
                        &requester,
                        &gathered.candidates,
                        FallbackReason::TooLong,
                        spend,
                        &trace,
                    )
                    .await,
                );
            }
            // CV4 (#8097): in a DM a call after the first is made for the request as it stands by then. When the
            // message that called the helper is gone, or the person stopped it, nothing more is asked.
            if waited || trace.model_calls > 0 {
                let files_on = roles.is_on(momo_agent::team_ai_roles::FILES);
                match talk.request_again(&self.pool, files_on).await {
                    Ok(None) => {}
                    Ok(Some(request)) if !request.called => {
                        trace.latency_ms = millis(started);
                        return Some(
                            self.team_ai_finish(
                                job,
                                payload,
                                run_id,
                                None,
                                json!({}),
                                spend,
                                Ending::Closed(REQUEST_DELETED),
                                Some(trace),
                            )
                            .await,
                        );
                    }
                    Ok(Some(request)) => {
                        let live = self.check_run_liveness(workspace_id, run_id).await;
                        if !matches!(live, Ok(crate::RunLiveness::Live)) {
                            trace.latency_ms = millis(started);
                            return Some(
                                self.team_ai_fallback_traced(
                                    job,
                                    payload,
                                    run_id,
                                    &requester,
                                    &gathered.candidates,
                                    FallbackReason::TooLong,
                                    spend,
                                    &trace,
                                )
                                .await,
                            );
                        }
                        gathered.trigger_text = request.turn;
                        if let Some(hermes) = &mut gathered.hermes {
                            hermes.trigger_body = request.words;
                        }
                    }
                    Err(error) => {
                        return Some(
                            self.settle_retryable(
                                job,
                                &format!("team ai request read failed: {error}"),
                                &transport.endpoint,
                            )
                            .await,
                        )
                    }
                }
            }
            if let Err(error) = talk.look(&self.pool, &mut trace.carried).await {
                return Some(
                    self.settle_retryable(
                        job,
                        &format!("team ai conversation read failed: {error}"),
                        &transport.endpoint,
                    )
                    .await,
                );
            }
            // The tools this call may use. Reads stop being offered once the read
            // budget is spent; web search is never offered after a read (H5).
            //
            // B3 / B4-3: the proposal tool's `actionId` enum is the allow-list minus every
            // bundle that is off, and — once this request has read anything (a workspace read, or
            // a search the provider ran) — minus the sensitive ids too. A tool with nothing left
            // to offer is not offered at all. Lines of the conversation take nothing off: what is
            // decided from the request alone is asked again without them, below (CV6, #8097).
            let tainted = payload.is_signal() || read_used || trace.web_searches > 0;
            let offered = roles.advertised_action_ids(tainted);
            messages[0] = system(tainted, talk.prompt());
            // The last call a request may make is for its answer.
            let map_offered = map_served
                && map_left
                && (trace.model_calls as usize) + 1 < team_ai::MAX_MODEL_CALLS;
            if map_offered {
                let cards = !offered.is_empty() || !card_commands.is_empty();
                messages[0].content =
                    team_ai::with_guide(std::mem::take(&mut messages[0].content), cards);
            }
            team_ai::add_web_address(
                &mut messages[0].content,
                gathered.persona,
                self.config.self_media_origin.as_deref(),
            );
            talk.write(&mut messages, &gathered.trigger_text);
            if gathered.may_stay_quiet {
                messages[1] = ChatMessage::user(team_ai_quiet::told(&messages[1].content));
            }
            // ADR-0201 증보 v4 G1~G10: the delegation tool is on this call only if the door is open for
            // the request as it stands now (`tainted` is G7). Its `kind` enum holds exactly the kinds
            // offered; the same list is what the answer is judged against below (P4-4).
            let hermes_verdict = match &door {
                Some(door) => door.judge(tainted),
                None => team_ai_hermes::DoorVerdict::Closed(team_ai_hermes::DoorClosed::BundleOff),
            };
            let hermes_offered: Vec<HermesKind> = hermes_verdict.kinds().to_vec();
            if !hermes_offered.is_empty() {
                let hermes_trace = trace.hermes.get_or_insert_with(HermesTrace::default);
                for kind in hermes_verdict.kind_names() {
                    if !hermes_trace.offered.contains(&kind) {
                        hermes_trace.offered.push(kind);
                    }
                }
            }
            let mut momo_tools: Vec<momo_agent::tools::ToolDefinition> =
                momo_agent::tools::workspace_action_propose_definition(&offered)
                    .into_iter()
                    .collect();
            if trace.tools.len() < team_ai::MAX_TOOL_CALLS {
                momo_tools.extend(team_ai_tools::read_tool_definitions());
                momo_tools.extend(talk.tool());
            }
            if map_offered {
                momo_tools.extend(map_tools::definitions(&self.config.messenger_map));
            }
            // B5-3: the task-mode tool, owned by `long_research`.
            momo_tools.push(momo_agent::tools::task_continue_definition());
            // B8 C1: the work-request card, offered only while a bundle that owns it is on. Not
            // behind the taint rule (B4-3): it changes no server state and a person sends what it
            // fills in, so a request that read something may still give it.
            momo_tools.extend(momo_agent::tools::card_suggest_definition(&card_commands));
            // ADR-0201 증보 v4: the delegation tool, with the kinds the door offers (none = no tool).
            momo_tools.extend(momo_agent::tools::ask_hermes_definition(
                &hermes_verdict.kind_names(),
            ));
            // The seam later slices fill: a tool a bundle owns leaves with it.
            momo_tools.retain(|tool| roles.tool_allowed(tool.name));
            if offer_reply && (trace.model_calls as usize) + 1 < team_ai::MAX_MODEL_CALLS {
                momo_tools.push(reply::definition());
            }
            if gathered.may_stay_quiet {
                momo_tools.push(team_ai_quiet::stay_quiet_definition());
            }
            let mut tools: Vec<Value> = Vec::new();
            if web() == WebSearch::Available && !read_used {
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
                // The profile's own `tool_schema` is operator JSON; the team AI is
                // offered exactly these tools and nothing an operator can add.
                tools,
                momo_tools,
            };
            let prompt_chars: usize = request
                .messages
                .iter()
                .map(|message| message.content.chars().count())
                .sum();
            let ceiling = output_ceiling(&transport.endpoint, &request, team_ai::MAX_OUTPUT_TOKENS);
            let limit = OutputLimit::default();
            let signs = Signs::of(transport);
            let ask = || {
                let left = deadline.saturating_sub(started.elapsed());
                let cut = self.config.team_ai_model_timeout.min(left);
                let asking = async {
                    if attached.is_empty() {
                        self.provider
                            .complete_streaming(&transport.endpoint, &request, &limit)
                            .await
                    } else {
                        self.provider
                            .complete_with_images(&transport.endpoint, &request, &attached)
                            .await
                    }
                };
                tokio::time::timeout(cut, key_relay::watched(&signs, asking))
            };
            let call_started = Instant::now();
            let attempt = ask().await;
            // ADR-0245 CQ16-2 (#8097): the provider is busy and said for how long. Waited out once a
            // request, if an answer still fits behind it. It is the same call, so it is counted once, and the
            // refusal cost nothing.
            let left = deadline.saturating_sub(started.elapsed());
            let wait = match &attempt {
                Ok(Err(error)) => wait_that_fits(error, left),
                _ => None,
            };
            if let Some(wait) = wait.filter(|_| !waited) {
                waited = true;
                tracing::warn!(
                    run_id = %run_id,
                    status = 429,
                    wait_ms = wait.as_millis() as u64,
                    model_calls = trace.model_calls + 1,
                    "team ai model call refused for now; waiting as asked, once"
                );
                tokio::time::sleep(wait).await;
                // Long enough for the person to have stopped it.
                let live = self.check_run_liveness(workspace_id, run_id).await;
                let here = &transport.endpoint.base_url;
                let may_hear = transport.relay.is_none()
                    || self
                        .may_hear_it(workspace_id, Some(requester.member_id), here, here)
                        .await;
                if matches!(live, Ok(crate::RunLiveness::Live)) && may_hear {
                    // …and to have taken a message back, or for somebody to have sat down: the call is made anew
                    // from the top, and what it carries and offers is judged there (CV4, #8097).
                    continue;
                }
            }
            // #8099: the same request on the team's next key, or to the company's next model. Made anew from the top, as
            // after a wait.
            let left = deadline.saturating_sub(started.elapsed());
            let standing = Standing {
                workspace_id,
                run_id: Some(run_id),
                requester: Some(requester.member_id),
                left,
                images: !attached.is_empty(),
                first_try: job.attempts <= 1,
                waited,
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
                cannot_search.fetch_or(!wire_searches(transport.endpoint.wire), Ordering::SeqCst);
                continue;
            }
            trace.model_calls += 1;
            let call_ms = millis(call_started);
            let mut completion = match attempt {
                Ok(Ok(completion))
                    if !(completion.text.trim().is_empty() && completion.tool_calls.is_empty()) =>
                {
                    completion
                }
                // Timed out, errored, or said nothing: hand off, do not retry (a
                // retry would spend the budget again and still miss it). The one
                // refusal worth a second try had it above.
                other => {
                    tracing::warn!(
                        run_id = %run_id,
                        timed_out = other.is_err(),
                        status = refused_status(&other),
                        latency_ms = call_ms,
                        model_calls = trace.model_calls,
                        "team ai model call produced no usable answer"
                    );
                    // The provider may well have spent tokens before it timed out
                    // or failed: charge what it says, or a conservative estimate, so
                    // the daily ceiling still moves.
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
                    trace.latency_ms = millis(started);
                    let reason = model_failure(
                        &other,
                        !attached.is_empty(),
                        started.elapsed() >= deadline && trace.model_calls > 1,
                    );
                    return Some(
                        self.team_ai_fallback_traced(
                            job,
                            payload,
                            run_id,
                            &requester,
                            &gathered.candidates,
                            reason,
                            spend,
                            &trace,
                        )
                        .await,
                    );
                }
            };
            spend = Spend::add(spend, Spend::of(completion.usage, prompt_chars, ceiling));
            trace.web_searches += completion.web_search_requests.max(0);
            self.note_request_spend(job, payload, run_id, spend, &model, trace.web_searches);

            // ADR-0217 증보 2026-12-29 (#8097): it has nothing to say. Whatever came with that is not looked at.
            let mut called = completion.tool_calls.iter();
            if gathered.may_stay_quiet
                && called.any(|call| team_ai_quiet::is_stay_quiet(&call.name))
            {
                trace.latency_ms = millis(started);
                return Some(
                    self.team_ai_stay_quiet(job, payload, run_id, spend, &trace)
                        .await,
                );
            }
            if completion.tool_calls.is_empty() {
                completion.text = plain_answer(&completion.text, limit.0.load(Ordering::Relaxed));
                break (completion, None);
            }
            // CV6 (#8097): a sensitive card and the hand-over to Hermes are decided from the request alone. With lines of
            // the conversation in front of the model, nothing of the answer that asks for one is used — not its words, not
            // a card, not a read it asked for beside it — and the rest of the turn is asked as one outside the range is.
            // After a read or a search of the turn's own, this answer's included, what those close stays closed (B4-3 ·
            // G7): the call is refused below.
            if talk.has_lines()
                && !(read_used || trace.web_searches > 0)
                && completion.tool_calls.iter().any(goes_by_the_request_alone)
            {
                // One more call, inside the day's limit with what this turn has spent of it. Its calls and its clock are
                // the loop's own bounds.
                let usage = Usage {
                    tokens_today: gathered.used_today + spend.map_or(0, |spend| spend.tokens()),
                    ..usage
                };
                if let Some(hit) = team_ai_limits::judge(&gathered.state.limits, &caps, &usage) {
                    trace.latency_ms = millis(started);
                    return Some(
                        self.team_ai_limit_reached(
                            job,
                            payload,
                            run_id,
                            &requester,
                            &gathered.candidates,
                            hit,
                            spend,
                            Some(trace),
                        )
                        .await,
                    );
                }
                trace.carried.asked_again = true;
                talk.goes_alone(&mut messages);
                continue;
            }
            // Decide before any sibling tool can publish a card or start a longer task. Placement
            // reads no workspace content and takes no read budget. Coalesce duplicate calls.
            let mut reply_result = None;
            if let Some(valid) = can_reply
                .then(|| reply::take(&mut completion.tool_calls))
                .flatten()
            {
                let outcome = if valid {
                    offer_reply = false;
                    match reply::choose(&self.pool, job, run_id, agent).await {
                        Ok(result) => result,
                        Err(JobTxError::NotMine) => return Some(self.job_was_lost(job, run_id)),
                        Err(JobTxError::Db(error)) => {
                            return Some(
                                self.settle_retryable(
                                    job,
                                    &format!("reply placement failed: {error}"),
                                    &transport.endpoint,
                                )
                                .await,
                            )
                        }
                    }
                } else {
                    ToolOutcome::Invalid("reply_in_thread takes no arguments")
                };
                reply_result = Some(outcome.render(reply::NAME));
            }
            // A proposal ends the request, whatever else the call asked for.
            if let Some(propose) = completion.tool_calls.iter().find(|call| {
                momo_agent::tools::normalize(&call.name)
                    == momo_agent::tools::normalize(momo_agent::tools::WORKSPACE_ACTION_PROPOSE)
            }) {
                let propose = propose.clone();
                break (completion, Some(propose));
            }
            // B5-3: `task_continue` ends this step and starts the task. It was offered only while
            // the bundle is on; a call of it that was never offered is the model going off script.
            if let Some(cont) = completion.tool_calls.iter().find(|call| {
                momo_agent::tools::normalize(&call.name)
                    == momo_agent::tools::normalize(momo_agent::tools::TASK_CONTINUE)
            }) {
                if !roles.tool_allowed(momo_agent::tools::TASK_CONTINUE) {
                    trace.latency_ms = millis(started);
                    return Some(
                        self.team_ai_fallback_traced(
                            job,
                            payload,
                            run_id,
                            &requester,
                            &gathered.candidates,
                            FallbackReason::OutOfScope,
                            spend,
                            &trace,
                        )
                        .await,
                    );
                }
                // A plan or a note that is not what the tool asks for goes back to the model once
                // per call it has left (the loop's own bounds); it never becomes a task.
                match momo_agent::team_ai_task::parse_task_continue(&cont.arguments_json()) {
                    Ok(args) => {
                        trace.latency_ms = millis(started);
                        return Some(
                            self.team_ai_task_begin(
                                job,
                                payload,
                                run_id,
                                &requester,
                                &gathered.candidates,
                                args,
                                spend,
                                &trace,
                            )
                            .await,
                        );
                    }
                    Err(reason) => {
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
            // B8 C1: a `card_suggest` card ends the request the same way (a proposal in the same
            // call wins, above). Whether it was offered, and whether it is legal, is judged after
            // the loop, once, by `team_ai_card`.
            if let Some(card) = completion.tool_calls.iter().find(|call| {
                momo_agent::tools::normalize(&call.name)
                    == momo_agent::tools::normalize(momo_agent::tools::CARD_SUGGEST)
            }) {
                card_call = Some(card.clone());
                break (completion, None);
            }
            // ADR-0201 증보 v4 P4-4 (#5369): a call of the delegation tool is judged **after the model
            // answered** — was the tool and the kind on offer to THIS call, has the request read nothing
            // once this answer's own provider searches are counted (`trace.web_searches` already holds
            // them: the same predicate the card path asks, F15), is the call well-formed, does the
            // sentence pass the identity filter? A call that fails the first is `not_offered`, the other
            // calls of that answer are NOT run (the `continue` below skips the reads), and nothing is
            // sent anywhere. This branch sits after the proposal, `task_continue` and `card_suggest`
            // checks on purpose: when one of them comes in the same answer it wins and this call is
            // dropped (A5), and before the off-script check so a call that was never offered is answered
            // `not_offered` instead of ending the request.
            if let Some(delegate) = completion.tool_calls.iter().find(|call| {
                momo_agent::tools::normalize(&call.name)
                    == momo_agent::tools::normalize(momo_agent::tools::ASK_HERMES)
            }) {
                let verdict = team_ai_request_judge(
                    &hermes_offered,
                    read_used || trace.web_searches > 0,
                    &delegate.arguments_json(),
                    gathered
                        .hermes
                        .as_ref()
                        .map(|hermes| hermes.trigger_body.as_str())
                        .unwrap_or(""),
                    &identity,
                );
                let target = door.as_ref().and_then(DoorFacts::target_member_id);
                let hermes_trace = trace.hermes.get_or_insert_with(HermesTrace::default);
                match verdict {
                    // (a door that was open has resolved its target; a call that finds none is a call to a
                    // door that is not there)
                    CallVerdict::Accepted { kind, request } if target.is_some() => {
                        // ADR-0201 증보 v4 P4-4: the call passed every check, so it **becomes the next
                        // step** — a task row, a pending marker and a resume job (`team_ai_delegation_begin`,
                        // after the loop). The request sentence is carried in memory to that one
                        // transaction; this loop writes it nowhere.
                        hermes_trace
                            .results
                            .push(team_ai_hermes::AUDIT_CODE_ACCEPTED);
                        hermes_call = target.map(|target| (kind, request, target));
                        break (completion, None);
                    }
                    CallVerdict::NotOffered | CallVerdict::Accepted { .. } => {
                        hermes_trace.results.push(DelegateCode::NotOffered.as_str());
                        messages.push(ChatMessage {
                            role: "assistant".to_string(),
                            content: format!("({} 호출)", momo_agent::tools::ASK_HERMES),
                        });
                        messages.push(ChatMessage::user(
                            ToolOutcome::Notice {
                                code: DelegateCode::NotOffered.as_str(),
                                sentence: DelegateCode::NotOffered.sentence().unwrap_or_default(),
                            }
                            .render(momo_agent::tools::ASK_HERMES),
                        ));
                        continue;
                    }
                    CallVerdict::Invalid(why) => {
                        hermes_trace
                            .results
                            .push(DelegateCode::InvalidArguments.as_str());
                        messages.push(ChatMessage {
                            role: "assistant".to_string(),
                            content: format!("({} 호출)", momo_agent::tools::ASK_HERMES),
                        });
                        messages.push(ChatMessage::user(
                            ToolOutcome::Invalid(why.sentence())
                                .render(momo_agent::tools::ASK_HERMES),
                        ));
                        continue;
                    }
                }
            }
            // Anything that is neither a read nor the proposal is the model going
            // off script.
            if completion.tool_calls.iter().any(|call| {
                let looks_up = map_served && map_tools::is_map_tool(&call.name);
                !looks_up && !team_ai_tools::is_read_tool(&call.name) && !talk.offers(&call.name)
            }) {
                trace.latency_ms = millis(started);
                return Some(
                    self.team_ai_fallback_traced(
                        job,
                        payload,
                        run_id,
                        &requester,
                        &gathered.candidates,
                        FallbackReason::OutOfScope,
                        spend,
                        &trace,
                    )
                    .await,
                );
            }

            // The reads, as the requester. One transaction each, nothing written.
            let mut results: Vec<conversation::Given> =
                Vec::with_capacity(completion.tool_calls.len());
            let mut called = Vec::with_capacity(completion.tool_calls.len());
            let mut read_here = false;
            if let Some(result) = reply_result {
                results.push(result.into());
                called.push(reply::NAME.to_owned());
            }
            for tool_call in &completion.tool_calls {
                // The guide has a share of its own, and is not among the reads of the turn's record.
                if let Some(tool) = map_tools::canonical(&tool_call.name) {
                    let args = tool_call.arguments_json();
                    match self
                        .map_answer(workspace_id, run_id, agent, tool, args)
                        .await
                    {
                        Ok(reply) => {
                            map_left = reply.more;
                            results.push(reply.for_model(tool).into());
                            called.push(tool.to_owned());
                        }
                        Err(error) => {
                            return Some(
                                self.settle_retryable(
                                    job,
                                    &format!("messenger map look failed: {error}"),
                                    &transport.endpoint,
                                )
                                .await,
                            )
                        }
                    }
                    continue;
                }
                read_here = true;
                let name = momo_agent::tools::normalize(&tool_call.name);
                if trace.tools.len() >= team_ai::MAX_TOOL_CALLS {
                    results.push(
                        ToolOutcome::Invalid("read budget for this request is spent")
                            .render(&name)
                            .into(),
                    );
                    continue;
                }
                let mut reading = None;
                let read =
                    if name == momo_agent::tools::normalize(team_ai_tools::TOOL_READ_ATTACHMENT) {
                        // The `files` bundle's tool (#4970). A request that was not offered it does not
                        // get it by naming it (B13-I5); the lookup re-reads the switch as well.
                        if !roles.tool_allowed(team_ai_tools::TOOL_READ_ATTACHMENT) {
                            Ok((team_ai_files::FILES_OFF, Vec::new(), Vec::new(), None))
                        } else {
                            match self
                                .team_ai_read_attachment(
                                    workspace_id,
                                    agent,
                                    requester.member_id,
                                    channel_id,
                                    run_id,
                                    &tool_call.arguments_json(),
                                    wire,
                                    !attached.is_empty(),
                                )
                                .await
                            {
                                Ok(read) => {
                                    // a picture is only ever handed back for a wire that can carry it
                                    // (`team_ai_read_attachment` says so before it reads a byte)
                                    if let Some(image) = read.image {
                                        attached.push(image);
                                    }
                                    Ok((read.outcome, Vec::new(), Vec::new(), None))
                                }
                                Err(error) => Err(error),
                            }
                        }
                    } else if talk.offers(&name) {
                        // CV3 (#8097): of this room and no other, whatever the model asks for.
                        let args = tool_call.arguments_json();
                        talk.read(&self.pool, &args).await.map(|(outcome, made)| {
                            reading = made;
                            let room = (channel_id, crate::read_floor::ReadFloorSnapshot::Exempt);
                            (outcome, vec![channel_id], vec![room], None)
                        })
                    } else {
                        self.team_ai_read(
                            workspace_id,
                            agent,
                            requester.member_id,
                            channel_id,
                            &name,
                            &tool_call.arguments_json(),
                        )
                        .await
                    };
                let outcome = match read {
                    Ok((outcome, channels, floors, roster)) => {
                        trace.record_read_tool_result(&outcome, &channels, floors, roster);
                        outcome
                    }
                    Err(error) => {
                        return Some(
                            self.settle_retryable(
                                job,
                                &format!("team ai read tool failed: {error}"),
                                &transport.endpoint,
                            )
                            .await,
                        )
                    }
                };
                trace.tools.push(name.clone());
                trace.tool_codes.push(outcome.code());
                results.push(match reading {
                    Some(_) => conversation::Talk::given(&outcome, reading),
                    None => outcome.render(&name).into(),
                });
                called.push(name);
            }
            read_used |= read_here;
            // The model's own call, in words (no structured tool turn exists on
            // every wire), then the data — as a user turn the fence calls data.
            messages.push(ChatMessage {
                role: "assistant".to_string(),
                content: tools_called(read_here, &called),
            });
            talk.answer(&mut messages, results);
        };
        trace.latency_ms = millis(started);
        let latency_ms = trace.latency_ms;

        // ADR-0201 증보 v4 P4 (#5370): the model called `ask_hermes` and the call passed every check. The
        // turn ends here and the delegation is the NEXT step: one transaction writes the task row (with the
        // pending marker and the sentence), the stage line, the `delegate` activity and the resume job. Hermes
        // is not called in this turn (F3: the helper's turn is short, Hermes is an agent loop).
        if let Some((kind, request, target)) = hermes_call {
            trace.latency_ms = millis(started);
            let display_name = gathered
                .hermes
                .as_ref()
                .and_then(|hermes| {
                    hermes
                        .pinned
                        .iter()
                        .find(|pinned| pinned.member_id == target)
                        .map(|pinned| pinned.display_name.clone())
                })
                .unwrap_or_default();
            return Some(
                self.team_ai_delegation_begin(
                    job,
                    payload,
                    run_id,
                    &requester,
                    &gathered.candidates,
                    delegate::DelegationStart {
                        kind,
                        request,
                        display_name,
                    },
                    spend,
                    &trace,
                )
                .await,
            );
        }

        if let Some(card) = card_call {
            return Some(
                self.team_ai_card(
                    job,
                    payload,
                    run_id,
                    &requester,
                    &gathered.candidates,
                    &card,
                    &card_commands,
                    spend,
                    &trace,
                )
                .await,
            );
        }

        let Some(call) = call else {
            return Some(
                self.team_ai_finish(
                    job,
                    payload,
                    run_id,
                    Some(completion.text),
                    json!({}),
                    spend,
                    Ending::Answered,
                    Some(trace),
                )
                .await,
            );
        };
        let usage = spend;

        let arguments = call.arguments_json();
        let action_id = arguments
            .get("actionId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let args = arguments.get("args").cloned().unwrap_or_else(|| json!({}));
        let rationale: Option<String> = arguments
            .get("rationale")
            .and_then(Value::as_str)
            .map(|text| text.chars().take(280).collect());
        if let Err(refusal) =
            team_ai::validate_pure(&action_id, &args, chrono::Utc::now().timestamp_millis())
        {
            let reason = match refusal {
                ProposalRefusal::NotAllowed => FallbackReason::OutOfScope,
                _ => FallbackReason::CouldNotPropose,
            };
            return Some(
                self.team_ai_fallback_traced(
                    job,
                    payload,
                    run_id,
                    &requester,
                    &gathered.candidates,
                    reason,
                    usage,
                    &trace,
                )
                .await,
            );
        }

        // ADR-0201 증보 v3 B13-I5: a card of a bundle that was off when this request began was not
        // offered, so the model named an id it was not shown. Say no here, before any picture work
        // (the lookup, the Drive read, the decode, the refusal row `prepare` writes); the proposal
        // transaction below judges again with the switches as they are by then. The tokens this
        // request spent are charged by this hand-off, like every refusal that comes before the
        // transaction.
        let proposed_action: Option<&'static str> =
            momo_agent::actions::action_by_id(&action_id).map(|action| action.id);
        if !roles.action_allowed(&action_id) {
            return Some(
                self.team_ai_refused(
                    job,
                    payload,
                    run_id,
                    team_ai::ROLE_OFF_SENTENCE,
                    usage,
                    OUTCOME_REFUSED_ROLE_OFF,
                    &trace,
                    proposed_action,
                )
                .await,
            );
        }

        let prepared_avatar = if let Some(action) = momo_agent::actions::action_by_id(&action_id) {
            match momo_workspace_actions::action_resolve::validated_action_args(
                action,
                &args,
                chrono::Utc::now().timestamp_millis(),
            ) {
                Ok(validated) => {
                    // #4934: the source picture is read from the api when its private address is
                    // configured, from the worker's own archive otherwise.
                    let attachments = self.attachment_reader();
                    momo_workspace_actions::profile_avatar::prepare_with(
                        &self.pool,
                        &attachments,
                        workspace_id,
                        run_id,
                        agent,
                        &validated.args,
                    )
                    .await
                }
                Err(_) => Err("invalid_arguments"),
            }
        } else {
            Err("invalid_arguments")
        };
        let prepared_avatar = match prepared_avatar {
            Ok(prepared) => prepared,
            Err(_) => {
                return Some(
                    self.team_ai_fallback_traced(
                        job,
                        payload,
                        run_id,
                        &requester,
                        &gathered.candidates,
                        FallbackReason::CouldNotPropose,
                        usage,
                        &trace,
                    )
                    .await,
                )
            }
        };
        let now = chrono::Utc::now();
        let expires_at = momo_agent::default_expires_at(now, self.config.approval_ttl_seconds);
        let via = ViaAi {
            model: model.clone(),
            latency_ms,
            prompt_tokens: usage.map(|u| u.usage.prompt_tokens).unwrap_or(0),
            completion_tokens: usage.map(|u| u.usage.completion_tokens).unwrap_or(0),
            tools: trace.tools.clone(),
            model_calls: trace.model_calls,
            web_searches: trace.web_searches,
        };
        let spent = self.spend.of(job);
        let claim = job.clone();
        // #5873: a turn that ends in a card writes no `team_ai.turn` row of its own (the card's
        // `team_ai.proposed` row carries `via_ai`, which is also the approval card's payload and
        // must never name the channels that were read). The turn row is written here, in the same
        // transaction as the card, so the channels read are on the record for this ending too.
        let turn_detail = trace.audit_detail(usage, OUTCOME_PROPOSED);
        let roster_read = trace.reads.roster();
        let requester_id = trace.requester_member_id;
        let proposed = with_result_tx(&self.pool, job, move |conn| {
            let via = via.clone();
            let action_id = action_id.clone();
            let args = args.clone();
            let rationale = rationale.clone();
            let turn_detail = turn_detail.clone();
            let prepared_avatar = prepared_avatar.clone();
            let (claim, spent) = (claim.clone(), spent.clone());
            Box::pin(async move {
                // ADR-0241 D6 (#8175): no card where nothing new is taken, and nothing in its place. The run, then the
                // channel's counter (ADR-0245 CQ2-7).
                crate::lock_run_first_in_tx(conn, workspace_id, run_id).await?;
                if crate::close_run_if_dm_is_shut_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent,
                    run_id,
                )
                .await?
                {
                    let why = Some(crate::SUPPRESSED_DM_UNAVAILABLE);
                    end_request_in_tx(conn, &claim, spent.as_ref(), why).await?;
                    return Ok(Proposed::Silenced);
                }
                let context = ProposalContext {
                    workspace_id,
                    run_id,
                    channel_id,
                    agent_member_id: agent,
                    trigger_message_id,
                    now_ms: now.timestamp_millis(),
                    expires_at,
                    via,
                };
                // #8022: the card stands in the room with the model's own words on it. `None` = the
                // member names it read may no longer be said there, so no card is raised.
                let outcome = if roster_read_still_allowed_in_tx(
                    conn,
                    workspace_id,
                    agent,
                    requester_id,
                    channel_id,
                    roster_read,
                )
                .await?
                {
                    Some(
                        team_ai::propose_with_avatar_in_tx(
                            conn,
                            &context,
                            &action_id,
                            &args,
                            rationale.as_deref(),
                            prepared_avatar.as_ref(),
                        )
                        .await?,
                    )
                } else {
                    None
                };
                // #5084 — a raised card is a run parked on a person (the proposal parks the run
                // before the card and either returns `ProposalOk` or errors, so `Ok` is exactly
                // "parked"): the rail is told in this same transaction, after the card.
                if let Some(Ok(ok)) = &outcome {
                    audit::write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, "team_ai.turn")
                            .by(agent)
                            .run(run_id)
                            .with_schema("momo.team_ai_turn.v1", turn_detail),
                    )
                    .await?;
                    emit_awaiting_approval_agent_status(
                        conn,
                        momo_agent::AgentRunAddress {
                            workspace_id,
                            channel_id,
                            agent_member_id: agent,
                            run_id,
                        },
                        ok.approval_id,
                    )
                    .await?;
                }
                // The ledger row is written whether or not a card came of it: the
                // tokens were spent, and the daily ceiling reads this table.
                if let Some(spent) = &spent {
                    spent.record_in_tx(conn).await?;
                }
                // ADR-0245 CQ2-1. A card is this request's result. Without one a sentence follows, in a
                // transaction of its own, and that one ends the job.
                if matches!(outcome, Some(Ok(_))) {
                    close_claimed_job_in_tx(conn, &claim, JobEnd::Done, Some("awaiting approval"))
                        .await?;
                }
                Ok(outcome.map_or(Proposed::NotAllowedToSay, Proposed::Judged))
            })
        })
        .await;
        if proposed.is_ok() {
            self.spend.written(job);
        }
        match proposed {
            Ok(Proposed::Silenced) => {
                self.settle_done(job, Some(crate::SUPPRESSED_DM_UNAVAILABLE))
                    .await;
                Some(Settlement::Skipped)
            }
            Ok(Proposed::NotAllowedToSay) => Some(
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
                .await,
            ),
            Ok(Proposed::Judged(Ok(ok))) => {
                tracing::info!(
                    run_id = %run_id,
                    approval_id = %ok.approval_id,
                    run_to_card_ms = ?ok.run_to_card_ms,
                    model_ms = latency_ms,
                    model_calls = trace.model_calls,
                    "team ai proposal card raised"
                );
                self.settle_done(job, Some("awaiting approval")).await;
                Some(Settlement::Skipped)
            }
            // The tokens are already on the ledger (the proposal transaction wrote
            // the row), so the hand-off below charges nothing twice.
            Ok(Proposed::Judged(Err(refusal))) => Some(match refusal {
                ProposalRefusal::NotAllowed => {
                    self.team_ai_fallback_traced(job, payload, run_id, &requester, &gathered.candidates, FallbackReason::OutOfScope, None, &trace).await
                }
                ProposalRefusal::InvalidArguments | ProposalRefusal::AvatarNotAllowed => {
                    self.team_ai_fallback_traced(job, payload, run_id, &requester, &gathered.candidates, FallbackReason::CouldNotPropose, None, &trace).await
                }
                ProposalRefusal::RequesterLacksRole => {
                    self.team_ai_finish(job, payload, run_id,
                        Some("이 일은 관리자만 승인할 수 있어요. 관리자에게 부탁해 볼까요?".to_string()),
                        json!({}), None, Ending::Answered, Some(trace.clone())).await
                }
                ProposalRefusal::TooManyPending => {
                    self.team_ai_finish(job, payload, run_id,
                        Some("승인을 기다리는 카드가 이미 많아요. 먼저 처리해 주세요.".to_string()),
                        json!({}), None, Ending::Answered, Some(trace.clone())).await
                }
                ProposalRefusal::TargetBusy => {
                    self.team_ai_finish(job, payload, run_id,
                        Some("같은 대상에 승인을 기다리는 카드가 있어요. 그 카드를 먼저 처리해 주세요.".to_string()),
                        json!({}), None, Ending::Answered, Some(trace.clone())).await
                }
                // B13-I5: the bundle that owns this card was switched off while the model was
                // thinking (or the model named an id it was not offered). Say so, once.
                ProposalRefusal::RoleOff => {
                    self.team_ai_refused(job, payload, run_id, team_ai::ROLE_OFF_SENTENCE, None,
                        OUTCOME_REFUSED_ROLE_OFF, &trace, proposed_action).await
                }
                // B4-3: this request read something, so this card is not one it may raise.
                ProposalRefusal::AfterRead => {
                    self.team_ai_refused(job, payload, run_id,
                        team_ai::after_read_sentence(proposed_action.unwrap_or("")),
                        None, OUTCOME_REFUSED_AFTER_READ, &trace, proposed_action).await
                }
                // B4-4 구현 확정: the helper does not make an admin invite link — it says where a
                // person does. No card, no hand-off to another agent (nobody else can raise it).
                ProposalRefusal::InviteRoleNotOffered => {
                    self.team_ai_refused(job, payload, run_id, team_ai::ADMIN_INVITE_SENTENCE,
                        None, OUTCOME_REFUSED_INVITE_ROLE, &trace, proposed_action).await
                }
                ProposalRefusal::NoHumanRequester | ProposalRefusal::RunNotParkable => {
                    self.team_ai_close(job, payload, run_id, "team_ai_not_proposable").await
                }
            }),
            Err(JobTxError::NotMine) => Some(self.job_was_lost(job, run_id)),
            Err(JobTxError::Db(error)) => Some(
                self.settle_retryable(job, &format!("team ai proposal failed: {error}"), &transport.endpoint).await,
            ),
        }
    }

    /// One read tool, as the requester (H4-2) and at their eye level: runs inside a single `REPEATABLE READ` tenant
    /// transaction so the tool read (`SET LOCAL ROLE momo_helper_read`) and each read channel's
    /// stored approval floor snapshot (`RESET ROLE` -> `seat_read_floor_snapshot_in_tx`) share
    /// one atomic PostgreSQL MVCC snapshot with zero gap between read and floor capture (#7788).
    /// Read-only; nothing is written in this transaction.
    async fn team_ai_read(
        &self,
        workspace_id: Uuid,
        helper: Uuid,
        requester: Uuid,
        reply_channel: Uuid,
        tool: &str,
        args: &Value,
    ) -> Result<
        (
            ToolOutcome,
            Vec<Uuid>,
            Vec<(Uuid, crate::read_floor::ReadFloorSnapshot)>,
            Option<team_ai_tools::RosterRead>,
        ),
        DbError,
    > {
        let tool = tool.to_string();
        let args = args.clone();
        team_ai_tools::at_both_eye_levels(
            helper,
            requester,
            momo_db::with_tenant_tx_prelude(
                &self.pool,
                workspace_id,
                |conn| {
                    Box::pin(async move {
                        momo_db::sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
                            .execute(&mut *conn)
                            .await?;
                        Ok::<(), DbError>(())
                    })
                },
                |_conn| Box::pin(async { Ok::<(), DbError>(()) }),
                move |conn| {
                    Box::pin(async move {
                        team_ai_tools::enter_helper_read_role(conn).await?;
                        let scope = team_ai_tools::load_scope_in_tx(
                            conn,
                            workspace_id,
                            helper,
                            requester,
                            reply_channel,
                        )
                        .await?;
                        let (outcome, channels, roster) =
                            team_ai_tools::execute_read_tool_traced_in_tx(
                                conn, &scope, &tool, &args,
                            )
                            .await?;
                        let mut floors = Vec::new();
                        if matches!(outcome, ToolOutcome::Data(_) | ToolOutcome::Document { .. })
                            && !channels.is_empty()
                        {
                            // Same REPEATABLE READ snapshot as the tool read above.
                            momo_db::sqlx::query("RESET ROLE")
                                .execute(&mut *conn)
                                .await?;
                            for &ch in &channels {
                                if floors.iter().any(|(seen, _)| *seen == ch) {
                                    continue;
                                }
                                let snap = crate::read_floor::seat_read_floor_snapshot_in_tx(
                                    conn,
                                    workspace_id,
                                    ch,
                                    helper,
                                    true,
                                )
                                .await?;
                                if matches!(
                                    snap,
                                    crate::read_floor::ReadFloorSnapshot::Checked {
                                        has_live: false,
                                        has_revoked: true,
                                        ..
                                    }
                                ) {
                                    return Ok((
                                        ToolOutcome::NotVisibleHere,
                                        Vec::new(),
                                        Vec::new(),
                                        None,
                                    ));
                                }
                                floors.push((ch, snap));
                            }
                        }
                        Ok((outcome, channels, floors, roster))
                    })
                },
            ),
        )
        .await
    }

    /// A reply that says no to the card the model proposed: the run succeeds with the sentence
    /// posted, and the audit row's `outcome` is `outcome` (a reason code) with the registry id of
    /// the refused card — never the text. `usage` is what is still to be charged: `None` when the
    /// proposal transaction already wrote the ledger row.
    #[allow(clippy::too_many_arguments)]
    async fn team_ai_refused(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        sentence: &str,
        usage: Option<Spend>,
        outcome: &'static str,
        trace: &TurnTrace,
        refused_action: Option<&'static str>,
    ) -> Settlement {
        let mut trace = trace.clone();
        trace.refused_action = refused_action;
        self.team_ai_finish(
            job,
            payload,
            run_id,
            Some(sentence.to_string()),
            json!({}),
            usage,
            Ending::Refused(outcome),
            Some(trace),
        )
        .await
    }

    /// The helper's `card_suggest` (ADR-0201 증보 v3 B8 C1, #4972): judge what the model named
    /// against what this request **offered**, then post the card as the turn's one message.
    ///
    /// * a command of a bundle that was off when the request began was not on the tool's enum, so
    ///   the model named one it was not shown: the same refusal sentence as a card of an off
    ///   bundle, before anything else;
    /// * anything else illegal (a command the helper never gives, an argument the normaliser
    ///   refuses — the prompt included) is the model failing to build a card: the hand-off line;
    /// * a legal card goes through [`Self::team_ai_finish`], whose transaction reads the switches
    ///   once more ([`Ending::Suggested`]) and builds the five server-built props keys via
    ///   `command_suggest_props_in_tx` (`for_member_id` the run's requester) with the model's one
    ///   sentence as the body.
    ///
    /// No approval row and no `action.*` audit row are written: a suggestion is a message. The
    /// turn's own `team_ai.turn` row carries the command id, never the prompt (H9-I10).
    #[allow(clippy::too_many_arguments)]
    async fn team_ai_card(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        requester: &momo_agent::card_suggest::SuggestionRequester,
        candidates: &[(Uuid, String, String)],
        call: &ProviderToolCall,
        offered: &[&'static str],
        usage: Option<Spend>,
        trace: &TurnTrace,
    ) -> Settlement {
        use momo_agent::card_suggest::{
            validate_suggestion_among, TEAM_AI_SUGGESTABLE_COMMAND_IDS,
        };
        let arguments = call.arguments_json();
        // The helper-list command the model named, as the registry spells it (`None` for any
        // other id or a missing one — never the model's own string).
        let named: Option<&'static str> = arguments
            .get("commandId")
            .and_then(Value::as_str)
            .and_then(|id| {
                TEAM_AI_SUGGESTABLE_COMMAND_IDS
                    .iter()
                    .copied()
                    .find(|command| *command == id)
            });
        if let Some(command) = named.filter(|command| !offered.contains(command)) {
            return self
                .team_ai_refused(
                    job,
                    payload,
                    run_id,
                    team_ai::ROLE_OFF_SENTENCE,
                    usage,
                    OUTCOME_REFUSED_ROLE_OFF,
                    trace,
                    Some(command),
                )
                .await;
        }
        let suggestion = match validate_suggestion_among(&arguments, &[], Some(offered)) {
            Ok(suggestion) => suggestion,
            Err(_) => {
                let reason = if named.is_some() {
                    FallbackReason::CouldNotPropose
                } else {
                    FallbackReason::OutOfScope
                };
                return self
                    .team_ai_fallback_traced(
                        job, payload, run_id, requester, candidates, reason, usage, trace,
                    )
                    .await;
            }
        };
        let mut trace = trace.clone();
        trace.suggested_command = Some(suggestion.command_id());
        let body = suggestion.body().to_string();
        let fallback_props = team_ai::fallback_props(
            FallbackReason::CouldNotPropose,
            payload.agent_member_id,
            requester.member_id,
            payload.trigger_message_id,
            candidates,
        );
        self.team_ai_finish(
            job,
            payload,
            run_id,
            Some(body),
            json!({}),
            usage,
            Ending::Suggested(Box::new(SuggestedCard {
                suggestion,
                requester_member_id: requester.member_id,
                fallback_props,
            })),
            Some(trace),
        )
        .await
    }

    /// End the run without posting anything (switch off, no human asked).
    async fn team_ai_close(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        code: &'static str,
    ) -> Settlement {
        self.team_ai_finish(
            job,
            payload,
            run_id,
            None,
            json!({}),
            None,
            Ending::Closed(code),
            None,
        )
        .await
    }

    /// Say why the team AI is handing a request over, with the 「맡기기」 candidates.
    #[allow(clippy::too_many_arguments)]
    async fn team_ai_fallback(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        requester: &momo_agent::card_suggest::SuggestionRequester,
        candidates: &[(Uuid, String, String)],
        reason: FallbackReason,
        usage: Option<Spend>,
    ) -> Settlement {
        let props = team_ai::fallback_props(
            reason,
            payload.agent_member_id,
            requester.member_id,
            payload.trigger_message_id,
            candidates,
        );
        self.team_ai_finish(
            job,
            payload,
            run_id,
            Some(reason.body(&props)),
            props,
            usage,
            Ending::Closed(reason.as_str()),
            None,
        )
        .await
    }

    /// A usage limit was hit before the model was asked (B9): one honest sentence that says whose
    /// limit it was, the ordinary 「맡기기」 buttons (D5), and no model call. The reason stays
    /// `over_budget` — a code every client knows — and `props.limit` adds the source and window.
    /// `usage` and `trace` are those of a turn that had asked once and is not to ask again (CV6).
    #[allow(clippy::too_many_arguments)]
    async fn team_ai_limit_reached(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        requester: &momo_agent::card_suggest::SuggestionRequester,
        candidates: &[(Uuid, String, String)],
        hit: LimitHit,
        usage: Option<Spend>,
        trace: Option<TurnTrace>,
    ) -> Settlement {
        let props = team_ai_limits::limit_fallback_props(
            hit,
            payload.agent_member_id,
            requester.member_id,
            payload.trigger_message_id,
            candidates,
        );
        self.team_ai_finish(
            job,
            payload,
            run_id,
            Some(hit.sentence().to_string()),
            props,
            usage,
            Ending::Closed(FallbackReason::OverBudget.as_str()),
            trace,
        )
        .await
    }

    /// [`Self::team_ai_fallback`] after one or more model calls: the trace (tool
    /// names, counts) goes to the audit row and the model label to the line.
    #[allow(clippy::too_many_arguments)]
    async fn team_ai_fallback_traced(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        requester: &momo_agent::card_suggest::SuggestionRequester,
        candidates: &[(Uuid, String, String)],
        reason: FallbackReason,
        usage: Option<Spend>,
        trace: &TurnTrace,
    ) -> Settlement {
        let props = team_ai::fallback_props(
            reason,
            payload.agent_member_id,
            requester.member_id,
            payload.trigger_message_id,
            candidates,
        );
        self.team_ai_finish(
            job,
            payload,
            run_id,
            Some(reason.body(&props)),
            props,
            usage,
            Ending::Closed(reason.as_str()),
            Some(trace.clone()),
        )
        .await
    }

    /// ADR-0201 증보 v4 P2 (#5369): what the delegation door judges, gathered once for this request. The
    /// database facts came in the first read transaction ([`HermesGather`]); the two that are not the
    /// database's are the config's (`G4`'s declarations, the bounds) and the pin's (G5: does the target's
    /// `operator_env` link resolve — the same function a mention of the agent resolves it by).
    ///
    /// The delegation counters (today, last ten minutes, running) are read from the marker on the task
    /// rows (migration 177) in the request's first read transaction, so G6 judges the real numbers at
    /// advertisement; the authoritative judgement is the `called` commit under the workspace lock (P7).
    /// `delegated` (G10) is `false`: a request delegates once, and the call that does ends this turn. This
    /// function runs for a request's **first turn** only — a task step is routed away before it
    /// (`decide_step`) and its loop offers no delegation tool (G9, structurally).
    async fn hermes_door_facts(
        &self,
        workspace_id: Uuid,
        state: &TeamAiWorkspace,
        caps: &team_ai_limits::OperatorCaps,
        requester: &momo_agent::card_suggest::SuggestionRequester,
        gather: &HermesGather,
        web: WebSearch,
    ) -> DoorFacts {
        let target = team_ai_hermes::resolve_target(&gather.pinned, requester.member_id);
        // G5 is worth a read only when there is a target and the declarations hold.
        let pin_resolves = match &target {
            TargetResolution::One(one) if self.config.hermes.g4().is_ok() => matches!(
                self.resolve_agent_pin(workspace_id, one.member_id).await,
                crate::PinOutcome::Applied(_, _, momo_settings::PinKind::OperatorEnv)
            ),
            _ => false,
        };
        let direct_mention = match &target {
            TargetResolution::One(one) => {
                team_ai_hermes::mentions_target(&gather.trigger_body, one)
            }
            _ => false,
        };
        DoorFacts {
            roles: state.roles,
            requester: RequesterFacts {
                human: true,
                guest: gather.guest,
            },
            target,
            declarations: self.config.hermes.clone(),
            pin_resolves,
            bounds: DelegationBounds {
                day_cap: team_ai_limits::delegation_cap(&state.limits, caps),
                requester_window_max: team_ai_hermes::REQUESTER_WINDOW_MAX,
                concurrent_max: team_ai_hermes::CONCURRENT_MAX,
                tasks_workspace_max: self.config.team_ai_task.max_per_workspace,
                tasks_requester_max: self.config.team_ai_task.max_per_requester,
            },
            usage: DelegationUsage {
                today: gather.delegations.today,
                requester_recent: gather.delegations.requester_recent,
                in_flight: gather.delegations.in_flight,
                tasks_workspace: gather.tasks_workspace,
                tasks_requester: gather.tasks_requester,
            },
            direct_mention,
            task_step: false,
            delegated: false,
            web,
            image_path_ready: team_ai_hermes::ATTACHMENT_WRITE_PATH_READY,
            app_icon_here: self.config.app_icons
                && self.config.picture_road_open()
                && gather.one_to_one,
        }
    }

    /// A marked request for app icon candidates (ADR-0240 D2, #8158): the same ten doors a model's call passes, and the
    /// person's own words as the sentence. Everything that does not pass is one fixed sentence, at once: a person who
    /// asked for pictures is not left waiting behind an answer in words.
    async fn team_ai_icon_request(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        requester: &momo_agent::card_suggest::SuggestionRequester,
        gathered: &Gathered,
        caps: &team_ai_limits::OperatorCaps,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let model = payload.model_or(&self.config.default_model).to_string();
        let trace = TurnTrace {
            model: model.clone(),
            wire: "none",
            requester_member_id: Some(requester.member_id),
            ..TurnTrace::default()
        };
        let door = match &gathered.hermes {
            Some(hermes) => Some((
                hermes,
                self.hermes_door_facts(
                    workspace_id,
                    &gathered.state,
                    caps,
                    requester,
                    hermes,
                    WebSearch::Off,
                )
                .await,
            )),
            None => None,
        };
        let refused = |sentence: &'static str, code: &'static str| {
            self.team_ai_finish(
                job,
                payload,
                run_id,
                Some(sentence.to_string()),
                json!({}),
                None,
                Ending::Refused(code),
                Some(trace.clone()),
            )
        };
        let open = door.as_ref().and_then(|(hermes, facts)| {
            let kinds = facts.judge(false);
            let target = facts.target_member_id()?;
            kinds
                .kinds()
                .contains(&HermesKind::AppIcon)
                .then_some((*hermes, target))
        });
        let Some((hermes, target)) = open else {
            let closed = door
                .as_ref()
                .and_then(|(_, facts)| facts.judge(false).closed());
            if let Some(team_ai_hermes::DoorClosed::Limit(_)) = closed {
                return refused(crate::hosted_door::ICON_LIMIT_SENTENCE, "app_icon_limit").await;
            }
            // A door shut for this person, or for how they wrote it, is not shut for the workspace.
            if !matches!(
                closed,
                Some(
                    team_ai_hermes::DoorClosed::GuestRequester
                        | team_ai_hermes::DoorClosed::DirectMention
                )
            ) {
                self.note_icon_drawing(
                    workspace_id,
                    run_id,
                    momo_agent::drawing::DrawingOutcome::Closed,
                )
                .await;
            }
            return refused(crate::hosted_door::ICON_CLOSED_SENTENCE, "app_icon_closed").await;
        };
        let identity = IdentityContext::from_roster(&gathered.roster, &hermes.workspace_name);
        let verdict = team_ai_request_judge(
            &[HermesKind::AppIcon],
            false,
            &json!({"kind": HermesKind::AppIcon.as_str(), "request": hermes.trigger_body}),
            &hermes.trigger_body,
            &identity,
        );
        let CallVerdict::Accepted { kind, request } = verdict else {
            return refused(crate::hosted_door::ICON_WORDS_SENTENCE, "app_icon_words").await;
        };
        let display_name = hermes
            .pinned
            .iter()
            .find(|pinned| pinned.member_id == target)
            .map(|pinned| pinned.display_name.clone())
            .unwrap_or_default();
        self.team_ai_delegation_begin(
            job,
            payload,
            run_id,
            requester,
            &gathered.candidates,
            delegate::DelegationStart {
                kind,
                request,
                display_name,
            },
            None,
            &trace,
        )
        .await
    }

    /// One transaction: the message (if any), the run's end, the rail's terminal frame, the ledger row (if
    /// tokens were spent and none is written yet) and the end of the job. **Routes nothing** — what
    /// the team AI says does not start another agent. `usage` is what the audit row says.
    #[allow(clippy::too_many_arguments)]
    async fn team_ai_finish(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        body: Option<String>,
        mut props: Value,
        usage: Option<Spend>,
        ending: Ending,
        trace: Option<TurnTrace>,
    ) -> Settlement {
        let workspace_id = job.workspace_id;
        let swap = trace.as_ref().and_then(|trace| trace.model_swap.clone());
        if let (Some(swap), Some(props), Ending::Answered | Ending::Suggested(_)) =
            (swap, props.as_object_mut(), &ending)
        {
            props.insert("model_swap".into(), swap);
        }
        let agent = payload.agent_member_id;
        let channel_id = payload.channel_id;
        let icon_card = props.get(momo_agent::app_icon::PROP_CARD).is_some();
        let spent = self.spend.of(job);
        let claim = job.clone();
        let unasked = listen_turn::heard_by(job, payload).map(|heard| {
            let turn = trace.as_ref();
            (
                heard,
                payload.listen_body_digest.clone(),
                turn.map(|trace| trace.audit_detail(usage, team_ai_quiet::STAYED_QUIET)),
            )
        });
        // B13-I5 + #6543 for a suggestion: the validated suggestion carried into the transaction
        // so the switches are re-read and props go through `command_suggest_props_in_tx`.
        let (succeeded, error_code, outcome, task_end_reason, suggested_card) = match ending {
            Ending::Answered => (
                true,
                None,
                "answered",
                momo_agent::team_ai_task::END_DONE,
                None,
            ),
            Ending::Refused(reason) => (true, None, reason, reason, None),
            Ending::Suggested(card) => (
                true,
                None,
                OUTCOME_SUGGESTED_CARD,
                momo_agent::team_ai_task::END_DONE,
                Some(card),
            ),
            Ending::Closed(code) => (false, Some(code), code, code, None),
        };
        let suggested_command: Option<&'static str> = suggested_card
            .as_ref()
            .map(|card| card.suggestion.command_id());
        // H2-8 / H9-I9: whoever answers to `@claude`, the line says which model on
        // which wire actually spoke (a plain id — no key, no URL).
        let label = trace
            .as_ref()
            .and_then(|trace| answer_model_label(&trace.model, trace.wire));
        let audit_detail = trace
            .as_ref()
            .map(|trace| trace.audit_detail(usage, outcome));
        // What the audit row says instead when the card is refused in the transaction.
        let (refused_audit_detail, fallback_audit_detail) = match suggested_command {
            Some(command) => suggested_card_refusal_audits(trace.as_ref(), usage, command),
            None => (None, None),
        };
        // ADR-0201 증보 v4 P11 (#5370): how the delegation ended — one `team_ai.delegate` row (kind, closed
        // code, ms, the target agent's id; never the request sentence, a result or a picture), the marker's
        // move and the Hermes ledger row, all in the finishing transaction.
        let delegate_settle: Option<delegate::HermesSettlement> = trace
            .as_ref()
            .and_then(|trace| trace.hermes.as_ref())
            .and_then(|hermes| hermes.settle.clone());
        // ADR-0201 증보 v4 P6 (#5372): a delegation that wrote a picture posts its answer **with** the run's
        // picture, in this one transaction; every other ending posts the plain answer it always did.
        let picture_expected = delegate_settle
            .as_ref()
            .is_some_and(|settle| settle.picture_bytes.is_some());
        // Workspace data or web text reached the model in this request — an earlier answer that was found on the web
        // included (CV2, #8097): the answer must not make the server fetch a URL the model was steered into writing.
        let withhold_previews = trace.as_ref().is_some_and(|trace| {
            !trace.tools.is_empty()
                || trace.web_searches > 0
                || trace.carried.searched
                || trace.task_step.is_some()
        });
        // B5 (#4968): the step this request is, and what it did — a task's last step reports its
        // reads like every step before it (the ledger rows are per step, B5-7).
        let task_progress = trace
            .as_ref()
            .and_then(|trace| trace.task_step.map(|step| (step, task::step_counts(trace))));
        // #7788: BOTH audience/membership/archive rechecks AND stored approval floor rechecks
        // MUST use the exact same full, untruncated channel list (never the 32-item audit cap).
        let read_floors: Vec<(Uuid, crate::read_floor::ReadFloorSnapshot)> = trace
            .as_ref()
            .map(|t| t.read_floors.clone())
            .unwrap_or_default();
        let mut read_channels: Vec<Uuid> = trace
            .as_ref()
            .map(|t| t.reads.all_channels().to_vec())
            .unwrap_or_default();
        for &(ch, _) in &read_floors {
            if !read_channels.contains(&ch) {
                read_channels.push(ch);
            }
        }
        let roster_read = trace.as_ref().and_then(|t| t.reads.roster());
        let trace_requester_id: Option<Uuid> = trace.as_ref().and_then(|t| t.requester_member_id);
        let result = with_result_tx(&self.pool, job, move |conn| {
            let label = label.clone();
            let mut audit_detail = audit_detail.clone();
            let refused_audit_detail = refused_audit_detail.clone();
            let fallback_audit_detail = fallback_audit_detail.clone();
            let suggested_card = suggested_card.clone();
            let body = body.clone();
            let props = props.clone();
            let delegate_settle = delegate_settle.clone();
            let read_channels = read_channels.clone();
            let read_floors = read_floors.clone();
            let (claim, spent) = (claim.clone(), spent.clone());
            let unasked = unasked.clone();
            Box::pin(async move {
                let Some(snapshot) = lock_gateway_run_in_tx(conn, workspace_id, run_id).await?
                else {
                    // A run that cannot be called any more (its helper left the room or was
                    // deactivated) keeps no task row: the task ends with it (#5029). A run without
                    // a task has no row, and this is then a no-op.
                    momo_agent::team_ai_task::end_in_tx(
                        conn,
                        workspace_id,
                        run_id,
                        momo_agent::team_ai_task::END_AGENT_GONE,
                    )
                    .await?;
                    end_request_in_tx(conn, &claim, spent.as_ref(), error_code).await?;
                    return Ok(error_code);
                };
                // B5-2: a run with a task row is in task mode — its ledger rows are per step and
                // its row ends with it.
                let task_row =
                    momo_agent::team_ai_task::load_in_tx(conn, workspace_id, run_id).await?;
                let in_task = task_row.is_some();
                // A delegation that was called and that nobody has settled yet (a requester who left, a
                // helper that left, a path that never met Hermes's answer): `end_in_tx` below writes its
                // estimated ledger row; this is what the audit row of that ending names.
                let called_unsettled = task_row
                    .as_ref()
                    .and_then(|row| row.delegation.as_ref())
                    .filter(|mark| mark.state == momo_agent::team_ai_task::DelegationState::Called)
                    .cloned();
                if snapshot.status == RunStatus::Cancelled {
                    if in_task {
                        // B5-8: a stop that lands while a step is finishing ends the task
                        // (idempotent with the route's).
                        momo_agent::team_ai_task::end_in_tx(
                            conn,
                            workspace_id,
                            run_id,
                            momo_agent::team_ai_task::END_CANCELLED,
                        )
                        .await?;
                    }
                    // …and what the request spent before the stop is on the ledger all the same.
                    end_request_in_tx(conn, &claim, spent.as_ref(), error_code).await?;
                    return Ok(error_code);
                }
                // ADR-0241 D6 (#8175): a conversation that takes nothing new ends the request as a stop does.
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
                    end_request_in_tx(conn, &claim, spent.as_ref(), why).await?;
                    return Ok(why);
                }
                // ADR-0217 증보 3 (#8097): nobody called for this answer. Somebody may have written meanwhile, or taken the line
                // back, or turned it off, and then it is not said.
                if let Some((heard, digest, turn)) = unasked {
                    let late = listen_turn::too_late_to_speak_in_tx(
                        conn,
                        heard,
                        run_id,
                        turn,
                        digest.as_deref(),
                    );
                    if let Some(quietly) = late.await? {
                        quietly.write_in_tx(conn, workspace_id).await?;
                        let why = Some(team_ai_quiet::STAYED_QUIET);
                        end_request_in_tx(conn, &claim, spent.as_ref(), why).await?;
                        return Ok(why);
                    }
                }
                // A suggestion is judged against the switches **as they are now**: the bundle that
                // owns the command was on when the request began and may have been switched off
                // while the model thought. Then the person gets the refusal sentence, not the
                // card, and the audit row says `refused_role_off` with the command's id.
                // Otherwise its props are built through the shared tx gate
                // (`command_suggest_props_in_tx`), so any future command with tx-scoped
                // preconditions (such as `appearance.wallpaper`) passes through one gate (#6543).
                let (body, props, succeeded, error_code, task_end_reason) = match suggested_card {
                    Some(card) => {
                        let roles = team_ai::read_roles_in_tx(conn, workspace_id).await?;
                        let props_result = if roles.command_allowed(card.suggestion.command_id()) {
                            Some(
                                momo_workspace_actions::card_suggest::command_suggest_props_in_tx(
                                    conn,
                                    workspace_id,
                                    channel_id,
                                    card.requester_member_id,
                                    agent,
                                    &card.suggestion,
                                )
                                .await?,
                            )
                        } else {
                            None
                        };
                        let resolved = resolve_suggested_card_outcome(
                            body,
                            card.fallback_props,
                            props_result,
                            audit_detail,
                            refused_audit_detail,
                            fallback_audit_detail,
                            succeeded,
                            error_code,
                            task_end_reason,
                        );
                        audit_detail = resolved.audit_detail;
                        (
                            resolved.body,
                            resolved.props,
                            resolved.succeeded,
                            resolved.error_code,
                            resolved.task_end_reason,
                        )
                    }
                    None => (body, props, succeeded, error_code, task_end_reason),
                };
                // #7788 (ADR-0229 D1-5 · D2 R22 · R32 · D3): re-verify right before publishing that
                // the reply channel is still live and every channel read by helper tools still
                // passes both audience/membership/liveness checks and stored channel read approval.
                let mut publish_revoked =
                    momo_messaging::channel_archived_in_tx(conn, channel_id).await?;
                // ADR-0240 D2: an app icon's card goes to a conversation of two and to no other.
                if !publish_revoked && icon_card {
                    publish_revoked =
                        !momo_messaging::is_one_to_one_in_tx(conn, workspace_id, channel_id)
                            .await?;
                }
                // #8022: the workspace's member names belong to no channel above, so a turn that read
                // them asks the room itself again (a guest came in, the 1:1 DM is one no more).
                if !publish_revoked && body.is_some() {
                    publish_revoked = !roster_read_still_allowed_in_tx(
                        conn,
                        workspace_id,
                        agent,
                        trace_requester_id,
                        channel_id,
                        roster_read,
                    )
                    .await?;
                }
                if !publish_revoked && body.is_some() && !read_channels.is_empty() {
                    let requester_ok = match trace_requester_id {
                        Some(req) => {
                            team_ai_tools::verify_read_channels_still_allowed_in_tx(
                                conn,
                                workspace_id,
                                agent,
                                req,
                                channel_id,
                                &read_channels,
                            )
                            .await?
                        }
                        None => false,
                    };
                    if !requester_ok {
                        publish_revoked = true;
                    } else {
                        for &ch in &read_channels {
                            let Some(&(_, initial)) =
                                read_floors.iter().find(|(seen, _)| *seen == ch)
                            else {
                                publish_revoked = true;
                                break;
                            };
                            let current = crate::read_floor::seat_read_floor_snapshot_in_tx(
                                conn,
                                workspace_id,
                                ch,
                                agent,
                                true,
                            )
                            .await?;
                            if crate::read_floor::floor_narrowed(initial, current)
                                || matches!(
                                    current,
                                    crate::read_floor::ReadFloorSnapshot::Checked {
                                        has_live: false,
                                        has_revoked: true,
                                        ..
                                    }
                                )
                            {
                                publish_revoked = true;
                                break;
                            }
                        }
                    }
                }
                let (body, succeeded, error_code, task_end_reason) = if publish_revoked {
                    if let Some(detail) = audit_detail.as_mut() {
                        detail["outcome"] = json!(READ_SCOPE_REVOKED);
                    }
                    (None, false, Some(READ_SCOPE_REVOKED), READ_SCOPE_REVOKED)
                } else {
                    (body, succeeded, error_code, task_end_reason)
                };
                let mut message_id: Option<Uuid> = None;
                // `false` only when the run's picture was written and binding it was refused (the answer then
                // went without it, with the fixed sentence): the delegation's audit row says so.
                let mut picture_posted = true;
                if let Some(text) = body {
                    let props = answer_props(props, run_id, label);
                    // The locked snapshot rechecks the trigger even after reply_in_thread.
                    // The usual send updates thread rollups and unread state with the answer.
                    let answer = NewMessage {
                        channel_id,
                        author_member_id: agent,
                        message_type: MessageType::Text,
                        body: Some(text),
                        props,
                        root_id: snapshot.trigger_root_id,
                        reply_to_id: snapshot.trigger_message_id,
                        client_msg_id: Some(run_id),
                        run_id: Some(run_id),
                        hlc_ts: None,
                        hlc_count: None,
                    };
                    // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요.
                    let answer =
                        momo_messaging::mask_agent_line_in_tx(conn, workspace_id, answer).await?;
                    let sent = if picture_expected {
                        // the pictures are not named here: they are the ones this run's write recorded
                        let posted = crate::agent_picture::send_answer_with_run_pictures_in_tx(
                            conn,
                            workspace_id,
                            answer,
                        )
                        .await?;
                        picture_posted = posted.pictures_bound;
                        posted.sent
                    } else {
                        send_thread_notice_in_tx(conn, workspace_id, answer).await?
                    };
                    message_id = Some(sent.message.id);
                    if withhold_previews {
                        team_ai::withhold_link_previews_in_tx(
                            conn,
                            workspace_id,
                            sent.message.id,
                            agent,
                        )
                        .await?;
                    }
                }
                let output = json!({
                    "schema": "momo.agent_run.output.v0",
                    "source": "team_ai.turn.v0",
                    "message_id": message_id,
                });
                let error =
                    error_code.map(|code| json!({"code": code, "reason": "team ai hand-off"}));
                finish_run_in_tx(conn, run_id, succeeded, &output, error.as_ref()).await?;
                // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx.
                momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id)
                    .await?;
                emit_terminal_agent_status(
                    conn,
                    workspace_id,
                    snapshot.channel_id,
                    snapshot.agent_member_id,
                    run_id,
                    if succeeded {
                        RunStatus::Succeeded
                    } else {
                        RunStatus::Failed
                    },
                )
                .await?;
                // ADR-0201 증보 v4 P4-8 (#5370): the delegation is settled BEFORE the row ends, in the same
                // transaction as the message and the run's end — the marker's move is the compare-and-swap that
                // makes the Hermes ledger row exactly one (a cancel that ended the row first has already
                // settled it, and this finds nothing to move).
                if in_task {
                    if let Some(settle) = &delegate_settle {
                        if let Some(to) = settle.to {
                            let usage = momo_agent::team_ai_task::HermesUsageRow {
                                model: &settle.model,
                                prompt_tokens: settle.prompt_tokens,
                                completion_tokens: settle.completion_tokens,
                                was_estimated: settle.estimated,
                            };
                            let moved = momo_agent::team_ai_task::settle_delegation_in_tx(
                                conn,
                                workspace_id,
                                run_id,
                                to,
                                &usage,
                            )
                            .await?;
                            if moved {
                                delegate::write_delegate_progress(
                                    conn,
                                    workspace_id,
                                    run_id,
                                    agent,
                                    settle,
                                    to,
                                )
                                .await?;
                            }
                        }
                    }
                }
                if in_task {
                    // The step that ends the task reports its activities too. The visible plan is
                    // left as the previous step wrote it: the ledger records what was said, and a
                    // reader does not draw a finished run's plan as in progress (ADR-0200 증보 7 7-7).
                    if let Some((step, counts)) = task_progress {
                        task::record_step_progress(
                            conn,
                            workspace_id,
                            run_id,
                            agent,
                            step,
                            counts,
                            None,
                        )
                        .await?;
                    }
                    // B13-I7: the task ends with the run, and its plan and note go with it.
                    momo_agent::team_ai_task::end_in_tx(
                        conn,
                        workspace_id,
                        run_id,
                        task_end_reason,
                    )
                    .await?;
                }
                // H9-I10: which tools, how many calls and searches, tokens, ms.
                // Never the prompt, a tool result or the answer.
                if let Some(detail) = audit_detail {
                    audit::write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, "team_ai.turn")
                            .by(agent)
                            .run(run_id)
                            .with_schema("momo.team_ai_turn.v1", detail),
                    )
                    .await?;
                }
                if let Some(settle) = &delegate_settle {
                    // the picture was written and could not be bound: the audit row says so (`picture_failed`),
                    // with the bytes that were stored — the person was told by the fixed sentence
                    let code = if picture_posted {
                        settle.code
                    } else {
                        DelegateCode::PictureFailed.as_str()
                    };
                    delegate::write_delegate_audit(
                        conn,
                        workspace_id,
                        run_id,
                        agent,
                        settle.kind,
                        settle.target,
                        code,
                        settle.ms,
                        settle.picture_bytes.unwrap_or(0),
                    )
                    .await?;
                } else if let Some(mark) = &called_unsettled {
                    // The row ended by a path that never met Hermes's answer (the person left, the helper
                    // left, a stop landed with the step): the ledger row is the store's estimate, and the
                    // audit says how it ended in the closed words.
                    if let Some(target) = mark.target {
                        let code = match task_end_reason {
                            momo_agent::team_ai_task::END_REQUESTER_GONE
                            | momo_agent::team_ai_task::END_AGENT_GONE
                            | momo_agent::team_ai_task::END_CANCELLED => DelegateCode::Cancelled,
                            _ => DelegateCode::Failed,
                        };
                        delegate::write_delegate_audit(
                            conn,
                            workspace_id,
                            run_id,
                            agent,
                            delegate::kind_word(&mark.kind),
                            target,
                            code.as_str(),
                            0,
                            0,
                        )
                        .await?;
                    }
                }
                end_request_in_tx(conn, &claim, spent.as_ref(), error_code).await?;
                Ok(error_code)
            })
        })
        .await;
        match result {
            Ok(final_error_code) => {
                self.spend.written(job);
                self.settle_done(job, final_error_code).await;
                Settlement::Answered {
                    delegated: 0,
                    blocked: 0,
                }
            }
            Err(JobTxError::NotMine) => self.job_was_lost(job, run_id),
            Err(JobTxError::Db(error)) => {
                self.settle_retryable(
                    job,
                    &format!("team ai finish failed: {error}"),
                    &crate::personal::neutral_endpoint(),
                )
                .await
            }
        }
    }

    /// [`Self::note_spend`] for a request of the team AI: `spend` is what all of its calls have cost so far,
    /// the estimate of a call that never answered included.
    fn note_request_spend(
        &self,
        job: &ClaimedAgentJob,
        payload: &AgentJobPayload,
        run_id: Uuid,
        spend: Option<Spend>,
        model: &str,
        searches: i32,
    ) {
        self.spend.note(
            job,
            Spent {
                row: Uuid::new_v4(),
                workspace_id: job.workspace_id,
                run_id,
                agent_member_id: payload.agent_member_id,
                channel_id: payload.channel_id,
                report: ledger_report(spend, model, payload),
                model: model.to_string(),
                searches,
            },
        );
    }
}

/// What became of a card the model proposed.
#[derive(Debug, Clone)]
enum Proposed {
    /// Nothing new can be said in the conversation (ADR-0241 D6, #8175): the run and the job are over.
    Silenced,
    /// #8022: the member names the model read may no longer be said there.
    NotAllowedToSay,
    Judged(Result<ProposalOk, ProposalRefusal>),
}

/// The last statements of a transaction that ends a request of the team AI, however it ends: what the request
/// spent, and then its job.
async fn end_request_in_tx(
    conn: &mut PgConnection,
    job: &ClaimedAgentJob,
    spent: Option<&Spent>,
    note: Option<&str>,
) -> Result<(), JobTxError> {
    if let Some(spent) = spent {
        spent.record_in_tx(conn).await?;
    }
    close_claimed_job_in_tx(conn, job, JobEnd::Done, note).await?;
    Ok(())
}

/// What a call that gave no usable answer left on the bill, and the searches it made. One that answered and said
/// nothing (a refusal, or thought up to the limit, #8097) tells; of one that never came back nothing is known, and
/// [`Spend::of`] charges its estimate.
fn left_on_the_bill<E>(
    attempt: &Result<Result<ChatCompletion, ProviderError>, E>,
) -> (Option<ChatUsage>, i32) {
    match attempt {
        Ok(Ok(silent)) => (silent.usage, silent.web_search_requests.max(0)),
        _ => (None, 0),
    }
}

/// Only a deadline means the answer was late. Never carry the provider's explanation into a turn.
fn model_failure<E>(
    attempt: &Result<Result<ChatCompletion, ProviderError>, E>,
    has_image: bool,
    tool_deadline: bool,
) -> FallbackReason {
    match attempt {
        Ok(Err(ProviderError::HttpStatus(401 | 403, _))) => FallbackReason::ProviderAuthFailed,
        Ok(Err(ProviderError::HttpStatus(429, _))) => FallbackReason::ProviderRateLimited,
        _ if has_image && image_was_refused(attempt) => FallbackReason::ImageRefused,
        Err(_)
        | Ok(Err(
            ProviderError::TimedOut(_)
            | ProviderError::CutOff(_)
            | ProviderError::HttpStatus(408, _),
        )) => {
            if tool_deadline {
                FallbackReason::TooLong
            } else {
                FallbackReason::Slow
            }
        }
        _ => FallbackReason::ProviderFailed,
    }
}

/// The HTTP status a model company refused a call with — the number and nothing else: the company's own words
/// may repeat what it was sent.
fn refused_status<E>(attempt: &Result<Result<ChatCompletion, ProviderError>, E>) -> Option<u16> {
    match attempt {
        Ok(Err(ProviderError::HttpStatus(status, _))) => Some(*status),
        _ => None,
    }
}

/// Is this call one for something that is decided from the request alone (ADR-0201 CV6, #8097): a sensitive card, or work for
/// Hermes? Read off the call as the model made it: whether it was on offer and whether it is well-formed is judged when it
/// is asked again.
fn goes_by_the_request_alone(call: &ProviderToolCall) -> bool {
    let is =
        |tool: &str| momo_agent::tools::normalize(&call.name) == momo_agent::tools::normalize(tool);
    is(momo_agent::tools::ASK_HERMES)
        || is(momo_agent::tools::WORKSPACE_ACTION_PROPOSE)
            && call.arguments_json()["actionId"]
                .as_str()
                .is_some_and(momo_agent::team_ai_roles::is_sensitive_action)
}

/// Outcome of resolving a [`SuggestedCard`] inside [`AgentWorker::team_ai_finish`] once the
/// finishing transaction has re-read role switches and (when allowed) run
/// `command_suggest_props_in_tx` (#6570).
struct SuggestedCardResolution {
    body: Option<String>,
    props: Value,
    succeeded: bool,
    error_code: Option<&'static str>,
    task_end_reason: &'static str,
    audit_detail: Option<Value>,
}

/// Audit payloads for the two in-transaction refusal branches of [`Ending::Suggested`]:
/// role bundle switched off while thinking (`refused_role_off`) and shared tx-gate refusal
/// (`could_not_propose`).
fn suggested_card_refusal_audits(
    trace: Option<&TurnTrace>,
    usage: Option<Spend>,
    command_id: &'static str,
) -> (Option<Value>, Option<Value>) {
    let refused_audit_detail = trace.map(|trace| {
        let mut trace = trace.clone();
        trace.suggested_command = None;
        trace.refused_action = Some(command_id);
        trace.audit_detail(usage, OUTCOME_REFUSED_ROLE_OFF)
    });
    let fallback_audit_detail = trace.map(|trace| {
        let mut trace = trace.clone();
        trace.suggested_command = None;
        trace.audit_detail(usage, FallbackReason::CouldNotPropose.as_str())
    });
    (refused_audit_detail, fallback_audit_detail)
}

/// Decide the final message, run outcome, and audit payload for [`Ending::Suggested`] given
/// the finishing transaction's role check and `command_suggest_props_in_tx` result (#6570).
#[allow(clippy::too_many_arguments)]
fn resolve_suggested_card_outcome(
    body: Option<String>,
    fallback_props: Value,
    props_result: Option<Result<Value, momo_agent::SuggestionRefusal>>,
    audit_detail: Option<Value>,
    refused_audit_detail: Option<Value>,
    fallback_audit_detail: Option<Value>,
    succeeded: bool,
    error_code: Option<&'static str>,
    task_end_reason: &'static str,
) -> SuggestedCardResolution {
    match props_result {
        // Role bundle switched off while the model thought.
        None => SuggestedCardResolution {
            body: Some(team_ai::ROLE_OFF_SENTENCE.to_string()),
            props: json!({}),
            succeeded,
            error_code,
            task_end_reason,
            audit_detail: refused_audit_detail,
        },
        // Shared tx gate approved and built the five-key card props.
        Some(Ok(card_props)) => SuggestedCardResolution {
            body,
            props: card_props,
            succeeded,
            error_code,
            task_end_reason,
            audit_detail,
        },
        // Shared tx gate refused a precondition (e.g. attachment provenance):
        // hand off with the fixed sentence, zero suggestion cards, failed run, and
        // `could_not_propose` audit row without `suggested_command`.
        Some(Err(_refusal)) => {
            let reason = FallbackReason::CouldNotPropose;
            SuggestedCardResolution {
                body: Some(reason.body(&fallback_props)),
                props: fallback_props,
                succeeded: false,
                error_code: Some(reason.as_str()),
                task_end_reason: reason.as_str(),
                audit_detail: fallback_audit_detail,
            }
        }
    }
}

/// Tokens a team-AI turn is charged for the daily ceiling.
#[derive(Debug, Clone, Copy)]
struct Spend {
    usage: ChatUsage,
    /// `true` when the provider reported nothing and this is our estimate.
    estimated: bool,
}

impl Spend {
    /// The request's running total across its model calls (one ledger row per
    /// attempt). An estimate anywhere makes the sum an estimate.
    fn add(total: Option<Spend>, next: Spend) -> Option<Spend> {
        Some(match total {
            None => next,
            Some(total) => Spend {
                usage: ChatUsage {
                    prompt_tokens: total
                        .usage
                        .prompt_tokens
                        .saturating_add(next.usage.prompt_tokens),
                    completion_tokens: total
                        .usage
                        .completion_tokens
                        .saturating_add(next.usage.completion_tokens),
                    cached_tokens: total
                        .usage
                        .cached_tokens
                        .saturating_add(next.usage.cached_tokens),
                    reasoning_tokens: total
                        .usage
                        .reasoning_tokens
                        .saturating_add(next.usage.reasoning_tokens),
                },
                estimated: total.estimated || next.estimated,
            },
        })
    }

    /// What this counts for against the day's limit (`team_ai::tokens_used_today_in_tx`).
    fn tokens(self) -> i64 {
        i64::from(self.usage.prompt_tokens) + i64::from(self.usage.completion_tokens)
    }

    /// What the provider reported, or — when it reported nothing (timeout, error,
    /// no `usage` object) — a conservative estimate: ~3 characters per prompt
    /// token plus all the request let it write and think (`ceiling`,
    /// [`output_ceiling`]). Never zero, so the daily ceiling cannot be
    /// walked past by a provider that omits usage.
    fn of(reported: Option<ChatUsage>, prompt_chars: usize, ceiling: i32) -> Spend {
        match reported {
            Some(usage) => Spend {
                usage,
                estimated: false,
            },
            None => Spend {
                usage: ChatUsage {
                    prompt_tokens: i32::try_from(prompt_chars / 3 + 1).unwrap_or(i32::MAX),
                    completion_tokens: ceiling,
                    cached_tokens: 0,
                    reasoning_tokens: 0,
                },
                estimated: true,
            },
        }
    }
}

fn ledger_report(spend: Option<Spend>, model: &str, payload: &AgentJobPayload) -> RunUsageReport {
    RunUsageReport {
        model: Some(model.to_string()),
        effort: payload.effort.clone(),
        prompt_tokens: spend.map(|s| s.usage.prompt_tokens),
        completion_tokens: spend.map(|s| s.usage.completion_tokens),
        cached_tokens: spend.map(|s| s.usage.cached_tokens),
        reasoning_tokens: spend.map(|s| s.usage.reasoning_tokens),
        cost_micro_usd: None,
        was_estimated: Some(spend.map(|s| s.estimated).unwrap_or(true)),
    }
}

/// Did the provider refuse a call **that carried a picture** because of the picture? The wire can carry one
/// (`wire_sees_images`), but the model behind a compatible gateway may not read it, and then the provider
/// answers the image block itself with a 4xx. Only the statuses that mean 「this request, as written, is
/// not acceptable」 count — 400, 413, 415, 422: the same request without the picture had just been accepted
/// (it is the call after the read that failed), so the picture is the difference. A 401/403 (the key),
/// 404 (the model), 408 or 429 (time, rate) or any 5xx says nothing about pictures and stays what it was.
fn image_was_refused<E>(
    attempt: &Result<Result<crate::provider::ChatCompletion, ProviderError>, E>,
) -> bool {
    matches!(
        attempt,
        Ok(Err(ProviderError::HttpStatus(400 | 413 | 415 | 422, _)))
    )
}

/// Time reserved for the answer itself after waiting out a 429.
const ANSWER_ROOM: std::time::Duration = std::time::Duration::from_secs(5);
/// The longest a 429 is waited out, however much time the request has left: its seat is held meanwhile.
const LONGEST_WAIT: std::time::Duration = std::time::Duration::from_secs(40);

/// The wait the provider asked for, if this call ended in one and `left` holds it with room for the answer.
pub(crate) fn wait_that_fits(
    error: &ProviderError,
    left: std::time::Duration,
) -> Option<std::time::Duration> {
    let wait = error.wait_asked()?;
    let fits = left.checked_sub(ANSWER_ROOM)?.min(LONGEST_WAIT);
    (wait <= fits).then_some(wait)
}

fn millis(since: Instant) -> i64 {
    i64::try_from(since.elapsed().as_millis()).unwrap_or(i64::MAX)
}

/// H2-8 / H9-I9: the label an answer carries — which model on which wire actually spoke, a plain id (no
/// key, no URL). `None` when the turn named no model, and the answer then carries no label.
fn answer_model_label(model: &str, wire: &str) -> Option<Value> {
    (!model.is_empty()).then(|| json!({"model": model, "wire": wire}))
}

/// #5600: the props of the helper's answer — what the ending put there, the run, the source (an ending's
/// own is kept) and the label under `team_ai_model`. The core's `parseTeamAiReplyMeta` draws its
/// 「팀 AI · 모델」 chip from exactly this shape; both sides are pinned to one file,
/// `packages/momo-core/src/features/timeline/__fixtures__/team-ai-reply-props.json`.
fn answer_props(props: Value, run_id: Uuid, label: Option<Value>) -> Value {
    let mut props = if props.is_object() { props } else { json!({}) };
    if let Some(object) = props.as_object_mut() {
        object.insert("run_id".into(), json!(run_id));
        object.entry("source").or_insert_with(|| json!("team_ai"));
        if let Some(label) = label {
            object.insert("team_ai_model".into(), label);
        }
    }
    props
}

#[cfg(test)]
mod model_answer_tests {
    use super::*;

    #[test]
    fn only_deadlines_count_as_slow() {
        let failed = |error| model_failure(&Ok::<_, ()>(Err(error)), false, false);
        for status in [500, 502, 503, 504, 599] {
            assert_eq!(
                failed(ProviderError::HttpStatus(status, "ignored".into())),
                FallbackReason::ProviderFailed
            );
        }
        assert_eq!(
            failed(ProviderError::TimedOut(String::new())),
            FallbackReason::Slow
        );
        assert_eq!(
            failed(ProviderError::CutOff(String::new())),
            FallbackReason::Slow
        );
        assert_eq!(
            model_failure(&Err(()), false, true),
            FallbackReason::TooLong
        );
        assert_eq!(
            model_failure(&Ok::<_, ()>(Ok(ChatCompletion::default())), false, false),
            FallbackReason::ProviderFailed
        );
    }

    #[test]
    fn the_responses_wire_reports_the_output_limit() {
        let limit = OutputLimit::default();
        let mut stream = crate::responses::ResponseStream::new();
        let event = json!({"type":"response.incomplete", "response":{
            "status":"incomplete", "incomplete_details":{"reason":"max_output_tokens"},
            "output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"partial"}]}]
        }});
        stream.push_to(format!("data: {event}\n\n").as_bytes(), &limit);
        assert_eq!(stream.finish().unwrap().text, "partial");
        assert!(limit.0.load(Ordering::Relaxed));
    }

    #[test]
    fn only_an_actual_cut_is_marked_and_the_mark_fits() {
        let full = "가".repeat(team_ai::ANSWER_CHARS_MAX);
        assert_eq!(plain_answer(&full, false), full);
        for text in [
            plain_answer(&format!("{full}나"), false),
            plain_answer(&full, true),
        ] {
            assert!(text.ends_with("[응답이 끊김]"));
            assert_eq!(text.chars().count(), team_ai::ANSWER_CHARS_MAX);
        }
    }
}

#[cfg(test)]
mod request_alone_tests_8097 {
    use super::*;

    /// ADR-0201 CV6: every sensitive card and the hand-over, however a wire spells the tool, and also when the call is not
    /// well-formed. No other card, no other tool.
    #[test]
    fn a_sensitive_card_and_the_hand_over_go_by_the_request_alone() {
        let alone = |name: &str, arguments: &str| {
            goes_by_the_request_alone(&ProviderToolCall {
                id: "call".to_string(),
                name: name.to_string(),
                arguments: arguments.to_string(),
            })
        };
        let card = |id: &str| json!({"actionId": id, "args": {}}).to_string();
        for id in momo_agent::team_ai_roles::SENSITIVE_ACTION_IDS {
            assert!(alone("workspace_action_propose", &card(id)), "{id}");
            assert!(alone("Workspace-Action-Propose", &card(id)), "{id}");
        }
        for arguments in ["{\"kind\": \"image\"}", "", "{"] {
            assert!(alone("ask-hermes", arguments), "{arguments:?}");
        }
        for (name, arguments) in [
            ("workspace_action_propose", card("channel.create")),
            ("workspace_action_propose", "{".to_string()),
            ("card_suggest", card("invite.create")),
            ("read_channel", String::new()),
        ] {
            assert!(!alone(name, &arguments), "{name} {arguments}");
        }
    }
}

#[cfg(test)]
mod profile_tests_4791 {
    use super::*;

    /// #8097: the request has a minute and a half; a 429 is not waited for that long, and never into the time the answer
    /// itself needs.
    #[test]
    fn a_429_is_waited_out_for_forty_seconds_at_most() {
        use std::time::Duration;
        let whole = team_ai::TOOL_PATH_DEADLINE_SECS;
        for (asked, left, waits) in [
            (40, whole, true),
            (41, whole, false),
            (60, whole, false),
            (15, 20, true),
            (16, 20, false),
        ] {
            let refused = crate::provider::StatusAnswer {
                text: String::new(),
                retry_after: Some(Duration::from_secs(asked)),
            };
            let refused = ProviderError::HttpStatus(429, refused);
            let wait = wait_that_fits(&refused, Duration::from_secs(left));
            assert_eq!(wait.is_some(), waits, "{asked} s of the {left} left");
        }
    }

    /// #4970 review L4: only a 4xx that says 「this request, as written, is not acceptable」 is the
    /// picture's doing; the key, the model, time, rate and the provider's own faults are not.
    #[test]
    fn only_a_refusal_of_the_request_itself_counts_as_the_model_not_reading_pictures() {
        use crate::provider::ChatCompletion;
        type Attempt = Result<Result<ChatCompletion, ProviderError>, ()>;
        let refused = |status: u16| -> Attempt {
            Ok(Err(ProviderError::HttpStatus(status, "no images".into())))
        };
        for status in [400, 413, 415, 422] {
            assert!(image_was_refused(&refused(status)), "{status}");
        }
        for status in [401, 403, 404, 408, 429, 500, 502, 503] {
            assert!(!image_was_refused(&refused(status)), "{status}");
        }
        let unreachable: Attempt = Ok(Err(ProviderError::Unreachable("down".into())));
        assert!(!image_was_refused(&unreachable));
        let timed_out: Attempt = Err(());
        assert!(!image_was_refused(&timed_out));
        let answered: Attempt = Ok(Ok(ChatCompletion {
            text: "ok".into(),
            usage: None,
            tool_calls: Vec::new(),
            web_search_requests: 0,
        }));
        assert!(!image_was_refused(&answered));
    }
}

/// #5600: the helper's answer props and the core's chip parser read one file.
#[cfg(test)]
mod answer_props_tests_5600 {
    use super::*;

    /// The server half of the shared fixture; the core half is
    /// `packages/momo-core/src/features/timeline/teamAiReply.test.ts`, which draws the chip from the
    /// same `props`.
    const SHARED: &str = include_str!(
        "../../../../packages/momo-core/src/features/timeline/__fixtures__/team-ai-reply-props.json"
    );

    #[test]
    fn the_answer_props_are_the_shared_fixture() {
        let fixture: Value = serde_json::from_str(SHARED).expect("the shared fixture is JSON");
        let model = fixture["trace"]["model"].as_str().expect("trace.model");
        let run_id: Uuid = fixture["run_id"]
            .as_str()
            .and_then(|id| id.parse().ok())
            .expect("run_id");
        // The fixture's wire is one the worker really speaks, read off the enum, not typed again.
        let wire = ProviderWire::AnthropicMessages.as_str();
        assert_eq!(fixture["trace"]["wire"], json!(wire));
        let props = answer_props(json!({}), run_id, answer_model_label(model, wire));
        assert_eq!(
            props, fixture["props"],
            "the server's answer props drifted from the core's fixture"
        );
    }

    #[test]
    fn no_model_no_label_and_an_endings_own_keys_stay() {
        assert_eq!(answer_model_label("", "chat_completions"), None);
        let run_id = Uuid::from_u128(0x56a0);
        // A delegation's chip key and an ending's own source are kept; nothing is labelled without a model.
        assert_eq!(
            answer_props(
                json!({"source": "kept", "team_ai_delegated": []}),
                run_id,
                None
            ),
            json!({"source": "kept", "team_ai_delegated": [], "run_id": run_id})
        );
        // Not an object (a refusal's `{}` is one; anything else is replaced).
        assert_eq!(
            answer_props(
                json!(null),
                run_id,
                answer_model_label("gpt-4o", "responses")
            ),
            json!({
                "run_id": run_id,
                "source": "team_ai",
                "team_ai_model": {"model": "gpt-4o", "wire": "responses"},
            })
        );
    }
}

/// #5873: the largest `team_ai.turn` row a turn can write is bounded — the whole row, not only the
/// `reads` value. The reads are capped (six calls, 32 channel ids), tool names come from a closed
/// list and the model label is a short name.
#[cfg(test)]
mod audit_row_size_tests_5873 {
    use super::*;
    use momo_workspace_actions::team_ai_tools::{ReadAudit, AUDIT_READ_CHANNELS_MAX};

    /// The most the whole row may weigh. The test below measures the biggest row there can be and
    /// must stay under it; a new key that grows the row past it is a decision, not an accident.
    const AUDIT_ROW_BYTES_MAX: usize = 2_600;

    #[test]
    fn the_biggest_turn_row_stays_under_its_bound() {
        let mut reads = ReadAudit::default();
        let ids: Vec<Uuid> = (0..(AUDIT_READ_CHANNELS_MAX as u128 + 8))
            .map(|n| Uuid::from_u128(u128::MAX - n))
            .collect();
        reads.record(&ToolOutcome::Data("x".into()), &ids);
        for _ in 0..3 {
            reads.record(&ToolOutcome::NotFound, &[]);
            reads.record(&ToolOutcome::NotVisibleHere, &[]);
        }
        let trace = TurnTrace {
            model: "m".repeat(120),
            wire: "anthropic_messages",
            tools: (0..team_ai::MAX_TOOL_CALLS)
                .map(|_| team_ai_tools::TOOL_READ_ATTACHMENT.to_string())
                .collect(),
            tool_codes: vec!["invalid_arguments"; team_ai::MAX_TOOL_CALLS],
            reads,
            model_calls: i32::MAX,
            web_searches: i32::MAX,
            latency_ms: i64::MAX,
            refused_action: Some("workspace.settings.update.longest-known-id"),
            task_step: Some(i32::MAX),
            suggested_command: Some("work.request.open"),
            hermes: Some(HermesTrace {
                offered: vec!["image", "web_search"],
                results: vec!["invalid_arguments"; 8],
                settle: None,
            }),
            carried: conversation::Carried::the_most(),
            requester_member_id: None,
            read_floors: Vec::new(),
            model_swap: None,
        };
        let spend = Spend {
            usage: ChatUsage {
                prompt_tokens: i32::MAX,
                completion_tokens: i32::MAX,
                ..ChatUsage::default()
            },
            estimated: true,
        };
        let row = trace
            .audit_detail(Some(spend), "refused_after_read")
            .to_string();
        assert!(
            row.len() <= AUDIT_ROW_BYTES_MAX,
            "the biggest team_ai.turn row is {} bytes",
            row.len()
        );
        assert!(
            row.contains("\"truncated\":true"),
            "anti-vacuity: the cap was reached"
        );
    }
}

/// #6570: team AI helper door's tx-gate refusal branch (`command_suggest_props_in_tx` returning
/// `Err(...)` inside `team_ai_finish`): hand-off sentence, zero suggestion cards, failed run, and
/// `could_not_propose` audit row without `suggested_command` — plus role-off and accepted controls.
#[cfg(test)]
mod suggested_card_gate_tests_6570 {
    use super::*;
    use momo_agent::SuggestionRefusal;
    use momo_workspace_actions::team_ai_tools::ReadAudit;

    fn sample_trace(command_id: &'static str) -> TurnTrace {
        TurnTrace {
            model: "test-model".to_string(),
            wire: ProviderWire::AnthropicMessages.as_str(),
            tools: Vec::new(),
            tool_codes: Vec::new(),
            reads: ReadAudit::default(),
            model_calls: 1,
            web_searches: 0,
            latency_ms: 42,
            refused_action: None,
            task_step: None,
            suggested_command: Some(command_id),
            hermes: None,
            carried: conversation::Carried::default(),
            requester_member_id: None,
            read_floors: Vec::new(),
            model_swap: None,
        }
    }

    #[test]
    fn suggested_card_tx_gate_refusal_hands_off_with_zero_cards_failed_run_and_audit_row() {
        let agent = Uuid::from_u128(0x6570_0001);
        let requester = Uuid::from_u128(0x6570_0002);
        let trigger = Uuid::from_u128(0x6570_0003);
        let run_id = Uuid::from_u128(0x6570_0004);
        let candidate = Uuid::from_u128(0x6570_0005);
        let command_id = momo_agent::card_suggest::COMMAND_APPEARANCE_WALLPAPER;
        let card_body = "이 그림을 배경화면으로 바꿔 볼까요?";
        let fallback_props = team_ai::fallback_props(
            FallbackReason::CouldNotPropose,
            agent,
            requester,
            Some(trigger),
            &[(candidate, "helper-2".to_string(), "보조 봇".to_string())],
        );
        let trace = sample_trace(command_id);
        let spend = Some(Spend {
            usage: ChatUsage {
                prompt_tokens: 12,
                completion_tokens: 8,
                ..ChatUsage::default()
            },
            estimated: false,
        });
        let accepted_audit = Some(trace.audit_detail(spend, OUTCOME_SUGGESTED_CARD));
        let (refused_audit, fallback_audit) =
            suggested_card_refusal_audits(Some(&trace), spend, command_id);

        // Negative controls: both `SuggestionRefusal` variants from `command_suggest_props_in_tx`
        // produce the hand-off sentence, zero suggestion cards, a failed run, and the
        // `could_not_propose` audit row with `suggested_command` cleared.
        for refusal in [
            SuggestionRefusal::InvalidArguments,
            SuggestionRefusal::NoHumanRequester,
        ] {
            let resolved = resolve_suggested_card_outcome(
                Some(card_body.to_string()),
                fallback_props.clone(),
                Some(Err(refusal)),
                accepted_audit.clone(),
                refused_audit.clone(),
                fallback_audit.clone(),
                true,
                None,
                momo_agent::team_ai_task::END_DONE,
            );
            assert_eq!(
                resolved.body.as_deref(),
                Some("그 요청은 카드로 만들지 못했어요. 이름이나 채널을 다시 확인하거나, 다른 에이전트에게 맡길 수 있어요."),
                "{refusal:?}: must post the hand-off sentence"
            );
            assert_eq!(
                resolved.props, fallback_props,
                "{refusal:?}: must carry fallback hand-off props"
            );
            assert!(
                resolved.props.get("momo.command_suggest").is_none(),
                "{refusal:?}: zero suggestion cards"
            );
            let final_props = answer_props(
                resolved.props,
                run_id,
                answer_model_label(&trace.model, trace.wire),
            );
            assert!(
                final_props.get("momo.command_suggest").is_none(),
                "{refusal:?}: answer_props must not carry a suggestion card"
            );
            assert_eq!(final_props["source"], json!("team_ai_fallback"));
            assert_eq!(final_props["reason"], json!("could_not_propose"));
            assert_eq!(final_props["run_id"], json!(run_id));
            assert!(!resolved.succeeded, "{refusal:?}: run must end failed");
            assert_eq!(
                resolved.error_code,
                Some("could_not_propose"),
                "{refusal:?}: run error code must be could_not_propose"
            );
            assert_eq!(
                resolved.task_end_reason, "could_not_propose",
                "{refusal:?}: task end reason must be could_not_propose"
            );
            let audit = resolved
                .audit_detail
                .expect("audit detail must be recorded on tx-gate refusal");
            assert_eq!(audit["outcome"], json!("could_not_propose"));
            assert!(
                audit.get("suggested_command").is_none(),
                "refused suggestion must clear suggested_command: {audit}"
            );
            assert!(
                audit.get("refused_action").is_none(),
                "tx-gate refusal is not a role-off refusal: {audit}"
            );
            assert!(
                !audit.to_string().contains(card_body),
                "audit row must never leak card body text"
            );
        }

        // Role-off refusal control: role-off sentence, empty props (0 cards), succeeded run,
        // `refused_role_off` audit row naming `refused_action`.
        let role_off = resolve_suggested_card_outcome(
            Some(card_body.to_string()),
            fallback_props.clone(),
            None,
            accepted_audit.clone(),
            refused_audit.clone(),
            fallback_audit.clone(),
            true,
            None,
            momo_agent::team_ai_task::END_DONE,
        );
        assert_eq!(role_off.body.as_deref(), Some(team_ai::ROLE_OFF_SENTENCE));
        assert_eq!(role_off.props, json!({}));
        assert!(role_off.succeeded);
        assert_eq!(role_off.error_code, None);
        let role_off_audit = role_off.audit_detail.expect("role-off audit");
        assert_eq!(role_off_audit["outcome"], json!(OUTCOME_REFUSED_ROLE_OFF));
        assert_eq!(role_off_audit["refused_action"], json!(command_id));
        assert!(role_off_audit.get("suggested_command").is_none());

        // Positive control: approved props keep the card body, card props, succeeded run, and
        // `suggested_card` audit row with `suggested_command`.
        let approved_props = json!({"momo.command_suggest": {"v": 1, "command_id": command_id}});
        let accepted = resolve_suggested_card_outcome(
            Some(card_body.to_string()),
            fallback_props,
            Some(Ok(approved_props.clone())),
            accepted_audit,
            refused_audit,
            fallback_audit,
            true,
            None,
            momo_agent::team_ai_task::END_DONE,
        );
        assert_eq!(accepted.body.as_deref(), Some(card_body));
        assert_eq!(accepted.props, approved_props);
        assert!(accepted.succeeded);
        assert_eq!(accepted.error_code, None);
        assert_eq!(accepted.task_end_reason, momo_agent::team_ai_task::END_DONE);
        let ok_audit = accepted.audit_detail.expect("accepted audit");
        assert_eq!(ok_audit["outcome"], json!(OUTCOME_SUGGESTED_CARD));
        assert_eq!(ok_audit["suggested_command"], json!(command_id));
    }

    /// #6570: end-to-end PostgreSQL proof of `team_ai_finish`'s tx-gate refusal branch (and
    /// matching positive control) directly against `Ending::Suggested`.
    ///
    /// * Negative control: `Ending::Suggested` carrying a validated `appearance.wallpaper` card
    ///   pointing at an unowned/missing `attachment:<uuid>` is refused by the real
    ///   `command_suggest_props_in_tx` inside `team_ai_finish` — writing the hand-off sentence,
    ///   0 `momo.command_suggest` cards, a `failed` run (`error.code = "could_not_propose"`), and
    ///   a `team_ai.turn` audit row with `outcome = "could_not_propose"` and no `suggested_command`.
    /// * Positive control: the same `team_ai_finish` path with the requester's own completed PNG
    ///   attachment in the same channel writes 1 suggestion card, a `succeeded` run, and a
    ///   `team_ai.turn` audit row with `outcome = "suggested_card"`.
    #[tokio::test]
    #[ignore = "requires an isolated PostgreSQL 18"]
    async fn team_ai_finish_tx_gate_refusal_writes_handoff_no_card_failed_run_and_audit_pg() {
        use crate::WorkerConfig;
        use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
        use momo_messaging::send_message_in_tx;
        use momo_outbox::{emit_outbox, OutboxKind};
        use momo_test_support::{
            database_url, ensure_schema_and_roles, momo_worker_pool, superuser_pool,
        };
        use std::sync::Arc;

        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let pool = momo_worker_pool().await;
        let workspace_id = Uuid::new_v4();
        let owner_id = Uuid::new_v4();
        let requester_id = Uuid::new_v4();
        let channel_id = Uuid::new_v4();
        let channel_name = format!("c6570-{}", &channel_id.simple().to_string()[..8]);

        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(workspace_id)
            .bind(workspace_id.to_string())
            .execute(&su)
            .await
            .expect("workspace");
        for (id, display, role) in [
            (owner_id, "관리자", "owner"),
            (requester_id, "구성원", "member"),
        ] {
            sqlx::query(
                "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
                 VALUES ($1, $2, 'human'::member_kind, 'active', $3, $4)",
            )
            .bind(id)
            .bind(workspace_id)
            .bind(display)
            .bind(format!("h{}", &id.simple().to_string()[..8]))
            .execute(&su)
            .await
            .expect("member");
            sqlx::query(
                "INSERT INTO workspace_membership (workspace_id, member_id, role) \
                 VALUES ($1, $2, $3::membership_role)",
            )
            .bind(workspace_id)
            .bind(id)
            .bind(role)
            .execute(&su)
            .await
            .expect("workspace_membership");
        }
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)",
        )
        .bind(channel_id)
        .bind(workspace_id)
        .bind(&channel_name)
        .execute(&su)
        .await
        .expect("channel");
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)",
        )
        .bind(channel_id)
        .bind(workspace_id)
        .execute(&su)
        .await
        .expect("channel_seq");

        let agent_id = with_tenant_tx(&su, workspace_id, move |conn| {
            Box::pin(async move { team_ai::enable_in_tx(conn, workspace_id, owner_id).await })
        })
        .await
        .expect("enable team AI");
        for member in [owner_id, requester_id, agent_id] {
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
            )
            .bind(workspace_id)
            .bind(channel_id)
            .bind(member)
            .execute(&su)
            .await
            .expect("membership");
        }

        let worker = AgentWorker::new(
            pool.clone(),
            Arc::new(crate::provider::MockChatProvider::echo()),
            WorkerConfig::for_target(database_url()),
        );

        let seed_run_and_job = |prompt_text: &'static str| {
            let pool = pool.clone();
            async move {
                with_tenant_tx(&pool, workspace_id, move |conn| {
                    Box::pin(async move {
                        let trigger = send_message_in_tx(
                            conn,
                            workspace_id,
                            NewMessage::text(channel_id, requester_id, prompt_text.to_string()),
                        )
                        .await?;
                        let created = create_agent_run_in_tx(
                            conn,
                            workspace_id,
                            NewAgentRun {
                                channel_id,
                                trigger: RunTrigger::Mention {
                                    message_id: trigger.message.id,
                                    agent_member_id: agent_id,
                                },
                                parent_run_id: None,
                                max_steps: 50,
                                depth: 0,
                                input: json!({
                                    "schema": "momo.agent_run.input.v0",
                                    "surface": "mention",
                                    "prompt": prompt_text,
                                    "depth": 0,
                                }),
                            },
                        )
                        .await?;
                        let payload_json = json!({
                            "run_id": created.id,
                            "agent_member_id": agent_id,
                            "channel_id": channel_id,
                            "author_member_id": requester_id,
                            "trigger_message_id": trigger.message.id,
                            "trigger_message_seq": trigger.message.seq,
                            "model": "test-model",
                            "prompt": prompt_text,
                        });
                        let job_id = emit_outbox(
                            &mut *conn,
                            workspace_id,
                            OutboxKind::AgentJob,
                            "publish",
                            &payload_json,
                            Some(agent_id),
                        )
                        .await
                        .map_err(DbError::from)?;
                        let payload: AgentJobPayload = serde_json::from_value(payload_json.clone())
                            .expect("valid AgentJobPayload");
                        let job = ClaimedAgentJob {
                            id: job_id,
                            workspace_id,
                            attempts: 1,
                            method: "publish".to_string(),
                            payload: payload_json.to_string(),
                            partition_key: Some(agent_id),
                            lease_id: Uuid::new_v4(),
                            lease_expires_at: chrono::Utc::now() + chrono::Duration::seconds(60),
                            created_at: chrono::Utc::now(),
                            taken_over: false,
                        };
                        // the row as a claim leaves it: only its holder may end it
                        sqlx::query(
                            "UPDATE outbox SET status = 'processing', attempts = 1, \
                                    lease_owner = $2, lease_acquired_at = now(), lease_expires_at = $3 \
                              WHERE id = $1",
                        )
                        .bind(job.id)
                        .bind(job.lease_id)
                        .bind(job.lease_expires_at)
                        .execute(&mut *conn)
                        .await?;
                        Ok((trigger.message.id, created.id, job, payload))
                    })
                })
                .await
                .expect("seed run and outbox job")
            }
        };

        // ---- Negative control: missing/foreign attachment refused by command_suggest_props_in_tx
        let (bad_trigger, bad_run, bad_job, bad_payload) =
            seed_run_and_job("@oort-helper 남의 사진으로 배경 바꿔 줘").await;
        let missing_att = Uuid::new_v4();
        let bad_card_body = "이 그림을 배경화면으로 바꿔 볼까요?";
        let bad_suggestion = momo_agent::validate_suggestion(
            &json!({
                "commandId": momo_agent::card_suggest::COMMAND_APPEARANCE_WALLPAPER,
                "args": {"wallpaper": format!("attachment:{missing_att}")},
                "body": bad_card_body,
            }),
            &[],
        )
        .expect("syntactically valid wallpaper suggestion");
        let fallback_props = team_ai::fallback_props(
            FallbackReason::CouldNotPropose,
            agent_id,
            requester_id,
            Some(bad_trigger),
            &[],
        );
        worker
            .team_ai_finish(
                &bad_job,
                &bad_payload,
                bad_run,
                Some(bad_card_body.to_string()),
                json!({}),
                None,
                Ending::Suggested(Box::new(SuggestedCard {
                    suggestion: bad_suggestion,
                    requester_member_id: requester_id,
                    fallback_props,
                })),
                Some(sample_trace(
                    momo_agent::card_suggest::COMMAND_APPEARANCE_WALLPAPER,
                )),
            )
            .await;

        let card_count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id = $1 AND props ? 'momo.command_suggest'",
        )
        .bind(workspace_id)
        .fetch_one(&su)
        .await
        .expect("count cards");
        assert_eq!(card_count, 0, "tx-gate refusal must post zero cards");

        let (posted_body, posted_props): (String, Value) = sqlx::query_as(
            "SELECT body, props FROM message WHERE workspace_id = $1 AND run_id = $2",
        )
        .bind(workspace_id)
        .bind(bad_run)
        .fetch_one(&su)
        .await
        .expect("hand-off message");
        assert_eq!(posted_body, FallbackReason::CouldNotPropose.sentence());
        assert!(posted_props.get("momo.command_suggest").is_none());
        assert_eq!(posted_props["source"], json!("team_ai_fallback"));
        assert_eq!(posted_props["reason"], json!("could_not_propose"));

        let (run_status, run_error): (String, Option<Value>) = sqlx::query_as(
            "SELECT status::text, error FROM agent_run WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(bad_run)
        .fetch_one(&su)
        .await
        .expect("run row");
        assert_eq!(run_status, "failed");
        assert_eq!(
            run_error.as_ref().and_then(|e| e.get("code")),
            Some(&json!("could_not_propose")),
            "run error: {run_error:?}"
        );

        let audit: Value = sqlx::query_scalar(
            "SELECT detail FROM audit_log \
              WHERE workspace_id = $1 AND run_id = $2 AND action = 'team_ai.turn'",
        )
        .bind(workspace_id)
        .bind(bad_run)
        .fetch_one(&su)
        .await
        .expect("team_ai.turn audit row");
        assert_eq!(audit["outcome"], json!("could_not_propose"));
        assert!(audit.get("suggested_command").is_none(), "{audit}");
        assert!(audit.get("refused_action").is_none(), "{audit}");

        // ---- Positive control: requester's own completed PNG in the same channel succeeds
        let (ok_trigger, ok_run, ok_job, ok_payload) =
            seed_run_and_job("@oort-helper 내 사진으로 배경 바꿔 줘").await;
        let ok_att: Uuid = sqlx::query_scalar(
            "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, \
                drive_file_id, name, mime, size_bytes, status) \
             VALUES ($1,$2,$3,$4,'drive-6570-ok-png','ok.png','image/png',70,'complete') RETURNING id",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .bind(requester_id)
        .bind(ok_trigger)
        .fetch_one(&su)
        .await
        .expect("seed requester png");
        let ok_card_body = "올리신 그림을 배경으로 바꿔 볼까요?";
        let ok_suggestion = momo_agent::validate_suggestion(
            &json!({
                "commandId": momo_agent::card_suggest::COMMAND_APPEARANCE_WALLPAPER,
                "args": {"wallpaper": format!("attachment:{ok_att}")},
                "body": ok_card_body,
            }),
            &[],
        )
        .expect("valid wallpaper suggestion");
        let ok_fallback = team_ai::fallback_props(
            FallbackReason::CouldNotPropose,
            agent_id,
            requester_id,
            Some(ok_trigger),
            &[],
        );
        worker
            .team_ai_finish(
                &ok_job,
                &ok_payload,
                ok_run,
                Some(ok_card_body.to_string()),
                json!({}),
                None,
                Ending::Suggested(Box::new(SuggestedCard {
                    suggestion: ok_suggestion,
                    requester_member_id: requester_id,
                    fallback_props: ok_fallback,
                })),
                Some(sample_trace(
                    momo_agent::card_suggest::COMMAND_APPEARANCE_WALLPAPER,
                )),
            )
            .await;

        let card_count_after: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id = $1 AND props ? 'momo.command_suggest'",
        )
        .bind(workspace_id)
        .fetch_one(&su)
        .await
        .expect("count cards after positive");
        assert_eq!(card_count_after, 1, "positive control must post one card");

        let (ok_body, ok_props): (String, Value) = sqlx::query_as(
            "SELECT body, props FROM message WHERE workspace_id = $1 AND run_id = $2",
        )
        .bind(workspace_id)
        .bind(ok_run)
        .fetch_one(&su)
        .await
        .expect("positive card message");
        assert_eq!(ok_body, ok_card_body);
        assert_eq!(
            ok_props["momo.command_suggest"]["command_id"],
            json!("appearance.wallpaper")
        );
        assert_eq!(
            ok_props["momo.command_suggest"]["args"],
            json!({"wallpaper": format!("attachment:{ok_att}")})
        );
        assert_eq!(
            ok_props["momo.command_suggest"]["for_member_id"],
            json!(requester_id.to_string())
        );

        let (ok_status, ok_error): (String, Option<Value>) = sqlx::query_as(
            "SELECT status::text, error FROM agent_run WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(ok_run)
        .fetch_one(&su)
        .await
        .expect("positive run row");
        assert_eq!(ok_status, "succeeded");
        assert_eq!(ok_error, None);

        let ok_audit: Value = sqlx::query_scalar(
            "SELECT detail FROM audit_log \
              WHERE workspace_id = $1 AND run_id = $2 AND action = 'team_ai.turn'",
        )
        .bind(workspace_id)
        .bind(ok_run)
        .fetch_one(&su)
        .await
        .expect("positive team_ai.turn audit row");
        assert_eq!(ok_audit["outcome"], json!(OUTCOME_SUGGESTED_CARD));
        assert_eq!(ok_audit["suggested_command"], json!("appearance.wallpaper"));
    }
}
