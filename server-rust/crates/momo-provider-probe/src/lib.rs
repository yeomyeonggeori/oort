//! 「연결 확인」 — one bounded, read-only provider call per hop (#2960).
//!
//! `POST /v1/provider/link/test` used to stop short of the network and answer
//! `probe_not_run` for every configured hop, because `momo-server` links no HTTP
//! client (invariant #2). This crate is how it gets one without getting *any*
//! client: the only operation is [`ProviderProbe::probe`], and the only
//! requests it can issue are
//!
//! | credential | request | why this one |
//! |---|---|---|
//! | bearer (OpenAI, xAI, any OpenAI-compatible) | `GET {base}/models`, `Authorization: Bearer` | free, authenticated, lists what the key can use |
//! | bearer on `openrouter.ai` | `GET {base}/key`, `Authorization: Bearer` | OpenRouter's `/models` is **public** — it would call a wrong key a success. `/key` is authenticated and is the balance source AI 계정 Q5 names |
//! | Anthropic key (`anthropic-key` kind) | `GET {base}/models`, `x-api-key` + `anthropic-version` | Messages API's own model list; no Authorization header, as the wire requires |
//!
//! No completion is ever sent: a provider link carries no model id, so a
//! "1 token" call would have to invent one. A base URL without `/models` is
//! reported as the status it answered with.
//!
//! ## What comes back
//!
//! A [`ProbeReport`]: one of five outcomes, a machine reason from the vocabulary
//! the settings panel already renders, and **only numbers the provider itself
//! stated** — the model count from the list body (withheld when the list says it
//! is paginated), the rate-limit headers (`x-ratelimit-*`,
//! `anthropic-ratelimit-*`, `retry-after`), and OpenRouter's key `limit` /
//! `limit_remaining` / `usage`, expiry in milliseconds and a closed reset period.
//! No response body, no header value that is not a
//! parsed number, and no transport error text leaves this crate — so a provider
//! that echoes the key back in its error has nowhere to put it.
//!
//! **One kind of provider text does leave, on purpose (#3009): model ids.** A
//! `/models` 2xx body's `data[].id` strings are the only source of "which models
//! this key can call" the 「기본 AI」 picker may show (AI 계정 brief §4.2 — no
//! hard-coded ids). They cross this boundary only through [`model_ids`]:
//! string ids only, each through `momo_settings::sanitized_model_id` (charset
//! allow-list, 64-byte cap), deduplicated, at most `MAX_PROBE_MODEL_IDS`, and
//! any id that contains the presented key — or is an 8+ byte piece of it — is
//! dropped. That is a guard against an *accidental* echo, not a guarantee: the
//! endpoint already received the key in its request headers, and one that
//! wanted to could re-case it or slice it below the window. OpenRouter's `/key`
//! has no model list, so it reports none.
//!
//! ## What guards the socket
//!
//! [`momo_egress::EgressGuard`] — the #2852 egress policy on every resolved
//! address, no redirects, no proxy, and a deadline on every DNS lookup. It is
//! the same plumbing the agent-worker's provider client uses (#2976), so the
//! probe and a real turn cannot disagree about which hosts are reachable. A name that resolves (now, or on the connect-time lookup) to a
//! private, loopback, link-local or metadata address is refused before connect
//! and reported as `provider_egress_denied`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use momo_settings::{
    sanitized_model_id, EgressDenied, EgressPolicy, MAX_PROBE_MODEL_IDS, RATE_LIMITED_REASON,
    UNREACHABLE_REASON,
};
use sha2::{Digest, Sha256};

use momo_egress::EgressGuard;
pub use momo_egress::{HostLookup, SystemLookup};

/// 401/403 — the provider refused the stored key. Already in the panel's
/// vocabulary (`chainModel.ts:probeReasonCopy`).
pub const AUTH_FAILED_REASON: &str = "provider_auth_failed";
/// The egress guard refused the address; nothing was sent.
pub const EGRESS_DENIED_REASON: &str = "provider_egress_denied";
/// A 2xx that is not the shape the endpoint documents — typically a base URL
/// that points at a website rather than an API.
pub const INVALID_RESPONSE_REASON: &str = "provider_invalid_response";

/// `anthropic-version` sent with the Anthropic model list (ADR-0147 증보
/// 2026-09-27 D1 — the same value the Messages wire sends).
pub const ANTHROPIC_VERSION: &str = "2023-06-01";

/// 402, or a 400/403/429 whose body names a billing problem (#3886): the key is
/// real but the account behind it cannot pay. The body is only *classified*; no
/// text from it is kept.
pub const NO_CREDIT_REASON: &str = "provider_no_credit";

/// A models page is small; this bounds what a hostile endpoint can make the api
/// buffer.
const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;

/// The credential the hop would present, chosen by the sealed envelope's kind —
/// never by the host name.
#[derive(Clone)]
pub enum ProbeCredential {
    Bearer(String),
    AnthropicKey(String),
}

impl std::fmt::Debug for ProbeCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ProbeCredential::Bearer(_) => f.write_str("Bearer(<redacted>)"),
            ProbeCredential::AnthropicKey(_) => f.write_str("AnthropicKey(<redacted>)"),
        }
    }
}

impl ProbeCredential {
    fn kind(&self) -> &'static str {
        match self {
            ProbeCredential::Bearer(_) => "bearer",
            ProbeCredential::AnthropicKey(_) => "anthropic-key",
        }
    }

    fn secret(&self) -> &str {
        match self {
            ProbeCredential::Bearer(secret) | ProbeCredential::AnthropicKey(secret) => secret,
        }
    }
}

/// One hop to check.
#[derive(Debug, Clone)]
pub struct ProbeTarget {
    pub base_url: String,
    pub credential: ProbeCredential,
}

impl ProbeTarget {
    /// The per-link throttle key. A digest over (kind, base URL, secret), so a
    /// rotated key or an edited URL is a new link that may be probed at once,
    /// while the secret itself is never a map key or a log field.
    pub fn cache_key(&self, position: i32) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"momo.provider_probe.v1\0");
        hasher.update(self.credential.kind().as_bytes());
        hasher.update(b"\0");
        hasher.update(self.base_url.as_bytes());
        hasher.update(b"\0");
        hasher.update(self.credential.secret().as_bytes());
        let digest = hex::encode(hasher.finalize());
        format!("{position}:{}", &digest[..32])
    }
}

/// The five classes the settings panel distinguishes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeOutcome {
    /// Authenticated and answered in the documented shape.
    Ok,
    /// 401/403 — the key was refused.
    Rejected,
    /// No answer: DNS, connect, TLS, timeout — or the egress guard refused it.
    Unreachable,
    /// 429.
    RateLimited,
    /// 402, or a billing error body (#3886): the key is accepted but the
    /// account has no credit / a billing problem. Not a verdict on the key.
    NoCredit,
    /// Anything else: another status, or a 2xx we cannot read as the endpoint.
    Unknown,
}

impl ProbeOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            ProbeOutcome::Ok => "ok",
            ProbeOutcome::Rejected => "rejected",
            ProbeOutcome::Unreachable => "unreachable",
            ProbeOutcome::RateLimited => "rate_limited",
            ProbeOutcome::NoCredit => "no_credit",
            ProbeOutcome::Unknown => "unknown",
        }
    }
}

/// Which request ran.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeMethod {
    /// `GET {base}/models`
    Models,
    /// `GET {base}/key` (OpenRouter)
    Key,
}

impl ProbeMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            ProbeMethod::Models => "models",
            ProbeMethod::Key => "key",
        }
    }
}

/// Rate-limit numbers as the provider's headers stated them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RateLimitNumbers {
    /// `x-ratelimit` or `anthropic-ratelimit` — the header family they came from.
    pub source: &'static str,
    pub requests_limit: Option<u64>,
    pub requests_remaining: Option<u64>,
    pub tokens_limit: Option<u64>,
    pub tokens_remaining: Option<u64>,
}

/// OpenRouter `GET /key` → `data.limit` / `data.limit_remaining` / `data.usage`
/// (credits, USD). `limit: null` means the key has no cap.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct KeyCredit {
    pub limit_reset: Option<momo_settings::model_vault_probe::KeyLimitReset>,
    pub expires_at_ms: Option<i64>,
    pub limit: Option<f64>,
    pub limit_remaining: Option<f64>,
    pub usage: Option<f64>,
    /// `data.usage_monthly` — this key's spend in the current UTC month.
    pub usage_monthly: Option<f64>,
    /// `data.is_free_tier` — the account has never bought credits.
    pub is_free_tier: Option<bool>,
}

/// OpenRouter `GET /credits` → `data.total_credits` / `data.total_usage`
/// (USD). Account-wide, and readable only with a **management** key (#3886).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AccountCredit {
    pub total_credits: f64,
    pub total_usage: f64,
}

/// The whole result of one probe. Carries no text from the provider.
#[derive(Debug, Clone, PartialEq)]
pub struct ProbeReport {
    pub outcome: ProbeOutcome,
    /// `None` exactly when `outcome` is `Ok`.
    pub reason: Option<String>,
    pub method: ProbeMethod,
    /// `None` when no response arrived.
    pub http_status: Option<u16>,
    pub latency_ms: u64,
    pub model_count: Option<u64>,
    /// #3009 — sanitized `data[].id` values (see [`model_ids`]). `None` when the
    /// method has no model list or no documented body was read.
    pub model_ids: Option<Vec<String>>,
    /// The provider named more ids than `model_ids` holds (paginated list, or
    /// past the cap).
    pub model_ids_truncated: bool,
    pub rate_limit: Option<RateLimitNumbers>,
    pub retry_after_seconds: Option<u64>,
    pub credit: Option<KeyCredit>,
    /// OpenRouter `/credits` when the key may read it (management key).
    pub account_credit: Option<AccountCredit>,
    /// OpenRouter answered `/credits` with 401/403: an ordinary key. The panel
    /// says so instead of showing a balance it does not have.
    pub account_credit_needs_management_key: bool,
}

impl ProbeReport {
    fn failed(method: ProbeMethod, outcome: ProbeOutcome, reason: &str) -> ProbeReport {
        ProbeReport {
            outcome,
            reason: Some(reason.to_string()),
            method,
            http_status: None,
            latency_ms: 0,
            model_count: None,
            model_ids: None,
            model_ids_truncated: false,
            rate_limit: None,
            retry_after_seconds: None,
            credit: None,
            account_credit: None,
            account_credit_needs_management_key: false,
        }
    }
}

/// The sealed surface momo-server calls.
#[async_trait]
pub trait ProviderProbe: Send + Sync {
    async fn probe(&self, target: &ProbeTarget) -> ProbeReport;

    /// Is the key good, and which models does its company list for it — all of them, as far as it goes (#8099, ADR-0135
    /// 증보 2027-01-02 KR9). Free and read-only like [`ProviderProbe::probe`], which stays what the button asks.
    async fn list(&self, target: &ProbeTarget) -> ProbeReport {
        self.probe(target).await
    }
}

/// The sole destination for unattended installation key checks (ADR-0147).
pub const EXPIRY_BASE_URL: &str = "https://openrouter.ai/api/v1";

/// The production probe: the guarded client and nothing else.
pub struct GuardedProviderProbe {
    /// `None` when the guarded client could not be built. There is no
    /// unguarded fallback: a probe that cannot be guarded reports unreachable.
    client: Option<reqwest::Client>,
    guard: EgressGuard,
    /// The per-hop bound. It covers the pre-request DNS lookup as well as the
    /// request itself (review M1): `getaddrinfo` has no deadline of its own.
    /// The guard carries the same value as its lookup deadline; the wrap in
    /// `probe` is kept as the hop-level bound around the whole precheck.
    timeout: Duration,
}

impl GuardedProviderProbe {
    /// System DNS. `policy` is the api's egress policy — the same inputs the
    /// agent-worker reads (`AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK`,
    /// `AGENT_PROVIDER_LOCAL_HOSTS`, the operator's own `HERMES_BASE_URL` host).
    pub fn new(policy: EgressPolicy, timeout: Duration) -> GuardedProviderProbe {
        GuardedProviderProbe::with_lookup(policy, Arc::new(SystemLookup), timeout)
    }

    /// Tests inject a scripted resolver; production passes [`SystemLookup`].
    pub fn with_lookup(
        policy: EgressPolicy,
        lookup: Arc<dyn HostLookup>,
        timeout: Duration,
    ) -> GuardedProviderProbe {
        let guard = EgressGuard::new(policy, lookup, timeout);
        let client = guard
            .client(
                reqwest::Client::builder()
                    .timeout(timeout)
                    .connect_timeout(timeout.min(Duration::from_secs(5))),
            )
            .map_err(|_| {
                tracing::warn!(
                    "provider probe client build failed; probes will report unreachable"
                );
            })
            .ok();
        GuardedProviderProbe {
            client,
            guard,
            timeout,
        }
    }
}

/// `{base}/models`, or `{base}/key` on OpenRouter, plus the host to vet.
fn plan(base_url: &str) -> Option<(ProbeMethod, String, String)> {
    let parsed = reqwest::Url::parse(base_url.trim()).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    // A trailing dot is the same host (review nit 1): `openrouter.ai.` must not
    // fall back to the public `/models`.
    let method = if host.trim_end_matches('.') == "openrouter.ai" {
        ProbeMethod::Key
    } else {
        ProbeMethod::Models
    };
    let base = base_url.trim().trim_end_matches('/');
    let url = match method {
        ProbeMethod::Models => format!("{base}/models"),
        ProbeMethod::Key => format!("{base}/key"),
    };
    Some((method, url, host))
}

#[async_trait]
impl ProviderProbe for GuardedProviderProbe {
    async fn probe(&self, target: &ProbeTarget) -> ProbeReport {
        self.read(target, Ask::Check { account: true }).await
    }

    async fn list(&self, target: &ProbeTarget) -> ProbeReport {
        let mut report = self.read(target, Ask::List).await;
        if report.method == ProbeMethod::Key && report.outcome == ProbeOutcome::Ok {
            // The key is good. OpenRouter keeps its list of one key at an address of its own, and may refuse that to a
            // good key: then there is no list, and nothing is said of the key.
            let listed = self.read(target, Ask::ListOfOpenRouter).await;
            if listed.outcome == ProbeOutcome::Ok {
                report.model_count = listed.model_count;
                report.model_ids = listed.model_ids;
                report.model_ids_truncated = listed.model_ids_truncated;
            }
        }
        report
    }
}

/// What a request is for. The address and the credential are the target's either way.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Ask {
    Check {
        account: bool,
    },
    /// Every model in one page: Anthropic gives 20 unless asked for more (1,000 at most,
    /// <https://platform.claude.com/docs/en/api/models/list>, read 2027-01-02).
    List,
    /// <https://openrouter.ai/docs/api/api-reference/models/list-models-filtered-by-user-provider-preferences-privacy-settings-and-guardrails>
    ListOfOpenRouter,
}

impl GuardedProviderProbe {
    /// No caller-supplied URL, account lookup or model discovery on this path.
    pub async fn probe_key_expiry(&self, bearer: String) -> ProbeReport {
        self.expiry_at(EXPIRY_BASE_URL, bearer).await
    }

    async fn expiry_at(&self, base: &str, bearer: String) -> ProbeReport {
        self.read(
            &ProbeTarget {
                base_url: base.to_owned(),
                credential: ProbeCredential::Bearer(bearer),
            },
            Ask::Check { account: false },
        )
        .await
    }

    async fn read(&self, target: &ProbeTarget, ask: Ask) -> ProbeReport {
        let include_account = ask == Ask::Check { account: true };
        let Some((mut method, mut url, host)) = plan(&target.base_url) else {
            return ProbeReport::failed(
                ProbeMethod::Models,
                ProbeOutcome::Unreachable,
                UNREACHABLE_REASON,
            );
        };
        match (ask, &target.credential) {
            (Ask::List, ProbeCredential::AnthropicKey(_)) => url.push_str("?limit=1000"),
            (Ask::ListOfOpenRouter, _) => {
                method = ProbeMethod::Models;
                url = format!(
                    "{}/models/user",
                    target.base_url.trim().trim_end_matches('/')
                );
            }
            _ => {}
        }
        let most_ids = match ask {
            Ask::Check { .. } => MAX_PROBE_MODEL_IDS,
            Ask::List | Ask::ListOfOpenRouter => momo_settings::key_relay::MAX_LISTED_MODELS,
        };
        match tokio::time::timeout(self.timeout, self.guard.precheck_host(&host)).await {
            Ok(Ok(())) => {}
            Ok(Err(denied)) => return denied_report(method, denied),
            // A lookup that outlives the hop's budget is an unanswered hop.
            Err(_) => {
                return ProbeReport::failed(method, ProbeOutcome::Unreachable, UNREACHABLE_REASON)
            }
        }
        let Some(client) = self.client.as_ref() else {
            return ProbeReport::failed(method, ProbeOutcome::Unreachable, UNREACHABLE_REASON);
        };

        let request = client.get(&url).header("accept", "application/json");
        let request = match &target.credential {
            ProbeCredential::Bearer(secret) => request.bearer_auth(secret),
            ProbeCredential::AnthropicKey(secret) => request
                .header("x-api-key", secret)
                .header("anthropic-version", ANTHROPIC_VERSION),
        };

        let started = Instant::now();
        let mut response = match request.send().await {
            Ok(response) => response,
            Err(error) => {
                // The error's Display is never used: it would carry the URL, and
                // a probe result carries only labels.
                return match momo_egress::denied_in_chain(&error) {
                    Some(denied) => denied_report(method, denied),
                    None => {
                        ProbeReport::failed(method, ProbeOutcome::Unreachable, UNREACHABLE_REASON)
                    }
                };
            }
        };
        let latency_ms = started.elapsed().as_millis() as u64;
        let status = response.status().as_u16();
        let rate_limit = rate_limit_numbers(response.headers());
        let retry_after_seconds = header_number(response.headers(), "retry-after").or_else(|| {
            let value = response.headers().get("retry-after")?.to_str().ok()?;
            let when = chrono::DateTime::parse_from_rfc2822(value).ok()?;
            u64::try_from(when.timestamp() - chrono::Utc::now().timestamp()).ok()
        });

        let mut report = ProbeReport {
            outcome: ProbeOutcome::Unknown,
            reason: None,
            method,
            http_status: Some(status),
            latency_ms,
            model_count: None,
            model_ids: None,
            model_ids_truncated: false,
            rate_limit,
            retry_after_seconds,
            credit: None,
            account_credit: None,
            account_credit_needs_management_key: false,
        };

        match status {
            200..=299 => {
                let body = match read_capped(&mut response).await {
                    BodyRead::Complete(bytes) => Some(bytes),
                    BodyRead::TooLarge => None,
                    // Timeout or reset mid-body (review nit 3): the provider
                    // stopped answering, which is availability, not shape.
                    BodyRead::Failed => {
                        report.outcome = ProbeOutcome::Unreachable;
                        report.reason = Some(UNREACHABLE_REASON.to_string());
                        return report;
                    }
                };
                let parsed = body
                    .as_deref()
                    .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(bytes).ok());
                match parsed.as_ref().and_then(|value| read_body(method, value)) {
                    Some((model_count, credit)) => {
                        report.outcome = ProbeOutcome::Ok;
                        report.model_count = model_count;
                        report.credit = credit;
                        if include_account && method == ProbeMethod::Key {
                            // One bounded extra hop: the whole probe may not run past
                            // twice the single-request budget (security review M2).
                            let extra = self.timeout.min(Duration::from_secs(5));
                            let read = tokio::time::timeout(
                                extra,
                                fetch_account_credit(client, &target.base_url, &target.credential),
                            )
                            .await
                            .unwrap_or(AccountCreditRead::Unavailable);
                            match read {
                                AccountCreditRead::Read(account) => {
                                    report.account_credit = Some(account)
                                }
                                AccountCreditRead::NeedsManagementKey => {
                                    report.account_credit_needs_management_key = true
                                }
                                AccountCreditRead::Unavailable => {}
                            }
                        }
                        if method == ProbeMethod::Models {
                            if let Some(value) = parsed.as_ref() {
                                let (ids, truncated) =
                                    model_ids_up_to(value, target.credential.secret(), most_ids);
                                report.model_ids = Some(ids);
                                report.model_ids_truncated = truncated;
                            }
                        }
                    }
                    None => {
                        report.outcome = ProbeOutcome::Unknown;
                        report.reason = Some(INVALID_RESPONSE_REASON.to_string());
                    }
                }
            }
            402 => {
                report.outcome = ProbeOutcome::NoCredit;
                report.reason = Some(NO_CREDIT_REASON.to_string());
            }
            400 | 401 | 403 | 429 => {
                // A billing problem can arrive under any of these (Anthropic 400
                // `credit balance is too low`, OpenAI 429 `insufficient_quota`,
                // OpenRouter org budgets 403). The body is read only to pick the
                // class; nothing from it is kept (#3886).
                let billing = match read_capped(&mut response).await {
                    BodyRead::Complete(bytes) => is_billing_body(&bytes, status),
                    BodyRead::TooLarge | BodyRead::Failed => false,
                };
                if billing {
                    report.outcome = ProbeOutcome::NoCredit;
                    report.reason = Some(NO_CREDIT_REASON.to_string());
                } else if status == 401 || status == 403 {
                    report.outcome = ProbeOutcome::Rejected;
                    report.reason = Some(AUTH_FAILED_REASON.to_string());
                } else if status == 429 {
                    report.outcome = ProbeOutcome::RateLimited;
                    report.reason = Some(RATE_LIMITED_REASON.to_string());
                } else {
                    report.outcome = ProbeOutcome::Unknown;
                    report.reason = Some(format!("provider_status_{status}"));
                }
            }
            other => {
                report.outcome = ProbeOutcome::Unknown;
                report.reason = Some(format!("provider_status_{other}"));
            }
        }
        report
    }
}

pub(crate) fn denied_report(method: ProbeMethod, denied: EgressDenied) -> ProbeReport {
    match denied {
        // An unresolvable name is availability, not policy.
        EgressDenied::NoAddress => {
            ProbeReport::failed(method, ProbeOutcome::Unreachable, UNREACHABLE_REASON)
        }
        EgressDenied::NonPublicAddress => {
            ProbeReport::failed(method, ProbeOutcome::Unreachable, EGRESS_DENIED_REASON)
        }
    }
}

/// Does a 4xx body name a billing problem? Closed-set classification only:
/// `error.type` / `error.code` from the providers' documented vocabularies, or
/// Anthropic's documented sentence. Nothing here is returned or logged.
fn is_billing_body(bytes: &[u8], status: u16) -> bool {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return false;
    };
    let error = value.get("error").unwrap_or(&value);
    let text = |key: &str| {
        error
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::to_ascii_lowercase)
            .unwrap_or_default()
    };
    let (kind, code, message) = (text("type"), text("code"), text("message"));
    matches!(kind.as_str(), "billing_error" | "insufficient_quota")
        || matches!(
            code.as_str(),
            "credit_balance_exhausted" | "insufficient_quota" | "billing_hard_limit_reached"
        )
        // Anthropic's documented sentence, accepted only where it is documented
        // (400/429): a 401/403 must match a structured field, so a proxy echoing
        // the sentence cannot hide an invalid key (security review L3).
        || (matches!(status, 400 | 429) && message.contains("credit balance is too low"))
}

enum AccountCreditRead {
    Read(AccountCredit),
    NeedsManagementKey,
    Unavailable,
}

/// OpenRouter `GET {base}/credits`. Same guarded client, same credential, same
/// host the `/key` call just reached. Any failure other than a 401/403 simply
/// leaves the balance unknown — it never changes the key's verdict.
async fn fetch_account_credit(
    client: &reqwest::Client,
    base_url: &str,
    credential: &ProbeCredential,
) -> AccountCreditRead {
    let url = format!("{}/credits", base_url.trim().trim_end_matches('/'));
    let request = client.get(&url).header("accept", "application/json");
    let request = match credential {
        ProbeCredential::Bearer(secret) => request.bearer_auth(secret),
        ProbeCredential::AnthropicKey(secret) => request.header("x-api-key", secret),
    };
    let Ok(mut response) = request.send().await else {
        return AccountCreditRead::Unavailable;
    };
    match response.status().as_u16() {
        401 | 403 => AccountCreditRead::NeedsManagementKey,
        200..=299 => {
            let BodyRead::Complete(bytes) = read_capped(&mut response).await else {
                return AccountCreditRead::Unavailable;
            };
            let parsed = serde_json::from_slice::<serde_json::Value>(&bytes).ok();
            let data = parsed.as_ref().and_then(|value| value.get("data"));
            let number = |key: &str| {
                data.and_then(|data| data.get(key))
                    .and_then(serde_json::Value::as_f64)
                    .filter(|value| value.is_finite())
            };
            match (number("total_credits"), number("total_usage")) {
                (Some(total_credits), Some(total_usage)) => {
                    AccountCreditRead::Read(AccountCredit {
                        total_credits,
                        total_usage,
                    })
                }
                _ => AccountCreditRead::Unavailable,
            }
        }
        _ => AccountCreditRead::Unavailable,
    }
}

pub(crate) enum BodyRead {
    Complete(Vec<u8>),
    TooLarge,
    Failed,
}

pub(crate) async fn read_capped(response: &mut reqwest::Response) -> BodyRead {
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if body.len() + chunk.len() > MAX_BODY_BYTES {
                    return BodyRead::TooLarge;
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => return BodyRead::Complete(body),
            Err(_) => return BodyRead::Failed,
        }
    }
}

/// `Some((model_count, credit))` when the body is the documented shape.
#[allow(clippy::type_complexity)]
fn read_body(
    method: ProbeMethod,
    value: &serde_json::Value,
) -> Option<(Option<u64>, Option<KeyCredit>)> {
    let data = value.get("data")?;
    match method {
        ProbeMethod::Models => {
            let models = data.as_array()?;
            // Anthropic paginates (`has_more`); a first-page length is not the
            // number of models, so it is not reported as one.
            let paginated = value
                .get("has_more")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);
            Some(((!paginated).then_some(models.len() as u64), None))
        }
        ProbeMethod::Key => {
            let data = data.as_object()?;
            let number = |key: &str| data.get(key).and_then(serde_json::Value::as_f64);
            Some((
                None,
                Some(KeyCredit {
                    limit_reset: data
                        .get("limit_reset")
                        .filter(|value| value.is_string())
                        .and_then(|value| serde::Deserialize::deserialize(value).ok()),
                    expires_at_ms: data
                        .get("expires_at")
                        .and_then(serde_json::Value::as_str)
                        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
                        .map(|time| time.timestamp_millis()),
                    limit: number("limit"),
                    limit_remaining: number("limit_remaining"),
                    usage: number("usage"),
                    usage_monthly: number("usage_monthly"),
                    is_free_tier: data
                        .get("is_free_tier")
                        .and_then(serde_json::Value::as_bool),
                }),
            ))
        }
    }
}

/// The model ids a `/models` body names, as this server will repeat them:
/// `(ids, truncated)`.
///
/// * only `data[].id` values that are JSON strings;
/// * each through [`sanitized_model_id`] — anything else is dropped silently
///   (a dropped id is not "truncation": the provider did not name a usable id);
/// * any id containing an 8-byte piece of `secret` is dropped — the key is never
///   repeated, whole or sliced across several ids (slices shorter than 8 bytes
///   are not treated as the key: every model id shares short runs with some key);
/// * duplicates collapse to the first;
/// * at most [`MAX_PROBE_MODEL_IDS`]; `truncated` is true past the cap, or when
///   the list says it is paginated (`has_more: true`, Anthropic).
const SECRET_WINDOW: usize = 8;

/// Whether `id` repeats `secret` whole or any 8-byte piece of it (see [`model_ids`]).
pub(crate) fn id_repeats_secret(id: &str, secret: &str) -> bool {
    let secret = secret.trim().as_bytes();
    let windows: Vec<&[u8]> = if secret.is_empty() {
        Vec::new()
    } else if secret.len() < SECRET_WINDOW {
        vec![secret]
    } else {
        secret.windows(SECRET_WINDOW).collect()
    };
    let id = id.as_bytes();
    windows
        .iter()
        .any(|window| id.windows(window.len()).any(|piece| piece == *window))
}

pub fn model_ids(value: &serde_json::Value, secret: &str) -> (Vec<String>, bool) {
    model_ids_up_to(value, secret, MAX_PROBE_MODEL_IDS)
}

fn model_ids_up_to(value: &serde_json::Value, secret: &str, most: usize) -> (Vec<String>, bool) {
    let paginated = value
        .get("has_more")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
        || value
            .pointer("/links/next")
            .is_some_and(serde_json::Value::is_string);
    let Some(items) = value.get("data").and_then(serde_json::Value::as_array) else {
        return (Vec::new(), paginated);
    };
    // Every 8-byte window of the key: an id holding any of them repeats part of
    // the key, whether it holds the whole key, a slice of it, or a slice padded
    // with other text. A key shorter than a window is matched whole.
    let leaks = |id: &str| id_repeats_secret(id, secret);
    let mut ids: Vec<String> = Vec::new();
    let mut truncated = paginated;
    for item in items {
        let Some(id) = item
            .get("id")
            .and_then(serde_json::Value::as_str)
            .and_then(sanitized_model_id)
        else {
            continue;
        };
        if leaks(&id) || ids.contains(&id) {
            continue;
        }
        if ids.len() == most {
            truncated = true;
            break;
        }
        ids.push(id);
    }
    (ids, truncated)
}

fn header_number(headers: &reqwest::header::HeaderMap, name: &str) -> Option<u64> {
    headers.get(name)?.to_str().ok()?.trim().parse::<u64>().ok()
}

fn rate_limit_numbers(headers: &reqwest::header::HeaderMap) -> Option<RateLimitNumbers> {
    let families: [(&'static str, [&str; 4]); 2] = [
        (
            "anthropic-ratelimit",
            [
                "anthropic-ratelimit-requests-limit",
                "anthropic-ratelimit-requests-remaining",
                "anthropic-ratelimit-tokens-limit",
                "anthropic-ratelimit-tokens-remaining",
            ],
        ),
        (
            "x-ratelimit",
            [
                "x-ratelimit-limit-requests",
                "x-ratelimit-remaining-requests",
                "x-ratelimit-limit-tokens",
                "x-ratelimit-remaining-tokens",
            ],
        ),
    ];
    families.into_iter().find_map(|(source, [rl, rr, tl, tr])| {
        let numbers = RateLimitNumbers {
            source,
            requests_limit: header_number(headers, rl),
            requests_remaining: header_number(headers, rr),
            tokens_limit: header_number(headers, tl),
            tokens_remaining: header_number(headers, tr),
        };
        (numbers.requests_limit.is_some()
            || numbers.requests_remaining.is_some()
            || numbers.tokens_limit.is_some()
            || numbers.tokens_remaining.is_some())
        .then_some(numbers)
    })
}

// ---------------------------------------------------------------------------
// per-link throttle
// ---------------------------------------------------------------------------

/// The last report per link, reused inside `ttl` instead of dialling again.
///
/// In-process, like the api's other limiters: N replicas mean N calls per
/// window at most, which is still bounded.
pub struct ProbeCache {
    ttl: Duration,
    entries: Mutex<HashMap<String, (Instant, i64, ProbeReport)>>,
}

impl ProbeCache {
    pub fn new(ttl: Duration) -> ProbeCache {
        ProbeCache {
            ttl,
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// The cached `(probed_at_ms, report)` for `key`, if still fresh.
    pub fn get(&self, key: &str) -> Option<(i64, ProbeReport)> {
        let entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        entries
            .get(key)
            .filter(|(stored, _, _)| stored.elapsed() < self.ttl)
            .map(|(_, probed_at_ms, report)| (*probed_at_ms, report.clone()))
    }

    pub fn put(&self, key: String, probed_at_ms: i64, report: ProbeReport) {
        let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let ttl = self.ttl;
        entries.retain(|_, (stored, _, _)| stored.elapsed() < ttl);
        entries.insert(key, (Instant::now(), probed_at_ms, report));
    }
}

mod login_relay;
pub use login_relay::{
    is_login_id, is_target_name, parse_estimate, EstimateBasis, GuardedLoginRelay, LoginEstimate,
    LoginRelayClient, Pasted, RelayFailure, RelayKind, RelayMode, RelayTarget, StartReply,
    StatusReply, TargetStatus, RELAY_TIMEOUT,
};

mod cohosted;
pub use cohosted::{
    parse_model_options, provider_slug, CohostedAgentProbe, CohostedReport, CohostedTarget,
    ModelChoice, ModelOptionsReport, ProviderModels, ToolsetsSignal,
    COHOSTED_BASE_PATH_UNSUPPORTED,
};

mod vault_seal;
pub use vault_seal::{
    HttpModelVaultSealClient, ModelVaultSealClient, SealClientError, DEFAULT_VAULT_PHOTO_TIMEOUT,
    DEFAULT_VAULT_PROBE_TIMEOUT, DEFAULT_VAULT_SEAL_TIMEOUT,
};

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_cohosted;
#[cfg(test)]
mod tests_login_relay;
