//! Signal dispatch — the receive path's order from a posted signal to a run (ADR-0235 D4, #7175).
//!
//! receive gate ([`ingress_gate`]) → address / agent lock → ceilings ([`signal_run_limit`] over
//! [`count_signal_runs`]) → the remaining eligibility checks → a run. Each step can only take the
//! job away. Under every ceiling is not a permission: any other closed check still makes 0 runs.
//!
//! Concurrent signals: deliveries to one address, or to two addresses that share an agent, are
//! serialized by transaction-scoped advisory locks taken **before** the count, always the address
//! first and the agent second (one order, so no deadlock). The receive transaction is READ
//! COMMITTED, so the count after the lock sees the run the previous holder committed.
//!
//! On [`SignalDispatch::CreateRun`] the caller makes the run in the same transaction (the locks are
//! held until it commits) with the signal message as `agent_run.trigger_message_id`: that row is
//! exactly what [`count_signal_runs`] counts.

use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::ingress::{ingress_gate, AddressGateState, IngressGate};
use crate::signal_limits::{signal_run_limit, SignalLimitDecision, SignalLimitHit};
use crate::signal_run_counts::count_signal_runs;

/// Why an accepted delivery posts without a job — the ground the signal state keeps (ADR-0235
/// D5): an automation stop is `paused` (「자동 실행이 멈춰 있어요」); the other two are plain
/// notices that never wake anyone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostOnlyReason {
    AutomationPaused,
    NoAssignedAgent,
    NotifyOnly,
}

/// The reason behind [`IngressGate::PostOnly`], in the gate's own order; `None` for any other gate.
pub fn post_only_reason(state: &AddressGateState) -> Option<PostOnlyReason> {
    if ingress_gate(state) != IngressGate::PostOnly {
        return None;
    }
    Some(if state.automation_paused {
        PostOnlyReason::AutomationPaused
    } else if state.assigned_agent_id.is_none() {
        PostOnlyReason::NoAssignedAgent
    } else {
        PostOnlyReason::NotifyOnly
    })
}

/// The D4 checks this crate cannot read from the database yet. No `Default`: the caller states
/// every one, and a check it cannot answer is a closed check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemainingChecks {
    /// A valid assignee person (or the creating admin before acceptance) exists.
    pub assignee_person_valid: bool,
    /// The execution-site acknowledgement (D2) is recorded.
    pub execution_site_confirmed: bool,
    /// Workspace and installation automation switches are on.
    pub switches_on: bool,
    /// No job of the same `group_key` is still running (D4 grouping).
    pub group_idle: bool,
}

/// The eligibility check that closed a job after the ceilings let it through.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalCheck {
    /// The bound channel is gone or archived.
    ChannelClosed,
    /// The assigned agent is not an active agent member of the channel.
    AgentNotInChannel,
    AssigneePerson,
    ExecutionSite,
    Switches,
    GroupRunning,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalDispatch {
    /// `paused` / `revoked`: the caller must not have posted (check the gate before posting).
    Reject,
    PostOnly(PostOnlyReason),
    HoldJob(SignalLimitHit),
    Blocked(SignalCheck),
    /// Every check passed: make exactly one run for the signal message, in this transaction.
    CreateRun {
        agent_member_id: Uuid,
        max_steps: i32,
    },
}

/// Where a signal arrived.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignalAddress {
    pub workspace_id: Uuid,
    pub address_id: Uuid,
    pub channel_id: Uuid,
}

const AGENT_IN_CHANNEL: &str = "\
SELECT a.max_run_steps, \
       (EXISTS (SELECT 1 FROM membership ms \
                 WHERE ms.workspace_id = c.workspace_id AND ms.channel_id = c.id \
                   AND ms.member_id = m.id AND ms.left_at IS NULL) \
        AND (COALESCE(a.config->>'execution_mode', '') <> 'hosted_dial_in' \
             OR EXISTS ( \
                  SELECT 1 FROM hosted_agent_connection hc \
                    JOIN token t ON t.workspace_id = hc.workspace_id \
                                AND t.id = hc.active_token_id \
                   WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id \
                     AND hc.status = 'active' AND hc.proved_at IS NOT NULL \
                     AND t.kind = 'agent_bearer' \
                     AND t.credential_class IN ('hosted_active', 'hosted_oauth_access') \
                     AND t.revoked_at IS NULL \
                     AND (t.expires_at IS NULL OR t.expires_at > now()) \
                     AND t.hosted_connection_id = hc.id \
                     AND t.actor_member_id = hc.agent_member_id \
                     AND t.audience = '/v1/mcp/agent-port' \
                     AND c.id = ANY(hc.approved_channel_ids)))) AS in_channel \
  FROM channel c \
  LEFT JOIN member m \
    ON m.workspace_id = c.workspace_id AND m.id = $3 \
   AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
  LEFT JOIN agent a ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
 WHERE c.workspace_id = $1 AND c.id = $2 AND c.archived_at IS NULL";

async fn lock(conn: &mut PgConnection, key: String) -> Result<(), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(key)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Decide, inside the receive transaction, whether this signal makes a run.
pub async fn decide_signal_job_in_tx(
    conn: &mut PgConnection,
    at: SignalAddress,
    state: &AddressGateState,
    remaining: RemainingChecks,
) -> Result<SignalDispatch, DbError> {
    match (ingress_gate(state), post_only_reason(state)) {
        (IngressGate::Reject, _) => return Ok(SignalDispatch::Reject),
        (IngressGate::PostOnly, reason) => {
            let reason = reason.unwrap_or(PostOnlyReason::NoAssignedAgent);
            return Ok(SignalDispatch::PostOnly(reason));
        }
        (IngressGate::NextChecks, _) => {}
    }
    let Some(agent) = state.assigned_agent_id else {
        return Ok(SignalDispatch::PostOnly(PostOnlyReason::NoAssignedAgent));
    };
    let ws = at.workspace_id;
    lock(conn, format!("signal-address:{ws}:{}", at.address_id)).await?;
    lock(conn, format!("signal-agent:{ws}:{agent}")).await?;
    let counts = count_signal_runs(conn, ws, at.address_id, agent).await?;
    if let SignalLimitDecision::HoldJob(hit) = signal_run_limit(counts) {
        return Ok(SignalDispatch::HoldJob(hit));
    }
    let row = sqlx::query(AGENT_IN_CHANNEL)
        .bind(ws)
        .bind(at.channel_id)
        .bind(agent)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(SignalDispatch::Blocked(SignalCheck::ChannelClosed));
    };
    let max_steps: Option<i32> = row.try_get("max_run_steps")?;
    let in_channel: bool = row.try_get("in_channel")?;
    let Some(max_steps) = max_steps.filter(|_| in_channel) else {
        return Ok(SignalDispatch::Blocked(SignalCheck::AgentNotInChannel));
    };
    let RemainingChecks {
        assignee_person_valid,
        execution_site_confirmed,
        switches_on,
        group_idle,
    } = remaining;
    let closed = [
        (assignee_person_valid, SignalCheck::AssigneePerson),
        (execution_site_confirmed, SignalCheck::ExecutionSite),
        (switches_on, SignalCheck::Switches),
        (group_idle, SignalCheck::GroupRunning),
    ]
    .into_iter()
    .find(|(open, _)| !open);
    if let Some((_, check)) = closed {
        return Ok(SignalDispatch::Blocked(check));
    }
    Ok(SignalDispatch::CreateRun {
        agent_member_id: agent,
        max_steps,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingress::{AutomationStage, IngressStatus};

    /// The reason is `Some` exactly when the gate posts only, in all 36 states, and names the
    /// gate's first closing condition.
    #[test]
    fn every_post_only_state_carries_one_reason() {
        let agent = Some(Uuid::nil());
        let mut seen = [0usize; 3];
        for ingress_status in [
            IngressStatus::Active,
            IngressStatus::Paused,
            IngressStatus::Revoked,
        ] {
            for automation_paused in [false, true] {
                for assigned_agent_id in [None, agent] {
                    for automation_stage in [
                        AutomationStage::NotifyOnly,
                        AutomationStage::OpenWork,
                        AutomationStage::PullRequest,
                    ] {
                        let state = AddressGateState {
                            ingress_status,
                            automation_paused,
                            assigned_agent_id,
                            automation_stage,
                        };
                        let reason = post_only_reason(&state);
                        assert_eq!(
                            reason.is_some(),
                            ingress_gate(&state) == IngressGate::PostOnly,
                            "{state:?}"
                        );
                        match reason {
                            Some(PostOnlyReason::AutomationPaused) => {
                                assert!(automation_paused, "{state:?}");
                                seen[0] += 1;
                            }
                            Some(PostOnlyReason::NoAssignedAgent) => {
                                assert!(!automation_paused && assigned_agent_id.is_none());
                                seen[1] += 1;
                            }
                            Some(PostOnlyReason::NotifyOnly) => {
                                assert!(!automation_paused && assigned_agent_id.is_some());
                                assert_eq!(automation_stage, AutomationStage::NotifyOnly);
                                seen[2] += 1;
                            }
                            None => {}
                        }
                    }
                }
            }
        }
        // Active only: paused 6, then no agent 3 (of the 6 unpaused), then notify-only 1.
        assert_eq!(seen, [6, 3, 1]);
    }
}
