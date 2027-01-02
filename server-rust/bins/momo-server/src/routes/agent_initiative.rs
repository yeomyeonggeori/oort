//! `oort_action_initiate` — an approval card an agent raises **nobody asked for**
//! (ADR-0186 증보 2026-10-27 v5 U-a~U-d, #4704).
//!
//! `oort_action_propose` needs a lease handle, so it can only ever answer a request a person made.
//! This is the other door: no handle, no channel, no recipient. One call writes, in one
//! transaction, a run born `awaiting_approval`, one `workspace_action` approval and one card in the
//! agent's **owner's** one-to-one direct message — and stops. The action runs only when a person
//! says yes, as that person (the decision route, unchanged in kind).
//!
//! ## The order is the security
//!
//! `momo_db::with_tenant_tx` **commits a handled refusal**, so anything written before a refusal
//! stays. Hence the order, which the tests hold:
//!
//! 1. the agent's unasked-card calls are serialised behind an advisory lock (a re-ask of a card and
//!    a new card of the same agent never run side by side), then the connection and the scope are
//!    proved again inside this transaction (doors 1 and 2);
//! 2. a **re-ask** of a `clientRequestId` already raised answers from the record and stops: it
//!    reads, writes nothing, and is allowed while the workspace switch is off (it tells the agent
//!    about its own card and about nothing else);
//! 3. the rest of the door: the workspace switch (3), an active human owner who confirmed this
//!    connection (4), and that owner passing the action's role gate *now* (5);
//! 4. the **ceilings and the rate** (7): three cards waiting in all, two of them unasked, six an
//!    hour and twenty a day — **before** the resolution, so an agent at its ceiling learns nothing
//!    from whether a name resolves (review M1: a resolution ahead of the limit is a free
//!    enumeration oracle);
//! 5. the arguments resolved **for the owner's eyes** (6): a channel or message the owner could
//!    not already read is the owner's side of the door;
//! 6. **duplicates and the cooldown** (7): the same proposal already waiting, or rejected by a
//!    person less than a day ago, judged on what the server resolved (review M7) — after the
//!    resolution because the key is built from it;
//! 7. only now the owner's direct message is opened (idempotent), then the run, the approval, the
//!    card and the `agent.initiative.opened` row. Any failure after this point rolls all five
//!    tables back (run, approval, message, channel, membership) and the row with them.
//!
//! ## Answers
//!
//! Doors 1–6 answer one `ToolFailure::Unavailable`, byte for byte, whichever failed — an agent
//! must not be able to feel its owner's role or its connection's makeup (V1-b). What is the agent's
//! own — malformed arguments, a name it cannot see — is `InvalidArguments`. The ceilings, the rate,
//! the duplicates and the cooldown (7) are `Conflict`: they are about the agent's own proposals and
//! hide nothing. (A **paused** agent never gets here: its tool list is already empty, so every tool
//! answers it as an unknown one; the check inside is for a pause that lands between the list and
//! the call.)
//!
//! ## What the operator reads
//!
//! Every refusal that has a reason in the closed vocabulary of nine
//! ([`momo_agent::initiative::RefusalReason`]) leaves **one** `agent.initiative.refused` row per
//! (agent, reason) per hour, the first row of the next hour carrying how many were held back; a
//! card that stands leaves `agent.initiative.opened`. What no reason names writes no row: a miss at
//! doors 1–2 (the credential is not an unasked-card credential, so nobody is to be told anything),
//! an argument the schema refuses before any transaction opens, and a re-ask of a card already
//! raised (it reads, writes nothing, and says what the agent's own card is). Neither row holds an
//! argument, a name, a rationale or an id the agent chose.
//!
//! ## Lock order — no exclusive lock on a row anybody else shares
//!
//! `advisory(agent)` → `hosted_agent_connection · token · member · workspace_membership ·
//! agent_profile` (all `FOR SHARE`, the hosted canon) → reads and the shared `channel` row of a named
//! room → **the DM's `channel_seq` (`FOR UPDATE`, when the DM exists)** → the DM pair's advisory lock
//! and the DM's `channel` / `membership` rows (only when the DM is not already open) → `agent_run` →
//! `approval` → `message` (its `channel_seq` is already ours).
//!
//! * A person's proposal (`oort_action_propose`) takes **the same advisory lock first** too: the
//!   pending ceiling is shared between what a person asked for and what the agent raised unasked,
//!   so the two producers' count-then-insert must not interleave (PR B).
//! * The first lock is advisory, not a row lock on the agent's `member`: a `FOR NO KEY UPDATE` there
//!   is exclusive against the `FOR SHARE` every message write, every decision's wake and the identity
//!   proof itself take, so it made two simultaneous calls of one agent deadlock every time and formed
//!   cycles with all of them (security review of #4704, M1).
//! * A person's send into the same DM, and a decision's wake, take `channel_seq` first (a send) or
//!   share-lock the agent's membership row in the DM before asking for it (a wake). The membership
//!   rows are the only thing this transaction could hold exclusively that those two want, and it
//!   takes them **only** when the DM has to be opened or re-opened — never for a DM that is already
//!   open — and only after `channel_seq` (review L8, held by a test that plays the person against
//!   an archived DM, which is the case that does write them).
//! * **What is left, stated plainly.** The branch that has to *re-open* a DM (archived, or a member
//!   left) takes `channel_seq` and then both membership rows exclusively, while a decision's wake
//!   share-locks the agent's membership row and then asks for `channel_seq`: an AB/BA pair that the
//!   one retry below (and the decision route's own retry) absorbs. No product path archives a DM or
//!   makes a member leave one today (`membership_lifecycle` refuses DM departure and archives only
//!   private channels), so the branch is unreachable in practice; whoever adds such a path owes a
//!   test that plays the wake against it. The other leftover is the three-way queue with an
//!   administrator's disconnect that exists between any hosted tool and any send already.
//!   A transaction that loses a lock cycle to someone else commits nothing, and is run once more.

use chrono::Utc;
use momo_auth::{active_workspace_role, SCOPE_WORKSPACE_INITIATE};
use momo_db::{DbError, PgConnection};
use momo_mcp::ToolFailure;
use momo_messaging::{
    lock_direct_message_seq_in_tx, open_direct_message_in_tx, send_message_in_tx, MessageType,
    NewMessage, OpenedDirectMessage,
};
use momo_workspace_actions::action_resolve::{
    initiative_args_checks, resolve_initiative_action_in_tx, validated_action_args, ActionArgs,
    OWNER_CANNOT_SEE,
};
use serde_json::{json, Value};
use uuid::Uuid;

use momo_agent::initiative::RefusalReason;

use crate::routes::agent_port_tools::{
    arguments, authorize_in_tx, internal, optional_str, required_str, required_uuid, HostedCaller,
};
use crate::AppState;

/// One refusal of the door: what the agent is told and why, for the operator.
///
/// Built where the door decides and **recorded** (`record`) at the same place: the audit row and
/// the window counter it may bump are written in this very transaction, which commits a handled
/// refusal (`with_tenant_tx`), so a refusal leaves exactly what it should and a call that rolls
/// back leaves nothing.
struct Refusal {
    workspace_id: Uuid,
    agent: Uuid,
    action_id: &'static str,
    reason: RefusalReason,
    failure: ToolFailure,
}

impl Refusal {
    async fn record<T>(self, conn: &mut PgConnection) -> Result<Result<T, ToolFailure>, DbError> {
        momo_agent::initiative::record_refused_in_tx(
            conn,
            self.workspace_id,
            self.agent,
            Some(self.action_id),
            self.reason,
        )
        .await?;
        Ok(Err(self.failure))
    }
}

/// A transaction that lost a lock cycle to a person's concurrent send and committed nothing is run
/// once more: it is one transaction with no effect outside the database, and its replay is
/// idempotent by `clientRequestId`. Once, not in a loop — the order above is what makes the cycle
/// impossible; this is the belt for a cycle nobody has thought of. (`approvals::decide` does the
/// same, for the same reason.)
const INITIATE_ATTEMPTS: u32 = 2;

pub(crate) fn is_deadlock_victim(error: &DbError) -> bool {
    matches!(
        error,
        DbError::Sqlx(momo_db::sqlx::Error::Database(database))
            if database.code().as_deref() == Some("40P01")
    )
}

/// Does the connection an unasked card was raised through **still stand**, for the agent that
/// raised it? The three questions, composed from the crate that owns each:
///
/// 1. it is still *that* connection, the agent's own, `active`, proved, with its current credential
///    **not revoked** (`momo_auth::hosted_connection_stands_in_tx`) — and not that the credential
///    is *fresh*: an OAuth connection's access token lives thirty minutes and the card waits a
///    day, so a lapsed credential is routine and a revoked one is deliberate (security review of
///    #4704 PR B, H1 and round 2's Medium-1);
/// 2. the human's approval of the connection still names `workspace:initiate`;
/// 3. the agent is an active member whose profile is not paused.
///
/// Public so the building block can be asked clause by clause (the PG suite does).
pub async fn card_connection_stands_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent: Uuid,
    connection_id: Uuid,
) -> Result<bool, DbError> {
    if !momo_auth::hosted_connection_stands_in_tx(conn, workspace_id, agent, connection_id)
        .await
        .map_err(DbError::from)?
    {
        return Ok(false);
    }
    momo_agent::initiative::initiative_scope_and_agent_stand_in_tx(
        conn,
        workspace_id,
        agent,
        connection_id,
        SCOPE_WORKSPACE_INITIATE,
    )
    .await
}

/// The decision's re-proof of an unasked card (ADR-0186 증보 v5 U-d 「재증명」), which `agent` raised
/// with `payload`: asked in the transaction of the person's tap, and by every read that tells a person
/// whether the card is theirs to decide ([`super::can_decide`]).
///
/// `Some(connection)` — **the connection the card stands on** — only
/// if everything that let the agent raise it still holds, judged on the facts as they are now and not
/// on what the row says; `None` otherwise (the decision refuses with `action_args_invalid` and the
/// approval is not spent):
///
/// 1. the workspace switch is on (the very reading the door makes, [`switch_is_on`]);
/// 2. the connection the card was raised through (`payload.initiative.connection_id`, written by the
///    server at that moment) still stands ([`card_connection_stands_in_tx`]) — so a connection torn
///    down and made again does not bring old cards back;
/// 3. the person deciding **is the agent's current owner** and that owner is the one who confirmed
///    this connection (`confirmed_by == owner`, review L2) — the same facts the door's condition 4
///    reads ([`initiative_facts_in_tx`]);
/// 4. the action is still on the initiative list — the caller's check, made before this one.
///
/// The returned connection is then what the resolver reads coverage from and what the executor
/// widens: the same row that was just proved, whether or not the agent holds a fresh credential at
/// the instant a person taps. A card whose payload carries no connection (a row written by nobody
/// this code knows) fails closed. Plain reads, no lock: the tap is already serialised on the approval
/// row, and a switch or a disconnect that commits a moment after the read is, to the person who
/// tapped, a tap that came first.
///
/// [`switch_is_on`]: momo_agent::initiative::switch_is_on
/// [`initiative_facts_in_tx`]: momo_agent::initiative::initiative_facts_in_tx
pub(crate) async fn card_still_stands_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent: Uuid,
    payload: &Value,
    decider: Uuid,
) -> Result<Option<Uuid>, DbError> {
    // 1. the switch — and for an emoticon, the switch over agents' own expressions too (ADR-0218 §19
    // Y3 · ADR-0186 v9 X9-2, #6137): turned off, a card already standing is not run (the approval is
    // not spent, a rejection still goes through) and so no 「계속 허용」 stands either.
    let settings = momo_settings::read_workspace_settings(conn, workspace_id).await?;
    if !momo_agent::initiative::switch_is_on(settings.as_ref()) {
        return Ok(None);
    }
    let emoticon = payload.pointer("/action/id").and_then(Value::as_str)
        == Some(momo_agent::actions::ACTION_EXPRESSION_CREATE);
    if emoticon && !momo_expressions::self_register::switch_is_on(settings.as_ref()) {
        return Ok(None);
    }
    // 2. the connection, the scope, the agent.
    let Some(connection_id) = momo_agent::initiative::card_connection_id(payload) else {
        return Ok(None);
    };
    if !card_connection_stands_in_tx(conn, workspace_id, agent, connection_id).await? {
        return Ok(None);
    }
    // 3. the owner now, who confirmed this connection, is the person tapping.
    let Some(facts) =
        momo_agent::initiative::initiative_facts_in_tx(conn, workspace_id, agent, connection_id)
            .await?
    else {
        return Ok(None);
    };
    Ok((facts.owner_member_id == decider).then_some(connection_id))
}

/// Whether an unasked `expression.create` may bring its 2 MiB body (ADR-0218 §19 Y2.2 「큰 본문을 읽기
/// 전에」, #6137): the connection and `workspace:initiate` on both halves, the unasked-card switch and the
/// switch over agents' own expressions, read **before** the big body is. The rest of the door (the
/// owner, the add policy, the ceilings) is the tool's own judgement, in its transaction. A failed read
/// is closed. Writes and locks nothing.
pub(crate) async fn expression_door_open(state: &AppState, caller: HostedCaller) -> bool {
    let read = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            if authorize_in_tx(conn, caller, SCOPE_WORKSPACE_INITIATE)
                .await?
                .is_err()
            {
                return Ok(false);
            }
            let settings =
                momo_settings::read_workspace_settings(conn, caller.workspace_id).await?;
            Ok(momo_agent::initiative::switch_is_on(settings.as_ref())
                && momo_expressions::self_register::switch_is_on(settings.as_ref()))
        })
    })
    .await;
    match read {
        Ok(open) => open,
        Err(error) => {
            tracing::error!(
                error = %error,
                route = "/v1/mcp/agent-port",
                "Agent Port unasked expression door resolution failed"
            );
            false
        }
    }
}

/// `oort_action_initiate { clientRequestId, actionId, args, rationale? }`.
pub(crate) async fn action_initiate(
    state: &AppState,
    caller: HostedCaller,
    arguments_value: &Value,
) -> Result<Value, ToolFailure> {
    let args = arguments(arguments_value)?;
    let client_request_id = required_uuid(args, "clientRequestId")?;
    let action_id = required_str(args, "actionId", 128)?;
    // An id that is proposable but not initiative, a team-AI-only id and an unknown id are one
    // answer, before any argument is read: the tool cannot be used to ask which actions exist.
    let action = momo_agent::actions::initiative_action_by_id(action_id)
        .ok_or(ToolFailure::InvalidArguments)?;
    // The agent's own sentence to a person who did not ask: the profile-tagline rules, 140
    // characters. An empty one is no rationale.
    let rationale: Option<String> = match optional_str(args, "rationale", 560)? {
        None => None,
        Some(raw) if raw.trim().is_empty() => None,
        Some(raw) => Some(
            momo_messaging::name_guard::validated_agent_tagline(raw)
                .map_err(|_| ToolFailure::InvalidArguments)?,
        ),
    };
    let raw_args = args.get("args").cloned().unwrap_or_else(|| json!({}));
    // The pure half of the normaliser, before a transaction opens, so a malformed proposal never
    // costs one — and the unasked card's own checks (private channel, plain topic).
    let now_ms = Utc::now().timestamp_millis();
    let mut pure = validated_action_args(action, &raw_args, now_ms)
        .map_err(|_| ToolFailure::InvalidArguments)?;
    initiative_args_checks(&mut pure).map_err(|_| ToolFailure::InvalidArguments)?;
    // **`expression.create`: one picture the agent made** (ADR-0186 v9 X9-2, #6137). What the request
    // itself shows — strict base64 within 1 MiB, bytes that start like a picture — before anything
    // else; the doors and the ceilings next, in a transaction that writes only what a refusal writes;
    // only then the decode, outside any transaction (ADR-0218 D2), so a closed door or a spent ceiling
    // never reaches the decoder.
    let picture = match &pure.args {
        ActionArgs::ExpressionCreate { candidates, .. } => Some(unasked_picture(candidates)?),
        _ => None,
    };
    let normalized = pure.normalized;

    let prepared: Option<std::sync::Arc<PreparedPicture>> = match picture {
        None => None,
        Some(picture) => {
            // The check pass also writes this call's attempt (ADR-0218 §19 Y3 증보 2026-11-30, #6145): the
            // day's six attempts are counted over both doors, before the decoder.
            let attempt = match run_initiate(
                state,
                caller,
                client_request_id,
                action,
                &raw_args,
                &normalized,
                rationale.as_deref(),
                Pass::Check {
                    name: picture.meta.name.clone(),
                },
            )
            .await?
            {
                Initiated::Answer(answer) => return Ok(answer),
                Initiated::Proceed { attempt } => attempt,
            };
            // One preparation per agent at a time, the decoder's line of two, inside one deadline —
            // the proposal's own rules (`prepare_expression`). A call that never reaches the decoder
            // (already preparing, both slots taken) takes its attempt back.
            let Some(_preparing) =
                crate::routes::agent_port_tools::Preparing::enter(caller.agent_member_id)
            else {
                forget_attempt(state, caller, attempt).await;
                return Err(ToolFailure::Unavailable);
            };
            let processed = match momo_expressions::media::process_waiting(
                picture.bytes,
                momo_expressions::action::PREPARE_DEADLINE,
                state.expression_rendition_table,
            )
            .await
            {
                Ok(processed) => processed,
                Err(momo_expressions::media::Rejected::Busy) => {
                    forget_attempt(state, caller, attempt).await;
                    return Err(ToolFailure::Unavailable);
                }
                // The picture reached the decoder and failed: the attempt stays counted, and the
                // operator reads it as the existing `invalid_arguments` (one row per hour).
                Err(_) => {
                    record_decode_refused(state, caller, action).await?;
                    return Err(ToolFailure::InvalidArguments);
                }
            };
            Some(std::sync::Arc::new(PreparedPicture {
                meta: picture.meta,
                prompt: picture.prompt,
                media: processed,
            }))
        }
    };

    match run_initiate(
        state,
        caller,
        client_request_id,
        action,
        &raw_args,
        &normalized,
        rationale.as_deref(),
        Pass::Write(prepared),
    )
    .await?
    {
        Initiated::Answer(answer) => Ok(answer),
        // The write pass never stops halfway.
        Initiated::Proceed { .. } => Err(ToolFailure::Unavailable),
    }
}

/// Take back the attempt of an unasked emoticon that never reached the decoder (#6145): its row goes, so
/// it counts nothing. Best effort — a row left behind counts one attempt more and is swept with the rest.
async fn forget_attempt(state: &AppState, caller: HostedCaller, attempt: Uuid) {
    let forgot = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            momo_expressions::self_register::forget_initiate_attempt_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
                attempt,
            )
            .await
            .map_err(crate::routes::approvals::expression_db_error)
        })
    })
    .await;
    if let Err(error) = forgot {
        tracing::warn!(error = %error, "agent port initiate: unreached attempt row not removed");
    }
}

/// An unasked emoticon whose picture the decoder refused (#6145, ADR-0218 §19 Y3 증보): the operator's
/// record under the existing reason `invalid_arguments`, merged per hour like every refusal of this door.
/// Behind the agent's own lock, as every write of this door is.
async fn record_decode_refused(
    state: &AppState,
    caller: HostedCaller,
    action: &'static momo_agent::WorkspaceAction,
) -> Result<(), ToolFailure> {
    momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
        Box::pin(async move {
            momo_agent::initiative::lock_agent_initiative_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
            )
            .await?;
            momo_agent::initiative::record_refused_in_tx(
                conn,
                caller.workspace_id,
                caller.agent_member_id,
                Some(action.id),
                RefusalReason::InvalidArguments,
            )
            .await?;
            Ok(())
        })
    })
    .await
    .map_err(|error| internal("agent_port.action_initiate", error))
}

/// The one picture of an unasked `expression.create`, as the request shows it (#6137): its name, tags
/// and prompt, and the bytes — strict base64, at most 1 MiB, starting like a picture (the proposal's
/// own early checks, `prepare_expression`). The bytes decide the format, never the declared mime.
struct UnaskedPicture {
    meta: momo_expressions::Metadata,
    prompt: String,
    bytes: Vec<u8>,
}

fn unasked_picture(
    candidates: &[momo_workspace_actions::action_resolve::ExpressionCandidateSpec],
) -> Result<UnaskedPicture, ToolFailure> {
    use base64::Engine as _;
    use momo_workspace_actions::action_resolve::ExpressionImageSpec;
    let [candidate] = candidates else {
        return Err(ToolFailure::InvalidArguments);
    };
    let ExpressionImageSpec::Generated {
        data_base64,
        prompt,
        ..
    } = &candidate.image
    else {
        return Err(ToolFailure::InvalidArguments);
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64)
        .map_err(|_| ToolFailure::InvalidArguments)?;
    if bytes.len() > momo_expressions::self_register::PICTURE_BYTES
        || momo_expressions::media::sniff(&bytes) != momo_expressions::media::Sniffed::Image
    {
        return Err(ToolFailure::InvalidArguments);
    }
    Ok(UnaskedPicture {
        meta: candidate.meta.clone(),
        prompt: prompt.clone(),
        bytes,
    })
}

/// The decoded picture the write pass stores as the card's one draft.
struct PreparedPicture {
    meta: momo_expressions::Metadata,
    prompt: String,
    media: momo_expressions::media::Processed,
}

/// Which half of an unasked card's call a transaction is.
#[derive(Clone)]
enum Pass {
    /// The doors, the re-ask, the ceilings and the same name waiting — an `expression.create` asks them
    /// before its picture is decoded (`name` is the picture's). Writes what a refusal writes, or this
    /// call's one attempt (#6145).
    Check { name: String },
    /// The whole call; an `expression.create` carries its decoded picture.
    Write(Option<std::sync::Arc<PreparedPicture>>),
}

/// What a pass decided: the answer to the agent, or (a [`Pass::Check`] only) go on to the decode with the
/// attempt this call wrote.
enum Initiated {
    Answer(Value),
    Proceed { attempt: Uuid },
}

/// One pass in its own tenant transaction, run once more if it was a deadlock's victim (see
/// [`INITIATE_ATTEMPTS`]).
#[allow(clippy::too_many_arguments)]
async fn run_initiate(
    state: &AppState,
    caller: HostedCaller,
    client_request_id: Uuid,
    action: &'static momo_agent::WorkspaceAction,
    raw_args: &Value,
    normalized: &Value,
    rationale: Option<&str>,
    pass: Pass,
) -> Result<Initiated, ToolFailure> {
    let mut attempt = 1;
    loop {
        let rationale = rationale.map(str::to_string);
        let raw_args = raw_args.clone();
        let normalized = normalized.clone();
        let pass = pass.clone();
        let outcome = momo_db::with_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                initiate_in_tx(
                    conn,
                    caller,
                    client_request_id,
                    action,
                    &raw_args,
                    &normalized,
                    rationale.as_deref(),
                    pass,
                )
                .await
            })
        })
        .await;
        match outcome {
            Err(error) if attempt < INITIATE_ATTEMPTS && is_deadlock_victim(&error) => {
                attempt += 1;
                tracing::warn!(
                    "an unasked card was the victim of a deadlock; running it once more"
                );
            }
            other => {
                return other.map_err(|error| internal("agent_port.action_initiate", error))?
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn initiate_in_tx(
    conn: &mut PgConnection,
    caller: HostedCaller,
    client_request_id: Uuid,
    action: &'static momo_agent::WorkspaceAction,
    raw_args: &Value,
    normalized: &Value,
    rationale: Option<&str>,
    pass: Pass,
) -> Result<Result<Initiated, ToolFailure>, DbError> {
    let workspace_id = caller.workspace_id;
    let agent = caller.agent_member_id;
    let expression = action.id == momo_agent::actions::ACTION_EXPRESSION_CREATE;

    // ---- serialise this agent's unasked-card calls (see the module header) -------------------
    //
    // First, before any share lock is taken: an advisory lock only this producer takes. The agent
    // and workspace are the transport's proven ones, so a revoked credential can only queue itself.
    momo_agent::initiative::lock_agent_initiative_in_tx(conn, workspace_id, agent).await?;

    // ---- doors 1 and 2: the connection, the scope, the agent --------------------------------
    //
    // `authorize_in_tx` re-proves the connection is active and proved, the agent active and not
    // paused, and `workspace:initiate` on **both** the token and the human's approval. Every
    // miss is the same `Unavailable` here (the tool's own, not the propose door's
    // `NotAuthorized`): a refusal of this door never says which part of the door it was.
    let identity = match authorize_in_tx(conn, caller, SCOPE_WORKSPACE_INITIATE).await? {
        Ok(identity) => identity,
        Err(_) => return Ok(Err(ToolFailure::Unavailable)),
    };

    // ---- the re-ask: read, write nothing, stop -----------------------------------------------
    //
    // Right behind doors 1 and 2 and **before** the switch and the owner (3–5): the answer is
    // the agent's own card's state and nothing about the owner, so it is allowed while the switch
    // is off. (A paused agent never gets here: doors 1–2 refuse it for every tool.) The same id
    // with different content is `Conflict`, judged on the **normalised** arguments the card was
    // drawn from — not on the rationale, which is commentary, and not on resolved ids, which
    // would need the resolution this branch skips.
    if let Some(record) = momo_agent::initiative::find_initiative_by_request_in_tx(
        conn,
        workspace_id,
        agent,
        client_request_id,
    )
    .await?
    {
        // An `expression.create` card stores the id of its draft, not the picture (ADR-0186 v8), so
        // its re-ask is judged on the action alone: the same id answers what that card is.
        if record.action_id.as_deref() != Some(action.id)
            || (!expression && &record.args != normalized)
        {
            return Ok(Err(ToolFailure::Conflict));
        }
        return Ok(Ok(Initiated::Answer(momo_agent::initiative::reask_answer(
            &record,
            Utc::now(),
        ))));
    }

    // ---- doors 3, 4, 5 -----------------------------------------------------------------------
    //
    // Every refusal from here on is written down for the operator (one row per reason per hour,
    // `refuse` below) and answered to the agent in the bytes its kind has.
    let refuse = |reason: RefusalReason, failure: ToolFailure| Refusal {
        workspace_id,
        agent,
        action_id: action.id,
        reason,
        failure,
    };
    // 3. the workspace switch (absent = on; a non-boolean or unreadable value = off — one
    // definition for the door and for the decision that re-proves it).
    let settings = momo_settings::read_workspace_settings(conn, workspace_id).await?;
    if !momo_agent::initiative::switch_is_on(settings.as_ref()) {
        return refuse(RefusalReason::SwitchOff, ToolFailure::Unavailable)
            .record(conn)
            .await;
    }
    // 3'. an emoticon also needs the switch over agents' own expressions (ADR-0218 §19 Y3, #6137) —
    // the same reading the register door and the decision make, and the same answer as door 3.
    if expression && !momo_expressions::self_register::switch_is_on(settings.as_ref()) {
        return refuse(RefusalReason::SwitchOff, ToolFailure::Unavailable)
            .record(conn)
            .await;
    }
    // 4. an active human owner who confirmed this very connection.
    let Some(facts) = momo_agent::initiative::initiative_facts_in_tx(
        conn,
        workspace_id,
        agent,
        identity.connection_id,
    )
    .await?
    else {
        return refuse(RefusalReason::NoOwner, ToolFailure::Unavailable)
            .record(conn)
            .await;
    };
    let owner = facts.owner_member_id;
    // 5. the owner passes this action's role gate **now**. Only `Admin` is spelled: an action
    // whose gate is anything else is not an initiative action, and a gate this function does not
    // know is a gate nobody passes. (A dead card is the thing refused; the decision's own gate is
    // the boundary.)
    let gate_open = match action.required_role {
        momo_agent::RequiredRole::Admin => active_workspace_role(conn, workspace_id, owner)
            .await
            .map_err(DbError::from)?
            .is_some_and(|role| role.is_admin()),
        // `expression.create` (ADR-0186 v9 X9-2): the owner may add a team expression **now** under the
        // workspace's add policy — the predicate the decision's gate asks. An unasked emoticon has no
        // face (`initiative_args_checks`), so the policy is asked for nobody's face.
        momo_agent::RequiredRole::ExpressionAdder if expression => {
            momo_expressions::store::adder_allows_in_tx(conn, workspace_id, owner, None)
                .await
                .map_err(crate::routes::approvals::expression_db_error)?
        }
        _ => false,
    };
    if !gate_open {
        return refuse(RefusalReason::OwnerCannotDecide, ToolFailure::Unavailable)
            .record(conn)
            .await;
    }

    // ---- 7a. ceilings, rate (before the resolution, ADR U-d / review M1) ---------------------
    //
    // Behind the agent's advisory lock, so two calls cannot both read "two waiting" and both
    // raise a third (and a person's proposal takes the same lock first, so it cannot slip a card
    // in between the count and the insert either — `action_propose`). Both are `Conflict`, and
    // both are judged **before** the arguments are resolved: an agent at its ceiling is told so
    // whatever it asked for, so the ceiling cannot be used to learn which names exist.
    //
    // The pending ceiling counts the unasked cards among the three (an unasked card is the
    // agent's `workspace_action` like any other), and holds the unasked ones to two, so the third
    // place is always one a person's own proposal can still take.
    let pending =
        momo_agent::count_pending_workspace_actions_in_tx(conn, workspace_id, agent).await?;
    if pending.all >= momo_agent::MAX_PENDING_WORKSPACE_ACTIONS
        || pending.unasked >= momo_agent::initiative::MAX_PENDING_INITIATIVE
    {
        return refuse(RefusalReason::PendingFull, ToolFailure::Conflict)
            .record(conn)
            .await;
    }
    // The rate: what was *raised* in the window (a refused call raises nothing, so it does not
    // lengthen its own window), counted in the database on its clock.
    let limits = crate::config::initiative_limits();
    let recent =
        momo_agent::initiative::count_recent_initiative_runs_in_tx(conn, workspace_id, agent)
            .await?;
    if recent.last_hour >= limits.per_hour || recent.last_day >= limits.per_day {
        return refuse(RefusalReason::RateLimited, ToolFailure::Conflict)
            .record(conn)
            .await;
    }
    // An emoticon's day (ADR-0218 §19 Y3 하루 개수, #6137): two in 24 hours, the unasked cards and the
    // registrations without a card **counted together** — the register door counts the same SQL
    // (`counts_in_tx`) behind the same advisory lock this transaction took first, so the two doors'
    // count-then-write cannot interleave. Said as the rate it is.
    let counts = if expression {
        Some(
            momo_expressions::self_register::counts_in_tx(conn, workspace_id, agent)
                .await
                .map_err(crate::routes::approvals::expression_db_error)?,
        )
    } else {
        None
    };
    if counts.is_some_and(|counts| counts.daily >= momo_expressions::self_register::DAILY_CAP) {
        return refuse(RefusalReason::RateLimited, ToolFailure::Conflict)
            .record(conn)
            .await;
    }
    // The check pass of an emoticon stops here: the doors and the ceilings are judged, and the picture
    // is decoded next, outside any transaction. The write pass judges all of it again — but for the
    // attempts, which this pass alone judges and writes (the write pass would count its own attempt).
    let prepared = match pass {
        Pass::Check { name } => {
            // The day's six attempts over **both** doors (ADR-0218 §19 Y3 증보 2026-11-30): the register
            // tool's calls and this door's that reached the decoder, from the one call record, behind the
            // advisory lock both doors take first. Judged alongside the other ceilings before the
            // duplicate/cooldown read; past it the decoder is never called, said as the rate.
            if counts.is_some_and(|counts| {
                counts.attempts >= momo_expressions::self_register::ATTEMPT_CAP
            }) {
                return refuse(RefusalReason::RateLimited, ToolFailure::Conflict)
                    .record(conn)
                    .await;
            }
            // The same name already waiting, or refused by a person within the day, **before** the decoder
            // (#6145): an emoticon's key is its name alone (`initiative_key` reads no pin for it), so it
            // needs no resolution, and it spends no attempt. The write pass asks it again.
            let key = momo_agent::initiative::initiative_key(
                action.id,
                &json!({"name": name}),
                &json!({}),
            );
            match momo_agent::initiative::find_blocker_in_tx(conn, workspace_id, agent, &key)
                .await?
            {
                Some(momo_agent::initiative::Blocker::Pending) => {
                    return refuse(RefusalReason::Duplicate, ToolFailure::Conflict)
                        .record(conn)
                        .await;
                }
                Some(momo_agent::initiative::Blocker::Cooldown) => {
                    return refuse(RefusalReason::Cooldown, ToolFailure::Conflict)
                        .record(conn)
                        .await;
                }
                None => {}
            }
            // This call's attempt, written now so it counts whatever the decode makes of it (a call that
            // never reaches the decoder takes it back). The record's 45-day sweep runs here too, so rows of
            // an agent that only ever uses this door are swept as well (지킬 줄 3).
            momo_expressions::self_register::sweep_in_tx(conn, workspace_id)
                .await
                .map_err(crate::routes::approvals::expression_db_error)?;
            let attempt = momo_expressions::self_register::record_initiate_attempt_in_tx(
                conn,
                workspace_id,
                agent,
                client_request_id,
            )
            .await
            .map_err(crate::routes::approvals::expression_db_error)?;
            return Ok(Ok(Initiated::Proceed { attempt }));
        }
        Pass::Write(prepared) => prepared,
    };

    // ---- 6. the arguments, resolved for the owner's eyes --------------------------------------
    let now = Utc::now();
    let resolved = match resolve_initiative_action_in_tx(
        conn,
        workspace_id,
        agent,
        owner,
        action,
        raw_args,
        now.timestamp_millis(),
    )
    .await?
    {
        Ok(resolved) => resolved,
        // The owner's side of the door: the same bytes as every other door refusal.
        Err(error) if error.message == OWNER_CANNOT_SEE => {
            return refuse(RefusalReason::TargetUnavailable, ToolFailure::Unavailable)
                .record(conn)
                .await;
        }
        // The agent's own: a name it cannot see, an argument the domain refuses.
        Err(_) => {
            return refuse(
                RefusalReason::InvalidArguments,
                ToolFailure::InvalidArguments,
            )
            .record(conn)
            .await;
        }
    };
    // The resolver's normalisation is the one the card is drawn from and the decision re-proves;
    // it must be the one the re-ask compares.
    if &resolved.validated.normalized != normalized {
        return refuse(
            RefusalReason::InvalidArguments,
            ToolFailure::InvalidArguments,
        )
        .record(conn)
        .await;
    }

    // ---- 7b. duplicates, cooldown (after the resolution: the key is built from it) -----------
    //
    // The same proposal already waiting is `Conflict`; so is one a person rejected less than a day
    // ago. The key is what the server resolved — a channel name reduced so that `qa` → `qa2` is
    // the same proposal (review M7), ids as they are — never the agent's spelling. An expired card
    // blocks nothing (nobody said no) and a person's own proposal has no cooldown at all: this
    // reads the unasked cards only.
    // An emoticon is the same proposal when it names the same name (a name is the expression's
    // identity and is never given twice, D1): keyed on the name and not on what the resolver normalised
    // (`{"candidates": ["generated"]}` would make every emoticon one proposal), never on a byte.
    let expression_draft: Option<(Uuid, std::sync::Arc<PreparedPicture>)> = if expression {
        let Some(picture) = prepared else {
            return Ok(Err(ToolFailure::InvalidArguments));
        };
        Some((Uuid::new_v4(), picture))
    } else {
        None
    };
    let key = match &expression_draft {
        Some((_, picture)) => momo_agent::initiative::initiative_key(
            action.id,
            &json!({"name": picture.meta.name}),
            &resolved.pins,
        ),
        None => momo_agent::initiative::initiative_key(
            action.id,
            &resolved.validated.normalized,
            &resolved.pins,
        ),
    };
    match momo_agent::initiative::find_blocker_in_tx(conn, workspace_id, agent, &key).await? {
        Some(momo_agent::initiative::Blocker::Pending) => {
            return refuse(RefusalReason::Duplicate, ToolFailure::Conflict)
                .record(conn)
                .await;
        }
        Some(momo_agent::initiative::Blocker::Cooldown) => {
            return refuse(RefusalReason::Cooldown, ToolFailure::Conflict)
                .record(conn)
                .await;
        }
        None => {}
    }

    // ---- 7. only now: the owner's DM, then the run, the approval and the card -----------------
    //
    // The DM's `channel_seq` FIRST when it exists — the order a person's send into it takes,
    // before anything here could take an exclusive lock on the DM's membership rows (module
    // header) — and an already-open DM is not opened again: the open's upsert would take both
    // membership rows exclusively even though it changes nothing.
    let (dm_channel, dm_created) =
        match lock_direct_message_seq_in_tx(conn, workspace_id, agent, owner).await? {
            Some(dm) if dm.open => (dm.channel_id, false),
            _ => match open_direct_message_in_tx(conn, workspace_id, agent, owner).await? {
                OpenedDirectMessage::Opened { channel, created } => (channel.id, created),
                // The owner is not somebody a direct message can be opened with: the owner's
                // side of the door, and nothing has been written yet. (Nothing is ever between an owner
                // and their own agent, so `Unavailable` is here for the match to be whole.)
                OpenedDirectMessage::TargetNotFound | OpenedDirectMessage::Unavailable => {
                    return refuse(RefusalReason::NoOwner, ToolFailure::Unavailable)
                        .record(conn)
                        .await;
                }
            },
        };
    let expires_at = momo_agent::default_expires_at(now, limits.ttl_seconds);
    // What is stored is the id of the draft, nothing else (ADR-0186 v8): the picture lives in the draft
    // row written below, behind the approval.
    let mut resolved = resolved;
    if let Some((draft, _)) = &expression_draft {
        resolved.validated.normalized = json!({"drafts": [draft.to_string()]});
    }
    let created = momo_agent::create_held_agent_run_in_tx(
        conn,
        workspace_id,
        momo_agent::NewAgentRun {
            channel_id: dm_channel,
            trigger: momo_agent::RunTrigger::AgentInitiated {
                agent_member_id: agent,
                client_request_id,
            },
            parent_run_id: None,
            max_steps: facts.max_run_steps,
            depth: 0,
            input: momo_agent::initiative::initiative_run_input(),
        },
        expires_at,
    )
    .await?;
    if !created.created {
        // The re-ask above found nothing under this key, and the member lock keeps every other
        // call of this agent out: a run that already exists here is a broken invariant, and
        // rolling back is the only safe answer.
        return Err(DbError::from(momo_db::sqlx::Error::RowNotFound));
    }

    let mut payload = momo_agent::workspace_action_payload(
        action.id,
        &resolved.validated.normalized,
        rationale,
        agent,
    );
    if let Some(object) = payload.as_object_mut() {
        object.insert(
            "origin".into(),
            Value::String(momo_agent::initiative::APPROVAL_ORIGIN_AGENT_INITIATED.into()),
        );
        if let Some(action_block) = object.get_mut("action").and_then(Value::as_object_mut) {
            // The ids the names resolved to, for the decision to compare.
            action_block.insert("pins".into(), resolved.pins.clone());
        }
        // The server's own bookkeeping, **beside** `action` and not inside `pins` (the decision
        // compares `pins` with what the names resolve to now, and these are not names): the key
        // the duplicate and cooldown reads match on, and the connection the card was raised
        // through — the decision re-proves that very connection, so a connection torn down and
        // made again does not bring old cards back to life.
        object.insert(
            "initiative".into(),
            momo_agent::initiative::card_bookkeeping(&key, identity.connection_id),
        );
    }
    // ADR-0204 증보 6 D6-2: judged on the payload that is about to be stored — always `Open`
    // for this card, which nobody asked for.
    let decision =
        momo_agent::actions::decision_mode(momo_agent::ACTION_TYPE_WORKSPACE_ACTION, &payload);
    let approval_id = momo_agent::create_pending_approval_in_tx(
        conn,
        workspace_id,
        momo_agent::NewApproval {
            run_id: created.id,
            channel_id: dm_channel,
            // The **agent** asked: `approval.requested_by` is a member id like any other, and a
            // decision requires `member.kind = 'human'`, so no agent can decide its own card.
            requested_by: agent,
            action_type: momo_agent::ACTION_TYPE_WORKSPACE_ACTION.to_string(),
            payload,
            expires_at,
        },
    )
    .await?;

    // The draft stands behind the approval row (the FK), so it is written now, in this transaction;
    // the card shows it exactly as stored.
    let expression_card: Option<Value> = match expression_draft {
        Some((draft, picture)) => {
            momo_expressions::action::insert_candidates_in_tx(
                conn,
                workspace_id,
                approval_id,
                agent,
                expires_at,
                &[draft],
                vec![momo_expressions::action::Candidate {
                    meta: picture.meta.clone(),
                    origin: momo_expressions::Origin {
                        kind: "generated".into(),
                        source_url: None,
                        prompt: Some(picture.prompt.clone()),
                    },
                    source_attachment_id: None,
                    media: Some(picture.media.clone()),
                    code: None,
                }],
            )
            .await
            .map_err(crate::routes::approvals::expression_db_error)?;
            Some(
                momo_expressions::action::card_in_tx(conn, workspace_id, approval_id)
                    .await
                    .map_err(crate::routes::approvals::expression_db_error)?,
            )
        }
        None => None,
    };
    let message_preview: Option<Value> = match &resolved.validated.args {
        ActionArgs::MessagePin {
            target: Some(target),
            ..
        } => Some(momo_agent::actions::message_pin_preview(
            target.id,
            target.channel_id,
            &target.card,
        )),
        _ => None,
    };
    let mut block = momo_agent::action_block(action, resolved.validated.rows.clone(), rationale);
    if let (Some(preview), Some(object)) = (message_preview, block.as_object_mut()) {
        object.insert("preview".into(), preview);
    }
    // ADR-0218 `Approval`: the candidate as stored, in `approval_request.props.action.expression`.
    if let (Some(card), Some(object)) = (expression_card, block.as_object_mut()) {
        object.insert("expression".into(), card);
    }
    let mut props = momo_agent::workspace_action_request_props(
        approval_id,
        created.id,
        dm_channel,
        action,
        block,
        expires_at,
    );
    if let Some(object) = props.as_object_mut() {
        // What tells a client the card was not asked for (the N4 contract) and what tells a
        // person: the sentence says so, in words, for the client that does not know the key.
        object.insert(
            "origin".into(),
            Value::String(momo_agent::initiative::APPROVAL_ORIGIN_AGENT_INITIATED.into()),
        );
        object.insert(
            "summary".into(),
            Value::String(momo_agent::initiative::initiative_summary(action)),
        );
    }
    momo_agent::actions::stamp_decision_mode(&mut props, decision);
    // ADR-0241 D8 (#8175): 에이전트의 글은 금칙어를 가려서 저장해요.
    let line = momo_messaging::mask_agent_line_in_tx(
        conn,
        workspace_id,
        NewMessage {
            channel_id: dm_channel,
            author_member_id: agent,
            message_type: MessageType::ApprovalRequest,
            // 「먼저 제안 · …」: nobody asked for this card (ADR-0204 증보 6 D6-3).
            body: Some(momo_agent::actions::workspace_action_request_body_with(
                action,
                Some(&resolved.validated.normalized),
                true,
            )),
            props,
            root_id: None,
            reply_to_id: None,
            // Derived from the approval id, never the approval id itself — see
            // `momo_agent::card_client_msg_id`: the card and the outcome line of one approval
            // share (channel, author) and must not share a key.
            client_msg_id: Some(momo_agent::card_client_msg_id(approval_id)),
            run_id: Some(created.id),
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;
    let card = send_message_in_tx(conn, workspace_id, line).await?;
    momo_agent::attach_request_message_in_tx(conn, workspace_id, approval_id, card.message.id)
        .await?;
    // The row that says a card stands — in the card's own transaction, so a card that rolls back
    // leaves no row claiming it did.
    momo_agent::initiative::record_opened_in_tx(
        conn,
        workspace_id,
        agent,
        owner,
        action.id,
        approval_id,
        created.id,
        dm_created,
    )
    .await?;

    Ok(Ok(Initiated::Answer(json!({
        "approvalId": approval_id,
        "status": "pending",
        "expiresAtMs": expires_at.timestamp_millis(),
        "cardMessageId": card.message.id,
    }))))
}
