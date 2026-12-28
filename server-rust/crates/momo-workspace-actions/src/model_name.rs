//! The name a model is asked for by (#8097, ADR-0147 증보 2026-12-28).
//!
//! `agent.model` is `NOT NULL` and 코메토's row needs something in it, so what a job asks for is often not a model at
//! all: `team-ai-default`, `hermes-agent`, `hosted-agent` ([`momo_agent::PLACEHOLDER_MODEL_NAMES`]). A Hermes or a
//! gateway goes by its key and never minds. A company does: it answers 404 to a name that is none of its own, and a
//! server on a company's key was silent until somebody picked a model by hand.
//!
//! One order, for everything the server asks a model for by itself — an agent's answer, 코메토's, the first greeting,
//! the summary with its items, the topics, the night's tidying — and for what 「기본 AI」 says is running:
//!
//! 1. the name that was asked for: the agent's own, or the one picked on its row;
//! 2. where that is a placeholder and a company we know stands at the address ([`momo_settings::PROVIDER_PRESETS`]):
//!    `AGENT_MODEL` if somebody wrote a name there, else the company's own default. `infra/.env.example` ships
//!    `AGENT_MODEL=hermes-agent`, so that it is set says nothing; what it says does;
//! 3. anywhere else, what was asked for, to the letter.

use momo_agent::is_placeholder_model_name;

/// What goes out as `model` to `base_url` for a job that asks for `asked` (blank: `agent_model`, the server's
/// `AGENT_MODEL`).
pub fn model_to_send<'a>(base_url: &str, asked: &'a str, agent_model: &'a str) -> &'a str {
    let asked = if asked.trim().is_empty() {
        agent_model
    } else {
        asked.trim()
    };
    if !is_placeholder_model_name(asked) {
        return asked;
    }
    match momo_settings::preset_at(base_url).and_then(|company| company.default_model) {
        Some(_) if !is_placeholder_model_name(agent_model) => agent_model.trim(),
        Some(default) => default,
        None => asked,
    }
}

/// `model` is a word of ours, and the company at `base_url` would not know it. Nothing asks it for one: this is the
/// last look before a request leaves, for a way that forgot to ask [`model_to_send`].
pub fn is_unknown_there(base_url: &str, model: &str) -> bool {
    is_placeholder_model_name(model)
        && momo_settings::preset_at(base_url).is_some_and(|company| company.default_model.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_agent::PLACEHOLDER_MODEL_NAMES;
    use momo_settings::PROVIDER_PRESETS;

    const CLAUDE: &str = "https://api.anthropic.com/v1";
    const HERMES: &str = "http://hermes:8088/v1";

    #[test]
    fn what_somebody_wrote_goes_out_everywhere() {
        for address in [CLAUDE, HERMES, "https://gateway.example/v1", ""] {
            for agent_model in ["hermes-agent", "claude-haiku-5-5", ""] {
                assert_eq!(
                    model_to_send(address, "claude-opus-5-6", agent_model),
                    "claude-opus-5-6"
                );
            }
        }
        // …a word somebody put into `AGENT_MODEL` for those who asked for nothing in particular
        for asked in ["team-ai-default", "hermes-agent", "Hosted-Agent", " "] {
            assert_eq!(
                model_to_send(CLAUDE, asked, "claude-haiku-5-5"),
                "claude-haiku-5-5"
            );
        }
    }

    /// Whatever is asked for and whatever the server was told, a company hears a model's name.
    #[test]
    fn a_placeholder_never_goes_to_a_company() {
        let ours = PLACEHOLDER_MODEL_NAMES
            .into_iter()
            .chain(["", "  ", "HERMES-AGENT"]);
        for company in PROVIDER_PRESETS {
            for asked in ours.clone() {
                for agent_model in ours.clone() {
                    let name = model_to_send(company.base_url, asked, agent_model);
                    assert_eq!(
                        Some(name),
                        company.default_model,
                        "{asked:?} {agent_model:?}"
                    );
                    assert!(!is_unknown_there(company.base_url, name));
                }
                assert!(is_unknown_there(company.base_url, asked), "{asked:?}");
            }
        }
    }

    /// Hermes and a gateway hear what they heard before there was this order.
    #[test]
    fn anywhere_else_it_goes_out_as_it_was_asked_for() {
        for address in [
            HERMES,
            "https://gateway.example/v1",
            "http://api.anthropic.com/v1",
            "",
        ] {
            for asked in PLACEHOLDER_MODEL_NAMES {
                assert_eq!(model_to_send(address, asked, "claude-haiku-5-5"), asked);
                assert!(!is_unknown_there(address, asked));
            }
            assert_eq!(model_to_send(address, " ", "hermes-agent"), "hermes-agent");
        }
    }
}
