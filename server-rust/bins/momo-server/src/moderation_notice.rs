//! Whom the server tells about reports, and with what (ADR-0241 D3 · D4 · D7, #8175).
//!
//! | what | to whom | when | what it says |
//! |---|---|---|---|
//! | a frame on the personal channel | whoever may see the case, and whoever reported it | a report comes in, or something is done at the desk | that there is something to read again |
//! | the same frame | the person themselves | they block or unblock somebody (D6) | the same |
//! | a push | whoever may see the case | a report comes in, and once more 20 hours after the first | 「확인할 신고가 있어요」 |
//!
//! * **Nothing in either leads to the case.** No id of it, no count, no name, and no word of who gets it for which reason: a
//!   viewer and a reporter get the same frame. The person or the room it is about gets nothing at all.
//! * Both are written in the transaction of what they tell. A report that is undone tells nobody.
//! * Who may see a case is the database's answer ([`FiledReport::viewers`], [`DeskWork::told`], `remind_case`), never worked
//!   out here. It does not leave this module and the outbox.
//! * That a push comes at most once an hour, and not into a pause, is decided where it is sent (`momo-notifier`).
//!
//! ## The reminder
//!
//! Every ten minutes one server looks for open cases whose 20 hours are over. **To take a reminder and to write the pushes is
//! one transaction**: `remind_case` clears the time, so a reminder that was taken and not written would never come again.
//! There is no switch. The log has numbers only.
//!
//! [`FiledReport::viewers`]: momo_db::moderation::FiledReport::viewers
//! [`DeskWork::told`]: momo_db::moderation::DeskWork::told

use std::collections::{BTreeSet, HashSet};
use std::future::Future;
use std::time::Duration;

use momo_db::moderation::{due_reminders, remind_case_in_tx, CaseRef};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, DbError, PgConnection, PgPool};
use momo_messaging::read_state_channel;
use momo_outbox::{emit_outbox, emit_push_system, OutboxKind, PushSystemReason};
use momo_push::moderation_report_collapse_id;
use momo_wire::payload::BroadcastPayload;
use serde_json::{json, Value};
use tokio::sync::watch;
use uuid::Uuid;

/// 「다시 읽어요」: the lists of reports this person can read may have changed, or the list of the people they blocked. Which of
/// them it was is not in the frame and not in its name.
pub const MODERATION_CHANGED_EVENT: &str = "moderation.changed";

const REMIND_EVERY: Duration = Duration::from_secs(600);
/// One question to the database.
const STEP_WITHIN: Duration = Duration::from_secs(60);
/// How many cases are asked for at a time.
const BATCH: i32 = 200;
/// The one lock of the reminders. Not the purge's: that one may wait for the archive for a long time.
const TURN: &str = "momo.moderation.remind";

/// A new report, or one that was sent once more: `viewers` is empty then, and only the apps of the person who sent it read
/// again.
pub(crate) async fn report_filed_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reporter: Uuid,
    viewers: &[Uuid],
) -> Result<(), DbError> {
    push_in_tx(conn, workspace_id, viewers).await?;
    let told: Vec<Uuid> = viewers.iter().copied().chain([reporter]).collect();
    read_again_in_tx(conn, workspace_id, &told).await
}

/// One frame for each of them, in the order of their ids. Every one of them is the same.
pub(crate) async fn read_again_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    people: &[Uuid],
) -> Result<(), DbError> {
    let now = chrono::Utc::now().timestamp_millis();
    for member_id in people.iter().collect::<BTreeSet<_>>() {
        emit_outbox(
            &mut *conn,
            workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &changed_frame(*member_id, now),
            None,
        )
        .await?;
    }
    Ok(())
}

fn changed_frame(member_id: Uuid, at_ms: i64) -> Value {
    serde_json::to_value(BroadcastPayload {
        channel: read_state_channel(member_id),
        data: json!({"type": MODERATION_CHANGED_EVENT, "v": 1, "ts": at_ms, "payload": {}}),
        version: None,
        // A new one each time: two changes in the same moment are two.
        idempotency_key: Some(Uuid::new_v4().to_string()),
    })
    .expect("a frame serializes")
}

/// One push for each of them. The id in it is made here and written nowhere else.
async fn push_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewers: &[Uuid],
) -> Result<(), DbError> {
    for viewer in viewers {
        let push = Uuid::new_v4();
        emit_push_system(
            &mut *conn,
            workspace_id,
            PushSystemReason::ModerationReport,
            *viewer,
            None,
            push,
            &moderation_report_collapse_id(push),
        )
        .await?;
    }
    Ok(())
}

/// What one pass did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Reminded {
    /// Cases that were announced once more.
    pub cases: u32,
    /// Cases the database did not get through. Their time is still written down, so the next pass takes them.
    pub failed: u32,
}

/// One pass over the open cases that are due, in all workspaces. `None`: another server is at it.
pub async fn remind_once(pool: &PgPool) -> Result<Option<Reminded>, DbError> {
    let turn = within(async {
        let mut turn = pool.begin().await?;
        let mine: bool =
            sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))")
                .bind(TURN)
                .fetch_one(&mut *turn)
                .await?;
        Ok(mine.then_some(turn))
    });
    let Some(mut turn) = turn.await? else {
        return Ok(None);
    };
    let mut reminded = Reminded::default();
    // A case that did not work is named again, so each is taken once in a pass.
    let mut seen = HashSet::new();
    loop {
        let due = within(due_reminders(&mut turn, BATCH)).await?;
        let due: Vec<CaseRef> = due.into_iter().filter(|case| seen.insert(*case)).collect();
        if due.is_empty() {
            break;
        }
        for case in due {
            match within(remind(pool, case)).await {
                Ok(true) => reminded.cases += 1,
                // Somebody ended it, or nobody is left who may see it.
                Ok(false) => {}
                Err(_) => reminded.failed += 1,
            }
        }
    }
    within(async { Ok(turn.rollback().await?) }).await?;
    Ok(Some(reminded))
}

async fn remind(pool: &PgPool, case: CaseRef) -> Result<bool, DbError> {
    let CaseRef {
        workspace_id,
        case_id,
    } = case;
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let viewers = remind_case_in_tx(conn, workspace_id, case_id).await?;
            push_in_tx(conn, workspace_id, &viewers).await?;
            Ok(!viewers.is_empty())
        })
    })
    .await
}

/// `work`, or an error when it has not answered in time.
async fn within<T>(work: impl Future<Output = Result<T, DbError>>) -> Result<T, DbError> {
    match tokio::time::timeout(STEP_WITHIN, work).await {
        Ok(done) => done,
        Err(_) => Err(sqlx::Error::PoolTimedOut.into()),
    }
}

/// Look now and then every ten minutes until `stop` changes. The caller does not ask whether anything is switched on.
pub fn start(pool: PgPool, stop: watch::Receiver<bool>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(remind_loop(pool, stop))
}

async fn remind_loop(pool: PgPool, mut stop: watch::Receiver<bool>) {
    loop {
        tokio::select! {
            _ = stop.changed() => return,
            done = remind_once(&pool) => match done {
                Ok(Some(Reminded { cases, failed: 0 })) if cases > 0 => {
                    tracing::info!(cases, "reports that still wait were announced once more");
                }
                Ok(Some(Reminded { failed: 0, .. }) | None) => {}
                Ok(Some(Reminded { cases, failed })) => {
                    tracing::warn!(cases, failed, "not every report that still waits could be announced; trying again in ten minutes");
                }
                // Fixed words: the text of a database error may quote a row.
                Err(_) => tracing::warn!("reports that still wait were not looked for; trying again in ten minutes"),
            },
        }
        tokio::select! {
            _ = stop.changed() => return,
            () = tokio::time::sleep(REMIND_EVERY) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Revert: put anything into the frame, or the same key into two of them, and this is red.
    #[test]
    fn the_frame_says_that_something_changed_and_nothing_else() {
        let member = Uuid::from_u128(0xabc);
        let (one, two) = (changed_frame(member, 7), changed_frame(member, 7));
        assert_eq!(
            one["data"],
            json!({"type": "moderation.changed", "v": 1, "ts": 7, "payload": {}})
        );
        assert_eq!(one["channel"], json!(read_state_channel(member)));
        assert_ne!(one["idempotency_key"], two["idempotency_key"]);
        let keys: BTreeSet<&String> = one.as_object().expect("an object").keys().collect();
        assert_eq!(keys.len(), 3, "{one}");
    }
}
