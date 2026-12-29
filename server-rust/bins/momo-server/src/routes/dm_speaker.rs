//! Which agent answers in a DM without being called (ADR-0217 증보 3, #8097).
//!
//! ```text
//! GET …/channels/{ch}/dm-agents             {agents: […], speaker?: {agentMemberId, candidates, company}}
//! PUT …/channels/{ch}/dm-agents/speaker     {agentMemberId: uuid | null}      answers what GET answers
//! ```
//!
//! * **Whoever sits there chooses, and whoever sits there turns it off**, as with the other choice of the conversation
//!   ([`super::dm_agent_answers`]): an active person of it, on a full app session. Nobody is asked first. What they have
//!   instead is a line in the conversation, in the same transaction, that says who turned it on.
//! * **One agent, or none.** In this version only the team AI may be chosen, in a DM of exactly two people. Who may be, and
//!   whether the choice still stands, is judged where the worker judges it (`team_ai_listen`, `dm_listen`).
//! * `company` is where what nobody called it with goes **now**. An administrator may change that, as for everything else
//!   the team's AI does. A place without a name we know is `null`, and its address is told to nobody.
//! * A server that does not do this ([`AppState::listens`]) shows no `speaker`, and the path is a 404.
//! * Turned on where nothing new can be said (ADR-0241 D6) is refused: nobody would be told. Turned off is kept, without a
//!   line.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::dm_listen::{
    choose_speaker_in_tx, listening_in_tx, AUDIT_SCHEMA, OFF_ACTION, ON_ACTION,
};
use momo_agent::korean::{attach_particle, ParticlePair};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{sqlx, DbError, PgConnection};
use momo_settings::preset_at;
use momo_workspace_actions::team_ai_listen::who_may_be_chosen_in_tx;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::dm_agent_answers::{
    person, the_room_in_tx, DmAgentsResponse, BAD_CHANNEL, DM_NOT_FOUND,
};
use crate::routes::dm_agents::{humans, lock_room, system_line};
use crate::routes::memory;
use crate::routes::messages::takes_something_new_in_tx;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, path_uuid, settle_db, workspace_scope,
};
use crate::AppState;

const BAD_BODY: &str = "body must be {agentMemberId: a uuid or null} and nothing else";
/// The one 409 of an agent that cannot be chosen now, whatever the reason.
const NOT_AVAILABLE_CODE: &str = "dm_speaker_not_available";
const NOT_AVAILABLE: &str = "this agent cannot answer here without being called right now";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DmSpeakerDto {
    /// Who answers here without being called **now**; one of `candidates`, or nobody.
    pub agent_member_id: Option<Uuid>,
    /// Who can be chosen. Never empty: then there is no `speaker` at all.
    pub candidates: Vec<Uuid>,
    /// The name of the company that is asked, if it has one we know.
    pub company: Option<&'static str>,
}

/// `null` turns it off, and so has to be said: a body without the field is no choice.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChooseSpeakerRequest {
    #[serde(deserialize_with = "said")]
    agent_member_id: Option<Uuid>,
}

fn said<'de, D: Deserializer<'de>>(value: D) -> Result<Option<Uuid>, D::Error> {
    Option::deserialize(value)
}

/// What this server brings to the question, where it does this at all.
pub(super) struct Server {
    env_link: Option<String>,
}

impl Server {
    pub(super) fn of(state: &AppState) -> Option<Server> {
        state.listens().then(|| Server {
            env_link: memory::env_link(state),
        })
    }
}

/// `people`: how many active ones sit in this DM. `None`: nobody can be chosen here now. There are not exactly two, no agent
/// of it may be, or no model would be asked.
pub(super) async fn shown_in_tx(
    conn: &mut PgConnection,
    server: Server,
    (workspace_id, channel_id): (Uuid, Uuid),
    people: usize,
    me: Uuid,
) -> Result<Option<DmSpeakerDto>, DbError> {
    if people != 2 {
        return Ok(None);
    }
    let may = who_may_be_chosen_in_tx(conn, workspace_id, channel_id).await?;
    let candidates: Vec<Uuid> = may.iter().map(|agent| agent.member_id).collect();
    if candidates.is_empty() {
        return Ok(None);
    }
    let address = memory::unasked_work_address_in_tx(conn, workspace_id, me, server.env_link);
    let Some(address) = address.await? else {
        return Ok(None);
    };
    let mut agent_member_id = None;
    for agent in &candidates {
        let on = listening_in_tx(conn, workspace_id, channel_id, *agent).await?;
        agent_member_id = agent_member_id.or(on.is_ok().then_some(*agent));
    }
    Ok(Some(DmSpeakerDto {
        agent_member_id,
        candidates,
        company: preset_at(&address).map(|company| company.label),
    }))
}

/// `PUT …/channels/{ch}/dm-agents/speaker`.
pub async fn choose(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
    body: Result<Json<ChooseSpeakerRequest>, JsonRejection>,
) -> Result<Json<DmAgentsResponse>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let place = (workspace_id, path_uuid(&channel, BAD_CHANNEL)?);
    let (Some(before), after) = (Server::of(&state), Server::of(&state)) else {
        return Err(ApiError::not_found(DM_NOT_FOUND));
    };
    let Json(ChooseSpeakerRequest {
        agent_member_id: wanted,
    }) = body.map_err(|_| ApiError::bad_request(BAD_BODY))?;
    let me = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let room = settle_db(
        "dm_speaker.choose",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let (_, channel_id) = place;
                // The counter first: two who choose at one moment are taken one after the other, and a message sent at this
                // moment is before the choice or after it.
                if !lock_room(conn, workspace_id, channel_id).await? {
                    return Ok(Err(ApiError::not_found(DM_NOT_FOUND)));
                }
                let people = humans(conn, workspace_id, channel_id).await?;
                if !people.contains(&me) {
                    return Ok(Err(ApiError::not_found(DM_NOT_FOUND)));
                }
                if let Some(agent) = wanted {
                    // Before the people are counted: somebody away is missing from them, and has the same answer as a block.
                    let shut = takes_something_new_in_tx(conn, workspace_id, channel_id).await?;
                    if let Err(refused) = shut {
                        return Ok(Err(refused));
                    }
                    let now = shown_in_tx(conn, before, place, people.len(), me).await?;
                    if !now.is_some_and(|now| now.candidates.contains(&agent)) {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            NOT_AVAILABLE_CODE,
                            NOT_AVAILABLE,
                        )));
                    }
                }
                let turned = choose_speaker_in_tx(conn, workspace_id, channel_id, wanted, me);
                if let Some(agent) = turned.await? {
                    let on = wanted.is_some();
                    tell_the_room_in_tx(conn, place, on, agent, me).await?;
                    record_in_tx(conn, place, on, agent, me, via_token_id).await?;
                }
                let room = the_room_in_tx(conn, after, place, me).await?;
                Ok(room.ok_or_else(|| ApiError::not_found(DM_NOT_FOUND)))
            })
        })
        .await,
    )?;
    Ok(Json(room))
}

/// The line that everybody there reads. Nobody is asked before it is turned on, so it is never on without the line.
async fn tell_the_room_in_tx(
    conn: &mut PgConnection,
    (workspace_id, channel_id): (Uuid, Uuid),
    on: bool,
    agent: Uuid,
    me: Uuid,
) -> Result<(), DbError> {
    let (who, agent_name): (String, String) = sqlx::query_as(
        "SELECT me.display_name, agent.display_name FROM member me \
           JOIN member agent ON agent.workspace_id = me.workspace_id AND agent.id = $3 \
          WHERE me.workspace_id = $1 AND me.id = $2",
    )
    .bind(workspace_id)
    .bind(me)
    .bind(agent)
    .fetch_one(&mut *conn)
    .await?;
    let line = line_about(&who, &agent_name, on);
    let event = json!({
        "event": momo_messaging::DM_AGENT_MEMBERSHIP_EVENT_SPEAKER,
        "speaker": if on { "on" } else { "off" },
        "actor_member_id": me,
    });
    let told = system_line(conn, workspace_id, channel_id, me, agent, &line, event).await?;
    if on && !told {
        return Err(sqlx::Error::Protocol("a DM took no line about who speaks".into()).into());
    }
    Ok(())
}

fn line_about(who: &str, agent: &str, on: bool) -> String {
    match on {
        true => {
            let agent = attach_particle(agent, ParticlePair::Subject);
            format!("{who} 님이 켰어요. 이제 부르지 않아도 {agent} 답해요")
        }
        false => format!("{who} 님이 껐어요. 이제 부를 때만 답해요"),
    }
}

/// Who turned it on or off, and for which agent.
pub(super) async fn record_in_tx(
    conn: &mut PgConnection,
    (workspace_id, channel_id): (Uuid, Uuid),
    on: bool,
    agent: Uuid,
    me: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<(), DbError> {
    let entry = AuditEntry::new(workspace_id, if on { ON_ACTION } else { OFF_ACTION })
        .by(me)
        .about(agent)
        .target("channel", channel_id)
        .via_token(via_token_id)
        .with_schema(AUDIT_SCHEMA, json!({"channel_id": channel_id}));
    write_audit(conn, &entry).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_line_says_who_did_it_and_what_is_so_now() {
        assert_eq!(
            line_about("지은", "코메토", true),
            "지은 님이 켰어요. 이제 부르지 않아도 코메토가 답해요"
        );
        assert_eq!(
            line_about("지은", "김인턴", true),
            "지은 님이 켰어요. 이제 부르지 않아도 김인턴이 답해요"
        );
        assert_eq!(
            line_about("민수", "코메토", false),
            "민수 님이 껐어요. 이제 부를 때만 답해요"
        );
    }

    #[test]
    fn off_has_to_be_said() {
        let read = |body: &str| serde_json::from_str::<ChooseSpeakerRequest>(body);
        assert_eq!(
            read(r#"{"agentMemberId": null}"#)
                .expect("off")
                .agent_member_id,
            None
        );
        let id = Uuid::from_u128(7);
        let on = read(&format!(r#"{{"agentMemberId": "{id}"}}"#)).expect("on");
        assert_eq!(on.agent_member_id, Some(id));
        for nothing in [
            "{}",
            r#"{"agentMemberId": ""}"#,
            r#"{"agentMemberId": "cometto"}"#,
            r#"{"agentMemberId": null, "silent": true}"#,
        ] {
            assert!(read(nothing).is_err(), "{nothing}");
        }
    }

    /// Two of the three may be nothing, and are said to be.
    #[test]
    fn nobody_and_an_unknown_company_are_null() {
        let shown = DmSpeakerDto {
            agent_member_id: None,
            candidates: vec![Uuid::nil()],
            company: None,
        };
        assert_eq!(
            serde_json::to_value(shown).expect("json"),
            json!({"agentMemberId": null, "candidates": [Uuid::nil()], "company": null})
        );
    }
}
