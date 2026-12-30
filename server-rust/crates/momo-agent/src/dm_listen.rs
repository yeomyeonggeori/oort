//! Reading what nobody called the team AI with, and asking whether it should answer (ADR-0217 증보 3, #8097): the rows.
//!
//! In a DM that exactly two people share with the team AI, a message that no rule of [`crate::dm_follow`] wakes it with may
//! still ask something it can help with. Where one of them chose it as the agent that answers without being called
//! (`dm_speaker`, one for each conversation), the conversation is marked in the send's own transaction ([`mark_in_tx`]), and
//! once nobody has written for a moment `momo-agent-worker` takes the mark ([`take_due_in_tx`]), shows a model the last lines
//! and asks yes or no.
//!
//! | who | what |
//! |---|---|
//! | `routes::dm_speaker` | who is chosen, by whom, and the line that tells everybody |
//! | `routes::agent_mentions::listen` | is this message one to mark? |
//! | here | the choice, the mark, and [`why_not_in_tx`]: may the agent speak to this line **now**? |
//! | `momo_workspace_actions::team_ai_listen` | which agent may be chosen, what goes to the model, and what comes back |
//! | `momo-agent-worker` | the loop, the limits, the turn that writes |
//!
//! **One judgement of the conversation** ([`here_sql`]), asked every time it matters: when the line is marked, when the mark is
//! taken, when a turn is made, before that turn asks its model and before it writes, and when a screen asks who speaks. What
//! was said before the choice (`since`) is sent to nobody, and the choice ends when somebody comes or
//! goes. **When in doubt, no.**

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// The switch of the whole of it, for the api and the worker alike. Off (nothing set) there is no mark, no question and no
/// answer, and nothing anywhere says that there could be.
pub const SWITCH_ENV: &str = "DM_LISTEN_ENABLED";
/// How many tokens a workspace's questions may take in a day (UTC), the worker's to hold.
pub const DAILY_TOKEN_CAP_ENV: &str = "DM_LISTEN_DAILY_TOKEN_CAP";
pub const DAILY_TOKEN_CAP_DEFAULT: i64 = 100_000;

/// `agent_run.input.addressing` of a run that nobody called for, and `wake_reason` of its job. Nothing joins such a run
/// ([`crate::thread_wake`]), and nothing is gone on from its answer ([`crate::dm_follow`]).
pub const LISTEN_ADDRESSING: &str = "dm_listen";

/// How long nobody writes before the model is asked.
pub const QUIET_SECONDS: i32 = 6;
/// …and the longest it waits from the first line that asked for it, however much is written.
pub const LONGEST_WAIT_SECONDS: i32 = 30;
/// A line older than this is not asked about any more: the worker was away, and they have moved on.
pub const ASK_WITHIN_SECONDS: i32 = 2 * 60;
/// …and one older than this is not answered any more: the turn waited too long behind others.
pub const ANSWER_WITHIN_SECONDS: i32 = 5 * 60;

/// Answers of this kind that one conversation gets.
pub const ANSWERS_PER_HOUR: i64 = 6;
pub const ANSWERS_PER_DAY: i64 = 20;

/// The audit rows. Whether it was asked and what came of it; a line that it said nothing to, and why ([`WhyNot`]); and who
/// turned it on or off, for which agent. There is no word of a message in any of them.
pub const JUDGED_ACTION: &str = "dm.listen.judged";
pub const SKIPPED_ACTION: &str = "dm.listen.skipped";
pub const ON_ACTION: &str = "dm.listen.on";
pub const OFF_ACTION: &str = "dm.listen.off";
pub const AUDIT_SCHEMA: &str = "momo.dm_listen.v1";

/// Only `true` turns it on. Anything else, a misspelling too, leaves it off.
pub fn switched_on(raw: Option<&str>) -> bool {
    raw.map(str::trim) == Some("true")
}

/// Has somebody come or gone since `speaker` was chosen, or has that agent itself left its seat? The two who are left, or
/// back again, never saw who was chosen. True for good: whoever leaves or comes in again has a later time.
pub(crate) const MOVED_SINCE_SQL: &str = "\
    EXISTS (SELECT 1 FROM membership seat \
              JOIN member who ON who.workspace_id = seat.workspace_id AND who.id = seat.member_id \
             WHERE seat.workspace_id = speaker.workspace_id AND seat.channel_id = speaker.channel_id \
               AND (who.kind = 'human' OR who.id = speaker.agent_member_id) \
               AND (seat.joined_at > speaker.since OR seat.left_at > speaker.since))";

/// Does the agent `$3` read here (`$1`, `$2`) what it is not called with? One row where this is a DM: `why` it does not
/// ([`WhyNot`], or NULL when it does) and `since` when. What the agent itself has to be is not in it: that is
/// `momo_workspace_actions::team_ai_listen::may_be_chosen`, over what a mention knows of an agent.
fn here_sql() -> String {
    format!(
        "SELECT speaker.since, \
                CASE WHEN seated.people <> {people} THEN '{two}' \
                     WHEN speaker.agent_member_id IS DISTINCT FROM $3 THEN '{chosen}' \
                     WHEN NOT seated.agent THEN '{away}' \
                     WHEN {MOVED_SINCE_SQL} THEN '{moved}' END AS why \
           FROM channel c \
          CROSS JOIN LATERAL ( \
            SELECT count(*) FILTER (WHERE m.kind = 'human') AS people, \
                   COALESCE(bool_or(m.kind = 'agent' AND m.id = $3), false) AS agent \
              FROM membership ms JOIN member m ON m.workspace_id = ms.workspace_id AND m.id = ms.member_id \
             WHERE ms.workspace_id = c.workspace_id AND ms.channel_id = c.id AND ms.left_at IS NULL \
               AND m.status = 'active' AND m.deleted_at IS NULL) seated \
           LEFT JOIN dm_speaker speaker ON speaker.workspace_id = c.workspace_id AND speaker.channel_id = c.id \
          WHERE c.workspace_id = $1 AND c.id = $2 AND c.kind = 'dm' AND c.archived_at IS NULL",
        people = momo_db::small_dm::PEOPLE,
        two = WhyNot::NotTwoPeople.as_str(),
        chosen = WhyNot::NotChosen.as_str(),
        away = WhyNot::AgentAway.as_str(),
        moved = WhyNot::PeopleChanged.as_str(),
    )
}

/// The room's current choice, independent of whether automatic listening is enabled.
pub async fn chosen_speaker_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let on: Option<Uuid> = sqlx::query_scalar(&format!(
        "SELECT agent_member_id FROM dm_speaker speaker \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id IS NOT NULL AND NOT {MOVED_SINCE_SQL}"
    ))
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(on)
}

/// `by` chooses who answers in this conversation without being called: one agent, or `None`. The agent that was turned on, or
/// off, by it; `None` when it was so already, and nothing was written.
///
/// Whoever is on already stays on from when it was turned on. Where somebody has come or gone since, nobody is on any more,
/// so the same agent begins anew. Only the chosen agent's answer mode changes.
///
/// The caller holds the conversation's counter, so two people who choose at one moment are taken one after the other, and
/// `since` is later than every line that was there before.
pub async fn choose_speaker_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    wanted: Option<Uuid>,
    by: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let on = chosen_speaker_in_tx(conn, workspace_id, channel_id).await?;
    if on == wanted {
        return Ok(None);
    }
    let mode = if wanted.is_some() {
        crate::dm_follow::AnswerMode::FollowUp
    } else {
        crate::dm_follow::AnswerMode::CalledOnly
    };
    sqlx::query(
        "INSERT INTO dm_agent_answer_mode (workspace_id, channel_id, agent_member_id, mode) VALUES ($1, $2, $3, $4) \
         ON CONFLICT (workspace_id, channel_id, agent_member_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(wanted.or(on))
    .bind(mode.as_wire())
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO dm_speaker (workspace_id, channel_id, agent_member_id, since, chosen_by) \
           VALUES ($1, $2, $3, CASE WHEN $3::uuid IS NOT NULL THEN clock_timestamp() END, $4) \
           ON CONFLICT (workspace_id, channel_id) DO UPDATE \
              SET agent_member_id = EXCLUDED.agent_member_id, since = EXCLUDED.since, chosen_by = EXCLUDED.chosen_by",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(wanted)
    .bind(by)
    .execute(&mut *conn)
    .await?;
    Ok(wanted.or(on))
}

/// A line of a conversation, and the agent that may answer it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Heard {
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
    pub message_id: Uuid,
}

/// Advance the boundary for every human line the chosen agent cannot hear, even one
/// that would never start a question. Never move it past a change of membership:
/// doing so would revive a choice that ended when the seats changed.
pub async fn mark_in_tx(
    conn: &mut PgConnection,
    heard: &Heard,
    env_link: bool,
    ready: bool,
    ask: bool,
) -> Result<(), DbError> {
    sqlx::query(&format!(
        "WITH line AS MATERIALIZED ( \
            SELECT said.id, said.created_at, said.author_member_id, said.reply_to_id, \
                   (here.why IS NULL AND $9 \
                    AND NOT EXISTS (SELECT 1 FROM agent_provider_pin pin WHERE pin.workspace_id = $1 \
                                    AND pin.agent_member_id = $3 AND pin.kind = 'operator_env') \
                    AND dm_listen_has_model(said.author_member_id, $8)) AS available \
              FROM ({here}) here \
              JOIN message said ON said.workspace_id = $1 AND said.channel_id = $2 AND said.id = $4 \
             WHERE here.since < said.created_at AND said.root_id IS NULL \
        ), advanced AS ( \
            UPDATE dm_speaker speaker SET since = line.created_at FROM line \
             WHERE speaker.workspace_id = $1 AND speaker.channel_id = $2 AND speaker.agent_member_id = $3 \
               AND NOT line.available AND NOT {MOVED_SINCE_SQL} \
        ) \
        INSERT INTO dm_listen_due AS due \
           (workspace_id, channel_id, agent_member_id, first_at, ask_at, last_message_id) \
         SELECT $1, $2, $3, line.created_at, line.created_at + make_interval(secs => $5), line.id \
           FROM line \
          WHERE line.available AND $10 \
            AND NOT EXISTS (SELECT 1 FROM message quoted \
                             WHERE quoted.workspace_id = $1 AND quoted.id = line.reply_to_id \
                               AND quoted.author_member_id NOT IN (line.author_member_id, $3)) \
         ON CONFLICT (workspace_id, channel_id, agent_member_id) DO UPDATE \
            SET last_message_id = EXCLUDED.last_message_id, \
                first_at = CASE WHEN due.ask_at < EXCLUDED.first_at - make_interval(secs => $7) \
                                THEN EXCLUDED.first_at ELSE due.first_at END, \
                ask_at = CASE WHEN due.ask_at < EXCLUDED.first_at - make_interval(secs => $7) \
                              THEN EXCLUDED.ask_at \
                              ELSE GREATEST(due.first_at, LEAST(EXCLUDED.ask_at, \
                                        due.first_at + make_interval(secs => $6))) END",
        here = here_sql()
    ))
    .bind(heard.workspace_id)
    .bind(heard.channel_id)
    .bind(heard.agent_member_id)
    .bind(heard.message_id)
    .bind(f64::from(QUIET_SECONDS))
    .bind(f64::from(LONGEST_WAIT_SECONDS))
    .bind(f64::from(ASK_WITHIN_SECONDS))
    .bind(env_link)
    .bind(ready)
    .bind(ask)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// A mark whose time has come.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Due {
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
}

/// The marks whose time has come, in every workspace, the oldest first. For the worker's own login role: it is the one that
/// looks across workspaces, as it does for the jobs it takes, and it takes nothing here.
pub async fn due_now(conn: &mut PgConnection, limit: i64) -> Result<Vec<Due>, DbError> {
    let rows: Vec<(Uuid, Uuid, Uuid)> = sqlx::query_as(
        "SELECT workspace_id, channel_id, agent_member_id FROM dm_listen_due \
          WHERE ask_at <= now() ORDER BY ask_at LIMIT $1",
    )
    .bind(limit)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(workspace_id, channel_id, agent_member_id)| Due {
            workspace_id,
            channel_id,
            agent_member_id,
        })
        .collect())
}

/// Take the mark away, and say which line it stood on. `None`: somebody else has it, or a new line has moved it on.
///
/// The row goes before anything is asked, so a conversation is asked about **at most once**, and a worker that dies has
/// asked for nothing. Commit right after: a send waits for this row.
pub async fn take_due_in_tx(conn: &mut PgConnection, due: &Due) -> Result<Option<Heard>, DbError> {
    let message_id: Option<Uuid> = sqlx::query_scalar(
        "DELETE FROM dm_listen_due due \
          USING (SELECT workspace_id, channel_id, agent_member_id FROM dm_listen_due \
                  WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 AND ask_at <= now() \
                    FOR UPDATE SKIP LOCKED) mine \
          WHERE due.workspace_id = mine.workspace_id AND due.channel_id = mine.channel_id \
            AND due.agent_member_id = mine.agent_member_id \
         RETURNING due.last_message_id",
    )
    .bind(due.workspace_id)
    .bind(due.channel_id)
    .bind(due.agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(message_id.map(|message_id| Heard {
        workspace_id: due.workspace_id,
        channel_id: due.channel_id,
        agent_member_id: due.agent_member_id,
        message_id,
    }))
}

/// Why the team AI says nothing to a line, in closed words: `detail.reason` of `dm.listen.skipped`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WhyNot {
    /// The server does not do this at all ([`SWITCH_ENV`]).
    Off,
    /// No conversation of exactly two people any more.
    NotTwoPeople,
    /// Nobody chose it here, it was turned off, or the line was written before it was turned on.
    NotChosen,
    /// Somebody came or went since it was turned on, the agent itself too.
    PeopleChanged,
    /// The agent sits here no more, rests, or is not the team's.
    AgentAway,
    /// Somebody has written since.
    NewerLine,
    /// The line was taken down.
    LineGone,
    /// The words differ from the ones the turn was made for.
    LineEdited,
    /// It is too old by now.
    TooLate,
    /// Nothing new can be said in the conversation (ADR-0241 D6), and so nothing of it is sent to anybody.
    RoomShut,
    /// The line calls one of the others by name.
    CallsAnother,
    /// The agent itself has written since.
    SpokeSince,
    /// The conversation has had its share of such answers.
    RoomLimit,
    /// The workspace's questions have had their share of the day ([`DAILY_TOKEN_CAP_ENV`]).
    DailyTokenCap,
    /// The team AI has reached a limit of its own, or its person asks too often.
    TeamAiLimit,
    /// There is no model to ask.
    NoModel,
    /// The turn found that there is nothing to say.
    NothingToSay,
    /// The turn found no answer: its model did not give one that can be used, or something failed.
    NoAnswer,
}

impl WhyNot {
    pub fn as_str(self) -> &'static str {
        match self {
            WhyNot::Off => "listen_off",
            WhyNot::NotTwoPeople => "not_two_people",
            WhyNot::NotChosen => "not_chosen",
            WhyNot::PeopleChanged => "people_changed",
            WhyNot::AgentAway => "agent_away",
            WhyNot::NewerLine => "newer_line",
            WhyNot::LineGone => "line_gone",
            WhyNot::LineEdited => "line_edited",
            WhyNot::TooLate => "too_late",
            WhyNot::RoomShut => "room_shut",
            WhyNot::CallsAnother => "calls_another",
            WhyNot::SpokeSince => "agent_spoke_since",
            WhyNot::RoomLimit => "room_limit",
            WhyNot::DailyTokenCap => "daily_token_cap",
            WhyNot::TeamAiLimit => "team_ai_limit",
            WhyNot::NoModel => "no_model",
            WhyNot::NothingToSay => "nothing_to_say",
            WhyNot::NoAnswer => "no_answer",
        }
    }
}

/// Does the agent read what it is not called with in this conversation, **now**, and since when? Everything but the line and
/// the agent itself. The caller asks for the counter first when it goes on to write.
pub async fn listening_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Result<DateTime<Utc>, WhyNot>, DbError> {
    let row: Option<(Option<DateTime<Utc>>, Option<String>)> = sqlx::query_as(&here_sql())
        .bind(workspace_id)
        .bind(channel_id)
        .bind(agent_member_id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(match row {
        None => Err(WhyNot::NotTwoPeople),
        Some((since, None)) => since.ok_or(WhyNot::NotChosen),
        Some((_, Some(why))) => Err([
            WhyNot::NotTwoPeople,
            WhyNot::AgentAway,
            WhyNot::PeopleChanged,
        ]
        .into_iter()
        .find(|word| word.as_str() == why)
        .unwrap_or(WhyNot::NotChosen)),
    })
}

/// The line a turn would answer, as it reads now.
#[derive(Clone, PartialEq, Eq)]
pub struct Line {
    pub seq: i64,
    pub author_member_id: Uuid,
    pub body: String,
    pub hlc_ts: i64,
}

impl Line {
    /// Compare the live words without copying them into a job.
    pub fn body_digest(&self) -> String {
        momo_wire::sha256_hex(self.body.as_bytes())
    }
}

/// People's words are in it: a stray `{:?}` is not how they reach a log.
impl std::fmt::Debug for Line {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Line")
            .field("seq", &self.seq)
            .field("author_member_id", &self.author_member_id)
            .finish_non_exhaustive()
    }
}

/// **May the agent speak to this line now?** [`listening_in_tx`], and the line itself: a person wrote it in the conversation
/// after the agent was turned on, it is still there, nobody has written since, and it is not older than
/// `within_seconds`.
///
/// Before writing, the caller holds the conversation's counter: a line that was being sent is there by then, or comes after
/// what is written.
pub async fn why_not_in_tx(
    conn: &mut PgConnection,
    heard: &Heard,
    within_seconds: i32,
) -> Result<Result<Line, WhyNot>, DbError> {
    let listening = listening_in_tx(
        &mut *conn,
        heard.workspace_id,
        heard.channel_id,
        heard.agent_member_id,
    )
    .await?;
    if let Err(why) = listening {
        return Ok(Err(why));
    }
    let row = sqlx::query(
        "SELECT said.seq, said.author_member_id, COALESCE(said.body, '') AS body, said.hlc_ts, \
                said.created_at < now() - make_interval(secs => $5) AS late, NOT EXISTS (SELECT 1 FROM dm_speaker s \
                  WHERE s.workspace_id = $1 AND s.channel_id = $2 AND s.agent_member_id = $3 AND s.since < said.created_at) AS unheard, \
                COALESCE(since.newer, false) AS newer, COALESCE(since.spoke, false) AS spoke \
           FROM message said \
          CROSS JOIN LATERAL ( \
            SELECT bool_or(later.author_member_id <> $3) AS newer, bool_or(later.author_member_id = $3) AS spoke \
              FROM message later \
             WHERE later.workspace_id = said.workspace_id AND later.channel_id = said.channel_id \
               AND later.seq > said.seq AND later.type <> 'system' \
               AND (later.root_id IS NULL OR later.also_in_channel)) since \
           JOIN membership seat ON seat.workspace_id = said.workspace_id AND seat.channel_id = said.channel_id \
                               AND seat.member_id = said.author_member_id AND seat.left_at IS NULL \
           JOIN member who ON who.workspace_id = said.workspace_id AND who.id = said.author_member_id \
                          AND who.kind = 'human' AND who.status = 'active' AND who.deleted_at IS NULL \
          WHERE said.workspace_id = $1 AND said.channel_id = $2 AND said.id = $4 AND said.root_id IS NULL \
            AND said.type = 'text' AND said.deleted_at IS NULL AND said.sent_via IS DISTINCT FROM 'server_template'",
    )
    .bind(heard.workspace_id)
    .bind(heard.channel_id)
    .bind(heard.agent_member_id)
    .bind(heard.message_id)
    .bind(f64::from(within_seconds))
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(Err(WhyNot::LineGone));
    };
    if row.try_get("unheard")? {
        return Ok(Err(WhyNot::NotChosen));
    }
    if row.try_get("newer")? {
        return Ok(Err(WhyNot::NewerLine));
    }
    if row.try_get("spoke")? {
        return Ok(Err(WhyNot::SpokeSince));
    }
    if row.try_get("late")? {
        return Ok(Err(WhyNot::TooLate));
    }
    Ok(Ok(Line {
        seq: row.try_get("seq")?,
        author_member_id: row.try_get("author_member_id")?,
        body: row.try_get("body")?,
        hlc_ts: row.try_get("hlc_ts")?,
    }))
}

/// How many tokens the workspace's questions have taken since 00:00 UTC, by the audit row that each of them leaves.
pub async fn tokens_asked_today_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<i64, DbError> {
    let tokens: i64 = sqlx::query_scalar(
        "SELECT COALESCE(sum((detail->>'tokens')::bigint), 0)::bigint FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 \
            AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'",
    )
    .bind(workspace_id)
    .bind(JUDGED_ACTION)
    .fetch_one(&mut *conn)
    .await?;
    Ok(tokens)
}

/// Has the conversation had its share of such answers, those on their way included? A turn that ended without a word is none.
pub async fn answered_enough_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let (hour, day): (i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour'), count(*) FROM agent_run \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND created_at > now() - interval '1 day' AND input->>'addressing' = $4 \
            AND status IN ('queued', 'running', 'succeeded')",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .bind(LISTEN_ADDRESSING)
    .fetch_one(&mut *conn)
    .await?;
    Ok(hour >= ANSWERS_PER_HOUR || day >= ANSWERS_PER_DAY)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_word_turns_it_on() {
        assert!(switched_on(Some("true")) && switched_on(Some(" true\n")));
        for off in [
            None,
            Some(""),
            Some("TRUE"),
            Some("1"),
            Some("yes"),
            Some("false"),
            Some("ture"),
        ] {
            assert!(!switched_on(off), "{off:?}");
        }
    }

    /// The runbook counts by them.
    #[test]
    fn the_reasons_are_closed_words() {
        let all = [
            WhyNot::Off,
            WhyNot::NotTwoPeople,
            WhyNot::NotChosen,
            WhyNot::PeopleChanged,
            WhyNot::AgentAway,
            WhyNot::NewerLine,
            WhyNot::LineGone,
            WhyNot::LineEdited,
            WhyNot::TooLate,
            WhyNot::RoomShut,
            WhyNot::CallsAnother,
            WhyNot::SpokeSince,
            WhyNot::RoomLimit,
            WhyNot::DailyTokenCap,
            WhyNot::TeamAiLimit,
            WhyNot::NoModel,
            WhyNot::NothingToSay,
            WhyNot::NoAnswer,
        ]
        .map(WhyNot::as_str);
        let mut apart = all.to_vec();
        apart.sort_unstable();
        apart.dedup();
        assert_eq!(apart.len(), all.len());
        assert!(all
            .iter()
            .all(|word| word.chars().all(|c| c.is_ascii_lowercase() || c == '_')));
    }

    #[test]
    fn a_line_is_not_said_in_a_log() {
        let line = Line {
            seq: 7,
            author_member_id: Uuid::nil(),
            body: "비밀-말".to_string(),
            hlc_ts: 0,
        };
        let shown = format!("{line:?}");
        assert!(
            !shown.contains("비밀") && shown.contains("seq: 7"),
            "{shown}"
        );
    }
}
