//! The name of a work session goes with the message the work was called from (ADR-0241 D7 ④, #8175).
//!
//! A session is named after its call, and the name is copied: onto the card, into the workstream of its thread, and into
//! what asks a host to take the session up again. **The work** here is every session on one card, because a resume puts its
//! session on the card of the one it takes over (`create_resumed_work_session_in_tx`).
//!
//! | when | what |
//! |---|---|
//! | the message is deleted and the work is over (`ended`, or `orphaned`: it takes a resume, and that is refused) | the name becomes [`NAME_PLACEHOLDER`] in the transaction of the delete |
//! | the message is deleted and a host is still at it | nothing yet. Whoever ends it, or takes it from a host that is gone, renames it first and tells the room after |
//!
//! Both sides hold the rows of the sessions before they look at the other one, so a delete and an end that meet do not
//! each leave it to the other.

use momo_db::{sqlx, DbError, PgConnection};
use uuid::Uuid;

use crate::work_control::{words_are_spent_sql, PAYLOAD_WITHOUT_WORDS};

/// The name of a work whose call was deleted: the fixed word a work item gets in the same place
/// (`routes::work_items::TITLE_PLACEHOLDER`).
pub const NAME_PLACEHOLDER: &str = "업무";

/// `card` is the card of the work and `called` the message its owner called from: the card quotes it
/// (`routes::work_sessions`), and nothing else ever makes a card quote.
const CARD_QUOTES_CALL: &str =
    "called.id = card.reply_to_id AND called.workspace_id = card.workspace_id";

/// The work that these sessions are, if its call is deleted. Reads `message` and `work_session` only, which every process
/// that ends a session may.
async fn work_called_from_a_deleted_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    Ok(sqlx::query_scalar(&format!(
        "SELECT s.workstream_id FROM work_session s \
           JOIN message card ON card.id = s.root_message_id AND card.workspace_id = s.workspace_id \
           JOIN message called ON {CARD_QUOTES_CALL} \
          WHERE s.workspace_id = $1 AND s.id = $2 AND called.deleted_at IS NOT NULL"
    ))
    .bind(workspace_id)
    .bind(session_id)
    .fetch_optional(&mut *conn)
    .await?)
}

/// The same for a work that somebody said yes to on a card of its own: that card is deleted.
async fn work_approved_on_a_deleted_card_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT s.workstream_id FROM work_session s \
          WHERE s.workspace_id = $1 AND s.id = $2 AND EXISTS ( \
                SELECT 1 FROM work_session o \
                  JOIN work_control c ON c.session_id = o.id AND c.workspace_id = o.workspace_id AND c.kind = 'spawn' \
                  JOIN message m ON m.id = c.approval_message_id AND m.workspace_id = c.workspace_id \
                 WHERE o.workspace_id = $1 AND o.workstream_id = s.workstream_id AND m.deleted_at IS NOT NULL)",
    )
    .bind(workspace_id)
    .bind(session_id)
    .fetch_optional(&mut *conn)
    .await?)
}

/// Either of the two.
async fn work_without_its_call_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    match work_called_from_a_deleted_message_in_tx(conn, workspace_id, session_id).await? {
        Some(work) => Ok(Some(work)),
        None => work_approved_on_a_deleted_card_in_tx(conn, workspace_id, session_id).await,
    }
}

/// Is the message this work came out of deleted? The caller holds the row of the session, so a delete that was under way
/// is seen.
pub async fn call_is_deleted_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<bool, DbError> {
    let work = work_without_its_call_in_tx(conn, workspace_id, session_id).await?;
    Ok(work.is_some())
}

/// A session is ending in this transaction, and its row is held: rename its work if the call is deleted. `true`: it has the
/// fixed name now, and what the caller tells the room has to say that one.
pub(crate) async fn forget_name_at_the_end_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<bool, DbError> {
    let Some(work) = work_without_its_call_in_tx(conn, workspace_id, session_id).await? else {
        return Ok(false);
    };
    rename_in_tx(conn, workspace_id, &[work]).await?;
    rename_copies_in_tx(conn, workspace_id, &[work]).await?;
    Ok(true)
}

/// The same for the sweep that takes a session from a host that is gone. It runs as a role that may write the session and
/// its card and nothing else that has the name, so [`messages_with_names_in_tx`] still counts the rest.
///
/// In a SAVEPOINT of its own, like the line the sweep writes: whatever happens to the name, the session is taken from the
/// host.
pub(crate) async fn forget_name_of_a_lost_session_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    session_id: Uuid,
) -> Result<(), DbError> {
    let mut savepoint = sqlx::Connection::begin(&mut *conn).await?;
    let renamed = async {
        let work =
            work_called_from_a_deleted_message_in_tx(&mut savepoint, workspace_id, session_id)
                .await?;
        match work {
            Some(work) => rename_in_tx(&mut savepoint, workspace_id, &[work]).await,
            None => Ok(()),
        }
    }
    .await;
    match renamed {
        Ok(()) => savepoint.commit().await?,
        Err(_) => {
            // Fixed words: the text of a database error may quote a row.
            tracing::warn!(%workspace_id, %session_id, "a lost session kept its name");
            savepoint.rollback().await?;
        }
    }
    Ok(())
}

/// `message_id` is being deleted in this transaction: rename the works that came out of it and are over.
///
/// All their sessions are locked, the ones a host is still at as well: who ends such a one waits until the message is
/// deleted, and sees that it is.
pub async fn forget_names_of_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<(), DbError> {
    let works: Vec<Uuid> = sqlx::query_scalar(&format!(
        "SELECT DISTINCT s.workstream_id FROM work_session s \
           JOIN message card ON card.id = s.root_message_id AND card.workspace_id = s.workspace_id \
          WHERE s.workspace_id = $1 AND {}",
        came_out_of("$2")
    ))
    .bind(workspace_id)
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await?;
    if works.is_empty() {
        return Ok(());
    }
    // Once more after every wait: a resume that had the row before this one left a new session behind.
    let mut held = 0;
    loop {
        let sessions: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM work_session WHERE workspace_id = $1 AND workstream_id = ANY($2) \
              ORDER BY id FOR UPDATE",
        )
        .bind(workspace_id)
        .bind(&works)
        .fetch_all(&mut *conn)
        .await?;
        if sessions.len() == held {
            break;
        }
        held = sessions.len();
    }
    let over: Vec<Uuid> = sqlx::query_scalar(
        "SELECT workstream_id FROM work_session WHERE workspace_id = $1 AND workstream_id = ANY($2) \
          GROUP BY workstream_id HAVING bool_and(status IN ('ended', 'orphaned'))",
    )
    .bind(workspace_id)
    .bind(&works)
    .fetch_all(&mut *conn)
    .await?;
    if over.is_empty() {
        return Ok(());
    }
    rename_in_tx(conn, workspace_id, &over).await?;
    rename_copies_in_tx(conn, workspace_id, &over).await
}

/// Of these messages, the ones [`forget_names_of_message_in_tx`] would rename a work of. Reads only.
pub async fn messages_with_names_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_ids: &[Uuid],
) -> Result<Vec<Uuid>, DbError> {
    Ok(sqlx::query_scalar(&format!(
        "SELECT DISTINCT m.id FROM work_session s \
           JOIN message card ON card.id = s.root_message_id AND card.workspace_id = s.workspace_id \
           JOIN workstream w ON w.id = s.workstream_id AND w.workspace_id = s.workspace_id \
           JOIN message m ON m.workspace_id = s.workspace_id AND m.id = ANY($2) AND {} \
          WHERE s.workspace_id = $1 AND (s.label <> $3 OR w.goal <> $3) \
            AND NOT EXISTS (SELECT 1 FROM work_session going \
                             WHERE going.workspace_id = $1 AND going.workstream_id = s.workstream_id \
                               AND going.status IN ('running', 'idle'))",
        came_out_of("m.id")
    ))
    .bind(workspace_id)
    .bind(message_ids)
    .bind(NAME_PLACEHOLDER)
    .fetch_all(&mut *conn)
    .await?)
}

/// The work of session `s`, whose card is `card`, came out of the message `message`.
fn came_out_of(message: &str) -> String {
    format!(
        "(card.reply_to_id = {message} OR EXISTS ( \
            SELECT 1 FROM work_control c \
             WHERE c.session_id = s.id AND c.workspace_id = s.workspace_id AND c.kind = 'spawn' \
               AND c.approval_message_id = {message}))"
    )
}

/// The sessions of these works, and the cards people read them on.
async fn rename_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    works: &[Uuid],
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE work_session SET label = $3 \
          WHERE workspace_id = $1 AND workstream_id = ANY($2) AND label <> $3",
    )
    .bind(workspace_id)
    .bind(works)
    .bind(NAME_PLACEHOLDER)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE message SET props = jsonb_set(props, '{label}', to_jsonb($3::text)) \
          WHERE workspace_id = $1 AND deleted_at IS NULL \
            AND id IN (SELECT root_message_id FROM work_session \
                        WHERE workspace_id = $1 AND workstream_id = ANY($2)) \
            AND props ->> 'kind' = 'work_session' AND props ->> 'label' <> $3",
    )
    .bind(workspace_id)
    .bind(works)
    .bind(NAME_PLACEHOLDER)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The copies nobody reads a name from: the goal of the workstream, and what asked a host to take a session up again. As in
/// [`crate::work_control::forget_words_of_message_in_tx`], only once no host has to check a signature over it.
async fn rename_copies_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    works: &[Uuid],
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE workstream SET goal = $3, updated_at = now() \
          WHERE workspace_id = $1 AND id = ANY($2) AND goal <> $3",
    )
    .bind(workspace_id)
    .bind(works)
    .bind(NAME_PLACEHOLDER)
    .execute(&mut *conn)
    .await?;
    sqlx::query(&format!(
        "UPDATE work_control c SET payload = {PAYLOAD_WITHOUT_WORDS} FROM work_session s \
          WHERE c.workspace_id = $1 AND s.workspace_id = $1 AND s.workstream_id = ANY($2) \
            AND c.session_id = s.id AND c.kind = 'spawn' \
            AND c.payload <> {PAYLOAD_WITHOUT_WORDS} AND {}",
        words_are_spent_sql()
    ))
    .bind(workspace_id)
    .bind(works)
    .execute(&mut *conn)
    .await?;
    Ok(())
}
