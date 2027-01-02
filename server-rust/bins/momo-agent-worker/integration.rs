// 각 시험 모듈은 자체 도우미를 불러온다.
#![allow(clippy::duplicate_mod)]

#[path = "tests/a2a_conformance_pg.rs"]
mod a2a_conformance_pg;
#[path = "tests/agent_job_claim_pg.rs"]
mod agent_job_claim_pg;
#[path = "tests/agent_job_fence_pg.rs"]
mod agent_job_fence_pg;
#[path = "tests/agent_picture_static_guards.rs"]
mod agent_picture_static_guards;
#[path = "tests/agent_pin_conformance_pg.rs"]
mod agent_pin_conformance_pg;
#[path = "tests/agent_worker_conformance_pg.rs"]
mod agent_worker_conformance_pg;
#[path = "tests/anthropic_adapter_conformance_pg.rs"]
mod anthropic_adapter_conformance_pg;
#[path = "tests/approval_resume_context_pg.rs"]
mod approval_resume_context_pg;
#[path = "tests/boot_origin_warning.rs"]
mod boot_origin_warning;
#[path = "tests/claude_today_conformance_pg.rs"]
mod claude_today_conformance_pg;
#[path = "tests/cohosted_hermes_tool_passthrough_pg.rs"]
mod cohosted_hermes_tool_passthrough_pg;
#[path = "tests/cometto_scripted_conformance_pg.rs"]
mod cometto_scripted_conformance_pg;
#[path = "tests/completion_report_conformance.rs"]
mod completion_report_conformance;
#[path = "tests/default_ai_conformance_pg.rs"]
mod default_ai_conformance_pg;
#[path = "tests/github_gate_pg.rs"]
mod github_gate_pg;
#[path = "tests/group_dm_memory_exclusion_pg.rs"]
mod group_dm_memory_exclusion_pg;
#[path = "tests/helper_read_scope_revocation_pg.rs"]
mod helper_read_scope_revocation_pg;
#[path = "tests/hermes_door_pg.rs"]
mod hermes_door_pg;
#[path = "tests/hosted_door_pg.rs"]
mod hosted_door_pg;
#[path = "tests/key_relay_pg.rs"]
mod key_relay_pg;
#[path = "tests/listen_bodies.rs"]
mod listen_bodies;
#[path = "tests/live_key_failover_pg.rs"]
mod live_key_failover_pg;
#[path = "tests/memory_consent_pg.rs"]
mod memory_consent_pg;
#[path = "tests/memory_consolidate_conformance_pg.rs"]
mod memory_consolidate_conformance_pg;
#[path = "tests/memory_digest_audience_floor_pg.rs"]
mod memory_digest_audience_floor_pg;
#[path = "tests/memory_embed_conformance_pg.rs"]
mod memory_embed_conformance_pg;
#[path = "tests/memory_eval_items_pg.rs"]
mod memory_eval_items_pg;
#[path = "tests/memory_items_conformance_pg.rs"]
mod memory_items_conformance_pg;
#[path = "tests/memory_operator_switches_pg.rs"]
mod memory_operator_switches_pg;
#[path = "tests/memory_read_tools_gate_pg.rs"]
mod memory_read_tools_gate_pg;
#[path = "tests/memory_regen_event_conformance_pg.rs"]
mod memory_regen_event_conformance_pg;
#[path = "tests/memory_run_read_scope_pg.rs"]
mod memory_run_read_scope_pg;
#[path = "tests/memory_run_stats_pg.rs"]
mod memory_run_stats_pg;
#[path = "tests/memory_serving_conformance_pg.rs"]
mod memory_serving_conformance_pg;
#[path = "tests/memory_summary_conformance_pg.rs"]
mod memory_summary_conformance_pg;
#[path = "tests/memory_team_memory_grant_serving_pg.rs"]
mod memory_team_memory_grant_serving_pg;
#[path = "tests/memory_topics_conformance_pg.rs"]
mod memory_topics_conformance_pg;
#[path = "tests/model_entitlement_parity_pg.rs"]
mod model_entitlement_parity_pg;
#[path = "tests/model_key_candidates_pg.rs"]
mod model_key_candidates_pg;
#[path = "tests/oauth_provider_conformance_pg.rs"]
mod oauth_provider_conformance_pg;
#[path = "tests/personal_credential_isolation.rs"]
mod personal_credential_isolation;
#[path = "tests/personal_key_conformance_pg.rs"]
mod personal_key_conformance_pg;
#[path = "tests/provider_body_cap.rs"]
mod provider_body_cap;
#[path = "tests/responses_adapter_conformance_pg.rs"]
mod responses_adapter_conformance_pg;
#[path = "tests/result_tx_again_pg.rs"]
mod result_tx_again_pg;
#[path = "tests/result_tx_ends_the_job.rs"]
mod result_tx_ends_the_job;
#[path = "tests/self_media_context_pg.rs"]
mod self_media_context_pg;
#[path = "tests/signal_worker_conformance_pg.rs"]
mod signal_worker_conformance_pg;
#[path = "tests/stream_fence_pg.rs"]
mod stream_fence_pg;
#[path = "tests/stream_message_conformance_pg.rs"]
mod stream_message_conformance_pg;
#[path = "tests/team_agent_lifecycle_worker_pg.rs"]
mod team_agent_lifecycle_worker_pg;
#[path = "tests/team_ai_conformance_pg.rs"]
mod team_ai_conformance_pg;
#[path = "tests/team_ai_conversation_pg.rs"]
mod team_ai_conversation_pg;
#[path = "tests/team_ai_delegation_candidates_pg.rs"]
mod team_ai_delegation_candidates_pg;
#[path = "tests/team_ai_files_conformance_pg.rs"]
mod team_ai_files_conformance_pg;
#[path = "tests/team_ai_hermes_conformance_pg.rs"]
mod team_ai_hermes_conformance_pg;
#[path = "tests/team_ai_hermes_exec_conformance_pg.rs"]
mod team_ai_hermes_exec_conformance_pg;
#[path = "tests/team_ai_invite_conformance_pg.rs"]
mod team_ai_invite_conformance_pg;
#[path = "tests/team_ai_limits_conformance_pg.rs"]
mod team_ai_limits_conformance_pg;
#[path = "tests/team_ai_roles_conformance_pg.rs"]
mod team_ai_roles_conformance_pg;
#[path = "tests/team_ai_task_conformance_pg.rs"]
mod team_ai_task_conformance_pg;
#[path = "tests/team_ai_tools_conformance_pg.rs"]
mod team_ai_tools_conformance_pg;
#[path = "tests/tool_once_pg.rs"]
mod tool_once_pg;
#[path = "tests/turn_concurrency_pg.rs"]
mod turn_concurrency_pg;
#[path = "tests/worker_read_tier_pg.rs"]
mod worker_read_tier_pg;
#[path = "tests/worker_seats_pg.rs"]
mod worker_seats_pg;
#[path = "tests/workspace_team_keys_worker_pg.rs"]
mod workspace_team_keys_worker_pg;
