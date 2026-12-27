//! What the invite page holds without a database (ADR-0243, #4253). With one: `tests/join_page_pg.rs`.
//!
//! The real router answers here (`build_app`), on a pool that points at a closed port: every look-up fails at once.
//!
//! | test | what it holds |
//! |---|---|
//! | `switched_off_the_page_is_an_unknown_address` | D15 |
//! | `a_picture_is_kept_and_the_page_is_not` | D4: the pictures, named by what is in them |
//! | `a_link_without_one_whole_code_came_cut` | D4: none, two, too short, too long, another character |
//! | `the_address_is_read_the_way_the_app_reads_one` | D1: one code, however the address writes it |
//! | `without_a_database_the_page_is_there_without_a_name` | acceptance 8, the api's half of 9 |
//! | `every_answer_has_the_headers_and_allows_what_it_is_sent_with` | D4: the headers, the digests, nothing inline but them |
//! | `a_digest_is_the_one_browsers_take` | D4: the example of the specification |
//! | `an_allowed_origin_does_not_make_the_page_one_to_keep` | D7: `Vary: *` past the layer that lets the desktop app in |
//! | `a_look_up_waits_its_turn_and_gives_it_back` | D6 |
//! | `the_slot_is_not_given_back_by_hanging_up` | D6 |
//! | `a_look_up_that_fails_is_logged_without_the_code` | D5, and one line however many ask |
//! | `what_keeps_going_wrong_is_written_down_once_a_minute` | D5 |
//! | `whatever_a_name_or_the_address_says_is_text` | acceptance 4 |
//! | `the_card_says_what_it_may` | D2, acceptance 5 |
//! | `the_page_says_what_it_may_in_seven_languages` | D2 · D4 (60KB) · D8 |
//! | `an_invite_nobody_can_use_says_what_to_do_and_where_to_sign_in` | D3, and the cut link of D4 |
//! | `a_long_name_leaves_the_seat_to_the_word_oort` | the five names of the drawing |
//! | `a_name_written_from_right_to_left_stands_by_itself` | D2: in the page, and only such a name |
//! | `a_name_is_not_painted_over_what_stands_under_it` | D2: the server's address stays readable |
//! | `before_the_app_store_the_web_stands_first_on_a_phone` | D8, both sides of the day the app is out |
//! | `the_script_goes_nowhere_by_itself` | I-8 |
//! | `what_the_script_says_and_draws_comes_from_what_the_core_holds` | D1 · D8: the addresses and the day |
//! | `the_code_the_page_draws_is_the_apps` | the digests of what the core's test holds to the app: the QR, the addresses |
//! | `every_edge_hands_the_page_over_and_shows_the_app_without_it` | D4 · acceptance 9, as written; live in `scripts/tests/test_public_edge.sh` ⑩ |

use std::collections::BTreeMap;

use axum::http::Uri;
use momo_settings::InvitePageSaid;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

use super::sheet::digest;
use super::view::{Homes, HOMES};
use super::words::WORDS;
use super::*;

/// Made up, and of the shape the server makes.
const CODE: &str = "Zr7-mAdE_uP-fOr-A-tEsT_oNlY-0qXw";
const LANGUAGES: [&str; 7] = ["ko", "en", "ja", "zh-CN", "zh-TW", "es-MX", "fr"];

struct Answer {
    status: u16,
    headers: BTreeMap<String, String>,
    body: String,
}

/// A server with the page switched on or off, and nothing behind its pool.
fn state(enabled: bool) -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials");
    AppState::new(
        pool,
        "join-page-test-signing-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_join_page_enabled(enabled)
}

/// Its address, once it listens.
async fn serve(state: AppState) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let address = listener.local_addr().expect("address").to_string();
    let app = crate::build_app(state);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    address
}

/// One request, written out: a client would refuse half of the hosts asked for here. `Date` is the only header left out.
async fn ask(address: &str, method: &str, path: &str, headers: &[(&str, &str)]) -> Answer {
    let mut stream = tokio::net::TcpStream::connect(address)
        .await
        .expect("connect");
    let mut asked = format!("{method} {path} HTTP/1.1\r\nconnection: close\r\n");
    if !headers.iter().any(|(name, _)| *name == "host") {
        asked += "host: team.example.com\r\n";
    }
    for (name, value) in headers {
        asked += &format!("{name}: {value}\r\n");
    }
    stream
        .write_all((asked + "\r\n").as_bytes())
        .await
        .expect("ask");
    let mut said = Vec::new();
    stream.read_to_end(&mut said).await.expect("answer");
    // A picture is no text, and is only asked whether it is there.
    let said = String::from_utf8_lossy(&said);
    let (head, body) = said.split_once("\r\n\r\n").expect("a head and a body");
    let mut lines = head.lines();
    let status = lines
        .next()
        .and_then(|line| line.split(' ').nth(1))
        .expect("a status");
    let mut headers = BTreeMap::new();
    for line in lines {
        let (name, value) = line.split_once(": ").expect("a header");
        let twice = headers.insert(name.to_string(), value.to_string());
        assert!(twice.is_none(), "{name} twice");
    }
    headers.remove("date");
    Answer {
        status: status.parse().expect("a number"),
        headers,
        body: body.to_string(),
    }
}

async fn get(address: &str, path: &str) -> Answer {
    ask(address, "GET", path, &[]).await
}

fn invite(workspace: &str, maker: Option<&str>, locale: Option<&'static str>) -> InvitePage {
    InvitePage {
        workspace: workspace.to_string(),
        locale,
        said: maker.map(|maker| InvitePageSaid {
            maker: maker.to_string(),
            people: 1,
            ends_at_ms: 1_798_758_000_000,
            ends_on: (1, 1),
        }),
    }
}

fn drawn(visit: &Visit, language: &str, homes: &Homes) -> String {
    view::page(
        visit,
        words::for_reader(language),
        Some("https://team.example.com"),
        homes,
    )
}

fn live(invite: InvitePage) -> Visit {
    Visit::Live {
        code: CODE.to_string(),
        invite,
    }
}

/// What `name` says in the head of the page.
fn meta<'a>(page: &'a str, name: &str) -> Option<&'a str> {
    let line = page
        .lines()
        .find(|line| line.contains(&format!("\"{name}\" content=")))?;
    line.split_once("content=\"")?.1.strip_suffix("\">")
}

/// The one element of the page between these two.
fn between<'a>(page: &'a str, open: &str, close: &str) -> &'a str {
    assert_eq!(page.matches(open).count(), 1, "one {open}");
    let (_, rest) = page.split_once(open).expect("it opens");
    rest.split_once(close).expect("it closes").0
}

/// What a person reads, scene and pieces included: the page without its style, its scripts and its tags.
fn read(page: &str) -> String {
    let body = between(page, "<body>", "<script type");
    let mut text = String::new();
    let mut inside = false;
    for c in body.chars() {
        match c {
            '<' => inside = true,
            '>' => {
                inside = false;
                text.push('\n');
            }
            c if !inside => text.push(c),
            _ => {}
        }
    }
    text
}

// ---------------------------------------------------------------------------
// the door
// ---------------------------------------------------------------------------

#[tokio::test]
async fn switched_off_the_page_is_an_unknown_address() {
    let (off, on) = (serve(state(false)).await, serve(state(true)).await);
    let picture = PICTURES.cometto.address();
    for method in ["GET", "HEAD"] {
        let unknown = ask(&off, method, "/no/such/address", &[]).await;
        assert_eq!(unknown.status, 404);
        for path in ["/join", &format!("/join?code={CODE}"), picture] {
            let answer = ask(&off, method, path, &[]).await;
            assert_eq!(answer.status, 404, "{method} {path} while it is off");
            assert_eq!(answer.headers, unknown.headers, "{method} {path}");
            assert_eq!(answer.body, unknown.body, "{method} {path}");
            let answer = ask(&on, method, path, &[]).await;
            assert_eq!(answer.status, 200, "{method} {path} while it is on");
            assert_eq!(answer.body.is_empty(), method == "HEAD", "{method} {path}");
        }
    }
    assert_eq!(ask(&on, "POST", "/join", &[]).await.status, 405);
    let gone = get(&on, "/join/art/cometto-perch.webp").await;
    assert_eq!(
        (gone.status, &*gone.headers["cache-control"]),
        (404, "no-store")
    );
}

#[tokio::test]
async fn a_picture_is_kept_and_the_page_is_not() {
    let on = serve(state(true)).await;
    for picture in PICTURES.all() {
        let head = ask(&on, "HEAD", picture.address(), &[]).await;
        assert_eq!(head.status, 200, "{}", picture.file);
        assert_eq!(head.headers["content-type"], picture.kind);
        assert_eq!(
            head.headers["content-length"],
            picture.bytes.len().to_string()
        );
        assert_eq!(
            head.headers["cache-control"],
            "public, max-age=31536000, immutable"
        );
        assert_eq!(head.headers["x-content-type-options"], "nosniff");
    }
}

#[tokio::test]
async fn a_link_without_one_whole_code_came_cut() {
    let on = serve(state(true)).await;
    let cut = get(&on, "/join").await;
    assert_eq!(cut.status, 200);
    assert!(cut.body.contains(WORDS[1].cut), "{}", read(&cut.body));
    for signing_in in [
        r#"<a class="button first" id="web" href="/">"#,
        "<a class=\"button first\" data-app>",
    ] {
        assert!(cut.body.contains(signing_in), "{signing_in}");
    }
    let (short, long) = (&CODE[..21], "a".repeat(87));
    for query in [
        "code=".to_string(),
        "code".to_string(),
        format!("code={short}"),
        format!("code={long}"),
        format!("code={CODE}&code={CODE}"),
        format!("code={CODE}&code="),
        format!("code={CODE}."),
        format!("code={CODE}%20"),
        format!("code=+{CODE}"),
        format!("code={CODE}%3Cscript%3E"),
        format!("code={}%C3%A9", &CODE[..30]),
        format!("Code={CODE}"),
        format!("join={CODE}"),
        "%".to_string(),
        "&&&==".to_string(),
    ] {
        let answer = get(&on, &format!("/join?{query}")).await;
        assert_eq!(answer.status, 200, "{query}");
        assert!(
            answer.body == cut.body,
            "not the page of a cut link: {query}"
        );
        assert_eq!(answer.headers, cut.headers, "{query}");
    }
    // The shortest and the longest that are one, whatever else is in the address: these are looked for.
    for code in [&"a".repeat(22), &"-".repeat(86), CODE] {
        for query in [
            format!("code={code}"),
            format!("server=https://elsewhere.example&code={code}&x=1"),
        ] {
            let answer = get(&on, &format!("/join?{query}")).await;
            assert!(
                answer
                    .body
                    .contains(&format!("href=\"/#join?code={code}\"")),
                "{query}"
            );
            assert!(!answer.body.contains("elsewhere"), "{query}");
        }
    }
}

/// Acceptance 8 and the api's half of 9: a database that does not answer is no reason to send somebody away. The ways in
/// need only the code, which is in the address.
#[tokio::test]
async fn without_a_database_the_page_is_there_without_a_name() {
    let on = serve(state(true)).await;
    let mut all = Vec::new();
    for language in LANGUAGES {
        let path = format!("/join?code={CODE}");
        let answer = ask(&on, "GET", &path, &[("accept-language", language)]).await;
        assert_eq!(answer.status, 200, "{language}");
        let words = words::for_reader(language);
        assert!(
            answer.body.contains(&format!("<h1>{}</h1>", words.invited)),
            "{language}"
        );
        assert!(
            answer
                .body
                .contains(&format!("href=\"/#join?code={CODE}\"")),
            "{language}"
        );
        assert_eq!(meta(&answer.body, "og:title"), Some("oort 초대"));
        assert_eq!(
            meta(&answer.body, "og:url"),
            Some(&*format!("http://team.example.com/join?code={CODE}"))
        );
        assert!(
            !answer.body.contains("id=\"until\""),
            "{language}: until when nobody knows"
        );
        all.push(answer.body);
    }
    // Who is signed in is not asked: whatever comes along with the request, it is the same page (D4).
    let signed_in = [
        ("accept-language", LANGUAGES[0]),
        ("authorization", "Bearer made-up"),
        ("cookie", "session=made-up"),
        ("user-agent", "facebookexternalhit/1.1; kakaotalk-scrap/1.0"),
    ];
    let same = ask(&on, "GET", &format!("/join?code={CODE}"), &signed_in).await;
    assert!(same.body == all[0], "the page follows who asks");
    all.dedup();
    assert_eq!(all.len(), LANGUAGES.len(), "a page for each language");
}

/// D4. The digests are taken here from what arrived, not from what the server meant to send.
#[tokio::test]
async fn every_answer_has_the_headers_and_allows_what_it_is_sent_with() {
    let on = serve(state(true)).await;
    for path in ["/join".to_string(), format!("/join?code={CODE}")] {
        for language in LANGUAGES {
            let answer = ask(&on, "GET", &path, &[("accept-language", language)]).await;
            let style = between(&answer.body, "<style>", "</style>");
            let script = between(&answer.body, "<script>", "</script>");
            let policy = format!(
                "default-src 'none'; script-src {}; style-src {}; img-src 'self'; connect-src 'none'; \
                 base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
                digest(script),
                digest(style),
            );
            let expected: BTreeMap<String, String> = [
                ("content-type", "text/html; charset=utf-8"),
                ("cache-control", "no-store"),
                ("vary", "*"),
                ("x-robots-tag", "noindex, nofollow"),
                ("referrer-policy", "no-referrer"),
                ("x-content-type-options", "nosniff"),
                ("content-security-policy", &policy),
                ("content-length", &answer.body.len().to_string()),
                ("connection", "close"),
            ]
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .into();
            assert_eq!(answer.headers, expected, "{path} in {language}");
            // The card comes before anything long: whoever collects it need not read that far.
            let (front, rest) = answer.body.split_once("<style>").expect("a style");
            assert!(front.len() < 2_000, "{} bytes in {path}", front.len());
            for line in ["og:title", "og:description", "og:image", "twitter:card"] {
                assert_eq!(front.matches(&format!("\"{line}\"")).count(), 1, "{line}");
                assert!(!rest.contains(&format!("\"{line}\"")), "{line}");
            }
            // Nothing the policy would stop: a style or a handler in an attribute, a file, a form, a frame.
            let markup = answer.body.replace(style, "").replace(script, "");
            for stopped in [
                " style=",
                " onclick=",
                " onload=",
                " onerror=",
                "<script src",
                "<link rel=\"style",
                "<form",
                "<iframe",
                "<base",
                "http-equiv",
            ] {
                assert!(!markup.contains(stopped), "{stopped} in {path}");
            }
            assert_eq!(
                markup.matches("<script").count(),
                2,
                "the data and the script"
            );
            // Pictures come from the one place there is, and nothing else is fetched.
            for part in markup
                .split("src=\"")
                .skip(1)
                .chain(style.split("url(").skip(1))
            {
                assert!(
                    part.starts_with(pictures::ROOM),
                    "{}",
                    &part[..part.len().min(60)]
                );
            }
        }
    }
}

/// The digest of a policy is what a browser takes it to be. The value is the example of the CSP specification.
#[test]
fn a_digest_is_the_one_browsers_take() {
    assert_eq!(
        digest("alert('Hello, world.');"),
        "'sha256-qznLcsROx4GACP2dm0UCKCzCG+HiZ1guq6ZZDob/Tng='"
    );
}

/// ADR-0243 D7: the desktop app's origin is let in by a layer around the whole router, which has its own `Vary`.
#[tokio::test]
async fn an_allowed_origin_does_not_make_the_page_one_to_keep() {
    let origins = crate::config::CorsConfig::parse(Some("tauri://localhost"));
    let address = serve(state(true).with_cors(origins)).await;
    let answer = ask(&address, "GET", "/join", &[("origin", "tauri://localhost")]).await;
    assert_eq!(
        answer.headers["access-control-allow-origin"],
        "tauri://localhost"
    );
    assert_eq!(answer.headers["vary"], "*");
}

// ---------------------------------------------------------------------------
// the turns of the look-ups
// ---------------------------------------------------------------------------

const SHORT: Duration = Duration::from_millis(40);
const LONG: Duration = Duration::from_secs(30);

#[tokio::test]
async fn a_look_up_waits_its_turn_and_gives_it_back() {
    let defaults = Lookups::default();
    assert_eq!(
        (
            defaults.slots.available_permits(),
            defaults.turn,
            defaults.within
        ),
        (8, Duration::from_secs(1), Duration::from_secs(2)),
        "the numbers of D6"
    );

    let lookups = Lookups::new(1, SHORT, LONG);
    let held = Arc::clone(&lookups.slots)
        .acquire_owned()
        .await
        .expect("a slot");
    assert_eq!(lookups.run(async { 1 }).await, None, "no turn in time");
    drop(held);
    assert_eq!(lookups.run(async { 1 }).await, Some(1));

    let within = SHORT * 5;
    let lookups = Lookups::new(1, LONG, within);
    let started = std::time::Instant::now();
    assert_eq!(
        lookups.run(std::future::pending::<()>()).await,
        None,
        "it took too long"
    );
    assert_eq!(
        lookups.run(async { 1 }).await,
        Some(1),
        "and its slot is back"
    );
    assert!(
        started.elapsed() >= within * 2,
        "not before the database has given up on the last thing it was asked: {:?}",
        started.elapsed()
    );
    assert_eq!(
        lookups.run(async { panic!("the look-up broke") }).await,
        None::<()>
    );
    assert_eq!(
        lookups.run(async { 1 }).await,
        Some(1),
        "after one that broke too"
    );
}

/// Somebody who opens the page and closes it at once, over and over, still has only so many look-ups running.
#[tokio::test]
async fn the_slot_is_not_given_back_by_hanging_up() {
    let lookups = Arc::new(Lookups::new(1, SHORT, LONG));
    let (finish, finished) = tokio::sync::oneshot::channel::<()>();
    let (started, starts) = tokio::sync::oneshot::channel::<()>();
    let asked = Arc::clone(&lookups);
    let request = tokio::spawn(async move {
        asked
            .run(async move {
                let _ = started.send(());
                let _ = finished.await;
            })
            .await
    });
    starts.await.expect("it runs");
    request.abort();
    let _ = request.await;
    assert_eq!(
        lookups.run(async { 1 }).await,
        None,
        "the work goes on, and so does its slot"
    );
    finish.send(()).expect("still there");
    let lookups = Lookups {
        turn: LONG,
        slots: Arc::clone(&lookups.slots),
        ..Lookups::new(1, LONG, LONG)
    };
    assert_eq!(lookups.run(async { 1 }).await, Some(1));
}

/// Every line logged while it listens.
#[derive(Clone, Default)]
struct Logged(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for Logged {
    fn write(&mut self, line: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("the log").extend_from_slice(line);
        Ok(line.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Logged {
    type Writer = Logged;

    fn make_writer(&'a self) -> Logged {
        self.clone()
    }
}

/// D5. That a look-up failed is written down, and what was looked for is not. The log of the real server, with a
/// database behind it, is read in `tests/join_page_pg.rs`.
#[tokio::test]
async fn a_look_up_that_fails_is_logged_without_the_code() {
    let log = Logged::default();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(log.clone())
        .finish();
    let _listening = tracing::subscriber::set_default(subscriber);
    let mut no_turn = state(true);
    no_turn.join_page_lookups = Arc::new(Lookups::new(0, SHORT, LONG));
    for (state, why) in [
        (state(true), "the look-up failed"),
        (no_turn, "no turn, or no answer in time"),
    ] {
        let address = serve(state).await;
        for _ in 0..5 {
            let answer = get(&address, &format!("/join?code={CODE}")).await;
            assert_eq!(answer.status, 200);
        }
        let said = String::from_utf8(log.0.lock().expect("the log").clone()).expect("text");
        assert_eq!(said.matches(why).count(), 1, "one line for five: {said}");
        assert!(!momo_test_support::shows_code(&said, CODE), "{why}: {said}");
    }
}

/// Nobody signs in to open this page, so what the log gets from it does not grow with how often it is asked for.
#[test]
fn what_keeps_going_wrong_is_written_down_once_a_minute() {
    let (trouble, start) = (Recurring::default(), Instant::now());
    let at = |seconds| trouble.again(start + Duration::from_secs(seconds));
    assert_eq!(at(0), Some(0), "the first time, at once");
    for second in 1..60 {
        assert_eq!(at(second), None, "{second}s after the line");
    }
    assert_eq!(at(60), Some(59), "a minute later, with how many there were");
    assert_eq!(at(61), None);
    assert_eq!(at(600), Some(1), "and none is left out");
    assert_eq!(at(700), Some(0));
}

// ---------------------------------------------------------------------------
// what is said
// ---------------------------------------------------------------------------

/// Acceptance 4: names, the host the request names, and the address the operator set.
#[tokio::test]
async fn whatever_a_name_or_the_address_says_is_text() {
    const NASTY: &str = "\"'><script>alert(1)</script><!--{code}\u{2028}\u{202E}&lt;";
    let shown = "&quot;&#39;&gt;&lt;script&gt;alert(1)&lt;/script&gt;";
    for language in LANGUAGES {
        let words = words::for_reader(language);
        let page = drawn(
            &live(invite(NASTY, Some(NASTY), Some(words.language))),
            language,
            &HOMES,
        );
        assert_eq!(
            page.matches("<script").count(),
            2,
            "{language}: the data and the script"
        );
        assert!(!page.contains("alert(1)</script>"), "{language}");
        for unseen in ['\u{2028}', '\u{202E}'] {
            assert!(!page.contains(unseen), "{language}: {unseen:?}");
        }
        for place in ["og:title", "og:description"] {
            let said = meta(&page, place).unwrap_or_else(|| panic!("{place}"));
            assert!(said.contains(shown), "{language} {place}: {said}");
        }
        let heading = between(&page, "<h1>", "</h1>");
        assert_eq!(heading.matches(shown).count(), 2, "{language}: {heading}");
        assert!(
            heading.contains("&lt;!--{code} "),
            "a place in a name is not filled: {heading}"
        );
    }

    // A client can put anything in `Host`; what cannot be part of an address is no address (ADR-0167), the rest is text.
    let on = serve(state(true)).await;
    let path = format!("/join?code={CODE}");
    for (host, address) in [
        ("a\"><script>alert(1)</script>", None),
        ("a\"onload=alert(1)", Some("a&quot;onload=alert(1)")),
        ("a'><b>", Some("a&#39;&gt;&lt;b&gt;")),
        ("team.example.com@elsewhere.example", None),
        ("[::1]:8080", Some("[::1]:8080")),
    ] {
        let answer = ask(&on, "GET", &path, &[("host", host)]).await;
        assert_eq!(answer.status, 200, "{host}");
        assert!(
            !answer.body.contains(host) || address == Some(host),
            "{host} as it came"
        );
        let url = address.map(|address| format!("http://{address}/join?code={CODE}"));
        assert_eq!(meta(&answer.body, "og:url"), url.as_deref(), "{host}");
        let picture = meta(&answer.body, "og:image").expect("a picture");
        let from = address.map_or(String::new(), |address| format!("http://{address}"));
        assert!(
            picture.starts_with(&format!("{from}/join/art/card.")),
            "{host}: {picture}"
        );
    }
}

/// D2 and acceptance 5.
#[test]
fn the_card_says_what_it_may() {
    let card = |visit: &Visit| {
        // Whoever reads it for the card says nothing about who will see it: the card is the same in every language.
        let cards: Vec<_> = LANGUAGES
            .map(|language| {
                let page = drawn(visit, language, &HOMES);
                let (_, after) = page
                    .split_once("<meta charset=\"utf-8\">\n")
                    .expect("a head");
                after.split_once("<title>").expect("a title").0.to_string()
            })
            .to_vec();
        assert!(
            cards.iter().all(|card| *card == cards[0]),
            "the card follows the reader"
        );
        let said = |name: &str| meta(&cards[0], name).unwrap_or_default().to_string();
        assert_eq!(said("description"), said("og:description"));
        let picture = said("og:image");
        let picture = picture
            .strip_prefix("https://team.example.com/join/art/")
            .expect("whole")
            .to_string();
        (
            said("og:title"),
            said("og:description"),
            picture.split('.').next().unwrap().to_string(),
            said("og:url"),
        )
    };
    let link = format!("https://team.example.com/join?code={CODE}");
    let two = "초대를 받았어요. You’re invited.";
    for (locale, maker, title, description, picture) in [
        (
            Some("ko-KR"),
            Some("백지안"),
            "아침상자에 초대해요",
            "백지안님이 보냈어요. 1월 1일까지, 한 명",
            "card-ko",
        ),
        (
            Some("en-US"),
            Some("Jian"),
            "You’re invited to 아침상자",
            "From Jian. For 1 person, until January 1",
            "card-en",
        ),
        (
            Some("ja-JP"),
            Some("ジアン"),
            "아침상자に招待します",
            "ジアンさんから。1月1日まで、1人",
            "card",
        ),
        // The language without the time zone: no person and no day.
        (
            Some("ko-KR"),
            None,
            "아침상자에 초대해요",
            "초대를 받았어요.",
            "card-ko",
        ),
        // Neither: a server's or a command's. The name alone, and two languages.
        (None, None, "아침상자", two, "card"),
    ] {
        let made = card(&live(invite("아침상자", maker, locale)));
        let expected = (
            title.to_string(),
            description.to_string(),
            picture.to_string(),
            link.clone(),
        );
        assert_eq!(made, expected, "{locale:?} {maker:?}");
    }
    // Without a name to show there is one card, and only an invite that may still be used repeats its address.
    let unnamed = |url: &str| {
        (
            "oort 초대".to_string(),
            two.to_string(),
            "card".to_string(),
            url.to_string(),
        )
    };
    assert_eq!(card(&Visit::Nameless { code: CODE.into() }), unnamed(&link));
    assert_eq!(
        card(&live(invite("\u{200B}", None, Some("ko-KR")))),
        unnamed(&link)
    );
    assert_eq!(card(&Visit::Over), unnamed(""));
    assert_eq!(card(&Visit::Cut), unnamed(""));
}

#[test]
fn the_page_says_what_it_may_in_seven_languages() {
    // As long as a name can get: forty characters of eleven each.
    let longest = "👩🏽\u{200D}👩🏽\u{200D}👧🏽\u{200D}👦🏽".repeat(41);
    for language in LANGUAGES {
        let words = words::for_reader(language);
        for visit in [
            live(invite(&longest, Some(&longest), Some(words.language))),
            live(invite("아침상자", Some("백지안"), None)),
            live(invite("아침상자", None, None)),
            Visit::Nameless {
                code: "a".repeat(86),
            },
            Visit::Over,
            Visit::Cut,
        ] {
            let page = drawn(&visit, language, &HOMES);
            assert!(page.len() < 60_000, "{language}: {} bytes", page.len());
            assert!(page.contains(&format!("<html lang=\"{}\">", words.language)));
            assert!(
                !read(&page).contains('{'),
                "{language}: a place nobody filled"
            );
            // The server's address is there in every state (D2), and never on the card.
            assert!(
                page.contains("<span data-server>team.example.com</span>"),
                "{language}"
            );
            let dead = matches!(visit, Visit::Over | Visit::Cut);
            assert_eq!(
                page.contains(CODE) || page.contains(&"a".repeat(86)),
                !dead,
                "{language}"
            );
        }
        let page = drawn(
            &live(invite("아침상자", Some("백지안"), None)),
            language,
            &HOMES,
        );
        let until = words::for_reader(language)
            .until_some_day(1)
            .replace("{day}", &words.day((1, 1)));
        assert!(
            page.contains(&format!("<p class=\"meta\" id=\"until\">{until}</p>")),
            "{language}: {until}"
        );
        // Nobody to name and no day to say.
        let page = drawn(&live(invite("아침상자", None, None)), language, &HOMES);
        assert!(
            !page.contains("id=\"until\"") && page.contains("\"ends\":null"),
            "{language}"
        );
    }
}

/// D3 is held byte for byte on a real database; this is what the page of a dead one says.
#[test]
fn an_invite_nobody_can_use_says_what_to_do_and_where_to_sign_in() {
    let page = drawn(&Visit::Over, "ko", &HOMES);
    let read = read(&page);
    for line in [
        "이 초대는 지금 쓸 수 없어요",
        "보낸 분께 새 링크를 부탁해 주세요.",
        "이미 들어왔다면",
        "웹에서 로그인",
        "oort에서 로그인",
    ] {
        assert!(read.contains(line), "{line}");
    }
    assert!(page.contains(r#"id="web" href="/">웹에서 로그인</a>"#));
    assert!(page.contains(r#"<script type="application/json" id="told">{}</script>"#));
    assert!(drawn(&Visit::Cut, "ko", &HOMES)
        .contains("<p class=\"meta\">받은 주소를 통째로 눌러 주세요.</p>"));
}

/// The five names the drawing was tried with: two letters, six, twelve, an English one, a very long one.
#[test]
fn a_long_name_leaves_the_seat_to_the_word_oort() {
    for (name, seat) in [
        ("달빛", "<b class=\"name\">달빛</b>"),
        ("아침상자", "<b class=\"name\">아침상자</b>"),
        ("아침상자모임", "<b class=\"name long\">아침상자모임</b>"),
        ("Mellow", "<b class=\"name\">Mellow</b>"),
        ("달빛서점아침상자운영모임", "<svg class=\"oort\""),
        (
            "Alexandria Reading Club of Saturday Mornings",
            "<svg class=\"oort\"",
        ),
        ("\u{200B}", "<svg class=\"oort\""),
    ] {
        let page = drawn(&live(invite(name, None, None)), "ko", &HOMES);
        let scene = between(
            &page,
            "<div class=\"sky\"></div>\n",
            "\n<div class=\"cometto\"",
        );
        assert!(scene.starts_with(seat), "{name}: {scene}");
    }
}

/// A browser draws `فريق الصباح` from its right end, and the words beside it would turn with it. The title and the card are
/// plain text and have no such element.
#[test]
fn a_name_written_from_right_to_left_stands_by_itself() {
    let heading = |workspace: &str, maker: &str| {
        let page = drawn(
            &live(invite(workspace, Some(maker), Some("ko-KR"))),
            "ko",
            &HOMES,
        );
        assert_eq!(
            page.matches("<bdi>").count(),
            page.matches("</bdi>").count()
        );
        let (title, _) = page.split_once("<style>").expect("a style");
        assert!(
            title.contains(workspace) && !title.contains("bdi"),
            "{title}"
        );
        between(&page, "<h1>", "</h1>").to_string()
    };
    assert_eq!(
        heading("فريق الصباح", "백지안"),
        "백지안님이 <bdi>فريق الصباح</bdi>에 초대했어요"
    );
    assert_eq!(
        heading("아침상자", "דנה"),
        "<bdi>דנה</bdi>님이 아침상자에 초대했어요"
    );
    assert_eq!(
        heading("아침상자", "백지안"),
        "백지안님이 아침상자에 초대했어요",
        "one word stays one"
    );
}

/// Sixteen marks under a letter reach the lines below the heading: until when, and which server this is (D2). The
/// stylesheet cuts them off there. What it looks like was measured in two browsers; this holds the line that does it.
#[test]
fn a_name_is_not_painted_over_what_stands_under_it() {
    let heading = between(SHEET.style.as_str(), "\nh1 { ", " }\n");
    assert!(
        heading.contains("clip-path: inset(-.25em -1em -.4em);"),
        "{heading}"
    );
}

/// D8. The day the app is in the App Store, one constant changes.
#[test]
fn before_the_app_store_the_web_stands_first_on_a_phone() {
    assert_eq!((HOMES.mac, HOMES.iphone), ("https://app.oor7.com/", None));
    let visit = live(invite("아침상자", Some("백지안"), Some("ko-KR")));
    let piece = |page: &str, name: &str| {
        between(
            page,
            &format!("<template id=\"piece-{name}\">"),
            "</template>",
        )
        .to_string()
    };

    let page = drawn(&visit, "ko", &HOMES);
    let phone = piece(&page, "ios");
    assert!(phone.contains("지금은 팀에서 보낸 TestFlight 초대로 받아요."));
    assert!(
        phone.contains(r#"<a class="button" data-app>아이폰 앱으로 참여</a>"#),
        "{phone}"
    );
    assert!(!phone.contains("first"), "the web is first: {phone}");
    assert!(
        !page.contains("piece-steps-ios"),
        "there is nothing to get yet"
    );

    let out = Homes {
        iphone: Some("https://apps.apple.com/app/id0"),
        ..HOMES
    };
    let page = drawn(&visit, "ko", &out);
    let phone = piece(&page, "ios");
    let get = r#"<a class="button first" data-get href="https://apps.apple.com/app/id0" target="_blank" rel="noopener noreferrer">아이폰 앱으로 참여</a>"#;
    assert!(phone.contains(get), "{phone}");
    assert!(phone.contains("이미 있어요") && !phone.contains("TestFlight"));
    assert!(piece(&page, "steps-ios").contains("App Store에서 받아요"));

    // A Mac is the same on both sides of that day.
    for homes in [HOMES, out] {
        let page = drawn(&visit, "ko", &homes);
        let mac = piece(&page, "mac");
        assert!(mac.contains(r#"data-get href="https://app.oor7.com/" target="_blank" rel="noopener noreferrer">맥 앱으로 참여</a>"#));
        for line in ["이미 있어요", "폰으로 참여", "카메라로 찍어요"] {
            assert!(mac.contains(line), "{line}");
        }
        assert!(
            !page.contains("shape-rendering"),
            "a small code that WebKit draws so cannot be read"
        );
        assert!(piece(&page, "steps-mac").contains("받은 파일을 열고 끌어 옮겨요"));
    }
}

/// I-8: nothing here is opened, sent or fetched before somebody presses something. What the script presses for them would
/// have to be one of these.
#[test]
fn the_script_goes_nowhere_by_itself() {
    let script = SHEET.script.as_str();
    for way_out in [
        "location=",
        "location =",
        ".href = location",
        "location.assign",
        "location.replace",
        "window.open",
        "open(",
        "history.",
        ".click()",
        "dispatchEvent",
        "submit(",
        "fetch(",
        "XMLHttpRequest",
        "sendBeacon",
        "WebSocket",
        "EventSource",
        "import(",
        "new Image",
        "setInterval",
        "serviceWorker",
        "localStorage",
        "sessionStorage",
        "document.cookie",
        "innerHTML",
        "eval(",
    ] {
        assert!(!script.contains(way_out), "{way_out}");
    }
    // The one place it writes an address into is a link somebody has to press.
    assert_eq!(script.matches(".href = ").count(), 1);
    assert!(script.contains("one.href = appLink"));
}

/// The addresses and the day come out of the functions the core's test holds to the app's readers, and nowhere else are
/// they put together: what is drawn, what opens the app, what is copied and what is read is one and the same invite.
#[test]
fn what_the_script_says_and_draws_comes_from_what_the_core_holds() {
    let script = SHEET.script.as_str();
    for line in [
        "const { link, app: appLink, server } = addressesOf(location, told.code);",
        "const copies = { server, code: told.code, link };",
        "const modules = qrModules(link);",
        "const text = copies[button.dataset.copy];",
        "if (told.ends) at(\"until\").textContent = untilHere(told, document.documentElement.lang);",
        "one.textContent = copies.server;",
    ] {
        assert!(script.contains(line), "{line}");
    }
    for (once, times) in [("oort://", 1), ("/join?code=", 1), ("location", 1)] {
        assert_eq!(script.matches(once).count(), times, "{once}");
    }
}

/// The scripts the core's own tests run (`joinPageScripts.test.ts`): the encoder is held to the app's there, module by
/// module, and the page is pressed. Whoever changes one of them here is sent there by this digest.
#[test]
fn the_code_the_page_draws_is_the_apps() {
    let held: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../../packages/momo-core/src/features/auth/__fixtures__/join-page-scripts.json"
    ))
    .expect("JSON");
    for (file, text) in [
        ("qr.js", include_str!("qr.js")),
        ("device.js", include_str!("device.js")),
        ("address.js", include_str!("address.js")),
        ("page.js", include_str!("page.js")),
    ] {
        assert_eq!(
            held["sha256"][file],
            momo_wire::sha256_hex(text.as_bytes()),
            "{file} changed: run packages/momo-core/src/features/auth/joinPageScripts.test.ts and write its digest down"
        );
    }
}

#[test]
fn the_address_is_read_the_way_the_app_reads_one() {
    let code = |address: &str| the_code(&address.parse::<Uri>().expect("an address"));
    assert_eq!(code(&format!("/join?code={CODE}")).as_deref(), Some(CODE));
    // Escaped or not, it is the same code.
    assert_eq!(
        code(&format!("/join?code={}", CODE.replace('-', "%2D"))).as_deref(),
        Some(CODE)
    );
    assert_eq!(
        code(&format!("/join?a=%E0%A4%A&code={CODE}")).as_deref(),
        Some(CODE)
    );
    // What it says is a code is one as it stands: every other door would look for the very same.
    let said = code(&format!("/join?code={CODE}")).expect("a code");
    assert_eq!(
        momo_settings::normalized_invite_code(&said).ok(),
        Some(said)
    );
    assert_eq!(code("/join"), None);
}

/// Taking a line of this out of any edge leaves the page unreachable there, or a person without the app when the page
/// is not to be had. What the lines do is asked of the edges themselves in `scripts/tests/test_public_edge.sh` ⑩.
#[test]
fn every_edge_hands_the_page_over_and_shows_the_app_without_it() {
    let edges = [
        (
            "Caddyfile",
            include_str!("../../../../../../infra/rust/Caddyfile"),
        ),
        (
            "Caddyfile.local",
            include_str!("../../../../../../infra/rust/Caddyfile.local"),
        ),
        (
            "Caddyfile.host-network",
            include_str!("../../../../../../infra/rust/Caddyfile.host-network"),
        ),
        (
            "Caddyfile.railway",
            include_str!("../../../../../../infra/railway/Caddyfile.railway"),
        ),
    ];
    for (edge, text) in edges {
        let said = |line: &str| text.lines().filter(|l| l.trim() == line).count();
        for line in [
            "handle /join/art/* {",
            "@join path /join /join/*",
            "handle @join {",
            "@no_page status 404 5xx",
            "handle_response @no_page {",
            "handle_errors {",
            "handle @join_app {",
            "request_header -If-*",
            "request_header -Range",
            "status 200",
            r#"error @edge_error "{err.message}" {err.status_code}"#,
        ] {
            assert_eq!(said(line), 1, "{edge}: {line}");
        }
        // The app is shown in two places, under one policy.
        let policies: Vec<&str> = text
            .lines()
            .map(str::trim)
            .filter(|l| l.starts_with("header Content-Security-Policy "))
            .collect();
        assert_eq!(policies.len(), 2, "{edge}");
        assert_eq!(policies[0], policies[1], "{edge}");
    }
}
