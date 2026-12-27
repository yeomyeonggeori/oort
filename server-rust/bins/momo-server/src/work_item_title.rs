//! The title of a work item that came out of a call (#8071, ADR-0222 증보 2026-12-22 K2).
//!
//! The **server** takes it from the message that called the agent (or from the title a person typed on
//! 「맡기기」); an agent never chooses it. Three rules live here:
//!
//! * [`title_from`] — the first line that still says something once mentions, channel and message
//!   placeholders, addresses, invites and markup are gone, at most [`TITLE_CHARS`] characters, without
//!   any character a title may not hold. Nothing left → the caller stores the fixed word.
//! * [`retitle_edited_in_tx`] / [`retitle_removed_in_tx`] — the message is edited or deleted, and the
//!   title goes with it **in the same transaction**, whatever the item's state is (a closed item too:
//!   the 409 a person's own edit of a closed item gets is not inherited). Once a person set the title
//!   neither touches it: that edit cleared `title_message_id`, which is what both look the item up by.

use std::borrow::Cow;

use momo_db::sqlx;
use momo_db::{DbError, PgConnection};
use momo_wire::invite_link::{mask_links, PLACEHOLDER};
use unicode_properties::{GeneralCategory, UnicodeGeneralCategory as _};
use uuid::Uuid;

use crate::routes::work_items::{emit_work_item_changed_frame_in_tx, TITLE_PLACEHOLDER};

/// K2-1 **[추정]**: 80 characters of the first line.
pub const TITLE_CHARS: usize = 80;

/// `work_item.title_source` values this module writes.
pub const SOURCE_MESSAGE: &str = "message";
pub const SOURCE_REQUEST: &str = "request";
pub const SOURCE_BLANK: &str = "blank";
pub const SOURCE_REMOVED: &str = "removed";

fn is_dropped(c: char) -> bool {
    momo_wire::report_text::is_unsafe_char(c) || c.general_category() == GeneralCategory::Format
}

fn is_name_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '.')
}

/// Take `marker` (`@` or `#`) and the name after it off the front of `rest`. `names` are the spellings
/// that hold spaces (a display name) and are tried first after an `@`, longest first. `#142` is a
/// number, not a channel, and stays.
fn placeholder_len(rest: &str, names: &[String]) -> Option<usize> {
    let marker = rest.chars().next().filter(|c| matches!(c, '@' | '#'))?;
    let after = &rest[marker.len_utf8()..];
    for name in names.iter().filter(|_| marker == '@') {
        if let Some(tail) = strip_prefix_ignoring_case(after, name) {
            if !tail.chars().next().is_some_and(is_name_char) {
                return Some(rest.len() - tail.len());
            }
        }
    }
    let len: usize = after
        .chars()
        .take_while(|c| is_name_char(*c))
        .map(char::len_utf8)
        .sum();
    let word = &after[..len];
    if word.is_empty() || (marker == '#' && word.chars().all(|c| c.is_ascii_digit())) {
        return None;
    }
    Some(marker.len_utf8() + len)
}

fn strip_prefix_ignoring_case<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let mut rest = text.chars();
    for expected in prefix.chars() {
        let found = rest.next()?;
        if found != expected && !found.to_lowercase().eq(expected.to_lowercase()) {
            return None;
        }
    }
    Some(rest.as_str())
}

/// The length of an address at the front of `rest`: `scheme://…` or `www.…`, up to white space or a
/// closing bracket.
fn address_len(rest: &str) -> Option<usize> {
    let scheme: usize = rest
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
        .count();
    let is_address = (scheme > 0
        && rest.as_bytes()[0].is_ascii_alphabetic()
        && rest[scheme..].starts_with("://"))
        || rest
            .get(..4)
            .is_some_and(|head| head.eq_ignore_ascii_case("www."));
    is_address.then(|| {
        rest.char_indices()
            .find(|(_, c)| c.is_whitespace() || matches!(c, ')' | '>' | ']' | '"'))
            .map_or(rest.len(), |(at, _)| at)
    })
}

/// One line without its placeholders, addresses and markup.
fn cleaned_line(line: &str, names: &[String]) -> String {
    let mut out = String::with_capacity(line.len());
    // Block markup at the head of the line: quote marks, a heading, a list mark, a task box.
    let mut rest = line.trim_start();
    loop {
        let next = rest
            .strip_prefix('>')
            .or_else(|| {
                let bare = rest.trim_start_matches('#');
                (bare.len() < rest.len() && bare.starts_with(' ')).then_some(bare)
            })
            .or_else(|| ["- ", "* ", "+ "].iter().find_map(|m| rest.strip_prefix(m)))
            .or_else(|| {
                ["[ ] ", "[x] ", "[X] "]
                    .iter()
                    .find_map(|m| rest.strip_prefix(m))
            });
        match next {
            Some(tail) => rest = tail.trim_start(),
            None => break,
        }
    }
    let mut previous: Option<char> = None;
    while let Some(c) = rest.chars().next() {
        let starts_word = !previous.is_some_and(char::is_alphanumeric);
        // `{{ref:1}}` · `<@id>` · `<#id>` · `<https://…>`
        if rest.starts_with("{{ref:") {
            if let Some(end) = rest.find("}}") {
                rest = &rest[end + 2..];
                previous = None;
                continue;
            }
        }
        if c == '<' {
            if let Some(end) = rest.find('>') {
                let inside = &rest[1..end];
                if inside.starts_with(['@', '#']) || inside.contains("://") {
                    rest = &rest[end + 1..];
                    previous = None;
                    continue;
                }
            }
        }
        if starts_word {
            if let Some(len) = placeholder_len(rest, names).or_else(|| address_len(rest)) {
                rest = &rest[len..];
                previous = None;
                continue;
            }
        }
        // A link's words stay and its address goes: `[글](https://…)`.
        if rest.starts_with("](") {
            if let Some(end) = rest.find(')') {
                rest = &rest[end + 1..];
                previous = None;
                continue;
            }
        }
        rest = &rest[c.len_utf8()..];
        previous = Some(c);
        match c {
            '*' | '`' | '[' | ']' => {}
            '~' | '|' | '_' if rest.starts_with(c) => rest = &rest[c.len_utf8()..],
            c if c.is_whitespace() => out.push(' '),
            c if is_dropped(c) => {}
            c => out.push(c),
        }
    }
    let joined = out.split_whitespace().collect::<Vec<_>>().join(" ");
    // What a mention leaves behind at the head: 「@도우미, 이것 좀」.
    joined
        .trim_start_matches(|c: char| {
            c.is_whitespace()
                || matches!(c, ',' | ':' | ';' | '.' | '-' | '–' | '—' | '·' | '!' | ')')
        })
        .trim_end()
        .to_string()
}

/// The title `text` gives, or `None` when nothing is left of it. `names` are the display names the
/// text may spell with spaces after an `@`.
pub fn title_from(text: &str, names: &[String]) -> Option<String> {
    let mut names: Vec<String> = names
        .iter()
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .collect();
    names.sort_by_key(|name| std::cmp::Reverse(name.chars().count()));
    // An invite leaves like any other address, also where its code stands alone (#8079).
    let text = match mask_links(text) {
        Cow::Owned(masked) => Cow::Owned(masked.replace(PLACEHOLDER, " ")),
        plain => plain,
    };
    let line = text
        .lines()
        .map(|line| cleaned_line(line, &names))
        .find(|line| !line.is_empty())?;
    let short: String = line.chars().take(TITLE_CHARS).collect();
    let short = short.trim();
    // The same check a person's title passes, so the database's CHECK can never be the one to refuse.
    momo_wire::report_text::checked_text(short, TITLE_CHARS).ok()
}

/// The spellings with spaces a message may name: the people and agents it mentions.
///
/// **Never the channels.** The title is read by the person who wrote the message, so a title that came out
/// differently because a room of that name exists would tell them it does — a group DM's name and an
/// all-digit private channel are the two the plain `#낱말` rule does not already take out the same way for
/// everybody (security review r1 M1). `#디자인 시안` therefore loses its first word only.
pub(crate) async fn names_in_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT x.name FROM message m \
           CROSS JOIN LATERAL ( \
             SELECT p.display_name AS name FROM member p \
              WHERE p.workspace_id = m.workspace_id \
                AND jsonb_typeof(m.props -> 'mention_member_ids') = 'array' \
                AND m.props -> 'mention_member_ids' ? upper(p.id::text) \
             UNION ALL \
             SELECT p.display_name FROM agent_run r \
               JOIN member p ON p.workspace_id = r.workspace_id AND p.id = r.agent_member_id \
              WHERE r.workspace_id = m.workspace_id AND r.trigger_message_id = m.id \
           ) x \
          WHERE m.workspace_id = $1 AND m.id = $2 AND m.body IS NOT NULL",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await
}

/// The items whose title came from `message_id`, locked. The caller already holds the message's row:
/// message → work item is the order the follower takes too (K7).
async fn items_titled_by_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<Vec<(Uuid, i64)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT id, number FROM work_item \
          WHERE workspace_id = $1 AND title_message_id = $2 \
          ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await
}

/// The message was edited to `body`: its items' titles are taken from it again.
pub(crate) async fn retitle_edited_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    body: &str,
) -> Result<(), DbError> {
    let items = items_titled_by_in_tx(conn, workspace_id, message_id).await?;
    if items.is_empty() {
        return Ok(());
    }
    let names = names_in_message_in_tx(conn, workspace_id, message_id).await?;
    let title = title_from(body, &names);
    let source = if title.is_some() {
        SOURCE_MESSAGE
    } else {
        SOURCE_BLANK
    };
    for (id, number) in items {
        let changed = sqlx::query(
            "UPDATE work_item SET title = $3, title_source = $4, updated_at = now() \
              WHERE workspace_id = $1 AND id = $2 AND (title, title_source) IS DISTINCT FROM ($3, $4)",
        )
        .bind(workspace_id)
        .bind(id)
        .bind(title.as_deref().unwrap_or(TITLE_PLACEHOLDER))
        .bind(source)
        .execute(&mut *conn)
        .await?;
        if changed.rows_affected() > 0 {
            emit_work_item_changed_frame_in_tx(conn, workspace_id, id, number).await?;
        }
    }
    Ok(())
}

/// The message was deleted: its items keep a fixed word and forget the message. The seq stays — it is
/// what still hides the item from a member whose history starts later (K2-4).
pub(crate) async fn retitle_removed_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<(), DbError> {
    for (id, number) in items_titled_by_in_tx(conn, workspace_id, message_id).await? {
        sqlx::query(
            "UPDATE work_item SET title = $3, title_source = $4, title_message_id = NULL, \
                    updated_at = now() \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(id)
        .bind(TITLE_PLACEHOLDER)
        .bind(SOURCE_REMOVED)
        .execute(&mut *conn)
        .await?;
        emit_work_item_changed_frame_in_tx(conn, workspace_id, id, number).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn title(text: &str) -> Option<String> {
        title_from(text, &["Alice Kim".to_string(), "디자인 시안".to_string()])
    }

    #[test]
    fn placeholders_addresses_and_markup_leave_the_words() {
        for (text, want) in [
            ("@coco 온보딩 문구 정리해 줘", "온보딩 문구 정리해 줘"),
            ("@coco, 이것 좀 봐줘", "이것 좀 봐줘"),
            (
                "<@0190c0de-0000-7000-8000-000000000001> 배포 확인",
                "배포 확인",
            ),
            ("배포 확인 @Alice Kim", "배포 확인"),
            ("@alice kim 확인 부탁", "확인 부탁"),
            ("#디자인 시안 글 모아 줘 @coco", "시안 글 모아 줘"),
            ("#엔진 정리", "정리"),
            ("#142 마저 끝내 줘", "#142 마저 끝내 줘"),
            ("{{ref:1}} 이 글 요약", "이 글 요약"),
            ("https://example.test/a?b=1 요약해 줘", "요약해 줘"),
            (
                "요약: [기획안](https://example.test/x) 전부",
                "요약: 기획안 전부",
            ),
            ("<https://example.test/x> 읽어 줘", "읽어 줘"),
            ("**중요** `cargo test` 돌려 줘", "중요 cargo test 돌려 줘"),
            ("## 제목 정리", "제목 정리"),
            ("> - [ ] 할 일", "할 일"),
            (
                "@coco\n\n둘째 줄이 첫 글이에요\n셋째",
                "둘째 줄이 첫 글이에요",
            ),
            ("\u{26A0}\u{FE0F} 배포\u{200B} 확인", "\u{26A0} 배포 확인"),
            ("snake_case_name 고치기", "snake_case_name 고치기"),
            ("me@example.test 에 답장", "me@example.test 에 답장"),
        ] {
            assert_eq!(title(text).as_deref(), Some(want), "{text:?}");
        }
        for text in [
            "",
            "   ",
            "@coco",
            "<@0190c0de-0000-7000-8000-000000000001>",
            "@coco #엔진 https://example.test/x",
            "{{ref:1}}",
            "\u{FE0F}\u{200B}",
            "@Alice Kim",
        ] {
            assert_eq!(title(text), None, "{text:?}");
        }
    }

    #[test]
    fn an_invite_is_in_no_title_however_it_is_written() {
        let code = format!("momo_ainv_v1.{}.{}", Uuid::nil(), "Zq7-".repeat(10));
        let address = format!("https://oort.example/v1/agent-invites/x#{code}");
        let encoded = address.replace('#', "%23").replace('_', "%5F");
        for invite in [&address, &code, &encoded, &format!("({code}),")] {
            assert_eq!(
                title(&format!("@coco {invite} 이걸로 들어와 줘")).as_deref(),
                Some("이걸로 들어와 줘"),
                "{invite}"
            );
            assert_eq!(title(&format!("@coco {invite}")), None, "{invite}");
        }
        let card = "https://oort.example/join?code=Ab3xQ7zK9mN2pL5vR8tY1w\n초대 코드: Ab3xQ7zK9mN2pL5vR8tY1w";
        assert_eq!(title(card).as_deref(), Some("초대 코드:"));
        // Every shape the app takes for a person's invite (ADR-0243 D12).
        let shown = momo_test_support::shapes_shown_by(|text| title(text).expect("words"));
        assert_eq!(shown, Vec::<String>::new());
        // Somebody writing about the placeholder is not writing an invite.
        assert_eq!(
            title("[초대 링크] 문구 바꿔 줘").as_deref(),
            Some("초대 링크 문구 바꿔 줘")
        );
    }

    #[test]
    fn a_title_is_cut_at_eighty_characters_and_always_passes_the_title_rule() {
        let long = title(&"가 ".repeat(200)).unwrap();
        assert!(long.chars().count() <= TITLE_CHARS);
        assert_eq!(long, long.trim());
        for raw in [
            "a\u{0600}b",
            "a\u{202E}b",
            "\u{3164}x",
            "a\u{0007}b",
            "a\tb",
            "가\u{E0001}나",
        ] {
            let text = title(raw).expect(raw);
            assert!(!text.chars().any(is_dropped), "{raw:?} -> {text:?}");
        }
    }
}
