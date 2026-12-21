//! Per-agent app list evaluation and owner-only visibility (#7816 · 아13 ①, ADR-0113 G1·G2, ADR-0211 D6).

use serde_json::{json, Value};
use uuid::Uuid;

use crate::classification::AgentExecutionPlace;

pub const NON_OWNER_APP_STATUS_NOTICE: &str = "owner_managed_connections_hidden";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppConnectionStatus {
    Connected,
    Disconnected,
    NeedsReconnect,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExecutionPlaceStatus {
    ServerVault,
    LocalEnforced,
    ExternallyManaged,
    Unknown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppListViewer {
    Owner(Uuid, Uuid),
    Admin(Uuid, Uuid),
    CoManager(Uuid, Uuid),
    Member(Uuid, Uuid),
    Guest(Uuid, Uuid),
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentAppEvalInput {
    pub workspace_id: Uuid,
    pub owner_member_id: Uuid,
    pub agent_id: Uuid,
    pub plugin_id: String,
    pub app_name: String,
    pub install_workspace_id: Option<Uuid>,
    pub place: AgentExecutionPlace,
    pub place_status: ExecutionPlaceStatus,
    pub runtime_own_credentials: bool,
    pub consent_workspace_id: Option<Uuid>,
    pub consent_member_id: Uuid,
    pub connection_id: Uuid,
    pub connected_by: String,
    pub connected_account: Option<String>,
    pub connection_status: AppConnectionStatus,
    pub consent_grant_active: bool,
    pub consent_scopes: Vec<String>,
    pub grant_workspace_id: Option<Uuid>,
    pub grant_owner_id: Uuid,
    pub grant_agent_id: Uuid,
    pub grant_connection_id: Uuid,
    pub grant_scopes: Vec<String>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnerAgentAppEntry {
    pub plugin_id: String,
    pub app_name: String,
    pub connected_by: Option<String>,
    pub connected_account: Option<String>,
    pub allowed_scopes: Vec<String>,
    pub execution_place: AgentExecutionPlace,
    pub connection_status: AppConnectionStatus,
    pub workspace_installed: bool,
    pub member_consented: bool,
    pub agent_allowed: bool,
    pub execution_place_status: ExecutionPlaceStatus,
    pub internally_executable: bool,
    pub direct_runtime_disconnect: bool,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentAppListView {
    Owner(Vec<OwnerAgentAppEntry>),
    NonOwnerStatusOnly,
}

pub fn is_connection_owner_viewer(ws: Uuid, owner: Option<Uuid>, v: AppListViewer) -> bool {
    use AppListViewer::*;
    match v {
        Guest(_, _) => false,
        Owner(w, m) | Admin(w, m) | CoManager(w, m) | Member(w, m) => w == ws && owner == Some(m),
    }
}

pub fn evaluate_agent_app_entry(i: &AgentAppEvalInput) -> OwnerAgentAppEntry {
    use AgentExecutionPlace as P;
    use AppConnectionStatus as C;
    use ExecutionPlaceStatus as S;
    let (ws, own) = (i.workspace_id, i.owner_member_id);
    let inst = i.install_workspace_id == Some(ws);
    let c_ok = i.consent_workspace_id == Some(ws) && i.consent_member_id == own;
    let status = if c_ok {
        i.connection_status
    } else {
        C::Disconnected
    };
    let cons =
        c_ok && i.consent_grant_active && status == C::Connected && !i.consent_scopes.is_empty();
    let same_g = (i.grant_owner_id, i.grant_agent_id) == (own, i.agent_id)
        && i.grant_connection_id == i.connection_id;
    let g_ok = c_ok && status != C::Disconnected && i.grant_workspace_id == Some(ws) && same_g;
    let mut scopes = Vec::new();
    if g_ok {
        for s in &i.grant_scopes {
            if !s.is_empty() && i.consent_scopes.contains(s) && !scopes.contains(s) {
                scopes.push(s.clone());
            }
        }
        scopes.sort();
    }
    let pl = match (i.place, i.place_status, i.runtime_own_credentials) {
        (P::SharedRunner | P::DedicatedRunner, S::ServerVault, false) => S::ServerVault,
        (_, S::Unknown, _) => S::Unknown,
        (P::ExternalConnection, _, _) | (_, S::ExternallyManaged, _) => S::ExternallyManaged,
        (P::LocalMachine, S::LocalEnforced, _) => S::LocalEnforced,
        _ => S::Unknown,
    };
    let allowed = !scopes.is_empty();
    OwnerAgentAppEntry {
        plugin_id: i.plugin_id.clone(),
        app_name: i.app_name.clone(),
        connected_by: c_ok.then(|| i.connected_by.clone()),
        connected_account: c_ok.then(|| i.connected_account.clone()).flatten(),
        allowed_scopes: scopes,
        execution_place: i.place,
        connection_status: status,
        workspace_installed: inst,
        member_consented: cons,
        agent_allowed: allowed,
        execution_place_status: pl,
        internally_executable: inst && cons && allowed && pl == S::ServerVault,
        direct_runtime_disconnect: i.runtime_own_credentials && i.place.is_outside_server(),
    }
}

pub fn project_agent_app_list_view(
    ws: Uuid,
    owner: Option<Uuid>,
    v: AppListViewer,
    ins: &[AgentAppEvalInput],
) -> AgentAppListView {
    let Some(oid) = owner.filter(|_| is_connection_owner_viewer(ws, owner, v)) else {
        return AgentAppListView::NonOwnerStatusOnly;
    };
    let mut apps = Vec::new();
    for i in ins {
        if (i.workspace_id, i.owner_member_id) == (ws, oid) {
            apps.push(evaluate_agent_app_entry(i));
        }
    }
    AgentAppListView::Owner(apps)
}

impl AgentAppListView {
    pub fn to_json(&self) -> Value {
        use AppConnectionStatus as C;
        use ExecutionPlaceStatus as S;
        let Self::Owner(apps) = self else {
            return json!({"visibility": "status_only", "statusNotice": NON_OWNER_APP_STATUS_NOTICE});
        };
        let list: Vec<Value> = apps.iter().map(|e| {
            let st = match e.connection_status { C::Connected => "connected", C::Disconnected => "disconnected", C::NeedsReconnect => "needs_reconnect" };
            let pl = match e.execution_place_status { S::ServerVault => "server_vault", S::LocalEnforced => "local_enforced", S::ExternallyManaged => "externally_managed", S::Unknown => "unknown" };
            let mut v = json!({
                "pluginId": e.plugin_id, "appName": e.app_name, "allowedScopes": e.allowed_scopes,
                "executionPlace": e.execution_place.as_str(), "connectionStatus": st,
                "conditions": { "workspaceInstalled": e.workspace_installed, "memberConsented": e.member_consented, "agentAllowed": e.agent_allowed, "executionPlace": pl },
                "internallyExecutable": e.internally_executable, "directRuntimeDisconnect": e.direct_runtime_disconnect, "canManage": true,
            });
            if let Some(m) = v.as_object_mut() {
                if let Some(by) = &e.connected_by { m.insert("connectedBy".into(), json!(by)); }
                if let Some(a) = &e.connected_account { m.insert("connectedAccount".into(), json!(a)); }
            }
            v
        }).collect();
        json!({ "visibility": "owner", "apps": list })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const T: bool = true;
    const F: bool = false;
    fn u(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }
    fn base(agent: Uuid) -> AgentAppEvalInput {
        let sc = vec!["gmail:read".into()];
        AgentAppEvalInput {
            workspace_id: u(1),
            owner_member_id: u(11),
            agent_id: agent,
            plugin_id: "com.momo.plugins.gmail".into(),
            app_name: "Gmail".into(),
            install_workspace_id: Some(u(1)),
            place: AgentExecutionPlace::SharedRunner,
            place_status: ExecutionPlaceStatus::ServerVault,
            runtime_own_credentials: F,
            consent_workspace_id: Some(u(1)),
            consent_member_id: u(11),
            connection_id: u(31),
            connected_by: "member-owner".into(),
            connected_account: Some("o***@example.test".into()),
            connection_status: AppConnectionStatus::Connected,
            consent_grant_active: T,
            consent_scopes: sc.clone(),
            grant_workspace_id: Some(u(1)),
            grant_owner_id: u(11),
            grant_agent_id: agent,
            grant_connection_id: u(31),
            grant_scopes: sc,
        }
    }
    fn chk(f: impl FnOnce(&mut AgentAppEvalInput), w: [bool; 4]) {
        let mut x = base(u(21));
        f(&mut x);
        let e = evaluate_agent_app_entry(&x);
        assert!(e.workspace_installed == w[0] && e.member_consented == w[1]);
        assert!(e.agent_allowed == w[2] && e.internally_executable == w[3]);
    }
    fn view(v: AppListViewer, ins: &[AgentAppEvalInput]) -> Value {
        project_agent_app_list_view(u(1), Some(u(11)), v, ins).to_json()
    }

    #[test]
    fn four_conditions_and_two_agent_isolation() {
        let (a, mut xb) = (evaluate_agent_app_entry(&base(u(21))), base(u(22)));
        xb.grant_workspace_id = None;
        let b = evaluate_agent_app_entry(&xb);
        assert_eq!(a.execution_place_status, b.execution_place_status);
        assert!(b.workspace_installed && b.member_consented && !b.agent_allowed);
        assert!(!b.internally_executable && b.allowed_scopes.is_empty());
        chk(|_| {}, [T, T, T, T]);
        chk(|x| x.install_workspace_id = None, [F, T, T, F]);
        chk(|x| x.consent_grant_active = F, [T, F, T, F]);
        chk(|x| x.grant_workspace_id = None, [T, T, F, F]);
        chk(|x| x.grant_agent_id = u(22), [T, T, F, F]);
        chk(|x| x.consent_workspace_id = None, [T, F, F, F]);
    }

    #[test]
    fn owner_statuses_and_non_owner_redaction() {
        use AppConnectionStatus as C;
        use AppListViewer::*;
        let (mut d, mut r) = (base(u(21)), base(u(21)));
        (d.connection_status, r.connection_status) = (C::Disconnected, C::NeedsReconnect);
        let ins = [base(u(21)), d, r];
        let own = view(Owner(u(1), u(11)), &ins);
        let (a0, a1, a2) = (&own["apps"][0], &own["apps"][1], &own["apps"][2]);
        assert!(own["visibility"] == "owner" && a0["appName"] == "Gmail");
        assert!(a0["connectedBy"] == "member-owner" && a0["executionPlace"] == "shared_runner");
        assert!(a0["connectedAccount"] == "o***@example.test" && a0["canManage"] == T);
        assert!(a0["allowedScopes"] == json!(["gmail:read"]));
        assert!(a0["connectionStatus"] == "connected" && a1["internallyExecutable"] == F);
        assert!(a1["connectionStatus"] == "disconnected" && a2["internallyExecutable"] == F);
        assert!(a2["connectionStatus"] == "needs_reconnect");
        assert_eq!(view(Admin(u(1), u(11)), &ins)["visibility"], "owner");
        let red = json!({"visibility": "status_only", "statusNotice": NON_OWNER_APP_STATUS_NOTICE});
        let bad = "Gmail,plugins.gmail,member-owner,o***@example.test,gmail:read,canManage,apps";
        for v in [
            Admin(u(1), u(12)),
            CoManager(u(1), u(13)),
            Owner(u(2), u(11)),
            Guest(u(1), u(11)),
        ] {
            let j = view(v, &ins);
            assert!(j == red && bad.split(',').all(|s| !j.to_string().contains(s)));
        }
    }

    #[test]
    fn external_unknown_direct_disconnect_and_cross_scope() {
        use AgentExecutionPlace as P;
        use ExecutionPlaceStatus as S;
        for (p, s, own_c, disc) in [
            (P::ExternalConnection, S::ExternallyManaged, T, T),
            (P::LocalMachine, S::LocalEnforced, T, T),
            (P::LocalMachine, S::LocalEnforced, F, F),
            (P::ExternalConnection, S::ServerVault, F, F),
            (P::SharedRunner, S::Unknown, F, F),
            (P::SameServer, S::ServerVault, F, F),
        ] {
            let mut x = base(u(21));
            (x.place, x.place_status, x.runtime_own_credentials) = (p, s, own_c);
            let e = evaluate_agent_app_entry(&x);
            assert!(!e.internally_executable && e.direct_runtime_disconnect == disc);
        }
        chk(|x| x.grant_workspace_id = Some(u(2)), [T, T, F, F]);
        chk(|x| x.grant_connection_id = u(32), [T, T, F, F]);
        chk(|x| x.consent_workspace_id = Some(u(2)), [T, F, F, F]);
        chk(|x| x.install_workspace_id = Some(u(2)), [F, T, T, F]);
        let mut f = base(u(21));
        f.workspace_id = u(2);
        assert!(view(AppListViewer::Owner(u(1), u(11)), &[f])["apps"] == json!([]));
    }
}
