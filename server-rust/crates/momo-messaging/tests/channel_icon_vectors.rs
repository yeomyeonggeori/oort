//! ADR-0225 증보 2026-11-30 I1 (#6548) — shared channel icon vectors,
//! lock-emoji reject list, curated icon name allowlist, and theme color roles.
//!
//! Reads `docs/api/channel-icon.vectors.json` (ASCII only) so the Rust server
//! and the shared core mirror (`마14`) evaluate the exact same table and cannot
//! drift apart.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `the_vectors_file_is_ascii_and_matches_server_constants` | ASCII-only file, limits, 6 tones, allowlist parity, lock-emoji reject list parity, 0 lock/shield/key names in allowlist | any limit, tone, lock entry, or allowlist entry drifts or a lock/shield/key name enters the allowlist |
//! | `every_emoji_vector_gives_the_tables_answer` | all 83 accepted/refused emoji vectors match exact verdict and `parse_channel_icon_json` | any check (empty, 32B limit, lock check, RI pair, tag flag, ZWJ, VS16, skin tone, keycap, letters/digits) is removed or widened |
//! | `every_catalog_emoji_matches_the_closed_rule` | every non-keycap, <=32B, non-lock emoji in `packages/momo-core/src/features/emoji/emojiCatalog.json` (2,200+ entries including Emoji 18.0) is accepted, and every keycap / >32B / lock entry is refused with the exact refusal | the `Extended_Pictographic` table drops a real emoji or admits a keycap / lock / >32B sequence |

use momo_messaging::{
    judge_channel_icon_emoji, parse_channel_icon_json, ChannelIcon, ChannelIconInvalid,
    EmojiRefusal, ALLOWED_TAG_FLAGS, CHANNEL_ICON_EMOJI_MAX_BYTES, CHANNEL_ICON_MAX_BYTES,
    CHANNEL_ICON_NAME_ALLOWLIST, CHANNEL_ICON_NAME_MAX_CHARS, CHANNEL_ICON_TONES,
    CHANNEL_ICON_UNICODE_VERSION, LOCK_EMOJI_CODEPOINTS, LOCK_EMOJI_REJECT_LIST,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const VECTORS: &str = include_str!("../../../../docs/api/channel-icon.vectors.json");
const EMOJI_CATALOG: &str =
    include_str!("../../../../packages/momo-core/src/features/emoji/emojiCatalog.json");

/// SHA-256 of `docs/api/channel-icon.vectors.json` — pinned identically by
/// `packages/momo-core/src/features/channels/icon.test.ts` so server and core
/// tables cannot drift apart.
const VECTORS_SHA256: &str = "1c99c63233c16bf78dfc4adc147781e0760ff469b710a550f5672ad19b30a0bf";

fn sha256_hex(raw: &[u8]) -> String {
    let digest = Sha256::digest(raw);
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn doc() -> Value {
    serde_json::from_str(VECTORS).expect("channel-icon vectors JSON parse")
}

fn cases(doc: &Value) -> Vec<Value> {
    doc["emojiCases"]
        .as_array()
        .expect("emojiCases array")
        .clone()
}

fn text<'a>(obj: &'a Value, key: &str) -> &'a str {
    obj[key]
        .as_str()
        .unwrap_or_else(|| panic!("string field {key} in {obj}"))
}

fn label(case: &Value) -> String {
    format!(
        "{} ({})",
        text(case, "note"),
        text(case, "input").escape_unicode()
    )
}

fn verdict(raw: &str) -> Result<(), &'static str> {
    judge_channel_icon_emoji(raw).map_err(EmojiRefusal::vector_label)
}

#[test]
fn the_vectors_file_is_ascii_and_matches_server_constants() {
    assert!(
        VECTORS.is_ascii(),
        "docs/api/channel-icon.vectors.json must stay ASCII; write non-ASCII code points as \\u escapes"
    );
    assert_eq!(
        sha256_hex(VECTORS.as_bytes()),
        VECTORS_SHA256,
        "docs/api/channel-icon.vectors.json SHA-256 drifted from core pin"
    );
    let doc = doc();
    assert_eq!(
        doc["maxValueBytes"].as_u64(),
        Some(CHANNEL_ICON_MAX_BYTES as u64)
    );
    assert_eq!(
        doc["maxEmojiBytes"].as_u64(),
        Some(CHANNEL_ICON_EMOJI_MAX_BYTES as u64)
    );
    assert_eq!(
        doc["maxIconNameChars"].as_u64(),
        Some(CHANNEL_ICON_NAME_MAX_CHARS as u64)
    );

    let vec_tones: Vec<&str> = doc["iconTones"]
        .as_array()
        .expect("iconTones")
        .iter()
        .map(|v| v.as_str().expect("tone string"))
        .collect();
    assert_eq!(vec_tones.as_slice(), CHANNEL_ICON_TONES);
    assert_eq!(vec_tones.len(), 6);

    let vec_allowlist: Vec<&str> = doc["iconNameAllowlist"]
        .as_array()
        .expect("iconNameAllowlist")
        .iter()
        .map(|v| v.as_str().expect("icon name string"))
        .collect();
    assert_eq!(
        vec_allowlist.as_slice(),
        CHANNEL_ICON_NAME_ALLOWLIST,
        "server allowlist and shared vectors file must stay identical"
    );

    // ADR-0225 I1 & Acceptance #4: zero lock/shield/key-family names in allowlist.
    let forbidden_families: Vec<&str> = doc["forbiddenIconNameFamilies"]
        .as_array()
        .expect("forbiddenIconNameFamilies")
        .iter()
        .map(|v| v.as_str().expect("family string"))
        .collect();
    assert!(!forbidden_families.is_empty());
    for name in CHANNEL_ICON_NAME_ALLOWLIST
        .iter()
        .chain(vec_allowlist.iter())
    {
        let lowered = name.to_ascii_lowercase();
        for family in &forbidden_families {
            assert!(
                !lowered.contains(family),
                "forbidden lock-imitating family `{family}` found in icon allowlist entry `{name}`"
            );
        }
    }

    // Lookalike emoji reject list parity (7 base lock/key/shield emojis + 7 VS16 variants = 14).
    let vec_locks: Vec<&str> = doc["lockEmojiRejectList"]
        .as_array()
        .expect("lockEmojiRejectList")
        .iter()
        .map(|v| v.as_str().expect("lock emoji string"))
        .collect();
    assert_eq!(vec_locks.len(), 14);
    assert_eq!(vec_locks.as_slice(), LOCK_EMOJI_REJECT_LIST);

    let vec_lock_cps: Vec<String> = doc["lockEmojiCodePoints"]
        .as_array()
        .expect("lockEmojiCodePoints")
        .iter()
        .map(|v| v.as_str().expect("cp").to_string())
        .collect();
    let expected_cps: Vec<String> = LOCK_EMOJI_CODEPOINTS
        .iter()
        .map(|c| format!("U+{:04X}", u32::from(*c)))
        .collect();
    assert_eq!(vec_lock_cps.len(), 7);
    assert_eq!(vec_lock_cps, expected_cps);

    // Closed 3-item allowed tag-flag parity (England, Scotland, Wales).
    let vec_tag_flags: Vec<&str> = doc["allowedTagFlags"]
        .as_array()
        .expect("allowedTagFlags")
        .iter()
        .map(|v| v.as_str().expect("tag flag string"))
        .collect();
    assert_eq!(vec_tag_flags.len(), 3);
    assert_eq!(vec_tag_flags.as_slice(), ALLOWED_TAG_FLAGS);

    // Unicode version sanity check.
    let mut parts = doc["unicodeVersionOfExpectedValues"]
        .as_str()
        .expect("unicodeVersionOfExpectedValues")
        .split('.')
        .map(|p| p.parse::<u64>().expect("version part"));
    let expected_ver = (
        parts.next().unwrap(),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    );
    assert!(
        CHANNEL_ICON_UNICODE_VERSION >= expected_ver,
        "server Extended_Pictographic table {CHANNEL_ICON_UNICODE_VERSION:?} older than vectors {expected_ver:?}"
    );
}

#[test]
fn every_emoji_vector_gives_the_tables_answer() {
    let doc = doc();
    let cases = cases(&doc);
    assert_eq!(cases.len(), 107);

    // Uniqueness of vector inputs and group consistency.
    let mut seen: Vec<&str> = cases.iter().map(|c| text(c, "input")).collect();
    seen.sort_unstable();
    seen.dedup();
    assert_eq!(seen.len(), cases.len(), "no two vectors share an input");

    let mut accepted = 0usize;
    let mut refused = 0usize;
    for case in &cases {
        let input = text(case, "input");
        let expected = text(case, "verdict");
        let group = text(case, "group");
        match group {
            "accepted" => {
                assert_eq!(expected, "ok", "{}", label(case));
                assert_eq!(verdict(input), Ok(()), "{}", label(case));
                assert_eq!(
                    parse_channel_icon_json(&json!({"kind": "emoji", "value": input})),
                    Ok(ChannelIcon::Emoji {
                        value: input.to_string(),
                    }),
                    "{}",
                    label(case)
                );
                accepted += 1;
            }
            "refused" => {
                assert_ne!(expected, "ok", "{}", label(case));
                assert_eq!(verdict(input), Err(expected), "{}", label(case));
                let err = parse_channel_icon_json(&json!({"kind": "emoji", "value": input}))
                    .expect_err(&format!("must refuse {}", label(case)));
                assert!(
                    matches!(err, ChannelIconInvalid::InvalidEmoji(_)),
                    "expected InvalidEmoji for {}, got {err:?}",
                    label(case)
                );
                refused += 1;
            }
            other => panic!("unknown group `{other}`"),
        }
    }
    assert_eq!((accepted, refused), (33, 74));

    // Every refusal reason is pinned by at least one vector row.
    for reason in [
        EmojiRefusal::Empty,
        EmojiRefusal::TooLong,
        EmojiRefusal::LockEmoji,
        EmojiRefusal::InvalidSequence,
    ] {
        assert!(
            cases
                .iter()
                .any(|c| text(c, "verdict") == reason.vector_label()),
            "missing vector for refusal {reason:?}"
        );
    }

    // Every entry in lockEmojiRejectList is also directly verified as LockEmoji,
    // and every entry in ALLOWED_TAG_FLAGS is verified as accepted.
    for lock in LOCK_EMOJI_REJECT_LIST {
        assert_eq!(
            judge_channel_icon_emoji(lock),
            Err(EmojiRefusal::LockEmoji),
            "lock reject list entry {} must fail as LockEmoji",
            lock.escape_unicode()
        );
    }
    for flag in ALLOWED_TAG_FLAGS {
        assert_eq!(
            judge_channel_icon_emoji(flag),
            Ok(()),
            "allowed tag flag {} must be accepted",
            flag.escape_unicode()
        );
    }
}

#[test]
fn every_catalog_emoji_matches_the_closed_rule() {
    let catalog: Value = serde_json::from_str(EMOJI_CATALOG).expect("emojiCatalog.json parse");
    let metadata = catalog["metadata"]
        .as_object()
        .expect("emojiCatalog metadata object");
    assert!(
        metadata.len() > 2000,
        "expected full emoji catalog, got {}",
        metadata.len()
    );

    let mut accepted = 0usize;
    let mut refused_too_long = 0usize;
    let mut refused_keycap = 0usize;
    let mut refused_lock = 0usize;

    for emoji in metadata.keys() {
        let is_too_long = emoji.len() > CHANNEL_ICON_EMOJI_MAX_BYTES;
        let is_keycap = emoji.contains('\u{20E3}');
        let is_lock = emoji.chars().any(|c| LOCK_EMOJI_CODEPOINTS.contains(&c));

        match judge_channel_icon_emoji(emoji) {
            Ok(()) => {
                assert!(
                    !is_too_long && !is_keycap && !is_lock,
                    "should not have accepted {}",
                    emoji.escape_unicode()
                );
                accepted += 1;
            }
            Err(EmojiRefusal::TooLong) => {
                assert!(
                    is_too_long,
                    "unexpected TooLong for {}",
                    emoji.escape_unicode()
                );
                refused_too_long += 1;
            }
            Err(EmojiRefusal::LockEmoji) => {
                assert!(
                    is_lock,
                    "unexpected LockEmoji for {}",
                    emoji.escape_unicode()
                );
                refused_lock += 1;
            }
            Err(EmojiRefusal::InvalidSequence) => {
                assert!(
                    is_keycap,
                    "unexpected InvalidSequence for non-keycap catalog emoji {}",
                    emoji.escape_unicode()
                );
                refused_keycap += 1;
            }
            Err(other) => {
                panic!(
                    "unexpected refusal {other:?} for catalog emoji {}",
                    emoji.escape_unicode()
                );
            }
        }
    }

    assert!(
        accepted > 2000,
        "expected >2000 accepted catalog emojis, got {accepted}"
    );
    assert_eq!(refused_keycap, 12, "all 12 keycaps must be refused");
    assert_eq!(
        refused_lock, 7,
        "all 7 lock/key/shield emojis in catalog must be refused"
    );
    assert!(
        refused_too_long > 0,
        "expected 35-byte multi-skin-tone kiss sequences to hit the 32-byte cap"
    );
    for flag in ALLOWED_TAG_FLAGS {
        assert!(
            metadata.contains_key(*flag),
            "allowed tag flag {} must exist in emojiCatalog.json",
            flag.escape_unicode()
        );
    }
}
