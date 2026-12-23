//! The shape of a **live invite link** in a message, and the one masking of it (#4965). It lives here so every crate
//! that hands out a copy of a message's words uses the same function; what the marked message is, and which reads mask,
//! is `momo_messaging::invite_link`'s.

use std::borrow::Cow;

/// What a model-bound projection says where a link was.
pub const PLACEHOLDER: &str = "[초대 링크]";

/// Does this token spell a join link (the server's `{origin}/join?code=…`, the `oort://` /
/// `momo://` deep links, or a percent-encoded copy)?
fn is_link_token(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    lower.contains("join?code=") || lower.contains("join%3fcode%3d")
}

/// `text` with every join-link token replaced by [`PLACEHOLDER`]. Whitespace is kept as it was.
/// Borrows when there is nothing to mask.
pub fn mask_links(text: &str) -> Cow<'_, str> {
    let any = text.split_whitespace().any(is_link_token);
    if !any {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut token = String::new();
    let flush = |token: &mut String, out: &mut String| {
        if token.is_empty() {
            return;
        }
        if is_link_token(token) {
            out.push_str(PLACEHOLDER);
        } else {
            out.push_str(token);
        }
        token.clear();
    };
    for ch in text.chars() {
        if ch.is_whitespace() {
            flush(&mut token, &mut out);
            out.push(ch);
        } else {
            token.push(ch);
        }
    }
    flush(&mut token, &mut out);
    Cow::Owned(out)
}

/// [`mask_links`], and where the character at `at` (0-based, counted in characters) of `text` went. A
/// character inside a link went to the start of its placeholder.
pub fn mask_links_at(text: &str, at: usize) -> (Cow<'_, str>, usize) {
    let masked = mask_links(text);
    if matches!(masked, Cow::Borrowed(_)) {
        return (masked, at);
    }
    let byte = text
        .char_indices()
        .nth(at)
        .map_or(text.len(), |(byte, _)| byte);
    let token = text[..byte]
        .char_indices()
        .rev()
        .find(|(_, c)| c.is_whitespace())
        .map_or(0, |(start, c)| start + c.len_utf8());
    let before = mask_links(&text[..token]).chars().count();
    let inside = text[token..]
        .split(char::is_whitespace)
        .next()
        .unwrap_or("");
    let moved = if is_link_token(inside) {
        before
    } else {
        before + text[token..byte].chars().count()
    };
    (masked, moved)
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
            "",
        ] {
            assert!(matches!(mask_links(plain), Cow::Borrowed(_)), "{plain}");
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
