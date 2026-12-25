//! The page an invite link opens, on a real PostgreSQL (ADR-0243 D1 · D2 · D3 · D5 · D6 · D11, #4253).
//!
//! What the page says without a database is held next to it (`src/routes/join_page/tests.rs`). That every single
//! condition ends an invite here as it does at the other doors is in `invite_rules_pg.rs`.
//!
//! | test | what it holds |
//! |---|---|
//! | `a_dead_invite_and_one_nobody_made_are_one_answer` | acceptance 2: seven reasons × seven languages × GET and HEAD, headers included |
//! | `a_person_and_a_day_are_named_only_for_an_app_that_showed_them` | acceptance 5: the language and the time zone, both or neither |
//! | `neither_the_role_nor_how_many_came_in_can_be_told` | D2 |
//! | `opening_it_a_hundred_times_changes_nothing` | acceptance 3: every table with this workspace in it, not only the two; D4: it could not |
//! | `a_slow_database_costs_the_name_and_nothing_else` | acceptance 8 · D6: eight at once, whoever hangs up, and the database gives up too |
//! | `making_an_invite_says_where_its_page_is` | D1 · D11, and an old app making it anew |
//! | `no_log_line_and_no_metric_has_the_code` | acceptance 1, the api's half: the real binary, read whole, read halfway and joined |
//!
//!   `cargo test -p momo-server --test join_page_pg -- --ignored --test-threads=1`

mod common;

use std::collections::BTreeMap;
use std::fs::File;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx::postgres::PgConnectOptions;
use momo_db::{sqlx, PgPool};
use momo_server::config::{RateLimitConfig, T3Settings};
use momo_server::routes::join_page::Lookups;
use momo_server::AppState;
use momo_test_support::{
    database_url, ensure_schema_and_roles, made_up_code, momo_app_password, momo_app_pool_with_max,
    shows_code, superuser_pool, test_lock,
};
use reqwest::Method;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use uuid::Uuid;

const LANGUAGES: [&str; 7] = ["ko", "en", "ja", "zh-CN", "zh-TW", "es-MX", "fr"];
const OPERATORS: &str = "https://team.example.com";
const STATUS_TOKEN: &str = "join-page-test-status-token-0123456789abcdef";

/// The status, every header but `Date`, and the body.
type Answer = (u16, Vec<(String, String)>, String);

struct World {
    su: PgPool,
    http: reqwest::Client,
    base: String,
}

/// An invite somebody could use, in a workspace of its own.
struct Planted {
    ws: Uuid,
    maker: Uuid,
    id: Uuid,
    code: String,
}

impl World {
    async fn boot(tune: impl FnOnce(AppState) -> AppState) -> World {
        World::boot_with(8, tune).await
    }

    async fn boot_with(connections: u32, tune: impl FnOnce(AppState) -> AppState) -> World {
        ensure_schema_and_roles();
        let app = momo_app_pool_with_max(connections).await;
        let state = AppState::new(
            app,
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_rate_limit(RateLimitConfig {
            per_ip_limit: 0,
            ..RateLimitConfig::default()
        })
        .with_join_page_enabled(true);
        World {
            su: superuser_pool().await,
            http: reqwest::Client::new(),
            base: serve_state_with_connect_info(tune(state)).await,
        }
    }

    /// Five people until 2099-12-31 20:00 UTC: the first of January in Seoul, still December in New York.
    async fn plant(&self, workspace: &str, maker: &str, metadata: Value) -> Planted {
        let (ws, maker_id, id) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let code = made_up_code(id.as_bytes());
        let sql = format!(
            "INSERT INTO workspace (id, slug, name) VALUES ('{ws}', 'jp-{ws}', '{workspace}'); \
             INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{maker_id}', '{ws}', 'human', '{maker}', 'u{handle}'); \
             INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
               VALUES ('{maker_id}', '{ws}', '{maker_id}@page.test', true, momo_password_hash('{TEST_PASSWORD}')); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{ws}', '{maker_id}', 'owner'); \
             INSERT INTO channel (id, workspace_id, kind, name, created_by) \
               VALUES ('{room}', '{ws}', 'public', 'general', '{maker_id}'); \
             INSERT INTO invite_code (id, workspace_id, code_hash, code_preview, role, max_uses, created_by, expires_at, \
                                      metadata) \
               VALUES ('{id}', '{ws}', momo_invite_code_hash('{code}'), right('{code}', 6), 'member', 5, '{maker_id}', \
                       '2099-12-31T20:00:00Z', '{metadata}');",
            handle = &maker_id.simple().to_string()[..12],
            room = Uuid::new_v4(),
        );
        sqlx::raw_sql(&sql)
            .execute(&self.su)
            .await
            .unwrap_or_else(|error| panic!("{sql}: {error}"));
        Planted {
            ws,
            maker: maker_id,
            id,
            code,
        }
    }

    async fn open(&self, method: Method, code: &str, language: &str) -> Answer {
        let request = self
            .http
            .request(method, format!("{}/join?code={code}", self.base))
            .header("accept-language", language);
        let response = request.send().await.expect("the page");
        let headers = response
            .headers()
            .iter()
            .filter(|(name, _)| *name != "date");
        let headers = headers
            .map(|(name, value)| (name.to_string(), value.to_str().expect("text").to_string()))
            .collect();
        let status = response.status().as_u16();
        (status, headers, response.text().await.expect("the body"))
    }

    async fn page(&self, code: &str, language: &str) -> String {
        let (status, _, page) = self.open(Method::GET, code, language).await;
        assert_eq!(status, 200);
        page
    }

    /// Every row of this workspace, in every table that has a workspace in it: what it says, who wrote it last and who
    /// has it locked.
    async fn everything(&self, ws: Uuid) -> BTreeMap<String, String> {
        let tables: Vec<String> = sqlx::query_scalar(
            "SELECT format('%I.%I', n.nspname, c.relname) FROM pg_class c \
               JOIN pg_namespace n ON n.oid = c.relnamespace \
               JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped \
              WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition",
        )
        .fetch_all(&self.su)
        .await
        .expect("the tables");
        let mut rows = BTreeMap::new();
        for table in tables {
            let sql = format!(
                "SELECT count(*) || ':' || coalesce(md5(string_agg(\
                            concat_ws(' ', t.xmin, t.xmax, t.*::text), E'\\n' ORDER BY t.tableoid, t.ctid)), '') \
                   FROM {table} t WHERE t.workspace_id = $1"
            );
            let said: String = sqlx::query_scalar(&sql)
                .bind(ws)
                .fetch_one(&self.su)
                .await
                .unwrap_or_else(|error| panic!("{sql}: {error}"));
            rows.insert(table, said);
        }
        rows
    }

    async fn join(&self, code: &str) -> u16 {
        let person = json!({
            "code": code, "email": format!("{}@join.test", Uuid::new_v4()), "displayName": "박서연",
            "password": TEST_PASSWORD,
        });
        let joined = self
            .http
            .post(format!("{}/v1/join", self.base))
            .json(&person);
        joined.send().await.expect("join").status().as_u16()
    }
}

/// What an app that showed its person the card sends along.
fn from_an_app(locale: &str, time_zone: &str) -> Value {
    json!({"card": {"locale": locale, "timeZone": time_zone}})
}

/// A change no door makes by itself, whatever a trigger would say to it.
async fn force(su: &PgPool, sql: &str) {
    let sql =
        format!("SET session_replication_role = replica; {sql}; RESET session_replication_role;");
    sqlx::raw_sql(&sql)
        .execute(su)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"));
}

/// What `name` says in the head of the page.
fn meta<'a>(page: &'a str, name: &str) -> Option<&'a str> {
    let line = page
        .lines()
        .find(|line| line.contains(&format!("\"{name}\" content=")))?;
    line.split_once("content=\"")?.1.strip_suffix("\">")
}

/// ADR-0243 D3 · I-3. Somebody with a code learns that it cannot be used and nothing about why, or whose it was. Each of
/// these is a workspace, a maker and a language of its own, so whatever of them got into the page would tell it apart.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_dead_invite_and_one_nobody_made_are_one_answer() {
    let _guard = test_lock().await;
    let w = World::boot(|state| state).await;
    let mut dead = vec![
        ("nobody made it, the shortest", "g".repeat(22)),
        ("nobody made it, the longest", "g".repeat(86)),
    ];
    let cards = [
        json!({}),
        from_an_app("ko-KR", "Asia/Seoul"),
        from_an_app("fr-FR", "Europe/Paris"),
    ];
    for (at, (reason, change)) in [
        ("revoked", "UPDATE invite_code SET revoked_at = now(), revoked_by = created_by WHERE id = '{invite}'"),
        (
            "past its day",
            "UPDATE invite_code SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' \
              WHERE id = '{invite}'",
        ),
        ("no seat left", "UPDATE invite_code SET used_count = max_uses WHERE id = '{invite}'"),
        ("a paused role", "UPDATE invite_code SET role = 'guest' WHERE id = '{invite}'"),
        ("its maker suspended", "UPDATE member SET status = 'suspended' WHERE id = '{maker}'"),
        ("its maker out of the workspace", "DELETE FROM workspace_membership WHERE member_id = '{maker}'"),
        ("its maker a member", "UPDATE workspace_membership SET role = 'member' WHERE member_id = '{maker}'"),
        ("its workspace deleted", "UPDATE workspace SET deleted_at = now() WHERE id = '{ws}'"),
    ]
    .into_iter()
    .enumerate()
    {
        let (workspace, maker) = (format!("팀 {at}"), format!("사람 {at}"));
        let invite = w.plant(&workspace, &maker, cards[at % cards.len()].clone()).await;
        assert!(w.page(&invite.code, "ko").await.contains(&workspace), "{reason}: alive before");
        let change = change
            .replace("{invite}", &invite.id.to_string())
            .replace("{maker}", &invite.maker.to_string())
            .replace("{ws}", &invite.ws.to_string());
        force(&w.su, &change).await;
        dead.push((reason, invite.code));
    }

    let nobody = made_up_code(b"nobody made this one");
    let mut wrong = Vec::new();
    for language in LANGUAGES {
        for method in [Method::GET, Method::HEAD] {
            let expected = w.open(method.clone(), &nobody, language).await;
            assert_eq!(expected.0, 200);
            assert_eq!(expected.2.is_empty(), method == Method::HEAD);
            for (reason, code) in &dead {
                let said = w.open(method.clone(), code, language).await;
                if said != expected {
                    wrong.push(format!("{reason} × {method} in {language}"));
                }
                assert!(
                    !shows_code(&said.2, code),
                    "{reason}: the code is in the page"
                );
            }
        }
    }
    // Nor by how long it took: the page asks whether the maker may still make one whatever the row says, and when there is
    // no row. While that cannot be answered, none of them is.
    let hurried = World::boot(|mut state| {
        let within = Duration::from_millis(300);
        state.join_page_lookups = Arc::new(Lookups::new(8, Duration::from_secs(5), within));
        state
    })
    .await;
    let mut held = w.su.begin().await.expect("begin");
    sqlx::query("LOCK TABLE workspace_membership IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *held)
        .await
        .expect("lock");
    for (reason, code) in &dead {
        if !hurried
            .page(code, "ko")
            .await
            .contains("<h1>초대를 받았어요</h1>")
        {
            wrong.push(format!("{reason} × by the time it took"));
        }
    }
    held.rollback().await.expect("let go");
    assert!(wrong.is_empty(), "told apart:\n{}", wrong.join("\n"));
}

/// ADR-0243 D2. Whoever approves an invite somebody else's tool asked for did not see the card, and is not on it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_person_and_a_day_are_named_only_for_an_app_that_showed_them() {
    let _guard = test_lock().await;
    let w = World::boot(|state| state).await;
    let bilingual = "초대를 받았어요. You’re invited.";
    for (metadata, title, description) in [
        (
            from_an_app("ko-KR", "Asia/Seoul"),
            "아침상자에 초대해요",
            "백지안님이 보냈어요. 1월 1일까지, 5명",
        ),
        (
            from_an_app("en-US", "America/New_York"),
            "You’re invited to 아침상자",
            "From 백지안. For 5 people, until December 31",
        ),
        (
            json!({"card": {"locale": "ko-KR"}}),
            "아침상자에 초대해요",
            "초대를 받았어요.",
        ),
        (
            json!({"card": {"timeZone": "Asia/Seoul"}}),
            "아침상자",
            bilingual,
        ),
        (json!({}), "아침상자", bilingual),
    ] {
        let named = description.contains("백지안");
        let invite = w.plant("아침상자", "백지안", metadata.clone()).await;
        for language in LANGUAGES {
            let page = w.page(&invite.code, language).await;
            // The card is the maker's: the same whoever reads it.
            assert_eq!(
                meta(&page, "og:title"),
                Some(title),
                "{metadata} in {language}"
            );
            assert_eq!(
                meta(&page, "og:description"),
                Some(description),
                "{metadata} in {language}"
            );
            assert_eq!(page.contains("백지안"), named, "{metadata} in {language}");
            assert_eq!(
                page.contains("<p class=\"meta\" id=\"until\">"),
                named,
                "{metadata} in {language}"
            );
            assert_eq!(
                page.contains("\"ends\":4102430400000"),
                named,
                "{metadata} in {language}"
            );
            assert!(page.contains("아침상자"), "the workspace is always named");
        }
    }
}

/// ADR-0243 D2: the role is for the screen that makes the invite. Here it is changed under the same link, and so is how
/// many came in, and the page is the same to the byte.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn neither_the_role_nor_how_many_came_in_can_be_told() {
    let _guard = test_lock().await;
    let w = World::boot(|state| state).await;
    for metadata in [from_an_app("ko-KR", "Asia/Seoul"), json!({})] {
        let invite = w.plant("아침상자", "백지안", metadata).await;
        let id = invite.id;
        let set = |change: &str| format!("UPDATE invite_code SET {change} WHERE id = '{id}'");
        let before = w.open(Method::GET, &invite.code, "ko").await;
        force(&w.su, &set("used_count = 4")).await;
        assert!(
            w.open(Method::GET, &invite.code, "ko").await == before,
            "how many came in"
        );

        force(
            &w.su,
            &set("used_count = 0, max_uses = 1, expires_at = now() + interval '3 days'"),
        )
        .await;
        let member = w.open(Method::GET, &invite.code, "ko").await;
        force(&w.su, &set("role = 'admin'")).await;
        let admin = w.open(Method::GET, &invite.code, "ko").await;
        assert!(admin.2.contains("아침상자"), "still one that can be used");
        assert!(admin == member, "the role");
        for id in [invite.ws, invite.maker, invite.id] {
            for id in [id.to_string(), id.simple().to_string()] {
                assert!(!admin.2.contains(&id), "an id is in the page");
            }
        }
    }
}

/// ADR-0243 D4 · I-2. A messenger, a virus scanner and a mail filter all open the link before anybody presses it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn opening_it_a_hundred_times_changes_nothing() {
    let _guard = test_lock().await;
    let w = World::boot(|state| state).await;
    let invite = w
        .plant("아침상자", "백지안", from_an_app("ko-KR", "Asia/Seoul"))
        .await;
    let before = w.everything(invite.ws).await;
    for table in [
        "public.invite_code",
        "public.invite_code_redemption",
        "public.audit_log",
    ] {
        assert!(before.contains_key(table), "{table} is looked at");
    }
    for at in 0..100 {
        let method = if at % 4 == 0 {
            Method::HEAD
        } else {
            Method::GET
        };
        assert_eq!(w.open(method, &invite.code, LANGUAGES[at % 7]).await.0, 200);
    }
    assert_eq!(w.everything(invite.ws).await, before);

    // And it is still there to be used; this is what a change looks like.
    assert_eq!(w.join(&invite.code).await, 201);
    let after = w.everything(invite.ws).await;
    for table in ["public.invite_code", "public.invite_code_redemption"] {
        assert_ne!(after[table], before[table], "{table}");
    }

    // Nor could it change anything: with this rule the database shows an invite only to a transaction that may not write.
    // The rule is gone again before anybody is asked what came of it.
    let drop_rule = "DROP POLICY IF EXISTS only_to_readers ON invite_code";
    let rule = format!(
        "{drop_rule}; CREATE POLICY only_to_readers ON invite_code AS RESTRICTIVE FOR SELECT TO momo_app \
           USING (current_setting('transaction_read_only') = 'on')"
    );
    sqlx::raw_sql(&rule).execute(&w.su).await.expect("a rule");
    let page = w.open(Method::GET, &invite.code, "ko").await.2;
    sqlx::raw_sql(drop_rule)
        .execute(&w.su)
        .await
        .expect("no rule");
    assert!(
        page.contains("아침상자"),
        "the page looks its invite up in a transaction that may write"
    );
}

/// ADR-0243 D6. The database stands still on the invites. Whoever opens the page gets one without a name whose ways in
/// work; no more than eight of them ask at once, those who hang up included; and the database is not left with questions
/// nobody waits for.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_slow_database_costs_the_name_and_nothing_else() {
    let _guard = test_lock().await;
    // More connections than turns: it is the turns that are held here.
    let w = Arc::new(World::boot_with(24, |state| state).await);
    let invite = w
        .plant("아침상자", "백지안", from_an_app("ko-KR", "Asia/Seoul"))
        .await;
    let waiting = || async {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
              WHERE datname = current_database() AND usename = 'momo_app' AND wait_event_type = 'Lock'",
        )
        .fetch_one(&w.su)
        .await
        .expect("who waits");
        waiting
    };
    let mut held = w.su.begin().await.expect("begin");
    sqlx::query("LOCK TABLE invite_code IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *held)
        .await
        .expect("lock");

    let address = w
        .base
        .strip_prefix("http://")
        .expect("an address")
        .to_string();
    for _ in 0..40 {
        let mut gone = tokio::net::TcpStream::connect(&address)
            .await
            .expect("connect");
        let asked = format!(
            "GET /join?code={} HTTP/1.1\r\nhost: {address}\r\n\r\n",
            invite.code
        );
        gone.write_all(asked.as_bytes()).await.expect("ask");
    }
    let asked: Vec<_> = (0..12)
        .map(|_| {
            let (w, code) = (Arc::clone(&w), invite.code.clone());
            tokio::spawn(async move { w.open(Method::GET, &code, "ko").await })
        })
        .collect();
    let mut most = 0;
    while !asked.iter().all(|one| one.is_finished()) {
        most = most.max(waiting().await);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(most, 8, "how many asked the database at once");
    for one in asked {
        let (status, _, page) = one.await.expect("answered");
        assert_eq!(status, 200);
        assert!(page.contains("<h1>초대를 받았어요</h1>"), "without a name");
        assert!(
            page.contains(&format!("href=\"/#join?code={}\"", invite.code)),
            "and with the way in"
        );
    }
    // The table is still locked. Everybody has stopped waiting for it.
    let started = Instant::now();
    while waiting().await > 0 {
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "the database goes on asking"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // The turns come back by themselves, and the name with them.
    held.rollback().await.expect("let go");
    let started = Instant::now();
    while !w
        .page(&invite.code, "ko")
        .await
        .contains("백지안님이 아침상자에 초대했어요")
    {
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "the name does not come back"
        );
    }
}

/// ADR-0243 D1 · D11. The app writes the new link when the answer says there is a page behind it, and puts the
/// operator's address in front. An invite made anew says what this request says and nothing of the one before.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn making_an_invite_says_where_its_page_is() {
    let _guard = test_lock().await;
    for (enabled, operators) in [
        (true, Some(OPERATORS)),
        (true, None),
        (false, Some(OPERATORS)),
        (false, None),
    ] {
        let which = format!("page {enabled}, address {operators:?}");
        let w = World::boot(|state| {
            state.with_join_page_enabled(enabled).with_t3(T3Settings {
                public_base_url: operators.map(|address| format!("{address}/")),
                ..Default::default()
            })
        })
        .await;
        let owner = w.plant("아침상자", "백지안", json!({})).await;
        let email = format!("{}@page.test", owner.maker);
        let token = common::login(&w.http, &w.base, owner.ws, &email).await;
        let invites = format!("{}/v1/workspaces/{}/invites", w.base, owner.ws);
        let made = |path: String, body: Option<Value>| {
            let request = w.http.post(path).bearer_auth(&token);
            let request = match body {
                Some(body) => request.json(&body),
                None => request,
            };
            async move {
                let response = request.send().await.expect("make");
                assert_eq!(response.status(), 201);
                response.json::<Value>().await.expect("JSON")
            }
        };
        let card =
            json!({"role": "member", "maxUses": 1, "locale": "ko-KR", "timeZone": "Asia/Seoul"});
        let first = made(invites.clone(), Some(card)).await;
        let invite = first["invite"]["id"].as_str().expect("an id");
        // An app from before there was a page: no body.
        let anew = made(format!("{invites}/{invite}/regenerate"), None).await;
        for (made, named) in [(&first, true), (&anew, false)] {
            assert_eq!(
                made.get("joinPage"),
                enabled.then_some(&json!(true)),
                "{which}"
            );
            assert_eq!(
                made.get("publicBaseUrl"),
                operators.map(|address| json!(address)).as_ref(),
                "{which}"
            );
            let code = made["code"].as_str().expect("the code");
            let (status, _, page) = w.open(Method::GET, code, "ko").await;
            assert_eq!(status, if enabled { 200 } else { 404 }, "{which}");
            if enabled {
                // The address the link has: the operator's, or the one it was asked at.
                let front = operators.unwrap_or(&w.base);
                if named {
                    assert!(
                        page.contains("<h1>이 초대는 지금 쓸 수 없어요</h1>"),
                        "{which}: made anew since"
                    );
                    assert_eq!(meta(&page, "og:url"), None, "{which}");
                } else {
                    assert_eq!(
                        meta(&page, "og:url"),
                        Some(&*format!("{front}/join?code={code}")),
                        "{which}"
                    );
                    assert!(
                        page.contains("아침상자") && !page.contains("백지안"),
                        "{which}: nobody showed it"
                    );
                }
                let picture = meta(&page, "og:image").expect("a picture");
                assert!(
                    picture.starts_with(&format!("{front}/join/art/")),
                    "{which}: {picture}"
                );
            }
        }
    }
}

/// A running `momo-server`, stopped by its own PID however the test ends.
struct Binary {
    child: Child,
    log: PathBuf,
    base: String,
}

impl Binary {
    async fn start(log_level: &str) -> Binary {
        let port = {
            let free = std::net::TcpListener::bind("127.0.0.1:0").expect("a free port");
            free.local_addr().expect("its number").port()
        };
        let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL");
        let url = format!(
            "postgres://momo_app:{}@{}:{}/{}",
            momo_app_password(),
            options.get_host(),
            options.get_port(),
            options.get_database().unwrap_or("momo")
        );
        let log = std::env::temp_dir().join(format!("momo-join-page-{}.log", Uuid::new_v4()));
        let sink = File::create(&log).expect("a log file");
        let child = Command::new(env!("CARGO_BIN_EXE_momo-server"))
            .env_clear()
            .env("HOST", "127.0.0.1")
            .env("PORT", port.to_string())
            .env("DATABASE_URL", url)
            .env("JWT_HMAC", TEST_JWT_SECRET)
            .env(
                "WEBHOOK_INGRESS_MASTER_KEY",
                "join-page-test-ingress-key-0123456789abcdef",
            )
            .env(
                "OUTBOUND_WEBHOOK_MASTER_KEY",
                "join-page-test-outbound-key-0123456789abcdef",
            )
            .env("MOMO_ENV", "local")
            .env("MOMO_SCHEDULER_ENABLED", "0")
            .env("OORT_STATUS_ENABLED", "true")
            .env("OORT_STATUS_TOKEN", STATUS_TOKEN)
            .env("OORT_METRICS_ENABLED", "true")
            .env("MOMO_JOIN_PAGE_ENABLED", "true")
            .env("RUST_LOG", log_level)
            .env("NO_COLOR", "1")
            .stdout(Stdio::from(sink.try_clone().expect("the same log")))
            .stderr(Stdio::from(sink))
            .spawn()
            .expect("momo-server starts");
        let mut binary = Binary {
            child,
            log,
            base: format!("http://127.0.0.1:{port}"),
        };
        let started = Instant::now();
        while !binary.said().contains("listening") {
            let ended = binary.child.try_wait().expect("its state");
            assert!(
                ended.is_none() && started.elapsed() < Duration::from_secs(60),
                "{}",
                binary.said()
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        binary
    }

    fn said(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }
}

impl Drop for Binary {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_file(&self.log);
    }
}

/// ADR-0243 D5 · I-1. The address has the code in it, so the address is written nowhere: not when the page is opened, not
/// when somebody hangs up halfway, not when the database fails, not when the code is used. The most talkative log there is
/// says no more than the one an operator has.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn no_log_line_and_no_metric_has_the_code() {
    let _guard = test_lock().await;
    let mut w = World::boot(|state| state).await;
    for log_level in ["info", "trace"] {
        let binary = Binary::start(log_level).await;
        w.base = binary.base.clone();
        let card = || from_an_app("ko-KR", "Asia/Seoul");
        let live = w.plant("아침상자", "백지안", card()).await;
        let dead = w.plant("아침상자", "백지안", card()).await;
        force(
            &w.su,
            &format!(
                "UPDATE invite_code SET revoked_at = now(), revoked_by = created_by WHERE id = '{}'",
                dead.id
            ),
        )
        .await;
        let nobodys = made_up_code(log_level.as_bytes());
        let cut = &live.code[..15];

        for code in [&live.code, &dead.code, &nobodys, cut] {
            for method in [Method::GET, Method::HEAD, Method::POST] {
                w.open(method, code, "ko").await;
            }
        }
        let address = w
            .base
            .strip_prefix("http://")
            .expect("an address")
            .to_string();
        for _ in 0..20 {
            let mut gone = tokio::net::TcpStream::connect(&address)
                .await
                .expect("connect");
            let asked = format!(
                "GET /join?code={} HTTP/1.1\r\nhost: {address}\r\n\r\n",
                live.code
            );
            gone.write_all(asked.as_bytes()).await.expect("ask");
            gone.read_exact(&mut [0; 200])
                .await
                .expect("the first of it");
        }
        let mut held = w.su.begin().await.expect("begin");
        sqlx::query("LOCK TABLE invite_code IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *held)
            .await
            .expect("lock");
        let (_, _, page) = w.open(Method::GET, &live.code, "ko").await;
        assert!(
            page.contains("<h1>초대를 받았어요</h1>"),
            "the database did not answer"
        );
        held.rollback().await.expect("let go");
        assert_eq!(w.join(&live.code).await, 201);
        assert_eq!(w.join(&dead.code).await, 410);

        let metrics = w
            .http
            .get(format!("{}/metrics", w.base))
            .header("x-oort-status-token", STATUS_TOKEN)
            .send()
            .await
            .expect("metrics");
        assert_eq!(metrics.status(), 200);
        let metrics = metrics.text().await.expect("text");
        assert!(metrics.contains("oort_http_requests_total"), "{metrics}");
        let log = binary.said();
        assert!(
            log.contains("an invite page is shown without a name"),
            "it does write a log: {log}"
        );
        let mut rows = String::new();
        for of in [&live, &dead] {
            let audited: Option<String> = sqlx::query_scalar(
                "SELECT (SELECT string_agg(a::text, ' ') FROM audit_log a WHERE a.workspace_id = $1) \
                     || (SELECT coalesce(string_agg(o::text, ' '), '') FROM outbox o WHERE o.workspace_id = $1)",
            )
            .bind(of.ws)
            .fetch_one(&w.su)
            .await
            .expect("the audit");
            rows += &audited.unwrap_or_default();
        }
        assert!(
            rows.contains(&live.ws.to_string()),
            "somebody came in, and that is written down"
        );
        for code in [&live.code, &dead.code, &nobodys] {
            for (place, text) in [
                ("the log", &log),
                ("the metrics", &metrics),
                ("the audit", &rows),
            ] {
                assert!(
                    !shows_code(text, code),
                    "{place} at {log_level} has a code in it"
                );
            }
        }
    }
}
