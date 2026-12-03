use std::collections::HashSet;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::cutout::Outcome;
use crate::Error;

pub const QUOTA: i64 = 1000;
/// Live direct drafts one person may hold (ADR-0218 D2).
pub const LIVE_DRAFTS: i64 = 4;
/// Why a link import ended without a picture (ADR-0218 appendix C). The closed set a
/// `url`-origin draft may carry; `video_processing_unavailable` is shared with uploads
/// and `video_conversion_failed` stays unused while D4 is on hold.
pub const SOURCE_CODES: [&str; 6] = [
    "source_blocked",
    "source_unavailable",
    "source_too_large",
    "source_unsupported",
    "source_timeout",
    "source_invalid_media",
];

/// ADR-0218 G3.8: why a **generated or assembled** picture is missing, in the table's order. The
/// `expression_draft.code` CHECK (migration 161), `Draft.code` of the contract and the neutral
/// sentences of the failure card (`packages/momo-core/.../expression-failure-copy.json`) are
/// the same six words; a test pins each against this list. `assembly_params_invalid` is a call
/// error with no card, so it is not here.
pub const FAILURE_CODES: [&str; 6] = [
    "generation_failed",
    "assembly_source_invalid",
    "assembly_source_too_large",
    "assembly_output_too_large",
    "assembly_timeout",
    "assembly_busy",
];
/// A link an agent put on an `expression.create` card, not fetched yet (#5899, ADR-0170 증보
/// 2026-11-14's invariant): the server makes no request to an address an agent chose until a person
/// approves that candidate. Until then the candidate is `manual_upload_required` with this code and
/// no picture. A candidate's code only: a person's own import never carries it.
pub const LINK_AWAITING_APPROVAL: &str = "source_awaiting_approval";
pub const INPUT_BYTES: usize = 5 * 1024 * 1024;
pub const REQUEST_BYTES: usize = 6 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Metadata {
    pub name: String,
    pub display_name: String,
    pub tags: Vec<String>,
    // deserialize_with deliberately requires the nullable field to be present.
    #[serde(deserialize_with = "nullable_id")]
    pub subject_member_id: Option<Uuid>,
}

fn nullable_id<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Uuid>, D::Error> {
    let value = Option::<String>::deserialize(d)?;
    value
        .map(|s| {
            let id = Uuid::parse_str(&s).map_err(serde::de::Error::custom)?;
            if s != id.to_string() {
                return Err(serde::de::Error::custom("canonical UUID required"));
            }
            Ok(id)
        })
        .transpose()
}

pub fn standard_names() -> &'static HashSet<String> {
    static NAMES: OnceLock<HashSet<String>> = OnceLock::new();
    NAMES.get_or_init(|| {
        // Same committed emojibase + iamcal canonical source as the picker (#4322).
        let catalog: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/momo-core/src/features/emoji/emojiCatalog.json"
        ))
        .expect("committed emoji catalog");
        catalog["items"]
            .as_array()
            .expect("emoji catalog rows")
            .iter()
            .flat_map(|row| row[2].as_array().into_iter().flatten())
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect()
    })
}

pub fn plain(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.chars().count() <= max
        && !s
            .chars()
            .any(|c| c <= '\u{1f}' || c == '\u{7f}' || "@<>[]`\\".contains(c))
}

pub fn valid_tags(tags: &[String]) -> bool {
    tags.len() <= 8
        && tags.iter().all(|tag| plain(tag, 16))
        && tags.iter().collect::<HashSet<_>>().len() == tags.len()
}

impl Metadata {
    pub fn validate(&self) -> Result<(), Error> {
        if !(2..=30).contains(&self.name.len())
            || !self
                .name
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
            || !plain(&self.display_name, 40)
            || !valid_tags(&self.tags)
        {
            return Err(Error::Invalid);
        }
        if standard_names().contains(&self.name) {
            return Err(Error::NameReserved);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Choice {
    pub draft_id: Uuid,
    pub revision: String,
    pub sha256: String,
    /// ADR-0218 §10 J3: the kind the person chose. Absent — an older client, or an approval card
    /// nobody chose on — means the server applies [`Kind::recommended`] to the stored large picture
    /// at the moment it registers. A present `null` is not "absent": it is refused like any other
    /// value outside the closed list, as the contract (`enum`) says.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub kind: Option<Kind>,
}

/// The decision's `expressionChoice` for a link candidate nobody has fetched yet (#5899): the
/// candidate and the revision the person was shown, and no hash, because there is no picture to pin
/// until the approval fetches the link. That approval fetches it once and registers what came.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkChoice {
    pub draft_id: Uuid,
    pub revision: String,
    /// As [`Choice::kind`].
    #[serde(default, deserialize_with = "present")]
    pub kind: Option<Kind>,
}

/// What a registration is for in the pickers (ADR-0218 §10 J1): `emoji` is the small team emoji that
/// goes between words and into reactions, `sticker` the large emoticon that is sent on its own (a
/// moving one is shown on the GIF tab). A **classification**, not a limit: message and reaction
/// sizes (D1) do not read it, and no permission or add-policy decision does either.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Emoji,
    Sticker,
}

/// The longest edge, in pixels, of a still picture that still counts as small (§10 J4). The large
/// picture is never enlarged (D3), so a picture at or under this is already the size of `small`.
pub const EMOJI_MAX_EDGE: u32 = 128;

impl Kind {
    /// The value every row without a kind of its own has: migration 171's column default. The wire
    /// reads a missing `kind` the same way (core `expressionKindOf`).
    pub const LEGACY: Kind = Kind::Sticker;

    pub const fn as_str(self) -> &'static str {
        match self {
            Kind::Emoji => "emoji",
            Kind::Sticker => "sticker",
        }
    }

    /// §10 J4: a picture that moves, or whose longest edge is over [`EMOJI_MAX_EDGE`], is a sticker;
    /// a still one at or under it is an emoji. Core `recommendExpressionKind` is the same rule, and
    /// `docs/api/expression-kind.vectors.json` is what both are tested against.
    pub fn recommended(width: u32, height: u32, frame_count: u32) -> Kind {
        if frame_count > 1 || width.max(height) > EMOJI_MAX_EDGE {
            Kind::Sticker
        } else {
            Kind::Emoji
        }
    }

    /// [`Kind::recommended`] for the stored large picture.
    pub fn recommended_for(large: &ImageInfo) -> Kind {
        Kind::recommended(large.width, large.height, large.frame_count)
    }
}

pub fn version(s: &str) -> Result<i64, Error> {
    if s.is_empty() || (s.len() > 1 && s.starts_with('0')) || !s.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(Error::Invalid);
    }
    s.parse().map_err(|_| Error::Invalid)
}
pub fn hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Patch {
    #[serde(default, deserialize_with = "present")]
    pub display_name: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub tags: Option<Vec<String>>,
}
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}
impl Patch {
    pub fn validate(&self) -> Result<(), Error> {
        if (self.display_name.is_none() && self.tags.is_none())
            || self.display_name.as_ref().is_some_and(|s| !plain(s, 40))
            || self.tags.as_ref().is_some_and(|t| !valid_tags(t))
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Report {
    pub reason: String,
    #[serde(default, deserialize_with = "present")]
    pub detail: Option<String>,
}
impl Report {
    pub fn validate(&self) -> Result<(), Error> {
        if !["copyright", "face", "other"].contains(&self.reason.as_str())
            || self
                .detail
                .as_ref()
                .is_some_and(|s| s.chars().count() > 500)
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImageInfo {
    pub mime: String,
    pub sha256: String,
    pub bytes: usize,
    pub width: u32,
    pub height: u32,
    pub frame_count: u32,
    pub duration_ms: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Origin {
    pub kind: String,
    pub source_url: Option<String>,
    pub prompt: Option<String>,
}
impl Origin {
    /// A link import. `source_url` is the storable form (host/path only), never the
    /// URL that was fetched; [`valid_source_url`] is re-proved where it is stored.
    pub fn url(source_url: impl Into<String>) -> Self {
        Self {
            kind: "url".into(),
            source_url: Some(source_url.into()),
            prompt: None,
        }
    }
    pub fn upload() -> Self {
        Self {
            kind: "upload".into(),
            source_url: None,
            prompt: None,
        }
    }
    pub fn attachment() -> Self {
        Self {
            kind: "attachment".into(),
            ..Self::upload()
        }
    }
    /// A picture the team's image model drew from a member's photo (ADR-0218 §8 H9): `generated`,
    /// with the one sentence this server wrote for what was made. `cutout` is what the cut-out step
    /// reported for the picture and belongs to the cut-out branch alone: a picture the step left
    /// exactly as the model drew it ([`Outcome::Untouched`]) does not get the sentence that says its
    /// background was erased (H9.7, #5133). `None` for a pair that is not one: a branch the route
    /// does not have, a cut-out with no outcome, a caricature with one. The caller must say what
    /// happened; there is no default sentence to fall back on.
    pub fn photo(branch: &str, cutout: Option<Outcome>) -> Option<Self> {
        let key = match (branch, cutout) {
            // Matched on the outcome itself: a fourth outcome is a compile error here, not a
            // picture that quietly carries a sentence that is not true of it.
            ("cutout", Some(outcome)) => match outcome {
                Outcome::Untouched => "cutout_unchanged",
                Outcome::Erased | Outcome::Model => "cutout",
            },
            ("caricature", None) => "caricature",
            _ => return None,
        };
        let (_, sentence) = PHOTO_PROMPTS.iter().find(|(name, _)| *name == key)?;
        Some(Self {
            kind: "generated".into(),
            source_url: None,
            prompt: Some((*sentence).into()),
        })
    }
}

/// The sentences a picture drawn by the team's image model carries as its `prompt` (ADR-0218 §8
/// H9.7, #5133). They are written here: no member, agent or provider writes a word of them, which
/// is why the direct API may accept a `generated` origin that carries exactly one of them and no
/// other, and why the list of a member's photo drafts selects by them.
///
/// The first column is the key [`Origin::photo`] resolves `(branch, outcome)` to: the two branches'
/// names, and `cutout_unchanged` for the cut-out branch whose picture the cut-out step left as the
/// model drew it. A cut-out the model drew transparent (`Model`) or the server erased (`Erased`) has
/// no background left, and says so; one that could not be erased does not say it.
///
/// Append, never reword or reorder: a stored draft holds its sentence verbatim and is never
/// rewritten, so the earlier sentences must stay accepted for as long as such drafts exist, and the
/// tests index them by position.
pub const PHOTO_PROMPTS: [(&str, &str); 3] = [
    ("cutout", "사진에서 피사체만 남기고 배경을 지운 그림"),
    ("caricature", "사진을 바탕으로 새로 그린 캐리커처"),
    (
        "cutout_unchanged",
        "사진에서 피사체를 살려 그렸지만 배경은 지우지 못한 그림",
    ),
];

/// `Origin.sourceUrl` (contracts.schema.json) with the schema's slack removed:
/// `https://host[:port][/path]`, ASCII only, host in lowercase `[a-z0-9.-]` or a
/// bracketed lowercase-hex IPv6 literal, port 1..=65535, no userinfo, query,
/// fragment, whitespace, control character or backslash (ADR-0218 D5: a link's
/// credentials and query never reach storage, a card or a log).
pub fn valid_source_url(link: &str) -> bool {
    if !(8..=2048).contains(&link.len()) || !link.is_ascii() {
        return false;
    }
    let Some(rest) = link.strip_prefix("https://") else {
        return false;
    };
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    if !path
        .bytes()
        .all(|b| b > b' ' && b != 0x7f && !matches!(b, b'?' | b'#' | b'\\'))
    {
        return false;
    }
    let (host_ok, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let Some((inside, tail)) = bracketed.split_once(']') else {
            return false;
        };
        let port = match tail {
            "" => None,
            _ => match tail.strip_prefix(':') {
                Some(port) => Some(port),
                None => return false,
            },
        };
        (
            !inside.is_empty()
                && inside
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b':'),
            port,
        )
    } else {
        let (host, port) = match authority.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        };
        (
            !host.is_empty()
                && host.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-'
                }),
            port,
        )
    };
    host_ok
        && port.is_none_or(|port| {
            (1..=5).contains(&port.len())
                && port.bytes().all(|b| b.is_ascii_digit())
                && port.parse::<u16>().is_ok_and(|port| port > 0)
        })
}

/// Which `(origin, picture, reason)` combinations a direct draft may be created with.
/// No caller-supplied prompts or cards: a `generated` origin belongs to the agent
/// action, except the photo route's own (its fixed sentences, [`PHOTO_PROMPTS`]); the rest of this
/// sentence is the old rule, unchanged: a `generated` origin belongs to the agent
/// action, never to this API. A picture and a reason are mutually exclusive, and the
/// `source_*` reasons exist only for a link import.
pub fn draft_origin_ok(origin: &Origin, has_media: bool, code: Option<&str>) -> bool {
    // The one `generated` origin this API takes: the photo route's (ADR-0218 §8 H9). A picture, no
    // reason code, no link, and one of the server's own sentences, verbatim.
    if origin.kind == "generated" {
        return has_media
            && code.is_none()
            && origin.source_url.is_none()
            && PHOTO_PROMPTS
                .iter()
                .any(|(_, sentence)| origin.prompt.as_deref() == Some(*sentence));
    }
    if origin.prompt.is_some() {
        return false;
    }
    let from_link = match (origin.kind.as_str(), origin.source_url.as_deref()) {
        ("upload" | "attachment", None) => false,
        ("url", Some(link)) if valid_source_url(link) => true,
        _ => return false,
    };
    match (has_media, code) {
        (true, None) => true,
        (false, Some("video_processing_unavailable")) => true,
        (false, Some(code)) => from_link && SOURCE_CODES.contains(&code),
        (false, None) | (true, Some(_)) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_storable_source_link_is_host_and_path_only() {
        for good in [
            "https://giphy.com/gifs/example",
            "https://media.giphy.com/media/abc/giphy.gif",
            "https://example.com/",
            "https://example.com",
            "https://example.com:8443/x.png",
            "https://xn--r8jz45g.jp/%E7%8C%AB.gif",
            "https://[2606:4700::1111]/x.gif",
            "https://[2606:4700::1111]:8443/x.gif",
            "https://93.184.216.34/x.gif",
            "https://example.com/a@b.png",
        ] {
            assert!(valid_source_url(good), "{good}");
        }
        let long = format!("https://example.com/{}", "a".repeat(2048));
        for (bad, why) in [
            ("", "empty"),
            ("http://example.com/x.gif", "plain http"),
            ("ftp://example.com/x.gif", "ftp"),
            ("https://", "no host"),
            ("https:///x.gif", "empty host"),
            ("https://example.com/x.gif?token=SECRET", "query"),
            ("https://example.com?x=1", "query without a path"),
            ("https://example.com/x.gif#frag", "fragment"),
            ("https://user:pw@example.com/x.gif", "credentials"),
            ("https://user@example.com/x.gif", "userinfo"),
            ("https://example.com/a b.gif", "space"),
            ("https://example.com/a\tb.gif", "tab"),
            ("https://example.com/a\u{1}b.gif", "control"),
            ("https://example.com/a\u{7f}b.gif", "DEL"),
            ("https://example.com/a\\b.gif", "backslash"),
            ("https://Example.com/x.gif", "uppercase host"),
            ("https://exa_mple.com/x.gif", "underscore host"),
            ("https://例え.jp/x.gif", "non-ASCII host"),
            ("https://example.com/猫.gif", "non-ASCII path"),
            ("https://example.com:0/x.gif", "port 0"),
            ("https://example.com:65536/x.gif", "port out of range"),
            ("https://example.com:123456/x.gif", "six-digit port"),
            ("https://example.com:/x.gif", "empty port"),
            ("https://example.com:abc/x.gif", "port not a number"),
            ("https://[::1/x.gif", "unterminated bracket"),
            ("https://[::1]x/x.gif", "garbage after the bracket"),
            ("https://[]/x.gif", "empty bracket"),
            ("https://[::G]/x.gif", "bad hex in bracket"),
            ("https://[::1]:/x.gif", "empty port after bracket"),
            (long.as_str(), "over 2048"),
        ] {
            assert!(!valid_source_url(bad), "{why}: {bad:?}");
        }
    }

    /// ADR-0218 §10 J4: the rule and its threshold are what `docs/api/expression-kind.vectors.json`
    /// says — the file the shared core (`recommendExpressionKind`) is tested against too, so the two
    /// implementations cannot drift apart. Read at run time, not compiled in (like the sentence test
    /// below): a build that carries no `docs/` still compiles.
    #[test]
    fn the_recommendation_rule_is_the_one_the_shared_vectors_pin() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/expression-kind.vectors.json"
        );
        let vectors: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("the shared kind vectors"))
                .expect("vectors are JSON");
        assert_eq!(
            vectors["emojiMaxEdge"].as_u64(),
            Some(u64::from(EMOJI_MAX_EDGE)),
            "the threshold in the vectors and in the server"
        );
        let cases = vectors["cases"].as_array().expect("cases");
        assert!(
            cases.len() >= 8,
            "a table that is nearly empty pins nothing"
        );
        for case in cases {
            let number = |key: &str| u32::try_from(case[key].as_u64().expect(key)).expect(key);
            let got = Kind::recommended(number("width"), number("height"), number("frameCount"));
            assert_eq!(
                got.as_str(),
                case["kind"].as_str().expect("kind"),
                "{}: {case}",
                case["name"]
            );
        }
        // Each way a case can flip must have both sides in the table, or a mutation of the rule
        // could pass: a small still, a large still, a small animation, a large animation, and the
        // edge itself with the pixel past it.
        let has = |kind: &str, moving: bool, over: bool| {
            cases.iter().any(|case| {
                let edge = case["width"]
                    .as_u64()
                    .unwrap()
                    .max(case["height"].as_u64().unwrap());
                case["kind"] == kind
                    && (case["frameCount"].as_u64().unwrap() > 1) == moving
                    && (edge > u64::from(EMOJI_MAX_EDGE)) == over
            })
        };
        assert!(has("emoji", false, false), "a small still");
        assert!(has("sticker", false, true), "a large still");
        assert!(has("sticker", true, false), "a small animation");
        assert!(has("sticker", true, true), "a large animation");
        assert!(
            cases
                .iter()
                .any(|case| case["width"] == 128 && case["frameCount"] == 1)
                && cases
                    .iter()
                    .any(|case| case["width"] == 129 || case["height"] == 129),
            "the edge itself and one pixel past it"
        );
    }

    #[test]
    fn a_choice_takes_a_kind_only_from_the_closed_list() {
        let draft = "00000000-0000-4000-8000-000000000021";
        let sha = "0".repeat(64);
        let parse = |extra: &str| {
            serde_json::from_str::<Choice>(&format!(
                r#"{{"draftId":"{draft}","revision":"1","sha256":"{sha}"{extra}}}"#
            ))
        };
        assert_eq!(
            parse("").unwrap().kind,
            None,
            "an older client sends no kind"
        );
        assert_eq!(parse(r#","kind":"emoji""#).unwrap().kind, Some(Kind::Emoji));
        assert_eq!(
            parse(r#","kind":"sticker""#).unwrap().kind,
            Some(Kind::Sticker)
        );
        for bad in [
            r#","kind":"huge""#,
            r#","kind":"Emoji""#,
            r#","kind":"" "#,
            r#","kind":null"#,
            r#","kind":1"#,
            r#","kind":["emoji"]"#,
            r#","kinds":"emoji""#,
        ] {
            assert!(parse(bad).is_err(), "{bad} must be refused");
        }
        // And what is serialized never grows a `kind: null`.
        let choice = parse("").unwrap();
        assert!(serde_json::to_value(&choice).unwrap().get("kind").is_none());
    }

    fn origin(kind: &str, source_url: Option<&str>, prompt: Option<&str>) -> Origin {
        Origin {
            kind: kind.into(),
            source_url: source_url.map(str::to_owned),
            prompt: prompt.map(str::to_owned),
        }
    }

    /// The fixture server of the shared TypeScript core answers the photo route with these
    /// sentences (`PHOTO_FIXTURE_PROMPTS`); a screen built on it must say what the real server says.
    /// Read from the file, not compiled in: the release image carries no client sources.
    #[test]
    fn the_clients_fixture_server_speaks_the_same_sentences() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../packages/momo-core/src/features/expressions/fixtureData.json"
        );
        let source = std::fs::read_to_string(path).expect("the core fixture data");
        let data: serde_json::Value = serde_json::from_str(&source).expect("fixture data is JSON");
        for (branch, sentence) in PHOTO_PROMPTS {
            assert_eq!(
                data["photoPrompts"][branch].as_str(),
                Some(sentence),
                "fixtureData.json photoPrompts must carry {branch}: {sentence}"
            );
        }
    }

    /// #5133: the sentence says what was made. A cut-out the step could not erase is not written as
    /// one whose background was erased; one that was erased or drawn transparent still is. The
    /// wording is spelled out here on purpose: the first two are the sentences stored drafts already
    /// carry, byte for byte, and a change to any of the three has to be made on purpose.
    #[test]
    fn a_cut_out_that_kept_its_background_does_not_say_it_was_erased() {
        let erased = "사진에서 피사체만 남기고 배경을 지운 그림";
        let caricature = "사진을 바탕으로 새로 그린 캐리커처";
        let kept = "사진에서 피사체를 살려 그렸지만 배경은 지우지 못한 그림";
        for (branch, cutout, want, why) in [
            (
                "cutout",
                Some(Outcome::Erased),
                erased,
                "the server erased a flat background",
            ),
            (
                "cutout",
                Some(Outcome::Model),
                erased,
                "the model drew it transparent",
            ),
            (
                "cutout",
                Some(Outcome::Untouched),
                kept,
                "nothing could be erased",
            ),
            (
                "caricature",
                None,
                caricature,
                "a caricature has no background step",
            ),
        ] {
            let origin = Origin::photo(branch, cutout).unwrap_or_else(|| panic!("{why}"));
            assert_eq!(origin.kind, "generated", "{why}");
            assert_eq!(origin.source_url, None, "{why}");
            assert_eq!(origin.prompt.as_deref(), Some(want), "{why}");
        }
        // What the issue is about, measured on what the function returns and not on a literal of
        // this test: the sentence of a picture that kept its background does not claim an erase.
        let prompt = Origin::photo("cutout", Some(Outcome::Untouched))
            .and_then(|origin| origin.prompt)
            .unwrap();
        assert!(!prompt.contains("배경을 지운"), "{prompt}");
        assert!(prompt.contains("지우지 못한"), "{prompt}");

        // A pair that is not one is `None`: the caller has to say what happened, and a key of the
        // table is not a branch.
        for (branch, cutout, why) in [
            ("cutout", None, "a cut-out with no word on its background"),
            (
                "caricature",
                Some(Outcome::Untouched),
                "a caricature has no cut-out step",
            ),
            (
                "cutout_unchanged",
                None,
                "a key of the table is not a branch",
            ),
            (
                "cutout_unchanged",
                Some(Outcome::Untouched),
                "a key of the table is not a branch, with an outcome either",
            ),
            ("anything-else", None, "not a branch"),
        ] {
            assert!(Origin::photo(branch, cutout).is_none(), "{why}");
        }

        // The table itself: every sentence is its own, and the direct API takes each one.
        let distinct: HashSet<&str> = PHOTO_PROMPTS
            .iter()
            .map(|(_, sentence)| *sentence)
            .collect();
        assert_eq!(distinct.len(), PHOTO_PROMPTS.len());
        let keys: HashSet<&str> = PHOTO_PROMPTS.iter().map(|(key, _)| *key).collect();
        assert_eq!(keys.len(), PHOTO_PROMPTS.len());
        for (key, sentence) in PHOTO_PROMPTS {
            assert!(
                draft_origin_ok(&origin("generated", None, Some(sentence)), true, None),
                "{key}"
            );
        }
    }

    #[test]
    fn only_these_origin_picture_reason_triples_may_become_a_draft() {
        let link = Some("https://example.com/x.gif");
        // Each row: (origin, has picture, reason, allowed, why)
        let rows = [
            (
                origin("upload", None, None),
                true,
                None,
                true,
                "upload with a picture",
            ),
            (
                origin("attachment", None, None),
                true,
                None,
                true,
                "attachment with a picture",
            ),
            (
                origin("url", link, None),
                true,
                None,
                true,
                "link with a picture",
            ),
            (
                origin("upload", None, None),
                false,
                Some("video_processing_unavailable"),
                true,
                "upload video",
            ),
            (
                origin("attachment", None, None),
                false,
                Some("video_processing_unavailable"),
                true,
                "attachment video",
            ),
            (
                origin("url", link, None),
                false,
                Some("video_processing_unavailable"),
                true,
                "link video",
            ),
            (
                origin("url", link, None),
                false,
                Some("source_blocked"),
                true,
                "blocked",
            ),
            (
                origin("url", link, None),
                false,
                Some("source_unavailable"),
                true,
                "unavailable",
            ),
            (
                origin("url", link, None),
                false,
                Some("source_too_large"),
                true,
                "too large",
            ),
            (
                origin("url", link, None),
                false,
                Some("source_unsupported"),
                true,
                "unsupported",
            ),
            (
                origin("url", link, None),
                false,
                Some("source_timeout"),
                true,
                "timeout",
            ),
            (
                origin("url", link, None),
                false,
                Some("source_invalid_media"),
                true,
                "invalid media",
            ),
            (
                origin("url", link, None),
                false,
                Some("video_conversion_failed"),
                false,
                "converter code is unused while D4 is on hold",
            ),
            (
                origin("url", link, None),
                false,
                Some("source_made_up"),
                false,
                "unknown code",
            ),
            (
                origin("upload", None, None),
                false,
                Some("source_blocked"),
                false,
                "a source reason on an upload",
            ),
            (
                origin("attachment", None, None),
                false,
                Some("source_timeout"),
                false,
                "a source reason on an attachment",
            ),
            (
                origin("url", link, None),
                true,
                Some("source_blocked"),
                false,
                "picture and reason together",
            ),
            (
                origin("url", link, None),
                false,
                None,
                false,
                "neither picture nor reason",
            ),
            (
                origin("upload", None, None),
                false,
                None,
                false,
                "upload with neither",
            ),
            (
                origin("url", None, None),
                true,
                None,
                false,
                "url origin without a link",
            ),
            (
                origin("url", Some("https://example.com/x.gif?token=SECRET"), None),
                true,
                None,
                false,
                "url origin with a query",
            ),
            (
                origin("url", Some("http://example.com/x.gif"), None),
                true,
                None,
                false,
                "url origin over plain http",
            ),
            (
                origin("upload", link, None),
                true,
                None,
                false,
                "upload that names a link",
            ),
            (
                origin("attachment", link, None),
                true,
                None,
                false,
                "attachment that names a link",
            ),
            (
                origin("url", link, Some("a prompt")),
                true,
                None,
                false,
                "a prompt on a link",
            ),
            (
                origin("upload", None, Some("a prompt")),
                true,
                None,
                false,
                "a prompt on an upload",
            ),
            (
                origin("generated", link, Some("a prompt")),
                true,
                None,
                false,
                "generated belongs to the agent action",
            ),
            (
                origin("generated", None, Some("a prompt")),
                true,
                None,
                false,
                "generated without a link",
            ),
            (
                origin("anything-else", None, None),
                true,
                None,
                false,
                "unknown kind",
            ),
            (
                Origin::photo("cutout", Some(Outcome::Erased)).unwrap(),
                true,
                None,
                true,
                "the photo route's cut-out sentence",
            ),
            (
                Origin::photo("cutout", Some(Outcome::Untouched)).unwrap(),
                true,
                None,
                true,
                "the photo route's sentence for a cut-out that kept its background",
            ),
            (
                Origin::photo("caricature", None).unwrap(),
                true,
                None,
                true,
                "the photo route's caricature sentence",
            ),
            (
                Origin::photo("cutout", Some(Outcome::Erased)).unwrap(),
                false,
                Some("generation_failed"),
                false,
                "a photo origin without a picture",
            ),
            (
                Origin::photo("cutout", Some(Outcome::Erased)).unwrap(),
                true,
                Some("generation_failed"),
                false,
                "a photo origin with a reason code",
            ),
            (
                origin("generated", link, Some(PHOTO_PROMPTS[0].1)),
                true,
                None,
                false,
                "the server's sentence with a link",
            ),
            (
                origin(
                    "generated",
                    None,
                    Some("사진에서 피사체만 남기고 배경을 지운 그림!"),
                ),
                true,
                None,
                false,
                "a sentence that is not exactly the server's",
            ),
            (
                origin("upload", None, Some(PHOTO_PROMPTS[1].1)),
                true,
                None,
                false,
                "the server's sentence on a kind that takes no prompt",
            ),
            (
                origin("generated", None, None),
                true,
                None,
                false,
                "generated with no prompt at all",
            ),
        ];
        assert!(Origin::photo("anything-else", None).is_none());
        for (origin, has_media, code, allowed, why) in rows {
            assert_eq!(
                draft_origin_ok(&origin, has_media, code),
                allowed,
                "{why}: {origin:?} media={has_media} code={code:?}"
            );
        }
    }
}
