//! #6767 (ADR-0162 증보 12 EV2 · EV6 · EV8 · EV10) — DB-free gates for the Agent Port event
//! subscription: route tables, the role lock text, the RLS checklist and the OpenAPI contract.
//!
//! Runs in plain `cargo test` without PostgreSQL or sockets. The real grants are measured by
//! `tenant_catalog_pg::the_real_database_locks_down_the_agent_port_event_tables`.

use std::path::PathBuf;

use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6767_0000_0000_4000_8000_0000_0000_0001);
const CONNECTION: Uuid = Uuid::from_u128(0x6767_0000_0000_4000_8000_0000_0000_0002);

const EVENT_TABLES: [&str; 4] = [
    "agent_port_event_switch",
    "agent_port_event_subscription",
    "agent_port_event_verification",
    "agent_port_event_attempt",
];

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("bins/")
        .parent()
        .expect("server-rust/")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn read(rel: &str) -> String {
    std::fs::read_to_string(repo_root().join(rel)).unwrap_or_else(|e| panic!("read {rel}: {e}"))
}

/// The switch and the signal status are human-admin reads and writes: neither an agent bearer
/// nor a developer token reaches them.
#[test]
fn agent_and_dev_tables_exclude_the_event_switch_and_signal_status_routes() {
    let concrete = [
        format!("/v1/workspaces/{WORKSPACE}/agent-port-events"),
        format!("/v1/workspaces/{WORKSPACE}/hosted-agent-connections/{CONNECTION}/event-signal"),
    ];
    let templates = [
        "/v1/workspaces/{ws}/agent-port-events",
        "/v1/workspaces/{ws}/hosted-agent-connections/{connection}/event-signal",
    ];
    for method in ["GET", "PUT", "POST", "DELETE", "PATCH"] {
        for path in &concrete {
            assert_eq!(
                momo_auth::required_agent_scope(method, path),
                None,
                "{method} {path} must stay out of the agent allowlist"
            );
        }
        for template in templates {
            assert_eq!(
                momo_auth::required_dev_scope(method, template),
                None,
                "{method} {template} must stay out of the developer token allowlist"
            );
        }
    }
    // Positive controls so a broken matcher cannot make the None assertions vacuous.
    assert!(momo_auth::required_agent_scope(
        "GET",
        &format!("/v1/workspaces/{WORKSPACE}/channels/{CONNECTION}/messages")
    )
    .is_some());
    assert!(momo_auth::required_dev_scope("GET", "/v1/workspaces/{ws}/channels").is_some());
}

fn lock_block(text: &str, name: &str) -> String {
    let begin = "-- BEGIN agent-port-event-lockdown";
    let end = "-- END agent-port-event-lockdown";
    let start = text
        .find(begin)
        .unwrap_or_else(|| panic!("{name} missing {begin}"));
    let finish = text[start..]
        .find(end)
        .unwrap_or_else(|| panic!("{name} missing {end}"));
    let all_tables = text
        .rfind("ON ALL TABLES IN SCHEMA public")
        .unwrap_or_else(|| panic!("{name} missing ALL TABLES grant"));
    assert!(
        start > all_tables,
        "{name}: agent-port-event-lockdown must come after the ALL TABLES grants"
    );
    text[start..start + finish + end.len()].to_string()
}

/// The lock text is the same in both role bootstraps, names all four tables, and grants to the
/// api and the sender's relay role only. RED: a `WHEN r = 'momo_worker'` arm, a table left out,
/// or the two files drifting apart.
#[test]
fn the_event_lockdown_is_identical_in_both_role_files_and_grants_two_roles_only() {
    let dev = lock_block(
        &read("infra/rust/sql/bootstrap_roles.sql"),
        "bootstrap_roles.sql",
    );
    let runtime = lock_block(
        &read("infra/rust/sql/bootstrap_runtime_roles.sql"),
        "bootstrap_runtime_roles.sql",
    );
    assert_eq!(
        dev, runtime,
        "agent-port-event-lockdown must be byte-identical across both bootstrap files"
    );
    for table in EVENT_TABLES {
        assert!(
            dev.contains(&format!("'{table}'")),
            "{table} missing from the lock"
        );
    }
    let grant_arms: Vec<&str> = dev
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with("WHEN r = "))
        .collect();
    assert_eq!(grant_arms.len(), 7, "{grant_arms:#?}");
    for arm in &grant_arms {
        assert!(
            arm.starts_with("WHEN r = 'momo_app'") || arm.starts_with("WHEN r = 'momo_relay'"),
            "only the api and the sender hold event-table privileges: {arm}"
        );
    }
    // The relay never touches the attempt ledger and never inserts.
    for arm in grant_arms.iter().filter(|a| a.contains("'momo_relay'")) {
        assert!(!arm.contains("agent_port_event_attempt"), "{arm}");
        assert!(!arm.contains("'INSERT'"), "{arm}");
    }
}

/// `scripts/verify_rls.sh` finds its tables in the catalog (#6811): every public table with a
/// `workspace_id` column must be RLS FORCE unless `rls_force_exceptions.txt` names it. So the four
/// event tables are measured when each carries `workspace_id` and none is excepted. RED: an event
/// table without `workspace_id`, an exception line for one, or the gate losing its catalog scan.
#[test]
fn verify_rls_measures_the_four_event_tables_from_the_catalog() {
    let verify_rls = read("scripts/verify_rls.sh");
    assert!(
        verify_rls.contains("a.attname = 'workspace_id'")
            && verify_rls.contains("RAISE EXCEPTION 'RLS/FORCE missing on: %'"),
        "scripts/verify_rls.sh must derive its FORCE check from the catalog's workspace_id tables"
    );
    let exceptions = read("infra/rust/sql/rls_force_exceptions.txt");
    let excepted: Vec<&str> = exceptions
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| line.split_whitespace().next())
        .collect();
    let migrations = repo_root().join("server/Migrations");
    let migration = std::fs::read_dir(&migrations)
        .unwrap_or_else(|e| panic!("read {}: {e}", migrations.display()))
        .map(|entry| entry.expect("migration entry").path())
        .find(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with("_agent_port_event_subscription.sql"))
        })
        .expect("the agent_port_event_subscription migration");
    let sql = std::fs::read_to_string(&migration).expect("read the event migration");
    for table in EVENT_TABLES {
        assert!(
            !excepted.contains(&table),
            "{table} must not be excepted from the FORCE check"
        );
        let open = format!("CREATE TABLE {table} (");
        let start = sql
            .find(&open)
            .unwrap_or_else(|| panic!("{} missing {open}", migration.display()));
        let body = &sql[start..start + sql[start..].find("\n);").expect("table body end")];
        assert!(
            body.lines()
                .any(|line| line.trim_start().starts_with("workspace_id ")),
            "{table} must carry a workspace_id column so verify_rls.sh measures it"
        );
    }
}

#[test]
fn openapi_declares_the_event_switch_and_signal_status() {
    let spec = read("docs/api/openapi.yaml");
    for needle in [
        "/v1/workspaces/{workspaceId}/agent-port-events:",
        "operationId: getAgentPortEventsSwitch",
        "operationId: setAgentPortEventsSwitch",
        "/v1/workspaces/{workspaceId}/hosted-agent-connections/{connectionId}/event-signal:",
        "operationId: getHostedAgentEventSignalStatus",
        "AgentPortEventsSwitch:",
        "SetAgentPortEventsSwitchRequest:",
        "AgentPortEventSignalStatus:",
    ] {
        assert!(spec.contains(needle), "openapi.yaml missing {needle}");
    }
    // EV10: the status schema has no field that could carry the path or the secret.
    let start = spec
        .find("    AgentPortEventSignalStatus:")
        .expect("schema");
    let schema = &spec[start..start + spec[start..].find("\n\n").expect("schema end")];
    for forbidden in ["url:", "secret", "callbackUrl", "path:"] {
        assert!(!schema.contains(forbidden), "{forbidden} in {schema}");
    }
}
