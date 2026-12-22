//! Shared-runner personal profile policy and tenant-scoped persistence
//! (#7791 · ADR-0228 D2 · 로8 · ADR-0229 R73).
//!
//! A designated active non-guest human creates at most one personal profile on
//! the shared runner. That profile:
//! * binds `(display_name, instructions, owner_human_id, allowed_model)` to a
//!   first-class `member (kind = 'agent')` row with `classification = 'personal'`
//!   and `execution_place = shared_runner`;
//! * rejects any model outside the shared runner's provided model list (further
//!   narrowed by `workspace.settings.allowed_agent_models` when configured);
//! * forbids arbitrary code execution, custom/built-in tool execution, and
//!   personal app volume / connector access (all 0);
//! * defaults to owner-only invocation via [`crate::teammate_call::server`].

use chrono::{DateTime, Utc};
use momo_db::DbError;
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// `agent.config->>'execution_mode'` marker for a shared-runner personal profile.
pub const SHARED_RUNNER_EXECUTION_MODE: &str = "shared_runner";

/// Non-routable placeholder `agent.base_url` stored on a shared-runner personal
/// profile; model execution always routes through the server's validated link.
pub const SHARED_RUNNER_PLACEHOLDER_BASE_URL: &str = "https://shared-runner.invalid/v1";

/// Environment variable naming the optional comma-separated model allow-list
/// offered by the shared runner (#7791 · ADR-0228 D2 · 로8). Shared between
/// `momo-server` and `momo-agent-worker` so save, mention, and queued-job
/// execution apply the exact same runner list.
pub const SHARED_RUNNER_ALLOWED_MODELS_ENV: &str = "MOMO_SHARED_RUNNER_ALLOWED_MODELS";

/// Parse `MOMO_SHARED_RUNNER_ALLOWED_MODELS` into trimmed, unique model IDs.
pub fn parse_shared_runner_allowed_models(raw: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    let Some(raw) = raw else {
        return out;
    };
    for part in raw.split(',') {
        let model = part.trim();
        if !model.is_empty() && !out.iter().any(|existing: &String| existing == model) {
            out.push(model.to_string());
        }
    }
    out
}

/// Models offered by the shared runner itself.
///
/// When `configured` is non-empty (operator-declared via
/// `MOMO_SHARED_RUNNER_ALLOWED_MODELS`), only those trimmed non-empty exact IDs
/// are offered. Otherwise falls back to the measured provider catalog
/// ([`crate::effort::provider_catalog_models`]) — never arbitrary strings or
/// unmeasured gateway handles.
pub fn shared_runner_provided_models(configured: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |raw: &str| {
        let model = raw.trim();
        if !model.is_empty() && !out.iter().any(|existing: &String| existing == model) {
            out.push(model.to_string());
        }
    };
    if !configured.is_empty() {
        for entry in configured {
            push(entry);
        }
        return out;
    }
    for model in crate::effort::provider_catalog_models() {
        push(model);
    }
    out
}

/// Effective allowed models for a shared-runner personal profile in a workspace.
///
/// Always a subset of [`shared_runner_provided_models`]. If the workspace
/// explicitly sets `allowed_agent_models` / `allowedAgentModels`, the result is
/// the intersection with the runner's provided list (fail-closed on empty or
/// malformed workspace settings).
pub fn shared_runner_allowed_models(
    configured_runner_models: &[String],
    workspace_settings: &Value,
) -> Vec<String> {
    let provided = shared_runner_provided_models(configured_runner_models);
    let configured = workspace_settings
        .get("allowed_agent_models")
        .or_else(|| workspace_settings.get("allowedAgentModels"));
    match configured {
        None => provided,
        Some(value) => {
            let ws_allowed: Vec<&str> = value
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .collect()
                })
                .unwrap_or_default();
            provided
                .into_iter()
                .filter(|model| ws_allowed.contains(&model.as_str()))
                .collect()
        }
    }
}

/// Exact-case check against [`shared_runner_allowed_models`].
pub fn shared_runner_model_is_allowed(
    model: &str,
    configured_runner_models: &[String],
    workspace_settings: &Value,
) -> bool {
    let trimmed = model.trim();
    !trimmed.is_empty()
        && shared_runner_allowed_models(configured_runner_models, workspace_settings)
            .iter()
            .any(|allowed| allowed == trimmed)
}

/// ADR-0228 D2 · 로8: shared-runner personal profiles permit zero arbitrary
/// code execution and zero tool invocations.
pub const fn shared_runner_tool_allowed(_tool_name: &str) -> bool {
    false
}

/// ADR-0228 D2 · 로8: shared-runner personal profiles permit zero personal app
/// volume / connector access.
pub const fn shared_runner_allows_personal_app_volume() -> bool {
    false
}

/// Persisted `shared_runner_profile` ownership link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedRunnerProfileRecord {
    pub workspace_id: Uuid,
    pub owner_member_id: Uuid,
    pub agent_member_id: Uuid,
    pub created_by_member_id: Uuid,
    pub idempotency_key: Option<String>,
    pub created_at_ms: i64,
}

fn decode_record(row: &sqlx::postgres::PgRow) -> Result<SharedRunnerProfileRecord, DbError> {
    let created_at: DateTime<Utc> = row.try_get("created_at")?;
    Ok(SharedRunnerProfileRecord {
        workspace_id: row.try_get("workspace_id")?,
        owner_member_id: row.try_get("owner_member_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        created_by_member_id: row.try_get("created_by_member_id")?,
        idempotency_key: row.try_get("idempotency_key")?,
        created_at_ms: created_at.timestamp_millis(),
    })
}

/// Returns `true` when `agent_member_id` is registered in `shared_runner_profile`.
pub async fn is_shared_runner_profile_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 FROM shared_runner_profile \
             WHERE workspace_id = $1 AND agent_member_id = $2 \
         )",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// If `agent_member_id` is registered in `shared_runner_profile`, returns the
/// workspace's current `workspace.settings` JSON value so callers (mention/work
/// enqueue and worker execution) evaluate [`shared_runner_allowed_models`] on
/// the exact same basis as profile save/list. Returns `Ok(None)` for ordinary
/// (non-shared-runner) agents.
pub async fn load_shared_runner_workspace_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<Value>, DbError> {
    sqlx::query_scalar(
        "SELECT w.settings \
           FROM shared_runner_profile srp \
           JOIN workspace w ON w.id = srp.workspace_id \
          WHERE srp.workspace_id = $1 AND srp.agent_member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// Look up a member's shared-runner personal profile in `workspace_id`.
pub async fn load_shared_runner_profile_by_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
) -> Result<Option<SharedRunnerProfileRecord>, DbError> {
    let row = sqlx::query(
        "SELECT workspace_id, owner_member_id, agent_member_id, \
                created_by_member_id, idempotency_key, created_at \
           FROM shared_runner_profile \
          WHERE workspace_id = $1 AND owner_member_id = $2",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode_record).transpose()
}

/// Look up a shared-runner personal profile by its agent member id.
pub async fn load_shared_runner_profile_by_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<SharedRunnerProfileRecord>, DbError> {
    let row = sqlx::query(
        "SELECT workspace_id, owner_member_id, agent_member_id, \
                created_by_member_id, idempotency_key, created_at \
           FROM shared_runner_profile \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode_record).transpose()
}

/// Persist the `(workspace_id, owner_member_id) -> agent_member_id` ownership
/// row inside the creation transaction (`created_by_member_id = owner_member_id`).
pub async fn insert_shared_runner_profile_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
    agent_member_id: Uuid,
    idempotency_key: Option<&str>,
) -> Result<SharedRunnerProfileRecord, DbError> {
    let row = sqlx::query(
        "INSERT INTO shared_runner_profile \
           (workspace_id, owner_member_id, agent_member_id, created_by_member_id, idempotency_key) \
         VALUES ($1, $2, $3, $2, $4) \
         RETURNING workspace_id, owner_member_id, agent_member_id, \
                   created_by_member_id, idempotency_key, created_at",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .bind(agent_member_id)
    .bind(idempotency_key)
    .fetch_one(&mut *conn)
    .await?;
    decode_record(&row)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn allowed_models_defaults_to_measured_catalog_and_intersects_workspace_settings() {
        let default_allowed = shared_runner_allowed_models(&[], &json!({}));
        assert!(default_allowed.contains(&"gpt-5.6-luna".to_string()));
        assert!(!default_allowed.contains(&"hermes-agent".to_string()));
        assert!(shared_runner_model_is_allowed(
            "gpt-5.6-luna",
            &[],
            &json!({})
        ));
        assert!(!shared_runner_model_is_allowed(
            "unlisted-model",
            &[],
            &json!({})
        ));
        assert!(!shared_runner_model_is_allowed(
            "hermes-agent",
            &[],
            &json!({})
        ));

        // Explicit workspace allow-list narrows to intersection; unlisted runner models stay rejected.
        let narrowed = shared_runner_allowed_models(
            &[],
            &json!({"allowed_agent_models": ["gpt-5.6-luna", "not-on-runner"]}),
        );
        assert_eq!(narrowed, vec!["gpt-5.6-luna".to_string()]);
        assert!(!shared_runner_model_is_allowed(
            "not-on-runner",
            &[],
            &json!({"allowed_agent_models": ["gpt-5.6-luna", "not-on-runner"]})
        ));

        // Explicit empty workspace list fails closed.
        assert!(shared_runner_allowed_models(&[], &json!({"allowed_agent_models": []})).is_empty());

        // Custom runner list overrides default catalog.
        let custom = vec!["gpt-5.6-sol".to_string(), "gpt-5.6-luna".to_string()];
        assert!(shared_runner_model_is_allowed(
            "gpt-5.6-sol",
            &custom,
            &json!({})
        ));
        assert!(!shared_runner_model_is_allowed(
            "gpt-5.4",
            &custom,
            &json!({})
        ));
    }

    #[test]
    fn shared_runner_forbids_arbitrary_code_tools_and_personal_app_volumes() {
        for tool in [
            crate::tools::WORK_SESSION_SPAWN,
            crate::tools::WORK_SESSION_END,
            crate::tools::CARD_SUGGEST,
            crate::tools::MEMORY_SEARCH,
            "personal_app_fetch",
            "exec_code",
            "shell",
        ] {
            assert!(!shared_runner_tool_allowed(tool));
        }
        assert!(!shared_runner_allows_personal_app_volume());
    }
}
