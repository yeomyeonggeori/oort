//! What the installation's team keys offer an agent that answers on them (#8099, ADR-0135 증보 2027-01-02 KR10).
//!
//! A workspace that has narrowed nothing may have any model its team's keys have. The names come from the companies' own
//! lists, so a new model can be picked the day a list has it. [`crate::mention::allowed_agent_models`] is where they are
//! added, for a write and for a run alike.

use std::sync::Arc;

use momo_db::{sqlx, DbError, PgConnection};

/// SQL over `agent a`: does it answer on the team's keys? One that is hosted, a device's, on a person's own key or pinned
/// has its address elsewhere. (For a workspace that brought its own team keys the function below names nothing: the worker
/// may not look at those itself.)
pub(crate) const ANSWERS_ON_TEAM_KEYS_SQL: &str = "(a.subscription_harness IS NULL AND NOT a.uses_owner_key \
    AND a.config->>'execution_mode' IS DISTINCT FROM 'hosted_dial_in' \
    AND NOT EXISTS (SELECT FROM hosted_agent_connection tkh \
                     WHERE tkh.workspace_id = a.workspace_id AND tkh.agent_member_id = a.member_id) \
    AND NOT EXISTS (SELECT FROM agent_provider_pin tkp \
                     WHERE tkp.workspace_id = a.workspace_id AND tkp.agent_member_id = a.member_id))";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TeamKeyModels {
    /// On the whole list of a key that is used now.
    pub(crate) listed: Vec<String>,
    /// Seen on one before. Nobody picks them any more; who has picked one keeps it.
    pub(crate) gone: Vec<String>,
}

impl TeamKeyModels {
    pub(crate) fn had(&self, model: &str) -> bool {
        self.gone.iter().any(|name| name == model)
    }
}

pub(crate) async fn load_team_key_models_in_tx(
    conn: &mut PgConnection,
) -> Result<Arc<TeamKeyModels>, DbError> {
    let rows: Vec<(String, bool)> =
        sqlx::query_as("SELECT model, listed FROM public.team_key_models()")
            .fetch_all(conn)
            .await?;
    let (listed, gone): (Vec<_>, Vec<_>) = rows.into_iter().partition(|(_, listed)| *listed);
    let names = |rows: Vec<(String, bool)>| rows.into_iter().map(|(name, _)| name).collect();
    Ok(Arc::new(TeamKeyModels {
        listed: names(listed),
        gone: names(gone),
    }))
}
