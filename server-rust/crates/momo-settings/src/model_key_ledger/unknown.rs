//! ADR-0147 D2, ADR-0228 D3. Unknown attempts gate the ledger's amount check.
//! History crosses monthly boundaries. Amounts in the check cover only the open period.

use super::{
    evaluate_pre_call_reserve, AttemptCostState, PreCallReserveCheckInput, ReserveOutcome,
};
use crate::model_key_policy::{
    ModelKeyStopReason, UNKNOWN_CONFIRMATION_HOLD_THRESHOLD, UNKNOWN_COOLDOWN_MS,
};
use std::collections::HashSet;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Scope {
    pub workspace_id: Uuid,
    pub requester_id: Uuid,
    /// Original team key or personal key, independent of issued credentials.
    pub key_ref_id: Uuid,
}

/// Ledger facts in transition order. Confirmation is an already authorized fact.
#[derive(Debug, Clone, Copy)]
pub enum Fact {
    Reserved {
        attempt_id: Uuid,
    },
    Unknown {
        attempt_id: Uuid,
        run_id: Uuid,
        at_ms: i64,
    },
    Resolved {
        attempt_id: Uuid,
    },
    Confirmed,
    /// A request stopped before it could create an attempt.
    Stopped {
        run_id: Uuid,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    StoppedRun,
    ConfirmationRequired,
    Cooldown,
}

impl Stop {
    /// Unified stop reason shared with `model_key_policy` and `model_key_ledger` (#6592).
    pub fn stop_reason(self) -> ModelKeyStopReason {
        match self {
            Self::StoppedRun | Self::ConfirmationRequired | Self::Cooldown => {
                ModelKeyStopReason::Unknown
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Decision {
    pub pending: usize,
    /// Only an amount decision can allow a subsequent candidate.
    pub reservation: Result<(ReserveOutcome, AttemptCostState, usize), Stop>,
}

impl Decision {
    pub fn allows_next_candidate(&self) -> bool {
        self.reservation
            .is_ok_and(|(outcome, _, _)| outcome.allows_next_candidate())
    }
}

/// Evaluate one candidate from trusted history, including stops on other keys for this run.
/// Re-reading an attempt cannot restart its timer or reopen a settled amount.
pub fn evaluate(
    scope: Scope,
    run_id: Uuid,
    now_ms: i64,
    history: &[(Scope, Fact)],
    amounts: &PreCallReserveCheckInput,
) -> Decision {
    let mut seen = HashSet::new();
    let mut pending = HashSet::new();
    let mut last = None;
    let mut held = false;
    let mut stopped = false;
    for &(owner, fact) in history {
        if owner.workspace_id != scope.workspace_id || owner.requester_id != scope.requester_id {
            continue;
        }
        if let Fact::Stopped { run_id: id } | Fact::Unknown { run_id: id, .. } = fact {
            stopped |= id == run_id;
        }
        if owner.key_ref_id != scope.key_ref_id {
            continue;
        }
        match fact {
            Fact::Unknown {
                attempt_id, at_ms, ..
            } if seen.insert(attempt_id) => {
                pending.insert(attempt_id);
                last = last.max(Some(at_ms));
                held |= pending.len() >= UNKNOWN_CONFIRMATION_HOLD_THRESHOLD as usize;
            }
            Fact::Resolved { attempt_id } => {
                pending.remove(&attempt_id);
            }
            Fact::Confirmed => held = pending.len() >= UNKNOWN_CONFIRMATION_HOLD_THRESHOLD as usize,
            _ => {}
        }
    }
    let reservation = if stopped {
        Err(Stop::StoppedRun)
    } else if held {
        Err(Stop::ConfirmationRequired)
    } else if last.is_some_and(|at| now_ms.saturating_sub(at) < UNKNOWN_COOLDOWN_MS) {
        Err(Stop::Cooldown)
    } else {
        Ok(evaluate_pre_call_reserve(amounts))
    };
    Decision {
        pending: pending.len(),
        reservation,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model_key_ledger::{KeyLimitScope, OptionalKeyLimit};
    use Fact::*;

    const TEAM: Scope = Scope {
        workspace_id: Uuid::from_u128(1),
        requester_id: Uuid::from_u128(2),
        key_ref_id: Uuid::from_u128(3),
    };
    const NEW: Uuid = Uuid::from_u128(100);
    const ALLOW: Result<(ReserveOutcome, AttemptCostState, usize), Stop> =
        Ok((ReserveOutcome::Reserved, AttemptCostState::Priced, 0));

    fn budget() -> PreCallReserveCheckInput {
        PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: OptionalKeyLimit::Capped(10),
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            estimated_max_cost_micro_usd: Some(2),
            task_budget: None,
            workspace_cap: None,
        }
    }

    fn unknown(n: u128) -> (Scope, Fact) {
        (
            TEAM,
            Unknown {
                attempt_id: Uuid::from_u128(n),
                run_id: Uuid::from_u128(10 + n),
                at_ms: n as i64 * 1000,
            },
        )
    }

    #[test]
    fn ordinary_reservations_only_reduce_available_amount() {
        let rows = [1, 2].map(|id| {
            (
                TEAM,
                Reserved {
                    attempt_id: Uuid::from_u128(id),
                },
            )
        });
        let mut money = budget();
        money.active_reserved_micro_usd = 2;
        let d = evaluate(TEAM, NEW, 0, &rows, &money);
        assert_eq!(d.pending, 0);
        assert_eq!(d.reservation, ALLOW);
    }

    #[test]
    fn cooldown_uses_latest_distinct_attempt_before_any_skip() {
        let mut rows = vec![];
        for n in 1..=3 {
            rows.push(unknown(n));
            rows.push(unknown(1));
            let last = n as i64 * 1000;
            let mut money = budget();
            money.unknown_reserved_micro_usd = n as i64;
            for delta in [-1, 0, 899_000, 899_999, 900_000, 901_000] {
                let d = evaluate(TEAM, NEW, last + delta, &rows, &money);
                assert_eq!(d.pending, n as usize);
                assert!(!d.allows_next_candidate());
                assert_eq!(
                    d.reservation,
                    if delta < 900_000 {
                        Err(Stop::Cooldown)
                    } else {
                        ALLOW
                    }
                );
            }
            money.confirmed_spent_micro_usd = 10;
            let check = |delta| evaluate(TEAM, NEW, last + delta, &rows, &money);
            assert!(!check(899_000).allows_next_candidate());
            assert!(check(900_000).allows_next_candidate());
        }
    }

    #[test]
    fn four_unresolved_require_separate_scoped_confirmation_and_a_new_run() {
        let mut rows: Vec<_> = (1..=4).map(unknown).collect();
        let other_key = Scope {
            key_ref_id: Uuid::from_u128(4),
            ..TEAM
        };
        let check = |scope, run, rows: &[_]| evaluate(scope, run, 86_405_000, rows, &budget());
        let held = check(TEAM, NEW, &rows);
        assert_eq!(held.reservation, Err(Stop::ConfirmationRequired));
        assert!(!held.allows_next_candidate());
        let others = [
            other_key,
            Scope {
                requester_id: Uuid::from_u128(5),
                ..TEAM
            },
            Scope {
                workspace_id: Uuid::from_u128(6),
                ..TEAM
            },
        ];
        for scope in others {
            assert_eq!(check(scope, NEW, &rows).reservation, ALLOW);
        }
        rows.push((TEAM, Stopped { run_id: NEW }));
        for n in 1..=4 {
            rows.push((
                TEAM,
                Resolved {
                    attempt_id: Uuid::from_u128(n),
                },
            ));
        }
        rows.push(unknown(1));
        rows.extend(others.map(|scope| (scope, Confirmed)));
        let fresh = Uuid::from_u128(101);
        let settled = check(TEAM, fresh, &rows);
        assert_eq!(settled.pending, 0);
        assert_eq!(settled.reservation, Err(Stop::ConfirmationRequired));
        rows.push((TEAM, Confirmed));
        let early = evaluate(TEAM, fresh, 903_999, &rows, &budget());
        assert_eq!(early.reservation, Err(Stop::Cooldown));
        assert_eq!(check(TEAM, fresh, &rows).reservation, ALLOW);
        for run in [NEW, Uuid::from_u128(11)] {
            for scope in [TEAM, other_key] {
                assert_eq!(check(scope, run, &rows).reservation, Err(Stop::StoppedRun));
            }
        }
    }

    #[test]
    fn four_total_with_only_three_pending_do_not_latch() {
        let mut rows: Vec<_> = (1..=3).map(unknown).collect();
        rows.push((
            TEAM,
            Resolved {
                attempt_id: Uuid::from_u128(1),
            },
        ));
        rows.push(unknown(4));
        let d = evaluate(TEAM, NEW, 904_000, &rows, &budget());
        assert_eq!(d.pending, 3);
        assert_eq!(d.reservation, ALLOW);
    }

    #[test]
    fn held_amount_still_stops_after_cooldown() {
        let mut money = budget();
        money.confirmed_spent_micro_usd = 6;
        money.unknown_reserved_micro_usd = 3;
        let d = evaluate(TEAM, NEW, 901_000, &[unknown(1)], &money);
        assert_eq!(
            d.reservation,
            Ok((
                ReserveOutcome::StopBlockedByUnknownReservation,
                AttemptCostState::Priced,
                0
            ))
        );
        assert!(!d.allows_next_candidate());
    }
}
