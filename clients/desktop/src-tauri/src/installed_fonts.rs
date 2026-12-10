//! Installed font family names on this Mac (#6603, 시안 8 C9 ④).
//!
//! WKWebView does not expose `window.queryLocalFonts`, so the desktop shell asks
//! CoreText (`CTFontManagerCopyAvailableFontFamilyNames`) for the family names
//! installed on this Mac.
//!
//! Boundary:
//! 1. **Zero arguments.** The webview sends nothing into this command.
//! 2. **Family names only.** CoreText returns `CFString` family names — never file
//!    paths, URLs, or font file bytes. Every name is normalized (NFC on macOS),
//!    checked against the same character allowlist and 64-unit length ceiling as
//!    `packages/momo-core/src/design/fontName.ts`, and dot-prefixed private macOS
//!    system UI font names (e.g. `.AppleSystemUIFont`) are dropped.
//! 3. **Main local webview only.** Granted only by `capabilities/fonts.json`
//!    (`webviews: ["main"]`, `platforms: ["macOS"]`, no `remote`). The module is
//!    private in `lib.rs` with zero callers outside the Tauri invoke handler.
//! 4. **Off the main thread.** Runs on `spawn_blocking` so font catalog reads
//!    never block the UI thread.

use std::collections::BTreeSet;

/// Same length ceiling as `packages/momo-core/src/design/fontName.ts` (`FONT_NAME_MAX`),
/// measured in UTF-16 code units to match JavaScript `string.length`.
pub const FONT_NAME_MAX: usize = 64;

/// Hard upper bound on returned family names so an anomalous catalog cannot flood IPC.
pub const MAX_FONT_FAMILIES: usize = 4096;

/// Character allowlist matching `FONT_NAME_PATTERN` (`^[\p{L}\p{M}\p{N} ._+&-]+$`)
/// for NFC-normalized family names. Path separators (`/`, `\`, `:`), quotes, braces,
/// semicolons, commas, angle brackets, and control characters are all rejected.
fn is_allowed_font_char(c: char) -> bool {
    c.is_alphabetic() || c.is_numeric() || matches!(c, ' ' | '.' | '_' | '+' | '&' | '-')
}

/// Normalize one candidate family name and return `None` if it falls outside the
/// safe family-name rule or is a dot-prefixed hidden system font.
pub fn normalize_font_family(raw: &str) -> Option<String> {
    let folded = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if folded.is_empty() || folded.starts_with('.') {
        return None;
    }
    if folded.encode_utf16().count() > FONT_NAME_MAX {
        return None;
    }
    if !folded.chars().all(is_allowed_font_char) {
        return None;
    }
    Some(folded)
}

/// Filter, deduplicate, sort, and bound a list of raw font family names.
pub fn sanitize_font_families<I, S>(raw: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut set = BTreeSet::new();
    for item in raw {
        if let Some(clean) = normalize_font_family(item.as_ref()) {
            set.insert(clean);
            if set.len() >= MAX_FONT_FAMILIES {
                break;
            }
        }
    }
    set.into_iter().collect()
}

#[cfg(target_os = "macos")]
fn read_macos_font_families() -> Vec<String> {
    use core_foundation::array::CFArray;
    use core_foundation::base::TCFType;
    use core_foundation::string::CFString;
    use core_foundation_sys::array::CFArrayRef;
    use unicode_normalization::UnicodeNormalization;

    #[link(name = "CoreText", kind = "framework")]
    extern "C" {
        fn CTFontManagerCopyAvailableFontFamilyNames() -> CFArrayRef;
    }

    // SAFETY: `CTFontManagerCopyAvailableFontFamilyNames` takes no arguments and
    // returns an owned `CFArrayRef` of `CFString` family names (Core Foundation
    // Create Rule), or NULL on failure. `wrap_under_create_rule` takes ownership
    // and releases the array on drop.
    let raw = unsafe { CTFontManagerCopyAvailableFontFamilyNames() };
    if raw.is_null() {
        return Vec::new();
    }
    let array: CFArray<CFString> = unsafe { CFArray::wrap_under_create_rule(raw) };
    let names = array
        .iter()
        .map(|entry| entry.to_string().nfc().collect::<String>())
        .collect::<Vec<_>>();
    sanitize_font_families(names)
}

/// Return the sorted, deduplicated list of font family names installed on this Mac.
///
/// Takes zero arguments and returns family name strings only (no file paths, no bytes).
#[tauri::command]
pub async fn installed_fonts_list() -> Result<Vec<String>, String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(read_macos_font_families)
            .await
            .map_err(|_| "font_list_failed".to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("unsupported_platform".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SRC: &str = include_str!("installed_fonts.rs");

    fn code_only() -> String {
        SRC.split("#[cfg(test)]")
            .next()
            .unwrap_or_default()
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn the_command_takes_no_arguments_and_returns_only_strings() {
        let code = code_only();
        assert!(
            code.contains("pub async fn installed_fonts_list() -> Result<Vec<String>, String>"),
            "installed_fonts_list signature must take zero arguments and return Vec<String>"
        );
    }

    #[test]
    fn no_filesystem_process_or_font_url_access_exists_here() {
        let code = code_only();
        for forbidden in [
            "std::fs",
            "File::",
            "read_to_string",
            "Command::new",
            "CTFontDescriptor",
            "kCTFontURLAttribute",
            "CFURL",
            "PathBuf",
            "Path::",
        ] {
            assert!(
                !code.contains(forbidden),
                "{forbidden} must not appear in installed_fonts.rs production code"
            );
        }
    }

    #[test]
    fn sanitize_keeps_valid_names_and_drops_paths_injections_and_hidden_fonts() {
        let input = [
            "Pretendard",
            "Apple SD Gothic Neo",
            "  SF   Mono \n",
            "D2Coding",
            "D2Coding",
            "나눔고딕",
            "IBM Plex Sans KR",
            "Fira Code-Retina",
            "Font_1.0+Pro&Co",
            ".AppleSystemUIFont",
            ".SF NS",
            "../etc/passwd",
            "/System/Library/Fonts/Helvetica.ttc",
            "C:\\Windows\\Fonts\\arial.ttf",
            "file:///Library/Fonts/Pretendard.otf",
            "Evil\"; } body { display:none",
            "url(https://evil.example/x)",
            "Font, Fallback",
            "Font\u{0000}Null",
            "",
            "   ",
        ];
        let out = sanitize_font_families(input);
        assert_eq!(
            out,
            vec![
                "Apple SD Gothic Neo",
                "D2Coding",
                "Fira Code-Retina",
                "Font_1.0+Pro&Co",
                "IBM Plex Sans KR",
                "Pretendard",
                "SF Mono",
                "나눔고딕",
            ]
        );
    }

    #[test]
    fn sanitize_enforces_length_ceiling_and_family_cap() {
        let exact = "A".repeat(FONT_NAME_MAX);
        let too_long = "A".repeat(FONT_NAME_MAX + 1);
        assert_eq!(normalize_font_family(&exact), Some(exact.clone()));
        assert_eq!(normalize_font_family(&too_long), None);

        let many: Vec<String> = (0..(MAX_FONT_FAMILIES + 50))
            .map(|i| format!("Font {i:05}"))
            .collect();
        let bounded = sanitize_font_families(many);
        assert_eq!(bounded.len(), MAX_FONT_FAMILIES);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_lists_only_sanitized_family_names_with_zero_paths_or_bytes() {
        let families = read_macos_font_families();
        assert!(
            !families.is_empty(),
            "macOS CoreText must report installed font families"
        );
        assert!(
            families
                .iter()
                .any(|name| name == "Helvetica" || name == "Apple SD Gothic Neo"),
            "expected a standard macOS font family, got first 10: {:?}",
            &families[..families.len().min(10)]
        );
        for window in families.windows(2) {
            assert!(window[0] < window[1], "families must be sorted and unique");
        }
        for name in &families {
            assert!(!name.starts_with('.'), "hidden system font leaked: {name}");
            assert!(
                !name.contains('/') && !name.contains('\\') && !name.contains(':'),
                "path-like string leaked: {name}"
            );
            let lower = name.to_ascii_lowercase();
            for ext in [".ttf", ".otf", ".ttc", ".dfont", ".woff", ".woff2"] {
                assert!(!lower.ends_with(ext), "font filename leaked: {name}");
            }
            assert_eq!(
                normalize_font_family(name).as_deref(),
                Some(name.as_str()),
                "returned family failed normalization invariant: {name}"
            );
        }
    }
}
