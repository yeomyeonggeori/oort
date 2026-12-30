//! Explicit calls in channels and larger DMs (#8097). No lookup, model, or changes to the original body.
use super::{first_word, is_address, is_comma, is_hangul, spellings, tags_somebody, Named};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

/// Server decision shared by the mention ledger and the router. A blocked call must not
/// fall through to a thread wake. Only Tags changes which text is scanned for @s.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum Call {
    #[default]
    Original,
    Tags(String),
    Name(Uuid),
    Blocked,
}

impl Call {
    pub fn tags<'a>(&'a self, body: &'a str) -> &'a str {
        match self {
            Self::Original => body,
            Self::Tags(text) => text,
            Self::Name(_) | Self::Blocked => "",
        }
    }
}

pub struct Seat {
    pub named: Named,
    pub product: Option<String>,
    pub chosen: bool,
    pub owned: bool,
    pub callable: bool,
}

fn product_names(product: Option<&str>) -> &'static [&'static str] {
    match product {
        Some("muse") => &["뮤즈", "muse"],
        Some("dots") => &["닷츠", "dots"],
        Some("grokbot") => &["그록봇", "grokbot", "grok bot"],
        Some("pickle") => &["피클", "pickle"],
        Some("hermes") => &["헤르메스", "hermes"],
        _ => &[],
    }
}

/// Conservative, locale-independent union. A distinct alias can still be used.
fn tag_only(name: &str) -> bool {
    const COMMON: &[&str] = &[
        "봄",
        "여름",
        "가을",
        "겨울",
        "오늘",
        "내일",
        "아니",
        "그래",
        "우리",
        "may",
        "will",
        "can",
        "ok",
        "yes",
        "no",
        "so",
        "hi",
        "hey",
        "今日",
        "明日",
        "はい",
        "いいえ",
        "今天",
        "明天",
        "好的",
        "谢谢",
        "謝謝",
        "hola",
        "sí",
        "bueno",
        "hoy",
        "mañana",
        "oui",
        "non",
        "bonjour",
        "merci",
        "demain",
    ];
    name.chars().count() < 2 || COMMON.contains(&name)
}

/// Avoid reading a roster for ordinary prose without a possible delimiter.
/// Include the vowels of decomposed 아 and 야 before NFC.
pub fn might_call(body: &str) -> bool {
    body.contains(['@', ',', '，', '、', '아', '야', 'ᅡ', 'ᅣ'])
}

fn normalized(s: &str) -> String {
    s.nfc().collect::<String>().to_lowercase()
}

/// The rest after the delimiter. Only a Hangul syllable has a known final consonant.
fn after_call<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let rest = text.strip_prefix(name)?;
    let titled = rest
        .strip_prefix("さん")
        .or_else(|| rest.strip_prefix('님'))
        .unwrap_or(rest);
    if let Some(after) = titled.strip_prefix(is_comma) {
        return Some(after);
    }
    let last = name.chars().last().filter(|c| is_hangul(*c))?;
    let ending = if (last as u32 - 0xac00).is_multiple_of(28) {
        '야'
    } else {
        '아'
    };
    let rest = rest.strip_prefix(ending)?;
    (rest.is_empty()
        || rest.starts_with(|c: char| {
            c.is_whitespace() || is_comma(c) || matches!(c, '!' | '?' | '！' | '？')
        }))
    .then(|| rest.strip_prefix(is_comma).unwrap_or(rest))
}

/// Limit per-agent permission reads to names that could actually be called.
/// Keep every other seat in the room for list and namesake detection.
pub fn possible_opener(body: &str) -> impl Fn(&Named, Option<&str>) -> bool {
    let text = normalized(body.trim_start());
    move |agent, product| {
        agent
            .names()
            .any(|name| after_call(&text, &normalized(name)).is_some())
            || product_names(product)
                .iter()
                .any(|name| after_call(&text, name).is_some())
    }
}

fn list_continues(after: &str, next: &str) -> bool {
    let Some(rest) = after.trim_start().strip_prefix(next) else {
        return false;
    };
    let rest = rest
        .strip_prefix('님')
        .or_else(|| rest.strip_prefix("さん"))
        .unwrap_or(rest);
    rest.starts_with(is_comma)
        || (rest.starts_with(char::is_whitespace)
            && matches!(
                first_word(rest.trim_start()),
                "중" | "중에"
                    | "중에서"
                    | "중에는"
                    | "중엔"
                    | "가운데"
                    | "둘"
                    | "둘이"
                    | "둘은"
                    | "둘이서"
                    | "또는"
                    | "혹은"
                    | "and"
                    | "or"
                    | "vs"
                    | "ou"
                    | "et"
                    | "o"
                    | "y"
            ))
}

/// Only the first vocative is acted on. Resolve a product tie among callable seats only.
/// An ordinary shared name, including a collision between a product and an unrelated
/// display name, cannot be disambiguated by ownership.
pub fn room_call(body: &str, seats: &[Seat]) -> Call {
    let tags = tag_text(body);
    if tags_somebody(&tags) {
        return Call::Tags(tags);
    }
    let text = normalized(body.trim_start());
    let mut names = Vec::new();
    for seat in seats {
        let words = spellings(std::slice::from_ref(&seat.named));
        for name in words.whole.into_iter().chain(words.short) {
            names.push((normalized(&name), seat));
        }
        for name in product_names(seat.product.as_deref()) {
            names.push((name.to_string(), seat));
        }
    }
    let Some((name, after)) = names
        .iter()
        .filter_map(|(name, _)| after_call(&text, name).map(|rest| (name, rest)))
        .max_by_key(|(name, _)| name.len())
    else {
        return if body.contains('@') {
            Call::Blocked
        } else {
            Call::Original
        };
    };
    if tag_only(name) || names.iter().any(|(next, _)| list_continues(after, next)) {
        return Call::Blocked;
    }
    let mut targets = Vec::<&Seat>::new();
    for (_, seat) in names.iter().filter(|(other, _)| other == name) {
        if !seat.named.is_agent {
            return Call::Blocked;
        }
        // All spellings of one seat are adjacent, including duplicate aliases.
        if seat.callable
            && targets
                .last()
                .is_none_or(|s| s.named.member_id != seat.named.member_id)
        {
            targets.push(seat);
        }
    }
    if targets.len() > 1 {
        if !targets
            .iter()
            .all(|seat| product_names(seat.product.as_deref()).contains(&name.as_str()))
        {
            return Call::Blocked;
        }
        let chosen = targets.iter().any(|s| s.chosen);
        targets.retain(|seat| if chosen { seat.chosen } else { seat.owned });
    }
    match targets.as_slice() {
        [seat] => Call::Name(seat.named.member_id),
        _ => Call::Blocked,
    }
}

/// Mask inert @s without joining words or moving a later name to the beginning.
/// The quoted message itself is a separate row. This handles pasted text, too.
fn tag_text(body: &str) -> String {
    if !body.contains('@') {
        return String::new();
    }
    let mut text = body.to_owned();
    let mut until = 0;
    let mut offset = 0;
    for line in body.split_inclusive('\n') {
        let end = offset + line.len();
        let trimmed = line.trim_start();
        if [
            "-----Original Message-----",
            "---------- Forwarded message",
            "전달한 메시지",
            "전달된 메시지",
            "Fwd:",
        ]
        .iter()
        .any(|header| trimmed.starts_with(header))
        {
            until = body.len();
        }
        if trimmed.starts_with('>') {
            until = until.max(end);
        }
        let last_link = line.rfind("](");
        for (i, c) in line.char_indices() {
            let at = offset + i;
            if at >= until {
                let rest = &body[at..];
                let close = match c {
                    '`' if rest.starts_with("```") => Some(("```", "```")),
                    '~' if rest.starts_with("~~~") => Some(("~~~", "~~~")),
                    '`' => Some(("`", "`")),
                    '“' => Some(("“", "”")),
                    '「' => Some(("「", "」")),
                    '『' => Some(("『", "』")),
                    '«' => Some(("«", "»")),
                    '"' => Some(("\"", "\"")),
                    '‘' => Some(("‘", "’")),
                    '[' if last_link.is_some_and(|pos| i < pos) => Some(("[", ")")),
                    _ => None,
                };
                if let Some((open, close)) = close {
                    let start = at + open.len();
                    until = body[start..]
                        .find(close)
                        .map_or(body.len(), |n| start + n + close.len());
                } else if rest.starts_with("https://")
                    || rest.starts_with("http://")
                    || rest.starts_with("www.")
                {
                    until = at + rest.find(char::is_whitespace).unwrap_or(rest.len());
                }
            }
            if c == '@' && (at < until || is_address(&body[..at], &body[at + 1..])) {
                text.replace_range(at..at + 1, " ");
            }
        }
        offset = end;
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seat(id: u128, name: &str, aliases: &[&str]) -> Seat {
        Seat {
            named: Named {
                member_id: Uuid::from_u128(id),
                display_name: name.into(),
                other_names: aliases.iter().map(|n| n.to_string()).collect(),
                is_agent: true,
            },
            product: None,
            chosen: false,
            owned: false,
            callable: true,
        }
    }

    #[test]
    fn seven_languages() {
        let mut seats = [
            seat(1, "코메토", &["Cometto", "コメト", "小彗"]),
            seat(
                2,
                "뮤즈 비서",
                &["muse2", "MuseBot", "ミューズ", "缪斯", "繆思", "MusaBot"],
            ),
            seat(3, "도담", &[]),
            seat(4, "봄", &["봄비서", "May", "MayBot"]),
            seat(5, "코메토봇", &[]),
            seat(6, "루나", &[]),
            seat(7, "루나", &[]),
            seat(8, "민지", &[]),
            seat(9, "민지", &[]),
        ];
        seats[1].product = Some("muse".into());
        seats[8].named.is_agent = false;
        for (yes, id, no) in [
            ("코메토야", 1, "코메토야."),
            ("코메토,", 1, "코메토"),
            ("뮤즈야 이것 좀", 2, "뮤즈야말로 잘 알지"),
            ("코메토야, 몇 시야?", 1, "코메토가 그러던데"),
            ("도담아 도와줘", 3, "도담야 도와줘"),
            ("코메토님, 봐 주세요", 1, "코메토님은 어때요?"),
            ("코메토, 정리해 줘", 1, "코메토한테 물어봐"),
            ("코메토야!", 1, "코메토라고 불렀어"),
            ("뮤즈, 다시 써 줘", 2, "“뮤즈, 다시 써 줘”래"),
            ("봄비서, 일정 줘", 4, "봄, 여름이 좋아"),
            ("코메토봇, 해 줘", 5, "코메토봇이 했어"),
            ("@muse2 도와줘", 2, "루나야 도와줘"),
            (
                "코메토야, 뮤즈야, 각자 봐 줘",
                1,
                "코메토, 뮤즈 중 누가 나아?",
            ),
            ("뮤즈야, 이 문장 어때?", 2, "`뮤즈야, 고쳐 줘`"),
            ("뮤즈야, 도와줘", 2, "뮤즈에게 부탁했어"),
            ("코메토, 봐 줘", 1, "코메토의 답을 봐 줘"),
            ("코메토, 귀엽지 않아?", 1, "방금 코메토야, 라고 썼어"),
            ("코메토, 루나한테 물어봐", 1, "코메토, 루나 둘 다 왔어"),
            ("@muse2 알려 줘", 2, "민지야, 알려 줘"),
            ("MuseBot, check this", 2, "mail@musebot.com"),
            ("COMETTO, check this", 1, "Cometto said yes"),
            ("MayBot, help", 4, "May I start?"),
            ("コメト、お願い", 1, "コメトが言った"),
            ("ミューズさん、確認して", 2, "「ミューズさん、確認して」"),
            ("小彗，帮我看看", 1, "小彗说过了"),
            ("缪斯，改一下", 2, "请问缪斯在哪"),
            ("小彗，幫我看看", 1, "小彗的答案"),
            ("繆思，改一下", 2, "「繆思，改一下」"),
            ("Cometto, ¿me ayudas?", 1, "¿Dónde está Cometto?"),
            ("MusaBot, resume esto", 2, "Dijo «MusaBot, resume esto»"),
            ("Cometto, tu peux vérifier ?", 1, "Cometto a répondu"),
            ("MuseBot, résume ça", 2, "« MuseBot, résume ça »"),
        ] {
            assert!(might_call(yes), "{yes}");
            if !yes.starts_with('@') {
                assert!(
                    seats.iter().any(|s| s.named.member_id.as_u128() == id
                        && possible_opener(yes)(&s.named, s.product.as_deref())),
                    "{yes}"
                );
            }
            let actual = match room_call(yes, &seats) {
                Call::Tags(tags)
                    if crate::contains_mention(&tags, "muse2", "", Uuid::from_u128(2)) =>
                {
                    2
                }
                Call::Name(id) => id.as_u128(),
                other => panic!("{yes}: {other:?}"),
            };
            assert_eq!(actual, id, "{yes}");
            assert!(
                matches!(
                    room_call(no, &seats),
                    Call::Original | Call::Blocked | Call::Tags(_)
                ),
                "{no}"
            );
            if let Call::Tags(tags) = room_call(no, &seats) {
                assert!(!tags_somebody(&tags), "{no}");
            }
        }
    }

    #[test]
    fn every_roster_product_has_a_local_and_latin_call() {
        for (product, korean, latin) in [
            ("muse", "뮤즈야", "Muse, check"),
            ("dots", "닷츠야", "Dots, check"),
            ("grokbot", "그록봇아", "Grok Bot, check"),
            ("pickle", "피클아", "Pickle, check"),
            ("hermes", "헤르메스야", "Hermes, check"),
        ] {
            let mut agent = seat(1, "비서", &[]);
            agent.product = Some(product.to_string());
            for words in [korean, latin] {
                assert_eq!(
                    room_call(words, std::slice::from_ref(&agent)),
                    Call::Name(agent.named.member_id),
                    "{words}"
                );
            }
        }
    }

    #[test]
    fn only_new_words_and_an_unambiguous_opening() {
        let seats = [
            seat(1, "코메토", &["Músa"]),
            seat(2, "도담", &[]),
            seat(3, "May", &["봄", "林", "오늘"]),
        ];
        for text in [
            "코메토야",
            "  MU\u{301}SA, bien",
            "코메토야, 도담아",
            "코메토, mail@example.com",
            "코메토, `@도담`",
            "코메토야\n> @도담",
            "코메토, [@도담](https://example.org/@x)",
            "코메토, “@도담”",
            "코메토야\n---------- Forwarded message ---------\n@도담",
            "코메토, https://example.org/@도담",
        ] {
            assert_eq!(
                room_call(text, &seats),
                Call::Name(Uuid::from_u128(1)),
                "{text}"
            );
        }
        for text in [
            "May, please",
            "봄아",
            "林、好",
            "오늘, 다시",
            "코메토아",
            "코메토야말로",
            "도담아.",
            "코메토야, 도담 또는",
            "코메토, 도담, 안녕",
            "코메토, 도담 중에",
            "코메토야, @nobody 도와줘",
            "코메토, @도담",
            "코메토야, <@abc>",
            "> 코메토야\n코메토야",
            "```\n코메토야\n```\n코메토야",
            "[코메토야](https://example.org)",
            "전달한 메시지\n코메토야",
            "“그래” 코메토야",
        ] {
            assert!(!matches!(room_call(text, &seats), Call::Name(_)), "{text}");
        }
    }
}
