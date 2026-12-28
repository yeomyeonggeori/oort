//! #8092 — the context window of a job, as it is now.
//!
//! A job is queued with a window of its room's recent messages ([`crate::agent_context_window_for_member_in_tx`]), and
//! then it may wait. Whoever hands the job out brings that window up to date, as the last thing before it leaves:
//!
//! * a message that was deleted is not in it, and nothing says that there was one;
//! * a message that was edited has the words it has now, projected as they are when a window is built
//!   ([`context_message_body`]);
//! * a message the agent may not see now is not in it: the agent has to sit in the room, and in a conversation of several
//!   people it sees what was said since it was let in (`dm_agent_message_visible`, the rule the window was built with);
//! * the order and every other field stay, and no message is added.
//!
//! What holds a window to a read tier, or to the thread of a signal, is the caller's and comes before. The ways a job
//! leaves the server are listed in `momo-server`'s `tests/unit_suite/recent_context_doors.rs`.

use std::collections::HashMap;

use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use serde_json::Value;
use uuid::Uuid;

use crate::context_message_body;

/// One message of a context window, in the shape its reader holds it in.
pub trait ContextEntry {
    fn message_id(&self) -> Option<Uuid>;
    fn set_body(&mut self, body: String);
}

/// The shape a job carries (`recent_messages`).
impl ContextEntry for Value {
    fn message_id(&self) -> Option<Uuid> {
        Uuid::parse_str(self.get("message_id")?.as_str()?).ok()
    }

    fn set_body(&mut self, body: String) {
        self["body"] = Value::String(body);
    }
}

/// Bring `windows` up to date for `agent_member_id`, however many there are, with one statement. An entry that names no
/// message goes too: nothing can be said about it.
pub async fn refresh_context_windows_in_tx<E: ContextEntry>(
    conn: &mut PgConnection,
    agent_member_id: Uuid,
    windows: Vec<&mut Vec<E>>,
) -> Result<(), DbError> {
    let mut ids: Vec<Uuid> = windows
        .iter()
        .flat_map(|window| window.iter())
        .filter_map(ContextEntry::message_id)
        .collect();
    ids.sort_unstable();
    ids.dedup();
    let mut bodies: HashMap<Uuid, String> = HashMap::with_capacity(ids.len());
    if !ids.is_empty() {
        // The workspace is named because our worker's role reads past the tenant policy.
        let rows = sqlx::query(
            "SELECT m.id, m.type::text AS message_type, m.body, m.props \
               FROM message m \
              WHERE m.workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid \
                AND m.id = ANY($1) \
                AND m.state <> 'deleted' AND m.deleted_at IS NULL \
                AND EXISTS (SELECT 1 FROM membership ms \
                             WHERE ms.workspace_id = m.workspace_id AND ms.channel_id = m.channel_id \
                               AND ms.member_id = $2 AND ms.left_at IS NULL) \
                AND dm_agent_message_visible(m.workspace_id, m.channel_id, $2, m.id, m.created_at, m.seq)",
        )
        .bind(&ids)
        .bind(agent_member_id)
        .fetch_all(&mut *conn)
        .await?;
        for row in &rows {
            let message_type: String = row.try_get("message_type")?;
            let body: Option<String> = row.try_get("body")?;
            let props: Value = row.try_get("props")?;
            bodies.insert(
                row.try_get("id")?,
                context_message_body(&message_type, body.as_deref(), &props),
            );
        }
    }
    for window in windows {
        window.retain_mut(|entry| {
            let body = entry.message_id().and_then(|id| bodies.get(&id));
            if let Some(body) = body {
                entry.set_body(body.clone());
            }
            body.is_some()
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_entry_is_read_by_the_id_a_window_is_built_with_and_only_its_words_change() {
        let id = Uuid::from_u128(0xabc);
        let mut entry = json!({
            "message_id": id.to_string().to_uppercase(),
            "seq": 7,
            "author_display": "somebody",
            "body": "before",
        });
        assert_eq!(entry.message_id(), Some(id));
        entry.set_body("now".to_string());
        assert_eq!(
            entry,
            json!({
                "message_id": id.to_string().to_uppercase(),
                "seq": 7,
                "author_display": "somebody",
                "body": "now",
            })
        );
        for unnamed in [
            json!({}),
            json!({"message_id": 7}),
            json!("a line"),
            json!(null),
        ] {
            assert_eq!(unnamed.message_id(), None, "{unnamed}");
        }
    }
}
