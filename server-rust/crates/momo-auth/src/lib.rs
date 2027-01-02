//! `momo-auth` — authentication foundation.
//!
//! Ports the two credential surfaces the server authenticates:
//!   * App JWT (HS256, `sub=member_id`, `ws`, `scopes`, `typ`) → [`jwt`]
//!     (Swift `Auth/JWT.swift`, `Auth/AuthMiddleware.swift`).
//!   * WorkHost Ed25519 request signature → [`workhost`], which verifies via the
//!     shared `momo-wire` format (no duplicated format string).
//!
//! B0 scope: JWT verify skeleton + [`Principal`] + WorkHost verify wrapper.
//! B1.5 adds the other half of the App-JWT story: issuance ([`issue`]) and the
//! MOMO-300 **revocation check** ([`token_store`]) — the `token` table row that
//! turns "this was signed once" into "this session is still alive". Signature
//! and row are checked together by the server's middleware, exactly as Swift
//! `AuthMiddleware` does (verify → `requireActive`).
//! B1.6 adds what *writes* that row's `revoked_at`
//! ([`token_store::revoke_token`], [`token_store::revoke_privileged_session_tokens`])
//! plus refresh-token verification ([`jwt::verify_app_refresh`]), so the
//! logout/refresh routes can end a session instead of only observing one.
//!
//! This crate owns `token` SQL and nothing else DB-shaped: [`token_store`] takes
//! a caller-supplied `&mut PgConnection`, so the RLS GUC seam stays solely in
//! `momo_db::with_tenant_tx` (invariant #6).

//! B2.2 adds the two DB-backed halves the T3 REST surface needs and that no
//! other crate may own: the **WorkHost credential registry**
//! ([`work_host_store`] — a `work_host` row is a credential exactly like a
//! `token` row) and the **workspace-role authority**
//! ([`workspace_authorization`], the single `workspace_membership` predicate).
//! Its v1 heartbeat verifier is gone since ADR-0188 D7 (R0): a heartbeat is a
//! v2 signed request like every other host act, so [`workhost`] verifies one
//! format.

//! B2.4 adds the third credential path this server authenticates: the **signed
//! work-host request** ([`work_host_request`] — v2 payload + one-time request
//! id, migration 048). B2.2 stopped at the heartbeat signature, which is a
//! liveness ping; a request *acts*, so it binds method/path/body digest and is
//! replay-protected by consuming its id. Only the DB halves live here — the
//! cryptographic verdict is [`workhost::verify_work_host_request`] and header
//! parsing is the route's, the same split the heartbeat already uses.

//! B2.6 adds the fourth credential surface and the one that finally makes an
//! agent a first-class caller: the **agent bearer** ([`agent_bearer`] — a
//! `token` row with `kind = 'agent_bearer'`, presented as the opaque
//! `momo_agent_v1.<ws>.<secret>` envelope). It is here, next to
//! [`token_store`], because both read the same table under the same revocation
//! contract; and its route→scope allow-list ([`agent_scope`]) is here rather
//! than in the route layer because "which routes an agent credential may reach"
//! is a property of the credential, not of any one handler.

//! B4 adds the **realtime** half of the credential story ([`realtime`]): the
//! short-lived Centrifugo *connection* token, plus the `token`-row predicate the
//! subscribe proxy re-checks on every subscribe
//! ([`token_store::has_active_realtime_credential`]). Both live here for the
//! same reason the rest does — one is a signing key this crate already owns a
//! sibling of, and the other is `token` SQL, which no other crate may write.

//! goal SRV-T2 (ADR-0149) adds the fifth credential, and the first one whose
//! purpose is to make an authorization check **cheap enough to repeat**: the
//! [`ephemeral_grant`] — a 60-second, member-and-channel-bound proof that
//! `is_channel_member` already said yes. It lives here rather than in
//! `momo-ephemeral` because credentials live in this crate, and because
//! `momo-ephemeral` holds neither crypto nor a database — which is exactly what
//! makes the 휘발 publish path provably Postgres-free (ADR-0149 guard 3).

//! ADR-0216 (#4660) adds the **human developer token** ([`dev_token`] — a
//! `token` row with `kind = 'dev'`, presented as `momo_dev_v1.<ws>.<secret>`
//! or, for a login session's refresh half, `momo_devr_v1.…`): a person's own
//! narrow credential for the CLI and AI tools, with its closed route table
//! ([`dev_token::required_dev_scope`]) beside the agent one for the same
//! reason — which routes a credential reaches is a property of the credential.

pub mod agent_bearer;
pub mod agent_credential;
pub mod agent_invite;
pub mod agent_scope;
pub mod agent_wake;
pub mod channel_open;
pub mod dev_login;
pub mod dev_token;
pub mod device_key;
pub mod device_link;
pub mod ephemeral_grant;
pub mod hosted_connection;
pub mod hosted_disconnect;
pub mod hosted_oauth;
pub mod hosted_quick_add;
pub mod human_control;
pub mod issue;
pub mod jwt;
pub mod owner_claim;
pub mod password_rules;
pub mod project_seat;
pub mod push_action_token;
pub mod push_fetch_token;
pub mod realtime;
pub mod refresh_proof;
pub mod token_store;
pub mod work_host_request;
pub mod work_host_store;
pub mod work_step;
pub mod workhost;
pub mod workspace_authorization;

pub use agent_bearer::{
    agent_bearer_workspace_id, classify_agent_bearer_in_tx, finalize_agent_bearer_use_in_tx,
    resolve_agent_bearer_in_tx, AgentBearerClass, AgentBearerIdentity, AgentBearerRejection,
    AgentBearerResolution, AGENT_BEARER_PREFIX, AUDIT_ACTION_SCOPE_DENIED, AUDIT_ACTION_USED,
    AUDIT_DETAIL_SCHEMA,
};
pub use agent_credential::{
    active_agent_for_credential_list, agent_credential_mutation_policy_in_tx,
    agent_credential_requires_instance_operator, issue_agent_credential_in_tx,
    list_agent_credentials_in_tx, mint_agent_bearer, normalized_agent_credential_label,
    normalized_agent_credential_reason, normalized_agent_credential_scopes,
    revoke_agent_credential_in_tx, validated_agent_credential_expiry,
    validated_rotation_grace_seconds, AgentCredentialInputError, AgentCredentialIssuance,
    AgentCredentialIssueError, AgentCredentialMutation, AgentCredentialMutationPolicy,
    AgentCredentialRecord, AgentCredentialRevocation, AgentCredentialStatus, AUDIT_ACTION_ISSUED,
    AUDIT_ACTION_REVOKED, AUDIT_SCHEMA_ISSUED, AUDIT_SCHEMA_REVOKED,
    DEFAULT_AGENT_CREDENTIAL_LABEL, DEFAULT_AGENT_CREDENTIAL_SCOPES,
    DEFAULT_ROTATION_GRACE_SECONDS, HOSTED_CONNECTION_MANAGED_CODE, MAXIMUM_ROTATION_GRACE_SECONDS,
};
pub use agent_invite::{
    agent_invite_code_workspace_id, connection_is_invite_managed_in_tx,
    newest_invites_of_connections_in_tx, AgentInvite, AgentInviteChoices, AgentInviteClosedReason,
    AgentInviteEnd, AgentInviteGrant, AgentInviteParty, AgentInviteStatus,
    AGENT_INVITE_CODE_PREFIX, AGENT_INVITE_DAILY_AGENT_LIMIT, AGENT_INVITE_DIRECT_SCOPES,
    AGENT_INVITE_OPEN_LIMIT,
};
pub use agent_scope::{
    is_gateway_callback_route, required_agent_scope, SCOPE_AGENT_INBOX_READ, SCOPE_AGENT_JOBS_READ,
    SCOPE_AGENT_PORT_CONNECT, SCOPE_AGENT_RUNS_CALLBACK, SCOPE_MESSAGES_READ, SCOPE_MESSAGES_WRITE,
    SCOPE_WORKSPACE_INITIATE, SCOPE_WORKSPACE_PROPOSE,
};
pub use channel_open::{
    channel_is_open_to_member_in_tx, channel_open_to_member_sql, channel_open_to_people_sql,
};
pub use dev_login::{
    approve_dev_login_request_in_tx, approve_dev_login_request_with_policy_in_tx,
    deny_dev_login_request_in_tx, dev_login_code_workspace_id, dev_login_request_key,
    invalidate_pending_dev_logins_in_tx, lock_dev_login_code_in_tx, redeem_dev_login_code_in_tx,
    redeem_dev_login_code_with_policy_in_tx, resolve_dev_login_revocation_target_in_tx,
    revoke_dev_login_lineage_in_tx, sign_dev_login_request, verify_dev_login_request,
    DevLoginApproval, DevLoginChoice, DevLoginCodeLock, DevLoginRedeem, DevLoginRefusal,
    DevLoginRequestClaims, DevLoginRequestSeed, DevLoginRevocationTarget, DEV_LOGIN_CODE_PREFIX,
    DEV_LOGIN_CODE_TTL_SECONDS, DEV_LOGIN_LABEL, DEV_LOGIN_REQUEST_TTL_SECONDS,
    DEV_LOGIN_REQUEST_TYP,
};
pub use dev_token::{
    classify_dev_connection_impact, count_live_dev_lineages_in_tx,
    dev_credential_is_to_project_in_tx, dev_credential_owner_in_tx, dev_refresh_workspace_id,
    dev_role_allows_scope, dev_role_allows_scopes, dev_scope_combination_error,
    dev_scopes_fit_project, dev_token_workspace_id, finalize_dev_use_in_tx,
    finalize_dev_use_with_policy_in_tx, issue_dev_card_in_tx, issue_dev_card_scoped_in_tx,
    issue_dev_card_with_policy_in_tx, issue_dev_login_in_tx, issue_dev_login_scoped_in_tx,
    issue_dev_login_with_policy_in_tx, list_dev_credentials_in_tx,
    load_workspace_dev_access_policy_in_tx, mint_dev_envelope, normalized_dev_channel_ids,
    normalized_dev_client, normalized_dev_device_name, normalized_dev_label,
    normalized_dev_scope_cap, normalized_dev_scopes, preview_workspace_dev_access_policy_in_tx,
    required_dev_scope, resolve_dev_token_in_tx, resolve_dev_token_with_policy_in_tx,
    revoke_dev_credential_in_tx, revoke_dev_self_in_tx, revoke_disallowed_dev_tokens_in_tx,
    revoke_member_dev_access_in_tx, revoke_member_dev_tokens_in_tx, rotate_dev_refresh_in_tx,
    rotate_dev_refresh_with_policy_in_tx, stored_dev_scope_cap, summarize_dev_policy_impact,
    update_workspace_dev_access_policy_in_tx, validated_dev_card_days,
    verify_current_password_in_tx, DevAccessPolicy, DevAccessPolicyImpactSummary,
    DevAccessPolicyUpdateResult, DevConnectionImpact, DevConnectionSnapshot, DevCredentialRecord,
    DevForm, DevIdentity, DevIssueError, DevListScope, DevLoginPreviewScopes, DevLoginScopeState,
    DevResolution, DevRotation, DevRoute, DevScopeCapError, DevScopeCombinationError, DevTool,
    IssuedDevCard, IssuedDevLogin, NewDevCard, NewDevLogin, PasswordCheck, RevokedDevAccess,
    WorkspaceDevAccessPolicy, ACCESS_TTL_SECONDS as DEV_ACCESS_TTL_SECONDS,
    DEFAULT_CARD_DAYS as DEV_DEFAULT_CARD_DAYS, DEV_CREDENTIAL_KIND_CARD,
    DEV_CREDENTIAL_KIND_SESSION, DEV_GUEST_SCOPES, DEV_PROJECT_SCOPES, DEV_READ_DEPENDENT_SCOPES,
    DEV_READ_ONLY_SCOPES, DEV_READ_SCOPES, DEV_REFRESH_PREFIX, DEV_ROUTE_TABLE, DEV_SCOPES,
    DEV_TOKEN_PREFIX, DEV_UNRESTRICTED_ONLY_SCOPES, FIXED_POLICY as DEV_FIXED_POLICY,
    MAX_CHANNEL_IDS as DEV_MAX_CHANNEL_IDS, MAX_LIFETIME_DAYS as DEV_MAX_LIFETIME_DAYS,
    MAX_LIVE_CARDS as DEV_MAX_LIVE_CARDS, MAX_LIVE_LINEAGES as DEV_MAX_LIVE_LINEAGES,
    REFRESH_IDLE_DAYS as DEV_REFRESH_IDLE_DAYS, SCOPE_DEV_CHANNELS_READ, SCOPE_DEV_DMS_OPEN,
    SCOPE_DEV_IDENTITY, SCOPE_DEV_INBOX_READ, SCOPE_DEV_MEMBERS_READ, SCOPE_DEV_MESSAGES_READ,
    SCOPE_DEV_MESSAGES_WRITE, SCOPE_DEV_REACTIONS_WRITE, SCOPE_DEV_READ_STATE_WRITE,
    SCOPE_DEV_SEARCH, SCOPE_DEV_WORK_READ, SCOPE_DEV_WORK_REPORT, SCOPE_DEV_WORK_WRITE,
};
pub use device_link::{
    confirm_device_link_sas_in_tx, consume_device_link_in_tx, device_link_status_in_tx,
    find_linked_device_id_by_refresh_in_tx, issue_device_link_in_tx,
    linked_device_session_id_in_tx, list_linked_devices_in_tx, lock_linked_device_in_tx,
    mint_device_link_token, normalized_device_link_token, normalized_device_name,
    normalized_device_platform, rebind_device_link_session_in_tx,
    rebind_locked_device_link_session_in_tx, resolve_device_link_workspace,
    revoke_linked_device_in_tx, DeviceLinkConfirm, DeviceLinkInputError, DeviceLinkMutation,
    DeviceLinkSpecInvalid, DeviceLinkStatus, DeviceLinkStatusKind, IssuedDeviceLink, LinkedDevice,
    LinkedDeviceRevoke, LockedLinkedDevice, RedeemedDeviceLink, RedeemedSession,
    DEVICE_LINK_TOKEN_LEN, DEVICE_LINK_TTL_SECONDS,
};
pub use ephemeral_grant::{
    ephemeral_grant_key, sign_ephemeral_grant, verify_ephemeral_grant, EphemeralGrantClaims,
    EphemeralGrantRejection, EphemeralGrantScope, IssuedEphemeralGrant,
    EPHEMERAL_GRANT_TTL_SECONDS, EPHEMERAL_GRANT_TYP,
};
pub use hosted_connection::{
    active_hosted_connection_in_tx, active_hosted_connections_in_tx,
    append_approved_channels_in_tx, choose_agent_product_in_tx, confirm_hosted_connection_in_tx,
    create_hosted_connection_in_tx, create_hosted_oauth_connection_in_tx, detect_pairing_in_tx,
    expire_stale_oauth_pending_in_tx, get_hosted_connection_in_tx, grant_hosted_channels_in_tx,
    hosted_action_connection_in_tx, hosted_connection_stands_in_tx,
    is_hosted_agent_activated_in_tx, is_hosted_agent_in_tx,
    latest_hosted_connection_for_agent_in_tx, list_hosted_connections_in_tx,
    lock_active_hosted_connection_in_tx, lock_hosted_connection_auth_mode_in_tx,
    lock_hosted_connection_in_tx, lock_live_hosted_connection_in_tx, pairing_workspace_id,
    prove_hosted_binding_in_tx, prove_invited_binding_in_tx, regenerate_pairing_in_tx,
    resolve_hosted_tool_identity_in_tx, resolve_pairing_in_tx, validate_channel_ids,
    validate_hosted_scopes, withdraw_channel_approval_in_tx, ExpiredOauthConnection,
    HostedActionConnection, HostedActivationIssuance, HostedConnection, HostedConnectionApproval,
    HostedInputError, HostedMutation, HostedOauthPendingIssuance, HostedPairingIssuance,
    HostedProof, HostedToolIdentity, LiveHostedConnection, HOSTED_AGENT_INERT_BASE_URL,
    HOSTED_AGENT_MODEL, HOSTED_AGENT_PORT_AUDIENCE, HOSTED_AGENT_SCOPES,
    HOSTED_OAUTH_NO_PAIRING_CODE, HOSTED_OAUTH_PENDING_TTL_SECONDS, HOSTED_PAIRING_PREFIX,
    HOSTED_PAIRING_TTL_SECONDS, MAX_HOSTED_APPROVED_CHANNELS,
};
pub use hosted_disconnect::{
    acknowledge_hosted_artifact_in_tx, artifact_audit_detail, complete_hosted_disconnect_in_tx,
    count_unresolved_required_artifacts_in_tx, expected_action_for_kind,
    list_hosted_artifacts_in_tx, lock_connection_of_dead_credential_in_tx,
    reconcile_hosted_connection_in_tx, start_hosted_disconnect_in_tx, stored_disposition,
    validate_artifact_evidence, validate_artifact_seeds, validate_artifact_status, HostedArtifact,
    HostedArtifactAck, HostedArtifactAcknowledged, HostedArtifactAcknowledgement,
    HostedArtifactInputError, HostedArtifactSeed, HostedDisconnectCompletion,
    HostedDisconnectStart, HostedDisconnectStarted, HostedReconciliation, HOSTED_ARTIFACT_KINDS,
    HOSTED_DISCONNECTABLE_STATES, MAX_ARTIFACT_EVIDENCE_BYTES, MAX_ARTIFACT_ITEMS,
    MAX_ARTIFACT_REF_BYTES,
};
pub use hosted_oauth::{
    approve_hosted_oauth_request_in_tx, consume_hosted_oauth_code_in_tx,
    deny_hosted_oauth_request_in_tx, hosted_oauth_access_workspace_id,
    hosted_oauth_code_workspace_id, hosted_oauth_refresh_workspace_id, hosted_oauth_request_key,
    list_oauth_candidates_in_tx, lock_hosted_oauth_code_in_tx, resolve_hosted_oauth_access_in_tx,
    resolve_hosted_oauth_revocation_target_in_tx, revoke_hosted_oauth_family_in_tx,
    rotate_hosted_oauth_refresh_in_tx, sign_authorization_request, verify_authorization_request,
    AuthorizationRequestSeed, HostedOauthApproval, HostedOauthCandidate, HostedOauthCodeLock,
    HostedOauthIssuance, HostedOauthRefresh, HostedOauthRefusal, HostedOauthRequestClaims,
    HOSTED_OAUTH_ACCESS_PREFIX, HOSTED_OAUTH_ACCESS_TTL_SECONDS, HOSTED_OAUTH_CODE_PREFIX,
    HOSTED_OAUTH_CODE_TTL_SECONDS, HOSTED_OAUTH_REFRESH_PREFIX, HOSTED_OAUTH_REFRESH_TTL_SECONDS,
    HOSTED_OAUTH_REQUEST_TTL_SECONDS, HOSTED_OAUTH_REQUEST_TYP,
};
pub use hosted_quick_add::{
    channel_is_open_to_agent_d13, compute_snapshot_sha256, constant_time_eq_32,
    consume_preview_jti_in_tx, derive_preview_key_hkdf_sha256,
    evaluate_channel_quick_add_eligibility, evaluate_personal_seat_scopes_and_read_tier,
    evaluate_quick_add_scopes_and_read_tier, is_preview_jti_consumed_in_tx, mint_preview_token,
    verify_preview_token, ChannelQuickAddFacts, ChannelQuickAddIneligibleReason,
    QuickAddEffectiveReadTier, QuickAddPreviewBinding, QuickAddPreviewClaims,
    QuickAddPreviewVerifyError, QuickAddRawReadGrantState, QuickAddScopeError,
    QuickAddScopeVerdict, QuickAddSnapshotInput, QuickAddStoredReadTier,
    HOSTED_QUICK_ADD_AUDIT_VIA, HOSTED_QUICK_ADD_PREVIEW_FUTURE_SKEW_MS,
    HOSTED_QUICK_ADD_PREVIEW_HKDF_INFO, HOSTED_QUICK_ADD_PREVIEW_MAX_BYTES,
    HOSTED_QUICK_ADD_PREVIEW_PREFIX, HOSTED_QUICK_ADD_PREVIEW_PURPOSE,
    HOSTED_QUICK_ADD_PREVIEW_SECRET_MIN_BYTES, HOSTED_QUICK_ADD_PREVIEW_TTL_MS,
    HOSTED_QUICK_ADD_PREVIEW_VERSION,
};
pub use issue::{
    sign_access, sign_app_token, sign_refresh, sign_rotation_successor, IssuedToken,
    ACCESS_TTL_SECONDS, REFRESH_TTL_SECONDS,
};
pub use jwt::{
    verify_app_access, verify_app_refresh, AppClaims, AuthError, Principal, PrincipalKind,
};
pub use owner_claim::{
    change_own_password_in_tx, claim_refusal_in_tx, consume_claim_in_tx,
    consume_pending_password_resets_in_tx, issue_password_reset_in_tx,
    member_password_matches_in_tx, mint_owner_claim_token, normalized_claim_token,
    resolve_claim_workspace, ClaimInputError, ClaimMutation, ClaimOutcome, ClaimSpecInvalid,
    IssuedPasswordReset, PasswordChangeMutation, PasswordResetIssueError,
    CLAIM_KIND_OWNER_BOOTSTRAP, CLAIM_KIND_PASSWORD_RESET, OWNER_CLAIM_TOKEN_LEN,
    OWNER_CLAIM_TTL_SECONDS,
};
pub use password_rules::{
    normalized_current_password, normalized_new_password, CurrentPasswordInvalid,
    NewPasswordInvalid, CURRENT_PASSWORD_MAX_CHARS, NEW_PASSWORD_MAX_BYTES, NEW_PASSWORD_MIN_CHARS,
    PASSWORD_INVALID_CHAR_CODE, PASSWORD_TOO_LONG_CODE, PASSWORD_TOO_SHORT_CODE,
};
pub use push_action_token::{
    live_push_action_count, lock_push_action_mints_in_tx, push_action_route,
    push_action_route_allowed, push_action_session_live, sign_push_action, verify_app_push_action,
    PushActionRoute, AUDIT_VIA_PUSH_ACTION, MAX_LIVE_PUSH_ACTION_PER_LINEAGE,
    PUSH_ACTION_TTL_SECONDS, SCOPE_PUSH_ACTION, SESSION_LABEL_PUSH_ACTION, TYP_PUSH_ACTION,
};
pub use push_fetch_token::{
    live_push_fetch_count, push_fetch_route_allowed, push_fetch_session_live, sign_push_fetch,
    verify_app_push_fetch, MAX_LIVE_PUSH_FETCH_PER_LINEAGE, PUSH_FETCH_TTL_SECONDS,
    SCOPE_PUSH_FETCH, SESSION_LABEL_PUSH_FETCH, TYP_PUSH_FETCH,
};
pub use realtime::{
    bound_connection_ttl, realtime_info_string, sign_centrifugo_connection,
    CentrifugoConnectionClaims, CredentialExpiringSoon, IssuedRealtimeToken, RealtimeTokenMeta,
    CONNECTION_TOKEN_TTL_SECONDS, MIN_BOUND_CONNECTION_TTL_SECONDS, REALTIME_INFO_SCHEMA,
    REALTIME_META_SCHEMA,
};
pub use refresh_proof::{
    judge_refresh_proof, PresentedRefreshProof, ProofInput, ProofVerdict, RefreshProofMode,
};
pub use token_store::{
    app_session_live, carries_privileged_scope, credential_remaining_seconds,
    has_active_realtime_credential, lock_live_session_lineage, lock_member_live_session_rows_in_tx,
    lock_member_session_tokens_by_ids, lock_member_wide_sweep_in_tx, lock_session_for_registration,
    lock_session_rows_in_tx, new_session_id, record_session_token,
    record_session_token_with_device, revoke_member_session_tokens,
    revoke_member_session_tokens_by_ids, revoke_privileged_session_tokens,
    revoke_session_lineage_tokens, revoke_token, session_device_label, session_id_of, token_state,
    without_privileged_scopes, DeviceSessionRecord, LockedSessionRow, RegistrationSession,
    RevokeOutcome, TokenRejection, TokenState, PRIVILEGED_SCOPES, SCOPE_REALTIME_SUBSCRIBE,
    SESSION_LABEL_ACCESS, SESSION_LABEL_REFRESH,
};
pub use work_host_request::{
    consume_work_host_request_id, load_work_host_signing_credential, WorkHostSigningCredential,
    REQUEST_REPLAY_RETENTION_MINUTES,
};
pub use work_host_store::{
    insert_work_host, insert_work_host_with_id, list_work_host_folders, list_work_hosts,
    load_work_host, lock_work_host_ownership, mark_work_host_revoked, member_display_names,
    replace_work_host_folders, touch_work_host_last_seen, NewWorkHost, WorkHostFolderRecord,
    WorkHostOwnership, WorkHostRecord, ONLINE_WINDOW_SECONDS,
};
pub use workhost::{
    heartbeat_timestamp_is_fresh, normalize_public_key_b64, verify_work_host_request,
    HEARTBEAT_CLOCK_SKEW_MS,
};
pub use workspace_authorization::{
    active_workspace_role, active_workspace_role_for_update, verified_operator_email, WorkspaceRole,
};
