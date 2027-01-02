//! ADR-0162 증보 12 (#6767) — the Agent Port event door, server side.
//!
//! * [`door_for`] — EV1 · EV2 ① · EV8: whether this caller's view carries the door.
//!   The install switch (`MOMO_AGENT_PORT_EVENTS_ENABLED`, exact `true`, off by
//!   default) is read first and costs no query when off.
//! * [`execute`] — `events/subscribe` · `events/unsubscribe`. This process makes
//!   **no outbound request** (invariant #2): a subscribe queues one verification
//!   that `momo-webhook-sender` performs against the pinned, vetted address, and
//!   waits a bounded time for its verdict.
//! * REST — the workspace switch (admin, audited) and the connection's signal
//!   status (host name only; admin for a team or pending connection, the owner
//!   only for a personal agent's connection — #6651, ADR-0229 R04).
//! * [`open_switch_with_approval_in_tx`] — 증보 23: an admin who approves a sign-in
//!   opens a workspace switch nobody has set.
//!
//! ```text
//! GET  /v1/workspaces/{ws}/agent-port-events                                  switch
//! PUT  /v1/workspaces/{ws}/agent-port-events                                  switch
//! GET  /v1/workspaces/{ws}/hosted-agent-connections/{connection}/event-signal status
//! ```

use std::sync::OnceLock;
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::{active_workspace_role, Principal};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::DbError;
use momo_mcp::{events_success, EventsCall, HttpResponse, ToolEra, JSON_CONTENT_TYPE};
use momo_webhook::agent_events::{
    self as events, BeginSubscribe, VerificationState, CALLBACK_ENDPOINT_ERROR,
};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::error::ApiError;
use crate::routes::agent_port_tools::HostedCaller;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, require_human, settle_db,
    workspace_scope,
};
use crate::AppState;

/// The install half of EV8 and the allowlist of P8, read once from the environment.
#[derive(Debug, Clone, Default)]
pub struct EventsInstallConfig {
    pub enabled: bool,
    pub allowed_hosts: Vec<String>,
}

static INSTALL: OnceLock<EventsInstallConfig> = OnceLock::new();

impl EventsInstallConfig {
    pub fn from_env() -> EventsInstallConfig {
        let read = |key: &str| std::env::var(key).ok();
        EventsInstallConfig {
            enabled: read("MOMO_AGENT_PORT_EVENTS_ENABLED")
                .as_deref()
                .map(str::trim)
                == Some("true"),
            allowed_hosts: events::parse_allowed_hosts(
                &read("MOMO_AGENT_PORT_EVENTS_ALLOWED_HOSTS").unwrap_or_default(),
            ),
        }
    }
}

/// The process-wide install switch. A test may pin it before first use.
pub fn install() -> &'static EventsInstallConfig {
    INSTALL.get_or_init(EventsInstallConfig::from_env)
}

/// Test seam: pin the install config (first call wins, like the env read).
pub fn pin_install_for_tests(config: EventsInstallConfig) -> bool {
    INSTALL.set(config).is_ok()
}

/// Audit actions (EV10). Details carry closed tokens and the host only.
const AUDIT_SUBSCRIBED: &str = "agent_port.events.subscribed";
const AUDIT_UNSUBSCRIBED: &str = "agent_port.events.unsubscribed";
const AUDIT_VERIFY_FAILED: &str = "agent_port.events.verification_failed";
const AUDIT_REFUSED: &str = "agent_port.events.refused";
const AUDIT_SWITCH: &str = "agent_port.events.switch_changed";

/// EV1 · EV2 ① · EV8: is the door open for this caller? `None` = closed.
pub(crate) async fn door_for(state: &AppState, caller: HostedCaller) -> Option<events::DoorFacts> {
    if !install().enabled {
        return None;
    }
    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            events::door_open_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
                caller.token_id,
            )
            .await
        })
    })
    .await;
    match outcome {
        Ok(door) => door,
        Err(error) => {
            tracing::error!(error = %error, route = "/v1/mcp/agent-port", "event door resolution failed");
            None
        }
    }
}

fn rpc_error(id: &Value, code: i64, message: &str, reason: Option<&str>) -> HttpResponse {
    let mut error = json!({"code": code, "message": message});
    if let Some(reason) = reason {
        error["data"] = json!({"reason": reason});
    }
    HttpResponse {
        status: 400,
        body: Some(
            serde_json::to_vec(&json!({"jsonrpc": "2.0", "id": id, "error": error}))
                .expect("JSON value serialization is infallible"),
        ),
        content_type: Some(JSON_CONTENT_TYPE),
    }
}

/// One closed refusal for everything the host may not learn the cause of.
fn refused(id: &Value) -> HttpResponse {
    rpc_error(id, -32602, "invalid events params", None)
}

fn callback_failed(id: &Value, reason: &str) -> HttpResponse {
    rpc_error(
        id,
        CALLBACK_ENDPOINT_ERROR,
        "callback endpoint error",
        Some(reason),
    )
}

async fn audit_line(
    state: &AppState,
    caller: HostedCaller,
    connection_id: Uuid,
    action: &str,
    detail: Value,
) {
    let action = action.to_string();
    let written = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            write_audit(
                conn,
                &AuditEntry::new(caller.workspace_id, action.clone())
                    .by(caller.agent_member_id)
                    .target("hosted_agent_connection", connection_id)
                    .with_schema(&format!("momo.{action}.v1"), detail),
            )
            .await
        })
    })
    .await;
    if let Err(error) = written {
        tracing::error!(error = %error, "agent port events audit write failed");
    }
}

/// Run a validated event call for a caller whose door is open.
pub(crate) async fn execute(
    state: &AppState,
    caller: HostedCaller,
    door: events::DoorFacts,
    call: EventsCall,
) -> HttpResponse {
    match call {
        EventsCall::Subscribe {
            id,
            era,
            url,
            secret,
            ttl_ms,
        } => {
            let ttl_seconds = events::granted_ttl_seconds(ttl_ms);
            subscribe(state, caller, door, (&id, era), &url, &secret, ttl_seconds).await
        }
        EventsCall::Unsubscribe { id, era, url } => {
            unsubscribe(state, caller, door, (&id, era), &url).await
        }
    }
}

/// `(id, era)` is whom the answer is for: the JSON-RPC id and the era that shapes a success.
async fn subscribe(
    state: &AppState,
    caller: HostedCaller,
    door: events::DoorFacts,
    (id, era): (&Value, ToolEra),
    url: &str,
    secret: &str,
    ttl_seconds: i64,
) -> HttpResponse {
    let connection_id = door.connection_id;
    let workspace_id = caller.workspace_id;
    // 1. Count the attempt first and commit it, whatever follows (EV3).
    let capped = momo_db::with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            events::count_subscribe_attempt_in_tx(conn, workspace_id, connection_id).await
        })
    })
    .await;
    match capped {
        Ok(false) => {}
        Ok(true) => {
            audit_line(
                state,
                caller,
                connection_id,
                AUDIT_REFUSED,
                json!({"reason": "subscribe_cap"}),
            )
            .await;
            return callback_failed(id, "rate_limited");
        }
        Err(error) => {
            tracing::error!(error = %error, "event subscribe attempt write failed");
            return refused(id);
        }
    }
    // 2. Address shape + allowlist (no DNS here; the sender vets and pins before it dials).
    let vetted = match events::vet_callback_url(url, &install().allowed_hosts) {
        Ok(vetted) => vetted,
        Err(refusal) => {
            if refusal == events::CallbackRefusal::NotAllowlisted {
                // The list is the operator's to mend and the answer names no host, so the name is
                // said here. It is a plain DNS name by now (the rule before this one), and the
                // hourly cap above bounds how often it is said.
                tracing::warn!(
                    host = events::callback_host(url).unwrap_or_default(),
                    "an event subscription names a receiving host that is not in MOMO_AGENT_PORT_EVENTS_ALLOWED_HOSTS"
                );
            }
            audit_line(
                state,
                caller,
                connection_id,
                AUDIT_REFUSED,
                json!({"reason": refusal.code()}),
            )
            .await;
            return refused(id);
        }
    };
    if events::parse_signing_secret(secret).is_err() {
        audit_line(
            state,
            caller,
            connection_id,
            AUDIT_REFUSED,
            json!({"reason": "secret_shape"}),
        )
        .await;
        return refused(id);
    }
    let host = vetted.host.clone();
    let absolute = vetted.absolute.clone();
    let master_key = state.webhook.outbound_master_key.clone();
    let secret_owned = secret.to_string();
    // 3. Under the connection lock: block, doorbell, refresh-or-verify.
    let begun = momo_db::with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            events::begin_subscribe_in_tx(
                conn,
                workspace_id,
                connection_id,
                &absolute,
                &secret_owned,
                &master_key,
                ttl_seconds,
            )
            .await
        })
    })
    .await;
    let verification_id = match begun {
        Ok(BeginSubscribe::Refreshed {
            subscription_id,
            expires_at,
        }) => {
            audit_line(
                state,
                caller,
                connection_id,
                AUDIT_SUBSCRIBED,
                json!({"host": host, "refreshed": true}),
            )
            .await;
            return subscribed((id, era), &subscription_id, expires_at);
        }
        Ok(BeginSubscribe::Verifying { verification_id }) => verification_id,
        Ok(BeginSubscribe::AttemptCapped) => {
            audit_line(
                state,
                caller,
                connection_id,
                AUDIT_REFUSED,
                json!({"reason": "verify_cap", "host": host}),
            )
            .await;
            return callback_failed(id, "rate_limited");
        }
        Ok(BeginSubscribe::Blocked) => {
            audit_line(
                state,
                caller,
                connection_id,
                AUDIT_REFUSED,
                json!({"reason": "verify_blocked", "host": host}),
            )
            .await;
            return callback_failed(id, "rate_limited");
        }
        Ok(BeginSubscribe::DoorbellPresent) => {
            audit_line(
                state,
                caller,
                connection_id,
                AUDIT_REFUSED,
                json!({"reason": "doorbell_present"}),
            )
            .await;
            return refused(id);
        }
        Ok(BeginSubscribe::NotActive) => return refused(id),
        Err(error) => {
            tracing::error!(error = %error, "event subscribe begin failed");
            return refused(id);
        }
    };
    // 4. Wait for the sender's verdict (no transaction is held while waiting).
    let deadline = tokio::time::Instant::now()
        + Duration::from_secs(events::VERIFY_DEADLINE_SECONDS as u64 + 1);
    let verdict = loop {
        let state_now = momo_db::with_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                events::verification_state_in_tx(conn, workspace_id, verification_id).await
            })
        })
        .await;
        match state_now {
            Ok(VerificationState::Pending) if tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            Ok(VerificationState::Pending) => break VerificationState::Failed("timeout".into()),
            Ok(other) => break other,
            Err(error) => {
                tracing::error!(error = %error, "event verification read failed");
                break VerificationState::Failed("internal".into());
            }
        }
    };
    let verified = verdict == VerificationState::Verified;
    // 5. Re-check the door in the finishing transaction, then upsert or record the failure.
    let agent = caller.agent_member_id;
    let token = caller.token_id;
    let finished = momo_db::with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            // ADR-0162 증보 22 WK7 (#8092): held first, so an address being made meanwhile sees the subscription or ends here.
            momo_auth::agent_wake::hold_connection_for_waking_in_tx(
                conn,
                workspace_id,
                connection_id,
            )
            .await?;
            let still_open = events::door_open_in_tx(conn, workspace_id, agent, token)
                .await?
                .is_some();
            let done = events::finish_subscribe_in_tx(
                conn,
                workspace_id,
                connection_id,
                verification_id,
                verified && still_open,
            )
            .await?;
            if done.is_some() {
                crate::routes::agent_wake::end_for_push_path_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    agent,
                    Some(token),
                )
                .await?;
            }
            Ok(done)
        })
    })
    .await;
    match (verdict, finished) {
        (_, Ok(Some(done))) => {
            audit_line(
                state,
                caller,
                connection_id,
                AUDIT_SUBSCRIBED,
                json!({"host": host, "refreshed": false}),
            )
            .await;
            subscribed((id, era), &done.subscription_id, done.expires_at)
        }
        (VerificationState::Failed(reason), Ok(None)) => {
            let reason = closed_reason(&reason);
            audit_line(
                state,
                caller,
                connection_id,
                AUDIT_VERIFY_FAILED,
                json!({"host": host, "reason": reason}),
            )
            .await;
            callback_failed(id, reason)
        }
        (_, Ok(None)) => refused(id),
        (_, Err(error)) => {
            tracing::error!(error = %error, "event subscribe finish failed");
            refused(id)
        }
    }
}

fn closed_reason(reason: &str) -> &'static str {
    match reason {
        "timeout" => "timeout",
        "challenge_failed" => "challenge_failed",
        "address_refused" => "address_refused",
        "redirect" => "redirect",
        "http_status" => "http_status",
        _ => "challenge_failed",
    }
}

fn subscribed(
    (id, era): (&Value, ToolEra),
    subscription_id: &str,
    expires_at: chrono::DateTime<chrono::Utc>,
) -> HttpResponse {
    events_success(
        era,
        id,
        json!({
            "id": subscription_id,
            "refreshBefore": expires_at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "cursor": Value::Null,
            "truncated": false,
        }),
    )
}

async fn unsubscribe(
    state: &AppState,
    caller: HostedCaller,
    door: events::DoorFacts,
    (id, era): (&Value, ToolEra),
    url: &str,
) -> HttpResponse {
    let workspace_id = caller.workspace_id;
    let connection_id = door.connection_id;
    let url = url.to_string();
    let removed = momo_db::with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(
            async move { events::unsubscribe_in_tx(conn, workspace_id, connection_id, &url).await },
        )
    })
    .await;
    match removed {
        Ok(Some(host)) => {
            audit_line(
                state,
                caller,
                connection_id,
                AUDIT_UNSUBSCRIBED,
                json!({"host": host}),
            )
            .await;
            events_success(era, id, json!({}))
        }
        // Idempotent: nothing to remove is still a success.
        Ok(None) => events_success(era, id, json!({})),
        Err(error) => {
            tracing::error!(error = %error, "event unsubscribe failed");
            refused(id)
        }
    }
}

// ---------------------------------------------------------------------------
// REST — the workspace switch and the signal status
// ---------------------------------------------------------------------------

fn no_store(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn require_admin(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Result<(), ApiError>, DbError> {
    if active_workspace_role(conn, workspace_id, member_id)
        .await?
        .is_some_and(|role| role.is_admin())
    {
        Ok(Ok(()))
    } else {
        Ok(Err(ApiError::forbidden("workspace admin required")))
    }
}

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetEventsSwitchRequest {
    pub enabled: bool,
}

/// The workspace's signals as they will be once a sign-in is approved (ADR-0162 증보 23 AS1).
pub(crate) struct SignalsAfterApproval {
    /// The switch is on. It is the whole workspace's, not one connection's.
    pub on: bool,
    /// How many other sign-in connections it reaches: they are attached already.
    pub reach_others: i64,
    /// It stays off, and whoever approves cannot change that: an admin has to (ADR-0162 증보 29).
    pub need_admin: bool,
}

/// ADR-0162 증보 23 AS1: what the consent screen says about the signals before the button. An admin's
/// approval opens a switch nobody has set; an "off" an admin chose stays off (AS3), and an approval by
/// anybody else moves nothing.
///
/// The others are counted for an admin alone, and only when the signals will be on. The number is of the
/// whole workspace, people's personal connections among them; which ones they are is not said here, and
/// that is their owner's alone to read (ADR-0229 R04).
pub(crate) async fn signals_after_approval_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    approver_is_admin: bool,
) -> Result<SignalsAfterApproval, DbError> {
    let on = install().enabled
        && events::workspace_switch_row_in_tx(conn, workspace_id)
            .await?
            .unwrap_or(approver_is_admin);
    let reach_others = if on && approver_is_admin {
        events::count_attached_sign_ins_in_tx(conn, workspace_id).await?
    } else {
        0
    };
    Ok(SignalsAfterApproval {
        on,
        reach_others,
        need_admin: install().enabled && !on && !approver_is_admin,
    })
}

/// ADR-0162 증보 23 AS2 · AS5: what [`signals_after_approval_in_tx`] promised, in the transaction of an
/// approval that stands. One audit line, and only when the switch moved.
pub(crate) async fn open_switch_with_approval_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    approver: Uuid,
    approver_is_admin: bool,
    via_token: Option<Uuid>,
) -> Result<(), DbError> {
    if !install().enabled
        || !approver_is_admin
        || !events::open_unset_workspace_switch_in_tx(conn, workspace_id, approver).await?
    {
        return Ok(());
    }
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, AUDIT_SWITCH)
            .by(approver)
            .via_token(via_token)
            .with_schema(
                "momo.agent_port.events.switch_changed.v1",
                json!({
                    "enabled": true,
                    "subscriptions_ended": 0,
                    "via": "oauth_consent",
                    "connection_id": connection_id,
                }),
            ),
    )
    .await?;
    Ok(())
}

/// `GET /v1/workspaces/{ws}/agent-port-events`
pub async fn get_switch(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Response, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let outcome = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if let Err(rejection) = require_admin(conn, workspace_id, member_id).await? {
                return Ok(Err(rejection));
            }
            Ok(Ok(events::workspace_switch_in_tx(conn, workspace_id).await?))
        })
    })
    .await;
    let enabled = settle_db("agent_port_events.get_switch", outcome)?;
    Ok(no_store(
        StatusCode::OK,
        json!({"enabled": enabled, "installEnabled": install().enabled}),
    ))
}

/// `PUT /v1/workspaces/{ws}/agent-port-events` — turning it off ends every
/// subscription of the workspace in the same transaction (EV6), and both
/// directions leave an audit line (EV8). The first "off" of a workspace leaves one
/// too: it is what keeps an approval from opening the switch (증보 23 AS3).
pub async fn put_switch(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<SetEventsSwitchRequest>,
) -> Result<Response, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let enabled = request.enabled;
    let outcome = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if let Err(rejection) = require_admin(conn, workspace_id, member_id).await? {
                return Ok(Err(rejection));
            }
            let (previous, ended) =
                events::set_workspace_switch_in_tx(conn, workspace_id, enabled, member_id).await?;
            if previous != Some(enabled) {
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, AUDIT_SWITCH)
                        .by(member_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.agent_port.events.switch_changed.v1",
                            json!({"enabled": enabled, "subscriptions_ended": ended}),
                        ),
                )
                .await?;
            }
            Ok(Ok(()))
        })
    })
    .await;
    settle_db("agent_port_events.put_switch", outcome)?;
    Ok(no_store(
        StatusCode::OK,
        json!({"enabled": enabled, "installEnabled": install().enabled}),
    ))
}

/// `GET /v1/workspaces/{ws}/hosted-agent-connections/{connection}/event-signal`
/// (EV10): subscribed · last sent · last result · sent today and the caps · the
/// receiving **host name** only. Who may read it: `require_signal_reader`.
pub async fn get_signal_status(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, connection)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let connection_id = path_uuid(&connection, "invalid hosted connection id")?;
    let member_id = principal.member_id;
    let outcome = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if let Err(rejection) =
                require_signal_reader(conn, workspace_id, connection_id, member_id).await?
            {
                return Ok(Err(rejection));
            }
            Ok(Ok(events::load_event_signal_status_in_tx(
                conn,
                workspace_id,
                connection_id,
            )
            .await?))
        })
    })
    .await;
    let status = settle_db("agent_port_events.signal_status", outcome)?;
    Ok(no_store(
        StatusCode::OK,
        signal_status_json(connection_id, &status),
    ))
}

/// #6651 (ADR-0229 R04 · Acceptance #2 · #7): a personal agent's connection is
/// read by its active non-guest owner only, through the same gate as the other
/// connection doors (a non-owner admin gets that gate's refusal). A team or
/// pending connection — and an id naming no connection — keeps the admin rule.
async fn require_signal_reader(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    member_id: Uuid,
) -> Result<Result<(), ApiError>, DbError> {
    let agent_member_id: Option<Uuid> = momo_db::sqlx::query_scalar(
        "SELECT agent_member_id \
           FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(agent_member_id) = agent_member_id {
        if let Some(subject) =
            momo_agent::load_agent_subject_any_status_in_tx(conn, workspace_id, agent_member_id)
                .await?
        {
            if subject.is_personal() {
                return crate::routes::hosted_agent_connections::require_hosted_connection_manager_in_tx(
                    conn,
                    workspace_id,
                    connection_id,
                    member_id,
                )
                .await
                .map(|res| res.map(|_| ()));
            }
        }
    }
    require_admin(conn, workspace_id, member_id).await
}

/// The wire shape of the signal status. There is no field for the path or the secret.
pub fn signal_status_json(connection_id: Uuid, status: &events::EventSignalStatus) -> Value {
    json!({
        "connectionId": connection_id.to_string(),
        "subscribed": status.subscribed,
        "receiverHost": status.callback_host,
        "expiresAtMs": status.expires_at.map(epoch_ms),
        "lastSentAtMs": status.last_sent_at.map(epoch_ms),
        "lastResult": status.last_result,
        "sentToday": status.sent_today,
        "dailyCap": status.daily_cap,
        "hourlyCap": status.hourly_cap,
        "suspended": status.suspended,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The two spellings of the one event name must not drift apart.
    #[test]
    fn the_protocol_and_the_store_name_the_same_event() {
        assert_eq!(momo_mcp::events::EVENT_WORK_WAITING, events::EVENT_NAME);
    }

    /// EV5 · EV10: the status carries the host and never a path or a secret field.
    #[test]
    fn the_signal_status_names_the_host_only() {
        let status = events::EventSignalStatus {
            subscribed: true,
            callback_host: Some("receiver.example.com".into()),
            expires_at: None,
            last_sent_at: None,
            last_result: Some("ok_200".into()),
            sent_today: 3,
            daily_cap: events::SENDS_PER_DAY,
            hourly_cap: events::SENDS_PER_HOUR,
            suspended: false,
        };
        let value = signal_status_json(Uuid::nil(), &status);
        let body = value.to_string();
        assert!(body.contains("receiver.example.com"));
        // The closed key set: no field could carry the path or the secret.
        let mut keys: Vec<&str> = value
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "connectionId",
                "dailyCap",
                "expiresAtMs",
                "hourlyCap",
                "lastResult",
                "lastSentAtMs",
                "receiverHost",
                "sentToday",
                "subscribed",
                "suspended"
            ]
        );
        for forbidden in ["https://", "secret", "whsec_", "/"] {
            assert!(
                !body.to_ascii_lowercase().contains(forbidden),
                "{forbidden} in {body}"
            );
        }
    }

    /// EV8: the install switch opens only on an exact `true` (default off).
    #[test]
    fn the_install_switch_is_off_unless_exactly_true() {
        let parse = |raw: Option<&str>| raw.map(str::trim) == Some("true");
        assert!(!parse(None));
        assert!(!parse(Some("1")));
        assert!(!parse(Some("TRUE")));
        assert!(parse(Some("true")));
    }

    #[test]
    fn callback_failure_reasons_are_closed_tokens() {
        assert_eq!(closed_reason("timeout"), "timeout");
        assert_eq!(
            closed_reason("anything the sender wrote"),
            "challenge_failed"
        );
    }
}
