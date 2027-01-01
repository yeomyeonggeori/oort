//! 작업 원장 2 (#6070, ADR-0222 D3 · R1) — 진행 기록 · run 원장과 합쳐 읽기 · 얇은 실시간 프레임 ·
//! R1 다시 시키기 줄.
//!
//! ```text
//! GET  /v1/workspaces/{ws}/work-items/{number}/events?cursor=&limit=  → 200 {events, subworkPlans, nextCursor?}
//! POST /v1/workspaces/{ws}/work-items/{number}/events                 → 201 {event}
//! ```
//!
//! Decisions a reader will look for:
//!
//! * **One visibility predicate, one 404 (원장 1과 같음).** Both handlers begin with
//!   [`visible_item_sql`](crate::routes::work_items::visible_item_sql): a hidden item, an
//!   unknown number, a left/archived home channel and another workspace's number all answer the
//!   exact same 404 bytes as `GET /work-items/{number}`.
//! * **Origin comes from the server code path, never the body.** `CreateWorkItemEventRequest` is
//!   closed (`deny_unknown_fields`) with no `origin` or `actorMemberId` field, so any attempt to
//!   name `origin: "server" | "external" | "human"` is a 400 before any connection. The human
//!   full-app-session path hardcodes `EventOrigin::Human` (`kind = "prompt"` only); the agent
//!   bearer path refuses `kind = "prompt"` (403) and hardcodes `EventOrigin::Agent`, and only
//!   allows writes while the agent is the work item's `doer_member_id` or holds a live `agent_job`
//!   lease on a run bound to that work item. `EventOrigin::Server` is written exclusively by
//!   server transition helpers such as [`record_subwork_retry_in_tx`].
//! * **No copy, lossless merged pagination.** Linked `agent_run_event` rows are never copied into
//!   `work_item_event`. `GET …/events` merges `work_item_event` (N rows) and non-`plan`
//!   `agent_run_event` rows of linked visible non-expired runs (M rows) in strict total order
//!   `(created_at, source_rank, source_id, source_seq)` and seals the cursor with AES-256-GCM
//!   bound to `(workspace_id, work_item_id)` so the global `agent_run_event_seq` never crosses the
//!   wire and same-microsecond ties across page boundaries never drop or duplicate a row.
//! * **No originless value crosses the wire.** Every `WorkItemEventDto` carries a required closed
//!   [`EventOrigin`], every `WorkItemSubworkPlanDto` carries `origin: EventOrigin::Agent`, every
//!   mapped `succeeded` run row carries `origin: Server` plus `resultOrigin: Agent`, and every R1
//!   reported model carries its own `origin: Agent`. Any raw row with a missing/unknown origin or
//!   unmapped kind is refused before serialization.
//! * **Thin realtime frame in the same transaction.** Every committed `work_item_event` insert
//!   puts one thin `work_item.event` broadcast on the work item's home channel outbox topic
//!   (ids/kind/origin/is_intermediate only — no body text, no seq in payload; intermediate frames
//!   are rate-limited to 1 per 2 s per work item). An item of a project has no room and gets no such
//!   frame at all: a report line is not announced, and an edit already puts `work_item.changed` on its
//!   people's personal channels (ADR-0236 D10).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use momo_agent::{approval_is_named_to_viewer, visible_channels_in_tx, RUN_EVENT_RETENTION_DAYS};
use momo_auth::{Principal, PrincipalKind};
use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use momo_messaging::cent_channel;
use momo_outbox::{agent_holds_live_work_item_lease_in_tx, emit_outbox, OutboxKind};
use momo_settings::{open_domain, seal_domain};
use serde_json::{json, Value};
use uuid::Uuid;

use super::work_item_transfer::{reads_approval_sql, reads_message_sql, reads_run_sql};
use crate::auth::FullPersonSession;
use crate::dto::{
    AgentRunPlanStepDto, CreateWorkItemEventRequest, EventOrigin, WorkItemEventActivityDto,
    WorkItemEventDto, WorkItemEventKind, WorkItemEventListQuery, WorkItemEventListResponse,
    WorkItemEventResponse, WorkItemReportedModelDto, WorkItemRetryDto, WorkItemSubworkPlanDto,
};
use crate::error::ApiError;
use crate::routes::shared::{agent_tenant_tx, epoch_ms, settle_db, workspace_scope, DbRejectable};
use crate::routes::work_item_reports::own_tool_reports_in_tx;
use crate::routes::work_items::{
    checked_text_no_cf, item_for_write_in_tx, item_owner_in_tx, parse_number, person_session,
    visible_item_in_tx, ItemOwner, Reach, DEFAULT_PAGE, HUMAN_ONLY, MAX_PAGE, NOT_FOUND,
    TITLE_MESSAGE_SEQ_KEY,
};
use crate::AppState;

/// Short-text limit for `work_item_event.body` (ADR-0222 데이터 계약 「짧은 글」, matches title cap).
pub const EVENT_BODY_MAX_CHARS: usize = 200;

/// Short-text limit for an R1 agent-reported model identifier.
pub const REPORTED_MODEL_MAX_CHARS: usize = 120;

/// Per-work-item total cap on durable (non-trimmed) progress events — every row except
/// `(origin = 'agent' AND is_intermediate = true)` which is already rolling-trimmed to 200 rows
/// (#6406).
pub const MAX_DURABLE_EVENTS_PER_WORK_ITEM: i64 = 500;

/// Minimum durable slots reserved for human `prompt` rows inside
/// [`MAX_DURABLE_EVENTS_PER_WORK_ITEM`] so agents or server retry lines cannot starve human
/// intervention (#6433, ADR-0222 증보 2026-12-06).
pub const HUMAN_DURABLE_EVENT_RESERVE: i64 = 100;

/// Per-work-item cap on non-human durable rows (`origin <> 'human'`, excluding trimmed
/// agent+intermediate rows): `500 - 100 = 400` (#6433).
pub const MAX_NON_HUMAN_DURABLE_EVENTS_PER_WORK_ITEM: i64 =
    MAX_DURABLE_EVENTS_PER_WORK_ITEM - HUMAN_DURABLE_EVENT_RESERVE;

/// Bounded server-side overlap window for merged pagination so late cross-table commits in either
/// direction (`agent_run_event` or `work_item_event`) within the window are re-read and
/// deduplicated rather than skipped (#6433).
pub const CURSOR_OVERLAP_SECONDS: i64 = 5;
const CURSOR_OVERLAP_MICROS: i64 = CURSOR_OVERLAP_SECONDS * 1_000_000;

/// Maximum number of previously emitted row keys carried inside a sealed `wle2.` cursor.
pub const CURSOR_OVERLAP_MAX_SEEN: usize = 64;

/// Local Postgres timeouts applied to HTTP event-write transactions (`POST .../events`) to
/// reduce long lock waits and single-statement stalls as a best-effort aid (#6446, #6463,
/// ADR-0222 증보 2026-12-06). Because `work_item FOR UPDATE` runs before `created_at` is stamped
/// and `statement_timeout` bounds each statement individually rather than the whole transaction,
/// these timeouts do NOT strictly guarantee commit completion within [`CURSOR_OVERLAP_SECONDS`].
pub const WRITE_TX_LOCK_TIMEOUT: &str = "2s";
pub const WRITE_TX_STATEMENT_TIMEOUT: &str = "4s";

/// `Retry-After` (whole seconds) attached to retryable `409 Conflict` responses when an HTTP
/// event write exceeds [`WRITE_TX_LOCK_TIMEOUT`], loses a Postgres deadlock (`40P01`), or hits
/// [`WRITE_TX_STATEMENT_TIMEOUT`] / query cancellation (#6463, #6482).
pub const WRITE_TIMEOUT_RETRY_AFTER_SECONDS: u64 = 1;

static OVERLAP_LATE_COMMITS_CAUGHT: AtomicU64 = AtomicU64::new(0);
static OVERLAP_WINDOW_TRIMMED: AtomicU64 = AtomicU64::new(0);

/// Process-wide counters for bounded-overlap pagination on
/// `GET /v1/workspaces/{ws}/work-items/{number}/events` (#6446, ADR-0222 증보 2026-12-06).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OverlapPaginationMetrics {
    /// Total rows emitted on a follow-up page strictly behind the previous page's `high_water`
    /// (late cross-table commits caught by the overlap window).
    pub late_commits_caught: u64,
    /// Total follow-up cursors whose effective overlap window narrowed below
    /// [`CURSOR_OVERLAP_SECONDS`] because `seen` hit [`CURSOR_OVERLAP_MAX_SEEN`].
    pub overlap_window_trimmed: u64,
}

/// Snapshot of the process-wide overlap pagination counters (#6446).
pub fn overlap_pagination_metrics() -> OverlapPaginationMetrics {
    OverlapPaginationMetrics {
        late_commits_caught: OVERLAP_LATE_COMMITS_CAUGHT.load(Ordering::Relaxed),
        overlap_window_trimmed: OVERLAP_WINDOW_TRIMMED.load(Ordering::Relaxed),
    }
}

/// Count how many emitted rows on a follow-up page landed strictly before the previous page's
/// `high_water`, plus the largest lag behind `high_water` in milliseconds.
pub(crate) fn count_late_commits(
    prev_high_water: EventTuple,
    emitted_keys: &[EventTuple],
) -> (u64, i64) {
    let mut caught = 0u64;
    let mut max_lag_ms = 0i64;
    for &key in emitted_keys {
        if key < prev_high_water {
            caught += 1;
            let lag_ms = (prev_high_water
                .created_at_us
                .saturating_sub(key.created_at_us))
            .max(0)
                / 1_000;
            if lag_ms > max_lag_ms {
                max_lag_ms = lag_ms;
            }
        }
    }
    (caught, max_lag_ms)
}

fn record_late_commits_caught(caught: u64, max_lag_ms: i64) {
    if caught == 0 {
        return;
    }
    let total = OVERLAP_LATE_COMMITS_CAUGHT.fetch_add(caught, Ordering::Relaxed) + caught;
    tracing::info!(
        target: "work_item_events",
        late_commits_caught = caught,
        max_lag_ms,
        total_late_commits_caught = total,
        "work_item_events overlap pagination caught late-committed rows"
    );
}

fn record_overlap_window_trimmed(dropped_keys: usize, effective_overlap_ms: i64) {
    let total = OVERLAP_WINDOW_TRIMMED.fetch_add(1, Ordering::Relaxed) + 1;
    tracing::warn!(
        target: "work_item_events",
        dropped_keys,
        effective_overlap_ms,
        total_overlap_window_trimmed = total,
        "work_item_events overlap pagination window narrowed by seen cap"
    );
}

/// Closed error codes for 409 refusals on `POST …/work-items/{number}/events` (#6406, #6463).
pub const CODE_WORK_ITEM_CLOSED: &str = "work_item_closed";
pub const CODE_DURABLE_EVENT_LIMIT: &str = "work_item_event_limit_reached";
pub const CODE_WORK_ITEM_EVENT_LOCK_TIMEOUT: &str = "work_item_event_lock_timeout";
pub const CODE_WORK_ITEM_EVENT_STATEMENT_TIMEOUT: &str = "work_item_event_statement_timeout";

/// ADR-0222 R1 [추정] caps — display and record rules only in v1 (never block).
pub const AUTO_RETRY_CAP: i32 = 3;
pub const ORCHESTRATOR_RETRY_CAP: i32 = 6;

/// Closed list of waitable transient error codes that do not count toward R1 retry limits
/// (ADR-0222 R1 「기다리면 풀리는 사유(사용량 한도·연결 끊김)로 끝난 것은 셈에 넣지 않는다」).
pub const WAITABLE_TRANSIENT_ERROR_CODES: &[&str] = &[
    "rate_limited",
    "rate_limit",
    "quota_exceeded",
    "usage_limit",
    "connection_lost",
    "disconnected",
    "network_error",
    "upstream_unavailable",
];

const CURSOR_DOMAIN_V1: &[u8] = b"oort/work-item-events/cursor/v1";
const CURSOR_DOMAIN_V2: &[u8] = b"oort/work-item-events/cursor/v2";
const CURSOR_PREFIX: &str = "wle2.";
const CURSOR_LEGACY_PREFIX: &str = "wle1.";
const CURSOR_TUPLE_BYTES: usize = 8 + 1 + 16 + 8;
const CURSOR_V1_PLAINTEXT_BYTES: usize = 16 + 16 + CURSOR_TUPLE_BYTES;
const CURSOR_V2_HEADER_BYTES: usize = 16 + 16 + CURSOR_TUPLE_BYTES + CURSOR_TUPLE_BYTES + 2;
/// `momo_settings::seal_domain` framing: 1-byte version + 12-byte nonce + 16-byte AES-GCM tag.
const CURSOR_SEAL_OVERHEAD_BYTES: usize = 1 + 12 + 16;
const CURSOR_V2_MAX_PLAINTEXT_BYTES: usize =
    CURSOR_V2_HEADER_BYTES + CURSOR_OVERLAP_MAX_SEEN * CURSOR_TUPLE_BYTES;
const CURSOR_V2_MAX_ENCODED_LEN: usize =
    ((CURSOR_V2_MAX_PLAINTEXT_BYTES + CURSOR_SEAL_OVERHEAD_BYTES) * 4).div_ceil(3);
const CURSOR_V1_ENCODED_LEN: usize =
    ((CURSOR_V1_PLAINTEXT_BYTES + CURSOR_SEAL_OVERHEAD_BYTES) * 4).div_ceil(3);
/// Exact maximum wire byte length of a valid sealed `wle2.` cursor (with `seen.len() == 64`),
/// enforced before Base64 decoding or AEAD opening (#6446).
pub const CURSOR_MAX_BYTES: usize = CURSOR_PREFIX.len() + CURSOR_V2_MAX_ENCODED_LEN;

const BAD_EVENT_BODY_JSON: &str = "body must be {kind, isIntermediate?, body?, runId?, refMessageId?, supersedesSeq?} and nothing else";
const BAD_EVENT_TEXT: &str =
    "body must be 1...200 characters without control or invisible characters";
const BAD_REPORTED_MODEL: &str =
    "reported model must be 1...120 characters without control or invisible characters";
const BAD_CURSOR: &str = "invalid cursor";
const AGENT_PROMPT_FORBIDDEN: &str = "agents cannot write prompt events";
const AGENT_NOT_AUTHORIZED: &str =
    "only the work item doer or an active run lease holder can write events";
const GUEST_WRITE_FORBIDDEN: &str = "workspace guests cannot write work item events";
const NOT_MEMBER_WRITE_FORBIDDEN: &str = "only workspace members can write work item events";
const INVALID_RUN_ID: &str = "runId must belong to this work item";
const INVALID_REF_MESSAGE: &str = "refMessageId must belong to the work item's home channel";
const INVALID_SUPERSEDES_SEQ: &str = "supersedesSeq must reference an existing event on this item";
const CLOSED_WORK_ITEM_INTERMEDIATE: &str =
    "cannot write intermediate agent events on a closed work item";
const DURABLE_EVENT_LIMIT_REACHED: &str = "work item durable event limit reached";
const WORK_ITEM_EVENT_LOCK_TIMEOUT_MSG: &str =
    "work item is busy (lock contention); nothing was written, retry shortly";
const WORK_ITEM_EVENT_STATEMENT_TIMEOUT_MSG: &str =
    "work item event write timed out or was canceled; nothing was written, retry shortly";

/// Postgres SQLSTATE `55P03` (`lock_not_available`): waiting on any lock inside the write
/// transaction exceeded `SET LOCAL lock_timeout`.
const SQLSTATE_LOCK_NOT_AVAILABLE: &str = "55P03";
/// Postgres SQLSTATE `40P01` (`deadlock_detected`): the deadlock detector chose the write
/// transaction as victim (#6482).
const SQLSTATE_DEADLOCK_DETECTED: &str = "40P01";
/// Postgres SQLSTATE `57014` (`query_canceled`): a statement inside the write transaction exceeded
/// `SET LOCAL statement_timeout` or was canceled.
const SQLSTATE_QUERY_CANCELED: &str = "57014";

const WORK_ITEM_EVENT_FRAME_TYPE: &str = "work_item.event";
pub const CODE_SUBWORK_RETRIED: &str = "subwork_retried";

// ---------------------------------------------------------------------------
// D3 run-ledger mapping table (pure, exhaustive over all 16 agent_run_event kinds)
// ---------------------------------------------------------------------------

/// Projected `(kind, origin, is_intermediate, result_origin)` of one `agent_run_event` row
/// according to ADR-0222 D3.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunEventMapping {
    pub kind: WorkItemEventKind,
    pub origin: EventOrigin,
    pub is_intermediate: bool,
    /// `Some(EventOrigin::Agent)` for `succeeded` (ADR-0222 D3 / ADR-0202 D1).
    pub result_origin: Option<EventOrigin>,
}

/// Map one `agent_run_event` `(kind, code)` pair through the ADR-0222 D3 table.
///
/// Returns `None` for `plan` (a sub-work plan slot, never a timeline row) and for any unknown kind
/// (fail-closed: never invents an origin or misclassifies an unfamiliar kind).
pub fn map_run_event_d3(run_event_kind: &str, code: Option<&str>) -> Option<RunEventMapping> {
    match run_event_kind {
        "queued" | "claimed" | "started" | "paused" | "resumed" | "cancelled" => {
            Some(RunEventMapping {
                kind: WorkItemEventKind::Action,
                origin: EventOrigin::Server,
                is_intermediate: false,
                result_origin: None,
            })
        }
        "stage" | "activity" => Some(RunEventMapping {
            kind: WorkItemEventKind::Action,
            origin: EventOrigin::Agent,
            is_intermediate: true,
            result_origin: None,
        }),
        "tool_call" | "doorbell_rung" => Some(RunEventMapping {
            kind: WorkItemEventKind::Action,
            origin: EventOrigin::Server,
            is_intermediate: true,
            result_origin: None,
        }),
        "approval_requested" => Some(RunEventMapping {
            kind: WorkItemEventKind::Elicitation,
            origin: EventOrigin::Agent,
            is_intermediate: false,
            result_origin: None,
        }),
        "approval_decided" => {
            // ADR-0222 D3: approved/rejected -> prompt (server, non-intermediate);
            // expired/cancelled (or redacted approval whose code was cleared) -> action (server).
            let kind = match code {
                Some("approved" | "rejected") => WorkItemEventKind::Prompt,
                _ => WorkItemEventKind::Action,
            };
            Some(RunEventMapping {
                kind,
                origin: EventOrigin::Server,
                is_intermediate: false,
                result_origin: None,
            })
        }
        "succeeded" => Some(RunEventMapping {
            kind: WorkItemEventKind::Response,
            origin: EventOrigin::Server,
            is_intermediate: false,
            result_origin: Some(EventOrigin::Agent),
        }),
        "failed" | "timed_out" => Some(RunEventMapping {
            kind: WorkItemEventKind::Error,
            origin: EventOrigin::Server,
            is_intermediate: false,
            result_origin: None,
        }),
        // `plan` is returned on `subworkPlans`, never as a timeline event row; any unknown kind
        // fails closed.
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Sealed pagination cursor with bounded overlap window (#6070, #6433)
// ---------------------------------------------------------------------------

/// Strict total-order key of one merged timeline row: `(created_at, source_rank, source_id, seq)`.
/// `Ord` matches Postgres's `(timestamptz, smallint, uuid, bigint)` ordering byte-for-byte.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct EventTuple {
    pub created_at_us: i64,
    /// `0` = `work_item_event`, `1` = `agent_run_event`.
    pub source_rank: i16,
    /// `work_item_id` when `source_rank == 0`, `run_id` when `source_rank == 1`.
    pub source_id: Uuid,
    /// `>= 1` on real rows; `0` is permitted only on a timestamp-derived overlap floor.
    pub source_seq: i64,
}

impl EventTuple {
    pub(crate) fn created_at(self) -> Option<DateTime<Utc>> {
        DateTime::<Utc>::from_timestamp_micros(self.created_at_us)
    }

    pub(crate) fn from_raw_row(row: &RawMergedRow) -> Self {
        Self {
            created_at_us: row.created_at.timestamp_micros(),
            source_rank: row.source_rank,
            source_id: row.source_id,
            source_seq: row.source_seq,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct EventsCursor {
    pub workspace_id: Uuid,
    pub work_item_id: Uuid,
    /// Monotonic high-water mark of rows emitted so far.
    pub high_water: EventTuple,
    /// Exclusive SQL lower bound `tuple > floor` for the follow-up overlap scan.
    pub floor: EventTuple,
    /// Sorted, strictly increasing tuples already emitted strictly after `floor` (and
    /// `<= high_water`). Never exceeds [`CURSOR_OVERLAP_MAX_SEEN`].
    pub seen: Vec<EventTuple>,
}

fn write_tuple(out: &mut Vec<u8>, tuple: EventTuple, allow_zero_seq: bool) -> Result<(), ApiError> {
    let rank = u8::try_from(tuple.source_rank)
        .ok()
        .filter(|r| *r <= 1)
        .ok_or_else(|| ApiError::bad_request(BAD_CURSOR))?;
    let min_seq = if allow_zero_seq { 0 } else { 1 };
    if tuple.source_seq < min_seq || tuple.created_at().is_none() {
        return Err(ApiError::bad_request(BAD_CURSOR));
    }
    out.extend_from_slice(&tuple.created_at_us.to_be_bytes());
    out.push(rank);
    out.extend_from_slice(tuple.source_id.as_bytes());
    out.extend_from_slice(&tuple.source_seq.to_be_bytes());
    Ok(())
}

fn read_tuple(bytes: &[u8], allow_zero_seq: bool) -> Result<EventTuple, ApiError> {
    let invalid = || ApiError::bad_request(BAD_CURSOR);
    if bytes.len() != CURSOR_TUPLE_BYTES {
        return Err(invalid());
    }
    let created_at_us = i64::from_be_bytes(bytes[0..8].try_into().map_err(|_| invalid())?);
    let rank = bytes[8];
    if rank > 1 {
        return Err(invalid());
    }
    let source_id = Uuid::from_slice(&bytes[9..25]).map_err(|_| invalid())?;
    let source_seq = i64::from_be_bytes(bytes[25..33].try_into().map_err(|_| invalid())?);
    let min_seq = if allow_zero_seq { 0 } else { 1 };
    if source_seq < min_seq || DateTime::<Utc>::from_timestamp_micros(created_at_us).is_none() {
        return Err(invalid());
    }
    Ok(EventTuple {
        created_at_us,
        source_rank: i16::from(rank),
        source_id,
        source_seq,
    })
}

pub(crate) fn encode_events_cursor(
    cursor: &EventsCursor,
    secret: &str,
) -> Result<String, ApiError> {
    if cursor.floor > cursor.high_water || cursor.seen.len() > CURSOR_OVERLAP_MAX_SEEN {
        return Err(ApiError::bad_request(BAD_CURSOR));
    }
    let seen_len =
        u16::try_from(cursor.seen.len()).map_err(|_| ApiError::bad_request(BAD_CURSOR))?;
    let mut plaintext =
        Vec::with_capacity(CURSOR_V2_HEADER_BYTES + cursor.seen.len() * CURSOR_TUPLE_BYTES);
    plaintext.extend_from_slice(cursor.workspace_id.as_bytes());
    plaintext.extend_from_slice(cursor.work_item_id.as_bytes());
    write_tuple(&mut plaintext, cursor.high_water, false)?;
    write_tuple(&mut plaintext, cursor.floor, true)?;
    plaintext.extend_from_slice(&seen_len.to_be_bytes());
    let mut prev: Option<EventTuple> = None;
    for &t in &cursor.seen {
        if t <= cursor.floor || t > cursor.high_water || prev.is_some_and(|p| t <= p) {
            return Err(ApiError::bad_request(BAD_CURSOR));
        }
        write_tuple(&mut plaintext, t, false)?;
        prev = Some(t);
    }
    let sealed = seal_domain(CURSOR_DOMAIN_V2, &plaintext, secret)
        .map_err(|error| ApiError::internal("work_item_events.encode_cursor", error))?;
    Ok(format!("{CURSOR_PREFIX}{}", URL_SAFE_NO_PAD.encode(sealed)))
}

/// Pre-decode wire-length and prefix gate for sealed event cursors (#6446).
///
/// Rejects oversized strings (`> CURSOR_MAX_BYTES`) and wrong-length legacy `wle1.` tokens
/// BEFORE any Base64 allocation or AEAD decryption. Returns `(encoded_body, is_v2)`.
pub(crate) fn check_cursor_wire_length(raw: &str) -> Result<(&str, bool), ApiError> {
    let invalid = || ApiError::bad_request(BAD_CURSOR);
    if raw.len() > CURSOR_MAX_BYTES {
        return Err(invalid());
    }
    if let Some(encoded) = raw.strip_prefix(CURSOR_PREFIX) {
        if encoded.len() > CURSOR_V2_MAX_ENCODED_LEN {
            return Err(invalid());
        }
        return Ok((encoded, true));
    }
    let encoded = raw.strip_prefix(CURSOR_LEGACY_PREFIX).ok_or_else(invalid)?;
    if encoded.len() != CURSOR_V1_ENCODED_LEN {
        return Err(invalid());
    }
    Ok((encoded, false))
}

pub(crate) fn decode_events_cursor(
    raw: &str,
    expected_workspace: Uuid,
    secret: &str,
) -> Result<EventsCursor, ApiError> {
    let invalid = || ApiError::bad_request(BAD_CURSOR);
    // Reject oversized cursors before any Base64 allocation or AEAD decryption (#6446).
    let (encoded, is_v2) = check_cursor_wire_length(raw)?;
    if is_v2 {
        let sealed = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| invalid())?;
        let plain = open_domain(CURSOR_DOMAIN_V2, &sealed, secret).map_err(|_| invalid())?;
        if plain.len() < CURSOR_V2_HEADER_BYTES {
            return Err(invalid());
        }
        let workspace_id = Uuid::from_slice(&plain[0..16]).map_err(|_| invalid())?;
        if workspace_id != expected_workspace {
            return Err(invalid());
        }
        let work_item_id = Uuid::from_slice(&plain[16..32]).map_err(|_| invalid())?;
        let high_water = read_tuple(&plain[32..65], false)?;
        let floor = read_tuple(&plain[65..98], true)?;
        if floor > high_water {
            return Err(invalid());
        }
        let seen_len = usize::from(u16::from_be_bytes(
            plain[98..100].try_into().map_err(|_| invalid())?,
        ));
        if seen_len > CURSOR_OVERLAP_MAX_SEEN
            || plain.len() != CURSOR_V2_HEADER_BYTES + seen_len * CURSOR_TUPLE_BYTES
        {
            return Err(invalid());
        }
        let mut seen = Vec::with_capacity(seen_len);
        let mut prev: Option<EventTuple> = None;
        for idx in 0..seen_len {
            let start = CURSOR_V2_HEADER_BYTES + idx * CURSOR_TUPLE_BYTES;
            let tuple = read_tuple(&plain[start..start + CURSOR_TUPLE_BYTES], false)?;
            if tuple <= floor || tuple > high_water || prev.is_some_and(|p| tuple <= p) {
                return Err(invalid());
            }
            seen.push(tuple);
            prev = Some(tuple);
        }
        return Ok(EventsCursor {
            workspace_id,
            work_item_id,
            high_water,
            floor,
            seen,
        });
    }

    // Rolling-upgrade compatibility: accept legacy `wle1.` cursors as strict `>` (empty overlap).
    let sealed = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| invalid())?;
    let plain = open_domain(CURSOR_DOMAIN_V1, &sealed, secret).map_err(|_| invalid())?;
    if plain.len() != CURSOR_V1_PLAINTEXT_BYTES {
        return Err(invalid());
    }
    let workspace_id = Uuid::from_slice(&plain[0..16]).map_err(|_| invalid())?;
    if workspace_id != expected_workspace {
        return Err(invalid());
    }
    let work_item_id = Uuid::from_slice(&plain[16..32]).map_err(|_| invalid())?;
    let high_water = read_tuple(&plain[32..65], false)?;
    Ok(EventsCursor {
        workspace_id,
        work_item_id,
        high_water,
        floor: high_water,
        seen: Vec::new(),
    })
}

/// Filter overlap-scanned rows (`tuple > cursor.floor`) by dropping tuples already emitted in
/// earlier pages (`prev_seen`), returning `(page_rows, has_more)`.
pub(crate) fn filter_overlap_rows<T, F>(
    fetched: Vec<T>,
    prev_seen: &[EventTuple],
    limit: usize,
    key_of: F,
) -> (Vec<T>, bool)
where
    F: Fn(&T) -> EventTuple,
{
    let seen_set: HashSet<EventTuple> = prev_seen.iter().copied().collect();
    let mut fresh = Vec::with_capacity(limit.saturating_add(1));
    for row in fetched {
        if seen_set.contains(&key_of(&row)) {
            continue;
        }
        fresh.push(row);
        if fresh.len() > limit {
            break;
        }
    }
    let more = fresh.len() > limit;
    fresh.truncate(limit);
    (fresh, more)
}

/// Build the follow-up overlap cursor from the previous cursor (if any) and the tuples emitted on
/// the current page. Preserves the deduplication invariant across arbitrary page boundaries: every
/// previously emitted row satisfies either `tuple <= next.floor` or `tuple ∈ next.seen`.
pub(crate) fn advance_overlap_cursor(
    workspace_id: Uuid,
    work_item_id: Uuid,
    prev: Option<&EventsCursor>,
    emitted_keys: &[EventTuple],
    overlap_micros: i64,
    max_seen: usize,
) -> Option<EventsCursor> {
    let mut high_water = prev.map(|c| c.high_water);
    for &k in emitted_keys {
        high_water = Some(match high_water {
            Some(cur) => cur.max(k),
            None => k,
        });
    }
    let high_water = high_water?;

    let window_floor = EventTuple {
        created_at_us: high_water
            .created_at_us
            .saturating_sub(overlap_micros)
            .max(0),
        source_rank: 0,
        source_id: Uuid::nil(),
        source_seq: 0,
    };
    let mut floor = match prev {
        Some(c) => c.floor.max(window_floor),
        None => window_floor,
    };
    if floor > high_water {
        floor = high_water;
    }

    let mut seen: Vec<EventTuple> = Vec::new();
    if let Some(c) = prev {
        seen.extend(c.seen.iter().copied().filter(|k| *k > floor));
    }
    seen.extend(emitted_keys.iter().copied().filter(|k| *k > floor));
    seen.sort_unstable();
    seen.dedup();

    if seen.len() > max_seen {
        let drop_count = seen.len() - max_seen;
        let newest_dropped = seen[drop_count - 1];
        floor = floor.max(newest_dropped);
        seen.drain(..drop_count);
        let effective_overlap_ms =
            (high_water.created_at_us.saturating_sub(floor.created_at_us)).max(0) / 1_000;
        record_overlap_window_trimmed(drop_count, effective_overlap_ms);
    }

    Some(EventsCursor {
        workspace_id,
        work_item_id,
        high_water,
        floor,
        seen,
    })
}

// ---------------------------------------------------------------------------
// Raw merged row & origin-enforcing projection (Acceptance #5)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct RawMergedRow {
    pub source_rank: i16,
    pub source_id: Uuid,
    pub source_seq: i64,
    pub created_at: DateTime<Utc>,
    pub run_id: Option<Uuid>,
    pub raw_kind: String,
    pub raw_origin: Option<String>,
    pub raw_intermediate: Option<bool>,
    pub actor_member_id: Option<Uuid>,
    pub body: Option<String>,
    pub code: Option<String>,
    pub ref_approval_id: Option<Uuid>,
    pub ref_link_id: Option<Uuid>,
    pub ref_message_id: Option<Uuid>,
    pub supersedes_seq: Option<i64>,
    pub retry_info: Option<Value>,
    pub stage: Option<String>,
    pub tool: Option<String>,
    pub duration_ms: Option<i32>,
    pub activity_id: Option<String>,
    pub activity_kind: Option<String>,
    pub activity_label: Option<String>,
    pub activity_status: Option<String>,
    pub activity_n: Option<i32>,
    pub activity_started_at: Option<DateTime<Utc>>,
}

/// Parse stored `retry_info` JSONB, ensuring any reported model carries `origin: EventOrigin::Agent`
/// (fail-closed: an originless or mis-attributed reported model is rejected).
fn parse_retry_dto(raw: Option<Value>) -> Option<WorkItemRetryDto> {
    let value = raw?;
    let parsed: WorkItemRetryDto = serde_json::from_value(value).ok()?;
    if let Some(prev) = &parsed.previous_run_id {
        if prev.trim().is_empty() {
            return None;
        }
    }
    // Server-verified `changed` may never contain anything outside {"agent", "harness"}.
    if let Some(changed) = &parsed.changed {
        if changed.iter().any(|c| c != "agent" && c != "harness") {
            return None;
        }
    }
    if let Some(model) = &parsed.reported_model {
        if model.origin != EventOrigin::Agent || model.value.trim().is_empty() {
            return None;
        }
    }
    Some(parsed)
}

/// Project one raw merged SQL row into a wire [`WorkItemEventDto`].
///
/// Guarantees ADR-0222 D3 / Acceptance #5: a row with a missing, empty or unknown `origin` (or an
/// unmapped `kind`) returns `None` and is **never** serialized onto the wire.
pub fn project_merged_row(row: RawMergedRow) -> Option<WorkItemEventDto> {
    match row.source_rank {
        0 => {
            let kind = WorkItemEventKind::parse(&row.raw_kind)?;
            let origin = EventOrigin::parse(row.raw_origin.as_deref()?)?;
            let is_intermediate = row.raw_intermediate?;
            let retry = match row.retry_info {
                Some(raw_retry) => Some(parse_retry_dto(Some(raw_retry))?),
                None => None,
            };
            Some(WorkItemEventDto {
                source: "work_item".to_string(),
                seq: Some(row.source_seq),
                run_id: row.run_id.map(|id| id.to_string()),
                kind,
                origin,
                is_intermediate,
                actor_member_id: row.actor_member_id.map(|id| id.to_string()),
                body: row.body,
                code: row.code,
                run_event_kind: None,
                stage: None,
                tool: None,
                duration_ms: None,
                activity: None,
                result_origin: None,
                ref_approval_id: row.ref_approval_id.map(|id| id.to_string()),
                ref_link_id: row.ref_link_id.map(|id| id.to_string()),
                ref_message_id: row.ref_message_id.map(|id| id.to_string()),
                supersedes_seq: row.supersedes_seq,
                retry,
                created_at_ms: epoch_ms(row.created_at),
            })
        }
        1 => {
            let mapped = map_run_event_d3(&row.raw_kind, row.code.as_deref())?;
            let activity = match (
                row.activity_id,
                row.activity_kind,
                row.activity_status,
                row.activity_n,
                row.activity_started_at,
            ) {
                (Some(id), Some(kind), Some(status), Some(n), Some(started_at)) => {
                    Some(WorkItemEventActivityDto {
                        id,
                        kind,
                        label: row.activity_label,
                        status,
                        n,
                        started_at_ms: epoch_ms(started_at),
                    })
                }
                _ => None,
            };
            Some(WorkItemEventDto {
                source: "agent_run".to_string(),
                // Never hand out raw `agent_run_event.seq` (cross-tenant sequence, migration 128).
                seq: None,
                run_id: row.run_id.map(|id| id.to_string()),
                kind: mapped.kind,
                origin: mapped.origin,
                is_intermediate: mapped.is_intermediate,
                actor_member_id: row.actor_member_id.map(|id| id.to_string()),
                body: None,
                code: row.code,
                run_event_kind: Some(row.raw_kind),
                stage: row.stage,
                tool: row.tool,
                duration_ms: row.duration_ms,
                activity,
                result_origin: mapped.result_origin,
                ref_approval_id: row.ref_approval_id.map(|id| id.to_string()),
                ref_link_id: None,
                ref_message_id: None,
                supersedes_seq: None,
                retry: None,
                created_at_ms: epoch_ms(row.created_at),
            })
        }
        _ => None,
    }
}

/// Apply the `#5007` approval-visibility rule before D3 projection: any row referencing an approval
/// raised in a channel the viewer is not an active member of loses `ref_approval_id`,
/// `actor_member_id` and `code` (so `approval_decided` also falls back to `action`, revealing no
/// decision outcome from the hidden channel).
fn redact_merged_approvals(
    rows: &mut [RawMergedRow],
    approval_channels: &HashMap<Uuid, Uuid>,
    visible_channels: &HashSet<Uuid>,
) {
    for row in rows {
        let Some(approval_id) = row.ref_approval_id else {
            continue;
        };
        if !approval_is_named_to_viewer(
            approval_channels.get(&approval_id).copied(),
            visible_channels,
        ) {
            row.ref_approval_id = None;
            row.actor_member_id = None;
            row.code = None;
        }
    }
}

/// Extract `retry_info.previousRunId` as a UUID if present and well-formed.
fn retry_previous_run_id(retry_info: Option<&Value>) -> Option<Uuid> {
    retry_info?
        .get("previousRunId")?
        .as_str()
        .and_then(|raw| Uuid::parse_str(raw).ok())
}

/// Lookup `channel_id` for every run id named by a page of merged events.
async fn run_channels_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_ids: &[Uuid],
    work_item_id: Uuid,
    viewer: Uuid,
) -> Result<HashMap<Uuid, Uuid>, sqlx::Error> {
    if run_ids.is_empty() {
        return Ok(HashMap::new());
    }
    // 재시도 전 실행도 지금 읽는 업무의 이동 여부를 기준으로 가려요.
    let rows = sqlx::query(&format!(
        "SELECT r.id, r.channel_id FROM agent_run r
         JOIN work_item w ON w.workspace_id=r.workspace_id AND w.id=$4
         WHERE r.workspace_id=$1 AND r.id=ANY($2) AND (w.transferred_at IS NULL OR {})",
        reads_run_sql("$3")
    ))
    .bind(workspace_id)
    .bind(run_ids)
    .bind(viewer)
    .bind(work_item_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut map = HashMap::with_capacity(rows.len());
    for row in rows {
        map.insert(row.try_get("id")?, row.try_get("channel_id")?);
    }
    Ok(map)
}

/// A viewer may be told a run's id (and retry previous run's id/reason) only when they are an
/// active member of that run's channel; unknown runs fail closed (#6406).
fn run_is_named_to_viewer(run_channel_id: Option<Uuid>, visible_channels: &HashSet<Uuid>) -> bool {
    run_channel_id.is_some_and(|ch| visible_channels.contains(&ch))
}

/// Redact run ids and unseen-run retry indicators for any run whose channel the viewer is not an
/// active member of (#6406, #6433, #6446).
///
/// * If the previous run (`retry_info.previousRunId`) is unseen (or missing/unknown, fail-closed),
///   omit `previousRunId`, `transientReason`, `counted` (blocks a 1-bit oracle on transient
///   errors), `changed` (blocks agent/harness inference on the hidden run), and `attempt` /
///   `limitExceeded` (blocks reconstructing `counted` from the row's own counter delta or cap
///   crossing). `trigger`, `cap`, and `countReset` depend only on the retry trigger and stay
///   visible; indirect inference from a later *visible* retry row's cumulative `attempt` is the
///   documented v1 boundary (ADR-0222 증보 2026-12-06, #6446).
/// * If the new run (`row.run_id`) is unseen (or missing/unknown), clear `row.run_id` and omit
///   `changed` (comparison against the hidden new run) and `reportedModel` (reported for the
///   hidden new run).
///
/// Runs before [`project_merged_row`]; does not touch pagination keys (`source_rank`/`source_id`/
/// `source_seq`).
fn redact_unseen_runs(
    rows: &mut [RawMergedRow],
    run_channels: &HashMap<Uuid, Uuid>,
    visible_channels: &HashSet<Uuid>,
) {
    for row in rows {
        let new_run_visible = row.run_id.is_some_and(|rid| {
            run_is_named_to_viewer(run_channels.get(&rid).copied(), visible_channels)
        });
        if row.run_id.is_some() && !new_run_visible {
            row.run_id = None;
        }
        if let Some(Value::Object(obj)) = row.retry_info.as_mut() {
            let prev_visible = obj
                .get("previousRunId")
                .and_then(Value::as_str)
                .and_then(|raw| Uuid::parse_str(raw).ok())
                .is_some_and(|prev_id| {
                    run_is_named_to_viewer(run_channels.get(&prev_id).copied(), visible_channels)
                });
            if !prev_visible {
                obj.remove("previousRunId");
                obj.remove("transientReason");
                obj.remove("counted");
                obj.remove("changed");
                obj.remove("attempt");
                obj.remove("limitExceeded");
            }
            if !new_run_visible {
                obj.remove("changed");
                obj.remove("reportedModel");
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Thin realtime frame (ADR-0222 D3: ids/kind/origin/is_intermediate only, same tx)
// ---------------------------------------------------------------------------

/// Parameters for one thin `work_item.event` broadcast frame (no body text, no payload seq).
#[derive(Debug, Clone, Copy)]
pub(crate) struct WorkItemEventFrame {
    pub workspace_id: Uuid,
    pub home_channel_id: Uuid,
    pub work_item_id: Uuid,
    pub work_item_number: i64,
    pub seq: i64,
    pub kind: WorkItemEventKind,
    pub origin: EventOrigin,
    pub is_intermediate: bool,
    pub created_at: DateTime<Utc>,
    /// The history position the frame's audience is judged by ([`TITLE_MESSAGE_SEQ_KEY`]).
    pub title_message_seq: Option<i64>,
}

/// Build the outbox broadcast payload for one `work_item.event` thin frame.
/// Carries no body text and no raw `seq` in `data.payload` (seq is in `idempotency_key` only).
pub(crate) fn work_item_event_frame_payload(channel: &str, frame: WorkItemEventFrame) -> Value {
    let mut payload = json!({
        "channel": channel,
        "data": {
            "type": WORK_ITEM_EVENT_FRAME_TYPE,
            "v": 1,
            "ts": epoch_ms(frame.created_at),
            "payload": {
                "work_item_id": frame.work_item_id.to_string(),
                "work_item_number": frame.work_item_number,
                "home_channel_id": frame.home_channel_id.to_string(),
                "kind": frame.kind.as_str(),
                "origin": frame.origin.as_str(),
                "is_intermediate": frame.is_intermediate,
            }
        },
        "idempotency_key": format!(
            "{channel}:{WORK_ITEM_EVENT_FRAME_TYPE}:{}:{}",
            frame.work_item_id, frame.seq
        ),
    });
    if let Some(seq) = frame.title_message_seq {
        payload["data"]["payload"][TITLE_MESSAGE_SEQ_KEY] = json!(seq);
    }
    payload
}

/// Emit one thin `work_item.event` broadcast row on `outbox` inside the caller's transaction.
/// Listed in `momo-relay/tests/room_event_inventory.rs` (`SITES`) and `ROOM_EVENTS`.
async fn emit_work_item_event_frame_in_tx(
    conn: &mut PgConnection,
    frame: WorkItemEventFrame,
) -> Result<(), sqlx::Error> {
    let channel = cent_channel(frame.workspace_id, frame.home_channel_id);
    let payload = work_item_event_frame_payload(&channel, frame);
    emit_outbox(
        &mut *conn,
        frame.workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &payload,
        Some(frame.home_channel_id),
    )
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Core insert helper (shared by human path, agent path, and server transition helpers)
// ---------------------------------------------------------------------------

struct InsertWorkItemEvent {
    workspace_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
    run_id: Option<Uuid>,
    kind: WorkItemEventKind,
    origin: EventOrigin,
    is_intermediate: bool,
    actor_member_id: Option<Uuid>,
    body: Option<String>,
    code: Option<String>,
    ref_approval_id: Option<Uuid>,
    ref_link_id: Option<Uuid>,
    ref_message_id: Option<Uuid>,
    supersedes_seq: Option<i64>,
    retry_info: Option<Value>,
}

/// Durable-row counts on one work item (all rows except rolling-trimmed `agent + is_intermediate`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DurableEventCounts {
    pub total_durable: i64,
    pub human_durable: i64,
    pub non_human_durable: i64,
}

/// Pure durable-row cap judgement shared by `append_event_in_tx` and `record_subwork_retry_in_tx`
/// through [`insert_work_item_event_in_tx`] (#6406, #6433).
///
/// * Trimmed rows (`origin == Agent && is_intermediate`) never consume or trip the cap.
/// * Non-human durable rows (`agent` non-intermediate, `server`, `external`) stop at
///   [`MAX_NON_HUMAN_DURABLE_EVENTS_PER_WORK_ITEM`] (400) or
///   [`MAX_DURABLE_EVENTS_PER_WORK_ITEM`] (500), always leaving at least
///   [`HUMAN_DURABLE_EVENT_RESERVE`] (100) slots for human intervention.
/// * Human `prompt` rows stay allowed while either `total_durable < 500` OR `human_durable < 100`
///   (protecting pre-existing items where agents already filled 500 durable rows).
pub(crate) fn durable_event_cap_reached(
    origin: EventOrigin,
    is_intermediate: bool,
    counts: DurableEventCounts,
) -> bool {
    if origin == EventOrigin::Agent && is_intermediate {
        return false;
    }
    if origin == EventOrigin::Human {
        counts.total_durable >= MAX_DURABLE_EVENTS_PER_WORK_ITEM
            && counts.human_durable >= HUMAN_DURABLE_EVENT_RESERVE
    } else {
        counts.non_human_durable >= MAX_NON_HUMAN_DURABLE_EVENTS_PER_WORK_ITEM
            || counts.total_durable >= MAX_DURABLE_EVENTS_PER_WORK_ITEM
    }
}

/// Lock the parent `work_item` row inside the current transaction so concurrent writers serialize cap
/// checks, rate-limit checks, and monotonic `created_at` without relying on callers having locked the
/// row beforehand (#6446). Taking it again in the same transaction is a no-op in Postgres.
///
/// `FOR NO KEY UPDATE`, not `FOR UPDATE` (#8071, ADR-0222 증보 K7): it still excludes every other
/// writer, but not the `KEY SHARE` a child `agent_run`'s foreign key takes on the item. A worker holds
/// the parent run while it inserts the child; the follower holds the item while it reaches for runs —
/// with `FOR UPDATE` here the two would wait for each other.
async fn lock_work_item_row_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
) -> DbRejectable<()> {
    let locked: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM work_item WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(work_item_id)
    .fetch_optional(&mut *conn)
    .await?;
    if locked.is_none() {
        return Ok(Err(ApiError::not_found(NOT_FOUND)));
    }
    Ok(Ok(()))
}

/// Lock the parent `work_item` row (`FOR UPDATE`) and enforce the per-work-item durable event cap
/// inside the caller's transaction so cap judgement never relies on callers holding the row lock
/// beforehand (#6446).
pub async fn enforce_durable_event_cap_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    origin: EventOrigin,
    is_intermediate: bool,
) -> DbRejectable<()> {
    if origin == EventOrigin::Agent && is_intermediate {
        return Ok(Ok(()));
    }
    if let Err(err) = lock_work_item_row_in_tx(conn, workspace_id, work_item_id).await? {
        return Ok(Err(err));
    }
    // A server line a person's edit wrote (#7264) counts on the person's side: it neither spends nor
    // is refused by the agent and server lines' share.
    let row = sqlx::query(
        "SELECT \
           count(*) AS total_durable, \
           count(*) FILTER (WHERE origin = 'human' \
                              OR (origin = 'server' AND COALESCE(code = ANY($3), false))) AS human_durable, \
           count(*) FILTER (WHERE origin <> 'human' \
                              AND NOT (origin = 'server' AND COALESCE(code = ANY($3), false))) AS non_human_durable \
         FROM work_item_event \
         WHERE workspace_id = $1 AND work_item_id = $2 \
           AND seq > COALESCE((SELECT origin_last_event_seq FROM work_item
                   WHERE workspace_id=$1 AND id=$2),0)
           AND NOT (origin = 'agent' AND is_intermediate)",
    )
    .bind(workspace_id)
    .bind(work_item_id)
    .bind(&HUMAN_EDIT_CODES[..])
    .fetch_one(&mut *conn)
    .await?;
    let counts = DurableEventCounts {
        total_durable: row.try_get("total_durable")?,
        human_durable: row.try_get("human_durable")?,
        non_human_durable: row.try_get("non_human_durable")?,
    };
    if durable_event_cap_reached(origin, is_intermediate, counts) {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_DURABLE_EVENT_LIMIT,
            DURABLE_EVENT_LIMIT_REACHED,
        )));
    }
    Ok(Ok(()))
}

/// Single write chokepoint for `work_item_event`: acquires `FOR UPDATE` on the parent `work_item`
/// row itself (#6446), enforces the durable-row cap (shared by HTTP writes and server helpers such
/// as [`record_subwork_retry_in_tx`]), inserts one row (DB trigger allocates `seq`,
/// statement-execution `clock_timestamp()` keeps `created_at` monotonic under overlapping
/// transactions), trims agent+intermediate rows past 200, and emits one thin `work_item.event`
/// frame in the same transaction (intermediate frames rate-limited to 1 per 2 s per work item).
///
/// Cross-table pagination (#6406, #6433, #6446): `work_item_event` writes serialize on `work_item`
/// `FOR UPDATE` and stamp `GREATEST(clock_timestamp(), max(created_at))`, while `agent_run_event`
/// stays lock-free (`DEFAULT now()`, migration 128). Late cross-table commits in either direction
/// (`agent_run_event` or `work_item_event`) within [`CURSOR_OVERLAP_SECONDS`] (and up to
/// [`CURSOR_OVERLAP_MAX_SEEN`] emitted keys) are caught and deduplicated by the server-side
/// overlap cursor on `GET …/events`.
async fn insert_work_item_event_in_tx(
    conn: &mut PgConnection,
    entry: InsertWorkItemEvent,
) -> DbRejectable<WorkItemEventDto> {
    if let Err(err) = lock_work_item_row_in_tx(conn, entry.workspace_id, entry.work_item_id).await?
    {
        return Ok(Err(err));
    }
    // A person's edit line is judged on the person's side of the cap (see HUMAN_EDIT_CODES).
    let cap_origin = if entry.origin == EventOrigin::Server
        && entry
            .code
            .as_deref()
            .is_some_and(|code| HUMAN_EDIT_CODES.contains(&code))
    {
        EventOrigin::Human
    } else {
        entry.origin
    };
    if let Err(err) = enforce_durable_event_cap_in_tx(
        conn,
        entry.workspace_id,
        entry.work_item_id,
        cap_origin,
        entry.is_intermediate,
    )
    .await?
    {
        return Ok(Err(err));
    }

    let should_frame: bool = if entry.is_intermediate {
        let recent_framed: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
               SELECT 1 FROM work_item_event p \
                WHERE p.workspace_id = $1 AND p.work_item_id = $2 \
                  AND p.is_intermediate = true AND p.framed = true \
                  AND p.created_at > clock_timestamp() - interval '2 seconds')",
        )
        .bind(entry.workspace_id)
        .bind(entry.work_item_id)
        .fetch_one(&mut *conn)
        .await?;
        !recent_framed
    } else {
        true
    };

    let row = sqlx::query(
        "INSERT INTO work_item_event ( \
            workspace_id, work_item_id, seq, run_id, kind, origin, is_intermediate, \
            actor_member_id, body, code, ref_approval_id, ref_link_id, ref_message_id, \
            supersedes_seq, retry_info, framed, created_at \
         ) \
         VALUES ( \
            $1, $2, 1, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, \
            GREATEST( \
                clock_timestamp(), \
                COALESCE( \
                    (SELECT max(e.created_at) \
                       FROM work_item_event e \
                      WHERE e.workspace_id = $1 AND e.work_item_id = $2), \
                    '-infinity'::timestamptz \
                ) \
            ) \
         ) \
         RETURNING seq, created_at",
    )
    .bind(entry.workspace_id)
    .bind(entry.work_item_id)
    .bind(entry.run_id)
    .bind(entry.kind.as_str())
    .bind(entry.origin.as_str())
    .bind(entry.is_intermediate)
    .bind(entry.actor_member_id)
    .bind(&entry.body)
    .bind(&entry.code)
    .bind(entry.ref_approval_id)
    .bind(entry.ref_link_id)
    .bind(entry.ref_message_id)
    .bind(entry.supersedes_seq)
    .bind(&entry.retry_info)
    .bind(should_frame)
    .fetch_one(&mut *conn)
    .await?;

    let seq: i64 = row.try_get("seq")?;
    let created_at: DateTime<Utc> = row.try_get("created_at")?;

    if entry.origin == EventOrigin::Agent && entry.is_intermediate {
        sqlx::query("SELECT work_item_event_trim($1, $2)")
            .bind(entry.workspace_id)
            .bind(entry.work_item_id)
            .execute(&mut *conn)
            .await?;
    }

    // The owner is read here, not passed in: no caller can send a floored item to the whole room, or an
    // item of a project to any.
    let owner = if should_frame {
        item_owner_in_tx(conn, entry.workspace_id, entry.work_item_id).await?
    } else {
        None
    };
    if let Some(ItemOwner::Channel {
        home_channel_id,
        title_message_seq,
    }) = owner
    {
        emit_work_item_event_frame_in_tx(
            conn,
            WorkItemEventFrame {
                workspace_id: entry.workspace_id,
                home_channel_id,
                work_item_id: entry.work_item_id,
                work_item_number: entry.work_item_number,
                seq,
                kind: entry.kind,
                origin: entry.origin,
                is_intermediate: entry.is_intermediate,
                created_at,
                title_message_seq,
            },
        )
        .await?;
    }

    let retry = parse_retry_dto(entry.retry_info);
    Ok(Ok(WorkItemEventDto {
        source: "work_item".to_string(),
        seq: Some(seq),
        run_id: entry.run_id.map(|id| id.to_string()),
        kind: entry.kind,
        origin: entry.origin,
        is_intermediate: entry.is_intermediate,
        actor_member_id: entry.actor_member_id.map(|id| id.to_string()),
        body: entry.body,
        code: entry.code,
        run_event_kind: None,
        stage: None,
        tool: None,
        duration_ms: None,
        activity: None,
        result_origin: None,
        ref_approval_id: entry.ref_approval_id.map(|id| id.to_string()),
        ref_link_id: entry.ref_link_id.map(|id| id.to_string()),
        ref_message_id: entry.ref_message_id.map(|id| id.to_string()),
        supersedes_seq: entry.supersedes_seq,
        retry,
        created_at_ms: epoch_ms(created_at),
    }))
}

// ---------------------------------------------------------------------------
// R1 Retry line (ADR-0222 R1 — server-written `action` row with `origin = 'server'`)
// ---------------------------------------------------------------------------

/// Who initiated a sub-work retry under ADR-0222 R1.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetryTrigger {
    Auto,
    Orchestrator,
    Human,
}

impl RetryTrigger {
    pub fn as_str(self) -> &'static str {
        match self {
            RetryTrigger::Auto => "auto",
            RetryTrigger::Orchestrator => "orchestrator",
            RetryTrigger::Human => "human",
        }
    }
}

/// Server-observed facts of one sub-work retry (read from `agent_run` + `agent` in DB).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetryObservation {
    pub previous_run_id: Uuid,
    pub previous_agent_member_id: Uuid,
    pub previous_harness: Option<String>,
    pub previous_error_code: Option<String>,
    pub new_agent_member_id: Uuid,
    pub new_harness: Option<String>,
    pub trigger: RetryTrigger,
    /// Prior counted auto retries since the last human retry reset.
    pub prior_auto_count: i32,
    /// Prior counted orchestrator retries since the last human retry reset.
    pub prior_orchestrator_count: i32,
    /// Optional agent-reported model name (never counted in server-verified `changed`).
    pub reported_model: Option<String>,
}

/// Returns `true` when `error_code` is a waitable transient failure (usage/rate limit or
/// disconnect) excluded from the R1 retry count.
pub fn is_waitable_transient_reason(error_code: Option<&str>) -> bool {
    let Some(code) = error_code else {
        return false;
    };
    WAITABLE_TRANSIENT_ERROR_CODES.contains(&code)
}

/// Pure R1 judgement (ADR-0222 R1): computes server-verified `changed` (`agent` and/or `harness`
/// only — never `model`), whether this retry counts toward the cap, the running count, whether
/// the v1 display cap was exceeded, and separates any `reported_model` with `origin: Agent`.
pub fn judge_retry(obs: &RetryObservation) -> Result<WorkItemRetryDto, ApiError> {
    let mut changed = Vec::new();
    if obs.previous_agent_member_id != obs.new_agent_member_id {
        changed.push("agent".to_string());
    }
    if obs.previous_harness != obs.new_harness {
        changed.push("harness".to_string());
    }

    let transient_reason = obs
        .previous_error_code
        .as_deref()
        .filter(|code| is_waitable_transient_reason(Some(code)))
        .map(str::to_string);
    let waitable = transient_reason.is_some();

    let (counted, attempt, cap, limit_exceeded, count_reset) = match obs.trigger {
        RetryTrigger::Human => {
            // ADR-0222 R1: "사람이 다시 시키면 셈이 새로 시작한다."
            (false, 0, None, false, true)
        }
        RetryTrigger::Auto => {
            let counted = !waitable;
            let next = obs.prior_auto_count.saturating_add(i32::from(counted));
            (
                counted,
                next,
                Some(AUTO_RETRY_CAP),
                next > AUTO_RETRY_CAP,
                false,
            )
        }
        RetryTrigger::Orchestrator => {
            let counted = !waitable;
            let next = obs
                .prior_orchestrator_count
                .saturating_add(i32::from(counted));
            (
                counted,
                next,
                Some(ORCHESTRATOR_RETRY_CAP),
                next > ORCHESTRATOR_RETRY_CAP,
                false,
            )
        }
    };

    let reported_model = match obs.reported_model.as_deref() {
        Some(raw) => {
            let value = checked_text_no_cf(raw, REPORTED_MODEL_MAX_CHARS, BAD_REPORTED_MODEL)?;
            Some(WorkItemReportedModelDto {
                value,
                origin: EventOrigin::Agent,
            })
        }
        None => None,
    };

    Ok(WorkItemRetryDto {
        previous_run_id: Some(obs.previous_run_id.to_string()),
        trigger: obs.trigger.as_str().to_string(),
        changed: Some(changed),
        counted: Some(counted),
        attempt: Some(attempt),
        cap,
        limit_exceeded: Some(limit_exceeded),
        count_reset,
        transient_reason,
        reported_model,
    })
}

/// Parameters for [`record_subwork_retry_in_tx`] — server transition helper only (never an open
/// client payload that accepts `origin`).
#[derive(Debug, Clone)]
pub struct RecordSubworkRetryInput {
    pub workspace_id: Uuid,
    pub work_item_id: Uuid,
    pub previous_run_id: Uuid,
    pub new_run_id: Uuid,
    pub trigger: RetryTrigger,
    pub actor_member_id: Option<Uuid>,
    pub reported_model: Option<String>,
}

/// Record one R1 sub-work retry line (`kind = 'action'`, `origin = 'server'`,
/// `is_intermediate = false`, `code = 'subwork_retried'`) in the caller's tenant transaction.
///
/// Server code reads both `agent_run` rows + their `agent.subscription_harness` and prior retry
/// events directly from Postgres so callers cannot forge `changed` or `counted`. v1 records even
/// past the R1 retry cap (`limitExceeded = true`) without blocking (ADR-0222 R1), while enforcing
/// the same per-work-item durable event cap (`409 work_item_event_limit_reached`, 0 rows, 0
/// realtime frames) via [`insert_work_item_event_in_tx`] (#6433).
pub async fn record_subwork_retry_in_tx(
    conn: &mut PgConnection,
    input: RecordSubworkRetryInput,
) -> DbRejectable<WorkItemEventDto> {
    if input.previous_run_id == input.new_run_id {
        return Ok(Err(ApiError::bad_request(
            "new_run_id must differ from previous_run_id",
        )));
    }
    let item_row = sqlx::query(
        "SELECT number FROM work_item \
          WHERE workspace_id = $1 AND id = $2 \
            FOR NO KEY UPDATE",
    )
    .bind(input.workspace_id)
    .bind(input.work_item_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(item_row) = item_row else {
        return Ok(Err(ApiError::not_found(NOT_FOUND)));
    };
    let work_item_number: i64 = item_row.try_get("number")?;

    const LOAD_RUN_SQL: &str =
        "SELECT r.agent_member_id, a.subscription_harness, r.error->>'code' AS error_code \
           FROM agent_run r \
           LEFT JOIN agent a \
             ON a.workspace_id = r.workspace_id AND a.member_id = r.agent_member_id \
          WHERE r.workspace_id = $1 AND r.work_item_id = $2 AND r.id = $3";
    let prev = sqlx::query(LOAD_RUN_SQL)
        .bind(input.workspace_id)
        .bind(input.work_item_id)
        .bind(input.previous_run_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(prev) = prev else {
        return Ok(Err(ApiError::bad_request(
            "previous_run_id must belong to this work item",
        )));
    };
    let next = sqlx::query(LOAD_RUN_SQL)
        .bind(input.workspace_id)
        .bind(input.work_item_id)
        .bind(input.new_run_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(next) = next else {
        return Ok(Err(ApiError::bad_request(
            "new_run_id must belong to this work item",
        )));
    };

    // Count prior counted retries since the most recent human reset on this work item.
    let prior_rows = sqlx::query(
        "SELECT e.retry_info->>'trigger' AS trigger, \
                COALESCE((e.retry_info->>'counted')::boolean, false) AS counted, \
                COALESCE((e.retry_info->>'countReset')::boolean, false) AS count_reset \
           FROM work_item_event e \
          WHERE e.workspace_id = $1 \
            AND e.work_item_id = $2 \
            AND e.code = $3 \
            AND e.retry_info IS NOT NULL \
          ORDER BY e.seq ASC",
    )
    .bind(input.workspace_id)
    .bind(input.work_item_id)
    .bind(CODE_SUBWORK_RETRIED)
    .fetch_all(&mut *conn)
    .await?;

    let mut prior_auto_count: i32 = 0;
    let mut prior_orchestrator_count: i32 = 0;
    for row in &prior_rows {
        let reset: bool = row.try_get("count_reset")?;
        if reset {
            prior_auto_count = 0;
            prior_orchestrator_count = 0;
            continue;
        }
        let counted: bool = row.try_get("counted")?;
        if !counted {
            continue;
        }
        let trig: Option<String> = row.try_get("trigger")?;
        match trig.as_deref() {
            Some("auto") => prior_auto_count = prior_auto_count.saturating_add(1),
            Some("orchestrator") => {
                prior_orchestrator_count = prior_orchestrator_count.saturating_add(1);
            }
            _ => {}
        }
    }

    let obs = RetryObservation {
        previous_run_id: input.previous_run_id,
        previous_agent_member_id: prev.try_get("agent_member_id")?,
        previous_harness: prev.try_get("subscription_harness")?,
        previous_error_code: prev.try_get("error_code")?,
        new_agent_member_id: next.try_get("agent_member_id")?,
        new_harness: next.try_get("subscription_harness")?,
        trigger: input.trigger,
        prior_auto_count,
        prior_orchestrator_count,
        reported_model: input.reported_model,
    };
    let retry_dto = match judge_retry(&obs) {
        Ok(dto) => dto,
        Err(err) => return Ok(Err(err)),
    };
    let retry_json = serde_json::to_value(&retry_dto).expect("WorkItemRetryDto serializes");

    insert_work_item_event_in_tx(
        conn,
        InsertWorkItemEvent {
            workspace_id: input.workspace_id,
            work_item_id: input.work_item_id,
            work_item_number,
            run_id: Some(input.new_run_id),
            kind: WorkItemEventKind::Action,
            origin: EventOrigin::Server,
            is_intermediate: false,
            actor_member_id: input.actor_member_id,
            body: None,
            code: Some(CODE_SUBWORK_RETRIED.to_string()),
            ref_approval_id: None,
            ref_link_id: None,
            ref_message_id: None,
            supersedes_seq: None,
            retry_info: Some(retry_json),
        },
    )
    .await
}

/// #7263 (ADR-0222 증보 2026-12-14 H2): one server-written `action` row (`origin = 'server'`, no
/// body) for a fact the server itself made — a participant added or removed. `actor_member_id`
/// is the person who did it; `run_id` and `ref_message_id` point at the run and the call message
/// an added agent was woken by. Goes through [`insert_work_item_event_in_tx`], so it takes the
/// item lock, counts against the durable cap and emits the same thin `work_item.event` frame.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn record_server_action_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
    actor_member_id: Uuid,
    code: &'static str,
    run_id: Option<Uuid>,
    ref_message_id: Option<Uuid>,
) -> DbRejectable<WorkItemEventDto> {
    insert_work_item_event_in_tx(
        conn,
        InsertWorkItemEvent {
            workspace_id,
            work_item_id,
            work_item_number,
            run_id,
            kind: WorkItemEventKind::Action,
            origin: EventOrigin::Server,
            is_intermediate: false,
            actor_member_id: Some(actor_member_id),
            body: None,
            code: Some(code.to_string()),
            ref_approval_id: None,
            ref_link_id: None,
            ref_message_id,
            supersedes_seq: None,
            retry_info: None,
        },
    )
    .await
}

/// The three lines the server writes when it moves an item after its runs (#8071, ADR-0222 증보 K3).
pub const CODE_RUN_IN_PROGRESS: &str = "work_item_run_in_progress";
pub const CODE_RUN_DONE: &str = "work_item_run_done";
pub const CODE_RUN_CANCELLED: &str = "work_item_run_cancelled";

/// One `origin = 'server'` `action` line for a state the server moved, with no actor: nobody did it.
/// A full log skips the line and only the line (ADR-0222 증보 K3) — calling the agent again and again
/// must not be a way to stop an item from being followed.
pub(crate) async fn record_run_follow_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
    code: &'static str,
    run_id: Option<Uuid>,
) -> Result<(), DbError> {
    let line = insert_work_item_event_in_tx(
        conn,
        InsertWorkItemEvent {
            workspace_id,
            work_item_id,
            work_item_number,
            run_id,
            kind: WorkItemEventKind::Action,
            origin: EventOrigin::Server,
            is_intermediate: false,
            actor_member_id: None,
            body: None,
            code: Some(code.to_string()),
            ref_approval_id: None,
            ref_link_id: None,
            ref_message_id: None,
            supersedes_seq: None,
            retry_info: None,
        },
    )
    .await?;
    match line {
        Ok(_) => Ok(()),
        Err(refusal) if refusal.code == Some(CODE_DURABLE_EVENT_LIMIT) => Ok(()),
        // The caller holds the item's row, so nothing else can be refused here.
        Err(refusal) => Err(DbError::from(sqlx::Error::Protocol(format!(
            "work item follow line refused: {}",
            refusal.message
        )))),
    }
}

/// The codes of the server lines a person's edit writes (`PATCH …/work-items/{number}`, #7264). The
/// durable cap counts them with the person's lines, not with the agent and server lines' share, so a
/// person moving an item back and forth cannot use up the agents' room and a busy agent cannot stop a
/// person's edit (#7264 security review r1 M1). Only [`record_work_item_field_change_in_tx`] writes them.
pub const HUMAN_EDIT_CODES: [&str; 7] = [
    "work_item_title_changed",
    "work_item_description_changed",
    "work_item_due_date_changed",
    "work_item_priority_changed",
    "work_item_milestone_changed",
    "work_item_status_planned",
    "work_item_status_in_progress",
];

/// One server line per field a person changed on `PATCH …/work-items/{number}` (#7264, ADR-0222
/// 증보 H7): `kind = 'action'`, `origin = 'server'`, the caller as actor and a fixed code naming the
/// field — never the new text (a description body is not copied into the log). Origin is this code
/// path's, never the request's. Goes through [`insert_work_item_event_in_tx`] (cap, lock, thin frame).
pub(crate) async fn record_work_item_field_change_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
    actor_member_id: Uuid,
    code: &'static str,
) -> DbRejectable<WorkItemEventDto> {
    debug_assert!(
        HUMAN_EDIT_CODES.contains(&code),
        "{code} is not an edit code"
    );
    insert_work_item_event_in_tx(
        conn,
        InsertWorkItemEvent {
            workspace_id,
            work_item_id,
            work_item_number,
            run_id: None,
            kind: WorkItemEventKind::Action,
            origin: EventOrigin::Server,
            is_intermediate: false,
            actor_member_id: Some(actor_member_id),
            body: None,
            code: Some(code.to_string()),
            ref_approval_id: None,
            ref_link_id: None,
            ref_message_id: None,
            supersedes_seq: None,
            retry_info: None,
        },
    )
    .await
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

/// `GET /v1/workspaces/{ws}/work-items/{number}/events?cursor=&limit=` — merged chronological
/// timeline of `work_item_event` (N) + linked runs' `agent_run_event` (M, mapped per ADR-0222 D3).
/// Person's full app session only; visibility is identical to `GET /work-items/{number}`.
pub async fn list_events(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
    query: Result<Query<WorkItemEventListQuery>, QueryRejection>,
) -> Result<Json<WorkItemEventListResponse>, ApiError> {
    person_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let Query(query) = query.map_err(|_| ApiError::bad_request("invalid query"))?;
    let limit = match query.limit.as_deref() {
        None => DEFAULT_PAGE,
        Some(raw) => raw
            .parse::<i64>()
            .ok()
            .filter(|n| (1..=MAX_PAGE).contains(n))
            .ok_or_else(|| ApiError::bad_request("limit must be 1...100"))?,
    };
    let cursor = query
        .cursor
        .as_deref()
        .map(|raw| decode_events_cursor(raw, workspace_id, &state.jwt_secret))
        .transpose()?;
    let viewer = principal.member_id;
    let secret = state.jwt_secret.clone();
    let reach = Reach::App {
        projects: state.projects_enabled,
    };

    let response = settle_db(
        "work_item_events.list",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                list_events_in_tx(
                    conn,
                    workspace_id,
                    reach,
                    viewer,
                    number,
                    cursor,
                    limit,
                    &secret,
                )
                .await
            })
        })
        .await,
    )?;

    Ok(Json(response))
}

// $1은 공간, $2는 업무, $3은 읽는 사람이에요. 쪽을 나누기 전에 보이는 줄만 세요.
// 옮기지 않은 업무는 원래 순번과 참조를 그대로 써요.
fn event_numbers_sql() -> String {
    let run = reads_run_sql("$3");
    let approval = reads_approval_sql("$3");
    let reference = reads_message_sql("$3", "w.origin_channel_id", "e.ref_message_id");
    let channel = super::project_news::ELIGIBLE_CHANNEL;
    let standing = momo_auth::project_seat::STANDING_SQL;
    format!("numbered AS (
        SELECT e.*, w.origin_last_event_seq AS boundary,
            CASE WHEN w.transferred_at IS NULL THEN e.seq
                 ELSE row_number() OVER (ORDER BY e.seq) END AS shown
        FROM work_item_event e JOIN work_item w ON w.workspace_id=e.workspace_id AND w.id=e.work_item_id
        WHERE e.workspace_id=$1 AND e.work_item_id=$2 AND (w.transferred_at IS NULL OR (
            (e.seq>w.origin_last_event_seq OR EXISTS (
                SELECT 1 FROM channel c JOIN membership ms ON ms.workspace_id=c.workspace_id AND ms.channel_id=c.id
                WHERE c.workspace_id=$1 AND c.id=w.origin_channel_id AND {channel}
                  AND ms.member_id=$3 AND ms.left_at IS NULL AND ms.role<>'guest'
                  AND EXISTS (SELECT 1 FROM member m JOIN workspace_membership wm
                        ON wm.workspace_id=m.workspace_id AND wm.member_id=m.id
                        WHERE m.workspace_id=$1 AND m.id=$3 AND m.kind='human' AND {standing})
                  AND (ms.history_from_seq IS NULL OR w.origin_title_message_seq IS NULL
                       OR w.origin_title_message_seq>=ms.history_from_seq)
                  AND (e.ref_message_id IS NULL OR {reference})))
            AND (e.run_id IS NULL OR EXISTS (SELECT 1 FROM agent_run r WHERE r.workspace_id=$1 AND r.id=e.run_id AND {run}))
            AND (e.ref_approval_id IS NULL OR EXISTS (SELECT 1 FROM approval a WHERE a.workspace_id=$1 AND a.id=e.ref_approval_id AND {approval}))
        )) )")
}

fn readable_run_event_sql() -> String {
    let run = reads_run_sql("$3");
    let approval = reads_approval_sql("$3");
    // 채널 업무에서 가린 승인은 예전처럼 본문 없이 남겨요. 옮긴 뒤에는 쪽을 나누기 전에 빼요.
    format!(
        "EXISTS (SELECT 1 FROM work_item w WHERE w.workspace_id=$1 AND w.id=$2
            AND (w.transferred_at IS NULL OR ({run} AND (re.approval_id IS NULL
                OR EXISTS (SELECT 1 FROM approval a
                    WHERE a.workspace_id=$1 AND a.id=re.approval_id AND {approval})))))"
    )
}

#[allow(clippy::too_many_arguments)]
async fn list_events_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reach: Reach<'_>,
    viewer: Uuid,
    number: i64,
    cursor: Option<EventsCursor>,
    limit: i64,
    secret: &str,
) -> DbRejectable<WorkItemEventListResponse> {
    let Some(item) = visible_item_in_tx(conn, workspace_id, reach, viewer, number).await? else {
        return Ok(Err(ApiError::not_found(NOT_FOUND)));
    };
    let work_item_id = item.0;

    if let Some(c) = cursor.as_ref() {
        if c.work_item_id != work_item_id {
            return Ok(Err(ApiError::bad_request(BAD_CURSOR)));
        }
    }

    let (floor_ts, floor_rank, floor_source_id, floor_seq, fetch_limit) = match cursor.as_ref() {
        Some(c) => (
            c.floor.created_at(),
            Some(c.floor.source_rank),
            Some(c.floor.source_id),
            Some(c.floor.source_seq),
            limit + (c.seen.len() as i64) + 1,
        ),
        None => (None, None, None, None, limit + 1),
    };

    let numbered = event_numbers_sql();
    let readable = readable_run_event_sql();
    let sql = format!("WITH {numbered}, merged AS ( \
          SELECT \
            0::smallint       AS source_rank, \
            e.work_item_id    AS source_id, \
            e.shown           AS source_seq, \
            e.created_at      AS created_at, \
            e.run_id          AS run_id, \
            e.kind            AS raw_kind, \
            e.origin          AS raw_origin, \
            e.is_intermediate AS raw_intermediate, \
            e.actor_member_id AS actor_member_id, \
            e.body            AS body, \
            e.code            AS code, \
            e.ref_approval_id AS ref_approval_id, \
            e.ref_link_id     AS ref_link_id, \
            m.id              AS ref_message_id, \
            CASE WHEN e.boundary IS NULL THEN e.supersedes_seq
                 ELSE (SELECT n.shown FROM numbered n WHERE n.seq=e.supersedes_seq AND n.seq>e.boundary)
            END AS supersedes_seq, \
            e.retry_info      AS retry_info, \
            NULL::text        AS stage, \
            NULL::text        AS tool, \
            NULL::integer     AS duration_ms, \
            NULL::text        AS activity_id, \
            NULL::text        AS activity_kind, \
            NULL::text        AS activity_label, \
            NULL::text        AS activity_status, \
            NULL::integer     AS activity_n, \
            NULL::timestamptz AS activity_started_at \
          FROM numbered e \
          LEFT JOIN message m \
            ON m.workspace_id = e.workspace_id \
           AND m.id = e.ref_message_id \
           AND m.deleted_at IS NULL \
          WHERE e.workspace_id = $1 \
            AND e.work_item_id = $2 \
          UNION ALL \
          SELECT \
            1::smallint       AS source_rank, \
            re.run_id         AS source_id, \
            re.seq            AS source_seq, \
            re.created_at     AS created_at, \
            re.run_id         AS run_id, \
            re.kind           AS raw_kind, \
            NULL::text        AS raw_origin, \
            NULL::boolean     AS raw_intermediate, \
            re.actor_member_id AS actor_member_id, \
            NULL::text        AS body, \
            re.code           AS code, \
            re.approval_id    AS ref_approval_id, \
            NULL::uuid        AS ref_link_id, \
            NULL::uuid        AS ref_message_id, \
            NULL::bigint      AS supersedes_seq, \
            NULL::jsonb       AS retry_info, \
            re.stage          AS stage, \
            re.tool           AS tool, \
            re.duration_ms    AS duration_ms, \
            re.activity_id    AS activity_id, \
            re.activity_kind  AS activity_kind, \
            re.label          AS activity_label, \
            re.activity_status AS activity_status, \
            re.activity_n     AS activity_n, \
            re.activity_started_at AS activity_started_at \
          FROM agent_run r \
          JOIN membership rm \
            ON rm.workspace_id = r.workspace_id \
           AND rm.channel_id = r.channel_id \
           AND rm.member_id = $3 \
           AND rm.left_at IS NULL \
          JOIN agent_run_event re \
            ON re.workspace_id = r.workspace_id \
           AND re.run_id = r.id \
          WHERE r.workspace_id = $1 \
            AND r.work_item_id = $2 \
            AND (r.finished_at IS NULL \
                 OR r.finished_at >= clock_timestamp() - make_interval(days => $4)) \
            AND {readable} AND re.kind <> 'plan' \
        ) \
        SELECT * \
          FROM merged \
         WHERE ( \
           $5::timestamptz IS NULL \
           OR (created_at, source_rank, source_id, source_seq) > ($5, $6, $7, $8) \
         ) \
         ORDER BY created_at ASC, source_rank ASC, source_id ASC, source_seq ASC \
         LIMIT $9");

    let fetched = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(work_item_id)
        .bind(viewer)
        .bind(RUN_EVENT_RETENTION_DAYS)
        .bind(floor_ts)
        .bind(floor_rank)
        .bind(floor_source_id)
        .bind(floor_seq)
        .bind(fetch_limit)
        .fetch_all(&mut *conn)
        .await?;

    let mut raw_rows: Vec<RawMergedRow> = Vec::with_capacity(fetched.len());
    for row in &fetched {
        raw_rows.push(RawMergedRow {
            source_rank: row.try_get("source_rank")?,
            source_id: row.try_get("source_id")?,
            source_seq: row.try_get("source_seq")?,
            created_at: row.try_get("created_at")?,
            run_id: row.try_get("run_id")?,
            raw_kind: row.try_get("raw_kind")?,
            raw_origin: row.try_get("raw_origin")?,
            raw_intermediate: row.try_get("raw_intermediate")?,
            actor_member_id: row.try_get("actor_member_id")?,
            body: row.try_get("body")?,
            code: row.try_get("code")?,
            ref_approval_id: row.try_get("ref_approval_id")?,
            ref_link_id: row.try_get("ref_link_id")?,
            ref_message_id: row.try_get("ref_message_id")?,
            supersedes_seq: row.try_get("supersedes_seq")?,
            retry_info: row.try_get("retry_info")?,
            stage: row.try_get("stage")?,
            tool: row.try_get("tool")?,
            duration_ms: row.try_get("duration_ms")?,
            activity_id: row.try_get("activity_id")?,
            activity_kind: row.try_get("activity_kind")?,
            activity_label: row.try_get("activity_label")?,
            activity_status: row.try_get("activity_status")?,
            activity_n: row.try_get("activity_n")?,
            activity_started_at: row.try_get("activity_started_at")?,
        });
    }

    let prev_seen = cursor.as_ref().map(|c| c.seen.as_slice()).unwrap_or(&[]);
    let (mut raw_rows, more) = filter_overlap_rows(
        raw_rows,
        prev_seen,
        limit as usize,
        EventTuple::from_raw_row,
    );

    // Apply #5007 approval redaction and #6406/#6433 unseen-run redaction before D3 mapping.
    let named_approvals: Vec<Uuid> = raw_rows
        .iter()
        .filter_map(|r| r.ref_approval_id)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let named_runs: Vec<Uuid> = raw_rows
        .iter()
        .flat_map(|r| {
            r.run_id
                .into_iter()
                .chain(retry_previous_run_id(r.retry_info.as_ref()))
        })
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let has_retry_rows = raw_rows.iter().any(|r| r.retry_info.is_some());
    if !named_approvals.is_empty() || !named_runs.is_empty() || has_retry_rows {
        let approval_channels = if named_approvals.is_empty() {
            HashMap::new()
        } else {
            sqlx::query_as::<_, (Uuid, Uuid)>(&format!(
                "SELECT a.id,a.channel_id FROM approval a
                 JOIN work_item w ON w.workspace_id=a.workspace_id AND w.id=$4
                 WHERE a.workspace_id=$1 AND a.id=ANY($2) AND (w.transferred_at IS NULL OR {})",
                reads_approval_sql("$3")
            ))
            .bind(workspace_id)
            .bind(&named_approvals)
            .bind(viewer)
            .bind(work_item_id)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .collect()
        };
        let run_channels = if named_runs.is_empty() {
            HashMap::new()
        } else {
            run_channels_in_tx(conn, workspace_id, &named_runs, work_item_id, viewer).await?
        };
        let channels: Vec<Uuid> = approval_channels
            .values()
            .chain(run_channels.values())
            .copied()
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let visible = if channels.is_empty() {
            HashSet::new()
        } else {
            visible_channels_in_tx(conn, workspace_id, viewer, &channels).await?
        };
        if !named_approvals.is_empty() {
            redact_merged_approvals(&mut raw_rows, &approval_channels, &visible);
        }
        if !named_runs.is_empty() || has_retry_rows {
            redact_unseen_runs(&mut raw_rows, &run_channels, &visible);
        }
    }

    let emitted_keys: Vec<EventTuple> = raw_rows.iter().map(EventTuple::from_raw_row).collect();
    if let Some(prev_cursor) = cursor.as_ref() {
        let (caught, max_lag_ms) = count_late_commits(prev_cursor.high_water, &emitted_keys);
        record_late_commits_caught(caught, max_lag_ms);
    }
    let next_cursor = if more {
        match advance_overlap_cursor(
            workspace_id,
            work_item_id,
            cursor.as_ref(),
            &emitted_keys,
            CURSOR_OVERLAP_MICROS,
            CURSOR_OVERLAP_MAX_SEEN,
        ) {
            Some(next) => match encode_events_cursor(&next, secret) {
                Ok(token) => Some(token),
                Err(err) => return Ok(Err(err)),
            },
            None => None,
        }
    } else {
        None
    };

    let events: Vec<WorkItemEventDto> = raw_rows
        .into_iter()
        .filter_map(project_merged_row)
        .collect();

    // Load newest `plan` per linked visible non-expired run (ADR-0222 D3: plan is a sub-work slot,
    // origin = agent, never a timeline row).
    let plan_rows = sqlx::query(&format!(
        "SELECT DISTINCT ON (re.run_id) \
                re.run_id, re.plan, re.created_at \
           FROM agent_run r \
           JOIN membership rm \
             ON rm.workspace_id = r.workspace_id \
            AND rm.channel_id = r.channel_id \
            AND rm.member_id = $3 \
            AND rm.left_at IS NULL \
           JOIN agent_run_event re \
             ON re.workspace_id = r.workspace_id \
            AND re.run_id = r.id \
          WHERE r.workspace_id = $1 \
            AND r.work_item_id = $2 \
            AND (r.finished_at IS NULL \
                 OR r.finished_at >= clock_timestamp() - make_interval(days => $4)) \
            AND {readable} AND re.kind = 'plan' \
          ORDER BY re.run_id, re.seq DESC"
    ))
    .bind(workspace_id)
    .bind(work_item_id)
    .bind(viewer)
    .bind(RUN_EVENT_RETENTION_DAYS)
    .fetch_all(&mut *conn)
    .await?;

    let mut subwork_plans = Vec::with_capacity(plan_rows.len());
    for row in &plan_rows {
        let run_id: Uuid = row.try_get("run_id")?;
        let stored: Value = row.try_get("plan")?;
        let created_at: DateTime<Utc> = row.try_get("created_at")?;
        let steps = stored
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        Some(AgentRunPlanStepDto {
                            text: item.get("text")?.as_str()?.to_string(),
                            status: item.get("status")?.as_str()?.to_string(),
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        subwork_plans.push(WorkItemSubworkPlanDto {
            run_id: run_id.to_string(),
            origin: EventOrigin::Agent,
            steps,
            updated_at_ms: epoch_ms(created_at),
        });
    }

    let tool_reports = match cursor {
        None => own_tool_reports_in_tx(conn, workspace_id, work_item_id, viewer).await?,
        Some(_) => None,
    };

    Ok(Ok(WorkItemEventListResponse {
        events,
        subwork_plans,
        tool_reports,
        next_cursor,
    }))
}

/// `POST /v1/workspaces/{ws}/work-items/{number}/events` → 201 `{event}`.
///
/// * Person's full app session → `origin = 'human'` (`kind = 'prompt'`, non-guest home-channel member).
/// * Agent bearer → `origin = 'agent'` (`kind != 'prompt'`, home-channel member who is `doer` or
///   holds a live lease on a linked run).
/// * Closed request body: any `origin` or `actorMemberId` field is rejected 400 before DB.
pub async fn append_event(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
    body: Result<Json<CreateWorkItemEventRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<WorkItemEventResponse>), ApiError> {
    // Layer-2 auth before touching body or DB.
    let caller_is_agent = match principal.kind {
        PrincipalKind::Human => {
            if full.is_none() {
                return Err(ApiError::forbidden(HUMAN_ONLY));
            }
            false
        }
        PrincipalKind::Agent => true,
        PrincipalKind::WorkHost => return Err(ApiError::forbidden(HUMAN_ONLY)),
    };
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;

    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_EVENT_BODY_JSON))?;
    let kind = WorkItemEventKind::parse(&request.kind).ok_or_else(|| {
        ApiError::bad_request(
            "kind must be prompt, thought, action, elicitation, response or error",
        )
    })?;

    // Origin is strictly determined by the authenticated principal's route path — never by input.
    let (origin, is_intermediate, validated_body) = if caller_is_agent {
        if kind == WorkItemEventKind::Prompt {
            return Err(ApiError::forbidden(AGENT_PROMPT_FORBIDDEN));
        }
        let is_intermediate = match kind {
            WorkItemEventKind::Thought => {
                if request.is_intermediate == Some(false) {
                    return Err(ApiError::bad_request("thought events must be intermediate"));
                }
                if request.body.is_some() {
                    return Err(ApiError::bad_request(
                        "thought events cannot carry body text (ADR-0200 7-4)",
                    ));
                }
                true
            }
            WorkItemEventKind::Elicitation
            | WorkItemEventKind::Response
            | WorkItemEventKind::Error => {
                if request.is_intermediate == Some(true) {
                    return Err(ApiError::bad_request(
                        "elicitation, response and error events cannot be intermediate",
                    ));
                }
                false
            }
            WorkItemEventKind::Action => request.is_intermediate.unwrap_or(true),
            WorkItemEventKind::Prompt => unreachable!("refused above"),
        };
        let validated_body = request
            .body
            .as_deref()
            .map(|raw| checked_text_no_cf(raw, EVENT_BODY_MAX_CHARS, BAD_EVENT_TEXT))
            .transpose()?;
        (EventOrigin::Agent, is_intermediate, validated_body)
    } else {
        // Human path: ADR-0222 D3 "사람의 말은 사람만 만든다".
        if kind != WorkItemEventKind::Prompt {
            return Err(ApiError::bad_request(
                "human event writes only accept kind 'prompt'",
            ));
        }
        if request.is_intermediate == Some(true) {
            return Err(ApiError::bad_request(
                "prompt events cannot be intermediate",
            ));
        }
        let raw_body = request
            .body
            .as_deref()
            .ok_or_else(|| ApiError::bad_request(BAD_EVENT_TEXT))?;
        let validated_body = checked_text_no_cf(raw_body, EVENT_BODY_MAX_CHARS, BAD_EVENT_TEXT)?;
        (EventOrigin::Human, false, Some(validated_body))
    };

    let run_id = request
        .run_id
        .as_deref()
        .map(|raw| Uuid::parse_str(raw).map_err(|_| ApiError::bad_request(INVALID_RUN_ID)))
        .transpose()?;
    let ref_message_id = request
        .ref_message_id
        .as_deref()
        .map(|raw| Uuid::parse_str(raw).map_err(|_| ApiError::bad_request(INVALID_REF_MESSAGE)))
        .transpose()?;
    if let Some(seq) = request.supersedes_seq {
        if seq < 1 {
            return Err(ApiError::bad_request(INVALID_SUPERSEDES_SEQ));
        }
    }
    let supersedes_seq = request.supersedes_seq;
    let caller = principal.member_id;
    let projects = state.projects_enabled;

    let event = settle_append_event_db(
        "work_item_events.append",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                append_event_in_tx(
                    conn,
                    workspace_id,
                    projects,
                    caller,
                    caller_is_agent,
                    number,
                    kind,
                    origin,
                    is_intermediate,
                    validated_body,
                    run_id,
                    ref_message_id,
                    supersedes_seq,
                )
                .await
            })
        })
        .await,
    )?;

    Ok((StatusCode::CREATED, Json(WorkItemEventResponse { event })))
}

/// Map retryable Postgres lock-contention / timeout / cancellation SQLSTATEs raised inside
/// `append_event_in_tx` (`55P03` lock wait timeout on any lock, `40P01` deadlock detected,
/// `57014` statement timeout or query canceled) to closed, retryable `409 Conflict` responses
/// carrying `Retry-After` (#6463, #6482). The enclosing tenant transaction rolled back whole
/// (0 rows written, 0 realtime frames); every other DB failure stays an opaque 500 via
/// [`settle_db`].
///
/// `40P01` reuses [`CODE_WORK_ITEM_EVENT_LOCK_TIMEOUT`] without adding a new error code and emits
/// a warning carrying the raw SQLSTATE so lock-order regressions stay observable.
fn map_write_timeout_db_error(context: &str, error: &DbError) -> Option<ApiError> {
    let DbError::Sqlx(sqlx::Error::Database(db)) = error else {
        return None;
    };
    match db.code().as_deref()? {
        sqlstate @ (SQLSTATE_LOCK_NOT_AVAILABLE | SQLSTATE_DEADLOCK_DETECTED) => {
            let reason = if sqlstate == SQLSTATE_DEADLOCK_DETECTED {
                "deadlock_detected"
            } else {
                "lock_timeout"
            };
            tracing::warn!(
                context,
                sqlstate,
                code = CODE_WORK_ITEM_EVENT_LOCK_TIMEOUT,
                reason,
                "work item event write lost a lock race; answering retryable 409"
            );
            Some(
                ApiError::coded(
                    StatusCode::CONFLICT,
                    CODE_WORK_ITEM_EVENT_LOCK_TIMEOUT,
                    WORK_ITEM_EVENT_LOCK_TIMEOUT_MSG,
                )
                .with_retry_after(WRITE_TIMEOUT_RETRY_AFTER_SECONDS),
            )
        }
        SQLSTATE_QUERY_CANCELED => {
            tracing::warn!(
                context,
                sqlstate = SQLSTATE_QUERY_CANCELED,
                code = CODE_WORK_ITEM_EVENT_STATEMENT_TIMEOUT,
                "work item event write timed out or was canceled; answering retryable 409"
            );
            Some(
                ApiError::coded(
                    StatusCode::CONFLICT,
                    CODE_WORK_ITEM_EVENT_STATEMENT_TIMEOUT,
                    WORK_ITEM_EVENT_STATEMENT_TIMEOUT_MSG,
                )
                .with_retry_after(WRITE_TIMEOUT_RETRY_AFTER_SECONDS),
            )
        }
        _ => None,
    }
}

fn settle_append_event_db<T>(context: &str, outcome: DbRejectable<T>) -> Result<T, ApiError> {
    if let Err(ref error) = outcome {
        if let Some(mapped) = map_write_timeout_db_error(context, error) {
            return Err(mapped);
        }
    }
    settle_db(context, outcome)
}

#[allow(clippy::too_many_arguments)]
async fn append_event_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    projects: bool,
    caller: Uuid,
    caller_is_agent: bool,
    number: i64,
    kind: WorkItemEventKind,
    origin: EventOrigin,
    is_intermediate: bool,
    body: Option<String>,
    run_id: Option<Uuid>,
    ref_message_id: Option<Uuid>,
    supersedes_seq: Option<i64>,
) -> DbRejectable<WorkItemEventDto> {
    // Best-effort per-statement and lock-wait bounds for HTTP event writes (ADR-0222 증보
    // 2026-12-06, #6446 · #6463). Does not bound total transaction duration.
    sqlx::query(
        "SELECT set_config('lock_timeout', $1, true), \
                set_config('statement_timeout', $2, true)",
    )
    .bind(WRITE_TX_LOCK_TIMEOUT)
    .bind(WRITE_TX_STATEMENT_TIMEOUT)
    .execute(&mut *conn)
    .await?;

    if !caller_is_agent {
        match momo_auth::active_workspace_role(conn, workspace_id, caller).await? {
            Some(momo_auth::WorkspaceRole::Guest) => {
                return Ok(Err(ApiError::forbidden(GUEST_WRITE_FORBIDDEN)));
            }
            None => return Ok(Err(ApiError::forbidden(NOT_MEMBER_WRITE_FORBIDDEN))),
            Some(_) => {}
        }
    }

    // Lock `work_item` so concurrent writes serialize closed-state checks,
    // durable-row cap enforcement, and monotonic statement-execution `created_at` (#6406).
    let reach = if caller_is_agent {
        Reach::Agent
    } else {
        Reach::App { projects }
    };
    let item = match item_for_write_in_tx(conn, workspace_id, reach, caller, number).await? {
        Ok(item) => item,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let work_item_id = item.0;
    let work_item_number = item.1;
    let home_channel_id = item.3;
    let item_state = item.4;
    let doer_member_id = item.6;

    if caller_is_agent {
        // ADR-0222 데이터 계약 「진행 기록」: an agent writes only while it is the work item's
        // doer or holds a live lease on a run bound to this work item.
        let is_doer = doer_member_id == Some(caller);
        let has_lease = if is_doer {
            true
        } else {
            agent_holds_live_work_item_lease_in_tx(conn, workspace_id, work_item_id, caller, run_id)
                .await?
        };
        if !has_lease {
            return Ok(Err(ApiError::forbidden(AGENT_NOT_AUTHORIZED)));
        }
    }

    // ADR-0222 증보 2026-12-06 (#6406): closed work items still accept human prompt rows,
    // while agent intermediate rows are refused with a closed 409 and 0 realtime frames.
    if caller_is_agent && is_intermediate && item_state != "open" {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_WORK_ITEM_CLOSED,
            CLOSED_WORK_ITEM_INTERMEDIATE,
        )));
    }

    if let Some(rid) = run_id {
        let belongs: bool = if caller_is_agent {
            // #6406: an agent attaching `runId` must be that run's own agent and an active member
            // of its channel; another agent's run answers the exact same 400 as an unknown id.
            sqlx::query_scalar(
                "SELECT EXISTS ( \
                   SELECT 1 FROM agent_run r \
                   JOIN membership rm \
                     ON rm.workspace_id = r.workspace_id \
                    AND rm.channel_id = r.channel_id \
                    AND rm.member_id = $4 \
                    AND rm.left_at IS NULL \
                   WHERE r.workspace_id = $1 \
                     AND r.id = $2 \
                     AND r.work_item_id = $3 \
                     AND r.agent_member_id = $4)",
            )
            .bind(workspace_id)
            .bind(rid)
            .bind(work_item_id)
            .bind(caller)
            .fetch_one(&mut *conn)
            .await?
        } else {
            sqlx::query_scalar(&format!(
                "SELECT EXISTS (SELECT 1 FROM agent_run r
                   JOIN membership rm ON rm.workspace_id=r.workspace_id AND rm.channel_id=r.channel_id
                       AND rm.member_id=$4 AND rm.left_at IS NULL
                   JOIN work_item w ON w.workspace_id=r.workspace_id AND w.id=r.work_item_id
                   WHERE r.workspace_id=$1 AND r.id=$2 AND r.work_item_id=$3
                       AND (w.transferred_at IS NULL OR {}))",
                reads_run_sql("$4"),
            ))
            .bind(workspace_id)
            .bind(rid)
            .bind(work_item_id)
            .bind(caller)
            .fetch_one(&mut *conn)
            .await?
        };
        if !belongs {
            return Ok(Err(ApiError::bad_request(INVALID_RUN_ID)));
        }
    }

    if let Some(mid) = ref_message_id {
        let belongs: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
               SELECT 1 FROM message \
                WHERE workspace_id = $1 AND id = $2 AND channel_id = $3 \
                  AND deleted_at IS NULL)",
        )
        .bind(workspace_id)
        .bind(mid)
        .bind(home_channel_id)
        .fetch_one(&mut *conn)
        .await?;
        if !belongs {
            return Ok(Err(ApiError::bad_request(INVALID_REF_MESSAGE)));
        }
    }

    let supersedes_seq = if let Some(prev_seq) = supersedes_seq {
        let raw: Option<i64> = sqlx::query_scalar(&format!(
            "WITH {} SELECT seq FROM numbered WHERE shown=$4 AND seq>COALESCE(boundary,0)",
            event_numbers_sql()
        ))
        .bind(workspace_id)
        .bind(work_item_id)
        .bind(caller)
        .bind(prev_seq)
        .fetch_optional(&mut *conn)
        .await?;
        if raw.is_none() {
            return Ok(Err(ApiError::bad_request(INVALID_SUPERSEDES_SEQ)));
        }
        raw
    } else {
        None
    };

    // Durable-row cap (including human reserve, #6406/#6433) is enforced inside the single write
    // chokepoint `insert_work_item_event_in_tx` under the `work_item` row lock above.
    let mut answer = insert_work_item_event_in_tx(
        conn,
        InsertWorkItemEvent {
            workspace_id,
            work_item_id,
            work_item_number,
            run_id,
            kind,
            origin,
            is_intermediate,
            actor_member_id: Some(caller),
            body,
            code: None,
            ref_approval_id: None,
            ref_link_id: None,
            ref_message_id,
            supersedes_seq,
            retry_info: None,
        },
    )
    .await?;
    if home_channel_id.is_none() {
        if let Ok(event) = &mut answer {
            let (shown, previous): (i64, Option<i64>) = sqlx::query_as(&format!(
                "WITH {} SELECT n.shown, prev.shown FROM numbered n
                 LEFT JOIN numbered prev ON prev.seq=n.supersedes_seq WHERE n.seq=$4",
                event_numbers_sql()
            ))
            .bind(workspace_id)
            .bind(work_item_id)
            .bind(caller)
            .bind(event.seq)
            .fetch_one(&mut *conn)
            .await?;
            event.seq = Some(shown);
            event.supersedes_seq = previous;
        }
    }
    Ok(answer)
}

/// One link progress row (#7265, ADR-0222 데이터 계약 「링크」): `kind = 'action'`, durable, origin from
/// the calling path (`server` for a person, `agent` for the doer agent, `external` for the signed GitHub
/// receiver), pointing at the link. Same chokepoint, cap and thin frame as every other row.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn record_link_event_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
    origin: EventOrigin,
    actor_member_id: Uuid,
    code: &'static str,
    link_id: Uuid,
) -> DbRejectable<WorkItemEventDto> {
    insert_work_item_event_in_tx(
        conn,
        InsertWorkItemEvent {
            workspace_id,
            work_item_id,
            work_item_number,
            run_id: None,
            kind: WorkItemEventKind::Action,
            origin,
            is_intermediate: false,
            actor_member_id: Some(actor_member_id),
            body: None,
            code: Some(code.to_string()),
            ref_approval_id: None,
            ref_link_id: Some(link_id),
            ref_message_id: None,
            supersedes_seq: None,
            retry_info: None,
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ts(secs: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(secs, 123_456_000).expect("timestamp")
    }

    fn blank_raw_row(source_rank: i16) -> RawMergedRow {
        RawMergedRow {
            source_rank,
            source_id: Uuid::from_u128(0x6070_0001),
            source_seq: 1,
            created_at: ts(1_700_000_000),
            run_id: (source_rank == 1).then(|| Uuid::from_u128(0x6070_0002)),
            raw_kind: "action".to_string(),
            raw_origin: (source_rank == 0).then(|| "server".to_string()),
            raw_intermediate: (source_rank == 0).then_some(false),
            actor_member_id: Some(Uuid::from_u128(0x6070_0003)),
            body: None,
            code: None,
            ref_approval_id: None,
            ref_link_id: None,
            ref_message_id: None,
            supersedes_seq: None,
            retry_info: None,
            stage: None,
            tool: None,
            duration_ms: None,
            activity_id: None,
            activity_kind: None,
            activity_label: None,
            activity_status: None,
            activity_n: None,
            activity_started_at: None,
        }
    }

    /// ADR-0222 D3 exhaustive mapping test: all 16 `agent_run_event` kinds from migration 168.
    #[test]
    fn d3_run_ledger_mapping_covers_every_agent_run_event_kind() {
        for kind in [
            "queued",
            "claimed",
            "started",
            "paused",
            "resumed",
            "cancelled",
        ] {
            let m = map_run_event_d3(kind, None).expect(kind);
            assert_eq!(m.kind, WorkItemEventKind::Action, "{kind}");
            assert_eq!(m.origin, EventOrigin::Server, "{kind}");
            assert!(!m.is_intermediate, "{kind}");
            assert_eq!(m.result_origin, None, "{kind}");
        }
        for kind in ["stage", "activity"] {
            let m = map_run_event_d3(kind, None).expect(kind);
            assert_eq!(m.kind, WorkItemEventKind::Action, "{kind}");
            assert_eq!(m.origin, EventOrigin::Agent, "{kind}");
            assert!(m.is_intermediate, "{kind}");
        }
        for kind in ["tool_call", "doorbell_rung"] {
            let m = map_run_event_d3(kind, None).expect(kind);
            assert_eq!(m.kind, WorkItemEventKind::Action, "{kind}");
            assert_eq!(m.origin, EventOrigin::Server, "{kind}");
            assert!(m.is_intermediate, "{kind}");
        }
        let req = map_run_event_d3("approval_requested", None).unwrap();
        assert_eq!(req.kind, WorkItemEventKind::Elicitation);
        assert_eq!(req.origin, EventOrigin::Agent);
        assert!(!req.is_intermediate);

        for code in ["approved", "rejected"] {
            let dec = map_run_event_d3("approval_decided", Some(code)).unwrap();
            assert_eq!(dec.kind, WorkItemEventKind::Prompt, "{code}");
            assert_eq!(dec.origin, EventOrigin::Server, "{code}");
            assert!(!dec.is_intermediate, "{code}");
        }
        for code in [Some("expired"), Some("cancelled"), None] {
            let dec = map_run_event_d3("approval_decided", code).unwrap();
            assert_eq!(dec.kind, WorkItemEventKind::Action, "{code:?}");
            assert_eq!(dec.origin, EventOrigin::Server, "{code:?}");
            assert!(!dec.is_intermediate, "{code:?}");
        }

        let ok = map_run_event_d3("succeeded", None).unwrap();
        assert_eq!(ok.kind, WorkItemEventKind::Response);
        assert_eq!(ok.origin, EventOrigin::Server);
        assert!(!ok.is_intermediate);
        assert_eq!(ok.result_origin, Some(EventOrigin::Agent));

        for kind in ["failed", "timed_out"] {
            let err = map_run_event_d3(kind, None).expect(kind);
            assert_eq!(err.kind, WorkItemEventKind::Error, "{kind}");
            assert_eq!(err.origin, EventOrigin::Server, "{kind}");
            assert!(!err.is_intermediate, "{kind}");
        }

        // `plan` is a sub-work slot, never a timeline row; unknown kinds fail closed.
        assert_eq!(map_run_event_d3("plan", None), None);
        assert_eq!(map_run_event_d3("unknown_future_kind", None), None);
        assert_eq!(map_run_event_d3("", None), None);
    }

    /// Acceptance #5 (read contract): no value without a closed, non-empty `origin` ever reaches
    /// the serialized response — across native rows, run rows, sub-work plans, and retry models.
    #[test]
    fn read_contract_never_emits_a_value_without_origin() {
        let valid_origins = ["server", "agent", "human", "external"];

        // 1. Missing, empty, whitespace or unknown origin on a raw native row -> refused (None).
        for bad_origin in [None, Some(""), Some("   "), Some("bot"), Some("SERVER")] {
            let mut row = blank_raw_row(0);
            row.raw_origin = bad_origin.map(str::to_string);
            assert_eq!(
                project_merged_row(row),
                None,
                "origin {bad_origin:?} must not serialize"
            );
        }

        // 2. Unmapped run-event kind or unknown source_rank -> refused (None).
        let mut plan_row = blank_raw_row(1);
        plan_row.raw_kind = "plan".to_string();
        assert_eq!(project_merged_row(plan_row), None);

        let mut unknown_run_row = blank_raw_row(1);
        unknown_run_row.raw_kind = "mystery".to_string();
        assert_eq!(project_merged_row(unknown_run_row), None);

        let unknown_source = blank_raw_row(2);
        assert_eq!(project_merged_row(unknown_source), None);

        // 3. Retry row with originless/forged reportedModel or non-server `changed` -> refused.
        let mut forged_model_row = blank_raw_row(0);
        forged_model_row.retry_info = Some(json!({
            "previousRunId": Uuid::from_u128(1).to_string(),
            "trigger": "orchestrator",
            "changed": ["agent"],
            "counted": true,
            "attempt": 1,
            "cap": 6,
            "limitExceeded": false,
            "countReset": false,
            "reportedModel": { "value": "claude-sonnet", "origin": "server" }
        }));
        assert_eq!(
            project_merged_row(forged_model_row),
            None,
            "a reportedModel claiming server origin must be refused"
        );

        let mut forged_changed_row = blank_raw_row(0);
        forged_changed_row.retry_info = Some(json!({
            "previousRunId": Uuid::from_u128(1).to_string(),
            "trigger": "orchestrator",
            "changed": ["model"],
            "counted": true,
            "attempt": 1,
            "cap": 6,
            "limitExceeded": false,
            "countReset": false
        }));
        assert_eq!(
            project_merged_row(forged_changed_row),
            None,
            "model must never appear in server-verified changed"
        );

        // 4. Positive control: every projected native + run event serializes a valid `origin`,
        //    and run-sourced rows never serialize `seq`.
        for (kind, origin) in [
            ("prompt", "human"),
            ("thought", "agent"),
            ("action", "server"),
            ("elicitation", "agent"),
            ("response", "agent"),
            ("error", "external"),
        ] {
            let mut row = blank_raw_row(0);
            row.raw_kind = kind.to_string();
            row.raw_origin = Some(origin.to_string());
            let dto = project_merged_row(row).expect("valid native row");
            let wire = serde_json::to_value(&dto).unwrap();
            let wire_origin = wire["origin"].as_str().expect("origin present");
            assert!(valid_origins.contains(&wire_origin), "{wire}");
            assert_eq!(wire["seq"].as_i64(), Some(1));
        }

        for run_kind in [
            "queued",
            "claimed",
            "started",
            "paused",
            "resumed",
            "cancelled",
            "stage",
            "activity",
            "tool_call",
            "doorbell_rung",
            "approval_requested",
            "approval_decided",
            "succeeded",
            "failed",
            "timed_out",
        ] {
            let mut row = blank_raw_row(1);
            row.raw_kind = run_kind.to_string();
            row.source_seq = 987_654_321;
            let dto = project_merged_row(row).expect(run_kind);
            let wire = serde_json::to_value(&dto).unwrap();
            let wire_origin = wire["origin"].as_str().expect("origin present");
            assert!(valid_origins.contains(&wire_origin), "{run_kind}: {wire}");
            assert!(
                wire.get("seq").is_none(),
                "{run_kind}: raw agent_run_event.seq must never serialize"
            );
            if run_kind == "succeeded" {
                assert_eq!(wire["resultOrigin"].as_str(), Some("agent"));
            }
        }
    }

    /// Acceptance #5 (OpenAPI schema contract): `WorkItemEvent`, `WorkItemSubworkPlan` and
    /// `WorkItemReportedModel` in `docs/api/openapi.yaml` declare `origin` as required with closed
    /// enum values.
    #[test]
    fn openapi_declares_origin_required_on_every_work_item_event_schema() {
        let spec = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/openapi.yaml"
        ))
        .expect("read openapi.yaml");

        let section = |schema: &str| -> String {
            let header = format!("\n    {schema}:\n");
            let start = spec
                .find(&header)
                .unwrap_or_else(|| panic!("openapi.yaml missing schema {schema}"));
            let rest = &spec[start + header.len()..];
            let end = rest
                .find("\n    ")
                .filter(|&pos| {
                    // Stop at the next sibling schema header at 4-space indent (not 6+ spaces).
                    rest[pos + 5..]
                        .chars()
                        .next()
                        .is_some_and(|c| !c.is_whitespace())
                })
                .unwrap_or(rest.len());
            // Walk line-by-line to find the true next 4-space schema key.
            let mut cut = rest.len();
            let mut offset = 0;
            for line in rest.split_inclusive('\n') {
                if line.starts_with("    ")
                    && !line.starts_with("     ")
                    && line.trim_end().ends_with(':')
                {
                    cut = offset;
                    break;
                }
                offset += line.len();
            }
            let _ = end;
            rest[..cut].to_string()
        };

        let origin_enum = section("WorkItemEventOrigin");
        for token in ["- server", "- agent", "- human", "- external"] {
            assert!(
                origin_enum.contains(token),
                "WorkItemEventOrigin missing {token}"
            );
        }

        let event_schema = section("WorkItemEvent");
        assert!(
            event_schema.contains("- origin"),
            "WorkItemEvent must require origin"
        );
        assert!(
            event_schema.contains("WorkItemEventOrigin"),
            "WorkItemEvent.origin must ref WorkItemEventOrigin"
        );

        let plan_schema = section("WorkItemSubworkPlan");
        assert!(
            plan_schema.contains("- origin"),
            "WorkItemSubworkPlan must require origin"
        );
        assert!(
            plan_schema.contains("- agent"),
            "WorkItemSubworkPlan.origin must be closed to agent"
        );

        let model_schema = section("WorkItemReportedModel");
        assert!(
            model_schema.contains("- origin"),
            "WorkItemReportedModel must require origin"
        );
        assert!(
            model_schema.contains("- agent"),
            "WorkItemReportedModel.origin must be closed to agent"
        );
    }

    /// Sealed overlap cursor (`wle2.`) round-trips at microsecond precision, never leaks raw seq
    /// digits, fails closed on tamper/wrong secret/wrong workspace/invalid invariants, and stays
    /// decode-compatible with legacy `wle1.` cursors.
    #[test]
    fn sealed_cursor_hides_raw_seq_and_binds_workspace_and_item() {
        let ws = Uuid::from_u128(0x6070_000a);
        let other_ws = Uuid::from_u128(0x6070_000b);
        let item = Uuid::from_u128(0x6070_000c);
        let run = Uuid::from_u128(0x6070_000d);
        let hw = EventTuple {
            created_at_us: 1_700_000_000_123_456,
            source_rank: 1,
            source_id: run,
            source_seq: 98_765_432_109,
        };
        let floor = EventTuple {
            created_at_us: hw.created_at_us - CURSOR_OVERLAP_MICROS,
            source_rank: 0,
            source_id: Uuid::nil(),
            source_seq: 0,
        };
        let cursor = EventsCursor {
            workspace_id: ws,
            work_item_id: item,
            high_water: hw,
            floor,
            seen: vec![hw],
        };
        let encoded = encode_events_cursor(&cursor, "cursor-secret").expect("encode");
        assert!(encoded.starts_with(CURSOR_PREFIX));
        assert!(
            !encoded.contains("98765432109"),
            "raw agent_run_event.seq must never appear verbatim in the cursor"
        );
        assert_eq!(
            decode_events_cursor(&encoded, ws, "cursor-secret").unwrap(),
            cursor
        );
        assert!(decode_events_cursor(&encoded, other_ws, "cursor-secret").is_err());
        assert!(decode_events_cursor(&encoded, ws, "wrong-secret").is_err());
        let mut tampered = encoded.clone().into_bytes();
        let last = tampered.len() - 1;
        tampered[last] = if tampered[last] == b'A' { b'B' } else { b'A' };
        let tampered = String::from_utf8(tampered).unwrap();
        assert!(decode_events_cursor(&tampered, ws, "cursor-secret").is_err());

        // Invariant checks on encode: floor > high_water or unsorted seen are refused.
        let mut bad_floor = cursor.clone();
        bad_floor.floor = EventTuple {
            created_at_us: hw.created_at_us + 1,
            source_rank: 0,
            source_id: Uuid::nil(),
            source_seq: 0,
        };
        assert!(encode_events_cursor(&bad_floor, "cursor-secret").is_err());

        let mut dup_seen = cursor.clone();
        dup_seen.seen = vec![hw, hw];
        assert!(encode_events_cursor(&dup_seen, "cursor-secret").is_err());

        // Legacy `wle1.` rolling-upgrade compatibility: decodes with empty overlap (`floor = hw`).
        let mut legacy_plain = Vec::with_capacity(CURSOR_V1_PLAINTEXT_BYTES);
        legacy_plain.extend_from_slice(ws.as_bytes());
        legacy_plain.extend_from_slice(item.as_bytes());
        write_tuple(&mut legacy_plain, hw, false).unwrap();
        let legacy_sealed = seal_domain(CURSOR_DOMAIN_V1, &legacy_plain, "cursor-secret").unwrap();
        let legacy_token = format!(
            "{CURSOR_LEGACY_PREFIX}{}",
            URL_SAFE_NO_PAD.encode(legacy_sealed)
        );
        let decoded_legacy = decode_events_cursor(&legacy_token, ws, "cursor-secret").unwrap();
        assert_eq!(decoded_legacy.high_water, hw);
        assert_eq!(decoded_legacy.floor, hw);
        assert!(decoded_legacy.seen.is_empty());
        // Cross-prefix substitution (`wle2.` carrying v1 ciphertext) must fail closed.
        let swapped = legacy_token.replacen(CURSOR_LEGACY_PREFIX, CURSOR_PREFIX, 1);
        assert!(decode_events_cursor(&swapped, ws, "cursor-secret").is_err());
    }

    /// #6446 Acceptance #3 (unit): cursor string length is rejected BEFORE Base64 decoding or
    /// AEAD opening (`CURSOR_MAX_BYTES = 2993` for `wle2.`, exact `131` bytes for `wle1.`),
    /// while a full-capacity 64-seen `wle2.` cursor round-trips at the exact boundary.
    #[test]
    fn cursor_length_is_rejected_before_decoding_and_exact_max_cursor_round_trips() {
        let ws = Uuid::from_u128(0x6446_0001);
        let item = Uuid::from_u128(0x6446_0002);
        let run = Uuid::from_u128(0x6446_0003);
        let secret = "cursor-length-secret";
        let base_us = 1_730_000_000_000_000i64;

        let floor = EventTuple {
            created_at_us: base_us,
            source_rank: 0,
            source_id: Uuid::nil(),
            source_seq: 0,
        };
        let seen: Vec<EventTuple> = (1..=CURSOR_OVERLAP_MAX_SEEN as i64)
            .map(|seq| EventTuple {
                created_at_us: base_us + seq * 1_000,
                source_rank: 1,
                source_id: run,
                source_seq: seq,
            })
            .collect();
        let high_water = *seen.last().unwrap();
        let max_cursor = EventsCursor {
            workspace_id: ws,
            work_item_id: item,
            high_water,
            floor,
            seen,
        };

        // Positive control: maximum-size `wle2.` cursor (64 seen tuples) hits exact CURSOR_MAX_BYTES
        // and passes both the pre-decode length gate and full decode round-trip.
        let max_encoded = encode_events_cursor(&max_cursor, secret).expect("encode max cursor");
        assert_eq!(
            max_encoded.len(),
            CURSOR_MAX_BYTES,
            "full 64-seen wle2 cursor must equal CURSOR_MAX_BYTES"
        );
        assert!(check_cursor_wire_length(&max_encoded).is_ok());
        assert_eq!(
            decode_events_cursor(&max_encoded, ws, secret).expect("decode max cursor"),
            max_cursor
        );

        // Positive control: legacy `wle1.` cursor matches exact expected length.
        let mut legacy_plain = Vec::with_capacity(CURSOR_V1_PLAINTEXT_BYTES);
        legacy_plain.extend_from_slice(ws.as_bytes());
        legacy_plain.extend_from_slice(item.as_bytes());
        write_tuple(&mut legacy_plain, high_water, false).unwrap();
        let legacy_token = format!(
            "{CURSOR_LEGACY_PREFIX}{}",
            URL_SAFE_NO_PAD.encode(seal_domain(CURSOR_DOMAIN_V1, &legacy_plain, secret).unwrap())
        );
        assert_eq!(
            legacy_token.len(),
            CURSOR_LEGACY_PREFIX.len() + CURSOR_V1_ENCODED_LEN
        );
        assert!(check_cursor_wire_length(&legacy_token).is_ok());
        assert!(decode_events_cursor(&legacy_token, ws, secret).is_ok());

        // Negative controls: 1 byte past CURSOR_MAX_BYTES, huge 100 KB payload, and wrong-length
        // `wle1.` tokens are all rejected BEFORE Base64/AEAD decoding by `check_cursor_wire_length`.
        let over_by_one = format!("{max_encoded}A");
        assert_eq!(over_by_one.len(), CURSOR_MAX_BYTES + 1);
        assert!(check_cursor_wire_length(&over_by_one).is_err());
        assert!(decode_events_cursor(&over_by_one, ws, secret).is_err());

        let huge = format!("{CURSOR_PREFIX}{}", "A".repeat(100_000));
        assert!(check_cursor_wire_length(&huge).is_err());
        assert!(decode_events_cursor(&huge, ws, secret).is_err());

        let legacy_plus_one = format!("{legacy_token}A");
        assert!(check_cursor_wire_length(&legacy_plus_one).is_err());
        assert!(decode_events_cursor(&legacy_plus_one, ws, secret).is_err());
        let legacy_minus_one = &legacy_token[..legacy_token.len() - 1];
        assert!(check_cursor_wire_length(legacy_minus_one).is_err());
        assert!(decode_events_cursor(legacy_minus_one, ws, secret).is_err());
    }

    /// #6446 Acceptance #1 (unit): overlap pagination metrics count late-committed rows behind
    /// `prev.high_water` (with lag ms) and count burst-induced overlap window narrowing when
    /// `seen.len() > max_seen`.
    #[test]
    fn overlap_metrics_track_late_commits_and_burst_window_trimming() {
        let ws = Uuid::from_u128(0x6446_0101);
        let item = Uuid::from_u128(0x6446_0102);
        let run = Uuid::from_u128(0x6446_0103);
        let base_us = 1_730_000_000_000_000i64;
        let mk = |offset_ms: i64, rank: i16, seq: i64| EventTuple {
            created_at_us: base_us + offset_ms * 1_000,
            source_rank: rank,
            source_id: if rank == 0 { item } else { run },
            source_seq: seq,
        };

        let hw = mk(2_000, 0, 10);
        let emitted = vec![mk(800, 1, 1), mk(1_700, 1, 2), mk(2_500, 0, 11)];
        let (caught, max_lag_ms) = count_late_commits(hw, &emitted);
        assert_eq!(caught, 2);
        assert_eq!(max_lag_ms, 1_200);

        let before = overlap_pagination_metrics();
        record_late_commits_caught(caught, max_lag_ms);
        let after_late = overlap_pagination_metrics();
        assert!(
            after_late.late_commits_caught >= before.late_commits_caught + 2,
            "late_commits_caught must increment by caught count"
        );

        // No burst when emitted keys <= max_seen -> overlap_window_trimmed does not increase.
        let before_no_burst = overlap_pagination_metrics().overlap_window_trimmed;
        let normal_keys = vec![mk(100, 0, 1), mk(200, 0, 2)];
        let c1 = advance_overlap_cursor(ws, item, None, &normal_keys, CURSOR_OVERLAP_MICROS, 3)
            .expect("cursor");
        assert_eq!(c1.seen.len(), 2);
        assert_eq!(
            overlap_pagination_metrics().overlap_window_trimmed,
            before_no_burst
        );

        // Burst exceeding max_seen=3 forces floor promotion and increments overlap_window_trimmed.
        let burst_keys = vec![
            mk(100, 0, 1),
            mk(200, 0, 2),
            mk(300, 0, 3),
            mk(400, 0, 4),
            mk(500, 0, 5),
        ];
        let before_burst = overlap_pagination_metrics().overlap_window_trimmed;
        let c_burst = advance_overlap_cursor(ws, item, None, &burst_keys, CURSOR_OVERLAP_MICROS, 3)
            .expect("burst cursor");
        assert_eq!(c_burst.seen.len(), 3);
        assert_eq!(c_burst.floor, burst_keys[1]);
        assert!(
            overlap_pagination_metrics().overlap_window_trimmed > before_burst,
            "burst exceeding max_seen must increment overlap_window_trimmed"
        );
    }

    /// #6433 Acceptance #1 & #3 (unit): non-human durable rows stop at 400 (leaving a 100-row
    /// human reserve inside the 500 total cap), pre-existing 500-row non-human items still accept
    /// up to 100 human prompts, and trimmed agent intermediate rows never trip the cap.
    #[test]
    fn durable_event_cap_reserves_human_slots_even_when_agents_fill_cap() {
        // 1. Agent/server fills non-human quota (400): 401st non-human is blocked, human stays open.
        let at_non_human_cap = DurableEventCounts {
            total_durable: MAX_NON_HUMAN_DURABLE_EVENTS_PER_WORK_ITEM,
            human_durable: 0,
            non_human_durable: MAX_NON_HUMAN_DURABLE_EVENTS_PER_WORK_ITEM,
        };
        assert!(durable_event_cap_reached(
            EventOrigin::Agent,
            false,
            at_non_human_cap
        ));
        assert!(durable_event_cap_reached(
            EventOrigin::Server,
            false,
            at_non_human_cap
        ));
        assert!(durable_event_cap_reached(
            EventOrigin::External,
            false,
            at_non_human_cap
        ));
        assert!(!durable_event_cap_reached(
            EventOrigin::Human,
            false,
            at_non_human_cap
        ));
        assert!(!durable_event_cap_reached(
            EventOrigin::Agent,
            true,
            at_non_human_cap
        ));

        // 2. Just below non-human cap (399): non-human still allowed.
        let below_non_human_cap = DurableEventCounts {
            total_durable: MAX_NON_HUMAN_DURABLE_EVENTS_PER_WORK_ITEM - 1,
            human_durable: 0,
            non_human_durable: MAX_NON_HUMAN_DURABLE_EVENTS_PER_WORK_ITEM - 1,
        };
        assert!(!durable_event_cap_reached(
            EventOrigin::Agent,
            false,
            below_non_human_cap
        ));
        assert!(!durable_event_cap_reached(
            EventOrigin::Server,
            false,
            below_non_human_cap
        ));

        // 3. Pre-existing item where agents already filled 500 durable rows (0 human rows):
        //    non-human stays blocked, human still gets `HUMAN_DURABLE_EVENT_RESERVE` (100) slots,
        //    and stops once human reaches 100.
        let legacy_agent_full = DurableEventCounts {
            total_durable: MAX_DURABLE_EVENTS_PER_WORK_ITEM,
            human_durable: 0,
            non_human_durable: MAX_DURABLE_EVENTS_PER_WORK_ITEM,
        };
        assert!(durable_event_cap_reached(
            EventOrigin::Agent,
            false,
            legacy_agent_full
        ));
        assert!(durable_event_cap_reached(
            EventOrigin::Server,
            false,
            legacy_agent_full
        ));
        assert!(!durable_event_cap_reached(
            EventOrigin::Human,
            false,
            legacy_agent_full
        ));
        assert!(!durable_event_cap_reached(
            EventOrigin::Human,
            false,
            DurableEventCounts {
                total_durable: MAX_DURABLE_EVENTS_PER_WORK_ITEM + HUMAN_DURABLE_EVENT_RESERVE - 1,
                human_durable: HUMAN_DURABLE_EVENT_RESERVE - 1,
                non_human_durable: MAX_DURABLE_EVENTS_PER_WORK_ITEM,
            }
        ));
        assert!(durable_event_cap_reached(
            EventOrigin::Human,
            false,
            DurableEventCounts {
                total_durable: MAX_DURABLE_EVENTS_PER_WORK_ITEM + HUMAN_DURABLE_EVENT_RESERVE,
                human_durable: HUMAN_DURABLE_EVENT_RESERVE,
                non_human_durable: MAX_DURABLE_EVENTS_PER_WORK_ITEM,
            }
        ));

        // 4. Normal total-cap saturation (400 non-human + 100 human = 500, or 500 human = 500):
        //    both human and non-human stop; agent intermediate remains allowed.
        for full in [
            DurableEventCounts {
                total_durable: MAX_DURABLE_EVENTS_PER_WORK_ITEM,
                human_durable: HUMAN_DURABLE_EVENT_RESERVE,
                non_human_durable: MAX_NON_HUMAN_DURABLE_EVENTS_PER_WORK_ITEM,
            },
            DurableEventCounts {
                total_durable: MAX_DURABLE_EVENTS_PER_WORK_ITEM,
                human_durable: MAX_DURABLE_EVENTS_PER_WORK_ITEM,
                non_human_durable: 0,
            },
        ] {
            assert!(durable_event_cap_reached(EventOrigin::Human, false, full));
            assert!(durable_event_cap_reached(EventOrigin::Agent, false, full));
            assert!(durable_event_cap_reached(EventOrigin::Server, false, full));
            assert!(!durable_event_cap_reached(EventOrigin::Agent, true, full));
        }
    }

    /// #6433 Acceptance #2 (unit): bounded server-side overlap pagination catches late commits in
    /// BOTH cross-table directions (`agent_run_event` late behind `work_item_event`, and
    /// `work_item_event` late behind `agent_run_event`), yields 0 missing and 0 duplicate rows on
    /// static streams across page sizes, and safely advances `floor` when `seen` hits `max_seen`.
    #[test]
    fn overlap_cursor_catches_late_commits_in_both_directions_without_duplicates() {
        let ws = Uuid::from_u128(0x6433_0001);
        let item = Uuid::from_u128(0x6433_0002);
        let run = Uuid::from_u128(0x6433_0003);
        let secret = "overlap-unit-secret";
        let base_us = 1_730_000_000_000_000i64;

        let mk_key = |offset_ms: i64, rank: i16, seq: i64| EventTuple {
            created_at_us: base_us + offset_ms * 1_000,
            source_rank: rank,
            source_id: if rank == 0 { item } else { run },
            source_seq: seq,
        };

        // Helper mimicking SQL `WHERE tuple > floor ORDER BY tuple ASC LIMIT seen.len()+limit+1`.
        let step = |store: &[EventTuple],
                    cursor_token: Option<&str>,
                    limit: usize,
                    overlap_us: i64,
                    max_seen: usize| {
            let decoded =
                cursor_token.map(|raw| decode_events_cursor(raw, ws, secret).expect("decode"));
            let mut sorted = store.to_vec();
            sorted.sort();
            let (floor, prev_seen, fetch_lim) = match &decoded {
                Some(c) => (Some(c.floor), c.seen.as_slice(), limit + c.seen.len() + 1),
                None => (None, &[][..], limit + 1),
            };
            let fetched: Vec<EventTuple> = sorted
                .into_iter()
                .filter(|k| floor.is_none_or(|f| *k > f))
                .take(fetch_lim)
                .collect();
            let (page, more) = filter_overlap_rows(fetched, prev_seen, limit, |k| *k);
            let next_token = if more {
                let next =
                    advance_overlap_cursor(ws, item, decoded.as_ref(), &page, overlap_us, max_seen)
                        .expect("next cursor");
                Some(encode_events_cursor(&next, secret).expect("encode"))
            } else {
                None
            };
            (page, next_token)
        };

        // Direction 1: late `agent_run_event` (t+0ms) commits AFTER page 1 issued cursor at
        // `work_item_event` W1 (t+50ms).
        let w1 = mk_key(50, 0, 1);
        let w2 = mk_key(60, 0, 2);
        let late_run = mk_key(0, 1, 501);
        let mut store1 = vec![w1, w2];
        let (p1, c1) = step(
            &store1,
            None,
            1,
            CURSOR_OVERLAP_MICROS,
            CURSOR_OVERLAP_MAX_SEEN,
        );
        assert_eq!(p1, vec![w1]);
        store1.push(late_run);
        let (p2, c2) = step(
            &store1,
            c1.as_deref(),
            1,
            CURSOR_OVERLAP_MICROS,
            CURSOR_OVERLAP_MAX_SEEN,
        );
        assert_eq!(
            p2,
            vec![late_run],
            "direction 1 must catch late agent_run_event"
        );
        let (p3, c3) = step(
            &store1,
            c2.as_deref(),
            1,
            CURSOR_OVERLAP_MICROS,
            CURSOR_OVERLAP_MAX_SEEN,
        );
        assert_eq!(p3, vec![w2]);
        assert!(c3.is_none());

        // Direction 2: late `work_item_event` (t+0ms) commits AFTER page 1 issued cursor at
        // `agent_run_event` R1 (t+50ms).
        let r1 = mk_key(50, 1, 601);
        let r2 = mk_key(60, 1, 602);
        let late_wie = mk_key(0, 0, 1);
        let mut store2 = vec![r1, r2];
        let (q1, d1) = step(
            &store2,
            None,
            1,
            CURSOR_OVERLAP_MICROS,
            CURSOR_OVERLAP_MAX_SEEN,
        );
        assert_eq!(q1, vec![r1]);
        store2.push(late_wie);
        let (q2, d2) = step(
            &store2,
            d1.as_deref(),
            1,
            CURSOR_OVERLAP_MICROS,
            CURSOR_OVERLAP_MAX_SEEN,
        );
        assert_eq!(
            q2,
            vec![late_wie],
            "direction 2 must catch late work_item_event"
        );
        let (q3, d3) = step(
            &store2,
            d2.as_deref(),
            1,
            CURSOR_OVERLAP_MICROS,
            CURSOR_OVERLAP_MAX_SEEN,
        );
        assert_eq!(q3, vec![r2]);
        assert!(d3.is_none());

        // Static stream with same-microsecond ties + burst exceeding `max_seen = 3`:
        // must yield exact 0 missing, 0 duplicates across limits 1, 2, 3, 5.
        let mut burst = Vec::new();
        for i in 1..=12i64 {
            burst.push(mk_key((i / 3) * 10, (i % 2) as i16, i));
        }
        let mut expected = burst.clone();
        expected.sort();
        for lim in [1usize, 2, 3, 5] {
            let mut collected = Vec::new();
            let mut cur: Option<String> = None;
            for _ in 0..30 {
                let (page, next) = step(&burst, cur.as_deref(), lim, CURSOR_OVERLAP_MICROS, 3);
                collected.extend(page);
                cur = next;
                if cur.is_none() {
                    break;
                }
            }
            assert_eq!(
                collected, expected,
                "limit={lim} with max_seen=3 must be lossless with 0 duplicates"
            );
        }
    }

    /// ADR-0222 R1 judgement: server-verified `changed` (agent/harness only, never model),
    /// waitable transient exclusion, auto cap 3, orchestrator cap 6, human reset, reported model
    /// separated with `origin: agent`.
    #[test]
    fn r1_retry_judgement_tracks_server_changes_waitable_exclusions_caps_and_human_reset() {
        let prev_run = Uuid::from_u128(1);
        let agent_a = Uuid::from_u128(10);
        let agent_b = Uuid::from_u128(20);

        // Auto retries 1..=3 within cap; 4th sets limitExceeded = true (still Ok, v1 does not block).
        let auto3 = judge_retry(&RetryObservation {
            previous_run_id: prev_run,
            previous_agent_member_id: agent_a,
            previous_harness: Some("claude_code".into()),
            previous_error_code: Some("tool_failed".into()),
            new_agent_member_id: agent_a,
            new_harness: Some("claude_code".into()),
            trigger: RetryTrigger::Auto,
            prior_auto_count: 2,
            prior_orchestrator_count: 0,
            reported_model: None,
        })
        .unwrap();
        assert_eq!(auto3.counted, Some(true));
        assert_eq!(auto3.attempt, Some(3));
        assert_eq!(auto3.cap, Some(AUTO_RETRY_CAP));
        assert_eq!(auto3.limit_exceeded, Some(false));
        assert_eq!(auto3.changed, Some(Vec::new()));

        let auto4 = judge_retry(&RetryObservation {
            previous_run_id: prev_run,
            previous_agent_member_id: agent_a,
            previous_harness: Some("claude_code".into()),
            previous_error_code: Some("tool_failed".into()),
            new_agent_member_id: agent_a,
            new_harness: Some("claude_code".into()),
            trigger: RetryTrigger::Auto,
            prior_auto_count: 3,
            prior_orchestrator_count: 0,
            reported_model: None,
        })
        .unwrap();
        assert_eq!(auto4.counted, Some(true));
        assert_eq!(auto4.attempt, Some(4));
        assert_eq!(auto4.limit_exceeded, Some(true));

        // Waitable transient reasons (rate limit / disconnect) do not count.
        for reason in ["rate_limited", "quota_exceeded", "connection_lost"] {
            let transient = judge_retry(&RetryObservation {
                previous_run_id: prev_run,
                previous_agent_member_id: agent_a,
                previous_harness: None,
                previous_error_code: Some(reason.into()),
                new_agent_member_id: agent_a,
                new_harness: None,
                trigger: RetryTrigger::Auto,
                prior_auto_count: 3,
                prior_orchestrator_count: 0,
                reported_model: None,
            })
            .unwrap();
            assert_eq!(transient.counted, Some(false), "{reason}");
            assert_eq!(transient.attempt, Some(3), "{reason}");
            assert_eq!(transient.limit_exceeded, Some(false), "{reason}");
            assert_eq!(transient.transient_reason.as_deref(), Some(reason));
        }

        // Orchestrator retry: server verifies agent + harness; reported model stays separate with
        // `origin: agent` and never enters `changed`. Cap 6 -> 7th marks limitExceeded.
        let orch = judge_retry(&RetryObservation {
            previous_run_id: prev_run,
            previous_agent_member_id: agent_a,
            previous_harness: Some("claude_code".into()),
            previous_error_code: Some("step_cap".into()),
            new_agent_member_id: agent_b,
            new_harness: Some("codex".into()),
            trigger: RetryTrigger::Orchestrator,
            prior_auto_count: 0,
            prior_orchestrator_count: 6,
            reported_model: Some("gpt-5.4".into()),
        })
        .unwrap();
        assert_eq!(
            orch.changed,
            Some(vec!["agent".to_string(), "harness".to_string()])
        );
        assert_eq!(orch.counted, Some(true));
        assert_eq!(orch.attempt, Some(7));
        assert_eq!(orch.cap, Some(ORCHESTRATOR_RETRY_CAP));
        assert_eq!(orch.limit_exceeded, Some(true));
        assert_eq!(
            orch.reported_model,
            Some(WorkItemReportedModelDto {
                value: "gpt-5.4".into(),
                origin: EventOrigin::Agent,
            })
        );

        // Human retry resets the counter (`countReset: true`, `attempt: 0`, `cap: None`).
        let human = judge_retry(&RetryObservation {
            previous_run_id: prev_run,
            previous_agent_member_id: agent_a,
            previous_harness: None,
            previous_error_code: Some("failed".into()),
            new_agent_member_id: agent_a,
            new_harness: None,
            trigger: RetryTrigger::Human,
            prior_auto_count: 4,
            prior_orchestrator_count: 7,
            reported_model: None,
        })
        .unwrap();
        assert_eq!(human.counted, Some(false));
        assert!(human.count_reset);
        assert_eq!(human.attempt, Some(0));
        assert_eq!(human.cap, None);
        assert_eq!(human.limit_exceeded, Some(false));
    }

    /// Approval redaction clears id, actor and code, and demotes `approval_decided` to `action` so
    /// a hidden room's approval decision is never leaked.
    #[test]
    fn approval_redaction_hides_unseen_channel_approvals_before_d3_projection() {
        let unseen_approval = Uuid::from_u128(0xaaa1);
        let unseen_channel = Uuid::from_u128(0xccc1);
        let seen_channel = Uuid::from_u128(0xccc2);

        let mut row = blank_raw_row(1);
        row.raw_kind = "approval_decided".to_string();
        row.code = Some("approved".to_string());
        row.ref_approval_id = Some(unseen_approval);

        let mut rows = vec![row];
        let channels = HashMap::from([(unseen_approval, unseen_channel)]);
        let visible = HashSet::from([seen_channel]);
        redact_merged_approvals(&mut rows, &channels, &visible);

        let dto = project_merged_row(rows.remove(0)).unwrap();
        assert_eq!(dto.kind, WorkItemEventKind::Action);
        assert_eq!(dto.origin, EventOrigin::Server);
        assert_eq!(dto.ref_approval_id, None);
        assert_eq!(dto.actor_member_id, None);
        assert_eq!(dto.code, None);
    }

    /// #6406 Acceptance #1 & #6433 Acceptance #4 (unit): run references (`runId`, plus retry
    /// `previousRunId`, `transientReason`, `counted`, `changed`, and `reportedModel` when the new
    /// run is unseen) are cleared whenever the viewer is not an active member of that run's
    /// channel (including unknown runs — fail-closed), and preserved for visible channels.
    #[test]
    fn unseen_run_redaction_clears_run_id_previous_run_id_and_transient_reason() {
        let seen_channel = Uuid::from_u128(0x6406_0101);
        let hidden_channel = Uuid::from_u128(0x6406_0102);
        let run_seen = Uuid::from_u128(0x6406_0201);
        let run_hidden = Uuid::from_u128(0x6406_0202);
        let run_unknown = Uuid::from_u128(0x6406_0203);

        let run_channels = HashMap::from([(run_seen, seen_channel), (run_hidden, hidden_channel)]);
        let visible = HashSet::from([seen_channel]);

        let retry_payload = |prev: Uuid, reason: &str| {
            json!({
                "previousRunId": prev.to_string(),
                "trigger": "auto",
                "changed": ["agent"],
                "counted": false,
                "attempt": 1,
                "cap": 3,
                "limitExceeded": false,
                "countReset": false,
                "transientReason": reason,
                "reportedModel": { "value": "claude-sonnet", "origin": "agent" },
            })
        };

        // 1. Both run_id and retry.previousRunId in hidden_channel -> all hidden fields cleared.
        let mut hidden_row = blank_raw_row(0);
        hidden_row.run_id = Some(run_hidden);
        hidden_row.code = Some(CODE_SUBWORK_RETRIED.to_string());
        hidden_row.retry_info = Some(retry_payload(run_hidden, "rate_limited"));

        // 2. Mixed (prev hidden, new visible): keep runId + reportedModel, clear prev/reason/counted/changed.
        let mut mixed_prev_hidden = blank_raw_row(0);
        mixed_prev_hidden.run_id = Some(run_seen);
        mixed_prev_hidden.code = Some(CODE_SUBWORK_RETRIED.to_string());
        mixed_prev_hidden.retry_info = Some(retry_payload(run_hidden, "connection_lost"));

        // 3. Mixed (prev visible, new hidden): keep prev/reason/counted, clear runId/changed/reportedModel.
        let mut mixed_new_hidden = blank_raw_row(0);
        mixed_new_hidden.run_id = Some(run_hidden);
        mixed_new_hidden.code = Some(CODE_SUBWORK_RETRIED.to_string());
        mixed_new_hidden.retry_info = Some(retry_payload(run_seen, "rate_limited"));

        // 4. Unknown run id (not in run_channels) -> fail-closed cleared.
        let mut unknown_row = blank_raw_row(0);
        unknown_row.run_id = Some(run_unknown);

        // 5. Positive control: both in seen_channel -> preserved verbatim.
        let mut visible_row = blank_raw_row(0);
        visible_row.run_id = Some(run_seen);
        visible_row.code = Some(CODE_SUBWORK_RETRIED.to_string());
        visible_row.retry_info = Some(retry_payload(run_seen, "rate_limited"));

        let mut rows = vec![
            hidden_row,
            mixed_prev_hidden,
            mixed_new_hidden,
            unknown_row,
            visible_row,
        ];
        redact_unseen_runs(&mut rows, &run_channels, &visible);

        let dto_hidden = project_merged_row(rows.remove(0)).expect("hidden row still projects");
        assert_eq!(dto_hidden.run_id, None);
        let retry_hidden = dto_hidden.retry.as_ref().expect("retry kept");
        assert_eq!(retry_hidden.previous_run_id, None);
        assert_eq!(retry_hidden.transient_reason, None);
        assert_eq!(retry_hidden.counted, None);
        assert_eq!(retry_hidden.changed, None);
        assert_eq!(retry_hidden.attempt, None);
        assert_eq!(retry_hidden.limit_exceeded, None);
        assert_eq!(retry_hidden.reported_model, None);
        assert_eq!(retry_hidden.trigger, "auto");
        assert_eq!(retry_hidden.cap, Some(3));
        assert!(!retry_hidden.count_reset);
        let wire_hidden = serde_json::to_value(&dto_hidden).unwrap();
        assert!(wire_hidden.get("runId").is_none());
        assert!(wire_hidden["retry"].get("previousRunId").is_none());
        assert!(wire_hidden["retry"].get("transientReason").is_none());
        assert!(wire_hidden["retry"].get("counted").is_none());
        assert!(wire_hidden["retry"].get("changed").is_none());
        assert!(wire_hidden["retry"].get("attempt").is_none());
        assert!(wire_hidden["retry"].get("limitExceeded").is_none());
        assert!(wire_hidden["retry"].get("reportedModel").is_none());

        let dto_mixed_prev =
            project_merged_row(rows.remove(0)).expect("mixed prev-hidden row projects");
        assert_eq!(
            dto_mixed_prev.run_id.as_deref(),
            Some(run_seen.to_string().as_str())
        );
        let retry_mixed_prev = dto_mixed_prev.retry.as_ref().expect("retry kept");
        assert_eq!(retry_mixed_prev.previous_run_id, None);
        assert_eq!(retry_mixed_prev.transient_reason, None);
        assert_eq!(retry_mixed_prev.counted, None);
        assert_eq!(retry_mixed_prev.changed, None);
        assert_eq!(retry_mixed_prev.attempt, None);
        assert_eq!(retry_mixed_prev.limit_exceeded, None);
        assert_eq!(
            retry_mixed_prev
                .reported_model
                .as_ref()
                .map(|m| m.value.as_str()),
            Some("claude-sonnet")
        );

        let dto_mixed_new =
            project_merged_row(rows.remove(0)).expect("mixed new-hidden row projects");
        assert_eq!(dto_mixed_new.run_id, None);
        let retry_mixed_new = dto_mixed_new.retry.as_ref().expect("retry kept");
        assert_eq!(
            retry_mixed_new.previous_run_id.as_deref(),
            Some(run_seen.to_string().as_str())
        );
        assert_eq!(
            retry_mixed_new.transient_reason.as_deref(),
            Some("rate_limited")
        );
        assert_eq!(retry_mixed_new.counted, Some(false));
        assert_eq!(retry_mixed_new.attempt, Some(1));
        assert_eq!(retry_mixed_new.limit_exceeded, Some(false));
        assert_eq!(retry_mixed_new.changed, None);
        assert_eq!(retry_mixed_new.reported_model, None);

        let dto_unknown = project_merged_row(rows.remove(0)).expect("unknown row projects");
        assert_eq!(dto_unknown.run_id, None);

        let dto_visible = project_merged_row(rows.remove(0)).expect("visible row projects");
        assert_eq!(
            dto_visible.run_id.as_deref(),
            Some(run_seen.to_string().as_str())
        );
        let retry_visible = dto_visible.retry.as_ref().expect("retry kept");
        assert_eq!(
            retry_visible.previous_run_id.as_deref(),
            Some(run_seen.to_string().as_str())
        );
        assert_eq!(
            retry_visible.transient_reason.as_deref(),
            Some("rate_limited")
        );
        assert_eq!(retry_visible.counted, Some(false));
        assert_eq!(retry_visible.attempt, Some(1));
        assert_eq!(retry_visible.limit_exceeded, Some(false));
        assert_eq!(retry_visible.changed, Some(vec!["agent".to_string()]));
        assert_eq!(
            retry_visible
                .reported_model
                .as_ref()
                .map(|m| m.value.as_str()),
            Some("claude-sonnet")
        );
    }

    /// Thin realtime frame carries ids, kind, origin and is_intermediate only — never body text
    /// and never raw seq inside `data.payload`.
    #[test]
    fn thin_realtime_frame_carries_no_body_and_no_payload_seq() {
        let ws = Uuid::from_u128(1);
        let ch = Uuid::from_u128(2);
        let item = Uuid::from_u128(3);
        let topic = cent_channel(ws, ch);
        let frame = work_item_event_frame_payload(
            &topic,
            WorkItemEventFrame {
                workspace_id: ws,
                home_channel_id: ch,
                work_item_id: item,
                work_item_number: 42,
                seq: 7,
                kind: WorkItemEventKind::Prompt,
                origin: EventOrigin::Human,
                is_intermediate: false,
                created_at: DateTime::from_timestamp(1_700_000_000, 0).unwrap(),
                title_message_seq: None,
            },
        );
        assert_eq!(frame["channel"].as_str(), Some(topic.as_str()));
        assert_eq!(frame["data"]["type"].as_str(), Some("work_item.event"));
        assert_eq!(frame["data"]["v"].as_i64(), Some(1));
        let payload = frame["data"]["payload"].as_object().unwrap();
        assert_eq!(payload.len(), 6);
        assert_eq!(payload["work_item_number"].as_i64(), Some(42));
        assert_eq!(payload["kind"].as_str(), Some("prompt"));
        assert_eq!(payload["origin"].as_str(), Some("human"));
        assert_eq!(payload["is_intermediate"].as_bool(), Some(false));
        assert!(!payload.contains_key("body"));
        assert!(!payload.contains_key("seq"));
        assert!(!payload.contains_key("title"));
    }

    /// In-process (zero-TCP) handler gate test covering Acceptance #2 + layer-2 auth before any DB
    /// connection: agent cannot supply `origin` (`server`/`external`/`human`) or `actorMemberId`
    /// or `kind = prompt`; human without `FullPersonSession` and `WorkHost` are refused 403;
    /// valid agent `action`, valid human `prompt`, and valid human `GET` reach the dead pool (500).
    #[tokio::test]
    async fn handler_gates_refuse_forged_origin_actor_and_unauthorized_principals_in_process() {
        use axum::http::StatusCode;
        use axum::response::IntoResponse;
        use std::time::Duration;

        let ws = Uuid::from_u128(0x6070_0001);
        let member = Uuid::from_u128(0x6070_0002);
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(50))
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .expect("lazy pool");
        let state = AppState::new(
            pool,
            "in-process-gate-secret".to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        );
        let mk_principal = |kind| Principal {
            kind,
            member_id: member,
            workspace_id: ws,
            token_id: None,
            scopes: vec!["agent:runs:callback".to_string()],
        };
        fn status_of<T>(res: Result<T, ApiError>) -> StatusCode {
            match res {
                Ok(_) => StatusCode::OK,
                Err(err) => err.into_response().status(),
            }
        }

        // 1. Closed request body refuses all three forged origins and actorMemberId at serde layer.
        for forged in ["server", "external", "human", "agent"] {
            let raw = json!({"kind": "action", "origin": forged, "body": "위조"});
            assert!(
                serde_json::from_value::<CreateWorkItemEventRequest>(raw).is_err(),
                "origin={forged} must be rejected by deny_unknown_fields"
            );
        }
        assert!(serde_json::from_value::<CreateWorkItemEventRequest>(
            json!({"kind": "action", "actorMemberId": member, "body": "위조"})
        )
        .is_err());

        // 2. Agent sending `kind: "prompt"` -> 403 before DB.
        let prompt_req: CreateWorkItemEventRequest =
            serde_json::from_value(json!({"kind": "prompt", "body": "에이전트 프롬프트"})).unwrap();
        let st = status_of(
            append_event(
                State(state.clone()),
                Extension(mk_principal(PrincipalKind::Agent)),
                None,
                Path((ws.to_string(), "1".to_string())),
                Ok(Json(prompt_req)),
            )
            .await,
        );
        assert_eq!(st, StatusCode::FORBIDDEN);

        // 3. Agent sending `thought` with body -> 400; `response` intermediate=true -> 400.
        let bad_thought: CreateWorkItemEventRequest =
            serde_json::from_value(json!({"kind": "thought", "body": "생각"})).unwrap();
        assert_eq!(
            status_of(
                append_event(
                    State(state.clone()),
                    Extension(mk_principal(PrincipalKind::Agent)),
                    None,
                    Path((ws.to_string(), "1".to_string())),
                    Ok(Json(bad_thought)),
                )
                .await
            ),
            StatusCode::BAD_REQUEST
        );
        let bad_resp: CreateWorkItemEventRequest =
            serde_json::from_value(json!({"kind": "response", "isIntermediate": true})).unwrap();
        assert_eq!(
            status_of(
                append_event(
                    State(state.clone()),
                    Extension(mk_principal(PrincipalKind::Agent)),
                    None,
                    Path((ws.to_string(), "1".to_string())),
                    Ok(Json(bad_resp)),
                )
                .await
            ),
            StatusCode::BAD_REQUEST
        );

        // 4. GET .../events refuses Agent, WorkHost, and Human without FullPersonSession (403).
        for (kind, full) in [
            (PrincipalKind::Agent, Some(Extension(FullPersonSession))),
            (PrincipalKind::WorkHost, Some(Extension(FullPersonSession))),
            (PrincipalKind::Human, None),
        ] {
            let st = status_of(
                list_events(
                    State(state.clone()),
                    Extension(mk_principal(kind)),
                    full,
                    Path((ws.to_string(), "1".to_string())),
                    Ok(Query(WorkItemEventListQuery {
                        cursor: None,
                        limit: None,
                    })),
                )
                .await,
            );
            assert_eq!(
                st,
                StatusCode::FORBIDDEN,
                "GET {kind:?} full={:?}",
                full.is_some()
            );
        }

        // 5. POST .../events refuses WorkHost and Human without FullPersonSession (403).
        for (kind, full) in [
            (PrincipalKind::WorkHost, Some(Extension(FullPersonSession))),
            (PrincipalKind::Human, None),
        ] {
            let req: CreateWorkItemEventRequest =
                serde_json::from_value(json!({"kind": "prompt", "body": "안녕"})).unwrap();
            let st = status_of(
                append_event(
                    State(state.clone()),
                    Extension(mk_principal(kind)),
                    full,
                    Path((ws.to_string(), "1".to_string())),
                    Ok(Json(req)),
                )
                .await,
            );
            assert_eq!(st, StatusCode::FORBIDDEN, "POST {kind:?}");
        }

        // 5b. Oversized cursor is rejected 400 before DB (#6446 Acceptance #3).
        let oversized_cursor = format!("{CURSOR_PREFIX}{}", "A".repeat(CURSOR_MAX_BYTES));
        assert_eq!(
            status_of(
                list_events(
                    State(state.clone()),
                    Extension(mk_principal(PrincipalKind::Human)),
                    Some(Extension(FullPersonSession)),
                    Path((ws.to_string(), "1".to_string())),
                    Ok(Query(WorkItemEventListQuery {
                        cursor: Some(oversized_cursor),
                        limit: None,
                    })),
                )
                .await
            ),
            StatusCode::BAD_REQUEST
        );

        // 6. Positive controls: valid Agent action, valid Human prompt, valid Human GET reach DB
        //    and fail at the dead pool with 500.
        let valid_agent: CreateWorkItemEventRequest = serde_json::from_value(
            json!({"kind": "action", "isIntermediate": true, "body": "진행 중"}),
        )
        .unwrap();
        assert_eq!(
            status_of(
                append_event(
                    State(state.clone()),
                    Extension(mk_principal(PrincipalKind::Agent)),
                    None,
                    Path((ws.to_string(), "1".to_string())),
                    Ok(Json(valid_agent)),
                )
                .await
            ),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        let valid_human: CreateWorkItemEventRequest =
            serde_json::from_value(json!({"kind": "prompt", "body": "확인해 주세요"})).unwrap();
        assert_eq!(
            status_of(
                append_event(
                    State(state.clone()),
                    Extension(mk_principal(PrincipalKind::Human)),
                    Some(Extension(FullPersonSession)),
                    Path((ws.to_string(), "1".to_string())),
                    Ok(Json(valid_human)),
                )
                .await
            ),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(
            status_of(
                list_events(
                    State(state),
                    Extension(mk_principal(PrincipalKind::Human)),
                    Some(Extension(FullPersonSession)),
                    Path((ws.to_string(), "1".to_string())),
                    Ok(Query(WorkItemEventListQuery {
                        cursor: None,
                        limit: None,
                    })),
                )
                .await
            ),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[derive(Debug)]
    struct FakeSqlstate(&'static str);

    impl std::fmt::Display for FakeSqlstate {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "simulated postgres sqlstate {}", self.0)
        }
    }

    impl std::error::Error for FakeSqlstate {}

    impl momo_db::sqlx::error::DatabaseError for FakeSqlstate {
        fn message(&self) -> &str {
            "simulated database error"
        }
        fn code(&self) -> Option<std::borrow::Cow<'_, str>> {
            Some(self.0.into())
        }
        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }
        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }
        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }
        fn kind(&self) -> momo_db::sqlx::error::ErrorKind {
            momo_db::sqlx::error::ErrorKind::Other
        }
    }

    fn fake_db_outcome(sqlstate: &'static str) -> DbRejectable<()> {
        Err(DbError::from(momo_db::sqlx::Error::Database(Box::new(
            FakeSqlstate(sqlstate),
        ))))
    }

    /// #6463 Acceptance #1: `lock_timeout` (`55P03`) and `statement_timeout` (`57014`) on
    /// `POST .../events` map to distinct closed retryable `409 Conflict` responses carrying
    /// `Retry-After`, while every other DB failure stays an opaque `500` and non-retryable domain
    /// 409s pass through without `Retry-After`.
    #[tokio::test]
    async fn write_timeout_sqlstates_map_to_closed_retryable_conflicts_and_others_stay_500() {
        use axum::response::IntoResponse as _;

        for (sqlstate, expected_code) in [
            (
                SQLSTATE_LOCK_NOT_AVAILABLE,
                CODE_WORK_ITEM_EVENT_LOCK_TIMEOUT,
            ),
            (
                SQLSTATE_QUERY_CANCELED,
                CODE_WORK_ITEM_EVENT_STATEMENT_TIMEOUT,
            ),
        ] {
            let err = settle_append_event_db("work_item_events.append", fake_db_outcome(sqlstate))
                .expect_err(sqlstate);
            assert_eq!(err.status, StatusCode::CONFLICT, "{sqlstate}");
            assert_eq!(err.code, Some(expected_code), "{sqlstate}");
            assert_eq!(
                err.retry_after_seconds,
                Some(WRITE_TIMEOUT_RETRY_AFTER_SECONDS),
                "{sqlstate}"
            );

            let resp = err.into_response();
            assert_eq!(resp.status(), StatusCode::CONFLICT, "{sqlstate}");
            assert_eq!(
                resp.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok()),
                Some(WRITE_TIMEOUT_RETRY_AFTER_SECONDS.to_string().as_str()),
                "wire response must carry Retry-After header for {sqlstate}"
            );
            let bytes = axum::body::to_bytes(resp.into_body(), 16 * 1024)
                .await
                .unwrap();
            let json: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(json["error"]["code"].as_str(), Some(expected_code));
            let msg = json["error"]["message"].as_str().unwrap_or_default();
            assert!(
                !msg.contains(sqlstate) && !msg.contains("work_item_event"),
                "client error message must not leak raw SQLSTATE or table names: {msg}"
            );
        }

        // Negative control: unrelated DB errors remain opaque 500 with no code and no Retry-After.
        for sqlstate in ["23505", "42501", "40001", "08006", "XX000"] {
            let err = settle_append_event_db("work_item_events.append", fake_db_outcome(sqlstate))
                .expect_err(sqlstate);
            assert_eq!(
                err.status,
                StatusCode::INTERNAL_SERVER_ERROR,
                "{sqlstate} must remain 500"
            );
            assert_eq!(err.code, None, "{sqlstate} must not gain a retryable code");
            assert_eq!(
                err.retry_after_seconds, None,
                "{sqlstate} must not carry Retry-After"
            );
        }

        // Non-retryable domain 409s pass through untouched without Retry-After.
        let closed_err = settle_append_event_db::<()>(
            "work_item_events.append",
            Ok(Err(ApiError::coded(
                StatusCode::CONFLICT,
                CODE_WORK_ITEM_CLOSED,
                CLOSED_WORK_ITEM_INTERMEDIATE,
            ))),
        )
        .expect_err("closed 409");
        assert_eq!(closed_err.status, StatusCode::CONFLICT);
        assert_eq!(closed_err.code, Some(CODE_WORK_ITEM_CLOSED));
        assert_eq!(closed_err.retry_after_seconds, None);

        assert_eq!(
            settle_append_event_db("work_item_events.append", Ok(Ok(42usize))).unwrap(),
            42
        );
    }

    #[derive(Clone)]
    struct LogCapture(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

    impl std::io::Write for LogCapture {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogCapture {
        type Writer = LogCapture;
        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }

    /// #6482 Acceptance #2: Postgres deadlock (`40P01`) on `POST .../events` is grouped into the
    /// existing retryable `409 Conflict` (`work_item_event_lock_timeout`) with `Retry-After` and
    /// emits a `WARN` log carrying the raw SQLSTATE `40P01`. Same-class `40001` stays 500.
    #[tokio::test]
    async fn deadlock_sqlstate_maps_to_retryable_lock_conflict_and_logs_sqlstate() {
        use axum::response::IntoResponse as _;

        let logs = std::sync::Arc::new(std::sync::Mutex::new(Vec::<u8>::new()));
        let subscriber = tracing_subscriber::fmt()
            .with_writer(LogCapture(logs.clone()))
            .with_max_level(tracing::Level::WARN)
            .with_ansi(false)
            .finish();

        let err = tracing::subscriber::with_default(subscriber, || {
            settle_append_event_db(
                "work_item_events.append",
                fake_db_outcome(SQLSTATE_DEADLOCK_DETECTED),
            )
            .expect_err("40P01 must map to retryable 409")
        });

        assert_eq!(err.status, StatusCode::CONFLICT);
        assert_eq!(err.code, Some(CODE_WORK_ITEM_EVENT_LOCK_TIMEOUT));
        assert_eq!(
            err.retry_after_seconds,
            Some(WRITE_TIMEOUT_RETRY_AFTER_SECONDS)
        );

        let resp = err.into_response();
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        assert_eq!(
            resp.headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok()),
            Some(WRITE_TIMEOUT_RETRY_AFTER_SECONDS.to_string().as_str()),
            "wire response must carry Retry-After header for 40P01"
        );
        let bytes = axum::body::to_bytes(resp.into_body(), 16 * 1024)
            .await
            .unwrap();
        let json: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            json["error"]["code"].as_str(),
            Some(CODE_WORK_ITEM_EVENT_LOCK_TIMEOUT)
        );
        let msg = json["error"]["message"].as_str().unwrap_or_default();
        assert!(
            !msg.contains(SQLSTATE_DEADLOCK_DETECTED) && !msg.contains("work_item_event"),
            "client error message must not leak raw SQLSTATE or table names: {msg}"
        );

        let log_text = String::from_utf8_lossy(&logs.lock().unwrap()).into_owned();
        assert!(
            log_text.contains("WARN"),
            "deadlock conflict must emit a WARN log: {log_text}"
        );
        assert!(
            log_text.contains(SQLSTATE_DEADLOCK_DETECTED),
            "deadlock warning log must record SQLSTATE 40P01: {log_text}"
        );
        assert!(
            log_text.contains(CODE_WORK_ITEM_EVENT_LOCK_TIMEOUT),
            "deadlock warning log must record the mapped 409 code: {log_text}"
        );

        // Negative control: serialization failure (40001) shares class 40 but must stay 500.
        let ser_err = settle_append_event_db("work_item_events.append", fake_db_outcome("40001"))
            .expect_err("40001 must remain 500");
        assert_eq!(ser_err.status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(ser_err.code, None);
        assert_eq!(ser_err.retry_after_seconds, None);
    }
}
