//! 금칙어 견주기예요 (ADR-0241 D8, #8175). 데이터베이스도 시각도 보지 않는 순수한 함수만 있어요.
//!
//! 글과 금칙어를 똑같이 다듬은 뒤 견줘요: 보이지 않는 글자를 빼고, 모양만 다른 글자를 하나로 맞추고(NFKC), 소문자로
//! 바꿔요. 정규식은 없어요. 다듬은 글자마다 원래 글의 어디에서 왔는지를 함께 들고 있어서, 걸린 자리를 **글에 적힌
//! 그대로** 돌려줘요.
//!
//! 띄어쓰기는 한쪽으로만 너그러워요. 금칙어 안의 띄어쓰기는 글에서 붙여 써도 여러 칸을 띄어도 같아요. 글의 띄어쓰기는
//! 지우지 않아요: 지우면 「그가 지금」이 「가지」에 걸려요.
//!
//! 낱자(「ㅅ」 「ㅠ」)는 두 가지로 읽어요. NFKC는 따로 적은 「ㅂㅠ」를 「뷰」로 합쳐서, 그것만 보면 낱자로 적은 금칙어 뒤에
//! 「ㅠㅠ」가 붙었을 때 못 찾아요. 그래서 낱자가 있는 글은 합쳐서 한 번, 따로 한 번 봐요.

use std::collections::HashSet;
use std::fmt;
use std::ops::Range;

use serde_json::Value;
use unicode_normalization::char::canonical_combining_class;
use unicode_normalization::{is_nfc_quick, IsNormalized, UnicodeNormalization as _};

use crate::workspace_settings::WorkspaceSettingsInvalid;

/// 워크스페이스 설정의 열쇠예요. 없으면 금칙어가 없는 것이에요.
pub const MESSAGE_WORD_FILTER_SETTING: &str = "message_word_filter";
/// 금칙어는 100개까지예요 (ADR-0241 D8). 한글로 다 채워도 설정을 한 번에 보낼 수 있는 크기 안이에요.
pub const MAX_FILTER_WORDS: usize = 100;
/// 금칙어 하나는 20자까지예요.
pub const MAX_FILTER_WORD_CHARS: usize = 20;
/// 띄어쓰기를 빼고 두 글자부터예요.
pub const MIN_FILTER_WORD_LETTERS: usize = 2;
/// 걸린 조각은 열 개까지 돌려줘요.
pub const MAX_BLOCKED_FRAGMENTS: usize = 10;
/// 걸린 글이 거절될 때의 `error.code`예요.
pub const MESSAGE_WORD_BLOCKED_CODE: &str = "message_word_blocked";
/// 에이전트의 글에서 금칙어의 글자가 있던 자리예요.
pub const MASK: char = '○';

/// 20자가 다듬은 뒤 이보다 길어지는 낱말(한 글자가 여러 글자로 풀리는 것)은 너무 긴 것이에요. 띄어 쓸 수 있는 자리를
/// 비트 하나씩으로 들어서 이 수예요.
const MAX_LETTERS: usize = 64;
/// 조각을 가릴 때 돌아보는 앞 글이에요. 가장 긴 낱말과 그 사이의 빈칸이 넉넉히 들어가요.
const MAX_TAIL_CONTEXT_BYTES: usize = 512;
/// 글을 가리키는 표시(`{{ref:1}}`)예요. 화면에는 카드로 보이고 글자로는 안 보여서 금칙어로 치지 않아요.
const REF_MARKER: &str = "{{ref:";
const REF_MARKER_LEN: usize = 9;
/// 표시가 있던 자리예요. 금칙어에는 들어갈 수 없는 글자라서(다듬을 때 빠져요) 아무것에도 안 걸려요.
const NOT_A_LETTER: char = '\0';

/// 걸린 낱말들이에요. 응답에 실으려고 꺼낼 때만 글자가 나오고, `{:?}`로 적히는 로그에는 개수만 남아요.
#[derive(Clone, PartialEq, Eq)]
pub struct BlockedWords(Vec<String>);

impl BlockedWords {
    pub fn new(words: Vec<String>) -> Self {
        BlockedWords(words)
    }

    pub fn as_slice(&self) -> &[String] {
        &self.0
    }

    pub fn into_words(self) -> Vec<String> {
        self.0
    }
}

impl fmt::Debug for BlockedWords {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "BlockedWords({})", self.0.len())
    }
}

/// 다듬은 글자 하나와 그 글자가 온 자리예요.
#[derive(Debug, Clone, Copy)]
struct Letter {
    c: char,
    /// 앞 글자와 사이가 떨어져 있어요.
    gap: bool,
    start: usize,
    end: usize,
}

/// 따로 적은 낱자를 어떻게 읽는지예요.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Jamo {
    /// NFKC 그대로, 이어진 낱자를 한 글자로 합쳐요.
    Joined,
    /// 적힌 대로 따로 둬요.
    Apart,
}

/// 화면에 아무것도 안 그려지는 글자예요 (유니코드의 `Default_Ignorable_Code_Point`와 제어 글자). 빈칸은 아니에요.
fn is_invisible(c: char) -> bool {
    (c.is_control() && !c.is_whitespace())
        || matches!(c as u32,
            0x00AD | 0x034F | 0x061C | 0x115F..=0x1160 | 0x17B4..=0x17B5 | 0x180B..=0x180F
            | 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x206F | 0x3164 | 0xFE00..=0xFE0F
            | 0xFEFF | 0xFFA0 | 0xFFF0..=0xFFFB | 0x1BCA0..=0x1BCA3 | 0x1D173..=0x1D17A
            | 0xE0000..=0xE0FFF)
}

/// 따로 적는 낱자예요 (키보드로 치는 것과 반각). 글자를 이루는 첫가끝 자모는 아니에요.
fn is_spelled_jamo(c: char) -> bool {
    matches!(c as u32, 0x3131..=0x318E | 0xFFA1..=0xFFDC)
}

/// 앞 글자와 합쳐지지 않고 새 글자를 여는지예요. 결합 표시와 첫가끝의 가운뎃소리 · 끝소리는 앞 글자에 붙어요.
fn opens_a_letter(c: char) -> bool {
    if c.is_ascii() {
        return true;
    }
    let first = std::iter::once(c).nfkd().next().unwrap_or(c);
    canonical_combining_class(first) == 0
        && is_nfc_quick(std::iter::once(first)) == IsNormalized::Yes
}

fn is_ref_marker(rest: &str) -> bool {
    let bytes = rest.as_bytes();
    rest.starts_with(REF_MARKER)
        && bytes.len() >= REF_MARKER_LEN
        && matches!(bytes[6], b'1'..=b'5')
        && &bytes[7..REF_MARKER_LEN] == b"}}"
}

/// 다듬는 중인 글이에요. 합쳐질 수 있는 글자들을 한 덩어리로 모아 함께 NFKC에 넣고, 나온 글자마다 그 덩어리의 자리를
/// 달아요. 덩어리는 앞 글자와 합쳐지지 않는 글자에서 시작해서, 이어 붙이면 글 전체를 한 번에 다듬은 것과 같아요.
struct Polishing {
    letters: Vec<Letter>,
    chunk: String,
    from: Range<usize>,
    gap: bool,
}

impl Polishing {
    fn close_chunk(&mut self) {
        if self.chunk.is_empty() {
            return;
        }
        let chunk = std::mem::take(&mut self.chunk);
        for c in chunk.nfkc().flat_map(char::to_lowercase) {
            if c.is_whitespace() {
                self.gap = true;
            } else if !is_invisible(c) {
                self.push(c, self.from.clone());
            }
        }
        // 그릇은 다시 써요.
        self.chunk = chunk;
        self.chunk.clear();
    }

    fn push(&mut self, c: char, from: Range<usize>) {
        self.letters.push(Letter {
            c,
            gap: std::mem::take(&mut self.gap),
            start: from.start,
            end: from.end,
        });
    }
}

fn polish(text: &str, jamo: Jamo) -> Vec<Letter> {
    let mut out = Polishing {
        letters: Vec::with_capacity(text.len() / 2),
        chunk: String::new(),
        from: 0..0,
        gap: false,
    };
    let mut skip_to = 0;
    let mut after_apart = false;
    for (at, c) in text.char_indices() {
        if at < skip_to || is_invisible(c) {
            continue;
        }
        if c == '{' && is_ref_marker(&text[at..]) {
            out.close_chunk();
            skip_to = at + REF_MARKER_LEN;
            out.push(NOT_A_LETTER, at..skip_to);
            continue;
        }
        let apart = jamo == Jamo::Apart && is_spelled_jamo(c);
        if apart || after_apart || opens_a_letter(c) {
            out.close_chunk();
        }
        after_apart = apart;
        if out.chunk.is_empty() {
            out.from.start = at;
        }
        out.chunk.push(c);
        out.from.end = at + c.len_utf8();
    }
    out.close_chunk();
    out.letters
}

/// 낱말 하나를 다듬은 것이에요. `gaps`의 비트 n은 n번째 글자 앞을 띄어 써도 된다는 뜻이에요.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Pattern {
    letters: Vec<char>,
    gaps: u64,
}

fn pattern(word: &str, jamo: Jamo) -> Option<Pattern> {
    let letters = polish(word, jamo);
    if letters.is_empty() || letters.len() > MAX_LETTERS {
        return None;
    }
    if letters.iter().any(|letter| letter.c == NOT_A_LETTER) {
        return None;
    }
    let gaps = letters
        .iter()
        .enumerate()
        .skip(1)
        .filter(|(_, letter)| letter.gap)
        .fold(0, |gaps, (at, _)| gaps | (1 << at));
    Some(Pattern {
        letters: letters.iter().map(|letter| letter.c).collect(),
        gaps,
    })
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Node {
    /// 글자 순서예요.
    next: Vec<(char, usize)>,
    /// 여기서 끝나는 낱말마다 띄어 써도 되는 자리예요.
    ends: Vec<u64>,
    /// 여기를 지나는 낱말 가운데 하나라도 띄어 써도 되는 자리예요.
    may_gap: u64,
}

/// 한 워크스페이스의 금칙어예요. 비어 있으면 아무것도 하지 않아요.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct WordFilter {
    /// 첫 글자부터 함께 쓰는 나무라서 낱말 수와 상관없이 글의 자리마다 길 하나만 따라가요.
    nodes: Vec<Node>,
}

/// 낱말이 로그에 적히지 않게 해요.
impl fmt::Debug for WordFilter {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "WordFilter(empty: {})", self.is_empty())
    }
}

impl WordFilter {
    /// 저장된 값에서 만들어요. 넣을 때 이미 걸렀으므로([`normalized_filter_words`]), 읽을 수 없는 것은 없는 것으로 쳐요.
    pub fn from_stored(stored: Option<&Value>) -> Self {
        let words = stored.and_then(Value::as_array);
        Self::new(words.into_iter().flatten().filter_map(Value::as_str))
    }

    pub fn new<'a>(words: impl IntoIterator<Item = &'a str>) -> Self {
        let mut filter = WordFilter::default();
        for word in words {
            let forms = [Jamo::Joined, Jamo::Apart].map(|jamo| pattern(word, jamo));
            for form in forms.into_iter().flatten().collect::<HashSet<_>>() {
                filter.add(&form);
            }
        }
        filter
    }

    fn add(&mut self, word: &Pattern) {
        if self.nodes.is_empty() {
            self.nodes.push(Node::default());
        }
        let mut at = 0;
        for &c in &word.letters {
            self.nodes[at].may_gap |= word.gaps;
            at = match self.nodes[at].next.binary_search_by_key(&c, |(c, _)| *c) {
                Ok(found) => self.nodes[at].next[found].1,
                Err(place) => {
                    let node = self.nodes.len();
                    self.nodes.push(Node::default());
                    self.nodes[at].next.insert(place, (c, node));
                    node
                }
            };
        }
        self.nodes[at].may_gap |= word.gaps;
        self.nodes[at].ends.push(word.gaps);
    }

    pub fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }

    /// 여기서 시작하는 가장 긴 금칙어가 몇 글자인지예요.
    fn longest_at(&self, letters: &[Letter]) -> Option<usize> {
        let (mut at, mut gaps, mut longest) = (0, 0u64, None);
        for (n, letter) in letters.iter().enumerate() {
            if n > 0 && letter.gap {
                // 깊이는 가장 긴 낱말을 넘지 않아서 자리마다 비트가 있어요.
                gaps |= 1u64.checked_shl(n as u32).unwrap_or(0);
            }
            let node = &self.nodes[at];
            let Ok(found) = node.next.binary_search_by_key(&letter.c, |(c, _)| *c) else {
                break;
            };
            at = node.next[found].1;
            let node = &self.nodes[at];
            if gaps & !node.may_gap != 0 {
                break;
            }
            if node.ends.iter().any(|allowed| gaps & !allowed == 0) {
                longest = Some(n + 1);
            }
        }
        longest
    }

    /// 걸린 자리들이에요. 시작한 순서이고 서로 겹칠 수 있어요.
    fn hits(&self, text: &str) -> Vec<Range<usize>> {
        if self.is_empty() {
            return Vec::new();
        }
        let mut hits = Vec::new();
        let mut look = |jamo| {
            let letters = polish(text, jamo);
            for start in 0..letters.len() {
                if let Some(long) = self.longest_at(&letters[start..]) {
                    hits.push(letters[start].start..letters[start + long - 1].end);
                }
            }
        };
        look(Jamo::Joined);
        if text.contains(is_spelled_jamo) {
            look(Jamo::Apart);
            hits.sort_by_key(|hit| (hit.start, std::cmp::Reverse(hit.end)));
        }
        hits
    }

    /// `text`에서 걸린 조각을 적힌 그대로 `found`에 더해요. 같은 조각은 한 번이고 [`MAX_BLOCKED_FRAGMENTS`]까지예요.
    pub fn collect_fragments(&self, text: &str, found: &mut Vec<String>) {
        let mut done = 0;
        for hit in self.hits(text) {
            if found.len() >= MAX_BLOCKED_FRAGMENTS {
                return;
            }
            if hit.start < done {
                continue;
            }
            done = hit.end;
            let fragment = &text[hit];
            if !found.iter().any(|known| known == fragment) {
                found.push(fragment.to_string());
            }
        }
    }

    /// 금칙어의 글자마다 [`MASK`]를 놓은 글이에요. 띄어쓰기는 그대로 두고, 걸린 것이 없으면 `None`이에요.
    pub fn masked(&self, text: &str) -> Option<String> {
        self.masked_after(text, 0)
    }

    /// 이어서 온 조각 `tail`만 따로 나갈 때예요. 앞의 `before`와 이어야 금칙어가 되는 것도 찾아서, 조각에 든 글자만 가려요.
    pub fn masked_tail(&self, before: &str, tail: &str) -> Option<String> {
        if self.is_empty() {
            return None;
        }
        let mut from = before.len().saturating_sub(MAX_TAIL_CONTEXT_BYTES);
        while !before.is_char_boundary(from) {
            from += 1;
        }
        let context = &before[from..];
        self.masked_after(&format!("{context}{tail}"), context.len())
    }

    /// `text`의 `from`부터를 가린 것이에요.
    fn masked_after(&self, text: &str, from: usize) -> Option<String> {
        let mut hits = self.hits(text);
        hits.retain(|hit| hit.end > from);
        if hits.is_empty() {
            return None;
        }
        let mut out = String::with_capacity(text.len() - from);
        let mut done = from;
        for hit in hits {
            if hit.end <= done {
                continue;
            }
            let from = hit.start.max(done);
            out.push_str(&text[done..from]);
            for c in text[from..hit.end].chars() {
                if c.is_whitespace() {
                    out.push(c);
                } else if !is_invisible(c) && (is_spelled_jamo(c) || opens_a_letter(c)) {
                    out.push(MASK);
                }
            }
            done = hit.end;
        }
        out.push_str(&text[done..]);
        Some(out)
    }
}

/// 설정에 넣을 목록이에요: 앞뒤의 빈칸을 떼고, 안의 여러 칸은 한 칸으로 줄여요. 어긋나면 까닭과 그 낱말을 돌려줘요.
pub(crate) fn normalized_filter_words(
    value: &Value,
) -> Result<Vec<String>, WorkspaceSettingsInvalid> {
    let Some(items) = value.as_array() else {
        return Err(WorkspaceSettingsInvalid::MessageWordFilterShape);
    };
    if items.len() > MAX_FILTER_WORDS {
        return Err(WorkspaceSettingsInvalid::MessageWordFilterCount);
    }
    let (mut words, mut known) = (Vec::with_capacity(items.len()), HashSet::new());
    for item in items {
        let Some(typed) = item.as_str() else {
            return Err(WorkspaceSettingsInvalid::MessageWordFilterShape);
        };
        let composed: String = typed.nfc().collect();
        let word = composed.split_whitespace().collect::<Vec<_>>().join(" ");
        let this = || BlockedWords::new(vec![word.clone()]);
        if word.chars().count() > MAX_FILTER_WORD_CHARS {
            return Err(WorkspaceSettingsInvalid::MessageWordTooLong(this()));
        }
        let letters = polish(&word, Jamo::Joined);
        if letters.len() > MAX_LETTERS {
            return Err(WorkspaceSettingsInvalid::MessageWordTooLong(this()));
        }
        let whole = letters
            .iter()
            .filter(|letter| letter.c != NOT_A_LETTER && canonical_combining_class(letter.c) == 0);
        if whole.count() < MIN_FILTER_WORD_LETTERS {
            return Err(WorkspaceSettingsInvalid::MessageWordTooShort(this()));
        }
        let Some(form) = pattern(&word, Jamo::Joined) else {
            return Err(WorkspaceSettingsInvalid::MessageWordFilterShape);
        };
        if !known.insert(form) {
            return Err(WorkspaceSettingsInvalid::MessageWordDuplicate(this()));
        }
        words.push(word);
    }
    Ok(words)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn caught(words: &[&str], text: &str) -> Vec<String> {
        let mut found = Vec::new();
        WordFilter::new(words.iter().copied()).collect_fragments(text, &mut found);
        found
    }

    fn masked(words: &[&str], text: &str) -> Option<String> {
        WordFilter::new(words.iter().copied()).masked(text)
    }

    /// ADR-0241 D8의 표 그대로예요: 조사가 붙어도, 대문자 · 전각 · 보이지 않는 글자를 섞어도 걸리고, 적힌 그대로 돌려줘요.
    #[test]
    fn a_word_is_found_however_it_is_dressed() {
        for (word, text, fragment) in [
            ("바보", "너 바보야", "바보"),
            ("바보", "바\u{200B}보야", "바\u{200B}보"),
            ("바보", "바\u{00AD}\u{2060}보", "바\u{00AD}\u{2060}보"),
            ("바보", "바\u{3164}보", "바\u{3164}보"),
            ("바보", "바\u{E0020}보", "바\u{E0020}보"),
            // 맥의 파일 이름처럼 첫가끝으로 풀어 적은 글이에요.
            (
                "바보",
                "\u{1107}\u{1161}\u{1107}\u{1169}!",
                "\u{1107}\u{1161}\u{1107}\u{1169}",
            ),
            ("\u{1107}\u{1161}\u{1107}\u{1169}", "바보!", "바보"),
            ("spam", "이건 SpAm이에요", "SpAm"),
            ("spam", "ＳＰＡＭ!", "ＳＰＡＭ"),
            ("ＳＰＡＭ", "spam", "spam"),
            (
                "spam",
                "\u{1D42C}\u{1D429}\u{1D41A}\u{1D426}",
                "\u{1D42C}\u{1D429}\u{1D41A}\u{1D426}",
            ),
            ("バカ", "ﾊﾞｶ!", "ﾊﾞｶ"),
            ("café", "CAFE\u{301} 가자", "CAFE\u{301}"),
            ("fix", "ﬁx", "ﬁx"),
            ("(주)", "㈜오르트", "㈜"),
        ] {
            assert_eq!(caught(&[word], text), [fragment], "{word} / {text}");
        }
        assert!(caught(&["바보"], "바다 보기").is_empty());
        assert!(caught(&["cafe"], "café").is_empty(), "다른 글자예요");
    }

    #[test]
    fn a_space_in_the_word_is_loose_and_a_space_in_the_text_is_not() {
        for text in [
            "월급도둑",
            "월급 도둑",
            "월급 \u{3000}\u{A0}  도둑",
            "월급\n도둑",
        ] {
            assert_eq!(caught(&["월급 도둑"], &format!("저 {text}이")), [text]);
        }
        assert!(caught(&["가지"], "그가 지금").is_empty());
        assert!(caught(&["월급도둑"], "월급 도둑").is_empty());
        assert!(caught(&["월급 도둑"], "월 급도둑").is_empty());
        // 글자가 같고 띄어 쓰는 자리만 다른 둘은 서로 다른 낱말이에요.
        let both = ["가나 다", "가 나다"];
        assert_eq!(caught(&both, "가 나다"), ["가 나다"]);
        assert_eq!(caught(&both, "가나 다"), ["가나 다"]);
        assert!(caught(&both, "가 나 다").is_empty());
    }

    /// 되돌리면: 낱자를 NFKC로만 읽으면 뒤에 붙은 낱자와 합쳐져서 첫 줄이 비어요.
    #[test]
    fn spelled_jamo_are_read_both_ways() {
        assert_eq!(caught(&["ㅅㅂ"], "아 ㅅㅂㅠㅠ"), ["ㅅㅂ"]);
        assert_eq!(caught(&["ㅅㅂ"], "ㅅㅂ"), ["ㅅㅂ"]);
        assert_eq!(caught(&["바보"], "ㅂㅏㅂㅗ야"), ["ㅂㅏㅂㅗ"]);
        assert_eq!(caught(&["ㅅㅂ"], "ﾡ ﾵﾲ"), ["ﾵﾲ"]);
        assert_eq!(
            masked(&["ㅅㅂ"], "아 ㅅㅂㅠㅠ").as_deref(),
            Some("아 ○○ㅠㅠ")
        );
    }

    /// 덩어리로 나눠 다듬어도 글 전체를 한 번에 다듬은 것과 글자까지 같아요.
    #[test]
    fn polishing_in_pieces_is_polishing_the_whole() {
        for text in [
            "그가 지금 ＡＢＣ ﾊﾟﾋﾟ ㈜ ﬁ ½",
            "\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF}",
            "e\u{323}\u{301} q\u{307}\u{323} \u{1E9B}\u{323} a\u{315}\u{300}\u{5AE}b",
            "\u{FDFA} \u{F900} \u{2126} \u{0344} \u{0958}",
            "ㅂㅏㅂㅗ 가\u{11A8} \u{AC00}\u{11A8}",
            "\u{9C7}\u{9BE} \u{1025}\u{102E} \u{3046}\u{3099}",
        ] {
            let pieces: String = polish(text, Jamo::Joined).iter().map(|l| l.c).collect();
            let whole: String = text
                .nfkc()
                .flat_map(char::to_lowercase)
                .filter(|c| !c.is_whitespace())
                .collect();
            assert_eq!(pieces, whole, "{text}");
        }
    }

    #[test]
    fn fragments_are_told_once_and_ten_at_most() {
        assert_eq!(
            caught(&["바보"], "바보 바보 바 보 바\u{200B}보"),
            ["바보", "바\u{200B}보"]
        );
        assert_eq!(
            caught(&["바보", "바보자기"], "바보자기"),
            ["바보자기"],
            "긴 쪽"
        );
        let words: Vec<String> = ('가'..='하')
            .step_by(100)
            .map(|c| format!("{c}{c}"))
            .collect();
        let words: Vec<&str> = words.iter().map(String::as_str).collect();
        assert!(words.len() > MAX_BLOCKED_FRAGMENTS);
        assert_eq!(
            caught(&words, &words.join(" ")),
            words[..MAX_BLOCKED_FRAGMENTS]
        );
    }

    #[test]
    fn a_mask_keeps_the_number_of_letters_and_everything_around() {
        for (text, out) in [
            ("월급 도둑이 왔다", "○○ ○○이 왔다"),
            ("월급도둑", "○○○○"),
            ("월\u{200B}급  도둑!", "○○  ○○!"),
            ("\u{110B}\u{116F}\u{11AF}급 도둑", "○○ ○○"),
            ("앞 월급도둑 뒤 월급 도둑", "앞 ○○○○ 뒤 ○○ ○○"),
        ] {
            assert_eq!(masked(&["월급 도둑"], text).as_deref(), Some(out), "{text}");
        }
        assert_eq!(
            masked(&["가나", "나다"], "가나다라").as_deref(),
            Some("○○○라"),
            "겹친 둘"
        );
        assert_eq!(masked(&["월급 도둑"], "월급날"), None);
        assert_eq!(masked(&[], "월급 도둑"), None);
    }

    #[test]
    fn a_piece_is_masked_with_what_came_before_it() {
        let filter = WordFilter::new(["월급 도둑"]);
        let tail = |before: &str, tail: &str| filter.masked_tail(before, tail);
        assert_eq!(tail("이 월급", " 도둑아").as_deref(), Some(" ○○아"));
        assert_eq!(
            tail("월급도둑", "이야"),
            None,
            "앞 조각에서 끝난 낱말이에요"
        );
        assert_eq!(tail("", "월급도둑").as_deref(), Some("○○○○"));
        let long = "가".repeat(MAX_TAIL_CONTEXT_BYTES);
        assert_eq!(tail(&format!("{long}월급"), "도둑").as_deref(), Some("○○"));
    }

    #[test]
    fn a_reference_marker_is_not_words() {
        assert!(caught(&["ref"], "{{ref:1}}").is_empty());
        assert_eq!(
            masked(&["ref", "바보"], "바보{{ref:1}}바보").as_deref(),
            Some("○○{{ref:1}}○○")
        );
        assert!(caught(&["가나"], "가{{ref:2}}나").is_empty());
        assert_eq!(caught(&["ref"], "{{ref:9}}"), ["ref"], "표시가 아니에요");
    }

    fn refused(value: Value) -> WorkspaceSettingsInvalid {
        normalized_filter_words(&value).expect_err("거절")
    }

    #[test]
    fn what_goes_into_the_list() {
        use WorkspaceSettingsInvalid as No;
        let told = |word: &str| BlockedWords::new(vec![word.to_string()]);
        assert_eq!(
            normalized_filter_words(&json!(["  월급   도둑 ", "월급도둑", "Spam"])),
            Ok(vec!["월급 도둑".into(), "월급도둑".into(), "Spam".into()]),
            "띄어 쓰는 자리가 다르면 걸리는 글도 달라서 둘이에요"
        );
        assert_eq!(refused(json!("바보")), No::MessageWordFilterShape);
        assert_eq!(refused(json!([7])), No::MessageWordFilterShape);
        for short in [
            "가",
            " 가 ",
            "",
            "  ",
            "가\u{200B}",
            "e\u{301}\u{302}",
            "ㅂㅏ",
            "{{ref:1}}",
        ] {
            assert!(
                matches!(refused(json!([short])), No::MessageWordTooShort(_)),
                "{short:?}"
            );
        }
        assert_eq!(
            refused(json!(["SPAM", "ｓpam"])),
            No::MessageWordDuplicate(told("ｓpam"))
        );
        assert_eq!(
            refused(json!(["월급 도둑", "월급  도둑"])),
            No::MessageWordDuplicate(told("월급 도둑"))
        );
        let twenty = "가".repeat(MAX_FILTER_WORD_CHARS);
        assert!(normalized_filter_words(&json!([twenty])).is_ok());
        let nfd: String = twenty.nfd().collect();
        assert_eq!(
            normalized_filter_words(&json!([nfd])),
            Ok(vec![twenty.clone()])
        );
        assert!(matches!(
            refused(json!([format!("{twenty}나")])),
            No::MessageWordTooLong(_)
        ));
        assert!(matches!(
            refused(json!(["\u{FDFA}".repeat(MAX_FILTER_WORD_CHARS)])),
            No::MessageWordTooLong(_)
        ));
    }

    #[test]
    fn words_do_not_reach_a_log() {
        let told = BlockedWords::new(vec!["비밀".into()]);
        for text in [
            format!("{told:?}"),
            format!("{:?}", WordFilter::new(["비밀"])),
            format!("{:?}", refused(json!(["비밀", "비밀"]))),
            refused(json!(["비밀", "비밀"])).to_string(),
        ] {
            assert!(!text.contains("비밀"), "{text}");
        }
    }

    /// 보낼 수 있는 가장 긴 글(요청 2 MiB)과 가득 찬 목록이에요. 시간을 적어 두고, 넉넉한 한도로 낱말 수만큼 느려지는
    /// 길만 막아요.
    #[test]
    fn the_longest_message_and_a_full_list() {
        const LONGEST: usize = 2 * 1024 * 1024;
        let worst: Vec<String> = (0..MAX_FILTER_WORDS)
            .map(|n| {
                format!(
                    "{}{}",
                    "a".repeat(18),
                    char::from_u32(0xAC00 + n as u32).unwrap()
                )
            })
            .collect();
        let plain: Vec<String> = (0..MAX_FILTER_WORDS as u32)
            .map(|n| {
                char::from_u32(0xB000 + n * 7)
                    .unwrap()
                    .to_string()
                    .repeat(20)
            })
            .collect();
        for (what, words, piece) in [
            (
                "보통 글",
                &plain,
                "오늘 회의에서 정한 것을 정리해서 올려 둘게요. ",
            ),
            ("낱자가 섞인 글", &plain, "넵 ㅋㅋㅋ 그럼 그렇게 해요 ㅠㅠ "),
            (
                "풀어 적은 한글",
                &plain,
                "\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF} ",
            ),
            ("가장 나쁜 글", &worst, "aaaaaaaaaaaaaaaa"),
        ] {
            let filter = WordFilter::new(words.iter().map(String::as_str));
            let text = piece.repeat(LONGEST / piece.len());
            let began = std::time::Instant::now();
            let found = filter.masked(&text);
            let took = began.elapsed();
            assert!(found.is_none(), "{what}");
            println!("{what}: {} 바이트, {took:?}", text.len());
            assert!(took.as_secs() < 20, "{what}: {took:?}");
        }
    }
}
