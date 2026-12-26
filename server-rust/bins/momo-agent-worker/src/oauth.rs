//! The OAuth token refresh half of the OpenAI provider (ADR-0147 결정 2).
//!
//! ## Why the refresh lives here and not in momo-server
//!
//! ADR-0147 결정 4 keeps invariant #2 intact: "momo-server는 여전히 HTTP 0 …
//! OAuth 호출·갱신은 전부 agent-worker". This binary already owns the only
//! outbound HTTP in the write path, so the refresh call adds a *method* to an
//! existing boundary rather than a new boundary. `momo-server` links no HTTP
//! client and still does not.
//!
//! ## The wire, measured
//!
//! Ground truth is the shipped Codex CLI (`@openai/codex` 0.144.1, platform
//! binary `codex-darwin-arm64`), read as strings — never as credentials:
//!
//! * token endpoint `https://auth.openai.com/oauth/token`;
//! * request body `CreateOAuth2TokenRequestBody{client_id, grant_type, code,
//!   redirect_uri, code_verifier, refresh_token}`;
//! * response body `CreateOAuth2TokenResponseBody{token_type, expires_in,
//!   refresh_token, access_token, id_token}`.
//!
//! That is a plain RFC 6749 §6 refresh grant, so this module sends exactly
//! `{grant_type: "refresh_token", refresh_token, client_id?}` and reads back
//! `access_token` (required), `refresh_token` (optional — rotation), and
//! `expires_in` (optional). Nothing provider-proprietary is invented, and the
//! endpoint is per-link data (see [`momo_settings::OpenAiOAuthCredential`]) so a
//! test — or a second tenant — points it elsewhere without a code change.
//!
//! ## What a failure means to a user
//!
//! A refresh that fails is **not** a transient provider outage: the grant is
//! gone, revoked, rotated away, or was never valid. Retrying it eight times over
//! a backoff spends the turn's budget on a guaranteed repeat and leaves the
//! person staring at silence. So [`RefreshError::is_retryable`] admits only the
//! two shapes that genuinely are transient (no answer, 5xx), and everything else
//! ends the run with [`relogin_message`] — a sentence that names the one action
//! that fixes it.

use std::time::Duration;

use async_trait::async_trait;
use momo_settings::EgressPolicy;
use serde::Deserialize;
use serde_json::json;

use crate::egress::EgressGuard;
use crate::provider::ProviderError;

/// How far ahead of expiry a token counts as expired.
///
/// A request issued a second before the deadline can still arrive after it, and
/// that costs a full round trip plus a 401 before the retry. One minute is the
/// same order as the `expires_in` values OAuth providers issue for this grant
/// (tens of minutes), so it buys the margin without materially shortening the
/// token's useful life.
pub const EXPIRY_SKEW_MS: i64 = 60_000;

/// What the token endpoint answered.
#[derive(Clone, PartialEq, Eq)]
pub struct RefreshedTokens {
    pub access_token: String,
    /// Present only when the provider rotated the grant.
    pub refresh_token: Option<String>,
    /// Lifetime in seconds, as `expires_in`. Absent when the provider does not
    /// say — the credential then records no deadline and refreshes reactively.
    pub expires_in_secs: Option<i64>,
}

impl std::fmt::Debug for RefreshedTokens {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RefreshedTokens")
            .field("access_token", &"<redacted>")
            .field("rotated_refresh_token", &self.refresh_token.is_some())
            .field("expires_in_secs", &self.expires_in_secs)
            .finish()
    }
}

impl RefreshedTokens {
    /// The absolute deadline this answer implies, or `None` when the provider
    /// reported no lifetime.
    pub fn expires_at_ms(&self, now_ms: i64) -> Option<i64> {
        self.expires_in_secs
            .filter(|seconds| *seconds > 0)
            .map(|seconds| now_ms.saturating_add(seconds.saturating_mul(1_000)))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RefreshError {
    /// The endpoint refused the grant (`invalid_grant`, 400/401/403). Terminal.
    #[error("token endpoint rejected the refresh grant: {0}")]
    Rejected(String),
    #[error("token endpoint answered with HTTP {0}")]
    HttpStatus(u16),
    #[error("token endpoint did not answer: {0}")]
    Unreachable(String),
    #[error("token endpoint returned an unusable response: {0}")]
    InvalidResponse(String),
    /// The link has no grant to refresh with — a half-written OAuth link.
    #[error("provider link carries no refresh token")]
    MissingGrant,
    /// #2852 / #2894: the token endpoint is (or resolves to) an address the
    /// egress policy refuses. A verdict, never retried.
    #[error("token endpoint egress refused: {0}")]
    EgressDenied(String),
    /// ADR-0228 D4 (#6456): model vault envelope cannot be sealed or re-sealed
    /// (symbolic reason only, never secret material). Terminal.
    #[error("model vault closed: {0}")]
    VaultClosed(String),
    /// ADR-0245 CQ6-3 (#8097): the link could not be read again right before the refresh. Nothing was spent.
    #[error("provider link could not be read before the refresh: {0}")]
    VaultUnreadable(String),
}

impl RefreshError {
    /// Only "no answer" — the endpoint's or our database's — and 5xx are worth
    /// a second attempt. A rejected grant, a
    /// 4xx, and an undecodable body all repeat identically, and each retry
    /// leaves the user waiting through another backoff for the same outcome.
    pub fn is_retryable(&self) -> bool {
        match self {
            RefreshError::Unreachable(_) | RefreshError::VaultUnreadable(_) => true,
            RefreshError::HttpStatus(status) => (500..600).contains(status),
            RefreshError::Rejected(_)
            | RefreshError::InvalidResponse(_)
            | RefreshError::MissingGrant
            | RefreshError::EgressDenied(_)
            | RefreshError::VaultClosed(_) => false,
        }
    }
}

/// The user-visible sentence for a dead grant (ADR-0147 결정 2: "갱신 실패 = run
/// 실패 + 사용자 가시 오류(재로그인 안내)").
///
/// It names the actual repair (re-run the local login and re-register the
/// result) because the person reading it in a channel cannot fix an OAuth grant
/// any other way, and "provider error" would send them to the wrong place.
///
/// goal B8 H2 removed the `Details: {reason}` tail. A refused grant answers with
/// the provider's own body, which is JSON at best and quoted the token it
/// refused at worst; that text belongs in `agent_run.error.reason`, which is
/// where it now goes, and not on a channel timeline.
pub const fn relogin_message() -> &'static str {
    "연결된 계정의 로그인이 만료됐어요. 내 맥에서 다시 로그인한 뒤 AI 화면에서 다시 등록해 주세요."
}

/// The seam the worker calls and the conformance harness points at its own
/// server.
#[async_trait]
pub trait TokenRefresher: Send + Sync {
    async fn refresh(
        &self,
        token_endpoint: &str,
        client_id: Option<&str>,
        refresh_token: &str,
    ) -> Result<RefreshedTokens, RefreshError>;
}

// ---------------------------------------------------------------------------
// the real one
// ---------------------------------------------------------------------------

/// `POST {token_endpoint}` with an RFC 6749 §6 refresh grant.
///
/// #2894: the token endpoint is operator-typed text (`oauth.tokenEndpoint`),
/// and the request carries the refresh grant, so it gets the same egress guard
/// as the provider call — guarded resolver, no redirects, no proxy — plus the
/// literal/pre-DNS precheck.
pub struct HttpTokenRefresher {
    /// `None` when the guarded client could not be built. There is deliberately
    /// no unguarded fallback: a refresh that cannot be guarded fails.
    client: Option<reqwest::Client>,
    guard: EgressGuard,
}

impl HttpTokenRefresher {
    /// `policy` should be the worker's egress policy **without** the env
    /// provider host — that trust is for `HERMES_BASE_URL`, not for a token
    /// endpoint.
    pub fn new(request_timeout: Duration, mut policy: EgressPolicy) -> HttpTokenRefresher {
        policy.operator_hosts.clear();
        let guard = EgressGuard::system(policy, request_timeout);
        HttpTokenRefresher::with_guard(request_timeout, guard)
    }

    pub fn with_guard(request_timeout: Duration, guard: EgressGuard) -> HttpTokenRefresher {
        let client = guard
            .client(reqwest::Client::builder().timeout(request_timeout))
            .map_err(|error| {
                tracing::warn!(error = %error, "oauth refresh client build failed; refreshes will fail");
            })
            .ok();
        HttpTokenRefresher { client, guard }
    }
}

#[async_trait]
impl TokenRefresher for HttpTokenRefresher {
    async fn refresh(
        &self,
        token_endpoint: &str,
        client_id: Option<&str>,
        refresh_token: &str,
    ) -> Result<RefreshedTokens, RefreshError> {
        if refresh_token.trim().is_empty() {
            return Err(RefreshError::MissingGrant);
        }
        let mut body = json!({
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
        });
        if let Some(client_id) = client_id.map(str::trim).filter(|value| !value.is_empty()) {
            body["client_id"] = json!(client_id);
        }

        crate::egress::precheck_url(&self.guard, token_endpoint)
            .await
            .map_err(|error| match error {
                ProviderError::Unreachable(message) => RefreshError::Unreachable(message),
                other => RefreshError::EgressDenied(other.to_string()),
            })?;
        let Some(client) = self.client.as_ref() else {
            return Err(RefreshError::Unreachable(
                "the guarded token-endpoint client could not be built".into(),
            ));
        };
        let response = client
            .post(token_endpoint)
            .json(&body)
            .send()
            .await
            // `reqwest`'s Display prints the URL but never the request body, so
            // the grant cannot ride out through this string. The turn loop
            // redacts it a second time before anything durable sees it.
            .map_err(|error| RefreshError::Unreachable(error.to_string()))?;

        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|error| RefreshError::Unreachable(error.to_string()))?;
        if status != 200 {
            // An OAuth error body is `{"error": "...", "error_description": "..."}`
            // (RFC 6749 §5.2). Reporting that code is what turns "HTTP 400" into
            // "invalid_grant", which is the difference between an operator
            // guessing and an operator knowing to log in again.
            if let Some(reason) = decode_oauth_error(&text) {
                return Err(RefreshError::Rejected(reason));
            }
            return Err(RefreshError::HttpStatus(status));
        }
        parse_token_response(&text)
    }
}

/// Decode one token-endpoint success body.
pub fn parse_token_response(body: &str) -> Result<RefreshedTokens, RefreshError> {
    // A 200 carrying an OAuth error object is a refusal, not a token. Decoding it
    // as a token would produce an empty access token and a turn that fails one
    // layer later with a much less useful reason.
    if let Some(reason) = decode_oauth_error(body) {
        return Err(RefreshError::Rejected(reason));
    }
    let raw: RawTokenResponse = serde_json::from_str(body)
        .map_err(|error| RefreshError::InvalidResponse(error.to_string()))?;
    let access_token = raw
        .access_token
        .map(|token| token.trim().to_string())
        .filter(|token| !token.is_empty())
        .ok_or_else(|| RefreshError::InvalidResponse("response carries no access_token".into()))?;
    Ok(RefreshedTokens {
        access_token,
        refresh_token: raw
            .refresh_token
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty()),
        expires_in_secs: raw.expires_in,
    })
}

/// `{"error": "...", "error_description": "..."}` → the label to report.
fn decode_oauth_error(body: &str) -> Option<String> {
    let raw: RawOAuthError = serde_json::from_str(body).ok()?;
    let code = raw.error?.trim().to_string();
    if code.is_empty() {
        return None;
    }
    match raw
        .error_description
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
    {
        Some(description) => Some(format!("{code}: {description}")),
        None => Some(code),
    }
}

#[derive(Deserialize)]
struct RawTokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
}

#[derive(Deserialize)]
struct RawOAuthError {
    error: Option<String>,
    error_description: Option<String>,
}

// ---------------------------------------------------------------------------
// the deterministic one
// ---------------------------------------------------------------------------

/// A refresher whose answer is fixed at construction, for unit tests that need
/// no socket. The DB-backed conformance suite deliberately uses the **real**
/// [`HttpTokenRefresher`] against its own in-test server instead, so the wire
/// above is exercised rather than assumed.
pub struct MockTokenRefresher {
    outcome: Result<RefreshedTokens, RefreshError>,
    calls: std::sync::Mutex<Vec<(String, Option<String>, String)>>,
}

impl MockTokenRefresher {
    pub fn answering(tokens: RefreshedTokens) -> MockTokenRefresher {
        MockTokenRefresher {
            outcome: Ok(tokens),
            calls: std::sync::Mutex::new(Vec::new()),
        }
    }

    pub fn failing(error: RefreshError) -> MockTokenRefresher {
        MockTokenRefresher {
            outcome: Err(error),
            calls: std::sync::Mutex::new(Vec::new()),
        }
    }

    /// `(token_endpoint, client_id, refresh_token)` per call.
    pub fn calls(&self) -> Vec<(String, Option<String>, String)> {
        self.calls.lock().expect("mock refresher lock").clone()
    }
}

#[async_trait]
impl TokenRefresher for MockTokenRefresher {
    async fn refresh(
        &self,
        token_endpoint: &str,
        client_id: Option<&str>,
        refresh_token: &str,
    ) -> Result<RefreshedTokens, RefreshError> {
        self.calls.lock().expect("mock refresher lock").push((
            token_endpoint.to_string(),
            client_id.map(str::to_string),
            refresh_token.to_string(),
        ));
        self.outcome.clone()
    }
}

#[cfg(test)]
mod tests {

    // -----------------------------------------------------------------------
    // #2894 — the token endpoint is behind the same egress guard
    // -----------------------------------------------------------------------

    use crate::egress::tests::ScriptedLookup;
    use crate::egress::HostLookup;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// A loopback HTTP server that counts connections and answers every one
    /// with `response` verbatim.
    async fn counting_server(response: String) -> (u16, Arc<AtomicUsize>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                counter.fetch_add(1, Ordering::SeqCst);
                let response = response.clone();
                tokio::spawn(async move {
                    let mut buffer = [0u8; 8192];
                    let _ = socket.read(&mut buffer).await;
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        (port, hits)
    }

    fn json_response(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn refresher(policy: EgressPolicy, lookup: Arc<dyn HostLookup>) -> HttpTokenRefresher {
        let timeout = Duration::from_secs(5);
        HttpTokenRefresher::with_guard(timeout, EgressGuard::new(policy, lookup, timeout))
    }

    const INTERNAL: &str = r#"{"error":"internal","error_description":"INTERNAL-SECRET-FROM-127"}"#;

    /// RED proof (#2894): a private literal and a name resolving to a private
    /// address never receive the refresh grant.
    #[tokio::test]
    async fn the_token_endpoint_never_reaches_a_private_address() {
        let (port, hits) = counting_server(json_response("400 Bad Request", INTERNAL)).await;
        for endpoint in [
            format!("http://127.0.0.1:{port}/oauth/token"),
            format!("http://[::ffff:127.0.0.1]:{port}/oauth/token"),
            format!("http://auth.attacker.example:{port}/oauth/token"),
        ] {
            let result = refresher(
                EgressPolicy::default(),
                ScriptedLookup::new(&[&["127.0.0.1"]]),
            )
            .refresh(&endpoint, None, "rt-grant")
            .await;
            assert!(
                matches!(result, Err(RefreshError::EgressDenied(_))),
                "{endpoint}: {result:?}"
            );
            assert!(!result.unwrap_err().is_retryable());
        }
        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "the grant reached the internal service"
        );
    }

    /// #2976: the token endpoint's precheck lookup is bounded by the refresh
    /// timeout too, and a slow resolver is `Unreachable`, not a verdict.
    #[tokio::test]
    async fn a_slow_token_endpoint_lookup_is_bounded_by_the_request_timeout() {
        let timeout = Duration::from_millis(300);
        let refresher = HttpTokenRefresher::with_guard(
            timeout,
            EgressGuard::new(
                EgressPolicy::default(),
                Arc::new(crate::egress::tests::SlowLookup {
                    delay: Duration::from_secs(6),
                }),
                timeout,
            ),
        );
        let started = std::time::Instant::now();
        let result = refresher
            .refresh("https://slow-dns.example/oauth/token", None, "rt-grant")
            .await;
        let elapsed = started.elapsed();
        assert!(elapsed < Duration::from_secs(2), "took {elapsed:?}");
        assert!(
            matches!(result, Err(RefreshError::Unreachable(_))),
            "{result:?}"
        );
    }

    /// The review's PoC: a permitted front answers 307 to an internal address.
    /// The redirect is not followed and nothing internal comes back.
    #[tokio::test]
    async fn a_307_from_the_token_endpoint_is_not_followed() {
        let (internal_port, internal_hits) =
            counting_server(json_response("400 Bad Request", INTERNAL)).await;
        let redirect = format!(
            "HTTP/1.1 307 Temporary Redirect\r\nlocation: http://127.0.0.1:{internal_port}/oauth/token\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
        );
        let (front_port, front_hits) = counting_server(redirect).await;
        let policy = EgressPolicy {
            allow_local: true,
            local_hosts: vec!["auth.front.internal".into()],
            operator_hosts: Vec::new(),
        };
        let result = refresher(policy, ScriptedLookup::new(&[&["127.0.0.1"]]))
            .refresh(
                &format!("http://auth.front.internal:{front_port}/oauth/token"),
                None,
                "rt-grant",
            )
            .await;
        assert_eq!(result, Err(RefreshError::HttpStatus(307)));
        assert_eq!(front_hits.load(Ordering::SeqCst), 1);
        assert_eq!(
            internal_hits.load(Ordering::SeqCst),
            0,
            "the redirect was followed"
        );
    }

    /// The operator's opt-in still reaches a listed token endpoint.
    #[tokio::test]
    async fn a_listed_token_endpoint_under_the_flag_still_refreshes() {
        let (port, hits) = counting_server(json_response(
            "200 OK",
            r#"{"access_token":"at-new","expires_in":60}"#,
        ))
        .await;
        let policy = EgressPolicy {
            allow_local: true,
            local_hosts: vec!["auth.internal".into()],
            operator_hosts: Vec::new(),
        };
        let tokens = refresher(policy, ScriptedLookup::new(&[&["127.0.0.1"]]))
            .refresh(
                &format!("http://auth.internal:{port}/oauth/token"),
                None,
                "rt-grant",
            )
            .await
            .expect("listed endpoint refreshes");
        assert_eq!(tokens.access_token, "at-new");
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    /// The env provider host is not a token-endpoint exemption.
    #[tokio::test]
    async fn the_env_provider_host_does_not_open_the_token_endpoint() {
        let policy = EgressPolicy::default().with_operator_base_url("http://127.0.0.1:8088/v1");
        let result = HttpTokenRefresher::new(Duration::from_secs(5), policy)
            .refresh("http://127.0.0.1:9/oauth/token", None, "rt-grant")
            .await;
        assert!(
            matches!(result, Err(RefreshError::EgressDenied(_))),
            "{result:?}"
        );
    }
    use super::*;

    #[test]
    fn a_refresh_answer_decodes_its_token_rotation_and_lifetime() {
        let body = r#"{"token_type":"Bearer","access_token":"at-new",
                       "refresh_token":"rt-new","expires_in":3600,"id_token":"ignored"}"#;
        let tokens = parse_token_response(body).expect("decode");
        assert_eq!(tokens.access_token, "at-new");
        assert_eq!(tokens.refresh_token.as_deref(), Some("rt-new"));
        assert_eq!(tokens.expires_at_ms(1_000), Some(3_601_000));
    }

    /// A provider that does not rotate omits `refresh_token`; the stored grant
    /// must survive that, which is asserted where it matters
    /// (`OpenAiOAuthCredential::apply_refresh`). Here: it decodes as `None`
    /// rather than as an empty rotation.
    #[test]
    fn a_non_rotating_answer_reports_no_rotation_and_no_deadline() {
        let tokens = parse_token_response(r#"{"access_token":"at-new"}"#).expect("decode");
        assert_eq!(tokens.refresh_token, None);
        assert_eq!(tokens.expires_at_ms(1_000), None);
        // `expires_in: 0` is not a lifetime — treating it as one would record a
        // deadline already in the past and refresh on every single turn.
        let zero = parse_token_response(r#"{"access_token":"a","expires_in":0}"#).expect("decode");
        assert_eq!(zero.expires_at_ms(1_000), None);
    }

    /// The difference between "log in again" and "the provider is having a bad
    /// day" is this decode. RFC 6749 §5.2 puts the answer in the body.
    #[test]
    fn an_oauth_error_body_is_named_rather_than_reported_as_a_bare_status() {
        assert_eq!(
            parse_token_response(
                r#"{"error":"invalid_grant","error_description":"token expired or revoked"}"#
            ),
            Err(RefreshError::Rejected(
                "invalid_grant: token expired or revoked".to_string()
            ))
        );
        assert_eq!(
            parse_token_response(r#"{"error":"invalid_grant"}"#),
            Err(RefreshError::Rejected("invalid_grant".to_string()))
        );
    }

    #[test]
    fn a_200_without_an_access_token_is_not_a_refresh() {
        assert!(matches!(
            parse_token_response(r#"{"token_type":"Bearer"}"#),
            Err(RefreshError::InvalidResponse(_))
        ));
        assert!(matches!(
            parse_token_response(r#"{"access_token":"   "}"#),
            Err(RefreshError::InvalidResponse(_))
        ));
        assert!(matches!(
            parse_token_response("<html>gateway</html>"),
            Err(RefreshError::InvalidResponse(_))
        ));
    }

    /// Retrying a refused grant eight times over a backoff spends the user's
    /// turn on a guaranteed repeat and delays the one message that helps them.
    #[test]
    fn only_no_answer_and_5xx_are_worth_retrying() {
        assert!(RefreshError::Unreachable("connect refused".into()).is_retryable());
        assert!(RefreshError::HttpStatus(503).is_retryable());
        assert!(!RefreshError::HttpStatus(400).is_retryable());
        assert!(!RefreshError::HttpStatus(401).is_retryable());
        assert!(!RefreshError::Rejected("invalid_grant".into()).is_retryable());
        assert!(!RefreshError::MissingGrant.is_retryable());
        assert!(!RefreshError::InvalidResponse("x".into()).is_retryable());
        assert!(
            !RefreshError::VaultClosed("invalid_binding:installation_id".into()).is_retryable()
        );
    }

    /// The message a person actually reads. It has to name the repair, because
    /// nobody can fix a revoked OAuth grant from inside the chat.
    #[test]
    fn the_relogin_message_names_the_repair_not_just_the_symptom() {
        let message = relogin_message();
        assert!(message.contains("다시 로그인"));
        assert!(message.contains("AI 화면에서"));
        // goal B8 H2: a refused grant answers with the provider's own body,
        // which quotes the token it refused often enough that it can never ride
        // a channel message. It goes to `agent_run.error.reason` instead.
        assert!(!message.contains("Details"), "{message}");
    }

    /// The debug path a future `tracing::error!(?tokens)` would take.
    #[test]
    fn debugging_a_refresh_answer_never_prints_a_token() {
        let tokens = RefreshedTokens {
            access_token: "at-supersecret".into(),
            refresh_token: Some("rt-supersecret".into()),
            expires_in_secs: Some(60),
        };
        let rendered = format!("{tokens:?}");
        assert!(!rendered.contains("supersecret"), "{rendered}");
        assert!(
            rendered.contains("rotated_refresh_token: true"),
            "{rendered}"
        );
    }

    #[tokio::test]
    async fn a_link_without_a_grant_never_reaches_the_network() {
        let refresher = HttpTokenRefresher::new(Duration::from_millis(1), EgressPolicy::default());
        assert_eq!(
            refresher
                .refresh("http://127.0.0.1:1/oauth/token", None, "   ")
                .await,
            Err(RefreshError::MissingGrant),
            "an empty grant is a config fact, not a request to make"
        );
    }
}
