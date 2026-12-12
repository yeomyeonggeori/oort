//! #6667 (ADR-0174 증보 2026-11-30 S1 ~ S4 · 증보 A S9 2) — DB-free gates for
//! `GET | PUT | DELETE /v1/workspaces/{ws}/members/me/appearance`.
//!
//! Runs in default `cargo test` with no database and no loopback TCP sockets (direct handler
//! calls against a `connect_lazy` dead pool, so every gate refusal happens before the DB while
//! the positive control proves a valid human app session reaches the dead pool -> 500).
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `layer_one_allowlists_refuse_agent_dev_and_narrow_push_on_all_three_verbs` | Layer 1 allowlists stay closed | `/members/me/appearance` enters `required_agent_scope`, `DEV_ROUTE_TABLE`, or narrow push lists |
//! | `layer_two_handlers_refuse_non_human_and_non_full_session_without_middleware` | Layer 2 handler checks (`require_human` + `FullPersonSession`) on GET/PUT/DELETE | `require_human` or `full_session.is_none()` is removed from `routes::member_appearance` |
//! | `handler_refuses_bad_docs_before_database_with_zero_canary_in_logs_or_errors` | Closed keys/values/16KB boundary + zero canary echo/log | validation rule weakened or error/log echoes user input |
//! | `member_appearance_lockdown_blocks_match_across_both_role_files` | `bootstrap_roles.sql` and `bootstrap_runtime_roles.sql` hold identical lockdown | one file drifts or omits a BYPASSRLS role |
//! | `openapi_spec_declares_member_appearance_routes_and_schemas_without_other_member_path` | OpenAPI contract matches routes and never exposes `/members/{member}/appearance` | path/schema omitted or `{member}` spelling added |

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Extension;
use momo_auth::{Principal, PrincipalKind};
use momo_messaging::MAX_APPEARANCE_DOC_BYTES;
use momo_server::auth::FullPersonSession;
use momo_server::routes::member_appearance::{self, CODE_FULL_SESSION_REQUIRED};
use momo_server::AppState;
use serde_json::json;
use tracing_subscriber::fmt::MakeWriter;
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6667_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x6667_0000_0000_4000_8000_0000_0000_0009);
const MEMBER: Uuid = Uuid::from_u128(0x6667_0000_0000_4000_8000_0000_0000_0003);

fn dead_state() -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(200))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("lazy pool never dials");
    AppState::new(
        pool,
        "member-appearance-gates-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
}

fn principal(kind: PrincipalKind) -> Principal {
    Principal {
        kind,
        member_id: MEMBER,
        workspace_id: WORKSPACE,
        token_id: Some(Uuid::from_u128(0x6667_0000_0000_4000_8000_0000_0000_0077)),
        scopes: vec!["messages:write".to_string()],
    }
}

#[derive(Clone, Default)]
struct SharedLogBuffer(Arc<Mutex<Vec<u8>>>);

struct BufferWriter(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for BufferWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("log lock").extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for SharedLogBuffer {
    type Writer = BufferWriter;

    fn make_writer(&'a self) -> Self::Writer {
        BufferWriter(self.0.clone())
    }
}

impl SharedLogBuffer {
    fn contents(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().expect("log lock")).into_owned()
    }
}

// ---------------------------------------------------------------------------
// Layer 1: allowlist tables stay closed to agents, dev tokens, and narrow push
// ---------------------------------------------------------------------------

#[test]
fn layer_one_allowlists_refuse_agent_dev_and_narrow_push_on_all_three_verbs() {
    let concrete_path = format!("/v1/workspaces/{WORKSPACE}/members/me/appearance");
    let template_path = "/v1/workspaces/{ws}/members/me/appearance";

    for method in ["GET", "PUT", "DELETE", "POST", "PATCH"] {
        assert_eq!(
            momo_auth::required_agent_scope(method, &concrete_path),
            None,
            "{method} {concrete_path} must stay out of required_agent_scope"
        );
        assert_eq!(
            momo_auth::dev_token::required_dev_scope(method, template_path),
            None,
            "{method} {template_path} must stay out of DEV_ROUTE_TABLE"
        );
        assert!(
            !momo_auth::push_fetch_route_allowed(method, &concrete_path, WORKSPACE),
            "{method} {concrete_path} must stay out of push_fetch_route_allowed"
        );
        assert!(
            !momo_auth::push_action_route_allowed(method, &concrete_path, WORKSPACE),
            "{method} {concrete_path} must stay out of push_action_route_allowed"
        );
    }

    // Positive controls: the allowlists still recognize genuinely open routes.
    assert_eq!(
        momo_auth::required_agent_scope(
            "POST",
            &format!(
                "/v1/workspaces/{WORKSPACE}/channels/{}/messages",
                Uuid::nil()
            )
        ),
        Some(momo_auth::SCOPE_MESSAGES_WRITE),
        "control: agent allowlist still resolves open route"
    );
    assert_eq!(
        momo_auth::dev_token::required_dev_scope("GET", "/v1/workspaces/{ws}/dev-access/self"),
        Some("dev:identity"),
        "control: dev-token allowlist still resolves open route"
    );
}

// ---------------------------------------------------------------------------
// Layer 2: direct handler calls without middleware (require_human + FullPersonSession)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn layer_two_handlers_refuse_non_human_and_non_full_session_without_middleware() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let valid_put_body = Bytes::from_static(br#"{"doc":{"theme":"dawnsky"},"baseRev":0}"#);

    // 1) Non-human principals (Agent, WorkHost) refused on GET, PUT, DELETE even if FullPersonSession
    //    were somehow present. Removing `require_human` makes these fail immediately.
    for kind in [PrincipalKind::Agent, PrincipalKind::WorkHost] {
        let g = member_appearance::get(
            State(state.clone()),
            Extension(principal(kind)),
            Some(Extension(FullPersonSession)),
            Path(ws.clone()),
        )
        .await
        .expect_err("GET must refuse non-human");
        assert_eq!(g.status, StatusCode::FORBIDDEN, "GET {kind:?}");

        let p = member_appearance::put(
            State(state.clone()),
            Extension(principal(kind)),
            Some(Extension(FullPersonSession)),
            Path(ws.clone()),
            valid_put_body.clone(),
        )
        .await
        .expect_err("PUT must refuse non-human");
        assert_eq!(p.status, StatusCode::FORBIDDEN, "PUT {kind:?}");

        let d = member_appearance::delete(
            State(state.clone()),
            Extension(principal(kind)),
            Some(Extension(FullPersonSession)),
            Path(ws.clone()),
        )
        .await
        .expect_err("DELETE must refuse non-human");
        assert_eq!(d.status, StatusCode::FORBIDDEN, "DELETE {kind:?}");
    }

    // 2) Human principal without FullPersonSession (developer token / narrow push token) refused
    //    on GET, PUT, DELETE. Removing `full_session.is_none()` makes these hit the dead pool (500).
    let g_dev = member_appearance::get(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        None,
        Path(ws.clone()),
    )
    .await
    .expect_err("GET must refuse non-full human session");
    assert_eq!(g_dev.status, StatusCode::FORBIDDEN);
    assert_eq!(g_dev.code, Some(CODE_FULL_SESSION_REQUIRED));

    let p_dev = member_appearance::put(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        None,
        Path(ws.clone()),
        valid_put_body.clone(),
    )
    .await
    .expect_err("PUT must refuse non-full human session");
    assert_eq!(p_dev.status, StatusCode::FORBIDDEN);
    assert_eq!(p_dev.code, Some(CODE_FULL_SESSION_REQUIRED));

    let d_dev = member_appearance::delete(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        None,
        Path(ws.clone()),
    )
    .await
    .expect_err("DELETE must refuse non-full human session");
    assert_eq!(d_dev.status, StatusCode::FORBIDDEN);
    assert_eq!(d_dev.code, Some(CODE_FULL_SESSION_REQUIRED));

    // 3) Cross-workspace path refused before DB.
    let g_other_ws = member_appearance::get(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        Some(Extension(FullPersonSession)),
        Path(OTHER_WORKSPACE.to_string()),
    )
    .await
    .expect_err("cross-workspace GET must refuse");
    assert_eq!(g_other_ws.status, StatusCode::FORBIDDEN);

    // 4) Positive control: valid human app session + matching workspace + valid doc reaches the
    //    dead pool and fails with 500 (proving the 403s above came from the guards, not the pool).
    let g_ok = member_appearance::get(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        Some(Extension(FullPersonSession)),
        Path(ws.clone()),
    )
    .await
    .expect_err("dead pool returns 500");
    assert_eq!(g_ok.status, StatusCode::INTERNAL_SERVER_ERROR);

    let p_ok = member_appearance::put(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        Some(Extension(FullPersonSession)),
        Path(ws.clone()),
        valid_put_body,
    )
    .await
    .expect_err("dead pool returns 500");
    assert_eq!(p_ok.status, StatusCode::INTERNAL_SERVER_ERROR);

    let d_ok = member_appearance::delete(
        State(state),
        Extension(principal(PrincipalKind::Human)),
        Some(Extension(FullPersonSession)),
        Path(ws),
    )
    .await
    .expect_err("dead pool returns 500");
    assert_eq!(d_ok.status, StatusCode::INTERNAL_SERVER_ERROR);
}

#[tokio::test]
async fn handler_refuses_bad_docs_before_database_with_zero_canary_in_logs_or_errors() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let canary = "canary-log-probe-6667";

    let buf = SharedLogBuffer::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(buf.clone())
        .with_ansi(false)
        .with_max_level(tracing::Level::TRACE)
        .finish();

    let over_16kb_doc = {
        let prefix = r#"{"theme":"dawnsky""#;
        let pad = " ".repeat(MAX_APPEARANCE_DOC_BYTES - prefix.len());
        format!(r#"{{"doc":{prefix}{pad}}},"baseRev":0}}"#)
    };
    let exact_16kb_doc = {
        let prefix = r#"{"theme":"dawnsky""#;
        let pad = " ".repeat(MAX_APPEARANCE_DOC_BYTES - prefix.len() - 1);
        format!(r#"{{"doc":{prefix}{pad}}},"baseRev":0}}"#)
    };

    let bad_bodies = [
        ("unknown key", json!({"doc": { "extraKey": canary }, "baseRev": 0}).to_string()),
        (
            "photo wallpaper",
            json!({"doc": { "wallpaper": { "kind": "image", "rev": 1 } }, "baseRev": 0}).to_string(),
        ),
        (
            "user theme ref",
            json!({"doc": { "theme": format!("user:{canary}") }, "baseRev": 0}).to_string(),
        ),
        (
            "font name",
            json!({"doc": { "fontSans": canary }, "baseRev": 0}).to_string(),
        ),
        ("over 16KB doc", over_16kb_doc),
        (
            "arbitrary gradient angle",
            json!({"doc": { "wallpaper": { "kind": "gradient", "value": "linear:#112233:#445566:45deg" } }, "baseRev": 0}).to_string(),
        ),
        (
            "third gradient stop",
            json!({"doc": { "bubble": { "mine": { "bg": "linear:#112233:#445566:#778899:right" } } }, "baseRev": 0}).to_string(),
        ),
        (
            "button radius -1",
            json!({"doc": { "button": { "radius": -1 } }, "baseRev": 0}).to_string(),
        ),
        (
            "button radius 25",
            json!({"doc": { "button": { "radius": 25 } }, "baseRev": 0}).to_string(),
        ),
    ];

    let _dispatch_guard = tracing::subscriber::set_default(subscriber);

    for (label, raw) in bad_bodies {
        let err = member_appearance::put(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            Some(Extension(FullPersonSession)),
            Path(ws.clone()),
            Bytes::from(raw),
        )
        .await
        .expect_err(&format!("{label} must be refused"));
        assert_eq!(err.status, StatusCode::BAD_REQUEST, "{label} must be 400");
        assert!(err.code.is_some(), "{label} must carry stable error.code");
        assert!(
            !err.message.contains(canary),
            "{label}: error message leaked canary"
        );
    }

    // Positive control: exact 16,384-byte doc passes validation and reaches the dead pool (500).
    let exact_err = member_appearance::put(
        State(state),
        Extension(principal(PrincipalKind::Human)),
        Some(Extension(FullPersonSession)),
        Path(ws),
        Bytes::from(exact_16kb_doc),
    )
    .await
    .expect_err("exact 16KB doc reaches dead pool");
    assert_eq!(exact_err.status, StatusCode::INTERNAL_SERVER_ERROR);

    let captured = buf.contents();
    assert!(
        !captured.contains(canary),
        "tracing logs must contain 0 occurrences of appearance canary: {captured}"
    );
}

// ---------------------------------------------------------------------------
// Role lockdown & OpenAPI static contract
// ---------------------------------------------------------------------------

#[test]
fn member_appearance_lockdown_blocks_match_across_both_role_files() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let begin = "-- BEGIN member-appearance-lockdown";
    let end = "-- END member-appearance-lockdown";

    let extract = |relative: &str| -> String {
        let text = std::fs::read_to_string(repo_root.join(relative))
            .unwrap_or_else(|e| panic!("read {relative}: {e}"));
        let start = text
            .find(begin)
            .unwrap_or_else(|| panic!("{relative} is missing `{begin}`"));
        let stop = text[start..]
            .find(end)
            .map(|offset| start + offset + end.len())
            .unwrap_or_else(|| panic!("{relative} is missing `{end}`"));
        if let Some(last_all_tables) = text.rfind("ON ALL TABLES IN SCHEMA public") {
            assert!(
                start > last_all_tables,
                "{relative}: member-appearance-lockdown must come after every ALL TABLES grant"
            );
        }
        text[start..stop].to_string()
    };

    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "member-appearance-lockdown must be byte-for-byte identical in bootstrap_roles.sql and bootstrap_runtime_roles.sql"
    );
    for needle in [
        "member_appearance",
        "momo_app",
        "momo_relay",
        "momo_worker",
        "momo_notifier",
        "momo_platform_admin",
        "momo_helper_read",
        "momo_memory",
    ] {
        assert!(dev.contains(needle), "lockdown block must name {needle}");
    }
}

#[test]
fn openapi_spec_declares_member_appearance_routes_and_schemas_without_other_member_path() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let spec = std::fs::read_to_string(repo_root.join("docs/api/openapi.yaml"))
        .expect("read docs/api/openapi.yaml");
    for needle in [
        "/v1/workspaces/{workspaceId}/members/me/appearance:",
        "operationId: getMemberAppearance",
        "operationId: putMemberAppearance",
        "operationId: deleteMemberAppearance",
        "MemberAppearanceDoc:",
        "UpdateMemberAppearanceRequest:",
        "MemberAppearanceResponse:",
        "MemberAppearanceConflictResponse:",
        "appearance_rev_conflict",
    ] {
        assert!(spec.contains(needle), "openapi.yaml is missing `{needle}`");
    }
    assert!(
        !spec.contains("/members/{memberId}/appearance")
            && !spec.contains("/members/{member}/appearance"),
        "openapi.yaml must never expose an appearance path targeting another member"
    );
}
