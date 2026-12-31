//! Whom a message is said to when nobody is tagged in it (ADR-0217 증보 2026-12-28, #8097).
//!
//! In a direct message two people share with an agent, the agent also answers what is said to it without an `@`. Whose
//! turn a message is to answer is decided by rules and never by a model, and this file is the half that reads **words**:
//! a name somebody is called by, and the signs that a line was said to somebody else. What the message comes after is
//! read from rows (`momo_agent::dm_follow`).
//!
//! Every rule here errs on the side of silence. An agent that does not answer can still be called with an `@`; one that
//! breaks into two people's talk cannot take it back.

pub mod room;

use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::read_state::{is_mention_boundary, starts_with_name};
use momo_db::DbError;

/// Somebody who sits in a conversation, and what they are called there: the display name, the handle, the aliases.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Named {
    pub member_id: Uuid,
    pub is_agent: bool,
    pub display_name: String,
    pub other_names: Vec<String>,
}

impl Named {
    fn names(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.display_name.as_str())
            .chain(self.other_names.iter().map(String::as_str))
            .map(str::trim)
            .filter(|name| !name.is_empty())
    }
}

/// Everybody who sits in `channel_id` now.
pub async fn names_in_the_room_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<Vec<Named>, DbError> {
    let rows = sqlx::query(
        "SELECT m.id, m.kind = 'agent' AS is_agent, m.display_name, \
                array_prepend(m.handle, ARRAY(SELECT a.alias_norm FROM member_handle_alias a \
                   WHERE a.workspace_id = m.workspace_id AND a.member_id = m.id)) AS other_names \
           FROM membership ms \
           JOIN member m ON m.workspace_id = ms.workspace_id AND m.id = ms.member_id \
          WHERE ms.workspace_id = $1 AND ms.channel_id = $2 AND ms.left_at IS NULL \
            AND m.status = 'active' AND m.deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(Named {
                member_id: row.try_get("id")?,
                is_agent: row.try_get("is_agent")?,
                display_name: row.try_get("display_name")?,
                other_names: row.try_get("other_names")?,
            })
        })
        .collect()
}

/// Whom of the room a line begins by calling: 「코메토, …」, 「코메토야 …」, 「코메토님, …」.
///
/// Where two names fit, the longer one was called. Where a person and an agent share it, the person was, and a person is
/// also called by a part of the display name ([`Spellings`]). A line that begins with a list of names calls nobody.
pub fn called_at_the_start(text: &str, room: &[Named]) -> Option<Uuid> {
    let text = text.trim_start().to_lowercase();
    let named: Vec<(&Named, String)> = room
        .iter()
        .flat_map(|member| {
            let names = spellings(std::slice::from_ref(member)).whole;
            names.into_iter().map(move |name| (member, name))
        })
        .collect();
    let (called, name) = named
        .iter()
        .filter(|(_, name)| begins_by_calling(&text, name))
        .max_by_key(|(member, name)| (name.len(), !member.is_agent))?;
    let mut others = named
        .iter()
        .filter(|(member, _)| member.member_id != called.member_id)
        .map(|(_, name)| name.as_str());
    let listed = others.any(|other| goes_on_as_a_list(&text[name.len()..], other));
    (!listed).then_some(called.member_id)
}

/// After a name, is `other` the next of a list: 「…, 루나 중에」, 「…, 루나, 」? 「…, 루나한테 물어봐 줘」 is no list.
fn goes_on_as_a_list(rest: &str, other: &str) -> bool {
    let next = rest.strip_prefix(is_comma).map(str::trim_start);
    let Some(rest) = next.and_then(|next| next.strip_prefix(other)) else {
        return false;
    };
    let rest = rest.strip_prefix('님').unwrap_or(rest);
    rest.starts_with(is_comma)
        || rest.strip_prefix(' ').is_some_and(|rest| {
            [
                "중",
                "중에",
                "중에서",
                "중에는",
                "중엔",
                "가운데",
                "둘",
                "둘이",
                "둘은",
                "둘이서",
                "and",
                "or",
                "vs",
            ]
            .contains(&first_word(rest))
        })
}

/// Does `text` begin by calling `name` (both in lower case), and say something after it?
///
/// * 「코메토야」 alone may as well say who it was, so a call has words after it;
/// * 「아」 after a name is no call: it may begin an exclamation;
/// * with any other ending the line speaks **of** the name: 「코메토가 그랬어」, 「코메토한테 물어볼까」.
fn begins_by_calling(text: &str, name: &str) -> bool {
    let after_a_comma = |rest: &'_ str| -> Option<usize> {
        let next = rest.chars().next();
        next.filter(|next| is_comma(*next)).map(char::len_utf8)
    };
    let Some(rest) = text.strip_prefix(name) else {
        return false;
    };
    let said = if let Some(comma) = after_a_comma(rest) {
        &rest[comma..]
    } else if let Some(said) = rest.strip_prefix('야') {
        if !said.starts_with(is_mention_boundary) {
            return false;
        }
        said
    } else if let Some(titled) = rest.strip_prefix('님') {
        match after_a_comma(titled) {
            Some(comma) => &titled[comma..],
            None => return false,
        }
    } else {
        return false;
    };
    has_words(said)
}

/// Is anything said here? A picture, an emoji of the team's (`:party_cat:`), a mark, laughter or a gasp alone is not.
pub fn has_words(text: &str) -> bool {
    let mut rest = text;
    loop {
        let colon = rest.find(':');
        let before = &rest[..colon.unwrap_or(rest.len())];
        if before
            .chars()
            .any(|c| c.is_alphanumeric() && !matches!(c, 'ㅋ' | 'ㅎ' | 'ㅠ' | 'ㅜ' | 'ㄷ' | 'ㅡ'))
        {
            return true;
        }
        let Some(colon) = colon else { return false };
        rest = &rest[colon + 1..];
        // The name of an emoji, as `EXPRESSION_NAME_PATTERN` of the clients has it.
        let name = rest
            .find(|c: char| !matches!(c, 'a'..='z' | '0'..='9' | '_' | '-'))
            .unwrap_or(rest.len());
        if (2..=30).contains(&name) && rest[name..].starts_with(':') {
            rest = &rest[name + 1..];
        }
    }
}

fn is_comma(c: char) -> bool {
    matches!(c, ',' | '，' | '、')
}

/// The word `text` begins with, or nothing.
fn first_word(text: &str) -> &str {
    &text[..text.find(is_mention_boundary).unwrap_or(text.len())]
}

/// Is there a place in `text` where a name can begin, which is anywhere but inside a word, and which `is_it`?
fn where_a_word_begins(text: &str, is_it: impl Fn(usize) -> bool) -> bool {
    let mut inside_a_word = false;
    text.char_indices().any(|(at, c)| {
        let begins = !inside_a_word;
        inside_a_word = !is_mention_boundary(c);
        begins && is_it(at)
    })
}

/// Does `text` tag somebody with an `@`, whether or not anybody here has that name? An e-mail address is no tag.
pub fn tags_somebody(text: &str) -> bool {
    text.match_indices('@')
        .any(|(at, _)| tags_here(&text[..at], &text[at + 1..]))
}

fn tags_here(before: &str, after: &str) -> bool {
    after.starts_with(|c: char| !is_mention_boundary(c)) && !is_address(before, after)
}

/// Does `text` tag somebody who is not `listener`?
fn tags_another(text: &str, listener: &Named) -> bool {
    let of_the_listener = |called: &str| {
        let called = called.to_lowercase();
        listener
            .names()
            .any(|name| starts_with_name(&called, &name.to_lowercase()))
    };
    text.match_indices('@').any(|(at, _)| {
        let called = &text[at + 1..];
        tags_here(&text[..at], called) && !of_the_listener(called)
    })
}

/// Do the words of a line that comes after an agent's answer, `listener`'s, say that it was said to somebody else?
pub fn said_to_another(text: &str, listener: &Named, others: &[Named]) -> bool {
    tags_another(text, listener)
        || quoted_for_another(text, listener, others)
        || names_another(text, others)
}

/// Do the words of a line that quotes `listener` say so? Fewer do, for a quote says whom the line is for: it has to call
/// somebody else, or to speak of the listener. A name in it (「이거 민수 일정이랑 같이」) is only a word of the request.
pub fn quoted_for_another(text: &str, listener: &Named, others: &[Named]) -> bool {
    calls_another(text, listener, others) || speaks_of(text, listener)
}

/// `before`@`after` is an e-mail address: something before it, and a domain with a dot after it.
fn is_address(before: &str, after: &str) -> bool {
    let named = before.ends_with(|c: char| c.is_ascii_alphanumeric() || "._%+-".contains(c));
    let domain = after
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '.'))
        .map_or(after, |end| &after[..end]);
    named
        && domain
            .split_once('.')
            .is_some_and(|(host, rest)| !host.is_empty() && rest.starts_with(|c: char| c != '.'))
}

/// Does a line call somebody who is not `listener`?
///
/// It does when it begins with the name of one of the others. And it does where a line calls, which is its beginning (past
/// a 「저」 or a 「근데」) and the end of a sentence: with a name (「이거 보셨어요 민수님?」), or with a title (「저 팀장님 …」)
/// that is not the listener's own. A title in the middle of a line (「이건 팀장님 드릴 거라」) is a word like others.
pub fn calls_another(text: &str, listener: &Named, others: &[Named]) -> bool {
    let text = text.trim_start().to_lowercase();
    let names = spellings(others);
    if names.whole.iter().any(|name| starts_with_name(&text, name)) {
        return true;
    }
    let beginning = past_the_opening(&text);
    where_a_word_begins(&text, |at| {
        let whole = names
            .whole
            .iter()
            .filter_map(|name| after_a_call(&text, at, name, false));
        let short = names
            .short
            .iter()
            .filter_map(|name| after_a_call(&text, at, name, true));
        whole
            .chain(short)
            .chain(after_a_title(&text, at, listener))
            .any(|after| at == beginning || a_sentence_ends(after))
    })
}

/// What stands after the call of `name` at `at`, when somebody is called by it there and not only named. A `short` name
/// also has the 「이」 a friend says (「솔이 너는?」), which after a longer one may as well speak of them.
fn after_a_call<'a>(text: &'a str, at: usize, name: &str, short: bool) -> Option<&'a str> {
    let rest = text[at..].strip_prefix(name)?;
    let friendly = short.then_some("이");
    let after = ["님", "씨", " 씨", "아", "야", "さん", "ちゃん", "くん"]
        .into_iter()
        .chain(friendly)
        .filter_map(|ending| rest.strip_prefix(ending))
        .find(|after| after.is_empty() || after.starts_with(is_mention_boundary));
    // In Latin letters it is a comma that calls: "Jo, look", "what do you think, Jo?".
    let by_a_comma = || {
        name.is_ascii()
            && (rest.starts_with(is_comma)
                || (text[..at].trim_end().ends_with(is_comma) && a_sentence_ends(rest)))
    };
    after.or_else(|| by_a_comma().then_some(rest))
}

/// What stands after the title (「팀장님」, 「田中さん」) that is the word at `at`, unless it is `listener`'s own name.
fn after_a_title<'a>(text: &'a str, at: usize, listener: &Named) -> Option<&'a str> {
    let word = first_word(&text[at..]);
    let titled = ["님", "さん"]
        .iter()
        .find_map(|title| word.strip_suffix(title))?;
    let up_to_it = &text[..at + titled.len()];
    let the_listeners = listener
        .names()
        .any(|name| up_to_it.ends_with(&name.to_lowercase()));
    (!titled.is_empty() && !the_listeners).then(|| &text[at + word.len()..])
}

/// Is a sentence over where `rest` goes on? Laughter may still follow.
fn a_sentence_ends(rest: &str) -> bool {
    !has_words(rest)
        || rest.starts_with([
            '?', '!', '.', '~', '…', ',', '？', '！', '。', '，', '、', '\n',
        ])
}

/// Where a line begins to say something, past the words one opens with before calling somebody.
fn past_the_opening(text: &str) -> usize {
    let mut at = 0;
    loop {
        let word = first_word(&text[at..]);
        if word.is_empty() {
            let Some(mark) = text[at..].chars().next() else {
                return at;
            };
            at += mark.len_utf8();
        } else if [
            "저",
            "저기",
            "저기요",
            "아",
            "어",
            "오",
            "음",
            "네",
            "넵",
            "근데",
            "그런데",
            "혹시",
            "참",
            "아참",
        ]
        .contains(&word)
        {
            at += word.len();
        } else {
            return at;
        }
    }
}

/// Does a line speak **of** `listener`: 「코메토가 그랬어」, 「코메토 말이 맞네요」? Nobody says that to whom it is about.
///
/// A name with words attached to it speaks of its owner, but for the ways one calls (「코메토야」, 「코메토님」, 「코메토아」).
/// 「야」 is also a verb: 「그거 코메토야」 says who it was. After an `@` a name calls, whatever is attached to it.
fn speaks_of(text: &str, listener: &Named) -> bool {
    let text = text.to_lowercase();
    let names: Vec<String> = listener.names().map(str::to_lowercase).collect();
    where_a_word_begins(&text, |at| {
        let before = &text[..at];
        let longest = names
            .iter()
            .filter(|name| text[at..].starts_with(name.as_str()))
            .max_by_key(|name| name.len());
        let Some(name) = longest.filter(|_| !before.ends_with('@')) else {
            return false;
        };
        let rest = &text[at + name.len()..];
        let attached = first_word(rest);
        match attached {
            "" => rest
                .strip_prefix(' ')
                .is_some_and(|rest| is_what_one_said(first_word(rest))),
            "야" => says_who_it_was(before),
            "아" | "님" | "씨" | "さん" | "ちゃん" | "くん" => false,
            _ => attached.starts_with(is_written_onto_names),
        }
    })
}

/// 「코메토 말이 맞네요」, 「코메토 답 봤어요?」. 「코메토 답해 줘」 is a request.
fn is_what_one_said(word: &str) -> bool {
    ["말", "답", "답변", "대답", "얘기", "덕분"]
        .iter()
        .any(|said| {
            word.strip_prefix(said).is_some_and(|particle| {
                [
                    "", "이", "가", "은", "는", "을", "를", "도", "만", "에", "으로", "로는",
                    "대로", "처럼", "고", "이야",
                ]
                .contains(&particle)
            })
        })
}

/// Is a 「야」 right after `before` the verb? 「아까 코메토야」, 「그건 코메토야」, and not 「고마워 코메토야」.
fn says_who_it_was(before: &str) -> bool {
    let before = before.trim_end_matches(' ');
    let word = before.rsplit(is_mention_boundary).next().unwrap_or("");
    ["아까", "어제", "방금", "그게", "이게", "저게"].contains(&word)
        || word.ends_with(['은', '는', '건', '거'])
}

/// The scripts that write particles and titles onto a name.
fn is_written_onto_names(c: char) -> bool {
    is_hangul(c) || is_han(c) || matches!(c, '\u{3040}'..='\u{30FF}')
}

fn is_hangul(c: char) -> bool {
    ('\u{AC00}'..='\u{D7A3}').contains(&c)
}

fn is_han(c: char) -> bool {
    matches!(c, '々' | '\u{3400}'..='\u{9FFF}')
}

/// Is one of `others` named anywhere in `text`? A name begins where a word does.
pub fn names_another(text: &str, others: &[Named]) -> bool {
    let names = spellings(others);
    let text = text.to_lowercase();
    where_a_word_begins(&text, |at| {
        let named = |name: &String| starts_with_name(&text[at..], name);
        let called = |name: &String| after_a_call(&text, at, name, true).is_some();
        names.whole.iter().any(named) || names.short.iter().any(called)
    })
}

/// Every way some people and agents are named, in lower case. An agent has its names. A person is also named by a part of
/// the display name: a word of it, and the given name of a Korean one (「김○○」 is 「○○」).
#[derive(Debug, Default)]
struct Spellings {
    /// Looked for wherever a word begins.
    whole: Vec<String>,
    /// Too short for that: the 「솔」 of 「이솔」, a 「林」, a "Jo". One of these names somebody only where they are called by it
    /// ([`after_a_call`]).
    short: Vec<String>,
}

fn spellings(members: &[Named]) -> Spellings {
    let mut names = Spellings::default();
    for member in members {
        names.whole.extend(member.names().map(str::to_lowercase));
        if member.is_agent {
            continue;
        }
        for word in member.display_name.split_whitespace() {
            let letters: Vec<char> = word.chars().collect();
            let hangul = letters.iter().copied().all(is_hangul);
            let word = word.to_lowercase();
            match letters.len() {
                1 if is_han(letters[0]) => names.short.push(word),
                1 => {}
                2 if letters.iter().copied().all(is_written_onto_names) => names.whole.push(word),
                // A sentence begins with these far more often than it calls an Oh, a No or a So.
                2 if ["oh", "no", "so"].contains(&word.as_str()) => {}
                2 => names.short.push(word),
                _ => names.whole.push(word),
            }
            match letters.as_slice() {
                [_, given] if hangul => names.short.push(given.to_string()),
                [_, .., first, second] if hangul => {
                    names.whole.push([first, second].into_iter().collect())
                }
                _ => {}
            }
        }
    }
    names
}

#[cfg(test)]
mod tests {
    use super::*;

    const COMETTO: Uuid = Uuid::from_u128(1);
    const LUNA: Uuid = Uuid::from_u128(2);
    const MINSU: Uuid = Uuid::from_u128(3);

    fn member(member_id: Uuid, is_agent: bool, display_name: &str, others: &[&str]) -> Named {
        Named {
            member_id,
            is_agent,
            display_name: display_name.into(),
            other_names: others.iter().map(|name| name.to_string()).collect(),
        }
    }

    fn cometto() -> Named {
        member(COMETTO, true, "코메토", &["oort-helper", "cometto"])
    }

    fn minsu() -> Named {
        member(MINSU, false, "김민수", &["minsu"])
    }

    fn room() -> Vec<Named> {
        vec![cometto(), member(LUNA, true, "루나", &["luna"]), minsu()]
    }

    /// Revert: take the name wherever a line begins with it, and 「코메토가 그랬어」 wakes the agent it speaks of.
    #[test]
    fn a_line_calls_a_name_only_by_the_ways_a_person_calls() {
        for (text, called) in [
            ("코메토, 내일 회의 몇 시야?", Some(COMETTO)),
            ("  코메토，이거 봐 줘", Some(COMETTO)),
            ("コメト、これ見て", None),
            ("코메토야 내일은?", Some(COMETTO)),
            ("코메토야, 내일은?", Some(COMETTO)),
            ("코메토야~ 정리해 줘", Some(COMETTO)),
            ("코메토야\n정리해 줘", Some(COMETTO)),
            ("코메토님, 정리해 주세요", Some(COMETTO)),
            ("Cometto, can you sum this up?", Some(COMETTO)),
            ("oort-helper, 정리해 줘", Some(COMETTO)),
            ("루나야 이건 네가 해 줘", Some(LUNA)),
            // It speaks of the agent.
            ("코메토가 그랬어", None),
            ("코메토는 뭐래?", None),
            ("코메토한테 물어볼까", None),
            ("코메토 말이 맞네", None),
            ("코메토 답 봤어?", None),
            ("코메토도 모른대", None),
            ("코메토야말로 그걸 알지", None),
            ("아까 코메토야, 그거 봤어?", None),
            // It says who it was.
            ("코메토야", None),
            ("코메토야.", None),
            ("코메토야 ㅋㅋㅋ", None),
            ("코메토,", None),
            // 「아」 may begin an exclamation.
            ("코메토아 이거 봐", None),
            ("코메토 아 그거 말고", None),
            // Another name.
            ("코메토봇, 이거 봐 줘", None),
            // Somebody else.
            ("민수야 이거 봐", Some(MINSU)),
            ("김민수, 이거 봐", Some(MINSU)),
            // A list of names calls none of them. A name in what one asks for is no list.
            ("코메토, 루나 중에 뭐가 나아요?", None),
            ("코메토, 루나 둘 다 별로예요", None),
            ("코메토, 민수님, 루나 다 왔어요?", None),
            ("Cometto, Luna and Minsu", None),
            ("코메토, 민수님 일정 알려 줘", Some(COMETTO)),
            ("코메토, 루나한테 물어봐 줘", Some(COMETTO)),
            ("코메토, 중간보고 써 줘", Some(COMETTO)),
            ("", None),
        ] {
            assert_eq!(called_at_the_start(text, &room()), called, "{text}");
        }
    }

    /// Revert: take the first name that fits, and the agent 「호」 answers what 「호야」 was asked.
    #[test]
    fn the_longer_name_was_called_and_a_person_before_an_agent() {
        let ho = member(COMETTO, true, "호", &["ho"]);
        let hoya = member(MINSU, false, "호야", &["hoya"]);
        for room in [vec![ho.clone(), hoya.clone()], vec![hoya, ho.clone()]] {
            assert_eq!(called_at_the_start("호야, 이거 봐 줘", &room), Some(MINSU));
        }
        assert_eq!(
            called_at_the_start("호야, 이거 봐 줘", std::slice::from_ref(&ho)),
            Some(COMETTO)
        );
        let namesake = member(MINSU, false, "호", &["ho2"]);
        for room in [vec![ho.clone(), namesake.clone()], vec![namesake, ho]] {
            assert_eq!(called_at_the_start("호, 이거 봐 줘", &room), Some(MINSU));
        }
        // 「김루나」 is called 「루나」 too.
        let luna = member(LUNA, true, "루나", &["luna"]);
        let namesake = member(MINSU, false, "김루나", &["lunakim"]);
        for room in [vec![luna.clone(), namesake.clone()], vec![namesake, luna]] {
            assert_eq!(called_at_the_start("루나야 밥 먹었어?", &room), Some(MINSU));
        }
    }

    #[test]
    fn a_picture_a_mark_and_laughter_say_nothing() {
        for said in [
            "그럼 내일은?",
            "ㅇㅇ",
            "ㅇㅋ",
            "ok",
            "3",
            "ㅋㅋ 그래서?",
            "はい",
            ":party_cat: 고마워",
            "표로:party_cat:",
            "10:30:20",
            ":a:",
            ":이모지:",
        ] {
            assert!(has_words(said), "{said}");
        }
        for silent in [
            "",
            " ",
            "👍",
            "ㅋㅋㅋㅋ",
            "ㅎㅎ ㅠㅠ",
            "ㄷㄷ",
            "ㅡㅡ",
            "?!",
            "…",
            ":",
            ":party_cat:",
            ":thumbs-up: :party_cat:",
            "ㅋㅋ::party_cat:",
        ] {
            assert!(!has_words(silent), "{silent}");
        }
    }

    /// Revert: look the name up first, and a tag of somebody nobody here may see is told apart from one of nobody.
    #[test]
    fn a_tag_is_a_tag_whoever_has_the_name_and_an_address_is_none() {
        for tag in [
            "@민수 이거",
            "이거 봐@민수",
            "<@0198>",
            "hey@bob",
            "hey@bob.",
            "(@아무도아님) 봐",
        ] {
            assert!(tags_somebody(tag), "{tag}");
        }
        for none in [
            "mina@example.com 으로 보내 줘",
            "a.b+c@ex-ample.co.kr",
            "@ 혼자",
            "골뱅이 없음",
            "@",
        ] {
            assert!(!tags_somebody(none), "{none}");
        }
        assert!(tags_somebody("mina@example.com 이랑 @민수"));
    }

    /// Revert: ask only what the newest line says, and an agent answers what was asked of the person tagged a line before.
    #[test]
    fn a_line_to_the_agent_is_not_one_to_somebody_else() {
        let others = [minsu()];
        for text in [
            "@코메토 이것도",
            "@oort-helper야 이것도",
            "그럼 모레는?",
            "ㅋㅋㅋ",
            "",
        ] {
            assert!(!said_to_another(text, &cometto(), &others), "{text}");
        }
        for text in [
            "@민수 이거 봐",
            "@코메토 말고 @민수가",
            "@루나 너는?",
            "이거 어때요 민수님",
            "팀장님 이거요",
        ] {
            assert!(said_to_another(text, &cometto(), &others), "{text}");
        }
    }

    /// Revert: look for the whole name alone, and a line that begins with 「민수님」 is taken for the agent's. Or look at the
    /// beginning alone, and so is 「이거 보셨어요 민수님?」. Or look everywhere, and 「팀장님 드릴 거라」 is taken from it.
    #[test]
    fn a_quote_that_calls_somebody_else_was_said_to_them() {
        let others = [
            minsu(),
            member(LUNA, true, "루나", &["luna"]),
            member(Uuid::from_u128(4), false, "이솔", &["leesol"]),
            member(Uuid::from_u128(5), false, "Jo Kim", &["jokim"]),
        ];
        for text in [
            "민수님 이거 보셨어요?",
            "민수는 어떻게 생각해?",
            "김민수 이거",
            "minsu, look",
            "루나한테 물어볼까",
            "팀장님 이거 보셨어요?",
            "대표님, 확인 부탁드려요",
            "이거 보셨어요 민수님?",
            "이거 봤어 민수야",
            "이거 어때요 민수 씨 ㅋㅋ",
            "저 민수님 이거 보셨어요?",
            "네, 근데 민수야 이거 봐",
            "이거 어때요 팀장님?",
            "저 팀장님 이거 보셨어요?",
            "🙏 팀장님 이거요",
            "솔아 이거 봐",
            "이거 어때요 솔님?",
            "Jo, look at this",
            "what do you think, Jo?",
        ] {
            assert!(quoted_for_another(text, &cometto(), &others), "{text}");
        }
        for text in [
            "코메토님 이것도 봐 주세요",
            "고마워요 코메토님!",
            "그럼 내일은?",
            "님아 이거",
            "이거 민수한테 보낼 건데",
            "이거 민수 일정이랑 같이 보여 줘",
            "이건 팀장님 드릴 거라 표로 줘",
            "그럼 고객님 말투로 다시 써 줘",
            "minsung에 대해 알려 줘",
            "솔직히 어때?",
            "about Jo and Jane",
        ] {
            assert!(!quoted_for_another(text, &cometto(), &others), "{text}");
        }
        // A name of two words has a title too.
        let helper = member(COMETTO, true, "oort 도우미", &["oort-helper"]);
        assert!(!quoted_for_another(
            "고마워요 oort 도우미님!",
            &helper,
            &others
        ));
    }

    /// Revert: ask only whether the agent is named, and it stops answering 「코메토 이것도」. Or do not ask, and it answers what
    /// two people say about it.
    #[test]
    fn a_line_about_the_agent_is_not_said_to_it() {
        for text in [
            "코메토가 그랬어",
            "코메토가 내일 회의 두 개래요",
            "코메토는 말이 많네요",
            "코메토도 모른대요",
            "코메토한테 또 물어볼까요?",
            "아 근데 코메토가 잘하네요",
            "그건 코메토야말로 잘할 것 같은데",
            "코메토님이 그러셨어요",
            "코메토 말이 맞네요",
            "코메토 답이 좀 길긴 하죠",
            "코메토 답 봤어요?",
            "cometto가 틀렸어",
            "아까 코메토야, 그거 봤어요?",
            "그거 쓴 건 코메토야",
        ] {
            assert!(speaks_of(text, &cometto()), "{text}");
            assert!(quoted_for_another(text, &cometto(), &[]), "{text}");
        }
        for text in [
            "그럼 모레는?",
            "코메토 이것도 해 줘",
            "코메토님 이것도 봐 주세요",
            "고마워 코메토야, 표로도 줘",
            "코메토야",
            "코메토아 이것도",
            "코메토 답해 줘",
            "코메토 답장 써 줘",
            "코메토 말해 봐",
            "@코메토가 봐 줘",
            "oort-helper 이것도",
            "답이 이상해",
            "아코메토가",
        ] {
            assert!(!speaks_of(text, &cometto()), "{text}");
        }
        // The longest of its names is the one that was said.
        let aliased = member(COMETTO, true, "코메토", &["코메", "oort-helper", "oort"]);
        assert!(!speaks_of("코메토 이것도 해 줘", &aliased));
        assert!(!speaks_of("oort-helper 이것도", &aliased));
    }

    /// Revert: match inside a word, and 「만수르민수기」 names 민수.
    #[test]
    fn a_name_is_found_where_a_word_begins() {
        let others = [minsu(), member(LUNA, false, "Jane So Kim", &["jskim"])];
        for text in [
            "이거 어때요 민수님?",
            "그럼 김민수도?",
            "ask Jane",
            "ask kim, please",
            "jskim에게",
            "(민수)",
        ] {
            assert!(names_another(text, &others), "{text}");
        }
        for text in [
            "그럼 내일은?",
            "담민수산 회사",
            "so what about tomorrow?",
            "kimchi 레시피",
            "수민이는?",
        ] {
            assert!(!names_another(text, &others), "{text}");
        }
        assert!(!names_another("민수 일정", &[]));
        // A name too short to be looked for in every word is still one where somebody is called by it.
        let short = [
            member(MINSU, false, "이솔", &["leesol"]),
            member(LUNA, false, "Jo Kim", &["jokim"]),
        ];
        for text in [
            "솔아 이거 봐",
            "근데 솔이 너는 어때?",
            "이거 어때요 솔님?",
            "솔 씨 이거요",
            "이솔 이거 봐",
            "Jo, look at this",
            "what do you think, Jo?",
            "jo님 이거요",
        ] {
            assert!(names_another(text, &short), "{text}");
        }
        for text in [
            "솔직히 어때?",
            "솔루션 정리해 줘",
            "job 목록 줘",
            "so, what now?",
        ] {
            assert!(!names_another(text, &short), "{text}");
        }
        let japanese = [member(MINSU, false, "田中 太郎", &["tanaka"])];
        for text in [
            "田中さん、これ見て",
            "これどう、太郎さん？",
            "田中に聞いてみようか",
        ] {
            assert!(names_another(text, &japanese), "{text}");
        }
        assert!(!names_another("明日の予定は？", &japanese));
        let oh = [member(MINSU, false, "Oh Sehun", &["sehun"])];
        assert!(!names_another("Oh, and tomorrow?", &oh));
        // An agent has its names and no others.
        let intern = [member(LUNA, true, "김인턴", &["intern"])];
        assert!(names_another("그건 김인턴이 했어", &intern));
        assert!(!names_another("인턴 채용 공고 써 줘", &intern));
    }

    /// Revert: lower the rest of the text at every word, and one long message holds the conversation for seconds.
    #[test]
    fn a_long_message_is_read_once() {
        let long = "민 ".repeat(20_000);
        let began = std::time::Instant::now();
        assert!(!names_another(&long, &[minsu()]));
        assert!(began.elapsed() < std::time::Duration::from_secs(2));
    }
}
