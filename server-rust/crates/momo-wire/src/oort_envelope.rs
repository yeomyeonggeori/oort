//! The shape every oort credential envelope shares: `momo_<name>_v<digits>.<segment>[.<segment>…]`
//! (agent bearers, pairing values, invite codes and tickets, OAuth values, developer tokens, webhook
//! secrets).
//!
//! Redactors ask for the **shape**, never for a list of prefixes (ADR-0162 증보 18 「가리는 자리」): each
//! list used to know a different few, so a credential without an expiry could pass through a relay
//! that had only heard of webhook secrets.

/// Bytes of the envelope that starts exactly at `text`, dots and every segment included, or `None`.
/// It is matched wherever it starts, so `…#momo_ainv_v1.…` inside an address is found too.
pub fn oort_envelope_len(text: &str) -> Option<usize> {
    let name_and_rest = text.strip_prefix("momo_")?;
    let head_len = name_and_rest.find('.')?;
    let (name, version) = name_and_rest[..head_len].rsplit_once("_v")?;
    let named = !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    if !named || version.is_empty() || !version.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut end = "momo_".len() + head_len;
    loop {
        let segment = text[end..].strip_prefix('.').map_or(0, |rest| {
            rest.bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'~'))
                .count()
        });
        if segment == 0 {
            break;
        }
        end += 1 + segment;
    }
    (end > "momo_".len() + head_len).then_some(end)
}

/// Replace every oort envelope in `text` with `mark`.
pub fn mask_oort_envelopes(text: &str, mark: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("momo_") {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        if let Some(length) = oort_envelope_len(rest) {
            out.push_str(mark);
            rest = &rest[length..];
        } else {
            out.push_str("momo_");
            rest = &rest["momo_".len()..];
        }
    }
    out.push_str(rest);
    out
}

/// Does `text` carry an oort envelope anywhere?
pub fn contains_oort_envelope(text: &str) -> bool {
    text.match_indices("momo_")
        .any(|(at, _)| oort_envelope_len(&text[at..]).is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shape_is_found_whole_and_words_like_it_are_left_alone() {
        let body = "00000000-0000-7000-8000-000000000001.AAAA-bbbb_cccc";
        for name in [
            "agent", "pair", "ainv", "aclm", "oauth_at", "devr", "future2",
        ] {
            let envelope = format!("momo_{name}_v1.{body}");
            assert_eq!(oort_envelope_len(&envelope), Some(envelope.len()));
            let text = format!("https://x.test/v1/agent-invites/1#{envelope}. 끝");
            assert_eq!(
                mask_oort_envelopes(&text, "[x]"),
                "https://x.test/v1/agent-invites/1#[x]. 끝"
            );
        }
        for plain in [
            "momo_app.agent_invite",
            "momo_agent_v1",
            "momo_agent_v1.",
            "momo_agent_v1.…",
            "momo__v.x",
            "momo.push_system.v1",
            "momo_notifier 역할",
        ] {
            assert!(!contains_oort_envelope(plain), "{plain}");
            assert_eq!(mask_oort_envelopes(plain, "[x]"), plain);
        }
    }
}
