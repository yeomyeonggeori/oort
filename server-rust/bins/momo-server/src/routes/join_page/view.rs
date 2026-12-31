//! The page itself: what each kind of visit is shown (ADR-0243 D2 ~ D4 · D8 · D16, #4253).
//!
//! As it is sent the page says who invites, to where and until when, and has the one way in that works on every device.
//! That much needs no script. The other ways are in the page as `<template>` pieces, and [`page.js`](page.js) puts in the
//! ones the device has: the server does not tell devices apart.
//!
//! What stands in it is the table of D2 and our own words. Whose role an invite brings, how many places are left, how many
//! members there are, an id: this module is not handed any of them ([`InvitePage`]).

use momo_settings::InvitePage;
use serde_json::json;

use super::markup::{fill, json as script_json, shown_name, Markup, Value};
use super::pictures::PICTURES;
use super::sheet::SHEET;
use super::words::{for_card, in_two_languages, Words};

/// Where somebody gets the app (D8). One place: the page has no other address of ours in it.
pub struct Homes {
    pub mac: &'static str,
    /// `None` until the app is in the App Store. The page then says where a team's TestFlight invite comes from, and the web
    /// stands first.
    pub iphone: Option<&'static str>,
}

pub const HOMES: Homes = Homes {
    mac: momo_workspace_actions::APP_DOWNLOAD_URL,
    iphone: None,
};

/// What a visit turned out to be.
pub enum Visit {
    /// An invite somebody can use.
    Live { code: String, invite: InvitePage },
    /// The code is shaped like one and the database did not answer in time (D6). The ways in work: the code is in the
    /// address.
    Nameless { code: String },
    /// An invite nobody can use, for whichever reason, or none at all (D3). There is nothing here to say which.
    Over,
    /// The address came without its code, or with something that is not one (D4).
    Cut,
}

const PAGE: &str = r#"<!doctype html>
<html lang="{language}">
<head>
<meta charset="utf-8">
{card}<title>{title}</title>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<link rel="icon" type="image/png" href="{tab_icon}">
<style>{style}</style>
</head>
<body>
<main>
<div class="art" aria-hidden="true">
<div class="sky"></div>
{big}
<div class="cometto" data-mood="{mood}"><img src="{cometto}" width="820" height="855" alt=""><i class="eyes"></i></div>
<div class="side"></div>
</div>
<div class="body"><div class="stage">
{body}
</div></div>
</main>
<script type="application/json" id="told">{told}</script>
<script>{script}</script>
</body>
</html>
"#;

/// The lines a messenger draws its card from. They come first: some read no further than the head of a page.
const CARD: &str = r#"<meta property="og:title" content="{title}">
<meta property="og:description" content="{description}">
<meta property="og:image" content="{picture}">
<meta property="og:image:type" content="image/jpeg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="oort">
{address}<meta property="og:type" content="website">
<meta property="og:site_name" content="oort">
<meta name="twitter:card" content="summary_large_image">
<meta name="description" content="{description}">
"#;

/// The app's word in its own outline (`clients/web/src/design/brand/OortWord.tsx`), so it is the same without a font.
const OORT: &str = r#"<svg class="oort" viewBox="0 -30 378 134"><path d="M56-2C90-2 112 18 112 50S90 102 56 102 0 82 0 50 22-2 56-2ZM56 24C41 24 33 33 33 50S41 76 56 76 79 67 79 50 71 24 56 24Z"/><path d="M171-2C205-2 227 18 227 50S205 102 171 102 115 82 115 50 137-2 171-2ZM171 24C156 24 148 33 148 50S156 76 171 76 194 67 194 50 186 24 171 24Z"/><path d="M234 0H265V17C270 5 280-2 293-2 298-2 302-1.4 305-.4V29C300 27.4 295 26.6 289 26.6 274 26.6 267 35 267 52V100H234Z"/><path d="M324-28H357V0H378V24H357V65C357 73 361 76 369 76 373 76 376 75.7 378 75.2V99.6C373 101 367 101.7 360 101.7 335 101.7 324 91.6 324 69V24H309V0H324Z"/></svg>"#;

// Lucide (ISC), the icons of the app: legal/THIRD_PARTY_NOTICES.md.
const GLOBE: &str = r#"<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>"#;
const FOLDER: &str = r#"<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>"#;
const DOWNLOAD: &str = r#"<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>"#;
/// The two states of something that copies: the script marks the button and the stylesheet shows one or the other.
const COPY: &str = r#"<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><g class="before"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></g><path class="after" d="M20 6 9 17l-5-5"/></svg>"#;

const INVITE: &str = r#"<h1>{heading}</h1>
{until}<p class="host">{globe}<span class="said">{server_label}</span><span data-server>{server}</span></p>
<div class="ways" id="ways"><a class="button first" id="web" href="/#join?code={code}">{join_web}</a></div>
<p class="said" id="say" role="status"></p>
{pieces}"#;

const UNTIL: &str = r#"<p class="meta" id="until">{until}</p>
"#;

const NO_INVITE: &str = r#"<h1>{heading}</h1>
<p class="meta">{next}</p>
<p class="host">{globe}<span class="said">{server_label}</span><span data-server>{server}</span></p>
<div class="ways" id="ways"><p class="note">{already_in}</p><a class="button first" id="web" href="/">{sign_in_web}</a></div>
<template id="piece-mac"><a class="button first" data-app>{sign_in_app}</a></template>
<template id="piece-ios"><a class="button" data-app>{sign_in_app}</a></template>"#;

/// What a Mac adds: its app, and the code that opens this very invite on a phone.
///
/// The code does not ask for crisp edges. Asked for them, WebKit fills every pixel a module touches: at two pixels a
/// module, which is this size on a display that is not a fine one, its dark parts grow by half and it cannot be read.
const MAC: &str = r#"<template id="piece-mac"><div class="two app-ways"><div class="app"><img src="{icon}" width="240" height="240" alt=""><a class="button first" data-get href="{home}" target="_blank" rel="noopener noreferrer">{join_mac}</a><a class="quiet" data-app>{have_it}</a></div><div class="app"><span class="tile"><svg role="img" aria-label="{qr}"></svg></span><b>{join_phone}</b><p>{scan}</p></div></div></template>
<template id="piece-steps-mac"><ol class="steps" id="steps" role="list" tabindex="-1"><li><p><b aria-hidden="true">1</b>{step_get_mac}</p><div class="drag" aria-hidden="true"><span><img src="{icon}" width="240" height="240" alt="">oort</span><i></i><span>{folder}{applications}</span></div></li><li><p><b aria-hidden="true">2</b>{step_open_mac}</p><a class="button first" data-app>{open}</a></li></ol></template>
<template id="piece-tried-mac"><div class="tried" id="tried"><b>{not_opened}</b><p class="note">{not_opened_mac}</p><a class="quiet" data-get href="{home}" target="_blank" rel="noopener noreferrer">{download}{get_app}</a></div></template>
"#;

/// What an iPhone or an iPad adds before the app is in the App Store, and after.
const IPHONE_SOON: &str = r#"<template id="piece-ios"><div class="app"><img src="{icon}" width="240" height="240" alt=""><p class="note">{testflight}</p><a class="button" data-app>{join_iphone}</a></div></template>
"#;
const IPHONE: &str = r#"<template id="piece-ios"><div class="app app-ways"><img src="{icon}" width="240" height="240" alt=""><a class="button first" data-get href="{home}" target="_blank" rel="noopener noreferrer">{join_iphone}</a><a class="quiet" data-app>{have_it}</a></div></template>
<template id="piece-steps-ios"><ol class="steps" id="steps" role="list" tabindex="-1"><li><p><b aria-hidden="true">1</b>{step_get_iphone}</p></li><li><p><b aria-hidden="true">2</b>{step_open_iphone}</p><a class="button first" data-app>{open}</a></li></ol></template>
"#;

/// What both have: another browser, another device, and the two values to type in by hand.
const BOTH: &str = r#"<template id="piece-tried-ios"><div class="tried" id="tried"><b>{not_opened}</b><p class="note">{not_opened_iphone}</p><button type="button" class="quiet" data-copy="link">{copy_icon}<span data-label>{copy_address}</span></button></div></template>
<template id="piece-more"><div class="more"><button type="button" class="quiet" data-only="ios" data-fold="on-mac" aria-expanded="false" aria-controls="on-mac">{join_a_mac}</button><button type="button" class="quiet" data-fold="by-hand" aria-expanded="false" aria-controls="by-hand">{by_hand}</button></div><div class="fold" id="on-mac" data-only="ios" hidden><p class="note">{on_your_mac}</p><button type="button" class="button" data-copy="link">{copy_icon}<span data-label>{copy_address}</span></button></div><div class="rows" id="by-hand" hidden><button type="button" data-copy="server"><small>{server_label}</small><b data-server>{server}</b><span data-label>{copy}</span>{copy_icon}</button><button type="button" data-copy="code"><small>{code_label}</small><b>{code}</b><span data-label>{copy}</span>{copy_icon}</button></div></template>
<template id="piece-oort">{oort}</template>"#;

/// The page for `visit`, in the reader's language. `origin` is this server's address as the links it hands out have it
/// (D1); without one the card does without what needs a whole address.
pub fn page(visit: &Visit, reader: &'static Words, origin: Option<&str>, homes: &Homes) -> String {
    let server = origin.map(host_of).unwrap_or_default();
    let told = match visit {
        Visit::Live { code, invite } => {
            let said = invite.said.as_ref();
            json!({
                "code": code,
                "copied": reader.copied,
                "ends": said.map(|said| said.ends_at_ms),
                "until": said.map(|said| reader.until_some_day(said.people)),
            })
        }
        Visit::Nameless { code } => json!({ "code": code, "copied": reader.copied }),
        Visit::Over | Visit::Cut => json!({}),
    };
    let (title, big, mood, body) = match visit {
        Visit::Live { code, invite } => {
            let names = Names::of(invite);
            let heading = names.heading(reader, true);
            let until = invite.said.as_ref().map(|said| {
                let (day, people) = (reader.day(said.ends_on), reader.people(said.people));
                let until = fill(
                    reader.until,
                    &[("day", Value::Text(&day)), ("people", Value::Text(&people))],
                );
                fill(UNTIL, &[("until", Value::Markup(&until))])
            });
            let body = invite_body(reader, &heading, until, server, code, homes);
            (names.heading(reader, false), names.big(), "happy", body)
        }
        Visit::Nameless { code } => {
            let heading = Markup::ours(reader.invited);
            let body = invite_body(reader, &heading, None, server, code, homes);
            (heading, Markup::ours(OORT), "happy", body)
        }
        Visit::Over => no_invite(reader, reader.over, reader.over_next, "sleepy", server),
        Visit::Cut => no_invite(reader, reader.cut, reader.cut_next, "flustered", server),
    };
    fill(
        PAGE,
        &[
            ("language", Value::Text(reader.language)),
            ("card", Value::Markup(&card(visit, origin))),
            ("title", Value::Markup(&title)),
            ("tab_icon", Value::Text(PICTURES.tab_icon.address())),
            ("style", Value::Markup(&SHEET.style)),
            ("big", Value::Markup(&big)),
            ("mood", Value::Text(mood)),
            ("cometto", Value::Text(PICTURES.cometto.address())),
            ("body", Value::Markup(&body)),
            ("told", Value::Markup(&script_json(&told))),
            ("script", Value::Markup(&SHEET.script)),
        ],
    )
    .into_string()
}

/// The names of an invite as they are shown; `None` for one nothing is left of.
struct Names {
    workspace: Option<String>,
    maker: Option<String>,
}

impl Names {
    fn of(invite: &InvitePage) -> Names {
        let shown = |raw: &str| Some(shown_name(raw)).filter(|name| !name.is_empty());
        Names {
            workspace: shown(&invite.workspace),
            maker: invite.said.as_ref().and_then(|said| shown(&said.maker)),
        }
    }

    /// Who invites, to where. In the page (`apart`) a name written from right to left stands by itself, so that it does not
    /// turn the sentence around it. Only that one: a browser may end a line on either side of a `<bdi>`, and `아침상자에` is
    /// one word.
    fn heading(&self, words: &Words, apart: bool) -> Markup {
        let name = |name: &str| {
            let apart = apart && name.chars().any(is_right_to_left);
            let template = if apart { "<bdi>{name}</bdi>" } else { "{name}" };
            fill(template, &[("name", Value::Text(name))])
        };
        let Some(workspace) = self.workspace.as_deref().map(name) else {
            return Markup::ours(words.invited);
        };
        let workspace = ("workspace", Value::Markup(&workspace));
        match self.maker.as_deref().map(name) {
            Some(maker) => fill(
                words.invited_by,
                &[workspace, ("maker", Value::Markup(&maker))],
            ),
            None => fill(words.invited_to, &[workspace]),
        }
    }

    /// The word Cometto sits on: the workspace's name while it is short enough for that, else the app's. A longer one has
    /// letters under the feet. The name is always in the heading too; the scene is not read out.
    fn big(&self) -> Markup {
        let fits = self.workspace.as_deref().map(|name| (name, width_of(name)));
        match fits {
            Some((name, width)) if width <= WIDEST_NAME => {
                let class = if width > WIDEST_LARGE_NAME {
                    "name long"
                } else {
                    "name"
                };
                fill(
                    r#"<b class="{class}">{name}</b>"#,
                    &[("class", Value::Text(class)), ("name", Value::Text(name))],
                )
            }
            _ => Markup::ours(OORT),
        }
    }
}

/// Hebrew, Arabic and their neighbours: the blocks Unicode keeps for scripts written from right to left.
fn is_right_to_left(c: char) -> bool {
    matches!(
        c,
        '\u{0590}'..='\u{08FF}'
            | '\u{FB1D}'..='\u{FDFF}'
            | '\u{FE70}'..='\u{FEFF}'
            | '\u{10800}'..='\u{10FFF}'
            | '\u{1E800}'..='\u{1EFFF}'
    )
}

/// The widest name that stands under Cometto, in times the size of its letters: about six letters of Hangul. The script
/// measures the real thing and goes back to the app's word when the reader's font is wider than this guess.
const WIDEST_NAME: f32 = 5.3;
/// Up to here it stands in the full size.
const WIDEST_LARGE_NAME: f32 = 4.6;

/// About how wide `name` is in the heavy face it stands in, in times the size of its letters.
fn width_of(name: &str) -> f32 {
    name.chars()
        .map(|c| match c {
            ' ' => 0.26,
            '가'..='힣' | '\u{3131}'..='\u{318E}' => 0.87,
            'i' | 'j' | 'l' | 'I' | '.' | ',' | '\'' | '!' | ':' => 0.3,
            'm' | 'w' | 'M' | 'W' => 0.88,
            c if c.is_ascii_uppercase() => 0.7,
            c if c.is_ascii() => 0.58,
            '\u{0080}'..='\u{02FF}' => 0.62,
            // Ideographs, kana, pictures: as wide as they are high. Marks and joiners add nothing, and a name with those
            // in it is short in either count.
            _ => 1.0,
        })
        .sum()
}

fn invite_body(
    words: &'static Words,
    heading: &Markup,
    until: Option<Markup>,
    server: &str,
    code: &str,
    homes: &Homes,
) -> Markup {
    let icon = ("icon", Value::Text(PICTURES.app_icon.address()));
    let ours = |line: &'static str| Value::Text(line);
    let (folder, download) = (Markup::ours(FOLDER), Markup::ours(DOWNLOAD));
    let (copy_icon, oort) = (Markup::ours(COPY), Markup::ours(OORT));
    let mac = fill(
        MAC,
        &[
            icon,
            ("home", Value::Text(homes.mac)),
            ("join_mac", ours(words.join_mac)),
            ("have_it", ours(words.have_it)),
            ("qr", ours(words.qr)),
            ("join_phone", ours(words.join_phone)),
            ("scan", ours(words.scan)),
            ("step_get_mac", ours(words.step_get_mac)),
            ("folder", Value::Markup(&folder)),
            ("applications", ours(words.applications)),
            ("step_open_mac", ours(words.step_open_mac)),
            ("open", ours(words.open)),
            ("not_opened", ours(words.not_opened)),
            ("not_opened_mac", ours(words.not_opened_mac)),
            ("download", Value::Markup(&download)),
            ("get_app", ours(words.get_app)),
        ],
    );
    let iphone = match homes.iphone {
        Some(home) => fill(
            IPHONE,
            &[
                icon,
                ("home", Value::Text(home)),
                ("join_iphone", ours(words.join_iphone)),
                ("have_it", ours(words.have_it)),
                ("step_get_iphone", ours(words.step_get_iphone)),
                ("step_open_iphone", ours(words.step_open_iphone)),
                ("open", ours(words.open)),
            ],
        ),
        None => fill(
            IPHONE_SOON,
            &[
                icon,
                ("testflight", ours(words.testflight)),
                ("join_iphone", ours(words.join_iphone)),
            ],
        ),
    };
    let both = fill(
        BOTH,
        &[
            ("not_opened", ours(words.not_opened)),
            ("not_opened_iphone", ours(words.not_opened_iphone)),
            ("copy_icon", Value::Markup(&copy_icon)),
            ("copy_address", ours(words.copy_address)),
            ("on_your_mac", ours(words.on_your_mac)),
            ("join_a_mac", ours(words.join_a_mac)),
            ("by_hand", ours(words.by_hand)),
            ("server_label", ours(words.server)),
            ("server", Value::Text(server)),
            ("code_label", ours(words.code)),
            ("code", Value::Text(code)),
            ("copy", ours(words.copy)),
            ("oort", Value::Markup(&oort)),
        ],
    );
    let pieces = fill(
        "{mac}{iphone}{both}",
        &[
            ("mac", Value::Markup(&mac)),
            ("iphone", Value::Markup(&iphone)),
            ("both", Value::Markup(&both)),
        ],
    );
    fill(
        INVITE,
        &[
            ("heading", Value::Markup(heading)),
            ("until", Value::Markup(&until.unwrap_or(Markup::ours("")))),
            ("globe", Value::Markup(&Markup::ours(GLOBE))),
            ("server_label", ours(words.server)),
            ("server", Value::Text(server)),
            ("code", Value::Text(code)),
            ("join_web", ours(words.join_web)),
            ("pieces", Value::Markup(&pieces)),
        ],
    )
}

/// The two pages without an invite: what happened, what to do, and the two ways to sign in for somebody who is in already.
fn no_invite(
    words: &'static Words,
    heading: &'static str,
    next: &'static str,
    mood: &'static str,
    server: &str,
) -> (Markup, Markup, &'static str, Markup) {
    let title = Markup::ours(heading);
    let body = fill(
        NO_INVITE,
        &[
            ("heading", Value::Markup(&title)),
            ("next", Value::Text(next)),
            ("globe", Value::Markup(&Markup::ours(GLOBE))),
            ("server_label", Value::Text(words.server)),
            ("server", Value::Text(server)),
            ("already_in", Value::Text(words.already_in)),
            ("sign_in_web", Value::Text(words.sign_in_web)),
            ("sign_in_app", Value::Text(words.sign_in_app)),
        ],
    );
    (title, Markup::ours(OORT), mood, body)
}

/// The card (D2). It is drawn once for everybody who will see it, so it speaks the language of the app the invite was made
/// in; where nobody said one, the workspace's name stands alone and the rest is said in two.
///
/// The three pages without a name share one card. Only an invite somebody may still use repeats its address: a messenger
/// that opens another address than the one it was given would open one without the code, and D3 gives a dead one nothing
/// of what was sent.
fn card(visit: &Visit, origin: Option<&str>) -> Markup {
    let unnamed = || {
        (
            Markup::ours("oort 초대"),
            in_two_languages(|words| words.card_short),
            &PICTURES.card,
        )
    };
    let (title, description, picture) = match visit {
        Visit::Live { invite, .. } => {
            let names = Names::of(invite);
            let words = invite.locale.and_then(for_card);
            match (&names.workspace, words) {
                (None, _) => unnamed(),
                (Some(workspace), None) => {
                    let (_, description, picture) = unnamed();
                    let title = fill("{workspace}", &[("workspace", Value::Text(workspace))]);
                    (title, description, picture)
                }
                (Some(workspace), Some(words)) => (
                    fill(words.card_title, &[("workspace", Value::Text(workspace))]),
                    card_description(words, invite, names.maker.as_deref()),
                    PICTURES.card_in(words.language),
                ),
            }
        }
        Visit::Nameless { .. } | Visit::Over | Visit::Cut => unnamed(),
    };
    let picture = format!("{}{}", origin.unwrap_or_default(), picture.address());
    let address = match (visit, origin) {
        (Visit::Live { code, .. } | Visit::Nameless { code }, Some(origin)) => fill(
            "<meta property=\"og:url\" content=\"{origin}/join?code={code}\">\n",
            &[("origin", Value::Text(origin)), ("code", Value::Text(code))],
        ),
        _ => Markup::ours(""),
    };
    fill(
        CARD,
        &[
            ("title", Value::Markup(&title)),
            ("description", Value::Markup(&description)),
            ("picture", Value::Text(&picture)),
            ("address", Value::Markup(&address)),
        ],
    )
}

/// Who sent it, until when and for how many, while there is somebody to name.
fn card_description(words: &Words, invite: &InvitePage, maker: Option<&str>) -> Markup {
    match (invite.said.as_ref(), maker) {
        (Some(said), Some(maker)) => fill(
            words.card_from,
            &[
                ("maker", Value::Text(maker)),
                ("day", Value::Text(&words.day(said.ends_on))),
                ("people", Value::Text(&words.people(said.people))),
            ],
        ),
        _ => Markup::ours(words.card_short),
    }
}

/// The host, and the port if it says one, of an address without a path.
fn host_of(origin: &str) -> &str {
    origin.split_once("://").map_or(origin, |(_, host)| host)
}
