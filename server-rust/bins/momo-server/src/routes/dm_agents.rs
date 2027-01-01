//! ADR-0217: server-raised approval cards; every other human decides their own.
//!
//! A person calls an agent into a DM in one of four ways: with an `@`, without a message or again after nobody answered
//! ([`super::dm_agent_calls`], 증보 2, #8126), or by choosing it while they make a group (ADR-0221 D6). All four raise the same
//! request here, and it ends here: by the last yes, one no, its time, or whoever takes it back.
use super::agent_mentions::MentionSend;
use crate::{error::ApiError, AppState};
use axum::{
    extract::{Path, State},
    Extension, Json,
};
use chrono::Utc;
use momo_agent::{
    actions::{action_by_id, action_row, workspace_action_payload, ACTION_DM_AGENT_ADMIT},
    approval::LockedApproval,
    dm_follow::take_the_rooms_answer_mode_in_tx,
    korean::{attach_particle, ParticlePair},
    MentionCandidate,
};
use momo_auth::{Principal, PrincipalKind};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use momo_messaging::{
    send_line_or_skip_in_tx, send_message_in_tx, DmWriter, MessageType, NewMessage,
};
use serde_json::{json, Value};
use uuid::Uuid;

pub(crate) const ORIGIN: &str = "dm_agent_admission";
/// Why the cards of a request that nobody answered are closed.
const CONSENT_EXPIRED: &str = "DM consent expired";
pub(crate) fn is_admission(payload: &Value) -> bool {
    payload["origin"] == ORIGIN && payload["action"]["id"] == ACTION_DM_AGENT_ADMIT
}

/// How a DM agent consent request was raised.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AdmissionMode {
    /// ADR-0217 `@`-mention in an existing DM: trigger is the calling text message,
    /// and unanimous approval enqueues a run for that message.
    Mention,
    /// ADR-0221 D6 pre-admission during group DM creation, and a call without a message
    /// (ADR-0217 증보 2, #8126): trigger is a server-written `agent_invited` system line,
    /// and unanimous approval seats the agent with 0 runs/jobs.
    PreAdmission,
}

/// Where a request was raised. This alone decides how long it waits and whether it counts against making more groups
/// (ADR-0217 증보 2, #8126); [`AdmissionMode`] says what follows the last yes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RaisedIn {
    /// With the group that is being made (ADR-0221 D6).
    GroupCreation,
    /// In a DM that was there: by `@`, without a message, or asked again.
    Conversation,
}

impl RaisedIn {
    fn waits(self) -> std::time::Duration {
        match self {
            RaisedIn::GroupCreation => momo_messaging::GROUP_DM_CREATION_CALL_WAIT,
            RaisedIn::Conversation => momo_messaging::DM_CALL_WAIT,
        }
    }

    /// The same time as the card says it, with its particle.
    fn waits_in_words(self) -> &'static str {
        match self {
            RaisedIn::GroupCreation => "15분이",
            RaisedIn::Conversation => "하루가",
        }
    }
}

/// Summary of one pre-admission consent request created (or replayed) for a group DM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreAdmissionCreated {
    pub admission_id: Uuid,
    pub agent_member_id: Uuid,
    pub approval_ids: Vec<Uuid>,
    pub expires_at: chrono::DateTime<Utc>,
}

/// Whether the held run behind a `dm.agent.admit` card is admission-only
/// (ADR-0221 D6): unanimous approval seats the agent without enqueueing a run
/// for the trigger message.
pub(crate) fn is_admission_only(run_input: &Value) -> bool {
    run_input
        .get("admission_only")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// Server-authored system line written as the contentless trigger of a group DM
/// pre-admission request (ADR-0221 D6).
pub(crate) fn agent_invited_body(creator_name: &str, agent_display_name: &str) -> String {
    let target = attach_particle(agent_display_name, ParticlePair::Object);
    format!("{creator_name}님이 {target} 이 대화에 부르고 싶어 해요")
}

/// The line that stands for the calling message when somebody calls an agent without one (ADR-0217 증보 2, #8126).
pub(crate) fn agent_called_body(caller_name: &str, agent_display_name: &str) -> String {
    let target = attach_particle(agent_display_name, ParticlePair::Object);
    format!("{caller_name}님이 {target} 불렀어요")
}

fn joined_body(agent_display_name: &str) -> String {
    let subject = attach_particle(agent_display_name, ParticlePair::Subject);
    format!("{subject} 들어왔어요 · 이후 대화를 봐요")
}

fn removed_body(agent_display_name: &str) -> String {
    let object = attach_particle(agent_display_name, ParticlePair::Object);
    format!("{object} 내보냈어요 · 이제 이 대화를 보지 못해요")
}

/// What the card says a yes does, and until when it can be said.
fn admission_summary(agent_display_name: &str, mode: AdmissionMode, raised_in: RaisedIn) -> String {
    let subject = attach_particle(agent_display_name, ParticlePair::Subject);
    let then = match mode {
        AdmissionMode::Mention => "이후 대화를 보고 답해요",
        AdmissionMode::PreAdmission => "이후 대화를 봐요",
    };
    format!(
        "모두 허락하면 {subject} 이 대화에 들어와 {then}. 허락하지 않거나 {} 지나면 들어오지 않아요.",
        raised_in.waits_in_words()
    )
}

/// Card rows for `dm.agent.admit` (ADR-0217 · ADR-0221 D6).
///
/// Pre-admission requests have no user trigger message, so the reading-scope row
/// omits 「부른 메시지 하나」. Either card says that the conversation goes to an
/// external runtime when the agent runs on one: whoever lets it in is told there
/// (증보 2026-12-28, #8097).
pub(crate) fn admission_card_rows(
    display_name: &str,
    handle: &str,
    is_hosted: bool,
    mode: AdmissionMode,
) -> Vec<Value> {
    let reading_scope = match mode {
        AdmissionMode::Mention => {
            "들어온 뒤의 글과 부른 메시지 하나만 봐요. 이전 대화는 보지 않아요."
        }
        AdmissionMode::PreAdmission => "들어온 뒤의 글만 봐요. 이전 대화는 보지 않아요.",
    };
    let mut rows = vec![
        action_row("에이전트", format!("{display_name} (@{handle})")),
        action_row("읽는 범위", reading_scope),
    ];
    if is_hosted {
        rows.push(action_row(
            "외부 전달",
            "이 대화의 글이 외부 런타임으로 전달돼요.",
        ));
    }
    rows.push(action_row(
        "내보내기",
        "이 대화의 사람 누구나 내보낼 수 있어요.",
    ));
    rows
}

pub(super) async fn humans(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    Ok(sqlx::query_scalar("SELECT m.id FROM membership ms JOIN member m ON m.workspace_id = ms.workspace_id AND m.id = ms.member_id WHERE ms.workspace_id = $1 AND ms.channel_id = $2 AND ms.left_at IS NULL AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL ORDER BY m.id FOR SHARE OF ms, m")
        .bind(ws).bind(channel).fetch_all(conn).await?)
}

// All admission/removal/vote writes serialize with the message spine, before
// recording the cutover seq. No timestamp guessed by a client is authoritative.
pub(super) async fn lock_room(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar::<_, Uuid>("SELECT cs.channel_id FROM channel_seq cs JOIN channel c ON c.id = cs.channel_id WHERE c.workspace_id = $1 AND c.id = $2 AND c.kind = 'dm' AND c.archived_at IS NULL FOR UPDATE OF cs")
        .bind(ws).bind(channel).fetch_optional(conn).await?.is_some())
}

/// How many requests one person makes for one agent in one DM within a day, however they call (ADR-0217 증보 2, #8126).
const REQUESTS_PER_DAY: i64 = 5;

/// What became of an `@` for an agent that does not sit in the DM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Proposed {
    /// It raises no request here: the ordinary gates of a mention go on.
    No,
    /// People are asked about this message.
    Asked,
    /// The message went, and no request is about it. Only whoever sent it is told.
    HeldBack(HeldBack),
}

/// Why an agent is not asked for with this message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HeldBack {
    /// People are still asked about an earlier call.
    AwaitingConsent,
    /// The sender called it [`REQUESTS_PER_DAY`] times today.
    RequestLimit,
}

impl HeldBack {
    /// The word for the sender (`notDeliveredTo[].reason` of a send's answer).
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            HeldBack::AwaitingConsent => "awaiting_consent",
            HeldBack::RequestLimit => "request_limit",
        }
    }

    /// The word for the audit row of a mention that woke nobody.
    pub(crate) fn skip_reason(self) -> &'static str {
        match self {
            HeldBack::AwaitingConsent => "dm_admission_awaiting_consent",
            HeldBack::RequestLimit => "dm_admission_request_limit",
        }
    }
}

/// Before an `@` for an agent that does not sit in the DM is judged: what nobody can grant any more ends. The gates are asked
/// after it, so an agent whose connection is gone leaves no request open behind the refusal.
///
/// The message took the room's lock already, so the cards come after it here. Against a yes at the same moment one of the two
/// is undone; a yes is run once more, and so is a message that comes by the message route. A card has no references to send
/// along.
pub(crate) async fn clear_dead_requests_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
) -> Result<(), DbError> {
    let (ws, channel) = (send.workspace_id, send.channel_id);
    if !send.author_is_human || !lock_room(conn, ws, channel).await? {
        return Ok(());
    }
    let people = humans(conn, ws, channel).await?;
    if !people.contains(&send.author_member_id) {
        return Ok(());
    }
    call_off_dead_requests_in_tx(conn, ws, channel, &people, false).await
}

/// Is there somebody besides the `author` to ask, when an `@` names an agent that does not sit in this DM? `people` are the
/// humans who sit there. A schedule asks the same before its line is sent (ADR-0251 5절).
pub(crate) fn has_somebody_to_ask(people: &[Uuid], author: Uuid) -> bool {
    people.len() >= 2 && people.contains(&author)
}

/// Would a message that calls `agent` here now be held back ([`HeldBack`])? A schedule asks it before its line is sent, without
/// the room's lock (ADR-0251 5절). `people` are the humans who sit there, in the order of their ids. Sending ends what nobody can
/// grant any more first ([`clear_dead_requests_in_tx`]), so that holds nothing back.
pub(crate) async fn would_hold_back_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    author: Uuid,
    people: &[Uuid],
) -> Result<bool, DbError> {
    let mut waiting = waiting_request_in_tx(conn, ws, channel, agent).await?;
    if let Some(request) = waiting {
        if can_never_be_granted_in_tx(conn, ws, request, people).await? {
            waiting = None;
        }
    }
    let place = place_for_a_request_in_tx(conn, ws, channel, agent, author, waiting).await?;
    Ok(place.is_err())
}

/// Whether a message of `author` may raise a request while `waiting` is asked about. `Ok(Some)` is a request without a message
/// that gives way to it, and the run that holds it. A read.
async fn place_for_a_request_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    author: Uuid,
    waiting: Option<Uuid>,
) -> Result<Result<Option<(Uuid, Uuid)>, HeldBack>, DbError> {
    let gives_way = match waiting {
        None => None,
        Some(request) => match wordless_call_in_tx(conn, ws, author, request).await? {
            Some(held_run) => Some((request, held_run)),
            None => return Ok(Err(HeldBack::AwaitingConsent)),
        },
    };
    if asked_enough_today_in_tx(conn, ws, channel, agent, author).await? {
        // One that waits is left to wait: nothing would take its place.
        return Ok(Err(match gives_way {
            Some(_) => HeldBack::AwaitingConsent,
            None => HeldBack::RequestLimit,
        }));
    }
    Ok(Ok(gives_way))
}

pub(crate) async fn propose_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
    agent: &MentionCandidate,
) -> Result<Proposed, DbError> {
    if !send.author_is_human || send.author_is_agent || agent.is_channel_member {
        return Ok(Proposed::No);
    }
    if !super::agent_mentions::may_be_let_in_in_tx(conn, send, agent).await? {
        return Ok(Proposed::No);
    }
    if !lock_room(conn, send.workspace_id, send.channel_id).await? {
        return Ok(Proposed::No);
    }
    let people = humans(conn, send.workspace_id, send.channel_id).await?;
    if !has_somebody_to_ask(&people, send.author_member_id) {
        return Ok(Proposed::No);
    }
    let waiting =
        waiting_request_in_tx(conn, send.workspace_id, send.channel_id, agent.member_id).await?;
    let gives_way = match place_for_a_request_in_tx(
        conn,
        send.workspace_id,
        send.channel_id,
        agent.member_id,
        send.author_member_id,
        waiting,
    )
    .await?
    {
        Ok(gives_way) => gives_way,
        Err(why) => return Ok(Proposed::HeldBack(why)),
    };
    // 앉히기를 청하는 문이에요(ADR-0241 D6). 기다리는 부름과 하루의 한도는 차단과 상관없이 같은 답이라 먼저 보고, 새로 묻기 바로 앞에서만 물어요.
    // 주인이 차단했으면 부를 수 없는 에이전트일 때의 길로 내려가요.
    if super::agent_mentions::owner_keeps_away_in_tx(conn, send, agent).await? {
        return Ok(Proposed::No);
    }
    let required: Vec<Uuid> = people
        .into_iter()
        .filter(|id| *id != send.author_member_id)
        .collect();
    let raised = insert_admission_in_tx(
        conn,
        NewAdmission {
            ws: send.workspace_id,
            channel_id: send.channel_id,
            requester: send.author_member_id,
            trigger_message_id: send.message_id,
            required,
            agent,
            routing: send.routing,
            mode: AdmissionMode::Mention,
            raised_in: RaisedIn::Conversation,
            again_of: None,
            via_token_id: send.via_token_id,
        },
    )
    .await?;
    if let Some((wordless, held_run)) = gives_way {
        give_way_in_tx(
            conn,
            send.workspace_id,
            wordless,
            held_run,
            raised.admission_id,
            // A card has no references to send along.
            false,
        )
        .await?;
    }
    Ok(Proposed::Asked)
}

/// The run that holds `request`, when the sender of this message made it without a message in this DM. What they ask for with
/// a message now is what they mean, and it takes the other one's place (ADR-0217 증보 2, #8126). A request that came with a
/// new group is not one of these: it was made with the group and ends as that says (ADR-0221 D6).
async fn wordless_call_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    author: Uuid,
    request: Uuid,
) -> Result<Option<Uuid>, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT r.id FROM dm_agent_admission d \
           JOIN approval a ON a.workspace_id = d.workspace_id AND a.payload->>'dm_admission_id' = d.id::text \
           JOIN agent_run r ON r.workspace_id = a.workspace_id AND r.id = a.run_id \
          WHERE d.workspace_id = $1 AND d.id = $2 AND d.requested_by = $3 \
            AND r.input->>'admission_only' = 'true' AND a.payload->>$4 = $5 \
          LIMIT 1",
    )
    .bind(ws)
    .bind(request)
    .bind(author)
    .bind(momo_messaging::DM_ADMISSION_RAISED_IN_KEY)
    .bind(momo_messaging::DM_ADMISSION_RAISED_IN_CONVERSATION)
    .fetch_optional(&mut *conn)
    .await?)
}

/// A call without a message ends because the same person called with one: whoever is asked has one card in front of them.
/// Every card of it says which request took its place, so that a screen folds them, and each is announced once.
async fn give_way_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    wordless: Uuid,
    held_run: Uuid,
    new: Uuid,
    message_refs_enabled: bool,
) -> Result<(), DbError> {
    let mut patch = json!({});
    patch[PROP_SUPERSEDED_BY] = json!(new);
    let cards: Vec<(bool, Uuid)> = sqlx::query_as("SELECT status = 'pending', request_message_id FROM approval WHERE workspace_id = $1 AND run_id = $2 AND request_message_id IS NOT NULL ORDER BY id")
        .bind(ws)
        .bind(held_run)
        .fetch_all(&mut *conn)
        .await?;
    for (open, card) in cards {
        momo_messaging::patch_message_props_in_tx(conn, ws, card, &patch).await?;
        // An open one is announced when it closes, right after this.
        if !open {
            momo_messaging::emit_message_edited_in_tx(
                conn,
                ws,
                card,
                momo_messaging::EditedFrameRefs::IncludeIfEnabled(message_refs_enabled),
            )
            .await?;
        }
    }
    cancel_unadmitted_in_tx(conn, ws, wordless, &[held_run], None, message_refs_enabled).await
}

/// How many requests `person` made for this agent in this DM within the last day, whatever became of them. The caller holds
/// the room's lock, and every request is made under it.
async fn requests_today_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    person: Uuid,
) -> Result<i64, DbError> {
    Ok(sqlx::query_scalar("SELECT count(*) FROM dm_agent_admission WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 AND requested_by = $4 AND created_at > clock_timestamp() - interval '1 day'")
        .bind(ws)
        .bind(channel)
        .bind(agent)
        .bind(person)
        .fetch_one(&mut *conn)
        .await?)
}

/// Whether `person` may make no other request for this agent in this DM today.
pub(super) async fn asked_enough_today_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    person: Uuid,
) -> Result<bool, DbError> {
    Ok(requests_today_in_tx(conn, ws, channel, agent, person).await? >= REQUESTS_PER_DAY)
}

/// Whether somebody said no within the last day to a request that `person` made for this agent in this DM.
pub(super) async fn declined_today_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    person: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM dm_agent_admission d \
                          JOIN approval a ON a.workspace_id = d.workspace_id AND a.payload->>'dm_admission_id' = d.id::text \
                         WHERE d.workspace_id = $1 AND d.channel_id = $2 AND d.agent_member_id = $3 AND d.requested_by = $4 \
                           AND a.status = 'rejected' AND a.decided_at > clock_timestamp() - interval '1 day')",
    )
    .bind(ws)
    .bind(channel)
    .bind(agent)
    .bind(person)
    .fetch_one(&mut *conn)
    .await?)
}

/// The request for `agent` that people of this DM are still asked about, if there is one. The caller holds the room's lock.
pub(super) async fn waiting_request_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
) -> Result<Option<Uuid>, DbError> {
    Ok(sqlx::query_scalar("SELECT d.id FROM dm_agent_admission d WHERE d.workspace_id = $1 AND d.channel_id = $2 AND d.agent_member_id = $3 AND d.admitted_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > clock_timestamp() AND NOT EXISTS (SELECT 1 FROM approval a WHERE a.payload->>'dm_admission_id' = d.id::text AND a.status IN ('rejected','expired','cancelled')) ORDER BY d.created_at DESC, d.id DESC LIMIT 1")
        .bind(ws).bind(channel).bind(agent).fetch_optional(&mut *conn).await?)
}

/// A server line that says an agent is called and has nothing of the conversation in it. It is the one earlier message that
/// the agent reads once it is in (ADR-0221 D6 · D12), and it rings nobody.
async fn invited_line_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel_id: Uuid,
    requester: Uuid,
    agent: Uuid,
    body: String,
) -> Result<Uuid, DbError> {
    let line = send_message_in_tx(
        conn,
        ws,
        NewMessage {
            channel_id,
            author_member_id: requester,
            message_type: MessageType::System,
            body: Some(body),
            props: json!({
                "kind": momo_messaging::DM_SYSTEM_KIND_AGENT_INVITED,
                "actor_member_id": requester,
                "agent_member_id": agent,
            }),
            root_id: None,
            reply_to_id: None,
            client_msg_id: None,
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;
    Ok(line.message.id)
}

/// Raise one admission-only pre-admission request during group DM creation
/// (ADR-0221 D6). The caller has already proved `agent` is invocable by
/// `requester` and created the human-only group DM in this same transaction.
pub(crate) async fn propose_pre_admission_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel_id: Uuid,
    requester: Uuid,
    creator_name: &str,
    agent: &MentionCandidate,
) -> Result<PreAdmissionCreated, DbError> {
    if !lock_room(conn, ws, channel_id).await? {
        return Err(
            sqlx::Error::Protocol("group DM room missing during pre-admission".into()).into(),
        );
    }
    let people = humans(conn, ws, channel_id).await?;
    if people.len() < 2 || !people.contains(&requester) {
        return Err(sqlx::Error::Protocol(
            "group DM human audience invalid during pre-admission".into(),
        )
        .into());
    }
    let required: Vec<Uuid> = people.into_iter().filter(|id| *id != requester).collect();
    let body = agent_invited_body(creator_name, &agent.display_name);
    let trigger_message_id =
        invited_line_in_tx(conn, ws, channel_id, requester, agent.member_id, body).await?;
    insert_admission_in_tx(
        conn,
        NewAdmission {
            ws,
            channel_id,
            requester,
            trigger_message_id,
            required,
            agent,
            routing: None,
            mode: AdmissionMode::PreAdmission,
            raised_in: RaisedIn::GroupCreation,
            again_of: None,
            via_token_id: None,
        },
    )
    .await
}

/// Call `agent` into a DM that is there without a message (ADR-0217 증보 2, #8126): the group's line and card, a day to answer,
/// and no work when it comes in. The caller holds the room's lock and has asked everything a call has to pass.
pub(super) async fn propose_without_message_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel_id: Uuid,
    requester: Uuid,
    required: Vec<Uuid>,
    agent: &MentionCandidate,
    via_token_id: Option<Uuid>,
) -> Result<Uuid, DbError> {
    let caller: String =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(requester)
            .fetch_one(&mut *conn)
            .await?;
    let body = agent_called_body(&caller, &agent.display_name);
    let trigger_message_id =
        invited_line_in_tx(conn, ws, channel_id, requester, agent.member_id, body).await?;
    let raised = insert_admission_in_tx(
        conn,
        NewAdmission {
            ws,
            channel_id,
            requester,
            trigger_message_id,
            required,
            agent,
            routing: None,
            mode: AdmissionMode::PreAdmission,
            raised_in: RaisedIn::Conversation,
            again_of: None,
            via_token_id,
        },
    )
    .await?;
    Ok(raised.admission_id)
}

/// Read the creation-time pre-admission requests already raised for a group DM
/// when replaying an identical `clientRequestId` (`created: false`, 0 writes).
/// What was raised in the group afterwards, without a message or again, is not
/// what making it answered with (#8126).
pub(crate) async fn load_pre_admissions_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel_id: Uuid,
    requester: Uuid,
) -> Result<Vec<PreAdmissionCreated>, DbError> {
    let rows = sqlx::query(
        "SELECT d.id, d.agent_member_id, d.expires_at, \
                COALESCE(( \
                  SELECT array_agg(a.id ORDER BY a.payload->'action'->'pins'->>'target', a.id) \
                    FROM approval a \
                   WHERE a.workspace_id = d.workspace_id \
                     AND a.channel_id = d.channel_id \
                     AND a.payload->>'dm_admission_id' = d.id::text \
                ), '{}'::uuid[]) AS approval_ids \
           FROM dm_agent_admission d \
           JOIN message m \
             ON m.workspace_id = d.workspace_id \
            AND m.id = d.trigger_message_id \
          WHERE d.workspace_id = $1 \
            AND d.channel_id = $2 \
            AND d.requested_by = $3 \
            AND m.type = 'system' \
            AND m.props->>'kind' = $4 \
            AND NOT EXISTS ( \
              SELECT 1 FROM approval later \
               WHERE later.workspace_id = d.workspace_id \
                 AND later.channel_id = d.channel_id \
                 AND later.payload->>'dm_admission_id' = d.id::text \
                 AND later.payload->>$5 = $6) \
          ORDER BY d.agent_member_id ASC, d.id ASC",
    )
    .bind(ws)
    .bind(channel_id)
    .bind(requester)
    .bind(momo_messaging::DM_SYSTEM_KIND_AGENT_INVITED)
    .bind(momo_messaging::DM_ADMISSION_RAISED_IN_KEY)
    .bind(momo_messaging::DM_ADMISSION_RAISED_IN_CONVERSATION)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(PreAdmissionCreated {
            admission_id: row.try_get("id")?,
            agent_member_id: row.try_get("agent_member_id")?,
            approval_ids: row.try_get("approval_ids")?,
            expires_at: row.try_get("expires_at")?,
        });
    }
    Ok(out)
}

/// One request for an agent, before it stands.
pub(super) struct NewAdmission<'a> {
    pub ws: Uuid,
    pub channel_id: Uuid,
    pub requester: Uuid,
    /// The calling message, or the server's line that stands for it.
    pub trigger_message_id: Uuid,
    /// Everybody who is asked, in the order of their ids.
    pub required: Vec<Uuid>,
    pub agent: &'a MentionCandidate,
    pub routing: Option<&'a momo_agent::RequestedRouting>,
    pub mode: AdmissionMode,
    pub raised_in: RaisedIn,
    /// The request that ran out and that this one asks again.
    pub again_of: Option<Uuid>,
    pub via_token_id: Option<Uuid>,
}

pub(super) async fn insert_admission_in_tx(
    conn: &mut PgConnection,
    new: NewAdmission<'_>,
) -> Result<PreAdmissionCreated, DbError> {
    let NewAdmission {
        ws,
        channel_id,
        requester,
        trigger_message_id,
        required,
        agent,
        routing,
        mode,
        raised_in,
        again_of,
        via_token_id,
    } = new;
    let id = Uuid::new_v4();
    // One deadline for the request, its cards and the run they hold.
    let expires = Utc::now() + raised_in.waits();
    sqlx::query("INSERT INTO dm_agent_admission (id, workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, required_human_ids, connection_id, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)")
        .bind(id)
        .bind(ws)
        .bind(channel_id)
        .bind(agent.member_id)
        .bind(requester)
        .bind(trigger_message_id)
        .bind(&required)
        .bind(agent.hosted_active_connection_id)
        .bind(expires)
        .execute(&mut *conn)
        .await?;
    let mut held_input = json!({"hold":"channel_grant", "dm_admission_id": id});
    if mode == AdmissionMode::PreAdmission {
        held_input["admission_only"] = json!(true);
    }
    if let Some(routing) = routing.and_then(momo_agent::RequestedRouting::json_value) {
        held_input["routing"] = routing;
    }
    let held = momo_agent::create_held_agent_run_in_tx(
        conn,
        ws,
        momo_agent::NewAgentRun {
            channel_id,
            trigger: momo_agent::RunTrigger::Work {
                channel_id,
                actor_member_id: requester,
                agent_member_id: agent.member_id,
                client_run_id: id,
            },
            parent_run_id: None,
            max_steps: agent.max_run_steps,
            depth: 0,
            input: held_input,
        },
        expires,
    )
    .await?;
    let action = action_by_id(ACTION_DM_AGENT_ADMIT).expect("registered admission action");
    let is_hosted = agent.hosted_active_connection_id.is_some();
    let mut approval_ids = Vec::with_capacity(required.len());
    for &person in &required {
        let mut payload =
            workspace_action_payload(ACTION_DM_AGENT_ADMIT, &json!({}), None, requester);
        payload["origin"] = json!(ORIGIN);
        payload["dm_admission_id"] = json!(id);
        payload["action"]["pins"] = json!({"target": person});
        if raised_in == RaisedIn::Conversation {
            payload[momo_messaging::DM_ADMISSION_RAISED_IN_KEY] =
                json!(momo_messaging::DM_ADMISSION_RAISED_IN_CONVERSATION);
        }
        // ADR-0204 증보 6 D6-2: the card carries the same answer the push and the
        // `push_action` refusal give (a consent is read in the conversation: always `Open`).
        let decision =
            momo_agent::actions::decision_mode(momo_agent::ACTION_TYPE_WORKSPACE_ACTION, &payload);
        let approval_id = momo_agent::create_pending_approval_in_tx(
            conn,
            ws,
            momo_agent::NewApproval {
                run_id: held.id,
                channel_id,
                requested_by: agent.member_id,
                action_type: momo_agent::ACTION_TYPE_WORKSPACE_ACTION.into(),
                payload,
                expires_at: expires,
            },
        )
        .await?;
        approval_ids.push(approval_id);
        let rows = admission_card_rows(&agent.display_name, &agent.handle, is_hosted, mode);
        let block = json!({
            "id": ACTION_DM_AGENT_ADMIT,
            "title": action.title,
            "required_role": "dm_participant",
            "target_member_id": person,
            "rows": rows,
        });
        let mut props = momo_agent::workspace_action_request_props(
            approval_id,
            held.id,
            channel_id,
            action,
            block,
            expires,
        );
        props["origin"] = json!(ORIGIN);
        props["target_member_id"] = json!(person);
        props["requested_for"] = json!(requester);
        // What a screen draws the request from, so that it reads no sentence for it (ADR-0217 증보 2, #8126).
        props["dm_admission_id"] = json!(id);
        props["agent_member_id"] = json!(agent.member_id);
        props["requested_by"] = json!(requester);
        props[PROP_WAITING_MEMBER_IDS] = json!(required);
        props["summary"] = json!(admission_summary(&agent.display_name, mode, raised_in));
        momo_agent::actions::stamp_decision_mode(&mut props, decision);
        let card = send_message_in_tx(
            conn,
            ws,
            NewMessage {
                channel_id,
                author_member_id: requester,
                message_type: MessageType::ApprovalRequest,
                body: Some(momo_agent::approval_sentence::dm_admission_request_body(
                    &agent.display_name,
                )),
                props,
                root_id: None,
                reply_to_id: None,
                client_msg_id: Some(momo_agent::card_client_msg_id(approval_id)),
                run_id: Some(held.id),
                hlc_ts: None,
                hlc_count: None,
            },
        )
        .await?;
        momo_agent::attach_request_message_in_tx(conn, ws, approval_id, card.message.id).await?;
    }
    let mut detail = json!({"channel_id": channel_id});
    if let Some(again_of) = again_of {
        detail["again_of"] = json!(again_of);
    }
    write_audit(
        conn,
        &AuditEntry::new(ws, "dm.agent.admission_requested")
            .by(requester)
            .about(agent.member_id)
            .target("dm_agent_admission", id)
            .via_token(via_token_id)
            .with_schema("momo.dm_agent_admission.v1", detail),
    )
    .await?;
    Ok(PreAdmissionCreated {
        admission_id: id,
        agent_member_id: agent.member_id,
        approval_ids,
        expires_at: expires,
    })
}

/// A card's list of the people who have not answered yet, rewritten on every card of the request with each yes.
pub(crate) const PROP_WAITING_MEMBER_IDS: &str = "waiting_member_ids";
/// The request that took the place of this card's, once the call was asked again.
pub(crate) const PROP_SUPERSEDED_BY: &str = "superseded_by";
/// Who took the request back, on the cards that were still open then.
const PROP_CANCELLED_BY: &str = "cancelled_by";

/// The cards of a request, each with its approval, in the order of the approvals. All of them hold the one run.
async fn cards_of_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    held_run: Uuid,
) -> Result<Vec<(Uuid, Uuid)>, DbError> {
    Ok(sqlx::query_as("SELECT id, request_message_id FROM approval WHERE workspace_id = $1 AND run_id = $2 AND request_message_id IS NOT NULL ORDER BY id")
        .bind(ws)
        .bind(held_run)
        .fetch_all(&mut *conn)
        .await?)
}

/// After a yes: every card of the request says who is still asked. The card the yes was pressed on is announced by the
/// decision itself, with its new status.
async fn say_who_still_waits_in_tx(
    conn: &mut PgConnection,
    pressed: &LockedApproval,
    message_refs_enabled: bool,
) -> Result<(), DbError> {
    let ws = pressed.workspace_id;
    let waiting: Vec<String> = sqlx::query_scalar("SELECT payload->'action'->'pins'->>'target' FROM approval WHERE workspace_id = $1 AND run_id = $2 AND status = 'pending' ORDER BY 1")
        .bind(ws)
        .bind(pressed.run_id)
        .fetch_all(&mut *conn)
        .await?;
    let mut patch = json!({});
    patch[PROP_WAITING_MEMBER_IDS] = json!(waiting);
    for (approval, card) in cards_of_in_tx(conn, ws, pressed.run_id).await? {
        momo_messaging::patch_message_props_in_tx(conn, ws, card, &patch).await?;
        if approval != pressed.id {
            momo_messaging::emit_message_edited_in_tx(
                conn,
                ws,
                card,
                momo_messaging::EditedFrameRefs::IncludeIfEnabled(message_refs_enabled),
            )
            .await?;
        }
    }
    Ok(())
}

/// The cards of a request that ran out, by the run that held it, say which request asks the same again, so that a screen
/// folds them.
pub(super) async fn supersede_cards_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    held_run: Uuid,
    new: Uuid,
    message_refs_enabled: bool,
) -> Result<(), DbError> {
    let mut patch = json!({});
    patch[PROP_SUPERSEDED_BY] = json!(new);
    for (_, card) in cards_of_in_tx(conn, ws, held_run).await? {
        momo_messaging::patch_message_props_in_tx(conn, ws, card, &patch).await?;
        momo_messaging::emit_message_edited_in_tx(
            conn,
            ws,
            card,
            momo_messaging::EditedFrameRefs::IncludeIfEnabled(message_refs_enabled),
        )
        .await?;
    }
    Ok(())
}

/// A request is about to be taken back by `member`: its open cards say by whom. No line says it, and whoever called tells
/// from this whether it was they or somebody who was asked (ADR-0217 증보 2, #8126). The cards are announced when they close,
/// right after this.
pub(super) async fn say_who_takes_it_back_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    held_run: Uuid,
    member: Uuid,
) -> Result<(), DbError> {
    let open: Vec<Uuid> = sqlx::query_scalar("SELECT request_message_id FROM approval WHERE workspace_id = $1 AND run_id = $2 AND status = 'pending' AND request_message_id IS NOT NULL ORDER BY id")
        .bind(ws)
        .bind(held_run)
        .fetch_all(&mut *conn)
        .await?;
    let mut patch = json!({});
    patch[PROP_CANCELLED_BY] = json!(member);
    for card in open {
        momo_messaging::patch_message_props_in_tx(conn, ws, card, &patch).await?;
    }
    Ok(())
}

/// An admission that will not be granted: every still-pending card of it becomes `cancelled` (props
/// patched and an edit event emitted, so each human's card redraws), the admission row is revoked
/// and the held run is cancelled. Shared by a rejecting or expired vote ([`vote_in_tx`]) and by a
/// 1:1 leave with a pending request (ADR-0177 증보 D16-2) — the same result in both — and by the
/// deletion of the message behind it, which gives the run a `reason` as its error (#8175).
pub(crate) async fn cancel_unadmitted_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    admission_id: Uuid,
    run_ids: &[Uuid],
    reason: Option<&Value>,
    message_refs_enabled: bool,
) -> Result<(), DbError> {
    let sibling_cards: Vec<Uuid> = sqlx::query_scalar("UPDATE approval SET status='cancelled', decided_at=now() WHERE workspace_id=$1 AND payload->>'dm_admission_id'=$2 AND status='pending' RETURNING request_message_id")
        .bind(workspace_id).bind(admission_id.to_string()).fetch_all(&mut *conn).await?;
    for message in sibling_cards {
        momo_messaging::patch_message_props_in_tx(
            conn,
            workspace_id,
            message,
            &json!({"status":"cancelled", "decided_at_ms":Utc::now().timestamp_millis()}),
        )
        .await?;
        momo_messaging::emit_message_edited_in_tx(
            conn,
            workspace_id,
            message,
            momo_messaging::EditedFrameRefs::IncludeIfEnabled(message_refs_enabled),
        )
        .await?;
    }
    sqlx::query("UPDATE dm_agent_admission SET revoked_at = clock_timestamp() WHERE workspace_id = $1 AND id = $2").bind(workspace_id).bind(admission_id).execute(&mut *conn).await?;
    sqlx::query("UPDATE agent_run SET status = 'cancelled', error = COALESCE($3, error), finished_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = ANY($2) AND status = 'awaiting_approval'").bind(workspace_id).bind(run_ids).bind(reason).execute(&mut *conn).await?;
    // ADR-0200 증보 8 L4 (#6067): each ended run's eye comes off — same tx.
    momo_messaging::status_reaction::on_runs_terminal_in_tx(conn, workspace_id, run_ids).await?;
    Ok(())
}

/// A request whose time ran out before a sweep came by: its cards and the run they hold end as the sweep ends them
/// (`approval_sweep::settle_expired_in_tx`), so that a call that is asked again never has two requests open. The caller holds
/// the locks of its cards and then the room's, and announces the cards itself ([`supersede_cards_in_tx`]).
pub(super) async fn settle_overdue_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    held_run: Uuid,
    lifecycle_events_enabled: bool,
) -> Result<(), DbError> {
    let now = Utc::now();
    let open: Vec<(Uuid, Option<Uuid>)> = sqlx::query_as("SELECT id, request_message_id FROM approval WHERE workspace_id = $1 AND run_id = $2 AND status = 'pending' ORDER BY id")
        .bind(ws)
        .bind(held_run)
        .fetch_all(&mut *conn)
        .await?;
    for (approval, card) in open {
        momo_agent::mark_approval_expired_in_tx(conn, approval, now, CONSENT_EXPIRED).await?;
        momo_outbox::enqueue_approval_resolved_in_tx(
            conn,
            ws,
            approval,
            channel,
            "expired",
            now,
            lifecycle_events_enabled,
        )
        .await?;
        if let Some(card) = card {
            let patch =
                momo_agent::decided_props_patch("expired", None, now, Some(CONSENT_EXPIRED));
            momo_messaging::patch_message_props_in_tx(conn, ws, card, &patch).await?;
        }
        let ended = momo_agent::end_parked_run_in_tx(
            conn,
            held_run,
            momo_agent::RunStatus::TimedOut,
            &json!({"code": "approval_expired", "approval_id": approval}),
        )
        .await?;
        if ended {
            // ADR-0200 증보 8 L4 (#6067): the eye comes off — same tx.
            momo_messaging::status_reaction::on_run_terminal_in_tx(conn, ws, held_run).await?;
            super::shared::emit_terminal_agent_status(
                conn,
                ws,
                channel,
                agent,
                held_run,
                momo_agent::RunStatus::TimedOut,
            )
            .await?;
        }
    }
    Ok(())
}

/// Whether `run` only holds a request to let its agent into a DM: no work was started, and what stops it takes the request
/// back (ADR-0217 증보 2, #8126).
pub(super) async fn run_only_asks_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    run: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar("SELECT COALESCE(input->>'hold' = 'channel_grant' AND input->>'dm_admission_id' IS NOT NULL, false) FROM agent_run WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(run)
        .fetch_optional(&mut *conn)
        .await?
        .unwrap_or(false))
}

/// ADR-0177 증보 D16-2, first half: take the row locks of the still-pending cards of every pending
/// admission in this DM **before** the `channel_seq` row — the order a vote takes them (the decision
/// route locks its card, then [`vote_in_tx`] locks the room) — so a leave and a vote never wait on
/// each other in opposite orders. Called only after the participant check.
pub(crate) async fn lock_pending_admission_cards_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query("SELECT a.id FROM approval a JOIN dm_agent_admission d ON d.workspace_id = a.workspace_id AND a.payload->>'dm_admission_id' = d.id::text WHERE a.workspace_id = $1 AND d.channel_id = $2 AND d.admitted_at IS NULL AND d.revoked_at IS NULL AND a.status = 'pending' ORDER BY a.id FOR UPDATE OF a")
        .bind(workspace_id).bind(channel_id).fetch_all(&mut *conn).await?;
    Ok(())
}

/// ADR-0177 증보 D16-2, second half (under the room lock): cancel every admission of this DM that is
/// neither granted nor revoked — including one past its expiry the sweep has not reached — exactly
/// as a rejection would. Returns how many were cancelled.
pub(crate) async fn cancel_pending_admissions_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    message_refs_enabled: bool,
) -> Result<usize, DbError> {
    let pending: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM dm_agent_admission WHERE workspace_id = $1 AND channel_id = $2 AND admitted_at IS NULL AND revoked_at IS NULL ORDER BY id FOR UPDATE")
        .bind(workspace_id).bind(channel_id).fetch_all(&mut *conn).await?;
    call_off_in_tx(conn, workspace_id, &pending, None, message_refs_enabled).await?;
    Ok(pending.len())
}

/// End each of these admissions, none of them granted, with the run that holds it.
async fn call_off_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    admissions: &[Uuid],
    reason: Option<&Value>,
    message_refs_enabled: bool,
) -> Result<(), DbError> {
    for admission_id in admissions {
        let run_ids: Vec<Uuid> = sqlx::query_scalar("SELECT DISTINCT run_id FROM approval WHERE workspace_id = $1 AND payload->>'dm_admission_id' = $2 AND run_id IS NOT NULL")
            .bind(workspace_id).bind(admission_id.to_string()).fetch_all(&mut *conn).await?;
        cancel_unadmitted_in_tx(
            conn,
            workspace_id,
            *admission_id,
            &run_ids,
            reason,
            message_refs_enabled,
        )
        .await?;
    }
    Ok(())
}

/// SQL boolean expression over `d` = `dm_agent_admission` and `$3` = the people as [`humans`] reads them: the request can never
/// be granted any more (ADR-0217 결정 3 · 증보 2, #8126).
///
/// * The people who sit there now are not the ones who called and were asked. Somebody was suspended or left the workspace, or
///   came back.
/// * The agent was removed or archived.
/// * What the agent runs on outside is not what people were asked about: the connection ended, or it is another one. The
///   connection an agent has is read as a mention reads it (`momo_agent::load_mention_candidates_in_tx`).
///
/// An agent that is paused or away for a while is none of these, nor is a choice of model that does not hold now: both come back,
/// and the request is still about the same thing.
const CAN_NEVER_BE_GRANTED: &str = concat!(
    "(ARRAY(SELECT unnest(d.required_human_ids || d.requested_by) ORDER BY 1) IS DISTINCT FROM $3::uuid[] \
      OR NOT EXISTS (SELECT 1 FROM member m WHERE m.workspace_id = d.workspace_id AND m.id = d.agent_member_id \
                        AND m.deleted_at IS NULL) \
      OR EXISTS (SELECT 1 FROM team_agent_lifecycle tal WHERE tal.workspace_id = d.workspace_id \
                    AND tal.agent_member_id = d.agent_member_id AND tal.archived_at IS NOT NULL) \
      OR d.connection_id IS DISTINCT FROM ( \
           SELECT hc.id FROM hosted_agent_connection hc \
             JOIN token t ON t.workspace_id = hc.workspace_id AND t.id = hc.active_token_id \
            WHERE hc.workspace_id = d.workspace_id AND hc.agent_member_id = d.agent_member_id AND ",
    momo_wire::hosted_attached_sql!(),
    " ORDER BY hc.id LIMIT 1))"
);

/// Whether this request can never be granted any more, by the people who sit there now.
async fn can_never_be_granted_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    admission_id: Uuid,
    people: &[Uuid],
) -> Result<bool, DbError> {
    let sql = format!(
        "SELECT {CAN_NEVER_BE_GRANTED} FROM dm_agent_admission d WHERE d.workspace_id = $1 AND d.id = $2"
    );
    Ok(sqlx::query_scalar(&sql)
        .bind(workspace_id)
        .bind(admission_id)
        .bind(people)
        .fetch_one(&mut *conn)
        .await?)
}

/// The requests of this DM that can never be granted any more ([`CAN_NEVER_BE_GRANTED`]) end as a rejection would.
///
/// The caller holds the room's lock and gives the people as [`humans`] read them under it. It has asked before whether anything
/// new may be said there: somebody away is missing from these people, and a block must not be told from that (ADR-0241 D6).
/// A request whose time is up stays for the sweep. It ran out, and that can be asked again.
pub(super) async fn call_off_dead_requests_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    people: &[Uuid],
    message_refs_enabled: bool,
) -> Result<(), DbError> {
    let sql = format!(
        "SELECT d.id FROM dm_agent_admission d \
          WHERE d.workspace_id = $1 AND d.channel_id = $2 AND d.admitted_at IS NULL AND d.revoked_at IS NULL \
            AND d.expires_at > clock_timestamp() AND {CAN_NEVER_BE_GRANTED} \
            AND EXISTS (SELECT 1 FROM approval a WHERE a.workspace_id = d.workspace_id \
                           AND a.payload->>'dm_admission_id' = d.id::text AND a.status = 'pending') \
          ORDER BY d.id FOR UPDATE OF d"
    );
    let dead: Vec<Uuid> = sqlx::query_scalar(&sql)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(people)
        .fetch_all(&mut *conn)
        .await?;
    call_off_in_tx(conn, workspace_id, &dead, None, message_refs_enabled).await
}

/// The requests for an agent that is archived end with its other runs, in every DM (ADR-0217 증보 2, #8126). Returns how many
/// there were.
///
/// Their cards are locked first, as a vote takes them. A card that is open under its lock belongs to a request that nobody
/// granted, because the last yes needs that lock.
pub(super) async fn cancel_pending_admissions_of_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    reason: &Value,
    message_refs_enabled: bool,
) -> Result<usize, DbError> {
    let mut pending: Vec<Uuid> = sqlx::query_scalar("SELECT d.id FROM approval a JOIN dm_agent_admission d ON d.workspace_id = a.workspace_id AND a.payload->>'dm_admission_id' = d.id::text WHERE a.workspace_id = $1 AND d.agent_member_id = $2 AND d.admitted_at IS NULL AND d.revoked_at IS NULL AND a.status = 'pending' ORDER BY a.id FOR UPDATE OF a")
        .bind(workspace_id).bind(agent_member_id).fetch_all(&mut *conn).await?;
    pending.sort_unstable();
    pending.dedup();
    call_off_in_tx(
        conn,
        workspace_id,
        &pending,
        Some(reason),
        message_refs_enabled,
    )
    .await?;
    Ok(pending.len())
}

/// The pending admissions that a message is behind: it called the agent, or it is one of the cards that ask. The message is
/// being deleted, so nobody can say yes any more, and they end as a rejection would (ADR-0241 D7 ④, #8175). An invitation
/// into a new group has no call behind it, only the server's line that says so, and that line may go.
///
/// The caller has cancelled the card itself if the message is one, holds no lock on the message yet, and gives the reason
/// the held run ends with.
pub(crate) async fn cancel_admissions_of_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    reason: &Value,
    message_refs_enabled: bool,
) -> Result<(), DbError> {
    let behind: Vec<(Uuid, Vec<Uuid>)> = sqlx::query_as(
        "SELECT d.id, ARRAY(SELECT DISTINCT a.run_id FROM approval a \
                             WHERE a.workspace_id = d.workspace_id AND a.payload->>'dm_admission_id' = d.id::text \
                               AND a.run_id IS NOT NULL \
                             ORDER BY 1) \
           FROM dm_agent_admission d \
          WHERE d.workspace_id = $1 AND d.admitted_at IS NULL AND d.revoked_at IS NULL \
            AND ((d.trigger_message_id = $2 \
                  AND NOT EXISTS (SELECT 1 FROM approval h JOIN agent_run r ON r.id = h.run_id \
                                   WHERE h.workspace_id = d.workspace_id AND h.payload->>'dm_admission_id' = d.id::text \
                                     AND r.input->>'admission_only' = 'true')) \
                 OR EXISTS (SELECT 1 FROM approval c \
                             WHERE c.workspace_id = d.workspace_id AND c.request_message_id = $2 \
                               AND c.payload->>'dm_admission_id' = d.id::text)) \
          ORDER BY d.id",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await?;
    for (admission_id, run_ids) in behind {
        // Runs before approvals, as everywhere in a delete.
        sqlx::query("SELECT id FROM agent_run WHERE workspace_id = $1 AND id = ANY($2) ORDER BY id FOR UPDATE")
            .bind(workspace_id)
            .bind(&run_ids)
            .execute(&mut *conn)
            .await?;
        cancel_unadmitted_in_tx(
            conn,
            workspace_id,
            admission_id,
            &run_ids,
            Some(reason),
            message_refs_enabled,
        )
        .await?;
    }
    Ok(())
}

/// Why [`vote_in_tx`] refused a DM agent admission vote before writing any row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VoteRefusal {
    /// Caller is not the card's pinned human target.
    Forbidden,
    /// Malformed payload, closed room, or agent no longer invocable.
    Invalid,
    /// The request is over: only this card was left open, or it could never be granted
    /// any more and has just ended for everybody. There is nothing to decide: the card is
    /// closed and the person is told how it stands (#8126).
    Over,
    /// Room already has 10 active participants (`dm_active_member_count >= 10`)
    /// and the target agent is not already seated (ADR-0221 D4).
    MemberCap,
    /// The conversation takes nothing new (ADR-0241 D6, #8175). Whoever is let in is told of there, so nobody is let in;
    /// the card stays, and it can be said no to.
    Unavailable,
}

/// True when seating `agent_id` would exceed the DM active-member cap (10).
///
/// Uses the same `dm_active_member_count` SQL function as the DB trigger
/// `membership_dm_member_cap_trg` (ADR-0221 D4), under the caller's `lock_room`
/// (`channel_seq FOR UPDATE`) lock, so suspended seats and concurrent writes
/// observe one consistent count.
pub(super) async fn dm_room_at_member_cap_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    agent_id: Uuid,
) -> Result<bool, DbError> {
    let at_cap: bool = sqlx::query_scalar(
        "SELECT public.dm_active_member_count($1, $2) >= $4 \
            AND NOT EXISTS ( \
              SELECT 1 FROM public.membership m \
               WHERE m.workspace_id = $1 \
                 AND m.channel_id = $2 \
                 AND m.member_id = $3 \
                 AND m.left_at IS NULL \
            )",
    )
    .bind(ws)
    .bind(channel)
    .bind(agent_id)
    .bind(momo_messaging::GROUP_DM_MAX_MEMBERS as i64)
    .fetch_one(&mut *conn)
    .await?;
    Ok(at_cap)
}

/// A vote only settles this person's card. Admission requires every card, the
/// same human audience, a live caller/agent/runtime, room capacity below 10,
/// and an unexpired request.
pub(crate) async fn vote_in_tx(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    person: Uuid,
    approve: bool,
    state: &AppState,
) -> Result<Result<&'static str, VoteRefusal>, DbError> {
    if momo_agent::decider::pinned_target_member(&approval.payload) != Some(person) {
        return Ok(Err(VoteRefusal::Forbidden));
    }
    let Some(id) = approval.payload["dm_admission_id"]
        .as_str()
        .and_then(|s| Uuid::parse_str(s).ok())
    else {
        return Ok(Err(VoteRefusal::Invalid));
    };
    if !lock_room(conn, approval.workspace_id, approval.channel_id).await? {
        return Ok(Err(VoteRefusal::Invalid));
    }
    let Some(row) = sqlx::query("SELECT * FROM dm_agent_admission WHERE workspace_id = $1 AND id = $2 AND channel_id = $3 FOR UPDATE")
        .bind(approval.workspace_id).bind(id).bind(approval.channel_id).fetch_optional(&mut *conn).await? else { return Ok(Err(VoteRefusal::Invalid)); };
    let requester: Uuid = row.try_get("requested_by")?;
    let agent_id: Uuid = row.try_get("agent_member_id")?;
    let required: Vec<Uuid> = row.try_get("required_human_ids")?;
    let expires: chrono::DateTime<Utc> = row.try_get("expires_at")?;
    if row
        .try_get::<Option<chrono::DateTime<Utc>>, _>("revoked_at")?
        .is_some()
        || row
            .try_get::<Option<chrono::DateTime<Utc>>, _>("admitted_at")?
            .is_some()
    {
        return Ok(Err(VoteRefusal::Over));
    }
    if approve && expires > Utc::now() {
        // Before the audience is looked at: somebody away is missing from it, and that has the same answer as a block.
        // The room's lock is the counter that `dm_unavailable_in_tx` wants taken first.
        if momo_messaging::dm_unavailable_in_tx(
            conn,
            approval.workspace_id,
            approval.channel_id,
            DmWriter::Person,
        )
        .await?
        {
            return Ok(Err(VoteRefusal::Unavailable));
        }
        let people = humans(conn, approval.workspace_id, approval.channel_id).await?;
        if can_never_be_granted_in_tx(conn, approval.workspace_id, id, &people).await? {
            // Not among the people it was made for, or not for the agent it was made for: the yeses can never come together
            // (결정 3). It ends for everybody now, not at its time (#8126). The pressed card is announced with the answer, the
            // others here.
            momo_agent::cancel_pending_approval_in_tx(
                conn,
                approval.workspace_id,
                approval.id,
                Utc::now(),
            )
            .await?;
            cancel_unadmitted_in_tx(
                conn,
                approval.workspace_id,
                id,
                &[approval.run_id],
                None,
                state.message_refs_enabled,
            )
            .await?;
            return Ok(Err(VoteRefusal::Over));
        }
        let connection: Option<Uuid> = row.try_get("connection_id")?;
        if !super::agent_mentions::reprove_dm_admission_in_tx(
            conn,
            state,
            approval.workspace_id,
            approval.channel_id,
            requester,
            agent_id,
            connection,
            &approval.run_input,
        )
        .await?
        {
            return Ok(Err(VoteRefusal::Invalid));
        }
        // Check active DM seat cap BEFORE writing any approval/membership row so
        // a full room answers a deterministic refusal with 0 writes and leaves
        // prior votes untouched instead of tripping the DB trigger (500).
        if dm_room_at_member_cap_in_tx(conn, approval.workspace_id, approval.channel_id, agent_id)
            .await?
        {
            return Ok(Err(VoteRefusal::MemberCap));
        }
    }
    let status = if expires <= Utc::now() {
        "expired"
    } else if approve {
        "approved"
    } else {
        "rejected"
    };
    let now = Utc::now();
    let transitioned = if status == "expired" {
        momo_agent::mark_approval_expired_in_tx(conn, approval.id, now, CONSENT_EXPIRED).await?
    } else {
        momo_agent::mark_approval_decided_in_tx(conn, approval.id, status, person, now, None)
            .await?
    };
    if transitioned {
        momo_outbox::enqueue_approval_resolved_in_tx(
            conn,
            approval.workspace_id,
            approval.id,
            approval.channel_id,
            status,
            now,
            state.lifecycle_events_enabled || momo_outbox::lifecycle_events_enabled_from_env(),
        )
        .await?;
    }
    if status != "approved" {
        cancel_unadmitted_in_tx(
            conn,
            approval.workspace_id,
            id,
            &[approval.run_id],
            None,
            state.message_refs_enabled,
        )
        .await?;
        return Ok(Ok(status));
    }
    say_who_still_waits_in_tx(conn, approval, state.message_refs_enabled).await?;
    let complete: bool = sqlx::query_scalar("SELECT NOT EXISTS (SELECT 1 FROM unnest($2::uuid[]) AS p(member_id) WHERE NOT EXISTS (SELECT 1 FROM approval a WHERE a.workspace_id = $1 AND a.payload->>'dm_admission_id' = $3 AND a.payload->'action'->'pins'->>'target' = p.member_id::text AND a.status = 'approved' AND a.expires_at > now()))")
        .bind(approval.workspace_id).bind(&required).bind(id.to_string()).fetch_one(&mut *conn).await?;
    if !complete {
        return Ok(Ok(status));
    }
    let mut expected = required.clone();
    expected.push(requester);
    expected.sort_unstable();
    if humans(conn, approval.workspace_id, approval.channel_id).await? != expected {
        return Err(sqlx::Error::Protocol("DM audience changed during consent".into()).into());
    }
    let connection: Option<Uuid> = row.try_get("connection_id")?;
    if !super::agent_mentions::reprove_dm_admission_in_tx(
        conn,
        state,
        approval.workspace_id,
        approval.channel_id,
        requester,
        agent_id,
        connection,
        &approval.run_input,
    )
    .await?
    {
        // Roll back the final vote as well: a failed re-proof never spends consent.
        return Err(sqlx::Error::Protocol("DM admission is no longer invocable".into()).into());
    }
    let cutover: i64 = sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
        .bind(approval.channel_id)
        .fetch_one(&mut *conn)
        .await?;
    lock_agent_seat(conn, approval.workspace_id, approval.channel_id, agent_id).await?;
    take_the_rooms_answer_mode_in_tx(conn, approval.workspace_id, approval.channel_id, agent_id)
        .await?;
    sqlx::query("UPDATE dm_agent_admission SET admitted_at = clock_timestamp(), admitted_after_seq = $3 WHERE workspace_id = $1 AND id = $2 AND admitted_at IS NULL AND revoked_at IS NULL").bind(approval.workspace_id).bind(id).bind(cutover).execute(&mut *conn).await?;
    let joined: bool = sqlx::query_scalar(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role, joined_at) \
         VALUES ($1,$2,$3,'member',clock_timestamp()) \
         ON CONFLICT (channel_id,member_id) DO UPDATE SET left_at = NULL, joined_at = EXCLUDED.joined_at \
         RETURNING old.id IS NULL OR old.left_at IS NOT NULL",
    )
    .bind(approval.workspace_id)
    .bind(approval.channel_id)
    .bind(agent_id)
    .fetch_one(&mut *conn)
    .await?;
    // The original pair may start a new private 1:1. This conversation keeps its id.
    sqlx::query(
        "UPDATE channel SET dm_key = 'admitted:' || id::text WHERE workspace_id = $1 AND id = $2",
    )
    .bind(approval.workspace_id)
    .bind(approval.channel_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query("UPDATE agent_run SET status = 'succeeded', finished_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2 AND status = 'awaiting_approval'").bind(approval.workspace_id).bind(approval.run_id).execute(&mut *conn).await?;
    // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx.
    momo_messaging::status_reaction::on_run_terminal_in_tx(
        conn,
        approval.workspace_id,
        approval.run_id,
    )
    .await?;
    let name: String =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(approval.workspace_id)
            .bind(agent_id)
            .fetch_one(&mut *conn)
            .await?;
    if !system_line(
        conn,
        approval.workspace_id,
        approval.channel_id,
        person,
        agent_id,
        &joined_body(&name),
        json!({"event": momo_messaging::DM_AGENT_MEMBERSHIP_EVENT_JOINED}),
    )
    .await?
    {
        // Asked above, and nobody could shut it since. An agent is not let in without a word.
        return Err(sqlx::Error::Protocol("DM took no line about its new agent".into()).into());
    }
    if joined {
        momo_messaging::dm::emit_dm_members_changed_in_tx(
            conn,
            approval.workspace_id,
            &[approval.channel_id],
        )
        .await?;
    }
    if !is_admission_only(&approval.run_input) {
        let trigger: Uuid = row.try_get("trigger_message_id")?;
        let requested = momo_agent::validate_request_routing(approval.run_input.get("routing"))
            .map_err(|invalid| sqlx::Error::Protocol(invalid.to_string()))?;

        super::agent_mentions::enqueue_dm_admission_trigger_in_tx(
            conn,
            state,
            approval.workspace_id,
            approval.channel_id,
            requester,
            agent_id,
            trigger,
            requested.as_ref(),
        )
        .await?;
    }
    write_audit(
        conn,
        &AuditEntry::new(approval.workspace_id, "dm.agent.admitted")
            .by(person)
            .about(agent_id)
            .target("dm_agent_admission", id)
            .with_schema(
                "momo.dm_agent_admission.v1",
                json!({"channel_id":approval.channel_id,"after_seq":cutover}),
            ),
    )
    .await?;
    Ok(Ok(status))
}

/// A line about an agent that came or went, or that now answers at other times (`dm_agent_answers`, `dm_speaker`, #8097).
/// `event` is `{"event": …}` and what else a client needs to say it in its reader's language. `false`: the conversation takes
/// nothing new, and there is none (ADR-0241 D6, #8175).
pub(super) async fn system_line(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    author: Uuid,
    agent: Uuid,
    body: &str,
    event: Value,
) -> Result<bool, DbError> {
    let mut props = json!({
        "kind": momo_messaging::DM_SYSTEM_KIND_AGENT_MEMBERSHIP,
        "agent_member_id": agent,
    });
    if let (Some(props), Value::Object(event)) = (props.as_object_mut(), event) {
        props.extend(event);
    }
    let sent = send_line_or_skip_in_tx(
        conn,
        ws,
        NewMessage {
            channel_id: channel,
            author_member_id: author,
            message_type: MessageType::System,
            body: Some(body.into()),
            props,
            root_id: None,
            reply_to_id: None,
            client_msg_id: None,
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
        DmWriter::AgentOrServer,
    )
    .await?;
    Ok(sent.is_some())
}

/// End one seated agent's DM seat under the caller's already-held room lock
/// (`channel_seq FOR UPDATE`). Shared by explicit removal (`DELETE …/dms/{ch}/agents/{agent}`,
/// ADR-0217) and last-human group DM archival (ADR-0221 D9 ⑤). Never changes `channel.dm_key`.
async fn remove_seated_agent_under_room_lock_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    actor: Uuid,
    message_refs_enabled: bool,
    require_admitted_row: bool,
) -> Result<bool, DbError> {
    lock_agent_seat(conn, ws, channel, agent).await?;
    let seated: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM dm_agent_admission \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND admitted_at IS NOT NULL AND revoked_at IS NULL)",
    )
    .bind(ws)
    .bind(channel)
    .bind(agent)
    .fetch_one(&mut *conn)
    .await?;
    if require_admitted_row && !seated {
        return Ok(false);
    }
    // The standard hosted reference needs the still-valid seat. Its stop
    // and the revocation below commit together under the exclusive lock.
    super::agent_runs::cancel_agent_runs_in_tx(
        conn,
        ws,
        agent,
        Some(channel),
        false,
        actor,
        message_refs_enabled,
    )
    .await?;
    let admitted_changed = sqlx::query(
        "UPDATE dm_agent_admission SET revoked_at = clock_timestamp() \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND admitted_at IS NOT NULL AND revoked_at IS NULL",
    )
    .bind(ws)
    .bind(channel)
    .bind(agent)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    if require_admitted_row && admitted_changed == 0 {
        return Ok(false);
    }
    let membership_changed = sqlx::query(
        "UPDATE membership SET left_at = clock_timestamp() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 AND left_at IS NULL",
    )
    .bind(ws)
    .bind(channel)
    .bind(agent)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    if admitted_changed == 0 && membership_changed == 0 {
        return Ok(false);
    }
    if membership_changed > 0 {
        momo_outbox::emit_room_release_in_tx(conn, ws, channel, agent).await?;
        // Bulk removal belongs to the human leave transaction, which signals once at the end.
        if require_admitted_row {
            momo_messaging::dm::emit_dm_members_changed_in_tx(conn, ws, &[channel]).await?;
        }
    }
    let name: String =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(agent)
            .fetch_one(&mut *conn)
            .await?;
    // The agent goes whether or not anything may be said about it (ADR-0241 D6, #8175).
    system_line(
        conn,
        ws,
        channel,
        actor,
        agent,
        &removed_body(&name),
        json!({"event": momo_messaging::DM_AGENT_MEMBERSHIP_EVENT_REMOVED}),
    )
    .await?;
    write_audit(
        conn,
        &AuditEntry::new(ws, "dm.agent.removed")
            .by(actor)
            .about(agent)
            .target("channel", channel),
    )
    .await?;
    Ok(true)
}

/// End every seated agent's seat in a group DM that is archiving on last-human
/// departure (ADR-0221 D9 ⑤), in deterministic `agent_member_id ASC` order under
/// the caller's already-held `channel_seq FOR UPDATE` lock.
pub(crate) async fn remove_all_seated_agents_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    actor: Uuid,
    message_refs_enabled: bool,
) -> Result<usize, DbError> {
    let agents: Vec<Uuid> = sqlx::query_scalar(
        "SELECT agent_id FROM ( \
           SELECT agent_member_id AS agent_id \
             FROM dm_agent_admission \
            WHERE workspace_id = $1 \
              AND channel_id = $2 \
              AND admitted_at IS NOT NULL \
              AND revoked_at IS NULL \
           UNION \
           SELECT ms.member_id AS agent_id \
             FROM membership ms \
             JOIN member m \
               ON m.workspace_id = ms.workspace_id \
              AND m.id = ms.member_id \
            WHERE ms.workspace_id = $1 \
              AND ms.channel_id = $2 \
              AND ms.left_at IS NULL \
              AND m.kind = 'agent' \
         ) seated \
         ORDER BY agent_id ASC",
    )
    .bind(ws)
    .bind(channel)
    .fetch_all(&mut *conn)
    .await?;
    let mut removed = 0usize;
    for agent_id in agents {
        if remove_seated_agent_under_room_lock_in_tx(
            conn,
            ws,
            channel,
            agent_id,
            actor,
            message_refs_enabled,
            false,
        )
        .await?
        {
            removed += 1;
        }
    }
    Ok(removed)
}

/// Any active human participant can remove a consented agent; admins outside
/// the DM have no authority. Existing human↔agent 1:1 DMs keep their old path.
pub async fn remove(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((ws, channel, agent)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ApiError> {
    if principal.workspace_id != ws || principal.kind != PrincipalKind::Human {
        return Err(ApiError::forbidden("human DM participant required"));
    }
    let message_refs_enabled = state.message_refs_enabled;
    let found = momo_db::with_tenant_tx(&state.pool, ws, move |conn| {
        Box::pin(async move {
            // Check participation before taking a run lock, then prove it again under the room lock.
            if !momo_agent::is_active_human_channel_member_in_tx(conn, channel, principal.member_id)
                .await?
            {
                return Ok(false);
            }
            super::agent_runs::lock_seat_runs_in_tx(conn, ws, agent, channel, false).await?;
            if !lock_room(conn, ws, channel).await?
                || !humans(conn, ws, channel)
                    .await?
                    .contains(&principal.member_id)
            {
                return Ok(false);
            }
            remove_seated_agent_under_room_lock_in_tx(
                conn,
                ws,
                channel,
                agent,
                principal.member_id,
                message_refs_enabled,
                true,
            )
            .await
        })
    })
    .await
    .map_err(|e| ApiError::internal("dm_agents.remove", e))?;
    if !found {
        return Err(ApiError::not_found("DM agent membership not found"));
    }
    Ok(Json(json!({"removed":true})))
}

/// Same key as migration 156's message trigger, after the channel sequence lock.
/// A writer keeps its shared lock until commit; no seat change can overtake it.
async fn lock_agent_seat(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
) -> Result<(), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('dm-agent:' || $1::text || ':' || $2::text || ':' || $3::text, 0))")
        .bind(ws)
        .bind(channel)
        .bind(agent)
        .execute(conn)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ADR-0221 D6 ⑪: pre-admission card wording omits 「부른 메시지 하나」 on the
    /// reading-scope row, and adds the hosted external-runtime delivery row only
    /// when the agent runs on a hosted runtime. `@`-mention cards keep their
    /// reading scope, and say the same of an external runtime (#8097).
    #[test]
    fn admission_card_rows_match_mode_and_hosted_runtime_contract() {
        let pre_managed = admission_card_rows("루나", "luna", false, AdmissionMode::PreAdmission);
        assert_eq!(pre_managed.len(), 3, "{pre_managed:?}");
        assert_eq!(pre_managed[0]["label"], json!("에이전트"));
        assert_eq!(pre_managed[0]["value"], json!("루나 (@luna)"));
        assert_eq!(pre_managed[1]["label"], json!("읽는 범위"));
        let pre_scope = pre_managed[1]["value"].as_str().expect("reading scope");
        assert_eq!(pre_scope, "들어온 뒤의 글만 봐요. 이전 대화는 보지 않아요.");
        assert!(
            !pre_scope.contains("부른 메시지 하나"),
            "pre-admission must not promise a trigger user message: {pre_scope}"
        );
        assert_eq!(pre_managed[2]["label"], json!("내보내기"));

        let pre_hosted = admission_card_rows("외부봇", "extbot", true, AdmissionMode::PreAdmission);
        assert_eq!(pre_hosted.len(), 4, "{pre_hosted:?}");
        assert_eq!(pre_hosted[1]["label"], json!("읽는 범위"));
        assert_eq!(
            pre_hosted[1]["value"],
            json!("들어온 뒤의 글만 봐요. 이전 대화는 보지 않아요.")
        );
        assert_eq!(pre_hosted[2]["label"], json!("외부 전달"));
        assert_eq!(
            pre_hosted[2]["value"],
            json!("이 대화의 글이 외부 런타임으로 전달돼요.")
        );
        assert_eq!(pre_hosted[3]["label"], json!("내보내기"));

        let mention = admission_card_rows("루나", "luna", true, AdmissionMode::Mention);
        assert_eq!(mention.len(), 4, "{mention:?}");
        assert_eq!(
            mention[1]["value"],
            json!("들어온 뒤의 글과 부른 메시지 하나만 봐요. 이전 대화는 보지 않아요.")
        );
        assert_eq!(mention[2], pre_hosted[2], "{mention:?}");
        let mention_managed = admission_card_rows("루나", "luna", false, AdmissionMode::Mention);
        assert_eq!(mention_managed.len(), 3, "{mention_managed:?}");
    }

    /// ADR-0221 D6: server-written `agent_invited` system line uses proper Korean
    /// object particle (을/를/을(를)) and names both creator and agent.
    #[test]
    fn agent_invited_body_selects_korean_object_particle() {
        assert_eq!(
            agent_invited_body("앨리스", "팀봇"),
            "앨리스님이 팀봇을 이 대화에 부르고 싶어 해요"
        );
        assert_eq!(
            agent_invited_body("앨리스", "루나"),
            "앨리스님이 루나를 이 대화에 부르고 싶어 해요"
        );
        assert_eq!(
            agent_invited_body("앨리스", "Hermes"),
            "앨리스님이 Hermes을(를) 이 대화에 부르고 싶어 해요"
        );
    }

    /// ADR-0217 증보 2 (#8126): the card says the time its request has, which where it was raised decides and nothing else,
    /// and every sentence of an agent's coming and going has the particle its name wants.
    #[test]
    fn every_sentence_has_its_time_and_its_particle() {
        use AdmissionMode::{Mention, PreAdmission};
        use RaisedIn::{Conversation, GroupCreation};
        let day = 24 * 60 * 60;
        for (raised_in, seconds, said) in [
            (GroupCreation, 15 * 60, "15분이 지나면"),
            (Conversation, day, "하루가 지나면"),
        ] {
            assert_eq!(raised_in.waits().as_secs(), seconds);
            for mode in [Mention, PreAdmission] {
                let summary = admission_summary("코메토", mode, raised_in);
                assert!(summary.contains(said), "{summary}");
                assert!(summary.contains("코메토가 이 대화에 들어와"), "{summary}");
            }
        }
        assert_eq!(
            admission_summary("루닛", Mention, Conversation),
            "모두 허락하면 루닛이 이 대화에 들어와 이후 대화를 보고 답해요. 허락하지 않거나 하루가 지나면 들어오지 않아요."
        );
        assert_eq!(
            admission_summary("코메토", PreAdmission, Conversation),
            "모두 허락하면 코메토가 이 대화에 들어와 이후 대화를 봐요. 허락하지 않거나 하루가 지나면 들어오지 않아요."
        );
        for (agent, called, joined, removed) in [
            (
                "코메토",
                "서연님이 코메토를 불렀어요",
                "코메토가 들어왔어요 · 이후 대화를 봐요",
                "코메토를 내보냈어요 · 이제 이 대화를 보지 못해요",
            ),
            (
                "루닛",
                "서연님이 루닛을 불렀어요",
                "루닛이 들어왔어요 · 이후 대화를 봐요",
                "루닛을 내보냈어요 · 이제 이 대화를 보지 못해요",
            ),
        ] {
            assert_eq!(agent_called_body("서연", agent), called);
            assert_eq!(joined_body(agent), joined);
            assert_eq!(removed_body(agent), removed);
        }
    }

    /// ADR-0221 D6: `is_admission_only` is true strictly for boolean `true` in the
    /// server-owned held run input and defaults to false for legacy `@`-mention runs.
    #[test]
    fn is_admission_only_requires_explicit_true_boolean() {
        assert!(is_admission_only(
            &json!({"hold": "channel_grant", "admission_only": true})
        ));
        assert!(!is_admission_only(&json!({"hold": "channel_grant"})));
        assert!(!is_admission_only(
            &json!({"hold": "channel_grant", "admission_only": false})
        ));
        assert!(!is_admission_only(
            &json!({"hold": "channel_grant", "admission_only": "true"})
        ));
    }
}
