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
use std::ops::{ControlFlow, Range};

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
/// 한 번에 들고 있는 다듬은 글자 수예요. 글이 길어도 이만큼씩만 펼쳐요.
const BATCH_LETTERS: usize = 4096;
/// 조각을 가릴 때 돌아보는 앞 글의 글자 수예요. 빈칸과 안 보이는 글자는 세지 않아요. 낱자로 풀어 적으면 한 글자가 셋까지라서
/// 가장 긴 낱말의 세 배예요.
const MAX_TAIL_LETTERS: usize = 3 * MAX_LETTERS;
/// 글을 가리키는 표시(`{{ref:1}}`)예요. 에이전트의 본문에서만 화면에 카드로 보여서, 그때만
/// 글자로 치지 않아요([`Marks`]).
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

/// `{{ref:1}}`을 어떻게 읽는지예요.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Marks {
    /// 에이전트의 본문이에요. 카드가 되는 자리라 글자가 아니에요.
    Cards,
    /// 사람의 글과 카드의 말이에요. 적힌 글자가 그대로 보여요.
    Letters,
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

/// 글자를 하나 읽는 자리마다 화면에도 한 글자예요. 안 보이는 글자와 앞 글자에 붙는 글자는 아니에요.
fn is_seen_alone(c: char) -> bool {
    !is_invisible(c) && (is_spelled_jamo(c) || opens_a_letter(c))
}

/// 다듬는 중인 글이에요. 합쳐질 수 있는 글자들을 한 덩어리로 모아 함께 NFKC에 넣고, 나온 글자마다 그 덩어리의 자리를
/// 달아 `told`에 넘겨요. 덩어리는 앞 글자와 합쳐지지 않는 글자에서 시작해서, 이어 붙이면 글 전체를 한 번에 다듬은 것과 같아요.
struct Polishing<'f, F> {
    told: &'f mut F,
    chunk: String,
    from: Range<usize>,
    gap: bool,
}

impl<F: FnMut(Letter) -> ControlFlow<()>> Polishing<'_, F> {
    fn close_chunk(&mut self) -> ControlFlow<()> {
        if self.chunk.is_empty() {
            return ControlFlow::Continue(());
        }
        let chunk = std::mem::take(&mut self.chunk);
        for c in chunk.nfkc().flat_map(char::to_lowercase) {
            if c.is_whitespace() {
                self.gap = true;
            } else if !is_invisible(c) {
                self.tell(c, self.from.clone())?;
            }
        }
        // 그릇은 다시 써요.
        self.chunk = chunk;
        self.chunk.clear();
        ControlFlow::Continue(())
    }

    fn tell(&mut self, c: char, from: Range<usize>) -> ControlFlow<()> {
        (self.told)(Letter {
            c,
            gap: std::mem::take(&mut self.gap),
            start: from.start,
            end: from.end,
        })
    }
}

/// 다듬은 글자를 차례로 `told`에 넘겨요. `told`가 그만하라면 글의 나머지는 읽지 않아요.
fn polish(
    text: &str,
    jamo: Jamo,
    marks: Marks,
    told: &mut impl FnMut(Letter) -> ControlFlow<()>,
) -> ControlFlow<()> {
    let mut out = Polishing {
        told,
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
        if c == '{' && marks == Marks::Cards && is_ref_marker(&text[at..]) {
            out.close_chunk()?;
            skip_to = at + REF_MARKER_LEN;
            out.tell(NOT_A_LETTER, at..skip_to)?;
            continue;
        }
        let apart = jamo == Jamo::Apart && is_spelled_jamo(c);
        if apart || after_apart || opens_a_letter(c) {
            out.close_chunk()?;
        }
        after_apart = apart;
        if out.chunk.is_empty() {
            out.from.start = at;
        }
        out.chunk.push(c);
        out.from.end = at + c.len_utf8();
    }
    out.close_chunk()
}

/// 짧은 글(금칙어 하나)을 통째로 다듬은 것이에요.
fn polished(text: &str, jamo: Jamo) -> Vec<Letter> {
    let mut letters = Vec::new();
    let _ = polish(text, jamo, Marks::Letters, &mut |letter| {
        letters.push(letter);
        ControlFlow::Continue(())
    });
    letters
}

/// 이 글을 읽는 법이에요. 낱자가 있으면 둘이에요.
fn readings(text: &str) -> &'static [Jamo] {
    if text.contains(is_spelled_jamo) {
        &[Jamo::Joined, Jamo::Apart]
    } else {
        &[Jamo::Joined]
    }
}

/// 이미 나간 글 가운데 다음 조각과 이어 봐야 하는 끝이에요 ([`WordFilter::masked_tail`]의 `before`). 띄어쓰기가 아무리 길어도
/// 가장 긴 낱말이 들어가요.
pub fn tail_context(before: &str) -> &str {
    let mut letters = 0;
    for (at, c) in before.char_indices().rev() {
        if !c.is_whitespace() && is_seen_alone(c) {
            letters += 1;
            if letters == MAX_TAIL_LETTERS {
                return &before[at..];
            }
        }
    }
    before
}

/// 낱말 하나를 다듬은 것이에요. `gaps`의 비트 n은 n번째 글자 앞을 띄어 써도 된다는 뜻이에요.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Pattern {
    letters: Vec<char>,
    gaps: u64,
}

fn pattern(word: &str, jamo: Jamo) -> Option<Pattern> {
    let letters = polished(word, jamo);
    if letters.is_empty() || letters.len() > MAX_LETTERS {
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

    /// 걸린 자리를 시작한 순서로 `told`에 넘겨요. 겹칠 수 있어요. 글을 조금씩 펼쳐서 보고, `told`가 그만하라면 거기서 멈춰요.
    fn scan(
        &self,
        text: &str,
        jamo: Jamo,
        marks: Marks,
        told: &mut impl FnMut(Range<usize>) -> ControlFlow<()>,
    ) {
        if self.is_empty() {
            return;
        }
        let mut look = |letters: &[Letter], starts: usize| {
            for start in 0..starts {
                if let Some(long) = self.longest_at(&letters[start..]) {
                    told(letters[start].start..letters[start + long - 1].end)?;
                }
            }
            ControlFlow::Continue(())
        };
        let mut held = Vec::new();
        let all = polish(text, jamo, marks, &mut |letter| {
            held.push(letter);
            // 마지막 자리에서 시작하는 가장 긴 낱말까지 들어와 있어요.
            if held.len() == BATCH_LETTERS + MAX_LETTERS {
                look(&held, BATCH_LETTERS)?;
                held.drain(..BATCH_LETTERS);
            }
            ControlFlow::Continue(())
        });
        if all.is_continue() {
            let _ = look(&held, held.len());
        }
    }

    /// 사람의 글에서 걸린 조각을 적힌 그대로 `found`에 더해요. 같은 조각은 한 번이고, [`MAX_BLOCKED_FRAGMENTS`]개를 찾으면 글의
    /// 나머지는 보지 않아요.
    pub fn collect_fragments(&self, text: &str, found: &mut Vec<String>) {
        let wanted = MAX_BLOCKED_FRAGMENTS.saturating_sub(found.len());
        if self.is_empty() || wanted == 0 {
            return;
        }
        let mut hits: Vec<Range<usize>> = Vec::new();
        for &jamo in readings(text) {
            let (first, mut done) = (hits.len(), 0);
            self.scan(text, jamo, Marks::Letters, &mut |hit| {
                if hit.start >= done {
                    done = hit.end;
                    let fragment = &text[hit.clone()];
                    let known = found.iter().any(|known| known == fragment)
                        || hits[first..]
                            .iter()
                            .any(|old| &text[old.clone()] == fragment);
                    if !known {
                        hits.push(hit);
                    }
                }
                if hits.len() - first == wanted {
                    return ControlFlow::Break(());
                }
                ControlFlow::Continue(())
            });
        }
        hits.sort_by_key(|hit| (hit.start, std::cmp::Reverse(hit.end)));
        let mut done = 0;
        for hit in hits {
            if found.len() == MAX_BLOCKED_FRAGMENTS {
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

    /// 카드에 보이는 말에서 금칙어의 글자마다 [`MASK`]를 놓은 것이에요. 띄어쓰기는 그대로 두고, 걸린 것이 없으면 `None`이에요.
    pub fn masked(&self, text: &str) -> Option<String> {
        self.masked_after(text, 0, Marks::Letters)
    }

    /// 에이전트의 본문을 가린 것이에요. 글을 가리키는 표시(`{{ref:1}}`)는 카드가 되는 자리라 그대로 둬요.
    pub fn masked_body(&self, text: &str) -> Option<String> {
        self.masked_after(text, 0, Marks::Cards)
    }

    /// 에이전트의 본문이 이어서 나갈 때, 조각 `tail`을 가린 것이에요. 이미 나간 글의 끝 `before`([`tail_context`])와 이어야 금칙어가
    /// 되는 것도 찾아서, 조각에 든 글자만 가려요.
    pub fn masked_tail(&self, before: &str, tail: &str) -> Option<String> {
        if self.is_empty() {
            return None;
        }
        self.masked_after(&format!("{before}{tail}"), before.len(), Marks::Cards)
    }

    /// `text`의 `from`부터를 가린 것이에요.
    fn masked_after(&self, text: &str, from: usize, marks: Marks) -> Option<String> {
        if self.is_empty() {
            return None;
        }
        let mut hits: Vec<Range<usize>> = Vec::new();
        for &jamo in readings(text) {
            self.scan(text, jamo, marks, &mut |hit| {
                match hits.last_mut() {
                    _ if hit.end <= from => {}
                    // 이어진 자리는 하나로 들어요.
                    Some(last) if (last.start..=last.end).contains(&hit.start) => {
                        last.end = last.end.max(hit.end);
                    }
                    _ => hits.push(hit),
                }
                ControlFlow::Continue(())
            });
        }
        hits.sort_by_key(|hit| (hit.start, std::cmp::Reverse(hit.end)));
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
                } else if is_seen_alone(c) {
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
        let letters = polished(&word, Jamo::Joined);
        if letters.len() > MAX_LETTERS {
            return Err(WorkspaceSettingsInvalid::MessageWordTooLong(this()));
        }
        let whole = letters
            .iter()
            .filter(|letter| canonical_combining_class(letter.c) == 0);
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
            let pieces: String = polished(text, Jamo::Joined).iter().map(|l| l.c).collect();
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
        assert_eq!(tail("", "바보{{ref:1}}"), None);
    }

    /// 되돌리면: 앞말을 바이트로 자르면 긴 띄어쓰기 뒤에서 낱말의 앞쪽을 잃어요.
    #[test]
    fn what_came_before_is_counted_in_letters() {
        let filter = WordFilter::new(["월급 도둑"]);
        for gap in [" ".repeat(5_000), " \u{200B}".repeat(3_000), "\n".into()] {
            let before = format!("{}월급{gap}", "가".repeat(5_000));
            let context = tail_context(&before);
            assert!(context.len() < before.len() - 10_000, "앞은 놓아요");
            assert_eq!(filter.masked_tail(context, "도둑").as_deref(), Some("○○"));
        }
        // 스무 글자를 낱자로 풀어 적어도 들어가요.
        let word = "가".repeat(20);
        let spelled = "ㄱㅏ".repeat(20);
        let (before, last) = spelled.split_at(spelled.len() - 3);
        let before = format!("{}{before}", "나".repeat(500));
        let filter = WordFilter::new([word.as_str()]);
        let masked = filter.masked_tail(tail_context(&before), last);
        assert_eq!(masked.as_deref(), Some("○"));
    }

    /// 되돌리면: 표시를 어디서나 건너뛰면 사람이 적어 그대로 보이는 글자가 안 걸려요.
    #[test]
    fn a_reference_marker_is_a_card_in_an_agents_body_only() {
        assert_eq!(caught(&["ref"], "{{ref:1}}"), ["ref"]);
        assert_eq!(
            masked(&["ref"], "{{ref:1}}").as_deref(),
            Some("{{○○○:1}}"),
            "카드의 말"
        );
        let body =
            |words: &[&str], text: &str| WordFilter::new(words.iter().copied()).masked_body(text);
        assert_eq!(
            body(&["ref", "바보"], "바보{{ref:1}}바보").as_deref(),
            Some("○○{{ref:1}}○○")
        );
        assert_eq!(body(&["가나"], "가{{ref:2}}나"), None);
        assert_eq!(
            body(&["ref"], "{{ref:9}}").as_deref(),
            Some("{{○○○:9}}"),
            "표시가 아니에요"
        );
    }

    /// 나눠 펼쳐도 통째로 본 것과 같아요. 되돌리면: 묶음의 끝에 걸친 낱말을 놓쳐요.
    #[test]
    fn a_word_across_two_batches_is_found() {
        let word = "나".repeat(20);
        for before in BATCH_LETTERS - 25..BATCH_LETTERS + 5 {
            let text = format!("{}{word}", "가".repeat(before));
            let hidden = format!("{}{}", "가".repeat(before), "○".repeat(20));
            assert_eq!(masked(&[&word], &text), Some(hidden), "{before}");
            assert_eq!(caught(&[&word], &text), [word.as_str()], "{before}");
        }
    }

    /// 되돌리면: 걸린 자리를 모두 모은 뒤에 열 개로 줄이면 가장 긴 글을 끝까지 읽어요.
    #[test]
    fn ten_fragments_are_enough() {
        const LONGEST: usize = 2 * 1024 * 1024;
        // 열 개를 찾은 뒤의 글은 읽지 않아요.
        let words: Vec<String> = (0..MAX_BLOCKED_FRAGMENTS as u32)
            .map(|n| char::from_u32(0xAC00 + n).unwrap().to_string().repeat(2))
            .collect();
        let filter = WordFilter::new(words.iter().map(String::as_str));
        let text = format!("{}{}", words.join(" "), " 그리고".repeat(LONGEST / 10));
        let timed = |text: &str| {
            let began = std::time::Instant::now();
            assert_eq!(
                caught(&words.iter().map(String::as_str).collect::<Vec<_>>(), text),
                words
            );
            began.elapsed()
        };
        let (long, whole) = (timed(&text), {
            let began = std::time::Instant::now();
            assert!(filter.masked(&text).is_some());
            began.elapsed()
        });
        println!("열 개에서 멈추기 {long:?}, 끝까지 {whole:?}");
        assert!(long * 3 < whole, "{long:?} / {whole:?}");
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
