//! Member-owned synced appearance document (ADR-0174 증보 2026-11-30 S1 ~ S4 · 증보 A S9 2, #6667).
//!
//! One optional row per `(workspace_id, member_id)` in `member_appearance` holding:
//!   - `doc`: closed-schema JSONB object of at most [`MAX_APPEARANCE_DOC_BYTES`] (16,384 bytes)
//!   - `rev`: monotonic positive integer (`>= 1`) bumped by optimistic CAS on `baseRev`
//!   - `updated_at`: last write timestamp
//!
//! Rules enforced here:
//!   1. **Closed keys and syntax only (ADR-0174 S2 · 불변식 2).** Only the eleven closed synced
//!      appearance keys are admitted (`scheme`, `theme`, `signal`, `density`, `fontSize`,
//!      `wallpaper`, `overrides`, `button`, `bubble`, `prominentActive`, `threadLayout`). Local
//!      photos, animated background refs, `glass`, font names (`fontSans`/`fontMono`), `user:`
//!      theme references, sidebar icons, shortcuts, and arbitrary CSS/URLs are refused with 400.
//!      Catalog membership is not checked on the server — the receiving client decides.
//!   2. **Two-stop linear gradients only on the three open slots (ADR-0186 C10-2).**
//!      `linear:#rrggbb:#rrggbb:(right|down)` is accepted only on `wallpaper` (`kind = "gradient"`),
//!      `bubble.mine.bg`, and `button.primary.{light|dark}`. Arbitrary angles, a third stop,
//!      other directions, and CSS syntax are refused.
//!   3. **Optimistic concurrency via `baseRev` (ADR-0174 S4).** `baseRev = 0` inserts only when no
//!      row exists (`ON CONFLICT DO NOTHING`); `baseRev >= 1` updates only when `rev = baseRev`.
//!      Any mismatch returns the current stored state so the HTTP layer can answer `409 Conflict`
//!      without overwriting another device's change.
//!   4. **No outbox, no audit, no value echo (ADR-0174 S4).** This module emits zero realtime
//!      events, writes zero audit rows, and returns static error descriptions that never echo
//!      caller-supplied appearance values.

use momo_db::DbError;
use serde_json::{Map, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// ADR-0174 S2 · 상한 표: one synced appearance document is at most 16 KiB (16,384 UTF-8 bytes).
pub const MAX_APPEARANCE_DOC_BYTES: usize = 16_384;

/// Hard outer cap on a `PUT {doc, baseRev}` HTTP body before JSON scanning (64 KiB).
/// Any valid 16 KiB `doc` + `baseRev` fits with huge margin; larger bodies are refused as
/// `DocTooLarge` (400) in O(1) without scanning megabytes.
pub const MAX_APPEARANCE_PUT_BODY_BYTES: usize = 65_536;

/// ADR-0174 상한 표: maximum byte/ASCII length for appearance ids (plain or `catalog:<slug>`).
pub const MAX_APPEARANCE_ID_BYTES: usize = 64;

/// Closed top-level keys of a synced appearance document (ADR-0174 S2).
pub const APPEARANCE_DOC_KEYS: [&str; 11] = [
    "scheme",
    "theme",
    "signal",
    "density",
    "fontSize",
    "wallpaper",
    "overrides",
    "button",
    "bubble",
    "prominentActive",
    "threadLayout",
];

/// Closed color schemes (ADR-0186 C10-2).
pub const APPEARANCE_SCHEMES: [&str; 3] = ["system", "light", "dark"];

/// Closed conversation densities (ADR-0186 C10-2).
pub const APPEARANCE_DENSITIES: [&str; 3] = ["compact", "comfortable", "spacious"];

/// Closed font sizes (ADR-0186 C10-2).
pub const APPEARANCE_FONT_SIZES: [&str; 3] = ["smaller", "default", "larger"];

/// Closed thread layouts (ADR-0186 C10-2).
pub const APPEARANCE_THREAD_LAYOUTS: [&str; 2] = ["split", "focus"];

/// Closed wallpaper kinds permitted in synced documents (ADR-0174 S2 — never `image`/`photo`/`animated`).
pub const APPEARANCE_WALLPAPER_KINDS: [&str; 4] = ["none", "solid", "preset", "gradient"];

/// Closed theme modes for per-mode color overrides and primary button fill.
pub const APPEARANCE_MODES: [&str; 2] = ["light", "dark"];

/// Closed nine override color roles per mode (`docs/design-system/themes-2.0.md` §11.3 · §11.4, ADR-0174 S2).
pub const APPEARANCE_OVERRIDE_ROLES: [&str; 9] = [
    "canvas",
    "surface",
    "ink",
    "ink-muted",
    "agent",
    "ok",
    "warn",
    "danger",
    "band",
];

/// Closed button shape keywords (ADR-0186 C10-2 · C10-16).
pub const APPEARANCE_BUTTON_SHAPES: [&str; 3] = ["pill", "rounded", "square"];

/// Closed integer bounds for `button.radius` (ADR-0186 C10-2 · C10-16 · ADR-0174 S2).
pub const APPEARANCE_BUTTON_RADIUS_MIN: i64 = 0;
pub const APPEARANCE_BUTTON_RADIUS_MAX: i64 = 24;

/// Closed bubble corner keywords (ADR-0186 C10-2 · C10-18).
pub const APPEARANCE_BUBBLE_CORNERS: [&str; 3] = ["round", "regular", "square"];

/// Closed integer bounds for `bubble.radius` (`packages/momo-core/src/design/appearance.ts` · ADR-0186 C10-6).
pub const APPEARANCE_BUBBLE_RADIUS_MIN: i64 = 0;
pub const APPEARANCE_BUBBLE_RADIUS_MAX: i64 = 28;

/// Closed linear gradient directions (ADR-0186 C10-2 · ADR-0174 S2).
pub const APPEARANCE_GRADIENT_DIRECTIONS: [&str; 2] = ["right", "down"];

/// A stored appearance document plus its revision and last-updated timestamp.
///
/// When a member has never synced (or deleted their stored document), `doc` is `None`,
/// `rev` is `0`, and `updated_at_ms` is `None`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredMemberAppearance {
    pub doc: Option<Value>,
    pub rev: i64,
    pub updated_at_ms: Option<i64>,
}

impl StoredMemberAppearance {
    pub fn empty() -> Self {
        Self {
            doc: None,
            rev: 0,
            updated_at_ms: None,
        }
    }
}

/// Outcome of an optimistic CAS `PUT` on `member_appearance`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppearanceWriteOutcome {
    /// `baseRev` matched the stored state and the new document was committed at `rev`.
    Written(StoredMemberAppearance),
    /// `baseRev` did not match; carries the current committed state without modifying it.
    Conflict(StoredMemberAppearance),
}

/// Validated `PUT /v1/workspaces/{ws}/members/me/appearance` input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedAppearancePut {
    pub doc: Value,
    pub base_rev: i64,
}

/// Why a `PUT` request or appearance document was refused (all 400 Bad Request).
///
/// Every `Display` string is static and never echoes user-supplied appearance values so
/// error responses and logs cannot leak member appearance data (ADR-0174 S4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum AppearanceDocInvalid {
    #[error("invalid appearance request body")]
    InvalidJson,
    #[error("appearance request must contain only doc and baseRev")]
    InvalidRequestEnvelope,
    #[error("baseRev must be a non-negative integer")]
    InvalidBaseRev,
    #[error("appearance doc must be a JSON object")]
    DocNotObject,
    #[error("appearance doc exceeds 16384 bytes")]
    DocTooLarge,
    #[error("appearance doc contains an unsupported key")]
    UnknownKey,
    #[error("invalid appearance scheme")]
    InvalidScheme,
    #[error("invalid appearance theme")]
    InvalidTheme,
    #[error("invalid appearance signal")]
    InvalidSignal,
    #[error("invalid appearance density")]
    InvalidDensity,
    #[error("invalid appearance font size")]
    InvalidFontSize,
    #[error("invalid appearance wallpaper")]
    InvalidWallpaper,
    #[error("invalid appearance overrides")]
    InvalidOverrides,
    #[error("invalid appearance button")]
    InvalidButton,
    #[error("invalid appearance bubble")]
    InvalidBubble,
    #[error("invalid appearance prominentActive")]
    InvalidProminentActive,
    #[error("invalid appearance threadLayout")]
    InvalidThreadLayout,
}

impl AppearanceDocInvalid {
    /// Stable machine `error.code` for HTTP 400 responses.
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidJson | Self::InvalidRequestEnvelope => "invalid_appearance_request",
            Self::InvalidBaseRev => "invalid_appearance_base_rev",
            Self::DocNotObject => "invalid_appearance_doc",
            Self::DocTooLarge => "appearance_doc_too_large",
            Self::UnknownKey => "appearance_doc_unknown_key",
            Self::InvalidScheme => "invalid_appearance_scheme",
            Self::InvalidTheme => "invalid_appearance_theme",
            Self::InvalidSignal => "invalid_appearance_signal",
            Self::InvalidDensity => "invalid_appearance_density",
            Self::InvalidFontSize => "invalid_appearance_font_size",
            Self::InvalidWallpaper => "invalid_appearance_wallpaper",
            Self::InvalidOverrides => "invalid_appearance_overrides",
            Self::InvalidButton => "invalid_appearance_button",
            Self::InvalidBubble => "invalid_appearance_bubble",
            Self::InvalidProminentActive => "invalid_appearance_prominent_active",
            Self::InvalidThreadLayout => "invalid_appearance_thread_layout",
        }
    }
}

/// Plain appearance id slug: lowercase ASCII letters, digits, and single internal hyphens.
fn is_valid_appearance_slug(raw: &str) -> bool {
    !raw.is_empty()
        && !raw.starts_with('-')
        && !raw.ends_with('-')
        && !raw.contains("--")
        && raw
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// Strict six-digit `#RRGGBB` hex color, normalized to lowercase `#rrggbb`.
fn normalize_hex_color(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    if bytes.len() != 7 || bytes[0] != b'#' || !bytes[1..].iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    Some(raw.to_ascii_lowercase())
}

/// Strict two-stop linear gradient `linear:#RRGGBB:#RRGGBB:(right|down)` (ADR-0186 C10-2),
/// normalized to lowercase hex. Refuses arbitrary angles, a third stop, other directions,
/// and CSS syntax.
fn normalize_linear_gradient(raw: &str) -> Option<String> {
    let rest = raw.strip_prefix("linear:")?;
    let mut parts = rest.split(':');
    let start = normalize_hex_color(parts.next()?)?;
    let end = normalize_hex_color(parts.next()?)?;
    let direction = parts.next()?;
    if parts.next().is_some() || !APPEARANCE_GRADIENT_DIRECTIONS.contains(&direction) {
        return None;
    }
    Some(format!("linear:{start}:{end}:{direction}"))
}

/// `#RRGGBB` or two-stop `linear:#RRGGBB:#RRGGBB:(right|down)` (lowercase-normalized).
fn normalize_color_or_gradient(raw: &str) -> Option<String> {
    normalize_hex_color(raw).or_else(|| normalize_linear_gradient(raw))
}

fn validate_theme(value: &Value) -> Result<Value, AppearanceDocInvalid> {
    let raw = value.as_str().ok_or(AppearanceDocInvalid::InvalidTheme)?;
    if raw.is_empty() || raw.len() > MAX_APPEARANCE_ID_BYTES {
        return Err(AppearanceDocInvalid::InvalidTheme);
    }
    let valid = match raw.strip_prefix("catalog:") {
        Some(catalog_id) => is_valid_appearance_slug(catalog_id),
        None => is_valid_appearance_slug(raw),
    };
    if !valid {
        return Err(AppearanceDocInvalid::InvalidTheme);
    }
    Ok(Value::String(raw.to_string()))
}

fn validate_signal(value: &Value) -> Result<Value, AppearanceDocInvalid> {
    if value.is_null() {
        return Ok(Value::Null);
    }
    let obj = value
        .as_object()
        .ok_or(AppearanceDocInvalid::InvalidSignal)?;
    if obj.len() != 1 {
        return Err(AppearanceDocInvalid::InvalidSignal);
    }
    if let Some(preset) = obj.get("preset") {
        let raw = preset.as_str().ok_or(AppearanceDocInvalid::InvalidSignal)?;
        if raw.len() > MAX_APPEARANCE_ID_BYTES || !is_valid_appearance_slug(raw) {
            return Err(AppearanceDocInvalid::InvalidSignal);
        }
        let mut out = Map::new();
        out.insert("preset".to_string(), Value::String(raw.to_string()));
        return Ok(Value::Object(out));
    }
    if let Some(custom) = obj.get("custom") {
        let raw = custom.as_str().ok_or(AppearanceDocInvalid::InvalidSignal)?;
        let hex = normalize_hex_color(raw).ok_or(AppearanceDocInvalid::InvalidSignal)?;
        let mut out = Map::new();
        out.insert("custom".to_string(), Value::String(hex));
        return Ok(Value::Object(out));
    }
    Err(AppearanceDocInvalid::InvalidSignal)
}

fn validate_wallpaper(value: &Value) -> Result<Value, AppearanceDocInvalid> {
    let obj = value
        .as_object()
        .ok_or(AppearanceDocInvalid::InvalidWallpaper)?;
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or(AppearanceDocInvalid::InvalidWallpaper)?;
    if !APPEARANCE_WALLPAPER_KINDS.contains(&kind) {
        return Err(AppearanceDocInvalid::InvalidWallpaper);
    }

    let mut out = Map::new();
    out.insert("kind".to_string(), Value::String(kind.to_string()));

    match kind {
        "none" => {
            if obj.len() != 1 {
                return Err(AppearanceDocInvalid::InvalidWallpaper);
            }
        }
        "solid" | "preset" => {
            for key in obj.keys() {
                if !matches!(key.as_str(), "kind" | "id" | "behindConversation") {
                    return Err(AppearanceDocInvalid::InvalidWallpaper);
                }
            }
            let id = obj
                .get("id")
                .and_then(Value::as_str)
                .ok_or(AppearanceDocInvalid::InvalidWallpaper)?;
            if id.len() > MAX_APPEARANCE_ID_BYTES
                || matches!(id, "image" | "photo" | "animated" | "video")
                || !is_valid_appearance_slug(id)
            {
                return Err(AppearanceDocInvalid::InvalidWallpaper);
            }
            out.insert("id".to_string(), Value::String(id.to_string()));
            if let Some(behind) = obj.get("behindConversation") {
                let flag = behind
                    .as_bool()
                    .ok_or(AppearanceDocInvalid::InvalidWallpaper)?;
                out.insert("behindConversation".to_string(), Value::Bool(flag));
            }
        }
        "gradient" => {
            for key in obj.keys() {
                if !matches!(key.as_str(), "kind" | "value" | "behindConversation") {
                    return Err(AppearanceDocInvalid::InvalidWallpaper);
                }
            }
            let raw = obj
                .get("value")
                .and_then(Value::as_str)
                .ok_or(AppearanceDocInvalid::InvalidWallpaper)?;
            let normalized =
                normalize_linear_gradient(raw).ok_or(AppearanceDocInvalid::InvalidWallpaper)?;
            out.insert("value".to_string(), Value::String(normalized));
            if let Some(behind) = obj.get("behindConversation") {
                let flag = behind
                    .as_bool()
                    .ok_or(AppearanceDocInvalid::InvalidWallpaper)?;
                out.insert("behindConversation".to_string(), Value::Bool(flag));
            }
        }
        _ => return Err(AppearanceDocInvalid::InvalidWallpaper),
    }

    Ok(Value::Object(out))
}

fn validate_overrides(value: &Value) -> Result<Value, AppearanceDocInvalid> {
    let modes = value
        .as_object()
        .ok_or(AppearanceDocInvalid::InvalidOverrides)?;
    let mut out_modes = Map::new();
    for (mode, role_value) in modes {
        if !APPEARANCE_MODES.contains(&mode.as_str()) {
            return Err(AppearanceDocInvalid::InvalidOverrides);
        }
        let roles = role_value
            .as_object()
            .ok_or(AppearanceDocInvalid::InvalidOverrides)?;
        let mut out_roles = Map::new();
        for (role, color_value) in roles {
            if !APPEARANCE_OVERRIDE_ROLES.contains(&role.as_str()) {
                return Err(AppearanceDocInvalid::InvalidOverrides);
            }
            let raw = color_value
                .as_str()
                .ok_or(AppearanceDocInvalid::InvalidOverrides)?;
            let hex = normalize_hex_color(raw).ok_or(AppearanceDocInvalid::InvalidOverrides)?;
            out_roles.insert(role.clone(), Value::String(hex));
        }
        out_modes.insert(mode.clone(), Value::Object(out_roles));
    }
    Ok(Value::Object(out_modes))
}

fn validate_strict_integer(value: &Value, min: i64, max: i64) -> Option<i64> {
    if !value.is_i64() {
        return None;
    }
    let number = value.as_i64()?;
    (min..=max).contains(&number).then_some(number)
}

fn validate_button(value: &Value) -> Result<Value, AppearanceDocInvalid> {
    let obj = value
        .as_object()
        .ok_or(AppearanceDocInvalid::InvalidButton)?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "primary" | "shape" | "radius") {
            return Err(AppearanceDocInvalid::InvalidButton);
        }
    }
    if obj.contains_key("shape") && obj.contains_key("radius") {
        return Err(AppearanceDocInvalid::InvalidButton);
    }

    let mut out = Map::new();
    if let Some(primary) = obj.get("primary") {
        let modes = primary
            .as_object()
            .ok_or(AppearanceDocInvalid::InvalidButton)?;
        let mut out_modes = Map::new();
        for (mode, color_value) in modes {
            if !APPEARANCE_MODES.contains(&mode.as_str()) {
                return Err(AppearanceDocInvalid::InvalidButton);
            }
            let raw = color_value
                .as_str()
                .ok_or(AppearanceDocInvalid::InvalidButton)?;
            let normalized =
                normalize_color_or_gradient(raw).ok_or(AppearanceDocInvalid::InvalidButton)?;
            out_modes.insert(mode.clone(), Value::String(normalized));
        }
        out.insert("primary".to_string(), Value::Object(out_modes));
    }
    if let Some(shape) = obj.get("shape") {
        let raw = shape.as_str().ok_or(AppearanceDocInvalid::InvalidButton)?;
        if !APPEARANCE_BUTTON_SHAPES.contains(&raw) {
            return Err(AppearanceDocInvalid::InvalidButton);
        }
        out.insert("shape".to_string(), Value::String(raw.to_string()));
    }
    if let Some(radius) = obj.get("radius") {
        let number = validate_strict_integer(
            radius,
            APPEARANCE_BUTTON_RADIUS_MIN,
            APPEARANCE_BUTTON_RADIUS_MAX,
        )
        .ok_or(AppearanceDocInvalid::InvalidButton)?;
        out.insert("radius".to_string(), Value::Number(number.into()));
    }
    Ok(Value::Object(out))
}

fn validate_bubble_side(
    value: &Value,
    allow_gradient_bg: bool,
) -> Result<Value, AppearanceDocInvalid> {
    let obj = value
        .as_object()
        .ok_or(AppearanceDocInvalid::InvalidBubble)?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "bg" | "fg") {
            return Err(AppearanceDocInvalid::InvalidBubble);
        }
    }
    let mut out = Map::new();
    if let Some(bg) = obj.get("bg") {
        let raw = bg.as_str().ok_or(AppearanceDocInvalid::InvalidBubble)?;
        let normalized = if allow_gradient_bg {
            normalize_color_or_gradient(raw)
        } else {
            normalize_hex_color(raw)
        }
        .ok_or(AppearanceDocInvalid::InvalidBubble)?;
        out.insert("bg".to_string(), Value::String(normalized));
    }
    if let Some(fg) = obj.get("fg") {
        let raw = fg.as_str().ok_or(AppearanceDocInvalid::InvalidBubble)?;
        let hex = normalize_hex_color(raw).ok_or(AppearanceDocInvalid::InvalidBubble)?;
        out.insert("fg".to_string(), Value::String(hex));
    }
    Ok(Value::Object(out))
}

fn validate_bubble(value: &Value) -> Result<Value, AppearanceDocInvalid> {
    let obj = value
        .as_object()
        .ok_or(AppearanceDocInvalid::InvalidBubble)?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "mine" | "other" | "corner" | "radius") {
            return Err(AppearanceDocInvalid::InvalidBubble);
        }
    }
    if obj.contains_key("corner") && obj.contains_key("radius") {
        return Err(AppearanceDocInvalid::InvalidBubble);
    }

    let mut out = Map::new();
    if let Some(mine) = obj.get("mine") {
        out.insert("mine".to_string(), validate_bubble_side(mine, true)?);
    }
    if let Some(other) = obj.get("other") {
        out.insert("other".to_string(), validate_bubble_side(other, false)?);
    }
    if let Some(corner) = obj.get("corner") {
        let raw = corner.as_str().ok_or(AppearanceDocInvalid::InvalidBubble)?;
        if !APPEARANCE_BUBBLE_CORNERS.contains(&raw) {
            return Err(AppearanceDocInvalid::InvalidBubble);
        }
        out.insert("corner".to_string(), Value::String(raw.to_string()));
    }
    if let Some(radius) = obj.get("radius") {
        let number = validate_strict_integer(
            radius,
            APPEARANCE_BUBBLE_RADIUS_MIN,
            APPEARANCE_BUBBLE_RADIUS_MAX,
        )
        .ok_or(AppearanceDocInvalid::InvalidBubble)?;
        out.insert("radius".to_string(), Value::Number(number.into()));
    }
    Ok(Value::Object(out))
}

/// Validate and normalize an already-parsed appearance `doc` JSON value.
///
/// Checks the 16,384-byte serialized ceiling, closed top-level and nested keys,
/// closed vocabularies, strict `#RRGGBB` / two-stop gradient syntax, and integer ranges.
pub fn validate_appearance_doc_value(value: &Value) -> Result<Value, AppearanceDocInvalid> {
    let Some(map) = value.as_object() else {
        return Err(AppearanceDocInvalid::DocNotObject);
    };
    let serialized_len = serde_json::to_vec(value)
        .map_err(|_| AppearanceDocInvalid::InvalidJson)?
        .len();
    if serialized_len > MAX_APPEARANCE_DOC_BYTES {
        return Err(AppearanceDocInvalid::DocTooLarge);
    }

    let mut out = Map::new();
    for (key, entry) in map {
        if !APPEARANCE_DOC_KEYS.contains(&key.as_str()) {
            return Err(AppearanceDocInvalid::UnknownKey);
        }
        let normalized = match key.as_str() {
            "scheme" => {
                let raw = entry.as_str().ok_or(AppearanceDocInvalid::InvalidScheme)?;
                if !APPEARANCE_SCHEMES.contains(&raw) {
                    return Err(AppearanceDocInvalid::InvalidScheme);
                }
                Value::String(raw.to_string())
            }
            "theme" => validate_theme(entry)?,
            "signal" => validate_signal(entry)?,
            "density" => {
                let raw = entry.as_str().ok_or(AppearanceDocInvalid::InvalidDensity)?;
                if !APPEARANCE_DENSITIES.contains(&raw) {
                    return Err(AppearanceDocInvalid::InvalidDensity);
                }
                Value::String(raw.to_string())
            }
            "fontSize" => {
                let raw = entry
                    .as_str()
                    .ok_or(AppearanceDocInvalid::InvalidFontSize)?;
                if !APPEARANCE_FONT_SIZES.contains(&raw) {
                    return Err(AppearanceDocInvalid::InvalidFontSize);
                }
                Value::String(raw.to_string())
            }
            "wallpaper" => validate_wallpaper(entry)?,
            "overrides" => validate_overrides(entry)?,
            "button" => validate_button(entry)?,
            "bubble" => validate_bubble(entry)?,
            "prominentActive" => Value::Bool(
                entry
                    .as_bool()
                    .ok_or(AppearanceDocInvalid::InvalidProminentActive)?,
            ),
            "threadLayout" => {
                let raw = entry
                    .as_str()
                    .ok_or(AppearanceDocInvalid::InvalidThreadLayout)?;
                if !APPEARANCE_THREAD_LAYOUTS.contains(&raw) {
                    return Err(AppearanceDocInvalid::InvalidThreadLayout);
                }
                Value::String(raw.to_string())
            }
            _ => return Err(AppearanceDocInvalid::UnknownKey),
        };
        out.insert(key.clone(), normalized);
    }

    let result = Value::Object(out);
    let canonical_len = serde_json::to_vec(&result)
        .map_err(|_| AppearanceDocInvalid::InvalidJson)?
        .len();
    if canonical_len > MAX_APPEARANCE_DOC_BYTES {
        return Err(AppearanceDocInvalid::DocTooLarge);
    }
    Ok(result)
}

/// Validate a raw JSON `doc` string, measuring its exact UTF-8 byte length BEFORE parsing
/// so that a document of exactly 16,384 bytes succeeds and 16,385 bytes is refused with
/// [`AppearanceDocInvalid::DocTooLarge`].
pub fn validate_appearance_doc_raw(raw_doc: &str) -> Result<Value, AppearanceDocInvalid> {
    if raw_doc.len() > MAX_APPEARANCE_DOC_BYTES {
        return Err(AppearanceDocInvalid::DocTooLarge);
    }
    let parsed: Value =
        serde_json::from_str(raw_doc).map_err(|_| AppearanceDocInvalid::InvalidJson)?;
    validate_appearance_doc_value(&parsed)
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency RFC-8259 top-level `{doc, baseRev}` envelope scanner
// ---------------------------------------------------------------------------

struct JsonScanner<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonScanner<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn eat_byte(&mut self, expected: u8) -> Result<(), AppearanceDocInvalid> {
        if self.peek() == Some(expected) {
            self.pos += 1;
            Ok(())
        } else {
            Err(AppearanceDocInvalid::InvalidJson)
        }
    }

    /// Scan a JSON string literal `"..."` and return its slice (including quotes).
    fn scan_string_slice(&mut self) -> Result<&'a str, AppearanceDocInvalid> {
        let start = self.pos;
        self.eat_byte(b'"')?;
        let mut escaped = false;
        while let Some(&b) = self.bytes.get(self.pos) {
            self.pos += 1;
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                let slice = std::str::from_utf8(&self.bytes[start..self.pos])
                    .map_err(|_| AppearanceDocInvalid::InvalidJson)?;
                return Ok(slice);
            } else if b < 0x20 {
                return Err(AppearanceDocInvalid::InvalidJson);
            }
        }
        Err(AppearanceDocInvalid::InvalidJson)
    }

    /// Scan one complete JSON value token (object, array, string, number, or literal)
    /// and return its exact raw slice. Nesting depth is bounded to prevent stack overflow.
    fn scan_value_slice(&mut self, depth: usize) -> Result<&'a str, AppearanceDocInvalid> {
        if depth > 64 {
            return Err(AppearanceDocInvalid::InvalidJson);
        }
        self.skip_ws();
        let start = self.pos;
        match self.peek().ok_or(AppearanceDocInvalid::InvalidJson)? {
            b'{' => {
                self.pos += 1;
                self.skip_ws();
                if self.peek() == Some(b'}') {
                    self.pos += 1;
                } else {
                    loop {
                        self.skip_ws();
                        let _ = self.scan_string_slice()?;
                        self.skip_ws();
                        self.eat_byte(b':')?;
                        let _ = self.scan_value_slice(depth + 1)?;
                        self.skip_ws();
                        match self.peek() {
                            Some(b',') => self.pos += 1,
                            Some(b'}') => {
                                self.pos += 1;
                                break;
                            }
                            _ => return Err(AppearanceDocInvalid::InvalidJson),
                        }
                    }
                }
            }
            b'[' => {
                self.pos += 1;
                self.skip_ws();
                if self.peek() == Some(b']') {
                    self.pos += 1;
                } else {
                    loop {
                        let _ = self.scan_value_slice(depth + 1)?;
                        self.skip_ws();
                        match self.peek() {
                            Some(b',') => self.pos += 1,
                            Some(b']') => {
                                self.pos += 1;
                                break;
                            }
                            _ => return Err(AppearanceDocInvalid::InvalidJson),
                        }
                    }
                }
            }
            b'"' => {
                return self.scan_string_slice();
            }
            _ => {
                // Number, boolean, or null literal: advance until delimiter or whitespace.
                while let Some(&b) = self.bytes.get(self.pos) {
                    if matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b',' | b'}' | b']') {
                        break;
                    }
                    self.pos += 1;
                }
                if self.pos == start {
                    return Err(AppearanceDocInvalid::InvalidJson);
                }
            }
        }
        std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| AppearanceDocInvalid::InvalidJson)
    }
}

/// Parse and validate a raw `PUT /v1/workspaces/{ws}/members/me/appearance` body (`{doc, baseRev}`).
///
/// Extracts the exact raw UTF-8 byte slice of `"doc"` before deserializing into `serde_json::Value`
/// so a document of exact size 16,384 bytes succeeds and 16,385 bytes is refused with 400
/// (`appearance_doc_too_large`), while duplicate or unknown top-level keys are refused cleanly.
pub fn parse_put_appearance_request_bytes(
    body: &[u8],
) -> Result<ValidatedAppearancePut, AppearanceDocInvalid> {
    if body.len() > MAX_APPEARANCE_PUT_BODY_BYTES {
        return Err(AppearanceDocInvalid::DocTooLarge);
    }
    let text = std::str::from_utf8(body).map_err(|_| AppearanceDocInvalid::InvalidJson)?;
    let mut scanner = JsonScanner::new(text);
    scanner.skip_ws();
    scanner.eat_byte(b'{')?;
    scanner.skip_ws();

    let mut raw_doc: Option<&str> = None;
    let mut raw_base_rev: Option<&str> = None;

    if scanner.peek() == Some(b'}') {
        return Err(AppearanceDocInvalid::InvalidRequestEnvelope);
    }

    loop {
        scanner.skip_ws();
        let key_lit = scanner.scan_string_slice()?;
        let key: String =
            serde_json::from_str(key_lit).map_err(|_| AppearanceDocInvalid::InvalidJson)?;
        scanner.skip_ws();
        scanner.eat_byte(b':')?;
        let val_slice = scanner.scan_value_slice(0)?;

        match key.as_str() {
            "doc" => {
                if raw_doc.is_some() {
                    return Err(AppearanceDocInvalid::InvalidRequestEnvelope);
                }
                raw_doc = Some(val_slice);
            }
            "baseRev" => {
                if raw_base_rev.is_some() {
                    return Err(AppearanceDocInvalid::InvalidRequestEnvelope);
                }
                raw_base_rev = Some(val_slice);
            }
            _ => return Err(AppearanceDocInvalid::InvalidRequestEnvelope),
        }

        scanner.skip_ws();
        match scanner.peek() {
            Some(b',') => scanner.pos += 1,
            Some(b'}') => {
                scanner.pos += 1;
                break;
            }
            _ => return Err(AppearanceDocInvalid::InvalidJson),
        }
    }

    scanner.skip_ws();
    if scanner.pos != scanner.bytes.len() {
        return Err(AppearanceDocInvalid::InvalidJson);
    }

    let raw_doc = raw_doc.ok_or(AppearanceDocInvalid::InvalidRequestEnvelope)?;
    let raw_base_rev = raw_base_rev.ok_or(AppearanceDocInvalid::InvalidRequestEnvelope)?;

    // Measure raw `doc` bytes first (ADR-0174 S2: exact 16,384 bytes allowed, 16,385 refused).
    if raw_doc.len() > MAX_APPEARANCE_DOC_BYTES {
        return Err(AppearanceDocInvalid::DocTooLarge);
    }

    let base_rev_val: Value =
        serde_json::from_str(raw_base_rev).map_err(|_| AppearanceDocInvalid::InvalidBaseRev)?;
    let base_rev = validate_strict_integer(&base_rev_val, 0, i64::MAX)
        .ok_or(AppearanceDocInvalid::InvalidBaseRev)?;

    let doc = validate_appearance_doc_raw(raw_doc)?;
    Ok(ValidatedAppearancePut { doc, base_rev })
}

// ---------------------------------------------------------------------------
// PostgreSQL persistence (sqlx runtime queries — no `query!`)
// ---------------------------------------------------------------------------

/// Read the calling member's stored appearance document, or [`StoredMemberAppearance::empty`]
/// when no row exists. Never creates a row.
pub async fn get_member_appearance_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<StoredMemberAppearance, DbError> {
    let row = sqlx::query(
        "SELECT doc, rev, (extract(epoch FROM updated_at) * 1000)::bigint AS updated_at_ms \
           FROM member_appearance \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(StoredMemberAppearance::empty());
    };
    Ok(StoredMemberAppearance {
        doc: Some(row.get("doc")),
        rev: row.get("rev"),
        updated_at_ms: row.get("updated_at_ms"),
    })
}

/// Write the calling member's appearance document with optimistic `base_rev` CAS.
///
/// - `base_rev == 0`: inserts `rev = 1` only if no row exists (`ON CONFLICT DO NOTHING`).
/// - `base_rev >= 1`: updates `doc` and increments `rev` only when `rev = $4`.
/// - On conflict (0 rows written), reads and returns the current committed row so the
///   route can answer `409 Conflict` with the latest server document.
/// - Emits no outbox row and writes no audit row.
pub async fn put_member_appearance_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    doc: &Value,
    base_rev: i64,
) -> Result<AppearanceWriteOutcome, DbError> {
    let written = if base_rev == 0 {
        sqlx::query(
            "INSERT INTO member_appearance (workspace_id, member_id, doc, rev) \
             VALUES ($1, $2, $3, 1) \
             ON CONFLICT (workspace_id, member_id) DO NOTHING \
             RETURNING doc, rev, (extract(epoch FROM updated_at) * 1000)::bigint AS updated_at_ms",
        )
        .bind(workspace_id)
        .bind(member_id)
        .bind(doc)
        .fetch_optional(&mut *conn)
        .await?
    } else {
        sqlx::query(
            "UPDATE member_appearance \
                SET doc = $3, \
                    rev = rev + 1, \
                    updated_at = now() \
              WHERE workspace_id = $1 \
                AND member_id = $2 \
                AND rev = $4 \
             RETURNING doc, rev, (extract(epoch FROM updated_at) * 1000)::bigint AS updated_at_ms",
        )
        .bind(workspace_id)
        .bind(member_id)
        .bind(doc)
        .bind(base_rev)
        .fetch_optional(&mut *conn)
        .await?
    };

    if let Some(row) = written {
        return Ok(AppearanceWriteOutcome::Written(StoredMemberAppearance {
            doc: Some(row.get("doc")),
            rev: row.get("rev"),
            updated_at_ms: row.get("updated_at_ms"),
        }));
    }

    let current = get_member_appearance_in_tx(conn, workspace_id, member_id).await?;
    Ok(AppearanceWriteOutcome::Conflict(current))
}

/// Delete the calling member's stored appearance document (idempotent).
pub async fn delete_member_appearance_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "DELETE FROM member_appearance \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(member_id)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn full_valid_closed_document_round_trips_and_normalizes_hex_to_lowercase() {
        let input = json!({
            "scheme": "dark",
            "theme": "catalog:tokyo-night",
            "signal": { "custom": "#AA11BB" },
            "density": "spacious",
            "fontSize": "larger",
            "wallpaper": {
                "kind": "gradient",
                "value": "linear:#AABBCC:#DDEEFF:right",
                "behindConversation": true
            },
            "overrides": {
                "light": {
                    "canvas": "#FFFFFF",
                    "surface": "#F8F8F8",
                    "ink": "#111111",
                    "ink-muted": "#555555",
                    "agent": "#2244AA",
                    "ok": "#118833",
                    "warn": "#CC8800",
                    "danger": "#CC2222",
                    "band": "#EEEEEE"
                },
                "dark": {
                    "band": "#0B1020"
                }
            },
            "button": {
                "primary": {
                    "light": "#123456",
                    "dark": "linear:#112233:#445566:down"
                },
                "radius": 24
            },
            "bubble": {
                "mine": {
                    "bg": "linear:#010203:#040506:right",
                    "fg": "#FFFFFF"
                },
                "other": {
                    "bg": "#222222",
                    "fg": "#EEEEEE"
                },
                "corner": "round"
            },
            "prominentActive": true,
            "threadLayout": "focus"
        });

        let validated = validate_appearance_doc_value(&input).expect("valid closed doc");
        assert_eq!(validated["scheme"], "dark");
        assert_eq!(validated["theme"], "catalog:tokyo-night");
        assert_eq!(validated["signal"], json!({ "custom": "#aa11bb" }));
        assert_eq!(
            validated["wallpaper"]["value"],
            "linear:#aabbcc:#ddeeff:right"
        );
        assert_eq!(validated["wallpaper"]["behindConversation"], true);
        assert_eq!(validated["overrides"]["dark"]["band"], "#0b1020");
        assert_eq!(
            validated["button"]["primary"]["dark"],
            "linear:#112233:#445566:down"
        );
        assert_eq!(validated["button"]["radius"], 24);
        assert_eq!(
            validated["bubble"]["mine"]["bg"],
            "linear:#010203:#040506:right"
        );
        assert_eq!(validated["bubble"]["mine"]["fg"], "#ffffff");
        assert_eq!(validated["prominentActive"], true);
        assert_eq!(validated["threadLayout"], "focus");
    }

    #[test]
    fn five_forbidden_categories_are_refused_and_never_echo_caller_values() {
        let canary = "canary-secret-marker-6667";
        let cases: &[(&str, Value, AppearanceDocInvalid)] = &[
            (
                "unknown top-level key",
                json!({ "customCss": canary }),
                AppearanceDocInvalid::UnknownKey,
            ),
            (
                "glass device property",
                json!({ "glass": { "on": true, "opacity": 80 } }),
                AppearanceDocInvalid::UnknownKey,
            ),
            (
                "photo wallpaper kind",
                json!({ "wallpaper": { "kind": "image", "width": 100, "height": 100, "rev": 1 } }),
                AppearanceDocInvalid::InvalidWallpaper,
            ),
            (
                "photo wallpaper alias",
                json!({ "wallpaper": { "kind": "photo", "id": canary } }),
                AppearanceDocInvalid::InvalidWallpaper,
            ),
            (
                "animated wallpaper kind",
                json!({ "wallpaper": { "kind": "animated", "id": canary } }),
                AppearanceDocInvalid::InvalidWallpaper,
            ),
            (
                "attachment wallpaper ref",
                json!({ "wallpaper": { "kind": "gradient", "value": "attachment:11111111-1111-4111-8111-111111111111" } }),
                AppearanceDocInvalid::InvalidWallpaper,
            ),
            (
                "user theme reference",
                json!({ "theme": "user:my-custom-theme" }),
                AppearanceDocInvalid::InvalidTheme,
            ),
            (
                "fontSans name",
                json!({ "fontSans": "Pretendard" }),
                AppearanceDocInvalid::UnknownKey,
            ),
            (
                "fontMono name",
                json!({ "fontMono": "JetBrains Mono" }),
                AppearanceDocInvalid::UnknownKey,
            ),
            (
                "navIcons",
                json!({ "navIcons": {} }),
                AppearanceDocInvalid::UnknownKey,
            ),
            (
                "shortcuts",
                json!({ "shortcuts": {} }),
                AppearanceDocInvalid::UnknownKey,
            ),
            (
                "bubble layout refused",
                json!({ "bubble": { "layout": "row" } }),
                AppearanceDocInvalid::InvalidBubble,
            ),
        ];

        for (label, doc, expected) in cases {
            let err =
                validate_appearance_doc_value(doc).expect_err(&format!("{label} must be refused"));
            assert_eq!(err, *expected, "{label}");
            assert!(
                !err.to_string().contains(canary),
                "{label}: error display must never echo caller input"
            );
        }
    }

    #[test]
    fn exact_16kb_doc_succeeds_and_16kb_plus_one_byte_is_refused() {
        let prefix = r#"{"theme":"dawnsky","scheme":"dark""#;
        let exact_pad = " ".repeat(MAX_APPEARANCE_DOC_BYTES - prefix.len() - 1);
        let exact_doc = format!("{prefix}{exact_pad}}}");
        assert_eq!(exact_doc.len(), MAX_APPEARANCE_DOC_BYTES);

        let exact_body = format!(r#"{{"doc":{exact_doc},"baseRev":0}}"#);
        let parsed = parse_put_appearance_request_bytes(exact_body.as_bytes())
            .expect("exactly 16384 bytes must succeed");
        assert_eq!(parsed.base_rev, 0);
        assert_eq!(parsed.doc["theme"], "dawnsky");
        assert_eq!(parsed.doc["scheme"], "dark");

        let over_pad = " ".repeat(MAX_APPEARANCE_DOC_BYTES - prefix.len());
        let over_doc = format!("{prefix}{over_pad}}}");
        assert_eq!(over_doc.len(), MAX_APPEARANCE_DOC_BYTES + 1);

        let over_body = format!(r#"{{"doc":{over_doc},"baseRev":0}}"#);
        let err = parse_put_appearance_request_bytes(over_body.as_bytes())
            .expect_err("16385 bytes must be refused");
        assert_eq!(err, AppearanceDocInvalid::DocTooLarge);
    }

    #[test]
    fn two_stop_gradients_and_button_radius_bounds_accept_valid_and_reject_out_of_bounds() {
        // Positive controls: right & down on wallpaper, bubble.mine.bg, button.primary; radius 0 & 24.
        for dir in ["right", "down"] {
            let grad = format!("linear:#112233:#445566:{dir}");
            for radius in [0, 24] {
                let doc = json!({
                    "wallpaper": { "kind": "gradient", "value": grad },
                    "bubble": { "mine": { "bg": grad } },
                    "button": {
                        "primary": { "light": grad, "dark": grad },
                        "radius": radius
                    }
                });
                let out = validate_appearance_doc_value(&doc)
                    .expect("valid gradient and radius boundary must pass");
                assert_eq!(out["wallpaper"]["value"], grad);
                assert_eq!(out["bubble"]["mine"]["bg"], grad);
                assert_eq!(out["button"]["primary"]["light"], grad);
                assert_eq!(out["button"]["primary"]["dark"], grad);
                assert_eq!(out["button"]["radius"], radius);
            }
        }

        // Negative controls: arbitrary angles, 3rd stop, CSS, radius -1 / 25 / float, gradient on bubble.other.bg.
        for bad_grad in [
            "linear:#112233:#445566:45deg",
            "linear:#112233:#445566:180deg",
            "linear:#112233:#445566:left",
            "linear:#112233:#445566:up",
            "linear:#112233:#445566:#778899:right",
            "linear:#112233:#445566:#778899:down",
            "linear-gradient(90deg, #112233, #445566)",
            "linear:#123:#456:right",
            "linear:#11223344:#55667788:right",
        ] {
            assert_eq!(
                validate_appearance_doc_value(&json!({
                    "wallpaper": { "kind": "gradient", "value": bad_grad }
                })),
                Err(AppearanceDocInvalid::InvalidWallpaper),
                "wallpaper must reject {bad_grad}"
            );
            assert_eq!(
                validate_appearance_doc_value(&json!({
                    "bubble": { "mine": { "bg": bad_grad } }
                })),
                Err(AppearanceDocInvalid::InvalidBubble),
                "bubble.mine.bg must reject {bad_grad}"
            );
            assert_eq!(
                validate_appearance_doc_value(&json!({
                    "button": { "primary": { "dark": bad_grad } }
                })),
                Err(AppearanceDocInvalid::InvalidButton),
                "button.primary.dark must reject {bad_grad}"
            );
        }

        for bad_radius in [json!(-1), json!(25), json!(12.5), json!("12"), json!(true)] {
            assert_eq!(
                validate_appearance_doc_value(&json!({ "button": { "radius": bad_radius } })),
                Err(AppearanceDocInvalid::InvalidButton),
                "button.radius must reject {bad_radius}"
            );
        }

        // button.shape and button.radius are mutually exclusive.
        assert_eq!(
            validate_appearance_doc_value(&json!({
                "button": { "shape": "pill", "radius": 10 }
            })),
            Err(AppearanceDocInvalid::InvalidButton)
        );

        // bubble.other.bg refuses gradients (gradients belong only to wallpaper, mine.bg, primary button).
        assert_eq!(
            validate_appearance_doc_value(&json!({
                "bubble": { "other": { "bg": "linear:#112233:#445566:right" } }
            })),
            Err(AppearanceDocInvalid::InvalidBubble)
        );

        // overrides refuses 3-stop arrays and non-allowlisted roles.
        assert_eq!(
            validate_appearance_doc_value(&json!({
                "overrides": { "dark": { "canvas": ["#111111", "#222222", "#333333"] } }
            })),
            Err(AppearanceDocInvalid::InvalidOverrides)
        );
        assert_eq!(
            validate_appearance_doc_value(&json!({
                "overrides": { "dark": { "primary": "#112233" } }
            })),
            Err(AppearanceDocInvalid::InvalidOverrides)
        );
    }

    #[test]
    fn put_envelope_refuses_duplicate_keys_unknown_keys_and_negative_base_rev() {
        for bad_body in [
            r#"{"doc":{},"baseRev":-1}"#,
            r#"{"doc":{},"baseRev":1.5}"#,
            r#"{"doc":{},"baseRev":"0"}"#,
            r#"{"doc":{}}"#,
            r#"{"baseRev":0}"#,
            r#"{"doc":{},"baseRev":0,"extra":1}"#,
            r#"{"doc":{},"doc":{"scheme":"dark"},"baseRev":0}"#,
            r#"{"doc":{},"baseRev":0,"baseRev":1}"#,
            r#"{"\u0064oc":{},"doc":{},"baseRev":0}"#,
            r#"{"doc":{},"baseRev":0} trailing"#,
        ] {
            assert!(
                parse_put_appearance_request_bytes(bad_body.as_bytes()).is_err(),
                "must refuse envelope: {bad_body}"
            );
        }
    }

    #[test]
    fn theme_and_signal_syntax_bounds_enforce_64_byte_ceiling() {
        let slug_64 = "a".repeat(64);
        let slug_65 = "a".repeat(65);
        assert!(validate_appearance_doc_value(&json!({ "theme": slug_64 })).is_ok());
        assert_eq!(
            validate_appearance_doc_value(&json!({ "theme": slug_65 })),
            Err(AppearanceDocInvalid::InvalidTheme)
        );

        let catalog_64 = format!("catalog:{}", "b".repeat(56));
        let catalog_65 = format!("catalog:{}", "b".repeat(57));
        assert_eq!(catalog_64.len(), 64);
        assert_eq!(catalog_65.len(), 65);
        assert!(validate_appearance_doc_value(&json!({ "theme": catalog_64 })).is_ok());
        assert_eq!(
            validate_appearance_doc_value(&json!({ "theme": catalog_65 })),
            Err(AppearanceDocInvalid::InvalidTheme)
        );

        assert!(validate_appearance_doc_value(&json!({ "signal": null })).is_ok());
        assert!(
            validate_appearance_doc_value(&json!({ "signal": { "preset": "seongun" } })).is_ok()
        );
        assert_eq!(
            validate_appearance_doc_value(&json!({
                "signal": { "preset": "seongun", "custom": "#112233" }
            })),
            Err(AppearanceDocInvalid::InvalidSignal)
        );
    }
}
