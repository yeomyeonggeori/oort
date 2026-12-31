//! Explicit calls in channels and larger DMs (#8097). No lookup, model, or changes to the original body.
use super::{first_word, is_comma, is_hangul, spellings, Named};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

/// Server decision shared by the mention ledger and the router. A blocked call must not
/// fall through to a thread wake.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum Call {
    #[default]
    Original,
    Name(Uuid),
    Blocked,
}

pub struct Seat {
    pub named: Named,
    pub product: Option<String>,
    pub chosen: bool,
    pub owned: bool,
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
    !body.contains('@') && body.contains([',', '，', '、', '아', '야', 'ᅡ', 'ᅣ'])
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

/// Use compatibility forms for comparing names only. A spelling still has to
/// match the original opening under the usual NFC and case rules to be called.
fn comparison_key(name: &str) -> String {
    name.chars()
        .filter(|c| !c.is_whitespace())
        .nfkc()
        .collect::<String>()
        .to_lowercase()
}

fn addressed_form(longer: &str, shorter: &str) -> bool {
    matches!(
        longer.strip_prefix(shorter),
        Some("야" | "아" | "이야" | "님" | "씨" | "さん" | "ちゃん" | "くん")
    )
}

/// Only a seat may be called. Visible agents elsewhere count only in lists.
/// Choose among all matching seats before the server checks the winner's gates.
pub fn room_call(body: &str, seats: &[Seat], elsewhere: &[Named]) -> Call {
    if !might_call(body) {
        return Call::Original;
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
        return Call::Original;
    };
    if tag_only(name)
        || names.iter().any(|(next, _)| list_continues(after, next))
        || elsewhere
            .iter()
            .flat_map(Named::names)
            .any(|next| list_continues(after, &normalized(next)))
    {
        return Call::Original;
    }

    let mut targets: Vec<_> = names
        .iter()
        .filter(|(other, seat)| other == name && seat.named.is_agent)
        .map(|(_, seat)| *seat)
        .collect();
    // Spellings of the same seat are adjacent, including duplicate aliases.
    targets.dedup_by_key(|seat| seat.named.member_id);
    let key = comparison_key(name);
    for (other, seat) in &names {
        if targets.is_empty() && !seat.named.is_agent {
            continue;
        }
        let spelling = comparison_key(other);
        if addressed_form(&key, &spelling)
            || addressed_form(&spelling, &key)
            || (key == spelling
                && !targets
                    .iter()
                    .any(|t| t.named.member_id == seat.named.member_id))
        {
            return Call::Blocked;
        }
    }

    if targets.iter().any(|seat| seat.chosen) {
        targets.retain(|seat| seat.chosen);
    } else if targets.iter().any(|seat| seat.owned) {
        targets.retain(|seat| seat.owned);
    }
    match targets.as_slice() {
        [] => Call::Original,
        [seat] => Call::Name(seat.named.member_id),
        _ => Call::Blocked,
    }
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
        }
    }

    #[test]
    fn forms_of_address_are_checked_in_both_directions() {
        for ending in ["야", "아", "이야", "님", "씨", "さん", "ちゃん", "くん"] {
            let longer = format!("코메토{ending}");
            let mut seats = [seat(1, "코메토", &[]), seat(2, &longer, &[])];
            assert_eq!(
                room_call(&format!("{longer}, 확인"), &seats, &[]),
                Call::Blocked,
                "{ending}"
            );
            seats[1].named.is_agent = false;
            assert_eq!(
                room_call("코메토, 확인", &seats, &[]),
                Call::Blocked,
                "{ending}"
            );
        }
    }

    #[test]
    fn product_and_alias_comparisons_ignore_case_spacing_width_and_composition() {
        let mut helper = seat(1, "비서", &["Músa"]);
        helper.product = Some("muse".into());
        let mut seats = [
            helper,
            seat(
                2,
                "상대",
                &["Ｍu SE　님", "ＭU\u{301} saちゃん", "뮤 즈 야"],
            ),
        ];
        for line in [
            "Ｍu SE　님, help",
            "ＭU\u{301} saちゃん、確認",
            "뮤 즈 야, 확인",
        ] {
            assert_eq!(room_call(line, &seats, &[]), Call::Blocked, "{line}");
        }
        seats[1].named.is_agent = false;
        for line in ["Muse, help", "Músa, aide", "뮤즈야"] {
            assert_eq!(room_call(line, &seats, &[]), Call::Blocked, "{line}");
        }
    }

    #[test]
    fn at_signs_always_use_the_original_message() {
        let seats = [seat(1, "코메토", &[])];
        for body in [
            "코메토야, user@example.org",
            "코메토야, `@민수`",
            "코메토, @",
            "“@민수",
            "`@민수",
            "Fwd: @민수",
        ] {
            assert_eq!(room_call(body, &seats, &[]), Call::Original, "{body}");
            assert!(!might_call(body), "{body}");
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
            let actual = match room_call(yes, &seats, &[]) {
                Call::Original if crate::contains_mention(yes, "muse2", "", Uuid::from_u128(2)) => {
                    2
                }
                Call::Name(id) => id.as_u128(),
                other => panic!("{yes}: {other:?}"),
            };
            assert_eq!(actual, id, "{yes}");
            assert!(!matches!(room_call(no, &seats, &[]), Call::Name(_)), "{no}");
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
                    room_call(words, std::slice::from_ref(&agent), &[]),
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
        for text in ["코메토야", "  MU\u{301}SA, bien", "코메토야, 도담아"] {
            assert_eq!(
                room_call(text, &seats, &[]),
                Call::Name(Uuid::from_u128(1)),
                "{text}"
            );
        }
        for text in [
            "코메토, mail@example.com",
            "코메토, `@도담`",
            "코메토야\n> @도담",
            "코메토, [@도담](https://example.org/@x)",
            "코메토, “@도담”",
            "코메토야\n---------- Forwarded message ---------\n@도담",
            "코메토, https://example.org/@도담",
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
            assert!(
                !matches!(room_call(text, &seats, &[]), Call::Name(_)),
                "{text}"
            );
        }
    }
}
