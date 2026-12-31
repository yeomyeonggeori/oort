//! ADR-0162 증보 22 WK2 — when an outside agent has a reason to wake, and which value stands for it (#8092).
//!
//! The wake address (`momo_auth::agent_wake`) answers a value that a script compares with the ones it has seen. The value is
//! worked out from the reasons that wait **now** and from nothing else: nobody remembers what was given before, so asking
//! changes nothing. This module is that working out, on plain times, and the one read of what people decided about an agent's
//! proposals. What a call is and when it became the connection's to take is `momo_outbox::waiting_hosted_calls_in_tx`.
//! It also says what an agent that is awake does now ([`next_step`], WK6), so that it does not have to ask whether there is more.
//!
//! ## Groups
//!
//! The reason that arose first opens a group, and the group gives a new value when it opens and again [`AGAIN_AFTER`] later. A
//! reason that arises in between gives one too. Two values of one group are at least [`APART`] apart: the later one waits, and
//! covers everything that arose by then. A reason that arises after the group's fifteen minutes opens the next group, whose
//! first value covers whatever the one before still had to say.
//!
//! A person who calls again (증보 26) is a reason of its own that does not wait that long: its value is [`RECALL_APART`] after
//! the last one. It lasts as long as a call that already waited when the person did.
//!
//! **The promise** ([`newest_value_moment`]'s last test): every call nobody has taken gets, within three minutes of arising, a
//! value that was never given before. The script wakes its agent for a value it has not seen, so "not null" would not do.

use chrono::{DateTime, Duration, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// How long after it opened a group gives a value again.
pub const AGAIN_AFTER: [Duration; 2] = [Duration::minutes(3), Duration::minutes(15)];
/// The least time between two values of one group.
pub const APART: Duration = Duration::minutes(3);
/// The least time between the last value and the one a person's calling again gives (증보 26).
pub const RECALL_APART: Duration = Duration::minutes(1);
/// How long a call waits before people are offered to call again.
pub const RECALL_OFFERED_AFTER: Duration = Duration::minutes(3);
/// How often one call wakes the agent again because the agent took it and let it go.
pub const LET_GO_WAKES_PER_CALL: i64 = 2;
/// How long a decided proposal is news.
pub const DECISION_IS_NEWS_FOR: Duration = Duration::hours(24);
/// How long after it was given something to do an agent goes on by itself and is not woken (WK2).
pub const AT_WORK_FOR: Duration = Duration::minutes(1);

/// A call the connection could take now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WaitingCall {
    /// When it became the connection's to take: it was made, or the agent that had taken it let it go.
    pub since: DateTime<Utc>,
    /// How often it was taken before.
    pub taken: i64,
}

/// Everything the value is worked out from, read at `now`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeReasons {
    pub now: DateTime<Utc>,
    /// It made its first connection, is neither paused nor archived, and may take a job and answer it. Nothing wakes any other.
    pub may_work: bool,
    /// Until then the agent is at work and goes on by itself.
    pub quiet_until: Option<DateTime<Utc>>,
    pub address_made_at: DateTime<Utc>,
    /// The agent asked for work after the address had been looked at.
    pub confirmed: bool,
    pub calls: Vec<WaitingCall>,
    /// When a person called again. All of a day, not only the last: the value is worked out anew from the first reason on.
    pub recalled_at: Vec<DateTime<Utc>>,
    /// When people decided proposals of its own that it was not told about and may read about.
    pub decided_at: Vec<DateTime<Utc>>,
}

/// The moment of the value the address answers, or `None` for null.
pub fn wake_moment(reasons: &WakeReasons) -> Option<DateTime<Utc>> {
    let now = reasons.now;
    if !reasons.may_work || reasons.quiet_until.is_some_and(|until| now < until) {
        return None;
    }
    let first_look = (!reasons.confirmed).then_some(reasons.address_made_at);
    // Also for a call that wakes nobody by itself any more: this is a person asking.
    let waits_since = reasons.calls.iter().map(|call| call.since).min();
    let recalled = reasons.recalled_at.iter().copied();
    let recalled = recalled.filter(|at| waits_since.is_some_and(|since| since <= *at));
    let recalled: Vec<_> = recalled.collect();
    let calls = reasons.calls.iter();
    let calls = calls.filter(|call| call.taken <= LET_GO_WAKES_PER_CALL);
    let decided = reasons.decided_at.iter().copied();
    let decided = decided.filter(|at| now < *at + DECISION_IS_NEWS_FOR);
    let arose: Vec<_> = first_look
        .into_iter()
        .chain(calls.map(|call| call.since))
        .chain(decided)
        .collect();
    newest_value_moment(&arose, &recalled, now)
}

/// The moment of the newest value that reasons which arose at `arose`, and people who called again at `recalled`, have given by
/// `now` (module docs). `None` when nothing has arisen.
pub fn newest_value_moment(
    arose: &[DateTime<Utc>],
    recalled: &[DateTime<Utc>],
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    // Each with how far from the last value its own is.
    let asks = arose.iter().map(|at| (*at, APART));
    let asks = asks.chain(recalled.iter().map(|at| (*at, RECALL_APART)));
    let mut asks: Vec<_> = asks.filter(|(at, _)| *at <= now).collect();
    asks.sort_unstable();
    let mut newest = None;
    let mut rest = asks.as_slice();
    while let Some(&(opened, apart)) = rest.first() {
        let again = AGAIN_AFTER.map(|after| (opened + after, APART));
        let (group, later) = rest.split_at(rest.partition_point(|(at, _)| *at <= again[1].0));
        // A reason that opens a group gives its value at once. One who called again keeps the minute to the last value here too;
        // what the group before still had to say is no earlier, and goes with it.
        let first = match newest {
            Some(before) if apart == RECALL_APART => opened.max(before + RECALL_APART),
            _ => opened,
        };
        if first > now {
            break;
        }
        let mut last = first;
        // The value given at `last` stands for everything up to it. The next is the first that anything after it asks for: one
        // who called again goes before a reason that still waits its three minutes.
        while let Some(given) = group
            .iter()
            .chain(&again)
            .filter(|(at, _)| *at > last)
            .map(|(at, apart)| (*at).max(last + *apart))
            .min()
        {
            if given > now || later.first().is_some_and(|(next, _)| given >= *next) {
                break;
            }
            last = given;
        }
        newest = Some(last);
        rest = later;
    }
    newest
}

/// What a person decided of an agent's own proposal, and the channel whose messages say how it went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DecidedProposal {
    pub approval_id: Uuid,
    pub channel_id: Uuid,
    pub decided_at: DateTime<Utc>,
}

/// Proposals of this agent that a person approved or turned down after `told` and within [`DECISION_IS_NEWS_FOR`], in channels
/// its connection may read: the earliest first. **The one definition** of this reason, for the value and for whatever tells the
/// agent of it.
///
/// A card the server raised when a person called the agent (「이 채널에서 쓰기」, a DM's consent) names the agent and is not its
/// proposal, as in [`crate::count_pending_workspace_actions_in_tx`].
pub async fn decided_proposals_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    connection_id: Uuid,
    told: Option<DateTime<Utc>>,
) -> Result<Vec<DecidedProposal>, DbError> {
    let rows = sqlx::query(
        "SELECT a.id, a.channel_id, a.decided_at FROM approval a \
          WHERE a.workspace_id = $1 AND a.requested_by = $2 \
            AND a.action_type = 'workspace_action' AND a.status IN ('approved', 'rejected') \
            AND a.decided_at > GREATEST($4::timestamptz, statement_timestamp() - make_interval(secs => $5)) \
            AND a.payload->>'origin' IS DISTINCT FROM 'server_in_place' \
            AND a.payload->>'origin' IS DISTINCT FROM 'dm_agent_admission' \
            AND a.channel_id = ANY (hosted_connection_channel_ids($1, $3)) \
          ORDER BY a.decided_at, a.id LIMIT 200",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(connection_id)
    .bind(told)
    .bind(DECISION_IS_NEWS_FOR.num_seconds() as f64)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(DecidedProposal {
                approval_id: row.try_get("id")?,
                channel_id: row.try_get("channel_id")?,
                decided_at: row.try_get("decided_at")?,
            })
        })
        .collect()
}

/// Which answer an agent has just had, as far as what it does next goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answered {
    /// It asked for work and got a job.
    GotJob,
    /// It asked for work and there was none for it to take.
    FoundNone,
    /// Its job is over: it finished it, or came back to one that ended or waits for a person.
    JobOver,
}

/// The one thing an agent does now (WK6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NextStep {
    FinishJob,
    TakeJob,
    /// A person decided what it proposed: how it went is in that channel.
    ReadChannel(DecidedProposal),
}

/// What an agent does after `answered`, or `None` when nothing is left. `job_waits`: it could take a job now.
///
/// One that has just been told there is no job is never sent to ask again. A job that another call of the same agent is taking
/// this moment still reads as waiting, and an agent that follows this would ask for ever.
pub fn next_step(
    answered: Answered,
    job_waits: bool,
    decided: Option<DecidedProposal>,
) -> Option<NextStep> {
    match answered {
        Answered::GotJob => Some(NextStep::FinishJob),
        Answered::JobOver if job_waits => Some(NextStep::TakeJob),
        Answered::FoundNone | Answered::JobOver => decided.map(NextStep::ReadChannel),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// WK6 ②: 일을 받았으면 끝내기, 일이 더 있으면 받기, 사람이 제안을 정했으면 그 채널 읽기, 없으면 없음.
    #[test]
    fn what_the_agent_does_next_is_in_the_order_of_the_decision() {
        let decided = DecidedProposal {
            approval_id: Uuid::from_u128(1),
            channel_id: Uuid::from_u128(2),
            decided_at: at("1:00"),
        };
        let read = Some(NextStep::ReadChannel(decided));
        for (answered, job_waits, news, next) in [
            // A job in hand comes before everything else that waits.
            (Answered::GotJob, true, true, Some(NextStep::FinishJob)),
            (Answered::GotJob, false, false, Some(NextStep::FinishJob)),
            (Answered::JobOver, true, true, Some(NextStep::TakeJob)),
            (Answered::JobOver, true, false, Some(NextStep::TakeJob)),
            (Answered::JobOver, false, true, read),
            (Answered::JobOver, false, false, None),
            // Told there is none, it is not sent to ask for one, whatever reads as waiting.
            (Answered::FoundNone, true, true, read),
            (Answered::FoundNone, true, false, None),
            (Answered::FoundNone, false, true, read),
            (Answered::FoundNone, false, false, None),
        ] {
            assert_eq!(
                next_step(answered, job_waits, news.then_some(decided)),
                next,
                "{answered:?} {job_waits} {news}"
            );
        }
    }

    /// `h:mm:ss` after the test's midnight.
    fn at(clock: &str) -> DateTime<Utc> {
        let mut parts = clock.split(':').map(|part| part.parse::<i64>().unwrap());
        let (h, m) = (parts.next().unwrap(), parts.next().unwrap());
        let s = parts.next().unwrap_or(0);
        DateTime::<Utc>::from_timestamp(1_798_300_800 + h * 3_600 + m * 60 + s, 0).unwrap()
    }

    /// `m:ss` after midnight, as the decision writes its example.
    fn min(clock: &str) -> DateTime<Utc> {
        at(&format!("0:{clock}"))
    }

    fn waiting(now: DateTime<Utc>) -> WakeReasons {
        WakeReasons {
            now,
            may_work: true,
            quiet_until: None,
            address_made_at: at("0:00"),
            confirmed: true,
            calls: Vec::new(),
            recalled_at: Vec::new(),
            decided_at: Vec::new(),
        }
    }

    fn call(since: DateTime<Utc>) -> WaitingCall {
        WaitingCall { since, taken: 0 }
    }

    /// The example of WK2, line by line: 0:00 A가 옴 → 값 1 · 2:50 C가 옴 → 값 1 그대로 · 3:00 둘 다 그대로 → 값 2 ·
    /// 3:20 A를 가져감 → null · 4:20 C가 그대로 → 값 3.
    #[test]
    fn the_decisions_example_to_the_second() {
        let (a, c) = (call(min("0:00")), call(min("2:50")));
        let value = |now: &str, calls: &[WaitingCall], quiet: Option<&str>| {
            wake_moment(&WakeReasons {
                calls: calls.to_vec(),
                quiet_until: quiet.map(min),
                ..waiting(min(now))
            })
        };
        let one = value("0:00", &[a], None);
        assert!(one.is_some());
        assert_eq!(value("2:49", &[a], None), one);
        assert_eq!(value("2:50", &[a, c], None), one);
        assert_eq!(value("2:59", &[a, c], None), one);
        let two = value("3:00", &[a, c], None);
        assert!(two.is_some() && two != one);
        // It stands for C too, so C gives none of its own at 5:50.
        assert_eq!(value("5:50", &[a, c], None), two);
        assert_eq!(value("14:59", &[a, c], None), two);
        // A was taken at 3:20: a minute of null, then C, which still waits, under a value never given before.
        assert_eq!(value("3:20", &[c], Some("4:20")), None);
        assert_eq!(value("4:19", &[c], Some("4:20")), None);
        let three = value("4:20", &[c], Some("4:20"));
        assert!(three.is_some() && three != one && three != two);
    }

    /// 쉬는 동안 셋이 밀렸으면 깨어나서 보는 값은 하나예요.
    #[test]
    fn however_many_waited_there_is_one_value() {
        let calls = [call(at("1:00")), call(at("1:04")), call(at("2:30"))];
        let reasons = WakeReasons {
            calls: calls.to_vec(),
            ..waiting(at("9:00"))
        };
        assert_eq!(wake_moment(&reasons), Some(at("2:45")));
    }

    /// A group by the minute: it gives a value when it opens, after 3 and after 15 minutes, and none after that.
    #[test]
    fn one_reason_gives_three_values_and_no_fourth() {
        let given = values(&[min("0:00")], &[], 0, 24 * 60);
        assert_eq!(given, [min("0:00"), min("3:00"), min("15:00")]);
    }

    /// Every value the reasons give, looked for once a second from `from` to `to` minutes, each reason known from when it
    /// arises.
    fn values(
        arose: &[DateTime<Utc>],
        recalled: &[DateTime<Utc>],
        from: i64,
        to: i64,
    ) -> Vec<DateTime<Utc>> {
        let mut seen: Vec<DateTime<Utc>> = Vec::new();
        for second in from * 60..=to * 60 {
            let now = at("0:00") + Duration::seconds(second);
            if let Some(value) = newest_value_moment(arose, recalled, now) {
                if seen.last() != Some(&value) {
                    assert_eq!(value, now, "a value is given at the moment it stands for");
                    seen.push(value);
                }
            }
        }
        seen
    }

    /// What arises in between waits for its three minutes and joins what is given then; what arises after fifteen opens the
    /// next group at once.
    #[test]
    fn values_of_one_group_are_three_minutes_apart() {
        for (arose, given) in [
            // Before the third minute: at the third.
            (vec!["0:00", "0:01"], vec!["0:00", "3:00", "15:00"]),
            // Just after it: three minutes after the last.
            (vec!["0:00", "3:01"], vec!["0:00", "3:00", "6:00", "15:00"]),
            // Two of them, one value.
            (
                vec!["0:00", "4:00", "5:30"],
                vec!["0:00", "3:00", "6:00", "15:00"],
            ),
            // Long after the last value: at once.
            (vec!["0:00", "8:00"], vec!["0:00", "3:00", "8:00", "15:00"]),
            // Shortly before the fifteenth: that one waits, and covers it.
            (
                vec!["0:00", "13:30"],
                vec!["0:00", "3:00", "13:30", "16:30"],
            ),
            // On the fifteenth minute it is the group's, a second later it opens its own.
            (vec!["0:00", "15:00"], vec!["0:00", "3:00", "15:00"]),
            (
                vec!["0:00", "15:01"],
                vec!["0:00", "3:00", "15:00", "15:01", "18:01", "30:01"],
            ),
            // The next group's first value says what the last one still had to say.
            (
                vec!["0:00", "13:30", "16:00"],
                vec!["0:00", "3:00", "13:30", "16:00", "19:00", "31:00"],
            ),
        ] {
            let arose: Vec<_> = arose.into_iter().map(min).collect();
            let given: Vec<_> = given.into_iter().map(min).collect();
            assert_eq!(values(&arose, &[], 0, 60), given, "{arose:?}");
        }
    }

    /// 증보 26: a person who calls again gives a value at once, or a minute after the last one, whatever else waits its three
    /// minutes. What follows is as far apart as before.
    #[test]
    fn one_who_calls_again_waits_a_minute_and_no_longer() {
        for (arose, recalled, given) in [
            // Long after the last value: at once.
            (
                vec!["0:00"],
                vec!["5:00"],
                vec!["0:00", "3:00", "5:00", "15:00"],
            ),
            // Just after it: a minute after it.
            (
                vec!["0:00"],
                vec!["3:10"],
                vec!["0:00", "3:00", "4:00", "15:00"],
            ),
            // Another reason is waiting its three minutes: this one does not wait behind it, and its value stands for both.
            (
                vec!["0:00", "3:01"],
                vec!["3:30"],
                vec!["0:00", "3:00", "4:00", "15:00"],
            ),
            // Again and again, a minute apart.
            (
                vec!["0:00"],
                vec!["5:00", "6:00", "7:00"],
                vec!["0:00", "3:00", "5:00", "6:00", "7:00", "15:00"],
            ),
            // After the fifteenth minute it opens a group.
            (
                vec!["0:00"],
                vec!["40:00"],
                vec!["0:00", "3:00", "15:00", "40:00", "43:00", "55:00"],
            ),
            // Just after it: the group it opens begins a minute after the last value, too.
            (
                vec!["0:00"],
                vec!["15:01"],
                vec!["0:00", "3:00", "15:00", "16:00", "19:00", "30:01"],
            ),
            // The last value was another reason's, and the fifteenth minute's still waited: one value for all of them.
            (
                vec!["0:00", "14:50"],
                vec!["15:01"],
                vec!["0:00", "3:00", "14:50", "15:50", "18:50", "30:01"],
            ),
            // A reason that arises within that minute goes with it.
            (
                vec!["0:00", "15:20"],
                vec!["15:01"],
                vec!["0:00", "3:00", "15:00", "16:00", "19:00", "30:01"],
            ),
        ] {
            let moments = |clocks: Vec<&str>| clocks.into_iter().map(min).collect::<Vec<_>>();
            let (arose, recalled) = (moments(arose), moments(recalled));
            let label = format!("{arose:?} {recalled:?}");
            assert_eq!(values(&arose, &recalled, 0, 60), moments(given), "{label}");
        }
    }

    /// 증보 26, RC5: whoever calls again and whenever, no value is less than a minute after the one before, unless a reason of
    /// another kind opened a group with it.
    #[test]
    fn calling_again_never_gives_two_values_within_a_minute() {
        let mut state = 0x2545_f491_4f6c_dd1d_u64;
        let mut roll = move |sides: u64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state % sides
        };
        let mut pressed_into_the_minute = 0;
        for _ in 0..200 {
            let mut some = |most: u64| -> Vec<DateTime<Utc>> {
                let many = 1 + roll(most);
                (0..many)
                    .map(|_| at("0:00") + Duration::seconds(roll(3_000) as i64))
                    .collect()
            };
            let (arose, recalled) = (some(3), some(5));
            let given = values(&arose, &recalled, 0, 70);
            for pair in given.windows(2) {
                let near = pair[1] - pair[0] < RECALL_APART;
                assert!(
                    !near || arose.contains(&pair[1]),
                    "{pair:?} of {arose:?} {recalled:?}"
                );
            }
            for press in &recalled {
                let before = given.iter().rev().find(|value| *value < press);
                pressed_into_the_minute +=
                    usize::from(before.is_some_and(|before| *press - *before < RECALL_APART));
            }
        }
        assert!(pressed_into_the_minute > 50, "{pressed_into_the_minute}");
    }

    /// 증보 26: it lasts as long as a call that waited when the person called again. A call that was taken and let go since then
    /// arose anew, and one that wakes nobody by itself any more is still a call a person may ask for.
    #[test]
    fn calling_again_is_over_with_the_call() {
        let value = |calls: &[(&str, i64)], recalled: &str| {
            let calls = calls.iter().map(|(since, taken)| WaitingCall {
                since: at(since),
                taken: *taken,
            });
            wake_moment(&WakeReasons {
                calls: calls.collect(),
                recalled_at: vec![at(recalled)],
                ..waiting(at("2:00"))
            })
        };
        assert_eq!(value(&[("1:00", 0)], "1:58"), Some(at("1:58")));
        assert_eq!(value(&[], "1:58"), None, "it was taken");
        assert_eq!(value(&[("1:59", 1)], "1:58"), Some(at("1:59")), "let go");
        assert_eq!(value(&[("1:00", 3)], "1:58"), Some(at("1:58")));
        assert_eq!(value(&[("1:59", 3)], "1:58"), None);
        let at_work = WakeReasons {
            calls: vec![call(at("1:00"))],
            recalled_at: vec![at("1:58")],
            quiet_until: Some(at("2:00:30")),
            ..waiting(at("2:00"))
        };
        assert_eq!(wake_moment(&at_work), None, "it is awake");
    }

    /// The table of WK2, reason by reason: when each begins and what ends it.
    #[test]
    fn the_four_reasons_begin_and_end_as_the_table_says() {
        // 새 주소의 첫 확인: from when the address was made until it is confirmed.
        let first = |now: &str, confirmed: bool| {
            wake_moment(&WakeReasons {
                confirmed,
                ..waiting(at(now))
            })
        };
        assert_eq!(first("0:00", false), Some(at("0:00")));
        assert_eq!(first("0:02", false), Some(at("0:00")));
        assert_eq!(first("0:03", false), Some(at("0:03")));
        assert_eq!(first("0:15", false), Some(at("0:15")));
        assert_eq!(first("23:00", false), Some(at("0:15")));
        assert_eq!(first("0:02", true), None);

        // 부름, and 가져갔다가 놓임: twice for one call, and then no more.
        for (taken, now, value) in [
            (0, "1:00", Some("1:00")),
            (0, "1:03", Some("1:03")),
            (1, "1:00", Some("1:00")),
            (2, "1:15", Some("1:15")),
            (3, "1:00", None),
            (3, "1:15", None),
        ] {
            let reasons = WakeReasons {
                calls: vec![WaitingCall {
                    since: at("1:00"),
                    taken,
                }],
                ..waiting(at(now))
            };
            assert_eq!(wake_moment(&reasons), value.map(at), "{taken} {now}");
        }

        // 사람이 제안을 정함: for a day.
        let decided = |now: DateTime<Utc>| {
            wake_moment(&WakeReasons {
                decided_at: vec![at("2:00")],
                ..waiting(now)
            })
        };
        assert_eq!(decided(at("1:59:59")), None);
        assert_eq!(decided(at("2:00")), Some(at("2:00")));
        assert_eq!(decided(at("2:03")), Some(at("2:03")));
        assert_eq!(decided(at("25:59:59")), Some(at("2:15")));
        assert_eq!(decided(at("26:00")), None);

        // Nothing waits.
        assert_eq!(wake_moment(&waiting(at("5:00"))), None);
    }

    /// Paused, archived, not connected yet, not allowed to answer: null, whatever waits. So is an agent at work.
    #[test]
    fn nothing_wakes_an_agent_that_cannot_work_or_is_at_it() {
        let everything = WakeReasons {
            confirmed: false,
            calls: vec![call(at("1:00"))],
            decided_at: vec![at("1:01")],
            ..waiting(at("1:02"))
        };
        assert!(wake_moment(&everything).is_some());
        assert_eq!(
            wake_moment(&WakeReasons {
                may_work: false,
                ..everything.clone()
            }),
            None
        );
        for (until, value) in [
            ("1:02:01", None),
            ("1:02", Some(at("1:00"))),
            ("0:30", Some(at("1:00"))),
        ] {
            let quiet = WakeReasons {
                quiet_until: Some(at(until)),
                ..everything.clone()
            };
            assert_eq!(wake_moment(&quiet), value, "{until}");
        }
    }

    /// The promise: whoever comes and whoever goes, a call nobody has taken gets a value within three minutes of arising that
    /// was never given before it arose, and one who calls again gets one within a minute. Two hours of arrivals and departures at
    /// every pace, a few hundred times over.
    #[test]
    fn every_waiting_call_gets_a_new_value_within_three_minutes() {
        // A small generator of its own: the same runs every time.
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut roll = move |sides: u64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state % sides
        };
        for run in 0..300_u64 {
            let pace = 20 + 10 * (run % 60);
            let mut calls: Vec<(DateTime<Utc>, bool)> = Vec::new();
            let mut recalled: Vec<(DateTime<Utc>, bool)> = Vec::new();
            for second in 0..7_200 {
                let now = at("0:00") + Duration::seconds(second);
                if roll(pace) == 0 {
                    calls.push((now, false));
                }
                if !calls.is_empty() && roll(pace) == 0 {
                    calls.swap_remove(roll(calls.len() as u64) as usize);
                }
                // Some runs have nobody who calls again: they are the promise as it was.
                if run % 3 != 0 && !calls.is_empty() && roll(4 * pace) == 0 {
                    recalled.push((now, false));
                }
                let first = calls.iter().map(|(since, _)| *since).min();
                recalled.retain(|(at, _)| first.is_some_and(|first| first <= *at));
                let value = wake_moment(&WakeReasons {
                    calls: calls.iter().map(|(since, _)| call(*since)).collect(),
                    recalled_at: recalled.iter().map(|(at, _)| *at).collect(),
                    ..waiting(now)
                });
                assert_eq!(value.is_none(), calls.is_empty());
                for (at, covered) in &mut recalled {
                    *covered |= value.is_some_and(|value| value >= *at);
                    assert!(
                        *covered || now - *at < RECALL_APART,
                        "run {run} at {now}: called again at {at}"
                    );
                }
                for (since, covered) in &mut calls {
                    // Given at or after it arose, so never before it did.
                    *covered |= value.is_some_and(|value| value >= *since);
                    assert!(
                        *covered || now - *since < APART,
                        "run {run} at {now}: {since}"
                    );
                }
            }
        }
    }
}
