//! Same-revision internal Messenger Map search (ADR-0230, #7941; not in read_tool_definitions).

use serde::Deserialize;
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
pub const GENERATED_MAP_JSON: &str = include_str!(
    "../../../../packages/momo-core/src/features/messengerMap/generated/messengerMap.json"
);
const CATS: [&str; 4] = ["commands", "settings", "tools", "screens"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MapError {
    InvalidMap,
    RevisionMismatch,
    UnsafePath,
    InvalidQuery,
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

pub struct MessengerMap {
    revision: String,
    toc: Vec<TocEntry>,
    items: Vec<(SearchHit, Vec<String>)>,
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
        let kw = it.keywords.into_iter().map(|k| k.to_lowercase()).collect();
        items.push((hit, kw));
    }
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
    items.sort_by(|a, b| a.0.path.cmp(&b.0.path));
    Ok(MessengerMap {
        revision: d.revision,
        toc,
        items,
    })
}

pub fn load_embedded() -> &'static MessengerMap {
    static MAP: OnceLock<MessengerMap> = OnceLock::new();
    MAP.get_or_init(|| parse_map(GENERATED_MAP_JSON).expect("embedded map valid"))
}

fn rank(h: &SearchHit, kw: &[String], q: &str, toks: &[&str]) -> Option<u8> {
    let (p, t) = (h.path.to_lowercase(), h.title.to_lowercase());
    let s = h.summary.to_lowercase();
    let meta = |w: &str| p.contains(w) || t.contains(w) || kw.iter().any(|k| k.contains(w));
    let checks = [
        p == q || t == q || kw.iter().any(|k| k == q),
        p.ends_with(&format!("/{q}")) || t.starts_with(q) || kw.iter().any(|k| k.starts_with(q)),
        meta(q),
        s.contains(q),
        toks.len() > 1 && toks.iter().all(|w| meta(w) || s.contains(w)),
    ];
    checks.iter().position(|&hit| hit).map(|i| i as u8)
}

impl MessengerMap {
    pub fn revision(&self) -> &str {
        &self.revision
    }
    pub fn toc(&self) -> &[TocEntry] {
        &self.toc
    }
    pub fn search(&self, query: &str) -> Result<SearchResponse, MapError> {
        self.search_with_budget(query, SEARCH_CHARS_MAX)
    }
    pub fn search_with_budget(&self, query: &str, rem: usize) -> Result<SearchResponse, MapError> {
        let trimmed = query.trim();
        let bad = trimmed.is_empty() || query.chars().count() > QUERY_MAX_CHARS;
        if bad || query.chars().any(char::is_control) {
            return Err(MapError::InvalidQuery);
        }
        let q = trimmed.to_lowercase();
        let toks: Vec<&str> = q.split_whitespace().collect();
        let mut found: Vec<_> = self
            .items
            .iter()
            .filter_map(|(h, kw)| Some((rank(h, kw, &q, &toks)?, h)))
            .collect();
        found.sort_by(|(ra, a), (rb, b)| ra.cmp(rb).then_with(|| a.path.cmp(&b.path)));
        let (budget, mut used) = (rem.min(SEARCH_CHARS_MAX), SOURCE_MARK.chars().count());
        let (mut hits, mut lines) = (Vec::new(), Vec::new());
        for (_, h) in found.into_iter().take(SEARCH_RESULTS_MAX) {
            let line = format_hit_line(h);
            let need = 1 + line.chars().count();
            if used.saturating_add(need) > budget {
                break;
            }
            used += need;
            lines.push(line);
            hits.push(h.clone());
        }
        let body = (!hits.is_empty()).then(|| format!("{SOURCE_MARK}\n{}", lines.join("\n")));
        let rendered = body.unwrap_or_default();
        Ok(SearchResponse {
            revision: self.revision.clone(),
            hits,
            rendered,
        })
    }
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

    #[test]
    fn toc_real_item_bounds_and_budget() {
        let m = load_embedded();
        let toc: Vec<_> = m.toc().iter().map(|t| t.category.as_str()).collect();
        assert_eq!(toc, ["commands", "settings", "screens"]);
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
        let names = "search_messenger_map messenger_map_search oort_messenger_map";
        let closed = |c: &str| !team_ai_tools::is_read_tool(c) && !momo_agent::is_executable(c);
        assert!(names.split_whitespace().all(closed));
    }
}
