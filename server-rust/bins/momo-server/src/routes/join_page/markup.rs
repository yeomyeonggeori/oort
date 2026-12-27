//! The one place a value gets into the page (ADR-0243 D2, #4253).
//!
//! A workspace's name, its maker's, the address the page was asked at and the code of the invite are other people's words.
//! They are text and nothing else, whichever of three places they go to: an element, a quoted attribute, and the JSON the
//! script reads. [`Markup`] is what may be sent as it is, and there is no way to make one out of such a word but
//! [`fill`] and [`json`]; a template is `&'static str`, so a word cannot be one.

use unicode_properties::{GeneralCategory, GeneralCategoryGroup, UnicodeGeneralCategory as _};

/// A piece of the page that is sent as it is.
#[derive(Clone)]
pub struct Markup(String);

impl Markup {
    /// Our own words, in this source.
    pub fn ours(text: &'static str) -> Markup {
        Markup(text.to_string())
    }

    /// The stylesheet and the script, put together out of the files beside this one ([`super::sheet`]).
    pub(super) fn assembled(text: String) -> Markup {
        Markup(text)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_string(self) -> String {
        self.0
    }
}

/// What goes into a place of a template.
#[derive(Clone, Copy)]
pub enum Value<'a> {
    /// Words: written as text, in an element or in a quoted attribute.
    Text(&'a str),
    Markup(&'a Markup),
}

/// `template` with every `{name}` in it replaced by the value of that name. One pass: what a value says is not read again.
pub fn fill(template: &'static str, values: &[(&str, Value<'_>)]) -> Markup {
    let mut out = String::with_capacity(template.len() + 512);
    let mut rest = template;
    while let Some((before, after)) = rest.split_once('{') {
        out.push_str(before);
        let (name, after) = after.split_once('}').unwrap_or((after, ""));
        match values.iter().find(|(known, _)| *known == name) {
            Some((_, Value::Text(text))) => escape(text, &mut out),
            Some((_, Value::Markup(markup))) => out.push_str(markup.as_str()),
            None => debug_assert!(false, "no value for {name}"),
        }
        rest = after;
    }
    out.push_str(rest);
    Markup(out)
}

/// The five characters that mean something to HTML, in an element or in a quoted attribute, as references.
fn escape(text: &str, out: &mut String) {
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
}

/// `value` as JSON inside a `<script type="application/json">`. References are not read in there, so what could close the
/// element or open a comment is written as JSON escapes, and with it the two line ends an older reader of JSON trips over.
pub fn json(value: &serde_json::Value) -> Markup {
    let mut out = String::new();
    for c in value.to_string().chars() {
        match c {
            '<' => out.push_str("\\u003c"),
            '>' => out.push_str("\\u003e"),
            '&' => out.push_str("\\u0026"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c => out.push(c),
        }
    }
    Markup(out)
}

// ---------------------------------------------------------------------------
// names
// ---------------------------------------------------------------------------

/// How much of a name is shown (ADR-0243 D2), in what a reader takes for one character.
pub const NAME_LONGEST: usize = 40;

/// How many characters of the database one of those may be made of. A family of four in four skin tones is eleven;
/// a letter under a hundred accents is somebody trying to paint over the page.
const ONE_CHARACTER_LONGEST: usize = 16;

/// The joiner that makes one picture out of several.
const JOINER: char = '\u{200D}';
/// "As a picture", behind a character that is also a letter-like sign.
const AS_PICTURE: char = '\u{FE0F}';
/// A cell of Braille with no dot in it: a symbol that looks like a space.
const BLANK_BRAILLE: char = '\u{2800}';

/// A name as the page and the card show it (ADR-0243 D2): one line, without the control characters and those nobody sees,
/// and at most [`NAME_LONGEST`] characters, never cut through the middle of one. Empty when nothing is left of it.
///
/// Of the characters nobody sees two stay, and only where they are part of what is seen: the joiner between two pictures
/// and the sign that a picture is one. Without them a family of four is four people in a row.
pub fn shown_name(raw: &str) -> String {
    let mut shown: Vec<char> = Vec::new();
    // White space waits for something to stand in front of.
    let mut gap = false;
    let mut length = 0;
    let mut in_this_one = 0;
    let mut raw = raw.chars().peekable();
    while let Some(c) = raw.next() {
        if c.is_whitespace() || c == BLANK_BRAILLE {
            gap = !shown.is_empty();
            continue;
        }
        let before = shown.last().copied().filter(|_| !gap);
        let stays = match c {
            JOINER => {
                before.is_some_and(is_picture_so_far)
                    && raw.peek().is_some_and(|next| is_picture(*next))
            }
            AS_PICTURE => before.is_some_and(is_picture),
            c => !is_unseen(c),
        };
        if !stays {
            continue;
        }
        if !gap && goes_with(&shown, c) {
            in_this_one += 1;
            if in_this_one <= ONE_CHARACTER_LONGEST {
                shown.push(c);
            }
            continue;
        }
        length += 1 + usize::from(gap);
        if length > NAME_LONGEST {
            shown.push('…');
            break;
        }
        if gap {
            shown.push(' ');
        }
        shown.push(c);
        gap = false;
        in_this_one = 1;
    }
    shown.into_iter().collect()
}

fn is_unseen(c: char) -> bool {
    momo_wire::report_text::is_unsafe_char(c) || c.general_category() == GeneralCategory::Format
}

fn is_picture(c: char) -> bool {
    c.general_category() == GeneralCategory::OtherSymbol && c != BLANK_BRAILLE
}

fn is_skin_tone(c: char) -> bool {
    matches!(c, '\u{1F3FB}'..='\u{1F3FF}')
}

/// The last character of something that was a picture until now.
fn is_picture_so_far(c: char) -> bool {
    is_picture(c) || is_skin_tone(c) || c == AS_PICTURE
}

/// Is `c` part of the character `shown` ends with? The part of Unicode's rule for that (UAX #29) that names meet:
/// marks, joined pictures and skin tones, flags, and the letters a Mac takes Hangul apart into.
fn goes_with(shown: &[char], c: char) -> bool {
    let Some(before) = shown.last().copied() else {
        return false;
    };
    c.general_category_group() == GeneralCategoryGroup::Mark
        || matches!(c, JOINER | AS_PICTURE)
        || is_skin_tone(c)
        || before == JOINER
        // Two of these letters are a flag, so the third begins the next one.
        || (is_flag_letter(c)
            && shown.iter().rev().take_while(|c| is_flag_letter(**c)).count() % 2 == 1)
        || matches!(
            (jamo(before), jamo(c)),
            (Some(Jamo::Lead), Some(Jamo::Lead | Jamo::Vowel | Jamo::Open | Jamo::Closed))
                | (Some(Jamo::Vowel | Jamo::Open), Some(Jamo::Vowel | Jamo::Tail))
                | (Some(Jamo::Tail | Jamo::Closed), Some(Jamo::Tail))
        )
}

fn is_flag_letter(c: char) -> bool {
    matches!(c, '\u{1F1E6}'..='\u{1F1FF}')
}

/// What a letter is in the making of one block of Hangul.
enum Jamo {
    Lead,
    Vowel,
    Tail,
    /// A block without a final consonant, and one with it.
    Open,
    Closed,
}

fn jamo(c: char) -> Option<Jamo> {
    match c {
        '\u{1100}'..='\u{115F}' | '\u{A960}'..='\u{A97C}' => Some(Jamo::Lead),
        '\u{1160}'..='\u{11A7}' | '\u{D7B0}'..='\u{D7C6}' => Some(Jamo::Vowel),
        '\u{11A8}'..='\u{11FF}' | '\u{D7CB}'..='\u{D7FB}' => Some(Jamo::Tail),
        '가'..='힣' if (u32::from(c) - u32::from('가')) % 28 == 0 => Some(Jamo::Open),
        '가'..='힣' => Some(Jamo::Closed),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// What somebody would write into a name to get out of the place it is put in.
    const NASTY: &str = r#"</script><script>alert(1)</script>"' onload=x &lt; <!-- \"#;

    #[test]
    fn a_value_is_text_in_an_element_and_in_an_attribute() {
        let made = fill(
            r#"<a title="{name}">{name}</a>"#,
            &[("name", Value::Text(NASTY))],
        );
        let text = "&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39; onload=x &amp;lt; &lt;!-- \\";
        assert_eq!(made.as_str(), format!(r#"<a title="{text}">{text}</a>"#));
    }

    #[test]
    fn what_a_value_says_is_not_read_as_a_template() {
        let ours = Markup::ours("<b>{other}</b>");
        let made = fill(
            "{one}·{two}·{ours}",
            &[
                ("one", Value::Text("{two}")),
                ("two", Value::Text("2")),
                ("ours", Value::Markup(&ours)),
            ],
        );
        assert_eq!(made.as_str(), "{two}·2·<b>{other}</b>");
    }

    #[test]
    fn a_value_in_the_json_neither_closes_the_element_nor_opens_a_comment() {
        let value = json!({ "name": format!("{NASTY}\u{2028}\u{2029}") });
        let made = super::json(&value);
        for forbidden in ['<', '>', '&', '\u{2028}', '\u{2029}'] {
            assert!(
                !made.as_str().contains(forbidden),
                "{forbidden:?}: {}",
                made.as_str()
            );
        }
        let read: serde_json::Value = serde_json::from_str(made.as_str()).expect("still JSON");
        assert_eq!(read, value);
    }

    #[test]
    fn a_name_is_one_line_and_says_nothing_nobody_sees() {
        for (raw, shown) in [
            ("  아침상자  ", "아침상자"),
            ("아침\n상자", "아침 상자"),
            ("아침\r\n\t 상자", "아침 상자"),
            ("a\u{00A0}\u{3000}\u{2028}b", "a b"),
            ("a\u{0000}\u{0007}\u{001B}[31mb", "a[31mb"),
            // Direction: an override turns the words around, an isolate hides where they end.
            ("\u{202E}moc.live\u{202C}", "moc.live"),
            ("\u{2066}a\u{2069}\u{200F}\u{061C}b", "ab"),
            // Nothing to see: zero width, fillers, tags, a blank Braille cell.
            ("a\u{200B}\u{FEFF}\u{2060}\u{00AD}b", "ab"),
            ("\u{3164}\u{115F}\u{FFA0}a", "a"),
            ("a\u{E0061}\u{E007F}b", "ab"),
            ("a\u{2800}\u{2800}b", "a b"),
            // The two that belong to a picture are nothing between letters.
            ("가\u{200D}나\u{FE0F}다", "가나다"),
            ("a\u{200D}", "a"),
            ("\u{200D}\u{FE0F}", ""),
            ("🌱\u{200D}\u{2800}\u{200D}🌱\u{200D}", "🌱 🌱"),
            ("\u{202E}\u{200B} \n", ""),
        ] {
            assert_eq!(shown_name(raw), shown, "{raw:?}");
        }
    }

    #[test]
    fn a_joined_picture_stays_one() {
        for name in [
            "👨\u{200D}👩\u{200D}👧\u{200D}👦 가족",
            "🏳\u{FE0F}\u{200D}🌈",
            "👩🏽\u{200D}🚀",
            "❤\u{FE0F}\u{200D}🔥 팀",
            "☀\u{FE0F}",
            "🇰🇷🇫🇷",
        ] {
            assert_eq!(shown_name(name), name);
        }
    }

    #[test]
    fn a_name_is_cut_at_forty_characters_and_never_through_one() {
        assert_eq!(shown_name(&"가".repeat(40)), "가".repeat(40));
        assert_eq!(shown_name(&"가".repeat(41)), "가".repeat(40) + "…");
        // Whatever is one character to a reader counts as one and stays whole at the cut.
        for one in [
            "👨\u{200D}👩\u{200D}👧\u{200D}👦",
            "🇰🇷",
            "👍🏽",
            "❤\u{FE0F}",
            "e\u{0301}",
            "\u{1112}\u{1161}\u{11AB}",
            "각\u{11A8}",
        ] {
            assert_eq!(shown_name(&one.repeat(40)), one.repeat(40), "{one}");
            assert_eq!(shown_name(&one.repeat(41)), one.repeat(40) + "…", "{one}");
        }
        for (raw, shown) in [
            (format!("{} b", "a".repeat(40)), "a".repeat(40) + "…"),
            (format!("{} b", "a".repeat(39)), "a".repeat(39) + "…"),
            (format!("{} b", "a".repeat(38)), "a".repeat(38) + " b"),
            (format!("{}  \u{200B}", "a".repeat(40)), "a".repeat(40)),
        ] {
            assert_eq!(shown_name(&raw), shown, "{raw}");
        }
    }

    #[test]
    fn a_letter_under_a_heap_of_accents_stays_a_letter() {
        let heap = format!("a{}b", "\u{0301}".repeat(5_000));
        let shown = shown_name(&heap);
        assert_eq!(shown, format!("a{}b", "\u{0301}".repeat(15)));
    }
}
