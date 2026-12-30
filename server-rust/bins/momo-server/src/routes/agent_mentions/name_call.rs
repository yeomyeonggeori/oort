//! Resolve once before the mention ledger is written. Never feed the router
//! a rewritten body: a hosted agent and the sender must see the same words.
use super::*;
use momo_messaging::called::{
    names_in_the_room_in_tx,
    room::{possible_opener, room_call, Seat},
};

pub(in crate::routes) async fn resolve_in_tx(
    conn: &mut PgConnection,
    send: &MentionSend<'_>,
) -> Result<RoomCall, DbError> {
    let (ws, room, author) = (send.workspace_id, send.channel_id, send.author_member_id);
    let audience = load_dm_audience_in_tx(conn, room).await?;
    if audience.is_dm && audience.participants.iter().filter(|m| !m.is_agent).count() <= 2 {
        return Ok(RoomCall::Original);
    }
    // Tags take precedence, including one that names nobody the sender can see.
    let without_names = room_call(send.body, &[]);
    if matches!(without_names, RoomCall::Tags(_)) {
        return Ok(without_names);
    }
    let mut agents = load_mention_candidates_in_tx(conn, ws, room).await?;
    agents.retain(|agent| agent.is_channel_member);
    let ids: Vec<_> = agents.iter().map(|a| a.member_id).collect();
    let visible = momo_messaging::members_visible_to_viewer_in_tx(conn, ws, author, &ids).await?;
    if visible.is_empty() {
        return Ok(without_names);
    }
    // Same most recent non-null selection as the roster (ADR-0193 D28).
    let products = sqlx::query_as::<_,(Uuid,String)>(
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
    let choice = if products.is_empty() {
        None
    } else {
        momo_agent::dm_listen::chosen_speaker_in_tx(conn, ws, room).await?
    };
    let mut seats = Vec::new();
    let possible = possible_opener(send.body);
    for agent in agents.iter().filter(|a| visible.contains(&a.member_id)) {
        // A confirmation is still a call. Leave it to the existing mention pass
        // to raise the card, and recheck every gate there before any delivery.
        let named = follow::names_of(agent);
        let product = products.get(&agent.member_id).cloned();
        let callable = possible(&named, product.as_deref())
            && !matches!(
                teammate_call_route_in_tx(conn, send, agent).await?,
                Some(TeammateRoute::Closed(_))
            )
            && matches!(
                message_gate_in_tx(conn, agent, send, Addressing::Mention).await?,
                DeliveryGate::Open { .. } | DeliveryGate::HostedChannelUnapproved
            );
        seats.push(Seat {
            named,
            product,
            chosen: choice == Some(agent.member_id),
            owned: agent.owner_member_id == Some(author),
            callable,
        });
    }
    let people = names_in_the_room_in_tx(conn, ws, room).await?;
    if !people.iter().any(|m| m.member_id == author && !m.is_agent) {
        return Ok(RoomCall::Blocked);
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
                callable: false,
            }),
    );
    Ok(room_call(send.body, &seats))
}
