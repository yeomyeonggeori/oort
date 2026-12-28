//! A direct message with at most two people in it (ADR-0148 · ADR-0217 증보 2026-12-28, #8097): the one definition, asked
//! by every rule that takes such a conversation for one place, where an agent's lines stand among the people's.
//!
//! Asked apart, the rules would drift: the answer would stand in the conversation while the next message woke nobody, or
//! the check would stay beside an answer that is already there. It lives here, like [`crate::guest`], because the crates
//! that ask it do not depend on each other: where an answer goes (`momo-agent`), whether it stands for the check
//! (`momo-messaging`), and whom a message wakes (`momo-server`).
//!
//! How many **people** sit there, and not whether it is a 1:1. A `dm_key` of `group:` or `admitted:` says how the
//! conversation came to be and stays on one of any size, so neither mark is asked.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::DbError;

/// The most people such a conversation holds. Agents are not counted.
pub const PEOPLE: i64 = 2;

/// Is a conversation where `seated` people sit such a one? `None` (not a direct message, or nobody could count) is no.
pub fn holds(seated: Option<i64>) -> bool {
    seated.is_some_and(|people| people <= PEOPLE)
}

/// The people who sit in a channel now, as a sub-select of the statement around it. `workspace` and `channel` are that
/// statement's own expressions, never a value.
pub fn seated_people_sql(workspace: &str, channel: &str) -> String {
    format!(
        "(SELECT count(*) FROM membership seat \
            JOIN member person ON person.workspace_id = seat.workspace_id AND person.id = seat.member_id \
           WHERE seat.workspace_id = {workspace} AND seat.channel_id = {channel} AND seat.left_at IS NULL \
             AND person.kind = 'human' AND person.status = 'active' AND person.deleted_at IS NULL)"
    )
}

/// Is `channel_id` a direct message with at most two people, and still open?
pub async fn is_open_small_dm_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<bool, DbError> {
    let seated: Option<i64> = sqlx::query_scalar(&format!(
        "SELECT {} FROM channel c \
          WHERE c.workspace_id = $1 AND c.id = $2 AND c.kind = 'dm' AND c.archived_at IS NULL",
        seated_people_sql("c.workspace_id", "c.id")
    ))
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(holds(seated))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_people_are_the_most_and_an_unknown_number_is_too_many() {
        assert!([0, 1, 2].map(Some).into_iter().all(holds));
        assert!(!holds(Some(3)));
        assert!(!holds(None));
    }
}
