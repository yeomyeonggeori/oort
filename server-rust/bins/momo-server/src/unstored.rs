//! What an API answer says about being kept, when its route said nothing: `Cache-Control: no-store`.
//!
//! An answer under `/v1` holds people's words and names, and the sign-in doors carry credentials both ways. A client's
//! HTTP cache is free to write an answer that says nothing to disk, and the request that asked for it beside it. So
//! the router gives every `/v1` answer `no-store` unless its route already chose: a picture whose address carries its
//! version says how long it may be kept, a file says `no-transform` too.
//!
//! [`crate::build_app`] mounts this with `Router::layer`, outside routing, so an answer made before any handler runs
//! (401, 404, 405, 413, 429) carries it as well. Pages and probes outside `/v1` are left alone.

use axum::extract::Request;
use axum::http::{header, HeaderValue};
use axum::middleware::Next;
use axum::response::Response;

pub(crate) async fn unless_the_route_chose(request: Request, next: Next) -> Response {
    let api = request.uri().path().starts_with("/v1/");
    let mut response = next.run(request).await;
    if api {
        response
            .headers_mut()
            .entry(header::CACHE_CONTROL)
            .or_insert(HeaderValue::from_static("no-store"));
    }
    response
}

#[cfg(test)]
mod tests {
    use axum::http::header;
    use axum::routing::get;
    use axum::Router;

    /// A route that chose keeps its words, whichever way it chose.
    #[tokio::test]
    async fn a_route_that_chose_keeps_its_own_words() {
        const PICTURE: &str = "private, max-age=31536000, immutable";
        const FILE: &str = "private, no-store, no-transform";
        let app = Router::new()
            .route(
                "/v1/picture",
                get(|| async { ([(header::CACHE_CONTROL, PICTURE)], "") }),
            )
            .route(
                "/v1/file",
                get(|| async { ([(header::CACHE_CONTROL, FILE)], "") }),
            )
            .route("/v1/words", get(|| async { "said nothing" }))
            .route("/v1", get(|| async { "not an answer of the API" }))
            .layer(axum::middleware::from_fn(super::unless_the_route_chose));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind an ephemeral port");
        let base = format!("http://{}", listener.local_addr().expect("local addr"));
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        for (path, said) in [
            ("/v1/picture", Some(PICTURE)),
            ("/v1/file", Some(FILE)),
            ("/v1/words", Some("no-store")),
            ("/v1", None),
        ] {
            let response = reqwest::get(format!("{base}{path}")).await.expect(path);
            let kept: Vec<_> = response
                .headers()
                .get_all(header::CACHE_CONTROL)
                .iter()
                .map(|value| value.to_str().expect("a plain header").to_owned())
                .collect();
            assert_eq!(
                kept,
                said.map(str::to_owned).into_iter().collect::<Vec<_>>(),
                "{path}"
            );
        }
    }
}
