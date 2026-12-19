//! The outbound HTTP hop — a port of Swift
//! `relay/OutboxRelay/.../WebhookDeliveryClient.swift`.
//!
//! Five properties are carried over verbatim, and each one is load bearing:
//!
//! 1. **The SSRF guard runs again, here, at delivery time.** The management
//!    route already checked the destination when the admin saved it; DNS can be
//!    re-pointed afterwards, so the check that matters is the one immediately
//!    before the connection.
//! 2. **The connection is pinned to an address that was checked.** `reqwest`'s
//!    `resolve_to_addrs` overrides DNS for this host, so the resolver cannot
//!    answer differently between the check and the connect (TOCTOU rebinding).
//! 3. **Redirects are not followed.** Following a POST redirect would require
//!    revalidating and re-pinning every hop; v0 fails closed and reports the 3xx
//!    as a permanent failure.
//! 4. **The response body is bounded.** A subscriber that streams forever must
//!    not hold a sender worker; the status is all this code wants.
//! 5. **`deliveredStatus` discriminates the audit.** A status exists exactly
//!    when the payload was handed to the external host. `None` means the guard
//!    refused or the request threw before any answer — recording either as a
//!    delivery would put a false line in the #1204 ledger, and both already live
//!    in `outbox.last_error`.

use std::net::SocketAddr;
use std::time::Duration;

use momo_webhook::{FailureClass, OutboundUrl, SubscriptionFormat, SystemHostResolver};

/// The transient reason a send that ran out of time carries. One spelling, so
/// [`failure_class`] can tell a timeout from a connection failure (#6746).
pub const TIMEOUT_REASON: &str = "request timed out";

/// Everything one signed POST needs (#6746). `secrets` is current first; a
/// second entry exists only while a rotated secret's overlap is open.
#[derive(Debug, Clone, Copy)]
pub struct OutboundRequest<'a> {
    pub delivery_id: &'a str,
    pub event_id: Option<uuid::Uuid>,
    pub attempt: i32,
    pub event_kind: &'a str,
    pub secrets: &'a [&'a str],
    pub body: &'a [u8],
    /// An admin re-queued this event; the receiver sees `X-Momo-Redelivery: true`.
    pub redelivery: bool,
}

/// The headers of one outbound POST, in order.
pub fn request_headers(
    request: &OutboundRequest<'_>,
    timestamp: &str,
) -> Vec<(&'static str, String)> {
    let mut headers = vec![
        ("Content-Type", "application/json".to_string()),
        ("User-Agent", "momo-outbound-webhook/1".to_string()),
        ("X-Momo-Delivery", request.delivery_id.to_string()),
        ("X-Momo-Event", request.event_kind.to_string()),
        ("X-Momo-Timestamp", timestamp.to_string()),
        (
            "X-Momo-Signature",
            momo_webhook::signature_header(request.secrets, timestamp, request.body),
        ),
    ];
    if let Some(id) = request.event_id {
        headers.push(("X-Momo-Event-Id", id.to_string()));
    }
    headers.push(("X-Momo-Attempt", request.attempt.to_string()));
    if request.redelivery {
        headers.push(("X-Momo-Redelivery", "true".to_string()));
    }
    headers
}

/// What kind of failure an answer was, or `None` for a success (#6746).
pub fn failure_class(result: &DeliveryResult) -> Option<FailureClass> {
    match result {
        DeliveryResult::Ok(_) | DeliveryResult::OkWithRateLimit { .. } => None,
        DeliveryResult::ServerFailure(_) => Some(FailureClass::ServerError),
        // #6751: an explicit 429 (oort, Slack or Discord) and a Slack/Discord
        // webhook that no longer exists.
        DeliveryResult::RateLimited { .. } => Some(FailureClass::RateLimited),
        DeliveryResult::EndpointGone { .. } => Some(FailureClass::ProviderGone),
        DeliveryResult::Transient {
            status: Some(429), ..
        } => Some(FailureClass::RateLimited),
        DeliveryResult::Transient {
            status: Some(_), ..
        } => Some(FailureClass::Timeout),
        DeliveryResult::Transient {
            status: None,
            reason,
        } => Some(if reason == TIMEOUT_REASON {
            FailureClass::Timeout
        } else {
            FailureClass::Connect
        }),
        DeliveryResult::Permanent {
            status: Some(410), ..
        } => Some(FailureClass::Gone),
        DeliveryResult::Permanent {
            status: Some(_), ..
        } => Some(FailureClass::ClientError),
        DeliveryResult::Permanent { status: None, .. } => Some(FailureClass::Refused),
    }
}

/// The class of one answer from a subscription of `format` — what the sender
/// hands to [`momo_webhook::failure_decision`]. An oort answer is classed by
/// [`failure_class`] alone. A Slack/Discord gone webhook, 429 or 5xx keeps that
/// class too; any other answered refusal (Slack `403 action_prohibited` ·
/// `400 invalid_payload`, Discord `401`/`403`) is
/// [`FailureClass::ProviderRejected`]: #6751's contract — that delivery ends
/// without a retry and the subscription is never switched off for it.
pub fn failure_class_for(
    format: SubscriptionFormat,
    result: &DeliveryResult,
) -> Option<FailureClass> {
    match (format, result) {
        (
            SubscriptionFormat::Slack | SubscriptionFormat::Discord,
            DeliveryResult::Permanent {
                status: Some(_), ..
            },
        ) => Some(FailureClass::ProviderRejected),
        _ => failure_class(result),
    }
}

/// Hard ceiling on bytes read from a webhook response body. Sufficient for
/// Slack error tokens (`no_service`, `channel_is_archived`, `ok`) and Discord
/// 429 JSON (`{"retry_after": ...}`) while stopping an unbounded stream from
/// holding a sender worker.
pub const MAX_ADAPTER_RESPONSE_BODY_BYTES: usize = 8 * 1024;

/// Upper bound on any remote `Retry-After` / `X-RateLimit-Reset-After` delay so
/// a hostile or malformed header cannot overflow `i32` or wedge a delivery row.
pub const MAX_RETRY_AFTER_SECONDS: i64 = 3_600;

/// Discord API User-Agent (`docs.discord.com/developers/reference` recommends
/// `DiscordBot ($url, $versionNumber)` to avoid Cloudflare blocking).
pub const DISCORD_USER_AGENT: &str = "DiscordBot (https://github.com/yeomyeonggeori/oort, 1)";

/// Allowlisted Slack Incoming Webhook body tokens that mean the webhook or
/// workspace is gone/disabled (HTTP status codes are undocumented per official
/// Slack docs, verified 2026-12-10, so these are matched on the bounded body).
pub const SLACK_GONE_ERROR_CODES: [&str; 5] = [
    "no_service",
    "no_active_hooks",
    "no_service_id",
    "no_team",
    "team_disabled",
];

/// Proactive pacing hint parsed from response headers (Discord
/// `X-RateLimit-Remaining: 0` + `X-RateLimit-Reset-After`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitHint {
    pub delay_ms: u64,
}

/// What one delivery attempt did. Ported from Swift `WebhookDeliveryResult` and
/// extended with rate-limit and endpoint-gone outcomes (ADR-0233 D9 / #6714).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryResult {
    /// 2xx without an active rate-limit reset hint.
    Ok(u16),
    /// 2xx accompanied by a rate-limit cooldown hint (`X-RateLimit-Remaining: 0`).
    OkWithRateLimit {
        status: u16,
        rate_limit: RateLimitHint,
    },
    /// 5xx — the destination is broken, and repeated ones auto-disable the
    /// subscription. Distinct from [`DeliveryResult::Transient`] and
    /// [`DeliveryResult::RateLimited`] because only this variant feeds the
    /// consecutive failure ledger.
    ServerFailure(u16),
    /// HTTP 429 Too Many Requests. Wait `retry_after_seconds` (if signaled) and
    /// retry **without** counting toward consecutive failures.
    RateLimited {
        status: u16,
        retry_after_seconds: Option<i64>,
        reason: String,
    },
    /// Destination endpoint no longer exists (Slack `404`/`410`/`no_service`
    /// family, Discord `404`). Do NOT retry; disable the subscription
    /// immediately and write an `event_subscription.auto_disabled` audit row.
    EndpointGone {
        status: u16,
        provider_code: Option<&'static str>,
        reason: String,
    },
    /// Retryable without blaming the subscription: 408, or a request that
    /// threw before an answer.
    Transient { reason: String, status: Option<u16> },
    /// Will never succeed: a refused destination, a 3xx, or any other non-gone
    /// 4xx (including Slack `403 action_prohibited` and Discord `401`/`403`).
    Permanent { reason: String, status: Option<u16> },
}

impl DeliveryResult {
    /// The HTTP status the destination answered with, or `None` when the bytes
    /// never measurably reached it (#1204).
    ///
    /// This is the discriminator the delivery audit rests on — see the module
    /// header, property 5.
    pub fn delivered_status(&self) -> Option<u16> {
        match self {
            DeliveryResult::Ok(status)
            | DeliveryResult::OkWithRateLimit { status, .. }
            | DeliveryResult::ServerFailure(status)
            | DeliveryResult::RateLimited { status, .. }
            | DeliveryResult::EndpointGone { status, .. } => Some(*status),
            DeliveryResult::Transient { status, .. } | DeliveryResult::Permanent { status, .. } => {
                *status
            }
        }
    }

    /// Proactive or reactive delay to feed into the per-subscription pacer.
    pub fn rate_limit_delay(&self) -> Option<Duration> {
        match self {
            DeliveryResult::OkWithRateLimit { rate_limit, .. } => {
                Some(Duration::from_millis(rate_limit.delay_ms))
            }
            DeliveryResult::RateLimited {
                retry_after_seconds: Some(secs),
                ..
            } => Some(Duration::from_secs(
                (*secs).clamp(1, MAX_RETRY_AFTER_SECONDS) as u64,
            )),
            _ => None,
        }
    }
}

/// The seam the conformance test replaces. It takes an already-validated
/// [`OutboundUrl`] and the signed headers, so a stub cannot accidentally skip
/// the guard: there is no spelling of this trait that accepts a raw string.
#[allow(async_fn_in_trait)]
pub trait WebhookTransport: Send + Sync {
    async fn deliver(
        &self,
        url: &OutboundUrl,
        delivery_id: &str,
        event_kind: &str,
        secret: &str,
        body: &[u8],
    ) -> DeliveryResult;

    /// #6746: the sender's call. The default signs with the current secret only
    /// and sends no re-delivery marker, so a transport written before #6746
    /// keeps working unchanged; the real transport overrides it to send every
    /// header [`request_headers`] builds.
    async fn deliver_with(
        &self,
        url: &OutboundUrl,
        request: &OutboundRequest<'_>,
    ) -> DeliveryResult {
        let current = request.secrets.first().copied().unwrap_or_default();
        self.deliver(
            url,
            request.delivery_id,
            request.event_kind,
            current,
            request.body,
        )
        .await
    }

    /// Unsigned third-party adapter POST (`slack` / `discord`). Separate from
    /// [`Self::deliver`] so no signing secret or `X-Momo-Signature` header can
    /// ever be attached to a Slack/Discord request.
    async fn deliver_adapter(
        &self,
        _format: SubscriptionFormat,
        _url: &OutboundUrl,
        _body: &[u8],
    ) -> DeliveryResult {
        DeliveryResult::Permanent {
            reason: "adapter transport not configured".to_string(),
            status: None,
        }
    }
}

/// Doorbell hop (ADR-0171 D2): Bearer POST of a constant body. Distinct from
/// [`WebhookTransport`] so a stub cannot accidentally send HMAC headers or a
/// payload that names a workspace.
#[allow(async_fn_in_trait)]
pub trait DoorbellTransport: Send + Sync {
    async fn ring(&self, url: &OutboundUrl, secret: &str, body: &[u8]) -> DeliveryResult;
}

/// The real client: SSRF-guarded, address-pinned, redirect-refusing.
pub struct SafeWebhookTransport {
    allow_development_http: bool,
    timeout: Duration,
}

impl SafeWebhookTransport {
    pub fn new(allow_development_http: bool, timeout: Duration) -> SafeWebhookTransport {
        SafeWebhookTransport {
            allow_development_http,
            timeout,
        }
    }

    /// Trust boundary in one place: re-validate the literal, re-resolve, refuse
    /// any non-public answer, and return the address the connection will be
    /// pinned to.
    async fn checked_address(&self, url: &OutboundUrl) -> Option<SocketAddr> {
        // Re-parse from the stored absolute form rather than trusting the row:
        // an operator could have edited `event_subscription.url` in psql, and
        // the guard must not be reachable only through the REST route.
        let reparsed =
            momo_webhook::validated_url(&url.absolute, self.allow_development_http).ok()?;
        let addresses = momo_webhook::validated_resolved_addresses(&reparsed, &SystemHostResolver)
            .await
            .ok()?;
        let port = reparsed
            .port
            .unwrap_or(if reparsed.scheme == "https" { 443 } else { 80 });
        addresses.first().map(|ip| SocketAddr::new(*ip, port))
    }

    /// Format-aware trust boundary for Slack/Discord deliveries: re-validates
    /// strict HTTPS + official host/path grammar + private-IP refusal + DNS
    /// resolution immediately before dialing, and pins the connection to a
    /// checked IP.
    async fn checked_adapter_address(
        &self,
        format: SubscriptionFormat,
        url: &OutboundUrl,
    ) -> Option<(OutboundUrl, SocketAddr)> {
        if !format.seals_url() {
            return None;
        }
        let reparsed = momo_webhook::validated_url_for_format(&url.absolute, format, false).ok()?;
        let addresses = momo_webhook::validated_resolved_addresses(&reparsed, &SystemHostResolver)
            .await
            .ok()?;
        let port = reparsed.port.unwrap_or(443);
        let address = addresses.first().map(|ip| SocketAddr::new(*ip, port))?;
        Some((reparsed, address))
    }
}

/// Read at most `max_bytes` from an HTTP response body without buffering an
/// unbounded stream.
pub async fn read_bounded_body(mut response: reqwest::Response, max_bytes: usize) -> Vec<u8> {
    let mut out = Vec::new();
    while out.len() < max_bytes {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let remaining = max_bytes - out.len();
                let take = chunk.len().min(remaining);
                out.extend_from_slice(&chunk[..take]);
            }
            Ok(None) | Err(_) => break,
        }
    }
    out
}

impl WebhookTransport for SafeWebhookTransport {
    async fn deliver(
        &self,
        url: &OutboundUrl,
        delivery_id: &str,
        event_kind: &str,
        secret: &str,
        body: &[u8],
    ) -> DeliveryResult {
        self.deliver_with(
            url,
            &OutboundRequest {
                delivery_id,
                event_id: None,
                attempt: 1,
                event_kind,
                secrets: &[secret],
                body,
                redelivery: false,
            },
        )
        .await
    }

    async fn deliver_with(
        &self,
        url: &OutboundUrl,
        request: &OutboundRequest<'_>,
    ) -> DeliveryResult {
        let Some(address) = self.checked_address(url).await else {
            // Nothing left the process: no status, and therefore no delivery
            // audit row. `outbox.last_error` is where this lives.
            return DeliveryResult::Permanent {
                reason: "SSRF guard rejected destination".to_string(),
                status: None,
            };
        };

        let client = match reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(self.timeout)
            .resolve_to_addrs(&url.host, &[address])
            .build()
        {
            Ok(client) => client,
            Err(error) => {
                return DeliveryResult::Transient {
                    reason: format!("client build failed: {error}"),
                    status: None,
                }
            }
        };

        let timestamp = chrono::Utc::now().timestamp().to_string();
        let mut builder = client.post(&url.absolute);
        for (name, value) in request_headers(request, &timestamp) {
            builder = builder.header(name, value);
        }
        let response = builder.body(request.body.to_vec()).send().await;

        match response {
            Ok(response) => {
                let status = response.status().as_u16();
                let headers = response.headers().clone();
                // Drain a bounded amount so the connection can be reused/closed
                // cleanly; the body itself is of no interest.
                let _ = read_bounded_body(response, MAX_ADAPTER_RESPONSE_BODY_BYTES).await;
                if status == 429 {
                    let retry_after_seconds = headers
                        .get("retry-after")
                        .and_then(|v| v.to_str().ok())
                        .and_then(parse_retry_after_header);
                    return DeliveryResult::RateLimited {
                        status: 429,
                        retry_after_seconds,
                        reason: match retry_after_seconds {
                            Some(secs) => format!("HTTP 429 (retry-after {secs}s)"),
                            None => "HTTP 429".to_string(),
                        },
                    };
                }
                classify(status)
            }
            Err(error) => DeliveryResult::Transient {
                // The request may or may not have reached the host — an audit
                // row either way would be a guess.
                reason: if error.is_timeout() {
                    TIMEOUT_REASON.to_string()
                } else {
                    "request failed".to_string()
                },
                status: None,
            },
        }
    }

    async fn deliver_adapter(
        &self,
        format: SubscriptionFormat,
        url: &OutboundUrl,
        body: &[u8],
    ) -> DeliveryResult {
        let Some((reparsed, address)) = self.checked_adapter_address(format, url).await else {
            return DeliveryResult::Permanent {
                reason: "SSRF guard rejected destination".to_string(),
                status: None,
            };
        };

        let client = match reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(self.timeout)
            .resolve_to_addrs(&reparsed.host, &[address])
            .build()
        {
            Ok(client) => client,
            Err(error) => {
                return DeliveryResult::Transient {
                    reason: format!("client build failed: {error}"),
                    status: None,
                }
            }
        };

        let (request_url, user_agent, content_type) = adapter_request_parts(format, &reparsed);
        let response = client
            .post(&request_url)
            .header("Content-Type", content_type)
            .header("User-Agent", user_agent)
            .body(body.to_vec())
            .send()
            .await;

        match response {
            Ok(response) => {
                let status = response.status().as_u16();
                let headers = response.headers().clone();
                let body = read_bounded_body(response, MAX_ADAPTER_RESPONSE_BODY_BYTES).await;
                classify_adapter_response(format, status, &headers, &body)
            }
            Err(error) => DeliveryResult::Transient {
                reason: if error.is_timeout() {
                    "request timed out".to_string()
                } else {
                    "request failed".to_string()
                },
                status: None,
            },
        }
    }
}

/// Build the adapter wire request URL, `User-Agent`, and `Content-Type`.
///
/// For Discord, appends `?wait=true` so Discord confirms message persistence
/// instead of returning a silent `204 No Content` on unsaved messages
/// (`docs.discord.com/developers/resources/webhook`, verified 2026-12-10).
pub fn adapter_request_parts(
    format: SubscriptionFormat,
    url: &OutboundUrl,
) -> (String, &'static str, &'static str) {
    match format {
        SubscriptionFormat::Discord => (
            format!("{}?wait=true", url.absolute),
            DISCORD_USER_AGENT,
            "application/json",
        ),
        SubscriptionFormat::Slack => (
            url.absolute.clone(),
            "momo-outbound-webhook/1",
            "application/json; charset=utf-8",
        ),
        SubscriptionFormat::Oort => (
            url.absolute.clone(),
            "momo-outbound-webhook/1",
            "application/json",
        ),
    }
}

impl DoorbellTransport for SafeWebhookTransport {
    async fn ring(&self, url: &OutboundUrl, secret: &str, body: &[u8]) -> DeliveryResult {
        let Some(address) = self.checked_address(url).await else {
            return DeliveryResult::Permanent {
                reason: "SSRF guard rejected destination".to_string(),
                status: None,
            };
        };

        let client = match reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(self.timeout)
            .resolve_to_addrs(&url.host, &[address])
            .build()
        {
            Ok(client) => client,
            Err(error) => {
                return DeliveryResult::Transient {
                    reason: format!("client build failed: {error}"),
                    status: None,
                }
            }
        };

        let response = client
            .post(&url.absolute)
            .header("Content-Type", "application/json")
            .header("User-Agent", "momo-doorbell/1")
            .header("Authorization", format!("Bearer {secret}"))
            .body(body.to_vec())
            .send()
            .await;

        match response {
            Ok(response) => {
                let status = response.status().as_u16();
                drop(response.bytes().await);
                classify(status)
            }
            Err(error) => DeliveryResult::Transient {
                reason: if error.is_timeout() {
                    "request timed out".to_string()
                } else {
                    "request failed".to_string()
                },
                status: None,
            },
        }
    }
}

/// Swift's status table, kept as a free function so the mapping is testable
/// without a socket.
pub fn classify(status: u16) -> DeliveryResult {
    if (200..300).contains(&status) {
        return DeliveryResult::Ok(status);
    }
    if status >= 500 {
        return DeliveryResult::ServerFailure(status);
    }
    if status == 408 || status == 429 {
        return DeliveryResult::Transient {
            reason: format!("HTTP {status}"),
            status: Some(status),
        };
    }
    // Redirects land here on purpose — see the module header, property 3.
    DeliveryResult::Permanent {
        reason: format!("HTTP {status}"),
        status: Some(status),
    }
}

/// Parse `Retry-After` as integer/fractional seconds or an RFC-2822 HTTP-date.
/// Returns whole seconds rounded up and clamped to `[1, MAX_RETRY_AFTER_SECONDS]`.
pub fn parse_retry_after_header(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(secs) = trimmed.parse::<f64>() {
        if secs.is_finite() && secs >= 0.0 {
            let ceiled = secs.ceil();
            if ceiled >= MAX_RETRY_AFTER_SECONDS as f64 {
                return Some(MAX_RETRY_AFTER_SECONDS);
            }
            return Some((ceiled as i64).clamp(1, MAX_RETRY_AFTER_SECONDS));
        }
        return None;
    }
    if let Ok(when) = chrono::DateTime::parse_from_rfc2822(trimmed) {
        let delta = when.with_timezone(&chrono::Utc) - chrono::Utc::now();
        return Some(delta.num_seconds().clamp(1, MAX_RETRY_AFTER_SECONDS));
    }
    None
}

/// Parse Discord 429 JSON `{"retry_after": 1.234}` into whole seconds rounded
/// up and clamped to `[1, MAX_RETRY_AFTER_SECONDS]`.
pub fn parse_discord_retry_after_body(body: &[u8]) -> Option<i64> {
    let parsed: serde_json::Value = serde_json::from_slice(body).ok()?;
    let secs = parsed.get("retry_after")?.as_f64()?;
    if !secs.is_finite() || secs < 0.0 {
        return None;
    }
    let ceiled = secs.ceil();
    if ceiled >= MAX_RETRY_AFTER_SECONDS as f64 {
        return Some(MAX_RETRY_AFTER_SECONDS);
    }
    Some((ceiled as i64).clamp(1, MAX_RETRY_AFTER_SECONDS))
}

/// Parse Discord normal-response rate-limit headers (`X-RateLimit-Remaining`
/// and `X-RateLimit-Reset-After`) to proactively pace the next request.
pub fn parse_discord_rate_limit_hint(
    headers: &reqwest::header::HeaderMap,
) -> Option<RateLimitHint> {
    let remaining: u32 = headers
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse().ok())?;
    if remaining > 0 {
        return None;
    }
    let reset_after: f64 = headers
        .get("x-ratelimit-reset-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse().ok())?;
    if !reset_after.is_finite() || reset_after <= 0.0 {
        return None;
    }
    let max_ms = (MAX_RETRY_AFTER_SECONDS as u64) * 1_000;
    let ms = (reset_after * 1_000.0).ceil();
    let delay_ms = if ms >= max_ms as f64 {
        max_ms
    } else {
        (ms as u64).max(1)
    };
    Some(RateLimitHint { delay_ms })
}

/// Match Slack's allowlisted gone/disabled body tokens (case-insensitive exact
/// match after trimming). Never returns raw body text.
pub fn slack_gone_error_code(body: &[u8]) -> Option<&'static str> {
    let text = std::str::from_utf8(body).ok()?.trim();
    SLACK_GONE_ERROR_CODES
        .iter()
        .copied()
        .find(|code| text.eq_ignore_ascii_case(code))
}

/// Classify a Slack or Discord HTTP response according to each service's
/// verified official documentation (ADR-0233 D9 / `webhook-facts-verified-1210.md`).
pub fn classify_adapter_response(
    format: SubscriptionFormat,
    status: u16,
    headers: &reqwest::header::HeaderMap,
    body: &[u8],
) -> DeliveryResult {
    let retry_after_header = headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_retry_after_header);

    match format {
        SubscriptionFormat::Slack => {
            // Undocumented status codes for `no_service` family: check body
            // before status so a gone webhook is never misclassified.
            if let Some(code) = slack_gone_error_code(body) {
                return DeliveryResult::EndpointGone {
                    status,
                    provider_code: Some(code),
                    reason: format!("slack endpoint gone: {code} (HTTP {status})"),
                };
            }
            match status {
                200 => DeliveryResult::Ok(200),
                404 => DeliveryResult::EndpointGone {
                    status: 404,
                    provider_code: Some("channel_not_found"),
                    reason: "slack webhook endpoint not found (HTTP 404)".to_string(),
                },
                410 => DeliveryResult::EndpointGone {
                    status: 410,
                    provider_code: Some("channel_is_archived"),
                    reason: "slack webhook channel archived (HTTP 410)".to_string(),
                },
                429 => DeliveryResult::RateLimited {
                    status: 429,
                    retry_after_seconds: retry_after_header,
                    reason: match retry_after_header {
                        Some(secs) => format!("HTTP 429 (retry-after {secs}s)"),
                        None => "HTTP 429".to_string(),
                    },
                },
                408 => DeliveryResult::Transient {
                    reason: "HTTP 408".to_string(),
                    status: Some(408),
                },
                500..=599 => DeliveryResult::ServerFailure(status),
                // 400 (`invalid_payload`/`user_not_found`), 403 (`action_prohibited`),
                // 3xx redirects, and any other non-200: do not retry, do not auto-disable.
                _ => DeliveryResult::Permanent {
                    reason: format!("HTTP {status}"),
                    status: Some(status),
                },
            }
        }
        SubscriptionFormat::Discord => match status {
            200 | 204 => match parse_discord_rate_limit_hint(headers) {
                Some(rate_limit) => DeliveryResult::OkWithRateLimit { status, rate_limit },
                None => DeliveryResult::Ok(status),
            },
            404 => DeliveryResult::EndpointGone {
                status: 404,
                provider_code: Some("unknown_webhook"),
                reason: "discord webhook not found (HTTP 404)".to_string(),
            },
            429 => {
                let reset_after = headers
                    .get("x-ratelimit-reset-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_retry_after_header);
                let retry_after_seconds = retry_after_header
                    .or_else(|| parse_discord_retry_after_body(body))
                    .or(reset_after);
                DeliveryResult::RateLimited {
                    status: 429,
                    retry_after_seconds,
                    reason: match retry_after_seconds {
                        Some(secs) => format!("HTTP 429 (retry-after {secs}s)"),
                        None => "HTTP 429".to_string(),
                    },
                }
            }
            // Official Discord docs: 401/403/429 count toward the 10,000 / 10 min
            // invalid-request IP ban, so 401 and 403 must never be retried.
            401 | 403 => DeliveryResult::Permanent {
                reason: format!("discord auth/permission refused (HTTP {status})"),
                status: Some(status),
            },
            408 => DeliveryResult::Transient {
                reason: "HTTP 408".to_string(),
                status: Some(408),
            },
            500..=599 => DeliveryResult::ServerFailure(status),
            _ => DeliveryResult::Permanent {
                reason: format!("HTTP {status}"),
                status: Some(status),
            },
        },
        SubscriptionFormat::Oort => {
            if status == 429 {
                return DeliveryResult::RateLimited {
                    status: 429,
                    retry_after_seconds: retry_after_header,
                    reason: match retry_after_header {
                        Some(secs) => format!("HTTP 429 (retry-after {secs}s)"),
                        None => "HTTP 429".to_string(),
                    },
                };
            }
            classify(status)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_status_table_matches_swift() {
        assert_eq!(classify(200), DeliveryResult::Ok(200));
        assert_eq!(classify(204), DeliveryResult::Ok(204));
        assert_eq!(classify(500), DeliveryResult::ServerFailure(500));
        assert_eq!(classify(503), DeliveryResult::ServerFailure(503));
        assert!(matches!(
            classify(429),
            DeliveryResult::Transient {
                status: Some(429),
                ..
            }
        ));
        assert!(matches!(
            classify(408),
            DeliveryResult::Transient {
                status: Some(408),
                ..
            }
        ));
        assert!(matches!(
            classify(404),
            DeliveryResult::Permanent {
                status: Some(404),
                ..
            }
        ));
        assert!(
            matches!(
                classify(302),
                DeliveryResult::Permanent {
                    status: Some(302),
                    ..
                }
            ),
            "a POST redirect is not followed: re-pinning every hop is not v0 work"
        );
    }

    /// The audit's whole discriminator. A refusal and a throw must NOT produce
    /// a row saying a payload left, and every answered status must.
    #[test]
    fn only_an_answered_status_counts_as_an_egress() {
        assert_eq!(DeliveryResult::Ok(201).delivered_status(), Some(201));
        assert_eq!(
            DeliveryResult::ServerFailure(502).delivered_status(),
            Some(502)
        );
        assert_eq!(
            DeliveryResult::Transient {
                reason: "HTTP 429".into(),
                status: Some(429)
            }
            .delivered_status(),
            Some(429)
        );
        assert_eq!(
            DeliveryResult::Permanent {
                reason: "SSRF guard rejected destination".into(),
                status: None
            }
            .delivered_status(),
            None,
            "nothing left the process, so nothing may be written to the #1204 ledger"
        );
        assert_eq!(
            DeliveryResult::Transient {
                reason: "request failed".into(),
                status: None
            }
            .delivered_status(),
            None
        );
        assert_eq!(
            DeliveryResult::RateLimited {
                status: 429,
                retry_after_seconds: Some(5),
                reason: "HTTP 429".into(),
            }
            .delivered_status(),
            Some(429)
        );
        assert_eq!(
            DeliveryResult::EndpointGone {
                status: 404,
                provider_code: Some("unknown_webhook"),
                reason: "gone".into(),
            }
            .delivered_status(),
            Some(404)
        );
    }

    #[test]
    fn slack_response_classification_follows_official_docs() {
        let empty = reqwest::header::HeaderMap::new();
        assert_eq!(
            classify_adapter_response(SubscriptionFormat::Slack, 200, &empty, b"ok"),
            DeliveryResult::Ok(200)
        );
        // 404 and 410 immediately disable.
        assert!(matches!(
            classify_adapter_response(SubscriptionFormat::Slack, 404, &empty, b"channel_not_found"),
            DeliveryResult::EndpointGone {
                status: 404,
                provider_code: Some("channel_not_found"),
                ..
            }
        ));
        assert!(matches!(
            classify_adapter_response(
                SubscriptionFormat::Slack,
                410,
                &empty,
                b"channel_is_archived"
            ),
            DeliveryResult::EndpointGone {
                status: 410,
                provider_code: Some("channel_is_archived"),
                ..
            }
        ));
        // Undocumented-status gone tokens match regardless of status code.
        for code in SLACK_GONE_ERROR_CODES {
            for status in [400u16, 403, 404, 200] {
                assert!(
                    matches!(
                        classify_adapter_response(
                            SubscriptionFormat::Slack,
                            status,
                            &empty,
                            code.as_bytes()
                        ),
                        DeliveryResult::EndpointGone {
                            provider_code: Some(matched),
                            ..
                        } if matched == code
                    ),
                    "Slack {status} + {code} must classify as EndpointGone"
                );
            }
        }
        // 403 action_prohibited is an admin restriction: do NOT retry, do NOT disable.
        assert!(matches!(
            classify_adapter_response(SubscriptionFormat::Slack, 403, &empty, b"action_prohibited"),
            DeliveryResult::Permanent {
                status: Some(403),
                ..
            }
        ));
        // 400 invalid_payload: do NOT retry, do NOT disable.
        assert!(matches!(
            classify_adapter_response(SubscriptionFormat::Slack, 400, &empty, b"invalid_payload"),
            DeliveryResult::Permanent {
                status: Some(400),
                ..
            }
        ));
        // 429 Retry-After header.
        let mut rl_headers = reqwest::header::HeaderMap::new();
        rl_headers.insert("retry-after", "12".parse().unwrap());
        assert_eq!(
            classify_adapter_response(SubscriptionFormat::Slack, 429, &rl_headers, b""),
            DeliveryResult::RateLimited {
                status: 429,
                retry_after_seconds: Some(12),
                reason: "HTTP 429 (retry-after 12s)".to_string(),
            }
        );
        // 500 rollup_error feeds consecutive 5xx ledger.
        assert_eq!(
            classify_adapter_response(SubscriptionFormat::Slack, 500, &empty, b"rollup_error"),
            DeliveryResult::ServerFailure(500)
        );
    }

    /// #6751 × #6746: Slack 403 / 400 and Discord 401 / 403 end the delivery
    /// and are ignored by both disable rules; a gone webhook still switches
    /// off, and an oort 4xx still counts.
    #[test]
    fn adapter_refusals_end_the_delivery_without_counting() {
        use momo_webhook::{failure_decision, DisableRule, FailureClass as F, FailureDecision};
        let empty = reqwest::header::HeaderMap::new();
        let rules = [
            DisableRule::ConsecutiveFailures,
            DisableRule::LegacyServer5xx,
        ];
        for (format, status, body) in [
            (SubscriptionFormat::Slack, 403u16, &b"action_prohibited"[..]),
            (SubscriptionFormat::Slack, 400, &b"invalid_payload"[..]),
            (SubscriptionFormat::Discord, 401, &b"{}"[..]),
            (SubscriptionFormat::Discord, 403, &b"{}"[..]),
        ] {
            let result = classify_adapter_response(format, status, &empty, body);
            let class = failure_class_for(format, &result);
            assert_eq!(class, Some(F::ProviderRejected), "{format} {status}");
            for rule in rules {
                assert_eq!(
                    failure_decision(rule, F::ProviderRejected),
                    FailureDecision::Ignore,
                    "{format} {status} under {rule:?}"
                );
            }
        }
        // A gone webhook still switches off under both rules.
        let gone = classify_adapter_response(SubscriptionFormat::Discord, 404, &empty, b"{}");
        assert_eq!(
            failure_class_for(SubscriptionFormat::Discord, &gone),
            Some(F::ProviderGone)
        );
        for rule in rules {
            assert_eq!(
                failure_decision(rule, F::ProviderGone),
                FailureDecision::DisableNow
            );
        }
        // An oort receiver's 403 keeps counting under the #6746 rule.
        let oort_403 = DeliveryResult::Permanent {
            reason: "HTTP 403".into(),
            status: Some(403),
        };
        assert_eq!(
            failure_class_for(SubscriptionFormat::Oort, &oort_403),
            Some(F::ClientError)
        );
        assert_eq!(
            failure_decision(DisableRule::ConsecutiveFailures, F::ClientError),
            FailureDecision::Count
        );
        // A refusal before any answer (address policy) keeps its own class.
        let refused = DeliveryResult::Permanent {
            reason: "SSRF guard rejected destination".into(),
            status: None,
        };
        assert_eq!(
            failure_class_for(SubscriptionFormat::Slack, &refused),
            Some(F::Refused)
        );
    }

    #[test]
    fn discord_response_classification_follows_official_docs() {
        let empty = reqwest::header::HeaderMap::new();
        assert_eq!(
            classify_adapter_response(SubscriptionFormat::Discord, 200, &empty, b"{}"),
            DeliveryResult::Ok(200)
        );
        assert_eq!(
            classify_adapter_response(SubscriptionFormat::Discord, 204, &empty, b""),
            DeliveryResult::Ok(204)
        );
        // Remaining 0 + Reset-After yields a proactive rate-limit hint.
        let mut hint_headers = reqwest::header::HeaderMap::new();
        hint_headers.insert("x-ratelimit-remaining", "0".parse().unwrap());
        hint_headers.insert("x-ratelimit-reset-after", "2.35".parse().unwrap());
        assert_eq!(
            classify_adapter_response(SubscriptionFormat::Discord, 200, &hint_headers, b"{}"),
            DeliveryResult::OkWithRateLimit {
                status: 200,
                rate_limit: RateLimitHint { delay_ms: 2_350 },
            }
        );
        // 404 immediately disables.
        assert!(matches!(
            classify_adapter_response(SubscriptionFormat::Discord, 404, &empty, b"{}"),
            DeliveryResult::EndpointGone {
                status: 404,
                provider_code: Some("unknown_webhook"),
                ..
            }
        ));
        // 401/403 must never retry (prevents IP ban) and must not auto-disable.
        for status in [401u16, 403] {
            assert!(matches!(
                classify_adapter_response(SubscriptionFormat::Discord, status, &empty, b"{}"),
                DeliveryResult::Permanent {
                    status: Some(s),
                    ..
                } if s == status
            ));
        }
        // 429 reads JSON `retry_after` when `Retry-After` header is absent.
        assert_eq!(
            classify_adapter_response(
                SubscriptionFormat::Discord,
                429,
                &empty,
                br#"{"message":"You are being rate limited.","retry_after":3.25}"#,
            ),
            DeliveryResult::RateLimited {
                status: 429,
                retry_after_seconds: Some(4),
                reason: "HTTP 429 (retry-after 4s)".to_string(),
            }
        );
        // Oversized Retry-After is clamped to MAX_RETRY_AFTER_SECONDS.
        let mut huge = reqwest::header::HeaderMap::new();
        huge.insert("retry-after", "999999999".parse().unwrap());
        assert_eq!(
            classify_adapter_response(SubscriptionFormat::Discord, 429, &huge, b""),
            DeliveryResult::RateLimited {
                status: 429,
                retry_after_seconds: Some(MAX_RETRY_AFTER_SECONDS),
                reason: format!("HTTP 429 (retry-after {MAX_RETRY_AFTER_SECONDS}s)"),
            }
        );
    }

    #[tokio::test]
    async fn safe_transport_rejects_foreign_host_and_loopback_for_adapters_without_egress() {
        let transport = SafeWebhookTransport::new(true, Duration::from_millis(200));
        // Even with allow_development_http=true, Slack/Discord refuse non-official hosts and http/loopback.
        for (format, bad_url) in [
            (
                SubscriptionFormat::Slack,
                OutboundUrl {
                    scheme: "https".into(),
                    host: "example.com".into(),
                    port: None,
                    path_and_query: "/services/T00000000/B00000000/secretToken1234".into(),
                    absolute: "https://example.com/services/T00000000/B00000000/secretToken1234"
                        .into(),
                },
            ),
            (
                SubscriptionFormat::Discord,
                OutboundUrl {
                    scheme: "https".into(),
                    host: "discordapp.com".into(),
                    port: None,
                    path_and_query: "/api/webhooks/123456789012345678/secretToken1234".into(),
                    absolute:
                        "https://discordapp.com/api/webhooks/123456789012345678/secretToken1234"
                            .into(),
                },
            ),
            (
                SubscriptionFormat::Slack,
                OutboundUrl {
                    scheme: "http".into(),
                    host: "127.0.0.1".into(),
                    port: Some(9),
                    path_and_query: "/services/T00000000/B00000000/secretToken1234".into(),
                    absolute: "http://127.0.0.1:9/services/T00000000/B00000000/secretToken1234"
                        .into(),
                },
            ),
        ] {
            let result = transport.deliver_adapter(format, &bad_url, b"{}").await;
            assert_eq!(
                result,
                DeliveryResult::Permanent {
                    reason: "SSRF guard rejected destination".to_string(),
                    status: None,
                },
                "SafeWebhookTransport must refuse {format} to {}",
                bad_url.absolute
            );
            assert_eq!(result.delivered_status(), None);
        }
    }

    /// Occurrence and attempt are independent of signature overlap and manual re-delivery.
    #[test]
    fn headers_change_only_for_overlap_and_redelivery() {
        let body = br#"{"kind":"mention"}"#;
        let plain = request_headers(
            &OutboundRequest {
                delivery_id: "42",
                event_id: Some(uuid::Uuid::from_u128(7)),
                attempt: 2,
                event_kind: "mention",
                secrets: &["current"],
                body,
                redelivery: false,
            },
            "1700000000",
        );
        let names: Vec<&str> = plain.iter().map(|(name, _)| *name).collect();
        assert_eq!(
            names,
            [
                "Content-Type",
                "User-Agent",
                "X-Momo-Delivery",
                "X-Momo-Event",
                "X-Momo-Timestamp",
                "X-Momo-Signature",
                "X-Momo-Event-Id",
                "X-Momo-Attempt"
            ]
        );
        assert_eq!(
            plain[5].1,
            format!(
                "v1={}",
                momo_webhook::delivery_signature("current", "1700000000", body)
            )
        );

        let overlap = request_headers(
            &OutboundRequest {
                delivery_id: "43",
                event_id: Some(uuid::Uuid::from_u128(7)),
                attempt: 1,
                event_kind: "mention",
                secrets: &["current", "previous"],
                body,
                redelivery: true,
            },
            "1700000000",
        );
        assert_eq!(plain[6].1, uuid::Uuid::from_u128(7).to_string());
        assert_eq!(plain[6], overlap[6]);
        assert_eq!(plain[7].1, "2");
        assert_eq!(overlap[7].1, "1");
        let signature = &overlap
            .iter()
            .find(|(name, _)| *name == "X-Momo-Signature")
            .expect("signature")
            .1;
        assert!(signature.contains(&momo_webhook::delivery_signature(
            "previous",
            "1700000000",
            body
        )));
        assert!(overlap
            .iter()
            .any(|(name, value)| *name == "X-Momo-Redelivery" && value == "true"));
    }

    /// Every answer maps to the class the #6746 rule is written in.
    #[test]
    fn every_answer_has_its_failure_class() {
        use momo_webhook::FailureClass as F;
        assert_eq!(failure_class(&classify(200)), None);
        assert_eq!(failure_class(&classify(410)), Some(F::Gone));
        assert_eq!(failure_class(&classify(404)), Some(F::ClientError));
        assert_eq!(failure_class(&classify(302)), Some(F::ClientError));
        assert_eq!(failure_class(&classify(408)), Some(F::Timeout));
        assert_eq!(failure_class(&classify(429)), Some(F::RateLimited));
        assert_eq!(failure_class(&classify(503)), Some(F::ServerError));
        assert_eq!(
            failure_class(&DeliveryResult::Transient {
                reason: TIMEOUT_REASON.into(),
                status: None
            }),
            Some(F::Timeout)
        );
        assert_eq!(
            failure_class(&DeliveryResult::Transient {
                reason: "request failed".into(),
                status: None
            }),
            Some(F::Connect)
        );
        assert_eq!(
            failure_class(&DeliveryResult::Permanent {
                reason: "SSRF guard rejected destination".into(),
                status: None
            }),
            Some(F::Refused)
        );
        // #6751's answers fold into the same table.
        assert_eq!(
            failure_class(&DeliveryResult::EndpointGone {
                status: 404,
                provider_code: Some("unknown_webhook"),
                reason: "HTTP 404".into(),
            }),
            Some(F::ProviderGone)
        );
        assert_eq!(
            failure_class(&DeliveryResult::RateLimited {
                status: 429,
                retry_after_seconds: Some(5),
                reason: "HTTP 429".into(),
            }),
            Some(F::RateLimited)
        );
        assert_eq!(
            failure_class(&DeliveryResult::OkWithRateLimit {
                status: 200,
                rate_limit: RateLimitHint { delay_ms: 1000 },
            }),
            None
        );
    }
}
