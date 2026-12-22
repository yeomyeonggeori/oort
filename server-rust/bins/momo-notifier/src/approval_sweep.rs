//! The approval expiry sweep (goal SRV-T1) — the loop that releases the gate.
//!
//! ## Why this exists, when Swift has no equivalent
//!
//! Swift notices an expired approval **only when someone taps it**
//! (`ApprovalDecisionRoutes.recordExpiredClick`). An approval nobody ever opens
//! is never settled there: its run stays `awaiting_approval` forever.
//!
//! On this server that is not a cosmetic difference. `agent.max_concurrent_runs`
//! defaults to **1** (`001_init.sql:84`) and
//! `momo_agent::live_run_count_in_tx` counts `awaiting_approval` among the live
//! statuses, so one unanswered approval does not merely linger — it stops that
//! agent taking any further work run, permanently, with no error anywhere. The
//! symptom a person reports is "김인턴이 답을 안 해요", and nothing in the logs
//! says why.
//!
//! So the deadline every approval carries has to be enforced by something that
//! runs whether or not a human ever looks. That is this loop.
//!
//! (A2A's G1 is already immune — it counts only fresh `status='running'` rows
//! and says so at `momo_agent::a2a`:343-344. The HTTP work-run cap is the one
//! that leaks, which is why this sweep is about `agent_run`, not about
//! delegation.)
//!
//! ## Shape
//!
//! Two steps, and the split is invariant #6:
//!
//! 1. **find the work** with one cross-tenant read on the pool — the same thing
//!    `momo_t3::sweep::stale_session_candidates` does, and for the same reason:
//!    a sweep cannot know which tenants need visiting until it looks.
//! 2. **do the work** inside a per-workspace `with_tenant_tx`, so every write
//!    happens under `app.workspace_id` with RLS FORCE, exactly like a request
//!    would.
//!
//! Each approval is settled with the *same* domain functions and the *same*
//! payload builders the decision route uses. The only thing that differs is who
//! decided: nobody. `approval.decided_by` stays NULL (which
//! `approval_decided_ck` requires for a non-approved/rejected status) and the
//! audit row's actor is NULL — the clock is not a member.

use std::future::Future;
use std::pin::Pin;

use momo_agent::approval::{
    decision_broadcast_payload, decision_event_payload, lock_approval_in_tx,
    mark_approval_expired_in_tx, workspaces_with_overdue_approvals, LockedApproval,
};
use momo_agent::approval_outcome::approval_card_outcome;
use momo_agent::tools::TOOL_AUDIT_SCHEMA;
use momo_agent::{end_parked_run_in_tx, RunStatus};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{with_tenant_tx, DbError, PgConnection, PgPool};
use momo_messaging::{cent_channel, settle_approval_card_in_tx, EditedFrameRefs};
use momo_outbox::{emit_outbox, OutboxKind};
use serde_json::json;
use uuid::Uuid;

/// What one sweep iteration did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ApprovalSweepStats {
    pub workspaces: usize,
    /// Approvals moved `pending` → `expired`, each of which released one run.
    pub expired: usize,
    /// Rows that were no longer expirable by the time the lock was taken — a
    /// human decided in the meantime, which is the race working correctly.
    pub raced: usize,
    /// Failed approvals remain pending and are retried on the next tick.
    pub failed: usize,
}

/// The sentence the channel gets. Deliberately about the deadline, not about
/// the person: nobody failed to act, the window closed.
const EXPIRED_REASON: &str = "Approval expired before a human decision.";

/// Settle every overdue pending approval, oldest first.
pub async fn sweep_expired_approvals(
    pool: &PgPool,
    batch: i64,
) -> Result<ApprovalSweepStats, DbError> {
    sweep_approvals_overdue_by(pool, batch, 0, |_, _| Box::pin(async { Ok(()) })).await
}

/// What a caller does with an approval this sweep is closing, in the **same savepoint** and before the
/// close: both happen or neither does.
///
/// The notifier passes nothing. Its role may not write the tables a card's offer lives in, and another
/// of its loops (`momo_expressions::sweep_expired`) takes the pictures back on an RLS-bound connection.
/// The agent-worker has no such loop, so it takes them back here.
pub type Aftercare = for<'c> fn(
    &'c mut PgConnection,
    &'c LockedApproval,
) -> Pin<Box<dyn Future<Output = Result<(), DbError>> + Send + 'c>>;

/// [`sweep_expired_approvals`] for the ones whose deadline passed at least `grace_seconds` ago: the
/// agent-worker's stand-in for an installation that runs no notifier (#8197). It compiles **this file**,
/// so the two can never settle an approval differently; the grace lets a running notifier always be first.
pub async fn sweep_approvals_overdue_by(
    pool: &PgPool,
    batch: i64,
    grace_seconds: i64,
    aftercare: Aftercare,
) -> Result<ApprovalSweepStats, DbError> {
    // (1) which tenants have work. Cross-tenant by necessity; no writes.
    let mut conn = pool.acquire().await?;
    let workspaces = workspaces_with_overdue_approvals(&mut conn, batch, grace_seconds).await?;
    drop(conn);

    let mut stats = ApprovalSweepStats {
        workspaces: workspaces.len(),
        ..ApprovalSweepStats::default()
    };

    for workspace_id in workspaces {
        // (2) one tenant transaction per workspace — every write under the GUC.
        let settled = with_tenant_tx(pool, workspace_id, move |conn| {
            Box::pin(async move {
                sweep_workspace_in_tx(conn, workspace_id, batch, grace_seconds, aftercare).await
            })
        })
        .await;

        match settled {
            Ok((expired, raced, failed)) => {
                stats.expired += expired;
                stats.raced += raced;
                stats.failed += failed;
            }
            Err(error) => {
                // One tenant's failure must not stop the others: the next tick
                // retries, and an approval that stays pending is still bounded
                // by the same deadline.
                tracing::warn!(
                    workspace_id = %workspace_id,
                    error = %error,
                    "approval expiry sweep failed for a workspace"
                );
            }
        }
    }

    if stats.expired > 0 {
        tracing::info!(
            workspaces = stats.workspaces,
            expired = stats.expired,
            raced = stats.raced,
            "approval expiry sweep released parked runs"
        );
    }
    Ok(stats)
}

async fn sweep_workspace_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    batch: i64,
    grace_seconds: i64,
    aftercare: Aftercare,
) -> Result<(usize, usize, usize), DbError> {
    let candidates = momo_agent::approval::overdue_approvals_in_tx(
        &mut *conn,
        workspace_id,
        batch,
        grace_seconds,
    )
    .await?;
    let mut expired = 0usize;
    let mut raced = 0usize;
    let mut failed = 0usize;

    for candidate in candidates {
        // One broken card cannot roll back the other expiries in this tenant.
        let mut savepoint = momo_db::sqlx::Connection::begin(&mut *conn).await?;
        let settled = async {
            let Some(approval) =
                lock_approval_in_tx(&mut savepoint, workspace_id, candidate.id).await?
            else {
                return Ok(false);
            };
            if approval.status != "pending" {
                return Ok(false);
            }
            aftercare(&mut savepoint, &approval).await?;
            settle_expired_in_tx(&mut savepoint, &approval).await
        }
        .await;
        match settled {
            Ok(true) => {
                savepoint.commit().await?;
                expired += 1;
            }
            Ok(false) => {
                savepoint.rollback().await?;
                raced += 1;
            }
            Err(error) => {
                tracing::warn!(%workspace_id, approval_id = %candidate.id, %error,
                    "approval expiry sweep could not settle one approval; retrying next tick");
                savepoint.rollback().await?;
                failed += 1;
            }
        }
    }
    Ok((expired, raced, failed))
}

/// Expire one approval and release its run.
async fn settle_expired_in_tx(
    conn: &mut PgConnection,
    approval: &LockedApproval,
) -> Result<bool, DbError> {
    let now = chrono::Utc::now();
    let workspace_id = approval.workspace_id;

    if !mark_approval_expired_in_tx(&mut *conn, approval.id, now, EXPIRED_REASON).await? {
        return Ok(false);
    }
    momo_outbox::enqueue_approval_resolved_in_tx(
        &mut *conn,
        workspace_id,
        approval.id,
        approval.channel_id,
        "expired",
        now,
        momo_outbox::lifecycle_events_enabled_from_env(),
    )
    .await?;
    // ADR-0217: an admission card keeps its own words; only its status settles.
    // Every other card is settled in place below (ADR-0186 v6 R-b).
    let admission = approval.payload["origin"] == "dm_agent_admission";
    if admission {
        if let Some(card) = approval.request_message_id {
            momo_messaging::patch_and_prune_message_props_in_tx(
                conn,
                workspace_id,
                card,
                &momo_agent::approval::decided_props_patch(
                    "expired",
                    None,
                    now,
                    Some(EXPIRED_REASON),
                ),
                &["last_attempt"],
            )
            .await?;
            momo_messaging::emit_message_edited_in_tx(
                conn,
                workspace_id,
                card,
                EditedFrameRefs::OmitForNonAppRole,
            )
            .await?;
        }
    }

    // THE line this whole module exists for: the run leaves `RunStatus::LIVE`,
    // so `live_run_count_in_tx` stops counting it and the agent can work again.
    let ended = end_parked_run_in_tx(
        &mut *conn,
        approval.run_id,
        RunStatus::TimedOut,
        &json!({
            "code": "approval_expired",
            "approval_id": approval.id.to_string(),
        }),
    )
    .await?;

    // …and the progress rail is told, so a badge parked on 승인 대기 clears when
    // the deadline passes rather than sitting there until the client's own 120s
    // zombie sweep notices (goal SRV-B3c). This sweep is the one expiry path no
    // human action drives, which makes it the one where a stale badge could
    // otherwise outlive the run by the widest margin.
    if ended {
        if let Some(frame) = momo_agent::terminal_agent_status_payload(
            workspace_id,
            approval.channel_id,
            approval.requested_by,
            approval.run_id,
            RunStatus::TimedOut,
            now.timestamp_millis(),
        ) {
            emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::Broadcast,
                "publish",
                &frame,
                Some(approval.channel_id),
            )
            .await?;
        }
    }

    // ADR-0217: a lapsed admission never speaks as the unseated agent. The
    // per-person card's deadline/status already says it expired; no job exists.
    if admission {
        return Ok(true);
    }

    if let Some(message_id) = approval.request_message_id {
        let outcome = approval_card_outcome(approval, "expired", None, now, None);
        settle_approval_card_in_tx(
            conn,
            workspace_id,
            message_id,
            &outcome.patch,
            &outcome.body,
            outcome.notify_requester,
            EditedFrameRefs::OmitForNonAppRole,
        )
        .await?;
    }

    let event = decision_event_payload(approval, "expired", None, now, Some(EXPIRED_REASON));
    write_audit(
        &mut *conn,
        // No `.by(..)`: the actor is NULL because no member decided this.
        &AuditEntry::new(workspace_id, "approval.expired")
            .about(approval.requested_by)
            .target("approval", approval.id)
            .run(approval.run_id)
            .with_schema(
                TOOL_AUDIT_SCHEMA,
                // An unasked card says so (ADR-0186 증보 v5 U-d): one closed key, read from the
                // row the sweep already locked — no table this role could not read before.
                momo_agent::initiative::decision_audit_detail(approval, event.clone()),
            ),
    )
    .await?;

    emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &decision_broadcast_payload(
            &cent_channel(workspace_id, approval.channel_id),
            approval,
            "expired",
            &event,
            now,
        ),
        Some(approval.channel_id),
    )
    .await?;

    Ok(true)
}
