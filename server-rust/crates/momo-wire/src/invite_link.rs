//! The shape of a **live invite** in a message, and the one masking of it (#4965, #8079): a person's join link, and an
//! oort credential envelope — the agent invite code `momo_ainv_v1.…` and everything else of that shape
//! ([`crate::oort_envelope`]). It lives here so every crate that hands out a copy of a message's words uses the same
//! function; what the marked message is, and which reads mask, is `momo_messaging::invite_link`'s.

use std::borrow::Cow;

use serde_json::Value;

use crate::oort_envelope::oort_envelope_len;

/// What a model-bound projection says where a link was.
pub const PLACEHOLDER: &str = "[초대 링크]";

/// The shortest invite code this module follows to a second place in the text, and the shortest body an envelope has.
/// The server's codes are 22 characters or more (migration 003) and an agent invite's body is 80; anything shorter
/// could be an ordinary word, or a file called `momo_logo_v2.png`.
const CODE_MIN: usize = 16;

/// `text` with its percent escapes read, as often as they were nested (a link inside a `?join=` or a `mailto:`).
fn unescaped(text: &str) -> String {
    let mut out = text.to_string();
    for _ in 0..3 {
        let bytes = out.as_bytes();
        let mut read = Vec::with_capacity(bytes.len());
        let mut at = 0;
        while at < bytes.len() {
            let hex = |i: usize| bytes.get(i).and_then(|b| char::from(*b).to_digit(16));
            match (bytes[at], hex(at + 1), hex(at + 2)) {
                (b'%', Some(high), Some(low)) => {
                    read.push((high * 16 + low) as u8);
                    at += 3;
                }
                (byte, ..) => {
                    read.push(byte);
                    at += 1;
                }
            }
        }
        let next = String::from_utf8_lossy(&read).into_owned();
        if next == out {
            break;
        }
        out = next;
    }
    out
}

/// The `code` of a join link, or `None` when this token is not one. A join link has `join?` and, anywhere after it,
/// a `code` parameter: the server's `{origin}/join?code=…`, the `oort://join?server=…&code=…` the app copies, the
/// `momo://` ones before it, and any of them percent-encoded or wrapped in another address.
fn link_code(token: &str) -> Option<String> {
    let lower = token.to_ascii_lowercase();
    if !(lower.contains("join") && lower.contains("code")) {
        return None;
    }
    let token = unescaped(token);
    let lower = token.to_ascii_lowercase();
    let query = lower.find("join?").or_else(|| lower.find("join/?"))?;
    let (mut at, mut code) = (query, None);
    for part in token[query..].split(['?', '&', '#']) {
        if lower[at..].starts_with("code=") {
            code = Some(part["code=".len()..].to_string());
        }
        at += part.len() + 1;
    }
    let is_code = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_');
    code.map(|code| code.chars().take_while(|c| is_code(*c)).collect())
}

/// The secret half of every oort envelope in `text`: what stands after its last dot. Its name is read in any case (a
/// keyboard may have made it `Momo_…`), which moves no byte.
fn envelope_codes(text: &str) -> Vec<String> {
    let lower = text.to_ascii_lowercase();
    let codes = lower.match_indices("momo_").filter_map(|(at, _)| {
        let envelope = &text[at..at + oort_envelope_len(&lower[at..])?];
        let (_, body) = envelope.split_once('.')?;
        (body.len() >= CODE_MIN).then(|| body.rsplit('.').next().unwrap_or(body).to_string())
    });
    codes.collect()
}

/// Every code one word gives away: a join link's, and an envelope's however it is written — alone, after the `#` of an
/// agent invite's address, between brackets, percent-encoded. Empty when the word holds neither.
///
/// A word with neither `momo_` nor a percent sign in it holds no envelope: the search statement asks the database for
/// the bodies that have one of the two (`momo_messaging::search`).
fn codes_in(word: &str) -> Vec<String> {
    let mut codes: Vec<String> = link_code(word).into_iter().collect();
    codes.extend(envelope_codes_in(word));
    codes
}

/// The envelopes' share of [`codes_in`].
fn envelope_codes_in(word: &str) -> Vec<String> {
    let mut codes = envelope_codes(word);
    if word.contains('%') {
        codes.extend(envelope_codes(&unescaped(word)));
    }
    codes
}

/// Does `address` give away an oort envelope, in any of the ways [`mask_links`] knows? The link preview asks this
/// before it goes to an address. A person's join link is not one: its page is the server's own, and it has a card.
pub fn address_holds_envelope(address: &str) -> bool {
    !envelope_codes_in(address).is_empty()
}

/// `text` with every join link and every oort envelope replaced by [`PLACEHOLDER`], and with it every other word that
/// spells the code of one (the 「초대 코드」 line of the invite card). Words are what white space separates, and white
/// space is kept as it was. Borrows when there is nothing to mask.
pub fn mask_links(text: &str) -> Cow<'_, str> {
    mask_links_at(text, 0).0
}

/// [`mask_links`] over every string inside `value`, at any depth. Object keys stay.
pub fn mask_links_in(value: &mut Value) {
    match value {
        Value::String(text) => {
            if let Cow::Owned(masked) = mask_links(text) {
                *text = masked;
            }
        }
        Value::Array(items) => items.iter_mut().for_each(mask_links_in),
        Value::Object(map) => map.values_mut().for_each(mask_links_in),
        _ => {}
    }
}

/// [`mask_links`], and where the character at `at` (0-based, counted in characters) of `text` went. A
/// character inside a masked word went to the start of its placeholder.
pub fn mask_links_at(text: &str, at: usize) -> (Cow<'_, str>, usize) {
    let codes: Vec<String> = text.split_whitespace().flat_map(codes_in).collect();
    if codes.is_empty() {
        return (Cow::Borrowed(text), at);
    }
    let spells_a_code = |word: &str| {
        let mut long = codes.iter().filter(|code| code.len() >= CODE_MIN);
        long.any(|code| word.contains(code.as_str()))
    };
    let mut out = String::with_capacity(text.len());
    let (mut read, mut written, mut moved) = (0, 0, None);
    for piece in text.split_inclusive(char::is_whitespace) {
        let word = piece.trim_end_matches(char::is_whitespace);
        let masked = !codes_in(word).is_empty() || spells_a_code(word);
        let shown = if masked { PLACEHOLDER } else { word };
        let (was, is) = (word.chars().count(), shown.chars().count());
        let length = piece.chars().count();
        if (read..read + length).contains(&at) {
            let inside = at - read;
            moved = Some(match (masked, inside < was) {
                (false, _) => written + inside,
                (true, true) => written,
                (true, false) => written + is + (inside - was),
            });
        }
        out.push_str(shown);
        out.push_str(&piece[word.len()..]);
        read += length;
        written += is + (length - was);
    }
    (Cow::Owned(out), moved.unwrap_or(written))
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINK: &str = "https://oort.example/join?code=Ab3-_xQ7zK9";

    #[test]
    fn a_join_link_is_masked_in_every_spelling_and_other_text_is_not() {
        for spelling in [
            LINK.to_string(),
            "oort://join?code=Ab3-_xQ7zK9&server=https%3A%2F%2Fx".to_string(),
            "momo:join?code=Ab3-_xQ7zK9".to_string(),
            "https://oort.example/JOIN?CODE=Ab3-_xQ7zK9".to_string(),
            "https://oort.example/join%3Fcode%3DAb3-_xQ7zK9".to_string(),
            "링크:https://oort.example/join?code=Ab3-_xQ7zK9".to_string(),
            "momo://join?server=https%3A%2F%2Fx&code=Ab3-_xQ7zK9".to_string(),
            "<OORT://JOIN?SERVER=https%3A%2F%2Fx&CODE=Ab3-_xQ7zK9>".to_string(),
            "[들어오기](https://oort.example/join/?from=a&code=Ab3-_xQ7zK9)".to_string(),
            "https://x/?join=oort%3A%2F%2Fjoin%3Fserver%3Dhttps%253A%252F%252Fx%26code%3DAb3-_xQ7zK9"
                .to_string(),
        ] {
            let said = format!("들어와요 {spelling} 감사해요");
            let masked = mask_links(&said);
            assert_eq!(
                masked,
                format!("들어와요 {PLACEHOLDER} 감사해요"),
                "{spelling}"
            );
            assert!(!masked.contains("Ab3"), "{spelling}");
        }
        // Whitespace (newlines included) survives; text without a link is borrowed untouched.
        let two_lines = format!("첫 줄\n{LINK}\n끝");
        assert_eq!(mask_links(&two_lines), format!("첫 줄\n{PLACEHOLDER}\n끝"));
        for plain in [
            "https://oort.example/join",
            "join the channel",
            "code=1234",
            "https://oort.example/docs?code=1",
            "https://oort.example/join?postcode=04524",
            "oort://join?server=https%3A%2F%2Fteam.example.com",
            "https://code.example/join?from=mail",
            "",
        ] {
            assert!(matches!(mask_links(plain), Cow::Borrowed(_)), "{plain}");
        }
    }

    /// What the app copies, letter for letter: `buildJoinLink` and `inviteCardText` of
    /// `packages/momo-core/src/features/settings/model.ts`. The card spells the code twice.
    #[test]
    fn the_invite_card_the_app_copies_holds_no_code() {
        const CODE: &str = "Ab3-_xYz0123456789abcdefghij01";
        let card = |link: &str, code: &str| {
            format!(
                "여명거리 워크스페이스에 초대해요.\n\n1. oort 앱을 설치하고 아래 링크를 열어요.\n   {link}\n\n\
                 2. 링크가 앱에서 열리지 않으면 직접 입력하세요.\n   서버 주소: https://team.example.com\n   \
                 초대 코드: {code}\n\n이 코드는 2026-12-30까지, 5명까지 쓸 수 있어요."
            )
        };
        let link = format!("oort://join?server=https%3A%2F%2Fteam.example.com&code={CODE}");
        assert_eq!(
            mask_links(&card(&link, CODE)),
            card(PLACEHOLDER, PLACEHOLDER)
        );
        // The code before the link, and beside it, is the same code; a short one is an ordinary word.
        let around = format!("{CODE} {link} 코드:{CODE}, 끝");
        let hidden = format!("{PLACEHOLDER} {PLACEHOLDER} {PLACEHOLDER} 끝");
        assert_eq!(mask_links(&around), hidden);
        assert_eq!(
            mask_links("https://x/join?code=3 방 3개"),
            format!("{PLACEHOLDER} 방 3개")
        );
        // The two templates as the app has them today: when this fails, the shapes above are to be made again.
        let app = include_str!("../../../../packages/momo-core/src/features/settings/model.ts");
        for template in [
            "://join?server=${percentEncode(serverBaseUrl)}&code=${percentEncode(code)}",
            "초대 코드: ${input.code}",
        ] {
            assert!(app.contains(template), "{template}");
        }
    }

    const HALF: &str = "Zq7-_kW2mN8vB4xC6lJ1hG5fD3sA9pO0iU7yT2rE4w1";

    /// Every way the agent invite's code is written down, the address the app copies first (`agentInvitePasteText` of
    /// `packages/momo-core/src/features/hostedAgents/agentInvite.ts`).
    fn agent_invites() -> Vec<String> {
        let code = format!("momo_ainv_v1.0198c0de-0000-7000-8000-000000000001.{HALF}");
        let address = format!(
            "https://oort.example/v1/agent-invites/0198c0de-0000-7000-8000-0000000000aa#{code}"
        );
        // What `encodeURIComponent` does, and what an encoder that spares no mark does.
        let component = |text: &str| {
            text.replace('%', "%25")
                .replace(':', "%3A")
                .replace('/', "%2F")
                .replace('#', "%23")
        };
        let strict = |text: &str| {
            component(text)
                .replace('_', "%5F")
                .replace('.', "%2e")
                .replace('-', "%2D")
        };
        let letters = code.replacen("momo", "%6D%6f%6D%6F", 1);
        let mut all = vec![
            address.clone(),
            code.clone(),
            component(&address),
            strict(&address),
            strict(&code),
            component(&component(&component(&address))),
            letters,
            format!("https://go.example/?to={}", strict(&component(&address))),
        ];
        for (open, close) in [
            ("(", ")"),
            ("「", "」,"),
            ("\"", "\"."),
            ("`", "`"),
            ("<", ">"),
            ("**", "**!"),
            ("코드:", "예요"),
            ("[들어오기](", ")"),
            ("{\"code\":\"", "\"}"),
        ] {
            all.push(format!("{open}{code}{close}"));
            all.push(format!("{open}{address}{close}"));
        }
        all
    }

    #[test]
    fn an_agent_invite_leaves_no_character_of_its_code_in_any_spelling() {
        for spelling in agent_invites() {
            let said = format!("oort 채널 #디자인 초대예요.\n{spelling}\n고마워요");
            assert_eq!(
                mask_links(&said),
                format!("oort 채널 #디자인 초대예요.\n{PLACEHOLDER}\n고마워요"),
                "{spelling}"
            );
            assert!(address_holds_envelope(&spelling), "{spelling}");
            // The secret said on its own beside it goes too, and nothing else does.
            let twice = format!("{HALF} 이 코드예요: {spelling} 끝");
            assert_eq!(
                mask_links(&twice),
                format!("{PLACEHOLDER} 이 코드예요: {PLACEHOLDER} 끝"),
                "{spelling}"
            );
        }
        // Any other oort credential, one cut short by whoever stored it, and two in one word.
        for other in [
            format!("momo_agent_v1.0198c0de-0000-7000-8000-000000000001.{HALF}"),
            format!("momo_pair_v1.0198c0de-0000-7000-8000-000000000001.{HALF}"),
            format!("momo_devr_v1.{HALF}"),
            format!("momo_future9_v12.{HALF}"),
            format!(
                "momo_ainv_v1.0198c0de-0000-7000-8000-000000000001.{}",
                &HALF[..5]
            ),
            format!("momo_hook_v1.{HALF},momo_whsec_v1.{}x", &HALF[..30]),
            format!("Momo_Ainv_v1.0198c0de-0000-7000-8000-000000000001.{HALF}"),
        ] {
            assert_eq!(mask_links(&other), PLACEHOLDER, "{other}");
        }
        assert!(!address_holds_envelope(LINK), "a join link has its card");
        for plain in [
            "momo_logo_v2.png 봐 주세요",
            "momo_app.agent_invite 표",
            "momo_agent_v1 접두",
            "momo_ainv_v1.…",
            "https://oort.example/v1/agent-invites/0198c0de-0000-7000-8000-0000000000aa",
            "50% 할인 100%25 momo",
            HALF,
        ] {
            assert!(matches!(mask_links(plain), Cow::Borrowed(_)), "{plain}");
        }
    }

    #[test]
    fn every_string_of_a_json_value_is_masked_and_its_keys_and_numbers_stay() {
        let invite = &agent_invites()[0];
        let mut value = serde_json::json!({
            "body": format!("봐요 {invite}"),
            "props": {"rows": [{"value": LINK}, "그대로", 7, null, true]},
        });
        mask_links_in(&mut value);
        assert_eq!(
            value,
            serde_json::json!({
                "body": format!("봐요 {PLACEHOLDER}"),
                "props": {"rows": [{"value": PLACEHOLDER}, "그대로", 7, null, true]},
            })
        );
    }

    #[test]
    fn a_position_follows_its_character_through_the_mask() {
        let mut links = agent_invites();
        links.push(LINK.to_string());
        for link in links {
            let text = format!("가 {link} 나다 {link}\n라");
            let masked = mask_links(&text).into_owned();
            for (at, c) in text.chars().enumerate() {
                let (same, moved) = mask_links_at(&text, at);
                assert_eq!(same, masked);
                let landed = masked.chars().nth(moved).expect("inside the masked text");
                assert!(landed == c || landed == '[', "{at}: {c} -> {landed}");
            }
            // A Hangul letter is one character in both texts, wherever the masked word stood.
            let at = |needle: &str, text: &str| text[..text.find(needle).unwrap()].chars().count();
            assert_eq!(
                mask_links_at(&text, at("나다", &text)).1,
                at("나다", &masked)
            );
            assert_eq!(mask_links_at(&text, at("라", &text)).1, at("라", &masked));
        }
        assert_eq!(mask_links_at("가나", 1), (Cow::Borrowed("가나"), 1));
    }
}
