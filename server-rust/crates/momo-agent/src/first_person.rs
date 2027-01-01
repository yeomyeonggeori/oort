//! 「처음 요청한 사람」 — who started the chain a delegated run belongs to (ADR-0222 증보 2026-12-23,
//! #8096 N1 · N3).
//!
//! It is a **record and a narrowing check**, never a grant. Permission, limits, cost and the
//! 「○○ 님 요청」 line read `agent_run.on_behalf_of_member_id`, which stays empty for a thread-reply
//! wake and for 「맡기기」 on purpose; nothing here fills it or stands in for it. Three places read the
//! answer: the delegation's audit row, the check that the person is still in the channel (asked when the
//! work is handed over, and once more when it begins — ADR-0245 CQ6-2), and the start of the history window
//! (`momo_messaging`), and each of them can only refuse or show less.
//!
//! The answer has **three** outcomes, not an `Option`: a person, nobody (with why), and *unknown*. A run
//! nobody asked for may still delegate as before; a chain the server cannot follow may not.
//!
//! Every input is a row the server wrote. An agent's argument, the run's `input` and the job payload
//! are not evidence.

use std::collections::HashMap;

use momo_db::DbError;
use serde_json::{json, Map, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::a2a::SCHEMA_DEPTH_CEILING;
use crate::run::AGENT_INITIATED_KEY_PREFIX;

/// Who started a chain. `basis` is a closed word for the audit row, never a sentence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FirstPerson {
    /// A human member. Whether that person is still active is **not** decided here: see
    /// [`first_person_is_present_in_tx`]. An inactive person stays this person.
    Person {
        member_id: Uuid,
        basis: &'static str,
    },
    /// The server knows nobody asked.
    Nobody { basis: &'static str },
    /// The server cannot tell. Closed: no delegation, no earlier conversation.
    Unknown { basis: &'static str },
}

impl FirstPerson {
    pub fn member_id(&self) -> Option<Uuid> {
        match self {
            FirstPerson::Person { member_id, .. } => Some(*member_id),
            FirstPerson::Nobody { .. } | FirstPerson::Unknown { .. } => None,
        }
    }

    pub fn basis(&self) -> &'static str {
        match self {
            FirstPerson::Person { basis, .. }
            | FirstPerson::Nobody { basis }
            | FirstPerson::Unknown { basis } => basis,
        }
    }
}

/// The root run of a chain and who started it. `root_run_id` is `None` when the walk never arrived.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChainOrigin {
    pub root_run_id: Option<Uuid>,
    pub first_person: FirstPerson,
}

impl ChainOrigin {
    /// The two audit fields of N2: ids and closed words, no name and no text.
    pub fn write_audit_fields(&self, detail: &mut Map<String, Value>) {
        let id = |id: Option<Uuid>| json!(id.map(|id| id.to_string().to_uppercase()));
        detail.insert("root_run_id".into(), id(self.root_run_id));
        detail.insert(
            "first_person".into(),
            json!({
                "member_id": id(self.first_person.member_id()),
                "basis": self.first_person.basis(),
            }),
        );
    }
}

/// The message a root run names as its trigger.
#[derive(Debug, Clone, PartialEq, Eq)]
struct TriggerMessage {
    channel_id: Uuid,
    author_member_id: Uuid,
    author_is_human: bool,
    sent_via: Option<String>,
    run_id: Option<Uuid>,
}

/// What the server stored about a root run.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RootFacts {
    channel_id: Uuid,
    agent_member_id: Uuid,
    trigger_message_id: Option<Uuid>,
    requested_by_member_id: Option<Uuid>,
    message: Option<TriggerMessage>,
}

/// `agent_run.idempotency_key`, read back. The server builds it (`RunTrigger::idempotency_key`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RootKey {
    Message {
        basis: &'static str,
        message_id: Uuid,
        agent: Uuid,
    },
    Signal {
        message_id: Uuid,
        agent: Uuid,
    },
    Work {
        channel_id: Uuid,
        actor: Uuid,
        agent: Uuid,
    },
    Welcome,
    AgentInitiated {
        agent: Uuid,
    },
}

/// `None` for a key this table has no line for, so a new trigger is unknown until it gets one.
fn parse_root_key(key: &str) -> Option<RootKey> {
    let id = |raw: &str| Uuid::parse_str(raw).ok();
    let parts: Vec<&str> = key.split(':').collect();
    match parts.as_slice() {
        ["mention", message, agent] => Some(RootKey::Message {
            basis: "mention",
            message_id: id(message)?,
            agent: id(agent)?,
        }),
        ["thread_reply", message, agent] => Some(RootKey::Message {
            basis: "thread_reply",
            message_id: id(message)?,
            agent: id(agent)?,
        }),
        ["signal", message, agent] => Some(RootKey::Signal {
            message_id: id(message)?,
            agent: id(agent)?,
        }),
        ["work", channel, actor, agent, _client_run] => Some(RootKey::Work {
            channel_id: id(channel)?,
            actor: id(actor)?,
            agent: id(agent)?,
        }),
        ["welcome", _workspace, _member, _kind, _version] => Some(RootKey::Welcome),
        [prefix, agent, _request]
            if *prefix == AGENT_INITIATED_KEY_PREFIX.trim_end_matches(':') =>
        {
            Some(RootKey::AgentInitiated { agent: id(agent)? })
        }
        _ => None,
    }
}

/// ADR-0222 증보 N1's table. Two stored facts that disagree are unknown, never the likelier one.
fn judge_root(key: Option<RootKey>, facts: &RootFacts, work_actor_is_human: bool) -> FirstPerson {
    let unknown = |basis| FirstPerson::Unknown { basis };
    match key {
        None => unknown("trigger_unrecognized"),
        Some(RootKey::Welcome) => FirstPerson::Nobody { basis: "welcome" },
        Some(RootKey::AgentInitiated { agent }) if agent == facts.agent_member_id => {
            FirstPerson::Nobody {
                basis: "agent_initiated",
            }
        }
        Some(RootKey::Signal { message_id, agent })
            if agent == facts.agent_member_id && Some(message_id) == facts.trigger_message_id =>
        {
            FirstPerson::Nobody { basis: "signal" }
        }
        Some(RootKey::Work {
            channel_id,
            actor,
            agent,
        }) if agent == facts.agent_member_id
            && channel_id == facts.channel_id
            && facts.requested_by_member_id.is_none_or(|by| by == actor) =>
        {
            if work_actor_is_human {
                FirstPerson::Person {
                    member_id: actor,
                    basis: "work",
                }
            } else {
                unknown("work_requester_not_a_person")
            }
        }
        Some(RootKey::Message {
            basis,
            message_id,
            agent,
        }) if agent == facts.agent_member_id && Some(message_id) == facts.trigger_message_id => {
            let Some(message) = &facts.message else {
                return unknown("trigger_message_missing");
            };
            if message.channel_id != facts.channel_id {
                return unknown("facts_disagree");
            }
            match message.sent_via.as_deref() {
                None | Some("dev") => {}
                Some("server_template") => {
                    return FirstPerson::Nobody {
                        basis: "server_template",
                    }
                }
                // A marker this table has no line for (ADR-0237 D9's narrow login gets its own).
                Some(_) => return unknown("sent_via_unrecognized"),
            }
            if message.author_is_human {
                return FirstPerson::Person {
                    member_id: message.author_member_id,
                    basis,
                };
            }
            // A line another run wrote, yet this run names no parent: the chain is broken here.
            if message.run_id.is_some() {
                return unknown("run_message_without_parent");
            }
            FirstPerson::Nobody {
                basis: "message_not_by_a_person",
            }
        }
        Some(_) => unknown("facts_disagree"),
    }
}

/// Walk `run_id` up to its root and say who started it (N1).
///
/// Every hop names `workspace_id`: the worker's role is not held by the row policy. The walk is bounded
/// by the schema's own depth ceiling, so a parent loop ends as unknown.
pub async fn chain_origin_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<ChainOrigin, DbError> {
    let row = sqlx::query(
        "WITH RECURSIVE chain AS ( \
           SELECT r.id, r.parent_run_id, 0 AS hop FROM agent_run r \
            WHERE r.workspace_id = $1 AND r.id = $2 \
           UNION ALL \
           SELECT p.id, p.parent_run_id, c.hop + 1 FROM chain c \
             JOIN agent_run p ON p.workspace_id = $1 AND p.id = c.parent_run_id \
            WHERE c.hop < $3) \
         SELECT r.id, r.channel_id, r.agent_member_id, r.trigger_message_id, r.idempotency_key, \
                r.requested_by_member_id, m.channel_id AS message_channel_id, m.author_member_id, \
                m.sent_via, m.run_id AS message_run_id, \
                public.work_item_member_is_human($1, m.author_member_id) AS author_is_human \
           FROM chain c \
           JOIN agent_run r ON r.workspace_id = $1 AND r.id = c.id \
           LEFT JOIN message m ON m.workspace_id = $1 AND m.id = r.trigger_message_id \
          WHERE c.parent_run_id IS NULL",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(SCHEMA_DEPTH_CEILING)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(ChainOrigin {
            root_run_id: None,
            first_person: FirstPerson::Unknown {
                basis: "root_not_reached",
            },
        });
    };
    let message = match row.try_get::<Option<Uuid>, _>("author_member_id")? {
        Some(author_member_id) => Some(TriggerMessage {
            channel_id: row.try_get("message_channel_id")?,
            author_member_id,
            author_is_human: row.try_get("author_is_human")?,
            sent_via: row.try_get("sent_via")?,
            run_id: row.try_get("message_run_id")?,
        }),
        None => None,
    };
    let facts = RootFacts {
        channel_id: row.try_get("channel_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        trigger_message_id: row.try_get("trigger_message_id")?,
        requested_by_member_id: row.try_get("requested_by_member_id")?,
        message,
    };
    let key = row
        .try_get::<Option<String>, _>("idempotency_key")?
        .as_deref()
        .and_then(parse_root_key);
    let work_actor_is_human = match key {
        Some(RootKey::Work { actor, .. }) => {
            sqlx::query_scalar("SELECT public.work_item_member_is_human($1, $2)")
                .bind(workspace_id)
                .bind(actor)
                .fetch_one(&mut *conn)
                .await?
        }
        _ => false,
    };
    Ok(ChainOrigin {
        root_run_id: Some(row.try_get("id")?),
        first_person: judge_root(key, &facts, work_actor_is_human),
    })
}

/// 이 실행들을 처음 요청한 사람이에요. 실행의 답에 싣는 번호이고(ADR-0241 D5), 앱은 이 번호로 가릴지를 정해요. 사람이 아니거나 서버가 모르면
/// 없어요. 게스트에게는 하나도 안 줘요. 부탁한 사람을 게스트에게 알려 주지 않는 것과 같아요(`message_ref`).
///
/// 판정은 DB의 `first_person`(migration 359)이 한 번에 해요. [`judge_root`]와 같은 표이고, 시험이 부름의 종류마다 둘을 견줘요.
pub async fn requesters_of_runs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    run_ids: &[Uuid],
) -> Result<HashMap<Uuid, Uuid>, DbError> {
    if run_ids.is_empty()
        || momo_db::guest::is_guest_in_tx(conn, workspace_id, viewer_member_id).await?
    {
        return Ok(HashMap::new());
    }
    let rows: Vec<(Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT run.id, momo_block_private.first_person($1, run.id) FROM unnest($2::uuid[]) AS run(id)",
    )
    .bind(workspace_id)
    .bind(run_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(run, person)| Some((run, person?)))
        .collect())
}

/// Is this person in `channel_id` **now** (N3)? An active, undeleted human member of the workspace with
/// a live row in an unarchived channel. Someone who never joined is as absent as someone who left. A
/// guest who is in the channel passes, as when that guest calls a team agent directly (ADR-0229 R09).
///
/// A plain read in the transaction that creates the run. It takes no row lock: the turn's commit
/// already holds the channel's sequence row, and nobody has checked that every way out of a channel
/// locks in that order.
pub async fn first_person_is_present_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM member m \
                          JOIN workspace_membership wm \
                            ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
                          JOIN membership ms \
                            ON ms.workspace_id = m.workspace_id AND ms.member_id = m.id \
                           AND ms.channel_id = $2 AND ms.left_at IS NULL \
                          JOIN channel c \
                            ON c.workspace_id = m.workspace_id AND c.id = ms.channel_id \
                           AND c.archived_at IS NULL \
                         WHERE m.workspace_id = $1 AND m.id = $3 \
                           AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL)",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// A run another run handed over, before it has begun, and the line that handed it over.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandedOverRun {
    pub parent_run_id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
    pub agent_handle: String,
    pub agent_display_name: String,
    pub message_id: Option<Uuid>,
    pub message_seq: Option<i64>,
    pub message_author_member_id: Option<Uuid>,
}

/// `run_id`, if another run handed it over and it has not begun (ADR-0245 CQ6-2, #8097).
///
/// `None` for a run with no parent, for one that is over, and for one that **has begun**: a person who
/// leaves while the work is on changes nothing, and `started_at` is what says it is on. The status does not —
/// an approval puts a run that began back to `queued`, and an attempt that failed leaves it `failed` until
/// the next one.
pub async fn handed_over_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<Option<HandedOverRun>, DbError> {
    let row = sqlx::query(
        "SELECT r.parent_run_id, r.channel_id, r.agent_member_id, a.handle, a.display_name, \
                r.trigger_message_id, m.seq, m.author_member_id \
           FROM agent_run r \
           JOIN member a ON a.workspace_id = r.workspace_id AND a.id = r.agent_member_id \
           LEFT JOIN message m ON m.workspace_id = r.workspace_id AND m.id = r.trigger_message_id \
          WHERE r.workspace_id = $1 AND r.id = $2 \
            AND r.parent_run_id IS NOT NULL AND r.started_at IS NULL \
            AND r.status IN ('queued', 'running', 'failed')",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    Ok(Some(HandedOverRun {
        parent_run_id: row.try_get("parent_run_id")?,
        channel_id: row.try_get("channel_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        agent_handle: row.try_get("handle")?,
        agent_display_name: row.try_get("display_name")?,
        message_id: row.try_get("trigger_message_id")?,
        message_seq: row.try_get("seq")?,
        message_author_member_id: row.try_get("author_member_id")?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::{RunTrigger, WelcomeKind};

    const CHANNEL: Uuid = Uuid::from_u128(0xc);
    const AGENT: Uuid = Uuid::from_u128(0xa);
    const PERSON: Uuid = Uuid::from_u128(0x1);
    const MESSAGE: Uuid = Uuid::from_u128(0x5);

    fn facts() -> RootFacts {
        RootFacts {
            channel_id: CHANNEL,
            agent_member_id: AGENT,
            trigger_message_id: Some(MESSAGE),
            requested_by_member_id: None,
            message: Some(TriggerMessage {
                channel_id: CHANNEL,
                author_member_id: PERSON,
                author_is_human: true,
                sent_via: None,
                run_id: None,
            }),
        }
    }

    fn judge(trigger: &RunTrigger, facts: &RootFacts) -> FirstPerson {
        judge_root(parse_root_key(&trigger.idempotency_key()), facts, true)
    }

    fn mention() -> RunTrigger {
        RunTrigger::Mention {
            message_id: MESSAGE,
            agent_member_id: AGENT,
        }
    }

    fn work() -> RunTrigger {
        RunTrigger::Work {
            channel_id: CHANNEL,
            actor_member_id: PERSON,
            agent_member_id: AGENT,
            client_run_id: Uuid::from_u128(0xf),
        }
    }

    /// NA-9. The match has no wildcard: a new `RunTrigger` does not compile until it is given its
    /// line, and a line whose key the reader does not know is red.
    #[test]
    fn every_trigger_reaches_one_line_of_the_table() {
        let person = |basis| FirstPerson::Person {
            member_id: PERSON,
            basis,
        };
        let expected = |trigger: &RunTrigger| match trigger {
            RunTrigger::Mention { .. } => person("mention"),
            RunTrigger::ThreadReply { .. } => person("thread_reply"),
            RunTrigger::Work { .. } => person("work"),
            RunTrigger::Welcome { .. } => FirstPerson::Nobody { basis: "welcome" },
            RunTrigger::AgentInitiated { .. } => FirstPerson::Nobody {
                basis: "agent_initiated",
            },
            RunTrigger::Signal { .. } => FirstPerson::Nobody { basis: "signal" },
        };
        for trigger in [
            mention(),
            RunTrigger::ThreadReply {
                message_id: MESSAGE,
                agent_member_id: AGENT,
            },
            work(),
            RunTrigger::Welcome {
                workspace_id: Uuid::from_u128(0xe),
                member_id: PERSON,
                agent_member_id: AGENT,
                channel_id: CHANNEL,
                kind: WelcomeKind::ProviderRequired,
            },
            RunTrigger::AgentInitiated {
                agent_member_id: AGENT,
                client_request_id: Uuid::from_u128(0xf),
            },
            RunTrigger::Signal {
                message_id: MESSAGE,
                agent_member_id: AGENT,
            },
        ] {
            assert_eq!(judge(&trigger, &facts()), expected(&trigger), "{trigger:?}");
        }
        for key in [None, Some(""), Some("later:x:y"), Some("mention:x:y")] {
            assert_eq!(
                judge_root(key.and_then(parse_root_key), &facts(), true),
                FirstPerson::Unknown {
                    basis: "trigger_unrecognized"
                },
                "{key:?}"
            );
        }
    }

    /// NA-4. Stored facts that disagree, and lines that hide a parent, are unknown — never 「nobody」,
    /// which would pass.
    #[test]
    fn facts_that_do_not_add_up_are_unknown_not_nobody() {
        let message = |change: fn(&mut TriggerMessage)| {
            let mut changed = facts();
            change(changed.message.as_mut().expect("message"));
            changed
        };
        let other = Some(Uuid::from_u128(0x99));
        for (label, trigger, facts, basis) in [
            (
                "another trigger message",
                mention(),
                RootFacts {
                    trigger_message_id: other,
                    ..facts()
                },
                "facts_disagree",
            ),
            (
                "another agent",
                mention(),
                RootFacts {
                    agent_member_id: Uuid::from_u128(0x99),
                    ..facts()
                },
                "facts_disagree",
            ),
            (
                "a message of another channel",
                mention(),
                message(|m| m.channel_id = Uuid::from_u128(0x99)),
                "facts_disagree",
            ),
            (
                "no message",
                mention(),
                RootFacts {
                    message: None,
                    ..facts()
                },
                "trigger_message_missing",
            ),
            (
                "a marker the table does not know",
                mention(),
                message(|m| m.sent_via = Some("later".to_owned())),
                "sent_via_unrecognized",
            ),
            (
                "another run's line without a parent",
                mention(),
                message(|m| {
                    m.author_is_human = false;
                    m.run_id = Some(Uuid::from_u128(0x7));
                }),
                "run_message_without_parent",
            ),
            (
                "work asked by somebody else",
                work(),
                RootFacts {
                    requested_by_member_id: other,
                    ..facts()
                },
                "facts_disagree",
            ),
            (
                "work in another channel",
                work(),
                RootFacts {
                    channel_id: Uuid::from_u128(0x99),
                    ..facts()
                },
                "facts_disagree",
            ),
        ] {
            assert_eq!(
                judge(&trigger, &facts),
                FirstPerson::Unknown { basis },
                "{label}"
            );
        }
        assert_eq!(
            judge_root(parse_root_key(&work().idempotency_key()), &facts(), false),
            FirstPerson::Unknown {
                basis: "work_requester_not_a_person"
            }
        );
        // The two lines that do mean 「nobody asked」, and the person's own developer connection.
        assert_eq!(
            judge(
                &mention(),
                &message(|m| m.sent_via = Some("server_template".to_owned()))
            ),
            FirstPerson::Nobody {
                basis: "server_template"
            }
        );
        assert_eq!(
            judge(&mention(), &message(|m| m.author_is_human = false)),
            FirstPerson::Nobody {
                basis: "message_not_by_a_person"
            }
        );
        assert_eq!(
            judge(
                &mention(),
                &message(|m| m.sent_via = Some("dev".to_owned()))
            )
            .member_id(),
            Some(PERSON)
        );
    }
}
