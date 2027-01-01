//! Calling an agent into a DM without a message, and asking again after nobody answered (ADR-0217 증보 2, #8126).
//!
//! ```text
//! POST …/channels/{ch}/dm-agents                            {agentMemberId}
//! POST …/channels/{ch}/dm-agent-requests/{admission}/again
//! ```
//!
//! * Both raise the request that an `@` raises ([`super::dm_agents`]) and ask first what an `@` asks
//!   ([`callable_into_dm_in_tx`]). Neither gives anybody more than an `@` does.
//! * **A person on a full app session who sits there.** No agent, developer-token, signed-host or push route table names
//!   the paths, and an admin who does not sit there gets the 404 of a conversation that does not exist.
//! * **One request at a time.** Everything is judged under the room's lock, so two presses at the same moment make one
//!   request and both are answered with it. One that can never be granted any more is not waited for: it ends, and a call asks
//!   whoever sits there now.
//! * **Nobody is asked without end.** One person makes five requests for one agent in one DM within a day, however they call.
//!   For a day after a no they call it with a message or not at all.
//! * **Asking again brings nothing back.** Only the person who called may, only when the newest request of that call ran
//!   out, and the new one asks whoever sits there now. A no is a no: there is nothing to ask again after it.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::MentionCandidate;
use momo_auth::Principal;
use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::agent_mentions::{callable_into_dm_in_tx, owner_keeps_away_from_in_tx};
use crate::routes::ai_consent::Config;
use crate::routes::dm_agents::{
    asked_enough_today_in_tx, call_off_dead_requests_in_tx, declined_today_in_tx,
    dm_room_at_member_cap_in_tx, humans, insert_admission_in_tx, is_admission_only,
    lock_pending_admission_cards_in_tx, lock_room, propose_without_message_in_tx,
    settle_overdue_in_tx, supersede_cards_in_tx, waiting_request_in_tx, AdmissionMode,
    NewAdmission, RaisedIn,
};
use crate::routes::messages::takes_something_new_in_tx;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, once_more_if_deadlocked, path_uuid, require_human,
    settle_db, workspace_scope, DbRejectable,
};
use crate::AppState;

const APP_SESSION_ONLY: &str = "a person's app session is required";
const BAD_CHANNEL: &str = "invalid channel id";
const BAD_REQUEST_ID: &str = "invalid request id";
const BAD_BODY: &str = "body must be {agentMemberId: uuid} and nothing else";
/// How often one call may be asked again within a day. Each is one of the five that a person makes a day as well.
const AGAIN_PER_DAY: i64 = 3;
/// The code of a call without a message, or of one that is asked again, for a day after a no.
const REQUEST_DECLINED: &str = "dm_agent_request_declined";
/// The code of either limit.
const REQUEST_LIMIT: &str = "dm_agent_request_limit";

/// `POST …/dm-agents`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallDmAgentRequest {
    pub agent_member_id: Uuid,
}

/// Where the agent stands with the conversation now.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DmAgentCallDto {
    /// `waiting` or `joined`.
    pub status: &'static str,
    /// Whether this call made the request (`201`) or found things so (`200`).
    pub created: bool,
    pub agent_member_id: String,
    /// `null` when it sits there.
    pub request: Option<DmAgentRequestDto>,
}

/// One request that people are still asked about.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DmAgentRequestDto {
    pub admission_id: String,
    pub agent_member_id: String,
    pub requested_by_member_id: String,
    pub expires_at_ms: i64,
    /// Who has not answered yet.
    pub waiting_member_ids: Vec<String>,
    pub approval_ids: Vec<String>,
    /// The run that holds the request. Stopping it takes the request back.
    pub run_id: String,
}

fn not_found() -> ApiError {
    ApiError::not_found("dm not found")
}

fn conflict(code: &'static str, message: &'static str) -> ApiError {
    ApiError::coded(StatusCode::CONFLICT, code, message)
}

fn person(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    require_human(principal, APP_SESSION_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(APP_SESSION_ONLY));
    }
    Ok(())
}

fn answer(standing: DmAgentCallDto) -> (StatusCode, Json<DmAgentCallDto>) {
    let status = if standing.created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    (status, Json(standing))
}

/// `POST …/channels/{ch}/dm-agents`.
pub async fn call(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
    body: Result<Json<CallDmAgentRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<DmAgentCallDto>), ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, BAD_CHANNEL)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_BODY))?;
    let caller = Caller {
        workspace_id,
        channel_id,
        member_id: principal.member_id,
        via_token_id: audit_via_token_id(&principal),
    };
    let agent = request.agent_member_id;
    let outcome = once_more_if_deadlocked(|| {
        let state_tx = state.clone();
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move { call_in_tx(conn, &state_tx, caller, agent).await })
        })
    })
    .await;
    Ok(answer(settle_db("dm_agent_calls.call", outcome)?))
}

/// `POST …/channels/{ch}/dm-agent-requests/{admission}/again`.
pub async fn again(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel, admission)): Path<(String, String, String)>,
) -> Result<(StatusCode, Json<DmAgentCallDto>), ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, BAD_CHANNEL)?;
    let admission_id = path_uuid(&admission, BAD_REQUEST_ID)?;
    let caller = Caller {
        workspace_id,
        channel_id,
        member_id: principal.member_id,
        via_token_id: audit_via_token_id(&principal),
    };
    let outcome = once_more_if_deadlocked(|| {
        let state_tx = state.clone();
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move { again_in_tx(conn, &state_tx, caller, admission_id).await })
        })
    })
    .await;
    Ok(answer(settle_db("dm_agent_calls.again", outcome)?))
}

/// Who calls, and into which conversation.
#[derive(Debug, Clone, Copy)]
struct Caller {
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
    via_token_id: Option<Uuid>,
}

async fn call_in_tx(
    conn: &mut PgConnection,
    state: &AppState,
    caller: Caller,
    agent: Uuid,
) -> DbRejectable<DmAgentCallDto> {
    if !sits_there_in_tx(conn, caller).await? {
        return Ok(Err(not_found()));
    }
    let others = match others_there_in_tx(conn, state, caller).await? {
        Ok(others) => others,
        Err(refused) => return Ok(Err(refused)),
    };
    if agent_sits_there_in_tx(conn, caller, agent).await? {
        return Ok(Ok(joined(agent)));
    }
    if let Some(waiting) =
        waiting_request_in_tx(conn, caller.workspace_id, caller.channel_id, agent).await?
    {
        return Ok(Ok(waiting_dto_in_tx(conn, caller, waiting, false).await?));
    }
    let (ws, channel, member) = (caller.workspace_id, caller.channel_id, caller.member_id);
    if declined_today_in_tx(conn, ws, channel, agent, member).await? {
        return Ok(Err(conflict(
            REQUEST_DECLINED,
            "somebody said no to this call within the last day",
        )));
    }
    if asked_enough_today_in_tx(conn, ws, channel, agent, member).await? {
        return Ok(Err(conflict(
            REQUEST_LIMIT,
            "this agent was called too often today",
        )));
    }
    let candidate = match callable_in_tx(conn, state, caller, agent, None).await? {
        Ok(candidate) => candidate,
        Err(refused) => return Ok(Err(refused)),
    };
    let admission = propose_without_message_in_tx(
        conn,
        caller.workspace_id,
        caller.channel_id,
        caller.member_id,
        others,
        &candidate,
        caller.via_token_id,
    )
    .await?;
    Ok(Ok(waiting_dto_in_tx(conn, caller, admission, true).await?))
}

async fn again_in_tx(
    conn: &mut PgConnection,
    state: &AppState,
    caller: Caller,
    admission: Uuid,
) -> DbRejectable<DmAgentCallDto> {
    let Caller {
        workspace_id: ws,
        channel_id: channel,
        ..
    } = caller;
    if !sits_there_in_tx(conn, caller).await? {
        return Ok(Err(not_found()));
    }
    let others = match others_there_in_tx(conn, state, caller).await? {
        Ok(others) => others,
        Err(refused) => return Ok(Err(refused)),
    };
    let Some(asked) = load_call_in_tx(conn, caller, admission).await? else {
        return Ok(Err(ApiError::coded(
            StatusCode::NOT_FOUND,
            "dm_agent_request_not_found",
            "no such request in this dm",
        )));
    };
    if asked.requested_by != caller.member_id {
        return Ok(Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            "dm_agent_request_not_yours",
            "only the person who called may ask again",
        )));
    }
    if agent_sits_there_in_tx(conn, caller, asked.agent).await? {
        return Ok(Ok(joined(asked.agent)));
    }
    if asked.newest_stands == Stands::Waiting && asked.newest != admission {
        // Pressed twice, or on the old card: the call was asked again already, and this is that request.
        return Ok(Ok(
            waiting_dto_in_tx(conn, caller, asked.newest, false).await?
        ));
    }
    if waiting_request_in_tx(conn, ws, channel, asked.agent)
        .await?
        .is_some()
    {
        return Ok(Err(conflict(
            "dm_agent_request_waiting",
            "a request for this agent is still waiting",
        )));
    }
    if asked.newest_stands != Stands::RanOut {
        return Ok(Err(conflict(
            "dm_agent_request_not_expired",
            "the last request of this call did not run out",
        )));
    }
    let called_with = momo_messaging::hold_message_in_tx(conn, channel, asked.trigger).await?;
    if called_with.is_none_or(|message| message.state == "deleted") {
        return Ok(Err(conflict(
            "dm_agent_call_deleted",
            "the calling message is gone",
        )));
    }
    if asked.again_today >= AGAIN_PER_DAY
        || asked_enough_today_in_tx(conn, ws, channel, asked.agent, caller.member_id).await?
    {
        return Ok(Err(conflict(
            REQUEST_LIMIT,
            "this call was asked again too often today",
        )));
    }
    let (held_run, held) = held_run_in_tx(conn, ws, asked.newest).await?;
    // Asked again, a call without a message still is one: a no to a later one of them holds for this one too.
    if is_admission_only(&held)
        && declined_today_in_tx(conn, ws, channel, asked.agent, caller.member_id).await?
    {
        return Ok(Err(conflict(
            REQUEST_DECLINED,
            "somebody said no to this call within the last day",
        )));
    }
    let routing = momo_agent::validate_request_routing(held.get("routing"))
        .map_err(|invalid| sqlx::Error::Protocol(invalid.to_string()))?;
    let candidate = match callable_in_tx(conn, state, caller, asked.agent, routing.as_ref()).await?
    {
        Ok(candidate) => candidate,
        Err(refused) => return Ok(Err(refused)),
    };
    // ADR-0251 5절: 부른 글로 여는 승인은 모두 허락하면 일감이 돼요. 아무것도 바꾸기 전에 부른 사람의 허락을 다시 봐요.
    // 글 없이 부른 것은 자리만 주고 일감이 없어 묻지 않아요.
    if !is_admission_only(&held) {
        if let Err(refusal) = Config::from_state(state)
            .check_in_tx(conn, ws, caller.member_id, &[asked.agent])
            .await?
        {
            return Ok(Err(refusal));
        }
    }
    settle_overdue_in_tx(
        conn,
        ws,
        channel,
        asked.agent,
        held_run,
        state.lifecycle_events_enabled || momo_outbox::lifecycle_events_enabled_from_env(),
    )
    .await?;
    let raised = insert_admission_in_tx(
        conn,
        NewAdmission {
            ws,
            channel_id: channel,
            requester: caller.member_id,
            trigger_message_id: asked.trigger,
            required: others,
            agent: &candidate,
            routing: routing.as_ref(),
            mode: if is_admission_only(&held) {
                AdmissionMode::PreAdmission
            } else {
                AdmissionMode::Mention
            },
            raised_in: RaisedIn::Conversation,
            again_of: Some(asked.newest),
            via_token_id: caller.via_token_id,
        },
    )
    .await?;
    supersede_cards_in_tx(
        conn,
        ws,
        held_run,
        raised.admission_id,
        state.message_refs_enabled,
    )
    .await?;
    Ok(Ok(waiting_dto_in_tx(
        conn,
        caller,
        raised.admission_id,
        true,
    )
    .await?))
}

/// Takes the room's lock. Everybody else who sits there, when the caller does and something new may be said there.
///
/// A conversation that takes nothing new says so before anybody is missed in it: somebody who is away is not among these
/// people, and a block must not be told from that (ADR-0241 D6).
///
/// A request that can never be granted any more ends here. It stays ended whatever the caller is answered.
async fn others_there_in_tx(
    conn: &mut PgConnection,
    state: &AppState,
    caller: Caller,
) -> DbRejectable<Vec<Uuid>> {
    let (ws, channel) = (caller.workspace_id, caller.channel_id);
    // The cards before the room, as a vote and a leave take them.
    lock_pending_admission_cards_in_tx(conn, ws, channel).await?;
    if !lock_room(conn, ws, channel).await? {
        return Ok(Err(not_found()));
    }
    let mut people = humans(conn, ws, channel).await?;
    if !people.contains(&caller.member_id) {
        return Ok(Err(not_found()));
    }
    if let Err(shut) = takes_something_new_in_tx(conn, ws, channel).await? {
        return Ok(Err(shut));
    }
    call_off_dead_requests_in_tx(conn, ws, channel, &people, state.message_refs_enabled).await?;
    people.retain(|person| *person != caller.member_id);
    if people.is_empty() {
        return Ok(Err(conflict(
            "dm_agent_nobody_to_ask",
            "there is nobody else in this dm to ask",
        )));
    }
    Ok(Ok(people))
}

/// Read without a lock: whoever does not sit there is turned away before any lock is taken.
async fn sits_there_in_tx(conn: &mut PgConnection, caller: Caller) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM membership ms JOIN channel c ON c.workspace_id = ms.workspace_id AND c.id = ms.channel_id \
                         WHERE ms.workspace_id = $1 AND ms.channel_id = $2 AND ms.member_id = $3 AND ms.left_at IS NULL \
                           AND c.kind = 'dm' AND c.archived_at IS NULL)",
    )
    .bind(caller.workspace_id)
    .bind(caller.channel_id)
    .bind(caller.member_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// An agent with a seat here, however it came to it. A person's id is no agent, seated or not.
async fn agent_sits_there_in_tx(
    conn: &mut PgConnection,
    caller: Caller,
    agent: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM membership ms JOIN member m ON m.workspace_id = ms.workspace_id AND m.id = ms.member_id \
                         WHERE ms.workspace_id = $1 AND ms.channel_id = $2 AND ms.member_id = $3 AND ms.left_at IS NULL \
                           AND m.kind = 'agent')",
    )
    .bind(caller.workspace_id)
    .bind(caller.channel_id)
    .bind(agent)
    .fetch_one(&mut *conn)
    .await?)
}

async fn callable_in_tx(
    conn: &mut PgConnection,
    state: &AppState,
    caller: Caller,
    agent: Uuid,
    routing: Option<&momo_agent::RequestedRouting>,
) -> DbRejectable<MentionCandidate> {
    let (ws, channel) = (caller.workspace_id, caller.channel_id);
    let not_callable = || {
        conflict(
            "dm_agent_not_callable",
            "this agent cannot be called into this dm now",
        )
    };
    let Some(candidate) =
        callable_into_dm_in_tx(conn, state, ws, channel, caller.member_id, agent, routing).await?
    else {
        return Ok(Err(not_callable()));
    };
    if dm_room_at_member_cap_in_tx(conn, ws, channel, agent).await? {
        return Ok(Err(conflict(
            "dm_agent_room_full",
            "this dm has as many members as it can have",
        )));
    }
    // 앉히기를 청하는 문이에요(ADR-0241 D6). 다른 까닭이 없을 때만 맨 마지막에 묻고, 부를 수 없는 에이전트와 같은 답이에요.
    if owner_keeps_away_from_in_tx(conn, ws, &candidate, caller.member_id).await? {
        return Ok(Err(not_callable()));
    }
    Ok(Ok(candidate))
}

/// How the newest request of a call stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stands {
    Waiting,
    RanOut,
    /// Somebody said no, it was taken back, or the agent came in.
    Over,
}

/// The call that a request belongs to: one conversation, one agent, one calling message.
struct Asked {
    agent: Uuid,
    requested_by: Uuid,
    trigger: Uuid,
    newest: Uuid,
    newest_stands: Stands,
    /// How often it was asked again within the last day.
    again_today: i64,
}

/// Somebody who presses after the time is up closes their own card as expired and the others as cancelled, so one expired
/// card says that the request ran out; and one past its time that nobody closed yet ran out too.
async fn load_call_in_tx(
    conn: &mut PgConnection,
    caller: Caller,
    admission: Uuid,
) -> Result<Option<Asked>, DbError> {
    let row = sqlx::query(
        "WITH this AS ( \
           SELECT * FROM dm_agent_admission WHERE workspace_id = $1 AND channel_id = $2 AND id = $3 \
         ), asked AS ( \
           SELECT d.*, row_number() OVER (ORDER BY d.created_at, d.id) AS nth \
             FROM dm_agent_admission d JOIN this ON d.workspace_id = this.workspace_id AND d.channel_id = this.channel_id \
              AND d.agent_member_id = this.agent_member_id AND d.trigger_message_id = this.trigger_message_id \
         ), newest AS ( \
           SELECT * FROM asked ORDER BY nth DESC LIMIT 1 \
         ) \
         SELECT n.agent_member_id, n.requested_by, n.trigger_message_id, n.id, \
                CASE WHEN n.admitted_at IS NOT NULL OR s.rejected THEN 'over' \
                     WHEN s.expired THEN 'expired' \
                     WHEN n.revoked_at IS NOT NULL OR s.cancelled THEN 'over' \
                     WHEN n.expires_at <= clock_timestamp() THEN 'expired' \
                     ELSE 'waiting' END AS state, \
                (SELECT count(*) FROM asked WHERE nth > 1 AND created_at > clock_timestamp() - interval '1 day') AS again_today \
           FROM newest n CROSS JOIN LATERAL ( \
                  SELECT COALESCE(bool_or(a.status = 'rejected'), false) AS rejected, \
                         COALESCE(bool_or(a.status = 'expired'), false) AS expired, \
                         COALESCE(bool_or(a.status = 'cancelled'), false) AS cancelled \
                    FROM approval a \
                   WHERE a.workspace_id = n.workspace_id AND a.payload->>'dm_admission_id' = n.id::text) s",
    )
    .bind(caller.workspace_id)
    .bind(caller.channel_id)
    .bind(admission)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let state: String = row.try_get("state")?;
    Ok(Some(Asked {
        agent: row.try_get("agent_member_id")?,
        requested_by: row.try_get("requested_by")?,
        trigger: row.try_get("trigger_message_id")?,
        newest: row.try_get("id")?,
        newest_stands: match state.as_str() {
            "waiting" => Stands::Waiting,
            "expired" => Stands::RanOut,
            _ => Stands::Over,
        },
        again_today: row.try_get("again_today")?,
    }))
}

/// The run that held a request, and what it remembers of the call: the choice of model, and whether coming in starts work.
async fn held_run_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    admission: Uuid,
) -> Result<(Uuid, Value), DbError> {
    Ok(sqlx::query_as("SELECT r.id, r.input FROM approval a JOIN agent_run r ON r.workspace_id = a.workspace_id AND r.id = a.run_id WHERE a.workspace_id = $1 AND a.payload->>'dm_admission_id' = $2 LIMIT 1")
        .bind(ws)
        .bind(admission.to_string())
        .fetch_one(&mut *conn)
        .await?)
}

fn joined(agent: Uuid) -> DmAgentCallDto {
    DmAgentCallDto {
        status: "joined",
        created: false,
        agent_member_id: agent.to_string(),
        request: None,
    }
}

/// The request as it stands, read back so that a new one and one that was there are told alike.
async fn waiting_dto_in_tx(
    conn: &mut PgConnection,
    caller: Caller,
    admission: Uuid,
    created: bool,
) -> Result<DmAgentCallDto, DbError> {
    let row = sqlx::query(
        "SELECT d.agent_member_id, d.requested_by, d.expires_at, c.run_id, c.approval_ids, c.waiting \
           FROM dm_agent_admission d CROSS JOIN LATERAL ( \
                  SELECT min(a.run_id::text)::uuid AS run_id, \
                         array_agg(a.id::text ORDER BY a.payload->'action'->'pins'->>'target') AS approval_ids, \
                         COALESCE(array_agg(a.payload->'action'->'pins'->>'target' ORDER BY a.payload->'action'->'pins'->>'target') \
                                  FILTER (WHERE a.status = 'pending'), '{}') AS waiting \
                    FROM approval a \
                   WHERE a.workspace_id = d.workspace_id AND a.payload->>'dm_admission_id' = d.id::text) c \
          WHERE d.workspace_id = $1 AND d.channel_id = $2 AND d.id = $3",
    )
    .bind(caller.workspace_id)
    .bind(caller.channel_id)
    .bind(admission)
    .fetch_one(&mut *conn)
    .await?;
    let agent: Uuid = row.try_get("agent_member_id")?;
    let requested_by: Uuid = row.try_get("requested_by")?;
    let expires_at: chrono::DateTime<chrono::Utc> = row.try_get("expires_at")?;
    let run: Uuid = row.try_get("run_id")?;
    Ok(DmAgentCallDto {
        status: "waiting",
        created,
        agent_member_id: agent.to_string(),
        request: Some(DmAgentRequestDto {
            admission_id: admission.to_string(),
            agent_member_id: agent.to_string(),
            requested_by_member_id: requested_by.to_string(),
            expires_at_ms: expires_at.timestamp_millis(),
            waiting_member_ids: row.try_get("waiting")?,
            approval_ids: row.try_get("approval_ids")?,
            run_id: run.to_string(),
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The wire is what the screens of both clients are built on (`docs/api/openapi.yaml` `DmAgentCall`).
    #[test]
    fn an_answer_says_where_the_agent_stands_and_whom_it_waits_for() {
        let agent = Uuid::from_u128(1);
        let (status, Json(there)) = answer(joined(agent));
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            serde_json::to_value(&there).unwrap(),
            serde_json::json!({
                "status": "joined", "created": false, "agentMemberId": agent.to_string(), "request": null,
            })
        );
        let request = DmAgentRequestDto {
            admission_id: "a".into(),
            agent_member_id: agent.to_string(),
            requested_by_member_id: "b".into(),
            expires_at_ms: 7,
            waiting_member_ids: vec!["c".into()],
            approval_ids: vec!["d".into()],
            run_id: "e".into(),
        };
        let (status, Json(asked)) = answer(DmAgentCallDto {
            status: "waiting",
            created: true,
            agent_member_id: agent.to_string(),
            request: Some(request),
        });
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(
            serde_json::to_value(&asked).unwrap(),
            serde_json::json!({
                "status": "waiting", "created": true, "agentMemberId": agent.to_string(),
                "request": {
                    "admissionId": "a", "agentMemberId": agent.to_string(), "requestedByMemberId": "b",
                    "expiresAtMs": 7, "waitingMemberIds": ["c"], "approvalIds": ["d"], "runId": "e",
                },
            })
        );
    }

    /// The second wall, behind the credential table of each door: a person, on a full app session.
    #[test]
    fn only_a_person_in_the_app_calls() {
        use momo_auth::PrincipalKind;
        let by = |kind| Principal {
            kind,
            member_id: Uuid::from_u128(3),
            workspace_id: Uuid::from_u128(4),
            token_id: None,
            scopes: Vec::new(),
        };
        assert!(person(
            &by(PrincipalKind::Human),
            Some(Extension(FullPersonSession))
        )
        .is_ok());
        for (kind, full) in [
            (PrincipalKind::Human, false),
            (PrincipalKind::Agent, true),
            (PrincipalKind::WorkHost, true),
        ] {
            let refused = person(&by(kind), full.then_some(Extension(FullPersonSession)))
                .expect_err("not a person in the app");
            assert_eq!(refused.status, StatusCode::FORBIDDEN, "{kind:?} {full}");
        }
    }

    #[test]
    fn a_call_names_one_agent_and_nothing_else() {
        let read = |body: Value| serde_json::from_value::<CallDmAgentRequest>(body);
        let agent = Uuid::from_u128(2);
        assert_eq!(
            read(serde_json::json!({"agentMemberId": agent}))
                .unwrap()
                .agent_member_id,
            agent
        );
        for body in [
            serde_json::json!({}),
            serde_json::json!({"agentMemberId": "nobody"}),
            serde_json::json!({"agentMemberId": agent, "body": "도와줘"}),
            serde_json::json!({"agentMemberIds": [agent]}),
        ] {
            assert!(read(body.clone()).is_err(), "{body}");
        }
    }
}
