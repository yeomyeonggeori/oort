//! The Claude of December 2026, as its public reference describes it: enough of it to refuse what the real one
//! refuses (#8097). The older fakes of this crate answer whatever they are asked, and so nobody saw a made-up
//! model name go out, or a ceiling no thought fits under.
//!
//! | what is asked | what it answers | where that is written (read 2026-12-28) |
//! |---|---|---|
//! | a model it does not know | 404 `not_found_error` | `/api/errors` |
//! | a conversation that ends with the assistant (no prefill since 4.6) | 400 | `/api/errors` |
//! | `temperature` · `top_p` · `top_k` · a forced `tool_choice` · `thinking: disabled` | 400 | `/models/sonnet-5-6/migration-guide` |
//! | `output_config.effort`, of a model without it | 400 | `/build-with-claude/effort` |
//! | a web search of a version the model does not have | 400 | `/agents-and-tools/tool-use/web-search-tool` |
//! | a thought that does not fit under `max_tokens` | 200, no text, `stop_reason: max_tokens` | `/build-with-claude/thinking/reference/configuration` |
//! | something it will not go on with | 200, `stop_reason: refusal` | `/build-with-claude/refusals-and-fallback` |
//! | something it looks up | 200, `server_tool_use` · `web_search_tool_result` · text | the shape `src/anthropic.rs` is tested with |
//!
//! (The addresses go on from `https://platform.claude.com/docs/en`.) That a message may not be empty is on none
//! of these pages; the adapter has always gone by it. Every socket is the loopback: nothing here speaks to a
//! company, and what the real one does stays `runtime-unverified`.

// a test file takes the parts of this module it needs
#![allow(dead_code)]

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use futures::StreamExt;
use momo_agent_worker::anthropic::AnthropicMessagesProvider;
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, DeltaSink, ModelImage, OpenAiCompatProvider,
    ProviderEndpoint, ProviderError, WireRoutedProvider,
};
use momo_agent_worker::responses::OpenAiResponsesProvider;
use serde_json::{json, Value};

/// The address the worker knows the company by.
pub const OFFICIAL: &str = "https://api.anthropic.com/v1";
/// Opens the fake, and nothing else.
pub const KEY: &str = "sk-ant-conformance-8097-today-opens-the-fake-only";
/// What it costs to read any question.
pub const READ: i64 = 900;

/// name · thinks when nothing is said about it · takes `effort` · has the web searches of 2026
const MODELS: [(&str, bool, bool, bool); 11] = [
    ("claude-fable-5-2", true, true, true),
    ("claude-opus-5-6", true, true, true),
    ("claude-opus-5-5", true, true, true),
    ("claude-opus-4-8", false, true, true),
    ("claude-sonnet-5-6", true, true, true),
    ("claude-sonnet-5-5", true, true, true),
    ("claude-sonnet-5", true, true, true),
    ("claude-sonnet-4-6", false, true, true),
    ("claude-haiku-5-5", true, true, true),
    ("claude-haiku-4-5", false, false, false),
    ("claude-sonnet-4-5", false, false, false),
];

pub fn names() -> impl Iterator<Item = &'static str> {
    MODELS.iter().map(|model| model.0)
}

pub enum Reply {
    Text(String),
    /// It searched the web once, on its own side, and says what it found.
    Found(String),
    /// It calls this tool with this.
    Call(&'static str, Value),
    /// It will not go on. This much it had written.
    Refusal(&'static str),
}

pub type Says = Arc<dyn Fn(&Value) -> Reply + Send + Sync>;

struct Mind {
    /// What one thought takes: at the effort nobody named, and at `low`.
    thought: (i64, i64),
    /// Tokens a second it thinks and writes at (a character is one). 0: everything at once.
    pace: u64,
    says: Says,
    calls: Vec<Value>,
    turned_away: Vec<String>,
    billed: i64,
}

pub struct ClaudeToday {
    url: String,
    /// How long the worker lets one whole call take (`PROVIDER_REQUEST_TIMEOUT_MS`, two minutes as it is shipped).
    pub whole_call: Duration,
    mind: Arc<Mutex<Mind>>,
    door: tokio::task::JoinHandle<()>,
}

impl Drop for ClaudeToday {
    fn drop(&mut self) {
        self.door.abort();
    }
}

impl ClaudeToday {
    pub async fn open(thought: (i64, i64), says: Says) -> ClaudeToday {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a port of the loopback");
        let url = format!("http://{}/v1", listener.local_addr().expect("its address"));
        let mind = Arc::new(Mutex::new(Mind {
            thought,
            pace: 0,
            says,
            calls: Vec::new(),
            turned_away: Vec::new(),
            billed: 0,
        }));
        let app = Router::new()
            .route("/v1/messages", post(messages))
            .with_state(mind.clone());
        let door = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        ClaudeToday {
            url,
            whole_call: Duration::from_secs(120),
            mind,
            door,
        }
    }

    fn mind(&self) -> MutexGuard<'_, Mind> {
        self.mind.lock().expect("its mind")
    }

    /// Everything it was asked, in order.
    pub fn calls(&self) -> Vec<Value> {
        self.mind().calls.clone()
    }

    /// Why it sent a question back, in order. Empty: it took every one.
    pub fn turned_away(&self) -> Vec<String> {
        self.mind().turned_away.clone()
    }

    /// Every token it bills: what it read, what it thought and what it wrote, an answer that says nothing
    /// included.
    pub fn billed(&self) -> i64 {
        self.mind().billed
    }

    pub fn forget(&self) {
        let mut mind = self.mind();
        mind.calls.clear();
        mind.turned_away.clear();
        mind.billed = 0;
    }

    pub fn says(&self, says: Says) {
        self.mind().says = says;
    }

    /// From now on it takes its time.
    pub fn writes_at(&self, pace: u64) {
        self.mind().pace = pace;
    }

    /// The way the worker itself takes to a company — the choice of the wire and the wires — with the company's
    /// address leading here.
    pub fn provider(&self) -> Arc<dyn ChatProvider> {
        let client = reqwest::Client::builder()
            .timeout(self.whole_call)
            .build()
            .expect("a client");
        let here = |wire: Arc<dyn ChatProvider>| -> Arc<dyn ChatProvider> {
            Arc::new(Detour {
                wire,
                to: self.url.clone(),
            })
        };
        Arc::new(WireRoutedProvider::new(
            here(Arc::new(OpenAiCompatProvider::from_client(client.clone()))),
            here(Arc::new(OpenAiResponsesProvider::from_client(
                client.clone(),
            ))),
            here(Arc::new(AnthropicMessagesProvider::from_client(client))),
        ))
    }
}

/// One wire of the worker, sent to the fake where the company would be. Every method is handed on.
struct Detour {
    wire: Arc<dyn ChatProvider>,
    to: String,
}

impl Detour {
    fn around(&self, endpoint: &ProviderEndpoint) -> ProviderEndpoint {
        assert_eq!(
            endpoint.base_url, OFFICIAL,
            "nobody but the company is asked here"
        );
        ProviderEndpoint {
            base_url: self.to.clone(),
            ..endpoint.clone()
        }
    }
}

#[async_trait]
impl ChatProvider for Detour {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.wire.complete(&self.around(endpoint), request).await
    }

    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        self.wire
            .complete_streaming(&self.around(endpoint), request, sink)
            .await
    }

    async fn complete_with_images(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        images: &[ModelImage],
    ) -> Result<ChatCompletion, ProviderError> {
        self.wire
            .complete_with_images(&self.around(endpoint), request, images)
            .await
    }
}

/// Why it does not take this question: the status, the kind and the words.
fn turned_away(body: &Value) -> Option<(StatusCode, &'static str, String)> {
    let no = |why: &str| {
        Some((
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            why.to_string(),
        ))
    };
    let name = body["model"].as_str().unwrap_or_default();
    let Some((_, _, effort, filters)) = MODELS.iter().find(|model| model.0 == name) else {
        return Some((
            StatusCode::NOT_FOUND,
            "not_found_error",
            format!("model: {name}"),
        ));
    };
    if body["max_tokens"].as_i64().unwrap_or_default() < 1 {
        return no("max_tokens: Field required");
    }
    for knob in ["temperature", "top_p", "top_k"] {
        if body.get(knob).is_some() {
            return no(&format!("{knob}: not supported by this model"));
        }
    }
    if matches!(body["tool_choice"]["type"].as_str(), Some("any" | "tool")) {
        return no("tool_choice: a forced tool is not supported by this model");
    }
    if body["thinking"]["type"] == "disabled" {
        return no("thinking: this model does not support disabling thinking");
    }
    if body.get("output_config").is_some() && !effort {
        return no("This model does not support the effort parameter.");
    }
    for tool in body["tools"].as_array().into_iter().flatten() {
        let Some(kind) = tool["type"].as_str() else {
            continue;
        };
        let known = match kind {
            "custom" | "web_search_20250305" => true,
            "web_search_20260209" | "web_search_20260318" => *filters,
            _ => false,
        };
        if !known {
            return no(&format!("tools: '{kind}' is not a tool of {name}"));
        }
    }
    let messages = body["messages"].as_array().cloned().unwrap_or_default();
    for message in &messages {
        let empty = match &message["content"] {
            Value::String(text) => text.trim().is_empty(),
            Value::Array(blocks) => blocks.is_empty(),
            _ => true,
        };
        if empty {
            return no("messages: all messages must have non-empty content");
        }
    }
    match (messages.first(), messages.last()) {
        (Some(first), _) if first["role"] != "user" => {
            no("messages: the first message must use the user role")
        }
        (_, Some(last)) if last["role"] == "assistant" => no(
            "This model does not support assistant message prefill. The conversation must end with a user message.",
        ),
        (None, _) => no("messages: at least one message is required"),
        _ => None,
    }
}

/// The message it answers with. One character of what it says is one token.
fn answer(mind: &Mind, body: &Value) -> Value {
    let name = body["model"].as_str().unwrap_or_default();
    let thinks = MODELS.iter().any(|model| model.0 == name && model.1);
    let ceiling = body["max_tokens"].as_i64().unwrap_or_default();
    let thought = match body["output_config"]["effort"].as_str() {
        _ if !thinks => 0,
        Some("low") => mind.thought.1,
        _ => mind.thought.0,
    };
    let mut content = Vec::new();
    if thought > 0 {
        content.push(json!({"type": "thinking", "thinking": "", "signature": "c2lnbmVk"}));
    }
    let mut stop = json!({"stop_reason": "end_turn"});
    let mut spent = thought;
    let mut searches = 0;
    if thought > 0 && thought >= ceiling {
        // it was still thinking when the ceiling came
        spent = ceiling;
        stop = json!({"stop_reason": "max_tokens"});
    } else {
        match (mind.says)(body) {
            Reply::Text(text) => {
                let said: String = text.chars().take((ceiling - thought) as usize).collect();
                spent += said.chars().count() as i64;
                if said.len() < text.len() {
                    stop = json!({"stop_reason": "max_tokens"});
                }
                content.push(json!({"type": "text", "text": said}));
            }
            Reply::Found(text) => {
                spent += text.chars().count() as i64;
                searches = 1;
                content.extend([
                    json!({"type": "server_tool_use", "id": "srvtoolu_today", "name": "web_search",
                           "input": {"query": "today"}}),
                    json!({"type": "web_search_tool_result", "tool_use_id": "srvtoolu_today", "content": [
                        {"type": "web_search_result", "url": "https://example.com/today", "title": "today",
                         "encrypted_content": "c2VhbGVk", "page_age": null}]}),
                    json!({"type": "text", "text": text}),
                ]);
            }
            Reply::Call(tool, input) => {
                spent += 40;
                stop = json!({"stop_reason": "tool_use"});
                content.push(
                    json!({"type": "tool_use", "id": "toolu_today", "name": tool,
                                    "input": input}),
                );
            }
            Reply::Refusal(written) => {
                spent += written.chars().count() as i64;
                stop = json!({"stop_reason": "refusal", "stop_details": {
                    "type": "refusal", "category": "cyber", "explanation": "It will not go on with this."}});
                if !written.is_empty() {
                    content.push(json!({"type": "text", "text": written}));
                }
            }
        }
    }
    let mut message = json!({
        "id": "msg_today", "type": "message", "role": "assistant", "model": name, "content": content,
        "stop_reason": stop["stop_reason"], "stop_details": stop["stop_details"],
        "usage": {"input_tokens": READ, "output_tokens": spent,
                  "output_tokens_details": {"thinking_tokens": thought.min(ceiling)}},
    });
    if searches > 0 {
        message["usage"]["server_tool_use"] = json!({"web_search_requests": searches});
    }
    message
}

/// A message as its events, each part after the time it took: what it wrote, and last of all how it ended.
fn events(message: &Value, pace: u64) -> Vec<(Duration, String)> {
    let event = |name: &str, data: Value| format!("event: {name}\ndata: {data}\n\n");
    let takes = |tokens: u64| match pace {
        0 => Duration::ZERO,
        pace => Duration::from_millis(tokens * 1_000 / pace),
    };
    let (mut parts, mut wait) = (Vec::new(), Duration::ZERO);
    let mut written = event(
        "message_start",
        json!({"type": "message_start", "message": {
            "id": message["id"], "type": "message", "role": "assistant", "model": message["model"],
            "content": [], "usage": {"input_tokens": READ, "output_tokens": 1}}}),
    );
    for (index, block) in message["content"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let (empty, deltas) = match block["type"].as_str() {
            Some("text") => {
                let text: Vec<char> = block["text"].as_str().unwrap_or("").chars().collect();
                // twenty slices a second
                let slice = match pace {
                    0 => text.len().max(1),
                    pace => (pace / 20).max(1) as usize,
                };
                let slices = text.chunks(slice).map(|slice| {
                    let text: String = slice.iter().collect();
                    let delta = json!({"type": "text_delta", "text": text});
                    (takes(slice.len() as u64), delta)
                });
                (json!({"type": "text", "text": ""}), slices.collect())
            }
            Some("tool_use" | "server_tool_use") => (
                json!({"type": block["type"], "id": block["id"], "name": block["name"], "input": {}}),
                vec![(
                    Duration::ZERO,
                    json!({"type": "input_json_delta", "partial_json": block["input"].to_string()}),
                )],
            ),
            // comes whole, with no delta
            Some("web_search_tool_result") => (block.clone(), Vec::new()),
            _ => {
                let thought = &message["usage"]["output_tokens_details"]["thinking_tokens"];
                (
                    json!({"type": "thinking", "thinking": "", "signature": ""}),
                    vec![(
                        takes(thought.as_u64().unwrap_or(0)),
                        json!({"type": "signature_delta", "signature": block["signature"]}),
                    )],
                )
            }
        };
        written += &event(
            "content_block_start",
            json!({"type": "content_block_start", "index": index, "content_block": empty}),
        );
        for (time, delta) in deltas {
            if !time.is_zero() {
                parts.push((wait, std::mem::take(&mut written)));
                wait = time;
            }
            written += &event(
                "content_block_delta",
                json!({"type": "content_block_delta", "index": index, "delta": delta}),
            );
        }
        written += &event(
            "content_block_stop",
            json!({"type": "content_block_stop", "index": index}),
        );
    }
    let mut usage = message["usage"].clone();
    usage
        .as_object_mut()
        .map(|usage| usage.remove("input_tokens"));
    let ended = event(
        "message_delta",
        json!({"type": "message_delta",
               "delta": {"stop_reason": message["stop_reason"], "stop_details": message["stop_details"]},
               "usage": usage}),
    ) + &event("message_stop", json!({"type": "message_stop"}));
    parts.push((wait, written));
    // What was written before a refusal has been read by then: the end comes a while after it.
    let pause = match message["stop_reason"] == "refusal" {
        true => Duration::from_millis(1_500),
        false => Duration::ZERO,
    };
    parts.push((pause, ended));
    parts
}

async fn messages(
    State(mind): State<Arc<Mutex<Mind>>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let error = |status: StatusCode, kind: &str, why: &str| {
        let said = json!({"type": "error", "error": {"type": kind, "message": why}});
        (status, Json(said)).into_response()
    };
    if headers.get("x-api-key").and_then(|key| key.to_str().ok()) != Some(KEY) {
        return error(
            StatusCode::UNAUTHORIZED,
            "authentication_error",
            "invalid x-api-key",
        );
    }
    let (message, pace) = {
        let mut mind = mind.lock().expect("its mind");
        mind.calls.push(body.clone());
        if let Some((status, kind, why)) = turned_away(&body) {
            mind.turned_away.push(why.clone());
            return error(status, kind, &why);
        }
        let message = answer(&mind, &body);
        mind.billed += READ
            + message["usage"]["output_tokens"]
                .as_i64()
                .unwrap_or_default();
        (message, mind.pace)
    };
    if body["stream"] != true {
        return Json(message).into_response();
    }
    let parts = futures::stream::iter(events(&message, pace)).then(|(wait, part)| async move {
        tokio::time::sleep(wait).await;
        Ok::<_, std::convert::Infallible>(part)
    });
    Response::builder()
        .header("content-type", "text/event-stream")
        .body(Body::from_stream(parts))
        .expect("a stream")
}
