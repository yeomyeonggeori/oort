//! #7794 (ADR-0228 D3/D4 발1 · ADR-0229 R36) — offline contract & static guards for
//! workspace-scoped team provider keys (`/v1/workspaces/{ws}/team-keys`).

use chrono::Utc;
use momo_server::routes::workspace_team_keys::{
    dto_from_meta, dto_from_sealed, CreateWorkspaceTeamKeyRequest, PatchWorkspaceTeamKeyRequest,
    WORKSPACE_TEAM_KEYS_SCHEMA, WORKSPACE_TEAM_KEY_SCHEMA,
};
use momo_settings::{
    KeyUsageFlags, SealedCredentialRef, SealedWorkspaceTeamResult, WorkspaceTeamKeyMeta,
    WorkspaceTeamSlotKind, WORKSPACE_TEAM_KEY_ORIGIN,
};
use uuid::Uuid;

const OPENAPI_YAML: &str = include_str!("../../../../../docs/api/openapi.yaml");
const MIGRATION_306: &str =
    include_str!("../../../../../server/Migrations/306_workspace_team_provider_link.sql");
const MIGRATION_307: &str =
    include_str!("../../../../../server/Migrations/307_workspace_team_key_epoch_revoke.sql");
const BOOTSTRAP_ROLES: &str = include_str!("../../../../../infra/rust/sql/bootstrap_roles.sql");
const LOCKDOWN_SPEC: &str =
    include_str!("../../../momo-notifier/tests/lockdown_tables.d/workspace-provider-link-lockdown.txt");

#[test]
fn openapi_declares_workspace_team_keys_paths_and_closed_schemas() {
    for needle in [
        "  /v1/workspaces/{ws}/team-keys:\n",
        "  /v1/workspaces/{ws}/team-keys/{keyId}:\n",
        "  /v1/workspaces/{ws}/team-keys/{keyId}/revoke:\n",
        "      operationId: listWorkspaceTeamKeys\n",
        "      operationId: createWorkspaceTeamKey\n",
        "      operationId: updateWorkspaceTeamKey\n",
        "      operationId: revokeWorkspaceTeamKey\n",
        "    WorkspaceTeamKeyUsageFlagsDto:\n",
        "    CreateWorkspaceTeamKeyRequest:\n",
        "    PatchWorkspaceTeamKeyRequest:\n",
        "    WorkspaceTeamKeyVaultRefDto:\n",
        "    WorkspaceTeamKeyDto:\n",
        "    WorkspaceTeamKeyListResponse:\n",
        &format!("enum: [{WORKSPACE_TEAM_KEY_SCHEMA}]"),
        &format!("enum: [{WORKSPACE_TEAM_KEYS_SCHEMA}]"),
    ] {
        assert!(
            OPENAPI_YAML.contains(needle),
            "docs/api/openapi.yaml must contain `{needle}`"
        );
    }
}

#[test]
fn workspace_team_key_dtos_emit_non_secret_fields_and_reject_immutable_patch_fields() {
    let ws = Uuid::from_u128(11);
    let key_id = Uuid::from_u128(22);
    let now = Utc::now();

    let meta = WorkspaceTeamKeyMeta {
        id: key_id,
        workspace_id: ws,
        slot_kind: WorkspaceTeamSlotKind::Primary,
        position: 0,
        provider: "openai".to_string(),
        provider_format: "openai".to_string(),
        base_url: "https://api.openai.com/v1".to_string(),
        is_direct_url: false,
        billing_org: "org-alpha".to_string(),
        allowed_models: vec!["gpt-4o-mini".to_string()],
        pricing_version: Some("v2026-12".to_string()),
        key_source: WORKSPACE_TEAM_KEY_ORIGIN.to_string(),
        usage_flags: KeyUsageFlags::default(),
        enabled: true,
        envelope_format: 2,
        body_generation: 1,
        wrap_generation: 1,
        master_key_ref: "provider-link-master-v1".to_string(),
        bearer_kind: "bearer".to_string(),
        bearer_last4: Some("7794".to_string()),
        bearer_unsafe: false,
        revision: 1,
        created_by: None,
        updated_by: None,
        revoked_by: None,
        created_at: now,
        updated_at: now,
        revoked_at: None,
    };

    let dto = dto_from_meta(&meta);
    let json_text = serde_json::to_string(&dto).expect("serialize meta dto");
    for forbidden in [
        "apiKey",
        "sealedEnvelope",
        "bearerCiphertext",
        "fingerprint",
        "plaintext",
    ] {
        assert!(
            !json_text.contains(forbidden),
            "WorkspaceTeamKeyDto must never serialize `{forbidden}`: {json_text}"
        );
    }
    assert!(json_text.contains("\"keySource\":\"workspace_team\""));
    assert!(json_text.contains("\"teamAgentReply\":true"));
    assert!(json_text.contains("\"automatedWork\":true"));
    assert!(json_text.contains("\"voiceTranscription\":true"));

    let sealed_dto = dto_from_sealed(&SealedWorkspaceTeamResult {
        reference: SealedCredentialRef {
            credential_row_id: key_id,
            envelope_format: 2,
            body_generation: Some(1),
            wrap_generation: Some(1),
            master_key_ref: Some("provider-link-master-v1".to_string()),
        },
        workspace_id: ws,
        slot_kind: WorkspaceTeamSlotKind::Primary,
        position: 0,
        provider: "openai".to_string(),
        provider_format: "openai".to_string(),
        endpoint_label: "https://api.openai.com/v1".to_string(),
        host: "api.openai.com".to_string(),
        is_direct_url: false,
        billing_org: "org-alpha".to_string(),
        allowed_models: vec!["gpt-4o-mini".to_string()],
        pricing_version: Some("v2026-12".to_string()),
        key_source: WORKSPACE_TEAM_KEY_ORIGIN.to_string(),
        use_team_agent_reply: true,
        use_automated_work: true,
        use_voice_transcription: true,
        enabled: true,
        bearer_configured: true,
        bearer_last4: Some("7794".to_string()),
        revision: 1,
        status: "active".to_string(),
        created: true,
        created_at_ms: now.timestamp_millis(),
        updated_at_ms: now.timestamp_millis(),
        revoked_at_ms: None,
    });
    assert_eq!(sealed_dto, dto);

    // PATCH must reject immutable fields (`baseUrl`, `apiKey`, `provider`, `slotKind`).
    for bad_patch in [
        r#"{"baseUrl":"https://other.example/v1"}"#,
        r#"{"apiKey":"oort-test-val-7794"}"#,
        r#"{"provider":"anthropic"}"#,
        r#"{"slotKind":"fallback"}"#,
    ] {
        assert!(
            serde_json::from_str::<PatchWorkspaceTeamKeyRequest>(bad_patch).is_err(),
            "PATCH must refuse immutable field: {bad_patch}"
        );
    }

    // CREATE must reject unknown fields (`deny_unknown_fields`).
    let bad_create = r#"{
        "slotKind": "primary",
        "provider": "openai",
        "baseUrl": "https://api.openai.com/v1",
        "billingOrg": "org-a",
        "apiKey": "oort-test-val-7794",
        "unknownField": true
    }"#;
    assert!(serde_json::from_str::<CreateWorkspaceTeamKeyRequest>(bad_create).is_err());
}

#[test]
fn migration_306_lockdown_block_matches_bootstrap_and_lockdown_spec() {
    let start_marker = "-- BEGIN workspace-provider-link-lockdown";
    let end_marker = "-- END workspace-provider-link-lockdown";
    let extract = |src: &str, name: &str| -> String {
        let s = src
            .find(start_marker)
            .unwrap_or_else(|| panic!("{name} missing {start_marker}"));
        let e = src[s..]
            .find(end_marker)
            .unwrap_or_else(|| panic!("{name} missing {end_marker}"));
        src[s..s + e + end_marker.len()].to_string()
    };
    assert_eq!(
        extract(MIGRATION_307, "307_workspace_team_key_epoch_revoke.sql"),
        extract(BOOTSTRAP_ROLES, "bootstrap_roles.sql"),
        "workspace-provider-link-lockdown block must stay byte-identical"
    );
    assert!(LOCKDOWN_SPEC.contains("workspace_provider_link"));
    assert!(LOCKDOWN_SPEC.contains("allow workspace_provider_link momo_workspace_key_worker SELECT,INSERT"));
    assert!(LOCKDOWN_SPEC.contains(
        "col-update workspace_provider_link momo_workspace_key_worker enabled,revision,updated_by,updated_at,revoked_by,revoked_at"
    ));
    let app_upd_line = LOCKDOWN_SPEC
        .lines()
        .find(|line| line.starts_with("col-update workspace_provider_link momo_app "))
        .expect("momo_app col-update rule");
    assert!(
        !app_upd_line.contains("revoked_at") && !app_upd_line.contains("revoked_by"),
        "momo_app must not hold UPDATE on revoked_at/revoked_by (#7852): {app_upd_line}"
    );
    assert!(!LOCKDOWN_SPEC.contains("allow workspace_provider_link momo_worker"));
    assert!(!LOCKDOWN_SPEC.contains("sealed_envelope\n"));
    assert!(MIGRATION_306.contains("CREATE ROLE momo_workspace_key_worker"));
    assert!(MIGRATION_306.contains("GRANT momo_workspace_key_worker TO momo_worker WITH INHERIT FALSE, SET TRUE"));
    assert!(MIGRATION_306.contains("ENABLE ROW LEVEL SECURITY"));
    assert!(MIGRATION_306.contains("FORCE ROW LEVEL SECURITY"));
    assert!(MIGRATION_307.contains("GRANT UPDATE (%s) ON TABLE public.workspace_provider_link TO momo_workspace_key_worker"));
}
