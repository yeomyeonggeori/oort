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
        "pending_approvals_in_tx(",
        "decidable_in_tx(",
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
        "momo_messaging::channel_archived_share_in_tx(",
        "crate::routes::messages::channel_archived_refusal()",
        "verify_personal_seat_permissions_for_approval_in_tx(",
        "evaluate_personal_seat_scopes_and_read_tier(",
        "load_raw_channel_read_grant_for_quick_add_in_tx(",
        "should_persist_initial_personal_seat_tier1(",
        "ensure_initial_mention_thread_read_grant_in_tx(",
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

#[test]
fn personal_seat_tier1_persisted_floor_survives_access_layer_toggle_while_preserving_existing_grants()
{
    use chrono::DateTime;
    use momo_agent::{
        agent_port_read_floor, should_persist_initial_personal_seat_tier1, worker_read_floor,
        AgentChannelReadGrant, AgentPortReadFloor, ChannelReadGrantSnapshot,
        ChannelReadGrantSource, ChannelReadTier, RawChannelReadGrantState,
    };
    use uuid::Uuid;

    let approved_at = DateTime::from_timestamp_millis(1_796_000_000_000).expect("valid ts");
    let ws = Uuid::from_u128(1);
    let ch = Uuid::from_u128(2);
    let agent = Uuid::from_u128(3);
    let admin = Uuid::from_u128(4);

    // Without persisting ①, a NeverTiered seat falls back to None (unrestricted history)
    // as soon as the channel access layer is switched back off.
    let untiered = ChannelReadGrantSnapshot {
        effective_tier: ChannelReadTier::MentionThread,
        live_grant: None,
        last_revoked_at_ms: None,
    };
    assert_eq!(agent_port_read_floor(&untiered, false), None);

    // High 1 fix: NeverTiered MUST trigger persisting ① in the approval transaction.
    assert!(should_persist_initial_personal_seat_tier1(
        RawChannelReadGrantState::NeverTiered
    ));

    // Once persisted as a live ① (`mention_thread`) row, turning the access layer off
    // keeps both Agent Port and worker locked to ① (`MentionThreads`).
    let persisted_tier1 = ChannelReadGrantSnapshot {
        effective_tier: ChannelReadTier::MentionThread,
        live_grant: Some(AgentChannelReadGrant {
            id: Uuid::from_u128(5),
            workspace_id: ws,
            channel_id: ch,
            agent_member_id: agent,
            tier: ChannelReadTier::MentionThread,
            grant_source: ChannelReadGrantSource::DirectChannelAdd,
            approved_by_member_id: Some(admin),
            approved_at,
            approved_at_ms: approved_at.timestamp_millis(),
            revoked_by_member_id: None,
            revoked_at: None,
            revoked_at_ms: None,
        }),
        last_revoked_at_ms: None,
    };
    assert_eq!(
        agent_port_read_floor(&persisted_tier1, false),
        Some(AgentPortReadFloor::MentionThreads)
    );
    assert_eq!(
        worker_read_floor(Some("mention_thread"), Some(approved_at), false, false),
        Some(AgentPortReadFloor::MentionThreads)
    );
    assert_eq!(
        momo_agent::teammate_call::reported_read_tier(agent_port_read_floor(
            &persisted_tier1,
            false
        )),
        ChannelReadTier::MentionThread
    );

    // Existing separate approvals (② / ③) and revocations MUST NOT be overwritten.
    for tier in [
        ChannelReadTier::MentionThread,
        ChannelReadTier::SinceApproved,
        ChannelReadTier::History,
    ] {
        assert!(!should_persist_initial_personal_seat_tier1(
            RawChannelReadGrantState::Live {
                id: Uuid::from_u128(6),
                tier,
                approved_at_ms: approved_at.timestamp_millis(),
            }
        ));
    }
    assert!(!should_persist_initial_personal_seat_tier1(
        RawChannelReadGrantState::RevokedOnly
    ));
    let revoked_only = ChannelReadGrantSnapshot {
        effective_tier: ChannelReadTier::MentionThread,
        live_grant: None,
        last_revoked_at_ms: Some(approved_at.timestamp_millis()),
    };
    assert_eq!(
        agent_port_read_floor(&revoked_only, false),
        Some(AgentPortReadFloor::MentionThreads)
    );
}

#[test]
fn seat_decision_locks_channel_archive_state_before_approval_writes() {
    let connections_src =
        fs::read_to_string(manifest_dir().join("src/routes/hosted_agent_connections.rs"))
            .expect("read routes/hosted_agent_connections.rs");
    let prod = connections_src
        .split("#[cfg(test)]")
        .next()
        .unwrap_or(&connections_src);
    let decide_fn = prod
        .split("pub async fn decide_seat_request(")
        .nth(1)
        .expect("decide_seat_request must exist");

    // Lock order & pre-write archive refusal inside decide_seat_request (r3 High 1):
    //   1) `channel_archived_share_in_tx` locks the channel row BEFORE locking
    //      `hosted_agent_connection` (`FOR UPDATE`), matching `hosted_team_quick_add`
    //      and `lock_channel_archive_target_in_tx`.
    //   2) `channel_archived_refusal()` returns `Ok(Err(...))` BEFORE any write
    //      (`grant_hosted_channels_in_tx`, `ensure_initial_mention_thread_read_grant_in_tx`,
    //      `settle_seat_request_in_tx`) so the transaction commits zero mutations.
    let pos_channel_lock = decide_fn
        .find("momo_messaging::channel_archived_share_in_tx(")
        .expect("decide_seat_request must lock channel archive state via channel_archived_share_in_tx");
    let pos_conn_lock = decide_fn
        .find("SELECT id FROM hosted_agent_connection")
        .expect("decide_seat_request must lock hosted_agent_connection");
    let pos_archive_refusal = decide_fn
        .find("crate::routes::messages::channel_archived_refusal()")
        .expect("decide_seat_request must refuse archived channels with channel_archived_refusal");
    let pos_grant = decide_fn
        .find("momo_auth::grant_hosted_channels_in_tx(")
        .expect("decide_seat_request must call grant_hosted_channels_in_tx");
    let pos_read_grant = decide_fn
        .find("ensure_initial_mention_thread_read_grant_in_tx(")
        .expect("decide_seat_request must call ensure_initial_mention_thread_read_grant_in_tx");
    let pos_settle = decide_fn
        .find("momo_agent::teammate_call::settle_seat_request_in_tx(")
        .expect("decide_seat_request must call settle_seat_request_in_tx");

    assert!(
        pos_channel_lock < pos_conn_lock,
        "channel FOR SHARE lock must happen before hosted_agent_connection FOR UPDATE"
    );
    assert!(
        pos_archive_refusal < pos_grant
            && pos_archive_refusal < pos_read_grant
            && pos_archive_refusal < pos_settle,
        "channel_archived_refusal() must return before any seat/membership/read-grant/settle write"
    );

    // Defense-in-depth: `grant_hosted_channels_in_tx` itself must lock target channels
    // `FOR SHARE OF c` before appending approved channels or inserting membership.
    let hosted_conn_src = fs::read_to_string(
        manifest_dir().join("../../crates/momo-auth/src/hosted_connection.rs"),
    )
    .expect("read crates/momo-auth/src/hosted_connection.rs");
    let hosted_conn_prod = hosted_conn_src
        .split("#[cfg(test)]")
        .next()
        .unwrap_or(&hosted_conn_src);
    let grant_section = hosted_conn_prod
        .split("fn grant_hosted_channels_qualifying_sql()")
        .nth(1)
        .expect("grant_hosted_channels_qualifying_sql must exist");
    let pos_for_share = grant_section
        .find("FOR SHARE OF c")
        .expect("grant_hosted_channels_in_tx must lock channel rows FOR SHARE OF c");
    let pos_append = grant_section
        .find("append_approved_channels_in_tx(")
        .expect("grant_hosted_channels_in_tx must call append_approved_channels_in_tx");
    assert!(
        pos_for_share < pos_append,
        "channel FOR SHARE OF c must execute before append_approved_channels_in_tx"
    );
}

#[test]
fn seat_decision_serializes_with_membership_mutations_and_locks_target_agent_membership() {
    let connections_src =
        fs::read_to_string(manifest_dir().join("src/routes/hosted_agent_connections.rs"))
            .expect("read routes/hosted_agent_connections.rs");
    let prod = connections_src
        .split("#[cfg(test)]")
        .next()
        .unwrap_or(&connections_src);
    let decide_fn = prod
        .split("pub async fn decide_seat_request(")
        .nth(1)
        .expect("decide_seat_request must exist");

    let pos_l0 = decide_fn
        .find("momo_settings::lock_membership_state_shared(")
        .expect("decide_seat_request must take L0 lock_membership_state_shared");
    let pos_l1 = decide_fn
        .find("lock_actor_channel_membership_in_tx(")
        .expect("decide_seat_request must lock actor channel membership");
    let pos_grant = decide_fn
        .find("momo_auth::grant_hosted_channels_in_tx(")
        .expect("decide_seat_request must call grant_hosted_channels_in_tx");
    assert!(
        pos_l0 < pos_l1 && pos_l1 < pos_grant,
        "L0 lock_membership_state_shared must precede row locks and grant_hosted_channels_in_tx"
    );

    let hosted_conn_src = fs::read_to_string(
        manifest_dir().join("../../crates/momo-auth/src/hosted_connection.rs"),
    )
    .expect("read crates/momo-auth/src/hosted_connection.rs");
    let hosted_conn_prod = hosted_conn_src
        .split("#[cfg(test)]")
        .next()
        .unwrap_or(&hosted_conn_src);
    let grant_fn = hosted_conn_prod
        .split("pub async fn grant_hosted_channels_in_tx(")
        .nth(1)
        .expect("grant_hosted_channels_in_tx must exist");

    let pos_chan_lock = grant_fn
        .find("grant_hosted_channels_qualifying_sql()")
        .expect("grant_hosted_channels_in_tx must call grant_hosted_channels_qualifying_sql");
    let pos_conn_lock = grant_fn
        .find("SELECT id FROM hosted_agent_connection")
        .expect("grant_hosted_channels_in_tx must lock hosted_agent_connection");
    let pos_ms_lock = grant_fn
        .find("grant_hosted_channels_target_membership_sql()")
        .expect("grant_hosted_channels_in_tx must lock target membership rows");
    let pos_append = grant_fn
        .find("append_approved_channels_in_tx(")
        .expect("grant_hosted_channels_in_tx must call append_approved_channels_in_tx");
    let pos_upsert = grant_fn
        .find("INSERT INTO membership")
        .expect("grant_hosted_channels_in_tx must upsert open_to_people memberships");

    assert!(
        pos_chan_lock < pos_conn_lock && pos_conn_lock < pos_ms_lock && pos_ms_lock < pos_append,
        "canonical lock order must be channel -> hosted_agent_connection -> target membership -> writes"
    );
    assert!(
        grant_fn[pos_upsert..].contains(".bind(&open_to_people_ids)"),
        "membership upsert must only run on open_to_people_ids, never resurrecting private/unlisted memberships"
    );
}
