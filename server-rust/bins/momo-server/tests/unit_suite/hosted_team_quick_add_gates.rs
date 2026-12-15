//! #7505 (ADR-0162 증보 17, AI-E1) — static/offline contract guards for admin
//! channel quick-add of already-connected team hosted agents.
//!
//! Guards:
//! 1. `hosted-quick-add-preview-lockdown` block is byte-identical across
//!    `infra/rust/sql/bootstrap_roles.sql`, `infra/rust/sql/bootstrap_runtime_roles.sql`,
//!    and any landed `*_hosted_quick_add_preview_consumption.sql` migration.
//! 2. `routes/hosted_team_quick_add.rs` reuses `grant_hosted_channels_in_tx` (zero
//!    direct `UPDATE hosted_agent_connection`), checks `FullPersonSession`, takes
//!    `lock_in_place_grant_slot_in_tx`, uses `with_tenant_tx_prelude` (rollback
//!    on refusal), never reads `detected_client_name`/`detected_client_version`,
//!    and never writes `agent_run`/`agent_job`/`hosted_inbox`.
//! 3. `docs/api/openapi.yaml` and `docs/planning/ENGINE_HANDOFF.md` name both
//!    routes, `Cache-Control: no-store`, `additionalProperties: false`, and every
//!    closed refusal code in `routes::hosted_team_quick_add`.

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
fn hosted_quick_add_preview_lockdown_block_is_identical_across_bootstrap_and_migration() {
    const BEGIN: &str = "-- BEGIN hosted-quick-add-preview-lockdown";
    const END: &str = "-- END hosted-quick-add-preview-lockdown";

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
    assert!(roles_block.contains("hosted_quick_add_preview_consumption"));
    assert!(roles_block.contains("ARRAY['SELECT', 'INSERT', 'DELETE']"));
    assert!(!roles_block.contains("BYPASSRLS"));

    // Once planner places the migration in server/Migrations/, verify 3-way byte equality too.
    let migrations_dir = root.join("server/Migrations");
    for entry in fs::read_dir(&migrations_dir).expect("read server/Migrations") {
        let path = entry.expect("entry").path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.contains("hosted_quick_add_preview_consumption") && name.ends_with(".sql") {
            let mig_text = fs::read_to_string(&path).unwrap();
            let mig_block = extract_marked_block(&mig_text, BEGIN, END, name);
            assert_eq!(
                roles_block, mig_block,
                "migration {name} lockdown block must be byte-identical to bootstrap_roles.sql"
            );
            assert!(mig_text.contains("ENABLE ROW LEVEL SECURITY"));
            assert!(mig_text.contains("FORCE ROW LEVEL SECURITY"));
            assert!(mig_text.contains("app.workspace_id"));
            assert!(!mig_text.contains("SECURITY DEFINER"));
        }
    }
}

#[test]
fn hosted_team_quick_add_route_preserves_single_writer_session_lock_and_zero_job_invariants() {
    let root = repo_root();
    let route_src = fs::read_to_string(
        root.join("server-rust/bins/momo-server/src/routes/hosted_team_quick_add.rs"),
    )
    .unwrap();
    let prod = route_src.split("#[cfg(test)]").next().unwrap_or(&route_src);

    // Must reuse the existing single writer `grant_hosted_channels_in_tx` (ADR-0186 V5).
    assert!(prod.contains("grant_hosted_channels_in_tx("));
    assert!(
        !prod.contains("UPDATE hosted_agent_connection"),
        "quick-add route must never directly UPDATE hosted_agent_connection"
    );

    // Must enforce FullPersonSession, in-place grant advisory lock, and rollback-capable tenant tx.
    assert!(prod.contains("FullPersonSession"));
    assert!(prod.contains("lock_in_place_grant_slot_in_tx("));
    assert!(prod.contains("active_workspace_role_for_update("));
    assert!(prod.contains("with_tenant_tx_prelude("));
    assert!(prod.contains("no_store_middleware"));

    // Must never read external clientInfo or create runs/jobs/inbox/read-grants/team-memory.
    for forbidden in [
        "detected_client_name",
        "detected_client_version",
        "INSERT INTO agent_run",
        "INSERT INTO agent_job",
        "INSERT INTO hosted_inbox",
        "INSERT INTO outbox",
        "INSERT INTO agent_channel_read_grant",
        "INSERT INTO agent_team_memory_grant",
        "INSERT INTO hosted_channel_call_policy",
    ] {
        assert!(
            !prod.contains(forbidden),
            "quick-add route must not contain `{forbidden}`"
        );
    }
}

#[test]
fn openapi_and_engine_handoff_cover_both_routes_and_all_closed_refusal_codes() {
    use momo_server::routes::hosted_team_quick_add as qa;

    let root = repo_root();
    let openapi = fs::read_to_string(root.join("docs/api/openapi.yaml")).unwrap();
    let handoff = fs::read_to_string(root.join("docs/planning/ENGINE_HANDOFF.md")).unwrap();

    for needle in [
        "/v1/workspaces/{workspaceId}/channels/{channelId}/hosted-team-agents/addable:",
        "/v1/workspaces/{workspaceId}/channels/{channelId}/hosted-team-agents/{connectionId}/approve:",
        "operationId: listAddableHostedTeamAgents",
        "operationId: approveHostedTeamAgentQuickAdd",
        "ApproveHostedTeamAgentQuickAddRequest",
        "ApproveHostedTeamAgentQuickAddResponse",
        "ListAddableHostedTeamAgentsResponse",
        "Cache-Control",
        "no-store",
    ] {
        assert!(openapi.contains(needle), "openapi.yaml missing `{needle}`");
    }

    for code in [
        qa::CODE_INVALID_REQUEST,
        qa::CODE_FORBIDDEN,
        qa::CODE_NOT_FOUND,
        qa::CODE_HOSTED_DELIVERY_DISABLED,
        qa::CODE_CHANNEL_NOT_ELIGIBLE_QUICK_ADD,
        qa::CODE_PERSONAL_CONNECTION_REQUIRES_SEAT_REQUEST,
        momo_agent::CODE_CLASSIFICATION_PENDING,
        qa::CODE_CONNECTION_NOT_READY,
        qa::CODE_SCOPE_COMBINATION_NOT_ELIGIBLE,
        qa::CODE_READ_TIER_UNRESOLVABLE,
        qa::CODE_ALREADY_SEATED,
        qa::CODE_CHANNEL_LIMIT_REACHED,
        qa::CODE_PENDING_APPROVAL_EXISTS,
        qa::CODE_APPROVAL_PREVIEW_EXPIRED,
        qa::CODE_APPROVAL_PREVIEW_REUSED,
        qa::CODE_APPROVAL_PREVIEW_STALE,
    ] {
        assert!(
            openapi.contains(code),
            "openapi.yaml must document refusal code `{code}`"
        );
        assert!(
            handoff.contains(code),
            "ENGINE_HANDOFF.md must document refusal code `{code}`"
        );
    }

    for needle in [
        "hosted-team-agents/addable",
        "hosted-team-agents/{connection}/approve",
        "jobsEnqueued",
        "MOMO_HOSTED_QUICK_ADD_ENABLED",
    ] {
        assert!(
            handoff.contains(needle),
            "ENGINE_HANDOFF.md missing `{needle}`"
        );
    }
}
