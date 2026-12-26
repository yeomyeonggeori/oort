//! The door to the Hermes we host ourselves (ADR-0245 CQ6-7, #8097).
//!
//! It is one small machine, and a picture keeps it busy for minutes. A turn takes a place here before it asks it for
//! anything. When none is free the turn does not wait in its seat, where it would keep somebody else from working and
//! be cut off in the end: its job goes back in line for a few seconds, and that is not an attempt.
//!
//! A turn comes here when it goes to the operator's own link and that is our Hermes: its agent is pinned to it
//! (`PinKind::OperatorEnv`), or has no other model to go to. So does the step of a delegation that is about to ask it.
//! The door is one worker's. While a deployment is rolled over there are two workers and two doors; the limit per
//! workspace (`team_ai_hermes`) is the last wall.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};

use uuid::Uuid;

pub(crate) struct HermesDoor {
    places: usize,
    /// The turns inside, by the lease of their job.
    inside: Mutex<HashSet<Uuid>>,
}

/// A place inside, given back when it is dropped: also when its turn is cut off.
pub(crate) struct Place {
    door: Arc<HermesDoor>,
    turn: Uuid,
    /// The turn was inside already, and gives back the place it came in with.
    borrowed: bool,
}

impl HermesDoor {
    pub(crate) fn new(places: usize) -> HermesDoor {
        HermesDoor {
            places,
            inside: Mutex::default(),
        }
    }

    /// A place for this turn, if there is one. A turn asks for one thing after another, so it never needs two: the
    /// helper that is itself pinned to our Hermes and hands something on to it is inside already.
    pub(crate) fn enter(self: &Arc<Self>, turn: Uuid) -> Option<Place> {
        let mut inside = self.inside.lock().unwrap_or_else(PoisonError::into_inner);
        let borrowed = inside.contains(&turn);
        if !borrowed {
            if inside.len() >= self.places {
                return None;
            }
            inside.insert(turn);
        }
        Some(Place {
            door: Arc::clone(self),
            turn,
            borrowed,
        })
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        if !self.borrowed {
            let mut inside = self
                .door
                .inside
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            inside.remove(&self.turn);
        }
    }
}

/// How long a job stands back that found no place: two to four seconds, so that those who were sent away together do
/// not all come back together.
pub(crate) fn come_back_in(turn: Uuid) -> i64 {
    2 + i64::from(turn.as_bytes()[15] % 3)
}

/// What the job's row says meanwhile.
pub(crate) const BUSY: &str = "our Hermes is busy";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_place_is_free_again_when_its_turn_lets_go_of_it() {
        let door = Arc::new(HermesDoor::new(1));
        let [first, second] = [Uuid::from_u128(1), Uuid::from_u128(2)];
        let place = door.enter(first).expect("the door is open");
        assert!(door.enter(second).is_none());
        drop(place);
        assert!(door.enter(second).is_some());
    }

    #[test]
    fn a_turn_that_is_inside_needs_no_second_place() {
        let door = Arc::new(HermesDoor::new(1));
        let [first, second] = [Uuid::from_u128(1), Uuid::from_u128(2)];
        let turn = door.enter(first).expect("the door is open");
        let step = door.enter(first).expect("inside already");
        drop(step);
        assert!(door.enter(second).is_none(), "the turn is still there");
        drop(turn);
        assert!(door.enter(second).is_some());
    }

    #[test]
    fn nobody_is_sent_away_for_less_than_two_seconds_or_more_than_four() {
        for last in 0..=u8::MAX {
            assert!((2..=4).contains(&come_back_in(Uuid::from_u128(last.into()))));
        }
    }
}
