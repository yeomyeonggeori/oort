//! Going on without an `@` in a DM with at most two people (ADR-0217 증보 2026-12-28, #8097).
//!
//! The third exit of the mention pass, beside the DM rule and the thread-reply wake, and no second router: it is asked only
//! when nobody was addressed, it wakes **at most one** agent, and what it wakes passes the gates a mention passes and is
//! written by the same [`enqueue_turn_in_tx`].
//!
//! | rule | the message | asked |
//! |---|---|---|
//! | [`WakeRule::Name`] | begins by calling the agent, or has `@이름야` in it | always |
//! | [`WakeRule::Quote`] | quotes the agent | typed now, not turned off |
//! | [`WakeRule::Answer`] | goes on from the agent's answer to its author | typed now, not turned off |
//!
//! The words are read by `momo_messaging::called` and the rows by `momo_agent::dm_follow`; both keep silent when in doubt.
//! No model is asked: a message nobody called an agent with goes to nobody's model because of this file unless a rule says
//! that it was said to that agent.
//!
//! **A message is judged once.** One that goes its way again, because the line whose request it had joined was taken back
//! (`invited_requests`), is what it was when it was sent, and that is on record ([`DM_COALESCED_ACTION`]): the five minutes
//! are not counted a second time. What was chosen for the conversation since is asked.
//!
//! **A refusal is silent**, as the thread-reply wake's is: an audit row at most and never a line in the conversation, for
//! nobody called. The one answer there is goes to the sender alone, about a choice of theirs: a `routing` block that cannot
//! be honoured is their 400, as a mention's is. What is asked **of** the person (the 「확인 뒤 전달」 request, the in-place channel card) is not raised.

use momo_agent::dm_follow::{
    agents_that_follow, load_what_it_comes_after_in_tx, own_lines_since_in_tx, Answer, WakeRule,
};
use momo_agent::find_unclaimed_follow_up_run_in_tx;
use momo_messaging::called::{
    called_at_the_start, has_words, names_in_the_room_in_tx, quoted_for_another, said_to_another,
    tags_somebody, Named,
};
use momo_messaging::first_called_in_tx;

use super::*;
use crate::routes::invited_requests::{is_invited_in_tx, join_own_request_in_tx, place_of, Joined};

const DM_WAKE_QUEUED_ACTION: &str = "agent.dm_wake.queued";
const DM_WAKE_SKIPPED_ACTION: &str = "agent.dm_wake.skipped";

/// What the rules made of a message that addresses nobody.
pub(crate) enum FollowUp {
    /// It was said to an agent that sits here: its turn, or `None` when a waiting turn took the message in or a gate
    /// refused it.
    Judged(Option<QueuedMention>),
    /// It was said to nobody. The agents named here answer in this conversation only when they are called, so a reply in
    /// a thread of theirs does not wake them either.
    SaidToNobody { called_only: Vec<Uuid> },
}

/// Is this message said to an agent although it mentions none, and to which? Then give that agent its turn.
///
/// `judged`: it was taken for one to the one agent among `candidates` when it was sent, and goes its way again.
pub(crate) async fn follow_up_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    candidates: &[MentionCandidate],
    audience: &DmAudience,
    judged: bool,
    handed: &mut Vec<Uuid>,
) -> Result<Result<FollowUp, ApiError>, DbError> {
    let seated = if send.author_is_human && !send.author_is_agent {
        agents_that_follow(audience, send.author_member_id)
    } else {
        Vec::new()
    };
    let (agents, elsewhere): (Vec<&MentionCandidate>, Vec<&MentionCandidate>) = candidates
        .iter()
        .partition(|candidate| seated.contains(&candidate.member_id));
    let mut called_only = Vec::new();
    if agents.is_empty() {
        return Ok(Ok(FollowUp::SaidToNobody { called_only }));
    }
    let mut said_to = called_by_name_in_tx(&mut *conn, send, &agents, &elsewhere)
        .await?
        .map(|agent| (agent, WakeRule::Name));
    if said_to.is_none() {
        let after = load_what_it_comes_after_in_tx(
            &mut *conn,
            send.workspace_id,
            send.channel_id,
            send.message_id,
        )
        .await?;
        // What the message points at: what it quotes, and with no quote the answer right before it.
        let (points_at, goes_on_from) = match after.quoted_author {
            Some(quoted) => (after.quoted_an_agent.then_some(quoted), None),
            None => (
                after.answer.map(|answer| answer.agent_member_id),
                after.answer,
            ),
        };
        called_only = after.called_only;
        let agent = agents
            .iter()
            .find(|agent| judged || points_at == Some(agent.member_id))
            .filter(|agent| {
                send.typed_now && agent.thread_reply_wake && !called_only.contains(&agent.member_id)
            });
        if let Some(agent) = agent {
            let said_to_it = judged
                || (has_words(send.body)
                    && !tags_somebody(send.body)
                    && !said_to_another_in_tx(&mut *conn, send, agent, goes_on_from).await?);
            if said_to_it {
                let rule = match after.quoted_author {
                    Some(quoted) if quoted == agent.member_id => WakeRule::Quote,
                    _ => WakeRule::Answer,
                };
                said_to = Some((*agent, rule));
            }
        }
    }
    let Some((agent, rule)) = said_to else {
        return Ok(Ok(FollowUp::SaidToNobody { called_only }));
    };
    // ADR-0229 D1-6: an agent its author may not see is nobody here too.
    let visible = momo_messaging::members_visible_to_viewer_in_tx(
        &mut *conn,
        send.workspace_id,
        send.author_member_id,
        &[agent.member_id],
    )
    .await?;
    if !visible.contains(&agent.member_id) {
        return Ok(Ok(FollowUp::SaidToNobody { called_only }));
    }
    let woken = wake_in_tx(&mut *conn, send, agent, rule, handed).await?;
    Ok(woken.map(FollowUp::Judged))
}

/// The agent the message calls by name: at its beginning, or with an `@` that has words attached to the name (an exact
/// `@name` was a mention, and never came here). Of two, the one called first. The agents that sit `elsewhere` are nobody to
/// call here, and still names a line may begin with.
pub(crate) async fn called_by_name_in_tx<'a>(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agents: &[&'a MentionCandidate],
    elsewhere: &[&MentionCandidate],
) -> Result<Option<&'a MentionCandidate>, DbError> {
    let named: Vec<Named> = agents.iter().map(|agent| names_of(agent)).collect();
    let mut called = called_at_the_start(send.body, &named);
    if called.is_some() {
        // The other person may have a longer name that begins with the agent's, and the line may begin with a list. Of the
        // agents elsewhere only those its author may see are anybody (ADR-0229 D1-6).
        let mut names =
            names_in_the_room_in_tx(&mut *conn, send.workspace_id, send.channel_id).await?;
        if !elsewhere.is_empty() {
            let ids: Vec<Uuid> = elsewhere.iter().map(|agent| agent.member_id).collect();
            let visible = momo_messaging::members_visible_to_viewer_in_tx(
                &mut *conn,
                send.workspace_id,
                send.author_member_id,
                &ids,
            )
            .await?;
            let seen = elsewhere
                .iter()
                .filter(|agent| visible.contains(&agent.member_id));
            names.extend(seen.map(|agent| names_of(agent)));
        }
        // Nobody calls themselves, whatever name they share with an agent.
        names.retain(|member| member.member_id != send.author_member_id);
        called = called_at_the_start(send.body, &names);
    }
    let by_name = |member: Uuid| {
        agents
            .iter()
            .find(|agent| agent.member_id == member)
            .copied()
    };
    if let Some(agent) = called.and_then(by_name) {
        return Ok(Some(agent));
    }
    let listeners: Vec<(Uuid, Vec<String>)> = named
        .into_iter()
        .map(|agent| {
            let mut names = agent.other_names;
            names.push(agent.display_name);
            (agent.member_id, names)
        })
        .collect();
    Ok(
        first_called_in_tx(&mut *conn, send.workspace_id, send.body, &listeners)
            .await?
            .and_then(by_name),
    )
}

pub(super) fn names_of(agent: &MentionCandidate) -> Named {
    Named {
        member_id: agent.member_id,
        is_agent: true,
        display_name: agent.display_name.clone(),
        other_names: std::iter::once(agent.handle.clone())
            .chain(agent.aliases.iter().cloned())
            .collect(),
    }
}

/// Do its words say that a message which points at `agent` was said to somebody else in the room?
///
/// A quote says whom the line is for, so one that quotes the agent is somebody else's only when it calls them or speaks of
/// the agent. One that goes on from an answer is so wherever it names them, and so is one whose author has turned to
/// somebody else since they asked: 「○○님 이거 보세요」 and then 「모레 어때요?」 are both said to that person, whether the
/// answer came before the first or after it.
async fn said_to_another_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    goes_on_from: Option<Answer>,
) -> Result<bool, DbError> {
    let mut others =
        names_in_the_room_in_tx(&mut *conn, send.workspace_id, send.channel_id).await?;
    others.retain(|member| ![agent.member_id, send.author_member_id].contains(&member.member_id));
    let listener = names_of(agent);
    let Some(answer) = goes_on_from else {
        return Ok(quoted_for_another(send.body, &listener, &others));
    };
    if said_to_another(send.body, &listener, &others) {
        return Ok(true);
    }
    let since = own_lines_since_in_tx(
        &mut *conn,
        send.workspace_id,
        send.channel_id,
        send.author_member_id,
        answer,
        send.message_seq,
    )
    .await?;
    Ok(since
        .iter()
        .any(|(line, quotes_another)| *quotes_another || said_to_another(line, &listener, &others)))
}

/// Give `agent` the message through the gates of a mention, in their order.
async fn wake_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    rule: WakeRule,
    handed: &mut Vec<Uuid>,
) -> Result<Result<Option<QueuedMention>, ApiError>, DbError> {
    let addressing = Addressing::FollowUp(rule);
    let teammate = teammate_call_route_in_tx(&mut *conn, send, agent).await?;
    // Nobody called, so nobody is asked whether the call may go on.
    if let Some(outcome) = wake_closed(teammate) {
        skipped_in_tx(&mut *conn, send, agent, rule, SKIP_TEAMMATE_CALL_CLOSED).await?;
        record_teammate_call(&mut *conn, send, agent, None, outcome).await?;
        return Ok(Ok(None));
    }
    let gate = message_gate_in_tx(&mut *conn, agent, send, addressing).await?;
    let DeliveryGate::Open {
        hosted_connection_id,
    } = gate
    else {
        skipped_in_tx(&mut *conn, send, agent, rule, gate.skip_reason()).await?;
        return Ok(Ok(None));
    };
    // 깨우기의 문이에요(ADR-0241 D6): 기다리는 차례에 합치기 전에 봐요. 쓸 모델이 없으면 합치지만 않고 지금 모델이 없을 때의 끝으로 가요. 그래서 보낸
    // 사람이 고른 모델을 못 쓰면 여전히 그 답이 먼저예요.
    let has_a_model = resolve_mention_routing_with_shared_runner(
        agent,
        send.routing,
        send.shared_runner_allowed_models,
    )
    .is_ok();
    let kept_away = owner_keeps_away_in_tx(&mut *conn, send, agent).await?;
    if kept_away && has_a_model {
        skipped_in_tx(&mut *conn, send, agent, rule, closed_call_word(agent)).await?;
        record_teammate_call(&mut *conn, send, agent, None, OUTCOME_CLOSED).await?;
        return Ok(Ok(None));
    }
    // One thing said in two bubbles is one turn, while nobody has picked the first one up. A message that calls the agent
    // or quotes it says what it is about by itself, and a `routing` block is a choice the waiting turn did not make.
    //
    // An agent that came in by an invite is handed one person's words, all of them and nobody else's (ADR-0162 증보 22 WK6 ④,
    // #8092): its author's own waiting request takes the message itself, whatever rule brought it. The other fold only
    // refreshes the conversation a job shows, and is not for it.
    let joined = if kept_away {
        None
    } else if is_invited_in_tx(&mut *conn, send.workspace_id, hosted_connection_id).await? {
        match place_of(true, send.root_id) {
            Some(place) => match join_own_request_in_tx(&mut *conn, send, agent, place).await? {
                Joined::Run(run_id) => Some(run_id),
                Joined::TakesNoMore | Joined::NoneWaits => None,
            },
            None => None,
        }
    } else if rule == WakeRule::Answer && send.routing.is_none() {
        join_waiting_turn_in_tx(&mut *conn, send, agent).await?
    } else {
        None
    };
    if let Some(run_id) = joined {
        handed.push(agent.member_id);
        let why = "coalesced_into_queued_run";
        audit_in_tx(
            &mut *conn,
            send,
            agent,
            rule,
            DM_COALESCED_ACTION,
            why,
            Some(run_id),
        )
        .await?;
        return Ok(Ok(None));
    }
    let routing = match resolve_mention_routing_with_shared_runner(
        agent,
        send.routing,
        send.shared_runner_allowed_models,
    ) {
        Ok(routing) => routing,
        // What the sender chose just now. A model stored with the agent that it may not use any more is not theirs.
        Err(invalid)
            if send.routing.is_some_and(|chosen| {
                chosen.model.is_some() || !matches!(invalid, RoutingInvalid::ModelNotAllowed)
            }) =>
        {
            return Ok(Err(ApiError::bad_request(invalid.to_string())));
        }
        Err(_) => {
            skipped_in_tx(&mut *conn, send, agent, rule, "routing_unavailable").await?;
            return Ok(Ok(None));
        }
    };
    let invoker = match teammate {
        Some(route) => turn_invoker_in_tx(&mut *conn, send, agent, route).await?,
        None => None,
    };
    let queued = enqueue_turn_in_tx(
        &mut *conn,
        send,
        &trigger_of(send),
        agent,
        Turn {
            // A mention's: the author is who asked, and one message starts one run whatever brought it here.
            trigger: RunTrigger::Mention {
                message_id: send.message_id,
                agent_member_id: agent.member_id,
            },
            addressing,
            // Unlike a thread reply's, this line was said to the agent: what its sender chose is a choice for it.
            requested: send.routing,
            wake_reason: None,
            queued_action: DM_WAKE_QUEUED_ACTION,
            announce_offline_queue: false,
            invoker,
            signal: None,
        },
        hosted_connection_id,
        &routing,
        &mut None,
    )
    .await?;
    if queued.is_some() {
        handed.push(agent.member_id);
        if teammate == Some(TeammateRoute::Teammate) {
            record_teammate_call(&mut *conn, send, agent, hosted_connection_id, "job_created")
                .await?;
        }
    }
    Ok(Ok(queued))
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

/// The audit row of a message that was said to `agent` and that a gate keeps from it.
pub(super) async fn skipped_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    rule: WakeRule,
    reason: &str,
) -> Result<(), DbError> {
    let action = DM_WAKE_SKIPPED_ACTION;
    audit_in_tx(conn, send, agent, rule, action, reason, None).await
}

/// The audit row of a message that started no turn of its own, in the schema of the mention outcomes: ids only.
async fn audit_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
    rule: WakeRule,
    action: &'static str,
    reason: &str,
    run_id: Option<Uuid>,
) -> Result<(), DbError> {
    let trigger = trigger_of(send);
    let mut detail = mention_diagnostic_detail(&trigger, agent, reason, run_id, None, None, None);
    stamp_addressing(&mut detail, Addressing::FollowUp(rule));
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

/// Fold the message into the sender's own turn that nobody has picked up (ADR-0245 CQ8), and say which run took it.
async fn join_waiting_turn_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
) -> Result<Option<Uuid>, DbError> {
    if is_team_ai(agent) {
        return join_team_ai_turn_in_tx(&mut *conn, send, agent, FoldPlace::FollowUp).await;
    }
    let waiting = find_unclaimed_follow_up_run_in_tx(
        &mut *conn,
        send.workspace_id,
        agent.member_id,
        send.channel_id,
        send.message_id,
    )
    .await?;
    let Some(turn) = waiting else {
        return Ok(None);
    };
    // A 「만들기」 request is a turn of its own (ADR-0218 §22).
    if momo_messaging::message_is_make_request_in_tx(&mut *conn, send.workspace_id, send.message_id)
        .await?
    {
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
    let refreshed = momo_outbox::refresh_pending_agent_job_recent_messages_in_tx(
        &mut *conn,
        send.workspace_id,
        turn.job_outbox_id,
        &Value::Array(window),
    )
    .await?;
    Ok(refreshed.then_some(turn.run_id))
}
