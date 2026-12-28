//! `GET /join` — the page an invite link opens, and the card a messenger draws from it (ADR-0243, #4253).
//!
//! One small page of HTML, drawn here because whoever reads a link for its card runs no script. It is open to everybody,
//! looks at no credential, changes nothing, and is always a `200`:
//!
//! | what came | what is shown |
//! |---|---|
//! | one `code` of an invite somebody can use | who invites, to where, until when |
//! | the same, and the database did not answer in time (D6) | the same page without a name; the ways in work |
//! | the same, of an invite nobody can use, or of none | one page, byte for byte, whatever the reason (D3) |
//! | no `code`, two, or something not shaped like one | the link came cut (D4) |
//!
//! **The address is written nowhere** (D5): it has the code in it. Nothing here logs it, an error says what the database
//! said and not what it was asked, and that somebody opened the page is not recorded.
//!
//! **What it costs is counted, not who asks** ([`Lookups`], D6). At some edges everybody comes from one address, and a
//! messenger keeps an empty card for an hour, so a limit per address would let one person empty everybody's.
//!
//! | module | what it is |
//! |---|---|
//! | [`view`] | the page and the card for each kind of visit |
//! | [`words`] | every sentence, in seven languages |
//! | [`markup`] | the one place a value gets into the page, and what a name is shown as |
//! | [`sheet`] | the stylesheet, the script and the policy that allows them |
//! | [`pictures`] | the pictures in the binary, named by what is in them |

mod markup;
mod pictures;
mod sheet;
mod view;
mod words;

use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode, Uri};
use axum::response::{Html, IntoResponse, Response};
use momo_settings::InvitePage;
use tokio::sync::Semaphore;

use crate::routes::approvals::{invite_link_origin, is_url_safe_code_byte};
use crate::AppState;
use pictures::PICTURES;
use sheet::SHEET;
use view::Visit;

/// How many look-ups run at once (ADR-0243 D6).
const LOOKUPS_AT_ONCE: usize = 8;
/// How long one waits for its turn, and how long it may take (D6).
const LOOKUP_TURN: Duration = Duration::from_secs(1);
const LOOKUP_WITHIN: Duration = Duration::from_secs(2);

/// How long the log is quiet about a page without a name after a line about one.
const QUIET_FOR: Duration = Duration::from_secs(60);

/// What stands between this page and the database: so many look-ups at once, each for so long.
pub struct Lookups {
    slots: Arc<Semaphore>,
    turn: Duration,
    within: Duration,
    /// The two reasons there is no name, each with its own line in the log.
    failed: Recurring,
    late: Recurring,
}

/// Something that goes wrong as often as anybody likes. This page is open to everybody, so a line for each time would let
/// whoever asks often enough fill the log: the first time is written down at once, the ones after it once in
/// [`QUIET_FOR`] with how many there were.
#[derive(Default)]
pub(crate) struct Recurring(Mutex<Option<(Instant, u64)>>);

impl Recurring {
    /// It went wrong at `now`. When that is to be written down: how many times it did since the last line.
    pub(crate) fn again(&self, now: Instant) -> Option<u64> {
        let mut last = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((line, unwritten)) = last.as_mut() {
            if now.duration_since(*line) < QUIET_FOR {
                *unwritten += 1;
                return None;
            }
        }
        Some(last.replace((now, 0)).map_or(0, |(_, unwritten)| unwritten))
    }
}

impl Default for Lookups {
    fn default() -> Self {
        Lookups::new(LOOKUPS_AT_ONCE, LOOKUP_TURN, LOOKUP_WITHIN)
    }
}

impl Lookups {
    pub fn new(at_once: usize, turn: Duration, within: Duration) -> Self {
        Lookups {
            slots: Arc::new(Semaphore::new(at_once)),
            turn,
            within,
            failed: Recurring::default(),
            late: Recurring::default(),
        }
    }

    /// What `work` found, or `None` when there was no turn for it or it took too long.
    ///
    /// The slot is the work's and not the request's: it runs on when whoever asked hangs up, and gives the slot back when
    /// the database is done with it. Otherwise opening and closing the page would start as many as somebody likes. One
    /// that took too long is let go of, and keeps its slot for as long again: the statement it was at may have begun just
    /// before, and the database gives up on that one by itself (`look_up_invite_page`).
    async fn run<T: Send + 'static>(
        &self,
        work: impl Future<Output = T> + Send + 'static,
    ) -> Option<T> {
        let slot = Arc::clone(&self.slots).acquire_owned();
        let slot = tokio::time::timeout(self.turn, slot).await.ok()?.ok()?;
        let within = self.within;
        let done = tokio::spawn(async move {
            let done = tokio::time::timeout(within, work).await.ok();
            if done.is_none() {
                tokio::spawn(async move {
                    tokio::time::sleep(within).await;
                    drop(slot);
                });
            }
            done
        });
        done.await.ok().flatten()
    }
}

/// `GET /join?code=…` (and `HEAD`).
pub async fn page(State(state): State<AppState>, headers: HeaderMap, uri: Uri) -> Response {
    let visit = match the_code(&uri) {
        None => Visit::Cut,
        Some(code) => match look_up(&state, &code).await {
            Some(Some(invite)) => Visit::Live { code, invite },
            Some(None) => Visit::Over,
            None => Visit::Nameless { code },
        },
    };
    let origin = invite_link_origin(&state.t3, &headers);
    let accept = headers.get(header::ACCEPT_LANGUAGE);
    let reader = words::for_reader(accept.and_then(|said| said.to_str().ok()).unwrap_or(""));
    let page = view::page(&visit, reader, origin.as_deref(), &view::HOMES);
    (page_headers(), Html(page)).into_response()
}

/// What every page is sent with (D4). None of it says anything about the visit.
///
/// `Vary: *` is for the app's service worker: it keeps what it is shown where the app's own page should be, and a response
/// that says this cannot be kept at all (D7).
fn page_headers() -> [(HeaderName, HeaderValue); 6] {
    [
        (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        (header::VARY, HeaderValue::from_static("*")),
        (
            HeaderName::from_static("x-robots-tag"),
            HeaderValue::from_static("noindex, nofollow"),
        ),
        (
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        ),
        (
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ),
        (header::CONTENT_SECURITY_POLICY, SHEET.policy.clone()),
    ]
}

/// The one invite code the address has (D4): 22 to 86 characters of what a code is made of. `None` when there is none, when
/// there are two, and when it is not one. A code of this shape has nothing left to normalise
/// ([`momo_settings::normalized_invite_code`] takes the space off its ends).
fn the_code(uri: &Uri) -> Option<String> {
    let Query(said) = Query::<Vec<(String, String)>>::try_from_uri(uri).ok()?;
    let mut codes = said.into_iter().filter(|(name, _)| name == "code");
    let (_, code) = codes.next()?;
    let one = codes.next().is_none();
    let shaped = (22..=86).contains(&code.len()) && code.bytes().all(is_url_safe_code_byte);
    (one && shaped).then_some(code)
}

/// What may be said about the invite: `Some(None)` when nobody can use it, `None` when the database did not say.
async fn look_up(state: &AppState, code: &str) -> Option<Option<InvitePage>> {
    let (pool, code) = (state.pool.clone(), code.to_string());
    let lookups = &state.join_page_lookups;
    let within = lookups.within;
    let found = lookups
        .run(async move { momo_settings::look_up_invite_page(&pool, &code, within).await })
        .await;
    match found {
        Some(Ok(found)) => return Some(found),
        Some(Err(error)) => {
            if let Some(unwritten) = lookups.failed.again(Instant::now()) {
                tracing::warn!(error = %error, unwritten, "an invite page is shown without a name: the look-up failed");
            }
        }
        None => {
            if let Some(unwritten) = lookups.late.again(Instant::now()) {
                tracing::warn!(
                    unwritten,
                    "an invite page is shown without a name: no turn, or no answer in time"
                );
            }
        }
    }
    None
}

/// `GET /join/art/{file}` (and `HEAD`): a picture of the page or the card.
pub async fn art(Path(file): Path<String>) -> Response {
    let Some(picture) = PICTURES.named(&file) else {
        // Not to be kept: the same address may be a picture as soon as the next version of the server is up.
        return (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")]).into_response();
    };
    (
        [
            (header::CONTENT_TYPE, picture.kind),
            (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        picture.bytes,
    )
        .into_response()
}

#[cfg(test)]
mod tests;
