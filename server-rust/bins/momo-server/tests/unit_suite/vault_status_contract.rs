//! Contract test for #6484 (ADR-0228 D5 · 로3, no database):
//! `docs/api/openapi.yaml` and the wire DTOs in `momo_server::routes::vault_status`
//! declare the same closed schemas, row keys, status enums, and role-level field
//! exclusions (no personal alias/billing/app name on workspace/installation schemas;
//! no plaintext/tail/fingerprint anywhere).

use momo_auth::WorkspaceRole;
use momo_server::routes::vault_status::{
    build_vault_status, resolve_viewer_capabilities, VaultStatusInput,
    ROW_INSTALLATION_ENVELOPE_FORMATS, ROW_INSTALLATION_KEY_GENERATIONS,
    ROW_INSTALLATION_LAST_INSPECTION_AND_RESTORE, ROW_INSTALLATION_RESEAL_STATUS,
    ROW_INSTALLATION_SERVER_TEAM_KEYS, ROW_PERSONAL_APP_CONNECTIONS, ROW_PERSONAL_ASSIGNED_KEYS,
    ROW_PERSONAL_DIRECT_KEYS, ROW_WORKSPACE_DIRECT_PERSONAL_KEY_SUSPENSIONS,
    ROW_WORKSPACE_KEY_ISSUANCE, ROW_WORKSPACE_LEGACY_ASSIGNED_KEYS, ROW_WORKSPACE_OWNED_TEAM_KEYS,
    ROW_WORKSPACE_VISIBLE_TEAM_KEYS, VAULT_STATUS_SCHEMA,
};
use momo_settings::{
    EnvelopeFormatKind, InstallationBackupKeyMeta, InstallationPrimaryKeyMeta,
    InstallationVaultTeamKeys, ProviderConfig, ProviderMode, SelfLegacyAssignedKeyMeta,
    WorkspaceLegacyAssignedKeyMeta, WorkspaceServerTeamKeys,
};
use serde_json::Value;
use uuid::Uuid;

fn spec() -> String {
    std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../docs/api/openapi.yaml"
    ))
    .expect("read openapi.yaml")
}

fn property_names(spec: &str, schema: &str) -> Vec<String> {
    let header = format!("\n    {schema}:\n");
    let start = spec
        .find(&header)
        .unwrap_or_else(|| panic!("schema `{schema}` missing from openapi.yaml"))
        + header.len();
    let mut in_properties = false;
    let mut names = Vec::new();
    for line in spec[start..]
        .lines()
        .take_while(|line| line.is_empty() || line.starts_with("     "))
    {
        let indent = line.len() - line.trim_start().len();
        let text = line.trim();
        if indent == 6 && text == "properties:" {
            in_properties = true;
            continue;
        }
        if indent == 6 && text != "properties:" {
            in_properties = false;
            continue;
        }
        if in_properties && indent == 8 {
            if let Some((name, _)) = text.split_once(':') {
                names.push(name.to_string());
            }
        }
    }
    names
}

fn sorted(mut names: Vec<String>) -> Vec<String> {
    names.sort();
    names
}

fn keys(value: &Value) -> Vec<String> {
    sorted(value.as_object().expect("object").keys().cloned().collect())
}

#[test]
fn vault_status_path_schemas_and_role_exclusions_match_openapi_spec() {
    let spec = spec();
    assert!(
        spec.contains("\n  /v1/workspaces/{workspaceId}/vault/status:\n    get:\n"),
        "openapi.yaml must declare GET /v1/workspaces/{{workspaceId}}/vault/status"
    );
    assert!(
        spec.contains("      operationId: getWorkspaceVaultStatus\n"),
        "openapi.yaml must declare operationId getWorkspaceVaultStatus"
    );
    assert!(
        spec.contains(&format!("enum: [{VAULT_STATUS_SCHEMA}]")),
        "openapi.yaml must pin schema enum `{VAULT_STATUS_SCHEMA}`"
    );

    // Every closed row key constant must appear in openapi.yaml.
    for row_key in [
        ROW_INSTALLATION_SERVER_TEAM_KEYS,
        ROW_INSTALLATION_ENVELOPE_FORMATS,
        ROW_INSTALLATION_KEY_GENERATIONS,
        ROW_INSTALLATION_RESEAL_STATUS,
        ROW_INSTALLATION_LAST_INSPECTION_AND_RESTORE,
        ROW_WORKSPACE_VISIBLE_TEAM_KEYS,
        ROW_WORKSPACE_LEGACY_ASSIGNED_KEYS,
        ROW_WORKSPACE_OWNED_TEAM_KEYS,
        ROW_WORKSPACE_KEY_ISSUANCE,
        ROW_WORKSPACE_DIRECT_PERSONAL_KEY_SUSPENSIONS,
        ROW_PERSONAL_ASSIGNED_KEYS,
        ROW_PERSONAL_DIRECT_KEYS,
        ROW_PERSONAL_APP_CONNECTIONS,
    ] {
        assert!(
            spec.contains(row_key),
            "openapi.yaml must document row key `{row_key}`"
        );
    }

    // Build populated samples for all three roles and compare every serialized
    // object's key set directly against the corresponding OpenAPI component schema.
    let ws = Uuid::from_u128(1);
    let viewer = Uuid::from_u128(2);
    let backup_id = Uuid::from_u128(3);
    let key_id = Uuid::from_u128(4);
    let now = 1_765_000_000_000;
    let env_provider = ProviderConfig {
        mode: ProviderMode::ExternalHermes,
        base_url: "https://env.example.test/v1".into(),
        bearer: "sk-live-contract-secret-never-emitted".into(),
        allow_local_loopback: false,
    };
    let inst = InstallationVaultTeamKeys {
        primary: Some(InstallationPrimaryKeyMeta {
            endpoint_label: "api.openai.com".into(),
            mode: "external-hermes".into(),
            envelope_format: EnvelopeFormatKind::LegacyV1,
            updated_at_ms: now - 100,
        }),
        backups: vec![InstallationBackupKeyMeta {
            id: backup_id,
            position: 1,
            endpoint_label: "api.anthropic.com".into(),
            mode: "external-hermes".into(),
            enabled: true,
            envelope_format: EnvelopeFormatKind::LegacyV1,
            updated_at_ms: now - 50,
        }],
    };
    let ws_srv = WorkspaceServerTeamKeys::from_installation(&inst);
    let ws_leg = vec![WorkspaceLegacyAssignedKeyMeta {
        id: key_id,
        owner_member_id: viewer,
        format: "openai".into(),
        endpoint_label: "api.openai.com".into(),
        issued_at_ms: now - 200,
        revoked_at_ms: None,
    }];
    let self_leg = vec![SelfLegacyAssignedKeyMeta {
        id: key_id,
        format: "openai".into(),
        endpoint_label: "api.openai.com".into(),
        alias: Some("my-key".into()),
        issued_at_ms: now - 200,
        revoked_at_ms: None,
    }];

    let combined = serde_json::to_value(build_vault_status(VaultStatusInput {
        workspace_id: ws,
        viewer_member_id: viewer,
        capabilities: resolve_viewer_capabilities(
            WorkspaceRole::Owner,
            false,
            Some("ops@example.test"),
            &["ops@example.test".to_string()],
        ),
        observed_at_ms: now,
        env_provider: &env_provider,
        master_key_configured: true,
        installation_team_keys: Some(&inst),
        workspace_server_team_keys: Some(&ws_srv),
        workspace_legacy_keys: Some(&ws_leg),
        self_legacy_keys: &self_leg,
    }))
    .expect("serialize combined");

    assert_eq!(
        keys(&combined),
        sorted(property_names(&spec, "VaultStatusResponse"))
    );
    assert_eq!(
        keys(&combined["viewer"]),
        sorted(property_names(&spec, "VaultViewer"))
    );
    assert_eq!(
        keys(&combined["sections"]),
        sorted(property_names(&spec, "VaultSections"))
    );
    assert_eq!(
        keys(&combined["sections"]["installation"]),
        sorted(property_names(&spec, "VaultInstallationAllowedSection"))
    );
    assert_eq!(
        keys(&combined["sections"]["installation"]["rows"][0]["value"]),
        sorted(property_names(&spec, "VaultServerTeamKeysValue"))
    );
    assert_eq!(
        keys(&combined["sections"]["installation"]["rows"][0]["value"]["items"][0]),
        sorted(property_names(&spec, "VaultInstallationTeamKeyItem"))
    );
    assert_eq!(
        keys(&combined["sections"]["installation"]["rows"][1]["value"]),
        sorted(property_names(&spec, "VaultEnvelopeFormatsValue"))
    );
    assert_eq!(
        keys(&combined["sections"]["workspace"]["rows"][0]["value"]),
        sorted(property_names(&spec, "VaultWorkspaceVisibleTeamKeysValue"))
    );
    assert_eq!(
        keys(&combined["sections"]["workspace"]["rows"][0]["value"]["items"][0]),
        sorted(property_names(&spec, "VaultWorkspaceTeamKeyItem"))
    );
    assert_eq!(
        keys(&combined["sections"]["workspace"]["rows"][1]["value"]),
        sorted(property_names(
            &spec,
            "VaultWorkspaceLegacyAssignedKeysValue"
        ))
    );
    assert_eq!(
        keys(&combined["sections"]["workspace"]["rows"][1]["value"]["items"][0]),
        sorted(property_names(&spec, "VaultWorkspaceLegacyAssignedKeyItem"))
    );
    assert_eq!(
        keys(&combined["sections"]["personal"]["rows"][0]["value"]),
        sorted(property_names(&spec, "VaultPersonalAssignedKeysValue"))
    );
    assert_eq!(
        keys(&combined["sections"]["personal"]["rows"][0]["value"]["items"][0]),
        sorted(property_names(&spec, "VaultPersonalAssignedKeyItem"))
    );

    // Role & secret boundary checks directly on OpenAPI component schemas.
    let ws_legacy_props = property_names(&spec, "VaultWorkspaceLegacyAssignedKeyItem");
    for personal_only in ["alias", "label", "billingAccount", "appName", "devicePath"] {
        assert!(
            !ws_legacy_props.contains(&personal_only.to_string()),
            "VaultWorkspaceLegacyAssignedKeyItem must not expose `{personal_only}`"
        );
    }
    let ws_team_props = property_names(&spec, "VaultWorkspaceTeamKeyItem");
    for installation_only in ["mode", "envelopeFormat", "updatedBy", "enabled"] {
        assert!(
            !ws_team_props.contains(&installation_only.to_string()),
            "VaultWorkspaceTeamKeyItem must not expose installation-only field `{installation_only}`"
        );
    }
    for schema in [
        "VaultInstallationTeamKeyItem",
        "VaultWorkspaceTeamKeyItem",
        "VaultWorkspaceLegacyAssignedKeyItem",
        "VaultPersonalAssignedKeyItem",
    ] {
        let props = property_names(&spec, schema);
        for secret_field in [
            "apiKey",
            "bearer",
            "bearerLast4",
            "bearerCiphertext",
            "keyFingerprint",
            "fingerprint",
            "masterKey",
        ] {
            assert!(
                !props.contains(&secret_field.to_string()),
                "{schema} must never declare secret/fingerprint field `{secret_field}`"
            );
        }
    }
}
