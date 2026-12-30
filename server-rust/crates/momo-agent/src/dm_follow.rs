//! What a message without a mention comes after, in a direct message with at most two people (ADR-0217 증보 2026-12-28,
//! #8097).
//!
//! Two people who let an agent into their conversation do not write its `@` on every line. A message there wakes one agent
//! when the message **calls it by name**, **quotes** it, or **goes on from its answer to that same person**. This file is
//! the half of that rule which reads rows; the half that reads words is `momo_messaging::called`, and the route composes
//! the two (`routes::agent_mentions::follow`).
//!
//! Like [`crate::dm`], no `INSERT` and no model: rows are read inside the send's transaction, after the channel's counter
//! is locked, so two messages of one moment are judged one after the other.
//!
//! **Nothing here widens who may call an agent.** Whoever a rule names still passes every gate a mention passes. And as in
//! a 1:1 the author has to be a **person** of the roster, besides holding a person's credential: two agents that answer
//! each other's lines would never stop.

use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::dm::{load_dm_audience_in_tx, DmAudience};
use crate::dm_listen::{LISTEN_ADDRESSING, MOVED_SINCE_SQL};
use crate::entangled::DM_COALESCED_ACTION;

/// How long after an answer the person who asked may go on without calling again.
pub const FOLLOW_UP_WITHIN_SECONDS: i32 = 5 * 60;

/// How many lines back the last answer is looked for, and the request it answers. More than anybody writes in
/// [`FOLLOW_UP_WITHIN_SECONDS`], and a bound on what one message reads in a conversation somebody uses alone.
const LINES_LOOKED_BACK: i64 = 200;

/// Why a message without a mention was taken for one to this agent. On the run and on its audit rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeRule {
    /// It calls the agent by name.
    Name,
    /// It quotes a message of the agent's.
    Quote,
    /// It goes on from the agent's answer to its author.
    Answer,
}

impl WakeRule {
    pub fn as_label(self) -> &'static str {
        match self {
            WakeRule::Name => "name",
            WakeRule::Quote => "quote",
            WakeRule::Answer => "answer",
        }
    }
}

/// The agents a message of `author_member_id` may wake here without a mention: those who sit in a DM with at most two
/// people, when its author is one of the two.
///
/// Empty in a 1:1, where every message is the agent's already ([`crate::dm::resolve_dm_addressing`]), and everywhere else.
pub fn agents_that_follow(audience: &DmAudience, author_member_id: Uuid) -> Vec<Uuid> {
    let by_one_of_them = audience
        .participants
        .iter()
        .any(|seat| seat.member_id == author_member_id && !seat.is_agent);
    if !audience.is_shared_by_two() || !by_one_of_them {
        return Vec::new();
    }
    audience
        .participants
        .iter()
        .filter(|seat| seat.is_agent)
        .map(|agent| agent.member_id)
        .collect()
}

/// The answer a message may go on from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Answer {
    pub agent_member_id: Uuid,
    pub seq: i64,
    /// Where the conversation stood when it was asked for: the request, the last line of it when others joined the one that
    /// began it, and for work handed over without one the last line before that work began. What the two people say is
    /// looked at from here, for they talk while an agent works.
    pub asked_seq: i64,
}

/// What one message comes after.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ComesAfter {
    /// Who wrote the message it quotes, unless its own author did.
    pub quoted_author: Option<Uuid>,
    /// That message is an agent's own words or card. A sentence the server wrote in an agent's name is not.
    pub quoted_an_agent: bool,
    /// An agent's answer **to this person**, when nobody else has said anything in the conversation since the request it
    /// answers, and it is fresh ([`FOLLOW_UP_WITHIN_SECONDS`]).
    pub answer: Option<Answer>,
    /// The agents that answer here only when they are called (`dm_agent_answer_mode`).
    pub called_only: Vec<Uuid>,
}

/// Read [`ComesAfter`] of a message that was just written.
///
/// The last thing anybody else said is the newest line of the conversation itself (a thread's line only when it was sent
/// there too) that its author did not write. Passed over are the author's own lines, for one thing said in two bubbles is
/// said once ([`own_lines_since_in_tx`]), the server's lines, what an agent leaves besides its words (a tool's line, a
/// card, a sentence the server wrote for it), and what a turn left that somebody stopped. Everything else ends the
/// exchange: a line of the other person's, even a picture or one that was taken down since, an agent's answer to somebody
/// else, and the line that says that a turn failed. Were that one passed over, the answer before it could be gone on from
/// again, and a model that is down would say so after each thing the two say about it. So does an answer nobody asked for
/// ([`crate::dm_listen`]): whoever writes next did not call the agent, and may be asked about as before.
///
/// **From the request, and not from the answer.** An agent works for a while and the two go on talking. A line of the
/// other person's in between, and what comes after the answer is said to them. The lines are told apart by `seq`, for of
/// two that were sent at one moment the later may have begun its transaction first.
///
/// **A line that was said to the agent and joined a request asked for its answer as well** ([`DM_COALESCED_ACTION`]). An
/// agent that came in by an invite is handed what its author calls it for next in the request that waits (ADR-0162 증보 22
/// WK6 ④), where any other begins a turn for it: the other person may have spoken between the two, and has not since the
/// last of them.
///
/// Whom an answer was for is what the run says (`on_behalf_of_member_id`, or who handed the work over), and for a line
/// written outside a run the author of the message it quotes. Not known is nobody.
pub async fn load_what_it_comes_after_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    message_id: Uuid,
) -> Result<ComesAfter, DbError> {
    let row = sqlx::query(
        "SELECT quoted.author_member_id AS quoted_author, \
                COALESCE(quoted_by.kind = 'agent' AND quoted.type <> 'system' \
                         AND NOT quoted.props ? 'notice_thread_key', false) AS quoted_an_agent, \
                CASE WHEN said.answered AND said.asked_by = mine.author_member_id AND said.fresh \
                      AND said.asked_seq >= mine.seq - $5 \
                      AND NOT EXISTS ( \
                        SELECT 1 FROM message theirs \
                          JOIN member who ON who.workspace_id = theirs.workspace_id AND who.id = theirs.author_member_id \
                         WHERE theirs.workspace_id = mine.workspace_id AND theirs.channel_id = mine.channel_id \
                           AND theirs.seq > said.asked_seq AND theirs.seq < said.seq \
                           AND (theirs.root_id IS NULL OR theirs.also_in_channel) \
                           AND theirs.author_member_id <> mine.author_member_id \
                           AND who.kind = 'human' AND theirs.type <> 'system') \
                     THEN said.author_member_id END AS answered_by, \
                said.seq AS answer_seq, said.asked_seq, \
                ARRAY(SELECT chosen.agent_member_id FROM dm_agent_answer_mode chosen \
                       WHERE chosen.workspace_id = $1 AND chosen.channel_id = $2 \
                         AND chosen.mode = 'called_only') AS called_only \
           FROM message mine \
           LEFT JOIN message quoted ON quoted.workspace_id = mine.workspace_id AND quoted.id = mine.reply_to_id \
                                   AND quoted.author_member_id <> mine.author_member_id \
           LEFT JOIN member quoted_by ON quoted_by.workspace_id = quoted.workspace_id \
                                     AND quoted_by.id = quoted.author_member_id \
           LEFT JOIN LATERAL ( \
             SELECT line.author_member_id, line.seq, \
                    GREATEST( \
                      COALESCE(request.seq, asked.seq, \
                               (SELECT max(before.seq) FROM message before \
                                 WHERE before.workspace_id = line.workspace_id AND before.channel_id = line.channel_id \
                                   AND before.seq < line.seq AND before.seq >= mine.seq - $5 \
                                   AND before.created_at <= run.created_at)), \
                      (SELECT max(more.seq) FROM message more \
                        WHERE more.workspace_id = line.workspace_id AND more.channel_id = line.channel_id \
                          AND more.seq > request.seq AND more.seq < line.seq AND more.seq >= mine.seq - $5 \
                          AND more.author_member_id = mine.author_member_id AND more.deleted_at IS NULL \
                          AND (more.root_id IS NULL OR more.also_in_channel) \
                          AND EXISTS (SELECT 1 FROM audit_log joined \
                                       WHERE joined.workspace_id = more.workspace_id AND joined.target_type = 'message' \
                                         AND joined.target_id = more.id AND joined.run_id = run.id \
                                         AND joined.action = $6))) AS asked_seq, \
                    author.kind = 'agent' AND line.deleted_at IS NULL AND line.state <> 'deleted' \
                      AND run.status IS DISTINCT FROM 'failed' AND run.status IS DISTINCT FROM 'timed_out' \
                      AND run.input->>'addressing' IS DISTINCT FROM $7 AS answered, \
                    CASE WHEN run.id IS NOT NULL \
                         THEN COALESCE(run.on_behalf_of_member_id, run.requested_by_member_id) \
                         ELSE asked.author_member_id END AS asked_by, \
                    COALESCE(run.status = 'running', false) \
                      OR now() - GREATEST(line.created_at, run.finished_at) <= make_interval(secs => $4) AS fresh \
               FROM message line \
               JOIN member author ON author.workspace_id = line.workspace_id AND author.id = line.author_member_id \
               LEFT JOIN agent_run run ON run.workspace_id = line.workspace_id AND run.id = line.run_id \
                                      AND run.agent_member_id = line.author_member_id \
               LEFT JOIN message request ON request.workspace_id = run.workspace_id AND request.id = run.trigger_message_id \
                                        AND request.channel_id = line.channel_id \
               LEFT JOIN message asked ON asked.workspace_id = line.workspace_id AND asked.id = line.reply_to_id \
                                      AND asked.sent_via IS DISTINCT FROM 'server_template' \
              WHERE mine.root_id IS NULL \
                AND line.workspace_id = mine.workspace_id AND line.channel_id = mine.channel_id \
                AND line.seq < mine.seq AND line.seq >= mine.seq - $5 \
                AND (line.root_id IS NULL OR line.also_in_channel) \
                AND line.author_member_id <> mine.author_member_id \
                AND CASE WHEN run.status IN ('failed', 'timed_out') THEN line.type IN ('text', 'system') \
                         WHEN run.status = 'cancelled' OR line.type = 'system' THEN false \
                         ELSE author.kind <> 'agent' OR (line.type = 'text' AND NOT line.props ? 'notice_thread_key') END \
              ORDER BY line.seq DESC LIMIT 1 \
           ) said ON true \
          WHERE mine.workspace_id = $1 AND mine.channel_id = $2 AND mine.id = $3",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(message_id)
    .bind(f64::from(FOLLOW_UP_WITHIN_SECONDS))
    .bind(LINES_LOOKED_BACK)
    .bind(DM_COALESCED_ACTION)
    .bind(LISTEN_ADDRESSING)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(ComesAfter::default());
    };
    let answered_by: Option<Uuid> = row.try_get("answered_by")?;
    let seq: Option<i64> = row.try_get("answer_seq")?;
    let asked_seq: Option<i64> = row.try_get("asked_seq")?;
    let answer = answered_by.zip(seq).zip(asked_seq);
    Ok(ComesAfter {
        quoted_author: row.try_get("quoted_author")?,
        quoted_an_agent: row.try_get("quoted_an_agent")?,
        answer: answer.map(|((agent_member_id, seq), asked_seq)| Answer {
            agent_member_id,
            seq,
            asked_seq,
        }),
        called_only: row.try_get("called_only")?,
    })
}

/// What a person has said in the conversation since they asked for `answer` and before the message with `before_seq`, in
/// their order, and whether each quotes somebody who is neither they nor the agent. A person who has turned to somebody
/// else is not going on from the answer any more, and may have turned before it came; the words of a line say that too, and
/// are the caller's to read.
///
/// The admission card for this agent is written by the server on behalf of the caller.
/// A line that gave the agent a turn was said to it, whoever else it names, and so was one that was judged to be and joined a
/// turn that waited. A line that was only written on in a thread, under a call, was not: it may be to anybody, and an `@`
/// that joined there is not told apart from it. Nor was one that a turn began for and nobody called with
/// ([`crate::dm_listen`]). What was said to another agent while this one worked is passed over too: whoever asks two at
/// once goes on with the one that answers last.
pub async fn own_lines_since_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    author_member_id: Uuid,
    answer: Answer,
    before_seq: i64,
) -> Result<Vec<(String, bool)>, DbError> {
    Ok(sqlx::query_as(
        "SELECT COALESCE(own.body, ''), COALESCE(quoted.author_member_id NOT IN ($3, $4), false) \
           FROM message own \
           LEFT JOIN message quoted ON quoted.workspace_id = own.workspace_id AND quoted.id = own.reply_to_id \
          WHERE own.workspace_id = $1 AND own.channel_id = $2 AND own.author_member_id = $3 \
            AND own.seq > $5 AND own.seq < $7 AND (own.root_id IS NULL OR own.also_in_channel) \
            AND own.type <> 'system' AND own.deleted_at IS NULL \
            AND NOT (own.type = 'approval_request' AND own.props @> jsonb_build_object( \
                       'origin', 'dm_agent_admission', 'agent_member_id', $4::uuid)) \
            AND NOT EXISTS (SELECT 1 FROM agent_run turn \
                             WHERE turn.workspace_id = own.workspace_id AND turn.trigger_message_id = own.id \
                               AND turn.input->>'addressing' IS DISTINCT FROM $9 \
                               AND (turn.agent_member_id = $4 OR own.seq < $6)) \
            AND NOT EXISTS (SELECT 1 FROM audit_log joined \
                             WHERE joined.workspace_id = own.workspace_id AND joined.target_type = 'message' \
                               AND joined.target_id = own.id AND joined.action = $8 \
                               AND (joined.subject_member_id = $4 OR own.seq < $6)) \
          ORDER BY own.seq",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(author_member_id)
    .bind(answer.agent_member_id)
    .bind(answer.asked_seq)
    .bind(answer.seq)
    .bind(before_seq)
    .bind(DM_COALESCED_ACTION)
    .bind(LISTEN_ADDRESSING)
    .fetch_all(&mut *conn)
    .await?)
}

/// When an agent answers in a DM two people share with it (`dm_agent_answer_mode`). Either way it answers an `@`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AnswerMode {
    /// What nobody has changed: called by name, quoted, or gone on from.
    #[default]
    FollowUp,
    /// 「부를 때만 답하기」: called by name alone, and a reply in its thread does not wake it.
    CalledOnly,
}

impl AnswerMode {
    pub fn as_wire(self) -> &'static str {
        match self {
            AnswerMode::FollowUp => "follow_up",
            AnswerMode::CalledOnly => "called_only",
        }
    }

    pub fn from_wire(word: &str) -> Option<Self> {
        [AnswerMode::FollowUp, AnswerMode::CalledOnly]
            .into_iter()
            .find(|mode| mode.as_wire() == word)
    }
}

/// What was chosen in this conversation for each agent somebody chose something for.
pub async fn chosen_answer_modes_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<Vec<(Uuid, AnswerMode)>, DbError> {
    let rows: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT agent_member_id, mode FROM dm_agent_answer_mode WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(agent, mode)| (agent, AnswerMode::from_wire(&mode).unwrap_or_default()))
        .collect())
}

/// Does this agent answer in this conversation only when it is called, **now**? What was chosen counts where two people
/// share a DM with it ([`DmAudience::is_shared_by_two`]): a 1:1 is answered whatever was chosen, and among more people the
/// rules of a channel stand.
pub async fn answers_only_when_called_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let audience = load_dm_audience_in_tx(&mut *conn, channel_id).await?;
    if !audience.is_shared_by_two() {
        return Ok(false);
    }
    let chosen = chosen_answer_modes_in_tx(conn, workspace_id, channel_id).await?;
    Ok(chosen.contains(&(agent_member_id, AnswerMode::CalledOnly)))
}

/// What a choice did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Chosen {
    /// It was so already, and nothing was written.
    AsBefore,
    Changed {
        /// The agent also answered here without being called ([`crate::dm_listen`]), and does not any more.
        speaker_off: bool,
    },
}

/// Choose for one agent in one conversation. The caller holds the conversation's counter, so two people who choose at one
/// moment are taken one after the other.
///
/// The line of `called_only` says that the agent now answers only when it is called, so what nobody calls it with goes to no
/// model from then on either: the agent is not the one who speaks here any more. `follow_up` does not bring that back.
pub async fn choose_answer_mode_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    mode: AnswerMode,
    by: Uuid,
) -> Result<Chosen, DbError> {
    let was = chosen_answer_modes_in_tx(&mut *conn, workspace_id, channel_id)
        .await?
        .into_iter()
        .find(|(agent, _)| *agent == agent_member_id)
        .map_or(AnswerMode::default(), |(_, mode)| mode);
    if was == mode {
        return Ok(Chosen::AsBefore);
    }
    let speaker_off: bool = sqlx::query_scalar(&format!(
        "WITH chosen AS ( \
           INSERT INTO dm_agent_answer_mode (workspace_id, channel_id, agent_member_id, mode) VALUES ($1, $2, $3, $4) \
           ON CONFLICT (workspace_id, channel_id, agent_member_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = now() \
         ), off AS ( \
           UPDATE dm_speaker speaker SET agent_member_id = NULL, since = NULL, chosen_by = $5 \
            WHERE speaker.workspace_id = $1 AND speaker.channel_id = $2 AND speaker.agent_member_id = $3 \
              AND $4 = 'called_only' AND NOT {MOVED_SINCE_SQL} \
           RETURNING 1 \
         ) SELECT EXISTS (SELECT 1 FROM off)"
    ))
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .bind(mode.as_wire())
    .bind(by)
    .fetch_one(&mut *conn)
    .await?;
    Ok(Chosen::Changed { speaker_off })
}

/// An agent sits down in a conversation. Where others sit there already and **every one of them** answers only when it is
/// called, so does the new one, whatever was chosen for it before: people were told that this is how it is there. Where one
/// of them goes on by itself, or nobody sits there yet, nothing changes.
pub async fn take_the_rooms_answer_mode_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO dm_agent_answer_mode AS mine (workspace_id, channel_id, agent_member_id, mode) \
         SELECT $1, $2, $3, 'called_only' \
           FROM membership seat \
           JOIN member other ON other.workspace_id = seat.workspace_id AND other.id = seat.member_id \
           LEFT JOIN dm_agent_answer_mode theirs \
             ON theirs.workspace_id = seat.workspace_id AND theirs.channel_id = seat.channel_id \
            AND theirs.agent_member_id = other.id \
          WHERE seat.workspace_id = $1 AND seat.channel_id = $2 AND seat.left_at IS NULL \
            AND other.kind = 'agent' AND other.id <> $3 AND other.status = 'active' AND other.deleted_at IS NULL \
         HAVING count(*) > 0 AND bool_and(COALESCE(theirs.mode = 'called_only', false)) \
         ON CONFLICT (workspace_id, channel_id, agent_member_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = now() \
          WHERE mine.mode <> EXCLUDED.mode",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dm::ChannelParticipant;

    const ANA: Uuid = Uuid::from_u128(1);
    const BEN: Uuid = Uuid::from_u128(2);
    const CHO: Uuid = Uuid::from_u128(3);
    const COMETTO: Uuid = Uuid::from_u128(4);
    const LUNA: Uuid = Uuid::from_u128(5);

    fn dm(people: &[Uuid], agents: &[Uuid]) -> DmAudience {
        let seat = |is_agent| {
            move |member_id: &Uuid| ChannelParticipant {
                member_id: *member_id,
                is_agent,
            }
        };
        DmAudience {
            is_dm: true,
            participants: people
                .iter()
                .map(seat(false))
                .chain(agents.iter().map(seat(true)))
                .collect(),
        }
    }

    /// Revert: drop the number of people, and an agent answers what three people say to each other.
    #[test]
    fn only_two_people_and_an_agent_they_let_in_go_on_without_a_mention() {
        let both = dm(&[ANA, BEN], &[COMETTO]);
        assert_eq!(agents_that_follow(&both, ANA), [COMETTO]);
        assert_eq!(agents_that_follow(&both, BEN), [COMETTO]);
        assert_eq!(
            agents_that_follow(&dm(&[ANA], &[COMETTO, LUNA]), ANA),
            [COMETTO, LUNA]
        );

        let nobody: [Uuid; 0] = [];
        // Three people, a channel, a 1:1 (its own rule), two people alone.
        assert_eq!(
            agents_that_follow(&dm(&[ANA, BEN, CHO], &[COMETTO]), ANA),
            nobody
        );
        let channel = DmAudience {
            is_dm: false,
            ..both.clone()
        };
        assert_eq!(agents_that_follow(&channel, ANA), nobody);
        assert_eq!(agents_that_follow(&dm(&[ANA], &[COMETTO]), ANA), nobody);
        assert_eq!(agents_that_follow(&dm(&[ANA, BEN], &[]), ANA), nobody);
        // An agent's line, and one of somebody who does not sit there.
        assert_eq!(
            agents_that_follow(&dm(&[ANA, BEN], &[COMETTO, LUNA]), LUNA),
            nobody
        );
        assert_eq!(agents_that_follow(&both, CHO), nobody);
    }

    #[test]
    fn the_rules_have_the_names_the_audit_rows_carry() {
        assert_eq!(
            [WakeRule::Name, WakeRule::Quote, WakeRule::Answer].map(WakeRule::as_label),
            ["name", "quote", "answer"]
        );
        for mode in [AnswerMode::FollowUp, AnswerMode::CalledOnly] {
            assert_eq!(AnswerMode::from_wire(mode.as_wire()), Some(mode));
        }
        assert_eq!(AnswerMode::from_wire("FOLLOW_UP"), None);
        assert_eq!(AnswerMode::default().as_wire(), "follow_up");
    }
}
