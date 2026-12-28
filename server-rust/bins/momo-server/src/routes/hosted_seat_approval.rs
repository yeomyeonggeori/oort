//! Seating an outside agent, and what the seat says about its approval (ADR-0162 증보 20 SY2~SY4, #8092).
//!
//! An agent connected from outside works in a channel when it is a member there **and** its connection is
//! approved for that channel. `POST …/channels/{ch}/members` gives the first. When the person who seats it could
//! approve the in-place 「이 채널에서 쓰기」 card of its first call there, the seat is that yes and the same
//! transaction gives the second; the card then never stands. Everything that keeps an administrator from widening
//! a connection with one act (증보 17) stays in front of it, and where one of those holds the agent is seated as
//! it always was, unapproved.
//!
//! The other direction is the same sentence: an approval lasts as long as the seat it was for. Taking the agent
//! out of the channel takes the channel off its connection, so whoever seats it next is asked again.
//!
//! A person and a managed agent have no connection. Nothing is judged and nothing is locked for them.
//!
//! **Lock order**: the caller's `workspace_membership` → `channel` (`FOR SHARE`) → the connection
//! (`FOR UPDATE`) and its card slot → `member` → `membership`. The connection comes before the seat's row, as
//! everywhere in the hosted canon.

use momo_agent::in_place_grant::{
    lock_in_place_grant_slot_in_tx, pending_in_place_grant_in_tx, IN_PLACE_GRANT_STEPPED_OVER_CODE,
    SEAT_GRANT_AUDIT_VIA,
};
use momo_agent::{
    is_active_channel_member_in_tx, lock_approval_in_tx, LockedApproval, AUDIT_CHANNELS_GRANTED,
    AUDIT_CHANNELS_GRANTED_SCHEMA, AUDIT_CHANNELS_REVOKED, AUDIT_CHANNELS_REVOKED_SCHEMA,
};
use momo_auth::{
    active_workspace_role_for_update, grant_hosted_channels_in_tx, is_hosted_agent_in_tx,
    lock_live_hosted_connection_in_tx, withdraw_channel_approval_in_tx, LiveHostedConnection,
    QuickAddEffectiveReadTier, MAX_HOSTED_APPROVED_CHANNELS,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{sqlx, DbError, PgConnection};
use serde_json::json;
use uuid::Uuid;

use super::agent_runs::cancel_run_and_cleanup_in_tx;
use super::approvals::{approve_in_place_grant_by_seat, may_approve_in_place_grant_in_tx};
use super::hosted_agent_connections::said_read_tier_in_tx;
use super::hosted_team_quick_add::{
    channel_is_excluded_in_tx, share_widening_target_in_tx, TargetClassificationVerdict,
};
use super::invited_requests::waiting_calls_go_on_in_tx;
use super::shared::{agent_tenant_tx, once_more_if_deadlocked};
use crate::dto::HostedSeatApprovalDto;
use crate::AppState;

/// `audit_log.detail.via` of a withdrawal: the agent was taken out of the channel.
const ENDED_WITH_SEAT: &str = "channel_member_removed";
/// The same key when the agent is seated again by an act that approves nothing.
const ENDED_AT_NEXT_SEAT: &str = "seated_without_approval";

/// One agent's seat in one channel, and the person acting on it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Seat {
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
    pub actor_member_id: Uuid,
    pub via_token_id: Option<Uuid>,
}

/// A seat about to be given, with what its approval depends on besides the database.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Seating {
    pub seat: Seat,
    /// The agent is seated as a guest, so the channel has one.
    pub as_guest: bool,
    /// The caller holds a person's full app session.
    pub full_session: bool,
    /// This server delivers to outside agents and raises the card (증보 5 G5). With either switch off a seat
    /// approves nothing.
    pub door_open: bool,
    pub access_layer_enabled: bool,
}

/// Why a seat approved nothing (`hostedApproval.reason`) — a closed set, judged in this order, so somebody who
/// may not approve here is told that and nothing about the channel or the connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeatNotApproved {
    /// The door is closed on this server.
    DoorClosed,
    /// The caller could not approve the card here: not in the channel, or not a person's full session.
    ApproverNotEligible,
    /// No live, proved connection, or the agent is paused or archived, answers its owner alone, or works with one
    /// person's connected apps.
    ConnectionNotReady,
    /// A guest is in the channel, or it is confidential.
    ChannelNotEligible,
    /// The connection holds as many channels as one may.
    ChannelLimitReached,
    /// A card stands in the channel and could not be decided just now, or the agent was taken out before it was.
    CardWaiting,
}

impl SeatNotApproved {
    pub const ALL: [Self; 6] = [
        Self::DoorClosed,
        Self::ApproverNotEligible,
        Self::ConnectionNotReady,
        Self::ChannelNotEligible,
        Self::ChannelLimitReached,
        Self::CardWaiting,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DoorClosed => "hosted_delivery_disabled",
            Self::ApproverNotEligible => "approver_not_eligible",
            Self::ConnectionNotReady => "connection_not_ready",
            Self::ChannelNotEligible => "channel_not_eligible",
            Self::ChannelLimitReached => "channel_limit_reached",
            Self::CardWaiting => "approval_pending",
        }
    }
}

/// What the seat did about the agent's approval.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SeatApproval {
    /// Nothing the answer speaks of: a person, a managed agent, or an outside agent that is not the team's.
    Unsaid,
    /// The channel is approved for the agent's connection; `read_tier` is how far back it reads here now.
    Approved {
        read_tier: &'static str,
    },
    NotApproved(SeatNotApproved),
    /// The caller's yes stands, and a card in this channel waits for exactly that yes. The seat commits first;
    /// [`settle_waiting_card`] then decides the card.
    CardWaits {
        approval_id: Uuid,
        read_tier: &'static str,
    },
}

impl SeatApproval {
    pub(crate) fn dto(self) -> Option<HostedSeatApprovalDto> {
        let (read_tier, reason) = match self {
            Self::Unsaid => return None,
            Self::Approved { read_tier } => (Some(read_tier), None),
            Self::NotApproved(reason) => (None, Some(reason)),
            Self::CardWaits { .. } => (None, Some(SeatNotApproved::CardWaiting)),
        };
        Some(HostedSeatApprovalDto {
            approved: reason.is_none(),
            effective_read_tier: read_tier,
            reason: reason.map(SeatNotApproved::as_str),
        })
    }
}

/// What an outside agent's seat is judged against, locked.
pub(crate) struct HeldSeat {
    connection: Option<LiveHostedConnection>,
    /// A confirmed team agent. For anybody else's the seat approves nothing and the answer does not speak of it.
    team: bool,
    verdict: Result<(), SeatNotApproved>,
    was_seated: bool,
    waiting_card: Option<Uuid>,
}

/// Lock what the seat of an outside agent is judged against, and judge it, **before** its `membership` row is
/// written. `None` for a person or a managed agent. Writes nothing.
pub(crate) async fn hold_in_tx(
    conn: &mut PgConnection,
    seating: &Seating,
) -> Result<Option<HeldSeat>, DbError> {
    let Seat {
        workspace_id,
        channel_id,
        agent_member_id,
        actor_member_id,
        ..
    } = seating.seat;
    if !is_hosted_agent_in_tx(conn, workspace_id, agent_member_id).await? {
        return Ok(None);
    }
    active_workspace_role_for_update(conn, workspace_id, actor_member_id).await?;
    let excluded = channel_is_excluded_in_tx(conn, workspace_id, channel_id).await?;
    let connection = lock_live_hosted_connection_in_tx(conn, workspace_id, agent_member_id).await?;
    let waiting_card = match &connection {
        Some(connection) => {
            lock_in_place_grant_slot_in_tx(conn, connection.id).await?;
            pending_in_place_grant_in_tx(
                conn,
                workspace_id,
                agent_member_id,
                connection.id,
                channel_id,
            )
            .await?
        }
        None => None,
    };
    let target = share_widening_target_in_tx(conn, workspace_id, agent_member_id).await?;
    let was_seated = is_active_channel_member_in_tx(conn, channel_id, agent_member_id).await?;
    let approver = seating.full_session
        && may_approve_in_place_grant_in_tx(conn, workspace_id, channel_id, actor_member_id)
            .await?;

    let team = target.as_ref().is_some_and(|target| {
        target.verdict_for(actor_member_id) == TargetClassificationVerdict::ConfirmedTeam
    });
    let ready = team
        && target.is_some_and(|target| target.is_ready())
        && connection.as_ref().is_some_and(|it| it.answers);
    let has_room = connection.as_ref().is_some_and(|it| {
        it.approved_channel_ids.contains(&channel_id)
            || it.approved_channel_ids.len() < MAX_HOSTED_APPROVED_CHANNELS
    });
    let verdict = if !seating.door_open {
        Err(SeatNotApproved::DoorClosed)
    } else if !approver {
        Err(SeatNotApproved::ApproverNotEligible)
    } else if !ready {
        Err(SeatNotApproved::ConnectionNotReady)
    } else if excluded || seating.as_guest {
        Err(SeatNotApproved::ChannelNotEligible)
    } else if !has_room {
        Err(SeatNotApproved::ChannelLimitReached)
    } else {
        Ok(())
    };
    Ok(Some(HeldSeat {
        connection,
        team,
        verdict,
        was_seated,
        waiting_card,
    }))
}

/// Once the agent is seated: approve the channel for its connection, or see that this seat brings no approval
/// with it, and say which.
///
/// A card that waits here for this very yes is left for [`settle_waiting_card`], because approving the channel
/// first would leave the card nothing to approve. `past_card` = that was tried and the card is past approving.
pub(crate) async fn settle_in_tx(
    conn: &mut PgConnection,
    seating: &Seating,
    held: Option<HeldSeat>,
    past_card: bool,
) -> Result<SeatApproval, DbError> {
    let Some(held) = held else {
        return Ok(SeatApproval::Unsaid);
    };
    let seat = &seating.seat;
    let said = |approval| {
        if held.team {
            approval
        } else {
            SeatApproval::Unsaid
        }
    };
    let covered = held
        .connection
        .as_ref()
        .is_some_and(|it| it.approved_channel_ids.contains(&seat.channel_id));
    let connection = match (held.verdict, &held.connection) {
        (Ok(()), Some(connection)) => connection,
        // Approved already, for a seat that has not ended: nothing to give and nothing to take back.
        (Err(_), Some(connection)) if covered && held.was_seated => {
            let read_tier = read_tier_in_tx(conn, seating, connection).await?;
            return Ok(said(SeatApproval::Approved { read_tier }));
        }
        (verdict, connection) => {
            if let (true, Some(connection)) = (covered, connection) {
                withdraw_in_tx(conn, seat, connection.id, ENDED_AT_NEXT_SEAT).await?;
            }
            let reason = verdict.err().unwrap_or(SeatNotApproved::ConnectionNotReady);
            return Ok(said(SeatApproval::NotApproved(reason)));
        }
    };
    let read_tier = read_tier_in_tx(conn, seating, connection).await?;
    if let (Some(approval_id), false, false) = (held.waiting_card, covered, past_card) {
        return Ok(SeatApproval::CardWaits {
            approval_id,
            read_tier,
        });
    }
    let Some(approved) = grant_hosted_channels_in_tx(
        conn,
        seat.workspace_id,
        connection.id,
        seat.agent_member_id,
        &[seat.channel_id],
    )
    .await?
    else {
        return Ok(SeatApproval::NotApproved(
            SeatNotApproved::ConnectionNotReady,
        ));
    };
    // One yes, one row: seating an agent that is seated and approved already changes nothing.
    if !covered || !held.was_seated {
        write_audit(
            conn,
            &seat
                .audit(AUDIT_CHANNELS_GRANTED, connection.id)
                .with_schema(
                    AUDIT_CHANNELS_GRANTED_SCHEMA,
                    json!({
                        "connection_id": connection.id.to_string(),
                        "channel_id": seat.channel_id.to_string(),
                        "via": SEAT_GRANT_AUDIT_VIA,
                        "approved_count_before": connection.approved_channel_ids.len(),
                        "approved_count_after": approved.len(),
                        "effective_read_tier": read_tier,
                    }),
                ),
        )
        .await?;
    }
    Ok(SeatApproval::Approved { read_tier })
}

/// How far back the agent reads in this channel once it is approved there: the floor its reads are cut at, or
/// `none` when its connection cannot read conversation at all.
async fn read_tier_in_tx(
    conn: &mut PgConnection,
    seating: &Seating,
    connection: &LiveHostedConnection,
) -> Result<&'static str, DbError> {
    if !connection.reads_messages {
        return Ok(QuickAddEffectiveReadTier::None.as_str());
    }
    let tier = said_read_tier_in_tx(
        conn,
        seating.seat.workspace_id,
        seating.seat.agent_member_id,
        seating.seat.channel_id,
        seating.access_layer_enabled,
    )
    .await?;
    Ok(tier.as_str())
}

/// The seat has committed, and a card stood in the channel for this very yes: decide it as the person who seated
/// the agent. The call that waited goes on, and the approval is the card's own.
///
/// A card that is past approving is stepped over ([`step_over_card`]).
pub(crate) async fn settle_waiting_card(
    state: &AppState,
    seating: Seating,
    approval_id: Uuid,
    read_tier: &'static str,
) -> SeatApproval {
    let decided =
        approve_in_place_grant_by_seat(state, &seating.seat, approval_id, read_tier).await;
    let outcome = match decided {
        Ok(true) => return SeatApproval::Approved { read_tier },
        Ok(false) => step_over_card(state, seating, approval_id).await,
        Err(error) => Err(error),
    };
    outcome.unwrap_or_else(|error| {
        // The agent is seated and the card still stands, which is what a seat that approves nothing leaves.
        tracing::error!(
            %approval_id,
            %error,
            "an outside agent was seated, but the card waiting for it there could not be decided"
        );
        SeatApproval::NotApproved(SeatNotApproved::CardWaiting)
    })
}

/// The card is not to be approved as this seat's yes (it ended, its caller became a guest, it no longer names this
/// channel): give the approval as if there had been none, and close the card with the call that waited on it, since
/// nothing is left for it to ask.
///
/// An agent that was taken out meanwhile has no seat to approve. It stays out, and the card waits as it did.
async fn step_over_card(
    state: &AppState,
    seating: Seating,
    approval_id: Uuid,
) -> Result<SeatApproval, DbError> {
    let workspace_id = seating.seat.workspace_id;
    let message_refs_enabled = state.message_refs_enabled;
    let context_max_messages = state.mentions.context_max_messages;
    once_more_if_deadlocked(|| {
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // The card before the connection, the order of its own decision.
                let card = lock_approval_in_tx(conn, workspace_id, approval_id).await?;
                let held = hold_in_tx(conn, &seating).await?;
                if held.as_ref().is_some_and(|held| !held.was_seated) {
                    return Ok(SeatApproval::NotApproved(SeatNotApproved::CardWaiting));
                }
                let approval = settle_in_tx(conn, &seating, held, true).await?;
                if let (SeatApproval::Approved { .. }, Some(card)) = (approval, card) {
                    close_card_in_tx(conn, &card, message_refs_enabled, context_max_messages)
                        .await?;
                }
                Ok(approval)
            })
        })
    })
    .await
}

/// Only a card that still waits is closed: when somebody else's yes ended it, the call has gone out. The channel is
/// approved by now, so the calls that waited behind the one that ends go out (증보 22 WK6 ④, #8092).
async fn close_card_in_tx(
    conn: &mut PgConnection,
    card: &LockedApproval,
    message_refs_enabled: bool,
    context_max_messages: i64,
) -> Result<(), DbError> {
    if card.status != "pending" {
        return Ok(());
    }
    cancel_run_and_cleanup_in_tx(
        conn,
        card.workspace_id,
        card.channel_id,
        card.requested_by,
        card.run_id,
        &json!({
            "code": IN_PLACE_GRANT_STEPPED_OVER_CODE,
            "approval_id": card.id.to_string(),
        }),
        message_refs_enabled,
    )
    .await?;
    waiting_calls_go_on_in_tx(
        conn,
        card.workspace_id,
        card.id,
        card.channel_id,
        card.requested_by,
        context_max_messages,
    )
    .await
}

/// The agent's seat has just ended, and its approval for the channel ends with it. `connection` was locked before
/// the `membership` row was written ([`lock_live_hosted_connection_in_tx`]).
pub(crate) async fn end_with_seat_in_tx(
    conn: &mut PgConnection,
    seat: &Seat,
    connection: &LiveHostedConnection,
) -> Result<(), DbError> {
    withdraw_in_tx(conn, seat, connection.id, ENDED_WITH_SEAT).await
}

/// An act that seats members and approves nothing (an approved `channel.member.add`) is about to seat this one, and
/// its seat brings no approval with it.
pub(crate) async fn end_before_seat_in_tx(
    conn: &mut PgConnection,
    seat: &Seat,
) -> Result<(), DbError> {
    // Looked for before anything is locked: a person never has one, and an agent hardly ever.
    let found: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND status IN ('detected', 'active') \
            AND $3 = ANY(approved_channel_ids))",
    )
    .bind(seat.workspace_id)
    .bind(seat.agent_member_id)
    .bind(seat.channel_id)
    .fetch_one(&mut *conn)
    .await?;
    if !found {
        return Ok(());
    }
    let connection =
        lock_live_hosted_connection_in_tx(conn, seat.workspace_id, seat.agent_member_id).await?;
    match connection {
        Some(connection)
            if !is_active_channel_member_in_tx(conn, seat.channel_id, seat.agent_member_id)
                .await? =>
        {
            withdraw_in_tx(conn, seat, connection.id, ENDED_AT_NEXT_SEAT).await
        }
        _ => Ok(()),
    }
}

async fn withdraw_in_tx(
    conn: &mut PgConnection,
    seat: &Seat,
    connection_id: Uuid,
    via: &'static str,
) -> Result<(), DbError> {
    if !withdraw_channel_approval_in_tx(conn, seat.workspace_id, connection_id, seat.channel_id)
        .await?
    {
        return Ok(());
    }
    write_audit(
        conn,
        &seat
            .audit(AUDIT_CHANNELS_REVOKED, connection_id)
            .with_schema(
                AUDIT_CHANNELS_REVOKED_SCHEMA,
                json!({
                    "connection_id": connection_id.to_string(),
                    "channel_id": seat.channel_id.to_string(),
                    "via": via,
                }),
            ),
    )
    .await?;
    Ok(())
}

impl Seat {
    fn audit(&self, action: &'static str, connection_id: Uuid) -> AuditEntry {
        AuditEntry::new(self.workspace_id, action)
            .by(self.actor_member_id)
            .about(self.agent_member_id)
            .target("hosted_connection", connection_id)
            .via_token(self.via_token_id)
    }
}
