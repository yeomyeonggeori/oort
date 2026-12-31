//! ADR-0251에 따라 실제로 보낼 주소로 허락을 나눠요.

use crate::{preset_at, provider::checked_http_host, same_origin, PROVIDER_PRESETS};
use uuid::Uuid;

pub enum AiDestination<'a> {
    Address(&'a str),
    /// 함께 도는 Hermes는 핀의 제공자까지 확인해요.
    OperatorEnv {
        address: &'a str,
        model_provider: Option<&'a str>,
    },
    /// 주소를 확인할 수 없는 연결에만 써요.
    Connection(Uuid),
    /// 운영자가 직접 처리한다고 밝힌 곳만 여기에 넣어요.
    Local,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiRecipient {
    pub key: String,
    pub label: String,
}

// 핀에 저장할 수 있는 제공자 이름과 같은 규칙이에요 (migration 144).
fn provider_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
}

impl AiRecipient {
    /// 보내는 자료나 받는 곳을 늘릴 때 해당 키의 판만 올려요.
    pub fn notice_version(&self) -> Option<i32> {
        (self.key != "local").then_some(1)
    }

    /// 연결이 사라진 뒤에도 본인이 끌 수 있게 저장한 키에서 이름을 찾아요.
    pub fn from_key(key: &str) -> Option<Self> {
        let label = match key {
            "company:openai" => "OpenAI",
            "company:anthropic" => "Anthropic",
            "company:xai" => "xAI",
            "company:openrouter" => "OpenRouter",
            "local" => "우리 서버",
            _ if key.starts_with("connection:") => {
                Uuid::parse_str(key.strip_prefix("connection:")?).ok()?;
                "바깥 연결"
            }
            _ => {
                let name = key.strip_prefix("host:")?;
                let host = match name.split_once('+') {
                    Some((host, provider)) if provider_name(provider) => host,
                    Some(_) => return None,
                    None => name,
                };
                if host.is_empty()
                    || host.len() > 253
                    || !(host.parse::<std::net::Ipv6Addr>().is_ok()
                        || host
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)))
                {
                    return None;
                }
                name
            }
        };
        Some(Self {
            key: key.to_owned(),
            label: label.to_owned(),
        })
    }
}

/// 제품이나 모델은 보지 않아요. 주소를 읽지 못했다면 직접 처리한다고 짐작하지 않아요.
pub fn resolve_ai_recipient(destination: AiDestination<'_>) -> Option<AiRecipient> {
    let key = match destination {
        AiDestination::Local => "local".to_owned(),
        AiDestination::Connection(id) => format!("connection:{id}"),
        AiDestination::OperatorEnv {
            address,
            model_provider,
        } => {
            let host = checked_http_host(address)?;
            match model_provider {
                None | Some("") => format!("host:{host}"),
                Some(provider) if provider_name(provider) => {
                    let id = if provider == "openai-codex" {
                        "openai"
                    } else {
                        provider
                    };
                    match PROVIDER_PRESETS.iter().find(|preset| preset.id == id) {
                        Some(preset) => format!("company:{}", preset.id),
                        None => format!("host:{host}+{provider}"),
                    }
                }
                Some(_) => return None,
            }
        }
        AiDestination::Address(address) => {
            let host = checked_http_host(address)?;
            if same_origin("https://chatgpt.com", address) {
                "company:openai".to_owned()
            } else if let Some(company) = preset_at(address) {
                format!("company:{}", company.id)
            } else {
                format!("host:{host}")
            }
        }
    };
    AiRecipient::from_key(&key)
}

/// 공간을 묶은 거래에서 매번 확인해요. 읽지 못하면 보내지 않고 오류를 넘겨요.
pub async fn ai_consent_is_on_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
) -> Result<bool, momo_db::DbError> {
    Ok(
        momo_db::sqlx::query_scalar("SELECT public.ai_consent_phase($1) = 'on'")
            .bind(workspace_id)
            .fetch_one(conn)
            .await?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(address: &str) -> AiRecipient {
        resolve_ai_recipient(AiDestination::Address(address)).unwrap()
    }

    #[test]
    fn chatgpt_maps_to_openai() {
        assert_eq!(
            at("https://CHATGPT.com:443/backend-api"),
            at("https://api.openai.com/v1")
        );
        assert_eq!(
            at("https://chatgpt.com.example/").key,
            "host:chatgpt.com.example"
        );
        assert_eq!(at("https://chatgpt.com:8443").key, "host:chatgpt.com");
    }

    #[test]
    fn guest_sees_host_only() {
        let recipient = at("https://AI.example:9443/private?key=value#hidden");
        assert_eq!(recipient.key, "host:ai.example");
        assert_eq!(recipient.label, "ai.example");
        assert!(resolve_ai_recipient(AiDestination::Address("invalid")).is_none());
    }

    #[test]
    fn product_is_not_company() {
        assert_eq!(
            at("https://openrouter.ai/api/openai").key,
            "company:openrouter"
        );
        assert_eq!(at("https://api.anthropic.com").label, "Anthropic");
        assert_eq!(at("https://api.x.ai").label, "xAI");
        assert_eq!(at("http://localhost:8181").key, "host:localhost");
        assert_eq!(
            resolve_ai_recipient(AiDestination::Local)
                .unwrap()
                .notice_version(),
            None
        );
    }

    #[test]
    fn ambiguous_address_has_no_recipient() {
        for url in [
            r"https://a.example\@api.openai.com/v1",
            r"https://api.openai.com/a\b",
            "https://id:pw@api.openai.com",
            "https://@api.openai.com",
            "https://api.openai.com/\t",
            "https://api%2eopenai.com/v1",
            "https://예시.example/v1",
            "https://a.example:65536",
        ] {
            assert!(
                resolve_ai_recipient(AiDestination::Address(url)).is_none(),
                "{url}"
            );
            assert!(
                crate::validated_base_url(url, "production", false).is_err(),
                "{url}"
            );
        }
        assert!(crate::validated_base_url("https://a.example/%20", "production", false).is_err());
        assert_eq!(
            at("https://xn--vv4b11d.example").key,
            "host:xn--vv4b11d.example"
        );
    }

    #[test]
    fn hermes_follows_the_pinned_provider() {
        let pinned = |provider| {
            resolve_ai_recipient(AiDestination::OperatorEnv {
                address: "https://api.openai.com/v1",
                model_provider: provider,
            })
        };
        assert_eq!(pinned(None).unwrap().key, "host:api.openai.com");
        assert_eq!(pinned(Some("openai-codex")).unwrap().key, "company:openai");
        for p in PROVIDER_PRESETS {
            assert_eq!(pinned(Some(p.id)), Some(at(p.base_url)));
        }
        let other = pinned(Some("other-1")).unwrap();
        assert_eq!(other.key, "host:api.openai.com+other-1");
        assert_eq!(AiRecipient::from_key(&other.key), Some(other));
        for name in ["not/valid", "+", "name+part", "bad@host"] {
            assert!(pinned(Some(name)).is_none());
        }
    }
}
