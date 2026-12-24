//! How a project's work item moves along its stages (#8191, ADR-0236 WV-3a: D5 ~ D8).
//!
//! No route lives here. The routes (`work_item_steps`, and create · close · reassign in `work_items`), the
//! lead's changes to the flow (`projects`) and a connection's hand-over (`work_item_take`) all move an item
//! through the functions below.
//!
//! Decisions a reader will look for:
//!
//! * **One way forward.** Every move ends in [`stand_in_tx`], and where it lands is decided by one pure
//!   function, [`place`]: if a person stage before the goal has no confirmation that still counts, that stage
//!   opens instead of the goal (D6). Finishing is the same question asked with no stage left.
//! * **What still counts is a list on the item** (`work_item.confirmed_step_ids`). An ended step never changes,
//!   so the item remembers which confirmations are alive. Opening a stage keeps only those of person stages
//!   before it: going back drops the later ones for good, and reordering the flow brings none back.
//! * **A confirmation counts for the place it guarded.** Two stages that change places, and one that changes
//!   between a person's and an agent's, get a new `project_stage.place_rev` from the database; a step keeps
//!   the one it opened under. A confirmation from another place is not read here, and the database counts it
//!   for nothing either, on open and finished items alike.
//! * **The order of writes is fixed**: end the open step → update the item → open the next step. The
//!   database refuses any other (migration 323): a step does not open on a halted item or past an
//!   unconfirmed person stage, and an item does not close with a step open.
//! * **An item without an open step says why** (`halt`): `ask` waits for the assignee's 「다음으로」, `flow` for a
//!   lead to say where it stands after a change of the flow, `returns` for the assignee (WV-3b).
//! * **The callers hold the locks.** The project's row (`FOR SHARE` for a move, `FOR NO KEY UPDATE` for a change of
//!   the flow), then the items in id order. Nothing here takes the project.
//! * **No line in the progress log.** That log gives its times to everyone; a step's times are its own
//!   person's only (D8). What moved is in the steps, the audit log and `work_item.changed`.
//! * **Whether the assignee works by hand is told once, here** (`FlowView::by_hand`). A step that was let go of
//!   keeps no trace of its holder, so the audit rows of the hold say whether a tool ever had it.

use std::collections::{HashMap, HashSet};

use momo_db::sqlx::{self, Row as _};
use momo_db::{DbError, PgConnection};
use uuid::Uuid;

/// `work_item.halt`.
pub const HALT_ASK: &str = "ask";
pub const HALT_FLOW: &str = "flow";
pub const HALT_RETURNS: &str = "returns";

/// `work_item_step.outcome`.
pub const HANDED_ON: &str = "handed_on";
pub const RETURNED: &str = "returned";
pub const SKIPPED: &str = "skipped";
pub const MOVED: &str = "moved";
pub const CANCELLED: &str = "cancelled";

/// The audit rows of a tool that got a step, each with its `step_id`. [`load_flow_views_in_tx`] reads them.
pub const AUDIT_STEP_TAKEN: &str = "work_item.step_taken";
pub const AUDIT_STEP_TAKEN_OVER: &str = "work_item.step_taken_over";

/// `work_item_step.reason_code`: the server's own reasons, which are not a person's return.
pub const FLOW_CHANGED: &str = "flow_changed";
pub const REVIEWER_CHANGED: &str = "reviewer_changed";

/// One stage of the flow as it is now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FlowStage {
    pub id: Uuid,
    pub position: i16,
    pub name: String,
    pub person: bool,
    /// The reviewer the flow names; `None` is the item's assignee.
    pub reviewer: Option<Uuid>,
    /// 「물어보고」.
    pub asks: bool,
}

pub(crate) async fn load_flow_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
) -> Result<Vec<FlowStage>, DbError> {
    let rows: Vec<(Uuid, i16, String, String, Option<Uuid>, String)> = sqlx::query_as(
        "SELECT id, position, name, actor, reviewer_member_id, on_done FROM project_stage \
          WHERE workspace_id = $1 AND project_id = $2 AND removed_at IS NULL ORDER BY position",
    )
    .bind(workspace_id)
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, position, name, actor, reviewer, on_done)| FlowStage {
            id,
            position,
            name,
            person: actor == "person",
            reviewer,
            asks: on_done == "ask",
        })
        .collect())
}

/// The part of a work item that says where it stands. Read under its row lock.
#[derive(Debug, Clone)]
pub(crate) struct Standing {
    pub id: Uuid,
    pub project: Uuid,
    pub assignee: Uuid,
    pub state: String,
    pub accepted: bool,
    pub stage: Option<Uuid>,
    pub halt: Option<String>,
    pub skip: Vec<Uuid>,
    /// Live confirmations, given for the place their stage has now: (step, its stage).
    pub confirmed: Vec<(Uuid, Uuid)>,
    pub open: Option<OpenStep>,
}

#[derive(Debug, Clone)]
pub(crate) struct OpenStep {
    pub id: Uuid,
    pub stage: Uuid,
    /// Frozen when it opened: a person confirms it, this one.
    pub reviewer: Option<Uuid>,
    pub reviewer_is_assignee: bool,
    pub held: bool,
}

/// `None` when the item belongs to no project.
pub(crate) async fn load_standing_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: Uuid,
) -> Result<Option<Standing>, DbError> {
    let row = sqlx::query(
        "SELECT project_id, assignee_member_id, state, accepted_at IS NOT NULL AS accepted, stage_id, \
                halt, skip_stage_ids, confirmed_step_ids \
           FROM work_item WHERE workspace_id = $1 AND id = $2 AND project_id IS NOT NULL",
    )
    .bind(workspace_id)
    .bind(item)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let ids: Vec<Uuid> = row.try_get("confirmed_step_ids")?;
    let confirmed: Vec<(Uuid, Uuid)> = if ids.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as(
            "SELECT s.id, s.stage_id FROM work_item_step s \
               JOIN project_stage g ON g.workspace_id = s.workspace_id AND g.id = s.stage_id \
                AND g.removed_at IS NULL AND g.place_rev = s.stage_place_rev \
              WHERE s.workspace_id = $1 AND s.work_item_id = $2 AND s.id = ANY($3) ORDER BY s.seq",
        )
        .bind(workspace_id)
        .bind(item)
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await?
    };
    let open: Option<(Uuid, Uuid, Option<Uuid>, bool, bool)> = sqlx::query_as(
        "SELECT id, stage_id, reviewer_member_id, reviewer_is_assignee, holder_member_id IS NOT NULL \
           FROM work_item_step \
          WHERE workspace_id = $1 AND work_item_id = $2 AND ended_at IS NULL",
    )
    .bind(workspace_id)
    .bind(item)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(Some(Standing {
        id: item,
        project: row.try_get("project_id")?,
        assignee: row.try_get("assignee_member_id")?,
        state: row.try_get("state")?,
        accepted: row.try_get("accepted")?,
        stage: row.try_get("stage_id")?,
        halt: row.try_get("halt")?,
        skip: row.try_get("skip_stage_ids")?,
        confirmed,
        open: open.map(
            |(id, stage, reviewer, reviewer_is_assignee, held)| OpenStep {
                id,
                stage,
                reviewer,
                reviewer_is_assignee,
                held,
            },
        ),
    }))
}

/// Where a move wants to go.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Goal {
    /// The first stage of the flow: an item just accepted.
    First,
    /// The one after this stage.
    After(Uuid),
    /// This very stage: a person moved it there, or the same stage opens again.
    At(Uuid),
    /// Past the last stage: a person moved it there.
    End,
}

/// Where it lands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Place {
    /// The index of the stage that opens.
    Stage(usize),
    /// Past the last one.
    Done,
    /// The stage named in the goal is not in the flow any more.
    Gone,
}

/// D6 in one place. `flow` is in order; `confirmed` the stages with a confirmation that still counts;
/// `skip` the agent stages this item leaves out — a stage that became a person's since is not skipped.
pub(crate) fn place(
    flow: &[FlowStage],
    confirmed: &HashSet<Uuid>,
    skip: &[Uuid],
    goal: Goal,
) -> Place {
    let index_of = |id: Uuid| flow.iter().position(|s| s.id == id);
    let next_from =
        |from: usize| (from..flow.len()).find(|i| flow[*i].person || !skip.contains(&flow[*i].id));
    let target = match goal {
        Goal::First => next_from(0),
        Goal::After(stage) => match index_of(stage) {
            Some(at) => next_from(at + 1),
            None => return Place::Gone,
        },
        Goal::At(stage) => match index_of(stage) {
            Some(at) => Some(at),
            None => return Place::Gone,
        },
        Goal::End => None,
    };
    let missing = first_unconfirmed(flow, confirmed, target.unwrap_or(flow.len()));
    match missing.or(target) {
        Some(at) => Place::Stage(at),
        None => Place::Done,
    }
}

/// Where a new item starts. An item is never born finished.
pub(crate) fn first_goal(flow: &[FlowStage], item: &Standing) -> Goal {
    let everything_skipped = flow.iter().all(|s| !s.person && item.skip.contains(&s.id));
    match flow.first() {
        Some(first) if everything_skipped => Goal::At(first.id),
        _ => Goal::First,
    }
}

/// The first person stage before `limit` without a confirmation that still counts.
pub(crate) fn first_unconfirmed(
    flow: &[FlowStage],
    confirmed: &HashSet<Uuid>,
    limit: usize,
) -> Option<usize> {
    (0..limit).find(|i| flow[*i].person && !confirmed.contains(&flow[*i].id))
}

/// Who ends a step, and by what way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Via {
    /// A person's app session. The routes check it before they come here.
    App,
    /// A developer connection's hand-over (`work_item_take`). It never ends a person's stage: the database refuses.
    Connection,
}

impl Via {
    fn as_str(self) -> &'static str {
        match self {
            Via::App => "app",
            Via::Connection => "connection",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EndedBy {
    pub member: Uuid,
    pub via: Via,
}

impl EndedBy {
    pub fn app(member: Uuid) -> Self {
        EndedBy {
            member,
            via: Via::App,
        }
    }

    /// Whom a finished item names as its closer: nobody when an agent's report ended it (D6).
    fn closer(self) -> Option<Uuid> {
        (self.via == Via::App).then_some(self.member)
    }
}

/// The hand-over note and the reason, already checked.
#[derive(Debug, Clone, Default)]
pub struct Words {
    pub reason: Option<String>,
    pub done: Option<String>,
    pub results: Option<String>,
    pub left: Option<String>,
    pub caution: Option<String>,
}

/// End one open step. Its token dies with it, however it ends.
pub(crate) async fn end_step_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    step: Uuid,
    by: EndedBy,
    outcome: &str,
    reason_code: Option<&str>,
    words: &Words,
) -> Result<(), DbError> {
    let ended = sqlx::query(
        "UPDATE work_item_step \
            SET ended_at = now(), outcome = $3, ended_by_member_id = $4, ended_via = $5, \
                reason_code = $6, reason = $7, note_done = $8, note_results = $9, note_left = $10, \
                note_caution = $11, token_hash = NULL \
          WHERE workspace_id = $1 AND id = $2 AND ended_at IS NULL",
    )
    .bind(workspace_id)
    .bind(step)
    .bind(outcome)
    .bind(by.member)
    .bind(by.via.as_str())
    .bind(reason_code)
    .bind(&words.reason)
    .bind(&words.done)
    .bind(&words.results)
    .bind(&words.left)
    .bind(&words.caution)
    .execute(&mut *conn)
    .await?;
    if ended.rows_affected() != 1 {
        // The caller read it open under the item's lock.
        return Err(sqlx::Error::RowNotFound.into());
    }
    Ok(())
}

/// Put the item on the stage its goal leads to: the one way an item gets a new step or is finished. The
/// open step, if there was one, is ended already. `forward` marks an item that has begun (진행 중);
/// a stage opened again for another reviewer is not a beginning. `Gone` writes nothing.
pub(crate) async fn stand_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: &Standing,
    flow: &[FlowStage],
    goal: Goal,
    by: EndedBy,
    forward: bool,
) -> Result<Place, DbError> {
    let confirmed: HashSet<Uuid> = item.confirmed.iter().map(|(_, stage)| *stage).collect();
    let landed = place(flow, &confirmed, &item.skip, goal);
    let limit = match landed {
        Place::Stage(at) => at,
        Place::Done => flow.len(),
        Place::Gone => return Ok(landed),
    };
    let alive: Vec<Uuid> = item
        .confirmed
        .iter()
        .filter(|(_, stage)| flow[..limit].iter().any(|s| s.person && s.id == *stage))
        .map(|(step, _)| *step)
        .collect();
    let Place::Stage(at) = landed else {
        sqlx::query(
            "UPDATE work_item SET state = 'done', closed_at = now(), closed_by_member_id = $3, \
                    closed_via = 'flow', open_status = NULL, halt = NULL, confirmed_step_ids = $4, \
                    updated_at = now() \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(item.id)
        .bind(by.closer())
        .bind(&alive)
        .execute(&mut *conn)
        .await?;
        return Ok(landed);
    };
    let stage = &flow[at];
    sqlx::query(
        "UPDATE work_item SET state = 'open', closed_at = NULL, closed_by_member_id = NULL, \
                closed_via = NULL, stage_id = $3, halt = NULL, confirmed_step_ids = $4, \
                open_status = CASE WHEN $5 THEN 'in_progress' ELSE open_status END, updated_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(item.id)
    .bind(stage.id)
    .bind(&alive)
    .bind(forward)
    .execute(&mut *conn)
    .await?;
    let (reviewer, is_assignee) = if stage.person {
        let (reviewer, is_assignee) = reviewer_in_tx(conn, workspace_id, item, stage).await?;
        (Some(reviewer), is_assignee)
    } else {
        (None, false)
    };
    sqlx::query(
        "INSERT INTO work_item_step (workspace_id, project_id, work_item_id, seq, stage_id, stage_name, \
                                     stage_position, actor, reviewer_member_id, reviewer_is_assignee) \
         VALUES ($1, $2, $3, 1, $4, $5, $6, CASE WHEN $7 THEN 'person' ELSE 'agent' END, $8, $9)",
    )
    .bind(workspace_id)
    .bind(item.project)
    .bind(item.id)
    .bind(stage.id)
    .bind(&stage.name)
    .bind(stage.position)
    .bind(stage.person)
    .bind(reviewer)
    .bind(is_assignee)
    .execute(&mut *conn)
    .await?;
    Ok(landed)
}

/// Who confirms `stage` on this item: the person named for this item, else the one the flow names, else its
/// assignee (the `true`). Nobody is put in the place of someone who left (D5): the step then waits with a
/// reviewer who cannot act until a lead names another.
pub(crate) async fn reviewer_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: &Standing,
    stage: &FlowStage,
) -> Result<(Uuid, bool), DbError> {
    let named: Option<Option<Uuid>> = sqlx::query_scalar(
        "SELECT reviewer_member_id FROM work_item_stage_choice \
          WHERE workspace_id = $1 AND work_item_id = $2 AND stage_id = $3 AND replaced_at IS NULL",
    )
    .bind(workspace_id)
    .bind(item.id)
    .bind(stage.id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match named.flatten().or(stage.reviewer) {
        Some(reviewer) => (reviewer, false),
        None => (item.assignee, true),
    })
}

/// The open step is done with — handed on, confirmed or skipped — and the item goes on: to 「물어보고」 if its
/// stage asks first, else to the next stage or the end. `item` is as it was read under the lock.
///
pub(crate) async fn go_on_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    mut item: Standing,
    by: EndedBy,
    outcome: &str,
    words: &Words,
) -> Result<Place, DbError> {
    let Some(step) = item.open.take() else {
        return Err(sqlx::Error::RowNotFound.into());
    };
    end_step_in_tx(conn, workspace_id, step.id, by, outcome, None, words).await?;
    if step.reviewer.is_some() {
        item.confirmed.push((step.id, step.stage));
    }
    let flow = load_flow_in_tx(conn, workspace_id, item.project).await?;
    if flow.iter().any(|s| s.id == step.stage && s.asks) {
        let alive: Vec<Uuid> = item.confirmed.iter().map(|(step, _)| *step).collect();
        sqlx::query(
            "UPDATE work_item SET halt = $3, confirmed_step_ids = $4, open_status = 'in_progress', \
                    updated_at = now() \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(item.id)
        .bind(HALT_ASK)
        .bind(&alive)
        .execute(&mut *conn)
        .await?;
        let at = flow.iter().position(|s| s.id == step.stage);
        return Ok(at.map_or(Place::Gone, Place::Stage));
    }
    stand_in_tx(
        conn,
        workspace_id,
        &item,
        &flow,
        Goal::After(step.stage),
        by,
        true,
    )
    .await
}

/// What a held agent stage's hand-over calls (`work_item_take::hand_off`), after its own conditions and under
/// the locks of `item_for_write_in_tx`. It checks nothing about the caller; the database still refuses a
/// connection that ends a person's stage or a step it does not hold.
pub async fn hand_on_held_step_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: Uuid,
    by: EndedBy,
    words: Words,
) -> Result<(), DbError> {
    let standing = load_standing_in_tx(conn, workspace_id, item)
        .await?
        .ok_or(sqlx::Error::RowNotFound)?;
    go_on_in_tx(conn, workspace_id, standing, by, HANDED_ON, &words).await?;
    Ok(())
}

/// Give up the hold on an open step without ending it: its token dies, the stage stays open (D8 「놓기」).
pub(crate) async fn release_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    step: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE work_item_step \
            SET holder_member_id = NULL, holder_via = NULL, holder_connection_id = NULL, \
                holder_session_name = NULL, token_hash = NULL, taken_at = NULL \
          WHERE workspace_id = $1 AND id = $2 AND ended_at IS NULL",
    )
    .bind(workspace_id)
    .bind(step)
    .execute(&mut *conn)
    .await?;
    // Held by nobody and past no stage, it is 예정 again (D6). A step the server closed because the flow or the
    // reviewer changed was not passed.
    sqlx::query(
        "UPDATE work_item w SET open_status = 'planned', updated_at = now() \
           FROM work_item_step s \
          WHERE s.workspace_id = $1 AND s.id = $2 AND w.workspace_id = s.workspace_id \
            AND w.id = s.work_item_id AND w.state = 'open' AND w.open_status = 'in_progress' \
            AND NOT EXISTS (SELECT 1 FROM work_item_step p \
                             WHERE p.workspace_id = s.workspace_id AND p.work_item_id = s.work_item_id \
                               AND p.ended_at IS NOT NULL AND p.reason_code IS NULL)",
    )
    .bind(workspace_id)
    .bind(step)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Every step of the project that a connection of `owner` holds is let go of. The caller holds the project
/// `FOR NO KEY UPDATE`; the items are taken in id order. Returns them.
pub(crate) async fn release_held_by_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project: Uuid,
    owner: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    let items: Vec<Uuid> = sqlx::query_scalar(
        "SELECT w.id FROM work_item w \
          WHERE w.workspace_id = $1 AND w.project_id = $2 AND w.state = 'open' \
            AND EXISTS (SELECT 1 FROM work_item_step s \
                         WHERE s.workspace_id = w.workspace_id AND s.work_item_id = w.id \
                           AND s.ended_at IS NULL AND s.holder_member_id = $3 \
                           AND s.holder_via = 'connection') \
          ORDER BY w.id FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(project)
    .bind(owner)
    .fetch_all(&mut *conn)
    .await?;
    let mut released = Vec::with_capacity(items.len());
    for item in items {
        let step: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM work_item_step \
              WHERE workspace_id = $1 AND work_item_id = $2 AND ended_at IS NULL \
                AND holder_member_id = $3 AND holder_via = 'connection'",
        )
        .bind(workspace_id)
        .bind(item)
        .bind(owner)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some(step) = step {
            release_in_tx(conn, workspace_id, step).await?;
            released.push(item);
        }
    }
    Ok(released)
}

/// The flow gives an agent stage to another taker: whoever holds a step there lets go of it, unless the item
/// has a taker of its own for the stage (D8 「맡는 쪽이 바뀌어도 놓여요」). Returns the items let go of.
pub(crate) async fn release_stage_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    stage: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    let held: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT s.id, s.work_item_id FROM work_item_step s \
          WHERE s.workspace_id = $1 AND s.stage_id = $2 AND s.ended_at IS NULL \
            AND s.holder_member_id IS NOT NULL \
            AND NOT EXISTS (SELECT 1 FROM work_item_stage_choice c \
                             WHERE c.workspace_id = s.workspace_id AND c.work_item_id = s.work_item_id \
                               AND c.stage_id = s.stage_id AND c.replaced_at IS NULL \
                               AND c.handler IS NOT NULL) \
          ORDER BY s.work_item_id",
    )
    .bind(workspace_id)
    .bind(stage)
    .fetch_all(&mut *conn)
    .await?;
    let mut released = Vec::with_capacity(held.len());
    for (step, item) in held {
        release_in_tx(conn, workspace_id, step).await?;
        released.push(item);
    }
    Ok(released)
}

// ---------------------------------------------------------------------------
// A lead changes the flow (D5 「흐름을 고칠 때」)
// ---------------------------------------------------------------------------

/// What a change does to the items that stand on a stage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StageChange {
    /// Taken out, or turned from a person's into an agent's or back: whatever step is open there ends.
    Gone,
    /// It changes places with another stage, whichever of the two the lead moved: a waiting confirmation
    /// ends and one that asked first stops for the lead, since what comes next is another stage now. An
    /// agent's step goes on.
    Moved,
}

/// The open, accepted items standing on `stages` (a step open there, or stopped after it), locked in id order.
/// The caller holds the project `FOR NO KEY UPDATE`, so no item arrives meanwhile.
async fn items_on_stages_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project: Uuid,
    stages: &[Uuid],
) -> Result<Vec<Standing>, DbError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM work_item \
          WHERE workspace_id = $1 AND project_id = $2 AND state = 'open' AND stage_id = ANY($3) \
          ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(project)
    .bind(stages)
    .fetch_all(&mut *conn)
    .await?;
    let mut items = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(item) = load_standing_in_tx(conn, workspace_id, id).await? {
            items.push(item);
        }
    }
    Ok(items)
}

/// Before the stages change: end what waits on them as returned, by the lead, and halt those items until
/// the lead says where they stand. No confirmation comes out of this. Returns the items it halted.
pub(crate) async fn halt_items_on_stages_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project: Uuid,
    changes: &[(Uuid, StageChange)],
    lead: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    let mut halted = Vec::new();
    if changes.is_empty() {
        return Ok(halted);
    }
    let stages: Vec<Uuid> = changes.iter().map(|(stage, _)| *stage).collect();
    for item in items_on_stages_in_tx(conn, workspace_id, project, &stages).await? {
        let change = changes.iter().find(|(stage, _)| Some(*stage) == item.stage);
        let Some((_, change)) = change else { continue };
        let ends = match (&item.open, change) {
            (Some(step), StageChange::Moved) => step.reviewer.is_some(),
            (Some(_), StageChange::Gone) => true,
            // Stopped after this stage: nobody can tell what comes next.
            (None, StageChange::Moved) => item.halt.as_deref() == Some(HALT_ASK),
            (None, StageChange::Gone) => item.halt.is_some(),
        };
        if !ends {
            continue;
        }
        if let Some(step) = &item.open {
            end_step_in_tx(
                conn,
                workspace_id,
                step.id,
                EndedBy::app(lead),
                RETURNED,
                Some(FLOW_CHANGED),
                &Words::default(),
            )
            .await?;
        }
        sqlx::query(
            "UPDATE work_item SET halt = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(item.id)
        .bind(HALT_FLOW)
        .execute(&mut *conn)
        .await?;
        halted.push(item.id);
    }
    Ok(halted)
}

/// After the flow names another reviewer: every item waiting there whose reviewer that changes gets its
/// step returned and a new one opened for the new person. An item with its own reviewer keeps it.
pub(crate) async fn reopen_for_new_reviewer_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project: Uuid,
    stage: Uuid,
    lead: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    let flow = load_flow_in_tx(conn, workspace_id, project).await?;
    let Some(now) = flow.iter().find(|s| s.id == stage) else {
        return Ok(Vec::new());
    };
    let mut reopened = Vec::new();
    for item in items_on_stages_in_tx(conn, workspace_id, project, &[stage]).await? {
        if reopen_if_reviewer_changed_in_tx(conn, workspace_id, &item, &flow, now, lead).await? {
            reopened.push(item.id);
        }
    }
    Ok(reopened)
}

/// One item's waiting confirmation, after its reviewer may have changed (the flow, this item's own choice,
/// or its assignee): the old step is returned, not confirmed, and the stage opens again.
pub(crate) async fn reopen_if_reviewer_changed_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: &Standing,
    flow: &[FlowStage],
    stage: &FlowStage,
    lead: Uuid,
) -> Result<bool, DbError> {
    let Some(step) = item.open.as_ref().filter(|s| s.stage == stage.id) else {
        return Ok(false);
    };
    let Some(before) = step.reviewer else {
        return Ok(false);
    };
    let (after, is_assignee) = reviewer_in_tx(conn, workspace_id, item, stage).await?;
    if after == before && is_assignee == step.reviewer_is_assignee {
        return Ok(false);
    }
    let by = EndedBy::app(lead);
    let why = Some(REVIEWER_CHANGED);
    end_step_in_tx(
        conn,
        workspace_id,
        step.id,
        by,
        RETURNED,
        why,
        &Words::default(),
    )
    .await?;
    stand_in_tx(
        conn,
        workspace_id,
        item,
        flow,
        Goal::At(stage.id),
        by,
        false,
    )
    .await?;
    Ok(true)
}

/// What the items' own choices for `stage` become when it is taken out or changes hands: nothing (D5).
pub(crate) async fn forget_choices_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    stage: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE work_item_stage_choice SET replaced_at = clock_timestamp() \
          WHERE workspace_id = $1 AND stage_id = $2 AND replaced_at IS NULL",
    )
    .bind(workspace_id)
    .bind(stage)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// What an answer says of it
// ---------------------------------------------------------------------------

/// Where an item stands, for the answers. No time is in it.
#[derive(Debug, Clone, Default)]
pub(crate) struct FlowView {
    pub milestone: Option<Uuid>,
    pub stage: Option<Uuid>,
    pub halt: Option<String>,
    pub assignee_accepted: bool,
    /// The assignee sees the project now. `false`: they left it, are suspended or a guest, and no tool of
    /// anyone else may take the item.
    pub assignee_available: bool,
    /// The assignee moved it to the agent stage it stands on, in the app and with no tool in it, and no tool has
    /// held it there since: they do it themselves.
    pub by_hand: bool,
    /// An item it waits for is not done.
    pub blocked: bool,
    /// The items it waits for: number and state, by number.
    pub needs: Vec<(i64, String)>,
    pub step: Option<StepView>,
    /// Whose connection's hand-over finished it, when an agent's report did.
    pub finished_by_report_of: Option<Uuid>,
}

#[derive(Debug, Clone)]
pub(crate) struct StepView {
    pub id: Uuid,
    pub reviewer: Option<Uuid>,
    /// `false`: the one who confirms left, is suspended or a guest, and nobody stands in for them.
    pub reviewer_available: bool,
    pub held: bool,
}

/// The views of these items; a channel's item has none. One read for a whole page.
pub(crate) async fn load_flow_views_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    items: &[Uuid],
) -> Result<HashMap<Uuid, FlowView>, DbError> {
    if items.is_empty() {
        return Ok(HashMap::new());
    }
    let sql = format!(
        "SELECT w.id, w.milestone_id, w.stage_id, w.halt, \
                w.assignee_accepted_at IS NOT NULL AS assignee_accepted, \
                ARRAY(SELECT b.number FROM work_item_need n \
                        JOIN work_item b ON b.workspace_id = n.workspace_id AND b.id = n.needs_work_item_id \
                       WHERE n.workspace_id = w.workspace_id AND n.work_item_id = w.id \
                         AND n.removed_at IS NULL ORDER BY b.number) AS need_numbers, \
                ARRAY(SELECT b.state FROM work_item_need n \
                        JOIN work_item b ON b.workspace_id = n.workspace_id AND b.id = n.needs_work_item_id \
                       WHERE n.workspace_id = w.workspace_id AND n.work_item_id = w.id \
                         AND n.removed_at IS NULL ORDER BY b.number) AS need_states, \
                s.id AS step_id, s.reviewer_member_id, s.holder_member_id IS NOT NULL AS held, \
                EXISTS (SELECT 1 {} AND p.id = w.project_id) AS reviewer_available, \
                EXISTS (SELECT 1 {} AND p.id = w.project_id) AS assignee_available, \
                CASE WHEN s.actor = 'agent' AND s.holder_member_id IS NULL \
                      AND w.assignee_accepted_at IS NOT NULL THEN \
                  EXISTS (SELECT 1 FROM (SELECT l.outcome, l.ended_via, l.holder_member_id, l.ended_by_member_id \
                                           FROM work_item_step l \
                                          WHERE l.workspace_id = w.workspace_id AND l.work_item_id = w.id \
                                            AND l.ended_at IS NOT NULL \
                                          ORDER BY l.seq DESC LIMIT 1) last \
                           WHERE last.outcome = '{MOVED}' AND last.ended_via = 'app' \
                             AND last.holder_member_id IS NULL \
                             AND last.ended_by_member_id = w.assignee_member_id) \
                  AND NOT EXISTS (SELECT 1 FROM audit_log a \
                                   WHERE a.target_type = 'work_item' AND a.target_id = w.id \
                                     AND a.workspace_id = w.workspace_id \
                                     AND a.action IN ('{AUDIT_STEP_TAKEN}', '{AUDIT_STEP_TAKEN_OVER}') \
                                     AND a.detail->>'step_id' = s.id::text) \
                ELSE false END AS by_hand, \
                CASE WHEN w.closed_via = 'flow' AND w.closed_by_member_id IS NULL THEN \
                  (SELECT l.ended_by_member_id FROM work_item_step l \
                    WHERE l.workspace_id = w.workspace_id AND l.work_item_id = w.id \
                    ORDER BY l.seq DESC LIMIT 1) END AS reported_by \
           FROM work_item w \
           LEFT JOIN work_item_step s \
             ON s.workspace_id = w.workspace_id AND s.work_item_id = w.id AND s.ended_at IS NULL \
          WHERE w.workspace_id = $1 AND w.id = ANY($2) AND w.project_id IS NOT NULL",
        crate::routes::projects::visible_project_to_sql("s.reviewer_member_id"),
        crate::routes::projects::visible_project_to_sql("w.assignee_member_id"),
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(items)
        .fetch_all(&mut *conn)
        .await?;
    let mut views = HashMap::with_capacity(rows.len());
    for row in &rows {
        let step: Option<Uuid> = row.try_get("step_id")?;
        let reviewer: Option<Uuid> = row.try_get("reviewer_member_id")?;
        let step = match step {
            Some(id) => Some(StepView {
                id,
                reviewer,
                reviewer_available: row.try_get("reviewer_available")?,
                held: row.try_get("held")?,
            }),
            None => None,
        };
        let numbers: Vec<i64> = row.try_get("need_numbers")?;
        let states: Vec<String> = row.try_get("need_states")?;
        let needs: Vec<(i64, String)> = numbers.into_iter().zip(states).collect();
        views.insert(
            row.try_get("id")?,
            FlowView {
                milestone: row.try_get("milestone_id")?,
                stage: row.try_get("stage_id")?,
                halt: row.try_get("halt")?,
                assignee_accepted: row.try_get("assignee_accepted")?,
                assignee_available: row.try_get("assignee_available")?,
                by_hand: row.try_get("by_hand")?,
                blocked: needs.iter().any(|(_, state)| state != "done"),
                needs,
                step,
                finished_by_report_of: row.try_get("reported_by")?,
            },
        );
    }
    Ok(views)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stage(id: u128, person: bool) -> FlowStage {
        FlowStage {
            id: Uuid::from_u128(id),
            position: id as i16,
            name: String::new(),
            person,
            reviewer: None,
            asks: false,
        }
    }

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }

    /// 만들기 · 확인 · 내보내기 · 확인.
    fn flow() -> Vec<FlowStage> {
        vec![
            stage(1, false),
            stage(2, true),
            stage(3, false),
            stage(4, true),
        ]
    }

    #[test]
    fn an_unconfirmed_person_stage_opens_before_any_goal_behind_it() {
        let (flow, none) = (flow(), HashSet::new());
        let one = HashSet::from([id(2)]);
        let both = HashSet::from([id(2), id(4)]);
        let at = |confirmed: &HashSet<Uuid>, goal| place(&flow, confirmed, &[], goal);
        assert_eq!(at(&none, Goal::First), Place::Stage(0));
        assert_eq!(at(&none, Goal::After(id(1))), Place::Stage(1));
        assert_eq!(at(&none, Goal::At(id(3))), Place::Stage(1), "not past it");
        assert_eq!(at(&one, Goal::At(id(3))), Place::Stage(2));
        assert_eq!(at(&none, Goal::After(id(4))), Place::Stage(1), "nor done");
        assert_eq!(at(&one, Goal::After(id(4))), Place::Stage(3));
        assert_eq!(at(&both, Goal::After(id(4))), Place::Done);
        assert_eq!(at(&both, Goal::At(id(1))), Place::Stage(0), "back is back");
        assert_eq!(at(&one, Goal::End), Place::Stage(3), "a move is no way out");
        assert_eq!(at(&both, Goal::End), Place::Done);
        assert_eq!(at(&both, Goal::After(id(9))), Place::Gone);
    }

    #[test]
    fn a_skip_leaves_out_an_agent_stage_and_never_a_persons() {
        let flow = flow();
        let skip = [id(1), id(2), id(3)];
        let none = HashSet::new();
        assert_eq!(place(&flow, &none, &skip, Goal::First), Place::Stage(1));
        let one = HashSet::from([id(2)]);
        assert_eq!(
            place(&flow, &one, &skip, Goal::After(id(2))),
            Place::Stage(3)
        );
        // Every stage an agent's and every one skipped: there is nothing to stand on.
        let agents = [stage(1, false), stage(3, false)];
        assert_eq!(place(&agents, &none, &skip, Goal::First), Place::Done);
    }
}
