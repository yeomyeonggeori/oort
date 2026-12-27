//! Voice huddle lifecycle and LiveKit grants (ADR-0122 / HD-1).
//!
//! PostgreSQL is the lifecycle source of truth. Every start/join/leave mutation,
//! its audit row, and its broadcast outbox row share one tenant transaction.
//! This module never contacts LiveKit or Centrifugo: the API's isolated token
//! issuer constructs the grant, and the existing relay is the sole durable
//! broadcast publisher.

use std::collections::HashSet;

use chrono::{DateTime, SecondsFormat, Utc};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{with_tenant_tx_prelude, DbError, PgConnection, PgPool};
use momo_outbox::{emit_outbox, emit_outbox_batch, OutboxKind};
use momo_settings::try_share_membership_state;
use momo_wire::payload::BroadcastPayload;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::cent_channel;
use crate::dm_door::{dm_unavailable_in_tx, DmWriter};
use crate::interaction::{emit_message_edited_in_tx, EditedFrameRefs};
use crate::message::{send_line_or_skip_in_tx, MessageType, NewMessage};
use crate::read_state::read_state_channel;

/// `props.kind` of a huddle's record message (ADR-0122 증보 D-H5).
pub const HUDDLE_RECORD_KIND: &str = "huddle";
/// `props.v` of the record message. A change of meaning raises it (D-H5).
pub const HUDDLE_RECORD_VERSION: i64 = 1;
/// `props.participant_ids` keeps at most this many members (D-H5); `participant_count` is the
/// full count.
pub const HUDDLE_RECORD_PARTICIPANT_IDS_MAX: i64 = 50;
/// The body an older client draws as a plain system line while the huddle is live (D-H5).
const HUDDLE_RECORD_LIVE_BODY: &str = "허들을 시작했습니다";

/// ADR-0122 증보 2026-11-30 D-H14 (#6235 ③): the most open participant rows one
/// huddle admits (본문 D3's N≤15). Judged by [`join_huddle`] before it writes
/// anything, so a refused join leaves no participant row and gets no grant.
pub const HUDDLE_PARTICIPANT_LIMIT: i64 = 15;

/// ADR-0122 증보 2026-11-30 D-H11 2 (#6235 ④): may this LiveKit URL be used?
///
/// `wss://` and `https://` always. Plaintext `ws://` and `http://` only
/// when the host is a loopback or private-range IP literal, or a single DNS
/// label (a compose service name such as `livekit`). Judged on the text
/// alone — no DNS lookup — and fail-closed: an authority carrying userinfo, a
/// backslash, a percent escape or anything outside printable ASCII, a dotted
/// name, a label that does not start with a letter (so a numeric IPv4 such as
/// `http://134744072` cannot pass as a name), or any other IP is refused. What
/// passes here leaves no room for a URL parser to read a different host.
pub fn livekit_url_transport_allowed(url: &str) -> bool {
    let Some((scheme, rest)) = url.trim().split_once("://") else {
        return false;
    };
    if scheme.eq_ignore_ascii_case("wss") || scheme.eq_ignore_ascii_case("https") {
        return true;
    }
    if !(scheme.eq_ignore_ascii_case("ws") || scheme.eq_ignore_ascii_case("http")) {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty()
        || authority.contains(['@', '\\', '%'])
        || !authority.chars().all(|c| c.is_ascii_graphic())
    {
        return false;
    }
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let Some((inside, after)) = bracketed.split_once(']') else {
            return false;
        };
        let port = match after {
            "" => None,
            other => match other.strip_prefix(':') {
                Some(port) => Some(port),
                None => return false,
            },
        };
        let Ok(ip) = inside.parse::<std::net::Ipv6Addr>() else {
            return false;
        };
        if !(ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00) {
            return false;
        }
        (None, port)
    } else {
        match authority.split_once(':') {
            Some((host, port)) => (Some(host), Some(port)),
            None => (Some(authority), None),
        }
    };
    if let Some(port) = port {
        if port.is_empty() || port.parse::<u16>().is_err() {
            return false;
        }
    }
    let Some(host) = host else {
        return true;
    };
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        return ip.is_loopback() || ip.is_private();
    }
    let bytes = host.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes[0].is_ascii_alphabetic()
        && bytes[bytes.len() - 1] != b'-'
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HuddleActor {
    pub member_id: Uuid,
    pub via_token_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HuddleParticipant {
    pub member_id: Uuid,
    pub display_name: String,
    pub joined_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Huddle {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub started_by: Uuid,
    pub started_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<i64>,
    pub participants: Vec<HuddleParticipant>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartHuddleOutcome {
    pub huddle: Huddle,
    pub created: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JoinHuddleOutcome<T> {
    pub huddle: Huddle,
    pub grant: T,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaveHuddleOutcome {
    pub huddle: Huddle,
    pub ended: bool,
    /// Set when the huddle ended yet its non-deleted record message could not be
    /// updated in place (unexpected 0-row update or missed edit frame). The huddle
    /// still ends so the channel is never wedged; callers log this operationally.
    pub unclosed_record_message_id: Option<Uuid>,
}

#[derive(Debug, thiserror::Error)]
pub enum HuddleError {
    #[error(transparent)]
    Db(#[from] DbError),
    #[error("active channel membership required")]
    ActiveChannelMembershipRequired,
    #[error("active huddle changed concurrently — retry")]
    ActiveHuddleChanged,
    #[error("huddle has ended")]
    HuddleEnded,
    #[error("recording consent is required before joining this recorded huddle")]
    RecordingConsentRequired,
    #[error("member is not in this huddle")]
    MemberNotPresent,
    #[error("huddle is full")]
    HuddleFull,
    #[error("huddle response encoding failed")]
    ResponseEncoding,
    #[error("LiveKit grant encoding failed")]
    GrantEncoding,
    /// The workspace's membership lock could not be shared without waiting: a membership
    /// change (suspend, reinstate, remove, leave, a role change) holds it or is next for it.
    /// Nothing was read or written; the change may be retried.
    #[error("a membership change is in progress — retry")]
    MembershipBusy,
    /// ADR-0241 D6 (#8175): the conversation takes nothing new, a call no more than a line. Whoever is in a running huddle
    /// stays in it and may come back into it.
    #[error("nothing new can be said in this conversation right now")]
    DmUnavailable,
}

impl From<sqlx::Error> for HuddleError {
    fn from(error: sqlx::Error) -> Self {
        HuddleError::Db(DbError::from(error))
    }
}

pub(crate) type HuddleFuture<'a, T> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<T, HuddleError>> + Send + 'a>>;

pub(crate) async fn tenant_tx<T, F>(
    pool: &PgPool,
    workspace_id: Uuid,
    body: F,
) -> Result<T, HuddleError>
where
    T: Send,
    F: for<'c> FnOnce(&'c mut PgConnection) -> HuddleFuture<'c, T> + Send,
{
    with_tenant_tx_prelude(
        pool,
        workspace_id,
        |_conn| Box::pin(async { Ok(()) }),
        |_conn| Box::pin(async { Ok(()) }),
        body,
    )
    .await
}

/// [`tenant_tx`] for a huddle change that addresses the channel's people: the start, a join,
/// a leave and the sweep's settlement.
///
/// Its first statement shares the workspace's membership lock without waiting
/// ([`momo_settings::try_share_membership_state`]) — the lock every change of who is in the
/// workspace (suspend, reinstate, remove, self-leave, role changes) takes exclusively first.
/// A suspension therefore commits wholly before the change (whose audience read then skips
/// the suspended member) or wholly after it, never between the audience read and the commit.
/// Taken ahead of every row lock, so it adds no row-lock order. Not granted at once →
/// [`HuddleError::MembershipBusy`], with nothing read or written.
pub(crate) async fn membership_ordered_tenant_tx<T, F>(
    pool: &PgPool,
    workspace_id: Uuid,
    body: F,
) -> Result<T, HuddleError>
where
    T: Send,
    F: for<'c> FnOnce(&'c mut PgConnection) -> HuddleFuture<'c, T> + Send,
{
    with_tenant_tx_prelude(
        pool,
        workspace_id,
        move |conn| {
            Box::pin(async move {
                if try_share_membership_state(conn, workspace_id).await? {
                    Ok(())
                } else {
                    Err(HuddleError::MembershipBusy)
                }
            })
        },
        |_conn| Box::pin(async { Ok(()) }),
        body,
    )
    .await
}

pub async fn start_huddle(
    pool: &PgPool,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor: HuddleActor,
) -> Result<StartHuddleOutcome, HuddleError> {
    membership_ordered_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            require_channel_member(conn, workspace_id, channel_id, actor.member_id).await?;
            let audience = lock_channel_audience(conn, workspace_id, channel_id).await?;
            let inserted: Option<(Uuid, DateTime<Utc>)> = sqlx::query_as(
                "INSERT INTO huddle (workspace_id, channel_id, started_by) \
                 VALUES ($1, $2, $3) \
                 ON CONFLICT (channel_id) WHERE ended_at IS NULL DO NOTHING \
                 RETURNING id, started_at",
            )
            .bind(workspace_id)
            .bind(channel_id)
            .bind(actor.member_id)
            .fetch_optional(&mut *conn)
            .await?;
            let created = inserted.is_some();
            if let Some((huddle_id, started_at)) = inserted {
                open_record_message_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    huddle_id,
                    actor.member_id,
                    started_at,
                )
                .await?;
            }
            let huddle_id = match inserted {
                Some((id, _)) => id,
                None => sqlx::query_scalar(
                    "SELECT id FROM huddle WHERE channel_id = $1 AND ended_at IS NULL",
                )
                .bind(channel_id)
                .fetch_optional(&mut *conn)
                .await?
                .ok_or(HuddleError::ActiveHuddleChanged)?,
            };

            if created {
                emit_huddle_event(
                    conn,
                    workspace_id,
                    channel_id,
                    huddle_id,
                    "huddle_started",
                    &[],
                    &audience,
                )
                .await?;
                write_huddle_audit(
                    conn,
                    workspace_id,
                    actor,
                    "huddle.started",
                    "momo.huddle.started.v1",
                    channel_id,
                    huddle_id,
                    json!({}),
                )
                .await?;
            }
            Ok(StartHuddleOutcome {
                huddle: load_huddle(conn, huddle_id).await?,
                created,
            })
        })
    })
    .await
}

pub async fn join_huddle<T, F>(
    pool: &PgPool,
    workspace_id: Uuid,
    huddle_id: Uuid,
    actor: HuddleActor,
    issue_grant: F,
) -> Result<JoinHuddleOutcome<T>, HuddleError>
where
    T: Send,
    F: FnOnce(Uuid, Uuid, &str) -> Result<T, HuddleError> + Send + 'static,
{
    membership_ordered_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let scope =
                lock_huddle_for_member(conn, workspace_id, huddle_id, actor.member_id).await?;
            if scope.ended {
                return Err(HuddleError::HuddleEnded);
            }
            // D-H14 (#6235 ③): counted under the `FOR UPDATE OF h` lock
            // `lock_huddle_for_member` took, so concurrent joins of one huddle
            // are judged one after another. A member who already holds an
            // open row is being re-issued a grant, not taking a seat.
            let (open_rows, already_present): (i64, bool) = sqlx::query_as(
                "SELECT count(*), COALESCE(bool_or(member_id = $2), false) \
                   FROM huddle_participant WHERE huddle_id = $1 AND left_at IS NULL",
            )
            .bind(huddle_id)
            .bind(actor.member_id)
            .fetch_one(&mut *conn)
            .await?;
            // ADR-0241 D6 (#8175): before the question of the recording, which only somebody who may come in is asked.
            if !already_present
                && dm_unavailable_in_tx(conn, workspace_id, scope.channel_id, DmWriter::Person)
                    .await?
            {
                return Err(HuddleError::DmUnavailable);
            }
            let recording_active: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM huddle_recording \
                  WHERE huddle_id = $1 AND status IN ('requested','recording'))",
            )
            .bind(huddle_id)
            .fetch_one(&mut *conn)
            .await?;
            if recording_active {
                let consented: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM huddle_recording_consent \
                      WHERE huddle_id = $1 AND member_id = $2)",
                )
                .bind(huddle_id)
                .bind(actor.member_id)
                .fetch_one(&mut *conn)
                .await?;
                if !consented {
                    return Err(HuddleError::RecordingConsentRequired);
                }
            }
            if !already_present && open_rows >= HUDDLE_PARTICIPANT_LIMIT {
                return Err(HuddleError::HuddleFull);
            }

            let inserted: Option<i64> = sqlx::query_scalar(
                "INSERT INTO huddle_participant (workspace_id, huddle_id, member_id) \
                 VALUES ($1, $2, $3) \
                 ON CONFLICT (huddle_id, member_id) WHERE left_at IS NULL DO NOTHING \
                 RETURNING floor(extract(epoch from joined_at) * 1000)::bigint",
            )
            .bind(workspace_id)
            .bind(huddle_id)
            .bind(actor.member_id)
            .fetch_optional(&mut *conn)
            .await?;
            if inserted.is_some() {
                let audience = lock_channel_audience(conn, workspace_id, scope.channel_id).await?;
                let participant_ids = active_participant_ids(conn, huddle_id).await?;
                emit_huddle_event(
                    conn,
                    workspace_id,
                    scope.channel_id,
                    huddle_id,
                    "huddle_participants_changed",
                    &participant_ids,
                    &audience,
                )
                .await?;
            }
            write_huddle_audit(
                conn,
                workspace_id,
                actor,
                "huddle.joined",
                "momo.huddle.joined.v1",
                scope.channel_id,
                huddle_id,
                json!({"participant_created": inserted.is_some()}),
            )
            .await?;
            let grant = issue_grant(huddle_id, actor.member_id, &scope.display_name)?;
            Ok(JoinHuddleOutcome {
                huddle: load_huddle(conn, huddle_id).await?,
                grant,
            })
        })
    })
    .await
}

pub async fn leave_huddle(
    pool: &PgPool,
    workspace_id: Uuid,
    huddle_id: Uuid,
    actor: HuddleActor,
    refs_policy: EditedFrameRefs,
) -> Result<LeaveHuddleOutcome, HuddleError> {
    membership_ordered_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let scope =
                lock_huddle_for_member(conn, workspace_id, huddle_id, actor.member_id).await?;
            if scope.ended {
                return Ok(LeaveHuddleOutcome {
                    huddle: load_huddle(conn, huddle_id).await?,
                    ended: true,
                    unclosed_record_message_id: None,
                });
            }
            let left: Option<i64> = sqlx::query_scalar(
                "UPDATE huddle_participant SET left_at = now() \
                  WHERE huddle_id = $1 AND member_id = $2 AND left_at IS NULL \
                  RETURNING floor(extract(epoch from joined_at) * 1000)::bigint",
            )
            .bind(huddle_id)
            .bind(actor.member_id)
            .fetch_optional(&mut *conn)
            .await?;
            if left.is_none() {
                return Err(HuddleError::MemberNotPresent);
            }

            let settled = settle_departures_in_tx(
                conn,
                workspace_id,
                scope.channel_id,
                huddle_id,
                refs_policy,
            )
            .await?;
            write_huddle_audit(
                conn,
                workspace_id,
                actor,
                "huddle.left",
                "momo.huddle.left.v1",
                scope.channel_id,
                huddle_id,
                huddle_left_audit_detail(settled.ended, settled.unclosed_record_message_id),
            )
            .await?;
            Ok(LeaveHuddleOutcome {
                huddle: load_huddle(conn, huddle_id).await?,
                ended: settled.ended,
                unclosed_record_message_id: settled.unclosed_record_message_id,
            })
        })
    })
    .await
}

pub async fn active_huddle(
    pool: &PgPool,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<Option<Huddle>, HuddleError> {
    tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            require_channel_member(conn, workspace_id, channel_id, member_id).await?;
            let huddle_id: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM huddle WHERE channel_id = $1 AND ended_at IS NULL",
            )
            .bind(channel_id)
            .fetch_optional(&mut *conn)
            .await?;
            match huddle_id {
                Some(id) => Ok(Some(load_huddle(conn, id).await?)),
                None => Ok(None),
            }
        })
    })
    .await
}

async fn require_channel_member(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<(), HuddleError> {
    let allowed: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM channel c \
           JOIN membership ms ON ms.channel_id = c.id \
             AND ms.member_id = $3 AND ms.left_at IS NULL \
           JOIN member m ON m.id = ms.member_id \
             AND m.workspace_id = c.workspace_id \
             AND m.status = 'active' AND m.deleted_at IS NULL \
          WHERE c.id = $2 AND c.workspace_id = $1 AND c.archived_at IS NULL)",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await?;
    if allowed {
        Ok(())
    } else {
        Err(HuddleError::ActiveChannelMembershipRequired)
    }
}

struct HuddleScope {
    channel_id: Uuid,
    display_name: String,
    ended: bool,
}

async fn lock_huddle_for_member(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    huddle_id: Uuid,
    member_id: Uuid,
) -> Result<HuddleScope, HuddleError> {
    let row = sqlx::query(
        "SELECT h.channel_id, m.display_name, h.ended_at IS NOT NULL AS ended \
           FROM huddle h \
           JOIN membership ms ON ms.channel_id = h.channel_id \
             AND ms.member_id = $3 AND ms.left_at IS NULL \
           JOIN member m ON m.id = ms.member_id \
             AND m.workspace_id = h.workspace_id \
             AND m.status = 'active' AND m.deleted_at IS NULL \
          WHERE h.id = $2 AND h.workspace_id = $1 \
          FOR UPDATE OF h",
    )
    .bind(workspace_id)
    .bind(huddle_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Err(HuddleError::ActiveChannelMembershipRequired);
    };
    Ok(HuddleScope {
        channel_id: row.try_get("channel_id")?,
        display_name: row.try_get("display_name")?,
        ended: row.try_get("ended")?,
    })
}

/// What [`settle_departures_in_tx`] did for the huddle and its record message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DepartureSettlement {
    pub(crate) ended: bool,
    /// Non-`None` when the huddle ended yet its non-deleted record message could not
    /// be updated in place (unexpected 0-row update or missed edit frame). The huddle
    /// still ends so the channel is never wedged; callers surface this in audit/logs/stats.
    pub(crate) unclosed_record_message_id: Option<Uuid>,
}

/// The end path every departure takes, after its `left_at` rows are written.
///
/// Shared by a person's leave ([`leave_huddle`]) and the ghost sweep
/// ([`crate::huddle_sweep`], #2758 / ADR-0122 증보 D-H4), so a huddle whose last
/// participant crashed ends exactly the way one whose last participant pressed
/// 나가기 does: `ended_at`, the recording stop + transcription job, and one
/// `huddle_ended` (or `huddle_participants_changed`) outbox row — all in the
/// caller's tenant transaction.
pub(crate) async fn settle_departures_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    huddle_id: Uuid,
    refs_policy: EditedFrameRefs,
) -> Result<DepartureSettlement, HuddleError> {
    let audience = lock_channel_audience(conn, workspace_id, channel_id).await?;
    let participant_ids = active_participant_ids(conn, huddle_id).await?;
    let ended = participant_ids.is_empty();
    let unclosed_record_message_id = if ended {
        sqlx::query("UPDATE huddle SET ended_at = now() WHERE id = $1 AND ended_at IS NULL")
            .bind(huddle_id)
            .execute(&mut *conn)
            .await?;
        enqueue_transcription_if_recording_ended(conn, workspace_id, huddle_id, channel_id).await?;
        close_record_message_in_tx(conn, workspace_id, huddle_id, refs_policy).await?
    } else {
        None
    };
    emit_huddle_event(
        conn,
        workspace_id,
        channel_id,
        huddle_id,
        if ended {
            "huddle_ended"
        } else {
            "huddle_participants_changed"
        },
        &participant_ids,
        &audience,
    )
    .await?;
    Ok(DepartureSettlement {
        ended,
        unclosed_record_message_id,
    })
}

pub(crate) async fn active_participant_ids(
    conn: &mut PgConnection,
    huddle_id: Uuid,
) -> Result<Vec<Uuid>, HuddleError> {
    Ok(sqlx::query_scalar(
        "SELECT member_id FROM huddle_participant \
          WHERE huddle_id = $1 AND left_at IS NULL ORDER BY joined_at",
    )
    .bind(huddle_id)
    .fetch_all(&mut *conn)
    .await?)
}

async fn load_huddle(conn: &mut PgConnection, huddle_id: Uuid) -> Result<Huddle, HuddleError> {
    let row = sqlx::query(
        "SELECT id, workspace_id, channel_id, started_by, \
                floor(extract(epoch from started_at) * 1000)::bigint AS started_at_ms, \
                CASE WHEN ended_at IS NULL THEN NULL \
                     ELSE floor(extract(epoch from ended_at) * 1000)::bigint END AS ended_at_ms \
           FROM huddle WHERE id = $1",
    )
    .bind(huddle_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(HuddleError::ResponseEncoding)?;
    let participants = sqlx::query(
        "SELECT hp.member_id, m.display_name, \
                floor(extract(epoch from hp.joined_at) * 1000)::bigint AS joined_at_ms \
           FROM huddle_participant hp \
           JOIN member m ON m.id = hp.member_id \
          WHERE hp.huddle_id = $1 AND hp.left_at IS NULL \
          ORDER BY hp.joined_at",
    )
    .bind(huddle_id)
    .fetch_all(&mut *conn)
    .await?
    .into_iter()
    .map(|row| {
        Ok(HuddleParticipant {
            member_id: row.try_get("member_id")?,
            display_name: row.try_get("display_name")?,
            joined_at_ms: row.try_get("joined_at_ms")?,
        })
    })
    .collect::<Result<Vec<_>, HuddleError>>()?;
    Ok(Huddle {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        channel_id: row.try_get("channel_id")?,
        started_by: row.try_get("started_by")?,
        started_at_ms: row.try_get("started_at_ms")?,
        ended_at_ms: row.try_get("ended_at_ms")?,
        participants,
    })
}

/// The huddle's record message, written by the start transaction (ADR-0122 증보 D-H5).
///
/// The raw send spine: `channel_seq` bump + `message` INSERT + `message.new` outbox row on the
/// caller's connection, then the huddle row points at it — all in the start transaction, so a
/// failure anywhere in it leaves neither the message nor its outbox row. Only the transaction that
/// created the huddle calls this, which is what keeps a retried or concurrent start at one message;
/// the `client_msg_id` derived from the huddle id is the database's second guard.
async fn open_record_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    huddle_id: Uuid,
    started_by: Uuid,
    started_at: DateTime<Utc>,
) -> Result<(), HuddleError> {
    let props = json!({
        "kind": HUDDLE_RECORD_KIND,
        "v": HUDDLE_RECORD_VERSION,
        "huddle_id": huddle_id,
        "state": "live",
        "started_by": started_by,
        "started_at": started_at.to_rfc3339_opts(SecondsFormat::Millis, true),
        "ended_at": Value::Null,
        "duration_s": Value::Null,
        "participant_count": 1,
        "participant_ids": [started_by],
    });
    // ADR-0241 D6 (#8175): a person starts it, and where nothing new is taken the huddle is not made either: the error undoes
    // the row written above.
    let sent = send_line_or_skip_in_tx(
        &mut *conn,
        workspace_id,
        NewMessage {
            channel_id,
            author_member_id: started_by,
            message_type: MessageType::System,
            body: Some(HUDDLE_RECORD_LIVE_BODY.to_string()),
            props,
            root_id: None,
            reply_to_id: None,
            client_msg_id: Some(Uuid::new_v5(&huddle_id, b"huddle_record")),
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
        DmWriter::Person,
    )
    .await?
    .ok_or(HuddleError::DmUnavailable)?;
    sqlx::query("UPDATE huddle SET record_message_id = $2 WHERE id = $1")
        .bind(huddle_id)
        .bind(sent.message.id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Outcome of closing a huddle's record message on end (#6436).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RecordCloseOutcome {
    /// Updated in place and `message.edited` was emitted.
    Closed,
    /// Deleted by a member; skipped cleanly without warning or `message.edited`.
    SkippedDeleted,
    /// Unexpected 0-row update (or missed edit frame) on a non-deleted record message:
    /// the huddle still ends so the channel cannot be wedged open, and callers record
    /// the unclosed message id in audit/logs/metrics.
    Unclosed(Uuid),
}

impl RecordCloseOutcome {
    fn unclosed_id(self) -> Option<Uuid> {
        match self {
            RecordCloseOutcome::Closed | RecordCloseOutcome::SkippedDeleted => None,
            RecordCloseOutcome::Unclosed(id) => Some(id),
        }
    }
}

fn huddle_left_audit_detail(ended: bool, unclosed_record_message_id: Option<Uuid>) -> Value {
    match unclosed_record_message_id {
        Some(record_id) => json!({
            "ended": ended,
            "record_message_unclosed": true,
            "record_message_id": record_id.to_string().to_uppercase(),
        }),
        None => json!({"ended": ended}),
    }
}

/// Turn the record message into the ended line, in the end transaction (ADR-0122 증보 D-H5).
///
/// The same message, never a new one: `props` gains `state='ended'`, `ended_at`, `duration_s`,
/// the final `participant_count` and `participant_ids` (everyone who ever joined, in first-join
/// order, at most [`HUDDLE_RECORD_PARTICIPANT_IDS_MAX`]); `body` becomes the older clients' line.
/// `state` and `edited_at` are left alone — nobody edited it — and the frame is the existing
/// `message.edited`. A huddle with no record (started before migration 196) and a record somebody
/// deleted are left as they are. An unexpected 0-row miss on a non-deleted record returns its id
/// instead of rolling back the end transaction, so a mismatched record can never wedge a channel
/// open (#6436).
async fn close_record_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    huddle_id: Uuid,
    refs_policy: EditedFrameRefs,
) -> Result<Option<Uuid>, HuddleError> {
    let row = sqlx::query(
        "SELECT record_message_id, ended_at, \
                floor(extract(epoch from (ended_at - started_at)))::bigint AS duration_s \
           FROM huddle WHERE id = $1 AND ended_at IS NOT NULL",
    )
    .bind(huddle_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let Some(message_id) = row.try_get::<Option<Uuid>, _>("record_message_id")? else {
        return Ok(None);
    };
    let ended_at: DateTime<Utc> = row.try_get("ended_at")?;
    let duration_s: i64 = row.try_get::<i64, _>("duration_s")?.max(0);
    let participants: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT member_id, count(*) OVER () AS total \
           FROM (SELECT member_id, min(joined_at) AS first_joined_at \
                   FROM huddle_participant WHERE huddle_id = $1 GROUP BY member_id) p \
          ORDER BY first_joined_at, member_id \
          LIMIT $2",
    )
    .bind(huddle_id)
    .bind(HUDDLE_RECORD_PARTICIPANT_IDS_MAX)
    .fetch_all(&mut *conn)
    .await?;
    let participant_count = participants.first().map_or(0, |(_, total)| *total);
    let participant_ids: Vec<Uuid> = participants.into_iter().map(|(id, _)| id).collect();
    let patch = json!({
        "state": "ended",
        "ended_at": ended_at.to_rfc3339_opts(SecondsFormat::Millis, true),
        "duration_s": duration_s,
        "participant_count": participant_count,
        "participant_ids": participant_ids,
    });
    // The record is the server's message, not the caller's read: whoever ends the huddle, the
    // channel's line ends with it. Both per-request read boundaries — the human history floor
    // (ADR-0177 증보 D17, `app.requester_member_id`) and the agent DM read boundary (ADR-0217,
    // `app.agent_member_id`) — are set aside only around these statements; the tenant scope stays,
    // and the rest of the transaction reads as the caller again.
    let (saved_requester, saved_agent): (Option<String>, Option<String>) = sqlx::query_as(
        "SELECT current_setting('app.requester_member_id', true), \
                current_setting('app.agent_member_id', true)",
    )
    .fetch_one(&mut *conn)
    .await?;
    sqlx::query(
        "SELECT set_config('app.requester_member_id', '', true), \
                set_config('app.agent_member_id', '', true)",
    )
    .execute(&mut *conn)
    .await?;
    let closed = write_ended_record_in_tx(
        &mut *conn,
        workspace_id,
        message_id,
        &patch,
        ended_record_body(duration_s),
        refs_policy,
    )
    .await;
    let restored = sqlx::query(
        "SELECT set_config('app.requester_member_id', $1, true), \
                set_config('app.agent_member_id', $2, true)",
    )
    .bind(saved_requester.unwrap_or_default())
    .bind(saved_agent.unwrap_or_default())
    .execute(&mut *conn)
    .await;
    let outcome = closed?;
    restored?;
    Ok(outcome.unclosed_id())
}

/// The ended-line write and its `message.edited` row, run by [`close_record_message_in_tx`] with
/// the caller's read boundaries set aside. A record somebody deleted is skipped cleanly; any other
/// 0-row miss returns [`RecordCloseOutcome::Unclosed`] so the huddle still ends instead of wedging
/// the channel open (#6436).
async fn write_ended_record_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    patch: &Value,
    body: String,
    refs_policy: EditedFrameRefs,
) -> Result<RecordCloseOutcome, HuddleError> {
    let updated = sqlx::query(
        "UPDATE message SET props = props || $3, body = $4 \
          WHERE id = $2 AND workspace_id = $1 AND type = 'system' \
            AND props ->> 'kind' = 'huddle' \
            AND state <> 'deleted' AND deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(message_id)
    .bind(patch)
    .bind(body)
    .execute(&mut *conn)
    .await?;
    if updated.rows_affected() == 1 {
        if emit_message_edited_in_tx(&mut *conn, workspace_id, message_id, refs_policy).await? {
            return Ok(RecordCloseOutcome::Closed);
        }
        return Ok(RecordCloseOutcome::Unclosed(message_id));
    }
    let deleted: Option<bool> = sqlx::query_scalar(
        "SELECT state = 'deleted' OR deleted_at IS NOT NULL FROM message \
          WHERE id = $2 AND workspace_id = $1",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await?;
    if deleted == Some(true) {
        return Ok(RecordCloseOutcome::SkippedDeleted);
    }
    Ok(RecordCloseOutcome::Unclosed(message_id))
}

/// The ended line an older client draws (D-H5's 「허들 · 32분」): whole minutes, and a huddle shorter
/// than one minute says so instead of 「0분」.
fn ended_record_body(duration_s: i64) -> String {
    if duration_s < 60 {
        "허들 · 1분 미만".to_string()
    } else {
        format!("허들 · {}분", duration_s / 60)
    }
}

async fn enqueue_transcription_if_recording_ended(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    huddle_id: Uuid,
    channel_id: Uuid,
) -> Result<(), HuddleError> {
    sqlx::query(
        "WITH stopped AS ( \
           UPDATE huddle_recording SET status = 'stopped', stopped_at = now() \
            WHERE huddle_id = $2 AND status IN ('requested','recording') \
            RETURNING id, model) \
         INSERT INTO huddle_transcription_job \
           (workspace_id, huddle_id, recording_id, channel_id, model, status) \
         SELECT $1, $2, stopped.id, $3, stopped.model, 'queued' \
           FROM stopped ON CONFLICT (recording_id) DO NOTHING",
    )
    .bind(workspace_id)
    .bind(huddle_id)
    .bind(channel_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

async fn emit_huddle_event(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    huddle_id: Uuid,
    event_type: &str,
    participant_member_ids: &[Uuid],
    audience: &ChannelAudience,
) -> Result<(), HuddleError> {
    let timestamp_ms = Utc::now().timestamp_millis();
    let frame = |ids: Vec<String>| {
        json!({
            "type": event_type,
            "v": 1,
            "ts": timestamp_ms,
            "payload": {
                "huddle_id": huddle_id.to_string().to_uppercase(),
                "channel_id": channel_id.to_string().to_uppercase(),
                "participant_member_ids": ids,
            },
        })
    };
    let data = frame(
        participant_member_ids
            .iter()
            .map(|id| id.to_string().to_uppercase())
            .collect(),
    );
    let event_key = format!("huddle:{}", Uuid::new_v4().to_string().to_uppercase());
    let envelope = BroadcastPayload {
        channel: cent_channel(workspace_id, channel_id),
        data,
        version: None,
        idempotency_key: Some(event_key.clone()),
    };
    let payload = serde_json::to_value(envelope).map_err(|_| HuddleError::ResponseEncoding)?;
    emit_outbox(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &payload,
        Some(channel_id),
    )
    .await?;

    // ADR-0122 증보 D-H6 (#2763): the sidebar does not hold every channel's room open, so the
    // change also goes to the personal channel of each person who can read this channel — the
    // audience the caller read and locked in this transaction. The personal frame names only the
    // participants that channel's list can show (live, active, undeleted members of it); the room
    // frame above is unchanged. One statement for the rows, however many members.
    let personal_data = frame(
        participant_member_ids
            .iter()
            .filter(|id| audience.visible.contains(id))
            .map(|id| id.to_string().to_uppercase())
            .collect(),
    );
    let rows = audience
        .recipients
        .iter()
        .map(|&member_id| {
            let channel = read_state_channel(member_id);
            let envelope = BroadcastPayload {
                idempotency_key: Some(format!("{channel}:{event_key}")),
                channel,
                data: personal_data.clone(),
                version: None,
            };
            serde_json::to_value(envelope)
                .map(|payload| (payload, Some(channel_id)))
                .map_err(|_| HuddleError::ResponseEncoding)
        })
        .collect::<Result<Vec<_>, _>>()?;
    emit_outbox_batch(
        &mut *conn,
        workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &rows,
    )
    .await?;
    Ok(())
}

/// Who a huddle change reaches on a personal channel, and whose ids that frame may carry.
struct ChannelAudience {
    /// The channel's live, active, undeleted human members.
    recipients: Vec<Uuid>,
    /// The channel's live, active, undeleted members of any kind — the same rule the channel
    /// list's `active_huddle` counts by.
    visible: HashSet<Uuid>,
}

/// Read the channel's audience and hold its membership rows `FOR SHARE` until commit
/// (ADR-0122 증보 D-H6, #2763).
///
/// The share lock is what orders this transaction against a removal or a leave of the same
/// channel: both write the membership row, so either the removal commits first and this read
/// (taken again after the wait) no longer sees the member, or the removal waits for this
/// transaction and the member was still in the channel when the change committed.
///
/// Callers take it before their first write that checks a foreign key to `channel` (the huddle
/// row, the record message, a transcription job): a channel leave locks the membership row and
/// then the channel row, so taking the two the other way round here could wait in a cycle.
async fn lock_channel_audience(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<ChannelAudience, HuddleError> {
    let rows: Vec<(Uuid, bool)> = sqlx::query_as(
        "SELECT ms.member_id, m.kind = 'human' \
           FROM membership ms \
           JOIN member m ON m.id = ms.member_id AND m.workspace_id = ms.workspace_id \
          WHERE ms.workspace_id = $1 AND ms.channel_id = $2 AND ms.left_at IS NULL \
            AND m.status = 'active' AND m.deleted_at IS NULL \
          ORDER BY ms.member_id \
          FOR SHARE OF ms",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(ChannelAudience {
        recipients: rows
            .iter()
            .filter(|(_, human)| *human)
            .map(|(id, _)| *id)
            .collect(),
        visible: rows.into_iter().map(|(id, _)| id).collect(),
    })
}

#[allow(clippy::too_many_arguments)]
async fn write_huddle_audit(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: HuddleActor,
    action: &str,
    schema: &str,
    channel_id: Uuid,
    huddle_id: Uuid,
    extra: Value,
) -> Result<(), HuddleError> {
    let mut detail = extra.as_object().cloned().unwrap_or_default();
    detail.insert(
        "channel_id".into(),
        Value::String(channel_id.to_string().to_uppercase()),
    );
    let mut entry = AuditEntry::new(workspace_id, action)
        .target("huddle", huddle_id)
        .via_token(actor.via_token_id)
        .with_schema(schema, Value::Object(detail));
    entry.actor_member_id = Some(actor.member_id);
    write_audit(conn, &entry).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// D-H11 2 (#6235 ④): the three plaintext shapes pass, every other
    /// plaintext host is refused, including the ones a URL parser would read
    /// as a different host than the text seems to name.
    #[test]
    fn plaintext_livekit_urls_pass_only_for_loopback_private_ip_or_a_service_name() {
        for allowed in [
            "wss://media.example.com",
            "HTTPS://media.example.com:443/rtc",
            "ws://127.0.0.1:7880",
            "ws://[::1]:7880",
            "http://10.1.2.3:7880",
            "ws://172.16.0.9",
            "ws://192.168.0.20:7880/",
            "ws://[fd00::5]:7880",
            "http://livekit:7880",
            "WS://localhost:7880",
        ] {
            assert!(livekit_url_transport_allowed(allowed), "{allowed}");
        }
        for refused in [
            "ws://media.example.com:7880",
            "http://livekit.invalid:7880",
            "ws://203.0.113.7:7880",
            "ws://[2001:db8::1]:7880",
            "ws://[::ffff:10.0.0.1]:7880",
            "ws://169.254.169.254",
            "ws://0.0.0.0:7880",
            "ws://100.64.0.1:7880",
            "http://134744072/",
            "http://0x7f000001/",
            "http://127.0.0.1@media.example.com/",
            "http://media.example.com\\@livekit:7880",
            "http://livekit\\media.example.com",
            "http://%6civekit:7880",
            "http://livekit.:7880",
            "http://livekit:port",
            "http://livekit:",
            "http://-livekit",
            "http://",
            "ftp://livekit",
            "livekit:7880",
        ] {
            assert!(!livekit_url_transport_allowed(refused), "{refused}");
        }
    }

    #[test]
    fn huddle_wire_uses_camel_case_and_omits_an_unset_end_time() {
        let huddle = Huddle {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            channel_id: Uuid::from_u128(3),
            started_by: Uuid::from_u128(4),
            started_at_ms: 5,
            ended_at_ms: None,
            participants: vec![],
        };
        let value = serde_json::to_value(huddle).expect("serialize huddle");
        assert_eq!(value["workspaceId"], json!(Uuid::from_u128(2)));
        assert_eq!(value["startedAtMs"], json!(5));
        assert!(value.get("endedAtMs").is_none());
        assert!(value.get("workspace_id").is_none());
    }

    #[test]
    fn huddle_event_has_no_centrifugo_version_and_keeps_swift_uuid_case() {
        let workspace = Uuid::parse_str("00000000-0000-7000-8000-000000000001").unwrap();
        let channel = Uuid::parse_str("00000000-0000-7000-8000-000000000abc").unwrap();
        let participant = Uuid::parse_str("00000000-0000-7000-8000-000000000def").unwrap();
        let data = json!({
            "huddle_id": channel.to_string().to_uppercase(),
            "participant_member_ids": [participant.to_string().to_uppercase()],
        });
        let envelope = BroadcastPayload {
            channel: cent_channel(workspace, channel),
            data,
            version: None,
            idempotency_key: Some("huddle:test".into()),
        };
        let value = serde_json::to_value(envelope).unwrap();
        assert!(value.get("version").is_none());
        assert_eq!(
            value["data"]["participant_member_ids"][0],
            json!("00000000-0000-7000-8000-000000000DEF")
        );
    }

    #[test]
    fn ended_record_body_uses_under_one_minute_below_60s_and_whole_minutes_from_60s() {
        for (duration_s, expected) in [
            (-1, "허들 · 1분 미만"),
            (0, "허들 · 1분 미만"),
            (59, "허들 · 1분 미만"),
            (60, "허들 · 1분"),
            (119, "허들 · 1분"),
            (120, "허들 · 2분"),
            (1965, "허들 · 32분"),
            (5700, "허들 · 95분"),
        ] {
            assert_eq!(
                ended_record_body(duration_s),
                expected,
                "duration_s={duration_s}"
            );
        }
    }

    #[test]
    fn record_close_outcome_only_reports_unclosed_records_and_stamps_leave_audit() {
        let record_id = Uuid::parse_str("00000000-0000-7000-8000-000000000abc").unwrap();
        assert_eq!(RecordCloseOutcome::Closed.unclosed_id(), None);
        assert_eq!(RecordCloseOutcome::SkippedDeleted.unclosed_id(), None);
        assert_eq!(
            RecordCloseOutcome::Unclosed(record_id).unclosed_id(),
            Some(record_id)
        );
        assert_eq!(huddle_left_audit_detail(true, None), json!({"ended": true}));
        assert_eq!(
            huddle_left_audit_detail(true, Some(record_id)),
            json!({
                "ended": true,
                "record_message_unclosed": true,
                "record_message_id": "00000000-0000-7000-8000-000000000ABC",
            })
        );
    }
}
