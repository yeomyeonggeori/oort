//! The shapes a person's invite takes in a message, for every test that looks at a copy of one (ADR-0243 D12).
//!
//! One list, `crates/momo-wire/tests/fixtures/invite_link_shapes.json`. The rule (`momo_wire::invite_link`) is held to
//! it, and so is each place that hands out a copy of a message's words: a place that stops asking the rule shows a code
//! in every one of these.

use momo_db::sqlx::types::JsonValue;
use sha2::{Digest, Sha256};

const LIST: &str = include_str!("../../momo-wire/tests/fixtures/invite_link_shapes.json");

/// Fewer than this many characters of a code in a row are any other text's.
const BY_CHANCE: usize = 6;

/// One shape with a code written into it.
#[derive(Debug, Clone)]
pub struct InviteShape {
    /// Its name in the list, and the length of the code.
    pub name: String,
    pub code: String,
    /// What a person posted.
    pub text: String,
    /// What a copy of it says.
    pub copy: String,
}

fn list() -> JsonValue {
    LIST.parse().expect("the list of shapes is JSON")
}

fn written(case: &JsonValue, key: &str, code: &str) -> String {
    let (head, tail) = code.split_at(9);
    case[key]
        .as_str()
        .unwrap_or_default()
        .replace("{code}", code)
        .replace("{head}", head)
        .replace("{tail}", tail)
}

fn cases(kind: &str, code: &str) -> Vec<InviteShape> {
    let list = list();
    let cases = list[kind].as_array().expect("a list of cases");
    let shape = |case: &JsonValue| InviteShape {
        name: format!("{} ({})", case["name"].as_str().expect("name"), code.len()),
        code: code.to_string(),
        text: written(case, "text", code),
        copy: written(case, "copy", code),
    };
    cases.iter().map(shape).collect()
}

fn codes() -> Vec<String> {
    let list = list();
    let codes = list["codes"].as_array().expect("codes");
    let codes = codes.iter().filter_map(JsonValue::as_str);
    codes.map(str::to_string).collect()
}

/// A code made up from `seed`: 32 characters as the server writes them, and no hexadecimal digit among them, so that no
/// id in an answer reads like a part of it.
pub fn made_up_code(seed: &[u8]) -> String {
    const LETTERS: &[u8] = b"GHIJKLMNOPQRSTUVWXYZghijklmnopqrstuvwxyz-_";
    let letter = |byte: &u8| char::from(LETTERS[usize::from(*byte) % LETTERS.len()]);
    Sha256::digest(seed).iter().map(letter).collect()
}

/// Every shape the app takes for an invite, with `code` in it.
pub fn invite_shapes_of(code: &str) -> Vec<InviteShape> {
    cases("masked", code)
}

/// Every shape the app takes for an invite, with each code of the list.
pub fn invite_shapes() -> Vec<InviteShape> {
    codes()
        .iter()
        .flat_map(|code| cases("masked", code))
        .collect()
}

/// What only looks like one, and stays as it is in a copy.
pub fn invite_lookalikes() -> Vec<InviteShape> {
    codes()
        .iter()
        .flat_map(|code| cases("kept", code))
        .collect()
}

/// What a copy says where the invite was.
pub fn invite_placeholder() -> String {
    let list = list();
    list["placeholder"]
        .as_str()
        .expect("placeholder")
        .to_string()
}

/// `text` with its percent escapes read once.
fn unescaped(text: &str) -> String {
    let mut out = Vec::with_capacity(text.len());
    let mut at = 0;
    while at < text.len() {
        let byte = text.as_bytes()[at];
        let escape = text.get(at + 1..at + 3).filter(|_| byte == b'%');
        match escape.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
            Some(read) => {
                out.push(read);
                at += 3;
            }
            None => {
                out.push(byte);
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Can enough of `code` be read in `text` to know it by? As it is, percent-encoded, or with characters nobody sees in it.
pub fn shows_code(text: &str, code: &str) -> bool {
    let seen: String = text
        .chars()
        .filter(|c| !matches!(c, '\u{200B}'..='\u{200F}' | '\u{2060}' | '\u{FEFF}'))
        .collect();
    let once = unescaped(&seen);
    let twice = unescaped(&once);
    let parts = 0..=code.len().saturating_sub(BY_CHANCE);
    parts.map(|from| &code[from..from + BY_CHANCE]).any(|part| {
        [&seen, &once, &twice]
            .iter()
            .any(|text| text.contains(part))
    })
}

/// The names of the shapes that leave their code in the copy `copy_of` makes of a message, for a test to find empty. The
/// words in front of the invite have to be in the copy: a copy that says nothing hides everything.
pub fn shapes_shown_by(copy_of: impl Fn(&str) -> String) -> Vec<String> {
    let mut shown = Vec::new();
    for shape in invite_shapes() {
        let copy = copy_of(&format!("앞말 {} 뒷말", shape.text));
        assert!(copy.contains("앞말"), "{}: {copy}", shape.name);
        if shows_code(&copy, &shape.code) {
            shown.push(shape.name);
        }
    }
    shown
}
