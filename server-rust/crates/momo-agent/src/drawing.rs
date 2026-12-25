//! ADR-0240 D1 (#8158) — did this agent come back with a picture the last time somebody asked it for one?
//!
//! One row per (workspace, agent, purpose) of `agent_drawing` (migration 329): how the last request ended and when it
//! began. **It is what happened, never what is configured**: a co-hosted Hermes whose login expired still has its
//! settings and still lists its picture tool, so neither may say 「할 수 있어요」.
//!
//! The worker writes it when a request that went through the picture door ends ([`record_drawing_in_tx`]) and shuts what
//! it can no longer vouch for when it starts with the door shut ([`close_drawings_in_tx`]). The api reads it for one
//! answer to people ([`drew_lately_in_tx`], [`helper_drew_lately_in_tx`]). **No judgement reads it**: who may call, read or pay is decided where it was.

use std::collections::HashSet;

use momo_db::DbError;
use sqlx::PgConnection;
use uuid::Uuid;

/// How long a picture counts as recent.
pub const DRAWING_FRESH_DAYS: i32 = 30;

/// Are app icon candidates made at all (ADR-0240 D3)? **On** since the owner saw ten sheets drawn with its instruction.
/// Off, the send route refuses the request, the worker neither offers nor runs the kind and `GET …/agents/makers` does
/// not know the purpose. The `hermes` notice says what an icon request hands on, so the two move together (a test in
/// `team_ai_roles` holds them).
pub const APP_ICONS_READY: bool = true;

/// What the picture was asked for. The doors differ, so one that worked says nothing about the other.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrawingPurpose {
    Expression,
    AppIcon,
}

impl DrawingPurpose {
    pub const fn as_str(self) -> &'static str {
        match self {
            DrawingPurpose::Expression => "expression",
            DrawingPurpose::AppIcon => "app_icon",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "expression" => Some(DrawingPurpose::Expression),
            "app_icon" => Some(DrawingPurpose::AppIcon),
            _ => None,
        }
    }
}

/// How a request ended, as far as the picture goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrawingOutcome {
    Drew,
    /// No picture came. Words instead of one count: a refusal and a broken login read the same from here.
    NoPicture,
    /// The door was shut when it was asked.
    Closed,
}

/// Whose road a shut door closes: the co-hosted Hermes answers for itself, everybody else (the helper) handed it on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrawingRoad {
    Direct,
    HandedOn,
}

impl DrawingOutcome {
    const fn as_str(self) -> &'static str {
        match self {
            DrawingOutcome::Drew => "drew",
            DrawingOutcome::NoPicture => "no_picture",
            DrawingOutcome::Closed => "closed",
        }
    }
}

/// Write how `run_id`'s request ended, for the agent that ran it. Dated by when the run **began**: of two requests the
/// later one stands whichever ends first, and a picture asked for before the connection changed does not vouch for the
/// new one. Nothing is written for an agent that left meanwhile.
pub async fn record_drawing_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    purpose: DrawingPurpose,
    outcome: DrawingOutcome,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO agent_drawing (workspace_id, agent_member_id, purpose, outcome, asked_at) \
         SELECT r.workspace_id, r.agent_member_id, $3, $4, COALESCE(r.started_at, r.created_at) \
           FROM agent_run r \
           JOIN workspace_membership wm \
             ON wm.workspace_id = r.workspace_id AND wm.member_id = r.agent_member_id \
          WHERE r.workspace_id = $1 AND r.id = $2 \
         ON CONFLICT (workspace_id, agent_member_id, purpose) DO UPDATE \
            SET outcome = EXCLUDED.outcome, asked_at = EXCLUDED.asked_at \
          WHERE EXCLUDED.asked_at >= agent_drawing.asked_at",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(purpose.as_str())
    .bind(outcome.as_str())
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The workspaces where some agent is still said to draw for `purpose`. Read across tenants by the worker's own polling
/// role; what is done about it is one tenant transaction each ([`close_drawings_in_tx`]).
pub async fn workspaces_with_drawings(
    conn: &mut PgConnection,
    purpose: DrawingPurpose,
) -> Result<Vec<Uuid>, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT DISTINCT workspace_id FROM agent_drawing \
          WHERE purpose = $1 AND outcome = 'drew' ORDER BY workspace_id",
    )
    .bind(purpose.as_str())
    .fetch_all(&mut *conn)
    .await?)
}

/// The door of `purpose` is shut on `road` (`None`: on every one): nobody in this workspace who draws that way is said
/// to any more.
pub async fn close_drawings_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    purpose: DrawingPurpose,
    road: Option<DrawingRoad>,
) -> Result<u64, DbError> {
    Ok(sqlx::query(
        "UPDATE agent_drawing d SET outcome = 'closed' \
          WHERE d.workspace_id = $1 AND d.purpose = $2 AND d.outcome = 'drew' \
            AND ($3::boolean IS NULL \
                 OR $3 = EXISTS (SELECT 1 FROM agent_provider_pin p \
                                  WHERE p.workspace_id = d.workspace_id \
                                    AND p.agent_member_id = d.agent_member_id AND p.kind = 'operator_env'))",
    )
    .bind(workspace_id)
    .bind(purpose.as_str())
    .bind(road.map(|road| road == DrawingRoad::Direct))
    .execute(&mut *conn)
    .await?
    .rows_affected())
}

/// The agents whose last request for `purpose` came back with a picture, began within [`DRAWING_FRESH_DAYS`] and
/// after the last change of the connection they draw with (the `operator_env` pin: made, moved or given another model).
pub async fn drew_lately_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    purpose: DrawingPurpose,
) -> Result<HashSet<Uuid>, DbError> {
    let agents: Vec<Uuid> = sqlx::query_scalar(
        "SELECT d.agent_member_id \
           FROM agent_drawing d \
           JOIN agent_provider_pin p \
             ON p.workspace_id = d.workspace_id AND p.agent_member_id = d.agent_member_id \
            AND p.kind = 'operator_env' AND p.updated_at < d.asked_at \
          WHERE d.workspace_id = $1 AND d.purpose = $2 AND d.outcome = 'drew' \
            AND d.asked_at > now() - make_interval(days => $3)",
    )
    .bind(workspace_id)
    .bind(purpose.as_str())
    .bind(DRAWING_FRESH_DAYS)
    .fetch_all(&mut *conn)
    .await?;
    Ok(agents.into_iter().collect())
}

/// [`drew_lately_in_tx`] for the helper, which draws with another agent's connection: did its last icon come back lately,
/// and after the last change of the pin of the one it hands on to?
pub async fn helper_drew_lately_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    helper: Uuid,
    via: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM agent_drawing d \
           JOIN agent_provider_pin p \
             ON p.workspace_id = d.workspace_id AND p.agent_member_id = $3 \
            AND p.kind = 'operator_env' AND p.updated_at < d.asked_at \
          WHERE d.workspace_id = $1 AND d.agent_member_id = $2 AND d.purpose = 'app_icon' \
            AND d.outcome = 'drew' AND d.asked_at > now() - make_interval(days => $4))",
    )
    .bind(workspace_id)
    .bind(helper)
    .bind(via)
    .bind(DRAWING_FRESH_DAYS)
    .fetch_one(&mut *conn)
    .await?)
}
