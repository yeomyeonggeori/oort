//! Privacy-preserving mention re-notification request endpoint (ADR-0199 증보 3 R4, #7508 A1).
//!
//! ```text
//! POST /v1/workspaces/{ws}/messages/{id}/mention-renotify
//! ```
//!
//! Full human app session only (`FullPersonSession`, absent from agent,
//! developer-token, push-fetch, push-action, and signed-host route tables).
//! Never reads or branches on the target recipient's read cursor, inbox state,
//! notification preferences, or channel presence; always answers the same
//! `202 Accepted` once objective source-message eligibility and requester quota
//! pass. Zero outbox / push / webhook / realtime fan-out.

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use chrono::{DateTime, SecondsFormat, Utc};
use momo_auth::{Principal, PrincipalKind};
use momo_db::audit::{write_audit, AuditEntry};
use momo_messaging::{
    request_mention_renotify_in_tx, MentionRenotifyOutcome, MentionRenotifyReceipt,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::{agent_tenant_tx, audit_via_token_id, settle_db, DbRejectable};
use crate::AppState;

const AUDIT_ACTION: &str = "mention_renotify.requested";
const AUDIT_SCHEMA: &str = "momo.mention_renotify.requested.v1";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MentionRenotifyRequest {
    pub client_request_id: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MentionRenotifyResponse {
    pub status: &'static str,
    pub message_id: String,
    pub requested_at: String,
    pub expires_at: String,
}

fn iso(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Micros, true)
}

fn invalid_request(message: &'static str) -> ApiError {
    ApiError::coded(StatusCode::BAD_REQUEST, "invalid_request", message)
}

fn forbidden(message: &'static str) -> ApiError {
    ApiError::coded(StatusCode::FORBIDDEN, "forbidden", message)
}

/// `POST /v1/workspaces/{ws}/messages/{id}/mention-renotify`
pub async fn request(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, message)): Path<(String, String)>,
    body: Bytes,
) -> Result<(StatusCode, Json<MentionRenotifyResponse>), ApiError> {
    if principal.kind != PrincipalKind::Human || full_person_session.is_none() {
        return Err(forbidden(
            "mention re-notification requires a full human session",
        ));
    }

    let workspace_id =
        Uuid::parse_str(&workspace).map_err(|_| invalid_request("invalid workspace id"))?;
    if workspace_id != principal.workspace_id {
        return Err(forbidden("workspace scope mismatch"));
    }
    let message_id =
        Uuid::parse_str(&message).map_err(|_| invalid_request("invalid message id"))?;

    let parsed: MentionRenotifyRequest = serde_json::from_slice(&body)
        .map_err(|_| invalid_request("request body must carry only clientRequestId"))?;
    let client_request_id = Uuid::parse_str(&parsed.client_request_id)
        .map_err(|_| invalid_request("invalid clientRequestId"))?;

    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<MentionRenotifyReceipt> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match request_mention_renotify_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    message_id,
                    client_request_id,
                )
                .await?
                {
                    MentionRenotifyOutcome::Accepted(receipt) => {
                        if !receipt.replayed {
                            write_audit(
                                conn,
                                &AuditEntry::new(workspace_id, AUDIT_ACTION)
                                    .by(member_id)
                                    .target("mention_renotify_request", receipt.id)
                                    .via_token(via_token)
                                    .with_schema(
                                        AUDIT_SCHEMA,
                                        serde_json::json!({
                                            "channelId": receipt.channel_id,
                                            "messageId": receipt.message_id,
                                            "requestedAt": iso(receipt.requested_at),
                                        }),
                                    ),
                            )
                            .await?;
                        }
                        Ok(Ok(receipt))
                    }
                    MentionRenotifyOutcome::NotActiveHuman => {
                        Ok(Err(forbidden("not an active human workspace member")))
                    }
                    MentionRenotifyOutcome::MessageNotFound => Ok(Err(ApiError::coded(
                        StatusCode::NOT_FOUND,
                        "message_not_found",
                        "message not found",
                    ))),
                    MentionRenotifyOutcome::NotAuthor => Ok(Err(forbidden(
                        "only the message author may request a mention re-notification",
                    ))),
                    MentionRenotifyOutcome::Ineligible => Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "renotify_ineligible",
                        "message is not eligible for mention re-notification",
                    ))),
                    MentionRenotifyOutcome::AlreadyRequested => Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "already_requested",
                        "mention re-notification was already requested for this message",
                    ))),
                    MentionRenotifyOutcome::RequestIdConflict => Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "request_id_conflict",
                        "clientRequestId was already used for another message",
                    ))),
                    MentionRenotifyOutcome::RateLimited {
                        retry_after_seconds,
                    } => Ok(Err(ApiError::coded(
                        StatusCode::TOO_MANY_REQUESTS,
                        "rate_limit_exceeded",
                        "mention re-notification limit exceeded",
                    )
                    .with_retry_after(retry_after_seconds))),
                }
            })
        })
        .await;

    let receipt = settle_db("mention_renotify.request", outcome)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(MentionRenotifyResponse {
            status: "accepted",
            message_id: receipt.message_id.to_string(),
            requested_at: iso(receipt.requested_at),
            expires_at: iso(receipt.expires_at),
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_body_denies_unknown_fields() {
        let valid = br#"{"clientRequestId":"01950000-0000-7000-8000-000000000001"}"#;
        let parsed: MentionRenotifyRequest = serde_json::from_slice(valid).expect("valid");
        assert_eq!(
            parsed.client_request_id,
            "01950000-0000-7000-8000-000000000001"
        );

        for rejected in [
            br#"{"clientRequestId":"01950000-0000-7000-8000-000000000001","targetMemberId":"01950000-0000-7000-8000-000000000002"}"#.as_slice(),
            br#"{"clientRequestId":"01950000-0000-7000-8000-000000000001","note":"ping"}"#.as_slice(),
            br#"{}"#.as_slice(),
            br#"{"client_request_id":"01950000-0000-7000-8000-000000000001"}"#.as_slice(),
        ] {
            assert!(
                serde_json::from_slice::<MentionRenotifyRequest>(rejected).is_err(),
                "must reject unknown or missing field: {}",
                String::from_utf8_lossy(rejected)
            );
        }
    }

    #[test]
    fn response_wire_shape_matches_adr_r4() {
        let dto = MentionRenotifyResponse {
            status: "accepted",
            message_id: "01950000-0000-7000-8000-000000000002".to_string(),
            requested_at: "2026-12-15T12:00:00.000000Z".to_string(),
            expires_at: "2026-12-16T12:00:00.000000Z".to_string(),
        };
        let value = serde_json::to_value(dto).expect("serialize");
        assert_eq!(
            value,
            serde_json::json!({
                "status": "accepted",
                "messageId": "01950000-0000-7000-8000-000000000002",
                "requestedAt": "2026-12-15T12:00:00.000000Z",
                "expiresAt": "2026-12-16T12:00:00.000000Z",
            })
        );
    }
}
