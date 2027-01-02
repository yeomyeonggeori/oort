//! Agent-run creation, the human stop, and the three reads — Swift
//! `AgentRunRoutes` parity for `create` (:29-250), `cancel` (:437-607),
//! `list` (:253-296), `listByAgent` (:304-390) and `detail` (:393-434).
//!
//! ```text
//! POST /v1/workspaces/{ws}/channels/{ch}/agent-runs
//! GET  /v1/workspaces/{ws}/channels/{ch}/agent-runs?type=work&limit=
//! GET  /v1/workspaces/{ws}/agents/{agent}/runs?cursor=&limit=
//! GET  /v1/workspaces/{ws}/agent-runs?state=active&scope=&cursor=&limit=
//! GET  /v1/workspaces/{ws}/agent-runs/{run}
//! POST /v1/workspaces/{ws}/agent-runs/{run}/cancel
//! ```
//!
//! ## Why the reads arrived last (#1223)
//!
//! The writers landed first and the record has been accumulating ever since —
//! `agent_run` rows, their gateway progress, their terminal status. What was
//! missing was any way to *look*: the channel path answered `405` because it was
//! mounted `POST`-only, and the other two answered `404`. Both clients have been
//! calling all three since the Swift server (`packages/momo-core`'s
//! `fetchAgentRuns` / `fetchAgentRunSummaries` / `fetchAgentRunDetail`), and
//! `features/capabilities/serverSurfaces.ts` folded the surface away rather than
//! drawing the absence as a fault. These three handlers are what lets that line
//! flip to `provided: true`.
//!
//! ## Three reads, three different visibility rules — and each is the room's
//!
//! | route | who may read | what it returns |
//! |---|---|---|
//! | channel list | an active member of that channel | the channel's **work** runs, full projection |
//! | agent history | an active human workspace member, per-row joined to their channel membership | a bounded summary page (no input/output/error) |
//! | detail | a caller in the run's channel | the full projection of one run |
//!
//! The middle row is the one that carries a rule the other two do not need: an
//! agent hub is workspace-wide, so the same agent's runs span rooms the reader
//! may never have entered. The membership `JOIN` in
//! [`momo_agent::list_agent_run_summaries_in_tx`] is that rule, and the reduced
//! projection is its belt: even inside a room they are in, a reader gets the
//! bounded excerpt rather than someone else's brief.
//!
//! ## The two writes
//!
//! `create` and `cancel` are a pair: one is the only way to start a run on
//! purpose, the other is the only way to stop one. Until goal SRV-C2 this file
//! held just the first half, and the product said so out loud — the phone's stop
//! copy read "이미 실행 중인 작업은 그대로 끝까지 갑니다", which was an accurate
//! description of a server with no cancel route.
//!
//! `create` is the **writer** half of the B2.6 spine: it creates the
//! authoritative `agent_run` row and enqueues the `agent_job` a gateway will
//! claim. Everything after it (claim → events → complete → ledger) lives in
//! [`crate::routes::agent_gateway`].
//!
//! ## Three properties `create` is responsible for
//!
//! 1. **Human-only.** `requireHumanPrincipal` (:643-649): an agent cannot start
//!    an agent. The allow-list in `momo_auth::agent_scope` already makes this
//!    path unreachable with an agent bearer, so this is the second of two locks.
//! 2. **Idempotent on the trigger.** The `(workspace_id, idempotency_key)` unique
//!    index decides, not a read (`momo_agent::run`). A retry returns `200` with
//!    the original run; a *different* request reusing the same `clientRunId` is a
//!    `409`, because silently returning someone else's run would be worse than
//!    refusing.
//! 3. **Gateway mode required.** Without it there is no consumer for the job
//!    (:48-53), so creating the run would queue work nothing can ever claim.
//!
//! Everything in the transaction below is ordered rejection-before-write, the
//! `Rejectable` discipline `routes::shared` documents.

use std::collections::{HashMap, HashSet};

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use chrono::Utc;
use momo_agent::approval::is_active_channel_member_in_tx;
use momo_agent::wake_state::Asleep;
use momo_agent::{
    active_run_cursor_in_tx, active_runs_asked_by_in_tx, agent_run_cursor_is_visible_in_tx,
    assemble_run_progress, cancel_pending_approvals_for_run_in_tx, cancel_run_in_tx,
    create_agent_run_from_in_tx, is_active_agent_in_tx, is_active_human_channel_member_in_tx,
    linked_work_session_ids_in_tx, list_active_run_progress_base_in_tx,
    list_agent_run_summaries_in_tx, list_channel_run_progress_base_in_tx,
    list_channel_work_runs_in_tx, list_run_ledger_in_tx, load_agent_run_in_tx,
    load_agent_run_with_visibility_in_tx, load_eligible_agent_in_tx, lock_run_for_cancel_in_tx,
    queued_channel_runs_in_tx, redact_unseen_approvals_in_tx, validated_active_run_limit,
    validated_run_limit, visible_active_run_counts_in_tx, visible_channels_in_tx,
    workspace_active_run_totals_in_tx, ActiveRunScope, AgentRunSummaryRow, JobFacts, NewAgentRun,
    QueueEntry, RecallOffer, RequestedRouting, RunEventInclude, RunPhase, RunProgressBase,
    RunProgressRow, RunResultFacts, RunStatus, RunTrigger,
};
use momo_auth::{Principal, PrincipalKind};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx;
use momo_db::PgConnection;
use momo_messaging::{send_line_or_skip_in_tx, DmWriter, MessageType, NewMessage};
use momo_outbox::{emit_outbox, retire_pending_agent_jobs_for_run_in_tx, OutboxKind};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{
    AgentRunActiveCountsDto, AgentRunActivePageResponse, AgentRunActiveQuery, AgentRunActivityDto,
    AgentRunActivityTallyDto, AgentRunBundleDto, AgentRunCancelResponse, AgentRunEventDto,
    AgentRunEventsQuery, AgentRunEventsResponse, AgentRunHistoryQuery, AgentRunListQuery,
    AgentRunPageResponse, AgentRunPlanStepDto, AgentRunProgressDto, AgentRunProgressPageResponse,
    AgentRunProgressQuery, AgentRunResponse, AgentRunResultDto, AgentRunSpentDto,
    AgentRunSummaryDto, AgentRunSummaryPageResponse, AgentRunToolTallyDto,
    AgentRunVisibleCountsDto, AheadRunDto, CreateAgentRunRequest,
};
use crate::error::ApiError;
use crate::routes::agent_initiative::is_deadlock_victim;
use crate::routes::run_bundle::run_bundles_in_tx;
use crate::routes::run_work_item::visible_item_numbers_in_tx;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, emit_rail_frame, emit_terminal_agent_status, epoch_ms,
    path_uuid, require_human, run_response, settle_db, workspace_scope, DbRejectable,
};
use crate::routes::work_board::{agent_reported, reported_pr_and_branch};
use crate::routes::work_items::Reach;
use crate::AppState;

/// How many claimable jobs of one agent the queue read looks at. A run whose job is
/// beyond it gets no position (never a wrong one).
const PROGRESS_QUEUE_LIMIT: i64 = 500;

/// Swift `WorkRunInput.allowedKeys` (`AgentRunRoutes.swift:1127`). Closed world:
/// an unknown key is a 400, so a client that invents `priority` learns it was
/// ignored instead of assuming it was honoured.
const WORK_INPUT_KEYS: [&str; 6] = ["type", "title", "brief", "repo", "branch", "routing"];

const TITLE_LIMIT: usize = 200;
const BRIEF_LIMIT: usize = 16_384;
const REPO_LIMIT: usize = 2_048;
const BRANCH_LIMIT: usize = 512;

/// ADR-0162 증보 3 D10 refusal codes (all HTTP 409, all before any write).
const HOSTED_CONNECTION_NOT_ACTIVE: &str = "hosted_connection_not_active";
const HOSTED_CHANNEL_NOT_APPROVED: &str = "hosted_channel_not_approved";
const AGENT_PAUSED: &str = "agent_paused";

/// ADR-0201 증보 v3 B5-10 (#4967): `type=work` aimed at the workspace's team AI (HTTP 409, before any write).
const TEAM_AI_USE_MENTION: &str = "team_ai_use_mention";

/// `POST /v1/workspaces/{ws}/channels/{ch}/agent-runs`.
pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
    Json(request): Json<CreateAgentRunRequest>,
) -> Result<(StatusCode, Json<AgentRunResponse>), ApiError> {
    require_human(&principal, "human member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;

    // Shape errors become 4xx BEFORE a transaction opens (MOMO-362): a malformed
    // body must not cost a connection or leave a half-written row behind.
    let input = validated_work_input(&request)?;

    let trigger = RunTrigger::Work {
        channel_id,
        actor_member_id: principal.member_id,
        agent_member_id: request.agent_member_id,
        client_run_id: request.client_run_id,
    };
    let agent_member_id = request.agent_member_id;
    let actor_member_id = principal.member_id;
    // ADR-0222 증보 K1 · K4: who sent 「맡기기」, and whether it came from a full app session. Both are
    // what the server authenticated; `on_behalf_of_member_id` stays empty as before.
    let origin = momo_agent::RunOrigin {
        called_from_app: full_person_session.is_some(),
        requested_by_member_id: Some(actor_member_id),
    };
    let via_token_id = audit_via_token_id(&principal);
    let client_run_id = request.client_run_id;
    let subscription_agents_enabled = state.agent_port.config.subscription_agents_enabled;
    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;
    let hosted_delivery_enabled = state.agent_port.config.hosted_delivery_enabled;
    let gateway_enabled = state.agent_gateway.enabled();
    let connector_trial = state.cohosted.config.attest();
    let consent = super::ai_consent::Config::from_state(&state);
    let shared_runner_allowed_models = state.shared_runner_allowed_models.clone();
    // With the managed gateway off AND hosted delivery closed no agent can take
    // a work run, so the answer needs no transaction (the pre-#3515 fast path,
    // and the same precedence over the membership/agent lookups). When either
    // is on, the per-agent selector inside the transaction decides.
    if !gateway_enabled && !hosted_delivery_enabled {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "work runs require an enabled BYOA agent gateway",
        ));
    }

    let outcome = settle_db(
        "agent_runs.create",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if !is_active_human_channel_member_in_tx(conn, channel_id, actor_member_id).await? {
                    return Ok(Err(ApiError::forbidden(
                        "not an active human channel member",
                    )));
                }

                let Some(agent) =
                    load_eligible_agent_in_tx(conn, workspace_id, channel_id, agent_member_id)
                        .await?
                else {
                    return Ok(Err(ApiError::not_found("active channel agent not found")));
                };
                // ADR-0201 증보 v3 B5-10 (#4967): the workspace's team AI is called by mention or DM,
                // never by `type=work`. A work run has no trigger message, and the helper derives its
                // requester from the trigger message alone (B13-I3) — so before this, the run was
                // created and then closed without a word. It is a 409 with its own code instead, before
                // any write: the channel agent was found (a stranger still gets the 404 above), and
                // nothing about the helper is revealed to someone who could not address it anyway.
                if momo_agent::is_agent_archived_in_tx(conn, workspace_id, agent_member_id).await? {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        momo_agent::CODE_TEAM_AGENT_ARCHIVED,
                        "team agent is archived; restore it first",
                    )));
                }
                if momo_workspace_actions::team_ai::read_state_in_tx(conn, workspace_id)
                    .await?
                    .is_team_ai(agent_member_id)
                {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        TEAM_AI_USE_MENTION,
                        "이 에이전트는 멘션이나 DM으로 불러 주세요",
                    )));
                }
                // ADR-0113 증보 2 E3 (#3938) — an agent that runs its owner's
                // connected apps takes a work request from that human only
                // (`type=work` passes the same predicate as a mention). Before
                // every write and every hosted question; there is no thread to
                // answer in, so the refusal is the response itself. `require_human`
                // above already keeps an agent or work host out.
                if let Some(connector_owner) =
                    momo_agent::agent_connector_owner_in_tx(conn, workspace_id, agent_member_id)
                        .await?
                {
                    if connector_owner != actor_member_id {
                        return Ok(Err(ApiError::coded(
                            StatusCode::FORBIDDEN,
                            "connector_owner_only",
                            "this agent runs its owner's apps and takes requests from its owner only",
                        )));
                    }
                    // #3948 (ADR-0203 증보 K2·K4) — the owner, but a 「커넥터 시험」
                    // that is stopped right now takes no request: re-measured here,
                    // not remembered from when it was turned on.
                    let facts =
                        momo_agent::connector_trial_facts_in_tx(conn, workspace_id, agent_member_id)
                            .await?;
                    if let Some(stop) =
                        momo_agent::connector_trial_stop(facts.as_ref(), &connector_trial)
                    {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            stop.skip_reason(),
                            momo_agent::connector_trial_notice_body(stop),
                        )));
                    }
                }
                // #6760 (ADR-0162 증보 13 PX1) — a member's own external connection takes a work
                // request from its owner only: a work run has no channel message, so no channel's
                // teammate-call value can let anyone else in. Before every write.
                if let Some(owner) = momo_agent::teammate_call::personal_external_owner_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                )
                .await?
                {
                    if owner != actor_member_id {
                        return Ok(Err(ApiError::coded(
                            StatusCode::FORBIDDEN,
                            momo_agent::teammate_call::SKIP_PERSONAL_EXTERNAL_NON_OWNER,
                            "this agent is a member's own connection and takes work requests from its owner only",
                        )));
                    }
                    // #7075 (ADR-0162 증보 13 「되돌리기」, R87): with the workspace's member
                    // registration switch off, the owner's own work request makes no job either —
                    // the switch read the registration route and the mention pass read. The rows
                    // stay; turning the switch back on restores the request. A team connection
                    // never reaches this block.
                    let settings =
                        momo_settings::read_workspace_settings(conn, workspace_id).await?;
                    if !momo_settings::member_personal_hosted_connections_enabled(settings.as_ref())
                    {
                        return Ok(Err(ApiError::coded(
                            StatusCode::FORBIDDEN,
                            momo_agent::teammate_call::CODE_PERSONAL_EXTERNAL_DISABLED,
                            "this workspace has paused members' own external connections",
                        )));
                    }
                }
                // ADR-0193 D4·D6 (#2815) — a work request is a call, and a
                // subscription agent takes calls from its owner only (and from
                // nobody while the operator's switch is off). Checked before
                // the hosted refusal below, so the answer names the real
                // boundary and stays in force once hosted work runs exist.
                // There is no thread to answer in here, so the refusal is the
                // response itself rather than an agent-attributed notice.
                use momo_agent::teammate_call::server::{call_in_tx, Call, Entry};
                let call = call_in_tx(conn, workspace_id, channel_id, agent_member_id, Entry::Work, actor_member_id).await?;
                if call == Call::Closed {
                    return Ok(Err(personal_agent_call_closed()));
                }
                let is_owner_only =
                    momo_agent::agent_is_owner_only_in_tx(conn, workspace_id, agent_member_id)
                        .await?;
                if is_owner_only {
                    let owner = momo_agent::agent_owner_in_tx(conn, workspace_id, agent_member_id)
                        .await?
                        .flatten();
                    // #3396 — the kill switch governs subscription CLIs; an agent
                    // whose brain is its owner's personal key is not one.
                    // #7657 — server teammate calls only relax `owner_only` for a
                    // personal-key agent (`uses_owner_key`), matching mention and A2A.
                    let uses_owner_key = momo_agent::agent_owner_only_brain_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                    )
                    .await?
                        == momo_agent::OwnerOnlyBrain::OwnerKey;
                    if owner_only_work_blocked(owner, actor_member_id, call, uses_owner_key) {
                        return Ok(Err(ApiError::forbidden(
                            "this subscription agent takes requests from its owner only",
                        )));
                    }
                    if !subscription_agents_enabled && !uses_owner_key {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "subscription agents are disabled on this server",
                        )));
                    }
                    // #3397 (결재 2026-10-03) — a Claude subscription agent is
                    // 「회색·문의 중」: oort does not drive it on anyone's behalf
                    // until the instance opts in, whenever it was registered.
                    // The code is the same one the read contract reports as
                    // `brainUnavailableReason`.
                    if !claude_subscription_agents_enabled
                        && momo_agent::agent_claude_subscription_blocked_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            false,
                        )
                        .await?
                    {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            momo_agent::CLAUDE_SUBSCRIPTION_AGENT_PAUSED,
                            "Claude subscription agents are paused on this server",
                        )));
                    }
                }
                // ADR-0162 증보 3 D10 (#3515). The old single boolean merged two
                // reasons — a hosted connection row, and `owner_only` — and
                // refused both. They are separate facts now: `owner_only` stays
                // closed (D10 4) and a hosted connection is judged by the
                // conditions below. Every refusal here is returned before the
                // first write, so no run, job, inbox row or audit row exists
                // for a 409.
                if agent.owner_only_blocked {
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "hosted agent delivery is not enabled",
                    )));
                }
                // ADR-0198 증보 3 D8 (#6521): an `owner_only` agent that reaches
                // personal-billed run creation (e.g. `uses_owner_key`) must have
                // settled `Classified` + `Personal` classification before any
                // run, job, outbox, or audit row is written.
                if is_owner_only {
                    let (classification, classification_status) =
                        momo_agent::load_agent_classification_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                        )
                        .await?
                        .unwrap_or((None, momo_agent::AgentClassificationStatus::Pending));
                    if !momo_agent::pending_guard_allows(
                        classification_status,
                        classification,
                        momo_agent::PendingBlockedAction::PersonalBilledExecution,
                    ) {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            momo_agent::CODE_CLASSIFICATION_PENDING,
                            "agent classification is pending; resolve classification before running personal-billed work",
                        )));
                    }
                }
                let hosted_connection_id = if agent.has_hosted_connection {
                    // A guest must not spend the owner's vendor quota.
                    if momo_agent::is_guest_in_channel_in_tx(
                        conn,
                        workspace_id,
                        channel_id,
                        actor_member_id,
                    )
                    .await?
                    {
                        return Ok(Err(ApiError::forbidden(
                            "guests cannot request work from a hosted agent",
                        )));
                    }
                    // The instance gate (HAP-E6) governs hosted delivery for a
                    // mention and for a work request alike.
                    if !hosted_delivery_enabled {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "hosted agent delivery is not enabled",
                        )));
                    }
                    // D10 1: active AND proved, with a live Agent Port credential.
                    let Some(connection_id) = agent.hosted_active_connection_id else {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            HOSTED_CONNECTION_NOT_ACTIVE,
                            "the hosted agent connection is not active",
                        )));
                    };
                    if agent.paused {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            AGENT_PAUSED,
                            "agent is paused",
                        )));
                    }
                    // D10 2: the single B5 predicate, shared with mention delivery.
                    if !agent.hosted_channel_approved {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            HOSTED_CHANNEL_NOT_APPROVED,
                            "this channel is not approved for the hosted agent",
                        )));
                    }
                    Some(connection_id)
                } else {
                    // A hosted agent is delivered to through its own inbox and
                    // never consults the managed gateway (the mention selector's
                    // rule); every other agent still needs it.
                    if !gateway_enabled {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "work runs require an enabled BYOA agent gateway",
                        )));
                    }
                    None
                };

                // The run may already exist — a retry of a request whose response
                // was lost. Resolve that BEFORE the eligibility conflicts below,
                // exactly like Swift (:71-84): a paused agent must not turn a
                // successful earlier create into a 409 on retry.
                // `settle_db` commits an `Ok(Err(_))`, so a refusal that comes
                // AFTER the INSERT below would leave a queued run with no job —
                // counted live against the cap forever. The savepoint lets those
                // refusals take the run back out with them.
                sqlx::query("SAVEPOINT agent_run_create")
                    .execute(&mut *conn)
                    .await?;
                let created = create_agent_run_from_in_tx(
                    conn,
                    workspace_id,
                    NewAgentRun {
                        channel_id,
                        trigger,
                        parent_run_id: None,
                        max_steps: agent.max_run_steps,
                        depth: 0,
                        input: input.clone(),
                    },
                    origin,
                )
                .await?;

                let Some(run) = load_agent_run_in_tx(conn, workspace_id, created.id).await? else {
                    // The row was just inserted (or found) in this transaction,
                    // so its absence is a bug, not a client outcome.
                    return Err(momo_db::DbError::from(sqlx::Error::RowNotFound));
                };

                if !created.created {
                    // Same key, different request = a client bug or a collision;
                    // returning the other run would attribute work to the wrong
                    // ask, so refuse (Swift :77-82).
                    if run.channel_id != channel_id
                        || run.agent_member_id != agent_member_id
                        || run.input != input
                    {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "client_run_id idempotency conflict",
                        )));
                    }
                    return Ok(Ok((false, run)));
                }

                // Eligibility conflicts apply to a genuinely NEW run only.
                // ADR-0241 D6 (#8175): the title and the text of a request are read by whoever else sits in the room.
                if let Err(refusal) =
                    crate::routes::messages::takes_something_new_in_tx(conn, workspace_id, channel_id)
                        .await?
                {
                    sqlx::query("ROLLBACK TO SAVEPOINT agent_run_create")
                        .execute(&mut *conn)
                        .await?;
                    return Ok(Err(refusal));
                }
                if agent.paused {
                    sqlx::query("ROLLBACK TO SAVEPOINT agent_run_create")
                        .execute(&mut *conn)
                        .await?;
                    return Ok(Err(ApiError::new(StatusCode::CONFLICT, "agent is paused")));
                }
                // #7791 (ADR-0228 D2 · 로8): shared-runner personal profiles enforce
                // the same runner × workspace allowed-model intersection on work runs
                // as on profile save/list and mentions. Check before concurrency and
                // subscription-turn capacity so a disallowed model always returns 400
                // even while an earlier run for the same agent is still queued.
                if let Some(ws_settings) = momo_agent::load_shared_runner_workspace_policy_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                )
                .await?
                {
                    if !momo_agent::shared_runner_model_is_allowed(
                        &agent.model,
                        &shared_runner_allowed_models,
                        &ws_settings,
                    ) {
                        sqlx::query("ROLLBACK TO SAVEPOINT agent_run_create")
                            .execute(&mut *conn)
                            .await?;
                        return Ok(Err(ApiError::coded(
                            StatusCode::BAD_REQUEST,
                            crate::routes::shared_runner_profiles::CODE_MODEL_NOT_ALLOWED,
                            "model is not offered by the shared runner",
                        )));
                    }
                }
                let live =
                    momo_agent::live_run_count_in_tx(conn, workspace_id, agent_member_id).await?;
                // The run just inserted is itself live, so the cap compares the
                // count including it.
                if live > i64::from(agent.max_concurrent_runs) {
                    sqlx::query("ROLLBACK TO SAVEPOINT agent_run_create")
                        .execute(&mut *conn)
                        .await?;
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "agent concurrent run limit reached",
                    )));
                }
                // ADR-0241 D6: 다른 판정이 모두 「부를 수 있음」인 맨 마지막에만 주인의 차단을 봐요. 답은 닫힌 부름과 글자까지 같아요.
                if let Call::Allowed { owner, caller } = call {
                    if momo_db::member_block::owner_keeps_away_from_caller_in_tx(
                        conn,
                        workspace_id,
                        owner,
                        caller,
                    )
                    .await?
                    {
                        sqlx::query("ROLLBACK TO SAVEPOINT agent_run_create")
                            .execute(&mut *conn)
                            .await?;
                        return Ok(Err(personal_agent_call_closed()));
                    }
                }
                match momo_agent::team_subscription::admit_team_subscription_turn_in_tx(
                    &mut *conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                )
                .await?
                {
                    momo_agent::team_subscription::TeamSubscriptionEnqueueDecision::NotApplicable => {}
                    momo_agent::team_subscription::TeamSubscriptionEnqueueDecision::Admitted {
                        login_key,
                        login_generation,
                    } => {
                        momo_agent::team_subscription::record_team_subscription_turn_in_tx(
                            &mut *conn,
                            workspace_id,
                            run.id,
                            agent_member_id,
                            channel_id,
                            actor_member_id,
                            &login_key,
                            login_generation,
                        )
                        .await?;
                    }
                    momo_agent::team_subscription::TeamSubscriptionEnqueueDecision::Refused(
                        refusal,
                    ) => {
                        sqlx::query("ROLLBACK TO SAVEPOINT agent_run_create")
                            .execute(&mut *conn)
                            .await?;
                        let status = match refusal {
                            momo_agent::team_subscription::TeamSubscriptionRefusal::HourlyLimitReached => {
                                StatusCode::TOO_MANY_REQUESTS
                            }
                            _ => StatusCode::CONFLICT,
                        };
                        return Ok(Err(ApiError::coded(
                            status,
                            refusal.skip_reason(),
                            "team subscription turn cannot start",
                        )));
                    }
                }

                // ADR-0251 5절: 이 부탁을 받을 수 있는 에이전트예요. 부탁한 사람의 허락이 하나라도 없으면 실행과
                // 한도 셈을 함께 되돌리고 일감도 원문도 내보내지 않아요.
                if let Err(refusal) = consent
                    .check_in_tx(conn, workspace_id, actor_member_id, &[agent_member_id])
                    .await?
                {
                    sqlx::query("ROLLBACK TO SAVEPOINT agent_run_create")
                        .execute(&mut *conn)
                        .await?;
                    return Ok(Err(refusal));
                }

                // The job and the wake-up both go through the ONE outbox egress
                // (invariant #3), in this transaction: a job that outlived a
                // rolled-back run would be an instruction to work on nothing.
                let job_payload = work_job_payload(&WorkJob {
                    workspace_id,
                    channel_id,
                    actor_member_id,
                    agent_member_id,
                    run_id: run.id,
                    model: &agent.model,
                    model_source: agent.model_source,
                    input: &input,
                    idempotency_key: &trigger.idempotency_key(),
                    tool_schema: &agent.tool_schema,
                    enabled_tools: &agent.enabled_tools,
                });
                let job_id = emit_outbox(
                    &mut *conn,
                    workspace_id,
                    OutboxKind::AgentJob,
                    "gateway",
                    &job_payload,
                    Some(agent_member_id),
                )
                .await?;

                if let Some(connection_id) = hosted_connection_id {
                    // D10 6. A hosted agent is woken through its own inbox, not
                    // the managed gateway's wake broadcast (the mention path's
                    // rule, and migration 071 refuses the broadcast row beside a
                    // hosted job). The job above is the durable item either way:
                    // an inbox reference that cannot be written (a credential
                    // without `agent:inbox:read`) leaves it claimable by
                    // `oort_jobs_claim`, exactly like a mention.
                    if momo_messaging::append_job_reference_in_tx(
                        &mut *conn,
                        workspace_id,
                        agent_member_id,
                        connection_id,
                        channel_id,
                        job_id,
                        run.id,
                    )
                    .await?
                    .is_none()
                    {
                        tracing::warn!(
                            %workspace_id, %agent_member_id, run_id = %run.id, job_id,
                            "hosted work job has no inbox reference; claimable by polling only"
                        );
                    }
                } else {
                    let wake = agent_job_broadcast_payload(
                        workspace_id,
                        agent_member_id,
                        job_id,
                        run.id,
                        &job_payload,
                    );
                    emit_outbox(
                        &mut *conn,
                        workspace_id,
                        OutboxKind::Broadcast,
                        "publish",
                        &wake,
                        Some(agent_member_id),
                    )
                    .await?;
                }

                // The opening frame (goal SRV-B3d) — the work surface's twin of
                // the mention path's. A work run is started by a person tapping
                // a button rather than by an utterance, but the rail cannot tell
                // the two apart and must not have to.
                emit_rail_frame(
                    &mut *conn,
                    workspace_id,
                    channel_id,
                    &momo_agent::opening_agent_status_payload(
                        momo_agent::AgentRunAddress {
                            workspace_id,
                            channel_id,
                            agent_member_id,
                            run_id: run.id,
                        },
                        epoch_ms(chrono::Utc::now()),
                    ),
                )
                .await?;

                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "agent.work.queued")
                        .by(actor_member_id)
                        .about(agent_member_id)
                        .target("agent_run", run.id)
                        .via_token(via_token_id)
                        .run(run.id)
                        .with_schema(
                            "momo.agent_work.queued.v0",
                            json!({
                                "run_id": run.id.to_string(),
                                "channel_id": channel_id.to_string(),
                                "agent_member_id": agent_member_id.to_string(),
                                "client_run_id": client_run_id.to_string(),
                                "input": input,
                                "resolved_model": agent.model,
                            }),
                        ),
                )
                .await?;

                Ok(Ok((true, run)))
            })
        })
        .await,
    )?;

    let (created, run) = outcome;
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(run_response(&run))))
}

// ---------------------------------------------------------------------------
// the three reads (#1223)
// ---------------------------------------------------------------------------

/// `GET /v1/workspaces/{ws}/channels/{ch}/agent-runs` (Swift `list`, :253-296).
///
/// **The route that answered 405.** It shared a path with `create` and nothing
/// was mounted for `GET`, so the client's judgement table had to list `405`
/// alongside `404` as "this server does not have that" — see the comment on
/// `ABSENT_STATUSES` in `features/capabilities/serverSurfaces.ts`. Mounting this
/// is what makes that 405 stop being a fact about the product.
///
/// `?type=` accepts `work` or nothing. Any other value is a 400 rather than an
/// empty page: a client asking for `type=mention` is asking for a surface that
/// does not exist here, and answering `{"runs": []}` would tell it there simply
/// were none.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
    Query(query): Query<AgentRunListQuery>,
) -> Result<Json<AgentRunPageResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    if let Some(requested) = query.run_type.as_deref() {
        if requested != "work" {
            return Err(ApiError::bad_request("only type=work is supported"));
        }
    }
    let limit = validated_run_limit(query.limit.as_deref());
    let member_id = principal.member_id;
    // An agent bearer sees only its own runs (Swift :283-284). No agent can
    // reach this route today — `momo_auth::required_agent_scope` is a closed
    // allow-list and this path is not on it — so the narrowing is written for
    // the day one is admitted rather than left to be remembered then.
    let kind = principal.kind;
    let agent_scope = match kind {
        PrincipalKind::Agent => Some(member_id),
        PrincipalKind::Human | PrincipalKind::WorkHost => None,
    };

    let (runs, requesters) = settle_db(
        "agent_runs.list",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // The room is the authorization, and it is checked before the
                // projection runs: a non-member must not learn how many runs a
                // channel has by timing the answer.
                if !is_active_channel_member_in_tx(conn, channel_id, member_id).await? {
                    return Ok(Err(ApiError::forbidden("not an active channel member")));
                }
                let runs = list_channel_work_runs_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_scope,
                    limit,
                )
                .await?;
                let ids: Vec<Uuid> = runs.iter().map(|run| run.id).collect();
                let requesters =
                    requesters_for_a_person_in_tx(conn, kind, workspace_id, member_id, &ids)
                        .await?;
                Ok(Ok((runs, requesters)))
            })
        })
        .await,
    )?;

    Ok(Json(AgentRunPageResponse {
        runs: runs
            .iter()
            .map(|run| AgentRunResponse {
                requested_by_member_id: requesters.get(&run.id).map(Uuid::to_string),
                ..run_response(run)
            })
            .collect(),
    }))
}

/// `GET /v1/workspaces/{ws}/agents/{agent}/runs` (Swift `listByAgent`,
/// :304-390 — MOMO-653, openapi `listAgentRuns`).
///
/// Human-only, unlike the channel list. An agent hub is a person's view of what
/// one agent has been doing across the workspace, and there is no reading of
/// that page an agent credential needs.
///
/// ## The three refusals, and why each is the status it is
///
/// | condition | status |
/// |---|---|
/// | not a human principal | 403 — the surface is a person's |
/// | no such active agent in this workspace | 404 |
/// | a cursor that is not a run this caller can see | 400 |
///
/// The last one is the one worth stating: a bad cursor could be answered with an
/// empty page, and that reads as "you have reached the end" to a client that is
/// actually holding a handle to someone else's history. 400 says the handle is
/// wrong, which is the only true sentence available.
pub async fn list_by_agent(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, agent)): Path<(String, String)>,
    Query(query): Query<AgentRunHistoryQuery>,
) -> Result<Json<AgentRunSummaryPageResponse>, ApiError> {
    require_human(&principal, "human member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let cursor = match query
        .cursor
        .as_deref()
        .map(str::trim)
        .filter(|raw| !raw.is_empty())
    {
        Some(raw) => Some(path_uuid(raw, "invalid agent run cursor")?),
        None => None,
    };
    let limit = validated_run_limit(query.limit.as_deref());
    let member_id = principal.member_id;

    let (page, requesters) = settle_db(
        "agent_runs.list_by_agent",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // ADR-0229 D1-6 · R12 (#7168): the reader verdict comes first. An agent this
                // person may not see is the same 404 as one that does not exist, so an id
                // probe learns nothing.
                if !is_active_agent_in_tx(conn, workspace_id, agent_member_id).await?
                    || !momo_messaging::members_visible_to_viewer_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        &[agent_member_id],
                    )
                    .await?
                    .contains(&agent_member_id)
                {
                    return Ok(Err(ApiError::not_found("active agent not found")));
                }
                if let Some(cursor) = cursor {
                    if !agent_run_cursor_is_visible_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                        member_id,
                        cursor,
                    )
                    .await?
                    {
                        return Ok(Err(ApiError::bad_request("agent run cursor was not found")));
                    }
                }
                let page = list_agent_run_summaries_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    member_id,
                    cursor,
                    limit,
                )
                .await?;
                let ids: Vec<Uuid> = page.runs.iter().map(|run| run.id).collect();
                let requesters =
                    momo_agent::requesters_of_runs_in_tx(conn, workspace_id, member_id, &ids)
                        .await?;
                Ok(Ok((page, requesters)))
            })
        })
        .await,
    )?;

    Ok(Json(AgentRunSummaryPageResponse {
        runs: page
            .runs
            .iter()
            .map(|run| summary_dto(run, requesters.get(&run.id)))
            .collect(),
        next_cursor: page.next_cursor.map(|id| id.to_string()),
    }))
}

/// `GET /v1/workspaces/{ws}/agent-runs/{run}` (Swift `detail`, :393-434).
///
/// A 404 for a run that is not in this workspace and a **403** for one that is
/// but whose room the caller is not in. Collapsing the two into 404 would hide
/// less than it looks: under RLS a cross-tenant id is already invisible here, so
/// the only thing the 403 discloses is that a run the caller has an id for
/// belongs to a room they are not in — which is what they asked, and what a
/// client needs in order to say "이 작업은 다른 채널의 것입니다" rather than
/// "없는 작업입니다".
pub async fn detail(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, run)): Path<(String, String)>,
) -> Result<Json<AgentRunResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let run_id = path_uuid(&run, "invalid run id")?;
    let member_id = principal.member_id;
    let kind = principal.kind;

    let (run, spent, requester) = settle_db(
        "agent_runs.detail",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some((run, in_channel)) =
                    load_agent_run_with_visibility_in_tx(conn, workspace_id, run_id, member_id)
                        .await?
                else {
                    return Ok(Err(ApiError::not_found("agent run not found")));
                };
                if !can_read_run(kind, member_id, run.agent_member_id, in_channel) {
                    return Ok(Err(ApiError::forbidden(
                        "work run is not bound to this actor",
                    )));
                }
                // ADR-0201 v3 B12: a team-AI task run says what it has spent — this run's own
                // ledger sums (a run without a task row has none), read after the room check so
                // a caller the run is hidden from learns nothing.
                let spent =
                    momo_agent::team_ai_task::spent_by_run_in_tx(conn, workspace_id, &[run.id])
                        .await?
                        .remove(&run.id);
                let requester =
                    requesters_for_a_person_in_tx(conn, kind, workspace_id, member_id, &[run.id])
                        .await?
                        .remove(&run.id);
                Ok(Ok((run, spent, requester)))
            })
        })
        .await,
    )?;

    let mut response = run_response(&run);
    response.spent = spent.as_ref().map(AgentRunSpentDto::from);
    response.requested_by_member_id = requester.map(|id| id.to_string());
    Ok(Json(response))
}

/// 실행의 답에 싣는 시킨 사람 번호예요. 사람이 읽을 때만 찾아요. 에이전트의 자격이 받는 답은 그대로예요.
async fn requesters_for_a_person_in_tx(
    conn: &mut PgConnection,
    kind: PrincipalKind,
    workspace_id: Uuid,
    member_id: Uuid,
    run_ids: &[Uuid],
) -> Result<HashMap<Uuid, Uuid>, momo_db::DbError> {
    if kind != PrincipalKind::Human {
        return Ok(HashMap::new());
    }
    momo_agent::requesters_of_runs_in_tx(conn, workspace_id, member_id, run_ids).await
}

/// Swift `canReadRun` (:626-641).
///
/// Channel membership is the floor for everyone; above it the kinds differ. A
/// human in the room reads any run in it. An agent reads only **its own** run,
/// because an agent that could read a sibling's run could read the brief a
/// person wrote for a different agent. A work-host credential reads none: it
/// identifies a machine that executes sessions, and nothing it does requires the
/// run record.
///
/// Neither non-human branch is reachable today (`required_agent_scope` does not
/// list this route and work-host signing is confined to its own paths); they are
/// written because the alternative is a `true` that becomes wrong silently the
/// day one of those doors opens.
fn can_read_run(
    kind: PrincipalKind,
    principal_member_id: Uuid,
    run_agent_member_id: Uuid,
    has_channel_membership: bool,
) -> bool {
    if !has_channel_membership {
        return false;
    }
    match kind {
        PrincipalKind::Human => true,
        PrincipalKind::Agent => run_agent_member_id == principal_member_id,
        PrincipalKind::WorkHost => false,
    }
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/agent-runs/progress` (ADR-0200 D1/D3,
/// #3741).
///
/// What the work panel and the channel "working" line read INSTEAD of inferring
/// state from a client clock: for each hosted-agent run in the channel (mention
/// runs and work runs alike) the server's own `phase`, the delivery job's
/// `leaseState`, the `queuePosition` among the agent's claimable queue, and the
/// latest reported stage. A separate path from the legacy `agent-runs` list so
/// that list's wire (`type=work`, `AgentRunResponse`) does not change under the
/// clients that parse it.
///
/// Human members only, and only of this channel: a non-member gets the same 403 the
/// legacy list gives. The queue never names a run the viewer cannot see — runs ahead
/// in channels the viewer is not in are a count (`aheadTotal`) and nothing else. A guest
/// gets no number about a queue (ADR-0219 P-7).
///
/// `include=waiting` (ADR-0245 CQ7) adds the runs that wait for our own worker, whichever
/// agent they are of. Everybody in the room sees that they wait; how many jobs are ahead
/// (`turnsAhead`) goes to the person who asked and to nobody else.
pub async fn progress(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
    Query(query): Query<AgentRunProgressQuery>,
) -> Result<Json<AgentRunProgressPageResponse>, ApiError> {
    require_human(&principal, "human member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let active_only = match query.state.as_deref().map(str::trim) {
        None | Some("") | Some("all") => false,
        Some("active") => true,
        Some(_) => return Err(ApiError::bad_request("state must be active or all")),
    };
    let with_waiting = parse_progress_include(query.include.as_deref())?;
    let limit = validated_run_limit(query.limit.as_deref());
    let member_id = principal.member_id;
    let now = Utc::now();
    let ask = ProgressAsk::of(&state, with_waiting);

    let rows = settle_db(
        "agent_runs.progress",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if !is_active_channel_member_in_tx(conn, channel_id, member_id).await? {
                    return Ok(Err(ApiError::forbidden("not an active channel member")));
                }
                let waiting: Vec<Uuid> = if with_waiting {
                    let queued =
                        queued_channel_runs_in_tx(conn, workspace_id, channel_id, limit).await?;
                    momo_outbox::runs_with_worker_job_in_tx(conn, workspace_id, &queued)
                        .await?
                        .into_iter()
                        .collect()
                } else {
                    Vec::new()
                };
                let base = list_channel_run_progress_base_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    active_only,
                    &waiting,
                    limit,
                )
                .await?;
                let (rows, _) =
                    assemble_progress_in_tx(conn, workspace_id, member_id, ask, base, now).await?;
                Ok(Ok(rows))
            })
        })
        .await,
    )?;

    Ok(Json(AgentRunProgressPageResponse {
        runs: rows
            .into_iter()
            .map(|(row, bundle, invoker, requester)| progress_dto(&row, bundle, invoker, requester))
            .collect(),
    }))
}

/// What this server has open, and what the request asked for, as far as a progress row goes.
struct ProgressAsk {
    state: AppState,
    /// ADR-0222: projects are open.
    projects: bool,
    /// ADR-0162 증보 22 (#8092): wake addresses are open.
    wake: bool,
    /// ADR-0162 증보 27 (#8092): how an agent can be told again that it is called.
    recall: super::agent_recall::Ways,
    /// ADR-0162 증보 30 (#8092): what may wake an agent here, for saying that one is asleep.
    asleep: super::agent_asleep::Open,
    /// `include=waiting`.
    with_waiting: bool,
}

impl ProgressAsk {
    fn of(state: &AppState, with_waiting: bool) -> Self {
        ProgressAsk {
            state: state.clone(),
            projects: state.projects_enabled,
            wake: state.agent_wake.is_some(),
            recall: super::agent_recall::Ways::of(state),
            asleep: super::agent_asleep::Open::of(state),
            with_waiting,
        }
    }
}

/// Join run-side progress facts with the delivery job's lease and the agent's
/// claimable queue — the half that lives in `momo-outbox`, read with the claim's
/// own predicate and handed to the pure assembly as plain facts (momo-agent owns
/// no outbox SQL). Shared by the channel read and the workspace "running now"
/// read so a row's `phase`, `leaseState` and `queuePosition` mean one thing.
///
/// Each row comes with its `bundle` (ADR-0186 v6 R-f): one approval of the run, read
/// for `member_id` as of `now` (`routes::run_bundle`). Beside the rows: whether the viewer is a
/// guest, which is what took the numbers off them.
async fn assemble_progress_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    ask: ProgressAsk,
    base: Vec<RunProgressBase>,
    now: chrono::DateTime<Utc>,
) -> Result<(Vec<ProgressItem>, bool), momo_db::DbError> {
    let guest = momo_db::guest::is_guest_in_tx(conn, workspace_id, member_id).await?;
    let (asked, turns_ahead) = if ask.with_waiting && !guest {
        let (asked, turns_ahead) = turns_ahead_in_tx(conn, workspace_id, member_id, &base).await?;
        (Some(asked), turns_ahead)
    } else {
        (None, HashMap::new())
    };

    let wanting_job: Vec<(Uuid, Uuid)> = base
        .iter()
        .filter(|run| matches!(run.summary.status, RunStatus::Queued | RunStatus::Running))
        .map(|run| (run.summary.id, run.agent_member_id))
        .collect();
    let jobs = job_facts_in_tx(conn, workspace_id, &wanting_job).await?;

    let waiting_agents: std::collections::HashSet<Uuid> = base
        .iter()
        .filter(|run| {
            run.summary.status == RunStatus::Queued
                && jobs.get(&run.summary.id).is_some_and(|job| !job.leased)
        })
        .map(|run| run.agent_member_id)
        .collect();
    let mut queue: Vec<QueueEntry> = Vec::new();
    for agent in waiting_agents {
        let claimable = momo_outbox::list_claimable_hosted_jobs_in_tx(
            conn,
            workspace_id,
            agent,
            PROGRESS_QUEUE_LIMIT,
        )
        .await
        .map_err(momo_db::DbError::from)?;
        queue.extend(
            claimable
                .iter()
                .filter_map(|job| QueueEntry::from_payload(job.id, agent, &job.payload)),
        );
    }
    // One read of the viewer's rooms answers both questions the assembly asks: which runs
    // ahead in the queue may be named, and whether the approval a run is parked on was
    // raised in a room the viewer is in (`approvalId` and its deadline follow the `bundle`'s
    // rule, not the run's: the approval's room need not be the run's).
    let named_channels: Vec<Uuid> = queue
        .iter()
        .map(|entry| entry.channel_id)
        .chain(base.iter().filter_map(|run| run.approval_channel_id))
        .collect::<std::collections::HashSet<_>>()
        .into_iter()
        .collect();
    let visible = visible_channels_in_tx(conn, workspace_id, member_id, &named_channels).await?;

    let rows = assemble_run_progress(base, &jobs, &queue, &turns_ahead, &visible, guest);
    let run_ids: Vec<Uuid> = rows.iter().map(|row| row.summary.id).collect();
    let mut bundles =
        run_bundles_in_tx(conn, &ask.state, workspace_id, member_id, &run_ids, now).await?;
    // ADR-0201 v3 B12 (#4968): the run's own ledger sums, for a team-AI task run only — one
    // grouped read for the whole page, keyed by run id and by nothing else.
    let mut spent =
        momo_agent::team_ai_task::spent_by_run_in_tx(conn, workspace_id, &run_ids).await?;
    // #6760 fix2 (ADR-0162 증보 13 PX3, the people's side): who called a member's own external
    // connection's run — from the stored trigger author, the agent's owner and the forward record.
    // Absent for every other agent's run.
    let mut invokers =
        momo_agent::teammate_call::run_invokers_in_tx(conn, workspace_id, member_id, &run_ids)
            .await?;
    let requesters =
        momo_agent::requesters_of_runs_in_tx(conn, workspace_id, member_id, &run_ids).await?;
    // ADR-0222 증보 2026-12-22 K6: the viewer sees every run here, not every run's work item.
    let item_numbers = visible_item_numbers_in_tx(
        conn,
        workspace_id,
        Reach::App {
            projects: ask.projects,
        },
        member_id,
        rows.iter().filter_map(|row| row.work_item_id),
    )
    .await?;
    let queued = QueuedCalls {
        // Judged by itself and not by `queue_position`, which an agent that rests between two access tokens does not have.
        untaken: rows
            .iter()
            .filter(|row| !guest && row.phase == RunPhase::Queued)
            .map(|row| (row.summary.id, row.agent_member_id))
            .collect(),
        in_line: rows
            .iter()
            .filter(|row| !guest && row.queue_position.is_some())
            .map(|row| row.agent_member_id)
            .collect(),
        asked,
    };
    let said = said_of_queued_calls_in_tx(
        conn,
        workspace_id,
        member_id,
        (ask.wake, ask.recall, ask.asleep),
        queued,
    )
    .await?;
    let rows = rows
        .into_iter()
        .map(|mut row| {
            row.recall = said.recalls.get(&row.summary.id).copied();
            row.asleep = said.asleep.get(&row.summary.id).copied();
            row.waiting_reason = row
                .queue_position
                .and_then(|_| said.reasons.get(&row.agent_member_id).copied());
            row.spent = spent.remove(&row.summary.id);
            row.work_item_number = row
                .work_item_id
                .and_then(|item| item_numbers.get(&item).copied());
            let bundle = bundles.remove(&row.summary.id);
            // A concurrent vote may also have changed which card the run is waiting for.
            if !row.approval_id.is_some_and(|id| {
                bundle
                    .as_ref()
                    .is_some_and(|b| b.approval_id == id.to_string())
            }) {
                row.approval_id = None;
                row.approval_expires_at = None;
            }
            let invoker = invokers.remove(&row.summary.id);
            let requester = requesters.get(&row.summary.id).copied();
            (row, bundle, invoker, requester)
        })
        .collect();
    Ok((rows, guest))
}

/// A progress row with what the route reads beside it.
type ProgressItem = (
    RunProgressRow,
    Option<AgentRunBundleDto>,
    Option<momo_agent::teammate_call::RunInvoker>,
    // 시킨 사람의 번호
    Option<Uuid>,
);

/// The calls of one answer that nobody has taken.
struct QueuedCalls {
    /// `(run, agent)`.
    untaken: Vec<(Uuid, Uuid)>,
    /// The agents that could take one now.
    in_line: HashSet<Uuid>,
    /// Which of them the viewer asked for, where that has been read already.
    asked: Option<HashSet<Uuid>>,
}

/// What [`said_of_queued_calls_in_tx`] answers.
struct SaidOfQueuedCalls {
    /// By agent.
    reasons: HashMap<Uuid, momo_agent::wake_state::WaitingReason>,
    /// By run.
    recalls: HashMap<Uuid, momo_agent::RecallOffer>,
    /// By run.
    asleep: HashMap<Uuid, momo_agent::wake_state::Asleep>,
}

/// What the viewer is told of calls nobody has taken: why one may still wait, by agent, to whoever manages its connection
/// (ADR-0162 증보 22 WK9), and by run whether its agent may be called again (증보 27) and whether it is asleep (증보 30), to them and
/// to whoever made the call. Who the viewer is comes first: for everybody else nothing more is read. No statement here is run once for each run or each agent.
async fn said_of_queued_calls_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: Uuid,
    (wake, recall, open): (bool, super::agent_recall::Ways, super::agent_asleep::Open),
    calls: QueuedCalls,
) -> Result<SaidOfQueuedCalls, momo_db::DbError> {
    let in_line = if wake { calls.in_line } else { HashSet::new() };
    let mut offered = calls.untaken;
    let agents: HashSet<Uuid> = offered.iter().map(|(_, agent)| *agent).collect();
    let agents: Vec<Uuid> = agents.union(&in_line).copied().collect();
    let managed =
        momo_agent::agents_with_connection_managed_by_in_tx(conn, workspace_id, &agents, viewer)
            .await?;
    // Whoever manages every one of them need not have asked for any.
    let others: Vec<Uuid> = offered
        .iter()
        .filter(|(_, agent)| !managed.contains(agent))
        .map(|(run, _)| *run)
        .collect();
    let asked = match calls.asked {
        Some(asked) => asked,
        None => active_runs_asked_by_in_tx(conn, workspace_id, viewer, &others).await?,
    };
    offered.retain(|(run, agent)| managed.contains(agent) || asked.contains(run));
    let in_line: Vec<Uuid> = in_line.intersection(&managed).copied().collect();

    let agents: HashSet<Uuid> = offered.iter().map(|(_, agent)| *agent).collect();
    let agents: HashSet<Uuid> = agents.into_iter().chain(in_line.iter().copied()).collect();
    let agents: Vec<Uuid> = agents.into_iter().collect();
    let wakes = super::agent_wake::AgentWakes::read_in_tx(conn, workspace_id, &agents).await?;
    let reasons =
        super::agent_wake::waiting_reasons_in_tx(conn, workspace_id, &in_line, &wakes).await?;
    let untaken = super::agent_recall::untaken_in_tx(conn, workspace_id, &offered, &wakes).await?;
    let recalls =
        super::agent_recall::offers_in_tx(recall, conn, workspace_id, &offered, &wakes, &untaken)
            .await?;
    let asleep =
        super::agent_asleep::asleep_in_tx(open, conn, workspace_id, &offered, &wakes, &untaken)
            .await?;
    Ok(SaidOfQueuedCalls {
        reasons,
        recalls,
        asleep,
    })
}

/// How many jobs are ahead of each run **this viewer** asked for and still waits for. The count is
/// not even made for anybody else's run, or for a guest. With them, which of the queued runs those are.
async fn turns_ahead_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    base: &[RunProgressBase],
) -> Result<(HashSet<Uuid>, HashMap<Uuid, i64>), momo_db::DbError> {
    let mut waiting: Vec<(Uuid, Uuid)> = base
        .iter()
        .filter(|run| run.summary.status == RunStatus::Queued)
        .map(|run| (run.summary.id, run.agent_member_id))
        .collect();
    let ids: Vec<Uuid> = waiting.iter().map(|(run, _)| *run).collect();
    let mine = active_runs_asked_by_in_tx(conn, workspace_id, member_id, &ids).await?;
    waiting.retain(|(run, _)| mine.contains(run));
    let ahead = momo_outbox::turns_ahead_for_runs_in_tx(conn, workspace_id, &waiting).await?;
    Ok((mine, ahead))
}

/// `?include=` of the two progress reads: `waiting` or nothing. Any other value is a 400, so a typo is
/// never silently read as "nothing extra".
fn parse_progress_include(raw: Option<&str>) -> Result<bool, ApiError> {
    let mut with_waiting = false;
    for part in raw.unwrap_or("").split(',').map(str::trim) {
        match part {
            "" => {}
            "waiting" => with_waiting = true,
            _ => return Err(ApiError::bad_request("include must be waiting")),
        }
    }
    Ok(with_waiting)
}

/// The pending delivery job behind each `(run, agent)`, keyed by run id.
async fn job_facts_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    runs: &[(Uuid, Uuid)],
) -> Result<std::collections::HashMap<Uuid, JobFacts>, momo_db::DbError> {
    Ok(
        momo_outbox::pending_job_facts_for_runs_in_tx(conn, workspace_id, runs)
            .await
            .map_err(momo_db::DbError::from)?
            .into_iter()
            .map(|fact| {
                (
                    fact.run_id,
                    JobFacts {
                        job_id: fact.job_id,
                        leased: fact.leased,
                        lease_live: fact.lease_live,
                    },
                )
            })
            .collect(),
    )
}

fn progress_dto(
    row: &RunProgressRow,
    bundle: Option<AgentRunBundleDto>,
    invoker: Option<momo_agent::teammate_call::RunInvoker>,
    requested_by: Option<Uuid>,
) -> AgentRunProgressDto {
    AgentRunProgressDto {
        requested_by_member_id: requested_by.map(|id| id.to_string()),
        invoker_relation: invoker
            .as_ref()
            .map(|invoker| invoker.relation.as_wire().to_string()),
        invoker_display_name: invoker.as_ref().map(|invoker| invoker.display_name.clone()),
        forwarded_by_owner: invoker
            .as_ref()
            .and_then(|invoker| invoker.forwarded_by_owner.then_some(true)),
        id: row.summary.id.to_string(),
        channel_id: row.summary.channel_id.to_string(),
        agent_member_id: row.agent_member_id.to_string(),
        trigger_message_id: row.summary.trigger_message_id.map(|id| id.to_string()),
        trigger_summary: row.summary.trigger_summary.clone(),
        status: row.summary.status.as_db_label().to_string(),
        phase: row.phase.as_wire().to_string(),
        lease_state: row.lease_state.as_wire().to_string(),
        step_count: row.step_count,
        claimed_at_ms: row.claimed_at.map(epoch_ms),
        latest_stage: row.latest_stage.clone(),
        last_event_at_ms: row.last_event_at.map(epoch_ms),
        approval_id: row.approval_id.map(|id| id.to_string()),
        approval_expires_at_ms: row.approval_expires_at.map(epoch_ms),
        bundle,
        spent: row.spent.as_ref().map(AgentRunSpentDto::from),
        end_reason: row.end_reason.clone(),
        queue_position: row.queue_position,
        ahead_total: row.queue_position.map(|_| row.ahead_total),
        ahead: row
            .ahead
            .iter()
            .map(|ahead| AheadRunDto {
                run_id: ahead.run_id.to_string(),
                channel_id: ahead.channel_id.to_string(),
            })
            .collect(),
        turns_ahead: row.turns_ahead,
        waiting_reason: row.waiting_reason.map(|reason| reason.as_wire()),
        can_recall: (row.recall == Some(RecallOffer::Now)).then_some(true),
        recall_at_ms: match row.recall {
            Some(RecallOffer::From(at)) => Some(epoch_ms(at)),
            _ => None,
        },
        asleep: (row.asleep == Some(Asleep::Now)).then_some(true),
        asleep_at_ms: match row.asleep {
            Some(Asleep::From(at)) => Some(epoch_ms(at)),
            _ => None,
        },
        plan_done: row.plan.map(|plan| plan.done),
        plan_total: row.plan.map(|plan| plan.total),
        result: row.result.as_ref().map(result_dto),
        has_work_item: row.work_item_id.is_some(),
        work_item_number: row.work_item_number,
        started_at_ms: row.summary.started_at.map(epoch_ms),
        finished_at_ms: row.summary.finished_at.map(epoch_ms),
        created_at_ms: epoch_ms(row.summary.created_at),
        updated_at_ms: epoch_ms(row.summary.updated_at),
    }
}

/// ADR-0222 증보 2026-12-22 K6: the team board's reducers over the same stored report, so the
/// card under the message and the board never tell two results of one run.
fn result_dto(result: &RunResultFacts) -> AgentRunResultDto {
    let report = result.agent_report.as_ref();
    let (pr_url, branch) = reported_pr_and_branch(report);
    AgentRunResultDto {
        agent_reported: agent_reported(report),
        pr_url,
        branch,
        message_id: result.message_id.map(|id| id.to_string()),
    }
}

/// `GET /v1/workspaces/{ws}/agent-runs?state=active` — "running now"
/// (ADR-0200 증보 2026-10-15 R1, #3847; ADR-0202 D2).
///
/// Every non-terminal run (`queued` · `running` · `awaiting_approval` ·
/// `paused`; `claimed` is the derived phase of a leased `queued` run) in a
/// channel the caller is an **active member** of — unarchived, not left; a DM's
/// runs are its two people's — newest first, in the same row shape as the
/// channel progress read. Every agent kind and every trigger is listed: the
/// channel read narrows to hosted agents because the ledger is theirs, this one
/// answers "what is running" and must not hide a managed agent's work.
///
/// `scope=mine` narrows to runs the caller requested (a mention run's trigger
/// author, a work run's `agent.work.queued` actor); membership still applies on
/// top. `scope=team` (default) is everything visible.
///
/// `agents[]` is the per-agent concurrency: `visible.*` counts the WHOLE visible
/// set in that scope (never just this page), `activeTotal` is the agent's
/// non-terminal runs in the whole workspace as one number — the same class of
/// leak as `aheadTotal` and nothing more. An agent with no visible run is not
/// listed. There is still no workspace-wide queue: no run of a channel the
/// caller cannot see is named anywhere. A guest gets neither `activeTotal` nor any number
/// about a queue (ADR-0219 P-7).
///
/// The rows are the same with `include=waiting` (runs that wait are here already); a run the caller
/// asked for says how many are ahead of it (`turnsAhead`, ADR-0245 CQ7).
///
/// | condition | status |
/// |---|---|
/// | not a human principal | 403 |
/// | `state` other than `active`, `scope` other than `mine`/`team`, `include` other than `waiting` | 400 |
/// | a cursor that is not a run in a channel the caller can see | 400 |
pub async fn active(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Query(query): Query<AgentRunActiveQuery>,
) -> Result<Json<AgentRunActivePageResponse>, ApiError> {
    require_human(&principal, "human member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    match query.state.as_deref().map(str::trim) {
        None | Some("") | Some("active") => {}
        Some(_) => return Err(ApiError::bad_request("only state=active is supported")),
    }
    let scope = match query.scope.as_deref().map(str::trim) {
        None | Some("") | Some("team") => ActiveRunScope::Team,
        Some("mine") => ActiveRunScope::Mine,
        Some(_) => return Err(ApiError::bad_request("scope must be mine or team")),
    };
    let with_waiting = parse_progress_include(query.include.as_deref())?;
    let cursor = match query
        .cursor
        .as_deref()
        .map(str::trim)
        .filter(|raw| !raw.is_empty())
    {
        Some(raw) => Some(path_uuid(raw, "invalid agent run cursor")?),
        None => None,
    };
    let limit = validated_active_run_limit(query.limit.as_deref());
    let member_id = principal.member_id;
    let now = Utc::now();
    let ask = ProgressAsk::of(&state, with_waiting);

    let (rows, next_cursor, counts, totals, claimed) = settle_db(
        "agent_runs.active",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let after = match cursor {
                    Some(cursor) => {
                        match active_run_cursor_in_tx(conn, workspace_id, member_id, cursor).await?
                        {
                            Some(position) => Some(position),
                            None => {
                                return Ok(Err(ApiError::bad_request(
                                    "agent run cursor was not found",
                                )))
                            }
                        }
                    }
                    None => None,
                };
                let (base, next_cursor) = list_active_run_progress_base_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    scope,
                    after,
                    limit,
                )
                .await?;
                let (rows, guest) =
                    assemble_progress_in_tx(conn, workspace_id, member_id, ask, base, now).await?;

                let counts =
                    visible_active_run_counts_in_tx(conn, workspace_id, member_id, scope).await?;
                let totals = if guest {
                    None
                } else {
                    let agents: Vec<Uuid> =
                        counts.iter().map(|count| count.agent_member_id).collect();
                    Some(workspace_active_run_totals_in_tx(conn, workspace_id, &agents).await?)
                };
                // `claimed` is not a status: it is a `queued` run whose delivery
                // job is leased — the same derivation `assemble_run_progress`
                // makes per row, applied to every visible queued run (not just
                // this page's) so the count does not depend on `limit`.
                let queued: Vec<(Uuid, Uuid)> = counts
                    .iter()
                    .flat_map(|count| {
                        count
                            .queued_run_ids
                            .iter()
                            .map(move |run| (*run, count.agent_member_id))
                    })
                    .collect();
                let jobs = job_facts_in_tx(conn, workspace_id, &queued).await?;
                let mut claimed: std::collections::HashMap<Uuid, i64> =
                    std::collections::HashMap::new();
                for (run, agent) in &queued {
                    if jobs.get(run).is_some_and(|job| job.leased) {
                        *claimed.entry(*agent).or_default() += 1;
                    }
                }
                Ok(Ok((rows, next_cursor, counts, totals, claimed)))
            })
        })
        .await,
    )?;

    let agents = counts
        .iter()
        .map(|count| {
            let claimed = claimed.get(&count.agent_member_id).copied().unwrap_or(0);
            AgentRunActiveCountsDto {
                agent_member_id: count.agent_member_id.to_string(),
                visible: AgentRunVisibleCountsDto {
                    queued: count.queued - claimed,
                    claimed,
                    running: count.running,
                    awaiting_approval: count.awaiting_approval,
                    paused: count.paused,
                },
                // At least the visible runs: they are part of the workspace total,
                // and a run that settled between the two statements must not make
                // the total read smaller than what is on screen.
                active_total: totals.as_ref().map(|totals| {
                    totals
                        .get(&count.agent_member_id)
                        .copied()
                        .unwrap_or(0)
                        .max(count.queued + count.running + count.awaiting_approval + count.paused)
                }),
            }
        })
        .collect();

    Ok(Json(AgentRunActivePageResponse {
        runs: rows
            .into_iter()
            .map(|(row, bundle, invoker, requester)| progress_dto(&row, bundle, invoker, requester))
            .collect(),
        agents,
        next_cursor: next_cursor.map(|id| id.to_string()),
    }))
}

/// `GET /v1/workspaces/{ws}/agent-runs/{run}/events` (ADR-0200 D2, #3741).
///
/// The run event ledger, whole (it is capped at 200 rows, so there is no cursor to
/// resume from and no raw sequence to leak), oldest first. A run that is not in
/// this workspace, and a run whose channel the caller is not an active member of,
/// are the same **404** — the answer is no existence oracle.
///
/// A row's `approvalId` — and with it that row's `actorMemberId` and `code` — is told to a
/// caller only under the rule `AgentRunProgress.approvalId` follows: they are an active member
/// of the approval's own channel and can read the card within their history. The row
/// itself (`ordinal`, `kind`, `createdAtMs`) stays, and a row that names no approval is as it
/// was.
pub async fn events(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, run)): Path<(String, String)>,
    Query(query): Query<AgentRunEventsQuery>,
) -> Result<Json<AgentRunEventsResponse>, ApiError> {
    require_human(&principal, "human member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let run_id = path_uuid(&run, "invalid run id")?;
    let include = parse_run_event_include(query.include.as_deref())?;
    let member_id = principal.member_id;

    let ledger = settle_db(
        "agent_runs.events",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match list_run_ledger_in_tx(conn, workspace_id, run_id, member_id, include).await? {
                    Some(mut ledger) => {
                        redact_unseen_approvals_in_tx(
                            conn,
                            workspace_id,
                            member_id,
                            &mut ledger.events,
                        )
                        .await?;
                        Ok(Ok(ledger))
                    }
                    None => Ok(Err(ApiError::not_found("agent run not found"))),
                }
            })
        })
        .await,
    )?;

    Ok(Json(AgentRunEventsResponse {
        run_id: run_id.to_string(),
        events: ledger
            .events
            .iter()
            .map(|event| AgentRunEventDto {
                ordinal: event.ordinal,
                kind: event.kind.clone(),
                stage: event.stage.clone(),
                code: event.code.clone(),
                approval_id: event.approval_id.map(|id| id.to_string()),
                actor_member_id: event.actor_member_id.map(|id| id.to_string()),
                tool: event.tool.clone(),
                duration_ms: event.duration_ms,
                activity: event.activity.as_ref().map(|activity| AgentRunActivityDto {
                    id: activity.id.clone(),
                    kind: activity.kind.clone(),
                    label: activity.label.clone(),
                    status: activity.status.clone(),
                    n: activity.n,
                    started_at_ms: epoch_ms(activity.started_at),
                }),
                plan: event.plan.as_ref().map(|steps| {
                    steps
                        .iter()
                        .map(|step| AgentRunPlanStepDto {
                            text: step.text.clone(),
                            status: step.status.clone(),
                        })
                        .collect()
                }),
                created_at_ms: epoch_ms(event.created_at),
            })
            .collect(),
        tool_tally: ledger.tool_tally.map(|tally| {
            tally
                .into_iter()
                .map(|row| AgentRunToolTallyDto {
                    tool: row.tool,
                    ok: row.ok,
                    error: row.error,
                    duration_ms_sum: row.duration_ms_sum,
                })
                .collect()
        }),
        tool_call_rows_capped: ledger.tool_call_rows_capped,
        activity_tally: ledger.activity_tally.map(|tally| {
            tally
                .into_iter()
                .map(|row| AgentRunActivityTallyDto {
                    kind: row.kind,
                    completed: row.completed,
                    failed: row.failed,
                })
                .collect()
        }),
        activity_rows_trimmed: ledger.activity_rows_trimmed,
    }))
}

/// `?include=` of the ledger read: a comma-separated subset of the closed set
/// `{doorbell, tools, activity}` (ADR-0200 증보 2026-10-14 / 2026-10-15 T4 / 증보 7 7-7).
/// Blank parts are ignored and a repeat is harmless; any other value is a 400, so a typo is
/// never silently read as "nothing extra". `activity` is what opens the agent-reported
/// `activity` / `plan` rows; without it not one of them is returned.
fn parse_run_event_include(raw: Option<&str>) -> Result<RunEventInclude, ApiError> {
    let mut include = RunEventInclude::default();
    for part in raw.unwrap_or("").split(',').map(str::trim) {
        match part {
            "" => {}
            "doorbell" => include.doorbell = true,
            "tools" => include.tools = true,
            "activity" => include.activity = true,
            _ => {
                return Err(ApiError::bad_request(
                    "include must be doorbell, tools, activity or a comma-separated mix of them",
                ))
            }
        }
    }
    Ok(include)
}

fn summary_dto(row: &AgentRunSummaryRow, requested_by: Option<&Uuid>) -> AgentRunSummaryDto {
    AgentRunSummaryDto {
        requested_by_member_id: requested_by.map(Uuid::to_string),
        id: row.id.to_string(),
        channel_id: row.channel_id.to_string(),
        trigger_message_id: row.trigger_message_id.map(|id| id.to_string()),
        trigger_summary: row.trigger_summary.clone(),
        status: row.status.as_db_label().to_string(),
        end_reason: row.end_reason.clone(),
        started_at_ms: row.started_at.map(epoch_ms),
        finished_at_ms: row.finished_at.map(epoch_ms),
        created_at_ms: epoch_ms(row.created_at),
        updated_at_ms: epoch_ms(row.updated_at),
    }
}

// ---------------------------------------------------------------------------
// cancel (goal SRV-C2 — ADR-0132 D1)
// ---------------------------------------------------------------------------

/// The line the channel sees when a person stops a run (Swift :545).
///
/// A `system` message rather than a reply from the agent, because the agent did
/// not say this — and it is written at all because a run that simply goes quiet
/// is indistinguishable from a run that is thinking. The stop has to be visible
/// to the room, not just to the person who tapped it.
///
/// The verb is 「중단」, the same word the stop button, the receipt and the run's
/// end reason use (`runCancel.ts` · `runPhase.ts`): one event, one word (#5079).
/// This sentence used to say 「중지」, so the room read a different word than the
/// person who had just pressed 「실행 중단」.
const CANCEL_SYSTEM_LINE: &str = "사람이 실행을 중단했어요.";

/// `message.props.kind` (Swift :532) — what a client switches on to render the
/// line as a stop rather than as generic system chatter. On the server-only list
/// (`messages::SERVER_ONLY_PROPS_KINDS`, #5566), so a member's own send cannot carry it.
pub(crate) const CANCEL_PROPS_KIND: &str = "agent_run_cancelled";

const CANCEL_AUDIT_ACTION: &str = "agent.run.cancelled";
const CANCEL_AUDIT_SCHEMA: &str = "momo.agent_run.cancelled.v1";

/// The 409 a stop gets for a run that is not something a stop can act on, naming the status it has.
fn run_already(status: RunStatus) -> ApiError {
    ApiError::new(
        StatusCode::CONFLICT,
        format!("agent run is already {}", status.as_db_label()),
    )
}

/// `agent_run.error.code` (Swift :492). The run ended, and this is *why* — an
/// error object that names a person's decision rather than a failure, which is
/// what keeps a cancelled run out of any "what broke" reading of the column.
const CANCEL_ERROR_CODE: &str = "human_cancelled";

/// How often a stop is run when the database picks it as the victim of a deadlock: the first time, and once more.
///
/// A stop takes the run and then the cards that wait on it; a decision on such a card takes the card and then the run.
/// Pressed in the same moment one of the two is undone. A decision is run once more then (`approvals::decide`), and so
/// is a stop: it is one transaction with no effect outside the database, and finds the run as the other left it.
const CANCEL_ATTEMPTS: u32 = 2;

/// `POST /v1/workspaces/{ws}/agent-runs/{run}/cancel` (Swift `cancel`, :437-607).
///
/// ## Who may stop a run
///
/// A **human principal** who is an **active member of the run's channel** — not
/// the agent's owner, not a workspace admin. That is ADR-0132's 휴먼 정지권 as
/// Swift implements it (:453-459), and the reason it is the room rather than the
/// hierarchy is that the room is who is being interrupted: an agent looping in a
/// channel is everyone-in-that-channel's problem, and making them find an owner
/// first is how a runaway keeps running.
///
/// The human half is `require_human`; the room half is read in the same
/// statement as the row lock (`lock_run_for_cancel_in_tx`).
///
/// ## Idempotent, and what that costs
///
/// A run that is **already `cancelled`** answers 200 with the same body — the
/// caller asked for a stopped run and is holding one. Crucially the idempotent
/// path performs **no writes**, so a double-tap does not append a second system
/// line, a second audit row, or re-retire jobs. Any other terminal status is a
/// 409 carrying the status it actually has, because "already succeeded" is not
/// "stopped" and answering 200 would tell a person their stop worked when what
/// really happened is that the agent finished first. The one exception is a
/// `failed` run whose team-AI task is still active (`CancellableRun::is_stoppable`): it is
/// not over, so a stop is taken.
///
/// ## What the transaction settles
///
/// The run row, the queued jobs, the pending approvals, the channel line, its
/// broadcast and the audit row commit **together**. That ordering is the whole
/// point: a cancelled run whose job survived is an instruction that will still
/// be executed, and a retired job whose run survived is an agent that can never
/// answer. Neither state is reachable from here.
pub async fn cancel(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, run)): Path<(String, String)>,
) -> Result<Json<AgentRunCancelResponse>, ApiError> {
    require_human(&principal, "human member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let run_id = path_uuid(&run, "invalid run id")?;
    let member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let message_refs_enabled = state.message_refs_enabled;

    let mut attempt = 1;
    let stopped = loop {
        let stopped = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                cancel_in_tx(
                    conn,
                    CancelInput {
                        workspace_id,
                        run_id,
                        member_id,
                        via_token_id,
                        message_refs_enabled,
                    },
                )
                .await
            })
        })
        .await;
        match &stopped {
            Err(error) if attempt < CANCEL_ATTEMPTS && is_deadlock_victim(error) => {
                attempt += 1;
                tracing::warn!(
                    run_id = %run_id,
                    "a stop was the victim of a deadlock; running it once more"
                );
            }
            _ => break stopped,
        }
    };
    let linked_session_ids = settle_db("agent_runs.cancel", stopped)?;

    Ok(Json(AgentRunCancelResponse {
        run_id: run_id.to_string(),
        status: RunStatus::Cancelled.as_db_label().to_string(),
        linked_work_session_ids: linked_session_ids
            .iter()
            .map(Uuid::to_string)
            .collect::<Vec<_>>(),
        // Never `true`: momo does not kill a work session on a run cancel, and
        // Swift does not either (:604). The `work.control` kill path is a
        // separate, separately-authorized act.
        work_sessions_terminated: false,
    }))
}

struct CancelInput {
    workspace_id: Uuid,
    run_id: Uuid,
    member_id: Uuid,
    via_token_id: Option<Uuid>,
    message_refs_enabled: bool,
}

/// The cancel's whole transaction, rejection-before-write like every handler in
/// this file. Returns the linked work-session ids the response reports.
async fn cancel_in_tx(conn: &mut PgConnection, input: CancelInput) -> DbRejectable<Vec<Uuid>> {
    let CancelInput {
        workspace_id,
        run_id,
        member_id,
        via_token_id,
        message_refs_enabled,
    } = input;

    // ---- rejections, all before the first write ----------------------------
    let Some(run) = lock_run_for_cancel_in_tx(conn, workspace_id, run_id, member_id).await? else {
        return Ok(Err(ApiError::not_found("agent run not found")));
    };
    if !run.caller_is_channel_member {
        return Ok(Err(ApiError::forbidden(
            "active human channel member required",
        )));
    }
    let already_cancelled = run.status == RunStatus::Cancelled;
    // `is_stoppable` is `is_cancellable` plus one case (#5029): a `failed` run whose team-AI task is
    // still active is not over.
    if !already_cancelled && !run.is_stoppable() {
        return Ok(Err(run_already(run.status)));
    }

    // Read before the idempotent early-return, exactly as Swift does (:466-489):
    // a repeat call reports the same linked sessions the first one did, rather
    // than an empty list that would read as "there were none".
    let linked = linked_work_session_ids_in_tx(conn, workspace_id, run_id).await?;
    if already_cancelled {
        return Ok(Ok(linked));
    }

    // ---- writes ------------------------------------------------------------
    let linked_json: Vec<String> = linked.iter().map(Uuid::to_string).collect();

    // ADR-0245 CQ2-7: the run, the channel's counter, messages, jobs. The line below needs the counter, and the
    // cleanup before it takes the run's job and the asker's message — both of which a message that is being
    // written in this room at this moment may want while it holds the counter.
    momo_messaging::lock_channel_counter_in_tx(conn, run.channel_id).await?;
    let only_asks = super::dm_agents::run_only_asks_in_tx(conn, workspace_id, run_id).await?;
    if only_asks {
        super::dm_agents::say_who_takes_it_back_in_tx(conn, workspace_id, run_id, member_id)
            .await?;
    }
    let cancelled = cancel_run_and_cleanup_in_tx(
        conn,
        workspace_id,
        run.channel_id,
        run.agent_member_id,
        run_id,
        &json!({
            "code": CANCEL_ERROR_CODE,
            "cancelled_by": member_id.to_string(),
            "linked_work_session_ids": linked_json,
            "work_sessions_terminated": false,
        }),
        message_refs_enabled,
    )
    .await?;
    if !cancelled {
        // The row was locked and read as cancellable a few statements ago. The one way a no-op is not a
        // bug is the widened arm (#5029): the read judged "a task is still active" on the snapshot it
        // took before it got the lock, the statement judges it on a snapshot of its own, and a task that
        // ended in between — the worker's closing transaction committed while this stop waited for the
        // lock, or a close that takes no run lock — shows only to the statement. The run has left the
        // stoppable set: say what it is now, like any other finished run (review r1 L-1). If the facts
        // still call it stoppable, the guard and the read disagree — a bug in one of them, not a client
        // outcome — and surfacing a 500 beats reporting a cancellation that never happened.
        return match lock_run_for_cancel_in_tx(conn, workspace_id, run_id, member_id).await? {
            Some(now) if !now.is_stoppable() => Ok(Err(run_already(now.status))),
            _ => Err(momo_db::DbError::from(sqlx::Error::RowNotFound)),
        };
    }

    // The system line goes through the message spine, so it takes a real
    // `channel_seq` bump and its broadcast is emitted by the same
    // `emit_outbox` every other message uses. Swift hand-rolls the INSERT and
    // the publish here (:527-571); doing that in Rust would put a second
    // `INSERT INTO message` in the workspace and break invariant #3's single
    // egress for a line that is in every other respect an ordinary message.
    //
    // ADR-0229 R22 (#6666): an archived channel takes no new line, and the stop must still
    // land — so the line alone is skipped there; the run, jobs, approvals and audit above and
    // below commit as usual. Read under `KEY SHARE` (archive holds `FOR UPDATE`): a channel
    // read as live stays live until this transaction ends, so the spine below cannot refuse
    // for the archive and any refusal it returns is still an error that rolls back.
    //
    // ADR-0241 D6 (#8175): a conversation that takes nothing new gets no line either.
    //
    // ADR-0217 증보 2 (#8126): nor does a request for an agent that is taken back. Its cards say so and by whom, no work was
    // stopped, and this line would ring whoever was asked.
    let archived = momo_messaging::channel_archived_key_share_in_tx(conn, run.channel_id).await?;
    let system_message_id = if archived || only_asks {
        None
    } else {
        send_cancel_line_in_tx(
            conn,
            workspace_id,
            run_id,
            member_id,
            (run.channel_id, run.agent_member_id),
            &linked_json,
        )
        .await?
    };
    // 증보 22 WK6 ④ (#8092): this stop is for one person's call. Others may have waited behind its card.
    super::invited_requests::calls_behind_stopped_run_go_on_in_tx(conn, workspace_id, run_id)
        .await?;

    write_audit(
        conn,
        &AuditEntry::new(workspace_id, CANCEL_AUDIT_ACTION)
            .by(member_id)
            .about(run.agent_member_id)
            .target("agent_run", run_id)
            .via_token(via_token_id)
            .run(run_id)
            .with_schema(
                CANCEL_AUDIT_SCHEMA,
                json!({
                    "previous_status": run.status.as_db_label(),
                    "linked_work_session_ids": linked_json,
                    "work_sessions_terminated": false,
                    "system_message_id": system_message_id.map(|id| id.to_string()),
                }),
            ),
    )
    .await?;

    Ok(Ok(linked))
}

/// The stop's system line (see [`cancel_in_tx`]); returns the new message id, or `None` where the conversation takes
/// nothing new.
async fn send_cancel_line_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    member_id: Uuid,
    (channel_id, agent_member_id): (Uuid, Uuid),
    linked_json: &[String],
) -> Result<Option<Uuid>, momo_db::DbError> {
    let props = json!({
        "kind": CANCEL_PROPS_KIND,
        "run_id": run_id.to_string(),
        "agent_member_id": agent_member_id.to_string(),
        "cancelled_by": member_id.to_string(),
        "linked_work_session_ids": linked_json,
        "work_sessions_terminated": false,
    });
    let sent = send_line_or_skip_in_tx(
        conn,
        workspace_id,
        NewMessage {
            channel_id,
            // Authored by the person who stopped it. The agent did not say this,
            // and attributing it to the agent would make the timeline read as
            // though it had chosen to stop.
            author_member_id: member_id,
            message_type: MessageType::System,
            body: Some(CANCEL_SYSTEM_LINE.to_string()),
            props,
            root_id: None,
            reply_to_id: None,
            // No `client_msg_id`: Swift sets none, and the idempotency that
            // matters here is the `already_cancelled` early-return above, which
            // is stronger — it skips the audit row and the job retirement too,
            // not just the message.
            client_msg_id: None,
            run_id: Some(run_id),
            hlc_ts: None,
            hlc_count: None,
        },
        DmWriter::AgentOrServer,
    )
    .await?;
    Ok(sent.map(|sent| sent.message.id))
}

/// Why the runs of an agent that has left the room, or the workspace, are over.
pub(super) const AGENT_DEPARTED: &str = "agent_departed";

/// The standard stop, shared by human cancellation and agent departure. The
/// caller owns authorization; run, jobs, approvals, cards and hosted reference
/// are settled atomically here, before it announces the departure.
pub(super) async fn cancel_run_and_cleanup_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    run_id: Uuid,
    error: &Value,
    message_refs_enabled: bool,
) -> Result<bool, momo_db::DbError> {
    if !cancel_run_in_tx(conn, workspace_id, run_id, error).await? {
        return Ok(false);
    }
    retire_pending_agent_jobs_for_run_in_tx(conn, workspace_id, run_id).await?;
    // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx.
    momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id).await?;
    let decided_at = chrono::Utc::now();
    let cancelled_approvals =
        cancel_pending_approvals_for_run_in_tx(conn, workspace_id, run_id, decided_at).await?;
    // A hosted runtime learns the stop by polling its inbox, even when the
    // delivery job is already done. This is a run reference, never a new job.
    if let Some(connection_id) =
        momo_auth::active_hosted_connection_in_tx(conn, workspace_id, agent_member_id).await?
    {
        momo_messaging::append_run_reference_in_tx(
            conn,
            workspace_id,
            agent_member_id,
            connection_id,
            channel_id,
            run_id,
        )
        .await?;
    }
    // The hosted inbox lock above precedes the card lock (ADR-0186 v6 R-b).
    // A stop retires each pending card once and never sends a result push.
    for approval in cancelled_approvals {
        momo_outbox::enqueue_approval_resolved_in_tx(
            conn,
            workspace_id,
            approval.id,
            approval.channel_id,
            "cancelled",
            decided_at,
            momo_outbox::lifecycle_events_enabled_from_env(),
        )
        .await?;
        if let Some(message_id) = approval.request_message_id {
            if super::dm_agents::is_admission(&approval.payload) {
                // ADR-0217: an admission card keeps its own words; only its status settles.
                momo_messaging::patch_and_prune_message_props_in_tx(
                    conn,
                    workspace_id,
                    message_id,
                    &momo_agent::approval::decided_props_patch("cancelled", None, decided_at, None),
                    &["last_attempt"],
                )
                .await?;
                momo_messaging::emit_message_edited_in_tx(
                    conn,
                    workspace_id,
                    message_id,
                    momo_messaging::EditedFrameRefs::IncludeIfEnabled(message_refs_enabled),
                )
                .await?;
            } else {
                let outcome = momo_agent::approval_outcome::approval_card_outcome(
                    &approval,
                    "cancelled",
                    None,
                    decided_at,
                    None,
                );
                momo_messaging::settle_approval_card_in_tx(
                    conn,
                    workspace_id,
                    message_id,
                    &outcome.patch,
                    &outcome.body,
                    false,
                    momo_messaging::EditedFrameRefs::IncludeIfEnabled(message_refs_enabled),
                )
                .await?;
            }
        }
        let event = momo_agent::approval::decision_event_payload(
            &approval,
            "cancelled",
            None,
            decided_at,
            None,
        );
        emit_outbox(
            &mut *conn,
            workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &momo_agent::approval::decision_broadcast_payload(
                &momo_messaging::cent_channel(workspace_id, approval.channel_id),
                &approval,
                "cancelled",
                &event,
                decided_at,
            ),
            Some(approval.channel_id),
        )
        .await?;
    }
    emit_terminal_agent_status(
        conn,
        workspace_id,
        channel_id,
        agent_member_id,
        run_id,
        RunStatus::Cancelled,
    )
    .await?;
    Ok(true)
}

/// [`cancel_run_and_cleanup_in_tx`] for a run whose conversation takes nothing new any more (ADR-0241 D6, #8175):
/// `cancelled` with that one word, whatever the cause is. What it was writing stops with the words it has, a card it was
/// waiting on is settled, and no line is written. The caller has locked the run and found that it is not over.
pub(super) async fn cancel_run_for_shut_dm_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    run_id: Uuid,
    message_refs_enabled: bool,
) -> Result<(), momo_db::DbError> {
    // The run, the channel's counter, messages, jobs (ADR-0245 CQ2-7), as a stop takes them.
    momo_messaging::lock_channel_counter_in_tx(conn, channel_id).await?;
    momo_messaging::stop_stream_of_run_in_tx(
        conn,
        workspace_id,
        run_id,
        momo_messaging::EditedFrameRefs::IncludeIfEnabled(message_refs_enabled),
    )
    .await?;
    cancel_run_and_cleanup_in_tx(
        conn,
        workspace_id,
        channel_id,
        agent_member_id,
        run_id,
        &momo_messaging::dm_unavailable_run_error(),
        message_refs_enabled,
    )
    .await?;
    Ok(())
}

const LIVE_AGENT_RUNS: &str =
    "SELECT id, channel_id FROM agent_run WHERE workspace_id=$1 AND agent_member_id=$2 \
     AND ($3::uuid IS NULL OR channel_id=$3) \
     AND status IN ('queued','running','awaiting_approval','paused') \
     AND NOT ($4 AND status = 'awaiting_approval' AND EXISTS (\
       SELECT 1 FROM approval a WHERE a.workspace_id = agent_run.workspace_id AND a.run_id = agent_run.id \
          AND a.status = 'pending' AND a.payload->>'origin' = 'server_in_place')) ORDER BY id";

/// Explicit removal locks the runs before the room counter and hosted connection/seat.
/// Like a stop, allow a concurrent message's foreign key check (ADR-0245 CQ2-7).
/// Cancellation reads again under the counter to include a call that just committed.
/// `keep_calls` leaves the calls that still wait for a person to let the agent in: such a card
/// is a request for the seat, not work of it, and whoever decides it may already hold it.
pub(super) async fn lock_seat_runs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    keep_calls: bool,
) -> Result<(), momo_db::DbError> {
    sqlx::query(&format!("{LIVE_AGENT_RUNS} FOR NO KEY UPDATE"))
        .bind(workspace_id)
        .bind(agent_member_id)
        .bind(channel_id)
        .bind(keep_calls)
        .execute(conn)
        .await?;
    Ok(())
}

/// Stop one agent's runs, optionally limited to the seat it is leaving. Member
/// lifecycle routes also call this for workspace-wide suspension/removal.
pub(super) async fn cancel_agent_runs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Option<Uuid>,
    keep_calls: bool,
    actor: Uuid,
    message_refs_enabled: bool,
) -> Result<(), momo_db::DbError> {
    let runs: Vec<(Uuid, Uuid)> = sqlx::query_as(&format!("{LIVE_AGENT_RUNS} FOR UPDATE"))
        .bind(workspace_id)
        .bind(agent_member_id)
        .bind(channel_id)
        .bind(keep_calls)
        .fetch_all(&mut *conn)
        .await?;
    for (run_id, channel) in runs {
        cancel_run_and_cleanup_in_tx(
            conn,
            workspace_id,
            channel,
            agent_member_id,
            run_id,
            &json!({"code": AGENT_DEPARTED, "cancelled_by": actor}),
            message_refs_enabled,
        )
        .await?;
    }
    Ok(())
}

/// Validate + normalize the work input (Swift `WorkRunInput.require` :1197-1205
/// and `adoptingRequestRouting` :1165-1178).
///
/// The returned value is what is stored in `agent_run.input`, which is also where
/// the ledger later reads `input.routing.effort` from — so the normalization here
/// is the same normalization the bill depends on.
fn validated_work_input(request: &CreateAgentRunRequest) -> Result<Value, ApiError> {
    let Some(object) = request.input.as_object() else {
        return Err(ApiError::bad_request(
            "agent run input must be an object with type=work",
        ));
    };
    if object.get("type").and_then(Value::as_str) != Some("work") {
        return Err(ApiError::bad_request(
            "agent run input must be an object with type=work",
        ));
    }
    if object
        .keys()
        .any(|key| !WORK_INPUT_KEYS.contains(&key.as_str()))
    {
        return Err(ApiError::bad_request("work input contains unknown fields"));
    }

    let title = required_string(object.get("title"), "title", TITLE_LIMIT)?;
    let brief = required_string(object.get("brief"), "brief", BRIEF_LIMIT)?;
    let repo = optional_string(object.get("repo"), "repo", REPO_LIMIT)?;
    let branch = optional_string(object.get("branch"), "branch", BRANCH_LIMIT)?;

    // Both spellings of the routing block are accepted, but they must AGREE — a
    // disagreement is a 400 rather than a silent winner (Swift :1169-1174). The
    // comparison is between the *validated* blocks, like Swift's
    // `existing != requestRouting`, so `HIGH` and `high` are one intent rather
    // than a conflict a client cannot see.
    let inline_routing = validated_routing(object.get("routing"))?;
    let top_routing = validated_routing(request.routing.as_ref())?;
    let routing = match (inline_routing, top_routing) {
        (Some(inline), Some(top)) if inline != top => {
            return Err(ApiError::bad_request(
                "routing conflicts with input.routing",
            ))
        }
        (Some(value), _) | (None, Some(value)) => value.json_value(),
        (None, None) => None,
    };

    let mut normalized = Map::new();
    normalized.insert("type".to_string(), json!("work"));
    normalized.insert("title".to_string(), json!(title));
    normalized.insert("brief".to_string(), json!(brief));
    if let Some(repo) = repo {
        normalized.insert("repo".to_string(), json!(repo));
    }
    if let Some(branch) = branch {
        normalized.insert("branch".to_string(), json!(branch));
    }
    if let Some(routing) = routing {
        normalized.insert("routing".to_string(), routing);
    }
    // The agent, the channel's members and the audit row are all given this value, so a pasted invite is masked in it
    // as it is in the message that calls an agent (ADR-0162 증보 18 「가리는 자리」). A replay is compared after the same.
    let mut normalized = Value::Object(normalized);
    momo_wire::invite_link::mask_links_in(&mut normalized);
    Ok(normalized)
}

/// Shape-only routing validation, delegated to the **shared** validator
/// (`momo_agent::routing`).
///
/// B5.3a moved this out of the file: Swift runs one `RunRoutingInput.validate`
/// over both surfaces that can start a run (`WorkRunInput.validateIfWork`
/// :1191 and `MessageRoutes.send` :46), and a per-route copy is precisely how the
/// work path and the mention path come to disagree about whether `HIGH` is a
/// level or a typo.
///
/// **Still not ported here (deviation):** `RunRoutingResolution` — the workspace
/// allowed-models gate and the profile inheritance chain. The mention path runs
/// the full chain (`momo_agent::resolve_mention_routing`); this one records an
/// explicit `model` without resolving it, so the job payload still carries the
/// agent's configured model. What is kept is the half the ledger reads: a
/// normalized `effort`, which `momo_agent::ledger_effort` later accepts only if
/// the model that actually ran supports it.
fn validated_routing(value: Option<&Value>) -> Result<Option<RequestedRouting>, ApiError> {
    momo_agent::validate_request_routing(value)
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))
}

fn required_string(value: Option<&Value>, field: &str, limit: usize) -> Result<String, ApiError> {
    let raw = value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ApiError::bad_request(format!("{field} is required")))?;
    if raw.len() > limit {
        return Err(ApiError::bad_request(format!("{field} is too large")));
    }
    Ok(raw.to_string())
}

fn optional_string(
    value: Option<&Value>,
    field: &str,
    limit: usize,
) -> Result<Option<String>, ApiError> {
    let Some(value) = value else { return Ok(None) };
    if value.is_null() {
        return Ok(None);
    }
    let raw = value
        .as_str()
        .map(str::trim)
        .ok_or_else(|| ApiError::bad_request(format!("{field} must be a string")))?;
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.len() > limit {
        return Err(ApiError::bad_request(format!("{field} is too large")));
    }
    Ok(Some(raw.to_string()))
}

/// Everything the `agent_job` payload names. A struct rather than eight
/// positional arguments — five of them are `Uuid`, and a transposed pair would
/// hand a gateway the wrong run with no type error to catch it.
struct WorkJob<'a> {
    workspace_id: Uuid,
    channel_id: Uuid,
    actor_member_id: Uuid,
    agent_member_id: Uuid,
    run_id: Uuid,
    model: &'a str,
    model_source: momo_agent::ModelSource,
    input: &'a Value,
    idempotency_key: &'a str,
    /// goal SRV-B5a — the two tool sources, carried under the SAME payload keys
    /// the mention path uses so the worker needs no second reader.
    tool_schema: &'a Value,
    enabled_tools: &'a [String],
}

/// The `agent_job` payload (Swift `workJobPayload` :877-910).
///
/// `model`/`effort` are the values the adapter is told to run with, and
/// `AgentGatewayRoutes.lockGatewayRun` reads the run's own copy back at
/// completion time — so the ledger's fallback chain and this payload are two
/// views of the same decision, not two decisions.
fn work_job_payload(job: &WorkJob<'_>) -> Value {
    let mut payload = json!({
        "run_id": job.run_id.to_string(),
        "workspace_id": job.workspace_id.to_string(),
        "channel_id": job.channel_id.to_string(),
        "agent_member_id": job.agent_member_id.to_string(),
        "author_member_id": job.actor_member_id.to_string(),
        "model": job.model,
        "model_source": job.model_source.as_str(),
        "prompt": job.input.get("brief").and_then(Value::as_str).unwrap_or_default(),
        "input": job.input,
        "work": job.input,
        "idempotency_key": job.idempotency_key,
        "delivery": "gateway",
        "created_from": "server.agent_work.v0",
        "created_at_ms": epoch_ms(chrono::Utc::now()),
    });
    // goal SRV-B5a. Same keys, same meaning, same worker-side readers as the
    // mention path (`mention_job_payload`): `tools` is the operator's verbatim
    // provider JSON, `enabled_tools` is momo's names for the worker to resolve
    // against its own catalog. Omitted when empty rather than written as `[]`,
    // matching how the mention payload treats an agent with nothing switched on.
    if !job.tool_schema.is_null()
        && job
            .tool_schema
            .as_array()
            .is_none_or(|entries| !entries.is_empty())
    {
        payload["tools"] = job.tool_schema.clone();
    }
    if !job.enabled_tools.is_empty() {
        payload["enabled_tools"] = json!(job.enabled_tools);
    }
    // `effort` is OMITTED rather than null when nothing was chosen (Swift :908).
    if let Some(effort) = job
        .input
        .get("routing")
        .and_then(|routing| routing.get("effort"))
        .and_then(Value::as_str)
    {
        payload["effort"] = json!(effort);
    }
    payload
}

/// The realtime wake-up (Swift `agentJobBroadcastPayload` :912-935).
///
/// It is a **notification, not the work item**: the payload carries the outbox id
/// so a gateway that receives it (or receives it twice) goes and claims the
/// durable row rather than acting on the message.
fn agent_job_broadcast_payload(
    workspace_id: Uuid,
    agent_member_id: Uuid,
    job_id: i64,
    run_id: Uuid,
    job_payload: &Value,
) -> Value {
    let channel = format!(
        "agentwork:ws{}.{}",
        workspace_id.to_string().to_uppercase(),
        agent_member_id.to_string().to_uppercase()
    );
    let mut payload = job_payload.clone();
    payload["agent_job_outbox_id"] = json!(job_id);
    json!({
        "channel": channel,
        "data": {
            "type": "agent.job",
            "v": 1,
            "ts": epoch_ms(chrono::Utc::now()),
            "seq": job_id,
            "payload": payload,
        },
        "version": job_id,
        "idempotency_key": format!("{channel}:agent_job:{}", run_id.to_string().to_uppercase()),
    })
}

/// 개인 에이전트에게 일을 부탁할 수 없을 때의 답 하나예요. 닫힌 까닭이 무엇이든 같아요(ADR-0241 D6).
fn personal_agent_call_closed() -> ApiError {
    ApiError::forbidden("personal agent call not allowed")
}

fn owner_only_work_blocked(
    owner: Option<Uuid>,
    actor: Uuid,
    call: momo_agent::teammate_call::server::Call,
    uses_owner_key: bool,
) -> bool {
    owner != Some(actor) && !(call.allowed() && uses_owner_key)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ADR-0200 증보 2026-10-15 T4 / 증보 7 7-7: `include` is a comma set over
    /// `{doorbell, tools, activity}`; nothing asked for means none of them (so the helper's
    /// read tool, which reads with `RunEventInclude::default()`, never sees an agent's label),
    /// and an unknown token is a 400 (not "nothing").
    #[test]
    fn the_ledger_include_is_a_closed_comma_set() {
        let none = RunEventInclude::default();
        assert_eq!(
            none,
            RunEventInclude {
                doorbell: false,
                tools: false,
                activity: false,
            },
            "the default asks for nothing"
        );
        let only = |doorbell, tools, activity| RunEventInclude {
            doorbell,
            tools,
            activity,
        };
        let doorbell = only(true, false, false);
        let tools = only(false, true, false);
        let activity = only(false, false, true);
        let both = only(true, true, false);
        let all = only(true, true, true);
        for (raw, want) in [
            (None, none),
            (Some(""), none),
            (Some(" "), none),
            (Some("doorbell"), doorbell),
            (Some("tools"), tools),
            (Some("activity"), activity),
            (Some("doorbell,tools"), both),
            (Some("tools, doorbell"), both),
            (Some("doorbell,tools,activity"), all),
            (Some(" activity , tools , doorbell "), all),
            (Some("tools,tools"), tools),
            (Some("activity,activity"), activity),
            (Some("tools,"), tools),
        ] {
            assert_eq!(parse_run_event_include(raw).unwrap(), want, "{raw:?}");
        }
        for raw in [
            "tool",
            "TOOLS",
            "Activity",
            "activities",
            "plan",
            "doorbell,args",
            "tools;doorbell",
            "*",
        ] {
            assert!(parse_run_event_include(Some(raw)).is_err(), "{raw}");
        }
    }

    /// ADR-0245 CQ7: asked for by name or not at all.
    #[test]
    fn the_progress_include_is_waiting_or_nothing() {
        for (raw, want) in [
            (None, false),
            (Some(""), false),
            (Some(" , "), false),
            (Some("waiting"), true),
            (Some(" waiting ,waiting"), true),
        ] {
            assert_eq!(parse_progress_include(raw).unwrap(), want, "{raw:?}");
        }
        for raw in ["Waiting", "wait", "waiting,doorbell", "true"] {
            assert!(parse_progress_include(Some(raw)).is_err(), "{raw}");
        }
    }

    fn request(input: Value, routing: Option<Value>) -> CreateAgentRunRequest {
        CreateAgentRunRequest {
            agent_member_id: Uuid::from_u128(1),
            client_run_id: Uuid::from_u128(2),
            input,
            routing,
        }
    }

    #[test]
    fn a_work_input_is_normalized_to_the_stored_shape() {
        let stored = validated_work_input(&request(
            json!({"type": "work", "title": "  ship it  ", "brief": "do the thing",
                   "repo": "momo", "branch": ""}),
            None,
        ))
        .expect("a valid work input");
        assert_eq!(stored["title"], json!("ship it"), "values are trimmed");
        assert_eq!(stored["repo"], json!("momo"));
        assert!(
            stored.get("branch").is_none(),
            "an empty optional is omitted, not stored as \"\""
        );
    }

    /// ADR-0243 D12: a person's invite, in every shape the app takes for one, is not in this copy.
    #[test]
    fn what_a_work_request_stores_holds_no_persons_invite() {
        let stored = |title: &str, brief: &str| {
            let input = json!({"type": "work", "title": title, "brief": brief});
            validated_work_input(&request(input, None)).map(|stored| stored.to_string())
        };
        let brief = |text: &str| stored("할 일", text).expect("a work input");
        assert_eq!(momo_test_support::shapes_shown_by(brief), [""; 0]);
        let titles = std::cell::Cell::new(0);
        let title = |text: &str| match stored(text, "할 일") {
            Ok(stored) => {
                titles.set(titles.get() + 1);
                stored
            }
            // A text too long for a title is refused, and stored nowhere.
            Err(refused) => {
                assert_eq!(refused.message, "title is too large");
                "앞말".to_string()
            }
        };
        assert_eq!(momo_test_support::shapes_shown_by(title), [""; 0]);
        assert!(titles.get() > 60, "{}", titles.get());
    }

    /// The closed world, which is what makes a typo visible instead of ignored.
    #[test]
    fn unknown_input_fields_are_rejected() {
        let error = validated_work_input(&request(
            json!({"type": "work", "title": "t", "brief": "b", "priority": "high"}),
            None,
        ))
        .expect_err("unknown field");
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert_eq!(error.message, "work input contains unknown fields");
    }

    #[test]
    fn a_non_work_input_is_refused() {
        for input in [
            json!({"type": "mention", "prompt": "hi"}),
            json!({"title": "t", "brief": "b"}),
            json!("just a string"),
        ] {
            assert_eq!(
                validated_work_input(&request(input, None))
                    .expect_err("not a work input")
                    .message,
                "agent run input must be an object with type=work"
            );
        }
    }

    #[test]
    fn required_fields_are_required() {
        for input in [
            json!({"type": "work", "brief": "b"}),
            json!({"type": "work", "title": "   ", "brief": "b"}),
            json!({"type": "work", "title": "t"}),
        ] {
            assert_eq!(
                validated_work_input(&request(input, None))
                    .expect_err("missing required")
                    .status,
                StatusCode::BAD_REQUEST
            );
        }
        let long = "x".repeat(TITLE_LIMIT + 1);
        assert_eq!(
            validated_work_input(&request(
                json!({"type": "work", "title": long, "brief": "b"}),
                None
            ))
            .expect_err("too long")
            .message,
            "title is too large"
        );
    }

    /// Two spellings, one meaning — and a disagreement is never silently resolved.
    #[test]
    fn the_two_routing_spellings_must_agree() {
        let base = json!({"type": "work", "title": "t", "brief": "b"});

        let top_level =
            validated_work_input(&request(base.clone(), Some(json!({"effort": "HIGH"}))))
                .expect("top-level routing is adopted");
        assert_eq!(
            top_level["routing"]["effort"],
            json!("high"),
            "the effort the ledger will read is normalized at write time"
        );

        let mut inline = base.as_object().unwrap().clone();
        inline.insert("routing".to_string(), json!({"effort": "low"}));
        let conflict = validated_work_input(&request(
            Value::Object(inline.clone()),
            Some(json!({"effort": "max"})),
        ))
        .expect_err("a conflict is a 400");
        assert_eq!(conflict.message, "routing conflicts with input.routing");

        // Agreeing spellings are fine.
        assert!(validated_work_input(&request(
            Value::Object(inline),
            Some(json!({"effort": "low"}))
        ))
        .is_ok());
    }

    #[test]
    fn routing_is_closed_world_and_effort_must_be_a_known_level() {
        let base = json!({"type": "work", "title": "t", "brief": "b"});
        assert_eq!(
            validated_work_input(&request(base.clone(), Some(json!({"temperature": 0.7}))))
                .expect_err("unknown routing key")
                .message,
            "routing contains unknown fields"
        );
        assert!(
            validated_work_input(&request(base.clone(), Some(json!({"effort": "ludicrous"}))))
                .is_err(),
            "an unknown effort level must not reach usage_ledger.effort"
        );
        assert!(validated_work_input(&request(
            base,
            Some(json!({"model": "hermes-fast", "effort": "low"}))
        ))
        .is_ok());
    }

    /// **The work payload carries the same two tool sources the mention payload
    /// does, under the same keys** (goal SRV-B5a).
    ///
    /// Same keys is the whole requirement: the worker has exactly one reader for
    /// each (`payload.tool_schema()` and `payload.enabled_tools()`), so a work
    /// job that spelled them differently would be a second vocabulary for the
    /// same two facts — and would silently offer no tools.
    #[test]
    fn the_work_payload_carries_both_tool_sources_under_the_mention_paths_keys() {
        let input = json!({"type": "work", "title": "t", "brief": "b"});
        let declared = json!([{"type": "function", "name": "operator_thing"}]);
        let enabled = ["work.session.end".to_string()];
        let payload = work_job_payload(&WorkJob {
            workspace_id: Uuid::from_u128(1),
            channel_id: Uuid::from_u128(2),
            actor_member_id: Uuid::from_u128(3),
            agent_member_id: Uuid::from_u128(4),
            run_id: Uuid::from_u128(5),
            model: "hermes-agent",
            model_source: momo_agent::ModelSource::Agent,
            input: &input,
            idempotency_key: "work:key",
            tool_schema: &declared,
            enabled_tools: &enabled,
        });
        assert_eq!(
            payload["tools"], declared,
            "verbatim, like the mention path"
        );
        assert_eq!(payload["enabled_tools"], json!(["work.session.end"]));
    }

    /// `effort` is omitted rather than null when nothing was chosen, so an
    /// adapter reading `payload.effort` sees "absent", not "explicitly nothing".
    #[test]
    fn the_job_payload_omits_an_absent_effort() {
        let input = json!({"type": "work", "title": "t", "brief": "b"});
        let payload = work_job_payload(&WorkJob {
            workspace_id: Uuid::from_u128(1),
            channel_id: Uuid::from_u128(2),
            actor_member_id: Uuid::from_u128(3),
            agent_member_id: Uuid::from_u128(4),
            run_id: Uuid::from_u128(5),
            model: "hermes-agent",
            model_source: momo_agent::ModelSource::Agent,
            input: &input,
            idempotency_key: "work:key",
            tool_schema: &Value::Null,
            enabled_tools: &[],
        });
        assert!(payload.get("effort").is_none());
        // goal SRV-B5a: no tools configured ⇒ neither key is written. `[]` would
        // make some gateways refuse the request, and the mention payload omits
        // them for the same reason.
        assert!(payload.get("tools").is_none(), "{payload}");
        assert!(payload.get("enabled_tools").is_none(), "{payload}");
        assert_eq!(payload["delivery"], json!("gateway"));
        assert_eq!(payload["prompt"], json!("b"));

        let with_effort = json!({"type": "work", "title": "t", "brief": "b",
                                 "routing": {"effort": "high"}});
        let payload = work_job_payload(&WorkJob {
            workspace_id: Uuid::from_u128(1),
            channel_id: Uuid::from_u128(2),
            actor_member_id: Uuid::from_u128(3),
            agent_member_id: Uuid::from_u128(4),
            run_id: Uuid::from_u128(5),
            model: "hermes-agent",
            model_source: momo_agent::ModelSource::Agent,
            input: &with_effort,
            idempotency_key: "work:key",
            tool_schema: &Value::Null,
            enabled_tools: &[],
        });
        assert_eq!(payload["effort"], json!("high"));
    }

    /// The wake-up must name the durable row, or a gateway would have to trust
    /// the notification's contents.
    #[test]
    fn the_wake_up_carries_the_outbox_id() {
        let job = json!({"run_id": "r"});
        let wake = agent_job_broadcast_payload(
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            77,
            Uuid::from_u128(5),
            &job,
        );
        assert_eq!(wake["data"]["payload"]["agent_job_outbox_id"], json!(77));
        assert_eq!(wake["data"]["type"], json!("agent.job"));
        assert_eq!(wake["version"], json!(77));
        assert!(wake["channel"]
            .as_str()
            .unwrap()
            .starts_with("agentwork:ws"));
    }

    // ---- the reads (#1223) -------------------------------------------------

    const VIEWER: Uuid = Uuid::from_u128(0x11);
    const RUN_AGENT: Uuid = Uuid::from_u128(0x22);

    /// Channel membership is the floor for **every** kind, and it is checked
    /// first: without the room, the principal kind never gets to matter.
    #[test]
    fn nobody_reads_a_run_from_a_room_they_are_not_in() {
        for kind in [
            PrincipalKind::Human,
            PrincipalKind::Agent,
            PrincipalKind::WorkHost,
        ] {
            assert!(
                !can_read_run(kind, VIEWER, RUN_AGENT, false),
                "{kind:?} is outside the run's channel"
            );
        }
        // The agent's own run is no exception — the room still decides.
        assert!(!can_read_run(
            PrincipalKind::Agent,
            RUN_AGENT,
            RUN_AGENT,
            false
        ));
    }

    /// Above that floor the three kinds diverge, and the divergence is the
    /// point: an agent that could read a sibling agent's run could read a brief
    /// a person wrote for someone else.
    #[test]
    fn in_the_room_a_person_reads_any_run_and_an_agent_reads_only_its_own() {
        assert!(can_read_run(PrincipalKind::Human, VIEWER, RUN_AGENT, true));
        assert!(can_read_run(
            PrincipalKind::Agent,
            RUN_AGENT,
            RUN_AGENT,
            true
        ));
        assert!(
            !can_read_run(PrincipalKind::Agent, VIEWER, RUN_AGENT, true),
            "another agent's run stays closed even inside the room"
        );
        assert!(
            !can_read_run(PrincipalKind::WorkHost, VIEWER, RUN_AGENT, true),
            "a machine that executes sessions has no business in the run record"
        );
    }

    /// **The summary carries nothing the openapi schema does not name**
    /// (`AgentRunSummary`, `additionalProperties: false`).
    ///
    /// The assertion is on the serialized key set rather than on individual
    /// fields, because the failure this guards against is *addition*: a later
    /// edit that widens `AgentRunSummaryRow` and mirrors it into the DTO would
    /// put a run's input into a workspace-global page, and every per-field test
    /// would still pass.
    #[test]
    fn the_history_summary_serializes_exactly_the_bounded_field_set() {
        let now = chrono::Utc::now();
        let dto = summary_dto(
            &AgentRunSummaryRow {
                id: Uuid::from_u128(1),
                channel_id: Uuid::from_u128(2),
                trigger_message_id: Some(Uuid::from_u128(3)),
                trigger_summary: Some("배포 준비".to_string()),
                status: RunStatus::Running,
                end_reason: None,
                started_at: Some(now),
                finished_at: None,
                created_at: now,
                updated_at: now,
            },
            None,
        );
        let wire = serde_json::to_value(&dto).expect("the summary serializes");
        let mut keys: Vec<&str> = wire
            .as_object()
            .expect("an object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "channelId",
                "createdAtMs",
                "id",
                "startedAtMs",
                "status",
                "triggerMessageId",
                "triggerSummary",
                "updatedAtMs",
            ],
            "a finished_at of None is omitted, and nothing else may appear"
        );
        assert_eq!(wire["status"], json!("running"));
    }

    #[test]
    fn owner_only_work_first_gate_requires_uses_owner_key_for_teammates() {
        use momo_agent::teammate_call::server::Call;
        let owner = Uuid::from_u128(1);
        let teammate = Uuid::from_u128(2);
        let allowed = Call::Allowed {
            owner,
            caller: teammate,
        };
        assert!(!owner_only_work_blocked(
            Some(owner),
            owner,
            Call::Other,
            false
        ));
        assert!(!owner_only_work_blocked(
            Some(owner),
            owner,
            Call::Other,
            true
        ));
        assert!(
            !owner_only_work_blocked(Some(owner), teammate, allowed, true),
            "personal-key server agent allows teammate work once Call::Allowed holds"
        );
        assert!(
            owner_only_work_blocked(Some(owner), teammate, Call::Closed, true),
            "closed server call stays blocked for a teammate"
        );
        assert!(
            owner_only_work_blocked(Some(owner), teammate, Call::Other, true),
            "non-server call stays blocked for a teammate"
        );
        assert!(
            owner_only_work_blocked(Some(owner), teammate, allowed, false),
            "subscription owner_only agent never opens to a teammate even under Call::Allowed"
        );
    }
}
