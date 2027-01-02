//! ADR-0162 증보 30 (#8092) — 「지금은 자고 있어요」: a call waits for an agent that nothing wakes and that does not look.
//!
//! An app cannot tell this from what it is told elsewhere. How long an agent has been silent says nothing of one that is woken
//! when it is called, and whether it is (`wake`) is told only where wake addresses are open. So the run says it, next to
//! `canRecall` and to the same people: whoever made the call, and whoever manages the agent's connection.
//!
//! | said of | not said of |
//! |---|---|
//! | a call nobody has taken, 90 seconds old, of an agent not heard of for three minutes | an agent oort sends a signal: a subscription, one that stopped too, or a doorbell |
//! | | an agent that holds another job, is paused, or whose connection is over |
//! | | one that comes by itself at regular times and is not late: it will take the call when it comes |

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use momo_agent::wake_state::{asleep, Asleep};
use momo_agent::{last_words_in_tx, CadenceKind, CadenceParams};
use momo_auth::agent_wake::SignalPath;
use momo_db::{DbError, PgConnection};
use uuid::Uuid;

use super::agent_wake::AgentWakes;
use super::hosted_agent_connections::{cadence_calls, cadence_for};
use crate::AppState;

/// What of this is open on the server.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Open {
    doorbell: bool,
    wake: bool,
}

impl Open {
    pub(crate) fn of(state: &AppState) -> Self {
        Open {
            doorbell: state.webhook.doorbell_enabled,
            wake: state.agent_wake.is_some(),
        }
    }
}

/// Which of `runs` (`(run, agent)`) wait for an agent that is asleep. The caller names only runs whose reader may call the
/// agent again; `untaken` is [`super::agent_recall::untaken_in_tx`] of them. The number of statements does not grow with the runs, and there is none where oort signals every agent.
pub(crate) async fn asleep_in_tx(
    open: Open,
    conn: &mut PgConnection,
    workspace_id: Uuid,
    runs: &[(Uuid, Uuid)],
    wakes: &AgentWakes,
    untaken: &HashMap<Uuid, DateTime<Utc>>,
) -> Result<HashMap<Uuid, Asleep>, DbError> {
    let signalled = |connection: &Uuid| {
        let signal = wakes.facts.get(connection).and_then(|facts| facts.signal);
        signal.is_some_and(|signal| match signal.path {
            SignalPath::Subscription => true,
            // With the doorbells of the server off, nobody rings it.
            SignalPath::Doorbell => open.doorbell,
        })
    };
    let calls: Vec<(Uuid, Uuid, Uuid)> = runs
        .iter()
        .filter(|(run, _)| untaken.contains_key(run))
        .filter_map(|(run, agent)| Some((*run, *agent, *wakes.connections.get(agent)?)))
        .filter(|(_, _, connection)| !signalled(connection))
        .collect();
    if calls.is_empty() {
        return Ok(HashMap::new());
    }
    let connections: Vec<Uuid> = distinct(calls.iter().map(|(_, _, connection)| *connection));
    let agents: Vec<Uuid> = distinct(calls.iter().map(|(_, agent, _)| *agent));
    let words = last_words_in_tx(conn, workspace_id, &connections).await?;
    let holding = momo_outbox::agents_holding_a_job_in_tx(conn, workspace_id, &agents).await?;
    let now = Utc::now();
    let params = CadenceParams::default();
    let beats = cadence_calls(conn, workspace_id, &agents, now, &params).await?;
    Ok(calls
        .into_iter()
        .filter(|(_, agent, _)| !holding.contains(agent))
        .filter(|(_, agent, connection)| {
            // As the agent's own line has it: who is woken when called is promised no beat.
            let comes = !(open.wake && wakes.facts.contains_key(connection));
            let beat = cadence_for(now, comes, beats.get(agent), &params);
            beat.kind != CadenceKind::Routine || beat.late
        })
        .filter_map(|(run, _, connection)| {
            let word = words.get(&connection)?;
            Some((run, asleep(word.now, *untaken.get(&run)?, word.at)))
        })
        .collect())
}

fn distinct(ids: impl Iterator<Item = Uuid>) -> Vec<Uuid> {
    let ids: std::collections::HashSet<Uuid> = ids.collect();
    ids.into_iter().collect()
}
