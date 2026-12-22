//! Contract & lockdown parity tests for #6510 (ADR-0147 증보 2026-12-02 D1 · 로18 ①), no DB:
//!
//! * `docs/api/openapi.yaml` and the wire DTOs in `momo_server::routes::model_key_limits` name
//!   the exact same fields (`PutModelKeyLimitRequest`, `ModelKeyLimit`, `ModelKeyLimitList`,
//!   `WorkspaceSpendEstimate`).
//! * `optionalLimitMicroUsd` is declared `nullable: true` and distinguishes `null` ("한도 없음")
//!   from `0` ("선택 한도 0").
//! * Zero key material, zero fingerprints, and zero provider-wide "actual remaining balance"
//!   field names appear in either OpenAPI schemas or serialized responses.
//! * Both endpoints are listed in `scripts/openapi_sampled_on_rust.txt`.
//! * The `-- BEGIN model-key-ledger-lockdown` .. `-- END model-key-ledger-lockdown` block is
//!   byte-identical between `infra/rust/sql/bootstrap_roles.sql` and
//!   `infra/rust/sql/bootstrap_runtime_roles.sql`.

use chrono::{TimeZone, Utc};
use momo_server::routes::model_key_limits::{
    dto_from_parts, unknown_alert_dto_from_record, unknown_attempt_dto_from_record,
    unknown_hold_dto_from_record, workspace_cap_dto_from_record,
    CloseModelKeyUnknownAttemptResponse, ConfirmModelKeyUnknownHoldResponse,
    ModelKeyLimitListResponse, ModelKeyUnknownAttemptListResponse,
    ModelKeyUnknownHoldListResponse, MODEL_KEY_LIMITS_SCHEMA, MODEL_KEY_LIMIT_SCHEMA,
    MODEL_KEY_UNKNOWN_ATTEMPTS_SCHEMA, MODEL_KEY_UNKNOWN_ATTEMPT_CLOSE_SCHEMA,
    MODEL_KEY_UNKNOWN_HOLDS_SCHEMA, MODEL_KEY_UNKNOWN_HOLD_CONFIRM_SCHEMA,
    WORKSPACE_MODEL_KEY_MONTHLY_CAP_SCHEMA, WORKSPACE_MONTHLY_CAP_UNAVAILABLE_CODE,
    WORKSPACE_SPEND_SCOPE_NOTE,
};
use momo_settings::{
    KeyLimitScope, ModelKeyLimitRecord, ModelKeyUnknownAlertAudience, ModelKeyUnknownAlertReason,
    ModelKeyUnknownAlertRecord, ModelKeyUnknownAttemptRecord, ModelKeyUnknownHoldRecord,
    OptionalKeyLimit, WorkspaceKeyPeriodBalance, WorkspaceMonthlyCapRecord,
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

fn schema_block<'a>(spec: &'a str, schema: &str) -> &'a str {
    let header = format!("\n    {schema}:\n");
    let start = spec
        .find(&header)
        .unwrap_or_else(|| panic!("schema `{schema}` missing from openapi.yaml"))
        + header.len();
    let rest = &spec[start..];
    let mut end = rest.len();
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        if !line.trim().is_empty() && !line.starts_with("      ") {
            end = offset;
            break;
        }
        offset += line.len();
    }
    &rest[..end]
}

fn property_names(spec: &str, schema: &str) -> Vec<String> {
    let block = schema_block(spec, schema);
    let mut in_properties = false;
    let mut names = Vec::new();
    for line in block.lines() {
        let indent = line.len() - line.trim_start().len();
        let text = line.trim();
        if indent == 6 && text == "properties:" {
            in_properties = true;
            continue;
        }
        if indent == 6 && !text.is_empty() {
            in_properties = false;
        }
        if in_properties && indent == 8 {
            if let Some((name, _)) = text.split_once(':') {
                names.push(name.to_string());
            }
        }
    }
    names.sort();
    names
}

fn keys(value: &Value) -> Vec<String> {
    let mut out: Vec<String> = value
        .as_object()
        .expect("JSON object")
        .keys()
        .cloned()
        .collect();
    out.sort();
    out
}

fn extract_lockdown_block(sql: &str, path: &str) -> String {
    const BEGIN: &str = "-- BEGIN model-key-ledger-lockdown";
    const END: &str = "-- END model-key-ledger-lockdown";
    let start = sql
        .find(BEGIN)
        .unwrap_or_else(|| panic!("{path}: missing `{BEGIN}` marker"));
    let end_rel = sql[start..]
        .find(END)
        .unwrap_or_else(|| panic!("{path}: missing `{END}` marker"));
    sql[start..start + end_rel + END.len()].to_string()
}

#[test]
fn openapi_schemas_match_model_key_limit_wire_dtos_and_forbid_secrets_or_actual_balance() {
    let yaml = spec();

    let ws = Uuid::from_u128(0x1111);
    let key = Uuid::from_u128(0x2222);
    let owner = Uuid::from_u128(0x3333);
    let start = Utc.with_ymd_and_hms(2026, 12, 1, 0, 0, 0).unwrap();
    let end = Utc.with_ymd_and_hms(2027, 1, 1, 0, 0, 0).unwrap();

    let balance = WorkspaceKeyPeriodBalance {
        workspace_id: ws,
        key_ref_id: key,
        period_tz: "Asia/Seoul".to_string(),
        period_start: start,
        period_end: end,
        confirmed_spent_micro_usd: 8_000_000,
        active_reserved_micro_usd: 2_000_000,
        unknown_reserved_micro_usd: 0,
        unpriced_attempt_count: 0,
    };

    // Full DTO with every optional field populated (personal key).
    let personal_dto = dto_from_parts(
        &ModelKeyLimitRecord {
            workspace_id: ws,
            key_ref_id: key,
            key_scope: KeyLimitScope::Personal,
            owner_member_id: Some(owner),
            optional_limit: OptionalKeyLimit::Unlimited,
            period_tz: "Asia/Seoul".to_string(),
            limit_version: 1,
            updated_by: Some(owner),
            updated_at: start,
        },
        &balance,
    );
    let item_json = serde_json::to_value(&personal_dto).expect("serialize ModelKeyLimitDto");
    let list_json = serde_json::to_value(ModelKeyLimitListResponse {
        schema: MODEL_KEY_LIMITS_SCHEMA,
        scope_note: WORKSPACE_SPEND_SCOPE_NOTE,
        limits: vec![personal_dto],
    })
    .expect("serialize ModelKeyLimitListResponse");

    assert_eq!(item_json["schema"], MODEL_KEY_LIMIT_SCHEMA);
    assert_eq!(item_json["scopeNote"], WORKSPACE_SPEND_SCOPE_NOTE);
    assert!(
        item_json["optionalLimitMicroUsd"].is_null(),
        "Unlimited must serialize as explicit JSON null"
    );

    assert_eq!(
        keys(&item_json),
        property_names(&yaml, "ModelKeyLimit"),
        "ModelKeyLimitDto fields must match OpenAPI ModelKeyLimit exactly"
    );
    assert_eq!(
        keys(&item_json["workspaceSpendEstimate"]),
        property_names(&yaml, "WorkspaceSpendEstimate"),
        "WorkspaceSpendEstimateDto fields must match OpenAPI WorkspaceSpendEstimate exactly"
    );
    assert_eq!(
        keys(&list_json),
        property_names(&yaml, "ModelKeyLimitList"),
        "ModelKeyLimitListResponse fields must match OpenAPI ModelKeyLimitList exactly"
    );
    assert_eq!(
        property_names(&yaml, "PutModelKeyLimitRequest"),
        vec![
            "keyScope".to_string(),
            "optionalLimitMicroUsd".to_string(),
            "periodTz".to_string(),
        ]
    );

    // Schema must explicitly mark optionalLimitMicroUsd nullable: true and closed objects.
    for schema_name in [
        "PutModelKeyLimitRequest",
        "WorkspaceSpendEstimate",
        "ModelKeyLimit",
        "ModelKeyLimitList",
    ] {
        let block = schema_block(&yaml, schema_name);
        assert!(
            block.contains("additionalProperties: false"),
            "{schema_name} must be closed (`additionalProperties: false`)"
        );
        let props = property_names(&yaml, schema_name);
        for prop in &props {
            let lower = prop.to_ascii_lowercase();
            for forbidden in [
                "remainingbalance",
                "actualbalance",
                "providerbalance",
                "accountbalance",
                "creditbalance",
                "apikey",
                "bearer",
                "ciphertext",
                "fingerprint",
            ] {
                assert!(
                    !lower.contains(forbidden),
                    "OpenAPI schema `{schema_name}` property `{prop}` must not expose `{forbidden}`"
                );
            }
        }
    }
    assert!(
        schema_block(&yaml, "ModelKeyLimit").contains("nullable: true"),
        "ModelKeyLimit.optionalLimitMicroUsd must declare nullable: true"
    );
    assert!(
        schema_block(&yaml, "PutModelKeyLimitRequest").contains("nullable: true"),
        "PutModelKeyLimitRequest.optionalLimitMicroUsd must declare nullable: true"
    );

    // PUT operation must document uniform 404 for missing or inaccessible key references.
    let put_header = "\n  /v1/workspaces/{workspaceId}/model-key-limits/{keyRefId}:\n";
    let put_start = yaml
        .find(put_header)
        .expect("PUT model-key-limits path in openapi.yaml")
        + put_header.len();
    let put_rest = &yaml[put_start..];
    let put_end = put_rest.find("\n  /").unwrap_or(put_rest.len());
    let put_slice = &put_rest[..put_end];
    assert!(
        put_slice.contains("\"404\":"),
        "PUT /model-key-limits/{{keyRefId}} must document 404 for missing or inaccessible references"
    );

    // #7737 workspace-wide monthly cap DTO & OpenAPI schema parity + bounds + zero secrets.
    let ws_cap_dto = workspace_cap_dto_from_record(&WorkspaceMonthlyCapRecord {
        workspace_id: ws,
        monthly_cap: OptionalKeyLimit::Unlimited,
        updated_at: start,
    });
    let ws_cap_json =
        serde_json::to_value(&ws_cap_dto).expect("serialize WorkspaceModelKeyMonthlyCapDto");
    assert_eq!(
        ws_cap_json["schema"],
        WORKSPACE_MODEL_KEY_MONTHLY_CAP_SCHEMA
    );
    assert!(ws_cap_json["monthlyCapMicroUsd"].is_null());
    assert_eq!(
        keys(&ws_cap_json),
        property_names(&yaml, "WorkspaceModelKeyMonthlyCap"),
        "WorkspaceModelKeyMonthlyCapDto fields must match OpenAPI WorkspaceModelKeyMonthlyCap"
    );
    assert_eq!(
        property_names(&yaml, "PutWorkspaceModelKeyMonthlyCapRequest"),
        vec!["monthlyCapMicroUsd".to_string()]
    );
    for schema_name in [
        "PutWorkspaceModelKeyMonthlyCapRequest",
        "WorkspaceModelKeyMonthlyCap",
    ] {
        let block = schema_block(&yaml, schema_name);
        assert!(block.contains("additionalProperties: false"));
        assert!(block.contains("nullable: true"));
        assert!(block.contains("minimum: 0"));
        assert!(block.contains("maximum: 1000000000000"));
    }
    assert!(
        yaml.contains("\n  /v1/workspaces/{workspaceId}/model-key-monthly-cap:\n"),
        "openapi.yaml must declare /v1/workspaces/{{workspaceId}}/model-key-monthly-cap"
    );
    let cap_header = "\n  /v1/workspaces/{workspaceId}/model-key-monthly-cap:\n";
    let cap_start = yaml
        .find(cap_header)
        .expect("model-key-monthly-cap path in openapi.yaml")
        + cap_header.len();
    let cap_rest = &yaml[cap_start..];
    let cap_end = cap_rest.find("\n  /").unwrap_or(cap_rest.len());
    let cap_slice = &cap_rest[..cap_end];
    assert!(
        cap_slice.contains(WORKSPACE_MONTHLY_CAP_UNAVAILABLE_CODE),
        "PUT /model-key-monthly-cap must document {WORKSPACE_MONTHLY_CAP_UNAVAILABLE_CODE} (#7994)"
    );
}

#[test]
fn both_model_key_limit_operations_are_registered_in_sampled_manifest() {
    let sampled = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../scripts/openapi_sampled_on_rust.txt"
    ))
    .expect("read openapi_sampled_on_rust.txt");
    for line in [
        "GET /v1/workspaces/{workspaceId}/model-key-limits",
        "PUT /v1/workspaces/{workspaceId}/model-key-limits/{keyRefId}",
        "GET /v1/workspaces/{workspaceId}/model-key-monthly-cap",
        "PUT /v1/workspaces/{workspaceId}/model-key-monthly-cap",
    ] {
        assert!(
            sampled.lines().any(|l| l.trim() == line),
            "missing `{line}` in scripts/openapi_sampled_on_rust.txt"
        );
    }
}

#[test]
fn bootstrap_roles_and_runtime_roles_have_identical_model_key_ledger_lockdown_block() {
    const BEGIN: &str = "-- BEGIN model-key-ledger-lockdown";
    let migrations_dir = std::path::Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../server/Migrations"
    ));
    let mut carrying_migrations: Vec<(i64, std::path::PathBuf, String)> =
        std::fs::read_dir(migrations_dir)
            .expect("read server/Migrations")
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let path = entry.path();
                let name = path.file_name()?.to_str()?;
                if !name.ends_with(".sql") {
                    return None;
                }
                let num: i64 = name.split('_').next()?.parse().ok()?;
                let sql = std::fs::read_to_string(&path)
                    .unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
                if sql.contains(BEGIN) {
                    Some((num, path, sql))
                } else {
                    None
                }
            })
            .collect();
    carrying_migrations.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let (_, migration_path, migration) = carrying_migrations
        .pop()
        .expect("expected at least one migration carrying model-key-ledger-lockdown");
    let dev = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql/bootstrap_roles.sql"
    ))
    .expect("read bootstrap_roles.sql");
    let runtime = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql/bootstrap_runtime_roles.sql"
    ))
    .expect("read bootstrap_runtime_roles.sql");

    let migration_label = migration_path.display().to_string();
    let migration_block = extract_lockdown_block(&migration, &migration_label);
    let dev_block = extract_lockdown_block(&dev, "bootstrap_roles.sql");
    let runtime_block = extract_lockdown_block(&runtime, "bootstrap_runtime_roles.sql");
    assert_eq!(
        migration_block, dev_block,
        "model-key-ledger-lockdown block drifted between {migration_label} and bootstrap_roles.sql"
    );
    assert_eq!(
        dev_block, runtime_block,
        "model-key-ledger-lockdown block drifted between bootstrap_roles.sql and bootstrap_runtime_roles.sql"
    );
    assert!(dev_block.contains("momo_key_ledger_worker"));
    assert!(dev_block.contains("momo_key_ledger_definer"));
    assert!(dev_block.contains("momo_key_ref_definer"));
    assert!(dev_block.contains("public.model_key_team_ref_exists(uuid, boolean)"));
    assert!(dev_block
        .contains("GRANT momo_key_ledger_worker TO momo_worker WITH INHERIT FALSE, SET TRUE"));
}

#[test]
fn openapi_schemas_match_unknown_hold_wire_dtos_and_lockdown_block_matches_migration() {
    let yaml = spec();
    let ws = Uuid::from_u128(0x1111);
    let key = Uuid::from_u128(0x2222);
    let owner = Uuid::from_u128(0x3333);
    let req = Uuid::from_u128(0x4444);
    let hold_id = Uuid::from_u128(0x5555);
    let att_id = Uuid::from_u128(0x6666);
    let alert_id = Uuid::from_u128(0x7777);
    let ts = Utc.with_ymd_and_hms(2026, 12, 20, 6, 0, 0).unwrap();

    let hold_dto = unknown_hold_dto_from_record(&ModelKeyUnknownHoldRecord {
        id: hold_id,
        workspace_id: ws,
        key_ref_id: key,
        key_scope: KeyLimitScope::Personal,
        owner_member_id: Some(owner),
        requester_member_id: Some(req),
        trigger_attempt_id: att_id,
        held_at: ts,
        confirmed_at: Some(ts),
        confirmed_by: Some(owner),
    });
    let alert_dto = unknown_alert_dto_from_record(&ModelKeyUnknownAlertRecord {
        id: alert_id,
        workspace_id: ws,
        key_ref_id: key,
        key_scope: KeyLimitScope::Personal,
        owner_member_id: Some(owner),
        requester_member_id: Some(req),
        reason: ModelKeyUnknownAlertReason::UnknownThresholdHold,
        target_audience: ModelKeyUnknownAlertAudience::KeyOwner,
        hold_id: Some(hold_id),
        period_start: Some(ts),
        pending_unknown_count: 4,
        unknown_reserved_micro_usd: 2_000_000,
        created_at: ts,
    });
    let hold_json = serde_json::to_value(&hold_dto).expect("serialize hold dto");
    let alert_json = serde_json::to_value(&alert_dto).expect("serialize alert dto");
    let list_json = serde_json::to_value(ModelKeyUnknownHoldListResponse {
        schema: MODEL_KEY_UNKNOWN_HOLDS_SCHEMA,
        holds: vec![hold_dto],
        alerts: vec![alert_dto],
    })
    .expect("serialize hold list");
    let confirm_json = serde_json::to_value(ConfirmModelKeyUnknownHoldResponse {
        schema: MODEL_KEY_UNKNOWN_HOLD_CONFIRM_SCHEMA,
        outcome: "confirmed",
        changed: true,
        hold: unknown_hold_dto_from_record(&ModelKeyUnknownHoldRecord {
            id: hold_id,
            workspace_id: ws,
            key_ref_id: key,
            key_scope: KeyLimitScope::Team,
            owner_member_id: None,
            requester_member_id: Some(req),
            trigger_attempt_id: att_id,
            held_at: ts,
            confirmed_at: None,
            confirmed_by: None,
        }),
    })
    .expect("serialize confirm response");

    assert_eq!(
        keys(&hold_json),
        property_names(&yaml, "ModelKeyUnknownHold")
    );
    assert_eq!(
        keys(&alert_json),
        property_names(&yaml, "ModelKeyUnknownAlert")
    );
    assert_eq!(
        keys(&list_json),
        property_names(&yaml, "ModelKeyUnknownHoldList")
    );
    assert_eq!(
        keys(&confirm_json),
        property_names(&yaml, "ConfirmModelKeyUnknownHoldResponse")
    );
    for schema_name in [
        "ModelKeyUnknownHold",
        "ModelKeyUnknownAlert",
        "ModelKeyUnknownHoldList",
        "ConfirmModelKeyUnknownHoldResponse",
    ] {
        let block = schema_block(&yaml, schema_name);
        assert!(block.contains("additionalProperties: false"));
        for prop in property_names(&yaml, schema_name) {
            let lower = prop.to_ascii_lowercase();
            for forbidden in ["apikey", "bearer", "ciphertext", "fingerprint", "balance"] {
                assert!(
                    !lower.contains(forbidden),
                    "OpenAPI `{schema_name}` property `{prop}` must not expose `{forbidden}`"
                );
            }
        }
    }
    assert!(yaml.contains("\n  /v1/workspaces/{workspaceId}/model-key-unknown-holds:\n"));
    assert!(yaml
        .contains("\n  /v1/workspaces/{workspaceId}/model-key-unknown-holds/{holdId}/confirm:\n"));

    const BEGIN: &str = "-- BEGIN model-key-unknown-hold-lockdown";
    const END: &str = "-- END model-key-unknown-hold-lockdown";
    let extract = |sql: &str, path: &str| {
        let start = sql
            .find(BEGIN)
            .unwrap_or_else(|| panic!("{path}: missing `{BEGIN}`"));
        let end_rel = sql[start..]
            .find(END)
            .unwrap_or_else(|| panic!("{path}: missing `{END}`"));
        sql[start..start + end_rel + END.len()].to_string()
    };
    let mig = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../server/Migrations/304_model_key_unknown_hold.sql"
    ))
    .expect("read 304 migration");
    let dev = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql/bootstrap_roles.sql"
    ))
    .expect("read bootstrap_roles.sql");
    let rt = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql/bootstrap_runtime_roles.sql"
    ))
    .expect("read bootstrap_runtime_roles.sql");
    assert_eq!(extract(&mig, "304"), extract(&dev, "bootstrap_roles.sql"));
    assert_eq!(
        extract(&dev, "bootstrap_roles.sql"),
        extract(&rt, "bootstrap_runtime_roles.sql")
    );
    assert!(
        mig.contains("-- BACKFILL_START model-key-unknown-hold")
            && mig.contains("LOCK TABLE public.model_key_attempt IN EXCLUSIVE MODE;")
            && mig.contains("-- BACKFILL_END model-key-unknown-hold"),
        "304 migration must backfill pre-existing >=4 unknown attempts atomically under EXCLUSIVE lock"
    );
}

#[test]
fn openapi_schemas_match_unknown_attempt_wire_dtos_and_forbid_secrets_or_balance() {
    let yaml = spec();
    let ws = Uuid::from_u128(0x1111);
    let run = Uuid::from_u128(0x2222);
    let key = Uuid::from_u128(0x3333);
    let owner = Uuid::from_u128(0x4444);
    let req = Uuid::from_u128(0x5555);
    let att_id = Uuid::from_u128(0x6666);
    let start = Utc.with_ymd_and_hms(2026, 12, 1, 0, 0, 0).unwrap();
    let end = Utc.with_ymd_and_hms(2027, 1, 1, 0, 0, 0).unwrap();

    let attempt_dto = unknown_attempt_dto_from_record(&ModelKeyUnknownAttemptRecord {
        id: att_id,
        workspace_id: ws,
        run_id: run,
        key_ref_id: key,
        key_scope: KeyLimitScope::Personal,
        owner_member_id: Some(owner),
        requester_member_id: Some(req),
        model: "gpt-4o".to_string(),
        period_tz: "UTC".to_string(),
        period_start: start,
        period_end: end,
        max_reserved_micro_usd: 2_000_000,
        unknown_marked_at: start,
    });
    let attempt_json = serde_json::to_value(&attempt_dto).expect("serialize attempt dto");
    let list_json = serde_json::to_value(ModelKeyUnknownAttemptListResponse {
        schema: MODEL_KEY_UNKNOWN_ATTEMPTS_SCHEMA,
        attempts: vec![attempt_dto],
    })
    .expect("serialize attempt list");
    let close_json = serde_json::to_value(CloseModelKeyUnknownAttemptResponse {
        schema: MODEL_KEY_UNKNOWN_ATTEMPT_CLOSE_SCHEMA,
        outcome: "closed",
        changed: true,
        attempt_id: att_id.to_string(),
        period_start_ms: start.timestamp_millis(),
        confirmed_spent_micro_usd: 1_000_000,
        active_reserved_micro_usd: 0,
        unknown_reserved_micro_usd: 6_000_000,
    })
    .expect("serialize close response");

    assert_eq!(
        keys(&attempt_json),
        property_names(&yaml, "ModelKeyUnknownAttempt")
    );
    assert_eq!(
        keys(&list_json),
        property_names(&yaml, "ModelKeyUnknownAttemptList")
    );
    assert_eq!(
        keys(&close_json),
        property_names(&yaml, "CloseModelKeyUnknownAttemptResponse")
    );
    assert_eq!(
        property_names(&yaml, "CloseModelKeyUnknownAttemptRequest"),
        vec![
            "actualCostMicroUsd".to_string(),
            "evidence".to_string(),
            "evidenceRef".to_string(),
        ]
    );
    for schema_name in [
        "ModelKeyUnknownAttempt",
        "ModelKeyUnknownAttemptList",
        "CloseModelKeyUnknownAttemptRequest",
        "CloseModelKeyUnknownAttemptResponse",
    ] {
        let block = schema_block(&yaml, schema_name);
        assert!(block.contains("additionalProperties: false"));
        for prop in property_names(&yaml, schema_name) {
            let lower = prop.to_ascii_lowercase();
            for forbidden in ["apikey", "bearer", "ciphertext", "fingerprint", "balance"] {
                assert!(
                    !lower.contains(forbidden),
                    "OpenAPI `{schema_name}` property `{prop}` must not expose `{forbidden}`"
                );
            }
        }
    }
    assert!(yaml.contains("\n  /v1/workspaces/{workspaceId}/model-key-unknown-attempts:\n"));
    assert!(yaml.contains(
        "\n  /v1/workspaces/{workspaceId}/model-key-unknown-attempts/{attemptId}/close:\n"
    ));
}
