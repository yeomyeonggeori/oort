//! Companies that answer as told (#8099): one loopback server that stands where api.anthropic.com and the others would, and
//! tells its callers apart by the key they show. The wires are the worker's own; only the socket leads here.

#![allow(dead_code)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::Response;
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

pub const CLAUDE: &str = "https://api.anthropic.com/v1";
pub const OPENAI: &str = "https://api.openai.com/v1";
pub const OPENROUTER: &str = "https://openrouter.ai/api/v1";

/// What a company does with one request.
#[derive(Clone)]
pub enum Does {
    Says(String),
    /// The status, the body as the company writes it, and `retry-after`.
    Refuses(u16, Value, Option<u64>),
    /// It writes this much, and the line goes dead.
    BreaksAfter(&'static str),
    /// It looks something up, and the line goes dead before a word.
    BreaksAfterASearch,
    /// 200, what it has read, and then that it is overloaded.
    OverloadedInside,
    /// 200, and at once that it is overloaded.
    OverloadedAtOnce,
    /// Nothing, for as long as anybody waits.
    Silence,
}

/// One request: the name of the key it came with, the model it asked for, and all of it.
#[derive(Clone, Debug)]
pub struct Asked {
    pub key: String,
    pub model: String,
    pub body: Value,
}

type Rule = Arc<dyn Fn(&Asked, usize) -> Does + Send + Sync>;

struct Room {
    keys: Vec<(String, String)>,
    rule: Rule,
    asked: Vec<Asked>,
}

pub struct Companies {
    url: String,
    room: Arc<Mutex<Room>>,
    door: tokio::task::JoinHandle<()>,
}

impl Drop for Companies {
    fn drop(&mut self) {
        self.door.abort();
    }
}

impl Companies {
    /// `rule` hears each request, and how many came on the same key before it.
    pub async fn open(rule: impl Fn(&Asked, usize) -> Does + Send + Sync + 'static) -> Companies {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let room = Arc::new(Mutex::new(Room {
            keys: Vec::new(),
            rule: Arc::new(rule),
            asked: Vec::new(),
        }));
        let app = Router::new()
            .route("/v1/{*path}", post(hears))
            .with_state(room.clone());
        let door = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Companies { url, room, door }
    }

    /// A key made up now, known here as `name`.
    pub fn key(&self, name: &str) -> String {
        let key = format!("team-{}", uuid::Uuid::new_v4().simple());
        let mut room = self.room.lock().unwrap();
        room.keys.push((name.to_string(), key.clone()));
        key
    }

    pub fn keys(&self) -> Vec<String> {
        let room = self.room.lock().unwrap();
        room.keys.iter().map(|(_, key)| key.clone()).collect()
    }

    pub fn now(&self, rule: impl Fn(&Asked, usize) -> Does + Send + Sync + 'static) {
        self.room.lock().unwrap().rule = Arc::new(rule);
    }

    /// Who was asked for what, in order, and forgotten with it.
    pub fn take(&self) -> Vec<(String, String)> {
        std::mem::take(&mut self.room.lock().unwrap().asked)
            .into_iter()
            .map(|asked| (asked.key, asked.model))
            .collect()
    }

    pub fn bodies(&self) -> Vec<Asked> {
        self.room.lock().unwrap().asked.clone()
    }

    pub fn provider(&self, whole_call: Duration) -> Arc<dyn ChatProvider> {
        let client = reqwest::Client::builder()
            .timeout(whole_call)
            .build()
            .unwrap();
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

struct Detour {
    wire: Arc<dyn ChatProvider>,
    to: String,
}

impl Detour {
    fn around(&self, endpoint: &ProviderEndpoint) -> ProviderEndpoint {
        ProviderEndpoint {
            base_url: format!("{}/v1", self.to),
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

fn event(data: Value) -> String {
    format!(
        "event: {}\ndata: {data}\n\n",
        data["type"].as_str().unwrap_or_default()
    )
}

fn opening(model: &str) -> String {
    event(
        json!({"type": "message_start", "message": {"id": "msg", "type": "message", "role": "assistant",
        "model": model, "content": [], "usage": {"input_tokens": 9, "output_tokens": 1}}}),
    )
}

fn words(text: &str) -> String {
    event(
        json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
    ) + &event(json!({"type": "content_block_delta", "index": 0,
                        "delta": {"type": "text_delta", "text": text}}))
}

async fn hears(
    State(room): State<Arc<Mutex<Room>>>,
    Path(path): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let claude = path == "messages";
    let header = |name: &str| {
        let value = headers.get(name).and_then(|value| value.to_str().ok());
        value.unwrap_or_default().to_string()
    };
    let shown = match claude {
        true => header("x-api-key"),
        false => header("authorization").replace("Bearer ", ""),
    };
    let does = {
        let mut room = room.lock().unwrap();
        let known = room.keys.iter().find(|(_, key)| *key == shown);
        let asked = Asked {
            key: known.map_or("a stranger", |(name, _)| name).to_string(),
            model: body["model"].as_str().unwrap_or_default().to_string(),
            body,
        };
        let before = room.asked.iter().filter(|one| one.key == asked.key).count();
        room.asked.push(asked.clone());
        (room.rule)(&asked, before)
    };
    let model = {
        let room = room.lock().unwrap();
        room.asked.last().unwrap().model.clone()
    };
    let stream = |parts: Vec<String>, dies: bool| {
        let parts = futures::stream::iter(parts).then(|part| async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            Ok::<_, std::io::Error>(part)
        });
        // what was written has to be there before the line is gone
        let end = futures::stream::iter(dies.then_some(())).then(|()| async {
            tokio::time::sleep(Duration::from_millis(150)).await;
            Err(std::io::Error::other("gone"))
        });
        Response::builder()
            .header("content-type", "text/event-stream")
            .body(Body::from_stream(parts.chain(end)))
            .unwrap()
    };
    match does {
        Does::Says(text) if claude => stream(
            vec![
                opening(&model),
                words(&text),
                event(
                    json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"},
                             "usage": {"output_tokens": 7}}),
                ),
                event(json!({"type": "message_stop"})),
            ],
            false,
        ),
        Does::Says(text) => Response::builder()
            .header("content-type", "application/json")
            .body(Body::from(
                json!({"model": model, "usage": {"prompt_tokens": 9, "completion_tokens": 7},
                       "choices": [{"index": 0, "finish_reason": "stop",
                                    "message": {"role": "assistant", "content": text}}]})
                .to_string(),
            ))
            .unwrap(),
        Does::Refuses(status, mut body, after) => {
            // Some say the key back, far enough along that whoever cuts the words cuts the key.
            if let Some(words) = body.pointer_mut("/error/message") {
                let held = words.as_str().unwrap_or_default().to_string();
                *words = json!(format!("{held}<"));
                // 300 characters are kept, and that is twenty of the key's.
                let at = body.to_string().find('<').unwrap_or_default();
                let room = " ".repeat(280usize.saturating_sub(at).max(1));
                body["error"]["message"] = json!(format!("{held}{room}{shown}"));
            }
            let mut answer = Response::builder()
                .status(status)
                .header("content-type", "application/json");
            if let Some(after) = after {
                answer = answer.header("retry-after", after.to_string());
            }
            answer.body(Body::from(body.to_string())).unwrap()
        }
        Does::BreaksAfter(text) => stream(vec![opening(&model), words(text)], true),
        Does::BreaksAfterASearch => stream(
            vec![
                opening(&model),
                event(
                    json!({"type": "content_block_start", "index": 0, "content_block": {
                    "type": "server_tool_use", "id": "srvtoolu_1", "name": "web_search", "input": {}}}),
                ),
            ],
            true,
        ),
        Does::OverloadedInside => stream(
            vec![
                opening(&model),
                event(
                    json!({"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}),
                ),
            ],
            false,
        ),
        Does::OverloadedAtOnce => stream(
            vec![event(
                json!({"type": "error", "error": {"type": "overloaded_error", "message": format!("Overloaded {shown}")}}),
            )],
            false,
        ),
        Does::Silence => {
            tokio::time::sleep(Duration::from_secs(600)).await;
            unreachable!("nobody waits this long")
        }
    }
}

/// An error as Anthropic writes one (<https://platform.claude.com/docs/en/api/errors>, read 2027-01-02).
pub fn claude_error(kind: &str, message: &str) -> Value {
    json!({"type": "error", "error": {"type": kind, "message": message}, "request_id": "req_1"})
}
