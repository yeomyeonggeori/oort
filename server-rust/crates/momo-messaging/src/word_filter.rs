//! 금칙어를 글에 대는 곳이에요 (ADR-0241 D8, #8175). 견주기는 [`momo_settings::word_filter`]가 하고, 여기서는 목록을 읽어
//! 본문과 카드에 보이는 말([`crate::report::card_words`])에 대요.
//!
//! 누구의 글인지에 따라 달라요. **사람의 글**은 저장하지 않고 걸린 조각을 돌려줘요: 보내기는
//! [`crate::message`]의 길목 하나가, 고치기는 [`crate::interaction`]이 물어요. **에이전트의 글**은 금칙어를 가려서
//! 저장해요: 쓰는 곳마다 [`mask_agent_line_in_tx`]를 지나요. **서버가 쓰는 줄**은 정해 둔 말이라 보지 않고, 목록을 읽을 수
//! 없는 역할(`momo_notifier`)도 있어서 읽지도 않아요. 어느 길이 어느 쪽인지는 `dm-unavailable-write-entries.json`의
//! `wordFilter`에 있고, 빠뜨리면 `dm_door`의 시험이 빨개져요.
//!
//! 걸린 글도 낱말도 로그와 감사에 적지 않아요.

use std::borrow::Cow;

use momo_db::DbError;
use momo_settings::{BlockedWords, WordFilter, MAX_BLOCKED_FRAGMENTS, MESSAGE_WORD_FILTER_SETTING};
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::message::NewMessage;
use crate::report::{card_words, rewrite_card_words};

/// 워크스페이스의 금칙어예요. 조회 하나이고, 목록이 비었으면 그 뒤로 하는 일이 없어요.
pub async fn word_filter_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<WordFilter, DbError> {
    let stored: Option<Option<Value>> =
        sqlx::query_scalar("SELECT settings -> $2::text FROM workspace WHERE id = $1")
            .bind(workspace_id)
            .bind(MESSAGE_WORD_FILTER_SETTING)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(WordFilter::from_stored(stored.flatten().as_ref()))
}

/// 사람의 글에서 걸린 조각이에요. 본문이 먼저이고 카드에 보이는 말이 뒤예요.
pub fn blocked_words(
    filter: &WordFilter,
    body: Option<&str>,
    props: &Value,
) -> Option<BlockedWords> {
    if filter.is_empty() {
        return None;
    }
    let mut found = Vec::new();
    if let Some(body) = body {
        filter.collect_fragments(body, &mut found);
    }
    if found.len() < MAX_BLOCKED_FRAGMENTS {
        for words in card_words(props) {
            filter.collect_fragments(&words, &mut found);
        }
    }
    (!found.is_empty()).then(|| BlockedWords::new(found))
}

/// 아직 글이 아닌 사람의 말(예약할 글, 카드에 함께 적는 한마디, 작업에 보내는 지시)을 저장하기 전에 물어요.
pub async fn blocked_words_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    words: &str,
) -> Result<Option<BlockedWords>, DbError> {
    let filter = word_filter_in_tx(conn, workspace_id).await?;
    Ok(blocked_words(&filter, Some(words), &Value::Null))
}

/// 이미 있는 글의 새 본문이에요. 쓴 이가 사람이면 걸린 조각이 `Err`이고, 에이전트면 가린 본문이에요. 지금 본문과 글자까지
/// 같으면 그대로 둬요: 금칙어를 더해도 있던 글은 바뀌지 않고, 쓰던 답을 닫을 때는 있는 본문을 다시 적어요.
pub(crate) async fn body_to_store_in_tx<'a>(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    author_member_id: Uuid,
    body: &'a str,
) -> Result<Result<Cow<'a, str>, BlockedWords>, DbError> {
    let filter = word_filter_in_tx(conn, workspace_id).await?;
    let Some(masked) = filter.masked(body) else {
        return Ok(Ok(Cow::Borrowed(body)));
    };
    let (by_agent, as_it_was): (bool, bool) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM member WHERE workspace_id = $1 AND id = $3 AND kind = 'agent'), \
                EXISTS (SELECT 1 FROM message WHERE id = $2 AND body = $4)",
    )
    .bind(workspace_id)
    .bind(message_id)
    .bind(author_member_id)
    .bind(body)
    .fetch_one(&mut *conn)
    .await?;
    if as_it_was {
        return Ok(Ok(Cow::Borrowed(body)));
    }
    if by_agent {
        return Ok(Ok(Cow::Owned(masked)));
    }
    let words = blocked_words(&filter, Some(body), &Value::Null);
    Ok(Err(words.unwrap_or_else(|| BlockedWords::new(Vec::new()))))
}

/// 에이전트의 글에서 금칙어를 가려요. 거절하면 같은 일을 다시 시켜 비용이 들어서, 가린 채로 저장해요.
pub async fn mask_agent_line_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    mut line: NewMessage,
) -> Result<NewMessage, DbError> {
    let filter = word_filter_in_tx(conn, workspace_id).await?;
    mask_line(&filter, &mut line);
    Ok(line)
}

/// [`mask_agent_line_in_tx`]의 순수한 반쪽이에요. 바뀐 것이 있으면 `true`예요.
pub fn mask_line(filter: &WordFilter, line: &mut NewMessage) -> bool {
    if filter.is_empty() {
        return false;
    }
    let masked = line.body.as_deref().and_then(|body| filter.masked(body));
    let in_body = masked.is_some();
    if in_body {
        line.body = masked;
    }
    mask_card(filter, &mut line.props) || in_body
}

/// 카드에 보이는 말에서 금칙어를 가려요. 바뀐 것이 있으면 `true`예요.
pub fn mask_card(filter: &WordFilter, props: &mut Value) -> bool {
    if filter.is_empty() {
        return false;
    }
    let mut changed = false;
    rewrite_card_words(props, &mut |words| {
        let masked = filter.masked(words);
        changed |= masked.is_some();
        masked
    });
    changed
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 되돌리면: 본문만 보면 카드의 말이, 카드만 보면 본문이 빠져요.
    #[test]
    fn a_persons_body_and_card_are_both_read() {
        let filter = WordFilter::new(["바보", "도둑"]);
        let caught =
            |body, props| blocked_words(&filter, body, &props).map(BlockedWords::into_words);
        assert_eq!(caught(Some("안녕"), json!({})), None);
        assert_eq!(
            caught(None, json!({"title": "도둑이야"})),
            Some(vec!["도둑".into()])
        );
        assert_eq!(
            caught(Some("바보"), json!({"summary": "도둑", "run_id": "바보"})),
            Some(vec!["바보".into(), "도둑".into()])
        );
        assert_eq!(
            caught(
                Some("안녕"),
                json!({"source": "바보", "arguments": {"title": "바보"}})
            ),
            None,
            "화면에 안 보이는 칸이에요"
        );
    }

    #[test]
    fn an_agents_line_is_masked_and_what_machines_read_is_not() {
        let filter = WordFilter::new(["도둑", "tool"]);
        let mut line = NewMessage::text(Uuid::nil(), Uuid::nil(), "월급 도둑이에요");
        line.props = json!({
            "action_type": "tool_call", "call_id": "도둑", "arguments": {"title": "도둑"},
            "action": {"id": "tool.rename", "rows": [{"label": "이름", "after": "도둑", "value": "도둑"}]},
        });
        assert!(mask_line(&filter, &mut line));
        assert_eq!(line.body.as_deref(), Some("월급 ○○이에요"));
        assert_eq!(
            line.props,
            json!({
                "action_type": "tool_call", "call_id": "도둑", "arguments": {"title": "도둑"},
                "action": {"id": "tool.rename", "rows": [{"label": "이름", "after": "○○", "value": "○○"}]},
            })
        );
        let before = line.clone();
        assert!(!mask_line(&filter, &mut line), "두 번 가려도 같아요");
        assert_eq!((line.body, line.props), (before.body, before.props));
    }
}
