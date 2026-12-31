//! #6668 (ADR-0196 증보 2026-12-02 불변식 4 · ADR-0229 R55 · R56) — DB-free
//! gate, lockdown-parity, and OpenAPI contract checks for per-agent team memory
//! read grants.
//!
//! Runs in plain `cargo test --workspace` without PostgreSQL or sockets:
//! * Agent bearer (`required_agent_scope`) and developer token (`required_dev_scope`)
//!   allow-lists have no entry for any of the routes with any HTTP verb.
//! * Non-human principals, humans without `FullPersonSession`, foreign workspace
//!   paths, and malformed workspace/agent UUIDs are refused before touching the DB.
//! * Positive control: a valid full human session reaches the lazy dead pool (500),
//!   proving the refusals above are the handlers' own gates.
//! * `infra/rust/sql/bootstrap_roles.sql` and `infra/rust/sql/bootstrap_runtime_roles.sql`
//!   carry byte-for-byte identical `agent-team-memory-grant-lockdown` blocks.
//! * `docs/api/openapi.yaml` documents grant and workspace default operations and schemas.
//! * D7 automatic serving uses the SQL verdict. MG5 restoration paths write an explicit off.

use std::path::PathBuf;
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::{Principal, PrincipalKind};
use momo_server::auth::FullPersonSession;
use momo_server::routes::agent_team_memory_grants::{
    self, PutOwnerTeamMemoryOptOutRequest, PutTeammateDeviceDeliveryRequest,
};
use momo_server::AppState;
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0009);
const AGENT: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0002);
const MEMBER: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0003);

fn dead_state() -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials");
    AppState::new(
        pool,
        "agent-team-memory-grant-gates-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
}

fn principal(kind: PrincipalKind) -> Principal {
    Principal {
        kind,
        member_id: MEMBER,
        workspace_id: WORKSPACE,
        token_id: None,
        scopes: vec!["messages:write".to_string(), "platform:read".to_string()],
    }
}

fn full_session(full: bool) -> Option<Extension<FullPersonSession>> {
    full.then_some(Extension(FullPersonSession))
}

#[test]
fn agent_and_dev_tables_exclude_all_agent_team_memory_grant_routes() {
    let concrete_paths = [
        format!("/v1/workspaces/{WORKSPACE}/memory/agent-default"),
        format!("/v1/workspaces/{WORKSPACE}/memory/agent-default/ask/later"),
        format!("/v1/workspaces/{WORKSPACE}/memory/agent-grants"),
        format!("/v1/workspaces/{WORKSPACE}/agents/{AGENT}/team-memory-grant"),
        format!("/v1/workspaces/{WORKSPACE}/agents/{AGENT}/team-memory-grant/owner-opt-out"),
        format!(
            "/v1/workspaces/{WORKSPACE}/agents/{AGENT}/team-memory-grant/teammate-device-delivery"
        ),
    ];
    let templates = [
        "/v1/workspaces/{ws}/memory/agent-default",
        "/v1/workspaces/{ws}/memory/agent-default/ask/later",
        "/v1/workspaces/{ws}/memory/agent-grants",
        "/v1/workspaces/{ws}/agents/{agent}/team-memory-grant",
        "/v1/workspaces/{ws}/agents/{agent}/team-memory-grant/owner-opt-out",
        "/v1/workspaces/{ws}/agents/{agent}/team-memory-grant/teammate-device-delivery",
    ];
    for method in ["GET", "PUT", "POST", "DELETE", "PATCH"] {
        for path in &concrete_paths {
            assert_eq!(
                momo_auth::required_agent_scope(method, path),
                None,
                "{method} {path} must stay out of the agent bearer allowlist"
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
    assert_eq!(
        momo_auth::required_agent_scope(
            "POST",
            &format!("/v1/workspaces/{WORKSPACE}/channels/{AGENT}/messages")
        ),
        Some(momo_auth::SCOPE_MESSAGES_WRITE)
    );
    assert!(
        momo_auth::required_dev_scope("GET", "/v1/workspaces/{ws}/channels").is_some(),
        "control: GET channels remains on the developer token allowlist"
    );
}

#[tokio::test]
async fn non_human_narrow_session_foreign_workspace_and_bad_ids_are_refused_before_db() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let other_ws = OTHER_WORKSPACE.to_string();
    let ag = AGENT.to_string();

    for (kind, full) in [
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, true),
        (PrincipalKind::Agent, false),
        (PrincipalKind::WorkHost, true),
        (PrincipalKind::WorkHost, false),
    ] {
        let p = principal(kind);
        assert_eq!(
            agent_team_memory_grants::put_default(
                State(state.clone()),
                Extension(p.clone()),
                full_session(full),
                Path(ws.clone()),
                Json(
                    serde_json::from_value(serde_json::json!({"choice":"all_on","expectedSeq":0}))
                        .unwrap()
                )
            )
            .await
            .unwrap_err()
            .status,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            agent_team_memory_grants::ask_later(
                State(state.clone()),
                Extension(p.clone()),
                full_session(full),
                Path(ws.clone())
            )
            .await
            .unwrap_err()
            .status,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            agent_team_memory_grants::list(
                State(state.clone()),
                Extension(p.clone()),
                full_session(full),
                Path(ws.clone()),
            )
            .await
            .expect_err("list must refuse non-human / narrow session")
            .status,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            agent_team_memory_grants::get(
                State(state.clone()),
                Extension(p.clone()),
                full_session(full),
                Path((ws.clone(), ag.clone())),
            )
            .await
            .expect_err("get must refuse non-human / narrow session")
            .status,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            agent_team_memory_grants::grant(
                State(state.clone()),
                Extension(p.clone()),
                full_session(full),
                Path((ws.clone(), ag.clone())),
            )
            .await
            .expect_err("grant must refuse non-human / narrow session")
            .status,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            agent_team_memory_grants::revoke(
                State(state.clone()),
                Extension(p.clone()),
                full_session(full),
                Path((ws.clone(), ag.clone())),
            )
            .await
            .expect_err("revoke must refuse non-human / narrow session")
            .status,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            agent_team_memory_grants::put_owner_opt_out(
                State(state.clone()),
                Extension(p.clone()),
                full_session(full),
                Path((ws.clone(), ag.clone())),
                Json(PutOwnerTeamMemoryOptOutRequest { opted_out: true }),
            )
            .await
            .expect_err("owner-opt-out must refuse non-human / narrow session")
            .status,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            agent_team_memory_grants::put_teammate_device_delivery(
                State(state.clone()),
                Extension(p),
                full_session(full),
                Path((ws.clone(), ag.clone())),
                Json(PutTeammateDeviceDeliveryRequest { allowed: true }),
            )
            .await
            .expect_err("teammate-device-delivery must refuse non-human / narrow session")
            .status,
            StatusCode::FORBIDDEN
        );
    }

    // Foreign workspace path is refused 403 before DB on all five handlers.
    let human = principal(PrincipalKind::Human);
    assert_eq!(
        agent_team_memory_grants::list(
            State(state.clone()),
            Extension(human.clone()),
            full_session(true),
            Path(other_ws.clone()),
        )
        .await
        .expect_err("foreign ws list")
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        agent_team_memory_grants::get(
            State(state.clone()),
            Extension(human.clone()),
            full_session(true),
            Path((other_ws.clone(), ag.clone())),
        )
        .await
        .expect_err("foreign ws get")
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        agent_team_memory_grants::grant(
            State(state.clone()),
            Extension(human.clone()),
            full_session(true),
            Path((other_ws.clone(), ag.clone())),
        )
        .await
        .expect_err("foreign ws grant")
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        agent_team_memory_grants::revoke(
            State(state.clone()),
            Extension(human.clone()),
            full_session(true),
            Path((other_ws.clone(), ag.clone())),
        )
        .await
        .expect_err("foreign ws revoke")
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        agent_team_memory_grants::put_owner_opt_out(
            State(state.clone()),
            Extension(human.clone()),
            full_session(true),
            Path((other_ws.clone(), ag.clone())),
            Json(PutOwnerTeamMemoryOptOutRequest { opted_out: true }),
        )
        .await
        .expect_err("foreign ws opt-out")
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        agent_team_memory_grants::put_teammate_device_delivery(
            State(state.clone()),
            Extension(human.clone()),
            full_session(true),
            Path((other_ws, ag.clone())),
            Json(PutTeammateDeviceDeliveryRequest { allowed: true }),
        )
        .await
        .expect_err("foreign ws teammate-device-delivery")
        .status,
        StatusCode::FORBIDDEN
    );

    // Malformed IDs return 400 before DB.
    assert_eq!(
        agent_team_memory_grants::list(
            State(state.clone()),
            Extension(human.clone()),
            full_session(true),
            Path("not-a-uuid".to_string()),
        )
        .await
        .expect_err("bad ws id")
        .status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        agent_team_memory_grants::grant(
            State(state.clone()),
            Extension(human.clone()),
            full_session(true),
            Path((ws.clone(), "not-a-uuid".to_string())),
        )
        .await
        .expect_err("bad agent id")
        .status,
        StatusCode::BAD_REQUEST
    );

    // Positive control: a valid full human session in WORKSPACE passes pre-DB gates and hits the
    // dead lazy pool (500), proving the refusals above came from the handlers' own gates.
    assert_eq!(
        agent_team_memory_grants::grant(
            State(state),
            Extension(human),
            full_session(true),
            Path((ws, ag)),
        )
        .await
        .expect_err("dead lazy pool must surface 500")
        .status,
        StatusCode::INTERNAL_SERVER_ERROR
    );
}

#[test]
fn bootstrap_role_files_share_identical_agent_team_memory_grant_lockdown_block() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let extract = |relative: &str| {
        let text = std::fs::read_to_string(root.join(relative))
            .unwrap_or_else(|err| panic!("read {relative}: {err}"));
        let begin = "-- BEGIN agent-team-memory-grant-lockdown";
        let end = "-- END agent-team-memory-grant-lockdown";
        assert_eq!(text.matches(begin).count(), 1, "{relative}: one BEGIN");
        assert_eq!(text.matches(end).count(), 1, "{relative}: one END");
        let from = text.find(begin).unwrap();
        let to = text.find(end).unwrap() + end.len();
        text[from..to].to_string()
    };
    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "bootstrap_roles.sql and bootstrap_runtime_roles.sql lockdown blocks must match byte for byte"
    );
    assert!(dev.contains("ARRAY['agent_team_memory_grant']"));
    assert!(dev.contains("WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']"));
    assert!(dev.contains("REVOKE ALL ON TABLE public.%I FROM PUBLIC"));
}

#[test]
fn bootstrap_role_files_share_identical_agent_team_memory_notification_lockdown_block() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let extract = |relative: &str| {
        let text = std::fs::read_to_string(root.join(relative))
            .unwrap_or_else(|err| panic!("read {relative}: {err}"));
        let begin = "-- BEGIN agent-team-memory-notification-lockdown";
        let end = "-- END agent-team-memory-notification-lockdown";
        assert_eq!(text.matches(begin).count(), 1, "{relative}: one BEGIN");
        assert_eq!(text.matches(end).count(), 1, "{relative}: one END");
        let from = text.find(begin).unwrap();
        let to = text.find(end).unwrap() + end.len();
        text[from..to].to_string()
    };
    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "bootstrap_roles.sql and bootstrap_runtime_roles.sql notification lockdown blocks must match byte for byte"
    );
    assert!(dev.contains("ARRAY['agent_team_memory_notification', 'agent_team_memory_rollout']"));
    assert!(dev.contains("GRANT SELECT (workspace_id) ON TABLE public.%I TO %I"));
    assert!(dev.contains("REVOKE ALL ON TABLE public.%I FROM PUBLIC"));
}

#[test]
fn bootstrap_role_files_and_migration_share_identical_team_memory_default_ai_model_lockdown_block()
{
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let extract = |relative: &str| {
        let text = std::fs::read_to_string(root.join(relative))
            .unwrap_or_else(|err| panic!("read {relative}: {err}"));
        let begin = "-- BEGIN team-memory-default-ai-model-lockdown";
        let end = "-- END team-memory-default-ai-model-lockdown";
        assert_eq!(text.matches(begin).count(), 1, "{relative}: one BEGIN");
        assert_eq!(text.matches(end).count(), 1, "{relative}: one END");
        let from = text.find(begin).unwrap();
        let to = text.find(end).unwrap() + end.len();
        text[from..to].to_string()
    };
    let mig_dir = root.join("server/Migrations");
    let mut matching_migs: Vec<String> = std::fs::read_dir(&mig_dir)
        .expect("read server/Migrations")
        .filter_map(|entry| {
            let path = entry.expect("entry").path();
            let name = path.file_name()?.to_str()?.to_string();
            let text = std::fs::read_to_string(&path).ok()?;
            text.contains("-- BEGIN team-memory-default-ai-model-lockdown")
                .then_some(format!("server/Migrations/{name}"))
        })
        .collect();
    matching_migs.sort();
    assert_eq!(
        matching_migs.len(),
        1,
        "exactly one migration must define team-memory-default-ai-model-lockdown: {matching_migs:?}"
    );
    let mig_rel = &matching_migs[0];
    let mig_block = extract(mig_rel);
    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        mig_block, dev,
        "{mig_rel} and bootstrap_roles.sql team-memory-default-ai-model-lockdown blocks must match byte for byte"
    );
    assert_eq!(
        dev, prod,
        "bootstrap_roles.sql and bootstrap_runtime_roles.sql team-memory-default-ai-model-lockdown blocks must match byte for byte"
    );
    for needle in [
        "momo_default_ai_private.workspace_admin_team_agent_model_id()",
        "momo_default_ai_model_definer",
        "search_path=pg_catalog, pg_temp",
        "a.attname NOT IN ('role', 'model_id')",
        "public.provider_link",
        "public.provider_link_chain",
        "PUBLIC must not execute",
        "momo_app must execute",
    ] {
        assert!(
            dev.contains(needle),
            "team-memory-default-ai-model-lockdown missing `{needle}`"
        );
    }

    // Issue #7462 migration contract: single requester GUC (`app.requester_member_id`),
    // pinned `search_path`, zero `app.member_id` mixing, zero `BYPASSRLS` grant.
    let mig_sql = std::fs::read_to_string(root.join(mig_rel)).expect("read migration");
    assert!(
        mig_sql.contains("SET search_path = pg_catalog, pg_temp"),
        "{mig_rel} must pin search_path = pg_catalog, pg_temp"
    );
    assert!(
        mig_sql.contains("current_setting('app.requester_member_id', true)"),
        "{mig_rel} must read app.requester_member_id"
    );
    assert!(
        !mig_sql.contains("current_setting('app.member_id'"),
        "{mig_rel} must not mix app.member_id with app.requester_member_id"
    );
    assert!(
        !mig_sql.contains("CREATE ROLE momo_default_ai_model_definer BYPASSRLS")
            && !mig_sql.contains("ALTER ROLE momo_default_ai_model_definer BYPASSRLS"),
        "{mig_rel} must never grant BYPASSRLS"
    );
    assert!(
        mig_sql.contains("GRANT SELECT (role, model_id)"),
        "{mig_rel} must grant SELECT only on (role, model_id)"
    );
}

#[test]
fn openapi_declares_agent_team_memory_grant_routes_and_schemas() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let yaml = std::fs::read_to_string(root.join("docs/api/openapi.yaml"))
        .expect("read docs/api/openapi.yaml");
    for required in [
        "/v1/workspaces/{workspaceId}/memory/agent-grants:",
        "/v1/workspaces/{workspaceId}/agents/{agentId}/team-memory-grant:",
        "/v1/workspaces/{workspaceId}/agents/{agentId}/team-memory-grant/owner-opt-out:",
        "/v1/workspaces/{workspaceId}/agents/{agentId}/team-memory-grant/teammate-device-delivery:",
        "operationId: setAgentMemoryDefault",
        "operationId: deferAgentMemoryDefaultAsk",
        "agent_default_ask",
        "required: [choice, expectedSeq]",
        "keptOffCount:",
        "operationId: listAgentTeamMemoryGrants",
        "operationId: getAgentTeamMemoryGrant",
        "operationId: grantAgentTeamMemory",
        "operationId: revokeAgentTeamMemory",
        "operationId: putAgentTeamMemoryOwnerOptOut",
        "operationId: putAgentTeamMemoryTeammateDeviceDelivery",
        "AgentTeamMemoryGrant:",
        "grantState:",
        "modelLicenseOwner:",
        "modelName:",
        "modelUnknownReason:",
        "enum: [hermes_default, team_default_ai, owner_only, local_machine, external_runtime, unknown]",
        "모르면 비움",
        "callableBy:",
        "TeamMemoryAdminNotice:",
        "AgentTeamMemoryGrantListResponse:",
        "AgentTeamMemoryGrantResponse:",
        "AgentTeamMemoryGrantMutationResponse:",
        "PutOwnerTeamMemoryOptOutRequest:",
        "PutTeammateDeviceDeliveryRequest:",
        "teammateDeviceDeliveryAllowed:",
    ] {
        assert!(
            yaml.contains(required),
            "docs/api/openapi.yaml must declare `{required}`"
        );
    }
}

/// #7428 AC3(④) · AC6 & #7462 D-3: team-memory grant model resolution must never
/// enable `app.provider_link_admin`, never query `provider_default_ai` /
/// `provider_link` / `provider_link_chain` directly (only the single-column
/// definer function is allowed), never read `link_endpoint_label`, and never read
/// self-reported model strings from `agent_run_event` / `agent_usage`.
#[test]
fn team_memory_grant_model_resolution_stays_off_operator_tables_and_self_reports() {
    let grant_src = include_str!("../../../../crates/momo-agent/src/team_memory_grant.rs");
    let route_src = include_str!("../../src/routes/agent_team_memory_grants.rs");
    for (name, src) in [
        ("team_memory_grant.rs", grant_src),
        ("agent_team_memory_grants.rs", route_src),
    ] {
        for forbidden in [
            "provider_link_admin",
            "with_provider_link_admin",
            "FROM provider_default_ai",
            "JOIN provider_default_ai",
            "FROM public.provider_default_ai",
            "JOIN public.provider_default_ai",
            "FROM provider_link",
            "JOIN provider_link",
            "link_endpoint_label",
            "FROM agent_run_event",
            "JOIN agent_run_event",
            "FROM agent_usage",
            "JOIN agent_usage",
        ] {
            assert!(
                !src.contains(forbidden),
                "{name} must not contain `{forbidden}`"
            );
        }
    }
}

/// #6668 Acceptance #10 kept the worker's Rust serving module off the grant table; #7353 wires D7
/// automatic serving in SQL instead: the serving entries call `mem_run_team_memory_ok`, so the
/// worker's memory role never reads `agent_team_memory_grant` itself.
#[test]
fn d7_memory_serving_reads_the_grant_only_through_the_sql_verdict() {
    let memory_src = include_str!("../../../../crates/momo-agent/src/memory.rs");
    assert!(
        !memory_src.contains("agent_team_memory_grant")
            && !memory_src.contains("can_agent_read_team_memory"),
        "the worker's serving module must not read the grant table or the Rust verdict itself"
    );
    // The entries of today (migration 324) ask the verdict, and pass on whether the workspace default may
    // count.
    let sql = std::fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../server/Migrations/324_mem_workspace_agent_default.sql"),
    )
    .expect("migration 324");
    assert!(
        sql.contains("CREATE OR REPLACE FUNCTION public.mem_agent_memory_verdict(")
            && sql
                .matches("IF NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok) THEN")
                .count()
                == 6,
        "migration 324 defines the SQL verdict and calls it at the serving entries (#7353, #8222)"
    );
}

/// #8222 (ADR-0196 MG9, MG-A14): only the verdict function decides who may read, so outside the write
/// paths no Rust statement may name the grant table. The bare table name is what counts, not
/// `FROM …`: the statements here are split over lines. A new entry in this list is a second verdict
/// until a reviewer says otherwise. (The database side is `workspace_agent_memory_default_pg`.)
#[test]
fn no_rust_statement_outside_the_write_paths_names_the_grant_table() {
    fn rust_files(dir: &std::path::Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).expect("read dir") {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                rust_files(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                out.push(path);
            }
        }
    }
    /// `fn` names of every non-comment line of `source` that names the table as a whole word.
    fn functions_naming_the_table(source: &str) -> std::collections::BTreeSet<String> {
        const TABLE: &str = "agent_team_memory_grant";
        let word = |ch: char| ch.is_ascii_alphanumeric() || ch == '_';
        let mut current = "(outside any function)".to_string();
        let mut found = std::collections::BTreeSet::new();
        for line in source.lines() {
            let code = line.trim_start();
            if code.starts_with("//") {
                continue;
            }
            if let Some((before, after)) = code.split_once("fn ") {
                if before.split_whitespace().all(|w| {
                    matches!(w, "pub" | "async" | "const" | "unsafe") || w.starts_with("pub(")
                }) {
                    current = after.chars().take_while(|ch| word(*ch)).collect();
                }
            }
            if code.match_indices(TABLE).any(|(at, _)| {
                !code[..at].ends_with(word) && !code[at + TABLE.len()..].starts_with(word)
            }) {
                found.insert(current.clone());
            }
        }
        found
    }

    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut found = std::collections::BTreeSet::new();
    let mut files = 0;
    let mut restorations = Vec::new();
    for group in ["crates", "bins"] {
        for member in std::fs::read_dir(root.join(group)).expect("workspace group") {
            let src = member.expect("member").path().join("src");
            if !src.is_dir() {
                continue;
            }
            let mut paths = Vec::new();
            rust_files(&src, &mut paths);
            files += paths.len();
            for path in paths {
                let source = std::fs::read_to_string(&path).expect("read source");
                let file = path
                    .strip_prefix(&root)
                    .expect("under server-rust")
                    .to_string_lossy()
                    .into_owned();
                // MG5. A new deleted-member restoration needs its own revocation check.
                let compact = source
                    .lines()
                    .filter(|line| !line.trim_start().starts_with("//"))
                    .flat_map(str::chars)
                    .filter(|c| !c.is_whitespace() && *c != '\\')
                    .collect::<String>()
                    .to_ascii_lowercase();
                for _ in compact.match_indices("deleted_at=null") {
                    restorations.push(file.clone());
                    assert!(compact.contains("revoke_standing_grants_in_tx(conn,"));
                    assert!(compact.contains("team_memory_grant::revoke_returned_in_tx("));
                }
                for function in functions_naming_the_table(&source) {
                    found.insert(format!("{file}::{function}"));
                }
            }
        }
    }
    assert_eq!(
        restorations,
        ["crates/momo-workspace-actions/src/team_ai.rs"]
    );
    assert!(files > 200, "the scan saw only {files} source files");
    let expected: std::collections::BTreeSet<String> = [
        "inherit_memory_off_in_tx",
        "memory_on_operator_pin_in_tx",
        "revoke_in_tx",
        "apply_admin_team_memory_grant_in_tx",
        "apply_admin_teammate_device_delivery_in_tx",
        "apply_owner_team_memory_opt_out_in_tx",
        // Reads a stored row for the writers above, including a departed seat.
        "load_team_memory_grant_in_tx",
    ]
    .iter()
    .map(|function| format!("crates/momo-agent/src/team_memory_grant.rs::{function}"))
    // The seeding helper of the tests.
    .chain(["crates/momo-test-support/src/lib.rs::grant_agent_team_memory".to_string()])
    .collect();
    assert_eq!(
        found, expected,
        "ask momo_agent::agent_memory_verdict_in_tx instead of reading agent_team_memory_grant"
    );

    // The scan itself sees a statement split over lines, and is not fooled by longer names.
    let split = "pub async fn sneaky(\n) {\n    sqlx::query(\n        \"SELECT 1 FROM \\\n           agent_team_memory_grant g\");\n}\n// fn x agent_team_memory_grant\nfn fine() { get_agent_team_memory_grant_view(); }\n";
    assert_eq!(
        functions_naming_the_table(split)
            .into_iter()
            .collect::<Vec<_>>(),
        ["sneaky"]
    );

    let source = include_str!("../../../../crates/momo-agent/src/team_memory_grant.rs");
    assert!(source.contains("\nasync fn load_team_memory_grant_in_tx("));
    assert_eq!(
        source
            .matches("load_team_memory_grant_in_tx(conn, workspace_id, agent_member_id)")
            .count(),
        3,
        "three writers read the current agent row"
    );
}
