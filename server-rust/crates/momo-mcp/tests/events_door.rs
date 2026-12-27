//! ADR-0162 증보 12 EV1 · EV2 ① · EV4 · EV-T6 · EV-T12 · EV-T14 ~ EV-T18 (#6767, #8092) — the
//! event door as protocol, on both eras.

use momo_mcp::events::{EVENT_WORK_WAITING, EXTENSION_ID};
use momo_mcp::{
    dispatch_with_view, events_success, tool_success, EventsCall, HttpRequest, HttpResponse,
    Outcome, ToolCapability, ToolEra, ToolView, ViewOutcome, ERR_VERSION_MISMATCH,
    JSON_CONTENT_TYPE, LEGACY_PROTOCOL_VERSION, MODERN_PROTOCOL_VERSION, REFUSAL_REASONS,
};
use serde_json::{json, Value};

const ACCEPT: &str = "application/json, text/event-stream";
const ERAS: [ToolEra; 2] = [ToolEra::Modern, ToolEra::Legacy];
const EVENT_METHODS: [&str; 3] = ["events/list", "events/subscribe", "events/unsubscribe"];
const URL: &str = "https://receiver.example.com/h";

fn open() -> ToolView {
    ToolView::empty().with_events(true)
}

/// One request as each era sends it. Modern: the version in the header and in `_meta`, the method
/// mirrored in `Mcp-Method`. Legacy: the version header alone.
fn request_bytes(era: ToolEra, method: &str, params: Value) -> Vec<u8> {
    let mut params = params;
    if era == ToolEra::Modern {
        params["_meta"] = json!({
            "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {}
        });
    }
    serde_json::to_vec(&json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params}))
        .unwrap()
}

fn http<'a>(
    era: ToolEra,
    method: &'a str,
    name: Option<&'a str>,
    body: &'a [u8],
) -> HttpRequest<'a> {
    HttpRequest {
        content_type: Some(JSON_CONTENT_TYPE),
        accept: Some(ACCEPT),
        protocol_version: Some(match era {
            ToolEra::Modern => MODERN_PROTOCOL_VERSION,
            ToolEra::Legacy => LEGACY_PROTOCOL_VERSION,
        }),
        mcp_method: (era == ToolEra::Modern).then_some(method),
        mcp_name: name,
        body,
    }
}

fn call_named(
    view: &ToolView,
    era: ToolEra,
    method: &str,
    name: Option<&str>,
    params: Value,
) -> ViewOutcome {
    let bytes = request_bytes(era, method, params);
    dispatch_with_view(http(era, method, name, &bytes), view)
}

fn call(view: &ToolView, era: ToolEra, method: &str, params: Value) -> ViewOutcome {
    call_named(view, era, method, None, params)
}

fn response(outcome: ViewOutcome) -> HttpResponse {
    match outcome {
        ViewOutcome::Response(response) => response,
        other => panic!("expected a response, got {other:?}"),
    }
}

fn body(response: &HttpResponse) -> Value {
    serde_json::from_slice(response.body.as_deref().unwrap()).unwrap()
}

/// The first answer of each era: what the server says it can do.
fn capabilities(view: &ToolView, era: ToolEra) -> Value {
    let answered = match era {
        ToolEra::Modern => response(call(view, era, "server/discover", json!({}))),
        ToolEra::Legacy => response(call(
            view,
            era,
            "initialize",
            json!({"protocolVersion": LEGACY_PROTOCOL_VERSION, "capabilities": {},
                   "clientInfo": {"name": "fixture", "version": "1"}}),
        )),
    };
    assert_eq!(answered.status, 200);
    body(&answered)["result"]["capabilities"].clone()
}

fn delivery() -> Value {
    json!({"mode": "webhook", "url": URL, "secret": "whsec_abc"})
}

fn subscribe_params() -> Value {
    json!({"name": EVENT_WORK_WAITING, "arguments": {}, "delivery": delivery()})
}

fn with(mut params: Value, key: &str, value: Value) -> Value {
    params[key] = value;
    params
}

/// EV-T6 · EV-T14 · EV2 ①: with the door closed, on both eras, each event method — valid params,
/// chooser params, garbage params, with and without an `Mcp-Name` — is answered with the very bytes
/// of an unknown method, and neither first answer names the events capability.
#[test]
fn ev_t6_a_closed_door_answers_like_an_unknown_method() {
    let closed = ToolView::empty();
    assert!(!closed.events_open());
    for era in ERAS {
        for method in EVENT_METHODS {
            for name in [None, Some(EVENT_WORK_WAITING), Some("other")] {
                for params in [
                    json!({}),
                    subscribe_params(),
                    with(subscribe_params(), "ttlMs", json!(60_000)),
                    json!({"name": "other", "arguments": {"channel": "x"}}),
                    json!({"cursor": 5}),
                ] {
                    let answered = response(call_named(&closed, era, method, name, params.clone()));
                    let unknown = response(call_named(&closed, era, "zzz/unknown", name, params));
                    assert_eq!(answered, unknown, "{era:?} {method} {name:?}");
                    assert_eq!(answered.status, 400);
                }
            }
        }
        assert_eq!(
            capabilities(&closed, era),
            json!({"tools": {"listChanged": false}}),
            "{era:?}"
        );
    }
    let discover = body(&response(call(
        &closed,
        ToolEra::Modern,
        "server/discover",
        json!({}),
    )));
    assert!(
        discover["result"].get("supportedVersions").is_none(),
        "a caller without the door keeps the era it is on"
    );
}

/// EV-T14: an open door says so where each reader looks. ChatGPT reads `capabilities.events` on
/// either era; SEP-3415 reads `capabilities.extensions` on the modern era, the only one it exists on.
#[test]
fn ev_t14_an_open_door_is_advertised_in_both_places() {
    assert_eq!(
        capabilities(&open(), ToolEra::Modern),
        json!({"tools": {"listChanged": false}, "events": {}, "extensions": {EXTENSION_ID: {}}})
    );
    assert_eq!(
        capabilities(&open(), ToolEra::Legacy),
        json!({"tools": {"listChanged": false}, "events": {}})
    );
}

/// EV-T14: the three methods work the same on both eras: one event with an empty payload schema,
/// and a valid subscribe / unsubscribe becomes a call that remembers its era.
#[test]
fn ev_t14_both_eras_list_and_admit_through_one_path() {
    for era in ERAS {
        let list = response(call(&open(), era, "events/list", json!({})));
        assert_eq!(list.status, 200, "{era:?}");
        let events = body(&list)["result"]["events"].clone();
        assert_eq!(events.as_array().unwrap().len(), 1);
        assert_eq!(events[0]["name"], EVENT_WORK_WAITING);
        assert_eq!(events[0]["delivery"], json!(["webhook"]));
        assert_eq!(
            events[0]["payloadSchema"],
            json!({"type": "object", "properties": {}, "additionalProperties": false})
        );

        match call(&open(), era, "events/subscribe", subscribe_params()) {
            ViewOutcome::Events(EventsCall::Subscribe {
                id,
                era: seen,
                url,
                secret,
                ttl_ms,
            }) => {
                assert_eq!((id, seen), (json!(7), era));
                assert_eq!((url.as_str(), secret.as_str()), (URL, "whsec_abc"));
                assert_eq!(ttl_ms, None);
            }
            other => panic!("{era:?}: expected a subscribe call, got {other:?}"),
        }
        // OpenAI's unsubscribe example carries the mode; SEP-3415's carries the url alone.
        for delivery in [json!({"mode": "webhook", "url": URL}), json!({"url": URL})] {
            match call(
                &open(),
                era,
                "events/unsubscribe",
                json!({"name": EVENT_WORK_WAITING, "delivery": delivery}),
            ) {
                ViewOutcome::Events(EventsCall::Unsubscribe { era: seen, url, .. }) => {
                    assert_eq!((seen, url.as_str()), (era, URL));
                }
                other => panic!("{era:?}: expected an unsubscribe call, got {other:?}"),
            }
        }
    }
}

/// EV-T14: the shape ChatGPT's legacy leg was seen sending (public reports, 2026-12): the version
/// header alone, no `Mcp-Method`, no `_meta`, `cursor: null`. A legacy `events/list` may also leave
/// `params` out altogether.
#[test]
fn ev_t14_the_observed_chatgpt_legacy_shape_is_admitted() {
    let observed = with(subscribe_params(), "cursor", Value::Null);
    let bytes = serde_json::to_vec(
        &json!({"jsonrpc": "2.0", "id": 2, "method": "events/subscribe", "params": observed}),
    )
    .unwrap();
    assert!(matches!(
        dispatch_with_view(
            http(ToolEra::Legacy, "events/subscribe", None, &bytes),
            &open()
        ),
        ViewOutcome::Events(EventsCall::Subscribe { .. })
    ));
    let bytes =
        serde_json::to_vec(&json!({"jsonrpc": "2.0", "id": 3, "method": "events/list"})).unwrap();
    let list = response(dispatch_with_view(
        http(ToolEra::Legacy, "events/list", None, &bytes),
        &open(),
    ));
    assert_eq!(list.status, 200);
}

/// EV-T12: a chooser argument, an unknown key, an unknown event, another mode, an oversized url or
/// secret, a `_meta` that is no object — one closed refusal on both eras, and no call.
#[test]
fn ev_t12_subscribe_refuses_every_argument_outside_the_grammar() {
    let cases = [
        with(subscribe_params(), "arguments", json!({"channel": "c1"})),
        with(subscribe_params(), "arguments", json!({"person": "p"})),
        with(subscribe_params(), "extra", json!(1)),
        with(subscribe_params(), "name", json!("oort.other")),
        json!({"name": EVENT_WORK_WAITING}),
        with(
            subscribe_params(),
            "delivery",
            with(delivery(), "mode", json!("poll")),
        ),
        with(
            subscribe_params(),
            "delivery",
            with(delivery(), "headers", json!({})),
        ),
        // The lifetime belongs to `params`; inside `delivery` it is a key nobody documented.
        with(
            subscribe_params(),
            "delivery",
            with(delivery(), "ttlMs", json!(3_600_000)),
        ),
        with(
            subscribe_params(),
            "delivery",
            with(
                delivery(),
                "url",
                json!(format!("https://receiver.example.com/{}", "a".repeat(2100))),
            ),
        ),
        with(
            subscribe_params(),
            "delivery",
            with(delivery(), "secret", json!("s".repeat(200))),
        ),
    ];
    for era in ERAS {
        for params in &cases {
            let answered = response(call(&open(), era, "events/subscribe", params.clone()));
            assert_eq!(answered.status, 400, "{era:?} {params}");
            assert_eq!(body(&answered)["error"]["code"], json!(-32602), "{params}");
        }
    }
    let answered = response(call(
        &open(),
        ToolEra::Legacy,
        "events/subscribe",
        with(subscribe_params(), "_meta", json!("text")),
    ));
    assert_eq!(body(&answered)["error"]["code"], json!(-32602));
}

/// EV-T15 (EV4): the lifetime a host asks for is `params.ttlMs` — a whole number of at least one, or
/// `null` (no expiry), which asks for more than this server gives and so reads as "no wish".
/// `params.maxAgeMs` bounds a replay this event does not have: checked for shape, then ignored.
#[test]
fn ev_t15_the_requested_lifetime_is_read_or_refused() {
    let asked = |era, key: &str, value: Value| match call(
        &open(),
        era,
        "events/subscribe",
        with(subscribe_params(), key, value),
    ) {
        ViewOutcome::Events(EventsCall::Subscribe { ttl_ms, .. }) => Ok(ttl_ms),
        other => Err(body(&response(other))["error"]["code"].clone()),
    };
    for era in ERAS {
        for (value, read) in [
            (json!(1), Some(1)),
            (json!(3_600_000), Some(3_600_000)),
            // JSON has one number type: a whole value written with a fraction is the same number.
            (json!(3_600_000.0), Some(3_600_000)),
            (
                json!(9_007_199_254_740_991_u64),
                Some(9_007_199_254_740_991),
            ),
            (json!(1e300), Some(u64::MAX)),
            (Value::Null, None),
        ] {
            assert_eq!(
                asked(era, "ttlMs", value.clone()),
                Ok(read),
                "ttlMs {value}"
            );
        }
        for value in [
            json!(0),
            json!(-1),
            json!(1.5),
            json!("3600000"),
            json!(true),
            json!({}),
        ] {
            assert_eq!(
                asked(era, "ttlMs", value.clone()),
                Err(json!(-32602)),
                "ttlMs {value}"
            );
        }
        for value in [json!(0), json!(300_000)] {
            assert_eq!(asked(era, "maxAgeMs", value.clone()), Ok(None), "{value}");
        }
        for value in [Value::Null, json!(-1), json!(0.5), json!("1")] {
            assert_eq!(
                asked(era, "maxAgeMs", value.clone()),
                Err(json!(-32602)),
                "maxAgeMs {value}"
            );
        }
    }
}

/// EV-T16: `Mcp-Name` on the two methods that name an event is compared with `params.name` — the
/// same refusal a tool call gets — and is not asked for (ChatGPT does not send it).
#[test]
fn ev_t16_an_mcp_name_header_is_compared_when_it_came() {
    let unsubscribe = json!({"name": EVENT_WORK_WAITING, "delivery": {"url": URL}});
    for era in ERAS {
        for (method, params) in [
            ("events/subscribe", subscribe_params()),
            ("events/unsubscribe", unsubscribe.clone()),
        ] {
            for name in [None, Some(EVENT_WORK_WAITING)] {
                assert!(
                    matches!(
                        call_named(&open(), era, method, name, params.clone()),
                        ViewOutcome::Events(_)
                    ),
                    "{era:?} {method} {name:?}"
                );
            }
            let refused = body(&response(call_named(
                &open(),
                era,
                method,
                Some("oort.other"),
                params,
            )));
            assert_eq!(refused["error"]["code"], json!(ERR_VERSION_MISMATCH));
            let tool = body(&response(call_named(
                &open(),
                era,
                "tools/call",
                Some("oort_ping"),
                json!({"name": "oort_inbox_read", "arguments": {}}),
            )));
            assert_eq!(refused["error"], tool["error"], "{era:?} {method}");
            assert!(REFUSAL_REASONS
                .iter()
                .any(|(sentence, _)| refused["error"]["message"] == *sentence));
        }
        // `events/list` names no event, so a name on it is as wrong as on any other method.
        let list = response(call_named(
            &open(),
            era,
            "events/list",
            Some(EVENT_WORK_WAITING),
            json!({}),
        ));
        assert_eq!(body(&list)["error"]["code"], json!(ERR_VERSION_MISMATCH));
    }
}

/// EV-T17 (MCP 2026-07-28 §Result): every modern result says `resultType: "complete"`; a client must
/// throw away an answer with a value it does not know. The legacy era has no such field.
#[test]
fn ev_t17_every_modern_result_is_complete_and_no_legacy_result_says_so() {
    let scopes = [
        "agent:port:connect".to_string(),
        "agent:inbox:read".to_string(),
    ];
    let view = ToolView::intersect(&scopes, &scopes, ToolCapability::FULL).with_events(true);
    for era in ERAS {
        let mut results = vec![
            body(&response(call(&view, era, "tools/list", json!({})))),
            body(&response(call(&view, era, "events/list", json!({})))),
            // The adapter answers subscribe and unsubscribe through this one envelope.
            body(&events_success(era, &json!(7), json!({"id": "sub_x"}))),
            body(&events_success(era, &json!(7), json!({}))),
        ];
        match call_named(
            &view,
            era,
            "tools/call",
            Some("oort_inbox_read"),
            json!({"name": "oort_inbox_read", "arguments": {}}),
        ) {
            ViewOutcome::Tool(call) => {
                results.push(body(&tool_success(&call, json!({"events": []}))))
            }
            other => panic!("expected a tool call, got {other:?}"),
        }
        match era {
            ToolEra::Modern => {
                results.push(body(&response(call(
                    &view,
                    era,
                    "server/discover",
                    json!({}),
                ))));
                for answered in &results {
                    assert_eq!(answered["result"]["resultType"], "complete", "{answered}");
                }
            }
            ToolEra::Legacy => {
                for answered in &results {
                    let result = answered["result"].as_object().expect("a result");
                    assert!(!result.contains_key("resultType"), "{answered}");
                }
            }
        }
    }
}

/// EV-T18: a caller with the door open gets the whole `DiscoverResult` of MCP 2026-07-28, so a
/// dual-era client stays on the era the extension exists on; without `supportedVersions` it falls
/// back to `initialize` and never sees the extension.
#[test]
fn ev_t18_an_open_door_answers_discover_with_the_whole_result() {
    let discover = response(call(&open(), ToolEra::Modern, "server/discover", json!({})));
    let result = body(&discover)["result"].clone();
    assert_eq!(
        result["supportedVersions"],
        json!([MODERN_PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION])
    );
    assert_eq!(result["ttlMs"], json!(300_000));
    assert_eq!(result["cacheScope"], "private");
    assert_eq!(
        result["_meta"]["io.modelcontextprotocol/serverInfo"],
        result["serverInfo"]
    );
}

/// The shared `dispatch_with_tools` (also the human door) never becomes an event call.
#[test]
fn the_tool_dispatcher_never_emits_an_event_call() {
    for era in ERAS {
        let bytes = request_bytes(era, "events/subscribe", subscribe_params());
        match momo_mcp::dispatch_with_tools(http(era, "events/subscribe", None, &bytes), &open()) {
            Outcome::Response(response) => {
                assert_eq!(response.status, 400);
                assert_eq!(body(&response)["error"]["code"], json!(-32601), "{era:?}");
            }
            Outcome::Tool(call) => panic!("ran {}", call.tool.name),
        }
    }
}
