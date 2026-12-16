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
    // set-aggregated read-grant classifier (zero N+1), keyset seat-request cursor, and
    // ADR-0231 single confidential-channel hook.
    for required in [
        "FullPersonSession",
        "seat_decider(",
        "SeatDecider::Allowed",
        "active_workspace_role(",
        "evaluate_personal_seat_scopes_and_read_tier(",
        "classify_aggregated_channel_read_grant(",
        "LEFT JOIN LATERAL",
        "seat_requests_cursor",
        "hosted_seat_requests_next_cursor",
        "count_decidable_hosted_seat_requests_after_in_tx(",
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

    // Must not regress to per-row N+1 read-grant queries inside inbox listing/counting.
    assert!(
        !prod.contains("load_raw_channel_read_grant_for_quick_add_in_tx("),
        "routes/inbox.rs must batch read-grant lookup via LEFT JOIN LATERAL instead of per-row queries"
    );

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
        "peek_pending_seat_request_target_in_tx(",
        "lock_actor_channel_membership_in_tx(",
        "active_workspace_role_for_update(",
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

#[test]
fn personal_seat_tier1_guard_blocks_never_tiered_messages_read_when_access_layer_is_off() {
    use momo_auth::{
        evaluate_personal_seat_scopes_and_read_tier, QuickAddEffectiveReadTier,
        QuickAddRawReadGrantState, QuickAddScopeError,
    };

    let with_read: Vec<String> = [
        "agent:port:connect",
        "agent:inbox:read",
        "messages:read",
        "messages:write",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    let without_read: Vec<String> = ["agent:port:connect", "agent:inbox:read", "messages:write"]
        .into_iter()
        .map(String::from)
        .collect();

    // Negative control (High 1): access layer off + never tiered + messages:read MUST fail closed.
    assert_eq!(
        evaluate_personal_seat_scopes_and_read_tier(
            &with_read,
            &with_read,
            QuickAddRawReadGrantState::NeverTiered,
            false,
        ),
        Err(QuickAddScopeError::ScopeCombinationNotEligible)
    );

    // Positive control: access layer on guarantees tier ① (`mention_thread`).
    let on = evaluate_personal_seat_scopes_and_read_tier(
        &with_read,
        &with_read,
        QuickAddRawReadGrantState::NeverTiered,
        true,
    )
    .expect("access layer on guarantees mention_thread floor");
    assert_eq!(
        on.effective_read_tier,
        QuickAddEffectiveReadTier::MentionThread
    );

    // Contrast controls when access layer is off:
    // 1) no `messages:read` scope -> None (cannot read past history),
    // 2) `RevokedOnly` -> MentionThread enforced by `agent_port_read_floor` even when off.
    let no_read = evaluate_personal_seat_scopes_and_read_tier(
        &without_read,
        &without_read,
        QuickAddRawReadGrantState::NeverTiered,
        false,
    )
    .expect("without messages:read cannot expose channel history");
    assert_eq!(no_read.effective_read_tier, QuickAddEffectiveReadTier::None);

    let revoked = evaluate_personal_seat_scopes_and_read_tier(
        &with_read,
        &with_read,
        QuickAddRawReadGrantState::RevokedOnly,
        false,
    )
    .expect("revoked grant enforces mention_thread floor even with access layer off");
    assert_eq!(
        revoked.effective_read_tier,
        QuickAddEffectiveReadTier::MentionThread
    );
}
