//! `momo-webhook` — the two webhook families' domain layer (#1222 / T13).
//!
//! oort has two things called "webhook" and they point in opposite directions.
//! Keeping them in one crate is not a filing convenience: they share one master
//! key, one HMAC construction, one URL policy and one audit ledger, and the only
//! way to keep those four from drifting apart is to have one implementation of
//! each.
//!
//! ```text
//! INBOUND   webhook_installation + webhook_secret_key   (migration 014, ADR-0115)
//!           an external system pushes INTO a channel
//!           managed by GET/POST/POST rotate/DELETE  /v1/workspaces/{ws}/webhooks
//!
//! OUTBOUND  event_subscription                          (migration 033)
//!           oort pushes OUT to a subscriber's address
//!           managed by GET/POST/PUT/DELETE          /v1/workspaces/{ws}/event-subscriptions
//!           delivered by `bins/momo-webhook-sender` draining `webhook_delivery`
//! ```
//!
//! ## What this crate owns, and the one thing it deliberately does not
//!
//! * [`crypto`] — the ADR-0115 derivations, ported byte-for-byte from Swift
//!   `WebhookCrypto` + `SafeWebhookDeliveryClient`. A secret issued by the Swift
//!   server must still verify here, because #1222 replaces the *sender* while
//!   every already-installed subscriber keeps its existing credential.
//! * [`outbound`] — the SSRF guard (Swift `OutboundURLPolicy`). It runs twice on
//!   purpose: once when an admin saves a destination, and again in the sender at
//!   delivery time, because DNS can be re-pointed between the two.
//! * [`installations`] / [`subscriptions`] — every `webhook_installation`,
//!   `webhook_secret_key` and `event_subscription` statement in the workspace.
//!
//! **No HTTP client.** `momo-server` depends on this crate, and the property
//! that stops a route handler from building an arbitrary outbound request is
//! that nothing in the api's dependency graph can build one (see the NOTE in
//! `Cargo.toml`). The delivery transport lives in the sender binary.

pub mod agent_events;
pub mod crypto;
pub mod deliveries;
pub mod doorbell;
pub mod github;
pub mod ingress;
pub mod installations;
pub mod outbound;
pub mod payload;
pub mod raw_json;
pub mod raw_payload;
pub mod signal_dispatch;
pub mod signal_limits;
pub mod signal_run_counts;
pub mod subscriptions;

pub use crypto::{
    canonical_signature_base, delivery_signature, deterministic_client_message_id,
    ingress_signature, masked_doorbell_secret, native_secret, open_doorbell_secret,
    open_subscription_url, outbound_secret, random_reference, seal_doorbell_secret,
    seal_subscription_url, sha256_hex, signatures_equal, slack_dedupe_window_start, slack_token,
    token_hash, valid_delivery_id, workspace_id_from_slack_token, BodyHasher, DoorbellSealError,
    SubscriptionUrlSealError, DOORBELL_SECRET_MAX_BYTES, NATIVE_SECRET_PREFIX,
    OUTBOUND_SECRET_PREFIX, REPLAY_WINDOW_SECONDS, SLACK_DEDUPE_WINDOW_SECONDS, SLACK_TOKEN_PREFIX,
    SUBSCRIPTION_URL_MAX_BYTES, SUBSCRIPTION_URL_SEALED_VERSION,
};
pub use deliveries::{
    failure_decision, insert_pending_delivery, list_deliveries, load_delivery,
    load_previous_secret_ref, lock_subscription_for_operation, ping_event, purge_delivery_log,
    recent_test_sends, record_delivery_attempt, redelivery_budget, redelivery_in_flight,
    register_failure, rotate_subscription_secret, signature_header, subscription_exists,
    DeliveryAttempt, DeliveryLogRow, DeliveryOutcome, DisableRule, FailureClass, FailureDecision,
    PendingDelivery, RedeliveryLimit, RotatedSubscription, DEFAULT_DISABLE_AFTER_FAILURES,
    DELIVERY_LOG_LIMIT, DISABLED_REASON_CONSECUTIVE, DISABLED_REASON_GONE,
    DISABLED_REASON_LEGACY_5XX, PING_EVENT_KIND, REDELIVERIES_IN_FLIGHT_MAX,
    REDELIVERIES_PER_MINUTE, REDELIVERY_RETRY_AFTER_SECONDS, TEST_SENDS_PER_MINUTE,
};
pub use doorbell::{
    advance_seen_only_in_tx, ask_first_ring_in_tx, claim_doorbell_batch, coalesce_action,
    coalesce_action_with_jobs, consume_for_fire_in_tx, decide_doorbell_action, doorbell_body,
    doorbell_rung_code, hold_doorbell_in_tx, list_doorbell_projections_in_tx,
    load_doorbell_projection_in_tx, mark_trailing_in_tx, open_claimed_secret, rearm_doorbell_in_tx,
    record_doorbell_fire_in_tx, record_doorbell_rung_in_tx, record_ring_in_tx,
    register_doorbell_in_tx, request_manual_ring_in_tx, ring_requests_in_tx, ring_window_in_tx,
    ring_windows_in_tx, seconds_until, suppress_for_cap_in_tx, unguarded_fire_every_new_event,
    unregister_doorbell_in_tx, CoalesceAction, DoorbellClaim, DoorbellDecisionInput,
    DoorbellProjection, DoorbellRegisterError, FirstRing, RingOutcome, RingWindow,
    DEFAULT_DOORBELL_HOURLY_CAP, DOORBELL_BODY, DOORBELL_KIND, DOORBELL_RUNG_PER_RUN_CAP,
    DOORBELL_RUNG_RUNS_PER_RING, DOORBELL_WAKE_EVENT_KINDS, RING_COOLDOWN_SECONDS,
    RING_HOURLY_LIMIT,
};
pub use github::{
    github_signature, github_signature_is_wellformed, github_signature_matches, installation_id,
    installation_info, is_github_owned_prop, is_known_feature, render_notification, repositories,
    valid_github_delivery_id, InstallationInfo, Notification, RepositoryRef, GITHUB_AUTHOR_PROP,
    GITHUB_DEFAULT_FEATURES, GITHUB_FEATURES, GITHUB_MAXIMUM_BODY_BYTES,
};
pub use ingress::{
    attach_receipt_message, default_automation_stage, ingress_gate, ingress_gate_for_signal,
    insert_ingress_log, insert_receipt, list_ingress_logs, load_native_ingress,
    load_native_ingress_at, load_native_receipt, load_slack_ingress, load_slack_receipt,
    load_url_token_ingress, load_url_token_ingress_at, load_url_token_receipt, native_hmac_secret,
    validated_group_key_path, AddressGateState, AutomationStage, IngressGate, IngressLogRow,
    IngressReceipt, IngressStatus, IngressTarget, NewIngressLog, NewReceipt, ReceiptOutcome,
    SignalSeverity, SignalType, RECEIPT_LOG_LIMIT, WEBHOOK_TEST_PROPS_KEY,
};
pub use installations::{
    agent_eligible_for_webhook_channel, apply_assignee_decision_in_tx,
    channel_accepts_installation_by, channel_workspace_admin_member_ids,
    check_assignee_decision_actor, create_installation, human_eligible_for_webhook_channel,
    list_installations, list_installations_visible_to, load_agent_owner_human_id,
    load_installation_channel_id, load_installation_for_update, load_installation_pr_deny_paths,
    load_installation_signal_limits, normalized_label, pause_webhooks_for_ineligible_member_in_tx,
    receive_url, resolve_assignee_update, revoke_installation, rotate_installation_secret,
    update_installation_controls, update_installation_settings, validated_overlap_seconds,
    validated_pr_deny_paths, AddressPrDenyPaths, AppliedAssigneeDecision, AssigneeDecision,
    AssigneeDecisionError, AssigneePauseReason, AssigneePlan, AssigneePlanInput,
    CreatedInstallation, InstallationRow, InstallationSettingsUpdate, NewInstallation,
    PausedWebhookNotice, WebhookMode, DEFAULT_ROTATION_OVERLAP_SECONDS, LABEL_MAX_CHARS,
    MAX_PR_DENY_PATHS, MAX_PR_DENY_PATH_BYTES, MAX_ROTATION_OVERLAP_SECONDS, PLUGIN_ID,
    SERVER_FIXED_PR_DENY_PATHS, WEBHOOK_AUTOMATION_PAUSED_EVENT, WEBHOOK_SETTINGS_NOTICE_KIND,
};
pub use outbound::{
    is_denied_address, masked_subscription_url, parse_outbound_url, validated_resolved_addresses,
    validated_url, validated_url_for_format, HostResolver, OutboundUrl, OutboundUrlError,
    SubscriptionUrlError, SystemHostResolver, DISCORD_WEBHOOK_HOST, MAX_URL_BYTES,
    SLACK_WEBHOOK_HOST,
};
pub use payload::{
    parse_native, parse_slack_compatible, translate_slack_markup, PayloadError, RenderedMessage,
    MAXIMUM_BODY_BYTES, MAXIMUM_MESSAGE_CHARACTERS,
};
pub use raw_json::{
    compute_signal_group_key, is_secret_key, parse_raw_json, redact_string_patterns,
    render_raw_json_summary, sanitize_plain_text, ParsedRawJson, PreviousSameBody, RawJsonError,
    SignalGroupInput, SignalGroupKey, RAW_JSON_MAX_ARRAY_LEN, RAW_JSON_MAX_BODY_BYTES,
    RAW_JSON_MAX_DEPTH, RAW_JSON_MAX_EMBEDDED_JSON_DEPTH, RAW_JSON_MAX_KEYS,
    RAW_JSON_MAX_KEY_CHARS, RAW_JSON_MAX_STRING_CHARS, RAW_JSON_REDACTED_PLACEHOLDER,
    RAW_JSON_SUMMARY_MAX_CHARS, RAW_JSON_SUMMARY_MAX_FIELDS, RAW_JSON_SUMMARY_VALUE_MAX_CHARS,
    RAW_JSON_TRUNCATION_SUFFIX,
};
pub use raw_payload::{
    delete_expired_raw_payloads_in_tx, forget_raw_payload_in_tx,
    insert_raw_json_unfurl_tombstone_in_tx, insert_raw_payload_in_tx,
    load_readable_raw_payload_in_tx, workspaces_with_expired_raw_payloads, NewRawPayload,
    StoredRawPayload, RAW_PAYLOAD_RETENTION_DAYS,
};
pub use signal_dispatch::{
    author_is_agent_in_tx, decide_signal_assignee_inbox, decide_signal_job_for_delivery_in_tx,
    decide_signal_job_for_signal_in_tx, decide_signal_job_in_tx, execution_site_check_passed,
    execution_site_confirmed_for_target_in_tx, execution_site_requirements_for_agent,
    insert_signal_state_in_tx, is_self_outbound_reentry, is_signal_group_idle_in_tx,
    load_agent_execution_site_requirements_in_tx, notify_signal_assignee_inbox_as_of_in_tx,
    notify_signal_assignee_inbox_in_tx, outbound_delivery_exists_in_tx, post_only_reason,
    record_signal_paused_with_inbox_in_tx, stored_execution_site_confirmation,
    upsert_signal_state_paused_in_tx, ExecutionSiteConfirmation, ExecutionSiteRequirements,
    OutboundReentryHeaders, PostOnlyReason, RemainingChecks, SignalAddress,
    SignalAssigneeNotifyInput, SignalAssigneeNotifyReason, SignalCheck, SignalDispatch,
    COHOSTED_HERMES_BASE_URL, SIGNAL_UNCLAIMED_NOTIFY_AFTER_SECS,
};
pub use signal_limits::{
    evaluate_signal_failure_pause, signal_pr_limit, signal_run_limit, signal_run_limit_with,
    validated_max_prs_per_day, validated_max_runs_per_day, validated_max_runs_per_hour,
    AddressSignalLimits, SignalAddressFailureState, SignalAddressOutcome, SignalAutoPauseReason,
    SignalFailureAction, SignalFailureDecision, SignalLimitDecision, SignalLimitHit,
    SignalOutcomeKind, SignalPrCounts, SignalPrLimitDecision, SignalPrLimitHit, SignalRunCounts,
    SIGNAL_CONSECUTIVE_PR_REFUSALS_TO_PAUSE, SIGNAL_CONSECUTIVE_RUN_FAILURES_TO_PAUSE,
    SIGNAL_OPEN_PRS_PER_REPO, SIGNAL_PRS_PER_ADDRESS_DAILY, SIGNAL_RUNS_PER_ADDRESS_DAILY,
    SIGNAL_RUNS_PER_ADDRESS_HOURLY, SIGNAL_RUNS_PER_AGENT_DAILY,
};
pub use signal_run_counts::{
    count_signal_runs, count_signal_runs_as_of, signal_job_step, SignalJobStep,
};
pub use subscriptions::{
    active_private_channel_for_notice, all_channels_eligible, channel_subscriptions_enabled,
    classify_channel_selection, classify_subscription_ownership_change, create_subscription,
    create_subscription_with_options, delete_subscription, extract_delivery_event_scope,
    find_subscription_by_client_request, is_delivery_eligible,
    list_event_subscription_notices_in_tx, list_subscriptions, list_subscriptions_visible_to,
    load_delivery_target, load_subscription_for_update_visible_to, load_subscription_format,
    load_subscription_meta, lock_and_count_subscriptions,
    mark_all_event_subscription_notices_read_in_tx, mark_event_subscription_notice_read_in_tx,
    props_has_connector_marker, reconcile_subscriptions_after_admin_loss_in_tx,
    record_delivery_audit, register_delivery_failure, reset_delivery_failures,
    subscription_create_fingerprint, subscription_visible_to_member,
    unread_event_subscription_notices_in_tx, update_subscription, validate_subscription_channels,
    validated_channel_ids, validated_kinds, ChannelSelectionError, CreateSubscriptionOptions,
    DeliveryEventKind, DeliveryEventScope, DeliveryScopeRejection, DeliveryTarget, EventKind,
    EventSubscriptionNoticeRow, RegisteredFailure, SubscriptionDestination, SubscriptionFormat,
    SubscriptionOwnershipAction, SubscriptionRow, UpdateDestination, APPROVAL_RESOLVED_EVENT_KIND,
    DISABLED_REASON_DESTINATION_GONE, DISABLED_REASON_NO_CHANNEL_ADMIN, EVENT_KINDS,
    EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND, MAX_SUBSCRIPTIONS_PER_WORKSPACE,
    MAX_SUBSCRIPTION_CHANNELS, MESSAGE_CREATED_EVENT_KIND,
    NOTICE_KIND_AUTO_PAUSED_NO_CHANNEL_ADMIN, NOTICE_KIND_ORPHANED,
    SUBSCRIPTION_DISABLED_EVENT_KIND, SUBSCRIPTION_FORMATS,
};
