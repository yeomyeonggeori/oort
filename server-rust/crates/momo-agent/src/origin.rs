//! ADR-0226 D3 · D9 · D10 (#6184) — the **origin** line of a message an agent posted elsewhere.
//!
//! An agent that holds a run may post into another approved channel (or another thread of the same
//! one) through `oort_message_post`. When it passes the run's sealed `leaseHandle` and the server
//! has proved that handle (`routes::agent_port_tools`), this module decides whether the message gets
//! one `message_ref` row of role `origin` — "posted by a run that person asked for, from that
//! place" — and writes it with its audit line, in the send's own transaction.
//!
//! Everything here is read from rows the server committed: the run chain (`parent_run_id`, whose
//! only writer is the worker's delegated turn), the root run's `on_behalf_of_member_id` (written at
//! run creation, [`crate::run`]) and its trigger. Nothing comes from the agent's arguments, the job
//! payload or `message.run_id` — and `message.run_id` is not written either (D2: the auto-reply
//! streak, the push judgement and the work board read that column). Which run posted the message is
//! kept for the server alone, whatever is decided here: [`keep_posting_run_in_tx`].
//!
//! | outcome | when | written |
//! |---|---|---|
//! | [`Origin::NoPerson`] | the root run acts for nobody, or no root is reachable within the depth bound | nothing |
//! | [`Origin::SamePlace`] | the message stands where the root run's own lines go | nothing |
//! | [`Origin::Limit`] | the posting run already marked [`MAX_ORIGIN_POSTS_PER_RUN`] messages | nothing — the caller refuses the whole post |
//! | [`Origin::Recorded`] | otherwise | one `message_ref` row + one `audit_log` row |

use momo_db::audit::{write_audit, AuditEntry};
use momo_db::DbError;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::run::run_answer_root_in_tx;

/// D10: how many messages one run (the run that posted them) may mark with an origin. Counted from
/// `message_ref` inside the posting transaction, under the run-row lock the handle proof holds, so
/// concurrent posts of one run cannot pass it together. Posts without a handle are not counted.
pub const MAX_ORIGIN_POSTS_PER_RUN: i64 = 5;

/// How far up `parent_run_id` the root walk goes. The chain is capped at depth 4 by the database
/// (`agent_run_depth_a2a_cap_ck`); the bound only keeps a corrupt cycle from looping.
const ROOT_WALK_LIMIT: i32 = 8;

/// The audit action written beside each origin line (D9).
pub const ORIGIN_AUDIT_ACTION: &str = "message.posted_on_request";

/// What [`record_post_origin_in_tx`] decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    NoPerson,
    SamePlace,
    Limit,
    Recorded {
        ref_id: Uuid,
        kind: &'static str,
        on_behalf_of: Uuid,
    },
}

/// The message just sent, as the send returned it.
#[derive(Debug, Clone, Copy)]
pub struct PostedMessage {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub root_id: Option<Uuid>,
}

/// Keep which run posted `message_id`, for the server alone (ADR-0241 D6, #8175): `run_id` is the one
/// whose handle the caller proved. Whoever keeps away from the person who first asked for that run is
/// left out when the message rings or is counted, also where no origin line is written — in the place
/// of the request, or for a run that acts for nobody. It is in no answer, frame or audit row.
///
/// Called before the mentions of the message are recorded, and only for a message this transaction
/// inserted: the database takes the value from the api alone, once, in the transaction that posts, and
/// only for a run of the message's author (migration 359).
pub async fn keep_posting_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    run_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query("UPDATE message SET posted_in_run_id = $3 WHERE workspace_id = $1 AND id = $2")
        .bind(workspace_id)
        .bind(message_id)
        .bind(run_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Decide and, when it applies, write the origin line of `message`, posted by the agent
/// `agent_member_id` holding `run_id` (proved by the caller: binding, live lease, not parked or
/// settled, the run row locked `FOR UPDATE`). `via_token_id` is the bearer the audit line names.
///
/// The caller must call this only for a message this transaction inserted (not a deduplicated
/// retry), and must roll the whole send back on [`Origin::Limit`].
pub async fn record_post_origin_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    via_token_id: Uuid,
    run_id: Uuid,
    message: PostedMessage,
) -> Result<Origin, DbError> {
    // The root of the chain the server opened. A run with no reachable root marks nothing.
    let root: Option<(Uuid, Uuid, Option<Uuid>, Option<Uuid>)> = sqlx::query_as(
        "WITH RECURSIVE up AS ( \
           SELECT r.id, r.parent_run_id, 0 AS lvl FROM agent_run r \
            WHERE r.workspace_id = $1 AND r.id = $2 \
           UNION ALL \
           SELECT p.id, p.parent_run_id, up.lvl + 1 FROM agent_run p \
             JOIN up ON p.id = up.parent_run_id \
            WHERE p.workspace_id = $1 AND up.lvl < $3) \
         SELECT r.id, r.channel_id, r.trigger_message_id, r.on_behalf_of_member_id \
           FROM up JOIN agent_run r ON r.id = up.id AND r.workspace_id = $1 \
          WHERE up.parent_run_id IS NULL \
          ORDER BY up.lvl DESC LIMIT 1",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(ROOT_WALK_LIMIT)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((root_run_id, root_channel_id, root_trigger_id, Some(on_behalf_of))) = root else {
        return Ok(Origin::NoPerson);
    };

    // The request's place is the root run's (ADR-0226 승인 A · B): another channel, or another
    // thread of the same channel, is "elsewhere".
    let root_place = run_answer_root_in_tx(conn, workspace_id, root_run_id).await?;
    if message.channel_id == root_channel_id && message.root_id == root_place {
        return Ok(Origin::SamePlace);
    }

    let marked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message_ref \
          WHERE workspace_id = $1 AND run_id = $2 AND role = 'origin'",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_one(&mut *conn)
    .await?;
    if marked >= MAX_ORIGIN_POSTS_PER_RUN {
        return Ok(Origin::Limit);
    }

    // The target is the message that woke the root run, or — for a root nobody spoke to — its
    // conversation.
    let (kind, target_id) = match root_trigger_id {
        Some(trigger) => ("message", trigger),
        None => ("channel", root_channel_id),
    };
    let ref_id: Uuid = sqlx::query_scalar(
        "INSERT INTO message_ref \
           (workspace_id, message_id, ordinal, role, kind, target_id, run_id, on_behalf_of_member_id) \
         VALUES ($1, $2, 0, 'origin', $3, $4, $5, $6) \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(message.id)
    .bind(kind)
    .bind(target_id)
    .bind(run_id)
    .bind(on_behalf_of)
    .fetch_one(&mut *conn)
    .await?;

    // D9: one line per marked message, in this transaction. Ids and closed words only — no body,
    // excerpt or name.
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, ORIGIN_AUDIT_ACTION)
            .by(agent_member_id)
            .about(on_behalf_of)
            .target("message", message.id)
            .via_token(Some(via_token_id))
            .run(run_id)
            .with_schema(
                "momo.message_ref.origin.v1",
                json!({
                    "from_channel_id": root_channel_id,
                    "to_channel_id": message.channel_id,
                }),
            ),
    )
    .await?;
    Ok(Origin::Recorded {
        ref_id,
        kind,
        on_behalf_of,
    })
}
