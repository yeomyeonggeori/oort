//! The workspace-action proposal core, shared by the hosted (Agent Port) lane and
//! the team AI's worker lane. See the module docs of each file.

/// The app download page is the same for every installation (ADR-0243 D8).
pub const APP_DOWNLOAD_URL: &str = "https://app.oor7.com/";

pub mod action_resolve;
pub mod card_suggest;
pub mod closed_card;
pub mod cometto_persona;
pub mod cometto_scripted;
pub mod hosted_expression;
pub mod messenger_map;
pub mod messenger_map_switches;
pub mod messenger_map_tools;
pub mod model_name;
pub mod profile_avatar;
pub mod team_ai;
pub mod team_ai_attachments;
pub mod team_ai_conversation;
pub mod team_ai_hermes;
pub mod team_ai_hermes_exec;
pub mod team_ai_hermes_request;
pub mod team_ai_limits;
pub mod team_ai_listen;
pub mod team_ai_quiet;
pub mod team_ai_request;
pub mod team_ai_roles;
pub mod team_ai_set;
pub mod team_ai_tools;
