//! What a model thinks before it writes, and the one limit that has to hold both (#8097).
//!
//! [`ChatRequest::max_tokens`] is the words a request asks for: 1,024 of an agent, 800 of a summary, 40 of a night's
//! verdict. Today's models think first, unasked, and what they think counts against the same limit: 40 are gone before
//! the first word. A model known to do that gets room for it on top. How long it writes is the prompt's to say, as
//! ever, and a name this file does not know goes out with the limit it was given and nothing added.
//!
//! Read 2026-12-28:
//!
//! - A Claude thinks unless told not to from Opus 5, Sonnet 5 and Haiku 5.5 on, and so does every Fable and Mythos:
//!   <https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration>
//! - `effort` is taken from Opus 4.6, Sonnet 4.6 and Haiku 5.5 on, and by every Fable and Mythos; a model that does
//!   not take it answers 400: <https://platform.claude.com/docs/en/build-with-claude/effort>
//! - The room to add at `low` is about 1,024 for a classifier or a chat and 16,000 for documents and agents:
//!   <https://platform.claude.com/docs/en/models/sonnet-5-6/migration-guide>
//! - The reasoning models of api.openai.com refuse `max_tokens`; `max_completion_tokens` counts both:
//!   <https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create>

use crate::provider::{ChatRequest, ProviderEndpoint, ProviderWire};

/// For a model left to its own effort (`medium` or `high`) by a caller that names no room of its own
/// ([`ChatRequest::room`]). Unused room costs nothing.
const ROOM: i32 = 8_192;
/// For one told that little will do.
const ROOM_AT_LOW: i32 = 4_096;

struct Claude {
    thinks: bool,
    takes_effort: bool,
}

/// By whatever name it is served: `claude-sonnet-5-6`, `anthropic.claude-opus-4-20250514-v1:0`,
/// `claude-haiku-4-5@20251001`.
fn claude(model: &str) -> Option<Claude> {
    let model = model.to_ascii_lowercase();
    let mut parts = model
        .split_once("claude-")?
        .1
        .split(|c: char| !c.is_ascii_alphanumeric());
    let family = parts.next()?;
    if matches!(family, "fable" | "mythos") {
        return Some(Claude {
            thinks: true,
            takes_effort: true,
        });
    }
    // Two digits at most: what is longer is a date.
    let mut number = || {
        parts
            .next()
            .filter(|part| part.len() < 3)?
            .parse::<u8>()
            .ok()
    };
    let version = (number()?, number().unwrap_or(0));
    let (thinks_from, effort_from) = match family {
        "opus" | "sonnet" => ((5, 0), (4, 6)),
        "haiku" => ((5, 5), (5, 5)),
        _ => return None,
    };
    Some(Claude {
        thinks: version >= thinks_from,
        takes_effort: version >= effort_from,
    })
}

/// What a request to the Messages API says of its effort: the least one, for work nobody waits for, to a model known
/// to take the word.
pub(crate) fn claude_effort(request: &ChatRequest) -> Option<&'static str> {
    (request.background && claude(&request.model)?.takes_effort).then_some("low")
}

pub(crate) fn claude_room(request: &ChatRequest) -> i32 {
    match claude(&request.model) {
        Some(Claude { thinks: true, .. }) => request.room.unwrap_or(match claude_effort(request) {
            Some(_) => ROOM_AT_LOW,
            None => ROOM,
        }),
        _ => 0,
    }
}

/// The room of a model that thinks and is asked over `/chat/completions` at api.openai.com (the o-series, GPT-5 and
/// later), whose limit goes by another name. `None` everywhere else: what every other host is sent does not change.
pub(crate) fn openai_room(base_url: &str, request: &ChatRequest) -> Option<i32> {
    if momo_settings::preset_at(base_url)?.id != "openai" {
        return None;
    }
    let model = request.model.trim().to_ascii_lowercase();
    let generation = |rest: &str| {
        let digits = rest.split(|c: char| !c.is_ascii_digit()).next()?;
        digits.parse::<u8>().ok()
    };
    let thinks = match model.strip_prefix("gpt-") {
        Some(rest) => generation(rest)? >= 5,
        None => generation(model.strip_prefix('o')?).is_some(),
    };
    thinks.then(|| request.room.unwrap_or(ROOM))
}

/// The most tokens `request` can come back with at `endpoint`, thought and all, where it says `words` when it asks for
/// none in particular. What a budget is asked for before a request goes is what the request then says, and what a call
/// is counted at that was cut off before it told what it cost.
pub(crate) fn output_ceiling(
    endpoint: &ProviderEndpoint,
    request: &ChatRequest,
    words: i32,
) -> i32 {
    let room = match endpoint.wire {
        ProviderWire::AnthropicMessages => claude_room(request),
        ProviderWire::ChatCompletions => openai_room(&endpoint.base_url, request).unwrap_or(0),
        // It sends no limit at all.
        ProviderWire::Responses => 0,
    };
    let words = request.max_tokens.unwrap_or(words).max(1);
    words.saturating_add(room)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::ChatMessage;

    fn asked(model: &str, background: bool) -> ChatRequest {
        ChatRequest {
            provider: None,
            model: model.to_string(),
            messages: vec![ChatMessage::user("q")],
            max_tokens: Some(40),
            room: None,
            background,
            tools: Vec::new(),
            momo_tools: Vec::new(),
        }
    }

    /// Every model the company lists on 2026-12-28 and the names other hosts give them; a name that is not one of
    /// them is given nothing.
    #[test]
    fn a_claude_is_known_by_its_name_and_nothing_is_added_for_a_stranger() {
        // (it thinks unasked, it takes `effort`)
        for (names, thinks, takes_effort) in [
            (
                &[
                    "claude-fable-5-2",
                    "claude-fable-5",
                    "claude-mythos-preview",
                    "claude-opus-5-6",
                    "claude-opus-5",
                    "claude-sonnet-5-6",
                    "claude-sonnet-5",
                    "claude-haiku-5-5",
                    "claude-sonnet-5-6-20261221",
                    "claude-opus-5-20260601",
                    "us.anthropic.claude-opus-5-5-v1:0",
                    "Claude-Sonnet-5.6",
                    "claude-sonnet-6",
                ][..],
                true,
                true,
            ),
            (
                &["claude-opus-4-8", "claude-opus-4-6", "claude-sonnet-4-6"][..],
                false,
                true,
            ),
            (
                &[
                    "claude-haiku-4-5",
                    "claude-haiku-4-5@20251001",
                    "claude-sonnet-4-5-20250929",
                    "claude-opus-4-20250514",
                    "claude-3-7-sonnet-latest",
                    "claude-3-5-haiku-20241022",
                    "claude-sonnet",
                    "claude-",
                    "claude-x",
                    "hermes-agent",
                    "gpt-6.2-sol",
                    "",
                ][..],
                false,
                false,
            ),
        ] {
            for name in names {
                let (waited_for, background) = (asked(name, false), asked(name, true));
                assert_eq!(claude_effort(&waited_for), None, "{name}: a person's turn");
                assert_eq!(
                    claude_effort(&background),
                    takes_effort.then_some("low"),
                    "{name}"
                );
                assert_eq!(
                    claude_room(&waited_for),
                    if thinks { ROOM } else { 0 },
                    "{name}"
                );
                assert_eq!(
                    claude_room(&background),
                    if thinks { ROOM_AT_LOW } else { 0 },
                    "{name}"
                );
            }
        }
    }

    /// The number itself, for everything the server asks a Claude that thinks for, as it is shipped: a clock, a budget and
    /// a ledger go by it. A Claude that does not think is asked for the words and no more.
    #[test]
    fn a_claude_is_asked_for_this_many_tokens() {
        use momo_workspace_actions::team_ai::{MAX_OUTPUT_TOKENS, THOUGHT_TOKENS};
        let config = crate::WorkerConfig::for_target("postgres://unused");
        let memory = &config.memory;
        let with_items = memory.max_output_tokens + crate::extract::ITEMS_OUTPUT_ALLOWANCE;
        let for_whom = [
            ("코메토", MAX_OUTPUT_TOKENS, Some(THOUGHT_TOKENS), 3_000),
            ("an agent", config.max_output_tokens, None, 9_216),
        ];
        let in_the_background = [
            ("a summary with its items", with_items, None, 5_596),
            ("a summary", memory.max_output_tokens, None, 4_896),
            ("a topic", memory.topic_max_output_tokens, None, 4_496),
            (
                "a verdict",
                memory.consolidate_max_output_tokens,
                None,
                4_136,
            ),
        ];
        let all = for_whom.map(|asked| (asked, false)).into_iter();
        for ((what, words, room, sent), background) in
            all.chain(in_the_background.map(|asked| (asked, true)))
        {
            for (model, sent) in [("claude-sonnet-5-6", sent), ("claude-haiku-4-5", words)] {
                let request = ChatRequest {
                    max_tokens: Some(words),
                    room,
                    ..asked(model, background)
                };
                let body = crate::anthropic::build_request_body(&request);
                assert_eq!(body["max_tokens"], sent, "{what} of {model}");
            }
        }
    }

    #[test]
    fn a_model_that_thinks_at_openai_is_known_there_and_only_there() {
        const OPENAI: &str = "https://api.openai.com/v1";
        for name in [
            "gpt-6.2-sol",
            "gpt-5",
            "gpt-5-mini",
            "GPT-6-Luna",
            "o1",
            "o3-mini",
            "o4-mini",
        ] {
            let request = asked(name, false);
            assert_eq!(openai_room(OPENAI, &request), Some(ROOM), "{name}");
            let hurried = ChatRequest {
                room: Some(1_500),
                ..asked(name, false)
            };
            assert_eq!(openai_room(OPENAI, &hurried), Some(1_500), "{name}");
            for elsewhere in [
                "https://openrouter.ai/api/v1",
                "https://api.x.ai/v1",
                "https://api.anthropic.com/v1",
                "https://gateway.example/v1",
                "http://hermes:8642/v1",
            ] {
                let room = openai_room(elsewhere, &request);
                assert_eq!(room, None, "{name} at {elsewhere}");
            }
        }
        for name in [
            "gpt-4o",
            "gpt-4.1-mini",
            "gpt-3.5-turbo",
            "gpt-oss-120b",
            "omni-latest",
            "o",
            "claude-sonnet-5-6",
            "",
        ] {
            assert_eq!(openai_room(OPENAI, &asked(name, false)), None, "{name}");
        }
    }
}
