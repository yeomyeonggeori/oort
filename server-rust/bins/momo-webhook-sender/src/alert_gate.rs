//! Installation alert gate (ADR-0234 D4 anti-flap · H7 / #7050).
//!
//! The pure decision core of the sender's system-alert loop. It is handed one
//! observation per alert kind together with the current instant and answers
//! whether an alert or a recovery should go out. It owns no clock, no I/O and
//! no transport: the loop that calls it reads the clock, gathers observations
//! and sends. That split is what lets the 2-minute rule be tested by passing
//! instants instead of waiting.
//!
//! * An abnormal state fires only once it has lasted the sustain window
//!   ([`SUSTAIN`], 120 s). Clearing before that emits nothing — neither an
//!   alert nor a recovery.
//! * A fired alert is not repeated while the state stays abnormal.
//! * The first normal observation after a fired alert emits one recovery and
//!   forgets the kind, so a second episode must last the full window again.
//! * A failed observation ([`Observation::Unknown`]) changes nothing: it never
//!   closes an open alert, never emits a recovery, never starts or resets a
//!   window.
//! * Kinds are tracked independently, so overlapping episodes count apart.
//!
//! State lives in memory only; which event name a kind maps to, and whether a
//! kind has a recovery event at all, is the caller's concern.

use std::collections::HashMap;
use std::hash::Hash;
use std::time::Duration;

use tokio::time::Instant;

/// How long an abnormal state must last before its alert fires (ADR-0234 D4).
pub const SUSTAIN: Duration = Duration::from_secs(120);

/// One kind's state as seen by a single observation pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Observation {
    /// Observed and healthy.
    Normal,
    /// Observed and past its threshold.
    Abnormal,
    /// The observation itself failed (timeout, 401, query error). Says nothing
    /// about health either way.
    Unknown,
}

/// What the caller should send for one kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AlertDecision<K> {
    /// The abnormal state has lasted the sustain window: send the alert once.
    Fire(K),
    /// A fired alert's state is normal again: send the recovery once.
    Recovered(K),
}

#[derive(Debug, Clone, Copy)]
enum Episode {
    Pending { since: Instant },
    Fired,
}

/// Per-kind anti-flap state.
#[derive(Debug)]
pub struct AlertGate<K> {
    sustain: Duration,
    episodes: HashMap<K, Episode>,
}

impl<K: Copy + Eq + Hash> AlertGate<K> {
    pub fn new(sustain: Duration) -> Self {
        Self {
            sustain,
            episodes: HashMap::new(),
        }
    }

    /// Feed one observation of `kind` taken at `now`.
    pub fn observe(
        &mut self,
        kind: K,
        observation: Observation,
        now: Instant,
    ) -> Option<AlertDecision<K>> {
        match observation {
            Observation::Unknown => None,
            Observation::Normal => match self.episodes.remove(&kind) {
                Some(Episode::Fired) => Some(AlertDecision::Recovered(kind)),
                Some(Episode::Pending { .. }) | None => None,
            },
            Observation::Abnormal => match self.episodes.get(&kind).copied() {
                Some(Episode::Fired) => None,
                Some(Episode::Pending { since }) => self.fire_if_due(kind, since, now),
                None => self.fire_if_due(kind, now, now),
            },
        }
    }

    /// Feed one observation pass; decisions come back in input order.
    pub fn observe_all(
        &mut self,
        observations: impl IntoIterator<Item = (K, Observation)>,
        now: Instant,
    ) -> Vec<AlertDecision<K>> {
        observations
            .into_iter()
            .filter_map(|(kind, observation)| self.observe(kind, observation, now))
            .collect()
    }

    fn fire_if_due(&mut self, kind: K, since: Instant, now: Instant) -> Option<AlertDecision<K>> {
        if now.saturating_duration_since(since) >= self.sustain {
            self.episodes.insert(kind, Episode::Fired);
            Some(AlertDecision::Fire(kind))
        } else {
            self.episodes.insert(kind, Episode::Pending { since });
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use AlertDecision::{Fire, Recovered};
    use Observation::{Abnormal, Normal, Unknown};

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    enum Kind {
        Relay,
        Push,
    }

    /// Feeds `(second, observation)` steps for one kind and returns every
    /// decision with the second it came out at.
    fn run(
        gate: &mut AlertGate<Kind>,
        t0: Instant,
        kind: Kind,
        steps: &[(u64, Observation)],
    ) -> Vec<(u64, AlertDecision<Kind>)> {
        steps
            .iter()
            .filter_map(|&(s, o)| {
                let at = t0 + Duration::from_secs(s);
                gate.observe(kind, o, at).map(|d| (s, d))
            })
            .collect()
    }

    #[test]
    fn cleared_at_119s_sends_neither_alert_nor_recovery() {
        let mut gate = AlertGate::new(SUSTAIN);
        let t0 = Instant::now();
        let steps = [
            (0, Abnormal),
            (60, Abnormal),
            (119, Abnormal),
            (119, Normal),
            (130, Normal),
        ];
        assert_eq!(run(&mut gate, t0, Kind::Relay, &steps), vec![]);
        // A flap right after clearing starts a fresh window.
        let again = [(130, Abnormal), (249, Abnormal), (250, Abnormal)];
        assert_eq!(
            run(&mut gate, t0, Kind::Relay, &again),
            vec![(250, Fire(Kind::Relay))]
        );
    }

    #[test]
    fn sustained_from_120s_fires_exactly_once() {
        let mut gate = AlertGate::new(SUSTAIN);
        let t0 = Instant::now();
        let steps = [
            (0, Abnormal),
            (120, Abnormal),
            (121, Abnormal),
            (300, Abnormal),
            (3_600, Abnormal),
        ];
        assert_eq!(
            run(&mut gate, t0, Kind::Relay, &steps),
            vec![(120, Fire(Kind::Relay))]
        );
    }

    #[test]
    fn recovery_once_then_second_episode_needs_full_window() {
        let mut gate = AlertGate::new(SUSTAIN);
        let t0 = Instant::now();
        let steps = [
            (0, Abnormal),
            (120, Abnormal),
            (200, Normal),
            (201, Normal),
            (1_000, Abnormal),
            (1_119, Abnormal),
            (1_120, Abnormal),
            (1_200, Normal),
        ];
        assert_eq!(
            run(&mut gate, t0, Kind::Relay, &steps),
            vec![
                (120, Fire(Kind::Relay)),
                (200, Recovered(Kind::Relay)),
                (1_120, Fire(Kind::Relay)),
                (1_200, Recovered(Kind::Relay)),
            ]
        );
    }

    #[test]
    fn overlapping_kinds_are_counted_apart() {
        let mut gate = AlertGate::new(SUSTAIN);
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        let both = |o1, o2| [(Kind::Relay, o1), (Kind::Push, o2)];
        assert_eq!(gate.observe_all(both(Abnormal, Normal), at(0)), vec![]);
        assert_eq!(gate.observe_all(both(Abnormal, Abnormal), at(60)), vec![]);
        assert_eq!(
            gate.observe_all(both(Abnormal, Abnormal), at(120)),
            vec![Fire(Kind::Relay)]
        );
        assert_eq!(gate.observe_all(both(Abnormal, Abnormal), at(179)), vec![]);
        assert_eq!(
            gate.observe_all(both(Abnormal, Abnormal), at(180)),
            vec![Fire(Kind::Push)]
        );
        assert_eq!(
            gate.observe_all(both(Normal, Abnormal), at(200)),
            vec![Recovered(Kind::Relay)]
        );
        assert_eq!(
            gate.observe_all(both(Normal, Normal), at(210)),
            vec![Recovered(Kind::Push)]
        );
    }

    #[test]
    fn failed_observation_never_recovers_or_refires() {
        let mut gate = AlertGate::new(SUSTAIN);
        let t0 = Instant::now();
        let steps = [
            (0, Abnormal),
            (120, Abnormal),
            (130, Unknown),
            (500, Unknown),
            (510, Abnormal),
            (520, Normal),
            (530, Unknown),
        ];
        assert_eq!(
            run(&mut gate, t0, Kind::Push, &steps),
            vec![(120, Fire(Kind::Push)), (520, Recovered(Kind::Push))]
        );
        // Failures alone, with nothing open, emit nothing either.
        let idle = [(600, Unknown), (700, Unknown), (800, Normal)];
        assert_eq!(run(&mut gate, t0, Kind::Relay, &idle), vec![]);
    }

    /// #7050 review M1: failures while waiting neither fire nor reset the window (they count as abnormal).
    #[test]
    fn failures_while_waiting_hold_the_window_open() {
        let mut gate = AlertGate::new(SUSTAIN);
        let t0 = Instant::now();
        let steps = [
            (0, Abnormal),
            (60, Unknown),
            (120, Unknown),
            (200, Unknown),
            (210, Abnormal),
            (300, Abnormal),
        ];
        assert_eq!(
            run(&mut gate, t0, Kind::Relay, &steps),
            vec![(210, Fire(Kind::Relay))]
        );
    }
}
