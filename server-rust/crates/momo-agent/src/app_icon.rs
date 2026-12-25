//! ADR-0240 D6 (#8158) — how often a person may have app icon candidates drawn, over both roads together.
//!
//! No approval card waits for an answer here, so nothing else holds a person back from spending the team's subscription
//! and the workspace's day of pictures. **Every call of Hermes is counted, on the run that makes it, before it is made**:
//! `agent_run.input.app_icon_calls` holds when. Not the message (deleting it gives nothing back) and not the picture (a
//! call that failed was a call). The run's own person is who is counted, under a lock of that person's own, so two
//! requests at once cannot both take the last place.

use chrono::{DateTime, Utc};
use momo_db::{DbError, PgConnection};
use uuid::Uuid;

/// `message.props.kind` of the message that brings the candidates. The server writes it and nobody else.
pub const CARD_KIND: &str = "app_icon";
/// `message.props` key beside it: `{v, forMemberId}` — whose request it was. Server-owned.
pub const PROP_CARD: &str = "appIcon";
/// The whole body of that message (ADR-0240 D4). Nothing Hermes or a model wrote stands in it. It says where one is
/// picked: on the web, a phone or an older app the four are plain pictures and nothing there can be pressed.
pub const CARD_SENTENCE: &str = "앱 아이콘 후보를 그려 왔어요. 맥 앱에서 골라 바꿀 수 있어요.";

/// The card's props for the person who asked.
pub fn card_props(for_member: Uuid) -> serde_json::Value {
    serde_json::json!({
        "kind": CARD_KIND,
        PROP_CARD: {"v": 1, "forMemberId": for_member.to_string()},
    })
}

/// Calls a person may cause in a rolling ten minutes (ADR-0240 D6).
pub const WINDOW_SECS: i64 = 10 * 60;
pub const WINDOW_MAX: i64 = 6;
/// Calls a person may cause in a rolling day **[추정]**.
pub const DAY_MAX: i64 = 10;
/// Calls one request may cost, whatever goes wrong.
pub const CALLS_PER_REQUEST: i64 = 2;

/// Why Hermes is not called.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IconRefused {
    /// The person's ten minutes are used up.
    Window,
    /// The person's day is used up.
    Day,
    /// Fewer than four of the workspace's pictures of the day are left.
    Pictures,
    /// This request has already called [`CALLS_PER_REQUEST`] times.
    Spent,
}

/// Judge one more call for `requester` and, when there is room, write it on the run. The caller's transaction commits
/// **before** Hermes is called.
///
/// `pictures` is how many the sheet becomes and `daily_pictures` the workspace's ceiling. What is left of the day is an
/// estimate from the attachments agents uploaded: the count that decides is the api's own, of rows this process may not
/// read. It keeps a call from being spent on a picture that will certainly be refused.
pub async fn take_call_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    requester: Uuid,
    pictures: i64,
    daily_pictures: i64,
) -> Result<Result<(), IconRefused>, DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 8158))")
        .bind(format!("app-icon:{workspace_id}:{requester}"))
        .execute(&mut *conn)
        .await?;
    // A day of the person's runs that called, and this run's own calls whenever they were.
    let calls: Vec<(Uuid, DateTime<Utc>)> = sqlx::query_as(
        "SELECT r.id, one.at::timestamptz \
           FROM agent_run r \
           JOIN message t ON t.workspace_id = r.workspace_id AND t.id = r.trigger_message_id \
          CROSS JOIN LATERAL jsonb_array_elements_text(r.input -> 'app_icon_calls') AS one(at) \
          WHERE r.workspace_id = $1 AND t.author_member_id = $2 \
            AND r.created_at > now() - interval '2 days' \
            AND jsonb_typeof(r.input -> 'app_icon_calls') = 'array'",
    )
    .bind(workspace_id)
    .bind(requester)
    .fetch_all(&mut *conn)
    .await?;
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut *conn)
        .await?;
    let within = |seconds: i64| {
        let since = now - chrono::Duration::seconds(seconds);
        calls.iter().filter(|(_, at)| *at > since).count() as i64
    };
    if calls.iter().filter(|(run, _)| *run == run_id).count() as i64 >= CALLS_PER_REQUEST {
        return Ok(Err(IconRefused::Spent));
    }
    if within(24 * 60 * 60) >= DAY_MAX {
        return Ok(Err(IconRefused::Day));
    }
    if within(WINDOW_SECS) >= WINDOW_MAX {
        return Ok(Err(IconRefused::Window));
    }
    let drawn: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM attachment a \
           JOIN member m ON m.workspace_id = a.workspace_id AND m.id = a.uploader_member_id \
          WHERE a.workspace_id = $1 AND m.kind = 'agent' AND a.created_at > now() - interval '24 hours'",
    )
    .bind(workspace_id)
    .fetch_one(&mut *conn)
    .await?;
    if drawn + pictures > daily_pictures {
        return Ok(Err(IconRefused::Pictures));
    }
    sqlx::query(
        "UPDATE agent_run \
            SET input = COALESCE(input, '{}'::jsonb) || jsonb_build_object('app_icon_calls', \
                  COALESCE(input -> 'app_icon_calls', '[]'::jsonb) || to_jsonb(clock_timestamp()::text)) \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(run_id)
    .execute(&mut *conn)
    .await?;
    Ok(Ok(()))
}

/// Take back the call [`take_call_in_tx`] just wrote, in the same transaction, because Hermes is not going to be called
/// after all.
pub async fn give_call_back_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE agent_run SET input = jsonb_set(input, '{app_icon_calls}', (input -> 'app_icon_calls') - -1) \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(run_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}
