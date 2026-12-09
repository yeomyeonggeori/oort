//! #6645 (ADR-0229 D2 권1 · ADR-0230 D1·D2) — contract tests for the single-source
//! permission matrix and verification ledger (`docs/api/permission-matrix.golden.json`).
//!
//! No database required: runs in PR CI `cargo test --workspace`.
//! Full ADR-0229 markdown-table cross-check lives in `scripts/check_permission_matrix.py`
//! (keeping `docs/adr/` outside Rust external inputs for `pr_ci_rust_external_inputs.py`).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::Deserialize;

const MATRIX_JSON: &str = include_str!("../../../../../docs/api/permission-matrix.golden.json");

const EXPECTED_ROLE_KEYS: [&str; 7] = [
    "workspace_admin",
    "channel_admin",
    "member",
    "guest",
    "owner",
    "self_agent",
    "operator",
];

const EXPECTED_ROLE_LABELS_KO: [&str; 7] = [
    "공간 관리자",
    "채널 관리자",
    "멤버",
    "게스트",
    "주인",
    "자신",
    "운영자",
];

const EXPECTED_ROW_COUNT: usize = 78;
const EXPECTED_ROLE_COUNT: usize = 7;
const EXPECTED_CELL_COUNT: usize = EXPECTED_ROW_COUNT * EXPECTED_ROLE_COUNT;
const MIN_VERIFIED_ROWS: usize = 5;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MatrixDoc {
    schema_version: u32,
    source: MatrixSource,
    messenger_map_contract: MessengerMapContract,
    roles: Vec<RoleMeta>,
    summary: MatrixSummary,
    rows: Vec<MatrixRow>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MatrixSource {
    adr: String,
    section: String,
    row_count: usize,
    role_count: usize,
    cell_count: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessengerMapContract {
    description: String,
    include_predicate: String,
    row_schema: MessengerMapRowSchema,
    verdict_symbols: BTreeMap<String, String>,
    excluded_fields: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessengerMapRowSchema {
    row_id: String,
    role: String,
    conditions: String,
    expectation: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoleMeta {
    key: String,
    label_ko: String,
    description: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MatrixSummary {
    total_rows: usize,
    role_count: usize,
    total_cells: usize,
    verified_rows: usize,
    unverified_rows: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MatrixRow {
    id: String,
    section: String,
    action: String,
    adr_action_and_condition: String,
    conditions: Vec<String>,
    roles: BTreeMap<String, String>,
    status: String,
    ledger: RowLedger,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RowLedger {
    #[serde(default)]
    tests: Vec<String>,
    #[serde(default)]
    owner_slot: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct ValidationStats {
    rows: usize,
    cells: usize,
    conditional_rows: usize,
    verified_rows: usize,
    unverified_rows: usize,
    passing_rows: usize,
}

/// Pass aggregation: strictly counts `verified` rows and NEVER counts `unverified` rows.
fn count_passing_rows(rows: &[MatrixRow]) -> usize {
    rows.iter().filter(|row| row.status == "verified").count()
}

/// Strip Rust line comments, nested block comments, and string literals while keeping newlines.
fn strip_rust_comments_and_strings(source: &str) -> String {
    let bytes = source.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0;

    while i < n {
        if bytes[i] == b'/' && i + 1 < n && bytes[i + 1] == b'/' {
            while i < n && bytes[i] != b'\n' {
                out.push(' ');
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
            let mut depth = 1usize;
            out.push_str("  ");
            i += 2;
            while i < n && depth > 0 {
                if bytes[i] == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
                    depth += 1;
                    out.push_str("  ");
                    i += 2;
                } else if bytes[i] == b'*' && i + 1 < n && bytes[i + 1] == b'/' {
                    depth -= 1;
                    out.push_str("  ");
                    i += 2;
                } else {
                    if bytes[i] == b'\n' {
                        out.push('\n');
                    } else {
                        out.push(' ');
                    }
                    i += 1;
                }
            }
            continue;
        }
        if bytes[i] == b'r' || (bytes[i] == b'b' && i + 1 < n && bytes[i + 1] == b'r') {
            let start = i;
            let mut j = i + if bytes[i] == b'b' { 2 } else { 1 };
            let mut hashes = 0usize;
            while j < n && bytes[j] == b'#' {
                hashes += 1;
                j += 1;
            }
            if j < n && bytes[j] == b'"' {
                for _ in start..=j {
                    out.push(' ');
                }
                i = j + 1;
                while i < n {
                    if bytes[i] == b'"'
                        && i + 1 + hashes <= n
                        && bytes[i + 1..i + 1 + hashes].iter().all(|&b| b == b'#')
                    {
                        for _ in 0..=hashes {
                            out.push(' ');
                        }
                        i += 1 + hashes;
                        break;
                    }
                    if bytes[i] == b'\n' {
                        out.push('\n');
                    } else {
                        out.push(' ');
                    }
                    i += 1;
                }
                continue;
            }
        }
        if bytes[i] == b'"' {
            out.push(' ');
            i += 1;
            while i < n {
                if bytes[i] == b'\\' && i + 1 < n {
                    if bytes[i + 1] == b'\n' {
                        out.push('\n');
                    } else {
                        out.push_str("  ");
                    }
                    i += 2;
                } else if bytes[i] == b'"' {
                    out.push(' ');
                    i += 1;
                    break;
                } else {
                    if bytes[i] == b'\n' {
                        out.push('\n');
                    } else {
                        out.push(' ');
                    }
                    i += 1;
                }
            }
            continue;
        }
        let ch = source[i..].chars().next().expect("valid utf8 boundary");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_test_attribute(line: &str) -> bool {
    let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    compact.starts_with("#[test")
        || compact.starts_with("#[tokio::test")
        || compact.starts_with("#[sqlx::test")
        || compact.starts_with("#[async_std::test")
}

fn is_disabled_cfg(line: &str) -> bool {
    let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains("#[cfg(any())]")
}

fn extract_fn_name(line: &str) -> Option<String> {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    for (idx, token) in tokens.iter().enumerate() {
        if *token == "fn" {
            let next = tokens.get(idx + 1)?;
            let name = next.split('(').next()?.trim();
            if !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                return Some(name.to_string());
            }
        }
    }
    None
}

fn collect_rust_test_functions(source: &str) -> BTreeSet<String> {
    let cleaned = strip_rust_comments_and_strings(source);
    let mut found = BTreeSet::new();
    let mut pending_test = false;
    let mut disabled = false;

    for raw_line in cleaned.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#[") {
            if is_test_attribute(line) {
                pending_test = true;
            }
            if is_disabled_cfg(line) {
                disabled = true;
            }
            continue;
        }
        if pending_test {
            if let Some(name) = extract_fn_name(line) {
                if !disabled {
                    found.insert(name);
                }
                pending_test = false;
                disabled = false;
            } else if line.ends_with(';') || line.contains('{') {
                pending_test = false;
                disabled = false;
            }
        } else {
            disabled = false;
        }
    }
    found
}

fn server_rust_root() -> PathBuf {
    // CARGO_MANIFEST_DIR is `<repo>/server-rust/bins/momo-server`.
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("server-rust root")
        .to_path_buf()
}

fn resolve_server_rust_test_path(server_root: &Path, selector_path: &str) -> Option<PathBuf> {
    let rel = selector_path.strip_prefix("server-rust/")?;
    if rel.contains("..") || !rel.ends_with(".rs") {
        return None;
    }
    Some(server_root.join(rel))
}

fn validate_matrix_doc(
    doc: &MatrixDoc,
    server_root: &Path,
) -> Result<ValidationStats, Vec<String>> {
    let mut errors = Vec::new();

    if doc.schema_version != 1 {
        errors.push(format!(
            "schemaVersion must be 1, got {}",
            doc.schema_version
        ));
    }
    if doc.source.adr.trim().is_empty() || doc.source.section != "D2" {
        errors.push("source.adr and source.section=D2 are required".to_string());
    }
    if doc.source.row_count != EXPECTED_ROW_COUNT
        || doc.source.role_count != EXPECTED_ROLE_COUNT
        || doc.source.cell_count != EXPECTED_CELL_COUNT
    {
        errors.push("source counts must be 78 / 7 / 546".to_string());
    }

    // Messenger map header contract (AC7)
    let c = &doc.messenger_map_contract;
    if c.description.trim().is_empty()
        || c.include_predicate.trim().is_empty()
        || c.row_schema.row_id.trim().is_empty()
        || c.row_schema.role.trim().is_empty()
        || c.row_schema.conditions.trim().is_empty()
        || c.row_schema.expectation.trim().is_empty()
        || c.excluded_fields.is_empty()
    {
        errors.push("messengerMapContract header has missing or empty fields".to_string());
    }
    for sym in ["○", "◐", "×"] {
        if c.verdict_symbols
            .get(sym)
            .map(|s| s.trim().is_empty())
            .unwrap_or(true)
        {
            errors.push(format!(
                "messengerMapContract.verdictSymbols missing '{sym}'"
            ));
        }
    }

    // Seven roles metadata
    let role_keys: Vec<&str> = doc.roles.iter().map(|r| r.key.as_str()).collect();
    let role_labels: Vec<&str> = doc.roles.iter().map(|r| r.label_ko.as_str()).collect();
    if role_keys != EXPECTED_ROLE_KEYS {
        errors.push(format!("roles keys mismatch: {role_keys:?}"));
    }
    if role_labels != EXPECTED_ROLE_LABELS_KO {
        errors.push(format!("roles labels mismatch: {role_labels:?}"));
    }
    if doc.roles.iter().any(|r| r.description.trim().is_empty()) {
        errors.push("every role metadata entry must have a non-empty description".to_string());
    }

    // Rows & cells
    if doc.rows.len() != EXPECTED_ROW_COUNT {
        errors.push(format!(
            "row count must be {EXPECTED_ROW_COUNT}, got {}",
            doc.rows.len()
        ));
    }

    let expected_ids: Vec<String> = (1..=EXPECTED_ROW_COUNT)
        .map(|i| format!("R{i:02}"))
        .collect();
    let mut seen_ids = BTreeSet::new();
    let mut file_cache: BTreeMap<PathBuf, BTreeSet<String>> = BTreeMap::new();
    let mut total_cells = 0usize;
    let mut conditional_rows = 0usize;
    let mut verified_rows = 0usize;
    let mut unverified_rows = 0usize;

    for row in &doc.rows {
        if !seen_ids.insert(row.id.clone()) {
            errors.push(format!("duplicate row id: {}", row.id));
        }
        if row.section.trim().is_empty()
            || row.action.trim().is_empty()
            || row.adr_action_and_condition.trim().is_empty()
        {
            errors.push(format!(
                "{}: section/action/adrActionAndCondition cannot be empty",
                row.id
            ));
        }
        if row.roles.len() != EXPECTED_ROLE_COUNT {
            errors.push(format!(
                "{}: expected {EXPECTED_ROLE_COUNT} role cells, got {}",
                row.id,
                row.roles.len()
            ));
        }
        let mut has_conditional = false;
        for key in EXPECTED_ROLE_KEYS {
            match row.roles.get(key).map(String::as_str) {
                Some("○") | Some("×") => total_cells += 1,
                Some("◐") => {
                    total_cells += 1;
                    has_conditional = true;
                }
                other => errors.push(format!("{}.{}: invalid verdict {:?}", row.id, key, other)),
            }
        }
        if row.conditions.iter().any(|cond| cond.trim().is_empty()) {
            errors.push(format!("{}: contains blank condition string", row.id));
        }
        if has_conditional {
            conditional_rows += 1;
            if row.conditions.is_empty() {
                errors.push(format!(
                    "{}: conditional (◐) row must list at least one condition",
                    row.id
                ));
            }
        }

        match row.status.as_str() {
            "verified" => {
                verified_rows += 1;
                if row.ledger.owner_slot.is_some() {
                    errors.push(format!("{}: verified row must not set ownerSlot", row.id));
                }
                if row.ledger.tests.is_empty() {
                    errors.push(format!(
                        "{}: verified row must cite at least one test",
                        row.id
                    ));
                }
                for sel in &row.ledger.tests {
                    let Some((path_part, fn_name)) = sel.split_once('#') else {
                        errors.push(format!("{}: malformed test selector '{sel}'", row.id));
                        continue;
                    };
                    let Some(abs_path) = resolve_server_rust_test_path(server_root, path_part)
                    else {
                        errors.push(format!(
                            "{}: test selector must target a server-rust .rs file: '{sel}'",
                            row.id
                        ));
                        continue;
                    };
                    if !abs_path.is_file() {
                        errors.push(format!(
                            "{}: verified test file does not exist: '{path_part}'",
                            row.id
                        ));
                        continue;
                    }
                    let fns = file_cache.entry(abs_path.clone()).or_insert_with(|| {
                        let text = std::fs::read_to_string(&abs_path).unwrap_or_default();
                        collect_rust_test_functions(&text)
                    });
                    if !fns.contains(fn_name) {
                        errors.push(format!(
                            "{}: verified test function '{fn_name}' not found in '{path_part}'",
                            row.id
                        ));
                    }
                }
            }
            "unverified" => {
                unverified_rows += 1;
                if !row.ledger.tests.is_empty() {
                    errors.push(format!(
                        "{}: unverified row must not list verified tests",
                        row.id
                    ));
                }
                if row
                    .ledger
                    .owner_slot
                    .as_deref()
                    .map(|s| s.trim().is_empty())
                    .unwrap_or(true)
                {
                    errors.push(format!(
                        "{}: unverified row must specify non-empty ownerSlot",
                        row.id
                    ));
                }
            }
            other => errors.push(format!(
                "{}: status must be 'verified' or 'unverified', got '{other}'",
                row.id
            )),
        }
    }

    let actual_ids: Vec<String> = doc.rows.iter().map(|r| r.id.clone()).collect();
    for expected_id in &expected_ids {
        if !seen_ids.contains(expected_id) {
            errors.push(format!("missing row id: {expected_id}"));
        }
    }
    if actual_ids.len() == EXPECTED_ROW_COUNT && actual_ids != expected_ids {
        errors.push("rows must be ordered R01..R78".to_string());
    }
    if total_cells != EXPECTED_CELL_COUNT {
        errors.push(format!(
            "cell count must be {EXPECTED_CELL_COUNT}, got {total_cells}"
        ));
    }

    let passing_rows = count_passing_rows(&doc.rows);
    if passing_rows != verified_rows {
        errors.push(format!(
            "passing_rows ({passing_rows}) != verified_rows ({verified_rows})"
        ));
    }
    if verified_rows < MIN_VERIFIED_ROWS {
        errors.push(format!(
            "verified_rows ({verified_rows}) must be at least {MIN_VERIFIED_ROWS}"
        ));
    }
    if doc.summary.total_rows != EXPECTED_ROW_COUNT
        || doc.summary.role_count != EXPECTED_ROLE_COUNT
        || doc.summary.total_cells != EXPECTED_CELL_COUNT
        || doc.summary.verified_rows != passing_rows
        || doc.summary.unverified_rows != unverified_rows
    {
        errors.push(format!(
            "summary mismatch: summary={:?}, actual verified={verified_rows}, unverified={unverified_rows}",
            doc.summary
        ));
    }

    if errors.is_empty() {
        Ok(ValidationStats {
            rows: doc.rows.len(),
            cells: total_cells,
            conditional_rows,
            verified_rows,
            unverified_rows,
            passing_rows,
        })
    } else {
        Err(errors)
    }
}

fn load_golden() -> MatrixDoc {
    serde_json::from_str(MATRIX_JSON).expect("docs/api/permission-matrix.golden.json parses")
}

#[test]
fn permission_matrix_golden_file_satisfies_schema_ledger_and_real_test_refs() {
    let doc = load_golden();
    let stats = validate_matrix_doc(&doc, &server_rust_root())
        .unwrap_or_else(|errs| panic!("permission matrix validation failed:\n{}", errs.join("\n")));
    assert_eq!(stats.rows, 78);
    assert_eq!(stats.cells, 546);
    assert_eq!(stats.conditional_rows, 57);
    assert_eq!(stats.verified_rows, 8);
    assert_eq!(stats.unverified_rows, 70);
    assert_eq!(stats.passing_rows, stats.verified_rows);
}

#[test]
fn negative_control_empty_conditional_row_is_rejected() {
    let mut doc = load_golden();
    let r19 = doc.rows.iter_mut().find(|r| r.id == "R19").expect("R19");
    r19.conditions.clear();
    let errs = validate_matrix_doc(&doc, &server_rust_root()).unwrap_err();
    assert!(
        errs.iter()
            .any(|e| e.contains("R19") && e.contains("condition")),
        "expected empty condition error, got: {errs:?}"
    );
}

#[test]
fn negative_control_missing_or_comment_only_verified_test_is_rejected() {
    let mut doc = load_golden();
    let r19 = doc.rows.iter_mut().find(|r| r.id == "R19").expect("R19");
    r19.ledger.tests = vec![
        "server-rust/bins/momo-server/tests/permission_matrix_pg.rs#nonexistent_test_999"
            .to_string(),
    ];
    let errs = validate_matrix_doc(&doc, &server_rust_root()).unwrap_err();
    assert!(
        errs.iter().any(|e| e.contains("nonexistent_test_999")),
        "expected missing test function error, got: {errs:?}"
    );

    let comment_only = collect_rust_test_functions(
        "// #[tokio::test]\n// async fn ghost_fn() {}\nconst S: &str = \"#[test]\\nfn str_fn() {}\";\n",
    );
    assert!(!comment_only.contains("ghost_fn"));
    assert!(!comment_only.contains("str_fn"));
}

#[test]
fn negative_control_unverified_rows_are_never_counted_as_passing() {
    let mut doc = load_golden();
    let baseline_passing = count_passing_rows(&doc.rows);
    assert_eq!(baseline_passing, doc.summary.verified_rows);

    // Inflating summary.verifiedRows to count an unverified row must fail.
    doc.summary.verified_rows += 1;
    let errs = validate_matrix_doc(&doc, &server_rust_root()).unwrap_err();
    assert!(
        errs.iter().any(|e| e.contains("summary mismatch")),
        "expected summary mismatch when inflating verifiedRows, got: {errs:?}"
    );
}

#[test]
fn negative_control_mixed_ledger_and_duplicate_or_missing_rows_are_rejected() {
    // 1. verified row carrying ownerSlot
    let mut doc = load_golden();
    doc.rows
        .iter_mut()
        .find(|r| r.id == "R19")
        .expect("R19")
        .ledger
        .owner_slot = Some("채널 보관".to_string());
    let errs = validate_matrix_doc(&doc, &server_rust_root()).unwrap_err();
    assert!(errs.iter().any(|e| e.contains("must not set ownerSlot")));

    // 2. unverified row carrying tests
    let mut doc = load_golden();
    doc.rows
        .iter_mut()
        .find(|r| r.id == "R01")
        .expect("R01")
        .ledger
        .tests = vec![
        "server-rust/bins/momo-server/tests/permission_matrix_pg.rs#r19_channel_archive_and_unarchive_matrix"
            .to_string(),
    ];
    let errs = validate_matrix_doc(&doc, &server_rust_root()).unwrap_err();
    assert!(errs
        .iter()
        .any(|e| e.contains("must not list verified tests")));

    // 3. duplicate row (replacing R78 with R77)
    let mut doc = load_golden();
    let r77 = doc.rows[76].clone();
    doc.rows[77] = r77;
    let errs = validate_matrix_doc(&doc, &server_rust_root()).unwrap_err();
    assert!(errs.iter().any(|e| e.contains("duplicate row id: R77")));
    assert!(errs.iter().any(|e| e.contains("missing row id: R78")));
}
