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

use uuid::Uuid;

use crate::ingress::IngressStatus;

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

/// Consecutive signal run failures on one address that pause automation (ADR-0235 D9 · P5 · S8).
pub const SIGNAL_CONSECUTIVE_RUN_FAILURES_TO_PAUSE: u32 = 3;
/// Consecutive PR gate refusals on one address that pause automation (ADR-0235 D9 · P5 · S8).
pub const SIGNAL_CONSECUTIVE_PR_REFUSALS_TO_PAUSE: u32 = 5;

/// Per-address consecutive failure state prior to a new outcome (ADR-0235 D2 · D4 · D5 · D9).
/// Separate from [`AddressSignalLimits::effective_runs_per_hour`] rate ceilings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignalAddressFailureState {
    pub workspace_id: Uuid,
    pub address_id: Uuid,
    pub ingress_status: IngressStatus,
    pub automation_paused: bool,
    pub consecutive_run_failures: u32,
    pub consecutive_pr_gate_refusals: u32,
    pub last_run_result_id: Option<Uuid>,
    pub last_pr_gate_result_id: Option<Uuid>,
}

/// Outcome kind for one signal address; run and PR-gate counts are strictly separate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalOutcomeKind {
    RunFailed,
    RunSucceeded,
    PrGateRefused,
    PrGateSucceeded,
}

/// One new run or PR-gate outcome scoped to `(workspace_id, address_id)` with its `result_id`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignalAddressOutcome {
    pub workspace_id: Uuid,
    pub address_id: Uuid,
    pub result_id: Uuid,
    pub kind: SignalOutcomeKind,
}

/// Why automatic execution must transition to `automation_paused = true` (ADR-0235 D9 · S8).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalAutoPauseReason {
    ConsecutiveRunFailures,
    ConsecutivePrGateRefusals,
}

/// Verdict action of [`evaluate_signal_failure_pause`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalFailureAction {
    KeepRunning,
    PauseAutomation(SignalAutoPauseReason),
    AlreadyPaused,
    DuplicateIgnored,
    Ignored,
}

/// Pure verdict of [`evaluate_signal_failure_pause`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignalFailureDecision {
    pub next_state: SignalAddressFailureState,
    pub action: SignalFailureAction,
}

impl SignalFailureDecision {
    pub fn should_pause_automation(self) -> bool {
        self.pause_reason().is_some()
    }
    pub fn pause_reason(self) -> Option<SignalAutoPauseReason> {
        match self.action {
            SignalFailureAction::PauseAutomation(reason) => Some(reason),
            _ => None,
        }
    }
}

/// Pure per-address consecutive failure evaluator (ADR-0235 D2 · D4 · D5 · D9 · S8).
/// 3 run failures or 5 PR refusals pause automation while preserving `ingress_status`.
pub fn evaluate_signal_failure_pause(
    prior: &SignalAddressFailureState,
    outcome: &SignalAddressOutcome,
) -> SignalFailureDecision {
    use SignalAutoPauseReason as R;
    use SignalFailureAction as A;
    use SignalOutcomeKind as K;

    let same = |action| SignalFailureDecision {
        next_state: *prior,
        action,
    };
    if prior.workspace_id.is_nil()
        || prior.address_id.is_nil()
        || outcome.workspace_id.is_nil()
        || outcome.address_id.is_nil()
        || outcome.result_id.is_nil()
        || outcome.workspace_id != prior.workspace_id
        || outcome.address_id != prior.address_id
        || prior.ingress_status == IngressStatus::Revoked
    {
        return same(A::Ignored);
    }
    let dup = match outcome.kind {
        K::RunFailed | K::RunSucceeded => prior.last_run_result_id == Some(outcome.result_id),
        K::PrGateRefused | K::PrGateSucceeded => {
            prior.last_pr_gate_result_id == Some(outcome.result_id)
        }
    };
    if dup {
        return same(A::DuplicateIgnored);
    }
    if prior.automation_paused {
        return same(A::AlreadyPaused);
    }

    let mut next = *prior;
    let triggered = match outcome.kind {
        K::RunFailed => {
            next.last_run_result_id = Some(outcome.result_id);
            next.consecutive_run_failures = next.consecutive_run_failures.saturating_add(1);
            (next.consecutive_run_failures >= SIGNAL_CONSECUTIVE_RUN_FAILURES_TO_PAUSE)
                .then_some(R::ConsecutiveRunFailures)
        }
        K::RunSucceeded => {
            next.last_run_result_id = Some(outcome.result_id);
            next.consecutive_run_failures = 0;
            None
        }
        K::PrGateRefused => {
            next.last_pr_gate_result_id = Some(outcome.result_id);
            next.consecutive_pr_gate_refusals = next.consecutive_pr_gate_refusals.saturating_add(1);
            (next.consecutive_pr_gate_refusals >= SIGNAL_CONSECUTIVE_PR_REFUSALS_TO_PAUSE)
                .then_some(R::ConsecutivePrGateRefusals)
        }
        K::PrGateSucceeded => {
            next.last_pr_gate_result_id = Some(outcome.result_id);
            next.consecutive_pr_gate_refusals = 0;
            None
        }
    };
    let action = match triggered {
        Some(reason) => {
            next.automation_paused = true;
            A::PauseAutomation(reason)
        }
        None => A::KeepRunning,
    };
    SignalFailureDecision {
        next_state: next,
        action,
    }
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

    #[test]
    fn consecutive_run_and_pr_failures_track_separately_and_respect_boundaries() {
        use crate::ingress::{ingress_gate, AddressGateState, AutomationStage as Stg, IngressGate};
        use crate::signal_dispatch::{post_only_reason, PostOnlyReason};
        use crate::signal_run_counts::{signal_job_step as step, SignalJobStep as Step};
        use IngressStatus::{Active as Act, Paused as Psd, Revoked as Rev};
        use SignalAutoPauseReason::{
            ConsecutivePrGateRefusals as PrR, ConsecutiveRunFailures as RunR,
        };
        use SignalFailureAction::{
            AlreadyPaused as Ap, DuplicateIgnored as Dup, Ignored as Ign, KeepRunning as Keep,
            PauseAutomation as Pause,
        };
        use SignalLimitDecision::WithinLimits as OkLim;
        use SignalOutcomeKind::{
            PrGateRefused as PrF, PrGateSucceeded as PrS, RunFailed as RunF, RunSucceeded as RunS,
        };

        let st0 = |ingress_status| SignalAddressFailureState {
            workspace_id: Uuid::from_u128(1),
            address_id: Uuid::from_u128(10),
            ingress_status,
            automation_paused: false,
            consecutive_run_failures: 0,
            consecutive_pr_gate_refusals: 0,
            last_run_result_id: None,
            last_pr_gate_result_id: None,
        };
        let ev = |ws, addr, id, kind| SignalAddressOutcome {
            workspace_id: Uuid::from_u128(ws),
            address_id: Uuid::from_u128(addr),
            result_id: Uuid::from_u128(id),
            kind,
        };
        let run = |st: &SignalAddressFailureState, id, k| {
            evaluate_signal_failure_pause(st, &ev(1, 10, id, k))
        };
        let chk = |d: SignalFailureDecision, a, r, p, ap, ing| {
            let n = d.next_state;
            assert_eq!(d.action, a);
            assert_eq!(
                (n.consecutive_run_failures, n.consecutive_pr_gate_refusals),
                (r, p)
            );
            assert_eq!((n.automation_paused, n.ingress_status), (ap, ing));
        };

        // 1) Run failures: 2 keep, success resets to 0, 3rd pauses (ingress stays Active).
        let mut s = st0(Act);
        for (id, c) in [(101, 1), (102, 2)] {
            let d = run(&s, id, RunF);
            chk(d, Keep, c, 0, false, Act);
            assert!(!d.should_pause_automation() && d.pause_reason().is_none());
            s = d.next_state;
        }
        let rst = run(&s, 103, RunS);
        chk(rst, Keep, 0, 0, false, Act);
        let s2 = run(&run(&rst.next_state, 104, RunF).next_state, 105, RunF).next_state;
        let rstop = run(&s2, 106, RunF);
        assert_eq!(rstop, run(&s2, 106, RunF));
        assert!(rstop.should_pause_automation() && rstop.pause_reason() == Some(RunR));
        chk(rstop, Pause(RunR), 3, 0, true, Act);

        // 2) PR refusals: 4 keep alongside 2 run failures; foreign scope ignored; 5th pauses.
        let mut mix = run(&run(&st0(Act), 201, RunF).next_state, 202, RunF).next_state;
        for (i, id) in [301, 302, 303, 304].into_iter().enumerate() {
            let d = run(&mix, id, PrF);
            chk(d, Keep, 2, (i + 1) as u32, false, Act);
            mix = d.next_state;
        }
        for (ws, addr, id, k) in [
            (1, 11, 401, RunF),
            (1, 11, 402, PrF),
            (2, 10, 403, RunF),
            (1, 10, 0, RunF),
        ] {
            let d = evaluate_signal_failure_pause(&mix, &ev(ws, addr, id, k));
            assert_eq!((d.action, d.next_state), (Ign, mix));
        }
        let rok = run(&mix, 203, RunS);
        chk(rok, Keep, 0, 4, false, Act);
        chk(run(&rok.next_state, 305, PrF), Pause(PrR), 0, 5, true, Act);
        let pok = run(&mix, 306, PrS);
        chk(pok, Keep, 2, 0, false, Act);
        assert_eq!(run(&pok.next_state, 204, RunF).pause_reason(), Some(RunR));

        // 3) Replay dedup (interleaved & post-pause), already-paused & ingress preservation.
        assert_eq!(
            (run(&mix, 202, RunF).action, run(&mix, 304, PrF).action),
            (Dup, Dup)
        );
        let dstop = run(&rstop.next_state, 106, RunF);
        chk(dstop, Dup, 3, 0, true, Act);
        assert!(!dstop.should_pause_automation());
        for (id, k) in [(501, RunS), (502, PrS), (503, RunF)] {
            let d = run(&rstop.next_state, id, k);
            assert_eq!((d.action, d.next_state), (Ap, rstop.next_state));
        }
        let mut pin = st0(Psd);
        pin.consecutive_run_failures = 2;
        let ps = run(&pin, 601, RunF);
        chk(ps, Pause(RunR), 3, 0, true, Psd);
        chk(run(&ps.next_state, 602, RunS), Ap, 3, 0, true, Psd);
        assert_eq!(run(&st0(Rev), 701, RunF).action, Ign);

        // 4) Separate from effective_runs_per_hour and never opens closed gates.
        let gate = |st: &SignalAddressFailureState, stage| AddressGateState {
            ingress_status: st.ingress_status,
            automation_paused: st.automation_paused,
            assigned_agent_id: Some(Uuid::from_u128(99)),
            automation_stage: stage,
        };
        let pg = gate(&rstop.next_state, Stg::PullRequest);
        assert_eq!(ingress_gate(&pg), IngressGate::PostOnly);
        assert!(post_only_reason(&pg) == Some(PostOnlyReason::AutomationPaused));
        assert_eq!(step(ingress_gate(&pg), OkLim), Step::NoJob);
        let keep = run(&st0(Act), 801, RunS);
        let lim = AddressSignalLimits {
            max_runs_per_hour: 2,
            ..Default::default()
        };
        assert_eq!((keep.action, lim.effective_runs_per_hour()), (Keep, 2));
        let open = ingress_gate(&gate(&keep.next_state, Stg::PullRequest));
        let hit = signal_run_limit_with(counts(2, 2, 2), lim);
        assert!(step(open, hit) == Step::HoldJob(SignalLimitHit::AddressHourly));
        for g in [
            gate(&st0(Rev), Stg::PullRequest),
            gate(&st0(Psd), Stg::PullRequest),
            gate(&keep.next_state, Stg::NotifyOnly),
        ] {
            assert_eq!(step(ingress_gate(&g), OkLim), Step::NoJob);
        }
    }
}
