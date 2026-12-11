//! ADR-0162 증보 12 EV1 (#6767) — the event methods of the Agent Port, as pure
//! protocol: the capability, `events/list`'s one entry, and the closed parameter
//! grammar of `events/subscribe` · `events/unsubscribe`.
//!
//! Field names follow the MCP Events page (`name` · `arguments` · `delivery`
//! {`mode` · `url` · `secret`} · `cursor`; result `id` · `refreshBefore`). This
//! crate reaches no data: a valid subscribe/unsubscribe becomes an [`EventsCall`]
//! for the adapter to run.

use serde_json::{Map, Value};

/// The one event (EV1, [제안 이름]). `momo_webhook::agent_events::EVENT_NAME` is the
/// same string; a server test pins the two together.
pub const EVENT_WORK_WAITING: &str = "oort.work_waiting";
/// Bounds of the host-supplied strings (EV-T12).
pub const MAX_EVENT_URL_BYTES: usize = 2_048;
pub const MAX_EVENT_SECRET_CHARS: usize = 128;
const MAX_CURSOR_CHARS: usize = 256;

/// A validated event method the adapter must execute.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EventsCall {
    Subscribe {
        id: Value,
        url: String,
        secret: String,
    },
    Unsubscribe {
        id: Value,
        url: String,
    },
}

impl EventsCall {
    pub fn id(&self) -> &Value {
        match self {
            EventsCall::Subscribe { id, .. } | EventsCall::Unsubscribe { id, .. } => id,
        }
    }
}

/// The `events` entry of `capabilities`.
pub fn capability() -> Value {
    serde_json::json!({})
}

/// `events/list`'s single entry: no subscription arguments, an empty payload.
pub fn listing() -> Value {
    serde_json::json!([{
        "name": EVENT_WORK_WAITING,
        "description": "Delegated work or a run notice is waiting in this connection's inbox. The event carries no content; read the inbox with oort_inbox_read.",
        "delivery": ["webhook"],
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
        "payloadSchema": {"type": "object", "properties": {}, "additionalProperties": false}
    }])
}

fn only_keys(object: &Map<String, Value>, allowed: &[&str]) -> bool {
    object.keys().all(|key| allowed.contains(&key.as_str()))
}

fn empty_arguments(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => true,
        Some(Value::Object(object)) => object.is_empty(),
        _ => false,
    }
}

fn valid_cursor(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => true,
        Some(Value::String(cursor)) => cursor.chars().count() <= MAX_CURSOR_CHARS,
        _ => false,
    }
}

/// `events/list` params: `_meta` and an optional `cursor` only.
pub fn valid_list_params(params: &Map<String, Value>) -> bool {
    only_keys(params, &["_meta", "cursor"]) && valid_cursor(params.get("cursor"))
}

fn delivery_url(delivery: &Map<String, Value>) -> Option<String> {
    match delivery.get("mode") {
        None => {}
        Some(Value::String(mode)) if mode == "webhook" => {}
        _ => return None,
    }
    match delivery.get("url") {
        Some(Value::String(url)) if !url.is_empty() && url.len() <= MAX_EVENT_URL_BYTES => {
            Some(url.clone())
        }
        _ => None,
    }
}

fn the_event(params: &Map<String, Value>) -> bool {
    params.get("name").and_then(Value::as_str) == Some(EVENT_WORK_WAITING)
        && empty_arguments(params.get("arguments"))
}

/// `events/subscribe`: the one event name, no arguments, a webhook delivery with
/// a bounded url and secret. Anything else (a chooser argument, an unknown key, an
/// unknown event, an oversized value) is `None` — one closed refusal.
pub fn parse_subscribe(id: Value, params: &Map<String, Value>) -> Option<EventsCall> {
    if !only_keys(
        params,
        &["_meta", "name", "arguments", "delivery", "cursor"],
    ) || !the_event(params)
        || !valid_cursor(params.get("cursor"))
    {
        return None;
    }
    let delivery = params.get("delivery")?.as_object()?;
    if !only_keys(delivery, &["mode", "url", "secret"]) {
        return None;
    }
    let url = delivery_url(delivery)?;
    let secret = match delivery.get("secret") {
        Some(Value::String(secret))
            if !secret.is_empty() && secret.chars().count() <= MAX_EVENT_SECRET_CHARS =>
        {
            secret.clone()
        }
        _ => return None,
    };
    Some(EventsCall::Subscribe { id, url, secret })
}

/// `events/unsubscribe`: the same event and delivery address, no secret.
pub fn parse_unsubscribe(id: Value, params: &Map<String, Value>) -> Option<EventsCall> {
    if !only_keys(params, &["_meta", "name", "arguments", "delivery"]) || !the_event(params) {
        return None;
    }
    let delivery = params.get("delivery")?.as_object()?;
    if !only_keys(delivery, &["mode", "url"]) {
        return None;
    }
    let url = delivery_url(delivery)?;
    Some(EventsCall::Unsubscribe { id, url })
}
