//! Taking a message out of the broker's history (ADR-0241 D7 · §10, #8175) — the broker half of
//! [`momo_outbox::takedown`].
//!
//! A message that was taken down is not kept by the broker either. The relay acts on the frame that announces it, so the
//! outbox's order holds and nothing else has to be written:
//!
//! 1. Every rail its words may have gone to is emptied ([`rails_of`]), and only then the frame goes out. As long as one
//!    of them could not be emptied, the row waits, and it is never given up.
//! 2. A frame may land after that: another relay was still sending it, or it is tried again. So a sent frame is settled
//!    only after a look for a takedown that overtook it ([`rail_room`], [`momo_outbox::overtaken_by_a_takedown`]), and
//!    then its rail is emptied once more.
//! 3. A frame that only repeats what a message says is not sent once that message is gone
//!    ([`frames_of_what_is_gone`]).
//!
//! A rail keeps its position when it is emptied. Whoever is subscribed stays subscribed; whoever comes back from an earlier
//! position is told that it could not be recovered, and reads the room over REST as after any other gap.

use std::collections::{BTreeSet, HashSet};

use momo_db::sqlx::{self, PgPool, Row};
use momo_outbox::ClaimedRow;
use momo_wire::payload::BroadcastPayload;
use serde_json::Value;
use uuid::Uuid;

use crate::audience::{room_channel_id, uuid_at};
use crate::release::{agent_rail, upper};

/// The room frames that only repeat what their message says; the envelope's `seq` names the message. Every other frame of
/// a room tells of something that is still so when the message is gone (a session, a decision, a count) and goes out: a
/// test goes through all of them.
const SAYS_ITS_MESSAGE: [&str; 8] = [
    "message.new",
    "message.edited",
    "message.pinned",
    "message.unfurl",
    "agent.partial",
    "agent.status",
    "approval.requested",
    "approval.auto_allowed",
];

/// The frames of an agent's rails that only repeat what a run was asked or what it answers.
const SAYS_ITS_RUN: [&str; 2] = ["agent.partial", "agent.job"];

/// `agent_run.error.code` of a run that ended because the message behind it was deleted (momo-server writes it; a test
/// compares the two).
const RUN_ENDED_WITH_ITS_MESSAGE: &str = "message_deleted";

/// Every rail the words of a message may have gone to: its room, and the rails of the agents it had to do with — the one
/// that wrote it, and the ones it called. A frame that does not say which message leaves the room.
pub async fn rails_of(
    pool: &PgPool,
    workspace_id: Uuid,
    channel_id: Uuid,
    message_id: Option<Uuid>,
) -> Result<BTreeSet<String>, sqlx::Error> {
    let mut rails = BTreeSet::from([room_rail(workspace_id, channel_id)]);
    let agents = sqlx::query(AGENTS_OF_MESSAGE_SQL)
        .bind(workspace_id)
        .bind(message_id)
        .fetch_all(pool)
        .await?;
    for row in agents {
        let room: Uuid = row.try_get("channel_id")?;
        let agent: Uuid = row.try_get("agent_member_id")?;
        rails.insert(room_rail(workspace_id, room));
        rails.insert(agent_rail(workspace_id, room, agent));
        if row.try_get("called")? {
            rails.insert(doorbell_rail(workspace_id, agent));
        }
    }
    Ok(rails)
}

const AGENTS_OF_MESSAGE_SQL: &str =
    "SELECT m.channel_id, m.author_member_id AS agent_member_id, false AS called \
       FROM message m \
       JOIN member a ON a.id = m.author_member_id AND a.workspace_id = m.workspace_id \
      WHERE m.workspace_id = $1 AND m.id = $2 AND a.kind = 'agent' \
     UNION ALL \
     SELECT r.channel_id, r.agent_member_id, true \
       FROM agent_run r \
      WHERE r.workspace_id = $1 AND r.trigger_message_id = $2";

pub(crate) fn room_rail(workspace_id: Uuid, channel_id: Uuid) -> String {
    format!("ch:ws{}.{}", upper(workspace_id), upper(channel_id))
}

/// The agent's private rail: a run is waiting for it.
pub(crate) fn doorbell_rail(workspace_id: Uuid, agent: Uuid) -> String {
    format!("agentwork:ws{}.{}", upper(workspace_id), upper(agent))
}

/// The room whose words a frame may carry into the history of its rail. `None` for a rail that keeps no words.
pub fn rail_room(payload: &BroadcastPayload) -> Option<Uuid> {
    let (namespace, name) = payload.channel.split_once(':')?;
    match namespace {
        "ch" => room_channel_id(&payload.channel),
        "agent" => Uuid::parse_str(name.split('.').nth(1)?).ok(),
        "agentwork" => uuid_at(&payload.data, "/payload/channel_id"),
        _ => None,
    }
}

/// What a frame repeats.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Repeats {
    Message { channel_id: Uuid, seq: i64 },
    Run(Uuid),
}

/// What `payload` repeats, if that is all it does. Such a frame is not sent before it is known that this is still there.
pub fn repeats(payload: &BroadcastPayload) -> Option<Repeats> {
    let kind = payload.data.get("type").and_then(Value::as_str)?;
    if let Some(channel_id) = room_channel_id(&payload.channel) {
        let seq = payload.data.get("seq").and_then(Value::as_i64)?;
        return SAYS_ITS_MESSAGE
            .contains(&kind)
            .then_some(Repeats::Message { channel_id, seq });
    }
    let run = uuid_at(&payload.data, "/payload/run_id")?;
    SAYS_ITS_RUN.contains(&kind).then_some(Repeats::Run(run))
}

/// Of the frames that were claimed, the ones that only repeat what is gone by now: a message, or a run that ended with its
/// message, or one whose call or answer was deleted later. A run that was over for another reason keeps that reason, so the
/// messages themselves are looked at. What was only edited is not gone: a frame goes out as it was sent.
pub async fn frames_of_what_is_gone<E>(
    pool: &PgPool,
    claimed: &[(ClaimedRow, Result<BroadcastPayload, E>)],
) -> Result<HashSet<i64>, sqlx::Error> {
    let (mut ids, mut workspaces, mut rooms, mut seqs) = (vec![], vec![], vec![], vec![]);
    let (mut run_ids, mut run_workspaces, mut runs) = (vec![], vec![], vec![]);
    for (row, payload) in claimed {
        match payload.as_ref().ok().and_then(repeats) {
            Some(Repeats::Message { channel_id, seq }) => {
                ids.push(row.id);
                workspaces.push(row.workspace_id);
                rooms.push(channel_id);
                seqs.push(seq);
            }
            Some(Repeats::Run(run)) => {
                run_ids.push(row.id);
                run_workspaces.push(row.workspace_id);
                runs.push(run);
            }
            None => {}
        }
    }
    let mut gone = HashSet::new();
    if !ids.is_empty() {
        let found: Vec<i64> = sqlx::query_scalar(
            "SELECT f.id \
               FROM unnest($1::bigint[], $2::uuid[], $3::uuid[], $4::bigint[]) \
                    AS f (id, workspace_id, channel_id, seq) \
               JOIN message m \
                 ON m.channel_id = f.channel_id AND m.seq = f.seq AND m.workspace_id = f.workspace_id \
              WHERE m.state = 'deleted'",
        )
        .bind(ids)
        .bind(workspaces)
        .bind(rooms)
        .bind(seqs)
        .fetch_all(pool)
        .await?;
        gone.extend(found);
    }
    if !run_ids.is_empty() {
        let found: Vec<i64> = sqlx::query_scalar(
            "SELECT f.id \
               FROM unnest($1::bigint[], $2::uuid[], $3::uuid[]) AS f (id, workspace_id, run_id) \
               JOIN agent_run r ON r.id = f.run_id AND r.workspace_id = f.workspace_id \
              WHERE (r.status = 'cancelled' AND r.error->>'code' = $4) \
                 OR EXISTS (SELECT 1 FROM message m \
                             WHERE m.id = r.trigger_message_id AND m.workspace_id = r.workspace_id \
                               AND m.state = 'deleted') \
                 OR EXISTS (SELECT 1 FROM message m \
                             WHERE m.channel_id = r.channel_id AND m.author_member_id = r.agent_member_id \
                               AND m.client_msg_id = r.id AND m.workspace_id = r.workspace_id \
                               AND m.state = 'deleted')",
        )
        .bind(run_ids)
        .bind(run_workspaces)
        .bind(runs)
        .bind(RUN_ENDED_WITH_ITS_MESSAGE)
        .fetch_all(pool)
        .await?;
        gone.extend(found);
    }
    Ok(gone)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audience::{Target, ROOM_EVENTS};
    use serde_json::json;

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(0x0198_f2c1_7a00_7000_8000_0000_0000_0000 + n)
    }

    /// The broker matches names byte for byte and says yes to a name nobody uses, so a drift from the publishers' spelling
    /// would be silent.
    #[test]
    fn the_rails_are_spelled_as_their_publishers_spell_them() {
        let (workspace, room, agent) = (id(0xa), id(0xb), id(0xc));
        assert_eq!(
            room_rail(workspace, room),
            momo_messaging::cent_channel(workspace, room)
        );
        assert_eq!(
            agent_rail(workspace, room, agent),
            momo_agent::agent_status_channel(workspace, room, agent)
        );
        let wake =
            momo_agent::mention_job_broadcast_payload(workspace, agent, 1, id(1), &json!({}), 1);
        assert_eq!(json!(doorbell_rail(workspace, agent)), wake["channel"]);
    }

    fn frame(channel: String, payload: Value) -> BroadcastPayload {
        BroadcastPayload {
            channel,
            data: json!({"type": "x", "payload": payload}),
            version: None,
            idempotency_key: None,
        }
    }

    #[test]
    fn a_frame_names_the_room_its_words_are_from() {
        let (workspace, room, agent) = (id(0xa), id(0xb), id(0xc));
        let in_room = json!({"channel_id": room.to_string().to_uppercase()});
        for (channel, payload) in [
            (room_rail(workspace, room), json!({})),
            (agent_rail(workspace, room, agent), json!({})),
            (doorbell_rail(workspace, agent), in_room.clone()),
        ] {
            assert_eq!(
                rail_room(&frame(channel.clone(), payload)),
                Some(room),
                "{channel}"
            );
        }
        // Ids only, or no history at all.
        for channel in [
            momo_messaging::read_state_channel(agent),
            momo_ephemeral::ephemeral_channel(workspace, room),
        ] {
            assert_eq!(rail_room(&frame(channel, in_room.clone())), None);
        }
    }

    /// Every namespace of the broker that keeps a history is one that a takedown empties, or one that no words go to.
    #[test]
    fn every_history_of_the_broker_is_emptied_or_holds_no_words() {
        const HOLDS_NO_WORDS: [(&str, &str); 2] = [
            (
                "dm",
                "nobody publishes on it: a 1:1 is a room like any other",
            ),
            (
                "user",
                "ids and states; what a room diverts there is not kept (`BroadcastRequest`)",
            ),
        ];
        let config: Value = serde_json::from_str(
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
        let (workspace, room, agent) = (id(0xa), id(0xb), id(0xc));
        let rails = [
            room_rail(workspace, room),
            agent_rail(workspace, room, agent),
            doorbell_rail(workspace, agent),
        ];
        let known: BTreeSet<&str> = rails
            .iter()
            .filter_map(|rail| rail.split(':').next())
            .chain(HOLDS_NO_WORDS.map(|(namespace, _)| namespace))
            .collect();
        assert_eq!(configured, known);
    }

    /// Every room frame either repeats its message, and is not sent once that is gone, or is named here.
    #[test]
    fn every_room_frame_repeats_its_message_or_goes_out_without_it() {
        const GOES_OUT_WITHOUT_ITS_MESSAGE: &[&str] = &[
            "message.deleted",
            "message.unpinned",
            "message.unfurl.removed",
            "reaction.added",
            "reaction.removed",
            "thread.updated",
            "work.session.started",
            "work.session.ended",
            "work.session.idle",
            "work.session.resumed-to-running",
            "work.session.control",
            "work.session.observer",
            "work.session.share_changed",
            "work.control.dispatched",
            "work.control.acked",
            "approval.decided",
            "presence",
            "member.renamed",
            "huddle_started",
            "huddle_participants_changed",
            "huddle_ended",
            "work.run.updated",
            "agent.run.event",
            "work_item.event",
            "work_item.changed",
        ];
        for (name, target) in ROOM_EVENTS {
            assert_ne!(
                SAYS_ITS_MESSAGE.contains(name),
                GOES_OUT_WITHOUT_ITS_MESSAGE.contains(name),
                "{name}"
            );
            if SAYS_ITS_MESSAGE.contains(name) {
                assert_eq!(*target, Target::EnvelopeSeq, "{name} is found by its seq");
            }
        }
    }

    /// The code is written by another binary, so the two spellings are compared at the source.
    #[test]
    fn the_run_that_ended_with_its_message_is_recognised() {
        let source = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../momo-server/src/routes/message_delete.rs"
        ))
        .expect("read message_delete.rs");
        assert!(source.contains(&format!(
            "const MESSAGE_DELETED_CODE: &str = \"{RUN_ENDED_WITH_ITS_MESSAGE}\";"
        )));
    }
}
