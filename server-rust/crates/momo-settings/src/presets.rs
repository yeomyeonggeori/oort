//! BYOK provider presets for the AI 연결 surface (#2872).
//!
//! A preset is a **starting point** for the operator's form — a known base URL
//! and the wire format it speaks — never a second storage path: the operator
//! still saves an ordinary `provider_link` row through `PUT /v1/provider/link`,
//! the base URL still passes [`crate::validated_base_url`], and the key is still
//! sealed. Nothing here is a credential.
//!
//! Base URLs are the providers' documented API roots (runtime-unverified — no
//! call to any of them is made by this repo's tests):
//!
//! | id | wire | base URL | path the worker appends |
//! |---|---|---|---|
//! | `openai` | chat/completions | `https://api.openai.com/v1` | `/chat/completions` |
//! | `anthropic` | Anthropic Messages | `https://api.anthropic.com/v1` | `/messages` |
//! | `xai` | chat/completions | `https://api.x.ai/v1` | `/chat/completions` |
//! | `openrouter` | chat/completions | `https://openrouter.ai/api/v1` | `/chat/completions` |
//!
//! ## The model nobody had to pick (#8097, ADR-0147 증보 2026-12-28)
//!
//! A company answers only to the names of its own models, so a server that stands on its key has to know one:
//! [`ProviderPreset::default_model`], the everyday model in the middle of the company's range. It is **one fixed
//! name, changed here by hand**. A new generation can take its questions in another shape, and a server that
//! followed the company's list would find that out from the people it stopped answering. Read on the companies' own
//! pages on 2026-12-28, and `runtime-unverified` like the rest:
//!
//! | name | where |
//! |---|---|
//! | `claude-sonnet-5-6` | <https://platform.claude.com/docs/en/models/sonnet-5-6/overview> |
//! | `gpt-6.2-sol` | <https://developers.openai.com/api/docs/guides/model-selection> |
//! | `grok-4.7` | <https://docs.x.ai/docs/models> |
//! | `anthropic/claude-sonnet-5.6` | <https://openrouter.ai/api/v1/models> |

use serde::Serialize;

/// The request/response format a key-based link speaks. The wire is chosen by
/// the sealed credential kind (`LinkCredential::AnthropicKey` ⇒ Anthropic);
/// this enum is the form-level name for that choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderFormat {
    /// OpenAI-compatible `POST {base}/chat/completions` (every legacy link).
    Openai,
    /// Anthropic Messages `POST {base}/messages`, `x-api-key` header.
    Anthropic,
}

impl ProviderFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            ProviderFormat::Openai => "openai",
            ProviderFormat::Anthropic => "anthropic",
        }
    }

    /// `None`/blank ⇒ `openai`, the format every existing client sends
    /// implicitly. An unknown value is `None` so the route answers 400 rather
    /// than guessing a wire.
    pub fn from_label(raw: Option<&str>) -> Option<ProviderFormat> {
        match raw.map(str::trim).filter(|value| !value.is_empty()) {
            None => Some(ProviderFormat::Openai),
            Some(value) => match value.to_ascii_lowercase().as_str() {
                "openai" => Some(ProviderFormat::Openai),
                "anthropic" => Some(ProviderFormat::Anthropic),
                _ => None,
            },
        }
    }
}

/// One preset row, serialized as-is into the link response.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPreset {
    pub id: &'static str,
    pub label: &'static str,
    pub base_url: &'static str,
    pub format: ProviderFormat,
    /// The model asked for while nobody has picked one (see the module docs). The clients are not told it here: what
    /// a row runs on is what `GET /v1/provider/default-ai` answers.
    #[serde(skip)]
    pub default_model: Option<&'static str>,
}

/// The company whose API stands at `base_url` — by its origin, the boundary a key is given for: another path on it is
/// still the company, `http` or a host that only looks like it is not.
pub fn preset_at(base_url: &str) -> Option<ProviderPreset> {
    PROVIDER_PRESETS
        .into_iter()
        .find(|preset| crate::same_origin(preset.base_url, base_url))
}

pub const PROVIDER_PRESETS: [ProviderPreset; 4] = [
    ProviderPreset {
        id: "openai",
        label: "OpenAI",
        base_url: "https://api.openai.com/v1",
        format: ProviderFormat::Openai,
        default_model: Some("gpt-6.2-sol"),
    },
    ProviderPreset {
        id: "anthropic",
        label: "Anthropic (Claude)",
        base_url: "https://api.anthropic.com/v1",
        format: ProviderFormat::Anthropic,
        default_model: Some("claude-sonnet-5-6"),
    },
    ProviderPreset {
        id: "xai",
        label: "xAI (Grok)",
        base_url: "https://api.x.ai/v1",
        format: ProviderFormat::Openai,
        default_model: Some("grok-4.7"),
    },
    ProviderPreset {
        id: "openrouter",
        label: "OpenRouter",
        base_url: "https://openrouter.ai/api/v1",
        format: ProviderFormat::Openai,
        // Through a chat/completions wire this one also takes tools, which 코메토 always sends; the company's
        // own pages say `gpt-6.2-sol` calls tools only through its Responses API.
        default_model: Some("anthropic/claude-sonnet-5.6"),
    },
];

#[cfg(test)]
mod tests {
    use super::*;

    /// A preset the write gate refuses would be a button that cannot be saved.
    #[test]
    fn every_preset_passes_the_write_gate_unchanged() {
        for preset in PROVIDER_PRESETS {
            assert_eq!(
                crate::validated_base_url(preset.base_url, "production", false).expect(preset.id),
                preset.base_url,
                "{} must already be in stored (normalised) form",
                preset.id
            );
        }
        let ids: Vec<_> = PROVIDER_PRESETS.iter().map(|preset| preset.id).collect();
        assert_eq!(ids, ["openai", "anthropic", "xai", "openrouter"]);
    }

    /// The name is asked for by whoever stands at that company's address, however the address was typed, and by nobody
    /// else: a host that only looks like it gets no key and no name of theirs.
    #[test]
    fn a_company_is_known_by_its_origin() {
        let named = |url: &str| preset_at(url).and_then(|preset| preset.default_model);
        for preset in PROVIDER_PRESETS {
            assert_eq!(preset_at(preset.base_url), Some(preset));
            assert_eq!(named(preset.base_url), preset.default_model);
        }
        for (address, name) in [
            ("https://api.anthropic.com", Some("claude-sonnet-5-6")),
            ("https://api.anthropic.com/v1/", Some("claude-sonnet-5-6")),
            (
                "https://api.anthropic.com:443/v1",
                Some("claude-sonnet-5-6"),
            ),
            ("https://API.anthropic.com/v1", Some("claude-sonnet-5-6")),
            ("http://api.anthropic.com/v1", None),
            ("https://api.anthropic.com:8443/v1", None),
            ("https://api.anthropic.com.example/v1", None),
            ("https://claude.example/api.anthropic.com/v1", None),
            ("https://api.anthropic.com@claude.example/v1", None),
            ("https://gateway.example/v1", None),
            ("http://127.0.0.1:8088/v1", None),
            ("", None),
        ] {
            assert_eq!(named(address), name, "{address}");
        }
    }

    #[test]
    fn the_format_label_defaults_to_openai_and_refuses_the_unknown() {
        assert_eq!(
            ProviderFormat::from_label(None),
            Some(ProviderFormat::Openai)
        );
        assert_eq!(
            ProviderFormat::from_label(Some(" ")),
            Some(ProviderFormat::Openai)
        );
        assert_eq!(
            ProviderFormat::from_label(Some("Anthropic")),
            Some(ProviderFormat::Anthropic)
        );
        assert_eq!(ProviderFormat::from_label(Some("gemini")), None);
        assert_eq!(
            serde_json::to_value(PROVIDER_PRESETS[1]).unwrap(),
            serde_json::json!({
                "id": "anthropic",
                "label": "Anthropic (Claude)",
                "baseUrl": "https://api.anthropic.com/v1",
                "format": "anthropic",
            })
        );
    }
}
