//! `AgentRunProgress.bundle` — one approval of a run, read for the viewer
//! (ADR-0186 v6 R-f, #4763).
//!
//! The channel's status chip and the thread's summary line cannot read the approval
//! card (a chip has no card in hand), so the run progress read carries the part of the
//! card they need: which approval, what it reads as now, where it may be decided, whether
//! **this viewer** may decide it, and its one sentence.
//!
//! ## Which approval
//!
//! The one the run is parked on (the newest `pending`), else the newest it asked, whatever
//! its status (`momo_agent::approval::run_approval_facts_in_tx`). A run that never asked
//! has no bundle.
//!
//! ## What it says, and to whom
//!
//! * **The room decides who is told.** The bundle of an approval raised in a channel the
//!   viewer is not an active member of is left out, as if the run had none: the read has
//!   already shown the viewer the run, never that room's approval.
//! * **`status` is as of now.** A `pending` approval past its deadline reads `expired`
//!   before the notifier's sweep writes it down (ADR-0186 증보 v5 U-f), and says nothing
//!   about the question it was still asking.
//! * **`canDecide` is the viewer's.** It is the decision route's own answer asked of this
//!   person: an active human member, in the approval's room, and [`decidable_in_tx`], the
//!   answer the approval list and the inbox give. A platform operator who is not a workspace
//!   admin reads `false`, and the route refuses them too.
//! * **`decisionMode`** is [`decision_mode`]: the existing `opens_in_app` judgment,
//!   asked of the whole stored payload as the decision route asks it.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use momo_agent::approval::visible_approvals_in_tx;
use momo_agent::approval::{
    effective_status, is_active_human_member_in_tx, run_approval_facts_in_tx, RunApprovalFacts,
};
use momo_db::{DbError, PgConnection};
use uuid::Uuid;

use crate::dto::AgentRunBundleDto;
use crate::routes::approvals::decision_mode;
use crate::routes::can_decide::decidable_in_tx;

/// The bundle of each run in `run_ids` that has one the `viewer` may be told about,
/// keyed by run id. `now` is the route's clock, taken once: the status a bundle reads
/// as and the `canDecide` beside it are judged against the same instant.
pub(crate) async fn run_bundles_in_tx(
    conn: &mut PgConnection,
    state: &crate::AppState,
    workspace_id: Uuid,
    viewer: Uuid,
    run_ids: &[Uuid],
    now: DateTime<Utc>,
) -> Result<HashMap<Uuid, AgentRunBundleDto>, DbError> {
    let mut facts = run_approval_facts_in_tx(conn, workspace_id, run_ids).await?;
    if facts.is_empty() {
        return Ok(HashMap::new());
    }
    let ids: Vec<_> = facts.iter().map(|f| f.approval_id).collect();
    let visible = visible_approvals_in_tx(conn, workspace_id, viewer, &ids).await?;
    facts.retain(|fact| visible.contains(&fact.approval_id));

    // The viewer is asked about only if some approval still waits.
    let waiting: Vec<_> = facts.iter().filter_map(RunApprovalFacts::pending).collect();
    let decidable = if !waiting.is_empty() && is_active_human_member_in_tx(conn, viewer).await? {
        decidable_in_tx(conn, state, workspace_id, viewer, waiting, now).await?
    } else {
        HashSet::new()
    };

    let mut bundles = HashMap::with_capacity(facts.len());
    for fact in facts {
        let status = effective_status(&fact.status, fact.expires_at, now).to_string();
        let pending = status == "pending";
        // The sentence is read for the status that is **stored**. An approval that only
        // reads `expired` (pending, past its deadline) still has its question as its
        // sentence, and a question is no outcome.
        let line = if status == fact.status {
            fact.line.clone()
        } else {
            None
        };
        let intent = if pending { line.clone() } else { None };
        bundles.insert(
            fact.run_id,
            AgentRunBundleDto {
                approval_id: fact.approval_id.to_string(),
                decision_mode: decision_mode(&fact.action_type, &fact.payload),
                status,
                can_decide: decidable.contains(&fact.approval_id),
                line,
                intent,
                action_type: fact.action_type,
            },
        );
    }
    Ok(bundles)
}
