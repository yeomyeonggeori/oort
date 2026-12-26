//! The mark of a line the server wrote: a `source` or a `schema` no sender can store (#5577).
//!
//! The REST route takes these entries out of whatever a sender writes, so a stored line that has one was written by the
//! server. Two readers trust a line for that and must mean the same mark: a report, which then believes the line's
//! `run_id` (ADR-0241 D2), and [`crate::stream_message_body_in_tx`], which must notice when somebody rewrites such a
//! line over REST.
//!
//! The mark vouches for the run, not for the words: [`worded_by_the_server`] is the narrower question.

use serde_json::Value;

/// #5577 — the `source` values only the server, its worker or its sweeps put on a message.
///
/// The clients open a server result on these alone: `team_ai` is the closed world of the helper's
/// answer tail (`teamAiReply`, `teamAiDelegation`), `hermes_gateway` says where a run ran
/// (`appsRunSiteOf`), `agent_worker.final_text.v0` marks the settled turn record a cascade notice and
/// the memory receipt hang on (`cascadeModel.turnRecordRunId`), `server.hosted_agent.notice.v1` is
/// the hosted skip line (`noticeAction`). The prefixes are namespaces the server alone writes in:
/// every `agent_worker.*` value is the worker's (`success_props`, `failure_props`, the welcome line),
/// every `server.*` value a server notice (`HOSTED_SKIP_NOTICE_SOURCE`,
/// `SUBSCRIPTION_NOTICE_SOURCE`). `github` has its own rule (`momo_webhook::is_github_owned_prop`);
/// `external_webhook` is written by the webhook route but no reader trusts it.
const SERVER_SOURCE_VALUES: [&str; 2] = ["team_ai", "hermes_gateway"];
/// See [`SERVER_SOURCE_VALUES`].
const SERVER_SOURCE_PREFIXES: [&str; 2] = ["agent_worker.", "server."];
/// #5577 — the namespace of every `schema` value the server writes on a message
/// (`momo.agent_gateway.timeline.v0` — the gateway's turn record, the other half of
/// `turnRecordRunId` — and `momo.work_session.acp_event.v1`). No client or adapter sends a
/// `schema` over REST; the Prime adapter's refinement travels as the top-level `harnessRefine`.
const SERVER_SCHEMA_PREFIX: &str = "momo.";

/// #5577 (ADR-0220 P1·P3; the `source: "github"` precedent, ADR-0205 H-1) — a provenance value
/// under an ordinary key: `source` in [`SERVER_SOURCE_VALUES`] or one of
/// [`SERVER_SOURCE_PREFIXES`], `schema` under [`SERVER_SCHEMA_PREFIX`].
///
/// **Why a client may not write one.** A member's REST props map is its own dictionary, and each of
/// these values is what a client draws a result the server measured off — a turn record with its
/// provider-cascade notice and memory receipt, the helper's 「팀 AI · 모델」 chip and tail, a server
/// notice — while the author line still names the member. (The core also asks the author's kind
/// before drawing, `serverResultAuthor.ts`; this is the server layer of the two.)
///
/// **What happens to a client's.** The entry is dropped and the send stays a 201 with every other
/// key, as `source: "github"`, the server-only kinds and every server-owned key already were. So no
/// adapter learns a new refusal. Matching trims and ignores ASCII case, as the GitHub rule does: the
/// readers compare exactly today, and a spelling a later reader normalises must not reopen the door.
/// A provenance the server never writes (`prime`, `agent_worker` without the dot, `prime.v1`) is the
/// client's own and is kept.
pub fn is_server_provenance_entry(key: &str, value: &str) -> bool {
    let key = key.trim().to_ascii_lowercase();
    let value = value.trim().to_ascii_lowercase();
    match key.as_str() {
        "source" => {
            SERVER_SOURCE_VALUES.contains(&value.as_str())
                || SERVER_SOURCE_PREFIXES
                    .iter()
                    .any(|prefix| value.starts_with(prefix))
        }
        "schema" => value.starts_with(SERVER_SCHEMA_PREFIX),
        _ => false,
    }
}

/// Did the server write this line? The REST route takes these entries out of everything a sender writes, before it is
/// stored. So a line that has one was written here, and so was its `run_id`.
pub fn written_by_the_server(props: &Value) -> bool {
    props.as_object().is_some_and(|entries| {
        entries.iter().any(|(key, value)| {
            value
                .as_str()
                .is_some_and(|value| is_server_provenance_entry(key, value))
        })
    })
}

/// Did the words of this line come out of a turn the server ran itself? The answer of a turn that somebody finished from
/// outside carries a mark too, the gateway's, whether an agent ended it with `oort_run_complete` or an app that takes the
/// jobs of a server in gateway mode did. The run is the right one, but whoever holds the key typed the words, and nobody
/// here knows who that was (ADR-0241 D2). The same goes for what a computer of somebody's sends up
/// (`momo.work_session.acp_event.v1`). So the marks that count are listed, and any other one is taken for such a line.
pub fn worded_by_the_server(props: &Value) -> bool {
    let source = props.get("source").and_then(Value::as_str);
    source.is_some_and(|source| {
        source == "team_ai"
            || SERVER_SOURCE_PREFIXES
                .iter()
                .any(|prefix| source.starts_with(prefix))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Revert: take `run_id` at its word and an agent that names somebody else's run decides whom the report is kept
    /// from, and that the reporter's name is shown.
    #[test]
    fn only_a_mark_of_the_server_makes_a_run_number_believable() {
        for written_here in [
            json!({"source": "agent_worker.final_text.v0", "run_id": "x"}),
            json!({"schema": "momo.agent_gateway.timeline.v0", "source": "hermes_gateway"}),
            json!({"source": "server.subscription_notice"}),
        ] {
            assert!(written_by_the_server(&written_here), "{written_here}");
        }
        for not_proven in [
            json!({}),
            json!(null),
            json!({"run_id": "3f0c2f4e-6a3e-4c39-b2df-6a1b7a0a5c11"}),
            json!({"source": "prime"}),
            json!({"source": "github"}),
            json!({"kind": "completion_report", "title": "source: agent_worker."}),
            json!({"card": {"source": "agent_worker.final_text.v0"}}),
        ] {
            assert!(!written_by_the_server(&not_proven), "{not_proven}");
        }
    }

    /// Revert: let any mark stand for the words as well, and whoever typed an insult into `oort_run_complete` reads who
    /// reported it.
    #[test]
    fn a_line_finished_from_outside_has_the_mark_and_not_the_words_of_the_server() {
        for worked_out_here in [
            json!({"source": "agent_worker.final_text.v0"}),
            json!({"source": "team_ai", "schema": "momo.team_ai.v0"}),
            json!({"source": "server.subscription_notice"}),
        ] {
            assert!(worded_by_the_server(&worked_out_here), "{worked_out_here}");
        }
        for typed_elsewhere in [
            json!({"schema": "momo.agent_gateway.timeline.v0", "source": "hermes_gateway"}),
            json!({"schema": "momo.work_session.acp_event.v1"}),
            json!({"source": "a_mark_that_is_new"}),
            json!({"schema": "momo.agent_worker.v1"}),
            json!({"source": "agent_worker"}),
            json!({}),
            json!(null),
        ] {
            assert!(!worded_by_the_server(&typed_elsewhere), "{typed_elsewhere}");
        }
    }
}
