//! An API answer that says nothing about being kept says `Cache-Control: no-store` (`src/unstored.rs`).
//!
//! **No database.** Every answer read here is made before a handler touches the pool, which is the half a rule written
//! into handlers would miss. The answers that need rows (a sign-in, a join, a spent invite) are read in
//! `join_conformance_pg`. Taking the layer out of `build_app` turns both files red.

use std::net::SocketAddr;

use momo_server::config::CorsConfig;
use momo_server::{build_app, AppState};
use reqwest::Method;

async fn serve() -> String {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(std::time::Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials");
    let state = AppState::new(
        pool,
        "unstored-test-signing-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_cors(CorsConfig::parse(Some("tauri://localhost")));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind an ephemeral port");
    let address: SocketAddr = listener.local_addr().expect("local addr");
    let app = build_app(state);
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    format!("http://{address}")
}

fn kept(response: &reqwest::Response) -> Vec<&str> {
    response
        .headers()
        .get_all("cache-control")
        .iter()
        .map(|value| value.to_str().expect("a plain header"))
        .collect()
}

#[tokio::test]
async fn an_answer_made_before_any_handler_is_not_kept() {
    let base = serve().await;
    let http = reqwest::Client::new();
    let ws = "/v1/workspaces/0190a000-0000-7000-8000-000000000001";
    for (method, path, status) in [
        (Method::POST, "/v1/auth/login".to_string(), 400),
        (Method::GET, "/v1/auth/login".to_string(), 405),
        (Method::POST, "/v1/join".to_string(), 400),
        (Method::GET, format!("{ws}/roster"), 401),
        (Method::GET, "/v1/nothing-is-here".to_string(), 404),
    ] {
        let response = http
            .request(method.clone(), format!("{base}{path}"))
            .header("content-type", "application/json")
            .body(if method == Method::POST { "{" } else { "" })
            .send()
            .await
            .expect("an answer");
        assert_eq!(response.status().as_u16(), status, "{method} {path}");
        assert_eq!(kept(&response), ["no-store"], "{method} {path}");
    }
}

#[tokio::test]
async fn what_is_not_the_api_is_left_alone() {
    let base = serve().await;
    let http = reqwest::Client::new();
    let probe = http
        .get(format!("{base}/healthz"))
        .send()
        .await
        .expect("the probe answers");
    assert_eq!(kept(&probe), [] as [&str; 0]);

    // A preflight is answered in front of the router, and says how long it may be kept its own way.
    let preflight = http
        .request(Method::OPTIONS, format!("{base}/v1/auth/login"))
        .header("origin", "tauri://localhost")
        .header("access-control-request-method", "POST")
        .send()
        .await
        .expect("the preflight answers");
    assert_eq!(preflight.status().as_u16(), 204);
    assert_eq!(kept(&preflight), [] as [&str; 0]);
    assert!(preflight.headers().contains_key("access-control-max-age"));
}
