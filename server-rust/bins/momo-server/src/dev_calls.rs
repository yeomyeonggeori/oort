//! ADR-0216 D25. Diagnostics only, after the verdict. The separate per-connection
//! hourly budget, transaction and timeout follow ADR-0200 amendment 4 A4–A5.

use std::time::Duration;

use momo_auth::dev_token::{dev_role_allows_scope, DevIdentity, DEV_ROUTE_TABLE};
use momo_db::{dev_calls, with_tenant_tx};
use uuid::Uuid;

use crate::AppState;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CallResult {
    Success,
    ScopeDenied,
    ScopeCapped,
    RoleDenied,
    RateLimited,
}

impl CallResult {
    fn code(self) -> &'static str {
        match self {
            Self::Success => "success",
            Self::ScopeDenied => "scope_denied",
            Self::ScopeCapped => "scope_capped",
            Self::RoleDenied => "role_denied",
            Self::RateLimited => "rate_limited",
        }
    }

    /// Only after the door or MCP view rejected this known scope. Keep the
    /// distinction the wire hides (both missing grant and guest ceiling are 403).
    pub(crate) fn denied(identity: &DevIdentity, scope: &str) -> Self {
        if !identity.has_scope(scope) {
            Self::ScopeDenied
        } else if !dev_role_allows_scope(&identity.role, scope) {
            Self::RoleDenied
        } else {
            Self::ScopeCapped
        }
    }
}

/// Use only the registered method and template, never the URI or query string.
pub(crate) async fn route(
    state: &AppState,
    workspace: Uuid,
    credential: Uuid,
    method: &str,
    template: &str,
    result: CallResult,
) {
    if let Some(row) = DEV_ROUTE_TABLE
        .iter()
        .find(|r| r.method == method && r.template == template)
    {
        let name = format!("{} {}", row.method, row.template);
        record(state, workspace, credential, &name, result).await;
    }
}

pub(crate) async fn tool(
    state: &AppState,
    identity: &DevIdentity,
    tool: &'static momo_mcp::ToolDescriptor,
    result: CallResult,
) {
    record(
        state,
        identity.workspace_id,
        crate::dev_access::connection_id(identity),
        tool.name,
        result,
    )
    .await;
}

async fn record(
    state: &AppState,
    workspace: Uuid,
    credential: Uuid,
    name: &str,
    result: CallResult,
) {
    if !state.dev_call_budget.admit(credential).allowed {
        return;
    }
    let name = name.to_owned();
    let write = with_tenant_tx(&state.pool, workspace, move |conn| {
        Box::pin(async move {
            dev_calls::append_in_tx(conn, workspace, credential, &name, result.code()).await
        })
    });
    if !matches!(
        tokio::time::timeout(Duration::from_secs(2), write).await,
        Ok(Ok(()))
    ) {
        tracing::warn!("developer call diagnostic unavailable");
    }
}
