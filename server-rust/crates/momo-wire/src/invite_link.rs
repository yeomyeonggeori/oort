//! The shape of a **live invite link** in a message, and the one masking of it (#4965). It lives here so every crate
//! that hands out a copy of a message's words uses the same function; what the marked message is, and which reads mask,
//! is `momo_messaging::invite_link`'s.

use std::borrow::Cow;

/// What a model-bound projection says where a link was.
pub const PLACEHOLDER: &str = "[초대 링크]";

/// The shortest invite code this module follows to a second place in the text. The server's are 22 characters or
/// more (migration 003); anything shorter could be an ordinary word.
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

/// `text` with every join link replaced by [`PLACEHOLDER`], and with it every other word that spells the code of
/// one (the 「초대 코드」 line of the invite card). Words are what white space separates, and white space is kept as
/// it was. Borrows when there is nothing to mask.
pub fn mask_links(text: &str) -> Cow<'_, str> {
    mask_links_at(text, 0).0
}

/// [`mask_links`], and where the character at `at` (0-based, counted in characters) of `text` went. A
/// character inside a masked word went to the start of its placeholder.
pub fn mask_links_at(text: &str, at: usize) -> (Cow<'_, str>, usize) {
    let codes: Vec<String> = text.split_whitespace().filter_map(link_code).collect();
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
        let masked = link_code(word).is_some() || spells_a_code(word);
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

    #[test]
    fn a_position_follows_its_character_through_the_mask() {
        let text = format!("가 {LINK} 나다 {LINK}\n라");
        let masked = mask_links(&text).into_owned();
        for (at, c) in text.chars().enumerate() {
            let (same, moved) = mask_links_at(&text, at);
            assert_eq!(same, masked);
            let landed = masked.chars().nth(moved).expect("inside the masked text");
            assert!(landed == c || landed == '[', "{at}: {c} -> {landed}");
        }
        let at = |needle: &str, text: &str| text[..text.find(needle).unwrap()].chars().count();
        assert_eq!(mask_links_at(&text, at("다", &text)).1, at("다", &masked));
        assert_eq!(mask_links_at(&text, at("라", &text)).1, at("라", &masked));
        assert_eq!(mask_links_at("가나", 1), (Cow::Borrowed("가나"), 1));
    }
}
