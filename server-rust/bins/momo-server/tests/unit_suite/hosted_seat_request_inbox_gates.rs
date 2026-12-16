//! #7526 (AI-E2, ADR-0162 증보 13 PX2 · ADR-0229 R92) — offline static contract
//! guards for surfacing decidable pending personal hosted-agent seat requests in
//! `GET /v1/workspaces/{ws}/inbox`.
//!
//! Strictly reads only files inside `server-rust/` (no external repo paths).

use std::fs;
use std::path::{Path, PathBuf};

fn manifest_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).to_path_buf()
}

#[test]
fn inbox_route_reuses_seat_decider_full_person_session_and_never_exposes_secrets_or_mutates() {
    let inbox_src = fs::read_to_string(manifest_dir().join("src/routes/inbox.rs"))
        .expect("read routes/inbox.rs");
    let prod = inbox_src.split("#[cfg(test)]").next().unwrap_or(&inbox_src);

    // Must reuse the exact same decider judgment, FullPersonSession, permission evaluator,
    // raw read-grant loader, and ADR-0231 single confidential-channel hook.
    for required in [
        "FullPersonSession",
        "seat_decider(",
        "SeatDecider::Allowed",
        "active_workspace_role(",
        "evaluate_personal_seat_scopes_and_read_tier(",
        "load_raw_channel_read_grant_for_quick_add_in_tx(",
        "channel_is_confidential(",
        "channel_is_open_to_agent_d13(",
        "r.status = 'pending'",
        "INBOX_HOSTED_SEAT_REQUEST_KIND",
        "TeammateCallValue::OwnerOnly",
        "count_pending_approvals_in_tx(",
    ] {
        assert!(
            prod.contains(required),
            "routes/inbox.rs production code must contain `{required}`"
        );
    }

    // Must be a pure read and never touch external clientInfo or connection/token secrets.
    for forbidden in [
        "detected_client_name",
        "detected_client_version",
        "token_hash",
        "doorbell_secret",
        "doorbell_url",
        "pairing_code",
        "pairing_challenge",
        "pairing_secret",
        "INSERT INTO hosted_seat_request",
        "UPDATE hosted_seat_request",
        "DELETE FROM hosted_seat_request",
        "INSERT INTO inbox_item",
        "INSERT INTO outbox",
    ] {
        assert!(
            !prod.contains(forbidden),
            "routes/inbox.rs production code must not contain `{forbidden}`"
        );
    }
}

#[test]
fn seat_decision_route_reconfirms_permissions_and_keeps_single_decision_path() {
    let connections_src =
        fs::read_to_string(manifest_dir().join("src/routes/hosted_agent_connections.rs"))
            .expect("read routes/hosted_agent_connections.rs");
    let prod = connections_src
        .split("#[cfg(test)]")
        .next()
        .unwrap_or(&connections_src);

    for required in [
        "verify_personal_seat_permissions_for_approval_in_tx(",
        "evaluate_personal_seat_scopes_and_read_tier(",
        "load_raw_channel_read_grant_for_quick_add_in_tx(",
        "momo_agent::teammate_call::seat_decider(",
        "momo_auth::grant_hosted_channels_in_tx(",
        "momo_agent::teammate_call::settle_seat_request_in_tx(",
    ] {
        assert!(
            prod.contains(required),
            "routes/hosted_agent_connections.rs must contain `{required}`"
        );
    }

    // Out of scope: no new decision route; the existing PX2 decision route remains unique.
    let lib_src =
        fs::read_to_string(manifest_dir().join("src/lib.rs")).expect("read src/lib.rs");
    let decision_mounts = lib_src
        .matches("/v1/workspaces/{ws}/hosted-seat-requests/{request}/decision")
        .count();
    assert_eq!(
        decision_mounts, 1,
        "must keep exactly one hosted seat request decision route"
    );
    assert!(
        !lib_src.contains("hosted-seat-requests/{request}/approve")
            && !lib_src.contains("hosted-seat-requests/{request}/decline"),
        "must not add a second decision route"
    );
}
