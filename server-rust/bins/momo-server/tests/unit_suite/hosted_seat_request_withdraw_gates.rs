//! #7527 (AI-E3) — static/offline contract guards for single-item withdrawal of
//! the requester's own pending personal hosted seat request.
//!
//! Guards:
//! 1. `routes::hosted_agent_connections::withdraw_own_seat_request` enforces
//!    `FullPersonSession`, `require_human`, `workspace_scope`, closed empty-body
//!    parsing, rollback-capable `with_tenant_tx_prelude`, in-place card sync,
//!    and audit `hosted_agent.seat.withdrawn`, while mounted under
//!    `no_store_middleware` with zero batch/membership/job/notification writes.
//! 2. `momo_agent::teammate_call::withdraw_own_seat_request_in_tx` locks the
//!    single `hosted_seat_request` row (`FOR UPDATE OF r`), checks workspace,
//!    connection, current active non-guest owner (`OWNER_STANDING_SQL`), and
//!    requester, sets `decided_by_member_id = NULL` and `status = 'withdrawn'`
//!    only when `status = 'pending'`.
//! 3. `docs/api/openapi.yaml` and its source parts declare the withdraw path,
//!    `WithdrawHostedSeatRequestResponse`, `Cache-Control: no-store`, and both
//!    success and failure examples.

use std::fs;
use std::path::{Path, PathBuf};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .expect("repo root")
}

fn slice_function<'a>(source: &'a str, fn_header: &str, label: &str) -> &'a str {
    let start = source
        .find(fn_header)
        .unwrap_or_else(|| panic!("{label}: missing `{fn_header}`"));
    let tail = &source[start..];
    let mut offset = 0;
    for line in tail.lines() {
        let end = (offset + line.len() + 1).min(tail.len());
        if offset > 0 && line == "}" {
            return &tail[..end];
        }
        offset = end;
    }
    tail
}

#[test]
fn withdraw_route_enforces_session_lock_null_decider_no_store_and_zero_collateral_writes() {
    let root = repo_root();
    let route_src = fs::read_to_string(
        root.join("server-rust/bins/momo-server/src/routes/hosted_agent_connections.rs"),
    )
    .expect("read routes/hosted_agent_connections.rs");
    let lib_src =
        fs::read_to_string(root.join("server-rust/bins/momo-server/src/lib.rs")).expect("lib.rs");
    let domain_src =
        fs::read_to_string(root.join("server-rust/crates/momo-agent/src/teammate_call.rs"))
            .expect("read teammate_call.rs");

    let handler = slice_function(
        &route_src,
        "pub async fn withdraw_own_seat_request(",
        "hosted_agent_connections.rs",
    );
    for required in [
        "require_human(",
        "FullPersonSession",
        "full_person_session.is_none()",
        "workspace_scope(",
        "parse_withdraw_seat_request_body(",
        "with_tenant_tx_prelude(",
        "withdraw_own_seat_request_in_tx(",
        "settle_hosted_seat_request_card_in_tx(",
        "\"hosted_agent.seat.withdrawn\"",
        "CODE_SEAT_REQUEST_ALREADY_DECIDED",
    ] {
        assert!(
            handler.contains(required),
            "withdraw_own_seat_request missing `{required}`"
        );
    }

    let domain_fn = slice_function(
        &domain_src,
        "pub async fn withdraw_own_seat_request_in_tx(",
        "teammate_call.rs",
    );
    for required in [
        "FOR UPDATE OF r",
        "OWNER_STANDING_SQL",
        "r.workspace_id = $1",
        "r.connection_id = $2",
        "r.id = $3",
        "SET status = 'withdrawn', decided_by_member_id = NULL, decided_at = now()",
        "AND requested_by_member_id = $4",
        "AND status = 'pending'",
    ] {
        assert!(
            domain_fn.contains(required),
            "withdraw_own_seat_request_in_tx missing `{required}`"
        );
    }

    // Zero collateral writes: no membership revocation, no approved_channel_ids mutation,
    // no jobs/runs/inbox/push notifications, and no bulk status updates.
    for (name, body) in [
        ("withdraw_own_seat_request", handler),
        ("withdraw_own_seat_request_in_tx", domain_fn),
    ] {
        for forbidden in [
            "approved_channel_ids",
            "grant_hosted_channels_in_tx",
            "DELETE FROM membership",
            "UPDATE membership",
            "INSERT INTO agent_run",
            "INSERT INTO agent_job",
            "INSERT INTO hosted_agent_inbox_event",
            "INSERT INTO inbox_item",
            "emit_approval_settled_push_candidate",
            "send_thread_notice_in_tx",
        ] {
            assert!(
                !body.contains(forbidden),
                "{name} must not contain `{forbidden}`"
            );
        }
    }

    // Mounted with `no_store_middleware` wrapping `require_principal`.
    let mount_idx = lib_src
        .find("\"/v1/workspaces/{ws}/hosted-agent-connections/{connection}/seat-requests/{request}/withdraw\"")
        .expect("lib.rs must mount withdraw route");
    let mount_window = &lib_src[mount_idx..(mount_idx + 600).min(lib_src.len())];
    assert!(
        mount_window.contains("routes::hosted_agent_connections::withdraw_own_seat_request"),
        "lib.rs must wire withdraw_own_seat_request"
    );
    assert!(
        mount_window.contains("auth::require_principal"),
        "lib.rs must guard withdraw route with require_principal"
    );
    assert!(
        mount_window.contains("no_store_middleware"),
        "lib.rs must wrap withdraw route in no_store_middleware"
    );
}

#[test]
fn openapi_covers_withdraw_route_success_and_failure_examples() {
    let root = repo_root();
    let openapi =
        fs::read_to_string(root.join("docs/api/openapi.yaml")).expect("read openapi.yaml");
    let paths_part =
        fs::read_to_string(root.join("docs/api/openapi.parts/paths/0010-before.yaml.part"))
            .expect("read paths part");

    for (label, text) in [
        ("docs/api/openapi.yaml", &openapi),
        ("paths/0010-before.yaml.part", &paths_part),
    ] {
        for needle in [
            "/v1/workspaces/{workspaceId}/hosted-agent-connections/{connectionId}/seat-requests/{requestId}/withdraw:",
            "operationId: withdrawOwnHostedAgentSeatRequest",
            "WithdrawHostedSeatRequestResponse",
            "Cache-Control",
            "no-store",
            "ownPendingWithdrawn:",
            "extraBodyField:",
            "nonFullHumanSession:",
            "foreignOrMismatchedRequest:",
            "alreadyDecided:",
            "seat_request_already_decided",
        ] {
            assert!(text.contains(needle), "{label} missing `{needle}`");
        }
    }
}
