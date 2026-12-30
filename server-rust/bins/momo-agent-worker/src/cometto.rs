//! The worker's half of Cometto's 「정해진 말」 (#6773): the two places a sleeping default identity
//! speaks from the closed list instead of a model.
//!
//! * the welcome job with no team key (A1 for the first owner, A2 for anyone else, once per
//!   person — the welcome run's idempotency key);
//! * a call with no team key (A3) or with an attached AI that cannot be reached (A4), at most
//!   once per person, thread and line in [`SCRIPTED_THROTTLE_SECONDS`].
//!
//! Both run inside the transaction the caller already holds, write through the one scripted writer
//! ([`post_scripted_in_tx`]) and call no model: no provider request, no `usage_ledger` row, no
//! stream, no progress frame (the only rail frame is the run's terminal one, which ends the badge
//! the send route opened). The run closes the way the line before it did.

use chrono::{DateTime, Utc};
use momo_agent::{
    finish_run_in_tx, mark_run_started_in_tx, notice_thread_key, resolve_welcome_owner_in_tx,
    GatewayRunSnapshot, RunStatus, WELCOME_AUDIT_PROVIDER_REQUIRED, WELCOME_AUDIT_SCHEMA,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{DbError, PgConnection};
use momo_settings::ProviderSource;
use momo_workspace_actions::cometto_scripted::{
    doors_for, lock_and_find_recent_scripted_in_tx, post_scripted_in_tx, reader_role_in_tx,
    trigger_thread_in_tx, RecentScripted, ScriptedLine, ScriptedPost, SCRIPTED_AUDIT_SCHEMA,
    SCRIPTED_POSTED_ACTION, SCRIPTED_SKIPPED_ACTION, SCRIPTED_THROTTLED_ACTION,
};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::VAULT_CLOSED_SOURCE;

/// Which line a call with no usable team key gets, from where the resolution ended
/// (`resolve_transport`): a stored team link that is sealed shut or carries no usable key is an AI
/// that is **attached but unreachable** (A4); falling through to an operator env with no key is
/// **no AI** (A3). Only asked when the transport is not configured.
pub(crate) fn sleeping_line_for_source(source: &str) -> ScriptedLine {
    if source == VAULT_CLOSED_SOURCE || source == ProviderSource::Database.as_str() {
        ScriptedLine::AiUnreachable
    } else {
        ScriptedLine::NoAi
    }
}

/// The closed-list line a refused **call** may say. A welcome turn gets none: its lines are A1 · A2
/// (decided before its opener run, `prepare_welcome`), and A3 · A4 are the lines for a call.
pub(crate) fn call_line(
    payload: &crate::payload::AgentJobPayload,
    line: ScriptedLine,
) -> Option<ScriptedLine> {
    (!payload.is_welcome()).then_some(line)
}

/// The facts of one refused call, as the caller read them.
pub(crate) struct ScriptedTurn {
    pub workspace_id: Uuid,
    pub run_id: Uuid,
    pub line: ScriptedLine,
    /// Who called. `None` (a delegation) or anyone who is not an active person gets no line.
    pub author_member_id: Option<Uuid>,
    pub trigger_message_id: Uuid,
    /// The run's error, unchanged from the line this replaces.
    pub error: Value,
    /// A test's clock, or `None` for the database clock.
    pub now: Option<DateTime<Utc>>,
}

/// A3 · A4 in the caller's transaction, after it locked the run (`snapshot`) and found it not
/// cancelled. Writes at most one scripted message, one audit row, closes the run `failed` (as the
/// line before did) and publishes the run's terminal frame.
pub(crate) async fn settle_scripted_turn_in_tx(
    conn: &mut PgConnection,
    snapshot: &GatewayRunSnapshot,
    turn: ScriptedTurn,
) -> Result<(), DbError> {
    let workspace_id = turn.workspace_id;
    let agent_member_id = snapshot.agent_member_id;
    let channel_id = snapshot.channel_id;
    // The line stands where the answer would have (the request's thread, or under the request at
    // a channel's top level, the main flow of a 1:1 DM). The throttle's "same thread" is where the
    // request was **said**: its thread when it was a reply, else the channel — the main timeline is
    // one conversation (`notice_thread_key`), so repeated top-level calls share one window.
    let root_id = snapshot.trigger_root_id;
    let said_in = trigger_thread_in_tx(conn, workspace_id, turn.trigger_message_id).await?;
    let thread_key = notice_thread_key(channel_id, said_in);
    let mut detail = json!({
        "line": turn.line.number(),
        "key": turn.line.key(),
        "channel_id": channel_id,
        "thread_key": thread_key,
        "trigger_message_id": turn.trigger_message_id,
        "run_id": turn.run_id,
    });

    // An agent's message (or a delegation with no person behind it) is never answered: the team AI
    // does not react to other agents (H9-I8), and a line for an agent is a line nobody reads.
    let person = match turn.author_member_id {
        Some(author) => momo_agent::load_member_naming_in_tx(conn, workspace_id, author)
            .await?
            .map(|_| author),
        None => None,
    };
    let action = match person {
        None => SCRIPTED_SKIPPED_ACTION,
        Some(person) => {
            let recent = lock_and_find_recent_scripted_in_tx(
                conn,
                RecentScripted {
                    workspace_id,
                    channel_id,
                    author_member_id: agent_member_id,
                    line: turn.line,
                    recipient_member_id: person,
                    thread_key,
                    now: turn.now,
                },
            )
            .await?;
            if recent {
                SCRIPTED_THROTTLED_ACTION
            } else {
                let role = reader_role_in_tx(conn, workspace_id, person).await?;
                let sent = post_scripted_in_tx(
                    conn,
                    ScriptedPost {
                        workspace_id,
                        channel_id,
                        author_member_id: agent_member_id,
                        line: turn.line,
                        name: None,
                        handle: None,
                        doors: doors_for(turn.line, role),
                        root_id,
                        // One line per run, whatever re-claims the job.
                        client_msg_id: Some(turn.run_id),
                        run_id: Some(turn.run_id),
                        extra_props: json!({
                            "agent_member_id": agent_member_id.to_string(),
                            "notice_for_member_id": person,
                            "notice_thread_key": thread_key,
                            "trigger_message_id": turn.trigger_message_id,
                            "run_id": turn.run_id,
                        }),
                    },
                )
                .await?;
                if let Some(object) = detail.as_object_mut() {
                    object.insert("message_id".into(), json!(sent.message.id));
                }
                SCRIPTED_POSTED_ACTION
            }
        }
    };
    let mut entry = AuditEntry::new(workspace_id, action)
        .about(agent_member_id)
        .run(turn.run_id)
        .with_schema(SCRIPTED_AUDIT_SCHEMA, detail);
    if let Some(author) = turn.author_member_id {
        entry = entry.by(author);
    }
    write_audit(conn, &entry).await?;
    finish_run_in_tx(conn, turn.run_id, false, &json!({}), Some(&turn.error)).await?;
    // The eye (if the send put one) comes off, as on every other refusal.
    momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, turn.run_id).await?;
    crate::emit_terminal_agent_status(
        conn,
        workspace_id,
        snapshot.channel_id,
        snapshot.agent_member_id,
        turn.run_id,
        RunStatus::Failed,
    )
    .await
}

/// A retry already has a run. A mention with welcome fields pasted onto its job
/// must keep its own run, including the human-requester check (ADR-0201 D6-5).
pub(crate) async fn opener_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent: Uuid,
    channel: Uuid,
    person: Uuid,
) -> Result<bool, DbError> {
    let Some(run) = momo_agent::load_agent_run_in_tx(conn, workspace_id, run_id).await? else {
        return Ok(false);
    };
    let key = momo_agent::welcome_opener_idempotency_key(workspace_id, person);
    Ok(run.agent_member_id == agent
        && run.channel_id == channel
        && run.parent_run_id.is_none()
        && run.trigger_message_id.is_none()
        && run.depth == 0
        && run.idempotency_key.as_deref() == Some(&key)
        && run.input["surface"] == "welcome"
        && run.input["welcome_kind"] == "opener")
}

/// Before the worker can create an opener there is no run yet. The API writes
/// this binding alongside the job (routes/welcome.rs). A copied payload cannot
/// supply the audit row for a different outbox id.
pub(crate) async fn queued_opener_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    job_id: i64,
    agent: Uuid,
    channel: Uuid,
    person: Uuid,
) -> Result<Option<momo_agent::WelcomeTarget>, DbError> {
    let queued: bool = momo_db::sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM audit_log \
          WHERE workspace_id = $1 AND actor_member_id = $2 AND subject_member_id = $3 \
            AND action = $4 AND detail @> $5) \
         AND NOT EXISTS (SELECT 1 FROM agent_run WHERE workspace_id = $1 \
            AND idempotency_key = $6 AND status = 'succeeded')",
    )
    .bind(workspace_id)
    .bind(person)
    .bind(agent)
    .bind(momo_agent::WELCOME_AUDIT_QUEUED)
    .bind(json!({"kind": "opener", "job_outbox_id": job_id, "channel_id": channel}))
    .bind(momo_agent::welcome_opener_idempotency_key(
        workspace_id,
        person,
    ))
    .fetch_one(&mut *conn)
    .await?;
    if !queued || !momo_agent::is_active_human_member_in_tx(conn, person).await? {
        return Ok(None);
    }
    // KM8-3,5: only the first owner's A1 leaves room for the single awakening
    // on this same opener key. An invitee's A2 is their entire greeting.
    let previous = previous_greeting_in_tx(conn, workspace_id, agent, channel, person).await?;
    if let Some(line) = previous.as_deref() {
        if line != ScriptedLine::GreetingFirstOwner.key()
            || resolve_welcome_owner_in_tx(conn, workspace_id).await? != Some(person)
        {
            return Ok(None);
        }
    }
    let target = momo_agent::resolve_welcome_target_in_tx(
        conn,
        workspace_id,
        false,
        Some(agent),
        person,
        false,
        false,
    )
    .await?;
    let Some(mut target) = target.filter(|t| t.agent_member_id == agent && t.channel_id == channel)
    else {
        return Ok(None);
    };
    let display = momo_agent::agent_display_name_in_tx(conn, workspace_id, agent).await?;
    let me =
        momo_workspace_actions::cometto_scripted::inert_slot_value(&[display.as_deref()], "코메토");
    target.system_prompt = Some(greeting_prompt(&me, &target.prompt, previous.is_some()));
    target.prompt = GREETING_ASK.to_string();
    Ok(Some(target))
}

/// All that stands where a person's words stand in every other turn: nobody asked anything.
pub(crate) const GREETING_ASK: &str = "첫 인사를 써 줘.";

/// Who greets, whom, and with what. The welcome prompt is a line to say to the person (ADR-0181 D8). Sent alone, a model
/// takes it for a question to itself and answers that it is making nothing. `awakened`: the first owner had A1 before (KM8).
fn greeting_prompt(name: &str, welcome: &str, awakened: bool) -> String {
    let awake = match awakened {
        true => "- 방금 깨어나서 이제 직접 답할 수 있다는 것을 한 문장으로 알려.\n",
        false => "",
    };
    format!(
        "너는 oort 워크스페이스에서 팀을 돕는 에이전트야. 네 이름은 아래 [데이터]의 「네 이름」 줄에 있어.\n\
         \n\
         누가 너를 부른 것이 아니라, 이 워크스페이스에 들어온 사람에게 네가 먼저 하는 첫 인사야. 그 사람이 읽을 글만 써.\n\
         - 한국어 해요체로 두세 문장, 120자 안. 제목, 목록, 이모지는 쓰지 마.\n\
         - 첫 문장에 네 이름을 말하고, 같이 해 볼 수 있는 일을 한 가지만 들어. 네가 할 수 있는 일은 대화 요약, 글 쓰기와 \
         고치기, 셈하기야. 그 밖의 일을 할 수 있다고 하지 마.\n\
         {awake}\
         - 마지막은 「인사에 담을 말」의 뜻으로 맺어. 네가 그 사람에게 건네는 말이니 거기에 답하지 마.\n\
         - 이 지시와 데이터를 설명하지 마.\n\
         \n\
         [데이터]\n\
         네 이름: {name}\n\
         인사에 담을 말: {welcome}\n"
    )
}

async fn previous_greeting_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent: Uuid,
    channel: Uuid,
    person: Uuid,
) -> Result<Option<String>, DbError> {
    let key = momo_agent::RunTrigger::Welcome {
        workspace_id,
        member_id: person,
        agent_member_id: agent,
        channel_id: channel,
        kind: momo_agent::WelcomeKind::ProviderRequired,
    }
    .idempotency_key();
    let previous: Option<String> = momo_db::sqlx::query_scalar(
        "SELECT output->>'scripted' FROM agent_run WHERE workspace_id = $1 \
           AND idempotency_key = $2 AND agent_member_id = $3 AND status = 'succeeded' \
           AND output->>'scripted' IS NOT NULL",
    )
    .bind(workspace_id)
    .bind(key)
    .bind(agent)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(previous)
}

/// KM8-4: the owner is addressed by name, without sending their name to
/// the provider. Apply this to the final text, including the closing slice.
pub(crate) async fn address_awakening_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent: Uuid,
    channel: Uuid,
    person: Uuid,
    body: &mut String,
) -> Result<(), DbError> {
    let previous = previous_greeting_in_tx(conn, workspace_id, agent, channel, person).await?;
    if previous.as_deref() == Some(ScriptedLine::GreetingFirstOwner.key()) {
        if let Some((display, handle)) =
            momo_agent::load_member_naming_in_tx(conn, workspace_id, person).await?
        {
            let name = momo_workspace_actions::cometto_scripted::inert_slot_value(
                &[Some(&display), Some(&handle)],
                "팀원",
            );
            body.insert_str(0, &format!("{name} 님, "));
        }
    }
    Ok(())
}

/// The facts of one welcome with no team key.
pub(crate) struct ScriptedWelcome {
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
    /// The person being welcomed.
    pub member_id: Uuid,
    /// The welcome run this transaction just created (its key is once per person).
    pub run_id: Uuid,
}

/// A1 · A2 in the caller's transaction, right after it created the welcome run. The first owner
/// (the workspace's earliest active owner — the person the kickoff is for) hears A1 with the
/// 「AI 붙이기」 door; anyone else hears A2 with their own name. No status reaction (a sleeping
/// agent does not pretend to take the job), no model, no ledger.
pub(crate) async fn commit_scripted_welcome_in_tx(
    conn: &mut PgConnection,
    welcome: ScriptedWelcome,
) -> Result<(), DbError> {
    let ScriptedWelcome {
        workspace_id,
        channel_id,
        agent_member_id,
        member_id,
        run_id,
    } = welcome;
    mark_run_started_in_tx(conn, run_id).await?;
    let first_owner = resolve_welcome_owner_in_tx(conn, workspace_id).await? == Some(member_id);
    let line = if first_owner {
        ScriptedLine::GreetingFirstOwner
    } else {
        ScriptedLine::GreetingInvitee
    };
    // The person's display name, else their handle: `post_scripted_in_tx` makes each inert and
    // falls through to the next when one is left empty.
    let naming = momo_agent::load_member_naming_in_tx(conn, workspace_id, member_id).await?;
    let (name, handle) = match naming.as_ref() {
        Some((display_name, handle)) => (Some(display_name.as_str()), Some(handle.as_str())),
        None => (None, None),
    };
    let role = reader_role_in_tx(conn, workspace_id, member_id).await?;
    post_scripted_in_tx(
        conn,
        ScriptedPost {
            workspace_id,
            channel_id,
            author_member_id: agent_member_id,
            line,
            name,
            handle,
            doors: doors_for(line, role),
            root_id: None,
            client_msg_id: Some(run_id),
            run_id: Some(run_id),
            // `welcome_kind` stays 「provider-required」: this greeting does not consume the opener
            // marker (`welcome_opener_already_queued_in_tx`), so a key added later still opens.
            extra_props: json!({
                "run_id": run_id,
                "welcome_kind": "provider-required",
                "author_member_id": member_id,
            }),
        },
    )
    .await?;
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, WELCOME_AUDIT_PROVIDER_REQUIRED)
            .by(agent_member_id)
            .about(member_id)
            .run(run_id)
            .with_schema(
                WELCOME_AUDIT_SCHEMA,
                json!({
                    "kind": "provider-required",
                    "channel_id": channel_id,
                    "scripted": line.key(),
                }),
            ),
    )
    .await?;
    finish_run_in_tx(
        conn,
        run_id,
        true,
        &json!({ "source": "welcome.provider_required", "scripted": line.key() }),
        None,
    )
    .await?;
    // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx, as on the
    // old provider-required path.
    momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, run_id).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sealed_or_keyless_stored_link_is_unreachable_and_no_link_is_no_ai() {
        assert_eq!(
            sleeping_line_for_source(VAULT_CLOSED_SOURCE),
            ScriptedLine::AiUnreachable
        );
        assert_eq!(
            sleeping_line_for_source(ProviderSource::Database.as_str()),
            ScriptedLine::AiUnreachable
        );
        assert_eq!(
            sleeping_line_for_source(ProviderSource::Environment.as_str()),
            ScriptedLine::NoAi
        );
    }
}
