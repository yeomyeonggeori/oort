//! Ending a leaver's open subscriptions (ADR-0221 D9 후속 서버-4, #5393) — the broker half of
//! [`momo_outbox::release`], which documents the order and the retry rule.

use momo_db::sqlx::{self, PgPool};
use uuid::Uuid;

/// Centrifugo's user id is the connection token's `sub`: the member id in upper case. The broker
/// compares it byte for byte and answers success for a user it does not know.
pub fn broker_user(member_id: Uuid) -> String {
    upper(member_id)
}

/// Every rail the subscribe proxy opens on the strength of being in the room (`ch:`, `typing:`,
/// `presence:`, and `agent:` per agent). A test reads `infra/centrifugo.json` and fails when a
/// room-shaped namespace is missing here.
pub fn room_rails(workspace_id: Uuid, channel_id: Uuid, agent_ids: &[Uuid]) -> Vec<String> {
    let room = format!("ws{}.{}", upper(workspace_id), upper(channel_id));
    let mut rails: Vec<String> = ["ch", "typing", "presence"]
        .iter()
        .map(|namespace| format!("{namespace}:{room}"))
        .collect();
    rails.extend(
        agent_ids
            .iter()
            .map(|agent| agent_rail(workspace_id, channel_id, *agent)),
    );
    rails
}

/// An agent's progress rail in one room.
pub(crate) fn agent_rail(workspace_id: Uuid, channel_id: Uuid, agent: Uuid) -> String {
    format!(
        "agent:ws{}.{}.{}",
        upper(workspace_id),
        upper(channel_id),
        upper(agent)
    )
}

pub(crate) fn upper(id: Uuid) -> String {
    id.to_string().to_uppercase()
}

/// Whether the member is back (added again before the release ran). Then their subscription is
/// theirs to keep.
pub async fn is_back(
    pool: &PgPool,
    workspace_id: Uuid,
    channel_id: Option<Uuid>,
    member_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM membership \
            WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 AND left_at IS NULL)",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_one(pool)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn ids() -> (Uuid, Uuid, Uuid) {
        (
            Uuid::parse_str("0198f2c1-7a00-7000-8000-00000000000a").unwrap(),
            Uuid::parse_str("0198f2c1-7a00-7000-8000-00000000000b").unwrap(),
            Uuid::parse_str("0198f2c1-7a00-7000-8000-00000000000c").unwrap(),
        )
    }

    /// The broker matches names byte for byte and says yes to a name nobody uses, so a drift from
    /// the publishers' spelling would be silent.
    #[test]
    fn the_rails_are_spelled_as_their_publishers_spell_them() {
        let (workspace, room, agent) = ids();
        assert_eq!(
            room_rails(workspace, room, &[agent]),
            vec![
                momo_messaging::cent_channel(workspace, room),
                momo_ephemeral::ephemeral_channel(workspace, room),
                momo_ephemeral::ephemeral_presence_channel(workspace, room),
                momo_agent::agent_status_channel(workspace, room, agent),
            ]
        );
        let personal = momo_messaging::read_state_channel(agent);
        assert_eq!(
            personal.split('#').nth(1),
            Some(broker_user(agent).as_str())
        );
    }

    /// A namespace whose names carry a room (`ws<WS>.<ROOM>…`) and that opens through the subscribe
    /// proxy is a rail a leaver may hold. `agentwork` has the same shape but its second id is the
    /// subscribing agent itself.
    #[test]
    fn every_room_shaped_namespace_of_the_broker_config_is_released() {
        let config: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../infra/centrifugo.json"
            ))
            .expect("read infra/centrifugo.json"),
        )
        .expect("parse infra/centrifugo.json");
        let configured: BTreeSet<String> = config["channel"]["namespaces"]
            .as_array()
            .expect("namespaces")
            .iter()
            .filter(|namespace| namespace["subscribe_proxy_enabled"] == true)
            .filter(|namespace| {
                namespace["channel_regex"]
                    .as_str()
                    .is_none_or(|regex| regex.contains("\\."))
            })
            .map(|namespace| namespace["name"].as_str().expect("name").to_string())
            .filter(|name| name != "agentwork")
            .collect();
        let (workspace, room, agent) = ids();
        let released: BTreeSet<String> = room_rails(workspace, room, &[agent])
            .iter()
            .map(|rail| rail.split(':').next().unwrap_or_default().to_string())
            .collect();
        assert_eq!(released, configured);
    }
}
