//! #8191 (ADR-0236 WV-2b) — work a project owns, on the real router against a `momo_app`
//! (NOBYPASSRLS) pool.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `channel_items_answer_byte_for_byte_as_before` | one story of channel items — answers, refusals, frames, audit rows — reads as `support/channel_work_items.txt`, written by the server before this change | any change a channel's item can see |
//! | `the_database_keeps_exactly_one_owner` | two owners and none are refused; priority and acceptance only on a project's item; the assignee once sat in the project; no done by hand; the owner never changes | the CHECKs, the assignee FK and the guard of migration 322 |
//! | `only_the_projects_people_see_its_work` | a workspace owner without a seat, a guest and one who left get the bytes of an unknown number on every path, and an empty list and count | the project half of `visible_item_sql` |
//! | `neither_an_agent_nor_a_connection_reaches_project_work` | a seated agent that is the doer and holds a live lease, and a connection with every scope and no channel limit, get the 404 of an unknown number; the request key opens nothing; a connection cannot set a priority | `Reach::Agent` · `Reach::Connection` · the early 404 in `create` |
//! | `frames_go_to_the_people_and_to_no_room` | each change is one `work_item.changed` to each person who sees the project, without a time or a title; no `work_item.event`; no room | `item_owner_in_tx` · `project_people_in_tx` |
//! | `the_projects_roles_decide_and_a_workspace_admin_adds_nothing` | D13: words, assignee and cancelling are the lead's and the assignee's (creator's), priority and due date anyone's; done and 예정 ↔ 진행 중 are 409 | the project arms of `update_in_tx` · `may_steer_in_tx` · `may_own_work_in_tx` · `list_in_tx` |
//! | `when_a_connection_worked_is_its_owners_alone` | the time a connection's item was made is in no answer but its owner's; a project's item has no v7 id; a proposal is in no count | `shows_created_at` in `dto` · `gen_random_uuid` · `PROPOSAL` |
//! | `one_owner_is_named_and_the_request_key_holds_it` | both, neither and null are 400; a key replays only for the same owner; the project filter and its cursor | `NewOwner::owns` · the `$9` filter · the fingerprint |
//! | `an_archived_project_is_read_only_even_at_once` | a hand-over that meets a seat closing and a create that meets an archive are refused; every write is 409 after it | `FOR SHARE` or the second judgement in `hold_project_for_work_in_tx` |
//! | `a_run_in_a_channel_does_not_name_an_item_of_a_project` | the run says it has an item, not which; the item says nothing of a run its reader cannot see | `visible_item_numbers_in_tx` · the joins of `ACTIVITY` |
//! | `old_handoffs_of_a_moved_item_name_nothing` | once the item left the channel its handoffs and their notices are gone | `w.home_channel_id = h.home_channel_id` (and `n.`) |
//! | `an_assignee_who_leaves_the_workspace_leaves_no_handoff` | leaving succeeds, a channel's item waits for a handoff and a project's does not, and the lead hands it on | the `channel` joins in `record_departure_handoffs_in_tx` · the project arm of `may_steer_in_tx` |
//! | `with_the_switch_off_no_project_owns_work` | off, creating is 404 and a stored item is not there | `Reach::App { projects }` |
//!
//! `#[ignore]` — needs a real Postgres (superuser `DATABASE_URL`; the harness applies every
//! migration and `bootstrap_roles.sql`):
//!
//! ```text
//! cargo test -p momo-server --test project_work_items_pg -- --ignored --test-threads=1
//! ```

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_server::{build_app, AppState};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "project-work-items-pg-secret";
const TEST_PASSWORD: &str = "project-work-items-pg-password";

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
    other: Person,
    agent: Uuid,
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
        .bind(format!("projects-{id}"))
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

async fn seed_agent(su: &PgPool, ws: Uuid, owner: Uuid) -> Uuid {
    let id = seed_member(su, ws, "agent", "member").await;
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, \
                            max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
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
        let other = person(&su, &http, &base, ws, "member").await;
        let agent = seed_agent(&su, ws, owner.id).await;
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
            other,
            agent,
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

    async fn refused(&self, who: &Person, method: Method, path: &str, body: Value, want: u16) {
        let (status, answer) = self.call(who, method.clone(), path, body).await;
        assert_eq!(status, want, "{method} {path}: {answer}");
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

    async fn workspace_role(&self, member: Uuid, role: &str) {
        self.ok(
            &self.owner,
            Method::PATCH,
            &format!("/members/{member}/role"),
            json!({"role": role}),
        )
        .await;
    }

    async fn suspend(&self, member: Uuid) {
        self.ok(
            &self.owner,
            Method::POST,
            &format!("/members/{member}/suspend"),
            Value::Null,
        )
        .await;
    }

    async fn count(&self, table: &str) -> i64 {
        sqlx::query_scalar(&format!(
            "SELECT count(*) FROM {table} WHERE workspace_id = $1"
        ))
        .bind(self.ws)
        .fetch_one(&self.su)
        .await
        .expect("count")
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

async fn agent_bearer(s: &Stage) -> String {
    let token = format!("momo_agent_v1.{}.{}", s.ws.hyphenated(), "A".repeat(43));
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), \
                 ARRAY['agent:runs:callback','messages:write','messages:read']::text[], \
                 'project-work-test')",
    )
    .bind(s.ws)
    .bind(s.agent)
    .bind(&token)
    .execute(&s.su)
    .await
    .expect("seed agent bearer");
    token
}

/// The person's own connection with every developer scope there is.
async fn developer_token(s: &Stage, owner: Uuid) -> String {
    use momo_auth::dev_token::{
        issue_dev_card_in_tx, DevTool, NewDevCard, DEV_SCOPES, FIXED_POLICY,
    };
    let workspace = s.ws;
    let card = NewDevCard {
        label: "projects-doors".to_string(),
        tool: DevTool::Cli,
        scopes: DEV_SCOPES.iter().map(|scope| scope.to_string()).collect(),
        channel_ids: None,
        expires_in_days: 30,
    };
    momo_db::with_tenant_tx(&s.app, workspace, move |conn| {
        Box::pin(async move {
            issue_dev_card_in_tx(conn, workspace, owner, &card, FIXED_POLICY)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("the issuing transaction")
    .expect("a card is issuable to a member")
    .secret
}

// ---------------------------------------------------------------------------
// Channel items: the bytes
// ---------------------------------------------------------------------------

/// Every id becomes `<n>` by first appearance and every epoch-ms number `<ms>`, so two runs of the
/// same story read the same and nothing else about the bytes is hidden.
struct Masked {
    ids: Vec<String>,
}

impl Masked {
    fn mask(&mut self, raw: &str) -> String {
        let mut out = String::new();
        let mut rest = raw;
        while let Some(c) = rest.chars().next() {
            if let Some(id) = rest.get(..36).filter(|s| Uuid::parse_str(s).is_ok()) {
                let id = id.to_lowercase();
                let at = self.ids.iter().position(|seen| *seen == id);
                let at = at.unwrap_or_else(|| {
                    self.ids.push(id);
                    self.ids.len() - 1
                });
                out.push_str(&format!("<{at}>"));
                rest = &rest[36..];
                continue;
            }
            let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
            if digits > 0 {
                out.push_str(if digits == 13 {
                    "<ms>"
                } else {
                    &rest[..digits]
                });
                rest = &rest[digits..];
                continue;
            }
            out.push(c);
            rest = &rest[c.len_utf8()..];
        }
        out
    }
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

    /// The work-item frames of this workspace, oldest first.
    async fn frames(&self) -> Vec<Value> {
        sqlx::query_scalar(
            "SELECT payload FROM outbox \
              WHERE workspace_id = $1 AND payload #>> '{data,type}' LIKE 'work_item.%' ORDER BY id",
        )
        .bind(self.ws)
        .fetch_all(&self.su)
        .await
        .expect("frames")
    }
}

/// One story told only through channel items: every answer, refusal, frame and audit row of it. The
/// expected text was written by the server as it stood before projects could own work (#8191).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn channel_items_answer_byte_for_byte_as_before() {
    let s = Stage::with(|state| {
        state
            .with_projects_enabled(true)
            .with_work_item_handoff_notifications_enabled(true)
    })
    .await;
    let home = s
        .channel(
            "업무방",
            &[s.owner.id, s.lead.id, s.member.id, s.other.id, s.agent],
        )
        .await;
    let connection = developer_token(&s, s.lead.id).await;
    let (owner, lead, member) = (&s.owner.jwt, &s.lead.jwt, &s.member.jwt);
    let create = |title: &str| json!({"title": title, "homeChannelId": home});
    let keyed =
        json!({"title": "결제 오류 고치기", "homeChannelId": home, "clientRequestId": "k1"});
    let link = json!({"url": "https://github.com/acme/app/pull/12"});
    let steps: Vec<(&String, Method, &str, Value)> = vec![
        (lead, Method::POST, "/work-items", keyed.clone()),
        (lead, Method::POST, "/work-items", keyed),
        (
            lead,
            Method::POST,
            "/work-items",
            json!({"title": "다른 제목", "homeChannelId": home, "clientRequestId": "k1"}),
        ),
        (
            &connection,
            Method::POST,
            "/work-items",
            create("연결이 올린 일"),
        ),
        (member, Method::POST, "/work-items", create("멤버의 일")),
        (
            &s.other.jwt,
            Method::POST,
            "/work-items",
            create("떠날 사람의 일"),
        ),
        (
            lead,
            Method::POST,
            "/work-items",
            json!({"title": "집이 없음"}),
        ),
        (
            lead,
            Method::POST,
            "/work-items",
            json!({"title": "빈 집", "homeChannelId": null}),
        ),
        (
            lead,
            Method::POST,
            "/work-items",
            json!({"title": "모르는 집", "homeChannelId": Uuid::nil()}),
        ),
        (
            lead,
            Method::PATCH,
            "/work-items/1",
            json!({"state": "done"}),
        ),
        (
            lead,
            Method::PATCH,
            "/work-items/1",
            json!({
                "title": "결제 오류", "description": "첫 줄\n둘째 줄",
                "openStatus": "in_progress", "dueDate": "2027-01-04",
            }),
        ),
        (
            member,
            Method::PATCH,
            "/work-items/1",
            json!({"title": "남의 제목"}),
        ),
        (lead, Method::POST, "/work-items/1/links", link),
        (
            lead,
            Method::POST,
            "/work-items/1/participants",
            json!({"memberId": s.member.id}),
        ),
        (
            lead,
            Method::POST,
            "/work-items/1/events",
            json!({"kind": "prompt", "body": "먼저 원인부터"}),
        ),
        (lead, Method::GET, "/work-items/1", Value::Null),
        (&connection, Method::GET, "/work-items/2", Value::Null),
        (lead, Method::GET, "/work-items/1/events", Value::Null),
        (lead, Method::GET, "/work-items/1/links", Value::Null),
        (lead, Method::GET, "/work-items/1/participants", Value::Null),
        (
            lead,
            Method::DELETE,
            "/work-items/1/participants/{member}",
            Value::Null,
        ),
        (lead, Method::GET, "/work-items?limit=1", Value::Null),
        (
            lead,
            Method::GET,
            "/work-items?view=mine&limit=1",
            Value::Null,
        ),
        (&connection, Method::GET, "/work-items?limit=2", Value::Null),
        (
            lead,
            Method::PUT,
            "/work-items/1/assignee",
            json!({"memberId": s.agent}),
        ),
        (
            lead,
            Method::PUT,
            "/work-items/1/assignee",
            json!({"memberId": s.member.id}),
        ),
        (
            &connection,
            Method::POST,
            "/work-items/1/close",
            json!({"state": "done"}),
        ),
        (
            &connection,
            Method::POST,
            "/work-items/2/close",
            json!({"state": "done"}),
        ),
        (
            member,
            Method::POST,
            "/work-items/1/close",
            json!({"state": "cancelled"}),
        ),
        (
            member,
            Method::POST,
            "/work-items/1/close",
            json!({"state": "done"}),
        ),
        (lead, Method::GET, "/work-items?group=done", Value::Null),
        (&s.other.jwt, Method::DELETE, "/members/me", Value::Null),
        (owner, Method::GET, "/work-items/4", Value::Null),
        (owner, Method::GET, "/work-item-handoffs", Value::Null),
        (
            owner,
            Method::GET,
            "/work-item-handoffs/notifications",
            Value::Null,
        ),
        (
            owner,
            Method::PUT,
            "/work-items/4/assignee",
            json!({"memberId": s.lead.id}),
        ),
        (
            owner,
            Method::GET,
            "/work-item-handoffs?status=all",
            Value::Null,
        ),
        (owner, Method::GET, "/work-items/404", Value::Null),
    ];
    let mut masked = Masked { ids: Vec::new() };
    let mut told = String::new();
    for (who, method, path, body) in steps {
        let sent = path.replace("{member}", &s.member.id.to_string());
        let (status, answer) = s.raw(who, method.clone(), &sent, body).await;
        told.push_str(&format!(
            "{method} {path} {status} {}\n",
            masked.mask(&answer)
        ));
    }
    for frame in s.frames().await {
        told.push_str(&format!("frame {}\n", masked.mask(&frame.to_string())));
    }
    let audits: Vec<(String, Value)> = sqlx::query_as(
        "SELECT action, detail FROM audit_log \
          WHERE workspace_id = $1 AND action LIKE 'work_item.%' ORDER BY id",
    )
    .bind(s.ws)
    .fetch_all(&s.su)
    .await
    .expect("audit rows");
    for (action, detail) in audits {
        told.push_str(&format!(
            "audit {action} {}\n",
            masked.mask(&detail.to_string())
        ));
    }
    let before = include_str!("support/channel_work_items.txt");
    for (line, (now, then)) in told.lines().zip(before.lines()).enumerate() {
        assert_eq!(now, then, "line {}", line + 1);
    }
    assert_eq!(told, before);
}

// ---------------------------------------------------------------------------
// A project's items
// ---------------------------------------------------------------------------

impl Stage {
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

    /// An item a connection of `owner` made in `project`. No route makes one yet (WV-2c), so it is written
    /// past them, with the columns such a create leaves.
    async fn made_by_connection(&self, owner: Uuid, project: &str) -> String {
        let number: i64 = sqlx::query_scalar(
            "INSERT INTO work_item (id, workspace_id, number, project_id, title, assignee_member_id, \
                                    requested_by_member_id, on_behalf_of_member_id, \
                                    created_by_member_id, created_via) \
             VALUES (gen_random_uuid(), $1, 0, $2, '연결이 올린 일', $3, $3, $3, $3, 'dev') \
             RETURNING number",
        )
        .bind(self.ws)
        .bind(id_of(project))
        .bind(owner)
        .fetch_one(&self.su)
        .await
        .expect("a connection's item");
        format!("/work-items/{number}")
    }

    async fn sql_code(&self, sql: String) -> String {
        let mut tx = self.su.begin().await.expect("begin");
        let code = match sqlx::query(&sql).execute(&mut *tx).await {
            Ok(_) => "ok".to_string(),
            Err(error) => error
                .as_database_error()
                .and_then(|e| e.code().map(|c| c.to_string()))
                .unwrap_or_else(|| error.to_string()),
        };
        tx.rollback().await.expect("rollback");
        code
    }

    async fn numbers(&self, who: &Person, query: &str) -> (Vec<i64>, Value) {
        let mut page = self
            .ok(
                who,
                Method::GET,
                &format!("/work-items{query}"),
                Value::Null,
            )
            .await;
        let numbers = page["workItems"]
            .as_array()
            .expect("rows")
            .iter()
            .map(|row| row["number"].as_i64().expect("number"))
            .collect();
        (numbers, page["counts"].take())
    }

    async fn wait_for_a_lock_waiter(&self) {
        for _ in 0..200 {
            let waiting: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity \
                  WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
            .fetch_one(&self.su)
            .await
            .expect("pg_stat_activity");
            if waiting > 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("nobody waited for the lock");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_database_keeps_exactly_one_owner() {
    let s = Stage::new().await;
    let project = id_of(&s.staffed().await);
    let other_project = id_of(&s.project(&s.lead).await);
    let home = s.channel("업무방", &[s.lead.id]).await;
    let (ws, lead, outsider) = (s.ws, s.lead.id, s.other.id);
    let insert = |columns: &str, values: String, assignee: Uuid| {
        format!(
            "INSERT INTO work_item (workspace_id, number, title, assignee_member_id, \
                                    requested_by_member_id, on_behalf_of_member_id, \
                                    created_by_member_id, {columns}) \
             VALUES ('{ws}', 0, '일', '{assignee}', '{lead}', '{lead}', '{lead}', {values})"
        )
    };
    let owner = "home_channel_id, project_id";
    for (home, project, want) in [
        (format!("'{home}'"), "NULL".to_string(), "ok"),
        ("NULL".into(), format!("'{project}'"), "ok"),
        (format!("'{home}'"), format!("'{project}'"), "23514"),
        ("NULL".into(), "NULL".into(), "23514"),
    ] {
        let code = s
            .sql_code(insert(owner, format!("{home}, {project}"), lead))
            .await;
        assert_eq!(code, want, "home {home} project {project}");
    }
    let mine = |rest: &str| format!("'{project}', {rest}");
    for (columns, values, assignee, want, why) in [
        (
            "project_id, priority",
            mine("'urgent'"),
            lead,
            "ok",
            "a priority",
        ),
        (
            "project_id, priority",
            mine("'p0'"),
            lead,
            "23514",
            "an unknown priority",
        ),
        (
            "home_channel_id, priority",
            format!("'{home}', 'high'"),
            lead,
            "23514",
            "a channel's item has none",
        ),
        (
            "home_channel_id, accepted_at",
            format!("'{home}', now()"),
            lead,
            "23514",
            "a channel's item is no proposal",
        ),
        (
            "project_id, priority",
            mine("NULL"),
            outsider,
            "23503",
            "an assignee who never sat in the project",
        ),
        (
            "project_id, state, closed_at, closed_by_member_id",
            mine(&format!("'done', now(), '{lead}'")),
            lead,
            "23514",
            "done by hand",
        ),
        (
            "project_id, state, closed_at, closed_by_member_id",
            mine(&format!("'cancelled', now(), '{lead}'")),
            lead,
            "23514",
            "made closed (#8191 WV-3a: it starts open)",
        ),
        (
            "project_id, created_via, title_source",
            mine("'run', 'blank'"),
            lead,
            "23514",
            "a title that follows a channel message",
        ),
    ] {
        let code = s.sql_code(insert(columns, values, assignee)).await;
        assert_eq!(code, want, "{why}");
    }
    let (item, _) = s.item(&s.lead, &format!("/projects/{project}"), "일").await;
    let number = item.trim_start_matches("/work-items/").to_string();
    let set = |change: String| {
        format!("UPDATE work_item SET {change} WHERE workspace_id = '{ws}' AND number = {number}")
    };
    assert_eq!(s.sql_code(set("title = '새 일'".into())).await, "ok");
    // A cancelled item has no open step, and that is ended first.
    let cancel = format!(
        "state = 'cancelled', closed_at = now(), closed_by_member_id = '{lead}', open_status = NULL"
    );
    assert_eq!(s.sql_code(set(cancel.clone())).await, "23514");
    sqlx::query(
        "UPDATE work_item_step SET ended_at = now(), outcome = 'cancelled', ended_via = 'app', \
                ended_by_member_id = $2 WHERE workspace_id = $1 AND ended_at IS NULL",
    )
    .bind(ws)
    .bind(lead)
    .execute(&s.su)
    .await
    .expect("end the step");
    assert_eq!(s.sql_code(set(cancel)).await, "ok");
    for change in [
        format!("project_id = '{other_project}'"),
        format!("project_id = NULL, home_channel_id = '{home}'"),
    ] {
        assert_eq!(s.sql_code(set(change.clone())).await, "23514", "{change}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn only_the_projects_people_see_its_work() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let (item, made) = s.item(&s.lead, &project, "비밀 결제").await;
    assert_eq!(made["projectId"], json!(id_of(&project)));
    assert!(made.get("homeChannelId").is_none(), "{made}");
    assert_eq!(made["assigneeMemberId"], json!(s.lead.id));
    assert!(made.get("proposal").is_none(), "made in the app: accepted");
    let filter = format!("?project={}", id_of(&project));
    // The workspace's owner, without a seat: every path answers the bytes of a number that does not exist.
    let paths = [
        (Method::GET, "", Value::Null),
        (Method::PATCH, "", json!({"title": "x"})),
        (Method::PATCH, "", json!({"priority": "low"})),
        (Method::POST, "/close", json!({"state": "cancelled"})),
        (Method::PUT, "/assignee", json!({"memberId": s.owner.id})),
        (Method::GET, "/events", Value::Null),
        (
            Method::POST,
            "/events",
            json!({"kind": "prompt", "body": "x"}),
        ),
        (Method::GET, "/links", Value::Null),
        (
            Method::POST,
            "/links",
            json!({"url": "https://github.com/acme/app/pull/1"}),
        ),
        (Method::GET, "/participants", Value::Null),
        (
            Method::POST,
            "/participants",
            json!({"memberId": s.owner.id}),
        ),
    ];
    let hidden_from = async |who: &Person, why: &str| {
        for (method, rest, body) in paths.clone() {
            let seen = s
                .raw(
                    &who.jwt,
                    method.clone(),
                    &format!("{item}{rest}"),
                    body.clone(),
                )
                .await;
            let unknown = s
                .raw(
                    &who.jwt,
                    method.clone(),
                    &format!("/work-items/999{rest}"),
                    body,
                )
                .await;
            assert_eq!(seen, unknown, "{why}: {method} {rest}");
        }
        let unknown = format!("?project={}", Uuid::new_v4());
        for query in ["", filter.as_str(), unknown.as_str()] {
            assert_eq!(
                s.numbers(who, query).await,
                (vec![], json!({"open": 0, "done": 0})),
                "{why} {query}"
            );
        }
        let create = json!({"title": "x", "projectId": id_of(&project)});
        let (status, answer) = s.raw(&who.jwt, Method::POST, "/work-items", create).await;
        assert!([403, 404].contains(&status), "{why}: {answer}");
    };
    // Both sit in a project of their own, so it is this project that is asked about.
    s.project(&s.owner).await;
    s.project(&s.other).await;
    hidden_from(&s.owner, "a workspace owner without a seat").await;
    hidden_from(&s.other, "a workspace member without a seat").await;

    // The pair: a member of the project who did not make it.
    s.ok(&s.member, Method::GET, &item, Value::Null).await;
    assert_eq!(s.numbers(&s.member, &filter).await.0, [1]);
    assert_eq!(s.numbers(&s.member, "").await.0, [1]);

    s.workspace_role(s.member.id, "guest").await;
    s.refused(&s.member, Method::GET, &item, Value::Null, 404)
        .await;
    assert_eq!(s.numbers(&s.member, "").await.0, [0i64; 0]);
    s.workspace_role(s.member.id, "member").await;
    s.ok(&s.member, Method::GET, &item, Value::Null).await;
    let seat = format!("{project}/members/{}", s.member.id);
    s.ok(&s.lead, Method::DELETE, &seat, Value::Null).await;
    hidden_from(&s.member, "a member who left").await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn neither_an_agent_nor_a_connection_reaches_project_work() {
    let s = Stage::new().await;
    // The agent's own person leads, so the agent can be seated; it is also the doer and holds a live
    // lease on a run bound to the item.
    let project = s.project(&s.owner).await;
    s.add(&s.owner, &project, s.agent).await;
    s.add(&s.owner, &project, s.lead.id).await;
    let (item, made) = s.item(&s.owner, &project, "에이전트가 못 볼 일").await;
    let home = s.channel("업무방", &[s.owner.id, s.lead.id, s.agent]).await;
    let in_channel = s
        .ok(
            &s.owner,
            Method::POST,
            "/work-items",
            json!({"title": "채널의 일", "homeChannelId": home}),
        )
        .await;
    let channel_item = format!("/work-items/{}", in_channel["workItem"]["number"]);
    for id in [&made["id"], &in_channel["workItem"]["id"]] {
        let id = Uuid::parse_str(id.as_str().expect("id")).expect("uuid");
        sqlx::query("UPDATE work_item SET doer_member_id = $2 WHERE id = $1")
            .bind(id)
            .bind(s.agent)
            .execute(&s.su)
            .await
            .expect("doer");
        let run: Uuid = sqlx::query_scalar(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, work_item_id, status) \
             VALUES ($1, $2, $3, $4, 'running') RETURNING id",
        )
        .bind(s.ws)
        .bind(s.agent)
        .bind(home)
        .bind(id)
        .fetch_one(&s.su)
        .await
        .expect("run");
        sqlx::query(
            "INSERT INTO outbox (workspace_id, kind, status, method, payload, partition_key, \
                                 lease_owner, lease_acquired_at, lease_expires_at) \
             VALUES ($1, 'agent_job', 'pending', 'gateway', $2, $3, uuidv7(), now(), \
                     now() + interval '10 minutes')",
        )
        .bind(s.ws)
        .bind(json!({"agent_member_id": s.agent, "run_id": run, "channel_id": home}))
        .bind(s.agent)
        .execute(&s.su)
        .await
        .expect("live lease");
    }
    let bearer = agent_bearer(&s).await;
    for (rest, body) in [
        ("/events", json!({"kind": "action", "body": "하고 있어요"})),
        (
            "/links",
            json!({"url": "https://github.com/acme/app/pull/7"}),
        ),
    ] {
        let path = |item: &str| format!("{item}{rest}");
        let post = async |path: String| s.raw(&bearer, Method::POST, &path, body.clone()).await;
        let seen = post(path(&item)).await;
        assert_eq!(seen, post(path("/work-items/999")).await, "{rest}");
        assert_eq!(seen.0, 404, "{rest}: {}", seen.1);
        // The pair: the same doer and lease on a channel's item.
        assert_eq!(post(path(&channel_item)).await.0, 201, "{rest}");
    }

    // Every scope and no channel limit; its person sits in the project and is the assignee.
    let connection = developer_token(&s, s.lead.id).await;
    let (mine, _) = s.item(&s.lead, &project, "내 일").await;
    let create = json!({"title": "내 일", "projectId": id_of(&project), "clientRequestId": "k"});
    s.ok(&s.lead, Method::POST, "/work-items", create.clone())
        .await;
    for (method, rest, body) in [
        (Method::GET, "", Value::Null),
        (Method::POST, "/close", json!({"state": "done"})),
        (Method::POST, "/close", json!({"state": "cancelled"})),
    ] {
        let seen = s
            .raw(
                &connection,
                method.clone(),
                &format!("{mine}{rest}"),
                body.clone(),
            )
            .await;
        let unknown = s
            .raw(
                &connection,
                method.clone(),
                &format!("/work-items/999{rest}"),
                body,
            )
            .await;
        assert_eq!(seen, unknown, "{method} {rest}");
        assert_eq!(seen.0, 404);
    }
    // A request key its person already used in the app is not a way in.
    let known = s
        .raw(&connection, Method::POST, "/work-items", create)
        .await;
    let unknown = json!({"title": "내 일", "projectId": Uuid::new_v4(), "clientRequestId": "k"});
    assert_eq!(
        known,
        s.raw(&connection, Method::POST, "/work-items", unknown)
            .await
    );
    assert_eq!(known.0, 404);
    let (status, page) = s
        .raw(&connection, Method::GET, "/work-items", Value::Null)
        .await;
    let page: Value = serde_json::from_str(&page).expect("page");
    assert_eq!(status, 200);
    assert_eq!(
        page["workItems"].as_array().expect("rows").len(),
        1,
        "{page}"
    );
    assert_eq!(page["counts"], json!({"open": 1, "done": 0}));
    // The two reads that name a run's item ask as an app session does, so no connection may come to them.
    for path in [
        format!("/channels/{home}/agent-runs/progress"),
        "/agent-runs".into(),
        "/work-sessions/shared?include=jobs".into(),
    ] {
        let (status, _) = s.raw(&connection, Method::GET, &path, Value::Null).await;
        assert_eq!(status, 403, "{path}");
        s.ok(&s.lead, Method::GET, &path, Value::Null).await;
    }
    // The priority is a person's in the app, not a connection's.
    let priority = json!({"priority": "urgent"});
    let (status, _) = s
        .raw(&connection, Method::PATCH, &mine, priority.clone())
        .await;
    assert_eq!(status, 403);
    let answer = s.ok(&s.lead, Method::PATCH, &mine, priority).await;
    assert_eq!(answer["workItem"]["priority"], "urgent");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn frames_go_to_the_people_and_to_no_room() {
    let s = Stage::new().await;
    let project = s.project(&s.owner).await;
    for seat in [s.agent, s.lead.id, s.member.id, s.other.id] {
        s.add(&s.owner, &project, seat).await;
    }
    s.workspace_role(s.member.id, "guest").await;
    s.suspend(s.other.id).await;
    let (item, _) = s.item(&s.owner, &project, "비밀 결제").await;
    let steps = [
        (
            Method::PATCH,
            "",
            json!({"priority": "high", "dueDate": "2027-01-04"}),
        ),
        (
            Method::POST,
            "/links",
            json!({"url": "https://github.com/acme/app/pull/7"}),
        ),
        (
            Method::POST,
            "/participants",
            json!({"memberId": s.lead.id}),
        ),
        (Method::PUT, "/assignee", json!({"memberId": s.lead.id})),
        (Method::POST, "/close", json!({"state": "cancelled"})),
    ];
    let mut frames = s.frames().await;
    assert_eq!(frames.len(), 2, "one for each of the two who see it");
    for (method, rest, body) in steps {
        s.ok(&s.owner, method.clone(), &format!("{item}{rest}"), body)
            .await;
        let now = s.frames().await;
        assert_eq!(now.len(), frames.len() + 2, "{method} {rest}");
        frames = now;
    }
    // A line on the log is not announced.
    s.ok(
        &s.owner,
        Method::POST,
        &format!("{item}/events"),
        json!({"kind": "prompt", "body": "고마워요"}),
    )
    .await;
    assert_eq!(s.frames().await.len(), frames.len());
    let mut reached = std::collections::BTreeSet::new();
    for frame in &frames {
        reached.insert(frame["channel"].as_str().expect("channel").to_string());
        let data = frame["data"].as_object().expect("data");
        assert_eq!(
            data.keys().collect::<Vec<_>>(),
            ["payload", "type", "v"],
            "no time: {frame}"
        );
        assert_eq!(data["type"], "work_item.changed");
        assert_eq!(
            data["payload"]
                .as_object()
                .expect("payload")
                .keys()
                .collect::<Vec<_>>(),
            ["project_id", "work_item_id", "work_item_number"]
        );
    }
    let personal = |id: Uuid| format!("user:read-state#{}", id.to_string().to_uppercase());
    assert_eq!(
        reached,
        [personal(s.owner.id), personal(s.lead.id)].into(),
        "not the agent, the guest or the suspended"
    );
    let in_rooms: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND payload ->> 'channel' LIKE 'ch:%' \
            AND payload #>> '{data,type}' LIKE 'work_item%'",
    )
    .bind(s.ws)
    .fetch_one(&s.su)
    .await
    .expect("room frames");
    assert_eq!(in_rooms, 0);
    let audits: String = sqlx::query_scalar(
        "SELECT string_agg(detail::text, ' ') FROM audit_log \
          WHERE workspace_id = $1 AND action LIKE 'work_item.%'",
    )
    .bind(s.ws)
    .fetch_one(&s.su)
    .await
    .expect("audits");
    assert!(!audits.contains("비밀"), "{audits}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_projects_roles_decide_and_a_workspace_admin_adds_nothing() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    // The workspace's owner sits here as a plain member.
    s.add(&s.lead, &project, s.owner.id).await;
    let (item, _) = s.item(&s.member, &project, "멤버의 일").await;
    let assignee = format!("{item}/assignee");
    let close = format!("{item}/close");
    let to = |id: Uuid| json!({"memberId": id});
    for body in [
        json!({"title": "남의 제목"}),
        json!({"description": "남의 설명"}),
    ] {
        s.refused(&s.owner, Method::PATCH, &item, body, 403).await;
    }
    s.refused(&s.owner, Method::PUT, &assignee, to(s.owner.id), 403)
        .await;
    s.refused(
        &s.owner,
        Method::POST,
        &close,
        json!({"state": "cancelled"}),
        403,
    )
    .await;
    // What any person of the project sets, and the ways a priority is written.
    let edit = json!({"priority": "urgent", "dueDate": "2027-01-04"});
    let answer = s.ok(&s.owner, Method::PATCH, &item, edit).await;
    assert_eq!(answer["workItem"]["priority"], "urgent");
    assert_eq!(answer["workItem"]["dueDate"], "2027-01-04");
    let answer = s
        .ok(&s.owner, Method::PATCH, &item, json!({"priority": null}))
        .await;
    assert!(answer["workItem"].get("priority").is_none(), "{answer}");
    s.refused(
        &s.owner,
        Method::PATCH,
        &item,
        json!({"priority": "p0"}),
        400,
    )
    .await;
    // Its state comes from its stages, whoever asks.
    for who in [&s.lead, &s.member] {
        s.refused(
            who,
            Method::PATCH,
            &item,
            json!({"openStatus": "in_progress"}),
            409,
        )
        .await;
        s.refused(who, Method::POST, &close, json!({"state": "done"}), 409)
            .await;
    }
    // The creator and assignee, and the lead.
    s.ok(
        &s.member,
        Method::PATCH,
        &item,
        json!({"title": "멤버의 새 제목"}),
    )
    .await;
    s.ok(
        &s.lead,
        Method::PATCH,
        &item,
        json!({"description": "이끄는 사람의 설명"}),
    )
    .await;
    // Handed only to a person who sits in the project now.
    for stranger in [s.other.id, s.agent, Uuid::new_v4()] {
        s.refused(&s.lead, Method::PUT, &assignee, to(stranger), 400)
            .await;
        let participants = format!("{item}/participants");
        s.refused(&s.lead, Method::POST, &participants, to(stranger), 404)
            .await;
    }
    s.ok(&s.lead, Method::PUT, &assignee, to(s.owner.id)).await;
    s.refused(&s.member, Method::PUT, &assignee, to(s.member.id), 403)
        .await;
    s.ok(&s.owner, Method::PUT, &assignee, to(s.member.id))
        .await;
    s.ok(
        &s.member,
        Method::POST,
        &close,
        json!({"state": "cancelled"}),
    )
    .await;
    // Who closed it stays with its assignee and creator in the list, a workspace owner's view included.
    let done = "/work-items?group=done";
    let row = |page: Value| page["workItems"][0].clone();
    let theirs = row(s.ok(&s.owner, Method::GET, done, Value::Null).await);
    assert!(theirs.get("closedByMemberId").is_none() && theirs.get("closedAtMs").is_none());
    let own = row(s.ok(&s.member, Method::GET, done, Value::Null).await);
    assert_eq!(own["closedByMemberId"], json!(s.member.id));

    // A channel's item has no priority, and answers as it always did.
    let home = s.channel("업무방", &[s.lead.id]).await;
    let made = s
        .ok(
            &s.lead,
            Method::POST,
            "/work-items",
            json!({"title": "채널의 일", "homeChannelId": home}),
        )
        .await;
    let channel_item = format!("/work-items/{}", made["workItem"]["number"]);
    let (status, answer) = s
        .call(
            &s.lead,
            Method::PATCH,
            &channel_item,
            json!({"priority": "low"}),
        )
        .await;
    let (_, unknown_field) = s
        .call(&s.lead, Method::PATCH, &channel_item, json!({"nope": 1}))
        .await;
    assert_eq!((status, answer), (400, unknown_field));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn when_a_connection_worked_is_its_owners_alone() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    s.add(&s.lead, &project, s.owner.id).await;
    let proposal = s.made_by_connection(s.member.id, &project).await;
    let in_list = async |who: &Person| {
        s.ok(who, Method::GET, "/work-items", Value::Null).await["workItems"][0].clone()
    };
    for who in [&s.lead, &s.owner] {
        let one = s.ok(who, Method::GET, &proposal, Value::Null).await["workItem"].clone();
        for answer in [one, in_list(who).await] {
            assert!(answer.get("createdAtMs").is_none(), "{answer}");
            assert_eq!(answer["proposal"], true);
            assert_eq!(answer["createdVia"], "dev");
        }
        let edited = s
            .ok(who, Method::PATCH, &proposal, json!({"priority": "low"}))
            .await;
        assert!(edited["workItem"].get("createdAtMs").is_none(), "{edited}");
        s.ok(who, Method::PATCH, &proposal, json!({"priority": null}))
            .await;
    }
    let handed = json!({"memberId": s.lead.id});
    let handed = s
        .ok(
            &s.lead,
            Method::PUT,
            &format!("{proposal}/assignee"),
            handed,
        )
        .await;
    assert!(
        handed["workItem"].get("createdAtMs").is_none(),
        "nor its new assignee"
    );
    // The pair: the connection's own person, in both reads.
    let one = s.ok(&s.member, Method::GET, &proposal, Value::Null).await["workItem"].clone();
    for answer in [one, in_list(&s.member).await] {
        assert!(answer["createdAtMs"].is_i64(), "{answer}");
    }
    // A proposal is in the list and in no count.
    assert_eq!(
        s.numbers(&s.lead, "").await,
        (vec![1], json!({"open": 0, "done": 0}))
    );
    // What a person makes in the app shows its time to all, is counted, and its id spells no time.
    let (item, made) = s.item(&s.member, &project, "앱에서 만든 일").await;
    let seen = s.ok(&s.lead, Method::GET, &item, Value::Null).await;
    assert!(seen["workItem"]["createdAtMs"].is_i64());
    assert_eq!(
        s.numbers(&s.lead, "").await.1,
        json!({"open": 1, "done": 0})
    );
    let id = Uuid::parse_str(made["id"].as_str().expect("id")).expect("uuid");
    assert_eq!(
        id.get_version_num(),
        4,
        "a v7 id carries the time it was made"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn one_owner_is_named_and_the_request_key_holds_it() {
    let s = Stage::new().await;
    let (project, other) = (s.staffed().await, s.project(&s.lead).await);
    let home = s.channel("업무방", &[s.lead.id]).await;
    let post = async |body: Value| s.call(&s.lead, Method::POST, "/work-items", body).await;
    let (id, other) = (id_of(&project), id_of(&other));
    let both = json!({"title": "일", "projectId": id, "homeChannelId": home});
    assert_eq!(post(both).await.0, 400);
    assert_eq!(post(json!({"title": "일"})).await.0, 400);
    assert_eq!(post(json!({"title": "일", "projectId": null})).await.0, 400);
    let priority = json!({"title": "일", "projectId": id, "priority": "high"});
    assert_eq!(post(priority).await.0, 400, "a create starts at none");
    let keyed = |owner: (&str, Uuid)| {
        let mut body = json!({"title": "일", "clientRequestId": "same"});
        body[owner.0] = json!(owner.1);
        body
    };
    let (status, first) = post(keyed(("projectId", id))).await;
    assert_eq!(status, 201, "{first}");
    assert_eq!(post(keyed(("projectId", id))).await, (201, first));
    assert_eq!(post(keyed(("projectId", other))).await.0, 409);
    assert_eq!(post(keyed(("homeChannelId", home))).await.0, 409);
    assert_eq!(s.count("work_item").await, 1);
    // One project's rows, and a cursor that belongs to the question.
    s.item(&s.lead, &format!("/projects/{other}"), "다른 프로젝트")
        .await;
    s.item(&s.lead, &project, "둘째").await;
    assert_eq!(s.numbers(&s.lead, "").await.0, [3, 2, 1]);
    assert_eq!(
        s.numbers(&s.lead, &format!("?project={id}")).await.0,
        [3, 1]
    );
    let first = format!("/work-items?project={id}&limit=1");
    let page = s.ok(&s.lead, Method::GET, &first, Value::Null).await;
    let cursor = page["nextCursor"].as_str().expect("cursor");
    let next = format!("?project={id}&cursor={cursor}");
    assert_eq!(s.numbers(&s.lead, &next).await.0, [1]);
    let elsewhere = format!("/work-items?project={other}&cursor={cursor}");
    s.refused(&s.lead, Method::GET, &elsewhere, Value::Null, 400)
        .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn an_archived_project_is_read_only_even_at_once() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let (item, _) = s.item(&s.lead, &project, "일").await;
    let create = json!({"title": "늦은 일", "projectId": id_of(&project)});
    // Someone is taking the member's seat while the lead hands them the item.
    let mut leaving = s.su.begin().await.expect("begin");
    let hold = "SELECT 1 FROM project WHERE id = $1 FOR NO KEY UPDATE";
    sqlx::query(hold)
        .bind(id_of(&project))
        .execute(&mut *leaving)
        .await
        .expect("hold the project");
    sqlx::query(
        "UPDATE project_member SET left_at = now() WHERE project_id = $1 AND member_id = $2",
    )
    .bind(id_of(&project))
    .bind(s.member.id)
    .execute(&mut *leaving)
    .await
    .expect("close the seat");
    let (path, to) = (format!("{item}/assignee"), json!({"memberId": s.member.id}));
    let handing = s.call(&s.lead, Method::PUT, &path, to);
    let committing = async {
        s.wait_for_a_lock_waiter().await;
        leaving.commit().await.expect("commit");
    };
    let ((status, answer), ()) = tokio::join!(handing, committing);
    assert_eq!(status, 400, "the seat is gone: {answer}");

    // The project is being archived while the lead adds one more.
    let mut archiving = s.su.begin().await.expect("begin");
    sqlx::query(
        "UPDATE project SET state = 'archived', archived_at = now(), archived_by_member_id = $2 \
          WHERE id = $1",
    )
    .bind(id_of(&project))
    .bind(s.lead.id)
    .execute(&mut *archiving)
    .await
    .expect("archive");
    let adding = s.call(&s.lead, Method::POST, "/work-items", create);
    let committing = async {
        s.wait_for_a_lock_waiter().await;
        archiving.commit().await.expect("commit");
    };
    let ((status, answer), ()) = tokio::join!(adding, committing);
    assert_eq!(
        (status, &answer["error"]["code"]),
        (409, &json!("project_archived"))
    );
    assert_eq!(s.count("work_item").await, 1);

    for (method, rest, body) in [
        (Method::PATCH, "", json!({"priority": "low"})),
        (Method::POST, "/close", json!({"state": "cancelled"})),
        (Method::PUT, "/assignee", json!({"memberId": s.lead.id})),
        (
            Method::POST,
            "/events",
            json!({"kind": "prompt", "body": "x"}),
        ),
        (
            Method::POST,
            "/links",
            json!({"url": "https://github.com/acme/app/pull/1"}),
        ),
        (
            Method::POST,
            "/participants",
            json!({"memberId": s.lead.id}),
        ),
        (Method::DELETE, "/participants/{lead}", Value::Null),
    ] {
        let path = format!("{item}{rest}").replace("{lead}", &s.lead.id.to_string());
        s.refused(&s.lead, method, &path, body, 409).await;
    }
    s.ok(&s.lead, Method::GET, &item, Value::Null).await;
    assert_eq!(s.numbers(&s.lead, "").await.0, [1]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_run_in_a_channel_does_not_name_an_item_of_a_project() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let (_, made) = s.item(&s.lead, &project, "비밀 결제").await;
    let room = s
        .channel("에이전트방", &[s.lead.id, s.other.id, s.agent])
        .await;
    // The channel read lists a hosted agent's runs, and the ledger row is written for no other kind.
    sqlx::query(
        "UPDATE agent SET model = 'hosted-agent', base_url = 'https://hosted-agent.invalid/disabled', \
                config = jsonb_build_object('execution_mode', 'hosted_dial_in') \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(s.ws)
    .bind(s.agent)
    .execute(&s.su)
    .await
    .expect("hosted agent");
    sqlx::query(
        "INSERT INTO hosted_agent_connection (workspace_id, agent_member_id, status, created_by) \
         VALUES ($1, $2, 'expired', $3)",
    )
    .bind(s.ws)
    .bind(s.agent)
    .bind(s.owner.id)
    .execute(&s.su)
    .await
    .expect("hosted connection");
    sqlx::query(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, work_item_id, status) \
         VALUES ($1, $2, $3, $4, 'running')",
    )
    .bind(s.ws)
    .bind(s.agent)
    .bind(room)
    .bind(Uuid::parse_str(made["id"].as_str().expect("id")).expect("uuid"))
    .execute(&s.su)
    .await
    .expect("run");
    let path = format!("/channels/{room}/agent-runs/progress");
    let run =
        async |who: &Person| s.ok(who, Method::GET, &path, Value::Null).await["runs"][0].clone();
    let outsiders = run(&s.other).await;
    assert_eq!(outsiders["hasWorkItem"], true, "{outsiders}");
    assert!(outsiders.get("workItemNumber").is_none(), "{outsiders}");
    assert_eq!(run(&s.lead).await["workItemNumber"], 1);
    // The other way round: a person of the project who is not in the run's channel sees no sign of it.
    let dot = async |who: &Person| {
        s.ok(who, Method::GET, "/work-items", Value::Null).await["workItems"][0]["activity"].clone()
    };
    assert_eq!(dot(&s.member).await, "none");
    assert_eq!(dot(&s.lead).await, "working");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn old_handoffs_of_a_moved_item_name_nothing() {
    let s = Stage::with(|state| {
        state
            .with_projects_enabled(true)
            .with_work_item_handoff_notifications_enabled(true)
    })
    .await;
    let project = s.staffed().await;
    let home = s
        .channel("업무방", &[s.owner.id, s.lead.id, s.other.id])
        .await;
    let create = json!({"title": "옮기기 전 제목", "homeChannelId": home});
    s.ok(&s.other, Method::POST, "/work-items", create).await;
    s.ok(&s.other, Method::DELETE, "/members/me", Value::Null)
        .await;
    let to = json!({"memberId": s.lead.id});
    s.ok(&s.owner, Method::PUT, "/work-items/1/assignee", to)
        .await;
    let lists = [
        ("/work-item-handoffs?status=all", "handoffs"),
        (
            "/work-item-handoffs/notifications?status=all",
            "notifications",
        ),
    ];
    for (path, key) in lists {
        let page = s.ok(&s.owner, Method::GET, path, Value::Null).await;
        assert_eq!(
            page[key].as_array().expect("rows").len(),
            1,
            "before: {page}"
        );
    }
    // No route moves an item yet (WV-7) and the guard refuses it, so the move is written past both.
    let mut tx = s.su.begin().await.expect("begin");
    sqlx::query("SET LOCAL session_replication_role = replica")
        .execute(&mut *tx)
        .await
        .expect("replica");
    sqlx::query(
        "UPDATE work_item SET home_channel_id = NULL, project_id = $2, title = '옮긴 뒤 제목', \
                accepted_at = now() WHERE workspace_id = $1 AND number = 1",
    )
    .bind(s.ws)
    .bind(id_of(&project))
    .execute(&mut *tx)
    .await
    .expect("move");
    tx.commit().await.expect("commit");
    for (path, key) in lists {
        let page = s.ok(&s.owner, Method::GET, path, Value::Null).await;
        assert_eq!(
            page[key],
            json!([]),
            "a channel member of the old home: {page}"
        );
    }
    s.refused(&s.owner, Method::GET, "/work-items/1", Value::Null, 404)
        .await;
    let moved = s
        .ok(&s.lead, Method::GET, "/work-items/1", Value::Null)
        .await;
    assert_eq!(moved["workItem"]["title"], "옮긴 뒤 제목");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn an_assignee_who_leaves_the_workspace_leaves_no_handoff() {
    let s = Stage::with(|state| {
        state
            .with_projects_enabled(true)
            .with_work_item_handoff_notifications_enabled(true)
    })
    .await;
    let project = s.staffed().await;
    let home = s.channel("업무방", &[s.owner.id, s.member.id]).await;
    let (item, _) = s.item(&s.member, &project, "떠날 사람의 일").await;
    let create = json!({"title": "채널의 일", "homeChannelId": home});
    s.ok(&s.member, Method::POST, "/work-items", create).await;
    s.ok(&s.member, Method::DELETE, "/members/me", Value::Null)
        .await;
    // The pair: the channel's item waits for a handoff, the project's does not.
    let waiting: Vec<i64> = sqlx::query_scalar(
        "SELECT w.number FROM work_item_handoff h JOIN work_item w ON w.id = h.work_item_id \
          WHERE h.workspace_id = $1",
    )
    .bind(s.ws)
    .fetch_all(&s.su)
    .await
    .expect("handoffs");
    assert_eq!(waiting, [2]);
    let still = s.ok(&s.lead, Method::GET, &item, Value::Null).await;
    assert_eq!(still["workItem"]["assigneeMemberId"], json!(s.member.id));
    let to = json!({"memberId": s.lead.id});
    let handed = s
        .ok(&s.lead, Method::PUT, &format!("{item}/assignee"), to)
        .await;
    assert_eq!(handed["workItem"]["assigneeMemberId"], json!(s.lead.id));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn with_the_switch_off_no_project_owns_work() {
    let s = Stage::with(|state| state).await;
    let project = Uuid::new_v4();
    sqlx::query("INSERT INTO project (id, workspace_id, name, created_by_member_id) VALUES ($1, $2, 'x', $3)")
        .bind(project)
        .bind(s.ws)
        .bind(s.lead.id)
        .execute(&s.su)
        .await
        .expect("project");
    sqlx::query(
        "INSERT INTO project_member (workspace_id, project_id, member_id, role, added_by_member_id) \
         VALUES ($1, $2, $3, 'lead', $3)",
    )
    .bind(s.ws)
    .bind(project)
    .bind(s.lead.id)
    .execute(&s.su)
    .await
    .expect("seat");
    let item = s
        .made_by_connection(s.lead.id, &format!("/projects/{project}"))
        .await;
    let create = json!({"title": "일", "projectId": project});
    s.refused(&s.lead, Method::POST, "/work-items", create, 404)
        .await;
    s.refused(&s.lead, Method::GET, &item, Value::Null, 404)
        .await;
    s.refused(
        &s.lead,
        Method::PATCH,
        &item,
        json!({"priority": "low"}),
        404,
    )
    .await;
    assert_eq!(
        s.numbers(&s.lead, "").await,
        (vec![], json!({"open": 0, "done": 0}))
    );
}
