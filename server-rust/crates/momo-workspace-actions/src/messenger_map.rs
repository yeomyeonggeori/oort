//! The Messenger Map of this build: find and read (ADR-0230, #7941 · 증보 2026-12-30, #8097).
//!
//! What the map holds is generated from the product's own registries (`packages/momo-core/scripts/generate-messenger-map.mjs`)
//! and built into the server. This file only looks things up in it: no database, no file, no log. Who may ask, how often and
//! how much is [`crate::messenger_map_tools`]'s.
//!
//! What a server says depends on the server ([`MapSettings`]): a help topic or an item of news that leans on a switch that
//! is off is not there, and neither is the news of a version newer than the server.

use crate::messenger_map_switches::{MapSettings, Version};
use momo_agent::korean::{attach_particle, ParticlePair};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    sync::OnceLock,
};

pub const SOURCE_TYPE: &str = "product_guide";
pub const SOURCE_MARK: &str = "[제품 사용 안내 · 메신저 지도]";
pub const QUERY_MAX_CHARS: usize = 200;
pub const SEARCH_RESULTS_MAX: usize = 10;
pub const SEARCH_CHARS_MAX: usize = 3_000;
/// One page of [`MessengerMap::read_for`]. An entry that does not fit is not cut: its conditions could be what is lost.
pub const READ_CHARS_MAX: usize = 3_000;
/// 「요즘 뭐 바뀌었어?」 finds the news of this many versions, the newest first.
pub const NEWS_VERSIONS_FOUND: usize = 2;
pub const GENERATED_MAP_JSON: &str = include_str!(
    "../../../../packages/momo-core/src/features/messengerMap/generated/messengerMap.json"
);
const CATS: [&str; 6] = ["commands", "settings", "tools", "screens", "help", "news"];
const HELP: &str = "help";
const NEWS: &str = "news";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MapError {
    InvalidMap,
    RevisionMismatch,
    UnsafePath,
    InvalidQuery,
    /// No such entry on this server (or none at all: the two are one answer).
    NotFound,
    /// The entry does not fit what is left; nothing of it is given.
    TooLong,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MapStatus {
    Live,
    Reserved,
    Unavailable,
}

impl MapStatus {
    pub const fn is_available(self) -> bool {
        matches!(self, Self::Live)
    }

    const fn tag(self) -> Option<&'static str> {
        match self {
            Self::Live => None,
            Self::Reserved => Some("[예약]"),
            Self::Unavailable => Some("[미지원]"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TocEntry {
    pub category: String,
    pub entry_point: String,
}

#[derive(Clone, PartialEq, Eq)]
pub struct SearchHit {
    pub path: String,
    pub title: String,
    pub summary: String,
    pub status: MapStatus,
    pub available: bool,
}

impl fmt::Debug for SearchHit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let n = self.path.len() + self.title.len() + self.summary.len();
        write!(f, "SearchHit(<{n}B>)")
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct SearchResponse {
    pub revision: String,
    pub hits: Vec<SearchHit>,
    pub rendered: String,
}

impl fmt::Debug for SearchResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (r, h, c) = (
            &self.revision,
            self.hits.len(),
            self.rendered.chars().count(),
        );
        write!(f, "SearchResponse(rev={r}, hits={h}, chars={c})")
    }
}

/// One entry, read whole.
#[derive(Clone, PartialEq, Eq)]
pub struct ReadResponse {
    pub revision: String,
    pub path: String,
    pub rendered: String,
}

impl fmt::Debug for ReadResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (r, c) = (&self.revision, self.rendered.chars().count());
        write!(f, "ReadResponse(rev={r}, chars={c})")
    }
}

struct Item {
    hit: SearchHit,
    keywords: Vec<String>,
    /// What people say for it, each as its words ([`words`]).
    said: Vec<Vec<String>>,
    /// Its own name, run together, when it is long enough to be recognised inside a sentence.
    name: Option<String>,
    kind: Kind,
}

enum Kind {
    Help(HelpDetails),
    News(NewsDetails, Version),
    /// The rest say what they are in the fields the registries gave them.
    Other(Value),
}

#[derive(Deserialize)]
struct HelpDetails {
    ko: HelpText,
    en: HelpText,
    aliases: Vec<String>,
    related: Vec<String>,
    requires: Vec<String>,
}

#[derive(Deserialize)]
struct HelpText {
    title: String,
    what: String,
    desktop: Option<String>,
    phone: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewsDetails {
    version: String,
    released_on: String,
    aliases: Vec<String>,
    items: Vec<NewsItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewsItem {
    title: String,
    changed: String,
    try_it: String,
    surfaces: Vec<String>,
    requires: Vec<String>,
}

impl Item {
    /// Is it there on this server?
    fn stands(&self, on: &MapSettings) -> bool {
        match &self.kind {
            Kind::Help(help) => on.opens(&help.requires),
            Kind::News(news, version) => {
                on.has_come_to(version) && news.items.iter().any(|item| on.opens(&item.requires))
            }
            Kind::Other(_) => true,
        }
    }

    /// The line of the search on this server: the news leaves out what is off.
    fn line_on(&self, on: &MapSettings) -> SearchHit {
        let mut hit = self.hit.clone();
        if let Kind::News(news, _) = &self.kind {
            let titles: Vec<&str> = news.shown(on).map(|item| item.title.as_str()).collect();
            hit.summary = clean(&titles.join(" · "));
        }
        hit
    }
}

impl NewsDetails {
    fn shown<'a>(&'a self, on: &'a MapSettings) -> impl Iterator<Item = &'a NewsItem> {
        self.items.iter().filter(|item| on.opens(&item.requires))
    }
}

pub struct MessengerMap {
    revision: String,
    toc: Vec<TocEntry>,
    /// In the order an equal match is given: by path, and the news from the newest.
    items: Vec<Item>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMap {
    schema_version: u32,
    source_type: String,
    revision: String,
    categories: Vec<String>,
    toc: RawToc,
    index: RawIndex,
    entries: Vec<RawEntry>,
}

#[derive(Deserialize)]
struct RawToc {
    revision: String,
    categories: Vec<RawTocItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTocItem {
    category: String,
    entry_point: String,
    count: usize,
}

#[derive(Deserialize)]
struct RawIndex {
    revision: String,
    items: Vec<RawItem>,
}

#[derive(Deserialize)]
struct RawItem {
    path: String,
    category: String,
    title: String,
    summary: String,
    status: MapStatus,
    available: bool,
    keywords: Vec<String>,
}

#[derive(Deserialize)]
struct RawEntry {
    path: String,
    category: String,
    title: String,
    summary: String,
    status: MapStatus,
    available: bool,
    #[serde(default)]
    details: Value,
}

pub fn is_safe_map_path(path: &str) -> bool {
    let segs: Vec<&str> = path.split('/').collect();
    let ok_b = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-');
    let ok_s = |s: &&str| !s.is_empty() && *s != "." && *s != ".." && s.bytes().all(ok_b);
    segs.len() > 1 && CATS.contains(&segs[0]) && segs[1..].iter().all(ok_s)
}

fn clean(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '\n' | '\r' | '\t' | '\u{2028}' | '\u{2029}' => ' ',
            _ => c,
        })
        .filter(|c| !c.is_control())
        .collect();
    cleaned.replace("```", "'''")
}

fn format_hit_line(h: &SearchHit) -> String {
    match h.status.tag() {
        Some(tag) => format!("- {} | {} {} | {}", h.path, tag, h.title, h.summary),
        None => format!("- {} | {} | {}", h.path, h.title, h.summary),
    }
}

pub fn parse_map(raw: &str) -> Result<MessengerMap, MapError> {
    let d: RawMap = serde_json::from_str(raw).map_err(|_| MapError::InvalidMap)?;
    if d.schema_version != 1 || d.source_type != SOURCE_TYPE {
        return Err(MapError::InvalidMap);
    }
    if d.revision.is_empty() || d.toc.revision != d.revision || d.index.revision != d.revision {
        return Err(MapError::RevisionMismatch);
    }
    let mut idx_by_path = BTreeMap::new();
    let mut cat_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut items = Vec::with_capacity(d.index.items.len());
    for it in d.index.items {
        let c = it.category.as_str();
        let ok = CATS.contains(&c) && is_safe_map_path(&it.path);
        if !ok || it.path.split('/').next() != Some(c) {
            return Err(MapError::UnsafePath);
        }
        if it.available != it.status.is_available() {
            return Err(MapError::InvalidMap);
        }
        let meta = (
            it.category.clone(),
            it.title.clone(),
            it.summary.clone(),
            it.status,
            it.available,
        );
        if idx_by_path.insert(it.path.clone(), meta).is_some() {
            return Err(MapError::InvalidMap);
        }
        *cat_counts.entry(it.category).or_insert(0) += 1;
        let hit = SearchHit {
            path: it.path,
            title: clean(&it.title),
            summary: clean(&it.summary),
            status: it.status,
            available: it.available,
        };
        let keywords = it.keywords.into_iter().map(|k| k.to_lowercase()).collect();
        let bare = words(&hit.title).concat();
        let name = (!bare.is_ascii() && bare.chars().count() >= NAME_CHARS_MIN).then_some(bare);
        items.push(Item {
            hit,
            keywords,
            said: Vec::new(),
            name,
            kind: Kind::Other(Value::Null),
        });
    }
    let place_of: BTreeMap<String, usize> = items
        .iter()
        .enumerate()
        .map(|(at, item)| (item.hit.path.clone(), at))
        .collect();
    if d.entries.len() != idx_by_path.len() {
        return Err(MapError::InvalidMap);
    }
    let mut seen_ent = BTreeSet::new();
    for e in d.entries {
        if e.available != e.status.is_available() {
            return Err(MapError::InvalidMap);
        }
        let Some(meta) = idx_by_path.get(&e.path) else {
            return Err(MapError::InvalidMap);
        };
        let place = place_of[&e.path];
        let (kind, said) = kind_of(&e.category, e.details)?;
        items[place].kind = kind;
        items[place].said = said;
        if !seen_ent.insert(e.path)
            || meta.0 != e.category
            || meta.1 != e.title
            || meta.2 != e.summary
            || meta.3 != e.status
            || meta.4 != e.available
        {
            return Err(MapError::InvalidMap);
        }
    }
    let (mut toc, mut toc_seen, mut toc_non_empty) = (Vec::new(), BTreeSet::new(), BTreeSet::new());
    for r in d.toc.categories {
        let cat = r.category.as_str();
        if !CATS.contains(&cat) || r.entry_point != cat || !toc_seen.insert(r.category.clone()) {
            return Err(MapError::InvalidMap);
        }
        let actual = cat_counts.get(cat).copied().unwrap_or(0);
        if r.count != actual {
            return Err(MapError::InvalidMap);
        }
        if r.count > 0 {
            toc_non_empty.insert(r.category.clone());
            toc.push(TocEntry {
                category: r.category,
                entry_point: r.entry_point,
            });
        }
    }
    let cats: BTreeSet<String> = cat_counts.into_keys().collect();
    let decl: BTreeSet<&String> = d.categories.iter().collect();
    if decl.len() != d.categories.len()
        || toc_non_empty != cats
        || decl.len() != toc.len()
        || toc.iter().any(|t| !decl.contains(&t.category))
    {
        return Err(MapError::InvalidMap);
    }
    items.sort_by(|a, b| {
        // The newest version first, wherever two pages of news answer a question equally well.
        match (&a.kind, &b.kind) {
            (Kind::News(_, a), Kind::News(_, b)) => b.cmp(a),
            _ => a.hit.path.cmp(&b.hit.path),
        }
    });
    Ok(MessengerMap {
        revision: d.revision,
        toc,
        items,
    })
}

/// What an entry of this category says of itself, and the words people use for it.
fn kind_of(category: &str, details: Value) -> Result<(Kind, Vec<Vec<String>>), MapError> {
    let spoken = |aliases: &[String]| aliases.iter().map(|alias| words(alias)).collect();
    match category {
        HELP => {
            let help: HelpDetails =
                serde_json::from_value(details).map_err(|_| MapError::InvalidMap)?;
            let said = spoken(&help.aliases);
            Ok((Kind::Help(help), said))
        }
        NEWS => {
            let news: NewsDetails =
                serde_json::from_value(details).map_err(|_| MapError::InvalidMap)?;
            let version = Version::parse(&news.version).ok_or(MapError::InvalidMap)?;
            let said = spoken(&news.aliases);
            Ok((Kind::News(news, version), said))
        }
        _ => Ok((Kind::Other(details), Vec::new())),
    }
}

pub fn load_embedded() -> &'static MessengerMap {
    static MAP: OnceLock<MessengerMap> = OnceLock::new();
    MAP.get_or_init(|| parse_map(GENERATED_MAP_JSON).expect("embedded map valid"))
}

/// A name shorter than this is too common a word to be recognised inside a sentence (「설정」, 「업무」).
const NAME_CHARS_MIN: usize = 4;

/// The words of a text, lower case, without punctuation. An `@` is a word: people write 「@ 없이」.
fn words(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut word = String::new();
    for c in text.to_lowercase().chars() {
        if c.is_alphanumeric() {
            word.push(c);
            continue;
        }
        if !word.is_empty() {
            out.push(std::mem::take(&mut word));
        }
        if c == '@' {
            out.push("@".to_owned());
        }
    }
    if !word.is_empty() {
        out.push(word);
    }
    out
}

/// A question, once: as it was typed, as its words, and as its words run together (people space Korean as they like).
struct Asked {
    typed: String,
    tokens: Vec<String>,
    words: Vec<String>,
    joined: String,
}

impl Asked {
    fn new(query: &str) -> Asked {
        let typed = query.trim().to_lowercase();
        let words = words(query);
        Asked {
            tokens: typed.split_whitespace().map(str::to_owned).collect(),
            joined: words.concat(),
            words,
            typed,
        }
    }

    /// How much of the question `said` is: all of its words are in it, or it is nothing. A word of the Latin alphabet, or
    /// of one letter, stands at the start of a word; any other is found inside one too (「데려」 in 「데려오기」).
    fn holds(&self, said: &[String]) -> usize {
        let all = said.iter().all(|word| {
            if word.is_ascii() || word.chars().count() == 1 {
                self.words
                    .iter()
                    .any(|asked| asked.starts_with(word.as_str()))
            } else {
                self.joined.contains(word.as_str())
            }
        });
        match all {
            true => said.iter().map(|word| word.chars().count()).sum(),
            false => 0,
        }
    }
}

/// How well an entry answers: the smaller the better, then the longer what people say for it. `None`: it does not.
fn rank(
    item: &Item,
    h: &SearchHit,
    asked: &Asked,
    spoken: bool,
) -> Option<(u8, std::cmp::Reverse<usize>)> {
    let (kw, q) = (&item.keywords, asked.typed.as_str());
    let (p, t) = (h.path.to_lowercase(), h.title.to_lowercase());
    let s = h.summary.to_lowercase();
    let said: &[Vec<String>] = if spoken { &item.said } else { &[] };
    let meta = |w: &str| p.contains(w) || t.contains(w) || kw.iter().any(|k| k.contains(w));
    let named = item
        .name
        .as_deref()
        .filter(|name| asked.joined.contains(name));
    let held = said
        .iter()
        .map(|said| asked.holds(said))
        .chain(named.map(|name| name.chars().count()))
        .max()
        .unwrap_or(0);
    let part_of_said = asked.joined.chars().count() > 1
        && said
            .iter()
            .any(|said| said.concat().contains(&asked.joined));
    let checks = [
        p == q
            || t == q
            || kw.iter().any(|k| k == q)
            || said.iter().any(|said| said.concat() == asked.joined),
        held > 0,
        p.ends_with(&format!("/{q}")) || t.starts_with(q) || kw.iter().any(|k| k.starts_with(q)),
        meta(q) || part_of_said,
        s.contains(q),
        asked.tokens.len() > 1
            && asked
                .tokens
                .iter()
                .all(|w| meta(w) || s.contains(w.as_str())),
    ];
    let rank = checks.iter().position(|&hit| hit)? as u8;
    Some((rank, std::cmp::Reverse(held)))
}

impl MessengerMap {
    pub fn revision(&self) -> &str {
        &self.revision
    }
    pub fn toc(&self) -> &[TocEntry] {
        &self.toc
    }

    /// Find entries on this server, in at most `rem` characters ([`SEARCH_CHARS_MAX`] whatever is left). Whole lines only.
    pub fn search_for(
        &self,
        on: &MapSettings,
        query: &str,
        rem: usize,
    ) -> Result<SearchResponse, MapError> {
        let bad = query.trim().is_empty() || query.chars().count() > QUERY_MAX_CHARS;
        if bad || query.chars().any(char::is_control) {
            return Err(MapError::InvalidQuery);
        }
        let asked = Asked::new(query);
        let mut news_seen = 0;
        let mut found: Vec<_> = Vec::new();
        for item in self.items.iter().filter(|item| item.stands(on)) {
            // Older news is found by its version, not by 「새 기능」.
            let spoken = match item.kind {
                Kind::News(..) => {
                    news_seen += 1;
                    news_seen <= NEWS_VERSIONS_FOUND
                }
                _ => true,
            };
            let hit = item.line_on(on);
            if let Some(rank) = rank(item, &hit, &asked, spoken) {
                found.push((rank, hit));
            }
        }
        // Stable: equals keep the order of the map.
        found.sort_by_key(|(rank, _)| *rank);
        let (budget, mut used) = (rem.min(SEARCH_CHARS_MAX), SOURCE_MARK.chars().count());
        let (mut hits, mut lines) = (Vec::new(), Vec::new());
        for (_, h) in found.into_iter().take(SEARCH_RESULTS_MAX) {
            let line = format_hit_line(&h);
            let need = 1 + line.chars().count();
            if used.saturating_add(need) > budget {
                break;
            }
            used += need;
            lines.push(line);
            hits.push(h);
        }
        let body = (!hits.is_empty()).then(|| format!("{SOURCE_MARK}\n{}", lines.join("\n")));
        let rendered = body.unwrap_or_default();
        Ok(SearchResponse {
            revision: self.revision.clone(),
            hits,
            rendered,
        })
    }

    /// Read one entry of this server whole, or nothing of it when it does not fit in `rem` ([`READ_CHARS_MAX`] at most).
    pub fn read_for(
        &self,
        on: &MapSettings,
        path: &str,
        rem: usize,
    ) -> Result<ReadResponse, MapError> {
        let path = path.trim();
        if !is_safe_map_path(path) {
            return Err(MapError::UnsafePath);
        }
        let item = self.standing(on, path).ok_or(MapError::NotFound)?;
        let mut lines = vec![SOURCE_MARK.to_owned(), format_head(&item.hit)];
        match &item.kind {
            Kind::Help(help) => {
                lines.extend(
                    help.ko
                        .lines(["무엇", "웹 · 맥", "폰", "여기서는 할 수 없어요."]),
                );
                lines.push(format!("[English] {}", help.en.title));
                lines.extend(help.en.lines([
                    "What",
                    "Web and Mac",
                    "Phone",
                    "Not available here.",
                ]));
                let related: Vec<&str> = help
                    .related
                    .iter()
                    .filter(|path| self.standing(on, path).is_some())
                    .map(String::as_str)
                    .collect();
                if !related.is_empty() {
                    lines.push(format!("이어진 곳: {}", related.join(", ")));
                }
            }
            Kind::News(news, _) => {
                lines.push(format!("나온 날: {}", news.released_on));
                for item in news.shown(on) {
                    lines.push(format!("- {} ({})", item.title, surfaces(&item.surfaces)));
                    lines.push(format!("  바뀐 점: {}", item.changed));
                    lines.push(format!("  이렇게 써 보세요: {}", item.try_it));
                }
            }
            Kind::Other(details) => {
                lines.push(item.hit.summary.clone());
                lines.extend(conditions(details));
            }
        }
        let rendered = lines
            .iter()
            .map(|line| clean(line))
            .collect::<Vec<_>>()
            .join("\n");
        if rendered.chars().count() > rem.min(READ_CHARS_MAX) {
            return Err(MapError::TooLong);
        }
        Ok(ReadResponse {
            revision: self.revision.clone(),
            path: item.hit.path.clone(),
            rendered,
        })
    }

    fn standing(&self, on: &MapSettings, path: &str) -> Option<&Item> {
        self.items
            .iter()
            .find(|item| item.hit.path == path && item.stands(on))
    }
}

fn format_head(h: &SearchHit) -> String {
    match h.status.tag() {
        Some(tag) => format!("{} | {tag} {}", h.path, h.title),
        None => format!("{} | {}", h.path, h.title),
    }
}

fn surfaces(names: &[String]) -> String {
    let said: Vec<&str> = names
        .iter()
        .map(|name| match name.as_str() {
            "phone" => "폰",
            "desktop" => "웹 · 맥",
            other => other,
        })
        .collect();
    said.join(", ")
}

impl HelpText {
    fn lines(&self, [what, desktop, phone, nowhere]: [&str; 4]) -> Vec<String> {
        let place = |at: &Option<String>| at.clone().unwrap_or_else(|| nowhere.to_owned());
        vec![
            format!("{what}: {}", self.what),
            format!("{desktop}: {}", place(&self.desktop)),
            format!("{phone}: {}", place(&self.phone)),
        ]
    }
}

/// What the registries say of a command, a setting or a screen. The conditions of an action come first, in words.
fn conditions(details: &Value) -> Vec<String> {
    let Some(fields) = details.as_object() else {
        return Vec::new();
    };
    let text = |key: &str| fields.get(key).and_then(Value::as_str);
    let mut lines = Vec::new();
    if fields.get("requiresApproval") == Some(&Value::Bool(true)) {
        let who = attach_particle(
            text("requiredRoleLabel").unwrap_or("정해진 사람"),
            ParticlePair::Subject,
        );
        lines.push(format!("조건: {who} 승인 카드를 승인해야 실행돼요."));
    }
    if let Some(effect) = text("effect") {
        lines.push(format!("승인하면: {effect}"));
    }
    if let Some(reason) = text("unavailableReason") {
        lines.push(format!("지금은 할 수 없는 까닭: {reason}"));
    }
    const SAID: [&str; 7] = [
        "origin",
        "keywords",
        "requiresApproval",
        "requiredRoleLabel",
        "effect",
        "unavailableReason",
        "legacyAliases",
    ];
    for (key, value) in fields {
        let empty = match value {
            Value::Null | Value::Bool(false) => true,
            Value::Array(items) => items.is_empty(),
            _ => false,
        };
        if !empty && !SAID.contains(&key.as_str()) {
            lines.push(format!("{key}: {value}"));
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::team_ai_tools;
    use serde_json::{json, Value};

    fn synth_doc(n: usize, slen: usize) -> Value {
        let s = "설명".repeat(slen / 2);
        let p = |i| format!("commands/client/i.{i:02}");
        let items: Vec<_> = (0..n)
            .map(|i| {
                json!({
                    "path": p(i),
                    "category": "commands",
                    "title": format!("항목 {i:02}"),
                    "summary": s,
                    "status": "live",
                    "available": true,
                    "keywords": ["공통"],
                })
            })
            .collect();
        let entries: Vec<_> = (0..n)
            .map(|i| {
                json!({
                    "path": p(i),
                    "category": "commands",
                    "title": format!("항목 {i:02}"),
                    "summary": s,
                    "status": "live",
                    "available": true,
                })
            })
            .collect();
        let cats = json!([
            {"category": "commands", "entryPoint": "commands", "count": n},
            {"category": "tools", "entryPoint": "tools", "count": 0},
        ]);
        json!({
            "schemaVersion": 1,
            "sourceType": SOURCE_TYPE,
            "revision": "r1",
            "categories": ["commands"],
            "toc": {"revision": "r1", "categories": cats},
            "index": {"revision": "r1", "items": items},
            "entries": entries,
        })
    }

    fn synth(n: usize, slen: usize) -> MessengerMap {
        parse_map(&synth_doc(n, slen).to_string()).unwrap()
    }

    const EVERY_SWITCH: [(&str, &str); 4] = [
        ("MOMO_AGENT_INVITES_ENABLED", "true"),
        ("MOMO_HOSTED_DELIVERY_ENABLED", "true"),
        ("DM_LISTEN_ENABLED", "true"),
        ("MOMO_PROJECTS_ENABLED", "true"),
    ];

    /// A server with everything on, of no version it knows of.
    fn all_on() -> MapSettings {
        MapSettings::on_with(&EVERY_SWITCH)
    }

    impl MessengerMap {
        fn search(&self, query: &str) -> Result<SearchResponse, MapError> {
            self.search_with_budget(query, SEARCH_CHARS_MAX)
        }
        fn search_with_budget(&self, query: &str, rem: usize) -> Result<SearchResponse, MapError> {
            self.search_for(&all_on(), query, rem)
        }
    }

    fn paths(found: &SearchResponse) -> Vec<&str> {
        found.hits.iter().map(|hit| hit.path.as_str()).collect()
    }

    /// The sixty questions were written down before the words people say for a topic were, and `more` by somebody who had
    /// not seen those words (which found 71 and 80 of a hundred then, and were widened by what they missed). A right answer is among the first three; for a thing oort does not have there is none.
    #[test]
    fn what_people_ask_is_found_among_the_first_three_and_what_is_not_there_is_not() {
        let asked: Value =
            serde_json::from_str(include_str!("../fixtures/messenger_map_questions.json")).unwrap();
        let m = load_embedded();
        for (list, least) in [("questions", 0.95), ("more", 0.95)] {
            let (mut right, mut wrong, mut none, mut something) = (0, Vec::new(), 0, Vec::new());
            for one in asked[list].as_array().unwrap() {
                let q = one["q"].as_str().unwrap();
                let any: Vec<&str> = one["any"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(Value::as_str)
                    .collect();
                let found = m.search(q).unwrap();
                let first = (found.hits.into_iter().take(3)).map(|hit| hit.path);
                let first: Vec<String> = first.collect();
                let meets = |path: &String| {
                    any.iter().any(|want| {
                        path == *want || (want.ends_with('/') && path.starts_with(want))
                    })
                };
                match (any.is_empty(), first.is_empty()) {
                    (true, true) => none += 1,
                    (true, false) => something.push((q, first)),
                    (false, _) if first.iter().any(meets) => right += 1,
                    (false, _) => wrong.push((q, first)),
                }
            }
            let rate = f64::from(right) / (f64::from(right) + wrong.len() as f64);
            println!(
                "{list}: right {right}, wrong {wrong:?}; nothing {none}, something {something:?}"
            );
            assert!(rate >= least, "{list}: {rate:.2} {wrong:?}");
            assert!(something.is_empty(), "{list}: {something:?}");
        }
        assert_eq!(asked["questions"].as_array().unwrap().len(), 60);
    }

    #[test]
    fn what_leans_on_a_switch_that_is_off_is_not_there() {
        let m = load_embedded();
        let off = MapSettings::on_with(&[]);
        for (q, path) in [
            ("뮤즈 데려오기", "help/bring-assistant"),
            ("알아서 답하게", "help/answer-untagged"),
            ("프로젝트", "help/project"),
        ] {
            assert!(paths(&m.search(q).unwrap()).contains(&path), "{q}");
            let found = m.search_for(&off, q, SEARCH_CHARS_MAX).unwrap();
            assert!(!paths(&found).contains(&path), "{q}: {}", found.rendered);
            assert_eq!(
                m.read_for(&off, path, READ_CHARS_MAX),
                Err(MapError::NotFound)
            );
        }
        // The news of a version that has such an item stays, and says nothing of it.
        let news = |on: &MapSettings| {
            let found = m
                .search_for(on, "새 기능 추천해 줘", SEARCH_CHARS_MAX)
                .unwrap();
            let page = m.read_for(on, "news/0.1.55", READ_CHARS_MAX).unwrap();
            found.rendered + &page.rendered
        };
        assert!(news(&all_on()).contains("쓰던 비서를"));
        assert!(!news(&off).contains("쓰던 비서를") && news(&off).contains("말로 시켜"));
    }

    #[test]
    fn new_things_are_the_two_newest_versions_and_none_newer_than_the_server() {
        let m = load_embedded();
        // The map carries the last few releases, so the versions come from it: a number written here breaks with every release.
        let newest: Vec<String> = m
            .items
            .iter()
            .filter(|item| matches!(item.kind, Kind::News(..)))
            .map(|item| item.hit.path.clone())
            .collect();
        assert!(newest.len() >= 3);
        let found_by = |version: Option<&str>| {
            let mut env = EVERY_SWITCH.to_vec();
            env.extend(version.map(|version| ("MOMO_VERSION", version)));
            let on = MapSettings::on_with(&env);
            let found = m
                .search_for(&on, "요즘 뭐 바뀌었어?", SEARCH_CHARS_MAX)
                .unwrap();
            let unread = m.read_for(&on, &newest[0], READ_CHARS_MAX).is_err();
            (
                paths(&found)
                    .iter()
                    .map(|path| (*path).to_owned())
                    .collect::<Vec<_>>(),
                unread,
            )
        };
        let version = |path: &String| path.trim_start_matches("news/").to_owned();
        assert_eq!(found_by(None).0, newest[..2]);
        // An older server built from a newer tree, as a track is before its promotion.
        let (old, unread) = found_by(Some(&version(&newest[1])));
        assert_eq!(old, newest[1..3]);
        assert!(unread);
        assert_eq!(
            found_by(Some(&format!("{}-rc.1", version(&newest[0])))).0,
            old
        );
    }

    #[test]
    fn every_entry_can_be_read_whole_with_its_conditions() {
        let m = load_embedded();
        let on = all_on();
        for item in &m.items {
            let path = &item.hit.path;
            let page = m.read_for(&on, path, READ_CHARS_MAX);
            let page = page
                .unwrap_or_else(|error| panic!("{path}: {error:?}"))
                .rendered;
            assert!(
                page.starts_with(SOURCE_MARK) && page.contains(path.as_str()),
                "{path}"
            );
            let chars = page.chars().count();
            assert_eq!(
                m.read_for(&on, path, chars - 1),
                Err(MapError::TooLong),
                "{path}"
            );
        }
        let read = |path| m.read_for(&on, path, READ_CHARS_MAX).unwrap().rendered;
        assert!(read("commands/action/channel.create").contains("관리자가 승인 카드를 승인해야"));
        assert!(read("commands/action/member.role.set").contains("[미지원]"));
        assert!(read("settings/customize/bubble").contains("[예약]"));
        assert!(read("settings/customize/fontSize").contains("larger"));
        let remind = read("help/remind");
        assert!(remind.contains("폰: 여기서는 할 수 없어요.") && remind.contains("[English]"));
        let voice = read("help/voice-ask");
        assert!(voice.contains("웹 · 맥: 맥 앱의 입력칸에서") && !voice.contains("할 수 없어요."));
        for bad in ["", "help", "/etc/passwd", "help/../x", "https://a.b/c"] {
            assert_eq!(
                m.read_for(&on, bad, READ_CHARS_MAX),
                Err(MapError::UnsafePath),
                "{bad}"
            );
        }
    }

    #[test]
    fn toc_real_item_bounds_and_budget() {
        let m = load_embedded();
        let toc: Vec<_> = m.toc().iter().map(|t| t.category.as_str()).collect();
        assert_eq!(toc, ["commands", "settings", "screens", "help", "news"]);
        assert!(m.toc().iter().all(|t| t.entry_point == t.category));

        let r = m.search("agent.invite").unwrap();
        assert_eq!(r.revision, m.revision());
        assert_eq!(r.hits[0].path, "commands/action/agent.invite");
        assert_eq!(r.hits[0].title, "외부 에이전트 데려오기");
        assert_eq!(r.hits[0].status, MapStatus::Live);
        assert!(r.hits[0].available);
        assert!(!r.hits[0].summary.is_empty() && r.rendered.starts_with(SOURCE_MARK));
        assert!(!r.rendered.contains("[미지원]") && !r.rendered.contains("[예약]"));

        let unavail = m.search("member.role.set").unwrap();
        assert_eq!(unavail.hits[0].path, "commands/action/member.role.set");
        assert_eq!(unavail.hits[0].status, MapStatus::Unavailable);
        assert!(!unavail.hits[0].available);
        assert!(unavail
            .rendered
            .contains("- commands/action/member.role.set | [미지원] 멤버 역할 변경 | "));

        let reserved = m.search("settings/customize/bubble").unwrap();
        assert_eq!(reserved.hits[0].path, "settings/customize/bubble");
        assert_eq!(reserved.hits[0].status, MapStatus::Reserved);
        assert!(!reserved.hits[0].available);
        assert!(reserved
            .rendered
            .contains("- settings/customize/bubble | [예약] bubble | "));

        let drifted = GENERATED_MAP_JSON.replacen(m.revision(), "old", 1);
        assert_eq!(parse_map(&drifted).err(), Some(MapError::RevisionMismatch));
        assert!(!is_safe_map_path("commands/../x") && !is_safe_map_path("/etc/passwd"));
        let bad = ["", "   ", "a\nb", &"a".repeat(201), &"가".repeat(201)];
        let is_bad = |q: &&str| m.search(q) == Err(MapError::InvalidQuery);
        assert!(bad.iter().all(is_bad));
        let ok = ["a", "색", &"a".repeat(200), &"가".repeat(200)];
        assert!(ok.iter().all(|q| m.search(q).is_ok()));
        assert_eq!(m.search("agent").unwrap().hits.len(), SEARCH_RESULTS_MAX);

        let s11 = synth(11, 20);
        let s11_toc: Vec<_> = s11.toc().iter().map(|t| t.category.as_str()).collect();
        assert_eq!(s11_toc, ["commands"]);
        assert_eq!(s11.search("공통").unwrap().hits.len(), 10);

        let c = synth(10, 400).search_with_budget("공통", 5_000).unwrap();
        assert!(!c.hits.is_empty() && c.hits.len() < 10 && c.rendered.chars().count() <= 3_000);
        let ls: Vec<_> = c.rendered.lines().skip(1).collect();
        assert_eq!(ls.len(), c.hits.len());
        assert!(ls
            .into_iter()
            .zip(&c.hits)
            .all(|(l, h)| l == format_hit_line(h)));

        let exact_chars =
            SOURCE_MARK.chars().count() + 1 + format_hit_line(&r.hits[0]).chars().count();
        let exact = m.search_with_budget("agent.invite", exact_chars).unwrap();
        assert_eq!(exact.hits.len(), 1);
        assert_eq!(exact.rendered.chars().count(), exact_chars);
        let one_short = m
            .search_with_budget("agent.invite", exact_chars - 1)
            .unwrap();
        assert!(one_short.hits.is_empty() && one_short.rendered.is_empty());

        let is_z = |r: SearchResponse| r.hits.is_empty() && r.rendered.is_empty();
        let tight = |&b| is_z(m.search_with_budget("agent.invite", b).unwrap());
        assert!([0, 20, 40].iter().all(tight));
        assert!(is_z(m.search("zzzz-no-match-999").unwrap()));
    }

    /// #8126 (ADR-0217 증보 3): the words a person would use for it find the row, and the tool's
    /// answer carries how to do it. With only what the card does in the summary (as before), an agent
    /// that looked it up still answered 「할 수 없어요」.
    #[test]
    fn the_map_says_how_an_agent_comes_into_a_dm() {
        let m = load_embedded();
        for q in [
            "DM에 에이전트",
            "DM 초대",
            "둘만의 대화",
            "1:1",
            "에이전트 추가",
            "에이전트 들이기",
        ] {
            let r = m.search(q).unwrap();
            let hit = r
                .hits
                .iter()
                .find(|h| h.path == "commands/action/dm.agent.admit");
            assert!(hit.is_some_and(|h| h.available), "{q}: {}", r.rendered);
            for way in [
                "@이름으로 부르거나",
                "폰은 대화 위 이름 옆의 ＋",
                "웹 · 맥은 ⋮ → 「에이전트 추가」",
                "모두 허락하면",
                "그 뒤의 글만",
            ] {
                assert!(r.rendered.contains(way), "{q}: {way}");
            }
        }
    }

    #[test]
    fn parse_map_rejects_tampered_status_structure_and_sanitizes_control_chars() {
        for (status, available) in [("reserved", true), ("unavailable", true), ("live", false)] {
            let mut doc = synth_doc(1, 10);
            doc["index"]["items"][0]["status"] = json!(status);
            doc["index"]["items"][0]["available"] = json!(available);
            doc["entries"][0]["status"] = json!(status);
            doc["entries"][0]["available"] = json!(available);
            assert_eq!(
                parse_map(&doc.to_string()).err(),
                Some(MapError::InvalidMap)
            );
        }

        let mut unsafe_doc = synth_doc(1, 10);
        unsafe_doc["index"]["items"][0]["path"] = json!("commands/../escape");
        unsafe_doc["entries"][0]["path"] = json!("commands/../escape");
        assert_eq!(
            parse_map(&unsafe_doc.to_string()).err(),
            Some(MapError::UnsafePath)
        );

        let mut entry_mismatch = synth_doc(1, 10);
        entry_mismatch["entries"][0]["summary"] = json!("변조된 요약");
        assert_eq!(
            parse_map(&entry_mismatch.to_string()).err(),
            Some(MapError::InvalidMap)
        );

        let mut missing_entry = synth_doc(1, 10);
        missing_entry["entries"] = json!([]);
        assert_eq!(
            parse_map(&missing_entry.to_string()).err(),
            Some(MapError::InvalidMap)
        );

        let mut dup_cat = synth_doc(1, 10);
        dup_cat["categories"] = json!(["commands", "commands"]);
        assert_eq!(
            parse_map(&dup_cat.to_string()).err(),
            Some(MapError::InvalidMap)
        );

        let mut wrong_toc_count = synth_doc(1, 10);
        wrong_toc_count["toc"]["categories"][0]["count"] = json!(2);
        assert_eq!(
            parse_map(&wrong_toc_count.to_string()).err(),
            Some(MapError::InvalidMap)
        );

        let mut dup_toc_cat = synth_doc(1, 10);
        dup_toc_cat["toc"]["categories"] = json!([
            {"category": "commands", "entryPoint": "commands", "count": 1},
            {"category": "commands", "entryPoint": "commands", "count": 1},
        ]);
        assert_eq!(
            parse_map(&dup_toc_cat.to_string()).err(),
            Some(MapError::InvalidMap)
        );

        let mut swapped_sec = synth_doc(1, 10);
        let cats = swapped_sec["toc"]["categories"].clone();
        swapped_sec["toc"] = json!({"revision": "r1", "items": cats});
        assert_eq!(
            parse_map(&swapped_sec.to_string()).err(),
            Some(MapError::InvalidMap)
        );

        assert_eq!(
            clean("a\x0bb\x0cc\u{0085}d\u{2028}e\u{2029}f\ng```h"),
            "abcd e f g'''h"
        );
    }

    #[test]
    fn determinism_no_logging_and_no_public_bypass() {
        let m = load_embedded();
        let (a, b) = (m.search("agent").unwrap(), m.search("agent").unwrap());
        assert_eq!(a, b);
        let d = format!("{a:?} {a:#?} {:?}", a.hits[0]);
        assert!(!d.contains("agent.invite") && !d.contains("외부") && d.contains("hits=10"));
        let src = include_str!("messenger_map.rs");
        let prod = src.split("#[cfg(test)]").next().unwrap();
        let deny = "tracing:: log:: println! eprintln! dbg! sqlx:: std::fs";
        assert!(deny.split_whitespace().all(|t| !prod.contains(t)));
        let defs = team_ai_tools::read_tool_definitions();
        assert!(defs.len() == 9 && defs.iter().all(|x| !x.name.contains("map")));
        let names = "oort_map_search oort_map_read oort_messenger_map";
        let closed = |c: &str| !team_ai_tools::is_read_tool(c) && !momo_agent::is_executable(c);
        assert!(names.split_whitespace().all(closed));
    }
}
