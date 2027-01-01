//! The public DTO imports and wire samples for GET …/search/messages.

use axum::extract::{Path, Query, RawQuery, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Extension;
use momo_auth::{Principal, PrincipalKind};
use momo_messaging::SearchScope;
use momo_server::dto::{
    SearchQuery, SearchRequestInvalidChannel, WorkspaceMessageSearchHitDto,
    WorkspaceMessageSearchResponse,
};
use momo_server::{routes, AppState};
use serde_json::{json, Value};
use uuid::Uuid;

fn query(raw: &str) -> SearchQuery {
    let uri = format!("/search/messages?{raw}").parse().unwrap();
    Query::try_from_uri(&uri).unwrap().0
}

#[test]
fn search_query_preserves_missing_and_supplied_parameters() {
    let empty = query("");
    assert_eq!(empty.q, None);
    assert_eq!(empty.limit, None);
    assert_eq!(empty.cursor, None);
    assert_eq!(empty.channel, None);
    assert_eq!(empty.scope(), Ok(SearchScope::Workspace));

    let channel = Uuid::from_u128(42);
    let full = query(&format!(
        "q=two+words&limit=7&cursor=a%2Bb&channel={channel}"
    ));
    assert_eq!(full.q.as_deref(), Some("two words"));
    assert_eq!(full.limit(), Some(7));
    assert_eq!(full.cursor.as_deref(), Some("a+b"));
    assert_eq!(full.scope(), Ok(SearchScope::Channel(channel)));
    assert_eq!(
        query("channel=bad").scope(),
        Err(SearchRequestInvalidChannel)
    );
}

#[test]
fn search_pages_use_camel_case_and_omit_an_absent_cursor() {
    let page = WorkspaceMessageSearchResponse {
        hits: vec![WorkspaceMessageSearchHitDto {
            channel_id: "c1".into(),
            message_id: "m2".into(),
            seq: 3,
            author_member_id: "a4".into(),
            created_at_ms: 1_764_547_200_123,
            snippet: "…needle".into(),
            match_offset: 1,
            refs: Vec::new(),
        }],
        next_cursor: Some("a+b".into()),
        total_count: None,
    };
    assert_eq!(
        serde_json::to_value(page).unwrap(),
        json!({
            "hits": [{
                "channelId": "c1", "messageId": "m2", "seq": 3, "authorMemberId": "a4",
                "createdAtMs": 1_764_547_200_123_i64, "snippet": "…needle", "matchOffset": 1
            }],
            "nextCursor": "a+b"
        })
    );
    let last = WorkspaceMessageSearchResponse {
        hits: vec![],
        next_cursor: None,
        total_count: None,
    };
    assert_eq!(serde_json::to_value(last).unwrap(), json!({"hits": []}));
    let counted = WorkspaceMessageSearchResponse {
        hits: vec![],
        next_cursor: None,
        total_count: Some(0),
    };
    assert_eq!(
        serde_json::to_value(counted).unwrap(),
        json!({"hits": [], "totalCount": 0})
    );
}

#[tokio::test]
async fn invalid_search_parameters_return_the_same_error_body_before_db_access() {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .unwrap();
    pool.close().await;
    let state = AppState::new(pool, "test-secret".into(), "ws://localhost".to_string());
    let principal = Principal {
        kind: PrincipalKind::Human,
        workspace_id: Uuid::from_u128(1),
        member_id: Uuid::from_u128(2),
        token_id: None,
        scopes: vec![],
    };
    for (raw, message) in [
        ("", "q must contain at least 2 characters"),
        ("q=ab&channel=bad", "invalid channel id"),
        ("q=ab&author=bad", "invalid author id"),
        ("q=ab&from=abc", "invalid from timestamp"),
        ("q=ab&from=-1", "invalid from timestamp"),
        ("q=ab&to=-5", "invalid to timestamp"),
        ("q=ab&from=1000&to=1000", "from must be earlier than to"),
        ("q=ab&from=2000&to=1000", "from must be earlier than to"),
        ("q=ab&cursor=%25%25%25", "invalid cursor"),
    ] {
        let response = routes::search::messages(
            State(state.clone()),
            Extension(principal.clone()),
            Path(principal.workspace_id.to_string()),
            Query(query(raw)),
            None,
            RawQuery(Some(raw.into())),
        )
        .await
        .expect_err("invalid search")
        .into_response();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{raw}");
        let bytes = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"error": {"message": message}}),
            "{raw}"
        );
    }
}
