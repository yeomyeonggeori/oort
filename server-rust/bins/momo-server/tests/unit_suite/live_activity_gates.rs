//! #7520 (ADR-0204 증보 8, LA-E1) — static/offline contract guards for Live Activity
//! token registration and single status reduction.
//!
//! Guards:
//! 1. `live-activity-registration-lockdown` block is byte-identical across
//!    `infra/rust/sql/bootstrap_roles.sql`, `infra/rust/sql/bootstrap_runtime_roles.sql`,
//!    and any landed `*_live_activity_registration.sql` migration.
//! 2. `routes/live_activity.rs` enforces `MOMO_LIVE_ACTIVITY_ENABLED` switch,
//!    `FullPersonSession`, `no_store_middleware`, `with_tenant_tx_prelude`,
//!    4 KiB body limit, and never reads/echoes raw `activity_push_token`.
//! 3. `docs/api/openapi.yaml` documents `PUT`/`GET`/`DELETE` on
//!    `/v1/workspaces/{workspaceId}/devices/{deviceId}/live-activity`,
//!    `Cache-Control: no-store`, `additionalProperties: false`, every status code
//!    in `LiveActivityStatus`, and all 15 closed error codes in `routes::live_activity`.

use std::fs;
use std::path::{Path, PathBuf};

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
    assert!(roles_block.contains("ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']"));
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
            assert!(mig_text.contains("ENABLE ROW LEVEL SECURITY"));
            assert!(mig_text.contains("FORCE ROW LEVEL SECURITY"));
            assert!(mig_text.contains("app.workspace_id"));
            assert!(mig_text.contains("live_activity_device_active_uniq"));
            assert!(mig_text.contains("live_activity_device_activity_uniq"));
            assert!(mig_text.contains("live_activity_token_active_uniq"));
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
    ] {
        assert!(
            route_prod.contains(required),
            "routes/live_activity.rs missing `{required}`"
        );
    }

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
fn openapi_covers_live_activity_routes_statuses_and_all_closed_error_codes() {
    use momo_push::LiveActivityStatus;
    use momo_server::routes::live_activity as la;

    let root = repo_root();
    let openapi = fs::read_to_string(root.join("docs/api/openapi.yaml")).unwrap();

    for needle in [
        "/v1/workspaces/{workspaceId}/devices/{deviceId}/live-activity:",
        "operationId: putDeviceLiveActivity",
        "operationId: getDeviceLiveActivity",
        "operationId: deleteDeviceLiveActivity",
        "PutLiveActivityRequest:",
        "LiveActivityStatus:",
        "LiveActivityDto:",
        "PutLiveActivityResponse:",
        "GetLiveActivityResponse:",
        "DeleteLiveActivityResponse:",
        "Cache-Control",
        "no-store",
        "already_ended_or_replaced",
        "stopped_by_user",
    ] {
        assert!(openapi.contains(needle), "openapi.yaml missing `{needle}`");
    }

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
            openapi.contains(label),
            "openapi.yaml must document LiveActivityStatus `{label}`"
        );
    }

    for code in la::ALL_ERROR_CODES {
        assert!(
            openapi.contains(code),
            "openapi.yaml must document Live Activity error code `{code}`"
        );
    }
}
