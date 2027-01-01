//! Workspace message search (B1.2) — `GET /v1/workspaces/{ws}/search/messages`,
//! the Swift path verbatim (`SearchRoutes.swift:16`).
//!
//! Read-only by construction: no outbox row, no audit row, no write of any kind
//! (Swift says the same in its header). The tenant transaction exists purely to
//! carry the RLS GUC.
//!
//! Two guards, both Swift's, both before the query:
//!   * `q` must be at least 2 characters — a single-character trigram query is a
//!     table scan wearing an index's clothes;
//!   * a malformed `cursor` is a 400, not a silent restart from page 1, because
//!     silently restarting makes a paging bug look like duplicate results.
//!
//! Membership is enforced *inside* the query (a JOIN on `membership`), not by
//! filtering afterwards, so search can never become a read-side hole around a
//! private channel. See `momo_messaging::search` for the pg_trgm reasoning.
//!
//! ## The optional `channel=` scope (#1931 / BT-3)
//!
//! `channel=<uuid>` narrows the search to one channel. Three guards, in this
//! order, and the order is the existing route's:
//!   1. the workspace scope and the caller's active workspace role — unchanged,
//!      and still first, so a non-member never learns whether a channel id
//!      resolves;
//!   2. the caller's **channel** membership, checked explicitly with
//!      `is_channel_member`. RLS plus the membership JOIN already make an
//!      unauthorized channel return nothing, so this check does not decide what
//!      the caller may read — it decides what they are *told*. An empty 200
//!      would answer "this channel has no matches" for a channel they may not
//!      read at all, and that is a membership oracle. A **404** is the answer,
//!      and it is the same 404 a channel that does not exist gets: both come
//!      from `is_channel_member` returning false, so the two cases are
//!      indistinguishable by construction rather than by care (`reminder.rs`
//!      makes the same choice for the same reason);
//!   3. the cursor's sealed scope (`SearchScope::accept_cursor`).
//!
//! ## Agent bearers: unchanged, deliberately
//!
//! `GET …/search/messages` is **absent** from `momo_auth::required_agent_scope`,
//! so no agent credential reaches this route in either scope, and #1931 does not
//! change that. The allow-list is closed by default (`agent_scope.rs`): adding a
//! query parameter to a human route is not a reason to open it to agents, and
//! ADR-0173 opened exactly two reads (`messages`, `replies`) and named neither
//! search. Removing search from an agent's reach is equally out of scope — it is
//! already out of reach. So: no edit to the table, and this paragraph is why.
//!
//! ## Per-member rate limit (#6677)
//!
//! `GET …/search/messages` is mounted behind `rate_limit::member_write` with
//! `MemberWrite::MessageSearch` (`RATE_LIMIT_MESSAGE_SEARCH_PER_MEMBER`, default
//! 30 requests / 60 s, `0` disables) inside `auth::require_principal`. A request
//! past the caller's budget answers `429` with `Retry-After` and the standard
//! error envelope before query/cursor parsing or Postgres runs, and writes at
//! most one `rate_limit.exceeded` audit row per member per window (`surface =
//! "message_search"`). All sessions/devices of the same `member_id` share one
//! bucket; other members and other surfaces are unaffected.

use std::collections::BTreeMap;

use axum::extract::{Path, Query, RawQuery, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::{Principal, PrincipalKind};
use momo_messaging::{
    active_workspace_role, clamp_search_limit, decode_search_cursor, encode_search_cursor,
    is_channel_member, list_message_ref_stubs_for_viewer_in_tx, normalize_query,
    search_messages_within, ChannelRestriction, MessageRefStub, SearchHit, SearchPage, SearchScope,
};
use uuid::Uuid;

use crate::dev_credential::DevCredential;
use crate::dto::{SearchQuery, WorkspaceMessageSearchHitDto, WorkspaceMessageSearchResponse};
use crate::error::ApiError;
use crate::routes::messages::ref_stub_dtos;
use crate::routes::shared::{agent_tenant_tx, settle_db, workspace_scope, DbRejectable};
use crate::AppState;

fn hit_dto(hit: &SearchHit, refs: Option<&Vec<MessageRefStub>>) -> WorkspaceMessageSearchHitDto {
    WorkspaceMessageSearchHitDto {
        refs: ref_stub_dtos(refs),
        channel_id: hit.channel_id.to_string(),
        message_id: hit.message_id.to_string(),
        seq: hit.seq,
        author_member_id: hit.author_member_id.to_string(),
        // Microseconds are the cursor's precision; the wire has always been ms.
        created_at_ms: hit.created_at_micros / 1000,
        snippet: hit.snippet.clone(),
        match_offset: hit.match_offset,
    }
}

/// The only query keys a developer token's search carries (ADR-0216 증보 D18 5 · D20).
const DEV_SEARCH_QUERY_KEYS: [&str; 4] = ["q", "limit", "cursor", "channel"];

/// 400 `dev_field_not_allowed` for a developer token's query naming any other key (spelled
/// as sent: an encoded key is not decoded into an allowed one).
fn dev_query_gate(raw: Option<&str>) -> Result<(), ApiError> {
    let outside = raw
        .unwrap_or("")
        .split('&')
        .filter(|pair| !pair.is_empty())
        .any(|pair| !DEV_SEARCH_QUERY_KEYS.contains(&pair.split('=').next().unwrap_or(pair)));
    if outside {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "dev_field_not_allowed",
            "a developer token may search only with q, limit, cursor and channel",
        ));
    }
    Ok(())
}

/// `GET /v1/workspaces/{ws}/search/messages?q=&limit=&cursor=&channel=`
///
/// **A developer token (ADR-0216 증보 D17 L9 · D20)**: only the four keys above; a channel
/// restriction narrows the searched range (an argument of the statement, sealed into the
/// cursor), and a `channel=` outside it is the 404 a channel that does not exist gets.
pub async fn messages(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Query(query): Query<SearchQuery>,
    // ADR-0216 증보 D20: present only for a developer token, and only able to narrow.
    dev_credential: Option<Extension<DevCredential>>,
    RawQuery(raw_query): RawQuery,
) -> Result<Json<WorkspaceMessageSearchResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    if dev_credential.is_some() {
        dev_query_gate(raw_query.as_deref())?;
    }
    let restricted_to: Option<Vec<Uuid>> =
        dev_credential.and_then(|Extension(credential)| credential.channel_ids);
    let scope = query
        .scope()
        .map_err(|_| ApiError::bad_request("invalid channel id"))?;
    let filters = query
        .filters()
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let needle = normalize_query(query.q.as_deref())
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let limit = clamp_search_limit(query.limit());
    let cursor = match query.cursor.as_deref() {
        None => None,
        Some(raw) => Some(
            decode_search_cursor(raw)
                .and_then(|cursor| {
                    let restriction =
                        ChannelRestriction::from_channel_ids(restricted_to.as_deref());
                    scope.accept_cursor_for(restriction, filters, cursor)
                })
                .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?,
        ),
    };

    // 사람이 읽는 답에만 실어요. 에이전트가 받는 답은 그대로예요.
    let with_refs = state.message_refs_enabled && principal.kind == PrincipalKind::Human;
    let outcome: DbRejectable<(SearchPage, BTreeMap<Uuid, Vec<MessageRefStub>>)> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let restriction = ChannelRestriction::from_channel_ids(restricted_to.as_deref());
                if active_workspace_role(conn, workspace_id, principal.member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden("not an active workspace member")));
                }
                // Layered over RLS and over the membership JOIN, not instead of
                // them: those two decide what comes back, this one decides that
                // an unreadable channel is a 404 rather than an empty page.
                // A restricted token's channel outside its list is that same 404.
                if let SearchScope::Channel(channel_id) = scope {
                    let member = is_channel_member(conn, channel_id, principal.member_id).await?;
                    if !restriction.reaches(channel_id, member) {
                        return Ok(Err(ApiError::not_found("channel not found")));
                    }
                }
                let page = search_messages_within(
                    conn,
                    workspace_id,
                    principal.member_id,
                    scope,
                    restriction,
                    filters,
                    &needle,
                    cursor,
                    limit,
                )
                .await?;
                let ids: Vec<Uuid> = page
                    .hits
                    .iter()
                    .filter(|_| with_refs)
                    .map(|hit| hit.message_id)
                    .collect();
                let refs = list_message_ref_stubs_for_viewer_in_tx(
                    conn,
                    workspace_id,
                    principal.member_id,
                    &ids,
                )
                .await?;
                Ok(Ok((page, refs)))
            })
        })
        .await;

    let (page, refs) = settle_db("search.messages", outcome)?;
    Ok(Json(WorkspaceMessageSearchResponse {
        hits: page
            .hits
            .iter()
            .map(|hit| hit_dto(hit, refs.get(&hit.message_id)))
            .collect(),
        next_cursor: page.next_cursor.as_ref().map(encode_search_cursor),
        total_count: page.total_count,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use uuid::Uuid;

    fn hit() -> SearchHit {
        SearchHit {
            channel_id: Uuid::from_u128(1),
            message_id: Uuid::from_u128(2),
            seq: 12,
            author_member_id: Uuid::from_u128(3),
            created_at_micros: 1_764_547_200_123_456,
            snippet: "…found the needle here…".into(),
            match_offset: 10,
        }
    }

    #[test]
    fn the_hit_wire_shape_matches_swift() {
        let json = serde_json::to_value(hit_dto(&hit(), None)).expect("serialize");
        assert_eq!(json["channelId"], Uuid::from_u128(1).to_string());
        assert_eq!(json["messageId"], Uuid::from_u128(2).to_string());
        assert_eq!(json["seq"], 12);
        assert_eq!(json["authorMemberId"], Uuid::from_u128(3).to_string());
        assert_eq!(json["matchOffset"], 10);
        assert_eq!(
            json["createdAtMs"], 1_764_547_200_123i64,
            "the wire is milliseconds even though the cursor keeps microseconds"
        );
    }

    /// A page with no next cursor must omit the key, not emit `null` — Swift's
    /// `encodeIfPresent` does, and clients branch on `undefined`.
    #[test]
    fn a_last_page_omits_the_cursor_key() {
        let json = serde_json::to_value(WorkspaceMessageSearchResponse {
            hits: vec![hit_dto(&hit(), None)],
            next_cursor: None,
            total_count: None,
        })
        .expect("serialize");
        assert!(json.get("nextCursor").is_none(), "{json}");
        assert!(json.get("totalCount").is_none(), "{json}");
    }

    #[test]
    fn short_queries_and_bad_cursors_are_400s() {
        let short = normalize_query(Some("a"))
            .map_err(|invalid| ApiError::bad_request(invalid.to_string()))
            .expect_err("one character");
        assert_eq!(short.status, StatusCode::BAD_REQUEST);
        assert!(short.message.contains("at least 2"), "{}", short.message);

        let bad = decode_search_cursor("%%%")
            .map_err(|invalid| ApiError::bad_request(invalid.to_string()))
            .expect_err("garbage cursor");
        assert_eq!(bad.status, StatusCode::BAD_REQUEST);
        assert_eq!(bad.message, "invalid cursor");
    }

    #[test]
    fn a_garbage_limit_falls_back_to_the_default() {
        let query = SearchQuery {
            q: Some("hi".into()),
            limit: Some("banana".into()),
            ..Default::default()
        };
        assert_eq!(clamp_search_limit(query.limit()), 20);
    }

    fn scoped(channel: Option<&str>) -> SearchQuery {
        SearchQuery {
            q: Some("hi".into()),
            channel: channel.map(str::to_string),
            ..Default::default()
        }
    }

    /// The three readings of `channel=` (#1931): absent and blank are the
    /// workspace scope the route has always had, a UUID narrows, and anything
    /// else is a 400 — never a 404, which would claim a channel was looked for.
    #[test]
    fn the_channel_parameter_has_exactly_three_readings() {
        let channel = Uuid::from_u128(0xc0ffee);
        assert_eq!(scoped(None).scope(), Ok(SearchScope::Workspace));
        assert_eq!(scoped(Some("")).scope(), Ok(SearchScope::Workspace));
        assert_eq!(scoped(Some("   ")).scope(), Ok(SearchScope::Workspace));
        assert_eq!(
            scoped(Some(&channel.to_string())).scope(),
            Ok(SearchScope::Channel(channel))
        );
        assert_eq!(
            scoped(Some(&channel.to_string().to_uppercase())).scope(),
            Ok(SearchScope::Channel(channel)),
            "Foundation renders UUIDs uppercase; the same channel is the same scope"
        );

        let rejected = scoped(Some("not-a-uuid"))
            .scope()
            .map_err(|_| ApiError::bad_request("invalid channel id"))
            .expect_err("a malformed channel id");
        assert_eq!(rejected.status, StatusCode::BAD_REQUEST);
        assert_eq!(rejected.message, "invalid channel id");
    }

    /// A cursor is bound to the walk it was minted in, and the route refuses the
    /// swap with a 400 that names the real problem.
    #[test]
    fn a_cursor_from_another_scope_is_a_400_not_a_different_page() {
        let channel = Uuid::from_u128(0xc0ffee);
        let page_one = hit().cursor(SearchScope::Channel(channel));
        let encoded = encode_search_cursor(&page_one);

        assert_eq!(
            decode_search_cursor(&encoded)
                .and_then(|cursor| SearchScope::Channel(channel).accept_cursor(cursor)),
            Ok(page_one),
            "its own scope resumes"
        );

        for swapped in [
            SearchScope::Workspace,
            SearchScope::Channel(Uuid::from_u128(1)),
        ] {
            let error = decode_search_cursor(&encoded)
                .and_then(|cursor| swapped.accept_cursor(cursor))
                .map_err(|invalid| ApiError::bad_request(invalid.to_string()))
                .expect_err("a cursor from another scope");
            assert_eq!(error.status, StatusCode::BAD_REQUEST);
            assert_eq!(
                error.message, "cursor was minted for a different search scope",
                "the client swapped scopes mid-page; \"invalid cursor\" would \
                 send them hunting for a corruption bug they do not have"
            );
        }
    }

    #[test]
    fn a_developer_tokens_query_carries_the_four_keys_and_nothing_else() {
        for allowed in [None, Some(""), Some("q=ab&limit=2&cursor=x&channel=")] {
            assert!(dev_query_gate(allowed).is_ok(), "{allowed:?}");
        }
        for outside in [
            "q=ab&muted=show",
            "q=ab&Q=ab",
            "%71=ab",
            "q=ab&channel_ids=x",
            "q=ab&author=00000000-0000-0000-0000-000000000001",
            "q=ab&from=1000",
            "q=ab&to=2000",
        ] {
            let refused = dev_query_gate(Some(outside)).expect_err(outside);
            assert_eq!(refused.status, StatusCode::BAD_REQUEST);
            assert_eq!(refused.code, Some("dev_field_not_allowed"), "{outside}");
        }
    }

    #[test]
    fn search_route_mounts_rate_limit_and_stays_closed_to_narrow_credentials() {
        let ws = Uuid::new_v4();
        let path = format!("/v1/workspaces/{ws}/search/messages");
        assert_eq!(
            momo_auth::required_agent_scope("GET", &path),
            None,
            "agent bearers must not reach message search"
        );
        assert_eq!(
            momo_auth::dev_token::required_dev_scope("GET", "/v1/workspaces/{ws}/search/messages"),
            Some("dev:search"),
            "a developer token reaches message search with dev:search alone (증보 D17 L9)"
        );
        assert!(
            !momo_auth::push_fetch_route_allowed("GET", &path, ws),
            "push-fetch tokens must not reach message search"
        );
        assert_eq!(
            momo_auth::push_action_route("GET", &path, ws),
            None,
            "push-action tokens must not reach message search"
        );
        assert!(
            !crate::work_host_auth::is_allowed_signed_path(&axum::http::Method::GET, &path),
            "signed work hosts must not reach message search"
        );

        // Pin router mounting in `lib.rs` so removing the `route_layer` fails even without PG.
        let lib_rs = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/src/lib.rs"))
            .expect("read src/lib.rs");
        let route_pos = lib_rs
            .find("\"/v1/workspaces/{ws}/search/messages\"")
            .expect("lib.rs mounts /v1/workspaces/{ws}/search/messages");
        let window: String = lib_rs[route_pos..route_pos + 240]
            .chars()
            .filter(|ch| !ch.is_whitespace())
            .collect();
        assert!(
            window.contains(
                "get(routes::search::messages).route_layer(member_write(rate_limit::MemberWrite::MessageSearch))"
            ),
            "GET …/search/messages must mount member_write(MemberWrite::MessageSearch)"
        );

        let openapi = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/openapi.yaml"
        ))
        .expect("read docs/api/openapi.yaml");
        let start = openapi
            .find("operationId: searchWorkspaceMessages")
            .expect("openapi.yaml defines searchWorkspaceMessages");
        let tail = &openapi[start..];
        let next_path = tail
            .find("\n  /v1/")
            .expect("openapi.yaml continues after searchWorkspaceMessages");
        let block = &tail[..next_path];
        assert!(
            block.contains("RATE_LIMIT_MESSAGE_SEARCH_PER_MEMBER"),
            "searchWorkspaceMessages must name RATE_LIMIT_MESSAGE_SEARCH_PER_MEMBER"
        );
        let r429 = block
            .find("\"429\":")
            .expect("searchWorkspaceMessages must declare a 429 response");
        assert!(
            block[r429..].contains("$ref: \"#/components/responses/RateLimited\""),
            "searchWorkspaceMessages 429 must reference components/responses/RateLimited"
        );
    }
}
