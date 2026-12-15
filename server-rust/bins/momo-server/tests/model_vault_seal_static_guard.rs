//! #6665 (ADR-0228 D4 금1 ②-1) — Static source guard for API zero-direct-sealing.
//!
//! Covers:
//! - Acceptance #1: `momo-server` production source has **0 direct model-key
//!   sealing calls** (enforced by an explicit forbidden-call list). Reverting
//!   any of the 3 registration paths (`PUT /v1/provider/link`,
//!   `PUT /v1/provider/link/chain`, `POST /v1/workspaces/{ws}/personal-keys`)
//!   to direct sealing or post-save decryption turns this test RED.
//!
//! - #7235 (ADR-0228 D4 금1 ②-2a): `momo-server` production source opens **no model-key
//!   envelope** outside an explicit exception list — direct open calls, the vault reader, and
//!   wrappers that open inside (`team_key_opens`) all count. Emptying the list means a real 0.
//!   The team-key read handlers (`get`, `get_chain`, `delete_chain`) also never touch the master.
//!
//! Note: Acceptance #9 (0 public ports in self-host compose, host-network
//! compose, Railway catalog, and Caddy public edges) is enforced in
//! `scripts/tests/check_railway_catalog.py` so Rust tests never read outside
//! `server-rust/` (preserving `scripts/tests/pr_ci_rust_external_inputs.py`).

use std::fs;
use std::path::{Path, PathBuf};

/// Explicit list of direct model-key sealing / write functions that MUST NEVER
/// appear in `momo-server` production source code (Acceptance #1).
const FORBIDDEN_DIRECT_SEAL_CALLS: &[&str] = &[
    "seal_bearer",
    "seal_v2",
    "seal_v2_with_rng",
    "reseal_link_credential",
    "reseal_link_envelope",
    "key_fingerprint",
    "upsert_link",
    "upsert_link_with_id",
    "upsert_link_envelope",
    "replace_chain_entries",
    "issue_personal_link_in_tx",
    "issue_personal_link_with_id_in_tx",
    "issue_personal_link_envelope_in_tx",
];

/// Envelope-opening functions that MUST NOT be called inside the 3 registration
/// handlers (`put`, `put_chain`, `issue`) to rebuild responses after saving.
const FORBIDDEN_POST_SAVE_OPEN_CALLS: &[&str] = &[
    "decrypt_link",
    "decrypt_link_for_vault",
    "decrypt_chain_entry",
    "decrypt_chain_entry_for_vault",
    "decrypt_personal_link",
    "decrypt_personal_link_for_vault",
    "open_bearer",
    "open_v2",
    "open_stored_model_secret",
    "master_key",
];

fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let mut entries: Vec<PathBuf> = fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("read_dir {}: {e}", dir.display()))
        .map(|entry| entry.expect("dir entry").path())
        .collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().and_then(|s| s.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

/// Strip line/block comments and string/char literals while preserving newlines
/// and structural tokens (`{`, `}`, `[`, `]`, `;`, identifiers), so brace
/// counting and identifier scans never confuse comments or strings with code.
fn strip_comments_and_strings(src: &str) -> String {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        // Line comment: // ...
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Nested block comment: /* ... */
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            let mut depth = 1usize;
            while i < len && depth > 0 {
                if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    if bytes[i] == b'\n' {
                        out.push('\n');
                    }
                    i += 1;
                }
            }
            out.push(' ');
            continue;
        }
        // Raw string literal: r"...", r#"..."#, br#"..."#
        let raw_start = if bytes[i] == b'r' {
            Some(i + 1)
        } else if i + 1 < len && bytes[i] == b'b' && bytes[i + 1] == b'r' {
            Some(i + 2)
        } else {
            None
        };
        if let Some(mut j) = raw_start {
            // Ensure preceding byte isn't an identifier char (avoid matching `for"` etc.).
            let prev_ident =
                i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
            if !prev_ident {
                let mut hashes = 0usize;
                while j < len && bytes[j] == b'#' {
                    hashes += 1;
                    j += 1;
                }
                if j < len && bytes[j] == b'"' {
                    j += 1;
                    while j < len {
                        if bytes[j] == b'\n' {
                            out.push('\n');
                        }
                        if bytes[j] == b'"' {
                            let mut end_hashes = 0usize;
                            while j + 1 + end_hashes < len
                                && end_hashes < hashes
                                && bytes[j + 1 + end_hashes] == b'#'
                            {
                                end_hashes += 1;
                            }
                            if end_hashes == hashes {
                                j += 1 + hashes;
                                break;
                            }
                        }
                        j += 1;
                    }
                    out.push(' ');
                    i = j;
                    continue;
                }
            }
        }
        // Regular string literal: "..." (or b"...")
        if bytes[i] == b'"' {
            i += 1;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    if bytes[i + 1] == b'\n' {
                        out.push('\n');
                    }
                    i += 2;
                } else if bytes[i] == b'"' {
                    i += 1;
                    break;
                } else {
                    if bytes[i] == b'\n' {
                        out.push('\n');
                    }
                    i += 1;
                }
            }
            out.push(' ');
            continue;
        }
        // Char literal: 'x' or '\n' (avoid lifetimes like `'static` or `'a`)
        if bytes[i] == b'\'' {
            if i + 2 < len && bytes[i + 1] == b'\\' {
                let mut j = i + 2;
                while j < len && bytes[j] != b'\'' && bytes[j] != b'\n' {
                    j += 1;
                }
                if j < len && bytes[j] == b'\'' {
                    out.push(' ');
                    i = j + 1;
                    continue;
                }
            } else if i + 2 < len && bytes[i + 2] == b'\'' && bytes[i + 1] != b'\n' {
                out.push(' ');
                i += 3;
                continue;
            }
        }

        let ch = src[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Remove `#[cfg(test)]` items (modules, functions, uses, etc.) using balanced
/// brace/semicolon scanning so any production code placed after a `#[cfg(test)]`
/// block is still scanned.
fn strip_cfg_test_items(code: &str) -> String {
    let bytes = code.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if bytes[i] == b'#' && i + 1 < len && bytes[i + 1] == b'[' {
            // Find matching ']'
            let attr_start = i;
            let mut j = i + 2;
            let mut bracket_depth = 1usize;
            while j < len && bracket_depth > 0 {
                match bytes[j] {
                    b'[' => bracket_depth += 1,
                    b']' => bracket_depth -= 1,
                    _ => {}
                }
                j += 1;
            }
            let attr_text = &code[attr_start..j];
            let compact: String = attr_text.chars().filter(|c| !c.is_whitespace()).collect();
            if compact == "#[cfg(test)]" {
                // Skip additional attributes stacked on the same test item, then
                // skip until the end of the item (`;` or balanced `{ ... }`).
                let mut k = j;
                loop {
                    while k < len && bytes[k].is_ascii_whitespace() {
                        if bytes[k] == b'\n' {
                            out.push('\n');
                        }
                        k += 1;
                    }
                    if k + 1 < len && bytes[k] == b'#' && bytes[k + 1] == b'[' {
                        k += 2;
                        let mut bd = 1usize;
                        while k < len && bd > 0 {
                            match bytes[k] {
                                b'[' => bd += 1,
                                b']' => bd -= 1,
                                b'\n' => out.push('\n'),
                                _ => {}
                            }
                            k += 1;
                        }
                        continue;
                    }
                    break;
                }
                while k < len {
                    match bytes[k] {
                        b'\n' => {
                            out.push('\n');
                            k += 1;
                        }
                        b';' => {
                            k += 1;
                            break;
                        }
                        b'{' => {
                            let mut brace_depth = 1usize;
                            k += 1;
                            while k < len && brace_depth > 0 {
                                match bytes[k] {
                                    b'{' => brace_depth += 1,
                                    b'}' => brace_depth -= 1,
                                    b'\n' => out.push('\n'),
                                    _ => {}
                                }
                                k += 1;
                            }
                            break;
                        }
                        _ => k += 1,
                    }
                }
                i = k;
                continue;
            }
        }
        let ch = code[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn contains_identifier(code: &str, ident: &str) -> bool {
    let bytes = code.as_bytes();
    let needle = ident.as_bytes();
    if needle.is_empty() || needle.len() > bytes.len() {
        return false;
    }
    let is_ident_char = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let mut start = 0;
    while let Some(pos) = code[start..].find(ident) {
        let abs = start + pos;
        let left_ok = abs == 0 || !is_ident_char(bytes[abs - 1]);
        let right_idx = abs + needle.len();
        let right_ok = right_idx == bytes.len() || !is_ident_char(bytes[right_idx]);
        if left_ok && right_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

/// Extract the balanced body of `pub async fn <name>(...) { ... }` from
/// stripped production Rust code.
fn extract_pub_async_fn_body(code: &str, fn_name: &str) -> String {
    let sig = format!("pub async fn {fn_name}(");
    let start = code
        .find(&sig)
        .unwrap_or_else(|| panic!("expected `{sig}` in production code"));
    let brace_open = code[start..]
        .find('{')
        .map(|off| start + off)
        .unwrap_or_else(|| panic!("expected opening brace for `{sig}`"));
    let bytes = code.as_bytes();
    let mut depth = 1usize;
    let mut i = brace_open + 1;
    while i < bytes.len() && depth > 0 {
        match bytes[i] {
            b'{' => depth += 1,
            b'}' => depth -= 1,
            _ => {}
        }
        i += 1;
    }
    assert_eq!(depth, 0, "unbalanced braces for `{sig}`");
    code[start..i].to_string()
}

/// Acceptance #1: API production source has 0 direct model-key sealing calls,
/// and all 3 registration handlers delegate via `.seal(` without decrypting
/// after saving.
#[test]
fn api_source_has_zero_direct_model_key_sealing_calls() {
    let server_src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rs_files(&server_src, &mut files);
    assert!(!files.is_empty(), "momo-server/src must contain .rs files");

    let mut violations = Vec::new();
    for file in &files {
        let raw =
            fs::read_to_string(file).unwrap_or_else(|e| panic!("read {}: {e}", file.display()));
        let prod = strip_cfg_test_items(&strip_comments_and_strings(&raw));
        for &forbidden in FORBIDDEN_DIRECT_SEAL_CALLS {
            if contains_identifier(&prod, forbidden) {
                violations.push(format!(
                    "{}: forbidden direct sealing/write identifier `{forbidden}`",
                    file.strip_prefix(&server_src).unwrap_or(file).display()
                ));
            }
        }
    }
    assert!(
        violations.is_empty(),
        "API production source must have 0 direct model-key sealing calls (ADR-0228 D4 #6665):\n{}",
        violations.join("\n")
    );

    // Verify all 3 registration paths delegate to the internal worker sealer
    // and never call envelope-opening or master_key helpers to build responses.
    let provider_link_prod = strip_cfg_test_items(&strip_comments_and_strings(
        &fs::read_to_string(server_src.join("routes/provider_link.rs")).unwrap(),
    ));
    let personal_links_prod = strip_cfg_test_items(&strip_comments_and_strings(
        &fs::read_to_string(server_src.join("routes/personal_links.rs")).unwrap(),
    ));

    for (label, body) in [
        (
            "routes/provider_link.rs::put",
            extract_pub_async_fn_body(&provider_link_prod, "put"),
        ),
        (
            "routes/provider_link.rs::put_chain",
            extract_pub_async_fn_body(&provider_link_prod, "put_chain"),
        ),
        (
            "routes/personal_links.rs::issue",
            extract_pub_async_fn_body(&personal_links_prod, "issue"),
        ),
    ] {
        assert!(
            body.contains(".seal("),
            "{label} must delegate sealing to ModelVaultSealClient::seal"
        );
        for &forbidden in FORBIDDEN_DIRECT_SEAL_CALLS
            .iter()
            .chain(FORBIDDEN_POST_SAVE_OPEN_CALLS.iter())
        {
            assert!(
                !contains_identifier(&body, forbidden),
                "{label} must not call `{forbidden}`"
            );
        }
    }
}

/// Envelope-opening functions the API must not call anywhere (#7223, ADR-0228 D4 금1 ②-2b): the
/// worker's model vault door opens model keys; the API checks and asks.
const FORBIDDEN_DIRECT_OPEN_CALLS: &[&str] = &[
    "decrypt_link",
    "decrypt_link_for_vault",
    "decrypt_chain_entry",
    "decrypt_chain_entry_for_vault",
    "decrypt_personal_link",
    "decrypt_personal_link_for_vault",
    "open_bearer",
    "open_v2",
    "open_stored_model_secret",
];

/// #7235: calls that open a model-key envelope in-process, directly or wrapped. `team_key_opens`
/// opens the singleton inside; the vault reader (`.reader(`) is how every opener starts.
const FORBIDDEN_API_OPEN_CALLS: &[&str] = &[
    "decrypt_link",
    "decrypt_link_for_vault",
    "decrypt_chain_entry",
    "decrypt_chain_entry_for_vault",
    "decrypt_personal_link",
    "decrypt_personal_link_for_vault",
    "open_bearer",
    "open_v2",
    "open_stored_model_secret",
    "team_key_opens",
];

/// The places that may still open (or hand the master to an opener), each closed by a named later
/// piece. `None` exempts the whole file. A `true` flag makes the function's own name forbidden
/// outside the listed spans, so a new caller of an exempt opener is caught too. Remove an entry when
/// its piece lands — the stale check below fails until you do.
const API_OPEN_EXCEPTIONS: &[(&str, Option<&str>, &str, bool)] = &[
    (
        "config.rs",
        None,
        "loads and separation-checks the master (vault ②-3)",
        false,
    ),
    (
        "routes/provider_link.rs",
        Some("master_key"),
        "DELETE gate (vault ②-3)",
        false,
    ),
];

/// Byte span of `fn <name>(…) { … }` (any visibility / asyncness) in stripped code.
fn fn_span(code: &str, fn_name: &str) -> Option<(usize, usize)> {
    let sig = format!("fn {fn_name}(");
    let start = code.find(&sig)?;
    let open = start + code[start..].find('{')?;
    let bytes = code.as_bytes();
    let mut depth = 0usize;
    for (offset, byte) in bytes[open..].iter().enumerate() {
        match byte {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((start, open + offset + 1));
                }
            }
            _ => {}
        }
    }
    None
}

/// Openers found in `code`: open calls, the vault reader, the master's value (anything but
/// `.is_some()`), and the names of exempt openers called from outside their own spans.
fn opens_in(code: &str) -> Vec<String> {
    let mut found: Vec<String> = FORBIDDEN_API_OPEN_CALLS
        .iter()
        .chain(
            API_OPEN_EXCEPTIONS
                .iter()
                .filter(|exception| exception.3)
                .filter_map(|exception| exception.1.as_ref()),
        )
        .filter(|ident| contains_identifier(code, ident))
        .map(|ident| ident.to_string())
        .collect();
    if code.contains(".reader(") {
        found.push(".reader(".to_string());
    }
    let master = "provider_link_master_key";
    let mut start = 0;
    while let Some(pos) = code[start..].find(master) {
        let after = start + pos + master.len();
        if !code[after..].trim_start().starts_with(".is_some()") {
            found.push(format!("{master} (value)"));
            break;
        }
        start = after;
    }
    found
}

/// #7235: the API opens no model-key envelope outside [`API_OPEN_EXCEPTIONS`], and every
/// exception still opens (so the list only shrinks).
#[test]
fn api_source_opens_no_model_key_envelope_outside_listed_exceptions() {
    let server_src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rs_files(&server_src, &mut files);
    let mut violations = Vec::new();
    for file in &files {
        let rel = file
            .strip_prefix(&server_src)
            .unwrap_or(file)
            .to_string_lossy()
            .replace('\\', "/");
        let mut prod = strip_cfg_test_items(&strip_comments_and_strings(
            &fs::read_to_string(file).unwrap_or_else(|e| panic!("read {rel}: {e}")),
        ));
        for &(path, function, piece, _) in API_OPEN_EXCEPTIONS {
            if path != rel {
                continue;
            }
            let span = match function {
                None => Some((0, prod.len())),
                Some(name) => fn_span(&prod, name),
            };
            let (from, to) = span.unwrap_or_else(|| {
                panic!("exception {path}::{function:?} ({piece}) names nothing — remove it")
            });
            assert!(
                !opens_in(&prod[from..to]).is_empty(),
                "exception {path}::{function:?} ({piece}) no longer opens — remove it from API_OPEN_EXCEPTIONS"
            );
            prod.replace_range(from..to, "");
        }
        for found in opens_in(&prod) {
            violations.push(format!("{rel}: opens a model-key envelope via `{found}`"));
        }
    }
    assert!(
        violations.is_empty(),
        "API production source must not open model-key envelopes (ADR-0228 D4 #7235):\n{}",
        violations.join("\n")
    );

    // The team-key read handlers answer from recorded masked state: no master, no opening.
    let provider_link_prod = strip_cfg_test_items(&strip_comments_and_strings(
        &fs::read_to_string(server_src.join("routes/provider_link.rs")).unwrap(),
    ));
    for handler in ["get", "get_chain", "delete_chain"] {
        let body = extract_pub_async_fn_body(&provider_link_prod, handler);
        assert!(
            contains_identifier(&body, "read_link_mask"),
            "routes/provider_link.rs::{handler} must answer from the recorded masked state"
        );
        for &forbidden in FORBIDDEN_POST_SAVE_OPEN_CALLS {
            assert!(
                !contains_identifier(&body, forbidden),
                "routes/provider_link.rs::{handler} must not call `{forbidden}`"
            );
        }
    }

    // #7436 Acceptance #2: the connection-check handler (`test`) never touches the model master
    // or any envelope opener and delegates live probing to the worker's internal door.
    let test_body = extract_pub_async_fn_body(&provider_link_prod, "test");
    assert!(
        test_body.contains(".probe("),
        "routes/provider_link.rs::test must delegate live probing to ModelVaultSealClient::probe"
    );
    for &forbidden in FORBIDDEN_POST_SAVE_OPEN_CALLS
        .iter()
        .chain(["provider_link_master_key"].iter())
    {
        assert!(
            !contains_identifier(&test_body, forbidden),
            "routes/provider_link.rs::test must not call `{forbidden}`"
        );
    }
}

/// Files that still open a model envelope directly. Empty since #7436 moved the connection check
/// to the worker's internal door: 0 direct model-key opening calls remain in `momo-server/src`.
const STILL_OPENING_DIRECTLY: &[&str] = &[];

/// #7223 / #7436 Acceptance: the API's production source opens model envelopes directly in 0
/// files, and the photo route reaches the team key and the image model only through the worker's
/// door.
#[test]
fn api_source_opens_model_envelopes_only_where_a_slice_is_still_open() {
    assert!(
        STILL_OPENING_DIRECTLY.is_empty(),
        "STILL_OPENING_DIRECTLY must stay empty (ADR-0228 D4 #7436)"
    );
    let server_src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rs_files(&server_src, &mut files);
    let mut opening = Vec::new();
    for file in &files {
        let raw =
            fs::read_to_string(file).unwrap_or_else(|e| panic!("read {}: {e}", file.display()));
        let prod = strip_cfg_test_items(&strip_comments_and_strings(&raw));
        let found: Vec<&str> = FORBIDDEN_DIRECT_OPEN_CALLS
            .iter()
            .copied()
            .filter(|name| contains_identifier(&prod, name))
            .collect();
        if !found.is_empty() {
            let rel = file.strip_prefix(&server_src).unwrap_or(file);
            opening.push((rel.display().to_string(), found));
        }
    }
    let files_opening: Vec<&str> = opening.iter().map(|(file, _)| file.as_str()).collect();
    assert_eq!(
        files_opening, STILL_OPENING_DIRECTLY,
        "API files that open a model envelope directly (ADR-0228 D4, #7223): {opening:?}"
    );

    let photo = strip_cfg_test_items(&strip_comments_and_strings(
        &fs::read_to_string(server_src.join("routes/expression_photo.rs")).unwrap(),
    ));
    for forbidden in [
        "provider_link_master_key",
        "with_provider_link_admin_tx",
        "read_link",
        "read_chain",
        "check_absent_master_key",
        "image_model",
        "generate",
    ] {
        assert!(
            !contains_identifier(&photo, forbidden),
            "routes/expression_photo.rs must not use `{forbidden}`: the worker's door opens the \
             team key and calls the image model (#7223)"
        );
    }
    assert!(
        photo.contains(".photo("),
        "the photo route asks the worker's door"
    );
}
