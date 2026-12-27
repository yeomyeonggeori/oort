//! Drift guard: the few values the `oort` binary must share with the server, held against the
//! server's own definitions. The binary links no server crate (`Cargo.toml`), so this file —
//! which does, as a dev-dependency — is the one place the two sides meet.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `the_tools_a_folder_is_attached_for_are_the_servers` | the six `--tool` values are `DevTool`'s labels, typed the same on the command line, in the list and in the server's answer | either side renames one or adds one |
//! | `the_doors_word_for_a_connection_that_is_over_is_the_servers` | (ADR-0216 증보 R47) the one 401 that ends a card here is, sentence and shape, what `dev_access::invalid_token` answers | the server words it otherwise, or adds a field |
//! | `the_login_wire_constants_are_the_servers` | client id, the five loopback ports, callback path, resource path, the requested scopes = the scopes the closed table routes (in the server's order), the MCP era, both envelope prefixes | either side changes one without the other |
//! | `the_routes_the_cli_calls_are_exactly_the_closed_table` | the twenty-one (method, template) pairs equal `DEV_ROUTE_TABLE` minus the remaining work-item close row | the server renames or closes a row, or the CLI calls a route off the table |
//! | `the_envelope_grammar_is_the_servers` | what the server mints, the CLI parses; the CLI and the server's workspace readers agree on good and bad strings | the grammar differs on either side |
//! | `every_refusal_of_taking_work_is_said_in_the_apps_words` | each `CODE_*` the take and hand-off routes answer has a sentence in the CLI | the server adds a refusal and the CLI would print its English |
//! | `the_screen_contract_doc_matches_the_closed_table_and_stays_secret_free` | `tests/fixtures/dev-access-screen-contract.md` (in-crate mirror of the screen contract) preserves the #7450 baseline, matches `DEV_ROUTE_TABLE`/`DEV_SCOPES`/`Route::ALL`/`NOT_YET_A_COMMAND`/`REQUESTED_SCOPES`, keeps relative links valid (`server-rust/` targets checked on disk), and carries zero credential examples | either side drifts from the contract fixture, a link breaks, or a credential envelope appears in the fixture |

use std::collections::BTreeSet;

use momo_auth::{
    dev_refresh_workspace_id, dev_token_workspace_id, DEV_REFRESH_PREFIX, DEV_ROUTE_TABLE,
    DEV_SCOPES, DEV_TOKEN_PREFIX,
};
use momo_mcp::oauth::{
    oort_cli_redirect_uri_is_registered, OORT_CLI_CALLBACK_PATH, OORT_CLI_CLIENT_ID,
    OORT_CLI_LOOPBACK_PORTS, OORT_CLI_REDIRECT_URIS,
};
use oort_cli::api::Route;
use oort_cli::login::{CALLBACK_PATH, LOOPBACK_PORTS, REQUESTED_SCOPES, RESOURCE_PATH};
use oort_cli::secret::{parse_envelope, EnvelopeKind, ACCESS_PREFIX, REFRESH_PREFIX};

/// The names come from the route's own text, so a refusal added there cannot be forgotten here.
#[test]
fn every_refusal_of_taking_work_is_said_in_the_apps_words() {
    let routes = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../momo-server/src/routes");
    let read = |file: &str| std::fs::read_to_string(routes.join(file)).expect(file);
    let mut sentences = std::collections::BTreeMap::new();
    for file in ["work_item_take.rs", "work_item_steps.rs", "projects.rs"] {
        for line in read(file).lines() {
            let Some(rest) = line.strip_prefix("pub const CODE_") else {
                continue;
            };
            let (name, value) = rest.split_once(": &str = \"").expect(line);
            sentences.insert(name.to_string(), value.trim_end_matches("\";").to_string());
        }
    }
    let take = read("work_item_take.rs");
    let used: BTreeSet<&str> = take
        .split("CODE_")
        .skip(1)
        .filter_map(|rest| {
            rest.split(|c: char| !c.is_ascii_uppercase() && c != '_')
                .next()
        })
        .collect();
    assert!(used.len() >= 12, "{used:?}");
    for name in used {
        let code = sentences.get(name).expect(name);
        let said = oort_cli::api::work_refusal(code).unwrap_or_default();
        assert!(said.ends_with("요."), "{code}: {said:?}");
    }
}

/// The server says it in one place (`invalid_token`), and the envelope it goes out in is `ApiError`'s.
#[test]
fn the_doors_word_for_a_connection_that_is_over_is_the_servers() {
    use axum::response::IntoResponse;
    use oort_cli::api::{is_the_doors_401, Reply, OVER};
    let source =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../momo-server/src/dev_access.rs");
    let source = std::fs::read_to_string(source).expect("the door's source");
    let (_, door) = source
        .split_once("fn invalid_token() -> ApiError {\n")
        .expect("the door's answer");
    let (body, _) = door.split_once("\n}").expect("its end");
    assert_eq!(body.trim(), format!("ApiError::unauthorized({OVER:?})"));

    let answered = |error: momo_server::error::ApiError| {
        let response = error.into_response();
        let status = response.status().as_u16();
        let body = tokio::runtime::Runtime::new()
            .expect("a runtime")
            .block_on(axum::body::to_bytes(response.into_body(), usize::MAX))
            .expect("a body");
        Reply {
            status,
            retry_after_seconds: None,
            body: body.to_vec(),
        }
    };
    use momo_server::error::ApiError;
    assert!(is_the_doors_401(&answered(ApiError::unauthorized(OVER))));
    assert!(!is_the_doors_401(&answered(ApiError::unauthorized(
        "missing bearer token"
    ))));
    assert!(!is_the_doors_401(&answered(ApiError::forbidden(OVER))));
}

#[test]
fn the_tools_a_folder_is_attached_for_are_the_servers() {
    use clap::ValueEnum as _;
    use momo_auth::DevTool;
    use oort_cli::attachments::Tool;
    for tool in Tool::ALL {
        let label = tool.as_str();
        assert_eq!(
            DevTool::from_db_label(label).map(DevTool::as_db_label),
            Some(label)
        );
        assert_eq!(Tool::from_label(label), Some(tool));
        assert_eq!(serde_json::to_value(tool).expect("JSON"), label);
        let typed = tool.to_possible_value().expect("a value");
        assert_eq!(typed.get_name(), label);
        assert_eq!(typed.get_name_and_aliases().count(), 1);
    }
    assert_eq!(Tool::value_variants(), Tool::ALL);
    // One the server has and this list does not would be attached as nothing: the match is over all of them.
    let ours = |tool: DevTool| match tool {
        DevTool::ClaudeCode => Tool::ClaudeCode,
        DevTool::Codex => Tool::Codex,
        DevTool::Cli => Tool::Cli,
        DevTool::Other => Tool::Other,
        DevTool::GrokBuild => Tool::GrokBuild,
        DevTool::Antigravity => Tool::Antigravity,
    };
    for tool in Tool::ALL {
        let theirs = DevTool::from_db_label(tool.as_str()).expect("a label");
        assert_eq!(ours(theirs), tool);
    }
}

#[test]
fn the_login_wire_constants_are_the_servers() {
    assert_eq!(oort_cli::session::CLIENT_ID, OORT_CLI_CLIENT_ID);
    assert_eq!(LOOPBACK_PORTS, OORT_CLI_LOOPBACK_PORTS);
    assert_eq!(CALLBACK_PATH, OORT_CLI_CALLBACK_PATH);
    let ours: Vec<String> = LOOPBACK_PORTS
        .iter()
        .map(|port| format!("http://127.0.0.1:{port}{CALLBACK_PATH}"))
        .collect();
    assert_eq!(ours, OORT_CLI_REDIRECT_URIS.to_vec());
    for uri in &ours {
        assert!(oort_cli_redirect_uri_is_registered(uri), "{uri}");
    }
    assert_eq!(RESOURCE_PATH, momo_server::config::DEV_LOGIN_RESOURCE_PATH);
    // The CLI asks for all 13 scopes in the server's canonical `DEV_SCOPES` order.
    let routed: BTreeSet<&str> = DEV_ROUTE_TABLE
        .iter()
        .filter(|route| !NOT_YET_A_COMMAND.contains(&(route.method, route.template)))
        .map(|route| route.scope)
        .collect();
    assert_eq!(
        REQUESTED_SCOPES.iter().copied().collect::<BTreeSet<_>>(),
        routed
    );
    assert_eq!(REQUESTED_SCOPES.len(), 13);
    assert_eq!(REQUESTED_SCOPES, DEV_SCOPES);
    assert_eq!(
        oort_cli::mcp::LEGACY_VERSION,
        momo_mcp::LEGACY_PROTOCOL_VERSION
    );
    assert_eq!(
        oort_cli::mcp::MODERN_VERSION,
        momo_mcp::MODERN_PROTOCOL_VERSION
    );
    assert_eq!(ACCESS_PREFIX, format!("{DEV_TOKEN_PREFIX}."));
    assert_eq!(REFRESH_PREFIX, format!("{DEV_REFRESH_PREFIX}."));
    assert_eq!(oort_cli::mcp::MAX_LINE_BYTES, momo_mcp::MAX_BODY_BYTES);
    // ADR-0218 appendix A: the one larger budget is the same number and the same action on
    // both sides of the bridge.
    assert_eq!(
        oort_cli::mcp::MAX_EXPRESSION_LINE_BYTES,
        momo_mcp::MAX_EXPRESSION_REQUEST_BYTES
    );
    assert_eq!(
        oort_cli::mcp::EXPRESSION_CREATE_ACTION_ID,
        momo_mcp::EXPRESSION_CREATE_ACTION_ID
    );
}

/// Closed-table row the server serves (to the human MCP and REST) that no `oort` command calls
/// yet (ADR-0216 증보 D27: only work-item close remains for the next issue).
/// Spelled out, so the next row added to the table without a command is still red.
const NOT_YET_A_COMMAND: [(&str, &str); 1] =
    [("POST", "/v1/workspaces/{ws}/work-items/{number}/close")];

#[test]
fn the_routes_the_cli_calls_are_exactly_the_closed_table() {
    assert_eq!(Route::ALL.len(), 21);
    assert_eq!(NOT_YET_A_COMMAND.len(), 1);
    let ours: BTreeSet<(&str, &str)> = Route::ALL
        .iter()
        .map(|route| (route.method(), route.template()))
        .collect();
    let theirs: BTreeSet<(&str, &str)> = DEV_ROUTE_TABLE
        .iter()
        .map(|route| (route.method, route.template))
        .filter(|pair| !NOT_YET_A_COMMAND.contains(pair))
        .collect();
    assert!(NOT_YET_A_COMMAND.iter().all(|pair| DEV_ROUTE_TABLE
        .iter()
        .any(|r| (r.method, r.template) == *pair)));
    assert_eq!(
        ours.len(),
        Route::ALL.len(),
        "no two commands share a (method, route)"
    );
    assert_eq!(ours, theirs);
}

#[test]
fn the_envelope_grammar_is_the_servers() {
    let ws = "6f1c2b0e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
    let secret = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE";
    let samples = [
        format!("{DEV_TOKEN_PREFIX}.{ws}.{secret}"),
        format!("{DEV_REFRESH_PREFIX}.{ws}.{secret}"),
        format!("{DEV_TOKEN_PREFIX}.{ws}.{}", &secret[1..]),
        format!("{DEV_TOKEN_PREFIX}.{ws}.{secret}x"),
        format!("{DEV_TOKEN_PREFIX}.{}.{secret}", ws.to_uppercase()),
        format!("{DEV_TOKEN_PREFIX}.not-a-uuid.{secret}"),
        format!("momo_agent_v1.{ws}.{secret}"),
        format!(" {DEV_TOKEN_PREFIX}.{ws}.{secret}"),
        String::new(),
    ];
    // everything the server mints is something the CLI accepts, for both halves
    for _ in 0..16 {
        for (prefix, kind) in [
            (DEV_TOKEN_PREFIX, EnvelopeKind::Access),
            (DEV_REFRESH_PREFIX, EnvelopeKind::Refresh),
        ] {
            let workspace = uuid::Uuid::new_v4();
            let minted = momo_auth::mint_dev_envelope(prefix, workspace).expect("mint");
            let parsed = parse_envelope(&minted).expect("a minted envelope parses");
            assert_eq!((parsed.kind, parsed.workspace_id), (kind, workspace));
        }
    }
    for sample in &samples {
        let mine = parse_envelope(sample);
        let server_access = dev_token_workspace_id(sample);
        let server_refresh = dev_refresh_workspace_id(sample);
        match mine {
            Some(envelope) if envelope.kind == EnvelopeKind::Access => {
                assert_eq!(server_access, Some(envelope.workspace_id), "{sample:?}");
                assert_eq!(server_refresh, None, "{sample:?}");
            }
            Some(envelope) => {
                assert_eq!(server_refresh, Some(envelope.workspace_id), "{sample:?}");
                assert_eq!(server_access, None, "{sample:?}");
            }
            None => {
                assert_eq!(server_access, None, "{sample:?}");
                assert_eq!(server_refresh, None, "{sample:?}");
            }
        }
    }
}

#[test]
fn the_screen_contract_doc_matches_the_closed_table_and_stays_secret_free() {
    // Keep all filesystem reads inside `server-rust/` so the Rust PR CI lane guard
    // (`pr_ci_rust_external_inputs.py`) does not require widening the workflow filter.
    let doc = include_str!("fixtures/dev-access-screen-contract.md");
    let server_rust_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let (preserved, current) = doc
        .split_once("## 업무 읽기 이후 현행 기준 대조 (#7873")
        .expect("separate #7873 section");

    for anchor in [
        "adbc536dcde040172d600250f50cf34af2c70ddb",
        "465a4ad69e31741a03d35e36e8670d778d33308d",
        "## 장면별 대기 조건",
        "| S15 멤버 보기 |",
    ] {
        assert!(preserved.contains(anchor), "missing preserved #{anchor}");
    }

    let (_, table_section) = current
        .split_once("### 경로별 대조표 (L1~L22)")
        .expect("route comparison table");
    let table_body = table_section
        .split_once("\n### ")
        .map_or(table_section, |(head, _)| head);

    let mut rows = Vec::new();
    let mut pr7846_pending = BTreeSet::new();
    let mut engine_pending = BTreeSet::new();
    for line in table_body.lines() {
        if !line.starts_with("| L") {
            continue;
        }
        let cols: Vec<&str> = line.split('|').map(str::trim).collect();
        assert!(cols.len() >= 7, "malformed table row: {line}");
        let route_cell = cols[2].trim_matches('`');
        let (method, template) = route_cell.split_once(' ').expect("method and template");
        let scope = cols[3].trim_matches('`');
        rows.push((method, template, scope));
        if cols[4].contains("NOT_YET_A_COMMAND") {
            pr7846_pending.insert((method, template));
        }
        if cols[5].contains("NOT_YET_A_COMMAND") {
            engine_pending.insert((method, template));
        }
    }

    let server_rows: Vec<(&str, &str, &str)> = DEV_ROUTE_TABLE
        .iter()
        .map(|route| (route.method, route.template, route.scope))
        .collect();
    assert_eq!(rows, server_rows);
    assert_eq!(
        pr7846_pending,
        BTreeSet::from([
            ("POST", "/v1/workspaces/{ws}/work-items"),
            ("POST", "/v1/workspaces/{ws}/work-items/{number}/close"),
            // Did not exist at PR #7846.
            ("POST", "/v1/workspaces/{ws}/work-items/{number}/report"),
            ("POST", "/v1/workspaces/{ws}/work-items/take"),
            ("POST", "/v1/workspaces/{ws}/work-items/{number}/hand-off"),
        ])
    );
    assert_eq!(engine_pending, NOT_YET_A_COMMAND.into_iter().collect());
    assert_eq!(rows.len() - engine_pending.len(), Route::ALL.len());
    for scope in DEV_SCOPES {
        assert!(current.contains(scope), "missing scope {scope}");
    }
    assert!(current.contains(&format!(
        "| {} | {} | {} | {} (",
        DEV_ROUTE_TABLE.len(),
        DEV_SCOPES.len(),
        Route::ALL.len(),
        NOT_YET_A_COMMAND.len(),
    )));
    assert!(current.contains(&format!(
        "| {} (`DEV_SCOPES` 전부) |",
        REQUESTED_SCOPES.len()
    )));

    // Relative Markdown links in the appended section: verify every `server-rust/` target on
    // disk inside `server-rust/`, and pin the non-`server-rust/` relative targets without reading
    // files outside `server-rust/`.
    let mut server_rust_links = BTreeSet::new();
    let mut external_links = BTreeSet::new();
    let mut rest = current;
    while let Some((_, after_open)) = rest.split_once("](") {
        let (target, tail) = after_open.split_once(')').expect("closing link paren");
        rest = tail;
        if target.starts_with("http://")
            || target.starts_with("https://")
            || target.starts_with('#')
        {
            continue;
        }
        let path_part = target.split('#').next().unwrap_or(target);
        assert!(
            !path_part.is_empty()
                && !path_part.starts_with('/')
                && !path_part.contains('\\')
                && !path_part.chars().any(char::is_whitespace),
            "malformed relative doc link: {target}"
        );
        if let Some(rel) = path_part.strip_prefix("../../server-rust/") {
            assert!(
                server_rust_root.join(rel).is_file(),
                "broken server-rust doc link: {target}"
            );
            server_rust_links.insert(rel);
        } else {
            external_links.insert(path_part);
        }
    }
    assert_eq!(
        server_rust_links,
        BTreeSet::from([
            "crates/momo-auth/src/dev_token.rs",
            "bins/oort-cli/src/api.rs",
            "bins/oort-cli/src/login.rs",
            "bins/oort-cli/tests/wire_constants.rs",
            "crates/momo-mcp/src/human.rs",
            "bins/momo-server/src/routes/work_item_list.rs",
            "bins/momo-server/src/routes/work_items.rs",
        ])
    );
    assert_eq!(
        external_links,
        BTreeSet::from([
            "../adr/0216-oort-cli-terminal-access.md",
            "openapi.yaml",
            "../../clients/web/src/features/settings/DevAccessCreateForm.tsx",
            "../../packages/momo-core/src/features/cliLogin/consent.ts",
            "../../packages/momo-core/src/features/auth/devAccessModel.ts",
            "../../packages/momo-core/src/features/workItems/model.ts",
        ])
    );

    // Zero live-credential examples anywhere in the contract document.
    for forbidden in [
        format!("{DEV_TOKEN_PREFIX}."),
        format!("{DEV_REFRESH_PREFIX}."),
        "momo_agent_v1.".to_string(),
        "momo_pair_v1.".to_string(),
        "Authorization: Bearer ".to_string(),
    ] {
        assert!(
            !doc.contains(&forbidden),
            "credential pattern found in doc: {forbidden}"
        );
    }
}
