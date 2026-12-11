//! ADR-0162 증보 12 EV1 · EV2 ① · EV-T6 · EV-T12 (#6767) — the event door as protocol.

use momo_mcp::events::EVENT_WORK_WAITING;
use momo_mcp::{
    dispatch_with_view, EventsCall, HttpRequest, HttpResponse, ToolView, ViewOutcome,
    JSON_CONTENT_TYPE, LEGACY_PROTOCOL_VERSION, MODERN_PROTOCOL_VERSION,
};
use serde_json::{json, Value};

const ACCEPT: &str = "application/json, text/event-stream";

fn modern(method: &str, id: Value, extra: Value) -> Value {
    let mut params = json!({
        "_meta": {
            "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {}
        }
    });
    for (key, value) in extra.as_object().unwrap() {
        params
            .as_object_mut()
            .unwrap()
            .insert(key.clone(), value.clone());
    }
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
}

fn run(view: &ToolView, body: &Value, version: Option<&str>, method: Option<&str>) -> ViewOutcome {
    let bytes = serde_json::to_vec(body).unwrap();
    dispatch_with_view(
        HttpRequest {
            content_type: Some(JSON_CONTENT_TYPE),
            accept: Some(ACCEPT),
            protocol_version: version,
            mcp_method: method,
            mcp_name: None,
            body: &bytes,
        },
        view,
    )
}

fn response(outcome: ViewOutcome) -> HttpResponse {
    match outcome {
        ViewOutcome::Response(response) => response,
        other => panic!("expected a response, got {other:?}"),
    }
}

fn modern_call(view: &ToolView, method: &str, extra: Value) -> ViewOutcome {
    run(
        view,
        &modern(method, json!(7), extra),
        Some(MODERN_PROTOCOL_VERSION),
        Some(method),
    )
}

fn subscribe_params() -> Value {
    json!({
        "name": EVENT_WORK_WAITING,
        "arguments": {},
        "delivery": {"mode": "webhook", "url": "https://receiver.example.com/h", "secret": "whsec_abc"}
    })
}

/// The bytes an unknown method gets, for the same id and the same params.
fn unknown(view: &ToolView, extra: Value) -> HttpResponse {
    response(modern_call(view, "zzz/unknown", extra))
}

/// EV-T6 · EV2 ①: with the door closed, each event method — valid params, chooser
/// params, garbage params — is answered with the very bytes of an unknown method,
/// and `server/discover` names no `events` capability.
#[test]
fn ev_t6_a_closed_door_answers_like_an_unknown_method() {
    let closed = ToolView::empty();
    assert!(!closed.events_open());
    for method in ["events/list", "events/subscribe", "events/unsubscribe"] {
        for extra in [
            json!({}),
            subscribe_params(),
            json!({"name": "other", "arguments": {"channel": "x"}}),
            json!({"cursor": 5}),
        ] {
            let answered = response(modern_call(&closed, method, extra.clone()));
            let baseline = unknown(&closed, extra);
            assert_eq!(answered, baseline, "{method}");
            assert_eq!(answered.status, 400);
        }
    }
    let discover = response(modern_call(&closed, "server/discover", json!({})));
    let body: Value = serde_json::from_slice(discover.body.as_deref().unwrap()).unwrap();
    assert_eq!(
        body["result"]["capabilities"],
        json!({"tools": {"listChanged": false}})
    );
}

/// The legacy era never opens the door, even for an open view.
#[test]
fn the_legacy_era_has_no_event_methods_even_when_open() {
    let open = ToolView::empty().with_events(true);
    for method in ["events/list", "events/subscribe"] {
        let body = json!({"jsonrpc": "2.0", "id": 3, "method": method, "params": {}});
        let answered = response(run(&open, &body, Some(LEGACY_PROTOCOL_VERSION), None));
        let baseline_body =
            json!({"jsonrpc": "2.0", "id": 3, "method": "zzz/unknown", "params": {}});
        let baseline = response(run(
            &open,
            &baseline_body,
            Some(LEGACY_PROTOCOL_VERSION),
            None,
        ));
        assert_eq!(answered, baseline, "{method}");
    }
}

/// Positive control: an open door advertises the capability, lists the one event
/// with an empty payload schema, and turns a valid subscribe into a call.
#[test]
fn an_open_door_advertises_lists_and_admits() {
    let open = ToolView::empty().with_events(true);
    let discover = response(modern_call(&open, "server/discover", json!({})));
    let body: Value = serde_json::from_slice(discover.body.as_deref().unwrap()).unwrap();
    assert_eq!(body["result"]["capabilities"]["events"], json!({}));

    let list = response(modern_call(&open, "events/list", json!({})));
    assert_eq!(list.status, 200);
    let body: Value = serde_json::from_slice(list.body.as_deref().unwrap()).unwrap();
    let events = body["result"]["events"].as_array().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["name"], EVENT_WORK_WAITING);
    assert_eq!(
        events[0]["payloadSchema"],
        json!({"type": "object", "properties": {}, "additionalProperties": false})
    );

    match modern_call(&open, "events/subscribe", subscribe_params()) {
        ViewOutcome::Events(EventsCall::Subscribe { id, url, secret }) => {
            assert_eq!(id, json!(7));
            assert_eq!(url, "https://receiver.example.com/h");
            assert_eq!(secret, "whsec_abc");
        }
        other => panic!("expected a subscribe call, got {other:?}"),
    }
    match modern_call(
        &open,
        "events/unsubscribe",
        json!({"name": EVENT_WORK_WAITING, "delivery": {"mode": "webhook", "url": "https://receiver.example.com/h"}}),
    ) {
        ViewOutcome::Events(EventsCall::Unsubscribe { url, .. }) => {
            assert_eq!(url, "https://receiver.example.com/h")
        }
        other => panic!("expected an unsubscribe call, got {other:?}"),
    }
}

/// EV-T12: a chooser argument, an unknown key, an unknown event, another mode, an
/// oversized url or secret — one closed refusal, and no call.
#[test]
fn ev_t12_subscribe_refuses_every_argument_outside_the_grammar() {
    let open = ToolView::empty().with_events(true);
    let delivery =
        json!({"mode": "webhook", "url": "https://receiver.example.com/h", "secret": "whsec_abc"});
    let cases = [
        json!({"name": EVENT_WORK_WAITING, "arguments": {"channel": "c1"}, "delivery": delivery}),
        json!({"name": EVENT_WORK_WAITING, "arguments": {"person": "p"}, "delivery": delivery}),
        json!({"name": EVENT_WORK_WAITING, "delivery": delivery, "extra": 1}),
        json!({"name": "oort.other", "delivery": delivery}),
        json!({"name": EVENT_WORK_WAITING}),
        json!({"name": EVENT_WORK_WAITING, "delivery": {"mode": "poll", "url": "https://receiver.example.com/h", "secret": "whsec_abc"}}),
        json!({"name": EVENT_WORK_WAITING, "delivery": {"url": "https://receiver.example.com/h", "secret": "whsec_abc", "headers": {}}}),
        json!({"name": EVENT_WORK_WAITING, "delivery": {"url": format!("https://receiver.example.com/{}", "a".repeat(2100)), "secret": "whsec_abc"}}),
        json!({"name": EVENT_WORK_WAITING, "delivery": {"url": "https://receiver.example.com/h", "secret": "s".repeat(200)}}),
    ];
    for params in cases {
        let answered = response(modern_call(&open, "events/subscribe", params.clone()));
        assert_eq!(answered.status, 400, "{params}");
        let body: Value = serde_json::from_slice(answered.body.as_deref().unwrap()).unwrap();
        assert_eq!(body["error"]["code"], json!(-32602), "{params}");
    }
}

/// The shared `dispatch_with_tools` (also the human door) never becomes an event call.
#[test]
fn the_tool_dispatcher_never_emits_an_event_call() {
    let open = ToolView::empty().with_events(true);
    let bytes =
        serde_json::to_vec(&modern("events/subscribe", json!(9), subscribe_params())).unwrap();
    let outcome = momo_mcp::dispatch_with_tools(
        HttpRequest {
            content_type: Some(JSON_CONTENT_TYPE),
            accept: Some(ACCEPT),
            protocol_version: Some(MODERN_PROTOCOL_VERSION),
            mcp_method: Some("events/subscribe"),
            mcp_name: None,
            body: &bytes,
        },
        &open,
    );
    match outcome {
        momo_mcp::Outcome::Response(response) => assert_eq!(response.status, 400),
        momo_mcp::Outcome::Tool(call) => panic!("ran {}", call.tool.name),
    }
}
