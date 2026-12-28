//! Taking a message down together with what the server copied out of it (ADR-0241 D7, #8175).
//!
//! Both ways to delete a message end here: its author's own, and the reports desk's. The two differ in who may ask. What
//! becomes of the message and of the copies is the same, and it is written once.
//!
//! Everything happens in the caller's transaction, and whoever gets anything but [`TakeDown::Done`] back has to roll it
//! back. The locks are taken in one order: runs, approvals, the message, work items. So:
//!
//! 1. **What would write the words again is ended.** The approval whose card the message is, the runs it called, the run
//!    that is writing it. Blanking alone would not hold: an approval that stays open queues its job with nothing in it, and
//!    a run that goes on reports its answer once more.
//! 2. The copies in runs and approvals are blanked ([`momo_agent::message_copies`]), what the message asked a host for
//!    ([`momo_t3::work_control::forget_words_of_message_in_tx`]) and the name of the work that came of it
//!    ([`momo_t3::session_name`]), what a webhook sent
//!    ([`momo_webhook::forget_raw_payload_in_tx`]), and the excerpt of the call that stands beside every answer
//!    to it ([`momo_messaging::forget_quoted_call_in_tx`]).
//! 3. The message is locked. If something new came out of it in the meantime, the lock is let go and the first two steps
//!    are taken again. From here on nothing can: making a run for a message needs a lock on it.
//! 4. The link cards go, the message becomes a tombstone, and the work items named after it get their fixed title.
//! 5. What hung on a run that ended in step 1 and is not this message goes on without it ([`super::invited_requests`]).
//!
//! The relay empties the history of the realtime server when it sends the delete out (`momo_relay::takedown`). What stays
//! for a while is written down in ADR-0241 §10: the outbox and the audit trail.

use momo_db::sqlx;
use momo_db::{DbError, PgConnection};
use momo_messaging::{DeletedMessage, InteractionRefused};
use momo_outbox::{emit_outbox, OutboxKind};
use serde_json::json;
use uuid::Uuid;

use super::invited_requests::{left_behind_in_tx, what_is_left_goes_on_in_tx, LeftBehind};

/// `error.code` of a run that ended because the message behind it was deleted. The one reason that is ever given: whether
/// a report was behind the delete is nobody's to read off it.
pub(crate) const MESSAGE_DELETED_CODE: &str = "message_deleted";

/// How often a delete starts over because the message called somebody in the meantime.
const ROUNDS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TakenDownBy {
    /// Whoever wrote it, who is always a person: no route lets an agent delete. Their seat in the room and their
    /// authorship are judged here.
    Author(Uuid),
    /// The person who pressed the button on the desk. `close_case_in_tx` judged them, in this very transaction.
    Desk(Uuid),
}

impl TakenDownBy {
    fn member(self) -> Uuid {
        match self {
            TakenDownBy::Author(member) | TakenDownBy::Desk(member) => member,
        }
    }
}

pub(crate) enum TakeDown {
    Done(Box<DeletedMessage>),
    Refused(InteractionRefused),
    /// The message kept calling agents while it was being deleted. To be tried again.
    Busy,
}

pub(crate) async fn delete_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    by: TakenDownBy,
    via_token_id: Option<Uuid>,
    message_refs_enabled: bool,
) -> Result<TakeDown, DbError> {
    let mut left = Vec::new();
    let deleted = match by {
        TakenDownBy::Author(author) => {
            // Asked before anything is ended, so that nobody stops a run with a message that is not theirs to delete.
            let theirs =
                momo_messaging::is_own_live_message_in_tx(conn, message_id, author).await?;
            if theirs
                && !forget_copies_in_tx(
                    conn,
                    workspace_id,
                    message_id,
                    author,
                    message_refs_enabled,
                    &mut left,
                )
                .await?
            {
                return Ok(TakeDown::Busy);
            }
            match momo_messaging::delete_message_in_tx(conn, workspace_id, message_id, author)
                .await?
            {
                Ok(deleted) => deleted,
                Err(refused) => return Ok(TakeDown::Refused(refused)),
            }
        }
        TakenDownBy::Desk(member) => {
            // The person at the desk may not sit in the room, or their view of the conversation starts after this message.
            // Both read boundaries are set aside for this one message, as for a huddle's record
            // (`momo_messaging::huddle`), and the rest of the transaction reads as that person again.
            let boundaries = set_read_boundaries_aside(conn).await?;
            let forgotten = forget_copies_in_tx(
                conn,
                workspace_id,
                message_id,
                member,
                message_refs_enabled,
                &mut left,
            )
            .await?;
            let deleted = if forgotten {
                momo_messaging::take_down_message_in_tx(conn, workspace_id, message_id).await?
            } else {
                None
            };
            restore_read_boundaries(conn, boundaries).await?;
            match deleted {
                Some(deleted) => deleted,
                None if forgotten => return Ok(TakeDown::Refused(InteractionRefused::NotFound)),
                None => return Ok(TakeDown::Busy),
            }
        }
    };
    // The message is a tombstone. What hung on its runs goes on without it (ADR-0162 증보 22 WK6 ④, #8092).
    what_is_left_goes_on_in_tx(conn, workspace_id, &left).await?;
    // ADR-0222 증보 K2-3 (#8071): the words of a deleted message do not stay as a title. One that was deleted before may
    // still have left one.
    if !deleted.already_deleted || matches!(by, TakenDownBy::Desk(_)) {
        crate::work_item_title::retitle_removed_in_tx(conn, workspace_id, message_id).await?;
    }
    // Deleting an already-deleted message is a success that records nothing (Swift :730-734): a second audit row would
    // claim a deletion that did not happen, and a second broadcast would tell every client something it already applied.
    if !deleted.already_deleted {
        super::messages::record_interaction_audit(
            conn,
            workspace_id,
            deleted.message.message.channel_id,
            message_id,
            by.member(),
            via_token_id,
            "message.deleted",
        )
        .await?;
    }
    Ok(TakeDown::Done(Box::new(deleted)))
}

/// The rest of a delete, for a message that was deleted before a delete took everything along
/// ([`crate::message_delete_backfill`]). It is what the desk does with a message that its author deleted first. A message
/// that is not deleted is left alone.
pub(crate) async fn finish_deleted_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    message_refs_enabled: bool,
) -> Result<(), DbError> {
    // Not locked: whatever is deleted stays deleted, and the message comes last in the lock order.
    let author: Option<Uuid> = sqlx::query_scalar(
        "SELECT author_member_id FROM message \
          WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NOT NULL",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(author) = author else {
        return Ok(());
    };
    let by = TakenDownBy::Desk(author);
    match delete_in_tx(
        conn,
        workspace_id,
        message_id,
        by,
        None,
        message_refs_enabled,
    )
    .await?
    {
        TakeDown::Done(_) => Ok(()),
        // An error, because it has to be rolled back.
        TakeDown::Busy | TakeDown::Refused(_) => Err(sqlx::Error::RowNotFound.into()),
    }
}

/// Steps 1 to 3, and the link cards. Afterwards the message is locked. `false`: something new kept coming.
///
/// This is the one function that empties the copies of a message. Deleting an account is to use it as well (ADR-0242 D8).
///
/// `left` is told what hung on the runs that ended here ([`what_is_left_goes_on_in_tx`]).
pub(super) async fn forget_copies_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    removed_by: Uuid,
    message_refs_enabled: bool,
    left: &mut Vec<LeftBehind>,
) -> Result<bool, DbError> {
    for _ in 0..ROUNDS {
        let called =
            end_what_writes_it_in_tx(conn, workspace_id, message_id, message_refs_enabled, left)
                .await?;
        momo_agent::message_copies::blank_copies_in_tx(conn, workspace_id, message_id).await?;
        momo_t3::work_control::forget_words_of_message_in_tx(conn, workspace_id, message_id)
            .await?;
        momo_t3::session_name::forget_names_of_message_in_tx(conn, workspace_id, message_id)
            .await?;
        momo_webhook::forget_raw_payload_in_tx(conn, workspace_id, message_id).await?;
        momo_messaging::forget_quoted_call_in_tx(conn, workspace_id, &called).await?;

        sqlx::query("SAVEPOINT message_copies_forgotten")
            .execute(&mut *conn)
            .await?;
        let there = momo_messaging::lock_message_in_tx(conn, message_id)
            .await?
            .is_some();
        let new =
            momo_agent::message_copies::something_new_in_tx(conn, workspace_id, message_id).await?;
        if !new {
            sqlx::query("RELEASE SAVEPOINT message_copies_forgotten")
                .execute(&mut *conn)
                .await?;
            if there {
                momo_unfurl::forget_cards_in_tx(conn, workspace_id, message_id, removed_by).await?;
            }
            return Ok(true);
        }
        // Lets the message go: its runs are locked before it, never after.
        sqlx::query("ROLLBACK TO SAVEPOINT message_copies_forgotten")
            .execute(&mut *conn)
            .await?;
        sqlx::query("RELEASE SAVEPOINT message_copies_forgotten")
            .execute(&mut *conn)
            .await?;
    }
    Ok(false)
}

/// The runs the message called, over by now.
async fn end_what_writes_it_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    message_refs_enabled: bool,
    left: &mut Vec<LeftBehind>,
) -> Result<Vec<Uuid>, DbError> {
    let runs =
        momo_agent::message_copies::lock_runs_of_message_in_tx(conn, workspace_id, message_id)
            .await?;
    // What hangs on one of these runs is written like a send once the message is gone, so the counter comes now: after the
    // runs, before anything else (ADR-0245 CQ2-7). And nothing joins a run while it is held.
    let waiting = momo_agent::invited_request::channel_of_waiting_run_in_tx(
        conn,
        workspace_id,
        &runs.iter().map(|run| run.id).collect::<Vec<_>>(),
    )
    .await?;
    if let Some(channel_id) = waiting {
        momo_messaging::lock_channel_counter_in_tx(conn, channel_id).await?;
    }
    // The card first, and by itself. With its run it would be settled and announced, words and all, a moment before it is
    // deleted.
    let cards = momo_agent::message_copies::lock_open_cards_of_message_in_tx(
        conn,
        workspace_id,
        message_id,
    )
    .await?;
    for approval_id in cards {
        let decided_at = chrono::Utc::now();
        let Some(mut approval) =
            momo_agent::cancel_pending_approval_in_tx(conn, workspace_id, approval_id, decided_at)
                .await?
        else {
            continue;
        };
        momo_outbox::enqueue_approval_resolved_in_tx(
            conn,
            workspace_id,
            approval.id,
            approval.channel_id,
            "cancelled",
            decided_at,
            momo_outbox::lifecycle_events_enabled_from_env(),
        )
        .await?;
        approval.payload = momo_agent::message_copies::kept_payload(&approval.payload);
        let event = momo_agent::approval::decision_event_payload(
            &approval,
            "cancelled",
            None,
            decided_at,
            None,
        );
        emit_outbox(
            &mut *conn,
            workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &momo_agent::approval::decision_broadcast_payload(
                &momo_messaging::cent_channel(workspace_id, approval.channel_id),
                &approval,
                "cancelled",
                &event,
                decided_at,
            ),
            Some(approval.channel_id),
        )
        .await?;
    }
    let reason = json!({ "code": MESSAGE_DELETED_CODE });
    super::dm_agents::cancel_admissions_of_message_in_tx(
        conn,
        workspace_id,
        message_id,
        &reason,
        message_refs_enabled,
    )
    .await?;
    for run in runs
        .iter()
        .filter(|run| run.called || run.waits || run.writes)
    {
        left.push(
            left_behind_in_tx(
                conn,
                workspace_id,
                run.channel_id,
                run.agent_member_id,
                run.id,
            )
            .await?,
        );
        // A run that is over already stays as it is.
        super::agent_runs::cancel_run_and_cleanup_in_tx(
            conn,
            workspace_id,
            run.channel_id,
            run.agent_member_id,
            run.id,
            &reason,
            message_refs_enabled,
        )
        .await?;
    }
    Ok(runs
        .iter()
        .filter(|run| run.called)
        .map(|run| run.id)
        .collect())
}

/// `app.requester_member_id` and `app.agent_member_id` as they were.
pub(super) type ReadBoundaries = (Option<String>, Option<String>);

/// From here on the transaction reads every message of its workspace, whoever asked. For one that the database named, and to be
/// followed by [`restore_read_boundaries`] at once.
pub(super) async fn set_read_boundaries_aside(
    conn: &mut PgConnection,
) -> Result<ReadBoundaries, DbError> {
    let before = sqlx::query_as(
        "SELECT current_setting('app.requester_member_id', true), \
                current_setting('app.agent_member_id', true)",
    )
    .fetch_one(&mut *conn)
    .await?;
    restore_read_boundaries(conn, (None, None)).await?;
    Ok(before)
}

pub(super) async fn restore_read_boundaries(
    conn: &mut PgConnection,
    (requester, agent): ReadBoundaries,
) -> Result<(), DbError> {
    sqlx::query(
        "SELECT set_config('app.requester_member_id', $1, true), \
                set_config('app.agent_member_id', $2, true)",
    )
    .bind(requester.unwrap_or_default())
    .bind(agent.unwrap_or_default())
    .execute(&mut *conn)
    .await?;
    Ok(())
}
