//! The team's image key as the worker's internal door opens it for the photo emoji — ADR-0228 D4
//! 금1 ②-2b (#7223). Moved here from the API's photo route: the API asks the door which company a
//! photo would go to and asks it to draw, and never opens a model envelope itself.
//!
//! The rules are the ones the route had: the head (the operator's database link, or the
//! environment trio when there is none) and then every enabled fallback, keeping only a plain API
//! key for a real image provider; a new-format error closes the whole request and never falls
//! back to the old column, the environment key or a fallback hop.

use momo_db::{with_worker_workspace_key_tx, PgPool};
use momo_image_model::{ImageModelConfig, ImageModelTarget};
use momo_settings::chain::DecryptedChainEntry;
use momo_settings::{
    check_absent_master_key_with_policy, decrypt_chain_entry_for_vault, decrypt_link_for_vault,
    is_unsafe_secret, open_workspace_team_key_for_vault, read_chain, read_link,
    read_model_rate_card_in_tx, read_workspace_team_keys_for_worker_in_tx, resolve_link,
    DecryptedProviderLink, LinkCredential, ModelAllowance, ModelOpenError, ModelVaultConfig,
    ProviderConfig, ProviderMode, ProviderSource, StoredChainEntry, StoredProviderLink,
    WorkspaceTeamSlotKind,
};
use uuid::Uuid;

/// A model envelope the door must not open past: the request is closed (`model_vault_closed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PhotoKeysClosed;

/// Why no target came back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PhotoKeyError {
    Closed,
    Read,
}

/// One opened team key that might reach an image model. `Debug` is by hand, like the target's: the
/// key is a live credential.
#[derive(Clone, PartialEq, Eq)]
struct KeyCandidate {
    base_url: String,
    key: String,
    mode: ProviderMode,
    allowed_models: Vec<String>,
}

impl std::fmt::Debug for KeyCandidate {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("KeyCandidate")
            .field(
                "base_url",
                &momo_settings::redacted_endpoint_label(&self.base_url),
            )
            .field("key", &"<redacted>")
            .field("mode", &self.mode)
            .field("allowed_models", &self.allowed_models)
            .finish()
    }
}

/// The team's keys in cascade order — the head (the operator's database link, or the environment
/// trio when there is none) and then every enabled fallback — keeping only what is a plain API key:
/// an OAuth grant or an Anthropic key never draws pictures, and a placeholder is not a key.
fn key_candidates(
    env: &ProviderConfig,
    link: Option<&DecryptedProviderLink>,
    chain: &[momo_settings::chain::DecryptedChainEntry],
) -> Vec<KeyCandidate> {
    let mut out = Vec::new();
    let mut push = |base_url: &str, key: &str, mode: ProviderMode| {
        if !key.trim().is_empty() && !is_unsafe_secret(key) {
            out.push(KeyCandidate {
                base_url: base_url.to_string(),
                key: key.to_string(),
                mode,
                allowed_models: Vec::new(),
            });
        }
    };
    let head = resolve_link(env, link);
    match (head.source, link) {
        (ProviderSource::Database, Some(link)) => {
            if let LinkCredential::Bearer(key) = &link.credential {
                push(&link.base_url, key, link.mode);
            }
        }
        _ => push(&head.config.base_url, &head.config.bearer, head.config.mode),
    }
    let plain = |entry: &&DecryptedChainEntry| {
        entry.enabled && !matches!(entry.credential, LinkCredential::AnthropicKey(_))
    };
    for entry in chain.iter().filter(plain) {
        if let LinkCredential::Bearer(key) = LinkCredential::parse(&entry.bearer) {
            push(&entry.base_url, &key, entry.mode);
        }
    }
    out
}

/// The first key that reaches a real provider this crate can draw with and permits the final image
/// model (`allowed_models`). A hop in a mock mode is not a provider.
fn pick_target(config: &ImageModelConfig, keys: Vec<KeyCandidate>) -> Option<ImageModelTarget> {
    keys.into_iter()
        .filter(|candidate| candidate.mode == ProviderMode::ExternalHermes)
        .find_map(|candidate| {
            let (provider, base) = config.provider_for(&candidate.base_url)?;
            let model = config.model_for(provider);
            if !candidate.allowed_models.is_empty() {
                let allowance = ModelAllowance::AllowList(candidate.allowed_models);
                if !allowance.allows(model) {
                    return None;
                }
            }
            Some(ImageModelTarget {
                provider,
                base_url: base,
                api_key: candidate.key,
                model: model.to_string(),
            })
        })
}

#[cfg(test)]
pub(crate) fn open_photo_team_keys(
    master: Option<&str>,
    vault_cfg: &ModelVaultConfig,
    stored: Option<&StoredProviderLink>,
    chain: &[StoredChainEntry],
) -> Result<(Option<DecryptedProviderLink>, Vec<DecryptedChainEntry>), PhotoKeysClosed> {
    open_photo_team_keys_with_policy(master, vault_cfg, stored, chain, true)
}

pub(crate) fn open_photo_team_keys_with_policy(
    master: Option<&str>,
    vault_cfg: &ModelVaultConfig,
    stored: Option<&StoredProviderLink>,
    chain: &[StoredChainEntry],
    legacy_read_enabled: bool,
) -> Result<(Option<DecryptedProviderLink>, Vec<DecryptedChainEntry>), PhotoKeysClosed> {
    let closed_err = || PhotoKeysClosed;
    let Some(master) = master else {
        if stored.is_some_and(|row| {
            check_absent_master_key_with_policy(
                &row.envelope,
                &row.bearer_ciphertext,
                legacy_read_enabled,
            )
            .is_err()
        }) || chain.iter().any(|entry| {
            entry.enabled
                && check_absent_master_key_with_policy(
                    &entry.envelope,
                    &entry.bearer_ciphertext,
                    legacy_read_enabled,
                )
                .is_err()
        }) {
            return Err(closed_err());
        }
        return Ok((None, Vec::new()));
    };
    let reader = vault_cfg
        .reader(master)
        .map(|r| r.with_legacy_read_enabled(legacy_read_enabled))
        .map_err(|error| {
            tracing::error!(%error, "photo door: model vault reader unavailable");
            PhotoKeysClosed
        })?;

    let link = match stored {
        Some(stored) => match decrypt_link_for_vault(stored, &reader) {
            Ok(link) => Some(link),
            Err(ModelOpenError::LegacyUnreadable(_)) => None,
            Err(ModelOpenError::VaultClosed(error)) => {
                tracing::error!(%error, "photo door: primary model vault envelope closed");
                return Err(closed_err());
            }
        },
        None => None,
    };

    let mut decrypted_chain = Vec::new();
    for entry in chain.iter().filter(|entry| entry.enabled) {
        match decrypt_chain_entry_for_vault(entry, &reader) {
            Ok(hop) => decrypted_chain.push(hop),
            Err(ModelOpenError::LegacyUnreadable(_)) => {}
            Err(ModelOpenError::VaultClosed(error)) => {
                tracing::error!(
                    position = entry.position,
                    %error,
                    "photo door: backup hop model vault envelope closed"
                );
                return Err(closed_err());
            }
        }
    }
    Ok((link, decrypted_chain))
}

/// Read and open the team keys, and choose the one the image model is asked with. `Ok(None)` is
/// 「no image model is connected」.
pub(crate) async fn read_photo_target_with_policy(
    pool: &PgPool,
    master: Option<&str>,
    vault_cfg: &ModelVaultConfig,
    env: &ProviderConfig,
    images: &ImageModelConfig,
    legacy_read_enabled: bool,
) -> Result<Option<ImageModelTarget>, PhotoKeyError> {
    let mut tx = pool.begin().await.map_err(|_| PhotoKeyError::Read)?;
    let stored = read_link(&mut tx).await.map_err(|_| PhotoKeyError::Read)?;
    let chain = read_chain(&mut tx).await.map_err(|_| PhotoKeyError::Read)?;
    let _ = tx.rollback().await;
    let (link, chain) = open_photo_team_keys_with_policy(
        master,
        vault_cfg,
        stored.as_ref(),
        &chain,
        legacy_read_enabled,
    )
    .map_err(|PhotoKeysClosed| PhotoKeyError::Closed)?;
    Ok(pick_target(
        images,
        key_candidates(env, link.as_ref(), &chain),
    ))
}

/// Workspace-aware photo target selection (ADR-0228 D3/D4 발1 #7794):
/// * If `workspace_id` has NO registered workspace team keys, falls through to the existing
///   installation-key path (`read_photo_target`) unchanged whether `issuance_enabled` is on or off.
/// * If `workspace_id` HAS registered workspace team keys:
///   - When `issuance_enabled == false`, returns `Ok(None)` (0 workspace key sends, 0 install fallback).
///   - When `issuance_enabled == true`, considers ONLY active enabled workspace team keys with
///     `use_team_agent_reply == true` (never falls back to installation keys).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn read_photo_target_for_workspace(
    pool: &PgPool,
    workspace_id: Uuid,
    issuance_enabled: bool,
    master: Option<&str>,
    vault_cfg: &ModelVaultConfig,
    env: &ProviderConfig,
    images: &ImageModelConfig,
    legacy_read_enabled: bool,
) -> Result<Option<ImageModelTarget>, PhotoKeyError> {
    let ws_keys = with_worker_workspace_key_tx(pool, workspace_id, move |conn| {
        Box::pin(async move { read_workspace_team_keys_for_worker_in_tx(conn, workspace_id).await })
    })
    .await
    .map_err(|_| PhotoKeyError::Read)?;

    if ws_keys.is_empty() {
        return read_photo_target_with_policy(
            pool,
            master,
            vault_cfg,
            env,
            images,
            legacy_read_enabled,
        )
        .await;
    }
    if !issuance_enabled {
        return Ok(None);
    }
    let Some(master) = master else {
        return Err(PhotoKeyError::Closed);
    };
    let reader = vault_cfg
        .reader(master)
        .map(|r| r.with_legacy_read_enabled(legacy_read_enabled))
        .map_err(|_| PhotoKeyError::Closed)?;

    let mut sorted: Vec<&momo_settings::StoredWorkspaceTeamKey> = ws_keys.iter().collect();
    sorted.sort_by_key(|row| {
        let is_fallback = u8::from(row.meta.slot_kind != WorkspaceTeamSlotKind::Primary);
        (is_fallback, row.meta.position)
    });

    let mut keys = Vec::new();
    for row in sorted {
        if row.meta.is_revoked() || !row.meta.enabled || !row.meta.usage_flags.team_agent_reply {
            continue;
        }
        let Some((provider, _)) = images.provider_for(&row.meta.base_url) else {
            continue;
        };
        let image_model = images.model_for(provider);
        if !row.meta.allowed_models.is_empty() {
            let allowance = ModelAllowance::AllowList(row.meta.allowed_models.clone());
            if !allowance.allows(image_model) {
                continue;
            }
        }
        if row.meta.is_direct_url {
            let check_model = image_model.to_string();
            let priced = with_worker_workspace_key_tx(pool, workspace_id, move |conn| {
                let check_model = check_model.clone();
                Box::pin(async move {
                    read_model_rate_card_in_tx(conn, workspace_id, &check_model).await
                })
            })
            .await
            .map_err(|_| PhotoKeyError::Read)?
            .is_some();
            if !priced {
                // ADR-0228 D4 (#7794): direct-URL team key without a known rate card for the final
                // image model produces 0 transmissions.
                return Ok(None);
            }
        }
        let opened = open_workspace_team_key_for_vault(row, &reader).map_err(|error| {
            tracing::error!(
                key_id = %row.meta.id,
                %error,
                "photo door: workspace team key vault envelope closed"
            );
            PhotoKeyError::Closed
        })?;
        if let LinkCredential::Bearer(key) = &opened.credential {
            if !key.trim().is_empty() && !is_unsafe_secret(key) {
                keys.push(KeyCandidate {
                    base_url: row.meta.base_url.clone(),
                    key: key.clone(),
                    mode: ProviderMode::ExternalHermes,
                    allowed_models: row.meta.allowed_models.clone(),
                });
            }
        }
    }
    Ok(pick_target(images, keys))
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_image_model::ImageProvider;
    use uuid::Uuid;

    fn env(base: &str, bearer: &str, mode: ProviderMode) -> ProviderConfig {
        ProviderConfig {
            mode,
            base_url: base.into(),
            bearer: bearer.into(),
            allow_local_loopback: false,
        }
    }

    fn link(base: &str, credential: LinkCredential, mode: ProviderMode) -> DecryptedProviderLink {
        DecryptedProviderLink {
            base_url: base.into(),
            bearer: credential.presentable_bearer().to_string(),
            credential,
            mode,
            updated_by_member_id: None,
            updated_at_ms: 0,
        }
    }

    fn hop(base: &str, bearer: &str, mode: ProviderMode, enabled: bool) -> DecryptedChainEntry {
        DecryptedChainEntry {
            id: Uuid::new_v4(),
            position: 1,
            base_url: base.into(),
            bearer: bearer.into(),
            credential: LinkCredential::Bearer(bearer.to_string()),
            mode,
            enabled,
        }
    }

    const REAL: &str = "sk-live-real-looking-key-0001";

    fn picked(
        env: &ProviderConfig,
        link: Option<&DecryptedProviderLink>,
        chain: &[DecryptedChainEntry],
    ) -> Option<ImageModelTarget> {
        pick_target(
            &ImageModelConfig::default(),
            key_candidates(env, link, chain),
        )
    }

    #[test]
    fn the_database_link_is_the_head_and_the_environment_is_only_what_there_is_without_one() {
        let nothing = env(
            "http://localhost:8088/v1",
            "dev-insecure-hermes-bearer",
            ProviderMode::LocalMock,
        );
        // No link, a placeholder in the environment: no model.
        assert!(picked(&nothing, None, &[]).is_none());
        // The environment trio is a real OpenAI key: that is the team key.
        let from_env = env(
            "https://api.openai.com/v1",
            REAL,
            ProviderMode::ExternalHermes,
        );
        let target = picked(&from_env, None, &[]).expect("an environment key counts");
        assert_eq!(target.provider, ImageProvider::OpenAi);
        assert_eq!(target.api_key, REAL);
        assert_eq!(target.base_url, momo_image_model::OPENAI_BASE);
        assert_eq!(target.model, momo_image_model::DEFAULT_OPENAI_MODEL);
        // A usable database link beats it: Gemini now, and the environment key is not used.
        let gemini = link(
            "https://generativelanguage.googleapis.com/v1beta/openai",
            LinkCredential::Bearer("AIza-team-gemini-key-0002".into()),
            ProviderMode::ExternalHermes,
        );
        let target = picked(&from_env, Some(&gemini), &[]).unwrap();
        assert_eq!(target.provider, ImageProvider::Gemini);
        assert_eq!(target.api_key, "AIza-team-gemini-key-0002");
        assert_eq!(target.base_url, momo_image_model::GEMINI_BASE);
    }

    #[test]
    fn only_a_plain_api_key_for_one_of_the_two_providers_in_a_real_mode_draws() {
        let none = env(
            "http://localhost:8088/v1",
            "dev-insecure-hermes-bearer",
            ProviderMode::LocalMock,
        );
        let openai = "https://api.openai.com/v1";
        // An OAuth subscription and an Anthropic key never draw, even on OpenAI's own host.
        let anthropic = link(
            openai,
            LinkCredential::AnthropicKey(REAL.into()),
            ProviderMode::ExternalHermes,
        );
        assert!(picked(&none, Some(&anthropic), &[]).is_none());
        // A mock mode is not a provider.
        let mock = link(
            openai,
            LinkCredential::Bearer(REAL.into()),
            ProviderMode::InternalHostMock,
        );
        assert!(picked(&none, Some(&mock), &[]).is_none());
        // A host that merely speaks the same chat wire is not an image provider.
        let gateway = link(
            "https://openrouter.ai/api/v1",
            LinkCredential::Bearer(REAL.into()),
            ProviderMode::ExternalHermes,
        );
        assert!(picked(&none, Some(&gateway), &[]).is_none());
        // A placeholder secret is not a key.
        let placeholder = link(
            openai,
            LinkCredential::Bearer("dev-insecure-hermes-bearer".into()),
            ProviderMode::ExternalHermes,
        );
        assert!(picked(&none, Some(&placeholder), &[]).is_none());
    }

    #[test]
    fn a_fallback_hop_is_used_when_the_head_is_not_an_image_provider_and_a_disabled_one_never() {
        let none = env(
            "http://localhost:8088/v1",
            "dev-insecure-hermes-bearer",
            ProviderMode::LocalMock,
        );
        let head = link(
            "https://api.anthropic.com/v1",
            LinkCredential::AnthropicKey(REAL.into()),
            ProviderMode::ExternalHermes,
        );
        let on = hop(
            "https://api.openai.com/v1",
            REAL,
            ProviderMode::ExternalHermes,
            true,
        );
        let off = hop(
            "https://api.openai.com/v1",
            REAL,
            ProviderMode::ExternalHermes,
            false,
        );
        let target = picked(&none, Some(&head), std::slice::from_ref(&on)).expect("hop 1 draws");
        assert_eq!(target.provider, ImageProvider::OpenAi);
        assert!(picked(&none, Some(&head), std::slice::from_ref(&off)).is_none());
        // An Anthropic envelope sitting in a hop is not a plain key either.
        let sealed = hop(
            "https://api.openai.com/v1",
            r#"{"kind":"anthropic-key","api_key":"sk-ant-0003"}"#,
            ProviderMode::ExternalHermes,
            true,
        );
        assert!(picked(&none, Some(&head), &[sealed]).is_none());
    }

    #[test]
    fn a_candidate_prints_without_its_key() {
        let candidate = KeyCandidate {
            base_url: "https://user:hunter2@api.openai.com/v1?token=abc".into(),
            key: REAL.into(),
            mode: ProviderMode::ExternalHermes,
            allowed_models: Vec::new(),
        };
        let shown = format!("{candidate:?} {candidate:#?} {:?}", vec![candidate.clone()]);
        assert!(!shown.contains(REAL), "the key is printed: {shown}");
        assert!(
            !shown.contains("hunter2") && !shown.contains("token=abc"),
            "the address keeps no secret: {shown}"
        );
        assert!(shown.contains("<redacted>"));
        assert!(shown.contains("api.openai.com"), "it still says where");
    }

    /// ADR-0228 D4 / #6456 Acceptance #3: a v2 auth failure, unknown format, or
    /// unknown generation on the primary or enabled backup key MUST fail closed
    /// with `model_vault_closed` instead of falling back to legacy, env, or backup.
    #[test]
    fn photo_team_key_closes_on_v2_error_without_falling_back_to_env_or_backup() {
        let master = "photo-vault-6456-master";
        let vault_cfg = ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: Some("inst-photo-6456".to_string()),
            master_key_ref: "master-v1".to_string(),
            wrap_generation: 1,
        };
        let mk = vault_cfg.active_master_key(master).unwrap();
        let valid_legacy = momo_settings::seal_bearer("sk-legacy-bait", master).unwrap();

        let head_id = Uuid::from_u128(0x8100);
        let head_binding = momo_settings::ModelVaultBinding {
            installation_id: "inst-photo-6456".to_string(),
            purpose: momo_settings::ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: head_id,
            provider: "openai".to_string(),
            allowed_destination: "https://api.openai.com/v1".to_string(),
            envelope_format: momo_settings::MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: momo_settings::ModelCredentialScope::Installation,
        };
        let sealed_head = momo_settings::seal_v2("sk-photo-v2-head", &head_binding, &mk).unwrap();
        let valid_backup = StoredChainEntry {
            id: Uuid::from_u128(0x8101),
            position: 1,
            base_url: "https://api.openai.com/v1".to_string(),
            bearer_ciphertext: valid_legacy.clone(),
            mode: "external-hermes".to_string(),
            enabled: true,
            provider_format: None,
            envelope: momo_settings::ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };

        // Positive control: valid v2 head opens cleanly.
        let good_head = StoredProviderLink {
            credential_id: head_id,
            base_url: "https://api.openai.com/v1".to_string(),
            bearer_ciphertext: valid_legacy.clone(),
            mode: "external-hermes".to_string(),
            provider_format: Some("openai".to_string()),
            envelope: sealed_head.clone().into_columns(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let (opened_link, _) = open_photo_team_keys(
            Some(master),
            &vault_cfg,
            Some(&good_head),
            std::slice::from_ref(&valid_backup),
        )
        .expect("valid v2 head opens");
        assert_eq!(opened_link.unwrap().bearer, "sk-photo-v2-head");

        // Tampered v2 head beside valid legacy column + valid backup hop -> 503 model_vault_closed.
        let mut tampered_bytes = sealed_head.bytes.clone();
        let last = tampered_bytes.len() - 1;
        tampered_bytes[last] ^= 0x01;
        let bad_head = StoredProviderLink {
            envelope: momo_settings::ModelEnvelopeColumns {
                envelope_format: momo_settings::MODEL_ENVELOPE_FORMAT_V2,
                body_generation: Some(1),
                wrap_generation: Some(1),
                master_key_ref: Some("master-v1".to_string()),
                sealed_envelope: Some(tampered_bytes),
            },
            ..good_head.clone()
        };
        let err = open_photo_team_keys(
            Some(master),
            &vault_cfg,
            Some(&bad_head),
            std::slice::from_ref(&valid_backup),
        )
        .unwrap_err();
        assert_eq!(err, PhotoKeysClosed);

        // Unknown format (99) on an enabled backup hop also closes instead of skipping.
        let bad_hop = StoredChainEntry {
            envelope: momo_settings::ModelEnvelopeColumns {
                envelope_format: 99,
                body_generation: Some(1),
                wrap_generation: Some(1),
                master_key_ref: Some("master-v1".to_string()),
                sealed_envelope: Some(vec![99u8; 120]),
            },
            ..valid_backup.clone()
        };
        let err = open_photo_team_keys(Some(master), &vault_cfg, Some(&good_head), &[bad_hop])
            .unwrap_err();
        assert_eq!(err, PhotoKeysClosed);

        // #6476 Acceptance #1: absent master key allows confirmed legacy v1
        // fallback, but closes with model_vault_closed on any v2 / unknown
        // format / corrupt leading-byte primary or enabled backup row.
        let legacy_head = StoredProviderLink {
            envelope: momo_settings::ModelEnvelopeColumns::legacy_unmigrated(),
            provider_format: None,
            ..good_head.clone()
        };
        let (no_master_legacy_link, no_master_legacy_chain) = open_photo_team_keys(
            None,
            &vault_cfg,
            Some(&legacy_head),
            std::slice::from_ref(&valid_backup),
        )
        .expect("absent master + confirmed legacy v1 preserves env fallback");
        assert!(no_master_legacy_link.is_none());
        assert!(no_master_legacy_chain.is_empty());

        let err_no_master_v2 =
            open_photo_team_keys(None, &vault_cfg, Some(&good_head), &[]).unwrap_err();
        assert_eq!(err_no_master_v2, PhotoKeysClosed);

        let corrupt_legacy_head = StoredProviderLink {
            bearer_ciphertext: vec![0x99u8; 40],
            ..legacy_head
        };
        let err_no_master_corrupt =
            open_photo_team_keys(None, &vault_cfg, Some(&corrupt_legacy_head), &[]).unwrap_err();
        assert_eq!(err_no_master_corrupt, PhotoKeysClosed);
    }

    #[test]
    fn pick_target_enforces_allowed_models_against_final_image_model() {
        let images = ImageModelConfig::from_env();
        let openai_image_model = images.model_for(ImageProvider::OpenAi).to_string();

        // Candidate whose allowlist excludes the final OpenAI image model must not be chosen.
        let disallowed = vec![KeyCandidate {
            base_url: "https://api.openai.com/v1".to_string(),
            key: "disallowed-candidate".to_string(),
            mode: ProviderMode::ExternalHermes,
            allowed_models: vec!["gpt-4o-mini".to_string()],
        }];
        assert!(
            pick_target(&images, disallowed).is_none(),
            "photo target must skip candidate whose allowed_models excludes {openai_image_model}"
        );

        // Candidate whose allowlist includes the final OpenAI image model is chosen.
        let allowed = vec![KeyCandidate {
            base_url: "https://api.openai.com/v1".to_string(),
            key: "allowed-candidate".to_string(),
            mode: ProviderMode::ExternalHermes,
            allowed_models: vec![openai_image_model.clone()],
        }];
        let target = pick_target(&images, allowed).expect("allowed image model must select target");
        assert_eq!(target.provider, ImageProvider::OpenAi);
        assert_eq!(target.model, openai_image_model);
        assert_eq!(target.api_key, "allowed-candidate");

        // Disallowed primary skips cleanly to an allowed fallback candidate.
        let cascade = vec![
            KeyCandidate {
                base_url: "https://api.openai.com/v1".to_string(),
                key: "sk-primary-text-only".to_string(),
                mode: ProviderMode::ExternalHermes,
                allowed_models: vec!["gpt-4o-mini".to_string()],
            },
            KeyCandidate {
                base_url: "https://api.openai.com/v1".to_string(),
                key: "sk-fallback-image".to_string(),
                mode: ProviderMode::ExternalHermes,
                allowed_models: vec![openai_image_model.clone()],
            },
        ];
        let target = pick_target(&images, cascade).expect("fallback allowing image model wins");
        assert_eq!(target.api_key, "sk-fallback-image");
    }
}
