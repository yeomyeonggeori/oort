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

/// R100..R105 are held by the ADR-0196 amendment (agent memo) and R106 by #8080 until their own
/// cells add them.
const LAST_ROW_NUMBER: usize = 124;
const RESERVED_ROW_NUMBERS: std::ops::RangeInclusive<usize> = 100..=106;
const EXPECTED_ROW_COUNT: usize = 117;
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

const MATRIX_FILENAME_SUFFIX: &str = "permission-matrix.golden.json";

#[derive(Debug, Default)]
struct AnalyzedRustTestFile {
    functions: BTreeMap<String, BTreeSet<String>>,
    file_reads_matrix: bool,
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn contains_ident(haystack: &str, ident: &str) -> bool {
    let bytes = haystack.as_bytes();
    let needle = ident.as_bytes();
    if needle.is_empty() || bytes.len() < needle.len() {
        return false;
    }
    let mut start = 0;
    while let Some(rel) = haystack[start..].find(ident) {
        let pos = start + rel;
        let end = pos + needle.len();
        let before_ok = pos == 0 || !is_ident_byte(bytes[pos - 1]);
        let after_ok = end == bytes.len() || !is_ident_byte(bytes[end]);
        if before_ok && after_ok {
            return true;
        }
        start = pos + 1;
    }
    false
}

/// Scan Rust source into `(code_masked, string_tokens)`.
///
/// `code_masked` preserves exact byte offsets and line structure of `source`, replacing
/// comments, string literals, and char/byte literals with ASCII spaces (keeping `\n`).
/// `string_tokens` lists `(byte_start, byte_end, decoded_value)` for every non-comment
/// string literal in the file.
fn scan_rust_source(source: &str) -> (String, Vec<(usize, usize, String)>) {
    let bytes = source.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut strings = Vec::new();
    let mut i = 0;

    while i < n {
        let prev_is_ident = i > 0 && is_ident_byte(bytes[i - 1]);

        // Line comment
        if bytes[i] == b'/' && i + 1 < n && bytes[i + 1] == b'/' {
            while i < n && bytes[i] != b'\n' {
                out.push(' ');
                i += 1;
            }
            continue;
        }

        // Nested block comment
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
                    out.push(if bytes[i] == b'\n' { '\n' } else { ' ' });
                    i += 1;
                }
            }
            continue;
        }

        // Raw string: r#"..."#, br#"..."#, cr#"..."#
        if !prev_is_ident
            && (bytes[i] == b'r'
                || ((bytes[i] == b'b' || bytes[i] == b'c') && i + 1 < n && bytes[i + 1] == b'r'))
        {
            let start = i;
            let mut j = i + if bytes[i] == b'r' { 1 } else { 2 };
            let mut hashes = 0usize;
            while j < n && bytes[j] == b'#' {
                hashes += 1;
                j += 1;
            }
            if j < n && bytes[j] == b'"' {
                for _ in start..=j {
                    out.push(' ');
                }
                let content_start = j + 1;
                i = content_start;
                while i < n {
                    if bytes[i] == b'"'
                        && i + 1 + hashes <= n
                        && bytes[i + 1..i + 1 + hashes].iter().all(|&b| b == b'#')
                    {
                        let val = source[content_start..i].to_string();
                        for _ in 0..=hashes {
                            out.push(' ');
                        }
                        i += 1 + hashes;
                        strings.push((start, i, val));
                        break;
                    }
                    out.push(if bytes[i] == b'\n' { '\n' } else { ' ' });
                    i += 1;
                }
                continue;
            }
        }

        // Regular / byte / c string literal: "...", b"...", c"..."
        if bytes[i] == b'"'
            || (!prev_is_ident
                && (bytes[i] == b'b' || bytes[i] == b'c')
                && i + 1 < n
                && bytes[i + 1] == b'"')
        {
            let start = i;
            if bytes[i] != b'"' {
                out.push(' ');
                i += 1;
            }
            out.push(' ');
            i += 1;
            let mut val = String::new();
            while i < n {
                if bytes[i] == b'\\' && i + 1 < n {
                    let esc = bytes[i + 1];
                    if esc == b'\n' {
                        out.push(' ');
                        out.push('\n');
                    } else {
                        out.push_str("  ");
                        match esc {
                            b'n' => val.push('\n'),
                            b'r' => val.push('\r'),
                            b't' => val.push('\t'),
                            b'0' => val.push('\0'),
                            b'"' => val.push('"'),
                            b'\\' => val.push('\\'),
                            other => {
                                val.push('\\');
                                val.push(other as char);
                            }
                        }
                    }
                    i += 2;
                } else if bytes[i] == b'"' {
                    out.push(' ');
                    i += 1;
                    strings.push((start, i, val));
                    break;
                } else {
                    let ch = source[i..].chars().next().expect("valid utf8 boundary");
                    val.push(ch);
                    for &b in &bytes[i..i + ch.len_utf8()] {
                        out.push(if b == b'\n' { '\n' } else { ' ' });
                    }
                    i += ch.len_utf8();
                }
            }
            continue;
        }

        // Char or byte char literal ('x', '\'', '{', b'"'), without confusing lifetimes ('a, 'static)
        if bytes[i] == b'\''
            || (!prev_is_ident && bytes[i] == b'b' && i + 1 < n && bytes[i + 1] == b'\'')
        {
            let q = if bytes[i] == b'b' { i + 1 } else { i };
            if q + 1 < n && bytes[q + 1] == b'\\' {
                let mut k = q + 2;
                let mut found_close = false;
                while k < n && bytes[k] != b'\n' {
                    if bytes[k] == b'\'' {
                        found_close = true;
                        k += 1;
                        break;
                    }
                    k += 1;
                }
                if found_close {
                    for _ in i..k {
                        out.push(' ');
                    }
                    i = k;
                    continue;
                }
            } else if q + 1 < n
                && bytes[q + 1] != b'\''
                && bytes[q + 1] != b'\\'
                && bytes[q + 1] != b'\n'
            {
                let ch = source[q + 1..].chars().next().expect("valid utf8 boundary");
                let close = q + 1 + ch.len_utf8();
                if close < n && bytes[close] == b'\'' {
                    for _ in i..=close {
                        out.push(' ');
                    }
                    i = close + 1;
                    continue;
                }
            }
        }

        let ch = source[i..].chars().next().expect("valid utf8 boundary");
        out.push(ch);
        i += ch.len_utf8();
    }
    debug_assert_eq!(out.len(), source.len());
    (out, strings)
}

fn is_test_attribute(line: &str) -> bool {
    let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains("#[test]")
        || compact.contains("#[test(")
        || compact.contains("#[tokio::test")
        || compact.contains("#[sqlx::test")
        || compact.contains("#[async_std::test")
}

fn is_disabled_cfg(line: &str) -> bool {
    let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains("#[cfg(any())]")
}

/// Extract `(fn_name, byte_offset_after_open_paren)` from a masked line.
fn extract_fn_name_and_paren_end(line: &str) -> Option<(String, usize)> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i + 2 <= bytes.len() {
        if &bytes[i..i + 2] == b"fn"
            && (i == 0 || !is_ident_byte(bytes[i - 1]))
            && (i + 2 < bytes.len() && bytes[i + 2].is_ascii_whitespace())
        {
            let mut j = i + 2;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            let name_start = j;
            while j < bytes.len() && is_ident_byte(bytes[j]) {
                j += 1;
            }
            if j > name_start {
                let name = &line[name_start..j];
                let mut k = j;
                while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k < bytes.len() && bytes[k] == b'(' {
                    return Some((name.to_string(), k + 1));
                }
            }
        }
        i += 1;
    }
    None
}

fn extract_fn_body_span(code_masked: &str, search_from: usize) -> Option<(usize, usize)> {
    let bytes = code_masked.as_bytes();
    let n = bytes.len();
    let mut i = search_from;
    let mut paren_depth = 1usize;
    let mut bracket_depth = 0usize;
    let mut body_start = None;

    while i < n {
        match bytes[i] {
            b'(' => paren_depth += 1,
            b')' => paren_depth = paren_depth.saturating_sub(1),
            b'[' => bracket_depth += 1,
            b']' => bracket_depth = bracket_depth.saturating_sub(1),
            b'{' if paren_depth == 0 && bracket_depth == 0 => {
                body_start = Some(i);
                break;
            }
            b';' if paren_depth == 0 && bracket_depth == 0 => return None,
            _ => {}
        }
        i += 1;
    }

    let start = body_start?;
    let mut depth = 0usize;
    let mut k = start;
    while k < n {
        match bytes[k] {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((start, k + 1));
                }
            }
            _ => {}
        }
        k += 1;
    }
    None
}

fn analyze_rust_test_file(source: &str) -> AnalyzedRustTestFile {
    let (code_masked, string_tokens) = scan_rust_source(source);
    let file_reads_matrix = string_tokens
        .iter()
        .any(|(_, _, val)| val.ends_with(MATRIX_FILENAME_SUFFIX))
        || contains_ident(&code_masked, "load_verified_row");

    let mut functions: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut pending_test = false;
    let mut disabled = false;
    let mut offset = 0usize;

    for raw_line in code_masked.split_inclusive('\n') {
        let line = raw_line.trim();
        if line.is_empty() {
            offset += raw_line.len();
            continue;
        }
        if line.contains("#[") {
            if is_test_attribute(line) {
                pending_test = true;
            }
            if is_disabled_cfg(line) {
                disabled = true;
            }
        }
        if pending_test {
            if let Some((name, local_paren_end)) = extract_fn_name_and_paren_end(raw_line) {
                if !disabled {
                    if let Some((body_start, body_end)) =
                        extract_fn_body_span(&code_masked, offset + local_paren_end)
                    {
                        let entry = functions.entry(name).or_default();
                        for (s, e, val) in &string_tokens {
                            if *s >= body_start && *e <= body_end {
                                entry.insert(val.clone());
                            }
                        }
                    }
                }
                pending_test = false;
                disabled = false;
            } else if !line.starts_with("#[") && (line.ends_with(';') || line.contains('{')) {
                pending_test = false;
                disabled = false;
            }
        } else if !line.starts_with("#[") {
            disabled = false;
        }
        offset += raw_line.len();
    }

    AnalyzedRustTestFile {
        functions,
        file_reads_matrix,
    }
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
        errors.push("source counts must be 117 / 7 / 819".to_string());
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

    let expected_ids: Vec<String> = (1..=LAST_ROW_NUMBER)
        .filter(|i| !RESERVED_ROW_NUMBERS.contains(i))
        .map(|i| format!("R{i:02}"))
        .collect();
    let mut seen_ids = BTreeSet::new();
    let mut file_cache: BTreeMap<PathBuf, AnalyzedRustTestFile> = BTreeMap::new();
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
                    let analyzed = file_cache.entry(abs_path.clone()).or_insert_with(|| {
                        let text = std::fs::read_to_string(&abs_path).unwrap_or_default();
                        analyze_rust_test_file(&text)
                    });
                    match analyzed.functions.get(fn_name) {
                        None => {
                            errors.push(format!(
                                "{}: verified test function '{fn_name}' not found in '{path_part}'",
                                row.id
                            ));
                        }
                        Some(body_strings) => {
                            if !analyzed.file_reads_matrix {
                                errors.push(format!(
                                    "{}: verified test file '{path_part}' does not reference permission-matrix.golden.json or load_verified_row",
                                    row.id
                                ));
                            }
                            if !body_strings.contains(&row.id) {
                                errors.push(format!(
                                    "{}: verified test function '{fn_name}' body does not directly read row id '{}' in '{path_part}'",
                                    row.id, row.id
                                ));
                            }
                        }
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
        errors.push("rows must be ordered R01..R99, R107..R124".to_string());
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
    assert_eq!(stats.rows, 117);
    assert_eq!(stats.cells, 819);
    assert_eq!(stats.conditional_rows, 91);
    assert_eq!(stats.verified_rows, 17);
    assert_eq!(stats.unverified_rows, 100);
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

    let comment_only = analyze_rust_test_file(
        "// #[tokio::test]\n// async fn ghost_fn() {}\nconst S: &str = \"#[test]\\nfn str_fn() {}\";\n",
    );
    assert!(!comment_only.functions.contains_key("ghost_fn"));
    assert!(!comment_only.functions.contains_key("str_fn"));
}

#[test]
fn negative_control_verified_test_must_directly_read_row_id() {
    // 1. Existing real test function for a different row (R35) cannot satisfy R19.
    let mut doc = load_golden();
    let r19 = doc.rows.iter_mut().find(|r| r.id == "R19").expect("R19");
    r19.ledger.tests = vec![
        "server-rust/bins/momo-server/tests/permission_matrix_pg.rs#r35_server_default_key_management_matrix"
            .to_string(),
    ];
    let errs = validate_matrix_doc(&doc, &server_rust_root()).unwrap_err();
    assert!(
        errs.iter()
            .any(|e| e.contains("R19") && e.contains("does not directly read row id 'R19'")),
        "expected row-id binding error, got: {errs:?}"
    );

    // 2. Comment-only row ID, message substring, sibling fn, and non-matrix file are all caught.
    let synthetic = analyze_rust_test_file(
        r#"
const MATRIX_JSON: &str = include_str!("permission-matrix.golden.json");
#[tokio::test]
async fn only_comment_r19() {
    // load_verified_row("R19", "only_comment_r19");
    let _ = MATRIX_JSON;
}
#[tokio::test]
async fn only_substring_r19() {
    assert!(true, "R19 passed");
}
fn sibling_helper() -> &'static str { "R19" }
#[tokio::test]
async fn sibling_only_r19() {
    let _ = sibling_helper();
}
#[tokio::test]
async fn char_literal_and_real_r19() {
    let _ = ('{', '}', '"', '\'');
    let _ = "R19";
}
"#,
    );
    assert!(synthetic.file_reads_matrix);
    assert!(!synthetic.functions["only_comment_r19"].contains("R19"));
    assert!(!synthetic.functions["only_substring_r19"].contains("R19"));
    assert!(!synthetic.functions["sibling_only_r19"].contains("R19"));
    assert!(synthetic.functions["char_literal_and_real_r19"].contains("R19"));

    let unrelated = analyze_rust_test_file(
        r#"
#[test]
fn unrelated_fn() {
    assert_eq!("R19", "R19");
}
"#,
    );
    assert!(!unrelated.file_reads_matrix);
    assert!(unrelated.functions["unrelated_fn"].contains("R19"));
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

    // 3. duplicate row (replacing R95 with R94)
    let mut doc = load_golden();
    let r94 = doc.rows[93].clone();
    doc.rows[94] = r94;
    let errs = validate_matrix_doc(&doc, &server_rust_root()).unwrap_err();
    assert!(errs.iter().any(|e| e.contains("duplicate row id: R94")));
    assert!(errs.iter().any(|e| e.contains("missing row id: R95")));
}
