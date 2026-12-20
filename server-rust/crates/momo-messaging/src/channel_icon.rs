//! Channel icon closed value set, validation, and storage helpers
//! (ADR-0225 증보 2026-11-30 I1·I2·I3, #6548).
//!
//! A channel may carry at most one icon visible to every member, chosen from a
//! closed three-way union (`emoji` | `icon` | `expression`), or `None` for the
//! default marker (`#` / lock). SVG markup, image bytes, URLs, arbitrary colors
//! (`#RRGGBB`), unknown kinds, unknown keys, and values over 256 UTF-8 bytes are
//! refused with 400 before any write.
//!
//! Shared contract vectors, the lock-emoji reject table, theme color roles, and
//! the curated icon name allowlist live in `docs/api/channel-icon.vectors.json`
//! and are verified by `tests/channel_icon_vectors.rs`.

use std::sync::atomic::{AtomicU64, Ordering};

use momo_db::DbError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::channel::ChannelEditTarget;

/// Maximum serialized UTF-8 byte length of one channel icon JSON value
/// (ADR-0225 I1·I3; mirrored by `channel_icon_valid_ck`).
pub const CHANNEL_ICON_MAX_BYTES: usize = 256;

/// Maximum UTF-8 byte length of an emoji sequence in `{"kind":"emoji","value":...}`
/// (ADR-0225 I1).
pub const CHANNEL_ICON_EMOJI_MAX_BYTES: usize = 32;

/// Maximum ASCII character length of a curated icon name in `{"kind":"icon","name":...}`
/// (ADR-0225 I1).
pub const CHANNEL_ICON_NAME_MAX_CHARS: usize = 40;

/// The six theme color roles accepted by `{"kind":"icon","tone":...}` (ADR-0225 I1).
/// Arbitrary colors (`#RRGGBB`, CSS strings, etc.) are refused.
pub const CHANNEL_ICON_TONES: &[&str] = &["default", "signal", "agent", "ok", "warn", "danger"];

/// Curated icon name allowlist shared with the personal sidebar icon set (#4260).
///
/// Empty until the personal sidebar icon curated set lands in the tree — until
/// then every `kind: "icon"` request is refused with 400. Lock / shield / key
/// family names are never admitted (ADR-0225 I1).
pub const CHANNEL_ICON_NAME_ALLOWLIST: &[&str] = &[];

/// Lock / key / shield lookalike emoji base code points refused to prevent a
/// public channel from masquerading as a private or security-marked channel
/// (ADR-0225 I1, #6548, #6599).
pub const LOCK_EMOJI_CODEPOINTS: &[char] = &[
    '\u{1F50F}', // 🔏 lock with ink pen
    '\u{1F510}', // 🔐 closed lock with key
    '\u{1F511}', // 🔑 key
    '\u{1F512}', // 🔒 locked
    '\u{1F513}', // 🔓 unlocked
    '\u{1F5DD}', // 🗝 old key
    '\u{1F6E1}', // 🛡 shield
];

/// Exact closed lookalike emoji reject list (the 7 lock / key / shield emojis
/// and their VS16 variants = 14), kept byte-for-byte equal to
/// `docs/api/channel-icon.vectors.json`.
pub const LOCK_EMOJI_REJECT_LIST: &[&str] = &[
    "\u{1F512}",
    "\u{1F512}\u{FE0F}",
    "\u{1F510}",
    "\u{1F510}\u{FE0F}",
    "\u{1F50F}",
    "\u{1F50F}\u{FE0F}",
    "\u{1F513}",
    "\u{1F513}\u{FE0F}",
    "\u{1F511}",
    "\u{1F511}\u{FE0F}",
    "\u{1F5DD}",
    "\u{1F5DD}\u{FE0F}",
    "\u{1F6E1}",
    "\u{1F6E1}\u{FE0F}",
];

/// Closed 3-item set of accepted Black Flag subdivision tag sequences
/// (England `gbeng`, Scotland `gbsct`, Wales `gbwls`; ADR-0225 I1, #6599).
/// Every other tag sequence (including uppercase, punctuation, or space tags)
/// is refused so invisible characters cannot be smuggled through channel icons.
pub const ALLOWED_TAG_FLAGS: &[&str] = &[
    "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", // England (gbeng)
    "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}", // Scotland (gbsct)
    "\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}", // Wales (gbwls)
];

/// Process-wide value-less counter (also emitted as the `momo_metric` tracing event
/// `channel_icon_read_rejected`, #6633) incremented whenever
/// [`decode_channel_icon_column`] drops a stored `channel.icon` value that
/// fails closed-set validation (#6599, #6575 review Low). Carries no raw value
/// or channel identifier.
static CHANNEL_ICON_READ_REJECTED_COUNT: AtomicU64 = AtomicU64::new(0);

/// Snapshot of how many times [`decode_channel_icon_column`] dropped a
/// disallowed stored `channel.icon` value in this process (value-less counter).
pub fn channel_icon_read_rejected_count() -> u64 {
    CHANNEL_ICON_READ_REJECTED_COUNT.load(Ordering::Relaxed)
}

/// Unicode version of [`EXTENDED_PICTOGRAPHIC_RANGES`].
pub const CHANNEL_ICON_UNICODE_VERSION: (u64, u64, u64) = (17, 0, 0);

/// SQL projection of `channel.icon` for every read surface (`GET /channels`,
/// `GET /channels/browse`, `PATCH /channels/{ch}` response).
///
/// Server-side guarantee for hidden or deleted team expressions (ADR-0225 I1):
/// the stored `channel.icon` column is left untouched when an expression is
/// hidden or deleted, while every read projection omits `icon` unless the
/// referenced expression is still `status = 'active'` in the same workspace
/// (backed by the `(workspace_id, id)` primary key and `expression` FORCE RLS).
/// The expression image endpoint independently enforces `status = 'active'`.
///
/// Evaluation order (#6575): PostgreSQL does not guarantee left-to-right
/// evaluation across `AND`, so the `::uuid` cast is guarded inside nested
/// `CASE` branches (and again on the cast expression itself) so a single
/// malformed `expression.id` row can never raise `invalid input syntax for
/// type uuid` and break channel list / browse reads.
pub const CHANNEL_VISIBLE_ICON_SQL: &str = "CASE WHEN c.icon IS NULL THEN NULL \
     WHEN c.icon->>'kind' = 'expression' THEN \
       CASE WHEN jsonb_typeof(c.icon->'id') = 'string' \
                 AND (c.icon->>'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' \
            THEN CASE WHEN EXISTS ( \
                   SELECT 1 FROM expression e \
                    WHERE e.workspace_id = c.workspace_id \
                      AND e.id = ( \
                        CASE WHEN (c.icon->>'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' \
                             THEN (c.icon->>'id')::uuid \
                             ELSE NULL \
                        END \
                      ) \
                      AND e.status = 'active' \
                 ) \
                 THEN c.icon \
                 ELSE NULL \
            END \
            ELSE NULL \
       END \
     ELSE c.icon \
END";

/// Closed theme color role for curated preset icons (ADR-0225 I1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChannelIconTone {
    Default,
    Signal,
    Agent,
    Ok,
    Warn,
    Danger,
}

impl ChannelIconTone {
    pub const ALL: [ChannelIconTone; 6] = [
        ChannelIconTone::Default,
        ChannelIconTone::Signal,
        ChannelIconTone::Agent,
        ChannelIconTone::Ok,
        ChannelIconTone::Warn,
        ChannelIconTone::Danger,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            ChannelIconTone::Default => "default",
            ChannelIconTone::Signal => "signal",
            ChannelIconTone::Agent => "agent",
            ChannelIconTone::Ok => "ok",
            ChannelIconTone::Warn => "warn",
            ChannelIconTone::Danger => "danger",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "default" => Some(ChannelIconTone::Default),
            "signal" => Some(ChannelIconTone::Signal),
            "agent" => Some(ChannelIconTone::Agent),
            "ok" => Some(ChannelIconTone::Ok),
            "warn" => Some(ChannelIconTone::Warn),
            "danger" => Some(ChannelIconTone::Danger),
            _ => None,
        }
    }
}

/// One validated channel icon value (ADR-0225 증보 I1).
///
/// Serializes to the exact closed wire and `jsonb` storage shapes:
/// * `{"kind":"emoji","value":"..."}`
/// * `{"kind":"icon","name":"...","tone":"..."}`
/// * `{"kind":"expression","id":"<canonical-uuid>"}`
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ChannelIcon {
    Emoji { value: String },
    Icon { name: String, tone: ChannelIconTone },
    Expression { id: Uuid },
}

impl ChannelIcon {
    pub fn kind_label(&self) -> &'static str {
        match self {
            ChannelIcon::Emoji { .. } => "emoji",
            ChannelIcon::Icon { .. } => "icon",
            ChannelIcon::Expression { .. } => "expression",
        }
    }

    /// Convert to canonical `serde_json::Value` for `jsonb` storage or audit.
    pub fn to_json_value(&self) -> Result<Value, serde_json::Error> {
        serde_json::to_value(self)
    }
}

/// Why [`judge_channel_icon_emoji`] refused an emoji string.
///
/// Maps 1-to-1 onto the `verdict` labels in `docs/api/channel-icon.vectors.json`
/// so each check (length, lock reject list, closed sequence grammar) is pinned
/// individually and removing any single check turns the vector test red.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmojiRefusal {
    /// Empty string.
    Empty,
    /// More than [`CHANNEL_ICON_EMOJI_MAX_BYTES`] UTF-8 bytes.
    TooLong,
    /// Contains a lock / key / shield lookalike emoji (`🔒`, `🔐`, `🔏`, `🔓`,
    /// `🔑`, `🗝`, `🛡` or VS16 / ZWJ variant).
    LockEmoji,
    /// Not one valid emoji sequence from the closed code-point classes.
    InvalidSequence,
}

impl EmojiRefusal {
    pub fn vector_label(self) -> &'static str {
        match self {
            EmojiRefusal::Empty => "empty",
            EmojiRefusal::TooLong => "tooLong",
            EmojiRefusal::LockEmoji => "lockEmoji",
            EmojiRefusal::InvalidSequence => "invalidSequence",
        }
    }
}

/// Why [`parse_channel_icon_json`] refused an incoming `icon` JSON value.
/// Every variant translates to HTTP 400 on the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ChannelIconInvalid {
    #[error("channel icon must be a JSON object")]
    NotAnObject,
    #[error("channel icon must be 256 bytes or fewer")]
    TooLarge,
    #[error("unknown channel icon kind")]
    UnknownKind,
    #[error("unknown or missing channel icon field")]
    InvalidFields,
    #[error("channel icon emoji value is invalid")]
    InvalidEmoji(EmojiRefusal),
    #[error("channel icon name syntax is invalid")]
    InvalidIconNameSyntax,
    #[error("channel icon name is not in the allowlist")]
    IconNameNotAllowed,
    #[error("channel icon tone is invalid")]
    InvalidTone,
    #[error("channel icon expression id must be a canonical UUID")]
    InvalidExpressionId,
}

/// Unicode 17.0.0 `Extended_Pictographic` inclusive scalar ranges (156 merged
/// ranges, 2,848 code points — identical to ECMA-262 `\p{Extended_Pictographic}`
/// on Unicode 17.0.0 and UCD `emoji-data.txt`).
const EXTENDED_PICTOGRAPHIC_RANGES: &[(u32, u32)] = &[
    (0x00A9, 0x00A9),
    (0x00AE, 0x00AE),
    (0x203C, 0x203C),
    (0x2049, 0x2049),
    (0x2122, 0x2122),
    (0x2139, 0x2139),
    (0x2194, 0x2199),
    (0x21A9, 0x21AA),
    (0x231A, 0x231B),
    (0x2328, 0x2328),
    (0x23CF, 0x23CF),
    (0x23E9, 0x23F3),
    (0x23F8, 0x23FA),
    (0x24C2, 0x24C2),
    (0x25AA, 0x25AB),
    (0x25B6, 0x25B6),
    (0x25C0, 0x25C0),
    (0x25FB, 0x25FE),
    (0x2600, 0x2604),
    (0x260E, 0x260E),
    (0x2611, 0x2611),
    (0x2614, 0x2615),
    (0x2618, 0x2618),
    (0x261D, 0x261D),
    (0x2620, 0x2620),
    (0x2622, 0x2623),
    (0x2626, 0x2626),
    (0x262A, 0x262A),
    (0x262E, 0x262F),
    (0x2638, 0x263A),
    (0x2640, 0x2640),
    (0x2642, 0x2642),
    (0x2648, 0x2653),
    (0x265F, 0x2660),
    (0x2663, 0x2663),
    (0x2665, 0x2666),
    (0x2668, 0x2668),
    (0x267B, 0x267B),
    (0x267E, 0x267F),
    (0x2692, 0x2697),
    (0x2699, 0x2699),
    (0x269B, 0x269C),
    (0x26A0, 0x26A1),
    (0x26A7, 0x26A7),
    (0x26AA, 0x26AB),
    (0x26B0, 0x26B1),
    (0x26BD, 0x26BE),
    (0x26C4, 0x26C5),
    (0x26C8, 0x26C8),
    (0x26CE, 0x26CF),
    (0x26D1, 0x26D1),
    (0x26D3, 0x26D4),
    (0x26E9, 0x26EA),
    (0x26F0, 0x26F5),
    (0x26F7, 0x26FA),
    (0x26FD, 0x26FD),
    (0x2702, 0x2702),
    (0x2705, 0x2705),
    (0x2708, 0x270D),
    (0x270F, 0x270F),
    (0x2712, 0x2712),
    (0x2714, 0x2714),
    (0x2716, 0x2716),
    (0x271D, 0x271D),
    (0x2721, 0x2721),
    (0x2728, 0x2728),
    (0x2733, 0x2734),
    (0x2744, 0x2744),
    (0x2747, 0x2747),
    (0x274C, 0x274C),
    (0x274E, 0x274E),
    (0x2753, 0x2755),
    (0x2757, 0x2757),
    (0x2763, 0x2764),
    (0x2795, 0x2797),
    (0x27A1, 0x27A1),
    (0x27B0, 0x27B0),
    (0x27BF, 0x27BF),
    (0x2934, 0x2935),
    (0x2B05, 0x2B07),
    (0x2B1B, 0x2B1C),
    (0x2B50, 0x2B50),
    (0x2B55, 0x2B55),
    (0x3030, 0x3030),
    (0x303D, 0x303D),
    (0x3297, 0x3297),
    (0x3299, 0x3299),
    (0x1F004, 0x1F004),
    (0x1F02C, 0x1F02F),
    (0x1F094, 0x1F09F),
    (0x1F0AF, 0x1F0B0),
    (0x1F0C0, 0x1F0C0),
    (0x1F0CF, 0x1F0D0),
    (0x1F0F6, 0x1F0FF),
    (0x1F170, 0x1F171),
    (0x1F17E, 0x1F17F),
    (0x1F18E, 0x1F18E),
    (0x1F191, 0x1F19A),
    (0x1F1AE, 0x1F1E5),
    (0x1F201, 0x1F20F),
    (0x1F21A, 0x1F21A),
    (0x1F22F, 0x1F22F),
    (0x1F232, 0x1F23A),
    (0x1F23C, 0x1F23F),
    (0x1F249, 0x1F25F),
    (0x1F266, 0x1F321),
    (0x1F324, 0x1F393),
    (0x1F396, 0x1F397),
    (0x1F399, 0x1F39B),
    (0x1F39E, 0x1F3F0),
    (0x1F3F3, 0x1F3F5),
    (0x1F3F7, 0x1F3FA),
    (0x1F400, 0x1F4FD),
    (0x1F4FF, 0x1F53D),
    (0x1F549, 0x1F54E),
    (0x1F550, 0x1F567),
    (0x1F56F, 0x1F570),
    (0x1F573, 0x1F57A),
    (0x1F587, 0x1F587),
    (0x1F58A, 0x1F58D),
    (0x1F590, 0x1F590),
    (0x1F595, 0x1F596),
    (0x1F5A4, 0x1F5A5),
    (0x1F5A8, 0x1F5A8),
    (0x1F5B1, 0x1F5B2),
    (0x1F5BC, 0x1F5BC),
    (0x1F5C2, 0x1F5C4),
    (0x1F5D1, 0x1F5D3),
    (0x1F5DC, 0x1F5DE),
    (0x1F5E1, 0x1F5E1),
    (0x1F5E3, 0x1F5E3),
    (0x1F5E8, 0x1F5E8),
    (0x1F5EF, 0x1F5EF),
    (0x1F5F3, 0x1F5F3),
    (0x1F5FA, 0x1F64F),
    (0x1F680, 0x1F6C5),
    (0x1F6CB, 0x1F6D2),
    (0x1F6D5, 0x1F6E5),
    (0x1F6E9, 0x1F6E9),
    (0x1F6EB, 0x1F6F0),
    (0x1F6F3, 0x1F6FF),
    (0x1F7DA, 0x1F7FF),
    (0x1F80C, 0x1F80F),
    (0x1F848, 0x1F84F),
    (0x1F85A, 0x1F85F),
    (0x1F888, 0x1F88F),
    (0x1F8AE, 0x1F8AF),
    (0x1F8BC, 0x1F8BF),
    (0x1F8C2, 0x1F8CF),
    (0x1F8D9, 0x1F8FF),
    (0x1F90C, 0x1F93A),
    (0x1F93C, 0x1F945),
    (0x1F947, 0x1F9FF),
    (0x1FA58, 0x1FA5F),
    (0x1FA6E, 0x1FAFF),
    (0x1FC00, 0x1FFFD),
];

/// Whether `c` has Unicode property `Extended_Pictographic=Yes`.
pub fn is_extended_pictographic(c: char) -> bool {
    let cp = u32::from(c);
    EXTENDED_PICTOGRAPHIC_RANGES
        .binary_search_by(|&(lo, hi)| {
            if cp < lo {
                std::cmp::Ordering::Greater
            } else if cp > hi {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

fn is_regional_indicator(c: char) -> bool {
    matches!(c, '\u{1F1E6}'..='\u{1F1FF}')
}

fn is_skin_tone_modifier(c: char) -> bool {
    matches!(c, '\u{1F3FB}'..='\u{1F3FF}')
}

const ZWJ: char = '\u{200D}';
const VS16: char = '\u{FE0F}';

fn contains_lock_emoji(chars: &[char]) -> bool {
    chars.iter().any(|c| LOCK_EMOJI_CODEPOINTS.contains(c))
}

/// Judge whether `raw` is one valid, non-lookalike channel icon emoji sequence
/// (ADR-0225 I1, #6548, #6599).
///
/// Accepted forms (all bounded to 1..=32 UTF-8 bytes):
/// 1. Regional Indicator flag pair: `RI RI` (`U+1F1E6..=U+1F1FF` x 2).
/// 2. Subdivision tag flag: exact match in [`ALLOWED_TAG_FLAGS`] (England
///    `gbeng`, Scotland `gbsct`, Wales `gbwls` only).
/// 3. Core / modifier / ZWJ sequence: `elem (ZWJ elem)*`, where each `elem` is
///    one `Extended_Pictographic` base optionally followed by either `VS16`
///    (`U+FE0F`) or one skin-tone modifier (`U+1F3FB..=U+1F3FF`).
///
/// Keycaps (`U+20E3`), out-of-order ZWJ/VS16/skin tones, any tag sequence
/// outside the three standard subdivision flags, multiple emoji clusters,
/// letters, digits, spaces, control/invisible code points, and the seven
/// lock / key / shield lookalike emojis (including their VS16 variants and ZWJ
/// combinations) are refused.
pub fn judge_channel_icon_emoji(raw: &str) -> Result<(), EmojiRefusal> {
    if raw.is_empty() {
        return Err(EmojiRefusal::Empty);
    }
    if raw.len() > CHANNEL_ICON_EMOJI_MAX_BYTES {
        return Err(EmojiRefusal::TooLong);
    }
    let chars: Vec<char> = raw.chars().collect();
    if !is_valid_emoji_sequence(raw, &chars) {
        return Err(EmojiRefusal::InvalidSequence);
    }
    // Checked after structural validity so every `LockEmoji` rejection is a
    // sequence that would otherwise pass if this guard were removed.
    if LOCK_EMOJI_REJECT_LIST.contains(&raw) || contains_lock_emoji(&chars) {
        return Err(EmojiRefusal::LockEmoji);
    }
    Ok(())
}

fn is_valid_emoji_sequence(raw: &str, chars: &[char]) -> bool {
    let Some(&first) = chars.first() else {
        return false;
    };

    // Form 1: Regional Indicator pair (exactly two RIs).
    if is_regional_indicator(first) {
        return chars.len() == 2 && is_regional_indicator(chars[1]);
    }

    // Form 2: Closed 3-item Black Flag subdivision tag sequences (England,
    // Scotland, Wales only; ADR-0225 I1 #6599). Bare black flag (`U+1F3F4`) and
    // ZWJ sequences like pirate flag fall through to Form 3; any other tag
    // sequence fails Form 3 because tag characters are not Extended_Pictographic.
    if ALLOWED_TAG_FLAGS.contains(&raw) {
        return true;
    }

    // Form 3: Core / modifier / ZWJ sequence: `elem (ZWJ elem)*`.
    let mut i = 0;
    loop {
        let Some(&base) = chars.get(i) else {
            return false; // trailing ZWJ
        };
        if !is_extended_pictographic(base) {
            return false;
        }
        i += 1;
        if let Some(&next) = chars.get(i) {
            if next == VS16 || is_skin_tone_modifier(next) {
                i += 1;
            }
        }
        if i == chars.len() {
            return true;
        }
        if chars[i] == ZWJ {
            i += 1;
            continue;
        }
        return false;
    }
}

/// Syntax fence for curated icon names (ADR-0225 I1): lowercase ASCII letters,
/// digits, and internal single hyphens, 1..=40 characters. Keeps paths, URLs,
/// CSS, and markup out even before the allowlist check.
pub fn is_valid_icon_name_syntax(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > CHANNEL_ICON_NAME_MAX_CHARS {
        return false;
    }
    let bytes = raw.as_bytes();
    let is_alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if !is_alnum(bytes[0]) || !is_alnum(bytes[bytes.len() - 1]) {
        return false;
    }
    let mut prev_hyphen = false;
    for &b in bytes {
        if b == b'-' {
            if prev_hyphen {
                return false;
            }
            prev_hyphen = true;
        } else if is_alnum(b) {
            prev_hyphen = false;
        } else {
            return false;
        }
    }
    true
}

/// Parse a canonical hyphenated 36-char UUID string (`8-4-4-4-12` hex digits),
/// rejecting `urn:uuid:`, braced, or unhyphenated spellings.
fn parse_canonical_uuid(raw: &str) -> Option<Uuid> {
    let bytes = raw.as_bytes();
    if bytes.len() != 36 {
        return None;
    }
    if bytes[8] != b'-' || bytes[13] != b'-' || bytes[18] != b'-' || bytes[23] != b'-' {
        return None;
    }
    Uuid::parse_str(raw).ok()
}

/// Validate and parse a non-null JSON value for `PATCH …/channels/{ch}`'s `icon`
/// field (ADR-0225 I1). Every refusal maps to HTTP 400 with zero DB writes.
pub fn parse_channel_icon_json(raw: &Value) -> Result<ChannelIcon, ChannelIconInvalid> {
    let Some(object) = raw.as_object() else {
        return Err(ChannelIconInvalid::NotAnObject);
    };
    let compact_len = serde_json::to_vec(raw)
        .map(|bytes| bytes.len())
        .map_err(|_| ChannelIconInvalid::TooLarge)?;
    if compact_len > CHANNEL_ICON_MAX_BYTES {
        return Err(ChannelIconInvalid::TooLarge);
    }
    let Some(kind) = object.get("kind").and_then(Value::as_str) else {
        return Err(ChannelIconInvalid::UnknownKind);
    };
    let icon = match kind {
        "emoji" => {
            if object.len() != 2 || !object.contains_key("value") {
                return Err(ChannelIconInvalid::InvalidFields);
            }
            let Some(value) = object.get("value").and_then(Value::as_str) else {
                return Err(ChannelIconInvalid::InvalidFields);
            };
            judge_channel_icon_emoji(value).map_err(ChannelIconInvalid::InvalidEmoji)?;
            ChannelIcon::Emoji {
                value: value.to_string(),
            }
        }
        "icon" => {
            if object.len() != 3 || !object.contains_key("name") || !object.contains_key("tone") {
                return Err(ChannelIconInvalid::InvalidFields);
            }
            let Some(name) = object.get("name").and_then(Value::as_str) else {
                return Err(ChannelIconInvalid::InvalidFields);
            };
            let Some(tone_raw) = object.get("tone").and_then(Value::as_str) else {
                return Err(ChannelIconInvalid::InvalidFields);
            };
            if !is_valid_icon_name_syntax(name) {
                return Err(ChannelIconInvalid::InvalidIconNameSyntax);
            }
            let Some(tone) = ChannelIconTone::parse(tone_raw) else {
                return Err(ChannelIconInvalid::InvalidTone);
            };
            if !CHANNEL_ICON_NAME_ALLOWLIST.contains(&name) {
                return Err(ChannelIconInvalid::IconNameNotAllowed);
            }
            ChannelIcon::Icon {
                name: name.to_string(),
                tone,
            }
        }
        "expression" => {
            if object.len() != 2 || !object.contains_key("id") {
                return Err(ChannelIconInvalid::InvalidFields);
            }
            let Some(id_raw) = object.get("id").and_then(Value::as_str) else {
                return Err(ChannelIconInvalid::InvalidFields);
            };
            let Some(id) = parse_canonical_uuid(id_raw) else {
                return Err(ChannelIconInvalid::InvalidExpressionId);
            };
            ChannelIcon::Expression { id }
        }
        _ => return Err(ChannelIconInvalid::UnknownKind),
    };
    // Belt-and-suspenders: canonical re-serialized form must also fit inside 256 bytes.
    let canonical_len = serde_json::to_vec(&icon)
        .map(|bytes| bytes.len())
        .map_err(|_| ChannelIconInvalid::TooLarge)?;
    if canonical_len > CHANNEL_ICON_MAX_BYTES {
        return Err(ChannelIconInvalid::TooLarge);
    }
    Ok(icon)
}

/// Reach (#6633): on a database that carries the `channel_icon_valid_ck` constraint
/// (#6599) the `Err` branch below is **unreachable** through normal writes — the
/// constraint already refuses the same lock/key/shield look-alikes and off-list tag
/// flags. It stays as the read-side defence for rows written before the constraint
/// existed or on a database that has not applied it yet, so it is the only guard there.
///
/// Decode and re-validate a stored `channel.icon` (`jsonb NULL`) column through
/// the exact same closed-set parser used on writes ([`parse_channel_icon_json`]).
///
/// Any stored value that fails closed-set validation (for example, written
/// directly to Postgres bypassing the server, carrying SVG/URL/lock emoji, an
/// unknown field, or an icon name outside the allowlist) is treated as absent
/// (`None`) on every read path (channel list, browse, PATCH response, and audit
/// `old` value) rather than leaking out or failing the read (ADR-0225 invariant
/// 1 & 5, #6575).
pub fn decode_channel_icon_column(raw: Option<Value>) -> Option<ChannelIcon> {
    let value = raw?;
    match parse_channel_icon_json(&value) {
        Ok(icon) => Some(icon),
        Err(_) => {
            let total = CHANNEL_ICON_READ_REJECTED_COUNT.fetch_add(1, Ordering::Relaxed) + 1;
            // The one operator-visible signal (#6633): a structured event with a stable
            // `metric` field a log pipeline counts. Value-less on purpose — no raw icon,
            // channel id or workspace id, so the line can never leak what it dropped.
            tracing::warn!(
                target: "momo_metric",
                metric = "channel_icon_read_rejected",
                process_total = total,
                "a stored channel icon failed closed-set validation and was read as absent"
            );
            None
        }
    }
}

/// Check that `expression_id` is a live (`status = 'active'`) expression in
/// `workspace_id`, row-locking it `FOR SHARE` to serialize against a concurrent
/// hide or delete (`momo-expressions` locks `FOR UPDATE`).
///
/// Returns `Ok(Some(expression.name))` when active (used for the `channel.icon`
/// audit record), and `Ok(None)` for nonexistent ids, expressions belonging to
/// another workspace (also isolated by FORCE RLS), hidden expressions, and
/// deleted expressions — all four are indistinguishable.
pub async fn active_expression_name_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    expression_id: Uuid,
) -> Result<Option<String>, DbError> {
    let name: Option<String> = sqlx::query_scalar(
        "SELECT name \
           FROM expression \
          WHERE workspace_id = $1 \
            AND id = $2 \
            AND status = 'active' \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(expression_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(name)
}

/// Outcome of [`set_channel_icon_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelIconChange {
    /// Target is a DM, group DM, or archived channel: nothing written.
    NotEditable,
    /// Stored icon already equals the requested value (including `None == None`):
    /// nothing written, no audit row.
    Unchanged,
    /// Icon updated in `channel`.
    Changed {
        previous: Option<ChannelIcon>,
        /// True when `channel.icon` was SQL `IS NOT NULL` yet failed closed-set
        /// decoding (`previous == None`). Allows the audit detail to record
        /// that a rejected stored value was cleared/replaced without echoing it.
        previous_rejected: bool,
    },
}

/// Whether `desired` is already stored as-is on `target`.
///
/// Clearing (`desired == None`) is only unchanged when the underlying
/// `channel.icon` column is already SQL `NULL` (`!icon_column_present`). A
/// non-NULL corrupt/disallowed stored value decodes to `decoded == None`, so
/// checking `icon_column_present` ensures a clear request still rewrites the
/// column to `NULL` instead of reporting `Unchanged` (#6575).
pub(crate) fn is_channel_icon_unchanged(
    icon_column_present: bool,
    decoded: &Option<ChannelIcon>,
    desired: &Option<ChannelIcon>,
) -> bool {
    match desired {
        None => !icon_column_present,
        Some(_) => decoded == desired,
    }
}

/// Apply a validated `icon` change on a target locked by
/// [`crate::lock_channel_edit_target_in_tx`].
///
/// Eligibility (`target.iconable()`) is judged before the "already that value"
/// shortcut so DMs, group DMs, and archived channels are always refused (even
/// for `{"icon": null}`).
pub async fn set_channel_icon_in_tx(
    conn: &mut PgConnection,
    target: &ChannelEditTarget,
    desired: &Option<ChannelIcon>,
) -> Result<ChannelIconChange, DbError> {
    if !target.iconable() {
        return Ok(ChannelIconChange::NotEditable);
    }
    if is_channel_icon_unchanged(target.icon_column_present, &target.icon, desired) {
        return Ok(ChannelIconChange::Unchanged);
    }
    let json_val: Option<Value> = match desired {
        Some(icon) => Some(icon.to_json_value().map_err(|err| {
            DbError::from(sqlx::Error::Encode(
                format!("serialize channel icon: {err}").into(),
            ))
        })?),
        None => None,
    };
    sqlx::query(
        "UPDATE channel \
            SET icon = $3, updated_at = now() \
          WHERE id = $1 AND workspace_id = $2",
    )
    .bind(target.id)
    .bind(target.workspace_id)
    .bind(json_val)
    .execute(&mut *conn)
    .await?;
    Ok(ChannelIconChange::Changed {
        previous: target.icon.clone(),
        previous_rejected: target.icon_column_present && target.icon.is_none(),
    })
}

/// Structured audit payload for `channel.icon` (`momo.channel.icon.v1`).
///
/// Records `old` and `new` closed icon values plus top-level `kind` and `name`
/// (ADR-0225 I2: 누가 · 어느 채널 · 종류와 이름; `actor_member_id` and
/// `target_id` carry who and which channel). When `previous_rejected` is true
/// (a non-NULL stored column failed closed-set validation), includes
/// `"previous_rejected": true` with `"old": null` and never echoes the raw
/// rejected value (#6599, #6575 review Low).
pub fn channel_icon_audit_detail(
    previous: Option<&ChannelIcon>,
    next: Option<&ChannelIcon>,
    next_expression_name: Option<&str>,
    previous_rejected: bool,
) -> Value {
    let (kind, name): (Option<&str>, Option<String>) = match next {
        None => (None, None),
        Some(ChannelIcon::Emoji { value }) => (Some("emoji"), Some(value.clone())),
        Some(ChannelIcon::Icon { name, .. }) => (Some("icon"), Some(name.clone())),
        Some(ChannelIcon::Expression { id }) => (
            Some("expression"),
            Some(
                next_expression_name
                    .map(str::to_string)
                    .unwrap_or_else(|| id.to_string()),
            ),
        ),
    };
    let mut obj = serde_json::Map::new();
    obj.insert(
        "old".to_string(),
        serde_json::to_value(previous).unwrap_or(Value::Null),
    );
    obj.insert(
        "new".to_string(),
        serde_json::to_value(next).unwrap_or(Value::Null),
    );
    obj.insert(
        "kind".to_string(),
        serde_json::to_value(kind).unwrap_or(Value::Null),
    );
    obj.insert(
        "name".to_string(),
        serde_json::to_value(name).unwrap_or(Value::Null),
    );
    if previous_rejected {
        obj.insert("previous_rejected".to_string(), Value::Bool(true));
    }
    Value::Object(obj)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extended_pictographic_table_is_strictly_sorted_and_disjoint() {
        assert_eq!(EXTENDED_PICTOGRAPHIC_RANGES.len(), 156);
        let mut total = 0u64;
        for window in EXTENDED_PICTOGRAPHIC_RANGES.windows(2) {
            let (lo0, hi0) = window[0];
            let (lo1, _hi1) = window[1];
            assert!(lo0 <= hi0, "inverted range ({lo0:#X}, {hi0:#X})");
            assert!(
                hi0 + 1 < lo1,
                "overlapping or unmerged ranges ({lo0:#X}..={hi0:#X}) and ({lo1:#X}..)"
            );
        }
        for &(lo, hi) in EXTENDED_PICTOGRAPHIC_RANGES {
            assert!(lo <= hi);
            total += u64::from(hi - lo + 1);
            // Boundary checks: ends are inside, immediate outside neighbours are outside.
            assert!(is_extended_pictographic(char::from_u32(lo).unwrap()));
            assert!(is_extended_pictographic(char::from_u32(hi).unwrap()));
            if let Some(prev) = lo.checked_sub(1).and_then(char::from_u32) {
                assert!(!is_extended_pictographic(prev), "prev of {lo:#X}");
            }
            if let Some(next) = hi.checked_add(1).and_then(char::from_u32) {
                assert!(!is_extended_pictographic(next), "next of {hi:#X}");
            }
        }
        assert_eq!(total, 2848);
    }

    #[test]
    fn icon_name_syntax_accepts_kebab_case_and_rejects_paths_urls_and_overlong() {
        for ok in ["a", "rocket", "arrow-up-2", &"a".repeat(40)] {
            assert!(is_valid_icon_name_syntax(ok), "should accept {ok:?}");
        }
        for bad in [
            "",
            "-rocket",
            "rocket-",
            "a--b",
            "Rocket",
            "rocket_1",
            "../lock",
            "https://x",
            "<svg>",
            "#ff0000",
            &"a".repeat(41),
        ] {
            assert!(!is_valid_icon_name_syntax(bad), "should reject {bad:?}");
        }
    }

    #[test]
    fn parse_channel_icon_json_refuses_all_eight_outside_closed_set_categories() {
        let valid_uuid = Uuid::from_u128(0x0195_0000_0000_7000_8000_0000_0000_0001);

        // Positive controls: emoji and expression parse cleanly.
        assert_eq!(
            parse_channel_icon_json(&json!({"kind": "emoji", "value": "\u{1F680}"})),
            Ok(ChannelIcon::Emoji {
                value: "\u{1F680}".to_string()
            })
        );
        assert_eq!(
            parse_channel_icon_json(&json!({"kind": "expression", "id": valid_uuid.to_string()})),
            Ok(ChannelIcon::Expression { id: valid_uuid })
        );

        // 1) SVG string (both raw string and inside fields)
        assert_eq!(
            parse_channel_icon_json(&json!("<svg onload=alert(1)></svg>")),
            Err(ChannelIconInvalid::NotAnObject)
        );
        assert_eq!(
            parse_channel_icon_json(&json!({"kind": "emoji", "value": "<svg/>"})),
            Err(ChannelIconInvalid::InvalidEmoji(
                EmojiRefusal::InvalidSequence
            ))
        );
        // 2) URL shape
        assert_eq!(
            parse_channel_icon_json(&json!({"kind": "emoji", "value": "https://evil.test/a.png"})),
            Err(ChannelIconInvalid::InvalidEmoji(
                EmojiRefusal::InvalidSequence
            ))
        );
        assert_eq!(
            parse_channel_icon_json(
                &json!({"kind": "expression", "id": "https://evil.test/a.png"})
            ),
            Err(ChannelIconInvalid::InvalidExpressionId)
        );
        // 3) Arbitrary hex color (#RRGGBB)
        assert_eq!(
            parse_channel_icon_json(&json!({"kind": "icon", "name": "rocket", "tone": "#FF0000"})),
            Err(ChannelIconInvalid::InvalidTone)
        );
        // 4) Unknown kind
        assert_eq!(
            parse_channel_icon_json(&json!({"kind": "svg", "value": "<svg/>"})),
            Err(ChannelIconInvalid::UnknownKind)
        );
        // 5) Unknown key
        assert_eq!(
            parse_channel_icon_json(&json!({"kind": "emoji", "value": "\u{1F680}", "extra": true})),
            Err(ChannelIconInvalid::InvalidFields)
        );
        assert_eq!(
            parse_channel_icon_json(
                &json!({"kind": "expression", "id": valid_uuid.to_string(), "url": "https://x"})
            ),
            Err(ChannelIconInvalid::InvalidFields)
        );
        // 6) Exceeds 256 bytes
        let over_256 = "a".repeat(260);
        assert_eq!(
            parse_channel_icon_json(&json!({"kind": "emoji", "value": over_256})),
            Err(ChannelIconInvalid::TooLarge)
        );
        // 7) Letters inside emoji field
        assert_eq!(
            parse_channel_icon_json(&json!({"kind": "emoji", "value": "\u{1F680}abc"})),
            Err(ChannelIconInvalid::InvalidEmoji(
                EmojiRefusal::InvalidSequence
            ))
        );
        // 8) Icon name outside allowlist (allowlist is empty until #4260)
        assert_eq!(
            parse_channel_icon_json(&json!({"kind": "icon", "name": "rocket", "tone": "signal"})),
            Err(ChannelIconInvalid::IconNameNotAllowed)
        );
        // Lock icon name also refused
        assert_eq!(
            parse_channel_icon_json(&json!({"kind": "icon", "name": "lock", "tone": "default"})),
            Err(ChannelIconInvalid::IconNameNotAllowed)
        );
    }

    #[test]
    fn canonical_uuid_parser_rejects_non_hyphenated_and_urn_forms() {
        let u = Uuid::from_u128(0x0195_0000_0000_7000_8000_0000_0000_0001);
        assert_eq!(parse_canonical_uuid(&u.to_string()), Some(u));
        assert_eq!(parse_canonical_uuid(&u.to_string().to_uppercase()), Some(u));
        assert_eq!(parse_canonical_uuid(&u.simple().to_string()), None);
        assert_eq!(parse_canonical_uuid(&format!("urn:uuid:{u}")), None);
        assert_eq!(parse_canonical_uuid(&format!("{{{u}}}")), None);
    }

    #[test]
    fn audit_detail_carries_old_new_kind_and_name_for_set_and_clear() {
        let emoji = ChannelIcon::Emoji {
            value: "\u{1F680}".to_string(),
        };
        let expr_id = Uuid::from_u128(0x0195_0000_0000_7000_8000_0000_0000_0042);
        let expr = ChannelIcon::Expression { id: expr_id };

        let set_emoji = channel_icon_audit_detail(None, Some(&emoji), None, false);
        assert_eq!(set_emoji["old"], Value::Null);
        assert_eq!(
            set_emoji["new"],
            json!({"kind": "emoji", "value": "\u{1F680}"})
        );
        assert_eq!(set_emoji["kind"], "emoji");
        assert_eq!(set_emoji["name"], "\u{1F680}");
        assert!(set_emoji.get("previous_rejected").is_none());

        let set_expr =
            channel_icon_audit_detail(Some(&emoji), Some(&expr), Some("party_blob"), false);
        assert_eq!(
            set_expr["old"],
            json!({"kind": "emoji", "value": "\u{1F680}"})
        );
        assert_eq!(
            set_expr["new"],
            json!({"kind": "expression", "id": expr_id.to_string()})
        );
        assert_eq!(set_expr["kind"], "expression");
        assert_eq!(set_expr["name"], "party_blob");
        assert!(set_expr.get("previous_rejected").is_none());

        let cleared = channel_icon_audit_detail(Some(&expr), None, None, false);
        assert_eq!(
            cleared["old"],
            json!({"kind": "expression", "id": expr_id.to_string()})
        );
        assert_eq!(cleared["new"], Value::Null);
        assert_eq!(cleared["kind"], Value::Null);
        assert_eq!(cleared["name"], Value::Null);
        assert!(cleared.get("previous_rejected").is_none());

        // Clearing or overwriting a rejected non-NULL stored value marks
        // `previous_rejected: true` with `old: null` and never includes raw data.
        let cleared_rejected = channel_icon_audit_detail(None, None, None, true);
        assert_eq!(cleared_rejected["old"], Value::Null);
        assert_eq!(cleared_rejected["new"], Value::Null);
        assert_eq!(cleared_rejected["kind"], Value::Null);
        assert_eq!(cleared_rejected["name"], Value::Null);
        assert_eq!(cleared_rejected["previous_rejected"], Value::Bool(true));

        let replaced_rejected = channel_icon_audit_detail(None, Some(&emoji), None, true);
        assert_eq!(replaced_rejected["old"], Value::Null);
        assert_eq!(
            replaced_rejected["new"],
            json!({"kind": "emoji", "value": "\u{1F680}"})
        );
        assert_eq!(replaced_rejected["previous_rejected"], Value::Bool(true));
    }

    #[test]
    fn decode_channel_icon_column_revalidates_stored_values_with_write_rules() {
        let valid_uuid = Uuid::from_u128(0x0195_0000_0000_7000_8000_0000_0000_0001);
        let rejected_before_valid = channel_icon_read_rejected_count();

        // Positive controls: closed values accepted on write decode cleanly on read
        // without bumping the read-rejection counter.
        let positive_emojis = [
            "\u{1F680}",
            "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}",
            ALLOWED_TAG_FLAGS[0],                // England
            ALLOWED_TAG_FLAGS[1],                // Scotland
            ALLOWED_TAG_FLAGS[2],                // Wales
            "\u{1F3F4}\u{200D}\u{2620}\u{FE0F}", // pirate flag
            "\u{1F50E}",                         // neighbor below U+1F50F
            "\u{1F514}",                         // neighbor above U+1F513
            "\u{1F5DC}\u{FE0F}",                 // neighbor below U+1F5DD
            "\u{1F5DE}\u{FE0F}",                 // neighbor above U+1F5DD
            "\u{1F6E0}\u{FE0F}",                 // neighbor below U+1F6E1
            "\u{1F6E2}\u{FE0F}",                 // neighbor above U+1F6E1
        ];
        for emoji in positive_emojis {
            assert_eq!(
                decode_channel_icon_column(Some(json!({"kind": "emoji", "value": emoji}))),
                Some(ChannelIcon::Emoji {
                    value: emoji.to_string()
                }),
                "positive control must decode cleanly ({})",
                emoji.escape_unicode()
            );
        }
        assert_eq!(
            decode_channel_icon_column(Some(
                json!({"kind": "expression", "id": valid_uuid.to_string()})
            )),
            Some(ChannelIcon::Expression { id: valid_uuid })
        );
        assert_eq!(decode_channel_icon_column(None), None);
        assert_eq!(
            channel_icon_read_rejected_count(),
            rejected_before_valid,
            "valid stored icons and NULL must not increment the read-rejection counter"
        );

        // Negative controls: every value outside the closed rule — including
        // values newly refused by #6599 (key, old key, shield + VS16/ZWJ,
        // non-RGI tag flags, uppercase/space/punctuation tags) — must decode as
        // None and increment the value-less read-rejection counter.
        let disallowed = [
            (
                "svg in emoji",
                json!({"kind": "emoji", "value": "<svg onload=alert(1)/>"}),
            ),
            ("lock emoji", json!({"kind": "emoji", "value": "\u{1F512}"})),
            (
                "lock emoji VS16",
                json!({"kind": "emoji", "value": "\u{1F512}\u{FE0F}"}),
            ),
            ("key emoji", json!({"kind": "emoji", "value": "\u{1F511}"})),
            (
                "key emoji VS16",
                json!({"kind": "emoji", "value": "\u{1F511}\u{FE0F}"}),
            ),
            (
                "old key emoji",
                json!({"kind": "emoji", "value": "\u{1F5DD}"}),
            ),
            (
                "old key emoji VS16",
                json!({"kind": "emoji", "value": "\u{1F5DD}\u{FE0F}"}),
            ),
            (
                "shield emoji",
                json!({"kind": "emoji", "value": "\u{1F6E1}"}),
            ),
            (
                "shield emoji VS16",
                json!({"kind": "emoji", "value": "\u{1F6E1}\u{FE0F}"}),
            ),
            (
                "ZWJ-smuggled key",
                json!({"kind": "emoji", "value": "\u{1F680}\u{200D}\u{1F511}"}),
            ),
            (
                "ZWJ-smuggled old key",
                json!({"kind": "emoji", "value": "\u{1F680}\u{200D}\u{1F5DD}\u{FE0F}"}),
            ),
            (
                "ZWJ-smuggled shield",
                json!({"kind": "emoji", "value": "\u{1F680}\u{200D}\u{1F6E1}\u{FE0F}"}),
            ),
            (
                "non-RGI tag flag uscali",
                json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0075}\u{E0073}\u{E0063}\u{E0061}\u{E006C}\u{E0069}\u{E007F}"}),
            ),
            (
                "non-RGI tag flag ustx",
                json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0075}\u{E0073}\u{E0074}\u{E0078}\u{E007F}"}),
            ),
            (
                "uppercase tag flag GBENG",
                json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0047}\u{E0042}\u{E0045}\u{E004E}\u{E0047}\u{E007F}"}),
            ),
            (
                "space tag flag gb eng",
                json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0020}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"}),
            ),
            (
                "punctuation tag flag gb!en",
                json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0021}\u{E0065}\u{E006E}\u{E007F}"}),
            ),
            (
                "url in emoji",
                json!({"kind": "emoji", "value": "https://evil.test/a.png"}),
            ),
            (
                "extra key on emoji",
                json!({"kind": "emoji", "value": "\u{1F680}", "extra": true}),
            ),
            (
                "over 256B emoji",
                json!({"kind": "emoji", "value": "a".repeat(260)}),
            ),
            (
                "icon outside allowlist",
                json!({"kind": "icon", "name": "rocket", "tone": "signal"}),
            ),
            (
                "lock icon name",
                json!({"kind": "icon", "name": "lock", "tone": "default"}),
            ),
            (
                "path icon name",
                json!({"kind": "icon", "name": "../lock", "tone": "default"}),
            ),
            (
                "non-hyphenated uuid",
                json!({"kind": "expression", "id": valid_uuid.simple().to_string()}),
            ),
            (
                "malformed expr id",
                json!({"kind": "expression", "id": "not-a-uuid"}),
            ),
            ("unknown kind", json!({"kind": "svg", "value": "<svg/>"})),
        ];
        let rejected_before = channel_icon_read_rejected_count();
        for (label, raw) in &disallowed {
            assert_eq!(
                decode_channel_icon_column(Some(raw.clone())),
                None,
                "decode_channel_icon_column must treat disallowed stored value as None ({label})"
            );
        }
        assert_eq!(
            channel_icon_read_rejected_count(),
            rejected_before + disallowed.len() as u64,
            "each disallowed stored value decoded as None must increment the read-rejection counter by 1"
        );
    }

    #[test]
    fn malformed_stored_icon_is_not_unchanged_when_clearing() {
        let emoji = Some(ChannelIcon::Emoji {
            value: "\u{1F680}".to_string(),
        });
        let fire = Some(ChannelIcon::Emoji {
            value: "\u{1F525}".to_string(),
        });

        // True SQL NULL cleared with null -> unchanged (0 writes, 0 audits).
        assert!(is_channel_icon_unchanged(false, &None, &None));
        // Non-NULL corrupt/disallowed row (`icon_column_present = true`, `decoded = None`)
        // cleared with null -> MUST write NULL (not unchanged).
        assert!(!is_channel_icon_unchanged(true, &None, &None));
        // Non-NULL corrupt row overwritten with a valid icon -> must write.
        assert!(!is_channel_icon_unchanged(true, &None, &emoji));
        // Valid stored icon controls.
        assert!(is_channel_icon_unchanged(true, &emoji, &emoji));
        assert!(!is_channel_icon_unchanged(true, &emoji, &fire));
        assert!(!is_channel_icon_unchanged(true, &emoji, &None));
    }

    #[test]
    fn parse_channel_icon_json_enforces_256_byte_cap_independently_at_boundary() {
        // 1) Valid 4-byte emoji + extra key `p`: isolates the 256-byte cap from the
        //    32-byte emoji cap. At 256 bytes the size check passes and falls through
        //    to `InvalidFields`; at 257 bytes only the 256-byte cap fires (`TooLarge`).
        let base_emoji = json!({"kind": "emoji", "value": "\u{1F680}", "p": ""});
        let base_emoji_len = serde_json::to_vec(&base_emoji).unwrap().len();
        let at_256_ascii = json!({
            "kind": "emoji",
            "value": "\u{1F680}",
            "p": "x".repeat(CHANNEL_ICON_MAX_BYTES - base_emoji_len),
        });
        assert_eq!(
            serde_json::to_vec(&at_256_ascii).unwrap().len(),
            CHANNEL_ICON_MAX_BYTES
        );
        assert_eq!(
            parse_channel_icon_json(&at_256_ascii),
            Err(ChannelIconInvalid::InvalidFields),
            "256-byte JSON must clear the 256-byte cap before hitting field validation"
        );

        let at_257_ascii = json!({
            "kind": "emoji",
            "value": "\u{1F680}",
            "p": "x".repeat(CHANNEL_ICON_MAX_BYTES - base_emoji_len + 1),
        });
        assert_eq!(
            serde_json::to_vec(&at_257_ascii).unwrap().len(),
            CHANNEL_ICON_MAX_BYTES + 1
        );
        assert_eq!(
            parse_channel_icon_json(&at_257_ascii),
            Err(ChannelIconInvalid::TooLarge),
            "257-byte JSON with valid emoji value must fail specifically on TooLarge"
        );

        // 2) Multibyte UTF-8 padding (< 256 chars, > 256 bytes): proves the server
        //    measures UTF-8 bytes rather than character count.
        let need_bytes = CHANNEL_ICON_MAX_BYTES - base_emoji_len;
        let hangul_count = need_bytes / 3;
        let rem = need_bytes % 3;
        let pad_256 = format!("{}{}", "\u{AC00}".repeat(hangul_count), "x".repeat(rem));
        let pad_257 = format!("{pad_256}x");
        assert!(
            pad_257.chars().count() < 120,
            "control: character count stays well below 256"
        );
        let at_256_utf8 = json!({"kind": "emoji", "value": "\u{1F680}", "p": pad_256});
        let at_257_utf8 = json!({"kind": "emoji", "value": "\u{1F680}", "p": pad_257});
        assert_eq!(
            serde_json::to_vec(&at_256_utf8).unwrap().len(),
            CHANNEL_ICON_MAX_BYTES
        );
        assert_eq!(
            serde_json::to_vec(&at_257_utf8).unwrap().len(),
            CHANNEL_ICON_MAX_BYTES + 1
        );
        assert_eq!(
            parse_channel_icon_json(&at_256_utf8),
            Err(ChannelIconInvalid::InvalidFields)
        );
        assert_eq!(
            parse_channel_icon_json(&at_257_utf8),
            Err(ChannelIconInvalid::TooLarge)
        );

        // 3) Valid kind + valid exact key set (`expression.id`), 256 vs 257 bytes:
        //    at 256 bytes passes size check and reaches `InvalidExpressionId`; at
        //    257 bytes stops at `TooLarge`.
        let base_expr = json!({"kind": "expression", "id": ""});
        let base_expr_len = serde_json::to_vec(&base_expr).unwrap().len();
        let expr_256 = json!({
            "kind": "expression",
            "id": "a".repeat(CHANNEL_ICON_MAX_BYTES - base_expr_len),
        });
        let expr_257 = json!({
            "kind": "expression",
            "id": "a".repeat(CHANNEL_ICON_MAX_BYTES - base_expr_len + 1),
        });
        assert_eq!(
            serde_json::to_vec(&expr_256).unwrap().len(),
            CHANNEL_ICON_MAX_BYTES
        );
        assert_eq!(
            serde_json::to_vec(&expr_257).unwrap().len(),
            CHANNEL_ICON_MAX_BYTES + 1
        );
        assert_eq!(
            parse_channel_icon_json(&expr_256),
            Err(ChannelIconInvalid::InvalidExpressionId)
        );
        assert_eq!(
            parse_channel_icon_json(&expr_257),
            Err(ChannelIconInvalid::TooLarge)
        );
    }

    #[test]
    fn channel_visible_icon_sql_guards_uuid_cast_inside_nested_case() {
        assert!(
            !CHANNEL_VISIBLE_ICON_SQL.contains("AND EXISTS"),
            "CHANNEL_VISIBLE_ICON_SQL must not rely on AND short-circuiting before ::uuid cast"
        );
        assert!(
            CHANNEL_VISIBLE_ICON_SQL.contains("THEN CASE WHEN EXISTS"),
            "EXISTS subquery must sit inside a nested CASE THEN branch after regex validation"
        );
        assert!(
            CHANNEL_VISIBLE_ICON_SQL.contains("THEN (c.icon->>'id')::uuid"),
            "the ::uuid cast itself must sit inside a guarded CASE THEN branch"
        );
    }
}
