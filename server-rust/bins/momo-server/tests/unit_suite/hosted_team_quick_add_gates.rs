//! #7505 (ADR-0162 증보 17, AI-E1) — static/offline contract guards for admin
//! channel quick-add of already-connected team hosted agents.
//!
//! Guards:
//! 1. `hosted-quick-add-preview-lockdown` block is byte-identical across
//!    `infra/rust/sql/bootstrap_roles.sql`, `infra/rust/sql/bootstrap_runtime_roles.sql`,
//!    and any landed `*_hosted_quick_add_preview_consumption.sql` migration.
//! 2. `routes/hosted_team_quick_add.rs` reuses `grant_hosted_channels_in_tx` (zero
//!    direct `UPDATE hosted_agent_connection`), checks `FullPersonSession`, takes
//!    `lock_in_place_grant_slot_in_tx`, uses `with_tenant_tx_prelude` (rollback
//!    on refusal), never reads `detected_client_name`/`detected_client_version`,
//!    and never writes `agent_run`/`agent_job`/`hosted_inbox`.
//! 3. `docs/api/openapi.yaml` and `docs/planning/ENGINE_HANDOFF.md` name both
//!    routes, `Cache-Control: no-store`, `additionalProperties: false`, and every
//!    closed refusal code in `routes::hosted_team_quick_add`.

use std::fs;
use std::path::{Path, PathBuf};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .expect("repo root")
}

fn extract_marked_block<'a>(text: &'a str, begin: &str, end: &str, label: &str) -> &'a str {
    let start = text
        .find(begin)
        .unwrap_or_else(|| panic!("{label}: missing marker `{begin}`"));
    let tail = &text[start..];
    let stop = tail
        .find(end)
        .unwrap_or_else(|| panic!("{label}: missing marker `{end}`"));
    &tail[..stop + end.len()]
}

#[test]
fn hosted_quick_add_preview_lockdown_block_is_identical_across_bootstrap_and_migration() {
    const BEGIN: &str = "-- BEGIN hosted-quick-add-preview-lockdown";
    const END: &str = "-- END hosted-quick-add-preview-lockdown";

    let root = repo_root();
    let bootstrap_roles =
        fs::read_to_string(root.join("infra/rust/sql/bootstrap_roles.sql")).unwrap();
    let bootstrap_runtime =
        fs::read_to_string(root.join("infra/rust/sql/bootstrap_runtime_roles.sql")).unwrap();

    let roles_block = extract_marked_block(&bootstrap_roles, BEGIN, END, "bootstrap_roles.sql");
    let runtime_block = extract_marked_block(
        &bootstrap_runtime,
        BEGIN,
        END,
        "bootstrap_runtime_roles.sql",
    );
    assert_eq!(
        roles_block, runtime_block,
        "bootstrap_roles.sql and bootstrap_runtime_roles.sql lockdown blocks must be byte-identical"
    );
    assert!(roles_block.contains("hosted_quick_add_preview_consumption"));
    assert!(roles_block.contains("ARRAY['SELECT', 'INSERT', 'DELETE']"));
    assert!(!roles_block.contains("BYPASSRLS"));

    // Once planner places the migration in server/Migrations/, verify 3-way byte equality too.
    let migrations_dir = root.join("server/Migrations");
    for entry in fs::read_dir(&migrations_dir).expect("read server/Migrations") {
        let path = entry.expect("entry").path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.contains("hosted_quick_add_preview_consumption") && name.ends_with(".sql") {
            let mig_text = fs::read_to_string(&path).unwrap();
            let mig_block = extract_marked_block(&mig_text, BEGIN, END, name);
            assert_eq!(
                roles_block, mig_block,
                "migration {name} lockdown block must be byte-identical to bootstrap_roles.sql"
            );
            assert!(mig_text.contains("ENABLE ROW LEVEL SECURITY"));
            assert!(mig_text.contains("FORCE ROW LEVEL SECURITY"));
            assert!(mig_text.contains("app.workspace_id"));
            assert!(!mig_text.contains("SECURITY DEFINER"));
        }
    }
}

#[test]
fn hosted_team_quick_add_route_preserves_single_writer_session_lock_and_zero_job_invariants() {
    let root = repo_root();
    let route_src = fs::read_to_string(
        root.join("server-rust/bins/momo-server/src/routes/hosted_team_quick_add.rs"),
    )
    .unwrap();
    let prod = route_src.split("#[cfg(test)]").next().unwrap_or(&route_src);

    // Must reuse the existing single writer `grant_hosted_channels_in_tx` (ADR-0186 V5).
    assert!(prod.contains("grant_hosted_channels_in_tx("));
    assert!(
        !prod.contains("UPDATE hosted_agent_connection"),
        "quick-add route must never directly UPDATE hosted_agent_connection"
    );

    // Must enforce FullPersonSession, in-place grant advisory lock, and rollback-capable tenant tx.
    assert!(prod.contains("FullPersonSession"));
    assert!(prod.contains("lock_in_place_grant_slot_in_tx("));
    assert!(prod.contains("active_workspace_role_for_update("));
    assert!(prod.contains("with_tenant_tx_prelude("));
    assert!(prod.contains("no_store_middleware"));

    // Must never read external clientInfo or create runs/jobs/inbox/read-grants/team-memory.
    for forbidden in [
        "detected_client_name",
        "detected_client_version",
        "INSERT INTO agent_run",
        "INSERT INTO agent_job",
        "INSERT INTO hosted_inbox",
        "INSERT INTO outbox",
        "INSERT INTO agent_channel_read_grant",
        "INSERT INTO agent_team_memory_grant",
        "INSERT INTO hosted_channel_call_policy",
    ] {
        assert!(
            !prod.contains(forbidden),
            "quick-add route must not contain `{forbidden}`"
        );
    }
}

#[test]
fn openapi_and_engine_handoff_cover_both_routes_and_all_closed_refusal_codes() {
    use momo_server::routes::hosted_team_quick_add as qa;

    let root = repo_root();
    let openapi = fs::read_to_string(root.join("docs/api/openapi.yaml")).unwrap();
    let handoff = fs::read_to_string(root.join("docs/planning/ENGINE_HANDOFF.md")).unwrap();

    for needle in [
        "/v1/workspaces/{workspaceId}/channels/{channelId}/hosted-team-agents/addable:",
        "/v1/workspaces/{workspaceId}/channels/{channelId}/hosted-team-agents/{connectionId}/approve:",
        "operationId: listAddableHostedTeamAgents",
        "operationId: approveHostedTeamAgentQuickAdd",
        "ApproveHostedTeamAgentQuickAddRequest",
        "ApproveHostedTeamAgentQuickAddResponse",
        "ListAddableHostedTeamAgentsResponse",
        "Cache-Control",
        "no-store",
    ] {
        assert!(openapi.contains(needle), "openapi.yaml missing `{needle}`");
    }

    for code in [
        qa::CODE_INVALID_REQUEST,
        qa::CODE_FORBIDDEN,
        qa::CODE_NOT_FOUND,
        qa::CODE_HOSTED_DELIVERY_DISABLED,
        qa::CODE_CHANNEL_NOT_ELIGIBLE_QUICK_ADD,
        qa::CODE_PERSONAL_CONNECTION_REQUIRES_SEAT_REQUEST,
        momo_agent::CODE_CLASSIFICATION_PENDING,
        qa::CODE_CONNECTION_NOT_READY,
        qa::CODE_SCOPE_COMBINATION_NOT_ELIGIBLE,
        qa::CODE_READ_TIER_UNRESOLVABLE,
        qa::CODE_ALREADY_SEATED,
        qa::CODE_CHANNEL_LIMIT_REACHED,
        qa::CODE_PENDING_APPROVAL_EXISTS,
        qa::CODE_APPROVAL_PREVIEW_EXPIRED,
        qa::CODE_APPROVAL_PREVIEW_REUSED,
        qa::CODE_APPROVAL_PREVIEW_STALE,
    ] {
        assert!(
            openapi.contains(code),
            "openapi.yaml must document refusal code `{code}`"
        );
        assert!(
            handoff.contains(code),
            "ENGINE_HANDOFF.md must document refusal code `{code}`"
        );
    }

    for needle in [
        "hosted-team-agents/addable",
        "hosted-team-agents/{connection}/approve",
        "jobsEnqueued",
        "MOMO_HOSTED_QUICK_ADD_ENABLED",
    ] {
        assert!(
            handoff.contains(needle),
            "ENGINE_HANDOFF.md missing `{needle}`"
        );
    }
}

fn strip_rust_comments(src: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut rest = src;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("//") {
            match after.find('\n') {
                Some(nl) => {
                    out.push('\n');
                    rest = &after[nl + 1..];
                }
                None => break,
            }
        } else if let Some(after) = rest.strip_prefix("/*") {
            match after.find("*/") {
                Some(end) => rest = &after[end + 2..],
                None => break,
            }
        } else {
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            rest = &rest[ch.len_utf8()..];
        }
    }
    out
}

fn extract_channel_is_confidential_body(prod: &str) -> &str {
    let fn_start = prod
        .find("fn channel_is_confidential(")
        .expect("hosted_team_quick_add.rs must define fn channel_is_confidential");
    let after_sig = &prod[fn_start..];
    let brace_open = after_sig
        .find('{')
        .expect("fn channel_is_confidential must have a body");
    let body_slice = &after_sig[brace_open..];
    let mut depth = 0usize;
    for (idx, ch) in body_slice.char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return &body_slice[..=idx];
                }
            }
            _ => {}
        }
    }
    panic!("unbalanced braces in fn channel_is_confidential");
}

fn verify_confidential_predicate_wired(
    landed_columns: &[(String, String)],
    fn_body: &str,
) -> Result<(), String> {
    if landed_columns.is_empty() {
        return Ok(());
    }
    let code = strip_rust_comments(fn_body);
    let compact: String = code.chars().filter(|c| !c.is_whitespace()).collect();
    if compact == "{Ok(false)}" || compact == "{false}" {
        return Err(format!(
            "ADR-0231 confidential schema landed ({landed_columns:?}), \
             but channel_is_confidential still returns constant false"
        ));
    }
    let code_lower = code.to_ascii_lowercase();
    if !code_lower.contains("select") {
        return Err(format!(
            "ADR-0231 confidential schema landed ({landed_columns:?}), \
             but channel_is_confidential does not execute a SELECT query"
        ));
    }
    let reads_any = landed_columns.iter().any(|(table, col)| {
        let table_lower = table.to_ascii_lowercase();
        let col_lower = col.to_ascii_lowercase();
        if table_lower == "channel" {
            code_lower.contains(&col_lower)
        } else {
            code_lower.contains(&table_lower)
                && (col_lower == "channel_id" || code_lower.contains(&col_lower))
        }
    });
    if !reads_any {
        return Err(format!(
            "ADR-0231 confidential schema landed ({landed_columns:?}), \
             but channel_is_confidential does not read the landed confidential column/table"
        ));
    }
    Ok(())
}

fn detect_adr_0231_confidential_ddl_in_migrations(migrations_dir: &Path) -> Vec<(String, String)> {
    let mut found = Vec::new();
    for entry in fs::read_dir(migrations_dir).expect("read server/Migrations") {
        let path = entry.expect("entry").path();
        if path.extension().and_then(|e| e.to_str()) != Some("sql") {
            continue;
        }
        let sql = fs::read_to_string(&path).expect("read migration");
        for line in sql.lines() {
            let uncommented = line.split("--").next().unwrap_or("");
            let lower = uncommented.to_ascii_lowercase();
            if lower.contains("create table") && lower.contains("channel_file_policy") {
                found.push((
                    "channel_file_policy".to_string(),
                    "channel_id".to_string(),
                ));
            }
            if let Some(idx) = lower.find("add column") {
                let after_add = &lower[idx + "add column".len()..];
                let tokens: Vec<&str> = after_add.split_whitespace().collect();
                let col_token = if tokens.starts_with(&["if", "not", "exists"]) {
                    tokens.get(3).copied()
                } else {
                    tokens.first().copied()
                };
                if let Some(col) = col_token {
                    let col_clean = col.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_');
                    if col_clean.contains("confidential") {
                        found.push(("channel".to_string(), col_clean.to_string()));
                    }
                }
            }
        }
    }
    found.sort();
    found.dedup();
    found
}

#[test]
fn hosted_team_quick_add_confidential_predicate_is_centralized_and_guarded() {
    let root = repo_root();
    let route_src = fs::read_to_string(
        root.join("server-rust/bins/momo-server/src/routes/hosted_team_quick_add.rs"),
    )
    .unwrap();
    let prod = route_src.split("#[cfg(test)]").next().unwrap_or(&route_src);

    // Must NOT inline `let is_confidential = false` constants in list_addable / approve.
    assert!(
        !prod.contains("let is_confidential = false"),
        "hosted_team_quick_add.rs must centralize confidential check in channel_is_confidential"
    );

    // Must define `channel_is_confidential` with ADR-0231 note and call it from BOTH handlers.
    let fn_pos = prod
        .find("fn channel_is_confidential(")
        .expect("missing fn channel_is_confidential");
    let comment_window = &prod[fn_pos.saturating_sub(600)..fn_pos];
    assert!(
        comment_window.contains("ADR-0231"),
        "channel_is_confidential must carry an ADR-0231 comment"
    );

    let list_start = prod
        .find("pub async fn list_addable(")
        .expect("missing list_addable");
    let approve_start = prod
        .find("pub async fn approve(")
        .expect("missing approve");
    let list_body = &prod[list_start..approve_start];
    let approve_body = &prod[approve_start..];
    assert!(
        list_body.contains("channel_is_confidential("),
        "list_addable must call channel_is_confidential"
    );
    assert!(
        approve_body.contains("channel_is_confidential("),
        "approve must call channel_is_confidential"
    );

    // Check current migrations against `channel_is_confidential` body.
    let fn_body = extract_channel_is_confidential_body(prod);
    let landed = detect_adr_0231_confidential_ddl_in_migrations(&root.join("server/Migrations"));
    verify_confidential_predicate_wired(&landed, fn_body).unwrap_or_else(|msg| panic!("{msg}"));

    // Negative self-test: if ADR-0231 lands `channel.is_confidential` or `channel_file_policy`,
    // the guard MUST fail RED on constant `Ok(false)` (even if comments mention the column name)
    // and pass GREEN once the function executes a SELECT reading that column/table.
    let fake_channel_col = vec![("channel".to_string(), "is_confidential".to_string())];
    let fake_policy_tbl = vec![(
        "channel_file_policy".to_string(),
        "is_confidential".to_string(),
    )];
    if landed.is_empty() {
        assert!(verify_confidential_predicate_wired(&fake_channel_col, fn_body).is_err());
        assert!(verify_confidential_predicate_wired(&fake_policy_tbl, fn_body).is_err());
    }
    let comment_spoof = "{\n    // SELECT is_confidential FROM channel\n    Ok(false)\n}";
    assert!(verify_confidential_predicate_wired(&fake_channel_col, comment_spoof).is_err());

    let wired_channel = "{\n    sqlx::query_scalar(\"SELECT is_confidential FROM channel WHERE workspace_id = $1 AND id = $2\").fetch_one(conn).await\n}";
    assert!(verify_confidential_predicate_wired(&fake_channel_col, wired_channel).is_ok());

    let wired_policy = "{\n    sqlx::query_scalar(\"SELECT COALESCE(is_confidential, false) FROM channel_file_policy WHERE workspace_id = $1 AND channel_id = $2\").fetch_optional(conn).await\n}";
    assert!(verify_confidential_predicate_wired(&fake_policy_tbl, wired_policy).is_ok());
}

#[test]
fn hosted_team_quick_add_pending_with_owner_returns_classification_pending_to_owner_and_404_to_others()
{
    use momo_server::routes::hosted_team_quick_add::{
        evaluate_target_classification_for_quick_add, TargetClassificationVerdict,
    };
    use uuid::Uuid;

    let owner = Uuid::from_u128(0x11);
    let other_admin = Uuid::from_u128(0x22);

    // Unclassified (classification=None) with an owner:
    // - owner -> ClassificationPending (409 classification_pending, NOT 409 personal)
    // - non-owner -> HiddenNotFound (404 not_found, existence does not leak)
    assert_eq!(
        evaluate_target_classification_for_quick_add(
            None,
            Some("pending"),
            None,
            Some(owner),
            owner,
        ),
        TargetClassificationVerdict::ClassificationPending
    );
    assert_eq!(
        evaluate_target_classification_for_quick_add(
            None,
            Some("pending"),
            None,
            Some(owner),
            other_admin,
        ),
        TargetClassificationVerdict::HiddenNotFound
    );

    // Unclassified without an owner -> ClassificationPending for any admin.
    assert_eq!(
        evaluate_target_classification_for_quick_add(
            None,
            Some("pending"),
            None,
            None,
            other_admin,
        ),
        TargetClassificationVerdict::ClassificationPending
    );

    // Confirmed personal -> OwnPersonal for owner (409 personal), HiddenNotFound for non-owner (404).
    assert_eq!(
        evaluate_target_classification_for_quick_add(
            Some("personal"),
            Some("classified"),
            Some(owner),
            Some(owner),
            owner,
        ),
        TargetClassificationVerdict::OwnPersonal
    );
    assert_eq!(
        evaluate_target_classification_for_quick_add(
            Some("personal"),
            Some("classified"),
            Some(owner),
            Some(owner),
            other_admin,
        ),
        TargetClassificationVerdict::HiddenNotFound
    );

    // Confirmed team -> ConfirmedTeam for both owner and other admins.
    assert_eq!(
        evaluate_target_classification_for_quick_add(
            Some("team"),
            Some("classified"),
            None,
            Some(owner),
            other_admin,
        ),
        TargetClassificationVerdict::ConfirmedTeam
    );

    // Ensure route production code delegates to `evaluate_target_classification_for_quick_add`
    // and no longer classifies `(classification.is_none() && owner_human_id.is_some())` as personal.
    let root = repo_root();
    let route_src = fs::read_to_string(
        root.join("server-rust/bins/momo-server/src/routes/hosted_team_quick_add.rs"),
    )
    .unwrap();
    let prod = route_src.split("#[cfg(test)]").next().unwrap_or(&route_src);
    assert!(prod.contains("evaluate_target_classification_for_quick_add("));
    assert!(!prod.contains("classification.is_none() && owner_human_id.is_some()"));
}
