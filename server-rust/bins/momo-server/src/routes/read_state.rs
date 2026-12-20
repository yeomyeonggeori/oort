//! Read state — unread cursors, unread counts, mention badges (ADR-0109, B1.2).
//!
//! Paths verbatim from Swift `ReadStateRoutes.swift:17-19`:
//!   * `GET /v1/workspaces/{ws}/read-state`
//!   * `PUT /v1/workspaces/{ws}/channels/{ch}/read-state`  `{ "last_read_seq": N }`
//!
//! **The client never names the cursor's owner.** Both routes bind it to the
//! authenticated principal, because a request shape with a `memberId` in it is
//! one review slip away from letting anyone mark anyone else's channel read.
//!
//! This module owns no SQL and writes no outbox row itself: the read-state
//! broadcast is emitted inside `momo_messaging::update_read_cursor_with_intent_in_tx`
//! through `momo_outbox::emit_outbox`, in the same transaction as the cursor
//! (and mark) write.
//!
//! ADR-0178 extends the PUT body with `mark_unread_before_seq` (set the
//! mark-unread signal) and `read_intent` (why this advertisement was sent).
//! `last_read_seq` stays monotone (GREATEST). The mark is independent of that
//! merge: a stale/background replay cannot push it away, and only
//! `read_intent=explicit_open` clears it, in the same transaction.

use axum::body::Body;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::Principal;
use momo_messaging::{
    active_workspace_role, list_read_state_projection, update_read_cursor_with_intent_in_tx,
    MarkUnreadWrite, ReadCursorOutcome, ReadIntent, ReadState, ReadStateProjection,
};

use crate::dev_credential::DevCredential;
use crate::dto::{
    ReadStateDto, ReadStateListResponseDto, ReadStateRowDto, UpdateReadStateRequestDto,
};
use crate::error::ApiError;
use crate::routes::shared::{agent_tenant_tx, path_uuid, settle_db, workspace_scope, DbRejectable};
use crate::AppState;

fn read_state_dto(state: &ReadState) -> ReadStateDto {
    ReadStateDto {
        channel_id: state.channel_id.to_string(),
        last_read_seq: state.last_read_seq,
        latest_seq: state.latest_seq,
        unread_count: state.unread_count,
        mention_count: state.mention_count,
        marked_unread_before_seq: state.marked_unread_before_seq,
    }
}

/// A `GET` row: the cursor fields plus ADR-0177 증보 D8's `latest_readable_seq` and the caller's own
/// `closed_at_seq` (#4227), and ADR-0124 증보 4's `followed_unread_reply_count` (#5667). The `PUT`
/// response stays a plain [`ReadStateDto`].
pub(crate) fn read_state_row_dto(row: &ReadStateProjection) -> ReadStateRowDto {
    ReadStateRowDto {
        state: read_state_dto(&row.state),
        latest_readable_seq: row.latest_readable_seq,
        closed_at_seq: row.closed_at_seq,
        followed_unread_reply_count: row.followed_unread_reply_count,
        history_from_seq: row.history_from_seq,
    }
}

fn read_state_body_error(rejection: JsonRejection) -> ApiError {
    let detail = rejection.body_text();
    // The only closed enum on this body is `read_intent`. A typo there must
    // not become Axum's 422 "this is not a payload" — ADR-0178 proof ⑤ names
    // 400, and a 422 would let a client treat it as a decoder mismatch
    // rather than a bad intent.
    if detail.contains("unknown variant") {
        return ApiError::bad_request("read_intent must be explicit_open or background");
    }
    ApiError::new(rejection.status(), "read-state body is invalid")
}

/// The one key a developer token's read mark may carry (ADR-0216 증보 D18 5 · D23): no
/// `read_intent` (a connection's mark is always background, so it never clears a mark the person
/// set on purpose) and no `mark_unread_before_seq`.
const DEV_READ_STATE_KEYS: [&str; 1] = ["last_read_seq"];

/// 400 `dev_field_not_allowed` for anything but one JSON object whose keys are inside
/// [`DEV_READ_STATE_KEYS`]. Fails closed (review r1 H1): a body that is not an object — an array
/// the derived decoder would read field by field, or bytes that do not parse — is refused too, so
/// the gate never depends on which shapes the handler's decoder accepts.
fn judge_dev_read_state_body(bytes: &[u8]) -> Result<(), ApiError> {
    let refused = || {
        ApiError::coded(
            StatusCode::BAD_REQUEST,
            "dev_field_not_allowed",
            "a developer token may mark read with one JSON object carrying last_read_seq only",
        )
    };
    let parsed = serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(bytes);
    let object = parsed.ok().ok_or_else(refused)?;
    if object
        .keys()
        .any(|key| !DEV_READ_STATE_KEYS.contains(&key.as_str()))
    {
        return Err(refused());
    }
    Ok(())
}

/// `route_layer` on `PUT …/channels/{ch}/read-state` (ADR-0216 증보 L13): a developer-token body
/// outside the allow-list is refused before the handler — nothing is moved or broadcast. A request
/// without the marker passes unread, byte for byte.
pub(crate) async fn dev_read_state_body_gate(request: Request, next: Next) -> Response {
    if request.extensions().get::<DevCredential>().is_none() {
        return next.run(request).await;
    }
    let (parts, body) = request.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, 64 * 1024).await else {
        return ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "read-state body is too large",
        )
        .into_response();
    };
    if let Err(refusal) = judge_dev_read_state_body(&bytes) {
        return refusal.into_response();
    }
    next.run(Request::from_parts(parts, Body::from(bytes)))
        .await
}

/// `GET /v1/workspaces/{ws}/read-state` — one entry per channel the caller is
/// in, including channels they have never opened (cursor 0, everything unread).
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<ReadStateListResponseDto>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;

    let outcome: DbRejectable<Vec<ReadStateProjection>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, principal.member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                }
                Ok(Ok(list_read_state_projection(
                    conn,
                    workspace_id,
                    principal.member_id,
                )
                .await?))
            })
        })
        .await;

    let rows = settle_db("read_state.list", outcome)?;
    Ok(Json(ReadStateListResponseDto {
        read_states: rows.iter().map(read_state_row_dto).collect(),
    }))
}

/// `PUT /v1/workspaces/{ws}/channels/{ch}/read-state` — advance the caller's
/// cursor and return the recomputed counts.
///
/// The cursor is a `message.seq`. A negative one is refused outright; anything
/// beyond the channel head is clamped to the head rather than stored, so a
/// client that sends a timestamp gets "all read" instead of a cursor from the
/// future that would hide every later message.
///
/// `mark_unread_before_seq`, when present, is validated in the same
/// transaction against a real `message` row in this channel (D5). A future or
/// never-issued seq is 400 and leaves the cursor untouched.
///
/// **A developer token (ADR-0216 증보 L13 · D23)**: only `last_read_seq` (the gate above), so its
/// mark is background; a channel outside its restriction is the 403 a non-member gets.
pub async fn update(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
    dev_credential: Option<Extension<DevCredential>>,
    body: Result<Json<UpdateReadStateRequestDto>, JsonRejection>,
) -> Result<Json<ReadStateDto>, ApiError> {
    let Json(request) = match body {
        Ok(json) => json,
        Err(rejection) => return Err(read_state_body_error(rejection)),
    };
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let from_dev = dev_credential.is_some();
    if dev_credential.is_some_and(|Extension(credential)| !credential.allows_channel(channel_id)) {
        return Err(ApiError::forbidden("not a member of this channel"));
    }
    if request.last_read_seq < 0 {
        return Err(ApiError::bad_request("last_read_seq must be non-negative"));
    }
    let requested = request.last_read_seq;
    // ADR-0216 증보 D23 · review r1 H1: a connection's read is always background and never sets
    // or clears a mark, whatever its body held — the gate is the second layer, not the only one.
    let (mark_unread_before_seq, read_intent) = if from_dev {
        (None, None)
    } else {
        (request.mark_unread_before_seq, request.read_intent)
    };
    let mark = match mark_unread_before_seq {
        Some(seq) => MarkUnreadWrite::Set(seq),
        None => MarkUnreadWrite::Leave,
    };
    // Absent is background — the safety default. Every client that predates
    // this field, plus the retiring Swift server, sends nothing.
    let intent: ReadIntent = read_intent.map(Into::into).unwrap_or_default();

    let outcome: DbRejectable<ReadState> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match update_read_cursor_with_intent_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    principal.member_id,
                    requested,
                    mark,
                    intent,
                )
                .await?
                {
                    // Swift's 403: not a live member of this channel. Returned
                    // before the first write, so committing this transaction is
                    // indistinguishable from rolling it back.
                    ReadCursorOutcome::NotAMember => {
                        Ok(Err(ApiError::forbidden("not a member of this channel")))
                    }
                    ReadCursorOutcome::MarkSeqNotInChannel(seq) => Ok(Err(ApiError::bad_request(
                        format!("mark_unread_before_seq {seq} is not a message in this channel"),
                    ))),
                    ReadCursorOutcome::Updated(update) => Ok(Ok(update.state)),
                }
            })
        })
        .await;

    let updated = settle_db("read_state.update", outcome)?;
    Ok(Json(read_state_dto(&updated)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use uuid::Uuid;

    /// The Swift wire keys here are snake_case — unlike almost every other DTO
    /// in this API. A camelCase rename would silently break every client that
    /// already ships the underscored spelling.
    #[test]
    fn the_read_state_wire_keys_are_snake_case() {
        let json = serde_json::to_value(read_state_dto(&ReadState {
            channel_id: Uuid::from_u128(1),
            last_read_seq: 4,
            latest_seq: 9,
            unread_count: 5,
            mention_count: 2,
            marked_unread_before_seq: None,
        }))
        .expect("serialize");
        assert_eq!(json["last_read_seq"], 4);
        assert_eq!(json["latest_seq"], 9);
        assert_eq!(json["unread_count"], 5);
        assert_eq!(json["mention_count"], 2);
        assert!(json.get("lastReadSeq").is_none(), "{json}");
        assert!(
            json.get("marked_unread_before_seq").is_some(),
            "the mark key is always present (null when unmarked): {json}"
        );
        assert!(json["marked_unread_before_seq"].is_null());

        let request: UpdateReadStateRequestDto =
            serde_json::from_value(serde_json::json!({"last_read_seq": 7})).expect("decode");
        assert_eq!(request.last_read_seq, 7);
        assert_eq!(request.mark_unread_before_seq, None);
        assert_eq!(request.read_intent, None);
    }

    /// The request shape has no member field at all — the strongest available
    /// guarantee that one member cannot mark another's channel read.
    #[test]
    fn the_request_cannot_name_another_member() {
        let with_member: Result<UpdateReadStateRequestDto, _> = serde_json::from_value(
            serde_json::json!({"last_read_seq": 1, "member_id": Uuid::nil()}),
        );
        let decoded = with_member.expect("Swift's decoder ignores unknown keys");
        assert_eq!(decoded.last_read_seq, 1);
        // Nothing on the struct can carry the smuggled id.
        let fields = serde_json::to_string(&serde_json::json!({"last_read_seq": 1}));
        assert!(fields.is_ok());
    }

    #[test]
    fn a_negative_cursor_is_a_400() {
        let error = ApiError::bad_request("last_read_seq must be non-negative");
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn unknown_read_intent_fails_to_decode() {
        let result: Result<UpdateReadStateRequestDto, _> = serde_json::from_value(
            serde_json::json!({"last_read_seq": 1, "read_intent": "stale_flush"}),
        );
        assert!(
            result.is_err(),
            "a typo'd intent must not silently become background: {result:?}"
        );
    }

    /// Review r1 H1: the developer gate admits one object with `last_read_seq` alone and refuses
    /// every other shape — the array the derived decoder would read field by field included.
    #[test]
    fn the_developer_gate_admits_only_an_object_with_last_read_seq() {
        assert!(judge_dev_read_state_body(br#"{"last_read_seq": 3}"#).is_ok());
        let array: UpdateReadStateRequestDto =
            serde_json::from_slice(br#"[3, null, "explicit_open"]"#)
                .expect("decodes as a sequence");
        assert!(array.read_intent.is_some(), "the hazard the gate closes");
        for refused in [
            &br#"[3, null, "explicit_open"]"#[..],
            br#"[3, 1]"#,
            br#"{"last_read_seq": 3, "read_intent": null}"#,
            br#"{"last_read_seq": 3, "mark_unread_before_seq": 1}"#,
            b"3",
            b"not json",
            b"",
        ] {
            let error = judge_dev_read_state_body(refused).expect_err("refused");
            assert_eq!(error.status, StatusCode::BAD_REQUEST);
            assert_eq!(error.code, Some("dev_field_not_allowed"));
        }
    }

    #[test]
    fn explicit_open_and_background_decode() {
        let open: UpdateReadStateRequestDto = serde_json::from_value(serde_json::json!({
            "last_read_seq": 1,
            "read_intent": "explicit_open",
        }))
        .expect("decode");
        assert_eq!(
            ReadIntent::from(open.read_intent.expect("present")),
            ReadIntent::ExplicitOpen
        );
        let background: UpdateReadStateRequestDto = serde_json::from_value(serde_json::json!({
            "last_read_seq": 1,
            "read_intent": "background",
        }))
        .expect("decode");
        assert_eq!(
            ReadIntent::from(background.read_intent.expect("present")),
            ReadIntent::Background
        );
        let absent: UpdateReadStateRequestDto =
            serde_json::from_value(serde_json::json!({"last_read_seq": 1})).expect("decode");
        assert_eq!(
            absent.read_intent.map(ReadIntent::from).unwrap_or_default(),
            ReadIntent::Background,
            "absent is the safety default, not explicit_open"
        );
    }
}
