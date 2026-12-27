//! Huddle REST parity with Swift `HuddleRoutes` (ADR-0122 / HD-1).
//!
//! This is translation only: the `momo-messaging` huddle module owns all SQL,
//! audit, lifecycle, and transactional outbox. The sibling `livekit` module
//! owns the credential-shaped grant construction.
//!
//! `POST …/channels/{ch}/huddles` sits behind the per-member write budget
//! `rate_limit::MemberWrite::HuddleStart` (ADR-0208 D10 증보, #6405) so a
//! repeated start loop cannot flood channel members with immediate
//! `huddle_start` pushes (#2767). `active`, `join`, and `leave` stay outside
//! the budget (leaving is a safety action).

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use momo_auth::Principal;
use momo_messaging::{
    active_huddle, join_huddle, leave_huddle, start_huddle, EditedFrameRefs, Huddle, HuddleActor,
    HuddleError,
};
use serde::Serialize;

use crate::config::LiveKitConfig;
use crate::error::ApiError;
use crate::livekit::issue_livekit_token;
use crate::routes::auth_routes::MEMBERSHIP_BUSY_RETRY_SECONDS;
use crate::routes::shared::{audit_via_token_id, path_uuid, workspace_scope};
use crate::{rate_limit, routes, AppState};

/// Merged into the protected router before `auth::require_principal` wraps it.
pub(crate) fn router(state: &AppState) -> Router<AppState> {
    let member_write = |surface| {
        axum::middleware::from_fn_with_state((state.clone(), surface), rate_limit::member_write)
    };
    Router::new()
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/huddles",
            post(routes::huddles::start)
                .route_layer(member_write(rate_limit::MemberWrite::HuddleStart)),
        )
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/huddles/active",
            get(routes::huddles::active),
        )
        .route(
            "/v1/workspaces/{ws}/huddles/{huddle}/join",
            post(routes::huddles::join),
        )
        .route(
            "/v1/workspaces/{ws}/huddles/{huddle}/leave",
            post(routes::huddles::leave),
        )
}

#[derive(Debug, Serialize)]
pub(crate) struct HuddleResponse {
    huddle: Huddle,
}

#[derive(Debug, Serialize)]
pub(crate) struct ActiveHuddleResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    huddle: Option<Huddle>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JoinHuddleResponse {
    huddle: Huddle,
    livekit_url: String,
    token: String,
    expires_at_ms: i64,
    ttl_seconds: i64,
}

#[derive(Debug, Serialize)]
pub(crate) struct LeaveHuddleResponse {
    huddle: Huddle,
    ended: bool,
}

fn configured_livekit(state: &AppState) -> Result<&LiveKitConfig, ApiError> {
    state.livekit.as_deref().ok_or_else(huddles_not_configured)
}

fn huddles_not_configured() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "허들 미구성")
}

fn actor(principal: &Principal) -> HuddleActor {
    HuddleActor {
        member_id: principal.member_id,
        via_token_id: audit_via_token_id(principal),
    }
}

fn huddle_error(context: &str, error: HuddleError) -> ApiError {
    match error {
        HuddleError::ActiveChannelMembershipRequired => {
            ApiError::forbidden("active channel membership required")
        }
        HuddleError::ActiveHuddleChanged => ApiError::new(
            StatusCode::CONFLICT,
            "active huddle changed concurrently — retry",
        ),
        HuddleError::HuddleEnded => ApiError::new(StatusCode::CONFLICT, "huddle has ended"),
        HuddleError::RecordingConsentRequired => ApiError::new(
            StatusCode::CONFLICT,
            "recording consent is required before joining this recorded huddle",
        ),
        HuddleError::MemberNotPresent => {
            ApiError::new(StatusCode::CONFLICT, "member is not in this huddle")
        }
        // ADR-0122 증보 2026-11-30 D-H14 (#6235 ③).
        HuddleError::HuddleFull => {
            ApiError::coded(StatusCode::CONFLICT, "huddle_full", "huddle is full")
        }
        // A membership change holds the workspace's membership lock: nothing was read or
        // written, so the same 503 + `Retry-After` the login and the public join give.
        HuddleError::MembershipBusy => ApiError::busy(MEMBERSHIP_BUSY_RETRY_SECONDS),
        // ADR-0241 D6 (#8175).
        HuddleError::DmUnavailable => crate::routes::messages::dm_unavailable_refusal(),
        other => ApiError::internal(context, other),
    }
}

pub(crate) async fn start(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
) -> Result<impl IntoResponse, ApiError> {
    configured_livekit(&state)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let outcome = start_huddle(&state.pool, workspace_id, channel_id, actor(&principal))
        .await
        .map_err(|error| huddle_error("huddles.start", error))?;
    Ok((
        if outcome.created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(HuddleResponse {
            huddle: outcome.huddle,
        }),
    ))
}

pub(crate) async fn join(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, huddle)): Path<(String, String)>,
) -> Result<Json<JoinHuddleResponse>, ApiError> {
    let livekit = configured_livekit(&state)?.clone();
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let huddle_id = path_uuid(&huddle, "invalid huddle id")?;
    let api_key = livekit.api_key().to_string();
    let api_secret = livekit.api_secret().to_string();
    let outcome = join_huddle(
        &state.pool,
        workspace_id,
        huddle_id,
        actor(&principal),
        move |room_id, member_id, display_name| {
            issue_livekit_token(&api_key, &api_secret, room_id, member_id, display_name)
                .map_err(|_| HuddleError::GrantEncoding)
        },
    )
    .await
    .map_err(|error| huddle_error("huddles.join", error))?;
    Ok(Json(JoinHuddleResponse {
        huddle: outcome.huddle,
        livekit_url: livekit.url.clone(),
        token: outcome.grant.token,
        expires_at_ms: outcome.grant.expires_at_ms,
        ttl_seconds: outcome.grant.ttl_seconds,
    }))
}

pub(crate) async fn leave(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, huddle)): Path<(String, String)>,
) -> Result<Json<LeaveHuddleResponse>, ApiError> {
    configured_livekit(&state)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let huddle_id = path_uuid(&huddle, "invalid huddle id")?;
    let outcome = leave_huddle(
        &state.pool,
        workspace_id,
        huddle_id,
        actor(&principal),
        EditedFrameRefs::IncludeIfEnabled(state.message_refs_enabled),
    )
    .await
    .map_err(|error| huddle_error("huddles.leave", error))?;
    if let Some(record_message_id) = outcome.unclosed_record_message_id {
        tracing::warn!(
            workspace_id = %workspace_id,
            huddle_id = %huddle_id,
            record_message_id = %record_message_id,
            "huddle ended without updating its record message"
        );
    }
    Ok(Json(LeaveHuddleResponse {
        huddle: outcome.huddle,
        ended: outcome.ended,
    }))
}

pub(crate) async fn active(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
) -> Result<Json<ActiveHuddleResponse>, ApiError> {
    configured_livekit(&state)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let huddle = active_huddle(&state.pool, workspace_id, channel_id, principal.member_id)
        .await
        .map_err(|error| huddle_error("huddles.active", error))?;
    Ok(Json(ActiveHuddleResponse { huddle }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Method;
    use uuid::Uuid;

    async fn serve(app: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn huddle_routes_require_auth_and_only_start_spends_the_budget() {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .unwrap();
        pool.close().await;
        let state = AppState::new(pool, "test-secret".into(), "ws://127.0.0.1").with_rate_limit(
            crate::config::RateLimitConfig {
                huddle_start_per_member_limit: 1,
                ..Default::default()
            },
        );
        let app = serve(crate::build_app(state.clone())).await;

        // Supply the principal only on the inner router. With LiveKit unset, a
        // 503 proves the request reached the handler without needing PostgreSQL.
        let ws = Uuid::new_v4();
        let principal = Principal {
            member_id: Uuid::new_v4(),
            workspace_id: ws,
            token_id: None,
            scopes: vec![],
            kind: momo_auth::PrincipalKind::Human,
        };
        let member = serve(router(&state).layer(Extension(principal)).with_state(state)).await;
        let client = reqwest::Client::new();
        let request =
            |base: &str, method, path: &str| client.request(method, format!("{base}{path}")).send();
        let start = format!("/v1/workspaces/{ws}/channels/{}/huddles", Uuid::new_v4());
        let huddle = format!("/v1/workspaces/{ws}/huddles/{}", Uuid::new_v4());
        for (method, path) in [
            (Method::POST, start.clone()),
            (Method::GET, format!("{start}/active")),
            (Method::POST, format!("{huddle}/join")),
            (Method::POST, format!("{huddle}/leave")),
        ] {
            let denied = request(&app, method.clone(), &path).await.unwrap();
            assert_eq!(denied.status(), StatusCode::UNAUTHORIZED, "{path}");
            let response = request(&member, method, &path).await.unwrap();
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE, "{path}");
            let body: serde_json::Value = response.json().await.unwrap();
            assert_eq!(body["error"]["message"], "허들 미구성", "{path}");
        }
        let limited = request(&member, Method::POST, &start).await.unwrap();
        assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(limited.headers().contains_key("retry-after"));
    }

    #[test]
    fn missing_livekit_is_the_swift_503() {
        let error = huddles_not_configured();
        assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(error.message, "허들 미구성");
    }

    #[test]
    fn domain_rejections_keep_the_swift_status_and_message() {
        for (error, status, message) in [
            (
                HuddleError::ActiveChannelMembershipRequired,
                StatusCode::FORBIDDEN,
                "active channel membership required",
            ),
            (
                HuddleError::HuddleEnded,
                StatusCode::CONFLICT,
                "huddle has ended",
            ),
            (
                HuddleError::ActiveHuddleChanged,
                StatusCode::CONFLICT,
                "active huddle changed concurrently — retry",
            ),
            (
                HuddleError::RecordingConsentRequired,
                StatusCode::CONFLICT,
                "recording consent is required before joining this recorded huddle",
            ),
            (
                HuddleError::MemberNotPresent,
                StatusCode::CONFLICT,
                "member is not in this huddle",
            ),
            (
                HuddleError::HuddleFull,
                StatusCode::CONFLICT,
                "huddle is full",
            ),
        ] {
            let api = huddle_error("test", error);
            assert_eq!(api.status, status);
            assert_eq!(api.message, message);
        }
    }

    #[test]
    fn huddle_start_is_closed_to_agent_and_work_host_and_openapi_declares_429() {
        let ws = uuid::Uuid::new_v4();
        let ch = uuid::Uuid::new_v4();
        let path = format!("/v1/workspaces/{ws}/channels/{ch}/huddles");
        assert_eq!(
            momo_auth::required_agent_scope("POST", &path),
            None,
            "agent bearers must not bypass huddle start auth"
        );
        assert!(
            !crate::work_host_auth::is_allowed_signed_path(&axum::http::Method::POST, &path),
            "signed work hosts must not reach huddle start"
        );

        let openapi = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/openapi.yaml"
        ))
        .expect("read docs/api/openapi.yaml");
        let start = openapi
            .find("operationId: startHuddle")
            .expect("openapi.yaml defines startHuddle");
        let tail = &openapi[start..];
        let next_path = tail
            .find("\n  /v1/")
            .expect("openapi.yaml continues after startHuddle");
        let block = &tail[..next_path];
        let r429 = block
            .find("\"429\":")
            .expect("startHuddle must declare a 429 response in openapi.yaml");
        assert!(
            block[r429..].contains("$ref: \"#/components/responses/RateLimited\""),
            "startHuddle 429 must reference components/responses/RateLimited"
        );
    }
}
