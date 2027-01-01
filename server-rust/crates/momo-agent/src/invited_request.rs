//! The request an agent that came in by an invite is handed (ADR-0162 증보 22 WK6 ③ ④, #8092).
//!
//! Such an agent is somebody's assistant, and the product behind it decides for itself whom it obeys. Two things let it
//! decide:
//!
//! * its `work.prompt` holds the words of the **one person** who asked — all of them, and nobody else's;
//! * `work.askedByInviter` says whether that person is the one who invited it as their own.
//!
//! Every read here is of rows the server wrote, at the moment it is asked. No word in a message can change an answer.
//! The jobs of every other connection are neither read nor written by this module.
//!
//! The order of the writes is the route's (`routes::invited_requests` in momo-server).

use std::collections::BTreeSet;

use momo_db::DbError;
use serde_json::{json, Value};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::entangled::{DM_COALESCED_ACTION, THREAD_WAKE_COALESCED_ACTION};

/// Is the request behind `run_id` the inviter's own, made by hand in the app just now?
///
/// All three, now, and whatever is missing makes it `false`:
/// 1. the invite this connection came in by was made with 「내 비서예요」 (`agent_invite.is_my_assistant`);
/// 2. the person who made that invite is still an active member (a guest is not one);
/// 3. that very person asked, and the run carries the app's stamp (`agent_run.called_via`, ADR-0222 K1). A developer
///    token, a timed message, a reply from a notification, a signal and another agent leave none.
///
/// It says who asked. It widens nothing: what the agent may do in oort is read from its connection, never from here.
pub async fn asked_by_inviter_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    run_id: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM agent_run r \
           JOIN agent_invite i ON i.workspace_id = r.workspace_id AND i.connection_id = $2 \
                              AND i.agent_member_id = r.agent_member_id AND i.status = 'entered' \
           JOIN member p ON p.workspace_id = i.workspace_id AND p.id = i.invited_by_member_id \
                        AND p.kind = 'human' AND p.status = 'active' AND p.deleted_at IS NULL \
           JOIN workspace_membership wm ON wm.workspace_id = p.workspace_id AND wm.member_id = p.id \
                                       AND wm.role <> 'guest' \
           LEFT JOIN message tm ON tm.workspace_id = r.workspace_id AND tm.id = r.trigger_message_id \
          WHERE r.workspace_id = $1 AND r.id = $3 \
            AND i.is_my_assistant \
            AND r.called_via = 'app' \
            AND COALESCE(r.requested_by_member_id, tm.author_member_id) = i.invited_by_member_id)",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(run_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// Messages one request holds at most, the one that began it among them. One more is a request of its own.
pub const MAX_JOINED_MESSAGES: usize = 20;
/// Characters they hold together at most.
pub const MAX_JOINED_CHARS: i64 = 20_000;

/// Where a request must have been made for its author's next message to go on with it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestPlace {
    /// The top level of a 1:1 with the agent, or of a DM two people share with it (ADR-0217 증보 2026-12-28).
    DirectMessage,
    /// The thread with this root: the message that began the request is its root, or a reply in it.
    Thread(Uuid),
    /// Anywhere in the channel. Only for the calls that waited for one card: they go out as one request for each person.
    Channel,
}

/// A person's request that the agent has not taken yet, its job locked for the rest of the transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaitingRequest {
    pub agent_member_id: Uuid,
    pub run_id: Uuid,
    pub job_outbox_id: i64,
    pub trigger_message_id: Uuid,
    /// The messages that joined it before (`payload.folded_message_ids`).
    pub folded_message_ids: Vec<Uuid>,
}

/// The newest request `author_member_id` made **by hand in the app** at `place` that the agent has not taken.
///
/// Nobody else's request, none a tool or a timer sent (`called_via`), none another run handed over, no 「맡기기」 and
/// no signal: each of those stays the request it was made as.
///
/// A request is in the thread of every message it holds, not only of the one that began it: the calls that waited for one
/// card are one request, whichever threads they were made in.
///
/// `FOR UPDATE OF o` as in [`crate::thread_wake`]: whoever claims jobs skips the row until this transaction commits,
/// so what joins it is either read with it or never joined.
pub async fn waiting_request_of_author_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    author_member_id: Uuid,
    place: RequestPlace,
) -> Result<Option<WaitingRequest>, DbError> {
    let (top_level_only, root) = match place {
        RequestPlace::DirectMessage => (true, None),
        RequestPlace::Thread(root) => (false, Some(root)),
        RequestPlace::Channel => (false, None),
    };
    let found: Option<(Uuid, i64, Uuid, Option<Value>)> = sqlx::query_as(
        "SELECT r.id, o.id, tm.id, o.payload->'folded_message_ids' FROM outbox o \
           JOIN agent_run r ON r.workspace_id = o.workspace_id \
                           AND upper(r.id::text) = upper(o.payload->>'run_id') \
           JOIN message tm ON tm.workspace_id = r.workspace_id AND tm.id = r.trigger_message_id \
          WHERE o.workspace_id = $1 \
            AND o.kind = 'agent_job' \
            AND o.partition_key = $2 \
            AND o.status = 'pending' \
            AND o.lease_owner IS NULL \
            AND NOT o.payload ?| ARRAY['finish_only', 'work', 'signal'] \
            AND r.agent_member_id = $2 AND r.channel_id = $3 \
            AND r.status = 'queued' AND r.parent_run_id IS NULL \
            AND r.called_via = 'app' \
            AND tm.author_member_id = $4 AND tm.deleted_at IS NULL AND tm.sent_via IS NULL \
            AND ($5::boolean = false OR tm.root_id IS NULL) \
            AND ($6::uuid IS NULL OR COALESCE(tm.root_id, tm.id) = $6 \
                 OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(o.payload->'folded_message_ids') AS f(id) \
                              JOIN message fm ON fm.workspace_id = o.workspace_id AND fm.id = f.id::uuid \
                             WHERE fm.deleted_at IS NULL AND COALESCE(fm.root_id, fm.id) = $6)) \
          ORDER BY r.created_at DESC, r.id DESC LIMIT 1 \
          FOR UPDATE OF o",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(channel_id)
    .bind(author_member_id)
    .bind(top_level_only)
    .bind(root)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.map(
        |(run_id, job_outbox_id, trigger_message_id, folded)| WaitingRequest {
            agent_member_id,
            run_id,
            job_outbox_id,
            trigger_message_id,
            folded_message_ids: folded_message_ids(folded.as_ref()),
        },
    ))
}

/// The agents that came in by an invite and still have to hear what `author_member_id` called them for in the thread
/// `root_id`: the call waits for a card ([`cards_with_a_call_of_author_in_tx`]), or they have not taken the request.
/// Only who: the caller asks for each what waits.
pub async fn invited_agents_awaiting_author_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    root_id: Uuid,
    author_member_id: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    // The cards first: a card that is approved between the two reads has made its request by the second.
    let cards = cards_with_a_call_of_author_in_tx(
        conn,
        workspace_id,
        channel_id,
        root_id,
        author_member_id,
        None,
    )
    .await?;
    let holding: Vec<Uuid> = sqlx::query_scalar(
        "SELECT r.agent_member_id FROM agent_run r \
           JOIN message tm ON tm.workspace_id = r.workspace_id AND tm.id = r.trigger_message_id \
           JOIN hosted_agent_connection hc ON hc.workspace_id = r.workspace_id \
                                          AND hc.agent_member_id = r.agent_member_id \
                                          AND hc.entry_path = 'invite' AND hc.status = 'active' \
           JOIN outbox o ON o.workspace_id = r.workspace_id AND o.kind = 'agent_job' \
                        AND o.partition_key = r.agent_member_id \
                        AND o.status = 'pending' AND o.lease_owner IS NULL \
                        AND upper(o.payload->>'run_id') = upper(r.id::text) \
          WHERE r.workspace_id = $1 AND r.channel_id = $2 \
            AND r.status = 'queued' AND r.called_via = 'app' \
            AND tm.author_member_id = $4 \
            AND (COALESCE(tm.root_id, tm.id) = $3 \
                 OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(o.payload->'folded_message_ids') AS f(id) \
                              JOIN message fm ON fm.workspace_id = o.workspace_id AND fm.id = f.id::uuid \
                             WHERE fm.deleted_at IS NULL AND COALESCE(fm.root_id, fm.id) = $3))",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(root_id)
    .bind(author_member_id)
    .fetch_all(&mut *conn)
    .await?;
    let agents: BTreeSet<Uuid> = cards
        .into_iter()
        .map(|(_, agent_member_id)| agent_member_id)
        .chain(holding)
        .collect();
    Ok(agents.into_iter().collect())
}

/// `payload.folded_message_ids` as ids. Anything else that stands there is no list.
pub fn folded_message_ids(stored: Option<&Value>) -> Vec<Uuid> {
    stored
        .and_then(|ids| serde_json::from_value(ids.clone()).ok())
        .unwrap_or_default()
}

/// Would these messages still be one request ([`MAX_JOINED_MESSAGES`], [`MAX_JOINED_CHARS`])?
pub async fn fit_one_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_ids: &[Uuid],
) -> Result<bool, DbError> {
    if message_ids.len() > MAX_JOINED_MESSAGES {
        return Ok(false);
    }
    let length: i64 = sqlx::query_scalar(
        "SELECT COALESCE(sum(char_length(body)), 0) FROM message \
          WHERE workspace_id = $1 AND id = ANY($2)",
    )
    .bind(workspace_id)
    .bind(message_ids)
    .fetch_one(&mut *conn)
    .await?;
    Ok(length <= MAX_JOINED_CHARS)
}

/// What one message that joined a request says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JoinedWords {
    /// It was sent before the message that begins the request now: the one it had joined was taken back.
    pub earlier: bool,
    pub text: String,
}

/// What the messages that joined the request of `run_id` say **now**, in the order they were sent.
///
/// The author of the request is asked for again, so a list that named somebody else's message would hand nothing of it
/// over. A message that was taken back says nothing any more. The words get the same treatment as the ones that began the
/// request (`mention::prompt_of`): a person's invite link in them is not repeated.
pub async fn joined_words_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    message_ids: &[Uuid],
) -> Result<Vec<JoinedWords>, DbError> {
    if message_ids.is_empty() {
        return Ok(Vec::new());
    }
    let words: Vec<(bool, Option<String>)> = sqlx::query_as(
        "SELECT fm.seq < tm.seq, fm.body FROM agent_run r \
           JOIN message tm ON tm.workspace_id = r.workspace_id AND tm.id = r.trigger_message_id \
           JOIN message fm ON fm.workspace_id = r.workspace_id AND fm.channel_id = r.channel_id \
                          AND fm.author_member_id = tm.author_member_id \
          WHERE r.workspace_id = $1 AND r.id = $2 AND fm.id = ANY($3) AND fm.id <> tm.id \
            AND fm.type = 'text' AND fm.deleted_at IS NULL AND fm.sent_via IS NULL \
          ORDER BY fm.seq",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(message_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(words
        .into_iter()
        .filter_map(|(earlier, text)| {
            let text = text.filter(|text| !text.trim().is_empty())?;
            Some(JoinedWords {
                earlier,
                text: momo_wire::invite_link::mask_links(&text).into_owned(),
            })
        })
        .collect())
}

/// One text out of the words that begin a request and the ones that joined it, as they were sent, a blank line between them.
pub fn one_request(begins: &str, joined: &[JoinedWords]) -> String {
    let sent = |earlier: bool| {
        joined
            .iter()
            .filter(move |words| words.earlier == earlier)
            .map(|words| words.text.as_str())
    };
    sent(true)
        .chain([begins])
        .chain(sent(false))
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

// ---------------------------------------------------------------------------
// the calls that come while the in-place card waits (증보 5 G2 · 증보 22 WK6 ④)
// ---------------------------------------------------------------------------

/// Where they wait: in `approval.payload` of the card itself. So nothing is made before a person says yes (no run and no
/// job, G2), and whatever ends the card ends them, with nothing left over.
///
/// **It never leaves the database.** `from_app` is the stamp of ADR-0222 K1, which is told to nobody, so everything that
/// loads an approval drops this key ([`payload_without_waiting_calls`]).
pub const WAITING_CALLS_KEY: &str = "waiting_calls";
/// Calls one card holds at most. A person past it is told the channel is not approved, as before there were cards.
pub const MAX_WAITING_CALLS: i64 = 50;

/// `audit_log.action` of a call that waits for a card and is answered on its own. Not `…coalesced`: that word says the
/// run of the card answered it (`crate::entangled`).
pub const AUDIT_CALL_WAITS_FOR_CARD: &str = "agent.hosted_grant_card.waiting";

/// A call that waits for a card, or a line its author wrote on under one. Ids and choices only: the words are read from the
/// message when it goes out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaitingCall {
    pub message_id: Uuid,
    /// It called the agent. A line that did not raises no card and begins nothing by itself: it goes on with a call its
    /// author made in the same thread, and ends when none is left. Read when it was sent; an edit does not change it.
    pub calls: bool,
    /// The person called by hand in the app (the stamp its run will carry).
    pub from_app: bool,
    /// The model and effort the person chose for this message, if they did.
    pub routing: Option<Value>,
}

impl WaitingCall {
    fn stored(&self) -> Value {
        json!({
            "message_id": self.message_id,
            "calls": self.calls,
            "from_app": self.from_app,
            "routing": self.routing,
        })
    }

    /// One that does not say it came from the app did not, and one that does not say it calls nobody does.
    fn read(stored: &Value) -> Option<Self> {
        Some(Self {
            message_id: Uuid::parse_str(stored.get("message_id")?.as_str()?).ok()?,
            calls: stored.get("calls") != Some(&Value::Bool(false)),
            from_app: stored.get("from_app") == Some(&Value::Bool(true)),
            routing: stored.get("routing").filter(|it| it.is_object()).cloned(),
        })
    }
}

/// What became of a call that asked to wait for a card.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitForCard {
    /// It waits.
    Waits,
    /// The card was decided, or ended, while this call was on its way.
    CardIsOver,
    /// The card holds as many calls as it may ([`MAX_WAITING_CALLS`]).
    Full,
}

/// Whether the card `approval_id` would take one more call. A read without a lock, for a schedule; a call itself asks
/// [`wait_for_card_in_tx`]. A card that is over by now holds nothing back.
pub async fn card_takes_one_more_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    approval_id: Uuid,
) -> Result<bool, DbError> {
    let waiting: Option<i32> = sqlx::query_scalar(
        "SELECT jsonb_array_length(COALESCE(payload->$3, '[]'::jsonb)) FROM approval \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(approval_id)
    .bind(WAITING_CALLS_KEY)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(waiting.is_none_or(|waiting| i64::from(waiting) < MAX_WAITING_CALLS))
}

/// Let a call wait for the card `approval_id`.
///
/// The card's row is locked first, and every decision, expiry and stop locks it as well: a call is on the list before the
/// card ends, or it is told that the card is over.
pub async fn wait_for_card_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    approval_id: Uuid,
    call: &WaitingCall,
) -> Result<WaitForCard, DbError> {
    let waiting: Option<i32> = sqlx::query_scalar(
        "SELECT jsonb_array_length(COALESCE(payload->$3, '[]'::jsonb)) FROM approval \
          WHERE workspace_id = $1 AND id = $2 AND status = 'pending' \
            AND (expires_at IS NULL OR expires_at > now()) \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(approval_id)
    .bind(WAITING_CALLS_KEY)
    .fetch_optional(&mut *conn)
    .await?;
    match waiting {
        None => return Ok(WaitForCard::CardIsOver),
        Some(waiting) if i64::from(waiting) >= MAX_WAITING_CALLS => return Ok(WaitForCard::Full),
        Some(_) => {}
    }
    sqlx::query(
        "UPDATE approval \
            SET payload = jsonb_set(payload, ARRAY[$3], \
                  COALESCE(payload->$3, '[]'::jsonb) || jsonb_build_array($4::jsonb), true) \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(approval_id)
    .bind(WAITING_CALLS_KEY)
    .bind(call.stored())
    .execute(&mut *conn)
    .await?;
    Ok(WaitForCard::Waits)
}

/// The in-place cards of the channel that a call of `author_member_id` in the thread `root_id` waits for, each with the
/// agent it is about: the call the card was raised for, or one on its list, made by hand in the app and not taken back
/// since. Only agents that came in by an invite, and only of `agent_member_id` when it is given.
pub async fn cards_with_a_call_of_author_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    root_id: Uuid,
    author_member_id: Uuid,
    agent_member_id: Option<Uuid>,
) -> Result<Vec<(Uuid, Uuid)>, DbError> {
    Ok(sqlx::query_as(
        "SELECT a.id, a.requested_by FROM approval a \
           JOIN agent_run r ON r.workspace_id = a.workspace_id AND r.id = a.run_id \
           JOIN hosted_agent_connection hc ON hc.workspace_id = a.workspace_id \
                                          AND hc.agent_member_id = a.requested_by \
                                          AND hc.id::text = a.payload->'action'->'pins'->>'connection' \
                                          AND hc.entry_path = 'invite' AND hc.status = 'active' \
          WHERE a.workspace_id = $1 AND a.channel_id = $2 AND a.status = 'pending' \
            AND a.action_type = $6 AND a.payload->>'origin' = $7 \
            AND (a.expires_at IS NULL OR a.expires_at > now()) \
            AND ($5::uuid IS NULL OR a.requested_by = $5) \
            AND EXISTS (SELECT 1 FROM ( \
                    SELECT r.trigger_message_id AS id WHERE r.called_via = 'app' \
                    UNION ALL \
                    SELECT (w.call->>'message_id')::uuid \
                      FROM jsonb_array_elements(a.payload->$8) AS w(call) \
                     WHERE w.call->'from_app' = 'true'::jsonb \
                       AND w.call->'calls' IS DISTINCT FROM 'false'::jsonb) AS c \
                  JOIN message m ON m.workspace_id = a.workspace_id AND m.id = c.id \
                 WHERE m.author_member_id = $4 AND m.deleted_at IS NULL \
                   AND COALESCE(m.root_id, m.id) = $3) \
          ORDER BY a.created_at, a.id",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(root_id)
    .bind(author_member_id)
    .bind(agent_member_id)
    .bind(crate::ACTION_TYPE_WORKSPACE_ACTION)
    .bind(crate::in_place_grant::APPROVAL_ORIGIN_SERVER_IN_PLACE)
    .bind(WAITING_CALLS_KEY)
    .fetch_all(&mut *conn)
    .await?)
}

/// A call that waited, with its message as it stands now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaitedCall {
    /// An explicit name call folded into a waiting run, identified by its audit row.
    pub by_name: bool,
    pub call: WaitingCall,
    pub author_member_id: Uuid,
    pub seq: i64,
    pub root_id: Option<Uuid>,
    pub body: String,
}

/// Take the calls that waited for `approval_id` off it, in the order they came. One whose message was taken back is not
/// among them. A second time there is nothing to take, so no call goes on twice.
///
/// Whoever takes one goes on to make a run of its words, so the messages are held as the foreign key of that run will hold
/// them, from the moment they are read: one that is being taken back right now is waited for, and then it is gone. (A delete
/// ends the runs of its message and locks it last, so it cannot see a run that is made of words read before that.)
pub async fn take_waited_calls_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    approval_id: Uuid,
) -> Result<Vec<WaitedCall>, DbError> {
    let rows: Vec<(Value, Uuid, i64, Option<Uuid>, String)> = sqlx::query_as(
        "SELECT w.call, m.author_member_id, m.seq, m.root_id, m.body FROM approval a \
          CROSS JOIN LATERAL jsonb_array_elements(a.payload->$3) WITH ORDINALITY AS w(call, at) \
           JOIN message m ON m.workspace_id = a.workspace_id AND m.channel_id = a.channel_id \
                         AND m.id = (w.call->>'message_id')::uuid \
          WHERE a.workspace_id = $1 AND a.id = $2 \
            AND m.type = 'text' AND m.deleted_at IS NULL AND m.body IS NOT NULL \
          ORDER BY w.at \
            FOR UPDATE OF a \
            FOR KEY SHARE OF m",
    )
    .bind(workspace_id)
    .bind(approval_id)
    .bind(WAITING_CALLS_KEY)
    .fetch_all(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE approval SET payload = payload - $3 \
          WHERE workspace_id = $1 AND id = $2 AND payload ? $3",
    )
    .bind(workspace_id)
    .bind(approval_id)
    .bind(WAITING_CALLS_KEY)
    .execute(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(call, author_member_id, seq, root_id, body)| {
            Some(WaitedCall {
                by_name: false,
                call: WaitingCall::read(&call)?,
                author_member_id,
                seq,
                root_id,
                body,
            })
        })
        .collect())
}

/// The channel of the one among `run_ids` that other messages may hang on, if one does: it waits for an in-place card, or an
/// agent that came in by an invite has not taken it. The caller has locked the runs.
pub async fn channel_of_waiting_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_ids: &[Uuid],
) -> Result<Option<Uuid>, DbError> {
    if run_ids.is_empty() {
        return Ok(None);
    }
    Ok(sqlx::query_scalar(
        "SELECT r.channel_id FROM agent_run r \
          WHERE r.workspace_id = $1 AND r.id = ANY($2) \
            AND ((r.status = 'awaiting_approval' AND r.input->>$3 = $4) \
              OR (r.status = 'queued' AND EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                    WHERE hc.workspace_id = r.workspace_id AND hc.agent_member_id = r.agent_member_id \
                      AND hc.entry_path = 'invite'))) \
          ORDER BY r.id LIMIT 1",
    )
    .bind(workspace_id)
    .bind(run_ids)
    .bind(crate::in_place_grant::RUN_HOLD_KEY)
    .bind(crate::in_place_grant::RUN_HOLD_CHANNEL_GRANT)
    .fetch_optional(&mut *conn)
    .await?)
}

/// The messages that joined the request of `run_id`, as calls of their own, while the agent has not taken it. The job is
/// locked, so it is not taken after this either, and so are the messages, as in [`take_waited_calls_in_tx`]. One that was
/// taken back is not among them, and for an agent that did not come in by an invite there are none.
///
/// [`WaitingCall::calls`] is what is on record ([`DM_COALESCED_ACTION`]): the message was said to the agent in a 1:1, or
/// without an `@` in a DM two people share with it (ADR-0217 증보 2026-12-28). An `@` in a thread is not on record.
pub async fn joined_to_waiting_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    run_id: Uuid,
) -> Result<Vec<WaitedCall>, DbError> {
    // No matching audit row means a plain reply. A matching row distinguishes
    // explicit name calls from a small DM's implicit follow-up.
    type JoinedLine = (Uuid, Uuid, i64, Option<Uuid>, String, Option<bool>);
    let rows: Vec<JoinedLine> = sqlx::query_as(
        "SELECT m.id, m.author_member_id, m.seq, m.root_id, m.body, \
                (SELECT bool_or(COALESCE(said.detail->>'addressing' = 'mention', false)) FROM audit_log said \
                  WHERE said.workspace_id = m.workspace_id AND said.target_type = 'message' \
                    AND said.target_id = m.id AND said.run_id = $3 \
                    AND (said.action = $4 OR (said.action = $5 AND said.detail->>'addressing' = 'mention'))) \
           FROM outbox o \
          CROSS JOIN LATERAL jsonb_array_elements_text(o.payload->'folded_message_ids') AS f(id) \
           JOIN message m ON m.workspace_id = o.workspace_id AND m.id = f.id::uuid \
          WHERE o.workspace_id = $1 AND o.kind = 'agent_job' AND o.partition_key = $2 \
            AND upper(o.payload->>'run_id') = upper($3::text) \
            AND o.status = 'pending' AND o.lease_owner IS NULL \
            AND m.type = 'text' AND m.deleted_at IS NULL AND m.body IS NOT NULL \
            AND EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                         WHERE hc.workspace_id = o.workspace_id AND hc.agent_member_id = $2 \
                           AND hc.entry_path = 'invite' AND hc.status = 'active') \
          ORDER BY m.seq \
            FOR UPDATE OF o \
            FOR KEY SHARE OF m",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(run_id)
    .bind(DM_COALESCED_ACTION)
    .bind(THREAD_WAKE_COALESCED_ACTION)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(message_id, author_member_id, seq, root_id, body, by_name)| WaitedCall {
                by_name: by_name == Some(true),
                call: WaitingCall {
                    message_id,
                    calls: by_name.is_some(),
                    from_app: true,
                    routing: None,
                },
                author_member_id,
                seq,
                root_id,
                body,
            },
        )
        .collect())
}

/// Did a line that calls nobody begin the request of `run_id`, and not a call: one in a thread the agent opened, or one that
/// the request before it did not take?
pub async fn begun_by_a_line_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM agent_run \
                         WHERE workspace_id = $1 AND id = $2 AND input->>'addressing' = $3)",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(crate::Addressing::ThreadReply.as_label())
    .fetch_one(&mut *conn)
    .await?)
}

/// The in-place card a run was raised with, while calls wait on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CardOfRun {
    pub approval_id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
    /// Whose request the run was, when it was made by hand in the app: what this person called from the app after that was
    /// part of it.
    pub request_of: Option<Uuid>,
}

/// The card of `run_id` that calls wait on, still open or ended with the run. A card somebody said no to, or that ran out
/// of time, is not one: that answer was for all of them.
pub async fn card_of_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Option<CardOfRun>, DbError> {
    let found: Option<(Uuid, Uuid, Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT a.id, a.channel_id, a.requested_by, \
                CASE WHEN r.called_via = 'app' THEN (r.input->>'author_member_id')::uuid END \
           FROM approval a \
           JOIN agent_run r ON r.workspace_id = a.workspace_id AND r.id = a.run_id \
          WHERE a.workspace_id = $1 AND a.run_id = $2 AND a.status IN ('pending', 'cancelled') \
            AND a.payload ? $3 \
          ORDER BY a.created_at DESC LIMIT 1",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(WAITING_CALLS_KEY)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.map(
        |(approval_id, channel_id, agent_member_id, request_of)| CardOfRun {
            approval_id,
            channel_id,
            agent_member_id,
            request_of,
        },
    ))
}

/// `approval.payload` as anything outside this module may know it.
pub fn payload_without_waiting_calls(mut payload: Value) -> Value {
    if let Some(object) = payload.as_object_mut() {
        object.remove(WAITING_CALLS_KEY);
    }
    payload
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_is_its_words_in_order_with_a_blank_line_between() {
        let words = |earlier: bool, text: &str| JoinedWords {
            earlier,
            text: text.to_string(),
        };
        let joined = [words(false, "둘째"), words(false, ""), words(false, "셋째")];
        assert_eq!(one_request("첫째", &joined), "첫째\n\n둘째\n\n셋째");
        assert_eq!(one_request("첫째", &[]), "첫째");
        assert_eq!(one_request("", &joined), "둘째\n\n셋째");
        let around = [words(true, "먼저"), words(false, "나중")];
        assert_eq!(one_request("가운데", &around), "먼저\n\n가운데\n\n나중");
    }

    #[test]
    fn only_a_list_of_ids_names_messages() {
        let id = Uuid::from_u128(7);
        assert_eq!(folded_message_ids(Some(&json!([id]))), vec![id]);
        for other in [
            json!("x"),
            json!(["not an id"]),
            json!({"0": id}),
            json!(null),
        ] {
            assert_eq!(folded_message_ids(Some(&other)), Vec::<Uuid>::new());
        }
        assert_eq!(folded_message_ids(None), Vec::<Uuid>::new());
    }

    /// Revert: load the payload as it is stored, and the approval list says who called from the app.
    #[test]
    fn what_waits_is_dropped_from_a_payload_and_nothing_else_is() {
        let call = WaitingCall {
            message_id: Uuid::from_u128(1),
            calls: true,
            from_app: true,
            routing: None,
        };
        let stored = json!({"origin": "server_in_place", WAITING_CALLS_KEY: [call.stored()]});
        assert_eq!(
            payload_without_waiting_calls(stored),
            json!({"origin": "server_in_place"})
        );
        for other in [json!(null), json!([1]), json!({"tool_call": {}})] {
            assert_eq!(payload_without_waiting_calls(other.clone()), other);
        }
    }

    #[test]
    fn a_call_that_does_not_say_it_came_from_the_app_did_not() {
        let id = Uuid::from_u128(1);
        for (calls, from_app, routing) in [
            (true, true, None),
            (false, true, None),
            (true, false, Some(json!({"effort": "high"}))),
        ] {
            let call = WaitingCall {
                message_id: id,
                calls,
                from_app,
                routing,
            };
            assert_eq!(WaitingCall::read(&call.stored()), Some(call));
        }
        for said in [json!(null), json!("true"), json!(1)] {
            let read = WaitingCall::read(&json!({"message_id": id, "from_app": said}));
            assert!(!read.expect("a call").from_app, "{said}");
        }
        let read = WaitingCall::read(&json!({"message_id": id}));
        assert!(read.expect("a call").calls);
        assert_eq!(WaitingCall::read(&json!({"from_app": true})), None);
    }
}
