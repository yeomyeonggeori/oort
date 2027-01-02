//! The Agent Port's ten product tools (ADR-0162 D3/D6, HAP-E5; ADR-0186 D2, 증보 G1).
//!
//! `momo-mcp` decides what a credential may see and call; **this module is the
//! typed domain port it is handed**, and it is the whole reason the protocol
//! crate can stay free of SQL. Every method below is thin binding:
//!
//! | tool | the existing thing it calls |
//! |---|---|
//! | `oort_inbox_read` | `momo_messaging::list_hosted_inbox_in_tx` (HAP-E4), then `momo_outbox::close_archived_channel_jobs_in_tx` for a served page (ADR-0229 R22) |
//! | `oort_conversation_read` | `momo_messaging::list_channel_page` — the REST history's own read |
//! | `oort_message_post` | `momo_messaging::send_message_with_mentions_in_tx` — the REST send's own transaction |
//! | `oort_jobs_claim` | `momo_outbox::claim_hosted_gateway_jobs_in_tx` — the gateway claim, hosted branch |
//! | `oort_job_start` | the claim above + `record_gateway_event_in_tx` (the start report) + the `oort_conversation_read` gate, in one transaction (#3831) |
//! | `oort_job_renew` / `oort_job_release` | `momo_outbox`'s lease verbs; renew uses the hosted TTL and revives an unclaimed expired lease (#3530) |
//! | `oort_run_event` | `routes::agent_gateway::record_gateway_event_in_tx` |
//! | `oort_run_complete` | `routes::agent_gateway::complete_gateway_run_in_tx` |
//! | `oort_action_propose` | `momo_agent::approval`'s producer — the *same* park #979 already wrote for tool calls |
//! | `oort_card_suggest` | `momo_agent::card_suggest` (the gate the worker shares) + `momo_messaging::send_message_in_tx` |
//! | `oort_reaction_set` | the card's run gate + `momo_messaging::agent_reaction::set_agent_reaction_in_tx` (ADR-0162 증보 8, #6068) |
//! | `oort_expression_names` | the same run gate + `momo_messaging::agent_reaction::agent_expression_names_in_tx` |
//!
//! There is **no SQL in this file** beyond what those functions own, no second
//! message or job ledger, and no Centrifugo publish: a hosted answer reaches a
//! channel through the same outbox row a human's message does.
//!
//! ## Proposing is not doing (ADR-0186 D2)
//!
//! `oort_action_propose` is the one tool whose subject is the workspace rather
//! than the conversation, and it is deliberately the *weakest* of the nine: it
//! writes an `approval` row, an `approval_request` card and a run transition,
//! and then the run stops. No invite, no webhook, no membership changes here;
//! that happens in the decision transaction, with the **approver's** authority
//! (AX-3b). The agent holds no admin scope at any point, which is why the
//! propose scope opens zero REST routes.
//!
//! The run guard is the other half of that sentence. Once a run is parked,
//! `oort_run_complete` and `oort_job_release` refuse it: an agent that could
//! settle its own parked run would turn "waiting for a person" into "the person
//! never gets asked".
//!
//! ## Authority is re-proved inside every transaction
//!
//! The transport authenticated the bearer, and `tools/list` was built from a
//! connection snapshot. Neither is carried into the write: each tool opens its
//! own tenant transaction and calls
//! [`momo_auth::resolve_hosted_tool_identity_in_tx`] again, so a revoke, a
//! pause, a membership removal or a scope narrowing that commits between the
//! listing and the call lands on the closed side.
//!
//! ## Nothing internal crosses the wire
//!
//! A client never receives a job id, a lease owner, a run id, an inbox
//! sequence, or a raw cursor position. Job authority travels as a sealed
//! [`momo_mcp::LeaseHandle`]; inbox position travels as HAP-E4's sealed cursor.
//! Failures are the five fixed [`ToolFailure`] answers, so a refusal never
//! confirms which of "absent", "invisible" and "forbidden" it was.

use axum::http::StatusCode;
use momo_auth::{HostedToolIdentity, Principal};
use momo_db::{DbError, PgConnection, PgPool};
use momo_mcp::{
    decode_lease_handle, encode_lease_handle, LeaseHandle, ToolCall, ToolCapability, ToolFailure,
    ToolView,
};
use momo_messaging::{
    clamp_history_limit, is_channel_member, list_channel_page, list_channel_page_for_thread,
    list_channel_page_within_floor, list_hosted_inbox_within_floors_in_tx,
    list_message_origins_in_tx, list_message_ref_stubs_in_tx, message_ids_in_thread_in_tx,
    message_ids_within_floor_in_tx, send_thread_notice_in_tx, send_thread_notice_or_skip_in_tx,
    validate_quote_target_in_tx, validate_thread_root_in_tx, ChannelPageReadFloor, HistoryCursor,
    MessageOrigin, MessageRefKind, MessageRefRole, MessageRefStub, MessageType, NewMessage,
    SendExtras, HOSTED_INBOX_LIMIT_DEFAULT,
};
use momo_outbox::GatewayLeaseBinding;
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::error::ApiError;
use crate::routes::agent_gateway::{
    complete_gateway_run_in_tx, record_gateway_event_in_tx, report_standing_in_tx,
    sanitized_gateway_error, validated_event_fields, validated_gateway_artifacts,
    validated_gateway_stage, write_report_rejected_audit, GatewayCompleteInput, GatewayEventInput,
    ReportRejection, ReportStanding, ReportedViolation,
};
use crate::routes::agent_mentions::{route_agent_mentions_in_tx, MentionSend};
use crate::routes::app_notice::validated_app_notice;
use crate::routes::apps_used::validated_apps_used;
use crate::AppState;

/// The cursor argument ceiling, equal to `momo_mcp::tools`' published
/// `maxLength`. HAP-E4 cursors are 135 characters, so this is headroom rather
/// than a limit anyone reaches.
const MAX_CURSOR_BYTES: usize = 256;

/// What the transport proved before a tool ran.
#[derive(Debug, Clone, Copy)]
pub struct HostedCaller {
    pub workspace_id: Uuid,
    pub agent_member_id: Uuid,
    pub token_id: Uuid,
}

impl HostedCaller {
    /// `None` for any principal that is not an agent bearer carrying a token id
    /// — which is every credential class the Agent Port already refuses, so this
    /// is a type-level restatement rather than a second gate.
    pub fn from_principal(principal: &Principal) -> Option<HostedCaller> {
        if principal.kind != momo_auth::PrincipalKind::Agent {
            return None;
        }
        Some(HostedCaller {
            workspace_id: principal.workspace_id,
            agent_member_id: principal.member_id,
            token_id: principal.token_id?,
        })
    }
}

/// Which runtime gate controls a conditional hosted Agent Port tool in [`tool_view_for`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConditionalHostedToolGate {
    /// Operator picture switch (`MOMO_AGENT_PORT_PICTURES`) and an `https://` `MOMO_PUBLIC_BASE_URL`
    /// (ADR-0151 증보 10 P8 · ADR-0162 증보 7 I3).
    PictureUpload,
    /// Effective workspace/agent reaction setting is `free`
    /// (ADR-0162 증보 8 R3 · ADR-0200 증보 8 L10).
    AgentReactionsFree,
    /// `workspace:propose` scope, live per-agent expression grant pinned to the connection,
    /// workspace `agent_self_expressions` switch, and wide rendition table server setting
    /// (ADR-0218 증보 13 §19 Y2.2 · Y2.4).
    ExpressionRegister,
    /// Operator switch (`MOMO_AGENT_WAKE_ENABLED`), a fixed credential that may take a job and answer it, and
    /// nothing that pushes to the connection (ADR-0162 증보 22 WK5 · WK7).
    WakeAddress,
    /// Operator switch (`MESSENGER_MAP_ENABLED`) and `agent:port:connect` on both halves beside the tools' own
    /// `messages:read` (ADR-0230 D2 4).
    MessengerMap,
}

/// Every conditionally gated Agent Port tool in [`tool_view_for`], paired with the runtime gate
/// that opens it.
///
/// [`tool_view_for`] closes these through the picture capability, the reaction-setting read,
/// [`register_door_open`] and [`crate::routes::agent_wake::setup_is_offered`]. The pin test at the
/// bottom of this file keeps this table equal to those four sources, and the hosted-disconnect
/// conformance suite iterates over it, so a new conditionally gated hosted tool cannot be added
/// without the disconnect test covering it.
pub const CONDITIONAL_HOSTED_TOOLS: [(&str, ConditionalHostedToolGate); 7] = [
    (
        momo_mcp::TOOL_PICTURE_UPLOAD_BEGIN,
        ConditionalHostedToolGate::PictureUpload,
    ),
    (
        momo_mcp::TOOL_REACTION_SET,
        ConditionalHostedToolGate::AgentReactionsFree,
    ),
    (
        momo_mcp::TOOL_EXPRESSION_NAMES,
        ConditionalHostedToolGate::AgentReactionsFree,
    ),
    (
        momo_mcp::TOOL_EXPRESSION_REGISTER,
        ConditionalHostedToolGate::ExpressionRegister,
    ),
    (
        momo_mcp::TOOL_WAKE_SETUP,
        ConditionalHostedToolGate::WakeAddress,
    ),
    (
        momo_mcp::TOOL_MAP_SEARCH,
        ConditionalHostedToolGate::MessengerMap,
    ),
    (
        momo_mcp::TOOL_MAP_READ,
        ConditionalHostedToolGate::MessengerMap,
    ),
];

/// Read the caller's live connection and turn it into the request's tool view.
///
/// A caller with no live connection — a pairing credential, an expired or
/// revoked one, a paused agent — gets [`ToolView::empty`], which is exactly what
/// a connect-only credential gets: an empty `tools/list` and an unknown-tool
/// answer for every call.
pub async fn tool_view_for(state: &AppState, caller: HostedCaller) -> ToolView {
    // ADR-0229 D1-8 · R18 (#7658) — an archived team agent gets zero Agent Port
    // tools: no inbox read, no conversation read, no job claim, no post. Fail closed.
    match archived_caller(&state.pool, caller).await {
        Ok(false) => {}
        Ok(true) => return ToolView::empty(),
        Err(error) => {
            tracing::error!(
                error = %error,
                route = "/v1/mcp/agent-port",
                "Agent Port archived-agent resolution failed"
            );
            return ToolView::empty();
        }
    }
    // ADR-0193 D6 (#2815) — with the operator's switch off, a subscription
    // (`owner_only`) agent's runtime may call nothing: no inbox read, no job
    // claim, no post. This is the one door through which a job queued before
    // the switch was flipped could still be delivered, so it is closed here
    // rather than per tool. Turning the switch back on restores the view on the
    // next request; nothing else has to be undone.
    if !state.agent_port.config.subscription_agents_enabled {
        match owner_only_caller(&state.pool, caller).await {
            Ok(false) => {}
            Ok(true) => return ToolView::empty(),
            Err(error) => {
                tracing::error!(
                    error = %error,
                    route = "/v1/mcp/agent-port",
                    "Agent Port subscription scope resolution failed"
                );
                return ToolView::empty();
            }
        }
    }
    // #3397 (결재 2026-10-03) — the same door for a Claude subscription agent
    // while the instance has not opted in: agents registered before the flag
    // existed, and jobs queued for them, deliver nothing. Fail closed.
    if !state.agent_port.config.claude_subscription_agents_enabled {
        match claude_subscription_blocked_caller(&state.pool, caller).await {
            Ok(false) => {}
            Ok(true) => return ToolView::empty(),
            Err(error) => {
                tracing::error!(
                    error = %error,
                    route = "/v1/mcp/agent-port",
                    "Agent Port Claude subscription resolution failed"
                );
                return ToolView::empty();
            }
        }
    }
    // ADR-0151 증보 10 P8 · ADR-0162 증보 7 I3 (#6013): the picture road is served only while the
    // operator's switch is on and the public address it is built from is set; otherwise the view lists
    // and accepts neither the tool nor `oort_message_post.attachmentIds`.
    let capability = if crate::routes::agent_uploads::served_origin(state).is_some() {
        ToolCapability::FULL
    } else {
        ToolCapability::WITHOUT_PICTURES
    };
    let view = match hosted_identity(&state.pool, caller).await {
        Ok(Some(identity)) => {
            let view = ToolView::intersect(
                &identity.approved_scopes,
                &identity.token_scopes,
                capability,
            );
            // ADR-0162 증보 22 WK5 (#8092): a closed one is a tool that does not exist, as on a server without it.
            let view =
                if crate::routes::agent_wake::setup_is_offered(state, caller, &identity).await {
                    view
                } else {
                    view.without(&[momo_mcp::TOOL_WAKE_SETUP])
                };
            // ADR-0230 D2 4: off, or for a connection without one of the two scopes, the guide does not exist.
            let view = guide_in_view(view, state.messenger_map.enabled, &identity);
            // ADR-0162 증보 11 OA4 (P-A): an OAuth connection's listing carries the read-only
            // hint; a static connection's keeps its bytes. The hint is not read by any call.
            if identity.oauth {
                view.with_read_only_hints()
            } else {
                view
            }
        }
        Ok(None) => ToolView::empty(),
        Err(error) => {
            // Never the raw error at the boundary, and never the bearer: this
            // fixed context plus the typed DB error is enough to separate a
            // pool failure from a query failure while the client only learns
            // that it may call nothing.
            tracing::error!(
                error = %error,
                route = "/v1/mcp/agent-port",
                "Agent Port tool view resolution failed"
            );
            ToolView::empty()
        }
    };
    // ADR-0218 증보 13 §19 Y2.2 (#6069): the register tool is listed only while this agent's door is open
    // (grant, workspace switch, server setting), read for every request. A call that arrives anyway is
    // refused by the tool's own judgement with the one closed answer — hiding is not the boundary.
    let view = if view.callable(momo_mcp::TOOL_EXPRESSION_REGISTER).is_some()
        && !register_door_open(state, caller).await
    {
        view.hide(&[momo_mcp::TOOL_EXPRESSION_REGISTER])
    } else {
        view
    };
    // ADR-0162 증보 8 R3 · ADR-0200 증보 8 L10 (#6068): the agent's own reaction is listed — and callable
    // — only while the narrower of the workspace's and the agent's setting is 「자유롭게」. Read for
    // every request, so lowering the setting closes the next call; a read that fails closes it too.
    let reactions_listed = momo_mcp::AGENT_REACTION_TOOLS
        .iter()
        .any(|name| view.callable(name).is_some());
    if reactions_listed && !agent_reactions_free(&state.pool, caller).await {
        return view.without(&momo_mcp::AGENT_REACTION_TOOLS);
    }
    view
}

/// Whether `oort_expression_register`'s door is open for this caller right now (ADR-0218 증보 13 §19 Y2.4
/// 1 ~ 5, 7): the listing's question and the 2 MiB body budget's (Y2.2 「큰 본문을 읽기 전에」). A failed
/// read is closed. Writes nothing.
pub(crate) async fn register_door_open(state: &AppState, caller: HostedCaller) -> bool {
    let server_setting_on = crate::routes::expressions::agent_keys(state);
    let read = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_WORKSPACE_PROPOSE).await? {
                    Ok(identity) => identity,
                    Err(_) => return Ok(false),
                };
            momo_expressions::self_register::standing_unlocked_in_tx(
                conn,
                register_caller(caller, &identity),
                server_setting_on,
            )
            .await
            .map(|standing| standing.is_ok())
            .map_err(expression_db_error)
        })
    })
    .await;
    match read {
        Ok(open) => open,
        Err(error) => {
            tracing::error!(
                error = %error,
                route = "/v1/mcp/agent-port",
                "Agent Port expression register door resolution failed"
            );
            false
        }
    }
}

fn register_caller(
    caller: HostedCaller,
    identity: &HostedToolIdentity,
) -> momo_expressions::self_register::Caller {
    momo_expressions::self_register::Caller {
        workspace: caller.workspace_id,
        agent: caller.agent_member_id,
        connection: identity.connection_id,
        token: caller.token_id,
    }
}

/// A `momo_expressions::Error` inside a tool's own transaction: the database's own error, or (never
/// expected on these paths) a domain error turned into a database one so the transaction rolls back.
fn expression_db_error(error: momo_expressions::Error) -> DbError {
    match error {
        momo_expressions::Error::Db(error) => error,
        other => DbError::from(momo_db::sqlx::Error::Protocol(other.to_string())),
    }
}

/// Whether the caller's effective agent reaction setting is 「자유롭게」 (ADR-0200 증보 8 L10: the
/// narrower of the workspace key and the agent's column). A failed read is `false`.
async fn agent_reactions_free(pool: &PgPool, caller: HostedCaller) -> bool {
    let read = momo_db::with_tenant_tx(pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            momo_messaging::status_reaction::effective_mode_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
            )
            .await
        })
    })
    .await;
    match read {
        Ok(mode) => mode == momo_settings::AgentReactionsMode::Free,
        Err(error) => {
            tracing::error!(
                error = %error,
                route = "/v1/mcp/agent-port",
                "Agent Port agent reaction setting resolution failed"
            );
            false
        }
    }
}

async fn archived_caller(pool: &PgPool, caller: HostedCaller) -> Result<bool, DbError> {
    momo_db::with_tenant_tx(pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            momo_agent::is_agent_archived_in_tx(conn, caller.workspace_id, caller.agent_member_id)
                .await
        })
    })
    .await
}

async fn owner_only_caller(pool: &PgPool, caller: HostedCaller) -> Result<bool, DbError> {
    momo_db::with_tenant_tx(pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            momo_agent::agent_is_owner_only_in_tx(conn, caller.workspace_id, caller.agent_member_id)
                .await
        })
    })
    .await
}

async fn claude_subscription_blocked_caller(
    pool: &PgPool,
    caller: HostedCaller,
) -> Result<bool, DbError> {
    momo_db::with_tenant_tx(pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            momo_agent::agent_claude_subscription_blocked_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
                false,
            )
            .await
        })
    })
    .await
}

async fn hosted_identity(
    pool: &PgPool,
    caller: HostedCaller,
) -> Result<Option<HostedToolIdentity>, DbError> {
    momo_db::with_tenant_tx(pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            momo_auth::resolve_hosted_tool_identity_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
                caller.token_id,
            )
            .await
            .map_err(DbError::from)
        })
    })
    .await
}

/// Run one admitted tool call and answer on the wire.
///
/// The status and the body are built from **one** verdict, in one place, so a
/// 200 can never carry an error envelope (or the reverse).
///
/// Beside the answer: the closed call-trace token of a refusal whose cause the wire does not say
/// ([`ToolFailure::trace_reason`] — `oort_reaction_set`'s, ADR-0162 증보 8 R6 · R11), for the
/// `agent_port.call` row only.
pub(crate) async fn execute(
    state: &AppState,
    caller: HostedCaller,
    mut call: ToolCall,
) -> (momo_mcp::HttpResponse, Option<&'static str>) {
    // ADR-0200 증보 2026-10-15 T1: the server's own monotonic measure, from the
    // moment the dispatcher takes the call to the moment its verdict is known.
    let started = std::time::Instant::now();
    // ADR-0162 증보 22 WK4 (#8092): no key of oort gets into what people read.
    super::posted_keys::take_keys_out(call.tool.name, &mut call.arguments);
    // ADR-0162 증보 13 PX5 ② (#6760): a teammate's job's sealed handle opens the seven tools only.
    // ADR-0235 D8 · ADR-0162 증보 10 (#7755): a signal job's sealed handle opens the closed signal
    // tool list only, and signal-only tools require a signal lease handle. Both run before dispatch
    // so a refused call executes nothing and raises zero approval cards.
    let gate = match teammate_job_tool_gate(state, caller, &call).await {
        Some(failure) => Some(failure),
        None => signal_job_tool_gate(state, caller, &call).await,
    };
    let result = match call.tool.name {
        // The refused call reaches no tool below (execution 0).
        _ if gate.is_some() => Err(gate.unwrap_or(ToolFailure::Internal)),
        momo_mcp::TOOL_INBOX_READ => inbox_read(state, caller, &call.arguments).await,
        momo_mcp::TOOL_CONVERSATION_READ => conversation_read(state, caller, &call.arguments).await,
        momo_mcp::TOOL_MESSAGE_POST => message_post(state, caller, &call.arguments).await,
        momo_mcp::TOOL_JOBS_CLAIM => jobs_claim(state, caller, &call.arguments).await,
        momo_mcp::TOOL_JOB_START => job_start(state, caller, &call.arguments).await,
        momo_mcp::TOOL_JOB_RENEW => {
            job_lease(state, caller, &call.arguments, LeaseVerb::Renew).await
        }
        momo_mcp::TOOL_JOB_RELEASE => {
            job_lease(state, caller, &call.arguments, LeaseVerb::Release).await
        }
        momo_mcp::TOOL_RUN_EVENT => run_event(state, caller, &call.arguments).await,
        momo_mcp::TOOL_RUN_COMPLETE => run_complete(state, caller, &call.arguments).await,
        momo_mcp::TOOL_ACTION_PROPOSE => action_propose(state, caller, &call.arguments).await,
        momo_mcp::TOOL_ACTION_INITIATE => {
            crate::routes::agent_initiative::action_initiate(state, caller, &call.arguments).await
        }
        momo_mcp::TOOL_ACTION_CLAIM_SECRET => {
            action_claim_secret(state, caller, &call.arguments).await
        }
        momo_mcp::TOOL_CARD_SUGGEST => card_suggest(state, caller, &call.arguments).await,
        momo_mcp::TOOL_EXPRESSION_ASSEMBLE => {
            expression_assemble(state, caller, &call.arguments).await
        }
        momo_mcp::TOOL_PING => ping(state, caller, &call.arguments).await,
        momo_mcp::TOOL_PICTURE_UPLOAD_BEGIN => {
            picture_upload_begin(state, caller, &call.arguments).await
        }
        momo_mcp::TOOL_EXPRESSION_REGISTER => {
            expression_register(state, caller, &call.arguments).await
        }
        momo_mcp::TOOL_REACTION_SET => reaction_set(state, caller, &call.arguments).await,
        momo_mcp::TOOL_EXPRESSION_NAMES => expression_names(state, caller, &call.arguments).await,
        momo_mcp::TOOL_WAKE_SETUP => crate::routes::agent_wake::setup(state, caller).await,
        tool @ (momo_mcp::TOOL_MAP_SEARCH | momo_mcp::TOOL_MAP_READ) => {
            map_look(state, caller, tool, &call.arguments).await
        }
        _ => Err(ToolFailure::InvalidArguments),
    };
    // ADR-0162 증보 22 WK6 (#8092): the one tool the agent calls now, in the answers it works from.
    let result = match result {
        Ok(answer) => {
            let tool = call.tool.name;
            Ok(crate::routes::agent_wake::with_next(state, caller, tool, answer).await)
        }
        refused => refused,
    };
    let elapsed = started.elapsed();
    record_liveness(state, caller, call.tool.name, &result).await;
    record_tool_call(state, caller, &call, &result, elapsed).await;
    match result {
        Ok(structured) => (momo_mcp::tool_success(&call, structured), None),
        Err(failure) => (
            momo_mcp::tool_failure(&call, failure),
            failure.trace_reason(),
        ),
    }
}

// ---------------------------------------------------------------------------
// the teammate-job guard (ADR-0162 증보 13 PX5 · ADR-0193 D19 증보 T4, #6760)
// ---------------------------------------------------------------------------

/// The scope of the job a sealed handle names: one read for the three guards (closed tool
/// list · read intersection · reply place). An ordinary agent is `Unrestricted` after one
/// indexed read of its own `agent` row, so a team connection behaves exactly as before.
async fn handle_job_scope_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
    job_id: i64,
    run_id: Uuid,
) -> Result<momo_agent::teammate_call::JobScope, DbError> {
    let owner = momo_agent::teammate_call::personal_external_owner_in_tx(
        conn,
        caller.workspace_id,
        caller.agent_member_id,
    )
    .await?;
    if owner.is_none() {
        return Ok(momo_agent::teammate_call::JobScope::Unrestricted);
    }
    let payload = momo_outbox::hosted_job_payload_in_tx(
        conn,
        caller.workspace_id,
        caller.agent_member_id,
        job_id,
    )
    .await
    .map_err(DbError::from)?;
    let run_author =
        momo_agent::teammate_call::run_trigger_author_in_tx(conn, caller.workspace_id, run_id)
            .await?;
    Ok(momo_agent::teammate_call::job_scope(
        owner,
        payload.as_ref(),
        run_author,
    ))
}

/// PX5 ②: a call carrying a teammate's job's handle (`leaseHandle` or `handle` — the same sealed
/// value) to any tool outside the seven is refused before it runs: execution 0, one audit row
/// (tool name · run · connection · channel · caller, never an argument). `None` = not this
/// guard's business (no handle, one of the seven, a handle that does not open for this caller —
/// the tool's own handle check refuses that one as it always did).
///
/// The audit row and the verdict are one transaction: when it fails the call is refused too.
async fn teammate_job_tool_gate(
    state: &AppState,
    caller: HostedCaller,
    call: &ToolCall,
) -> Option<ToolFailure> {
    let tool = call.tool.name;
    if momo_agent::teammate_call::teammate_job_tool_allowed(tool) {
        return None;
    }
    let raw = ["leaseHandle", "handle"]
        .into_iter()
        .find_map(|key| call.arguments.get(key).and_then(Value::as_str))?;
    if raw.len() > 512 {
        return None;
    }
    let handle = decode_lease_handle(raw, state.agent_port.envelope_secret()).ok()?;
    if handle.workspace_id != caller.workspace_id
        || handle.agent_member_id != caller.agent_member_id
    {
        return None;
    }
    let (job_id, run_id, connection_id) = (handle.job_id, handle.run_id, handle.connection_id);
    let refused = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let scope = handle_job_scope_in_tx(conn, caller, job_id, run_id).await?;
            if !momo_agent::teammate_call::teammate_tool_refused(scope, tool) {
                return Ok(false);
            }
            momo_agent::teammate_call::record_teammate_job_refusal_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
                connection_id,
                run_id,
                scope,
                momo_agent::teammate_call::GUARD_TOOL,
                tool,
                Some(caller.token_id),
            )
            .await?;
            Ok(true)
        })
    })
    .await;
    match refused {
        Ok(false) => None,
        Ok(true) => Some(ToolFailure::HandleRefused),
        Err(error) => Some(internal("agent_port.teammate_job_gate", error)),
    }
}

/// ADR-0235 D8 · ADR-0162 증보 10 (#7755): enforce the closed tool list for signal lease handles
/// and require a live signal lease handle for any signal-only tool before any handler executes
/// (zero direct execution, zero approval cards).
async fn signal_job_tool_gate(
    state: &AppState,
    caller: HostedCaller,
    call: &ToolCall,
) -> Option<ToolFailure> {
    let tool = call.tool.name;
    let is_signal_only = momo_agent::signal::signal_port_only_tool(tool);
    if !is_signal_only && momo_agent::signal::signal_port_tool_allowed(tool) {
        return None;
    }
    let raw = ["leaseHandle", "handle"]
        .into_iter()
        .find_map(|key| call.arguments.get(key).and_then(Value::as_str));
    let Some(raw) = raw else {
        return is_signal_only.then_some(ToolFailure::HandleRefused);
    };
    if raw.len() > 512 {
        return is_signal_only.then_some(ToolFailure::HandleRefused);
    }
    let Ok(handle) = decode_lease_handle(raw, state.agent_port.envelope_secret()) else {
        return is_signal_only.then_some(ToolFailure::HandleRefused);
    };
    if handle.workspace_id != caller.workspace_id
        || handle.agent_member_id != caller.agent_member_id
    {
        return is_signal_only.then_some(ToolFailure::HandleRefused);
    }
    let (job_id, run_id) = (handle.job_id, handle.run_id);
    let verdict = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let mut is_signal =
                momo_agent::signal::is_signal_run_in_tx(conn, caller.workspace_id, run_id).await?;
            if !is_signal {
                if let Some(payload) = momo_outbox::hosted_job_payload_in_tx(
                    conn,
                    caller.workspace_id,
                    caller.agent_member_id,
                    job_id,
                )
                .await
                .map_err(DbError::from)?
                {
                    is_signal = momo_agent::signal::is_signal_payload(&payload);
                }
            }
            Ok(momo_agent::signal::evaluate_signal_port_call(
                is_signal, tool,
            ))
        })
    })
    .await;
    match verdict {
        Ok(momo_agent::signal::SignalPortToolVerdict::Allow) => None,
        Ok(
            momo_agent::signal::SignalPortToolVerdict::RefuseOutsideClosedList
            | momo_agent::signal::SignalPortToolVerdict::RefuseMissingSignalLease,
        ) => Some(ToolFailure::HandleRefused),
        Err(error) => Some(internal("agent_port.signal_job_gate", error)),
    }
}

/// Check whether `(run_id, job_id)` represents a signal run (checking both `agent_run.input` and
/// the outbox payload so neither can hide a signal job).
async fn is_signal_run_or_job_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    run_id: Uuid,
    job_id: i64,
) -> Result<bool, DbError> {
    if momo_agent::signal::is_signal_run_in_tx(conn, workspace_id, run_id).await? {
        return Ok(true);
    }
    if let Some(payload) =
        momo_outbox::hosted_job_payload_in_tx(conn, workspace_id, agent_member_id, job_id)
            .await
            .map_err(DbError::from)?
    {
        return Ok(momo_agent::signal::is_signal_payload(&payload));
    }
    Ok(false)
}

/// ADR-0235 D8 · ADR-0229 R84 (#7755): if `handle` names a signal run, enforce BOTH a live
/// non-expired lease (`gateway_lease_authorized(..., false)`) and the active signal scope
/// (`load_signal_run_scope_in_tx`: assigned active agent, active non-revoked address, unarchived
/// channel, live signal message, matching channel). Returns `Ok(Ok(None))` for non-signal runs.
async fn verify_live_signal_lease_and_scope_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
    handle: &LeaseHandle,
) -> Result<Result<Option<momo_agent::signal::SignalRunScope>, ToolFailure>, DbError> {
    if !is_signal_run_or_job_in_tx(
        conn,
        caller.workspace_id,
        caller.agent_member_id,
        handle.run_id,
        handle.job_id,
    )
    .await?
    {
        return Ok(Ok(None));
    }
    let Some(run) =
        momo_agent::lock_gateway_run_in_tx(conn, caller.workspace_id, handle.run_id).await?
    else {
        return Ok(Err(ToolFailure::Conflict));
    };
    let lease_snapshot = momo_outbox::lock_gateway_lease_in_tx(
        conn,
        caller.workspace_id,
        handle.run_id,
        run.agent_member_id,
        GatewayLeaseBinding {
            job_id: handle.job_id,
            lease_id: handle.lease_id,
        },
    )
    .await
    .map_err(DbError::from)?;
    if !momo_outbox::gateway_lease_authorized(lease_snapshot, handle.lease_id, false)
        || run.status.is_terminal()
    {
        return Ok(Err(ToolFailure::Conflict));
    }
    let Some(sig) = momo_agent::signal::load_signal_run_scope_in_tx(
        conn,
        caller.workspace_id,
        caller.agent_member_id,
        handle.run_id,
    )
    .await?
    else {
        return Ok(Err(ToolFailure::HandleRefused));
    };
    if sig.channel_id != handle.channel_id {
        return Ok(Err(ToolFailure::HandleRefused));
    }
    Ok(Ok(Some(sig)))
}

/// Narrow a handed-out signal job's `work.recentMessages` strictly to `thread_root_id` (the signal
/// message itself and its replies), dropping every other thread and every other address's signal
/// regardless of read tier or access-layer setting.
async fn narrow_work_snapshot_to_thread_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    thread_root_id: Uuid,
    work: &mut Value,
) -> Result<(), DbError> {
    let Some(snapshot) = work.get("recentMessages").and_then(Value::as_array) else {
        return Ok(());
    };
    let entry_id = |entry: &Value| {
        entry
            .get("message_id")
            .and_then(Value::as_str)
            .and_then(|raw| Uuid::parse_str(raw).ok())
    };
    let ids: Vec<Uuid> = snapshot.iter().filter_map(entry_id).collect();
    let allowed = message_ids_in_thread_in_tx(conn, channel_id, thread_root_id, &ids).await?;
    let kept: Vec<Value> = snapshot
        .iter()
        .filter(|entry| entry_id(entry).is_some_and(|id| allowed.contains(&id)))
        .cloned()
        .collect();
    work["recentMessages"] = Value::Array(kept);
    Ok(())
}

// ---------------------------------------------------------------------------
// oort_expression_register (ADR-0218 증보 13 §19, #6069)
// ---------------------------------------------------------------------------

fn register_refusal(refusal: momo_expressions::self_register::Refusal) -> ToolFailure {
    use momo_expressions::self_register::Refusal;
    use momo_mcp::RegisterRefusal as Wire;
    ToolFailure::RegisterRefused(match refusal {
        Refusal::NotAllowed(_) => Wire::NotAllowed,
        Refusal::DailyCap => Wire::DailyCap,
        Refusal::AttemptCap => Wire::AttemptCap,
        Refusal::PeriodCap => Wire::PeriodCap,
        Refusal::StoreCap => Wire::StoreCap,
        Refusal::MediaInvalid => Wire::MediaInvalid,
        Refusal::NameReserved => Wire::NameReserved,
        Refusal::Quota => Wire::Quota,
        Refusal::InFlight => Wire::InFlight,
        Refusal::InvalidArguments => return ToolFailure::InvalidArguments,
    })
}

/// `oort_expression_register` — ONE team expression an approved agent made itself, without a card.
///
/// 1. the arguments' own shape (closed keys by the schema; the name rule; strict base64 within 1 MiB) —
///    nothing counted, nothing written;
/// 2. **first transaction**: the connection and `workspace:propose`, then
///    [`momo_expressions::self_register::begin_in_tx`] — the standing (grant · switch · server setting ·
///    granter · agent · connection pin), a replay of the same `clientRequestId`, the ceilings **before the
///    decoder** and a `pending` row that counts as an attempt;
/// 3. the decode, outside any transaction (D2), through the same re-encoding as every road;
/// 4. **second transaction**: [`momo_expressions::self_register::finish_in_tx`] — everything again under
///    the agent's lock, then the registration and the settled row.
///
/// No message, run, card, approval or DM is written (Y2.3 「등록은 메시지를 쓰지 않는다」).
async fn expression_register(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    use base64::Engine as _;
    use momo_expressions::media;
    use momo_expressions::self_register::{self, Begin, Prepared, Refusal};

    let started = std::time::Instant::now();
    let args = arguments(arguments_value)?;
    let client_request_id = required_uuid(args, "clientRequestId")?;
    let name = required_str(args, "name", 30)?.to_string();
    let display_name = required_str(args, "displayName", 160)?.to_string();
    let tags: Vec<String> = match args.get("tags") {
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| item.as_str().map(str::to_string))
            .collect::<Option<Vec<_>>>()
            .ok_or(ToolFailure::InvalidArguments)?,
        _ => return Err(ToolFailure::InvalidArguments),
    };
    let image = args
        .get("image")
        .and_then(Value::as_object)
        .ok_or(ToolFailure::InvalidArguments)?;
    if image.get("source").and_then(Value::as_str) != Some("generated") {
        return Err(ToolFailure::InvalidArguments);
    }
    let data = image
        .get("dataBase64")
        .and_then(Value::as_str)
        .ok_or(ToolFailure::InvalidArguments)?;
    let prompt = image
        .get("prompt")
        .and_then(Value::as_str)
        .filter(|prompt| momo_expressions::action::valid_prompt(prompt))
        .ok_or(ToolFailure::InvalidArguments)?
        .to_string();
    let meta = momo_expressions::Metadata {
        name,
        display_name,
        tags,
        subject_member_id: None,
    };
    // The name rule and the tags, before anything is counted (a reserved standard name is the library's
    // own refusal, judged with the permanent names in the second transaction).
    if let Err(momo_expressions::Error::Invalid) = meta.validate() {
        return Err(ToolFailure::InvalidArguments);
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| ToolFailure::InvalidArguments)?;
    if bytes.len() > self_register::PICTURE_BYTES {
        return Err(ToolFailure::InvalidArguments);
    }
    let server_setting_on = crate::routes::expressions::agent_keys(state);

    const REGISTER_ATTEMPTS: u32 = 2;

    let mut attempt = 1;
    let begun = loop {
        let outcome =
            momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
                Box::pin(async move {
                    // **The agent's own lock first** (#6137, the review's 「같은 에이전트 잠금」): the advisory key the
                    // unasked-card door and a person's proposal already take before any share lock. The daily
                    // count is shared with the unasked `expression.create` cards (Y3 하루 개수), so the two doors'
                    // count-then-write must not interleave; and taken before `authorize_in_tx`'s `FOR SHARE` on the
                    // agent's member row, it keeps two calls of one agent from both holding that share and then
                    // both asking for the row lock `standing_in_tx` takes (a share-to-exclusive upgrade).
                    momo_agent::initiative::lock_agent_initiative_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                    )
                    .await?;
                    let identity =
                        match authorize_in_tx(conn, caller, momo_auth::SCOPE_WORKSPACE_PROPOSE)
                            .await?
                        {
                            Ok(identity) => identity,
                            Err(failure) => return Ok(Err(failure)),
                        };
                    let who = register_caller(caller, &identity);
                    let begun =
                        self_register::begin_in_tx(conn, who, client_request_id, server_setting_on)
                            .await
                            .map_err(expression_db_error)?;
                    Ok(Ok((who, begun)))
                })
            })
            .await;
        match outcome {
            Err(error)
                if attempt < REGISTER_ATTEMPTS
                    && crate::routes::agent_initiative::is_deadlock_victim(&error) =>
            {
                attempt += 1;
                tracing::warn!(
                    "agent port register (begin) was the victim of a deadlock; running it once more"
                );
            }
            other => {
                break other
                    .map_err(|error| internal("agent_port.expression_register", error))??;
            }
        }
    };
    let (who, begun) = begun;
    let call = match begun {
        Begin::Refused(refusal) | Begin::Replay(Err(refusal)) => {
            return Err(register_refusal(refusal))
        }
        Begin::Replay(Ok(expression_id)) => {
            return Ok(json!({"expressionId": expression_id, "replayed": true}))
        }
        Begin::Proceed { call } => call,
    };

    // The decode, outside any transaction (D2). The bytes decide the format, never the declared mime.
    let remaining = momo_expressions::action::PREPARE_DEADLINE.saturating_sub(started.elapsed());
    let picture = if media::sniff(&bytes) != media::Sniffed::Image {
        Err(Refusal::MediaInvalid)
    } else {
        match media::process_waiting(bytes, remaining, state.expression_rendition_table).await {
            Ok(processed) => Ok(Prepared {
                meta,
                prompt,
                media: processed,
            }),
            // Both decoder slots taken: the server's state, not the picture's. The attempt never
            // reached the decoder, so its row goes and nothing is counted.
            Err(media::Rejected::Busy) => {
                let forgot =
                    momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
                        Box::pin(async move {
                            self_register::forget_unreached_in_tx(conn, who, call)
                                .await
                                .map_err(expression_db_error)
                        })
                    })
                    .await;
                if let Err(error) = forgot {
                    tracing::warn!(error = %error, "agent port register: busy attempt row not removed");
                }
                return Err(ToolFailure::Unavailable);
            }
            Err(_) => Err(Refusal::MediaInvalid),
        }
    };

    // A transaction that lost a lock cycle (`40P01`, #6145 review L3) rolled everything back, leaving
    // the `pending` call row untouched; run once more, matching `agent_initiative::run_initiate`.
    let mut attempt = 1;
    let finished = loop {
        let picture = picture.clone();
        let outcome =
            momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
                Box::pin(async move {
                    momo_agent::initiative::lock_agent_initiative_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                    )
                    .await?;
                    // Y2.4 5 again, in the registering transaction (review M2): the credential is still live
                    // and not revoked, the connection still active and proved, and still the one the first
                    // transaction proved. The decode sat between the two.
                    let credential_stands =
                        match authorize_in_tx(conn, caller, momo_auth::SCOPE_WORKSPACE_PROPOSE)
                            .await?
                        {
                            Ok(identity) => identity.connection_id == who.connection,
                            Err(_) => false,
                        };
                    self_register::finish_in_tx(
                        conn,
                        who,
                        call,
                        server_setting_on,
                        credential_stands,
                        picture,
                    )
                    .await
                    .map_err(expression_db_error)
                })
            })
            .await;
        match outcome {
            Err(error)
                if attempt < REGISTER_ATTEMPTS
                    && crate::routes::agent_initiative::is_deadlock_victim(&error) =>
            {
                attempt += 1;
                tracing::warn!(
                    "agent port register (finish) was the victim of a deadlock; running it once more"
                );
            }
            other => {
                break other.map_err(|error| internal("agent_port.expression_register", error))?;
            }
        }
    };
    finished.map_err(register_refusal)
}

// ---------------------------------------------------------------------------
// liveness (ADR-0200 D4, #3742)
// ---------------------------------------------------------------------------

/// Record what this call proves about the runtime on the other end, in a SECOND small
/// transaction after the tool's own has settled: a liveness write must never decide a
/// tool's outcome, and a failed tool must still be able to say it was refused.
///
/// * a success refreshes `last_tool_call_at`, plus the work signal it earned — an
///   inbox read, a claim that actually took a job, a run event/complete/propose;
/// * a refusal that is about the CONNECTION (`unavailable`, `not_authorized`) is kept
///   as a closed code so a person debugging "Agent Port unavailable" has something to
///   read. A lost lease or a bad argument is the agent's own flow, not a connection
///   fault, and does not flip the state to `error`.
///
/// Throttled to one write per column per 30 s inside the statement, so a polling
/// agent is nearly free. Best effort: a failure is logged and never reaches the wire.
/// A liveness write that cannot finish in this long is dropped (and logged): the tool
/// has already settled, and a slow database must not become a slow tool response.
const LIVENESS_WRITE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

async fn record_liveness(
    state: &AppState,
    caller: HostedCaller,
    tool: &str,
    outcome: &Result<Value, ToolFailure>,
) {
    use momo_agent::Touch;
    let write = match outcome {
        Ok(structured) => {
            let touch = match tool {
                momo_mcp::TOOL_INBOX_READ => Touch {
                    inbox_read: true,
                    ..Touch::default()
                },
                momo_mcp::TOOL_JOBS_CLAIM
                    if structured["jobs"]
                        .as_array()
                        .is_some_and(|jobs| !jobs.is_empty()) =>
                {
                    Touch {
                        claim: true,
                        ..Touch::default()
                    }
                }
                // #3831: a start that returned a job is a claim (when it took one
                // rather than re-entered one) and a run event (when the start
                // report landed); `job: null` proves only that the call worked.
                momo_mcp::TOOL_JOB_START if structured["job"].is_object() => Touch {
                    claim: structured["resumed"] == json!(false),
                    run_event: structured["started"] == json!(true),
                    ..Touch::default()
                },
                momo_mcp::TOOL_RUN_EVENT
                | momo_mcp::TOOL_RUN_COMPLETE
                | momo_mcp::TOOL_ACTION_PROPOSE => Touch {
                    run_event: true,
                    ..Touch::default()
                },
                _ => Touch::default(),
            };
            tokio::time::timeout(
                LIVENESS_WRITE_TIMEOUT,
                momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
                    Box::pin(async move {
                        momo_agent::record_tool_success_in_tx(
                            conn,
                            caller.workspace_id,
                            caller.agent_member_id,
                            caller.token_id,
                            touch,
                        )
                        .await
                    })
                }),
            )
            .await
        }
        // A refusal of the unasked-card door is the door doing its job (the owner has not
        // opened it, a limit was reached): it says nothing about the CONNECTION, and recording
        // it would turn the connection `error` for a person reading the connection card.
        Err(_) if tool == momo_mcp::TOOL_ACTION_INITIATE => return,
        // Same for the register door (ADR-0218 증보 13 §19, #6069): a closed grant, a ceiling or a refused
        // picture is the door doing its job, not the connection failing.
        Err(_) if tool == momo_mcp::TOOL_EXPRESSION_REGISTER => return,
        // Same for the agent's own reaction (ADR-0162 증보 8): a refused message, emoji, limit or run is
        // the door doing its job, not the connection failing.
        Err(_) if momo_mcp::AGENT_REACTION_TOOLS.contains(&tool) => return,
        Err(failure @ (ToolFailure::Unavailable | ToolFailure::NotAuthorized)) => {
            let code = if *failure == ToolFailure::Unavailable {
                "unavailable"
            } else {
                "not_authorized"
            };
            tokio::time::timeout(
                LIVENESS_WRITE_TIMEOUT,
                momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
                    Box::pin(async move {
                        momo_agent::record_tool_error_in_tx(
                            conn,
                            caller.workspace_id,
                            caller.agent_member_id,
                            caller.token_id,
                            code,
                        )
                        .await
                    })
                }),
            )
            .await
        }
        Err(_) => return,
    };
    match write {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            tracing::warn!(error = %error, tool, "agent port liveness write failed");
        }
        Err(_) => tracing::warn!(tool, "agent port liveness write timed out"),
    }
}

// ---------------------------------------------------------------------------
// tool_call ledger (ADR-0200 증보 2026-10-15 T1~T3, #3840)
// ---------------------------------------------------------------------------

/// The argument a handle-taking tool carries its sealed lease handle in. `None` for
/// a tool that takes none (its call points at no run unless it hands a job out).
fn handle_argument(tool: &str) -> Option<&'static str> {
    match tool {
        momo_mcp::TOOL_JOB_START
        | momo_mcp::TOOL_JOB_RENEW
        | momo_mcp::TOOL_JOB_RELEASE
        | momo_mcp::TOOL_RUN_EVENT
        | momo_mcp::TOOL_RUN_COMPLETE => Some("leaseHandle"),
        // ADR-0186 D2 names the field `handle`; the value is the same sealed handle.
        momo_mcp::TOOL_ACTION_PROPOSE
        | momo_mcp::TOOL_ACTION_CLAIM_SECRET
        | momo_mcp::TOOL_EXPRESSION_ASSEMBLE
        | momo_mcp::TOOL_CARD_SUGGEST
        | momo_mcp::TOOL_REACTION_SET
        | momo_mcp::TOOL_EXPRESSION_NAMES
        | momo_mcp::TOOL_MAP_SEARCH
        | momo_mcp::TOOL_MAP_READ => Some("handle"),
        _ => None,
    }
}

/// The runs ONE call points at, and nothing inferred (T2):
///
/// * the run inside the sealed handle the caller passed, when the handle opens under
///   this server's secret and names this workspace and this agent — even if the tool
///   then refused (a lost lease is still that agent's call on that run);
/// * the run of every job the call handed out (`oort_jobs_claim`, `oort_job_start`),
///   read back from the handles in the answer the agent is about to receive.
///
/// A call with neither (inbox/conversation read, message post, ping, an unopenable
/// handle, a claim that took nothing) points at no run and is not recorded. No
/// "it must be the one lease it holds" guess: this ledger exists to stop guessing.
fn attributed_runs(
    secret: &str,
    caller: HostedCaller,
    call: &ToolCall,
    result: &Result<Value, ToolFailure>,
) -> Vec<Uuid> {
    let mut raw_handles: Vec<&str> = Vec::new();
    if let Some(field) = handle_argument(call.tool.name) {
        if let Some(raw) = call.arguments.get(field).and_then(Value::as_str) {
            raw_handles.push(raw);
        }
    }
    if let Ok(structured) = result {
        match call.tool.name {
            momo_mcp::TOOL_JOBS_CLAIM => {
                if let Some(jobs) = structured["jobs"].as_array() {
                    raw_handles.extend(jobs.iter().filter_map(|job| job["leaseHandle"].as_str()));
                }
            }
            momo_mcp::TOOL_JOB_START => {
                raw_handles.extend(structured["job"]["leaseHandle"].as_str());
            }
            _ => {}
        }
    }
    let mut runs: Vec<Uuid> = Vec::new();
    for raw in raw_handles {
        if raw.len() > 512 {
            continue;
        }
        let Ok(handle) = decode_lease_handle(raw, secret) else {
            continue;
        };
        if handle.workspace_id != caller.workspace_id
            || handle.agent_member_id != caller.agent_member_id
        {
            continue;
        }
        if !runs.contains(&handle.run_id) {
            runs.push(handle.run_id);
        }
    }
    runs
}

/// Record the call on the run(s) it points at: name, server-measured duration, `ok` or
/// the closed failure code — never arguments, bodies or the handle (T1).
///
/// A SEPARATE short tenant transaction after the tool's own has settled, under the
/// same 2 s ceiling as the liveness write: the record is an observation, not a state
/// transition, so it must never decide, delay past that ceiling, or change the
/// tool's answer. Any failure is logged and dropped.
async fn record_tool_call(
    state: &AppState,
    caller: HostedCaller,
    call: &ToolCall,
    result: &Result<Value, ToolFailure>,
    elapsed: std::time::Duration,
) {
    let tool = call.tool.name;
    // The closed server-side list (T1): only a catalog name is ever written.
    if !momo_mcp::TOOL_CATALOG
        .iter()
        .any(|known| known.name == tool)
    {
        return;
    }
    let runs = attributed_runs(state.agent_port.envelope_secret(), caller, call, result);
    if runs.is_empty() {
        return;
    }
    let code = match result {
        Ok(_) => "ok",
        Err(failure) => failure.code(),
    };
    let duration_ms = i32::try_from(elapsed.as_millis())
        .unwrap_or(i32::MAX)
        .min(momo_agent::TOOL_CALL_DURATION_MS_MAX);
    let write = tokio::time::timeout(
        LIVENESS_WRITE_TIMEOUT,
        momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                for run_id in runs {
                    momo_agent::record_tool_call_in_tx(
                        conn,
                        caller.workspace_id,
                        run_id,
                        caller.agent_member_id,
                        tool,
                        duration_ms,
                        code,
                    )
                    .await?;
                }
                Ok(())
            })
        }),
    )
    .await;
    match write {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            tracing::warn!(error = %error, tool, "agent port tool_call record failed");
        }
        Err(_) => tracing::warn!(tool, "agent port tool_call record timed out"),
    }
}

// ---------------------------------------------------------------------------
// oort_ping — "I am alive", and nothing else
// ---------------------------------------------------------------------------

/// ADR-0200 D4-5. Rides `agent:inbox:read`, takes no connection or agent from the
/// arguments (it can only ever write the caller's own connection row), stores a closed
/// two-value state, and answers `recorded: false` instead of an error inside the 30 s
/// window so a retry loop is never taught that a limit exists by failing.
async fn ping(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let ping_state = match optional_str(args, "state", 16)? {
        None => momo_agent::PingState::Idle,
        Some(raw) => momo_agent::PingState::from_wire(raw).ok_or(ToolFailure::InvalidArguments)?,
    };
    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_AGENT_INBOX_READ).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            let recorded = momo_agent::record_ping_in_tx(
                conn,
                caller.workspace_id,
                identity.connection_id,
                caller.agent_member_id,
                ping_state,
            )
            .await?;
            Ok(Ok(recorded))
        })
    })
    .await
    .map_err(|error| internal("agent_port.ping", error))?;
    let recorded = outcome?;
    Ok(json!({
        "status": "ok",
        "recorded": recorded,
        "serverTimeMs": crate::routes::shared::epoch_ms(chrono::Utc::now()),
        "minIntervalSeconds": 30,
    }))
}

// ---------------------------------------------------------------------------
// argument readers — every one of them fail-closed on shape
// ---------------------------------------------------------------------------

pub(crate) fn arguments(value: &Value) -> Result<&Map<String, Value>, ToolFailure> {
    value.as_object().ok_or(ToolFailure::InvalidArguments)
}

pub(crate) fn optional_uuid(
    args: &Map<String, Value>,
    key: &str,
) -> Result<Option<Uuid>, ToolFailure> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => Uuid::parse_str(raw)
            .map(Some)
            .map_err(|_| ToolFailure::InvalidArguments),
        Some(_) => Err(ToolFailure::InvalidArguments),
    }
}

/// An optional array of uuids (ADR-0151 증보 10 P6: `attachmentIds`). Absent or `null` is empty; anything
/// that is not an array of uuid strings is refused (the published schema says so too).
/// PX5 ① (ADR-0162 증보 13, #7206 r1 H1): a teammate's job's post may point only inside the called
/// channel (still approved) ∩ what the caller reads now — judged by the same statement as any pick, with
/// the agent's range narrowed to that one channel.
async fn teammate_picks_readable_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
    identity: &HostedToolIdentity,
    scope: momo_agent::teammate_call::JobScope,
    picks: &[(MessageRefKind, Uuid)],
) -> Result<bool, DbError> {
    let momo_agent::teammate_call::JobScope::Teammate {
        invoker_member_id: Some(invoker),
        channel_id: Some(called),
    } = scope
    else {
        return Ok(false);
    };
    if !identity.approved_channel_ids.contains(&called)
        || !momo_agent::teammate_call::member_reads_channel_now_in_tx(
            conn,
            caller.workspace_id,
            called,
            invoker,
        )
        .await?
    {
        return Ok(false);
    }
    let reader = momo_messaging::RefViewer::Agent {
        member_id: caller.agent_member_id,
        approved_channel_ids: &[called],
    };
    momo_messaging::picked_refs_readable_in_tx(conn, caller.workspace_id, reader, picks).await
}

/// `oort_message_post.refs` (ADR-0226 D4, #7206): 1 ~ 5 `{kind, id}`, the N-th answering `{{ref:N}}`.
fn optional_ref_picks(
    args: &Map<String, Value>,
) -> Result<Vec<(MessageRefKind, Uuid)>, ToolFailure> {
    let items = match args.get("refs") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(items))
            if (1..=momo_messaging::MAX_PICKED_REFS).contains(&items.len()) =>
        {
            items
        }
        Some(_) => return Err(ToolFailure::InvalidArguments),
    };
    items
        .iter()
        .map(|item| {
            let kind = item.get("kind").and_then(Value::as_str);
            let id = item.get("id").and_then(Value::as_str);
            kind.and_then(MessageRefKind::from_db_label)
                .zip(id.and_then(|raw| Uuid::parse_str(raw).ok()))
                .ok_or(ToolFailure::InvalidArguments)
        })
        .collect()
}

fn optional_uuid_list(args: &Map<String, Value>, key: &str) -> Result<Vec<Uuid>, ToolFailure> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .and_then(|raw| Uuid::parse_str(raw).ok())
                    .ok_or(ToolFailure::InvalidArguments)
            })
            .collect(),
        Some(_) => Err(ToolFailure::InvalidArguments),
    }
}

pub(crate) fn required_uuid(args: &Map<String, Value>, key: &str) -> Result<Uuid, ToolFailure> {
    optional_uuid(args, key)?.ok_or(ToolFailure::InvalidArguments)
}

fn optional_i64(args: &Map<String, Value>, key: &str) -> Result<Option<i64>, ToolFailure> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_i64()
            .map(Some)
            .ok_or(ToolFailure::InvalidArguments),
        Some(_) => Err(ToolFailure::InvalidArguments),
    }
}

pub(crate) fn optional_str<'a>(
    args: &'a Map<String, Value>,
    key: &str,
    max_bytes: usize,
) -> Result<Option<&'a str>, ToolFailure> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) if raw.len() <= max_bytes => Ok(Some(raw.as_str())),
        Some(_) => Err(ToolFailure::InvalidArguments),
    }
}

pub(crate) fn required_str<'a>(
    args: &'a Map<String, Value>,
    key: &str,
    max_bytes: usize,
) -> Result<&'a str, ToolFailure> {
    optional_str(args, key, max_bytes)?
        .filter(|value| !value.is_empty())
        .ok_or(ToolFailure::InvalidArguments)
}

/// A domain refusal → its wire answer.
///
/// The mapping is by status, not by message, because the messages are written
/// for humans reading an API and this surface must not hand a hosted adapter a
/// sentence that answers a question it was not allowed to ask.
pub(crate) fn failure_of(error: &ApiError) -> ToolFailure {
    match error.status {
        StatusCode::BAD_REQUEST => ToolFailure::InvalidArguments,
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => ToolFailure::NotAuthorized,
        StatusCode::NOT_FOUND => ToolFailure::Unavailable,
        StatusCode::CONFLICT => ToolFailure::Conflict,
        _ => ToolFailure::Internal,
    }
}

/// [`failure_of`] for a refusal raised while judging a LEASE-bound call (a run event or
/// completion): a 401/403 there is the run or lease not being this caller's — the
/// agent's own flow, answered on the wire exactly as before — while the connection
/// itself was already proved by `authorize_in_tx` (#3903).
fn lease_failure_of(error: &ApiError) -> ToolFailure {
    match failure_of(error) {
        ToolFailure::NotAuthorized => ToolFailure::HandleRefused,
        other => other,
    }
}

/// A transaction failure → `Internal`, with the cause logged and nothing about
/// it on the wire.
pub(crate) fn internal(context: &str, error: DbError) -> ToolFailure {
    tracing::error!(error = %error, context, "Agent Port tool transaction failed");
    ToolFailure::Internal
}

pub(crate) fn has_scope(identity: &HostedToolIdentity, scope: &str) -> bool {
    identity.token_scopes.iter().any(|value| value == scope)
        && identity.approved_scopes.iter().any(|value| value == scope)
}

/// The product's own guide takes `agent:port:connect` on both halves beside its tools' `messages:read` (ADR-0230 D2 4).
/// The tables keep every hosted connection and credential from being without it; this does not lean on them.
fn guide_in_view(
    view: momo_mcp::ToolView,
    on: bool,
    identity: &HostedToolIdentity,
) -> momo_mcp::ToolView {
    if on && has_scope(identity, momo_auth::SCOPE_AGENT_PORT_CONNECT) {
        view
    } else {
        view.without(&momo_mcp::MAP_TOOLS)
    }
}

/// Re-prove the connection inside the caller's own transaction and require one
/// scope on both halves of the intersection.
pub async fn authorize_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
    scope: &str,
) -> Result<Result<HostedToolIdentity, ToolFailure>, DbError> {
    if momo_agent::is_agent_archived_in_tx(conn, caller.workspace_id, caller.agent_member_id)
        .await?
    {
        return Ok(Err(ToolFailure::NotAuthorized));
    }
    let identity = momo_auth::resolve_hosted_tool_identity_in_tx(
        conn,
        caller.workspace_id,
        caller.agent_member_id,
        caller.token_id,
    )
    .await
    .map_err(DbError::from)?;
    let Some(identity) = identity else {
        return Ok(Err(ToolFailure::NotAuthorized));
    };
    if !has_scope(&identity, scope) {
        return Ok(Err(ToolFailure::NotAuthorized));
    }
    Ok(Ok(identity))
}

// ---------------------------------------------------------------------------
// oort_inbox_read
// ---------------------------------------------------------------------------

async fn inbox_read(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    // The same ceiling the published input schema declares (`tools.rs`); a
    // reader bound looser than the advertised one would accept an argument the
    // client was told was invalid.
    let cursor = optional_str(args, "cursor", MAX_CURSOR_BYTES)?.map(str::to_string);
    let limit = optional_i64(args, "limit")?.unwrap_or(HOSTED_INBOX_LIMIT_DEFAULT);
    // ADR-0162 증보 10 D4 (#6856): an optional wait, 0..=25 s, measured from now. Absent or 0 is
    // the read it always was; with the operator's switch off it is ignored.
    let wait_seconds = optional_i64(args, "waitSeconds")?.unwrap_or(0);
    if !(0..=crate::inbox_wait::WAIT_SECONDS_MAX).contains(&wait_seconds) {
        return Err(ToolFailure::InvalidArguments);
    }
    let deadline =
        tokio::time::Instant::now() + std::time::Duration::from_secs(wait_seconds.unsigned_abs());
    let room = (wait_seconds > 0 && state.inbox_wait.config().enabled)
        .then(|| std::sync::Arc::clone(&state.inbox_wait));

    let (mut page, mut origins, place) =
        inbox_read_once(state, caller, cursor.clone(), limit, room).await?;
    if let Some(place) = place {
        // Parked with no transaction open and no pool connection held. Nothing to read yet — and
        // nothing more behind a hidden-only page — is the only reason to park.
        while page.events.is_empty() && !page.has_more {
            let end = place.wait(deadline).await;
            // Every answer after a wait comes from a NEW transaction that proves the connection,
            // its scope and its channel approvals again (a revoked connection gets the refusal, a
            // withdrawn channel's rows are left out). Only shutdown answers the empty page held.
            let recheck = !matches!(end, crate::inbox_wait::WaitEnd::ShuttingDown);
            if !recheck {
                break;
            }
            let (next, next_origins, _) =
                inbox_read_once(state, caller, cursor.clone(), limit, None).await?;
            page = next;
            origins = next_origins;
            if end == crate::inbox_wait::WaitEnd::TimedOut || !state.inbox_wait.is_listening() {
                break;
            }
        }
    }
    Ok(project_inbox_page(page, &origins))
}

/// One inbox page in one tenant transaction (HAP-E4). With `room`, the connection's waiting place
/// is taken inside that transaction **before** the page is read, so a row committed after the
/// read's snapshot still wakes it (#6856); the place is `None` when it could not be taken.
async fn inbox_read_once(
    state: &AppState,
    caller: HostedCaller,
    cursor: Option<String>,
    limit: i64,
    room: Option<std::sync::Arc<crate::inbox_wait::InboxWaitHub>>,
) -> Result<
    (
        momo_messaging::HostedInboxPage,
        std::collections::BTreeMap<Uuid, MessageOrigin>,
        Option<crate::inbox_wait::WaitSlot>,
    ),
    ToolFailure,
> {
    let secret = state.agent_port.envelope_secret().to_string();
    let access_layer_enabled = state.channel_access_layer_enabled;

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_AGENT_INBOX_READ).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            let place =
                room.and_then(|room| room.try_enter(caller.workspace_id, identity.connection_id));
            // ADR-0229 D1-6 · D3 (#7437): judge each approved channel's read floor up front so
            // `list_hosted_inbox_within_floors_in_tx` filters message events *before* slicing
            // `limit` and deciding `has_more`.
            let mut floor_cache = ReadFloorCache::default();
            let mut channel_floors = std::collections::HashMap::new();
            for &channel_id in &identity.approved_channel_ids {
                if let Some(floor) = floor_cache
                    .floor_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                        channel_id,
                        access_layer_enabled,
                    )
                    .await?
                {
                    channel_floors.insert(channel_id, floor);
                }
            }
            // HAP-E4 answers a stale, forged or foreign cursor with the same
            // `Unavailable` an inactive connection gets. That is deliberate and
            // it is also the cursor-secret rotation contract: an agent whose
            // cursor stops opening must re-establish, never silently restart
            // from the beginning and replay the whole ledger.
            let page = match list_hosted_inbox_within_floors_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
                identity.connection_id,
                cursor.as_deref(),
                limit,
                &secret,
                &channel_floors,
            )
            .await?
            {
                Ok(page) => page,
                Err(_) => return Ok(Err(ToolFailure::Unavailable)),
            };
            // ADR-0229 R22 (#6666): the page hides the job references of an archived
            // channel, so an agent that only reads its inbox would never claim them. Close
            // those jobs here (run `cancelled`, job `done`) — the claim's own closure —
            // and take their status eyes off, in this transaction, after the page's
            // authority locks (the claim's order) and only for a page that was served.
            momo_outbox::close_archived_channel_jobs_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
            )
            .await
            .map_err(DbError::from)?;
            momo_messaging::status_reaction::on_agent_jobs_released_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
            )
            .await?;
            // ADR-0162 addendum (#6710): resolve server-stored origin facts for visible message
            // events inside the same tenant transaction (body/props/arguments are never trusted).
            let message_ids: Vec<Uuid> = page
                .events
                .iter()
                .filter_map(|event| event.source_message_id)
                .collect();
            let origins =
                list_message_origins_in_tx(conn, caller.workspace_id, &message_ids).await?;
            Ok(Ok((page, origins, place)))
        })
    })
    .await
    .map_err(|error| internal("agent_port.inbox_read", error))?;
    outcome
}

/// The wire shape of one inbox page — unchanged by #6856 (no waiting hint is added).
fn project_inbox_page(
    page: momo_messaging::HostedInboxPage,
    origins: &std::collections::BTreeMap<Uuid, MessageOrigin>,
) -> Value {
    let events: Vec<Value> = page
        .events
        .iter()
        .map(|event| {
            let mut projected = Map::new();
            projected.insert("kind".into(), json!(event.event_kind));
            if let Some(channel_id) = event.source_channel_id {
                projected.insert("channelId".into(), json!(channel_id));
            }
            if let Some(message_id) = event.source_message_id {
                projected.insert("messageId".into(), json!(message_id));
                let origin = origins
                    .get(&message_id)
                    .cloned()
                    .unwrap_or_else(MessageOrigin::unknown_external);
                projected.insert("origin".into(), json!(origin));
            }
            if let Some(seq) = event.source_message_seq {
                projected.insert("messageSeq".into(), json!(seq));
            }
            // `source_outbox_id` and `inbox_seq` are deliberately absent: the
            // first is a job row id (lease internals) and the second is the
            // connection-local sequence the opaque cursor exists to hide.
            Value::Object(projected)
        })
        .collect();
    json!({
        "events": events,
        "nextCursor": page.next_cursor,
        "hasMore": page.has_more,
    })
}

// ---------------------------------------------------------------------------
// oort_conversation_read
// ---------------------------------------------------------------------------

async fn conversation_read(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let channel_id = required_uuid(args, "channelId")?;
    let before = optional_i64(args, "before")?;
    let after = optional_i64(args, "after")?;
    let limit = clamp_history_limit(optional_i64(args, "limit")?);
    let cursor = HistoryCursor::from_query(before, after);
    let message_refs_enabled = state.message_refs_enabled;
    let access_layer_enabled = state.channel_access_layer_enabled;
    // ADR-0162 증보 13 PX5 ① (#6760): the sealed handle of the job this read is for. Optional —
    // without it the read is exactly what it always was (the connection's approved range, PX5 ④).
    let raw_handle = optional_str(args, "leaseHandle", 512)?
        .filter(|raw| !raw.is_empty())
        .map(str::to_string);
    let secret = state.agent_port.envelope_secret().to_string();

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_MESSAGES_READ).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            // PX5 ①: with a teammate's job's handle the read is the called channel ∩ what the
            // caller can read NOW, judged again on every call; outside it, the same answer a
            // missing channel gets, plus one audit row.
            let mut signal_thread_root: Option<Uuid> = None;
            if let Some(raw) = raw_handle.as_deref() {
                let handle = match bound_handle(&identity, caller, raw, &secret) {
                    Ok(handle) => handle,
                    Err(failure) => return Ok(Err(failure)),
                };
                // ADR-0235 D8 · ADR-0229 R84 (#7755): a signal lease handle reads ONLY its own
                // signal message and thread while the lease is live, the channel is unarchived,
                // and this agent is the active assigned agent of that signal's address.
                if momo_agent::signal::is_signal_run_in_tx(conn, caller.workspace_id, handle.run_id)
                    .await?
                {
                    let Some(run) = momo_agent::lock_gateway_run_in_tx(
                        conn,
                        caller.workspace_id,
                        handle.run_id,
                    )
                    .await?
                    else {
                        return Ok(Err(ToolFailure::Unavailable));
                    };
                    let lease_snapshot = momo_outbox::lock_gateway_lease_in_tx(
                        conn,
                        caller.workspace_id,
                        handle.run_id,
                        run.agent_member_id,
                        GatewayLeaseBinding {
                            job_id: handle.job_id,
                            lease_id: handle.lease_id,
                        },
                    )
                    .await
                    .map_err(DbError::from)?;
                    if !momo_outbox::gateway_lease_authorized(
                        lease_snapshot,
                        handle.lease_id,
                        false,
                    ) || run.status.is_terminal()
                    {
                        return Ok(Err(ToolFailure::Conflict));
                    }
                    let Some(sig) = momo_agent::signal::load_signal_run_scope_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                        handle.run_id,
                    )
                    .await?
                    else {
                        return Ok(Err(ToolFailure::Unavailable));
                    };
                    if sig.channel_id != channel_id {
                        return Ok(Err(ToolFailure::Unavailable));
                    }
                    signal_thread_root = Some(sig.thread_root_id);
                }
                let scope =
                    handle_job_scope_in_tx(conn, caller, handle.job_id, handle.run_id).await?;
                if let momo_agent::teammate_call::JobScope::Teammate {
                    invoker_member_id, ..
                } = scope
                {
                    let reads_now = match invoker_member_id {
                        Some(invoker) => {
                            momo_agent::teammate_call::member_reads_channel_now_in_tx(
                                conn,
                                caller.workspace_id,
                                channel_id,
                                invoker,
                            )
                            .await?
                        }
                        None => false,
                    };
                    if !momo_agent::teammate_call::teammate_read_allowed(
                        scope,
                        handle.channel_id,
                        channel_id,
                        reads_now,
                    ) {
                        momo_agent::teammate_call::record_teammate_job_refusal_in_tx(
                            conn,
                            caller.workspace_id,
                            caller.agent_member_id,
                            handle.connection_id,
                            handle.run_id,
                            scope,
                            momo_agent::teammate_call::GUARD_READ,
                            momo_mcp::TOOL_CONVERSATION_READ,
                            Some(caller.token_id),
                        )
                        .await?;
                        return Ok(Err(ToolFailure::Unavailable));
                    }
                }
            }
            // Two independent gates, one answer: see `gated_channel_page`.
            let page = gated_channel_page(
                conn,
                caller,
                &identity,
                channel_id,
                cursor,
                limit,
                message_refs_enabled,
                access_layer_enabled,
                signal_thread_root,
            )
            .await?;
            Ok(page.ok_or(ToolFailure::Unavailable))
        })
    })
    .await
    .map_err(|error| internal("agent_port.conversation_read", error))?;

    outcome
}

/// The ONE definition of "this hosted agent may read this channel's history"
/// (ADR-0162 D3: `oort_conversation_read`'s gate), shared by every tool that
/// returns conversation content — `oort_conversation_read` itself, the fresh
/// window `oort_jobs_claim` carries and the one `oort_job_start` carries
/// (#3831, ADR-0162 증보 4). A second copy of this check is how a convenience
/// tool would quietly become a wider door, so there is none.
///
/// Two independent gates, one answer. A channel outside the human's approval and
/// a channel the agent is not a member of are both `None`, and so is a channel
/// that does not exist — the read must not become a workspace directory. The
/// caller proves the `messages:read` scope on both halves of the intersection
/// before it gets here (`authorize_in_tx` for the read tool,
/// [`job_conversation`] for the composites).
///
/// Inside an approved channel the stored read tier narrows the page (ADR-0229 D3, #6982):
/// rows outside it are not in the statement at all, so a refused range is the same empty page
/// a quiet channel gives, and nothing in the answer says another tier exists.
#[allow(clippy::too_many_arguments)]
async fn gated_channel_page(
    conn: &mut PgConnection,
    caller: HostedCaller,
    identity: &HostedToolIdentity,
    channel_id: Uuid,
    cursor: HistoryCursor,
    limit: i64,
    message_refs_enabled: bool,
    access_layer_enabled: bool,
    signal_thread_root: Option<Uuid>,
) -> Result<Option<Value>, DbError> {
    if !identity.approved_channel_ids.contains(&channel_id)
        || !is_channel_member(conn, channel_id, caller.agent_member_id).await?
    {
        return Ok(None);
    }
    let mut page = match signal_thread_root {
        Some(thread_root_id) => {
            list_channel_page_for_thread(conn, channel_id, thread_root_id, cursor, limit).await?
        }
        None => {
            let floor =
                agent_port_read_floor_in_tx(conn, caller, channel_id, access_layer_enabled).await?;
            match floor {
                Some(floor) => {
                    list_channel_page_within_floor(conn, channel_id, cursor, limit, floor).await?
                }
                None => list_channel_page(conn, channel_id, cursor, limit).await?,
            }
        }
    };
    // The team AI's invite-link message is a placeholder here, as in every job payload (ADR-0201 B13-I2).
    momo_messaging::redact_paged_messages_for_model(&mut page);
    // The **picture** files attached to these messages (ADR-0186 증보 v3
    // V3-2a, X8-1): an agent can only propose a workspace file as an avatar
    // or as the source of a team expression if it can name one, and the
    // attachment id is that name. Complete PNG/JPEG/WebP rows, and since #4900
    // the GIF and video (MP4/MOV/WebM) rows an expression may start from, of
    // messages in a channel this read already authorised; the Drive file id
    // is never projected. Listing a type is not accepting it: an avatar still
    // takes PNG/JPEG/WebP only.
    let message_ids: Vec<Uuid> = page.iter().map(|paged| paged.message.id).collect();
    let images = momo_messaging::attachments_for_messages_in_tx(
        conn,
        caller.workspace_id,
        &message_ids,
        momo_messaging::RequesterAttachmentUse::ExpressionSource,
    )
    .await?;
    // ADR-0226 D5 · D6 (#6366): agent reads receive stubs (`id`, `role`, `kind`) only while the
    // display switch is on — never resolved targets, excerpts, names, or `onBehalfOfMemberId`.
    let ref_stubs = if message_refs_enabled {
        let live_ids: Vec<Uuid> = page
            .iter()
            .filter(|paged| paged.message.state != "deleted" && paged.message.deleted_at.is_none())
            .map(|paged| paged.message.id)
            .collect();
        list_message_ref_stubs_in_tx(conn, caller.workspace_id, &live_ids).await?
    } else {
        std::collections::BTreeMap::new()
    };
    // ADR-0162 addendum (#6710): server-derived author/ingress origin from stored relations only.
    let origins = list_message_origins_in_tx(conn, caller.workspace_id, &message_ids).await?;
    let messages: Vec<Value> = page
        .iter()
        .map(|paged| {
            let message = &paged.message;
            let origin = origins
                .get(&message.id)
                .cloned()
                .unwrap_or_else(MessageOrigin::unknown_external);
            let mut value = json!({
                "id": message.id,
                "seq": message.seq,
                "channelId": message.channel_id,
                "authorMemberId": message.author_member_id,
                "type": message.message_type.as_db_label(),
                "state": message.state,
                "body": message.body,
                "rootId": message.root_id,
                "replyToId": message.reply_to_id,
                "createdAtMs": crate::routes::shared::epoch_ms(message.created_at),
                "origin": origin,
            });
            let attached: Vec<Value> = images
                .iter()
                .filter(|(message_id, ..)| *message_id == message.id)
                .map(|(_, id, name, mime, size_bytes)| {
                    json!({"id": id, "name": name, "mime": mime, "sizeBytes": size_bytes})
                })
                .collect();
            if !attached.is_empty() && message.state != "deleted" {
                if let Some(object) = value.as_object_mut() {
                    object.insert("imageAttachments".into(), Value::Array(attached));
                }
            }
            if let Some(stubs) = ref_stubs.get(&message.id) {
                if !stubs.is_empty() && message.state != "deleted" {
                    if let Some(object) = value.as_object_mut() {
                        object.insert("refs".into(), json!(stubs));
                    }
                }
            }
            value
        })
        .collect();
    let next_before = page.iter().map(|paged| paged.message.seq).min();
    Ok(Some(
        json!({"messages": messages, "nextBefore": next_before}),
    ))
}

/// ADR-0229 D3 (#6982): the read floor of this agent's seat in `channel_id`, or `None` for the
/// whole channel. Only public and private channels carry a stored read tier; a DM (the owner's
/// 1:1, a consented group DM) keeps its own consent rules and reads as before.
async fn agent_port_read_floor_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
    channel_id: Uuid,
    access_layer_enabled: bool,
) -> Result<Option<ChannelPageReadFloor>, DbError> {
    agent_read_floor_in_tx(
        conn,
        caller.workspace_id,
        caller.agent_member_id,
        channel_id,
        access_layer_enabled,
    )
    .await
}

/// The ONE read-floor judgment for an agent's seat (ADR-0229 D3): the Agent Port reads above and
/// the REST gateway's job snapshot (#7014) all ask this function, so the paths cannot drift.
pub(crate) async fn agent_read_floor_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    access_layer_enabled: bool,
) -> Result<Option<ChannelPageReadFloor>, DbError> {
    Ok(agent_port_floor_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        channel_id,
        access_layer_enabled,
    )
    .await?
    .map(|floor| match floor {
        momo_agent::AgentPortReadFloor::MentionThreads => {
            ChannelPageReadFloor::MentionThreads { agent_member_id }
        }
        momo_agent::AgentPortReadFloor::MentionThreadsOrSince(approved_at) => {
            ChannelPageReadFloor::MentionThreadsOrSince {
                agent_member_id,
                approved_at,
            }
        }
    }))
}

/// [`agent_read_floor_in_tx`] in the agent crate's words — the value the teammate-call reads say as
/// `readTier` (#7085), so what they say is exactly what the reads above enforce.
pub(crate) async fn agent_port_floor_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    access_layer_enabled: bool,
) -> Result<Option<momo_agent::AgentPortReadFloor>, DbError> {
    let tiered: bool = momo_db::sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM channel \
          WHERE workspace_id = $1 AND id = $2 AND kind IN ('public', 'private'))",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    if !tiered {
        return Ok(None);
    }
    let snapshot = momo_agent::load_channel_read_grant_state_in_tx(
        conn,
        workspace_id,
        channel_id,
        agent_member_id,
    )
    .await?;
    Ok(momo_agent::agent_port_read_floor(
        &snapshot,
        access_layer_enabled,
    ))
}

/// The read floor of each channel, judged once per call (#7085 G): a claim of many jobs, or an
/// inbox page of many references, asks [`agent_read_floor_in_tx`] once per channel instead of once
/// per item. One call is one transaction, so the stored tier cannot change under the cache.
#[derive(Default)]
pub(crate) struct ReadFloorCache(std::collections::HashMap<Uuid, Option<ChannelPageReadFloor>>);

impl ReadFloorCache {
    pub(crate) async fn floor_in_tx(
        &mut self,
        conn: &mut PgConnection,
        workspace_id: Uuid,
        agent_member_id: Uuid,
        channel_id: Uuid,
        access_layer_enabled: bool,
    ) -> Result<Option<ChannelPageReadFloor>, DbError> {
        if let Some(floor) = self.0.get(&channel_id) {
            return Ok(*floor);
        }
        let floor = agent_read_floor_in_tx(
            conn,
            workspace_id,
            agent_member_id,
            channel_id,
            access_layer_enabled,
        )
        .await?;
        self.0.insert(channel_id, floor);
        Ok(floor)
    }
}

/// The latest messages of a job's channel for a composite tool, or `None` when
/// the caller may not read them (#3831). Exactly [`gated_channel_page`] plus the
/// `messages:read` scope on both halves — the scope `oort_conversation_read`
/// requires, nothing looser. Never an error: a composite whose conversation is
/// withheld still delivers its job.
#[allow(clippy::too_many_arguments)]
async fn job_conversation(
    conn: &mut PgConnection,
    caller: HostedCaller,
    identity: &HostedToolIdentity,
    channel_id: Uuid,
    message_refs_enabled: bool,
    access_layer_enabled: bool,
    signal_thread_root: Option<Uuid>,
) -> Result<Option<Value>, DbError> {
    if !has_scope(identity, momo_auth::SCOPE_MESSAGES_READ) {
        return Ok(None);
    }
    let mut page = gated_channel_page(
        conn,
        caller,
        identity,
        channel_id,
        HistoryCursor::Newest,
        JOB_CONVERSATION_ROWS,
        message_refs_enabled,
        access_layer_enabled,
        signal_thread_root,
    )
    .await?;
    if let Some(messages) = page
        .as_mut()
        .and_then(|page| page.get_mut("messages"))
        .and_then(Value::as_array_mut)
    {
        for message in messages {
            elide_long_body(message);
        }
    }
    Ok(page)
}

/// The most characters of one message body a composite tool returns (the agent
/// context window's own elision bound). A longer body is cut at a character
/// boundary and flagged `bodyTruncated`; `oort_conversation_read` returns it whole.
/// Together with [`JOB_CONVERSATION_ROWS`] this bounds a composite's conversation
/// to 30 × 2 000 characters (#3831 security review M1).
const JOB_CONVERSATION_BODY_CHARS: usize = 2_000;

fn elide_long_body(message: &mut Value) {
    let Some(body) = message.get("body").and_then(Value::as_str) else {
        return;
    };
    if body.chars().count() <= JOB_CONVERSATION_BODY_CHARS {
        return;
    }
    let cut: String = body.chars().take(JOB_CONVERSATION_BODY_CHARS).collect();
    message["body"] = Value::String(cut);
    message["bodyTruncated"] = Value::Bool(true);
}

/// The rows of recent conversation a job carries — the agent context window's own
/// default, so a composite never returns more than a mention turn is built from.
const JOB_CONVERSATION_ROWS: i64 = momo_agent::mention::CONTEXT_WINDOW_DEFAULT;

/// `oort_jobs_claim` attaches the live conversation to at most this many jobs of
/// one call: the claim limit is up to 100, and 100 × 30 rows is not a response.
const CLAIM_CONVERSATION_JOBS: usize = 5;

/// PX5 ① (#6760): may a handed-out job carry content (its live conversation and its queued
/// `recentMessages` snapshot)? `true` for every job except a teammate's whose caller can no longer
/// read the job's channel — then the job goes out bare and one audit row says why. The claim
/// predicate already refuses such a job; this is the same rule for a held lease re-entered
/// through `oort_job_start`.
#[allow(clippy::too_many_arguments)]
async fn teammate_job_content_allowed_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
    personal_owner: Option<Uuid>,
    connection_id: Uuid,
    run_id: Uuid,
    payload: &Value,
    tool: &str,
) -> Result<bool, DbError> {
    let run_author = match personal_owner {
        Some(_) => {
            momo_agent::teammate_call::run_trigger_author_in_tx(conn, caller.workspace_id, run_id)
                .await?
        }
        None => None,
    };
    let scope = momo_agent::teammate_call::job_scope(personal_owner, Some(payload), run_author);
    let momo_agent::teammate_call::JobScope::Teammate {
        invoker_member_id,
        channel_id,
    } = scope
    else {
        return Ok(true);
    };
    let reads_now = match (invoker_member_id, channel_id) {
        (Some(invoker), Some(channel)) => {
            momo_agent::teammate_call::member_reads_channel_now_in_tx(
                conn,
                caller.workspace_id,
                channel,
                invoker,
            )
            .await?
        }
        _ => false,
    };
    if reads_now {
        return Ok(true);
    }
    momo_agent::teammate_call::record_teammate_job_refusal_in_tx(
        conn,
        caller.workspace_id,
        caller.agent_member_id,
        connection_id,
        run_id,
        scope,
        momo_agent::teammate_call::GUARD_READ,
        tool,
        Some(caller.token_id),
    )
    .await?;
    Ok(false)
}

/// #7030 (ADR-0162 증보 16, #6996 security review E): may a handed-out job carry its queued
/// conversation snapshot (`work.recentMessages`)? Only with `messages:read` on both halves — the scope the live
/// conversation and `oort_conversation_read` already require. Without it the job still carries its
/// prompt (the trigger text).
fn snapshot_scope_held(identity: &HostedToolIdentity) -> bool {
    let scope = momo_auth::SCOPE_MESSAGES_READ;
    has_scope(identity, scope)
}

/// Strip what a bare job must not carry (PX5 ①): the queued conversation snapshot.
fn strip_job_content(entry: &mut Value) {
    if let Some(work) = entry.get_mut("work").and_then(Value::as_object_mut) {
        work.remove("recentMessages");
    }
}

/// Hold a handed-out job's queued conversation snapshot (`work.recentMessages`, taken when the
/// job was queued or a thread reply refreshed it) to the agent's stored read floor in the job's
/// channel — the floor [`gated_channel_page`] holds the live conversation to (ADR-0229 D3,
/// #6996). Applied when the job is handed out, so a tier narrowed after queueing is honoured.
/// No floor: the snapshot is untouched. A floored snapshot keeps only the entries whose
/// `message_id` the floor admits; an entry without a readable id is dropped.
async fn hold_job_snapshot_to_read_floor(
    conn: &mut PgConnection,
    caller: HostedCaller,
    channel_id: Uuid,
    work: &mut Value,
    access_layer_enabled: bool,
    floors: &mut ReadFloorCache,
) -> Result<(), DbError> {
    let Some(snapshot) = work.get("recentMessages").and_then(Value::as_array) else {
        return Ok(());
    };
    let Some(floor) = floors
        .floor_in_tx(
            conn,
            caller.workspace_id,
            caller.agent_member_id,
            channel_id,
            access_layer_enabled,
        )
        .await?
    else {
        return Ok(());
    };
    let kept = snapshot_within_floor_in_tx(conn, channel_id, snapshot, None, floor).await?;
    work["recentMessages"] = Value::Array(kept);
    Ok(())
}

/// The entries of a queued conversation snapshot (`recent_messages` entries, keyed by
/// `message_id`) that the agent's stored read floor in `channel_id` admits — the condition
/// [`gated_channel_page`] reads under (ADR-0229 D3, #6996 · #7014). `None` when the seat has no
/// floor: the caller leaves the snapshot exactly as it was. `keep` names one message that stays
/// whatever the floor (the job's own trigger on the gateway path, #7014); an entry without a
/// readable id is dropped.
pub(crate) async fn snapshot_within_read_floor_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    snapshot: &[Value],
    keep: Option<Uuid>,
    access_layer_enabled: bool,
) -> Result<Option<Vec<Value>>, DbError> {
    let Some(floor) = agent_read_floor_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        channel_id,
        access_layer_enabled,
    )
    .await?
    else {
        return Ok(None);
    };
    Ok(Some(
        snapshot_within_floor_in_tx(conn, channel_id, snapshot, keep, floor).await?,
    ))
}

/// The entries of `snapshot` that `floor` admits, plus `keep` (see
/// [`snapshot_within_read_floor_in_tx`]).
async fn snapshot_within_floor_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
    snapshot: &[Value],
    keep: Option<Uuid>,
    floor: ChannelPageReadFloor,
) -> Result<Vec<Value>, DbError> {
    let entry_id = |entry: &Value| {
        entry
            .get("message_id")
            .and_then(Value::as_str)
            .and_then(|raw| Uuid::parse_str(raw).ok())
    };
    let ids: Vec<Uuid> = snapshot.iter().filter_map(entry_id).collect();
    let readable = message_ids_within_floor_in_tx(conn, channel_id, &ids, floor).await?;
    Ok(snapshot
        .iter()
        .filter(|entry| {
            entry_id(entry).is_some_and(|id| readable.contains(&id) || keep == Some(id))
        })
        .cloned()
        .collect())
}

/// The channel a job's payload names (the claim already required it to be in the
/// live approved set).
fn job_channel_id(payload: &Value) -> Option<Uuid> {
    payload
        .get("channel_id")
        .and_then(Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
}

// ---------------------------------------------------------------------------
// oort_message_post
// ---------------------------------------------------------------------------

async fn message_post(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let channel_id = required_uuid(args, "channelId")?;
    let client_msg_id = required_uuid(args, "clientMsgId")?;
    let body = required_str(args, "body", 8_000)?.to_string();
    let root_id = optional_uuid(args, "rootId")?;
    let reply_to_id = optional_uuid(args, "replyToId")?;
    // ADR-0151 증보 10 P6 (#6013): pictures this agent uploaded through `oort_picture_upload_begin`. The
    // view already refuses the argument while the road is shut (I3); this is the same answer again.
    let attachment_ids = optional_uuid_list(args, "attachmentIds")?;
    if !attachment_ids.is_empty() && crate::routes::agent_uploads::served_origin(state).is_none() {
        return Err(ToolFailure::InvalidArguments);
    }
    // ADR-0226 D3 (#6184): the sealed handle of the run this post is for. Optional — without it the
    // post is exactly what it always was. With it, the handle is proved inside the transaction and a
    // refusal refuses the whole post (no message, no origin line).
    let raw_handle = optional_str(args, "leaseHandle", 512)?.map(str::to_string);
    // ADR-0226 D4 · 증보 E2 (#7206): what the body's `{{ref:N}}` markers point at. Shape and pairing are
    // checked here and read no target; with the operator's write switch off `refs` is the closed input's
    // refusal and a body is taken as it always was.
    let picks = optional_ref_picks(args)?;
    let picks_enabled = state.message_ref_picks_enabled;
    if !picks.is_empty() && !picks_enabled {
        return Err(ToolFailure::InvalidArguments);
    }
    let ordinals: Vec<i16> = (1..).take(picks.len()).collect();
    if picks_enabled && !momo_messaging::ref_markers_pair(&body, &ordinals) {
        return Err(ToolFailure::InvalidArguments);
    }
    let secret = state.agent_port.envelope_secret().to_string();
    let gateway_enabled = state.agent_gateway.enabled();
    let hosted_delivery_enabled = state.agent_port.config.hosted_delivery_enabled;
    let subscription_agents_enabled = state.agent_port.config.subscription_agents_enabled;
    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;
    // #3948: the operator's attestation, read once per send (an env value, not a row).
    let connector_trial = state.cohosted.config.attest();
    let context_max_messages = state.mentions.context_max_messages;
    let shared_runner_allowed_models = state.shared_runner_allowed_models.clone();
    let message_refs_enabled = state.message_refs_enabled;

    // A refused picture bind is the one refusal that comes **after** the message INSERT (the bind runs
    // inside the send), so it leaves through the error side and the transaction rolls back: the
    // transaction helper commits on `Ok`. Every other refusal keeps the shape it always had.
    let outcome = momo_db::with_tenant_tx_prelude(
        &state.pool,
        caller.workspace_id,
        |_conn| Box::pin(async move { Ok::<(), PostFailure>(()) }),
        |_conn| Box::pin(async move { Ok::<(), PostFailure>(()) }),
        move |conn| {
            Box::pin(async move {
                let identity =
                    match authorize_in_tx(conn, caller, momo_auth::SCOPE_MESSAGES_WRITE).await? {
                        Ok(identity) => identity,
                        Err(failure) => return Ok(Err(failure)),
                    };
                if !identity.approved_channel_ids.contains(&channel_id)
                    || !is_channel_member(conn, channel_id, caller.agent_member_id).await?
                {
                    return Ok(Err(ToolFailure::Unavailable));
                }
                // ADR-0226 I6: the place check above stands with or without a handle, so a handle
                // opens no channel the post could not reach anyway. Proved after it, so a refused
                // place answers exactly as it does without one.
                let handle_run = match raw_handle.as_deref() {
                    None => None,
                    Some(raw) => {
                        match post_handle_run_in_tx(conn, &identity, caller, raw, &secret).await? {
                            Ok(run) => Some(run),
                            Err(failure) => return Ok(Err(failure)),
                        }
                    }
                };
                // ADR-0162 증보 13 PX5 ③ (#6760): a teammate's job's handle posts in ONE place — the
                // job's channel, at the run's answer root (the called message's thread; a 1:1's main
                // flow). Anywhere else: refused, nothing written, one audit row. Such a post also
                // routes no mention: what the agent writes in that work wakes no other agent.
                let mut root_id = root_id;
                let mut teammate_post = false;
                let mut signal_post = false;
                let mut teammate_scope = None;
                if let Some(run) = handle_run.as_ref() {
                    // ADR-0235 D8 · ADR-0229 R84 (#7755): a signal lease handle may post ONLY
                    // into its own signal thread in its own unarchived channel, while this agent
                    // remains the active assigned agent of the address. Top-level posts, other
                    // threads, and other channels are refused, and mentions inside the reply never
                    // wake another agent.
                    if momo_agent::signal::is_signal_run_in_tx(
                        conn,
                        caller.workspace_id,
                        run.run_id,
                    )
                    .await?
                    {
                        if !run.lease_active {
                            return Ok(Err(ToolFailure::Conflict));
                        }
                        let Some(sig) = momo_agent::signal::load_signal_run_scope_in_tx(
                            conn,
                            caller.workspace_id,
                            caller.agent_member_id,
                            run.run_id,
                        )
                        .await?
                        else {
                            return Ok(Err(ToolFailure::HandleRefused));
                        };
                        if !momo_agent::signal::signal_post_place_allowed(
                            channel_id,
                            root_id,
                            sig.channel_id,
                            sig.thread_root_id,
                        ) {
                            return Ok(Err(ToolFailure::HandleRefused));
                        }
                        signal_post = true;
                    }
                    let scope =
                        handle_job_scope_in_tx(conn, caller, run.job_id, run.run_id).await?;
                    if matches!(scope, momo_agent::teammate_call::JobScope::Teammate { .. }) {
                        // #8097 (ADR-0148 증보 2026-12-28): the guide an agent was joined with may still say that
                        // the message that called it is the `rootId` here. Where the run answers in the
                        // conversation itself that means the same place, and the post goes there. It opens
                        // no thread, and a message that is gone is refused as it always was.
                        if let Some(called_by) = root_id.filter(|root| {
                            run.answer_root_id.is_none() && run.trigger_message_id == Some(*root)
                        }) {
                            if validate_thread_root_in_tx(conn, channel_id, called_by)
                                .await?
                                .is_ok()
                            {
                                root_id = None;
                            }
                        }
                        if !momo_agent::teammate_call::teammate_post_place_allowed(
                            scope,
                            channel_id,
                            root_id,
                            run.channel_id,
                            run.answer_root_id,
                        ) {
                            momo_agent::teammate_call::record_teammate_job_refusal_in_tx(
                                conn,
                                caller.workspace_id,
                                caller.agent_member_id,
                                identity.connection_id,
                                run.run_id,
                                scope,
                                momo_agent::teammate_call::GUARD_PLACE,
                                momo_mcp::TOOL_MESSAGE_POST,
                                Some(caller.token_id),
                            )
                            .await?;
                            return Ok(Err(ToolFailure::HandleRefused));
                        }
                        teammate_post = true;
                        teammate_scope = Some(scope);
                    }
                }
                let origin_run = handle_run.as_ref().map(|run| run.run_id);
                // D4: every picked target is one this agent can read right now — one answer otherwise.
                // PX5 ① (#7206 r1 H1): with a teammate's job's handle, only inside the called channel ∩
                // what the caller reads now; outside it the same answer plus one audit row (PX6).
                if !picks.is_empty() {
                    let readable = match teammate_scope {
                        Some(scope) => {
                            teammate_picks_readable_in_tx(conn, caller, &identity, scope, &picks)
                                .await?
                        }
                        None => {
                            let reader = momo_messaging::RefViewer::Agent {
                                member_id: caller.agent_member_id,
                                approved_channel_ids: &identity.approved_channel_ids,
                            };
                            momo_messaging::picked_refs_readable_in_tx(
                                conn,
                                caller.workspace_id,
                                reader,
                                &picks,
                            )
                            .await?
                        }
                    };
                    if !readable {
                        if let (Some(scope), Some(run)) = (teammate_scope, handle_run.as_ref()) {
                            momo_agent::teammate_call::record_teammate_job_refusal_in_tx(
                                conn,
                                caller.workspace_id,
                                caller.agent_member_id,
                                identity.connection_id,
                                run.run_id,
                                scope,
                                momo_agent::teammate_call::GUARD_READ,
                                momo_mcp::TOOL_MESSAGE_POST,
                                Some(caller.token_id),
                            )
                            .await?;
                        }
                        return Ok(Err(ToolFailure::InvalidArguments));
                    }
                }
                // P6: every id is a picture THIS agent uploaded through this road into THIS channel, complete
                // and unbound — or, for a retry of a post that already landed, the send dedupes and binds
                // nothing. One answer for every other case, and nothing is written.
                if !attachment_ids.is_empty()
                    && !momo_messaging::pictures_linkable_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                        channel_id,
                        client_msg_id,
                        &attachment_ids,
                    )
                    .await?
                {
                    return Err(PostFailure::Refused(ToolFailure::AttachmentNotLinkable));
                }
                if let Some(root_id) = root_id {
                    if validate_thread_root_in_tx(conn, channel_id, root_id)
                        .await?
                        .is_err()
                    {
                        return Ok(Err(ToolFailure::InvalidArguments));
                    }
                }
                if let Some(reply_to_id) = reply_to_id {
                    if validate_quote_target_in_tx(conn, channel_id, reply_to_id)
                        .await?
                        .is_err()
                    {
                        return Ok(Err(ToolFailure::InvalidArguments));
                    }
                }

                // ADR-0162 증보 22 WK4 (#8092): no key of oort is stored in a message.
                let body = super::posted_keys::without_keys_in_tx(
                    conn,
                    caller.workspace_id,
                    channel_id,
                    body,
                )
                .await?;
                // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요. 이 글이 누구를 부르는지도 저장한
                // 글로 봐요.
                let line = momo_messaging::mask_agent_line_in_tx(
                    conn,
                    caller.workspace_id,
                    NewMessage {
                        channel_id,
                        author_member_id: caller.agent_member_id,
                        message_type: MessageType::Text,
                        body: Some(body),
                        props: json!({}),
                        root_id,
                        reply_to_id,
                        client_msg_id: Some(client_msg_id),
                        run_id: None,
                        hlc_ts: None,
                        hlc_count: None,
                    },
                )
                .await?;
                let mention_body = line.body.clone().unwrap_or_default();
                // THE send transaction — the same function `routes::messages::send`
                // calls, so `channel_seq`, the `client_msg_id` unique index, the
                // message INSERT and the outbox INSERT are one implementation.
                // ADR-0226 D3 · D5 · D9 · D10 (#6184 · #6366): record the origin row and its audit
                // line inside the pre-broadcast hook so `Origin::Limit` rolls the whole send back
                // before mentions/outbox, and so the realtime `message.new` frame carries only the
                // non-sensitive stub (`id`, `role`, `kind`) while `MOMO_MESSAGE_REFS_ENABLED` is on
                // (when off, recording continues and the frame carries no stub).
                let sent = momo_messaging::send_message_with_mentions_and_refs_in_tx(
                    conn,
                    caller.workspace_id,
                    line,
                    SendExtras {
                        signature: None,
                        // Empty unless the caller named pictures it may bind (checked above, P6).
                        attachment_ids: &attachment_ids,
                        via_token_id: Some(caller.token_id),
                        opens_stream: false,
                        subscription_agents_disabled: !subscription_agents_enabled,
                        claude_subscription_agents_disabled: !claude_subscription_agents_enabled,
                        // ADR-0148 증보 (#4887): an agent's `oort_message_post` chooses its own place
                        // (`rootId`) and does not carry 「대화에도 보내기」 — a person's choice.
                        also_in_channel: false,
                        by_person: false,
                        read_dm_speaker: false,
                    },
                    None,
                    move |conn, message, deduped| {
                        let message_id = message.id;
                        let message_root_id = message.root_id;
                        Box::pin(async move {
                            if deduped {
                                return Ok::<Vec<MessageRefStub>, PostFailure>(Vec::new());
                            }
                            // #7206: the picked rows (1 ~ n) go in the same transaction as the post.
                            let picked = momo_messaging::insert_picked_refs_in_tx(
                                conn,
                                caller.workspace_id,
                                message_id,
                                &picks,
                            )
                            .await?;
                            let Some(run_id) = origin_run else {
                                return Ok(if message_refs_enabled {
                                    picked
                                } else {
                                    Vec::new()
                                });
                            };
                            momo_agent::origin::keep_posting_run_in_tx(
                                conn,
                                caller.workspace_id,
                                message_id,
                                run_id,
                            )
                            .await?;
                            let origin = momo_agent::origin::record_post_origin_in_tx(
                                conn,
                                caller.workspace_id,
                                caller.agent_member_id,
                                caller.token_id,
                                run_id,
                                momo_agent::origin::PostedMessage {
                                    id: message_id,
                                    channel_id,
                                    root_id: message_root_id,
                                },
                            )
                            .await?;
                            let mut stubs = match origin {
                                momo_agent::origin::Origin::Limit => {
                                    return Err(PostFailure::Refused(ToolFailure::Conflict))
                                }
                                momo_agent::origin::Origin::Recorded { ref_id, kind, .. } => {
                                    let kind = MessageRefKind::from_db_label(kind)
                                        .unwrap_or(MessageRefKind::Message);
                                    vec![MessageRefStub {
                                        id: ref_id,
                                        role: MessageRefRole::Origin,
                                        kind,
                                        ordinal: 0,
                                    }]
                                }
                                momo_agent::origin::Origin::NoPerson
                                | momo_agent::origin::Origin::SamePlace => Vec::new(),
                            };
                            stubs.extend(picked);
                            Ok(if message_refs_enabled {
                                stubs
                            } else {
                                Vec::new()
                            })
                        })
                    },
                )
                .await?;
                let sent = match sent {
                    Ok(sent) => sent,
                    // The bind refused after the INSERT (a race the lock above should already have
                    // lost): roll the message back with it, and answer the one picture refusal.
                    Err(momo_messaging::SendRejected::Attachment(_))
                        if !attachment_ids.is_empty() =>
                    {
                        return Err(PostFailure::Refused(ToolFailure::AttachmentNotLinkable))
                    }
                    Err(rejected) => {
                        // ADR-0241 D6 (#8175): nothing was written, and the run this was said for is over when the
                        // conversation that takes nothing new is its own.
                        let spoken_for = handle_run
                            .as_ref()
                            .filter(|run| run.channel_id == channel_id);
                        if let (momo_messaging::SendRejected::DmUnavailable, Some(run)) =
                            (rejected, spoken_for)
                        {
                            crate::routes::agent_runs::cancel_run_for_shut_dm_in_tx(
                                conn,
                                caller.workspace_id,
                                channel_id,
                                caller.agent_member_id,
                                run.run_id,
                                message_refs_enabled,
                            )
                            .await?;
                        }
                        return Ok(Err(ToolFailure::Conflict));
                    }
                };

                // The mention pass, exactly as the REST send runs it and with the
                // same `author_is_agent` verdict — so an agent-authored mention is
                // still skipped and audited rather than starting an uncapped A2A
                // hop. Skipped entirely on a deduped retry, like REST.
                if !sent.deduped && !teammate_post && !signal_post {
                    if let Err(rejection) = route_agent_mentions_in_tx(
                        conn,
                        MentionSend {
                            workspace_id: caller.workspace_id,
                            channel_id,
                            message_id: sent.message.id,
                            message_seq: sent.message.seq,
                            root_id: sent.message.root_id,
                            author_member_id: caller.agent_member_id,
                            author_is_agent: true,
                            author_is_human: false,
                            body: &mention_body,
                            hlc_ts: sent.message.hlc_ts,
                            via_token_id: Some(caller.token_id),
                            gateway_enabled,
                            hosted_delivery_enabled,
                            subscription_agents_enabled,
                            claude_subscription_agents_enabled,
                            connector_trial: &connector_trial,
                            context_max_messages,
                            // An agent's send never raises the in-place card (G1).
                            inplace_grant_enabled: false,
                            shared_runner_allowed_models: &shared_runner_allowed_models,
                            routing: None,
                            called_from_app: false,
                            typed_now: false,
                            goes_again: false,
                            dm_listen: None,
                        },
                        &Default::default(),
                        // An agent's message asks nobody to let another one in.
                        &mut Vec::new(),
                        &mut Vec::new(),
                    )
                    .await?
                    {
                        return Ok(Err(failure_of(&rejection)));
                    }
                }
                Ok(Ok((sent.message.id, sent.message.seq, sent.deduped)))
            })
        },
    )
    .await;
    let outcome = match outcome {
        Ok(outcome) => outcome,
        Err(PostFailure::Refused(failure)) => return Err(failure),
        Err(PostFailure::Db(error)) => return Err(internal("agent_port.message_post", error)),
    };

    let (message_id, seq, deduped) = outcome?;
    Ok(json!({"messageId": message_id, "seq": seq, "deduplicated": deduped}))
}

/// ADR-0229 D2 R28 (#7758): returns `Err(ToolFailure::HandleRefused)` when a
/// wider channel read grant (②/③) for `run`'s seat was revoked strictly after
/// `run.created_at` (excluding the workspace's team AI helper, D3 helper
/// exception).
async fn refuse_revoked_wider_read_grant_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run: &momo_agent::GatewayRunSnapshot,
) -> Result<Result<(), ToolFailure>, DbError> {
    if crate::routes::agent_gateway::channel_read_grant_revoked_for_run_in_tx(
        conn,
        workspace_id,
        run,
    )
    .await?
    {
        return Ok(Err(ToolFailure::HandleRefused));
    }
    Ok(Ok(()))
}

/// The run an `oort_message_post` with a `leaseHandle` speaks for (ADR-0226 D3, #6184), proved the way
/// `oort_card_suggest` proves its run, inside the post's own transaction:
///
/// 1. the sealed handle is this caller's — workspace, agent, connection — for a channel still approved
///    ([`bound_handle`]);
/// 2. the run is locked (`FOR UPDATE`, held to the end of the transaction — which is what makes the
///    per-run origin count exact) and its agent is still active and in the run's channel;
/// 3. the lease is still this handle's: an expired lease nobody re-claimed still counts, a re-claimed,
///    released or settled job does not;
/// 4. the run is the handle's own agent's and channel's;
/// 5. the run is neither parked (awaiting approval, or paused by a person) nor settled;
/// 6. no wider channel read grant (②/③) on this channel was revoked since `run.created_at`.
///
/// Writes nothing. Every refusal refuses the whole post.
async fn post_handle_run_in_tx(
    conn: &mut PgConnection,
    identity: &HostedToolIdentity,
    caller: HostedCaller,
    raw: &str,
    secret: &str,
) -> Result<Result<PostHandleRun, ToolFailure>, DbError> {
    let handle = match bound_handle(identity, caller, raw, secret) {
        Ok(handle) => handle,
        Err(failure) => return Ok(Err(failure)),
    };
    let Some(run) =
        momo_agent::lock_gateway_run_in_tx(conn, caller.workspace_id, handle.run_id).await?
    else {
        return Ok(Err(ToolFailure::Unavailable));
    };
    let lease_snapshot = momo_outbox::lock_gateway_lease_in_tx(
        conn,
        caller.workspace_id,
        handle.run_id,
        run.agent_member_id,
        GatewayLeaseBinding {
            job_id: handle.job_id,
            lease_id: handle.lease_id,
        },
    )
    .await
    .map_err(DbError::from)?;
    let lease_active =
        momo_outbox::gateway_lease_authorized(lease_snapshot, handle.lease_id, false);
    if !momo_outbox::gateway_lease_authorized_hosted(lease_snapshot, handle.lease_id, false) {
        return Ok(Err(ToolFailure::Conflict));
    }
    if run.agent_member_id != caller.agent_member_id || run.channel_id != handle.channel_id {
        return Ok(Err(ToolFailure::HandleRefused));
    }
    if run.status.is_approval_held() || run.status.is_terminal() {
        return Ok(Err(ToolFailure::Conflict));
    }
    // ADR-0229 D2 R28 (#7758): refuse posting through a run handle started before
    // a wider channel read grant (②/③) on this channel was revoked.
    if let Err(failure) =
        refuse_revoked_wider_read_grant_run_in_tx(conn, caller.workspace_id, &run).await?
    {
        return Ok(Err(failure));
    }
    Ok(Ok(PostHandleRun {
        run_id: handle.run_id,
        job_id: handle.job_id,
        channel_id: run.channel_id,
        trigger_message_id: run.trigger_message_id,
        answer_root_id: run.trigger_root_id,
        lease_active,
    }))
}

/// The run an `oort_message_post` handle speaks for, and where that run answers (#6760 PX5 ③).
#[derive(Debug, Clone, Copy)]
struct PostHandleRun {
    run_id: Uuid,
    job_id: i64,
    channel_id: Uuid,
    /// The message that called.
    trigger_message_id: Option<Uuid>,
    /// `agent_run`'s answer root (`GatewayRunSnapshot::trigger_root_id`) — the one place a
    /// teammate's job may post.
    answer_root_id: Option<Uuid>,
    /// True only while `lease_expires_at > now()` (enforced strictly for signal runs, #7755).
    lease_active: bool,
}

/// `oort_message_post`'s transaction error: a database failure, or a refusal that must roll the
/// transaction back (a picture bind refused after the INSERT — ADR-0151 증보 10 P6, PA9 "메시지 0").
#[derive(Debug)]
enum PostFailure {
    Db(DbError),
    Refused(ToolFailure),
}

impl From<DbError> for PostFailure {
    fn from(error: DbError) -> Self {
        PostFailure::Db(error)
    }
}

// ---------------------------------------------------------------------------
// oort_picture_upload_begin (ADR-0151 증보 10 P2, ADR-0162 증보 7 I1 — #6013)
// ---------------------------------------------------------------------------

/// Issue a single-use upload address for ONE picture in an approved channel. The judgment is
/// `oort_message_post`'s (bearer, `messages:write`, approved channel, member), then the road's own
/// standing predicate and ceilings (`momo_messaging::issue_agent_upload_in_tx`). The answer carries the
/// address; it is the credential, so it is never logged (P12 — the call ledger records the closed code
/// only).
async fn picture_upload_begin(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let channel_id = required_uuid(args, "channelId")?;
    // The view lists this tool only while the road is open; asked again so a call can never outlive it.
    let Some(origin) = crate::routes::agent_uploads::served_origin(state) else {
        return Err(ToolFailure::InvalidArguments);
    };
    // The workspace ceiling the row write counts against too (`AGENT_PICTURES_DAILY_CEILING`; a test lowers it).
    let workspace_ceiling = state.agent_uploads.daily_ceiling;
    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_MESSAGES_WRITE).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            if !identity.approved_channel_ids.contains(&channel_id)
                || !is_channel_member(conn, channel_id, caller.agent_member_id).await?
            {
                return Ok(Err(ToolFailure::Unavailable));
            }
            Ok(
                match momo_messaging::issue_agent_upload_with_ttl_in_tx(
                    conn,
                    caller.workspace_id,
                    identity.connection_id,
                    caller.agent_member_id,
                    channel_id,
                    momo_messaging::AGENT_UPLOAD_TTL_SECS,
                    workspace_ceiling,
                )
                .await?
                {
                    Ok(grant) => Ok(grant),
                    Err(momo_messaging::UploadIssueRefused::NotAllowed) => {
                        Err(ToolFailure::Unavailable)
                    }
                    Err(momo_messaging::UploadIssueRefused::LimitReached) => {
                        Err(ToolFailure::PictureLimitReached)
                    }
                },
            )
        })
    })
    .await
    .map_err(|error| internal("agent_port.picture_upload_begin", error))?;
    let grant = outcome?;
    Ok(json!({
        "uploadUrl": crate::routes::agent_uploads::upload_url(&origin, caller.workspace_id, &grant.token),
        "expiresInSeconds": momo_messaging::AGENT_UPLOAD_TTL_SECS,
        "maxBytes": momo_messaging::AGENT_PICTURE_MAX_INPUT_BYTES,
    }))
}

// ---------------------------------------------------------------------------
// oort_jobs_claim
// ---------------------------------------------------------------------------

/// The job payload projection a hosted adapter receives.
///
/// A whitelist, not a redaction pass: the payload is server-composed and will
/// grow keys, and an allow-list means a new one has to be *added* here before it
/// can reach a client. `run_id` is deliberately absent — the run identity lives
/// inside the sealed handle, which is what makes the handle the only way to act
/// on the work.
fn projected_job_payload(payload: &Value) -> Value {
    let mut projected = Map::new();
    for (source, target) in [
        ("channel_id", "channelId"),
        ("author_member_id", "authorMemberId"),
        ("trigger_message_id", "triggerMessageId"),
        ("trigger_message_seq", "triggerMessageSeq"),
        ("model", "model"),
        ("effort", "effort"),
        ("prompt", "prompt"),
        ("system_prompt", "systemPrompt"),
        ("recent_messages", "recentMessages"),
        ("tools", "tools"),
        ("enabled_tools", "enabledTools"),
        ("max_output_tokens", "maxOutputTokens"),
        ("created_at_ms", "createdAtMs"),
        // ADR-0162 증보 5 W2 (#3851): present only on a thread-reply wake
        // (`"thread_reply"`); a mention's job has no such key, so its projection
        // is byte-for-byte what it was.
        ("wake_reason", "wakeReason"),
        // ADR-0113 증보 2 E10 (#4054): the 「요약만」 instruction for a job whose granted
        // apps include a personal one. A fixed server sentence plus app ids; absent
        // when the job asks nothing, so an ordinary job's projection is unchanged.
        // (`tool_grants`, the grant evidence, is deliberately NOT projected.)
        (momo_agent::APP_RESULT_POLICY_KEY, "appResultPolicy"),
        // ADR-0162 증보 13 PX3 (#6760): who called a personal external connection's job —
        // `owner` | `teammate` and that person's display name, plus the forwarding owner on a
        // 「확인 뒤 전달」 job. Server-written from stored facts only; absent on every other
        // job, so a team connection's projection is byte-for-byte what it was.
        (
            momo_agent::teammate_call::INVOKER_RELATION_KEY,
            "invokerRelation",
        ),
        (
            momo_agent::teammate_call::INVOKER_DISPLAY_NAME_KEY,
            "invokerDisplayName",
        ),
        (
            momo_agent::teammate_call::FORWARDED_BY_OWNER_KEY,
            "forwardedByOwner",
        ),
        (
            momo_agent::teammate_call::FORWARDED_BY_DISPLAY_NAME_KEY,
            "forwardedByDisplayName",
        ),
    ] {
        if let Some(value) = payload.get(source) {
            projected.insert(target.to_string(), value.clone());
        }
    }
    if let Some(prompt) = payload.get("work").and_then(delegated_work_prompt) {
        projected.insert("prompt".to_string(), json!(prompt));
    }
    Value::Object(projected)
}

/// The whole of a delegated work request (「맡기기」) as one text. A hosted agent is handed `prompt` and nothing else
/// of the request, so the title, the repository and the branch the person wrote beside the brief go in it (#8126).
/// `None` for every other job. The values are the stored ones, already masked for invites.
fn delegated_work_prompt(work: &Value) -> Option<String> {
    if work.get("type").and_then(Value::as_str) != Some("work") {
        return None;
    }
    let text = |key: &str| work.get(key).and_then(Value::as_str);
    let mut prompt = format!("{}\n\n{}", text("title")?, text("brief")?);
    for (at, key) in ["repo", "branch"].iter().enumerate() {
        if let Some(value) = text(key) {
            let gap = if at == 0 || text("repo").is_none() {
                "\n\n"
            } else {
                "\n"
            };
            prompt.push_str(&format!("{gap}{key}: {value}"));
        }
    }
    Some(prompt)
}

/// Up to `limit` jobs, leased to this agent. One whose conversation takes nothing new (ADR-0241 D6, #8175) is closed with its
/// run and handed to nobody, and the next in line takes its place.
async fn claim_open_jobs_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
    connection_id: Uuid,
    limit: i64,
    lease_seconds: i64,
    message_refs_enabled: bool,
) -> Result<Vec<momo_outbox::ClaimedGatewayJob>, DbError> {
    let mut open = Vec::new();
    loop {
        let wanted = limit - open.len() as i64;
        let claimed = momo_outbox::claim_hosted_gateway_jobs_in_tx(
            conn,
            caller.workspace_id,
            caller.agent_member_id,
            connection_id,
            wanted,
            lease_seconds,
        )
        .await
        .map_err(DbError::from)?;
        // ADR-0200 증보 8 L3 (#6067): a lease handed back (or a job closed) — the eye of a run no
        // longer taken comes off, in this tx.
        momo_messaging::status_reaction::on_agent_jobs_released_in_tx(
            conn,
            caller.workspace_id,
            caller.agent_member_id,
        )
        .await?;
        let mut closed_one = false;
        for job in claimed {
            let closed = match Uuid::parse_str(job.run_id_field()) {
                Ok(run_id) => {
                    crate::routes::agent_gateway::closed_in_shut_dm_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                        run_id,
                        GatewayLeaseBinding {
                            job_id: job.id,
                            lease_id: job.lease_id,
                        },
                        message_refs_enabled,
                    )
                    .await?
                }
                Err(_) => false,
            };
            if closed {
                closed_one = true;
            } else {
                open.push(job);
            }
        }
        if !closed_one || open.len() as i64 >= limit {
            return Ok(open);
        }
    }
}

async fn jobs_claim(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let limit = momo_outbox::clamp_claim_limit(optional_i64(args, "limit")?);
    let secret = state.agent_port.envelope_secret().to_string();
    let lease_seconds = state.agent_port.config.hosted_lease_seconds;
    let message_refs_enabled = state.message_refs_enabled;
    let access_layer_enabled = state.channel_access_layer_enabled;

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_AGENT_JOBS_READ).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            momo_outbox::retire_settled_run_hosted_jobs_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
            )
            .await
            .map_err(DbError::from)?;
            crate::routes::agent_gateway::reclaim_expired_signal_jobs_and_runs_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
            )
            .await?;
            let claimed = claim_open_jobs_in_tx(
                conn,
                caller,
                identity.connection_id,
                limit,
                lease_seconds,
                message_refs_enabled,
            )
            .await?;
            // PX5 ① (#6760): read once per call; `None` for every agent but a member's own
            // external connection, whose jobs then each get the content check below.
            let personal_owner = if claimed.is_empty() {
                None
            } else {
                momo_agent::teammate_call::personal_external_owner_in_tx(
                    conn,
                    caller.workspace_id,
                    caller.agent_member_id,
                )
                .await?
            };

            let mut jobs = Vec::with_capacity(claimed.len());
            let mut floors = ReadFloorCache::default();
            for job in claimed {
                // Defence in depth: the hosted claim already refuses to lease a
                // row whose `payload.run_id` is not uuid-shaped, so this branch
                // is unreachable. It stays because the alternative to a skip
                // here would be handing out a handle no later verb could use.
                let Ok(run_id) = Uuid::parse_str(job.run_id_field()) else {
                    continue;
                };
                // The channel the work came from, sealed into the handle so
                // every later verb can re-check the human's exact-channel
                // grant. Unreachable-but-defensive for the same reason the run
                // id is: the claim already required this channel to be in the
                // live approved set, and a handle without one could not carry
                // the grant forward.
                let Some(job_channel_id) = job_channel_id(&job.payload) else {
                    continue;
                };
                let job_channel_id_value = job_channel_id;
                let handle = encode_lease_handle(
                    LeaseHandle {
                        workspace_id: caller.workspace_id,
                        agent_member_id: caller.agent_member_id,
                        connection_id: identity.connection_id,
                        channel_id: job_channel_id,
                        run_id,
                        job_id: job.id,
                        lease_id: job.lease_id,
                    },
                    &secret,
                )
                .map_err(|_| {
                    DbError::Sqlx(momo_db::sqlx::Error::Protocol(
                        "lease handle issuance failed".into(),
                    ))
                })?;
                // ADR-0200 D1/D2: the run's `claimed` fact (time and who) in the
                // run event ledger, same transaction as the lease. A re-claim after
                // an expired lease is a new `claimed` row, which is what happened.
                momo_agent::append_run_event_in_tx(
                    conn,
                    caller.workspace_id,
                    run_id,
                    momo_agent::AppendedRunEvent::Claimed,
                    caller.agent_member_id,
                )
                .await?;
                // ADR-0200 증보 8 L3 (#6067): the take is recorded — the eye, in this tx.
                momo_messaging::status_reaction::on_run_taken_in_tx(
                    conn,
                    caller.workspace_id,
                    run_id,
                )
                .await?;
                let mut entry = json!({
                    "leaseHandle": handle,
                    "createdAtMs": crate::routes::shared::epoch_ms(job.created_at),
                    "leaseExpiresAtMs": crate::routes::shared::epoch_ms(job.lease_expires_at),
                    "work": projected_job_payload(&job.payload),
                });
                let content_allowed = teammate_job_content_allowed_in_tx(
                    conn,
                    caller,
                    personal_owner,
                    identity.connection_id,
                    run_id,
                    &job.payload,
                    momo_mcp::TOOL_JOBS_CLAIM,
                )
                .await?;
                // ADR-0235 D8 · ADR-0229 R84 (#7755): signal jobs narrow both `work.recentMessages`
                // and `conversation` strictly to the signal's own thread (or strip both fail-closed
                // if the signal scope is absent), regardless of read tier or access-layer setting.
                let is_signal_job = momo_agent::signal::is_signal_payload(&job.payload)
                    || momo_agent::signal::is_signal_run_in_tx(conn, caller.workspace_id, run_id)
                        .await?;
                let signal_scope = if is_signal_job {
                    momo_agent::signal::load_signal_run_scope_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                        run_id,
                    )
                    .await?
                } else {
                    None
                };
                super::invited_requests::finish_work_in_tx(
                    conn,
                    caller.workspace_id,
                    identity.connection_id,
                    run_id,
                    &job.payload,
                    entry.get_mut("work"),
                )
                .await?;
                // #7030 (ADR-0162 증보 16): the queued snapshot is message content — it leaves only
                // with `messages:read`, the scope the live conversation already requires.
                if !content_allowed
                    || !snapshot_scope_held(&identity)
                    || (is_signal_job && signal_scope.is_none())
                {
                    strip_job_content(&mut entry);
                } else if let Some(work) = entry.get_mut("work") {
                    if let Some(sig) = signal_scope {
                        narrow_work_snapshot_to_thread_in_tx(
                            conn,
                            sig.channel_id,
                            sig.thread_root_id,
                            work,
                        )
                        .await?;
                    } else {
                        hold_job_snapshot_to_read_floor(
                            conn,
                            caller,
                            job_channel_id_value,
                            work,
                            access_layer_enabled,
                            &mut floors,
                        )
                        .await?;
                    }
                }
                // #3831 (ADR-0162 증보 4): the live latest-messages page of the
                // job's channel, under exactly `oort_conversation_read`'s gate
                // (`job_conversation`). Bounded: one page per job, for the first
                // few jobs of the call. `work.recentMessages` is the window the job
                // was queued with, brought up to date below.
                if content_allowed
                    && (!is_signal_job || signal_scope.is_some())
                    && jobs.len() < CLAIM_CONVERSATION_JOBS
                {
                    if let Some(conversation) = job_conversation(
                        conn,
                        caller,
                        &identity,
                        job_channel_id_value,
                        message_refs_enabled,
                        access_layer_enabled,
                        signal_scope.map(|sig| sig.thread_root_id),
                    )
                    .await?
                    {
                        entry["conversation"] = conversation;
                    }
                }
                jobs.push(entry);
            }
            // #8092: whatever the rules above left of the windows leaves as it is now — every job
            // of the call in one statement.
            momo_messaging::refresh_context_windows_in_tx(
                conn,
                caller.agent_member_id,
                jobs.iter_mut()
                    .filter_map(|job| job.pointer_mut("/work/recentMessages")?.as_array_mut())
                    .collect(),
            )
            .await?;
            Ok(Ok(jobs))
        })
    })
    .await
    .map_err(|error| internal("agent_port.jobs_claim", error))?;

    Ok(json!({"jobs": outcome?}))
}

// ---------------------------------------------------------------------------
// oort_job_start (#3831, ADR-0162 증보 4)
// ---------------------------------------------------------------------------

/// The step name of the start report when the caller names none. Plain text under
/// the same character rule as any `stage` (it is validated like one in tests).
const DEFAULT_START_STAGE: &str = "시작: 요청 확인";

/// `oort_job_start` `closed` values (#3903, ADR-0162 증보 6): why a resume gets no job.
const CLOSED_RUN_SETTLED: &str = "run_settled";
const CLOSED_RUN_AWAITING_APPROVAL: &str = "run_awaiting_approval";

fn closed_reason(status: momo_agent::RunStatus) -> Option<&'static str> {
    if status.is_terminal() {
        Some(CLOSED_RUN_SETTLED)
    } else if status == momo_agent::RunStatus::AwaitingApproval {
        Some(CLOSED_RUN_AWAITING_APPROVAL)
    } else {
        None
    }
}

/// Claim one job, send its start report and read the recent conversation, in ONE
/// transaction — the round trips between "the inbox shows a job" and "the
/// person's screen says it started" were the dominant cost of a hosted turn
/// (#3830 measured 39.6 s + 86 s of model turns for what are three mechanical
/// calls).
///
/// Nothing here is a new authority; every part is an existing tool's own check,
/// re-proved inside this transaction:
///
/// * the claim is `oort_jobs_claim`'s (`agent:jobs:read`, the live approved
///   channel set, hosted connection), with `limit` fixed at 1;
/// * the start report is `oort_run_event`'s (`agent:runs:callback`, the lease
///   check, the terminal and approval-hold refusals) — a token without that
///   scope is refused BEFORE anything is claimed, so a half-started job never
///   exists;
/// * the conversation is `oort_conversation_read`'s gate verbatim
///   ([`job_conversation`]: `messages:read`, approved channel, membership). When it
///   does not hold the key is absent and the job is still delivered.
///
/// **Idempotent.** The start report's event id is derived from the lease, so a
/// replay is one marker and one step (the existing `eventId` retry path). A caller
/// that already holds the job passes its `leaseHandle`: the same handle check
/// every lease verb makes, then the same job, report and conversation come back
/// with no second `claimed` row.
async fn job_start(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let raw_handle = optional_str(args, "leaseHandle", 512)?
        .filter(|raw| !raw.is_empty())
        .map(str::to_string);
    // Judged before anything is claimed: a bad step name must not leave a leased
    // job behind with no start report.
    let stage = match optional_str(args, "stage", momo_mcp::MAX_STAGE_BYTES as usize)? {
        Some(raw) => validated_gateway_stage(raw).map_err(|_| ToolFailure::InvalidArguments)?,
        None => DEFAULT_START_STAGE.to_string(),
    };
    let secret = state.agent_port.envelope_secret().to_string();
    let lease_seconds = state.agent_port.config.hosted_lease_seconds;
    let message_refs_enabled = state.message_refs_enabled;
    let access_layer_enabled = state.channel_access_layer_enabled;

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_AGENT_JOBS_READ).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            if !has_scope(&identity, momo_auth::SCOPE_AGENT_RUNS_CALLBACK) {
                return Ok(Err(ToolFailure::NotAuthorized));
            }
            let resumed = raw_handle.is_some();
            let mut resumed_signal_scope: Option<momo_agent::signal::SignalRunScope> = None;
            let job = match raw_handle.as_deref() {
                Some(raw) => {
                    let handle = match bound_handle(&identity, caller, raw, &secret) {
                        Ok(handle) => handle,
                        Err(failure) => return Ok(Err(failure)),
                    };
                    // ADR-0235 D8 · ADR-0229 R84 (#7755): signal handle re-entry requires a live
                    // non-expired lease and an active assigned-agent address/channel/message scope
                    // before returning any job payload, conversation, or `running` event.
                    resumed_signal_scope =
                        match verify_live_signal_lease_and_scope_in_tx(conn, caller, &handle)
                            .await?
                        {
                            Ok(scope) => scope,
                            Err(failure) => return Ok(Err(failure)),
                        };
                    // ADR-0229 R22 (#6666): a handle held from before its channel was
                    // archived does not bring the work or the conversation back. The
                    // answer is decided here, never by falling through: a run still open
                    // closes `cancelled` (code `channel_archived`, the claim's closure) and
                    // its job is retired — `closed: run_settled`; a parked run is left to
                    // the person deciding it — `closed: run_awaiting_approval`; a run this
                    // agent can no longer see is the existing 409. The two closed values
                    // are the existing ones (ADR-0162 증보 6 S3).
                    //
                    // ADR-0241 D6 (#8175): so is one of a conversation that takes nothing new
                    // (code `dm_unavailable`).
                    let shut = momo_messaging::room_shut_in_tx(
                        conn,
                        caller.workspace_id,
                        handle.channel_id,
                        momo_messaging::DmWriter::AgentOrServer,
                    )
                    .await?;
                    if let Some(shut) = shut {
                        let Some(run) = momo_agent::lock_gateway_run_in_tx(
                            conn,
                            caller.workspace_id,
                            handle.run_id,
                        )
                        .await?
                        else {
                            return Ok(Err(ToolFailure::Conflict));
                        };
                        let closed = if run.status == momo_agent::RunStatus::AwaitingApproval {
                            CLOSED_RUN_AWAITING_APPROVAL
                        } else {
                            if run.status.is_terminal() {
                                // Over already.
                            } else if shut == momo_messaging::RoomShut::DmUnavailable {
                                crate::routes::agent_runs::cancel_run_for_shut_dm_in_tx(
                                    conn,
                                    caller.workspace_id,
                                    run.channel_id,
                                    run.agent_member_id,
                                    handle.run_id,
                                    message_refs_enabled,
                                )
                                .await?;
                            } else {
                                momo_agent::cancel_run_in_tx(
                                    conn,
                                    caller.workspace_id,
                                    handle.run_id,
                                    &json!({
                                        "code": momo_outbox::CHANNEL_ARCHIVED_RUN_CODE,
                                        "reason": "the channel was archived",
                                    }),
                                )
                                .await?;
                                momo_messaging::status_reaction::on_run_terminal_in_tx(
                                    conn,
                                    caller.workspace_id,
                                    handle.run_id,
                                )
                                .await?;
                            }
                            momo_outbox::retire_settled_run_hosted_jobs_in_tx(
                                conn,
                                caller.workspace_id,
                                caller.agent_member_id,
                            )
                            .await
                            .map_err(DbError::from)?;
                            CLOSED_RUN_SETTLED
                        };
                        return Ok(Ok(json!({
                            "job": null,
                            "started": false,
                            "resumed": true,
                            "closed": closed,
                        })));
                    }
                    // #3903 — a handle whose run is no longer the agent's to work gets
                    // a CLOSED answer instead of a generic refusal: a parked run
                    // (`awaiting_approval`) is waiting for a person, a settled run is
                    // over. Both say "stop, do not re-enter", nothing is claimed or
                    // reported, and the answer reveals only the state of the run the
                    // caller's own sealed handle names.
                    if let Some(closed) =
                        momo_agent::lock_gateway_run_in_tx(conn, caller.workspace_id, handle.run_id)
                            .await?
                            .and_then(|run| closed_reason(run.status))
                    {
                        if closed == CLOSED_RUN_SETTLED {
                            momo_outbox::retire_settled_run_hosted_jobs_in_tx(
                                conn,
                                caller.workspace_id,
                                caller.agent_member_id,
                            )
                            .await
                            .map_err(DbError::from)?;
                        }
                        return Ok(Ok(json!({
                            "job": null,
                            "started": false,
                            "resumed": true,
                            "closed": closed,
                        })));
                    }
                    match momo_outbox::read_hosted_leased_job_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                        GatewayLeaseBinding {
                            job_id: handle.job_id,
                            lease_id: handle.lease_id,
                        },
                    )
                    .await
                    .map_err(DbError::from)?
                    {
                        Some(job) => job,
                        // A lease someone else now holds, or a job already settled.
                        None => return Ok(Err(ToolFailure::Conflict)),
                    }
                }
                None => {
                    momo_outbox::retire_settled_run_hosted_jobs_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                    )
                    .await
                    .map_err(DbError::from)?;
                    crate::routes::agent_gateway::reclaim_expired_signal_jobs_and_runs_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                    )
                    .await?;
                    let claimed = claim_open_jobs_in_tx(
                        conn,
                        caller,
                        identity.connection_id,
                        1,
                        lease_seconds,
                        message_refs_enabled,
                    )
                    .await?;
                    match claimed.into_iter().next() {
                        Some(job) => job,
                        None => {
                            return Ok(Ok(json!({"job": null, "started": false, "resumed": false})))
                        }
                    }
                }
            };
            // The same defence-in-depth the claim has: the hosted claim already
            // required both ids to be well-formed, so this is unreachable.
            let (Ok(run_id), Some(job_channel)) = (
                Uuid::parse_str(job.run_id_field()),
                job_channel_id(&job.payload),
            ) else {
                return Ok(Err(ToolFailure::Unavailable));
            };
            let lease = GatewayLeaseBinding {
                job_id: job.id,
                lease_id: job.lease_id,
            };
            let handle = encode_lease_handle(
                LeaseHandle {
                    workspace_id: caller.workspace_id,
                    agent_member_id: caller.agent_member_id,
                    connection_id: identity.connection_id,
                    channel_id: job_channel,
                    run_id,
                    job_id: job.id,
                    lease_id: job.lease_id,
                },
                &secret,
            )
            .map_err(|_| {
                DbError::Sqlx(momo_db::sqlx::Error::Protocol(
                    "lease handle issuance failed".into(),
                ))
            })?;
            if !resumed {
                momo_agent::append_run_event_in_tx(
                    conn,
                    caller.workspace_id,
                    run_id,
                    momo_agent::AppendedRunEvent::Claimed,
                    caller.agent_member_id,
                )
                .await?;
                // ADR-0200 증보 8 L3 (#6067): the take is recorded — the eye, in this tx.
                momo_messaging::status_reaction::on_run_taken_in_tx(
                    conn,
                    caller.workspace_id,
                    run_id,
                )
                .await?;
            }
            let is_signal_job = resumed_signal_scope.is_some()
                || momo_agent::signal::is_signal_payload(&job.payload)
                || momo_agent::signal::is_signal_run_in_tx(conn, caller.workspace_id, run_id)
                    .await?;
            let signal_scope = match resumed_signal_scope {
                Some(sig) => Some(sig),
                None if is_signal_job => {
                    momo_agent::signal::load_signal_run_scope_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                        run_id,
                    )
                    .await?
                }
                None => None,
            };
            // The start report: `oort_run_event`'s own transaction body. Keyed on
            // the lease, so it is one report per lease however often this is
            // called. A refusal (a parked or settled run) does not take the job
            // back — the caller learns `started: false` and can act on the lease.
            let started = record_gateway_event_in_tx(
                conn,
                caller.workspace_id,
                GatewayEventInput {
                    run_id,
                    lease,
                    status: "running",
                    detail: None,
                    text_delta: None,
                    stage: Some(stage),
                    report: momo_agent::ActivityReport::default(),
                    event_id: Uuid::new_v5(&job.lease_id, b"oort_job_start"),
                    actor_member_id: Some(caller.agent_member_id),
                    via_token_id: Some(caller.token_id),
                    hosted_lease: !is_signal_job,
                    message_refs_enabled,
                },
            )
            .await?
            .is_ok();
            // PX5 ① (#6760): a teammate's job whose caller can no longer read the channel goes
            // out bare — no conversation, no queued snapshot.
            let personal_owner = momo_agent::teammate_call::personal_external_owner_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
            )
            .await?;
            let content_allowed = teammate_job_content_allowed_in_tx(
                conn,
                caller,
                personal_owner,
                identity.connection_id,
                run_id,
                &job.payload,
                momo_mcp::TOOL_JOB_START,
            )
            .await?;
            let conversation = if content_allowed && (!is_signal_job || signal_scope.is_some()) {
                job_conversation(
                    conn,
                    caller,
                    &identity,
                    job_channel,
                    message_refs_enabled,
                    access_layer_enabled,
                    signal_scope.map(|sig| sig.thread_root_id),
                )
                .await?
            } else {
                None
            };
            let mut answer = json!({
                "job": {
                    "leaseHandle": handle,
                    "createdAtMs": crate::routes::shared::epoch_ms(job.created_at),
                    "leaseExpiresAtMs": crate::routes::shared::epoch_ms(job.lease_expires_at),
                    "work": projected_job_payload(&job.payload),
                },
                "started": started,
                "resumed": resumed,
            });
            super::invited_requests::finish_work_in_tx(
                conn,
                caller.workspace_id,
                identity.connection_id,
                run_id,
                &job.payload,
                answer.pointer_mut("/job/work"),
            )
            .await?;
            // #7030: the snapshot needs `messages:read` here too (same rule as the claim).
            if !content_allowed
                || !snapshot_scope_held(&identity)
                || (is_signal_job && signal_scope.is_none())
            {
                if let Some(job) = answer.get_mut("job") {
                    strip_job_content(job);
                }
            } else if let Some(work) = answer.pointer_mut("/job/work") {
                if let Some(sig) = signal_scope {
                    narrow_work_snapshot_to_thread_in_tx(
                        conn,
                        sig.channel_id,
                        sig.thread_root_id,
                        work,
                    )
                    .await?;
                } else {
                    hold_job_snapshot_to_read_floor(
                        conn,
                        caller,
                        job_channel,
                        work,
                        access_layer_enabled,
                        &mut ReadFloorCache::default(),
                    )
                    .await?;
                }
            }
            if let Some(conversation) = conversation {
                answer["conversation"] = conversation;
            }
            // #8092: the window leaves as it is now, taken up again too.
            momo_messaging::refresh_context_windows_in_tx(
                conn,
                caller.agent_member_id,
                answer
                    .pointer_mut("/job/work/recentMessages")
                    .and_then(Value::as_array_mut)
                    .into_iter()
                    .collect(),
            )
            .await?;
            Ok(Ok(answer))
        })
    })
    .await
    .map_err(|error| internal("agent_port.job_start", error))?;

    outcome
}

// ---------------------------------------------------------------------------
// oort_job_renew / oort_job_release
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LeaseVerb {
    Renew,
    Release,
}

/// Open a handle and prove it belongs to **this** caller and connection.
///
/// The binding lives inside the sealed plaintext, so a handle stolen from
/// another connection fails here — before any lease statement runs and without
/// telling the caller whether that job exists.
fn bound_handle(
    identity: &HostedToolIdentity,
    caller: HostedCaller,
    raw: &str,
    secret: &str,
) -> Result<LeaseHandle, ToolFailure> {
    let handle = decode_lease_handle(raw, secret).map_err(|_| ToolFailure::HandleRefused)?;
    if handle.workspace_id != caller.workspace_id
        || handle.agent_member_id != caller.agent_member_id
        || handle.connection_id != identity.connection_id
        // The human's exact-channel grant, re-read from the connection inside
        // this transaction. A lease taken while a channel was approved stops
        // authorizing the moment the approval is narrowed, so a revocation
        // reaches work already in flight and not merely the next claim.
        || !identity.approved_channel_ids.contains(&handle.channel_id)
    {
        return Err(ToolFailure::HandleRefused);
    }
    Ok(handle)
}

async fn job_lease(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
    verb: LeaseVerb,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let raw_handle = required_str(args, "leaseHandle", 512)?.to_string();
    let secret = state.agent_port.envelope_secret().to_string();
    let lease_seconds = state.agent_port.config.hosted_lease_seconds;

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_AGENT_JOBS_READ).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            let handle = match bound_handle(&identity, caller, &raw_handle, &secret) {
                Ok(handle) => handle,
                Err(failure) => return Ok(Err(failure)),
            };
            let lease = GatewayLeaseBinding {
                job_id: handle.job_id,
                lease_id: handle.lease_id,
            };
            match verb {
                LeaseVerb::Renew => {
                    // ADR-0235 D8 · ADR-0229 R84 (#7755): signal lease renewal refuses expired
                    // leases and lost address/assignment/channel/message scope before extending.
                    if let Err(failure) =
                        verify_live_signal_lease_and_scope_in_tx(conn, caller, &handle).await?
                    {
                        return Ok(Err(failure));
                    }
                    let expires = momo_outbox::renew_hosted_gateway_lease_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                        lease,
                        lease_seconds,
                    )
                    .await
                    .map_err(DbError::from)?;
                    Ok(match expires {
                        Some(expires) => Ok(json!({
                            "status": "renewed",
                            "leaseExpiresAtMs": crate::routes::shared::epoch_ms(expires)
                        })),
                        None => Err(ToolFailure::Conflict),
                    })
                }
                LeaseVerb::Release => {
                    // **ADR-0186 D2 — a parked run may not be handed back.**
                    //
                    // Releasing the lease is how an agent says "I am not doing
                    // this job"; on a run that is waiting for a human decision
                    // that would strand the approval: the card stays pending,
                    // the job returns to the pool, and the next claim finds a
                    // run it cannot park again. `oort_run_complete` already
                    // refuses an approval hold inside
                    // `complete_gateway_run_in_tx` (agent_gateway.rs), and this
                    // is the same refusal on the lease verb that has no run
                    // check of its own — `momo-outbox` knows about leases, not
                    // runs, so the check belongs here.
                    //
                    // Renew is deliberately NOT guarded: keeping a lease alive
                    // while a person decides is exactly what a well-behaved
                    // adapter should be able to do.
                    // **`AwaitingApproval` only, and fail-closed when the run
                    // cannot be read.**
                    //
                    // Not `is_approval_held()`: that predicate also covers
                    // `Paused`, and refusing to release a paused run's lease
                    // would be a behaviour change outside ADR-0186's scope —
                    // pausing is a person stopping work, and handing the job
                    // back is a reasonable thing to do with it.
                    //
                    // A `None` run is refused rather than allowed through. The
                    // loader returns `None` for a run whose agent left the
                    // channel or is no longer active, which is exactly the state
                    // in which a stranded card is most likely and least
                    // recoverable — and releasing a lease we cannot prove is
                    // unparked would do it silently. `Unavailable` (not
                    // `Conflict`) because the run is unreachable rather than in
                    // a refusing state, which is the same distinction every
                    // other tool here draws.
                    match momo_agent::lock_gateway_run_in_tx(
                        conn,
                        caller.workspace_id,
                        handle.run_id,
                    )
                    .await?
                    {
                        Some(run) if run.status == momo_agent::RunStatus::AwaitingApproval => {
                            return Ok(Err(ToolFailure::Conflict));
                        }
                        Some(_) => {}
                        None => return Ok(Err(ToolFailure::Unavailable)),
                    }
                    let released = momo_outbox::release_gateway_lease_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                        lease,
                    )
                    .await
                    .map_err(DbError::from)?;
                    // ADR-0162 증보 22 WK2 (#8092): nobody is at work on it. A run left `running` with a job nobody holds
                    // meets none of the rules that end one; back in line, the day of an unclaimed call ends it.
                    if released {
                        momo_agent::run::put_run_back_in_line_in_tx(
                            conn,
                            caller.workspace_id,
                            handle.run_id,
                        )
                        .await?;
                    }
                    // ADR-0200 증보 8 L3 (#6067): a lease handed back (or a job closed) — the eye of a run no
                    // longer taken comes off, in this tx.
                    momo_messaging::status_reaction::on_agent_jobs_released_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                    )
                    .await?;
                    Ok(if released {
                        Ok(json!({"status": "released"}))
                    } else {
                        Err(ToolFailure::Conflict)
                    })
                }
            }
        })
    })
    .await
    .map_err(|error| internal("agent_port.job_lease", error))?;

    outcome
}

// ---------------------------------------------------------------------------
// oort_run_event / oort_run_complete
// ---------------------------------------------------------------------------

async fn run_event(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let raw_handle = required_str(args, "leaseHandle", 512)?.to_string();
    // The same byte ceilings the published schema declares — a reader looser
    // than the advertised bound would accept an argument the client was told
    // was invalid, which is the divergence this whole layer exists to remove.
    let (status, detail, text_delta) = validated_event_fields(
        optional_str(args, "status", 64)?,
        optional_str(args, "detail", 2_048)?,
        optional_str(args, "textDelta", 8_192)?,
    )
    .map_err(|error| failure_of(&error))?;
    let event_id = optional_uuid(args, "eventId")?.unwrap_or_else(Uuid::new_v4);
    // Read here, judged inside the transaction: a refused marker leaves an audit
    // row, and a row needs the caller's run to be proven first (D15).
    let raw_stage = match args.get("stage") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) if raw.len() <= momo_mcp::MAX_STAGE_BYTES as usize => {
            Some(raw.clone())
        }
        Some(_) => return Err(ToolFailure::InvalidArguments),
    };
    // ADR-0200 증보 7: the agent's activities and plan, read off arguments the schema layer
    // already judged (types, closed words, counts, byte envelopes) and judged again for
    // characters and ids inside the transaction, where a refusal may be audited.
    let raw_activities = raw_activities_of(args)?;
    let raw_plan = raw_plan_of(args)?;
    let secret = state.agent_port.envelope_secret().to_string();
    let message_refs_enabled = state.message_refs_enabled;

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_AGENT_RUNS_CALLBACK).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            let handle = match bound_handle(&identity, caller, &raw_handle, &secret) {
                Ok(handle) => handle,
                Err(failure) => return Ok(Err(failure)),
            };
            // One refusal at most per call, stage first: the whole call is refused and
            // nothing is written (the judgement precedes every ledger write below).
            let mut refused: Option<(ReportRejection, Option<ReportedViolation>, ToolFailure)> =
                None;
            let stage = match raw_stage
                .as_deref()
                .map(validated_gateway_stage)
                .transpose()
            {
                Ok(stage) => stage,
                Err(reason) => {
                    refused = Some((reason, None, ToolFailure::InvalidArguments));
                    None
                }
            };
            let report = if refused.is_some() {
                momo_agent::ActivityReport::default()
            } else {
                match momo_agent::ActivityReport::validate(
                    raw_activities.as_deref(),
                    raw_plan.as_deref(),
                ) {
                    Ok(report) => report,
                    Err(fault) => {
                        refused = Some(report_refusal(fault));
                        momo_agent::ActivityReport::default()
                    }
                }
            };
            if let Some((reason, violation, failure)) = refused {
                let lease = GatewayLeaseBinding {
                    job_id: handle.job_id,
                    lease_id: handle.lease_id,
                };
                let standing = report_standing_in_tx(
                    conn,
                    caller.workspace_id,
                    handle.run_id,
                    caller.agent_member_id,
                    lease,
                    true,
                )
                .await?;
                if standing == ReportStanding::Live {
                    write_report_rejected_audit(
                        conn,
                        caller.workspace_id,
                        handle.run_id,
                        caller.agent_member_id,
                        Some(caller.token_id),
                        momo_mcp::TOOL_RUN_EVENT,
                        reason,
                        violation,
                    )
                    .await?;
                    return Ok(Err(failure));
                }
                // Not live: the refused part is dropped and the ordinary lease verdict
                // answers (no audit row for a dead handle).
            }
            let recorded = record_gateway_event_in_tx(
                conn,
                caller.workspace_id,
                GatewayEventInput {
                    run_id: handle.run_id,
                    lease: GatewayLeaseBinding {
                        job_id: handle.job_id,
                        lease_id: handle.lease_id,
                    },
                    status,
                    detail,
                    text_delta,
                    stage,
                    report,
                    event_id,
                    actor_member_id: Some(caller.agent_member_id),
                    via_token_id: Some(caller.token_id),
                    hosted_lease: true,
                    message_refs_enabled,
                },
            )
            .await?;
            Ok(recorded.map_err(|error| lease_failure_of(&error)))
        })
    })
    .await
    .map_err(|error| internal("agent_port.run_event", error))?;

    outcome?;
    Ok(json!({"status": "accepted"}))
}

/// A string-or-null field of one report item. The schema layer has judged the type; a miss
/// here is the plain refusal rather than a panic.
fn report_text(object: &Map<String, Value>, key: &str) -> Result<Option<String>, ToolFailure> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(ToolFailure::InvalidArguments),
    }
}

/// `oort_run_event.activities` as sent, before the character judgement (7-2).
fn raw_activities_of(
    args: &Map<String, Value>,
) -> Result<Option<Vec<momo_agent::RawActivity>>, ToolFailure> {
    let items = match args.get("activities") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Array(items)) => items,
        Some(_) => return Err(ToolFailure::InvalidArguments),
    };
    items
        .iter()
        .map(|item| {
            let object = item.as_object().ok_or(ToolFailure::InvalidArguments)?;
            Ok(momo_agent::RawActivity {
                id: report_text(object, "id")?.ok_or(ToolFailure::InvalidArguments)?,
                kind: report_text(object, "kind")?.ok_or(ToolFailure::InvalidArguments)?,
                label: report_text(object, "label")?,
                status: report_text(object, "status")?.ok_or(ToolFailure::InvalidArguments)?,
                n: match object.get("n") {
                    None | Some(Value::Null) => None,
                    Some(value) => Some(value.as_i64().ok_or(ToolFailure::InvalidArguments)?),
                },
            })
        })
        .collect::<Result<Vec<_>, _>>()
        .map(Some)
}

/// `oort_run_event.plan` as sent (`Some([])` clears the plan; `None` leaves it).
fn raw_plan_of(
    args: &Map<String, Value>,
) -> Result<Option<Vec<momo_agent::RawPlanItem>>, ToolFailure> {
    let items = match args.get("plan") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Array(items)) => items,
        Some(_) => return Err(ToolFailure::InvalidArguments),
    };
    items
        .iter()
        .map(|item| {
            let object = item.as_object().ok_or(ToolFailure::InvalidArguments)?;
            Ok(momo_agent::RawPlanItem {
                text: report_text(object, "text")?.ok_or(ToolFailure::InvalidArguments)?,
                status: report_text(object, "status")?.ok_or(ToolFailure::InvalidArguments)?,
            })
        })
        .collect::<Result<Vec<_>, _>>()
        .map(Some)
}

/// The refusal of one judged-and-failed report: the audit reason, the closed `{field, rule}`
/// the audit row carries, and the wire failure. The wire and the audit name the same closed
/// field and rule or neither (a name outside the closed lists falls back to the plain refusal).
fn report_refusal(
    fault: momo_agent::ReportFault,
) -> (ReportRejection, Option<ReportedViolation>, ToolFailure) {
    let reason = match fault.field.reason() {
        "plan_invalid" => ReportRejection::Plan,
        _ => ReportRejection::Activities,
    };
    match momo_mcp::RunEventViolation::from_names(
        fault.field.as_str(),
        fault.rule.as_str(),
        fault.index,
    ) {
        Some(violation) => (
            reason,
            Some(violation.into()),
            ToolFailure::InvalidRunEvent(violation),
        ),
        None => (reason, None, ToolFailure::InvalidArguments),
    }
}

async fn run_complete(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let raw_handle = required_str(args, "leaseHandle", 512)?.to_string();
    let status = required_str(args, "status", 32)?;
    let error_text = optional_str(args, "error", 4_000)?;
    let succeeded = momo_agent::completion_status(Some(status), error_text)
        .map_err(|_| ToolFailure::InvalidArguments)?;
    // Redacted here, before the text can reach `message.body` and be broadcast
    // to every member of the channel — the same call the REST callback makes.
    let safe_error = sanitized_gateway_error(error_text, &state.agent_gateway.secret);
    let body = optional_str(args, "body", 8_000)?.map(str::to_string);
    let (usage, usage_detail) = usage_from_arguments(args)?;
    let raw_artifacts = args.get("artifacts").cloned();
    // E8 — format-checked here, outside the transaction, so a malformed report
    // never opens one. The lease is untouched, so the agent can complete again
    // without (or with a corrected) `appsUsed`.
    let apps_used =
        validated_apps_used(args.get("appsUsed")).map_err(|_| ToolFailure::InvalidArguments)?;
    // #4054 — the site's 「막힘」 report, refused whole when malformed (the agent
    // can fix its call). A hosted connection cannot be told to be a Mac or Hermes
    // from here, so the notice carries no `site`.
    let app_notice = validated_app_notice(args.get("appNotice"), None)
        .map_err(|_| ToolFailure::InvalidArguments)?;
    let secret = state.agent_port.envelope_secret().to_string();
    let message_refs_enabled = state.message_refs_enabled;
    let subscription_agents_enabled = state.agent_port.config.subscription_agents_enabled;
    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_AGENT_RUNS_CALLBACK).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            let handle = match bound_handle(&identity, caller, &raw_handle, &secret) {
                Ok(handle) => handle,
                Err(failure) => return Ok(Err(failure)),
            };
            // ADR-0235 D8 · ADR-0229 R84 (#7755): signal run completion refuses expired leases and
            // lost address/assignment/channel/message scope before any audit, post, or settlement.
            let is_signal_run =
                match verify_live_signal_lease_and_scope_in_tx(conn, caller, &handle).await? {
                    Ok(scope) => scope.is_some(),
                    Err(failure) => return Ok(Err(failure)),
                };
            // D12 — a malformed `artifacts` (or, ADR-0162 증보 5 C1, a broken
            // result-contract cross rule) refuses the WHOLE completion before
            // anything is written; the audit row is the only trace, and the lease
            // is untouched so the agent can fix the named field and complete again.
            let artifacts = match validated_gateway_artifacts(
                raw_artifacts.as_ref(),
                momo_t3::work_share::allowed_pr_hosts(),
            ) {
                Ok(artifacts) => artifacts,
                Err(refusal) => {
                    let lease = GatewayLeaseBinding {
                        job_id: handle.job_id,
                        lease_id: handle.lease_id,
                    };
                    let standing = report_standing_in_tx(
                        conn,
                        caller.workspace_id,
                        handle.run_id,
                        caller.agent_member_id,
                        lease,
                        !is_signal_run,
                    )
                    .await?;
                    if standing == ReportStanding::Live {
                        write_report_rejected_audit(
                            conn,
                            caller.workspace_id,
                            handle.run_id,
                            caller.agent_member_id,
                            Some(caller.token_id),
                            momo_mcp::TOOL_RUN_COMPLETE,
                            refusal.reason,
                            Some(refusal.violation.into()),
                        )
                        .await?;
                        // ADR-0162 증보 5 C3 — still -32602, now naming the field
                        // and the closed rule so the agent can fix just that.
                        return Ok(Err(ToolFailure::InvalidArtifacts(refusal.violation)));
                    }
                    // Not live: drop the artifacts and let the ordinary
                    // path answer (a finished run replays its first answer) (no audit row for a dead handle).
                    None
                }
            };
            // ADR-0162 증보 22 WK4 (#8092): no key of oort is stored in an answer.
            let (workspace_id, channel_id) = (caller.workspace_id, handle.channel_id);
            let body = match body {
                Some(body) => Some(
                    super::posted_keys::without_keys_in_tx(conn, workspace_id, channel_id, body)
                        .await?,
                ),
                None => None,
            };
            let completed = complete_gateway_run_in_tx(
                conn,
                caller.workspace_id,
                GatewayCompleteInput {
                    run_id: handle.run_id,
                    // Always present here: a sealed handle cannot exist without
                    // both halves of the binding it was minted from.
                    lease: Some(GatewayLeaseBinding {
                        job_id: handle.job_id,
                        lease_id: handle.lease_id,
                    }),
                    succeeded,
                    body,
                    safe_error,
                    usage,
                    usage_detail,
                    artifacts,
                    apps_used,
                    app_notice,
                    actor_member_id: Some(caller.agent_member_id),
                    via_token_id: Some(caller.token_id),
                    subscription_agents_enabled,
                    claude_subscription_agents_enabled,
                    hosted_lease: !is_signal_run,
                    message_refs_enabled,
                },
            )
            .await?;
            Ok(completed.map_err(|error| lease_failure_of(&error)))
        })
    })
    .await
    .map_err(|error| internal("agent_port.run_complete", error))?;

    let (message_id, seq, status) = outcome?;
    Ok(json!({"status": status, "messageId": message_id, "seq": seq}))
}

// ---------------------------------------------------------------------------
// oort_action_propose
// ---------------------------------------------------------------------------

/// The refusals of a proposal that cost one lock each and no work, **in the order the
/// proposal's transaction has always made them**:
///
/// 1. **the lease must still be live and still ours** — the judgement `oort_run_complete`
///    makes through `complete_gateway_run_in_tx`, applied to proposing because parking a run is
///    no less consequential than settling one. `bound_handle` proves *identity* (workspace,
///    agent, connection, approved channel) and nothing about the lease: a handle whose lease
///    expired and whose job was re-claimed by a newer worker still decodes and still binds.
///    Without this check that stale handle could park the run, and the worker that actually
///    holds the job would then get 409 on every `oort_run_complete` until the one-hour TTL — a
///    turn nobody can finish, caused by a proposal nobody asked for. ADR-0186 D2 gives the
///    park to the lease holder; this is what makes that true. `allow_settled: false` — a done
///    job may be replayed into `run_complete` (the retry window), but never into a new
///    proposal;
/// 2. the handle and the run are about the same work: the channel sealed into the handle is
///    the one the human approved for this connection and the run's own channel is where the
///    card must land. They are the same channel by construction — a disagreement means the
///    handle and the run are not about the same work, and guessing which to believe is not an
///    option;
/// 3. a run already parked, already settled, or paused cannot raise a second card.
///    `park_run_for_approval_in_tx` would refuse anyway; answering here means the refusal is
///    `Conflict` rather than an indistinguishable late failure after three writes.
///
/// The proposal's transaction asks this, and so does `prepare_expression` **before it fetches
/// or decodes a single picture**: one function, so the cheap answer and the authoritative one
/// cannot become two judgements. (The pending ceiling is the fourth cheap refusal:
/// [`pending_ceiling_reached_in_tx`].)
async fn refuse_unusable_run_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
    handle: &LeaseHandle,
    run: &momo_agent::GatewayRunSnapshot,
) -> Result<Result<(), ToolFailure>, DbError> {
    let lease_snapshot = momo_outbox::lock_gateway_lease_in_tx(
        conn,
        caller.workspace_id,
        handle.run_id,
        run.agent_member_id,
        GatewayLeaseBinding {
            job_id: handle.job_id,
            lease_id: handle.lease_id,
        },
    )
    .await
    .map_err(DbError::from)?;
    if !momo_outbox::gateway_lease_authorized_hosted(lease_snapshot, handle.lease_id, false) {
        return Ok(Err(ToolFailure::Conflict));
    }
    if run.agent_member_id != caller.agent_member_id || run.channel_id != handle.channel_id {
        return Ok(Err(ToolFailure::HandleRefused));
    }
    if run.status.is_approval_held() || run.status.is_terminal() {
        return Ok(Err(ToolFailure::Conflict));
    }
    // ADR-0229 D2 R28 (#7758): refuse proposing a card through a run handle started
    // before a wider channel read grant (②/③) on this channel was revoked.
    if let Err(failure) =
        refuse_revoked_wider_read_grant_run_in_tx(conn, caller.workspace_id, run).await?
    {
        return Ok(Err(failure));
    }
    Ok(Ok(()))
}

/// Does the agent already have the most `workspace_action` cards waiting that it may
/// (ADR-0186 증보 V1-e, [`momo_agent::MAX_PENDING_WORKSPACE_ACTIONS`])?
///
/// This is the count the proposal's transaction takes behind a `FOR NO KEY UPDATE` lock on the
/// agent's `member` row (`lock_agent_and_count_pending_workspace_actions_in_tx` is exactly
/// `count_pending_workspace_actions_in_tx(..).all`), read here **without** the lock:
/// `prepare_expression` asks it only to spare a call that is going to be refused its fetches
/// and decodes. The proposal's own transaction asks again under the lock and stays the
/// authority — taking that lock in a read-only step would only invite the lock-order cycle the
/// proposal's first lines are written to avoid.
async fn pending_ceiling_reached_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
) -> Result<bool, DbError> {
    Ok(momo_agent::count_pending_workspace_actions_in_tx(
        conn,
        caller.workspace_id,
        caller.agent_member_id,
    )
    .await?
    .all >= momo_agent::MAX_PENDING_WORKSPACE_ACTIONS)
}

/// The agents whose `expression.create` candidates are being fetched and decoded right now.
fn preparing_agents() -> &'static std::sync::Mutex<std::collections::HashSet<Uuid>> {
    static PREPARING: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<Uuid>>> =
        std::sync::OnceLock::new();
    PREPARING.get_or_init(Default::default)
}

/// **The one preparation an agent may have under way** (#4829 review round 1). A proposal's
/// candidates are fetched (up to 5 MiB each) and decoded (the process-wide, two-slot decoder)
/// before any transaction writes; an agent that starts several at once multiplies that work for
/// nothing a person can use, because one proposal parks its run and the ceiling is three.
/// Entering takes the agent's place and **dropping the guard gives it back** — also when the
/// request is cancelled with a half-finished preparation — so a dropped connection cannot lock an
/// agent out. The set holds ids of agents that are preparing *now*, so it cannot grow.
pub(crate) struct Preparing {
    agent: Uuid,
}

impl Preparing {
    pub(crate) fn enter(agent: Uuid) -> Option<Preparing> {
        let mut preparing = preparing_agents()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Not `bool::then_some`: it builds the guard even when the agent is already preparing,
        // and dropping that guard would take this very lock again (and, if it did not block,
        // would remove the *other* preparation's entry).
        if preparing.insert(agent) {
            Some(Preparing { agent })
        } else {
            None
        }
    }
}

impl Drop for Preparing {
    fn drop(&mut self) {
        preparing_agents()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.agent);
    }
}

/// Ask a person to make one workspace change (ADR-0186 D2).
///
/// The whole tool is the approval producer #979 already wrote, called with a
/// different `action_type`:
///
/// 1. the arguments are normalised by the registry's own validators
///    (`routes::actions::validated_action_args`), **outside** the transaction,
///    so a bad proposal never opens one;
/// 2. inside one tenant transaction: the scope is re-proved, the handle's
///    **identity** binding is re-checked (`bound_handle` — workspace, agent,
///    connection and the human's still-current channel approval) and its
///    **lease** is separately proved live and still ours, the run is locked, an
///    `approval` row is inserted, the
///    `approval_request` card goes out through `send_message_in_tx` (the same
///    `channel_seq` bump and the same outbox row a human's message takes), the
///    approval is joined to its card, and the run is parked.
///
/// Everything commits together or not at all, because the two shapes a partial
/// write produces — a parked run with no card, a card with no park — both strand
/// a person waiting on a decision nobody can make.
///
/// **No new outbox producer.** The card's broadcast is `send_message_in_tx`'s
/// own, and no resume job is enqueued: a workspace action's decision executes it
/// directly (AX-3b) rather than handing the run back to a model, which is what
/// `payload.resume_model = null` says out loud.
async fn action_propose(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    // `handle`, not `leaseHandle`: ADR-0186 D2 names the field, and the value is
    // the same sealed `oort_jobs_claim` handle the lease verbs take.
    let raw_handle = required_str(args, "handle", 512)?.to_string();
    let action_id = required_str(args, "actionId", 128)?;
    // ADR-0201 증보 v2 H6: a team-AI-only id through this door answers exactly as
    // an unknown id does — before any argument is read — so an external agent can
    // neither raise the helper's settings cards nor learn that they exist.
    let action = momo_agent::actions::proposable_action_by_id(
        action_id,
        momo_agent::actions::ProposalDoor::AgentPort,
    )
    .ok_or(ToolFailure::InvalidArguments)?;
    let rationale = optional_str(args, "rationale", 280)?.map(str::to_string);
    let raw_args = args.get("args").cloned().unwrap_or_else(|| json!({}));
    // The pure half of the normaliser runs here, **before** a transaction opens,
    // so a malformed proposal never costs one. Resolution against the workspace
    // (ADR-0186 증보 V1-a/b) needs the connection and happens inside, below.
    let proposed_at_ms = chrono::Utc::now().timestamp_millis();
    let pure = crate::routes::actions::validated_action_args(action, &raw_args, proposed_at_ms)
        .map_err(|error| failure_of(&crate::error::ApiError::from(error)))?;
    // **An avatar image is turned into server-made bytes before anything else
    // happens** (ADR-0186 증보 v3 V3-2a): decoded and re-encoded under a timeout, off
    // the async threads, and — for a workspace file — fetched from Drive *outside*
    // any database transaction. Nothing the agent sent survives this step.
    let prepared_avatar = prepare_avatar(state, caller, &pure.args, &raw_handle).await?;
    // **`expression.create`: every candidate is fetched, decoded and re-encoded before the
    // transaction opens** (ADR-0218 D2: decoding never holds a row lock). A link goes through
    // the guarded transport, an attachment through Drive, generated bytes through the
    // isolated decoder; nothing the agent sent survives this step but the metadata it named.
    let prepared_expression = prepare_expression(state, caller, &pure.args, &raw_handle).await?;

    let secret = state.agent_port.envelope_secret().to_string();
    let message_refs_enabled = state.message_refs_enabled;
    let now = chrono::Utc::now();
    let expires_at = momo_agent::default_expires_at(now, momo_agent::DEFAULT_TTL_SECONDS);

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        let mut prepared_expression = prepared_expression;
        Box::pin(async move {
            // **Lock order** (second security review of #3797): the display-name
            // advisory lock is the **first** thing this transaction takes — before
            // `authorize_in_tx`, whose hosted-identity read holds the proposer's member
            // row `FOR SHARE`. An approval and the human `PATCH …/agents/{agent}` take
            // the advisory lock and *then* the target's member row `FOR UPDATE`;
            // proposing in the opposite order (row first, lock second) deadlocks with a
            // concurrent approval of the same agent. The lock is re-entrant, so the
            // resolver's own acquisition later in this transaction is a no-op.
            if matches!(
                action.id,
                momo_agent::actions::ACTION_AGENT_RENAME
                    | momo_agent::actions::ACTION_AGENT_PROFILE_UPDATE
            ) {
                momo_messaging::lock_display_name_namespace_in_tx(conn, caller.workspace_id)
                    .await?;
            }
            // **The agent's unasked-card lock, also first** (ADR-0186 증보 v5 U-d, #4704 PR B —
            // the follow-up of PR A's second security review). The three places an agent may have
            // waiting are shared between what a person asked for (this call) and what the agent
            // raised unasked (`oort_action_initiate`), and each counts and then inserts. The
            // unasked door counts behind this very advisory lock and takes no row lock on the
            // agent's `member`, so the `FOR NO KEY UPDATE` the count below takes would not keep it
            // out: a person's proposal and an unasked card could both read "two" and both raise a
            // third. Taking the lock **before** `authorize_in_tx` (whose identity read share-locks
            // the member row) is the only order that cannot cycle with that door, which holds the
            // lock and then only share-locks. Nothing else takes this key, so it waits on nothing
            // but the agent's own other calls.
            momo_agent::initiative::lock_agent_initiative_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
            )
            .await?;
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_WORKSPACE_PROPOSE).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            let handle = match bound_handle(&identity, caller, &raw_handle, &secret) {
                Ok(handle) => handle,
                Err(failure) => return Ok(Err(failure)),
            };
            // The same lock the gateway callbacks take: it re-proves that the
            // agent is still an active agent member AND still a member of the
            // run's channel, so an agent removed from the room mid-run cannot
            // raise a card in it.
            let Some(run) =
                momo_agent::lock_gateway_run_in_tx(conn, caller.workspace_id, handle.run_id)
                    .await?
            else {
                return Ok(Err(ToolFailure::Unavailable));
            };
            // **The lease must still be live and still ours, the handle and the run must be
            // about the same work, and the run must not already be parked, settled or
            // paused** — the three refusals `prepare_expression` already made, before it
            // fetched or decoded anything, from this same function (#4829 review round 1).
            // Judged again here because this transaction is the authority: the first answer
            // was given without holding anything for the seconds the preparation took.
            if let Err(failure) = refuse_unusable_run_in_tx(conn, caller, &handle, &run).await? {
                return Ok(Err(failure));
            }
            // ADR-0241 D6 (#8175): no card where nothing new is taken, and the run that asked is over.
            // Before anything is staged for the card.
            if crate::routes::agent_gateway::ended_in_shut_dm_in_tx(
                conn,
                caller.workspace_id,
                handle.run_id,
                &run,
                GatewayLeaseBinding {
                    job_id: handle.job_id,
                    lease_id: handle.lease_id,
                },
                message_refs_enabled,
            )
            .await?
            .is_some()
            {
                return Ok(Err(ToolFailure::Conflict));
            }
            // **The two "already full" answers come first — for the two actions whose
            // text is judged against the roster** (증보 v3, security review of #3797):
            // `Conflict` must not depend on whether the proposal's *text* passes the
            // roster-name rules, or an agent that already holds a pending proposal
            // could tell 409 from 400 and so probe which names exist. Neither check
            // reads the text: the ceiling counts, and the same-target check resolves
            // only **who the proposal is about**. The other actions keep their order
            // (resolution, then the ceiling), which the v2 suite pins.
            let judges_text_against_roster = matches!(
                action.id,
                momo_agent::actions::ACTION_AGENT_RENAME
                    | momo_agent::actions::ACTION_AGENT_PROFILE_UPDATE
            );
            if judges_text_against_roster {
                // The pending ceiling (증보 V1-e): the agent's `member` row is locked
                // first so concurrent runs of one agent cannot each read "2 pending"
                // and each add a third.
                let pending = momo_agent::lock_agent_and_count_pending_workspace_actions_in_tx(
                    conn,
                    caller.workspace_id,
                    caller.agent_member_id,
                )
                .await?;
                if pending >= momo_agent::MAX_PENDING_WORKSPACE_ACTIONS {
                    return Ok(Err(ToolFailure::Conflict));
                }
                // A second proposal about the same agent while one waits (증보 V4-M-9):
                // the target's row is locked first so two simultaneous proposals
                // cannot both see "none".
                if let Some(target) = crate::routes::actions::early_target_agent_in_tx(
                    conn,
                    caller.workspace_id,
                    caller.agent_member_id,
                    action,
                    &raw_args,
                    proposed_at_ms,
                )
                .await?
                {
                    if momo_agent::lock_target_and_find_pending_action_in_tx(
                        conn,
                        caller.workspace_id,
                        action.id,
                        target,
                    )
                    .await?
                    {
                        return Ok(Err(ToolFailure::Conflict));
                    }
                }
            }
            // **Resolved inside the transaction** (ADR-0186 증보 V1-a/b): names are
            // looked up against the workspace as it is now, and the card rows are
            // built from what was found, never from the agent's strings. A
            // resolution failure is the same `InvalidArguments` as a malformed
            // argument — it never says which name failed.
            let mut resolved = match crate::routes::actions::resolve_action_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
                // The run the card is raised in: `member.avatar.set` derives the person
                // it is about from it (and from nothing the agent typed).
                Some(handle.run_id),
                action,
                &raw_args,
                proposed_at_ms,
            )
            .await?
            {
                Ok(resolved) => resolved,
                // Every resolution failure is the one `InvalidArguments`, whatever
                // status the resolver chose: mapping the status through
                // `failure_of` would let a 404 vs a 409 say which name failed.
                Err(_) => return Ok(Err(ToolFailure::InvalidArguments)),
            };
            // The pending ceiling for the actions whose answer does not depend on the
            // roster (증보 V1-e): after resolution, as in v2.
            if !judges_text_against_roster {
                let pending = momo_agent::lock_agent_and_count_pending_workspace_actions_in_tx(
                    conn,
                    caller.workspace_id,
                    caller.agent_member_id,
                )
                .await?;
                if pending >= momo_agent::MAX_PENDING_WORKSPACE_ACTIONS {
                    return Ok(Err(ToolFailure::Conflict));
                }
            }
            // A second rename of the same agent while one waits is refused
            // (증보 V4-M-9): the target's row is locked first so two simultaneous
            // proposals cannot both see "none".
            if let crate::routes::actions::GateSubject::Agent(target)
            | crate::routes::actions::GateSubject::Member(target) = resolved.subject
            {
                if momo_agent::lock_target_and_find_pending_action_in_tx(
                    conn,
                    caller.workspace_id,
                    action.id,
                    target,
                )
                .await?
                {
                    return Ok(Err(ToolFailure::Conflict));
                }
            }
            // `queued → running`, idempotent and non-regressive. A hosted run is
            // still `queued` until its first progress event, and an adapter that
            // claims a job and proposes without reporting progress first is
            // normal — the park below requires `running`.
            // **Stage the avatar image** (V3-2a): the server-re-encoded bytes become a
            // `staged` row for the *target* agent, and the stored arguments, the pins
            // and the card preview all name that row and its sha256 — never the
            // agent's bytes, never an id it chose.
            let mut avatar_preview: Option<Value> = None;
            let mut staged_image_id: Option<Uuid> = None;
            if let Some(prepared) = &prepared_avatar {
                // The image is staged for the **subject** the resolver named: the target
                // agent (`agent.profile.update`) or the person the run was raised by
                // (`member.avatar.set`). The bytes were prepared for one of the two, and a
                // mismatch (the run's requester changed between the two transactions) is a
                // refusal, never a re-aim.
                let target = match (resolved.subject, prepared.for_member) {
                    (crate::routes::actions::GateSubject::Agent(target), None) => target,
                    (crate::routes::actions::GateSubject::Member(target), Some(prepared_for))
                        if target == prepared_for =>
                    {
                        target
                    }
                    _ => return Ok(Err(ToolFailure::InvalidArguments)),
                };
                momo_messaging::purge_stale_staged_avatar_images_in_tx(conn, caller.workspace_id)
                    .await?;
                let image_id = momo_messaging::stage_avatar_image_in_tx(
                    conn,
                    caller.workspace_id,
                    target,
                    caller.agent_member_id,
                    prepared.origin,
                    &prepared.image,
                )
                .await?;
                staged_image_id = Some(image_id);
                let sha256 = hex_lower(&prepared.image.sha256);
                let staged = json!({
                    "source": "staged",
                    "imageId": image_id.to_string(),
                    "sha256": sha256,
                    "origin": prepared.origin,
                });
                if let Some(object) = resolved.validated.normalized.as_object_mut() {
                    object.insert("avatar".into(), staged);
                }
                if let Some(object) = resolved.pins.as_object_mut() {
                    object.insert(
                        "avatar".into(),
                        json!({"imageId": image_id.to_string(), "sha256": sha256}),
                    );
                }
                // Everything here is the server's: ids, hash, measured size.
                avatar_preview = Some(json!({
                    "kind": "avatar_image",
                    "imageId": image_id.to_string(),
                    "sha256": sha256,
                    "mime": prepared.image.mime,
                    "width": prepared.image.width,
                    "height": prepared.image.height,
                    "sizeBytes": prepared.image.bytes.len(),
                    "origin": prepared.origin,
                }));
                if let Some(preview) = avatar_preview.as_mut() {
                    momo_workspace_actions::profile_avatar::add_previous_in_tx(
                        conn,
                        caller.workspace_id,
                        target,
                        preview,
                    )
                    .await?;
                }
            }
            // Backstop for the invariant the handler promises: no raw avatar input
            // (bytes, a file id the agent chose) reaches the stored arguments.
            if let Some(avatar) = resolved.validated.normalized.get("avatar") {
                let source = avatar.get("source").and_then(Value::as_str);
                if matches!(source, Some("generated") | Some("attachment")) {
                    discard_staged(conn, caller.workspace_id, staged_image_id).await?;
                    return Ok(Err(ToolFailure::InvalidArguments));
                }
            }
            // **`expression.create`: what is stored is the ids of the drafts, nothing else**
            // (ADR-0186 v8). The candidates were prepared before this transaction; here they
            // are matched to what the resolver just proved, and the stored arguments become
            // the draft ids. Every refusal is before the park below: a refusal that commits
            // must not leave a parked run behind.
            let mut expression_drafts: Option<(
                Vec<Uuid>,
                Vec<momo_expressions::action::Candidate>,
                Option<Uuid>,
            )> = None;
            if let crate::routes::actions::ActionArgs::ExpressionCreate { candidates, .. } =
                &resolved.validated.args
            {
                let Some(PreparedExpression {
                    candidates: prepared,
                    assembly,
                }) = prepared_expression.take()
                else {
                    return Ok(Err(ToolFailure::InvalidArguments));
                };
                if prepared.len() != candidates.len()
                    || prepared
                        .iter()
                        .zip(candidates.iter())
                        .any(|(prepared, proposed)| prepared.meta != proposed.meta)
                {
                    return Ok(Err(ToolFailure::InvalidArguments));
                }
                // **A kept assembly is taken by exactly one proposal** (G3.6). The pictures were
                // read before this transaction; here the assembly's row is locked and proved
                // again — still this agent's, still live — so two proposals that both read it
                // cannot both take it: the second waits, finds it reclaimed, and is refused like
                // an unknown id. A refusal here is before the park below, like every other.
                if let Some(assembly) = assembly {
                    if !momo_expressions::assembly::lock_ready_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                        assembly,
                    )
                    .await
                    .map_err(crate::routes::approvals::expression_db_error)?
                    {
                        return Ok(Err(ToolFailure::InvalidArguments));
                    }
                }
                let ids: Vec<Uuid> = (0..prepared.len()).map(|_| Uuid::new_v4()).collect();
                resolved.validated.normalized =
                    json!({"drafts": ids.iter().map(Uuid::to_string).collect::<Vec<_>>()});
                expression_drafts = Some((ids, prepared, assembly));
            }
            // A pin card's structured preview (ADR-0186 증보 v5 U-e): the ids a client opens the
            // message by and the length the approver weighs the quote against. All of it is the
            // server's reading of the stored message; none of it is the agent's.
            let message_preview: Option<Value> = match &resolved.validated.args {
                crate::routes::actions::ActionArgs::MessagePin {
                    target: Some(target),
                    ..
                } => Some(momo_agent::actions::message_pin_preview(
                    target.id,
                    target.channel_id,
                    &target.card,
                )),
                _ => None,
            };
            momo_agent::mark_run_started_in_tx(conn, handle.run_id).await?;
            // **The park happens before the approval, not after.**
            //
            // Its `status = 'running'` guard is the one thing in this
            // transaction that can legitimately answer "no", and a refusal after
            // the approval row and the card were written would have to roll them
            // back through an error path that cannot carry `Conflict`. Doing it
            // first means the refusal costs nothing and the three writes below
            // are unconditional. The run row is already locked `FOR UPDATE` by
            // the snapshot above, so nothing can move it in between.
            if !momo_agent::park_run_for_approval_in_tx(conn, handle.run_id, expires_at).await? {
                // `with_tenant_tx` commits on a handled refusal: drop the unbound row.
                discard_staged(conn, caller.workspace_id, staged_image_id).await?;
                return Ok(Err(ToolFailure::Conflict));
            }

            let mut payload = momo_agent::workspace_action_payload(
                action.id,
                &resolved.validated.normalized,
                rationale.as_deref(),
                caller.agent_member_id,
            );
            // Bind the card to the authenticated connection that raised it,
            // rather than whichever connection exists when a person decides.
            // The decision resolver re-proves this id without requiring an
            // unexpired access token (#4821, ADR-0186 U-d).
            if resolved.pins.is_null() {
                resolved.pins = json!({});
            }
            resolved.pins["hostedConnection"] = json!(identity.connection_id);
            if let Some(action_block) = payload.get_mut("action").and_then(Value::as_object_mut) {
                // The ids the names resolved to, for the decision to compare.
                action_block.insert("pins".into(), resolved.pins.clone());
            }
            // ADR-0204 증보 6 D6-2: the card carries the same answer the push and the
            // `push_action` refusal give, judged on the payload that is about to be stored.
            let decision = momo_agent::actions::decision_mode(
                momo_agent::ACTION_TYPE_WORKSPACE_ACTION,
                &payload,
            );
            let owner_decides = momo_agent::proposes_admin_invite(&payload);
            let approval_id = momo_agent::create_pending_approval_in_tx(
                conn,
                caller.workspace_id,
                momo_agent::NewApproval {
                    run_id: handle.run_id,
                    channel_id: run.channel_id,
                    // The **agent** asked. `approval.requested_by` is a member
                    // id like any other, and it is also what makes self-approval
                    // structurally impossible: a decision requires
                    // `member.kind = 'human'`.
                    requested_by: caller.agent_member_id,
                    action_type: momo_agent::ACTION_TYPE_WORKSPACE_ACTION.to_string(),
                    payload,
                    expires_at,
                },
            )
            .await?;
            // The drafts stand behind the approval row (the FK), so they are inserted now, in
            // this same transaction; the card shows them exactly as stored.
            let mut expression_card: Option<Value> = None;
            if let Some((ids, items, assembly)) = expression_drafts.take() {
                momo_expressions::action::insert_candidates_in_tx(
                    conn,
                    caller.workspace_id,
                    approval_id,
                    caller.agent_member_id,
                    expires_at,
                    &ids,
                    items,
                )
                .await
                .map_err(crate::routes::approvals::expression_db_error)?;
                // The bytes moved into the drafts in this very transaction: the kept copy is
                // reclaimed with them (idempotent; the row stays as a record, `expired`).
                if let Some(assembly) = assembly {
                    momo_expressions::assembly::reclaim_in_tx(conn, caller.workspace_id, assembly)
                        .await
                        .map_err(crate::routes::approvals::expression_db_error)?;
                }
                expression_card = Some(
                    momo_expressions::action::card_in_tx(conn, caller.workspace_id, approval_id)
                        .await
                        .map_err(crate::routes::approvals::expression_db_error)?,
                );
            }
            // #4646 (ADR-0148 증보, ADR-0186 증보 v6 R-c): the card stands where the run's answer will
            // — under the request's thread, or under the request itself at a channel's top level —
            // on the spine that keeps the thread's rollup. `run.trigger_root_id` is decided once,
            // in the statement that locked the run.
            // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요.
            let line = momo_messaging::mask_agent_line_in_tx(
                conn,
                caller.workspace_id,
                NewMessage {
                    channel_id: run.channel_id,
                    author_member_id: caller.agent_member_id,
                    message_type: MessageType::ApprovalRequest,
                    body: Some(momo_agent::actions::workspace_action_request_body_with(
                        action,
                        Some(&resolved.validated.normalized),
                        false,
                    )),
                    props: {
                        let mut props = momo_agent::workspace_action_request_props(
                            approval_id,
                            handle.run_id,
                            run.channel_id,
                            action,
                            {
                                let mut block = momo_agent::action_block(
                                    action,
                                    resolved.validated.rows.clone(),
                                    rationale.as_deref(),
                                );
                                if let (Some(preview), Some(object)) = (
                                    avatar_preview.as_ref().or(message_preview.as_ref()),
                                    block.as_object_mut(),
                                ) {
                                    object.insert("preview".into(), preview.clone());
                                }
                                // ADR-0218 `Approval`: the candidates as stored, in
                                // `approval_request.props.action.expression`.
                                if let (Some(card), Some(object)) =
                                    (expression_card.as_ref(), block.as_object_mut())
                                {
                                    object.insert("expression".into(), card.clone());
                                }
                                // ADR-0243 D3: the card says who may press 승인, before anybody
                                // does and when somebody else did.
                                if let (true, Some(object)) = (owner_decides, block.as_object_mut())
                                {
                                    object.insert(
                                        "required_role".into(),
                                        json!(momo_agent::REQUIRED_ROLE_OWNER),
                                    );
                                }
                                block
                            },
                            expires_at,
                        );
                        // A rename of ANOTHER agent says so in the sentence the
                        // approver reads first (증보 V4).
                        if let (Some(summary), Some(object)) =
                            (&resolved.validated.summary, props.as_object_mut())
                        {
                            object.insert("summary".into(), Value::String(summary.clone()));
                        }
                        momo_agent::actions::stamp_decision_mode(&mut props, decision);
                        props
                    },
                    root_id: run.trigger_root_id,
                    reply_to_id: None,
                    // A key **derived from** the approval id, not the approval
                    // id itself — see `momo_agent::card_client_msg_id`. The
                    // rejection and expiry `tool_result` lines for this same
                    // approval are authored by this same agent in this same
                    // channel and keyed on `approval.id`, so reusing it here
                    // would make the card and its own outcome line collide on
                    // `message_client_idem_uniq` and silently drop one of them.
                    client_msg_id: Some(momo_agent::card_client_msg_id(approval_id)),
                    run_id: Some(handle.run_id),
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;
            let card = send_thread_notice_in_tx(conn, caller.workspace_id, line).await?;
            momo_agent::attach_request_message_in_tx(
                conn,
                caller.workspace_id,
                approval_id,
                card.message.id,
            )
            .await?;
            // ADR-0200 증보 8 L3 (#6067): a start is a take. After the card (ADR-0245 CQ2-7): the eye locks the asker's
            // message, and an answer to that message takes the channel's counter first.
            momo_messaging::status_reaction::on_run_taken_in_tx(
                conn,
                caller.workspace_id,
                handle.run_id,
            )
            .await?;
            // The staged image belongs to **this** approval, in the database's own
            // record (write-once): a decision accepts it under no other.
            if let Some(image_id) = staged_image_id {
                if !momo_messaging::bind_staged_image_to_approval_in_tx(
                    conn,
                    caller.workspace_id,
                    image_id,
                    approval_id,
                )
                .await?
                {
                    return Err(DbError::from(momo_db::sqlx::Error::RowNotFound));
                }
                // A `member.avatar.set` proposal is on the record the moment it is staged
                // (ids, origin, measured size, a sha256 prefix — never the bytes).
                if action.id == momo_agent::actions::ACTION_MEMBER_AVATAR_SET {
                    if let (Some(preview), crate::routes::actions::GateSubject::Member(person)) =
                        (&avatar_preview, resolved.subject)
                    {
                        let mut detail = preview.clone();
                        if let Some(object) = detail.as_object_mut() {
                            object.remove("kind");
                            object.remove("previousAvatarUrl");
                            if let Some(sha) = object.get("sha256").and_then(Value::as_str) {
                                let prefix = sha.chars().take(12).collect::<String>();
                                object.remove("sha256");
                                object.insert("sha256_prefix".into(), json!(prefix));
                            }
                            object.insert("approval_id".into(), json!(approval_id.to_string()));
                            object.insert(
                                "via_agent".into(),
                                json!(caller.agent_member_id.to_string()),
                            );
                        }
                        momo_db::audit::write_audit(
                            conn,
                            &momo_db::audit::AuditEntry::new(
                                caller.workspace_id,
                                momo_agent::actions::AUDIT_MEMBER_AVATAR_STAGED,
                            )
                            .by(caller.agent_member_id)
                            .about(person)
                            .target("member", person)
                            .run(handle.run_id)
                            .with_schema(
                                momo_agent::actions::AUDIT_MEMBER_AVATAR_STAGED_SCHEMA,
                                detail,
                            ),
                        )
                        .await?;
                    }
                }
            }
            // #5084 — the rail is told the run now waits on a person. Last, in the park's own
            // transaction: the park above is guarded (a refusal returned before it), every `?`
            // after it rolls the whole proposal back, and the frame queues behind the card.
            crate::routes::shared::emit_awaiting_approval_agent_status(
                conn,
                momo_agent::AgentRunAddress {
                    workspace_id: caller.workspace_id,
                    channel_id: run.channel_id,
                    agent_member_id: caller.agent_member_id,
                    run_id: handle.run_id,
                },
                approval_id,
            )
            .await?;
            Ok(Ok(json!({
                "approvalId": approval_id,
                "status": "pending",
                "expiresAtMs": expires_at.timestamp_millis(),
                "cardMessageId": card.message.id,
            })))
        })
    })
    .await
    .map_err(|error| internal("agent_port.action_propose", error))?;

    outcome
}

// ---------------------------------------------------------------------------
// avatar images (ADR-0186 증보 2026-10-13 v3, V3-2a)
// ---------------------------------------------------------------------------

/// `expression.create`'s preparation (ADR-0186 v8 X8-1, ADR-0218 D3/D5), all of it **before**
/// any transaction that writes. One short read transaction proves who may propose and which
/// attachments are the requester's (V4's own judgement); then each candidate, in turn and inside
/// one deadline, is read and decoded (a link is not fetched here — #5899, below).
///
/// **The cheap refusals come first, the expensive work last** (#4829 review round 1). The pending
/// ceiling of three is the one flood defence this door has, and it only defends if the work that
/// costs something happens after it. So, in this order: (1) the read transaction refuses — with
/// the proposal's own predicates — a lease that is stale, a run that is parked, settled or
/// paused, and an agent that already has three cards waiting; (2) one preparation per agent at a
/// time; (3) a candidate stands in the decoder's line for a few seconds at most, in a line of two
/// at most (`media::process_waiting`). A link costs nothing here: it is fetched only by the
/// decision that approves it (#5899).
///
/// **What the request itself already shows comes before any candidate is touched** (#4900): the
/// face is a live human of this conversation (the resolver's own function), every link parses and
/// is not private from the start, every generated picture is strict base64 within 1 MiB and
/// starts like a picture. A bad third candidate is refused before the first two cost a Drive read,
/// a fetch or a decoder slot.
///
/// * `attachment`: the file from Drive, then the isolated decoder. A file that is not a
///   picture is the same `InvalidArguments` a stranger's photo is; a GIF takes the decoder's
///   full-frame check like any other source; a video is a manual card
///   (`video_processing_unavailable`, D4 on hold) decided from its first bytes, with no decoder
///   slot, no place in the line and no child process.
/// * `url`: judged by its shape only (HTTPS, 443, no credential or fragment, not private from the
///   start — that refuses the whole proposal) and **not fetched** (#5899): the candidate waits,
///   with no picture, until a person approves it; the decision then fetches it through
///   `momo-unfurl`'s guard (address pin, hops, 5 s, 5 MiB).
/// * `generated`: strict base64, at most 1 MiB, then the decoder. Bad bytes are the agent's
///   own fault: `InvalidArguments`, not a card.
///
/// A busy decoder is waited for within the remaining deadline; if no slot comes the call is
/// `Unavailable` (retry), never a `source_timeout` card. What is returned carries pictures and
/// the closed codes only: nothing fetched is ever handed back to the agent as text.
async fn prepare_expression(
    state: &AppState,
    caller: HostedCaller,
    args: &crate::routes::actions::ActionArgs,
    raw_handle: &str,
) -> Result<Option<PreparedExpression>, ToolFailure> {
    use crate::routes::actions::{ActionArgs, ExpressionImageSpec};
    use base64::Engine as _;
    use momo_expressions::{intake, media, Origin};
    let ActionArgs::ExpressionCreate {
        candidates,
        subject,
        ..
    } = args
    else {
        return Ok(None);
    };
    let face = *subject;
    let started = std::time::Instant::now();
    let remaining = || momo_expressions::action::PREPARE_DEADLINE.saturating_sub(started.elapsed());
    let secret = state.agent_port.envelope_secret().to_string();
    let raw_handle = raw_handle.to_string();
    let wanted: Vec<Wanted> = candidates
        .iter()
        .map(|candidate| match candidate.image {
            ExpressionImageSpec::Attachment(id) => Wanted::Attachment(id),
            ExpressionImageSpec::Assembled { assembly_id, index } => {
                Wanted::Assembled(assembly_id, index)
            }
            _ => Wanted::Nothing,
        })
        .collect();
    // The shape of the assembled part is refused before anything is opened (ADR-0218 G3.6): a
    // proposal draws on at most ONE kept assembly, and never names one candidate twice.
    let mut assembly: Option<Uuid> = None;
    let mut named: Vec<(Uuid, u8)> = Vec::new();
    for want in &wanted {
        if let Wanted::Assembled(id, index) = want {
            if assembly.is_some_and(|first| first != *id) || named.contains(&(*id, *index)) {
                return Err(ToolFailure::InvalidArguments);
            }
            assembly = Some(*id);
            named.push((*id, *index));
        }
    }
    let looked_up = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_WORKSPACE_PROPOSE).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            let handle = match bound_handle(&identity, caller, &raw_handle, &secret) {
                Ok(handle) => handle,
                Err(failure) => return Ok(Err(failure)),
            };
            let Some(run) =
                momo_agent::lock_gateway_run_in_tx(conn, caller.workspace_id, handle.run_id)
                    .await?
            else {
                return Ok(Err(ToolFailure::Unavailable));
            };
            // The refusals that cost nothing, before anything that does: the proposal's
            // own predicates (`refuse_unusable_run_in_tx` is the function its transaction
            // calls), then the ceiling of three cards waiting.
            if let Err(failure) = refuse_unusable_run_in_tx(conn, caller, &handle, &run).await? {
                return Ok(Err(failure));
            }
            if pending_ceiling_reached_in_tx(conn, caller).await? {
                return Ok(Err(ToolFailure::Conflict));
            }
            let Some((requester, channel_id)) = momo_messaging::requester_of_run_in_tx(
                conn,
                caller.workspace_id,
                handle.run_id,
                run.agent_member_id,
            )
            .await?
            else {
                return Ok(Err(ToolFailure::InvalidArguments));
            };
            // The face, if any, is a live human of THIS conversation: judged by the function the
            // proposal's resolver calls, before a candidate is fetched or decoded for a card that
            // would be refused. The same `InvalidArguments` the resolver gives, so nobody learns
            // here whether a person outside the room exists.
            if let Some(face) = face {
                if !momo_workspace_actions::action_resolve::face_is_human_in_room_in_tx(
                    conn,
                    caller.workspace_id,
                    face,
                    channel_id,
                )
                .await?
                {
                    return Ok(Err(ToolFailure::InvalidArguments));
                }
            }
            let mut sources = Vec::with_capacity(wanted.len());
            let mut kept: Option<momo_expressions::assembly::Held> = None;
            for want in &wanted {
                sources.push(match want {
                    Wanted::Nothing => Looked::Nothing,
                    // **A kept assembly** (G3.6): read here, with the cheap proofs, so that the
                    // decoder is never asked about it. Unknown, another agent's, another tenant's,
                    // expired, made for another person, and an index the assembly has no slot for
                    // are one and the same answer.
                    Wanted::Assembled(id, index) => {
                        if kept.is_none() {
                            // The agent and the person the run was raised by are arguments of
                            // the read: the SQL refuses an assembly made for anybody else.
                            let Some(held) = momo_expressions::assembly::get_in_tx(
                                conn,
                                caller.workspace_id,
                                caller.agent_member_id,
                                requester,
                                *id,
                            )
                            .await
                            .map_err(crate::routes::approvals::expression_db_error)?
                            else {
                                return Ok(Err(ToolFailure::InvalidArguments));
                            };
                            kept = Some(held);
                        }
                        let Some(held) = kept.as_ref() else {
                            return Ok(Err(ToolFailure::InvalidArguments));
                        };
                        match picked_from_assembly(held, *index) {
                            Some(picked) => Looked::Assembled(Box::new(picked)),
                            None => {
                                return Ok(Err(ToolFailure::InvalidArguments));
                            }
                        }
                    }
                    Wanted::Attachment(id) => {
                        let found = momo_messaging::find_requester_attachment_for_in_tx(
                            conn,
                            caller.workspace_id,
                            requester,
                            channel_id,
                            *id,
                            momo_expressions::INPUT_BYTES as i64,
                            // A GIF and a video are sources too (ADR-0186 X8-1/X8-2); the
                            // resolver in the proposal's transaction asks for the same use.
                            momo_messaging::RequesterAttachmentUse::ExpressionSource,
                        )
                        .await?;
                        match found {
                            Some(found) => Looked::Attachment(found),
                            None => return Ok(Err(ToolFailure::InvalidArguments)),
                        }
                    }
                });
            }
            Ok(Ok(sources))
        })
    })
    .await
    .map_err(|error| internal("agent_port.expression_prepare", error))??;

    // **What the request itself already shows, for every candidate, before any of them is touched**
    // (#4900). A link the guard refuses from the start, base64 that does not decode, a picture
    // over 1 MiB, bytes that are not a picture: none of these needs the network, Drive or the
    // decoder to be known, so they are refused here, once, and what is fine is kept for the loop
    // (no second parse, no second decode).
    let mut checked = Vec::with_capacity(candidates.len());
    for candidate in candidates.iter() {
        checked.push(match &candidate.image {
            ExpressionImageSpec::Url(raw) => Checked::Url(
                momo_unfurl::parse_source_url(raw).map_err(|_| ToolFailure::InvalidArguments)?,
            ),
            ExpressionImageSpec::Generated { data_base64, .. } => {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(data_base64)
                    .map_err(|_| ToolFailure::InvalidArguments)?;
                if bytes.len() > 1024 * 1024 {
                    return Err(ToolFailure::InvalidArguments);
                }
                // The bytes decide the format, never the declared mime; a page, a video, a
                // broken picture is the agent's own bad input.
                if media::sniff(&bytes) != media::Sniffed::Image {
                    return Err(ToolFailure::InvalidArguments);
                }
                Checked::Bytes(bytes)
            }
            _ => Checked::Nothing,
        });
    }

    // One preparation per agent at a time: a second one (another run, a retry that did not wait
    // for the answer) is told to come back, and fetches nothing.
    let _preparing = Preparing::enter(caller.agent_member_id).ok_or(ToolFailure::Unavailable)?;

    let mut prepared = Vec::with_capacity(candidates.len());
    for ((candidate, source), checked) in candidates.iter().zip(looked_up).zip(checked) {
        if remaining().is_zero() {
            return Err(ToolFailure::Unavailable);
        }
        let (origin, picture, pointer) = match &candidate.image {
            ExpressionImageSpec::Assembled { .. } => {
                let Looked::Assembled(picked) = source else {
                    return Err(ToolFailure::InvalidArguments);
                };
                // What the assembly stored is the candidate, verbatim (G3.6): the bytes already went
                // through the D3 path when they were assembled, so there is no second decode here.
                (
                    picked.origin,
                    (picked.media, picked.code),
                    picked.source_attachment_id,
                )
            }
            ExpressionImageSpec::Attachment(_) => {
                let Looked::Attachment(source) = source else {
                    return Err(ToolFailure::InvalidArguments);
                };
                let content = state
                    .drive
                    .file_content(&source.drive_file_id, source.size_bytes)
                    .await
                    .map_err(|_| ToolFailure::Unavailable)?;
                let bytes = content
                    .read_prefix(momo_expressions::INPUT_BYTES + 1)
                    .await
                    .map_err(|_| ToolFailure::Unavailable)?;
                if bytes.len() > momo_expressions::INPUT_BYTES {
                    return Err(ToolFailure::InvalidArguments);
                }
                let picture = match intake::picture_or_reason(
                    bytes,
                    Some(remaining()),
                    state.expression_rendition_table,
                )
                .await
                {
                    Ok(intake::Picture::Ready(processed)) => (Some(*processed), None),
                    // A video attachment is the one card an attachment may become.
                    Ok(intake::Picture::Manual("video_processing_unavailable")) => {
                        (None, Some("video_processing_unavailable"))
                    }
                    // Not a picture / too big / undecodable: the requester's file is the
                    // wrong file, like another person's photo. No card for it.
                    Ok(intake::Picture::Manual(_)) => return Err(ToolFailure::InvalidArguments),
                    Err(intake::DecoderBusy) => return Err(ToolFailure::Unavailable),
                };
                (Origin::attachment(), picture, None)
            }
            ExpressionImageSpec::Url(_) => {
                // Malformed, credentialed, fragment, http, private-from-the-start (any spelling)
                // or a port other than 443: the whole proposal was refused above, nothing stored.
                let Checked::Url(url) = checked else {
                    return Err(ToolFailure::InvalidArguments);
                };
                let origin = Origin::url(url.origin());
                if !state.unfurl_enabled {
                    // The instance's outgoing-request switch is off: no request is made.
                    (origin, (None, Some("source_unavailable")), None)
                } else {
                    // **No request now** (#5899, ADR-0170 증보 2026-11-14's invariant): an address
                    // an agent chose is fetched only after a person approves this candidate, by
                    // the decision (`routes::approvals`). Until then it is a candidate with no
                    // picture, and the card shows its host alone.
                    (
                        origin,
                        (None, Some(momo_expressions::LINK_AWAITING_APPROVAL)),
                        None,
                    )
                }
            }
            ExpressionImageSpec::Generated { prompt, .. } => {
                // Strict base64, at most 1 MiB, and a picture by its first bytes: all judged
                // above, for every candidate, before any of them was fetched or decoded.
                let Checked::Bytes(bytes) = checked else {
                    return Err(ToolFailure::InvalidArguments);
                };
                let processed =
                    media::process_waiting(bytes, remaining(), state.expression_rendition_table)
                        .await
                        .map_err(|rejected| match rejected {
                            media::Rejected::Busy => ToolFailure::Unavailable,
                            _ => ToolFailure::InvalidArguments,
                        })?;
                (
                    Origin {
                        kind: "generated".into(),
                        source_url: None,
                        prompt: Some(prompt.clone()),
                    },
                    (Some(processed), None),
                    None,
                )
            }
        };
        prepared.push(momo_expressions::action::Candidate {
            meta: candidate.meta.clone(),
            origin,
            source_attachment_id: pointer,
            media: picture.0,
            code: picture.1,
        });
    }
    Ok(Some(PreparedExpression {
        candidates: prepared,
        assembly,
    }))
}

/// What `prepare_expression` hands the proposal's transaction.
struct PreparedExpression {
    candidates: Vec<momo_expressions::action::Candidate>,
    /// The one kept assembly the candidates draw on, if any. The transaction locks it, proves it
    /// is still this agent's and live, and reclaims its bytes once the drafts exist (G3.6).
    assembly: Option<Uuid>,
}

/// What the request itself showed about one candidate, judged before any candidate is fetched or
/// decoded (#4900) and kept so the loop does not judge it twice.
enum Checked {
    Nothing,
    /// A link that parsed: HTTPS, public from the start, no credential or fragment.
    Url(momo_unfurl::SourceUrl),
    /// Generated bytes that are strict base64 within 1 MiB and sniff as a picture.
    Bytes(Vec<u8>),
}

/// What one candidate of `expression.create` needs from the read transaction.
enum Wanted {
    Nothing,
    Attachment(Uuid),
    Assembled(Uuid, u8),
}

/// What the read transaction proved for it.
enum Looked {
    Nothing,
    Attachment(momo_messaging::AvatarAttachmentSource),
    Assembled(Box<PickedAssembled>),
}

/// One slot of a kept assembly as a candidate: its stored picture (or the reason the slot has
/// none), the prompt and the original-photo pointer the server kept at assemble time.
struct PickedAssembled {
    origin: momo_expressions::Origin,
    source_attachment_id: Option<Uuid>,
    media: Option<momo_expressions::media::Processed>,
    code: Option<&'static str>,
}

/// The slot `index` of a kept assembly: a ready picture, or a hole the assembler left because the
/// result was too large (G3.8: it stays on the card as `manual_upload_required` + its code).
/// `None` for an index the assembly has no slot for.
fn picked_from_assembly(
    held: &momo_expressions::assembly::Held,
    index: u8,
) -> Option<PickedAssembled> {
    let origin = momo_expressions::Origin {
        kind: "generated".into(),
        source_url: None,
        prompt: Some(held.prompt.clone()),
    };
    if let Some(ready) = held
        .candidates
        .iter()
        .find(|candidate| candidate.index == index)
    {
        return Some(PickedAssembled {
            origin,
            source_attachment_id: held.source_attachment_id,
            media: Some(ready.media.clone()),
            code: None,
        });
    }
    let hole = held.failed.iter().find(|slot| slot.index == index)?;
    let code = momo_expressions::FAILURE_CODES
        .into_iter()
        .find(|code| *code == hole.code)?;
    Some(PickedAssembled {
        origin,
        source_attachment_id: held.source_attachment_id,
        media: None,
        code: Some(code),
    })
}

/// An avatar image the server has already re-encoded, ready to be staged.
struct PreparedAvatar {
    image: momo_messaging::ProcessedAvatar,
    /// `attachment` or `generated` (`agent_avatar_source_ck`).
    origin: &'static str,
    /// The person the bytes were prepared for (`member.avatar.set`: the human the run was
    /// raised by), or `None` for an agent's own picture. The staging step requires the
    /// resolver's subject to be this very person.
    for_member: Option<Uuid>,
}

/// The longest the decode-and-re-encode may run.
const AVATAR_PROCESS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// How many image decodes may run at once, process-wide. A decode of a tiny file can
/// peak at tens of MiB (the security review of #3799 measured 160–310 MB at 4096² before the
/// shrink-then-rotate order; #4385 measured the 4096 px / 16 MP ceiling), and `spawn_blocking` is not cancelled by the
/// timeout, so without this several agents — or one agent retrying — would multiply
/// that. Two at a time; a third caller waits (still inside the timeout) or is refused.
static AVATAR_DECODE_PERMITS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

async fn discard_staged(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    staged: Option<Uuid>,
) -> Result<(), DbError> {
    if let Some(image_id) = staged {
        momo_messaging::delete_staged_avatar_image_in_tx(conn, workspace_id, image_id).await?;
    }
    Ok(())
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Run the (CPU- and memory-bound) image pass off the async threads and under a
/// timeout. Every failure — a refused image, a join error, the timeout — is the
/// one `InvalidArguments`: which rule the picture broke is not the agent's to learn.
async fn process_avatar_bytes(
    bytes: Vec<u8>,
    max_input: usize,
) -> Result<momo_messaging::ProcessedAvatar, ToolFailure> {
    process_avatar_bytes_coded(bytes, max_input)
        .await
        .map_err(|_| ToolFailure::InvalidArguments)
}

/// [`process_avatar_bytes`] with the **reason** kept, for the audit row only. The code
/// is one of [`momo_messaging::AvatarImageRejected::code`] or `timeout`/`busy`; it is
/// written to `member.avatar.refused` and never returned to the agent.
async fn process_avatar_bytes_coded(
    bytes: Vec<u8>,
    max_input: usize,
) -> Result<momo_messaging::ProcessedAvatar, &'static str> {
    // The permit is taken **inside** the timeout and moved into the blocking task,
    // so it is released when the decode actually ends — not when the caller gives up.
    let work = async move {
        let permit = AVATAR_DECODE_PERMITS.acquire().await.map_err(|_| "busy")?;
        let task = tokio::task::spawn_blocking(move || {
            let _held = permit;
            momo_messaging::process_avatar_image(&bytes, max_input)
        });
        task.await.map_err(|_| "busy")
    };
    match tokio::time::timeout(AVATAR_PROCESS_TIMEOUT, work).await {
        Ok(Ok(Ok(image))) => Ok(image),
        Ok(Ok(Err(rejected))) => Err(rejected.code()),
        Ok(Err(code)) => Err(code),
        Err(_) => Err("timeout"),
    }
}

/// Record that a `member.avatar.set` proposal was refused **before anything was staged**
/// (ADR-0186 증보 v4): who proposed, whom it was about when that is known, and a reason
/// code — never the input. Best effort: the refusal the agent sees does not depend on it.
async fn audit_member_avatar_refused(
    state: &AppState,
    caller: HostedCaller,
    person: Option<Uuid>,
    reason: &'static str,
) {
    let _ = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let mut entry = momo_db::audit::AuditEntry::new(
                caller.workspace_id,
                momo_agent::actions::AUDIT_MEMBER_AVATAR_REFUSED,
            )
            .by(caller.agent_member_id);
            if let Some(person) = person {
                entry = entry.about(person).target("member", person);
            }
            momo_db::audit::write_audit(
                conn,
                &entry.with_schema(
                    momo_agent::actions::AUDIT_MEMBER_AVATAR_REFUSED_SCHEMA,
                    json!({
                        "reason": reason,
                        "via_agent": caller.agent_member_id.to_string(),
                    }),
                ),
            )
            .await?;
            Ok(())
        })
    })
    .await;
}

/// Turn the proposal's avatar input, if it has any, into server-made bytes.
///
/// * `generated` — strict standard base64, decoded size capped well inside the Agent
///   Port's 64 KiB body, then the image pass;
/// * `attachment` — the file must be one **this agent could read** (complete, bound
///   to a live message, in an approved non-DM channel it belongs to; a PNG/JPEG/WebP
///   within 5 MiB). Its bytes come from Drive here, outside any transaction.
///
/// Anything else (no avatar, a preset, a clear) returns `None`.
async fn prepare_avatar(
    state: &AppState,
    caller: HostedCaller,
    args: &crate::routes::actions::ActionArgs,
    raw_handle: &str,
) -> Result<Option<PreparedAvatar>, ToolFailure> {
    use base64::Engine as _;
    if let crate::routes::actions::ActionArgs::MemberAvatarSet {
        avatar: crate::routes::actions::AvatarIntent::Attachment(attachment_id),
        ..
    } = args
    {
        return prepare_member_avatar(
            state,
            caller,
            raw_handle,
            &crate::routes::actions::AvatarIntent::Attachment(*attachment_id),
        )
        .await;
    }
    let avatar = match args {
        crate::routes::actions::ActionArgs::AgentProfileUpdate { avatar, .. }
        | crate::routes::actions::ActionArgs::MemberAvatarSet { avatar, .. } => avatar,
        _ => return Ok(None),
    };
    match avatar {
        crate::routes::actions::AvatarIntent::Generated(encoded) => {
            if matches!(
                args,
                crate::routes::actions::ActionArgs::MemberAvatarSet { .. }
            ) {
                return prepare_member_avatar(state, caller, raw_handle, avatar).await;
            }
            // Authorise before spending decode capacity (A1 review M1): a caller
            // without the propose scope must not be able to occupy the shared permits.
            let allowed = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
                Box::pin(async move {
                    Ok(
                        authorize_in_tx(conn, caller, momo_auth::SCOPE_WORKSPACE_PROPOSE)
                            .await?
                            .is_ok(),
                    )
                })
            })
            .await
            .map_err(|_| ToolFailure::Unavailable)?;
            if !allowed {
                return Err(ToolFailure::NotAuthorized);
            }
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded.as_bytes())
                .map_err(|_| ToolFailure::InvalidArguments)?;
            if bytes.len() > momo_messaging::AGENT_AVATAR_IN_MAX_BYTES_GENERATED {
                return Err(ToolFailure::InvalidArguments);
            }
            let image =
                process_avatar_bytes(bytes, momo_messaging::AGENT_AVATAR_IN_MAX_BYTES_GENERATED)
                    .await?;
            Ok(Some(PreparedAvatar {
                image,
                origin: "generated",
                for_member: None,
            }))
        }
        crate::routes::actions::AvatarIntent::Attachment(attachment_id) => {
            let attachment_id = *attachment_id;
            let max = momo_messaging::AGENT_AVATAR_IN_MAX_BYTES_ATTACHMENT;
            let raw_handle = raw_handle.to_string();
            let secret = state.agent_port.envelope_secret().to_string();
            let found = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
                Box::pin(async move {
                    let identity =
                        match authorize_in_tx(conn, caller, momo_auth::SCOPE_WORKSPACE_PROPOSE)
                            .await?
                        {
                            Ok(identity) => identity,
                            Err(_) => return Ok(None),
                        };
                    let visible = momo_messaging::find_visible_image_attachment_in_tx(
                        conn,
                        caller.workspace_id,
                        caller.agent_member_id,
                        &identity.approved_channel_ids,
                        attachment_id,
                        max as i64,
                    )
                    .await?;
                    if visible.is_some() {
                        return Ok(visible);
                    }
                    // #4791: a photo the requester sent in this run's conversation
                    // also works in their DM. No routing/DM scope is widened here:
                    // the live connection and signed lease still bind this very run.
                    let Ok(handle) = bound_handle(&identity, caller, &raw_handle, &secret) else {
                        return Ok(None);
                    };
                    let Some((requester, channel)) = momo_messaging::requester_of_run_in_tx(
                        conn,
                        caller.workspace_id,
                        handle.run_id,
                        caller.agent_member_id,
                    )
                    .await?
                    else {
                        return Ok(None);
                    };
                    if channel != handle.channel_id
                        || !momo_messaging::is_channel_member(conn, channel, caller.agent_member_id)
                            .await?
                        || !momo_messaging::is_channel_member(conn, channel, requester).await?
                    {
                        return Ok(None);
                    }
                    momo_messaging::find_requester_attachment_in_tx(
                        conn,
                        caller.workspace_id,
                        requester,
                        channel,
                        attachment_id,
                        max as i64,
                    )
                    .await
                })
            })
            .await
            .map_err(|error| internal("agent_port.avatar_attachment", error))?;
            let Some(source) = found else {
                return Err(ToolFailure::InvalidArguments);
            };
            let content = state
                .drive
                .file_content(&source.drive_file_id, source.size_bytes)
                .await
                .map_err(|_| ToolFailure::InvalidArguments)?;
            // One byte more than the ceiling: a longer stream than the row claimed
            // is refused, not truncated into something that decodes.
            let bytes = content
                .read_prefix(max + 1)
                .await
                .map_err(|_| ToolFailure::InvalidArguments)?;
            if bytes.len() > max {
                return Err(ToolFailure::InvalidArguments);
            }
            let image = process_avatar_bytes(bytes, max).await?;
            Ok(Some(PreparedAvatar {
                image,
                origin: "attachment",
                for_member: None,
            }))
        }
        _ => Ok(None),
    }
}

/// `member.avatar.set`: find the person the run was raised by and **their** attachment in
/// the conversation the run is in, fetch the file from Drive (outside any transaction) and
/// turn it into server-made bytes.
///
/// What is checked here, before a decoder runs, and answered as the one opaque
/// `InvalidArguments` (each refusal also leaves a reason code in the audit log):
/// the handle is this agent's and its run is live; the run was raised by a live human; the
/// attachment is complete, an allowed type, within 5 MiB, **written by that human, in the
/// run's own channel**. A file somebody else attached, or one from another conversation,
/// does not exist as far as this call can tell.
async fn prepare_member_avatar(
    state: &AppState,
    caller: HostedCaller,
    raw_handle: &str,
    avatar: &crate::routes::actions::AvatarIntent,
) -> Result<Option<PreparedAvatar>, ToolFailure> {
    let max = momo_messaging::AGENT_AVATAR_IN_MAX_BYTES_ATTACHMENT;
    let secret = state.agent_port.envelope_secret().to_string();
    let raw_handle = raw_handle.to_string();
    let attachment_id = match avatar {
        crate::routes::actions::AvatarIntent::Attachment(id) => Some(*id),
        crate::routes::actions::AvatarIntent::Generated(_) => None,
        _ => return Err(ToolFailure::InvalidArguments),
    };
    let looked_up = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_WORKSPACE_PROPOSE).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err((failure, None, "not_authorized"))),
                };
            let handle = match bound_handle(&identity, caller, &raw_handle, &secret) {
                Ok(handle) => handle,
                Err(failure) => return Ok(Err((failure, None, "handle_refused"))),
            };
            let Some(run) =
                momo_agent::lock_gateway_run_in_tx(conn, caller.workspace_id, handle.run_id)
                    .await?
            else {
                return Ok(Err((ToolFailure::Unavailable, None, "run_unavailable")));
            };
            let Some((person, channel_id)) = momo_messaging::requester_of_run_in_tx(
                conn,
                caller.workspace_id,
                handle.run_id,
                run.agent_member_id,
            )
            .await?
            else {
                return Ok(Err((ToolFailure::InvalidArguments, None, "no_requester")));
            };
            // Per-person hourly ceiling, before a byte is fetched or decoded. Counts the
            // proposals that were staged or refused for this person (not the rate-limit
            // refusals themselves, so the window drains as the hour passes).
            let recent: i64 = momo_db::sqlx::query_scalar(
                "SELECT count(*) FROM audit_log \
                  WHERE workspace_id = $1 AND subject_member_id = $2 \
                    AND action IN ($3, $4) \
                    AND detail->>'reason' IS DISTINCT FROM $5 \
                    AND created_at > now() - interval '1 hour'",
            )
            .bind(caller.workspace_id)
            .bind(person)
            .bind(momo_agent::actions::AUDIT_MEMBER_AVATAR_STAGED)
            .bind(momo_agent::actions::AUDIT_MEMBER_AVATAR_REFUSED)
            .bind(momo_agent::actions::MEMBER_AVATAR_RATE_LIMITED_REASON)
            .fetch_one(&mut *conn)
            .await?;
            if recent >= momo_agent::actions::MEMBER_AVATAR_PROPOSALS_PER_HOUR {
                return Ok(Err((
                    ToolFailure::InvalidArguments,
                    Some(person),
                    momo_agent::actions::MEMBER_AVATAR_RATE_LIMITED_REASON,
                )));
            }
            let source = if let Some(attachment_id) = attachment_id {
                let source = momo_messaging::find_requester_attachment_in_tx(
                    conn,
                    caller.workspace_id,
                    person,
                    channel_id,
                    attachment_id,
                    max as i64,
                )
                .await?;
                let Some(source) = source else {
                    return Ok(Err((
                        ToolFailure::InvalidArguments,
                        Some(person),
                        "attachment_not_available",
                    )));
                };
                Some(source)
            } else {
                None
            };
            Ok(Ok((person, source)))
        })
    })
    .await
    .map_err(|error| internal("agent_port.member_avatar_attachment", error))?;
    let (person, source) = match looked_up {
        Ok(found) => found,
        Err((failure, person, reason)) => {
            if matches!(failure, ToolFailure::InvalidArguments) {
                audit_member_avatar_refused(state, caller, person, reason).await;
            }
            return Err(failure);
        }
    };
    let fetched = async {
        if let crate::routes::actions::AvatarIntent::Generated(encoded) = avatar {
            use base64::Engine as _;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|_| "invalid_base64")?;
            return process_avatar_bytes_coded(
                bytes,
                momo_messaging::AGENT_AVATAR_IN_MAX_BYTES_GENERATED,
            )
            .await;
        }
        let source = source.ok_or("attachment_not_available")?;
        let content = state
            .drive
            .file_content(&source.drive_file_id, source.size_bytes)
            .await
            .map_err(|_| "drive_unavailable")?;
        // One byte more than the ceiling: a longer stream than the row claimed is
        // refused, not truncated into something that decodes.
        let bytes = content
            .read_prefix(max + 1)
            .await
            .map_err(|_| "drive_unavailable")?;
        if bytes.len() > max {
            return Err("too_large");
        }
        process_avatar_bytes_coded(bytes, max).await
    }
    .await;
    match fetched {
        Ok(image) => Ok(Some(PreparedAvatar {
            image,
            origin: if attachment_id.is_some() {
                "attachment"
            } else {
                "generated"
            },
            for_member: Some(person),
        })),
        Err(reason) => {
            audit_member_avatar_refused(state, caller, Some(person), reason).await;
            Err(ToolFailure::InvalidArguments)
        }
    }
}

// ---------------------------------------------------------------------------
// oort_action_claim_secret (ADR-0186 증보 v3 V3-4)
// ---------------------------------------------------------------------------

/// Receive, **once**, the value an approval granted to the agent that proposed it.
///
/// The server stores no plaintext: the value is minted **here**, at the claim, by the
/// same domain function the human regenerate paths use — which also invalidates
/// whatever value existed before. Everything else about the claim is judged under the
/// approval row's `FOR UPDATE` lock, so two concurrent claims serialise and exactly one
/// finds the grant `Open`.
///
/// Every refusal that is not about the value's own lifecycle (not the proposer, not
/// approved, no grant, a target that is gone or in the wrong state) is the one
/// `Unavailable`. `AlreadyClaimed` and `ClaimExpired` are only ever said to the
/// proposer, who is the only caller that reaches them.
async fn action_claim_secret(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    use momo_agent::actions::{
        action_by_id, secret_claim_state, SecretClaimState, SecretDelivery,
        ACTION_TYPE_WORKSPACE_ACTION, AUDIT_SECRET_CLAIMED, AUDIT_SECRET_CLAIMED_SCHEMA,
        SECRET_CLAIM_KIND_INVITE, SECRET_CLAIM_KIND_PAIRING, SECRET_CLAIM_PAYLOAD_KEY,
    };
    let args = arguments(arguments_value)?;
    let raw_handle = required_str(args, "handle", 512)?.to_string();
    let approval_id = Uuid::parse_str(required_str(args, "approvalId", 64)?)
        .map_err(|_| ToolFailure::InvalidArguments)?;
    let secret = state.agent_port.envelope_secret().to_string();
    // The operator\'s configured public address, if any. It outranks the origin the
    // approver\'s request carried (I2 review M1): the link now reaches a person through
    // an agent, unseen, so a `Host` header must not be the thing that decides where
    // it points when the operator has said what the address is.
    let configured_origin = state.t3.ready_public_base_url();

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            // The approver's standing is judged below, under the membership lock (ADR-0243 D3). It is
            // taken before the first row, the agent's own among them, as every change of standing
            // takes it: whoever holds a row and then waits for it can be waited for.
            momo_settings::lock_membership_state_shared(conn, caller.workspace_id).await?;
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_WORKSPACE_PROPOSE).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            if let Err(failure) = bound_handle(&identity, caller, &raw_handle, &secret) {
                return Ok(Err(failure));
            }
            let Some(approval) =
                momo_agent::approval::lock_approval_in_tx(conn, caller.workspace_id, approval_id)
                    .await?
            else {
                return Ok(Err(ToolFailure::Unavailable));
            };
            let action = approval
                .payload
                .get("action")
                .and_then(|action| action.get("id"))
                .and_then(Value::as_str)
                .and_then(action_by_id);
            let Some(action) = action else {
                return Ok(Err(ToolFailure::Unavailable));
            };
            if approval.requested_by != caller.agent_member_id
                || approval.action_type != ACTION_TYPE_WORKSPACE_ACTION
                || approval.status != "approved"
                || action.secret_delivery == SecretDelivery::None
            {
                return Ok(Err(ToolFailure::Unavailable));
            }
            let now_ms = chrono::Utc::now().timestamp_millis();
            match secret_claim_state(&approval.payload, now_ms) {
                SecretClaimState::NotGranted => return Ok(Err(ToolFailure::Unavailable)),
                SecretClaimState::AlreadyClaimed => return Ok(Err(ToolFailure::AlreadyClaimed)),
                SecretClaimState::Expired => return Ok(Err(ToolFailure::ClaimExpired)),
                SecretClaimState::Open => {}
            }
            let grant = &approval.payload[SECRET_CLAIM_PAYLOAD_KEY];
            let kind = grant.get("kind").and_then(Value::as_str).unwrap_or("");
            let ref_id = grant
                .get("refId")
                .and_then(Value::as_str)
                .and_then(|id| Uuid::parse_str(id).ok());
            let decided_by = grant
                .get("decidedBy")
                .and_then(Value::as_str)
                .and_then(|id| Uuid::parse_str(id).ok());
            let (Some(ref_id), Some(decided_by)) = (ref_id, decided_by) else {
                return Ok(Err(ToolFailure::Unavailable));
            };

            let mut minted_invite: Option<Uuid> = None;
            let (value, expires_at_ms) = match kind {
                SECRET_CLAIM_KIND_PAIRING => {
                    // The connection the approval created, while it is still waiting
                    // for its first handshake. A detected, active or retired one is
                    // not the thing this grant was about.
                    let Some(connection) = momo_auth::latest_hosted_connection_for_agent_in_tx(
                        conn,
                        caller.workspace_id,
                        ref_id,
                    )
                    .await
                    .map_err(DbError::from)?
                    else {
                        return Ok(Err(ToolFailure::Unavailable));
                    };
                    if !matches!(connection.status.as_str(), "pairing_pending" | "expired") {
                        return Ok(Err(ToolFailure::Unavailable));
                    }
                    match momo_auth::regenerate_pairing_in_tx(
                        conn,
                        caller.workspace_id,
                        connection.id,
                    )
                    .await
                    .map_err(DbError::from)?
                    {
                        momo_auth::HostedMutation::Applied(issuance) => {
                            (issuance.pairing_credential, issuance.pairing_expires_at_ms)
                        }
                        _ => return Ok(Err(ToolFailure::Unavailable)),
                    }
                }
                SECRET_CLAIM_KIND_INVITE => {
                    let Some(origin) = configured_origin
                        .as_deref()
                        .or_else(|| grant.get("origin").and_then(Value::as_str))
                    else {
                        return Ok(Err(ToolFailure::Unavailable));
                    };
                    // Whether the invite the approval made can still be used is the join's own
                    // question, asked by the join's own function (ADR-0243 D3). The new code keeps
                    // what that one had: its role, how many people, and **when it is over**
                    // (V3-4: no new ceiling is born here). Its maker is the approver, judged again as
                    // they stand now (I2 review M2).
                    let Ok(live) = momo_settings::hold_live_invite(
                        conn,
                        caller.workspace_id,
                        momo_settings::InviteKey::Id(ref_id),
                    )
                    .await?
                    else {
                        return Ok(Err(ToolFailure::Unavailable));
                    };
                    let Ok(created) = momo_settings::reissue_invite(conn, live, decided_by).await?
                    else {
                        return Ok(Err(ToolFailure::Unavailable));
                    };
                    minted_invite = Some(created.invite.id);
                    if !created
                        .code
                        .bytes()
                        .all(crate::routes::approvals::is_url_safe_code_byte)
                    {
                        return Err(DbError::Sqlx(momo_db::sqlx::Error::Protocol(
                            "minted invite code is not url-safe".into(),
                        )));
                    }
                    (
                        format!("{origin}/join?code={}", created.code),
                        created.invite.expires_at_ms,
                    )
                }
                _ => return Ok(Err(ToolFailure::Unavailable)),
            };

            if !momo_agent::stamp_secret_claimed_in_tx(conn, approval.id, now_ms).await? {
                // The lock says this cannot happen; if it did, the minted value must
                // die with the transaction.
                return Err(DbError::Sqlx(momo_db::sqlx::Error::Protocol(
                    "secret claim stamped twice".into(),
                )));
            }
            momo_db::audit::write_audit(
                conn,
                &momo_db::audit::AuditEntry::new(caller.workspace_id, AUDIT_SECRET_CLAIMED)
                    .by(caller.agent_member_id)
                    .target("approval", approval.id)
                    .run(approval.run_id)
                    .with_schema(
                        AUDIT_SECRET_CLAIMED_SCHEMA,
                        // Who, which approval, which kind. Never the value.
                        json!({
                            "approval_id": approval.id.to_string(),
                            "action_id": action.id,
                            "kind": kind,
                            "invite_id": minted_invite.map(|id| id.to_string()),
                            "replaced_invite_id": (kind == SECRET_CLAIM_KIND_INVITE)
                                .then(|| ref_id.to_string()),
                        }),
                    ),
            )
            .await?;
            Ok(Ok(json!({
                "actionId": action.id,
                "kind": kind,
                "value": value,
                "expiresAtMs": expires_at_ms,
            })))
        })
    })
    .await
    .map_err(|error| internal("agent_port.action_claim_secret", error))?;
    outcome
}

// ---------------------------------------------------------------------------
// oort_expression_assemble (ADR-0218 G3.7 (a), #4820 C1b)
// ---------------------------------------------------------------------------

/// The picture an `oort_expression_assemble` call names.
enum AssembleSource {
    /// An attachment of the run's conversation; the server fetches it.
    Attachment(Uuid),
    /// Bytes the agent sent, strict base64 decoded (at most 4 MiB, G3.2).
    Bytes(Vec<u8>),
}

/// What the arguments say once the pure checks passed (nothing has touched the database).
struct AssembleCall {
    raw_handle: String,
    request: momo_expressions::assemble::AssembleRequest,
    source: AssembleSource,
    prompt: String,
    /// G1: the attachment the drawing is based on; verified before it is kept.
    source_attachment_id: Option<Uuid>,
}

/// `assembly_params_invalid` (ADR-0218 G3.8) as the call error it is: the same -32602 as any
/// malformed argument, plus `error.data {code, params}` naming the wrong parameters — the names
/// of `momo_mcp::ASSEMBLE_PARAMS`, never a value. The names are logged too. A name the closed
/// list does not hold (the two lists drifting) falls back to the plain `InvalidArguments`: a
/// name that is not on the list is never said.
fn params_failure(params: &[momo_expressions::assemble::Param]) -> ToolFailure {
    let names: Vec<&'static str> = params.iter().map(|param| param.name()).collect();
    tracing::info!(
        params = ?names,
        "oort_expression_assemble refused: assembly_params_invalid"
    );
    momo_mcp::AssembleParams::from_names(names.iter().copied()).map_or(
        ToolFailure::InvalidArguments,
        ToolFailure::InvalidAssembleParams,
    )
}

/// The pure half of the call: shape, strict base64, the prompt rule and the assembler's own
/// parameter validation. A wrong parameter the published schema cannot say (a duplicate preset, a
/// sequence cell outside the grid, a play length over 10 s, a size inside the range but not one
/// of the three) is `InvalidAssembleParams` and names it ([`params_failure`]); any other wrong
/// shape is the same `InvalidArguments` as any malformed argument and carries no cause (the
/// closed `ToolFailure` set).
fn parse_assemble(arguments_value: &Value) -> Result<AssembleCall, ToolFailure> {
    use base64::Engine as _;
    use momo_expressions::assemble::AssembleRequest;
    let args = arguments(arguments_value)?;
    let raw_handle = required_str(args, "handle", 512)?.to_string();
    let prompt = required_str(args, "prompt", 8000)?;
    if !momo_expressions::action::valid_prompt(prompt) {
        return Err(ToolFailure::InvalidArguments);
    }
    let source_attachment_id = optional_uuid(args, "sourceAttachmentId")?;
    let mut request = Map::new();
    request.insert(
        "motion".into(),
        args.get("motion")
            .cloned()
            .ok_or(ToolFailure::InvalidArguments)?,
    );
    if let Some(size) = args.get("size").filter(|size| !size.is_null()) {
        request.insert("size".into(), size.clone());
    }
    let request: AssembleRequest = serde_json::from_value(Value::Object(request))
        .map_err(|_| ToolFailure::InvalidArguments)?;
    if let Err(error) = request.validate() {
        return Err(match &error {
            momo_expressions::assemble::AssembleError::ParamsInvalid { params } => {
                params_failure(params)
            }
            _ => ToolFailure::InvalidArguments,
        });
    }
    let source = args
        .get("source")
        .and_then(Value::as_object)
        .ok_or(ToolFailure::InvalidArguments)?;
    let source = match source.get("from").and_then(Value::as_str) {
        Some("attachment") => AssembleSource::Attachment(required_uuid(source, "attachmentId")?),
        Some("base64") => {
            let encoded = required_str(source, "dataBase64", momo_mcp::MAX_ASSEMBLE_BASE64_BYTES)?;
            // 5,592,408 characters is 1,398,102 groups of three: up to 4 MiB + 2 bytes. The
            // 4 MiB of G3.2 is a limit on the **decoded** picture, so it is judged by the
            // assembler on the decoded bytes (`assembly_source_too_large`), not here.
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|_| ToolFailure::InvalidArguments)?;
            AssembleSource::Bytes(bytes)
        }
        _ => return Err(ToolFailure::InvalidArguments),
    };
    Ok(AssembleCall {
        raw_handle,
        request,
        source,
        prompt: prompt.to_string(),
        source_attachment_id,
    })
}

/// A refusal the card can show (G3.8): `{code}` and, for a too-large animation, `bytes` — the
/// size that was measured. A tool **result**, not a protocol fault: nothing was wrong with the
/// call, and the agent reads the code to tell the person.
fn assemble_refusal(error: &momo_expressions::assemble::AssembleError) -> Value {
    use momo_expressions::assemble::AssembleError;
    match error {
        AssembleError::OutputTooLarge { bytes } => {
            json!({"code": "assembly_output_too_large", "bytes": bytes})
        }
        other => json!({"code": other.code()}),
    }
}

/// What the lookup transaction proved before any work starts.
struct AssembleLookup {
    requester: Uuid,
    /// The attachment to fetch, when the picture is one.
    source: Option<momo_messaging::AvatarAttachmentSource>,
    /// This agent already holds as many candidates as the cap allows for what was asked.
    full: bool,
}

/// Put motion on one picture and keep the candidates (ADR-0218 G3).
///
/// Two short transactions and the work between them, never one transaction across the 10 s:
///
/// 1. **Lookup.** The scope and the lease handle are re-proved exactly as `oort_card_suggest`
///    does (a stale handle cannot speak for a run somebody else holds), the person the run was
///    raised by is read from the run, an attachment source — and a `sourceAttachmentId` — must
///    be a complete, live attachment **that person** wrote in **this** conversation (a stranger's
///    file and an unknown id are the same `InvalidArguments`), and the agent's twelve are
///    pre-counted so a call that cannot be kept is refused before it costs a decoder slot.
/// 2. **Work.** With an attachment source the shared decoder semaphore is looked at first (none
///    free is `assembly_busy`, at once, and nothing is fetched). The attachment is then fetched
///    from Drive outside any transaction, holding no slot; a slot is taken from the semaphore
///    after the fetch (none free is `assembly_busy` again, at once, no queue), and the child
///    builds the candidates inside what is left of the call's one 10 s.
/// 3. **Keep.** The scope is proved again, then [`momo_expressions::assembly::keep_in_tx`] stores
///    the result under the agent's own lock.
///
/// Answers: a G3.8 code is a **result** (`{code}` / `{code, bytes}`); the assembler's parameter
/// check is `InvalidArguments`; an assembler that cannot run is `Internal` (5xx), never a card
/// code. Nothing here writes the prompt, the picture, its base64 or the attachment to a log, an
/// audit row or the outbox. The rate limit was spent once by the transport, before the body.
async fn expression_assemble(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    use momo_expressions::assemble::{self, AssembleError, SourceFrom};
    use momo_expressions::assembly;
    let started = std::time::Instant::now();
    let call = parse_assemble(arguments_value)?;
    let secret = state.agent_port.envelope_secret().to_string();
    let wanted = call.request.slot_kinds().len() as i64;
    let (attachment, pointer) = (
        match &call.source {
            AssembleSource::Attachment(id) => Some(*id),
            AssembleSource::Bytes(_) => None,
        },
        call.source_attachment_id,
    );
    let raw_handle = call.raw_handle.clone();

    // ---- 1. lookup --------------------------------------------------------------------
    let lookup = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_WORKSPACE_PROPOSE).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            let handle = match bound_handle(&identity, caller, &raw_handle, &secret) {
                Ok(handle) => handle,
                Err(failure) => return Ok(Err(failure)),
            };
            let Some(run) =
                momo_agent::lock_gateway_run_in_tx(conn, caller.workspace_id, handle.run_id)
                    .await?
            else {
                return Ok(Err(ToolFailure::Unavailable));
            };
            let lease_snapshot = momo_outbox::lock_gateway_lease_in_tx(
                conn,
                caller.workspace_id,
                handle.run_id,
                run.agent_member_id,
                GatewayLeaseBinding {
                    job_id: handle.job_id,
                    lease_id: handle.lease_id,
                },
            )
            .await
            .map_err(DbError::from)?;
            if !momo_outbox::gateway_lease_authorized_hosted(lease_snapshot, handle.lease_id, false)
            {
                return Ok(Err(ToolFailure::Conflict));
            }
            if run.agent_member_id != caller.agent_member_id || run.channel_id != handle.channel_id
            {
                return Ok(Err(ToolFailure::HandleRefused));
            }
            if run.status.is_approval_held() || run.status.is_terminal() {
                return Ok(Err(ToolFailure::Conflict));
            }
            let Some((requester, channel_id)) = momo_messaging::requester_of_run_in_tx(
                conn,
                caller.workspace_id,
                handle.run_id,
                run.agent_member_id,
            )
            .await?
            else {
                return Ok(Err(ToolFailure::InvalidArguments));
            };
            let mut source = None;
            for (id, is_source) in [(attachment, true), (pointer, false)] {
                let Some(id) = id else { continue };
                let found = momo_messaging::find_requester_attachment_in_tx(
                    conn,
                    caller.workspace_id,
                    requester,
                    channel_id,
                    id,
                    momo_expressions::INPUT_BYTES as i64,
                )
                .await?;
                match (found, is_source) {
                    (Some(found), true) => source = Some(found),
                    (Some(_), false) => {}
                    // A stranger's file, another conversation, a pending or deleted one and an
                    // unknown id are one answer.
                    (None, _) => return Ok(Err(ToolFailure::InvalidArguments)),
                }
            }
            let held = assembly::held_in_tx(conn, caller.workspace_id, caller.agent_member_id)
                .await
                .map_err(crate::routes::approvals::expression_db_error)?;
            Ok(Ok(AssembleLookup {
                requester,
                source,
                full: held + wanted > assembly::HELD_MAX,
            }))
        })
    })
    .await
    .map_err(|error| internal("agent_port.expression_assemble_lookup", error))??;
    if lookup.full {
        return Ok(assemble_refusal(&AssembleError::Busy));
    }

    // ---- 2. work ----------------------------------------------------------------------
    // One clock for the whole call: what the Drive fetch and the lookup spent is not the child's.
    let remaining = || assemble::DEADLINE.saturating_sub(started.elapsed());
    let (bytes, from) = match call.source {
        AssembleSource::Bytes(bytes) => (bytes, SourceFrom::Request),
        AssembleSource::Attachment(_) => {
            // A call with no decoder slot to run in is refused before it costs a Drive read (up
            // to 5 MiB of the shared service account's quota and memory): `assembly_busy` is the
            // cheap answer and must not come after the expensive work. This only LOOKS at the
            // pool and takes no permit, so none is held while the picture is on its way (network
            // time is not decoder time, #4676). The slot is taken after the fetch by
            // `try_assemble_with_program`, whose `try_acquire_owned` stays the authority: a slot
            // taken in between is still `assembly_busy`, only after the fetch.
            if momo_expressions::media::decoder_slots().available_permits() == 0 {
                return Ok(assemble_refusal(&AssembleError::Busy));
            }
            let source = lookup.source.ok_or(ToolFailure::InvalidArguments)?;
            let fetch = async {
                let content = state
                    .drive
                    .file_content(&source.drive_file_id, source.size_bytes)
                    .await
                    .map_err(|_| ())?;
                content
                    .read_prefix(momo_expressions::INPUT_BYTES + 1)
                    .await
                    .map_err(|_| ())
            };
            match tokio::time::timeout(remaining(), fetch).await {
                Err(_) => return Ok(assemble_refusal(&AssembleError::Timeout)),
                Ok(Err(())) => return Err(ToolFailure::Unavailable),
                Ok(Ok(bytes)) => (bytes, SourceFrom::Server),
            }
        }
    };
    let budget = remaining();
    if budget.is_zero() {
        return Ok(assemble_refusal(&AssembleError::Timeout));
    }
    let program = match &state.assembler_program {
        Some(program) => program.as_ref().clone(),
        None => assemble::assembler_path().map_err(|_| ToolFailure::Internal)?,
    };
    let answer = assemble::try_assemble_with_program(
        &program,
        budget,
        &call.request,
        bytes,
        from,
        &momo_expressions::media::decoder_slots(),
    )
    .await;
    let outcomes = match answer {
        Ok(outcomes) => outcomes,
        // Already proved by `parse_assemble`; the child repeats it, so it can only come back
        // if the two ever disagree. The agent's call is the thing that is wrong either way, and
        // it hears the same names as it would have from the door.
        Err(AssembleError::ParamsInvalid { params }) => return Err(params_failure(&params)),
        Err(AssembleError::Unavailable) => {
            // An operator fault (no binary, a child that died for no limit's reason): a 5xx,
            // never a card code. Nothing of the request is in the log line.
            tracing::error!("oort_expression_assemble: the assembler is unavailable");
            return Err(ToolFailure::Internal);
        }
        Err(refusal) => return Ok(assemble_refusal(&refusal)),
    };
    // Every candidate built too large leaves nothing to keep: the first one's measured size is
    // the answer.
    if let Some(Err(first)) = outcomes
        .first()
        .filter(|_| outcomes.iter().all(|o| o.is_err()))
    {
        return Ok(assemble_refusal(first));
    }

    // ---- 3. keep ----------------------------------------------------------------------
    let kinds = call.request.slot_kinds();
    let prompt = call.prompt;
    let source_attachment_id = call.source_attachment_id;
    let requester = lookup.requester;
    let kept = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            if let Err(failure) =
                authorize_in_tx(conn, caller, momo_auth::SCOPE_WORKSPACE_PROPOSE).await?
            {
                return Ok(Err(failure));
            }
            let kept = assembly::keep_in_tx(
                conn,
                &assembly::Keep {
                    workspace: caller.workspace_id,
                    agent: caller.agent_member_id,
                    requester,
                    prompt: &prompt,
                    source_attachment_id,
                    motions: &kinds,
                    outcomes: &outcomes,
                },
            )
            .await
            .map_err(crate::routes::approvals::expression_db_error)?;
            Ok(Ok(kept))
        })
    })
    .await
    .map_err(|error| internal("agent_port.expression_assemble_keep", error))??;
    let kept = match kept {
        Ok(kept) => kept,
        // Another call of this agent took the room while this one was building.
        Err(assembly::Full { .. }) => return Ok(assemble_refusal(&AssembleError::Busy)),
    };
    Ok(json!({
        "assemblyId": kept.assembly_id,
        "expiresAtMs": crate::routes::shared::epoch_ms(kept.expires_at),
        "candidates": kept.candidates.iter().map(|candidate| json!({
            "index": candidate.index,
            "motion": candidate.motion,
            "frames": candidate.frames,
            "durationMs": candidate.duration_ms,
            "bytes": candidate.bytes,
            "sha256": candidate.sha256,
        })).collect::<Vec<_>>(),
    }))
}

// ---------------------------------------------------------------------------
// oort_card_suggest
// ---------------------------------------------------------------------------

/// The keys this door owns itself, beside the three `validate_suggestion`
/// reads. Every other key — `label`, `forMemberId`, `channelId`, `props`
/// included — is refused (ADR-0186 증보 G1).
const CARD_SUGGEST_DOOR_KEYS: [&str; 3] = ["handle", "clientMsgId", "rootId"];

/// `no_human_requester` on the wire (ADR-0186 증보 G3).
///
/// `ToolFailure` is the closed five-answer set and a sixth, cause-carrying
/// answer is exactly what it exists to prevent, so the refusal is spelled with
/// one of the five: `Unavailable` — 「the target is not reachable」 — because
/// the thing that is missing is the *recipient*, not a valid argument and not a
/// permission. The cause is logged server-side; the agent learns it from the
/// error code alone, and zero messages are written either way.
const NO_HUMAN_REQUESTER_FAILURE: ToolFailure = ToolFailure::Unavailable;

/// Exhaustive mapping from [`momo_agent::SuggestionRefusal`] onto the hosted door's closed
/// [`ToolFailure`] set (#6543). No wildcard arm: a new refusal variant fails to compile here
/// instead of being silently collapsed into `InvalidArguments`.
fn suggestion_refusal_to_tool_failure(refusal: momo_agent::SuggestionRefusal) -> ToolFailure {
    match refusal {
        momo_agent::SuggestionRefusal::InvalidArguments => ToolFailure::InvalidArguments,
        momo_agent::SuggestionRefusal::NoHumanRequester => NO_HUMAN_REQUESTER_FAILURE,
    }
}

/// Suggest a client-command card to the person who asked (ADR-0186 증보
/// G1~G3).
///
/// One tenant transaction, and the only write in it is the message:
///
/// 1. the arguments pass `momo_agent::validate_suggestion` — the **same** gate
///    the worker's `card_suggest` uses — **outside** the transaction, so a bad
///    suggestion never opens one;
/// 2. `messages:write` is re-proved, the handle's identity binding is
///    re-checked (`bound_handle`) and its **lease** is proved live and ours,
///    exactly as `oort_action_propose` does — a stale handle must not be able
///    to speak for a run somebody else now holds;
/// 3. the requester is read from `agent_run.trigger_message_id` and must be a
///    human, or the call is `no_human_requester` with nothing written;
/// 4. the card goes out through `send_thread_notice_or_skip_in_tx` — `channel_seq`
///    bump, message, outbox row, and the thread rollup + `thread.updated` when
///    it is a reply — in the **handle's** channel.
///
/// Not written: an approval row, a run transition (no `mark_run_started`, no
/// park — `agent_run.status` is read, locked and left as it was), a props
/// patch, an outbox row of any new kind. No PTY, no provider link, no settings
/// route is reached from here (G1 「에이전트는 실행하지 않는다」).
async fn card_suggest(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let raw_handle = required_str(args, "handle", 512)?.to_string();
    let client_msg_id = required_uuid(args, "clientMsgId")?;
    let root_id = optional_uuid(args, "rootId")?;
    let suggestion = momo_agent::validate_suggestion(arguments_value, &CARD_SUGGEST_DOOR_KEYS)
        .map_err(suggestion_refusal_to_tool_failure)?;
    let secret = state.agent_port.envelope_secret().to_string();
    let message_refs_enabled = state.message_refs_enabled;

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_MESSAGES_WRITE).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            let handle = match bound_handle(&identity, caller, &raw_handle, &secret) {
                Ok(handle) => handle,
                Err(failure) => return Ok(Err(failure)),
            };
            // Re-proves the agent is active and still in the run's channel. A
            // lock, not a write: the run's status is not touched below.
            let Some(run) =
                momo_agent::lock_gateway_run_in_tx(conn, caller.workspace_id, handle.run_id)
                    .await?
            else {
                return Ok(Err(ToolFailure::Unavailable));
            };
            let lease_snapshot = momo_outbox::lock_gateway_lease_in_tx(
                conn,
                caller.workspace_id,
                handle.run_id,
                run.agent_member_id,
                GatewayLeaseBinding {
                    job_id: handle.job_id,
                    lease_id: handle.lease_id,
                },
            )
            .await
            .map_err(DbError::from)?;
            if !momo_outbox::gateway_lease_authorized_hosted(lease_snapshot, handle.lease_id, false)
            {
                return Ok(Err(ToolFailure::Conflict));
            }
            if run.agent_member_id != caller.agent_member_id || run.channel_id != handle.channel_id
            {
                return Ok(Err(ToolFailure::HandleRefused));
            }
            // A parked or settled run speaks no more. A suggestion is not a
            // transition, but a card appearing under a pending approval — or
            // after the answer — is a message about work nobody is doing.
            if run.status.is_approval_held() || run.status.is_terminal() {
                return Ok(Err(ToolFailure::Conflict));
            }
            // ADR-0229 D2 R28 (#7758): refuse suggesting a card through a run handle started
            // before a wider channel read grant (②/③) on this channel was revoked.
            if let Err(failure) =
                refuse_revoked_wider_read_grant_run_in_tx(conn, caller.workspace_id, &run).await?
            {
                return Ok(Err(failure));
            }
            let channel_id = handle.channel_id;
            if let Some(root_id) = root_id {
                if validate_thread_root_in_tx(conn, channel_id, root_id)
                    .await?
                    .is_err()
                {
                    return Ok(Err(ToolFailure::InvalidArguments));
                }
            }
            let Some(requester) =
                momo_agent::suggestion_requester_in_tx(conn, caller.workspace_id, handle.run_id)
                    .await?
            else {
                let refusal = momo_agent::SuggestionRefusal::NoHumanRequester;
                tracing::info!(reason = refusal.as_str(), "oort_card_suggest refused");
                return Ok(Err(suggestion_refusal_to_tool_failure(refusal)));
            };
            let props = match momo_workspace_actions::card_suggest::command_suggest_props_in_tx(
                conn,
                caller.workspace_id,
                channel_id,
                requester.member_id,
                caller.agent_member_id,
                &suggestion,
            )
            .await?
            {
                Ok(props) => props,
                // `NoHumanRequester` is already checked and logged at `suggestion_requester_in_tx`
                // above; keep exhaustive mapping through `suggestion_refusal_to_tool_failure` so
                // any future refusal variant stays distinct on the wire (#6543, #6570).
                Err(refusal) => return Ok(Err(suggestion_refusal_to_tool_failure(refusal))),
            };

            // The thread notice, not `send_message_in_tx` (#2959 M1):
            // the same single send transaction, plus the thread rollup and
            // `thread.updated` when the card is a reply, so it shows up in the
            // thread's count and live view. No mention pass, no inbox fan-out.
            // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요.
            let line = momo_messaging::mask_agent_line_in_tx(
                conn,
                caller.workspace_id,
                NewMessage {
                    channel_id,
                    author_member_id: caller.agent_member_id,
                    message_type: MessageType::Text,
                    body: Some(suggestion.body().to_string()),
                    props,
                    root_id,
                    reply_to_id: None,
                    // The agent's own key, like `oort_message_post`: a retried
                    // call with the same value is the same message.
                    client_msg_id: Some(client_msg_id),
                    run_id: Some(handle.run_id),
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;
            let sent = send_thread_notice_or_skip_in_tx(conn, caller.workspace_id, line).await?;
            let Some(sent) = sent else {
                // ADR-0241 D6 (#8175): no card where nothing new is taken, and the run is over. (A card that is up
                // already is answered as it is, above.)
                crate::routes::agent_runs::cancel_run_for_shut_dm_in_tx(
                    conn,
                    caller.workspace_id,
                    channel_id,
                    caller.agent_member_id,
                    handle.run_id,
                    message_refs_enabled,
                )
                .await?;
                return Ok(Err(ToolFailure::Conflict));
            };
            Ok(Ok((sent.message.id, sent.message.seq, sent.deduped)))
        })
    })
    .await
    .map_err(|error| internal("agent_port.card_suggest", error))?;

    let (message_id, seq, deduped) = outcome?;
    Ok(json!({"messageId": message_id, "seq": seq, "deduplicated": deduped}))
}

// ---------------------------------------------------------------------------
// oort_reaction_set · oort_expression_names (ADR-0162 증보 8, #6068)
// ---------------------------------------------------------------------------

/// The run an agent reaction call speaks for (ADR-0162 증보 8 R3 · R4), proved inside the caller's own
/// transaction exactly as `oort_card_suggest` proves its run:
///
/// 1. `scope` on both halves of the connection (R2: `messages:write` to react, `messages:read` to read
///    the names — no new scope);
/// 2. the sealed handle is this caller's and this connection's, for a channel still approved;
/// 3. the effective setting is still 「자유롭게」 (R3 — the view was built from the same read a moment
///    ago; lowered in between, the call is refused);
/// 4. the run is locked (`FOR UPDATE` — held to the end of the transaction, which is what makes the
///    per-run count exact), its lease is live and this caller's, and it is not parked or settled;
/// 5. the run was started by a **person's** message (R4 — the same judgement as the card's requester: a
///    run nobody called, a welcome, the agent's own suggestion, a work request without a calling
///    message, has nobody to react for).
///
/// Writes nothing.
async fn reaction_run_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
    scope: &str,
    raw_handle: &str,
    secret: &str,
) -> Result<Result<LeaseHandle, ToolFailure>, DbError> {
    let identity = match authorize_in_tx(conn, caller, scope).await? {
        Ok(identity) => identity,
        Err(failure) => return Ok(Err(failure)),
    };
    let handle = match bound_handle(&identity, caller, raw_handle, secret) {
        Ok(handle) => handle,
        Err(failure) => return Ok(Err(failure)),
    };
    if momo_messaging::status_reaction::effective_mode_in_tx(
        conn,
        caller.workspace_id,
        caller.agent_member_id,
    )
    .await?
        != momo_settings::AgentReactionsMode::Free
    {
        return Ok(Err(ToolFailure::NotAuthorized));
    }
    let Some(run) =
        momo_agent::lock_gateway_run_in_tx(conn, caller.workspace_id, handle.run_id).await?
    else {
        return Ok(Err(ToolFailure::Unavailable));
    };
    let lease_snapshot = momo_outbox::lock_gateway_lease_in_tx(
        conn,
        caller.workspace_id,
        handle.run_id,
        run.agent_member_id,
        GatewayLeaseBinding {
            job_id: handle.job_id,
            lease_id: handle.lease_id,
        },
    )
    .await
    .map_err(DbError::from)?;
    if !momo_outbox::gateway_lease_authorized_hosted(lease_snapshot, handle.lease_id, false) {
        return Ok(Err(ToolFailure::Conflict));
    }
    if run.agent_member_id != caller.agent_member_id || run.channel_id != handle.channel_id {
        return Ok(Err(ToolFailure::HandleRefused));
    }
    if run.status.is_approval_held() || run.status.is_terminal() {
        return Ok(Err(ToolFailure::Conflict));
    }
    if momo_agent::suggestion_requester_in_tx(conn, caller.workspace_id, handle.run_id)
        .await?
        .is_none()
    {
        return Ok(Err(ToolFailure::Unavailable));
    }
    Ok(Ok(handle))
}

/// `oort_reaction_set` — the agent's own reaction on a person's message of the run's conversation
/// (ADR-0162 증보 8 R1 · R4 ~ R8 · R11).
///
/// The emoji is judged before the transaction (R6: the picker's spelling, not a work-state emoji); the
/// run is proved by [`reaction_run_in_tx`]; the message, the expression, the two limits, the row, the
/// frame, the run count and the audit row are `momo_messaging::agent_reaction::set_agent_reaction_in_tx`.
/// A refused message is one answer (`Unavailable`) whatever the cause (R5); a refused emoji or limit is
/// the plain argument / conflict answer, and only the call trace learns which ([`ToolFailure::ReactionRefused`]).
async fn reaction_set(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    use momo_mcp::ReactionRefusal;
    use momo_messaging::agent_reaction::{
        judge_agent_reaction, set_agent_reaction_in_tx, AgentReactionRefused, AgentReactionWrite,
        ChoiceRefused,
    };

    let args = arguments(arguments_value)?;
    let raw_handle = required_str(args, "handle", 512)?.to_string();
    let message_id = required_uuid(args, "messageId")?;
    let raw_emoji = required_str(args, "emoji", momo_mcp::MAX_REACTION_EMOJI_BYTES as usize)?;
    let action = match required_str(args, "action", 16)? {
        "add" => momo_messaging::ReactionAction::Added,
        "remove" => momo_messaging::ReactionAction::Removed,
        _ => return Err(ToolFailure::InvalidArguments),
    };
    let choice = judge_agent_reaction(raw_emoji).map_err(|refused| {
        ToolFailure::ReactionRefused(match refused {
            ChoiceRefused::NotEmoji => ReactionRefusal::NotEmoji,
            ChoiceRefused::StatusEmoji => ReactionRefusal::StatusEmoji,
        })
    })?;
    let secret = state.agent_port.envelope_secret().to_string();
    let blocks = state.sticker_sets.blocks().clone();

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let handle = match reaction_run_in_tx(
                conn,
                caller,
                momo_auth::SCOPE_MESSAGES_WRITE,
                &raw_handle,
                &secret,
            )
            .await?
            {
                Ok(handle) => handle,
                Err(failure) => return Ok(Err(failure)),
            };
            let write = AgentReactionWrite {
                workspace_id: caller.workspace_id,
                run_id: handle.run_id,
                run_channel_id: handle.channel_id,
                agent_member_id: caller.agent_member_id,
                token_id: caller.token_id,
                message_id,
                choice,
                action,
            };
            Ok(
                match set_agent_reaction_in_tx(conn, &write, &blocks).await? {
                    Ok(written) => Ok(written),
                    Err(AgentReactionRefused::Target) => Err(ToolFailure::Unavailable),
                    Err(AgentReactionRefused::ExpressionUnavailable) => Err(
                        ToolFailure::ReactionRefused(ReactionRefusal::ExpressionUnavailable),
                    ),
                    Err(AgentReactionRefused::MessageLimit) => {
                        Err(ToolFailure::ReactionRefused(ReactionRefusal::MessageLimit))
                    }
                    Err(AgentReactionRefused::RunLimit) => {
                        Err(ToolFailure::ReactionRefused(ReactionRefusal::RunLimit))
                    }
                    Err(AgentReactionRefused::MessageFull) => Err(ToolFailure::Conflict),
                },
            )
        })
    })
    .await
    .map_err(|error| internal("agent_port.reaction_set", error))?;

    let written = outcome?;
    Ok(json!({
        "messageId": message_id,
        "emoji": written.emoji,
        "action": if action == momo_messaging::ReactionAction::Added { "add" } else { "remove" },
        "changed": written.changed,
    }))
}

/// `oort_expression_names` — the names, and only the names, of the expressions an agent may react
/// with (ADR-0162 증보 8 R10), under the same run as [`reaction_set`] (R3 · R4).
async fn expression_names(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let raw_handle = required_str(args, "handle", 512)?.to_string();
    let secret = state.agent_port.envelope_secret().to_string();

    let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            if let Err(failure) = reaction_run_in_tx(
                conn,
                caller,
                momo_auth::SCOPE_MESSAGES_READ,
                &raw_handle,
                &secret,
            )
            .await?
            {
                return Ok(Err(failure));
            }
            Ok(Ok(
                momo_messaging::agent_reaction::agent_expression_names_in_tx(
                    conn,
                    caller.workspace_id,
                )
                .await?,
            ))
        })
    })
    .await
    .map_err(|error| internal("agent_port.expression_names", error))?;

    let (names, truncated) = outcome?;
    Ok(json!({"names": names, "truncated": truncated}))
}

/// `oort_map_search` and `oort_map_read` — the product's own guide for the run the caller holds (ADR-0230 D2 4 · D3).
///
/// Everything is proved again here, in the transaction that looks: the switch, both scopes, the sealed handle, a lease
/// that is live and this caller's, and a run that is neither parked nor over. What it gives was built into the server, so
/// no channel, no person and no setting is read for it, and the run's own share is counted where Cometto's is
/// ([`momo_workspace_actions::messenger_map_tools`]). It writes the record of the call and nothing else.
async fn map_look(
    state: &AppState,
    caller: HostedCaller,
    tool: &'static str,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    use momo_workspace_actions::messenger_map_tools::{self as map, MapCall, MapCode};

    let settings = state.messenger_map.clone();
    if !settings.enabled {
        return Err(ToolFailure::NotAuthorized);
    }
    let args = arguments(arguments_value)?;
    let raw_handle = required_str(args, "handle", 512)?.to_string();
    let mut asked = args.clone();
    asked.remove("handle");
    let secret = state.agent_port.envelope_secret().to_string();

    let reply = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            let identity =
                match authorize_in_tx(conn, caller, momo_auth::SCOPE_MESSAGES_READ).await? {
                    Ok(identity) => identity,
                    Err(failure) => return Ok(Err(failure)),
                };
            if !has_scope(&identity, momo_auth::SCOPE_AGENT_PORT_CONNECT) {
                return Ok(Err(ToolFailure::NotAuthorized));
            }
            let handle = match bound_handle(&identity, caller, &raw_handle, &secret) {
                Ok(handle) => handle,
                Err(failure) => return Ok(Err(failure)),
            };
            let Some(run) =
                momo_agent::lock_gateway_run_in_tx(conn, caller.workspace_id, handle.run_id)
                    .await?
            else {
                return Ok(Err(ToolFailure::Unavailable));
            };
            let lease_snapshot = momo_outbox::lock_gateway_lease_in_tx(
                conn,
                caller.workspace_id,
                handle.run_id,
                run.agent_member_id,
                GatewayLeaseBinding {
                    job_id: handle.job_id,
                    lease_id: handle.lease_id,
                },
            )
            .await
            .map_err(DbError::from)?;
            if !momo_outbox::gateway_lease_authorized_hosted(lease_snapshot, handle.lease_id, false)
                || run.status.is_approval_held()
                || run.status.is_terminal()
            {
                return Ok(Err(ToolFailure::Conflict));
            }
            if run.agent_member_id != caller.agent_member_id || run.channel_id != handle.channel_id
            {
                return Ok(Err(ToolFailure::HandleRefused));
            }
            let call = MapCall {
                workspace_id: caller.workspace_id,
                run_id: handle.run_id,
                agent_member_id: caller.agent_member_id,
                via_token: Some(caller.token_id),
            };
            map::answer_in_tx(conn, call, &settings, tool, &Value::Object(asked))
                .await
                .map(Ok)
        })
    })
    .await
    .map_err(|error| internal("agent_port.map_look", error))??;
    if reply.code == MapCode::InvalidArguments {
        return Err(ToolFailure::InvalidArguments);
    }
    Ok(json!({"status": reply.code.as_str(), "guide": reply.text, "more": reply.more}))
}

/// One reported token count.
///
/// Two bounds, both of them the ledger's: `i32` is its column width, so a value
/// that does not fit is a bad argument here rather than a silent truncation in
/// the row that gets billed; and a **negative** count is refused because
/// `RunUsageReport::resolve` and `record_run_usage_in_tx` would carry it
/// straight into a workspace's usage totals and subtract from them. The
/// published schema already says `minimum: 0` — this is that same rule enforced
/// a second time, at the boundary that writes.
///
/// The landed `usage_ledger` carries no CHECK of its own; adding one to a table
/// this goal does not own belongs to #1375's hygiene pass.
fn bounded_token_count(usage: &Map<String, Value>, key: &str) -> Result<Option<i32>, ToolFailure> {
    match optional_i64(usage, key)? {
        None => Ok(None),
        Some(value) if value < 0 => Err(ToolFailure::InvalidArguments),
        Some(value) => i32::try_from(value)
            .map(Some)
            .map_err(|_| ToolFailure::InvalidArguments),
    }
}

/// The reported usage block, in the same two shapes the REST callback produces:
/// the resolver's input and the verbatim echo written to props/output/audit.
#[allow(clippy::type_complexity)]
fn usage_from_arguments(
    args: &Map<String, Value>,
) -> Result<(Option<momo_agent::RunUsageReport>, Option<Value>), ToolFailure> {
    let Some(usage) = args.get("usage") else {
        return Ok((None, None));
    };
    if usage.is_null() {
        return Ok((None, None));
    }
    let usage = usage.as_object().ok_or(ToolFailure::InvalidArguments)?;
    let report = momo_agent::RunUsageReport {
        model: optional_str(usage, "model", 128)?.map(str::to_string),
        effort: optional_str(usage, "effort", 32)?.map(str::to_string),
        prompt_tokens: bounded_token_count(usage, "promptTokens")?,
        completion_tokens: bounded_token_count(usage, "completionTokens")?,
        cached_tokens: bounded_token_count(usage, "cachedTokens")?,
        reasoning_tokens: bounded_token_count(usage, "reasoningTokens")?,
        cost_micro_usd: None,
        was_estimated: None,
    };
    let detail = json!({
        "model": report.model,
        "effort": report.effort,
        "prompt_tokens": report.prompt_tokens,
        "completion_tokens": report.completion_tokens,
        "cached_tokens": report.cached_tokens,
        "reasoning_tokens": report.reasoning_tokens,
        "cost_micro_usd": Value::Null,
        "was_estimated": Value::Null,
    });
    Ok((Some(report), Some(detail)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ADR-0186 v3 A1 (security review of #3799, hard acceptance item): at most two
    /// image decodes run at once, process-wide, and the permit is released when the
    /// decode ends — never leaked by a refused image.
    #[tokio::test]
    async fn at_most_two_avatar_decodes_run_at_once_and_a_refusal_releases_its_permit() {
        assert_eq!(AVATAR_DECODE_PERMITS.available_permits(), 2);
        let first = AVATAR_DECODE_PERMITS.try_acquire().expect("one permit");
        let second = AVATAR_DECODE_PERMITS.try_acquire().expect("two permits");
        assert!(
            AVATAR_DECODE_PERMITS.try_acquire().is_err(),
            "a third decode must wait"
        );
        drop((first, second));
        // A refused image (not an image at all) takes a permit and gives it back.
        let refused = process_avatar_bytes(b"not an image".to_vec(), 1024).await;
        assert!(refused.is_err());
        assert_eq!(AVATAR_DECODE_PERMITS.available_permits(), 2);
    }

    #[test]
    fn a_digest_is_spelled_as_lowercase_hex() {
        assert_eq!(hex_lower(&[0x00, 0x0f, 0xa5, 0xff]), "000fa5ff");
    }

    /// #4054 — the 「요약만」 instruction reaches the hosted adapter (the projection is
    /// an allow-list, so an unlisted key would be written and never delivered), and
    /// the grant evidence it follows from still does not.
    #[test]
    fn the_summary_only_instruction_is_projected_and_the_grant_evidence_is_not() {
        let policy = momo_agent::app_result_policy(["gmail"]).expect("a personal app");
        let payload = json!({
            "channel_id": "5B1F4A2E-0000-4000-8000-000000000004",
            "prompt": "hello",
            "tool_grants": [{"grantId": "G", "pluginId": "gmail", "scope": "s", "tools": ["t"]}],
            momo_agent::APP_RESULT_POLICY_KEY: policy.clone(),
        });
        let projected = projected_job_payload(&payload);
        assert_eq!(projected["appResultPolicy"], policy);
        assert!(projected.get("tool_grants").is_none());
        assert!(projected.get("toolGrants").is_none());
        let plain = projected_job_payload(&json!({"prompt": "hello"}));
        assert!(plain.get("appResultPolicy").is_none());
    }

    /// #8126 — an outside agent gets everything the person wrote in 「맡기기」, not the brief alone. A mention's job,
    /// which has no `work`, keeps its prompt as it was.
    #[test]
    fn delegated_work_reaches_an_outside_agent_whole() {
        let prompt = |work: Value| {
            projected_job_payload(&json!({"prompt": "말랑한 말투로", "work": work}))["prompt"]
                .clone()
        };
        let asked = |extra: Value| {
            let mut work =
                json!({"type": "work", "title": "환불 안내 고치기", "brief": "말랑한 말투로"});
            work.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            work
        };
        assert_eq!(
            prompt(asked(json!({}))),
            "환불 안내 고치기\n\n말랑한 말투로"
        );
        assert_eq!(
            prompt(asked(json!({"repo": "team/shop", "branch": "refund"}))),
            "환불 안내 고치기\n\n말랑한 말투로\n\nrepo: team/shop\nbranch: refund"
        );
        assert_eq!(
            prompt(asked(json!({"branch": "refund"}))),
            "환불 안내 고치기\n\n말랑한 말투로\n\nbranch: refund"
        );
        assert_eq!(prompt(json!({"type": "mention"})), "말랑한 말투로");
        let mention = projected_job_payload(&json!({"prompt": "hello"}));
        assert_eq!(mention, json!({"prompt": "hello"}));
    }

    /// #6760 (PX3 · PX-T5): a personal external connection's job carries the invoker
    /// fields the server stamped, and a team connection's job (no such keys) projects
    /// exactly the keys it always did — none of the four new names appears.
    #[test]
    fn px_t5_invoker_fields_reach_only_a_personal_external_job() {
        let base = json!({
            "channel_id": "5B1F4A2E-0000-4000-8000-000000000004",
            "author_member_id": "5B1F4A2E-0000-4000-8000-000000000005",
            "prompt": "invokerRelation=owner",
        });
        let team = projected_job_payload(&base);
        let mut team_keys: Vec<_> = team.as_object().expect("object").keys().cloned().collect();
        team_keys.sort();
        assert_eq!(team_keys, ["authorMemberId", "channelId", "prompt"]);

        let mut personal = base.clone();
        momo_agent::teammate_call::stamp_invoker(
            &mut personal,
            momo_agent::teammate_call::InvokerRelation::Teammate,
            "팀원",
            Some("주인"),
        );
        let projected = projected_job_payload(&personal);
        assert_eq!(projected["invokerRelation"], "teammate");
        assert_eq!(projected["invokerDisplayName"], "팀원");
        assert_eq!(projected["forwardedByOwner"], true);
        assert_eq!(projected["forwardedByDisplayName"], "주인");
        // The prompt's look-alike words are only the prompt.
        assert_eq!(projected["prompt"], "invokerRelation=owner");
    }

    #[test]
    fn the_job_projection_is_an_allow_list_that_hides_the_run() {
        let payload = json!({
            "run_id": "5B1F4A2E-0000-4000-8000-000000000001",
            "workspace_id": "5B1F4A2E-0000-4000-8000-000000000002",
            "agent_member_id": "5B1F4A2E-0000-4000-8000-000000000003",
            "channel_id": "5B1F4A2E-0000-4000-8000-000000000004",
            "prompt": "hello",
            "delivery": "gateway",
            "step_count": 0,
            "future_secret_looking_key": "momo_agent_v1.leak"
        });
        let projected = projected_job_payload(&payload);
        assert_eq!(
            projected["channelId"],
            json!("5B1F4A2E-0000-4000-8000-000000000004")
        );
        assert_eq!(projected["prompt"], json!("hello"));
        for hidden in [
            "runId",
            "run_id",
            "delivery",
            "step_count",
            "future_secret_looking_key",
            "agent_member_id",
        ] {
            assert!(projected.get(hidden).is_none(), "{hidden}");
        }
        assert!(!projected.to_string().contains("momo_agent_v1"));
    }

    #[test]
    fn a_domain_status_maps_onto_one_of_the_five_wire_failures() {
        for (status, expected) in [
            (StatusCode::BAD_REQUEST, ToolFailure::InvalidArguments),
            (StatusCode::UNAUTHORIZED, ToolFailure::NotAuthorized),
            (StatusCode::FORBIDDEN, ToolFailure::NotAuthorized),
            (StatusCode::NOT_FOUND, ToolFailure::Unavailable),
            (StatusCode::CONFLICT, ToolFailure::Conflict),
            (StatusCode::INTERNAL_SERVER_ERROR, ToolFailure::Internal),
            (StatusCode::IM_A_TEAPOT, ToolFailure::Internal),
        ] {
            assert_eq!(
                failure_of(&ApiError::new(status, "a message a client must never read")),
                expected,
                "{status}"
            );
        }
    }

    #[test]
    fn argument_readers_refuse_every_wrong_shape() {
        let args = json!({
            "channelId": "not-a-uuid",
            "limit": "12",
            "body": 7,
            "ok": "5b1f4a2e-0000-4000-8000-000000000001"
        });
        let args = args.as_object().unwrap();
        assert_eq!(
            required_uuid(args, "channelId"),
            Err(ToolFailure::InvalidArguments)
        );
        assert_eq!(
            required_uuid(args, "missing"),
            Err(ToolFailure::InvalidArguments)
        );
        assert_eq!(
            optional_i64(args, "limit"),
            Err(ToolFailure::InvalidArguments)
        );
        assert_eq!(optional_i64(args, "absent"), Ok(None));
        assert_eq!(
            required_str(args, "body", 10),
            Err(ToolFailure::InvalidArguments)
        );
        assert!(required_uuid(args, "ok").is_ok());
        assert_eq!(
            optional_str(args, "ok", 4),
            Err(ToolFailure::InvalidArguments),
            "a byte ceiling is enforced before the value is used"
        );
        assert_eq!(arguments(&json!([])), Err(ToolFailure::InvalidArguments));
    }

    /// A handle is only usable by the identity it was minted for. Each of the
    /// three axes alone is enough to refuse it, and the refusal is the same
    /// `NotAuthorized` a garbage string gets.
    #[test]
    fn a_lease_handle_is_refused_off_its_own_identity() {
        let caller = HostedCaller {
            workspace_id: Uuid::from_u128(1),
            agent_member_id: Uuid::from_u128(2),
            token_id: Uuid::from_u128(3),
        };
        let approved_channel = Uuid::from_u128(7);
        let identity = HostedToolIdentity {
            connection_id: Uuid::from_u128(4),
            agent_member_id: caller.agent_member_id,
            token_id: caller.token_id,
            token_scopes: Vec::new(),
            approved_scopes: Vec::new(),
            approved_channel_ids: vec![approved_channel],
            oauth: false,
        };
        let handle = encode_lease_handle(
            LeaseHandle {
                workspace_id: caller.workspace_id,
                agent_member_id: caller.agent_member_id,
                connection_id: identity.connection_id,
                channel_id: approved_channel,
                run_id: Uuid::from_u128(5),
                job_id: 11,
                lease_id: Uuid::from_u128(6),
            },
            "secret",
        )
        .unwrap();
        assert!(bound_handle(&identity, caller, &handle, "secret").is_ok());

        // Narrowing the human's approval retires a lease already in hand.
        let narrowed = HostedToolIdentity {
            approved_channel_ids: Vec::new(),
            ..identity.clone()
        };
        assert_eq!(
            bound_handle(&narrowed, caller, &handle, "secret"),
            Err(ToolFailure::HandleRefused),
            "a revoked channel approval must stop work already leased"
        );

        let other_connection = HostedToolIdentity {
            connection_id: Uuid::from_u128(99),
            ..identity.clone()
        };
        assert_eq!(
            bound_handle(&other_connection, caller, &handle, "secret"),
            Err(ToolFailure::HandleRefused)
        );
        let other_agent = HostedCaller {
            agent_member_id: Uuid::from_u128(98),
            ..caller
        };
        assert_eq!(
            bound_handle(&identity, other_agent, &handle, "secret"),
            Err(ToolFailure::HandleRefused)
        );
        let other_workspace = HostedCaller {
            workspace_id: Uuid::from_u128(97),
            ..caller
        };
        assert_eq!(
            bound_handle(&identity, other_workspace, &handle, "secret"),
            Err(ToolFailure::HandleRefused)
        );
        assert_eq!(
            bound_handle(&identity, caller, "momo_lease_v1.zzzz", "secret"),
            Err(ToolFailure::HandleRefused)
        );
        assert_eq!(
            bound_handle(&identity, caller, &handle, "another-secret"),
            Err(ToolFailure::HandleRefused)
        );
    }

    /// **ADR-0186 D2 — the propose tool's scope is its own.**
    ///
    /// `authorize_in_tx` asks for exactly one scope per tool, and this is the
    /// pairing for the one tool that can change what a workspace looks like. A
    /// credential holding every conversational scope opens nothing of it, on
    /// either half of the intersection.
    #[test]
    fn the_propose_scope_is_not_implied_by_any_other() {
        let full = |scopes: &[&str]| HostedToolIdentity {
            connection_id: Uuid::from_u128(1),
            agent_member_id: Uuid::from_u128(2),
            token_id: Uuid::from_u128(3),
            token_scopes: scopes.iter().map(|scope| (*scope).to_string()).collect(),
            approved_scopes: scopes.iter().map(|scope| (*scope).to_string()).collect(),
            approved_channel_ids: Vec::new(),
            oauth: false,
        };
        let conversational = full(&[
            "agent:port:connect",
            "agent:inbox:read",
            "messages:read",
            "messages:write",
            "agent:jobs:read",
            "agent:runs:callback",
        ]);
        assert!(!has_scope(
            &conversational,
            momo_auth::SCOPE_WORKSPACE_PROPOSE
        ));
        let mut proposer = full(&["workspace:propose"]);
        assert!(has_scope(&proposer, momo_auth::SCOPE_WORKSPACE_PROPOSE));
        proposer.token_scopes.clear();
        assert!(!has_scope(&proposer, momo_auth::SCOPE_WORKSPACE_PROPOSE));
        proposer.token_scopes = vec!["workspace:propose".into()];
        proposer.approved_scopes.clear();
        assert!(!has_scope(&proposer, momo_auth::SCOPE_WORKSPACE_PROPOSE));
        // The scope the adapter asks for and the scope the catalog publishes are
        // the same string; a typo on either side would be a silently dead tool.
        assert_eq!(
            momo_auth::SCOPE_WORKSPACE_PROPOSE,
            momo_mcp::TOOL_CATALOG
                .iter()
                .find(|tool| tool.name == momo_mcp::TOOL_ACTION_PROPOSE)
                .expect("the propose tool is served")
                .required_scope
        );
    }

    /// ADR-0230 D2 4 (#8097): the guide is there with both scopes on both halves and the switch on, and otherwise not at all.
    #[test]
    fn the_guide_takes_both_scopes_on_both_halves_and_the_switch() {
        let (connect, read) = ("agent:port:connect", "messages:read");
        let open = |on: bool, approved: &[&str], token: &[&str]| {
            let list =
                |scopes: &[&str]| scopes.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
            let identity = HostedToolIdentity {
                connection_id: Uuid::from_u128(1),
                agent_member_id: Uuid::from_u128(2),
                token_id: Uuid::from_u128(3),
                token_scopes: list(token),
                approved_scopes: list(approved),
                approved_channel_ids: Vec::new(),
                oauth: false,
            };
            let view = momo_mcp::ToolView::intersect(
                &identity.approved_scopes,
                &identity.token_scopes,
                momo_mcp::ToolCapability::FULL,
            );
            let view = guide_in_view(view, on, &identity);
            let there = momo_mcp::MAP_TOOLS.map(|name| view.callable(name).is_some());
            assert_eq!(there[0], there[1], "together or not at all");
            there[0]
        };
        let both = [connect, read];
        assert!(open(true, &both, &both));
        assert!(!open(false, &both, &both));
        for one in [connect, read] {
            assert!(!open(true, &[one], &both), "approved for {one} alone");
            assert!(!open(true, &both, &[one]), "a credential of {one} alone");
        }
    }

    /// The park is the run guard, stated as the predicate both refusals read.
    ///
    /// `complete_gateway_run_in_tx` answers an approval hold with 409 before it
    /// even judges the lease (agent_gateway.rs), and `failure_of` maps that onto
    /// `Conflict`; `job_release` asks `is_approval_held` directly. This pins the
    /// two ends of that chain so a future status can neither widen the hold nor
    /// leak out of it as some other wire answer.
    #[test]
    fn an_approval_hold_is_a_conflict_on_both_guarded_verbs() {
        assert!(momo_agent::RunStatus::AwaitingApproval.is_approval_held());
        assert_eq!(
            failure_of(&ApiError::new(
                StatusCode::CONFLICT,
                "agent run requires a human approval decision (awaiting_approval)"
            )),
            ToolFailure::Conflict,
            "the parked run's 409 must reach the adapter as Conflict, not Internal"
        );
        // Renew is not guarded, and the statuses that are not a hold are not
        // affected by any of this.
        for open in [
            momo_agent::RunStatus::Queued,
            momo_agent::RunStatus::Running,
        ] {
            assert!(!open.is_approval_held(), "{open:?}");
        }
    }

    /// Both halves of the intersection are required at call time too, not only
    /// when the catalog was listed.
    #[test]
    fn a_scope_must_be_on_both_halves_at_call_time() {
        let mut identity = HostedToolIdentity {
            connection_id: Uuid::from_u128(1),
            agent_member_id: Uuid::from_u128(2),
            token_id: Uuid::from_u128(3),
            token_scopes: vec!["messages:write".into()],
            approved_scopes: vec!["messages:write".into()],
            approved_channel_ids: Vec::new(),
            oauth: false,
        };
        assert!(has_scope(&identity, "messages:write"));
        assert!(!has_scope(&identity, "messages:read"));
        identity.approved_scopes.clear();
        assert!(!has_scope(&identity, "messages:write"));
        identity.approved_scopes = vec!["messages:write".into()];
        identity.token_scopes.clear();
        assert!(!has_scope(&identity, "messages:write"));
    }

    /// The code of one `async fn name(` up to its closing brace at column 0,
    /// with `//` comment lines removed — the doc comments name the very things
    /// the function must not call, and a guard that matched prose would be
    /// measuring the documentation.
    fn function_code(source: &str, signature: &str) -> String {
        let start = source
            .find(signature)
            .unwrap_or_else(|| panic!("{signature} is in the source"));
        let body = &source[start..];
        let end = body.find("\n}\n").expect("the function closes at column 0");
        body[..end]
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// Does `code` (lowercased) reach `word`? A compound word (`provider_link`,
    /// `settings::`) is a substring match; a single word (`pty`) must be a whole
    /// `_`-separated part of an identifier, so `is_empty` is not a PTY.
    fn reaches(code: &str, word: &str) -> bool {
        if word.contains('_') || word.contains(':') {
            return code.contains(word);
        }
        code.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .flat_map(|identifier| identifier.split('_'))
            .any(|part| part == word)
    }

    /// **ADR-0186 증보 G1 / G6 — the suggestion runs nothing.** Neither door
    /// reaches a PTY, a provider link, a settings route, a work session, an
    /// approval or a run transition; and the shared gate's crate cannot, because
    /// it has no dependency that could.
    #[test]
    fn a_suggestion_calls_no_pty_provider_link_settings_or_run_transition() {
        let forbidden = [
            "pty",
            "provider_link",
            "momo_provider",
            "momo_settings",
            "settings::",
            "work_session",
            "momo_t3",
            "create_pending_approval",
            "write_audit",
            "park_run",
            "mark_run_started",
            "finish_run",
            "emit_outbox",
            "patch_message_props",
            "send_message_with_mentions",
        ];
        let hosted = function_code(
            include_str!("agent_port_tools.rs"),
            "async fn card_suggest(",
        );
        // the worker's door is two functions: the argument gate, and what is written in the tool's transaction
        let tool_exec = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../momo-agent-worker/src/tool_exec.rs"
        ));
        let worker = function_code(tool_exec, "\nfn card_suggest(")
            + "\n"
            + &function_code(tool_exec, "async fn card_suggest_in_tx(");
        // Where nothing new is taken (ADR-0241 D6, #8175) the hosted door is told so and ends the run. The worker's card is
        // refused, and with it the transaction it shares with the line of its call.
        for (door, code, sends) in [
            ("hosted", &hosted, "send_thread_notice_or_skip_in_tx"),
            ("worker", &worker, "send_thread_notice_in_tx"),
        ] {
            assert!(
                code.contains(sends),
                "{door}: the one write, with the thread rollup"
            );
            assert!(
                code.contains("validate_suggestion"),
                "{door}: the shared gate"
            );
            assert!(
                code.contains("suggestion_requester_in_tx"),
                "{door}: the requester comes from the run"
            );
            assert!(
                code.contains("command_suggest_props_in_tx"),
                "{door}: props assembly and wallpaper provenance live in one shared tx gate"
            );
            let lowered = code.to_lowercase();
            for word in forbidden {
                assert!(
                    !reaches(&lowered, word),
                    "{door} card_suggest reaches `{word}`"
                );
            }
        }
        let shared_tx_gate = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../crates/momo-workspace-actions/src/card_suggest.rs"
        ))
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n")
        .to_lowercase();
        for word in forbidden {
            assert!(
                !reaches(&shared_tx_gate, word),
                "momo_workspace_actions::card_suggest reaches `{word}`"
            );
        }
        let domain = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../crates/momo-agent/src/card_suggest.rs"
        ))
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n")
        .to_lowercase();
        for word in forbidden {
            assert!(
                !reaches(&domain, word),
                "momo_agent::card_suggest reaches `{word}`"
            );
        }
        // The matcher itself can fail: a PTY call spelled as code is caught.
        assert!(reaches("open_pty(session)", "pty"));
        assert!(!reaches("args.is_empty()", "pty"));
        let manifest = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../crates/momo-agent/Cargo.toml"
        ));
        let dependencies = manifest
            .split("[dev-dependencies]")
            .next()
            .expect("a dependency table");
        for crate_name in ["momo-settings", "momo-provider", "momo-t3", "momo-outbox"] {
            assert!(
                !dependencies
                    .lines()
                    .any(|line| line.trim_start().starts_with(crate_name)),
                "momo-agent depends on {crate_name}"
            );
        }
    }

    /// `no_human_requester` is spelled with one of the five closed answers, and
    /// not with the one that means "your arguments were wrong".
    #[test]
    fn no_human_requester_is_unavailable_on_the_wire() {
        assert_eq!(NO_HUMAN_REQUESTER_FAILURE, ToolFailure::Unavailable);
        assert_eq!(NO_HUMAN_REQUESTER_FAILURE.wire().1, -32004);
    }

    /// #6543: `card_suggest` preserves every `SuggestionRefusal` variant returned by
    /// `validate_suggestion` and `command_suggest_props_in_tx` via an exhaustive match rather than
    /// collapsing all errors into `InvalidArguments` with `Err(_)`.
    #[test]
    fn suggestion_refusal_preserves_distinct_hosted_tool_failures() {
        let invalid =
            suggestion_refusal_to_tool_failure(momo_agent::SuggestionRefusal::InvalidArguments);
        let no_human =
            suggestion_refusal_to_tool_failure(momo_agent::SuggestionRefusal::NoHumanRequester);
        assert_eq!(invalid, ToolFailure::InvalidArguments);
        assert_eq!(invalid.wire().1, -32602);
        assert_eq!(no_human, ToolFailure::Unavailable);
        assert_eq!(no_human.wire().1, -32004);
        assert_ne!(invalid, no_human);

        let hosted = function_code(
            include_str!("agent_port_tools.rs"),
            "async fn card_suggest(",
        );
        assert!(
            hosted.contains("suggestion_refusal_to_tool_failure"),
            "hosted card_suggest must map SuggestionRefusal exhaustively"
        );
        assert!(
            !hosted.contains("Err(_) =>"),
            "hosted card_suggest must not collapse shared tx gate refusals with Err(_)"
        );
    }

    /// ADR-0186 증보 v10 C10-12 8-1 / #6455: the worker door (`validate_suggestion(&args, &[])`)
    /// and the hosted door (`momo_mcp::validate_arguments` + `validate_suggestion(&hosted, &CARD_SUGGEST_DOOR_KEYS)`)
    /// agree on the same appearance inputs: `#AABBCC` normalises to `#aabbcc` on both, and
    /// radius `25` (plus every other bad input) is refused on both.
    #[test]
    fn worker_and_hosted_doors_produce_identical_appearance_results() {
        let suggest_tool = momo_mcp::TOOL_CATALOG
            .iter()
            .find(|tool| tool.name == momo_mcp::TOOL_CARD_SUGGEST)
            .expect("oort_card_suggest");
        let run_both = |command_id: &str, args: Value| {
            let worker_input = json!({
                "commandId": command_id,
                "args": args.clone(),
                "body": "바꿀 모양을 준비했어요."
            });
            let hosted_input = json!({
                "handle": "lease-handle-1",
                "clientMsgId": "5b1f4a2e-0000-4000-8000-000000000099",
                "commandId": command_id,
                "args": args,
                "body": "바꿀 모양을 준비했어요."
            });
            let worker = momo_agent::validate_suggestion(&worker_input, &[]).ok();
            let hosted = momo_mcp::validate_arguments(suggest_tool, &hosted_input)
                .ok()
                .and_then(|_| {
                    momo_agent::validate_suggestion(&hosted_input, &CARD_SUGGEST_DOOR_KEYS).ok()
                });
            (worker, hosted)
        };

        // Accepted & normalized identically on both doors.
        let (w_bubble, h_bubble) = run_both("appearance.bubble", json!({"bubbleMine": "#AABBCC"}));
        assert_eq!(w_bubble, h_bubble);
        assert_eq!(w_bubble.unwrap().args(), &json!({"bubbleMine": "#aabbcc"}));

        let (w_grad, h_grad) = run_both(
            "appearance.buttonColor",
            json!({"button": "primary", "color": "linear:#AABBCC:#DDEEFF:right"}),
        );
        assert_eq!(w_grad, h_grad);
        assert_eq!(
            w_grad.unwrap().args(),
            &json!({"button": "primary", "color": "linear:#aabbcc:#ddeeff:right"})
        );

        let (w_zero, h_zero) = run_both(
            "appearance.buttonShape",
            json!({"radius": 0, "clamp": "min"}),
        );
        assert_eq!(w_zero, h_zero);
        assert_eq!(
            w_zero.unwrap().args(),
            &json!({"radius": 0, "clamp": "min"})
        );

        let (w_guide, h_guide) = run_both("appearance.guide", json!({}));
        assert_eq!(w_guide, h_guide);
        assert_eq!(w_guide.unwrap().args(), &json!({}));

        // Refused identically on both doors.
        for (command_id, bad_args) in [
            ("appearance.buttonShape", json!({"radius": 25})),
            ("appearance.buttonShape", json!({"radius": -1})),
            ("appearance.buttonShape", json!({"radius": 0.5})),
            (
                "appearance.buttonShape",
                json!({"radius": 12, "clamp": "min"}),
            ),
            ("appearance.accent", json!({"accent": "#AABBCC"})),
            ("appearance.theme", json!({"theme": "user:custom"})),
            ("appearance.bubble", json!({"layout": "row"})),
            ("appearance.guide", json!({"theme": "dawnsky"})),
            ("appearance.glass", json!({})),
        ] {
            let (w, h) = run_both(command_id, bad_args.clone());
            assert_eq!(w, None, "worker accepted {command_id} {bad_args}");
            assert_eq!(h, None, "hosted accepted {command_id} {bad_args}");
        }
    }

    /// #6481, #6543, #6570, #6613 (ADR-0174 M6): `momo.command_suggest` props assembly and
    /// wallpaper provenance live in **one** transaction-scoped function
    /// (`momo_workspace_actions::card_suggest::command_suggest_props_in_tx`), enforced structurally
    /// by keeping `COMMAND_SUGGEST_PROPS_KEY`, `COMMAND_SUGGEST_VERSION`, `command_suggest_props`,
    /// and `PropsGateProof` module-private inside `momo-workspace-actions`, and by keeping every
    /// field of `ValidatedSuggestion` private inside `momo-agent`.
    ///
    /// As a second layer, this test tokenizes every production Rust source under `server-rust/`
    /// (including decoding `\x..`, `\u{...}`, and line-continuation string escapes) and checks:
    /// 1. all three doors (hosted, worker, and team AI helper) call `command_suggest_props_in_tx`;
    /// 2. no production source outside `crates/momo-workspace-actions/src/card_suggest.rs` mentions
    ///    `command_suggest_props`, `PropsGateProof`, `COMMAND_SUGGEST_PROPS_KEY`,
    ///    `COMMAND_SUGGEST_VERSION`, or any string literal assembling `momo.command_suggest` (or
    ///    split `command_suggest` key fragments), or calls `wallpaper_attachment_allowed_in_tx`;
    /// 3. the key-owning file itself (`crates/momo-workspace-actions/src/card_suggest.rs`) is NOT
    ///    blanket-exempted — its **only** visible (`pub` / `pub(...)`) item is
    ///    `command_suggest_props_in_tx`, its occurrences of `COMMAND_SUGGEST_PROPS_KEY` (2),
    ///    `COMMAND_SUGGEST_VERSION` (2), `command_suggest_props` (2), `PropsGateProof` (3), and
    ///    envelope key string literals (1) are pinned, and it contains **zero** `impl ... for`
    ///    trait implementations (which could expose an assembler without a `pub` keyword);
    /// 4. `ValidatedSuggestion` keeps every struct field private (zero `pub` tokens inside its
    ///    struct definition), is constructed only once in `momo-agent/src/card_suggest.rs` (zero
    ///    `Self { ... }` literals), has its derives pinned to `[Debug, Clone, PartialEq, Eq]` with
    ///    no other outer attributes (catching `Default`, `Deserialize`, or `cfg_attr` derives),
    ///    and only `validate_suggestion` / `validate_suggestion_among` return `Self` or
    ///    `ValidatedSuggestion`.
    #[test]
    fn every_wallpaper_capable_suggestion_door_routes_through_the_shared_tx_gate() {
        #[derive(Debug, Clone, PartialEq, Eq)]
        enum Tok {
            Ident(String),
            Str(String),
            Punct(char),
        }

        /// Read a Rust `"..."` (`allow_unicode = true`) or `b"..."` (`allow_unicode = false`)
        /// literal starting immediately after the opening `"`, decoding `\n`/`\r`/`\t`/`\0`/
        /// `\\`/`\"`/`\'`, line continuations (`\` + newline + whitespace), `\xHH`, and
        /// `\u{H...}` (with optional `_` separators).
        fn read_escaped_string(
            src: &str,
            bytes: &[u8],
            i: &mut usize,
            allow_unicode: bool,
        ) -> String {
            let mut content = String::new();
            while *i < bytes.len() {
                if bytes[*i] == b'\\' {
                    match bytes.get(*i + 1) {
                        Some(&b'n') => {
                            content.push('\n');
                            *i += 2;
                        }
                        Some(&b'r') => {
                            content.push('\r');
                            *i += 2;
                        }
                        Some(&b't') => {
                            content.push('\t');
                            *i += 2;
                        }
                        Some(&b'0') => {
                            content.push('\0');
                            *i += 2;
                        }
                        Some(&b'\\') => {
                            content.push('\\');
                            *i += 2;
                        }
                        Some(&b'"') => {
                            content.push('"');
                            *i += 2;
                        }
                        Some(&b'\'') => {
                            content.push('\'');
                            *i += 2;
                        }
                        Some(&b'\n') => {
                            *i += 2;
                            while *i < bytes.len()
                                && matches!(bytes[*i], b' ' | b'\t' | b'\n' | b'\r')
                            {
                                *i += 1;
                            }
                        }
                        Some(&b'\r') if bytes.get(*i + 2) == Some(&b'\n') => {
                            *i += 3;
                            while *i < bytes.len()
                                && matches!(bytes[*i], b' ' | b'\t' | b'\n' | b'\r')
                            {
                                *i += 1;
                            }
                        }
                        Some(&b'x') => {
                            if let Some(hex) = src.get(*i + 2..*i + 4) {
                                if let Ok(byte) = u8::from_str_radix(hex, 16) {
                                    content.push(byte as char);
                                    *i += 4;
                                    continue;
                                }
                            }
                            content.push('x');
                            *i += 2;
                        }
                        Some(&b'u') if allow_unicode && bytes.get(*i + 2) == Some(&b'{') => {
                            let start = *i + 3;
                            if let Some(rel_end) = bytes[start..].iter().position(|&b| b == b'}') {
                                let end = start + rel_end;
                                let hex: String =
                                    src[start..end].chars().filter(|c| *c != '_').collect();
                                if !hex.is_empty() && hex.len() <= 6 {
                                    if let Some(ch) =
                                        u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32)
                                    {
                                        content.push(ch);
                                        *i = end + 1;
                                        continue;
                                    }
                                }
                            }
                            content.push('u');
                            *i += 2;
                        }
                        Some(&other) => {
                            content.push(other as char);
                            *i += 2;
                        }
                        None => {
                            *i += 1;
                        }
                    }
                } else if bytes[*i] == b'"' {
                    *i += 1;
                    break;
                } else if allow_unicode {
                    let ch = src[*i..].chars().next().unwrap();
                    content.push(ch);
                    *i += ch.len_utf8();
                } else {
                    content.push(bytes[*i] as char);
                    *i += 1;
                }
            }
            content
        }

        fn tokenize_rust(src: &str) -> Vec<Tok> {
            let bytes = src.as_bytes();
            let mut out = Vec::new();
            let mut i = 0;
            while i < bytes.len() {
                match bytes[i] {
                    b' ' | b'\t' | b'\r' | b'\n' => i += 1,
                    // Line comment.
                    b'/' if bytes.get(i + 1) == Some(&b'/') => {
                        i += 2;
                        while i < bytes.len() && bytes[i] != b'\n' {
                            i += 1;
                        }
                    }
                    // Nested block comment.
                    b'/' if bytes.get(i + 1) == Some(&b'*') => {
                        i += 2;
                        let mut depth = 1usize;
                        while i < bytes.len() && depth > 0 {
                            if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                                depth += 1;
                                i += 2;
                            } else if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                                depth -= 1;
                                i += 2;
                            } else {
                                i += 1;
                            }
                        }
                    }
                    // Raw string (`r"..."`, `r#"..."#`) or raw byte string (`br"..."`, `br#"..."#`)
                    // or raw identifier (`r#ident`).
                    b'r' | b'b'
                        if {
                            let mut j = i;
                            if bytes[j] == b'b' {
                                j += 1;
                            }
                            if bytes.get(j) == Some(&b'r') {
                                j += 1;
                                let start_hashes = j;
                                while bytes.get(j) == Some(&b'#') {
                                    j += 1;
                                }
                                bytes.get(j) == Some(&b'"')
                                    || (bytes[i] == b'r'
                                        && j == start_hashes + 1
                                        && bytes
                                            .get(j)
                                            .is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_'))
                            } else {
                                bytes[i] == b'b' && bytes.get(j) == Some(&b'"')
                            }
                        } =>
                    {
                        if bytes[i] == b'b' && bytes.get(i + 1) == Some(&b'"') {
                            // Byte string `b"..."`.
                            i += 2;
                            out.push(Tok::Str(read_escaped_string(src, bytes, &mut i, false)));
                        } else {
                            let is_byte = bytes[i] == b'b';
                            let mut j = if is_byte { i + 2 } else { i + 1 };
                            let mut hashes = 0usize;
                            while bytes.get(j) == Some(&b'#') {
                                hashes += 1;
                                j += 1;
                            }
                            if bytes.get(j) == Some(&b'"') {
                                // Raw string literal.
                                j += 1;
                                let content_start = j;
                                let mut content_end = bytes.len();
                                while j < bytes.len() {
                                    if bytes[j] == b'"' {
                                        let mut matched = 0usize;
                                        while matched < hashes
                                            && bytes.get(j + 1 + matched) == Some(&b'#')
                                        {
                                            matched += 1;
                                        }
                                        if matched == hashes {
                                            content_end = j;
                                            j += 1 + hashes;
                                            break;
                                        }
                                    }
                                    j += 1;
                                }
                                out.push(Tok::Str(src[content_start..content_end].to_string()));
                                i = j;
                            } else {
                                // Raw identifier `r#ident`.
                                let start = j;
                                while j < bytes.len()
                                    && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_')
                                {
                                    j += 1;
                                }
                                out.push(Tok::Ident(src[start..j].to_string()));
                                i = j;
                            }
                        }
                    }
                    // Byte char literal `b'...'`.
                    b'b' if bytes.get(i + 1) == Some(&b'\'') => {
                        i += 2;
                        if bytes.get(i) == Some(&b'\\') {
                            i += 2;
                        }
                        while i < bytes.len() && bytes[i] != b'\'' {
                            i += 1;
                        }
                        if i < bytes.len() {
                            i += 1;
                        }
                    }
                    // Regular string literal `"..."`.
                    b'"' => {
                        i += 1;
                        out.push(Tok::Str(read_escaped_string(src, bytes, &mut i, true)));
                    }
                    // Char literal `'a'` / `'\n'` / `'\''` vs lifetime `'a`.
                    b'\'' => {
                        if bytes.get(i + 1) == Some(&b'\\') {
                            i = (i + 3).min(bytes.len());
                            while i < bytes.len() && bytes[i] != b'\'' {
                                i += 1;
                            }
                            if i < bytes.len() {
                                i += 1;
                            }
                        } else {
                            let mut chars = src[i + 1..].char_indices();
                            if let (Some((_, _)), Some((after_ch, '\''))) =
                                (chars.next(), chars.next())
                            {
                                i = i + 1 + after_ch + 1;
                            } else {
                                // Lifetime `'ident` — skip quote + ident so it isn't mistaken for an ident.
                                i += 1;
                                while i < bytes.len()
                                    && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_')
                                {
                                    i += 1;
                                }
                            }
                        }
                    }
                    c if c.is_ascii_alphabetic() || c == b'_' => {
                        let start = i;
                        while i < bytes.len()
                            && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_')
                        {
                            i += 1;
                        }
                        out.push(Tok::Ident(src[start..i].to_string()));
                    }
                    c => {
                        let ch = src[i..].chars().next().unwrap();
                        if !c.is_ascii_digit() {
                            out.push(Tok::Punct(ch));
                        }
                        i += ch.len_utf8();
                    }
                }
            }
            out
        }

        fn skip_balanced(tokens: &[Tok], mut idx: usize, open: char, close: char) -> usize {
            if tokens.get(idx) != Some(&Tok::Punct(open)) {
                return idx;
            }
            let mut depth = 0usize;
            while idx < tokens.len() {
                if tokens[idx] == Tok::Punct(open) {
                    depth += 1;
                } else if tokens[idx] == Tok::Punct(close) {
                    depth -= 1;
                    if depth == 0 {
                        return idx + 1;
                    }
                }
                idx += 1;
            }
            idx
        }

        fn production_tokens(src: &str) -> Vec<Tok> {
            let tokens = tokenize_rust(src);
            let mut out = Vec::with_capacity(tokens.len());
            let mut i = 0;
            while i < tokens.len() {
                // Skip any item annotated with `#[cfg(test)]`.
                if tokens.get(i) == Some(&Tok::Punct('#'))
                    && tokens.get(i + 1) == Some(&Tok::Punct('['))
                    && tokens.get(i + 2) == Some(&Tok::Ident("cfg".into()))
                    && tokens.get(i + 3) == Some(&Tok::Punct('('))
                    && tokens.get(i + 4) == Some(&Tok::Ident("test".into()))
                    && tokens.get(i + 5) == Some(&Tok::Punct(')'))
                    && tokens.get(i + 6) == Some(&Tok::Punct(']'))
                {
                    i += 7;
                    // Skip any chained outer attributes on the same `#[cfg(test)]` item.
                    while tokens.get(i) == Some(&Tok::Punct('#'))
                        && tokens.get(i + 1) == Some(&Tok::Punct('['))
                    {
                        i = skip_balanced(&tokens, i + 1, '[', ']');
                    }
                    // Skip through the annotated item's body `{ ... }` or terminating `;`.
                    while i < tokens.len() {
                        match tokens[i] {
                            Tok::Punct('{') => {
                                i = skip_balanced(&tokens, i, '{', '}');
                                break;
                            }
                            Tok::Punct(';') => {
                                i += 1;
                                break;
                            }
                            _ => i += 1,
                        }
                    }
                    continue;
                }
                out.push(tokens[i].clone());
                i += 1;
            }
            out
        }

        fn has_ident(tokens: &[Tok], target: &str) -> bool {
            tokens
                .iter()
                .any(|tok| matches!(tok, Tok::Ident(id) if id == target))
        }

        fn count_ident(tokens: &[Tok], target: &str) -> usize {
            tokens
                .iter()
                .filter(|tok| matches!(tok, Tok::Ident(id) if id == target))
                .count()
        }

        fn string_looks_like_envelope_key(s: &str) -> bool {
            s.contains("momo.command_suggest")
                || s == "command_suggest"
                || s.ends_with(".command_suggest")
        }

        /// Collect every `pub` / `pub(...)` item declaration in `tokens` as `(kind, name)`.
        fn visible_items(tokens: &[Tok]) -> Vec<(String, String)> {
            let mut items = Vec::new();
            let mut i = 0;
            while i < tokens.len() {
                if tokens[i] == Tok::Ident("pub".into()) {
                    let mut j = i + 1;
                    if tokens.get(j) == Some(&Tok::Punct('(')) {
                        j = skip_balanced(tokens, j, '(', ')');
                    }
                    // Skip optional item qualifiers (`default`, `const`, `async`, `unsafe`, `extern "..."`).
                    loop {
                        match tokens.get(j) {
                            Some(Tok::Ident(q))
                                if matches!(q.as_str(), "default" | "async" | "unsafe") =>
                            {
                                j += 1;
                            }
                            Some(Tok::Ident(q)) if q == "const" => {
                                // `pub const fn ...` vs `pub const NAME: ...`
                                if matches!(
                                    tokens.get(j + 1),
                                    Some(Tok::Ident(next))
                                        if matches!(next.as_str(), "fn" | "unsafe" | "extern")
                                ) {
                                    j += 1;
                                } else {
                                    break;
                                }
                            }
                            Some(Tok::Ident(q)) if q == "extern" => {
                                j += 1;
                                if matches!(tokens.get(j), Some(Tok::Str(_))) {
                                    j += 1;
                                }
                            }
                            _ => break,
                        }
                    }
                    let kind = match tokens.get(j) {
                        Some(Tok::Ident(k)) => k.clone(),
                        _ => "<unknown>".to_string(),
                    };
                    let name = match tokens.get(j + 1) {
                        Some(Tok::Ident(n)) => n.clone(),
                        _ => "<anonymous>".to_string(),
                    };
                    items.push((kind, name));
                }
                i += 1;
            }
            items
        }

        /// Return `true` when `tokens[for_idx]` (`for`) starts a higher-ranked lifetime binder
        /// `for<'a, ...>` (lifetimes are stripped by `tokenize_rust`, leaving only `,` inside `<...>`).
        fn is_hrtb_for(tokens: &[Tok], for_idx: usize) -> bool {
            if tokens.get(for_idx + 1) != Some(&Tok::Punct('<')) {
                return false;
            }
            let mut k = for_idx + 2;
            while let Some(tok) = tokens.get(k) {
                match tok {
                    Tok::Punct('>') => return true,
                    Tok::Punct(',') => k += 1,
                    _ => return false,
                }
            }
            false
        }

        /// Count `impl ... for` trait implementations in `tokens` (#6613).
        fn count_trait_impls(tokens: &[Tok]) -> usize {
            let mut count = 0usize;
            let mut i = 0;
            while i < tokens.len() {
                if tokens[i] == Tok::Ident("impl".into()) {
                    let mut j = i + 1;
                    let mut angle_depth = 0usize;
                    while j < tokens.len() {
                        match &tokens[j] {
                            Tok::Punct('(') => j = skip_balanced(tokens, j, '(', ')'),
                            Tok::Punct('[') => j = skip_balanced(tokens, j, '[', ']'),
                            Tok::Punct('<') => {
                                angle_depth += 1;
                                j += 1;
                            }
                            Tok::Punct('>')
                                if angle_depth > 0
                                    && !matches!(
                                        tokens.get(j.wrapping_sub(1)),
                                        Some(Tok::Punct('-' | '='))
                                    ) =>
                            {
                                angle_depth -= 1;
                                j += 1;
                            }
                            Tok::Punct('{')
                            | Tok::Punct(';')
                            | Tok::Punct('=')
                            | Tok::Punct(')')
                            | Tok::Punct(',')
                                if angle_depth == 0 =>
                            {
                                break;
                            }
                            Tok::Ident(id) if angle_depth == 0 && id == "where" => {
                                break;
                            }
                            Tok::Ident(id)
                                if angle_depth == 0 && id == "for" && !is_hrtb_for(tokens, j) =>
                            {
                                count += 1;
                                break;
                            }
                            _ => j += 1,
                        }
                    }
                }
                i += 1;
            }
            count
        }

        /// Collect every `fn <name>` whose return type mentions `Self` or `ValidatedSuggestion` (#6613).
        fn functions_returning_validated_or_self(tokens: &[Tok]) -> Vec<String> {
            let mut out = Vec::new();
            let mut i = 0;
            while i < tokens.len() {
                if tokens[i] == Tok::Ident("fn".into()) {
                    let Some(Tok::Ident(name)) = tokens.get(i + 1) else {
                        i += 1;
                        continue;
                    };
                    let mut j = i + 2;
                    if tokens.get(j) == Some(&Tok::Punct('<')) {
                        let mut angle = 0usize;
                        while j < tokens.len() {
                            match tokens[j] {
                                Tok::Punct('(') => {
                                    j = skip_balanced(tokens, j, '(', ')');
                                    continue;
                                }
                                Tok::Punct('[') => {
                                    j = skip_balanced(tokens, j, '[', ']');
                                    continue;
                                }
                                Tok::Punct('<') => angle += 1,
                                Tok::Punct('>')
                                    if !matches!(
                                        tokens.get(j.wrapping_sub(1)),
                                        Some(Tok::Punct('-' | '='))
                                    ) =>
                                {
                                    angle -= 1;
                                    if angle == 0 {
                                        j += 1;
                                        break;
                                    }
                                }
                                _ => {}
                            }
                            j += 1;
                        }
                    }
                    if tokens.get(j) != Some(&Tok::Punct('(')) {
                        i += 1;
                        continue;
                    }
                    j = skip_balanced(tokens, j, '(', ')');
                    if tokens.get(j) == Some(&Tok::Punct('-'))
                        && tokens.get(j + 1) == Some(&Tok::Punct('>'))
                    {
                        let ret_start = j + 2;
                        let mut k = ret_start;
                        let mut angle = 0usize;
                        while k < tokens.len() {
                            match &tokens[k] {
                                Tok::Punct('(') => k = skip_balanced(tokens, k, '(', ')'),
                                Tok::Punct('[') => k = skip_balanced(tokens, k, '[', ']'),
                                Tok::Punct('<') => {
                                    angle += 1;
                                    k += 1;
                                }
                                Tok::Punct('>')
                                    if angle > 0
                                        && !matches!(
                                            tokens.get(k.wrapping_sub(1)),
                                            Some(Tok::Punct('-' | '='))
                                        ) =>
                                {
                                    angle -= 1;
                                    k += 1;
                                }
                                Tok::Punct('{') | Tok::Punct(';') if angle == 0 => break,
                                Tok::Ident(id) if angle == 0 && id == "where" => break,
                                _ => k += 1,
                            }
                        }
                        let ret_tokens = &tokens[ret_start..k];
                        if has_ident(ret_tokens, "ValidatedSuggestion")
                            || has_ident(ret_tokens, "Self")
                        {
                            out.push(name.clone());
                        }
                    }
                }
                i += 1;
            }
            out
        }

        /// Collect every `#[derive(...)]` trait path and any non-derive outer attribute attached to
        /// the `struct` at `struct_pos` (#6613).
        fn struct_outer_attributes(
            tokens: &[Tok],
            struct_pos: usize,
        ) -> (Vec<String>, Vec<String>) {
            let mut item_start = struct_pos;
            if item_start > 0 && tokens[item_start - 1] == Tok::Punct(')') {
                let mut depth = 0usize;
                let mut k = item_start;
                while k > 0 {
                    k -= 1;
                    match tokens[k] {
                        Tok::Punct(')') => depth += 1,
                        Tok::Punct('(') => {
                            depth -= 1;
                            if depth == 0 {
                                if k > 0 && tokens[k - 1] == Tok::Ident("pub".into()) {
                                    item_start = k - 1;
                                }
                                break;
                            }
                        }
                        _ => {}
                    }
                }
            } else if item_start > 0 && tokens[item_start - 1] == Tok::Ident("pub".into()) {
                item_start -= 1;
            }

            let mut attrs: Vec<&[Tok]> = Vec::new();
            while item_start > 0 && tokens[item_start - 1] == Tok::Punct(']') {
                let close = item_start - 1;
                let mut depth = 0usize;
                let mut open = None;
                let mut k = close + 1;
                while k > 0 {
                    k -= 1;
                    match tokens[k] {
                        Tok::Punct(']') => depth += 1,
                        Tok::Punct('[') => {
                            depth -= 1;
                            if depth == 0 {
                                open = Some(k);
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                let Some(open) = open else {
                    break;
                };
                if open > 0 && tokens[open - 1] == Tok::Punct('#') {
                    attrs.push(&tokens[open + 1..close]);
                    item_start = open - 1;
                } else {
                    break;
                }
            }
            attrs.reverse();

            let mut derives = Vec::new();
            let mut other_attrs = Vec::new();
            for attr in attrs {
                if attr.first() == Some(&Tok::Ident("derive".into()))
                    && attr.get(1) == Some(&Tok::Punct('('))
                    && attr.last() == Some(&Tok::Punct(')'))
                {
                    let inner = &attr[2..attr.len() - 1];
                    for group in inner.split(|tok| *tok == Tok::Punct(',')) {
                        if group.is_empty() {
                            continue;
                        }
                        let mut path = String::new();
                        for tok in group {
                            match tok {
                                Tok::Ident(id) => path.push_str(id),
                                Tok::Punct(ch) => path.push(*ch),
                                Tok::Str(s) => path.push_str(s),
                            }
                        }
                        if !path.is_empty() {
                            derives.push(path);
                        }
                    }
                } else {
                    let head = match attr.first() {
                        Some(Tok::Ident(id)) => id.clone(),
                        _ => "<unknown>".to_string(),
                    };
                    other_attrs.push(head);
                }
            }
            (derives, other_attrs)
        }

        fn check_sources(files: &[(String, String)]) -> Vec<String> {
            const GATE_FILE: &str = "crates/momo-workspace-actions/src/card_suggest.rs";
            const VALIDATED_FILE: &str = "crates/momo-agent/src/card_suggest.rs";
            let provenance_owners = [
                "crates/momo-messaging/src/agent_avatar.rs",
                "crates/momo-messaging/src/lib.rs",
                GATE_FILE,
            ];
            let mut violations = Vec::new();
            for (rel, text) in files {
                let tokens = production_tokens(text);
                if has_ident(&tokens, "wallpaper_attachment_allowed_in_tx")
                    && !provenance_owners.contains(&rel.as_str())
                {
                    violations.push(format!(
                        "{rel}: references wallpaper_attachment_allowed_in_tx outside the shared tx gate"
                    ));
                }
                if rel.as_str() == GATE_FILE {
                    // #6570: never blanket-exempt the key-owning file — its ONLY visible
                    // (`pub` / `pub(...)`) item must be `command_suggest_props_in_tx`.
                    let exports = visible_items(&tokens);
                    let expected =
                        vec![("fn".to_string(), "command_suggest_props_in_tx".to_string())];
                    if exports != expected {
                        violations.push(format!(
                            "{rel}: unexpected public items in props gate file: {exports:?} (expected only {expected:?})"
                        ));
                    }
                    if count_ident(&tokens, "command_suggest_props") != 2 {
                        violations.push(format!(
                            "{rel}: command_suggest_props must appear only as its private definition and single call inside command_suggest_props_in_tx"
                        ));
                    }
                    if count_ident(&tokens, "PropsGateProof") != 3 {
                        violations.push(format!(
                            "{rel}: PropsGateProof must appear only in its definition, parameter, and single construction inside command_suggest_props_in_tx"
                        ));
                    }
                    // #6613 (Acceptance 1): pin envelope constant counts and forbid trait impls
                    // (`impl ... for`), which expose methods without a `pub` keyword.
                    let key_const_count = count_ident(&tokens, "COMMAND_SUGGEST_PROPS_KEY");
                    if key_const_count != 2 {
                        violations.push(format!(
                            "{rel}: COMMAND_SUGGEST_PROPS_KEY must appear exactly twice (definition + command_suggest_props, found {key_const_count})"
                        ));
                    }
                    let version_const_count = count_ident(&tokens, "COMMAND_SUGGEST_VERSION");
                    if version_const_count != 2 {
                        violations.push(format!(
                            "{rel}: COMMAND_SUGGEST_VERSION must appear exactly twice (definition + command_suggest_props, found {version_const_count})"
                        ));
                    }
                    let trait_impls = count_trait_impls(&tokens);
                    if trait_impls != 0 {
                        violations.push(format!(
                            "{rel}: props gate file must contain zero `impl ... for` trait implementations (found {trait_impls})"
                        ));
                    }
                    let key_literals = tokens
                        .iter()
                        .filter(
                            |tok| matches!(tok, Tok::Str(s) if string_looks_like_envelope_key(s)),
                        )
                        .count();
                    if key_literals != 1 {
                        violations.push(format!(
                            "{rel}: envelope key string literal must appear exactly once (found {key_literals})"
                        ));
                    }
                    if !has_ident(&tokens, "wallpaper_attachment_id")
                        || !has_ident(&tokens, "wallpaper_attachment_allowed_in_tx")
                    {
                        violations.push(format!(
                            "{rel}: shared tx gate must check wallpaper attachment provenance"
                        ));
                    }
                    continue;
                }

                // Every other production file — including `momo-agent/src/card_suggest.rs` and
                // `momo-agent/src/lib.rs` — must not touch the raw props assembler, proof token,
                // envelope constants, or envelope key string literals.
                for forbidden_ident in [
                    "command_suggest_props",
                    "PropsGateProof",
                    "COMMAND_SUGGEST_PROPS_KEY",
                    "COMMAND_SUGGEST_VERSION",
                ] {
                    if has_ident(&tokens, forbidden_ident) {
                        violations.push(format!(
                            "{rel}: references {forbidden_ident} outside the shared tx gate"
                        ));
                    }
                }
                if tokens
                    .iter()
                    .any(|tok| matches!(tok, Tok::Str(s) if string_looks_like_envelope_key(s)))
                {
                    violations.push(format!(
                        "{rel}: hand-builds momo.command_suggest envelope key outside the shared tx gate"
                    ));
                }

                // #6570: `ValidatedSuggestion` must keep every field private and be constructed
                // only inside `validate_suggestion_among`.
                if rel.as_str() == VALIDATED_FILE {
                    let struct_pos = tokens.windows(2).position(|w| {
                        w[0] == Tok::Ident("struct".into())
                            && w[1] == Tok::Ident("ValidatedSuggestion".into())
                    });
                    match struct_pos {
                        None => violations.push(format!(
                            "{rel}: missing struct ValidatedSuggestion definition"
                        )),
                        Some(pos) => {
                            if let Some(open) = tokens[pos..]
                                .iter()
                                .position(|t| *t == Tok::Punct('{'))
                                .map(|off| pos + off)
                            {
                                let close = skip_balanced(&tokens, open, '{', '}');
                                let body = &tokens[open..close];
                                if has_ident(body, "pub") {
                                    violations.push(format!(
                                        "{rel}: ValidatedSuggestion must not have any pub fields"
                                    ));
                                }
                            } else {
                                violations.push(format!(
                                    "{rel}: ValidatedSuggestion body braces not found"
                                ));
                            }
                            // #6613 (Acceptance 2): pin the derive list on `ValidatedSuggestion`
                            // so `Default`, `Deserialize`, or `cfg_attr` derives cannot mint an
                            // unvalidated value.
                            let (derives, other_attrs) = struct_outer_attributes(&tokens, pos);
                            let expected_derives = vec![
                                "Debug".to_string(),
                                "Clone".to_string(),
                                "PartialEq".to_string(),
                                "Eq".to_string(),
                            ];
                            if derives != expected_derives {
                                violations.push(format!(
                                    "{rel}: unexpected derive list on ValidatedSuggestion: {derives:?} (expected {expected_derives:?})"
                                ));
                            }
                            if !other_attrs.is_empty() {
                                violations.push(format!(
                                    "{rel}: unexpected non-derive attributes on ValidatedSuggestion: {other_attrs:?}"
                                ));
                            }
                        }
                    }
                    let literal_constructions = tokens
                        .windows(2)
                        .enumerate()
                        .filter(|(idx, w)| {
                            w[0] == Tok::Ident("ValidatedSuggestion".into())
                                && w[1] == Tok::Punct('{')
                                && !matches!(
                                    tokens.get(idx.wrapping_sub(1)),
                                    Some(Tok::Ident(prev))
                                        if matches!(prev.as_str(), "struct" | "impl")
                                )
                        })
                        .count();
                    if literal_constructions != 1 {
                        violations.push(format!(
                            "{rel}: ValidatedSuggestion must be constructed in exactly one place (found {literal_constructions})"
                        ));
                    }
                    let self_literal_constructions = tokens
                        .windows(2)
                        .filter(|w| w[0] == Tok::Ident("Self".into()) && w[1] == Tok::Punct('{'))
                        .count();
                    if self_literal_constructions != 0 {
                        violations.push(format!(
                            "{rel}: unexpected `Self {{ ... }}` construction in ValidatedSuggestion file (found {self_literal_constructions})"
                        ));
                    }
                    // #6613 (Acceptance 2): only the two validation entry points may return
                    // `ValidatedSuggestion` or `Self` in this file.
                    let ctors = functions_returning_validated_or_self(&tokens);
                    let expected_ctors = vec![
                        "validate_suggestion".to_string(),
                        "validate_suggestion_among".to_string(),
                    ];
                    if ctors != expected_ctors {
                        violations.push(format!(
                            "{rel}: unexpected functions returning ValidatedSuggestion/Self: {ctors:?} (expected {expected_ctors:?})"
                        ));
                    }
                }
            }
            violations
        }

        fn walk_rs(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            let Ok(entries) = std::fs::read_dir(dir) else {
                return;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk_rs(&path, out);
                } else if path.extension().is_some_and(|ext| ext == "rs") {
                    out.push(path);
                }
            }
        }

        let root = std::path::PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."));
        let mut files = Vec::new();
        for group in ["bins", "crates"] {
            for krate in std::fs::read_dir(root.join(group))
                .expect("server-rust group")
                .flatten()
            {
                let mut rs_files = Vec::new();
                walk_rs(&krate.path().join("src"), &mut rs_files);
                for path in rs_files {
                    let rel = path
                        .strip_prefix(&root)
                        .expect("under server-rust")
                        .to_string_lossy()
                        .replace('\\', "/");
                    let text = std::fs::read_to_string(&path).expect("read rs file");
                    files.push((rel, text));
                }
            }
        }
        assert!(
            files.len() >= 20,
            "scanner must read real server-rust sources"
        );

        let violations = check_sources(&files);
        assert!(
            violations.is_empty(),
            "suggestion doors must use command_suggest_props_in_tx:\n{}",
            violations.join("\n")
        );

        // Every existing door (hosted, worker, team AI helper) routes through the shared tx gate.
        for door_rel in [
            "bins/momo-server/src/routes/agent_port_tools.rs",
            "bins/momo-agent-worker/src/tool_exec.rs",
            "bins/momo-agent-worker/src/team_ai.rs",
        ] {
            let door_tokens = files
                .iter()
                .find(|(rel, _)| rel == door_rel)
                .map(|(_, text)| production_tokens(text))
                .unwrap_or_else(|| panic!("{door_rel} exists"));
            assert!(
                has_ident(&door_tokens, "command_suggest_props_in_tx"),
                "{door_rel} must call command_suggest_props_in_tx"
            );
        }

        // Self-sabotage proofs (#6543, #6570): every bypass mutation must turn the scanner red.
        let mut with_new_door = files.clone();
        with_new_door.push((
            "bins/momo-server/src/routes/new_suggest_door.rs".to_string(),
            "pub fn suggest() { let _ = command_suggest_props(&s, r); }".to_string(),
        ));
        assert!(
            !check_sources(&with_new_door).is_empty(),
            "a new door calling command_suggest_props directly must be caught"
        );

        let mut with_aliased_import = files.clone();
        with_aliased_import.push((
            "bins/momo-server/src/routes/aliased_door.rs".to_string(),
            "use momo_agent::card_suggest::command_suggest_props as build; pub fn suggest() { let _ = build(&s, r); }".to_string(),
        ));
        assert!(
            !check_sources(&with_aliased_import).is_empty(),
            "importing command_suggest_props under an alias must be caught"
        );

        for (label, snippet) in [
            (
                "plain string literal",
                "pub fn suggest() { let _ = serde_json::json!({\"momo.command_suggest\": {}}); }",
            ),
            (
                "raw string literal",
                "pub fn suggest() { let _ = serde_json::json!({r#\"momo.command_suggest\"#: {}}); }",
            ),
            (
                "split concat literal",
                "pub fn suggest() { let _ = concat!(\"momo.\", \"command_suggest\"); }",
            ),
            (
                "unicode-escaped key literal",
                "pub fn suggest() { let _ = serde_json::json!({\"\\u{6d}omo.command_suggest\": {}}); }",
            ),
            (
                "underscore unicode-escaped key literal",
                "pub fn suggest() { let _ = \"\\u{00_6d}omo.\\u{63}ommand_suggest\"; }",
            ),
            (
                "hex-escaped key literal",
                "pub fn suggest() { let _ = serde_json::json!({\"\\x6domo.command_suggest\": {}}); }",
            ),
            (
                "hex-escaped byte string key literal",
                "pub fn suggest() { let _ = b\"\\x6domo.\\x63ommand_suggest\"; }",
            ),
            (
                "line-continuation escaped key literal",
                "pub fn suggest() { let _ = \"momo.\\\n    command_suggest\"; }",
            ),
            (
                "split escaped concat fragment",
                "pub fn suggest() { let _ = concat!(\"momo.\", \"\\x63ommand_\\u{73}uggest\"); }",
            ),
            (
                "imported key constant",
                "use momo_workspace_actions::card_suggest::COMMAND_SUGGEST_PROPS_KEY as K; pub fn suggest() { let _ = K; }",
            ),
            (
                "imported version constant",
                "use momo_workspace_actions::card_suggest::COMMAND_SUGGEST_VERSION as V; pub fn suggest() { let _ = V; }",
            ),
        ] {
            let mut mutated = files.clone();
            mutated.push((
                "bins/momo-agent-worker/src/raw_key_door.rs".to_string(),
                snippet.to_string(),
            ));
            assert!(
                !check_sources(&mutated).is_empty(),
                "hand-assembling envelope ({label}) outside the shared tx gate must be caught"
            );
        }

        // #6570: `momo-agent/src/card_suggest.rs` is no longer exempt from envelope-key checks.
        let mut with_agent_crate_key = files.clone();
        if let Some((_, text)) = with_agent_crate_key
            .iter_mut()
            .find(|(rel, _)| rel == "crates/momo-agent/src/card_suggest.rs")
        {
            text.push_str(
                "\npub fn sneaky_envelope() -> &'static str { \"momo.command_suggest\" }\n",
            );
        }
        assert!(
            !check_sources(&with_agent_crate_key).is_empty(),
            "hand-assembling envelope key inside momo-agent must be caught"
        );

        // #6570 (Acceptance 3): adding a differently named public (or pub(crate)) props assembler
        // or widening envelope constants inside the key-owning file itself must be caught.
        for (label, extra_item) in [
            (
                "second pub assembler function",
                "\npub fn quick_suggest_props(s: &ValidatedSuggestion, m: Uuid) -> Value { command_suggest_props(s, m, PropsGateProof(())) }\n",
            ),
            (
                "pub(crate) assembler function",
                "\npub(crate) fn internal_suggest_props(s: &ValidatedSuggestion, m: Uuid) -> Value { json!({ COMMAND_SUGGEST_PROPS_KEY: { \"v\": COMMAND_SUGGEST_VERSION } }) }\n",
            ),
            (
                "re-opened pub key constant",
                "\npub const LEAKED_KEY: &str = \"x\";\n",
            ),
        ] {
            let mut mutated = files.clone();
            if let Some((_, text)) = mutated
                .iter_mut()
                .find(|(rel, _)| rel == "crates/momo-workspace-actions/src/card_suggest.rs")
            {
                text.push_str(extra_item);
            }
            assert!(
                !check_sources(&mutated).is_empty(),
                "adding {label} in the key-owning file must be caught"
            );
        }

        // #6570 (Acceptance 1): widening the actual envelope key or version constant to `pub`
        // inside the key-owning file must be caught.
        for (const_decl, pub_decl) in [
            (
                "const COMMAND_SUGGEST_PROPS_KEY:",
                "pub const COMMAND_SUGGEST_PROPS_KEY:",
            ),
            (
                "const COMMAND_SUGGEST_VERSION:",
                "pub const COMMAND_SUGGEST_VERSION:",
            ),
        ] {
            let mut mutated = files.clone();
            if let Some((_, text)) = mutated
                .iter_mut()
                .find(|(rel, _)| rel == "crates/momo-workspace-actions/src/card_suggest.rs")
            {
                let replaced = text.replacen(const_decl, pub_decl, 1);
                assert_ne!(replaced, *text, "mutation must modify {const_decl}");
                *text = replaced;
            }
            assert!(
                !check_sources(&mutated).is_empty(),
                "widening {const_decl} to pub must be caught"
            );
        }

        // #6613 (Acceptance 1 & 4): non-`pub` bypasses inside the key-owning file — trait impls
        // (`impl ... for`) and extra uses of the envelope key/version constants — must be caught
        // individually even without any `pub` token.
        for (label, extra_item, expected_reason) in [
            (
                "trait impl assembling props without pub",
                "\nimpl From<(&ValidatedSuggestion, Uuid)> for Value { fn from((s, m): (&ValidatedSuggestion, Uuid)) -> Value { command_suggest_props(s, m, PropsGateProof(())) } }\n",
                "impl ... for",
            ),
            (
                "isolated trait impl without touching constants or assembler",
                "\nstruct Bypass; impl From<Bypass> for Value { fn from(_: Bypass) -> Value { Value::Null } }\n",
                "impl ... for",
            ),
            (
                "extra private reference to COMMAND_SUGGEST_PROPS_KEY",
                "\nfn leak_key() -> &'static str { COMMAND_SUGGEST_PROPS_KEY }\n",
                "COMMAND_SUGGEST_PROPS_KEY",
            ),
            (
                "extra private reference to COMMAND_SUGGEST_VERSION",
                "\nfn leak_version() -> i64 { COMMAND_SUGGEST_VERSION }\n",
                "COMMAND_SUGGEST_VERSION",
            ),
        ] {
            let mut mutated = files.clone();
            if let Some((_, text)) = mutated
                .iter_mut()
                .find(|(rel, _)| rel == "crates/momo-workspace-actions/src/card_suggest.rs")
            {
                text.push_str(extra_item);
            }
            let found = check_sources(&mutated);
            assert!(
                found.iter().any(|v| v.contains(expected_reason)),
                "adding {label} in the key-owning file must be caught by {expected_reason} (got {found:?})"
            );
        }

        // #6570 (Acceptance 2): widening any field of `ValidatedSuggestion` to `pub` must be caught.
        let mut with_pub_field = files.clone();
        if let Some((_, text)) = with_pub_field
            .iter_mut()
            .find(|(rel, _)| rel == "crates/momo-agent/src/card_suggest.rs")
        {
            let replaced = text.replacen(
                "pub struct ValidatedSuggestion {\n    command_id:",
                "pub struct ValidatedSuggestion {\n    pub command_id:",
                1,
            );
            assert_ne!(replaced, *text, "mutation must modify ValidatedSuggestion");
            *text = replaced;
        }
        assert!(
            !check_sources(&with_pub_field).is_empty(),
            "making a ValidatedSuggestion field pub must be caught"
        );

        // #6613 (Acceptance 2 & 4): adding any constructor returning `Self` or
        // `ValidatedSuggestion` (inherent method, free function, or trait impl) must be caught.
        for (label, extra_item, expected_reason) in [
            (
                "inherent constructor returning Self",
                "\nimpl ValidatedSuggestion { pub fn from_raw(s: &ValidatedSuggestion) -> Self { s.clone() } }\n",
                "returning ValidatedSuggestion/Self",
            ),
            (
                "free constructor returning ValidatedSuggestion",
                "\npub fn forged_suggestion(s: &ValidatedSuggestion) -> ValidatedSuggestion { s.clone() }\n",
                "returning ValidatedSuggestion/Self",
            ),
            (
                "trait impl Default returning Self",
                "\nimpl Default for ValidatedSuggestion { fn default() -> Self { todo!() } }\n",
                "returning ValidatedSuggestion/Self",
            ),
            (
                "Self struct literal construction",
                "\nimpl ValidatedSuggestion { fn touch(&self) { let _ = Self { command_id: self.command_id, args: self.args.clone(), label: self.label, body: self.body.clone() }; } }\n",
                "Self { ... }",
            ),
        ] {
            let mut mutated = files.clone();
            if let Some((_, text)) = mutated
                .iter_mut()
                .find(|(rel, _)| rel == "crates/momo-agent/src/card_suggest.rs")
            {
                text.push_str(extra_item);
            }
            let found = check_sources(&mutated);
            assert!(
                found.iter().any(|v| v.contains(expected_reason)),
                "adding {label} in ValidatedSuggestion file must be caught by {expected_reason} (got {found:?})"
            );
        }

        // #6613 (Acceptance 2 & 4): adding `Default`, `Deserialize`, a second `#[derive(...)]`,
        // or a `#[cfg_attr(...)]` attribute on `ValidatedSuggestion` must be caught.
        for (label, replacement, expected_reason) in [
            (
                "Default derive",
                "#[derive(Debug, Clone, PartialEq, Eq, Default)]\npub struct ValidatedSuggestion {",
                "derive list on ValidatedSuggestion",
            ),
            (
                "Deserialize derive",
                "#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]\npub struct ValidatedSuggestion {",
                "derive list on ValidatedSuggestion",
            ),
            (
                "second serde::Deserialize derive attribute",
                "#[derive(serde::Deserialize)]\n#[derive(Debug, Clone, PartialEq, Eq)]\npub struct ValidatedSuggestion {",
                "derive list on ValidatedSuggestion",
            ),
            (
                "cfg_attr derive bypass",
                "#[cfg_attr(all(), derive(serde::Deserialize))]\n#[derive(Debug, Clone, PartialEq, Eq)]\npub struct ValidatedSuggestion {",
                "non-derive attributes on ValidatedSuggestion",
            ),
        ] {
            let mut mutated = files.clone();
            if let Some((_, text)) = mutated
                .iter_mut()
                .find(|(rel, _)| rel == "crates/momo-agent/src/card_suggest.rs")
            {
                let original =
                    "#[derive(Debug, Clone, PartialEq, Eq)]\npub struct ValidatedSuggestion {";
                let replaced = text.replacen(original, replacement, 1);
                assert_ne!(replaced, *text, "mutation must modify derive for {label}");
                *text = replaced;
            }
            let found = check_sources(&mutated);
            assert!(
                found.iter().any(|v| v.contains(expected_reason)),
                "adding {label} on ValidatedSuggestion must be caught by {expected_reason} (got {found:?})"
            );
        }

        let mut with_duplicate_check = files;
        with_duplicate_check.push((
            "bins/momo-agent-worker/src/duplicate_door.rs".to_string(),
            "use momo_messaging::wallpaper_attachment_allowed_in_tx as check_wall; pub async fn check() { let _ = check_wall(c, w, r, a, ch, id).await; }".to_string(),
        ));
        assert!(
            !check_sources(&with_duplicate_check).is_empty(),
            "a door importing wallpaper_attachment_allowed_in_tx (even aliased) must be caught"
        );
    }

    /// ADR-0218 G3.8: the names an `assembly_params_invalid` answer may carry
    /// (`momo_mcp::ASSEMBLE_PARAMS`, the adapter's closed list) and the assembler's own
    /// `Param::ALL` are one list in one order. A parameter the assembler can name and the list
    /// cannot would turn a wrong call into a nameless refusal, so the two are pinned together;
    /// and what the door says is exactly the names it was given, in that order, with no value.
    #[test]
    fn the_adapters_parameter_names_are_the_assemblers() {
        use momo_expressions::assemble::Param;
        assert_eq!(Param::ALL.map(Param::name), momo_mcp::ASSEMBLE_PARAMS);
        for param in Param::ALL {
            let ToolFailure::InvalidAssembleParams(named) = params_failure(&[param]) else {
                panic!("{param:?} is not named");
            };
            assert_eq!(named.names().collect::<Vec<_>>(), [param.name()]);
        }
        let everything = params_failure(&[Param::Size, Param::Presets, Param::FrameMs]);
        assert_eq!(
            everything.data(),
            Some(json!({
                "code": "assembly_params_invalid",
                "params": ["presets", "frameMs", "size"]
            })),
            "named once each, in the closed list's order"
        );
        assert_eq!(everything.wire(), (400, -32602, "invalid tool arguments"));
    }

    /// #4829 review round 1: an agent has one place to prepare an `expression.create` in. It is
    /// its own, another agent's is separate, and **dropping the guard gives it back** — the
    /// way a request that is cancelled mid-fetch gives it back — so a dropped connection cannot
    /// lock an agent out.
    #[test]
    fn an_agent_has_one_place_to_prepare_in_and_a_dropped_guard_gives_it_back() {
        let (one, other) = (Uuid::new_v4(), Uuid::new_v4());
        let place = Preparing::enter(one).expect("a free agent gets its place");
        // The refusal is asked on its own thread and under a clock: a refusal that took the
        // set's lock a second time would hang this test instead of failing it.
        let (answer, heard) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = answer.send(Preparing::enter(one).is_none());
        });
        assert_eq!(
            heard.recv_timeout(std::time::Duration::from_secs(5)),
            Ok(true),
            "a second preparation of the same agent is refused, and refused at once"
        );
        let elsewhere = Preparing::enter(other).expect("another agent is not in the way");
        drop(place);
        let again = Preparing::enter(one).expect("the dropped guard gave the place back");
        drop((again, elsewhere));
        let held = preparing_agents().lock().unwrap().contains(&one)
            || preparing_agents().lock().unwrap().contains(&other);
        assert!(!held, "nothing is left behind, so the set cannot grow");
    }
}

/// ADR-0200 증보 7 — `momo-mcp` is protocol-only and publishes its own copy of the report
/// vocabulary; the domain (`momo-agent`) owns the real one. One test pins every list and number
/// of the two together (the precedent is `ASSEMBLE_PARAMS`), so an edit on one side cannot ship
/// alone: the schema an agent reads, the validator that judges it and the closed refusal field
/// list are one vocabulary.
#[cfg(test)]
mod report_vocabulary_pin {
    #[test]
    fn the_published_report_vocabulary_is_the_domains() {
        assert_eq!(momo_mcp::RUN_ACTIVITY_KINDS, momo_agent::ACTIVITY_KINDS);
        assert_eq!(
            momo_mcp::RUN_ACTIVITY_STATUSES,
            momo_agent::ACTIVITY_STATUSES
        );
        assert_eq!(momo_mcp::RUN_PLAN_STATUSES, momo_agent::PLAN_STATUSES);
        assert_eq!(
            momo_mcp::MAX_RUN_ACTIVITIES as usize,
            momo_agent::MAX_ACTIVITIES_PER_CALL
        );
        assert_eq!(
            momo_mcp::MAX_RUN_PLAN_ITEMS as usize,
            momo_agent::MAX_PLAN_ITEMS
        );
        assert_eq!(momo_mcp::MAX_REPORTED_COUNT, momo_agent::MAX_ACTIVITY_N);
        // the byte envelopes are four bytes per character, the id's alphabet is one byte each
        assert_eq!(
            momo_mcp::MAX_ACTIVITY_LABEL_BYTES as usize,
            4 * momo_agent::MAX_ACTIVITY_LABEL_CHARS
        );
        assert_eq!(
            momo_mcp::MAX_PLAN_TEXT_BYTES as usize,
            4 * momo_agent::MAX_PLAN_TEXT_CHARS
        );
        assert_eq!(
            momo_mcp::MAX_ACTIVITY_ID_BYTES as usize,
            momo_agent::MAX_ACTIVITY_ID_CHARS
        );
        // the first six kinds are the end-of-run `toolCounts` categories, in the same words
        assert_eq!(
            &momo_agent::ACTIVITY_KINDS[..6],
            &momo_mcp::TOOL_COUNT_KEYS[..]
        );
        assert_eq!(momo_agent::ACTIVITY_KINDS[6], "delegate");
        // the closed field list of a refusal is the validator's, word for word
        let validator: Vec<&str> = momo_agent::ReportField::ALL
            .iter()
            .map(|field| field.as_str())
            .collect();
        assert_eq!(validator, momo_mcp::RUN_EVENT_REPORT_FIELDS);
        // every field and rule the validator can say can be turned into a wire violation
        for field in momo_agent::ReportField::ALL {
            for rule in [
                momo_agent::ReportRule::Enum,
                momo_agent::ReportRule::Forbidden,
                momo_agent::ReportRule::Range,
                momo_agent::ReportRule::Format,
            ] {
                assert!(
                    momo_mcp::RunEventViolation::from_names(field.as_str(), rule.as_str(), Some(0))
                        .is_some(),
                    "{} {}",
                    field.as_str(),
                    rule.as_str()
                );
            }
        }
        // the roll's numbers are the migration's: 100 activity rows, 10 plan rows (migration 168)
        let migration = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../server/Migrations/168_agent_run_activity.sql"
        ))
        .expect("migration 168");
        assert!(migration.contains(&format!("count(*) - {}", momo_agent::ACTIVITY_ROWS_PER_RUN)));
        assert!(migration.contains(&format!("OFFSET {}", momo_agent::PLAN_ROWS_PER_RUN)));
        assert!(migration.contains(&format!("<= {}", momo_agent::MAX_PLAN_ITEMS)));
        assert!(migration.contains(&format!(
            "agent_report_text_ok(label, {})",
            momo_agent::MAX_ACTIVITY_LABEL_CHARS
        )));
        assert!(migration.contains(&format!(
            "agent_report_text_ok(e.v ->> 'text', {})",
            momo_agent::MAX_PLAN_TEXT_CHARS
        )));
        assert!(migration.contains(&format!("BETWEEN 1 AND {}", momo_agent::MAX_ACTIVITY_N)));
        for word in momo_agent::ACTIVITY_KINDS
            .iter()
            .chain(momo_agent::ACTIVITY_STATUSES.iter())
            .chain(momo_agent::PLAN_STATUSES.iter())
        {
            assert!(
                migration.contains(&format!("'{word}'")),
                "migration 168 does not name {word}"
            );
        }
    }
}

#[cfg(test)]
mod conditional_hosted_tools_pin {
    use std::collections::HashSet;

    use momo_mcp::{ToolCapability, AGENT_REACTION_TOOLS, TOOL_CATALOG};

    use super::{ConditionalHostedToolGate, CONDITIONAL_HOSTED_TOOLS};

    #[test]
    fn conditional_hosted_tools_match_catalog_and_protocol_gates() {
        assert!(
            !CONDITIONAL_HOSTED_TOOLS.is_empty(),
            "CONDITIONAL_HOSTED_TOOLS must not be empty"
        );
        let mut seen = HashSet::new();
        for &(name, _) in &CONDITIONAL_HOSTED_TOOLS {
            assert!(
                seen.insert(name),
                "duplicate tool in CONDITIONAL_HOSTED_TOOLS: {name}"
            );
            assert!(
                TOOL_CATALOG.iter().any(|tool| tool.name == name),
                "unknown tool in CONDITIONAL_HOSTED_TOOLS: {name}"
            );
        }

        let picture_gated: Vec<&str> = CONDITIONAL_HOSTED_TOOLS
            .iter()
            .filter_map(|&(name, gate)| {
                (gate == ConditionalHostedToolGate::PictureUpload).then_some(name)
            })
            .collect();
        let capability_dropped: Vec<&str> = TOOL_CATALOG
            .iter()
            .filter(|tool| {
                ToolCapability::FULL.serves(tool.name)
                    && !ToolCapability::WITHOUT_PICTURES.serves(tool.name)
            })
            .map(|tool| tool.name)
            .collect();
        assert_eq!(picture_gated, capability_dropped);

        let reaction_gated: Vec<&str> = CONDITIONAL_HOSTED_TOOLS
            .iter()
            .filter_map(|&(name, gate)| {
                (gate == ConditionalHostedToolGate::AgentReactionsFree).then_some(name)
            })
            .collect();
        assert_eq!(reaction_gated, AGENT_REACTION_TOOLS);

        let expression_register_gated: Vec<&str> = CONDITIONAL_HOSTED_TOOLS
            .iter()
            .filter_map(|&(name, gate)| {
                (gate == ConditionalHostedToolGate::ExpressionRegister).then_some(name)
            })
            .collect();
        assert_eq!(
            expression_register_gated,
            vec![momo_mcp::TOOL_EXPRESSION_REGISTER]
        );
        let wake_gated: Vec<&str> = CONDITIONAL_HOSTED_TOOLS
            .iter()
            .filter_map(|&(name, gate)| {
                (gate == ConditionalHostedToolGate::WakeAddress).then_some(name)
            })
            .collect();
        assert_eq!(wake_gated, vec![momo_mcp::TOOL_WAKE_SETUP]);
        let map_gated: Vec<&str> = CONDITIONAL_HOSTED_TOOLS
            .iter()
            .filter_map(|&(name, gate)| {
                (gate == ConditionalHostedToolGate::MessengerMap).then_some(name)
            })
            .collect();
        assert_eq!(map_gated, momo_mcp::MAP_TOOLS);
        // One name and one length of a question, at every door.
        use momo_workspace_actions::{messenger_map, messenger_map_tools as map};
        assert_eq!(
            momo_mcp::MAP_TOOLS,
            [map::TOOL_MAP_SEARCH, map::TOOL_MAP_READ]
        );
        assert!(map::PATH_MAX_CHARS.max(messenger_map::QUERY_MAX_CHARS) * 4 <= 800);
        assert_eq!(
            picture_gated.len()
                + reaction_gated.len()
                + expression_register_gated.len()
                + wake_gated.len()
                + map_gated.len(),
            CONDITIONAL_HOSTED_TOOLS.len(),
            "every gate variant in CONDITIONAL_HOSTED_TOOLS must be pinned"
        );
    }
}
