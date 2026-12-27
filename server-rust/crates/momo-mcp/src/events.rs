//! ADR-0162 증보 12 EV1 (#6767, #8092) — the event methods of the Agent Port, as pure
//! protocol: the capability, `events/list`'s one entry, and the closed parameter
//! grammar of `events/subscribe` · `events/unsubscribe`. Both protocol eras run the same
//! functions; an era shapes the envelope and nothing else.
//!
//! Field names follow the two documents this door has to satisfy: the OpenAI MCP Events page
//! and the MCP Events extension (SEP-3415). Both carry `name` · `arguments` · `delivery`
//! {`mode` · `url` · `secret`} · `cursor`, and answer `id` · `refreshBefore`; the extension
//! also puts `ttlMs` and `maxAgeMs` directly under `params`. This crate reaches no data: a
//! valid subscribe/unsubscribe becomes an [`EventsCall`] for the adapter to run.

use serde_json::{Map, Value};

use crate::ToolEra;

/// The one event (EV1, [제안 이름]). `momo_webhook::agent_events::EVENT_NAME` is the
/// same string; a server test pins the two together.
pub const EVENT_WORK_WAITING: &str = "oort.work_waiting";
/// Where SEP-3415 looks for the capability: `capabilities.extensions[EXTENSION_ID]`. The OpenAI
/// page reads `capabilities.events` instead, so a `server/discover` carries both.
pub const EXTENSION_ID: &str = "io.modelcontextprotocol/events";
/// Bounds of the host-supplied strings (EV-T12).
pub const MAX_EVENT_URL_BYTES: usize = 2_048;
pub const MAX_EVENT_SECRET_CHARS: usize = 128;
const MAX_CURSOR_CHARS: usize = 256;

/// A validated event method the adapter must execute.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EventsCall {
    Subscribe {
        id: Value,
        era: ToolEra,
        url: String,
        secret: String,
        /// The lifetime the host asked for (`ttlMs`). `None` when it named none, and also when it
        /// asked for no expiry (`null`): this server grants neither more than its own lifetime.
        ttl_ms: Option<u64>,
    },
    Unsubscribe {
        id: Value,
        era: ToolEra,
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

/// Is this one of the two methods that act on one event, and so may mirror `params.name` in
/// `Mcp-Name` (SEP-3415, Streamable HTTP)? `events/list` names no event.
pub(crate) fn names_one_event(method: &str) -> bool {
    matches!(method, "events/subscribe" | "events/unsubscribe")
}

/// The `events` entry of `capabilities`, and the extension's settings object.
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

/// A JSON number with a whole value of zero or more. An integer too large for `u64` saturates
/// (it is a length somebody asked for, and the grant is capped anyway).
fn whole_number(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| {
        value
            .as_f64()
            .filter(|number| *number >= 0.0 && number.fract() == 0.0)
            .map(|number| number as u64)
    })
}

/// `ttlMs`: absent (this server's lifetime), `null` (no expiry asked) or a whole number of at least
/// one. The outer `None` is a wrong shape.
fn requested_ttl(value: Option<&Value>) -> Option<Option<u64>> {
    match value {
        None | Some(Value::Null) => Some(None),
        Some(value) => whole_number(value).filter(|ms| *ms >= 1).map(Some),
    }
}

/// `maxAgeMs` bounds a replay and this event has none (its `cursor` is always `null`), so a
/// well-formed value is accepted and changes nothing, as SEP-3415 says.
fn valid_max_age(value: Option<&Value>) -> bool {
    value.is_none_or(|value| whole_number(value).is_some())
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
/// a bounded url and secret, and the lifetime the host would like. Anything else (a chooser
/// argument, an unknown key, an unknown event, an oversized value) is `None` — one closed refusal.
pub fn parse_subscribe(id: Value, era: ToolEra, params: &Map<String, Value>) -> Option<EventsCall> {
    if !only_keys(
        params,
        &[
            "_meta",
            "name",
            "arguments",
            "delivery",
            "cursor",
            "maxAgeMs",
            "ttlMs",
        ],
    ) || !the_event(params)
        || !valid_cursor(params.get("cursor"))
        || !valid_max_age(params.get("maxAgeMs"))
    {
        return None;
    }
    let ttl_ms = requested_ttl(params.get("ttlMs"))?;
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
    Some(EventsCall::Subscribe {
        id,
        era,
        url,
        secret,
        ttl_ms,
    })
}

/// `events/unsubscribe`: the same event and delivery address, no secret.
pub fn parse_unsubscribe(
    id: Value,
    era: ToolEra,
    params: &Map<String, Value>,
) -> Option<EventsCall> {
    if !only_keys(params, &["_meta", "name", "arguments", "delivery"]) || !the_event(params) {
        return None;
    }
    let delivery = params.get("delivery")?.as_object()?;
    if !only_keys(delivery, &["mode", "url"]) {
        return None;
    }
    let url = delivery_url(delivery)?;
    Some(EventsCall::Unsubscribe { id, era, url })
}
