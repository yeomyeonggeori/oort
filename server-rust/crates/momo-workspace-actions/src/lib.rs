//! The workspace-action proposal core, shared by the hosted (Agent Port) lane and
//! the team AI's worker lane. See the module docs of each file.

pub mod action_resolve;
pub mod card_suggest;
pub mod hosted_expression;
pub mod kometto_persona;
pub mod kometto_scripted;
pub mod messenger_map;
pub mod profile_avatar;
pub mod team_ai;
pub mod team_ai_attachments;
pub mod team_ai_hermes;
pub mod team_ai_hermes_exec;
pub mod team_ai_hermes_request;
pub mod team_ai_limits;
pub mod team_ai_roles;
pub mod team_ai_set;
pub mod team_ai_tools;
