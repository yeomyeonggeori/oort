//! What an agent outside this server writes for people to read carries no key of oort (ADR-0162 증보 22 WK4, #8092).
//!
//! Such an agent holds keys and addresses of oort: its own bearer, the address that wakes it, an invite's code. One that
//! pastes its script, or the headers of a request that failed, shows them to everybody in the room, and to everybody
//! who joins it later. So the server takes them out **before the words are stored**: what is not in the row is in no
//! timeline, no push, no search, no realtime frame and no audit either.
//!
//! Such an agent has one door, `agent_port_tools::execute`, and every call is cleaned there, whatever the tool and however
//! deep the word ([`take_keys_out`]): a tool or an argument that does not exist yet is covered too. Two things are not
//! touched there:
//!
//! | argument | why |
//! |---|---|
//! | `handle` · `leaseHandle` · `cursor` | the server sealed them and reads them back; nobody is shown one |
//! | `body` of `oort_message_post` and `oort_run_complete` | it may go to a 1:1, so it is cleaned where the room is known ([`without_keys_in_tx`]) |
//!
//! The `error` of a run has an older sweep behind this one (`agent_gateway::sanitized_gateway_error`), for the keys of
//! others as well.
//!
//! A few arguments take no bracket (a branch, a card nobody asked for). There the mark does not stand in for the key: the
//! call is refused.
//!
//! **One key stays: the pairing code in a 1:1.** A person approved it, and handing it over there is what the agent was
//! asked to do. In any other room it goes as well.
//!
//! The shape is `momo_wire::oort_envelope`'s, so a key that does not exist yet is known here too. An address is not
//! removed, its key is: `…/v1/agent-wake?k=[접속 열쇠]`.

use momo_auth::HOSTED_PAIRING_PREFIX;
use momo_db::{DbError, PgConnection};
use momo_mcp::{TOOL_MESSAGE_POST, TOOL_RUN_COMPLETE};
use momo_messaging::is_one_to_one_in_tx;
use momo_wire::oort_envelope::{contains_oort_envelope, mask_oort_envelopes_but, oort_envelopes};
use serde_json::Value;
use uuid::Uuid;

/// What stands where a key stood.
pub const KEY_TAKEN_OUT: &str = "[접속 열쇠]";

/// Is there anything to take out? Asked of every string of a call, a picture's bytes among them.
fn holds_a_key(text: &str) -> bool {
    text.contains("momo")
        && (contains_oort_envelope(text) || contains_oort_envelope(&as_markdown_shows(text).0))
}

/// `text` as Markdown shows it, and where in `text` each byte of that stands. A stroke before punctuation is not shown
/// (`momo\_wake\_v1\.a\-b`), so a key written that way is there for everybody to read.
fn as_markdown_shows(text: &str) -> (String, Vec<usize>) {
    let (mut shown, mut at) = (String::with_capacity(text.len()), Vec::new());
    let mut signs = text.char_indices().peekable();
    while let Some((from, sign)) = signs.next() {
        let next = signs.peek();
        if sign == '\\' && next.is_some_and(|(_, next)| next.is_ascii_punctuation()) {
            continue;
        }
        shown.push(sign);
        at.extend(from..from + sign.len_utf8());
    }
    (shown, at)
}

/// `text` with oort's keys taken out, for a room where `one_to_one` says whether it is a 1:1.
fn without_keys(text: &str, one_to_one: bool) -> String {
    let stays = |key: &str| {
        one_to_one
            && key
                .strip_prefix(HOSTED_PAIRING_PREFIX)
                .is_some_and(|rest| rest.starts_with('.'))
    };
    // The keys as they are shown, strokes and all. Every other stroke of the text stays: a script is full of them.
    let (shown, at) = as_markdown_shows(text);
    let (mut out, mut from) = (String::with_capacity(text.len()), 0);
    for key in oort_envelopes(&shown).filter(|key| !stays(&shown[key.clone()])) {
        out.push_str(&text[from..at[key.start]]);
        out.push_str(KEY_TAKEN_OUT);
        from = at[key.end - 1] + 1;
    }
    out.push_str(&text[from..]);
    // And as they are written, were one there only that way.
    mask_oort_envelopes_but(&out, KEY_TAKEN_OUT, stays)
}

/// The words of a message about to be stored in `channel_id`, with oort's keys taken out. Words without one are not touched
/// and nothing is asked of the database.
pub(super) async fn without_keys_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    text: String,
) -> Result<String, DbError> {
    if !holds_a_key(&text) {
        return Ok(text);
    }
    let one_to_one = is_one_to_one_in_tx(conn, workspace_id, channel_id).await?;
    Ok(without_keys(&text, one_to_one))
}

/// What the server sealed itself, and reads back.
const SEALED: [&str; 3] = ["handle", "leaseHandle", "cursor"];

/// Take oort's keys out of what a call of `tool` says, at any depth. No key stays here: none of these words hands anything
/// over.
pub(super) fn take_keys_out(tool: &str, arguments: &mut Value) {
    let elsewhere: &[&str] = match tool {
        TOOL_MESSAGE_POST | TOOL_RUN_COMPLETE => &["body"],
        _ => &[],
    };
    for (name, value) in arguments.as_object_mut().into_iter().flatten() {
        if !SEALED.contains(&name.as_str()) && !elsewhere.contains(&name.as_str()) {
            take_out(value);
        }
    }
}

fn take_out(value: &mut Value) {
    match value {
        Value::String(text) if holds_a_key(text) => *text = without_keys(text, false),
        Value::Array(items) => items.iter_mut().for_each(take_out),
        Value::Object(map) => map.values_mut().for_each(take_out),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const WAKE: &str = "momo_wake_v1.0198b7a0-0000-7000-8000-000000000001.c2ln-X3NpZw.a2V5_a2V5";
    const BEARER: &str = "momo_agent_v1.0198b7a0-0000-7000-8000-000000000001.QUFB_LUJC";
    const PAIR: &str = "momo_pair_v1.0198b7a0-0000-7000-8000-000000000001.UEFJUg";

    /// Revert: store what the agent sent, and the script it pasted opens its own door to the whole channel.
    #[test]
    fn a_pasted_script_and_its_headers_show_no_key() {
        let said = format!(
            "신호는 이렇게 받아요.\n```sh\ncurl -N 'https://oort.test/v1/agent-wake?k={WAKE}' \\\n  -H \"Authorization: Bearer {BEARER}\"\n```"
        );
        for one_to_one in [true, false] {
            let stored = without_keys(&said, one_to_one);
            assert!(!contains_oort_envelope(&stored), "{stored}");
            for piece in ["c2ln", "a2V5", "QUFB", "0198b7a0"] {
                assert!(!stored.contains(piece), "{piece} in {stored}");
            }
            assert!(stored.contains("/v1/agent-wake?k=[접속 열쇠]'"), "{stored}");
            assert!(stored.contains("Bearer [접속 열쇠]\""), "{stored}");
        }
    }

    /// Revert either half, and the code a person approved does not arrive, or it arrives in front of a whole channel.
    #[test]
    fn the_pairing_code_stays_in_a_one_to_one_only() {
        let said = format!("연결 코드예요: {PAIR}\n내 열쇠는 {BEARER}");
        assert_eq!(
            without_keys(&said, true),
            format!("연결 코드예요: {PAIR}\n내 열쇠는 [접속 열쇠]")
        );
        assert_eq!(
            without_keys(&said, false),
            "연결 코드예요: [접속 열쇠]\n내 열쇠는 [접속 열쇠]"
        );
        // A name that only begins like the pairing code's is another key.
        let other = PAIR.replace("momo_pair_v1", "momo_pair_v12");
        assert_eq!(without_keys(&other, true), "[접속 열쇠]");
    }

    #[test]
    fn a_key_written_the_way_markdown_escapes_it_is_a_key() {
        let with_strokes = |key: &str, signs: &str| {
            key.chars().fold(String::new(), |mut out, sign| {
                if signs.contains(sign) {
                    out.push('\\');
                }
                out.push(sign);
                out
            })
        };
        // Every other stroke of the text stays as it is, before and after the key.
        let around = |key: &str| format!("- \\*열쇠\\*: \"{key}\" \\\n  snake\\_case \\# 끝");
        for key in [WAKE, BEARER, PAIR] {
            for signs in ["", "_", ".", "-", "_.", "_.-"] {
                let said = around(&with_strokes(key, signs));
                assert!(holds_a_key(&said), "{said}");
                assert_eq!(without_keys(&said, false), around(KEY_TAKEN_OUT), "{said}");
                let to_one = without_keys(&said, true);
                if key == PAIR {
                    assert_eq!(to_one, said, "the code arrives as it was written");
                } else {
                    assert_eq!(to_one, around(KEY_TAKEN_OUT), "{said}");
                }
            }
        }
        // Words without a key keep their strokes, and are not looked at twice.
        let plain = "snake\\_case 를 써요. momo\\_app\\.agent";
        assert!(!holds_a_key(plain));
        assert_eq!(without_keys(plain, false), plain);
    }

    /// A tool or an argument that nobody has thought of yet is cleaned like the others.
    #[test]
    fn a_call_keeps_what_the_server_sealed_and_loses_every_other_key() {
        let call = || {
            json!({
                "handle": WAKE,
                "leaseHandle": WAKE,
                "cursor": WAKE,
                "body": BEARER,
                "error": BEARER,
                "rationale": format!("이 주소로요: {WAKE}"),
                "args": {"name": "계획", "options": [PAIR, "둘"], "deep": {"handle": BEARER}},
                "limit": 3,
            })
        };
        let cleaned = |tool: &str| {
            let mut call = call();
            take_keys_out(tool, &mut call);
            call
        };
        let mut want = json!({
            "handle": WAKE,
            "leaseHandle": WAKE,
            "cursor": WAKE,
            "body": KEY_TAKEN_OUT,
            "error": KEY_TAKEN_OUT,
            "rationale": "이 주소로요: [접속 열쇠]",
            "args": {"name": "계획", "options": ["[접속 열쇠]", "둘"], "deep": {"handle": "[접속 열쇠]"}},
            "limit": 3,
        });
        assert_eq!(cleaned("oort_not_there_yet"), want);
        want["body"] = json!(BEARER);
        for tool in [TOOL_MESSAGE_POST, TOOL_RUN_COMPLETE] {
            assert_eq!(cleaned(tool), want, "{tool}");
        }
    }
}
