//! Cache key for a URL: lowercase host, no fragment, no default port, no
//! trailing slash on a bare path. Query strings stay — two URLs that differ
//! only by `?ref=` are different pages.

use momo_webhook::parse_outbound_url;
use momo_wire::invite_link::{address_holds_envelope, address_is_invite};

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum NormalizeError {
    #[error("not an absolute http(s) URL")]
    Invalid,
    /// A person's invite: whichever server it is of, it has no card and is not read for one
    /// (ADR-0243 D12). The card would keep the workspace's name after the invite is over.
    #[error("an invite address has no card")]
    Invite,
}

/// Normalise for the cache key and for SSRF input. `http` is accepted here
/// (shape only); the fetch guard still refuses it in production, and refuses an invite
/// again on every hop.
pub fn normalize_url(raw: &str) -> Result<String, NormalizeError> {
    // Fragments never hit the wire. Strip them before the outbound parser,
    // which refuses `#` so a stored destination stays honest.
    let trimmed = raw
        .trim()
        .split_once('#')
        .map(|(head, _)| head)
        .unwrap_or(raw.trim());
    // What goes out goes to whoever runs that site, and is kept as the card's key. An invite whose `#` was written
    // `%23`, or that another address wraps, still holds its code here (ADR-0162 증보 18 「가리는 자리」): no request, no card.
    if address_holds_envelope(trimmed) {
        return Err(NormalizeError::Invalid);
    }
    let parsed = parse_outbound_url(trimmed, true).map_err(|_| NormalizeError::Invalid)?;
    if parsed.host.is_empty() {
        return Err(NormalizeError::Invalid);
    }
    // Asked of the whole address and not of what is left of it: the app reads a code after the
    // `#` too.
    if address_is_invite(raw) {
        return Err(NormalizeError::Invite);
    }
    let path = trim_trailing_slash_on_path(&parsed.path_and_query);
    let host = display_host(&parsed.host);
    let default_port = parsed.scheme == "https" && parsed.port == Some(443)
        || parsed.scheme == "http" && parsed.port == Some(80);
    let absolute = match parsed.port {
        Some(port) if !default_port => {
            format!("{}://{host}:{port}{path}", parsed.scheme)
        }
        _ => format!("{}://{host}{path}", parsed.scheme),
    };
    Ok(absolute)
}

fn trim_trailing_slash_on_path(path_and_query: &str) -> String {
    match path_and_query.split_once('?') {
        Some((path, query)) if path != "/" && path.ends_with('/') => {
            format!("{}?{query}", path.trim_end_matches('/'))
        }
        None if path_and_query.ends_with('/') && path_and_query != "/" => {
            path_and_query.trim_end_matches('/').to_string()
        }
        _ => path_and_query.to_string(),
    }
}

fn display_host(host: &str) -> String {
    if host.parse::<std::net::Ipv6Addr>().is_ok() {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lowercases_host_and_drops_fragment_and_default_port() {
        assert_eq!(
            normalize_url("HTTPS://Example.COM:443/a/b#frag").unwrap(),
            "https://example.com/a/b"
        );
        assert_eq!(
            normalize_url("https://example.com/").unwrap(),
            "https://example.com/"
        );
        assert_eq!(
            normalize_url("https://example.com/path/").unwrap(),
            "https://example.com/path"
        );
    }

    #[test]
    fn keeps_query_string() {
        assert_eq!(
            normalize_url("https://example.com/a?x=1&y=2").unwrap(),
            "https://example.com/a?x=1&y=2"
        );
    }

    /// The address the app copies loses its code with the fragment. Written any other way the code would go out in the
    /// request, so there is none.
    #[test]
    fn an_agent_invite_code_never_becomes_part_of_an_address() {
        let half = "Zq7-_kW2mN8vB4xC6lJ1hG5fD3sA9pO0iU7yT2rE4w1";
        let invite = "https://oort.example/v1/agent-invites/0198c0de-0000-7000-8000-0000000000aa";
        let code = format!("momo_ainv_v1.0198c0de-0000-7000-8000-000000000001.{half}");
        assert_eq!(normalize_url(&format!("{invite}#{code}")).unwrap(), invite);
        let encoded = |text: &str| {
            [('%', "%25"), (':', "%3A"), ('/', "%2F"), ('#', "%23")]
                .iter()
                .fold(text.to_string(), |text, (mark, hex)| {
                    text.replace(*mark, hex)
                })
        };
        let whole = encoded(&format!("{invite}#{code}"));
        for address in [
            format!("{invite}%23{code}"),
            format!("{invite}?code={code}"),
            format!("https://go.example/r?to={whole}"),
            format!("https://go.example/r?to={}", encoded(&whole)),
            format!("https://go.example/r?to={}#top", whole.replace('_', "%5F")),
        ] {
            assert!(normalize_url(&address).is_err(), "{address}");
        }
        // A file whose name only looks like one keeps its card.
        let picture = "https://oort.example/momo_logo_v2.png";
        assert_eq!(normalize_url(picture).unwrap(), picture);
    }

    /// ADR-0162 증보 22 (#8092): a preview would look at a wake address in the agent's place, and keep it as the card's key.
    #[test]
    fn a_wake_address_is_no_address_to_read() {
        let last = "x".repeat(43);
        let wake = "momo_wake_v1.0198c0de-0000-7000-8000-000000000001.AbCdEfGhIjKlMnOpQrStUv";
        let address = format!("https://oort.example/v1/agent-wake?k={wake}.{last}");
        assert_eq!(normalize_url(&address), Err(NormalizeError::Invalid));
    }

    #[test]
    fn a_persons_invite_is_no_address_to_read_whatever_shape_it_has() {
        const CODE: &str = "Ab3-_xYz0123456789abcdefghijKLmn";
        for address in [
            "https://oort.example/join?code=",
            "https://oort.example/?code=",
            "https://oort.example/join/team?code=",
            "https://oort.example/#/connect?code=",
            "https://other.example/anything?utm_source=chat&code=",
            "https://go.example/r?to=https%3A%2F%2Foort.example%2Fjoin%3Fcode%3D",
        ] {
            assert_eq!(
                normalize_url(&format!("{address}{CODE}")),
                Err(NormalizeError::Invite),
                "{address}"
            );
        }
        // The same places without a code are pages like any other.
        for page in [
            "https://oort.example/join",
            "https://oort.example/docs?code=1",
        ] {
            assert_eq!(normalize_url(page).unwrap(), page);
        }
    }

    #[test]
    fn refuses_non_http() {
        assert!(normalize_url("ftp://example.com/a").is_err());
        assert!(normalize_url("/relative").is_err());
        assert!(normalize_url("mailto:a@b.com").is_err());
    }
}
