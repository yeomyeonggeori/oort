//! The outbound destination policy — a port of Swift
//! `services/OutboundHTTPPolicy/.../OutboundHTTPPolicy.swift`.
//!
//! An event subscription is an operator-supplied URL that a server-side process
//! will fetch. That is the textbook SSRF shape, and the two-stage answer here is
//! the Swift one, kept whole because both halves are load bearing:
//!
//! 1. [`validated_url`] — the *literal* must be an absolute http(s) URL with no
//!    embedded credentials and no fragment, and its host must not itself be a
//!    private/loopback/reserved literal. Production additionally requires https.
//! 2. [`validated_resolved_addresses`] — **every** DNS answer must be public,
//!    and the checked answers are returned so the caller can pin its connection
//!    to one of them. Checking one answer and connecting to another is the
//!    classic rebinding hole; returning the list is what closes it.
//!
//! Both run at save time (the admin gets a 400 instead of a row that can never
//! deliver) **and again in the sender at delivery time**, because a name that
//! resolved publicly on Tuesday can resolve to 169.254.169.254 on Wednesday.
//! Neither call site is redundant; the first is UX, the second is the guard.
//!
//! The denied set is transcribed rather than reasoned about: `0.0.0.0/8`,
//! `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`,
//! `192.0.2/24`, `192.168/16`, `198.18/16`, `198.19/16`, `198.51/16`,
//! `203.0.113/24`, and everything from `224/4` up; for v6 the unspecified and
//! loopback addresses, multicast, unique-local, link-local, site-local, the
//! documentation prefixes `2001:db8::/32` and `3fff::/20`, Teredo, the discard
//! prefix, IPv4-compatible `::/96`, NAT64 local-use `64:ff9b:1::/48`, and every
//! address that merely carries an IPv4 one (v4-mapped, v4-translated, NAT64
//! `64:ff9b::/96`, 6to4) re-checked as the v4 address it carries (#4829).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use crate::subscriptions::SubscriptionFormat;

/// Canonical Slack Incoming Webhook host (ADR-0233 D9; GovSlack `slack-gov.com`
/// is intentionally excluded).
pub const SLACK_WEBHOOK_HOST: &str = "hooks.slack.com";
/// Canonical Discord Webhook host (ADR-0233 D9; legacy `discordapp.com` and
/// preview hosts `ptb.` / `canary.` are intentionally excluded).
pub const DISCORD_WEBHOOK_HOST: &str = "discord.com";

/// Format-aware destination refusal. Keeps [`OutboundUrlError`] intact for
/// non-subscription callers (`momo-unfurl`, doorbell) while giving Slack and
/// Discord host/path mismatches distinct actionable errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SubscriptionUrlError {
    #[error(transparent)]
    Url(#[from] OutboundUrlError),
    #[error(
        "slack webhook URL must use https://hooks.slack.com/services/<workspace>/<bot>/<token>"
    )]
    InvalidSlackDestination,
    #[error("discord webhook URL must use https://discord.com/api/webhooks/<id>/<token> (legacy discordapp.com is not supported)")]
    InvalidDiscordDestination,
}

/// Why a destination was refused. The variants exist separately because the
/// route turns each into different Korean copy — "use HTTPS" and "that address
/// is private" are different things for an admin to fix.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum OutboundUrlError {
    #[error("webhook URL must be an absolute HTTP(S) URL without credentials or fragment")]
    InvalidUrl,
    #[error("webhook URL must use HTTPS")]
    InsecureHttp,
    #[error("webhook URL resolves to a private or reserved address")]
    PrivateAddress,
    #[error("webhook URL host could not be resolved")]
    ResolutionFailed,
}

/// The parsed, accepted destination. Kept as parts rather than a URL type so
/// this crate needs no URL dependency: the sender rebuilds the request from
/// exactly these fields, and the host is what both the SSRF check and the
/// `target_host` audit column read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboundUrl {
    pub scheme: String,
    pub host: String,
    pub port: Option<u16>,
    /// Path + optional `?query`, already including the leading `/`.
    pub path_and_query: String,
    /// The absolute URL, normalised exactly as it will be requested.
    pub absolute: String,
}

impl OutboundUrl {
    /// `host:port` for the DNS lookup, with the scheme's default port when the
    /// URL named none.
    pub fn authority(&self) -> String {
        let port = self
            .port
            .unwrap_or(if self.scheme == "https" { 443 } else { 80 });
        format!("{}:{}", self.host, port)
    }
}

/// How the guard learns a host's addresses. A trait so tests can drive a
/// rebinding scenario without a resolver that answers differently on demand.
#[allow(async_fn_in_trait)]
pub trait HostResolver: Send + Sync {
    /// Every address `authority` (`host:port`) resolves to, in any order.
    async fn resolve(&self, authority: &str) -> Result<Vec<IpAddr>, OutboundUrlError>;
}

/// `tokio::net::lookup_host` and nothing else.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemHostResolver;

impl HostResolver for SystemHostResolver {
    async fn resolve(&self, authority: &str) -> Result<Vec<IpAddr>, OutboundUrlError> {
        let authority = authority.to_string();
        let addresses = tokio::net::lookup_host(authority)
            .await
            .map_err(|_| OutboundUrlError::ResolutionFailed)?
            .map(|socket| socket.ip())
            .collect::<Vec<_>>();
        if addresses.is_empty() {
            return Err(OutboundUrlError::ResolutionFailed);
        }
        Ok(addresses)
    }
}

/// Maximum destination length — `event_subscription_url_ck` (`1..2048`). Checked
/// here as well so an over-long URL is a 400 rather than a constraint violation
/// rendered as a 500.
pub const MAX_URL_BYTES: usize = 2_048;

/// Stage one, **shape only**: an absolute http(s) URL with no embedded
/// credentials and no fragment, within the column's length bound.
///
/// Deliberately does NOT apply the address policy, and the split is what lets
/// the guard live in exactly one place. The sender needs to turn a stored string
/// into a host and an absolute form *before* it can decide anything (including
/// what to write in the audit's `target_host`), and if that parse also refused
/// private addresses there would be two places refusing them — one of which runs
/// nowhere near the connection it is supposed to protect. So: parse here, refuse
/// in [`validated_url`] (the save path) and in [`validated_resolved_addresses`]
/// (the connect path, immediately before the socket).
///
/// `allow_development_http` is the ONLY way an `http://` destination is accepted
/// and it is off everywhere but a local instance — the caller passes
/// `MOMO_ENV=local && MOMO_EVENT_SUBSCRIPTION_ALLOW_HTTP=1`, the same pair the
/// Swift relay reads (`relay/OutboxRelay/.../Config.swift:66-68`).
pub fn parse_outbound_url(
    raw: &str,
    allow_development_http: bool,
) -> Result<OutboundUrl, OutboundUrlError> {
    let value = raw.trim();
    if value.is_empty() || value.len() > MAX_URL_BYTES {
        return Err(OutboundUrlError::InvalidUrl);
    }
    // A fragment can never be sent on the wire, so a URL carrying one is a
    // destination whose author is describing something other than what will be
    // requested. Swift refuses it; refusing it here keeps the row honest.
    if value.contains('#') {
        return Err(OutboundUrlError::InvalidUrl);
    }
    let (scheme, rest) = value
        .split_once("://")
        .ok_or(OutboundUrlError::InvalidUrl)?;
    let scheme = scheme.to_ascii_lowercase();
    match scheme.as_str() {
        "https" => {}
        "http" => {
            if !allow_development_http {
                return Err(OutboundUrlError::InsecureHttp);
            }
        }
        _ => return Err(OutboundUrlError::InvalidUrl),
    }

    let (authority, path_and_query) = match rest.find(['/', '?']) {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    // Embedded credentials would be replayed on every retry and would sit in
    // plaintext in a column an admin can read back. There is no supported way to
    // authenticate an outbound destination that way, so it is refused rather
    // than silently stripped.
    if authority.contains('@') || authority.is_empty() {
        return Err(OutboundUrlError::InvalidUrl);
    }

    let (host, port) = split_authority(authority)?;
    if host.is_empty() {
        return Err(OutboundUrlError::InvalidUrl);
    }

    let path_and_query = if path_and_query.is_empty() {
        "/".to_string()
    } else if let Some(stripped) = path_and_query.strip_prefix('?') {
        format!("/?{stripped}")
    } else {
        path_and_query.to_string()
    };
    let absolute = match port {
        Some(port) => format!(
            "{scheme}://{authority_host}:{port}{path_and_query}",
            authority_host = display_host(&host)
        ),
        None => format!("{scheme}://{}{path_and_query}", display_host(&host)),
    };
    Ok(OutboundUrl {
        scheme,
        host,
        port,
        path_and_query,
        absolute,
    })
}

/// Stage one **plus the literal address policy** — what a save path wants.
///
/// A private/loopback/reserved literal is refused here without any DNS work at
/// all, so an admin typing `http://169.254.169.254/` gets an immediate 400 and
/// the resolver is never handed a caller-controlled name for nothing.
pub fn validated_url(
    raw: &str,
    allow_development_http: bool,
) -> Result<OutboundUrl, OutboundUrlError> {
    let url = parse_outbound_url(raw, allow_development_http)?;
    if is_denied_address(&url.host) {
        return Err(OutboundUrlError::PrivateAddress);
    }
    Ok(url)
}

/// Format-aware stage-one destination check (ADR-0233 D9 / #6714).
///
/// * `oort` keeps the exact existing [`validated_url`] policy.
/// * `slack` and `discord` always require HTTPS (ignoring `allow_development_http`),
///   forbid explicit ports, query strings, percent-encoding, and control bytes,
///   and enforce each service's official webhook host and path grammar.
///
/// Run this at save time (before DNS resolution) **and again** in the sender
/// after opening `url_sealed` and before dialing.
pub fn validated_url_for_format(
    raw: &str,
    format: SubscriptionFormat,
    allow_development_http: bool,
) -> Result<OutboundUrl, SubscriptionUrlError> {
    match format {
        SubscriptionFormat::Oort => Ok(validated_url(raw, allow_development_http)?),
        SubscriptionFormat::Slack => {
            let url = validated_url(raw, false)?;
            if !is_valid_slack_webhook_destination(&url) {
                return Err(SubscriptionUrlError::InvalidSlackDestination);
            }
            Ok(url)
        }
        SubscriptionFormat::Discord => {
            let url = validated_url(raw, false)?;
            if !is_valid_discord_webhook_destination(&url) {
                return Err(SubscriptionUrlError::InvalidDiscordDestination);
            }
            Ok(url)
        }
    }
}

fn has_forbidden_adapter_url_bytes(url: &OutboundUrl) -> bool {
    url.absolute.bytes().any(|b| b <= 0x20 || b == 0x7f)
        || url.path_and_query.contains('?')
        || url.path_and_query.contains('%')
        || url.path_and_query.contains('\\')
}

/// Slack Incoming Webhook shape (`docs.slack.dev/messaging/sending-messages-using-incoming-webhooks`):
/// `https://hooks.slack.com/services/{workspace}/{bot}/{token}` — no port, no query,
/// no extra segments, no `slack-gov.com`.
fn is_valid_slack_webhook_destination(url: &OutboundUrl) -> bool {
    if url.scheme != "https" || url.port.is_some() || url.host != SLACK_WEBHOOK_HOST {
        return false;
    }
    if has_forbidden_adapter_url_bytes(url) {
        return false;
    }
    let Some(rest) = url.path_and_query.strip_prefix("/services/") else {
        return false;
    };
    let segments: Vec<&str> = rest.split('/').collect();
    if segments.len() != 3 {
        return false;
    }
    let [workspace_seg, bot_seg, token] = [segments[0], segments[1], segments[2]];
    let valid_id = |seg: &str| seg.len() >= 2 && seg.bytes().all(|b| b.is_ascii_alphanumeric());
    let valid_token = token.len() >= 8
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    valid_id(workspace_seg) && valid_id(bot_seg) && valid_token
}

/// Discord Execute Webhook shape (`docs.discord.com/developers/resources/webhook`):
/// `https://discord.com/api/webhooks/{id}/{token}` or
/// `https://discord.com/api/v{n}/webhooks/{id}/{token}` — no `discordapp.com`,
/// no `ptb.`/`canary.`, no `/slack` or `/github` suffix, no port, no query.
fn is_valid_discord_webhook_destination(url: &OutboundUrl) -> bool {
    if url.scheme != "https" || url.port.is_some() || url.host != DISCORD_WEBHOOK_HOST {
        return false;
    }
    if has_forbidden_adapter_url_bytes(url) {
        return false;
    }
    let Some(rest) = url.path_and_query.strip_prefix('/') else {
        return false;
    };
    let segments: Vec<&str> = rest.split('/').collect();
    let (webhook_id, webhook_token) = match segments.as_slice() {
        ["api", "webhooks", id, token] => (*id, *token),
        ["api", version, "webhooks", id, token] if is_valid_discord_api_version(version) => {
            (*id, *token)
        }
        _ => return false,
    };
    let valid_snowflake =
        (10..=22).contains(&webhook_id.len()) && webhook_id.bytes().all(|b| b.is_ascii_digit());
    let valid_token = webhook_token.len() >= 8
        && !webhook_token.starts_with('.')
        && !webhook_token.ends_with('.')
        && !webhook_token.contains("..")
        && webhook_token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    valid_snowflake && valid_token
}

fn is_valid_discord_api_version(segment: &str) -> bool {
    let Some(digits) = segment.strip_prefix('v') else {
        return false;
    };
    let bytes = digits.as_bytes();
    (1..=2).contains(&bytes.len())
        && (b'1'..=b'9').contains(&bytes[0])
        && bytes.iter().all(u8::is_ascii_digit)
}

/// Non-secret display representation for sealed webhook URLs (ADR-0233 D9 / #6714):
/// host + last four characters of the terminal token segment only (`host/••••1234`).
/// Short tokens (< 8 chars) are fully masked as `host/••••`. Never includes path
/// prefixes, workspace/bot/webhook IDs, or the full token.
pub fn masked_subscription_url(url: &OutboundUrl) -> String {
    let path = url
        .path_and_query
        .split('?')
        .next()
        .unwrap_or(&url.path_and_query);
    let token = path
        .rsplit('/')
        .find(|segment| !segment.is_empty())
        .unwrap_or("");
    if token.chars().count() < 8 {
        return format!("{}/••••", url.host);
    }
    let tail: String = token
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("{}/••••{tail}", url.host)
}

/// Re-add the brackets an IPv6 literal needs in a URL. `host` is stored
/// unbracketed because that is what the address check and the audit column want.
fn display_host(host: &str) -> String {
    if host.parse::<Ipv6Addr>().is_ok() {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

fn split_authority(authority: &str) -> Result<(String, Option<u16>), OutboundUrlError> {
    if let Some(rest) = authority.strip_prefix('[') {
        // IPv6 literal: `[::1]` or `[::1]:8443`.
        let (host, tail) = rest.split_once(']').ok_or(OutboundUrlError::InvalidUrl)?;
        let port = match tail {
            "" => None,
            other => Some(
                other
                    .strip_prefix(':')
                    .ok_or(OutboundUrlError::InvalidUrl)?
                    .parse()
                    .map_err(|_| OutboundUrlError::InvalidUrl)?,
            ),
        };
        return Ok((host.to_ascii_lowercase(), port));
    }
    match authority.rsplit_once(':') {
        Some((host, port)) => Ok((
            host.to_ascii_lowercase(),
            Some(port.parse().map_err(|_| OutboundUrlError::InvalidUrl)?),
        )),
        None => Ok((authority.to_ascii_lowercase(), None)),
    }
}

/// Stage two: resolve, refuse if **any** answer is non-public, and return the
/// checked answers sorted so the caller pins to one it has verified.
///
/// "Any", not "the first": a name with one public and one private A record is a
/// rebinding attack with the work already done for it.
pub async fn validated_resolved_addresses<R: HostResolver>(
    url: &OutboundUrl,
    resolver: &R,
) -> Result<Vec<IpAddr>, OutboundUrlError> {
    if is_denied_address(&url.host) {
        return Err(OutboundUrlError::PrivateAddress);
    }
    let mut addresses = resolver.resolve(&url.authority()).await?;
    if addresses.is_empty() {
        return Err(OutboundUrlError::ResolutionFailed);
    }
    if addresses.iter().any(is_denied_ip) {
        return Err(OutboundUrlError::PrivateAddress);
    }
    addresses.sort();
    addresses.dedup();
    Ok(addresses)
}

/// Is this host string — a name or a literal — one we refuse outright?
///
/// A *name* is only refused when it is `localhost`/`*.localhost`; every other
/// name is decided by [`validated_resolved_addresses`] after DNS, because a name
/// tells you nothing about where it points.
pub fn is_denied_address(raw: &str) -> bool {
    let host = raw
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    match host.parse::<IpAddr>() {
        Ok(address) => is_denied_ip(&address),
        Err(_) => false,
    }
}

fn is_denied_ip(address: &IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => is_denied_v4(v4),
        IpAddr::V6(v6) => is_denied_v6(v6),
    }
}

fn is_denied_v4(address: &Ipv4Addr) -> bool {
    let [a, b, c, _] = address.octets();
    a == 0
        || a == 10
        || a == 127
        || a >= 224
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 192 && b == 0 && c == 0)
        || (a == 192 && b == 0 && c == 2)
        || (a == 198 && (b == 18 || b == 19 || b == 51))
        || (a == 203 && b == 0 && c == 113)
}

fn is_denied_v6(address: &Ipv6Addr) -> bool {
    let bytes = address.octets();
    // The IPv4 address an IPv6 form carries at `at` (4 bytes).
    let embedded =
        |at: usize| Ipv4Addr::new(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
    if bytes.iter().all(|byte| *byte == 0) {
        return true; // ::
    }
    if bytes[..15].iter().all(|byte| *byte == 0) && bytes[15] == 1 {
        return true; // ::1
    }
    if bytes[0] == 0xff || (bytes[0] & 0xfe) == 0xfc {
        return true; // multicast / unique-local (the AWS IMDS fd00:ec2::254 lives here)
    }
    if bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80 {
        return true; // link-local
    }
    if bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0xc0 {
        return true; // fec0::/10 site-local: deprecated, and never a public host
    }
    if bytes[..4] == [0x20, 0x01, 0x0d, 0xb8] {
        return true; // 2001:db8::/32 documentation
    }
    if bytes[0] == 0x3f && bytes[1] == 0xff && (bytes[2] & 0xf0) == 0 {
        return true; // 3fff::/20 documentation (RFC 9637), the twin of 2001:db8::/32
    }
    if bytes[..4] == [0x20, 0x01, 0x00, 0x00] {
        return true; // 2001::/32 Teredo: a tunnel that hides an IPv4 endpoint in the tail
    }
    if bytes[..8] == [0x01, 0, 0, 0, 0, 0, 0, 0] {
        return true; // 100::/64 discard-only
    }
    if bytes[..12].iter().all(|byte| *byte == 0) {
        return true; // ::/96 IPv4-compatible (deprecated): ::127.0.0.1 is not a public host
    }
    // From here on the address merely CARRIES an IPv4 address. A name that answers
    // 64:ff9b::a9fe:a9fe is asking a NAT64 gateway to dial 169.254.169.254, so each
    // carrier is decided as the IPv4 address it really is. That keeps a public v4
    // reachable through NAT64/6to4 and refuses a private one dressed as IPv6.
    if bytes[..10].iter().all(|byte| *byte == 0) && bytes[10] == 0xff && bytes[11] == 0xff {
        return is_denied_v4(&embedded(12)); // ::ffff:0:0/96 v4-mapped
    }
    if bytes[..8].iter().all(|byte| *byte == 0)
        && bytes[8] == 0xff
        && bytes[9] == 0xff
        && bytes[10] == 0
        && bytes[11] == 0
    {
        return is_denied_v4(&embedded(12)); // ::ffff:0:0:0/96 v4-translated (SIIT)
    }
    if bytes[..12] == [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0] {
        return is_denied_v4(&embedded(12)); // 64:ff9b::/96 NAT64 well-known prefix
    }
    if bytes[..6] == [0x00, 0x64, 0xff, 0x9b, 0x00, 0x01] {
        return true; // 64:ff9b:1::/48 NAT64 local-use: operator-defined, so private
    }
    if bytes[0] == 0x20 && bytes[1] == 0x02 {
        return is_denied_v4(&embedded(2)); // 2002::/16 6to4
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FixedResolver(Vec<IpAddr>);

    impl HostResolver for FixedResolver {
        async fn resolve(&self, _authority: &str) -> Result<Vec<IpAddr>, OutboundUrlError> {
            Ok(self.0.clone())
        }
    }

    fn ip(raw: &str) -> IpAddr {
        raw.parse().expect("test address")
    }

    #[test]
    fn production_requires_https_and_local_development_may_opt_out() {
        assert_eq!(
            validated_url("http://example.com/hook", false).unwrap_err(),
            OutboundUrlError::InsecureHttp
        );
        assert!(validated_url("http://example.com/hook", true).is_ok());
        assert!(validated_url("https://example.com/hook", false).is_ok());
        assert_eq!(
            validated_url("ftp://example.com/hook", true).unwrap_err(),
            OutboundUrlError::InvalidUrl
        );
        assert_eq!(
            validated_url("/hook", true).unwrap_err(),
            OutboundUrlError::InvalidUrl
        );
    }

    #[test]
    fn credentials_and_fragments_are_refused_rather_than_stripped() {
        assert_eq!(
            validated_url("https://user:pass@example.com/hook", false).unwrap_err(),
            OutboundUrlError::InvalidUrl
        );
        assert_eq!(
            validated_url("https://example.com/hook#frag", false).unwrap_err(),
            OutboundUrlError::InvalidUrl
        );
    }

    #[test]
    fn a_private_literal_never_reaches_dns() {
        for raw in [
            "https://127.0.0.1/hook",
            "https://localhost/hook",
            "https://metrics.localhost/hook",
            "https://10.1.2.3/hook",
            "https://169.254.169.254/latest/meta-data",
            "https://172.16.0.1/hook",
            "https://192.168.1.1/hook",
            "https://[::1]/hook",
            "https://[fd00::1]/hook",
            "https://[fe80::1]/hook",
            "https://[::ffff:127.0.0.1]/hook",
        ] {
            assert_eq!(
                validated_url(raw, false).unwrap_err(),
                OutboundUrlError::PrivateAddress,
                "{raw} must be refused before any lookup"
            );
        }
    }

    /// The rebinding case, and the reason the guard checks every answer.
    #[tokio::test]
    async fn one_private_answer_poisons_the_whole_name() {
        let url = validated_url("https://rebind.example/hook", false).expect("public literal");
        let mixed = FixedResolver(vec![ip("93.184.216.34"), ip("169.254.169.254")]);
        assert_eq!(
            validated_resolved_addresses(&url, &mixed)
                .await
                .unwrap_err(),
            OutboundUrlError::PrivateAddress,
            "checking only the first answer is the whole rebinding hole"
        );

        let public = FixedResolver(vec![ip("93.184.216.34")]);
        assert_eq!(
            validated_resolved_addresses(&url, &public).await.unwrap(),
            vec![ip("93.184.216.34")]
        );
    }

    #[tokio::test]
    async fn an_empty_answer_is_a_resolution_failure_not_an_allow() {
        let url = validated_url("https://void.example/hook", false).expect("public literal");
        assert_eq!(
            validated_resolved_addresses(&url, &FixedResolver(vec![]))
                .await
                .unwrap_err(),
            OutboundUrlError::ResolutionFailed
        );
    }

    #[test]
    fn the_absolute_form_is_what_will_actually_be_requested() {
        let url = validated_url("https://Example.COM:8443/a/b?x=1", false).expect("valid");
        assert_eq!(url.host, "example.com");
        assert_eq!(url.port, Some(8443));
        assert_eq!(url.path_and_query, "/a/b?x=1");
        assert_eq!(url.absolute, "https://example.com:8443/a/b?x=1");
        assert_eq!(url.authority(), "example.com:8443");

        let bare = validated_url("https://example.com", false).expect("valid");
        assert_eq!(bare.absolute, "https://example.com/");
        assert_eq!(bare.authority(), "example.com:443");

        let v6 = validated_url("https://[2606:4700::1111]/hook", false).expect("valid");
        assert_eq!(v6.host, "2606:4700::1111");
        assert_eq!(v6.absolute, "https://[2606:4700::1111]/hook");
    }

    /// #4829: the IPv6 spellings of a private/loopback/link-local/metadata
    /// destination. One row per rule, so a deleted rule fails by name.
    #[test]
    fn ipv6_counterparts_of_private_destinations_are_denied() {
        let denied: &[(&str, &str)] = &[
            ("::", "unspecified"),
            ("::1", "loopback"),
            ("ff02::1", "multicast"),
            ("fc00::1", "unique-local"),
            ("fd00:ec2::254", "AWS metadata (unique-local)"),
            ("fe80::1", "link-local"),
            ("febf:ffff::1", "link-local upper edge"),
            ("fec0::1", "site-local"),
            ("2001:db8::1", "documentation 2001:db8"),
            ("3fff::1", "documentation 3fff"),
            ("3fff:fff:ffff::1", "documentation 3fff upper edge"),
            ("2001:0:4136:e378:8000:63bf:3fff:fdd2", "Teredo"),
            ("100::1", "discard-only"),
            ("::7f00:1", "IPv4-compatible loopback"),
            ("::5db8:d822", "IPv4-compatible, even with a public tail"),
            ("::ffff:127.0.0.1", "v4-mapped loopback"),
            ("::ffff:169.254.169.254", "v4-mapped metadata"),
            ("::ffff:10.0.0.1", "v4-mapped private"),
            ("::ffff:0:127.0.0.1", "v4-translated loopback"),
            ("::ffff:0:169.254.169.254", "v4-translated metadata"),
            ("64:ff9b::127.0.0.1", "NAT64 loopback"),
            ("64:ff9b::169.254.169.254", "NAT64 metadata"),
            ("64:ff9b::10.0.0.1", "NAT64 private"),
            ("64:ff9b::192.168.1.1", "NAT64 private /16"),
            ("64:ff9b:1::1", "NAT64 local-use"),
            ("64:ff9b:1:ffff::1", "NAT64 local-use upper edge"),
            ("2002:7f00:1::", "6to4 loopback"),
            ("2002:a9fe:a9fe::1", "6to4 metadata"),
            ("2002:c0a8:101::1", "6to4 private /16"),
            ("2002:a00:1::", "6to4 private /8"),
        ];
        for (raw, why) in denied {
            let address: Ipv6Addr = raw.parse().expect("test address");
            assert!(is_denied_v6(&address), "{raw} ({why}) must be refused");
            assert!(
                is_denied_address(raw),
                "{raw} ({why}) must be refused as a host string"
            );
            assert_eq!(
                validated_url(&format!("https://[{raw}]/x.gif"), false).unwrap_err(),
                OutboundUrlError::PrivateAddress,
                "{raw} ({why}) must be refused as a URL literal"
            );
        }
    }

    /// The other half: the rules above must not turn IPv6 off. A public address,
    /// and a public IPv4 reached through NAT64/6to4/mapping, stays reachable.
    #[test]
    fn public_ipv6_and_public_carried_ipv4_stay_reachable() {
        for raw in [
            "2606:4700::1111",
            "2001:4860:4860::8888",
            "2001:4860::1",
            "2a00:1450:4001:81d::200e",
            "2620:fe::fe",
            "3fff:1000::1",
            "100:0:0:1::1",
            "::ffff:93.184.216.34",
            "::ffff:0:93.184.216.34",
            "64:ff9b::93.184.216.34",
            "2002:5db8:d822::1",
        ] {
            let address: Ipv6Addr = raw.parse().expect("test address");
            assert!(
                !is_denied_v6(&address),
                "{raw} is public and must stay reachable"
            );
        }
    }

    /// The DNS half of the same: one carried-private answer poisons the name.
    #[tokio::test]
    async fn a_nat64_dressed_private_answer_poisons_the_name() {
        let url = validated_url("https://nat64.example/x.gif", false).expect("public literal");
        for private in ["64:ff9b::a9fe:a9fe", "2002:7f00:1::", "::ffff:0:a00:1"] {
            let mixed = FixedResolver(vec![ip("2606:4700::1111"), ip(private)]);
            assert_eq!(
                validated_resolved_addresses(&url, &mixed)
                    .await
                    .unwrap_err(),
                OutboundUrlError::PrivateAddress,
                "{private} must not be a pinnable answer"
            );
        }
        let public = FixedResolver(vec![ip("2606:4700::1111"), ip("64:ff9b::5db8:d822")]);
        assert_eq!(
            validated_resolved_addresses(&url, &public)
                .await
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn the_length_bound_matches_the_check_constraint() {
        let long = format!("https://example.com/{}", "a".repeat(MAX_URL_BYTES));
        assert_eq!(
            validated_url(&long, false).unwrap_err(),
            OutboundUrlError::InvalidUrl,
            "an over-long URL must be a 400, not a constraint violation rendered as a 500"
        );
    }

    #[test]
    fn slack_format_accepts_official_host_and_path_and_rejects_foreign_hosts_and_shapes() {
        let valid = validated_url_for_format(
            // 시험용 주소: 실제 비밀 꼴로 읽히지 않게 조각을 이어 붙여 만든다.
            &[
                "https://hooks.slack.com/services/T00000000/B00000000/",
                "AbCdEfGhIjKl",
                "MnOpQrSt1234",
            ]
            .concat(),
            SubscriptionFormat::Slack,
            true,
        )
        .expect("official Slack incoming webhook URL must pass");
        assert_eq!(valid.host, "hooks.slack.com");
        assert_eq!(masked_subscription_url(&valid), "hooks.slack.com/••••1234");

        // Case-insensitive host normalization keeps the canonical host.
        let upper = validated_url_for_format(
            "HTTPS://HOOKS.SLACK.COM/services/T12345678/B12345678/secretTokenWXYZ",
            SubscriptionFormat::Slack,
            false,
        )
        .expect("uppercase host normalizes");
        assert_eq!(upper.host, "hooks.slack.com");
        assert_eq!(masked_subscription_url(&upper), "hooks.slack.com/••••WXYZ");

        // HTTP is refused for Slack even when local dev HTTP is enabled.
        assert_eq!(
            validated_url_for_format(
                "http://hooks.slack.com/services/T00000000/B00000000/AbCdEfGh1234",
                SubscriptionFormat::Slack,
                true,
            )
            .unwrap_err(),
            SubscriptionUrlError::Url(OutboundUrlError::InsecureHttp)
        );

        // Private literals are refused before host checks.
        assert_eq!(
            validated_url_for_format(
                "https://127.0.0.1/services/T00000000/B00000000/AbCdEfGh1234",
                SubscriptionFormat::Slack,
                false,
            )
            .unwrap_err(),
            SubscriptionUrlError::Url(OutboundUrlError::PrivateAddress)
        );

        // Non-Slack hosts, GovSlack, ports, queries, bad paths, short tokens must fail.
        for bad in [
            "https://example.com/services/T00000000/B00000000/AbCdEfGh1234",
            "https://hooks.slack-gov.com/services/T00000000/B00000000/AbCdEfGh1234",
            "https://evil.hooks.slack.com/services/T00000000/B00000000/AbCdEfGh1234",
            "https://hooks.slack.com.evil.com/services/T00000000/B00000000/AbCdEfGh1234",
            "https://hooks.slack.com:8443/services/T00000000/B00000000/AbCdEfGh1234",
            "https://hooks.slack.com:443/services/T00000000/B00000000/AbCdEfGh1234",
            "https://hooks.slack.com/T00000000/B00000000/AbCdEfGh1234",
            "https://hooks.slack.com/services/T00000000/B00000000/AbCdEfGh1234/extra",
            "https://hooks.slack.com/services/T00000000/B00000000/AbCdEfGh1234?foo=bar",
            "https://hooks.slack.com/services/T00000000/B00000000/short",
            "https://hooks.slack.com/services/T00000000/B00000000/AbCd%2fEfGh1234",
            "https://discord.com/api/webhooks/123456789012345678/AbCdEfGh1234",
        ] {
            assert_eq!(
                validated_url_for_format(bad, SubscriptionFormat::Slack, true).unwrap_err(),
                SubscriptionUrlError::InvalidSlackDestination,
                "Slack format must reject {bad}"
            );
        }
    }

    #[test]
    fn discord_format_accepts_official_host_and_path_and_rejects_legacy_and_foreign_hosts() {
        let v_unversioned = validated_url_for_format(
            "https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrSt_9876",
            SubscriptionFormat::Discord,
            true,
        )
        .expect("official Discord webhook URL must pass");
        assert_eq!(v_unversioned.host, "discord.com");
        assert_eq!(
            masked_subscription_url(&v_unversioned),
            "discord.com/••••9876"
        );

        let v10 = validated_url_for_format(
            "https://discord.com/api/v10/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrSt-5432",
            SubscriptionFormat::Discord,
            false,
        )
        .expect("versioned Discord webhook URL must pass");
        assert_eq!(masked_subscription_url(&v10), "discord.com/••••5432");

        // HTTP is refused even when allow_development_http is true.
        assert_eq!(
            validated_url_for_format(
                "http://discord.com/api/webhooks/123456789012345678/AbCdEfGh1234",
                SubscriptionFormat::Discord,
                true,
            )
            .unwrap_err(),
            SubscriptionUrlError::Url(OutboundUrlError::InsecureHttp)
        );

        for bad in [
            "https://discordapp.com/api/webhooks/123456789012345678/AbCdEfGh1234",
            "https://ptb.discord.com/api/webhooks/123456789012345678/AbCdEfGh1234",
            "https://canary.discord.com/api/webhooks/123456789012345678/AbCdEfGh1234",
            "https://example.com/api/webhooks/123456789012345678/AbCdEfGh1234",
            "https://discord.com.evil.com/api/webhooks/123456789012345678/AbCdEfGh1234",
            "https://discord.com:8443/api/webhooks/123456789012345678/AbCdEfGh1234",
            "https://discord.com/api/webhooks/123456789012345678/AbCdEfGh1234/slack",
            "https://discord.com/api/webhooks/123456789012345678/AbCdEfGh1234/github",
            "https://discord.com/api/webhooks/123456789012345678/AbCdEfGh1234?wait=true",
            "https://discord.com/api/v0/webhooks/123456789012345678/AbCdEfGh1234",
            "https://discord.com/api/v100/webhooks/123456789012345678/AbCdEfGh1234",
            "https://discord.com/api/webhooks/notdigits/AbCdEfGh1234",
            "https://discord.com/api/webhooks/12345/AbCdEfGh1234",
            "https://discord.com/api/webhooks/123456789012345678/short",
            "https://discord.com/api/webhooks/123456789012345678/ab..cd123456",
            "https://hooks.slack.com/services/T00000000/B00000000/AbCdEfGh1234",
        ] {
            assert_eq!(
                validated_url_for_format(bad, SubscriptionFormat::Discord, true).unwrap_err(),
                SubscriptionUrlError::InvalidDiscordDestination,
                "Discord format must reject {bad}"
            );
        }
    }

    #[test]
    fn masked_subscription_url_exposes_only_host_and_last_four_characters() {
        let marker = "SECRET_UNIQUE_MARKER_7890";
        let slack = validated_url_for_format(
            &format!("https://hooks.slack.com/services/T99999999/B88888888/{marker}"),
            SubscriptionFormat::Slack,
            false,
        )
        .unwrap();
        let masked = masked_subscription_url(&slack);
        assert_eq!(masked, "hooks.slack.com/••••7890");
        assert!(!masked.contains("T99999999"));
        assert!(!masked.contains("B88888888"));
        assert!(!masked.contains("SECRET_UNIQUE_MARKER"));

        let discord = validated_url_for_format(
            &format!("https://discord.com/api/webhooks/998877665544332211/{marker}"),
            SubscriptionFormat::Discord,
            false,
        )
        .unwrap();
        let masked_d = masked_subscription_url(&discord);
        assert_eq!(masked_d, "discord.com/••••7890");
        assert!(!masked_d.contains("998877665544332211"));
        assert!(!masked_d.contains("SECRET_UNIQUE_MARKER"));
    }
}
