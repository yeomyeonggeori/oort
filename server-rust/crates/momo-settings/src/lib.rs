//! `momo-settings` — the operator/settings domain crate (batch B4.2).
//!
//! B4.1 closed the dogfooding *sequence*; what stayed shut was the **설정 표면**
//! the diff matrix records as D-3 (`docs/planning/2026-08-01-b4-contract-diff.md`
//! §7, §9.3): AI 연결·체인·코드 실행 호스트·티어 정책·초대·워크스페이스 생성.
//! Every one of those is a settings row, and none of them belongs to the message
//! spine, so they get their own crate rather than a seventh module in
//! `momo-messaging`.
//!
//! The crate rules are the ones every other domain crate here follows:
//!
//! * **It owns SQL; routes own none.** Each function takes a caller-supplied
//!   `&mut PgConnection`, so `momo_db::with_tenant_tx` (and its two operator
//!   variants) stay the only wiring points for the RLS GUCs — invariant #6 is
//!   structural, not a convention.
//! * **It owns no outbox SQL and emits nothing.** Nothing in a settings write is
//!   a timeline event; the one broadcast-shaped settings surface that exists
//!   (`notification-pref`) already lives in `momo-messaging`.
//! * **ADR-0004 holds at the type level.** The provider credential exists in
//!   memory only on the seal/open boundary ([`crypto`]); every type that can
//!   leave the process carries a masked 4-character tail instead
//!   ([`crypto::masked_tail`]), and no `Serialize` type here has a field that
//!   could carry token material.
//!
//!   **ADR-0147 (Accepted) moved one line of that boundary**, and only one: the
//!   sealed vault may now hold an OpenAI subscription **OAuth grant** as well as
//!   an opaque gateway bearer ([`oauth`]). ADR-0004 Rule #1 still holds as
//!   written — there is no `codex_oauth_*` / `openai_oauth_*` column, no schema
//!   change, and no new plaintext surface: the grant lives inside the same
//!   AES-GCM box the bearer already lived in. What changed is the *contents* of
//!   that box, which is exactly the extension ADR-0147 결정 1 authorises.
//!
//! ## Module map (Swift source of truth for each)
//!
//! | module | surface | Swift |
//! |---|---|---|
//! | [`provider`] | provider mode/URL vocabulary, endpoint redaction, base-URL validation | `Config.swift:502-700`, `AgentRoutes.validatedBaseURL` |
//! | [`crypto`] | AES-GCM sealed bearer + masked tail | `Provider/ProviderLinkCrypto.swift` |
//! | [`agent_pin`] | per-agent AI link pin (#3873) | no Swift ancestor |
//! | [`default_ai`] | 「기본 AI」 operator rows (#3009) + the shared model-id sanitizer | no Swift ancestor |
//! | [`link`] | `provider_link` singleton store + DB-over-env resolution | `Provider/ProviderLinkStore.swift`, `ProviderLinkResolver.swift` |
//! | [`oauth`] | the `oauth-openai` sealed-payload kind (ADR-0147) | no Swift source — Rust-only |
//! | [`chain`] | `provider_link_chain` store + the cascade plan/classifier | `Provider/ProviderLinkChainStore.swift`, `ProviderCascade.swift` |
//! | [`tier`] | `work_tier_policy` workspace default + member override | `Routes/WorkTierPolicyRoutes.swift` |
//! | [`quota`] | `quota_snapshot` read side | `Routes/ProviderQuotaSnapshotRoutes.swift:list` |
//! | [`invite`] | `invite_code` create/list/read/revoke/regenerate/redeem | `Routes/InviteRoutes.swift` |
//! | [`invite_rules`] | what makes an invite usable, who may make one, what ends it (ADR-0243) | no Swift ancestor |
//! | [`invite_page`] | what the page an invite link opens may say about the invite (ADR-0243) | no Swift ancestor |
//! | [`join`] | spending an invite (`POST /v1/join`) | `Routes/JoinRoutes.swift` |
//! | [`workspace`] | tenant provisioning (`POST /v1/workspaces`) | `Routes/WorkspaceRoutes.create` |
//! | [`word_filter`] | 금칙어 견주기 (ADR-0241 D8, #8175) | no Swift ancestor |
//! | [`workspace_settings`] | `workspace.settings` bag GET/PATCH (#1800, `role_labels` #1770) | no Swift ancestor |
//!
//! **B4.3 adds [`join`], the half that spends what [`invite`] mints.** It is in
//! this crate and not another because `invite_code` has exactly one owner, and
//! that includes the one statement that runs *before* the tenant GUC exists:
//! `momo_join_private.invite_workspace_id` (migration 009), the EXECUTE-only
//! definer function that maps a code to its workspace and nothing else. See
//! [`join`]'s module docs for why that placement is the invariant-preserving one.

pub mod agent_pin;
pub mod ai_consent;
pub mod chain;
pub mod cloud_box;
pub mod cloud_box_runner;
pub mod crypto;
pub mod default_ai;
pub mod egress;
pub mod github_app;
pub mod github_gate_job;
pub mod github_ingress;
pub mod github_signal_pr;
pub mod invite;
pub mod invite_page;
pub mod invite_rules;
pub mod join;
pub mod key_budget;
pub mod key_expiry;
pub mod key_mask;
pub mod key_relay;
pub mod link;
pub mod membership_lifecycle;
pub mod model_key_ledger;
pub mod model_key_policy;
pub mod model_vault;
pub mod model_vault_photo;
pub mod model_vault_probe;
pub mod model_vault_reseal;
pub mod model_vault_seal;
pub mod oauth;
pub mod personal_link;
pub mod presets;
pub mod provider;
pub mod quota;
pub mod team_key;
pub mod tier;
pub mod vault_read;
pub mod word_filter;
pub mod workspace;
pub mod workspace_settings;
pub mod workspace_team_key;

pub use agent_pin::{
    delete_agent_pin, read_agent_pin, set_agent_pin_model, upsert_agent_pin, PinKind,
    PinModelRoute, PinReadError, StoredAgentPin,
};
pub use ai_consent::{resolve_ai_recipient, AiDestination, AiRecipient};
pub use chain::{
    attemptable_hops, cascade_plan, classify_probe_reason, decrypt_chain_entry,
    decrypt_chain_entry_for_vault, delete_all_chain_entries,
    delete_all_chain_entries_returning_ids, read_chain, read_chain_metadata, replace_chain,
    replace_chain_entries, CascadeDecision, CascadeHop, CascadeSource, ChainEntryInput,
    ChainWriteEntry, DecryptedChainEntry, StoredChainEntry, MAX_CHAIN_ENTRIES, RATE_LIMITED_REASON,
    UNREACHABLE_REASON,
};
pub use crypto::{
    classify_sealed_box_header, masked_tail, open_bearer, open_bearer_call_count, open_domain,
    seal_bearer, seal_domain, thread_open_bearer_call_count, CryptoError, EnvelopeFormatKind,
    MIN_V1_SEALED_BOX_LEN, SEALED_BOX_VERSION,
};
pub use default_ai::{
    answering_row, delete_default_ai, read_default_ai, sanitized_model_id, upsert_default_ai,
    DefaultAiRole, StoredDefaultAi, GUARDRAIL_OFF, MAX_MODEL_ID_BYTES, MAX_PROBE_MODEL_IDS,
    TEAM_LINK_SOURCE,
};
pub use egress::{is_non_public_ip, EgressDenied, EgressPolicy};
pub use github_app::{
    build_manifest, consume_manifest_claim, default_app_name, insert_github_app,
    insert_manifest_claim, is_valid_org_login, looks_like_pem_private_key,
    manifest_registration_url, new_state_token, read_github_app_status, seal_github_secret,
    state_hash, state_workspace_hint, upsert_github_app, ConsumedManifestClaim, GithubAppStatus,
    GithubSecretSlot, ManifestIntent, ManifestOwner, NewGithubApp, GITHUB_DEFAULT_EVENTS,
    GITHUB_DEFAULT_PERMISSIONS,
};
pub use invite::{
    clamp_invite_list_limit, create_invite, invite_role_paused, list_invite_redemptions,
    list_invites, normalized_invite_role, normalized_revoke_reason, read_invite,
    redeem_invite_for_member, regenerate_invite, reissue_invite, revoke_invite,
    validated_expires_at_ms, validated_max_uses, CreatedInvite, InviteCode, InviteMutationInvalid,
    InviteOrder, InviteOrderRefused, InviteRedeemInvalid, InviteRedemption, InviteSpecInvalid,
    RedeemedInvite, RevokedInvite, GUEST_INVITES_ENABLED, GUEST_INVITES_PAUSED_CODE,
    GUEST_INVITES_PAUSED_MESSAGE, INVITE_CREATED_AUDIT_ACTION, INVITE_CREATED_AUDIT_SCHEMA,
};
pub use invite_page::{look_up_invite_page, InvitePage, InvitePageSaid};
pub use invite_rules::{
    checked_invite_terms, end_invites_beyond_standing_in_tx, hold_live_invite, invite_days_ceiling,
    invite_max_uses_ceiling, may_mint_invite, mintable_invite_roles, read_invite_life,
    spend_invite, EndedInvite, InviteCard, InviteEnd, InviteKey, InviteLife, InviteUnusable,
    LiveInvite, ADMIN_INVITE_DAYS, ADMIN_INVITE_MAX_USES, INVITE_CARD_LOCALES, INVITE_DAYS_MAX,
    INVITE_ENDED_WITH_STANDING,
};
pub use join::{
    fallback_handle, is_handle_banned_in_tx, is_handle_unique_violation, is_identity_banned_in_tx,
    is_valid_handle, normalized_invite_code, normalized_join_display_name, normalized_join_email,
    normalized_join_password, normalized_join_time_zone, normalized_requested_handle,
    redeem_invite_in_tx, resolve_invite_workspace, role_rank, GuessRefused, JoinError, JoinOutcome,
    JoinRejection, JoinRequestValues, JoinSpecInvalid, JoinedMember, JoinedMembership,
    PasswordGuessBudget,
};
pub use key_budget::{
    delete_key_budget, is_budget_company, list_key_budgets, upsert_key_budget, KeyBudget,
    BUDGET_COMPANIES, MAX_BUDGET_MICRO_USD,
};
pub use key_mask::{
    known_envelope_format, read_chain_masks, read_link_mask, record_chain_mask_in_tx,
    record_link_mask_in_tx, team_key_opens_from_mask, StoredKeyMask,
};
pub use link::{
    decrypt_link, decrypt_link_for_vault, delete_link, delete_link_returning_id, read_link,
    read_link_metadata, reseal_link_credential, reseal_link_envelope, resolve_link, upsert_link,
    upsert_link_envelope, upsert_link_with_id, DecryptedProviderLink, NewProviderLinkEnvelope,
    ProviderSource, ResealProviderLinkEnvelope, ResolvedProvider, StoredProviderLink,
};
pub use membership_lifecycle::{
    change_channel_role_in_tx, change_workspace_role_in_tx, create_workspace_ban_in_tx,
    delete_workspace_ban_in_tx, leave_channel_in_tx, list_workspace_bans_in_tx,
    normalize_ban_identity, normalized_reason, precheck_member_removal_in_tx,
    precheck_member_status_change_in_tx, remove_workspace_member_in_tx, set_member_status_in_tx,
    BanRecord, ChannelLeaveApplied, ChannelRoleApplied, MembershipLifecycleError, MembershipTarget,
    RemoveApplied, RoleChangeApplied, StatusChangeApplied, StatusTransition,
};
pub use model_key_ledger::{
    authorize_limit_write, authorize_unknown_attempt_close, authorize_unknown_attempt_close_in_tx,
    authorize_unknown_hold_confirm, authorize_workspace_monthly_cap_access,
    build_limit_change_audit, build_unknown_hold_confirm_audit, build_workspace_monthly_cap_audit,
    close_authorized_unknown_attempt_in_tx, close_model_key_unknown_attempt_in_tx,
    compute_period_bounds_in_tx, confirm_model_key_unknown_hold_with_audit_in_tx,
    evaluate_pre_call_reserve, fixed_offset_month_bounds, is_valid_pg_timezone_in_tx,
    is_valid_unknown_close_evidence_ref, list_model_key_limits_with_spend_in_tx,
    list_model_key_unknown_attempts_in_tx, list_model_key_unknown_holds_and_alerts_in_tx,
    mark_unknown_model_key_attempt_in_worker_tx, read_model_key_budget_totals_in_worker_tx,
    read_model_key_limit_in_tx, read_model_key_period_state_in_worker_tx,
    read_model_key_unknown_state_in_worker_tx, read_model_rate_card_in_tx,
    read_open_key_period_balance_in_tx, read_workspace_and_task_caps_in_tx,
    read_workspace_monthly_cap_in_tx, record_unknown_shortfall_alert_in_worker_tx,
    release_model_key_attempt_in_worker_tx, reserve_model_key_attempt_in_worker_tx,
    resolve_model_key_ref_in_tx, resolve_open_period, set_model_key_limit_with_audit_in_tx,
    set_workspace_monthly_cap_with_audit_in_tx, settle_model_key_attempt_in_worker_tx,
    ActualUsageInput, AttemptCostState, AttemptStatus, AuthorizedUnknownAttemptClose,
    CloseUnknownAttemptError, CloseUnknownAttemptInput, CloseUnknownAttemptInvalid,
    CloseUnknownAttemptOutcome, CloseUnknownAttemptResult, ConfirmUnknownHoldError,
    ConfirmUnknownHoldOutcome, ConfirmUnknownHoldResult, KeyLimitAuditSnapshot, KeyLimitInvalid,
    KeyLimitScope, KeyLimitWriteError, LedgerCalcError, LimitWriteActor, LimitWriteDenied,
    MarkUnknownAttemptResult, MarkUnknownOutcome, MaxCostEstimateInput, ModelKeyDbCaps,
    ModelKeyLimitRecord, ModelKeyLimitWithSpend, ModelKeyUnknownAlertAudience,
    ModelKeyUnknownAlertReason, ModelKeyUnknownAlertRecord, ModelKeyUnknownAttemptRecord,
    ModelKeyUnknownHoldRecord, ModelKeyUnknownHoldsAndAlerts, ModelRateCard, MonthlyPeriodWindow,
    OptionalKeyLimit, PreCallReserveCheckInput, RecordShortfallAlertRequest,
    RecordShortfallAlertResult, ReleaseAttemptResult, ReleaseOutcome, ReserveAttemptRequest,
    ReserveAttemptResult, ReserveOutcome, ReserveTransmitRight, ResolvedKeyRef,
    SetModelKeyLimitInput, SetModelKeyLimitOutcome, SetWorkspaceMonthlyCapOutcome,
    SettleAttemptRequest, SettleAttemptResult, SettleOutcome, ShortfallAlertOutcome,
    UnknownAttemptCloseEvidence, WorkerKeyBudgetTotals, WorkerKeyPeriodState,
    WorkerKeyUnknownState, WorkspaceKeyPeriodBalance, WorkspaceMonthlyCapRecord,
    MAX_KEY_LIMIT_MICRO_USD, MAX_KEY_LIMIT_USD, MICRO_USD_PER_USD, MODEL_KEY_LIMIT_AUDIT_ACTION,
    MODEL_KEY_LIMIT_AUDIT_SCHEMA, MODEL_KEY_UNKNOWN_HOLD_CONFIRM_AUDIT_ACTION,
    MODEL_KEY_UNKNOWN_HOLD_CONFIRM_AUDIT_SCHEMA, PICO_USD_PER_MICRO_USD,
    WORKSPACE_ESTIMATE_SCOPE_NOTE, WORKSPACE_MODEL_KEY_MONTHLY_CAP_AUDIT_ACTION,
    WORKSPACE_MODEL_KEY_MONTHLY_CAP_AUDIT_SCHEMA,
};
pub use model_key_ledger::{
    evaluate_workspace_monthly_cap_crossing, WorkspaceBudgetTotalsSnapshot,
    WorkspaceMonthlyCapReachedCandidate,
};
pub use model_key_policy::{
    allowed_device_team_memory_chars, classify_diagnostic_probe_effect, classify_live_call_failure,
    evaluate_after_attempt_failure, evaluate_candidates, evaluate_candidates_with_issuance,
    evaluate_model_entitlement, evaluate_model_entitlement_pre_send, judge_single_key_pre_call,
    live_key_failover_switch_on, model_key_issuance_switch_on, order_eligible_candidates,
    preview_model_entitlement, summarize_org_balances, BillingOrg, BudgetWindowState,
    CallKindCounters, CandidateDecision, CandidateDecisionDetail, CandidateEvaluationInput,
    CandidateEvaluationResult, CostBearer, DeviceTeamMemoryPolicy, DiagnosticProbeEffect,
    EntitlementAgentClass, EntitlementEvalPhase, EntitlementExecutionSite, FailoverPriorConsent,
    JobFailoverContext, KeyCandidate, KeyCandidateSource, KeyLimitVerdict, KeyUsageFlags,
    KeyUsagePurpose, LiveCallFailure, MemberQuotaState, ModelAllowance, ModelCallKind,
    ModelEntitlementDecision, ModelEntitlementInput, ModelKeyStopReason, OrgBalanceEntry,
    OrgBalanceSummary, PostFailureDecision, SelectedEntitlement, TeamCostAttribution,
    TeamLimitMode, WorkAuthorizationBinding, LIVE_KEY_FAILOVER_ENV,
    MAX_ALTERNATE_KEY_TRANSMISSIONS_PER_JOB, MAX_TEAM_FALLBACK_KEYS, MODEL_KEY_ISSUANCE_ENV,
    UNKNOWN_CONFIRMATION_HOLD_THRESHOLD, UNKNOWN_COOLDOWN_MS,
};
pub use model_key_policy::{
    evaluate_member_key_issuance, ExistingIssuanceStatus, ExistingMemberIssuance, IssuanceAction,
    IssuanceMemberState, IssuancePeriod, IssuancePeriodBalance, MemberIssuanceDecision,
    MemberIssuanceInput,
};
pub use model_vault::{
    build_body_aad, build_wrap_aad, check_absent_master_key, check_absent_master_key_with_policy,
    collect_model_vault_legacy_inventory, inventory_model_vault_rows, open_stored_model_secret,
    open_v2, parse_epoch_ledger_path, parse_installation_id, parse_legacy_read_enabled,
    parse_v2_header, rewrap_v2_with_rng, seal_v2, seal_v2_with_rng, validate_inventory_role,
    EntropySource, LegacyCutoffBlocked, LegacyInventoryCounts, LegacyInventoryRow,
    LegacyOwnerScope, LegacyRowCategory, LegacyRowTable, ModelCredentialPurpose,
    ModelCredentialScope, ModelEnvelopeColumns, ModelEnvelopeV2Header, ModelOpenError,
    ModelVaultBinding, ModelVaultConfig, ModelVaultConfigError, ModelVaultKeyRing,
    ModelVaultLegacyInventory, ModelVaultMasterKey, ModelVaultReader, OpenedModelSecret, OsEntropy,
    QuarantineReason, QuarantinedLegacyRow, SealedModelEnvelope, StoredRowBindingInput, VaultError,
    DEFAULT_MODEL_VAULT_MASTER_KEY_REF, DEFAULT_MODEL_VAULT_WRAP_GENERATION,
    MODEL_ENVELOPE_FORMAT_LEGACY, MODEL_ENVELOPE_FORMAT_V2, MODEL_ENVELOPE_VERSION_V2,
    MODEL_VAULT_EPOCH_LEDGER_PATH_ENV, MODEL_VAULT_INVENTORY_ROLE, MODEL_VAULT_LEGACY_READ_ENV,
    MODEL_VAULT_MASTER_KEY_REF_ENV, MODEL_VAULT_NEW_ENVELOPE_WRITE_ENV,
    MODEL_VAULT_WRAP_GENERATION_ENV, MOMO_INSTANCE_ID_ENV,
};
pub use model_vault_photo::{
    ModelVaultPhotoRequest, ModelVaultPhotoResponse, PhotoDoorOp, MODEL_VAULT_PHOTO_MAX_BODY_BYTES,
    MODEL_VAULT_PHOTO_MAX_RESPONSE_BYTES, MODEL_VAULT_PHOTO_PATH,
};
pub use model_vault_probe::{
    ModelVaultProbeRequest, ModelVaultProbeResponse, ProbeDoorAccountCredit, ProbeDoorDetail,
    ProbeDoorEntry, ProbeDoorHeadMeta, ProbeDoorKeyCredit, ProbeDoorMethod, ProbeDoorOutcome,
    ProbeDoorRateLimit, ProbeDoorRateLimitSource, ProbeValidationError,
    MODEL_VAULT_PROBE_MAX_BODY_BYTES, MODEL_VAULT_PROBE_MAX_RESPONSE_BYTES, MODEL_VAULT_PROBE_PATH,
};
pub use model_vault_reseal::{
    acquire_vault_epoch_lock, check_personal_issue_fingerprints_in_tx,
    check_personal_issue_fingerprints_precomputed_in_tx, collect_candidate_fingerprints,
    initialize_epoch_ledger_in_pg, prepare_vault_epoch_in_tx, reconcile_restored_vault_in_pg,
    record_vault_revocation_epoch_in_pg, reseal_chain_row_in_pg, reseal_model_vault_in_pg,
    reseal_personal_row_in_pg, reseal_primary_row_in_pg, verify_vault_epoch_gate_in_pg,
    EpochLedgerError, ExternalVaultEpochLedger, FingerprintReconcileBlocked, PreparedVaultEpoch,
    ResealConfig, ResealError, ResealReport, ResealRowOutcome, ResealRowResult,
    RestoreReconcileReport, RevokedWorkspaceTeamKey, StagedVaultEpoch, VaultEpochBlocked,
    VaultEpochLockGuard, VaultEpochStatus, VaultRevocationEvent, EXTERNAL_EPOCH_LEDGER_SCHEMA,
    MODEL_VAULT_EPOCH_LOCK_DOMAIN,
};
pub use model_vault_seal::{
    check_internal_auth_key_separation, generate_seal_nonce, parse_internal_auth_key,
    parse_internal_auth_key_os, parse_seal_host, parse_seal_host_os, parse_seal_origin,
    parse_seal_origin_os, parse_seal_port, parse_seal_port_os, sign_seal_request,
    sign_seal_response, verify_seal_request, verify_seal_response, ModelVaultRevokeRequest,
    ModelVaultRevokeResponse, ModelVaultSealRequest, ModelVaultSealResponse, RevokeTarget,
    RevokedPersonalAssignedResult, SealAuditContext, SealAuthConfigError, SealAuthError,
    SealErrorBody, SealPayload, SealPlaintext, SealRequestAuthHeaders, SealResponseAuthHeaders,
    SealValidationError, SealedCredentialRef, SealedPersonalAssignedResult,
    SealedTeamChainEntryProjection, SealedTeamChainResult, SealedTeamHeadProjection,
    SealedTeamPrimaryResult, SealedWorkspaceTeamResult, TeamFallbackSealEntry,
    DEFAULT_MODEL_VAULT_SEAL_HOST, DEFAULT_MODEL_VAULT_SEAL_PORT,
    MODEL_VAULT_INTERNAL_AUTH_KEY_ENV, MODEL_VAULT_INTERNAL_AUTH_KEY_MAX_LEN,
    MODEL_VAULT_INTERNAL_AUTH_KEY_MIN_LEN, MODEL_VAULT_REVOKE_MAX_BODY_BYTES,
    MODEL_VAULT_REVOKE_MAX_RESPONSE_BYTES, MODEL_VAULT_REVOKE_PATH,
    MODEL_VAULT_SEAL_DEFAULT_REQUEST_TTL_SECS, MODEL_VAULT_SEAL_HOST_ENV,
    MODEL_VAULT_SEAL_MAX_BODY_BYTES, MODEL_VAULT_SEAL_MAX_CLOCK_SKEW_SECS,
    MODEL_VAULT_SEAL_MAX_REQUEST_TTL_SECS, MODEL_VAULT_SEAL_MAX_RESPONSE_BYTES,
    MODEL_VAULT_SEAL_ORIGIN_ENV, MODEL_VAULT_SEAL_PATH, MODEL_VAULT_SEAL_PORT_ENV,
    VAULT_SEAL_EXP_HEADER, VAULT_SEAL_INSTANCE_HEADER, VAULT_SEAL_NONCE_HEADER,
    VAULT_SEAL_RES_INSTANCE_HEADER, VAULT_SEAL_RES_NONCE_HEADER, VAULT_SEAL_RES_SIG_HEADER,
    VAULT_SEAL_RES_TS_HEADER, VAULT_SEAL_SIG_HEADER, VAULT_SEAL_TS_HEADER,
};
pub use oauth::{
    LinkCredential, OpenAiOAuthCredential, ANTHROPIC_KEY_KIND, ATTRIBUTION_NOTICE_KO,
    ATTRIBUTION_PERSONAL, DEFAULT_OPENAI_TOKEN_ENDPOINT, OAUTH_OPENAI_KIND,
    USAGE_SCOPE_INTERNAL_ONLY,
};
pub use personal_link::{
    decrypt_personal_link, decrypt_personal_link_for_vault, find_personal_link_in_tx,
    has_revoked_owner_key_for_agent, holder_has_personal_agent_in_tx,
    issue_personal_link_envelope_in_tx, issue_personal_link_in_tx,
    issue_personal_link_with_id_in_tx, key_fingerprint, last_revoked_base_url_in_tx,
    list_personal_links_in_tx, read_owner_key_for_agent, read_owner_key_for_agent_for_share,
    revoke_personal_link_in_tx, DecryptedOwnerKey, IssueOutcome, NewPersonalLink,
    NewPersonalLinkEnvelope, PersonalKeyUnusable, PersonalKeyVaultUnusable, PersonalLinkInfo,
    RevokeOutcome, StoredOwnerKey, PERSONAL_LINK_AUDIT_SCHEMA, PERSONAL_LINK_ISSUED_ACTION,
    PERSONAL_LINK_REVOKED_ACTION,
};
pub use personal_link::{
    evaluate_direct_personal_key_input, read_direct_personal_key_actor_in_tx,
    DirectPersonalKeyActor, DirectPersonalKeyCandidate, DirectPersonalKeyInput,
    DirectPersonalKeyMemberStatus, DirectPersonalKeyProvider, DirectPersonalKeyRefusal,
};
pub use presets::{preset_at, ProviderFormat, ProviderPreset, PROVIDER_PRESETS};
pub use provider::{
    is_unsafe_secret, redacted_endpoint_label, requires_strict_external_provider, same_origin,
    url_host, url_origin, validated_base_url, validated_existing_base_url, BaseUrlInvalid,
    ProviderConfig, ProviderMode,
};
pub use quota::{list_quota_snapshots, QuotaSnapshot};
pub use team_key::team_key_opens;
pub use tier::{
    cloud_acquisition_rejection, load_tier_policy, tier_target_allowed, upsert_tier_policy,
    validated_auto_target, validated_tier_mode, CloudAcquisitionRejected, TierPolicy, TierScope,
    TierSpecInvalid, TierTargetRejected,
};
pub use vault_read::{
    read_installation_vault_team_keys_in_tx, read_self_legacy_assigned_keys_in_tx,
    read_workspace_legacy_assigned_keys_in_tx, read_workspace_visible_server_team_keys_in_tx,
    InstallationBackupKeyMeta, InstallationPrimaryKeyMeta, InstallationVaultTeamKeys,
    SelfLegacyAssignedKeyMeta, SelfLegacyAssignedKeys, WorkspaceLegacyAssignedKeyMeta,
    WorkspaceLegacyAssignedKeys, WorkspaceServerBackupMeta, WorkspaceServerPrimaryMeta,
    WorkspaceServerTeamKeys,
};
pub use word_filter::{
    BlockedWords, WordFilter, MAX_BLOCKED_FRAGMENTS, MAX_FILTER_WORDS, MAX_FILTER_WORD_CHARS,
    MESSAGE_WORD_BLOCKED_CODE, MESSAGE_WORD_FILTER_SETTING,
};
pub use workspace::{
    create_workspace_in_tx, lock_membership_mutation, lock_membership_state_shared,
    normalized_workspace_name, normalized_workspace_slug, rename_workspace_in_tx,
    revoke_member_tokens_in_tx, terminate_workspace_membership_in_tx, try_share_membership_state,
    workspace_has_another_active_owner, CreatedWorkspace, RevokedTokens,
    WorkspaceProvisionRejected, WorkspaceRenameApplied, WorkspaceRenameRejected,
    WorkspaceSpecInvalid,
};
pub use workspace_settings::{
    file_collections_enabled, is_valid_default_appearance_field,
    member_personal_hosted_connections_enabled, merge_workspace_settings,
    project_default_appearance, project_default_appearance_value, project_role_labels,
    read_workspace_settings, read_workspace_settings_for_update, valid_daily_delegations,
    valid_limit_usd, write_workspace_settings, AgentReactionsMode, WorkspaceSettingsInvalid,
    AGENT_REACTIONS_SETTING, AGENT_SELF_EXPRESSIONS_SETTING, ALLOWED_SETTINGS_KEYS,
    DEFAULT_APPEARANCE_KEYS, DEFAULT_APPEARANCE_SETTING, DEFAULT_TEAM_AI_DAILY_DELEGATIONS,
    FILE_COLLECTIONS_SETTING, MAX_ALLOWED_AGENT_MODELS, MAX_ALLOWED_AGENT_MODEL_BYTES,
    MAX_DEFAULT_APPEARANCE_ID_BYTES, MAX_ROLE_LABEL_BYTES, MAX_TEAM_AI_DAILY_DELEGATIONS,
    MAX_TEAM_AI_LIMIT_COUNT, MAX_TEAM_AI_LIMIT_USD, MAX_WELCOME_PROMPT_CHARS,
    MAX_WORKSPACE_SETTINGS_JSON_BYTES, MEMBER_PERSONAL_HOSTED_CONNECTIONS_SETTING,
    MIN_TEAM_AI_DAILY_DELEGATIONS, MIN_TEAM_AI_LIMIT_USD, ROLE_LABEL_KEYS, TEAM_AI_LIMITS_SETTING,
    TEAM_AI_LIMIT_DAILY_DELEGATIONS, TEAM_AI_LIMIT_DAILY_SEARCHES, TEAM_AI_LIMIT_DAILY_TOKENS,
    TEAM_AI_LIMIT_FIELDS, TEAM_AI_LIMIT_MONTHLY_USD, TEAM_AI_ROLES_KEYS, TEAM_AI_ROLES_SETTING,
};
pub use workspace_team_key::{
    authorize_workspace_team_key_admin, automated_work_key, insert_workspace_team_key_in_worker_tx,
    list_workspace_team_keys_in_tx, normalize_allowed_models, normalize_billing_org,
    normalize_idempotency_key, normalize_pricing_version, open_workspace_team_key_for_vault,
    read_workspace_team_keys_for_worker_in_tx, revoke_workspace_team_key_in_worker_tx,
    revoke_workspace_team_key_with_audit_in_tx, update_workspace_team_key_with_audit_in_tx,
    validate_workspace_team_api_key, validate_workspace_team_destination,
    validate_workspace_team_slot, workspace_has_team_keys_in_worker_tx,
    workspace_team_key_audit_detail, DecryptedWorkspaceTeamKey, NewWorkspaceTeamKeyRow,
    StoredWorkspaceTeamKey, UpdateWorkspaceTeamKeyInput, ValidatedWorkspaceDestination,
    WorkspaceTeamKeyCreateOutcome, WorkspaceTeamKeyInvalid, WorkspaceTeamKeyMeta,
    WorkspaceTeamKeyMutationDenied, WorkspaceTeamKeyRevokeOutcome, WorkspaceTeamProviderId,
    WorkspaceTeamSlotKind, WORKSPACE_TEAM_KEY_AUDIT_SCHEMA, WORKSPACE_TEAM_KEY_CREATED_ACTION,
    WORKSPACE_TEAM_KEY_ORIGIN, WORKSPACE_TEAM_KEY_REVOKED_ACTION, WORKSPACE_TEAM_KEY_SOURCE,
    WORKSPACE_TEAM_KEY_UPDATED_ACTION, WORKSPACE_TEAM_OFFICIAL_CATALOG,
};
