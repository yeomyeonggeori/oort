//! #6711 — DB-free gate, parser-interop, lockdown-parity, tracing-canary, and
//! OpenAPI contract tests for `raw_json` incoming webhooks and
//! `GET /v1/workspaces/{ws}/messages/{id}/webhook-payload`.
//!
//! Runs in plain `cargo test -p momo-server --test unit_suite` without
//! PostgreSQL or sockets.

use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Extension;
use momo_auth::{
    push_action_route_allowed, push_fetch_route_allowed, required_agent_scope, required_dev_scope,
    Principal, PrincipalKind,
};
use momo_messaging::contains_mention_with_aliases;
use momo_server::auth::FullPersonSession;
use momo_server::routes::webhooks::get_raw_payload;
use momo_server::AppState;
use momo_unfurl::extract_urls;
use momo_webhook::{parse_raw_json, RawJsonError, WebhookMode, RAW_JSON_MAX_DEPTH};
use serde_json::json;
use tracing_subscriber::fmt::MakeWriter;
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6711_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x6711_0000_0000_4000_8000_0000_0000_0009);
const MESSAGE: Uuid = Uuid::from_u128(0x6711_0000_0000_4000_8000_0000_0000_0002);
const CHANNEL: Uuid = Uuid::from_u128(0x6711_0000_0000_4000_8000_0000_0000_0003);
const MEMBER: Uuid = Uuid::from_u128(0x6711_0000_0000_4000_8000_0000_0000_0004);

fn repo_root() -> PathBuf {
    PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."))
}

fn dead_state() -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials");
    AppState::new(
        pool,
        "webhook-raw-json-gates-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
}

fn principal(kind: PrincipalKind) -> Principal {
    Principal {
        kind,
        member_id: MEMBER,
        workspace_id: WORKSPACE,
        token_id: None,
        scopes: vec!["messages:read".to_string(), "messages:write".to_string()],
    }
}

fn full_session(full: bool) -> Option<Extension<FullPersonSession>> {
    full.then_some(Extension(FullPersonSession))
}

#[test]
fn agent_dev_and_push_tables_exclude_raw_payload_route() {
    let path = format!("/v1/workspaces/{WORKSPACE}/messages/{MESSAGE}/webhook-payload");
    let template = "/v1/workspaces/{ws}/messages/{id}/webhook-payload";

    for method in ["GET", "POST", "PUT", "PATCH", "DELETE"] {
        assert_eq!(
            required_agent_scope(method, &path),
            None,
            "{method} {path} must stay out of the agent allowlist"
        );
        assert_eq!(
            required_dev_scope(method, template),
            None,
            "{method} {template} must stay out of the developer-token allowlist"
        );
        assert!(
            !push_fetch_route_allowed(method, &path, WORKSPACE),
            "{method} {path} must stay out of the push_fetch allowlist"
        );
        assert!(
            !push_action_route_allowed(method, &path, WORKSPACE),
            "{method} {path} must stay out of the push_action allowlist"
        );
    }

    // Positive controls so a broken matcher cannot make the checks above vacuous.
    assert!(required_agent_scope(
        "GET",
        &format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/messages")
    )
    .is_some());
    assert!(required_dev_scope("GET", "/v1/workspaces/{ws}/channels").is_some());
    assert!(push_fetch_route_allowed(
        "GET",
        &format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/messages"),
        WORKSPACE,
    ));
}

#[tokio::test]
async fn non_human_or_narrow_human_sessions_are_refused_403_before_db() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let msg = MESSAGE.to_string();

    for (kind, full) in [
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, true),
        (PrincipalKind::Agent, false),
        (PrincipalKind::WorkHost, true),
        (PrincipalKind::WorkHost, false),
    ] {
        let err = get_raw_payload(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path((ws.clone(), msg.clone())),
        )
        .await
        .expect_err("must be refused before DB");
        assert_eq!(
            err.status,
            StatusCode::FORBIDDEN,
            "kind={kind:?} full={full}: {}",
            err.message
        );
    }

    // Cross-workspace path is also refused 403 before DB.
    let foreign_err = get_raw_payload(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((OTHER_WORKSPACE.to_string(), msg.clone())),
    )
    .await
    .expect_err("foreign workspace path must be refused");
    assert_eq!(foreign_err.status, StatusCode::FORBIDDEN);

    // Positive control: a full human session in its own workspace passes auth and hits the dead pool (500).
    let control = get_raw_payload(
        State(state),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws, msg)),
    )
    .await
    .expect_err("dead lazy pool fails on DB acquire");
    assert_ne!(
        control.status,
        StatusCode::FORBIDDEN,
        "full human session must pass auth guards: {}",
        control.message
    );
}

#[test]
fn summary_defeats_real_mention_and_unfurl_parsers_with_positive_controls() {
    let raw_attack = "/deploy @alice @오르트 @channel @here @everyone <@alice> https://evil.example/a http://plain.example/b";
    let member_id = Uuid::from_u128(0xBEEF);
    let aliases = vec!["오르트".to_string()];

    // Positive controls on the un-sanitized raw text so the assertions below cannot be vacuous.
    assert!(
        contains_mention_with_aliases(raw_attack, "alice", "Alice", member_id, &aliases),
        "control: raw text triggers real mention parser"
    );
    assert_eq!(
        extract_urls(raw_attack).len(),
        2,
        "control: raw text triggers real unfurl URL extractor"
    );

    let payload = json!({
        "title": raw_attack,
        "link": "https://nested-top.example/x",
        "who": format!("@{member_id}")
    });
    let parsed = parse_raw_json(
        payload.to_string().as_bytes(),
        "Alert @alice https://lbl.example",
    )
    .expect("parsed");

    assert!(
        !contains_mention_with_aliases(&parsed.summary, "alice", "Alice", member_id, &aliases),
        "summary must not trigger real mention parser: {}",
        parsed.summary
    );
    assert!(
        extract_urls(&parsed.summary).is_empty(),
        "summary must yield 0 URLs in real unfurl extractor: {}",
        parsed.summary
    );
    assert!(
        parsed.summary.lines().all(|line| !line.starts_with('/')),
        "summary must not start any line with a slash command: {}",
        parsed.summary
    );
}

#[derive(Clone, Default)]
struct LogCapture(Arc<Mutex<Vec<u8>>>);

impl<'a> MakeWriter<'a> for LogCapture {
    type Writer = LogCaptureWriter;

    fn make_writer(&'a self) -> Self::Writer {
        LogCaptureWriter(Arc::clone(&self.0))
    }
}

struct LogCaptureWriter(Arc<Mutex<Vec<u8>>>);

impl Write for LogCaptureWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[test]
fn raw_json_parse_and_errors_never_leak_canary_into_logs_or_error_messages() {
    let capture = LogCapture::default();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(capture.clone())
        .finish();

    let key_canary = "CANARY_LOG_KEY_778899";
    let pat_canary = ["sk-proj-", "CANARYLOGPAT1234567890"].concat();
    let err_canary = "CANARY_DEPTH_ERR_554433";

    tracing::subscriber::with_default(subscriber, || {
        // 1. Success path with key-name and pattern secrets.
        let body = json!({
            "password": key_canary,
            "note": format!("leak={pat_canary}"),
            "title": "deploy ok"
        });
        let parsed = parse_raw_json(body.to_string().as_bytes(), "Deploy").expect("parsed");
        let serialized = parsed.redacted_payload.to_string();
        assert!(!serialized.contains(key_canary));
        assert!(!serialized.contains(&pat_canary));
        assert!(!parsed.summary.contains(key_canary));
        assert!(!parsed.summary.contains(&pat_canary));

        // 2. Depth rejection carrying a canary deep inside.
        let mut deep = String::new();
        for _ in 0..=RAW_JSON_MAX_DEPTH {
            deep.push_str(r#"{"a":"#);
        }
        deep.push_str(&format!(r#""{err_canary}""#));
        for _ in 0..=RAW_JSON_MAX_DEPTH {
            deep.push('}');
        }
        let err = parse_raw_json(deep.as_bytes(), "Deploy").unwrap_err();
        assert_eq!(err, RawJsonError::DepthExceeded);
        assert!(!err.message().contains(err_canary));
        assert!(!err.code().contains(err_canary));
    });

    let logged = String::from_utf8(capture.0.lock().unwrap().clone()).expect("utf8 logs");
    for canary in [key_canary, pat_canary.as_str(), err_canary] {
        assert!(
            !logged.contains(canary),
            "unredacted canary {canary} reached tracing output: {logged}"
        );
    }
}

fn extract_lockdown_block(path: &std::path::Path) -> String {
    let text =
        std::fs::read_to_string(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
    let start_marker = "-- BEGIN webhook-raw-payload-lockdown";
    let end_marker = "-- END webhook-raw-payload-lockdown";
    let start = text
        .find(start_marker)
        .unwrap_or_else(|| panic!("missing {start_marker} in {}", path.display()));
    let end = text[start..]
        .find(end_marker)
        .map(|rel| start + rel + end_marker.len())
        .unwrap_or_else(|| panic!("missing {end_marker} in {}", path.display()));
    text[start..end].to_string()
}

#[test]
fn webhook_raw_payload_lockdown_matches_across_bootstrap_files() {
    let root = repo_root();
    let dev = extract_lockdown_block(&root.join("infra/rust/sql/bootstrap_roles.sql"));
    let prod = extract_lockdown_block(&root.join("infra/rust/sql/bootstrap_runtime_roles.sql"));
    assert_eq!(
        dev, prod,
        "bootstrap_roles.sql and bootstrap_runtime_roles.sql lockdown blocks must be byte-identical"
    );
    assert!(dev.contains("ARRAY['SELECT', 'INSERT', 'DELETE']"));
    assert!(
        dev.contains("GRANT SELECT (workspace_id, expires_at) ON TABLE public.webhook_raw_payload")
    );
    assert!(dev.contains("has_column_privilege"));
}

#[test]
fn openapi_documents_raw_json_mode_and_raw_payload_read_route() {
    let spec = std::fs::read_to_string(repo_root().join("docs/api/openapi.yaml"))
        .expect("read openapi.yaml");
    assert!(
        spec.contains("enum: [native, slack_compatible, raw_json]"),
        "openapi.yaml must publish raw_json in webhook mode enums"
    );
    assert!(
        spec.contains("/v1/workspaces/{workspaceId}/messages/{messageId}/webhook-payload:"),
        "openapi.yaml must document the raw webhook payload read route"
    );
    assert!(
        spec.contains("WebhookRawPayloadResponse:"),
        "openapi.yaml must define WebhookRawPayloadResponse"
    );
    assert_eq!(WebhookMode::RawJson.as_db_label(), "raw_json");
}
