//! Same-revision internal Messenger Map search (ADR-0230, #7941; not in read_tool_definitions).

use serde::Deserialize;
use serde_json::Value;
use std::{collections::BTreeSet, fmt, sync::OnceLock};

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
    toc: RawSec<Value>,
    index: RawSec<RawItem>,
    entries: Vec<Value>,
}
#[derive(Deserialize)]
struct RawSec<T> {
    revision: String,
    #[serde(alias = "categories", alias = "items")]
    list: Vec<T>,
}
#[derive(Deserialize)]
struct RawItem {
    path: String,
    category: String,
    title: String,
    summary: String,
    keywords: Vec<String>,
}

pub fn is_safe_map_path(path: &str) -> bool {
    let segs: Vec<&str> = path.split('/').collect();
    let ok_b = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-');
    let ok_s = |s: &&str| !s.is_empty() && *s != "." && *s != ".." && s.bytes().all(ok_b);
    segs.len() > 1 && CATS.contains(&segs[0]) && segs[1..].iter().all(ok_s)
}

fn clean(raw: &str) -> String {
    let ok = |c: &char| !c.is_control() || c.is_whitespace();
    let s: String = raw.chars().filter(ok).collect();
    s.replace(['\n', '\r', '\t'], " ").replace("```", "'''")
}

pub fn parse_map(raw: &str) -> Result<MessengerMap, MapError> {
    let d: RawMap = serde_json::from_str(raw).map_err(|_| MapError::InvalidMap)?;
    if d.schema_version != 1 || d.source_type != SOURCE_TYPE {
        return Err(MapError::InvalidMap);
    }
    if d.revision.is_empty() || d.toc.revision != d.revision || d.index.revision != d.revision {
        return Err(MapError::RevisionMismatch);
    }
    let (mut idx_p, mut cats, mut items) = (BTreeSet::new(), BTreeSet::new(), Vec::new());
    for it in d.index.list {
        let c = it.category.as_str();
        let ok = CATS.contains(&c) && is_safe_map_path(&it.path);
        if !ok || it.path.split('/').next() != Some(c) {
            return Err(MapError::UnsafePath);
        }
        if !idx_p.insert(it.path.clone()) {
            return Err(MapError::InvalidMap);
        }
        cats.insert(it.category);
        let hit = SearchHit {
            path: it.path,
            title: clean(&it.title),
            summary: clean(&it.summary),
        };
        let kw = it.keywords.into_iter().map(|k| k.to_lowercase()).collect();
        items.push((hit, kw));
    }
    let mut ent_p = BTreeSet::new();
    for e in &d.entries {
        ent_p.insert(e["path"].as_str().ok_or(MapError::InvalidMap)?);
    }
    let same = ent_p.len() == d.entries.len() && ent_p.len() == idx_p.len();
    if !same || idx_p.iter().any(|p| !ent_p.contains(&**p)) {
        return Err(MapError::InvalidMap);
    }
    let (mut toc, mut toc_c) = (Vec::new(), BTreeSet::new());
    for r in &d.toc.list {
        let cat = r["category"].as_str().ok_or(MapError::InvalidMap)?;
        let cnt = r["count"].as_u64().ok_or(MapError::InvalidMap)?;
        if !CATS.contains(&cat) || r["entryPoint"].as_str() != Some(cat) {
            return Err(MapError::InvalidMap);
        }
        if cnt > 0 && cats.contains(cat) && toc_c.insert(cat.to_owned()) {
            let (category, entry_point) = (cat.into(), cat.into());
            toc.push(TocEntry {
                category,
                entry_point,
            });
        }
    }
    let decl: BTreeSet<&String> = d.categories.iter().collect();
    if toc_c != cats || decl.len() != toc.len() || toc.iter().any(|t| !decl.contains(&t.category)) {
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
            let line = format!("- {} | {} | {}", h.path, h.title, h.summary);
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
    use serde_json::json;

    fn synth(n: usize, slen: usize) -> MessengerMap {
        let s = "설명".repeat(slen / 2);
        let p = |i| format!("commands/client/i.{i:02}");
        let items: Vec<_> = (0..n).map(|i| json!({"path": p(i), "category": "commands", "title": format!("항목 {i:02}"), "summary": s, "keywords": ["공통"]})).collect();
        let entries: Vec<_> = (0..n).map(|i| json!({"path": p(i)})).collect();
        let cats = json!([{"category": "commands", "entryPoint": "commands", "count": n}, {"category": "tools", "entryPoint": "tools", "count": 0}]);
        let doc = json!({"schemaVersion": 1, "sourceType": SOURCE_TYPE, "revision": "r1", "categories": ["commands"], "toc": {"revision": "r1", "categories": cats}, "index": {"revision": "r1", "items": items}, "entries": entries});
        parse_map(&doc.to_string()).unwrap()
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
        assert!(!r.hits[0].summary.is_empty() && r.rendered.starts_with(SOURCE_MARK));
        let drifted = GENERATED_MAP_JSON.replacen(m.revision(), "old", 1);
        assert_eq!(parse_map(&drifted).err(), Some(MapError::RevisionMismatch));
        assert!(!is_safe_map_path("commands/../x") && !is_safe_map_path("/etc/passwd"));
        let bad = ["", "   ", "a\nb", &"a".repeat(201), &"가".repeat(201)];
        let is_bad = |q: &&str| m.search(q) == Err(MapError::InvalidQuery);
        assert!(bad.iter().all(is_bad));
        let ok = ["a", "색", &"a".repeat(200), &"가".repeat(200)];
        assert!(ok.iter().all(|q| m.search(q).is_ok()));
        assert_eq!(m.search("agent").unwrap().hits.len(), SEARCH_RESULTS_MAX);
        assert_eq!(synth(11, 20).search("공통").unwrap().hits.len(), 10);
        let c = synth(10, 400).search_with_budget("공통", 5_000).unwrap();
        assert!(!c.hits.is_empty() && c.hits.len() < 10 && c.rendered.chars().count() <= 3_000);
        let ls: Vec<_> = c.rendered.lines().skip(1).collect();
        let row = |h: &SearchHit| format!("- {} | {} | {}", h.path, h.title, h.summary);
        assert_eq!(ls.len(), c.hits.len());
        assert!(ls.into_iter().zip(&c.hits).all(|(l, h)| l == row(h)));
        let is_z = |r: SearchResponse| r.hits.is_empty() && r.rendered.is_empty();
        let tight = |&b| is_z(m.search_with_budget("agent.invite", b).unwrap());
        assert!([0, 20, 40].iter().all(tight));
        assert!(is_z(m.search("zzzz-no-match-999").unwrap()));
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
