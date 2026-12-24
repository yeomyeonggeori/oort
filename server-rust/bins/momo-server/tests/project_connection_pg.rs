//! #8191 (ADR-0236 WV-2c) — a developer connection narrowed to one project, on the real router against a
//! `momo_app` (NOBYPASSRLS) pool. The browser login's half is in `dev_login_oauth_conformance_pg`.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `it_reaches_that_projects_work_and_nothing_else` | another project's items, a channel's and an unknown number are the same 404; the page, the cursor and the counts are of the project; what it makes is a proposal there; closing is 409; a connection without a project reaches none | the `Reach::Project` arm of `visible_item_sql` · `narrowed` in `create` |
//! | `only_work_scopes_and_no_channels_beside_a_project` | 400 at the route, and an unseen project is an unknown one | `validated_issue` · `project_open_to_caller_in_tx` |
//! | `leaving_or_being_turned_off_ends_it_on_the_next_request` | leaving, 「쓰지 않기」 on connections old and new, coming back, an archived project | the seat and `CONNECTIONS_ALLOWED` in `visible_item_sql` · `open_to_connections_in_tx` · `release_held_by_in_tx` |
//! | `a_manager_outside_the_project_sees_only_that_it_is_limited` | no name and no id in the manager's list, the calls or the audit log | the viewer check in `credential_dto` |
//! | `when_a_project_connection_worked_is_its_owners_to_read` | a card's and a login's calls come to anyone else without their time, alive or revoked, and a login's row does not change when it is renewed; a connection to no project as before (#8202) | `hides_time` in `calls` and in `credential_dto` · `dev_credential_is_to_project_in_tx` |
//! | `the_database_keeps_one_project_per_login` | mixing, widening, changing, a lineage of two projects, a project the owner never sat in | the CHECKs, FKs and triggers of migration 325 |
//! | `with_the_switch_off_there_is_no_project_to_reach` | off, none is made and one made before reaches nothing, not channels instead | `open` of `Reach::Project` |
//!
//! `#[ignore]` — needs a real Postgres (superuser `DATABASE_URL`; the harness applies every
//! migration and `bootstrap_roles.sql`):
//!
//! ```text
//! cargo test -p momo-server --test project_connection_pg -- --ignored --test-threads=1
//! ```

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, OnceLock};

use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_server::{build_app, AppState};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "project-connection-pg-secret";
const TEST_PASSWORD: &str = "project-connection-pg-password";

async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("set DATABASE_URL to a pgvector/pg18 superuser DB")
}

fn resolve_psql() -> PathBuf {
    std::env::var_os("PATH")
        .iter()
        .flat_map(std::env::split_paths)
        .map(|dir| dir.join("psql"))
        .chain([
            PathBuf::from("/opt/homebrew/opt/libpq/bin/psql"),
            PathBuf::from("/usr/local/opt/libpq/bin/psql"),
        ])
        .find(|path| path.is_file())
        .expect("psql client not found on PATH or Homebrew libpq locations")
}

fn ensure_schema_and_roles() {
    static READY: Mutex<bool> = Mutex::new(false);
    let mut ready = READY.lock().expect("schema lock");
    if *ready {
        return;
    }
    run_migrations(&database_url(), &default_migrations_dir(), SeedMode::None)
        .expect("apply all migrations");
    let status = Command::new(resolve_psql())
        .arg(database_url())
        .args(["-v", "ON_ERROR_STOP=1", "--no-psqlrc", "--quiet"])
        .args(["--single-transaction", "-f"])
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../infra/rust/sql/bootstrap_roles.sql"
        ))
        .status()
        .expect("spawn psql for bootstrap_roles.sql");
    assert!(status.success(), "bootstrap_roles.sql failed to apply");
    *ready = true;
}

struct Person {
    id: Uuid,
    jwt: String,
}

struct Stage {
    _guard: tokio::sync::MutexGuard<'static, ()>,
    su: PgPool,
    app: PgPool,
    http: reqwest::Client,
    base: String,
    ws: Uuid,
    /// The workspace owner. Leads nothing unless a test says so.
    owner: Person,
    lead: Person,
    member: Person,
}

async fn serve(state: AppState) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind momo-server");
    let address: SocketAddr = listener.local_addr().expect("server address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, build_app(state)).await;
    });
    format!("http://{address}")
}

fn state(pool: PgPool) -> AppState {
    AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
}

async fn seed_workspace(su: &PgPool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, '달무리 스튜디오')")
        .bind(id)
        .bind(format!("conn-{id}"))
        .execute(su)
        .await
        .expect("seed workspace");
    id
}

async fn seed_member(su: &PgPool, ws: Uuid, kind: &str, role: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, $3::member_kind, '하늘', $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(format!("m{}", &id.simple().to_string()[..12]))
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace membership");
    id
}

async fn login(http: &reqwest::Client, base: &str, ws: Uuid, member: Uuid) -> String {
    let response = http
        .post(format!("{base}/v1/auth/login"))
        .json(&json!({
            "email": format!("{member}@example.test"),
            "password": TEST_PASSWORD,
            "workspace": ws.to_string(),
        }))
        .send()
        .await
        .expect("login");
    assert_eq!(response.status(), 200, "a seeded person signs in");
    let body: Value = response.json().await.expect("login body");
    body["accessToken"].as_str().expect("token").to_string()
}

impl Stage {
    async fn new() -> Stage {
        Stage::with(|state| state.with_projects_enabled(true)).await
    }

    async fn with(configure: impl FnOnce(AppState) -> AppState) -> Stage {
        let guard = test_lock().await;
        ensure_schema_and_roles();
        let su = PgPoolOptions::new()
            .max_connections(6)
            .connect(&database_url())
            .await
            .expect("superuser pool");
        let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL");
        let password =
            std::env::var("MOMO_APP_PASSWORD").unwrap_or_else(|_| "momo_app_dev_pw".into());
        let app = PgPoolOptions::new()
            .max_connections(8)
            .connect_with(options.username("momo_app").password(&password))
            .await
            .expect("momo_app pool");
        let base = serve(configure(state(app.clone()))).await;
        let http = reqwest::Client::new();
        let ws = seed_workspace(&su).await;
        let owner = person(&su, &http, &base, ws, "owner").await;
        let lead = person(&su, &http, &base, ws, "member").await;
        let member = person(&su, &http, &base, ws, "member").await;
        Stage {
            _guard: guard,
            su,
            app,
            http,
            base,
            ws,
            owner,
            lead,
            member,
        }
    }

    /// One call under `/v1/workspaces/{ws}`: the status and the exact bytes.
    async fn raw(&self, who: &str, method: Method, path: &str, body: Value) -> (u16, String) {
        let mut request = self
            .http
            .request(
                method,
                format!("{}/v1/workspaces/{}{path}", self.base, self.ws),
            )
            .bearer_auth(who);
        if !body.is_null() {
            request = request.json(&body);
        }
        let response = request.send().await.expect("http call");
        let status = response.status().as_u16();
        (status, response.text().await.expect("body"))
    }

    async fn call(&self, who: &Person, method: Method, path: &str, body: Value) -> (u16, Value) {
        let (status, text) = self.raw(&who.jwt, method, path, body).await;
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    async fn ok(&self, who: &Person, method: Method, path: &str, body: Value) -> Value {
        let (status, answer) = self.call(who, method.clone(), path, body).await;
        assert!(
            (200..300).contains(&status),
            "{method} {path}: {status} {answer}"
        );
        answer
    }

    /// A project led by `lead`, by path (`/projects/{id}`).
    async fn project(&self, lead: &Person) -> String {
        let made = self
            .ok(
                lead,
                Method::POST,
                "/projects",
                json!({"name": "결제 새로 짓기", "template": "development"}),
            )
            .await;
        format!("/projects/{}", made["project"]["id"].as_str().expect("id"))
    }

    async fn add(&self, lead: &Person, project: &str, member: Uuid) -> Value {
        self.ok(
            lead,
            Method::POST,
            &format!("{project}/members"),
            json!({"memberId": member}),
        )
        .await
    }
}

async fn person(su: &PgPool, http: &reqwest::Client, base: &str, ws: Uuid, role: &str) -> Person {
    let id = seed_member(su, ws, "human", role).await;
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(id)
    .bind(ws)
    .bind(format!("{id}@example.test"))
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human auth");
    let jwt = login(http, base, ws, id).await;
    Person { id, jwt }
}

fn id_of(project: &str) -> Uuid {
    Uuid::parse_str(project.trim_start_matches("/projects/")).expect("project id")
}

impl Stage {
    async fn channel(&self, name: &str, members: &[Uuid]) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
             VALUES ($1, $2, 'public', $3, $4)",
        )
        .bind(id)
        .bind(self.ws)
        .bind(name)
        .bind(self.owner.id)
        .execute(&self.su)
        .await
        .expect("seed channel");
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)",
        )
        .bind(id)
        .bind(self.ws)
        .execute(&self.su)
        .await
        .expect("seed channel_seq");
        for member in members {
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
                 VALUES ($1, $2, $3, 'member')",
            )
            .bind(self.ws)
            .bind(id)
            .bind(member)
            .execute(&self.su)
            .await
            .expect("seed membership");
        }
        id
    }

    /// A project of `lead` with `member` in it, by path.
    async fn staffed(&self) -> String {
        let project = self.project(&self.lead).await;
        self.add(&self.lead, &project, self.member.id).await;
        project
    }

    /// An item `who` makes in `project`: its path and the answer.
    async fn item(&self, who: &Person, project: &str, title: &str) -> (String, Value) {
        let made = self
            .ok(
                who,
                Method::POST,
                "/work-items",
                json!({"title": title, "projectId": id_of(project)}),
            )
            .await["workItem"]
            .take();
        (format!("/work-items/{}", made["number"]), made)
    }

    async fn issue(&self, who: &Person, extra: Value) -> (u16, String) {
        let mut body = json!({"name": "작업 노트북", "tool": "claude_code",
                              "scopes": ["dev:identity", "dev:work:read", "dev:work:write"],
                              "currentPassword": TEST_PASSWORD});
        for (key, value) in extra.as_object().expect("an object") {
            body[key] = value.clone();
        }
        self.raw(&who.jwt, Method::POST, "/dev-access/credentials", body)
            .await
    }

    /// A card of `who`, narrowed to `project` when there is one: its secret.
    async fn card(&self, who: &Person, project: Option<&str>) -> String {
        let extra = match project {
            Some(project) => json!({"projectId": id_of(project)}),
            None => json!({}),
        };
        let (status, text) = self.issue(who, extra).await;
        assert_eq!(status, 201, "{text}");
        let made: Value = serde_json::from_str(&text).expect("json");
        assert_eq!(
            made.get("projectId").cloned(),
            project.map(|project| json!(id_of(project)))
        );
        made["token"].as_str().expect("token").to_string()
    }

    async fn items(&self) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM work_item WHERE workspace_id = $1")
            .bind(self.ws)
            .fetch_one(&self.su)
            .await
            .expect("items")
    }

    async fn code(&self, sql: &str) -> String {
        let mut tx = self.su.begin().await.expect("begin");
        let code = match sqlx::query(sql).execute(&mut *tx).await {
            Ok(done) => format!("ok {}", done.rows_affected()),
            Err(error) => error
                .as_database_error()
                .and_then(|e| e.code().map(|c| c.to_string()))
                .unwrap_or_else(|| error.to_string()),
        };
        tx.rollback().await.expect("rollback");
        code
    }
}

fn json_of(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or(Value::Null)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn it_reaches_that_projects_work_and_nothing_else() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let elsewhere = s.staffed().await;
    let room = s.channel("업무방", &[s.member.id]).await;
    let (first, _) = s.item(&s.lead, &project, "하나").await;
    let (foreign, _) = s.item(&s.member, &elsewhere, "다른 프로젝트 일").await;
    let of_room = json!({"title": "채널 일", "homeChannelId": room, "clientRequestId": "room-1"});
    let of_room = s.ok(&s.member, Method::POST, "/work-items", of_room).await;
    let of_room = format!("/work-items/{}", of_room["workItem"]["number"]);
    let (second, _) = s.item(&s.lead, &project, "둘").await;

    let narrowed = s.card(&s.member, Some(&project)).await;
    let plain = s.card(&s.member, None).await;
    let get = async |who: &str, path: &str| s.raw(who, Method::GET, path, Value::Null).await;
    let missing = get(&narrowed, "/work-items/9999").await;
    assert_eq!(missing.0, 404);
    for path in [&foreign, &of_room] {
        assert_eq!(get(&narrowed, path).await, missing, "{path}");
    }
    let (status, text) = get(&narrowed, &first).await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(
        json_of(&text)["workItem"]["projectId"],
        json!(id_of(&project))
    );
    for path in [&first, &foreign] {
        assert_eq!(
            get(&plain, path).await,
            missing,
            "a connection without a project"
        );
    }
    assert_eq!(
        get(&plain, &of_room).await.0,
        200,
        "its channel work as before"
    );

    let numbers = |page: &Value| -> Vec<String> {
        let rows = page["workItems"].as_array().expect("rows");
        rows.iter()
            .map(|row| format!("/work-items/{}", row["number"]))
            .collect()
    };
    let page = json_of(&get(&narrowed, "/work-items?limit=1").await.1);
    assert_eq!(numbers(&page), std::slice::from_ref(&second));
    assert_eq!(page["counts"]["open"], 2, "{page}");
    let cursor = page["nextCursor"].as_str().expect("a second page");
    let next = get(&narrowed, &format!("/work-items?limit=1&cursor={cursor}")).await;
    let next = json_of(&next.1);
    assert_eq!(numbers(&next), std::slice::from_ref(&first));
    assert!(next.get("nextCursor").is_none(), "{next}");
    assert_eq!(
        numbers(&json_of(&get(&plain, "/work-items").await.1)),
        std::slice::from_ref(&of_room)
    );

    // What it makes is the project's, and a proposal. The other owners are gone before the key is looked at.
    let make = async |who: &str, body: Value| s.raw(who, Method::POST, "/work-items", body).await;
    let (status, text) = make(
        &narrowed,
        json!({"title": "연결이 올린 일", "clientRequestId": "k-1"}),
    )
    .await;
    assert_eq!(status, 201, "{text}");
    let made = json_of(&text)["workItem"].take();
    assert_eq!(made["projectId"], json!(id_of(&project)));
    assert_eq!(made["proposal"], true);
    assert_eq!(made["assigneeMemberId"], json!(s.member.id));
    assert!(made["flow"].get("stepId").is_none(), "{made}");
    let again = json!({"title": "연결이 올린 일", "projectId": id_of(&project),
                       "clientRequestId": "k-1"});
    let (_, again) = make(&narrowed, again).await;
    assert_eq!(
        json_of(&again)["workItem"]["number"],
        made["number"],
        "replayed"
    );
    let page = json_of(&get(&narrowed, "/work-items").await.1);
    assert_eq!(
        page["counts"]["open"], 2,
        "a proposal is in no count: {page}"
    );
    for (body, want, why) in [
        (
            json!({"title": "일", "projectId": id_of(&elsewhere), "clientRequestId": "k-1"}),
            404,
            "another project",
        ),
        (
            json!({"title": "채널 일", "homeChannelId": room, "clientRequestId": "room-1"}),
            404,
            "a channel, with the key of its own item",
        ),
        (
            json!({"title": "일", "skipStageIds": []}),
            400,
            "what a proposal skips is a person's to say",
        ),
        (
            json!({"title": "일", "milestoneId": Uuid::new_v4()}),
            400,
            "and so is its milestone",
        ),
    ] {
        let (status, text) = make(&narrowed, body).await;
        assert_eq!(status, want, "{why}: {text}");
    }
    let (status, _) = make(&plain, json!({"title": "일", "projectId": id_of(&project)})).await;
    assert_eq!(status, 404, "not narrowed");
    assert_eq!(s.items().await, 5);

    // Nothing is finished or cancelled through it, and the rest of the API is closed to it.
    let (mine, _) = s.item(&s.member, &project, "내 일").await;
    for state in ["done", "cancelled"] {
        let close = json!({"state": state});
        let path = format!("{mine}/close");
        let (status, text) = s.raw(&narrowed, Method::POST, &path, close).await;
        assert_eq!(status, 409, "{text}");
        assert_eq!(
            json_of(&text)["error"]["code"],
            "work_item_state_from_stages"
        );
    }
    for path in ["/channels", "/inbox", &format!("/channels/{room}/messages")] {
        assert_eq!(get(&narrowed, path).await.0, 403, "{path}");
    }
    for (path, body) in [
        (
            "/confirm",
            json!({"stepId": Uuid::new_v4(), "decision": "pass"}),
        ),
        ("/move", json!({"done": true})),
    ] {
        let path = format!("{mine}{path}");
        assert_eq!(s.raw(&narrowed, Method::POST, &path, body).await.0, 403);
    }

    // The same through the MCP tools.
    let tool = async |who: &str, name: &str, arguments: Value| -> Value {
        let call = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                          "params": {"name": name, "arguments": arguments}});
        let answer = s
            .http
            .post(format!("{}/v1/mcp/me", s.base))
            .bearer_auth(who)
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2025-11-25")
            .json(&call)
            .send()
            .await
            .expect("mcp");
        answer.json().await.expect("json")
    };
    let made = tool(
        &narrowed,
        "oort_me_work_create",
        json!({"title": "도구로", "clientRequestId": "mcp-1", "homeChannelId": null, "description": null}),
    )
    .await
    .to_string();
    assert!(made.contains(&id_of(&project).to_string()), "{made}");
    // With what to do. The words are part of what the key stands for, and the others read them.
    let words = "할 일\n1. 화면\nneeds=[1]";
    let with = |description: &str| json!({"title": "설명도", "clientRequestId": "mcp-3", "description": description});
    let count = s.items().await;
    let first = tool(&narrowed, "oort_me_work_create", with(words)).await;
    let made = &first["result"]["structuredContent"]["workItem"];
    assert_eq!(made["description"], words, "{first}");
    let read = format!("/work-items/{}", made["number"]);
    let seen = s.ok(&s.lead, Method::GET, &read, Value::Null).await;
    assert_eq!(seen["workItem"]["description"], words);
    let again = tool(
        &narrowed,
        "oort_me_work_create",
        with(&format!(" {words} ")),
    )
    .await;
    assert_eq!(
        again["result"]["structuredContent"]["workItem"]["number"],
        made["number"]
    );
    let other = tool(&narrowed, "oort_me_work_create", with("다른 글")).await;
    assert_eq!(
        other["result"]["structuredContent"]["status"], 409,
        "{other}"
    );
    assert_eq!(s.items().await, count + 1);
    let longest = "가".repeat(4_000);
    for (description, status) in [
        (longest.clone(), 201),
        (longest + "가", 400),
        (" ".into(), 400),
    ] {
        let body = json!({"title": "길이", "description": description});
        assert_eq!(make(&narrowed, body).await.0, status);
    }
    let before = s.items().await;
    tool(
        &plain,
        "oort_me_work_create",
        json!({"title": "도구로", "clientRequestId": "mcp-2"}),
    )
    .await;
    assert_eq!(s.items().await, before, "a channel must be named");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn only_work_scopes_and_no_channels_beside_a_project() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let hidden = s.project(&s.lead).await;
    let room = s.channel("업무방", &[s.member.id]).await;
    let id = id_of(&project);
    let work = ["dev:identity", "dev:work:read"];
    for (extra, code) in [
        (
            json!({"projectId": id, "scopes": ["dev:work:read", "dev:channels:read"]}),
            "dev_scope_combination",
        ),
        (
            json!({"projectId": id, "scopes": ["dev:work:read", "dev:inbox:read",
                                               "dev:channels:read", "dev:messages:read"]}),
            "dev_scope_combination",
        ),
        (
            json!({"projectId": id, "scopes": work, "channelIds": [room]}),
            "dev_scope_combination",
        ),
        (json!({"projectId": null}), ""),
        (json!({"projectId": "결제"}), ""),
    ] {
        let (status, text) = s.issue(&s.member, extra.clone()).await;
        assert_eq!(status, 400, "{extra}: {text}");
        let told = json_of(&text)["error"]["code"].take();
        assert_eq!(told.as_str().unwrap_or(""), code, "{extra}");
    }
    let unknown = s
        .issue(&s.member, json!({"projectId": Uuid::new_v4()}))
        .await;
    assert_eq!(unknown.0, 404, "{}", unknown.1);
    let unseen = json!({"projectId": id_of(&hidden)});
    assert_eq!(s.issue(&s.member, unseen.clone()).await, unknown);
    assert_eq!(
        s.issue(&s.owner, unseen).await,
        unknown,
        "a workspace owner too"
    );
    let made: i64 =
        sqlx::query_scalar("SELECT count(*) FROM token WHERE workspace_id = $1 AND kind = 'dev'")
            .bind(s.ws)
            .fetch_one(&s.su)
            .await
            .expect("count");
    assert_eq!(made, 0);
    s.card(&s.member, Some(&project)).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn leaving_or_being_turned_off_ends_it_on_the_next_request() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let (item, _) = s.item(&s.member, &project, "일").await;
    let card = s.card(&s.member, Some(&project)).await;
    let gone = s
        .raw(&card, Method::GET, "/work-items/9999", Value::Null)
        .await;
    let make = json!({"title": "제안"});
    let reaches = async |card: &str, open: bool, why: &str| {
        let got = s.raw(card, Method::GET, &item, Value::Null).await;
        let list = s.raw(card, Method::GET, "/work-items", Value::Null).await;
        let rows = json_of(&list.1)["workItems"].as_array().map(Vec::len);
        let made = s.raw(card, Method::POST, "/work-items", make.clone()).await;
        if open {
            assert_eq!((got.0, made.0), (200, 201), "{why}");
            assert!(rows > Some(0), "{why}");
        } else {
            assert_eq!(got, gone, "{why}");
            assert_eq!((list.0, rows), (200, Some(0)), "{why}: {}", list.1);
            assert_eq!(json_of(&list.1)["counts"]["open"], 0, "{why}");
            assert_eq!(made.0, 404, "{why}: {}", made.1);
        }
    };
    let seat = format!("{project}/members/{}", s.member.id);
    let block = async |on: bool| {
        let body = json!({"connectionsBlocked": on});
        s.ok(&s.lead, Method::PATCH, &seat, body).await;
    };
    reaches(&card, true, "seated").await;
    s.ok(&s.member, Method::DELETE, &seat, Value::Null).await;
    reaches(&card, false, "after leaving").await;
    s.add(&s.lead, &project, s.member.id).await;
    reaches(&card, true, "back in").await;

    // A lead turns the person's connections off: what they hold is let go of, and a new one is no way round.
    let held = sqlx::query(
        "UPDATE work_item_step SET holder_member_id = $2, holder_via = 'connection', \
                holder_connection_id = gen_random_uuid(), token_hash = repeat('a', 64), \
                taken_at = now() \
          WHERE workspace_id = $1 AND ended_at IS NULL",
    )
    .bind(s.ws)
    .bind(s.member.id)
    .execute(&s.su)
    .await
    .expect("hold");
    assert_eq!(held.rows_affected(), 1);
    block(true).await;
    let hashes: i64 =
        sqlx::query_scalar("SELECT count(token_hash) FROM work_item_step WHERE workspace_id = $1")
            .bind(s.ws)
            .fetch_one(&s.su)
            .await
            .expect("hashes");
    assert_eq!(hashes, 0, "the stage is let go of");
    let newer = s.card(&s.member, Some(&project)).await;
    for card in [&card, &newer] {
        reaches(card, false, "turned off").await;
    }
    let (status, _) = s.call(&s.member, Method::GET, &item, Value::Null).await;
    assert_eq!(status, 200, "the person still reads it in the app");
    s.ok(&s.member, Method::DELETE, &seat, Value::Null).await;
    s.add(&s.lead, &project, s.member.id).await;
    reaches(&newer, false, "leaving and coming back does not lift it").await;
    block(false).await;
    for card in [&card, &newer] {
        reaches(card, true, "turned on again").await;
    }

    // Archived: read, not write; turned off, not even the archive shows.
    let other = s.staffed().await;
    let (kept, _) = s.item(&s.member, &other, "일").await;
    let card = s.card(&s.member, Some(&other)).await;
    let archive = json!({"state": "archived"});
    s.ok(&s.lead, Method::PATCH, &other, archive).await;
    assert_eq!(s.raw(&card, Method::GET, &kept, Value::Null).await.0, 200);
    let (status, text) = s
        .raw(&card, Method::POST, "/work-items", make.clone())
        .await;
    assert_eq!(status, 409, "{text}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_manager_outside_the_project_sees_only_that_it_is_limited() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let id = id_of(&project).to_string();
    let card = s.card(&s.member, Some(&project)).await;
    s.raw(&card, Method::GET, "/work-items", Value::Null).await;
    let list = async |who: &Person, query: &str| {
        let path = format!("/dev-access/credentials{query}");
        let (status, text) = s.raw(&who.jwt, Method::GET, &path, Value::Null).await;
        assert_eq!(status, 200, "{text}");
        text
    };
    let theirs = list(&s.owner, "?scope=all").await;
    let row = json_of(&theirs)["credentials"][0].take();
    assert_eq!(row["memberId"], json!(s.member.id));
    assert_eq!(row["projectRestricted"], true);
    // Used a moment ago. When is its owner's to know; a manager reads whether it lies unused (D8).
    let shown = |row: &Value| ["lastUsedAtMs", "unusedOver30Days"].map(|key| row[key].clone());
    assert_eq!(shown(&row), [Value::Null, json!(false)], "{theirs}");
    let own = json_of(&list(&s.member, "").await)["credentials"][0].take();
    assert!(own["lastUsedAtMs"].is_i64(), "{own}");
    assert_eq!(own["unusedOver30Days"], Value::Null);
    let long_ago = "UPDATE token SET last_used_at = now() - interval '31 days' \
                     WHERE workspace_id = $1 AND dev_project_id IS NOT NULL";
    let aged = sqlx::query(long_ago).bind(s.ws).execute(&s.su).await;
    assert_eq!(aged.expect("an old use").rows_affected(), 1);
    let old = json_of(&list(&s.owner, "?scope=all").await)["credentials"][0].take();
    assert_eq!(shown(&old), [Value::Null, json!(true)], "{old}");
    for told in [&id, "결제"] {
        assert!(!theirs.contains(told), "{told}: {theirs}");
    }
    let calls = format!(
        "/dev-access/credentials/{}/calls",
        row["id"].as_str().expect("id")
    );
    let (_, calls) = s.raw(&s.owner.jwt, Method::GET, &calls, Value::Null).await;
    assert!(!calls.contains(&id), "{calls}");
    let audits: String = sqlx::query_scalar(
        "SELECT string_agg(detail::text || COALESCE(target_id::text, ''), ' ') FROM audit_log \
          WHERE workspace_id = $1 AND action LIKE 'dev_token.%'",
    )
    .bind(s.ws)
    .fetch_one(&s.su)
    .await
    .expect("audits");
    assert!(audits.contains("project_restricted"), "{audits}");
    assert!(!audits.contains(&id), "{audits}");
    // The pair: the owner of the connection reads which one, in the list and through it.
    let mine = list(&s.member, "").await;
    assert_eq!(json_of(&mine)["credentials"][0]["projectId"], json!(id));
    let own = s
        .raw(&card, Method::GET, "/dev-access/self", Value::Null)
        .await;
    assert_eq!(json_of(&own.1)["projectId"], json!(id));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn when_a_project_connection_worked_is_its_owners_to_read() {
    use momo_auth::{
        issue_dev_login_scoped_in_tx, rotate_dev_refresh_with_policy_in_tx, DevRotation, DevTool,
        NewDevLogin,
    };
    let s = Stage::new().await;
    let project = s.staffed().await;
    // The project's lead runs the workspace too: neither makes them the owner of the connection.
    let role = format!("/members/{}/role", s.lead.id);
    s.ok(&s.owner, Method::PATCH, &role, json!({"role": "admin"}))
        .await;
    s.card(&s.member, Some(&project)).await;
    let (ws, me, to) = (s.ws, s.member.id, id_of(&project));
    let login = momo_db::with_tenant_tx(&s.app, ws, move |conn| {
        Box::pin(async move {
            let login = NewDevLogin {
                label: "oort".into(),
                tool: DevTool::Codex,
                client: "oort-cli".into(),
                device_name: None,
                scopes: vec!["dev:work:read".into()],
                channel_ids: None,
            };
            let policy = momo_auth::load_workspace_dev_access_policy_in_tx(conn, ws).await?;
            let made = issue_dev_login_scoped_in_tx(conn, ws, me, &login, Some(to), &policy);
            Ok(made.await?.expect("a login"))
        })
    })
    .await
    .expect("issue");
    s.card(&s.member, None).await;

    // Renewing the login moves its idle expiry, and with it what its owner reads. A minute goes by first, or the two
    // would be one. Anyone else's row stays letter for letter: the day the login ends (#8202).
    let session = login.session_id;
    let row_of = async |who: &Person, query: &str| {
        let path = format!("/dev-access/credentials{query}");
        let page = s.ok(who, Method::GET, &path, Value::Null).await;
        let rows = page["credentials"].as_array().expect("a list").clone();
        let row = rows.into_iter().find(|row| row["id"] == json!(session));
        row.expect("the login")
    };
    let renew = async |raw: String| {
        sqlx::query(
            "UPDATE token SET created_at = created_at - interval '1 minute', \
                    last_used_at = last_used_at - interval '1 minute', \
                    expires_at = expires_at - interval '1 minute', \
                    dev_lineage_expires_at = dev_lineage_expires_at - interval '1 minute' \
              WHERE session_id = $1 AND revoked_at IS NULL",
        )
        .bind(session)
        .execute(&s.su)
        .await
        .expect("a minute ago");
        let before = [
            row_of(&s.member, "").await,
            row_of(&s.owner, "?scope=all").await,
            row_of(&s.lead, "?scope=all").await,
        ];
        let turned = momo_db::with_tenant_tx(&s.app, ws, move |conn| {
            Box::pin(async move {
                let policy = momo_auth::load_workspace_dev_access_policy_in_tx(conn, ws).await?;
                Ok(rotate_dev_refresh_with_policy_in_tx(conn, ws, &raw, &policy).await?)
            })
        });
        let turned = turned.await.expect("rotate");
        assert!(matches!(turned, DevRotation::Rotated(_)), "renewed");
        before
    };
    let [own, owners, leads] = renew(login.refresh.clone()).await;
    let now = row_of(&s.member, "").await;
    assert_ne!(now["expiresAtMs"], own["expiresAtMs"], "its owner's moves");
    assert!(now["expiresAtMs"].as_i64() < now["lineageExpiresAtMs"].as_i64());
    for (who, before) in [(&s.owner, owners), (&s.lead, leads)] {
        let after = row_of(who, "?scope=all").await;
        assert_eq!(after, before, "nobody else learns that it worked");
        assert_eq!(after["expiresAtMs"], after["lineageExpiresAtMs"]);
    }

    let mine = s
        .ok(
            &s.member,
            Method::GET,
            "/dev-access/credentials",
            Value::Null,
        )
        .await;
    let mine = mine["credentials"].as_array().expect("a list").clone();
    assert_eq!(mine.len(), 3);
    assert!(mine
        .iter()
        .any(|row| row["id"] == json!(login.session_id) && row["projectId"] == json!(to)));
    for row in &mine {
        sqlx::query(
            "INSERT INTO dev_credential_call (workspace_id, credential_id, name, result, called_at) \
             VALUES ($1, $2, 'oort_me_work_get', 'success', now() - interval '2 minutes'), \
                    ($1, $2, 'oort_me_whoami', 'scope_denied', now() - interval '1 minute')",
        )
        .bind(ws)
        .bind(Uuid::parse_str(row["id"].as_str().expect("id")).expect("uuid"))
        .execute(&s.su)
        .await
        .expect("calls");
    }
    for alive in [true, false] {
        for row in &mine {
            let path = format!(
                "/dev-access/credentials/{}",
                row["id"].as_str().expect("id")
            );
            if !alive {
                s.ok(&s.member, Method::DELETE, &path, Value::Null).await;
            }
            let calls = format!("{path}/calls");
            let own = s.ok(&s.member, Method::GET, &calls, Value::Null).await;
            let rows = own["calls"].as_array().expect("calls");
            assert_eq!(rows.len(), 2, "{own}");
            assert!(rows.iter().all(|call| call["calledAtMs"].is_i64()), "{own}");
            let bare = json!({"calls": [
                {"name": "oort_me_whoami", "result": "scope_denied"},
                {"name": "oort_me_work_get", "result": "success"},
            ]});
            let want = if row["projectId"].is_null() {
                &own
            } else {
                &bare
            };
            for other in [&s.owner, &s.lead] {
                let theirs = s.ok(other, Method::GET, &calls, Value::Null).await;
                assert_eq!(&theirs, want, "alive {alive}: {row}");
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_database_keeps_one_project_per_login() {
    use momo_auth::{issue_dev_login_scoped_in_tx, DevTool, NewDevLogin};
    let s = Stage::new().await;
    let project = id_of(&s.staffed().await);
    let other = id_of(&s.staffed().await);
    let unseated = id_of(&s.project(&s.lead).await);
    let (ws, me) = (s.ws, s.member.id);
    let login = momo_db::with_tenant_tx(&s.app, ws, move |conn| {
        Box::pin(async move {
            let login = NewDevLogin {
                label: "oort".into(),
                tool: DevTool::Codex,
                client: "oort-cli".into(),
                device_name: None,
                scopes: vec!["dev:work:read".into()],
                channel_ids: None,
            };
            let policy = momo_auth::load_workspace_dev_access_policy_in_tx(conn, ws).await?;
            Ok(
                issue_dev_login_scoped_in_tx(conn, ws, me, &login, Some(project), &policy)
                    .await?
                    .expect("a login"),
            )
        })
    })
    .await
    .expect("issue");
    let session = login.session_id;
    let refresh = login.refresh_token_id;
    // A copy of the refresh, already ended so the one-live-pair indexes have no say, with one thing changed.
    let copy = |project: &str, channels: &str, scopes: &str, session: &str| {
        format!(
            "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                                expires_at, created_by, session_id, dev_form, dev_tool, dev_client, \
                                dev_lineage_expires_at, revoked_at, dev_project_id, dev_channel_ids) \
             SELECT workspace_id, kind, actor_member_id, gen_random_uuid()::text::bytea, {scopes}, label, \
                    expires_at, created_by, {session}, dev_form, dev_tool, dev_client, \
                    dev_lineage_expires_at, now(), {project}, {channels} \
               FROM token WHERE id = '{refresh}'"
        )
    };
    let quoted = |id: Uuid| format!("'{id}'::uuid");
    let (mine, new_session) = (quoted(project), "gen_random_uuid()");
    for (sql, want, why) in [
        (
            copy(&mine, "NULL", "scopes", "session_id"),
            "ok 1",
            "the same project",
        ),
        (
            copy("NULL", "NULL", "scopes", "session_id"),
            "23514",
            "an empty project",
        ),
        (
            copy(&quoted(other), "NULL", "scopes", "session_id"),
            "23514",
            "another project",
        ),
        (
            copy(&quoted(other), "NULL", "scopes", new_session),
            "ok 1",
            "in a login of its own",
        ),
        (
            copy(&quoted(unseated), "NULL", "scopes", new_session),
            "23503",
            "never sat there",
        ),
        (
            copy(&mine, "ARRAY[gen_random_uuid()]", "scopes", new_session),
            "23514",
            "channels beside it",
        ),
        (
            copy(
                &mine,
                "NULL",
                "scopes || 'dev:messages:read'::text",
                new_session,
            ),
            "23514",
            "a message scope",
        ),
        (
            format!("UPDATE token SET dev_project_id = NULL WHERE id = '{refresh}'"),
            "23514",
            "widened",
        ),
        (
            format!("UPDATE token SET dev_project_id = '{other}' WHERE id = '{refresh}'"),
            "23514",
            "changed",
        ),
        (
            format!("UPDATE token SET revoked_at = now() WHERE id = '{refresh}'"),
            "ok 1",
            "ending it",
        ),
        (
            format!(
                "UPDATE token SET dev_project_id = '{project}' \
                  WHERE workspace_id = '{ws}' AND actor_member_id = '{me}' AND kind = 'session'"
            ),
            "23514",
            "on an app session",
        ),
    ] {
        assert_eq!(s.code(&sql).await, want, "{why}: {sql}");
    }
    // The approval that opened the login names the same project.
    let approval = |project: &str, scopes: &str| {
        format!(
            "INSERT INTO dev_login_authorization \
               (workspace_id, member_id, request_nonce, client_id, redirect_uri, resource, \
                requested_scopes, approved_scopes, code_challenge, code_challenge_method, status, \
                code_hash, code_consumed_at, session_id, project_id) \
             VALUES ('{ws}', '{me}', gen_random_uuid(), 'oort-cli', 'http://127.0.0.1/', 'r', \
                     ARRAY['dev:identity', 'dev:work:read', 'dev:messages:read'], {scopes}, \
                     repeat('c', 43), 'S256', 'consumed', '\\x01', now(), '{session}', {project})"
        )
    };
    let work = "ARRAY['dev:identity', 'dev:work:read']";
    for (sql, want, why) in [
        (approval(&mine, work), "ok 1", "the same project"),
        (approval("NULL", work), "23514", "approved without one"),
        (
            approval(&quoted(other), work),
            "23514",
            "approved for another",
        ),
        (
            approval(&mine, "ARRAY['dev:identity', 'dev:messages:read']"),
            "23514",
            "a message scope",
        ),
    ] {
        assert_eq!(s.code(&sql).await, want, "{why}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn with_the_switch_off_there_is_no_project_to_reach() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let (item, _) = s.item(&s.member, &project, "일").await;
    let room = s.channel("업무방", &[s.member.id]).await;
    let of_room = json!({"title": "채널 일", "homeChannelId": room});
    s.ok(&s.member, Method::POST, "/work-items", of_room.clone())
        .await;
    let card = s.card(&s.member, Some(&project)).await;
    let off = Stage {
        base: serve(state(s.app.clone())).await,
        ..s
    };
    let get = async |path: &str| off.raw(&card, Method::GET, path, Value::Null).await;
    assert_eq!(get(&item).await.0, 404);
    let page = json_of(&get("/work-items").await.1);
    assert_eq!(page["workItems"], json!([]), "not the channel's either");
    assert_eq!(page["counts"]["open"], 0);
    for body in [json!({"title": "일"}), of_room] {
        let made = off.raw(&card, Method::POST, "/work-items", body).await;
        assert_eq!(made.0, 404, "{}", made.1);
    }
    let (status, _) = off
        .issue(&off.member, json!({"projectId": id_of(&project)}))
        .await;
    assert_eq!(status, 404);
}
