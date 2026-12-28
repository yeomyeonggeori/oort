//! What the server copied out of a message into the tables of this crate, and how it is blanked when the message is taken
//! down (ADR-0241 D7 ④ · ADR-0242 D8, #8175).
//!
//! | copy | where | what stays |
//! |---|---|---|
//! | the call | `agent_run.input` of every run the message called: `prompt` and `source.excerpt` | the ids, the routing |
//! | the answer | `agent_run.output.body` and what `error` says, of the run that answered with the message | `error.code`, the stages, the artifacts |
//! | the card | `approval.payload`, when the message is the approval's card | [`kept_payload`] |
//!
//! **This module only blanks.** Whoever calls it ends first what would write the words again
//! (`routes::message_delete` in momo-server): a run that goes on reports its answer once more, and an approval that is
//! still open queues its job with nothing in it.

use momo_db::DbError;
use serde_json::{json, Map, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::actions::{action_by_id, SECRET_CLAIM_PAYLOAD_KEY};
use crate::in_place_grant::APPROVAL_ORIGIN_SERVER_IN_PLACE;
use crate::initiative::APPROVAL_ORIGIN_AGENT_INITIATED;

/// A run that has to do with a message, locked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunOfMessage {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
    /// The message called it.
    pub called: bool,
    /// It has a card there that waits for a person.
    pub waits: bool,
    /// The message is its answer, or an answer that is still growing. A line it posted on the way is not. Nor is a line of
    /// somebody else under its number: whoever posts picks `client_msg_id`, and only the agent of a run answers it.
    pub writes: bool,
}

/// Every run that has to do with a message, locked in the order of their ids. Runs come before approvals and before the
/// message itself in the lock order, so this is the first thing a delete does.
pub async fn lock_runs_of_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<Vec<RunOfMessage>, DbError> {
    let rows = sqlx::query(
        "SELECT r.id, r.channel_id, r.agent_member_id, \
                r.trigger_message_id IS NOT DISTINCT FROM $2 AS called, \
                EXISTS (SELECT 1 FROM approval a \
                         WHERE a.workspace_id = $1 AND a.run_id = r.id AND a.request_message_id = $2 \
                           AND a.status = 'pending') AS waits, \
                EXISTS (SELECT 1 FROM message m \
                         WHERE m.workspace_id = $1 AND m.id = $2 \
                           AND ((m.client_msg_id = r.id AND m.author_member_id = r.agent_member_id) \
                                OR (m.run_id = r.id \
                                    AND ((m.props -> 'momo.stream' ->> 'streaming') = 'true' \
                                         OR (m.props -> 'momo.stream' ->> 'provisional') = 'true')))) AS writes \
           FROM agent_run r \
          WHERE r.workspace_id = $1 \
            AND r.id IN (SELECT c.id FROM agent_run c WHERE c.trigger_message_id = $2 \
                         UNION ALL \
                         SELECT a.run_id FROM approval a WHERE a.request_message_id = $2 \
                         UNION ALL \
                         SELECT unnest(ARRAY[m.run_id, m.client_msg_id]) FROM message m WHERE m.id = $2) \
          ORDER BY r.id \
            FOR UPDATE OF r",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(RunOfMessage {
                id: row.try_get("id")?,
                channel_id: row.try_get("channel_id")?,
                agent_member_id: row.try_get("agent_member_id")?,
                called: row.try_get("called")?,
                waits: row.try_get("waits")?,
                writes: row.try_get("writes")?,
            })
        })
        .collect::<Result<_, sqlx::Error>>()
        .map_err(DbError::from)
}

/// The open approvals whose card this message is, locked.
pub async fn lock_open_cards_of_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT id FROM approval \
          WHERE workspace_id = $1 AND request_message_id = $2 AND status = 'pending' \
          ORDER BY id FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await?)
}

/// Blank the three copies. The runs and the approvals are locked by the caller or by the statements here, in that order.
pub async fn blank_copies_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE agent_run SET input = (input - 'prompt') #- '{source,excerpt}' \
          WHERE workspace_id = $1 AND trigger_message_id = $2 \
            AND (jsonb_exists(input, 'prompt') OR input #> '{source,excerpt}' IS NOT NULL)",
    )
    .bind(workspace_id)
    .bind(message_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE agent_run r \
            SET output = r.output - 'body', \
                error = CASE WHEN r.error IS NOT NULL \
                             THEN jsonb_strip_nulls(jsonb_build_object('code', r.error -> 'code')) END \
           FROM message m \
          WHERE m.workspace_id = $1 AND m.id = $2 \
            AND r.workspace_id = $1 AND r.id IN (m.run_id, m.client_msg_id) \
            AND lower(r.output ->> 'message_id') = m.id::text",
    )
    .bind(workspace_id)
    .bind(message_id)
    .execute(&mut *conn)
    .await?;
    let cards: Vec<(Uuid, Value)> = sqlx::query_as(
        "SELECT id, payload FROM approval WHERE workspace_id = $1 AND request_message_id = $2 \
          ORDER BY id FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await?;
    for (approval_id, payload) in cards {
        sqlx::query("UPDATE approval SET payload = $3 WHERE workspace_id = $1 AND id = $2")
            .bind(workspace_id)
            .bind(approval_id)
            .bind(kept_payload(&payload))
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// Did something new come out of the message since [`lock_runs_of_message_in_tx`]? Asked with the message locked. A run
/// cannot be made for a message without a lock on it (the foreign key), so whatever is not there now is not coming.
pub async fn something_new_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM agent_run r \
                         WHERE r.workspace_id = $1 AND r.trigger_message_id = $2 \
                           AND (r.status IN ('queued', 'running', 'awaiting_approval', 'paused') \
                                OR jsonb_exists(r.input, 'prompt') \
                                OR r.input #> '{source,excerpt}' IS NOT NULL)) \
             OR EXISTS (SELECT 1 FROM approval a \
                         WHERE a.workspace_id = $1 AND a.request_message_id = $2 AND a.status = 'pending')",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// `payload.origin` as the server writes it. Two of them keep a card from whoever is not in its room, and the approval
/// itself is not deleted with its card.
const ORIGINS: [&str; 4] = [
    APPROVAL_ORIGIN_SERVER_IN_PLACE,
    APPROVAL_ORIGIN_AGENT_INITIATED,
    "dm_agent_admission",
    "work_item_question",
];

/// What stays of `approval.payload` once its card is taken down: the ids and fixed words that the server wrote and still
/// reads. They say who may see the approval, whose answer it takes and whether its secret was fetched. Everything else is
/// what an agent proposed, or what was drawn from it. A value stays only in the shape the server gives it.
pub fn kept_payload(payload: &Value) -> Value {
    let id_at = |path: &str| {
        payload
            .pointer(path)
            .filter(|value| value.as_str().is_some_and(is_id))
            .cloned()
    };
    let mut kept = Map::new();
    if let Some(origin) = payload.get("origin").and_then(Value::as_str) {
        if ORIGINS.contains(&origin) {
            kept.insert("origin".into(), json!(origin));
        }
    }
    for key in [
        "proposed_by",
        "requested_for",
        "trigger_message_id",
        "dm_admission_id",
    ] {
        if let Some(id) = id_at(&format!("/{key}")) {
            kept.insert(key.into(), id);
        }
    }
    // Where a request to let an agent into a DM was raised (`momo_messaging::DM_ADMISSION_RAISED_IN_KEY`, ADR-0217 증보 2,
    // #8126): one fixed word.
    if payload.get("raised_in") == Some(&json!("conversation")) {
        kept.insert("raised_in".into(), json!("conversation"));
    }
    if let Some(connection) = id_at("/initiative/connection_id") {
        kept.insert("initiative".into(), json!({ "connection_id": connection }));
    }
    if payload.pointer("/via_ai/source") == Some(&json!("team_ai")) {
        let mut via = Map::from_iter([("source".to_string(), json!("team_ai"))]);
        if let Some(requester) = id_at("/via_ai/requester_id") {
            via.insert("requester_id".into(), requester);
        }
        kept.insert("via_ai".into(), Value::Object(via));
    }

    let mut action = Map::new();
    let action_id = payload.pointer("/action/id").and_then(Value::as_str);
    if let Some(id) = action_id.filter(|id| action_by_id(id).is_some()) {
        action.insert("id".into(), json!(id));
    }
    if let Some(pins) = payload.pointer("/action/pins").and_then(Value::as_object) {
        let pins: Map<String, Value> = pins
            .iter()
            .filter(|(key, value)| PINS.contains(&key.as_str()) && holds_only_ids(value))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        if !pins.is_empty() {
            action.insert("pins".into(), Value::Object(pins));
        }
    }
    if !action.is_empty() {
        kept.insert("action".into(), Value::Object(action));
    }

    if let Some(claim) = payload.get(SECRET_CLAIM_PAYLOAD_KEY) {
        let mut marks = Map::new();
        if let Some(allowed) = claim.get("allowed").filter(|value| value.is_boolean()) {
            marks.insert("allowed".into(), allowed.clone());
        }
        for key in ["deadlineMs", "claimedAtMs"] {
            if let Some(at) = claim
                .get(key)
                .filter(|value| value.is_i64() || value.is_u64())
            {
                marks.insert(key.into(), at.clone());
            }
        }
        if !marks.is_empty() {
            kept.insert(SECRET_CLAIM_PAYLOAD_KEY.into(), Value::Object(marks));
        }
    }
    Value::Object(kept)
}

/// The pins that name who decides, whom it is about and where.
const PINS: [&str; 6] = [
    "target",
    "subject",
    "channels",
    "message",
    "connection",
    "hostedConnection",
];

fn is_id(text: &str) -> bool {
    Uuid::parse_str(text).is_ok()
}

fn holds_only_ids(value: &Value) -> bool {
    match value {
        Value::String(text) => is_id(text),
        Value::Array(items) => items.iter().all(|item| item.as_str().is_some_and(is_id)),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::actions::{ACTION_CHANNEL_CREATE, ACTION_HOSTED_CHANNELS_GRANT};

    const WORDS: &str = "words an agent wrote";

    /// Revert: keep the payload, and the approval list still says what the deleted card asked for.
    #[test]
    fn no_proposal_keeps_a_word() {
        let id = Uuid::from_u128(5).to_string();
        for payload in [
            json!({"tool_call": {"id": "call_1", "name": "work.spawn", "arguments": WORDS}, "resume_model": WORDS, "prompt": WORDS}),
            json!({"question": WORDS, "options": [WORDS], "origin": WORDS, "raised_in": WORDS}),
            json!({"action": {"id": WORDS, "args": {"name": WORDS}, "rationale": WORDS, "pins": {"name": id, "target": WORDS, "channels": [id, WORDS]}}}),
            json!({"origin": "words_an_agent_wrote", "proposed_by": WORDS, "via_ai": {"source": WORDS, "tools": [WORDS]}, "initiative": {"key": "channel.create:words"}}),
            json!(null),
            json!(WORDS),
        ] {
            assert_eq!(kept_payload(&payload), json!({}), "{payload}");
        }
        let proposal = json!({
            "action": {"id": ACTION_CHANNEL_CREATE, "args": {"name": WORDS}, "rationale": WORDS, "expression": {"drafts": [WORDS]}, "pins": {"message": id, "sha256": WORDS}},
            "origin": APPROVAL_ORIGIN_AGENT_INITIATED,
            "initiative": {"key": "channel.create:words", "connection_id": id},
            "via_ai": {"source": "team_ai", "requester_id": id, "model": WORDS},
            "proposed_by": id,
            "secretClaim": {"allowed": true, "deadlineMs": 12, "claimedAtMs": 9, "note": WORDS},
        });
        assert_eq!(
            kept_payload(&proposal),
            json!({
                "action": {"id": ACTION_CHANNEL_CREATE, "pins": {"message": id}},
                "origin": APPROVAL_ORIGIN_AGENT_INITIATED,
                "initiative": {"connection_id": id},
                "via_ai": {"source": "team_ai", "requester_id": id},
                "proposed_by": id,
                "secretClaim": {"allowed": true, "deadlineMs": 12, "claimedAtMs": 9},
            })
        );
    }

    /// Revert: empty the payload altogether, and a card that was hidden from whoever is not in the room is there for them.
    #[test]
    fn what_hides_a_card_from_outsiders_stays() {
        let id = Uuid::from_u128(6);
        let granted = crate::in_place_grant::in_place_grant_payload(id, id, id, id, WORDS, id);
        let kept = kept_payload(&granted);
        assert!(crate::in_place_grant::is_in_place_grant(&kept));
        assert_eq!(kept["action"]["id"], json!(ACTION_HOSTED_CHANNELS_GRANT));
        assert_eq!(kept["action"]["pins"], granted["action"]["pins"]);
        assert!(!kept.to_string().contains("words"), "{kept}");
        let seat = json!({
            "origin": "dm_agent_admission", "dm_admission_id": id,
            (momo_messaging::DM_ADMISSION_RAISED_IN_KEY): momo_messaging::DM_ADMISSION_RAISED_IN_CONVERSATION,
            "action": {"id": crate::actions::ACTION_DM_AGENT_ADMIT, "args": {}, "rationale": null, "pins": {"target": id}},
        });
        assert_eq!(
            kept_payload(&seat),
            json!({
                "origin": "dm_agent_admission", "dm_admission_id": id, "raised_in": "conversation",
                "action": {"id": crate::actions::ACTION_DM_AGENT_ADMIT, "pins": {"target": id}},
            })
        );
    }
}
