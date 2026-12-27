//! What is left of `message.props` when a message is deleted, by its author or from the reports desk (ADR-0241 D7 ①, #8175;
//! deleting an account keeps the same list, ADR-0242).
//!
//! A card keeps its words in `props`, and so does a real approval card, whose words an agent wrote. "What the server
//! writes" is therefore not the line. The list is closed, and a value stays only in the shape the server gives it: an id, a
//! list of ids, or one of its fixed words. On it is what the server still reads from a message that is gone:
//!
//! | key | read by |
//! |---|---|
//! | `mention_member_ids` | whether an agent may read the thread it was called in, and who follows a thread |
//! | `kind` | a huddle's record stays the server's own; a repeated group creation finds its invitations again |
//! | `source`, `subscription_notice`, `reason`, `scripted.key`, `notice_for_member_id`, `notice_thread_key` | a notice is not posted a second time |
//! | `welcome_kind` | nobody is welcomed twice |

use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::server_mark::is_server_provenance_entry;

/// The kinds of this crate's own lines. A person can write any other word there.
const KINDS: [&str; 6] = [
    crate::huddle::HUDDLE_RECORD_KIND,
    crate::dm::DM_SYSTEM_KIND_GROUP_CREATED,
    crate::dm::DM_SYSTEM_KIND_MEMBER_LEFT,
    crate::dm::DM_SYSTEM_KIND_RENAMED,
    crate::dm::DM_SYSTEM_KIND_AGENT_INVITED,
    crate::dm::DM_SYSTEM_KIND_AGENT_MEMBERSHIP,
];

/// One of the server's fixed words and never a sentence.
fn is_fixed_word(word: &str) -> bool {
    (1..=64).contains(&word.len())
        && word.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-' | b'.')
        })
}

fn is_id(text: &str) -> bool {
    Uuid::parse_str(text).is_ok()
}

pub fn kept_props(props: &Value) -> Value {
    let text = |key: &str| props.get(key).and_then(Value::as_str);
    let mut kept = Map::new();
    if let Some(kind) = text("kind").filter(|kind| KINDS.contains(kind)) {
        kept.insert("kind".into(), json!(kind));
    }
    if let Some(ids) = props.get("mention_member_ids").and_then(Value::as_array) {
        if ids.iter().all(|id| id.as_str().is_some_and(is_id)) {
            kept.insert("mention_member_ids".into(), json!(ids));
        }
    }
    // The REST route takes a `source` of the server's out of whatever a sender writes, so the words beside one are the
    // server's too.
    let source = text("source")
        .filter(|source| is_server_provenance_entry("source", source) && is_fixed_word(source));
    if let Some(source) = source {
        kept.insert("source".into(), json!(source));
        for key in ["subscription_notice", "reason", "welcome_kind"] {
            if let Some(word) = text(key).filter(|word| is_fixed_word(word)) {
                kept.insert(key.into(), json!(word));
            }
        }
        for key in ["notice_for_member_id", "notice_thread_key"] {
            if let Some(id) = text(key).filter(|id| is_id(id)) {
                kept.insert(key.into(), json!(id));
            }
        }
        let line = props.pointer("/scripted/key").and_then(Value::as_str);
        if let Some(line) = line.filter(|line| is_fixed_word(line)) {
            kept.insert("scripted".into(), json!({ "key": line }));
        }
    }
    Value::Object(kept)
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORDS: &str = "words somebody wrote";

    /// Revert: keep every key the server writes, and the words of an approval card stay on the message that was deleted.
    #[test]
    fn no_card_keeps_a_word() {
        for card in [
            json!({"kind": "completion_report", "title": WORDS, "summary": WORDS, "bullets": [WORDS]}),
            json!({"approval_id": Uuid::nil(), "action": {"id": "channel.create", "rows": [{"label": "이름", "value": WORDS}]}, "summary": WORDS}),
            json!({"tool_name": WORDS, "arguments": {"text": WORDS}, "output": WORDS}),
            json!({"momo.stream": {"streaming": true, "rev": 3}, "momo.instruction": WORDS, "signal": {"title": WORDS}}),
            json!({"any": WORDS, "words_somebody_wrote": "x"}),
            json!(null),
            json!([WORDS]),
        ] {
            assert_eq!(kept_props(&card), json!({}), "{card}");
        }
    }

    /// Revert: look at the key alone, and a sender puts the sentence under a key that stays.
    #[test]
    fn a_key_that_stays_keeps_its_value_only_in_the_shape_of_the_server() {
        let forged = json!({
            "kind": "words_somebody_wrote",
            "mention_member_ids": [Uuid::nil(), WORDS],
            "source": "prime",
            "reason": "words_somebody_wrote",
            "welcome_kind": "opener",
            "notice_thread_key": Uuid::nil(),
            "scripted": {"key": "words"},
        });
        assert_eq!(kept_props(&forged), json!({}));
        let notice = json!({
            "source": "server.words somebody wrote",
            "subscription_notice": "non_owner",
        });
        assert_eq!(kept_props(&notice), json!({}));
        let notice = json!({
            "source": "server.subscription_agent.notice.v1",
            "subscription_notice": WORDS,
            "reason": WORDS,
            "notice_for_member_id": WORDS,
            "scripted": {"key": WORDS, "place": WORDS},
        });
        assert_eq!(
            kept_props(&notice),
            json!({"source": "server.subscription_agent.notice.v1"})
        );
    }

    /// Revert: empty `props` altogether, and a deleted notice is posted again, a deleted huddle line can be edited by
    /// whoever started the call, and an agent loses the thread it was called in.
    #[test]
    fn what_the_server_reads_from_a_deleted_message_stays() {
        let id = Uuid::from_u128(7);
        let notice = json!({
            "source": "server.subscription_agent.notice.v1",
            "subscription_notice": "non_owner",
            "notice_for_member_id": id,
            "notice_thread_key": id,
            "owner_name": WORDS,
        });
        assert_eq!(
            kept_props(&notice),
            json!({
                "source": "server.subscription_agent.notice.v1",
                "subscription_notice": "non_owner",
                "notice_for_member_id": id,
                "notice_thread_key": id,
            })
        );
        let welcome = json!({"source": "agent_worker.welcome.v0", "welcome_kind": "provider-required", "scripted": {"key": "a1", "name": WORDS}});
        assert_eq!(
            kept_props(&welcome),
            json!({"source": "agent_worker.welcome.v0", "welcome_kind": "provider-required", "scripted": {"key": "a1"}})
        );
        let record = json!({"kind": "huddle", "state": "ended", "participant_ids": [id]});
        assert_eq!(kept_props(&record), json!({"kind": "huddle"}));
        let call = json!({"mention_member_ids": [id], "apps": [WORDS]});
        assert_eq!(kept_props(&call), json!({"mention_member_ids": [id]}));
    }
}
