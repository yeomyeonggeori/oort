//! Resolve once before recording mentions. The ledger and router share the
//! decision, and always receive the original message.
use super::*;
use momo_messaging::called::{
    names_in_the_room_in_tx,
    room::{room_call, Seat},
};

pub(crate) async fn resolve_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
) -> Result<RoomCall, DbError> {
    let (ws, room, author) = (send.workspace_id, send.channel_id, send.author_member_id);
    let audience = load_dm_audience_in_tx(conn, room).await?;
    if audience.is_dm && audience.participants.iter().filter(|m| !m.is_agent).count() <= 2 {
        return Ok(RoomCall::Original);
    }

    let agents = load_mention_candidates_in_tx(conn, ws, room).await?;
    let ids: Vec<_> = agents.iter().map(|a| a.member_id).collect();
    let visible = momo_messaging::members_visible_to_viewer_in_tx(conn, ws, author, &ids).await?;
    let (here, elsewhere): (Vec<_>, Vec<_>) = agents
        .iter()
        .filter(|a| visible.contains(&a.member_id))
        .partition(|a| a.is_channel_member);
    if here.is_empty() {
        return Ok(RoomCall::Original);
    }
    let ids: Vec<_> = here.iter().map(|a| a.member_id).collect();
    // Same most recent non-null selection as the roster (ADR-0193 D28).
    let mut products = sqlx::query_as::<_,(Uuid,String)>(
        "SELECT DISTINCT ON (agent_member_id) agent_member_id, product FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND agent_member_id = ANY($2) AND product IS NOT NULL \
          ORDER BY agent_member_id, created_at DESC, id DESC"
    )
    .bind(ws)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?
    .into_iter()
    .collect::<std::collections::HashMap<_, _>>();
    let choice = momo_agent::dm_listen::chosen_speaker_in_tx(conn, ws, room).await?;
    let mut seats: Vec<_> = here
        .iter()
        .map(|agent| Seat {
            named: follow::names_of(agent),
            product: products.remove(&agent.member_id),
            chosen: choice == Some(agent.member_id),
            owned: agent.owner_member_id == Some(author),
        })
        .collect();
    let people = names_in_the_room_in_tx(conn, ws, room).await?;
    if !people.iter().any(|m| m.member_id == author && !m.is_agent) {
        return Ok(RoomCall::Original);
    }
    seats.extend(
        people
            .into_iter()
            .filter(|m| !m.is_agent)
            .map(|named| Seat {
                named,
                product: None,
                chosen: false,
                owned: false,
            }),
    );
    let elsewhere: Vec<_> = elsewhere.into_iter().map(follow::names_of).collect();
    let call = room_call(send.body, &seats, &elsewhere);
    let RoomCall::Name(id) = call else {
        return Ok(call);
    };
    let Some(agent) = here.into_iter().find(|a| a.member_id == id) else {
        return Ok(RoomCall::Blocked);
    };
    // The existing mention pass rechecks delivery and raises any confirmation card.
    if matches!(
        teammate_call_route_in_tx(conn, send, agent).await?,
        Some(TeammateRoute::Closed(_))
    ) || !matches!(
        message_gate_in_tx(conn, agent, send, Addressing::Mention).await?,
        DeliveryGate::Open { .. } | DeliveryGate::HostedChannelUnapproved
    ) {
        return Ok(RoomCall::Blocked);
    }
    Ok(call)
}
