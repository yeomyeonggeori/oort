use super::{env, ConfigError};

/// LiveKit token issuer settings. The API secret is intentionally private and
/// the hand-written Debug implementation never prints credentials.
#[derive(Clone, PartialEq, Eq)]
pub struct LiveKitConfig {
    api_key: String,
    api_secret: String,
    pub url: String,
}

impl LiveKitConfig {
    pub fn parse(
        api_key: Option<&str>,
        api_secret: Option<&str>,
        url: Option<&str>,
    ) -> Option<Self> {
        let api_key = nonempty(api_key)?;
        let api_secret = nonempty(api_secret)?;
        let url = nonempty(url)?;
        let uri: axum::http::Uri = url.parse().ok()?;
        let valid_scheme = uri.scheme_str().is_some_and(|scheme| {
            ["http", "https", "ws", "wss"]
                .iter()
                .any(|candidate| scheme.eq_ignore_ascii_case(candidate))
        });
        if !valid_scheme || uri.host().is_none() {
            return None;
        }
        Some(LiveKitConfig {
            api_key: api_key.to_string(),
            api_secret: api_secret.to_string(),
            url: url.to_string(),
        })
    }

    /// [`Self::parse`] plus ADR-0122 증보 2026-11-30 D-H11 2 (#6235 ④). A
    /// complete unit whose URL is plaintext to anything but a loopback or
    /// private-range IP or a single-label service name is a boot error, not a
    /// quietly closed huddle: the grant would cross the network in clear text.
    /// Incomplete or malformed input stays `Ok(None)` — huddles off, the rest
    /// of the server boots exactly as before.
    pub fn checked(
        api_key: Option<&str>,
        api_secret: Option<&str>,
        url: Option<&str>,
    ) -> Result<Option<Self>, ConfigError> {
        let Some(config) = Self::parse(api_key, api_secret, url) else {
            return Ok(None);
        };
        if !momo_messaging::huddle::livekit_url_transport_allowed(&config.url) {
            return Err(ConfigError::InvalidSecurity(
                "MOMO_LIVEKIT_URL must be wss:// or https:// unless it names a loopback or \
                 private-range IP or a single-label service name (ADR-0122 증보 D-H11)",
            ));
        }
        Ok(Some(config))
    }

    pub fn from_env() -> Result<Option<Self>, ConfigError> {
        let api_key = env("MOMO_LIVEKIT_API_KEY");
        let api_secret = env("MOMO_LIVEKIT_API_SECRET");
        let url = env("MOMO_LIVEKIT_URL");
        Self::checked(api_key.as_deref(), api_secret.as_deref(), url.as_deref())
    }

    pub fn api_key(&self) -> &str {
        &self.api_key
    }

    pub fn api_secret(&self) -> &str {
        &self.api_secret
    }
}

impl std::fmt::Debug for LiveKitConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("LiveKitConfig")
            .field("api_key_configured", &true)
            .field("api_secret", &"<redacted>")
            // The URL may include credentials or a signed query.
            .field("url", &"<redacted>")
            .finish()
    }
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn livekit_is_configured_only_as_a_complete_valid_unit() {
        assert!(LiveKitConfig::parse(None, None, None).is_none());
        assert!(LiveKitConfig::parse(Some("key"), Some("secret"), None).is_none());
        assert!(
            LiveKitConfig::parse(Some("key"), Some("secret"), Some("localhost:7880")).is_none()
        );
        assert!(
            LiveKitConfig::parse(Some("key"), Some("secret"), Some("ftp://livekit:7880")).is_none()
        );
        let config = LiveKitConfig::parse(
            Some(" key "),
            Some(" secret "),
            Some("ws://livekit.example:7880"),
        )
        .expect("complete LiveKit config");
        assert_eq!(config.api_key(), "key");
        assert_eq!(config.api_secret(), "secret");
        assert_eq!(config.url, "ws://livekit.example:7880");
        assert!(
            LiveKitConfig::parse(Some("key"), Some("secret"), Some("WSS://livekit.example"))
                .is_some()
        );
    }

    /// #6235 ④: a complete unit pointing plaintext outside refuses to boot;
    /// without huddles configured the same URL changes nothing.
    #[test]
    fn livekit_outside_plaintext_url_refuses_to_boot_and_an_unset_huddle_still_boots() {
        let outside = Some("ws://media.example.com:7880");
        assert!(matches!(
            LiveKitConfig::checked(Some("key"), Some("secret"), outside),
            Err(ConfigError::InvalidSecurity(_))
        ));
        assert!(matches!(
            LiveKitConfig::checked(None, None, outside),
            Ok(None)
        ));
        assert!(matches!(LiveKitConfig::checked(None, None, None), Ok(None)));
        for allowed in [
            "ws://127.0.0.1:7880",
            "ws://192.168.0.20:7880",
            "http://livekit:7880",
            "wss://media.example.com",
        ] {
            assert!(
                matches!(
                    LiveKitConfig::checked(Some("key"), Some("secret"), Some(allowed)),
                    Ok(Some(_))
                ),
                "{allowed}"
            );
        }
    }

    #[test]
    fn livekit_debug_never_prints_credentials() {
        let config = LiveKitConfig::parse(
            Some("public-but-redacted-key"),
            Some("super-secret-livekit-value"),
            Some("wss://livekit.example?token=private-query"),
        )
        .unwrap();
        let rendered = format!("{config:?}");
        assert!(!rendered.contains("public-but-redacted-key"), "{rendered}");
        assert!(
            !rendered.contains("super-secret-livekit-value"),
            "{rendered}"
        );
        assert!(!rendered.contains("private-query"), "{rendered}");
        assert!(rendered.contains("api_key_configured: true"), "{rendered}");
    }

    #[test]
    fn checked_disables_incomplete_or_malformed_settings_and_trims_valid_values() {
        let key = Some(" key ");
        let secret = Some(" secret ");
        let url = Some(" https://media.example.com ");
        for (key, secret, url) in [
            (None, secret, url),
            (key, None, url),
            (key, secret, None),
            (Some(" "), secret, url),
            (key, Some(" "), url),
            (key, secret, Some(" ")),
            (key, secret, Some("wss://")),
            (key, secret, Some("ftp://media.example.com")),
        ] {
            assert!(matches!(LiveKitConfig::checked(key, secret, url), Ok(None)));
        }

        let config = LiveKitConfig::checked(key, secret, url).unwrap().unwrap();
        assert_eq!(config.api_key(), "key");
        assert_eq!(config.api_secret(), "secret");
        assert_eq!(config.url, "https://media.example.com");
    }
}
