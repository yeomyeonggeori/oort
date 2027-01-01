//! A line nobody called an agent with, in a DM two people share with the team AI (ADR-0217 증보 3, #8097).
//!
//! Only a person writing in the conversation can move its listening boundary. Every such line
//! counts, including a photo or a call. Only a line that wakes nobody can start a question.

use momo_agent::dm_listen::{mark_in_tx as mark_the_room_in_tx, Heard};
use momo_messaging::called::{has_words, tags_somebody};
use momo_workspace_actions::team_ai_listen::may_be_chosen;

use super::*;

/// An audience is supplied only when neither a call nor a follow-up took the line.
pub(super) async fn mark_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    candidates: &[MentionCandidate],
    audience: Option<&DmAudience>,
) -> Result<(), DbError> {
    let Some((agent_member_id, env_link)) = send.dm_listen else {
        return Ok(());
    };
    let heard = Heard {
        workspace_id: send.workspace_id,
        channel_id: send.channel_id,
        agent_member_id,
        message_id: send.message_id,
    };
    let ready = candidates
        .iter()
        .any(|agent| agent.member_id == agent_member_id && may_be_chosen(agent));
    let ask = audience.is_some_and(|here| may_be_asked_about(send, here));
    sqlx::query("SAVEPOINT listen_mark")
        .execute(&mut *conn)
        .await?;
    if mark_the_room_in_tx(conn, &heard, env_link, ready, ask)
        .await
        .is_err()
    {
        sqlx::query("ROLLBACK TO SAVEPOINT listen_mark")
            .execute(&mut *conn)
            .await?;
        tracing::warn!(message_id = %heard.message_id, "could not mark a DM for listening");
    }
    sqlx::query("RELEASE SAVEPOINT listen_mark")
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Is it a line one of exactly two people typed just now, to nobody by an `@`, in the conversation itself, with words in it?
fn may_be_asked_about(send: &MentionSend<'_>, audience: &DmAudience) -> bool {
    let people = audience.participants.iter().filter(|seat| !seat.is_agent);
    send.dm_listen.is_some()
        && send.typed_now
        && send.author_is_human
        && !send.author_is_agent
        && send.root_id.is_none()
        && audience.is_shared_by_two()
        && people.clone().count() == 2
        && people
            .clone()
            .any(|seat| seat.member_id == send.author_member_id)
        && has_words(send.body)
        && !tags_somebody(send.body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_agent::ChannelParticipant;

    const ANA: Uuid = Uuid::from_u128(1);

    fn dm(people: u128, agents: u128) -> DmAudience {
        let seat = |id, is_agent| ChannelParticipant {
            member_id: Uuid::from_u128(id),
            is_agent,
        };
        DmAudience {
            is_dm: true,
            participants: (1..=people)
                .map(|id| seat(id, false))
                .chain((101..=100 + agents).map(|id| seat(id, true)))
                .collect(),
        }
    }

    fn asked(change: impl FnOnce(&mut MentionSend<'static>), audience: &DmAudience) -> bool {
        static NO_TRIAL: momo_agent::ConnectorTrialAttest = momo_agent::ConnectorTrialAttest {
            tools_locked: false,
            connectors_locked: false,
            apps: Vec::new(),
        };
        let mut send = MentionSend {
            workspace_id: Uuid::from_u128(9),
            channel_id: Uuid::from_u128(8),
            message_id: Uuid::from_u128(7),
            message_seq: 1,
            root_id: None,
            author_member_id: ANA,
            author_is_agent: false,
            author_is_human: true,
            body: "회의 몇 시였더라?",
            hlc_ts: 0,
            via_token_id: None,
            gateway_enabled: false,
            hosted_delivery_enabled: true,
            subscription_agents_enabled: true,
            claude_subscription_agents_enabled: true,
            connector_trial: &NO_TRIAL,
            context_max_messages: 30,
            inplace_grant_enabled: true,
            shared_runner_allowed_models: &[],
            routing: None,
            called_from_app: false,
            typed_now: true,
            goes_again: false,
            dm_listen: Some((Uuid::from_u128(101), false)),
        };
        change(&mut send);
        may_be_asked_about(&send, audience)
    }

    #[test]
    fn only_a_line_of_one_of_two_people_that_calls_nobody_is_asked_about() {
        let two = dm(2, 1);
        assert!(asked(|_| {}, &two));
        assert!(asked(|_| {}, &dm(2, 2)), "beside another agent as well");

        assert!(!asked(|send| send.dm_listen = None, &two), "the switch");
        assert!(
            !asked(|send| send.typed_now = false, &two),
            "a schedule, a key, the server"
        );
        assert!(!asked(|send| send.author_is_human = false, &two));
        assert!(!asked(|send| send.author_is_agent = true, &two));
        assert!(
            !asked(|send| send.root_id = Some(Uuid::from_u128(5)), &two),
            "a thread"
        );
        assert!(
            !asked(|send| send.author_member_id = Uuid::from_u128(77), &two),
            "a stranger"
        );
        for (people, agents) in [(1, 1), (1, 2), (2, 0), (3, 1)] {
            assert!(!asked(|_| {}, &dm(people, agents)), "{people} and {agents}");
        }
        let channel = DmAudience {
            is_dm: false,
            ..two.clone()
        };
        assert!(!asked(|_| {}, &channel));
        for body in ["", "ㅋㅋㅋ", "👍", ":party_cat:", "@누구 이거 봐요"] {
            assert!(!asked(|send| send.body = body, &two), "{body}");
        }
    }
}
