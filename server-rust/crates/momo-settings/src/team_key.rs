//! Does the team AI key open? — the worker's turn-gate verdict (#6772). The api's seat-time record
//! no longer calls this (it would open the row); it uses `key_mask::team_key_opens_from_mask` (#7235).
//!
//! The worker decides a turn in three steps: open the stored `provider_link` singleton, resolve it
//! against the env trio (`resolve_link`), and ask whether the resolved transport is configured. A
//! turn that is not configured calls no model; a welcome posts its static line instead. The roster
//! reports the same fact to every member (the default identity's `asleep` value) from the verdict
//! the server **recorded** with this function (`team_ai_key_opens`, written when the default
//! identity is seated and kept current afterwards) — the roster read itself opens no key row — so
//! the screen and the worker must not disagree about it. This module is that decision **without the
//! worker's cache and without any I/O**: the caller reads the singleton (or knows there is none)
//! and hands it in with the master key, the vault configuration and the env trio its own process
//! runs with.
//!
//! What it does not decide is a read that failed. The worker closes a turn on a cold read error;
//! a failed seat-time read records nothing, and the roster then carries no `asleep` key. Both refuse to claim that the key opens, and neither
//! is this function's call.
//!
//! Nothing here returns, logs or keeps a secret: the answer is one boolean.

use crate::crypto::CryptoError;
use crate::link::{
    decrypt_link, decrypt_link_for_vault, resolve_link, DecryptedProviderLink, ProviderSource,
    StoredProviderLink,
};
use crate::model_vault::{check_absent_master_key, ModelOpenError, ModelVaultConfig};
use crate::provider::{is_unsafe_secret, ProviderConfig};

/// Would a team-key turn find a configured provider right now?
///
/// The same branches, in the same order, as the worker's uncached `resolve_transport` followed by
/// its `transport_is_configured`:
///
/// * no stored row → the env trio decides (`ProviderConfig::key_configured`);
/// * no master key → a confirmed legacy row falls back to env, any other row is closed (`false`);
/// * a confirmed legacy row that will not open with a version error is closed, any other legacy
///   open error falls back to env;
/// * a v2 row whose vault will not open, or whose envelope does not authenticate, is closed;
/// * an opened, usable row wins over env: an OAuth grant counts once its refresh token is there,
///   a bearer counts when it is present and not a placeholder.
pub fn team_key_opens(
    stored: Option<&StoredProviderLink>,
    master_key: Option<&str>,
    vault: &ModelVaultConfig,
    env: &ProviderConfig,
) -> bool {
    let Some(stored) = stored else {
        return env.key_configured();
    };
    let opened: Option<DecryptedProviderLink> = match master_key {
        None => match check_absent_master_key(&stored.envelope, &stored.bearer_ciphertext) {
            Ok(()) => None,
            Err(_) => return false,
        },
        Some(master_key) if stored.is_confirmed_unmigrated() => {
            match decrypt_link(stored, master_key) {
                Ok(link) => Some(link),
                Err(CryptoError::BadVersion) => return false,
                Err(_) => None,
            }
        }
        Some(master_key) => match vault.reader(master_key) {
            Ok(reader) => match decrypt_link_for_vault(stored, &reader) {
                Ok(link) => Some(link),
                Err(ModelOpenError::VaultClosed(_)) => return false,
                Err(ModelOpenError::LegacyUnreadable(_)) => None,
            },
            Err(_) => return false,
        },
    };
    let resolved = resolve_link(env, opened.as_ref());
    match (
        resolved.source,
        opened.filter(DecryptedProviderLink::is_usable),
    ) {
        (ProviderSource::Database, Some(link)) => {
            if link.credential.as_openai_oauth().is_some() {
                return link.credential.is_present();
            }
            let bearer = resolved.config.bearer.trim();
            !bearer.is_empty() && !is_unsafe_secret(bearer)
        }
        _ => env.key_configured(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::seal_bearer;
    use crate::model_vault::ModelEnvelopeColumns;
    use crate::oauth::{LinkCredential, OpenAiOAuthCredential};
    use crate::provider::ProviderMode;
    use uuid::Uuid;

    const MASTER: &str = "team-key-verdict-master";
    const LIVE: &str = "sk-live-0123456789abcdefghij";

    fn env(bearer: &str) -> ProviderConfig {
        ProviderConfig {
            mode: ProviderMode::ExternalHermes,
            base_url: "https://env.example/v1".into(),
            bearer: bearer.into(),
            allow_local_loopback: false,
        }
    }

    fn legacy_row(plaintext: &str) -> StoredProviderLink {
        StoredProviderLink {
            credential_id: Uuid::from_u128(9),
            base_url: "https://link.example/v1".into(),
            bearer_ciphertext: seal_bearer(plaintext, MASTER).expect("seal"),
            mode: "external-hermes".into(),
            provider_format: None,
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        }
    }

    fn vault() -> ModelVaultConfig {
        ModelVaultConfig::default()
    }

    #[test]
    fn with_no_stored_row_the_env_trio_decides() {
        assert!(team_key_opens(None, Some(MASTER), &vault(), &env(LIVE)));
        assert!(!team_key_opens(None, Some(MASTER), &vault(), &env("")));
        // The shipped placeholder is not a key (the worker's `key_configured`).
        assert!(!team_key_opens(
            None,
            None,
            &vault(),
            &ProviderConfig::default()
        ));
    }

    #[test]
    fn an_opened_legacy_bearer_opens_even_when_env_has_none() {
        let row = legacy_row(LIVE);
        assert!(team_key_opens(Some(&row), Some(MASTER), &vault(), &env("")));
    }

    #[test]
    fn a_legacy_row_under_a_rotated_master_key_falls_back_to_env() {
        let row = legacy_row(LIVE);
        assert!(!team_key_opens(
            Some(&row),
            Some("rotated-away"),
            &vault(),
            &env("")
        ));
        assert!(team_key_opens(
            Some(&row),
            Some("rotated-away"),
            &vault(),
            &env(LIVE)
        ));
    }

    #[test]
    fn a_legacy_row_with_no_master_key_falls_back_to_env() {
        let row = legacy_row(LIVE);
        assert!(!team_key_opens(Some(&row), None, &vault(), &env("")));
        assert!(team_key_opens(Some(&row), None, &vault(), &env(LIVE)));
    }

    /// A row that is not a confirmed legacy row never falls back to env when the master key is
    /// missing: the worker closes it (`VAULT_CLOSED_SOURCE`), and so does this verdict.
    #[test]
    fn a_non_legacy_row_without_a_master_key_is_closed_even_with_an_env_key() {
        let mut row = legacy_row(LIVE);
        row.envelope.envelope_format = 2;
        assert!(!team_key_opens(Some(&row), None, &vault(), &env(LIVE)));
    }

    #[test]
    fn a_placeholder_bearer_in_the_link_does_not_open() {
        let row = legacy_row("dev-insecure-hermes-bearer");
        assert!(!team_key_opens(
            Some(&row),
            Some(MASTER),
            &vault(),
            &env("")
        ));
    }

    #[test]
    fn an_oauth_grant_without_an_access_token_opens() {
        let credential = LinkCredential::OpenAiOAuth(Box::new(
            OpenAiOAuthCredential::from_refresh_token("rt-operator"),
        ));
        let row = legacy_row(&credential.to_sealed_plaintext());
        assert!(team_key_opens(Some(&row), Some(MASTER), &vault(), &env("")));
    }
}
