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
/// Signal PRs one address may open in the last 24 hours (server ceiling, ADR-0235 D2 · D9 · P5 · S8).
pub const SIGNAL_PRS_PER_ADDRESS_DAILY: i64 = 5;
/// Open signal PRs allowed per repository at one time (ADR-0235 D9 · P5 · S8).
pub const SIGNAL_OPEN_PRS_PER_REPO: i64 = 10;

/// Per-address run and PR limits, always bounded by the server ceilings (ADR-0235 D2 · D9, #7786).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AddressSignalLimits {
    pub max_runs_per_hour: i32,
    pub max_runs_per_day: i32,
    pub max_prs_per_day: i32,
}

impl Default for AddressSignalLimits {
    fn default() -> Self {
        Self {
            max_runs_per_hour: SIGNAL_RUNS_PER_ADDRESS_HOURLY as i32,
            max_runs_per_day: SIGNAL_RUNS_PER_ADDRESS_DAILY as i32,
            max_prs_per_day: SIGNAL_PRS_PER_ADDRESS_DAILY as i32,
        }
    }
}

impl AddressSignalLimits {
    /// Effective per-hour run limit, clamped to `1..=SIGNAL_RUNS_PER_ADDRESS_HOURLY`.
    pub fn effective_runs_per_hour(self) -> i64 {
        i64::from(self.max_runs_per_hour).clamp(1, SIGNAL_RUNS_PER_ADDRESS_HOURLY)
    }

    /// Effective per-day run limit, clamped to `1..=SIGNAL_RUNS_PER_ADDRESS_DAILY`.
    pub fn effective_runs_per_day(self) -> i64 {
        i64::from(self.max_runs_per_day).clamp(1, SIGNAL_RUNS_PER_ADDRESS_DAILY)
    }

    /// Effective per-day PR limit, clamped to `1..=SIGNAL_PRS_PER_ADDRESS_DAILY`.
    pub fn effective_prs_per_day(self) -> i64 {
        i64::from(self.max_prs_per_day).clamp(1, SIGNAL_PRS_PER_ADDRESS_DAILY)
    }
}

/// Validate a per-address hourly run limit (`1..=6`, ADR-0235 D2 · D9).
pub fn validated_max_runs_per_hour(raw: i32) -> Option<i32> {
    (1..=SIGNAL_RUNS_PER_ADDRESS_HOURLY as i32)
        .contains(&raw)
        .then_some(raw)
}

/// Validate a per-address daily run limit (`1..=30`, ADR-0235 D2 · D9).
pub fn validated_max_runs_per_day(raw: i32) -> Option<i32> {
    (1..=SIGNAL_RUNS_PER_ADDRESS_DAILY as i32)
        .contains(&raw)
        .then_some(raw)
}

/// Validate a per-address daily PR limit (`1..=5`, ADR-0235 D2 · D9).
pub fn validated_max_prs_per_day(raw: i32) -> Option<i32> {
    (1..=SIGNAL_PRS_PER_ADDRESS_DAILY as i32)
        .contains(&raw)
        .then_some(raw)
}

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

/// Would one more job cross a ceiling under server defaults? A count equal to the ceiling is full.
/// When several are crossed the first in the order address hour, address day,
/// agent day is reported.
pub fn signal_run_limit(counts: SignalRunCounts) -> SignalLimitDecision {
    signal_run_limit_with(counts, AddressSignalLimits::default())
}

/// Would one more job cross the address's lowered limits or the server-wide ceilings (#7786)?
/// Per-address limits are clamped to the server ceilings (`6`/hour, `30`/day), and the agent daily
/// ceiling (`60`/day across all addresses) is always enforced.
pub fn signal_run_limit_with(
    counts: SignalRunCounts,
    limits: AddressSignalLimits,
) -> SignalLimitDecision {
    if counts.address_last_hour >= limits.effective_runs_per_hour() {
        return SignalLimitDecision::HoldJob(SignalLimitHit::AddressHourly);
    }
    if counts.address_last_day >= limits.effective_runs_per_day() {
        return SignalLimitDecision::HoldJob(SignalLimitHit::AddressDaily);
    }
    if counts.agent_last_day >= SIGNAL_RUNS_PER_AGENT_DAILY {
        return SignalLimitDecision::HoldJob(SignalLimitHit::AgentDaily);
    }
    SignalLimitDecision::WithinLimits
}

/// Signal PRs already recorded for this address (last 24h) and repository (currently open).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SignalPrCounts {
    pub address_last_day: i64,
    pub repo_open: i64,
}

/// Which PR ceiling the next PR would cross (ADR-0235 D9 · S8).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalPrLimitHit {
    AddressDaily,
    RepoOpen,
}

/// The verdict of [`signal_pr_limit`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalPrLimitDecision {
    WithinLimits,
    RefusePr(SignalPrLimitHit),
}

impl SignalPrLimitDecision {
    pub fn refuses_pr(self) -> bool {
        matches!(self, Self::RefusePr(_))
    }
}

/// Would one more signal PR cross a ceiling? Counts equal to the ceiling are full
/// (6th PR in 24h for an address or 11th open PR in a repository is refused).
/// When both are crossed, address daily is reported first.
pub fn signal_pr_limit(counts: SignalPrCounts) -> SignalPrLimitDecision {
    if counts.address_last_day >= SIGNAL_PRS_PER_ADDRESS_DAILY {
        return SignalPrLimitDecision::RefusePr(SignalPrLimitHit::AddressDaily);
    }
    if counts.repo_open >= SIGNAL_OPEN_PRS_PER_REPO {
        return SignalPrLimitDecision::RefusePr(SignalPrLimitHit::RepoOpen);
    }
    SignalPrLimitDecision::WithinLimits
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

    #[test]
    fn pr_ceilings_are_five_per_address_day_and_ten_open_per_repo() {
        assert_eq!(
            signal_pr_limit(SignalPrCounts {
                address_last_day: 4,
                repo_open: 9,
            }),
            SignalPrLimitDecision::WithinLimits
        );
        assert!(!signal_pr_limit(SignalPrCounts {
            address_last_day: 4,
            repo_open: 9,
        })
        .refuses_pr());
        assert_eq!(
            signal_pr_limit(SignalPrCounts {
                address_last_day: 5,
                repo_open: 0,
            }),
            SignalPrLimitDecision::RefusePr(SignalPrLimitHit::AddressDaily)
        );
        assert!(signal_pr_limit(SignalPrCounts {
            address_last_day: 5,
            repo_open: 0,
        })
        .refuses_pr());
        assert_eq!(
            signal_pr_limit(SignalPrCounts {
                address_last_day: 0,
                repo_open: 10,
            }),
            SignalPrLimitDecision::RefusePr(SignalPrLimitHit::RepoOpen)
        );
        assert_eq!(
            signal_pr_limit(SignalPrCounts {
                address_last_day: 5,
                repo_open: 10,
            }),
            SignalPrLimitDecision::RefusePr(SignalPrLimitHit::AddressDaily)
        );
    }

    #[test]
    fn address_limits_can_lower_ceilings_but_never_raise_above_server_defaults() {
        assert_eq!(
            AddressSignalLimits::default(),
            AddressSignalLimits {
                max_runs_per_hour: 6,
                max_runs_per_day: 30,
                max_prs_per_day: 5,
            }
        );
        assert_eq!(validated_max_runs_per_hour(1), Some(1));
        assert_eq!(validated_max_runs_per_hour(6), Some(6));
        assert_eq!(validated_max_runs_per_hour(0), None);
        assert_eq!(validated_max_runs_per_hour(7), None);

        assert_eq!(validated_max_runs_per_day(1), Some(1));
        assert_eq!(validated_max_runs_per_day(30), Some(30));
        assert_eq!(validated_max_runs_per_day(0), None);
        assert_eq!(validated_max_runs_per_day(31), None);

        assert_eq!(validated_max_prs_per_day(1), Some(1));
        assert_eq!(validated_max_prs_per_day(5), Some(5));
        assert_eq!(validated_max_prs_per_day(0), None);
        assert_eq!(validated_max_prs_per_day(6), None);

        let lowered = AddressSignalLimits {
            max_runs_per_hour: 2,
            max_runs_per_day: 10,
            max_prs_per_day: 3,
        };
        assert_eq!(
            signal_run_limit_with(counts(1, 1, 1), lowered),
            SignalLimitDecision::WithinLimits
        );
        assert_eq!(
            signal_run_limit_with(counts(2, 2, 2), lowered),
            SignalLimitDecision::HoldJob(SignalLimitHit::AddressHourly)
        );
        assert_eq!(
            signal_run_limit_with(counts(0, 10, 10), lowered),
            SignalLimitDecision::HoldJob(SignalLimitHit::AddressDaily)
        );
        assert_eq!(
            signal_run_limit_with(counts(0, 0, 60), lowered),
            SignalLimitDecision::HoldJob(SignalLimitHit::AgentDaily)
        );

        let inflated = AddressSignalLimits {
            max_runs_per_hour: 7,
            max_runs_per_day: 31,
            max_prs_per_day: 6,
        };
        assert_eq!(inflated.effective_runs_per_hour(), 6);
        assert_eq!(inflated.effective_runs_per_day(), 30);
        assert_eq!(inflated.effective_prs_per_day(), 5);
        assert_eq!(
            signal_run_limit_with(counts(6, 0, 0), inflated),
            SignalLimitDecision::HoldJob(SignalLimitHit::AddressHourly)
        );
        assert_eq!(
            signal_run_limit_with(counts(0, 30, 0), inflated),
            SignalLimitDecision::HoldJob(SignalLimitHit::AddressDaily)
        );
    }
}
