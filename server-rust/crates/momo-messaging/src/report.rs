//! What a report needs to know about a message (ADR-0241 D1 · D3, #8175): may this person read it, and what does its
//! card say.

use momo_db::DbError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::channel_browse::judge_browse_person;
use crate::channel_preview::preview_channel_in_tx;
use crate::identity::{is_channel_member, WorkspaceRole};

/// A message somebody may report, as it stands now.
#[derive(Debug, Clone, PartialEq)]
pub struct ReportableMessage {
    pub channel_id: Uuid,
    pub author_member_id: Uuid,
    pub author_is_human: bool,
    /// `message.run_id`. An agent may have chosen it: see `momo_agent::entangled::AgentLine`.
    pub run_id: Option<Uuid>,
    /// `edited_at` is set.
    pub edited: bool,
    pub props: Value,
}

/// The message, if `reader_member_id` can read it now: from a seat in its channel, or in the preview of a public channel
/// they have not joined. A missing message, a deleted one and one they cannot read are the same `None`.
pub async fn reportable_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    reader_member_id: Uuid,
    reader_role: WorkspaceRole,
) -> Result<Option<ReportableMessage>, DbError> {
    /// Channel, author, whether a person wrote it, run, whether it was edited, props.
    type Line = (Uuid, Uuid, bool, Option<Uuid>, bool, Option<Value>);
    let row: Option<Line> = sqlx::query_as(
        "SELECT m.channel_id, m.author_member_id, a.kind = 'human', m.run_id, m.edited_at IS NOT NULL, m.props \
           FROM message m \
           JOIN member a ON a.workspace_id = m.workspace_id AND a.id = m.author_member_id \
          WHERE m.workspace_id = $1 AND m.id = $2 AND m.state <> 'deleted' AND m.deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((channel_id, author_member_id, author_is_human, run_id, edited, props)) = row else {
        return Ok(None);
    };
    if !is_channel_member(conn, channel_id, reader_member_id).await? {
        if judge_browse_person(Some(reader_role)).is_err() {
            return Ok(None);
        }
        let preview =
            preview_channel_in_tx(conn, workspace_id, channel_id, reader_member_id).await?;
        if !preview.is_some_and(|(_, shown)| shown.iter().any(|line| line.id == message_id)) {
            return Ok(None);
        }
    }
    Ok(Some(ReportableMessage {
        channel_id,
        author_member_id,
        author_is_human,
        run_id,
        edited,
        props: props.unwrap_or(Value::Null),
    }))
}

/// The keys whose text the clients print on a card (`packages/momo-core/src/features/timeline/*Card*.ts`, `signal.ts`,
/// `artifacts.ts`, `commandSuggest.ts`, `approvals/`), in the order a card reads. Everything else they count as "not
/// shown", and a report must not show an administrator more than the person who reported it could see.
const CARD_TEXT_KEYS: [&str; 34] = [
    "title",
    "headline",
    "name",
    "display_name",
    "displayName",
    "tool_name",
    "tool",
    "label",
    "webhook_label",
    "action_type",
    "tier",
    "summary",
    "line",
    "text",
    "content",
    "note",
    "surface",
    "before",
    "value",
    "after",
    "rationale",
    "reason",
    "decision_reason",
    "detail",
    "description",
    "prompt",
    "error",
    "repository",
    "branch",
    "patch",
    "tags",
    "url",
    "uri",
    "source_url",
];

/// Blocks that hold such keys and are not the sender's words: what a tool was called with (no card prints it), the
/// message an answer goes back to, the machines a run may start on, and who asked the team AI.
const NOT_THE_SENDERS_WORDS: [&str; 4] = [
    "arguments",
    "source_attribution",
    "host_candidates",
    "proposed_via",
];

/// The server's own words under a key a sender may also write. A client translates them.
const SERVER_WORDS: [&str; 4] = [
    "read_only",
    "workspace_write",
    "network_write",
    "workspace_action",
];

/// What the card of a message says, line by line. Empty for a message without one.
///
/// The same words must come out whenever the same card is read: a case compares its copy with the message as it is now.
pub fn card_words(props: &Value) -> Vec<String> {
    let mut words = Vec::new();
    collect_card_words(props, false, &mut words);
    words
}

fn collect_card_words(value: &Value, printed: bool, words: &mut Vec<String>) {
    match value {
        // A row carries its new value twice, as `value` and as `after`; a card prints it once.
        Value::String(text)
            if printed
                && !text.trim().is_empty()
                && !SERVER_WORDS.contains(&text.as_str())
                && words.last() != Some(text) =>
        {
            words.push(text.clone());
        }
        Value::Array(items) => {
            for item in items {
                collect_card_words(item, printed, words);
            }
        }
        Value::Object(fields) => {
            let place = |key: &str| {
                let found = CARD_TEXT_KEYS.iter().position(|text_key| *text_key == key);
                found.unwrap_or(CARD_TEXT_KEYS.len())
            };
            let mut fields: Vec<_> = fields
                .iter()
                .filter(|(key, _)| !NOT_THE_SENDERS_WORDS.contains(&key.as_str()))
                .collect();
            fields.sort_by_key(|(key, _)| (place(key), key.as_str()));
            for (key, field) in fields {
                collect_card_words(field, place(key) < CARD_TEXT_KEYS.len(), words);
            }
        }
        _ => {}
    }
}

/// 기계가 읽는 이름이 적히는 칸이에요: 이모티콘의 이름처럼 꼴을 검사받는 것과 도구의 이름이에요. 이름은 금칙어의 밖이라서
/// (ADR-0241 10절) 보지도 가리지도 않아요. 가리면 앱이 카드를 읽지 못해요.
const MACHINE_NAME_KEYS: [&str; 3] = ["name", "tool_name", "tool"];

/// 서버가 정한 값만 들어가는 칸과 그 값이에요. 앱이 이 값으로 카드를 가르고 사람에게는 옮긴 말을 보여 줘요. 같은 낱말이라도
/// 제목 같은 다른 칸에 있으면 쓴 사람의 말이에요.
const SERVER_VALUES: [(&str, &[&str]); 2] = [
    ("tier", &["read_only", "workspace_write", "network_write"]),
    (
        "action_type",
        &["workspace_action", "tool_call", "work.spawn", "question"],
    ),
];

/// 금칙어에 대 볼 말인지예요 (ADR-0241 D8, #8175). 사람의 글을 읽을 때와 에이전트의 글을 가릴 때가 같은 이 하나로 정해요.
fn is_filtered(key: &str, text: &str) -> bool {
    CARD_TEXT_KEYS.contains(&key)
        && !MACHINE_NAME_KEYS.contains(&key)
        && !SERVER_VALUES
            .iter()
            .any(|(of, values)| *of == key && values.contains(&text))
}

/// 카드에서 금칙어에 대 볼 말을 읽는 순서대로 `read`에 넘겨요.
pub(crate) fn read_filtered_words(props: &Value, read: &mut impl FnMut(&str)) {
    fn walk(value: &Value, key: &str, read: &mut impl FnMut(&str)) {
        match value {
            Value::String(text) if is_filtered(key, text) => read(text),
            Value::Array(items) => {
                for item in items {
                    walk(item, key, read);
                }
            }
            Value::Object(fields) => {
                let mut fields: Vec<_> = fields
                    .iter()
                    .filter(|(key, _)| !NOT_THE_SENDERS_WORDS.contains(&key.as_str()))
                    .collect();
                fields.sort_by_key(|(key, _)| {
                    let place = CARD_TEXT_KEYS.iter().position(|known| known == key);
                    (place.unwrap_or(CARD_TEXT_KEYS.len()), key.as_str())
                });
                for (key, field) in fields {
                    walk(field, key, read);
                }
            }
            _ => {}
        }
    }
    walk(props, "", read);
}

/// [`read_filtered_words`]가 읽는 말마다 `rewrite`가 답한 것을 도로 넣어요.
pub(crate) fn rewrite_filtered_words(
    props: &mut Value,
    rewrite: &mut impl FnMut(&str) -> Option<String>,
) {
    fn walk(value: &mut Value, key: &str, rewrite: &mut impl FnMut(&str) -> Option<String>) {
        match value {
            Value::String(text) if is_filtered(key, text) => {
                if let Some(other) = rewrite(text) {
                    *text = other;
                }
            }
            Value::Array(items) => {
                for item in items.iter_mut() {
                    walk(item, key, rewrite);
                }
                // 꼬리표는 서로 달라야 앱이 카드를 읽어요. 가려서 같아진 것은 하나만 둬요.
                if key == "tags" {
                    let mut known = std::collections::HashSet::new();
                    items.retain(|tag| known.insert(tag.to_string()));
                }
            }
            Value::Object(fields) => {
                for (key, field) in fields.iter_mut() {
                    if !NOT_THE_SENDERS_WORDS.contains(&key.as_str()) {
                        walk(field, key, rewrite);
                    }
                }
            }
            _ => {}
        }
    }
    walk(props, "", rewrite);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn words(props: Value) -> Vec<String> {
        card_words(&props)
    }

    /// Revert: drop a key from `CARD_TEXT_KEYS` and the card that prints it loses its words in the copy.
    #[test]
    fn every_family_of_cards_gives_up_what_it_prints_in_the_order_it_reads() {
        assert_eq!(
            words(json!({
                "name": "search_docs", "call_id": "c-1", "label": "사내 문서", "error": "못 찾았어요",
                "arguments": {"query": "비밀번호", "label": "안 보이는 말"},
            })),
            ["search_docs", "사내 문서", "못 찾았어요"],
            "a tool card prints its name, its label and its error, and never what the tool was called with"
        );
        assert_eq!(
            words(json!({
                "approval_id": "7b1f8f54-2f5e-4f0c-9d8e-0a4a3b6d5c11",
                "action_type": "workspace_action",
                "action": {
                    "id": "channel.rename", "title": "채널 이름 바꾸기", "rationale": "그 이름이 웃겨서요",
                    "rows": [{"label": "이름", "after": "새 이름", "before": "옛 이름", "value": "새 이름"}],
                },
                "summary": "이름을 바꿔요",
                "result": {"status": "executed", "line": "바꿨어요"},
                "proposed_via": {"requester_name": "부탁한 사람", "label": "부탁한 사람"},
            })),
            [
                "이름을 바꿔요",
                "채널 이름 바꾸기",
                "그 이름이 웃겨서요",
                "이름",
                "옛 이름",
                "새 이름",
                "바꿨어요"
            ],
            "an approval card prints its rows, its reason and its result, and not who asked for it"
        );
        assert_eq!(
            words(json!({
                "kind": "completion_report", "title": "끝", "summary": "다 했어요",
                "actions": [{"text": "고쳤어요", "note": "깨져서요"}],
                "gates": [{"surface": "웹", "checks": [{"label": "시험", "outcome": "pass", "detail": "3개"}]}],
            })),
            [
                "끝",
                "다 했어요",
                "고쳤어요",
                "깨져서요",
                "웹",
                "시험",
                "3개"
            ]
        );
        assert_eq!(
            words(
                json!({"signal": {"label": "배포", "title": "실패", "source_url": "https://ci.example/1"}})
            ),
            ["실패", "배포", "https://ci.example/1"]
        );
    }

    /// Revert: collect every string and the server's bookkeeping under a plain answer turns up as "words".
    #[test]
    fn a_plain_answer_has_no_card_words() {
        assert!(words(json!({
            "source": "agent_worker.final_text.v0",
            "schema": "momo.agent_gateway.timeline.v0",
            "status": "succeeded",
            "run_id": "7b1f8f54-2f5e-4f0c-9d8e-0a4a3b6d5c11",
            "author_member_id": "7b1f8f54-2f5e-4f0c-9d8e-0a4a3b6d5c12",
            "source_attribution": {"kind": "message", "excerpt": "부탁한 글", "text": "부탁한 글"},
            "momo.stream": {"rev": 4, "streaming": false},
            "usage": {"model": "some-model"},
            "mention_member_ids": ["7b1f8f54-2f5e-4f0c-9d8e-0a4a3b6d5c13"],
            "tier": "read_only",
        }))
        .is_empty());
        assert!(words(Value::Null).is_empty());
        assert!(words(json!({"title": "  "})).is_empty());
    }

    /// 되돌리면: 읽는 쪽과 가리는 쪽이 칸 하나라도 다르게 보면, 보이는데 안 걸리는 말이 생겨요.
    #[test]
    fn what_is_masked_is_what_is_read() {
        let mut card = json!({
            "title": "제목", "run_id": "번호", "arguments": {"title": "안 보여요"}, "tier": "read_only", "name": "search_docs",
            "proposed_via": {"label": "부탁한 사람"}, "gates": [{"surface": "웹", "checks": [{"detail": "3개", "outcome": "pass"}]}],
            "tags": ["하나", "둘"], "action": {"rows": [{"before": "옛", "after": "새"}]}, "tool_name": "x", "action_type": "question",
        });
        let read = |card: &Value| {
            let mut read = std::collections::BTreeSet::new();
            read_filtered_words(card, &mut |text| {
                read.insert(text.to_string());
            });
            read
        };
        let before = read(&card);
        assert_eq!(
            before,
            ["3개", "둘", "새", "옛", "웹", "제목", "하나"]
                .map(String::from)
                .into()
        );
        let mut given = std::collections::BTreeSet::new();
        rewrite_filtered_words(&mut card, &mut |text| {
            given.insert(text.to_string());
            Some(format!("{text}!"))
        });
        assert_eq!(given, before);
        assert_eq!(
            read(&card),
            before.iter().map(|text| format!("{text}!")).collect()
        );
        assert_eq!(card["arguments"]["title"], "안 보여요");
    }

    /// 되돌리면: 서버가 정한 값을 어느 칸에서나 빼면, 제목이 마침 그 값인 글이 안 걸려요.
    #[test]
    fn a_value_of_the_server_is_one_in_its_own_place_only() {
        for (key, values) in SERVER_VALUES {
            for value in values {
                let mut read = Vec::new();
                let card = json!({key: value, "title": value, "rows": [{"value": value}]});
                read_filtered_words(&card, &mut |text| read.push(text.to_string()));
                assert_eq!(read, [*value, *value], "{key}: {value}");
            }
        }
    }

    /// The server's words are left out by what they say, not by their key: an agent may write anything under `tier`, and
    /// the client prints what it does not know.
    #[test]
    fn a_word_the_client_would_print_raw_is_kept() {
        assert_eq!(words(json!({"tier": "나쁜 말"})), ["나쁜 말"]);
    }
}
