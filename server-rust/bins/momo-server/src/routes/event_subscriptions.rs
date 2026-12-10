//! 이벤트 구독 — the four outbound management operations (#1222 / T13).
//!
//! ```text
//! GET    /v1/workspaces/{ws}/event-subscriptions        list
//! POST   /v1/workspaces/{ws}/event-subscriptions        create  201 + the one-time signing secret
//! PUT    /v1/workspaces/{ws}/event-subscriptions/{id}   update
//! DELETE /v1/workspaces/{ws}/event-subscriptions/{id}   delete
//! ```
//!
//! Ports Swift `Routes/EventSubscriptionRoutes.swift`. The client contract is
//! already deployed: `packages/momo-core/src/features/settings/eventSubscriptions.ts`
//! and `clients/web/src/features/settings/EventSubscriptionSection.tsx`.
//!
//! ## This surface is the only place a person controls what leaves the workspace
//!
//! Migration 033's mention and approval projections carry `body` — the message
//! text itself — to a third-party address. That makes this panel a privacy
//! control, and it is why two things here are not negotiable:
//!
//! * **the destination is checked before the row exists** ([`validate_url`]),
//!   because a subscription that can never deliver is a promise the panel would
//!   render as working;
//! * **the secret is answered once**. `secret_ref` is derivation material and
//!   the secret is computed, never stored. Nothing in this module logs a body,
//!   a URL or a failure.
//!
//! The delivery *audit* that completes the story (#1204) is the sender's, not
//! this file's: `momo_webhook::record_delivery_audit`, called by
//! `bins/momo-webhook-sender`.
//!
//! ## Authorization runs twice, on purpose
//!
//! Create and update do caller-controlled **DNS** work (the SSRF guard resolves
//! the operator's host). That must not happen for a caller who is not an admin,
//! so the role is checked before validation *and* again inside the write
//! transaction under `active_workspace_role` — a concurrent demotion then fails
//! closed rather than landing a row.

use axum::extract::{Path, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::{active_workspace_role, Principal};
use momo_db::audit::{write_audit, AuditEntry};
use momo_webhook::{
    create_subscription, delete_subscription, list_subscriptions, load_subscription_format,
    masked_subscription_url, seal_subscription_url, update_subscription, validated_kinds,
    OutboundUrl, OutboundUrlError, SubscriptionDestination, SubscriptionFormat, SubscriptionRow,
    SubscriptionUrlError, SystemHostResolver, UpdateDestination,
};
use uuid::Uuid;

use crate::dto::{
    CreateEventSubscriptionRequest, CreatedEventSubscriptionResponse, EventSubscriptionDto,
    EventSubscriptionResponse, EventSubscriptionsResponse, UpdateEventSubscriptionRequest,
};
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, require_human, settle_db,
    workspace_scope, DbRejectable,
};
use crate::AppState;

const SIGNATURE_VERSION: &str = "v1";
const ALGORITHM: &str = "HMAC-SHA256";

fn subscription_dto(row: SubscriptionRow) -> EventSubscriptionDto {
    let url = row.display_url();
    EventSubscriptionDto {
        id: row.id.to_string(),
        workspace_id: row.workspace_id.to_string(),
        format: row.format.as_str(),
        url,
        url_masked: row.url_masked,
        event_kinds: row.event_kinds,
        enabled: row.enabled,
        delivery_failure_count: row.delivery_failure_count,
        disabled_at_ms: row.disabled_at.map(epoch_ms),
        disabled_reason: row.disabled_reason,
        created_by: row.created_by.to_string(),
        updated_by: row.updated_by.to_string(),
        created_at_ms: epoch_ms(row.created_at),
        updated_at_ms: epoch_ms(row.updated_at),
    }
}

fn parse_format(raw: Option<&str>) -> Result<SubscriptionFormat, ApiError> {
    match raw {
        None => Ok(SubscriptionFormat::Oort),
        Some(value) => SubscriptionFormat::parse(value).ok_or_else(|| {
            ApiError::coded(
                StatusCode::BAD_REQUEST,
                "invalid_subscription_format",
                "format must be oort, slack, or discord",
            )
        }),
    }
}

async fn authorize(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    let role = active_workspace_role(conn, workspace_id, member_id).await?;
    Ok(match role {
        Some(role) if role.is_admin() => Ok(()),
        _ => Err(ApiError::forbidden(
            "event subscriptions require a human admin",
        )),
    })
}

/// The pre-transaction role check, so caller-controlled DNS work is never done
/// for a caller who could not have used the result.
async fn preauthorize(
    state: &AppState,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<(), ApiError> {
    let outcome: DbRejectable<()> = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move { authorize(conn, workspace_id, member_id).await })
    })
    .await;
    settle_db("event_subscriptions.authorize", outcome)
}

/// Run the format + SSRF guard and turn each refusal into the sentence and
/// machine `error.code` an admin/client can act on.
async fn validate_url_for_format(
    state: &AppState,
    raw: &str,
    format: SubscriptionFormat,
) -> Result<OutboundUrl, ApiError> {
    let allow_http = state.webhook.allow_development_http;
    let url = momo_webhook::validated_url_for_format(raw, format, allow_http)
        .map_err(subscription_url_error)?;
    momo_webhook::validated_resolved_addresses(&url, &SystemHostResolver)
        .await
        .map_err(|error| subscription_url_error(SubscriptionUrlError::Url(error)))?;
    Ok(url)
}

fn subscription_url_error(error: SubscriptionUrlError) -> ApiError {
    match error {
        SubscriptionUrlError::InvalidSlackDestination => ApiError::coded(
            StatusCode::BAD_REQUEST,
            "invalid_slack_webhook_url",
            error.to_string(),
        ),
        SubscriptionUrlError::InvalidDiscordDestination => ApiError::coded(
            StatusCode::BAD_REQUEST,
            "invalid_discord_webhook_url",
            error.to_string(),
        ),
        SubscriptionUrlError::Url(url_err) => url_error(url_err),
    }
}

fn url_error(error: OutboundUrlError) -> ApiError {
    let code = match error {
        OutboundUrlError::InvalidUrl => "invalid_webhook_url",
        OutboundUrlError::InsecureHttp => "webhook_url_insecure_http",
        OutboundUrlError::PrivateAddress => "webhook_url_private_address",
        OutboundUrlError::ResolutionFailed => "webhook_url_resolution_failed",
    };
    ApiError::coded(StatusCode::BAD_REQUEST, code, error.to_string())
}

/// The audit line every mutation writes. Plaintext `url` is deliberately absent:
/// for `slack`/`discord` formats only `url_masked` (`host/••••XXXX`) is recorded,
/// never the secret URL itself.
#[allow(clippy::too_many_arguments)]
fn audit_entry(
    workspace_id: Uuid,
    action: &str,
    subscription_id: Uuid,
    member_id: Uuid,
    via_token: Option<Uuid>,
    format: SubscriptionFormat,
    url_masked: Option<&str>,
    event_kinds: &[String],
    enabled: bool,
) -> AuditEntry {
    let mut detail = serde_json::json!({
        "format": format.as_str(),
        "event_kinds": event_kinds,
        "enabled": enabled,
    });
    if let Some(masked) = url_masked {
        detail["url_masked"] = serde_json::Value::String(masked.to_string());
    }
    AuditEntry::new(workspace_id, action)
        .by(member_id)
        .target("event_subscription", subscription_id)
        .via_token(via_token)
        .with_schema("momo.event_subscription.audit.v1", detail)
}

pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<EventSubscriptionsResponse>, ApiError> {
    require_human(&principal, "event subscriptions require a human admin")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<Vec<SubscriptionRow>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                Ok(Ok(list_subscriptions(conn, workspace_id).await?))
            })
        })
        .await;

    let rows = settle_db("event_subscriptions.list", outcome)?;
    Ok(Json(EventSubscriptionsResponse {
        event_subscriptions: rows.into_iter().map(subscription_dto).collect(),
    }))
}

pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<CreateEventSubscriptionRequest>,
) -> Result<Response, ApiError> {
    require_human(&principal, "event subscriptions require a human admin")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let format = parse_format(request.format.as_deref())?;
    preauthorize(&state, workspace_id, member_id).await?;
    let url = validate_url_for_format(&state, &request.url, format).await?;
    let event_kinds = validated_kinds(&request.event_kinds).ok_or_else(|| {
        ApiError::bad_request(
            "eventKinds must contain mention, approval_request, or work.status_changed",
        )
    })?;
    let enabled = request.enabled.unwrap_or(true);

    let (secret_ref, sealed_pair) = if format.seals_url() {
        if state.webhook.outbound_master_key.trim().is_empty() {
            return Err(ApiError::internal(
                "event_subscriptions.create",
                "outbound master key not configured",
            ));
        }
        let sealed = seal_subscription_url(
            &url.absolute,
            &state.webhook.outbound_master_key,
            workspace_id,
            format,
        )
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
        let masked = masked_subscription_url(&url);
        (None, Some((sealed, masked)))
    } else {
        // Minted before the transaction so the stored reference and the secret
        // in the response are provably derived from ONE value.
        (Some(momo_webhook::random_reference()), None)
    };

    let outcome: DbRejectable<SubscriptionRow> = {
        let secret_ref = secret_ref.clone();
        let sealed_pair = sealed_pair.clone();
        let absolute = url.absolute.clone();
        let event_kinds = event_kinds.clone();
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let destination = match (&secret_ref, &sealed_pair) {
                    (Some(reference), None) => SubscriptionDestination::Oort {
                        url: &absolute,
                        secret_ref: reference,
                    },
                    (None, Some((sealed, masked))) => SubscriptionDestination::Sealed {
                        format,
                        url_sealed: sealed,
                        url_masked: masked,
                    },
                    _ => unreachable!("destination branch matches format.seals_url()"),
                };
                let row = create_subscription(
                    conn,
                    workspace_id,
                    destination,
                    &event_kinds,
                    enabled,
                    member_id,
                )
                .await?;
                write_audit(
                    conn,
                    &audit_entry(
                        workspace_id,
                        "event_subscription.created",
                        row.id,
                        member_id,
                        via_token,
                        row.format,
                        row.url_masked.as_deref(),
                        &row.event_kinds,
                        row.enabled,
                    ),
                )
                .await?;
                Ok(Ok(row))
            })
        })
        .await
    };

    let row = settle_db("event_subscriptions.create", outcome)?;
    let (secret, signature_version, algorithm) = match secret_ref.as_deref() {
        Some(reference) => (
            Some(momo_webhook::outbound_secret(
                &state.webhook.outbound_master_key,
                reference,
            )),
            Some(SIGNATURE_VERSION),
            Some(ALGORITHM),
        ),
        None => (None, None, None),
    };
    let mut response = (
        StatusCode::CREATED,
        Json(CreatedEventSubscriptionResponse {
            event_subscription: subscription_dto(row),
            secret,
            signature_version,
            algorithm,
        }),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

pub async fn update(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, subscription)): Path<(String, String)>,
    Json(request): Json<UpdateEventSubscriptionRequest>,
) -> Result<Json<EventSubscriptionResponse>, ApiError> {
    require_human(&principal, "event subscriptions require a human admin")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let subscription_id = path_uuid(&subscription, "invalid event subscription id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    // An empty body is a 400 rather than a 200 that changed nothing: the panel
    // would render success for a save that did not happen.
    if request.is_empty() {
        return Err(ApiError::bad_request("event subscription update is empty"));
    }

    // Authorize and load the immutable format before doing any caller-controlled
    // DNS work, returning 404 early if the subscription does not exist here.
    let precheck: DbRejectable<SubscriptionFormat> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(format) =
                    load_subscription_format(conn, workspace_id, subscription_id).await?
                else {
                    return Ok(Err(ApiError::not_found("event subscription not found")));
                };
                Ok(Ok(format))
            })
        })
        .await;
    let existing_format = settle_db("event_subscriptions.update.precheck", precheck)?;

    let updated_destination = match request.url.as_deref() {
        // A NEW destination gets the same format + SSRF guard as create — and
        // the sender checks it again at delivery time, because DNS can move.
        Some(raw) => {
            let parsed = validate_url_for_format(&state, raw, existing_format).await?;
            if existing_format.seals_url() {
                if state.webhook.outbound_master_key.trim().is_empty() {
                    return Err(ApiError::internal(
                        "event_subscriptions.update",
                        "outbound master key not configured",
                    ));
                }
                let sealed = seal_subscription_url(
                    &parsed.absolute,
                    &state.webhook.outbound_master_key,
                    workspace_id,
                    existing_format,
                )
                .map_err(|error| ApiError::bad_request(error.to_string()))?;
                let masked = masked_subscription_url(&parsed);
                Some(OwnedUpdateDestination::Sealed {
                    url_sealed: sealed,
                    url_masked: masked,
                })
            } else {
                Some(OwnedUpdateDestination::Oort {
                    url: parsed.absolute,
                })
            }
        }
        None => None,
    };
    let event_kinds = match request.event_kinds.as_deref() {
        Some(raw) => Some(validated_kinds(raw).ok_or_else(|| {
            ApiError::bad_request(
                "eventKinds must contain mention, approval_request, or work.status_changed",
            )
        })?),
        None => None,
    };
    let enabled = request.enabled;

    let outcome: DbRejectable<SubscriptionRow> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let dest_ref = updated_destination.as_ref().map(|dest| match dest {
                    OwnedUpdateDestination::Oort { url } => UpdateDestination::Oort { url },
                    OwnedUpdateDestination::Sealed {
                        url_sealed,
                        url_masked,
                    } => UpdateDestination::Sealed {
                        url_sealed,
                        url_masked,
                    },
                });
                let Some(row) = update_subscription(
                    conn,
                    workspace_id,
                    subscription_id,
                    existing_format,
                    dest_ref,
                    event_kinds.as_deref(),
                    enabled,
                    member_id,
                )
                .await?
                else {
                    return Ok(Err(ApiError::not_found("event subscription not found")));
                };
                write_audit(
                    conn,
                    &audit_entry(
                        workspace_id,
                        "event_subscription.updated",
                        subscription_id,
                        member_id,
                        via_token,
                        row.format,
                        row.url_masked.as_deref(),
                        &row.event_kinds,
                        row.enabled,
                    ),
                )
                .await?;
                Ok(Ok(row))
            })
        })
        .await;

    let row = settle_db("event_subscriptions.update", outcome)?;
    Ok(Json(EventSubscriptionResponse {
        event_subscription: subscription_dto(row),
    }))
}

enum OwnedUpdateDestination {
    Oort {
        url: String,
    },
    Sealed {
        url_sealed: Vec<u8>,
        url_masked: String,
    },
}

pub async fn delete(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, subscription)): Path<(String, String)>,
) -> Result<Json<EventSubscriptionResponse>, ApiError> {
    require_human(&principal, "event subscriptions require a human admin")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let subscription_id = path_uuid(&subscription, "invalid event subscription id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<SubscriptionRow> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(row) = delete_subscription(conn, workspace_id, subscription_id).await?
                else {
                    return Ok(Err(ApiError::not_found("event subscription not found")));
                };
                // Written AFTER the delete and in the same transaction: the row
                // is gone, and this line is the only remaining record that it
                // ever existed or what it was sending.
                write_audit(
                    conn,
                    &audit_entry(
                        workspace_id,
                        "event_subscription.deleted",
                        subscription_id,
                        member_id,
                        via_token,
                        row.format,
                        row.url_masked.as_deref(),
                        &row.event_kinds,
                        row.enabled,
                    ),
                )
                .await?;
                Ok(Ok(row))
            })
        })
        .await;

    let row = settle_db("event_subscriptions.delete", outcome)?;
    Ok(Json(EventSubscriptionResponse {
        event_subscription: subscription_dto(row),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeZone, Utc};
    use serde_json::Value;

    fn row() -> SubscriptionRow {
        SubscriptionRow {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            format: SubscriptionFormat::Oort,
            url: Some("https://example.com/hook".into()),
            url_masked: None,
            event_kinds: vec!["mention".into()],
            enabled: true,
            delivery_failure_count: 0,
            disabled_at: None,
            disabled_reason: None,
            created_by: Uuid::from_u128(3),
            updated_by: Uuid::from_u128(3),
            created_at: Utc.timestamp_opt(1_700_000_000, 0).unwrap(),
            updated_at: Utc.timestamp_opt(1_700_000_001, 0).unwrap(),
        }
    }

    fn slack_row(masked: &str) -> SubscriptionRow {
        SubscriptionRow {
            id: Uuid::from_u128(10),
            workspace_id: Uuid::from_u128(2),
            format: SubscriptionFormat::Slack,
            url: None,
            url_masked: Some(masked.to_string()),
            event_kinds: vec!["mention".into()],
            enabled: true,
            delivery_failure_count: 0,
            disabled_at: None,
            disabled_reason: None,
            created_by: Uuid::from_u128(3),
            updated_by: Uuid::from_u128(3),
            created_at: Utc.timestamp_opt(1_700_000_000, 0).unwrap(),
            updated_at: Utc.timestamp_opt(1_700_000_001, 0).unwrap(),
        }
    }

    #[test]
    fn a_read_row_carries_no_signing_material() {
        let json: Value = serde_json::to_value(EventSubscriptionResponse {
            event_subscription: subscription_dto(row()),
        })
        .expect("serialize");
        let row = &json["eventSubscription"];
        for forbidden in ["secret", "secretRef", "signingSecret", "urlSealed"] {
            assert!(
                row.get(forbidden).is_none(),
                "the signing secret is answered once, by create: {json}"
            );
        }
        assert_eq!(row["format"], "oort");
        assert_eq!(row["url"], "https://example.com/hook");
        assert!(row.get("urlMasked").is_none());
        assert_eq!(row["createdAtMs"], 1_700_000_000_000_i64);
        assert!(
            row.get("disabledAtMs").is_none(),
            "an omitted null is the Swift contract; an emitted one is a change"
        );
    }

    #[test]
    fn only_create_reveals_and_it_names_the_scheme() {
        const PLACEHOLDER: &str = "not-a-secret";
        let json: Value = serde_json::to_value(CreatedEventSubscriptionResponse {
            event_subscription: subscription_dto(row()),
            secret: Some(PLACEHOLDER.into()),
            signature_version: Some(SIGNATURE_VERSION),
            algorithm: Some(ALGORITHM),
        })
        .expect("serialize");
        assert_eq!(json["secret"], PLACEHOLDER);
        assert_eq!(json["signatureVersion"], "v1");
        assert_eq!(json["algorithm"], "HMAC-SHA256");
    }

    #[test]
    fn slack_and_discord_dtos_expose_only_masked_host_and_last_four_and_no_signing_secret() {
        let secret_marker = "UNIQUE_SLACK_SECRET_MARKER_7890";
        let full_url =
            format!("https://hooks.slack.com/services/T11111111/B22222222/{secret_marker}");
        let parsed =
            momo_webhook::validated_url_for_format(&full_url, SubscriptionFormat::Slack, false)
                .unwrap();
        let masked = masked_subscription_url(&parsed);
        let created = serde_json::to_value(CreatedEventSubscriptionResponse {
            event_subscription: subscription_dto(slack_row(&masked)),
            secret: None,
            signature_version: None,
            algorithm: None,
        })
        .expect("serialize");

        let rendered = created.to_string();
        assert!(
            !rendered.contains("UNIQUE_SLACK_SECRET_MARKER"),
            "{rendered}"
        );
        assert!(!rendered.contains("T11111111"), "{rendered}");
        assert!(!rendered.contains("B22222222"), "{rendered}");
        assert_eq!(created["eventSubscription"]["format"], "slack");
        assert_eq!(
            created["eventSubscription"]["url"],
            "hooks.slack.com/••••7890"
        );
        assert_eq!(
            created["eventSubscription"]["urlMasked"],
            "hooks.slack.com/••••7890"
        );
        assert!(created.get("secret").is_none());
        assert!(created.get("signatureVersion").is_none());
        assert!(created.get("algorithm").is_none());
    }

    #[test]
    fn parse_format_defaults_to_oort_and_rejects_unknown_values_with_coded_400() {
        assert_eq!(parse_format(None).unwrap(), SubscriptionFormat::Oort);
        assert_eq!(
            parse_format(Some("oort")).unwrap(),
            SubscriptionFormat::Oort
        );
        assert_eq!(
            parse_format(Some("slack")).unwrap(),
            SubscriptionFormat::Slack
        );
        assert_eq!(
            parse_format(Some("discord")).unwrap(),
            SubscriptionFormat::Discord
        );
        let err = parse_format(Some("teams")).unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert_eq!(err.code, Some("invalid_subscription_format"));
    }

    #[test]
    fn format_host_refusals_carry_stable_error_codes() {
        let slack_err = subscription_url_error(SubscriptionUrlError::InvalidSlackDestination);
        assert_eq!(slack_err.status, StatusCode::BAD_REQUEST);
        assert_eq!(slack_err.code, Some("invalid_slack_webhook_url"));

        let discord_err = subscription_url_error(SubscriptionUrlError::InvalidDiscordDestination);
        assert_eq!(discord_err.status, StatusCode::BAD_REQUEST);
        assert_eq!(discord_err.code, Some("invalid_discord_webhook_url"));
    }

    /// A typo'd field must be a rejection. Silently ignoring `eventkinds` would
    /// leave a subscription sending something the admin believes they changed.
    #[test]
    fn an_unknown_field_is_refused_rather_than_ignored() {
        let error =
            serde_json::from_str::<UpdateEventSubscriptionRequest>(r#"{"eventkinds":["mention"]}"#)
                .expect_err("unknown field must not decode");
        assert!(error.to_string().contains("unknown field"), "{error}");

        assert!(serde_json::from_str::<CreateEventSubscriptionRequest>(
            r#"{"url":"https://x/y","eventKinds":["mention"],"channelId":"c"}"#
        )
        .is_err());
    }

    /// The request DTOs hold the plaintext destination; for slack/discord the
    /// path is the credential. Their Debug must not print it — negative check on
    /// the secret path pieces, positive check that the other fields still show.
    #[test]
    fn request_debug_never_prints_the_destination_url() {
        // Assembled from pieces so no line holds a whole credential-shaped URL.
        let secret_tail = ["DbgMarker", "Q7x", "Z9k"].concat();
        let url = [
            "https://",
            "hooks.slack",
            ".com/services/",
            "T0DBG/",
            "B0DBG/",
        ]
        .concat()
            + &secret_tail;
        let create: CreateEventSubscriptionRequest = serde_json::from_value(serde_json::json!({
            "url": url,
            "eventKinds": ["mention"],
            "format": "slack",
        }))
        .expect("decode create");
        let update: UpdateEventSubscriptionRequest = serde_json::from_value(serde_json::json!({
            "url": url,
            "eventKinds": ["approval_request"],
            "enabled": false,
        }))
        .expect("decode update");

        for printed in [
            format!("{create:?}"),
            format!("{create:#?}"),
            format!("{update:?}"),
            format!("{update:#?}"),
        ] {
            for piece in [secret_tail.as_str(), "T0DBG", "B0DBG", "/services/"] {
                assert!(
                    !printed.contains(piece),
                    "Debug leaked {piece:?}: {printed}"
                );
            }
            assert!(printed.contains("<redacted>"), "{printed}");
        }
        let create_debug = format!("{create:?}");
        assert!(create_debug.contains("mention"), "{create_debug}");
        assert!(create_debug.contains("slack"), "{create_debug}");
        let update_debug = format!("{update:?}");
        assert!(update_debug.contains("approval_request"), "{update_debug}");
        assert!(update_debug.contains("false"), "{update_debug}");

        // An update without a url prints None, not the placeholder.
        let no_url: UpdateEventSubscriptionRequest =
            serde_json::from_str(r#"{"enabled":true}"#).expect("decode");
        assert!(format!("{no_url:?}").contains("url: None"));
    }

    #[test]
    fn an_all_null_update_is_empty() {
        let empty: UpdateEventSubscriptionRequest = serde_json::from_str("{}").expect("decode");
        assert!(empty.is_empty());
        let one: UpdateEventSubscriptionRequest =
            serde_json::from_str(r#"{"enabled":false}"#).expect("decode");
        assert!(!one.is_empty());
    }

    /// Every refusal must reach the admin as a 400 they can act on — never a
    /// 500, and never the opaque "internal server error" an unmapped domain
    /// error would produce.
    #[test]
    fn every_destination_refusal_is_an_actionable_400() {
        for error in [
            OutboundUrlError::InvalidUrl,
            OutboundUrlError::InsecureHttp,
            OutboundUrlError::PrivateAddress,
            OutboundUrlError::ResolutionFailed,
        ] {
            let api = url_error(error);
            assert_eq!(api.status, StatusCode::BAD_REQUEST);
            assert!(!api.message.is_empty());
            assert_ne!(api.message, "internal server error");
        }
    }
}
