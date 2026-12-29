//! 「얽힌 사람」 — who may have asked an agent for the thing somebody reports (ADR-0241 D2, #8175).
//!
//! A report is kept from the person behind the reported thing. Behind an agent's line stands whoever asked for it,
//! and that is not only the first person of the chain: a reply can be folded into somebody else's waiting run, and
//! then it is the reply that was answered.
//!
//! Only rows the server wrote count. What they do not show is **unknown**, and an unknown report hides the reporter's
//! name from everyone. So a new word, a missing row and a chain that does not add up all end as unknown: guessing
//! here would show a name to the wrong person.
//!
//! The caller adds what this crate does not know: who set up a webhook or GitHub. The author and the owner of a
//! personal agent are added in the database, where the case is opened.

use std::collections::BTreeSet;

use momo_db::DbError;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::a2a::SCHEMA_DEPTH_CEILING;
use crate::first_person::{chain_origin_in_tx, FirstPerson};
use crate::in_place_grant::AUDIT_IN_PLACE_CARD_COALESCED;

/// A message in a 1:1 folded into the run that was still waiting there instead of starting a second one (#4017), or one that
/// was judged to be said to the agent in a DM two people share with it (ADR-0217 증보 2026-12-28). The row names the run. It
/// is also the record that the message was said to that agent: [`crate::dm_follow`] and [`crate::invited_request`] read it.
pub const DM_COALESCED_ACTION: &str = "agent.dm.coalesced";
/// A thread reply folded into the run that was still waiting there. The row names the run.
pub const THREAD_WAKE_COALESCED_ACTION: &str = "agent.thread_wake.coalesced";

/// Every audit row that says a call was folded into work somebody else had started. A new one belongs here in the
/// change that adds it: `momo-server`'s `moderation_report_gates` reads the source and is red until it does.
pub const MERGED_CALL_ACTIONS: [&str; 3] = [
    DM_COALESCED_ACTION,
    THREAD_WAKE_COALESCED_ACTION,
    AUDIT_IN_PLACE_CARD_COALESCED,
];

/// Whom a report is kept from, as far as the server can tell.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Entangled {
    /// Everyone found. An agent may be among them; the database keeps people only.
    pub people: BTreeSet<Uuid>,
    /// The server cannot say that this is everyone.
    pub unknown: bool,
}

impl Entangled {
    fn add(&mut self, other: Entangled) {
        self.people.extend(other.people);
        self.unknown |= other.unknown;
    }
}

/// An agent's message, as far as the server can vouch for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentLine {
    pub message_id: Uuid,
    pub agent_member_id: Uuid,
    /// `message.run_id`, and only when the line carries a mark no sender can write. Over REST an agent names any run
    /// of its own, so without the mark the column would let it put the blame, and the blindfold, on whom it likes.
    pub proven_run_id: Option<Uuid>,
    /// The words came out of a turn this server ran. They did not when the turn was finished from outside or the line was
    /// posted with a tool: then whoever holds the key typed them, and that is not one of the people the run knows.
    pub worded_here: bool,
    /// The words were changed after the line was finished. The run that is on record did not write them.
    pub edited: bool,
}

/// Whom a report of an agent's line is kept from.
pub async fn entangled_with_line_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    line: AgentLine,
) -> Result<Entangled, DbError> {
    let mut found = Entangled {
        unknown: line.edited || !line.worded_here,
        ..Entangled::default()
    };
    // A line posted elsewhere on somebody's request says so in a row of its own (ADR-0226 D3).
    let origin: Option<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT run_id, on_behalf_of_member_id FROM message_ref \
          WHERE workspace_id = $1 AND message_id = $2 AND role = 'origin'",
    )
    .bind(workspace_id)
    .bind(line.message_id)
    .fetch_optional(&mut *conn)
    .await?;
    let run_id = match origin {
        Some((run_id, person)) => {
            found.people.insert(person);
            Some(run_id)
        }
        None => line.proven_run_id,
    };
    if let Some(run_id) = run_id {
        found
            .add(entangled_with_run_in_tx(conn, workspace_id, run_id, line.agent_member_id).await?);
        return Ok(found);
    }
    found.unknown = true;
    // The card of an approval carries no mark, but the approval says which run raised it. Its words stay unproven;
    // the people behind that run are not, so they are kept out as well.
    let raised_by: Option<Uuid> = sqlx::query_scalar(
        "SELECT run_id FROM approval WHERE workspace_id = $1 AND request_message_id = $2 LIMIT 1",
    )
    .bind(workspace_id)
    .bind(line.message_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(run_id) = raised_by {
        found
            .add(entangled_with_run_in_tx(conn, workspace_id, run_id, line.agent_member_id).await?);
    }
    Ok(found)
}

/// Whom a report of a team expression is kept from, beside the person who added it: whoever asked the agent that
/// proposed it. An expression registered without a card has nobody on record who asked for it.
pub async fn entangled_with_expression_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    expression_id: Uuid,
) -> Result<Entangled, DbError> {
    let proposal: Option<(Option<Uuid>, Option<Uuid>)> = sqlx::query_as(
        "SELECT e.proposed_by, a.run_id FROM expression e \
           LEFT JOIN approval a ON a.workspace_id = e.workspace_id AND a.id = e.approval_id \
          WHERE e.workspace_id = $1 AND e.id = $2",
    )
    .bind(workspace_id)
    .bind(expression_id)
    .fetch_optional(&mut *conn)
    .await?;
    match proposal {
        None | Some((None, _)) => Ok(Entangled::default()),
        Some((Some(agent), Some(run_id))) => {
            entangled_with_run_in_tx(conn, workspace_id, run_id, agent).await
        }
        Some((Some(_), None)) => Ok(Entangled {
            unknown: true,
            ..Entangled::default()
        }),
    }
}

/// Everyone who asked for `run_id` or for a run above it, or whose call was folded into one of them.
async fn entangled_with_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Entangled, DbError> {
    let mut found = Entangled::default();
    let its_own: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM agent_run \
                         WHERE workspace_id = $1 AND id = $2 AND agent_member_id = $3)",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;
    if !its_own {
        found.unknown = true;
        return Ok(found);
    }

    let origin = chain_origin_in_tx(conn, workspace_id, run_id).await?;
    match origin.first_person {
        FirstPerson::Person { member_id, .. } => {
            found.people.insert(member_id);
        }
        // Nobody asked for a greeting.
        FirstPerson::Nobody { basis: "welcome" } => {}
        // The server wrote the call for the person who pressed the button.
        FirstPerson::Nobody {
            basis: "server_template",
        } => {
            let caller: Option<Uuid> = sqlx::query_scalar(
                "SELECT m.author_member_id FROM agent_run r \
                   JOIN message m ON m.workspace_id = r.workspace_id AND m.id = r.trigger_message_id \
                  WHERE r.workspace_id = $1 AND r.id = $2 \
                    AND public.work_item_member_is_human($1, m.author_member_id)",
            )
            .bind(workspace_id)
            .bind(origin.root_run_id)
            .fetch_optional(&mut *conn)
            .await?;
            found.unknown |= caller.is_none();
            found.people.extend(caller);
        }
        FirstPerson::Nobody { .. } | FirstPerson::Unknown { .. } => found.unknown = true,
    }

    // The folded calls, and the people the runs themselves name. The audit rows are found by the agent they are about
    // (`audit_subject_idx`) while the chain lived, with an hour on either side: the call that is folded in may have
    // opened its transaction before the one that made the run, or after the one that ends it, and waited for the other.
    let rows: Vec<(Option<Uuid>, bool, bool)> = sqlx::query_as(
        "WITH RECURSIVE chain AS ( \
           SELECT r.id, r.parent_run_id, r.agent_member_id, r.created_at, r.finished_at, r.on_behalf_of_member_id, \
                  r.requested_by_member_id, 0 AS hop \
             FROM agent_run r WHERE r.workspace_id = $1 AND r.id = $2 \
           UNION ALL \
           SELECT p.id, p.parent_run_id, p.agent_member_id, p.created_at, p.finished_at, p.on_behalf_of_member_id, \
                  p.requested_by_member_id, c.hop + 1 \
             FROM chain c JOIN agent_run p ON p.workspace_id = $1 AND p.id = c.parent_run_id \
            WHERE c.hop < $3), \
         named AS ( \
           SELECT a.actor_member_id AS member_id, true AS folded FROM audit_log a \
            WHERE a.workspace_id = $1 \
              AND a.subject_member_id IN (SELECT agent_member_id FROM chain) \
              AND a.created_at >= (SELECT min(created_at) FROM chain) - interval '1 hour' \
              AND a.created_at <= (SELECT max(coalesce(finished_at, now())) FROM chain) + interval '1 hour' \
              AND a.action = ANY($4) \
              AND (a.run_id IN (SELECT id FROM chain) \
                   OR a.detail->>'approval_id' IN ( \
                        SELECT ap.id::text FROM approval ap JOIN chain c ON c.id = ap.run_id \
                         WHERE ap.workspace_id = $1)) \
           UNION \
           SELECT on_behalf_of_member_id, false FROM chain WHERE on_behalf_of_member_id IS NOT NULL \
           UNION \
           SELECT requested_by_member_id, false FROM chain WHERE requested_by_member_id IS NOT NULL) \
         SELECT member_id, folded, COALESCE(public.work_item_member_is_human($1, member_id), false) \
           FROM named",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(SCHEMA_DEPTH_CEILING)
    .bind(MERGED_CALL_ACTIONS.as_slice())
    .fetch_all(&mut *conn)
    .await?;
    for (member_id, folded, is_human) in rows {
        // A call folded in by an agent, or by somebody whose id is gone, had a person behind it we cannot name.
        found.unknown |= folded && !is_human;
        found.people.extend(member_id);
    }
    Ok(found)
}
