//! Mention → agent run, inside the send transaction (B5.2).
//!
//! Swift `MessageRoutes.routeAgentMentions` (:1441-1509) and `enqueueMentionJob`
//! (:1950-2154), composed here rather than in a domain crate for the reason
//! [`crate::routes::agent_runs`] composes the *work* trigger here: one run needs
//! four owners' statements — `agent_run` (`momo-agent`), the outbox row
//! (`momo-outbox`), the paused-agent message (`momo-messaging`) and `audit_log`
//! (`momo-db`) — and each of those crates deliberately owns only its own. This
//! module owns **no SQL**; it owns the order.
//!
//! ## Why it runs where it runs
//!
//! [`route_agent_mentions_in_tx`] is called by [`crate::routes::messages::send`]
//! **after** `send_message_with_mentions_in_tx` returns and **inside the same
//! transaction** — which is exactly Swift's position (:284-296, after the
//! broadcast INSERT, before the response). Three consequences, all load-bearing:
//!
//! * the run has a `trigger_message_id` that already exists, and a
//!   `trigger_message_seq` that is final;
//! * B1.2's mention pass has already written `props.mention_member_ids`, so the
//!   badge a human sees and the run an agent gets describe the same decision —
//!   they cannot disagree, because a rollback takes both;
//! * a retried send **never reaches here**: `SentMessage::deduped` is the
//!   message-level idempotency answer, and Swift's `if didInsert` guard is the
//!   same one. Together with the `mention:<message>:<agent>` run key that is two
//!   independent reasons one utterance produces at most one run.
//!
//! ## B5.3a — the request tier
//!
//! `routes::messages` now **serves** `routing { model?, effort? }`, so the
//! resolution here is the full ADR-0134 D3 chain rather than the agent tier
//! alone. Two consequences show up in this file's shape:
//!
//! * routing is resolved **after** eligibility (channel membership → paused),
//!   which is Swift's order (:1976-1986). A paused agent answers with its system
//!   line even when the same send carried an impossible model: the operator's
//!   pause is the more informative fact, and it is not the sender's fault.
//! * a violated request tier is a **rejection, not a failure**: it leaves through
//!   the caller's error channel so the send transaction rolls back, message and
//!   all. Swift gets that by throwing inside the transaction closure and says why
//!   — "the message the user just chose a bad model for is not silently delivered
//!   with a different one".
//!
//! ## B13 — the 1:1 DM rule (QA H7)
//!
//! A human alone in a DM with one agent no longer has to type `@handle`: in that
//! room there is nobody else the utterance could be for. The rule itself is
//! `momo_agent::dm`'s; this module composes it, and it composes it as a **union
//! with the explicit mentions** — see [`addressed_agents`], which is where the
//! "an `@mention` typed inside that DM is still one run" property lives.
//!
//! **Nothing about the safety posture moves.** A DM-addressed agent reaches
//! every gate below on exactly the path a named one takes; the two differ only
//! in *how the agent got onto the list*:
//!
//! | property | why the DM path cannot get around it |
//! |---|---|
//! | a paused agent stays silent | the `agent.paused` branch sits before the run and the DM rule does not touch it — same system line, still no run |
//! | G1/G2/G3, `a2a_depth`, the chain budget | those guard **agent-authored** delegation inside `momo-agent-worker`, and the DM rule refuses a non-human author outright (`DmAddressing::AuthorIsNotHuman`). What it produces is a human-triggered `depth = 0` run — the same thing an `@mention` has always produced |
//! | idempotency | the run key is still `mention:<message>:<agent>`, and the send's own `SentMessage::deduped` guard is upstream of this function |
//! | single write path, RLS FORCE, agent = member | untouched; this module still owns no SQL |
//!
//! The author gate is the load-bearing one, and it is deliberately doubled
//! (credential **and** roster). Two agents auto-answering each other in a DM
//! would be an unbounded loop in the one room where no A2A gate is watching —
//! the same danger that makes this module refuse agent-authored mentions with
//! `a2a_source_run_unavailable` below.
//!
//! ## ADR-0162 증보 5 W1~W3 — the thread-reply wake (#3851)
//!
//! A person's reply that addresses **no** agent, in a thread an agent opened,
//! wakes that agent ([`wake_thread_opener_in_tx`]). It is not a second router:
//! it is the "nobody was addressed" exit of this one, it passes the same
//! [`delivery_gate`] a mention passes, and it writes its turn through the same
//! [`enqueue_turn_in_tx`]. Three things differ, each on purpose:
//!
//! | | mention | wake |
//! |---|---|---|
//! | refusal | audit + a sentence in the timeline | audit only — nobody called the agent |
//! | run key / label | `mention:` / `mention`·`dm_implicit` | `thread_reply:` / `thread_reply` |
//! | a second reply before pickup | its own run | joins the waiting run (W2 합치기) |
//!
//! ## ADR-0217 증보 2026-12-28 — going on without an `@` (#8097)
//!
//! Where at most two people sit in a DM with an agent, a message that calls the agent by name, quotes it or goes
//! on from its answer is said to that agent. [`follow`] asks that at the same exit, before the thread-reply wake,
//! and refuses as silently as that one.
//!
//! ## What is deliberately not ported (see the PR body)
//!
//! * **The Context Packet** (`context_packet_id` / `memory_refs`) — the memory
//!   plane is not on this server, and the B5.1 worker consumes neither.
//!   `tool_grants` is NOT that projection: it is the ADR-0113 증보 2 E5 app-grant
//!   evidence, written only for an agent with apps attached (#3945).
//! * **A2A causality.** An agent-authored mention needs the source run
//!   (`agent_run.input`'s `parent_run_id`/`depth`) to enforce the depth cap.
//!   Rather than create a depth-0 run — which would make the A2A hop cap
//!   unenforceable — an agent-authored mention is **skipped and audited**. Fail
//!   closed.
//!
//!   The original reason was that the send route refused `runId` outright, so on
//!   this path the source run had no name at all. ADR-0158 D5 removed that
//!   refusal — a REST send may now be bound to a validated run — and the skip
//!   nevertheless stays, deliberately: reading that binding as A2A *parentage*
//!   would let an out-of-process adapter choose its own hop depth, which is a cap
//!   semantics decision (`momo_agent::a2a`) rather than a wiring one. Serving
//!   `runId` made the follow-up possible; it did not make it correct by default.

use momo_agent::dm_follow::WakeRule;
use momo_agent::entangled::{DM_COALESCED_ACTION, THREAD_WAKE_COALESCED_ACTION};
use momo_agent::teammate_call::{self, ClosedReason, TeammateRoute, OUTCOME_CLOSED};
use momo_agent::{
    connector_owner_notice_body, lock_and_find_recent_notice_in_tx, notice_root, notice_thread_key,
    owner_only_gate, subscription_notice_body, subscription_notice_props, SubscriptionNoticeKind,
    CLAUDE_SUBSCRIPTION_AGENT_PAUSED, SKIP_CONNECTOR_OWNER_NON_OWNER, SKIP_OWNER_ONLY_NON_OWNER,
    SKIP_PERSONAL_AGENT_CLIENT_SIGNS, SKIP_SUBSCRIPTION_AGENTS_DISABLED,
    SUBSCRIPTION_NOTICE_AUDIT_SCHEMA, SUBSCRIPTION_NOTICE_POSTED_ACTION,
    SUBSCRIPTION_NOTICE_THROTTLED_ACTION,
};
use momo_agent::{
    create_agent_run_from_in_tx, find_unclaimed_dm_run_in_tx, find_unclaimed_team_ai_turns_in_tx,
    find_unclaimed_thread_run_in_tx, load_dm_audience_in_tx, load_mention_candidates_in_tx,
    load_thread_wake_target_in_tx, mention_diagnostic_detail, mention_job_broadcast_payload,
    mention_job_payload, mention_run_input, paused_mention_body, paused_mention_props,
    resolve_dm_addressing, resolve_mention_routing_with_shared_runner, stamp_addressing,
    Addressing, DmAddressing, DmAudience, FoldPlace, MentionCandidate, MentionRouting,
    MentionTrigger, NewAgentRun, RequestedRouting, RoutingInvalid, RunTrigger,
    MENTION_JOB_METHOD_GATEWAY, MENTION_JOB_METHOD_WORKER, THREAD_REPLY_WAKE_REASON,
};
use momo_agent::{
    hosted_skip_notice_body_with_owner, hosted_skip_notice_key, hosted_skip_notice_props,
    lock_and_find_recent_server_notice_in_tx, unapproved_dm_reason, HostedSkipReason, RecentNotice,
    HOSTED_SKIP_NOTICE_AUDIT_SCHEMA, HOSTED_SKIP_NOTICE_KIND, HOSTED_SKIP_NOTICE_POSTED_ACTION,
    HOSTED_SKIP_NOTICE_SOURCE, HOSTED_SKIP_NOTICE_THROTTLED_ACTION,
    HOSTED_SKIP_NOTICE_THROTTLE_SECONDS,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{sqlx, DbError, PgConnection};
use momo_messaging::{
    agent_context_window_for_member_in_tx, contains_mention_with_aliases, send_message_in_tx,
    send_thread_notice_in_tx, speaks_to_another_in_tx, MessageType, NewMessage,
};
use momo_workspace_actions::team_ai::TeamAiWorkspace;
use momo_workspace_actions::team_ai_request;
use serde_json::Value;
use uuid::Uuid;

use super::invited_requests::{self, Joined};
use crate::error::ApiError;

mod follow;
mod listen;
pub(super) mod name_call;
use momo_messaging::called::room::Call as RoomCall;

/// `audit_log.detail.schema` shared by all three mention outcomes (Swift
/// `mentionDiagnosticDetail` :2767).
const MENTION_DIAGNOSTIC_SCHEMA: &str = "momo.agent_mention.diagnostic.v0";
pub(super) const MENTION_QUEUED_ACTION: &str = "agent.mention.queued";
const MENTION_SKIPPED_ACTION: &str = "agent.mention.skipped";
const MENTION_PAUSED_ACTION: &str = "agent.mention.paused";
const MODEL_PREF_IGNORED_ACTION: &str = "agent.profile.model_pref.ignored";
/// ADR-0219 D8-2 (#8175): why a guest's call of an agent outside this server started nothing.
pub(crate) const SKIP_GUEST_NOT_ALLOWED: &str = "agent_guest_not_allowed";
/// ADR-0162 증보 5 W1~W2 (#3851) — the thread-reply wake's three outcomes, on
/// the mention outcomes' diagnostic schema.
pub(super) const THREAD_WAKE_QUEUED_ACTION: &str = "agent.thread_wake.queued";
pub(super) const THREAD_WAKE_SKIPPED_ACTION: &str = "agent.thread_wake.skipped";
/// ADR-0235 D4 (#7742): signal run + job queued through the shared mention path.
const SIGNAL_QUEUED_ACTION: &str = "agent.signal.queued";

/// Everything the routing needs about the message that triggered it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct MentionSend<'a> {
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub message_id: Uuid,
    pub message_seq: i64,
    /// The trigger's thread root, `None` for a top-level message. Where an
    /// ADR-0193 notice is posted and what its throttle calls "the same thread".
    pub root_id: Option<Uuid>,
    pub author_member_id: Uuid,
    /// `true` when the send came in on an agent bearer — the A2A branch.
    pub author_is_agent: bool,
    /// `true` only when the send came in on a **person's** bearer. Not merely
    /// `!author_is_agent`: the in-place channel-grant card (ADR-0162 증보 5 G1)
    /// is raised for a person's explicit call and for nothing else.
    pub author_is_human: bool,
    pub body: &'a str,
    pub hlc_ts: i64,
    pub via_token_id: Option<Uuid>,
    /// `AgentGatewaySettings::enabled` — the **instance-global** provider mode.
    /// It decides `outbox.method` and the realtime wake-up for managed/BYOA
    /// agents, and it decides nothing at all for a hosted one.
    pub gateway_enabled: bool,
    /// ADR-0162 HAP-E5's production feature gate
    /// (`AgentPortConfig::hosted_delivery_enabled`), closed until #1367.
    /// Closed means a hosted agent is skipped exactly as HAP-E3 skipped it —
    /// never routed to a managed provider instead.
    pub hosted_delivery_enabled: bool,
    /// ADR-0193 D6 (#2815) — `AgentPortConfig::subscription_agents_enabled`,
    /// the operator's kill switch for `owner_only` (subscription) agents.
    pub subscription_agents_enabled: bool,
    /// #3397 (결재 2026-10-03) — `AgentPortConfig::claude_subscription_agents_enabled`.
    /// Off (the default) means a Claude subscription agent is not dispatched
    /// to, whenever it was registered.
    pub claude_subscription_agents_enabled: bool,
    /// #3948 (ADR-0203 증보 K2·K4) — what the operator declared about Hermes's
    /// connectors, read from the server's environment. Only a 「커넥터 시험」
    /// agent is judged by it ([`momo_agent::connector_trial_stop`]).
    pub connector_trial: &'a momo_agent::ConnectorTrialAttest,
    pub context_max_messages: i64,
    /// ADR-0162 증보 5 G5 — `MentionSettings::hosted_inplace_grant_enabled`.
    pub inplace_grant_enabled: bool,
    /// #7791 (ADR-0228 D2 · 로8): operator-configured model allow-list offered
    /// by the shared runner (`MOMO_SHARED_RUNNER_ALLOWED_MODELS`).
    pub shared_runner_allowed_models: &'a [String],
    /// ADR-0134 D1's per-request tier, already shape-validated by the route
    /// before the transaction opened. `None` = the caller chose nothing and the
    /// agent's own preferences decide.
    pub routing: Option<&'a RequestedRouting>,
    /// #8071 (ADR-0222 증보 K1): the send came in on a person's full app session just now, so the runs it
    /// makes are stamped `agent_run.called_via = 'app'`. `false` everywhere else.
    pub called_from_app: bool,
    /// #8097 (ADR-0217 증보 2026-12-28): a person wrote this just now, in the app or on the lock screen under a line
    /// of an agent's. Only such a message goes on from an agent's answer without calling it ([`follow`]): what a
    /// schedule, a developer's key or the server sends in a person's name could answer every answer, and never stop.
    pub typed_now: bool,
    /// 전에 걸린 부름이 다시 길을 가는 것이에요(`invited_requests`). 이미 걸린 부름은 끝까지 가서, 주인의 차단을 다시 묻지 않아요(ADR-0241 D6).
    pub goes_again: bool,
    /// Chosen speaker and whether the environment supplies a model (ADR-0217 증보 3).
    pub dm_listen: Option<(Uuid, bool)>,
}

impl MentionSend<'_> {
    /// The server's record of how this send's runs were asked for. A sender that is not a person never
    /// stamps, whatever the flag says.
    pub(super) fn run_origin(&self) -> momo_agent::RunOrigin {
        momo_agent::RunOrigin {
            called_from_app: self.called_from_app && self.author_is_human && !self.author_is_agent,
            requested_by_member_id: None,
        }
    }
}

/// One agent that a message named and that is not told of it, for its sender alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct NotDelivered {
    pub agent_member_id: Uuid,
    pub why: super::dm_agents::HeldBack,
}

/// One agent that got a run out of this message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct QueuedMention {
    pub agent_member_id: Uuid,
    pub run_id: Uuid,
    pub job_outbox_id: i64,
}

/// Route every agent mentioned in `send.body`, returning what was queued.
///
/// **An agent's configuration never fails a send** — not in the channel, paused,
/// or mentioned by another agent each produce an audited no-op. That is Swift's
/// shape and it is the right one: a human's message must not be rejected because
/// of how someone else set an agent up.
///
/// **The caller's own `routing` block can.** `Ok(Err(_))` is that one rejection
/// (ADR-0134 D1): a model outside the workspace allow-list, or an effort the
/// resolved model cannot honour, is something the sender just chose, so it
/// surfaces as a 400 and the send rolls back with it. Delivering the message
/// under a different model would be a silent substitution of the one decision
/// the caller made explicitly.
///
/// `not_delivered` is told of the agents that this message named and that people of the DM are still asked about, or are not
/// asked about any more today (ADR-0217 증보 2, #8126).
///
/// `handed`에는 이 글을 실제로 받을 에이전트만 담아요(ADR-0251 5절). 바로 일감이 되거나, 기다리던 일에 합치거나,
/// 승인을 기다리거나, 본인의 기기로 이어질 때예요. 멈췄거나 연결이 없어 받지 못하는 에이전트는 허락을 묻지 않아요.
pub(crate) async fn route_agent_mentions_in_tx(
    conn: &mut PgConnection,
    send: MentionSend<'_>,
    call: &RoomCall,
    not_delivered: &mut Vec<NotDelivered>,
    handed: &mut Vec<Uuid>,
) -> Result<Result<Vec<QueuedMention>, ApiError>, DbError> {
    route_to_in_tx(conn, send, None, false, call, not_delivered, handed).await
}

/// [`route_agent_mentions_in_tx`], for the agent `only` when it is given: a message that goes its way again
/// (`invited_requests`) is heard a second time by nobody else it calls. `said_to_it`: when it was sent it was taken for one
/// to that agent without an `@`, and it is not judged a second time ([`follow`]).
pub(crate) async fn route_to_in_tx(
    conn: &mut PgConnection,
    send: MentionSend<'_>,
    only: Option<Uuid>,
    said_to_it: bool,
    call: &RoomCall,
    not_delivered: &mut Vec<NotDelivered>,
    handed: &mut Vec<Uuid>,
) -> Result<Result<Vec<QueuedMention>, ApiError>, DbError> {
    let mut candidates =
        load_mention_candidates_in_tx(&mut *conn, send.workspace_id, send.channel_id).await?;
    candidates.retain(|candidate| only.is_none_or(|agent| candidate.member_id == agent));
    // A workspace with no agents has nothing either path could address, so it
    // does not pay for the channel read below.
    if candidates.is_empty() || send.body.is_empty() {
        listen::mark_in_tx(conn, &send, &candidates, None).await?;
        return Ok(Ok(Vec::new()));
    }

    // B13 / QA H7 — the 1:1 DM rule. Skipped entirely for an agent-authored
    // send: `resolve_dm_addressing` would answer `AuthorIsNotHuman` anyway, and
    // not asking is one fewer query on the A2A path.
    // Whether this room is a DM at all — the hosted skip line needs it (a DM
    // can never be approved for hosted delivery, so "approve this room" would
    // be a false sentence there).
    let mut in_dm = false;
    // ADR-0162 증보 2 B1 — only a DM of exactly two can be opened by the owner.
    let mut one_to_one_dm = false;
    let mut audience = DmAudience::default();
    let dm_target = if send.author_is_agent {
        None
    } else {
        audience = load_dm_audience_in_tx(&mut *conn, send.channel_id).await?;
        in_dm = audience.is_dm;
        one_to_one_dm = audience.is_dm && audience.participants.len() == 2;
        match resolve_dm_addressing(&audience, send.author_member_id, send.author_is_agent) {
            DmAddressing::Addressed(agent_member_id) => Some(agent_member_id),
            // Every other verdict is an ordinary "no": a group channel, a human↔
            // human DM and an agent-authored send are all just messages that
            // mention whoever they mention.
            _ => None,
        }
    };

    // A name is a mention of an exact member. Never reparse the original as
    // tags, nor propose admission if that member has left since the decision.
    let mut addressed = match call {
        RoomCall::Name(id) => candidates
            .iter()
            .filter(|agent| agent.is_channel_member && agent.member_id == *id)
            .cloned()
            .map(|agent| (agent, Addressing::Mention))
            .collect(),
        RoomCall::Blocked => Vec::new(),
        RoomCall::Original => addressed_agents(&candidates, send.body, dm_target),
    };
    // ADR-0229 D1-6 · R12 (#7168): a name typed in a message addresses only an agent its author
    // may see — the roster's own verdict, asked before any refusal sentence or audit row could
    // confirm that a hidden agent exists. Addressing nobody visible is addressing nobody, so a hidden
    // name and a name nobody has are indistinguishable. A person is the reader here; an agent's own
    // mention keeps its audited A2A skip below.
    if send.author_is_human && !send.author_is_agent && !addressed.is_empty() {
        let named: Vec<Uuid> = addressed.iter().map(|(agent, _)| agent.member_id).collect();
        let visible = momo_messaging::members_visible_to_viewer_in_tx(
            &mut *conn,
            send.workspace_id,
            send.author_member_id,
            &named,
        )
        .await?;
        addressed.retain(|(agent, _)| visible.contains(&agent.member_id));
    }
    if addressed.is_empty() && matches!(call, RoomCall::Name(_) | RoomCall::Blocked) {
        listen::mark_in_tx(conn, &send, &candidates, None).await?;
        return Ok(Ok(Vec::new()));
    }
    if addressed.is_empty() {
        // #8097 (ADR-0217 증보 2026-12-28): where two people share a DM with an agent, a message may be
        // said to it without a mention. One that answers there only when it is called is woken by no reply
        // in a thread of its own either.
        let followed = follow::follow_up_in_tx(
            &mut *conn,
            &send,
            &candidates,
            &audience,
            said_to_it,
            handed,
        )
        .await?;
        let called_only = match followed {
            Ok(follow::FollowUp::Judged(woken)) => {
                listen::mark_in_tx(conn, &send, &candidates, None).await?;
                return Ok(Ok(woken.into_iter().collect()));
            }
            Ok(follow::FollowUp::SaidToNobody { called_only }) => called_only,
            Err(invalid) => return Ok(Err(invalid)),
        };
        let mut candidates = candidates;
        candidates.retain(|agent| !called_only.contains(&agent.member_id));
        listen::mark_in_tx(conn, &send, &candidates, Some(&audience)).await?;
        // ADR-0162 증보 5 W1 (#3851): nobody was addressed — neither named nor by
        // the DM rule — so this is the only exit where a plain thread reply may
        // wake the agent that opened the thread.
        let mut queued = Vec::new();
        let woken =
            wake_thread_opener_in_tx(&mut *conn, &send, &candidates, &mut queued, handed).await?;
        queued.extend(woken);
        return Ok(Ok(queued));
    }
    listen::mark_in_tx(conn, &send, &candidates, None).await?;

    let trigger = MentionTrigger {
        workspace_id: send.workspace_id,
        channel_id: send.channel_id,
        message_id: send.message_id,
        message_seq: send.message_seq,
        author_member_id: send.author_member_id,
        body: send.body,
        hlc_ts: send.hlc_ts,
    };

    // The history window is one query for the whole message, not one per agent:
    // every agent mentioned in the same utterance sees the same channel, and
    // `type='system'` rows (the only thing this function adds to the channel) are
    // excluded from it anyway. Read lazily so a message that mentions only
    // ineligible agents costs nothing.
    let mut queued = Vec::new();

    for (agent, addressing) in &addressed {
        let mut context_window: Option<Vec<Value>> = None;
        if send.author_is_agent {
            // See the module docs: without the source run there is no depth to
            // inherit, and a depth-0 A2A run would make the cap unenforceable.
            skip(
                &mut *conn,
                &send,
                &trigger,
                agent,
                *addressing,
                "a2a_source_run_unavailable",
            )
            .await?;
            continue;
        }
        if in_dm && !agent.is_channel_member && *addressing == Addressing::Mention {
            super::dm_agents::clear_dead_requests_in_tx(conn, &send).await?;
            if may_be_let_in_in_tx(conn, &send, agent).await? {
                if let Err(invalid) = resolve_mention_routing_with_shared_runner(
                    agent,
                    send.routing,
                    send.shared_runner_allowed_models,
                ) {
                    if agent.is_shared_runner_profile
                        && matches!(invalid, RoutingInvalid::ModelNotAllowed)
                        && send
                            .routing
                            .and_then(|requested| requested.model.as_deref())
                            .is_none()
                    {
                        skip(
                            &mut *conn,
                            &send,
                            &trigger,
                            agent,
                            *addressing,
                            "shared_runner_model_not_allowed",
                        )
                        .await?;
                        continue;
                    }
                    return Ok(Err(ApiError::bad_request(invalid.to_string())));
                }
                match super::dm_agents::propose_in_tx(conn, &send, agent).await? {
                    super::dm_agents::Proposed::No => {}
                    super::dm_agents::Proposed::Asked => {
                        handed.push(agent.member_id);
                        continue;
                    }
                    super::dm_agents::Proposed::HeldBack(why) => {
                        let reason = why.skip_reason();
                        skip(&mut *conn, &send, &trigger, agent, *addressing, reason).await?;
                        not_delivered.push(NotDelivered {
                            agent_member_id: agent.member_id,
                            why,
                        });
                        continue;
                    }
                }
            }
        }
        // The gate chain itself lives in [`delivery_gate`] so the thread-reply
        // wake (ADR-0162 증보 5 W1) passes **the same** gates in the same order.
        // What differs is only what a refusal says: a mention is a human calling
        // this agent, so each refusal below tells them why in the timeline; a
        // wake is not, so it refuses silently ([`wake_thread_opener_in_tx`]).
        // #6760 (ADR-0162 증보 13 PX4 · ADR-0193 D19 증보 T1): a member's own external
        // connection. A closed seat is answered before the hosted gates, so a teammate
        // hears the owner-only sentence and never an "approve this room" line.
        let teammate = teammate_call_route_in_tx(&mut *conn, &send, agent).await?;
        if let Some(TeammateRoute::Closed(reason)) = teammate {
            skip(
                &mut *conn,
                &send,
                &trigger,
                agent,
                *addressing,
                SKIP_TEAMMATE_CALL_CLOSED,
            )
            .await?;
            record_teammate_call(&mut *conn, &send, agent, None, OUTCOME_CLOSED).await?;
            // The existing one sentence (throttled; nameless where a guest reads it). Only a
            // person who called is told; an away owner's connection says nothing.
            if send.author_is_human
                && !send.author_is_agent
                && matches!(reason, ClosedReason::OwnerOnly | ClosedReason::Guest)
            {
                subscription_notice(&mut *conn, &send, agent, SubscriptionNoticeKind::NonOwner)
                    .await?;
            }
            continue;
        }
        let gate = message_gate_in_tx(conn, agent, &send, *addressing).await?;
        let hosted_connection_id = match gate {
            DeliveryGate::Open {
                hosted_connection_id,
            } => hosted_connection_id,
            // ADR-0198 증보 1 D7 (#3592) — see [`DeliveryGate::PersonalAgent`].
            //   * a teammate → the existing `NonOwner` sentence, nothing started;
            //   * the owner  → an audited no-op (`personal_agent_client_signs`).
            DeliveryGate::PersonalAgent(Some(kind)) => {
                skip(
                    &mut *conn,
                    &send,
                    &trigger,
                    agent,
                    *addressing,
                    gate.skip_reason(),
                )
                .await?;
                subscription_notice(&mut *conn, &send, agent, kind).await?;
                continue;
            }
            DeliveryGate::PersonalAgent(None)
            | DeliveryGate::NotChannelMember
            | DeliveryGate::GuestNotAllowed => {
                // 본인의 앱이 이 글을 기기에 넘겨요. 글을 올리기 전에 허락을 확인해요.
                if gate == DeliveryGate::PersonalAgent(None) && !agent.paused {
                    handed.push(agent.member_id);
                }
                skip(
                    &mut *conn,
                    &send,
                    &trigger,
                    agent,
                    *addressing,
                    gate.skip_reason(),
                )
                .await?;
                continue;
            }
            // ADR-0193 D4·D6 (#2815) — a non-owner's call of a subscription
            // agent. The D4 sentence is not a delivery either (no job, no inbox
            // row, no model call), so it is posted even while
            // `MOMO_HOSTED_DELIVERY_ENABLED` is closed.
            DeliveryGate::OwnerOnly(kind) => {
                skip(
                    &mut *conn,
                    &send,
                    &trigger,
                    agent,
                    *addressing,
                    gate.skip_reason(),
                )
                .await?;
                subscription_notice(&mut *conn, &send, agent, kind).await?;
                continue;
            }
            // ADR-0198 증보 3 D8 (#6521) — a `Pending` row cannot start
            // personal-billed execution; refuse with 0 run/job/inbox writes.
            DeliveryGate::ClassificationPending => {
                skip(
                    &mut *conn,
                    &send,
                    &trigger,
                    agent,
                    *addressing,
                    gate.skip_reason(),
                )
                .await?;
                continue;
            }
            // ADR-0113 증보 2 E3 (#3938) — a person other than the owner called
            // an agent that runs the owner's apps: no job, no inbox row, and one
            // sentence in the agent's name (throttled).
            DeliveryGate::ConnectorOwner(kind) => {
                skip(
                    &mut *conn,
                    &send,
                    &trigger,
                    agent,
                    *addressing,
                    gate.skip_reason(),
                )
                .await?;
                subscription_notice(&mut *conn, &send, agent, kind).await?;
                continue;
            }
            // #3948 — the owner called a stopped 「커넥터 시험」: no job, no inbox
            // row, one sentence in the agent's name naming what to fix.
            DeliveryGate::ConnectorTrial(stop) => {
                skip(
                    &mut *conn,
                    &send,
                    &trigger,
                    agent,
                    *addressing,
                    gate.skip_reason(),
                )
                .await?;
                subscription_notice(&mut *conn, &send, agent, stop.into()).await?;
                continue;
            }
            // Not a person: nobody called, so nothing is said.
            DeliveryGate::ConnectorOwnerNonPerson => {
                skip(
                    &mut *conn,
                    &send,
                    &trigger,
                    agent,
                    *addressing,
                    gate.skip_reason(),
                )
                .await?;
                continue;
            }
            DeliveryGate::HostedDeliveryNotEnabled => {
                skip(
                    &mut *conn,
                    &send,
                    &trigger,
                    agent,
                    *addressing,
                    gate.skip_reason(),
                )
                .await?;
                // #2871 — the audit row alone is invisible from the timeline.
                hosted_skip_notice(
                    &mut *conn,
                    &send,
                    agent,
                    HostedSkipReason::DeliveryNotEnabled,
                )
                .await?;
                continue;
            }
            DeliveryGate::HostedConnectionUnavailable => {
                skip(
                    &mut *conn,
                    &send,
                    &trigger,
                    agent,
                    *addressing,
                    gate.skip_reason(),
                )
                .await?;
                // ADR-0193 D5 — the owner called and there is no live
                // connection. The existing contract stands (no job, no new
                // queue), so only the sentence that promises the future is
                // true — and only while a relaunch can still finish the
                // pairing. An expired or disconnected connection gets nothing.
                if agent
                    .owner_only
                    .as_ref()
                    .is_some_and(|scope| scope.reconnectable)
                {
                    subscription_notice(
                        &mut *conn,
                        &send,
                        agent,
                        SubscriptionNoticeKind::OfflineNotQueued,
                    )
                    .await?;
                } else {
                    // #2871 — every other agent without a live connection
                    // (a workspace hosted agent, or a subscription agent whose
                    // connection expired or was disconnected and needs a new
                    // pairing) is told so, with the door that re-pairs it.
                    // Never both lines: they would share `client_msg_id`.
                    // An invited agent has no pairing to redo (#8079): its line says so.
                    let reason =
                        if invite_is_over_in_tx(&mut *conn, send.workspace_id, agent.member_id)
                            .await?
                        {
                            HostedSkipReason::InviteEnded
                        } else {
                            HostedSkipReason::ConnectionUnavailable
                        };
                    hosted_skip_notice(&mut *conn, &send, agent, reason).await?;
                }
                continue;
            }
            DeliveryGate::HostedChannelUnapproved => {
                // ADR-0162 증보 5 G1 (#3857) — a person explicitly called the
                // agent in a live non-DM room its connection is not approved
                // for: raise the in-place 「이 채널에서 쓰기」 card with a held
                // run and NO job. Every other shape (the DM rule, a DM, an
                // agent's or a non-person's send, a paused agent, the door
                // switched off, the per-connection ceiling) keeps the line below.
                let card = match agent.hosted_active_connection_id {
                    // #6760 (PX2): a personal external connection is seated through the
                    // owner's request and another approver, never through this card (the
                    // owner could otherwise approve their own seat).
                    Some(connection_id) if may_raise_card(agent, &send, in_dm, *addressing) => {
                        // The sender's own routing block is judged now, exactly as
                        // on the queued path: an impossible model is their 400.
                        if let Err(invalid) = resolve_mention_routing_with_shared_runner(
                            agent,
                            send.routing,
                            send.shared_runner_allowed_models,
                        ) {
                            return Ok(Err(ApiError::bad_request(invalid.to_string())));
                        }
                        if owner_keeps_away_in_tx(conn, &send, agent).await? {
                            say_nothing_of_the_call(conn, &send, &trigger, agent, *addressing)
                                .await?;
                            continue;
                        }
                        in_place_grant_card(&mut *conn, &send, &trigger, agent, connection_id)
                            .await?
                    }
                    _ => InPlaceCard::Declined,
                };
                match card {
                    InPlaceCard::Stands => {
                        handed.push(agent.member_id);
                        continue;
                    }
                    InPlaceCard::NotNeeded => agent.hosted_active_connection_id,
                    InPlaceCard::Declined => {
                        skip(
                            &mut *conn,
                            &send,
                            &trigger,
                            agent,
                            *addressing,
                            gate.skip_reason(),
                        )
                        .await?;
                        // A DM is not a channel an admin approves at confirm
                        // (`kind <> 'dm'`). ADR-0162 증보 2: the owner's own 1:1 DM is
                        // already open (never reaches here), a 1:1 DM with anyone else
                        // waits for the owner, and a group DM never opens — each gets
                        // the sentence that is true there and no door to a screen the
                        // reader cannot use.
                        hosted_skip_notice(
                            &mut *conn,
                            &send,
                            agent,
                            if in_dm {
                                unapproved_dm_reason(
                                    one_to_one_dm,
                                    // 증보 2 B6: a connection a non-owner confirmed
                                    // carries no DM, so there is no owner to ask.
                                    agent
                                        .owner_member_id
                                        .filter(|_| agent.hosted_confirmed_by_owner),
                                    agent.owner_only.is_some(),
                                    send.author_member_id,
                                )
                            } else {
                                HostedSkipReason::ChannelUnapproved
                            },
                        )
                        .await?;
                        continue;
                    }
                }
            }
            DeliveryGate::Paused => {
                paused(&mut *conn, &send, &trigger, agent, *addressing).await?;
                continue;
            }
        };

        // Eligibility first, routing second (Swift :1976-1986). Reversing the two
        // would answer "your model is not allowed" for a mention of an agent that
        // was never going to run — a true sentence about the wrong problem.
        let routing = match resolve_mention_routing_with_shared_runner(
            agent,
            send.routing,
            send.shared_runner_allowed_models,
        ) {
            Ok(routing) => routing,
            Err(invalid) => {
                // #7791: if the caller did not request a model override and a shared-runner
                // profile's stored model is no longer in the runner × workspace intersection,
                // skip with an audited reason (0 runs, 0 jobs) without failing the human's post.
                if agent.is_shared_runner_profile
                    && matches!(invalid, RoutingInvalid::ModelNotAllowed)
                    && send
                        .routing
                        .and_then(|requested| requested.model.as_deref())
                        .is_none()
                {
                    skip(
                        &mut *conn,
                        &send,
                        &trigger,
                        agent,
                        *addressing,
                        "shared_runner_model_not_allowed",
                    )
                    .await?;
                    continue;
                }
                return Ok(Err(ApiError::bad_request(invalid.to_string())));
            }
        };
        // ADR-0241 D6: 여기까지 오면 부를 수 있는 부름이에요. 주인이 부른 사람을 차단했는지는 맨 마지막인 여기서만 봐요. 일감 · 확인 카드 · 받은함 줄 ·
        // 신호가 0이고, 방에는 아무 줄도 안 남겨요.
        if owner_keeps_away_in_tx(conn, &send, agent).await? {
            say_nothing_of_the_call(conn, &send, &trigger, agent, *addressing).await?;
            continue;
        }
        // #6760 (ADR-0193 D19 증보 T3): 「확인 뒤 전달」 — no job, no inbox row, no signal;
        // one confirmation request the owner alone can act on.
        if teammate == Some(TeammateRoute::ConfirmFirst) {
            if let Some(connection_id) = hosted_connection_id {
                let created = teammate_call::create_forward_request_in_tx(
                    &mut *conn,
                    send.workspace_id,
                    agent.member_id,
                    connection_id,
                    send.channel_id,
                    send.message_id,
                    send.root_id,
                    send.author_member_id,
                )
                .await?;
                if let Some((forward_id, expires_at)) = created {
                    handed.push(agent.member_id);
                    forward_card(&mut *conn, &send, agent, forward_id, expires_at).await?;
                }
            }
            record_teammate_call(
                &mut *conn,
                &send,
                agent,
                hosted_connection_id,
                "confirm_pending",
            )
            .await?;
            continue;
        }
        let invoker = match teammate {
            Some(route) => turn_invoker_in_tx(&mut *conn, &send, agent, route).await?,
            None => None,
        };
        // #4017 — 「ㅎㅇ」 then 「반가」: the person said one thing in two bubbles.
        // When the DM rule's turn for this agent has not been picked up yet, the
        // new message joins that turn's conversation (the job's
        // `recent_messages` is re-read, anchored on this message) and no second
        // run starts. A claimed turn is underway and its answer cannot take the
        // new message in, so that case falls through to a turn of its own. Only
        // a bare, top-level DM message qualifies: an `@mention` or a `routing`
        // block is a choice a queued turn did not make, and a thread reply would
        // be answered under the first message's thread. The folded turn keeps the
        // first message as its trigger (the answer quotes it); the later one is
        // read from the refreshed `recent_messages`. A words-only 「만들기」 request (#8136, ADR-0218 §22)
        // is such a choice too: folded into a queued ordinary turn it would be answered in words and its
        // picture would never be made, so it gets a turn of its own.
        //
        // An agent that came in by an invite is handed one person's words and nobody else's (ADR-0162 증보 22 WK6 ④,
        // #8092): its waiting job takes in the same person's next line from the app, called by name or not, and none of
        // the folds below, which only refresh the conversation, is for it.
        let invited =
            invited_requests::is_invited_in_tx(&mut *conn, send.workspace_id, hosted_connection_id)
                .await?;
        if let Some(place) =
            invited_requests::place_of(one_to_one_dm, send.root_id).filter(|_| invited)
        {
            if let Joined::Run(run_id) =
                invited_requests::join_own_request_in_tx(&mut *conn, &send, agent, place).await?
            {
                handed.push(agent.member_id);
                if matches!(call, RoomCall::Name(_)) {
                    // A waiting invitation may outlive a rename or a change of speaker.
                    coalesced_call_audit(conn, &send, &trigger, agent, run_id, Addressing::Mention)
                        .await?;
                } else if send.root_id.is_none() {
                    dm_coalesced_audit(&mut *conn, &send, &trigger, agent, run_id).await?;
                } else {
                    thread_coalesced_audit(&mut *conn, &send, agent, run_id).await?;
                }
                continue;
            }
        }
        let bare_dm = !invited
            && *addressing == Addressing::DirectMessage
            && send.routing.is_none()
            && send.root_id.is_none();
        if bare_dm && is_team_ai(agent) {
            if let Some(run_id) =
                join_team_ai_turn_in_tx(&mut *conn, &send, agent, FoldPlace::DirectMessage).await?
            {
                handed.push(agent.member_id);
                dm_coalesced_audit(&mut *conn, &send, &trigger, agent, run_id).await?;
                continue;
            }
        } else if bare_dm {
            let pending = match find_unclaimed_dm_run_in_tx(
                &mut *conn,
                send.workspace_id,
                agent.member_id,
                send.channel_id,
            )
            .await?
            {
                Some(pending)
                    if !momo_messaging::message_is_make_request_in_tx(
                        &mut *conn,
                        send.workspace_id,
                        send.message_id,
                    )
                    .await? =>
                {
                    Some(pending)
                }
                _ => None,
            };
            if let Some(pending) = pending {
                if context_window.is_none() {
                    context_window = Some(
                        agent_context_window_for_member_in_tx(
                            &mut *conn,
                            send.channel_id,
                            send.message_id,
                            send.context_max_messages,
                            Some(agent.member_id),
                        )
                        .await?,
                    );
                }
                let window = context_window.clone().unwrap_or_default();
                let refreshed = momo_outbox::refresh_pending_agent_job_recent_messages_in_tx(
                    &mut *conn,
                    send.workspace_id,
                    pending.job_outbox_id,
                    &Value::Array(window),
                )
                .await?;
                if refreshed {
                    handed.push(agent.member_id);
                    dm_coalesced_audit(&mut *conn, &send, &trigger, agent, pending.run_id).await?;
                    continue;
                }
            }
        }
        // The run key is the same on both addressing paths —
        // `mention:<message>:<agent>` — so an @mention and the DM rule pointing
        // at the same agent collapse into one run at the SoT even if the union
        // above ever let both through.
        if let Some(turn) = enqueue_turn_in_tx(
            &mut *conn,
            &send,
            &trigger,
            agent,
            Turn {
                trigger: RunTrigger::Mention {
                    message_id: send.message_id,
                    agent_member_id: agent.member_id,
                },
                addressing: *addressing,
                requested: send.routing,
                wake_reason: None,
                queued_action: MENTION_QUEUED_ACTION,
                announce_offline_queue: true,
                invoker,
                signal: None,
            },
            hosted_connection_id,
            &routing,
            &mut context_window,
        )
        .await?
        {
            handed.push(agent.member_id);
            if teammate == Some(TeammateRoute::Teammate) {
                record_teammate_call(
                    &mut *conn,
                    &send,
                    agent,
                    hosted_connection_id,
                    "job_created",
                )
                .await?;
            }
            queued.push(turn);
        }
    }

    Ok(Ok(queued))
}

/// What the per-agent gate chain decided — the one place a mention and a
/// thread-reply wake (ADR-0162 증보 5 W1 「같은 관문」) both ask.
///
/// The variants are the refusals in the order [`delivery_gate`] checks them,
/// plus `Open`. Pure data: the side effects of a refusal (audit row, timeline
/// sentence) are the caller's, because they are exactly what differs between
/// the two callers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DeliveryGate {
    /// ADR-0198 증보 1 D7 (#3592) — a personal agent is the owner's own harness
    /// on the owner's own Mac. The server never starts it from a message: the
    /// owner's client sends the message and then a signed spawn, so there is no
    /// run, no job and no outbox row here, whoever called. Checked BEFORE
    /// channel membership on purpose: the owner calls the alias from any room
    /// (소유자는 채널 멤버 여부와 무관하게 어느 방에서나 호출 가능), and a teammate's call must still
    /// be told whose agent this is. `Some` = a teammate's call (the `NonOwner`
    /// sentence); `None` = the owner's (an audited no-op).
    PersonalAgent(Option<SubscriptionNoticeKind>),
    /// Not an active member of the channel: a no-op, not an error.
    NotChannelMember,
    /// ADR-0219 D8-2 (#8175) — a guest called an agent that runs outside this
    /// server ([`guest_calls_outside_in_tx`]). The same shape as
    /// `NotChannelMember`: one audit row, and nothing else.
    GuestNotAllowed,
    /// ADR-0193 D4·D6 (#2815) — a subscription agent is its owner's alone.
    /// Before every hosted-delivery question, on purpose: a non-owner's call is
    /// refused whatever the delivery state is.
    OwnerOnly(SubscriptionNoticeKind),
    /// ADR-0198 증보 3 D8 (#6521) — a `Pending` `owner_only` agent cannot start
    /// personal-billed execution until classification is resolved.
    ClassificationPending,
    /// ADR-0113 증보 2 E3 (#3938) — the agent runs its owner's connected apps
    /// and a **person** other than the owner called. Refused with the owner's
    /// name in one sentence (throttled like D6), nothing delivered.
    ConnectorOwner(SubscriptionNoticeKind),
    /// Same refusal, but the caller is not a person (an agent's A2A mention, a
    /// work host, a system or webhook-shaped author): nobody called, so nobody
    /// is told. Audit only.
    ConnectorOwnerNonPerson,
    /// #3948 (ADR-0203 증보 K2·K4) — the owner called, but the 「커넥터 시험」 is
    /// stopped right now (an attestation is gone, the workspace has more than one
    /// person, or an app lost the owner's grant). Re-measured on every delivery.
    /// No job, no inbox row, one sentence to the owner (throttled).
    ConnectorTrial(momo_agent::ConnectorTrialStop),
    /// ADR-0162 HAP-E5's production feature gate is closed.
    HostedDeliveryNotEnabled,
    /// A hosted agent with no ACTIVE, proved connection. Never a fallback to a
    /// managed provider: that would run the turn on a runtime nobody approved,
    /// and a *second* time when the connection came back.
    HostedConnectionUnavailable,
    /// The human confirmed the connection for a NAMED set of channels (HAP-E3)
    /// and this is not one of them. The claim re-checks this live and is the
    /// authority; refusing here means the job is never written at all.
    HostedChannelUnapproved,
    /// `agent_profile.paused`.
    Paused,
    /// Deliver. `Some` = the hosted connection to deliver to (a `gateway` job
    /// plus an inbox reference); `None` = the instance's managed/BYOA path.
    Open { hosted_connection_id: Option<Uuid> },
}

impl DeliveryGate {
    /// The `agent.mention.skipped` / `agent.thread_wake.skipped` audit reason.
    /// `Open` has none; `Paused` keeps the paused line's own reason.
    pub(super) fn skip_reason(self) -> &'static str {
        match self {
            DeliveryGate::PersonalAgent(Some(_)) => SKIP_OWNER_ONLY_NON_OWNER,
            DeliveryGate::PersonalAgent(None) => SKIP_PERSONAL_AGENT_CLIENT_SIGNS,
            DeliveryGate::NotChannelMember => "agent_not_channel_member",
            DeliveryGate::GuestNotAllowed => SKIP_GUEST_NOT_ALLOWED,
            DeliveryGate::OwnerOnly(SubscriptionNoticeKind::NonOwner) => SKIP_OWNER_ONLY_NON_OWNER,
            DeliveryGate::OwnerOnly(SubscriptionNoticeKind::ClaudePaused) => {
                CLAUDE_SUBSCRIPTION_AGENT_PAUSED
            }
            DeliveryGate::OwnerOnly(_) => SKIP_SUBSCRIPTION_AGENTS_DISABLED,
            DeliveryGate::ClassificationPending => momo_agent::CODE_CLASSIFICATION_PENDING,
            DeliveryGate::ConnectorOwner(_) | DeliveryGate::ConnectorOwnerNonPerson => {
                SKIP_CONNECTOR_OWNER_NON_OWNER
            }
            DeliveryGate::ConnectorTrial(stop) => stop.skip_reason(),
            DeliveryGate::HostedDeliveryNotEnabled => HostedSkipReason::DeliveryNotEnabled.as_str(),
            DeliveryGate::HostedConnectionUnavailable => {
                HostedSkipReason::ConnectionUnavailable.as_str()
            }
            DeliveryGate::HostedChannelUnapproved => HostedSkipReason::ChannelUnapproved.as_str(),
            DeliveryGate::Paused => "agent_paused",
            DeliveryGate::Open { .. } => "open",
        }
    }
}

/// ADR-0219 D8-2 (#8175): is this a guest calling an agent that runs outside this server? Every
/// road from a person's words to such an agent asks it: the gate below, and a direct message's
/// question whether the agent may come in ([`dm_admission_invocable_in_tx`]).
///
/// An agent that answers its owner alone says so first, to a guest as to anyone: those refusals
/// start nothing either, and theirs is the sentence people know. Every other state of the agent
/// (paused, not connected, not approved here) is not the guest's to hear.
async fn guest_calls_outside_in_tx(
    conn: &mut PgConnection,
    agent: &MentionCandidate,
    send: &MentionSend<'_>,
) -> Result<bool, DbError> {
    if !agent.hosted_delivery_disabled
        || matches!(
            delivery_gate(agent, send),
            DeliveryGate::PersonalAgent(_)
                | DeliveryGate::OwnerOnly(_)
                | DeliveryGate::ConnectorOwner(_)
                | DeliveryGate::ConnectorOwnerNonPerson
        )
    {
        return Ok(false);
    }
    momo_db::guest::is_guest_in_tx(conn, send.workspace_id, send.author_member_id).await
}

async fn message_gate_in_tx(
    conn: &mut PgConnection,
    agent: &MentionCandidate,
    send: &MentionSend<'_>,
    addressing: Addressing,
) -> Result<DeliveryGate, DbError> {
    use teammate_call::server::{call_in_tx, Call, Entry};
    if guest_calls_outside_in_tx(conn, agent, send).await? {
        return Ok(DeliveryGate::GuestNotAllowed);
    }
    if agent.classification != Some(momo_agent::AgentClassification::Personal)
        || agent.hosted_delivery_disabled
        || agent.connector_owner.is_some()
        || !agent.is_channel_member
    {
        return Ok(delivery_gate(agent, send));
    }
    let entry = match addressing {
        Addressing::Mention => Entry::Mention,
        Addressing::DirectMessage | Addressing::FollowUp(_) => Entry::DirectMessage,
        Addressing::ThreadReply => Entry::ThreadReply,
        Addressing::Signal => return Ok(delivery_gate(agent, send)),
    };
    let call = call_in_tx(
        conn,
        send.workspace_id,
        send.channel_id,
        agent.member_id,
        entry,
        send.author_member_id,
    )
    .await?;
    match call {
        Call::Other => Ok(delivery_gate(agent, send)),
        Call::Closed => Ok(DeliveryGate::OwnerOnly(SubscriptionNoticeKind::NonOwner)),
        Call::Allowed { .. } if send.author_is_human && !send.author_is_agent => {
            Ok(delivery_gate_with_permission(agent, send, true))
        }
        Call::Allowed { .. } => Ok(DeliveryGate::ConnectorOwnerNonPerson),
    }
}

/// The per-agent gate chain, in the order the mention path has always applied
/// it: personal agent → channel membership → `owner_only` (ADR-0193 D4·D6·D18)
/// → the hosted per-agent delivery selector (ADR-0162 HAP-E5: feature gate,
/// active connection, exact-channel grant) → paused.
///
/// Delivery is a property of the AGENT, not of the instance: the hosted branch
/// is taken on the agent's own hosted state and never consults
/// `gateway_enabled`.
fn delivery_gate(agent: &MentionCandidate, send: &MentionSend<'_>) -> DeliveryGate {
    delivery_gate_with_permission(agent, send, false)
}

fn delivery_gate_with_permission(
    agent: &MentionCandidate,
    send: &MentionSend<'_>,
    server_call_allowed: bool,
) -> DeliveryGate {
    let owner_gate = || {
        owner_only_gate(
            agent
                .owner_only
                .as_ref()
                .filter(|scope| !(server_call_allowed && scope.uses_owner_key)),
            agent.connector_owner.as_ref(),
            send.author_member_id,
            send.subscription_agents_enabled,
            send.claude_subscription_agents_enabled,
        )
    };
    if agent
        .owner_only
        .as_ref()
        .is_some_and(|scope| scope.personal_agent)
    {
        // `owner_only_gate` returns `None` for the owner of a personal agent, so
        // neither instance switch (#3626 L2) can refuse it here.
        // E3: a connector refusal keeps its own shape (silent for a non-person)
        // even on a personal agent.
        let gate = owner_gate();
        if gate == Some(SubscriptionNoticeKind::ConnectorNonOwner) {
            return connector_refusal(send);
        }
        return DeliveryGate::PersonalAgent(gate);
    }
    if !agent.is_channel_member {
        return DeliveryGate::NotChannelMember;
    }
    if let Some(kind) = owner_gate() {
        // E3: a connector refusal is judged first inside `owner_only_gate`;
        // whether anyone is told depends on who called. Only a person is.
        if kind == SubscriptionNoticeKind::ConnectorNonOwner {
            return connector_refusal(send);
        }
        return DeliveryGate::OwnerOnly(kind);
    }
    // ADR-0198 증보 3 D8 (#6521): an `owner_only` agent whose classification is
    // still `Pending` (or not `Personal`) cannot start personal-billed execution.
    if agent.owner_only.is_some()
        && !momo_agent::pending_guard_allows(
            agent.classification_status,
            agent.classification,
            momo_agent::PendingBlockedAction::PersonalBilledExecution,
        )
    {
        return DeliveryGate::ClassificationPending;
    }
    // #3948: the caller is the owner (a non-owner was refused above). A 「커넥터
    // 시험」 agent is delivered to only while all three facts still hold.
    if let Some(stop) = momo_agent::connector_trial_stop(
        agent
            .connector_owner
            .as_ref()
            .and_then(|connector| connector.trial.as_ref()),
        send.connector_trial,
    ) {
        return DeliveryGate::ConnectorTrial(stop);
    }
    let hosted_connection_id = if agent.hosted_delivery_disabled {
        if !send.hosted_delivery_enabled {
            return DeliveryGate::HostedDeliveryNotEnabled;
        }
        let Some(connection_id) = agent.hosted_active_connection_id else {
            return DeliveryGate::HostedConnectionUnavailable;
        };
        if !agent.hosted_channel_approved {
            return DeliveryGate::HostedChannelUnapproved;
        }
        Some(connection_id)
    } else {
        None
    };
    if agent.paused {
        return DeliveryGate::Paused;
    }
    DeliveryGate::Open {
        hosted_connection_id,
    }
}

/// E3: the refusal of a connector agent's non-owner caller. Only a person is
/// told; an agent, work host or system-shaped author is refused silently.
fn connector_refusal(send: &MentionSend<'_>) -> DeliveryGate {
    if send.author_is_human && !send.author_is_agent {
        DeliveryGate::ConnectorOwner(SubscriptionNoticeKind::ConnectorNonOwner)
    } else {
        DeliveryGate::ConnectorOwnerNonPerson
    }
}

/// What kind of turn [`enqueue_turn_in_tx`] is writing. Everything else about
/// the turn — run, job, inbox reference, wake broadcast, rail frame, audit — is
/// the same for a mention and a thread-reply wake (W4 「같은 어휘」).
pub(super) struct Turn<'a> {
    pub(super) trigger: RunTrigger,
    pub(super) addressing: Addressing,
    /// The sender's own `routing` block — the mention's. A wake carries none:
    /// the sender did not address this agent, so nothing they sent is a choice
    /// about how it runs. A line under the sender's own call, which that request
    /// could not take, does (`invited_requests`).
    pub(super) requested: Option<&'a RequestedRouting>,
    /// `payload.wake_reason` (`work.wakeReason` on the Agent Port). `None` for a
    /// mention, whose payload shape is unchanged.
    pub(super) wake_reason: Option<&'static str>,
    pub(super) queued_action: &'static str,
    /// ADR-0193 D5's 「이어서 답할게요」 line for an offline subscription agent.
    /// Only a call earns that sentence; a wake (nobody called) stays silent.
    pub(super) announce_offline_queue: bool,
    /// #6760 (ADR-0162 증보 13 PX3): the invoker fields of a personal external
    /// connection's job, from stored facts only. `None` for every other agent, so a
    /// team connection's job payload is byte-for-byte what it was.
    pub(super) invoker: Option<TurnInvoker>,
    /// ADR-0235 D4 (#7742): server-owned signal metadata attached to run input and job payload.
    pub(super) signal: Option<SignalTurnMeta>,
}

#[derive(Debug, Clone)]
pub struct SignalTurnMeta {
    pub signal_id: Uuid,
    pub address_id: Uuid,
    pub group_key: String,
}

#[derive(Debug, Clone)]
pub struct SignalTurnInput<'a> {
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub message_id: Uuid,
    pub message_seq: i64,
    pub author_member_id: Uuid,
    pub agent_member_id: Uuid,
    pub body: &'a str,
    pub hlc_ts: i64,
    pub gateway_enabled: bool,
    pub hosted_delivery_enabled: bool,
    pub context_max_messages: i64,
    pub signal: SignalTurnMeta,
}

/// ADR-0235 불변식 6 · ADR-0193 D4 · ADR-0113 증보 2 E3 · ADR-0198 증보 1 D7 (#7742):
/// signal turns never run on an `owner_only` (personal API key or subscription), `personal_agent`,
/// `connector_owner`, or `personal_external` agent regardless of caller identity.
fn signal_agent_allowed(agent: &MentionCandidate) -> bool {
    agent.owner_only.is_none()
        && agent.connector_owner.is_none()
        && agent.personal_external.is_none()
        && agent.classification != Some(momo_agent::AgentClassification::Personal)
}

/// Enqueue one signal run + `agent_job` + inbox reference + audit row in the receive transaction
/// by reusing [`enqueue_turn_in_tx`] directly (ADR-0235 D4, #7742).
pub(crate) async fn enqueue_signal_turn_in_tx(
    conn: &mut PgConnection,
    req: SignalTurnInput<'_>,
) -> Result<Option<QueuedMention>, DbError> {
    let candidates =
        load_mention_candidates_in_tx(&mut *conn, req.workspace_id, req.channel_id).await?;
    let Some(agent) = candidates
        .iter()
        .find(|candidate| candidate.member_id == req.agent_member_id)
    else {
        return Ok(None);
    };
    let connector_trial = momo_agent::ConnectorTrialAttest::default();
    let send = MentionSend {
        workspace_id: req.workspace_id,
        channel_id: req.channel_id,
        message_id: req.message_id,
        message_seq: req.message_seq,
        root_id: None,
        author_member_id: req.author_member_id,
        author_is_agent: false,
        author_is_human: false,
        body: req.body,
        hlc_ts: req.hlc_ts,
        via_token_id: None,
        gateway_enabled: req.gateway_enabled,
        hosted_delivery_enabled: req.hosted_delivery_enabled,
        subscription_agents_enabled: false,
        claude_subscription_agents_enabled: false,
        connector_trial: &connector_trial,
        context_max_messages: req.context_max_messages,
        inplace_grant_enabled: false,
        shared_runner_allowed_models: &[],
        routing: None,
        called_from_app: false,
        typed_now: false,
        goes_again: false,
        dm_listen: None,
    };
    if !signal_agent_allowed(agent) {
        return Ok(None);
    }
    let DeliveryGate::Open {
        hosted_connection_id,
    } = delivery_gate(agent, &send)
    else {
        return Ok(None);
    };
    let Ok(routing) =
        resolve_mention_routing_with_shared_runner(agent, None, send.shared_runner_allowed_models)
    else {
        return Ok(None);
    };
    let trigger = MentionTrigger {
        workspace_id: req.workspace_id,
        channel_id: req.channel_id,
        message_id: req.message_id,
        message_seq: req.message_seq,
        author_member_id: req.author_member_id,
        body: req.body,
        hlc_ts: req.hlc_ts,
    };
    let mut context_window = None;
    enqueue_turn_in_tx(
        conn,
        &send,
        &trigger,
        agent,
        Turn {
            trigger: RunTrigger::Signal {
                message_id: req.message_id,
                agent_member_id: agent.member_id,
            },
            addressing: Addressing::Signal,
            requested: None,
            wake_reason: Some(momo_agent::SIGNAL_WAKE_REASON),
            queued_action: SIGNAL_QUEUED_ACTION,
            announce_offline_queue: false,
            invoker: None,
            signal: Some(req.signal),
        },
        hosted_connection_id,
        &routing,
        &mut context_window,
    )
    .await
}

/// The server-filled invoker fields of one job (PX3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TurnInvoker {
    pub relation: teammate_call::InvokerRelation,
    pub display_name: String,
    /// 「확인 뒤 전달」: the owner who forwarded it.
    pub forwarded_by: Option<String>,
}

/// The delegated user of an app-attached agent's job: the trigger's author, and
/// only when that author is the agent's connector owner. The delivery gates
/// already refuse anyone else on the mention and thread-wake paths; the
/// granted-card path rebuilds its job from a stored `author_member_id` with no
/// gate in between, so the check is repeated here rather than assumed.
fn delegated_app_user(agent: &MentionCandidate, author_member_id: Uuid) -> Option<Uuid> {
    agent
        .connector_owner
        .as_ref()
        .filter(|connector| connector.owner_member_id == author_member_id)
        .map(|_| author_member_id)
}

/// ADR-0113 증보 2 E5 (#3945): put the delegated user's live app consents on a
/// mention job — evidence and audit, never enforcement (that is the executing
/// path's job). Only an agent with apps attached gets the key; a job whose
/// author is not the connector owner gets an empty list.
async fn attach_app_tool_grants_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    trigger: &MentionTrigger<'_>,
    agent: &MentionCandidate,
    payload: &mut Value,
) -> Result<(), DbError> {
    if agent.connector_owner.is_none() {
        return Ok(());
    }
    // ADR-0216 증보 D22 · I-8 (R33): a message a developer token sent is not the person's
    // consent — its job carries no app grants, in a new DM or an old one. Read from the stored
    // row, so the granted-card path (which rebuilds its trigger) is held the same way. Fails
    // closed: a trigger row this transaction cannot see grants nothing.
    let sent_by_person: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM message \
          WHERE id = $1 AND workspace_id = $2 AND sent_via IS NULL)",
    )
    .bind(trigger.message_id)
    .bind(workspace_id)
    .fetch_one(&mut *conn)
    .await?;
    let grants = match delegated_app_user(agent, trigger.author_member_id) {
        Some(member) if sent_by_person => {
            momo_agent::load_app_tool_grants_for_agent_in_tx(
                &mut *conn,
                workspace_id,
                agent.member_id,
                member,
            )
            .await?
        }
        _ => Vec::new(),
    };
    momo_agent::attach_tool_grants(payload, &grants);
    Ok(())
}

/// Write one agent turn inside the send transaction: run → job → hosted inbox
/// reference | managed wake broadcast → rail opening frame → audit.
///
/// `Ok(None)` is an idempotency hit: the unique `(workspace_id,
/// idempotency_key)` index says this trigger already produced a run. Swift
/// returns early on exactly this (`guard let first = rows.first`), so no second
/// job and no second audit row — otherwise a replay would queue a second turn
/// for an answer that already exists.
#[allow(clippy::too_many_arguments)]
pub(super) async fn enqueue_turn_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    trigger: &MentionTrigger<'_>,
    agent: &MentionCandidate,
    turn: Turn<'_>,
    hosted_connection_id: Option<Uuid>,
    routing: &MentionRouting,
    context_window: &mut Option<Vec<Value>>,
) -> Result<Option<QueuedMention>, DbError> {
    // #7757 (ADR-0228 D3 · 로9 구독 차례): per-login / per-requester admission for classified
    // team subscription agents. Personal agents and team API-key agents return `NotApplicable`.
    let team_sub_turn = if turn.signal.is_none() {
        match momo_agent::team_subscription::admit_team_subscription_turn_in_tx(
            &mut *conn,
            send.workspace_id,
            agent.member_id,
            send.author_member_id,
        )
        .await?
        {
            momo_agent::team_subscription::TeamSubscriptionEnqueueDecision::NotApplicable => None,
            momo_agent::team_subscription::TeamSubscriptionEnqueueDecision::Admitted {
                login_key,
                login_generation,
            } => Some((login_key, login_generation)),
            momo_agent::team_subscription::TeamSubscriptionEnqueueDecision::Refused(refusal) => {
                if turn.addressing == Addressing::ThreadReply {
                    wake_audit(
                        &mut *conn,
                        send,
                        trigger,
                        agent,
                        THREAD_WAKE_SKIPPED_ACTION,
                        refusal.skip_reason(),
                        None,
                    )
                    .await?;
                } else if let Addressing::FollowUp(rule) = turn.addressing {
                    follow::skipped_in_tx(&mut *conn, send, agent, rule, refusal.skip_reason())
                        .await?;
                } else {
                    skip(
                        &mut *conn,
                        send,
                        trigger,
                        agent,
                        turn.addressing,
                        refusal.skip_reason(),
                    )
                    .await?;
                }
                return Ok(None);
            }
        }
    } else {
        // #7757 (ADR-0228 D3): webhook signals have a synthetic non-human author and no
        // per-requester attribution rule yet. Fail closed for classified team subscription
        // agents so signals never bypass owner_unavailable stops, 0 limits, or requester caps.
        if momo_agent::team_subscription::resolve_team_subscription_target_in_tx(
            &mut *conn,
            send.workspace_id,
            agent.member_id,
        )
        .await?
        .is_some()
        {
            skip(
                &mut *conn,
                send,
                trigger,
                agent,
                turn.addressing,
                momo_agent::team_subscription::SKIP_TEAM_SUBSCRIPTION_SIGNAL_UNSUPPORTED,
            )
            .await?;
            return Ok(None);
        }
        None
    };

    let idempotency_key = turn.trigger.idempotency_key();
    let mut input = mention_run_input(
        trigger,
        agent.member_id,
        &idempotency_key,
        None,
        0,
        turn.requested,
    );
    stamp_addressing(&mut input, turn.addressing);
    if let (Some(meta), Some(object)) = (turn.signal.as_ref(), input.as_object_mut()) {
        object.insert(
            "wake_reason".into(),
            Value::String(momo_agent::SIGNAL_WAKE_REASON.to_string()),
        );
        object.insert(
            "signal".into(),
            serde_json::json!({
                "id": meta.signal_id.to_string(),
                "address_id": meta.address_id.to_string(),
                "group_key": meta.group_key,
            }),
        );
    }
    let created = create_agent_run_from_in_tx(
        &mut *conn,
        send.workspace_id,
        NewAgentRun {
            channel_id: send.channel_id,
            trigger: turn.trigger,
            parent_run_id: None,
            max_steps: agent.max_run_steps,
            depth: 0,
            input,
        },
        send.run_origin(),
    )
    .await?;
    if !created.created {
        return Ok(None);
    }
    if let Some((login_key, login_generation)) = team_sub_turn {
        momo_agent::team_subscription::record_team_subscription_turn_in_tx(
            &mut *conn,
            send.workspace_id,
            created.id,
            agent.member_id,
            send.channel_id,
            send.author_member_id,
            &login_key,
            login_generation,
        )
        .await?;
    }

    let signal_window;
    let window = if turn.signal.is_some() {
        signal_window = momo_messaging::agent_signal_thread_context_window_in_tx(
            &mut *conn,
            send.channel_id,
            send.message_id,
            send.context_max_messages,
        )
        .await?;
        signal_window.as_slice()
    } else {
        if context_window.is_none() {
            *context_window = Some(
                agent_context_window_for_member_in_tx(
                    &mut *conn,
                    send.channel_id,
                    send.message_id,
                    send.context_max_messages,
                    Some(agent.member_id),
                )
                .await?,
            );
        }
        context_window.as_deref().unwrap_or_default()
    };

    // A hosted turn is a `gateway` job whatever the instance mode is: the
    // Agent Port's claim is the gateway claim's hosted branch, and using a
    // second method would need a second consumer.
    let hosted = hosted_connection_id.is_some();
    let delivery = if hosted || send.gateway_enabled {
        MENTION_JOB_METHOD_GATEWAY
    } else {
        "worker"
    };
    let mut payload = mention_job_payload(trigger, agent, routing, created.id, window, 0, delivery);
    if turn.signal.is_none() {
        attach_app_tool_grants_in_tx(&mut *conn, send.workspace_id, trigger, agent, &mut payload)
            .await?;
    }
    if let (Some(reason), Some(object)) = (turn.wake_reason, payload.as_object_mut()) {
        object.insert("wake_reason".into(), Value::String(reason.to_string()));
    }
    if let (Some(meta), Some(object)) = (turn.signal.as_ref(), payload.as_object_mut()) {
        object.insert(
            "signal".into(),
            serde_json::json!({
                "id": meta.signal_id.to_string(),
                "address_id": meta.address_id.to_string(),
                "group_key": meta.group_key,
            }),
        );
    }
    // #6760 (PX3): only a personal external connection's job gets the invoker fields.
    if let Some(invoker) = turn.invoker.as_ref() {
        teammate_call::stamp_invoker(
            &mut payload,
            invoker.relation,
            &invoker.display_name,
            invoker.forwarded_by.as_deref(),
        );
    }
    let method = if hosted || send.gateway_enabled {
        MENTION_JOB_METHOD_GATEWAY
    } else {
        MENTION_JOB_METHOD_WORKER
    };
    let job_outbox_id = momo_outbox::emit_outbox(
        &mut *conn,
        send.workspace_id,
        momo_outbox::OutboxKind::AgentJob,
        method,
        &payload,
        // L4 §3.5: partition_key = agent_member_id is what serializes one
        // agent's turns; the worker's claim depends on it.
        Some(agent.member_id),
    )
    .await?;

    // The hosted inbox reference for this job — **in this transaction**, so
    // a rolled-back mention takes the notification with it and a committed
    // job can never be invisible to the runtime that must claim it.
    //
    // Migration 071 is what makes the pair below safe to write: the FK now
    // binds `outbox.kind`, so the wake broadcast emitted a few lines down
    // for the managed path can never be mistaken for this job row, and the
    // job/run trigger requires `payload.run_id` to equal `created.id`.
    if let Some(connection_id) = hosted_connection_id {
        momo_messaging::append_job_reference_in_tx(
            &mut *conn,
            send.workspace_id,
            agent.member_id,
            connection_id,
            send.channel_id,
            job_outbox_id,
            created.id,
        )
        .await?;
    }

    // The realtime wake-up is the managed gateway's doorbell. A hosted
    // runtime is woken by its own inbox instead, and emitting a broadcast
    // row on the agent's partition key for it would put exactly the
    // kind-confusable row 071 now refuses next to every hosted job.
    if !hosted && send.gateway_enabled {
        let wake = mention_job_broadcast_payload(
            send.workspace_id,
            agent.member_id,
            job_outbox_id,
            created.id,
            &payload,
            send.hlc_ts,
        );
        momo_outbox::emit_outbox(
            &mut *conn,
            send.workspace_id,
            momo_outbox::OutboxKind::Broadcast,
            "publish",
            &wake,
            Some(agent.member_id),
        )
        .await?;
    }

    // The opening frame (goal SRV-B3d). The run row exists and is queued;
    // this is what tells the rail WHEN the turn began, and it is the only
    // frame that can — `isRunOpening` reads nothing else, so a rail that
    // never sees one renders the badge with no elapsed clock.
    //
    // Emitted after the job so the FIFO on this channel reads the way the
    // turn happened, and inside the send transaction so a rolled-back
    // mention cannot leave a turn that never started showing as queued.
    crate::routes::shared::emit_rail_frame(
        &mut *conn,
        send.workspace_id,
        send.channel_id,
        &momo_agent::opening_agent_status_payload(
            momo_agent::AgentRunAddress {
                workspace_id: send.workspace_id,
                channel_id: send.channel_id,
                agent_member_id: agent.member_id,
                run_id: created.id,
            },
            send.hlc_ts,
        ),
    )
    .await?;

    // ADR-0193 D5 — the owner's call is queued on a live connection whose
    // CLI has not reached the Agent Port lately. The job above stays
    // pending (gateway jobs do not expire) and the next `oort_jobs_claim`
    // takes it, so 「이어서 답할게요」 is the true sentence.
    if turn.announce_offline_queue
        && hosted
        && agent
            .owner_only
            .as_ref()
            .is_some_and(|scope| !scope.recently_seen)
    {
        subscription_notice(
            &mut *conn,
            send,
            agent,
            SubscriptionNoticeKind::OfflineQueued,
        )
        .await?;
    }

    if let Some(ignored) = routing.ignored_model_pref.as_deref() {
        // ADR-0131 D2: an ignored inherited preference is only ever visible
        // as audit — never as a client error, and never silently.
        write_audit(
            &mut *conn,
            &AuditEntry::new(send.workspace_id, MODEL_PREF_IGNORED_ACTION)
                .by(send.author_member_id)
                .about(agent.member_id)
                .target("agent_profile", agent.member_id)
                .via_token(send.via_token_id)
                .run(created.id)
                .with_schema(
                    "momo.agent_profile.model_pref.ignored.v1",
                    serde_json::json!({
                        "requested_model": ignored,
                        "selected_model": routing.model,
                        "reason": "not_in_workspace_allowed_models",
                    }),
                ),
        )
        .await?;
    }

    let mut queued_detail = mention_diagnostic_detail(
        trigger,
        agent,
        "queued",
        Some(created.id),
        Some(&idempotency_key),
        Some(routing),
        turn.requested,
    );
    stamp_addressing(&mut queued_detail, turn.addressing);
    write_audit(
        &mut *conn,
        &AuditEntry::new(send.workspace_id, turn.queued_action)
            .by(send.author_member_id)
            .about(agent.member_id)
            .target("message", send.message_id)
            .via_token(send.via_token_id)
            .run(created.id)
            .with_schema(MENTION_DIAGNOSTIC_SCHEMA, queued_detail),
    )
    .await?;

    Ok(Some(QueuedMention {
        agent_member_id: agent.member_id,
        run_id: created.id,
        job_outbox_id,
    }))
}

/// ADR-0162 증보 5 W1~W3 (#3851, 스레드 후속 답글 자동 깨우기) — a human's
/// reply that addressed **no** agent, in a thread an agent opened, wakes that
/// agent as a job.
///
/// Called only from [`route_agent_mentions_in_tx`]'s "nobody was addressed"
/// exit, so the mention path keeps precedence by construction (W1 ②: a reply
/// that mentions any agent — the opener included — is the mention path's, and a
/// 1:1 DM's bare utterance is the DM rule's). Its callers' own guards hold too:
/// a real insert (`!deduped`), a `text` message, a non-empty body.
///
/// Every refusal is **silent** — an audit row at most, never a timeline line,
/// never the in-place approval card (W1 「같은 관문… 조용히」, G6 ⑦·⑮): the
/// person replied in a thread, they did not call the agent.
///
/// The loop guard is doubled like the DM rule's: the agent **credential** is
/// refused here, and the **roster** (`member.kind = 'human'`) is required by
/// [`load_thread_wake_target_in_tx`]. Two agents answering each other in a
/// thread would otherwise wake each other forever.
///
/// Before that the reply goes on with what its author called an agent for that came in by an invite (증보 22 WK6 ④,
/// #8092), whoever opened the thread; `queued` is told of the requests it begins there.
async fn wake_thread_opener_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    candidates: &[MentionCandidate],
    queued: &mut Vec<QueuedMention>,
    handed: &mut Vec<Uuid>,
) -> Result<Option<QueuedMention>, DbError> {
    let Some(root_id) = send.root_id else {
        return Ok(None);
    };
    if send.author_is_agent {
        return Ok(None);
    }
    let opener = load_thread_wake_target_in_tx(
        &mut *conn,
        send.workspace_id,
        send.channel_id,
        root_id,
        send.message_id,
        send.message_seq,
        send.author_member_id,
    )
    .await?;
    let wrote_on = invited_requests::lines_go_on_in_thread_in_tx(
        &mut *conn, send, candidates, root_id, opener,
    )
    .await?;
    handed.extend(wrote_on.handed);
    queued.extend(wrote_on.queued);
    let Some(opener) = opener.filter(|_| !wrote_on.opener_has_it) else {
        return Ok(None);
    };
    // A suspended or deleted opener is not a candidate: nobody to wake.
    let Some(agent) = candidates
        .iter()
        .find(|candidate| candidate.member_id == opener)
    else {
        return Ok(None);
    };
    // W3: the owner's switch. Off is silent and writes nothing at all — not
    // even an audit row per reply in a busy thread.
    if !agent.thread_reply_wake {
        return Ok(None);
    }

    let trigger = MentionTrigger {
        workspace_id: send.workspace_id,
        channel_id: send.channel_id,
        message_id: send.message_id,
        message_seq: send.message_seq,
        author_member_id: send.author_member_id,
        body: send.body,
        hlc_ts: send.hlc_ts,
    };
    // #6760 (ADR-0193 D19 증보 T6): a thread-reply wake is a teammate's call too and is
    // judged by the same value. A wake is never a confirmation request (nobody named the
    // agent), so 「확인 뒤 전달」 wakes nothing — silently, with its audit row.
    let teammate = teammate_call_route_in_tx(&mut *conn, send, agent).await?;
    if let Some(outcome) = wake_closed(teammate) {
        wake_audit(
            &mut *conn,
            send,
            &trigger,
            agent,
            THREAD_WAKE_SKIPPED_ACTION,
            SKIP_TEAMMATE_CALL_CLOSED,
            None,
        )
        .await?;
        record_teammate_call(&mut *conn, send, agent, None, outcome).await?;
        return Ok(None);
    }
    let gate = message_gate_in_tx(conn, agent, send, Addressing::ThreadReply).await?;
    let DeliveryGate::Open {
        hosted_connection_id,
    } = gate
    else {
        wake_audit(
            &mut *conn,
            send,
            &trigger,
            agent,
            THREAD_WAKE_SKIPPED_ACTION,
            gate.skip_reason(),
            None,
        )
        .await?;
        return Ok(None);
    };

    // 깨우기의 문(ADR-0241 D6). 기다리는 차례에 합치기 전에 봐요. 쓸 모델이 없으면 새 차례는 못 열어도 기다리는 차례에는 합쳐져요. 그때는 합치지만
    // 않고, 지금 모델이 없을 때의 끝으로 가요.
    let kept_away = owner_keeps_away_in_tx(conn, send, agent).await?;
    if kept_away && wakes_with_a_model(agent, send) {
        wake_audit(
            &mut *conn,
            send,
            &trigger,
            agent,
            THREAD_WAKE_SKIPPED_ACTION,
            closed_call_word(agent),
            None,
        )
        .await?;
        record_teammate_call(&mut *conn, send, agent, None, OUTCOME_CLOSED).await?;
        return Ok(None);
    }

    // An agent that came in by an invite: this person's own waiting request takes the reply, whole, or the reply is a
    // request of its own (증보 22 WK6 ④, #8092). W2 below only refreshes the conversation, so it is not for it.
    let invited =
        invited_requests::is_invited_in_tx(&mut *conn, send.workspace_id, hosted_connection_id)
            .await?;
    if invited && !kept_away {
        let place = momo_agent::invited_request::RequestPlace::Thread(root_id);
        if let Joined::Run(run_id) =
            invited_requests::join_own_request_in_tx(&mut *conn, send, agent, place).await?
        {
            handed.push(agent.member_id);
            thread_coalesced_audit(&mut *conn, send, agent, run_id).await?;
            return Ok(None);
        }
    }

    // W2 합치기: a turn of this agent in this thread that nobody has picked up
    // yet takes this reply into the conversation it answers from.
    //
    // #3855 review: the job's `recent_messages` is a snapshot taken when it was
    // queued, and the managed worker and the gateway claim answer from that
    // snapshot alone — so folding the reply in without re-reading it would drop
    // the reply from every turn. The job row is locked by the lookup (claimers
    // skip it until this send commits), and the snapshot is re-read here,
    // anchored on this reply, in the same transaction.
    let pending = if kept_away {
        None
    } else if is_team_ai(agent) {
        // The team AI answers from the messages its job names, and only from one person's.
        if let Some((action, reason, run_id)) =
            team_ai_reply_without_a_turn_in_tx(&mut *conn, send, agent, root_id).await?
        {
            // 다른 사람에게 한 말은 기다리던 일에 넣지 않아요. 허락도 묻지 않아요.
            if action != THREAD_WAKE_SKIPPED_ACTION {
                handed.push(agent.member_id);
            }
            wake_audit(
                &mut *conn,
                send,
                &trigger,
                agent,
                action,
                reason,
                Some(run_id),
            )
            .await?;
            return Ok(None);
        }
        None
    } else if invited {
        None
    } else {
        find_unclaimed_thread_run_in_tx(
            &mut *conn,
            send.workspace_id,
            agent.member_id,
            send.channel_id,
            root_id,
        )
        .await?
    };
    // A teammate's wake must stay revocable independently of a queued
    // owner turn in this thread. Only fold calls by the same person.
    use teammate_call::server::{queued_call_in_tx, Call};
    let pending = match pending {
        Some(turn) if agent.classification == Some(momo_agent::AgentClassification::Personal) => {
            match queued_call_in_tx(conn, send.workspace_id, agent.member_id, Some(turn.run_id))
                .await?
            {
                Call::Other => Some(turn),
                Call::Allowed { caller, .. } if caller == send.author_member_id => Some(turn),
                _ => None,
            }
        }
        other => other,
    };
    if let Some(pending) = pending {
        let window = agent_context_window_for_member_in_tx(
            &mut *conn,
            send.channel_id,
            send.message_id,
            send.context_max_messages,
            Some(agent.member_id),
        )
        .await?;
        let refreshed = momo_outbox::refresh_pending_agent_job_recent_messages_in_tx(
            &mut *conn,
            send.workspace_id,
            pending.job_outbox_id,
            &Value::Array(window),
        )
        .await?;
        if refreshed {
            handed.push(agent.member_id);
            wake_audit(
                &mut *conn,
                send,
                &trigger,
                agent,
                THREAD_WAKE_COALESCED_ACTION,
                "coalesced_into_queued_run",
                Some(pending.run_id),
            )
            .await?;
            return Ok(None);
        }
        // Unreachable while the row lock holds; if the job was taken after
        // all, this reply gets a turn of its own rather than none.
    }

    // No request tier (see [`Turn::requested`]), so the agent's own preferences
    // decide; an unusable one is ignored-with-audit, exactly as for a mention.
    let routing = match resolve_mention_routing_with_shared_runner(
        agent,
        None,
        send.shared_runner_allowed_models,
    ) {
        Ok(routing) => routing,
        Err(_) => {
            wake_audit(
                &mut *conn,
                send,
                &trigger,
                agent,
                THREAD_WAKE_SKIPPED_ACTION,
                "routing_unavailable",
                None,
            )
            .await?;
            return Ok(None);
        }
    };
    let mut context_window = None;
    let invoker = match teammate {
        Some(route) => turn_invoker_in_tx(&mut *conn, send, agent, route).await?,
        None => None,
    };
    let queued = enqueue_turn_in_tx(
        &mut *conn,
        send,
        &trigger,
        agent,
        Turn {
            trigger: RunTrigger::ThreadReply {
                message_id: send.message_id,
                agent_member_id: agent.member_id,
            },
            addressing: Addressing::ThreadReply,
            requested: None,
            wake_reason: Some(THREAD_REPLY_WAKE_REASON),
            queued_action: THREAD_WAKE_QUEUED_ACTION,
            announce_offline_queue: false,
            invoker,
            signal: None,
        },
        hosted_connection_id,
        &routing,
        &mut context_window,
    )
    .await?;
    if queued.is_some() {
        handed.push(agent.member_id);
        if teammate == Some(TeammateRoute::Teammate) {
            record_teammate_call(&mut *conn, send, agent, hosted_connection_id, "job_created")
                .await?;
        }
    }
    Ok(queued)
}

/// Is this agent the workspace's team AI (its switch on or off)?
fn is_team_ai(agent: &MentionCandidate) -> bool {
    TeamAiWorkspace::from_settings(&agent.workspace_settings).is_team_ai(agent.member_id)
}

/// ADR-0245 CQ8 (#8097) — may this reply in the thread `root_id` go without a turn of the team AI's own?
/// If so, the audit row that says why, and the run it is about. While a turn waits there:
///
/// * a reply that **calls somebody else** with an `@` was said to them. It starts nothing — a turn that
///   waits keeps a new one from starting (ADR-0162 증보 5 W2), whoever's it is — and its words are in
///   nobody's request, so the row is a `skipped` one: `coalesced` says that the run answered it
///   (`momo_agent::entangled`);
/// * a reply that calls the team AI as well (「@oort-helper야 @민수에게 보낼 안내도 써 줘」), or that only
///   **quotes** somebody else (「이것도 고쳐 줘」), may be a request: it is mixed into nothing and gets its
///   own turn;
/// * any other joins the sender's own waiting turn.
///
/// With no turn waiting the reply wakes the team AI, whomever it calls (W1).
async fn team_ai_reply_without_a_turn_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    root_id: Uuid,
) -> Result<Option<(&'static str, &'static str, Uuid)>, DbError> {
    let said_to = speaks_to_another_in_tx(
        &mut *conn,
        send.workspace_id,
        send.message_id,
        agent.member_id,
    )
    .await?;
    if said_to.calls && !said_to.calls_listener {
        let waiting = find_unclaimed_thread_run_in_tx(
            &mut *conn,
            send.workspace_id,
            agent.member_id,
            send.channel_id,
            root_id,
        )
        .await?;
        return Ok(waiting.map(|turn| {
            (
                THREAD_WAKE_SKIPPED_ACTION,
                SKIP_SAID_TO_ANOTHER,
                turn.run_id,
            )
        }));
    }
    if said_to.at_all() {
        return Ok(None);
    }
    let joined =
        join_team_ai_turn_in_tx(&mut *conn, send, agent, FoldPlace::Thread(root_id)).await?;
    Ok(joined.map(|run_id| {
        (
            THREAD_WAKE_COALESCED_ACTION,
            "coalesced_into_queued_run",
            run_id,
        )
    }))
}

/// ADR-0245 CQ8 (#8097) — fold this message into the sender's own team AI turn that nothing has
/// started, and say which run took it. `None` means nothing took it, and the message gets a turn of its
/// own.
///
/// In a thread the turn must have begun as a request to the team AI: one whose own message calls or quotes
/// somebody else takes nothing in. In a 1:1 there is nobody else to speak to, so a name there is a word of
/// the request; and a turn a line without a mention started was said to the team AI by [`follow`]'s rules.
///
/// The team AI's model is shown the message that called it and the ones its job names, never the
/// conversation. So the fold has to write the name down, and it must not promise what the model will not
/// be shown: when the messages together are longer than one turn (or carry more files than it lists),
/// this one waits for its own.
async fn join_team_ai_turn_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    place: FoldPlace,
) -> Result<Option<Uuid>, DbError> {
    let mut waiting = None;
    for turn in find_unclaimed_team_ai_turns_in_tx(
        &mut *conn,
        send.workspace_id,
        agent.member_id,
        send.channel_id,
        send.message_id,
        place,
    )
    .await?
    {
        let said_to_the_team_ai = !matches!(place, FoldPlace::Thread(_))
            || !speaks_to_another_in_tx(
                &mut *conn,
                send.workspace_id,
                turn.trigger_message_id,
                agent.member_id,
            )
            .await?
            .at_all();
        if said_to_the_team_ai {
            waiting = Some(turn);
            break;
        }
    }
    let Some(turn) = waiting else {
        return Ok(None);
    };
    // A 「만들기」 request is a turn of its own whichever of the two carries it (see the DM rule above).
    for message_id in [send.message_id, turn.trigger_message_id] {
        if momo_messaging::message_is_make_request_in_tx(&mut *conn, send.workspace_id, message_id)
            .await?
        {
            return Ok(None);
        }
    }
    let mut folded = turn.folded_message_ids;
    folded.push(send.message_id);
    let request = team_ai_request::request_text_in_tx(
        &mut *conn,
        send.workspace_id,
        turn.trigger_message_id,
        &folded,
        true,
    )
    .await?;
    if !request.whole {
        return Ok(None);
    }
    let window = agent_context_window_for_member_in_tx(
        &mut *conn,
        send.channel_id,
        send.message_id,
        send.context_max_messages,
        Some(agent.member_id),
    )
    .await?;
    let joined = momo_outbox::fold_message_into_pending_agent_job_in_tx(
        &mut *conn,
        send.workspace_id,
        turn.job_outbox_id,
        &Value::Array(window),
        send.message_id,
    )
    .await?;
    Ok(joined.then_some(turn.run_id))
}

/// The audit row of a DM message that joined a waiting turn instead of starting one.
async fn dm_coalesced_audit(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    trigger: &MentionTrigger<'_>,
    agent: &MentionCandidate,
    run_id: Uuid,
) -> Result<(), DbError> {
    coalesced_call_audit(
        conn,
        send,
        trigger,
        agent,
        run_id,
        Addressing::DirectMessage,
    )
    .await
}

async fn coalesced_call_audit(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    trigger: &MentionTrigger<'_>,
    agent: &MentionCandidate,
    run_id: Uuid,
    addressing: Addressing,
) -> Result<(), DbError> {
    let action = if send.root_id.is_some() {
        THREAD_WAKE_COALESCED_ACTION
    } else {
        DM_COALESCED_ACTION
    };
    let mut detail = mention_diagnostic_detail(
        trigger,
        agent,
        "coalesced_into_queued_run",
        Some(run_id),
        None,
        None,
        None,
    );
    stamp_addressing(&mut detail, addressing);
    write_audit(
        conn,
        &AuditEntry::new(send.workspace_id, action)
            .by(send.author_member_id)
            .about(agent.member_id)
            .target("message", send.message_id)
            .via_token(send.via_token_id)
            .run(run_id)
            .with_schema(MENTION_DIAGNOSTIC_SCHEMA, detail),
    )
    .await?;
    Ok(())
}

/// The audit row of a wake that did not start a turn. Same diagnostic schema
/// as the mention outcomes, so one query answers "what happened to this reply";
/// ids only — the reply's body is never copied into the audit detail.
async fn wake_audit(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    trigger: &MentionTrigger<'_>,
    agent: &MentionCandidate,
    action: &'static str,
    reason: &str,
    run_id: Option<Uuid>,
) -> Result<(), DbError> {
    let mut detail = mention_diagnostic_detail(trigger, agent, reason, run_id, None, None, None);
    stamp_addressing(&mut detail, Addressing::ThreadReply);
    let mut entry = AuditEntry::new(send.workspace_id, action)
        .by(send.author_member_id)
        .about(agent.member_id)
        .target("message", send.message_id)
        .via_token(send.via_token_id)
        .with_schema(MENTION_DIAGNOSTIC_SCHEMA, detail);
    if let Some(run_id) = run_id {
        entry = entry.run(run_id);
    }
    write_audit(conn, &entry).await?;
    Ok(())
}

/// The audit row of a line in a thread that joined its author's own waiting request.
pub(super) async fn thread_coalesced_audit(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    run_id: Uuid,
) -> Result<(), DbError> {
    let (action, why) = (THREAD_WAKE_COALESCED_ACTION, "coalesced_into_queued_run");
    thread_line_audit(conn, send, agent, action, why, Some(run_id)).await
}

/// The audit row of a plain line in a thread, for this agent ([`wake_audit`]).
pub(super) async fn thread_line_audit(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    action: &'static str,
    reason: &str,
    run_id: Option<Uuid>,
) -> Result<(), DbError> {
    let trigger = MentionTrigger {
        workspace_id: send.workspace_id,
        channel_id: send.channel_id,
        message_id: send.message_id,
        message_seq: send.message_seq,
        author_member_id: send.author_member_id,
        body: send.body,
        hlc_ts: send.hlc_ts,
    };
    wake_audit(conn, send, &trigger, agent, action, reason, run_id).await
}

/// The gate of W1 for a plain reply of this person, asked for a line that goes on with their call.
pub(super) async fn thread_reply_gate_in_tx(
    conn: &mut PgConnection,
    agent: &MentionCandidate,
    send: &MentionSend<'_>,
) -> Result<DeliveryGate, DbError> {
    message_gate_in_tx(conn, agent, send, Addressing::ThreadReply).await
}

/// 이름을 적지 않은 글이 이 에이전트를 깨우지 않는 까닭이에요. 아무도 부르지 않았으니 「확인 뒤 전달」도 묻지 않아요.
/// 게시와 예약의 사전 확인이 함께 써요.
pub(super) fn wake_closed(route: Option<TeammateRoute>) -> Option<&'static str> {
    match route {
        Some(TeammateRoute::Closed(_)) => Some(OUTCOME_CLOSED),
        Some(TeammateRoute::ConfirmFirst) => Some("wake_not_forwarded"),
        _ => None,
    }
}

/// 이 채널에서 쓰기로 승인하기 전인 에이전트를 부르면 그 자리에 승인 카드가 뜰 수 있나요(증보 5 G1).
/// 게시와 예약의 사전 확인이 함께 써요.
fn may_raise_card(
    agent: &MentionCandidate,
    send: &MentionSend<'_>,
    in_dm: bool,
    addressing: Addressing,
) -> bool {
    send.inplace_grant_enabled
        && agent.personal_external.is_none()
        && send.author_is_human
        && !send.author_is_agent
        && !in_dm
        && addressing == Addressing::Mention
        && !agent.paused
}

/// 예약한 글은 아직 글 번호가 없어요. 게시 때와 같은 순서로 태그와 1:1, 이름, 스레드를 보고 받을 수 있는 에이전트만
/// 확인해요(ADR-0251 5절). 게시할 때는 보내기 길에서 다시 봐요.
pub(crate) async fn scheduled_consent_in_tx(
    conn: &mut PgConnection,
    state: &crate::AppState,
    row: &momo_messaging::ScheduledMessage,
) -> Result<Result<(), ApiError>, DbError> {
    let consent = super::ai_consent::Config::from_state(state);
    let (ws, room, me) = (row.workspace_id, row.channel_id, row.author_member_id);
    let Some(body) = row.body.as_deref().filter(|body| !body.is_empty()) else {
        return Ok(Ok(()));
    };
    if !consent.is_on_in_tx(conn, ws).await? {
        return Ok(Ok(()));
    }
    let candidates = load_mention_candidates_in_tx(conn, ws, room).await?;
    if candidates.is_empty() {
        return Ok(Ok(()));
    }
    let audience = load_dm_audience_in_tx(conn, room).await?;
    let dm = match resolve_dm_addressing(&audience, me, false) {
        DmAddressing::Addressed(id) => Some(id),
        _ => None,
    };
    let trial = state.cohosted.config.attest();
    let send = MentionSend {
        inplace_grant_enabled: state.mentions.hosted_inplace_grant_enabled,
        ..admission_send(state, ws, room, me, Uuid::nil(), i64::MAX, body, &trial)
    };
    let mut called = addressed_agents(&candidates, body, dm);
    // 볼 수 없는 에이전트는 부르지 않은 것과 같아요. 게시할 때처럼 이름과 스레드를 보기 전에 빼요.
    let named: Vec<Uuid> = called.iter().map(|(agent, _)| agent.member_id).collect();
    let visible = momo_messaging::members_visible_to_viewer_in_tx(conn, ws, me, &named).await?;
    called.retain(|(agent, _)| visible.contains(&agent.member_id));
    if called.is_empty() {
        let seated = momo_agent::dm_follow::agents_that_follow(&audience, me);
        let (here, elsewhere): (Vec<_>, Vec<_>) = candidates
            .iter()
            .partition(|agent| seated.contains(&agent.member_id));
        if !here.is_empty() {
            called.extend(
                follow::called_by_name_in_tx(conn, &send, &here, &elsewhere)
                    .await?
                    .map(|agent| (agent.clone(), Addressing::FollowUp(WakeRule::Name))),
            );
        }
    }
    if let Some(root) = row.root_id.filter(|_| called.is_empty()) {
        let opener =
            load_thread_wake_target_in_tx(conn, ws, room, root, Uuid::nil(), i64::MAX, me).await?;
        let opener = candidates
            .iter()
            .find(|agent| Some(agent.member_id) == opener && agent.thread_reply_wake);
        if let Some(agent) = opener {
            if !momo_agent::dm_follow::answers_only_when_called_in_tx(
                conn,
                ws,
                room,
                agent.member_id,
            )
            .await?
            {
                called.push((agent.clone(), Addressing::ThreadReply));
            }
        }
    }
    let ids: Vec<Uuid> = called.iter().map(|(agent, _)| agent.member_id).collect();
    let visible = momo_messaging::members_visible_to_viewer_in_tx(conn, ws, me, &ids).await?;
    called.retain(|(agent, _)| visible.contains(&agent.member_id));
    let people: Vec<Uuid> = audience
        .participants
        .iter()
        .filter(|seat| !seat.is_agent)
        .map(|seat| seat.member_id)
        .collect();
    let models = send.shared_runner_allowed_models;
    let mut handed = Vec::new();
    for (agent, addressing) in called {
        let teammate = teammate_call_route_in_tx(conn, &send, &agent).await?;
        let closed = if addressing == Addressing::Mention || addressing == Addressing::DirectMessage
        {
            matches!(teammate, Some(TeammateRoute::Closed(_)))
        } else {
            wake_closed(teammate).is_some()
        };
        if closed {
            continue;
        }
        // 아직 자리에 없는 에이전트를 태그하면 들어와도 되는지 먼저 물어요.
        let joins = audience.is_dm
            && !agent.is_channel_member
            && addressing == Addressing::Mention
            && super::dm_agents::has_somebody_to_ask(&people, me)
            && may_be_let_in_in_tx(conn, &send, &agent).await?;
        let answers = resolve_mention_routing_with_shared_runner(&agent, None, models).is_ok();
        // 이미 묻고 있거나 오늘 더 물을 수 없으면 게시해도 건네지 않아요.
        if joins
            && answers
            && super::dm_agents::would_hold_back_in_tx(conn, ws, room, agent.member_id, me, &people)
                .await?
        {
            continue;
        }
        let gets_it = match message_gate_in_tx(conn, &agent, &send, addressing).await? {
            DeliveryGate::Open { .. } => answers,
            DeliveryGate::PersonalAgent(None) => !agent.paused,
            DeliveryGate::HostedChannelUnapproved => {
                answers
                    && may_raise_card(&agent, &send, audience.is_dm, addressing)
                    && card_takes_a_call_in_tx(conn, ws, room, &agent).await?
            }
            _ => false,
        };
        // 주인이 나를 차단했으면 게시할 때도 건네지 않아요(ADR-0241 D6). 건네지 않는 에이전트의 허락은 묻지 않아요.
        if ((joins && answers) || gets_it) && !owner_keeps_away_in_tx(conn, &send, &agent).await? {
            handed.push(agent.member_id);
        }
    }
    consent.check_in_tx(conn, ws, me, &handed).await
}

/// **Where the two ways of addressing an agent meet — and the only place they
/// are allowed to.**
///
/// A message can reach an agent two ways now: it named the agent (`@handle`, the
/// display name, or the id — `momo_messaging::contains_mention`), or it was said
/// in a 1:1 DM with that agent (`momo_agent::dm`). This is a **union keyed on
/// `member_id`**, never a concatenation:
///
/// * `@hermes 안녕` typed *inside the DM with hermes* satisfies both rules and
///   must still produce exactly **one** run. The `mention:<message>:<agent>` run
///   key would also collapse it at the INSERT, but only after a second
///   context-window read and a second audit row had already been spent — and
///   "the SoT will catch it" is not a reason to hand it a duplicate.
/// * the explicit mention **wins the label**: when a human typed the handle,
///   `addressing = "mention"` is the true record of what happened, and the DM
///   rule did not need to do anything.
/// * `dm_target` that is not a live agent candidate (suspended, deleted, or
///   simply not an agent) addresses nobody. Fail closed.
///
/// Pure so the composition can be pinned without a database — the docker gate is
/// not part of `cargo test`.
fn addressed_agents(
    candidates: &[MentionCandidate],
    body: &str,
    dm_target: Option<Uuid>,
) -> Vec<(MentionCandidate, Addressing)> {
    let mut addressed: Vec<(MentionCandidate, Addressing)> = candidates
        .iter()
        .filter(|candidate| {
            contains_mention_with_aliases(
                body,
                &candidate.handle,
                &candidate.display_name,
                candidate.member_id,
                &candidate.aliases,
            )
        })
        .cloned()
        .map(|candidate| (candidate, Addressing::Mention))
        .collect();

    if let Some(target) = dm_target {
        let already_named = addressed
            .iter()
            .any(|(candidate, _)| candidate.member_id == target);
        if !already_named {
            if let Some(counterpart) = candidates
                .iter()
                .find(|candidate| candidate.member_id == target)
            {
                addressed.push((counterpart.clone(), Addressing::DirectMessage));
            }
        }
    }
    addressed
}

/// Does `body` call this agent by name, as [`addressed_agents`] reads it?
pub(super) fn names_agent(agent: &MentionCandidate, body: &str) -> bool {
    !addressed_agents(std::slice::from_ref(agent), body, None).is_empty()
}

// ---------------------------------------------------------------------------
// ADR-0162 증보 5 G1~G5 (#3857) — the in-place 「이 채널에서 쓰기」 card
// ---------------------------------------------------------------------------

/// What became of a call in a channel that was not approved when this send read the agent.
pub(super) enum InPlaceCard {
    /// Handled: a card was raised, or an existing pending card absorbed this call.
    Stands,
    /// An administrator approved the channel since that read, by seating the agent (증보 20 SY2) or
    /// otherwise. A card would ask for what is given, and could never be approved: the call goes on.
    NotNeeded,
    /// No card can be raised here; the caller writes the old notice line instead.
    Declined,
}

/// What a new card is drawn from, or what becomes of the call when none can be raised. A read: a schedule asks it too.
async fn room_for_a_card_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    connection_id: Uuid,
) -> Result<Result<momo_agent::in_place_grant::InPlaceChannelFacts, InPlaceCard>, DbError> {
    use momo_agent::in_place_grant as grant;

    // A DM, an archived room or a connection that stopped being active and
    // proved since the candidate read: the card would promise a grant the
    // decision could never make.
    let Some(facts) =
        grant::in_place_channel_facts_in_tx(&mut *conn, workspace_id, channel_id, connection_id)
            .await?
    else {
        return Ok(Err(InPlaceCard::Declined));
    };
    if facts.approved_now {
        return Ok(Err(InPlaceCard::NotNeeded));
    }
    if grant::count_pending_in_place_grants_in_tx(&mut *conn, workspace_id, connection_id).await?
        >= grant::MAX_PENDING_IN_PLACE_GRANTS_PER_CONNECTION
        || facts.approved_before >= momo_auth::MAX_HOSTED_APPROVED_CHANNELS
    {
        return Ok(Err(InPlaceCard::Declined));
    }
    Ok(Ok(facts))
}

/// 이 부름을 승인 카드가 받을까요? 기다리는 카드가 있으면 거기 얹힐 자리가, 없으면 새로 띄울 자리가 있어야 해요. 예약의 사전 확인이 잠그지 않고 읽어요.
async fn card_takes_a_call_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent: &MentionCandidate,
) -> Result<bool, DbError> {
    let Some(connection_id) = agent.hosted_active_connection_id else {
        return Ok(false);
    };
    let waiting = momo_agent::in_place_grant::pending_in_place_grant_in_tx(
        &mut *conn,
        workspace_id,
        agent.member_id,
        connection_id,
        channel_id,
    )
    .await?;
    if let Some(card) = waiting {
        return momo_agent::invited_request::card_takes_one_more_in_tx(conn, workspace_id, card)
            .await;
    }
    let room = room_for_a_card_in_tx(conn, workspace_id, channel_id, connection_id).await?;
    Ok(!matches!(room, Err(InPlaceCard::Declined)))
}

/// Raise the in-place channel-grant card for one agent, inside the send
/// transaction.
///
/// What is written, in order (G2):
/// 1. the mention run, **born** `awaiting_approval` with `deadline_at` = the
///    approval's expiry and `input.hold = "channel_grant"`;
/// 2. one `workspace_action` approval of `hosted.channels.grant` naming exactly
///    this channel, proposer = the agent, `origin = "server_in_place"`;
/// 3. the `approval_request` card, in the thread the person spoke in.
///
/// **What is not:** an `agent_job`, a hosted inbox reference, a wake-up. The
/// prompt and the room's recent messages stay on this side of HAP-E3 until a
/// workspace admin approves this channel; the decision route writes the one
/// job ([`enqueue_granted_mention_job_in_tx`]).
///
/// One card per (connection, channel) while pending: a second call in the same
/// room is coalesced (audited, nothing else), and the person's message is still
/// there for the first job's recent-conversation window to read. For an agent that
/// came in by an invite it waits on the card and goes out when the card is approved
/// (증보 22 WK6 ④, #8092) — still no run and no job before that.
pub(super) async fn in_place_grant_card(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    trigger: &MentionTrigger<'_>,
    agent: &MentionCandidate,
    connection_id: Uuid,
) -> Result<InPlaceCard, DbError> {
    use momo_agent::in_place_grant as grant;

    // Every producer of this connection serializes here for the rest of the
    // transaction (the per-connection ceiling below). One room's producers are
    // already serialized by its `channel_seq` row, which the send holds.
    grant::lock_in_place_grant_slot_in_tx(&mut *conn, connection_id).await?;

    if let Some(existing) = grant::pending_in_place_grant_in_tx(
        &mut *conn,
        send.workspace_id,
        agent.member_id,
        connection_id,
        send.channel_id,
    )
    .await?
    {
        if invited_requests::is_invited_in_tx(&mut *conn, send.workspace_id, Some(connection_id))
            .await?
        {
            let waits =
                invited_requests::call_waits_for_card_in_tx(&mut *conn, send, agent, existing)
                    .await?;
            if let Some(card) = waits {
                return Ok(card);
            }
            // The card was decided while this call was on its way: it goes on below as if there had been none.
        } else {
            write_audit(
                &mut *conn,
                &AuditEntry::new(send.workspace_id, grant::AUDIT_IN_PLACE_CARD_COALESCED)
                    .by(send.author_member_id)
                    .about(agent.member_id)
                    .target("message", send.message_id)
                    .via_token(send.via_token_id)
                    .with_schema(
                        grant::AUDIT_IN_PLACE_CARD_SCHEMA,
                        serde_json::json!({
                            "approval_id": existing,
                            "channel_id": send.channel_id,
                            "trigger_message_id": send.message_id,
                        }),
                    ),
            )
            .await?;
            return Ok(InPlaceCard::Stands);
        }
    }
    let facts = match room_for_a_card_in_tx(conn, send.workspace_id, send.channel_id, connection_id)
        .await?
    {
        Ok(facts) => facts,
        Err(instead) => return Ok(instead),
    };
    let Some(action) =
        momo_agent::actions::action_by_id(momo_agent::actions::ACTION_HOSTED_CHANNELS_GRANT)
    else {
        return Ok(InPlaceCard::Declined);
    };

    let now = chrono::Utc::now();
    let expires_at = momo_agent::default_expires_at(now, momo_agent::DEFAULT_TTL_SECONDS);

    let run_trigger = RunTrigger::Mention {
        message_id: send.message_id,
        agent_member_id: agent.member_id,
    };
    let idempotency_key = run_trigger.idempotency_key();
    let mut input = mention_run_input(
        trigger,
        agent.member_id,
        &idempotency_key,
        None,
        0,
        send.routing,
    );
    stamp_addressing(&mut input, Addressing::Mention);
    grant::mark_held_for_channel_grant(&mut input);
    let created = momo_agent::create_held_agent_run_from_in_tx(
        &mut *conn,
        send.workspace_id,
        NewAgentRun {
            channel_id: send.channel_id,
            trigger: run_trigger,
            parent_run_id: None,
            max_steps: agent.max_run_steps,
            depth: 0,
            input,
        },
        expires_at,
        send.run_origin(),
    )
    .await?;
    if !created.created {
        // This trigger already produced its run (a replay the send's own
        // dedupe did not catch): nothing more to write, and no notice either.
        return Ok(InPlaceCard::Stands);
    }

    let payload = grant::in_place_grant_payload(
        agent.member_id,
        send.author_member_id,
        connection_id,
        send.channel_id,
        &facts.name,
        send.message_id,
    );
    // ADR-0204 증보 6 D6-2: the card the server raised in place — a person called the agent in
    // this very channel — is the one `hosted.channels.grant` that is still decided from the
    // banner; the card carries the same answer the push and the `push_action` refusal give.
    let decision =
        momo_agent::actions::decision_mode(momo_agent::ACTION_TYPE_WORKSPACE_ACTION, &payload);
    let approval_id = momo_agent::create_pending_approval_in_tx(
        &mut *conn,
        send.workspace_id,
        momo_agent::NewApproval {
            run_id: created.id,
            channel_id: send.channel_id,
            // The agent is the proposer of record: the grant widens ITS
            // connection, the resolver re-finds it from this id, and a decision
            // requires a human — so self-approval stays structurally impossible.
            requested_by: agent.member_id,
            action_type: momo_agent::ACTION_TYPE_WORKSPACE_ACTION.to_string(),
            payload,
            expires_at,
        },
    )
    .await?;

    let mut props = momo_agent::workspace_action_request_props(
        approval_id,
        created.id,
        send.channel_id,
        action,
        momo_agent::action_block(
            action,
            grant::in_place_grant_rows(&agent.display_name, &agent.handle, &facts),
            None,
        ),
        expires_at,
    );
    if let Some(object) = props.as_object_mut() {
        object.insert(
            "title".into(),
            Value::String(grant::IN_PLACE_GRANT_TITLE.into()),
        );
        object.insert(
            "summary".into(),
            Value::String(grant::IN_PLACE_GRANT_SUMMARY.into()),
        );
        object.insert(
            "origin".into(),
            Value::String(grant::APPROVAL_ORIGIN_SERVER_IN_PLACE.into()),
        );
        object.insert(
            "waiting_text".into(),
            Value::String(grant::IN_PLACE_GRANT_WAITING_TEXT.into()),
        );
        object.insert(
            "requested_for".into(),
            Value::String(send.author_member_id.to_string()),
        );
    }
    momo_agent::actions::stamp_decision_mode(&mut props, decision);
    let card = send_thread_notice_in_tx(
        &mut *conn,
        send.workspace_id,
        NewMessage {
            channel_id: send.channel_id,
            author_member_id: agent.member_id,
            message_type: MessageType::ApprovalRequest,
            body: Some(grant::in_place_grant_body()),
            props,
            // Where the person spoke: their thread, or the main timeline.
            root_id: send.root_id,
            reply_to_id: None,
            // The same derived key an agent's proposal card uses, so the card
            // can never collide with this approval's own rejection or expiry
            // line (both keyed on `approval.id`, same author, same channel).
            client_msg_id: Some(momo_agent::card_client_msg_id(approval_id)),
            run_id: Some(created.id),
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;
    momo_agent::attach_request_message_in_tx(
        &mut *conn,
        send.workspace_id,
        approval_id,
        card.message.id,
    )
    .await?;

    write_audit(
        &mut *conn,
        &AuditEntry::new(send.workspace_id, grant::AUDIT_IN_PLACE_CARD_POSTED)
            .by(send.author_member_id)
            .about(agent.member_id)
            .target("approval", approval_id)
            .via_token(send.via_token_id)
            .run(created.id)
            .with_schema(
                grant::AUDIT_IN_PLACE_CARD_SCHEMA,
                serde_json::json!({
                    "approval_id": approval_id,
                    "run_id": created.id,
                    "channel_id": send.channel_id,
                    "connection_id": connection_id,
                    "trigger_message_id": send.message_id,
                    "card_message_id": card.message.id,
                }),
            ),
    )
    .await?;
    Ok(InPlaceCard::Stands)
}

/// The one `agent_job` an approved in-place card releases (ADR-0162 증보 5 G3-3).
///
/// Called by the decision route **only** after `requeue_run_from_approval_in_tx`
/// returned `true` in the same transaction — that guarded update is the single
/// gate, so a replayed or concurrent decision cannot reach here twice for one
/// run. Built exactly as the mention path builds a hosted job, from what the run
/// recorded at mention time and from the room **as it is now**: the recent
/// conversation is read at approval, so a call coalesced into the pending card
/// is in front of the agent on its first turn (증보 4 J5).
///
/// `Ok(None)` = the agent is no longer a deliverable candidate here; the caller
/// rolls the whole decision back rather than widen a grant with no job behind it.
/// The caller has asked [`granted_caller_is_guest_in_tx`] first.
pub(crate) async fn enqueue_granted_mention_job_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run: &momo_agent::AgentRunRow,
    connection_id: Uuid,
    context_max_messages: i64,
) -> Result<Option<i64>, DbError> {
    let candidates =
        load_mention_candidates_in_tx(&mut *conn, workspace_id, run.channel_id).await?;
    let Some(agent) = candidates
        .iter()
        .find(|candidate| candidate.member_id == run.agent_member_id)
    else {
        return Ok(None);
    };
    let Some(trigger_message_id) = run.trigger_message_id else {
        return Ok(None);
    };
    let text = |key: &str| run.input.get(key).and_then(Value::as_str);
    let body = text("prompt").unwrap_or_default().to_string();
    let Some(author_member_id) = held_caller(run) else {
        return Ok(None);
    };
    let message_seq = run
        .input
        .get("source")
        .and_then(|source| source.get("message_seq"))
        .and_then(Value::as_i64)
        .unwrap_or_default();
    let requested = run.input.get("routing").map(requested_routing);
    // The request tier was judged when the person sent it (a bad one was their
    // 400 then). If the workspace allow-list narrowed while the card waited, the
    // hosted runtime picks its own model anyway; the agent tier decides.
    let routing = match resolve_mention_routing_with_shared_runner(agent, requested.as_ref(), &[]) {
        Ok(routing) => routing,
        Err(_) => match resolve_mention_routing_with_shared_runner(agent, None, &[]) {
            Ok(routing) => routing,
            Err(_) => return Ok(None),
        },
    };
    let now_ms = chrono::Utc::now().timestamp_millis();
    let trigger = MentionTrigger {
        workspace_id,
        channel_id: run.channel_id,
        message_id: trigger_message_id,
        message_seq,
        author_member_id,
        body: &body,
        hlc_ts: now_ms,
    };
    let window = agent_context_window_for_member_in_tx(
        &mut *conn,
        run.channel_id,
        trigger_message_id,
        context_max_messages,
        Some(agent.member_id),
    )
    .await?;
    let mut payload = mention_job_payload(
        &trigger,
        agent,
        &routing,
        run.id,
        &window,
        0,
        MENTION_JOB_METHOD_GATEWAY,
    );
    attach_app_tool_grants_in_tx(&mut *conn, workspace_id, &trigger, agent, &mut payload).await?;
    let job_outbox_id = momo_outbox::emit_outbox(
        &mut *conn,
        workspace_id,
        momo_outbox::OutboxKind::AgentJob,
        MENTION_JOB_METHOD_GATEWAY,
        &payload,
        Some(agent.member_id),
    )
    .await?;
    // The hosted inbox reference (and with it the doorbell), in this
    // transaction — the same pair the mention path writes for a hosted job.
    momo_messaging::append_job_reference_in_tx(
        &mut *conn,
        workspace_id,
        agent.member_id,
        connection_id,
        run.channel_id,
        job_outbox_id,
        run.id,
    )
    .await?;
    // The opening frame: the turn begins now, not when the card was raised.
    crate::routes::shared::emit_rail_frame(
        &mut *conn,
        workspace_id,
        run.channel_id,
        &momo_agent::opening_agent_status_payload(
            momo_agent::AgentRunAddress {
                workspace_id,
                channel_id: run.channel_id,
                agent_member_id: agent.member_id,
                run_id: run.id,
            },
            now_ms,
        ),
    )
    .await?;
    Ok(Some(job_outbox_id))
}

/// What a call asked for, back from the echo of it that was stored ([`RequestedRouting::json_value`]).
pub(super) fn requested_routing(stored: &Value) -> RequestedRouting {
    let word = |key: &str| stored.get(key).and_then(Value::as_str).map(str::to_string);
    RequestedRouting {
        model: word("model"),
        effort: word("effort"),
    }
}

/// Who made the call a held run carries, as the run recorded it.
fn held_caller(run: &momo_agent::AgentRunRow) -> Option<Uuid> {
    run.input
        .get("author_member_id")
        .and_then(Value::as_str)
        .and_then(|id| Uuid::parse_str(id).ok())
}

/// ADR-0219 D8-2 (#8175): is the person whose call an in-place card holds a guest **now**?
/// Approving the card is what sends the call out, so it is asked then.
pub(crate) async fn granted_caller_is_guest_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<bool, DbError> {
    let Some(run) = momo_agent::load_agent_run_in_tx(&mut *conn, workspace_id, run_id).await?
    else {
        return Ok(false);
    };
    let Some(caller) = held_caller(&run) else {
        return Ok(false);
    };
    momo_db::guest::is_guest_in_tx(conn, workspace_id, caller).await
}

/// #6760: the skip reason of a call a personal external connection's seat closed.
const SKIP_TEAMMATE_CALL_CLOSED: &str = "teammate_call_closed";
/// A thread reply that calls somebody else while a turn of the team AI waits in the thread (ADR-0245 CQ8).
const SKIP_SAID_TO_ANOTHER: &str = "said_to_another";

/// `message.props.source` of the 「확인 뒤 전달」 card (ADR-0193 D19 증보 T3).
pub(crate) const TEAMMATE_FORWARD_CARD_SOURCE: &str = "server.teammate_forward.v1";

/// #6760 (PX4): the one predicate for a personal external connection, shared by the
/// mention and the thread-reply wake. `None` = not a personal external connection, or an
/// app-attached agent's non-owner (`delivery_gate` refuses that one first, E3 · D16).
async fn teammate_call_route_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
) -> Result<Option<TeammateRoute>, DbError> {
    let Some(personal) = agent.personal_external.as_ref() else {
        return Ok(None);
    };
    if agent
        .connector_owner
        .as_ref()
        .is_some_and(|connector| connector.owner_member_id != send.author_member_id)
    {
        return Ok(None);
    }
    let registration_enabled =
        momo_settings::member_personal_hosted_connections_enabled(Some(&agent.workspace_settings));
    let (person, guest) = if registration_enabled
        && personal.owner_standing
        && send.author_member_id != personal.owner_member_id
    {
        teammate_call::author_standing_in_tx(
            &mut *conn,
            send.workspace_id,
            send.channel_id,
            send.author_member_id,
        )
        .await?
    } else {
        // The route decides these cases before consulting the author's standing.
        (false, false)
    };
    Ok(Some(teammate_call::teammate_route(
        personal,
        registration_enabled,
        send.author_member_id,
        person && send.author_is_human && !send.author_is_agent,
        guest,
    )))
}

/// 이 개인 에이전트의 주인이 부른 사람을 차단했나(ADR-0241 D6). **새 부름이 들어오는 문에서, 지금의 판정이 「부를 수 있음」인 맨 마지막에만**
/// 물어요. [`message_gate_in_tx`] · [`teammate_call_route_in_tx`] · [`dm_admission_invocable_in_tx`]는 미리 보여 주는 답과 이미 걸린 부름도 써서,
/// 그 안에 넣으면 차단이 드러나요. 이미 걸린 부름이 다시 길을 가는 것이면 묻지 않아요.
pub(super) async fn owner_keeps_away_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
) -> Result<bool, DbError> {
    if send.goes_again || send.author_is_agent || !send.author_is_human {
        return Ok(false);
    }
    owner_keeps_away_from_in_tx(conn, send.workspace_id, agent, send.author_member_id).await
}

/// [`owner_keeps_away_in_tx`]를 글 없이 부른 사람의 번호로 물어요.
pub(super) async fn owner_keeps_away_from_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent: &MentionCandidate,
    caller: Uuid,
) -> Result<bool, DbError> {
    let owner = agent
        .owner_member_id
        .filter(|_| agent.classification == Some(momo_agent::AgentClassification::Personal));
    let owner = agent
        .personal_external
        .as_ref()
        .map(|personal| personal.owner_member_id)
        .or(owner);
    match owner {
        Some(owner) => {
            momo_db::member_block::owner_keeps_away_from_caller_in_tx(
                conn,
                workspace_id,
                owner,
                caller,
            )
            .await
        }
        None => Ok(false),
    }
}

/// 닫힌 부름의 건너뜀 줄이 지금 쓰는 낱말이에요. 까닭이 차단이어도 같아요.
pub(super) fn closed_call_word(agent: &MentionCandidate) -> &'static str {
    if agent.personal_external.is_some() {
        SKIP_TEAMMATE_CALL_CLOSED
    } else {
        SKIP_OWNER_ONLY_NON_OWNER
    }
}

/// 이 줄이 깨우면 쓸 모델이 있나. 없으면 새 차례는 지금도 말없이 끝나요.
fn wakes_with_a_model(agent: &MentionCandidate, send: &MentionSend<'_>) -> bool {
    resolve_mention_routing_with_shared_runner(agent, None, send.shared_runner_allowed_models)
        .is_ok()
}

/// 닫힌 부름의 감사 줄 하나예요. 까닭과 값은 비워요.
pub(super) async fn close_teammate_call_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
) -> Result<(), DbError> {
    record_teammate_call(conn, send, agent, None, OUTCOME_CLOSED).await
}

/// 부를 수 있는 멘션을 말없이 닫아요. 감사 줄은 지금 닫힌 부름과 같고, 방에는 아무 말도 없어요.
async fn say_nothing_of_the_call(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    trigger: &MentionTrigger<'_>,
    agent: &MentionCandidate,
    addressing: Addressing,
) -> Result<(), DbError> {
    let word = closed_call_word(agent);
    skip(&mut *conn, send, trigger, agent, addressing, word).await?;
    record_teammate_call(conn, send, agent, None, OUTCOME_CLOSED).await
}

/// One teammate-call audit row (PX6). The owner's own calls are not teammate calls.
async fn record_teammate_call(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    connection_id: Option<Uuid>,
    outcome: &str,
) -> Result<(), DbError> {
    let Some(personal) = agent.personal_external.as_ref() else {
        return Ok(());
    };
    if send.author_member_id == personal.owner_member_id {
        return Ok(());
    }
    teammate_call::record_teammate_call_in_tx(
        conn,
        send.workspace_id,
        send.author_member_id,
        send.channel_id,
        agent.member_id,
        connection_id.or(agent.hosted_active_connection_id),
        personal.channel_value,
        outcome,
        send.via_token_id,
    )
    .await
}

/// The invoker fields of a job (PX3), from stored facts: the trigger's stored author and
/// the agent row's owner. Never from the body or a tool argument.
async fn turn_invoker_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    route: TeammateRoute,
) -> Result<Option<TurnInvoker>, DbError> {
    let Some(personal) = agent.personal_external.as_ref() else {
        return Ok(None);
    };
    let relation = match route {
        TeammateRoute::Owner => teammate_call::InvokerRelation::Owner,
        TeammateRoute::Teammate => teammate_call::InvokerRelation::Teammate,
        TeammateRoute::ConfirmFirst | TeammateRoute::Closed(_) => return Ok(None),
    };
    let display_name = if relation == teammate_call::InvokerRelation::Owner {
        personal.owner_display_name.clone()
    } else {
        member_display_name_in_tx(conn, send.workspace_id, send.author_member_id).await?
    };
    Ok(Some(TurnInvoker {
        relation,
        display_name,
        forwarded_by: None,
    }))
}

pub(crate) async fn member_display_name_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<String, DbError> {
    let name: Option<String> =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(workspace_id)
            .bind(member_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(DbError::from)?;
    Ok(name.unwrap_or_default())
}

/// Where a line the server writes about a call stands: under the call ([`notice_root`]), and in a DM two people share
/// with an agent where the call was made, as the answer would (ADR-0148 증보 2026-12-28, #8097).
async fn notice_place_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    message_id: Uuid,
    root_id: Option<Uuid>,
) -> Result<Option<Uuid>, DbError> {
    if root_id.is_none()
        && load_dm_audience_in_tx(conn, channel_id)
            .await?
            .is_shared_by_two()
    {
        return Ok(None);
    }
    Ok(Some(notice_root(message_id, root_id)))
}

/// The 「확인 뒤 전달」 card (T3): one system line in the thread, in the agent's name,
/// naming nobody and carrying no request text. Only its `notice_for_member_id` (the owner)
/// can act on it (`POST …/teammate-forwards/{id}/decision`).
async fn forward_card(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    forward_id: Uuid,
    expires_at: chrono::DateTime<chrono::Utc>,
) -> Result<(), DbError> {
    let Some(personal) = agent.personal_external.as_ref() else {
        return Ok(());
    };
    let root_id =
        notice_place_in_tx(&mut *conn, send.channel_id, send.message_id, send.root_id).await?;
    send_thread_notice_in_tx(
        &mut *conn,
        send.workspace_id,
        NewMessage {
            channel_id: send.channel_id,
            author_member_id: agent.member_id,
            message_type: MessageType::System,
            body: Some("주인이 확인하면 전달돼요.".to_string()),
            props: serde_json::json!({
                "source": TEAMMATE_FORWARD_CARD_SOURCE,
                "forward_id": forward_id,
                "agent_member_id": agent.member_id,
                "notice_for_member_id": personal.owner_member_id,
                "requester_member_id": send.author_member_id,
                "trigger_message_id": send.message_id,
                // When the request closes on its own (#6760 fix2): after this the owner can no
                // longer forward it and the sweep closes it.
                "expires_at_ms": expires_at.timestamp_millis(),
            }),
            root_id,
            reply_to_id: None,
            client_msg_id: Some(send.message_id),
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;
    Ok(())
}

/// `message.props.source` of the line that tells a teammate their 「확인 뒤 전달」 call ended
/// without being forwarded (#6760 fix2, ADR-0193 D19 증보 T3).
pub(crate) const TEAMMATE_FORWARD_END_SOURCE: &str = "server.teammate_forward_end.v1";

/// Why a 「확인 뒤 전달」 call ended without a job — the three ends its teammate is told about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ForwardEnd {
    /// The owner chose not to forward it.
    Declined,
    /// Nobody decided before its deadline.
    Expired,
    /// The called message was edited after the request, so what the owner saw is not what
    /// would leave.
    BodyChanged,
}

impl ForwardEnd {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Declined => "declined",
            Self::Expired => "expired",
            Self::BodyChanged => "body_changed",
        }
    }

    /// The audit outcome a teammate-call row carries, back to the end it names.
    pub(crate) fn from_outcome(outcome: &str) -> Option<Self> {
        match outcome {
            "declined" => Some(Self::Declined),
            "expired" => Some(Self::Expired),
            "body_changed" => Some(Self::BodyChanged),
            _ => None,
        }
    }

    fn sentence(self) -> &'static str {
        match self {
            Self::Declined => "주인이 이 부름을 넘기지 않았어요.",
            Self::Expired => "주인이 정해진 때까지 확인하지 않아 이 부름이 닫혔어요.",
            Self::BodyChanged => "부른 글이 바뀌어 이 부름은 넘기지 않았어요. 다시 불러 주세요.",
        }
    }
}

/// Tell the teammate, once, that their 「확인 뒤 전달」 call ended without being forwarded (#6760
/// fix2). One system line in the called thread through the single message path, in the agent's
/// name, addressed to the requester (`notice_for_member_id`), naming which call
/// (`trigger_message_id`) and why (`reason`) — never the call's text. `client_msg_id` is the
/// forward's own id, so a second close of the same request cannot add a second line (the card
/// already uses the trigger's id for the same author). A forwarded call gets no line: its work
/// shows.
///
/// The line never undoes the close it reports: a channel archived or a call deleted since gets no
/// line, and a write that fails anyway is rolled back to a savepoint and logged — the request
/// stays closed, its audit row stays, and a sweep does not stall on it. Returns whether a line was
/// written.
pub(crate) async fn forward_end_notice_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    request: &teammate_call::ForwardRequest,
    end: ForwardEnd,
) -> Result<bool, DbError> {
    let place_live: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channel c \
                          JOIN message m ON m.workspace_id = c.workspace_id \
                           AND m.channel_id = c.id AND m.id = $3 AND m.deleted_at IS NULL \
                         WHERE c.workspace_id = $1 AND c.id = $2 AND c.archived_at IS NULL)",
    )
    .bind(workspace_id)
    .bind(request.channel_id)
    .bind(request.message_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)?;
    if !place_live {
        return Ok(false);
    }
    let root_id = notice_place_in_tx(
        &mut *conn,
        request.channel_id,
        request.message_id,
        request.root_id,
    )
    .await?;
    let mut savepoint = sqlx::Connection::begin(&mut *conn)
        .await
        .map_err(DbError::from)?;
    let sent = send_thread_notice_in_tx(
        &mut savepoint,
        workspace_id,
        NewMessage {
            channel_id: request.channel_id,
            author_member_id: request.agent_member_id,
            message_type: MessageType::System,
            body: Some(end.sentence().to_string()),
            props: serde_json::json!({
                "source": TEAMMATE_FORWARD_END_SOURCE,
                "forward_id": request.id,
                "agent_member_id": request.agent_member_id,
                "notice_for_member_id": request.requester_member_id,
                "trigger_message_id": request.message_id,
                "reason": end.as_str(),
            }),
            root_id,
            reply_to_id: None,
            client_msg_id: Some(request.id),
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await;
    match sent {
        Ok(_) => {
            savepoint.commit().await.map_err(DbError::from)?;
            Ok(true)
        }
        Err(error) => {
            tracing::warn!(%workspace_id, forward_id = %request.id, %error,
                "teammate forward end line not written; the request stays closed");
            savepoint.rollback().await.map_err(DbError::from)?;
            Ok(false)
        }
    }
}

/// The periodic close of 「확인 뒤 전달」 requests nobody decided before their deadline (#6760
/// fix2): at most [`teammate_call::FORWARD_SWEEP_BATCH`] per workspace per pass, each moved
/// `pending` → `expired` once (one UPDATE; a request the owner is deciding right now is skipped
/// and left to that decision), each with one teammate-call audit row (outcome `expired`, no body)
/// and one end line to its teammate. Returns how many were closed.
pub(crate) async fn close_expired_forwards_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<usize, DbError> {
    let expired = teammate_call::expire_overdue_forwards_in_tx(
        &mut *conn,
        workspace_id,
        teammate_call::FORWARD_SWEEP_BATCH,
    )
    .await?;
    for request in &expired {
        teammate_call::record_teammate_call_in_tx(
            &mut *conn,
            workspace_id,
            request.requester_member_id,
            request.channel_id,
            request.agent_member_id,
            Some(request.connection_id),
            Some(teammate_call::TeammateCallValue::ConfirmFirst),
            ForwardEnd::Expired.as_str(),
            None,
        )
        .await?;
        forward_end_notice_in_tx(&mut *conn, workspace_id, request, ForwardEnd::Expired).await?;
    }
    Ok(expired.len())
}

/// An audited no-op — Swift `insertMentionDiagnostic` (:2195-2228).
///
/// The audit row is the whole point: "the agent ignored me" and "the agent is
/// not in this channel" look identical from the timeline, and only this row can
/// tell an operator which one happened.
pub(super) async fn skip(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    trigger: &MentionTrigger<'_>,
    agent: &MentionCandidate,
    addressing: Addressing,
    reason: &str,
) -> Result<(), DbError> {
    // The requested routing is deliberately absent here (Swift
    // `insertMentionDiagnostic` :2205-2216 passes nil): a skipped agent never
    // reached the resolver, so recording a request it was not judged against
    // would read as though it had been.
    let mut detail = mention_diagnostic_detail(trigger, agent, reason, None, None, None, None);
    stamp_addressing(&mut detail, addressing);
    write_audit(
        conn,
        &AuditEntry::new(send.workspace_id, MENTION_SKIPPED_ACTION)
            .by(send.author_member_id)
            .about(agent.member_id)
            .target("message", send.message_id)
            .via_token(send.via_token_id)
            .with_schema(MENTION_DIAGNOSTIC_SCHEMA, detail),
    )
    .await?;
    Ok(())
}

/// Post one ADR-0193 sentence in the agent's name, at most once per thread,
/// person, sentence and ten minutes.
///
/// The static-copy path of ADR-0181 D5 (`provider_required`): the server writes
/// a text message **authored by the agent member** through the single write
/// path — `channel_seq` bump, `message` INSERT, broadcast outbox INSERT, the
/// same transaction as the call that caused it. No run, no job, no model call,
/// so the owner's subscription is never spent on it; that is also why it works
/// for a hosted agent whose runtime is not there to speak. It is a `text`
/// message, not a `system` line: the sentence is the agent's, and a server
/// line dressed in the agent's name is the bot wrapping ADR-0181 refused.
///
/// `client_msg_id` is the trigger's id, so a replayed send cannot stack a
/// second copy even before the throttle is asked (`message_client_idem_uniq` is
/// per channel **and author**, so two agents never collide on it).
async fn subscription_notice(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    kind: SubscriptionNoticeKind,
) -> Result<(), DbError> {
    // E3 (#3938): the connector sentence needs only the connector owner's name —
    // an agent that is not `owner_only` has no `OwnerOnlyScope` to read it from.
    if !momo_messaging::dm::dm_agent_can_speak_in_tx(
        conn,
        send.workspace_id,
        send.channel_id,
        agent.member_id,
    )
    .await?
    {
        // ADR-0217: retain the audited skip and the human's message. An alias
        // outside a consent-managed DM cannot post its subscription notice.
        return Ok(());
    }
    let body = if let Some(stop) = kind.connector_trial_stop() {
        // #3948: the trial sentences name nobody; only the owner is ever told.
        momo_agent::connector_trial_notice_body(stop).to_string()
    } else if kind == SubscriptionNoticeKind::ConnectorNonOwner {
        let Some(connector) = agent.connector_owner.as_ref() else {
            return Ok(());
        };
        connector_owner_notice_body(&connector.owner_display_name)
    } else {
        match (agent.owner_only.as_ref(), agent.personal_external.as_ref()) {
            (Some(scope), _) => subscription_notice_body(kind, scope),
            // #6760: a personal external connection's closed seat says the existing
            // D4 sentence with its owner's name (guest readers get the nameless copy).
            (None, Some(personal)) if kind == SubscriptionNoticeKind::NonOwner => {
                momo_agent::non_owner_notice_body(&personal.owner_display_name)
            }
            _ => return Ok(()),
        }
    };
    let thread_key = notice_thread_key(send.channel_id, send.root_id);
    let recent = lock_and_find_recent_notice_in_tx(
        &mut *conn,
        send.workspace_id,
        agent.member_id,
        send.channel_id,
        thread_key,
        send.author_member_id,
        kind,
    )
    .await?;
    let detail = serde_json::json!({
        "notice": kind.as_str(),
        "channel_id": send.channel_id,
        "trigger_message_id": send.message_id,
        "thread_key": thread_key,
    });
    if recent {
        write_audit(
            &mut *conn,
            &AuditEntry::new(send.workspace_id, SUBSCRIPTION_NOTICE_THROTTLED_ACTION)
                .by(send.author_member_id)
                .about(agent.member_id)
                .target("message", send.message_id)
                .via_token(send.via_token_id)
                .with_schema(SUBSCRIPTION_NOTICE_AUDIT_SCHEMA, detail),
        )
        .await?;
        return Ok(());
    }
    let guest_broadcast_body = match momo_agent::guest_subscription_notice_body(kind) {
        Some(nameless) => {
            let has_guest: bool = sqlx::query_scalar(
                "SELECT EXISTS ( \
                   SELECT 1 \
                     FROM membership ms \
                     JOIN member m \
                       ON m.workspace_id = ms.workspace_id \
                      AND m.id = ms.member_id \
                     LEFT JOIN workspace_membership wm \
                       ON wm.workspace_id = ms.workspace_id \
                      AND wm.member_id = ms.member_id \
                    WHERE ms.workspace_id = $1 \
                      AND ms.channel_id = $2 \
                      AND ms.left_at IS NULL \
                      AND m.status = 'active' \
                      AND m.deleted_at IS NULL \
                      AND (ms.role = 'guest' OR wm.role = 'guest') \
                 )",
            )
            .bind(send.workspace_id)
            .bind(send.channel_id)
            .fetch_one(&mut *conn)
            .await?;
            has_guest.then_some(nameless)
        }
        None => None,
    };
    let root_id =
        notice_place_in_tx(&mut *conn, send.channel_id, send.message_id, send.root_id).await?;
    let sent = momo_messaging::send_thread_notice_with_broadcast_body_in_tx(
        &mut *conn,
        send.workspace_id,
        NewMessage {
            channel_id: send.channel_id,
            author_member_id: agent.member_id,
            message_type: MessageType::Text,
            body: Some(body),
            props: subscription_notice_props(
                kind,
                send.author_member_id,
                thread_key,
                send.message_id,
            ),
            root_id,
            reply_to_id: None,
            client_msg_id: Some(send.message_id),
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
        guest_broadcast_body,
    )
    .await?;
    let mut detail = detail;
    if let Some(object) = detail.as_object_mut() {
        object.insert(
            "notice_message_id".into(),
            serde_json::json!(sent.message.id),
        );
    }
    write_audit(
        &mut *conn,
        &AuditEntry::new(send.workspace_id, SUBSCRIPTION_NOTICE_POSTED_ACTION)
            .by(send.author_member_id)
            .about(agent.member_id)
            .target("message", send.message_id)
            .via_token(send.via_token_id)
            .with_schema(SUBSCRIPTION_NOTICE_AUDIT_SCHEMA, detail),
    )
    .await?;
    Ok(())
}

/// Is the agent's newest connection one an invite made (ADR-0162 증보 18), and over? Such a connection is never paired
/// again. One still waiting for its agent is not over: that invite may yet be used.
async fn invite_is_over_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let over: Option<bool> = sqlx::query_scalar(
        "SELECT entry_path = 'invite' AND status NOT IN ('pairing_pending', 'detected') \
           FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
          ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(over == Some(true))
}

/// #2871 — say, in the conversation, why a hosted agent did not answer.
///
/// A `system` line authored by the agent member (the paused line's shape: a
/// server fact about the agent, not the agent speaking), written through the
/// single message path in the send's own transaction — `channel_seq` bump,
/// `message` INSERT, broadcast outbox INSERT. At most once per thread, person,
/// reason and [`HOSTED_SKIP_NOTICE_THROTTLE_SECONDS`]; a held-back line leaves
/// an audit row instead so "why only one line" is still answerable.
///
/// `client_msg_id` is the trigger's id, so a replayed send cannot stack a
/// second copy even before the throttle is asked.
pub(super) async fn hosted_skip_notice(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    reason: HostedSkipReason,
) -> Result<(), DbError> {
    let thread_key = notice_thread_key(send.channel_id, send.root_id);
    let key = hosted_skip_notice_key(
        agent.member_id,
        send.channel_id,
        thread_key,
        send.author_member_id,
        reason,
    );
    let recent = lock_and_find_recent_server_notice_in_tx(
        &mut *conn,
        RecentNotice {
            key: &key,
            workspace_id: send.workspace_id,
            channel_id: send.channel_id,
            author_member_id: agent.member_id,
            source: HOSTED_SKIP_NOTICE_SOURCE,
            kind_prop: "reason",
            kind: reason.as_str(),
            recipient_member_id: send.author_member_id,
            thread_key,
            window_seconds: HOSTED_SKIP_NOTICE_THROTTLE_SECONDS,
        },
    )
    .await?;
    let mut detail = serde_json::json!({
        "notice": HOSTED_SKIP_NOTICE_KIND,
        "reason": reason.as_str(),
        "channel_id": send.channel_id,
        "trigger_message_id": send.message_id,
        "thread_key": thread_key,
    });
    if recent {
        write_audit(
            &mut *conn,
            &AuditEntry::new(send.workspace_id, HOSTED_SKIP_NOTICE_THROTTLED_ACTION)
                .by(send.author_member_id)
                .about(agent.member_id)
                .target("message", send.message_id)
                .via_token(send.via_token_id)
                .with_schema(HOSTED_SKIP_NOTICE_AUDIT_SCHEMA, detail),
        )
        .await?;
        return Ok(());
    }
    let sent = send_thread_notice_in_tx(
        &mut *conn,
        send.workspace_id,
        NewMessage {
            channel_id: send.channel_id,
            author_member_id: agent.member_id,
            message_type: MessageType::System,
            body: Some(hosted_skip_notice_body_with_owner(
                reason,
                &agent.display_name,
                agent.owner_display_name.as_deref(),
            )),
            props: {
                let mut props = hosted_skip_notice_props(
                    reason,
                    agent.member_id,
                    send.author_member_id,
                    thread_key,
                    send.message_id,
                );
                // ADR-0113 증보 2 E8 (#4054): "no live connection" is the server's own
                // observation of a site that is off, said only for an agent that has
                // apps attached (the surface that reads this key). No `site`: a
                // hosted connection is not known to be a Mac or Hermes from here.
                if let (true, Some(notice), Some(object)) = (
                    reason == HostedSkipReason::ConnectionUnavailable,
                    momo_agent::connection_unavailable_app_notice(agent.connector_owner.is_some()),
                    props.as_object_mut(),
                ) {
                    object.insert(momo_agent::PROP_APP_NOTICE.into(), notice.to_json());
                }
                props
            },
            // Where the caller spoke: the thread they were in, or the main
            // timeline right under their message (the paused line's place).
            root_id: send.root_id,
            reply_to_id: None,
            client_msg_id: Some(send.message_id),
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;
    if let Some(object) = detail.as_object_mut() {
        object.insert(
            "notice_message_id".into(),
            serde_json::json!(sent.message.id),
        );
    }
    write_audit(
        &mut *conn,
        &AuditEntry::new(send.workspace_id, HOSTED_SKIP_NOTICE_POSTED_ACTION)
            .by(send.author_member_id)
            .about(agent.member_id)
            .target("message", send.message_id)
            .via_token(send.via_token_id)
            .with_schema(HOSTED_SKIP_NOTICE_AUDIT_SCHEMA, detail),
    )
    .await?;
    Ok(())
}

/// A paused agent answers **visibly** — Swift `insertPausedMentionSystemLine`
/// (:1594-1658): a system line in the channel plus an audit row.
///
/// Swift writes that line with its own `channel_seq` bump and its own outbox
/// INSERT. Here it goes through [`send_message_in_tx`] instead — the same spine
/// a human's message uses — because this server has exactly one message write
/// path (invariant #3/#4) and a second hand-rolled seq bump would be the drift
/// that path exists to prevent. The row it produces is identical: `type=system`,
/// authored by the agent, with the same body and props.
async fn paused(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    trigger: &MentionTrigger<'_>,
    agent: &MentionCandidate,
    addressing: Addressing,
) -> Result<(), DbError> {
    let sent = send_message_in_tx(
        &mut *conn,
        send.workspace_id,
        NewMessage {
            channel_id: send.channel_id,
            author_member_id: agent.member_id,
            message_type: MessageType::System,
            body: Some(paused_mention_body(&agent.display_name)),
            props: paused_mention_props(agent.member_id, send.message_id),
            root_id: None,
            reply_to_id: None,
            // Keyed on the trigger, so a replayed send cannot stack two identical
            // "is paused" lines into the channel.
            client_msg_id: Some(send.message_id),
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;

    let mut detail =
        mention_diagnostic_detail(trigger, agent, "agent_paused", None, None, None, None);
    stamp_addressing(&mut detail, addressing);
    if let Some(object) = detail.as_object_mut() {
        object.insert(
            "system_message_id".into(),
            serde_json::json!(sent.message.id),
        );
    }
    write_audit(
        conn,
        &AuditEntry::new(send.workspace_id, MENTION_PAUSED_ACTION)
            .by(send.author_member_id)
            .about(agent.member_id)
            .target("message", send.message_id)
            .via_token(send.via_token_id)
            .with_schema(MENTION_DIAGNOSTIC_SCHEMA, detail),
    )
    .await?;
    Ok(())
}

/// Test the ordinary invocation gates with only the proposed seat/room approval supplied,
/// after reading the server personal agent teammate-call gate from `teammate_call::server`.
///
/// Matches [`reprove_dm_admission_in_tx`] and migration 156's `hosted_connection_channel_ids`:
/// a hosted runtime must have an active connection confirmed by the agent's owner, and a
/// `hosted_dial_in` agent without any live connection is never invocable.
fn dm_admission_invocable_with_call(
    agent: &MentionCandidate,
    send: &MentionSend<'_>,
    server_call: teammate_call::server::Call,
) -> bool {
    // #7075 (R87): a member's own connection is not offered into a DM while the workspace's
    // member registration switch is off — the switch the mention pass reads.
    if agent.personal_external.is_some()
        && !momo_settings::member_personal_hosted_connections_enabled(Some(
            &agent.workspace_settings,
        ))
    {
        return false;
    }
    // #7098 (ADR-0162 증보 13 PX2): a member's own connection is offered into a DM only at
    // its owner's request — the owner arm of the one personal-connection predicate. The
    // registration switch was read just above, so it is passed as on here.
    if let Some(personal) = agent.personal_external.as_ref() {
        let owner_requests = teammate_call::teammate_route(
            personal,
            true,
            send.author_member_id,
            send.author_is_human && !send.author_is_agent,
            false,
        ) == TeammateRoute::Owner;
        if !owner_requests {
            return false;
        }
    }
    if agent.hosted_active_connection_id.is_some() && !agent.hosted_confirmed_by_owner {
        return false;
    }
    if agent.config.get("execution_mode").and_then(Value::as_str) == Some("hosted_dial_in")
        && agent.hosted_active_connection_id.is_none()
    {
        return false;
    }
    let server_call_allowed = match server_call {
        teammate_call::server::Call::Other => false,
        teammate_call::server::Call::Closed => return false,
        teammate_call::server::Call::Allowed { .. }
            if send.author_is_human && !send.author_is_agent =>
        {
            true
        }
        teammate_call::server::Call::Allowed { .. } => return false,
    };
    matches!(
        delivery_gate_with_permission(agent, send, server_call_allowed),
        DeliveryGate::Open { .. }
    )
}

/// Prove that `send.author_member_id` may invite `agent` into a DM — passing `Some(channel)`
/// for an existing DM (mention proposal / vote re-proof) or `None` before a group DM room is
/// created. Unifies DM admission with [`teammate_call::server`] (ADR-0229 R08 · R66 · R68).
pub(crate) async fn dm_admission_invocable_in_tx(
    conn: &mut PgConnection,
    agent: &MentionCandidate,
    send: &MentionSend<'_>,
    channel: Option<Uuid>,
) -> Result<bool, DbError> {
    if guest_calls_outside_in_tx(conn, agent, send).await? {
        return Ok(false);
    }
    let server_call = if agent.classification == Some(momo_agent::AgentClassification::Personal)
        && !agent.hosted_delivery_disabled
        && agent.connector_owner.is_none()
        && agent.personal_external.is_none()
    {
        teammate_call::server::dm_admission_call_in_tx(
            conn,
            send.workspace_id,
            channel,
            agent.member_id,
            send.author_member_id,
        )
        .await?
    } else {
        teammate_call::server::Call::Other
    };
    Ok(dm_admission_invocable_with_call(agent, send, server_call))
}

/// Would this agent, which does not sit in the DM of `send`, take the call if everybody let it in? The proposal and a
/// schedule's check before it ask this one question.
pub(crate) async fn may_be_let_in_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
) -> Result<bool, DbError> {
    let mut seated = agent.clone();
    seated.is_channel_member = true;
    seated.hosted_channel_approved = true;
    dm_admission_invocable_in_tx(conn, &seated, send, Some(send.channel_id)).await
}

#[allow(clippy::too_many_arguments)]
fn admission_send<'a>(
    state: &'a crate::AppState,
    ws: Uuid,
    channel: Uuid,
    requester: Uuid,
    message: Uuid,
    seq: i64,
    body: &'a str,
    connector_trial: &'a momo_agent::ConnectorTrialAttest,
) -> MentionSend<'a> {
    MentionSend {
        workspace_id: ws,
        channel_id: channel,
        message_id: message,
        message_seq: seq,
        root_id: None,
        author_member_id: requester,
        author_is_agent: false,
        author_is_human: true,
        body,
        hlc_ts: chrono::Utc::now().timestamp_millis(),
        via_token_id: None,
        gateway_enabled: state.agent_gateway.enabled(),
        hosted_delivery_enabled: state.agent_port.config.hosted_delivery_enabled,
        subscription_agents_enabled: state.agent_port.config.subscription_agents_enabled,
        claude_subscription_agents_enabled: state
            .agent_port
            .config
            .claude_subscription_agents_enabled,
        connector_trial,
        context_max_messages: state.mentions.context_max_messages,
        inplace_grant_enabled: false,
        shared_runner_allowed_models: &state.shared_runner_allowed_models,
        routing: None,
        called_from_app: false,
        typed_now: false,
        goes_again: false,
        dm_listen: None,
    }
}

/// `run_input` is the held run's: whether the last yes starts a turn, and with which choice of model (#8126). A choice that
/// no longer holds is refused here, before anybody's yes is written, because the turn is made in the same transaction.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn reprove_dm_admission_in_tx(
    conn: &mut PgConnection,
    state: &crate::AppState,
    ws: Uuid,
    channel: Uuid,
    requester: Uuid,
    target: Uuid,
    connection: Option<Uuid>,
    run_input: &Value,
) -> Result<bool, DbError> {
    let candidates = load_mention_candidates_in_tx(conn, ws, channel).await?;
    let Some(mut agent) = candidates.into_iter().find(|a| a.member_id == target) else {
        return Ok(false);
    };
    if agent.hosted_active_connection_id != connection
        || (connection.is_some() && !agent.hosted_confirmed_by_owner)
    {
        return Ok(false);
    }
    if !super::dm_agents::is_admission_only(run_input) {
        let Ok(requested) = momo_agent::validate_request_routing(run_input.get("routing")) else {
            return Ok(false);
        };
        if resolve_mention_routing_with_shared_runner(
            &agent,
            requested.as_ref(),
            &state.shared_runner_allowed_models,
        )
        .is_err()
        {
            return Ok(false);
        }
    }
    agent.is_channel_member = true;
    agent.hosted_channel_approved = true;
    let attest = state.cohosted.config.attest();
    dm_admission_invocable_in_tx(
        conn,
        &agent,
        &admission_send(state, ws, channel, requester, Uuid::nil(), 0, "", &attest),
        Some(channel),
    )
    .await
}

/// `target`, when `requester` may call it into the DM `channel` now (ADR-0217 증보 2, #8126). It asks what an `@` there asks, in
/// that order: whom the caller may see, the invocation gates with only the seat supplied, and the choice of model. Every no is
/// the same `None`, so that nobody learns from it which agent there is (ADR-0221 D7). Whether the agent's owner keeps away
/// from the caller is not asked here: it comes after everything else (`dm_agent_calls`).
pub(crate) async fn callable_into_dm_in_tx(
    conn: &mut PgConnection,
    state: &crate::AppState,
    ws: Uuid,
    channel: Uuid,
    requester: Uuid,
    target: Uuid,
    requested: Option<&RequestedRouting>,
) -> Result<Option<MentionCandidate>, DbError> {
    let visible =
        momo_messaging::members_visible_to_viewer_in_tx(conn, ws, requester, &[target]).await?;
    if !visible.contains(&target) {
        return Ok(None);
    }
    let candidates = load_mention_candidates_in_tx(conn, ws, channel).await?;
    let Some(agent) = candidates.into_iter().find(|a| a.member_id == target) else {
        return Ok(None);
    };
    let mut proposed = agent.clone();
    proposed.is_channel_member = true;
    proposed.hosted_channel_approved = true;
    let attest = state.cohosted.config.attest();
    let send = admission_send(state, ws, channel, requester, Uuid::nil(), 0, "", &attest);
    if !dm_admission_invocable_in_tx(conn, &proposed, &send, Some(channel)).await?
        || resolve_mention_routing_with_shared_runner(
            &agent,
            requested,
            &state.shared_runner_allowed_models,
        )
        .is_err()
    {
        return Ok(None);
    }
    Ok(Some(agent))
}

/// Prove that `requester` may currently invoke **every** selected agent in
/// `agent_ids` for group DM pre-admission (ADR-0221 D7).
///
/// Runs inside the creation transaction **before any write** so a single
/// uninvocable agent (personal, non-owner `owner_only`/connector, paused,
/// pending classification, stopped trial, disconnected/unconfirmed hosted,
/// disabled subscription/hosted flag) refuses the entire creation uniformly
/// with 0 rooms, 0 memberships, and 0 requests.
///
/// Returns the matched `MentionCandidate`s in the exact order of `agent_ids`
/// when all pass, or `None` if any agent fails proof.
pub(crate) async fn prove_group_dm_agents_in_tx(
    conn: &mut PgConnection,
    state: &crate::AppState,
    ws: Uuid,
    requester: Uuid,
    agent_ids: &[Uuid],
) -> Result<Option<Vec<MentionCandidate>>, DbError> {
    if agent_ids.is_empty() {
        return Ok(Some(Vec::new()));
    }
    let candidates = load_mention_candidates_in_tx(conn, ws, Uuid::nil()).await?;
    let attest = state.cohosted.config.attest();
    let send = admission_send(
        state,
        ws,
        Uuid::nil(),
        requester,
        Uuid::nil(),
        0,
        "",
        &attest,
    );
    let mut proved = Vec::with_capacity(agent_ids.len());
    for &agent_id in agent_ids {
        let Some(candidate) = candidates.iter().find(|c| c.member_id == agent_id) else {
            return Ok(None);
        };
        let mut proposed = candidate.clone();
        proposed.is_channel_member = true;
        proposed.hosted_channel_approved = true;
        if !dm_admission_invocable_in_tx(conn, &proposed, &send, None).await? {
            return Ok(None);
        }
        proved.push(candidate.clone());
    }
    Ok(Some(proved))
}

/// 고른 에이전트 가운데 주인이 `requester`를 차단한 것이 있나. 그룹을 만들기 바로 앞에서, 모두 부를 수 있다고 정해진 다음에만 물어요.
/// [`prove_group_dm_agents_in_tx`]는 프로젝트에 에이전트를 앉힐 때도 써서 그 안에 넣지 않아요(ADR-0241 D6).
pub(crate) async fn an_owner_keeps_away_from_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    requester: Uuid,
    agents: &[MentionCandidate],
) -> Result<bool, DbError> {
    for agent in agents {
        if owner_keeps_away_from_in_tx(conn, workspace_id, agent, requester).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn enqueue_dm_admission_trigger_in_tx(
    conn: &mut PgConnection,
    state: &crate::AppState,
    ws: Uuid,
    channel: Uuid,
    requester: Uuid,
    target: Uuid,
    message: Uuid,
    requested: Option<&RequestedRouting>,
) -> Result<(), DbError> {
    let row = momo_messaging::hold_message_in_tx(conn, channel, message)
        .await?
        .ok_or(sqlx::Error::RowNotFound)?;
    if row.author_member_id != requester || row.state == "deleted" {
        return Err(sqlx::Error::RowNotFound.into());
    }
    let seq = row.seq;
    let body = row.body.unwrap_or_default();
    let attest = state.cohosted.config.attest();
    let mut send = admission_send(state, ws, channel, requester, message, seq, &body, &attest);
    send.routing = requested;
    let candidates = load_mention_candidates_in_tx(conn, ws, channel).await?;
    let agent = candidates
        .iter()
        .find(|a| a.member_id == target)
        .ok_or(sqlx::Error::RowNotFound)?;
    let DeliveryGate::Open {
        hosted_connection_id,
    } = message_gate_in_tx(conn, agent, &send, Addressing::Mention).await?
    else {
        return Err(sqlx::Error::Protocol("admitted agent failed delivery gate".into()).into());
    };
    let trigger = MentionTrigger {
        workspace_id: ws,
        channel_id: channel,
        message_id: message,
        message_seq: seq,
        author_member_id: requester,
        body: &body,
        hlc_ts: send.hlc_ts,
    };
    let routing = resolve_mention_routing_with_shared_runner(
        agent,
        requested,
        send.shared_runner_allowed_models,
    )
    .map_err(|e| sqlx::Error::Protocol(e.to_string()))?;
    enqueue_turn_in_tx(
        conn,
        &send,
        &trigger,
        agent,
        Turn {
            trigger: RunTrigger::Mention {
                message_id: message,
                agent_member_id: target,
            },
            addressing: Addressing::Mention,
            requested,
            wake_reason: None,
            queued_action: MENTION_QUEUED_ACTION,
            announce_offline_queue: false,
            invoker: None,
            signal: None,
        },
        hosted_connection_id,
        &routing,
        &mut None,
    )
    .await?;
    Ok(())
}

/// #6760 (ADR-0193 D19 증보 T3 · ADR-0229 R90): the ONE job a forwarded 「확인 뒤 전달」
/// request releases, built the way the mention path builds a teammate's job — from the stored
/// trigger message, under the same run key (`mention:<message>:<agent>`, so a second forward,
/// or any other door on the same message, can never make a second run) and through the same
/// gate chain read **now** ([`delivery_gate`]). The job carries the requester as its invoker
/// and the forwarding owner (`forwarded_by_owner`), both from stored facts (PX3).
///
/// Called only by the decision route, after [`teammate_call::decide_forward_in_tx`] answered
/// `Forwarded` in the same transaction. Anything but [`ForwardedJob::Queued`] queued nothing (the
/// message is gone or was edited since the request, the seat or the value changed, the gate
/// closed, the run key was already used); the caller then closes the request as `cancelled`
/// rather than leave a 「넘김」 with no job behind it.
pub(crate) async fn enqueue_forwarded_teammate_job_in_tx(
    conn: &mut PgConnection,
    state: &crate::AppState,
    workspace_id: Uuid,
    request: &teammate_call::ForwardRequest,
) -> Result<ForwardedJob, DbError> {
    let Some(row) =
        momo_messaging::hold_message_in_tx(conn, request.channel_id, request.message_id).await?
    else {
        return Ok(ForwardedJob::NotQueued);
    };
    if row.author_member_id != request.requester_member_id || row.state == "deleted" {
        return Ok(ForwardedJob::NotQueued);
    }
    let body = row.body.clone().unwrap_or_default();
    // The text the owner confirmed is the text that leaves: the very string this job would
    // carry is compared with the body pinned on the request. An edit since then: nothing.
    if !teammate_call::forward_body_unchanged_in_tx(conn, workspace_id, request.id, &body).await? {
        return Ok(ForwardedJob::BodyChanged);
    }
    let attest = state.cohosted.config.attest();
    let mut send = admission_send(
        state,
        workspace_id,
        request.channel_id,
        request.requester_member_id,
        request.message_id,
        row.seq,
        &body,
        &attest,
    );
    send.root_id = row.root_id;
    let candidates = load_mention_candidates_in_tx(conn, workspace_id, request.channel_id).await?;
    let Some(agent) = candidates
        .iter()
        .find(|candidate| candidate.member_id == request.agent_member_id)
    else {
        return Ok(ForwardedJob::NotQueued);
    };
    // The same one predicate a mention uses, read now: still this owner's connection, the
    // owner still standing, the value still 「확인 뒤 전달」, the requester still a non-guest person.
    if teammate_call_route_in_tx(&mut *conn, &send, agent).await?
        != Some(TeammateRoute::ConfirmFirst)
    {
        return Ok(ForwardedJob::NotQueued);
    }
    let Some(personal) = agent.personal_external.as_ref() else {
        return Ok(ForwardedJob::NotQueued);
    };
    let DeliveryGate::Open {
        hosted_connection_id,
    } = delivery_gate(agent, &send)
    else {
        return Ok(ForwardedJob::NotQueued);
    };
    if hosted_connection_id != Some(request.connection_id) {
        return Ok(ForwardedJob::NotQueued);
    }
    let Ok(routing) =
        resolve_mention_routing_with_shared_runner(agent, None, send.shared_runner_allowed_models)
    else {
        return Ok(ForwardedJob::NotQueued);
    };
    let trigger = MentionTrigger {
        workspace_id,
        channel_id: request.channel_id,
        message_id: request.message_id,
        message_seq: row.seq,
        author_member_id: request.requester_member_id,
        body: &body,
        hlc_ts: send.hlc_ts,
    };
    let requester_name =
        member_display_name_in_tx(conn, workspace_id, request.requester_member_id).await?;
    let queued = enqueue_turn_in_tx(
        conn,
        &send,
        &trigger,
        agent,
        Turn {
            trigger: RunTrigger::Mention {
                message_id: request.message_id,
                agent_member_id: agent.member_id,
            },
            addressing: Addressing::Mention,
            requested: None,
            wake_reason: None,
            queued_action: MENTION_QUEUED_ACTION,
            announce_offline_queue: false,
            invoker: Some(TurnInvoker {
                relation: teammate_call::InvokerRelation::Teammate,
                display_name: requester_name,
                forwarded_by: Some(personal.owner_display_name.clone()),
            }),
            signal: None,
        },
        hosted_connection_id,
        &routing,
        &mut None,
    )
    .await?;
    Ok(match queued {
        Some(turn) => ForwardedJob::Queued(turn.run_id),
        None => ForwardedJob::NotQueued,
    })
}

/// What [`enqueue_forwarded_teammate_job_in_tx`] did with a forwarded request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ForwardedJob {
    /// Exactly one job, this run.
    Queued(Uuid),
    /// The called message was edited after the request: zero jobs (closed as 「글이 바뀜」).
    BodyChanged,
    /// Zero jobs for any other reason (message gone, seat · value · gate · run key).
    NotQueued,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #3945: the delegated user is the author only while the author is the
    /// connector owner; anyone else, or an agent with no apps, has none.
    #[test]
    fn the_delegated_app_user_is_the_connector_owner_alone() {
        let owner = Uuid::from_u128(7);
        let stranger = Uuid::from_u128(8);
        let mut agent = candidate(Uuid::from_u128(2), "appagent");
        assert_eq!(delegated_app_user(&agent, owner), None, "no apps attached");
        agent.connector_owner = Some(momo_agent::ConnectorOwner {
            owner_member_id: owner,
            owner_display_name: "세은".into(),
            // This unit pins who the delegated user is; a stopped trial never
            // reaches job assembly (`delivery_gate` refuses first).
            trial: None,
        });
        assert_eq!(delegated_app_user(&agent, owner), Some(owner));
        assert_eq!(delegated_app_user(&agent, stranger), None);
    }

    fn candidate(member_id: Uuid, handle: &str) -> MentionCandidate {
        MentionCandidate {
            member_id,
            handle: handle.into(),
            display_name: handle.into(),
            base_model: "hermes-agent".into(),
            base_model_source: momo_agent::ModelSource::Agent,
            model_pref: None,
            effort_pref: None,
            system_prompt: None,
            tool_schema: serde_json::json!([]),
            enabled_tools: Vec::new(),
            config: serde_json::json!({}),
            max_run_steps: 50,
            workspace_settings: serde_json::json!({}),
            team_key_models: None,
            paused: false,
            hosted_delivery_disabled: false,
            hosted_active_connection_id: None,
            hosted_channel_approved: false,
            is_channel_member: true,
            owner_only: None,
            connector_owner: None,
            owner_member_id: None,
            owner_display_name: None,
            hosted_confirmed_by_owner: false,
            personal_external: None,
            is_shared_runner_profile: false,
            thread_reply_wake: true,
            aliases: Vec::new(),
            classification: Some(momo_agent::AgentClassification::Team),
            classification_status: momo_agent::AgentClassificationStatus::Classified,
        }
    }

    fn labelled(addressed: &[(MentionCandidate, Addressing)]) -> Vec<(Uuid, &'static str)> {
        addressed
            .iter()
            .map(|(agent, addressing)| (agent.member_id, addressing.as_label()))
            .collect()
    }

    /// **(d) A mention *and* the DM rule pointing at the same agent is ONE run.**
    ///
    /// The whole reason [`addressed_agents`] is a union: `@hermes 안녕` typed
    /// inside the DM with hermes satisfies both rules at once. A concatenation
    /// would enqueue two jobs, read the context window twice and write two audit
    /// rows before `mention:<message>:<agent>` collapsed them at the INSERT.
    ///
    /// The label is the mention's, because that is what actually happened: the
    /// human named the agent, and the DM rule had nothing left to do.
    #[test]
    fn a_mention_inside_the_dm_stays_one_run_and_keeps_the_mention_label() {
        let hermes = Uuid::from_u128(2);
        let candidates = vec![candidate(hermes, "hermes")];
        let addressed = addressed_agents(&candidates, "@hermes 안녕", Some(hermes));
        assert_eq!(
            labelled(&addressed),
            vec![(hermes, "mention")],
            "one entry, labelled by the thing the human actually did"
        );
    }

    /// (a) The batch's reason to exist: no handle, one run — and it is recorded
    /// as the DM rule's doing, not as a mention nobody typed.
    #[test]
    fn a_bare_utterance_in_a_dm_addresses_the_counterpart() {
        let hermes = Uuid::from_u128(2);
        let candidates = vec![candidate(hermes, "hermes")];
        let addressed = addressed_agents(&candidates, "이거 좀 봐줘", Some(hermes));
        assert_eq!(labelled(&addressed), vec![(hermes, "dm_implicit")]);
    }

    /// (b)/(e) collapsed into the one input that expresses both: **no DM target,
    /// no mention, no run.** `dm_target = None` is what an agent author
    /// (`AuthorIsNotHuman`) and a group channel (`NotDirectMessage`) both reduce
    /// to by the time they reach here, so this pins the group-channel regression
    /// and the agent↔agent refusal at the composition layer at once.
    #[test]
    fn without_a_dm_target_a_bare_utterance_addresses_nobody() {
        let hermes = Uuid::from_u128(2);
        let candidates = vec![candidate(hermes, "hermes")];
        assert!(addressed_agents(&candidates, "이거 좀 봐줘", None).is_empty());
        // …and the mention path is completely unaffected by the new rule.
        assert_eq!(
            labelled(&addressed_agents(&candidates, "@hermes 봐줘", None)),
            vec![(hermes, "mention")]
        );
    }

    /// A DM target that is not a live agent candidate addresses nobody: the
    /// candidate query is what says "active, undeleted, `kind='agent'`", and a
    /// target missing from it has been suspended or removed since the roster was
    /// read. Fail closed rather than enqueue a run for a member who is gone.
    #[test]
    fn a_dm_target_that_is_not_a_live_candidate_addresses_nobody() {
        let hermes = Uuid::from_u128(2);
        let vanished = Uuid::from_u128(9);
        let candidates = vec![candidate(hermes, "hermes")];
        assert!(addressed_agents(&candidates, "안녕", Some(vanished)).is_empty());
    }

    /// A mention of one agent inside a DM with another still reaches both — the
    /// DM rule adds an addressee, it never replaces the one that was named. (The
    /// mentioned outsider is then refused downstream as
    /// `agent_not_channel_member`, which is the existing fail-closed answer.)
    #[test]
    fn the_dm_rule_adds_an_addressee_rather_than_replacing_the_named_one() {
        let hermes = Uuid::from_u128(2);
        let atlas = Uuid::from_u128(3);
        let candidates = vec![candidate(hermes, "hermes"), candidate(atlas, "atlas")];
        let addressed = addressed_agents(&candidates, "@atlas 이것 좀", Some(hermes));
        assert_eq!(
            labelled(&addressed),
            vec![(atlas, "mention"), (hermes, "dm_implicit")]
        );
    }

    /// The two `outbox.method` values a mention can emit are a contract with two
    /// different consumers, and picking the wrong one makes every mention stall
    /// silently. The sets are not the same on both sides: a mention emits exactly
    /// one method — `publish` for the in-process worker, `gateway` for a
    /// hosted turn or an instance with the gateway on — while
    /// `momo_outbox::claim_agent_job_batch` (the in-process worker) claims every
    /// method in `momo_outbox::WORKER_JOB_METHODS`, which is `publish` **and**
    /// `resume_approval` (the job an approved approval enqueues). So an ordinary mention is `publish`, never the resume method,
    /// and the worker's list holds both of its methods and never `gateway`,
    /// whose rows belong to the gateway claim. Pinned here because the branch
    /// that chooses a mention's method is a one-line `if`.
    #[test]
    fn the_job_method_matches_the_consumer_that_claims_it() {
        assert_eq!(MENTION_JOB_METHOD_WORKER, momo_outbox::WORKER_JOB_METHOD);
        assert_eq!(MENTION_JOB_METHOD_WORKER, "publish");
        assert_ne!(MENTION_JOB_METHOD_WORKER, MENTION_JOB_METHOD_GATEWAY);
        assert_ne!(
            MENTION_JOB_METHOD_WORKER,
            momo_outbox::RESUME_APPROVAL_JOB_METHOD,
            "an ordinary mention is not an approval resume"
        );
        assert_ne!(
            MENTION_JOB_METHOD_GATEWAY,
            momo_outbox::RESUME_APPROVAL_JOB_METHOD
        );

        let claimed = momo_outbox::WORKER_JOB_METHODS;
        assert_eq!(
            worker_claim_gaps(&claimed),
            Vec::<String>::new(),
            "the worker's claim list as shipped: {claimed:?}"
        );

        // The judgement can fail: a copy of the list without the resume method
        // (the worker as it was before approvals were consumed) is caught, and
        // so is a copy that also takes the gateway's rows.
        let without_resume: Vec<&str> = claimed
            .iter()
            .copied()
            .filter(|method| *method != momo_outbox::RESUME_APPROVAL_JOB_METHOD)
            .collect();
        assert_eq!(
            worker_claim_gaps(&without_resume),
            vec![format!(
                "missing {}",
                momo_outbox::RESUME_APPROVAL_JOB_METHOD
            )]
        );
        let with_gateway: Vec<&str> = claimed
            .iter()
            .copied()
            .chain([MENTION_JOB_METHOD_GATEWAY])
            .collect();
        assert_eq!(
            worker_claim_gaps(&with_gateway),
            vec![format!("claims {MENTION_JOB_METHOD_GATEWAY}")]
        );
    }

    /// What is wrong with a worker claim list, judged against the methods the
    /// server emits for the in-process worker; empty when the list is right.
    fn worker_claim_gaps(claimed: &[&str]) -> Vec<String> {
        let mut gaps = Vec::new();
        for needed in [
            MENTION_JOB_METHOD_WORKER,
            momo_outbox::RESUME_APPROVAL_JOB_METHOD,
        ] {
            if !claimed.contains(&needed) {
                gaps.push(format!("missing {needed}"));
            }
        }
        if claimed.contains(&MENTION_JOB_METHOD_GATEWAY) {
            gaps.push(format!("claims {MENTION_JOB_METHOD_GATEWAY}"));
        }
        gaps
    }

    /// One audit schema across queued/skipped/paused, so a single query answers
    /// "what happened to this @mention" instead of three shapes a reader unions.
    #[test]
    fn every_mention_outcome_shares_one_detail_schema() {
        let actions = [
            MENTION_QUEUED_ACTION,
            MENTION_SKIPPED_ACTION,
            MENTION_PAUSED_ACTION,
        ];
        let mut unique = actions.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(
            unique.len(),
            actions.len(),
            "each outcome is its own action"
        );
        assert!(MENTION_DIAGNOSTIC_SCHEMA.ends_with(".v0"));
    }

    /// Nothing attested — what a server without the trial variables holds.
    static NO_ATTEST: momo_agent::ConnectorTrialAttest = momo_agent::ConnectorTrialAttest {
        tools_locked: false,
        connectors_locked: false,
        apps: Vec::new(),
    };

    fn send_for(author: Uuid) -> MentionSend<'static> {
        MentionSend {
            workspace_id: Uuid::from_u128(100),
            channel_id: Uuid::from_u128(101),
            message_id: Uuid::from_u128(102),
            message_seq: 7,
            root_id: Some(Uuid::from_u128(103)),
            author_member_id: author,
            author_is_agent: false,
            author_is_human: true,
            body: "고마워요",
            hlc_ts: 0,
            via_token_id: None,
            gateway_enabled: true,
            hosted_delivery_enabled: true,
            subscription_agents_enabled: true,
            claude_subscription_agents_enabled: true,
            connector_trial: &NO_ATTEST,
            context_max_messages: 30,
            shared_runner_allowed_models: &[],
            routing: None,
            // The in-place grant door (#3857) is off here: these units pin the
            // shared gate, not the card.
            inplace_grant_enabled: false,
            called_from_app: false,
            typed_now: false,
            goes_again: false,
            dm_listen: None,
        }
    }

    fn send_for_closed(author: Uuid) -> MentionSend<'static> {
        MentionSend {
            hosted_delivery_enabled: false,
            ..send_for(author)
        }
    }

    /// ADR-0162 증보 5 W1 「같은 관문」: the wake and the mention ask ONE gate
    /// function, so its order is the mention path's order. Pinned here so a
    /// reorder shows up as a unit failure, not only in the docker suite.
    #[test]
    fn the_delivery_gate_keeps_the_mention_order() {
        let human = Uuid::from_u128(1);
        let send = send_for(human);
        let base = candidate(Uuid::from_u128(2), "opener");

        assert_eq!(
            delivery_gate(&base, &send),
            DeliveryGate::Open {
                hosted_connection_id: None
            }
        );

        // Not in the channel is answered before paused.
        let mut absent = base.clone();
        absent.is_channel_member = false;
        absent.paused = true;
        assert_eq!(
            delivery_gate(&absent, &send),
            DeliveryGate::NotChannelMember
        );

        // Every hosted refusal is answered before paused.
        let mut hosted = base.clone();
        hosted.hosted_delivery_disabled = true;
        hosted.paused = true;
        assert_eq!(
            delivery_gate(&hosted, &send_for_closed(human)),
            DeliveryGate::HostedDeliveryNotEnabled
        );
        assert_eq!(
            delivery_gate(&hosted, &send),
            DeliveryGate::HostedConnectionUnavailable
        );
        hosted.hosted_active_connection_id = Some(Uuid::from_u128(9));
        assert_eq!(
            delivery_gate(&hosted, &send),
            DeliveryGate::HostedChannelUnapproved
        );
        hosted.hosted_channel_approved = true;
        assert_eq!(delivery_gate(&hosted, &send), DeliveryGate::Paused);
        hosted.paused = false;
        assert_eq!(
            delivery_gate(&hosted, &send),
            DeliveryGate::Open {
                hosted_connection_id: Some(Uuid::from_u128(9))
            }
        );
        assert_eq!(
            DeliveryGate::HostedChannelUnapproved.skip_reason(),
            "hosted_channel_unapproved"
        );
        assert_eq!(DeliveryGate::Paused.skip_reason(), "agent_paused");

        // #6521: owner_only agent with Pending classification is blocked from
        // personal-billed execution; Classified Personal opens normally.
        let mut owner_key_pending = base.clone();
        owner_key_pending.owner_only = Some(momo_agent::OwnerOnlyScope {
            owner_member_id: human,
            owner_display_name: "Owner".into(),
            harness: momo_agent::SubscriptionHarness::Codex,
            recently_seen: true,
            reconnectable: false,
            uses_owner_key: true,
            personal_agent: false,
        });
        owner_key_pending.classification = None;
        owner_key_pending.classification_status = momo_agent::AgentClassificationStatus::Pending;
        assert_eq!(
            delivery_gate(&owner_key_pending, &send),
            DeliveryGate::ClassificationPending
        );
        assert_eq!(
            DeliveryGate::ClassificationPending.skip_reason(),
            momo_agent::CODE_CLASSIFICATION_PENDING
        );

        let mut owner_key_classified = owner_key_pending;
        owner_key_classified.classification = Some(momo_agent::AgentClassification::Personal);
        owner_key_classified.classification_status =
            momo_agent::AgentClassificationStatus::Classified;
        assert_eq!(
            delivery_gate(&owner_key_classified, &send),
            DeliveryGate::Open {
                hosted_connection_id: None
            }
        );
    }

    /// What F8 (`GET …/members/me/app-runtimes`, ADR-0113 증보 3) says about one delivery-gate stage.
    #[derive(Debug, PartialEq, Eq)]
    enum F8View {
        /// `blocked: null`.
        Deliverable,
        /// `blocked: <reason>`.
        Blocked(crate::routes::app_runtimes::Blocked),
        /// Differs per conversation (membership, the hosted connection's per-channel approval): F8
        /// carries no `channelId`, so the client judges it from the roster / the gate answers after the
        /// send (ADR-0113 증보 3 F8 「대화마다 다른 사실」).
        PerConversation,
        /// A stage that cannot refuse the caller of an F8 agent: F8 projects only the caller's own
        /// non-`owner_only` agents, and the caller is its connector owner.
        CannotApply,
    }

    /// **The one line that turns red when the gate grows a stage.** An exhaustive `match` — no wildcard
    /// arm — over every [`DeliveryGate`] variant. Adding a variant to the gate does not compile here
    /// until someone has decided what F8 says about it (a new agent-level stage almost certainly needs a
    /// new `blocked` value, a new OpenAPI enum entry and a new client sentence, and a `null` that quietly
    /// meant "deliverable" would send people messages the door throws away). The classification below is
    /// ADR-0113 증보 3 F8, line for line.
    fn f8_view(gate: DeliveryGate) -> F8View {
        use crate::routes::app_runtimes::Blocked;
        match gate {
            DeliveryGate::Open { .. } => F8View::Deliverable,
            DeliveryGate::ConnectorTrial(stop) => F8View::Blocked(Blocked::from(stop)),
            DeliveryGate::HostedDeliveryNotEnabled => F8View::Blocked(Blocked::HostedOff),
            DeliveryGate::HostedConnectionUnavailable => F8View::Blocked(Blocked::Connection),
            DeliveryGate::Paused => F8View::Blocked(Blocked::Paused),
            // It turns on who asks (#8175), so it cannot be said once for the agent, as the two beside it cannot.
            DeliveryGate::HostedChannelUnapproved
            | DeliveryGate::NotChannelMember
            | DeliveryGate::GuestNotAllowed => F8View::PerConversation,
            DeliveryGate::PersonalAgent(_)
            | DeliveryGate::OwnerOnly(_)
            | DeliveryGate::ClassificationPending
            | DeliveryGate::ConnectorOwner(_)
            | DeliveryGate::ConnectorOwnerNonPerson => F8View::CannotApply,
        }
    }

    fn f8_answer(blocked: Option<crate::routes::app_runtimes::Blocked>) -> F8View {
        blocked.map_or(F8View::Deliverable, F8View::Blocked)
    }

    /// ADR-0113 증보 3 F8 수용 7 (#4313): `blocked` is the delivery gate's agent-level chain, not a
    /// parallel opinion. The real [`delivery_gate`] is driven over every combination of the facts F8
    /// reads — instance switch, attestation, trial facts, grants, connection, pause — for both paths,
    /// as the agent's owner in a channel the agent belongs to and is approved for, and must agree with
    /// `app_runtimes::blocked` on every one. The sabotages: drop a stage from `blocked` (or reorder two),
    /// and the combinations where that stage decides disagree.
    #[test]
    fn app_runtimes_blocked_agrees_with_the_real_delivery_gate() {
        use crate::routes::app_runtimes::{blocked, runtime_path, Blocked, RuntimePath};
        use momo_agent::{ConnectorOwner, ConnectorTrialAttest, ConnectorTrialFacts};

        const GMAIL: &str = "com.momo.plugins.gmail";
        let owner = Uuid::from_u128(1);
        let owned = |trial: Option<ConnectorTrialFacts>| {
            Some(ConnectorOwner {
                owner_member_id: owner,
                owner_display_name: "이도현".into(),
                trial,
            })
        };
        // Everything the owner's call needs that F8 does not carry: member of the channel, and (hosted)
        // approved for it.
        let in_the_room = |mut agent: MentionCandidate| {
            agent.is_channel_member = true;
            agent.hosted_channel_approved = true;
            agent
        };
        let attests = [
            ConnectorTrialAttest::default(),
            ConnectorTrialAttest {
                tools_locked: true,
                connectors_locked: false,
                apps: vec![GMAIL.to_string()],
            },
            ConnectorTrialAttest {
                tools_locked: true,
                connectors_locked: true,
                apps: Vec::new(),
            },
            ConnectorTrialAttest {
                tools_locked: true,
                connectors_locked: true,
                apps: vec![GMAIL.to_string()],
            },
        ];
        let mut seen: Vec<F8View> = Vec::new();
        let mut checked = 0;

        // hosted_vendor: switch × active connection × paused × attestation (which a hosted agent ignores).
        for hosted_enabled in [true, false] {
            for connection in [None, Some(Uuid::from_u128(9))] {
                for paused in [false, true] {
                    for attest in &attests {
                        let mut agent = candidate(Uuid::from_u128(2), "hosted");
                        agent.connector_owner = owned(None);
                        agent.hosted_delivery_disabled = true;
                        agent.hosted_active_connection_id = connection;
                        agent.paused = paused;
                        let agent = in_the_room(agent);
                        let send = MentionSend {
                            hosted_delivery_enabled: hosted_enabled,
                            connector_trial: attest,
                            ..send_for(owner)
                        };
                        let path = runtime_path(&agent, owner).expect("an F8 hosted agent");
                        assert_eq!(path, RuntimePath::HostedVendor);
                        let view = f8_view(delivery_gate(&agent, &send));
                        assert_eq!(
                            f8_answer(blocked(path, &agent, hosted_enabled, attest)),
                            view,
                            "hosted: enabled={hosted_enabled} connection={connection:?} paused={paused}"
                        );
                        checked += 1;
                        seen.push(view);
                    }
                }
            }
        }

        // hermes_trial: attestation × people × grants × paused × the hosted switch (which the trial ignores).
        for attest in &attests {
            for humans in [0, 1, 2] {
                for granted in [vec![GMAIL.to_string()], Vec::new()] {
                    for paused in [false, true] {
                        for hosted_enabled in [true, false] {
                            let mut agent = candidate(Uuid::from_u128(3), "hermes");
                            agent.connector_owner = owned(Some(ConnectorTrialFacts {
                                active_humans: humans,
                                granted_apps: granted.clone(),
                            }));
                            agent.paused = paused;
                            let agent = in_the_room(agent);
                            let send = MentionSend {
                                hosted_delivery_enabled: hosted_enabled,
                                connector_trial: attest,
                                ..send_for(owner)
                            };
                            let path = runtime_path(&agent, owner).expect("an F8 trial agent");
                            assert_eq!(path, RuntimePath::HermesTrial);
                            let view = f8_view(delivery_gate(&agent, &send));
                            assert_eq!(
                                f8_answer(blocked(path, &agent, hosted_enabled, attest)),
                                view,
                                "hermes: attest={attest:?} humans={humans} granted={granted:?} paused={paused}"
                            );
                            checked += 1;
                            seen.push(view);
                        }
                    }
                }
            }
        }

        // hermes_trial that ALSO has a hosted connection row (review r1 M2: the operator pinned a
        // connected agent to the env link). The gate reads the trial first and then goes on to the
        // hosted stages, so F8 has to follow it there: attestation × people × the hosted switch ×
        // the live connection × paused.
        for attest in &attests {
            for humans in [1, 2] {
                for hosted_enabled in [true, false] {
                    for connection in [None, Some(Uuid::from_u128(9))] {
                        for paused in [false, true] {
                            let mut agent = candidate(Uuid::from_u128(4), "mixed");
                            agent.connector_owner = owned(Some(ConnectorTrialFacts {
                                active_humans: humans,
                                granted_apps: vec![GMAIL.to_string()],
                            }));
                            agent.hosted_delivery_disabled = true;
                            agent.hosted_active_connection_id = connection;
                            agent.paused = paused;
                            let agent = in_the_room(agent);
                            let send = MentionSend {
                                hosted_delivery_enabled: hosted_enabled,
                                connector_trial: attest,
                                ..send_for(owner)
                            };
                            let path = runtime_path(&agent, owner).expect("an F8 trial agent");
                            assert_eq!(path, RuntimePath::HermesTrial);
                            let view = f8_view(delivery_gate(&agent, &send));
                            assert_eq!(
                                f8_answer(blocked(path, &agent, hosted_enabled, attest)),
                                view,
                                "mixed: attest={attest:?} humans={humans} hosted_enabled={hosted_enabled} \
                                 connection={connection:?} paused={paused}"
                            );
                            checked += 1;
                            seen.push(view);
                        }
                    }
                }
            }
        }

        // The grid is not vacuous: it reached deliverable and every blocked value at least once.
        assert!(checked >= 100, "{checked}");
        for expected in [
            F8View::Deliverable,
            F8View::Blocked(Blocked::HostedOff),
            F8View::Blocked(Blocked::Connection),
            F8View::Blocked(Blocked::Attest),
            F8View::Blocked(Blocked::Members),
            F8View::Blocked(Blocked::Apps),
            F8View::Blocked(Blocked::Paused),
        ] {
            assert!(
                seen.contains(&expected),
                "the grid never produced {expected:?}"
            );
        }
        assert!(
            !seen.contains(&F8View::PerConversation) && !seen.contains(&F8View::CannotApply),
            "as the owner, in the room, no non-F8 stage can refuse"
        );
    }

    /// The stages F8 does not carry are exactly the ones the gate answers per conversation or per
    /// caller — pinned by driving them, so the `PerConversation` / `CannotApply` classes in [`f8_view`] are
    /// facts and not labels.
    #[test]
    fn the_stages_f8_leaves_out_are_per_conversation_or_per_caller() {
        let owner = Uuid::from_u128(1);
        let stranger = Uuid::from_u128(5);
        let mut hosted = candidate(Uuid::from_u128(2), "hosted");
        hosted.connector_owner = Some(momo_agent::ConnectorOwner {
            owner_member_id: owner,
            owner_display_name: "이도현".into(),
            trial: None,
        });
        hosted.hosted_delivery_disabled = true;
        hosted.hosted_active_connection_id = Some(Uuid::from_u128(9));
        // Connected, but this channel is not approved for it: per conversation.
        hosted.is_channel_member = true;
        hosted.hosted_channel_approved = false;
        assert_eq!(
            f8_view(delivery_gate(&hosted, &send_for(owner))),
            F8View::PerConversation
        );
        // Not in the channel at all: per conversation.
        hosted.is_channel_member = false;
        assert_eq!(
            f8_view(delivery_gate(&hosted, &send_for(owner))),
            F8View::PerConversation
        );
        // Someone other than the owner calls: per caller (F8 answers for the owner only).
        hosted.is_channel_member = true;
        hosted.hosted_channel_approved = true;
        assert_eq!(
            f8_view(delivery_gate(&hosted, &send_for(stranger))),
            F8View::CannotApply
        );
    }

    /// ADR-0113 증보 2 E3 (#3938): an agent that runs its owner's apps is called
    /// by that human alone. A person other than the owner is told (one
    /// sentence); anyone who is not a person — an agent's A2A mention, a work
    /// host, a system or webhook-shaped author — is refused silently. The owner
    /// passes to the ordinary checks, and no mark changes nothing.
    #[test]
    fn the_connector_owner_gate_tells_a_person_and_stays_silent_for_the_rest() {
        let owner = Uuid::from_u128(1);
        let other_person = Uuid::from_u128(5);
        let mut agent = candidate(Uuid::from_u128(2), "appagent");
        agent.connector_owner = Some(momo_agent::ConnectorOwner {
            owner_member_id: owner,
            owner_display_name: "세은".into(),
            trial: None,
        });
        let open = DeliveryGate::Open {
            hosted_connection_id: None,
        };

        assert_eq!(delivery_gate(&agent, &send_for(owner)), open);
        assert_eq!(
            delivery_gate(&agent, &send_for(other_person)),
            DeliveryGate::ConnectorOwner(SubscriptionNoticeKind::ConnectorNonOwner)
        );
        // Not a person: a work host / webhook / system author.
        let non_person = MentionSend {
            author_is_human: false,
            ..send_for(other_person)
        };
        assert_eq!(
            delivery_gate(&agent, &non_person),
            DeliveryGate::ConnectorOwnerNonPerson
        );
        // An agent author (A2A) — even one that claims the owner's member id is
        // not a person (`author_is_human` is the principal's kind, not an id).
        let a2a = MentionSend {
            author_is_agent: true,
            author_is_human: false,
            ..send_for(other_person)
        };
        assert_eq!(
            delivery_gate(&agent, &a2a),
            DeliveryGate::ConnectorOwnerNonPerson
        );
        // Both refusals share one reason word, so one query answers for both.
        assert_eq!(
            DeliveryGate::ConnectorOwner(SubscriptionNoticeKind::ConnectorNonOwner).skip_reason(),
            SKIP_CONNECTOR_OWNER_NON_OWNER
        );
        assert_eq!(
            DeliveryGate::ConnectorOwnerNonPerson.skip_reason(),
            SKIP_CONNECTOR_OWNER_NON_OWNER
        );
        // A personal agent with the mark: same shapes, not the personal NonOwner arm.
        let mut personal = agent.clone();
        personal.owner_only = Some(momo_agent::OwnerOnlyScope {
            owner_member_id: owner,
            owner_display_name: "세은".into(),
            harness: momo_agent::SubscriptionHarness::Codex,
            recently_seen: true,
            reconnectable: false,
            uses_owner_key: false,
            personal_agent: true,
        });
        assert_eq!(
            delivery_gate(&personal, &non_person),
            DeliveryGate::ConnectorOwnerNonPerson
        );
        // No mark: a stranger's call is the ordinary agent's ordinary call.
        agent.connector_owner = None;
        assert_eq!(delivery_gate(&agent, &send_for(other_person)), open);
    }

    /// The wake's three outcomes are their own actions, distinct from the
    /// mention's, on the same diagnostic schema.
    #[test]
    fn thread_wake_outcomes_are_their_own_actions() {
        let actions = [
            MENTION_QUEUED_ACTION,
            MENTION_SKIPPED_ACTION,
            MENTION_PAUSED_ACTION,
            THREAD_WAKE_QUEUED_ACTION,
            THREAD_WAKE_SKIPPED_ACTION,
            THREAD_WAKE_COALESCED_ACTION,
        ];
        let mut unique = actions.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), actions.len());
        assert_eq!(THREAD_REPLY_WAKE_REASON, Addressing::ThreadReply.as_label());
    }

    /// ADR-0221 D7 (#5391) & ADR-0229 R08/R66/R68 (#7657): `dm_admission_invocable_with_call`
    /// enforces owner-confirmed hosted connections, `hosted_dial_in` liveness, personal-agent
    /// exclusion, owner-only ownership, classification status, connector ownership, paused state,
    /// and the server personal-agent teammate-call decision.
    #[test]
    fn dm_admission_invocable_enforces_hosted_owner_confirmation_and_d7_gates() {
        use teammate_call::server::Call;

        let owner = Uuid::from_u128(1);
        let stranger = Uuid::from_u128(2);
        let conn_id = Uuid::from_u128(99);
        let check = |agent: &MentionCandidate, send: &MentionSend<'_>| {
            dm_admission_invocable_with_call(agent, send, Call::Other)
        };

        let send_claude_off = |author: Uuid| MentionSend {
            claude_subscription_agents_enabled: false,
            ..send_for(author)
        };

        // Team managed agent: callable by anyone.
        let team = candidate(Uuid::from_u128(101), "team");
        assert!(check(&team, &send_for(stranger)));

        // Paused team agent: refused.
        let mut paused = team.clone();
        paused.paused = true;
        assert!(!check(&paused, &send_for(owner)));

        // Hosted agent with active owner-confirmed connection: callable.
        let mut hosted = team.clone();
        hosted.hosted_delivery_disabled = true;
        hosted.hosted_active_connection_id = Some(conn_id);
        hosted.hosted_channel_approved = true;
        hosted.hosted_confirmed_by_owner = true;
        assert!(check(&hosted, &send_for(stranger)));

        // Hosted agent whose active connection was NOT confirmed by owner: refused.
        let mut hosted_unconfirmed = hosted.clone();
        hosted_unconfirmed.hosted_confirmed_by_owner = false;
        assert!(!check(&hosted_unconfirmed, &send_for(owner)));

        // Hosted dial-in agent with no active connection row at all: refused.
        let mut dial_in_offline = team.clone();
        dial_in_offline.config = serde_json::json!({"execution_mode": "hosted_dial_in"});
        assert!(!check(&dial_in_offline, &send_for(owner)));

        // Owner-only agent (classified personal): callable by owner, refused for stranger.
        let mut owner_only = team.clone();
        owner_only.classification = Some(momo_agent::AgentClassification::Personal);
        owner_only.classification_status = momo_agent::AgentClassificationStatus::Classified;
        owner_only.owner_only = Some(momo_agent::OwnerOnlyScope {
            owner_member_id: owner,
            owner_display_name: "주인".into(),
            harness: momo_agent::SubscriptionHarness::Codex,
            recently_seen: true,
            reconnectable: false,
            uses_owner_key: true,
            personal_agent: false,
        });
        assert!(check(&owner_only, &send_for(owner)));
        assert!(!check(&owner_only, &send_for(stranger)));

        // #7657 (R08 · R66 · R68): server personal agent teammate-call gate applies to both
        // team-key (invocation_scope='workspace') and personal-key (uses_owner_key=true) agents.
        let mut team_key_personal = team.clone();
        team_key_personal.classification = Some(momo_agent::AgentClassification::Personal);
        team_key_personal.classification_status = momo_agent::AgentClassificationStatus::Classified;
        assert!(!dm_admission_invocable_with_call(
            &team_key_personal,
            &send_for(stranger),
            Call::Closed
        ));
        assert!(dm_admission_invocable_with_call(
            &team_key_personal,
            &send_for(stranger),
            Call::Allowed {
                owner,
                caller: stranger,
            }
        ));
        let mut paused_personal = team_key_personal.clone();
        paused_personal.paused = true;
        assert!(!dm_admission_invocable_with_call(
            &paused_personal,
            &send_for(stranger),
            Call::Allowed {
                owner,
                caller: stranger,
            }
        ));
        let agent_send = MentionSend {
            author_is_agent: true,
            author_is_human: false,
            ..send_for(stranger)
        };
        assert!(!dm_admission_invocable_with_call(
            &team_key_personal,
            &agent_send,
            Call::Allowed {
                owner,
                caller: stranger,
            }
        ));
        assert!(!dm_admission_invocable_with_call(
            &owner_only,
            &send_for(owner),
            Call::Closed
        ));
        assert!(dm_admission_invocable_with_call(
            &owner_only,
            &send_for(stranger),
            Call::Allowed {
                owner,
                caller: stranger,
            }
        ));

        // Personal agent: refused even for its own owner (even if server call were Allowed).
        let mut personal = owner_only.clone();
        personal.owner_only.as_mut().unwrap().personal_agent = true;
        assert!(!check(&personal, &send_for(owner)));
        assert!(!check(&personal, &send_for(stranger)));
        assert!(!dm_admission_invocable_with_call(
            &personal,
            &send_for(owner),
            Call::Allowed {
                owner,
                caller: owner,
            }
        ));

        // Claude subscription agent when claude_subscription_agents_enabled=false ("brain unavailable"): refused.
        let mut claude_sub = hosted.clone();
        claude_sub.classification = Some(momo_agent::AgentClassification::Personal);
        claude_sub.classification_status = momo_agent::AgentClassificationStatus::Classified;
        claude_sub.owner_only = Some(momo_agent::OwnerOnlyScope {
            owner_member_id: owner,
            owner_display_name: "주인".into(),
            harness: momo_agent::SubscriptionHarness::ClaudeCode,
            recently_seen: true,
            reconnectable: false,
            uses_owner_key: false,
            personal_agent: false,
        });
        assert!(!check(&claude_sub, &send_claude_off(owner)));

        // #7075 (R87): a member's own external connection is offered to its owner only while
        // the workspace's member registration switch is on; off (or absent) refuses it.
        let mut own = hosted.clone();
        own.personal_external = Some(momo_agent::teammate_call::PersonalExternal {
            owner_member_id: owner,
            owner_display_name: "주인".into(),
            owner_standing: true,
            channel_value: None,
        });
        own.workspace_settings = serde_json::json!({"member_personal_hosted_connections": true});
        assert!(check(&own, &send_for(owner)));
        // #7098: switch on, but only its owner may offer it — never another member.
        assert!(!check(&own, &send_for(stranger)));
        // #7098: an owner who left or became a guest cannot offer it either (T6).
        let mut away = own.clone();
        away.personal_external.as_mut().unwrap().owner_standing = false;
        assert!(!check(&away, &send_for(owner)));
        for off in [
            serde_json::json!({}),
            serde_json::json!({"member_personal_hosted_connections": false}),
        ] {
            own.workspace_settings = off;
            assert!(!check(&own, &send_for(owner)));
        }
        // A team connection does not read the switch.
        assert!(check(&hosted, &send_for(owner)));
    }

    #[test]
    fn signal_gate_blocks_owner_only_personal_connector_and_personal_external_agents() {
        let owner = Uuid::from_u128(101);
        let webhook_author = Uuid::from_u128(102);
        let conn_id = Uuid::from_u128(103);
        let trial = momo_agent::ConnectorTrialAttest::default();
        let make_send = |author: Uuid| MentionSend {
            workspace_id: Uuid::from_u128(1),
            channel_id: Uuid::from_u128(2),
            message_id: Uuid::from_u128(3),
            message_seq: 1,
            root_id: None,
            author_member_id: author,
            author_is_agent: false,
            author_is_human: false,
            body: "signal",
            hlc_ts: 1,
            via_token_id: None,
            gateway_enabled: false,
            hosted_delivery_enabled: true,
            subscription_agents_enabled: false,
            claude_subscription_agents_enabled: false,
            connector_trial: &trial,
            context_max_messages: 20,
            inplace_grant_enabled: false,
            shared_runner_allowed_models: &[],
            routing: None,
            called_from_app: false,
            typed_now: false,
            goes_again: false,
            dm_listen: None,
        };
        let allows = |agent: &MentionCandidate, author: Uuid| {
            let send = make_send(author);
            signal_agent_allowed(agent)
                && matches!(delivery_gate(agent, &send), DeliveryGate::Open { .. })
        };

        // Positive controls: regular team managed and team hosted agents pass.
        let managed = candidate(Uuid::from_u128(201), "team-managed");
        assert!(allows(&managed, webhook_author));

        let mut hosted = candidate(Uuid::from_u128(202), "team-hosted");
        hosted.hosted_delivery_disabled = true;
        hosted.hosted_active_connection_id = Some(conn_id);
        hosted.hosted_channel_approved = true;
        assert!(allows(&hosted, webhook_author));

        // 1. owner_only with uses_owner_key = true (personal API key).
        let mut owner_key = managed.clone();
        owner_key.classification = Some(momo_agent::AgentClassification::Personal);
        owner_key.owner_only = Some(momo_agent::OwnerOnlyScope {
            owner_member_id: owner,
            owner_display_name: "owner".into(),
            harness: momo_agent::SubscriptionHarness::Codex,
            recently_seen: true,
            reconnectable: false,
            uses_owner_key: true,
            personal_agent: false,
        });
        assert!(!allows(&owner_key, webhook_author));
        assert!(!allows(&owner_key, owner));

        // 2. owner_only subscription agent (active hosted connection).
        let mut sub_agent = hosted.clone();
        sub_agent.classification = Some(momo_agent::AgentClassification::Personal);
        sub_agent.owner_only = Some(momo_agent::OwnerOnlyScope {
            owner_member_id: owner,
            owner_display_name: "owner".into(),
            harness: momo_agent::SubscriptionHarness::Codex,
            recently_seen: true,
            reconnectable: false,
            uses_owner_key: false,
            personal_agent: false,
        });
        assert!(!allows(&sub_agent, webhook_author));
        assert!(!allows(&sub_agent, owner));

        // 3. personal_agent = true.
        let mut personal = sub_agent.clone();
        personal.owner_only.as_mut().unwrap().personal_agent = true;
        assert!(!allows(&personal, webhook_author));
        assert!(!allows(&personal, owner));

        // 4. connector_owner agent.
        let mut connector = managed.clone();
        connector.connector_owner = Some(momo_agent::ConnectorOwner {
            owner_member_id: owner,
            owner_display_name: "owner".into(),
            trial: None,
        });
        assert!(!allows(&connector, webhook_author));
        assert!(!allows(&connector, owner));

        // 5. personal_external agent (active hosted connection).
        let mut personal_ext = hosted.clone();
        personal_ext.classification = Some(momo_agent::AgentClassification::Personal);
        personal_ext.personal_external = Some(momo_agent::teammate_call::PersonalExternal {
            owner_member_id: owner,
            owner_display_name: "owner".into(),
            owner_standing: true,
            channel_value: None,
        });
        assert!(!allows(&personal_ext, webhook_author));
        assert!(!allows(&personal_ext, owner));

        // Also ensure delivery_gate itself refuses non-member, paused, and unapproved hosted agents.
        let mut paused = managed.clone();
        paused.paused = true;
        assert!(!allows(&paused, webhook_author));

        let mut unapproved = hosted.clone();
        unapproved.hosted_channel_approved = false;
        assert!(!allows(&unapproved, webhook_author));
    }
}
