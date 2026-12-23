//! ADR-0239 (#8126 · #8125) — the phone's first screen: the newest line of each conversation, and the agent a person put
//! on their button. The real router on a `momo_app` (NOBYPASSRLS) pool.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `the_new_reads_are_in_no_narrow_route_table` | agents, developer connections and push tokens have no row for either path | a row in one of those tables |
//! | `the_handlers_refuse_a_narrow_credential_without_the_middleware` | the second check of all three handlers | `FullPersonSession`, `require_human` |
//! | `nothing_but_its_own_module_reads_the_chosen_agent` | no other source names the table or its two functions | a call or a statement anywhere else |
//! | `each_room_shows_its_newest_line_as_it_is_now` | newest first; an edit is the new words, a delete the line before; a thread reply only when it went to the channel too; files are counts | the predicates of `LATEST_SQL` |
//! | `only_rooms_the_viewer_is_in_now` | not a member, left, archived, another workspace, and a group DM nobody has written in: no row and no id | the joins; answering rooms without a line |
//! | `a_left_one_to_one_stays_below_its_floor` | the floor holds, and an unbound or another requester reads nothing at all | the requester check of `viewer` |
//! | `only_a_text_message_gives_words` | approval cards, questions, cards and invite links give no words; a guest of the workspace or of one channel reads no owner's name | `type = 'text'`, `line_text` |
//! | `only_a_persons_app_session_is_let_in` | an agent and a developer connection with every scope are 403 on all three routes | a row in a route table |
//! | `a_slow_read_is_a_503_and_other_reads_go_on` | the statement's own time limit | `statement_timeout` |
//! | `the_reads_settings_do_not_stay_on_the_connection` | the pool's next user finds the connection as it was, after a good read and a late one | `true` (local) in `set_config` |
//! | `a_long_room_is_read_from_its_end` | four lines out of 20,000 messages touch a handful of rows, not all of them | `enable_sort` off |
//! | `the_choice_is_its_owners_and_is_judged_on_every_read` | who may be chosen, one 404, and every way it reads as the default | `shown_to` |
//! | `leaving_the_workspace_forgets_the_choice` | an agent that comes back is not chosen; the database keeps the kinds and the owner | migration 328 |
//!
//! `#[ignore]` — needs a real Postgres (superuser `DATABASE_URL`):
//! `cargo test -p momo-server --test phone_home_pg -- --include-ignored --test-threads=1`

#[path = "common/apps_pg.rs"]
mod apps_pg;

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use apps_pg::{
    ensure_schema_and_roles, insert_member, join_channel, momo_app_pool, seed_channel,
    seed_generic_agent_bearer, seed_human, seed_managed_agent, seed_subscription_agent,
    seed_workspace, start_server, superuser_pool, ServerOptions,
};
use axum::extract::{Path as PathOf, Query, State};
use axum::{Extension, Json};
use momo_auth::{
    issue_dev_card_in_tx, DevTool, NewDevCard, Principal, PrincipalKind, DEV_FIXED_POLICY,
};
use momo_db::sqlx::postgres::PgPoolOptions;
use momo_db::tenant::REQUEST_HUMAN_MEMBER;
use momo_db::{sqlx, with_tenant_tx, DbError, PgPool};
use momo_server::auth::FullPersonSession;
use momo_server::dto::SetMainAgentRequest;
use momo_server::routes::conversations::{self, LatestQuery};
use momo_server::routes::main_agent;
use momo_server::AppState;
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

const LATEST: &str = "conversations/latest";
const MAIN: &str = "members/me/main-agent";
const LINK: &str = "https://oort.example/join?code=Ab3-_xQ7zK9";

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
    admin: Person,
    me: Person,
    other: Person,
}

async fn person(su: &PgPool, ws: Uuid, role: &str, handle: &str) -> Person {
    let (id, jwt) = seed_human(su, ws, role, handle).await;
    Person { id, jwt }
}

async fn world() -> World {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let ws = seed_workspace(&su).await;
    World {
        http: reqwest::Client::new(),
        base: start_server(app.clone(), ServerOptions::default()).await,
        admin: person(&su, ws, "admin", "admin").await,
        me: person(&su, ws, "member", "me").await,
        other: person(&su, ws, "member", "other").await,
        su,
        app,
        ws,
    }
}

impl World {
    async fn call(&self, method: Method, tail: &str, who: &str, body: Value) -> (u16, Value) {
        let url = format!("{}/v1/workspaces/{}/{tail}", self.base, self.ws);
        let mut request = self.http.request(method, url).bearer_auth(who);
        if !body.is_null() {
            request = request.json(&body);
        }
        let response = request.send().await.expect("send");
        let status = response.status().as_u16();
        let text = response.text().await.expect("body");
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    async fn get(&self, tail: &str, who: &str) -> (u16, Value) {
        self.call(Method::GET, tail, who, Value::Null).await
    }

    /// The rooms of the answer, in its order.
    async fn lines(&self, who: &str) -> Vec<Value> {
        let (status, body) = self.get(LATEST, who).await;
        assert_eq!(status, 200, "{body}");
        body["conversations"].as_array().expect("rows").clone()
    }

    async fn line(&self, who: &str, room: Uuid) -> Value {
        let rows = self.lines(who).await;
        rows.iter()
            .find(|row| row["channelId"] == json!(room))
            .map_or(Value::Null, |row| row["lastMessage"].clone())
    }

    /// Say `text` in the app: the message's id.
    async fn say(&self, who: &Person, room: Uuid, text: &str, extra: Value) -> String {
        let mut body = json!({"clientMsgId": Uuid::new_v4(), "body": text});
        for (key, value) in extra.as_object().into_iter().flatten() {
            body[key] = value.clone();
        }
        let tail = format!("channels/{room}/messages");
        let (status, answer) = self.call(Method::POST, &tail, &who.jwt, body).await;
        assert!((200..300).contains(&status), "{status}: {answer}");
        answer["id"].as_str().expect("id").to_string()
    }

    /// A message only the server writes.
    async fn put(
        &self,
        by: Uuid,
        room: Uuid,
        kind: &str,
        body: Option<&str>,
        props: Value,
    ) -> Uuid {
        sqlx::query_scalar(
            "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 \
                         WHERE channel_id = $2 RETURNING last_seq) \
             INSERT INTO message (workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props) \
             SELECT $1, $2, s.last_seq, 1, $3, $4::message_type, $5, $6 FROM s RETURNING id",
        )
        .bind(self.ws)
        .bind(room)
        .bind(by)
        .bind(kind)
        .bind(body)
        .bind(props)
        .fetch_one(&self.su)
        .await
        .expect("a message")
    }

    async fn sql(&self, statement: &str) -> u64 {
        let done = sqlx::query(statement).execute(&self.su).await;
        done.unwrap_or_else(|error| panic!("{statement}: {error}"))
            .rows_affected()
    }

    async fn dev_card(&self, member: Uuid, scopes: &[&str], channels: Option<Vec<Uuid>>) -> String {
        let ws = self.ws;
        let card = NewDevCard {
            label: "시험 도구".to_string(),
            tool: DevTool::ClaudeCode,
            scopes: scopes.iter().map(|scope| (*scope).to_string()).collect(),
            channel_ids: channels,
            expires_in_days: 30,
        };
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                Ok::<_, DbError>(
                    issue_dev_card_in_tx(conn, ws, member, &card, DEV_FIXED_POLICY).await?,
                )
            })
        })
        .await
        .expect("the card transaction")
        .expect("a member may hold a card")
        .secret
    }

    async fn choose(&self, who: &Person, agent: Value) -> (u16, Value) {
        let body = json!({"agentMemberId": agent});
        self.call(Method::PUT, MAIN, &who.jwt, body).await
    }

    async fn chosen(&self, who: &Person) -> Value {
        let (status, body) = self.get(MAIN, &who.jwt).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body.as_object().map(serde_json::Map::len), Some(1));
        body["agentMemberId"].clone()
    }
}

#[test]
fn the_new_reads_are_in_no_narrow_route_table() {
    let ws = Uuid::from_u128(1);
    for path in [LATEST, MAIN] {
        let concrete = format!("/v1/workspaces/{ws}/{path}");
        let template = format!("/v1/workspaces/{{ws}}/{path}");
        for method in ["GET", "PUT", "POST", "PATCH", "DELETE"] {
            let why = format!("{method} {path}");
            assert_eq!(
                momo_auth::required_agent_scope(method, &concrete),
                None,
                "{why}"
            );
            assert_eq!(
                momo_auth::dev_token::required_dev_scope(method, &template),
                None,
                "{why}"
            );
            assert!(
                !momo_auth::push_fetch_route_allowed(method, &concrete, ws),
                "{why}"
            );
            assert!(
                !momo_auth::push_action_route_allowed(method, &concrete, ws),
                "{why}"
            );
        }
    }
    // The pair: the list beside it is open to a connection that may see channels.
    let list = momo_auth::dev_token::required_dev_scope("GET", "/v1/workspaces/{ws}/channels");
    assert_eq!(list, Some("dev:channels:read"));
}

/// The handlers refuse on their own: the middleware's tables already stop these credentials, so only a direct call shows
/// the second check. The database is a dead one, and a person's own session gets as far as it (500).
#[tokio::test]
async fn the_handlers_refuse_a_narrow_credential_without_the_middleware() {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(200))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("never dials");
    let state = AppState::new(pool, "phone-home".into(), "ws://127.0.0.1:1".to_string());
    let ws = Uuid::from_u128(1);
    for (kind, full, expected) in [
        (PrincipalKind::Human, false, 403),
        (PrincipalKind::Agent, true, 403),
        (PrincipalKind::WorkHost, true, 403),
        (PrincipalKind::Human, true, 500),
    ] {
        let who = || {
            Extension(Principal {
                kind,
                member_id: Uuid::from_u128(2),
                workspace_id: ws,
                token_id: None,
                scopes: Vec::new(),
            })
        };
        let full = || full.then_some(Extension(FullPersonSession));
        let path = || PathOf(ws.to_string());
        let state = || State(state.clone());
        let latest = conversations::latest(
            state(),
            who(),
            full(),
            path(),
            Query(LatestQuery::default()),
        );
        let get = main_agent::get(state(), who(), full(), path());
        let body = Json(SetMainAgentRequest {
            agent_member_id: None,
        });
        let put = main_agent::put(state(), who(), full(), path(), Ok(body));
        let answers = [
            latest.await.map(|_| ()).expect_err("latest").status,
            get.await.map(|_| ()).expect_err("get").status,
            put.await.map(|_| ()).expect_err("put").status,
        ];
        assert!(
            answers.iter().all(|status| *status == expected),
            "{kind:?}: {answers:?}"
        );
    }
}

#[test]
fn nothing_but_its_own_module_reads_the_chosen_agent() {
    fn walk(dir: &Path, found: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).expect("a source folder").flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, found);
            } else if path.extension().is_some_and(|kind| kind == "rs") {
                let source = std::fs::read_to_string(&path).expect("a source file");
                // The table, and the two functions over it (`set_main_agent_in_tx` has the name in it).
                if ["member_main_agent", "main_agent_in_tx"]
                    .iter()
                    .any(|name| source.contains(name))
                {
                    found.push(path);
                }
            }
        }
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut found = Vec::new();
    for part in ["bins", "crates"] {
        for package in std::fs::read_dir(root.join(part))
            .expect("packages")
            .flatten()
        {
            let source = package.path().join("src");
            if source.is_dir() {
                walk(&source, &mut found);
            }
        }
    }
    let mut found: Vec<String> = found
        .iter()
        .map(|path| {
            path.strip_prefix(&root)
                .unwrap()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    found.sort();
    let expected = [
        "bins/momo-server/src/routes/main_agent.rs",
        "crates/momo-messaging/src/lib.rs",
        "crates/momo-messaging/src/main_agent.rs",
    ];
    assert_eq!(found, expected, "a face, never a judgement (ADR-0239 D7)");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0239 D2 · D3)"]
async fn each_room_shows_its_newest_line_as_it_is_now() {
    let _guard = test_lock().await;
    let w = world().await;
    let both = [w.me.id, w.other.id];
    let first = seed_channel(&w.su, w.ws, "public", &both).await;
    let second = seed_channel(&w.su, w.ws, "dm", &both).await;
    let empty = seed_channel(&w.su, w.ws, "public", &both).await;
    let root = w.say(&w.other, first, "겨울 상자", Value::Null).await;
    w.say(&w.me, second, "안녕", Value::Null).await;
    let rooms: Vec<Value> = w
        .lines(&w.me.jwt)
        .await
        .iter()
        .map(|row| row["channelId"].clone())
        .collect();
    assert_eq!(rooms, [json!(second), json!(first)], "newest first");
    assert_eq!(
        w.line(&w.me.jwt, empty).await,
        Value::Null,
        "nothing to show"
    );
    let (status, one) = w.get(&format!("{LATEST}?limit=1"), &w.me.jwt).await;
    assert_eq!(
        (status, one["conversations"].as_array().map(Vec::len)),
        (200, Some(1))
    );

    let line = w.line(&w.me.jwt, first).await;
    assert_eq!(
        (
            &line["id"],
            &line["authorMemberId"],
            &line["type"],
            &line["text"]
        ),
        (
            &json!(root),
            &json!(w.other.id),
            &json!("text"),
            &json!("겨울 상자")
        )
    );
    assert!(line["createdAtMs"].is_i64() && line["seq"] == 1, "{line}");
    let keys: Vec<&String> = line.as_object().unwrap().keys().collect();
    assert_eq!(keys.len(), 6, "{keys:?}");

    // A reply stays in its thread unless its author sent it to the channel too.
    w.say(&w.me, first, "스레드에만", json!({"rootId": root}))
        .await;
    assert_eq!(w.line(&w.me.jwt, first).await["text"], "겨울 상자");
    let both_places = json!({"rootId": root, "alsoInChannel": true});
    let shared = w.say(&w.me, first, "여기에도", both_places).await;
    assert_eq!(w.line(&w.me.jwt, first).await["text"], "여기에도");

    // An edit is what it says now; a delete is the line before.
    let path = format!("messages/{shared}");
    let edit = json!({"body": "고친 글"});
    assert_eq!(w.call(Method::PATCH, &path, &w.me.jwt, edit).await.0, 200);
    let line = w.line(&w.other.jwt, first).await;
    assert_eq!(
        (&line["text"], &line["edited"]),
        (&json!("고친 글"), &json!(true))
    );
    let (status, _) = w.call(Method::DELETE, &path, &w.me.jwt, Value::Null).await;
    assert!((200..300).contains(&status));
    let line = w.line(&w.other.jwt, first).await;
    assert_eq!((&line["id"], line.get("edited")), (&json!(root), None));

    // Files are counted, and only the finished ones. No name anywhere.
    let picture = w.put(w.me.id, first, "text", None, json!({})).await;
    for (mime, status) in [
        ("image/png", "complete"),
        ("image/svg+xml", "complete"),
        ("video/mp4", "complete"),
        ("application/pdf", "pending"),
    ] {
        w.sql(&format!(
            "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, drive_file_id, name, \
                                     mime, size_bytes, status) \
             VALUES ('{}', '{first}', '{}', '{picture}', gen_random_uuid()::text, '비밀 이름.png', '{mime}', 4, '{status}')",
            w.ws, w.me.id
        ))
        .await;
    }
    let line = w.line(&w.other.jwt, first).await;
    assert_eq!(
        line["attachments"],
        json!({"images": 1, "videos": 1, "files": 1})
    );
    assert!(
        line.get("text").is_none() && !line.to_string().contains("비밀"),
        "{line}"
    );

    // Machine traffic is not a line.
    for (kind, props) in [
        ("tool_call", json!({"name": "x"})),
        ("tool_result", json!({})),
        ("system", json!({})),
        ("text", json!({"kind": "work_session"})),
    ] {
        w.put(w.other.id, first, kind, Some("기계"), props).await;
    }
    assert_eq!(w.line(&w.me.jwt, first).await["id"], json!(picture));

    let url = format!("{}/v1/workspaces/{}/{LATEST}", w.base, w.ws);
    let answer = w.http.get(url).bearer_auth(&w.me.jwt).send().await;
    assert_eq!(answer.unwrap().headers()["cache-control"], "no-store");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0239 D1)"]
async fn only_rooms_the_viewer_is_in_now() {
    let _guard = test_lock().await;
    let w = world().await;
    let both = [w.me.id, w.other.id];
    let here = seed_channel(&w.su, w.ws, "public", &both).await;
    let never = seed_channel(&w.su, w.ws, "public", &[w.other.id]).await;
    let private = seed_channel(&w.su, w.ws, "private", &[w.other.id]).await;
    let left = seed_channel(&w.su, w.ws, "public", &both).await;
    let archived = seed_channel(&w.su, w.ws, "public", &both).await;
    let quiet = seed_channel(&w.su, w.ws, "dm", &[w.me.id, w.other.id, w.admin.id]).await;
    for room in [here, never, private, left, archived] {
        w.say(&w.other, room, "글", Value::Null).await;
    }
    w.sql(&format!(
        "UPDATE channel SET created_by = '{}' WHERE id = '{quiet}'",
        w.other.id
    ))
    .await;
    w.put(
        w.other.id,
        quiet,
        "system",
        Some("대화를 만들었어요"),
        json!({}),
    )
    .await;
    w.sql(&format!(
        "UPDATE membership SET left_at = now() WHERE channel_id = '{left}' AND member_id = '{}'",
        w.me.id
    ))
    .await;
    w.sql(&format!(
        "UPDATE channel SET archived_at = now() WHERE id = '{archived}'"
    ))
    .await;
    let elsewhere = seed_workspace(&w.su).await;
    let (stranger, _) = seed_human(&w.su, elsewhere, "member", "stranger").await;
    seed_channel(&w.su, elsewhere, "public", &[stranger]).await;

    let (_, body) = w.get(LATEST, &w.me.jwt).await;
    assert_eq!(
        body["conversations"].as_array().map(Vec::len),
        Some(1),
        "{body}"
    );
    assert_eq!(body["conversations"][0]["channelId"], json!(here));
    let mine = w.lines(&w.other.jwt).await;
    assert_eq!(
        mine.len(),
        4,
        "everything but the archived and the unwritten one"
    );
    assert!(!json!(mine).to_string().contains(&quiet.to_string()));
    // The first message brings the group into the open.
    w.say(&w.other, quiet, "첫 글", Value::Null).await;
    assert_eq!(w.line(&w.me.jwt, quiet).await["text"], "첫 글");
    // A suspended person is no member.
    w.sql(&format!(
        "UPDATE member SET status = 'suspended' WHERE id = '{}'",
        w.me.id
    ))
    .await;
    let (status, body) = w.get(LATEST, &w.me.jwt).await;
    assert!(status == 401 || status == 403, "{status}: {body}");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0177 D17 · ADR-0239 D4)"]
async fn a_left_one_to_one_stays_below_its_floor() {
    let _guard = test_lock().await;
    let w = world().await;
    let room = seed_channel(&w.su, w.ws, "dm", &[w.me.id, w.other.id]).await;
    let open = seed_channel(&w.su, w.ws, "public", &[w.me.id, w.other.id]).await;
    w.say(&w.other, open, "열린 글", Value::Null).await;
    w.say(&w.other, room, "치운 글", Value::Null).await;
    let floor = "UPDATE membership SET history_from_seq = 2";
    w.sql(&format!(
        "{floor} WHERE channel_id = '{room}' AND member_id = '{}'",
        w.me.id
    ))
    .await;
    let (_, body) = w.get(LATEST, &w.me.jwt).await;
    assert!(!body.to_string().contains(&room.to_string()), "{body}");
    assert_eq!(w.line(&w.other.jwt, room).await["text"], "치운 글");

    // The policy lets everyone through when nobody is bound, so the statement asks first.
    let (app, ws, me) = (w.app.clone(), w.ws, w.me.id);
    let read = async || {
        with_tenant_tx(&app, ws, move |conn| {
            Box::pin(async move { momo_messaging::latest_lines_in_tx(conn, ws, me, 500).await })
        })
        .await
        .expect("read")
        .len()
    };
    assert_eq!(read().await, 0, "nobody bound");
    assert_eq!(
        REQUEST_HUMAN_MEMBER.scope(w.other.id, read()).await,
        0,
        "somebody else"
    );
    assert_eq!(REQUEST_HUMAN_MEMBER.scope(w.me.id, read()).await, 1);

    w.say(&w.other, room, "새 글", Value::Null).await;
    assert_eq!(w.line(&w.me.jwt, room).await["text"], "새 글");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0239 D3 · D4)"]
async fn only_a_text_message_gives_words() {
    let _guard = test_lock().await;
    let w = world().await;
    let guest = person(&w.su, w.ws, "guest", "guest").await;
    let everyone = [w.me.id, w.other.id, guest.id];
    let room = seed_channel(&w.su, w.ws, "public", &everyone).await;
    let next = seed_channel(&w.su, w.ws, "public", &everyone).await;
    for (kind, body, props, card) in [
        (
            "approval_request",
            "운영 DB를 지울까요?",
            json!({"approval_id": "a"}),
            Value::Null,
        ),
        (
            "approval_request",
            "비밀 질문",
            json!({"kind": "work_question"}),
            json!("work_question"),
        ),
        (
            "artifact",
            "비밀 자료",
            json!({"title": "비밀"}),
            Value::Null,
        ),
        (
            "text",
            &momo_messaging::invite_link::body(LINK),
            momo_messaging::invite_link::props(),
            json!("team_ai_invite_link"),
        ),
    ] {
        let id = w.put(w.other.id, room, kind, Some(body), props).await;
        let line = w.line(&w.me.jwt, room).await;
        assert_eq!((&line["id"], &line["type"]), (&json!(id), &json!(kind)));
        assert_eq!(line["cardKind"], card, "{kind}");
        assert!(line.get("text").is_none(), "{line}");
        for word in ["지울까요", "비밀", "Ab3", "링크"] {
            assert!(!line.to_string().contains(word), "{word}: {line}");
        }
    }
    let report = json!({"kind": "completion_report", "summary": "비밀 요약"});
    w.put(w.other.id, room, "text", None, report).await;
    let line = w.line(&w.me.jwt, room).await;
    assert_eq!(line["cardKind"], "completion_report");
    assert!(!line.to_string().contains("비밀"), "{line}");
    // Anybody may put any other `kind` on what they send: only a short plain name is passed on.
    for (kind, passed) in [
        ("deploy_notice".to_string(), true),
        ("k".repeat(64), true),
        ("k".repeat(65), false),
        ("비밀 종류".to_string(), false),
        ("k\n".to_string(), false),
        ("k".repeat(100_000), false),
    ] {
        let props = json!({"props": {"kind": kind, "source": kind}});
        w.say(&w.other, room, "글", props).await;
        let line = w.line(&w.me.jwt, room).await;
        assert_eq!(line["text"], "글");
        let expected = if passed { json!(kind) } else { Value::Null };
        assert_eq!(line["cardKind"], expected);
        assert!(line.to_string().len() < 500);
    }
    // A pasted link is masked, also when the cut falls on it.
    for before in ["", &"가".repeat(70)] {
        w.say(
            &w.other,
            room,
            &format!("{before} {LINK} 로 오세요"),
            Value::Null,
        )
        .await;
        let line = w.line(&w.me.jwt, room).await;
        assert!(
            line["text"].is_string() && !line.to_string().contains("Ab3"),
            "{line}"
        );
    }

    // A guest of the workspace, and a member who is a guest of one channel, read no owner's name.
    let notice = json!({"source": momo_messaging::SUBSCRIPTION_NOTICE_SOURCE,
                        "subscription_notice": "non_owner"});
    for place in [room, next] {
        let named = Some("이도현 님의 개인 에이전트예요");
        w.put(w.other.id, place, "text", named, notice.clone())
            .await;
    }
    w.sql(&format!(
        "UPDATE membership SET role = 'guest' WHERE channel_id = '{room}' AND member_id = '{}'",
        w.me.id
    ))
    .await;
    for (who, place, named) in [
        (&w.other, room, true),
        (&w.me, room, false),
        (&w.me, next, true),
        (&guest, room, false),
        (&guest, next, false),
    ] {
        let line = w.line(&who.jwt, place).await;
        let text = line["text"].as_str().expect("words");
        assert_eq!(text.contains("이도현"), named, "{line}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0239 D1 · D7)"]
async fn only_a_persons_app_session_is_let_in() {
    let _guard = test_lock().await;
    let w = world().await;
    let agent = seed_managed_agent(&w.su, w.ws, w.admin.id, "helper").await;
    let room = seed_channel(&w.su, w.ws, "public", &[w.me.id, agent.id]).await;
    w.say(&w.me, room, "글", Value::Null).await;
    let bearer = seed_generic_agent_bearer(&w.su, w.ws, agent.id).await;
    let reading = [
        "dev:identity",
        "dev:channels:read",
        "dev:messages:read",
        "dev:inbox:read",
    ];
    let every = [
        &reading[..],
        &[
            "dev:search",
            "dev:messages:write",
            "dev:reactions:write",
            "dev:dms:open",
            "dev:read-state:write",
            "dev:members:read",
            "dev:work:read",
            "dev:work:write",
        ],
    ]
    .concat();
    let wide = w.dev_card(w.me.id, &every, None).await;
    let narrow = w.dev_card(w.me.id, &reading, Some(vec![room])).await;
    assert_eq!(
        w.get("channels", &wide).await.0,
        200,
        "the pair: it reads the list"
    );
    for who in [&bearer, &wide, &narrow] {
        for tail in [LATEST, MAIN] {
            let (status, body) = w.get(tail, who).await;
            assert_eq!(status, 403, "{tail}: {body}");
            assert!(!body.to_string().contains("글"), "{body}");
        }
        let body = json!({"agentMemberId": null});
        assert_eq!(w.call(Method::PUT, MAIN, who, body).await.0, 403);
    }
    assert_eq!(w.lines(&w.me.jwt).await.len(), 1);
    let url = format!("{}/v1/workspaces/{}/{LATEST}", w.base, w.ws);
    assert_eq!(w.http.get(url).send().await.unwrap().status(), 401);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0239 D4)"]
async fn a_slow_read_is_a_503_and_other_reads_go_on() {
    let _guard = test_lock().await;
    let w = world().await;
    let room = seed_channel(&w.su, w.ws, "public", &[w.me.id]).await;
    w.say(&w.me, room, "글", Value::Null).await;
    // Waiting for a lock counts against the statement's time.
    let mut held = w.su.begin().await.unwrap();
    sqlx::query("LOCK TABLE attachment IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *held)
        .await
        .unwrap();
    let both = async { tokio::join!(w.get(LATEST, &w.me.jwt), w.get("channels", &w.me.jwt)) };
    let answers = tokio::time::timeout(Duration::from_secs(10), both).await;
    held.rollback().await.unwrap();
    let (slow, list) = answers.expect("the read gave up by itself");
    assert_eq!(
        (slow.0, &slow.1["error"]["code"]),
        (503, &json!("conversations_busy"))
    );
    assert_eq!(list.0, 200);
    assert_eq!(
        w.lines(&w.me.jwt).await.len(),
        1,
        "and again once it is free"
    );
}

/// The time limit and the two planner switches are the transaction's. One connection stands for the pool: whoever gets it
/// next finds it as it was, after a read that ended well and after one that ran out of time.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0239 D4)"]
async fn the_reads_settings_do_not_stay_on_the_connection() {
    let _guard = test_lock().await;
    let w = world().await;
    let room = seed_channel(&w.su, w.ws, "public", &[w.me.id]).await;
    w.say(&w.me, room, "글", Value::Null).await;
    let options = (*w.app.connect_options()).clone();
    let one = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .expect("one connection");
    let settings = async || -> (i32, String, String, String) {
        sqlx::query_as(
            "SELECT pg_backend_pid(), current_setting('enable_sort'), current_setting('jit'), \
                    current_setting('statement_timeout')",
        )
        .fetch_one(&one)
        .await
        .expect("settings")
    };
    let (ws, me) = (w.ws, w.me.id);
    let read = async || {
        let inside = with_tenant_tx(&one, ws, move |conn| {
            Box::pin(async move {
                let lines = momo_messaging::latest_lines_in_tx(conn, ws, me, 500).await?;
                let sort = sqlx::query_scalar::<_, String>("SELECT current_setting('enable_sort')");
                Ok::<_, DbError>((lines.len(), sort.fetch_one(&mut *conn).await?))
            })
        });
        REQUEST_HUMAN_MEMBER.scope(me, inside).await
    };
    let before = settings().await;
    assert_eq!(before.1, "on");
    let inside = read().await.expect("the read ends well");
    assert_eq!(inside, (1, "off".to_string()), "they are on while it reads");
    assert_eq!(settings().await, before);

    let mut held = w.su.begin().await.unwrap();
    sqlx::query("LOCK TABLE attachment IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *held)
        .await
        .unwrap();
    let late = tokio::time::timeout(Duration::from_secs(10), read()).await;
    held.rollback().await.unwrap();
    late.expect("the read gave up by itself")
        .expect_err("out of time");
    assert_eq!(settings().await, before);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0239 D4)"]
async fn a_long_room_is_read_from_its_end() {
    let _guard = test_lock().await;
    let w = world().await;
    for _ in 0..4 {
        let room = seed_channel(&w.su, w.ws, "public", &[w.me.id]).await;
        w.sql(&format!(
            "INSERT INTO message (workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props) \
             SELECT '{}', '{room}', n, 1, '{}', 'text', '글', '{{}}' FROM generate_series(1, 5000) n",
            w.ws, w.me.id
        ))
        .await;
    }
    w.sql("ANALYZE message").await;
    // Rows the statement touched, counted by the database: the same on a busy machine and an idle one.
    let (app, ws, me) = (w.app.clone(), w.ws, w.me.id);
    let (lines, touched) = REQUEST_HUMAN_MEMBER
        .scope(me, async {
            with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    let count = "SELECT coalesce(idx_tup_fetch, 0) + coalesce(seq_tup_read, 0) \
                                   FROM pg_stat_xact_user_tables WHERE relname = 'message'";
                    let before: i64 = sqlx::query_scalar(count).fetch_one(&mut *conn).await?;
                    let lines = momo_messaging::latest_lines_in_tx(conn, ws, me, 500).await?;
                    let after: i64 = sqlx::query_scalar(count).fetch_one(&mut *conn).await?;
                    Ok::<_, DbError>((lines.len(), after - before))
                })
            })
            .await
        })
        .await
        .expect("read");
    assert_eq!(lines, 4);
    assert!(
        (4..100).contains(&touched),
        "{touched} messages read for four lines"
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0239 D7)"]
async fn the_choice_is_its_owners_and_is_judged_on_every_read() {
    let _guard = test_lock().await;
    let w = world().await;
    let agent = seed_managed_agent(&w.su, w.ws, w.admin.id, "team").await.id;
    w.sql(&format!(
        "UPDATE agent SET classification_status = 'classified', classification = 'team', \
                classification_source = 'team_registration', classified_at = now() \
          WHERE member_id = '{agent}'"
    ))
    .await;
    let own = seed_subscription_agent(&w.su, w.ws, w.me.id, "mine", true)
        .await
        .id;
    let elsewhere = seed_workspace(&w.su).await;
    let (boss, _) = seed_human(&w.su, elsewhere, "owner", "boss").await;
    let foreign = seed_managed_agent(&w.su, elsewhere, boss, "far").await.id;
    assert_eq!(w.chosen(&w.me).await, Value::Null, "the default");
    let mut refusals = Vec::new();
    for id in [own, foreign, w.other.id, Uuid::new_v4()] {
        refusals.push(w.choose(&w.me, json!(id)).await);
    }
    assert_eq!(refusals[0].0, 404, "{:?}", refusals[0]);
    assert!(
        refusals.iter().all(|refusal| *refusal == refusals[0]),
        "{refusals:?}"
    );
    for body in [
        json!({}),
        json!({"agentMemberId": "코메토"}),
        json!({"agentMemberId": agent, "memberId": w.other.id}),
    ] {
        let (status, _) = w.call(Method::PUT, MAIN, &w.me.jwt, body.clone()).await;
        assert_eq!(status, 400, "{body}");
    }
    assert_eq!(w.chosen(&w.me).await, Value::Null);

    assert_eq!(
        w.choose(&w.me, json!(agent)).await,
        (200, json!({"agentMemberId": agent}))
    );
    assert_eq!(w.chosen(&w.me).await, json!(agent));
    assert_eq!(w.chosen(&w.other).await, Value::Null, "nobody else's");
    let of = |set: &str| format!("UPDATE member SET {set} WHERE id = '{agent}'");
    let archive = format!(
        "INSERT INTO team_agent_lifecycle (workspace_id, agent_member_id, state, archived_at, archived_by) \
         VALUES ('{}', '{agent}', 'archived', now(), '{}')",
        w.ws, w.admin.id
    );
    let pause = |on: bool| {
        format!("UPDATE agent_profile SET paused = {on} WHERE agent_member_id = '{agent}'")
    };
    for (change, back, still, why) in [
        (pause(true), pause(false), true, "resting"),
        (
            of("status = 'suspended'"),
            of("status = 'active'"),
            false,
            "suspended",
        ),
        (
            archive,
            format!("DELETE FROM team_agent_lifecycle WHERE agent_member_id = '{agent}'"),
            false,
            "archived",
        ),
    ] {
        assert_eq!(w.sql(&change).await, 1, "{why}");
        let expected = if still { json!(agent) } else { Value::Null };
        assert_eq!(w.chosen(&w.me).await, expected, "{why}");
        w.sql(&back).await;
        assert_eq!(w.chosen(&w.me).await, json!(agent), "{why}, and back");
    }

    // Becoming somebody's own is for good, so an agent of its own.
    let turned = seed_managed_agent(&w.su, w.ws, w.admin.id, "turned")
        .await
        .id;
    assert_eq!(w.choose(&w.other, json!(turned)).await.0, 200);
    w.sql(&format!(
        "UPDATE agent SET invocation_scope = 'owner_only', subscription_harness = 'claude_code' \
          WHERE member_id = '{turned}'"
    ))
    .await;
    assert_eq!(w.chosen(&w.other).await, Value::Null, "somebody's own now");

    // A guest has whoever shares a channel with them, while they do.
    let guest = person(&w.su, w.ws, "guest", "guest").await;
    assert_eq!(
        w.choose(&guest, json!(agent)).await,
        refusals[0],
        "unseen reads as unknown"
    );
    let room = seed_channel(&w.su, w.ws, "public", &[guest.id, agent]).await;
    assert_eq!(w.choose(&guest, json!(agent)).await.0, 200);
    assert_eq!(w.chosen(&guest).await, json!(agent));
    w.sql(&format!(
        "UPDATE membership SET left_at = now() WHERE channel_id = '{room}' AND member_id = '{agent}'"
    ))
    .await;
    assert_eq!(w.chosen(&guest).await, Value::Null, "no longer to be seen");

    assert_eq!(
        w.choose(&w.me, Value::Null).await,
        (200, json!({"agentMemberId": null}))
    );
    assert_eq!(w.chosen(&w.me).await, Value::Null);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0239 D7, migration 328)"]
async fn leaving_the_workspace_forgets_the_choice() {
    let _guard = test_lock().await;
    let w = world().await;
    let agent = seed_managed_agent(&w.su, w.ws, w.admin.id, "team").await.id;
    let room = seed_channel(&w.su, w.ws, "public", &[w.me.id]).await;
    join_channel(&w.su, w.ws, room, agent).await;
    let rows = async || -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM member_main_agent WHERE workspace_id = $1")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .unwrap()
    };
    for who in [&w.me, &w.other] {
        assert_eq!(w.choose(who, json!(agent)).await.0, 200);
    }
    // Only its owner's requests reach a row, whatever a statement forgot to say.
    let (app, ws) = (w.app.clone(), w.ws);
    let seen = async || -> i64 {
        with_tenant_tx(&app, ws, |conn| {
            Box::pin(async move {
                let all = sqlx::query_scalar("SELECT count(*) FROM member_main_agent");
                Ok::<_, DbError>(all.fetch_one(&mut *conn).await?)
            })
        })
        .await
        .unwrap()
    };
    assert_eq!((rows().await, seen().await), (2, 0));
    assert_eq!(REQUEST_HUMAN_MEMBER.scope(w.me.id, seen()).await, 1);

    // The person leaves: their row goes with them. The agent is sent away: so do the rest.
    let gone = format!("members/{}", w.other.id);
    let (status, body) = w
        .call(Method::DELETE, &gone, &w.admin.jwt, Value::Null)
        .await;
    assert!((200..300).contains(&status), "{status}: {body}");
    assert_eq!(rows().await, 1);
    let away = format!("members/{agent}");
    let (status, body) = w
        .call(Method::DELETE, &away, &w.admin.jwt, Value::Null)
        .await;
    assert!((200..300).contains(&status), "{status}: {body}");
    assert_eq!(rows().await, 0);
    // Back under the same id, as the default agent comes back: nobody chose it.
    w.sql(&format!(
        "UPDATE member SET status = 'active', deleted_at = NULL WHERE id = '{agent}'"
    ))
    .await;
    w.sql(&format!(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{}', '{agent}', 'member')",
        w.ws
    ))
    .await;
    assert_eq!(w.chosen(&w.me).await, Value::Null);
    assert_eq!(
        w.choose(&w.me, json!(agent)).await.0,
        200,
        "and may be chosen again"
    );

    // The kinds are the database's to keep, for the superuser too.
    let stray = Uuid::new_v4();
    insert_member(&w.su, w.ws, stray, "human", "stray").await;
    for (member, chosen) in [(agent, agent), (w.me.id, w.admin.id), (w.me.id, stray)] {
        let row = "INSERT INTO member_main_agent (workspace_id, member_id, agent_member_id) VALUES ($1, $2, $3)";
        let written = sqlx::query(row)
            .bind(w.ws)
            .bind(member)
            .bind(chosen)
            .execute(&w.su)
            .await;
        let code = written
            .expect_err("refused")
            .as_database_error()
            .and_then(|e| e.code().map(String::from));
        assert_eq!(code.as_deref(), Some("23514"));
    }
}
