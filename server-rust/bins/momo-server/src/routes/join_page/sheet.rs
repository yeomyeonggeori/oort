//! The stylesheet and the script of the page, and the policy that allows them (ADR-0243 D4, #4253).
//!
//! Both are in the page itself, and the policy allows them by what they say: `script-src` and `style-src` name the digest
//! of the very text that is sent. It is worked out from that text here, once, so changing a line of `page.js` cannot leave
//! an old digest behind. Nothing of a visit is ever in either.

use std::sync::LazyLock;

use axum::http::HeaderValue;
use base64::Engine as _;

use super::markup::Markup;
use super::pictures::PICTURES;

pub struct Sheet {
    pub style: Markup,
    pub script: Markup,
    /// `Content-Security-Policy`.
    pub policy: HeaderValue,
}

pub static SHEET: LazyLock<Sheet> = LazyLock::new(|| {
    let mut style = without_comments(include_str!("page.css"));
    for picture in PICTURES.all() {
        style = style.replace(&format!("\"{}\"", picture.file), picture.address());
    }
    let script = format!(
        "(() => {{\n\"use strict\";\n{}{}{}{}}})();",
        without_comment_lines(include_str!("device.js")),
        without_comment_lines(include_str!("address.js")),
        without_comment_lines(include_str!("qr.js")),
        without_comment_lines(include_str!("page.js")),
    );
    let policy = format!(
        "default-src 'none'; script-src {}; style-src {}; img-src 'self'; connect-src 'none'; \
         base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        digest(&script),
        digest(&style),
    );
    Sheet {
        style: Markup::assembled(style),
        script: Markup::assembled(script),
        policy: HeaderValue::from_str(&policy).expect("the policy is ASCII"),
    }
});

/// `text` as a policy names it: its SHA-256, in base64.
pub fn digest(text: &str) -> String {
    let hex = momo_wire::sha256_hex(text.as_bytes());
    let bytes: Vec<u8> = (0..hex.len())
        .step_by(2)
        .filter_map(|at| u8::from_str_radix(&hex[at..at + 2], 16).ok())
        .collect();
    format!(
        "'sha256-{}'",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

/// The page is sent without the notes we leave each other in its files.
fn without_comments(css: &str) -> String {
    let mut out = String::with_capacity(css.len());
    let mut rest = css;
    while let Some((before, after)) = rest.split_once("/*") {
        out.push_str(before);
        rest = after.split_once("*/").map_or("", |(_, after)| after);
    }
    out.push_str(rest);
    lines(&out, |line| !line.trim().is_empty())
}

/// Whole lines only: a `//` further in may be part of an address.
fn without_comment_lines(js: &str) -> String {
    lines(js, |line| {
        let line = line.trim_start();
        !line.is_empty() && !line.starts_with("//") && !line.starts_with("/**")
    })
}

fn lines(text: &str, stays: impl Fn(&str) -> bool) -> String {
    text.lines()
        .filter(|line| stays(line))
        .flat_map(|line| [line, "\n"])
        .collect()
}
