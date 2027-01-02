//! The sticker sets this server offers (ADR-0218 §23.1, #8090): `stickers/stickers.lock.json`, read once from the build.
//!
//! Nothing here is read from outside while the server runs. The pictures themselves are attachments of public releases of
//! this repository; the list says how long each one is and what its SHA-256 is, and only that one is ever accepted.
//! Small still pictures and one cover for each set are in the build (`stickers/preview/`), so looking at a set sends
//! nothing anywhere.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use momo_db::stickers::{sticker_key, StickerBlocks};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::{hash, valid_source_url, Metadata};

/// The most one picture of a set may weigh (§23.5).
pub const PICTURE_BYTES: usize = 2 * 1024 * 1024;
/// The most every preview and cover may weigh together (§23.1).
pub const PREVIEW_BYTES: usize = 6 * 1024 * 1024;

const LOCK: &str = include_str!("../stickers/stickers.lock.json");
static PREVIEWS: &[(&str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/sticker_previews.rs"));

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lock {
    pub v: u32,
    /// `owner/name` of the repository whose releases hold the pictures.
    pub repository: String,
    /// `<set>/<number>`: pictures taken back everywhere with this build.
    pub blocked: Vec<String>,
    pub sets: Vec<Set>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Set {
    /// Never changes and is never given to another set.
    pub id: String,
    /// The edition. Its pictures are all attached to the release `stickers-<id>-<rev>`.
    pub rev: i32,
    pub title: String,
    pub rights: Rights,
    /// The number of the picture the cover was made from.
    pub cover: i32,
    pub items: Vec<Item>,
}

/// What a person is shown before they add a set (§23.2).
#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rights {
    pub source: String,
    pub holder: String,
    pub terms: String,
    pub notice: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Item {
    /// Never changes. A picture that changed keeps its number and gets a new `rev` and a new `name`.
    pub no: i32,
    pub rev: i32,
    pub name: String,
    pub display_name: String,
    pub tags: Vec<String>,
    pub file: String,
    pub bytes: usize,
    pub sha256: String,
    /// Whether a person's face is in it. A set has none (§23.2).
    pub face: bool,
}

impl Item {
    pub fn metadata(&self) -> Metadata {
        Metadata {
            name: self.name.clone(),
            display_name: self.display_name.clone(),
            tags: self.tags.clone(),
            subject_member_id: None,
        }
    }

    /// Are these the bytes the list promises?
    pub fn is(&self, bytes: &[u8]) -> bool {
        bytes.len() == self.bytes && hex::encode(Sha256::digest(bytes)) == self.sha256
    }
}

fn file_name(name: &str) -> bool {
    (1..=80).contains(&name.len())
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
}

impl Lock {
    /// Read and check a list. The error names the first thing wrong with it.
    pub fn read(text: &str) -> Result<Lock, String> {
        let lock: Lock = serde_json::from_str(text).map_err(|error| error.to_string())?;
        if lock.v != 1 {
            return Err(format!("version {} is not one this server reads", lock.v));
        }
        let repository_ok = lock.repository.split('/').count() == 2
            && lock.repository.split('/').all(|part| {
                !part.is_empty()
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            });
        if !repository_ok {
            return Err("repository is not owner/name".into());
        }
        if let Some(bad) = lock
            .blocked
            .iter()
            .find(|key| StickerBlocks::of([key]).is_empty())
        {
            return Err(format!("blocked entry {bad:?} is not <set>/<number>"));
        }
        let (mut sets, mut names) = (HashSet::new(), HashSet::new());
        for set in &lock.sets {
            // The same spelling rule as a block entry, so every picture of a set can be blocked.
            if StickerBlocks::of([sticker_key(&set.id, 1)]).is_empty() || !sets.insert(&set.id) {
                return Err(format!("set id {:?} is malformed or used twice", set.id));
            }
            let words = [
                &set.title,
                &set.rights.holder,
                &set.rights.terms,
                &set.rights.notice,
            ];
            if set.rev < 1 || words.iter().any(|word| word.trim().is_empty()) {
                return Err(format!(
                    "set {}: rev, title and rights are all required",
                    set.id
                ));
            }
            if !valid_source_url(&set.rights.source) {
                return Err(format!(
                    "set {}: rights.source is not a plain https link",
                    set.id
                ));
            }
            let mut numbers = HashSet::new();
            for item in &set.items {
                let at = format!("set {} number {}", set.id, item.no);
                if item.no < 1 || item.rev < 1 || !numbers.insert(item.no) {
                    return Err(format!(
                        "{at}: no and rev start at 1 and a number is used once"
                    ));
                }
                item.metadata()
                    .validate()
                    .map_err(|error| format!("{at}: name, displayName or tags: {error}"))?;
                if !names.insert(&item.name) {
                    return Err(format!("{at}: the name {:?} is used twice", item.name));
                }
                if !file_name(&item.file) || !(1..=PICTURE_BYTES).contains(&item.bytes) {
                    return Err(format!("{at}: file or bytes"));
                }
                if !hash(&item.sha256) {
                    return Err(format!("{at}: sha256"));
                }
                if item.face {
                    return Err(format!(
                        "{at}: a picture with a person's face is not for a set"
                    ));
                }
            }
            if !numbers.contains(&set.cover) {
                return Err(format!("set {}: cover is none of its numbers", set.id));
            }
        }
        Ok(lock)
    }
}

/// Which of the pictures in the build is asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Preview {
    Item(i32),
    Cover,
}

/// The sets, the pictures shown before they are added, and what is blocked.
#[derive(Debug, Clone)]
pub struct Stickers {
    repository: String,
    sets: Arc<Vec<Set>>,
    previews: Arc<BTreeMap<String, Cow<'static, [u8]>>>,
    blocks: StickerBlocks,
}

impl Stickers {
    /// What this build carries.
    pub fn built_in() -> Stickers {
        let lock = Lock::read(LOCK).expect("stickers.lock.json is checked by this crate's tests");
        Stickers::new(
            lock,
            PREVIEWS
                .iter()
                .map(|(key, bytes)| ((*key).to_owned(), Cow::Borrowed(*bytes)))
                .collect(),
        )
    }

    pub fn new(lock: Lock, previews: BTreeMap<String, Cow<'static, [u8]>>) -> Stickers {
        Stickers {
            repository: lock.repository,
            sets: Arc::new(lock.sets),
            previews: Arc::new(previews),
            blocks: StickerBlocks::of(lock.blocked),
        }
    }

    /// The same sets with the operator's list joined to the build's own.
    pub fn with_blocks(mut self, more: &StickerBlocks) -> Stickers {
        self.blocks = self.blocks.with(more);
        self.blocks.warn_unknown(
            self.sets
                .iter()
                .flat_map(|set| set.items.iter().map(|item| sticker_key(&set.id, item.no))),
        );
        self
    }

    pub fn sets(&self) -> &[Set] {
        &self.sets
    }

    pub fn set(&self, id: &str) -> Option<&Set> {
        self.sets.iter().find(|set| set.id == id)
    }

    pub fn blocks(&self) -> &StickerBlocks {
        &self.blocks
    }

    /// Where a picture is. Also what its registration keeps as its origin: a public address without a query.
    pub fn address(&self, set: &Set, item: &Item) -> String {
        format!(
            "https://github.com/{}/releases/download/stickers-{}-{}/{}",
            self.repository, set.id, set.rev, item.file
        )
    }

    /// Type and bytes of a picture in the build. None for one that is blocked, and for a cover made from one.
    pub fn preview(&self, set: &Set, which: Preview) -> Option<(&'static str, &[u8])> {
        let number = match which {
            Preview::Item(number) => number,
            Preview::Cover => set.cover,
        };
        if self.blocks.contains(&set.id, number) || !set.items.iter().any(|item| item.no == number)
        {
            return None;
        }
        let named = |file: String, mime: &'static str| {
            self.previews
                .get(&format!("{}/{file}", set.id))
                .map(|bytes| (mime, bytes.as_ref()))
        };
        match which {
            Preview::Item(number) => named(format!("{number}.png"), "image/png"),
            Preview::Cover => named("cover.gif".into(), "image/gif")
                .or_else(|| named("cover.png".into(), "image/png")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::{decode_with, RenditionTable};
    use std::path::Path;
    use std::time::{Duration, Instant};

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(60)
    }

    #[test]
    fn the_list_in_this_build_reads_and_every_set_has_its_previews() {
        let stickers = Stickers::built_in();
        let mut expected = 0;
        for set in stickers.sets() {
            assert!(
                stickers.blocks().contains(&set.id, set.cover)
                    || stickers.preview(set, Preview::Cover).is_some(),
                "{}",
                set.id
            );
            expected += 1;
            for item in &set.items {
                assert!(valid_source_url(&stickers.address(set, item)));
                assert!(
                    stickers.blocks().contains(&set.id, item.no)
                        || stickers.preview(set, Preview::Item(item.no)).is_some(),
                    "{}/{}",
                    set.id,
                    item.no
                );
                expected += 1;
            }
        }
        assert_eq!(PREVIEWS.len(), expected, "a file no set names");
    }

    /// §23.1: the previews and covers are what the decoder made, and together within their room. A file that went
    /// through the decoder comes out of it the same.
    #[test]
    fn previews_and_covers_are_decoder_output_within_six_mebibytes() {
        let total: usize = PREVIEWS.iter().map(|(_, bytes)| bytes.len()).sum();
        assert!(total <= PREVIEW_BYTES, "{total}");
        for (key, bytes) in PREVIEWS {
            let again = decode_with(bytes, soon(), RenditionTable::Wide).expect(key);
            let same = if key.ends_with("/cover.gif") {
                &again.small.data
            } else {
                &again.thumb.data
            };
            assert!(
                same.as_slice() == *bytes,
                "{key} is not what the decoder makes"
            );
        }
    }

    /// Every picture of the list goes through the decoder a registration uses (§23.7). The sources of a set are beside
    /// the list while it is checked; `STICKER_SOURCES` names another folder holding `<set>/<file>`.
    #[test]
    fn every_picture_of_the_list_is_what_it_says_and_decodes() {
        let root = std::env::var("STICKER_SOURCES")
            .unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/stickers/source").into());
        for set in Stickers::built_in().sets() {
            for item in &set.items {
                let path = Path::new(&root).join(&set.id).join(&item.file);
                let bytes =
                    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
                assert!(item.is(&bytes), "{}: length or SHA-256", path.display());
                for table in [RenditionTable::Legacy, RenditionTable::Wide] {
                    decode_with(&bytes, soon(), table)
                        .unwrap_or_else(|e| panic!("{}: {e:?}", path.display()));
                }
            }
        }
    }

    #[test]
    fn a_list_that_breaks_a_rule_is_refused_with_the_reason() {
        let good: serde_json::Value = serde_json::from_str(LOCK).unwrap();
        type Break = fn(&mut serde_json::Value);
        let rows: [(&str, Break); 14] = [
            ("face", |v| v["sets"][0]["items"][0]["face"] = true.into()),
            ("name", |v| v["sets"][0]["items"][0]["name"] = "Big".into()),
            ("name", |v| {
                v["sets"][0]["items"][0]["name"] = "grinning".into()
            }),
            ("used twice", |v| {
                v["sets"][0]["items"][1]["name"] = v["sets"][0]["items"][0]["name"].clone()
            }),
            ("tags", |v| {
                v["sets"][0]["items"][0]["tags"] = (0..9).map(|n| n.to_string()).collect()
            }),
            ("used once", |v| v["sets"][0]["items"][1]["no"] = 1.into()),
            ("file or bytes", |v| {
                v["sets"][0]["items"][0]["file"] = "../x.png".into()
            }),
            ("file or bytes", |v| {
                v["sets"][0]["items"][0]["bytes"] = (PICTURE_BYTES + 1).into()
            }),
            ("sha256", |v| {
                v["sets"][0]["items"][0]["sha256"] = "00".into()
            }),
            ("malformed", |v| v["sets"][0]["id"] = "Cats".into()),
            ("cover", |v| v["sets"][0]["cover"] = 99.into()),
            ("blocked entry", |v| v["blocked"] = vec!["sample"].into()),
            ("owner/name", |v| v["repository"] = "a/b/c".into()),
            ("unknown field", |v| v["sets"][0]["extra"] = 1.into()),
        ];
        for (reason, change) in rows {
            let mut broken = good.clone();
            change(&mut broken);
            let said = Lock::read(&broken.to_string()).unwrap_err();
            assert!(said.contains(reason), "{reason}: {said}");
        }
    }

    #[test]
    fn a_blocked_picture_has_no_preview_and_neither_has_a_cover_made_from_it() {
        let stickers = Stickers::built_in();
        let set = stickers.sets()[0].clone();
        let stickers = stickers.with_blocks(&StickerBlocks::of([sticker_key(&set.id, set.cover)]));
        assert!(stickers.preview(&set, Preview::Cover).is_none());
        assert!(stickers.preview(&set, Preview::Item(set.cover)).is_none());
        let other = set.items.iter().find(|item| item.no != set.cover).unwrap();
        assert!(stickers.preview(&set, Preview::Item(other.no)).is_some());
    }
}
