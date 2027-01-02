//! ADR-0162 증보 22 WK9 — what people are told of an outside agent that comes when it is called (#8092).
//!
//! The labels of [`crate::hosted_liveness`] go by how often an agent comes by itself: twenty minutes without a call is quiet,
//! an hour is no answer. An agent that is woken when somebody calls it is rightly silent for hours. Three words stand in their
//! place: it comes at once if it is up (`ready`), it does not look now (`quiet`), its connection is over (`ended`). oort does
//! not know whether the agent rests, lost its hook or has a question open on somebody's screen, and says none of that as a fact.
//!
//! **Whose words these are.** A connection that something wakes ([`Woken`]): its own script looked at its wake address at least
//! once, or oort sends it a signal. Every other connection keeps its labels. `error` says why a call was refused, and stands
//! before these.
//!
//! Pure. The facts are read by `momo_auth::agent_wake` and, for a job in hand, `momo_outbox`.

use chrono::{DateTime, Duration, Utc};

/// How long after its script last looked an agent is still said to notice a call at once.
pub const LOOKS_FOR: Duration = Duration::minutes(3);
/// How long after it answered the first check its script still has to be looking to have been set up (WK5). The look of a hand
/// that tried the address ends with the check, and the server cannot tell it from the script's.
pub const CONFIRMED_AFTER: Duration = Duration::minutes(1);

/// What wakes a connection. One thing does, and the one that pushes wins (WK7).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WokenBy {
    /// Its own script looks at its wake address: when it last looked at the one that lives.
    Look { last: Option<DateTime<Utc>> },
    /// oort sends it a signal: an event subscription or a doorbell.
    Signal {
        /// The last one was not received. One that was never sent was not missed.
        missed: bool,
        /// The subscription stopped by itself, after one failure too many.
        stopped: bool,
    },
}

/// A connection that something wakes, as it is now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Woken {
    pub by: WokenBy,
    /// The connection stands, and its credential is good or can still be renewed.
    pub attached: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeState {
    /// 「깨어 있으면 바로」
    Ready,
    /// 「조용함」
    Quiet,
    /// 「연결 끊김」
    Ended,
}

impl WakeState {
    pub const fn as_wire(self) -> &'static str {
        match self {
            WakeState::Ready => "ready",
            WakeState::Quiet => "quiet",
            WakeState::Ended => "ended",
        }
    }
}

impl Woken {
    pub fn state(&self, now: DateTime<Utc>) -> WakeState {
        if !self.attached {
            return WakeState::Ended;
        }
        let ready = match self.by {
            WokenBy::Look { last } => last.is_some_and(|last| now - last <= LOOKS_FOR),
            WokenBy::Signal { missed, stopped } => !missed && !stopped,
        };
        if ready {
            WakeState::Ready
        } else {
            WakeState::Quiet
        }
    }
}

/// Did the script go on looking after the agent answered the first check (WK5)?
pub fn look_is_confirmed(
    answered_check_at: Option<DateTime<Utc>>,
    last_look: Option<DateTime<Utc>>,
) -> bool {
    answered_check_at
        .zip(last_look)
        .is_some_and(|(check, look)| look > check + CONFIRMED_AFTER)
}

/// Why a call that nobody has taken may still wait. Each is a guess and is worded as one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitingReason {
    /// 「쉬고 있을 수 있어요」
    Resting,
    /// 「앞의 일을 하고 있을 수 있어요」
    EarlierWork,
    /// 「묻고 있을 수 있어요」
    Asking,
}

impl WaitingReason {
    pub const fn as_wire(self) -> &'static str {
        match self {
            WaitingReason::Resting => "resting",
            WaitingReason::EarlierWork => "earlier_work",
            WaitingReason::Asking => "asking",
        }
    }
}

/// `holds_another`: the agent holds another job of its own right now. An agent whose connection is over is said to be that, and
/// no reason is guessed beside it.
pub fn waiting_reason(state: WakeState, holds_another: bool) -> Option<WaitingReason> {
    match state {
        WakeState::Ended => None,
        WakeState::Quiet => Some(WaitingReason::Resting),
        WakeState::Ready if holds_another => Some(WaitingReason::EarlierWork),
        WakeState::Ready => Some(WaitingReason::Asking),
    }
}

/// How long a call waits before its agent is said to be asleep (ADR-0162 증보 30, #8092).
pub const ASLEEP_AFTER: Duration = Duration::seconds(90);

/// Nobody has taken a call, nothing wakes its agent, and it does not look.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Asleep {
    Now,
    /// Not before this moment: the call is too young, or the agent looked lately.
    From(DateTime<Utc>),
}

/// Of a call that waits since `since`. Whoever asks has made sure that oort sends the agent no signal, that it is there to be
/// called and holds no other job. `last_look`: when it last said anything at all, its script's look at a wake address included.
pub fn asleep(
    now: DateTime<Utc>,
    since: DateTime<Utc>,
    last_look: Option<DateTime<Utc>>,
) -> Asleep {
    let from = (since + ASLEEP_AFTER).max(last_look.map_or(since, |look| look + LOOKS_FOR));
    if from > now {
        Asleep::From(from)
    } else {
        Asleep::Now
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 증보 30: 부른 지 90초, 마지막으로 살핀 지 3분. 둘 가운데 늦은 쪽부터예요.
    #[test]
    fn an_agent_is_asleep_after_ninety_seconds_and_three_minutes_without_a_look() {
        let now = Utc::now();
        let at = |seconds: i64| now - Duration::seconds(seconds);
        for (since, look, said) in [
            (89, None, Asleep::From(at(-1))),
            (90, None, Asleep::Now),
            (90, Some(179), Asleep::From(at(-1))),
            (90, Some(180), Asleep::Now),
            (600, Some(10), Asleep::From(at(-170))),
            (10, Some(86_400), Asleep::From(at(-80))),
        ] {
            assert_eq!(
                asleep(now, at(since), look.map(at)),
                said,
                "{since} {look:?}"
            );
        }
    }

    fn ago(now: DateTime<Utc>, seconds: i64) -> Option<DateTime<Utc>> {
        Some(now - Duration::seconds(seconds))
    }

    /// WK9: 3분 안에 주소를 봤으면 바로, 그 뒤로는 조용함.
    #[test]
    fn an_address_is_ready_for_three_minutes_after_a_look() {
        let now = Utc::now();
        let looked = |last| Woken {
            by: WokenBy::Look { last },
            attached: true,
        };
        for (last, state) in [
            (ago(now, 0), WakeState::Ready),
            (ago(now, 180), WakeState::Ready),
            (ago(now, 181), WakeState::Quiet),
            (ago(now, 86_400), WakeState::Quiet),
            // The address was made again and nobody has looked at the new one.
            (None, WakeState::Quiet),
        ] {
            assert_eq!(looked(last).state(now), state, "{last:?}");
        }
    }

    /// WK9: 밀어 주는 길은 마지막 울림을 상대가 받았거나 아직 울린 적이 없으면 바로.
    #[test]
    fn a_signal_is_ready_unless_the_last_one_was_missed_or_they_stopped() {
        for (missed, stopped, state) in [
            (false, false, WakeState::Ready),
            (true, false, WakeState::Quiet),
            (false, true, WakeState::Quiet),
            (true, true, WakeState::Quiet),
        ] {
            let by = WokenBy::Signal { missed, stopped };
            let woken = Woken { by, attached: true };
            assert_eq!(woken.state(Utc::now()), state, "{missed} {stopped}");
        }
    }

    /// WK9: 연결이 끝났거나 자격이 죽었으면, 방금까지 봤어도 끊김.
    #[test]
    fn a_connection_that_is_over_is_ended_whatever_woke_it() {
        let now = Utc::now();
        for by in [
            WokenBy::Look { last: Some(now) },
            WokenBy::Signal {
                missed: false,
                stopped: false,
            },
        ] {
            let woken = Woken {
                by,
                attached: false,
            };
            assert_eq!(woken.state(now), WakeState::Ended);
        }
    }

    /// WK5: b보다 1분 넘게 지나서도 「본 때」가 이어질 때만 확인된 것이다.
    #[test]
    fn a_hook_is_confirmed_by_a_look_more_than_a_minute_after_the_check() {
        let check = Utc::now();
        let look = |seconds| Some(check + Duration::seconds(seconds));
        assert!(!look_is_confirmed(None, look(600)));
        assert!(!look_is_confirmed(Some(check), None));
        assert!(!look_is_confirmed(Some(check), look(-5)));
        assert!(!look_is_confirmed(Some(check), look(60)));
        assert!(look_is_confirmed(Some(check), look(61)));
    }

    /// WK9 「부름 하나의 말」: 조용함이면 쉬고 있을 수 있음, 다른 일을 쥐고 있으면 앞의 일, 그 밖이면 묻고 있을 수 있음.
    #[test]
    fn the_reason_a_call_waits_is_one_of_three() {
        for (state, holds_another, reason) in [
            (WakeState::Quiet, false, Some(WaitingReason::Resting)),
            (WakeState::Quiet, true, Some(WaitingReason::Resting)),
            (WakeState::Ready, true, Some(WaitingReason::EarlierWork)),
            (WakeState::Ready, false, Some(WaitingReason::Asking)),
            (WakeState::Ended, true, None),
            (WakeState::Ended, false, None),
        ] {
            assert_eq!(waiting_reason(state, holds_another), reason, "{state:?}");
        }
    }

    #[test]
    fn the_words_on_the_wire_are_closed() {
        let states = [WakeState::Ready, WakeState::Quiet, WakeState::Ended];
        assert_eq!(states.map(WakeState::as_wire), ["ready", "quiet", "ended"]);
        let reasons = [
            WaitingReason::Resting,
            WaitingReason::EarlierWork,
            WaitingReason::Asking,
        ];
        assert_eq!(
            reasons.map(WaitingReason::as_wire),
            ["resting", "earlier_work", "asking"]
        );
    }
}
