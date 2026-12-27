//! #8175 (ADR-0241 D1 · D2 · D7 · D9) — what the report routes and the desk decide before they reach the database, and the
//! one list the finder depends on. Runs in `cargo test --workspace`.
//!
//! | test | what turns it red |
//! |---|---|
//! | `no_narrow_credential_has_a_row_for_the_report_routes` | a line for them in the agent, developer or push tables |
//! | `only_a_persons_app_session_reports` | `person(..)` taken out of one of the seven handlers |
//! | `a_bad_body_is_refused_before_anything_is_read` | an unknown word, field or shape let through, or the 422 of a note with another reason |
//! | `a_bad_question_about_the_desk_is_refused_before_anything_is_read` | half a cursor, another list or an id that is none reaches the database |
//! | `every_folded_call_the_server_records_is_looked_for` | a new `agent.*.coalesced` audit word that the finder does not read |

use std::collections::BTreeSet;
use std::path::{Path as FsPath, PathBuf};
use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::{FromRequest, Path, Query, State};
use axum::http::{HeaderMap, Method, Request, StatusCode};
use axum::{Extension, Json};
use momo_auth::{Principal, PrincipalKind};
use momo_server::auth::FullPersonSession;
use momo_server::dto::ModerationCaseListQuery;
use momo_server::error::ApiError;
use momo_server::routes::{moderation, moderation_cases};
use momo_server::AppState;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x8175_0000_0000_4000_8000_0000_0000_0001);
const MEMBER: Uuid = Uuid::from_u128(0x8175_0000_0000_4000_8000_0000_0000_0002);
const TARGET: Uuid = Uuid::from_u128(0x8175_0000_0000_4000_8000_0000_0000_0003);

/// A pool that never connects, so a request that gets past the handler's own checks ends as a 500.
fn dead_state() -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(200))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials");
    AppState::new(
        pool,
        "moderation-report-gates-signing-key".to_string(),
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

async fn read<T: DeserializeOwned>(body: &Value) -> Result<Json<T>, JsonRejection> {
    let request = Request::post("/")
        .header("content-type", "application/json")
        .body(axum::body::Body::from(body.to_string()))
        .expect("a request");
    Json::from_request(request, &()).await
}

/// The refusals of the three handlers with no middleware in front, in the order check · report · mine.
async fn asked(kind: PrincipalKind, full: bool, check: &Value, report: &Value) -> [ApiError; 3] {
    let state = dead_state();
    let who = || Extension(principal(kind));
    let full = || full.then_some(Extension(FullPersonSession));
    let ws = || Path(WORKSPACE.to_string());
    [
        moderation::check(State(state.clone()), who(), full(), ws(), read(check).await)
            .await
            .map(|_| ())
            .expect_err("no database"),
        moderation::report(
            State(state.clone()),
            who(),
            full(),
            ws(),
            read(report).await,
        )
        .await
        .map(|_| ())
        .expect_err("no database"),
        moderation::mine(State(state), who(), full(), ws())
            .await
            .map(|_| ())
            .expect_err("no database"),
    ]
}

/// The refusal of a button on the desk with no middleware in front.
async fn pressed(kind: PrincipalKind, full: bool, body: &Value) -> ApiError {
    moderation::act(
        State(dead_state()),
        Extension(principal(kind)),
        full.then_some(Extension(FullPersonSession)),
        Path((WORKSPACE.to_string(), TARGET.to_string())),
        read(body).await,
    )
    .await
    .map(|_| ())
    .expect_err("no database")
}

/// The refusals of the three reads of the desk with no middleware in front, in the order list · case · file.
async fn looked(
    kind: PrincipalKind,
    full: bool,
    (list, cursor): (Option<&str>, Option<&str>),
    (case, file): (&str, &str),
) -> [ApiError; 3] {
    let state = || State(dead_state());
    let who = || Extension(principal(kind));
    let full = || full.then_some(Extension(FullPersonSession));
    let ws = || WORKSPACE.to_string();
    let query = ModerationCaseListQuery {
        list: list.map(str::to_string),
        cursor: cursor.map(str::to_string),
    };
    let of_the_case = Path((ws(), case.to_string()));
    let of_the_file = Path((ws(), case.to_string(), file.to_string()));
    let (get, headers) = (Method::GET, HeaderMap::new());
    [
        moderation_cases::list(state(), who(), full(), Path(ws()), Query(query))
            .await
            .map(|_| ())
            .expect_err("no database"),
        moderation_cases::get(state(), who(), full(), of_the_case)
            .await
            .map(|_| ())
            .expect_err("no database"),
        moderation_cases::file(state(), who(), full(), of_the_file, get, headers)
            .await
            .map(|_| ())
            .expect_err("no database"),
    ]
}

fn good_press() -> Value {
    json!({"action": "keep", "seen": "open"})
}

fn good_check() -> Value {
    json!({"target": {"kind": "message", "id": TARGET.to_string()}})
}

fn good_report() -> Value {
    json!({"target": {"kind": "member", "id": TARGET.to_string()}, "reason": "other", "note": "한 줄"})
}

#[test]
fn no_narrow_credential_has_a_row_for_the_report_routes() {
    let base = format!("/v1/workspaces/{WORKSPACE}/moderation");
    for path in [
        "reports".to_string(),
        "reports/check".to_string(),
        "reports/mine".to_string(),
        format!("cases/{TARGET}/actions"),
        "cases".to_string(),
        format!("cases/{TARGET}"),
        format!("cases/{TARGET}/files/{TARGET}"),
    ] {
        let path = format!("{base}/{path}");
        for method in ["GET", "POST", "PUT", "PATCH", "DELETE"] {
            assert_eq!(
                momo_auth::required_agent_scope(method, &path),
                None,
                "{method} {path}"
            );
            assert_eq!(
                momo_auth::required_dev_scope(method, &path),
                None,
                "{method} {path}"
            );
            assert!(
                !momo_auth::push_fetch_route_allowed(method, &path, WORKSPACE),
                "{method} {path}"
            );
            assert!(
                momo_auth::push_action_route(method, &path, WORKSPACE).is_none(),
                "{method} {path}"
            );
        }
    }
    // Control: the tables do answer for a path they hold.
    assert!(momo_auth::required_agent_scope(
        "POST",
        &format!("/v1/workspaces/{WORKSPACE}/channels/{TARGET}/messages")
    )
    .is_some());
}

#[tokio::test]
async fn only_a_persons_app_session_reports() {
    let case = TARGET.to_string();
    for (kind, full) in [
        (PrincipalKind::Agent, false),
        (PrincipalKind::WorkHost, false),
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, true),
    ] {
        for refusal in asked(kind, full, &good_check(), &good_report()).await {
            assert_eq!(refusal.status, StatusCode::FORBIDDEN, "{kind:?} {full}");
        }
        let refusal = pressed(kind, full, &good_press()).await;
        assert_eq!(refusal.status, StatusCode::FORBIDDEN, "{kind:?} {full}");
        for refusal in looked(kind, full, (None, None), (&case, &case)).await {
            assert_eq!(refusal.status, StatusCode::FORBIDDEN, "{kind:?} {full}");
        }
    }
    // Control: a person's app session gets as far as the database that is not there.
    for refusal in asked(PrincipalKind::Human, true, &good_check(), &good_report()).await {
        assert_eq!(refusal.status, StatusCode::INTERNAL_SERVER_ERROR);
    }
    let refusal = pressed(PrincipalKind::Human, true, &good_press()).await;
    assert_eq!(refusal.status, StatusCode::INTERNAL_SERVER_ERROR);
    for refusal in looked(PrincipalKind::Human, true, (None, None), (&case, &case)).await {
        assert_eq!(refusal.status, StatusCode::INTERNAL_SERVER_ERROR);
    }
}

#[tokio::test]
async fn a_bad_question_about_the_desk_is_refused_before_anything_is_read() {
    let good = TARGET.to_string();
    let half = format!("7_{}", &good[..8]);
    let human = PrincipalKind::Human;
    for page in [
        (Some("all"), None),
        (Some(""), None),
        (None, Some("")),
        (Some("open"), Some("7")),
        (None, Some(half.as_str())),
    ] {
        let [list, ..] = looked(human, true, page, (&good, &good)).await;
        assert_eq!(list.status, StatusCode::BAD_REQUEST, "{page:?}");
    }
    let [_, case, file] = looked(human, true, (None, None), ("7", &good)).await;
    let [_, _, no_file] = looked(human, true, (None, None), (&good, "7")).await;
    for refusal in [case, file, no_file] {
        assert_eq!(refusal.status, StatusCode::BAD_REQUEST);
    }
    // Control: the second page of what was ended gets as far as the database.
    let cursor = format!("7_{good}");
    let page = (Some("ended"), Some(cursor.as_str()));
    let [list, ..] = looked(human, true, page, (&good, &good)).await;
    assert_eq!(list.status, StatusCode::INTERNAL_SERVER_ERROR);
}

#[tokio::test]
async fn a_bad_body_is_refused_before_anything_is_read() {
    let target = json!({"kind": "message", "id": TARGET.to_string()});
    for bad in [
        json!({}),
        json!({"target": TARGET.to_string()}),
        json!({"target": {"kind": "channel", "id": TARGET.to_string()}}),
        json!({"target": {"kind": "expression", "id": TARGET.to_string()}}),
        json!({"target": {"kind": "message", "id": "7"}}),
        json!({"target": {"kind": "message", "id": TARGET.to_string(), "channelId": "x"}}),
        json!({"target": target, "reason": "spam", "hideMyName": true}),
    ] {
        let [check, report, _] = asked(PrincipalKind::Human, true, &bad, &bad).await;
        assert_eq!(check.status, StatusCode::BAD_REQUEST, "{bad}");
        assert_eq!(report.status, StatusCode::BAD_REQUEST, "{bad}");
    }
    for (bad, status, code) in [
        (json!({"target": target}), StatusCode::BAD_REQUEST, None),
        (
            json!({"target": target, "reason": "copyright"}),
            StatusCode::BAD_REQUEST,
            None,
        ),
        (
            json!({"target": target, "reason": "other", "note": "가".repeat(501)}),
            StatusCode::BAD_REQUEST,
            None,
        ),
        (
            json!({"target": target, "reason": "spam", "note": "한 줄"}),
            StatusCode::UNPROCESSABLE_ENTITY,
            Some("report_note_needs_other"),
        ),
    ] {
        let [_, report, _] = asked(PrincipalKind::Human, true, &good_check(), &bad).await;
        assert_eq!((report.status, report.code), (status, code), "{bad}");
    }
    for bad in [
        json!({"action": "keep"}),
        json!({"action": "reopen", "seen": "open"}),
        json!({"action": "keep", "seen": "handled"}),
        json!({"action": "remove_member", "seen": "open"}),
        json!({"action": "delete_message", "seen": "open", "deleteMessage": true}),
        json!({"action": "note", "note": " "}),
        json!({"action": "note", "note": "가".repeat(501)}),
    ] {
        let refusal = pressed(PrincipalKind::Human, true, &bad).await;
        assert_eq!(refusal.status, StatusCode::BAD_REQUEST, "{bad}");
    }
}

fn sources(dir: &FsPath, found: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).expect("a source directory") {
        let path = entry.expect("an entry").path();
        if path.is_dir() {
            sources(&path, found);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            found.push(path);
        }
    }
}

/// The audit words of the form `agent.<something>.coalesced` in `text`.
fn folded_words(text: &str) -> BTreeSet<String> {
    text.split('"')
        .filter(|word| word.starts_with("agent.") && word.ends_with(".coalesced"))
        .map(str::to_string)
        .collect()
}

#[test]
fn every_folded_call_the_server_records_is_looked_for() {
    let root = FsPath::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut written = BTreeSet::new();
    for group in ["bins", "crates"] {
        for package in std::fs::read_dir(root.join(group)).expect("packages") {
            let src = package.expect("a package").path().join("src");
            if src.is_dir() {
                let mut files = Vec::new();
                sources(&src, &mut files);
                for file in files {
                    written.extend(folded_words(
                        &std::fs::read_to_string(file).expect("a source file"),
                    ));
                }
            }
        }
    }
    let read: BTreeSet<String> = momo_agent::entangled::MERGED_CALL_ACTIONS
        .into_iter()
        .map(str::to_string)
        .collect();
    assert_eq!(
        written, read,
        "a call folded into somebody else's run is written under a word the finder does not read: whoever wrote it \
         would see the report about the answer they asked for"
    );
    // Control: a fourth word is seen.
    assert!(folded_words(r#"const NEW: &str = "agent.channel_wake.coalesced";"#)
        .contains("agent.channel_wake.coalesced"));
}
