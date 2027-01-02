// 각 시험 모듈은 자체 도우미를 불러온다.
#![allow(clippy::duplicate_mod)]

#[path = "tests/agent_answer_place_pg.rs"]
mod agent_answer_place_pg;
#[path = "tests/agent_cadence_conformance_pg.rs"]
mod agent_cadence_conformance_pg;
#[path = "tests/agent_cadence_contract.rs"]
mod agent_cadence_contract;
#[path = "tests/agent_classification_confirmation_pg.rs"]
mod agent_classification_confirmation_pg;
#[path = "tests/agent_classification_migration_pg.rs"]
mod agent_classification_migration_pg;
#[path = "tests/agent_conversation_rules.rs"]
mod agent_conversation_rules;
#[path = "tests/agent_credential_conformance_pg.rs"]
mod agent_credential_conformance_pg;
#[path = "tests/agent_invites_pg.rs"]
mod agent_invites_pg;
#[path = "tests/agent_ops_conformance_pg.rs"]
mod agent_ops_conformance_pg;
#[path = "tests/agent_ownership_transitions_pg.rs"]
mod agent_ownership_transitions_pg;
#[path = "tests/agent_picture_conformance_pg.rs"]
mod agent_picture_conformance_pg;
#[path = "tests/agent_port_call_trace_pg.rs"]
mod agent_port_call_trace_pg;
#[path = "tests/agent_port_conformance_pg.rs"]
mod agent_port_conformance_pg;
#[path = "tests/agent_port_events_conformance_pg.rs"]
mod agent_port_events_conformance_pg;
#[path = "tests/agent_port_events_install_off_pg.rs"]
mod agent_port_events_install_off_pg;
#[path = "tests/agent_port_memory_gate_pg.rs"]
mod agent_port_memory_gate_pg;
#[path = "tests/agent_port_oauth_conformance_pg.rs"]
mod agent_port_oauth_conformance_pg;
#[path = "tests/agent_port_picture_conformance_pg.rs"]
mod agent_port_picture_conformance_pg;
#[path = "tests/agent_port_tools_conformance_pg.rs"]
mod agent_port_tools_conformance_pg;
#[path = "tests/agent_promotion_pg.rs"]
mod agent_promotion_pg;
#[path = "tests/agent_provider_pin_conformance_pg.rs"]
mod agent_provider_pin_conformance_pg;
#[path = "tests/agent_reaction_tool_pg.rs"]
mod agent_reaction_tool_pg;
#[path = "tests/agent_read_origin_pg.rs"]
mod agent_read_origin_pg;
#[path = "tests/agent_run_cancel_conformance_pg.rs"]
mod agent_run_cancel_conformance_pg;
#[path = "tests/agent_run_history_conformance_pg.rs"]
mod agent_run_history_conformance_pg;
#[path = "tests/agent_runs_active_conformance_pg.rs"]
mod agent_runs_active_conformance_pg;
#[path = "tests/agent_runs_waiting_pg.rs"]
mod agent_runs_waiting_pg;
#[path = "tests/agent_team_memory_grant_pg.rs"]
mod agent_team_memory_grant_pg;
#[path = "tests/agent_team_memory_notifications_pg.rs"]
mod agent_team_memory_notifications_pg;
#[path = "tests/agent_usage_conformance_pg.rs"]
mod agent_usage_conformance_pg;
#[path = "tests/ai_consent_pg.rs"]
mod ai_consent_pg;
#[path = "tests/app_runs_pg.rs"]
mod app_runs_pg;
#[path = "tests/app_runtimes_conformance_pg.rs"]
mod app_runtimes_conformance_pg;
#[path = "tests/approval_push_audience_conformance_pg.rs"]
mod approval_push_audience_conformance_pg;
#[path = "tests/approval_visibility_pg.rs"]
mod approval_visibility_pg;
#[path = "tests/attachment_conformance_pg.rs"]
mod attachment_conformance_pg;
#[path = "tests/attachment_list_pg.rs"]
mod attachment_list_pg;
#[path = "tests/attachment_media_conformance_pg.rs"]
mod attachment_media_conformance_pg;
#[path = "tests/attachment_range_conformance_pg.rs"]
mod attachment_range_conformance_pg;
#[path = "tests/attachment_reclaim_local_pg.rs"]
mod attachment_reclaim_local_pg;
#[path = "tests/attachment_sha256_conformance_pg.rs"]
mod attachment_sha256_conformance_pg;
#[path = "tests/attachment_via_api_conformance_pg.rs"]
mod attachment_via_api_conformance_pg;
#[path = "tests/box_runner_e2e.rs"]
mod box_runner_e2e;
#[path = "tests/channel_access_request_pg.rs"]
mod channel_access_request_pg;
#[path = "tests/channel_archive_pg.rs"]
mod channel_archive_pg;
#[path = "tests/channel_browse_pg.rs"]
mod channel_browse_pg;
#[path = "tests/channel_default_fill_pg.rs"]
mod channel_default_fill_pg;
#[path = "tests/channel_default_join_pg.rs"]
mod channel_default_join_pg;
#[path = "tests/channel_file_policy_pg.rs"]
mod channel_file_policy_pg;
#[path = "tests/channel_icon_pg.rs"]
mod channel_icon_pg;
#[path = "tests/channel_preview_pg.rs"]
mod channel_preview_pg;
#[path = "tests/channel_read_grant_pg.rs"]
mod channel_read_grant_pg;
#[path = "tests/channel_read_revoke_and_reconfirm_pg.rs"]
mod channel_read_revoke_and_reconfirm_pg;
#[path = "tests/channel_rename_pg.rs"]
mod channel_rename_pg;
#[path = "tests/claim_conformance_pg.rs"]
mod claim_conformance_pg;
#[path = "tests/client_rewire_smoke_pg.rs"]
mod client_rewire_smoke_pg;
#[path = "tests/cloud_box_pg.rs"]
mod cloud_box_pg;
#[path = "tests/cloud_box_runner_pg.rs"]
mod cloud_box_runner_pg;
#[path = "tests/cloud_provisioner_conformance_pg.rs"]
mod cloud_provisioner_conformance_pg;
#[path = "tests/cohosted_agent_conformance_pg.rs"]
mod cohosted_agent_conformance_pg;
#[path = "tests/common/http.rs"]
mod common;
#[path = "tests/connector_owner_conformance_pg.rs"]
mod connector_owner_conformance_pg;
#[path = "tests/cors_allowlist.rs"]
mod cors_allowlist;
#[path = "tests/custom_status_conformance_pg.rs"]
mod custom_status_conformance_pg;
#[path = "tests/daemon_ack_resume_conformance_pg.rs"]
mod daemon_ack_resume_conformance_pg;
#[path = "tests/default_identity_seat_pg.rs"]
mod default_identity_seat_pg;
#[path = "tests/delegated_runs_wait_in_line_pg.rs"]
mod delegated_runs_wait_in_line_pg;
#[path = "tests/dev_access_policy_conformance_pg.rs"]
mod dev_access_policy_conformance_pg;
#[path = "tests/dev_access_routes_conformance_pg.rs"]
mod dev_access_routes_conformance_pg;
#[path = "tests/dev_login_oauth_conformance_pg.rs"]
mod dev_login_oauth_conformance_pg;
#[path = "tests/dev_token_door_budget_audit_conformance_pg.rs"]
mod dev_token_door_budget_audit_conformance_pg;
#[path = "tests/dev_token_door_conformance_pg.rs"]
mod dev_token_door_conformance_pg;
#[path = "tests/dev_token_lifecycle_conformance_pg.rs"]
mod dev_token_lifecycle_conformance_pg;
#[path = "tests/dev_token_restrictions_conformance_pg.rs"]
mod dev_token_restrictions_conformance_pg;
#[path = "tests/device_key_conformance_pg.rs"]
mod device_key_conformance_pg;
#[path = "tests/device_link_conformance_pg.rs"]
mod device_link_conformance_pg;
#[path = "tests/display_attach_conformance_pg.rs"]
mod display_attach_conformance_pg;
#[path = "tests/dm_answers_pg.rs"]
mod dm_answers_pg;
#[path = "tests/dm_answers_team_ai_pg.rs"]
mod dm_answers_team_ai_pg;
#[path = "tests/dm_calls_pg.rs"]
mod dm_calls_pg;
#[path = "tests/dm_closure_backfill_pg.rs"]
mod dm_closure_backfill_pg;
#[path = "tests/dm_closure_conformance_pg.rs"]
mod dm_closure_conformance_pg;
#[path = "tests/dm_leave_conformance_pg.rs"]
mod dm_leave_conformance_pg;
#[path = "tests/dm_leave_copies_pg.rs"]
mod dm_leave_copies_pg;
#[path = "tests/dm_leave_read_paths.rs"]
mod dm_leave_read_paths;
#[path = "tests/dm_listen_pg.rs"]
mod dm_listen_pg;
#[path = "tests/dm_speaker_pg.rs"]
mod dm_speaker_pg;
#[path = "tests/dm_stay_quiet_pg.rs"]
mod dm_stay_quiet_pg;
#[path = "tests/dm_unavailable_lines_pg.rs"]
mod dm_unavailable_lines_pg;
#[path = "tests/dm_unavailable_pg.rs"]
mod dm_unavailable_pg;
#[path = "tests/dm_unavailable_quiet_pg.rs"]
mod dm_unavailable_quiet_pg;
#[path = "tests/doorbell_admin_conformance_pg.rs"]
mod doorbell_admin_conformance_pg;
#[path = "tests/drive_local_same_origin_conformance_pg.rs"]
mod drive_local_same_origin_conformance_pg;
#[path = "tests/ephemeral_typing_conformance_pg.rs"]
mod ephemeral_typing_conformance_pg;
#[path = "tests/ephemeral_typing_touches_no_pg.rs"]
mod ephemeral_typing_touches_no_pg;
#[path = "tests/event_subscription_formats_pg.rs"]
mod event_subscription_formats_pg;
#[path = "tests/event_subscription_ops_pg.rs"]
mod event_subscription_ops_pg;
#[path = "tests/expression_make_pg.rs"]
mod expression_make_pg;
#[path = "tests/expression_self_register_pg.rs"]
mod expression_self_register_pg;
#[path = "tests/expression_set_decision_pg.rs"]
mod expression_set_decision_pg;
#[path = "tests/expression_set_proposal_pg.rs"]
mod expression_set_proposal_pg;
#[path = "tests/expressions_import_pg.rs"]
mod expressions_import_pg;
#[path = "tests/expressions_pg.rs"]
mod expressions_pg;
#[path = "tests/expressions_photo_pg.rs"]
mod expressions_photo_pg;
#[path = "tests/ext1_read_conformance_pg.rs"]
mod ext1_read_conformance_pg;
#[path = "tests/external_host_oauth_mock_pg.rs"]
mod external_host_oauth_mock_pg;
#[path = "tests/external_host_static_mock_pg.rs"]
mod external_host_static_mock_pg;
#[path = "tests/file_collections_pg.rs"]
mod file_collections_pg;
#[path = "tests/file_vault_originals_pg.rs"]
mod file_vault_originals_pg;
#[path = "tests/gateway_mode_conformance_pg.rs"]
mod gateway_mode_conformance_pg;
#[path = "tests/github_app_conformance_pg.rs"]
mod github_app_conformance_pg;
#[path = "tests/github_ingress_conformance_pg.rs"]
mod github_ingress_conformance_pg;
#[path = "tests/grok_like_agent_flow_pg.rs"]
mod grok_like_agent_flow_pg;
#[path = "tests/group_dm_agent_preadmission_pg.rs"]
mod group_dm_agent_preadmission_pg;
#[path = "tests/group_dm_leave_pg.rs"]
mod group_dm_leave_pg;
#[path = "tests/group_dm_memory_legacy_purge_pg.rs"]
mod group_dm_memory_legacy_purge_pg;
#[path = "tests/group_dm_memory_read_paths_pg.rs"]
mod group_dm_memory_read_paths_pg;
#[path = "tests/group_dm_pg.rs"]
mod group_dm_pg;
#[path = "tests/host_online_one_expression_pg.rs"]
mod host_online_one_expression_pg;
#[path = "tests/host_signed_session_conformance_pg.rs"]
mod host_signed_session_conformance_pg;
#[path = "tests/hosted_disconnect_conformance_pg.rs"]
mod hosted_disconnect_conformance_pg;
#[path = "tests/hosted_inplace_grant_conformance_pg.rs"]
mod hosted_inplace_grant_conformance_pg;
#[path = "tests/hosted_seat_request_inbox_pg.rs"]
mod hosted_seat_request_inbox_pg;
#[path = "tests/hosted_seat_request_withdraw_pg.rs"]
mod hosted_seat_request_withdraw_pg;
#[path = "tests/hosted_team_quick_add_pg.rs"]
mod hosted_team_quick_add_pg;
#[path = "tests/hosted_work_request_conformance_pg.rs"]
mod hosted_work_request_conformance_pg;
#[path = "tests/http_smoke_pg.rs"]
mod http_smoke_pg;
#[path = "tests/huddle_conformance_pg.rs"]
mod huddle_conformance_pg;
#[path = "tests/human_control_conformance_pg.rs"]
mod human_control_conformance_pg;
#[path = "tests/human_mcp_conformance_pg.rs"]
mod human_mcp_conformance_pg;
#[path = "tests/inbox_api_conformance_pg.rs"]
mod inbox_api_conformance_pg;
#[path = "tests/installation_status_pg.rs"]
mod installation_status_pg;
#[path = "tests/invite_lifecycle_conformance_pg.rs"]
mod invite_lifecycle_conformance_pg;
#[path = "tests/invite_rules_pg.rs"]
mod invite_rules_pg;
#[path = "tests/join_conformance_pg.rs"]
mod join_conformance_pg;
#[path = "tests/join_page_pg.rs"]
mod join_page_pg;
#[path = "tests/linked_devices_conformance_pg.rs"]
mod linked_devices_conformance_pg;
#[path = "tests/live_activity_pg.rs"]
mod live_activity_pg;
#[path = "tests/local_session_share_conformance_pg.rs"]
mod local_session_share_conformance_pg;
#[path = "tests/login_by_workspace_name_pg.rs"]
mod login_by_workspace_name_pg;
#[path = "tests/login_relay_conformance_pg.rs"]
mod login_relay_conformance_pg;
#[path = "tests/makers_pg.rs"]
mod makers_pg;
#[path = "tests/mark_unread_conformance_pg.rs"]
mod mark_unread_conformance_pg;
#[path = "tests/mem_api_conformance_pg.rs"]
mod mem_api_conformance_pg;
#[path = "tests/mem_browser_conformance_pg.rs"]
mod mem_browser_conformance_pg;
#[path = "tests/mem_item_conformance_pg.rs"]
mod mem_item_conformance_pg;
#[path = "tests/mem_item_search_eval_pg.rs"]
mod mem_item_search_eval_pg;
#[path = "tests/mem_proposal_conformance_pg.rs"]
mod mem_proposal_conformance_pg;
#[path = "tests/mem_proposal_evidence_shared_pg.rs"]
mod mem_proposal_evidence_shared_pg;
#[path = "tests/mem_reset_conformance_pg.rs"]
mod mem_reset_conformance_pg;
#[path = "tests/mem_schema_conformance_pg.rs"]
mod mem_schema_conformance_pg;
#[path = "tests/mem_topic_read_conformance_pg.rs"]
mod mem_topic_read_conformance_pg;
#[path = "tests/member_appearance_pg.rs"]
mod member_appearance_pg;
#[path = "tests/member_avatar_pg.rs"]
mod member_avatar_pg;
#[path = "tests/member_block_notices_pg.rs"]
mod member_block_notices_pg;
#[path = "tests/member_blocks_pg.rs"]
mod member_blocks_pg;
#[path = "tests/member_rooms_read_doors_pg.rs"]
mod member_rooms_read_doors_pg;
#[path = "tests/member_sweep_lock_order_pg.rs"]
mod member_sweep_lock_order_pg;
#[path = "tests/member_write_rate_limit_edge.rs"]
mod member_write_rate_limit_edge;
#[path = "tests/member_write_rate_limit_pg.rs"]
mod member_write_rate_limit_pg;
#[path = "tests/membership_lifecycle_conformance_pg.rs"]
mod membership_lifecycle_conformance_pg;
#[path = "tests/memory_execution_site_scope_pg.rs"]
mod memory_execution_site_scope_pg;
#[path = "tests/memory_operator_switches_pg.rs"]
mod memory_operator_switches_pg;
#[path = "tests/mention_renotify_pg.rs"]
mod mention_renotify_pg;
#[path = "tests/mention_routing_conformance_pg.rs"]
mod mention_routing_conformance_pg;
#[path = "tests/message_ref_origin_pg.rs"]
mod message_ref_origin_pg;
#[path = "tests/message_ref_resolve_contract.rs"]
mod message_ref_resolve_contract;
#[path = "tests/message_ref_resolve_pg.rs"]
mod message_ref_resolve_pg;
#[path = "tests/message_word_filter_pg.rs"]
mod message_word_filter_pg;
#[path = "tests/model_key_ledger_conformance_pg.rs"]
mod model_key_ledger_conformance_pg;
#[path = "tests/model_vault_envelope_pg.rs"]
mod model_vault_envelope_pg;
#[path = "tests/model_vault_reseal_pg.rs"]
mod model_vault_reseal_pg;
#[path = "tests/model_vault_seal_static_guard.rs"]
mod model_vault_seal_static_guard;
#[path = "tests/moderation_cases_pg.rs"]
mod moderation_cases_pg;
#[path = "tests/moderation_desk_pg.rs"]
mod moderation_desk_pg;
#[path = "tests/moderation_reports_pg.rs"]
mod moderation_reports_pg;
#[path = "tests/notification_diagnostics_conformance_pg.rs"]
mod notification_diagnostics_conformance_pg;
#[path = "tests/notification_pref_until_conformance_pg.rs"]
mod notification_pref_until_conformance_pg;
#[path = "tests/notification_prefs_conformance_pg.rs"]
mod notification_prefs_conformance_pg;
#[path = "tests/notification_rules_patch_conformance_pg.rs"]
mod notification_rules_patch_conformance_pg;
#[path = "tests/observation_toggle_conformance_pg.rs"]
mod observation_toggle_conformance_pg;
#[path = "tests/operator_session_writes_pg.rs"]
mod operator_session_writes_pg;
#[path = "tests/password_reset_conformance_pg.rs"]
mod password_reset_conformance_pg;
#[path = "tests/permission_matrix_pg.rs"]
mod permission_matrix_pg;
#[path = "tests/personal_agent_management_pg.rs"]
mod personal_agent_management_pg;
#[path = "tests/personal_direct_pg.rs"]
mod personal_direct_pg;
#[path = "tests/personal_key_conformance_pg.rs"]
mod personal_key_conformance_pg;
#[path = "tests/phone_home_pg.rs"]
mod phone_home_pg;
#[path = "tests/plugin_registry_read_conformance_pg.rs"]
mod plugin_registry_read_conformance_pg;
#[path = "tests/plugin_registry_write_conformance_pg.rs"]
mod plugin_registry_write_conformance_pg;
#[path = "tests/presence_activity_conformance_pg.rs"]
mod presence_activity_conformance_pg;
#[path = "tests/presence_conformance_pg.rs"]
mod presence_conformance_pg;
#[path = "tests/project_connection_pg.rs"]
mod project_connection_pg;
#[path = "tests/project_news_pg.rs"]
mod project_news_pg;
#[path = "tests/project_work_items_pg.rs"]
mod project_work_items_pg;
#[path = "tests/projects_pg.rs"]
mod projects_pg;
#[path = "tests/props_kind_forgery_conformance_pg.rs"]
mod props_kind_forgery_conformance_pg;
#[path = "tests/props_provenance_forgery_conformance_pg.rs"]
mod props_provenance_forgery_conformance_pg;
#[path = "tests/provider_keys_pg.rs"]
mod provider_keys_pg;
#[path = "tests/provider_limits_conformance_pg.rs"]
mod provider_limits_conformance_pg;
#[path = "tests/provider_probe_conformance_pg.rs"]
mod provider_probe_conformance_pg;
#[path = "tests/push_action_token_conformance_pg.rs"]
mod push_action_token_conformance_pg;
#[path = "tests/push_fetch_token_conformance_pg.rs"]
mod push_fetch_token_conformance_pg;
#[path = "tests/push_session_end_conformance_pg.rs"]
mod push_session_end_conformance_pg;
#[path = "tests/reattach_smoke_pg.rs"]
mod reattach_smoke_pg;
#[path = "tests/recent_context_pg.rs"]
mod recent_context_pg;
#[path = "tests/refresh_proof_conformance_pg.rs"]
mod refresh_proof_conformance_pg;
#[path = "tests/reminder_conformance_pg.rs"]
mod reminder_conformance_pg;
#[path = "tests/remote_host_r0_conformance_pg.rs"]
mod remote_host_r0_conformance_pg;
#[path = "tests/requested_apps_conformance_pg.rs"]
mod requested_apps_conformance_pg;
#[path = "tests/requested_apps_input_gate.rs"]
mod requested_apps_input_gate;
#[path = "tests/roster_paused_conformance_pg.rs"]
mod roster_paused_conformance_pg;
#[path = "tests/roster_suspended_admin_view_pg.rs"]
mod roster_suspended_admin_view_pg;
#[path = "tests/run_binding_refine_conformance_pg.rs"]
mod run_binding_refine_conformance_pg;
#[path = "tests/run_terminal_backfill_conformance_pg.rs"]
mod run_terminal_backfill_conformance_pg;
#[path = "tests/scheduled_message_boot_pg.rs"]
mod scheduled_message_boot_pg;
#[path = "tests/scheduled_message_conformance_pg.rs"]
mod scheduled_message_conformance_pg;
#[path = "tests/search_rate_limit_pg.rs"]
mod search_rate_limit_pg;
#[path = "tests/search_scope_conformance_pg.rs"]
mod search_scope_conformance_pg;
#[path = "tests/sec07_auth_approval_pg.rs"]
mod sec07_auth_approval_pg;
#[path = "tests/sec07_channel_management_pg.rs"]
mod sec07_channel_management_pg;
#[path = "tests/sec07_gateway_pg.rs"]
mod sec07_gateway_pg;
#[path = "tests/sec07_roster_channels_join_pg.rs"]
mod sec07_roster_channels_join_pg;
#[path = "tests/self_media_conformance_pg.rs"]
mod self_media_conformance_pg;
#[path = "tests/self_rename_conformance_pg.rs"]
mod self_rename_conformance_pg;
#[path = "tests/send_retry_idempotency_pg.rs"]
mod send_retry_idempotency_pg;
#[path = "tests/session_issue_conformance_pg.rs"]
mod session_issue_conformance_pg;
#[path = "tests/settings_conformance_pg.rs"]
mod settings_conformance_pg;
#[path = "tests/shared_runner_profile_creators_pg.rs"]
mod shared_runner_profile_creators_pg;
#[path = "tests/shared_runner_profiles_pg.rs"]
mod shared_runner_profiles_pg;
#[path = "tests/sidebar_prefs_conformance_pg.rs"]
mod sidebar_prefs_conformance_pg;
#[path = "tests/signal_job_dispatch_pg.rs"]
mod signal_job_dispatch_pg;
#[path = "tests/signal_security_conformance_pg.rs"]
mod signal_security_conformance_pg;
#[path = "tests/status_reaction_doors_pg.rs"]
mod status_reaction_doors_pg;
#[path = "tests/sticker_sets_pg.rs"]
mod sticker_sets_pg;
#[path = "tests/stream_edit_conformance_pg.rs"]
mod stream_edit_conformance_pg;
#[path = "tests/subscription_agent_conformance_pg.rs"]
mod subscription_agent_conformance_pg;
#[path = "tests/subscription_transition_pg.rs"]
mod subscription_transition_pg;
#[path = "tests/t3_smoke_pg.rs"]
mod t3_smoke_pg;
#[path = "tests/team_agent_lifecycle_pg.rs"]
mod team_agent_lifecycle_pg;
#[path = "tests/team_agent_profile_notification_pg.rs"]
mod team_agent_profile_notification_pg;
#[path = "tests/team_ai_alias_conformance_pg.rs"]
mod team_ai_alias_conformance_pg;
#[path = "tests/team_ai_folded_messages_pg.rs"]
mod team_ai_folded_messages_pg;
#[path = "tests/team_ai_invite_conformance_pg.rs"]
mod team_ai_invite_conformance_pg;
#[path = "tests/team_ai_limits_conformance_pg.rs"]
mod team_ai_limits_conformance_pg;
#[path = "tests/team_ai_roles_conformance_pg.rs"]
mod team_ai_roles_conformance_pg;
#[path = "tests/team_ai_task_conformance_pg.rs"]
mod team_ai_task_conformance_pg;
#[path = "tests/team_ai_waits_out_a_429_pg.rs"]
mod team_ai_waits_out_a_429_pg;
#[path = "tests/team_subscription_turns_pg.rs"]
mod team_subscription_turns_pg;
#[path = "tests/thread_follow_conformance_pg.rs"]
mod thread_follow_conformance_pg;
#[path = "tests/thread_read_all_conformance_pg.rs"]
mod thread_read_all_conformance_pg;
#[path = "tests/thread_reply_home_rest_pg.rs"]
mod thread_reply_home_rest_pg;
#[path = "tests/thread_reply_wake_conformance_pg.rs"]
mod thread_reply_wake_conformance_pg;
#[path = "tests/thread_unread_conformance_pg.rs"]
mod thread_unread_conformance_pg;
#[path = "tests/tool_grants_conformance_pg.rs"]
mod tool_grants_conformance_pg;
#[path = "tests/unfurl_conformance_pg.rs"]
mod unfurl_conformance_pg;
#[path = "tests/unstored_answers.rs"]
mod unstored_answers;
#[path = "tests/vault_status_conformance_pg.rs"]
mod vault_status_conformance_pg;
#[path = "tests/viewing_conformance_pg.rs"]
mod viewing_conformance_pg;
#[path = "tests/webhook_admin_conformance_pg.rs"]
mod webhook_admin_conformance_pg;
#[path = "tests/webhook_assignee_person_pg.rs"]
mod webhook_assignee_person_pg;
#[path = "tests/webhook_execution_site_pg.rs"]
mod webhook_execution_site_pg;
#[path = "tests/webhook_inbound_conformance_pg.rs"]
mod webhook_inbound_conformance_pg;
#[path = "tests/webhook_raw_json_conformance_pg.rs"]
mod webhook_raw_json_conformance_pg;
#[path = "tests/webhook_signal_limits_pg.rs"]
mod webhook_signal_limits_pg;
#[path = "tests/welcome_kickoff_conformance_pg.rs"]
mod welcome_kickoff_conformance_pg;
#[path = "tests/work_board_conformance_pg.rs"]
mod work_board_conformance_pg;
#[path = "tests/work_control_spawn_conformance_pg.rs"]
mod work_control_spawn_conformance_pg;
#[path = "tests/work_instruction_conformance_pg.rs"]
mod work_instruction_conformance_pg;
#[path = "tests/work_item_event_pg.rs"]
mod work_item_event_pg;
#[path = "tests/work_item_from_run_pg.rs"]
mod work_item_from_run_pg;
#[path = "tests/work_item_gates.rs"]
mod work_item_gates;
#[path = "tests/work_item_handoff_pg.rs"]
mod work_item_handoff_pg;
#[path = "tests/work_item_link_pg.rs"]
mod work_item_link_pg;
#[path = "tests/work_item_participant_pg.rs"]
mod work_item_participant_pg;
#[path = "tests/work_item_pg.rs"]
mod work_item_pg;
#[path = "tests/work_item_report_pg.rs"]
mod work_item_report_pg;
#[path = "tests/work_item_steps_pg.rs"]
mod work_item_steps_pg;
#[path = "tests/work_item_take_pg.rs"]
mod work_item_take_pg;
#[path = "tests/work_kill_conformance_pg.rs"]
mod work_kill_conformance_pg;
#[path = "tests/work_session_share_conformance_pg.rs"]
mod work_session_share_conformance_pg;
#[path = "tests/work_spawn_conformance_pg.rs"]
mod work_spawn_conformance_pg;
#[path = "tests/workspace_agent_memory_default_pg.rs"]
mod workspace_agent_memory_default_pg;
#[path = "tests/workspace_avatar_pg.rs"]
mod workspace_avatar_pg;
#[path = "tests/workspace_membership_pg.rs"]
mod workspace_membership_pg;
#[path = "tests/workspace_rename_conformance_pg.rs"]
mod workspace_rename_conformance_pg;
#[path = "tests/workspace_settings_conformance_pg.rs"]
mod workspace_settings_conformance_pg;
#[path = "tests/workspace_team_keys_pg.rs"]
mod workspace_team_keys_pg;
