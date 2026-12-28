//! Public inbound webhook ingress (#1265, ADR-0115).
//!
//! ```text
//! POST /v1/webhooks/{ws}/{installation}   native HMAC
//! POST /hooks/{token}                  Slack-compatible URL secret
//! ```
//!
//! Verification order is load-bearing (the inbound conformance suite sabotages
//! it): **signature/token → body-size → rate limit → replay → parse**. A replay
//! of a known `delivery_id` with a body that would 400 if parsed must still 200
//! because parse never runs. Direct `INSERT INTO message` is forbidden — the
//! send goes through [`momo_messaging::send_message_in_tx`].
//!
//! ## The per-installation budget (ADR-0004 증보 4 D3, #2066)
//!
//! The budget already existed as a sliding window (ADR-0115 D3,
//! `RATE_LIMIT_WEBHOOK_PER_INSTALLATION`); what it lacked was a durable record,
//! so a leaked URL token could be throttled all night and leave nothing behind
//! but a 429 the attacker saw. Each burst now also writes ONE
//! `webhook.rate_limited` audit row — one, not one per request, because the
//! limiter hands out a first-denial reservation and the rest of the burst
//! carries `should_log: false`. The row names the installation, the dialect and
//! the budget. It never names the credential: no URL token, no token hash, no
//! `secret_ref`, no body, not even a fingerprint of them.

use std::time::Duration;

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures::StreamExt;
use momo_db::audit::{write_audit, AuditEntry};
use momo_messaging::{MessageType, NewMessage};
use momo_webhook::{
    attach_receipt_message, canonical_signature_base, deterministic_client_message_id,
    ingress_signature, insert_ingress_log, insert_raw_json_unfurl_tombstone_in_tx,
    insert_raw_payload_in_tx, insert_receipt, load_native_ingress, load_native_receipt,
    load_url_token_ingress, load_url_token_receipt, parse_native, parse_raw_json,
    parse_slack_compatible, signatures_equal, slack_dedupe_window_start, token_hash,
    valid_delivery_id, workspace_id_from_slack_token, BodyHasher, IngressReceipt, IngressTarget,
    NewIngressLog, NewRawPayload, ParsedRawJson, PayloadError, RawJsonError, ReceiptOutcome,
    RenderedMessage, WebhookMode, MAXIMUM_BODY_BYTES, RAW_JSON_MAX_BODY_BYTES,
    RAW_PAYLOAD_RETENTION_DAYS, REPLAY_WINDOW_SECONDS,
};
use momo_webhook::{
    author_is_agent_in_tx, compute_signal_group_key, decide_signal_job_for_signal_in_tx,
    execution_site_confirmed_for_target_in_tx, human_eligible_for_webhook_channel, ingress_gate,
    insert_signal_state_in_tx, is_self_outbound_reentry, is_signal_group_idle_in_tx,
    outbound_delivery_exists_in_tx, record_signal_paused_with_inbox_in_tx, AddressGateState,
    IngressGate, OutboundReentryHeaders, RemainingChecks, SignalAddress, SignalDispatch,
    SignalGroupInput,
};
use serde::Serialize;
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::error::ApiError;
use crate::routes::shared::{agent_tenant_tx, path_uuid, settle_db, DbRejectable};
use crate::AppState;

/// Same sentence on both routes for revoked/unknown/typo. Existence leak is
/// the status (404 vs 401), not the copy.
pub(crate) const UNKNOWN_INSTALLATION: &str = "webhook installation not found";
const INVALID_AUTH: &str = "invalid webhook authentication";
const TIMESTAMP_WINDOW: &str = "webhook timestamp is outside the replay window";
const BODY_TOO_LARGE: &str = "webhook body exceeds 262144 bytes";
/// A receive stop (`paused` / `revoked`) seen after authentication (ADR-0235 D2, #7175).
const ADDRESS_NOT_RECEIVING: &str = "webhook address is not receiving";

/// `audit_log.action` for a per-installation budget denial (ADR-0004 증보 4 D3).
/// One row per burst; the conformance suite counts them.
pub const WEBHOOK_RATE_LIMITED_ACTION: &str = "webhook.rate_limited";

const SIGNATURE_VERSION_HEADER: &str = "x-momo-signature-version";
const KEY_ID_HEADER: &str = "x-momo-key-id";
const TIMESTAMP_HEADER: &str = "x-momo-timestamp";
const DELIVERY_ID_HEADER: &str = "x-momo-delivery-id";
const SIGNATURE_HEADER: &str = "x-momo-signature";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookIngressResponse {
    pub receipt_id: String,
    pub message_id: String,
    pub seq: i64,
    pub duplicate: bool,
}

enum IngressOutcome {
    Fresh {
        receipt_id: Uuid,
        message_id: Uuid,
        seq: i64,
    },
    Duplicate(IngressReceipt),
    RateLimited {
        retry_after_seconds: u64,
    },
}

impl IngressOutcome {
    fn into_response(self) -> Response {
        match self {
            IngressOutcome::RateLimited {
                retry_after_seconds,
            } => {
                let mut response =
                    ApiError::new(StatusCode::TOO_MANY_REQUESTS, "rate limit exceeded")
                        .into_response();
                if let Ok(value) = retry_after_seconds.to_string().parse() {
                    response.headers_mut().insert("retry-after", value);
                }
                response
            }
            IngressOutcome::Fresh {
                receipt_id,
                message_id,
                seq,
            } => {
                let body = WebhookIngressResponse {
                    receipt_id: receipt_id.to_string(),
                    message_id: message_id.to_string(),
                    seq,
                    duplicate: false,
                };
                (StatusCode::CREATED, Json(body)).into_response()
            }
            IngressOutcome::Duplicate(existing) => {
                let body = WebhookIngressResponse {
                    receipt_id: existing.id.to_string(),
                    message_id: existing.message_id.to_string(),
                    seq: existing.seq,
                    duplicate: true,
                };
                (StatusCode::OK, Json(body)).into_response()
            }
        }
    }
}

fn body_too_large() -> ApiError {
    ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, BODY_TOO_LARGE)
}

fn payload_error(error: PayloadError) -> ApiError {
    ApiError::bad_request(error.message)
}

fn raw_json_error(error: RawJsonError) -> ApiError {
    let status = if error.is_too_large() {
        StatusCode::PAYLOAD_TOO_LARGE
    } else {
        StatusCode::BAD_REQUEST
    };
    ApiError::coded(status, error.code(), error.message())
}

fn header<'a>(request: &'a Request<Body>, name: &str) -> Option<&'a str> {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
}

const HARD_INGRESS_BODY_BYTES: usize = 2 * 1024 * 1024;

struct CollectedBody {
    bytes: axum::body::Bytes,
    body_bytes: usize,
    oversized: bool,
    sha256_hex: String,
}

fn body_bytes_i32(n: usize) -> i32 {
    i32::try_from(n).unwrap_or(i32::MAX)
}

async fn record_ingress_log(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
    outcome: ReceiptOutcome,
    body_bytes: usize,
    redacted_count: usize,
) -> Result<(), momo_db::DbError> {
    insert_ingress_log(
        conn,
        workspace_id,
        NewIngressLog {
            installation_id,
            outcome,
            body_bytes: body_bytes_i32(body_bytes),
            redacted_count: body_bytes_i32(redacted_count),
            signal_id: None,
        },
    )
    .await
}

async fn collect_body_hashed(request: Request<Body>) -> Result<CollectedBody, ApiError> {
    if let Some(length) = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
    {
        if length > HARD_INGRESS_BODY_BYTES {
            return Err(body_too_large());
        }
    }
    let mut stream = request.into_body().into_data_stream();
    let mut hasher = BodyHasher::default();
    let mut buf = Vec::new();
    let mut total = 0usize;
    let mut oversized = false;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| body_too_large())?;
        total = total.saturating_add(chunk.len());
        if total > HARD_INGRESS_BODY_BYTES {
            return Err(body_too_large());
        }
        hasher.update(&chunk);
        if total <= MAXIMUM_BODY_BYTES {
            buf.extend_from_slice(&chunk);
        } else if !oversized {
            oversized = true;
            buf.clear();
        }
    }
    Ok(CollectedBody {
        bytes: axum::body::Bytes::from(buf),
        body_bytes: total,
        oversized,
        sha256_hex: hasher.finish_hex(),
    })
}

enum NativeGateRejection {
    Unauthenticated(ApiError),
    Authenticated(ReceiptOutcome, ApiError),
}

/// Native verification order (ADR-0115 증보 1): signature -> receive status -> body size.
fn check_native_auth_then_gate(
    expected_sig: &str,
    presented_sig: &str,
    gate_state: &AddressGateState,
    oversized: bool,
) -> Result<(), NativeGateRejection> {
    let sig_ok = signatures_equal(expected_sig, presented_sig);
    let rejected = ingress_gate(gate_state) == IngressGate::Reject;
    if !sig_ok {
        return Err(NativeGateRejection::Unauthenticated(
            ApiError::unauthorized(INVALID_AUTH),
        ));
    }
    if rejected {
        return Err(NativeGateRejection::Authenticated(
            ReceiptOutcome::Paused,
            ApiError::new(StatusCode::NOT_FOUND, ADDRESS_NOT_RECEIVING),
        ));
    }
    if oversized {
        return Err(NativeGateRejection::Authenticated(
            ReceiptOutcome::BodyTooLarge,
            body_too_large(),
        ));
    }
    Ok(())
}

#[cfg(test)]
fn verify_native_auth_then_gate(
    expected_sig: &str,
    presented_sig: &str,
    gate_state: &AddressGateState,
    oversized: bool,
) -> Result<(), ApiError> {
    check_native_auth_then_gate(expected_sig, presented_sig, gate_state, oversized).map_err(|r| {
        match r {
            NativeGateRejection::Unauthenticated(err)
            | NativeGateRejection::Authenticated(_, err) => err,
        }
    })
}

#[derive(Debug, Clone, Copy)]
struct RawPayloadPropsMeta {
    redacted_count: usize,
    truncated_string_count: usize,
}

fn webhook_props(
    installation_id: Uuid,
    mode: WebhookMode,
    label: &str,
    client_props: &std::collections::BTreeMap<String, String>,
    raw_meta: Option<RawPayloadPropsMeta>,
) -> Value {
    let mut props = Map::new();
    for (key, value) in client_props {
        // #4054 — an external sender cannot print a blocked sentence or a 「쓴 앱」
        // receipt, and (#4980) cannot write any other key the server writes: the one list is
        // `messages::is_server_owned_props_key`, the same one a REST send is held to, so a key
        // added there is closed here too.
        if crate::routes::messages::is_server_owned_props_key(key) {
            continue;
        }
        // #4965 (r1 Low-1) — nor can it write a marker only the server writes under an ordinary
        // key (`kind: "team_ai_invite_link"`, the helper's invite-link message): the value half of
        // the same rule, held in one place for the REST send and this route. #5566 made that
        // place the whole list (`messages::SERVER_ONLY_PROPS_KINDS`): no card or system-line kind.
        if crate::routes::messages::is_server_owned_props_entry(key, value) {
            continue;
        }
        // #4084 (ADR-0205 H-1) — nor can it draw a GitHub notification line (`source: "github"`
        // over the `source` this function just set, or any `github_*` key).
        if momo_webhook::is_github_owned_prop(key, value) {
            continue;
        }
        // #6711 — never allow a caller prop to overwrite webhook provenance (`source`).
        if key.trim().eq_ignore_ascii_case("source") {
            continue;
        }
        // #7742 · #7760 (ADR-0235 D2 · D4 · S4): caller props cannot forge wake_reason or assignee fields.
        // #7761 (ADR-0235 D2 · D4): caller props cannot substitute for admin execution-site confirmations.
        if matches!(
            key.trim(),
            "wake_reason"
                | "wakeReason"
                | "assigned_agent_id"
                | "assignedAgentId"
                | "assignee_member_id"
                | "assigneeMemberId"
                | "pending_assignee_member_id"
                | "pendingAssigneeMemberId"
                | "confirm_external_payload"
                | "confirmExternalPayload"
                | "confirm_unrestricted_tools"
                | "confirmUnrestrictedTools"
                | "external_payload_confirmed"
                | "externalPayloadConfirmed"
                | "unrestricted_tools_confirmed"
                | "unrestrictedToolsConfirmed"
                | "execution_site_confirmed"
                | "executionSiteConfirmed"
                | "max_runs_per_hour"
                | "maxRunsPerHour"
                | "max_runs_per_day"
                | "maxRunsPerDay"
                | "max_prs_per_day"
                | "maxPrsPerDay"
        ) {
            continue;
        }
        props.insert(key.clone(), json!(value));
    }
    // Server-owned webhook provenance is written LAST so no caller key can ever overwrite it.
    props.insert("source".into(), json!("external_webhook"));
    props.insert(
        "webhook_installation_id".into(),
        json!(installation_id.to_string()),
    );
    props.insert("webhook_mode".into(), json!(mode.as_db_label()));
    props.insert("webhook_label".into(), json!(label));
    if let Some(meta) = raw_meta {
        props.insert("webhook_has_raw_payload".into(), json!(true));
        props.insert("webhook_redacted_count".into(), json!(meta.redacted_count));
        props.insert(
            "webhook_truncated_string_count".into(),
            json!(meta.truncated_string_count),
        );
    }
    Value::Object(props)
}

/// The limiter key one installation's budget lives under. Shared by the check
/// and by the reservation release, so the two can never drift onto different
/// buckets.
fn install_rate_key(installation_id: Uuid) -> String {
    format!("webhook:{installation_id}")
}

/// A denial, with everything the caller needs to both answer and record it.
struct RateDenial {
    retry_after_seconds: u64,
    /// `Some` for the first denial of a burst — the reservation that owns the
    /// single audit row. Released again if the transaction that would have
    /// carried that row never commits.
    log_reservation: Option<u64>,
}

fn check_install_rate(
    limiter: &crate::rate_limit::SlidingWindowRateLimiter,
    installation_id: Uuid,
    limit: u32,
    window_secs: u64,
) -> Option<RateDenial> {
    let verdict = limiter.check(
        &install_rate_key(installation_id),
        limit,
        Duration::from_secs(window_secs),
    );
    if verdict.allowed {
        return None;
    }
    Some(RateDenial {
        retry_after_seconds: verdict.retry_after_seconds,
        log_reservation: verdict
            .should_log
            .then_some(verdict.log_reservation)
            .flatten(),
    })
}

/// Turn a denial into the 429 outcome, writing the burst's one audit row when
/// this request is the one holding the reservation.
///
/// The write rides the request's own tenant transaction, which is what makes
/// the row attributable (RLS GUC already set) and honest (it rolls back with
/// the request instead of recording a refusal that never happened).
async fn deny_with_audit(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
    mode: WebhookMode,
    limit: u32,
    window_secs: u64,
    denial: RateDenial,
) -> Result<IngressOutcome, momo_db::DbError> {
    if denial.log_reservation.is_some() {
        tracing::warn!(
            mode = mode.as_db_label(),
            limit,
            window_seconds = window_secs,
            "webhook ingress rate limit exceeded"
        );
        // No credential material: the installation id is a public path segment
        // on the native route and a row id on the Slack-compatible one.
        let entry = AuditEntry::new(workspace_id, WEBHOOK_RATE_LIMITED_ACTION)
            .target("webhook_installation", installation_id)
            .with_schema(
                "oort.webhook.rate_limited.v1",
                json!({
                    "mode": mode.as_db_label(),
                    "limit": limit,
                    "window_seconds": window_secs,
                }),
            );
        write_audit(conn, &entry).await?;
    }
    Ok(IngressOutcome::RateLimited {
        retry_after_seconds: denial.retry_after_seconds,
    })
}

type RateReservation = std::sync::Arc<std::sync::Mutex<Option<(String, u64)>>>;

/// Park the first-denial reservation where the post-transaction path can find
/// it. Recorded BEFORE the audit INSERT so a failure anywhere after this point
/// — the INSERT itself or the COMMIT — is still releasable.
fn remember_rate_reservation(slot: &RateReservation, installation_id: Uuid, denial: &RateDenial) {
    let Some(reservation) = denial.log_reservation else {
        return;
    };
    let entry = Some((install_rate_key(installation_id), reservation));
    match slot.lock() {
        Ok(mut held) => *held = entry,
        Err(poisoned) => *poisoned.into_inner() = entry,
    }
}

/// The first-denial marker is only earned by a transaction that committed.
///
/// If this one rolled back, the audit row it was going to carry does not exist,
/// so releasing the marker lets the NEXT denial write it instead of suppressing
/// the burst's only record forever. The release matches on the exact
/// reservation, so a late failure cannot clear a newer burst's marker.
fn release_rate_reservation_on_failure<T>(
    state: &AppState,
    slot: &RateReservation,
    outcome: &DbRejectable<T>,
) {
    if outcome.is_ok() {
        return;
    }
    let held = match slot.lock() {
        Ok(mut held) => held.take(),
        Err(poisoned) => poisoned.into_inner().take(),
    };
    if let Some((key, reservation)) = held {
        state
            .rate_limit
            .limiter
            .release_log_reservation(&key, reservation);
    }
}

/// Stored receive/automation pause flags, assigned agent, and automation stage (ADR-0235 D2, #7729).
pub fn address_gate_state(target: &IngressTarget) -> AddressGateState {
    AddressGateState {
        ingress_status: target.ingress_status,
        automation_paused: target.automation_paused,
        assigned_agent_id: target.assigned_agent_id,
        automation_stage: target.automation_stage,
    }
}

/// The D4 checks nothing can answer yet. Closed, never assumed open: being under every ceiling
/// is not a permission to run.
pub const UNANSWERED_CHECKS: RemainingChecks = RemainingChecks {
    assignee_person_valid: false,
    execution_site_confirmed: false,
    switches_on: false,
    group_idle: false,
};

/// Populate `assignee_person_valid` (ADR-0235 D2 · D4 · D9, #7832), `execution_site_confirmed`
/// (#7761), and `group_idle` (#7833) from live tenant DB state while leaving `switches_on` closed
/// via `UNANSWERED_CHECKS`. Missing or blank `group_key` fails closed (`group_idle = false`).
pub async fn remaining_checks_for_ingress_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    target: &IngressTarget,
    group_key: Option<&str>,
) -> Result<RemainingChecks, momo_db::DbError> {
    let assignee_person_valid = match target.assignee_member_id {
        Some(assignee_id) => {
            human_eligible_for_webhook_channel(conn, workspace_id, target.channel_id, assignee_id)
                .await?
        }
        None => false,
    };
    let execution_site_confirmed =
        execution_site_confirmed_for_target_in_tx(conn, workspace_id, target).await?;
    let group_idle = match group_key.filter(|k| !k.trim().is_empty()) {
        Some(key) => {
            is_signal_group_idle_in_tx(conn, workspace_id, target.installation_id, key).await?
        }
        None => false,
    };
    Ok(RemainingChecks {
        assignee_person_valid,
        execution_site_confirmed,
        group_idle,
        ..UNANSWERED_CHECKS
    })
}

/// Server runtime settings needed to enqueue a signal job through `routes/agent_mentions.rs`.
#[derive(Debug, Clone)]
pub struct SignalDispatchRuntime {
    pub gateway_enabled: bool,
    pub hosted_delivery_enabled: bool,
    pub context_max_messages: i64,
    pub instance_id: Option<String>,
}

impl SignalDispatchRuntime {
    pub fn from_state(state: &AppState) -> Self {
        Self {
            gateway_enabled: state.agent_gateway.enabled(),
            hosted_delivery_enabled: state.agent_port.config.hosted_delivery_enabled,
            context_max_messages: state.mentions.context_max_messages,
            instance_id: state.device_keys.instance_id.clone(),
        }
    }
}

/// Signal message facts passed to [`signal_run_in_tx`] inside the receive transaction.
#[derive(Debug, Clone)]
pub struct SignalMessageContext<'a> {
    pub signal_id: Uuid,
    pub message_id: Uuid,
    pub message_seq: i64,
    pub author_member_id: Uuid,
    pub body: &'a str,
    pub hlc_ts: i64,
    pub group_key: &'a str,
    pub self_reentry: bool,
}

#[derive(Debug, Clone, Default)]
struct RawOutboundHeaders {
    delivery_id: Option<String>,
    event_kind: Option<String>,
    signature: Option<String>,
    instance_id: Option<String>,
}

impl RawOutboundHeaders {
    fn from_request(request: &Request<Body>) -> Self {
        Self {
            delivery_id: header(request, "x-momo-delivery").map(str::to_string),
            event_kind: header(request, "x-momo-event").map(str::to_string),
            signature: header(request, "x-momo-signature").map(str::to_string),
            instance_id: header(request, "x-oort-instance-id").map(str::to_string),
        }
    }
}

/// ADR-0235 D4 (#7175 · #7742): gate → loop breakers → address / agent lock → ceilings →
/// live `group_idle` → remaining checks → `signal_state` + run + `agent_job` (reusing
/// `routes/agent_mentions.rs::enqueue_signal_turn_in_tx`, 0 new SQL triggers) in one tx.
pub async fn signal_run_in_tx(
    conn: &mut momo_db::PgConnection,
    at: SignalAddress,
    msg: SignalMessageContext<'_>,
    state: &AddressGateState,
    remaining: RemainingChecks,
    runtime: &SignalDispatchRuntime,
) -> Result<SignalDispatch, momo_db::DbError> {
    signal_run_for_signal_in_tx(conn, at, msg, state, remaining, runtime, false).await
}

/// Same as [`signal_run_in_tx`] with server-owned `is_test` (#7754): test signals never create runs.
pub async fn signal_run_for_signal_in_tx(
    conn: &mut momo_db::PgConnection,
    at: SignalAddress,
    msg: SignalMessageContext<'_>,
    state: &AddressGateState,
    remaining: RemainingChecks,
    runtime: &SignalDispatchRuntime,
    is_test: bool,
) -> Result<SignalDispatch, momo_db::DbError> {
    let dispatch = decide_signal_job_for_signal_in_tx(
        conn,
        at,
        state,
        remaining,
        Some(msg.group_key),
        Some(msg.author_member_id),
        msg.self_reentry,
        is_test,
    )
    .await?;
    match dispatch {
        SignalDispatch::CreateRun {
            agent_member_id, ..
        } => {
            insert_signal_state_in_tx(conn, at.workspace_id, msg.signal_id, msg.message_id).await?;
            crate::routes::agent_mentions::enqueue_signal_turn_in_tx(
                conn,
                crate::routes::agent_mentions::SignalTurnInput {
                    workspace_id: at.workspace_id,
                    channel_id: at.channel_id,
                    message_id: msg.message_id,
                    message_seq: msg.message_seq,
                    author_member_id: msg.author_member_id,
                    agent_member_id,
                    body: msg.body,
                    hlc_ts: msg.hlc_ts,
                    gateway_enabled: runtime.gateway_enabled,
                    hosted_delivery_enabled: runtime.hosted_delivery_enabled,
                    context_max_messages: runtime.context_max_messages,
                    signal: crate::routes::agent_mentions::SignalTurnMeta {
                        signal_id: msg.signal_id,
                        address_id: at.address_id,
                        group_key: msg.group_key.to_string(),
                    },
                },
            )
            .await?;
        }
        SignalDispatch::HoldJob(_) => {
            record_signal_paused_with_inbox_in_tx(
                conn,
                at,
                msg.signal_id,
                msg.message_id,
                msg.message_seq,
            )
            .await?;
        }
        SignalDispatch::Reject | SignalDispatch::PostOnly(_) | SignalDispatch::Blocked(_) => {}
    }
    Ok(dispatch)
}

#[allow(clippy::too_many_arguments)]
async fn commit_ingress(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    target: &IngressTarget,
    mode: WebhookMode,
    delivery_id: Option<&str>,
    body_sha256: &str,
    body_hash: &str,
    body_bytes: usize,
    window_start: Option<chrono::DateTime<chrono::Utc>>,
    client_msg_id: Uuid,
    rendered: RenderedMessage,
    raw_payload: Option<&ParsedRawJson>,
    raw_body_json: Option<&Value>,
    outbound_headers: &RawOutboundHeaders,
    runtime: &SignalDispatchRuntime,
) -> Result<Result<IngressOutcome, ApiError>, momo_db::DbError> {
    // #7102 · #7826 (R79 · ADR-0235 D2 · ADR-0231 D5/D6): the bound channel must still
    // be one an address may feed — checked under shared row locks on `channel` and
    // `channel_file_policy` with the dedicated author as actor. An address bound to a
    // DM, group DM, archived channel, or confidential channel writes nothing — no
    // receipt, no message, no outbox, no job — and returns the same 404.
    if !momo_webhook::installations::channel_accepts_new_installation_by(
        conn,
        workspace_id,
        target.channel_id,
        target.author_member_id,
    )
    .await?
    {
        return Ok(Err(ApiError::not_found(
            "webhook channel is not provisioned",
        )));
    }
    // ADR-0235 D2 · D4 (#7175): a receive stop writes nothing — no receipt, no post, no signal.
    let gate_state = address_gate_state(target);
    if ingress_gate(&gate_state) == IngressGate::Reject {
        return Ok(Err(ApiError::new(
            StatusCode::NOT_FOUND,
            ADDRESS_NOT_RECEIVING,
        )));
    }
    // ADR-0229 R22 (#6971): the receipt and the message land together or not at all. The
    // handler's `Ok(Err(_))` channel commits, so a refusal found after the receipt INSERT (the
    // spine refusing an archived or unprovisioned channel) rolls back to this savepoint first —
    // otherwise a half receipt survives and the same delivery, retried once the channel is
    // unarchived, is turned away instead of taken.
    momo_db::sqlx::query("SAVEPOINT webhook_ingress")
        .execute(&mut *conn)
        .await?;
    let receipt_id = match insert_receipt(
        conn,
        workspace_id,
        momo_webhook::NewReceipt {
            installation_id: target.installation_id,
            mode,
            delivery_id,
            body_hash,
            dedupe_window_start: window_start,
            client_msg_id,
        },
    )
    .await?
    {
        Some(id) => id,
        None => {
            let existing = match mode {
                WebhookMode::Native => {
                    load_native_receipt(
                        conn,
                        workspace_id,
                        target.installation_id,
                        delivery_id.unwrap_or(""),
                    )
                    .await?
                }
                WebhookMode::SlackCompatible | WebhookMode::RawJson => {
                    load_url_token_receipt(
                        conn,
                        workspace_id,
                        target.installation_id,
                        mode,
                        body_hash,
                        window_start.unwrap_or(chrono::Utc::now()),
                    )
                    .await?
                }
            };
            return Ok(match existing {
                Some(existing) => {
                    record_ingress_log(
                        conn,
                        workspace_id,
                        target.installation_id,
                        ReceiptOutcome::Duplicate,
                        body_bytes,
                        0,
                    )
                    .await?;
                    Ok(IngressOutcome::Duplicate(existing))
                }
                None => Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "webhook receipt conflict",
                )),
            });
        }
    };

    let signal_id = Uuid::new_v4();
    let empty_obj = Value::Object(Map::new());
    let payload_for_group = raw_payload
        .map(|raw| &raw.redacted_payload)
        .or(raw_body_json)
        .unwrap_or(&empty_obj);
    let path_refs: Option<Vec<&str>> = target
        .group_key_path
        .as_ref()
        .map(|path| path.iter().map(String::as_str).collect());
    let computed_group_key = compute_signal_group_key(&SignalGroupInput {
        workspace_id,
        address_id: target.installation_id,
        path: path_refs.as_deref(),
        redacted_payload: payload_for_group,
        body_sha256,
        received_at: chrono::Utc::now(),
        previous_same_body: None,
    })
    .ok()
    .map(|computed| computed.key);
    let group_key = computed_group_key
        .clone()
        .unwrap_or_else(|| format!("siggrp:{body_sha256}"));

    let raw_meta = raw_payload.map(|raw| RawPayloadPropsMeta {
        redacted_count: raw.redacted_count,
        truncated_string_count: raw.truncated_string_count,
    });
    let mut props = webhook_props(
        target.installation_id,
        mode,
        &target.label,
        &rendered.client_props,
        raw_meta,
    );
    if target.assigned_agent_id.is_some() {
        if let Some(object) = props.as_object_mut() {
            object.insert(
                "signal".into(),
                json!({
                    "v": 1,
                    "id": signal_id.to_string(),
                    "origin": {
                        "kind": "webhook",
                        "address_id": target.installation_id.to_string(),
                        "label": &target.label,
                    },
                    "type": target.signal_type.as_db_label(),
                    "severity": target.signal_severity.as_db_label(),
                    "group_key": &group_key,
                    "trust": "external",
                }),
            );
        }
    }
    let body_for_signal = rendered.body.clone();
    let sent = match momo_messaging::send_message_in_tx(
        conn,
        workspace_id,
        NewMessage {
            channel_id: target.channel_id,
            author_member_id: target.author_member_id,
            message_type: MessageType::Text,
            body: Some(rendered.body),
            props,
            root_id: None,
            reply_to_id: None,
            client_msg_id: Some(client_msg_id),
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await
    {
        Ok(sent) => sent,
        Err(momo_db::DbError::Sqlx(momo_db::sqlx::Error::RowNotFound)) => {
            // Same answer as before (the archive is not told to the sender); only the receipt
            // — and any row the spine wrote before its second archive read — is undone.
            momo_db::sqlx::query("ROLLBACK TO SAVEPOINT webhook_ingress")
                .execute(&mut *conn)
                .await?;
            return Ok(Err(ApiError::not_found(
                "webhook channel is not provisioned",
            )));
        }
        Err(error) => return Err(error),
    };

    attach_receipt_message(
        conn,
        workspace_id,
        receipt_id,
        sent.message.id,
        sent.message.seq,
    )
    .await?;

    if let Some(raw) = raw_payload {
        insert_raw_payload_in_tx(
            conn,
            workspace_id,
            NewRawPayload {
                channel_id: target.channel_id,
                installation_id: target.installation_id,
                receipt_id,
                message_id: sent.message.id,
                payload_json: &raw.redacted_payload,
                payload_bytes: i32::try_from(raw.payload_bytes).unwrap_or(i32::MAX),
                redacted_count: i32::try_from(raw.redacted_count).unwrap_or(i32::MAX),
                truncated_string_count: i32::try_from(raw.truncated_string_count)
                    .unwrap_or(i32::MAX),
                retention_days: RAW_PAYLOAD_RETENTION_DAYS,
            },
        )
        .await?;
        insert_raw_json_unfurl_tombstone_in_tx(
            conn,
            workspace_id,
            sent.message.id,
            target.author_member_id,
        )
        .await?;
    }

    let delivery_matches_workspace = match (
        outbound_headers.delivery_id.as_deref(),
        outbound_headers.event_kind.as_deref(),
    ) {
        (Some(delivery), Some(_)) => {
            outbound_delivery_exists_in_tx(conn, workspace_id, delivery).await?
        }
        _ => false,
    };
    let reentry_headers = OutboundReentryHeaders {
        delivery_id: outbound_headers.delivery_id.as_deref(),
        event_kind: outbound_headers.event_kind.as_deref(),
        signature: outbound_headers.signature.as_deref(),
        instance_id: outbound_headers.instance_id.as_deref(),
        delivery_matches_workspace,
    };
    let self_reentry = is_self_outbound_reentry(
        workspace_id,
        target.installation_id,
        runtime.instance_id.as_deref(),
        &reentry_headers,
        raw_payload
            .map(|raw| &raw.redacted_payload)
            .or(raw_body_json),
    );
    if target.assigned_agent_id.is_some()
        && !author_is_agent_in_tx(conn, workspace_id, target.author_member_id).await?
    {
        insert_signal_state_in_tx(conn, workspace_id, signal_id, sent.message.id).await?;
    }

    // #7761 · #7832 · #7833: evaluate live assignee eligibility, execution-site confirmation, and
    // group_idle for the computed group key while keeping `switches_on` closed via `UNANSWERED_CHECKS`.
    let remaining = remaining_checks_for_ingress_in_tx(
        conn,
        workspace_id,
        target,
        computed_group_key.as_deref(),
    )
    .await?;
    let _ground = signal_run_in_tx(
        conn,
        SignalAddress {
            workspace_id,
            address_id: target.installation_id,
            channel_id: target.channel_id,
        },
        SignalMessageContext {
            signal_id,
            message_id: sent.message.id,
            message_seq: sent.message.seq,
            author_member_id: target.author_member_id,
            body: &body_for_signal,
            hlc_ts: sent.message.hlc_ts,
            group_key: computed_group_key.as_deref().unwrap_or(""),
            self_reentry,
        },
        &gate_state,
        remaining,
        runtime,
    )
    .await?;

    record_ingress_log(
        conn,
        workspace_id,
        target.installation_id,
        ReceiptOutcome::Accepted,
        body_bytes,
        raw_payload.map_or(0, |raw| raw.redacted_count),
    )
    .await?;

    Ok(Ok(IngressOutcome::Fresh {
        receipt_id,
        message_id: sent.message.id,
        seq: sent.message.seq,
    }))
}

pub async fn receive_native(
    State(state): State<AppState>,
    Path((workspace, installation)): Path<(String, String)>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let workspace_id = path_uuid(&workspace, "invalid ws id")?;
    let installation_id = path_uuid(&installation, "invalid installation id")?;

    if header(&request, SIGNATURE_VERSION_HEADER) != Some("v1") {
        return Err(ApiError::unauthorized(INVALID_AUTH));
    }
    let key_id = header(&request, KEY_ID_HEADER)
        .and_then(|raw| Uuid::parse_str(raw).ok())
        .ok_or_else(|| ApiError::unauthorized(INVALID_AUTH))?;
    let timestamp_raw = header(&request, TIMESTAMP_HEADER)
        .ok_or_else(|| ApiError::unauthorized(INVALID_AUTH))?
        .to_string();
    let timestamp: i64 = timestamp_raw
        .parse()
        .map_err(|_| ApiError::unauthorized(INVALID_AUTH))?;
    let delivery_id = header(&request, DELIVERY_ID_HEADER)
        .filter(|value| valid_delivery_id(value))
        .ok_or_else(|| ApiError::unauthorized(INVALID_AUTH))?
        .to_string();
    let signature = header(&request, SIGNATURE_HEADER)
        .ok_or_else(|| ApiError::unauthorized(INVALID_AUTH))?
        .to_string();

    let now = chrono::Utc::now().timestamp();
    if (now - timestamp).abs() > REPLAY_WINDOW_SECONDS {
        return Err(ApiError::unauthorized(TIMESTAMP_WINDOW));
    }

    let outbound_headers = RawOutboundHeaders::from_request(&request);
    let signal_runtime = SignalDispatchRuntime::from_state(&state);
    let CollectedBody {
        bytes: raw_body,
        body_bytes,
        oversized,
        sha256_hex: body_sha256,
    } = collect_body_hashed(request).await?;
    let body_hash = format!("sha256:{body_sha256}");
    let base = canonical_signature_base(
        workspace_id,
        installation_id,
        &timestamp_raw,
        &delivery_id,
        &body_sha256,
    );
    // ADR-0004 증보 4 D1: the inbound derivation root is its own key now, not
    // the app JWT secret. `POST /v1/webhooks/…` (the mint) reads the same field.
    let master = state.webhook.ingress_master_key.clone();
    let limiter = state.rate_limit.clone();
    let per_install = state.webhook.per_installation_limit;
    let window_secs = state.rate_limit.config.window_seconds.max(1);
    let reserved_rate_log = std::sync::Arc::new(std::sync::Mutex::new(None::<(String, u64)>));
    let reserved_rate_log_in_tx = std::sync::Arc::clone(&reserved_rate_log);

    let outcome: DbRejectable<IngressOutcome> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let target =
                    match load_native_ingress(conn, workspace_id, installation_id, key_id).await? {
                        Some(target) => target,
                        None => return Ok(Err(ApiError::not_found(UNKNOWN_INSTALLATION))),
                    };
                let gate_state = address_gate_state(&target);
                let secret_ref = target.secret_ref.as_deref().unwrap_or("");
                let expected =
                    ingress_signature(&momo_webhook::native_secret(&master, secret_ref), &base);
                // #1265-order: signature check (must stay above parse)
                if let Err(rejection) =
                    check_native_auth_then_gate(&expected, &signature, &gate_state, oversized)
                {
                    return Ok(Err(match rejection {
                        NativeGateRejection::Unauthenticated(err) => err,
                        NativeGateRejection::Authenticated(outcome, err) => {
                            record_ingress_log(
                                conn,
                                workspace_id,
                                target.installation_id,
                                outcome,
                                body_bytes,
                                0,
                            )
                            .await?;
                            err
                        }
                    }));
                }
                if let Some(denial) = check_install_rate(
                    &limiter.limiter,
                    target.installation_id,
                    per_install,
                    window_secs,
                ) {
                    remember_rate_reservation(
                        &reserved_rate_log_in_tx,
                        target.installation_id,
                        &denial,
                    );
                    record_ingress_log(
                        conn,
                        workspace_id,
                        target.installation_id,
                        ReceiptOutcome::RateLimited,
                        body_bytes,
                        0,
                    )
                    .await?;
                    return Ok(Ok(deny_with_audit(
                        conn,
                        workspace_id,
                        target.installation_id,
                        WebhookMode::Native,
                        per_install,
                        window_secs,
                        denial,
                    )
                    .await?));
                }
                // #1265-order: replay short-circuit (must stay above parse)
                if let Some(existing) =
                    load_native_receipt(conn, workspace_id, installation_id, &delivery_id).await?
                {
                    record_ingress_log(
                        conn,
                        workspace_id,
                        target.installation_id,
                        ReceiptOutcome::Duplicate,
                        body_bytes,
                        0,
                    )
                    .await?;
                    return Ok(Ok(IngressOutcome::Duplicate(existing)));
                }
                // #1265-order: parse
                let rendered = match parse_native(&raw_body) {
                    Ok(rendered) => rendered,
                    Err(error) => {
                        record_ingress_log(
                            conn,
                            workspace_id,
                            target.installation_id,
                            ReceiptOutcome::InvalidPayload,
                            body_bytes,
                            0,
                        )
                        .await?;
                        return Ok(Err(payload_error(error)));
                    }
                };
                let client_msg_id = deterministic_client_message_id(&[
                    &workspace_id.to_string(),
                    &installation_id.to_string(),
                    &delivery_id,
                ]);
                let raw_body_json: Option<Value> = serde_json::from_slice(&raw_body).ok();
                commit_ingress(
                    conn,
                    workspace_id,
                    &target,
                    WebhookMode::Native,
                    Some(&delivery_id),
                    &body_sha256,
                    &body_hash,
                    body_bytes,
                    None,
                    client_msg_id,
                    rendered,
                    None,
                    raw_body_json.as_ref(),
                    &outbound_headers,
                    &signal_runtime,
                )
                .await
            })
        })
        .await;

    release_rate_reservation_on_failure(&state, &reserved_rate_log, &outcome);
    Ok(settle_db("webhooks.receive_native", outcome)?.into_response())
}

pub async fn receive_slack(
    State(state): State<AppState>,
    Path(token): Path<String>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let workspace_id = workspace_id_from_slack_token(&token)
        .ok_or_else(|| ApiError::not_found(UNKNOWN_INSTALLATION))?;
    let presented_hash = token_hash(&token);
    let outbound_headers = RawOutboundHeaders::from_request(&request);
    let signal_runtime = SignalDispatchRuntime::from_state(&state);
    let CollectedBody {
        bytes: raw_body,
        body_bytes,
        oversized,
        sha256_hex: body_sha256,
    } = collect_body_hashed(request).await?;
    let body_hash = format!("sha256:{body_sha256}");
    let now = chrono::Utc::now().timestamp();
    let window_start = slack_dedupe_window_start(now);
    let limiter = state.rate_limit.clone();
    let per_install = state.webhook.per_installation_limit;
    let window_secs = state.rate_limit.config.window_seconds.max(1);
    let reserved_rate_log = std::sync::Arc::new(std::sync::Mutex::new(None::<(String, u64)>));
    let reserved_rate_log_in_tx = std::sync::Arc::clone(&reserved_rate_log);

    let outcome: DbRejectable<IngressOutcome> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // #6711-order: 1) auth (token digest lookup)
                let target =
                    match load_url_token_ingress(conn, workspace_id, &presented_hash).await? {
                        Some(target) => target,
                        None => return Ok(Err(ApiError::not_found(UNKNOWN_INSTALLATION))),
                    };
                let mode = target.mode;
                let gate_state = address_gate_state(&target);
                if ingress_gate(&gate_state) == IngressGate::Reject {
                    record_ingress_log(
                        conn,
                        workspace_id,
                        target.installation_id,
                        ReceiptOutcome::Paused,
                        body_bytes,
                        0,
                    )
                    .await?;
                    return Ok(Err(ApiError::new(
                        StatusCode::NOT_FOUND,
                        ADDRESS_NOT_RECEIVING,
                    )));
                }
                // #6711-order: 2) mode-specific body size check (before rate limit, replay, parse)
                if oversized {
                    record_ingress_log(
                        conn,
                        workspace_id,
                        target.installation_id,
                        ReceiptOutcome::BodyTooLarge,
                        body_bytes,
                        0,
                    )
                    .await?;
                    return Ok(Err(body_too_large()));
                }
                if mode == WebhookMode::RawJson && raw_body.len() > RAW_JSON_MAX_BODY_BYTES {
                    record_ingress_log(
                        conn,
                        workspace_id,
                        target.installation_id,
                        ReceiptOutcome::BodyTooLarge,
                        body_bytes,
                        0,
                    )
                    .await?;
                    return Ok(Err(raw_json_error(RawJsonError::BodyTooLarge)));
                }
                // #6711-order: 3) per-installation rate limit
                if let Some(denial) = check_install_rate(
                    &limiter.limiter,
                    target.installation_id,
                    per_install,
                    window_secs,
                ) {
                    remember_rate_reservation(
                        &reserved_rate_log_in_tx,
                        target.installation_id,
                        &denial,
                    );
                    record_ingress_log(
                        conn,
                        workspace_id,
                        target.installation_id,
                        ReceiptOutcome::RateLimited,
                        body_bytes,
                        0,
                    )
                    .await?;
                    return Ok(Ok(deny_with_audit(
                        conn,
                        workspace_id,
                        target.installation_id,
                        mode,
                        per_install,
                        window_secs,
                        denial,
                    )
                    .await?));
                }
                // #6711-order: 4) replay short-circuit (must stay above parse)
                if let Some(existing) = load_url_token_receipt(
                    conn,
                    workspace_id,
                    target.installation_id,
                    mode,
                    &body_hash,
                    window_start,
                )
                .await?
                {
                    record_ingress_log(
                        conn,
                        workspace_id,
                        target.installation_id,
                        ReceiptOutcome::Duplicate,
                        body_bytes,
                        0,
                    )
                    .await?;
                    return Ok(Ok(IngressOutcome::Duplicate(existing)));
                }
                // #6711-order: 5) parse (bounds + redact + truncate + summarize for raw_json)
                let (rendered, raw_payload) = match mode {
                    WebhookMode::SlackCompatible => match parse_slack_compatible(&raw_body) {
                        Ok(rendered) => (rendered, None),
                        Err(error) => {
                            record_ingress_log(
                                conn,
                                workspace_id,
                                target.installation_id,
                                ReceiptOutcome::InvalidPayload,
                                body_bytes,
                                0,
                            )
                            .await?;
                            return Ok(Err(payload_error(error)));
                        }
                    },
                    WebhookMode::RawJson => match parse_raw_json(&raw_body, &target.label) {
                        Ok(parsed) => {
                            let rendered = RenderedMessage {
                                body: parsed.summary.clone(),
                                client_props: std::collections::BTreeMap::new(),
                            };
                            (rendered, Some(parsed))
                        }
                        Err(error) => {
                            record_ingress_log(
                                conn,
                                workspace_id,
                                target.installation_id,
                                ReceiptOutcome::InvalidPayload,
                                body_bytes,
                                0,
                            )
                            .await?;
                            return Ok(Err(raw_json_error(error)));
                        }
                    },
                    WebhookMode::Native => {
                        return Ok(Err(ApiError::bad_request(
                            "unsupported URL-token webhook mode",
                        )));
                    }
                };
                let client_msg_id = deterministic_client_message_id(&[
                    &workspace_id.to_string(),
                    &target.installation_id.to_string(),
                    &body_sha256,
                    &window_start.timestamp().to_string(),
                ]);
                let raw_body_json: Option<Value> = if raw_payload.is_none() {
                    serde_json::from_slice(&raw_body).ok()
                } else {
                    None
                };
                commit_ingress(
                    conn,
                    workspace_id,
                    &target,
                    mode,
                    None,
                    &body_sha256,
                    &body_hash,
                    body_bytes,
                    Some(window_start),
                    client_msg_id,
                    rendered,
                    raw_payload.as_ref(),
                    raw_body_json.as_ref(),
                    &outbound_headers,
                    &signal_runtime,
                )
                .await
            })
        })
        .await;

    release_rate_reservation_on_failure(&state, &reserved_rate_log, &outcome);
    Ok(settle_db("webhooks.receive_slack", outcome)?.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_webhook::{AutomationStage, IngressStatus};
    use std::collections::BTreeMap;

    /// #7729 (ADR-0235 D2 · S8): the receive gate reads the stored assigned agent and automation
    /// stage; only an active address with an assigned agent and stage != notify_only reaches
    /// `NextChecks`, while every remaining check stays closed (0 runs).
    #[test]
    fn address_gate_state_reads_stored_agent_and_stage_while_remaining_checks_stay_closed() {
        let agent = Uuid::from_u128(0x7729);
        let target = IngressTarget {
            installation_id: Uuid::from_u128(1),
            channel_id: Uuid::from_u128(2),
            author_member_id: Uuid::from_u128(3),
            label: "address".into(),
            mode: WebhookMode::RawJson,
            ingress_status: IngressStatus::Active,
            automation_paused: false,
            assigned_agent_id: None,
            assignee_member_id: None,
            signal_type: momo_webhook::SignalType::Other,
            signal_severity: momo_webhook::SignalSeverity::Normal,
            group_key_path: None,
            automation_stage: AutomationStage::NotifyOnly,
            max_runs_per_hour: 6,
            max_runs_per_day: 30,
            max_prs_per_day: 5,
            execution_site_confirmed_agent_id: None,
            external_payload_confirmed: false,
            unrestricted_tools_confirmed: false,
            secret_ref: None,
        };
        assert_eq!(
            ingress_gate(&address_gate_state(&target)),
            IngressGate::PostOnly
        );
        let mut with_agent_notify = target.clone();
        with_agent_notify.assigned_agent_id = Some(agent);
        assert_eq!(
            ingress_gate(&address_gate_state(&with_agent_notify)),
            IngressGate::PostOnly
        );
        let mut with_agent_open = with_agent_notify;
        with_agent_open.automation_stage = AutomationStage::OpenWork;
        let open_state = address_gate_state(&with_agent_open);
        assert_eq!(open_state.assigned_agent_id, Some(agent));
        assert_eq!(open_state.automation_stage, AutomationStage::OpenWork);
        assert_eq!(ingress_gate(&open_state), IngressGate::NextChecks);
        let mut paused = with_agent_open.clone();
        paused.ingress_status = IngressStatus::Paused;
        assert_eq!(
            ingress_gate(&address_gate_state(&paused)),
            IngressGate::Reject
        );
        let mut auto_paused = with_agent_open;
        auto_paused.automation_paused = true;
        assert_eq!(
            ingress_gate(&address_gate_state(&auto_paused)),
            IngressGate::PostOnly
        );
        let RemainingChecks {
            assignee_person_valid,
            execution_site_confirmed,
            switches_on,
            group_idle,
        } = UNANSWERED_CHECKS;
        assert_eq!(
            [
                assignee_person_valid,
                execution_site_confirmed,
                switches_on,
                group_idle
            ],
            [false; 4],
            "every remaining check stays closed"
        );
    }

    #[test]
    fn native_verification_order_checks_signature_before_status_and_status_before_size() {
        let paused = AddressGateState {
            ingress_status: IngressStatus::Paused,
            automation_paused: false,
            assigned_agent_id: None,
            automation_stage: AutomationStage::NotifyOnly,
        };
        let active = AddressGateState {
            ingress_status: IngressStatus::Active,
            ..paused
        };
        let sig = "deadbeef";
        let wrong = "00000000";
        // Wrong signature on paused address answers the same 401 as on active (no status oracle).
        let paused_bad = verify_native_auth_then_gate(sig, wrong, &paused, false).unwrap_err();
        let active_bad = verify_native_auth_then_gate(sig, wrong, &active, false).unwrap_err();
        assert_eq!(paused_bad.status, StatusCode::UNAUTHORIZED);
        assert_eq!(paused_bad.status, active_bad.status);
        assert_eq!(paused_bad.message, active_bad.message);
        assert_eq!(
            verify_native_auth_then_gate(sig, wrong, &paused, true)
                .unwrap_err()
                .status,
            StatusCode::UNAUTHORIZED
        );
        // Valid signature + oversized body on paused address answers receive-stop 404, not 413.
        let paused_big = verify_native_auth_then_gate(sig, sig, &paused, true).unwrap_err();
        assert_eq!(paused_big.status, StatusCode::NOT_FOUND);
        assert_eq!(paused_big.message, ADDRESS_NOT_RECEIVING);
        // Active + valid signature + oversized body answers 413.
        let active_big = verify_native_auth_then_gate(sig, sig, &active, true).unwrap_err();
        assert_eq!(active_big.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(active_big.message, BODY_TOO_LARGE);
        assert!(verify_native_auth_then_gate(sig, sig, &active, false).is_ok());
        assert!(matches!(
            check_native_auth_then_gate(sig, wrong, &paused, true),
            Err(NativeGateRejection::Unauthenticated(_))
        ));
        assert!(matches!(
            check_native_auth_then_gate(sig, sig, &paused, true),
            Err(NativeGateRejection::Authenticated(
                ReceiptOutcome::Paused,
                _
            ))
        ));
        assert!(matches!(
            check_native_auth_then_gate(sig, sig, &active, true),
            Err(NativeGateRejection::Authenticated(
                ReceiptOutcome::BodyTooLarge,
                _
            ))
        ));
    }

    /// #4054 — an external sender cannot print a blocked-app sentence or a 「쓴 앱」
    /// receipt: the three server-owned app keys are dropped from the sender's
    /// props, and its ordinary keys survive.
    #[test]
    fn a_webhook_cannot_forge_a_github_notification_line() {
        let mut client = BTreeMap::new();
        client.insert("keep".to_string(), "me".to_string());
        client.insert("source".to_string(), "github".to_string());
        client.insert("github_event".to_string(), "pull_request".to_string());
        client.insert(
            "github_url".to_string(),
            "https://github.com/a/b".to_string(),
        );
        let props = webhook_props(Uuid::nil(), WebhookMode::Native, "label", &client, None);
        assert_eq!(props["keep"], json!("me"));
        assert_eq!(props["source"], json!("external_webhook"));
        assert!(props.get("github_event").is_none(), "{props}");
        assert!(props.get("github_url").is_none(), "{props}");
    }

    /// ADR-0113 증보 3 F5 (#4313): the requested-apps marker is on the same list, and this test names
    /// the key **literally** — the sibling test below iterates the constant, so a key removed from the
    /// constant would pass it silently. An external sender cannot draw 「요청한 앱」 chips under a message
    /// it posted into a channel.
    #[test]
    fn a_webhook_cannot_forge_the_requested_apps_marker() {
        let mut client = BTreeMap::new();
        client.insert("keep".to_string(), "me".to_string());
        client.insert("requestedApps".to_string(), "forged".to_string());
        let props = webhook_props(Uuid::nil(), WebhookMode::Native, "label", &client, None);
        assert_eq!(props["keep"], json!("me"));
        assert!(props.get("requestedApps").is_none(), "{props}");
    }

    #[test]
    fn a_webhook_cannot_forge_the_app_notice_or_the_apps_used_receipt() {
        let mut client = BTreeMap::new();
        client.insert("keep".to_string(), "me".to_string());
        for key in momo_agent::SERVER_OWNED_APP_PROPS_KEYS {
            client.insert(key.to_string(), "forged".to_string());
        }
        let props = webhook_props(Uuid::nil(), WebhookMode::Native, "label", &client, None);
        assert_eq!(props["keep"], json!("me"));
        for key in momo_agent::SERVER_OWNED_APP_PROPS_KEYS {
            assert!(props.get(key).is_none(), "{key} must be dropped: {props}");
        }
    }

    /// #4980 — an external sender is held to the list a REST send is held to
    /// (`messages::is_server_owned_props_key`), not to the app keys alone: every key the server
    /// writes beside a message or a card stays the server's. Each key is named **literally** —
    /// a loop over the function would pass silently if a key ever left it. The sender's ordinary
    /// keys, and the four the webhook writes itself, are untouched.
    #[test]
    fn a_webhook_drops_every_key_the_server_owns_and_keeps_the_rest() {
        let owned = [
            "decision_mode",
            "bundle_of",
            "announce",
            "origin",
            "target_member_id",
            "requested_for",
            "dm_admission_id",
            "waiting_member_ids",
            "superseded_by",
            "mention_member_ids",
            "answers_message_id",
            "momo.stream",
            "momo.harnessRefine",
            "momo.instruction",
            "action",
            "result",
            "expression",
            "app_notice",
            "appsUsed",
            "apps_used",
            "requestedApps",
            "webhook_has_raw_payload",
            "webhook_redacted_count",
            "webhook_truncated_string_count",
            "webhook_test",
            "signal",
        ];
        let mut client = BTreeMap::new();
        client.insert("keep".to_string(), "me".to_string());
        client.insert("channel".to_string(), "alerts".to_string());
        client.insert("source".to_string(), "forged_source".to_string());
        client.insert("webhook_mode".to_string(), "forged_mode".to_string());
        client.insert("webhook_label".to_string(), "forged_label".to_string());
        client.insert(
            "webhook_installation_id".to_string(),
            "forged_install".to_string(),
        );
        for key in owned {
            client.insert(key.to_string(), "forged".to_string());
        }
        let installation = Uuid::from_u128(0xA11CE);
        let props = webhook_props(installation, WebhookMode::Native, "label", &client, None);
        for key in owned {
            assert!(props.get(key).is_none(), "{key} must be dropped: {props}");
        }
        assert_eq!(props["keep"], json!("me"));
        assert_eq!(props["channel"], json!("alerts"));
        assert_eq!(props["source"], json!("external_webhook"));
        assert_eq!(
            props["webhook_installation_id"],
            json!(installation.to_string())
        );
        assert_eq!(props["webhook_label"], json!("label"));
        assert_eq!(
            props["webhook_mode"],
            json!(WebhookMode::Native.as_db_label())
        );
    }

    /// #4965 (r1 review Low-1) — an external sender cannot write the helper's invite-link marker
    /// either: `kind` is an ordinary key, so the check is on the **value**
    /// (`messages::is_server_owned_props_entry`, the half the list test above cannot see — it
    /// feeds every key the value `"forged"`). What is stored must not read as a marked message;
    /// the control is an ordinary `kind`, which a webhook may still send.
    #[test]
    fn a_webhook_cannot_write_the_helpers_invite_link_marker() {
        let mut client = BTreeMap::new();
        client.insert("kind".to_string(), "team_ai_invite_link".to_string());
        client.insert("preview".to_string(), "forged preview".to_string());
        client.insert("announce".to_string(), "true".to_string());
        let props = webhook_props(Uuid::nil(), WebhookMode::Native, "label", &client, None);
        assert!(
            !momo_messaging::invite_link::is_marked(&props),
            "an external line must not read as the helper's link message: {props}"
        );
        assert!(props.get("kind").is_none(), "{props}");
        assert!(props.get("announce").is_none(), "{props}");

        let mut ordinary = BTreeMap::new();
        ordinary.insert("kind".to_string(), "deploy_notice".to_string());
        let props = webhook_props(Uuid::nil(), WebhookMode::Native, "label", &ordinary, None);
        assert_eq!(props["kind"], json!("deploy_notice"));
    }

    /// #5566 — a webhook writes `text` lines under its own member, so a `kind` it could carry
    /// would draw the worker's completion report (or a system line's marker) as the external
    /// sender's line. It is held to the same list as a REST send — `dm_agent_membership`, once a
    /// REST-only strip, included — and the rest of its props still ride.
    #[test]
    fn a_webhook_cannot_write_a_server_only_kind() {
        for kind in [
            "completion_report",
            "dm_agent_membership",
            "agent_invited",
            "member_left",
        ]
        .into_iter()
        .chain(crate::routes::messages::SERVER_ONLY_PROPS_KINDS)
        {
            let mut client = BTreeMap::new();
            client.insert("kind".to_string(), kind.to_string());
            client.insert("summary".to_string(), "배포 끝".to_string());
            let props = webhook_props(Uuid::nil(), WebhookMode::Native, "label", &client, None);
            assert!(props.get("kind").is_none(), "{kind}: {props}");
            assert_eq!(props["summary"], json!("배포 끝"), "{kind}: {props}");
            assert_eq!(
                props["source"],
                json!("external_webhook"),
                "{kind}: {props}"
            );
        }
    }

    /// #7080 (ADR-0235 D1 · D7): a webhook cannot stamp the server's `signal` block on its line —
    /// the forged key is dropped (0), the ordinary key rides (1) and `source` stays the webhook's.
    /// Spelled literally so dropping the reservation from the shared rule turns this red.
    #[test]
    fn a_webhook_cannot_forge_the_signal_block() {
        let mut client = BTreeMap::new();
        client.insert(
            "signal".to_string(),
            r#"{"v":1,"trust":"internal"}"#.to_string(),
        );
        client.insert("keep".to_string(), "me".to_string());
        let props = webhook_props(Uuid::nil(), WebhookMode::Native, "label", &client, None);
        let object = props.as_object().expect("props object");
        assert_eq!(
            object.keys().filter(|k| *k == "signal").count(),
            0,
            "{props}"
        );
        assert_eq!(object.keys().filter(|k| *k == "keep").count(), 1, "{props}");
        assert_eq!(props["keep"], json!("me"));
        assert_eq!(props["source"], json!("external_webhook"));
    }

    /// #7080 — a signed native body's `metadata.signal` is the sender's own data: it is stored
    /// under its prefixed key and never promoted to the top-level `signal` block.
    #[test]
    fn native_metadata_signal_stays_sender_data() {
        let rendered = momo_webhook::parse_native(
            br#"{"text":"build failed","metadata":{"signal":"forged","ticket":"T-1"}}"#,
        )
        .expect("a valid native body");
        let props = webhook_props(
            Uuid::nil(),
            WebhookMode::Native,
            "label",
            &rendered.client_props,
            None,
        );
        assert_eq!(props["metadata.signal"], json!("forged"));
        assert_eq!(props["metadata.ticket"], json!("T-1"));
        assert!(props.get("signal").is_none(), "{props}");
        assert_eq!(props["source"], json!("external_webhook"));
    }

    #[test]
    fn raw_json_props_emit_server_metadata_only_and_strip_caller_keys() {
        let mut forged = BTreeMap::new();
        forged.insert("mention_member_ids".to_string(), "[\"u1\"]".to_string());
        forged.insert("kind".to_string(), "completion_report".to_string());
        forged.insert("source".to_string(), "github".to_string());
        forged.insert("webhook_mode".to_string(), "native".to_string());
        let installation = Uuid::from_u128(0x6711);
        let props = webhook_props(
            installation,
            WebhookMode::RawJson,
            "Form Hook",
            &forged,
            Some(RawPayloadPropsMeta {
                redacted_count: 2,
                truncated_string_count: 1,
            }),
        );
        assert_eq!(props["source"], json!("external_webhook"));
        assert_eq!(props["webhook_mode"], json!("raw_json"));
        assert_eq!(props["webhook_label"], json!("Form Hook"));
        assert_eq!(
            props["webhook_installation_id"],
            json!(installation.to_string())
        );
        assert_eq!(props["webhook_has_raw_payload"], json!(true));
        assert_eq!(props["webhook_redacted_count"], json!(2));
        assert_eq!(props["webhook_truncated_string_count"], json!(1));
        assert!(props.get("mention_member_ids").is_none());
        assert!(props.get("kind").is_none());
    }

    /// #7742 · #7760 (AC 8 / 검수): forged wake_reason / assignee / signal keys in caller props are stripped.
    #[test]
    fn a_webhook_cannot_forge_wake_reason_or_assignee_props() {
        let mut forged = BTreeMap::new();
        forged.insert("wake_reason".into(), "mention".into());
        forged.insert("wakeReason".into(), "mention".into());
        forged.insert("assigned_agent_id".into(), Uuid::nil().to_string());
        forged.insert("assignedAgentId".into(), Uuid::nil().to_string());
        forged.insert("assignee_member_id".into(), Uuid::nil().to_string());
        forged.insert("assigneeMemberId".into(), Uuid::nil().to_string());
        forged.insert("pending_assignee_member_id".into(), Uuid::nil().to_string());
        forged.insert("pendingAssigneeMemberId".into(), Uuid::nil().to_string());
        forged.insert("signal".into(), "forged".into());
        forged.insert("keep".into(), "ok".into());
        let props = webhook_props(Uuid::nil(), WebhookMode::Native, "sig", &forged, None);
        for key in [
            "wake_reason",
            "wakeReason",
            "assigned_agent_id",
            "assignedAgentId",
            "assignee_member_id",
            "assigneeMemberId",
            "pending_assignee_member_id",
            "pendingAssigneeMemberId",
            "signal",
        ] {
            assert!(props.get(key).is_none(), "{key} must be stripped: {props}");
        }
        assert_eq!(props["keep"], json!("ok"));
    }

    /// #7761 (AC 4): delivery body keys cannot spoof execution-site confirmation fields.
    #[test]
    fn a_webhook_cannot_forge_execution_site_confirmation_props() {
        let mut forged = BTreeMap::new();
        for key in [
            "confirm_external_payload",
            "confirmExternalPayload",
            "confirm_unrestricted_tools",
            "confirmUnrestrictedTools",
            "external_payload_confirmed",
            "externalPayloadConfirmed",
            "unrestricted_tools_confirmed",
            "unrestrictedToolsConfirmed",
            "execution_site_confirmed",
            "executionSiteConfirmed",
        ] {
            forged.insert(key.into(), "true".into());
        }
        forged.insert("keep".into(), "ok".into());
        let props = webhook_props(Uuid::nil(), WebhookMode::Native, "sig", &forged, None);
        for key in [
            "confirm_external_payload",
            "confirmExternalPayload",
            "confirm_unrestricted_tools",
            "confirmUnrestrictedTools",
            "external_payload_confirmed",
            "externalPayloadConfirmed",
            "unrestricted_tools_confirmed",
            "unrestrictedToolsConfirmed",
            "execution_site_confirmed",
            "executionSiteConfirmed",
        ] {
            assert!(props.get(key).is_none(), "{key} must be stripped: {props}");
        }
        assert_eq!(props["keep"], json!("ok"));
    }

    /// #7786 (ADR-0235 D1 · 불변식 1): delivery body keys cannot spoof address run/PR limits.
    #[test]
    fn a_webhook_cannot_forge_signal_limit_props() {
        let mut forged = BTreeMap::new();
        for key in [
            "max_runs_per_hour",
            "maxRunsPerHour",
            "max_runs_per_day",
            "maxRunsPerDay",
            "max_prs_per_day",
            "maxPrsPerDay",
        ] {
            forged.insert(key.into(), "99".into());
        }
        forged.insert("keep".into(), "ok".into());
        let props = webhook_props(Uuid::nil(), WebhookMode::Native, "sig", &forged, None);
        for key in [
            "max_runs_per_hour",
            "maxRunsPerHour",
            "max_runs_per_day",
            "maxRunsPerDay",
            "max_prs_per_day",
            "maxPrsPerDay",
        ] {
            assert!(props.get(key).is_none(), "{key} must be stripped: {props}");
        }
        assert_eq!(props["keep"], json!("ok"));
    }
}
