//! #8136 (ADR-0218 §22) — 「말만으로 부탁한 만들기」: the marker a person's 「만들기」 form leaves on its
//! message, and the two questions the server asks of it.
//!
//! The marker is `message.props.expressionMake = true` — a JSON **boolean** under a server-owned key. The
//! REST send writes it from its validated `expressionMake` field and from nothing else
//! (`momo-server`'s `routes::expression_make`); the flat string→string `props` map a client may send can
//! only ever hold the *string* `"true"`, which neither question here accepts. The text of a message is
//! never read: words that look like the form's are ordinary words.
//!
//! `appIconMake` (ADR-0240 D2, #8158) is the same marker for another picture — candidates for the person's own app icon —
//! with the same writer, the same conditions and the same reader ([`MakeRequest`]).
//!
//! It is a marker on a **message a person wrote**, so an agent has no way to raise it for itself: a run
//! whose trigger is an agent's message has no human requester and [`trigger_make_request_in_tx`] is
//! `false` for it whatever its props say.

use momo_db::{DbError, PgConnection};
use uuid::Uuid;

/// The server-owned props key of the marker. On `routes::messages`' stripping list (REST and webhook
/// ingress alike); its one writer is `routes::expression_make`.
pub const PROP_EXPRESSION_MAKE: &str = "expressionMake";
/// The same for an app icon (ADR-0240 D2).
pub const PROP_APP_ICON_MAKE: &str = "appIconMake";

/// What a person's 「만들기」 asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MakeRequest {
    Expression,
    AppIcon,
}

impl MakeRequest {
    /// The server-owned props key that says it.
    pub const fn prop(self) -> &'static str {
        match self {
            MakeRequest::Expression => PROP_EXPRESSION_MAKE,
            MakeRequest::AppIcon => PROP_APP_ICON_MAKE,
        }
    }
}

/// Does the message `message_id` carry a marker, whichever? Asked by the mention pass before it folds a DM message
/// into a turn that is still queued: the queued turn was not asked to make anything, so a marked message
/// gets a turn of its own (the same reason a `routing` block does).
pub async fn message_is_make_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM message m \
           WHERE m.workspace_id = $1 AND m.id = $2 \
             AND (m.props -> $3 = 'true'::jsonb OR m.props -> $4 = 'true'::jsonb))",
    )
    .bind(workspace_id)
    .bind(message_id)
    .bind(PROP_EXPRESSION_MAKE)
    .bind(PROP_APP_ICON_MAKE)
    .fetch_one(&mut *conn)
    .await?)
}

/// Was this run raised by a person's 「만들기」 request made of words alone? Every condition is the
/// server's reading of rows, at the moment the turn runs:
///
/// * a **live human** wrote the trigger, and that person and the agent are both still in the conversation
///   (the photo rule's own head, [`crate::self_media`]);
/// * the trigger is that person's message in the run's conversation, **not deleted**, and carries the marker;
/// * the conversation is a **1:1 DM** (`dm_is_group` is the one definition): with both of them in it, one
///   request can reach exactly one agent, so it is one picture;
/// * the run is a **root** run — not one another run started.
pub async fn trigger_make_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    asked: MakeRequest,
) -> Result<bool, DbError> {
    let Some((requester, channel_id)) = crate::self_media::requester_in_conversation_in_tx(
        conn,
        workspace_id,
        run_id,
        agent_member_id,
    )
    .await?
    else {
        return Ok(false);
    };
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM agent_run r \
           JOIN message t ON t.workspace_id = r.workspace_id AND t.id = r.trigger_message_id \
           JOIN channel c ON c.workspace_id = r.workspace_id AND c.id = r.channel_id \
          WHERE r.workspace_id = $1 AND r.id = $2 AND r.agent_member_id = $3 \
            AND r.parent_run_id IS NULL \
            AND t.channel_id = $4 AND t.author_member_id = $5 \
            AND t.deleted_at IS NULL AND t.state::text <> 'deleted' \
            AND t.props -> $6 = 'true'::jsonb \
            AND c.id = $4 AND c.kind = 'dm' AND NOT dm_is_group(c))",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(agent_member_id)
    .bind(channel_id)
    .bind(requester)
    .bind(asked.prop())
    .fetch_one(&mut *conn)
    .await?)
}

/// Is `channel_id` a conversation of exactly two (a DM that is no group)? What an app icon's request and its answer are
/// judged by, each time they are (ADR-0240 D2 · D3).
pub async fn is_one_to_one_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channel c \
           WHERE c.workspace_id = $1 AND c.id = $2 AND c.kind = 'dm' AND NOT dm_is_group(c) \
             AND c.archived_at IS NULL)",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?)
}
