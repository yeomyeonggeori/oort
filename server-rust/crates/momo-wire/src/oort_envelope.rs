//! The shape every oort credential envelope shares: `momo_<name>_v<digits>.<segment>[.<segment>…]`
//! (agent bearers, pairing values, invite codes and tickets, OAuth values, developer tokens, webhook
//! secrets).
//!
//! Redactors ask for the **shape**, never for a list of prefixes (ADR-0162 증보 18 「가리는 자리」): each
//! list used to know a different few, so a credential without an expiry could pass through a relay
//! that had only heard of webhook secrets.

use std::ops::Range;

/// What every envelope starts with.
const HEAD: &str = "momo_";

/// Bytes of `text` that may stand in an envelope's name and version, from its start on.
fn name_len(text: &str) -> usize {
    text.bytes()
        .take_while(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
        .count()
}

/// Bytes of the envelope that starts exactly at `text`, dots and every segment included, or `None`.
/// It is matched wherever it starts, so `…#momo_ainv_v1.…` inside an address is found too.
pub fn oort_envelope_len(text: &str) -> Option<usize> {
    let name_and_rest = text.strip_prefix(HEAD)?;
    let head_len = name_len(name_and_rest);
    if !name_and_rest[head_len..].starts_with('.') {
        return None;
    }
    let (name, version) = name_and_rest[..head_len].rsplit_once("_v")?;
    if name.is_empty() || version.is_empty() || !version.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut end = HEAD.len() + head_len;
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
    (end > HEAD.len() + head_len).then_some(end)
}

/// Where each oort envelope of `text` stands, first to last, in one pass whatever the text says. One that starts inside
/// another is part of it: both end at the same place. A name that is no envelope's is stepped over whole, for whatever
/// starts inside it ends as it does and is none either.
pub fn oort_envelopes(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    let mut from = 0;
    std::iter::from_fn(move || loop {
        let at = from + text[from..].find(HEAD)?;
        if let Some(length) = oort_envelope_len(&text[at..]) {
            from = at + length;
            return Some(at..from);
        }
        from = at + name_len(&text[at..]);
    })
}

/// Replace every oort envelope in `text` with `mark`.
pub fn mask_oort_envelopes(text: &str, mark: &str) -> String {
    mask_oort_envelopes_but(text, mark, |_| false)
}

/// [`mask_oort_envelopes`], except the envelopes `keep` says to leave.
pub fn mask_oort_envelopes_but(text: &str, mark: &str, keep: impl Fn(&str) -> bool) -> String {
    let mut out = String::with_capacity(text.len());
    let mut from = 0;
    for envelope in oort_envelopes(text) {
        if keep(&text[envelope.clone()]) {
            continue;
        }
        out.push_str(&text[from..envelope.start]);
        out.push_str(mark);
        from = envelope.end;
    }
    out.push_str(&text[from..]);
    out
}

/// Does `text` carry an oort envelope anywhere?
pub fn contains_oort_envelope(text: &str) -> bool {
    oort_envelopes(text).next().is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A text that says the start of an envelope over and over is read once, and not once for each of them.
    #[test]
    fn a_long_text_of_nothing_but_starts_is_read_in_one_pass() {
        for (unit, times, found) in [
            ("momo_ainv_v1.", 60_000, 1),
            ("momo_", 60_000, 0),
            ("momo_,", 300_000, 0),
            ("momo_x_v1 ", 60_000, 0),
            ("momo_x_v1.a,", 60_000, 60_000),
        ] {
            let text = unit.repeat(times);
            let started = std::time::Instant::now();
            assert_eq!(oort_envelopes(&text).count(), found, "{unit}");
            let took = started.elapsed();
            assert!(took.as_secs() < 5, "{unit}: {took:?}");
            assert_eq!(contains_oort_envelope(&text), found > 0, "{unit}");
            assert_eq!(
                mask_oort_envelopes(&text, "[x]").matches("[x]").count(),
                found,
                "{unit}"
            );
        }
    }

    #[test]
    fn what_is_to_be_kept_stays_whole_among_the_rest() {
        let text = "가 momo_pair_v1.a.b 나 momo_wake_v1.a.b.c, momo_pair_v1.d";
        let keep = |envelope: &str| envelope.starts_with("momo_pair_v1.");
        assert_eq!(
            mask_oort_envelopes_but(text, "[x]", keep),
            "가 momo_pair_v1.a.b 나 [x], momo_pair_v1.d"
        );
        assert_eq!(mask_oort_envelopes(text, "[x]"), "가 [x] 나 [x], [x]");
    }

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
