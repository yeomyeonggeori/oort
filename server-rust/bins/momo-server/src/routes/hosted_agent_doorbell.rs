//! ADR-0171 hosted-connection doorbell register/unregister.
//!
//! ```text
//! PUT    /v1/workspaces/{ws}/hosted-agent-connections/{id}/doorbell
//! DELETE /v1/workspaces/{ws}/hosted-agent-connections/{id}/doorbell
//! POST   /v1/workspaces/{ws}/hosted-agent-connections/{id}/doorbell/ring   (ADR-0200 D4)
//! ```
//!
//! Off (`MOMO_DOORBELL_ENABLED` ≠ exact `true`) is an empty 404 — the same
//! answer an unknown path gets. Members are told which it is by the workspace read
//! (`doorbellEnabled`, #8092), so that an app offers the form only where it works.
//!
//! A registration is tried at once: the doorbell is rung one time and the answer says
//! how that went ([`first_ring`]). This process sends nothing itself.

use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::{active_workspace_role, Principal};
use momo_db::audit::{write_audit, AuditEntry};
use momo_webhook::{
    ask_first_ring_in_tx, load_doorbell_projection_in_tx, register_doorbell_in_tx,
    request_manual_ring_in_tx, unregister_doorbell_in_tx, DoorbellProjection,
    DoorbellRegisterError, FirstRing, OutboundUrl, OutboundUrlError, RingOutcome,
    SystemHostResolver, DOORBELL_SECRET_MAX_BYTES,
};
use serde_json::json;
use uuid::Uuid;

use crate::dto::{
    HostedDoorbellFirstRingDto, HostedDoorbellResponse, HostedDoorbellRingResponse,
    RegisterHostedDoorbellRequest,
};
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, require_human, settle_db,
    workspace_scope,
};
use crate::AppState;

fn no_store<T: serde::Serialize>(status: StatusCode, body: T) -> Response {
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

/// Flag-off and unknown-path share this answer so a closed gate is not a 503.
fn not_found_empty() -> Response {
    let mut response = StatusCode::NOT_FOUND.into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// How long a registration waits to hear how its first ring went. The sender looks a few times a second and gives a receiver ten
/// seconds, so this hears of one that is slow, and not of one that had to be tried again.
pub const FIRST_RING_WAIT: Duration = Duration::from_secs(12);
const FIRST_RING_LOOK_EVERY: Duration = Duration::from_millis(200);

fn doorbell_dto(connection_id: Uuid, projection: DoorbellProjection) -> HostedDoorbellResponse {
    HostedDoorbellResponse {
        connection_id: connection_id.to_string(),
        url: projection.url,
        secret_masked: projection.secret_masked,
        registered_at_ms: epoch_ms(projection.registered_at),
        last_fired_at_ms: projection.last_fired_at.map(epoch_ms),
        last_status: projection.last_status,
        ring: None,
    }
}

/// The doorbell as the sender left it, once it has rung this registration, or `None` when it was not heard of in time, or
/// another registration took its place meanwhile. No transaction is open between two looks.
async fn first_ring(
    state: &AppState,
    workspace_id: Uuid,
    connection_id: Uuid,
    registered: &DoorbellProjection,
) -> Option<DoorbellProjection> {
    let asked = tokio::time::Instant::now();
    while asked.elapsed() < state.doorbell_first_ring_wait {
        tokio::time::sleep(FIRST_RING_LOOK_EVERY).await;
        let now = momo_db::with_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                load_doorbell_projection_in_tx(conn, workspace_id, connection_id).await
            })
        })
        .await;
        match now {
            Ok(Some(now)) if now.registered_at == registered.registered_at => {
                if now.last_fired_at.is_some() {
                    return Some(now);
                }
            }
            Ok(_) => return None,
            // It is registered, and that is what was asked for. How the ring went is read again with the connection.
            Err(error) => {
                tracing::warn!(error = %error, "the first ring of a doorbell could not be looked up");
                return None;
            }
        }
    }
    None
}

fn first_ring_dto(rung: Option<&DoorbellProjection>) -> HostedDoorbellFirstRingDto {
    let status = rung.and_then(|rung| rung.last_status.clone());
    HostedDoorbellFirstRingDto {
        result: match &status {
            Some(status) if status.starts_with("ok_") => "delivered",
            Some(_) => "failed",
            None => "pending",
        },
        status,
        next_allowed_at_ms: None,
    }
}

async fn authorize(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    member_id: Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    crate::routes::hosted_agent_connections::require_hosted_connection_manager_in_tx(
        conn,
        workspace_id,
        connection_id,
        member_id,
    )
    .await
    .map(|res| res.map(|_| ()))
}

async fn preauthorize(
    state: &AppState,
    workspace_id: Uuid,
    connection_id: Uuid,
    member_id: Uuid,
) -> Result<(), ApiError> {
    let outcome = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move { authorize(conn, workspace_id, connection_id, member_id).await })
    })
    .await;
    settle_db("hosted_agent_doorbell.authorize", outcome)
}

async fn validate_url(state: &AppState, raw: &str) -> Result<OutboundUrl, ApiError> {
    let allow_http = state.webhook.allow_development_http;
    let url = momo_webhook::validated_url(raw, allow_http).map_err(url_error)?;
    momo_webhook::validated_resolved_addresses(&url, &SystemHostResolver)
        .await
        .map_err(url_error)?;
    Ok(url)
}

fn url_error(error: OutboundUrlError) -> ApiError {
    ApiError::bad_request(error.to_string())
}

/// `PUT /v1/workspaces/{ws}/hosted-agent-connections/{connection}/doorbell`
///
/// `200` is that it is registered, whatever its first ring (`ring` in the answer) came to.
pub async fn register(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
    Json(request): Json<RegisterHostedDoorbellRequest>,
) -> Result<Response, ApiError> {
    if !state.webhook.doorbell_enabled {
        return Ok(not_found_empty());
    }
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    preauthorize(&state, workspace_id, connection_id, member_id).await?;
    if request.secret.trim().len() > DOORBELL_SECRET_MAX_BYTES {
        return Err(ApiError::bad_request(
            "doorbell secret exceeds the sealed-box bound",
        ));
    }
    let url = validate_url(&state, &request.url).await?;
    let secret = request.secret.clone();
    let master_key = state.webhook.outbound_master_key.clone();
    let absolute = url.absolute.clone();

    let outcome = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if let Err(rejection) = authorize(conn, workspace_id, connection_id, member_id).await? {
                return Ok(Err(rejection));
            }
            // ADR-0162 증보 12 EV9 · ADR-0171 #6744 증보 (#6767): one receiver per connection —
            // a connection whose host holds an event subscription takes no doorbell.
            if momo_webhook::agent_events::has_event_subscription_in_tx(
                conn,
                workspace_id,
                connection_id,
            )
            .await?
            {
                return Ok(Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "this connection already has an event subscription",
                )));
            }
            match register_doorbell_in_tx(
                conn,
                workspace_id,
                connection_id,
                member_id,
                &absolute,
                &secret,
                &master_key,
            )
            .await?
            {
                Ok(projection) => {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, "hosted_agent.doorbell.registered")
                            .by(member_id)
                            .target("hosted_agent_connection", connection_id)
                            .via_token(via_token)
                            .with_schema(
                                "momo.hosted_agent.doorbell.registered.v1",
                                json!({
                                    "host": url_host(&absolute),
                                    "secret_masked": projection.secret_masked,
                                }),
                            ),
                    )
                    .await?;
                    // ADR-0162 증보 22 WK7 (#8092): the doorbell wakes it from now on. The registration above holds the connection.
                    crate::routes::agent_wake::end_for_push_path_in_tx(
                        conn,
                        workspace_id,
                        connection_id,
                        member_id,
                        via_token,
                    )
                    .await?;
                    let ring =
                        ask_first_ring_in_tx(conn, workspace_id, connection_id, member_id).await?;
                    Ok(Ok((projection, ring)))
                }
                Err(DoorbellRegisterError::NotFound) => {
                    Ok(Err(ApiError::not_found("hosted connection not found")))
                }
                Err(DoorbellRegisterError::NotActive) => Ok(Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "doorbell requires an active hosted connection",
                ))),
                Err(DoorbellRegisterError::Seal(error)) => {
                    Ok(Err(ApiError::bad_request(error.to_string())))
                }
            }
        })
    })
    .await;

    let (registered, ring) = settle_db("hosted_agent_doorbell.register", outcome)?;
    let (projection, ring) = match ring {
        FirstRing::TooSoon { next_allowed_at } => (
            registered,
            HostedDoorbellFirstRingDto {
                result: "limited",
                status: None,
                next_allowed_at_ms: Some(epoch_ms(next_allowed_at)),
            },
        ),
        FirstRing::Asked => {
            let rung = first_ring(&state, workspace_id, connection_id, &registered).await;
            let ring = first_ring_dto(rung.as_ref());
            (rung.unwrap_or(registered), ring)
        }
    };
    let mut answer = doorbell_dto(connection_id, projection);
    answer.ring = Some(ring);
    Ok(no_store(StatusCode::OK, answer))
}

/// `DELETE /v1/workspaces/{ws}/hosted-agent-connections/{connection}/doorbell`
pub async fn unregister(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    if !state.webhook.doorbell_enabled {
        return Ok(not_found_empty());
    }
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if let Err(rejection) = authorize(conn, workspace_id, connection_id, member_id).await? {
                return Ok(Err(rejection));
            }
            let Some(projection) =
                unregister_doorbell_in_tx(conn, workspace_id, connection_id).await?
            else {
                return Ok(Err(ApiError::not_found("doorbell is not registered")));
            };
            write_audit(
                conn,
                &AuditEntry::new(workspace_id, "hosted_agent.doorbell.unregistered")
                    .by(member_id)
                    .target("hosted_agent_connection", connection_id)
                    .via_token(via_token)
                    .with_schema(
                        "momo.hosted_agent.doorbell.unregistered.v1",
                        json!({
                            "host": url_host(&projection.url),
                        }),
                    ),
            )
            .await?;
            Ok(Ok(projection))
        })
    })
    .await;

    let projection = settle_db("hosted_agent_doorbell.unregister", outcome)?;
    Ok(no_store(
        StatusCode::OK,
        doorbell_dto(connection_id, projection),
    ))
}

fn url_host(absolute: &str) -> String {
    momo_webhook::parse_outbound_url(absolute, true)
        .map(|url| url.host)
        .unwrap_or_else(|_| "unknown".to_string())
}

/// `POST /v1/workspaces/{ws}/hosted-agent-connections/{connection}/doorbell/ring`
/// (ADR-0200 D4 「다시 깨우기」, #3743).
///
/// A person asks the doorbell to ring now — the answer to 「깨웠지만 아직 안 가져감」 when
/// waiting for the next event is not acceptable. Allowed for a workspace admin or the
/// person who created the connection or the agent's recorded owner (each as a current, active workspace member); a channel member is not
/// enough, because every ring spends the owner's vendor usage (ADR-0162 증보 3 D16).
///
/// What it does is only **request**: the existing doorbell row is re-armed and the
/// sender fires the same content-free signal (ADR-0171 D2) through the same egress
/// policy on its next drain, so the answer is `202`, not "delivered". The result of
/// the ring lands where every ring's does: `lastFiredAtMs` / `lastStatus`.
///
/// Bounded at one per 60 seconds and five per hour per connection (`429` with
/// `Retry-After`). Closed exactly like the rest of the doorbell surface: with
/// `MOMO_DOORBELL_ENABLED` off this is an empty 404.
pub async fn ring(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    if !state.webhook.doorbell_enabled {
        return Ok(not_found_empty());
    }
    require_human(&principal, "human member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            // Every path — admin, creator, owner — needs an ACTIVE workspace membership
            // now, not just a token that was valid when it was issued.
            let Some(role) = active_workspace_role(conn, workspace_id, member_id).await? else {
                return Ok(Ok(RingOutcome::NotAllowed));
            };
            // #6651 (ADR-0229 R04): a personal agent's doorbell may only be
            // rung by its active non-guest human owner; a non-owner admin gets
            // the same non-disclosing 404 (`RingOutcome::NotAllowed`).
            let agent_member_id: Option<Uuid> = momo_db::sqlx::query_scalar(
                "SELECT agent_member_id \
                   FROM hosted_agent_connection \
                  WHERE workspace_id = $1 AND id = $2",
            )
            .bind(workspace_id)
            .bind(connection_id)
            .fetch_optional(&mut *conn)
            .await?;
            let mut is_admin = role.is_admin();
            if let Some(agent_member_id) = agent_member_id {
                if let Some(subject) = momo_agent::load_agent_subject_any_status_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                )
                .await?
                {
                    if subject.is_personal() {
                        let qual =
                            momo_agent::member_qualification_in_tx(conn, workspace_id, member_id)
                                .await?;
                        if !momo_agent::agent_connection_manager_authorizes(
                            &subject, member_id, qual,
                        ) {
                            return Ok(Ok(RingOutcome::NotAllowed));
                        }
                        is_admin = false;
                    }
                }
            }
            let outcome =
                request_manual_ring_in_tx(conn, workspace_id, connection_id, member_id, is_admin)
                    .await?;
            if matches!(outcome, RingOutcome::Requested { .. }) {
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "hosted_agent.doorbell.ring_requested")
                        .by(member_id)
                        .target("hosted_agent_connection", connection_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.hosted_agent.doorbell.ring_requested.v1",
                            json!({"as_admin": is_admin}),
                        ),
                )
                .await?;
            }
            Ok(Ok(outcome))
        })
    })
    .await;
    let outcome = settle_db("hosted_agent_doorbell.ring", outcome)?;

    match outcome {
        RingOutcome::Requested {
            requested_at,
            next_allowed_at,
        } => Ok(no_store(
            StatusCode::ACCEPTED,
            HostedDoorbellRingResponse {
                requested_at_ms: epoch_ms(requested_at),
                next_allowed_at_ms: epoch_ms(next_allowed_at),
            },
        )),
        // An unknown connection and one the caller may not ring answer alike: a person
        // who cannot ring it learns nothing about whether it exists.
        RingOutcome::NotFound | RingOutcome::NotAllowed => {
            Err(ApiError::not_found("hosted connection not found"))
        }
        RingOutcome::NotActive => Err(ApiError::new(
            StatusCode::CONFLICT,
            "doorbell requires an active hosted connection",
        )),
        RingOutcome::NotRegistered => Err(ApiError::new(
            StatusCode::CONFLICT,
            "no doorbell is registered for this connection",
        )),
        RingOutcome::Cooldown {
            retry_after_seconds,
        } => Ok(too_many_rings(
            "the doorbell was rung a moment ago",
            retry_after_seconds,
        )),
        RingOutcome::HourlyLimit {
            retry_after_seconds,
        } => Ok(too_many_rings(
            "the hourly limit of manual rings was reached",
            retry_after_seconds,
        )),
    }
}

fn too_many_rings(message: &str, retry_after_seconds: i64) -> Response {
    let mut response = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({"error": message, "retryAfterSeconds": retry_after_seconds})),
    )
        .into_response();
    if let Ok(value) = HeaderValue::from_str(&retry_after_seconds.to_string()) {
        response.headers_mut().insert(header::RETRY_AFTER, value);
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
