//! The LLM provider call — the one outbound HTTP this binary makes.
//!
//! ## What contract this implements, and how it was measured
//!
//! Swift `AgentWorker/HermesTransport.swift` is the ground truth, and its
//! contract is the **OpenAI-compatible `POST {base_url}/chat/completions`** with
//! `Authorization: Bearer <token>` (:123-128, :244-248). That is the shape momo
//! speaks to *every* model: an Anthropic model is reached by pointing
//! `HERMES_BASE_URL` (or the operator's `provider_link.base_url`) at the hermes
//! gateway and naming a `claude-*` model — the payload's `model` field is the
//! only thing that changes (`MessageRoutes.swift:2312`, "the RESOLVED model is
//! always on the payload"). So one adapter *is* the provider set; there is no
//! second wire format to implement, and inventing a native Anthropic client here
//! would be a second contract nobody else in the repo speaks.
//!
//! Two Swift behaviours are ported verbatim because dropping either changes what
//! a user sees:
//!
//! * **The 200-with-error-envelope check** (:174-178, :257-261). Gateways
//!   occasionally answer 200 with `{"error": {"message": …}}`. That is a
//!   response, not an outage, so it must propagate as a failure rather than
//!   fall over to a retry — and it must not be decoded as an empty successful
//!   turn, which would silently swallow the user's request.
//! * **The availability/propagate split** (`ProviderCascade.decide(status:)`,
//!   :54-61). No response and 5xx/429 are availability failures; every other
//!   4xx is a caller/config error that retrying only spends budget on. The rule
//!   already exists in Rust as [`momo_settings::chain::classify_status`], so
//!   this module reuses it rather than writing a third copy.
//!
//! ## B5.4 / ADR-0147: what a subscription OAuth token changes here — and what
//! it does not
//!
//! ADR-0147 lets the vault hold a ChatGPT subscription OAuth grant instead of a
//! gateway API key. That changes **which credential** this module presents and
//! **who refreshes it** ([`crate::oauth`]), plus one measured header:
//! `chatgpt-account-id`, which is how the ChatGPT backend picks the paying
//! account when a token is entitled to several.
//!
//! B5.4 also measured the caveat that made a second wire unavoidable: the shipped
//! Codex CLI (`@openai/codex` 0.144.1) does not send a ChatGPT OAuth token to
//! `/chat/completions` at all. Its strings show the pair
//! `https://chatgpt.com/backend-api/codex` + `/responses` — the **Responses
//! API** — and `https://api.openai.com/v1/responses` for the API-key path.
//!
//! ## B5.4b: two wires, and the one thing that chooses between them
//!
//! ADR-0147's 이행 note resolves the "no second contract without a decision" rule
//! above explicitly: the Responses adapter is "결정 2의 필수 수단, 별도 방향 변경
//! 아님". So this crate now speaks two wires, and exactly one fact selects
//! between them — the **sealed envelope kind** ([`ProviderWire::for_credential`]):
//!
//! | vault contents | wire | path |
//! |---|---|---|
//! | [`LinkCredential::Bearer`] (every row that exists today, and the env fallback) | chat/completions | `POST {base_url}/chat/completions` |
//! | [`LinkCredential::OpenAiOAuth`] (ADR-0147) | Responses | `POST {base_url}/responses` |
//! | [`LinkCredential::AnthropicKey`] (#2872) | Anthropic Messages ([`crate::anthropic`]) | `POST {base_url}/messages`, `x-api-key` |
//!
//! The mapping is on the credential rather than on the base URL because the base
//! URL is free text an operator types, and guessing a protocol from a hostname is
//! how a working link silently starts speaking the wrong one. The kind is the
//! thing momo actually knows.
//!
//! Routing lives in [`WireRoutedProvider`], not inside either adapter, so each
//! adapter stays one wire a reviewer can read end to end and a test can point a
//! mock at either arm.
//!
//! **The chat wire stays non-streamed (B5.1, still true after B5.4c).** This
//! adapter issues the `stream=false` request directly — which is exactly Swift's
//! `nonStreamCompletion` (:232-284), the path that already exists for gateways
//! that mangle streamed tool calls. B5.4c makes the *Responses* wire streamed,
//! because the ChatGPT backend refuses anything else ([`crate::responses`]); a
//! legacy bearer link is untouched by that and keeps sending `stream=false`.
//! **goal SRV-T1 adds the tool channel.** [`ChatRequest::tools`] carries the
//! agent's declared functions (`agent.tool_schema`, which B5.2 already shipped
//! on the job payload and this worker discarded), and [`ChatCompletion`] grew
//! `tool_calls`. Until this batch a turn that returned only tool calls produced
//! no text and was reported as a *failed* turn — the model asked to do something
//! and the server called that an outage.
//!
//! The parse is deliberately tolerant in one direction only: a tool call whose
//! `arguments` string is not valid JSON is still returned as a tool call, with
//! its raw text preserved, because the honest answer to a malformed argument is
//! a `tool_result` telling the model so — not a dropped call that leaves the run
//! looking like it produced nothing.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use momo_settings::chain::classify_status;
use momo_settings::{
    classify_live_call_failure, CascadeDecision, LinkCredential, LiveCallFailure,
    ModelKeyStopReason,
};
use momo_workspace_actions::model_name::is_unknown_there;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::anthropic::AnthropicMessagesProvider;
use crate::egress::EgressGuard;
use crate::responses::OpenAiResponsesProvider;
use crate::thinking::openai_room;
use momo_settings::EgressPolicy;

/// One OpenAI-compatible chat message.
#[derive(Clone, PartialEq, Eq)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// `Debug` by hand so a self-media address inside `content` loses its token (#4820 C2a, ADR-0218
/// G4): a hosted turn carries the requester's one-time photo address as one `system` line, and a
/// `{:?}` of a message, a window (`AssembledContext`) or a request (`ChatRequest`) is the likeliest
/// place for it to reach a log. The scrub is `momo_messaging::redact_self_media_urls`, the same one
/// every stored error string passes; text that holds no such address prints as the derive did.
impl std::fmt::Debug for ChatMessage {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ChatMessage")
            .field("role", &self.role)
            .field(
                "content",
                &momo_messaging::redact_self_media_urls(&self.content),
            )
            .finish()
    }
}

impl ChatMessage {
    pub fn system(content: impl Into<String>) -> ChatMessage {
        ChatMessage {
            role: "system".to_string(),
            content: content.into(),
        }
    }

    pub fn user(content: impl Into<String>) -> ChatMessage {
        ChatMessage {
            role: "user".to_string(),
            content: content.into(),
        }
    }
}

/// One picture that rides a model call **as a structural part** (ADR-0201 증보 v3 B6-1, #4970): not text
/// in a message, so no sentence a person wrote can forge one. The bytes are what
/// [`crate::attachment_image::prepare_model_image`] made — re-encoded, bounded, metadata gone — and
/// the wire that carries them base64-encodes them itself.
///
/// `Debug` is written by hand: a picture is somebody's content, and a `{:?}` of a request must not
/// print a byte of it. It prints the type and the length.
#[derive(Clone, PartialEq, Eq)]
pub struct ModelImage {
    pub media_type: &'static str,
    pub data: Vec<u8>,
}

impl std::fmt::Debug for ModelImage {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "ModelImage {{ media_type: {:?}, bytes: {} }}",
            self.media_type,
            self.data.len()
        )
    }
}

impl ModelImage {
    /// The picture as standard base64 (what Anthropic's `source.data` and a data URL carry).
    pub fn base64(&self) -> String {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.encode(&self.data)
    }

    /// `data:<type>;base64,<data>` — the OpenAI-family spelling of an inline picture.
    pub fn data_url(&self) -> String {
        format!("data:{};base64,{}", self.media_type, self.base64())
    }
}

/// Can a call on this wire carry a picture as input? Decided by the wire, never by a provider's name
/// (the way [`crate::team_ai`]'s `wire_searches` decides web search): Anthropic Messages takes an `image`
/// block and OpenAI Responses an `input_image` part. `ChatCompletions` stays **no** — the same wire speaks
/// to every OpenAI-compatible gateway and a text-only model there answers an `image_url` with an error,
/// which would end the person's whole request instead of telling them honestly. Opening it needs a
/// per-model capability, which is a follow-up (`runtime-unverified` for the two wires that are open).
pub fn wire_sees_images(wire: ProviderWire) -> bool {
    matches!(
        wire,
        ProviderWire::AnthropicMessages | ProviderWire::Responses
    )
}

/// One turn's request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatRequest {
    /// The Hermes provider slug the co-hosted pin chose (#4143, ADR-0203 증보
    /// 2026-10-20). Hermes ignores a bare `model` on `/v1/chat/completions` and
    /// answers on its default, so a chosen model travels **with** its provider.
    /// Only the chat/completions wire writes it (the Responses and Anthropic
    /// wires have no such field); `None` is the request that shipped before.
    pub provider: Option<String>,
    pub model: String,
    pub messages: Vec<ChatMessage>,
    /// The words asked for. A model that thinks first is given room for it on top ([`crate::thinking`]).
    pub max_tokens: Option<i32>,
    /// That room, from a caller who has less of it to give: one that waits only so long for the whole answer
    /// (`team_ai::THOUGHT_TOKENS`). `None` is what [`crate::thinking`] gives, and a model that does not think first is
    /// given none either way.
    pub room: Option<i32>,
    /// Work nobody waits for (a summary, a topic, a night's verdict): a model that can be told so is told that
    /// little thought will do ([`crate::thinking`]).
    pub background: bool,
    /// The agent's declared functions, verbatim from `agent.tool_schema`
    /// (`001_init.sql:80`, "OpenAI function defs").
    ///
    /// Passed through rather than re-shaped: the column already holds the
    /// provider's own format, and a translation layer here would be a second
    /// schema to keep in sync with a vendor's. Empty means the `tools` key is
    /// omitted entirely — sending `"tools": []` makes some gateways reject the
    /// request outright.
    pub tools: Vec<Value>,
    /// Tools **momo itself** implements, offered because this agent's profile
    /// turned them on (goal SRV-B3f).
    ///
    /// Kept apart from [`tools`](Self::tools) rather than merged into it,
    /// because the two have opposite provenance and opposite handling.
    /// `tools` is operator-authored JSON in the provider's own format and is
    /// passed through untouched; these are momo's, and each wire renders them
    /// in ITS shape — `/chat/completions` nests the fields under a `function`
    /// object, the Responses API flattens them onto the tool. Pre-rendering
    /// them into `tools` would be correct on one wire and silently wrong on the
    /// other.
    pub momo_tools: Vec<momo_agent::tools::ToolDefinition>,
}

/// Render momo's own tool definitions in the `/chat/completions` shape.
fn chat_tool_json(definitions: &[momo_agent::tools::ToolDefinition]) -> Vec<Value> {
    definitions
        .iter()
        .map(|definition| {
            serde_json::json!({
                "type": "function",
                "function": {
                    // goal SRV-HOT1: the wire-safe name. momo's own dots stay in
                    // momo; the backend refuses them with `400 Invalid
                    // 'tools[0].name'` and kills the whole request.
                    "name": momo_agent::tools::wire_tool_name(definition.name),
                    "description": definition.description,
                    "parameters": definition.parameters,
                }
            })
        })
        .collect()
}

/// One tool call the model asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderToolCall {
    /// The provider's own id for this call. The whole protocol hangs off it:
    /// it is what a `tool_result` references and what makes the pairing
    /// idempotent.
    pub id: String,
    pub name: String,
    /// The raw `arguments` string exactly as the provider sent it.
    ///
    /// Kept as text, not as a parsed object, because it is what must be shown
    /// to the model again on resume — re-serialising would reorder keys, and to
    /// a model a different string is a different input.
    pub arguments: String,
}

impl ProviderToolCall {
    /// The arguments as JSON, or `Null` when the provider sent something that is
    /// not JSON.
    ///
    /// `Null` rather than an error: a malformed argument is a conversation to
    /// have with the model through a `tool_result`, not a transport failure.
    pub fn arguments_json(&self) -> Value {
        serde_json::from_str(&self.arguments).unwrap_or(Value::Null)
    }
}

/// The token counts a completion reports, as `usage_ledger` records them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ChatUsage {
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
    pub cached_tokens: i32,
    pub reasoning_tokens: i32,
}

/// One turn's answer. `usage == None` is what makes the ledger row
/// `was_estimated` (Swift `wasEstimated = usage == nil`, WorkerService :523).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ChatCompletion {
    pub text: String,
    pub usage: Option<ChatUsage>,
    /// The tool calls this turn asked for, in the order the provider listed
    /// them (goal SRV-T1).
    ///
    /// A completion may carry text, tool calls, or both. `text.is_empty() &&
    /// tool_calls.is_empty()` is the only shape the worker still treats as a
    /// failed turn.
    pub tool_calls: Vec<ProviderToolCall>,
    /// Provider-side web searches this call made (ADR-0201 증보 v2 H5) — Anthropic
    /// reports `usage.server_tool_use.web_search_requests`, and the response's own
    /// content blocks show them too; the larger of the two is kept (a request that
    /// searched is a request that read the web, whatever the billing figure says).
    /// `0` on every wire that has no server-side search, and when neither shows one.
    pub web_search_requests: i32,
}

/// Which request/response format an endpoint speaks (B5.4b).
///
/// This is deliberately a two-valued enum rather than a free string: the only
/// two wires momo implements are the two below, and an unknown third value would
/// have to be handled at every call site with a guess.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ProviderWire {
    /// `POST {base_url}/chat/completions` — the contract every existing
    /// `provider_link` row and the env fallback speak (Swift `HermesTransport`).
    #[default]
    ChatCompletions,
    /// `POST {base_url}/responses` — the OpenAI Responses API, which is what a
    /// ChatGPT subscription OAuth token is entitled to call (ADR-0147 이행).
    Responses,
    /// `POST {base_url}/messages` — Anthropic Messages, `x-api-key` auth
    /// (#2872). Selected by the `anthropic-key` envelope kind.
    AnthropicMessages,
}

impl ProviderWire {
    /// The **only** thing that decides the wire: what the vault holds.
    ///
    /// A legacy bearer keeps chat/completions byte for byte — including the
    /// env-resolved transport, which has no envelope at all — so B5.4b cannot
    /// change what a deployment that never registered an OAuth link sends.
    pub fn for_credential(credential: &LinkCredential) -> ProviderWire {
        match credential {
            LinkCredential::Bearer(_) => ProviderWire::ChatCompletions,
            LinkCredential::OpenAiOAuth(_) => ProviderWire::Responses,
            LinkCredential::AnthropicKey(_) => ProviderWire::AnthropicMessages,
        }
    }

    /// The path appended to `base_url`.
    pub fn path(self) -> &'static str {
        match self {
            ProviderWire::ChatCompletions => "/chat/completions",
            ProviderWire::Responses => "/responses",
            ProviderWire::AnthropicMessages => "/messages",
        }
    }

    /// A non-secret label for logs and `Debug`.
    pub fn as_str(self) -> &'static str {
        match self {
            ProviderWire::ChatCompletions => "chat_completions",
            ProviderWire::Responses => "responses",
            ProviderWire::AnthropicMessages => "anthropic_messages",
        }
    }
}

/// Where this turn's request goes and what it presents.
///
/// `Debug` is implemented by hand: the bearer is a live provider credential, and
/// a `#[derive(Debug)]` on this struct would put it in the first
/// `tracing::error!(?endpoint, …)` anyone adds (ADR-0004 Rules #2/#5).
#[derive(Clone, PartialEq, Eq, Default)]
pub struct ProviderEndpoint {
    pub base_url: String,
    pub bearer: String,
    /// `"database"` when the operator's `provider_link` supplied it, else
    /// `"environment"` — the only provenance fact that may be logged.
    pub source: &'static str,
    /// Which wire this endpoint speaks (B5.4b). Defaults to the legacy
    /// chat/completions contract, so anything that builds an endpoint without
    /// thinking about wires keeps the behaviour that shipped before B5.4b.
    pub wire: ProviderWire,
    /// `chatgpt-account-id` for an ADR-0147 subscription OAuth link.
    ///
    /// A ChatGPT OAuth token can be entitled to more than one account, and the
    /// backend picks which one pays from this header — the Codex CLI carries
    /// `tokens.account_id` from its `auth.json` for exactly that reason. It is an
    /// account *identifier*, not a credential, but it is still only sent, never
    /// logged: pairing it with a redacted endpoint label in a log line would
    /// deanonymise whose subscription a run spent.
    pub account_id: Option<String>,
}

impl std::fmt::Debug for ProviderEndpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderEndpoint")
            .field(
                "base_url",
                &momo_settings::redacted_endpoint_label(&self.base_url),
            )
            .field("bearer", &"<redacted>")
            .field("source", &self.source)
            .field("wire", &self.wire.as_str())
            .field("account_id", &self.account_id.as_ref().map(|_| "<present>"))
            .finish()
    }
}

impl ProviderEndpoint {
    /// The only endpoint string a log line may carry (userinfo/query/fragment
    /// stripped, Swift `redactedEndpointLabel`).
    pub fn label(&self) -> String {
        momo_settings::redacted_endpoint_label(&self.base_url)
    }

    /// The absolute URL this turn posts to: the operator's base URL plus the
    /// wire's path. One function, so the two adapters cannot drift on how a
    /// trailing slash is handled.
    pub fn url(&self) -> String {
        format!(
            "{}{}",
            self.base_url.trim_end_matches('/'),
            self.wire.path()
        )
    }
}

/// What came with a status that is not 200.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatusAnswer {
    /// The first characters of the body — the provider's own words.
    pub text: String,
    /// How long it asked us to wait (`Retry-After`), if it named a time (ADR-0245 CQ16-2, #8097).
    pub retry_after: Option<Duration>,
}

impl From<String> for StatusAnswer {
    fn from(text: String) -> StatusAnswer {
        StatusAnswer {
            text,
            retry_after: None,
        }
    }
}

impl From<&str> for StatusAnswer {
    fn from(text: &str) -> StatusAnswer {
        text.to_string().into()
    }
}

impl std::fmt::Display for StatusAnswer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.text)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ProviderError {
    #[error("provider answered with HTTP {0}: {1}")]
    HttpStatus(u16, StatusAnswer),
    /// No answer at all: connect refused, DNS, TLS, timeout.
    #[error("provider did not answer: {0}")]
    Unreachable(String),
    /// A 200 whose body is not an OpenAI completion, or one carrying no text.
    #[error("provider returned an unusable response: {0}")]
    InvalidResponse(String),
    /// HTTP 200 with `{"error": {"message": …}}`.
    #[error("provider returned an error envelope: {0}")]
    ErrorEnvelope(String),
    /// #2852: the provider host is (or resolves to) an address the egress
    /// policy refuses. A verdict, not an outage — never retried.
    #[error("provider egress refused: {0}")]
    EgressDenied(String),
    /// The call outlived its deadline (`PROVIDER_REQUEST_TIMEOUT_MS`, which covers the body too).
    /// Still an availability failure — retried like [`Unreachable`](Self::Unreachable) — but kept
    /// apart because it is the one failure that says the provider **may have done the work**: a turn
    /// that is expensive to repeat (the hosted expression door, whose every attempt asks Hermes for
    /// a new picture) spends its attempts differently on it.
    #[error("provider did not answer in time: {0}")]
    TimedOut(String),
    /// The call outlived its deadline while the answer was being written (#8097). Asked again it would be written and cut
    /// off again, so it is not — and what was written has been paid for.
    #[error("the answer was cut off by the deadline of its call: {0}")]
    CutOff(String),
    /// #4820 C2b review (High-1): a non-streamed answer longer than `limit` bytes
    /// ([`RESPONSE_BODY_MAX_BYTES`]). A verdict about this response, not an outage: never retried,
    /// and the body is **not** read past the limit.
    #[error("provider response is larger than {limit} bytes")]
    BodyTooLarge { limit: usize },
}

impl ProviderError {
    /// Replace every occurrence of `secret` in the message (#2872).
    ///
    /// A provider's error body is echoed into [`HttpStatus`](Self::HttpStatus)
    /// for diagnosis, and a gateway that answers `401 invalid key sk-…` would
    /// otherwise carry the key into `agent_run.error`, a log line, and the
    /// failure notice in the channel. Secrets shorter than 8 characters are
    /// left alone — replacing `"dev"` everywhere would garble the sentence
    /// without protecting anything.
    pub fn scrub(self, secret: &str) -> ProviderError {
        let secret = secret.trim();
        if secret.chars().count() < 8 {
            return self;
        }
        let clean = |message: String| message.replace(secret, "<redacted>");
        match self {
            ProviderError::HttpStatus(status, answer) => {
                let text = clean(answer.text);
                ProviderError::HttpStatus(status, StatusAnswer { text, ..answer })
            }
            ProviderError::Unreachable(message) => ProviderError::Unreachable(clean(message)),
            ProviderError::InvalidResponse(message) => {
                ProviderError::InvalidResponse(clean(message))
            }
            ProviderError::ErrorEnvelope(message) => ProviderError::ErrorEnvelope(clean(message)),
            ProviderError::EgressDenied(message) => ProviderError::EgressDenied(clean(message)),
            ProviderError::TimedOut(message) => ProviderError::TimedOut(clean(message)),
            ProviderError::CutOff(message) => ProviderError::CutOff(clean(message)),
            // Carries a number, never text from the provider: nothing to scrub.
            ProviderError::BodyTooLarge { limit } => ProviderError::BodyTooLarge { limit },
        }
    }

    /// A failure of the transport itself — connect, TLS, a read that broke or ran out of time —
    /// as the one place that tells a deadline from the rest. reqwest's `Display` prints the URL and
    /// never the request's headers or body, so the bearer cannot ride out through this string.
    fn transport(error: &reqwest::Error) -> ProviderError {
        if error.is_timeout() {
            ProviderError::TimedOut(error.to_string())
        } else {
            ProviderError::Unreachable(error.to_string())
        }
    }

    /// Swift `ProviderCascade.decide` (:54-77) as a two-valued question: is this
    /// worth trying again, or is retrying it spending budget on a guaranteed
    /// repeat?
    ///
    /// `Unreachable`, `TimedOut` and 5xx/429 are availability failures → retry. Every other
    /// 4xx, an undecodable body, an error envelope and an over-long body are the provider telling
    /// us something true about *this request* → do not retry. So is an answer the deadline cut off half way.
    pub fn is_retryable(&self) -> bool {
        match self {
            ProviderError::Unreachable(_) | ProviderError::TimedOut(_) => true,
            ProviderError::HttpStatus(status, _) => {
                matches!(classify_status(Some(*status)), CascadeDecision::FallOver(_))
            }
            ProviderError::CutOff(_)
            | ProviderError::InvalidResponse(_)
            | ProviderError::ErrorEnvelope(_)
            | ProviderError::EgressDenied(_)
            | ProviderError::BodyTooLarge { .. } => false,
        }
    }

    /// Classify a live-call [`ProviderError`] into the closed nine-reason set
    /// (ADR-0135 증보 D2, 아16 #6469 · 아17 #7443).
    ///
    /// Strictly separated from diagnostic probe classification (`chain::classify_status`)
    /// and never copies raw provider error text, secrets, or fingerprints into the result.
    pub fn classify_live_call_failure(&self, hints: LiveFailureHints) -> LiveCallFailure {
        if hints.had_partial_output {
            return LiveCallFailure::PartialOutput;
        }
        match self {
            ProviderError::HttpStatus(status, _) => match *status {
                400 | 402 => {
                    if hints.pre_execution_insufficient_balance {
                        LiveCallFailure::PreExecutionInsufficientBalance
                    } else {
                        LiveCallFailure::PermissionDenied
                    }
                }
                401 | 403 => {
                    if hints.pre_execution_insufficient_balance {
                        LiveCallFailure::PreExecutionInsufficientBalance
                    } else {
                        LiveCallFailure::PermissionDenied
                    }
                }
                429 => {
                    if hints.pre_execution_insufficient_balance {
                        LiveCallFailure::PreExecutionInsufficientBalance
                    } else if hints.rate_limit_delay_confirmed {
                        LiveCallFailure::LatencyOrRateLimit
                    } else {
                        // Bare 429 without explicit pre-execution signal is unknown after send
                        // (ADR-0135 증보 D2).
                        LiveCallFailure::UnknownAfterSend
                    }
                }
                500..=599 => LiveCallFailure::LatencyOrRateLimit,
                _ => LiveCallFailure::PermissionDenied,
            },
            ProviderError::EgressDenied(_) => LiveCallFailure::PermissionDenied,
            ProviderError::TimedOut(_)
            | ProviderError::CutOff(_)
            | ProviderError::Unreachable(_)
            | ProviderError::InvalidResponse(_)
            | ProviderError::ErrorEnvelope(_)
            | ProviderError::BodyTooLarge { .. } => LiveCallFailure::UnknownAfterSend,
        }
    }

    /// Infer [`LiveFailureHints`] from a live provider error using closed-set structured
    /// provider signals only (ADR-0135 증보 D2, 아17 #7443).
    ///
    /// Never copies body text, secrets, or fingerprints into the returned hints.
    /// * Partial output always dominates (`had_partial_output = true`, all pre-execution flags false).
    /// * Explicit pre-execution insufficient balance requires structured `error.type` / `error.code`
    ///   from documented provider vocabularies (or Anthropic's documented sentence on 400/402/429
    ///   only — never on 401/403 so a proxy echoing text cannot hide an auth failure).
    /// * Bare 402/429 without structured fields stay fail-closed (`pre_execution_insufficient_balance
    ///   = false`, `rate_limit_delay_confirmed = false`).
    pub fn infer_live_failure_hints(&self, had_partial_output: bool) -> LiveFailureHints {
        if had_partial_output {
            return LiveFailureHints {
                had_partial_output: true,
                pre_execution_insufficient_balance: false,
                rate_limit_delay_confirmed: false,
            };
        }
        let ProviderError::HttpStatus(status, answer) = self else {
            return LiveFailureHints::default();
        };
        let Ok(value) = serde_json::from_str::<Value>(&answer.text) else {
            return LiveFailureHints::default();
        };
        let err_obj = value.get("error").unwrap_or(&value);
        let field = |name: &str| {
            err_obj
                .get(name)
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .unwrap_or_default()
        };
        let (kind, code, message) = (field("type"), field("code"), field("message"));

        let structured_balance = matches!(kind.as_str(), "billing_error" | "insufficient_quota")
            || matches!(
                code.as_str(),
                "credit_balance_exhausted" | "insufficient_quota" | "billing_hard_limit_reached"
            );
        let anthropic_balance_sentence =
            matches!(*status, 400 | 402 | 429) && message.contains("credit balance is too low");
        let pre_execution_insufficient_balance = (matches!(*status, 400 | 402 | 403 | 429)
            && structured_balance)
            || anthropic_balance_sentence;

        let rate_limit_delay_confirmed = *status == 429
            && !pre_execution_insufficient_balance
            && (matches!(kind.as_str(), "rate_limit_error" | "rate_limit_exceeded")
                || matches!(
                    code.as_str(),
                    "rate_limit_exceeded"
                        | "requests_per_minute_exceeded"
                        | "tokens_per_minute_exceeded"
                ));

        LiveFailureHints {
            had_partial_output: false,
            pre_execution_insufficient_balance,
            rate_limit_delay_confirmed,
        }
    }

    /// True **only** when the failure is confirmed to have been rejected before execution or
    /// billing, so the worker may release the attempt's ledger reservation (`reserved` →
    /// `released`, ADR-0135 증보 D2 · 아17 #7443 AC6).
    ///
    /// Partial output, timeouts, unreachable/lost responses, bare 429s, 5xx without confirmed
    /// pre-execution rejection, invalid responses, and error envelopes all return `false` so
    /// their reservation is never silently freed.
    pub fn is_confirmed_pre_execution_rejection(&self, hints: LiveFailureHints) -> bool {
        if hints.had_partial_output {
            return false;
        }
        match self {
            ProviderError::EgressDenied(_) => true,
            ProviderError::HttpStatus(status, _) => {
                if hints.pre_execution_insufficient_balance {
                    return true;
                }
                if matches!(*status, 400 | 401 | 403 | 404 | 413 | 415 | 422) {
                    return true;
                }
                *status == 429 && hints.rate_limit_delay_confirmed
            }
            ProviderError::TimedOut(_)
            | ProviderError::CutOff(_)
            | ProviderError::Unreachable(_)
            | ProviderError::InvalidResponse(_)
            | ProviderError::ErrorEnvelope(_)
            | ProviderError::BodyTooLarge { .. } => false,
        }
    }

    /// How long the provider asked us to wait before this same request is worth sending again: a 429 that
    /// names a time (ADR-0245 CQ16-2, #8097). `None` when it names none — we do not make one up — and for a
    /// used-up balance, which no wait refills.
    pub fn wait_asked(&self) -> Option<Duration> {
        let ProviderError::HttpStatus(429, answer) = self else {
            return None;
        };
        let used_up = self
            .infer_live_failure_hints(false)
            .pre_execution_insufficient_balance;
        answer.retry_after.filter(|_| !used_up)
    }

    /// Convenience mapping from [`ProviderError`] directly to [`ModelKeyStopReason`].
    pub fn classify_live_stop_reason(&self, hints: LiveFailureHints) -> ModelKeyStopReason {
        classify_live_call_failure(self.classify_live_call_failure(hints))
    }
}

/// Execution-context hints needed to classify a live [`ProviderError`] without relying
/// on raw provider error strings (ADR-0135 증보 D2, 아16 #6469).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct LiveFailureHints {
    /// True if any partial output delta or tool call was observed before failure.
    pub had_partial_output: bool,
    /// True only when the provider returned an explicit pre-execution, pre-billing
    /// insufficient-balance signal.
    pub pre_execution_insufficient_balance: bool,
    /// True when a 429 was confirmed to be a pre-execution rate-limit/overload delay
    /// rather than an ambiguous bare status code.
    pub rate_limit_delay_confirmed: bool,
}

/// Where a streamed answer's slices go **while the turn is still running**
/// (goal SRV-B3e).
///
/// Deliberately **synchronous and infallible**. The implementations that call it
/// are inside a byte-fed SSE loop, and anything that could block or fail there
/// would put the provider read at the mercy of the database: a slow `INSERT`
/// would stall the socket, and a failed one would have to decide whether to
/// abandon an answer that is arriving fine. So the sink's whole job is to hand
/// the slice off — `momo-agent-worker`'s implementation pushes it onto an
/// unbounded channel and returns — and every question about batching, ordering
/// and failure belongs to whoever drains that channel.
pub trait DeltaSink: Send + Sync {
    /// One slice of assistant text, exactly as the provider emitted it. Never
    /// the accumulated answer.
    fn text_delta(&self, delta: &str);

    /// Why the model stopped, in its company's own word, from a wire that says so.
    fn stopped(&self, _reason: &str) {}
}

/// The sink for every path that does not publish progress — non-streaming
/// wires, retries whose partials were already sent, and every unit test.
pub struct DiscardDeltas;

impl DeltaSink for DiscardDeltas {
    fn text_delta(&self, _delta: &str) {}
}

/// The seam the worker calls and the conformance tests replace.
#[async_trait]
pub trait ChatProvider: Send + Sync {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError>;

    /// The same turn, with somewhere to put the slices as they arrive.
    ///
    /// The default **ignores the sink and calls [`complete`](Self::complete)**,
    /// which is the honest answer for a wire that does not stream: those
    /// providers have no slices to report, and a default that pretended
    /// otherwise (say, by emitting the whole answer as one delta at the end)
    /// would put a "streaming" frame on the rail for a turn that never streamed.
    ///
    /// It is a defaulted method rather than a parameter on `complete` so that
    /// adding progress could not churn every implementation and every test
    /// harness in the workspace — only the one provider that actually has a
    /// stream to report overrides it.
    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        let _ = sink;
        self.complete(endpoint, request).await
    }

    /// The same turn with pictures riding the **last user message** as structural parts (#4970).
    ///
    /// The default **fails closed**: a provider that has not said how its wire carries a picture must
    /// not answer a turn whose picture it silently dropped (the person would be answered about a
    /// picture nobody looked at). With nothing to carry it is exactly [`complete`](Self::complete).
    /// Only the wires that [`wire_sees_images`] says take a picture override it.
    async fn complete_with_images(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        images: &[ModelImage],
    ) -> Result<ChatCompletion, ProviderError> {
        if images.is_empty() {
            return self.complete(endpoint, request).await;
        }
        Err(ProviderError::InvalidResponse(
            "this provider cannot carry a picture".to_string(),
        ))
    }
}

// ---------------------------------------------------------------------------
// The real one: OpenAI-compatible HTTP
// ---------------------------------------------------------------------------

/// `POST {base_url}/chat/completions`, `stream=false` (Swift :232-284).
pub struct OpenAiCompatProvider {
    client: reqwest::Client,
}

impl OpenAiCompatProvider {
    pub fn new(request_timeout: Duration) -> Result<OpenAiCompatProvider, reqwest::Error> {
        Ok(OpenAiCompatProvider::from_client(
            reqwest::Client::builder()
                .timeout(request_timeout)
                .build()?,
        ))
    }

    /// Build on an existing client, so the two wires of a
    /// [`WireRoutedProvider`] share one connection pool instead of holding two.
    pub fn from_client(client: reqwest::Client) -> OpenAiCompatProvider {
        OpenAiCompatProvider { client }
    }
}

/// Render one [`ChatRequest`] as the body of `POST {base_url}/chat/completions`.
fn chat_body(endpoint: &ProviderEndpoint, request: &ChatRequest) -> Value {
    let mut body = json!({
        "model": request.model,
        "messages": request
            .messages
            .iter()
            .map(|message| json!({"role": message.role, "content": message.content}))
            .collect::<Vec<_>>(),
        "stream": false,
    });
    // #8097: a model that thinks at api.openai.com refuses `max_tokens`; its limit holds the thought too.
    let (limit, room) = match openai_room(&endpoint.base_url, request) {
        Some(room) => ("max_completion_tokens", room),
        None => ("max_tokens", 0),
    };
    body[limit] = json!(request.max_tokens.map(|words| words.saturating_add(room)));
    // #4143: the provider slug beside the model, only when the pin chose one.
    // A blank slug is not a provider (Hermes reads it as "none" and ignores
    // the model), so it is dropped here rather than sent.
    if let Some(provider) = request
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|slug| !slug.is_empty())
    {
        body["provider"] = Value::String(provider.to_string());
    }
    // Omitted entirely when the agent declares none: several
    // OpenAI-compatible gateways 400 on `"tools": []`, and an agent with no
    // tool schema is the common case.
    // The agent's own JSON first, then momo's — an operator who declared a
    // function by hand keeps the position they gave it.
    let mut tools = request.tools.clone();
    tools.extend(chat_tool_json(&request.momo_tools));
    if !tools.is_empty() {
        if let Some(object) = body.as_object_mut() {
            object.insert("tools".into(), Value::Array(tools));
        }
    }
    body
}

#[async_trait]
impl ChatProvider for OpenAiCompatProvider {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.complete_streaming(endpoint, request, &DiscardDeltas)
            .await
    }

    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        // This wire sends one object, with a finish reason but no text deltas.
        let text = post_json(&self.client, endpoint, &chat_body(endpoint, request)).await?;
        parse_completion_with_sink(&text, sink)
    }
}

/// The most bytes of one **non-streamed** provider answer the worker will read (#4820 C2b review,
/// High-1).
///
/// Sized for the one answer that is legitimately large: a hosted expression door turn, whose answer
/// carries a picture of at most 5 MiB as base64 — 6,990,508 characters, 6.67 MiB — plus the words that
/// say what was made and the one request block, inside a JSON envelope. 12 MiB leaves that more than
/// 40 % of room, while an ordinary answer is a few KiB. What is larger is not an answer but an
/// amplification — the co-hosted Hermes replaces *every* `MEDIA:` line the model writes with its own
/// picture, so a line repeated N times is N × ~7 MB — and holding it would put the shared worker
/// process, and with it every tenant's agents, at the mercy of one reply. The read stops at the limit:
/// it never holds more than the limit and one chunk.
///
/// One value for every non-streamed turn (an ordinary answer is far below it); the streamed wires
/// (Responses, Anthropic) read event by event and are not covered by this limit.
pub const RESPONSE_BODY_MAX_BYTES: usize = 12 * 1024 * 1024;

/// How deep into a **non-200** body the worker reads: the diagnostic snippet is 300 characters, so the
/// rest of an error page is never worth holding.
const ERROR_BODY_READ_MAX: usize = 64 * 1024;

/// The one outbound call both wires make: `POST endpoint.url()` with the
/// resolved Bearer, returning the whole 200 body — **at most**
/// [`RESPONSE_BODY_MAX_BYTES`] of it.
///
/// It is shared rather than duplicated because the two rules in it are the ones
/// a second copy would quietly get wrong: the `chatgpt-account-id` header (sent
/// on both wires — a subscription token needs it wherever it goes) and the
/// "non-200 is a status, not a body" split that keeps
/// [`ProviderError::is_retryable`] the only place retry policy lives.
pub(crate) async fn post_json(
    client: &reqwest::Client,
    endpoint: &ProviderEndpoint,
    body: &serde_json::Value,
) -> Result<String, ProviderError> {
    let response = post(client, endpoint, body, None).await?;
    // What has begun here is an answer, or an error that did not come as one.
    crate::key_relay::note_began();
    read_body_capped(response, RESPONSE_BODY_MAX_BYTES).await
}

/// The whole body of a 200 as text, **bounded**: a declared `Content-Length` over `limit` is refused
/// before a byte of the body is read, and a body that does not declare one (chunked) is refused the
/// moment the bytes taken would pass `limit` — the rest is never pulled off the wire. Either way the
/// answer is [`ProviderError::BodyTooLarge`], and what was held is dropped with the response.
///
/// Memory: the buffer only grows while `len + chunk <= limit` and its capacity is clamped to `limit`,
/// so the worker holds at most the limit plus the one chunk in hand. Text is decoded as UTF-8 with the
/// same lossy fallback the old `.text()` had (reqwest is built here without its `charset` feature).
async fn read_body_capped(
    mut response: reqwest::Response,
    limit: usize,
) -> Result<String, ProviderError> {
    let declared = response.content_length();
    if declared.is_some_and(|declared| declared > limit as u64) {
        return Err(ProviderError::BodyTooLarge { limit });
    }
    // Right-sized when the length is declared (<= limit, checked above), small otherwise.
    let mut body: Vec<u8> =
        Vec::with_capacity(declared.map_or(8 * 1024, |declared| declared as usize));
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| ProviderError::transport(&error))?
    {
        if chunk.len() > limit - body.len() {
            return Err(ProviderError::BodyTooLarge { limit });
        }
        if chunk.len() > body.capacity() - body.len() {
            let target = body
                .capacity()
                .saturating_mul(2)
                .clamp(body.len() + chunk.len(), limit);
            body.reserve_exact(target - body.len());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8(body)
        .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned()))
}

/// What a non-200 answer says, read at most [`ERROR_BODY_READ_MAX`] bytes deep (the caller keeps 300
/// characters of it). A body that breaks off leaves what was read — the old `.text()` kept nothing.
async fn read_error_body(mut response: reqwest::Response) -> String {
    let mut body: Vec<u8> = Vec::new();
    while body.len() < ERROR_BODY_READ_MAX {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let room = ERROR_BODY_READ_MAX - body.len();
                body.extend_from_slice(&chunk[..chunk.len().min(room)]);
            }
            Ok(None) | Err(_) => break,
        }
    }
    String::from_utf8_lossy(&body).into_owned()
}

/// The same POST, handed back **before** the body is read (B5.4c).
///
/// The Responses wire cannot use [`post_json`]: a `text/event-stream` answer is
/// only complete when the provider closes it, so buffering it into a `String`
/// first would make every streamed turn wait for the whole stream *and* discard
/// the event boundaries the adapter has to read. The status/header rules stay in
/// one place — the caller only owns the body.
pub(crate) async fn post_event_stream(
    client: &reqwest::Client,
    endpoint: &ProviderEndpoint,
    body: &serde_json::Value,
) -> Result<reqwest::Response, ProviderError> {
    post(client, endpoint, body, Some("text/event-stream")).await
}

/// Send the request and settle the status question; the body is the caller's.
async fn post(
    client: &reqwest::Client,
    endpoint: &ProviderEndpoint,
    body: &serde_json::Value,
    accept: Option<&str>,
) -> Result<reqwest::Response, ProviderError> {
    let mut request_builder = client.post(endpoint.url());
    request_builder = match endpoint.wire {
        // #2872: Anthropic authenticates with `x-api-key`; no Authorization
        // header is sent, so the key reaches exactly one header.
        // Review N5: marked sensitive like `bearer_auth` does, so a future
        // `Debug` of the request never prints it.
        ProviderWire::AnthropicMessages => request_builder
            .header("x-api-key", {
                let mut value = reqwest::header::HeaderValue::from_str(&endpoint.bearer)
                    .unwrap_or_else(|_| reqwest::header::HeaderValue::from_static(""));
                value.set_sensitive(true);
                value
            })
            .header("anthropic-version", crate::anthropic::ANTHROPIC_VERSION),
        ProviderWire::ChatCompletions | ProviderWire::Responses => {
            request_builder.bearer_auth(&endpoint.bearer)
        }
    };
    if let Some(account_id) = endpoint
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        request_builder = request_builder.header("chatgpt-account-id", account_id);
    }
    if let Some(accept) = accept {
        request_builder = request_builder.header("accept", accept);
    }

    let response = request_builder
        .json(body)
        .send()
        .await
        // The error is stringified through reqwest's Display, which never
        // includes the request headers — the bearer cannot ride out here.
        .map_err(|error| ProviderError::transport(&error))?;

    let status = response.status().as_u16();
    if status != 200 {
        // Diagnosis needs the provider's own error sentence. The body is the
        // provider's response, never our request — no bearer can ride here.
        // Measured worth: NCP's live smoke reduced the ChatGPT backend's refusal
        // to this one sentence — "Stream must be set to true" — which is the
        // fact B5.4c is built on.
        let retry_after = retry_after(response.headers(), chrono::Utc::now());
        let body = read_error_body(response).await;
        crate::key_relay::note_refusal(&body);
        let text: String = body.chars().take(300).collect();
        return Err(ProviderError::HttpStatus(
            status,
            StatusAnswer { text, retry_after },
        ));
    }
    Ok(response)
}

/// `Retry-After`, in either form it may take: seconds, or a date. `None` when there is none, or it says
/// nothing a clock can read. A date that has passed is no wait at all.
fn retry_after(
    headers: &reqwest::header::HeaderMap,
    now: chrono::DateTime<chrono::Utc>,
) -> Option<Duration> {
    let value = headers.get(reqwest::header::RETRY_AFTER)?;
    let value = value.to_str().ok()?.trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    let at = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    Some(at.signed_duration_since(now).to_std().unwrap_or_default())
}

// ---------------------------------------------------------------------------
// the mapping: envelope kind → adapter
// ---------------------------------------------------------------------------

/// Sends each turn to the adapter its endpoint's [`ProviderWire`] names.
///
/// This is the whole of B5.4b's "second wire" risk surface, and it is kept to
/// one `match` on purpose. Neither adapter knows the other exists, so a bug in
/// the Responses path cannot change a byte of what a legacy bearer link sends —
/// which is the property that lets an existing deployment take this upgrade
/// without re-testing its gateway.
pub struct WireRoutedProvider {
    chat_completions: Arc<dyn ChatProvider>,
    responses: Arc<dyn ChatProvider>,
    anthropic: Arc<dyn ChatProvider>,
    /// #2852: the pre-request half of the egress guard. `None` only for
    /// injected in-process providers, which open no socket.
    guard: Option<EgressGuard>,
    /// #7794 (ADR-0228 D4): strict public-only HTTPS guard & clients used unconditionally for
    /// `WORKSPACE_TEAM_KEY_SOURCE` — zero exemptions for `allow_local`, `local_hosts`, or
    /// `operator_hosts`.
    strict_guard: Option<EgressGuard>,
    strict_chat_completions: Option<Arc<dyn ChatProvider>>,
    strict_responses: Option<Arc<dyn ChatProvider>>,
    strict_anthropic: Option<Arc<dyn ChatProvider>>,
}

impl WireRoutedProvider {
    pub fn new(
        chat_completions: Arc<dyn ChatProvider>,
        responses: Arc<dyn ChatProvider>,
        anthropic: Arc<dyn ChatProvider>,
    ) -> WireRoutedProvider {
        WireRoutedProvider {
            chat_completions,
            responses,
            anthropic,
            guard: None,
            strict_guard: None,
            strict_chat_completions: None,
            strict_responses: None,
            strict_anthropic: None,
        }
    }

    /// The shipped pair, on one shared HTTP client whose DNS resolver is the
    /// #2852 egress guard (see [`crate::egress`]).
    pub fn http_guarded(
        request_timeout: Duration,
        guard: EgressGuard,
    ) -> Result<WireRoutedProvider, reqwest::Error> {
        let client = guard.client(reqwest::Client::builder().timeout(request_timeout))?;
        let strict_guard = guard.strict_public_only();
        let strict_client =
            strict_guard.client(reqwest::Client::builder().timeout(request_timeout))?;
        let mut provider = WireRoutedProvider::new(
            Arc::new(OpenAiCompatProvider::from_client(client.clone())),
            Arc::new(OpenAiResponsesProvider::from_client(client.clone())),
            Arc::new(AnthropicMessagesProvider::from_client(client)),
        );
        provider.guard = Some(guard);
        provider.strict_guard = Some(strict_guard);
        provider.strict_chat_completions = Some(Arc::new(OpenAiCompatProvider::from_client(
            strict_client.clone(),
        )));
        provider.strict_responses = Some(Arc::new(OpenAiResponsesProvider::from_client(
            strict_client.clone(),
        )));
        provider.strict_anthropic = Some(Arc::new(AnthropicMessagesProvider::from_client(
            strict_client,
        )));
        Ok(provider)
    }

    fn is_strict_workspace_endpoint(endpoint: &ProviderEndpoint) -> bool {
        endpoint.source == momo_settings::WORKSPACE_TEAM_KEY_SOURCE
    }

    /// What stops a request before it leaves: a name the company at that address does not have (#8097), and an
    /// address this server does not go to.
    async fn precheck(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<(), ProviderError> {
        // Every way here asks `model_to_send` for the name. One that forgot gets the company's own verdict, a 404,
        // without the company: it settles like that one, and no word of ours is sent to it.
        if is_unknown_there(&endpoint.base_url, &request.model) {
            let why = format!("not sent: `{}` names no model here", request.model);
            return Err(ProviderError::HttpStatus(404, why.into()));
        }
        if Self::is_strict_workspace_endpoint(endpoint) {
            if !endpoint.base_url.trim().starts_with("https://") {
                return Err(ProviderError::EgressDenied(
                    "workspace team key destination must use public HTTPS".into(),
                ));
            }
            if let Some(strict_guard) = &self.strict_guard {
                return crate::egress::precheck_url(strict_guard, &endpoint.url()).await;
            }
        }
        match &self.guard {
            Some(guard) => crate::egress::precheck_url(guard, &endpoint.url()).await,
            None => Ok(()),
        }
    }

    fn target_provider(&self, endpoint: &ProviderEndpoint) -> &Arc<dyn ChatProvider> {
        if Self::is_strict_workspace_endpoint(endpoint) {
            match endpoint.wire {
                ProviderWire::ChatCompletions => self
                    .strict_chat_completions
                    .as_ref()
                    .unwrap_or(&self.chat_completions),
                ProviderWire::Responses => {
                    self.strict_responses.as_ref().unwrap_or(&self.responses)
                }
                ProviderWire::AnthropicMessages => {
                    self.strict_anthropic.as_ref().unwrap_or(&self.anthropic)
                }
            }
        } else {
            match endpoint.wire {
                ProviderWire::ChatCompletions => &self.chat_completions,
                ProviderWire::Responses => &self.responses,
                ProviderWire::AnthropicMessages => &self.anthropic,
            }
        }
    }
}

#[async_trait]
impl ChatProvider for WireRoutedProvider {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.precheck(endpoint, request).await?;
        self.target_provider(endpoint)
            .complete(endpoint, request)
            .await
            .map_err(|error| error.scrub(&endpoint.bearer))
    }

    /// Forwarded, not defaulted: the whole point of this router is that a real
    /// turn and a test take the same branch, and a router that silently dropped
    /// the sink would make the Responses wire look non-streaming in production
    /// while its own suite streamed fine.
    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        self.precheck(endpoint, request).await?;
        self.target_provider(endpoint)
            .complete_streaming(endpoint, request, sink)
            .await
            .map_err(|error| error.scrub(&endpoint.bearer))
    }

    /// Routed by the wire like every call, and **only** the wires [`wire_sees_images`] opens carry a
    /// picture: `ChatCompletions` fails closed here too, whatever a caller believed.
    async fn complete_with_images(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        images: &[ModelImage],
    ) -> Result<ChatCompletion, ProviderError> {
        if images.is_empty() {
            return self.complete(endpoint, request).await;
        }
        self.precheck(endpoint, request).await?;
        let target = self.target_provider(endpoint);
        match endpoint.wire {
            ProviderWire::Responses | ProviderWire::AnthropicMessages => {
                target.complete_with_images(endpoint, request, images).await
            }
            ProviderWire::ChatCompletions => Err(ProviderError::InvalidResponse(
                "this wire does not carry a picture".to_string(),
            )),
        }
        .map_err(|error| error.scrub(&endpoint.bearer))
    }
}

/// The provider `main.rs` runs and the conformance suites inject, so a test and
/// production route identically. A test that built only one adapter would prove
/// nothing about which one a real turn picks.
///
/// `policy` is the #2852 egress policy: the worker builds it from
/// `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK` / `AGENT_PROVIDER_LOCAL_HOSTS` plus the
/// operator's own `HERMES_BASE_URL` host.
pub fn http_provider(
    request_timeout: Duration,
    policy: EgressPolicy,
) -> Result<Arc<dyn ChatProvider>, reqwest::Error> {
    Ok(Arc::new(WireRoutedProvider::http_guarded(
        request_timeout,
        // The lookup deadline is the call's own budget: the connect-time
        // lookup was already inside reqwest's total timeout, and the precheck
        // lookup (unbounded before #2976) now is too.
        EgressGuard::system(policy, request_timeout),
    )?))
}

/// Decode one non-streamed completion body. Split out from the HTTP call so the
/// two Swift-parity rejections are testable without a server.
pub fn parse_completion(body: &str) -> Result<ChatCompletion, ProviderError> {
    parse_completion_with_sink(body, &DiscardDeltas)
}

fn parse_completion_with_sink(
    body: &str,
    sink: &dyn DeltaSink,
) -> Result<ChatCompletion, ProviderError> {
    // The envelope check runs FIRST, exactly as Swift does (:257-261): a 200
    // carrying an error object is not a completion, and decoding it as one would
    // report an empty successful turn.
    if let Ok(envelope) = serde_json::from_str::<ErrorEnvelope>(body) {
        if let Some(message) = envelope
            .error
            .and_then(|error| error.message)
            .map(|message| message.trim().to_string())
            .filter(|message| !message.is_empty())
        {
            return Err(ProviderError::ErrorEnvelope(message));
        }
    }

    let completion: RawCompletion = serde_json::from_str(body)
        .map_err(|error| ProviderError::InvalidResponse(error.to_string()))?;
    let choice = completion
        .choices
        .as_deref()
        .and_then(<[RawChoice]>::first)
        .ok_or_else(|| ProviderError::InvalidResponse("completion has no choices".to_string()))?;
    if choice.finish_reason.as_deref() == Some("length") {
        sink.stopped("length");
    }
    let text = choice
        .message
        .as_ref()
        .and_then(|message| message.content.clone())
        .unwrap_or_default();

    // goal SRV-T1. An entry missing its `function` block, its name, or its id
    // is dropped rather than guessed at: a tool call with no id cannot be
    // answered (a `tool_result` references it), and one with no name cannot be
    // dispatched. Silently inventing either would produce a call the model
    // never made.
    let tool_calls = choice
        .message
        .as_ref()
        .and_then(|message| message.tool_calls.as_ref())
        .map(|calls| {
            calls
                .iter()
                .filter_map(|call| {
                    let function = call.function.as_ref()?;
                    let name = function.name.as_ref()?.trim();
                    let id = call.id.as_ref()?.trim();
                    if name.is_empty() || id.is_empty() {
                        return None;
                    }
                    Some(ProviderToolCall {
                        id: id.to_string(),
                        // …and back, so everything above this boundary — the
                        // approval row, the audit detail, the tool_result props,
                        // every client surface — reads momo's own name.
                        name: momo_agent::tools::momo_tool_name(name),
                        arguments: function.arguments.clone().unwrap_or_default(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(ChatCompletion {
        web_search_requests: 0,
        text,
        tool_calls,
        usage: completion.usage.map(|usage| ChatUsage {
            prompt_tokens: usage.prompt_tokens.unwrap_or(0),
            completion_tokens: usage.completion_tokens.unwrap_or(0),
            cached_tokens: usage
                .prompt_tokens_details
                .and_then(|details| details.cached_tokens)
                .unwrap_or(0),
            reasoning_tokens: usage
                .completion_tokens_details
                .and_then(|details| details.reasoning_tokens)
                .unwrap_or(0),
        }),
    })
}

#[derive(Deserialize)]
struct ErrorEnvelope {
    error: Option<ErrorBody>,
}

#[derive(Deserialize)]
struct ErrorBody {
    message: Option<String>,
}

#[derive(Deserialize)]
struct RawCompletion {
    choices: Option<Vec<RawChoice>>,
    usage: Option<RawUsage>,
}

#[derive(Deserialize)]
struct RawChoice {
    finish_reason: Option<String>,
    message: Option<RawMessage>,
}

#[derive(Deserialize)]
struct RawMessage {
    content: Option<String>,
    tool_calls: Option<Vec<RawToolCall>>,
}

#[derive(Deserialize)]
struct RawToolCall {
    id: Option<String>,
    function: Option<RawToolFunction>,
}

#[derive(Deserialize)]
struct RawToolFunction {
    name: Option<String>,
    arguments: Option<String>,
}

#[derive(Deserialize)]
struct RawUsage {
    prompt_tokens: Option<i32>,
    completion_tokens: Option<i32>,
    prompt_tokens_details: Option<RawPromptDetails>,
    completion_tokens_details: Option<RawCompletionDetails>,
}

#[derive(Deserialize, Clone, Copy)]
struct RawPromptDetails {
    cached_tokens: Option<i32>,
}

#[derive(Deserialize, Clone, Copy)]
struct RawCompletionDetails {
    reasoning_tokens: Option<i32>,
}

// ---------------------------------------------------------------------------
// The deterministic one: tests and local staging
// ---------------------------------------------------------------------------

/// A provider whose answer is a pure function of its input.
///
/// It exists so a conformance test can stage a whole turn — and a whole provider
/// outage — without a network, a key, or a mock server process. It is **never**
/// constructed by `main.rs`: a binary that could silently answer with canned
/// text if an env var were mistyped would be a far worse failure than a boot
/// error, so the substitution seam is the constructor, not the environment.
pub struct MockChatProvider {
    outcome: MockOutcome,
    /// What the mock puts on the sink before it answers, when a test wants a
    /// turn that actually streams (#1161). `None` — the default — keeps every
    /// existing test on the non-streaming path, which is still the honest shape
    /// for the wires that do not stream.
    stream_plan: Option<StreamPlan>,
    calls: Mutex<Vec<ObservedCall>>,
    /// One entry per turn: what tool calls that turn returns (goal SRV-T1).
    ///
    /// A queue rather than a fixed value because the shape a tool test needs is
    /// a *sequence* — turn 1 asks to run something, turn 2 (the resume, after a
    /// human approved) answers in text. A single value could not express the
    /// second turn, and that second turn is the half of the loop that proves
    /// `resume_approval` is no longer swallowed.
    tool_call_script: Mutex<std::collections::VecDeque<Vec<ProviderToolCall>>>,
}

/// How a streaming mock turn arrives (#1161).
///
/// The gap is real time rather than a virtual clock because what a conformance
/// test needs to exercise is the pump's **shipped** window — a test that moved
/// the window would prove the pump against a configuration production never
/// runs.
struct StreamPlan {
    /// Text to emit as deltas. `None` means "whatever this turn's answer is",
    /// which is what a success test wants; a failure test has to say it out
    /// loud, because a failing turn has no answer to borrow.
    text: Option<String>,
    slices: usize,
    gap: Duration,
}

enum MockOutcome {
    Echo,
    Fail(ProviderError),
    /// Ordered `(needle, answer)` rules matched against the **last `user` turn**
    /// of the assembled transcript; the first hit wins, and no hit falls back to
    /// [`MockOutcome::Echo`].
    ///
    /// Keyed on what the agent was *told* rather than on call order, because an
    /// A2A chain is several agents answering each other: a positional script
    /// would still pass if the wrong agent had been woken, or if two turns ran
    /// in the other order — which is exactly the bug a delegation test exists to
    /// catch.
    Scripted(Vec<(String, String)>),
}

/// What the mock was asked, recorded so a test can assert on it — including
/// which bearer the worker resolved for the turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObservedCall {
    /// The Hermes provider slug the request carried (#4143), if any.
    pub provider: Option<String>,
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub bearer: String,
    pub base_url: String,
    pub account_id: Option<String>,
    /// Which wire the worker resolved for this turn — the fact a routing test
    /// asserts on without needing a socket.
    pub wire: ProviderWire,
    /// Names of the oort-implemented tools this turn offered (goal SRV-B3f).
    /// Names rather than rendered JSON: the *shape* is pinned by the two wires'
    /// own body tests, and what a wiring test needs to know is whether the
    /// profile's switch reached the request at all.
    pub momo_tools: Vec<String>,
    /// The passthrough `tools` exactly as the request carried them — where a
    /// provider-side tool (ADR-0201 증보 v2 H5 `web_search`) rides.
    pub tools: Vec<Value>,
}

impl MockChatProvider {
    /// Answers `"mock: <last user content>"` with fixed token counts.
    pub fn echo() -> MockChatProvider {
        MockChatProvider {
            outcome: MockOutcome::Echo,
            stream_plan: None,
            calls: Mutex::new(Vec::new()),
            tool_call_script: Mutex::new(std::collections::VecDeque::new()),
        }
    }

    /// Answers by script: the first rule whose needle appears in the last `user`
    /// turn wins, otherwise [`MockChatProvider::echo`]'s answer.
    ///
    /// This is how a whole agent→agent conversation is staged without a network:
    /// one provider serves every agent in the chain, and each answer is a
    /// function of what that agent was actually shown.
    pub fn scripted<K, V>(rules: impl IntoIterator<Item = (K, V)>) -> MockChatProvider
    where
        K: Into<String>,
        V: Into<String>,
    {
        MockChatProvider {
            outcome: MockOutcome::Scripted(
                rules
                    .into_iter()
                    .map(|(needle, answer)| (needle.into(), answer.into()))
                    .collect(),
            ),
            stream_plan: None,
            calls: Mutex::new(Vec::new()),
            tool_call_script: Mutex::new(std::collections::VecDeque::new()),
        }
    }

    /// Always fails with `error`.
    pub fn failing(error: ProviderError) -> MockChatProvider {
        MockChatProvider {
            outcome: MockOutcome::Fail(error),
            stream_plan: None,
            calls: Mutex::new(Vec::new()),
            tool_call_script: Mutex::new(std::collections::VecDeque::new()),
        }
    }

    pub fn calls(&self) -> Vec<ObservedCall> {
        self.calls.lock().expect("mock provider lock").clone()
    }

    /// Stage what each successive turn returns in its tool channel (goal
    /// SRV-T1).
    ///
    /// `with_tool_calls([vec![call], vec![]])` is the shape a closed-loop test
    /// wants: the first turn asks to run something, the second — the resume
    /// after a human approved — answers in text. Turns past the end of the
    /// script return no tool calls.
    pub fn with_tool_calls(
        self,
        script: impl IntoIterator<Item = Vec<ProviderToolCall>>,
    ) -> MockChatProvider {
        MockChatProvider {
            tool_call_script: Mutex::new(script.into_iter().collect()),
            ..self
        }
    }

    /// Deliver this turn's answer as `slices` deltas, `gap` apart, before
    /// returning it whole (#1161).
    ///
    /// This is what makes a conformance test a *streaming* turn rather than a
    /// turn that merely could have been one: the deltas go through the same sink
    /// a real SSE loop writes to, so the pump's window, the growing message and
    /// the closing slice are all exercised by the shipped code path.
    ///
    /// `gap` should exceed [`crate::partial::PARTIAL_WINDOW`] when the test
    /// wants more than one window's worth of slices — the pump coalesces, so
    /// four fast deltas are one slice, not four.
    pub fn streaming(self, slices: usize, gap: Duration) -> MockChatProvider {
        MockChatProvider {
            stream_plan: Some(StreamPlan {
                text: None,
                slices,
                gap,
            }),
            ..self
        }
    }

    /// Stream `text` and *then* do whatever this mock does — which, on a
    /// [`MockChatProvider::failing`], is die.
    ///
    /// The half-written answer has to be named explicitly because a failing turn
    /// has no answer to borrow, and "what the reader had already read when the
    /// provider went away" is the exact thing ADR-0155 is about.
    pub fn streaming_text(
        self,
        text: impl Into<String>,
        slices: usize,
        gap: Duration,
    ) -> MockChatProvider {
        MockChatProvider {
            stream_plan: Some(StreamPlan {
                text: Some(text.into()),
                slices,
                gap,
            }),
            ..self
        }
    }

    /// The answer this mock would give for a request, without recording a call.
    fn answer_text(&self, request: &ChatRequest) -> String {
        match &self.outcome {
            MockOutcome::Echo | MockOutcome::Fail(_) => MockChatProvider::echo_text(request),
            MockOutcome::Scripted(rules) => {
                let prompt = MockChatProvider::last_user_content(request);
                rules
                    .iter()
                    .find(|(needle, _)| prompt.contains(needle.as_str()))
                    .map(|(_, answer)| answer.clone())
                    .unwrap_or_else(|| MockChatProvider::echo_text(request))
            }
        }
    }

    /// The deterministic answer for a given request — exposed so a test can
    /// assert on the exact body it expects to find in the channel.
    pub fn echo_text(request: &ChatRequest) -> String {
        format!("mock: {}", MockChatProvider::last_user_content(request))
    }

    /// The last thing the agent was told — the transcript turn every mock
    /// outcome keys on.
    fn last_user_content(request: &ChatRequest) -> &str {
        request
            .messages
            .iter()
            .rev()
            .find(|message| message.role == "user")
            .map(|message| message.content.as_str())
            .unwrap_or("")
    }
}

#[async_trait]
impl ChatProvider for MockChatProvider {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.calls
            .lock()
            .expect("mock provider lock")
            .push(ObservedCall {
                provider: request.provider.clone(),
                model: request.model.clone(),
                messages: request.messages.clone(),
                bearer: endpoint.bearer.clone(),
                base_url: endpoint.base_url.clone(),
                account_id: endpoint.account_id.clone(),
                wire: endpoint.wire,
                momo_tools: request
                    .momo_tools
                    .iter()
                    .map(|definition| definition.name.to_string())
                    .collect(),
                tools: request.tools.clone(),
            });
        if let MockOutcome::Fail(error) = &self.outcome {
            return Err(error.clone());
        }
        let text = self.answer_text(request);
        // One turn, one entry. An exhausted script means "no tool calls", which
        // is what makes the resume turn answer in text.
        let tool_calls = self
            .tool_call_script
            .lock()
            .ok()
            .and_then(|mut script| script.pop_front())
            .unwrap_or_default();
        Ok(ChatCompletion {
            web_search_requests: 0,
            text,
            tool_calls,
            usage: Some(ChatUsage {
                prompt_tokens: 11,
                completion_tokens: 7,
                cached_tokens: 3,
                reasoning_tokens: 2,
            }),
        })
    }

    /// Put the planned slices on the sink, then answer (or fail) exactly as
    /// [`complete`](MockChatProvider::complete) would.
    ///
    /// The deltas go out **before** the outcome is decided, which is the shape a
    /// dying provider actually has: a reader who watched half an answer arrive
    /// and then saw it stop is not looking at a turn that failed before it
    /// spoke.
    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        if let Some(plan) = &self.stream_plan {
            let text = plan
                .text
                .clone()
                .unwrap_or_else(|| self.answer_text(request));
            for slice in split_into_slices(&text, plan.slices) {
                sink.text_delta(slice);
                tokio::time::sleep(plan.gap).await;
            }
        }
        self.complete(endpoint, request).await
    }
}

/// Cut `text` into at most `slices` pieces on character boundaries.
///
/// Character boundaries rather than byte offsets because momo's channels are
/// mostly Korean: a naive byte split would hand the sink invalid UTF-8 roughly
/// two times in three, and the bug it produced would be in the test harness
/// rather than in the thing under test.
fn split_into_slices(text: &str, slices: usize) -> Vec<&str> {
    let chars: Vec<usize> = text.char_indices().map(|(at, _)| at).collect();
    if slices <= 1 || chars.len() <= 1 {
        return vec![text];
    }
    let per = chars.len().div_ceil(slices);
    let mut out = Vec::new();
    let mut start = 0usize;
    while start < chars.len() {
        let end = (start + per).min(chars.len());
        let from = chars[start];
        let to = chars.get(end).copied().unwrap_or(text.len());
        out.push(&text[from..to]);
        start = end;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The `/chat/completions` shape: a function's fields live **under** a
    /// `function` object. The Responses wire flattens the same fields, and
    /// `responses.rs` has the mirror of this test — together they are what stops
    /// one rendering from being used on both wires (goal SRV-B3f).
    #[test]
    fn momo_tools_render_nested_on_the_chat_wire() {
        let rendered = chat_tool_json(&momo_agent::tools::catalog_definitions());
        // The whole catalog, not the first entry: a tool added without this
        // rendering would reach the wire with momo's dots in its name and 400
        // the request for every OTHER tool too (goal SRV-HOT1).
        assert_eq!(rendered.len(), momo_agent::tools::CATALOG.len());
        for (tool, momo_name) in rendered.iter().zip(momo_agent::tools::CATALOG) {
            assert_eq!(tool["type"], serde_json::json!("function"));
            assert_eq!(
                tool["function"]["name"],
                serde_json::json!(momo_agent::tools::wire_tool_name(momo_name)),
                "nested under `function`, not flat — AND the WIRE name, not \
                 momo's. This assertion said `work.session.end` when #1018 \
                 shipped, which is precisely why the dot reached the backend and \
                 400'd every turn (goal SRV-HOT1): {tool}"
            );
            assert!(
                tool.get("name").is_none(),
                "a flat `name` here is the Responses shape on the wrong wire: {tool}"
            );
        }
        let tool = &rendered[0];
        assert_eq!(
            tool["function"]["parameters"]["type"],
            serde_json::json!("object")
        );
        assert!(
            tool["function"]["description"]
                .as_str()
                .is_some_and(|text| !text.trim().is_empty()),
            "the model needs to know when to use it: {tool}"
        );
    }

    /// ADR-0245 CQ16-2 (#8097): what the header says, and what is made of it.
    #[test]
    fn a_wait_is_what_the_provider_named_and_nothing_else() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-26T05:00:00Z")
            .expect("a time")
            .with_timezone(&chrono::Utc);
        let read = |value: &str| {
            let mut headers = reqwest::header::HeaderMap::new();
            headers.insert("retry-after", value.parse().expect("a header value"));
            retry_after(&headers, now)
        };
        let seconds = |n| Some(Duration::from_secs(n));
        assert_eq!(read("7"), seconds(7));
        assert_eq!(read(" 0 "), seconds(0));
        assert_eq!(read("Sat, 26 Dec 2026 05:00:12 GMT"), seconds(12));
        assert_eq!(read("Sat, 26 Dec 2026 04:59:00 GMT"), seconds(0));
        for nothing in ["", "soon", "-3", "1.5", "2026-12-26"] {
            assert_eq!(read(nothing), None, "{nothing:?}");
        }
        assert_eq!(
            retry_after(&reqwest::header::HeaderMap::new(), now),
            None,
            "no header"
        );

        let refused = |status, text: &str, retry_after| {
            let text = text.to_string();
            ProviderError::HttpStatus(status, StatusAnswer { text, retry_after })
        };
        let busy = r#"{"error":{"type":"rate_limit_error","message":"slow down sk-secret-key"}}"#;
        let used_up = r#"{"error":{"code":"insufficient_quota"}}"#;
        assert_eq!(refused(429, busy, seconds(7)).wait_asked(), seconds(7));
        assert_eq!(refused(429, busy, None).wait_asked(), None);
        assert_eq!(refused(429, used_up, seconds(7)).wait_asked(), None);
        assert_eq!(refused(503, busy, seconds(7)).wait_asked(), None);
        // Every real error passes the scrub on its way out.
        let scrubbed = refused(429, busy, seconds(7)).scrub("sk-secret-key");
        assert_eq!(scrubbed.wait_asked(), seconds(7));
        assert!(
            !scrubbed.to_string().contains("sk-secret-key"),
            "{scrubbed}"
        );
    }

    /// A 200 with an error object must not decode as an empty successful turn —
    /// that is how a user's question disappears without a trace.
    #[test]
    fn a_200_error_envelope_is_a_failure_not_an_empty_answer() {
        let body = r#"{"error": {"message": "model not found"}}"#;
        assert_eq!(
            parse_completion(body),
            Err(ProviderError::ErrorEnvelope("model not found".to_string()))
        );
    }

    /// An envelope-shaped 200 with a blank message is not an envelope; it must
    /// fall through to the completion decode rather than fail as one.
    #[test]
    fn a_blank_error_message_is_not_treated_as_an_envelope() {
        let body = r#"{"error": {"message": "  "}, "choices": [{"message": {"content": "hi"}}]}"#;
        assert_eq!(
            parse_completion(body),
            Ok(ChatCompletion {
                web_search_requests: 0,
                tool_calls: Vec::new(),
                text: "hi".to_string(),
                usage: None
            })
        );
    }

    #[test]
    fn a_completion_decodes_its_text_and_every_usage_axis() {
        let body = r#"{
            "choices": [{"message": {"content": "안녕하세요"}}],
            "usage": {
                "prompt_tokens": 100, "completion_tokens": 20,
                "prompt_tokens_details": {"cached_tokens": 60},
                "completion_tokens_details": {"reasoning_tokens": 5}
            }
        }"#;
        assert_eq!(
            parse_completion(body),
            Ok(ChatCompletion {
                web_search_requests: 0,
                tool_calls: Vec::new(),
                text: "안녕하세요".to_string(),
                usage: Some(ChatUsage {
                    prompt_tokens: 100,
                    completion_tokens: 20,
                    cached_tokens: 60,
                    reasoning_tokens: 5,
                })
            })
        );
    }

    /// A 200 that is not a completion at all must stay terminal (Swift
    /// `TransportError.invalidResponse`, :288-290).
    #[test]
    fn a_200_that_is_not_a_completion_stays_terminal() {
        assert!(matches!(
            parse_completion("<html>gateway</html>"),
            Err(ProviderError::InvalidResponse(_))
        ));
        assert!(matches!(
            parse_completion(r#"{"choices": []}"#),
            Err(ProviderError::InvalidResponse(_))
        ));
    }

    /// The retry split, which decides whether a user waits for a second attempt
    /// or gets told now. Widening it to all 4xx would retry a bad API key eight
    /// times, at cost, and hide the real cause.
    #[test]
    fn only_no_response_and_5xx_429_are_worth_retrying() {
        let status = |code| ProviderError::HttpStatus(code, "".into());
        assert!(ProviderError::Unreachable("connect refused".into()).is_retryable());
        // A deadline is an availability failure too (the door counts its attempts differently, the
        // retry decision is the same).
        assert!(ProviderError::TimedOut("operation timed out".into()).is_retryable());
        // An over-long answer is a verdict on this response: a retry would read 12 MiB again.
        assert!(!ProviderError::BodyTooLarge { limit: 1 }.is_retryable());
        assert!(status(429).is_retryable());
        assert!(status(500).is_retryable());
        assert!(status(503).is_retryable());
        assert!(!status(400).is_retryable());
        assert!(!status(401).is_retryable());
        assert!(!status(404).is_retryable());
        assert!(!ProviderError::InvalidResponse("x".into()).is_retryable());
        assert!(!ProviderError::ErrorEnvelope("x".into()).is_retryable());

        // The diagnostic snippet is evidence for an operator, never an input to
        // the decision: a 400 that *reads* like an outage is still a 400.
        assert!(
            !ProviderError::HttpStatus(400, "Stream must be set to true".into()).is_retryable(),
            "the measured ChatGPT refusal is a client bug to fix, not a retry to spend"
        );
    }

    /// The snippet is the whole point of carrying a body on the error: an
    /// operator reading a log must see the provider's own sentence.
    #[test]
    fn an_http_failure_carries_the_providers_own_sentence() {
        let error = ProviderError::HttpStatus(400, "Stream must be set to true".into());
        assert_eq!(
            error.to_string(),
            "provider answered with HTTP 400: Stream must be set to true"
        );
    }

    /// The bearer must not be reachable through the ordinary debug path, because
    /// that is the one a future `tracing::error!(?endpoint)` would take.
    #[test]
    fn debugging_an_endpoint_never_prints_its_bearer() {
        let endpoint = ProviderEndpoint {
            base_url: "https://gateway.example/v1".to_string(),
            bearer: "sk-live-supersecret".to_string(),
            source: "database",
            wire: ProviderWire::Responses,
            account_id: Some("acct-whose-subscription".to_string()),
        };
        let rendered = format!("{endpoint:?}");
        assert!(!rendered.contains("sk-live-supersecret"), "{rendered}");
        assert!(rendered.contains("<redacted>"), "{rendered}");
        assert!(rendered.contains("gateway.example"), "{rendered}");
        assert!(
            !rendered.contains("acct-whose-subscription"),
            "the paying account must not be identifiable from a log line: {rendered}"
        );
    }

    #[tokio::test]
    async fn the_mock_echoes_the_last_user_turn_and_records_the_bearer() {
        let provider = MockChatProvider::echo();
        let endpoint = ProviderEndpoint {
            base_url: "http://mock/v1".to_string(),
            bearer: "sk-test".to_string(),
            source: "environment",
            wire: ProviderWire::ChatCompletions,
            account_id: None,
        };
        let request = ChatRequest {
            provider: None,
            tools: Vec::new(),
            momo_tools: Vec::new(),
            model: "m".to_string(),
            messages: vec![ChatMessage::system("sys"), ChatMessage::user("질문")],
            max_tokens: Some(64),
            room: None,
            background: false,
        };
        let completion = provider.complete(&endpoint, &request).await.expect("mock");
        assert_eq!(completion.text, "mock: 질문");
        assert_eq!(provider.calls().len(), 1);
        assert_eq!(provider.calls()[0].bearer, "sk-test");
    }

    // -----------------------------------------------------------------------
    // B5.4b: the envelope kind → adapter mapping
    // -----------------------------------------------------------------------

    /// The mapping, stated once. Flipping either arm would send a subscription
    /// OAuth token to a wire it is not entitled to call (and answer every turn
    /// with a 404), or move every existing gateway link onto a wire its gateway
    /// has never been asked to speak.
    #[test]
    fn the_sealed_envelope_kind_is_what_picks_the_wire() {
        assert_eq!(
            ProviderWire::for_credential(&LinkCredential::Bearer("sk-live".into())),
            ProviderWire::ChatCompletions,
            "every provider_link row that exists today is a bearer; it must not move"
        );
        assert_eq!(
            ProviderWire::for_credential(&LinkCredential::OpenAiOAuth(Box::new(
                momo_settings::OpenAiOAuthCredential::from_refresh_token("rt")
            ))),
            ProviderWire::Responses
        );
        // The default is the legacy wire, so an endpoint built without thinking
        // about wires keeps pre-B5.4b behaviour.
        assert_eq!(ProviderWire::default(), ProviderWire::ChatCompletions);
    }

    /// One URL builder for both wires, so a trailing slash cannot mean two
    /// different things depending on which adapter runs.
    #[test]
    fn the_url_is_the_base_plus_the_wires_path_with_one_slash() {
        let endpoint = |base: &str, wire| ProviderEndpoint {
            base_url: base.to_string(),
            wire,
            ..ProviderEndpoint::default()
        };
        assert_eq!(
            endpoint("https://gw.example/v1", ProviderWire::ChatCompletions).url(),
            "https://gw.example/v1/chat/completions"
        );
        assert_eq!(
            endpoint("https://gw.example/v1/", ProviderWire::Responses).url(),
            "https://gw.example/v1/responses"
        );
        assert_eq!(
            endpoint(
                "https://chatgpt.com/backend-api/codex",
                ProviderWire::Responses
            )
            .url(),
            "https://chatgpt.com/backend-api/codex/responses",
            "the measured Codex CLI pair (base + /responses)"
        );
    }

    /// The router sends each turn to exactly one adapter and never to both.
    /// Without this, a "helpful" fallback that retried the other wire on a 404
    /// would present a subscription token to a second endpoint on every failure.
    #[tokio::test]
    async fn the_router_sends_each_wire_to_its_own_adapter_and_only_that_one() {
        let chat = Arc::new(MockChatProvider::echo());
        let responses = Arc::new(MockChatProvider::echo());
        let anthropic = Arc::new(MockChatProvider::echo());
        let router = WireRoutedProvider::new(chat.clone(), responses.clone(), anthropic.clone());
        let request = ChatRequest {
            provider: None,
            tools: Vec::new(),
            momo_tools: Vec::new(),
            model: "m".to_string(),
            messages: vec![ChatMessage::user("질문")],
            max_tokens: Some(64),
            room: None,
            background: false,
        };

        let oauth = ProviderEndpoint {
            base_url: "http://mock".to_string(),
            wire: ProviderWire::Responses,
            ..ProviderEndpoint::default()
        };
        router.complete(&oauth, &request).await.expect("routed");
        assert_eq!(responses.calls().len(), 1);
        assert!(chat.calls().is_empty(), "the legacy adapter was not called");

        let legacy = ProviderEndpoint {
            base_url: "http://mock".to_string(),
            wire: ProviderWire::ChatCompletions,
            ..ProviderEndpoint::default()
        };
        router.complete(&legacy, &request).await.expect("routed");
        assert_eq!(chat.calls().len(), 1);
        assert_eq!(responses.calls().len(), 1, "still one; no double dispatch");
        assert_eq!(chat.calls()[0].wire, ProviderWire::ChatCompletions);
        assert_eq!(responses.calls()[0].wire, ProviderWire::Responses);

        // #2872: the Anthropic kind reaches the Messages adapter and nothing else.
        let claude = ProviderEndpoint {
            base_url: "http://mock".to_string(),
            wire: ProviderWire::for_credential(&LinkCredential::AnthropicKey(
                "sk-ant-api03-x".into(),
            )),
            ..ProviderEndpoint::default()
        };
        assert_eq!(claude.url(), "http://mock/messages");
        router.complete(&claude, &request).await.expect("routed");
        assert_eq!(anthropic.calls().len(), 1);
        assert_eq!(chat.calls().len(), 1);
        assert_eq!(responses.calls().len(), 1);
    }

    /// #8097: the models of the one host that refuse `max_tokens` are sent the limit they take, thought and all; every
    /// other host is sent, to the byte, what a gateway is. Whatever the wire, a budget is asked for the number that
    /// goes out.
    #[test]
    fn a_limit_goes_out_as_its_host_takes_it_and_a_budget_is_asked_for_that_much() {
        use crate::thinking::output_ceiling;
        let asked_for = |model: &str| ChatRequest {
            provider: None,
            model: model.to_string(),
            messages: vec![ChatMessage::user("q")],
            max_tokens: Some(40),
            room: None,
            background: true,
            tools: Vec::new(),
            momo_tools: Vec::new(),
        };
        let at = |base_url: &str, wire: ProviderWire| ProviderEndpoint {
            base_url: base_url.to_string(),
            wire,
            ..ProviderEndpoint::default()
        };
        let chat = |base_url: &str| at(base_url, ProviderWire::ChatCompletions);
        let gateway = chat("https://gateway.example/v1");
        for (host, model) in [
            (
                "https://openrouter.ai/api/v1",
                "anthropic/claude-sonnet-5.6",
            ),
            ("https://openrouter.ai/api/v1", "openai/gpt-6.2-sol"),
            ("https://api.x.ai/v1", "grok-4.7"),
            ("http://hermes:8642/v1", "gpt-6.2-sol"),
            ("https://api.openai.com/v1", "gpt-4.1-mini"),
        ] {
            let (host, request) = (chat(host), asked_for(model));
            let body = chat_body(&host, &request);
            assert_eq!(body.to_string(), chat_body(&gateway, &request).to_string());
            assert_eq!(body["max_tokens"], json!(40), "{model}");
            assert_eq!(output_ceiling(&host, &request, 1_024), 40, "{model}");
        }

        let (openai, request) = (chat("https://api.openai.com/v1"), asked_for("gpt-6.2-sol"));
        assert_eq!(
            chat_body(&openai, &request).to_string(),
            r#"{"max_completion_tokens":8232,"messages":[{"content":"q","role":"user"}],"model":"gpt-6.2-sol","stream":false}"#
        );
        assert_eq!(output_ceiling(&openai, &request, 1_024), 8_232);

        let claude = at(
            "https://api.anthropic.com/v1",
            ProviderWire::AnthropicMessages,
        );
        for (model, background) in [
            ("claude-sonnet-5-6", false),
            ("claude-sonnet-5-6", true),
            ("claude-haiku-4-5", true),
        ] {
            let mut request = asked_for(model);
            request.background = background;
            let sent = crate::anthropic::build_request_body(&request);
            let ceiling = output_ceiling(&claude, &request, 1_024);
            assert_eq!(sent["max_tokens"], json!(ceiling), "{model} {background}");
        }
    }

    /// #8097: over either wire that streams, a deadline that comes while the answer is being written ends it for good. One
    /// that comes before its first word, like a connection that breaks, is an outage and tried again.
    #[tokio::test]
    async fn an_answer_the_deadline_cut_off_is_not_asked_for_again() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let claude = r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"여기까지"}}"#;
        let openai = r#"{"type":"response.output_text.delta","delta":"여기까지"}"#;
        for (wire, word) in [
            (ProviderWire::AnthropicMessages, claude),
            (ProviderWire::Responses, openai),
        ] {
            for (begun, holds) in [(true, true), (false, true), (true, false)] {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                    .await
                    .expect("a port of the loopback");
                let endpoint = ProviderEndpoint {
                    base_url: format!("http://{}", listener.local_addr().expect("its address")),
                    wire,
                    ..ProviderEndpoint::default()
                };
                let company = tokio::spawn(async move {
                    let (mut socket, _) = listener.accept().await.expect("a caller");
                    let _ = socket.read(&mut [0u8; 8_192]).await;
                    let mut said =
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n: it thinks\n\n"
                            .to_string();
                    if begun {
                        said += &format!("data: {word}\n\n");
                    }
                    socket.write_all(said.as_bytes()).await.expect("said");
                    if holds {
                        std::future::pending::<()>().await;
                    }
                });
                let client = reqwest::Client::builder()
                    .timeout(Duration::from_millis(500))
                    .build()
                    .expect("a client");
                let provider = WireRoutedProvider::new(
                    Arc::new(OpenAiCompatProvider::from_client(client.clone())),
                    Arc::new(OpenAiResponsesProvider::from_client(client.clone())),
                    Arc::new(AnthropicMessagesProvider::from_client(client)),
                );
                let request = ChatRequest {
                    provider: None,
                    model: "m".to_string(),
                    messages: vec![ChatMessage::user("q")],
                    max_tokens: None,
                    room: None,
                    background: false,
                    tools: Vec::new(),
                    momo_tools: Vec::new(),
                };
                let error = provider
                    .complete(&endpoint, &request)
                    .await
                    .expect_err("it never came to its end");
                let cut_off = begun && holds;
                assert_eq!(
                    matches!(error, ProviderError::CutOff(_)),
                    cut_off,
                    "{wire:?}: {error:?}"
                );
                assert_eq!(error.is_retryable(), !cut_off, "{wire:?}: {error:?}");
                company.abort();
            }
        }
    }

    /// #8097: the last look. Whichever way forgot to ask for the name, on whichever wire, a word of ours stops
    /// before the company — and only there: a gateway goes by its key and still gets it.
    #[tokio::test]
    async fn a_word_of_ours_stops_before_a_company_and_goes_on_to_a_gateway() {
        let picture = ModelImage {
            media_type: "image/jpeg",
            data: vec![0xFF, 0xD8, 0xFF, 1],
        };
        let asked_for = |model: &str| ChatRequest {
            provider: None,
            model: model.to_string(),
            messages: vec![ChatMessage::user("q")],
            max_tokens: None,
            room: None,
            background: false,
            tools: Vec::new(),
            momo_tools: Vec::new(),
        };
        for wire in [
            ProviderWire::ChatCompletions,
            ProviderWire::Responses,
            ProviderWire::AnthropicMessages,
        ] {
            let seen = Arc::new(MockChatProvider::echo());
            let router = WireRoutedProvider::new(seen.clone(), seen.clone(), seen.clone());
            let at = |base_url: &str| ProviderEndpoint {
                base_url: base_url.to_string(),
                wire,
                ..ProviderEndpoint::default()
            };
            for company in momo_settings::PROVIDER_PRESETS {
                let company = at(company.base_url);
                for word in momo_agent::PLACEHOLDER_MODEL_NAMES
                    .into_iter()
                    .chain(["", " "])
                {
                    let request = asked_for(word);
                    for stopped in [
                        router.complete(&company, &request).await,
                        router
                            .complete_streaming(&company, &request, &DiscardDeltas)
                            .await,
                        router
                            .complete_with_images(
                                &company,
                                &request,
                                std::slice::from_ref(&picture),
                            )
                            .await,
                    ] {
                        let error = stopped.expect_err(word);
                        assert!(
                            matches!(error, ProviderError::HttpStatus(404, _)),
                            "{error}"
                        );
                        assert!(!error.is_retryable());
                        assert!(error.is_confirmed_pre_execution_rejection(
                            error.infer_live_failure_hints(false)
                        ));
                    }
                }
            }
            assert!(seen.calls().is_empty(), "{wire:?}: nothing was sent");

            let claude = at("https://api.anthropic.com/v1");
            let gateway = at("https://gateway.example/v1");
            for (endpoint, model) in [(&claude, "claude-sonnet-5-6"), (&gateway, "hermes-agent")] {
                assert!(router.complete(endpoint, &asked_for(model)).await.is_ok());
            }
            assert_eq!(seen.calls().len(), 2);
        }
    }

    /// #2872: a provider that echoes the key into its error body never carries
    /// it out of the router — on any wire.
    #[tokio::test]
    async fn an_echoed_key_is_scrubbed_from_every_error_the_router_returns() {
        struct Echo;
        #[async_trait]
        impl ChatProvider for Echo {
            async fn complete(
                &self,
                endpoint: &ProviderEndpoint,
                _request: &ChatRequest,
            ) -> Result<ChatCompletion, ProviderError> {
                Err(ProviderError::HttpStatus(
                    401,
                    format!("invalid x-api-key: {}", endpoint.bearer).into(),
                ))
            }
        }
        let router = WireRoutedProvider::new(Arc::new(Echo), Arc::new(Echo), Arc::new(Echo));
        let request = ChatRequest {
            provider: None,
            tools: Vec::new(),
            momo_tools: Vec::new(),
            model: "m".to_string(),
            messages: vec![ChatMessage::user("q")],
            max_tokens: None,
            room: None,
            background: false,
        };
        for wire in [
            ProviderWire::ChatCompletions,
            ProviderWire::Responses,
            ProviderWire::AnthropicMessages,
        ] {
            let endpoint = ProviderEndpoint {
                base_url: "http://mock".into(),
                bearer: "sk-ant-api03-LEAKCANARY".into(),
                wire,
                ..ProviderEndpoint::default()
            };
            for error in [
                router.complete(&endpoint, &request).await.unwrap_err(),
                router
                    .complete_streaming(&endpoint, &request, &DiscardDeltas)
                    .await
                    .unwrap_err(),
            ] {
                let text = error.to_string();
                assert!(!text.contains("LEAKCANARY"), "{wire:?}: {text}");
                assert!(text.contains("<redacted>"), "{text}");
            }
        }
    }

    /// The two variants of the C2b review go through the same scrub: a deadline's message is the
    /// transport's own sentence (it may name the URL a key rode in), and an over-long answer carries
    /// only a number.
    #[test]
    fn a_deadline_message_is_scrubbed_and_a_size_verdict_carries_only_its_number() {
        let secret = "sk-ant-api03-LEAKCANARY";
        let timed_out = ProviderError::TimedOut(format!(
            "error sending request for url (http://gateway/v1?key={secret}): operation timed out"
        ));
        let text = timed_out.scrub(secret).to_string();
        assert!(!text.contains("LEAKCANARY"), "{text}");
        assert!(text.contains("<redacted>"), "{text}");

        let too_large = ProviderError::BodyTooLarge { limit: 7 };
        assert_eq!(too_large.clone().scrub(secret), too_large);
        assert_eq!(
            too_large.to_string(),
            "provider response is larger than 7 bytes"
        );
    }
}

#[cfg(test)]
mod picture_tests {
    //! #4970: which wires carry a picture, and what happens on a provider that does not say.
    use super::*;

    fn picture() -> ModelImage {
        ModelImage {
            media_type: "image/jpeg",
            data: vec![0xFF, 0xD8, 0xFF, 1],
        }
    }

    fn request() -> ChatRequest {
        ChatRequest {
            provider: None,
            model: "m".to_string(),
            messages: vec![ChatMessage::user("hi")],
            max_tokens: None,
            room: None,
            background: false,
            tools: Vec::new(),
            momo_tools: Vec::new(),
        }
    }

    fn endpoint(wire: ProviderWire) -> ProviderEndpoint {
        ProviderEndpoint {
            base_url: "https://gateway.invalid/v1".to_string(),
            bearer: "sk-test".to_string(),
            source: "database",
            wire,
            account_id: None,
        }
    }

    /// Decided by the wire, and only the two whose contract has a picture part.
    #[test]
    fn two_wires_see_pictures_and_the_shared_gateway_wire_does_not() {
        assert!(wire_sees_images(ProviderWire::AnthropicMessages));
        assert!(wire_sees_images(ProviderWire::Responses));
        assert!(!wire_sees_images(ProviderWire::ChatCompletions));
    }

    /// A provider that never said how its wire carries a picture must not answer a turn whose picture
    /// it would silently drop: the default fails closed, and with nothing to carry it is `complete`.
    #[tokio::test]
    async fn a_provider_that_does_not_say_fails_closed_for_a_picture_and_not_for_none() {
        let provider = MockChatProvider::echo();
        let endpoint = endpoint(ProviderWire::AnthropicMessages);
        assert!(provider
            .complete_with_images(&endpoint, &request(), &[])
            .await
            .is_ok());
        let refused = provider
            .complete_with_images(&endpoint, &request(), &[picture()])
            .await
            .unwrap_err();
        assert!(!refused.is_retryable(), "a retry would drop it again");
    }

    /// The router refuses a picture on `chat/completions` itself, whatever the adapter behind it would
    /// do, and sends nothing: the three adapters here are mocks that would answer anything.
    #[tokio::test]
    async fn the_router_never_sends_a_picture_down_the_chat_completions_wire() {
        let router = WireRoutedProvider::new(
            Arc::new(MockChatProvider::echo()),
            Arc::new(MockChatProvider::echo()),
            Arc::new(MockChatProvider::echo()),
        );
        let refused = router
            .complete_with_images(
                &endpoint(ProviderWire::ChatCompletions),
                &request(),
                &[picture()],
            )
            .await;
        assert!(
            matches!(refused, Err(ProviderError::InvalidResponse(_))),
            "{refused:?}"
        );
        // …and the chat wire's own body never learns of a picture: its serializer reads text only
        let body_text = serde_json::to_string(
            &request()
                .messages
                .iter()
                .map(|m| json!({"role": m.role, "content": m.content}))
                .collect::<Vec<_>>(),
        )
        .unwrap();
        assert!(!body_text.contains("image"));
    }

    /// #6469 (아16) · #7443 (아17): live-call error classification maps into the closed nine-reason set,
    /// separates bare 429 / timeouts / 5xx / partial output from pre-execution insufficient
    /// balance, never leaks secrets/fingerprints, and leaves legacy `is_retryable()` unchanged.
    #[test]
    fn live_call_error_classification_is_distinct_from_probe_and_leaks_no_secrets() {
        let secret = "sk-live-secret-provider-echo-6469";
        let fp = momo_settings::key_fingerprint(secret, "master-6469");
        let dirty_body = format!("billing error for key {secret} fp={fp}");

        // Explicit pre-execution insufficient balance -> allows next candidate after send.
        let no_credit = ProviderError::HttpStatus(402, dirty_body.clone().into())
            .classify_live_stop_reason(LiveFailureHints {
                pre_execution_insufficient_balance: true,
                ..Default::default()
            });
        assert_eq!(
            no_credit,
            ModelKeyStopReason::PreExecutionInsufficientBalance
        );
        assert!(no_credit.allows_next_candidate());
        assert!(no_credit.allows_next_candidate_after_send());

        // Partial output ALWAYS stops even if the trailing status was 402/429.
        let partial = ProviderError::HttpStatus(402, dirty_body.clone().into())
            .classify_live_stop_reason(LiveFailureHints {
                had_partial_output: true,
                pre_execution_insufficient_balance: true,
                ..Default::default()
            });
        assert_eq!(partial, ModelKeyStopReason::PartialOutput);
        assert!(!partial.allows_next_candidate());
        assert!(!partial.allows_next_candidate_after_send());

        // 401/403 without explicit pre-execution balance signal -> PermissionDenied (stops).
        let auth = ProviderError::HttpStatus(401, dirty_body.clone().into())
            .classify_live_stop_reason(LiveFailureHints::default());
        assert_eq!(auth, ModelKeyStopReason::PermissionDenied);
        assert!(!auth.allows_next_candidate());
        assert!(!auth.allows_next_candidate_after_send());

        // 503 and confirmed rate-limit 429 -> LatencyOrRateLimit (stops; NOT next candidate!).
        let overloaded = ProviderError::HttpStatus(503, dirty_body.clone().into())
            .classify_live_stop_reason(LiveFailureHints::default());
        assert_eq!(overloaded, ModelKeyStopReason::LatencyOrRateLimit);
        assert!(!overloaded.allows_next_candidate());
        assert!(!overloaded.allows_next_candidate_after_send());

        let rate_limited = ProviderError::HttpStatus(429, dirty_body.clone().into())
            .classify_live_stop_reason(LiveFailureHints {
                rate_limit_delay_confirmed: true,
                ..Default::default()
            });
        assert_eq!(rate_limited, ModelKeyStopReason::LatencyOrRateLimit);
        assert!(!rate_limited.allows_next_candidate());
        assert!(!rate_limited.allows_next_candidate_after_send());

        // Bare 429 and timeout/unreachable -> Unknown (stops).
        let bare_429 = ProviderError::HttpStatus(429, dirty_body.clone().into())
            .classify_live_stop_reason(LiveFailureHints::default());
        assert_eq!(bare_429, ModelKeyStopReason::Unknown);
        assert!(!bare_429.allows_next_candidate());
        assert!(!bare_429.allows_next_candidate_after_send());

        let timed_out = ProviderError::TimedOut(dirty_body.clone())
            .classify_live_stop_reason(LiveFailureHints::default());
        assert_eq!(timed_out, ModelKeyStopReason::Unknown);
        assert!(!timed_out.allows_next_candidate());
        assert!(!timed_out.allows_next_candidate_after_send());

        // #6475 Acceptance 1: no post-send ProviderError ever maps to KeyLimitReached.
        let sample_errors = [
            ProviderError::HttpStatus(400, dirty_body.clone().into()),
            ProviderError::HttpStatus(401, dirty_body.clone().into()),
            ProviderError::HttpStatus(402, dirty_body.clone().into()),
            ProviderError::HttpStatus(403, dirty_body.clone().into()),
            ProviderError::HttpStatus(429, dirty_body.clone().into()),
            ProviderError::HttpStatus(500, dirty_body.clone().into()),
            ProviderError::HttpStatus(503, dirty_body.clone().into()),
            ProviderError::EgressDenied(dirty_body.clone()),
            ProviderError::TimedOut(dirty_body.clone()),
            ProviderError::Unreachable(dirty_body.clone()),
            ProviderError::InvalidResponse(dirty_body.clone()),
            ProviderError::ErrorEnvelope(dirty_body.clone()),
            ProviderError::BodyTooLarge { limit: 1024 },
        ];
        let hint_matrix = [
            LiveFailureHints::default(),
            LiveFailureHints {
                pre_execution_insufficient_balance: true,
                ..Default::default()
            },
            LiveFailureHints {
                rate_limit_delay_confirmed: true,
                ..Default::default()
            },
            LiveFailureHints {
                had_partial_output: true,
                pre_execution_insufficient_balance: true,
                rate_limit_delay_confirmed: true,
            },
        ];
        for err in &sample_errors {
            for hints in hint_matrix {
                let reason = err.classify_live_stop_reason(hints);
                assert_ne!(
                    reason,
                    ModelKeyStopReason::KeyLimitReached,
                    "post-send error {err:?} with {hints:?} must never classify as KeyLimitReached"
                );
                if reason.allows_next_candidate_after_send() {
                    assert_eq!(reason, ModelKeyStopReason::PreExecutionInsufficientBalance);
                }
            }
        }

        // Legacy `is_retryable()` contract stays untouched while failover switch is off.
        assert!(ProviderError::HttpStatus(503, "down".into()).is_retryable());
        assert!(ProviderError::TimedOut("timeout".into()).is_retryable());
        assert!(!ProviderError::HttpStatus(401, "nope".into()).is_retryable());

        // Zero secrets or fingerprints in rendered stop reasons.
        let rendered = format!(
            "{no_credit} {partial} {auth} {overloaded} {rate_limited} {bare_429} {timed_out}"
        );
        assert!(!rendered.contains(secret));
        assert!(!rendered.contains(&fp));
    }

    /// #7443 (아17): `infer_live_failure_hints` recognizes only explicit structured pre-execution
    /// balance signals, keeps bare 429 / 401 / 503 / timeout / partial output closed, and
    /// `is_confirmed_pre_execution_rejection` never releases reservations for unknown or partial
    /// outcomes.
    #[test]
    fn infer_live_failure_hints_and_pre_execution_release_contract() {
        let openai_quota = ProviderError::HttpStatus(
            429,
            r#"{"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"quota exceeded"}}"#
                .into(),
        );
        let h_openai = openai_quota.infer_live_failure_hints(false);
        assert!(h_openai.pre_execution_insufficient_balance);
        assert_eq!(
            openai_quota.classify_live_stop_reason(h_openai),
            ModelKeyStopReason::PreExecutionInsufficientBalance
        );
        assert!(openai_quota.is_confirmed_pre_execution_rejection(h_openai));

        let anthropic_credit = ProviderError::HttpStatus(
            400,
            r#"{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the API."}}"#
                .into(),
        );
        let h_anthropic = anthropic_credit.infer_live_failure_hints(false);
        assert!(h_anthropic.pre_execution_insufficient_balance);
        assert!(anthropic_credit.is_confirmed_pre_execution_rejection(h_anthropic));

        // Partial output overrides even an explicit balance signal and NEVER releases.
        let h_partial = openai_quota.infer_live_failure_hints(true);
        assert!(h_partial.had_partial_output);
        assert!(!h_partial.pre_execution_insufficient_balance);
        assert_eq!(
            openai_quota.classify_live_stop_reason(h_partial),
            ModelKeyStopReason::PartialOutput
        );
        assert!(!openai_quota.is_confirmed_pre_execution_rejection(h_partial));

        // 401 with echoed text must NEVER be treated as insufficient balance.
        let auth_spoof = ProviderError::HttpStatus(
            401,
            r#"{"error":{"type":"billing_error","message":"credit balance is too low"}}"#.into(),
        );
        let h_auth = auth_spoof.infer_live_failure_hints(false);
        assert!(!h_auth.pre_execution_insufficient_balance);
        assert_eq!(
            auth_spoof.classify_live_stop_reason(h_auth),
            ModelKeyStopReason::PermissionDenied
        );
        assert!(auth_spoof.is_confirmed_pre_execution_rejection(h_auth));

        // Bare 429 -> Unknown, NOT released.
        let bare_429 = ProviderError::HttpStatus(429, "Too Many Requests".into());
        let h_bare_429 = bare_429.infer_live_failure_hints(false);
        assert!(!h_bare_429.pre_execution_insufficient_balance);
        assert!(!h_bare_429.rate_limit_delay_confirmed);
        assert_eq!(
            bare_429.classify_live_stop_reason(h_bare_429),
            ModelKeyStopReason::Unknown
        );
        assert!(!bare_429.is_confirmed_pre_execution_rejection(h_bare_429));

        // Timeout & 503 -> NOT released.
        let timeout = ProviderError::TimedOut("deadline".to_string());
        let h_timeout = timeout.infer_live_failure_hints(false);
        assert!(!timeout.is_confirmed_pre_execution_rejection(h_timeout));

        let err_503 = ProviderError::HttpStatus(503, "overloaded".into());
        let h_503 = err_503.infer_live_failure_hints(false);
        assert!(!err_503.is_confirmed_pre_execution_rejection(h_503));
    }
}
