//! Signal run counts — the numbers [`signal_run_limit`] is fed (ADR-0235 D9 · P5 · S8,
//! amendment of #7111).
//!
//! A signal run is an `agent_run` whose trigger message is the message an inbound address
//! posted (`webhook_receipt.message_id`). Only runs that were actually made count: a held
//! signal makes no run, so it never fills a ceiling. A run counts from the moment it is made,
//! whatever its status later becomes.
//!
//! * address hour / day: every signal run started from that address, whichever agent took it.
//! * agent day: that agent's signal runs summed over **every** address. Another agent's runs
//!   and the agent's ordinary (non-signal) runs are never in it.
//! * windows roll: "hour" is the 60 minutes and "day" the 24 hours before `as_of`, never a
//!   calendar day.
//!
//! Counting and reserving are not atomic here; the caller counts inside the receive
//! transaction. Under every ceiling is still not a permission ([`signal_job_step`]).
//!
//! [`signal_run_limit`]: crate::signal_limits::signal_run_limit

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::ingress::IngressGate;
use crate::signal_limits::{SignalLimitDecision, SignalLimitHit, SignalRunCounts};

const COUNT_SIGNAL_RUNS: &str = "\
SELECT count(DISTINCT ar.id) FILTER (WHERE wr.installation_id = $2 \
                                        AND ar.created_at > w.at - interval '60 minutes') \
         AS address_last_hour, \
       count(DISTINCT ar.id) FILTER (WHERE wr.installation_id = $2) AS address_last_day, \
       count(DISTINCT ar.id) FILTER (WHERE ar.agent_member_id = $3) AS agent_last_day \
  FROM (SELECT $4::timestamptz AS at) w \
  JOIN agent_run ar \
    ON ar.workspace_id = $1 \
   AND ar.created_at > w.at - interval '24 hours' \
   AND ar.created_at <= w.at \
  JOIN webhook_receipt wr \
    ON wr.workspace_id = ar.workspace_id \
   AND wr.message_id = ar.trigger_message_id";

/// Signal runs already used, as of the moment of the count (`clock_timestamp()`).
///
/// Not the transaction's `now()`: a run's `created_at` is its own transaction's start, so a run
/// another transaction made and committed after this one began would sit above `now()` and be
/// missed. Every committed run started before the count, so the wall clock bounds them all.
pub async fn count_signal_runs(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    address_id: Uuid,
    agent_member_id: Uuid,
) -> Result<SignalRunCounts, DbError> {
    count(conn, workspace_id, address_id, agent_member_id, None).await
}

/// Signal runs already used in the windows that end at `as_of`.
pub async fn count_signal_runs_as_of(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    address_id: Uuid,
    agent_member_id: Uuid,
    as_of: DateTime<Utc>,
) -> Result<SignalRunCounts, DbError> {
    count(conn, workspace_id, address_id, agent_member_id, Some(as_of)).await
}

async fn count(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    address_id: Uuid,
    agent_member_id: Uuid,
    as_of: Option<DateTime<Utc>>,
) -> Result<SignalRunCounts, DbError> {
    // #7175: the window ends at a bound value, never a volatile expression inside the count — a
    // prepared statement's generic plan can then range-scan the window instead of every run of the
    // workspace (measured on 200k runs: 33 ms → 6 ms), which matters under the signal locks.
    let as_of = match as_of {
        Some(at) => at,
        None => {
            sqlx::query_scalar("SELECT clock_timestamp()")
                .fetch_one(&mut *conn)
                .await?
        }
    };
    let row = sqlx::query(COUNT_SIGNAL_RUNS)
        .bind(workspace_id)
        .bind(address_id)
        .bind(agent_member_id)
        .bind(as_of)
        .fetch_one(&mut *conn)
        .await?;
    Ok(SignalRunCounts {
        address_last_hour: row.try_get("address_last_hour")?,
        address_last_day: row.try_get("address_last_day")?,
        agent_last_day: row.try_get("agent_last_day")?,
    })
}

/// What the receive path does with a job, from the receive gate and the ceilings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalJobStep {
    /// The receive gate already decided: 0 jobs. The ceilings change nothing.
    NoJob,
    /// A ceiling holds the job: the message posts, the job does not.
    HoldJob(SignalLimitHit),
    /// No ceiling stops it. Still not a permission: the assignee person, grouping and the
    /// workspace / installation switches decide next (ADR-0235 D4).
    RemainingChecks,
}

/// Combine [`crate::ingress::ingress_gate`] with [`crate::signal_limits::signal_run_limit`].
pub fn signal_job_step(gate: IngressGate, limit: SignalLimitDecision) -> SignalJobStep {
    if gate != IngressGate::NextChecks {
        return SignalJobStep::NoJob;
    }
    match limit {
        SignalLimitDecision::HoldJob(hit) => SignalJobStep::HoldJob(hit),
        SignalLimitDecision::WithinLimits => SignalJobStep::RemainingChecks,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingress::{ingress_gate, AddressGateState, AutomationStage, IngressStatus};
    use crate::signal_limits::signal_run_limit;

    #[test]
    fn several_ceilings_report_address_hour_then_address_day_then_agent_day() {
        for hour_full in [false, true] {
            for day_full in [false, true] {
                for agent_full in [false, true] {
                    let counts = SignalRunCounts {
                        address_last_hour: if hour_full { 6 } else { 5 },
                        address_last_day: if day_full { 30 } else { 29 },
                        agent_last_day: if agent_full { 60 } else { 59 },
                    };
                    let expected = if hour_full {
                        SignalLimitDecision::HoldJob(SignalLimitHit::AddressHourly)
                    } else if day_full {
                        SignalLimitDecision::HoldJob(SignalLimitHit::AddressDaily)
                    } else if agent_full {
                        SignalLimitDecision::HoldJob(SignalLimitHit::AgentDaily)
                    } else {
                        SignalLimitDecision::WithinLimits
                    };
                    assert_eq!(signal_run_limit(counts), expected, "{counts:?}");
                }
            }
        }
    }

    fn state(
        ingress_status: IngressStatus,
        automation_paused: bool,
        agent: bool,
        automation_stage: AutomationStage,
    ) -> AddressGateState {
        AddressGateState {
            ingress_status,
            automation_paused,
            assigned_agent_id: agent.then(Uuid::nil),
            automation_stage,
        }
    }

    const LIMITS: [SignalLimitDecision; 4] = [
        SignalLimitDecision::WithinLimits,
        SignalLimitDecision::HoldJob(SignalLimitHit::AddressHourly),
        SignalLimitDecision::HoldJob(SignalLimitHit::AddressDaily),
        SignalLimitDecision::HoldJob(SignalLimitHit::AgentDaily),
    ];

    #[test]
    fn within_limits_makes_no_job_when_another_gate_closes() {
        use AutomationStage::{NotifyOnly, OpenWork};
        use IngressStatus::{Active, Paused, Revoked};
        let closed = [
            state(Paused, false, true, OpenWork),
            state(Revoked, false, true, OpenWork),
            state(Active, true, true, OpenWork),
            state(Active, false, false, OpenWork),
            state(Active, false, true, NotifyOnly),
        ];
        for address in closed {
            for limit in LIMITS {
                let step = signal_job_step(ingress_gate(&address), limit);
                assert_eq!(step, SignalJobStep::NoJob, "{address:?} {limit:?}");
            }
        }
        let open = ingress_gate(&state(Active, false, true, OpenWork));
        assert_eq!(
            signal_job_step(open, SignalLimitDecision::WithinLimits),
            SignalJobStep::RemainingChecks
        );
        for hit in [
            SignalLimitHit::AddressHourly,
            SignalLimitHit::AddressDaily,
            SignalLimitHit::AgentDaily,
        ] {
            assert_eq!(
                signal_job_step(open, SignalLimitDecision::HoldJob(hit)),
                SignalJobStep::HoldJob(hit)
            );
        }
    }
}
