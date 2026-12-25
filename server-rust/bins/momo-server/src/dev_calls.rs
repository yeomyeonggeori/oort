//! ADR-0216 D25. Diagnostics only, after the verdict. The separate per-connection
//! hourly budget, transaction and timeout follow ADR-0200 amendment 4 A4–A5.

use std::time::Duration;

use momo_auth::dev_token::{dev_role_allows_scope, DevIdentity, DEV_ROUTE_TABLE};
use momo_db::{dev_calls, with_tenant_tx};
use uuid::Uuid;

use crate::AppState;

/// Never recorded: what this scope opens — leaving progress on a work item, taking one and handing it on (L20 ~
/// L22 and their five tools). An admin reads a connection's recent calls down the ladder, and when — or how
/// often — a person's tool was at work is that person's alone (ADR-0222 증보 K5 · ADR-0236 D8 「시각」). The
/// table's own list of names (migrations 266 and 334) refuses them too.
fn is_recorded(scope: &str) -> bool {
    scope != momo_auth::SCOPE_DEV_WORK_REPORT
}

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
        .filter(|r| is_recorded(r.scope))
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
    if !is_recorded(tool.required_scope) {
        return;
    }
    record(
        state,
        identity.workspace_id,
        crate::dev_access::connection_id(identity),
        tool.name,
        result,
    )
    .await;
}

const DIAGNOSTIC_WRITE_TIMEOUT: Duration = Duration::from_secs(2);

async fn finish_diagnostic_write<F, E>(write: F) -> bool
where
    F: std::future::Future<Output = Result<(), E>>,
{
    if matches!(
        tokio::time::timeout(DIAGNOSTIC_WRITE_TIMEOUT, write).await,
        Ok(Ok(()))
    ) {
        true
    } else {
        tracing::warn!("developer call diagnostic unavailable");
        false
    }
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
    let _ = finish_diagnostic_write(write).await;
}

#[cfg(test)]
mod tests {
    use momo_auth::dev_token::{
        DevForm, SCOPE_DEV_IDENTITY, SCOPE_DEV_MESSAGES_WRITE, SCOPE_DEV_SEARCH,
    };

    use super::*;

    /// ADR-0222 증보 K5 · ADR-0236 D8 「시각」: the rows and the tools that report, take and hand on work, and
    /// nothing else.
    #[test]
    fn when_a_tool_was_at_work_is_never_recorded() {
        let rows: Vec<&str> = DEV_ROUTE_TABLE
            .iter()
            .filter(|row| !is_recorded(row.scope))
            .map(|row| row.template)
            .collect();
        let of_items = "/v1/workspaces/{ws}/work-items";
        assert_eq!(
            rows,
            [
                format!("{of_items}/{{number}}/report"),
                format!("{of_items}/take"),
                format!("{of_items}/{{number}}/hand-off")
            ]
        );
        let tools: Vec<&str> = momo_mcp::human::HUMAN_TOOL_CATALOG
            .iter()
            .filter(|tool| !is_recorded(tool.required_scope))
            .map(|tool| tool.name)
            .collect();
        assert_eq!(
            tools,
            [
                "oort_me_work_start",
                "oort_me_work_report",
                "oort_me_work_link",
                "oort_me_work_take",
                "oort_me_work_hand_off"
            ]
        );
    }

    /// The table refuses a name it does not list, and a refused record is one warning in the log: the call itself is
    /// answered. The work routes and tools came after 266 and no record of theirs was ever kept (#7453). So what the
    /// code records and what the newest list takes are the same names.
    #[test]
    fn the_table_takes_exactly_the_names_that_are_recorded() {
        let list =
            include_str!("../../../../server/Migrations/334_dev_credential_call_work_names.sql");
        let (_, list) = list.split_once("CHECK (name IN (").expect("the list");
        let (list, _) = list.split_once("));").expect("its end");
        let mut taken: Vec<&str> = list
            .split(',')
            .map(|name| name.trim().trim_matches('\''))
            .collect();
        taken.sort_unstable();

        let routes = DEV_ROUTE_TABLE
            .iter()
            .filter(|row| is_recorded(row.scope))
            .map(|row| format!("{} {}", row.method, row.template));
        let tools = momo_mcp::human::HUMAN_TOOL_CATALOG
            .iter()
            .filter(|tool| is_recorded(tool.required_scope))
            .map(|tool| tool.name.to_owned());
        let mut recorded: Vec<String> = routes.chain(tools).collect();
        recorded.sort_unstable();

        assert_eq!(taken, recorded, "a new migration takes over the list");
    }

    fn sample_identity(role: &str, scopes: &[&str]) -> DevIdentity {
        DevIdentity {
            token_id: Uuid::from_u128(1),
            member_id: Uuid::from_u128(2),
            workspace_id: Uuid::from_u128(3),
            form: DevForm::Card,
            scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
            channel_ids: None,
            project_id: None,
            role: role.to_owned(),
            session_id: None,
            label: "card".to_owned(),
            tool: None,
            client: None,
            device_name: None,
            created_at_ms: 0,
            expires_at_ms: 1,
            last_used_at_ms: None,
            lineage_expires_at_ms: None,
        }
    }

    #[tokio::test]
    async fn diagnostic_write_swallows_db_errors_and_times_out_at_two_seconds() {
        assert_eq!(DIAGNOSTIC_WRITE_TIMEOUT, Duration::from_secs(2));
        assert!(finish_diagnostic_write(async { Ok::<(), &str>(()) }).await);
        assert!(!finish_diagnostic_write(async { Err::<(), &str>("db unavailable") }).await);

        let started = std::time::Instant::now();
        assert!(!finish_diagnostic_write(std::future::pending::<Result<(), &str>>()).await);
        let elapsed = started.elapsed();
        assert!(
            elapsed >= DIAGNOSTIC_WRITE_TIMEOUT && elapsed < Duration::from_secs(4),
            "expected 2s diagnostic timeout, took {elapsed:?}"
        );
    }

    #[test]
    fn call_result_denied_distinguishes_missing_scope_role_ceiling_and_workspace_cap() {
        let missing = sample_identity("member", &[SCOPE_DEV_IDENTITY]);
        assert_eq!(
            CallResult::denied(&missing, SCOPE_DEV_SEARCH),
            CallResult::ScopeDenied
        );
        let guest = sample_identity("guest", &[SCOPE_DEV_IDENTITY, SCOPE_DEV_SEARCH]);
        assert_eq!(
            CallResult::denied(&guest, SCOPE_DEV_SEARCH),
            CallResult::RoleDenied
        );
        let capped = sample_identity("member", &[SCOPE_DEV_IDENTITY, SCOPE_DEV_MESSAGES_WRITE]);
        assert_eq!(
            CallResult::denied(&capped, SCOPE_DEV_MESSAGES_WRITE),
            CallResult::ScopeCapped
        );
        assert_eq!(CallResult::Success.code(), "success");
        assert_eq!(CallResult::ScopeDenied.code(), "scope_denied");
        assert_eq!(CallResult::ScopeCapped.code(), "scope_capped");
        assert_eq!(CallResult::RoleDenied.code(), "role_denied");
        assert_eq!(CallResult::RateLimited.code(), "rate_limited");
    }
}
