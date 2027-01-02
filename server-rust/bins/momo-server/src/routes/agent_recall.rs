//! ADR-0162 증보 27 — a person calls an outside agent again (「다시 부르기」, #8092).
//!
//! The same call is announced once more. There is no new message, run, job or sequence number: what is written is the request
//! itself (`hosted_agent_doorbell_ring`, the ledger 「다시 깨우기」 counts in), one audit row, and for a connection oort sends
//! signals to, that the next drain sends one.
//!
//! | what wakes the connection | what calling again does |
//! |---|---|
//! | its script looks at its wake address | the address has a value nobody was given before (`momo_agent::wake_value`) |
//! | a doorbell · an event subscription | it is sent again, as [`super::hosted_agent_doorbell::ring`] does |
//!
//! **One judgement.** [`waiting_calls`] says which calls can be announced again, for the button ([`offers_in_tx`]) and for
//! the door ([`recall`]), which asks it once more under the locks.
//!
//! **Lock order.** The connection `FOR NO KEY UPDATE`: an agent that takes a job holds it `FOR SHARE` from its proof on, so
//! either it has taken the call before this looks, or it takes it afterwards. Then the run, without waiting
//! (`hold_run_if_free_in_tx`). Then the doorbell or the subscription, whichever tells the agent.

use std::collections::{HashMap, HashSet};

use axum::extract::{Path, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use chrono::{DateTime, Utc};
use momo_agent::run_progress::RunPhase;
use momo_agent::wake_value::RECALL_OFFERED_AFTER;
use momo_agent::{RecallOffer, SeenRun};
use momo_auth::agent_wake::{ConnectionWakeFacts, SignalPath};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{DbError, PgConnection};
use momo_webhook::agent_events;
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{AgentRunRecallResponse, RecallRefusedDto};
use crate::error::ApiError;
use crate::routes::agent_wake::AgentWakes;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, once_more_if_deadlocked, path_uuid,
    require_human, settle_db, workspace_scope, DbRejectable,
};
use crate::AppState;

/// How a connection is told that it is called again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Way {
    Look,
    Doorbell,
    Subscription,
}

impl Way {
    const fn as_str(self) -> &'static str {
        match self {
            Way::Look => "look",
            Way::Doorbell => "doorbell",
            Way::Subscription => "subscription",
        }
    }
}

/// Which of the three the operator has open.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Ways {
    look: bool,
    doorbell: bool,
    subscription: bool,
}

impl Ways {
    pub(crate) fn of(state: &AppState) -> Self {
        Ways {
            look: state.agent_wake.is_some(),
            doorbell: state.webhook.doorbell_enabled,
            subscription: super::agent_port_events::install().enabled,
        }
    }

    pub(crate) fn none(self) -> bool {
        !(self.look || self.doorbell || self.subscription)
    }

    /// The way that reaches this connection now. None reaches one that is over or paused, whose signals stopped, or whose
    /// address nobody looks at.
    fn to(self, facts: &ConnectionWakeFacts) -> Option<Way> {
        if !facts.attached || facts.paused {
            return None;
        }
        match facts.signal {
            Some(signal) if signal.stopped => None,
            Some(signal) => match signal.path {
                SignalPath::Doorbell => self.doorbell.then_some(Way::Doorbell),
                SignalPath::Subscription => self.subscription.then_some(Way::Subscription),
            },
            None => {
                (self.look && facts.takes_jobs && facts.live_look_at.is_some()).then_some(Way::Look)
            }
        }
    }
}

/// A call nobody has taken, of an agent that can be told so again.
#[derive(Debug, Clone, Copy)]
struct WaitingCall {
    connection: Uuid,
    way: Way,
    since: DateTime<Utc>,
    /// The database's clock.
    now: DateTime<Utc>,
}

/// Since when nobody has taken those of `runs` (`(run, agent)`) that wait for an agent with a connection. One statement, however
/// many there are; what is said of a call (here, and in `agent_asleep`) is worked out from the one answer.
pub(crate) async fn untaken_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    runs: &[(Uuid, Uuid)],
    wakes: &AgentWakes,
) -> Result<HashMap<Uuid, DateTime<Utc>>, DbError> {
    let calls: Vec<(Uuid, Uuid, Uuid)> = runs
        .iter()
        .filter_map(|(run, agent)| Some((*run, *agent, *wakes.connections.get(agent)?)))
        .collect();
    Ok(momo_outbox::untaken_hosted_calls_in_tx(conn, workspace_id, &calls).await?)
}

/// Which of `runs` (`(run, agent)`) are such calls, by [`untaken_in_tx`].
fn waiting_calls(
    ways: Ways,
    runs: &[(Uuid, Uuid)],
    wakes: &AgentWakes,
    untaken: &HashMap<Uuid, DateTime<Utc>>,
) -> HashMap<Uuid, WaitingCall> {
    let reached = |agent: Uuid| {
        let (connection, facts) = wakes.of(agent)?;
        Some((connection, ways.to(&facts)?, facts.now))
    };
    runs.iter()
        .filter_map(|(run, agent)| {
            let since = *untaken.get(run)?;
            let (connection, way, now) = reached(*agent)?;
            let call = WaitingCall {
                connection,
                way,
                since,
                now,
            };
            Some((*run, call))
        })
        .collect()
}

/// What is offered for `runs` that nobody has taken. The caller names only runs whose reader may call the agent again, as
/// [`allowed_in_tx`] has it. The number of statements does not grow with the runs.
pub(crate) async fn offers_in_tx(
    ways: Ways,
    conn: &mut PgConnection,
    workspace_id: Uuid,
    runs: &[(Uuid, Uuid)],
    wakes: &AgentWakes,
    untaken: &HashMap<Uuid, DateTime<Utc>>,
) -> Result<HashMap<Uuid, RecallOffer>, DbError> {
    let calls = waiting_calls(ways, runs, wakes, untaken);
    let next = next_turns_in_tx(conn, workspace_id, calls.values()).await?;
    Ok(calls
        .into_iter()
        .map(|(run, call)| {
            let from = (call.since + RECALL_OFFERED_AFTER)
                .max(next.get(&call.connection).copied().unwrap_or(call.since));
            let offer = if from > call.now {
                RecallOffer::From(from)
            } else {
                RecallOffer::Now
            };
            (run, offer)
        })
        .collect())
}

/// When the connections of `calls` may be called again, those of them that may not now.
async fn next_turns_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    calls: impl Iterator<Item = &WaitingCall> + Clone,
) -> Result<HashMap<Uuid, DateTime<Utc>>, DbError> {
    let connections = |calls: &mut dyn Iterator<Item = &WaitingCall>| -> Vec<Uuid> {
        let ids: HashSet<Uuid> = calls.map(|call| call.connection).collect();
        ids.into_iter().collect()
    };
    let all = connections(&mut calls.clone());
    let sent = connections(&mut calls.filter(|call| call.way == Way::Subscription));
    let mut next = agent_events::event_caps_free_at_in_tx(conn, workspace_id, &sent, 0).await?;
    for (connection, window) in momo_webhook::ring_windows_in_tx(conn, workspace_id, &all).await? {
        if let Some(at) = window.next_allowed_at() {
            let latest = next.entry(connection).or_insert(at);
            *latest = at.max(*latest);
        }
    }
    Ok(next)
}

/// What came of pressing the button.
enum Recalled {
    Requested {
        requested_at: DateTime<Utc>,
        next_allowed_at: DateTime<Utc>,
    },
    /// Somebody has taken it, or it is over, or it waits for a person.
    NotWaiting(RunPhase),
    /// It waits, and nothing would reach its agent.
    Unreachable,
    TooSoon {
        retry_after_seconds: i64,
    },
}

/// `POST /v1/workspaces/{ws}/agent-runs/{run}/recall`: announce the call to its agent once more.
///
/// For the person who made the call and for whoever manages the agent's connection, while they are in the conversation; never
/// for a guest, an agent or a developer token. One a minute and five an hour for a connection, whoever presses and whichever of
/// the two buttons.
///
/// | condition | status |
/// |---|---|
/// | the operator has no way to wake an agent open | empty 404 |
/// | not a person's own session, a guest, neither the one who called nor a manager | 403 |
/// | no such run, or one of a conversation the caller is not in now | 404 |
/// | the call was taken, is over or waits for a person (`run_not_waiting`), or nothing reaches its agent (`agent_not_reachable`) | 409 with `phase` |
/// | too soon | 429 with `Retry-After` |
/// | the run is being changed at this moment | 503 with `Retry-After` |
pub async fn recall(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    session: Option<Extension<FullPersonSession>>,
    Path((workspace, run)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let ways = Ways::of(&state);
    if ways.none() {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }
    require_human(&principal, "human member required")?;
    if session.is_none() {
        return Err(ApiError::forbidden("a person's own session is required"));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let run_id = path_uuid(&run, "invalid run id")?;
    let (actor, via_token_id) = (principal.member_id, audit_via_token_id(&principal));

    let outcome = once_more_if_deadlocked(|| {
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(recall_in_tx(
                ways,
                conn,
                workspace_id,
                run_id,
                actor,
                via_token_id,
            ))
        })
    })
    .await;
    Ok(match settle_db("agent_recall.recall", outcome)? {
        Recalled::Requested {
            requested_at,
            next_allowed_at,
        } => (
            StatusCode::ACCEPTED,
            Json(AgentRunRecallResponse {
                requested_at_ms: epoch_ms(requested_at),
                next_allowed_at_ms: epoch_ms(next_allowed_at),
            }),
        )
            .into_response(),
        Recalled::NotWaiting(phase) => (
            StatusCode::CONFLICT,
            Json(RecallRefusedDto::not_waiting(phase.as_wire())),
        )
            .into_response(),
        Recalled::Unreachable => (
            StatusCode::CONFLICT,
            Json(RecallRefusedDto::not_reachable(RunPhase::Queued.as_wire())),
        )
            .into_response(),
        Recalled::TooSoon {
            retry_after_seconds,
        } => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, retry_after_seconds.to_string())],
            Json(RecallRefusedDto::too_soon(retry_after_seconds)),
        )
            .into_response(),
    })
}

/// The run, if `actor` may call its agent again.
async fn allowed_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    actor: Uuid,
) -> DbRejectable<SeenRun> {
    let Some(run) = momo_agent::run_seen_by_in_tx(conn, workspace_id, actor, run_id).await? else {
        return Ok(Err(ApiError::not_found("agent run not found")));
    };
    if momo_db::guest::is_guest_in_tx(conn, workspace_id, actor).await? {
        return Ok(Err(ApiError::forbidden(
            "a guest cannot call an agent again",
        )));
    }
    let agent = [run.agent_member_id];
    let allowed = run.asked_by_viewer
        || !momo_agent::agents_with_connection_managed_by_in_tx(conn, workspace_id, &agent, actor)
            .await?
            .is_empty();
    if !allowed {
        return Ok(Err(ApiError::forbidden(
            "only the person who called, or whoever manages the agent's connection",
        )));
    }
    Ok(Ok(run))
}

async fn recall_in_tx(
    ways: Ways,
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    actor: Uuid,
    via_token_id: Option<Uuid>,
) -> DbRejectable<Recalled> {
    // Before anything is held: nobody who may not do this makes an agent wait.
    let run = match allowed_in_tx(conn, workspace_id, run_id, actor).await? {
        Ok(run) => run,
        Err(refused) => return Ok(Err(refused)),
    };
    let agent = run.agent_member_id;
    let connections =
        momo_auth::active_hosted_connections_in_tx(conn, workspace_id, &[agent]).await?;
    if let Some(connection) = connections.get(&agent) {
        momo_auth::agent_wake::hold_connection_for_waking_in_tx(conn, workspace_id, *connection)
            .await?;
    }
    if !momo_agent::hold_run_if_free_in_tx(conn, workspace_id, run_id).await? {
        return Ok(Err(ApiError::busy(1)));
    }
    // And again as things are now that they are held.
    let run = match allowed_in_tx(conn, workspace_id, run_id, actor).await? {
        Ok(run) => run,
        Err(refused) => return Ok(Err(refused)),
    };
    let jobs =
        momo_outbox::pending_job_facts_for_runs_in_tx(conn, workspace_id, &[(run_id, agent)])
            .await?;
    let phase = RunPhase::of(run.status, jobs.iter().any(|job| job.leased));
    if phase != RunPhase::Queued {
        return Ok(Ok(Recalled::NotWaiting(phase)));
    }
    let wakes = AgentWakes::read_in_tx(conn, workspace_id, &[agent]).await?;
    let runs = [(run_id, agent)];
    let untaken = untaken_in_tx(conn, workspace_id, &runs, &wakes).await?;
    let calls = waiting_calls(ways, &runs, &wakes, &untaken);
    let Some(call) = calls.get(&run_id).copied() else {
        return Ok(Ok(Recalled::Unreachable));
    };
    let connection = call.connection;
    if connections.get(&agent) != Some(&connection) {
        // Another connection took its place in between, and that one is not held.
        return Ok(Err(ApiError::busy(1)));
    }
    // What tells the agent is held before anything of it is read: the sender counts, stops and ends it without the connection.
    let held = match call.way {
        Way::Look => true,
        Way::Doorbell => momo_webhook::hold_doorbell_in_tx(conn, workspace_id, connection).await?,
        Way::Subscription => {
            agent_events::hold_sending_subscription_in_tx(conn, workspace_id, connection).await?
        }
    };
    if !held {
        return Ok(Ok(Recalled::Unreachable));
    }
    let subscribed: &[Uuid] = match call.way {
        Way::Subscription => &[connection],
        Way::Look | Way::Doorbell => &[],
    };
    let capped = agent_events::event_caps_free_at_in_tx(conn, workspace_id, subscribed, 0).await?;
    let window = momo_webhook::ring_window_in_tx(conn, workspace_id, connection).await?;
    // The later of the two, as the button has it.
    if let Some(until) = window
        .next_allowed_at()
        .max(capped.get(&connection).copied())
    {
        return Ok(Ok(Recalled::TooSoon {
            retry_after_seconds: momo_webhook::seconds_until(until, window.now),
        }));
    }
    let told = match call.way {
        Way::Look => true,
        Way::Doorbell => {
            momo_webhook::rearm_doorbell_in_tx(conn, workspace_id, connection).await?;
            true
        }
        Way::Subscription => {
            agent_events::rearm_event_signal_in_tx(conn, workspace_id, connection).await?
        }
    };
    if !told {
        // It ran out at this very moment. Nothing has been written.
        return Ok(Ok(Recalled::Unreachable));
    }
    let rested =
        momo_webhook::record_ring_in_tx(conn, workspace_id, connection, actor, window).await?;
    // The signal just asked for counts towards the caps as well.
    let capped = agent_events::event_caps_free_at_in_tx(conn, workspace_id, subscribed, 1).await?;
    let next_allowed_at = capped.get(&connection).map_or(rested, |at| rested.max(*at));
    let entry = AuditEntry::new(workspace_id, "hosted_agent.recall_requested")
        .by(actor)
        .target("hosted_agent_connection", connection)
        .via_token(via_token_id)
        .with_schema(
            "momo.hosted_agent.recall_requested.v1",
            json!({ "way": call.way.as_str() }),
        );
    write_audit(conn, &entry).await?;
    Ok(Ok(Recalled::Requested {
        requested_at: window.now,
        next_allowed_at,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_auth::agent_wake::SignalFacts;

    const ALL: Ways = Ways {
        look: true,
        doorbell: true,
        subscription: true,
    };

    fn facts(signal: Option<(SignalPath, bool)>) -> ConnectionWakeFacts {
        let now = Utc::now();
        ConnectionWakeFacts {
            now,
            attached: true,
            paused: false,
            takes_jobs: true,
            signal: signal.map(|(path, stopped)| SignalFacts {
                path,
                missed: false,
                stopped,
            }),
            live_look_at: Some(now),
            last_look_at: Some(now),
            answered_check_at: None,
        }
    }

    /// Each connection has its one way, and each way its own switch. With none of them open there is no door.
    #[test]
    fn every_way_has_a_switch_of_its_own() {
        for (signal, way) in [
            (None, Way::Look),
            (Some((SignalPath::Doorbell, false)), Way::Doorbell),
            (Some((SignalPath::Subscription, false)), Way::Subscription),
        ] {
            let facts = facts(signal);
            assert_eq!(ALL.to(&facts), Some(way));
            for closed in [Way::Look, Way::Doorbell, Way::Subscription] {
                let but_one = Ways {
                    look: closed != Way::Look,
                    doorbell: closed != Way::Doorbell,
                    subscription: closed != Way::Subscription,
                };
                assert!(!but_one.none());
                assert_eq!(but_one.to(&facts).is_some(), way != closed);
            }
        }
        let shut = Ways {
            look: false,
            doorbell: false,
            subscription: false,
        };
        assert!(shut.none());
    }

    #[test]
    fn nothing_reaches_a_connection_that_is_over_paused_or_silent() {
        let fine = facts(None);
        for facts in [
            ConnectionWakeFacts {
                attached: false,
                ..fine
            },
            ConnectionWakeFacts {
                paused: true,
                ..fine
            },
            ConnectionWakeFacts {
                takes_jobs: false,
                ..fine
            },
            // It had an address once; the one it has now was not looked at.
            ConnectionWakeFacts {
                live_look_at: None,
                ..fine
            },
            facts(Some((SignalPath::Subscription, true))),
        ] {
            assert_eq!(ALL.to(&facts), None, "{facts:?}");
        }
        // A script that has not looked for hours finds the value when it does.
        let quiet = ConnectionWakeFacts {
            live_look_at: Some(fine.now - chrono::Duration::hours(5)),
            ..fine
        };
        assert_eq!(ALL.to(&quiet), Some(Way::Look));
    }
}
