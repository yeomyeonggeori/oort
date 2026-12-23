//! 「만들기」 made of words alone — the send request's `expressionMake` field and the server-owned
//! `message.props.expressionMake` it becomes (ADR-0218 §22, #8136).
//!
//! ```text
//! POST …/channels/{ch}/messages   { …, "expressionMake": true }
//!   → 201  message.props.expressionMake = true
//!   → 400  { "error": { "code": "expression_make_not_allowed", … } }
//! ```
//!
//! A person fills the 「만들기」 form and sends it without a photo. The hosted expression door
//! (`momo-agent-worker`'s `hosted_door`) opens on that turn because **the server recorded that the form
//! was sent**, never because of what the text says.
//!
//! * **Only a person's full app session.** The judgement reads the positive [`FullPersonSession`] marker
//!   the auth middleware inserts for a plain access token. An agent bearer, a developer token (its own body
//!   gate refuses the key first), the human MCP, a push token and any credential added later carry no
//!   marker and are refused.
//! * **Words only.** With an attachment the request is the photo path, which needs no marker. A run binding,
//!   a stream or a refinement block are an agent's sends.
//! * **Refused, never dropped.** A dropped marker would leave the person waiting for a card that cannot come.
//! * **`appIconMake`** (ADR-0240 D2, #8158) is the same request for candidates of the person's own app icon: the same
//!   judgement, its own key and its own code, one or the other and never both. Refused while the feature is off.
//! * **Not a grant.** The marker decides nothing about delivery. The worker proves the rest from the rows
//!   when the turn runs ([`momo_messaging::trigger_make_request_in_tx`]), after the operator's switch.

use axum::http::StatusCode;
use momo_auth::{Principal, PrincipalKind};
use momo_messaging::MakeRequest;
use serde_json::Value;

use crate::dto::SendMessageRequest;
use crate::error::ApiError;

/// The machine code of the one refusal.
pub(crate) const REFUSAL_CODE: &str = "expression_make_not_allowed";
/// Its sentence. Names no reason, and stays out of the web composer's `routing` probe vocabulary
/// (`messages::thread_root_rejection` documents the probe).
pub(crate) const REFUSAL_MESSAGE: &str =
    "expressionMake is for a person's own app session, on a text message without attachments";

/// The same for `appIconMake`.
pub(crate) const ICON_REFUSAL_CODE: &str = "app_icon_make_not_allowed";
pub(crate) const ICON_REFUSAL_MESSAGE: &str =
    "appIconMake is for a person's own app session, on a text message without attachments, where app icons are made";

/// Is this send a words-only 「만들기」 request, and for what? `Ok(None)` when both fields are absent or `false` (the same
/// request). A pure judgement of the request and its credential: it runs before any connection is taken.
pub(crate) fn judge(
    request: &SendMessageRequest,
    principal: &Principal,
    full_person_session: bool,
    app_icons: bool,
) -> Result<Option<MakeRequest>, ApiError> {
    let asked = match (
        request.expression_make.unwrap_or(false),
        request.app_icon_make.unwrap_or(false),
    ) {
        (false, false) => return Ok(None),
        (_, true) => MakeRequest::AppIcon,
        (true, false) => MakeRequest::Expression,
    };
    let one_thing = !request.expression_make.unwrap_or(false) || asked == MakeRequest::Expression;
    let made_here = asked == MakeRequest::Expression || app_icons;
    let a_persons_session = full_person_session && principal.kind == PrincipalKind::Human;
    let words_only = matches!(request.message_type.as_deref(), None | Some("text"))
        && request
            .body
            .as_deref()
            .is_some_and(|body| !body.trim().is_empty())
        && request.attachment_ids.as_ref().is_none_or(Vec::is_empty)
        && request.run_id.is_none()
        && request.stream.is_none()
        && request.harness_refine.is_none();
    if a_persons_session && words_only && one_thing && made_here {
        return Ok(Some(asked));
    }
    tracing::debug!(
        a_persons_session,
        words_only,
        ?asked,
        "send refused: a make request that is not allowed"
    );
    let (code, message) = match asked {
        MakeRequest::Expression => (REFUSAL_CODE, REFUSAL_MESSAGE),
        MakeRequest::AppIcon => (ICON_REFUSAL_CODE, ICON_REFUSAL_MESSAGE),
    };
    Err(ApiError::coded(StatusCode::BAD_REQUEST, code, message))
}

/// Write the marker — the key's one writer, called after the client's props lost every server-owned key.
pub(crate) fn stamp_props(props: &mut Value, asked: MakeRequest) {
    if !props.is_object() {
        *props = Value::Object(serde_json::Map::new());
    }
    if let Some(object) = props.as_object_mut() {
        object.insert(asked.prop().to_string(), Value::Bool(true));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use uuid::Uuid;

    fn principal(kind: PrincipalKind) -> Principal {
        Principal {
            kind,
            member_id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            token_id: None,
            scopes: vec!["messages:write".to_string()],
        }
    }

    fn request(extra: Value) -> SendMessageRequest {
        let mut body = json!({
            "clientMsgId": Uuid::from_u128(3),
            "body": "움직이는 팀 이모티콘을 만들어 주세요.",
            "expressionMake": true,
        });
        for (key, value) in extra.as_object().expect("object") {
            body[key] = value.clone();
        }
        serde_json::from_value(body).expect("a send request")
    }

    fn refused(result: Result<Option<MakeRequest>, ApiError>) -> bool {
        refused_as(REFUSAL_CODE, result)
    }

    fn refused_as(code: &str, result: Result<Option<MakeRequest>, ApiError>) -> bool {
        match result {
            Err(error) => {
                assert_eq!(error.status, StatusCode::BAD_REQUEST);
                assert_eq!(error.code, Some(code));
                assert!(!error.message.contains("routing"));
                true
            }
            Ok(_) => false,
        }
    }

    /// Who may say it: a person's full app session and nobody else. Drop either half of
    /// `a_persons_session` and one of the refusals here turns into an `Ok(Some(MakeRequest::Expression))`.
    #[test]
    fn only_a_persons_full_session_may_mark_a_make_request() {
        let words = request(json!({}));
        assert!(matches!(
            judge(&words, &principal(PrincipalKind::Human), true, true),
            Ok(Some(MakeRequest::Expression))
        ));
        assert!(refused(judge(
            &words,
            &principal(PrincipalKind::Human),
            false,
            true
        )));
        assert!(refused(judge(
            &words,
            &principal(PrincipalKind::Agent),
            false,
            true
        )));
        assert!(refused(judge(
            &words,
            &principal(PrincipalKind::Agent),
            true,
            true
        )));
        // Yesterday's request is judged by nothing here, whoever sends it.
        for value in [json!(false), Value::Null] {
            let old = request(json!({ "expressionMake": value }));
            assert!(matches!(
                judge(&old, &principal(PrincipalKind::Agent), false, true),
                Ok(None)
            ));
        }
    }

    #[test]
    fn a_marked_send_is_words_and_nothing_else() {
        let person = principal(PrincipalKind::Human);
        for extra in [
            json!({ "attachmentIds": [Uuid::from_u128(9)] }),
            json!({ "runId": Uuid::from_u128(9) }),
            json!({ "stream": { "rev": 0, "streaming": true } }),
            json!({ "type": "system" }),
            json!({ "body": "  " }),
            json!({ "body": null }),
        ] {
            assert!(
                refused(judge(&request(extra.clone()), &person, true, true)),
                "{extra}"
            );
        }
        for extra in [json!({ "type": "text" }), json!({ "attachmentIds": [] })] {
            assert!(
                matches!(
                    judge(&request(extra.clone()), &person, true, true),
                    Ok(Some(MakeRequest::Expression))
                ),
                "{extra}"
            );
        }
    }

    /// A JSON boolean, which the client's flat string map cannot spell.
    #[test]
    fn the_marker_is_a_boolean_beside_the_senders_own_props() {
        let mut props = json!({ "note": "kept" });
        stamp_props(&mut props, MakeRequest::Expression);
        assert_eq!(props, json!({ "note": "kept", "expressionMake": true }));
    }

    /// ADR-0240 D2 (#8158): the same judgement under its own key and code, never both, and only where icons are made.
    #[test]
    fn an_app_icon_request_is_judged_the_same_way_and_alone() {
        let icon = |extra: Value| {
            let mut body = json!({ "expressionMake": false, "appIconMake": true });
            for (key, value) in extra.as_object().expect("object") {
                body[key] = value.clone();
            }
            request(body)
        };
        let person = principal(PrincipalKind::Human);
        let no = |result| refused_as(ICON_REFUSAL_CODE, result);
        assert!(matches!(
            judge(&icon(json!({})), &person, true, true),
            Ok(Some(MakeRequest::AppIcon))
        ));
        assert!(
            no(judge(&icon(json!({})), &person, true, false)),
            "not made here"
        );
        assert!(no(judge(&icon(json!({})), &person, false, true)));
        assert!(no(judge(
            &icon(json!({})),
            &principal(PrincipalKind::Agent),
            true,
            true
        )));
        for extra in [
            json!({ "expressionMake": true }),
            json!({ "attachmentIds": [Uuid::from_u128(9)] }),
            json!({ "body": "  " }),
        ] {
            assert!(
                no(judge(&icon(extra.clone()), &person, true, true)),
                "{extra}"
            );
        }
        let mut props = json!({});
        stamp_props(&mut props, MakeRequest::AppIcon);
        assert_eq!(props, json!({ "appIconMake": true }));
    }
}
