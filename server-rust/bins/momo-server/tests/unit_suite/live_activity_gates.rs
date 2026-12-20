//! #7520 (ADR-0204 증보 8, LA-E1) — static/offline contract & security guards for
//! Live Activity token registration, token purpose separation, session lineage
//! preservation, and single status reduction.
//!
//! Guards:
//! 1. `live-activity-registration-lockdown` block is byte-identical across
//!    `infra/rust/sql/bootstrap_roles.sql`, `infra/rust/sql/bootstrap_runtime_roles.sql`,
//!    and any landed `*_live_activity_registration.sql` migration, locking down BOTH
//!    `live_activity_registration` and `apns_token_purpose`.
//! 2. Migration bounds lock wait (`lock_timeout`), uses `NOT VALID` + `VALIDATE CONSTRAINT`
//!    for parent FKs, stores SHA-256 `token_hash` (never raw token) in unique indexes,
//!    and backfills `apns_token_purpose` from `push_token`.
//! 3. Security review r1 High 1–3 & Medium 2–4 invariants:
//!    - High 1 (R5): revoked/dormant device (0 active `push_token`s) is rejected until re-registered.
//!    - High 2 (AC 1): `device.rs` and `live_activity.rs` both atomically claim `apns_token_purpose`
//!      and reject cross-workspace & opposite-purpose collisions without cross-tenant raw reads.
//!    - High 3 (ADR LA2-1/LA2-3/R1): rotation never overwrites `session_id` and rejects other
//!      session lineages with zero writes.
//!    - Medium 2: expired rows (`expires_at <= now()`) are scrubbed as `ttl_expired` and rejected.
//!    - Medium 3: rate-limit key isolates callers per `(workspace, member, device)`.
//!    - Medium 4: `UPSERT_RUN_VISIBILITY_SQL` takes `FOR SHARE OF c, vm` and enforces DM `history_from_seq`.
//! 4. `docs/api/openapi.yaml` documents `PUT`/`GET`/`DELETE` on the exact Live Activity
//!    path block and `LiveActivity*` schema block (scoped, not whole-file substring search).

use std::fs;
use std::path::{Path, PathBuf};

use uuid::Uuid;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .expect("repo root")
}

fn extract_marked_block<'a>(text: &'a str, begin: &str, end: &str, label: &str) -> &'a str {
    let start = text
        .find(begin)
        .unwrap_or_else(|| panic!("{label}: missing marker `{begin}`"));
    let tail = &text[start..];
    let stop = tail
        .find(end)
        .unwrap_or_else(|| panic!("{label}: missing marker `{end}`"));
    &tail[..stop + end.len()]
}

fn extract_yaml_section<'a>(text: &'a str, header: &str, indent: usize) -> &'a str {
    let needle = format!("\n{}{header}", " ".repeat(indent));
    let start = text
        .find(&needle)
        .unwrap_or_else(|| panic!("openapi.yaml missing section `{header}` at indent {indent}"))
        + 1;
    let body = &text[start..];
    let mut end = body.len();
    for (offset, line) in body.match_indices('\n') {
        let rest = &body[offset + line.len()..];
        if rest.is_empty() {
            break;
        }
        let next_line = rest.split('\n').next().unwrap_or("");
        if next_line.trim().is_empty() || next_line.trim_start().starts_with('#') {
            continue;
        }
        let leading = next_line.bytes().take_while(|b| *b == b' ').count();
        if leading <= indent {
            end = offset + 1;
            break;
        }
    }
    &body[..end]
}

#[test]
fn live_activity_lockdown_block_is_identical_across_bootstrap_and_migration() {
    const BEGIN: &str = "-- BEGIN live-activity-registration-lockdown";
    const END: &str = "-- END live-activity-registration-lockdown";

    let root = repo_root();
    let bootstrap_roles =
        fs::read_to_string(root.join("infra/rust/sql/bootstrap_roles.sql")).unwrap();
    let bootstrap_runtime =
        fs::read_to_string(root.join("infra/rust/sql/bootstrap_runtime_roles.sql")).unwrap();

    let roles_block = extract_marked_block(&bootstrap_roles, BEGIN, END, "bootstrap_roles.sql");
    let runtime_block = extract_marked_block(
        &bootstrap_runtime,
        BEGIN,
        END,
        "bootstrap_runtime_roles.sql",
    );
    assert_eq!(
        roles_block, runtime_block,
        "bootstrap_roles.sql and bootstrap_runtime_roles.sql lockdown blocks must be byte-identical"
    );
    assert!(roles_block.contains("live_activity_registration"));
    assert!(roles_block.contains("apns_token_purpose"));
    assert!(roles_block.contains("ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']"));
    assert!(roles_block.contains("ARRAY['SELECT', 'INSERT']"));
    assert!(!roles_block.contains("BYPASSRLS"));

    let mut matched = 0;
    let migrations_dir = root.join("server/Migrations");
    for entry in fs::read_dir(&migrations_dir).expect("read server/Migrations") {
        let path = entry.expect("entry").path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.contains("live_activity_registration") && name.ends_with(".sql") {
            matched += 1;
            let mig_text = fs::read_to_string(&path).unwrap();
            let mig_block = extract_marked_block(&mig_text, BEGIN, END, name);
            assert_eq!(
                roles_block, mig_block,
                "migration {name} lockdown block must be byte-identical to bootstrap_roles.sql"
            );
            assert!(mig_text.contains("set_config('lock_timeout'"));
            assert!(mig_text.contains("NOT VALID"));
            assert!(mig_text.contains("VALIDATE CONSTRAINT"));
            assert!(mig_text.contains("ENABLE ROW LEVEL SECURITY"));
            assert!(mig_text.contains("FORCE ROW LEVEL SECURITY"));
            assert!(mig_text.contains("app.workspace_id"));
            assert!(mig_text.contains("live_activity_device_active_uniq"));
            assert!(mig_text.contains("live_activity_device_activity_uniq"));
            assert!(mig_text.contains("live_activity_token_active_uniq"));
            assert!(mig_text.contains("CREATE TABLE IF NOT EXISTS apns_token_purpose"));
            assert!(mig_text.contains("PRIMARY KEY (token_hash, apns_env)"));
            assert!(mig_text.contains("FROM public.push_token"));
            // Unique index must key on SHA-256 `token_hash`, never raw `activity_push_token`,
            // so PG unique-violation DETAIL logs cannot expose raw tokens.
            let uniq_idx = extract_marked_block(
                &mig_text,
                "CREATE UNIQUE INDEX IF NOT EXISTS live_activity_token_active_uniq",
                ";",
                name,
            );
            assert!(
                uniq_idx.contains("(token_hash, apns_env)")
                    && !uniq_idx.contains("activity_push_token"),
                "live_activity_token_active_uniq must index (token_hash, apns_env), not raw token: {uniq_idx}"
            );
            assert!(!mig_text.contains("SECURITY DEFINER"));
        }
    }
    assert_eq!(matched, 1, "expected one live activity migration");
}

#[test]
fn live_activity_route_preserves_session_lock_no_store_and_revocation_hooks() {
    let root = repo_root();
    let route_src =
        fs::read_to_string(root.join("server-rust/bins/momo-server/src/routes/live_activity.rs"))
            .unwrap();
    let route_prod = route_src.split("#[cfg(test)]").next().unwrap_or(&route_src);

    for required in [
        "require_live_activity_enabled",
        "FullPersonSession",
        "no_store_middleware",
        "with_tenant_tx_prelude",
        "LIVE_ACTIVITY_MAX_BODY_BYTES",
        "resolve_live_activity_status_in_tx",
        "live_activity_rate_limit_key",
    ] {
        assert!(
            route_prod.contains(required),
            "routes/live_activity.rs missing `{required}`"
        );
    }

    let device_src =
        fs::read_to_string(root.join("server-rust/crates/momo-push/src/device.rs")).unwrap();
    let device_prod = device_src
        .split("#[cfg(test)]")
        .next()
        .unwrap_or(&device_src);
    assert!(
        device_prod.contains("claim_apns_token_purpose_in_tx")
            && device_prod.contains("APNS_TOKEN_PURPOSE_ALERT"),
        "device.rs must atomically claim apns_token_purpose with APNS_TOKEN_PURPOSE_ALERT"
    );

    let la_src =
        fs::read_to_string(root.join("server-rust/crates/momo-push/src/live_activity.rs")).unwrap();
    let la_prod = la_src.split("#[cfg(test)]").next().unwrap_or(&la_src);
    assert!(
        la_prod.contains("claim_apns_token_purpose_in_tx")
            && la_prod.contains("APNS_TOKEN_PURPOSE_LIVE_ACTIVITY"),
        "live_activity.rs must atomically claim apns_token_purpose with APNS_TOKEN_PURPOSE_LIVE_ACTIVITY"
    );

    let session_end_src =
        fs::read_to_string(root.join("server-rust/bins/momo-server/src/session_end.rs")).unwrap();
    assert!(session_end_src.contains("end_session_live_activities_in_tx"));
    assert!(session_end_src.contains("end_member_live_activities_in_tx"));

    let channels_src =
        fs::read_to_string(root.join("server-rust/bins/momo-server/src/routes/channels.rs"))
            .unwrap();
    assert!(channels_src.contains("end_channel_live_activities_in_tx"));
    assert!(channels_src.contains("end_channel_member_live_activities_in_tx"));

    let lifecycle_src = fs::read_to_string(
        root.join("server-rust/bins/momo-server/src/routes/member_lifecycle.rs"),
    )
    .unwrap();
    assert!(lifecycle_src.contains("end_channel_member_live_activities_in_tx"));

    let dm_leave_src =
        fs::read_to_string(root.join("server-rust/bins/momo-server/src/routes/dm_leave.rs"))
            .unwrap();
    assert!(dm_leave_src.contains("end_channel_member_live_activities_in_tx"));
}

#[test]
fn live_activity_security_r1_high_guards_hold() {
    use momo_push::{
        check_active_device_env, evaluate_existing_activity, evaluate_token_purpose_claim,
        ExistingActivityDecision, ExistingActivitySnapshot, LiveActivityRejection,
        APNS_TOKEN_PURPOSE_ALERT, APNS_TOKEN_PURPOSE_LIVE_ACTIVITY,
        ROTATE_LIVE_ACTIVITY_TOKEN_SQL_PREFIX, UPSERT_RUN_VISIBILITY_SQL,
    };
    use momo_server::routes::live_activity::live_activity_rate_limit_key;

    // High 1: revoked/dormant device with zero active push_token rows must be rejected.
    assert_eq!(
        check_active_device_env(&[], None, "production"),
        Err(LiveActivityRejection::DeviceNotFound)
    );
    assert_eq!(
        check_active_device_env(&["production".to_string()], None, "production"),
        Ok(())
    );

    // High 2: cross-workspace (RLS-hidden -> None) and opposite-purpose token claims must conflict.
    assert_eq!(
        evaluate_token_purpose_claim(None, None, APNS_TOKEN_PURPOSE_LIVE_ACTIVITY),
        Err(LiveActivityRejection::TokenConflict)
    );
    assert_eq!(
        evaluate_token_purpose_claim(
            None,
            Some(APNS_TOKEN_PURPOSE_ALERT),
            APNS_TOKEN_PURPOSE_LIVE_ACTIVITY,
        ),
        Err(LiveActivityRejection::TokenConflict)
    );
    assert_eq!(
        evaluate_token_purpose_claim(
            None,
            Some(APNS_TOKEN_PURPOSE_LIVE_ACTIVITY),
            APNS_TOKEN_PURPOSE_ALERT,
        ),
        Err(LiveActivityRejection::TokenConflict)
    );

    // High 3 & Medium 2: rotation rejects other session lineage and expired rows, and SQL never overwrites session_id.
    let run_id = Uuid::from_u128(1);
    let sess_1 = Uuid::from_u128(10);
    let sess_2 = Uuid::from_u128(20);
    let snap = ExistingActivitySnapshot {
        run_id,
        session_id: sess_1,
        apns_env: "production",
        ended: false,
        expired: false,
    };
    assert_eq!(
        evaluate_existing_activity(&snap, sess_1, run_id, "production"),
        ExistingActivityDecision::Rotate
    );
    assert_eq!(
        evaluate_existing_activity(&snap, sess_2, run_id, "production"),
        ExistingActivityDecision::SessionMismatch
    );
    let expired_snap = ExistingActivitySnapshot {
        expired: true,
        ..snap
    };
    assert_eq!(
        evaluate_existing_activity(&expired_snap, sess_1, run_id, "production"),
        ExistingActivityDecision::ExpiredNeedsScrub
    );
    let (set_part, where_part) = ROTATE_LIVE_ACTIVITY_TOKEN_SQL_PREFIX
        .split_once("WHERE")
        .expect("rotation SQL has SET and WHERE");
    assert!(!set_part.contains("session_id"));
    assert!(where_part.contains("session_id = $5"));
    assert!(where_part.contains("expires_at > now()"));

    // Medium 3: rate-limit key separates distinct callers targeting the same device.
    let ws = Uuid::from_u128(100);
    let dev = Uuid::from_u128(200);
    assert_ne!(
        live_activity_rate_limit_key(ws, Uuid::from_u128(1), dev),
        live_activity_rate_limit_key(ws, Uuid::from_u128(2), dev)
    );

    // Medium 4: run visibility query locks channel & membership and respects DM history_from_seq.
    assert!(UPSERT_RUN_VISIBILITY_SQL.contains("FOR SHARE OF c, vm"));
    assert!(UPSERT_RUN_VISIBILITY_SQL.contains("history_from_seq"));
}

#[test]
fn openapi_covers_live_activity_routes_statuses_and_all_closed_error_codes() {
    use momo_push::LiveActivityStatus;
    use momo_server::routes::live_activity as la;

    let root = repo_root();
    let openapi = fs::read_to_string(root.join("docs/api/openapi.yaml")).unwrap();

    // Scope assertions to the Live Activity path block and Live Activity component schemas
    // so unrelated endpoints/schemas cannot mask omissions.
    let path_block = extract_yaml_section(
        &openapi,
        "/v1/workspaces/{workspaceId}/devices/{deviceId}/live-activity:",
        2,
    );
    let status_schema = extract_yaml_section(&openapi, "LiveActivityStatus:", 4);
    let put_req_schema = extract_yaml_section(&openapi, "PutLiveActivityRequest:", 4);
    let dto_schema = extract_yaml_section(&openapi, "LiveActivityDto:", 4);
    let put_resp_schema = extract_yaml_section(&openapi, "PutLiveActivityResponse:", 4);
    let get_resp_schema = extract_yaml_section(&openapi, "GetLiveActivityResponse:", 4);
    let del_resp_schema = extract_yaml_section(&openapi, "DeleteLiveActivityResponse:", 4);

    for needle in [
        "operationId: putDeviceLiveActivity",
        "operationId: getDeviceLiveActivity",
        "operationId: deleteDeviceLiveActivity",
        "Cache-Control",
        "no-store",
        "already_ended_or_replaced",
        "stopped_by_user",
    ] {
        assert!(
            path_block.contains(needle),
            "Live Activity OpenAPI path block missing `{needle}`"
        );
    }

    assert!(put_req_schema.contains("additionalProperties: false"));
    assert!(dto_schema.contains("additionalProperties: false"));
    assert!(put_resp_schema.contains("LiveActivityDto"));
    assert!(get_resp_schema.contains("nullable: true"));
    assert!(del_resp_schema.contains("stopped_by_user"));

    for status in [
        LiveActivityStatus::Queued,
        LiveActivityStatus::Claimed,
        LiveActivityStatus::Running,
        LiveActivityStatus::Paused,
        LiveActivityStatus::AwaitingApproval,
        LiveActivityStatus::Delayed,
        LiveActivityStatus::Succeeded,
        LiveActivityStatus::Failed,
        LiveActivityStatus::TimedOut,
        LiveActivityStatus::Cancelled,
        LiveActivityStatus::Ended,
    ] {
        let label = status.as_wire();
        assert!(
            status_schema.contains(&format!("- {label}")),
            "LiveActivityStatus schema must document `{label}`"
        );
    }

    for code in la::ALL_ERROR_CODES {
        assert!(
            path_block.contains(code),
            "Live Activity OpenAPI path block must document error code `{code}`"
        );
    }
}

#[test]
fn live_activity_r2_cross_workspace_legacy_push_token_and_expiry_guards_hold() {
    use momo_push::is_token_conflict_constraint;

    let root = repo_root();

    // 1. Migration DB-level synchronization: INVOKER triggers on push_token &
    //    live_activity_registration installed BEFORE backfill + post-backfill fail-closed check.
    let migrations_dir = root.join("server/Migrations");
    let mut matched = 0;
    for entry in fs::read_dir(&migrations_dir).expect("read server/Migrations") {
        let path = entry.expect("entry").path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.contains("live_activity_registration") && name.ends_with(".sql") {
            matched += 1;
            let mig = fs::read_to_string(&path).unwrap();

            assert!(
                !mig.contains("SECURITY DEFINER"),
                "{name}: triggers/functions must stay SECURITY INVOKER (zero SECURITY DEFINER)"
            );

            for required in [
                "CREATE OR REPLACE FUNCTION sync_push_token_apns_purpose()",
                "REVOKE ALL ON FUNCTION sync_push_token_apns_purpose() FROM PUBLIC;",
                "CREATE OR REPLACE FUNCTION guard_push_token_identity_immutable()",
                "REVOKE ALL ON FUNCTION guard_push_token_identity_immutable() FROM PUBLIC;",
                "CREATE OR REPLACE FUNCTION sync_live_activity_apns_purpose()",
                "REVOKE ALL ON FUNCTION sync_live_activity_apns_purpose() FROM PUBLIC;",
                "SET search_path = public, pg_temp",
                "CREATE TRIGGER push_token_sync_apns_purpose_trg",
                "AFTER INSERT ON public.push_token",
                "EXECUTE FUNCTION sync_push_token_apns_purpose();",
                "CREATE TRIGGER push_token_identity_immutable_trg",
                "BEFORE UPDATE OF workspace_id, apns_token, env ON public.push_token",
                "EXECUTE FUNCTION guard_push_token_identity_immutable();",
                "CREATE TRIGGER live_activity_sync_apns_purpose_trg",
                "AFTER INSERT OR UPDATE OF workspace_id, token_hash, apns_env ON public.live_activity_registration",
                "WHEN (NEW.token_hash IS NOT NULL)",
                "EXECUTE FUNCTION sync_live_activity_apns_purpose();",
                "CONSTRAINT = 'apns_token_purpose_pkey'",
                "ERRCODE = '23505'",
                "ERRCODE = '23514'",
            ] {
                assert!(
                    mig.contains(required),
                    "{name}: missing required r2 cross-workspace token sync DDL `{required}`"
                );
            }

            // Ordering: trigger installation MUST precede push_token backfill, and fail-closed
            // integrity verification MUST follow backfill so zero gap can exist on upgrade/rollback.
            let trig_pos = mig
                .find("CREATE TRIGGER push_token_sync_apns_purpose_trg")
                .expect("push_token trigger present");
            let backfill_pos = mig
                .find("INSERT INTO public.apns_token_purpose (workspace_id, token_hash, apns_env, purpose)\n    SELECT workspace_id, token_hash, apns_env, 'alert'\n      FROM to_backfill")
                .expect("push_token backfill present");
            let verify_pos = mig
                .find("apns_token_purpose backfill incomplete")
                .expect("post-backfill missing check present");
            let conflict_verify_pos = mig
                .find("apns_token_purpose integrity violation")
                .expect("post-backfill conflict check present");

            assert!(
                trig_pos < backfill_pos,
                "{name}: push_token trigger must be installed BEFORE push_token backfill"
            );
            assert!(
                backfill_pos < verify_pos && verify_pos < conflict_verify_pos,
                "{name}: post-backfill integrity verification must follow backfill"
            );
        }
    }
    assert_eq!(matched, 1, "expected one live activity migration");

    // 2. Write-error constraint classifier maps both active token uniq and purpose PK to TokenConflict.
    assert!(is_token_conflict_constraint(Some(
        "live_activity_token_active_uniq"
    )));
    assert!(is_token_conflict_constraint(Some(
        "apns_token_purpose_pkey"
    )));
    assert!(!is_token_conflict_constraint(Some(
        "live_activity_device_active_uniq"
    )));
    assert!(!is_token_conflict_constraint(None));

    // 3. PG conformance suite covers post-migration legacy push_token insert + rotation rejection
    //    AND shifts both selected_at and expires_at into the past in the expiry test (Medium).
    let pg_tests =
        fs::read_to_string(root.join("server-rust/bins/momo-server/tests/live_activity_pg.rs"))
            .unwrap();
    for needle in [
        "act-rls-b-legacy-new",
        "legacy_alert_token_a",
        "SET selected_at = now() - interval '8 hours 1 minute'",
        "expires_at = now() - interval '1 minute'",
    ] {
        assert!(
            pg_tests.contains(needle),
            "live_activity_pg.rs missing r2 conformance coverage `{needle}`"
        );
    }
    assert!(
        !pg_tests.contains("SET expires_at = now() - interval '1 second'"),
        "live_activity_pg.rs must not move expires_at before selected_at without shifting selected_at"
    );
}

#[test]
fn live_activity_r3_pre_migration_backfill_rls_off_and_row_count_guards_hold() {
    let root = repo_root();
    let migrations_dir = root.join("server/Migrations");
    let mut matched = 0;

    for entry in fs::read_dir(&migrations_dir).expect("read server/Migrations") {
        let path = entry.expect("entry").path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.contains("live_activity_registration") && name.ends_with(".sql") {
            matched += 1;
            let mig = fs::read_to_string(&path).unwrap();

            // Executable SQL lines (excluding `--` comments) must stay SECURITY INVOKER with zero BYPASSRLS grants.
            let sql_only: String = mig
                .lines()
                .filter(|line| !line.trim_start().starts_with("--"))
                .collect::<Vec<_>>()
                .join("\n");
            assert!(
                !sql_only.contains("SECURITY DEFINER"),
                "{name}: must not introduce SECURITY DEFINER"
            );
            assert!(
                !sql_only.contains("BYPASSRLS"),
                "{name}: must not introduce BYPASSRLS"
            );

            // Both preflight (before DDL) and backfill/verification (after trigger install)
            // must switch `row_security = off` locally inside DO blocks and restore it before exiting.
            let rls_off_needle = "PERFORM pg_catalog.set_config('row_security', 'off', true);";
            let rls_restore_needle =
                "PERFORM pg_catalog.set_config('row_security', COALESCE(v_prior_rls, 'on'), true);";
            let rls_off_positions: Vec<usize> =
                mig.match_indices(rls_off_needle).map(|(i, _)| i).collect();
            let rls_restore_positions: Vec<usize> = mig
                .match_indices(rls_restore_needle)
                .map(|(i, _)| i)
                .collect();
            assert_eq!(
                rls_off_positions.len(),
                2,
                "{name}: expected row_security=off in both preflight DO block and backfill DO block"
            );
            assert_eq!(
                rls_restore_positions.len(),
                2,
                "{name}: expected row_security restore in both preflight DO block and backfill DO block"
            );

            let preflight_probe_pos = mig
                .find("PERFORM 1 FROM public.push_token LIMIT 1;")
                .expect("preflight push_token RLS probe present");
            let create_la_pos = mig
                .find("CREATE TABLE IF NOT EXISTS live_activity_registration")
                .expect("live_activity_registration DDL present");
            let trig_pos = mig
                .find("CREATE TRIGGER push_token_sync_apns_purpose_trg")
                .expect("push_token trigger present");
            let backfill_insert_pos = mig
                .find("INSERT INTO public.apns_token_purpose (workspace_id, token_hash, apns_env, purpose)\n    SELECT workspace_id, token_hash, apns_env, 'alert'\n      FROM to_backfill")
                .expect("schema-qualified backfill INSERT present");
            let row_count_raise_pos = mig
                .find("IF inserted_count <> expected_insert_count THEN")
                .expect("expected vs inserted row count comparison present");
            let row_count_msg_pos = mig
                .find("apns_token_purpose backfill row count mismatch")
                .expect("row count mismatch RAISE EXCEPTION present");
            let missing_raise_pos = mig
                .find("apns_token_purpose backfill incomplete")
                .expect("missing count RAISE EXCEPTION present");
            let conflict_raise_pos = mig
                .find("apns_token_purpose integrity violation")
                .expect("conflict count RAISE EXCEPTION present");
            let matched_raise_pos = mig
                .find("IF matched_alert_count <> total_push_tokens THEN")
                .expect("total vs matched push_token count check present");
            let lockdown_pos = mig
                .find("-- BEGIN live-activity-registration-lockdown")
                .expect("lockdown block present");

            // Exact ordering:
            // preflight (row_security=off -> probe -> restore) < CREATE TABLE < trigger <
            // backfill (row_security=off -> INSERT -> row-count check -> missing/conflict/matched checks -> restore) < lockdown.
            assert!(
                rls_off_positions[0] < preflight_probe_pos
                    && preflight_probe_pos < rls_restore_positions[0]
                    && rls_restore_positions[0] < create_la_pos,
                "{name}: preflight row_security=off probe must run and restore before any DDL"
            );
            assert!(
                create_la_pos < trig_pos
                    && trig_pos < rls_off_positions[1]
                    && rls_off_positions[1] < backfill_insert_pos,
                "{name}: backfill row_security=off must run after trigger install and before backfill INSERT"
            );
            assert!(
                backfill_insert_pos < row_count_raise_pos
                    && row_count_raise_pos < row_count_msg_pos
                    && row_count_msg_pos < missing_raise_pos
                    && missing_raise_pos < conflict_raise_pos
                    && conflict_raise_pos < matched_raise_pos
                    && matched_raise_pos < rls_restore_positions[1]
                    && rls_restore_positions[1] < lockdown_pos,
                "{name}: row-count & integrity checks must run inside the row_security=off backfill block and restore before lockdown"
            );
        }
    }
    assert_eq!(matched, 1, "expected one live activity migration");

    // Isolated PG suite must test pre-migration two-workspace push_tokens before applying the
    // migration: NOBYPASSRLS failure + full rollback, sabotaged row-count abort, superuser
    // migration + row_security restore + idempotent re-apply, and post-migration cross-workspace
    // registration/rotation rejection + separate valid token success.
    let pg_tests =
        fs::read_to_string(root.join("server-rust/bins/momo-server/tests/live_activity_pg.rs"))
            .unwrap();
    for needle in [
        "async fn la_t6_pre_migration_push_tokens_rls_backfill_fail_closed_and_cross_workspace_rejection",
        "pre_alert_token_a",
        "pre_alert_token_b",
        "NOSUPERUSER NOBYPASSRLS",
        "row-level security",
        "apns_token_purpose backfill row count mismatch",
        "SHOW row_security;",
        "act-pre-mig-b-cross-new",
        "act-pre-mig-b-live",
    ] {
        assert!(
            pg_tests.contains(needle),
            "live_activity_pg.rs missing r3 pre-migration backfill conformance coverage `{needle}`"
        );
    }
}
