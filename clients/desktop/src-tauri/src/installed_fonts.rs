//! Installed font family names and supported language tags on this Mac (#6603, #6703).
//!
//! WKWebView does not expose `window.queryLocalFonts`, so the desktop shell asks
//! CoreText (`CTFontCollectionCreateFromAvailableFonts`) for the available font
//! families, their localized family names, and their supported language tags
//! (`kCTFontLanguagesAttribute`).
//!
//! Boundary:
//! 1. **Zero arguments.** The webview sends nothing into this command.
//! 2. **Names and language markers only.** CoreText returns `CFString` family
//!    names (never file paths, URLs, or font file bytes) and BCP-47 language
//!    tags which are collapsed to the closed four-tag CJK allowlist
//!    (`ja`, `ko`, `zh-Hans`, `zh-Hant`). Every name (and optional localized
//!    name) is normalized (NFC on macOS), checked against the same character
//!    allowlist and 64-unit length ceiling as
//!    `packages/momo-core/src/design/fontName.ts`, and dot-prefixed private
//!    macOS system UI font names (e.g. `.AppleSystemUIFont`) are dropped.
//! 3. **Main local webview only.** Granted only by `capabilities/fonts.json`
//!    (`webviews: ["main"]`, `platforms: ["macOS"]`, no `remote`). The module is
//!    private in `lib.rs` with zero callers outside the Tauri invoke handler.
//! 4. **Off the main thread.** Runs on `spawn_blocking` so font catalog reads
//!    never block the UI thread.

use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// Same length ceiling as `packages/momo-core/src/design/fontName.ts` (`FONT_NAME_MAX`),
/// measured in UTF-16 code units to match JavaScript `string.length`.
pub const FONT_NAME_MAX: usize = 64;

/// Hard upper bound on returned family entries so an anomalous catalog cannot flood IPC.
pub const MAX_FONT_FAMILIES: usize = 4096;

/// One installed font family record returned to the local main webview.
/// Closed shape: family name, optional localized family name, and closed language markers only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledFont {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub localized_name: Option<String>,
    pub languages: Vec<String>,
}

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

/// Collapse raw BCP-47 language tags from CoreText into the closed CJK language
/// marker set (`ja`, `ko`, `zh-Hans`, `zh-Hant`).
///
/// Primary subtags are matched exactly so Konkani (`kok`, `kok-Latn`) never
/// matches Korean (`ko`). A bare `"zh"` tag expands to both `"zh-Hans"` and
/// `"zh-Hant"` only when no explicit script/region tag is present on the font.
pub fn normalize_supported_languages<I, S>(raw: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut out = BTreeSet::new();
    let mut saw_bare_zh = false;
    let mut saw_explicit_zh = false;

    for item in raw {
        let trimmed = item.as_ref().trim();
        if trimmed.is_empty() {
            continue;
        }
        let parts: Vec<String> = trimmed
            .split(['-', '_'])
            .filter(|part| !part.is_empty())
            .map(|part| part.to_ascii_lowercase())
            .collect();
        let Some(primary) = parts.first().map(String::as_str) else {
            continue;
        };
        match primary {
            "ko" => {
                out.insert("ko".to_string());
            }
            "ja" => {
                out.insert("ja".to_string());
            }
            "zh" => {
                let rest = &parts[1..];
                if rest
                    .iter()
                    .any(|tag| matches!(tag.as_str(), "hant" | "tw" | "hk" | "mo"))
                {
                    out.insert("zh-Hant".to_string());
                    saw_explicit_zh = true;
                } else if rest
                    .iter()
                    .any(|tag| matches!(tag.as_str(), "hans" | "cn" | "sg"))
                {
                    out.insert("zh-Hans".to_string());
                    saw_explicit_zh = true;
                } else {
                    saw_bare_zh = true;
                }
            }
            _ => {}
        }
    }

    if saw_bare_zh && !saw_explicit_zh {
        out.insert("zh-Hans".to_string());
        out.insert("zh-Hant".to_string());
    }

    out.into_iter().collect()
}

/// Filter, deduplicate, sort, and bound a list of raw font entries.
pub fn sanitize_font_entries<I>(raw: I) -> Vec<InstalledFont>
where
    I: IntoIterator<Item = (String, Option<String>, Vec<String>)>,
{
    let mut map: BTreeMap<String, (Option<String>, BTreeSet<String>)> = BTreeMap::new();
    for (raw_name, raw_localized, raw_langs) in raw {
        let Some(name) = normalize_font_family(&raw_name) else {
            continue;
        };
        if !map.contains_key(&name) && map.len() >= MAX_FONT_FAMILIES {
            continue;
        }
        let localized = raw_localized
            .as_deref()
            .and_then(normalize_font_family)
            .filter(|loc| !loc.eq_ignore_ascii_case(&name));
        let langs = normalize_supported_languages(raw_langs);

        let entry = map.entry(name).or_insert_with(|| (None, BTreeSet::new()));
        if entry.0.is_none() && localized.is_some() {
            entry.0 = localized;
        }
        for lang in langs {
            entry.1.insert(lang);
        }
    }

    map.into_iter()
        .map(|(name, (localized_name, languages))| InstalledFont {
            name,
            localized_name,
            languages: languages.into_iter().collect(),
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn cf_string_if_valid(ptr: core_foundation_sys::base::CFTypeRef) -> Option<String> {
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::string::CFString;
    use unicode_normalization::UnicodeNormalization;

    if ptr.is_null() {
        return None;
    }
    // SAFETY: Caller hands over an owned (`Copy`/`Create` rule) non-null `CFTypeRef`.
    // Wrapping in `CFType` guarantees `CFRelease` on every exit path.
    let cf_type = unsafe { CFType::wrap_under_create_rule(ptr) };
    let cf_str = cf_type.downcast::<CFString>()?;
    Some(cf_str.to_string().nfc().collect())
}

#[cfg(target_os = "macos")]
fn cf_string_array_if_valid(ptr: core_foundation_sys::base::CFTypeRef) -> Vec<String> {
    use core_foundation::array::CFArray;
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::string::CFString;
    use core_foundation_sys::base::CFTypeRef;

    if ptr.is_null() {
        return Vec::new();
    }
    // SAFETY: Caller hands over an owned (`Copy` rule) non-null `CFTypeRef`.
    let cf_type = unsafe { CFType::wrap_under_create_rule(ptr) };
    let Some(array) = cf_type.downcast::<CFArray<CFTypeRef>>() else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(array.len() as usize);
    for idx in 0..array.len() {
        let Some(item_ref) = array.get(idx) else {
            continue;
        };
        let raw_item = *item_ref;
        if raw_item.is_null() {
            continue;
        }
        // SAFETY: Array elements follow the Get Rule (borrowed); `wrap_under_get_rule`
        // retains before releasing on drop.
        let elem = unsafe { CFType::wrap_under_get_rule(raw_item) };
        if let Some(cf_str) = elem.downcast::<CFString>() {
            out.push(cf_str.to_string());
        }
    }
    out
}

#[cfg(target_os = "macos")]
fn read_macos_installed_fonts() -> Vec<InstalledFont> {
    use core_foundation::array::CFArray;
    use core_foundation::base::{CFType, TCFType};
    use core_foundation_sys::array::CFArrayRef;
    use core_foundation_sys::base::CFTypeRef;
    use core_foundation_sys::dictionary::CFDictionaryRef;
    use core_foundation_sys::string::CFStringRef;
    use std::collections::HashSet;

    #[link(name = "CoreText", kind = "framework")]
    extern "C" {
        static kCTFontFamilyNameAttribute: CFStringRef;
        static kCTFontLanguagesAttribute: CFStringRef;
        fn CTFontCollectionCreateFromAvailableFonts(options: CFDictionaryRef) -> CFTypeRef;
        fn CTFontCollectionCreateMatchingFontDescriptors(collection: CFTypeRef) -> CFArrayRef;
        fn CTFontDescriptorCopyAttribute(
            descriptor: CFTypeRef,
            attribute: CFStringRef,
        ) -> CFTypeRef;
        fn CTFontDescriptorCopyLocalizedAttribute(
            descriptor: CFTypeRef,
            attribute: CFStringRef,
            language: *mut CFStringRef,
        ) -> CFTypeRef;
    }

    // SAFETY: `CTFontCollectionCreateFromAvailableFonts(NULL)` creates an owned
    // font collection (Create Rule) or returns NULL on failure.
    let collection_ptr = unsafe { CTFontCollectionCreateFromAvailableFonts(std::ptr::null()) };
    if collection_ptr.is_null() {
        return Vec::new();
    }
    let _collection = unsafe { CFType::wrap_under_create_rule(collection_ptr) };

    // SAFETY: `CTFontCollectionCreateMatchingFontDescriptors` returns an owned
    // `CFArrayRef` of `CTFontDescriptorRef` (Create Rule) or NULL.
    let descriptors_ptr = unsafe { CTFontCollectionCreateMatchingFontDescriptors(collection_ptr) };
    if descriptors_ptr.is_null() {
        return Vec::new();
    }
    let descriptors: CFArray<CFTypeRef> =
        unsafe { CFArray::wrap_under_create_rule(descriptors_ptr) };

    let mut seen_families = HashSet::new();
    let mut raw_entries = Vec::new();

    for idx in 0..descriptors.len() {
        let Some(desc_item) = descriptors.get(idx) else {
            continue;
        };
        let desc = *desc_item;
        if desc.is_null() {
            continue;
        }

        // SAFETY: `kCTFontFamilyNameAttribute` is a CoreText constant `CFStringRef`,
        // and `CTFontDescriptorCopyAttribute` returns an owned `CFTypeRef` (Copy Rule).
        let family_ptr = unsafe { CTFontDescriptorCopyAttribute(desc, kCTFontFamilyNameAttribute) };
        let Some(family_name) = cf_string_if_valid(family_ptr) else {
            continue;
        };
        if family_name.starts_with('.') || !seen_families.insert(family_name.clone()) {
            continue;
        }

        // SAFETY: Only `kCTFontLanguagesAttribute` (BCP-47 language tags) and
        // localized `kCTFontFamilyNameAttribute` (display family name) are read —
        // never font file URLs, paths, or font table bytes.
        let langs_ptr = unsafe { CTFontDescriptorCopyAttribute(desc, kCTFontLanguagesAttribute) };
        let raw_langs = cf_string_array_if_valid(langs_ptr);

        let localized_ptr = unsafe {
            CTFontDescriptorCopyLocalizedAttribute(
                desc,
                kCTFontFamilyNameAttribute,
                std::ptr::null_mut(),
            )
        };
        let localized_name = cf_string_if_valid(localized_ptr);

        raw_entries.push((family_name, localized_name, raw_langs));
    }

    sanitize_font_entries(raw_entries)
}

/// Return the sorted, deduplicated list of font families installed on this Mac
/// together with their supported CJK language markers and optional localized names.
///
/// Takes zero arguments and returns sanitized names and closed language tags only
/// (no file paths, no URLs, no font bytes).
#[tauri::command]
pub async fn installed_fonts_list() -> Result<Vec<InstalledFont>, String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(read_macos_installed_fonts)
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

    const SUPPORTED_FONT_LANGUAGES: &[&str] = &["ja", "ko", "zh-Hans", "zh-Hant"];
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
    fn the_command_takes_no_arguments_and_returns_only_sanitized_font_records() {
        let code = code_only();
        assert!(
            code.contains(
                "pub async fn installed_fonts_list() -> Result<Vec<InstalledFont>, String>"
            ),
            "installed_fonts_list signature must take zero arguments and return Vec<InstalledFont>"
        );
        // Closed struct check: only name, localized_name, and languages fields exist.
        let struct_block = code
            .split("pub struct InstalledFont")
            .nth(1)
            .and_then(|rest| rest.split('}').next())
            .expect("InstalledFont struct definition");
        assert!(struct_block.contains("pub name: String"));
        assert!(struct_block.contains("pub localized_name: Option<String>"));
        assert!(struct_block.contains("pub languages: Vec<String>"));
        assert_eq!(
            struct_block.matches("pub ").count(),
            3,
            "InstalledFont must not expose extra fields beyond name, localized_name, and languages"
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
            "kCTFontURLAttribute",
            "CFURL",
            "NSURL",
            "PathBuf",
            "Path::",
            "CTFontCopyTable",
            "CTFontCopyAvailableTables",
            "CGFont",
            "CFData",
            "NSData",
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
            (
                "Pretendard",
                Some("Pretendard"),
                vec!["ko", "ja", "kok-Latn"],
            ),
            (
                "Apple SD Gothic Neo",
                Some("Apple SD 산돌고딕 Neo"),
                vec!["ko"],
            ),
            ("  SF   Mono \n", None, vec!["en"]),
            ("D2Coding", None, vec!["ko"]),
            ("D2Coding", None, vec!["ko"]),
            ("나눔고딕", Some("Nanum Gothic"), vec!["ko-KR"]),
            (
                "IBM Plex Sans KR",
                Some("/System/Library/Fonts/Bad.ttf"),
                vec!["ko"],
            ),
            ("Fira Code-Retina", None, vec![]),
            ("Font_1.0+Pro&Co", None, vec![]),
            (".AppleSystemUIFont", None, vec!["ko"]),
            (".SF NS", None, vec![]),
            ("../etc/passwd", None, vec!["ko"]),
            ("/System/Library/Fonts/Helvetica.ttc", None, vec!["en"]),
            ("C:\\Windows\\Fonts\\arial.ttf", None, vec!["en"]),
            ("file:///Library/Fonts/Pretendard.otf", None, vec!["ko"]),
            ("Evil\"; } body { display:none", None, vec!["ko"]),
            ("url(https://evil.example/x)", None, vec![]),
            ("Font, Fallback", None, vec![]),
            ("Font\u{0000}Null", None, vec![]),
            ("", None, vec![]),
            ("   ", None, vec![]),
        ]
        .into_iter()
        .map(|(n, l, langs)| {
            (
                n.to_string(),
                l.map(str::to_string),
                langs.into_iter().map(str::to_string).collect(),
            )
        });

        let out = sanitize_font_entries(input);
        assert_eq!(
            out,
            vec![
                InstalledFont {
                    name: "Apple SD Gothic Neo".to_string(),
                    localized_name: Some("Apple SD 산돌고딕 Neo".to_string()),
                    languages: vec!["ko".to_string()],
                },
                InstalledFont {
                    name: "D2Coding".to_string(),
                    localized_name: None,
                    languages: vec!["ko".to_string()],
                },
                InstalledFont {
                    name: "Fira Code-Retina".to_string(),
                    localized_name: None,
                    languages: vec![],
                },
                InstalledFont {
                    name: "Font_1.0+Pro&Co".to_string(),
                    localized_name: None,
                    languages: vec![],
                },
                InstalledFont {
                    name: "IBM Plex Sans KR".to_string(),
                    localized_name: None,
                    languages: vec!["ko".to_string()],
                },
                InstalledFont {
                    name: "Pretendard".to_string(),
                    localized_name: None,
                    languages: vec!["ja".to_string(), "ko".to_string()],
                },
                InstalledFont {
                    name: "SF Mono".to_string(),
                    localized_name: None,
                    languages: vec![],
                },
                InstalledFont {
                    name: "나눔고딕".to_string(),
                    localized_name: Some("Nanum Gothic".to_string()),
                    languages: vec!["ko".to_string()],
                },
            ]
        );
    }

    #[test]
    fn normalize_languages_maps_cjk_tags_and_rejects_konkani_and_invalid_values() {
        assert_eq!(
            normalize_supported_languages(["en", "fr", "es", "kok", "kok-Latn", "jam"]),
            Vec::<String>::new()
        );
        assert_eq!(
            normalize_supported_languages(["ko", "ko-KR", "kok-Latn"]),
            vec!["ko"]
        );
        assert_eq!(normalize_supported_languages(["ja", "ja-JP"]), vec!["ja"]);
        // Explicit zh-Hant alongside bare zh must NOT falsely mark zh-Hans.
        assert_eq!(
            normalize_supported_languages(["ja", "zh", "zh-Hant"]),
            vec!["ja", "zh-Hant"]
        );
        // Explicit zh-Hans alongside bare zh must NOT falsely mark zh-Hant.
        assert_eq!(
            normalize_supported_languages(["ja", "zh", "zh-Hans"]),
            vec!["ja", "zh-Hans"]
        );
        // Bare zh without explicit script expands to both zh-Hans and zh-Hant.
        assert_eq!(
            normalize_supported_languages(["ja", "ko", "zh"]),
            vec!["ja", "ko", "zh-Hans", "zh-Hant"]
        );
        assert_eq!(
            normalize_supported_languages(["zh_TW", "zh-CN", "/etc/passwd", "ko; DROP"]),
            vec!["zh-Hans", "zh-Hant"]
        );
    }

    #[test]
    fn sanitize_enforces_length_ceiling_and_family_cap() {
        let exact = "A".repeat(FONT_NAME_MAX);
        let too_long = "A".repeat(FONT_NAME_MAX + 1);
        assert_eq!(normalize_font_family(&exact), Some(exact.clone()));
        assert_eq!(normalize_font_family(&too_long), None);

        let many = (0..(MAX_FONT_FAMILIES + 50)).map(|i| (format!("Font {i:05}"), None, vec![]));
        let bounded = sanitize_font_entries(many);
        assert_eq!(bounded.len(), MAX_FONT_FAMILIES);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_lists_only_sanitized_fonts_with_language_tags_and_zero_paths_or_bytes() {
        let fonts = read_macos_installed_fonts();
        assert!(
            !fonts.is_empty(),
            "macOS CoreText must report installed font families"
        );
        let apple_sd = fonts
            .iter()
            .find(|font| font.name == "Apple SD Gothic Neo")
            .expect("Apple SD Gothic Neo must be present on macOS");
        assert!(
            apple_sd.languages.iter().any(|lang| lang == "ko"),
            "Apple SD Gothic Neo must report Korean support, got {:?}",
            apple_sd.languages
        );

        // Latin system fonts carry `kok-Latn` in CoreText; they must NEVER match Korean (`ko`).
        for latin_name in ["Helvetica", "Arial", "Menlo"] {
            if let Some(latin) = fonts.iter().find(|font| font.name == latin_name) {
                assert!(
                    !latin.languages.iter().any(|lang| lang == "ko"),
                    "{latin_name} must not report Korean support, got {:?}",
                    latin.languages
                );
            }
        }

        if let Some(hiragino) = fonts.iter().find(|font| font.name == "Hiragino Sans") {
            assert!(
                hiragino.languages.iter().any(|lang| lang == "ja"),
                "Hiragino Sans must report Japanese support"
            );
        }
        if let Some(pingfang_sc) = fonts.iter().find(|font| font.name == "PingFang SC") {
            assert!(
                pingfang_sc.languages.iter().any(|lang| lang == "zh-Hans"),
                "PingFang SC must report Simplified Chinese support"
            );
        }
        if let Some(pingfang_tc) = fonts.iter().find(|font| font.name == "PingFang TC") {
            assert!(
                pingfang_tc.languages.iter().any(|lang| lang == "zh-Hant"),
                "PingFang TC must report Traditional Chinese support"
            );
        }

        for window in fonts.windows(2) {
            assert!(
                window[0].name < window[1].name,
                "fonts must be sorted and unique by family name"
            );
        }

        for font in &fonts {
            for candidate in std::iter::once(&font.name).chain(font.localized_name.iter()) {
                assert!(
                    !candidate.starts_with('.'),
                    "hidden system font leaked: {candidate}"
                );
                assert!(
                    !candidate.contains('/')
                        && !candidate.contains('\\')
                        && !candidate.contains(':'),
                    "path-like string leaked: {candidate}"
                );
                let lower = candidate.to_ascii_lowercase();
                for ext in [".ttf", ".otf", ".ttc", ".dfont", ".woff", ".woff2"] {
                    assert!(!lower.ends_with(ext), "font filename leaked: {candidate}");
                }
                assert_eq!(
                    normalize_font_family(candidate).as_deref(),
                    Some(candidate.as_str()),
                    "returned name failed normalization invariant: {candidate}"
                );
            }
            for lang in &font.languages {
                assert!(
                    SUPPORTED_FONT_LANGUAGES.contains(&lang.as_str()),
                    "unexpected language tag leaked: {lang}"
                );
            }
        }
    }
}
