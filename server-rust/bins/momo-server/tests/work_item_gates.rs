//! #6066 (ADR-0222 원장-1) — the work-item routes' gates that need **no database**.
//!
//! Everything asserted here is decided before the first statement, so the pool is a
//! `connect_lazy` handle that never dials (the precedent is `dm_closure_gates.rs`). The control
//! [`control_a_valid_human_create_reaches_the_database`] keeps the refusals honest: the same handler
//! with a human principal and a valid body goes on to the dead pool and fails there with a 500.
//!
//! | test | what it pins | what turns it red |
//! |---|---|---|
//! | `layer_two_*` | each handler's own `require_human`, with no middleware in front, before the body is read | delete `require_human(..)` from any handler |
//! | `a_person_without_the_app_session_marker_*` (#6101) | a human principal alone is insufficient without a full session or verified work grant | drop the marker check from `person_session` |
//! | `a_create_body_that_names_a_person_*` | the closed create body: naming requester, on-behalf-of, assignee or an actor is 400 before any connection | drop `deny_unknown_fields` from `CreateWorkItemRequest` |
//! | the control | the dead pool really is reached by a valid request | (fails if the refusals above were the pool's doing) |

use std::net::SocketAddr;
use std::time::Duration;

use axum::routing::{delete, get, post, put};
use axum::{Extension, Router};
use momo_auth::{DevForm, DevIdentity, Principal, PrincipalKind};
use momo_server::auth::FullPersonSession;
use momo_server::{routes, AppState};
use reqwest::{Client, Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6066_0000_0000_4000_8000_0000_0000_0001);
const CHANNEL: Uuid = Uuid::from_u128(0x6066_0000_0000_4000_8000_0000_0000_0002);
const MEMBER: Uuid = Uuid::from_u128(0x6066_0000_0000_4000_8000_0000_0000_0003);

#[test]
fn openapi_keeps_the_request_key_optional_and_both_origins_response_only() {
    let spec = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../docs/api/openapi.yaml"
    ))
    .unwrap();
    let block = |name: &str| {
        spec.split_once(&format!("\n    {name}:\n"))
            .unwrap()
            .1
            .lines()
            .take_while(|line| line.is_empty() || line.starts_with("      "))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let create = block("CreateWorkItemRequest");
    // Exactly one owner (ADR-0236 D1): the handler asks for it, the schema names both.
    assert!(create.contains("required: [title]"));
    for owner in ["homeChannelId", "projectId"] {
        assert!(create.contains(&format!("        {owner}:\n          type: string")));
    }
    assert!(create.contains("        clientRequestId:\n          type: string"));
    let close = block("CloseWorkItemRequest");
    let item = block("WorkItem");
    // `flow`: a project's item that passed its last stage (ADR-0236 D6); nothing is made that way.
    for (field, origins) in [
        ("createdVia", "enum: [dev, run, null]"),
        ("closedVia", "enum: [dev, run, flow, null]"),
    ] {
        for body in [&create, &close] {
            assert!(body.contains("additionalProperties: false"));
            assert!(!body.contains(&format!("{field}:")));
        }
        assert!(item.contains(&format!("        - {field}\n")));
        let property = item
            .split_once(&format!("        {field}:\n"))
            .unwrap()
            .1
            .lines()
            .take_while(|line| line.starts_with("          "))
            .map(str::trim)
            .collect::<Vec<_>>();
        for constraint in ["type: string", "nullable: true", origins, "readOnly: true"] {
            assert!(property.contains(&constraint), "{field} needs {constraint}");
        }
    }
}

fn dead_state() -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials");
    AppState::new(
        pool,
        "work-item-gates-signing-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
}

fn principal(kind: PrincipalKind) -> Principal {
    Principal {
        kind,
        member_id: MEMBER,
        workspace_id: WORKSPACE,
        token_id: None,
        scopes: vec!["messages:write".to_string()],
    }
}

/// The handlers mounted as `build_app` mounts them, with **no auth middleware**. `app_session` adds
/// the marker the real door inserts for a plain access token (a person's full app session).
async fn handlers_only(principal: Principal, app_session: bool) -> String {
    mounted(principal, app_session, None, None).await
}

async fn mounted(
    principal: Principal,
    app_session: bool,
    dev: Option<DevIdentity>,
    push: Option<bool>,
) -> String {
    let app = Router::new()
        .route(
            "/v1/workspaces/{ws}/work-items",
            post(routes::work_items::create).get(routes::work_items::list),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}",
            get(routes::work_items::get_one).patch(routes::work_items::update),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/close",
            post(routes::work_items::close),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/report",
            post(routes::work_item_reports::report),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/take",
            post(routes::work_item_take::take),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/hand-off",
            post(routes::work_item_take::hand_off),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/assignee",
            put(routes::work_items::set_assignee),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/events",
            get(routes::work_item_events::list_events).post(routes::work_item_events::append_event),
        )
        .route(
            "/v1/workspaces/{ws}/work-item-handoffs",
            get(routes::work_item_handoffs::list_handoffs),
        )
        .route(
            "/v1/workspaces/{ws}/work-item-handoffs/notifications",
            get(routes::work_item_handoffs::list_notifications),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/links",
            get(routes::work_item_links::list).post(routes::work_item_links::attach),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/links/{link}",
            delete(routes::work_item_links::detach),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/links/{link}/confirm",
            post(routes::work_item_links::confirm),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/participants",
            get(routes::work_item_participants::list).post(routes::work_item_participants::add),
        )
        .route(
            "/v1/workspaces/{ws}/work-items/{number}/participants/{member}",
            delete(routes::work_item_participants::remove),
        )
        .layer(Extension(principal));
    let app = match (dev, push) {
        (Some(identity), _) => app.layer(Extension(identity)),
        (_, Some(true)) => app.layer(Extension(momo_server::auth::PushActionCredential)),
        (_, Some(false)) => app.layer(Extension(momo_server::auth::PushFetchCredential)),
        _ => app,
    };
    let app = if app_session {
        app.layer(Extension(FullPersonSession))
    } else {
        app
    }
    .with_state(dead_state());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind an ephemeral port");
    let address: SocketAddr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{address}/v1/workspaces/{WORKSPACE}/work-items")
}

fn work_identity() -> (Principal, DevIdentity) {
    let token_id = Uuid::new_v4();
    let mut person = principal(PrincipalKind::Human);
    person.token_id = Some(token_id);
    person.scopes = vec![
        "dev:identity".into(),
        "dev:work:read".into(),
        "dev:work:write".into(),
    ];
    let dev = DevIdentity {
        member_id: MEMBER,
        workspace_id: WORKSPACE,
        token_id,
        scopes: person.scopes.clone(),
        role: "admin".into(),
        form: DevForm::Card,
        channel_ids: Some(vec![CHANNEL]),
        project_id: None,
        session_id: None,
        label: String::new(),
        tool: None,
        client: None,
        device_name: None,
        created_at_ms: 0,
        expires_at_ms: i64::MAX,
        last_used_at_ms: None,
        lineage_expires_at_ms: None,
    };
    (person, dev)
}

// With no middleware a 500 here means the request reached the dead pool.
async fn check_four(base: &str, read: u16, write: u16) {
    let http = Client::new();
    for (request, expected) in [
        (http.get(base), read),
        (http.get(format!("{base}/1")), read),
        (
            http.post(base)
                .json(&json!({"title":"t","homeChannelId":CHANNEL,"clientRequestId":"retry-1"})),
            write,
        ),
        (
            http.post(format!("{base}/1/close"))
                .json(&json!({"state":"done"})),
            write,
        ),
    ] {
        let (status, message) = answer(request).await;
        assert_eq!(status, expected, "{message}");
    }
}

#[tokio::test]
async fn only_the_owners_effective_work_scopes_or_an_app_session_pass_the_four_handlers() {
    let (person, dev) = work_identity();
    check_four(
        &handlers_only(principal(PrincipalKind::Human), true).await,
        500,
        500,
    )
    .await;
    let base = mounted(person.clone(), false, Some(dev.clone()), None).await;
    check_four(&base, 500, 500).await;
    let mut access = dev.clone();
    access.form = DevForm::Access;
    access.session_id = Some(Uuid::new_v4());
    check_four(
        &mounted(person.clone(), false, Some(access), None).await,
        500,
        500,
    )
    .await;
    let mut reader = person.clone();
    reader.scopes.pop();
    check_four(
        &mounted(reader, false, Some(dev.clone()), None).await,
        500,
        403,
    )
    .await;
    for push in [true, false] {
        check_four(
            &mounted(person.clone(), false, None, Some(push)).await,
            403,
            403,
        )
        .await;
    }
    for case in [
        "grant",
        "effective",
        "owner",
        "workspace",
        "token",
        "agent",
        "guest",
        "refresh",
    ] {
        let (mut person, mut dev) = work_identity();
        match case {
            "grant" => dev.scopes.clear(),
            "effective" => person.scopes.retain(|s| s != "dev:work:read"),
            "owner" => dev.member_id = Uuid::new_v4(),
            "workspace" => dev.workspace_id = Uuid::new_v4(),
            "token" => dev.token_id = Uuid::new_v4(),
            "agent" => person.kind = PrincipalKind::Agent,
            "guest" => dev.role = "guest".into(),
            _ => dev.form = DevForm::Refresh,
        }
        check_four(&mounted(person, false, Some(dev), None).await, 403, 403).await;
    }

    let http = Client::new();
    let handoffs = base.replace("/work-items", "/work-item-handoffs");
    for request in [
        http.patch(format!("{base}/1"))
            .json(&json!({"title":"edit"})),
        http.put(format!("{base}/1/assignee"))
            .json(&json!({"memberId":MEMBER})),
        http.get(format!("{base}/1/events")),
        http.post(format!("{base}/1/events"))
            .json(&json!({"kind":"prompt","body":"update"})),
        http.get(&handoffs),
        http.get(format!("{handoffs}/notifications")),
        http.get(format!("{base}/1/participants")),
        http.post(format!("{base}/1/participants"))
            .json(&json!({"memberId":MEMBER})),
        http.delete(format!("{base}/1/participants/{MEMBER}")),
        http.get(format!("{base}/1/links")),
        http.post(format!("{base}/1/links"))
            .json(&json!({"url":"https://github.com/test/test/issues/1"})),
        http.delete(format!("{base}/1/links/{MEMBER}")),
        http.post(format!("{base}/1/links/{MEMBER}/confirm")),
    ] {
        assert_eq!(answer(request).await.0, 403);
    }
}

/// #8080 (ADR-0222 증보 K5): the report handler's own wall, with no middleware in front — a connection
/// with both `dev:work:read` and `dev:work:report`, in its grant and in what is left of it now, and
/// nobody else. `dev:work:write` does not stand in for it, and it does not stand in for writing.
#[tokio::test]
async fn only_a_reporting_connection_passes_the_report_handler() {
    let http = Client::new();
    const KEY: &str = "7c0a2f0e-3b1d-4c55-9a57-1f1d5b6c0001";
    let body = json!({"clientRequestId": KEY, "text": "시험 통과"});
    let ask = |base: String, body: Value| {
        let request = http.post(format!("{base}/1/report")).json(&body);
        async move { answer(request).await.0 }
    };
    let reporting = |scopes: [&str; 3]| {
        let (mut person, mut dev) = work_identity();
        person.scopes = scopes.map(String::from).to_vec();
        dev.scopes = person.scopes.clone();
        (person, dev)
    };
    const REPORT: [&str; 3] = ["dev:identity", "dev:work:read", "dev:work:report"];
    let (person, dev) = reporting(REPORT);
    let base = mounted(person, false, Some(dev), None).await;
    assert_eq!(
        ask(base.clone(), body.clone()).await,
        500,
        "reaches the pool"
    );
    check_four(&base, 500, 403).await;
    for (field, value) in [
        ("origin", json!("server")),
        ("actorMemberId", json!(MEMBER)),
        ("state", json!("done")),
        ("title", json!("t")),
    ] {
        let mut forged = body.clone();
        forged[field] = value;
        assert_eq!(ask(base.clone(), forged).await, 400, "{field}");
    }
    assert_eq!(ask(base, json!({"clientRequestId": KEY})).await, 400);

    for scopes in [
        ["dev:identity", "dev:work:read", "dev:work:write"],
        ["dev:identity", "dev:work:report", "dev:work:write"],
    ] {
        let (person, dev) = reporting(scopes);
        let base = mounted(person, false, Some(dev), None).await;
        assert_eq!(ask(base, body.clone()).await, 403, "{scopes:?}");
    }
    for case in ["grant", "effective", "owner", "guest", "app too", "agent"] {
        let (mut person, mut dev) = reporting(REPORT);
        match case {
            "grant" => dev.scopes.retain(|s| s != "dev:work:report"),
            "effective" => person.scopes.retain(|s| s != "dev:work:report"),
            "owner" => dev.member_id = Uuid::new_v4(),
            "guest" => dev.role = "guest".into(),
            "agent" => person.kind = PrincipalKind::Agent,
            _ => {}
        }
        let base = mounted(person, case == "app too", Some(dev), None).await;
        assert_eq!(ask(base, body.clone()).await, 403, "{case}");
    }
    for (kind, session) in [
        (PrincipalKind::Human, true),
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, false),
        (PrincipalKind::WorkHost, true),
    ] {
        let base = handlers_only(principal(kind), session).await;
        assert_eq!(ask(base, body.clone()).await, 403, "{kind:?} {session}");
    }
}

/// #8191 (ADR-0236 D8 · D9): the two handlers' own wall, with no middleware in front — a connection with both
/// `dev:work:read` and `dev:work:report`, in its grant and in what is left of it now, and nobody else. Without
/// a project it is told what an unknown number is told, before its body is read.
#[tokio::test]
async fn only_a_taking_connection_passes_the_take_and_the_hand_off() {
    let http = Client::new();
    let ask = async |base: &str| {
        let mut got = Vec::new();
        for path in ["take", "1/hand-off"] {
            let request = http.post(format!("{base}/{path}")).json(&json!({"x": 1}));
            got.push(answer(request).await.0.as_u16());
        }
        (got[0], got[1])
    };
    let taking = |scopes: [&str; 3]| {
        let (mut person, mut dev) = work_identity();
        person.scopes = scopes.map(String::from).to_vec();
        dev.scopes = person.scopes.clone();
        (person, dev)
    };
    const TAKES: [&str; 3] = ["dev:identity", "dev:work:read", "dev:work:report"];
    // This server has projects switched off, so even a narrowed one stops at the 404 past the wall.
    let (person, mut dev) = taking(TAKES);
    dev.project_id = Some(Uuid::new_v4());
    let base = mounted(person, false, Some(dev), None).await;
    assert_eq!(ask(&base).await, (404, 404));
    check_four(&base, 500, 403).await;

    for scopes in [
        ["dev:identity", "dev:work:read", "dev:work:write"],
        ["dev:identity", "dev:work:report", "dev:work:write"],
    ] {
        let (person, dev) = taking(scopes);
        let base = mounted(person, false, Some(dev), None).await;
        assert_eq!(ask(&base).await, (403, 403), "{scopes:?}");
    }
    for case in ["grant", "effective", "owner", "guest", "app too", "agent"] {
        let (mut person, mut dev) = taking(TAKES);
        match case {
            "grant" => dev.scopes.retain(|s| s != "dev:work:report"),
            "effective" => person.scopes.retain(|s| s != "dev:work:report"),
            "owner" => dev.member_id = Uuid::new_v4(),
            "guest" => dev.role = "guest".into(),
            "agent" => person.kind = PrincipalKind::Agent,
            _ => {}
        }
        let base = mounted(person, case == "app too", Some(dev), None).await;
        assert_eq!(ask(&base).await, (403, 403), "{case}");
    }
    for (kind, session) in [
        (PrincipalKind::Human, true),
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, false),
        (PrincipalKind::WorkHost, true),
    ] {
        let base = handlers_only(principal(kind), session).await;
        assert_eq!(ask(&base).await, (403, 403), "{kind:?} {session}");
    }
}

#[tokio::test]
async fn work_origin_is_never_client_input_and_channel_precedes_replay() {
    let (person, dev) = work_identity();
    let base = mounted(person, false, Some(dev), None).await;
    let http = Client::new();
    for url in [
        &base,
        &handlers_only(principal(PrincipalKind::Human), true).await,
    ] {
        let null_key = json!({"title":"t","homeChannelId":CHANNEL,"clientRequestId":null});
        assert_eq!(answer(http.post(url).json(&null_key)).await.0, 400);
        for field in ["createdVia", "closedVia", "created_via", "closed_via"] {
            for value in [json!("dev"), Value::Null] {
                let create = json!({"title":"t","homeChannelId":CHANNEL, field:value});
                let close = json!({"state":"done",field:value});
                assert_eq!(answer(http.post(url).json(&create)).await.0, 400);
                assert_eq!(
                    answer(http.post(format!("{url}/1/close")).json(&close))
                        .await
                        .0,
                    400
                );
            }
        }
    }
    for key in ["", "a b", &"x".repeat(129)] {
        let body = json!({"title":"t","homeChannelId":CHANNEL,"clientRequestId":key});
        assert_eq!(answer(http.post(&base).json(&body)).await.0, 400);
    }
    let body = json!({"title":"t","homeChannelId":MEMBER,"clientRequestId":"same"});
    assert_eq!(answer(http.post(&base).json(&body)).await.0, 404);
    assert_eq!(answer(http.get(format!("{base}?view=team"))).await.0, 400);
}

async fn answer(request: reqwest::RequestBuilder) -> (StatusCode, String) {
    let response = request.send().await.expect("request");
    let status = response.status();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    (
        status,
        body["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
    )
}

#[tokio::test]
async fn layer_two_every_handler_refuses_a_non_human_principal_first() {
    let http = Client::new();
    for kind in [PrincipalKind::Agent, PrincipalKind::WorkHost] {
        let base = handlers_only(principal(kind), true).await;
        // Bodies the human path would also refuse — the 403 must win, so require_human runs
        // before the body is read.
        let cases = [
            (
                Method::POST,
                base.clone(),
                json!({"requestedByMemberId": MEMBER}),
            ),
            (Method::GET, base.clone(), json!(null)),
            (Method::GET, format!("{base}/1"), json!(null)),
            (
                Method::POST,
                format!("{base}/1/close"),
                json!({"state": "reopen"}),
            ),
            (
                Method::PUT,
                format!("{base}/1/assignee"),
                json!({"memberId": "x"}),
            ),
            (Method::PATCH, format!("{base}/1"), json!({"state": "done"})),
            (Method::GET, format!("{base}/1/events"), json!(null)),
            (
                Method::GET,
                base.replace("/work-items", "/work-item-handoffs"),
                json!(null),
            ),
            (
                Method::GET,
                base.replace("/work-items", "/work-item-handoffs/notifications"),
                json!(null),
            ),
        ];
        for (method, url, body) in cases {
            let mut request = http.request(method.clone(), &url);
            if !body.is_null() {
                request = request.json(&body);
            }
            let (status, message) = answer(request).await;
            assert_eq!(status, 403, "{kind:?} {method} {url}: {message}");
            assert_eq!(
                message, "work items require a signed-in person",
                "{kind:?} {method} {url}"
            );
        }
    }
    // WorkHost is also refused on POST .../events before any body is read.
    let host_base = handlers_only(principal(PrincipalKind::WorkHost), true).await;
    let (status, message) = answer(
        http.post(format!("{host_base}/1/events"))
            .json(&json!({"kind": "action", "origin": "server"})),
    )
    .await;
    assert_eq!(status, 403, "WorkHost POST events: {message}");
    assert_eq!(message, "work items require a signed-in person");
}

/// #6101 — a human principal is not enough: without the full app session marker (what a developer
/// token, a push token or a door added later carries) every handler refuses first, before the body is
/// read and before any connection. The control below is the same request with the marker.
#[tokio::test]
async fn a_person_without_the_app_session_marker_is_refused_by_every_handler() {
    let http = Client::new();
    let base = handlers_only(principal(PrincipalKind::Human), false).await;
    let cases = [
        (
            Method::POST,
            base.clone(),
            json!({"title": "릴리스 노트", "homeChannelId": CHANNEL}),
        ),
        (Method::GET, base.clone(), json!(null)),
        (Method::GET, format!("{base}/1"), json!(null)),
        (
            Method::POST,
            format!("{base}/1/close"),
            json!({"state": "done"}),
        ),
        (
            Method::PUT,
            format!("{base}/1/assignee"),
            json!({"memberId": MEMBER}),
        ),
        (
            Method::PATCH,
            format!("{base}/1"),
            json!({"openStatus": "in_progress"}),
        ),
        (Method::GET, format!("{base}/1/events"), json!(null)),
        (
            Method::POST,
            format!("{base}/1/events"),
            json!({"kind": "prompt", "body": "확인해 주세요"}),
        ),
        (
            Method::GET,
            base.replace("/work-items", "/work-item-handoffs"),
            json!(null),
        ),
        (
            Method::GET,
            base.replace("/work-items", "/work-item-handoffs/notifications"),
            json!(null),
        ),
    ];
    for (method, url, body) in cases {
        let mut request = http.request(method.clone(), &url);
        if !body.is_null() {
            request = request.json(&body);
        }
        let (status, message) = answer(request).await;
        assert_eq!(status, 403, "{method} {url}: {message}");
        assert_eq!(
            message, "work items require a signed-in person",
            "{method} {url}"
        );
    }
}

#[tokio::test]
async fn a_create_body_that_names_a_person_is_a_400_before_any_connection() {
    let base = handlers_only(principal(PrincipalKind::Human), true).await;
    let http = Client::new();
    for field in [
        "requestedByMemberId",
        "onBehalfOfMemberId",
        "assigneeMemberId",
        "createdByMemberId",
        "actorMemberId",
        "requested_by_member_id",
    ] {
        let mut body = json!({"title": "릴리스 노트", "homeChannelId": CHANNEL});
        body[field] = json!(Uuid::from_u128(9));
        let (status, message) = answer(http.post(&base).json(&body)).await;
        assert_eq!(status, 400, "{field}: {message}");
        assert_eq!(
            message, "body must be {title, homeChannelId, clientRequestId?} and nothing else",
            "{field}"
        );
    }
}

#[tokio::test]
async fn control_a_valid_human_create_reaches_the_database() {
    let base = handlers_only(principal(PrincipalKind::Human), true).await;
    let (status, message) = answer(
        Client::new()
            .post(&base)
            .json(&json!({"title": "릴리스 노트", "homeChannelId": CHANNEL})),
    )
    .await;
    assert_eq!(status, 500, "the dead pool answers: {message}");
}

/// #6070 Acceptance #2 (DB-free gate): an agent principal attempting to pass `origin`
/// (`server`, `external`, `human`) or `actorMemberId` is refused 400 before any DB connection,
/// and attempting `kind: "prompt"` is refused 403 before any DB connection. Positive control: a
/// valid agent `action` and a valid human `prompt` both reach the dead pool (500).
#[tokio::test]
async fn agent_cannot_choose_origin_actor_or_prompt_before_any_connection() {
    let http = Client::new();
    let agent_base = handlers_only(principal(PrincipalKind::Agent), false).await;
    let events_url = format!("{agent_base}/1/events");

    for forged_origin in ["server", "external", "human", "agent"] {
        let (status, message) = answer(http.post(&events_url).json(&json!({
            "kind": "action",
            "origin": forged_origin,
            "body": "위조 시도"
        })))
        .await;
        assert_eq!(
            status, 400,
            "origin={forged_origin} must be 400 before DB: {message}"
        );
    }

    let (status, message) = answer(http.post(&events_url).json(&json!({
        "kind": "action",
        "actorMemberId": MEMBER,
        "body": "행위자 위조"
    })))
    .await;
    assert_eq!(status, 400, "actorMemberId must be 400: {message}");

    let (status, message) = answer(http.post(&events_url).json(&json!({
        "kind": "prompt",
        "body": "에이전트가 사람 말 쓰기"
    })))
    .await;
    assert_eq!(status, 403, "agent prompt must be 403: {message}");
    assert_eq!(message, "agents cannot write prompt events");

    // Thought with body text or non-intermediate -> 400 (ADR-0200 7-4).
    let (status, _) = answer(http.post(&events_url).json(&json!({
        "kind": "thought",
        "body": "생각 글 금지"
    })))
    .await;
    assert_eq!(status, 400, "thought with body must be 400");

    // Non-intermediate-only kinds with isIntermediate=true -> 400 (ADR-0222 D3).
    for kind in ["elicitation", "response", "error"] {
        let (status, _) = answer(http.post(&events_url).json(&json!({
            "kind": kind,
            "isIntermediate": true,
            "body": "중간 과정 불가"
        })))
        .await;
        assert_eq!(status, 400, "{kind} intermediate=true must be 400");
    }

    // Human attempting to choose origin -> 400 before DB.
    let human_base = handlers_only(principal(PrincipalKind::Human), true).await;
    let (status, _) = answer(http.post(format!("{human_base}/1/events")).json(&json!({
        "kind": "prompt",
        "origin": "server",
        "body": "출처 위조"
    })))
    .await;
    assert_eq!(status, 400, "human origin override must be 400");

    // Positive controls: valid agent action, valid human prompt, and valid human GET reach the
    // dead pool and answer 500.
    let (status, message) = answer(http.post(&events_url).json(&json!({
        "kind": "action",
        "isIntermediate": true,
        "body": "단위 시험 돌리는 중"
    })))
    .await;
    assert_eq!(
        status, 500,
        "valid agent event must reach the DB: {message}"
    );

    let (status, message) = answer(http.post(format!("{human_base}/1/events")).json(&json!({
        "kind": "prompt",
        "body": "배포 전 확인 부탁해요"
    })))
    .await;
    assert_eq!(
        status, 500,
        "valid human prompt must reach the DB: {message}"
    );

    let (status, message) = answer(http.get(format!("{human_base}/1/events"))).await;
    assert_eq!(status, 500, "valid human GET must reach the DB: {message}");

    // #6499: unknown query key on handoffs / notifications is 400 before DB; valid human GET
    // reaches the dead pool (500).
    let handoffs_url = human_base.replace("/work-items", "/work-item-handoffs");
    let notifs_url = format!("{handoffs_url}/notifications");
    for bad_url in [
        format!("{handoffs_url}?unknown=1"),
        format!("{handoffs_url}?status=bogus"),
        format!("{handoffs_url}?channelId=not-a-uuid"),
        format!("{notifs_url}?unknown=1"),
        format!("{notifs_url}?limit=0"),
    ] {
        let (status, message) = answer(http.get(&bad_url)).await;
        assert_eq!(status, 400, "{bad_url}: {message}");
    }
    for ok_url in [handoffs_url, notifs_url] {
        let (status, message) = answer(http.get(&ok_url)).await;
        assert_eq!(
            status, 500,
            "valid human GET must reach DB ({ok_url}): {message}"
        );
    }
}

/// #7265: every link handler refuses a person without the app session marker, a signed work host, and
/// (on read and confirm) an agent — before any connection.
#[tokio::test]
async fn every_link_handler_refuses_the_wrong_door_before_any_connection() {
    let http = Client::new();
    let link = Uuid::from_u128(0x7265);
    let valid = json!({"url": "https://github.com/acme/app/pull/1"});
    for (kind, session, cases) in [
        (
            PrincipalKind::Human,
            false,
            vec!["list", "attach", "confirm", "detach"],
        ),
        (
            PrincipalKind::WorkHost,
            true,
            vec!["list", "attach", "confirm", "detach"],
        ),
        (PrincipalKind::Agent, false, vec!["list", "confirm"]),
    ] {
        let base = handlers_only(principal(kind), session).await;
        for case in cases {
            let request = match case {
                "list" => http.get(format!("{base}/1/links")),
                "attach" => http.post(format!("{base}/1/links")).json(&valid),
                "confirm" => http.post(format!("{base}/1/links/{link}/confirm")),
                _ => http.delete(format!("{base}/1/links/{link}")),
            };
            let (status, message) = answer(request).await;
            assert_eq!(status, 403, "{kind:?} {case}: {message}");
            assert_eq!(
                message, "work items require a signed-in person",
                "{kind:?} {case}"
            );
        }
    }
}

/// #7265 (ADR-0222 데이터 계약 「링크」, DB-free): the confirm handler itself refuses an agent principal
/// with 403 before any connection (no middleware in front), and a link on any host but `github.com` /
/// `linear.app` is 400 before any connection. Positive controls: a person's confirm, a person's valid
/// attach and an agent's valid attach all reach the dead pool (500).
#[tokio::test]
async fn an_agent_cannot_confirm_a_link_and_other_hosts_are_400_before_any_connection() {
    let http = Client::new();
    let link = Uuid::from_u128(0x7265);
    let agent_base = handlers_only(principal(PrincipalKind::Agent), false).await;
    let (status, message) = answer(http.post(format!("{agent_base}/1/links/{link}/confirm"))).await;
    assert_eq!(status, 403, "agent bearer confirm: {message}");
    assert_eq!(message, "work items require a signed-in person");

    let human_base = handlers_only(principal(PrincipalKind::Human), true).await;
    for url in [
        "https://github.com.evil.test/acme/app/pull/1",
        "https://evil.test/acme/app/pull/1",
        "http://github.com/acme/app/pull/1",
        "https://user@github.com/acme/app/pull/1",
        "https://github.com:8443/acme/app/pull/1",
    ] {
        for base in [&human_base, &agent_base] {
            let (status, message) = answer(
                http.post(format!("{base}/1/links"))
                    .json(&json!({ "url": url })),
            )
            .await;
            assert_eq!(status, 400, "{url}: {message}");
            assert_eq!(
                message,
                momo_server::routes::work_item_links::BAD_LINK_URL,
                "{url}"
            );
        }
    }
    let (status, message) = answer(
        http.post(format!("{human_base}/1/links"))
            .json(&json!({"url": "https://github.com/acme/app/pull/1", "state": "merged"})),
    )
    .await;
    assert_eq!(status, 400, "a person never sets a status: {message}");

    let valid = json!({"url": "https://github.com/acme/app/pull/1"});
    for (request, what) in [
        (
            http.post(format!("{human_base}/1/links/{link}/confirm")),
            "human confirm",
        ),
        (
            http.post(format!("{human_base}/1/links")).json(&valid),
            "human attach",
        ),
        (
            http.post(format!("{agent_base}/1/links")).json(&valid),
            "agent attach",
        ),
    ] {
        let (status, message) = answer(request).await;
        assert_eq!(status, 500, "{what} must reach the DB: {message}");
    }
}
