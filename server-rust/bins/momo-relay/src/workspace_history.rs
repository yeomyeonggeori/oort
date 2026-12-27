//! Emptying everything the broker keeps of one workspace (ADR-0242 D8 「실시간 이력」, #8176) — the broker half of
//! [`momo_outbox::history_clear`], which documents the request.
//!
//! Every rail of the workspace that keeps a history is emptied ([`rails_of_workspace`]): the rooms, archived ones and
//! those without a member included, both personal rails of every member who ever was one, and the two rails of every agent.
//! They are read from rows that outlive a member's leaving; a seat does not, so it alone would miss what was said before.
//!
//! The rails are emptied as a takedown empties one ([`crate::takedown`]): a rail keeps its position, an open subscription
//! goes on, and one that comes back from an earlier position is told that it could not be recovered and reads the server.
//! No row of the outbox changes, so work that waits for an agent is still there to be taken.
//!
//! **It runs beside the frames, not between them** ([`run`]): a workspace may have thousands of rails, and no room waits for
//! them. One that could not be emptied sends the request back; it is `done` only when every rail was.

use std::collections::BTreeSet;
use std::time::Duration;

use momo_db::sqlx::{self, PgPool, Row};
use momo_outbox::{
    backoff_seconds, claim_history_clear, hold_history_clear, mark_done, requeue,
    ClaimedHistoryClear,
};
use uuid::Uuid;

use crate::audience::personal_channel;
use crate::centrifugo::{CentrifugoClient, PublishOutcome};
use crate::release::{agent_rail, upper};
use crate::takedown::{doorbell_rail, room_rail};

/// How many rails go into one call to the broker.
const RAILS_PER_CALL: usize = 100;
/// How often the relay looks for a request.
const LOOK_EVERY: Duration = Duration::from_secs(1);

/// What became of the oldest request that was due.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryClear {
    Nothing,
    Cleared {
        rails: usize,
    },
    /// At least one rail was not emptied. The request comes back.
    Waiting,
}

/// The owner's rail for notices about their computers (momo-server `work_host_notice_channel`; a test compares the two).
fn computer_rail(member_id: Uuid) -> String {
    format!("user:work-host#{}", upper(member_id))
}

/// Every rail of the workspace that keeps a history.
pub async fn rails_of_workspace(
    pool: &PgPool,
    workspace_id: Uuid,
) -> Result<BTreeSet<String>, sqlx::Error> {
    let mut rails = BTreeSet::new();
    let rooms: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM channel WHERE workspace_id = $1")
        .bind(workspace_id)
        .fetch_all(pool)
        .await?;
    rails.extend(rooms.into_iter().map(|room| room_rail(workspace_id, room)));
    let members =
        sqlx::query("SELECT id, kind = 'agent' AS is_agent FROM member WHERE workspace_id = $1")
            .bind(workspace_id)
            .fetch_all(pool)
            .await?;
    for row in members {
        let member: Uuid = row.try_get("id")?;
        rails.insert(personal_channel(member));
        rails.insert(computer_rail(member));
        if row.try_get("is_agent")? {
            rails.insert(doorbell_rail(workspace_id, member));
        }
    }
    let worked_in: Vec<(Uuid, Uuid)> = sqlx::query_as(ROOMS_OF_AGENTS_SQL)
        .bind(workspace_id)
        .fetch_all(pool)
        .await?;
    rails.extend(
        worked_in
            .into_iter()
            .map(|(room, agent)| agent_rail(workspace_id, room, agent)),
    );
    Ok(rails)
}

/// Where an agent may have told how far it is: where it was called, and where it has a seat.
const ROOMS_OF_AGENTS_SQL: &str = "SELECT r.channel_id, r.agent_member_id \
       FROM agent_run r WHERE r.workspace_id = $1 \
     UNION \
     SELECT ms.channel_id, ms.member_id \
       FROM membership ms \
       JOIN member a ON a.id = ms.member_id AND a.workspace_id = ms.workspace_id \
      WHERE ms.workspace_id = $1 AND a.kind = 'agent'";

/// Do the oldest request that is due.
pub async fn clear_next(
    pool: &PgPool,
    broker: &CentrifugoClient,
) -> Result<HistoryClear, sqlx::Error> {
    let Some(request) = claim_history_clear(pool).await? else {
        return Ok(HistoryClear::Nothing);
    };
    match empty_all(pool, broker, &request).await {
        Ok(rails) => {
            mark_done(pool, request.id, None).await?;
            tracing::info!(
                outbox_id = request.id,
                rails,
                "a workspace's history was emptied"
            );
            Ok(HistoryClear::Cleared { rails })
        }
        Err(reason) => {
            let backoff = backoff_seconds(request.attempts);
            tracing::error!(
                outbox_id = request.id,
                attempts = request.attempts,
                backoff_seconds = backoff,
                reason,
                "a workspace's history was not emptied; retrying"
            );
            requeue(pool, request.id, backoff, &reason).await?;
            Ok(HistoryClear::Waiting)
        }
    }
}

async fn empty_all(
    pool: &PgPool,
    broker: &CentrifugoClient,
    request: &ClaimedHistoryClear,
) -> Result<usize, String> {
    let rails: Vec<String> = rails_of_workspace(pool, request.workspace_id)
        .await
        .map_err(|error| format!("rails read: {error}"))?
        .into_iter()
        .collect();
    for some in rails.chunks(RAILS_PER_CALL) {
        hold_history_clear(pool, request.id)
            .await
            .map_err(|error| format!("lease: {error}"))?;
        match broker.histories_remove(some).await {
            PublishOutcome::Ok => {}
            PublishOutcome::Transient(reason) | PublishOutcome::Permanent(reason) => {
                return Err(reason)
            }
        }
    }
    Ok(rails.len())
}

/// Do requests as they come, for as long as the relay runs.
pub async fn run(pool: PgPool, broker: CentrifugoClient) {
    let mut ticker = tokio::time::interval(LOOK_EVERY);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        if let Err(error) = clear_next(&pool, &broker).await {
            tracing::warn!(error = %error, "looking for a history to empty failed");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The broker says yes to a name nobody uses, so a drift from the publisher's spelling would be silent.
    #[test]
    fn the_computer_rail_is_spelled_as_its_publisher_spells_it() {
        let source = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../momo-server/src/routes/work_hosts.rs"
        ))
        .expect("read work_hosts.rs");
        let spelled: String = source
            .split_once("pub fn work_host_notice_channel(owner_member_id: Uuid) -> String {")
            .expect("the publisher's spelling")
            .1
            .split_once('}')
            .expect("a placeholder")
            .0
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        assert_eq!(spelled, "format!(\"user:work-host#{");
        let member = Uuid::from_u128(0xabc);
        assert_eq!(
            computer_rail(member),
            format!("user:work-host#{}", member.to_string().to_uppercase())
        );
    }

    /// Every rail with a personal name that the server publishes on is one of the two above.
    #[test]
    fn no_other_personal_rail_is_published_on() {
        fn walk(dir: &std::path::Path, found: &mut BTreeSet<String>) {
            for entry in std::fs::read_dir(dir).expect("read dir") {
                let path = entry.expect("entry").path();
                if path.is_dir() {
                    let name = path.file_name().unwrap_or_default();
                    if name != "tests" && name != "target" {
                        walk(&path, found);
                    }
                } else if path.extension().is_some_and(|ext| ext == "rs") {
                    let source = std::fs::read_to_string(&path).expect("read source");
                    for rest in source.split("\"user:").skip(1) {
                        let name: String = rest
                            .chars()
                            .take_while(|c| c.is_ascii_lowercase() || *c == '-')
                            .collect();
                        if rest[name.len()..].starts_with("#{") {
                            found.insert(name);
                        }
                    }
                }
            }
        }
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut found = BTreeSet::new();
        walk(&root.join("bins"), &mut found);
        walk(&root.join("crates"), &mut found);
        assert_eq!(
            found,
            BTreeSet::from(["read-state".to_string(), "work-host".to_string()])
        );
    }

    /// Every namespace of the broker that keeps a history is emptied, or nobody publishes on it.
    #[test]
    fn every_history_of_the_broker_is_emptied() {
        let config: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../infra/centrifugo.json"
            ))
            .expect("read infra/centrifugo.json"),
        )
        .expect("parse infra/centrifugo.json");
        let configured: BTreeSet<&str> = config["channel"]["namespaces"]
            .as_array()
            .expect("namespaces")
            .iter()
            .filter(|namespace| namespace["history_size"].as_u64().unwrap_or(0) > 0)
            .map(|namespace| namespace["name"].as_str().expect("name"))
            .collect();
        let id = Uuid::from_u128(1);
        let rails = [
            room_rail(id, id),
            personal_channel(id),
            computer_rail(id),
            doorbell_rail(id, id),
            agent_rail(id, id, id),
        ];
        // A 1:1 is a room like any other (`ch:`).
        const NOBODY_PUBLISHES_ON: &str = "dm";
        let emptied: BTreeSet<&str> = rails
            .iter()
            .filter_map(|rail| rail.split(':').next())
            .chain([NOBODY_PUBLISHES_ON])
            .collect();
        assert_eq!(configured, emptied);
    }
}
