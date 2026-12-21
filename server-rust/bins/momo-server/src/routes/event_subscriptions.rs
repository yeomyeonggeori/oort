//! 이벤트 구독 — the four outbound management operations (#1222 / T13).
//!
//! ```text
//! GET    /v1/workspaces/{ws}/event-subscriptions        list
//! POST   /v1/workspaces/{ws}/event-subscriptions        create  201 + the one-time signing secret
//! PUT    /v1/workspaces/{ws}/event-subscriptions/{id}   update
//! DELETE /v1/workspaces/{ws}/event-subscriptions/{id}   delete
//!
//! #6746 — the operator's half of delivery:
//! GET    …/event-subscriptions/{id}/deliveries                 recent delivery log (no body)
//! POST   …/event-subscriptions/{id}/test                       one ping to this subscription only
//! POST   …/event-subscriptions/{id}/deliveries/{d}/redeliver   re-queue one failed delivery
//! POST   …/event-subscriptions/{id}/rotate                     new signing secret, once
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

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::{active_workspace_role, Principal};
use momo_db::audit::{write_audit, AuditEntry};
use momo_messaging::{send_message_in_tx, validate_client_request_id, MessageType, NewMessage};
use momo_settings::try_share_membership_state;
use momo_webhook::{
    active_private_channel_for_notice, create_subscription_with_options, delete_subscription,
    find_subscription_by_client_request, list_subscriptions_visible_to,
    load_subscription_for_update_visible_to, load_subscription_format, load_subscription_meta,
    lock_and_count_subscriptions, masked_subscription_url, seal_subscription_url,
    subscription_create_fingerprint, subscription_visible_to_member, update_subscription,
    validate_subscription_channels, validated_channel_ids, validated_kinds, ChannelSelectionError,
    CreateSubscriptionOptions, OutboundUrl, OutboundUrlError, SubscriptionDestination,
    SubscriptionFormat, SubscriptionRow, SubscriptionUrlError, SystemHostResolver,
    UpdateDestination, APPROVAL_RESOLVED_EVENT_KIND, EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND,
    MAX_SUBSCRIPTIONS_PER_WORKSPACE, MESSAGE_CREATED_EVENT_KIND, SUBSCRIPTION_DISABLED_EVENT_KIND,
};
use uuid::Uuid;

use crate::dto::{
    CreateEventSubscriptionRequest, CreatedEventSubscriptionResponse,
    EventSubscriptionDeliveriesResponse, EventSubscriptionDeliveryDto,
    EventSubscriptionDeliveryResponse, EventSubscriptionDto, EventSubscriptionResponse,
    EventSubscriptionTestResponse, EventSubscriptionsResponse, RotateEventSubscriptionRequest,
    RotatedEventSubscriptionResponse, UpdateEventSubscriptionRequest,
};
use crate::error::ApiError;
use crate::routes::auth_routes::MEMBERSHIP_BUSY_RETRY_SECONDS;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, require_human, settle_db,
    workspace_scope, DbRejectable,
};
use crate::AppState;
use momo_webhook::{DeliveryLogRow, PendingDelivery, RedeliveryLimit};

const SIGNATURE_VERSION: &str = "v1";
const ALGORITHM: &str = "HMAC-SHA256";

fn subscription_dto(row: SubscriptionRow) -> EventSubscriptionDto {
    let scope = row.scope();
    let url = row.display_url();
    EventSubscriptionDto {
        id: row.id.to_string(),
        workspace_id: row.workspace_id.to_string(),
        format: row.format.as_str(),
        scope,
        channel_ids: row
            .channel_ids
            .into_iter()
            .map(|id| id.to_string())
            .collect(),
        url,
        url_masked: row.url_masked,
        event_kinds: row.event_kinds,
        include_body: row.include_body,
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

fn parse_scope(
    raw_scope: Option<&str>,
    raw_channels: Option<&[String]>,
    enabled: bool,
) -> Result<Vec<Uuid>, ApiError> {
    let bad = || {
        ApiError::coded(
            StatusCode::BAD_REQUEST,
            "invalid_subscription_scope",
            "scope must be workspace or channels (1-20 channelIds)",
        )
    };
    match raw_scope.unwrap_or("workspace") {
        "workspace" if raw_channels.is_none_or(<[String]>::is_empty) => Ok(Vec::new()),
        "channels" if !enabled => Err(ApiError::coded(
            StatusCode::CONFLICT,
            "event_subscription_channel_scope_disabled",
            "channel event subscriptions are disabled",
        )),
        "channels" => raw_channels.and_then(validated_channel_ids).ok_or_else(bad),
        _ => Err(bad()),
    }
}

fn ineligible_channel_error() -> ApiError {
    ApiError::coded(
        StatusCode::BAD_REQUEST,
        "event_subscription_ineligible_channel",
        "channel subscriptions only accept active public channels or a single active private channel in this workspace",
    )
}

fn channel_selection_error(error: ChannelSelectionError) -> ApiError {
    match error {
        ChannelSelectionError::NotFound => ApiError::not_found("channel not found"),
        ChannelSelectionError::Ineligible => ineligible_channel_error(),
    }
}

async fn write_private_channel_notice(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor_member_id: Uuid,
    action: &str,
    destination_host: &str,
) -> Result<(), momo_db::DbError> {
    send_message_in_tx(
        conn,
        workspace_id,
        NewMessage {
            channel_id,
            author_member_id: actor_member_id,
            message_type: MessageType::System,
            body: None,
            props: serde_json::json!({
                "kind": EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND,
                "action": action,
                "actor_member_id": actor_member_id.to_string(),
                "destination_host": destination_host,
            }),
            root_id: None,
            reply_to_id: None,
            client_msg_id: None,
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;
    Ok(())
}

fn validate_message_created_selection(
    enabled_switch: bool,
    format: SubscriptionFormat,
    envelope_version: &str,
    event_kinds: &[String],
) -> Result<(), ApiError> {
    if !event_kinds
        .iter()
        .any(|kind| kind == MESSAGE_CREATED_EVENT_KIND)
    {
        return Ok(());
    }
    if !enabled_switch {
        return Err(ApiError::coded(
            StatusCode::CONFLICT,
            "event_subscription_message_created_disabled",
            "message.created subscriptions are disabled",
        ));
    }
    if format != SubscriptionFormat::Oort || envelope_version != "v1" {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "event_subscription_message_created_unsupported",
            "message.created requires an oort v1 subscription",
        ));
    }
    Ok(())
}

fn validate_lifecycle_events_selection(
    enabled_switch: bool,
    format: SubscriptionFormat,
    envelope_version: &str,
    event_kinds: &[String],
) -> Result<(), ApiError> {
    if !event_kinds.iter().any(|kind| {
        kind == APPROVAL_RESOLVED_EVENT_KIND || kind == SUBSCRIPTION_DISABLED_EVENT_KIND
    }) {
        return Ok(());
    }
    if !enabled_switch {
        return Err(ApiError::coded(
            StatusCode::CONFLICT,
            "event_subscription_lifecycle_events_disabled",
            "approval.resolved and subscription.disabled subscriptions are disabled",
        ));
    }
    if format != SubscriptionFormat::Oort || envelope_version != "v1" {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "event_subscription_lifecycle_events_unsupported",
            "approval.resolved and subscription.disabled require an oort v1 subscription",
        ));
    }
    Ok(())
}

async fn write_include_body_audit(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
    member_id: Uuid,
    via_token: Option<Uuid>,
    previous: bool,
    include_body: bool,
) -> Result<(), momo_db::DbError> {
    write_audit(
        conn,
        &operation_audit(
            workspace_id,
            "event_subscription.include_body_changed",
            subscription_id,
            member_id,
            via_token,
            serde_json::json!({
                "previous": previous,
                "include_body": include_body,
            }),
        ),
    )
    .await?;
    Ok(())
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

/// Share the workspace membership-mutation lock before reading workspace role
/// and channel membership inside a write transaction (#7732).
async fn authorize_in_write_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    if !try_share_membership_state(conn, workspace_id).await? {
        return Ok(Err(ApiError::busy(MEMBERSHIP_BUSY_RETRY_SECONDS)));
    }
    authorize(conn, workspace_id, member_id).await
}

enum CreateOutcome {
    Created(SubscriptionRow),
    Replayed(SubscriptionRow),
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
    include_body: bool,
    enabled: bool,
) -> AuditEntry {
    let mut detail = serde_json::json!({
        "format": format.as_str(),
        "event_kinds": event_kinds,
        "include_body": include_body,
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
                Ok(Ok(list_subscriptions_visible_to(
                    conn,
                    workspace_id,
                    member_id,
                )
                .await?))
            })
        })
        .await;

    let rows = settle_db("event_subscriptions.list", outcome)?;
    Ok(Json(EventSubscriptionsResponse {
        event_subscriptions: rows.into_iter().map(subscription_dto).collect(),
    }))
}

fn create_body_error(rejection: JsonRejection) -> ApiError {
    match rejection.status() {
        StatusCode::UNPROCESSABLE_ENTITY => {
            ApiError::bad_request("invalid event subscription request")
        }
        status => ApiError::new(status, "invalid event subscription request"),
    }
}

pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    body: Result<Json<CreateEventSubscriptionRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    require_human(&principal, "event subscriptions require a human admin")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let Json(request) = body.map_err(create_body_error)?;

    let client_request_id = match request.client_request_id {
        Some(key) => {
            validate_client_request_id(&key)
                .map_err(|_| ApiError::bad_request("invalid clientRequestId"))?;
            Some(key)
        }
        None => None,
    };
    let format = parse_format(request.format.as_deref())?;
    preauthorize(&state, workspace_id, member_id).await?;
    let channel_ids = parse_scope(
        request.scope.as_deref(),
        request.channel_ids.as_deref(),
        state.channel_subscriptions_enabled,
    )?;
    let event_kinds = validated_kinds(&request.event_kinds).ok_or_else(|| {
        ApiError::bad_request(
            "eventKinds must contain mention, approval_request, work.status_changed, message.created, approval.resolved, or subscription.disabled",
        )
    })?;
    validate_message_created_selection(
        state.message_created_events_enabled,
        format,
        "v1",
        &event_kinds,
    )?;
    validate_lifecycle_events_selection(
        state.lifecycle_events_enabled,
        format,
        "v1",
        &event_kinds,
    )?;
    let url = validate_url_for_format(&state, &request.url, format).await?;
    let include_body = request.include_body.unwrap_or(false);
    let enabled = request.enabled.unwrap_or(true);
    let request_fingerprint = client_request_id.as_ref().map(|_| {
        subscription_create_fingerprint(
            format,
            &channel_ids,
            &url.absolute,
            &event_kinds,
            include_body,
            enabled,
        )
    });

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

    let outcome: DbRejectable<CreateOutcome> = {
        let secret_ref = secret_ref.clone();
        let sealed_pair = sealed_pair.clone();
        let absolute = url.absolute.clone();
        let event_kinds = event_kinds.clone();
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize_in_write_tx(conn, workspace_id, member_id).await?
                {
                    return Ok(Err(rejection));
                }
                let private_channel_id = match validate_subscription_channels(
                    conn,
                    workspace_id,
                    member_id,
                    &channel_ids,
                )
                .await?
                {
                    Ok(channel_id) => channel_id,
                    Err(error) => return Ok(Err(channel_selection_error(error))),
                };
                let existing_count = lock_and_count_subscriptions(conn, workspace_id).await?;
                if let (Some(key), Some(fingerprint)) = (
                    client_request_id.as_deref(),
                    request_fingerprint.as_deref(),
                ) {
                    if let Some((existing, stored_fingerprint)) =
                        find_subscription_by_client_request(conn, workspace_id, member_id, key)
                            .await?
                    {
                        if !subscription_visible_to_member(
                            conn,
                            workspace_id,
                            existing.id,
                            member_id,
                        )
                        .await?
                        {
                            return Ok(Err(not_found_subscription()));
                        }
                        if stored_fingerprint != fingerprint {
                            return Ok(Err(ApiError::coded(
                                StatusCode::CONFLICT,
                                "event_subscription_client_request_conflict",
                                "clientRequestId already used with different subscription parameters",
                            )));
                        }
                        return Ok(Ok(CreateOutcome::Replayed(existing)));
                    }
                }
                if existing_count >= MAX_SUBSCRIPTIONS_PER_WORKSPACE {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "event_subscription_limit_reached",
                        "workspace has reached the maximum of 20 event subscriptions",
                    )));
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
                let row = create_subscription_with_options(
                    conn,
                    workspace_id,
                    destination,
                    &channel_ids,
                    &event_kinds,
                    include_body,
                    enabled,
                    member_id,
                    CreateSubscriptionOptions {
                        approved_private_channel_id: private_channel_id,
                        client_request_id: client_request_id.as_deref(),
                        client_request_fingerprint: request_fingerprint.as_deref(),
                    },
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
                        row.include_body,
                        row.enabled,
                    ),
                )
                .await?;
                if row.include_body {
                    write_include_body_audit(
                        conn,
                        workspace_id,
                        row.id,
                        member_id,
                        via_token,
                        false,
                        true,
                    )
                    .await?;
                }
                if let Some(channel_id) = private_channel_id {
                    write_private_channel_notice(
                        conn,
                        workspace_id,
                        channel_id,
                        member_id,
                        "attached",
                        &row.destination_host(),
                    )
                    .await?;
                }
                Ok(Ok(CreateOutcome::Created(row)))
            })
        })
        .await
    };

    let (status, row, reveal_secret) = match settle_db("event_subscriptions.create", outcome)? {
        CreateOutcome::Created(row) => (StatusCode::CREATED, row, true),
        CreateOutcome::Replayed(row) => (StatusCode::OK, row, false),
    };
    let (secret, signature_version, algorithm) = if reveal_secret {
        match secret_ref.as_deref() {
            Some(reference) => (
                Some(momo_webhook::outbound_secret(
                    &state.webhook.outbound_master_key,
                    reference,
                )),
                Some(SIGNATURE_VERSION),
                Some(ALGORITHM),
            ),
            None => (None, None, None),
        }
    } else {
        (None, None, None)
    };
    let mut response = (
        status,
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
    let precheck: DbRejectable<(SubscriptionFormat, String, bool)> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(meta) =
                    load_subscription_meta(conn, workspace_id, subscription_id).await?
                else {
                    return Ok(Err(not_found_subscription()));
                };
                if !subscription_visible_to_member(conn, workspace_id, subscription_id, member_id)
                    .await?
                {
                    return Ok(Err(not_found_subscription()));
                }
                let ch_scoped: bool = momo_db::sqlx::query_scalar(
                    "SELECT scope = 'channels' FROM event_subscription WHERE workspace_id = $1 AND id = $2",
                )
                .bind(workspace_id)
                .bind(subscription_id)
                .fetch_one(&mut *conn)
                .await?;
                Ok(Ok((meta.0, meta.1, ch_scoped)))
            })
        })
        .await;
    let (existing_format, existing_version, was_channel_scoped) =
        settle_db("event_subscriptions.update.precheck", precheck)?;
    let channel_ids_update = if request.scope.is_some() || request.channel_ids.is_some() {
        let target = request.scope.as_deref().unwrap_or(if was_channel_scoped {
            "channels"
        } else {
            "workspace"
        });
        Some(parse_scope(
            Some(target),
            request.channel_ids.as_deref(),
            state.channel_subscriptions_enabled,
        )?)
    } else {
        None
    };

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
        Some(raw) => {
            let kinds = validated_kinds(raw).ok_or_else(|| {
                ApiError::bad_request(
                    "eventKinds must contain mention, approval_request, work.status_changed, message.created, approval.resolved, or subscription.disabled",
                )
            })?;
            validate_message_created_selection(
                state.message_created_events_enabled,
                existing_format,
                &existing_version,
                &kinds,
            )?;
            validate_lifecycle_events_selection(
                state.lifecycle_events_enabled,
                existing_format,
                &existing_version,
                &kinds,
            )?;
            Some(kinds)
        }
        None => None,
    };
    let include_body = request.include_body;
    let enabled = request.enabled;

    let outcome: DbRejectable<SubscriptionRow> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize_in_write_tx(conn, workspace_id, member_id).await?
                {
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
                let Some(before) = load_subscription_for_update_visible_to(
                    conn,
                    workspace_id,
                    subscription_id,
                    member_id,
                )
                .await?
                else {
                    return Ok(Err(not_found_subscription()));
                };
                if before.format != existing_format {
                    return Ok(Err(not_found_subscription()));
                }
                let old_approved = before.approved_private_channel_id;
                let old_private_notice = match old_approved {
                    Some(channel_id) => {
                        active_private_channel_for_notice(conn, workspace_id, &[channel_id]).await?
                    }
                    None => None,
                };
                let new_approved = if let Some(ref ids) = channel_ids_update {
                    match validate_subscription_channels(conn, workspace_id, member_id, ids).await?
                    {
                        Ok(channel_id) => channel_id,
                        Err(error) => return Ok(Err(channel_selection_error(error))),
                    }
                } else {
                    old_approved
                };
                let Some((row, previous_include_body)) = update_subscription(
                    conn,
                    workspace_id,
                    subscription_id,
                    existing_format,
                    dest_ref,
                    channel_ids_update.as_deref(),
                    new_approved,
                    event_kinds.as_deref(),
                    include_body,
                    enabled,
                    member_id,
                )
                .await?
                else {
                    return Ok(Err(not_found_subscription()));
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
                        row.include_body,
                        row.enabled,
                    ),
                )
                .await?;
                if previous_include_body != row.include_body {
                    write_include_body_audit(
                        conn,
                        workspace_id,
                        subscription_id,
                        member_id,
                        via_token,
                        previous_include_body,
                        row.include_body,
                    )
                    .await?;
                }
                let old_host = before.destination_host();
                let new_host = row.destination_host();
                if old_approved != new_approved {
                    if let Some(channel_id) = old_private_notice {
                        write_private_channel_notice(
                            conn,
                            workspace_id,
                            channel_id,
                            member_id,
                            "detached",
                            &old_host,
                        )
                        .await?;
                    }
                    if let Some(channel_id) = new_approved {
                        write_private_channel_notice(
                            conn,
                            workspace_id,
                            channel_id,
                            member_id,
                            "attached",
                            &new_host,
                        )
                        .await?;
                    }
                } else if let Some(channel_id) = old_private_notice {
                    if old_host != new_host {
                        write_private_channel_notice(
                            conn,
                            workspace_id,
                            channel_id,
                            member_id,
                            "attached",
                            &new_host,
                        )
                        .await?;
                    }
                }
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
                if let Err(rejection) = authorize_in_write_tx(conn, workspace_id, member_id).await?
                {
                    return Ok(Err(rejection));
                }
                let Some(before) = load_subscription_for_update_visible_to(
                    conn,
                    workspace_id,
                    subscription_id,
                    member_id,
                )
                .await?
                else {
                    return Ok(Err(not_found_subscription()));
                };
                let private_channel_id = match before.approved_private_channel_id {
                    Some(channel_id) => {
                        active_private_channel_for_notice(conn, workspace_id, &[channel_id]).await?
                    }
                    None => None,
                };
                let Some(row) = delete_subscription(conn, workspace_id, subscription_id).await?
                else {
                    return Ok(Err(not_found_subscription()));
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
                        row.include_body,
                        row.enabled,
                    ),
                )
                .await?;
                if let Some(channel_id) = private_channel_id {
                    write_private_channel_notice(
                        conn,
                        workspace_id,
                        channel_id,
                        member_id,
                        "detached",
                        &row.destination_host(),
                    )
                    .await?;
                }
                Ok(Ok(row))
            })
        })
        .await;

    let row = settle_db("event_subscriptions.delete", outcome)?;
    Ok(Json(EventSubscriptionResponse {
        event_subscription: subscription_dto(row),
    }))
}

// ---------------------------------------------------------------------------
// #6746 — delivery log, test send, re-delivery, secret rotation
// ---------------------------------------------------------------------------

/// How long the test-send route waits for the sender's answer before replying
/// `completed: false`. The sender's own bound on one send is its request
/// timeout plus DNS; this covers the default with room for the queue.
const TEST_WAIT: std::time::Duration = std::time::Duration::from_secs(12);
const TEST_POLL: std::time::Duration = std::time::Duration::from_millis(200);

fn delivery_dto(row: DeliveryLogRow) -> EventSubscriptionDeliveryDto {
    EventSubscriptionDeliveryDto {
        id: row.delivery_id.to_string(),
        subscription_id: row.subscription_id.to_string(),
        event_kind: row.event_kind,
        event_id: row.event_id.map(|id| id.to_string()),
        redelivery_of: row.redelivery_of.map(|id| id.to_string()),
        test: row.is_test,
        outcome: row.outcome,
        attempts: row.attempts,
        http_status: row.http_status,
        duration_ms: row.duration_ms,
        failure_class: row.failure_class,
        created_at_ms: epoch_ms(row.created_at),
        last_attempt_at_ms: row.last_attempt_at.map(epoch_ms),
        finished_at_ms: row.finished_at.map(epoch_ms),
    }
}

/// The audit line of the three operator actions. It names ids and the event
/// kind only — never a body, a URL or a secret.
fn operation_audit(
    workspace_id: Uuid,
    action: &str,
    subscription_id: Uuid,
    member_id: Uuid,
    via_token: Option<Uuid>,
    detail: serde_json::Value,
) -> AuditEntry {
    AuditEntry::new(workspace_id, action)
        .by(member_id)
        .target("event_subscription", subscription_id)
        .via_token(via_token)
        .with_schema("momo.event_subscription.operation.v1", detail)
}

/// The 429 of a re-delivery refused by one of its limits (#6746 r1 M3). Each
/// limit has its own code, so a client (and a test) can tell which one held.
fn redelivery_limited(limit: RedeliveryLimit) -> ApiError {
    let (code, message) = match limit {
        RedeliveryLimit::InFlight => (
            "event_subscription_redelivery_too_many_in_flight",
            "too many re-deliveries are already queued for this subscription; try again once they finish",
        ),
        RedeliveryLimit::PerMinute => (
            "event_subscription_redelivery_rate_limited",
            "too many re-deliveries for this subscription; try again in a minute",
        ),
    };
    ApiError::coded(StatusCode::TOO_MANY_REQUESTS, code, message)
        .with_retry_after(momo_webhook::REDELIVERY_RETRY_AFTER_SECONDS)
}

fn not_found_subscription() -> ApiError {
    ApiError::not_found("event subscription not found")
}

/// `GET …/event-subscriptions/{subscription}/deliveries` — the newest 50
/// delivery-log lines. Metadata only.
pub async fn deliveries(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, subscription)): Path<(String, String)>,
) -> Result<Json<EventSubscriptionDeliveriesResponse>, ApiError> {
    require_human(&principal, "event subscriptions require a human admin")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let subscription_id = path_uuid(&subscription, "invalid event subscription id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<Vec<DeliveryLogRow>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                if !subscription_visible_to_member(conn, workspace_id, subscription_id, member_id)
                    .await?
                {
                    return Ok(Err(not_found_subscription()));
                }
                Ok(Ok(momo_webhook::list_deliveries(
                    conn,
                    workspace_id,
                    subscription_id,
                    momo_webhook::DELIVERY_LOG_LIMIT,
                )
                .await?))
            })
        })
        .await;
    let rows = settle_db("event_subscriptions.deliveries", outcome)?;
    Ok(Json(EventSubscriptionDeliveriesResponse {
        deliveries: rows.into_iter().map(delivery_dto).collect(),
    }))
}

/// #6951: a test send to a Slack or Discord subscription would post a real
/// message into a human-read channel — the destination has no way to tell a
/// test from an event. It is refused as a coded 400 before anything is queued;
/// only an `oort` subscription (a program that can recognise `ping`) is
/// tested.
fn test_send_refusal(format: SubscriptionFormat) -> Option<ApiError> {
    (format != SubscriptionFormat::Oort).then(|| {
        ApiError::coded(
            StatusCode::BAD_REQUEST,
            "event_subscription_test_unsupported_format",
            "only oort subscriptions can be sent a test ping",
        )
    })
}

/// `POST …/event-subscriptions/{subscription}/test` — queue one `ping` for
/// this subscription alone, then wait (bounded) for the sender's answer.
/// Slack/Discord subscriptions are refused ([`test_send_refusal`]).
///
/// The api never sends: it queues a single-subscription row and the sender —
/// the only process that POSTs to a subscriber — delivers it and writes the
/// log line this handler reads back. No transaction is held while waiting.
pub async fn test(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, subscription)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    require_human(&principal, "event subscriptions require a human admin")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let subscription_id = path_uuid(&subscription, "invalid event subscription id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<i64> = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if let Err(rejection) = authorize_in_write_tx(conn, workspace_id, member_id).await? {
                return Ok(Err(rejection));
            }
            // The row lock serialises the budget check per subscription across
            // every api replica.
            if momo_webhook::lock_subscription_for_operation(conn, workspace_id, subscription_id)
                .await?
                .is_none()
                || !subscription_visible_to_member(conn, workspace_id, subscription_id, member_id)
                    .await?
            {
                return Ok(Err(not_found_subscription()));
            }
            // #6951: 403 → 404 → format refusal, before anything is queued,
            // logged or audited. The row is locked, and the format is immutable.
            let Some(format) =
                load_subscription_format(conn, workspace_id, subscription_id).await?
            else {
                return Ok(Err(not_found_subscription()));
            };
            if let Some(refusal) = test_send_refusal(format) {
                return Ok(Err(refusal));
            }
            if momo_webhook::recent_test_sends(conn, subscription_id).await?
                >= momo_webhook::TEST_SENDS_PER_MINUTE
            {
                return Ok(Err(ApiError::coded(
                    StatusCode::TOO_MANY_REQUESTS,
                    "event_subscription_test_rate_limited",
                    "too many test deliveries for this subscription; try again in a minute",
                )
                .with_retry_after(60)));
            }
            let event_id = Uuid::new_v4();
            let event = momo_webhook::ping_event(workspace_id, event_id, chrono::Utc::now());
            let delivery_id = momo_outbox::enqueue_single_webhook_delivery_in_tx(
                conn,
                workspace_id,
                subscription_id,
                &event,
                None,
                true,
            )
            .await?;
            momo_webhook::insert_pending_delivery(
                conn,
                &PendingDelivery {
                    outbox_id: delivery_id,
                    workspace_id,
                    subscription_id,
                    event_kind: momo_webhook::PING_EVENT_KIND,
                    event_id: Some(event_id),
                    redelivery_of: None,
                    is_test: true,
                },
            )
            .await?;
            write_audit(
                conn,
                &operation_audit(
                    workspace_id,
                    "event_subscription.test_sent",
                    subscription_id,
                    member_id,
                    via_token,
                    serde_json::json!({
                        "delivery_id": delivery_id,
                        "event_kind": momo_webhook::PING_EVENT_KIND,
                        "event_id": event_id,
                    }),
                ),
            )
            .await?;
            Ok(Ok(delivery_id))
        })
    })
    .await;
    let delivery_id = settle_db("event_subscriptions.test", outcome)?;

    let deadline = tokio::time::Instant::now() + TEST_WAIT;
    let mut last = None;
    loop {
        let read: DbRejectable<Option<DeliveryLogRow>> =
            agent_tenant_tx(&state.pool, workspace_id, move |conn| {
                Box::pin(async move {
                    Ok(Ok(momo_webhook::load_delivery(
                        conn,
                        workspace_id,
                        subscription_id,
                        delivery_id,
                    )
                    .await?))
                })
            })
            .await;
        let row = settle_db("event_subscriptions.test_wait", read)?;
        let finished = row
            .as_ref()
            .is_some_and(|row| row.outcome != "pending" && row.outcome != "retrying");
        last = row.or(last);
        if finished || tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(TEST_POLL).await;
    }
    let Some(row) = last else {
        return Err(not_found_subscription());
    };
    let completed = row.outcome != "pending" && row.outcome != "retrying";
    let status = if completed {
        StatusCode::OK
    } else {
        StatusCode::ACCEPTED
    };
    Ok((
        status,
        Json(EventSubscriptionTestResponse {
            delivery: delivery_dto(row),
            completed,
        }),
    )
        .into_response())
}

/// `POST …/event-subscriptions/{subscription}/deliveries/{delivery}/redeliver`
/// — re-queue one **failed** delivery still inside the retention window. The
/// new row has a new delivery id and the same event (same event id), and the
/// receiver sees `X-Momo-Redelivery: true`. It goes through the sender's
/// normal path, so every send-time check a delivery gets, it gets again.
pub async fn redeliver(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, subscription, delivery)): Path<(String, String, String)>,
) -> Result<Response, ApiError> {
    require_human(&principal, "event subscriptions require a human admin")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let subscription_id = path_uuid(&subscription, "invalid event subscription id")?;
    let original: i64 = delivery
        .parse()
        .ok()
        .filter(|id: &i64| *id > 0)
        .ok_or_else(|| ApiError::bad_request("invalid delivery id"))?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let retention = momo_outbox::DEFAULT_WEBHOOK_RETENTION_SECONDS;

    let outcome: DbRejectable<DeliveryLogRow> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize_in_write_tx(conn, workspace_id, member_id).await?
                {
                    return Ok(Err(rejection));
                }
                let Some(enabled) = momo_webhook::lock_subscription_for_operation(
                    conn,
                    workspace_id,
                    subscription_id,
                )
                .await?
                else {
                    return Ok(Err(not_found_subscription()));
                };
                if !subscription_visible_to_member(conn, workspace_id, subscription_id, member_id)
                    .await?
                {
                    return Ok(Err(not_found_subscription()));
                }
                if !enabled {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "event_subscription_disabled",
                        "turn the subscription back on before re-delivering",
                    )));
                }
                let failed = momo_outbox::load_failed_webhook_delivery_in_tx(
                    conn,
                    workspace_id,
                    original,
                    retention,
                )
                .await?
                .filter(|failed| failed.subscription_id == subscription_id);
                let Some(failed) = failed else {
                    return Ok(Err(ApiError::not_found(
                        "no failed delivery with that id in the retention window",
                    )));
                };
                if failed.test {
                    return Ok(Err(ApiError::bad_request(
                        "a test delivery is not re-delivered; send a new test",
                    )));
                }
                if momo_webhook::redelivery_in_flight(conn, workspace_id, failed.id).await? {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "event_subscription_redelivery_in_flight",
                        "this delivery is already queued again",
                    )));
                }
                // #6746 r1 M3: bound what re-delivery can ask of a subscriber.
                // Counted under the subscription row lock taken above, so the
                // last slot goes to one request across every api replica.
                let load =
                    momo_outbox::count_redeliveries_in_tx(conn, workspace_id, subscription_id)
                        .await?;
                if let Err(limit) =
                    momo_webhook::redelivery_budget(load.in_flight, load.last_minute)
                {
                    return Ok(Err(redelivery_limited(limit)));
                }
                let event_kind = failed
                    .event
                    .get("kind")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                let event_id = failed
                    .event
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|raw| Uuid::parse_str(raw).ok());
                let event_id = failed.occurrence_id.or(event_id);
                let new_id = momo_outbox::enqueue_single_webhook_delivery_in_tx(
                    conn,
                    workspace_id,
                    subscription_id,
                    &failed.event,
                    Some(&failed),
                    false,
                )
                .await?;
                momo_webhook::insert_pending_delivery(
                    conn,
                    &PendingDelivery {
                        outbox_id: new_id,
                        workspace_id,
                        subscription_id,
                        event_kind: &event_kind,
                        event_id,
                        redelivery_of: Some(failed.id),
                        is_test: false,
                    },
                )
                .await?;
                write_audit(
                    conn,
                    &operation_audit(
                        workspace_id,
                        "event_subscription.redelivered",
                        subscription_id,
                        member_id,
                        via_token,
                        serde_json::json!({
                            "delivery_id": new_id,
                            "redelivery_of": failed.id,
                            "event_kind": event_kind,
                            "event_id": event_id,
                        }),
                    ),
                )
                .await?;
                let Some(row) =
                    momo_webhook::load_delivery(conn, workspace_id, subscription_id, new_id)
                        .await?
                else {
                    return Ok(Err(ApiError::internal(
                        "event_subscriptions.redeliver",
                        "re-delivery log line missing",
                    )));
                };
                Ok(Ok(row))
            })
        })
        .await;
    let row = settle_db("event_subscriptions.redeliver", outcome)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(EventSubscriptionDeliveryResponse {
            delivery: delivery_dto(row),
        }),
    )
        .into_response())
}

/// Only an `oort` subscription has a signing secret. A Slack/Discord row holds
/// a sealed URL and `secret_ref IS NULL` (migration 221's
/// `event_subscription_destination_shape_ck`), so rotating one is refused as a
/// coded 400 up front instead of tripping that CHECK as a 500.
fn rotation_refusal(format: SubscriptionFormat) -> Option<ApiError> {
    (format != SubscriptionFormat::Oort).then(|| {
        ApiError::coded(
            StatusCode::BAD_REQUEST,
            "event_subscription_rotate_unsupported_format",
            "only oort subscriptions have a signing secret to rotate",
        )
    })
}

/// `POST …/event-subscriptions/{subscription}/rotate` — a new signing secret,
/// answered once. During the overlap (default one day) the previous secret's
/// signature is sent alongside the new one; after it, only the new one.
/// Slack/Discord subscriptions are refused ([`rotation_refusal`]).
pub async fn rotate(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, subscription)): Path<(String, String)>,
    Json(request): Json<RotateEventSubscriptionRequest>,
) -> Result<Json<RotatedEventSubscriptionResponse>, ApiError> {
    require_human(&principal, "event subscriptions require a human admin")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let subscription_id = path_uuid(&subscription, "invalid event subscription id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let overlap_seconds = momo_webhook::validated_overlap_seconds(request.overlap_seconds)
        .ok_or_else(|| {
            ApiError::bad_request(format!(
                "overlapSeconds must be between 0 and {}",
                momo_webhook::MAX_ROTATION_OVERLAP_SECONDS
            ))
        })?;

    // Minted before the transaction so the stored reference and the secret in
    // the response are provably derived from ONE value.
    let secret_ref = momo_webhook::random_reference();
    let outcome: DbRejectable<momo_webhook::RotatedSubscription> = {
        let secret_ref = secret_ref.clone();
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = authorize_in_write_tx(conn, workspace_id, member_id).await?
                {
                    return Ok(Err(rejection));
                }
                if momo_webhook::lock_subscription_for_operation(
                    conn,
                    workspace_id,
                    subscription_id,
                )
                .await?
                .is_none()
                    || !subscription_visible_to_member(
                        conn,
                        workspace_id,
                        subscription_id,
                        member_id,
                    )
                    .await?
                {
                    return Ok(Err(not_found_subscription()));
                }
                // The format is immutable, so reading it before the UPDATE
                // cannot race a change. 403 → 404 → format refusal, in order.
                let Some(format) =
                    load_subscription_format(conn, workspace_id, subscription_id).await?
                else {
                    return Ok(Err(not_found_subscription()));
                };
                if let Some(refusal) = rotation_refusal(format) {
                    return Ok(Err(refusal));
                }
                let Some(rotated) = momo_webhook::rotate_subscription_secret(
                    conn,
                    workspace_id,
                    subscription_id,
                    &secret_ref,
                    overlap_seconds,
                    member_id,
                )
                .await?
                else {
                    return Ok(Err(not_found_subscription()));
                };
                write_audit(
                    conn,
                    &operation_audit(
                        workspace_id,
                        "event_subscription.secret_rotated",
                        subscription_id,
                        member_id,
                        via_token,
                        serde_json::json!({ "overlap_seconds": overlap_seconds }),
                    ),
                )
                .await?;
                Ok(Ok(rotated))
            })
        })
        .await
    };
    let rotated = settle_db("event_subscriptions.rotate", outcome)?;
    let secret = momo_webhook::outbound_secret(&state.webhook.outbound_master_key, &secret_ref);
    Ok(Json(RotatedEventSubscriptionResponse {
        id: rotated.id.to_string(),
        secret,
        signature_version: SIGNATURE_VERSION,
        algorithm: ALGORITHM,
        previous_secret_expires_at_ms: rotated.previous_secret_expires_at.map(epoch_ms),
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
            channel_ids: Vec::new(),
            approved_private_channel_id: None,
            url: Some("https://example.com/hook".into()),
            url_masked: None,
            event_kinds: vec!["mention".into()],
            include_body: false,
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
            channel_ids: Vec::new(),
            approved_private_channel_id: None,
            url: None,
            url_masked: Some(masked.to_string()),
            event_kinds: vec!["mention".into()],
            include_body: false,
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
        assert_eq!(row["scope"], "workspace");
        assert_eq!(row["channelIds"], serde_json::json!([]));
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

    /// #6746: a delivery-log line carries metadata only.
    #[test]
    fn a_delivery_line_carries_no_body_url_or_secret() {
        let json: Value = serde_json::to_value(EventSubscriptionDeliveriesResponse {
            deliveries: vec![delivery_dto(DeliveryLogRow {
                delivery_id: 7,
                subscription_id: Uuid::from_u128(1),
                event_kind: "mention".into(),
                event_id: Some(Uuid::from_u128(9)),
                redelivery_of: Some(5),
                is_test: false,
                outcome: "failed".into(),
                attempts: 8,
                http_status: Some(503),
                duration_ms: Some(120),
                failure_class: Some("server_error".into()),
                created_at: Utc.timestamp_opt(1_700_000_000, 0).unwrap(),
                last_attempt_at: None,
                finished_at: None,
            })],
        })
        .expect("serialize");
        let line = &json["deliveries"][0];
        for forbidden in ["body", "url", "secret", "payload", "data", "props"] {
            assert!(line.get(forbidden).is_none(), "{json}");
        }
        assert_eq!(line["id"], "7");
        assert_eq!(line["redeliveryOf"], "5");
        assert_eq!(line["httpStatus"], 503);
        assert_eq!(line["durationMs"], 120);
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
    fn parse_scope_enforces_switch_and_shape() {
        assert!(parse_scope(None, None, false).unwrap().is_empty());
        let (c1, c2) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let ids = vec![c2.to_string(), c1.to_string(), c2.to_string()];
        assert_eq!(
            parse_scope(Some("channels"), Some(&ids), true).unwrap(),
            vec![c1, c2]
        );
        assert_eq!(
            parse_scope(Some("channels"), Some(&ids), false)
                .unwrap_err()
                .code,
            Some("event_subscription_channel_scope_disabled")
        );
        for (s, c) in [
            (None, Some(ids.as_slice())),
            (Some("workspace"), Some(ids.as_slice())),
            (Some("channels"), None),
            (Some("channels"), Some(&[][..])),
            (Some("dm"), None),
        ] {
            assert_eq!(
                parse_scope(s, c, true).unwrap_err().code,
                Some("invalid_subscription_scope")
            );
        }
    }

    #[test]
    fn channel_selection_error_maps_not_found_and_ineligible() {
        let nf = channel_selection_error(ChannelSelectionError::NotFound);
        assert_eq!(nf.status, StatusCode::NOT_FOUND);
        assert_eq!(nf.code, None);
        let inel = channel_selection_error(ChannelSelectionError::Ineligible);
        assert_eq!(inel.status, StatusCode::BAD_REQUEST);
        assert_eq!(inel.code, Some("event_subscription_ineligible_channel"));
    }

    /// #6769: Slack/Discord rows have no signing secret (`secret_ref IS NULL`);
    /// rotate must refuse them with a coded 400, and must not refuse oort.
    #[test]
    fn rotation_is_refused_for_every_format_but_oort() {
        assert!(rotation_refusal(SubscriptionFormat::Oort).is_none());
        for format in [SubscriptionFormat::Slack, SubscriptionFormat::Discord] {
            let err = rotation_refusal(format).expect("non-oort rotate is refused");
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{format:?}");
            assert_eq!(
                err.code,
                Some("event_subscription_rotate_unsupported_format"),
                "{format:?}"
            );
        }
    }

    /// #6951: a test send to Slack/Discord would post into a real channel; it is
    /// refused with a coded 400, and oort is not refused.
    #[test]
    fn test_send_is_refused_for_every_format_but_oort() {
        assert!(test_send_refusal(SubscriptionFormat::Oort).is_none());
        for format in [SubscriptionFormat::Slack, SubscriptionFormat::Discord] {
            let err = test_send_refusal(format).expect("non-oort test send is refused");
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{format:?}");
            assert_eq!(
                err.code,
                Some("event_subscription_test_unsupported_format"),
                "{format:?}"
            );
        }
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
        let body_toggle: UpdateEventSubscriptionRequest =
            serde_json::from_str(r#"{"includeBody":true}"#).expect("decode");
        assert!(!body_toggle.is_empty());
    }

    #[test]
    fn message_created_selection_enforces_switch_and_oort_v1() {
        let mc = vec![MESSAGE_CREATED_EVENT_KIND.to_string()];
        let err = validate_message_created_selection(false, SubscriptionFormat::Oort, "v1", &mc)
            .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);
        assert_eq!(
            err.code,
            Some("event_subscription_message_created_disabled")
        );
        for (format, ver) in [
            (SubscriptionFormat::Slack, "v1"),
            (SubscriptionFormat::Discord, "v1"),
            (SubscriptionFormat::Oort, "v0"),
        ] {
            let err = validate_message_created_selection(true, format, ver, &mc).unwrap_err();
            assert_eq!(err.status, StatusCode::BAD_REQUEST);
            assert_eq!(
                err.code,
                Some("event_subscription_message_created_unsupported")
            );
        }
        assert!(
            validate_message_created_selection(true, SubscriptionFormat::Oort, "v1", &mc).is_ok()
        );
        assert!(validate_message_created_selection(
            false,
            SubscriptionFormat::Slack,
            "v0",
            &["mention".to_string()],
        )
        .is_ok());
    }

    #[test]
    fn lifecycle_events_selection_enforces_switch_and_oort_v1() {
        for kind in [
            APPROVAL_RESOLVED_EVENT_KIND,
            SUBSCRIPTION_DISABLED_EVENT_KIND,
        ] {
            let sel = vec![kind.to_string()];
            let err =
                validate_lifecycle_events_selection(false, SubscriptionFormat::Oort, "v1", &sel)
                    .unwrap_err();
            assert_eq!(err.status, StatusCode::CONFLICT);
            assert_eq!(
                err.code,
                Some("event_subscription_lifecycle_events_disabled")
            );
            for (format, ver) in [
                (SubscriptionFormat::Slack, "v1"),
                (SubscriptionFormat::Discord, "v1"),
                (SubscriptionFormat::Oort, "v0"),
            ] {
                let err = validate_lifecycle_events_selection(true, format, ver, &sel).unwrap_err();
                assert_eq!(err.status, StatusCode::BAD_REQUEST);
                assert_eq!(
                    err.code,
                    Some("event_subscription_lifecycle_events_unsupported")
                );
            }
            assert!(validate_lifecycle_events_selection(
                true,
                SubscriptionFormat::Oort,
                "v1",
                &sel
            )
            .is_ok());
        }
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

    #[test]
    fn create_request_client_request_id_omits_or_parses_and_refuses_explicit_null() {
        let omitted: CreateEventSubscriptionRequest =
            serde_json::from_str(r#"{"url":"https://example.com/h","eventKinds":["mention"]}"#)
                .expect("omitted clientRequestId");
        assert!(omitted.client_request_id.is_none());

        let present: CreateEventSubscriptionRequest = serde_json::from_str(
            r#"{"url":"https://example.com/h","eventKinds":["mention"],"clientRequestId":"req_7732-a"}"#,
        )
        .expect("present clientRequestId");
        assert_eq!(present.client_request_id.as_deref(), Some("req_7732-a"));

        assert!(
            serde_json::from_str::<CreateEventSubscriptionRequest>(
                r#"{"url":"https://example.com/h","eventKinds":["mention"],"clientRequestId":null}"#,
            )
            .is_err(),
            "explicit null clientRequestId must be rejected"
        );
    }

    #[tokio::test]
    async fn create_body_rejection_maps_explicit_null_client_request_id_to_400() {
        use axum::extract::FromRequest;

        let req = axum::http::Request::builder()
            .header(header::CONTENT_TYPE, "application/json")
            .body(axum::body::Body::from(
                r#"{"url":"https://example.com/h","eventKinds":["mention"],"clientRequestId":null}"#,
            ))
            .unwrap();
        let err = Json::<CreateEventSubscriptionRequest>::from_request(req, &())
            .await
            .map_err(create_body_error)
            .unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
    }
}
