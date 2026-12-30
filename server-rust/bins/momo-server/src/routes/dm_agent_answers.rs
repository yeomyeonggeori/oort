//! 「부를 때만 답하기」: when an agent answers in a DM two people share with it (ADR-0217 증보 2026-12-28, #8097).
//!
//! ```text
//! GET …/channels/{ch}/dm-agents                          {agents: [{agentMemberId, answerMode, changeable}], speaker?}
//! PUT …/channels/{ch}/dm-agents/{agent}/answer-mode      {answerMode: "follow_up" | "called_only"}
//! ```
//!
//! * **Whoever sits there decides**, as whoever sits there may let the agent go ([`super::dm_agents::remove`]): any active
//!   person of the conversation, on a full app session. An admin who does not sit there gets the 404 of a conversation
//!   that does not exist.
//! * One value per conversation and agent, and no value is the first one (`follow_up`). It narrows what wakes the agent
//!   and opens nothing: who may call it is judged where it always was.
//! * Only where it means something. With three or more people only an `@` or a reply in a thread it opened wakes an agent
//!   whatever was chosen (shown as `called_only`), and in a 1:1 it answers everything (`follow_up`): both say
//!   `changeable: false`, which a screen reads first, and changing it there is a 409.
//! * **Everybody sees that it changed**: one line in the conversation, which rings nobody, and one audit row. Choosing what
//!   is so already writes neither.
//! * What the line of `called_only` says is true of everything: an agent that also answered here without being called does
//!   not any more ([`super::dm_speaker`]). Turning the answers on again does not bring that back.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::dm_follow::{
    choose_answer_mode_in_tx, chosen_answer_modes_in_tx, AnswerMode, Chosen,
};
use momo_agent::korean::{attach_particle, ParticlePair};
use momo_agent::{load_dm_audience_in_tx, DmAudience};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{sqlx, DbError, PgConnection};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::dm_agents::{humans, lock_room, system_line};
use crate::routes::dm_speaker::{self, DmSpeakerDto, Server};
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, path_uuid, require_human, settle_db, workspace_scope,
};
use crate::AppState;

const APP_SESSION_ONLY: &str = "a person's app session is required";
pub(super) const DM_NOT_FOUND: &str = "dm not found";
const AGENT_NOT_FOUND: &str = "DM agent membership not found";
pub(super) const BAD_CHANNEL: &str = "invalid channel id";
const BAD_AGENT: &str = "invalid agent id";
const BAD_BODY: &str =
    "body must be {answerMode: \"follow_up\" | \"called_only\"} and nothing else";
/// The 409 of a conversation where the choice means nothing.
const NOT_CHANGEABLE_CODE: &str = "dm_agent_answer_mode_not_changeable";
const NOT_CHANGEABLE: &str =
    "an agent's answers can be changed only where at most two people share a dm with it";
const AUDIT_ANSWER_MODE: &str = "dm.agent.answer_mode";

/// One agent that sits in the conversation.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DmAgentDto {
    pub agent_member_id: String,
    /// When it answers here **now**: `follow_up` or `called_only`. The nearer of the two where `changeable` is false.
    pub answer_mode: &'static str,
    /// Whether that can be changed here.
    pub changeable: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DmAgentsResponse {
    pub agents: Vec<DmAgentDto>,
    /// Who answers here without being called. Absent where nobody can be chosen, and on a server that does not do it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<DmSpeakerDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChooseAnswerModeRequest {
    pub answer_mode: String,
}

pub(super) fn person(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    require_human(principal, APP_SESSION_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(APP_SESSION_ONLY));
    }
    Ok(())
}

/// How the agents of this conversation answer now, in the order of their ids.
fn shown(audience: &DmAudience, chosen: &[(Uuid, AnswerMode)]) -> Vec<DmAgentDto> {
    let changeable = audience.is_shared_by_two();
    // In a 1:1 every message is the agent's. Among three people and more it is only called, and by an `@` alone.
    let fixed = if audience.participants.len() <= 2 {
        AnswerMode::FollowUp
    } else {
        AnswerMode::CalledOnly
    };
    audience
        .participants
        .iter()
        .filter(|seat| seat.is_agent)
        .map(|seat| {
            let mode = if changeable {
                chosen
                    .iter()
                    .find(|(agent, _)| *agent == seat.member_id)
                    .map_or(AnswerMode::default(), |(_, mode)| *mode)
            } else {
                fixed
            };
            DmAgentDto {
                agent_member_id: seat.member_id.to_string(),
                answer_mode: mode.as_wire(),
                changeable,
            }
        })
        .collect()
}

fn sits_there(audience: &DmAudience, person: Uuid) -> bool {
    audience.is_dm
        && audience
            .participants
            .iter()
            .any(|seat| seat.member_id == person && !seat.is_agent)
}

/// The agents of this conversation as they are in this transaction. `None`: `me` is nobody who sits there.
pub(super) async fn the_room_in_tx(
    conn: &mut PgConnection,
    server: Option<Server>,
    (workspace_id, channel_id): (Uuid, Uuid),
    me: Uuid,
) -> Result<Option<DmAgentsResponse>, DbError> {
    let audience = load_dm_audience_in_tx(conn, channel_id).await?;
    if !sits_there(&audience, me) {
        return Ok(None);
    }
    let chosen = chosen_answer_modes_in_tx(conn, workspace_id, channel_id).await?;
    let people = audience.participants.iter().filter(|seat| !seat.is_agent);
    let (place, people) = ((workspace_id, channel_id), people.count());
    let speaker = match server {
        Some(server) => dm_speaker::shown_in_tx(conn, server, place, people, me).await?,
        None => None,
    };
    Ok(Some(DmAgentsResponse {
        agents: shown(&audience, &chosen),
        speaker,
    }))
}

/// `GET …/channels/{ch}/dm-agents`.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
) -> Result<Json<DmAgentsResponse>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, BAD_CHANNEL)?;
    let me = principal.member_id;
    let server = Server::of(&state);
    let room = settle_db(
        "dm_agent_answers.list",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let room = the_room_in_tx(conn, server, (workspace_id, channel_id), me).await?;
                Ok(room.ok_or_else(|| ApiError::not_found(DM_NOT_FOUND)))
            })
        })
        .await,
    )?;
    Ok(Json(room))
}

/// `PUT …/channels/{ch}/dm-agents/{agent}/answer-mode`.
pub async fn choose(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel, agent)): Path<(String, String, String)>,
    body: Result<Json<ChooseAnswerModeRequest>, JsonRejection>,
) -> Result<Json<DmAgentDto>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, BAD_CHANNEL)?;
    let agent_id = path_uuid(&agent, BAD_AGENT)?;
    let mode = body
        .ok()
        .and_then(|Json(request)| AnswerMode::from_wire(&request.answer_mode))
        .ok_or_else(|| ApiError::bad_request(BAD_BODY))?;
    let me = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    settle_db(
        "dm_agent_answers.choose",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // The counter first, as everything that changes who sits here takes it: the number of people is judged
                // under it, and a message sent at this moment is judged before or after the change.
                if !lock_room(conn, workspace_id, channel_id).await?
                    || !humans(conn, workspace_id, channel_id).await?.contains(&me)
                {
                    return Ok(Err(ApiError::not_found(DM_NOT_FOUND)));
                }
                let audience = load_dm_audience_in_tx(conn, channel_id).await?;
                if !audience
                    .participants
                    .iter()
                    .any(|seat| seat.member_id == agent_id && seat.is_agent)
                {
                    return Ok(Err(ApiError::not_found(AGENT_NOT_FOUND)));
                }
                if !audience.is_shared_by_two() {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        NOT_CHANGEABLE_CODE,
                        NOT_CHANGEABLE,
                    )));
                }
                let chosen =
                    choose_answer_mode_in_tx(conn, workspace_id, channel_id, agent_id, mode, me)
                        .await?;
                if let Chosen::Changed { speaker_off } = chosen {
                    if speaker_off {
                        let place = (workspace_id, channel_id);
                        dm_speaker::record_in_tx(conn, place, false, agent_id, me, via_token_id)
                            .await?;
                    }
                    tell_the_room_in_tx(conn, workspace_id, channel_id, me, agent_id, mode).await?;
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_ANSWER_MODE)
                            .by(me)
                            .about(agent_id)
                            .target("channel", channel_id)
                            .via_token(via_token_id)
                            .with_schema(
                                "momo.dm_agent_answer_mode.v1",
                                json!({"channel_id": channel_id, "answer_mode": mode.as_wire()}),
                            ),
                    )
                    .await?;
                }
                Ok(Ok(()))
            })
        })
        .await,
    )?;
    Ok(Json(DmAgentDto {
        agent_member_id: agent_id.to_string(),
        answer_mode: mode.as_wire(),
        changeable: true,
    }))
}

/// One line that everybody there reads. A conversation nothing new may be said in keeps the choice and takes no line
/// (ADR-0241 D6), as when an agent is let go.
async fn tell_the_room_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    by: Uuid,
    agent_id: Uuid,
    mode: AnswerMode,
) -> Result<(), DbError> {
    let name: String =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(workspace_id)
            .bind(agent_id)
            .fetch_one(&mut *conn)
            .await?;
    system_line(
        conn,
        workspace_id,
        channel_id,
        by,
        agent_id,
        &line_about(&name, mode),
        json!({
            "event": momo_messaging::DM_AGENT_MEMBERSHIP_EVENT_ANSWER_MODE,
            "answer_mode": mode.as_wire(),
        }),
    )
    .await?;
    Ok(())
}

fn line_about(agent: &str, mode: AnswerMode) -> String {
    let agent = attach_particle(agent, ParticlePair::Topic);
    match mode {
        AnswerMode::FollowUp => format!("{agent} 이제 이어 쓴 글에도 답해요"),
        AnswerMode::CalledOnly => format!("{agent} 이제 부를 때만 답해요"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_agent::ChannelParticipant;

    fn audience(people: u128, agents: u128) -> DmAudience {
        let seat = |id, is_agent| ChannelParticipant {
            member_id: Uuid::from_u128(id),
            is_agent,
        };
        DmAudience {
            is_dm: true,
            participants: (1..=people)
                .map(|id| seat(id, false))
                .chain((101..=100 + agents).map(|id| seat(id, true)))
                .collect(),
        }
    }

    /// Revert: show what was chosen wherever it is stored, and a room of three says that its agent goes on by itself.
    #[test]
    fn what_is_shown_is_how_the_agent_answers_there_now() {
        let chosen = [(Uuid::from_u128(101), AnswerMode::CalledOnly)];
        let of = |people, agents| {
            shown(&audience(people, agents), &chosen)
                .into_iter()
                .map(|agent| (agent.answer_mode, agent.changeable))
                .collect::<Vec<_>>()
        };
        assert_eq!(of(2, 2), [("called_only", true), ("follow_up", true)]);
        assert_eq!(of(1, 2), [("called_only", true), ("follow_up", true)]);
        assert_eq!(of(3, 1), [("called_only", false)]);
        assert_eq!(of(3, 2), [("called_only", false), ("called_only", false)]);
        assert_eq!(of(1, 1), [("follow_up", false)]);
        assert_eq!(of(2, 0), []);
    }

    #[test]
    fn the_line_says_what_changed_and_names_the_agent() {
        assert_eq!(
            line_about("코메토", AnswerMode::CalledOnly),
            "코메토는 이제 부를 때만 답해요"
        );
        assert_eq!(
            line_about("루닛", AnswerMode::FollowUp),
            "루닛은 이제 이어 쓴 글에도 답해요"
        );
    }
}
