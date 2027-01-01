//! What an agent that came in by an invite is handed: one person's words, all of them, and whether that person is the
//! one whose assistant it is (ADR-0162 증보 22 WK6 ③ ④, #8092).
//!
//! | when | what this module does | who calls it |
//! |---|---|---|
//! | a person writes on while their request waits | their words join it, or they are a request of their own | `agent_mentions`, and its `follow` for a line without an `@` in a DM two people share |
//! | a call comes while the in-place card waits | it waits on the card itself: no run, no job (증보 5 G2) | `agent_mentions` |
//! | a line that calls nobody follows a call of its author in the same thread | it goes where that call is: the card, or the request | `agent_mentions` |
//! | the card is approved, or its first caller stops | the calls that waited go on | `approvals`, `hosted_seat_approval`, `agent_runs` |
//! | the message that began a request, or a card, is taken down | what joined it and the calls that waited go on | `message_delete` |
//! | the agent takes the job | `work.prompt` is made whole, `work.askedByInviter` is said | `agent_port_tools` |
//!
//! **What does not join** — somebody else's message, one a developer token sent, a timed one, a reply from a
//! notification — is a request of its own. Before this such a message only refreshed the conversation the job showed,
//! so it was in nobody's request; for these connections nothing is folded that way any more.
//!
//! **What is not heard at all**, by decision: what is said to an agent that is paused, a line under a call that it has not
//! taken included. It is not kept for later, as a call is not; the audit row says so. And a line that calls nobody, for an
//! agent that plain replies do not wake (`threadReplyWake: false`, 증보 5 W3).
//!
//! Every other connection passes through here untouched: its jobs are byte for byte what they were.
//!
//! This module owns the order; the reads and writes are `momo_agent::invited_request`'s.

use std::collections::HashMap;

use momo_agent::dm_follow::answers_only_when_called_in_tx;
use momo_agent::in_place_grant::{in_place_channel_facts_in_tx, AUDIT_IN_PLACE_CARD_COALESCED};
use momo_agent::invited_request::{
    asked_by_inviter_in_tx, begun_by_a_line_in_tx, card_of_run_in_tx,
    cards_with_a_call_of_author_in_tx, fit_one_request_in_tx, folded_message_ids,
    invited_agents_awaiting_author_in_tx, joined_to_waiting_run_in_tx, joined_words_in_tx,
    one_request, take_waited_calls_in_tx, wait_for_card_in_tx, waiting_request_of_author_in_tx,
    RequestPlace, WaitForCard, WaitedCall, WaitingCall, AUDIT_CALL_WAITS_FOR_CARD,
};
use momo_agent::{
    load_mention_candidates_in_tx, resolve_mention_routing_with_shared_runner, Addressing,
    HostedSkipReason, MentionCandidate, MentionTrigger, RequestedRouting, RunTrigger,
    THREAD_REPLY_WAKE_REASON,
};
use momo_auth::connection_is_invite_managed_in_tx;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{DbError, PgConnection};
use momo_messaging::{
    agent_context_window_for_member_in_tx, channel_archived_key_share_in_tx,
    speaks_to_another_in_tx,
};
use serde_json::{json, Value};
use uuid::Uuid;

use super::agent_mentions::{
    close_teammate_call_in_tx, closed_call_word, enqueue_turn_in_tx, hosted_skip_notice,
    in_place_grant_card, names_agent, owner_keeps_away_in_tx, requested_routing, route_to_in_tx,
    skip, thread_coalesced_audit, thread_line_audit, thread_reply_gate_in_tx, DeliveryGate,
    InPlaceCard, MentionSend, QueuedMention, Turn, MENTION_QUEUED_ACTION, SKIP_GUEST_NOT_ALLOWED,
    THREAD_WAKE_QUEUED_ACTION, THREAD_WAKE_SKIPPED_ACTION,
};
use super::message_delete::{restore_read_boundaries, set_read_boundaries_aside};

// ---------------------------------------------------------------------------
// while the request waits
// ---------------------------------------------------------------------------

/// Did the agent of this connection come in by an invite?
pub(super) async fn is_invited_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Option<Uuid>,
) -> Result<bool, DbError> {
    match connection_id {
        Some(id) => Ok(connection_is_invite_managed_in_tx(conn, workspace_id, id).await?),
        None => Ok(false),
    }
}

/// Where a message goes on with a request: one thread, or the top level of a conversation that is `one_place`. A 1:1 is, and
/// so is a DM two people share with the agent for a line that is said to it without an `@` (`agent_mentions::follow`). Two
/// calls at the top level of a channel are two requests.
pub(super) fn place_of(one_place: bool, root_id: Option<Uuid>) -> Option<RequestPlace> {
    match root_id {
        Some(root) => Some(RequestPlace::Thread(root)),
        None => one_place.then_some(RequestPlace::DirectMessage),
    }
}

/// What became of a message that would go on with a request of its author.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Joined {
    /// This run took it.
    Run(Uuid),
    /// A request waits there and takes this one not: the message chooses how it is to be answered (`routing`), or together
    /// they would be longer than one request. It begins the next.
    TakesNoMore,
    /// No request of its author waits there. Nothing goes on that was not written by hand in the app.
    NoneWaits,
}

/// Let this message go on with the request its author has waiting at `place`. A call that is not taken is a request of its
/// own either way; a line that calls nobody is one only under [`Joined::TakesNoMore`].
pub(super) async fn join_own_request_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    place: RequestPlace,
) -> Result<Joined, DbError> {
    if !send.run_origin().called_from_app {
        return Ok(Joined::NoneWaits);
    }
    let Some(request) = waiting_request_of_author_in_tx(
        conn,
        send.workspace_id,
        agent.member_id,
        send.channel_id,
        send.author_member_id,
        place,
    )
    .await?
    else {
        return Ok(Joined::NoneWaits);
    };
    if send.routing.is_some() {
        return Ok(Joined::TakesNoMore);
    }
    let mut messages = vec![request.trigger_message_id];
    messages.extend(&request.folded_message_ids);
    messages.push(send.message_id);
    if !fit_one_request_in_tx(conn, send.workspace_id, &messages).await? {
        return Ok(Joined::TakesNoMore);
    }
    let window = agent_context_window_for_member_in_tx(
        conn,
        send.channel_id,
        send.message_id,
        send.context_max_messages,
        Some(agent.member_id),
    )
    .await?;
    let joined = momo_outbox::fold_message_into_pending_agent_job_in_tx(
        conn,
        send.workspace_id,
        request.job_outbox_id,
        &Value::Array(window),
        send.message_id,
    )
    .await?;
    // The row is locked, so it takes it; were it ever not to, the message is not to be lost.
    Ok(if joined {
        Joined::Run(request.run_id)
    } else {
        Joined::TakesNoMore
    })
}

/// What a line that calls nobody did ([`lines_go_on_in_thread_in_tx`]).
#[derive(Debug, Default)]
pub(super) struct WroteOn {
    /// The agent that opened the thread has it already.
    pub(super) opener_has_it: bool,
    /// 이 글을 받았거나 승인 뒤 받을 에이전트예요(ADR-0251 5절).
    pub(super) handed: Vec<Uuid>,
    /// The requests it began.
    pub(super) queued: Vec<QueuedMention>,
}

/// A person writes on in the thread `root_id` and calls nobody. Every agent that still has to hear what this very person
/// called it for there is handed the line too, whoever opened the thread.
///
/// The agent that opened it (`opener`) is woken by the caller as by every plain reply (증보 5 W1), whether or not another
/// one took the line, and its own waiting request takes the line there. Only on a card the line is put here for it as
/// well: an agent that is not approved in the channel is not woken.
///
/// A line that calls somebody else was said to them. An agent whose replies do not wake it (W3) takes none.
pub(super) async fn lines_go_on_in_thread_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    candidates: &[MentionCandidate],
    root_id: Uuid,
    opener: Option<Uuid>,
) -> Result<WroteOn, DbError> {
    let mut wrote_on = WroteOn::default();
    if !send.run_origin().called_from_app {
        return Ok(wrote_on);
    }
    let waiting = invited_agents_awaiting_author_in_tx(
        conn,
        send.workspace_id,
        send.channel_id,
        root_id,
        send.author_member_id,
    )
    .await?;
    for agent_member_id in waiting {
        let Some(agent) = candidates
            .iter()
            .find(|candidate| candidate.member_id == agent_member_id)
            .filter(|candidate| candidate.thread_reply_wake)
        else {
            continue;
        };
        let said_to =
            speaks_to_another_in_tx(conn, send.workspace_id, send.message_id, agent.member_id)
                .await?;
        if said_to.calls && !said_to.calls_listener {
            continue;
        }
        let opened_it = opener == Some(agent.member_id);
        match thread_reply_gate_in_tx(conn, agent, send).await? {
            DeliveryGate::HostedChannelUnapproved if !agent.paused => {}
            _ if opened_it => continue,
            DeliveryGate::Open { .. } => {}
            closed => {
                let why = closed.skip_reason();
                thread_line_audit(conn, send, agent, THREAD_WAKE_SKIPPED_ACTION, why, None).await?;
                continue;
            }
        }
        // 새로 온 줄이라 깨우기의 문이에요(ADR-0241 D6). 기다리는 부름과 카드는 그대로 두고 이 줄만 잇지 않아요. 스레드를 연 에이전트는
        // 부르는 쪽이 이어서 봐요.
        if owner_keeps_away_in_tx(conn, send, agent).await? {
            if !opened_it {
                let why = closed_call_word(agent);
                thread_line_audit(conn, send, agent, THREAD_WAKE_SKIPPED_ACTION, why, None).await?;
                close_teammate_call_in_tx(conn, send, agent).await?;
            }
            continue;
        }
        match line_goes_on_in_tx(conn, send, agent, root_id).await? {
            LineWent::On(began) => {
                wrote_on.handed.push(agent.member_id);
                wrote_on.opener_has_it |= opened_it;
                wrote_on.queued.extend(began);
            }
            LineWent::NotTaken => wrote_on.opener_has_it |= opened_it,
            LineWent::Nowhere => {}
        }
    }
    Ok(wrote_on)
}

/// Where a line that calls nobody went.
enum LineWent {
    /// With a call of its author. `Some`: that request takes no more, so the line began the next.
    On(Option<QueuedMention>),
    /// To a call of its author, and it was not taken: the card keeps no more, or no request could begin. Said where a
    /// refusal is said, and the agent is not woken with it once more.
    NotTaken,
    /// Its author has no call there that this agent has yet to hear.
    Nowhere,
}

/// Let a line that calls nobody go on with what its author called this agent for in the thread `root_id`: it waits for the
/// card that call waits for, or joins the request that is not taken yet, or begins the next when that one takes no more.
/// It never raises a card, and it begins nothing where no call waits.
async fn line_goes_on_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    root_id: Uuid,
) -> Result<LineWent, DbError> {
    let Some(connection_id) = agent.hosted_active_connection_id else {
        return Ok(LineWent::Nowhere);
    };
    let cards = cards_with_a_call_of_author_in_tx(
        conn,
        send.workspace_id,
        send.channel_id,
        root_id,
        send.author_member_id,
        Some(agent.member_id),
    )
    .await?;
    for (approval_id, _) in cards {
        match waits_for_card_in_tx(conn, send, agent, approval_id, false).await? {
            Some(InPlaceCard::Declined) => {
                let why = HostedSkipReason::ChannelUnapproved;
                let action = THREAD_WAKE_SKIPPED_ACTION;
                thread_line_audit(conn, send, agent, action, why.as_str(), None).await?;
                hosted_skip_notice(conn, send, agent, why).await?;
                return Ok(LineWent::NotTaken);
            }
            Some(_) => return Ok(LineWent::On(None)),
            // Decided while the line was on its way. With a yes the call is a request by now, and is looked for below.
            None => {}
        }
    }
    // Read again, because that yes may be younger than `agent`.
    if !agent.hosted_channel_approved {
        let facts =
            in_place_channel_facts_in_tx(conn, send.workspace_id, send.channel_id, connection_id)
                .await?;
        if !facts.is_some_and(|facts| facts.approved_now) {
            return Ok(LineWent::Nowhere);
        }
    }
    match join_own_request_in_tx(conn, send, agent, RequestPlace::Thread(root_id)).await? {
        Joined::Run(run_id) => {
            thread_coalesced_audit(conn, send, agent, run_id).await?;
            Ok(LineWent::On(None))
        }
        Joined::TakesNoMore => {
            let line = Addressing::ThreadReply;
            let began = begins_a_request_in_tx(conn, send, agent, connection_id, line).await?;
            Ok(match began {
                Some(turn) => LineWent::On(Some(turn)),
                None => LineWent::NotTaken,
            })
        }
        Joined::NoneWaits => Ok(LineWent::Nowhere),
    }
}

/// This message begins a request: a call ([`Addressing::Mention`]), or a line that the request before it takes not
/// ([`Addressing::ThreadReply`]). The run of such a line acts for nobody, like that of every plain reply (#6184), so it may
/// do no more than a woken one; who asked is told all the same.
async fn begins_a_request_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    connection_id: Uuid,
    addressing: Addressing,
) -> Result<Option<QueuedMention>, DbError> {
    // A model that is not to be had (the workspace took it off its list while the card waited, or a line that calls nobody
    // chose it) is no reason to lose the words; the agent's own decides, as it does for the call that raised the card.
    let models = send.shared_runner_allowed_models;
    let routing = match resolve_mention_routing_with_shared_runner(agent, send.routing, models)
        .or_else(|_| resolve_mention_routing_with_shared_runner(agent, None, models))
    {
        Ok(routing) => routing,
        Err(_) => {
            not_heard_in_tx(conn, send, agent, addressing, "routing_unavailable").await?;
            return Ok(None);
        }
    };
    let (message_id, agent_member_id) = (send.message_id, agent.member_id);
    let calls = addressing == Addressing::Mention;
    let turn = Turn {
        trigger: if calls {
            RunTrigger::Mention {
                message_id,
                agent_member_id,
            }
        } else {
            RunTrigger::ThreadReply {
                message_id,
                agent_member_id,
            }
        },
        addressing,
        requested: send.routing,
        wake_reason: (!calls).then_some(THREAD_REPLY_WAKE_REASON),
        queued_action: if calls {
            MENTION_QUEUED_ACTION
        } else {
            THREAD_WAKE_QUEUED_ACTION
        },
        announce_offline_queue: calls,
        invoker: None,
        signal: None,
    };
    let trigger = trigger_of(send);
    let connection = Some(connection_id);
    enqueue_turn_in_tx(
        conn, send, &trigger, agent, turn, connection, &routing, &mut None,
    )
    .await
}

/// The audit row of a message that this agent is not handed.
async fn not_heard_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    addressing: Addressing,
    why: &str,
) -> Result<(), DbError> {
    if addressing == Addressing::ThreadReply {
        return thread_line_audit(conn, send, agent, THREAD_WAKE_SKIPPED_ACTION, why, None).await;
    }
    skip(conn, send, &trigger_of(send), agent, addressing, why).await
}

fn trigger_of<'a>(send: &MentionSend<'a>) -> MentionTrigger<'a> {
    MentionTrigger {
        workspace_id: send.workspace_id,
        channel_id: send.channel_id,
        message_id: send.message_id,
        message_seq: send.message_seq,
        author_member_id: send.author_member_id,
        body: send.body,
        hlc_ts: send.hlc_ts,
    }
}

// ---------------------------------------------------------------------------
// while the card waits
// ---------------------------------------------------------------------------

/// Let this call wait for the card `approval_id`: `Some` is what became of it, `None` says that the card is over by now
/// and the call goes on as if there had been none.
pub(super) async fn call_waits_for_card_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    approval_id: Uuid,
) -> Result<Option<InPlaceCard>, DbError> {
    waits_for_card_in_tx(conn, send, agent, approval_id, true).await
}

/// [`call_waits_for_card_in_tx`], for a line that calls nobody as well (`calls`).
async fn waits_for_card_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    approval_id: Uuid,
    calls: bool,
) -> Result<Option<InPlaceCard>, DbError> {
    let call = WaitingCall {
        message_id: send.message_id,
        calls,
        from_app: send.run_origin().called_from_app,
        routing: send.routing.and_then(RequestedRouting::json_value),
    };
    match wait_for_card_in_tx(conn, send.workspace_id, approval_id, &call).await? {
        WaitForCard::Waits => {}
        WaitForCard::CardIsOver => return Ok(None),
        WaitForCard::Full => return Ok(Some(InPlaceCard::Declined)),
    }
    write_audit(
        conn,
        &AuditEntry::new(send.workspace_id, AUDIT_CALL_WAITS_FOR_CARD)
            .by(send.author_member_id)
            .about(agent.member_id)
            .target("message", send.message_id)
            .via_token(send.via_token_id)
            .with_schema(
                momo_agent::in_place_grant::AUDIT_IN_PLACE_CARD_SCHEMA,
                json!({
                    "approval_id": approval_id,
                    "channel_id": send.channel_id,
                    "trigger_message_id": send.message_id,
                }),
            ),
    )
    .await?;
    Ok(Some(InPlaceCard::Stands))
}

/// The card `approval_id` was approved, or an administrator seated the agent over it: the calls that waited there go on.
pub(super) async fn waiting_calls_go_on_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    approval_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    context_max_messages: i64,
) -> Result<(), DbError> {
    let calls = take_calls_in_tx(conn, workspace_id, approval_id).await?;
    let place = (channel_id, agent_member_id);
    calls_go_on_in_tx(conn, workspace_id, place, &calls, context_max_messages).await
}

/// The calls that wait on a card, taken off it. Not read as whoever decided it: what they see of the room may start later.
async fn take_calls_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    approval_id: Uuid,
) -> Result<Vec<WaitedCall>, DbError> {
    let reader = set_read_boundaries_aside(conn).await?;
    let calls = take_waited_calls_in_tx(conn, workspace_id, approval_id).await?;
    restore_read_boundaries(conn, reader).await?;
    Ok(calls)
}

/// From here on the transaction reads as whoever wrote `message`, as when it was sent. The caller puts back who read before.
async fn read_as_its_author_in_tx(
    conn: &mut PgConnection,
    message: &WaitedCall,
) -> Result<(), DbError> {
    let author = message.author_member_id.to_string();
    restore_read_boundaries(conn, (Some(author), None)).await
}

/// Calls that waited for a card nobody said no to go on, in the order they came.
///
/// In a channel that is approved now, what one person said from the app is one request, whichever threads it was said in,
/// and every other call is a request of its own. In one that is not (the card fell with the run it was raised for) the
/// first call raises a card of its own and the rest wait for that one.
///
/// A line that calls nobody goes where a call of its author in the same thread went. One that is there before any such call
/// (the one it was said under is gone) is looked at again when all of them went their way, and ends if there is none.
///
/// A card that was refused, or that ran out of time, ends its calls: that answer was for all of them, and it is on the
/// card for everyone to read.
async fn calls_go_on_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    (channel_id, agent_member_id): (Uuid, Uuid),
    calls: &[WaitedCall],
    context_max_messages: i64,
) -> Result<(), DbError> {
    if calls.is_empty() || channel_archived_key_share_in_tx(conn, channel_id).await? {
        return Ok(());
    }
    let candidates = load_mention_candidates_in_tx(conn, workspace_id, channel_id).await?;
    let Some((agent, connection_id)) = candidates
        .iter()
        .find(|candidate| candidate.member_id == agent_member_id && candidate.is_channel_member)
        .and_then(|agent| Some((agent, agent.hosted_active_connection_id?)))
    else {
        // The agent is not here any more, and neither is anybody to hear the calls.
        return Ok(());
    };
    let reader = set_read_boundaries_aside(conn).await?;
    let mut left: Vec<&WaitedCall> = calls.iter().collect();
    for _ in 0..2 {
        for waited in std::mem::take(&mut left) {
            read_as_its_author_in_tx(conn, waited).await?;
            let routing = waited.call.routing.as_ref().map(requested_routing);
            let send = send_of(
                workspace_id,
                channel_id,
                waited,
                routing.as_ref(),
                context_max_messages,
            );
            // Somebody who became a guest while the card waited calls nobody outside (ADR-0219 D8-2). Only what they said
            // ends.
            if momo_db::guest::is_guest_in_tx(conn, workspace_id, send.author_member_id).await? {
                let addressing = if waited.call.calls {
                    Addressing::Mention
                } else {
                    Addressing::ThreadReply
                };
                not_heard_in_tx(conn, &send, agent, addressing, SKIP_GUEST_NOT_ALLOWED).await?;
            } else if waited.call.calls {
                call_goes_on_in_tx(conn, &send, agent, connection_id).await?;
            } else if let Some(root_id) = send.root_id {
                if let LineWent::Nowhere = line_goes_on_in_tx(conn, &send, agent, root_id).await? {
                    left.push(waited);
                }
            }
        }
    }
    restore_read_boundaries(conn, reader).await
}

/// Somebody stopped the run `run_id`, and with it a whole request: what its author called from the app after that was part
/// of it, but for a call that chose how it is to be answered, which is another. A line that called nobody ends or goes on
/// with the call before it in its thread. The other calls that waited behind the card go on.
///
/// The caller holds the channel's counter: the next of them may raise a card, and that is a line in the room.
pub(super) async fn calls_behind_stopped_run_go_on_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<(), DbError> {
    let Some(card) = card_of_run_in_tx(conn, workspace_id, run_id).await? else {
        return Ok(());
    };
    let mut calls = take_calls_in_tx(conn, workspace_id, card.approval_id).await?;
    // By thread, whether the last call this person made there goes on. The one that was stopped does not.
    let mut goes_on: HashMap<Uuid, bool> = HashMap::new();
    calls.retain(|waited| {
        if !waited.call.from_app || card.request_of != Some(waited.author_member_id) {
            return true;
        }
        let thread = waited.root_id.unwrap_or(waited.call.message_id);
        if waited.call.calls {
            goes_on.insert(thread, waited.call.routing.is_some());
        }
        goes_on.get(&thread) == Some(&true)
    });
    let place = (card.channel_id, card.agent_member_id);
    let window = momo_agent::mention::CONTEXT_WINDOW_DEFAULT;
    calls_go_on_in_tx(conn, workspace_id, place, &calls, window).await
}

/// What hung on a run that ends because a message is taken back: the one that began it, or its card.
pub(super) struct LeftBehind {
    channel_id: Uuid,
    agent_member_id: Uuid,
    /// The calls that waited for the run's card.
    waited: Vec<WaitedCall>,
    /// The lines that had joined its request.
    joined: Vec<WaitedCall>,
    /// A line that calls nobody had begun it.
    begun_by_a_line: bool,
}

/// To be asked before the run is ended and before the copies of the message are blanked. Afterwards it cannot be seen whether
/// the agent had taken the job, and a card that was taken down keeps no calls.
pub(super) async fn left_behind_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    run_id: Uuid,
) -> Result<LeftBehind, DbError> {
    let waited = match card_of_run_in_tx(conn, workspace_id, run_id).await? {
        Some(card) => take_calls_in_tx(conn, workspace_id, card.approval_id).await?,
        None => Vec::new(),
    };
    let joined = joined_to_waiting_run_in_tx(conn, workspace_id, agent_member_id, run_id).await?;
    Ok(LeftBehind {
        channel_id,
        agent_member_id,
        waited,
        begun_by_a_line: !joined.is_empty()
            && begun_by_a_line_in_tx(conn, workspace_id, run_id).await?,
        joined,
    })
}

/// Only one message is gone, so what hung on its runs goes on: the calls that waited for the card, and the lines that had
/// joined the request. Such a line goes its way again as when it was sent, to this agent only. One that calls the agent by
/// name goes first and begins a request; a line that called nobody was said under the call that is gone, and joins that
/// request, or ends if there is none. Where no call is gone, only a line that had begun the request itself, the next line
/// begins it.
///
/// A line that was said to the agent without an `@`, in a DM two people share with it, is a call here: what it was taken for
/// when it was sent stands, however long ago that was (ADR-0217 증보 2026-12-28). Where 「부를 때만 답하기」 was chosen since,
/// only what calls the agent goes on, by an `@` or by its name.
///
/// To be done when the message is a tombstone, or its words would be in the conversation the new job shows. The caller holds
/// the channel's counter, as a send does.
pub(super) async fn what_is_left_goes_on_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    left: &[LeftBehind],
) -> Result<(), DbError> {
    let window = momo_agent::mention::CONTEXT_WINDOW_DEFAULT;
    for left in left {
        let place = (left.channel_id, left.agent_member_id);
        calls_go_on_in_tx(conn, workspace_id, place, &left.waited, window).await?;
        if left.joined.is_empty() {
            continue;
        }
        let candidates = load_mention_candidates_in_tx(conn, workspace_id, left.channel_id).await?;
        let Some(agent) = candidates
            .iter()
            .find(|candidate| candidate.member_id == left.agent_member_id)
        else {
            continue;
        };
        // Where the agent answers only when it is called by now, a line begins nothing (ADR-0217 증보 2026-12-28), and which
        // of them call it is asked where every message is.
        let a_line_begins = left.begun_by_a_line
            && !answers_only_when_called_in_tx(
                conn,
                workspace_id,
                left.channel_id,
                agent.member_id,
            )
            .await?;
        // In a thread, a line that was said to the agent by its name, or with a quote of it, is a call like one with an `@`.
        let calls = |message: &WaitedCall| {
            message.by_name
                || names_agent(agent, &message.body)
                || (message.root_id.is_some() && message.call.calls)
        };
        let (calling, plain): (Vec<_>, Vec<_>) =
            left.joined.iter().partition(|message| calls(message));
        let reader = set_read_boundaries_aside(conn).await?;
        for message in calling.into_iter().chain(plain) {
            read_as_its_author_in_tx(conn, message).await?;
            let send = send_of(workspace_id, left.channel_id, message, None, window);
            if let (true, Some(root_id), false) = (a_line_begins, message.root_id, calls(message)) {
                let gate = thread_reply_gate_in_tx(conn, agent, &send).await?;
                if let DeliveryGate::Open {
                    hosted_connection_id: Some(connection_id),
                } = gate
                {
                    let went = line_goes_on_in_tx(conn, &send, agent, root_id).await?;
                    if let LineWent::Nowhere = went {
                        let line = Addressing::ThreadReply;
                        begins_a_request_in_tx(conn, &send, agent, connection_id, line).await?;
                    }
                    continue;
                }
            }
            // An agent that has no model to answer with is refused here as it is for a send: nothing is written.
            let (only, said_to_it) = (Some(agent.member_id), message.call.calls);
            let call = if message.by_name {
                momo_messaging::called::room::Call::Name(agent.member_id)
            } else {
                Default::default()
            };
            let _refused = route_to_in_tx(
                conn,
                send,
                only,
                said_to_it,
                &call,
                &mut Vec::new(),
                &mut Vec::new(),
            )
            .await?;
        }
        restore_read_boundaries(conn, reader).await?;
    }
    Ok(())
}

/// The call as it was made. What its author chose and where it came from are the call's; the switches a send reads on its
/// way to an agent were read when the card was raised.
fn send_of<'a>(
    workspace_id: Uuid,
    channel_id: Uuid,
    waited: &'a WaitedCall,
    routing: Option<&'a RequestedRouting>,
    context_max_messages: i64,
) -> MentionSend<'a> {
    static NO_TRIAL: momo_agent::ConnectorTrialAttest = momo_agent::ConnectorTrialAttest {
        tools_locked: false,
        connectors_locked: false,
        apps: Vec::new(),
    };
    MentionSend {
        workspace_id,
        channel_id,
        message_id: waited.call.message_id,
        message_seq: waited.seq,
        root_id: waited.root_id,
        author_member_id: waited.author_member_id,
        author_is_agent: false,
        author_is_human: true,
        body: &waited.body,
        hlc_ts: chrono::Utc::now().timestamp_millis(),
        via_token_id: None,
        gateway_enabled: false,
        hosted_delivery_enabled: true,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        connector_trial: &NO_TRIAL,
        context_max_messages,
        inplace_grant_enabled: true,
        shared_runner_allowed_models: &[],
        routing,
        called_from_app: waited.call.from_app,
        typed_now: waited.call.from_app,
        goes_again: true,
        dm_listen: None,
    }
}

async fn call_goes_on_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    connection_id: Uuid,
) -> Result<(), DbError> {
    let called = Addressing::Mention;
    if !agent.hosted_channel_approved {
        match in_place_grant_card(conn, send, &trigger_of(send), agent, connection_id).await? {
            InPlaceCard::Stands => return Ok(()),
            InPlaceCard::NotNeeded => {}
            InPlaceCard::Declined => {
                let why = HostedSkipReason::ChannelUnapproved;
                not_heard_in_tx(conn, send, agent, called, why.as_str()).await?;
                return hosted_skip_notice(conn, send, agent, why).await;
            }
        }
    }
    if let Joined::Run(run_id) =
        join_own_request_in_tx(conn, send, agent, RequestPlace::Channel).await?
    {
        write_audit(
            conn,
            &AuditEntry::new(send.workspace_id, AUDIT_IN_PLACE_CARD_COALESCED)
                .by(send.author_member_id)
                .about(agent.member_id)
                .target("message", send.message_id)
                .run(run_id)
                .with_schema(
                    momo_agent::in_place_grant::AUDIT_IN_PLACE_CARD_SCHEMA,
                    json!({
                        "channel_id": send.channel_id,
                        "trigger_message_id": send.message_id,
                    }),
                ),
        )
        .await?;
        return Ok(());
    }
    begins_a_request_in_tx(conn, send, agent, connection_id, called).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// when the agent takes it
// ---------------------------------------------------------------------------

/// Finish the `work` a connection is handed, in the transaction that hands it over.
///
/// For a connection that came in by an invite: `askedByInviter` is always said, `false` too, and `prompt` takes in what
/// joined the request. For any other nothing is written.
pub(super) async fn finish_work_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    run_id: Uuid,
    payload: &Value,
    work: Option<&mut Value>,
) -> Result<(), DbError> {
    let Some(work) = work.and_then(Value::as_object_mut) else {
        return Ok(());
    };
    if !connection_is_invite_managed_in_tx(conn, workspace_id, connection_id).await? {
        return Ok(());
    }
    let asked = asked_by_inviter_in_tx(conn, workspace_id, connection_id, run_id).await?;
    work.insert("askedByInviter".into(), json!(asked));
    let joined = folded_message_ids(payload.get("folded_message_ids"));
    let joined = joined_words_in_tx(conn, workspace_id, run_id, &joined).await?;
    if !joined.is_empty() {
        let begins = work.get("prompt").and_then(Value::as_str).unwrap_or("");
        let prompt = one_request(begins, &joined);
        work.insert("prompt".into(), json!(prompt));
    }
    Ok(())
}
