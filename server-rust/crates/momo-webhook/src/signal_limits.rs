//! Signal run ceilings (ADR-0235 D9 · P5 · S8).
//!
//! An inbound signal address may start at most [`SIGNAL_RUNS_PER_ADDRESS_HOURLY`]
//! runs an hour and [`SIGNAL_RUNS_PER_ADDRESS_DAILY`] a day, and one agent may
//! take at most [`SIGNAL_RUNS_PER_AGENT_DAILY`] signal runs a day summed over
//! every address it serves. This module only answers "would one more job cross
//! a ceiling, given what was already used". Counting, reserving and acting on
//! the answer belong to the caller.
//!
//! Over a ceiling the signal is never dropped: its message still posts, only the
//! job is held (signal state `paused`, one inbox item for the assigned human).
//! Under every ceiling is **not** a permission to run — automation pause,
//! assignee eligibility and the automation stage are separate checks.

/// Runs one signal address may start in the last hour.
pub const SIGNAL_RUNS_PER_ADDRESS_HOURLY: i64 = 6;
/// Runs one signal address may start in the last day.
pub const SIGNAL_RUNS_PER_ADDRESS_DAILY: i64 = 30;
/// Signal runs one agent may take in the last day, across all addresses.
pub const SIGNAL_RUNS_PER_AGENT_DAILY: i64 = 60;

/// Runs already used. The agent count is that agent's total over every
/// address, never another agent's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SignalRunCounts {
    pub address_last_hour: i64,
    pub address_last_day: i64,
    pub agent_last_day: i64,
}

/// Which ceiling the next job would cross.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalLimitHit {
    AddressHourly,
    AddressDaily,
    AgentDaily,
}

/// The verdict of [`signal_run_limit`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalLimitDecision {
    /// No ceiling stops the next job. Not a permission: the other gates
    /// still decide whether a job is made.
    WithinLimits,
    /// Post the signal message, hold the job.
    HoldJob(SignalLimitHit),
}

impl SignalLimitDecision {
    /// The signal message posts whatever the ceilings say.
    pub fn posts_message(self) -> bool {
        true
    }

    /// True when a ceiling holds the job back.
    pub fn holds_job(self) -> bool {
        matches!(self, Self::HoldJob(_))
    }
}

/// Would one more job cross a ceiling? A count equal to the ceiling is full.
/// When several are crossed the first in the order address hour, address day,
/// agent day is reported.
pub fn signal_run_limit(counts: SignalRunCounts) -> SignalLimitDecision {
    if counts.address_last_hour >= SIGNAL_RUNS_PER_ADDRESS_HOURLY {
        return SignalLimitDecision::HoldJob(SignalLimitHit::AddressHourly);
    }
    if counts.address_last_day >= SIGNAL_RUNS_PER_ADDRESS_DAILY {
        return SignalLimitDecision::HoldJob(SignalLimitHit::AddressDaily);
    }
    if counts.agent_last_day >= SIGNAL_RUNS_PER_AGENT_DAILY {
        return SignalLimitDecision::HoldJob(SignalLimitHit::AgentDaily);
    }
    SignalLimitDecision::WithinLimits
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counts(
        address_last_hour: i64,
        address_last_day: i64,
        agent_last_day: i64,
    ) -> SignalRunCounts {
        SignalRunCounts {
            address_last_hour,
            address_last_day,
            agent_last_day,
        }
    }

    #[test]
    fn address_hourly_ceiling_is_six() {
        assert_eq!(
            signal_run_limit(counts(5, 0, 0)),
            SignalLimitDecision::WithinLimits
        );
        assert_eq!(
            signal_run_limit(counts(6, 0, 0)),
            SignalLimitDecision::HoldJob(SignalLimitHit::AddressHourly)
        );
    }

    #[test]
    fn address_daily_ceiling_is_thirty() {
        assert_eq!(
            signal_run_limit(counts(0, 29, 0)),
            SignalLimitDecision::WithinLimits
        );
        assert_eq!(
            signal_run_limit(counts(0, 30, 0)),
            SignalLimitDecision::HoldJob(SignalLimitHit::AddressDaily)
        );
    }

    #[test]
    fn agent_daily_ceiling_is_sixty() {
        assert_eq!(
            signal_run_limit(counts(0, 0, 59)),
            SignalLimitDecision::WithinLimits
        );
        assert_eq!(
            signal_run_limit(counts(0, 0, 60)),
            SignalLimitDecision::HoldJob(SignalLimitHit::AgentDaily)
        );
    }

    #[test]
    fn agent_total_from_other_addresses_holds_a_fresh_address() {
        // The agent did 30 runs at address one and 30 at address two; address
        // three is untouched, yet the agent's day is full.
        let at_third_address = counts(0, 0, 30 + 30);
        assert_eq!(
            signal_run_limit(at_third_address),
            SignalLimitDecision::HoldJob(SignalLimitHit::AgentDaily)
        );
        // Another agent with nothing used today is not held at that address.
        assert_eq!(
            signal_run_limit(counts(0, 0, 0)),
            SignalLimitDecision::WithinLimits
        );
    }

    #[test]
    fn hold_keeps_the_message_and_only_holds_the_job() {
        let held = signal_run_limit(counts(6, 30, 60));
        assert_eq!(
            held,
            SignalLimitDecision::HoldJob(SignalLimitHit::AddressHourly)
        );
        assert!(held.posts_message());
        assert!(held.holds_job());

        let clear = signal_run_limit(counts(5, 29, 59));
        assert_eq!(clear, SignalLimitDecision::WithinLimits);
        assert!(clear.posts_message());
        assert!(!clear.holds_job());
    }

    #[test]
    fn reported_ceiling_follows_the_fixed_order() {
        assert_eq!(
            signal_run_limit(counts(0, 30, 60)),
            SignalLimitDecision::HoldJob(SignalLimitHit::AddressDaily)
        );
    }
}
