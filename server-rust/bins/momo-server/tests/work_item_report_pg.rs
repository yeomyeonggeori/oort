//! #8080 (ADR-0222 증보 2026-12-22 K5 · 칸 DW-8) — 코딩 도구의 진행 보고: a person's developer connection leaves
//! start · one line · a link on its owner's work item. The real router on a `momo_app` (NOBYPASSRLS) pool, both doors.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `the_report_scope_opens_one_route_and_nothing_else` | `dev:work:write` alone is 403 with nothing written; `dev:work:report` is 200; with it closing, creating, editing, reassigning, progress and link routes stay 403; an app session, an agent and a guest are refused | the route's scope in the closed table, or the handler's own scope check |
//! | `report_needs_read_and_respects_the_cap` | no `dev:work:read` → card 400, cap PATCH 400, row refused by the CHECK; a cap saved before the scope existed keeps it closed (card 400, use 403, tool unlisted) until an admin turns it on | the combination rule, the cap, the CHECK |
//! | `a_connection_reports_only_on_its_owners_item` | someone else's item 403 for an admin's connection too; not visible · outside the channel list = the bytes of a missing number; after reassignment the next request is 403 | the assignee check, the channel list |
//! | `a_tool_line_is_always_an_agent_report` | `origin` · `actorMemberId` · `state` · `title` are 400; the progress log gains no row; the database still refuses a person as `origin = agent` there and an agent as the author here | `deny_unknown_fields`, the separate table |
//! | `only_the_assignee_reads_when_the_tool_reported` | for an admin and a member the list, the item, the events and the links hold the text and no time or count; the writer has them; five reports leave no hole in `seq`; the connection's recent calls show no report to anyone | the masking |
//! | `a_note_from_a_tool_puts_no_frame_on_the_room` | five lines 0 frames; a status that moved 1; the same status again 0; a link 1 | emitting on a line |
//! | `a_tool_link_moves_no_signal_until_confirmed_in_the_app` | a merged PR moves nothing until a person confirms the link in the app | `COUNTS_FOR_SIGNAL` / `link_dto` |
//! | `one_report_with_status_text_and_link_is_one_retryable_write` | three rows at once; the retry writes nothing and answers the same; a failure on one keeps none; a URL already there is left out | the kind in the unique key, the one transaction |
//! | `a_connection_gets_the_narrow_work_item` | no `run`, no `problem`, no line of anyone else's on every work answer a connection gets; REST = tool | the `own_only` leg |
//! | `reports_are_idempotent_budgeted_and_rolling` | one key twice = one row, another body 409, the seventh a minute 429 over REST and MCP together, the oldest **request** rolls off whole past 200 rows; two sends of one key at once write one row | the key, the item budget, the roll |
//! | `a_closed_work_item_takes_no_report` | 409 once closed; an earlier key still answers | the closed check |
//! | `a_projects_item_takes_a_line_and_a_link_but_no_status` | a status is a 409 with nothing written, whatever comes with it; another connection, 「쓰지 않기」 and an archived project are refused; a paused one takes a line | the refusal in `report_in_tx`, `Reach::of` |
//! | `a_connection_lists_one_way_to_work` | limited to a project: take and hand on, no start; any other: start alone | `human_connection_view` |
//! | `a_person_takes_back_their_own_tools_line` | their own `note`, in the app, closed and archived too; anyone else's, a status and a link are 404 | the author and the kind in `remove_line` |
//! | `a_work_item_holds_fifty_links_from_tools` | the fifty-first link is a 409 with nothing written, status and line included; a URL already there and a report without a link still go; one taken off makes room; a person's own links are not counted | `tool_links_full_in_tx` |
//! | `a_line_is_shown_only_while_its_writer_can_take_it_back` | the writer leaves the room, the project or the workspace: nobody is shown their line, on the item or in the list; back again, it is there and they take it back | `item_seen_by_sql` in `load_tool_reports_in_tx` |
//! | `a_tool_status_change_ends_following` | a status from a tool counts as set by hand; a line does not | `status_set_at` |
//! | `a_work_only_connection_reads_no_message_text_through_a_title_of_a_report` | a title that came from a message is withheld on the report's own answer | `withhold_message_title` |
//!
//! `#[ignore]` — needs a real Postgres (superuser `DATABASE_URL`):
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo@127.0.0.1:55880/momo \
//!   cargo test -p momo-server --test work_item_report_pg -- --ignored --test-threads=1
//! ```

#[path = "common/apps_pg.rs"]
mod apps_pg;

use std::collections::BTreeSet;
use std::net::SocketAddr;
use std::sync::OnceLock;

use apps_pg::{
    ensure_schema_and_roles, join_channel, momo_app_pool, seed_channel, seed_generic_agent_bearer,
    seed_human, seed_managed_agent, seed_workspace, superuser_pool, TEST_JWT_SECRET,
};
use momo_auth::{issue_dev_card_in_tx, DevTool, NewDevCard, DEV_FIXED_POLICY};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_server::{build_app, AppState};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

const REPORT: [&str; 3] = ["dev:identity", "dev:work:read", "dev:work:report"];
const WRITE: [&str; 3] = ["dev:identity", "dev:work:read", "dev:work:write"];
const PASSWORD: &str = "work-item-report-pg-password";
const PR: &str = "https://github.com/acme/app/pull/7";

async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

struct Person {
    id: Uuid,
    jwt: String,
}

struct World {
    http: reqwest::Client,
    base: String,
    su: PgPool,
    app: PgPool,
    ws: Uuid,
    owner: Person,
    admin: Person,
    member: Person,
    outsider: Person,
    /// Everyone but `outsider` sits here.
    room: Uuid,
    /// `member` alone sits here.
    other_room: Uuid,
}

#[derive(Debug, PartialEq)]
struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    #[track_caller]
    fn expect(self, status: u16) -> Value {
        assert_eq!(
            self.status,
            status,
            "{}",
            String::from_utf8_lossy(&self.body)
        );
        self.json()
    }
}

async fn world() -> World {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let ws = seed_workspace(&su).await;
    let person = |role: &'static str, name: &'static str| {
        let su = su.clone();
        async move {
            let (id, jwt) = seed_human(&su, ws, role, name).await;
            Person { id, jwt }
        }
    };
    let owner = person("owner", "owner").await;
    let admin = person("admin", "admin").await;
    let member = person("member", "member").await;
    let outsider = person("member", "outsider").await;
    let room = seed_channel(&su, ws, "private", &[member.id, admin.id, owner.id]).await;
    let other_room = seed_channel(&su, ws, "private", &[member.id]).await;
    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_projects_enabled(true);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address: SocketAddr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let service = build_app(state).into_make_service_with_connect_info::<SocketAddr>();
        let _ = axum::serve(listener, service).await;
    });
    World {
        http: reqwest::Client::new(),
        base: format!("http://{address}"),
        su,
        app,
        ws,
        owner,
        admin,
        member,
        outsider,
        room,
        other_room,
    }
}

impl World {
    async fn card(&self, member: Uuid, scopes: &[&str], channels: Option<&[Uuid]>) -> String {
        self.card_row(member, scopes, channels).await.1
    }

    async fn card_row(
        &self,
        member: Uuid,
        scopes: &[&str],
        channels: Option<&[Uuid]>,
    ) -> (Uuid, String) {
        let ws = self.ws;
        let card = NewDevCard {
            label: "시험 도구".to_string(),
            tool: DevTool::ClaudeCode,
            scopes: scopes.iter().map(|scope| (*scope).to_string()).collect(),
            channel_ids: channels.map(<[Uuid]>::to_vec),
            expires_in_days: 30,
        };
        let issued = with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                Ok::<_, DbError>(
                    issue_dev_card_in_tx(conn, ws, member, &card, DEV_FIXED_POLICY).await?,
                )
            })
        })
        .await
        .expect("the card transaction")
        .expect("a member may hold a card");
        (issued.id, issued.secret)
    }

    async fn rest(&self, method: Method, tail: &str, bearer: &str, body: Option<Value>) -> Reply {
        let url = format!("{}/v1/workspaces/{}/{tail}", self.base, self.ws);
        let mut request = self.http.request(method, url).bearer_auth(bearer);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.expect("send");
        Reply {
            status: response.status().as_u16(),
            body: response.bytes().await.expect("body").to_vec(),
        }
    }

    async fn get(&self, tail: &str, bearer: &str) -> Reply {
        self.rest(Method::GET, tail, bearer, None).await
    }

    async fn report(&self, number: i64, bearer: &str, mut body: Value) -> Reply {
        name_key(&mut body);
        let tail = format!("work-items/{number}/report");
        self.rest(Method::POST, &tail, bearer, Some(body)).await
    }

    async fn mcp(&self, bearer: &str, method: &str, params: Value) -> Reply {
        let mut request = self
            .http
            .post(format!("{}/v1/mcp/me", self.base))
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2025-11-25")
            .header("mcp-method", method)
            .bearer_auth(bearer);
        if let Some(name) = params["name"].as_str() {
            request = request.header("mcp-name", name);
        }
        let response = request
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}))
            .send()
            .await
            .expect("send");
        Reply {
            status: response.status().as_u16(),
            body: response.bytes().await.expect("body").to_vec(),
        }
    }

    /// `(isError, structuredContent)` of a tool that ran.
    async fn tool(&self, bearer: &str, name: &str, mut arguments: Value) -> (bool, Value) {
        name_key(&mut arguments);
        let params = json!({"name": name, "arguments": arguments});
        let answer = self.mcp(bearer, "tools/call", params).await.expect(200);
        let result = &answer["result"];
        (
            result["isError"].as_bool().expect("a tool result"),
            result["structuredContent"].clone(),
        )
    }

    async fn tools(&self, bearer: &str) -> BTreeSet<String> {
        let listing = self.mcp(bearer, "tools/list", json!({})).await.expect(200);
        listing["result"]["tools"]
            .as_array()
            .expect("tools")
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_string())
            .collect()
    }

    /// An open item of `person`, made in the app.
    async fn item(&self, person: &Person, channel: Uuid) -> i64 {
        let body = json!({"title": "결제 화면 고치기", "homeChannelId": channel});
        self.rest(Method::POST, "work-items", &person.jwt, Some(body))
            .await
            .expect(201)["workItem"]["number"]
            .as_i64()
            .unwrap()
    }

    async fn count(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sql)
            .bind(self.ws)
            .fetch_one(&self.su)
            .await
            .unwrap_or_else(|error| panic!("{sql}: {error}"))
    }

    async fn rows(&self) -> i64 {
        self.count("SELECT count(*) FROM work_item_tool_report WHERE workspace_id = $1")
            .await
    }

    async fn links(&self) -> i64 {
        self.count("SELECT count(*) FROM work_item_link WHERE workspace_id = $1")
            .await
    }

    async fn frames(&self) -> i64 {
        self.count(
            "SELECT count(*) FROM outbox WHERE workspace_id = $1 \
               AND payload->'data'->>'type' LIKE 'work_item.%'",
        )
        .await
    }

    async fn log_rows(&self) -> i64 {
        self.count("SELECT count(*) FROM work_item_event WHERE workspace_id = $1")
            .await
    }

    async fn status(&self, number: i64) -> Value {
        self.get(&format!("work-items/{number}"), &self.member.jwt)
            .await
            .expect(200)["workItem"]["openStatus"]
            .clone()
    }

    /// A session the password door made: the connection routes check the login behind the bearer.
    async fn login(&self, person: &Person) -> String {
        let email: String = sqlx::query_scalar(
            "UPDATE human SET password_hash = momo_password_hash($2), email_verified = true \
              WHERE member_id = $1 RETURNING email::text",
        )
        .bind(person.id)
        .bind(PASSWORD)
        .fetch_one(&self.su)
        .await
        .expect("a person with an email");
        let response = self
            .http
            .post(format!("{}/v1/auth/login", self.base))
            .json(&json!({"email": email, "password": PASSWORD, "workspace": self.ws.to_string()}))
            .send()
            .await
            .expect("login");
        assert_eq!(response.status(), 200);
        let body: Value = response.json().await.expect("login body");
        body["accessToken"].as_str().unwrap().to_string()
    }

    async fn sql(&self, sql: &str) {
        sqlx::query(sql)
            .execute(&self.su)
            .await
            .unwrap_or_else(|error| panic!("{sql}: {error}"));
    }
}

/// The tests name their keys in words; what goes out is the UUID a word always stands for. `!word` goes out as is.
fn name_key(body: &mut Value) {
    if let Some(word) = body["clientRequestId"].as_str() {
        let sent = match word.strip_prefix('!') {
            Some(raw) => raw.to_string(),
            None => key(word),
        };
        body["clientRequestId"] = json!(sent);
    }
}

fn key(word: &str) -> String {
    let mut bytes = [0; 16];
    for (at, byte) in word.bytes().enumerate() {
        bytes[at % 16] ^= byte;
    }
    Uuid::from_bytes(bytes).to_string()
}

fn note(key: &str, text: &str) -> Value {
    json!({"clientRequestId": key, "text": text})
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn the_report_scope_opens_one_route_and_nothing_else() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let frames = w.frames().await;

    let writer = w.card(w.member.id, &WRITE, None).await;
    let all =
        json!({"clientRequestId": "k", "openStatus": "in_progress", "text": "시작", "linkUrl": PR});
    let refused = w.report(number, &writer, all.clone()).await.expect(403);
    assert_eq!(refused["error"]["code"], "dev_scope_denied");
    for (who, bearer) in [("app", &w.member.jwt), ("app admin", &w.admin.jwt)] {
        w.report(number, bearer, all.clone()).await.expect(403);
        assert_eq!(w.rows().await, 0, "{who}");
    }
    let agent = seed_managed_agent(&w.su, w.ws, w.owner.id, "helper").await;
    join_channel(&w.su, w.ws, w.room, agent.id).await;
    let agent_bearer = seed_generic_agent_bearer(&w.su, w.ws, agent.id).await;
    w.report(number, &agent_bearer, all.clone())
        .await
        .expect(403);
    assert_eq!((w.rows().await, w.links().await), (0, 0));
    assert_eq!(w.frames().await, frames);
    assert_eq!(w.status(number).await, "planned");

    let reporter = w.card(w.member.id, &REPORT, None).await;
    assert_eq!(
        w.tools(&reporter).await,
        [
            "oort_me_whoami",
            "oort_me_work_list",
            "oort_me_work_get",
            "oort_me_work_start",
            "oort_me_work_report",
            "oort_me_work_link"
        ]
        .map(String::from)
        .into()
    );
    let done = w.report(number, &reporter, all).await.expect(200);
    assert_eq!(done["workItem"]["openStatus"], "in_progress");
    assert_eq!((w.rows().await, w.links().await), (3, 1));

    let link: Uuid = sqlx::query_scalar("SELECT id FROM work_item_link WHERE workspace_id = $1")
        .bind(w.ws)
        .fetch_one(&w.su)
        .await
        .unwrap();
    let item = format!("work-items/{number}");
    for (method, tail, body) in [
        (
            Method::POST,
            format!("{item}/close"),
            json!({"state": "done"}),
        ),
        (
            Method::POST,
            "work-items".into(),
            json!({"title": "t", "homeChannelId": w.room, "clientRequestId": "c"}),
        ),
        (
            Method::PATCH,
            item.clone(),
            json!({"openStatus": "planned"}),
        ),
        (
            Method::PUT,
            format!("{item}/assignee"),
            json!({"memberId": w.admin.id}),
        ),
        (Method::POST, format!("{item}/reopen"), json!({})),
        (
            Method::POST,
            format!("{item}/events"),
            json!({"kind": "prompt", "body": "x"}),
        ),
        (Method::GET, format!("{item}/events"), Value::Null),
        (Method::GET, format!("{item}/links"), Value::Null),
        (
            Method::POST,
            format!("{item}/links"),
            json!({"url": "https://github.com/acme/app/pull/8"}),
        ),
        (
            Method::POST,
            format!("{item}/links/{link}/confirm"),
            Value::Null,
        ),
        (Method::DELETE, format!("{item}/links/{link}"), Value::Null),
    ] {
        let body = (!body.is_null()).then_some(body);
        let reply = w.rest(method.clone(), &tail, &reporter, body).await;
        // A route that is not mounted at all is a 404 from the router, before any door.
        assert!(
            reply.status == 403 || (tail.ends_with("/reopen") && reply.status == 404),
            "{method} {tail}: {reply:?}"
        );
    }
    let still = w.get(&item, &w.member.jwt).await.expect(200);
    assert_eq!(still["workItem"]["state"], "open");
    assert_eq!(still["workItem"]["openStatus"], "in_progress");

    // The same person demoted to guest: the next request is refused.
    w.sql(&format!(
        "UPDATE workspace_membership SET role = 'guest' WHERE member_id = '{}'",
        w.member.id
    ))
    .await;
    w.report(number, &reporter, note("g", "게스트"))
        .await
        .expect(403);
    assert_eq!(w.rows().await, 3);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn report_needs_read_and_respects_the_cap() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let member_login = w.login(&w.member).await;
    let owner_login = w.login(&w.owner).await;
    let issue = |scopes: Value| {
        w.rest(
            Method::POST,
            "dev-access/credentials",
            &member_login,
            Some(json!({"name": "도구", "tool": "claude_code", "scopes": scopes, "currentPassword": PASSWORD})),
        )
    };
    let alone = issue(json!(["dev:work:report"])).await.expect(400);
    assert_eq!(alone["error"]["code"], "dev_scope_combination");
    let row = "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                 dev_form, dev_tool, expires_at) \
               SELECT $1, 'dev', $2, digest($3::text, 'sha256'), $4, 'x', 'card', 'cli', now() + interval '1 day'";
    for (scopes, allowed) in [
        (vec!["dev:identity", "dev:work:report"], false),
        (REPORT.to_vec(), true),
    ] {
        let inserted = sqlx::query(row)
            .bind(w.ws)
            .bind(w.member.id)
            .bind(Uuid::new_v4().to_string())
            .bind(&scopes)
            .execute(&w.su)
            .await;
        assert_eq!(inserted.is_ok(), allowed, "{scopes:?}: {inserted:?}");
    }

    // Never capped: the new word is open. A connection made before it existed did not gain it.
    issue(json!(["dev:work:read", "dev:work:report"]))
        .await
        .expect(201);
    let token = w.card(w.member.id, &REPORT, None).await;
    w.report(number, &token, note("before", "상한 전"))
        .await
        .expect(200);

    let patch = |body: Value| w.rest(Method::PATCH, "dev-access", &owner_login, Some(body));
    patch(json!({"allowedScopes": ["dev:identity", "dev:work:report"]}))
        .await
        .expect(400);
    // An admin who once narrowed the list has not said yes to the new word.
    patch(json!({"allowedScopes": ["dev:identity", "dev:work:read", "dev:work:write"]}))
        .await
        .expect(200);
    let capped = issue(json!(["dev:work:read", "dev:work:report"]))
        .await
        .expect(400);
    assert_eq!(capped["error"]["code"], "dev_scope_capped");
    let used = w
        .report(number, &token, note("capped", "상한 뒤"))
        .await
        .expect(403);
    assert_eq!(used["error"]["code"], "dev_scope_capped");
    assert!(!w.tools(&token).await.contains("oort_me_work_report"));
    assert_eq!(w.rows().await, 1);

    patch(json!({"allowedScopes": REPORT})).await.expect(200);
    w.report(number, &token, note("opened", "다시 켬"))
        .await
        .expect(200);
    assert!(w.tools(&token).await.contains("oort_me_work_report"));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn a_connection_reports_only_on_its_owners_item() {
    let _guard = test_lock().await;
    let w = world().await;
    let mine = w.item(&w.member, w.room).await;
    let elsewhere = w.item(&w.member, w.other_room).await;
    let body = note("k", "어디까지 했나");

    // Visible and someone else's: 403, whatever the workspace role.
    for person in [&w.admin, &w.owner] {
        let token = w.card(person.id, &REPORT, None).await;
        w.report(mine, &token, body.clone()).await.expect(403);
        let (refused, answer) = w
            .tool(
                &token,
                "oort_me_work_start",
                json!({"number": mine, "clientRequestId": "k"}),
            )
            .await;
        assert!(refused);
        assert_eq!(answer["status"], 403);
        // Not visible: the bytes of a number that does not exist.
        let hidden = w.report(elsewhere, &token, body.clone()).await;
        assert_eq!(hidden.status, 404);
        assert_eq!(hidden, w.report(9_999, &token, body.clone()).await);
    }
    let outsider = w.card(w.outsider.id, &REPORT, None).await;
    assert_eq!(
        w.report(mine, &outsider, body.clone()).await,
        w.report(9_999, &outsider, body.clone()).await
    );

    // My own item, outside this connection's channels.
    let narrowed = w.card(w.member.id, &REPORT, Some(&[w.room])).await;
    let outside = w.report(elsewhere, &narrowed, body.clone()).await;
    assert_eq!(outside.status, 404);
    assert_eq!(outside, w.report(9_999, &narrowed, body.clone()).await);
    assert_eq!(w.rows().await, 0);
    w.report(mine, &narrowed, body.clone()).await.expect(200);
    let wide = w.card(w.member.id, &REPORT, None).await;
    w.report(elsewhere, &wide, body).await.expect(200);
    assert_eq!(w.rows().await, 2);

    // Handed to someone else: the very next request.
    w.rest(
        Method::PUT,
        &format!("work-items/{mine}/assignee"),
        &w.member.jwt,
        Some(json!({"memberId": w.admin.id})),
    )
    .await
    .expect(200);
    w.report(mine, &wide, note("after", "넘긴 뒤"))
        .await
        .expect(403);
    // Nor does the earlier key answer any more.
    w.report(mine, &wide, note("k", "어디까지 했나"))
        .await
        .expect(403);
    assert_eq!(w.rows().await, 2);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn a_tool_line_is_always_an_agent_report() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let token = w.card(w.member.id, &REPORT, None).await;
    for (key, value) in [
        ("origin", json!("human")),
        ("actorMemberId", json!(w.admin.id)),
        ("state", json!("done")),
        ("title", json!("다른 제목")),
        ("createdAtMs", json!(1)),
        ("attachedVia", Value::Null),
    ] {
        let mut body = note("k", "한 줄");
        body[key] = value;
        w.report(number, &token, body).await.expect(400);
    }
    for bad in [
        json!({"clientRequestId": "k"}),
        json!({"text": "키 없음"}),
        json!({"clientRequestId": "k", "openStatus": "done"}),
        note("k", ""),
        note("k", "두\n줄"),
        note("k", "숨은\u{200B}글자"),
        note("k", &"가".repeat(201)),
        note("!", "x"),
        note("!report-1", "x"),
        json!({"clientRequestId": "k", "linkUrl": "https://example.com/acme/app/pull/1"}),
    ] {
        w.report(number, &token, bad).await.expect(400);
    }
    assert_eq!(w.rows().await, 0);
    let log = w.log_rows().await;
    let longest = "가".repeat(200);
    w.report(number, &token, note("long", &longest))
        .await
        .expect(200);
    w.tool(
        &token,
        "oort_me_work_start",
        json!({"number": number, "clientRequestId": "s"}),
    )
    .await;
    assert_eq!(w.rows().await, 2);
    assert_eq!(w.log_rows().await, log, "the progress log gained a row");

    // The two tables keep their sides: a person is no agent there, an agent is no author here.
    let agent = seed_managed_agent(&w.su, w.ws, w.owner.id, "helper").await;
    let item: Uuid = sqlx::query_scalar("SELECT id FROM work_item WHERE workspace_id = $1")
        .bind(w.ws)
        .fetch_one(&w.su)
        .await
        .unwrap();
    let as_agent = sqlx::query(
        "INSERT INTO work_item_event (workspace_id, work_item_id, kind, origin, actor_member_id, body) \
         VALUES ($1, $2, 'action', 'agent', $3, 'x')",
    )
    .bind(w.ws)
    .bind(item)
    .bind(w.member.id)
    .execute(&w.su)
    .await;
    assert!(as_agent.is_err());
    for (author, allowed) in [(agent.id, false), (w.member.id, true)] {
        let inserted = sqlx::query(
            "INSERT INTO work_item_tool_report (workspace_id, work_item_id, author_member_id, kind, \
                    body, client_request_id, request_hash, created_at) \
             VALUES ($1, $2, $3, 'note', 'x', 'direct', repeat('a', 64), now())",
        )
        .bind(w.ws)
        .bind(item)
        .bind(author)
        .execute(&w.su)
        .await;
        assert_eq!(inserted.is_ok(), allowed, "{inserted:?}");
    }
    // Another workspace sees none of it, and the API role cannot rewrite a line.
    let elsewhere = seed_workspace(&w.su).await;
    let mut tx = w.app.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(elsewhere.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let seen: i64 = sqlx::query_scalar("SELECT count(*) FROM work_item_tool_report")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(seen, 0);
    let rewritten = sqlx::query("UPDATE work_item_tool_report SET body = 'y'")
        .execute(&mut *tx)
        .await;
    assert!(rewritten.is_err());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn only_the_assignee_reads_when_the_tool_reported() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let item = format!("work-items/{number}");
    let (card, token) = w.card_row(w.member.id, &REPORT, None).await;
    let prompt = |body: &'static str| {
        w.rest(
            Method::POST,
            "work-items/1/events",
            &w.member.jwt,
            Some(json!({"kind": "prompt", "body": body})),
        )
    };
    assert_eq!(number, 1);
    let before = prompt("앞").await.expect(201)["event"]["seq"]
        .as_i64()
        .unwrap();
    for n in 1..=4 {
        w.report(number, &token, note(&format!("n{n}"), &format!("단계 {n}")))
            .await
            .expect(200);
    }
    let last = json!({"clientRequestId": "last", "openStatus": "in_progress", "text": "PR 열었어요", "linkUrl": PR});
    w.report(number, &token, last).await.expect(200);
    let after = prompt("뒤").await.expect(201)["event"]["seq"]
        .as_i64()
        .unwrap();
    assert_eq!(after, before + 1, "a report left a hole in seq");

    // The writer, in the app: the lines with their times.
    let own = w.get(&item, &w.member.jwt).await.expect(200);
    assert_eq!(own["workItem"]["toolReport"]["text"], "PR 열었어요");
    assert!(own["workItem"]["toolReport"]["reportedAtMs"].is_i64());
    let events = format!("{item}/events");
    let page = w.get(&events, &w.member.jwt).await.expect(200);
    let lines = page["toolReports"].as_array().expect("my lines");
    let kinds: Vec<&str> = lines.iter().map(|l| l["kind"].as_str().unwrap()).collect();
    assert_eq!(
        kinds,
        ["note", "note", "note", "note", "status", "note", "link"]
    );
    assert!(lines.iter().all(|line| line["createdAtMs"].is_i64()));
    assert_eq!(lines[0]["text"], "단계 1");
    let my_link = w
        .get(&format!("{item}/links"), &w.member.jwt)
        .await
        .expect(200)["links"][0]
        .clone();
    assert_eq!(lines[6]["linkId"], my_link["id"]);
    assert!(my_link["createdAtMs"].is_i64());
    // Only on the first page, and never among the events.
    let first = w
        .get(&format!("{events}?limit=1"), &w.member.jwt)
        .await
        .expect(200);
    assert!(first["toolReports"].is_array());
    let cursor = first["nextCursor"].as_str().expect("a second page");
    let second = w
        .get(&format!("{events}?limit=1&cursor={cursor}"), &w.member.jwt)
        .await
        .expect(200);
    assert!(second.get("toolReports").is_none(), "{second}");

    // Everyone else, the workspace admin and owner included: the latest text, no time, no count.
    for person in [&w.admin, &w.owner] {
        let one = w.get(&item, &person.jwt).await.expect(200)["workItem"]["toolReport"].clone();
        assert_eq!(one, json!({"text": "PR 열었어요"}));
        let listed = w.get("work-items", &person.jwt).await.expect(200);
        assert_eq!(listed["workItems"][0]["toolReport"], one);
        let page = w.get(&events, &person.jwt).await.expect(200);
        assert!(page.get("toolReports").is_none(), "{page}");
        assert!(!page.to_string().contains("단계"), "{page}");
        let links = w
            .get(&format!("{item}/links"), &person.jwt)
            .await
            .expect(200);
        let link = &links["links"][0];
        assert_eq!(link["attachedVia"], "dev");
        assert!(link.get("createdAtMs").is_none(), "{link}");
    }
    // Confirming hands the row back; that answer keeps the time out too.
    let link = my_link["id"].as_str().unwrap();
    let confirmed = w
        .rest(
            Method::POST,
            &format!("{item}/links/{link}/confirm"),
            &w.admin.jwt,
            None,
        )
        .await
        .expect(200);
    assert!(
        confirmed["link"].get("createdAtMs").is_none(),
        "{confirmed}"
    );
    // A link a person attached in the app keeps its time for everyone (the pair).
    let by_hand = json!({"url": "https://github.com/acme/app/pull/8"});
    w.rest(
        Method::POST,
        &format!("{item}/links"),
        &w.member.jwt,
        Some(by_hand),
    )
    .await
    .expect(201);
    let links = w
        .get(&format!("{item}/links"), &w.admin.jwt)
        .await
        .expect(200);
    assert!(links["links"][1]["createdAtMs"].is_i64());

    // The connection's recent calls, which an admin reads down the ladder, name no report.
    w.tool(
        &token,
        "oort_me_work_report",
        json!({"number": number, "text": "도구로", "clientRequestId": "t"}),
    )
    .await;
    w.tool(&token, "oort_me_whoami", json!({})).await;
    let owner_login = w.login(&w.owner).await;
    let calls = w
        .get(
            &format!("dev-access/credentials/{card}/calls"),
            &owner_login,
        )
        .await
        .expect(200)
        .to_string();
    assert!(calls.contains("oort_me_whoami"), "{calls}");
    assert!(!calls.contains("report"), "{calls}");

    // Handed over: the old lines are the writer's alone and the new assignee has no 「지금」.
    w.rest(
        Method::PUT,
        &format!("{item}/assignee"),
        &w.member.jwt,
        Some(json!({"memberId": w.admin.id})),
    )
    .await
    .expect(200);
    for person in [&w.admin, &w.member] {
        let one = w.get(&item, &person.jwt).await.expect(200);
        assert!(one["workItem"].get("toolReport").is_none(), "{one}");
    }
    let mine = w.get(&events, &w.member.jwt).await.expect(200);
    assert_eq!(mine["toolReports"].as_array().unwrap().len(), 8);
    let theirs = w.get(&events, &w.admin.jwt).await.expect(200);
    assert!(theirs.get("toolReports").is_none());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn a_note_from_a_tool_puts_no_frame_on_the_room() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let second = w.item(&w.member, w.room).await;
    let token = w.card(w.member.id, &REPORT, None).await;
    let start = w.frames().await;
    for n in 0..5 {
        w.report(number, &token, note(&format!("n{n}"), "단계"))
            .await
            .expect(200);
    }
    assert_eq!(w.rows().await, 5);
    assert_eq!(w.frames().await, start);
    assert_eq!(
        w.count("SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'work_item.reported'").await,
        0,
        "a line alone is not in the work item's audit either"
    );

    let moved = |key: &str, status: &str| json!({"clientRequestId": key, "openStatus": status});
    w.report(second, &token, moved("s1", "in_progress"))
        .await
        .expect(200);
    assert_eq!(w.frames().await, start + 1);
    w.report(second, &token, moved("s2", "in_progress"))
        .await
        .expect(200);
    assert_eq!(w.frames().await, start + 1);
    assert_eq!(w.rows().await, 6, "the same status again leaves no line");
    w.report(
        second,
        &token,
        json!({"clientRequestId": "l", "linkUrl": PR}),
    )
    .await
    .expect(200);
    assert_eq!(w.frames().await, start + 2);
    let payload: Value = sqlx::query_scalar(
        "SELECT payload->'data'->'payload' FROM outbox WHERE workspace_id = $1 \
            AND payload->'data'->>'type' = 'work_item.changed' ORDER BY id DESC LIMIT 1",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let keys: BTreeSet<&str> = payload
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(keys, ["work_item_id", "work_item_number"].into());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn a_tool_link_moves_no_signal_until_confirmed_in_the_app() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let token = w.card(w.member.id, &REPORT, None).await;
    let (refused, answer) = w
        .tool(
            &token,
            "oort_me_work_link",
            json!({"number": number, "linkUrl": "https://github.com/Acme/App/pull/7/files", "clientRequestId": "l"}),
        )
        .await;
    assert!(!refused, "{answer}");
    let merge =
        "UPDATE work_item_link SET state = 'merged', state_origin = 'external', state_at = now(), \
                   state_event_id = 'delivery-1' WHERE workspace_id = $1";
    let mut tx = w.su.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.github_ingress', 'on', true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(merge)
        .bind(w.ws)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let links = format!("work-items/{number}/links");
    let page = w.get(&links, &w.member.jwt).await.expect(200);
    let link = &page["links"][0];
    assert_eq!(link["url"], PR);
    assert_eq!(link["state"], "merged");
    assert_eq!(link["attachedByKind"], "human");
    assert_eq!(link["attachedVia"], "dev");
    assert_eq!(link["countsForSignal"], false);
    assert!(page.get("signal").is_none(), "{page}");

    let id = link["id"].as_str().unwrap();
    w.rest(Method::POST, &format!("{links}/{id}/confirm"), &token, None)
        .await
        .expect(403);
    let confirmed = w
        .rest(
            Method::POST,
            &format!("{links}/{id}/confirm"),
            &w.member.jwt,
            None,
        )
        .await
        .expect(200);
    assert_eq!(confirmed["link"]["countsForSignal"], true);
    let page = w.get(&links, &w.member.jwt).await.expect(200);
    assert_eq!(page["signal"]["state"], "merged");
    assert_eq!(page["signal"]["linkId"], id);
    // How it was attached does not change, for the API role either.
    let mut tx = w.app.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let relabelled = sqlx::query("UPDATE work_item_link SET attached_via = NULL")
        .execute(&mut *tx)
        .await;
    assert!(relabelled.is_err());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn one_report_with_status_text_and_link_is_one_retryable_write() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let token = w.card(w.member.id, &REPORT, None).await;
    let all = json!({"clientRequestId": "all", "openStatus": "in_progress", "text": " PR 열었어요 ", "linkUrl": format!("{PR}/files")});
    let first = w.report(number, &token, all.clone()).await.expect(200);
    assert_eq!((w.rows().await, w.links().await), (3, 1));
    let hashes: i64 = w
        .count("SELECT count(DISTINCT (request_hash, created_at)) FROM work_item_tool_report WHERE workspace_id = $1")
        .await;
    assert_eq!(hashes, 1);
    let frames = w.frames().await;
    assert_eq!(w.report(number, &token, all).await.expect(200), first);
    // The same words in their stored form are the same body.
    let normal = json!({"clientRequestId": "all", "openStatus": "in_progress", "text": "PR 열었어요", "linkUrl": PR});
    assert_eq!(w.report(number, &token, normal).await.expect(200), first);
    assert_eq!((w.rows().await, w.links().await), (3, 1));
    assert_eq!(w.frames().await, frames);

    // The URL is already there: the rest is done.
    let again = json!({"clientRequestId": "again", "openStatus": "planned", "text": "다시 봐요", "linkUrl": PR});
    let answer = w.report(number, &token, again).await.expect(200);
    assert_eq!(answer["workItem"]["openStatus"], "planned");
    assert_eq!((w.rows().await, w.links().await), (5, 1));
    // Nothing left to write is a 200 that writes nothing.
    let frames = w.frames().await;
    let nothing = json!({"clientRequestId": "none", "openStatus": "planned", "linkUrl": PR});
    w.report(number, &token, nothing).await.expect(200);
    assert_eq!((w.rows().await, w.frames().await), (5, frames));

    // The last of the three fails in the database: none of them stays.
    w.sql(
        "CREATE OR REPLACE FUNCTION test_8080_refuse_link_line() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN IF NEW.kind = 'link' THEN RAISE EXCEPTION 'refused by the test'; END IF; RETURN NEW; END $$",
    )
    .await;
    w.sql(
        "CREATE TRIGGER test_8080_refuse_link_line BEFORE INSERT ON work_item_tool_report \
         FOR EACH ROW EXECUTE FUNCTION test_8080_refuse_link_line()",
    )
    .await;
    let broken = json!({"clientRequestId": "broken", "openStatus": "in_progress", "text": "셋 다", "linkUrl": "https://github.com/acme/app/pull/9"});
    let failed = w.report(number, &token, broken.clone()).await;
    w.sql("DROP TRIGGER test_8080_refuse_link_line ON work_item_tool_report")
        .await;
    failed.expect(500);
    assert_eq!((w.rows().await, w.links().await), (5, 1));
    assert_eq!(w.frames().await, frames);
    assert_eq!(w.status(number).await, "planned");
    // And the same key is still good.
    w.report(number, &token, broken).await.expect(200);
    assert_eq!((w.rows().await, w.links().await), (8, 2));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn a_connection_gets_the_narrow_work_item() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let scopes = [
        "dev:identity",
        "dev:work:read",
        "dev:work:write",
        "dev:work:report",
    ];
    let mine = w.card(w.member.id, &scopes, None).await;
    let theirs = w.card(w.admin.id, &scopes, None).await;
    let (_, tool) = w
        .tool(
            &mine,
            "oort_me_work_report",
            json!({"number": number, "text": "시험 통과", "clientRequestId": "a"}),
        )
        .await;
    let item = format!("work-items/{number}");
    // The tool's answer is the REST row's, and the item as this connection reads it.
    assert_eq!(tool["workItem"]["toolReport"]["text"], "시험 통과");
    assert_eq!(
        tool,
        w.report(number, &mine, note("a", "시험 통과"))
            .await
            .expect(200)
    );
    assert_eq!(tool, w.get(&item, &mine).await.expect(200));

    let listed = w.get("work-items", &theirs).await.expect(200);
    let (_, listed_by_tool) = w.tool(&theirs, "oort_me_work_list", json!({})).await;
    assert_eq!(listed, listed_by_tool);
    let created = w
        .rest(
            Method::POST,
            "work-items",
            &mine,
            Some(json!({"title": "둘째", "homeChannelId": w.room, "clientRequestId": "c"})),
        )
        .await
        .expect(201);
    let closed = w
        .rest(
            Method::POST,
            &format!("work-items/{}/close", created["workItem"]["number"]),
            &mine,
            Some(json!({"state": "done"})),
        )
        .await
        .expect(200);
    let one = w.get(&item, &theirs).await.expect(200);
    for (what, row) in [
        ("one item", &one["workItem"]),
        ("the list", &listed["workItems"][0]),
    ] {
        assert!(row.get("toolReport").is_none(), "{what}: {row}");
    }
    for row in [
        &tool["workItem"],
        &one["workItem"],
        &listed["workItems"][0],
        &created["workItem"],
        &closed["workItem"],
    ] {
        for key in ["run", "problem", "pendingHandoff"] {
            assert!(row.get(key).is_none(), "{key}: {row}");
        }
    }
    // The pair: the same admin in the app reads the line.
    let app = w.get(&item, &w.admin.jwt).await.expect(200);
    assert_eq!(app["workItem"]["toolReport"], json!({"text": "시험 통과"}));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn reports_are_idempotent_budgeted_and_rolling() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let token = w.card(w.member.id, &REPORT, None).await;
    // Two sends of one key at once, one through each door.
    let args = json!({"number": number, "text": "한 번만", "clientRequestId": "k1"});
    let (rest, tool) = tokio::join!(
        w.report(number, &token, note("k1", "한 번만")),
        w.tool(&token, "oort_me_work_report", args),
    );
    assert!(!tool.0, "{tool:?}");
    assert_eq!(rest.expect(200), tool.1);
    assert_eq!(w.rows().await, 1);
    w.report(number, &token, note("k1", "다른 글"))
        .await
        .expect(409);
    assert_eq!(w.rows().await, 1);

    // One spent; five more, alternating doors; the seventh is refused by both and writes nothing.
    for n in 2..=6 {
        if n % 2 == 0 {
            w.report(number, &token, note(&format!("k{n}"), "단계"))
                .await
                .expect(200);
        } else {
            let args =
                json!({"number": number, "text": "단계", "clientRequestId": format!("k{n}")});
            assert!(!w.tool(&token, "oort_me_work_report", args).await.0);
        }
    }
    w.report(number, &token, note("k7", "일곱째"))
        .await
        .expect(429);
    let params = json!({"name": "oort_me_work_start", "arguments": {"number": number, "clientRequestId": key("k7")}});
    w.mcp(&token, "tools/call", params).await.expect(429);
    assert_eq!(w.rows().await, 6);
    // A retry of what was already said is still answered, and another item has its own six.
    w.report(number, &token, note("k1", "한 번만"))
        .await
        .expect(200);
    let second = w.item(&w.member, w.room).await;
    w.report(second, &token, note("k1", "다른 업무"))
        .await
        .expect(200);

    // 200 rows on a third item, the oldest request holding three of them: one more line rolls the
    // whole of that request, and nothing of another item's.
    let third = w.item(&w.member, w.room).await;
    sqlx::query(
        "INSERT INTO work_item_tool_report (workspace_id, work_item_id, author_member_id, kind, body, \
                link_id, client_request_id, request_hash, created_at) \
         SELECT w.workspace_id, w.id, $3, 'note', 'n' || n, NULL::uuid, \
                CASE WHEN n = 1 THEN 'oldest' ELSE 'r' || n END, repeat('a', 64), \
                now() - interval '1 day' + n * interval '1 minute' \
           FROM work_item w, generate_series(1, 199) n \
          WHERE w.workspace_id = $1 AND w.number = $2 \
         UNION ALL \
         SELECT w.workspace_id, w.id, $3, 'status', NULL, NULL::uuid, 'oldest', repeat('a', 64), \
                now() - interval '1 day' + interval '1 minute' \
           FROM work_item w WHERE w.workspace_id = $1 AND w.number = $2",
    )
    .bind(w.ws)
    .bind(third)
    .bind(w.member.id)
    .execute(&w.su)
    .await
    .unwrap();
    assert_eq!(w.rows().await, 7 + 200);
    w.report(third, &token, note("new", "가장 새 줄"))
        .await
        .expect(200);
    assert_eq!(w.rows().await, 7 + 199, "the oldest request went whole");
    let left = w
        .count("SELECT count(*) FROM work_item_tool_report WHERE workspace_id = $1 AND client_request_id = 'oldest'")
        .await;
    assert_eq!(left, 0);
    let now = w
        .get(&format!("work-items/{third}"), &w.member.jwt)
        .await
        .expect(200);
    assert_eq!(now["workItem"]["toolReport"]["text"], "가장 새 줄");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn a_closed_work_item_takes_no_report() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let token = w.card(w.member.id, &REPORT, None).await;
    w.report(number, &token, note("k1", "끝: 시험까지 통과"))
        .await
        .expect(200);
    w.rest(
        Method::POST,
        &format!("work-items/{number}/close"),
        &w.member.jwt,
        Some(json!({"state": "done"})),
    )
    .await
    .expect(200);
    let refused = w.report(number, &token, note("k2", "더")).await.expect(409);
    assert_eq!(refused["error"]["code"], "work_item_closed");
    let answered = w
        .report(number, &token, note("k1", "끝: 시험까지 통과"))
        .await
        .expect(200);
    assert_eq!(answered["workItem"]["state"], "done");
    assert_eq!(w.rows().await, 1);
}

/// An item the server made from `message`, assigned to `member` (what #8071's follower writes).
async fn item_from_message(w: &World, text: &str) -> i64 {
    let sent = w
        .rest(
            Method::POST,
            &format!("channels/{}/messages", w.room),
            &w.member.jwt,
            Some(json!({"clientMsgId": Uuid::new_v4(), "body": text})),
        )
        .await;
    assert!((200..300).contains(&sent.status), "{sent:?}");
    let sent = sent.json();
    let id = Uuid::parse_str(sent["id"].as_str().expect("a message id")).unwrap();
    sqlx::query_scalar(
        "INSERT INTO work_item (workspace_id, number, home_channel_id, title, assignee_member_id, \
                requested_by_member_id, on_behalf_of_member_id, created_by_member_id, created_via, \
                source_root_message_id, title_message_id, title_message_seq, title_source) \
         SELECT $1, 0, $2, $3, $4, $4, $4, $4, 'run', m.id, m.id, m.seq, 'message' \
           FROM message m WHERE m.workspace_id = $1 AND m.id = $5 RETURNING number",
    )
    .bind(w.ws)
    .bind(w.room)
    .bind(text)
    .bind(w.member.id)
    .bind(id)
    .fetch_one(&w.su)
    .await
    .expect("an item made from a message")
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K3 · K5)"]
async fn a_tool_status_change_ends_following() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = item_from_message(&w, "결제 화면 고쳐 주세요").await;
    let by_hand = w.item(&w.member, w.other_room).await;
    let token = w.card(w.member.id, &REPORT, None).await;
    let set =
        "SELECT count(*) FROM work_item WHERE workspace_id = $1 AND status_set_at IS NOT NULL";
    // A line, and a status it already has, leave the server following.
    w.report(number, &token, note("n", "단계 하나"))
        .await
        .expect(200);
    let same = json!({"clientRequestId": "same", "openStatus": "planned"});
    w.report(number, &token, same).await.expect(200);
    assert_eq!(w.count(set).await, 0);
    let start = json!({"clientRequestId": "s", "openStatus": "in_progress"});
    w.report(number, &token, start.clone()).await.expect(200);
    assert_eq!(w.count(set).await, 1);
    // An item nobody follows keeps the column empty (work_item_run_fields_ck).
    w.report(by_hand, &token, start).await.expect(200);
    assert_eq!(w.count(set).await, 1);
}

/// ADR-0222 증보 K2-6 on the report's own answer; the other three routes are in work_item_from_run_pg.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K2-6)"]
async fn a_work_only_connection_reads_no_message_text_through_a_title_of_a_report() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = item_from_message(&w, "비공개 결제 이야기").await;
    let blind = w.card(w.member.id, &REPORT, None).await;
    let answer = w
        .report(number, &blind, note("a", "단계 하나"))
        .await
        .expect(200);
    assert_eq!(answer["workItem"]["titleSource"], "withheld");
    assert!(!answer.to_string().contains("결제"), "{answer}");
    let reading = [&REPORT[..], &["dev:messages:read"]].concat();
    let reader = w.card(w.member.id, &reading, None).await;
    let answer = w
        .report(number, &reader, note("b", "단계 둘"))
        .await
        .expect(200);
    assert_eq!(answer["workItem"]["title"], "비공개 결제 이야기");
}

impl World {
    async fn ok(&self, person: &Person, method: Method, tail: &str, body: Option<Value>) -> Value {
        let reply = self.rest(method, tail, &person.jwt, body).await;
        assert!((200..300).contains(&reply.status), "{tail}: {reply:?}");
        reply.json()
    }

    /// A project the owner leads with `member` in it, by id.
    async fn project(&self) -> String {
        let body = json!({"name": "결제 새로 짓기", "template": "development"});
        let made = self
            .ok(&self.owner, Method::POST, "projects", Some(body))
            .await;
        let id = made["project"]["id"].as_str().expect("id").to_string();
        let seat = json!({"memberId": self.member.id});
        let seats = format!("projects/{id}/members");
        self.ok(&self.owner, Method::POST, &seats, Some(seat)).await;
        id
    }

    async fn set_project(&self, project: &str, body: Value) {
        let path = format!("projects/{project}");
        self.ok(&self.owner, Method::PATCH, &path, Some(body)).await;
    }

    async fn project_item(&self, project: &str) -> i64 {
        let body = json!({"title": "결제 화면 고치기", "projectId": project});
        self.ok(&self.member, Method::POST, "work-items", Some(body))
            .await["workItem"]["number"]
            .as_i64()
            .unwrap()
    }

    /// `member`'s connection, limited to `project`.
    async fn project_card(&self, project: &str) -> String {
        let login = self.login(&self.member).await;
        let body = json!({"name": "프로젝트 도구", "tool": "claude_code", "scopes": REPORT,
                          "projectId": project, "currentPassword": PASSWORD});
        let made = self
            .rest(Method::POST, "dev-access/credentials", &login, Some(body))
            .await
            .expect(201);
        made["token"].as_str().expect("token").to_string()
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0236 D8)"]
async fn a_projects_item_takes_a_line_and_a_link_but_no_status() {
    let _guard = test_lock().await;
    let w = world().await;
    let project = w.project().await;
    let number = w.project_item(&project).await;
    let tool = w.project_card(&project).await;
    let code = |answer: &Value| answer["error"]["code"].as_str().unwrap_or("").to_string();

    let all =
        json!({"clientRequestId": "k", "openStatus": "in_progress", "text": "시작", "linkUrl": PR});
    let frames = w.frames().await;
    let refused = w.report(number, &tool, all).await.expect(409);
    assert_eq!(code(&refused), "work_item_state_from_stages");
    let start = json!({"number": number, "clientRequestId": "s"});
    let (failed, answer) = w.tool(&tool, "oort_me_work_start", start).await;
    assert!(
        failed && answer.to_string().contains("oort_me_work_take"),
        "{answer}"
    );
    assert_eq!((w.rows().await, w.links().await), (0, 0));
    assert_eq!(
        (w.frames().await, w.status(number).await),
        (frames, json!("planned"))
    );

    // The same key without the status is still free, and leaves the item where its stages have it.
    let both = json!({"clientRequestId": "k", "text": "PR 열었어요", "linkUrl": PR});
    let answer = w.report(number, &tool, both).await.expect(200);
    assert_eq!(answer["workItem"]["toolReport"]["text"], "PR 열었어요");
    assert_eq!((w.rows().await, w.links().await), (2, 1));
    assert_eq!(w.status(number).await, "planned");
    // Someone else in the project reads the words and no time.
    let item = format!("work-items/{number}");
    let read = w.ok(&w.owner, Method::GET, &item, None);
    assert_eq!(
        read.await["workItem"]["toolReport"],
        json!({"text": "PR 열었어요"})
    );

    // Only the connection of this project, and that one reaches nothing else.
    let other = w.project().await;
    let elsewhere = w.project_card(&other).await;
    let unlimited = w.card(w.member.id, &REPORT, None).await;
    for card in [&elsewhere, &unlimited] {
        let hidden = w.report(number, card, note("h", "글")).await;
        assert_eq!(hidden.status, 404);
        assert_eq!(hidden, w.report(9_999, card, note("h", "글")).await);
    }
    let in_a_channel = w.item(&w.member, w.room).await;
    w.report(in_a_channel, &tool, note("c", "글"))
        .await
        .expect(404);

    w.set_project(&project, json!({"paused": true})).await;
    w.report(number, &tool, note("p", "멈춘 동안"))
        .await
        .expect(200);
    let seat = format!("projects/{project}/members/{}", w.member.id);
    for (blocked, status) in [(true, 404), (false, 200)] {
        let body = json!({"connectionsBlocked": blocked});
        w.ok(&w.owner, Method::PATCH, &seat, Some(body)).await;
        w.report(number, &tool, note("b", "쓰지 않기"))
            .await
            .expect(status);
    }
    let rows = w.rows().await;
    w.set_project(&project, json!({"state": "archived"})).await;
    let refused = w
        .report(number, &tool, note("a", "보관 뒤"))
        .await
        .expect(409);
    assert_eq!(
        (code(&refused).as_str(), w.rows().await),
        ("project_archived", rows)
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0236 D9)"]
async fn a_connection_lists_one_way_to_work() {
    let _guard = test_lock().await;
    let w = world().await;
    let project = w.project().await;
    let ways = [
        "oort_me_work_start",
        "oort_me_work_take",
        "oort_me_work_hand_off",
    ];
    for (card, expected) in [
        (w.project_card(&project).await, [false, true, true]),
        (
            w.card(w.member.id, &REPORT, None).await,
            [true, false, false],
        ),
    ] {
        let tools = w.tools(&card).await;
        assert_eq!(ways.map(|name| tools.contains(name)), expected, "{tools:?}");
        for shared in [
            "oort_me_work_report",
            "oort_me_work_link",
            "oort_me_work_list",
        ] {
            assert!(tools.contains(shared), "{shared}: {tools:?}");
        }
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0236 D8)"]
async fn a_person_takes_back_their_own_tools_line() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let token = w.card(w.member.id, &REPORT, None).await;
    w.report(number, &token, note("1", "앞 줄"))
        .await
        .expect(200);
    let all = json!({"clientRequestId": "2", "openStatus": "in_progress", "text": "비밀 abc", "linkUrl": PR});
    w.report(number, &token, all).await.expect(200);
    let lines = async |number: i64| {
        let path = format!("work-items/{number}/events");
        let page = w.ok(&w.member, Method::GET, &path, None).await;
        let rows = page["toolReports"].as_array().cloned().unwrap_or_default();
        rows.iter()
            .map(|line| line["id"].as_str().expect("id").to_string())
            .collect::<Vec<_>>()
    };
    let remove = async |number: i64, line: &str, bearer: &str| {
        let path = format!("work-items/{number}/tool-reports/{line}");
        w.rest(Method::DELETE, &path, bearer, None).await.status
    };
    let ids = lines(number).await;
    let [_, status, secret, link] = &ids[..] else {
        panic!("{ids:?}")
    };
    let second = w.item(&w.member, w.room).await;
    for (what, number, line, bearer, answer) in [
        ("an admin", number, secret, &w.admin.jwt, 404),
        (
            "someone who cannot see it",
            number,
            secret,
            &w.outsider.jwt,
            404,
        ),
        ("the connection itself", number, secret, &token, 403),
        ("a status", number, status, &w.member.jwt, 404),
        ("a link", number, link, &w.member.jwt, 404),
        ("another item", second, secret, &w.member.jwt, 404),
    ] {
        assert_eq!(remove(number, line, bearer).await, answer, "{what}");
    }
    assert_eq!(w.rows().await, 4);
    let frames = w.frames().await;
    assert_eq!(remove(number, secret, &w.member.jwt).await, 204);
    assert_eq!(remove(number, secret, &w.member.jwt).await, 404, "once");
    assert_eq!((w.rows().await, w.frames().await), (3, frames + 1));
    let item = format!("work-items/{number}");
    let read = w.ok(&w.admin, Method::GET, &item, None);
    assert_eq!(read.await["workItem"]["toolReport"]["text"], "앞 줄");
    let audit: Vec<String> = sqlx::query_scalar(
        "SELECT a::text FROM audit_log a WHERE workspace_id = $1 AND action = 'work_item.report_removed'",
    )
    .bind(w.ws)
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert!(audit.len() == 1 && !audit[0].contains("비밀"), "{audit:?}");

    // Closed, or put away with its project: a line can still go.
    let close = Some(json!({"state": "done"}));
    let path = format!("work-items/{number}/close");
    w.ok(&w.member, Method::POST, &path, close).await;
    assert_eq!(remove(number, &ids[0], &w.member.jwt).await, 204, "closed");
    let project = w.project().await;
    let item = w.project_item(&project).await;
    let tool = w.project_card(&project).await;
    w.report(item, &tool, note("3", "비밀 def"))
        .await
        .expect(200);
    let line = lines(item).await.remove(0);
    w.set_project(&project, json!({"state": "archived"})).await;
    assert_eq!(remove(item, &line, &w.owner.jwt).await, 404, "its lead");
    assert_eq!(remove(item, &line, &w.member.jwt).await, 204, "archived");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0222 K5)"]
async fn a_work_item_holds_fifty_links_from_tools() {
    let _guard = test_lock().await;
    let w = world().await;
    let number = w.item(&w.member, w.room).await;
    let token = w.card(w.member.id, &REPORT, None).await;
    let with_link = |key: &str, pull: i64| {
        let url = format!("https://github.com/acme/app/pull/{pull}");
        json!({"clientRequestId": key, "openStatus": "in_progress", "text": "PR 열었어요", "linkUrl": url})
    };
    // Forty-nine from tools and three a person attached in the app.
    w.sql(&format!(
        "INSERT INTO work_item_link (workspace_id, work_item_id, system, kind, url, attached_by_kind, \
                attached_by_member_id, attached_via) \
         SELECT i.workspace_id, i.id, 'github', 'pr', 'https://github.com/acme/app/pull/' || n, \
                'human', '{}', CASE WHEN n <= 1049 THEN 'dev' END \
           FROM work_item i, generate_series(1001, 1052) n \
          WHERE i.workspace_id = '{}' AND i.number = {number}",
        w.member.id, w.ws
    ))
    .await;
    let fiftieth = with_link("fiftieth", 1);
    w.report(number, &token, fiftieth.clone()).await.expect(200);
    let before = (w.rows().await, w.links().await, w.frames().await);
    w.sql(&format!(
        "UPDATE work_item SET open_status = 'planned' WHERE workspace_id = '{}' AND number = {number}",
        w.ws
    ))
    .await;

    let refused = w.report(number, &token, with_link("over", 2)).await;
    assert_eq!(refused.status, 409);
    assert_eq!(refused.json()["error"]["code"], "work_item_tool_links_full");
    assert_eq!(w.status(number).await, "planned");
    assert_eq!((w.rows().await, w.links().await, w.frames().await), before);

    // Its earlier key answers, a URL that is there adds none, and a line needs no room.
    w.report(number, &token, fiftieth).await.expect(200);
    w.report(number, &token, with_link("there", 1001))
        .await
        .expect(200);
    w.report(number, &token, note("line", "링크 없이"))
        .await
        .expect(200);
    assert_eq!(w.links().await, before.1);

    // One taken off in the app makes room, and the refused key was never spent.
    w.sql(&format!(
        "UPDATE work_item_link SET detached_at = now(), detached_by_member_id = attached_by_member_id \
          WHERE workspace_id = '{}' AND url = 'https://github.com/acme/app/pull/1001'",
        w.ws
    ))
    .await;
    w.report(number, &token, with_link("over", 2))
        .await
        .expect(200);
    w.report(number, &token, with_link("over-again", 3))
        .await
        .expect(409);
}

/// Only the writer may take a line back, and they do it through the item. Once they cannot see the item the line
/// is shown to nobody, whatever way they left; the assignee stays who it was.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0236 D8)"]
async fn a_line_is_shown_only_while_its_writer_can_take_it_back() {
    let _guard = test_lock().await;
    let w = world().await;
    let project = w.project().await;
    let in_room = w.item(&w.member, w.room).await;
    let in_project = w.project_item(&project).await;
    let room_tool = w.card(w.member.id, &REPORT, None).await;
    let project_tool = w.project_card(&project).await;
    for (number, tool) in [(in_room, &room_tool), (in_project, &project_tool)] {
        w.report(number, tool, note("1", "비밀 abc"))
            .await
            .expect(200);
    }
    // What the owner, who is in both, is shown on the item and on its row in the list.
    let shown = async |number: i64| {
        let one = w
            .ok(&w.owner, Method::GET, &format!("work-items/{number}"), None)
            .await;
        let page = w.ok(&w.owner, Method::GET, "work-items", None).await;
        let rows = page["workItems"].as_array().expect("rows");
        let row = rows.iter().find(|row| row["number"] == number);
        let row = row.expect("the item is in the list");
        assert_eq!(one["workItem"]["toolReport"], row["toolReport"], "{number}");
        assert_eq!(row["assigneeMemberId"], json!(w.member.id), "{number}");
        row["toolReport"]["text"].as_str().map(str::to_string)
    };
    let (both, neither) = (Some("비밀 abc".to_string()), None::<String>);
    let member = w.member.id;
    for (how, leave, back, room, in_it) in [
        (
            "the room",
            format!("UPDATE membership SET left_at = now() WHERE member_id = '{member}' AND channel_id = '{}'", w.room),
            format!("UPDATE membership SET left_at = NULL WHERE member_id = '{member}' AND channel_id = '{}'", w.room),
            &neither,
            &both,
        ),
        (
            "the project",
            format!("UPDATE project_member SET left_at = now() WHERE member_id = '{member}'"),
            format!("UPDATE project_member SET left_at = NULL WHERE member_id = '{member}'"),
            &both,
            &neither,
        ),
        (
            "the workspace",
            format!("UPDATE member SET status = 'suspended' WHERE id = '{member}'"),
            format!("UPDATE member SET status = 'active' WHERE id = '{member}'"),
            &neither,
            &neither,
        ),
    ] {
        assert_eq!((shown(in_room).await, shown(in_project).await), (both.clone(), both.clone()), "before {how}");
        w.sql(&leave).await;
        assert_eq!((&shown(in_room).await, &shown(in_project).await), (room, in_it), "left {how}");
        w.sql(&back).await;
    }
    // Back in the project, they see it and take it back themselves.
    let events = w
        .ok(
            &w.member,
            Method::GET,
            &format!("work-items/{in_project}/events"),
            None,
        )
        .await;
    let line = events["toolReports"][0]["id"]
        .as_str()
        .expect("their own line");
    let path = format!("work-items/{in_project}/tool-reports/{line}");
    w.rest(Method::DELETE, &path, &w.member.jwt, None)
        .await
        .expect(204);
    assert_eq!(shown(in_project).await, neither);
}
