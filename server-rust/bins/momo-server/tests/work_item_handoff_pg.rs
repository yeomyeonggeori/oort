//! #6499 (ADR-0222 증보 2026-12-02 F1 · ADR-0229 R61 · R62 · R71) — 담당자가 공간을 떠난 열린
//! 일감의 인계 ① (인계 대기 · 홈 채널 관리자 알림 · 무관리자 채널 안내 · 다시 맡기기 · 보류 질문).
//!
//! | test | Acceptance | revert that makes it red |
//! |---|---|---|
//! | `handoff_lockdown_blocks_match_across_both_role_files` (no DB) | RLS·역할 잠금 동기화 | `bootstrap_roles.sql` 또는 `bootstrap_runtime_roles.sql`의 `work-item-handoff-lockdown` 블록을 한쪽만 고침 |
//! | `openapi_spec_declares_work_item_handoff_routes_and_schemas` (no DB) | OpenAPI 가산 | `docs/api/openapi.yaml`에서 새 경로·스키마·409를 뺌 |
//! | `submit_work_item_question_has_no_unwired_production_callers` (no DB) | #6534 #3 | 제품 `src/`에 `submit_work_item_question_in_tx` 호출·import를 더하거나 문서 주석의 보안 전제 조건을 지움 |
//! | `submit_work_item_question_guard_scanner_catches_production_calls_and_ignores_comments_and_tests` (no DB) | #6534 #3 스캐너 검증 | 정적 스캐너의 주석/`#[cfg(test)]`/식별자 경계 처리를 깸 |
//! | `departure_creates_handoffs_only_for_open_items_across_two_channels_and_skips_closed` | #1 | `record_departure_handoffs_in_tx`의 `state = 'open'` 또는 퇴장·내보내기 호출을 뺌 |
//! | `duplicate_departure_and_concurrent_reassignment_preserve_max_one_pending_and_max_one_notification` | #2 | `work_item FOR UPDATE`, `ON CONFLICT DO NOTHING`, 또는 유니크 제약을 뺌 |
//! | `two_channel_admins_only_receive_own_channel_notifications_and_outside_admin_gets_zero` | #3 (변조 핀) | `is_eligible_handoff_recipient`의 `if !candidate.in_home_channel { return false; }`를 지움 |
//! | `channel_without_eligible_manager_posts_one_title_free_notice_and_completes_departure` | #4 · #6534 #4 | 무관리자 채널 안내 한 줄 분기를 지우거나 글쓴이를 떠난 멤버로 되돌리거나 본문/props에 제목을 넣음 |
//! | `manual_reassignment_r71_rules_and_refusals_with_zero_auto_assign` | #5 | `may_reassign_work_item`의 R71 분기·`close`의 기존 `may_steer_in_tx`·담당자 자격 검사를 깸 |
//! | `losing_home_channel_membership_before_reassignment_hides_title_and_refuses_write` | #6 | `VISIBLE_ITEM` 또는 알림 읽기의 `membership.left_at IS NULL` 조인을 뺌 |
//! | `held_question_sends_zero_before_handoff_and_once_to_new_assignee_with_fresh_deadline` | #7 | `submit_work_item_question_in_tx`의 보류 분기, `resolve_handoff_and_release_questions_in_tx`, 또는 `clock_timestamp()` 기한 계산을 뺌 |
//! | `channel_leave_suspend_and_guest_demotion_create_zero_handoffs` | #8 | `leave_channel`/`suspend`/`change_workspace_role`에서 인계를 잘못 시작함 |
//! | `switch_off_dispatches_zero_preserves_existing_and_reenable_dedupes_by_departure_id` | #9 | `AppState::new` 기본 꺼짐, `!notifications_enabled` 조기 반환, 또는 `departure_id` 중복 제거를 뺌 |
//! | `two_workspaces_isolate_handoffs_notifications_and_rls_force` | #10 | `FORCE ROW LEVEL SECURITY`, `ws_isolation`, 또는 `work-item-handoff-lockdown`을 뺌 |
//! | `concurrent_departure_and_assignment_leave_zero_orphaned_open_work_items` | #6534 #1 (변조 핀) | `lock_member_for_handoff_serialization_in_tx`의 `FOR SHARE`를 뺌 |
//! | `concurrent_sole_manager_and_assignee_departure_posts_system_fallback_notice` | #6534 #2 · #4 | `eligible_handoff_recipients_in_tx`의 `FOR SHARE`, `ensure_no_admin_notices_for_channels_losing_manager_in_tx`, 또는 시스템 글쓴이를 뺌 |
//! | `sole_manager_channel_leave_or_demotion_posts_one_notice_without_deadlock` | #6564 #2 | 채널 나가기·채널 제거·채널/공간 역할 강등의 `ensure_no_admin_notices_after_manager_loss_in_tx` 호출 또는 `L0→L1→L2→L3→L4` 잠금 순서를 뺌 |
//! | `fallback_notice_savepoint_propagates_lock_timeout_and_skips_missing_seq` | #6564 #3 | `post_no_admin_channel_notice_guarded_in_tx`에서 `retryable_lock_sqlstate` 전파 분기를 뺌 |
//! | `submit_work_item_question_relocks_when_assignee_changes_concurrently` | #6564 #4 | `submit_work_item_question_in_tx`의 SAVEPOINT 재잠금 루프를 빼고 미잠금 조회로 되돌림 |
//! | `system_author_is_excluded_from_admin_agent_usage_and_workspace_roster` | #6564 #5 | `usage.rs`/`load_agent_read_facts_in_tx`의 `JOIN agent` 또는 `list_workspace_roster`의 `JOIN workspace_membership`을 뺌 |
//! | `sole_manager_channel_leave_and_concurrent_send_never_deadlock` | #6564 H1 | `leave_channel_in_tx`의 `FOR NO KEY UPDATE OF c`를 `FOR UPDATE OF ms, c`로 되돌리거나 `load_target`의 `FOR NO KEY UPDATE OF m`을 `FOR UPDATE OF wm, m`으로 되돌림 (`message` FK `FOR KEY SHARE`와 `channel_seq`가 순환 교착 `40P01`) |
//!
//! `#[ignore]` — 격리 PostgreSQL (`DATABASE_URL`)에 신규 `work_item_handoff` migration과
//! `bootstrap_roles.sql`을 적용한 뒤 실행한다:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!   --test work_item_handoff_pg -- --ignored --test-threads=1
//! ```

#![allow(dead_code)]

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, OnceLock};

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::{with_tenant_tx, PgPool};
use momo_server::routes::work_item_handoffs::{
    ensure_no_admin_notices_after_manager_loss_in_tx, handoff_system_author_member_id,
    is_eligible_work_item_assignee_in_tx, lock_member_for_handoff_serialization_in_tx,
    record_departure_handoffs_in_tx, retryable_lock_sqlstate, submit_work_item_question_in_tx,
    DepartureKind, NewWorkItemQuestion, WorkItemQuestionRejected, WorkItemQuestionSubmission,
    DEFAULT_QUESTION_RESPONSE_TTL_SECONDS, HANDOFF_NOTICE_PROPS_KIND,
    HANDOFF_NO_ADMIN_CHANNEL_NOTICE, HANDOFF_SYSTEM_AUTHOR_DISPLAY_NAME,
    WORK_ITEM_HANDOFF_NOTIFIED_EVENT,
};
use momo_server::{build_app, AppState};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "work-item-handoff-pg-signing-secret";
const TEST_PASSWORD: &str = "work-item-handoff-pg-password";

// ---------------------------------------------------------------------------
// No-DB contract & lockdown invariants (run in default `cargo test`)
// ---------------------------------------------------------------------------

#[test]
fn handoff_lockdown_blocks_match_across_both_role_files() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let begin = "-- BEGIN work-item-handoff-lockdown";
    let end = "-- END work-item-handoff-lockdown";

    let extract = |relative: &str| -> String {
        let text = std::fs::read_to_string(repo_root.join(relative))
            .unwrap_or_else(|e| panic!("read {relative}: {e}"));
        let start = text
            .find(begin)
            .unwrap_or_else(|| panic!("{relative} is missing `{begin}`"));
        let stop = text[start..]
            .find(end)
            .map(|offset| start + offset + end.len())
            .unwrap_or_else(|| panic!("{relative} is missing `{end}`"));
        if let Some(last_all_tables) = text.rfind("ON ALL TABLES IN SCHEMA public") {
            assert!(
                start > last_all_tables,
                "{relative}: work-item-handoff-lockdown must come after every ALL TABLES grant"
            );
        }
        text[start..stop].to_string()
    };

    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "work-item-handoff-lockdown must be byte-for-byte identical in bootstrap_roles.sql and bootstrap_runtime_roles.sql"
    );
    for table in [
        "work_item_handoff",
        "work_item_handoff_notification",
        "work_item_held_question",
    ] {
        assert!(dev.contains(table), "lockdown block must name {table}");
    }
}

#[test]
fn openapi_spec_declares_work_item_handoff_routes_and_schemas() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let spec = std::fs::read_to_string(repo_root.join("docs/api/openapi.yaml"))
        .expect("read docs/api/openapi.yaml");
    for needle in [
        "/v1/workspaces/{workspaceId}/work-item-handoffs:",
        "operationId: listWorkItemHandoffs",
        "/v1/workspaces/{workspaceId}/work-item-handoffs/notifications:",
        "operationId: listWorkItemHandoffNotifications",
        "WorkItemPendingHandoff:",
        "WorkItemHandoffItem:",
        "WorkItemHandoffListResponse:",
        "WorkItemHandoffNotificationItem:",
        "WorkItemHandoffNotificationListResponse:",
    ] {
        assert!(spec.contains(needle), "openapi.yaml is missing `{needle}`");
    }
}

/// Find every production (non-comment, non-string, non-`#[cfg(test)]`) identifier occurrence of
/// `needle` in a Rust source file. Returns `(1-based line number, trimmed line text)`.
fn find_production_identifier_hits(source: &str, needle: &str) -> Vec<(usize, String)> {
    let lines: Vec<&str> = source.lines().collect();
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut hits = Vec::new();
    let mut i = 0usize;
    let mut line = 1usize;
    let mut block_comment_depth = 0usize;
    let mut in_cfg_test_attr = false;
    let mut skip_test_item = false;
    let mut test_block_depth = 0usize;

    let is_ident_byte = |b: u8| b.is_ascii_alphanumeric() || b == b'_';

    while i < len {
        let b = bytes[i];

        if b == b'\n' {
            line += 1;
            i += 1;
            continue;
        }

        // Inside nested `/* ... */` block comment.
        if block_comment_depth > 0 {
            if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
                block_comment_depth += 1;
                i += 2;
            } else if b == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
                block_comment_depth -= 1;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }

        // Line comment `// ...` (including `///` doc comments).
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        // Block comment start `/*`.
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            block_comment_depth = 1;
            i += 2;
            continue;
        }

        // Raw string literal: `r"..."`, `r#"..."#`, `br#"..."#`.
        if (b == b'r' || (b == b'b' && i + 1 < len && bytes[i + 1] == b'r'))
            && (i == 0 || !is_ident_byte(bytes[i - 1]))
        {
            let start_r = if b == b'b' { i + 1 } else { i };
            let mut j = start_r + 1;
            while j < len && bytes[j] == b'#' {
                j += 1;
            }
            if j < len && bytes[j] == b'"' {
                let hashes = j - (start_r + 1);
                j += 1;
                while j < len {
                    if bytes[j] == b'\n' {
                        line += 1;
                    }
                    if bytes[j] == b'"' {
                        let mut k = j + 1;
                        while k < len && k - (j + 1) < hashes && bytes[k] == b'#' {
                            k += 1;
                        }
                        if k - (j + 1) == hashes {
                            j = k;
                            break;
                        }
                    }
                    j += 1;
                }
                i = j;
                continue;
            }
        }

        // Normal string literal `"..."` (or `b"..."`).
        if b == b'"' {
            i += 1;
            while i < len {
                if bytes[i] == b'\n' {
                    line += 1;
                }
                if bytes[i] == b'\\' {
                    i += 1;
                    if i < len {
                        if bytes[i] == b'\n' {
                            line += 1;
                        }
                        i += 1;
                    }
                    continue;
                }
                if bytes[i] == b'"' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }

        // Char literal `'x'` / `'\n'` / `'\''` (leave lifetimes like `'a` alone).
        if b == b'\'' {
            if i + 2 < len && bytes[i + 1] == b'\\' {
                let mut j = i + 2;
                while j < len && bytes[j] != b'\'' && bytes[j] != b'\n' {
                    j += 1;
                }
                if j < len && bytes[j] == b'\'' {
                    i = j + 1;
                    continue;
                }
            } else if i + 2 < len && bytes[i + 2] == b'\'' {
                i += 3;
                continue;
            }
            i += 1;
            continue;
        }

        // Track `#[cfg(test)]` attributes and skip their immediately attached item or block.
        if test_block_depth > 0 {
            if b == b'{' {
                test_block_depth += 1;
            } else if b == b'}' {
                test_block_depth -= 1;
            }
            i += 1;
            continue;
        }

        if b == b'#' && i + 1 < len && bytes[i + 1] == b'[' {
            let attr_start = i;
            let mut j = i + 2;
            let mut bracket_depth = 1usize;
            while j < len && bracket_depth > 0 {
                if bytes[j] == b'\n' {
                    line += 1;
                } else if bytes[j] == b'[' {
                    bracket_depth += 1;
                } else if bytes[j] == b']' {
                    bracket_depth -= 1;
                }
                j += 1;
            }
            let attr_compact: String = source[attr_start..j]
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect();
            if attr_compact == "#[cfg(test)]" {
                in_cfg_test_attr = true;
            }
            i = j;
            continue;
        }

        if in_cfg_test_attr {
            if b == b'{' {
                in_cfg_test_attr = false;
                skip_test_item = false;
                test_block_depth = 1;
                i += 1;
                continue;
            }
            if b == b';' {
                in_cfg_test_attr = false;
                skip_test_item = false;
                i += 1;
                continue;
            }
            if !b.is_ascii_whitespace() {
                skip_test_item = true;
            }
        }

        if skip_test_item {
            if b == b'{' {
                skip_test_item = false;
                in_cfg_test_attr = false;
                test_block_depth = 1;
            } else if b == b';' {
                skip_test_item = false;
                in_cfg_test_attr = false;
            }
            i += 1;
            continue;
        }

        if is_ident_byte(b) {
            let start = i;
            while i < len && is_ident_byte(bytes[i]) {
                i += 1;
            }
            if &source[start..i] == needle {
                let text = lines
                    .get(line.saturating_sub(1))
                    .copied()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                hits.push((line, text));
            }
            continue;
        }

        i += 1;
    }

    hits
}

fn collect_rs_files_under(dir: &std::path::Path, out: &mut Vec<PathBuf>) {
    let entries =
        std::fs::read_dir(dir).unwrap_or_else(|e| panic!("read_dir {}: {e}", dir.display()));
    for entry in entries {
        let entry = entry.expect("dir entry");
        let path = entry.path();
        if path.is_dir() {
            collect_rs_files_under(&path, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

/// #6534 Acceptance #3 (static guard): `submit_work_item_question_in_tx` performs no caller
/// authorization on its own and currently has zero production callers. This test turns RED if any
/// production `src/` file adds a call or import to `submit_work_item_question_in_tx`, or if its
/// doc comment drops the security preconditions. When wiring E6 question submission to a route or
/// agent tool, verify caller = run's agent/requester + home-channel access, obtain security
/// review, and replace this static guard with positive and negative authorization tests.
#[test]
fn submit_work_item_question_has_no_unwired_production_callers() {
    let server_rust = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."));
    let mut prod_files = Vec::new();
    for group in ["bins", "crates"] {
        let group_dir = server_rust.join(group);
        for entry in std::fs::read_dir(&group_dir)
            .unwrap_or_else(|e| panic!("read {}: {e}", group_dir.display()))
        {
            let src_dir = entry.expect("crate entry").path().join("src");
            if src_dir.is_dir() {
                collect_rs_files_under(&src_dir, &mut prod_files);
            }
        }
    }
    prod_files.sort();
    assert!(
        !prod_files.is_empty(),
        "scanner must inspect production Rust sources under server-rust/{{bins,crates}}/*/src"
    );

    let mut all_hits: Vec<(String, usize, String)> = Vec::new();
    let mut saw_definition_file = false;

    for path in &prod_files {
        let rel = path
            .strip_prefix(&server_rust)
            .expect("relative path")
            .to_string_lossy()
            .replace('\\', "/");
        if rel == "bins/momo-server/src/routes/work_item_handoffs.rs" {
            saw_definition_file = true;
        }
        let source = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("read {rel}: {e}"));
        for (line_no, text) in
            find_production_identifier_hits(&source, "submit_work_item_question_in_tx")
        {
            all_hits.push((rel.clone(), line_no, text));
        }
    }

    assert!(
        saw_definition_file,
        "scanner must visit bins/momo-server/src/routes/work_item_handoffs.rs"
    );
    assert_eq!(
        all_hits.len(),
        1,
        "submit_work_item_question_in_tx must have ZERO production callers/imports outside its \
         own definition until caller-identity (run agent/requester) and home-channel access \
         checks are wired and security-reviewed (#6534 Acceptance #3); found: {all_hits:#?}"
    );
    assert_eq!(
        all_hits[0].0,
        "bins/momo-server/src/routes/work_item_handoffs.rs"
    );
    assert!(
        all_hits[0]
            .2
            .starts_with("pub async fn submit_work_item_question_in_tx("),
        "only allowed production reference is the function signature itself, got: {:?}",
        all_hits[0]
    );

    // Verify the function's doc comment documents the required security preconditions.
    let handoffs_src = std::fs::read_to_string(
        server_rust.join("bins/momo-server/src/routes/work_item_handoffs.rs"),
    )
    .expect("read work_item_handoffs.rs");
    let lines: Vec<&str> = handoffs_src.lines().collect();
    let def_idx = all_hits[0].1 - 1;
    let mut doc_start = def_idx;
    while doc_start > 0 && lines[doc_start - 1].trim_start().starts_with("///") {
        doc_start -= 1;
    }
    let doc_block = lines[doc_start..def_idx].join("\n");
    for required_clause in [
        "# Security preconditions",
        "input.run_id",
        "input.requested_by",
        "home_channel_id",
        "submit_work_item_question_has_no_unwired_production_callers",
    ] {
        assert!(
            doc_block.contains(required_clause),
            "submit_work_item_question_in_tx doc comment is missing required precondition clause `{required_clause}`"
        );
    }
}

/// Positive + negative self-test for `find_production_identifier_hits` so the Acceptance #3 static
/// guard cannot silently fail to detect a real production call/import or false-trigger on docs/tests.
#[test]
fn submit_work_item_question_guard_scanner_catches_production_calls_and_ignores_comments_and_tests()
{
    let clean_sample = r##"
/// Doc mention [`submit_work_item_question_in_tx`] is allowed.
/* Block comment submit_work_item_question_in_tx() is allowed. */
const MSG: &str = "submit_work_item_question_in_tx";
const RAW: &str = r#"submit_work_item_question_in_tx"#;

#[cfg(test)]
mod tests {
    use super::submit_work_item_question_in_tx;
    fn helper() {
        let _ = submit_work_item_question_in_tx;
    }
}
"##;
    assert!(
        find_production_identifier_hits(clean_sample, "submit_work_item_question_in_tx").is_empty(),
        "comments, strings, and #[cfg(test)] items must not false-trigger"
    );

    let direct_call_sample = r#"
pub async fn handler() {
    let _ = submit_work_item_question_in_tx(conn, ws, input).await;
}
"#;
    assert_eq!(
        find_production_identifier_hits(direct_call_sample, "submit_work_item_question_in_tx")
            .len(),
        1,
        "direct production call must be caught"
    );

    let aliased_import_sample = r#"
use crate::routes::work_item_handoffs::submit_work_item_question_in_tx as ask_question;
pub async fn handler() {
    let _ = ask_question(conn, ws, input).await;
}
"#;
    assert_eq!(
        find_production_identifier_hits(aliased_import_sample, "submit_work_item_question_in_tx")
            .len(),
        1,
        "aliased production import must be caught"
    );

    let post_test_mod_sample = r#"
const SQL: &str = "SELECT 1 \
  FROM work_item \
 WHERE id = $1";
#[cfg(test)]
mod tests {
    fn t() { let _ = submit_work_item_question_in_tx; }
}
pub fn leaked_after_test_mod() {
    let _ = submit_work_item_question_in_tx;
}
"#;
    let post_hits =
        find_production_identifier_hits(post_test_mod_sample, "submit_work_item_question_in_tx");
    assert_eq!(
        post_hits.len(),
        1,
        "production reference placed after a #[cfg(test)] module must still be caught"
    );
    assert_eq!(
        post_hits[0].0, 10,
        "line number must stay exact across backslash-continued multiline strings"
    );
}

// ---------------------------------------------------------------------------
// Isolated PostgreSQL harness (`#[ignore]`)
// ---------------------------------------------------------------------------

async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("set DATABASE_URL to a pgvector/pg18 superuser DB")
}

fn momo_app_password() -> String {
    std::env::var("MOMO_APP_PASSWORD").unwrap_or_else(|_| "momo_app_dev_pw".to_string())
}

async fn superuser_pool() -> PgPool {
    PgPoolOptions::new()
        .max_connections(8)
        .connect(&database_url())
        .await
        .expect("connect to conformance DB as superuser")
}

async fn momo_app_pool() -> PgPool {
    let options: PgConnectOptions = database_url()
        .parse()
        .expect("DATABASE_URL parses as a postgres connect string");
    PgPoolOptions::new()
        .max_connections(12)
        .connect_with(options.username("momo_app").password(&momo_app_password()))
        .await
        .expect("connect as momo_app (run bootstrap_roles.sql first)")
}

fn resolve_psql() -> PathBuf {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("psql");
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    for candidate in [
        "/opt/homebrew/opt/libpq/bin/psql",
        "/usr/local/opt/libpq/bin/psql",
    ] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return path;
        }
    }
    panic!("psql client not found on PATH or Homebrew libpq locations");
}

fn ensure_schema_and_roles() {
    static READY: Mutex<bool> = Mutex::new(false);
    let mut ready = READY.lock().expect("schema lock");
    if *ready {
        return;
    }
    run_migrations(&database_url(), &default_migrations_dir(), SeedMode::None)
        .expect("apply all migrations");
    let path = PathBuf::from(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql/bootstrap_roles.sql"
    ));
    let status = Command::new(resolve_psql())
        .arg(database_url())
        .args(["-v", "ON_ERROR_STOP=1"])
        .arg("--no-psqlrc")
        .arg("--quiet")
        .arg("--single-transaction")
        .arg("-f")
        .arg(path)
        .status()
        .expect("spawn psql for bootstrap_roles.sql");
    assert!(status.success(), "bootstrap_roles.sql failed to apply");
    *ready = true;
}

#[derive(Clone)]
struct Human {
    id: Uuid,
    email: String,
}

async fn seed_workspace(su: &PgPool, hint: &str) -> Uuid {
    let id = Uuid::new_v4();
    let slug = format!("handoff-{hint}-{}", &id.simple().to_string()[..8]);
    let name = format!("Workspace {hint}");
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(&slug)
        .bind(&name)
        .execute(su)
        .await
        .expect("seed workspace");
    id
}

async fn seed_human(su: &PgPool, workspace: Uuid, role: &str, label: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@example.test");
    let handle = format!("u{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(label)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(id)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human auth");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    Human { id, email }
}

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag{}", &agent.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'Helper Agent', $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent workspace_membership");
    agent
}

async fn seed_channel(su: &PgPool, workspace: Uuid, kind: &str, name: &str, creator: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, $3::channel_kind, $4, $5)",
    )
    .bind(id)
    .bind(workspace)
    .bind(kind)
    .bind(name)
    .bind(creator)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    id
}

async fn join_with_role(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role)",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("seed membership");
}

async fn spawn_server(app_pool: PgPool, handoff_notifications_enabled: bool) -> String {
    spawn_server_with_archive(app_pool, handoff_notifications_enabled, false).await
}

async fn spawn_server_with_archive(
    app_pool: PgPool,
    handoff_notifications_enabled: bool,
    channel_archive_enabled: bool,
) -> String {
    let state = AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_work_item_handoff_notifications_enabled(handoff_notifications_enabled)
    .with_channel_archive_enabled(channel_archive_enabled);
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr: SocketAddr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

async fn login(http: &reqwest::Client, base: &str, workspace: Uuid, human: &Human) -> String {
    let response = http
        .post(format!("{base}/v1/auth/login"))
        .json(&json!({
            "email": human.email,
            "password": TEST_PASSWORD,
            "workspace": workspace.to_string(),
        }))
        .send()
        .await
        .expect("login");
    assert_eq!(response.status(), 200, "login succeeds");
    let body: Value = response.json().await.expect("login json");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

async fn call(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    body: Option<&Value>,
) -> (StatusCode, Value) {
    let (status, _, json) = call_with_retry_after(http, method, url, token, body).await;
    (status, json)
}

async fn call_with_retry_after(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    body: Option<&Value>,
) -> (StatusCode, Option<String>, Value) {
    let mut req = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        req = req.json(body);
    }
    let resp = req.send().await.expect("http call");
    let status = resp.status();
    let retry_after = resp
        .headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let json = resp.json().await.unwrap_or(Value::Null);
    (status, retry_after, json)
}

async fn call_bytes(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    body: Option<&Value>,
) -> (StatusCode, String) {
    let mut req = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        req = req.json(body);
    }
    let resp = req.send().await.expect("http call");
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    (status, text)
}

async fn create_item(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    token: &str,
    channel: Uuid,
    title: &str,
) -> (Uuid, i64) {
    let (status, body) = call(
        http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/work-items"),
        token,
        Some(&json!({ "title": title, "homeChannelId": channel })),
    )
    .await;
    assert_eq!(status, 201, "create work item: {body}");
    let id = Uuid::parse_str(body["workItem"]["id"].as_str().expect("id")).expect("uuid");
    let number = body["workItem"]["number"].as_i64().expect("number");
    (id, number)
}

// ---------------------------------------------------------------------------
// Acceptance #1: open items across two channels get 2 pending handoffs, closed gets 0
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn departure_creates_handoffs_only_for_open_items_across_two_channels_and_skips_closed() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a1").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let kicked = seed_human(&su, ws, "member", "Kicked").await;
    let colleague = seed_human(&su, ws, "member", "Colleague").await;

    let ch_a = seed_channel(&su, ws, "private", "channel-a", owner.id).await;
    let ch_b = seed_channel(&su, ws, "private", "channel-b", owner.id).await;
    for ch in [ch_a, ch_b] {
        join_with_role(&su, ws, ch, owner.id, "owner").await;
        join_with_role(&su, ws, ch, leaver.id, "member").await;
        join_with_role(&su, ws, ch, kicked.id, "member").await;
        join_with_role(&su, ws, ch, colleague.id, "member").await;
    }

    let owner_jwt = login(&http, &base, ws, &owner).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let kicked_jwt = login(&http, &base, ws, &kicked).await;

    // Leaver holds two open items (in different home channels) and one closed item.
    let (open_a, _) = create_item(&http, &base, ws, &leaver_jwt, ch_a, "Open Item A").await;
    let (open_b, _) = create_item(&http, &base, ws, &leaver_jwt, ch_b, "Open Item B").await;
    let (closed_a, closed_num) =
        create_item(&http, &base, ws, &leaver_jwt, ch_a, "Closed Item A").await;
    let (status, _) = call(
        &http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/work-items/{closed_num}/close"),
        &leaver_jwt,
        Some(&json!({ "state": "done" })),
    )
    .await;
    assert_eq!(status, 200);

    // Self-leave from workspace.
    let (status, body) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "self-leave succeeds: {body}");

    let handoff_items: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT work_item_id, status, departure_kind \
           FROM work_item_handoff \
          WHERE workspace_id = $1 AND departed_member_id = $2 \
          ORDER BY work_item_id",
    )
    .bind(ws)
    .bind(leaver.id)
    .fetch_all(&su)
    .await
    .expect("query handoffs");
    assert_eq!(
        handoff_items.len(),
        2,
        "exactly two open items get pending handoffs"
    );
    assert!(handoff_items
        .iter()
        .any(|(id, st, k)| *id == open_a && st == "pending" && k == "workspace_left"));
    assert!(handoff_items
        .iter()
        .any(|(id, st, k)| *id == open_b && st == "pending" && k == "workspace_left"));
    assert!(
        !handoff_items.iter().any(|(id, _, _)| *id == closed_a),
        "closed item gets 0 handoffs"
    );

    // Workspace removal (kick) skips already-reassigned and cancelled items, creates for open only.
    let (kick_open, _) = create_item(&http, &base, ws, &kicked_jwt, ch_a, "Kick Open").await;
    let (kick_reassigned, kick_reassigned_num) =
        create_item(&http, &base, ws, &kicked_jwt, ch_a, "Kick Reassigned").await;
    let (kick_cancelled, kick_cancelled_num) =
        create_item(&http, &base, ws, &kicked_jwt, ch_b, "Kick Cancelled").await;
    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{kick_reassigned_num}/assignee"),
        &kicked_jwt,
        Some(&json!({ "memberId": colleague.id })),
    )
    .await;
    assert_eq!(status, 200);
    let (status, _) = call(
        &http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/work-items/{kick_cancelled_num}/close"),
        &kicked_jwt,
        Some(&json!({ "state": "cancelled" })),
    )
    .await;
    assert_eq!(status, 200);

    let (status, body) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/{}", kicked.id),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "member remove succeeds: {body}");

    let kick_handoffs: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT work_item_id, departure_kind \
           FROM work_item_handoff \
          WHERE workspace_id = $1 AND departed_member_id = $2",
    )
    .bind(ws)
    .bind(kicked.id)
    .fetch_all(&su)
    .await
    .expect("query kick handoffs");
    assert_eq!(
        kick_handoffs,
        vec![(kick_open, "workspace_removed".to_string())]
    );
    assert!(!kick_handoffs
        .iter()
        .any(|(id, _)| *id == kick_reassigned || *id == kick_cancelled));
}

// ---------------------------------------------------------------------------
// Acceptance #2: duplicate departure + concurrent reassignment => max 1 pending, max 1 notif
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn duplicate_departure_and_concurrent_reassignment_preserve_max_one_pending_and_max_one_notification(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a2").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch_admin = seed_human(&su, ws, "member", "Channel Admin").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let next_person = seed_human(&su, ws, "member", "Next Assignee").await;

    let ch = seed_channel(&su, ws, "private", "channel-race", owner.id).await;
    join_with_role(&su, ws, ch, owner.id, "member").await;
    join_with_role(&su, ws, ch, ch_admin.id, "admin").await;
    join_with_role(&su, ws, ch, leaver.id, "member").await;
    join_with_role(&su, ws, ch, next_person.id, "member").await;

    let ch_admin_jwt = login(&http, &base, ws, &ch_admin).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let (item_id, item_num) = create_item(&http, &base, ws, &leaver_jwt, ch, "Race Item").await;

    // First leave through HTTP.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    let departure_id: Uuid = sqlx::query_scalar(
        "SELECT departure_id FROM work_item_handoff WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .expect("departure_id");

    // Race two duplicate departure re-runs against a live reassignment.
    let pool1 = app_pool.clone();
    let pool2 = app_pool.clone();
    let http_race = http.clone();
    let url_race = format!("{base}/v1/workspaces/{ws}/work-items/{item_num}/assignee");
    let jwt_race = ch_admin_jwt.clone();
    let next_id = next_person.id;

    let (r1, r2, r3) = tokio::join!(
        async move {
            with_tenant_tx(&pool1, ws, move |conn| {
                Box::pin(async move {
                    record_departure_handoffs_in_tx(
                        conn,
                        ws,
                        leaver.id,
                        departure_id,
                        DepartureKind::WorkspaceLeft,
                        true,
                    )
                    .await
                })
            })
            .await
            .expect("retry 1")
        },
        async move {
            with_tenant_tx(&pool2, ws, move |conn| {
                Box::pin(async move {
                    record_departure_handoffs_in_tx(
                        conn,
                        ws,
                        leaver.id,
                        departure_id,
                        DepartureKind::WorkspaceLeft,
                        true,
                    )
                    .await
                })
            })
            .await
            .expect("retry 2")
        },
        async move {
            call(
                &http_race,
                Method::PUT,
                &url_race,
                &jwt_race,
                Some(&json!({ "memberId": next_id })),
            )
            .await
        }
    );

    assert_eq!(r1.handoffs_created, 0);
    assert_eq!(r2.handoffs_created, 0);
    assert_eq!(r3.0, 200, "reassignment wins cleanly: {:?}", r3.1);

    let pending_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        pending_count, 0,
        "pending handoff closed after reassignment"
    );

    let total_handoffs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        total_handoffs, 1,
        "at most 1 handoff row per departure/item"
    );

    // Each eligible recipient (owner in channel + ch_admin) received at most 1 notification row and 1 outbox frame.
    let notif_counts: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT recipient_member_id, count(*) \
           FROM work_item_handoff_notification \
          WHERE workspace_id = $1 AND departure_id = $2 AND work_item_id = $3 \
          GROUP BY recipient_member_id",
    )
    .bind(ws)
    .bind(departure_id)
    .bind(item_id)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(notif_counts.len(), 2);
    for (rcpt, count) in notif_counts {
        assert_eq!(
            count, 1,
            "recipient {rcpt} must receive at most 1 notification"
        );
    }

    let outbox_frames: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 \
            AND kind = 'broadcast' \
            AND payload->'data'->>'type' = $2 \
            AND payload->'data'->'payload'->>'work_item_id' = $3",
    )
    .bind(ws)
    .bind(WORK_ITEM_HANDOFF_NOTIFIED_EVENT)
    .bind(item_id.to_string())
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        outbox_frames, 2,
        "exactly 1 realtime frame per eligible recipient"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #3: two channel admins only see their own channel; outside admin gets 0
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn two_channel_admins_only_receive_own_channel_notifications_and_outside_admin_gets_zero() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a3").await;
    // Workspace owner sits OUTSIDE both Channel A and Channel B.
    let outside_ws_admin = seed_human(&su, ws, "owner", "Outside Workspace Owner").await;
    let admin_a = seed_human(&su, ws, "member", "Channel A Admin").await;
    let admin_b = seed_human(&su, ws, "member", "Channel B Admin").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;

    let ch_a = seed_channel(&su, ws, "private", "secret-alpha", admin_a.id).await;
    let ch_b = seed_channel(&su, ws, "private", "secret-beta", admin_b.id).await;
    join_with_role(&su, ws, ch_a, admin_a.id, "admin").await;
    join_with_role(&su, ws, ch_a, leaver.id, "member").await;
    join_with_role(&su, ws, ch_b, admin_b.id, "admin").await;
    join_with_role(&su, ws, ch_b, leaver.id, "member").await;

    let outside_jwt = login(&http, &base, ws, &outside_ws_admin).await;
    let admin_a_jwt = login(&http, &base, ws, &admin_a).await;
    let admin_b_jwt = login(&http, &base, ws, &admin_b).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;

    let title_a = "Confidential Alpha Release";
    let title_b = "Confidential Beta Roadmap";
    create_item(&http, &base, ws, &leaver_jwt, ch_a, title_a).await;
    create_item(&http, &base, ws, &leaver_jwt, ch_b, title_b).await;

    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Channel A admin gets ONLY Channel A notification; zero Channel B title exposure.
    let (status, raw_a) = call_bytes(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        &admin_a_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let json_a: Value = serde_json::from_str(&raw_a).unwrap();
    assert_eq!(json_a["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(
        json_a["notifications"][0]["homeChannelId"],
        ch_a.to_string()
    );
    assert!(raw_a.contains(title_a));
    assert!(
        !raw_a.contains(title_b),
        "Channel A admin must see 0 bytes of Channel B title"
    );

    // Channel B admin gets ONLY Channel B notification; zero Channel A title exposure.
    let (status, raw_b) = call_bytes(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        &admin_b_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let json_b: Value = serde_json::from_str(&raw_b).unwrap();
    assert_eq!(json_b["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(
        json_b["notifications"][0]["homeChannelId"],
        ch_b.to_string()
    );
    assert!(raw_b.contains(title_b));
    assert!(
        !raw_b.contains(title_a),
        "Channel B admin must see 0 bytes of Channel A title"
    );

    // Outside workspace admin gets 0 DB notifications, 0 API notifications, 0 title exposure.
    let outside_db_notifs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff_notification \
          WHERE workspace_id = $1 AND recipient_member_id = $2",
    )
    .bind(ws)
    .bind(outside_ws_admin.id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        outside_db_notifs, 0,
        "workspace admin outside home channel must receive 0 notifications"
    );

    let (status, raw_out) = call_bytes(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        &outside_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        serde_json::from_str::<Value>(&raw_out).unwrap()["notifications"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert!(!raw_out.contains(title_a) && !raw_out.contains(title_b));

    // Outbox broadcast frames carry 0 chars of title or channel name.
    let frames: Vec<String> = sqlx::query_scalar(
        "SELECT payload::text FROM outbox \
          WHERE workspace_id = $1 AND payload->'data'->>'type' = $2",
    )
    .bind(ws)
    .bind(WORK_ITEM_HANDOFF_NOTIFIED_EVENT)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(frames.len(), 2);
    for frame in frames {
        assert!(!frame.contains(title_a), "outbox must not leak title_a");
        assert!(!frame.contains(title_b), "outbox must not leak title_b");
        assert!(
            !frame.contains("secret-alpha"),
            "outbox must not leak channel name"
        );
        assert!(
            !frame.contains("secret-beta"),
            "outbox must not leak channel name"
        );
    }
}

// ---------------------------------------------------------------------------
// Acceptance #4: channel with no eligible manager => 1 title-free notice line, departure completes
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn channel_without_eligible_manager_posts_one_title_free_notice_and_completes_departure() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a4").await;
    let outside_owner = seed_human(&su, ws, "owner", "Outside Owner").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let plain_member = seed_human(&su, ws, "member", "Plain Member").await;

    // Home channel contains only the departing member and a plain member (0 eligible managers).
    let ch = seed_channel(&su, ws, "private", "managerless-room", leaver.id).await;
    join_with_role(&su, ws, ch, leaver.id, "member").await;
    join_with_role(&su, ws, ch, plain_member.id, "member").await;
    let _ = outside_owner;

    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let secret_title_1 = "Secret Managerless Title One";
    let secret_title_2 = "Secret Managerless Title Two";
    create_item(&http, &base, ws, &leaver_jwt, ch, secret_title_1).await;
    create_item(&http, &base, ws, &leaver_jwt, ch, secret_title_2).await;

    let (status, body) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(
        status, 200,
        "departure completes without any manager recipient: {body}"
    );

    let notifs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff_notification WHERE workspace_id = $1",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        notifs, 0,
        "0 individual notifications when channel has no eligible manager"
    );

    let notices: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT author_member_id, COALESCE(body, ''), props::text \
           FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(HANDOFF_NOTICE_PROPS_KIND)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        notices.len(),
        1,
        "exactly one fallback system line in the channel"
    );
    let expected_system_author = handoff_system_author_member_id(ws);
    assert_eq!(
        notices[0].0, expected_system_author,
        "fallback notice must be authored by the dedicated workspace system author (#6534 Acceptance #4)"
    );
    assert_ne!(
        notices[0].0, leaver.id,
        "fallback notice must never be authored by the departed member"
    );
    assert_eq!(notices[0].1, HANDOFF_NO_ADMIN_CHANNEL_NOTICE);
    assert!(!notices[0].1.contains(secret_title_1) && !notices[0].1.contains(secret_title_2));
    assert!(!notices[0].2.contains(secret_title_1) && !notices[0].2.contains(secret_title_2));

    // Verify the workspace system author is a non-login member with no agent/membership rows.
    let (sys_kind, sys_status, sys_name, sys_handle): (String, String, String, String) =
        sqlx::query_as(
            "SELECT kind::text, status::text, display_name, handle \
               FROM member WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws)
        .bind(expected_system_author)
        .fetch_one(&su)
        .await
        .expect("system author member row");
    assert_eq!(sys_kind, "agent");
    assert_eq!(sys_status, "active");
    assert_eq!(sys_name, HANDOFF_SYSTEM_AUTHOR_DISPLAY_NAME);
    assert!(sys_handle.starts_with("oort-system-"));
    let (agent_rows, ws_mem_rows, ch_mem_rows): (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM agent WHERE workspace_id = $1 AND member_id = $2), \
                (SELECT count(*) FROM workspace_membership WHERE workspace_id = $1 AND member_id = $2), \
                (SELECT count(*) FROM membership WHERE workspace_id = $1 AND member_id = $2)",
    )
    .bind(ws)
    .bind(expected_system_author)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        (agent_rows, ws_mem_rows, ch_mem_rows),
        (0, 0, 0),
        "system author must not create agent, workspace_membership, or channel membership rows"
    );

    let pending: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff WHERE workspace_id = $1 AND status = 'pending'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(pending, 2, "both pending handoffs are preserved");
}

// ---------------------------------------------------------------------------
// Acceptance #5: R71 channel admin reassignment + all refusals + zero auto-assign/close
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn manual_reassignment_r71_rules_and_refusals_with_zero_auto_assign() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a5").await;
    let outside_owner = seed_human(&su, ws, "owner", "Outside Owner").await;
    let ch_admin = seed_human(&su, ws, "member", "Channel Admin").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let peer = seed_human(&su, ws, "member", "Active Peer").await;
    let guest = seed_human(&su, ws, "guest", "Workspace Guest").await;
    let outsider = seed_human(&su, ws, "member", "Channel Outsider").await;
    let agent = seed_agent(&su, ws, outside_owner.id).await;

    // Channel A has NO workspace admin — only channel admin, leaver, peer, guest, and agent.
    let ch_a = seed_channel(&su, ws, "private", "team-a", ch_admin.id).await;
    let ch_b = seed_channel(&su, ws, "private", "team-b", outside_owner.id).await;
    join_with_role(&su, ws, ch_a, ch_admin.id, "admin").await;
    join_with_role(&su, ws, ch_a, leaver.id, "member").await;
    join_with_role(&su, ws, ch_a, peer.id, "member").await;
    join_with_role(&su, ws, ch_a, guest.id, "member").await;
    join_with_role(&su, ws, ch_a, agent, "member").await;

    // Channel B: ch_admin is NOT in Channel B; leaver also has an open item there.
    join_with_role(&su, ws, ch_b, outside_owner.id, "owner").await;
    join_with_role(&su, ws, ch_b, leaver.id, "member").await;

    let ch_admin_jwt = login(&http, &base, ws, &ch_admin).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let peer_jwt = login(&http, &base, ws, &peer).await;

    let (handoff_item_id, handoff_num) =
        create_item(&http, &base, ws, &leaver_jwt, ch_a, "Pending Handoff Item").await;
    let (_, other_channel_num) =
        create_item(&http, &base, ws, &leaver_jwt, ch_b, "Other Channel Item").await;
    let (_, peer_non_handoff_num) =
        create_item(&http, &base, ws, &peer_jwt, ch_a, "Peer Active Item").await;

    // Leaver departs workspace.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Before a person acts: 0 auto-assignment, 0 auto-close.
    let (state, assignee): (String, Uuid) = sqlx::query_as(
        "SELECT state, assignee_member_id FROM work_item WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(handoff_item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        state, "open",
        "item must remain open before manual reassignment"
    );
    assert_eq!(
        assignee, leaver.id,
        "0 auto-assignment before a human chooses"
    );

    // Refusal 1: other channel's item -> 404.
    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{other_channel_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(status, 404, "other channel item refused");

    // Refusal 2: another person's open item that is NOT in pending handoff -> 403.
    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{peer_non_handoff_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": ch_admin.id })),
    )
    .await;
    assert_eq!(
        status, 403,
        "non-handoff peer item refused for channel admin (R61)"
    );

    // Refusal 3: close (done and cancelled) by channel admin on pending handoff item -> 403.
    for target_state in ["done", "cancelled"] {
        let (status, _) = call(
            &http,
            Method::POST,
            &format!("{base}/v1/workspaces/{ws}/work-items/{handoff_num}/close"),
            &ch_admin_jwt,
            Some(&json!({ "state": target_state })),
        )
        .await;
        assert_eq!(
            status, 403,
            "channel admin close ({target_state}) must stay refused (R61/R71)"
        );
    }

    // Refusal 4 & 5: agent, guest, and outsider as new assignee -> 400.
    for bad_target in [agent, guest.id, outsider.id] {
        let (status, _) = call(
            &http,
            Method::PUT,
            &format!("{base}/v1/workspaces/{ws}/work-items/{handoff_num}/assignee"),
            &ch_admin_jwt,
            Some(&json!({ "memberId": bad_target })),
        )
        .await;
        assert_eq!(status, 400, "ineligible target {bad_target} refused");
    }

    // Positive control (R71): channel admin (with no workspace admin in channel) reassigns to peer.
    let (status, body) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{handoff_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(
        status, 200,
        "R71 channel admin reassignment succeeds: {body}"
    );
    assert_eq!(body["workItem"]["assigneeMemberId"], peer.id.to_string());
    assert!(body["workItem"].get("pendingHandoff").is_none());

    // After reassignment closes the handoff, channel admin can no longer reassign the item.
    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{handoff_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": ch_admin.id })),
    )
    .await;
    assert_eq!(
        status, 403,
        "once handoff is closed, channel admin loses R71 authority"
    );

    // R62 check: receiving a handoff notification alone never grants reassignment authority
    // if the recipient is later demoted from channel admin to plain member.
    let leaver2 = seed_human(&su, ws, "member", "Leaver Two").await;
    let demoted_admin = seed_human(&su, ws, "member", "Demoted Channel Admin").await;
    join_with_role(&su, ws, ch_a, leaver2.id, "member").await;
    join_with_role(&su, ws, ch_a, demoted_admin.id, "admin").await;
    let leaver2_jwt = login(&http, &base, ws, &leaver2).await;
    let demoted_admin_jwt = login(&http, &base, ws, &demoted_admin).await;
    let (_, num2) = create_item(
        &http,
        &base,
        ws,
        &leaver2_jwt,
        ch_a,
        "Demoted Admin Check Item",
    )
    .await;
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver2_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    // Demote demoted_admin to plain member in ch_a after they received the notification.
    sqlx::query(
        "UPDATE membership SET role = 'member' \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(ch_a)
    .bind(demoted_admin.id)
    .execute(&su)
    .await
    .unwrap();
    let (status, notif_body) = call(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        &demoted_admin_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let notif_rows = notif_body["notifications"].as_array().unwrap();
    let matching = notif_rows
        .iter()
        .find(|n| n["workItemNumber"] == num2)
        .expect("notification still visible while still a channel member");
    assert_eq!(
        matching["canReassign"], false,
        "R62: notification alone does not grant authority"
    );
    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{num2}/assignee"),
        &demoted_admin_jwt,
        Some(&json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(
        status, 403,
        "R62: demoted channel admin cannot reassign despite prior notification"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #6: losing home-channel membership before reassignment hides title & blocks write
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn losing_home_channel_membership_before_reassignment_hides_title_and_refuses_write() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a6").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch_admin = seed_human(&su, ws, "member", "Channel Admin").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let peer = seed_human(&su, ws, "member", "Peer").await;

    let ch = seed_channel(&su, ws, "private", "revoke-room", owner.id).await;
    join_with_role(&su, ws, ch, owner.id, "owner").await;
    join_with_role(&su, ws, ch, ch_admin.id, "admin").await;
    join_with_role(&su, ws, ch, leaver.id, "member").await;
    join_with_role(&su, ws, ch, peer.id, "member").await;

    let ch_admin_jwt = login(&http, &base, ws, &ch_admin).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let secret_title = "Private Membership Loss Title";
    let (item_id, item_num) = create_item(&http, &base, ws, &leaver_jwt, ch, secret_title).await;

    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Before losing membership: channel admin sees the notification and title.
    let (status, before_raw) = call_bytes(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        &ch_admin_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert!(before_raw.contains(secret_title));

    // Channel admin leaves the home channel right before attempting reassignment.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/members/me"),
        &ch_admin_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Reading notifications, handoffs, and the item itself exposes 0 bytes of title.
    for path in [
        format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        format!("{base}/v1/workspaces/{ws}/work-item-handoffs"),
    ] {
        let (status, raw) = call_bytes(&http, Method::GET, &path, &ch_admin_jwt, None).await;
        assert_eq!(status, 200);
        assert!(
            !raw.contains(secret_title),
            "{path} must not leak title after channel leave"
        );
    }
    let (status, get_raw) = call_bytes(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-items/{item_num}"),
        &ch_admin_jwt,
        None,
    )
    .await;
    assert_eq!(status, 404);
    assert!(!get_raw.contains(secret_title));

    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{item_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(
        status, 404,
        "reassignment refused after losing channel membership"
    );

    let assignee: Uuid = sqlx::query_scalar(
        "SELECT assignee_member_id FROM work_item WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(assignee, leaver.id, "assignee unchanged");
}

// ---------------------------------------------------------------------------
// Acceptance #7: held question sends 0 before handoff, 1 to new assignee with deadline from send
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn held_question_sends_zero_before_handoff_and_once_to_new_assignee_with_fresh_deadline() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a7").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch_admin = seed_human(&su, ws, "member", "Channel Admin").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let next_assignee = seed_human(&su, ws, "member", "Next Assignee").await;
    let agent = seed_agent(&su, ws, owner.id).await;

    let ch = seed_channel(&su, ws, "private", "question-room", owner.id).await;
    join_with_role(&su, ws, ch, ch_admin.id, "admin").await;
    join_with_role(&su, ws, ch, leaver.id, "member").await;
    join_with_role(&su, ws, ch, next_assignee.id, "member").await;
    join_with_role(&su, ws, ch, agent, "member").await;

    let ch_admin_jwt = login(&http, &base, ws, &ch_admin).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let next_jwt = login(&http, &base, ws, &next_assignee).await;
    let (item_id, item_num) = create_item(&http, &base, ws, &leaver_jwt, ch, "Question Item").await;

    // Seed a linked agent run on the work item.
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, work_item_id, status) \
         VALUES ($1, $2, $3, $4, $5, 'running')",
    )
    .bind(run_id)
    .bind(ws)
    .bind(agent)
    .bind(ch)
    .bind(item_id)
    .execute(&su)
    .await
    .expect("seed run");

    // Leaver leaves workspace -> pending handoff created.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Submit a new E6 question card while handoff is pending: MUST be held (0 sent).
    let held = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            submit_work_item_question_in_tx(
                conn,
                ws,
                NewWorkItemQuestion {
                    work_item_id: item_id,
                    run_id,
                    requested_by: agent,
                    question_text: "배포 일정을 오늘로 잡을까요?".to_string(),
                    extra_payload: json!({ "options": ["오늘", "내일"] }),
                    response_ttl_seconds: DEFAULT_QUESTION_RESPONSE_TTL_SECONDS,
                    idempotency_key: "q-deploy-schedule-1".to_string(),
                },
            )
            .await
        })
    })
    .await
    .expect("submit question tx")
    .expect("submit question ok");

    let held_id = match held {
        WorkItemQuestionSubmission::Held {
            held_question_id,
            deduped,
            ..
        } => {
            assert!(!deduped);
            held_question_id
        }
        other => panic!("expected Held while handoff pending, got {other:?}"),
    };

    // Before handoff completes: 0 approval rows, 0 approval_request messages.
    let approvals_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id = $1 AND run_id = $2")
            .bind(ws)
            .bind(run_id)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(approvals_before, 0, "0 question cards sent before handoff");

    // Record held created_at and let 2 seconds elapse so we can prove expires_at is counted from
    // send time (`sent_at`), not from when the question was held (`created_at`, which is immutable).
    let held_created_at: DateTime<Utc> = sqlx::query_scalar(
        "SELECT created_at FROM work_item_held_question WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(held_id)
    .fetch_one(&su)
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;

    // Reassign to next_assignee -> closes handoff and sends held question exactly once.
    let (status, body) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{item_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": next_assignee.id })),
    )
    .await;
    assert_eq!(status, 200, "reassignment releases held question: {body}");

    let approvals_after: Vec<(Uuid, String, Value, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, action_type, payload, expires_at \
           FROM approval \
          WHERE workspace_id = $1 AND run_id = $2",
    )
    .bind(ws)
    .bind(run_id)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        approvals_after.len(),
        1,
        "exactly 1 question card sent after handoff"
    );
    let (approval_id, action_type, payload, expires_at) = &approvals_after[0];
    assert_eq!(action_type, "question");
    assert_eq!(
        momo_agent::pinned_target_member(payload),
        Some(next_assignee.id),
        "question card is addressed to the new assignee"
    );

    let (q_status, q_sent_at, q_expires_at): (String, DateTime<Utc>, DateTime<Utc>) =
        sqlx::query_as(
            "SELECT status, sent_at, expires_at \
               FROM work_item_held_question \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws)
        .bind(held_id)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(q_status, "sent");
    assert_eq!(q_expires_at, *expires_at);
    assert!(
        q_sent_at >= held_created_at + ChronoDuration::milliseconds(1500),
        "sent_at must be strictly later than held created_at"
    );
    // Deadline starts at send time, not at held creation time.
    let from_send = (q_expires_at - q_sent_at).num_seconds();
    assert!(
        (from_send - i64::from(DEFAULT_QUESTION_RESPONSE_TTL_SECONDS)).abs() <= 1,
        "expires_at must be sent_at + ttl, got {from_send}s"
    );
    assert!(
        q_expires_at
            >= held_created_at
                + ChronoDuration::seconds(i64::from(DEFAULT_QUESTION_RESPONSE_TTL_SECONDS))
                + ChronoDuration::milliseconds(1500),
        "expires_at must not be counted from held created_at"
    );

    // Another member (even channel admin) cannot approve or reject the new assignee's question
    // card; the designated new assignee can.
    for approve in [true, false] {
        let (status, _) = call(
            &http,
            Method::POST,
            &format!("{base}/v1/workspaces/{ws}/approvals/{approval_id}/decision"),
            &ch_admin_jwt,
            Some(&json!({
                "approvalId": approval_id,
                "approve": approve,
                "clientDecisionId": Uuid::new_v4(),
            })),
        )
        .await;
        assert_eq!(
            status, 403,
            "non-recipient cannot answer the question card (approve={approve})"
        );
    }

    let (status, body) = call(
        &http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/approvals/{approval_id}/decision"),
        &next_jwt,
        Some(&json!({
            "approvalId": approval_id,
            "approve": true,
            "clientDecisionId": Uuid::new_v4(),
        })),
    )
    .await;
    assert_eq!(
        status, 200,
        "designated new assignee can answer the question card: {body}"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #8: channel leave, suspend, guest demotion => 0 handoffs
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn channel_leave_suspend_and_guest_demotion_create_zero_handoffs() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a8").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch_leaver = seed_human(&su, ws, "member", "Channel Leaver").await;
    let suspended = seed_human(&su, ws, "member", "Suspended").await;
    let demoted = seed_human(&su, ws, "member", "Demoted").await;

    let ch = seed_channel(&su, ws, "private", "non-trigger-room", owner.id).await;
    join_with_role(&su, ws, ch, owner.id, "owner").await;
    join_with_role(&su, ws, ch, ch_leaver.id, "member").await;
    join_with_role(&su, ws, ch, suspended.id, "member").await;
    join_with_role(&su, ws, ch, demoted.id, "member").await;

    let owner_jwt = login(&http, &base, ws, &owner).await;
    let ch_leaver_jwt = login(&http, &base, ws, &ch_leaver).await;
    let suspended_jwt = login(&http, &base, ws, &suspended).await;
    let demoted_jwt = login(&http, &base, ws, &demoted).await;

    create_item(&http, &base, ws, &ch_leaver_jwt, ch, "Channel Leave Item").await;
    create_item(&http, &base, ws, &suspended_jwt, ch, "Suspend Item").await;
    create_item(&http, &base, ws, &demoted_jwt, ch, "Guest Demotion Item").await;

    // 1. Channel leave only.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/members/me"),
        &ch_leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // 2. Suspend.
    let (status, _) = call(
        &http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/members/{}/suspend", suspended.id),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // 3. Demote to guest.
    let (status, _) = call(
        &http,
        Method::PATCH,
        &format!("{base}/v1/workspaces/{ws}/members/{}/role", demoted.id),
        &owner_jwt,
        Some(&json!({ "role": "guest" })),
    )
    .await;
    assert_eq!(status, 200);

    let handoffs: i64 =
        sqlx::query_scalar("SELECT count(*) FROM work_item_handoff WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        handoffs, 0,
        "channel leave, suspend, and guest demotion must create 0 handoffs"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #9: switch off dispatches 0, preserves prior handoffs, re-enable dedupes by departure_id
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn switch_off_dispatches_zero_preserves_existing_and_reenable_dedupes_by_departure_id() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;

    let base_on = spawn_server(app_pool.clone(), true).await;
    let base_off = spawn_server(app_pool.clone(), false).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a9").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let leaver_before_off = seed_human(&su, ws, "member", "Leaver On").await;
    let leaver_while_off = seed_human(&su, ws, "member", "Leaver Off").await;

    let ch = seed_channel(&su, ws, "private", "switch-room", owner.id).await;
    join_with_role(&su, ws, ch, owner.id, "owner").await;
    join_with_role(&su, ws, ch, leaver_before_off.id, "member").await;
    join_with_role(&su, ws, ch, leaver_while_off.id, "member").await;

    let owner_jwt_off = login(&http, &base_off, ws, &owner).await;
    let leaver_on_jwt = login(&http, &base_on, ws, &leaver_before_off).await;
    let leaver_off_jwt = login(&http, &base_off, ws, &leaver_while_off).await;

    let (item_on, _) =
        create_item(&http, &base_on, ws, &leaver_on_jwt, ch, "Item Before Off").await;
    let (item_off, _) =
        create_item(&http, &base_off, ws, &leaver_off_jwt, ch, "Item While Off").await;

    // 1. Switch ON: leaver_before_off leaves -> 1 handoff, 1 notification.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base_on}/v1/workspaces/{ws}/members/me"),
        &leaver_on_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    let departure_id_on: Uuid = sqlx::query_scalar(
        "SELECT departure_id FROM work_item_handoff WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(ws)
    .bind(item_on)
    .fetch_one(&su)
    .await
    .unwrap();

    // 2. Switch OFF: leaver_while_off leaves -> 0 new handoffs, 0 new notifications.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base_off}/v1/workspaces/{ws}/members/me"),
        &leaver_off_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    let off_handoffs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(ws)
    .bind(item_off)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(off_handoffs, 0, "switch off must dispatch 0 new handoffs");

    // Pre-existing handoff remains readable while switch is OFF.
    let (status, body) = call(
        &http,
        Method::GET,
        &format!("{base_off}/v1/workspaces/{ws}/work-item-handoffs"),
        &owner_jwt_off,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let rows = body["handoffs"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["workItemId"], item_on.to_string());

    // 3. Re-enable switch and replay the same departure_id -> 0 duplicate handoffs or notifications.
    let replay = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            record_departure_handoffs_in_tx(
                conn,
                ws,
                leaver_before_off.id,
                departure_id_on,
                DepartureKind::WorkspaceLeft,
                true,
            )
            .await
        })
    })
    .await
    .expect("replay tx");
    assert_eq!(replay.handoffs_created, 0);
    assert_eq!(replay.notifications_created, 0);
    assert_eq!(replay.fallback_notices_posted, 0);
}

// ---------------------------------------------------------------------------
// Acceptance #10: two workspaces isolate handoffs, notifications, and RLS FORCE
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn two_workspaces_isolate_handoffs_notifications_and_rls_force() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    // Verify RLS ENABLE + FORCE on all three new tables.
    for table in [
        "work_item_handoff",
        "work_item_handoff_notification",
        "work_item_held_question",
    ] {
        let (rls, force): (bool, bool) = sqlx::query_as(
            "SELECT relrowsecurity, relforcerowsecurity \
               FROM pg_class \
              WHERE relnamespace = 'public'::regnamespace AND relname = $1",
        )
        .bind(table)
        .fetch_one(&su)
        .await
        .unwrap_or_else(|e| panic!("pg_class {table}: {e}"));
        assert!(rls && force, "{table} must have RLS ENABLE and FORCE");
    }

    let ws_a = seed_workspace(&su, "a10-a").await;
    let ws_b = seed_workspace(&su, "a10-b").await;

    let owner_a = seed_human(&su, ws_a, "owner", "Owner A").await;
    let leaver_a = seed_human(&su, ws_a, "member", "Leaver A").await;
    let owner_b = seed_human(&su, ws_b, "owner", "Owner B").await;

    let ch_a = seed_channel(&su, ws_a, "private", "ws-a-room", owner_a.id).await;
    let ch_b = seed_channel(&su, ws_b, "private", "ws-b-room", owner_b.id).await;
    join_with_role(&su, ws_a, ch_a, owner_a.id, "owner").await;
    join_with_role(&su, ws_a, ch_a, leaver_a.id, "member").await;
    join_with_role(&su, ws_b, ch_b, owner_b.id, "owner").await;

    let leaver_a_jwt = login(&http, &base, ws_a, &leaver_a).await;
    let owner_b_jwt = login(&http, &base, ws_b, &owner_b).await;

    create_item(&http, &base, ws_a, &leaver_a_jwt, ch_a, "Workspace A Item").await;

    // Departure in Workspace A.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws_a}/members/me"),
        &leaver_a_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Workspace B sees 0 handoffs and 0 notifications in both DB (under RLS) and HTTP.
    let (b_handoffs_rls, b_notifs_rls): (i64, i64) = with_tenant_tx(&app_pool, ws_b, |conn| {
        Box::pin(async move {
            let h: i64 = sqlx::query_scalar("SELECT count(*) FROM work_item_handoff")
                .fetch_one(&mut *conn)
                .await?;
            let n: i64 = sqlx::query_scalar("SELECT count(*) FROM work_item_handoff_notification")
                .fetch_one(&mut *conn)
                .await?;
            Ok((h, n))
        })
    })
    .await
    .expect("tenant tx B");
    assert_eq!(
        b_handoffs_rls, 0,
        "Workspace A departure leaves 0 handoffs in Workspace B"
    );
    assert_eq!(
        b_notifs_rls, 0,
        "Workspace A departure leaves 0 notifications in Workspace B"
    );

    let (status, body_b) = call(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws_b}/work-item-handoffs"),
        &owner_b_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body_b["handoffs"].as_array().unwrap().len(), 0);

    // Role privilege lockdown check: momo_app holds SELECT/INSERT/UPDATE only (no DELETE),
    // and BYPASSRLS roles hold nothing on all three tables.
    for table in [
        "work_item_handoff",
        "work_item_handoff_notification",
        "work_item_held_question",
    ] {
        for (role, expected_read_write) in [
            ("momo_app", true),
            ("momo_relay", false),
            ("momo_worker", false),
            ("momo_notifier", false),
        ] {
            let role_exists: bool =
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                    .bind(role)
                    .fetch_one(&su)
                    .await
                    .unwrap();
            if !role_exists {
                continue;
            }
            for priv_name in ["SELECT", "INSERT", "UPDATE"] {
                let held: bool = sqlx::query_scalar("SELECT has_table_privilege($1, $2, $3)")
                    .bind(role)
                    .bind(format!("public.{table}"))
                    .bind(priv_name)
                    .fetch_one(&su)
                    .await
                    .unwrap();
                assert_eq!(held, expected_read_write, "{role} {priv_name} on {table}");
            }
            let can_delete: bool =
                sqlx::query_scalar("SELECT has_table_privilege($1, $2, 'DELETE')")
                    .bind(role)
                    .bind(format!("public.{table}"))
                    .fetch_one(&su)
                    .await
                    .unwrap();
            assert!(!can_delete, "{role} must never hold DELETE on {table}");
        }
    }

    // Cross-tenant INSERT under Workspace B's GUC targeting Workspace A fails via RLS FORCE.
    let a_item_id: Uuid =
        sqlx::query_scalar("SELECT id FROM work_item WHERE workspace_id = $1 LIMIT 1")
            .bind(ws_a)
            .fetch_one(&su)
            .await
            .unwrap();
    let cross_insert = with_tenant_tx(&app_pool, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO work_item_handoff \
                   (workspace_id, work_item_id, home_channel_id, departed_member_id, \
                    departure_id, departure_kind) \
                 VALUES ($1, $2, $3, $4, $5, 'workspace_left')",
            )
            .bind(ws_a)
            .bind(a_item_id)
            .bind(ch_a)
            .bind(leaver_a.id)
            .bind(Uuid::new_v4())
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    assert!(
        cross_insert.is_err(),
        "RLS FORCE must refuse inserting a Workspace A handoff under Workspace B's GUC"
    );
}

// ---------------------------------------------------------------------------
// #6534 Acceptance #1: concurrent departure and assignment leave 0 orphaned open work items
// ---------------------------------------------------------------------------

async fn count_orphaned_open_work_items(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) \
           FROM work_item w \
           JOIN member m \
             ON m.workspace_id = w.workspace_id AND m.id = w.assignee_member_id \
          WHERE w.workspace_id = $1 \
            AND w.state = 'open' \
            AND m.status = 'deleted' \
            AND NOT EXISTS ( \
                  SELECT 1 FROM work_item_handoff h \
                   WHERE h.workspace_id = w.workspace_id \
                     AND h.work_item_id = w.id \
                     AND h.status = 'pending' \
                )",
    )
    .bind(ws)
    .fetch_one(su)
    .await
    .expect("count orphaned open work items")
}

/// #6534 Acceptance #1 (sabotage pin): dropping `FOR SHARE` from
/// `lock_member_for_handoff_serialization_in_tx` turns this test RED because overlapping
/// departure and assignment transactions no longer block on `member(id)` and leave an open work
/// item assigned to a deleted member with 0 pending handoffs.
#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn concurrent_departure_and_assignment_leave_zero_orphaned_open_work_items() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "6534-a1").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let other = seed_human(&su, ws, "member", "Other").await;
    let target_a = seed_human(&su, ws, "member", "Target A").await;
    let target_b = seed_human(&su, ws, "member", "Target B").await;
    let target_c = seed_human(&su, ws, "member", "Target C").await;

    let ch = seed_channel(&su, ws, "private", "race-assign-room", owner.id).await;
    join_with_role(&su, ws, ch, owner.id, "owner").await;
    join_with_role(&su, ws, ch, other.id, "member").await;
    join_with_role(&su, ws, ch, target_a.id, "member").await;
    join_with_role(&su, ws, ch, target_b.id, "member").await;
    join_with_role(&su, ws, ch, target_c.id, "member").await;

    let owner_jwt = login(&http, &base, ws, &owner).await;
    let other_jwt = login(&http, &base, ws, &other).await;
    let target_b_jwt = login(&http, &base, ws, &target_b).await;
    let target_c_jwt = login(&http, &base, ws, &target_c).await;

    let (item_a, item_a_num) =
        create_item(&http, &base, ws, &other_jwt, ch, "Race Assign Item A").await;
    let (item_b, _) = create_item(&http, &base, ws, &owner_jwt, ch, "Race Assign Item B").await;

    // --- Phase 1: departure tx deletes membership + sets member='deleted' + runs handoff scan
    // (0 items for target_a), stays UNCOMMITTED while HTTP PUT .../assignee assigns item_a to
    // target_a. Serialization must block PUT until departure commits, then refuse with 400. ---
    let (dep_a_ready_tx, dep_a_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (dep_a_commit_tx, dep_a_commit_rx) = tokio::sync::oneshot::channel::<()>();
    let dep_a_id = Uuid::new_v4();
    let dep_a_pool = app_pool.clone();
    let dep_a_member = target_a.id;
    let dep_a_task = tokio::spawn(async move {
        with_tenant_tx(&dep_a_pool, ws, move |conn| {
            Box::pin(async move {
                momo_settings::terminate_workspace_membership_in_tx(conn, ws, dep_a_member).await?;
                let report = record_departure_handoffs_in_tx(
                    conn,
                    ws,
                    dep_a_member,
                    dep_a_id,
                    DepartureKind::WorkspaceLeft,
                    true,
                )
                .await?;
                let _ = dep_a_ready_tx.send(());
                let _ = dep_a_commit_rx.await;
                Ok(report)
            })
        })
        .await
    });
    dep_a_ready_rx
        .await
        .expect("phase 1 departure tx reached hold point");

    let assign_http = http.clone();
    let assign_url = format!("{base}/v1/workspaces/{ws}/work-items/{item_a_num}/assignee");
    let assign_jwt = owner_jwt.clone();
    let assign_target = target_a.id;
    let assign_task = tokio::spawn(async move {
        call(
            &assign_http,
            Method::PUT,
            &assign_url,
            &assign_jwt,
            Some(&json!({ "memberId": assign_target })),
        )
        .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(
        !assign_task.is_finished(),
        "PUT .../assignee must block on member FOR SHARE while target_a departure tx is uncommitted"
    );

    dep_a_commit_tx.send(()).expect("release phase 1 departure");
    let dep_a_report = tokio::time::timeout(std::time::Duration::from_secs(10), dep_a_task)
        .await
        .expect("phase 1 departure finishes")
        .expect("phase 1 departure join")
        .expect("phase 1 departure ok");
    assert_eq!(dep_a_report.handoffs_created, 0);

    let (assign_status, assign_body) =
        tokio::time::timeout(std::time::Duration::from_secs(10), assign_task)
            .await
            .expect("phase 1 assign finishes")
            .expect("phase 1 assign join");
    assert_eq!(
        assign_status,
        StatusCode::BAD_REQUEST,
        "after target_a departure commits, PUT .../assignee must refuse deleted member: {assign_body}"
    );
    let item_a_assignee: Uuid = sqlx::query_scalar(
        "SELECT assignee_member_id FROM work_item WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(item_a)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        item_a_assignee, other.id,
        "item_a must remain assigned to active member `other`"
    );
    assert_eq!(
        count_orphaned_open_work_items(&su, ws).await,
        0,
        "phase 1 must leave 0 orphaned open work items"
    );

    // --- Phase 2: assignment tx locks member(target_b) FOR SHARE, passes eligibility, updates
    // work_item(item_b) to target_b, stays UNCOMMITTED while HTTP DELETE /members/me runs for
    // target_b. Departure must wait for assignment to commit, then create a pending handoff. ---
    let (asg_b_ready_tx, asg_b_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (asg_b_commit_tx, asg_b_commit_rx) = tokio::sync::oneshot::channel::<()>();
    let asg_b_pool = app_pool.clone();
    let asg_b_target = target_b.id;
    let asg_b_task = tokio::spawn(async move {
        with_tenant_tx(&asg_b_pool, ws, move |conn| {
            Box::pin(async move {
                lock_member_for_handoff_serialization_in_tx(conn, ws, asg_b_target).await?;
                let eligible =
                    is_eligible_work_item_assignee_in_tx(conn, ws, ch, asg_b_target).await?;
                assert!(eligible, "target_b is eligible before departure");
                sqlx::query(
                    "UPDATE work_item SET assignee_member_id = $3, updated_at = now() \
                      WHERE workspace_id = $1 AND id = $2",
                )
                .bind(ws)
                .bind(item_b)
                .bind(asg_b_target)
                .execute(&mut *conn)
                .await?;
                let _ = asg_b_ready_tx.send(());
                let _ = asg_b_commit_rx.await;
                Ok(())
            })
        })
        .await
    });
    asg_b_ready_rx
        .await
        .expect("phase 2 assignment tx reached hold point");

    let leave_b_http = http.clone();
    let leave_b_url = format!("{base}/v1/workspaces/{ws}/members/me");
    let leave_b_jwt = target_b_jwt.clone();
    let leave_b_task = tokio::spawn(async move {
        call(
            &leave_b_http,
            Method::DELETE,
            &leave_b_url,
            &leave_b_jwt,
            None,
        )
        .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(
        !leave_b_task.is_finished(),
        "workspace departure must block on UPDATE member while concurrent assignment holds FOR SHARE"
    );

    asg_b_commit_tx
        .send(())
        .expect("release phase 2 assignment");
    tokio::time::timeout(std::time::Duration::from_secs(10), asg_b_task)
        .await
        .expect("phase 2 assignment finishes")
        .expect("phase 2 assignment join")
        .expect("phase 2 assignment ok");

    let (leave_b_status, leave_b_body) =
        tokio::time::timeout(std::time::Duration::from_secs(10), leave_b_task)
            .await
            .expect("phase 2 departure finishes")
            .expect("phase 2 departure join");
    assert_eq!(
        leave_b_status,
        StatusCode::OK,
        "target_b departure succeeds after assignment commits: {leave_b_body}"
    );

    let item_b_pending: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item_b)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        item_b_pending, 1,
        "departure unblocked after assignment commit must see item_b and create its pending handoff"
    );
    assert_eq!(
        count_orphaned_open_work_items(&su, ws).await,
        0,
        "phase 2 must leave 0 orphaned open work items"
    );

    // --- Phase 3: departure tx for target_c is UNCOMMITTED while target_c calls POST /work-items
    // (self-assigned open work item). Serialization must block POST until departure commits, then
    // refuse with 403 and leave 0 orphaned rows. ---
    let (dep_c_ready_tx, dep_c_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (dep_c_commit_tx, dep_c_commit_rx) = tokio::sync::oneshot::channel::<()>();
    let dep_c_id = Uuid::new_v4();
    let dep_c_pool = app_pool.clone();
    let dep_c_member = target_c.id;
    let dep_c_task = tokio::spawn(async move {
        with_tenant_tx(&dep_c_pool, ws, move |conn| {
            Box::pin(async move {
                momo_settings::terminate_workspace_membership_in_tx(conn, ws, dep_c_member).await?;
                let report = record_departure_handoffs_in_tx(
                    conn,
                    ws,
                    dep_c_member,
                    dep_c_id,
                    DepartureKind::WorkspaceRemoved,
                    true,
                )
                .await?;
                let _ = dep_c_ready_tx.send(());
                let _ = dep_c_commit_rx.await;
                Ok(report)
            })
        })
        .await
    });
    dep_c_ready_rx
        .await
        .expect("phase 3 departure tx reached hold point");

    let create_c_http = http.clone();
    let create_c_url = format!("{base}/v1/workspaces/{ws}/work-items");
    let create_c_jwt = target_c_jwt.clone();
    let create_c_task = tokio::spawn(async move {
        call(
            &create_c_http,
            Method::POST,
            &create_c_url,
            &create_c_jwt,
            Some(&json!({ "title": "Race Create While Departing", "homeChannelId": ch })),
        )
        .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(
        !create_c_task.is_finished(),
        "POST /work-items must block on member FOR SHARE while target_c departure is uncommitted"
    );

    dep_c_commit_tx.send(()).expect("release phase 3 departure");
    tokio::time::timeout(std::time::Duration::from_secs(10), dep_c_task)
        .await
        .expect("phase 3 departure finishes")
        .expect("phase 3 departure join")
        .expect("phase 3 departure ok");

    let (create_c_status, create_c_body) =
        tokio::time::timeout(std::time::Duration::from_secs(10), create_c_task)
            .await
            .expect("phase 3 create finishes")
            .expect("phase 3 create join");
    assert_eq!(
        create_c_status,
        StatusCode::FORBIDDEN,
        "after target_c departure commits, POST /work-items must refuse deleted caller: {create_c_body}"
    );
    assert_eq!(
        count_orphaned_open_work_items(&su, ws).await,
        0,
        "phase 3 must leave 0 orphaned open work items"
    );

    // --- Phase 4 (positive control): reassigning item_a to active owner succeeds cleanly ---
    let (status, body) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{item_a_num}/assignee"),
        &other_jwt,
        Some(&json!({ "memberId": owner.id })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "active reassignment succeeds: {body}"
    );
    assert_eq!(body["workItem"]["assigneeMemberId"], owner.id.to_string());
    assert_eq!(count_orphaned_open_work_items(&su, ws).await, 0);
}

// ---------------------------------------------------------------------------
// #6534 Acceptance #2 + #4: sole manager + assignee concurrent departure never ends on a
// departed recipient alone; posts 1 system-authored no-admin fallback line when 0 managers remain
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn concurrent_sole_manager_and_assignee_departure_posts_system_fallback_notice() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "6534-a2").await;
    let expected_system_author = handoff_system_author_member_id(ws);
    // Workspace owner sits outside every test channel so channel admins are the sole managers.
    let outside_owner = seed_human(&su, ws, "owner", "Outside Owner").await;
    let _ = outside_owner;

    // --- Phase 1: uncommitted overlap (sole manager departure open while assignee departs) ---
    let sole_admin_1 = seed_human(&su, ws, "member", "Sole Admin 1").await;
    let assignee_1 = seed_human(&su, ws, "member", "Assignee 1").await;
    let plain_1 = seed_human(&su, ws, "member", "Plain 1").await;
    let ch1 = seed_channel(&su, ws, "private", "sole-race-1", sole_admin_1.id).await;
    join_with_role(&su, ws, ch1, sole_admin_1.id, "admin").await;
    join_with_role(&su, ws, ch1, assignee_1.id, "member").await;
    join_with_role(&su, ws, ch1, plain_1.id, "member").await;

    let assignee_1_jwt = login(&http, &base, ws, &assignee_1).await;
    let secret_1 = "Sole Race Secret Title One";
    let (item_1, _) = create_item(&http, &base, ws, &assignee_1_jwt, ch1, secret_1).await;

    let (admin1_ready_tx, admin1_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (admin1_commit_tx, admin1_commit_rx) = tokio::sync::oneshot::channel::<()>();
    let admin1_pool = app_pool.clone();
    let admin1_id = sole_admin_1.id;
    let admin1_task = tokio::spawn(async move {
        with_tenant_tx(&admin1_pool, ws, move |conn| {
            Box::pin(async move {
                momo_settings::terminate_workspace_membership_in_tx(conn, ws, admin1_id).await?;
                let _ = admin1_ready_tx.send(());
                let _ = admin1_commit_rx.await;
                Ok(())
            })
        })
        .await
    });
    admin1_ready_rx
        .await
        .expect("phase 1 sole_admin_1 departure tx reached hold point");

    let assignee1_pool = app_pool.clone();
    let assignee1_id = assignee_1.id;
    let dep_1_id = Uuid::new_v4();
    let assignee1_task = tokio::spawn(async move {
        with_tenant_tx(&assignee1_pool, ws, move |conn| {
            Box::pin(async move {
                momo_settings::terminate_workspace_membership_in_tx(conn, ws, assignee1_id).await?;
                record_departure_handoffs_in_tx(
                    conn,
                    ws,
                    assignee1_id,
                    dep_1_id,
                    DepartureKind::WorkspaceLeft,
                    true,
                )
                .await
            })
        })
        .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(
        !assignee1_task.is_finished(),
        "eligible_handoff_recipients_in_tx must block on FOR SHARE while sole manager departure is uncommitted"
    );

    admin1_commit_tx
        .send(())
        .expect("release phase 1 sole_admin_1 departure");
    tokio::time::timeout(std::time::Duration::from_secs(10), admin1_task)
        .await
        .expect("phase 1 admin departure finishes")
        .expect("phase 1 admin departure join")
        .expect("phase 1 admin departure ok");

    let report_1 = tokio::time::timeout(std::time::Duration::from_secs(10), assignee1_task)
        .await
        .expect("phase 1 assignee departure finishes")
        .expect("phase 1 assignee departure join")
        .expect("phase 1 assignee departure ok");
    assert_eq!(report_1.handoffs_created, 1);
    assert_eq!(
        report_1.notifications_created, 0,
        "departed sole_admin_1 must receive 0 notifications"
    );
    assert_eq!(
        report_1.fallback_notices_posted, 1,
        "when sole manager departs concurrently, 1 fallback notice line must be posted"
    );

    let notifs_1: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff_notification \
          WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(ws)
    .bind(item_1)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(notifs_1, 0);

    let notices_1: Vec<(Uuid, Uuid, String, String)> = sqlx::query_as(
        "SELECT id, author_member_id, COALESCE(body, ''), props::text \
           FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3",
    )
    .bind(ws)
    .bind(ch1)
    .bind(HANDOFF_NOTICE_PROPS_KIND)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(notices_1.len(), 1);
    assert_eq!(notices_1[0].1, expected_system_author);
    assert_ne!(notices_1[0].1, assignee_1.id);
    assert_ne!(notices_1[0].1, sole_admin_1.id);
    assert_eq!(notices_1[0].2, HANDOFF_NO_ADMIN_CHANNEL_NOTICE);
    assert!(!notices_1[0].2.contains(secret_1) && !notices_1[0].3.contains(secret_1));

    // --- Phase 2: assignee departs FIRST (notifies sole_admin_2), then sole_admin_2 departs
    // right after via HTTP -> sole_admin_2's departure must post the system fallback notice so the
    // channel is not stranded with notifications sent only to a departed manager. ---
    let sole_admin_2 = seed_human(&su, ws, "member", "Sole Admin 2").await;
    let assignee_2 = seed_human(&su, ws, "member", "Assignee 2").await;
    let plain_2 = seed_human(&su, ws, "member", "Plain 2").await;
    let ch2 = seed_channel(&su, ws, "private", "sole-race-2", sole_admin_2.id).await;
    join_with_role(&su, ws, ch2, sole_admin_2.id, "admin").await;
    join_with_role(&su, ws, ch2, assignee_2.id, "member").await;
    join_with_role(&su, ws, ch2, plain_2.id, "member").await;

    let sole_admin_2_jwt = login(&http, &base, ws, &sole_admin_2).await;
    let assignee_2_jwt = login(&http, &base, ws, &assignee_2).await;
    let secret_2 = "Sole Race Secret Title Two";
    let (item_2, _) = create_item(&http, &base, ws, &assignee_2_jwt, ch2, secret_2).await;

    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee_2_jwt,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Before sole_admin_2 departs: 1 notification to sole_admin_2, 0 fallback notices.
    let notices_2_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3",
    )
    .bind(ws)
    .bind(ch2)
    .bind(HANDOFF_NOTICE_PROPS_KIND)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(notices_2_before, 0);

    // Now sole_admin_2 departs -> 0 eligible managers remain in ch2 -> 1 system fallback notice.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &sole_admin_2_jwt,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let notices_2: Vec<(Uuid, Uuid, String, String)> = sqlx::query_as(
        "SELECT id, author_member_id, COALESCE(body, ''), props::text \
           FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3",
    )
    .bind(ws)
    .bind(ch2)
    .bind(HANDOFF_NOTICE_PROPS_KIND)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        notices_2.len(),
        1,
        "sole manager departing after receiving the only handoff notification must post 1 fallback notice"
    );
    assert_eq!(notices_2[0].1, expected_system_author);
    assert_eq!(notices_2[0].2, HANDOFF_NO_ADMIN_CHANNEL_NOTICE);
    assert!(!notices_2[0].2.contains(secret_2) && !notices_2[0].3.contains(secret_2));

    let fallback_id_2: Option<Uuid> = sqlx::query_scalar(
        "SELECT fallback_message_id FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item_2)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(fallback_id_2, Some(notices_2[0].0));

    // --- Phase 3: simultaneous HTTP DELETE /members/me for sole_admin_3 and assignee_3 ---
    let sole_admin_3 = seed_human(&su, ws, "member", "Sole Admin 3").await;
    let assignee_3 = seed_human(&su, ws, "member", "Assignee 3").await;
    let plain_3 = seed_human(&su, ws, "member", "Plain 3").await;
    let ch3 = seed_channel(&su, ws, "private", "sole-race-3", sole_admin_3.id).await;
    join_with_role(&su, ws, ch3, sole_admin_3.id, "admin").await;
    join_with_role(&su, ws, ch3, assignee_3.id, "member").await;
    join_with_role(&su, ws, ch3, plain_3.id, "member").await;

    let sole_admin_3_jwt = login(&http, &base, ws, &sole_admin_3).await;
    let assignee_3_jwt = login(&http, &base, ws, &assignee_3).await;
    let secret_3 = "Sole Race Secret Title Three";
    let (item_3, _) = create_item(&http, &base, ws, &assignee_3_jwt, ch3, secret_3).await;

    let leave_url = format!("{base}/v1/workspaces/{ws}/members/me");
    let ((s_admin, _), (s_assignee, _)) = tokio::join!(
        call(&http, Method::DELETE, &leave_url, &sole_admin_3_jwt, None),
        call(&http, Method::DELETE, &leave_url, &assignee_3_jwt, None),
    );
    assert_eq!(s_admin, StatusCode::OK);
    assert_eq!(s_assignee, StatusCode::OK);

    let notices_3: Vec<(Uuid, Uuid, String, String)> = sqlx::query_as(
        "SELECT id, author_member_id, COALESCE(body, ''), props::text \
           FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3",
    )
    .bind(ws)
    .bind(ch3)
    .bind(HANDOFF_NOTICE_PROPS_KIND)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        notices_3.len(),
        1,
        "simultaneous sole-manager + assignee HTTP leaves must always produce 1 fallback notice"
    );
    assert_eq!(notices_3[0].1, expected_system_author);
    assert_eq!(notices_3[0].2, HANDOFF_NO_ADMIN_CHANNEL_NOTICE);
    assert!(!notices_3[0].2.contains(secret_3) && !notices_3[0].3.contains(secret_3));
    let fallback_id_3: Option<Uuid> = sqlx::query_scalar(
        "SELECT fallback_message_id FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item_3)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(fallback_id_3, Some(notices_3[0].0));

    // --- Phase 4: uncommitted channel-leave overlap + positive control (2nd manager stays) ---
    let sole_admin_4 = seed_human(&su, ws, "member", "Sole Admin 4").await;
    let assignee_4 = seed_human(&su, ws, "member", "Assignee 4").await;
    let plain_4 = seed_human(&su, ws, "member", "Plain 4").await;
    let ch4 = seed_channel(&su, ws, "private", "sole-race-4", sole_admin_4.id).await;
    join_with_role(&su, ws, ch4, sole_admin_4.id, "admin").await;
    join_with_role(&su, ws, ch4, assignee_4.id, "member").await;
    join_with_role(&su, ws, ch4, plain_4.id, "member").await;

    let assignee_4_jwt = login(&http, &base, ws, &assignee_4).await;
    create_item(&http, &base, ws, &assignee_4_jwt, ch4, "Channel Leave Race").await;

    let (ch4_ready_tx, ch4_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (ch4_commit_tx, ch4_commit_rx) = tokio::sync::oneshot::channel::<()>();
    let ch4_pool = app_pool.clone();
    let ch4_admin = sole_admin_4.id;
    let ch4_leave_task = tokio::spawn(async move {
        with_tenant_tx(&ch4_pool, ws, move |conn| {
            Box::pin(async move {
                let res = momo_settings::leave_channel_in_tx(conn, ws, ch4, ch4_admin).await?;
                assert!(res.is_ok(), "sole_admin_4 channel leave succeeds");
                let _ = ch4_ready_tx.send(());
                let _ = ch4_commit_rx.await;
                Ok(())
            })
        })
        .await
    });
    ch4_ready_rx
        .await
        .expect("phase 4 channel leave reached hold point");

    let dep4_pool = app_pool.clone();
    let dep4_member = assignee_4.id;
    let dep4_id = Uuid::new_v4();
    let dep4_task = tokio::spawn(async move {
        with_tenant_tx(&dep4_pool, ws, move |conn| {
            Box::pin(async move {
                momo_settings::terminate_workspace_membership_in_tx(conn, ws, dep4_member).await?;
                record_departure_handoffs_in_tx(
                    conn,
                    ws,
                    dep4_member,
                    dep4_id,
                    DepartureKind::WorkspaceLeft,
                    true,
                )
                .await
            })
        })
        .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(
        !dep4_task.is_finished(),
        "eligible_handoff_recipients_in_tx must block on membership FOR SHARE while sole manager channel leave is uncommitted"
    );

    ch4_commit_tx
        .send(())
        .expect("release phase 4 channel leave");
    tokio::time::timeout(std::time::Duration::from_secs(10), ch4_leave_task)
        .await
        .expect("phase 4 channel leave finishes")
        .expect("phase 4 channel leave join")
        .expect("phase 4 channel leave ok");

    let report_4 = tokio::time::timeout(std::time::Duration::from_secs(10), dep4_task)
        .await
        .expect("phase 4 departure finishes")
        .expect("phase 4 departure join")
        .expect("phase 4 departure ok");
    assert_eq!(report_4.notifications_created, 0);
    assert_eq!(report_4.fallback_notices_posted, 1);

    // Positive control: when a second eligible manager remains in ch5, 0 fallback notices are posted.
    let admin_5a = seed_human(&su, ws, "member", "Admin 5A").await;
    let admin_5b = seed_human(&su, ws, "member", "Admin 5B").await;
    let assignee_5 = seed_human(&su, ws, "member", "Assignee 5").await;
    let ch5 = seed_channel(&su, ws, "private", "two-admins-room", admin_5a.id).await;
    join_with_role(&su, ws, ch5, admin_5a.id, "admin").await;
    join_with_role(&su, ws, ch5, admin_5b.id, "admin").await;
    join_with_role(&su, ws, ch5, assignee_5.id, "member").await;

    let admin_5a_jwt = login(&http, &base, ws, &admin_5a).await;
    let assignee_5_jwt = login(&http, &base, ws, &assignee_5).await;
    let (item_5, _) = create_item(&http, &base, ws, &assignee_5_jwt, ch5, "Two Admins Item").await;

    let (status, _) = call(&http, Method::DELETE, &leave_url, &assignee_5_jwt, None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = call(&http, Method::DELETE, &leave_url, &admin_5a_jwt, None).await;
    assert_eq!(status, StatusCode::OK);

    let notices_5: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3",
    )
    .bind(ws)
    .bind(ch5)
    .bind(HANDOFF_NOTICE_PROPS_KIND)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        notices_5, 0,
        "when another eligible manager (admin_5b) still remains, 0 fallback notices must be posted"
    );
    let fallback_id_5: Option<Uuid> = sqlx::query_scalar(
        "SELECT fallback_message_id FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item_5)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(fallback_id_5, None);
}

/// #6564 Acceptance #2: when the sole notified manager of a pending handoff leaves only the home
/// channel, is removed from the home channel, is demoted from channel/workspace admin, or is
/// demoted to guest, exactly ONE title-free system notice is posted (same switch rule as
/// workspace departure), with zero deadlocks under real overlapping transactions.
#[tokio::test]
#[ignore = "requires isolated Postgres with migrations + bootstrap_roles.sql"]
async fn sole_manager_channel_leave_or_demotion_posts_one_notice_without_deadlock() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "sole-leave-demote").await;
    let owner = seed_human(&su, ws, "owner", "Outside Owner").await;
    let owner_jwt = login(&http, &base, ws, &owner).await;
    let expected_system_author = handoff_system_author_member_id(ws);

    let count_notices = |su: PgPool, ch: Uuid| async move {
        let rows: Vec<(Uuid, Uuid, String, String)> = sqlx::query_as(
            "SELECT id, author_member_id, COALESCE(body, ''), props::text \
               FROM message \
              WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
                AND props->>'kind' = $3",
        )
        .bind(ws)
        .bind(ch)
        .bind(HANDOFF_NOTICE_PROPS_KIND)
        .fetch_all(&su)
        .await
        .unwrap();
        rows
    };

    // --- Case A: sole manager leaves ONLY the home channel (DELETE .../channels/{ch}/members/me) ---
    let mgr_a = seed_human(&su, ws, "member", "Sole Ch Leave Mgr").await;
    let assignee_a = seed_human(&su, ws, "member", "Assignee A").await;
    let plain_a = seed_human(&su, ws, "member", "Plain A").await;
    let ch_a = seed_channel(&su, ws, "private", "ch-leave-fallback", mgr_a.id).await;
    join_with_role(&su, ws, ch_a, mgr_a.id, "admin").await;
    join_with_role(&su, ws, ch_a, assignee_a.id, "member").await;
    join_with_role(&su, ws, ch_a, plain_a.id, "member").await;

    let mgr_a_jwt = login(&http, &base, ws, &mgr_a).await;
    let assignee_a_jwt = login(&http, &base, ws, &assignee_a).await;
    let secret_a = "Secret Title Channel Leave Case";
    let (item_a, _) = create_item(&http, &base, ws, &assignee_a_jwt, ch_a, secret_a).await;

    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee_a_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        count_notices(su.clone(), ch_a).await.is_empty(),
        "before sole manager leaves channel, 0 fallback notices exist"
    );

    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_a}/members/me"),
        &mgr_a_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let notices_a = count_notices(su.clone(), ch_a).await;
    assert_eq!(
        notices_a.len(),
        1,
        "sole manager leaving only the home channel must post exactly 1 fallback notice"
    );
    assert_eq!(notices_a[0].1, expected_system_author);
    assert_eq!(notices_a[0].2, HANDOFF_NO_ADMIN_CHANNEL_NOTICE);
    assert!(!notices_a[0].2.contains(secret_a) && !notices_a[0].3.contains(secret_a));
    let fb_a: Option<Uuid> = sqlx::query_scalar(
        "SELECT fallback_message_id FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item_a)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(fb_a, Some(notices_a[0].0));

    // --- Case B: sole channel manager is removed from the channel by an outside workspace owner ---
    let mgr_b = seed_human(&su, ws, "member", "Sole Ch Removed Mgr").await;
    let assignee_b = seed_human(&su, ws, "member", "Assignee B").await;
    let plain_b = seed_human(&su, ws, "member", "Plain B").await;
    let ch_b = seed_channel(&su, ws, "private", "ch-remove-fallback", mgr_b.id).await;
    join_with_role(&su, ws, ch_b, mgr_b.id, "admin").await;
    join_with_role(&su, ws, ch_b, assignee_b.id, "member").await;
    join_with_role(&su, ws, ch_b, plain_b.id, "member").await;

    let assignee_b_jwt = login(&http, &base, ws, &assignee_b).await;
    let (item_b, _) = create_item(&http, &base, ws, &assignee_b_jwt, ch_b, "Secret B").await;
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee_b_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!(
            "{base}/v1/workspaces/{ws}/channels/{ch_b}/members/{}",
            mgr_b.id
        ),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let notices_b = count_notices(su.clone(), ch_b).await;
    assert_eq!(
        notices_b.len(),
        1,
        "removing sole notified manager from the channel must post exactly 1 fallback notice"
    );
    assert_eq!(notices_b[0].1, expected_system_author);
    let fb_b: Option<Uuid> = sqlx::query_scalar(
        "SELECT fallback_message_id FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item_b)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(fb_b, Some(notices_b[0].0));

    // --- Case C: sole channel manager demoted to `member` via PATCH .../channels/{ch}/members/{m}/role ---
    let mgr_c = seed_human(&su, ws, "member", "Sole Ch Demoted Mgr").await;
    let assignee_c = seed_human(&su, ws, "member", "Assignee C").await;
    let ch_c = seed_channel(&su, ws, "private", "ch-demote-fallback", mgr_c.id).await;
    join_with_role(&su, ws, ch_c, mgr_c.id, "admin").await;
    join_with_role(&su, ws, ch_c, assignee_c.id, "member").await;

    let assignee_c_jwt = login(&http, &base, ws, &assignee_c).await;
    let (item_c, _) = create_item(&http, &base, ws, &assignee_c_jwt, ch_c, "Secret C").await;
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee_c_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = call(
        &http,
        Method::PATCH,
        &format!(
            "{base}/v1/workspaces/{ws}/channels/{ch_c}/members/{}/role",
            mgr_c.id
        ),
        &owner_jwt,
        Some(&json!({ "role": "member" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let notices_c = count_notices(su.clone(), ch_c).await;
    assert_eq!(
        notices_c.len(),
        1,
        "demoting sole channel manager to member must post exactly 1 fallback notice"
    );
    assert_eq!(notices_c[0].1, expected_system_author);
    let fb_c: Option<Uuid> = sqlx::query_scalar(
        "SELECT fallback_message_id FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item_c)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(fb_c, Some(notices_c[0].0));

    // --- Case D1: sole workspace admin in channel demoted to workspace `member` ---
    let mgr_d1 = seed_human(&su, ws, "admin", "Sole Ws Demoted Mgr").await;
    let assignee_d1 = seed_human(&su, ws, "member", "Assignee D1").await;
    let ch_d1 = seed_channel(&su, ws, "private", "ws-demote-fallback", mgr_d1.id).await;
    join_with_role(&su, ws, ch_d1, mgr_d1.id, "member").await;
    join_with_role(&su, ws, ch_d1, assignee_d1.id, "member").await;

    let assignee_d1_jwt = login(&http, &base, ws, &assignee_d1).await;
    create_item(&http, &base, ws, &assignee_d1_jwt, ch_d1, "Secret D1").await;
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee_d1_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = call(
        &http,
        Method::PATCH,
        &format!("{base}/v1/workspaces/{ws}/members/{}/role", mgr_d1.id),
        &owner_jwt,
        Some(&json!({ "role": "member" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        count_notices(su.clone(), ch_d1).await.len(),
        1,
        "demoting sole in-channel workspace admin to member must post exactly 1 fallback notice"
    );

    // --- Case D2: sole channel admin (workspace member) demoted to workspace `guest` ---
    let mgr_d2 = seed_human(&su, ws, "member", "Sole Guest Demoted Mgr").await;
    let assignee_d2 = seed_human(&su, ws, "member", "Assignee D2").await;
    let ch_d2 = seed_channel(&su, ws, "private", "guest-demote-fallback", mgr_d2.id).await;
    join_with_role(&su, ws, ch_d2, mgr_d2.id, "admin").await;
    join_with_role(&su, ws, ch_d2, assignee_d2.id, "member").await;

    let assignee_d2_jwt = login(&http, &base, ws, &assignee_d2).await;
    create_item(&http, &base, ws, &assignee_d2_jwt, ch_d2, "Secret D2").await;
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee_d2_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = call(
        &http,
        Method::PATCH,
        &format!("{base}/v1/workspaces/{ws}/members/{}/role", mgr_d2.id),
        &owner_jwt,
        Some(&json!({ "role": "guest" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        count_notices(su.clone(), ch_d2).await.len(),
        1,
        "demoting sole channel admin to workspace guest must post exactly 1 fallback notice"
    );

    // --- Positive control E: channel-demoted manager who is STILL a workspace admin -> 0 notices ---
    let dual_mgr = seed_human(&su, ws, "admin", "Dual Role Mgr").await;
    let assignee_e = seed_human(&su, ws, "member", "Assignee E").await;
    let ch_e = seed_channel(&su, ws, "private", "dual-role-keep", dual_mgr.id).await;
    join_with_role(&su, ws, ch_e, dual_mgr.id, "admin").await;
    join_with_role(&su, ws, ch_e, assignee_e.id, "member").await;

    let assignee_e_jwt = login(&http, &base, ws, &assignee_e).await;
    create_item(&http, &base, ws, &assignee_e_jwt, ch_e, "Dual Role Item").await;
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee_e_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = call(
        &http,
        Method::PATCH,
        &format!(
            "{base}/v1/workspaces/{ws}/channels/{ch_e}/members/{}/role",
            dual_mgr.id
        ),
        &owner_jwt,
        Some(&json!({ "role": "member" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        count_notices(su.clone(), ch_e).await.len(),
        0,
        "a manager who loses channel admin but remains a workspace admin in the channel must post 0 fallback notices"
    );

    // --- Concurrency F1: simultaneous HTTP channel-leave (sole manager) + workspace-leave (assignee) ---
    let mgr_f1 = seed_human(&su, ws, "member", "Race F1 Mgr").await;
    let assignee_f1 = seed_human(&su, ws, "member", "Race F1 Assignee").await;
    let plain_f1 = seed_human(&su, ws, "member", "Race F1 Plain").await;
    let ch_f1 = seed_channel(&su, ws, "private", "race-f1", mgr_f1.id).await;
    join_with_role(&su, ws, ch_f1, mgr_f1.id, "admin").await;
    join_with_role(&su, ws, ch_f1, assignee_f1.id, "member").await;
    join_with_role(&su, ws, ch_f1, plain_f1.id, "member").await;

    let mgr_f1_jwt = login(&http, &base, ws, &mgr_f1).await;
    let assignee_f1_jwt = login(&http, &base, ws, &assignee_f1).await;
    create_item(&http, &base, ws, &assignee_f1_jwt, ch_f1, "Race F1 Item").await;

    let ch_leave_url = format!("{base}/v1/workspaces/{ws}/channels/{ch_f1}/members/me");
    let ws_leave_url = format!("{base}/v1/workspaces/{ws}/members/me");
    let ((s_ch_leave, _), (s_ws_leave, _)) = tokio::join!(
        call(&http, Method::DELETE, &ch_leave_url, &mgr_f1_jwt, None),
        call(&http, Method::DELETE, &ws_leave_url, &assignee_f1_jwt, None),
    );
    assert_eq!(s_ch_leave, StatusCode::OK);
    assert_eq!(s_ws_leave, StatusCode::OK);
    assert_eq!(
        count_notices(su.clone(), ch_f1).await.len(),
        1,
        "simultaneous sole-manager channel leave and assignee workspace leave must produce 1 notice with 0 deadlocks"
    );

    // --- Concurrency F2: real overlapping tx (`oneshot`) — uncommitted channel demotion vs workspace departure ---
    let mgr_f2 = seed_human(&su, ws, "member", "Race F2 Mgr").await;
    let assignee_f2 = seed_human(&su, ws, "member", "Race F2 Assignee").await;
    let plain_f2 = seed_human(&su, ws, "member", "Race F2 Plain").await;
    let ch_f2 = seed_channel(&su, ws, "private", "race-f2", mgr_f2.id).await;
    join_with_role(&su, ws, ch_f2, mgr_f2.id, "admin").await;
    join_with_role(&su, ws, ch_f2, assignee_f2.id, "member").await;
    join_with_role(&su, ws, ch_f2, plain_f2.id, "member").await;

    let assignee_f2_jwt = login(&http, &base, ws, &assignee_f2).await;
    create_item(&http, &base, ws, &assignee_f2_jwt, ch_f2, "Race F2 Item").await;

    let (f2_ready_tx, f2_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (f2_commit_tx, f2_commit_rx) = tokio::sync::oneshot::channel::<()>();
    let f2_pool = app_pool.clone();
    let f2_owner = owner.id;
    let f2_mgr = mgr_f2.id;
    let demote_task = tokio::spawn(async move {
        with_tenant_tx(&f2_pool, ws, move |conn| {
            Box::pin(async move {
                let res = momo_settings::change_channel_role_in_tx(
                    conn,
                    ws,
                    ch_f2,
                    f2_owner,
                    f2_mgr,
                    momo_auth::WorkspaceRole::Member,
                )
                .await?;
                assert!(res.is_ok(), "channel role demotion succeeds");
                ensure_no_admin_notices_after_manager_loss_in_tx(
                    conn,
                    ws,
                    f2_mgr,
                    Uuid::new_v4(),
                    Some(ch_f2),
                    true,
                )
                .await?;
                let _ = f2_ready_tx.send(());
                let _ = f2_commit_rx.await;
                Ok(())
            })
        })
        .await
    });
    f2_ready_rx
        .await
        .expect("f2 demotion reached uncommitted hold point");

    let dep_f2_pool = app_pool.clone();
    let dep_f2_member = assignee_f2.id;
    let dep_f2_task = tokio::spawn(async move {
        with_tenant_tx(&dep_f2_pool, ws, move |conn| {
            Box::pin(async move {
                momo_settings::terminate_workspace_membership_in_tx(conn, ws, dep_f2_member)
                    .await?;
                record_departure_handoffs_in_tx(
                    conn,
                    ws,
                    dep_f2_member,
                    Uuid::new_v4(),
                    DepartureKind::WorkspaceLeft,
                    true,
                )
                .await
            })
        })
        .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(
        !dep_f2_task.is_finished(),
        "record_departure_handoffs_in_tx must block on membership FOR SHARE while sole manager demotion is uncommitted"
    );

    f2_commit_tx.send(()).expect("commit f2 demotion");
    tokio::time::timeout(std::time::Duration::from_secs(10), demote_task)
        .await
        .expect("f2 demote finishes")
        .expect("f2 demote join")
        .expect("f2 demote ok");

    let report_f2 = tokio::time::timeout(std::time::Duration::from_secs(10), dep_f2_task)
        .await
        .expect("f2 departure finishes")
        .expect("f2 departure join")
        .expect("f2 departure ok (no deadlock)");
    assert_eq!(report_f2.notifications_created, 0);
    assert_eq!(report_f2.fallback_notices_posted, 1);
    assert_eq!(count_notices(su.clone(), ch_f2).await.len(), 1);

    // --- Concurrency F3: switch OFF keeps channel leave & demotion at 0 fallback notices ---
    let base_off = spawn_server(app_pool.clone(), false).await;
    let mgr_off = seed_human(&su, ws, "member", "Switch Off Mgr").await;
    let assignee_off = seed_human(&su, ws, "member", "Switch Off Assignee").await;
    let plain_off = seed_human(&su, ws, "member", "Switch Off Plain").await;
    let ch_off = seed_channel(&su, ws, "private", "switch-off-ch", mgr_off.id).await;
    join_with_role(&su, ws, ch_off, mgr_off.id, "admin").await;
    join_with_role(&su, ws, ch_off, assignee_off.id, "member").await;
    join_with_role(&su, ws, ch_off, plain_off.id, "member").await;

    let mgr_off_jwt = login(&http, &base, ws, &mgr_off).await;
    let assignee_off_jwt = login(&http, &base, ws, &assignee_off).await;
    create_item(&http, &base, ws, &assignee_off_jwt, ch_off, "Off Item").await;
    // Create pending handoff while switch is ON (base), then leave channel on switch-OFF server (base_off).
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee_off_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base_off}/v1/workspaces/{ws}/channels/{ch_off}/members/me"),
        &mgr_off_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        count_notices(su.clone(), ch_off).await.len(),
        0,
        "when switch is OFF, channel leave follows the same rule as workspace departure (0 fallback notices)"
    );
}

/// #6564 Acceptance #3: the fallback-notice inner SAVEPOINT must NEVER swallow retryable Postgres
/// lock/deadlock errors (`55P03` / `40P01` / `40001`), while non-contention errors (such as a
/// missing `channel_seq` row) still roll back the savepoint so departure completes.
#[tokio::test]
#[ignore = "requires isolated Postgres with migrations + bootstrap_roles.sql"]
async fn fallback_notice_savepoint_propagates_lock_timeout_and_skips_missing_seq() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "savepoint-lock").await;
    let assignee = seed_human(&su, ws, "member", "Assignee Lock").await;
    let plain = seed_human(&su, ws, "member", "Plain Lock").await;
    let ch = seed_channel(&su, ws, "private", "no-admin-lock", assignee.id).await;
    join_with_role(&su, ws, ch, assignee.id, "member").await;
    join_with_role(&su, ws, ch, plain.id, "member").await;

    let assignee_jwt = login(&http, &base, ws, &assignee).await;
    let (item_id, _) = create_item(&http, &base, ws, &assignee_jwt, ch, "Lock Test Item").await;

    // Hold `channel_seq FOR UPDATE` in another transaction so `send_message_in_tx` inside the
    // fallback notice savepoint hits a real Postgres `55P03` (`lock_not_available`).
    let (seq_locked_tx, seq_locked_rx) = tokio::sync::oneshot::channel::<()>();
    let (seq_release_tx, seq_release_rx) = tokio::sync::oneshot::channel::<()>();
    let su_holder = su.clone();
    let seq_holder = tokio::spawn(async move {
        let mut tx = su_holder.begin().await.unwrap();
        let _: i64 = sqlx::query_scalar(
            "SELECT last_seq FROM channel_seq \
              WHERE workspace_id = $1 AND channel_id = $2 \
              FOR UPDATE",
        )
        .bind(ws)
        .bind(ch)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        let _ = seq_locked_tx.send(());
        let _ = seq_release_rx.await;
        tx.rollback().await.unwrap();
    });
    seq_locked_rx.await.expect("channel_seq locked");

    let dep_res = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            sqlx::query("SELECT set_config('lock_timeout', '150ms', true)")
                .execute(&mut *conn)
                .await?;
            momo_settings::terminate_workspace_membership_in_tx(conn, ws, assignee.id).await?;
            record_departure_handoffs_in_tx(
                conn,
                ws,
                assignee.id,
                Uuid::new_v4(),
                DepartureKind::WorkspaceLeft,
                true,
            )
            .await
        })
    })
    .await;

    seq_release_tx.send(()).expect("release channel_seq lock");
    seq_holder.await.expect("seq holder joined");

    let err = dep_res.expect_err(
        "fallback notice SAVEPOINT must propagate 55P03 instead of swallowing it and dropping the notice",
    );
    assert_eq!(
        retryable_lock_sqlstate(&err),
        Some("55P03"),
        "expected Postgres lock_not_available (55P03), got: {err}"
    );

    // Outer transaction must have rolled back whole: 0 partial handoffs without a notice.
    let partial_handoffs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        partial_handoffs, 0,
        "outer departure transaction must roll back when fallback notice hits 55P03"
    );

    // Positive control: a non-contention error (missing channel_seq row) is still guarded by the
    // savepoint so workspace departure completes.
    let assignee2 = seed_human(&su, ws, "member", "Assignee Missing Seq").await;
    let plain2 = seed_human(&su, ws, "member", "Plain Missing Seq").await;
    let ch2 = seed_channel(&su, ws, "private", "missing-seq-ch", assignee2.id).await;
    join_with_role(&su, ws, ch2, assignee2.id, "member").await;
    join_with_role(&su, ws, ch2, plain2.id, "member").await;
    let assignee2_jwt = login(&http, &base, ws, &assignee2).await;
    create_item(&http, &base, ws, &assignee2_jwt, ch2, "Missing Seq Item").await;
    sqlx::query("DELETE FROM channel_seq WHERE workspace_id = $1 AND channel_id = $2")
        .bind(ws)
        .bind(ch2)
        .execute(&su)
        .await
        .unwrap();

    let report2 = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            momo_settings::terminate_workspace_membership_in_tx(conn, ws, assignee2.id).await?;
            record_departure_handoffs_in_tx(
                conn,
                ws,
                assignee2.id,
                Uuid::new_v4(),
                DepartureKind::WorkspaceLeft,
                true,
            )
            .await
        })
    })
    .await
    .expect("non-contention missing channel_seq error must remain guarded so departure completes");
    assert_eq!(report2.handoffs_created, 1);
    assert_eq!(report2.fallback_notices_posted, 0);
}

/// #6564 Acceptance #4: `submit_work_item_question_in_tx` must re-lock inside a SAVEPOINT loop
/// until `locked_assignee == read_assignee`. If a concurrent reassignment changes assignee A -> B
/// between peek and `work_item FOR UPDATE` while B is departing uncommitted, the submission must
/// block on `member(B) FOR SHARE` and never dispatch a question card to departed B.
#[tokio::test]
#[ignore = "requires isolated Postgres with migrations + bootstrap_roles.sql"]
async fn submit_work_item_question_relocks_when_assignee_changes_concurrently() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "question-relock").await;
    let owner = seed_human(&su, ws, "owner", "Relock Owner").await;
    let alice = seed_human(&su, ws, "member", "Alice Initial").await;
    let bob = seed_human(&su, ws, "member", "Bob Reassigned Departing").await;
    let carol = seed_human(&su, ws, "member", "Carol Active Positive").await;
    let agent = seed_agent(&su, ws, owner.id).await;

    let ch = seed_channel(&su, ws, "private", "relock-room", owner.id).await;
    join_with_role(&su, ws, ch, owner.id, "owner").await;
    join_with_role(&su, ws, ch, alice.id, "member").await;
    join_with_role(&su, ws, ch, bob.id, "member").await;
    join_with_role(&su, ws, ch, carol.id, "member").await;
    join_with_role(&su, ws, ch, agent, "member").await;

    let alice_jwt = login(&http, &base, ws, &alice).await;
    let (item_id, _) = create_item(&http, &base, ws, &alice_jwt, ch, "Relock Race Item").await;

    // Seed one agent_run row so `create_pending_approval_in_tx` FK is valid if a card were sent.
    let run_id = Uuid::new_v4();
    let trigger_msg = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body) \
         VALUES ($1, $2, $3, 1, 1700000000001, $4, 'text', 'trigger')",
    )
    .bind(trigger_msg)
    .bind(ws)
    .bind(ch)
    .bind(alice.id)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("UPDATE channel_seq SET last_seq = 1 WHERE workspace_id = $1 AND channel_id = $2")
        .bind(ws)
        .bind(ch)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, channel_id, agent_member_id, trigger_message_id, status) \
         VALUES ($1, $2, $3, $4, $5, 'running')",
    )
    .bind(run_id)
    .bind(ws)
    .bind(ch)
    .bind(agent)
    .bind(trigger_msg)
    .execute(&su)
    .await
    .unwrap();

    // --- Negative control: A -> B concurrent reassignment while B is departing uncommitted ---
    // 1. tx_reassign updates work_item.assignee_member_id = bob (holding `work_item FOR UPDATE`).
    let (reassign_ready_tx, reassign_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (reassign_commit_tx, reassign_commit_rx) = tokio::sync::oneshot::channel::<()>();
    let pool_reassign = app_pool.clone();
    let bob_id = bob.id;
    let reassign_task = tokio::spawn(async move {
        with_tenant_tx(&pool_reassign, ws, move |conn| {
            Box::pin(async move {
                sqlx::query(
                    "UPDATE work_item SET assignee_member_id = $3, updated_at = now() \
                      WHERE workspace_id = $1 AND id = $2",
                )
                .bind(ws)
                .bind(item_id)
                .bind(bob_id)
                .execute(&mut *conn)
                .await?;
                let _ = reassign_ready_tx.send(());
                let _ = reassign_commit_rx.await;
                Ok(())
            })
        })
        .await
    });
    reassign_ready_rx.await.expect("reassign holding work_item");

    // 2. tx_bob_depart terminates bob's workspace membership (holding `member(bob)` X-lock)
    //    and waits uncommitted.
    let (bob_ready_tx, bob_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (bob_commit_tx, bob_commit_rx) = tokio::sync::oneshot::channel::<()>();
    let pool_bob = app_pool.clone();
    let bob_depart_task = tokio::spawn(async move {
        with_tenant_tx(&pool_bob, ws, move |conn| {
            Box::pin(async move {
                momo_settings::terminate_workspace_membership_in_tx(conn, ws, bob_id).await?;
                let _ = bob_ready_tx.send(());
                let _ = bob_commit_rx.await;
                Ok(())
            })
        })
        .await
    });
    bob_ready_rx
        .await
        .expect("bob departure holding member(bob)");

    // 3. tx_submit peeks `alice`, locks `member(alice) FOR SHARE`, then blocks on `work_item FOR UPDATE`.
    let pool_submit = app_pool.clone();
    let submit_task = tokio::spawn(async move {
        with_tenant_tx(&pool_submit, ws, move |conn| {
            Box::pin(async move {
                submit_work_item_question_in_tx(
                    conn,
                    ws,
                    NewWorkItemQuestion {
                        work_item_id: item_id,
                        run_id,
                        requested_by: agent,
                        question_text: "Which branch should I deploy?".to_string(),
                        extra_payload: json!({}),
                        response_ttl_seconds: DEFAULT_QUESTION_RESPONSE_TTL_SECONDS,
                        idempotency_key: "relock-race-neg-1".to_string(),
                    },
                )
                .await
            })
        })
        .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert!(
        !submit_task.is_finished(),
        "submit must be waiting on work_item FOR UPDATE held by tx_reassign"
    );

    // 4. Commit tx_reassign (assignee is now bob!). tx_submit wakes up, sees `bob != alice`,
    //    rolls back its savepoint, and MUST block on `member(bob) FOR SHARE` held by tx_bob_depart.
    reassign_commit_tx.send(()).expect("commit reassign A->B");
    tokio::time::timeout(std::time::Duration::from_secs(10), reassign_task)
        .await
        .expect("reassign finishes")
        .expect("reassign join")
        .expect("reassign ok");

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(
        !submit_task.is_finished(),
        "submit_work_item_question_in_tx must roll back its savepoint and re-lock member(bob) FOR SHARE instead of reading bob unlocked"
    );

    // 5. Commit bob's departure; tx_submit now acquires member(bob), re-locks work_item, sees bob
    //    is departed, and MUST refuse (`AssigneeIneligible`) with 0 approvals sent.
    bob_commit_tx.send(()).expect("commit bob departure");
    tokio::time::timeout(std::time::Duration::from_secs(10), bob_depart_task)
        .await
        .expect("bob depart finishes")
        .expect("bob depart join")
        .expect("bob depart ok");

    let submit_outcome = tokio::time::timeout(std::time::Duration::from_secs(10), submit_task)
        .await
        .expect("submit finishes")
        .expect("submit join")
        .expect("submit db ok");
    assert_eq!(
        submit_outcome,
        Err(WorkItemQuestionRejected::AssigneeIneligible),
        "question must never be dispatched to a departing reassigned member"
    );
    let sent_approvals: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id = $1 AND run_id = $2")
            .bind(ws)
            .bind(run_id)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(sent_approvals, 0);

    // --- Positive control: reassignment to active Carol converges and dispatches 1 question to Carol ---
    let (pos_ready_tx, pos_ready_rx) = tokio::sync::oneshot::channel::<()>();
    let (pos_commit_tx, pos_commit_rx) = tokio::sync::oneshot::channel::<()>();
    let pool_pos_reassign = app_pool.clone();
    let carol_id = carol.id;
    let pos_reassign = tokio::spawn(async move {
        with_tenant_tx(&pool_pos_reassign, ws, move |conn| {
            Box::pin(async move {
                sqlx::query(
                    "UPDATE work_item SET assignee_member_id = $3, updated_at = now() \
                      WHERE workspace_id = $1 AND id = $2",
                )
                .bind(ws)
                .bind(item_id)
                .bind(carol_id)
                .execute(&mut *conn)
                .await?;
                let _ = pos_ready_tx.send(());
                let _ = pos_commit_rx.await;
                Ok(())
            })
        })
        .await
    });
    pos_ready_rx.await.expect("positive reassign ready");

    let pool_pos_submit = app_pool.clone();
    let pos_submit = tokio::spawn(async move {
        with_tenant_tx(&pool_pos_submit, ws, move |conn| {
            Box::pin(async move {
                submit_work_item_question_in_tx(
                    conn,
                    ws,
                    NewWorkItemQuestion {
                        work_item_id: item_id,
                        run_id,
                        requested_by: agent,
                        question_text: "Ready for release?".to_string(),
                        extra_payload: json!({}),
                        response_ttl_seconds: DEFAULT_QUESTION_RESPONSE_TTL_SECONDS,
                        idempotency_key: "relock-race-pos-1".to_string(),
                    },
                )
                .await
            })
        })
        .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    pos_commit_tx.send(()).expect("commit reassign -> carol");
    pos_reassign.await.unwrap().unwrap();

    let pos_outcome = tokio::time::timeout(std::time::Duration::from_secs(10), pos_submit)
        .await
        .expect("pos submit finishes")
        .expect("pos submit join")
        .expect("pos submit db ok")
        .expect("pos submit succeeds");
    match pos_outcome {
        WorkItemQuestionSubmission::Sent(sent) => {
            assert_eq!(sent.recipient_member_id, carol.id);
        }
        other => panic!("expected Sent(carol), got {other:?}"),
    }
}

/// #6564 Acceptance #5: the workspace's dedicated non-login system author (`member.kind = 'agent'`,
/// no `agent` or `workspace_membership` row) must NEVER appear on the admin agent usage list
/// (`GET /v1/workspaces/{ws}/usage/agents`, `GET /v1/workspaces/{ws}/usage/summary`) or workspace
/// member roster (`GET /v1/workspaces/{ws}/members`), while a real workspace agent DOES appear
/// (positive control).
#[tokio::test]
#[ignore = "requires isolated Postgres with migrations + bootstrap_roles.sql"]
async fn system_author_is_excluded_from_admin_agent_usage_and_workspace_roster() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "system-author-hide").await;
    let owner = seed_human(&su, ws, "owner", "Admin Viewer").await;
    let assignee = seed_human(&su, ws, "member", "Departing Assignee").await;
    let plain = seed_human(&su, ws, "member", "Plain Teammate").await;
    let real_agent = seed_agent(&su, ws, owner.id).await;

    // Trigger a real no-admin fallback notice so `ensure_handoff_system_author_in_tx` creates the
    // workspace's dedicated system author `member(kind = 'agent', status = 'active')` row.
    let ch = seed_channel(&su, ws, "private", "no-admin-sys-check", assignee.id).await;
    join_with_role(&su, ws, ch, assignee.id, "member").await;
    join_with_role(&su, ws, ch, plain.id, "member").await;

    let owner_jwt = login(&http, &base, ws, &owner).await;
    let assignee_jwt = login(&http, &base, ws, &assignee).await;
    create_item(&http, &base, ws, &assignee_jwt, ch, "Trigger System Author").await;

    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let system_author = handoff_system_author_member_id(ws);
    let sys_id_str = system_author.to_string();
    let sys_id_lower = sys_id_str.to_lowercase();
    let real_agent_str = real_agent.to_string();
    let real_agent_lower = real_agent_str.to_lowercase();

    // Confirm the system author row genuinely exists in `member` with `kind = 'agent'`.
    let sys_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM member \
            WHERE workspace_id = $1 AND id = $2 AND kind = 'agent' AND status = 'active' \
              AND deleted_at IS NULL)",
    )
    .bind(ws)
    .bind(system_author)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        sys_exists,
        "test precondition: system author member(kind='agent') row must exist"
    );

    // 1. Admin agent usage list: `GET /v1/workspaces/{ws}/usage/agents`
    let (st, usage_agents) = call(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/usage/agents"),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "usage/agents failed: {usage_agents}");
    let usage_agent_ids: Vec<String> = usage_agents["agents"]
        .as_array()
        .expect("usage.agents array")
        .iter()
        .filter_map(|row| row["agentMemberId"].as_str().map(str::to_lowercase))
        .collect();
    assert!(
        usage_agent_ids.contains(&real_agent_lower),
        "positive control: real agent must appear on admin usage/agents list: {usage_agent_ids:?}"
    );
    assert!(
        !usage_agent_ids.contains(&sys_id_lower),
        "negative control: system author must NEVER appear on admin usage/agents list: {usage_agent_ids:?}"
    );

    // 2. Admin usage summary: `GET /v1/workspaces/{ws}/usage/summary`
    let (st, usage_summary) = call(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/usage/summary"),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "usage/summary failed: {usage_summary}");
    let summary_agent_ids: Vec<String> = usage_summary["byAgent"]
        .as_array()
        .expect("usage.summary byAgent array")
        .iter()
        .filter_map(|row| row["agentMemberId"].as_str().map(str::to_lowercase))
        .collect();
    assert!(
        !summary_agent_ids.contains(&sys_id_lower),
        "negative control: system author must NEVER appear on usage/summary byAgent: {summary_agent_ids:?}"
    );

    // 3. Workspace roster (all / kind=agent / include=suspended)
    for query in ["", "?kind=agent", "?include=suspended"] {
        let (st, roster) = call(
            &http,
            Method::GET,
            &format!("{base}/v1/workspaces/{ws}/members{query}"),
            &owner_jwt,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "roster{query} failed: {roster}");
        let member_ids: Vec<String> = roster["members"]
            .as_array()
            .expect("roster members array")
            .iter()
            .filter_map(|row| row["id"].as_str().map(str::to_lowercase))
            .collect();
        assert!(
            member_ids.contains(&real_agent_lower),
            "positive control: real agent must appear on roster{query}: {member_ids:?}"
        );
        assert!(
            !member_ids.contains(&sys_id_lower),
            "negative control: system author must NEVER appear on roster{query}: {member_ids:?}"
        );
        assert_eq!(
            roster["agentCount"].as_u64(),
            Some(1),
            "roster{query} agentCount must count only real agents (not the system author)"
        );
    }
}

/// Poll `pg_stat_activity` + `pg_blocking_pids` (no fixed sleep) until at least one backend
/// (recursively blocked behind `holder_pid`) is parked waiting on a lock, or until `task` ends
/// early / the 10 s deadline elapses. Follows the #6585 lock-waiter observation precedent.
async fn wait_for_blocked_queries<T>(
    su: &PgPool,
    holder_pid: i32,
    task: &tokio::task::JoinHandle<T>,
) -> (Vec<String>, bool) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        if task.is_finished() {
            return (Vec::new(), true);
        }
        let queries: Vec<String> = sqlx::query_scalar(
            "WITH RECURSIVE blocked(pid, query) AS ( \
               SELECT a.pid, COALESCE(a.query, '') \
                 FROM pg_stat_activity a \
                WHERE a.datname = current_database() \
                  AND a.wait_event_type = 'Lock' \
                  AND a.pid <> $1 \
                  AND $1 = ANY(pg_blocking_pids(a.pid)) \
               UNION \
               SELECT a.pid, COALESCE(a.query, '') \
                 FROM pg_stat_activity a \
                 JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid)) \
                WHERE a.datname = current_database() \
                  AND a.wait_event_type = 'Lock' \
                  AND a.pid <> $1 \
             ) \
             SELECT query FROM blocked",
        )
        .bind(holder_pid)
        .fetch_all(su)
        .await
        .expect("read pg_stat_activity lock waiters");
        if !queries.is_empty() {
            return (queries, false);
        }
        if std::time::Instant::now() >= deadline {
            return (queries, false);
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

/// #6564 H1 regression: a channel send holding `channel_seq` (before `INSERT INTO message`) must
/// never deadlock with a sole manager's channel leave (Part 1) or workspace role demotion (Part 2)
/// that posts the no-admin fallback notice in the same transaction.
///
/// Why reverting the lock fix turns this test RED:
/// - Part 1 (`leave_channel_in_tx`): reverting `FOR UPDATE OF ms FOR NO KEY UPDATE OF c` back to
///   `FOR UPDATE OF ms, c` makes the leave tx hold `channel FOR UPDATE` while waiting on
///   `channel_seq` (held by the send tx). When the send tx resumes `INSERT INTO message`, the FK
///   check (`message.channel_id -> channel(id)`) requests `channel FOR KEY SHARE`, which conflicts
///   with `FOR UPDATE` and forms a 2-tx cycle. Postgres aborts one side with `40P01`
///   (`deadlock_detected`): either the send tx fails with `40P01` or the leave HTTP route returns
///   `409` with 0 fallback notices.
/// - Part 2 (`load_target` / `active_workspace_role_for_update`): reverting `FOR NO KEY UPDATE OF m`
///   back to `FOR UPDATE OF wm, m` forms the same `40P01` cycle on `member(id)` via the
///   `message.author_member_id -> member(id)` FK `FOR KEY SHARE` check when the demoted manager
///   sends a message into the same home channel concurrently.
#[tokio::test]
#[ignore = "requires isolated Postgres with migrations + bootstrap_roles.sql"]
async fn sole_manager_channel_leave_and_concurrent_send_never_deadlock() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "leave-send-overlap").await;
    let expected_system_author = handoff_system_author_member_id(ws);

    // --- Part 1: sole channel manager leaves while another member sends in the same channel ---
    let mgr = seed_human(&su, ws, "member", "Sole Leave Mgr").await;
    let assignee = seed_human(&su, ws, "member", "Departing Assignee").await;
    let sender = seed_human(&su, ws, "member", "Concurrent Sender").await;
    let ch = seed_channel(&su, ws, "private", "leave-send-room", mgr.id).await;
    join_with_role(&su, ws, ch, mgr.id, "admin").await;
    join_with_role(&su, ws, ch, assignee.id, "member").await;
    join_with_role(&su, ws, ch, sender.id, "member").await;

    let mgr_jwt = login(&http, &base, ws, &mgr).await;
    let assignee_jwt = login(&http, &base, ws, &assignee).await;
    let (item_id, _) = create_item(&http, &base, ws, &assignee_jwt, ch, "Overlap Item 1").await;

    // Assignee leaves workspace -> pending handoff notifies `mgr` (0 fallback notices yet).
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Transaction A (send): acquire `channel_seq FOR NO KEY UPDATE` (same lock mode as
    // `UPDATE channel_seq` in `send_message_in_tx`) and pause before `INSERT INTO message`.
    let (seq_ready_tx, seq_ready_rx) = tokio::sync::oneshot::channel::<i32>();
    let (proceed_tx, proceed_rx) = tokio::sync::oneshot::channel::<()>();
    let send_pool = app_pool.clone();
    let sender_id = sender.id;
    let send_task = tokio::spawn(async move {
        with_tenant_tx(&send_pool, ws, move |conn| {
            Box::pin(async move {
                let backend_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
                    .fetch_one(&mut *conn)
                    .await?;
                let locked_ch: Uuid = sqlx::query_scalar(
                    "SELECT channel_id FROM channel_seq \
                      WHERE workspace_id = $1 AND channel_id = $2 \
                      FOR NO KEY UPDATE",
                )
                .bind(ws)
                .bind(ch)
                .fetch_one(&mut *conn)
                .await?;
                assert_eq!(locked_ch, ch);
                let _ = seq_ready_tx.send(backend_pid);
                let _ = proceed_rx.await;
                let sent = momo_messaging::send_message_in_tx(
                    conn,
                    ws,
                    momo_messaging::NewMessage::text(ch, sender_id, "normal channel message"),
                )
                .await?;
                Ok((sent.message.id, sent.message.seq))
            })
        })
        .await
    });

    let send_pid = tokio::time::timeout(std::time::Duration::from_secs(10), seq_ready_rx)
        .await
        .expect("send tx acquired channel_seq in time")
        .expect("send tx reported backend pid");

    // Request B (HTTP channel leave): locks `ms` + `channel FOR NO KEY UPDATE`, marks left, and
    // blocks on `channel_seq` inside `ensure_no_admin_notices_after_manager_loss_in_tx`.
    let leave_http = http.clone();
    let leave_url = format!("{base}/v1/workspaces/{ws}/channels/{ch}/members/me");
    let leave_jwt = mgr_jwt.clone();
    let leave_task = tokio::spawn(async move {
        call(&leave_http, Method::DELETE, &leave_url, &leave_jwt, None).await
    });

    // Observe the leave backend genuinely parked behind `send_pid` in `pg_stat_activity`.
    let (waiter_queries, finished_early) =
        wait_for_blocked_queries(&su, send_pid, &leave_task).await;

    // Always resume Transaction A before asserting so a failing test never leaks an open lock.
    let _ = proceed_tx.send(());

    let (send_res, (leave_status, leave_body)) =
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            let s = send_task.await.expect("join send task");
            let l = leave_task.await.expect("join leave task");
            (s, l)
        })
        .await
        .expect("channel leave + concurrent send must both finish without deadlock or timeout");

    assert!(
        !finished_early,
        "channel leave finished before send released channel_seq (did not overlap on notice send): status={leave_status}, body={leave_body}"
    );
    assert!(
        !waiter_queries.is_empty() && waiter_queries.iter().any(|q| q.contains("channel_seq")),
        "expected channel leave to be observed waiting on channel_seq behind send_pid={send_pid}, saw {waiter_queries:?}"
    );
    let (sent_msg_id, sent_seq) =
        send_res.expect("normal channel send must succeed without 40P01 deadlock");
    assert_eq!(
        leave_status,
        StatusCode::OK,
        "sole manager channel leave must succeed without 409/500 deadlock: {leave_body}"
    );
    assert_eq!(leave_body["archived"], json!(false));

    let notices: Vec<(Uuid, i64, Uuid, String)> = sqlx::query_as(
        "SELECT id, seq, author_member_id, COALESCE(body, '') \
           FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(HANDOFF_NOTICE_PROPS_KIND)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        notices.len(),
        1,
        "expected exactly 1 no-admin fallback notice after concurrent channel leave"
    );
    assert_eq!(notices[0].2, expected_system_author);
    assert_eq!(notices[0].3, HANDOFF_NO_ADMIN_CHANNEL_NOTICE);
    assert_eq!(
        notices[0].1,
        sent_seq + 1,
        "fallback notice seq must immediately follow the committed normal message"
    );

    let sent_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM message WHERE workspace_id = $1 AND id = $2)",
    )
    .bind(ws)
    .bind(sent_msg_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        sent_exists,
        "concurrently sent user message must be persisted"
    );

    let fb_msg_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT fallback_message_id FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(fb_msg_id, Some(notices[0].0));

    // --- Part 2: workspace role demotion while the demoted manager sends in the home channel ---
    let ws_owner = seed_human(&su, ws, "owner", "Outside Owner").await;
    let ws_mgr = seed_human(&su, ws, "admin", "Demoted Mgr").await;
    let assignee2 = seed_human(&su, ws, "member", "Departing Assignee 2").await;
    let plain2 = seed_human(&su, ws, "member", "Plain Member 2").await;
    let ch2 = seed_channel(&su, ws, "private", "demote-send-room", ws_mgr.id).await;
    join_with_role(&su, ws, ch2, ws_mgr.id, "member").await;
    join_with_role(&su, ws, ch2, assignee2.id, "member").await;
    join_with_role(&su, ws, ch2, plain2.id, "member").await;

    let owner_jwt = login(&http, &base, ws, &ws_owner).await;
    let assignee2_jwt = login(&http, &base, ws, &assignee2).await;
    create_item(&http, &base, ws, &assignee2_jwt, ch2, "Overlap Item 2").await;

    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee2_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (seq2_ready_tx, seq2_ready_rx) = tokio::sync::oneshot::channel::<i32>();
    let (proceed2_tx, proceed2_rx) = tokio::sync::oneshot::channel::<()>();
    let send2_pool = app_pool.clone();
    let demoted_mgr_id = ws_mgr.id;
    let send2_task = tokio::spawn(async move {
        with_tenant_tx(&send2_pool, ws, move |conn| {
            Box::pin(async move {
                let backend_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
                    .fetch_one(&mut *conn)
                    .await?;
                let locked_ch: Uuid = sqlx::query_scalar(
                    "SELECT channel_id FROM channel_seq \
                      WHERE workspace_id = $1 AND channel_id = $2 \
                      FOR NO KEY UPDATE",
                )
                .bind(ws)
                .bind(ch2)
                .fetch_one(&mut *conn)
                .await?;
                assert_eq!(locked_ch, ch2);
                let _ = seq2_ready_tx.send(backend_pid);
                let _ = proceed2_rx.await;
                let sent = momo_messaging::send_message_in_tx(
                    conn,
                    ws,
                    momo_messaging::NewMessage::text(
                        ch2,
                        demoted_mgr_id,
                        "message from manager being demoted",
                    ),
                )
                .await?;
                Ok((sent.message.id, sent.message.seq))
            })
        })
        .await
    });

    let send2_pid = tokio::time::timeout(std::time::Duration::from_secs(10), seq2_ready_rx)
        .await
        .expect("send2 tx acquired channel_seq in time")
        .expect("send2 tx reported backend pid");

    let demote_http = http.clone();
    let demote_url = format!("{base}/v1/workspaces/{ws}/members/{}/role", ws_mgr.id);
    let demote_jwt = owner_jwt.clone();
    let demote_task = tokio::spawn(async move {
        call(
            &demote_http,
            Method::PATCH,
            &demote_url,
            &demote_jwt,
            Some(&json!({ "role": "member" })),
        )
        .await
    });

    let (waiter2_queries, finished2_early) =
        wait_for_blocked_queries(&su, send2_pid, &demote_task).await;

    let _ = proceed2_tx.send(());

    let (send2_res, (demote_status, demote_body)) =
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            let s = send2_task.await.expect("join send2 task");
            let d = demote_task.await.expect("join demote task");
            (s, d)
        })
        .await
        .expect("workspace role demotion + concurrent manager send must finish without deadlock");

    assert!(
        !finished2_early,
        "workspace role demotion finished before send2 released channel_seq: status={demote_status}, body={demote_body}"
    );
    assert!(
        !waiter2_queries.is_empty() && waiter2_queries.iter().any(|q| q.contains("channel_seq")),
        "expected workspace demotion to wait on channel_seq behind send2_pid={send2_pid}, saw {waiter2_queries:?}"
    );
    let (_, sent2_seq) =
        send2_res.expect("demoted manager's concurrent send must succeed without 40P01 deadlock");
    assert_eq!(
        demote_status,
        StatusCode::OK,
        "workspace role demotion must succeed without 409/500 deadlock: {demote_body}"
    );

    let notices2: Vec<(Uuid, i64, Uuid)> = sqlx::query_as(
        "SELECT id, seq, author_member_id \
           FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3",
    )
    .bind(ws)
    .bind(ch2)
    .bind(HANDOFF_NOTICE_PROPS_KIND)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(notices2.len(), 1);
    assert_eq!(notices2[0].1, sent2_seq + 1);
    assert_eq!(notices2[0].2, expected_system_author);
}

/// Poll `pg_stat_activity` + `pg_blocking_pids` (no fixed sleep) until at least `min_count`
/// backends (recursively blocked behind `holder_pid`) are waiting on locks, or until either
/// watched task finishes early / the 10 s deadline elapses.
async fn wait_for_blocked_count<T, U>(
    su: &PgPool,
    holder_pid: i32,
    min_count: usize,
    task_a: &tokio::task::JoinHandle<T>,
    task_b: &tokio::task::JoinHandle<U>,
) -> (Vec<String>, bool) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        if task_a.is_finished() || task_b.is_finished() {
            return (Vec::new(), true);
        }
        let queries: Vec<String> = sqlx::query_scalar(
            "WITH RECURSIVE blocked(pid, query) AS ( \
               SELECT a.pid, COALESCE(a.query, '') \
                 FROM pg_stat_activity a \
                WHERE a.datname = current_database() \
                  AND a.wait_event_type = 'Lock' \
                  AND a.pid <> $1 \
                  AND $1 = ANY(pg_blocking_pids(a.pid)) \
               UNION \
               SELECT a.pid, COALESCE(a.query, '') \
                 FROM pg_stat_activity a \
                 JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid)) \
                WHERE a.datname = current_database() \
                  AND a.wait_event_type = 'Lock' \
                  AND a.pid <> $1 \
             ) \
             SELECT query FROM blocked",
        )
        .bind(holder_pid)
        .fetch_all(su)
        .await
        .expect("read pg_stat_activity lock waiters");
        if queries.len() >= min_count {
            return (queries, false);
        }
        if std::time::Instant::now() >= deadline {
            return (queries, false);
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

async fn count_active_channel_managers(su: &PgPool, ws: Uuid, ch: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) \
           FROM member m \
           JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
           JOIN membership ms \
             ON ms.workspace_id = m.workspace_id \
            AND ms.channel_id = $2 \
            AND ms.member_id = m.id \
            AND ms.left_at IS NULL \
          WHERE m.workspace_id = $1 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
            AND wm.role <> 'guest' \
            AND (wm.role IN ('owner', 'admin') OR ms.role IN ('owner', 'admin'))",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(su)
    .await
    .expect("count active channel managers")
}

/// #6564 regression: a sole channel manager's channel leave (holding `channel` before locking
/// candidate `member` rows in `ensure_no_admin_notices_after_manager_loss_in_tx`) must serialize
/// cleanly with concurrent channel archive (Part 1) and channel unarchive (Part 2) without
/// deadlocking (`40P01`), preserving exact archive state, notice count, and remaining manager
/// count.
#[tokio::test]
#[ignore = "requires isolated Postgres with migrations + bootstrap_roles.sql"]
async fn channel_leave_and_concurrent_archive_or_unarchive_never_deadlock() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server_with_archive(app_pool.clone(), true, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "leave-archive-overlap").await;
    let expected_system_author = handoff_system_author_member_id(ws);

    // Workspace admin outside the channel: authorized to archive/unarchive public channels and
    // included in the candidate `member FOR SHARE` lock set during channel leave, while not
    // counting as an in-channel handoff manager.
    let archiver = seed_human(&su, ws, "admin", "Workspace Archiver").await;
    let archiver_jwt = login(&http, &base, ws, &archiver).await;

    // --- Part 1: sole channel manager leaves while workspace admin archives the same channel ---
    let leaver = seed_human(&su, ws, "member", "Sole Channel Mgr 1").await;
    let bystander = seed_human(&su, ws, "member", "Room Bystander 1").await;
    let assignee = seed_human(&su, ws, "member", "Departing Assignee 1").await;
    let ch = seed_channel(&su, ws, "public", "leave-archive-room", leaver.id).await;
    join_with_role(&su, ws, ch, leaver.id, "admin").await;
    join_with_role(&su, ws, ch, bystander.id, "member").await;
    join_with_role(&su, ws, ch, assignee.id, "member").await;

    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let assignee_jwt = login(&http, &base, ws, &assignee).await;
    let (item_id, _) = create_item(&http, &base, ws, &assignee_jwt, ch, "Archive Overlap 1").await;

    // Assignee leaves workspace -> pending handoff notifies `leaver` (1 active manager, 0 notices).
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(count_active_channel_managers(&su, ws, ch).await, 1);

    // Barrier tx holds `bystander`'s active `membership` row (`FOR UPDATE`) so `leave_channel`
    // acquires `L0` + `channel FOR NO KEY UPDATE` and parks right before locking candidate
    // `member` rows (which include `archiver`).
    let (barrier_ready_tx, barrier_ready_rx) = tokio::sync::oneshot::channel::<i32>();
    let (proceed_tx, proceed_rx) = tokio::sync::oneshot::channel::<()>();
    let barrier_pool = app_pool.clone();
    let bystander_id = bystander.id;
    let barrier_task = tokio::spawn(async move {
        with_tenant_tx(&barrier_pool, ws, move |conn| {
            Box::pin(async move {
                let backend_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
                    .fetch_one(&mut *conn)
                    .await?;
                let locked_ms: Uuid = sqlx::query_scalar(
                    "SELECT id FROM membership \
                      WHERE workspace_id = $1 AND channel_id = $2 \
                        AND member_id = $3 AND left_at IS NULL \
                      FOR UPDATE",
                )
                .bind(ws)
                .bind(ch)
                .bind(bystander_id)
                .fetch_one(&mut *conn)
                .await?;
                assert_ne!(locked_ms, Uuid::nil());
                let _ = barrier_ready_tx.send(backend_pid);
                let _ = proceed_rx.await;
                Ok(())
            })
        })
        .await
    });

    let barrier_pid = tokio::time::timeout(std::time::Duration::from_secs(10), barrier_ready_rx)
        .await
        .expect("barrier tx acquired membership row in time")
        .expect("barrier tx reported backend pid");

    let leave_http = http.clone();
    let leave_url = format!("{base}/v1/workspaces/{ws}/channels/{ch}/members/me");
    let leave_token = leaver_jwt.clone();
    let leave_task = tokio::spawn(async move {
        call_with_retry_after(&leave_http, Method::DELETE, &leave_url, &leave_token, None).await
    });

    // Observe `leave_task` genuinely parked behind `barrier_pid` inside recipient pre-locking.
    let (leave_waiters, leave_finished_early) =
        wait_for_blocked_queries(&su, barrier_pid, &leave_task).await;

    // Launch `POST /archive` while `leave_task` holds `channel FOR NO KEY UPDATE` and waits.
    let archive_http = http.clone();
    let archive_url = format!("{base}/v1/workspaces/{ws}/channels/{ch}/archive");
    let archive_token = archiver_jwt.clone();
    let archive_task = tokio::spawn(async move {
        call_with_retry_after(
            &archive_http,
            Method::POST,
            &archive_url,
            &archive_token,
            None,
        )
        .await
    });

    // Observe both `leave_task` and `archive_task` queued behind `barrier_pid` (transitively).
    let (both_waiters, both_finished_early) =
        wait_for_blocked_count(&su, barrier_pid, 2, &leave_task, &archive_task).await;

    // Always release the barrier before assertions so a failure never leaks an open lock.
    let _ = proceed_tx.send(());

    let (
        barrier_res,
        (leave_status, leave_retry_after, leave_body),
        (archive_status, archive_retry_after, archive_body),
    ) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let b = barrier_task.await.expect("join barrier task");
        let l = leave_task.await.expect("join leave task");
        let a = archive_task.await.expect("join archive task");
        (b, l, a)
    })
    .await
    .expect("channel leave + concurrent archive must both finish without deadlock or timeout");

    barrier_res.expect("barrier tx commits cleanly");
    assert!(
        !leave_finished_early,
        "channel leave finished before barrier released membership lock: status={leave_status}, body={leave_body}"
    );
    assert!(
        leave_waiters
            .iter()
            .any(|q| q.contains("membership") && q.contains("FOR SHARE")),
        "expected channel leave to wait on membership FOR SHARE behind barrier_pid={barrier_pid}, saw {leave_waiters:?}"
    );
    assert!(
        !both_finished_early && both_waiters.len() >= 2,
        "expected both channel leave and archive to overlap behind barrier_pid={barrier_pid}, finished_early={both_finished_early}, waiters={both_waiters:?}"
    );
    assert_eq!(
        leave_status,
        StatusCode::OK,
        "channel leave must succeed without lock/deadlock conflict (retry_after={leave_retry_after:?}): {leave_body}"
    );
    assert_eq!(leave_body["archived"], json!(false));
    assert_eq!(
        archive_status,
        StatusCode::OK,
        "concurrent channel archive must succeed without lock/deadlock conflict (retry_after={archive_retry_after:?}): {archive_body}"
    );
    assert!(
        archive_body["channel"]["archivedAtMs"].is_i64(),
        "archive response must report archivedAtMs: {archive_body}"
    );
    assert!(
        both_waiters
            .iter()
            .any(|q| q.contains("pg_advisory_xact_lock")),
        "expected archive to serialize behind leave on workspace membership lock, saw {both_waiters:?}"
    );

    let archived_now: bool = sqlx::query_scalar(
        "SELECT archived_at IS NOT NULL FROM channel WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(archived_now, "channel must be archived after both commit");
    assert_eq!(
        count_active_channel_managers(&su, ws, ch).await,
        0,
        "leaving sole channel manager must leave 0 active in-channel managers"
    );

    let notices: Vec<(Uuid, Uuid, String)> = sqlx::query_as(
        "SELECT id, author_member_id, COALESCE(body, '') \
           FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(HANDOFF_NOTICE_PROPS_KIND)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        notices.len(),
        1,
        "expected exactly 1 no-admin fallback notice before archive committed"
    );
    assert_eq!(notices[0].1, expected_system_author);
    assert_eq!(notices[0].2, HANDOFF_NO_ADMIN_CHANNEL_NOTICE);

    let fb_msg_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT fallback_message_id FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(fb_msg_id, Some(notices[0].0));

    // --- Part 2: sole channel manager leaves while workspace admin calls unarchive on live room ---
    let leaver2 = seed_human(&su, ws, "member", "Sole Channel Mgr 2").await;
    let bystander2 = seed_human(&su, ws, "member", "Room Bystander 2").await;
    let assignee2 = seed_human(&su, ws, "member", "Departing Assignee 2").await;
    let ch2 = seed_channel(&su, ws, "public", "leave-unarchive-room", leaver2.id).await;
    join_with_role(&su, ws, ch2, leaver2.id, "admin").await;
    join_with_role(&su, ws, ch2, bystander2.id, "member").await;
    join_with_role(&su, ws, ch2, assignee2.id, "member").await;

    let leaver2_jwt = login(&http, &base, ws, &leaver2).await;
    let assignee2_jwt = login(&http, &base, ws, &assignee2).await;
    let (item2_id, _) =
        create_item(&http, &base, ws, &assignee2_jwt, ch2, "Unarchive Overlap 2").await;

    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &assignee2_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(count_active_channel_managers(&su, ws, ch2).await, 1);

    let (barrier2_ready_tx, barrier2_ready_rx) = tokio::sync::oneshot::channel::<i32>();
    let (proceed2_tx, proceed2_rx) = tokio::sync::oneshot::channel::<()>();
    let barrier2_pool = app_pool.clone();
    let bystander2_id = bystander2.id;
    let barrier2_task = tokio::spawn(async move {
        with_tenant_tx(&barrier2_pool, ws, move |conn| {
            Box::pin(async move {
                let backend_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
                    .fetch_one(&mut *conn)
                    .await?;
                let locked_ms: Uuid = sqlx::query_scalar(
                    "SELECT id FROM membership \
                      WHERE workspace_id = $1 AND channel_id = $2 \
                        AND member_id = $3 AND left_at IS NULL \
                      FOR UPDATE",
                )
                .bind(ws)
                .bind(ch2)
                .bind(bystander2_id)
                .fetch_one(&mut *conn)
                .await?;
                assert_ne!(locked_ms, Uuid::nil());
                let _ = barrier2_ready_tx.send(backend_pid);
                let _ = proceed2_rx.await;
                Ok(())
            })
        })
        .await
    });

    let barrier2_pid = tokio::time::timeout(std::time::Duration::from_secs(10), barrier2_ready_rx)
        .await
        .expect("barrier2 tx acquired membership row in time")
        .expect("barrier2 tx reported backend pid");

    let leave2_http = http.clone();
    let leave2_url = format!("{base}/v1/workspaces/{ws}/channels/{ch2}/members/me");
    let leave2_token = leaver2_jwt.clone();
    let leave2_task = tokio::spawn(async move {
        call_with_retry_after(
            &leave2_http,
            Method::DELETE,
            &leave2_url,
            &leave2_token,
            None,
        )
        .await
    });

    let (leave2_waiters, leave2_finished_early) =
        wait_for_blocked_queries(&su, barrier2_pid, &leave2_task).await;

    let unarchive2_http = http.clone();
    let unarchive2_url = format!("{base}/v1/workspaces/{ws}/channels/{ch2}/unarchive");
    let unarchive2_token = archiver_jwt.clone();
    let unarchive2_task = tokio::spawn(async move {
        call_with_retry_after(
            &unarchive2_http,
            Method::POST,
            &unarchive2_url,
            &unarchive2_token,
            None,
        )
        .await
    });

    let (both2_waiters, both2_finished_early) =
        wait_for_blocked_count(&su, barrier2_pid, 2, &leave2_task, &unarchive2_task).await;

    let _ = proceed2_tx.send(());

    let (
        barrier2_res,
        (leave2_status, leave2_retry_after, leave2_body),
        (unarchive2_status, unarchive2_retry_after, unarchive2_body),
    ) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let b = barrier2_task.await.expect("join barrier2 task");
        let l = leave2_task.await.expect("join leave2 task");
        let u = unarchive2_task.await.expect("join unarchive2 task");
        (b, l, u)
    })
    .await
    .expect("channel leave + concurrent unarchive must both finish without deadlock or timeout");

    barrier2_res.expect("barrier2 tx commits cleanly");
    assert!(
        !leave2_finished_early,
        "channel leave2 finished before barrier2 released membership lock: status={leave2_status}, body={leave2_body}"
    );
    assert!(
        leave2_waiters
            .iter()
            .any(|q| q.contains("membership") && q.contains("FOR SHARE")),
        "expected channel leave2 to wait on membership FOR SHARE behind barrier2_pid={barrier2_pid}, saw {leave2_waiters:?}"
    );
    assert!(
        !both2_finished_early && both2_waiters.len() >= 2,
        "expected both channel leave2 and unarchive2 to overlap behind barrier2_pid={barrier2_pid}, finished_early={both2_finished_early}, waiters={both2_waiters:?}"
    );
    assert_eq!(
        leave2_status,
        StatusCode::OK,
        "channel leave2 must succeed without lock/deadlock conflict (retry_after={leave2_retry_after:?}): {leave2_body}"
    );
    assert_eq!(leave2_body["archived"], json!(false));
    assert_eq!(
        unarchive2_status,
        StatusCode::CONFLICT,
        "unarchive on live channel must return domain 409 channel_not_archived (not 500): {unarchive2_body}"
    );
    assert_eq!(
        unarchive2_body["error"]["code"],
        json!("channel_not_archived"),
        "expected domain channel_not_archived rather than lock conflict: {unarchive2_body}"
    );
    assert!(
        unarchive2_retry_after.is_none(),
        "domain channel_not_archived refusal must not carry Retry-After: {unarchive2_retry_after:?}"
    );
    assert!(
        both2_waiters
            .iter()
            .any(|q| q.contains("pg_advisory_xact_lock")),
        "expected unarchive2 to serialize behind leave2 on workspace membership lock, saw {both2_waiters:?}"
    );

    let ch2_archived: bool = sqlx::query_scalar(
        "SELECT archived_at IS NOT NULL FROM channel WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(ch2)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(!ch2_archived, "live channel must remain unarchived");
    assert_eq!(
        count_active_channel_managers(&su, ws, ch2).await,
        0,
        "leaving sole channel manager must leave 0 active in-channel managers in ch2"
    );

    let notices2: Vec<(Uuid, Uuid, String)> = sqlx::query_as(
        "SELECT id, author_member_id, COALESCE(body, '') \
           FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3",
    )
    .bind(ws)
    .bind(ch2)
    .bind(HANDOFF_NOTICE_PROPS_KIND)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(notices2.len(), 1);
    assert_eq!(notices2[0].1, expected_system_author);
    assert_eq!(notices2[0].2, HANDOFF_NO_ADMIN_CHANNEL_NOTICE);

    let fb2_msg_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT fallback_message_id FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item2_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(fb2_msg_id, Some(notices2[0].0));

    // --- Part 3: unarchiving the archived channel from Part 1 succeeds cleanly ---
    let (restore_status, restore_retry_after, restore_body) = call_with_retry_after(
        &http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/unarchive"),
        &archiver_jwt,
        None,
    )
    .await;
    assert_eq!(
        restore_status,
        StatusCode::OK,
        "unarchiving archived channel must succeed (retry_after={restore_retry_after:?}): {restore_body}"
    );
    assert!(
        restore_body["channel"]["archivedAtMs"].is_null(),
        "restored channel must clear archivedAtMs: {restore_body}"
    );
    let restored_archived: bool = sqlx::query_scalar(
        "SELECT archived_at IS NOT NULL FROM channel WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(!restored_archived, "channel must be live after unarchive");
    assert_eq!(count_active_channel_managers(&su, ws, ch).await, 0);
}
