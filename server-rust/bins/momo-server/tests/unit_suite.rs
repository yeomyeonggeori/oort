//! #6355 — Bundled non-database integration tests for `momo-server`.
//!
//! Each submodule is an independent test suite with no external `--test` / path
//! coupling (security pack, quarantine, `claims.yaml`, scripts, workflows, or
//! doc file paths) and no conflicting process-global state. Grouping them under
//! one integration test binary cuts per-change link work and target disk usage
//! while keeping every test function's name, attributes, and body unchanged.

#[path = "unit_suite/agent_port_events_gates.rs"]
mod agent_port_events_gates;
#[path = "unit_suite/agent_port_transport.rs"]
mod agent_port_transport;
#[path = "unit_suite/agent_read_origin_gates.rs"]
mod agent_read_origin_gates;
#[path = "unit_suite/agent_team_memory_grant_gates.rs"]
mod agent_team_memory_grant_gates;
#[path = "unit_suite/ai_hub_read_contract.rs"]
mod ai_hub_read_contract;
#[path = "unit_suite/app_catalog_contract.rs"]
mod app_catalog_contract;
#[path = "unit_suite/app_runtimes_gates.rs"]
mod app_runtimes_gates;
#[path = "unit_suite/attachment_media_gates.rs"]
mod attachment_media_gates;
#[path = "unit_suite/attachment_media_image_contract.rs"]
mod attachment_media_image_contract;
#[path = "unit_suite/channel_archive_gates.rs"]
mod channel_archive_gates;
#[path = "unit_suite/channel_icon_contract.rs"]
mod channel_icon_contract;
#[path = "unit_suite/channel_read_grant_gates.rs"]
mod channel_read_grant_gates;
#[path = "unit_suite/dev_access_policy_gates.rs"]
mod dev_access_policy_gates;
#[path = "unit_suite/dm_closure_gates.rs"]
mod dm_closure_gates;
#[path = "unit_suite/dm_leave_gates.rs"]
mod dm_leave_gates;
#[path = "unit_suite/drive_upload_edge.rs"]
mod drive_upload_edge;
#[path = "unit_suite/event_subscription_formats_gates.rs"]
mod event_subscription_formats_gates;
#[path = "unit_suite/file_collections_gates.rs"]
mod file_collections_gates;
#[path = "unit_suite/installation_status_gates.rs"]
mod installation_status_gates;
#[path = "unit_suite/file_vault_originals_gates.rs"]
mod file_vault_originals_gates;
#[path = "unit_suite/permission_matrix_contract.rs"]
mod permission_matrix_contract;
#[path = "unit_suite/presence_activity_gates.rs"]
mod presence_activity_gates;
#[path = "unit_suite/requested_apps_static_guards.rs"]
mod requested_apps_static_guards;
#[path = "unit_suite/scheduled_message_static_guards.rs"]
mod scheduled_message_static_guards;
#[path = "unit_suite/status_reaction_writers.rs"]
mod status_reaction_writers;
#[path = "unit_suite/vault_status_contract.rs"]
mod vault_status_contract;
#[path = "unit_suite/work_board_contract.rs"]
mod work_board_contract;
#[path = "unit_suite/work_session_share_contract.rs"]
mod work_session_share_contract;
