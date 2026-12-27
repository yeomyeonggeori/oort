//! The one conversation message that carries a **live invite link**: the one the team AI
//! ("oort 도우미") posts after an admin approves its `invite.create` card (ADR-0201 증보 v3 B4-2,
//! #4965).
//!
//! The owner chose to let the helper hand the link to the conversation (Q1 B). The cost is that
//! the link is now text in a channel, and a channel is something agents read. This module is where
//! that cost is bounded, in the two layers every consumer shares:
//!
//! * **the marker** — the message is written with [`props`] (`{"kind": "team_ai_invite_link"}`,
//!   no link in it). A projection that feeds a *model* ([`crate::context_message_body`], the helper's
//!   read tools) replaces the whole message by [`PLACEHOLDER`]; a notification surface reads
//!   `props.preview` ([`PREVIEW`]) instead of the body;
//! * **the quiet line** — [`props`] also carries `announce: true`, the server-owned key the push
//!   judgment reads first (`momo_push` judgment: a quiet line pushes **nobody**). Without it a DM's
//!   other human is a `Dm` candidate, and an app installed before the notification text became
//!   `props.preview` prints the whole body — the link — on a lock screen (the r1 security review of
//!   #4965, Medium-1). The people in the conversation still see the link where it was posted;
//!   it just never rides a push. No client reads `props.announce`, so nothing is drawn differently;
//! * **the shape** — [`mask_links`] replaces any whitespace-delimited token that holds an invite link
//!   (`…/join?code=…`, and every other address with an invite code after `code=`: ADR-0243 D12) or an
//!   oort credential envelope (an agent's invite, `…#momo_ainv_v1.…` or the code alone, #8079) by
//!   [`PLACEHOLDER`], marker or not. Everything a model reads runs it — the
//!   job payload, the history page of an agent or a tool ([`for_model`]), the helper's tools — so
//!   an invite a person pasted rides to no provider either (B13-I2). Every **shortened or
//!   carried-away copy** of a body runs it too, before the cut: the inbox and search previews, a
//!   quoted line, a pin entry, a reference card, a channel read before joining, an outgoing webhook,
//!   the pin card, a run's prompt and summary, a work item's title. So does what a tool or a model is
//!   given that people wrote and that is no copy of a message (ADR-0243 I-6): on a developer
//!   connection the topic of a channel and the words of work, in a prompt the items, the topics and
//!   the summaries of the team's memory. The one place it stays is the message itself, read by a
//!   person in the conversation it was posted in (the full list: ADR-0162 증보 18 「가리는 자리」).
//!
//! The message body is **line 1: [`PREVIEW`], line 2: the link**. A banner that shows only the first
//! line of a body (`packages/momo-core` `notificationBody`) shows the sentence and never the link.

use std::borrow::Cow;

pub use momo_wire::invite_link::{
    mask_links, mask_links_at, mask_links_in, mask_links_of_first, PLACEHOLDER,
};
use serde_json::{json, Value};

/// `message.props.kind` of the helper's invite-link message.
pub const PROPS_KIND: &str = "team_ai_invite_link";

/// What a notification, a preview and a quoted line say instead of the body — and the body's
/// first line.
pub const PREVIEW: &str = "초대 링크를 올렸어요";

/// The marker props: a closed object with **no** link in it. `announce` is a JSON **boolean**
/// `true` — the push judgment compares it as `'true'::jsonb`, so the string `"true"` would not do —
/// and a server-owned key a REST send or a webhook strips, so only this function can set it.
pub fn props() -> Value {
    json!({"kind": PROPS_KIND, "preview": PREVIEW, "announce": true})
}

/// The message body: the fixed sentence, then the link on its own line. The server writes it; a
/// model never sees or composes it.
pub fn body(link: &str) -> String {
    format!("{PREVIEW}\n{link}")
}

/// Does this message carry the marker?
pub fn is_marked(props: &Value) -> bool {
    props.get("kind").and_then(Value::as_str) == Some(PROPS_KIND)
}

/// [`mask_links`] over a body as a row holds it.
pub fn mask_body(body: Option<String>) -> Option<String> {
    body.map(|text| match mask_links(&text) {
        Cow::Borrowed(_) => text,
        Cow::Owned(masked) => masked,
    })
}

/// A message's body as an agent or a tool may read it on a history page: the marked message says that
/// a link was posted and never what it was — the rule of [`crate::context_message_body`] — and any
/// other is [`mask_body`]'s.
pub fn for_model(body: Option<String>, props: &Value) -> Option<String> {
    if body.is_some() && is_marked(props) {
        return Some(PLACEHOLDER.to_string());
    }
    mask_body(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINK: &str = "https://oort.example/join?code=Ab3-_xQ7zK9";

    #[test]
    fn the_body_is_the_sentence_then_the_link_and_the_props_hold_no_link() {
        let body = body(LINK);
        let mut lines = body.lines();
        assert_eq!(lines.next(), Some(PREVIEW));
        assert_eq!(lines.next(), Some(LINK));
        assert_eq!(lines.next(), None);
        let props = props();
        assert!(is_marked(&props));
        assert!(!props.to_string().contains("join?code"));
        assert!(!props.to_string().contains("Ab3"));
        // The quiet-line marker is the JSON boolean the push judgment reads (`= 'true'::jsonb`),
        // not the string a client could write.
        assert_eq!(props["announce"], json!(true));
        assert!(props["announce"].is_boolean());
        assert!(!is_marked(&json!({})));
        assert!(!is_marked(&json!({"kind": "tool_result"})));
    }

    #[test]
    fn a_model_reads_no_invite_whether_its_message_is_marked_or_not() {
        let read = |text: String, props: &Value| for_model(Some(text), props);
        assert_eq!(read(body(LINK), &props()), Some(PLACEHOLDER.to_string()));
        assert_eq!(read(body(LINK), &json!({})), Some(body(PLACEHOLDER)));
        let agent_invite = format!("momo_ainv_v1.{}.{}", uuid::Uuid::nil(), "s".repeat(43));
        assert_eq!(
            read(format!("{agent_invite} 써요"), &json!({})),
            Some(format!("{PLACEHOLDER} 써요"))
        );
        assert_eq!(read("그대로".into(), &json!({})), Some("그대로".into()));
        assert_eq!(for_model(None, &props()), None);
        // Every shape the app takes for an invite (ADR-0243 D12), on a page an agent reads.
        let read = |text: &str| for_model(Some(text.to_string()), &json!({})).expect("words");
        let shown = momo_test_support::shapes_shown_by(read);
        assert_eq!(shown, Vec::<String>::new());
        assert_eq!(mask_body(Some("그대로".into())), Some("그대로".into()));
        assert_eq!(mask_body(None), None);
    }
}
