//! The shape of a **live invite** in a message, and the one masking of it (#4965, #8079): a person's invite link, and an
//! oort credential envelope — the agent invite code `momo_ainv_v1.…` and everything else of that shape
//! ([`crate::oort_envelope`]). It lives here so every crate that hands out a copy of a message's words uses the same
//! function; what the marked message is, and which reads mask, is `momo_messaging::invite_link`'s.
//!
//! **What the app reads as an invite is masked** (ADR-0243 D12): whatever the path is, a `code` parameter with an invite
//! code in it. `tests/fixtures/invite_link_shapes.json` is the list of shapes this rule is held to; the copies a screen
//! makes are to be held to the same one. An address that is not an invite and says `code=` with a value of that shape is
//! masked too; only a copy is, and the message itself is as it was written.

use std::borrow::Cow;

use serde_json::Value;

use crate::oort_envelope::oort_envelopes;

/// What a model-bound projection says where a link was.
pub const PLACEHOLDER: &str = "[초대 링크]";

/// The shortest invite code this module follows to a second place in the text, and the shortest body an envelope has.
/// The server's codes are 22 characters or more (migration 003) and an agent invite's body is 80; anything shorter
/// could be an ordinary word, or a file called `momo_logo_v2.png`.
const CODE_MIN: usize = 16;

/// The shortest code the server makes for a person's invite: 16 bytes (migration 003). They run to 86 characters; a
/// longer run is a code with something written straight after it.
const PERSON_CODE_MIN: usize = 22;

/// A character a paste brings along and nobody sees: zero-width spaces and joiners, direction marks, the byte order
/// mark. The app drops them and then reads the link (`INVISIBLE` of
/// `packages/momo-core/src/features/auth/entryInput.ts`), and a card that quotes a message drops a few more, so a word
/// is judged without any of them. `momo_messaging::search` asks the database for the bodies that have one.
fn is_invisible(c: char) -> bool {
    matches!(
        c,
        '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}'
    )
}

/// `word` as the app reads it.
fn visible(word: &str) -> Cow<'_, str> {
    if word.contains(is_invisible) {
        Cow::Owned(word.chars().filter(|c| !is_invisible(*c)).collect())
    } else {
        Cow::Borrowed(word)
    }
}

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

/// White space as the app has it, which is what parts one word from the next. U+0085 is none: an address that has one
/// goes on after it.
fn is_space(c: char) -> bool {
    c.is_whitespace() && c != '\u{85}'
}

fn is_code(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_')
}

/// Every invite code the addresses in `word` give away; empty when it holds no invite. Two rules, and either will do:
///
/// * `code=` with an invite code after it. The app does not look at the path, so nothing here does: `/join?code=`,
///   `/?code=`, `#/connect?code=`, `oort://join?server=…&code=`, any of them percent-encoded or wrapped in another
///   address (`?join=`). Only the tail of a longer key is not one (`postcode=`).
/// * a join link (`join?`) with a `code`, however short: it says it is an invite.
///
/// `cut` is a word whose end was taken off ([`mask_links_of_first`]): there the start of a code is one already.
fn link_codes(word: &str, cut: bool) -> Vec<String> {
    if !word.contains('%') && !word.to_ascii_lowercase().contains("code=") {
        return Vec::new();
    }
    let text = unescaped(word);
    let mut codes = address_codes(&text, cut);
    // What the app reads past, and only an escape kept from `visible` and from the ends of the word: a character nobody
    // sees, and the tab and the line breaks an address is read without. Read both ways, for with them gone a code may
    // run into what followed it.
    let read_past = |c: char| is_invisible(c) || matches!(c, '\t' | '\n' | '\r');
    if text.contains(read_past) {
        codes.extend(address_codes(&text.replace(read_past, ""), cut));
    }
    codes
}

/// [`link_codes`] of a word whose escapes are read.
fn address_codes(text: &str, cut: bool) -> Vec<String> {
    let lower = text.to_ascii_lowercase();
    let mut codes = Vec::new();
    for (at, key) in lower.match_indices("code=") {
        if text[..at].ends_with(is_code) {
            continue;
        }
        // A `+` is a space in a query, and the app trims the value.
        let value =
            text[at + key.len()..].trim_start_matches(|c: char| c == '+' || c.is_whitespace());
        let code = &value[..value.find(|c| !is_code(c)).unwrap_or(value.len())];
        // An escape the cut went through is not a character that ends the code.
        let rest = &value[code.len()..];
        let open = cut && (rest.is_empty() || (rest.starts_with('%') && rest.len() < 3));
        if code.len() >= if open { 1 } else { PERSON_CODE_MIN } {
            codes.push(code.to_string());
        }
    }
    codes.extend(join_link_code(text, &lower));
    codes
}

/// The `code` of a join link, whatever it is, or `None` when `text` is not one: it has `join?` and, anywhere after it,
/// a `code` parameter.
fn join_link_code(text: &str, lower: &str) -> Option<String> {
    let query = lower.find("join?").or_else(|| lower.find("join/?"))?;
    let (mut at, mut code) = (query, None);
    for part in text[query..].split(['?', '&', '#']) {
        if lower[at..].starts_with("code=") {
            code = Some(part["code=".len()..].to_string());
        }
        at += part.len() + 1;
    }
    code.map(|code| code.chars().take_while(|c| is_code(*c)).collect())
}

/// The secret half of every oort envelope in `text`: what stands after its last dot. Its name is read in any case (a
/// keyboard may have made it `Momo_…`), which moves no byte.
fn envelope_codes(text: &str) -> Vec<String> {
    let lower = text.to_ascii_lowercase();
    let codes = oort_envelopes(&lower).filter_map(|envelope| {
        let (_, body) = text[envelope].split_once('.')?;
        (body.len() >= CODE_MIN).then(|| body.rsplit('.').next().unwrap_or(body).to_string())
    });
    codes.collect()
}

/// Every code one word gives away: an invite link's, and an envelope's however it is written — alone, after the `#` of an
/// agent invite's address, between brackets, percent-encoded. Empty when the word holds neither.
///
/// A word without `momo_`, `code=`, a percent sign and an invisible character holds neither: the search statement asks
/// the database for the bodies that have one of the four (`momo_messaging::search`).
fn codes_in(word: &str, cut: bool) -> Vec<String> {
    let word = visible(word);
    let mut codes = link_codes(&word, cut);
    codes.extend(envelope_codes_in(&word));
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

/// Is `address` a person's invite, in any of the ways [`mask_links`] knows? The link preview asks this before it goes to
/// an address: an invite has no card, whichever server it is of, and is not read for one (ADR-0243 D12). Ask about the
/// whole address — the app reads a code after the `#` too.
pub fn address_is_invite(address: &str) -> bool {
    !link_codes(&visible(address), false).is_empty()
}

/// Does `address` give away an oort envelope, in any of the ways [`mask_links`] knows? The link preview asks this about
/// what it would send.
pub fn address_holds_envelope(address: &str) -> bool {
    !envelope_codes_in(address).is_empty()
}

/// `text` with every invite link and every oort envelope replaced by [`PLACEHOLDER`], and with it every other word that
/// spells the code of one (the 「초대 코드」 line of the invite card). Words are what white space ([`is_space`])
/// separates, and white space is kept as it was. Borrows when there is nothing to mask.
pub fn mask_links(text: &str) -> Cow<'_, str> {
    mask_links_at(text, 0).0
}

/// [`mask_links`] of a text a statement read only the first `read` characters of. When it is that long its last word may
/// be the start of a longer one, with the start of a code in it, too short to be known for one.
pub fn mask_links_of_first(text: &str, read: usize) -> Cow<'_, str> {
    masked(text, 0, text.chars().count() >= read).0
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
    masked(text, at, false)
}

/// [`mask_links_at`]; `cut` says the text ends where a longer one was cut.
fn masked(text: &str, at: usize, cut: bool) -> (Cow<'_, str>, usize) {
    let pieces: Vec<(&str, &str, Vec<String>)> = text
        .split_inclusive(is_space)
        .map(|piece| {
            let word = piece.trim_end_matches(is_space);
            // Only the last piece has no white space after it: the word a cut may have gone through.
            let open = cut && word.len() == piece.len();
            (piece, word, codes_in(word, open))
        })
        .collect();
    if pieces.iter().all(|(_, _, codes)| codes.is_empty()) {
        return (Cow::Borrowed(text), at);
    }
    let spells_a_code = |word: &str| {
        let word = visible(word);
        let mut long = pieces
            .iter()
            .flat_map(|(_, _, codes)| codes)
            .filter(|code| code.len() >= CODE_MIN);
        long.any(|code| word.contains(code.as_str()))
    };
    let mut out = String::with_capacity(text.len());
    let (mut read, mut written, mut moved) = (0, 0, None);
    for (piece, word, codes) in &pieces {
        let masked = !codes.is_empty() || spells_a_code(word);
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
    use momo_test_support::{invite_lookalikes, invite_placeholder, invite_shapes, InviteShape};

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
    fn every_shape_the_app_takes_for_an_invite_leaves_no_code_in_a_copy() {
        assert_eq!(invite_placeholder(), PLACEHOLDER);
        let shapes = invite_shapes();
        assert!(shapes.len() >= 90, "{}", shapes.len());
        for InviteShape {
            name, text, copy, ..
        } in shapes
        {
            assert_eq!(mask_links(&text), copy, "{name}");
            // Between other words, on its own line and inside a JSON value alike.
            let said = format!("앞말 {text}\n뒷말");
            assert_eq!(mask_links(&said), format!("앞말 {copy}\n뒷말"), "{name}");
            let mut value = serde_json::json!({"body": [text]});
            mask_links_in(&mut value);
            assert_eq!(value, serde_json::json!({"body": [copy]}), "{name}");
        }
        for InviteShape { name, text, .. } in invite_lookalikes() {
            assert!(matches!(mask_links(&text), Cow::Borrowed(_)), "{name}");
        }
    }

    /// What a card that quotes a message takes out of it is not what keeps a code from being seen for one.
    #[test]
    fn no_character_nobody_sees_hides_a_code_from_the_rule() {
        for hidden in ('\u{200B}'..='\u{200F}')
            .chain('\u{202A}'..='\u{202E}')
            .chain('\u{2060}'..='\u{2069}')
            .chain(['\u{FEFF}'])
        {
            for at in 0.."?code=Ab3-_xYz0123456789abcd".len() {
                let (head, tail) = "?code=Ab3-_xYz0123456789abcd".split_at(at);
                let address = format!("https://oort.example/{head}{hidden}{tail}");
                assert_eq!(mask_links(&address), PLACEHOLDER, "{hidden:?} {at}");
            }
        }
    }

    /// The link preview's question, about one address and not about the words around it.
    #[test]
    fn an_address_that_is_an_invite_is_known_for_one() {
        let shapes = invite_shapes();
        let addresses = shapes.iter().filter(|shape| !shape.text.contains(is_space));
        let mut asked = 0;
        for shape in addresses {
            assert!(address_is_invite(&shape.text), "{}", shape.name);
            asked += 1;
        }
        assert!(asked >= 60, "{asked}");
        for shape in invite_lookalikes() {
            assert!(!address_is_invite(&shape.text), "{}", shape.name);
        }
        // An agent's invite is asked about apart: its page may be read without what is after the `#`.
        assert!(!address_is_invite(&agent_invites()[0]));
    }

    /// Where a statement read only the start of a text, the link may stop anywhere in its code.
    #[test]
    fn the_start_of_a_code_at_the_end_of_a_cut_text_is_masked() {
        let code = "Ab3-_xYz0123456789abcdefghijKLmn";
        for address in [
            "https://oort.example/?code=",
            "https://oort.example/#/connect?code=",
            "https%3A%2F%2Foort.example%2F%3Fcode%3D",
        ] {
            for shown in 1..=code.len() {
                let text = format!("앞말 {address}{}", &code[..shown]);
                let read = text.chars().count();
                let copy = mask_links_of_first(&text, read);
                assert_eq!(copy, format!("앞말 {PLACEHOLDER}"), "{address} {shown}");
                // Shorter than what was asked for: nothing was cut, and a short code is a word.
                let whole = mask_links_of_first(&text, read + 1);
                assert_eq!(
                    whole.contains(PLACEHOLDER),
                    shown >= 22,
                    "{address} {shown}"
                );
            }
        }
        // The cut went through the escape of a character of the code.
        for broken in ["%", "%4"] {
            let text = format!("https://oort.example/?code=Ab3{broken}");
            assert_eq!(
                mask_links_of_first(&text, text.chars().count()),
                PLACEHOLDER,
                "{broken}"
            );
        }
        // A word that is whole is judged as ever, and so is a last one that holds no code.
        for plain in [
            "https://oort.example/?code=Ab3 끝",
            "https://oort.example/?code=",
            "https://oort.example/?postcode=045",
            "그냥 긴 글",
        ] {
            assert!(
                matches!(
                    mask_links_of_first(plain, plain.chars().count()),
                    Cow::Borrowed(_)
                ),
                "{plain}"
            );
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
        assert!(
            !address_holds_envelope(LINK),
            "a person's invite is asked about apart"
        );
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

    /// ADR-0162 증보 22 WK4 (#8092): a wake address that somebody pastes is in no copy of the message, its key said on its own
    /// goes with it, and no link preview is sent to it.
    #[test]
    fn a_wake_address_leaves_no_character_in_any_copy() {
        let address = format!(
            "/v1/agent-wake?k=momo_wake_v1.0198c0de-0000-7000-8000-000000000001.AbCdEfGhIjKlMnOpQrStUv.{HALF}"
        );
        let escaped = address
            .replace('/', "%2F")
            .replace('?', "%3F")
            .replace('=', "%3D");
        for spelling in [
            address.clone(),
            format!("https://oort.example{address}"),
            format!("\"https://oort.example{address}\","),
            format!("https://go.example/r?to=https%3A%2F%2Foort.example{escaped}"),
        ] {
            assert_eq!(
                mask_links(&format!("훅에 {spelling} 넣었어요 {HALF}")),
                format!("훅에 {PLACEHOLDER} 넣었어요 {PLACEHOLDER}"),
                "{spelling}"
            );
            assert!(address_holds_envelope(&spelling), "{spelling}");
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
