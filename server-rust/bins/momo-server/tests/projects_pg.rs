//! #8123 (ADR-0236 WV-2a) — 프로젝트 · 멤버 · 단계 · 묶음 on the real router against a `momo_app`
//! (NOBYPASSRLS) pool.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `the_five_tables_are_rls_forced_and_nobody_deletes` | FORCE + isolation both ways; `momo_app` holds SELECT · INSERT · UPDATE only and the other runtime roles nothing | `FORCE ROW LEVEL SECURITY` · the project-lockdown block |
//! | `the_database_refuses_what_the_routes_would_not_write` | an agent as lead · reviewer · connection owner, a non-member reviewer, a crooked stage shape, a departed lead, another workspace's project | the guards · composite FKs · CHECKs of migration 320 |
//! | `an_admin_without_a_seat_sees_no_name_and_no_count` | every path answers the bytes of an unknown id; the lists are empty; a guest's and a suspended member's seat stops showing and shows again | `visible_project_sql` (its standing or its seat join) |
//! | `only_a_person_in_the_app_makes_or_changes_a_project` | an agent bearer and a developer connection with every scope are 403 and write nothing; a workspace guest cannot create | the closed route tables (no row for a project) · the role match in `create` |
//! | `session_gate::every_handler_refuses_anything_but_a_full_person_session` (no DB) | with no middleware in front, a person without the app session marker, an agent and a work host are 403 from each handler; the same calls with the marker reach the database | `person_session` in `enter` |
//! | `the_switch_ships_off` | the default state answers 404 to every path | the switch check in `enter` |
//! | `a_project_keeps_an_active_lead` | demoting, removing or leaving as the last active lead is refused, a suspended lead does not count, a second active one opens it | `another_active_lead` (or `available` in `is_active_lead`) |
//! | `two_leads_stepping_down_at_once_leave_one` | the loser is refused, one lead is left | the second judgement or the lock in `locked_project_in_tx` |
//! | `without_an_active_lead_an_admin_only_restores_a_remaining_person` | name and people only; not themselves while another is active; everyone made a guest does not open the take-over, everyone gone does | `judge_restore` |
//! | `an_archived_project_still_lets_people_out_and_nobody_in` | a lead takes a person out and a person leaves, both then get the bytes of an unknown id for the project and its work; adding, roles, names and an agent's seat stay 409; the last lead stays | `judge_seen` · `judge_lead_even_archived` · the agent check in `remove_member` |
//! | `an_archived_project_left_without_a_lead_gets_a_remaining_person_and_no_admin` | an admin puts a remaining person in charge and never themselves; with nobody left it is not named | the state arm of `leaderless_in_tx` |
//! | `leaving_the_workspace_closes_every_seat` | removal and self-leave close the seats with both switches off; coming back opens none | the call in `terminate_workspace_membership_in_tx` |
//! | `a_departure_and_an_invitation_at_once_leave_no_seat` | an add that meets an uncommitted departure is refused | the `FOR SHARE` on the member in `add_member` |
//! | `only_a_lead_names_the_reviewer_and_a_departed_one_stays_named` | a member naming themselves is 403; a gone reviewer reads unavailable and is not swapped for the assignee | `judge_lead` in `update_stage` · `Handler::available` |
//! | `an_agent_is_usable_only_if_the_lead_can_call_it` | another person's agent and an unknown id are one answer; seat, handler, switch-off | `prove_group_dm_agents_in_tx` in `may_seat_in_tx` |
//! | `blocked_connections_stay_blocked_on_the_person` | the block empties the stage it holds and survives leaving and coming back | the ON CONFLICT list in `add_member` |
//! | `stages_and_milestones_are_named_and_ordered` | the two templates, renaming, moving, dates; an archived project is read only; audit rows carry no name | `template` · `update_milestone` · `judge_open` · `audit_in_tx` |
//! | `being_put_in_a_project_is_told_until_it_is_opened` (#8202, ADR-0236 증보 `#work-arrivals` 가10의 9) | to a person someone else puts in, each time; not to the maker, an agent, a new lead or an admin who steps in; opening it twice is the same and leaves no time, audit row or frame | `entry_unseen` in `add_member` · in `restore_lead` |
//! | `only_the_one_put_in_opens_it` (#8202, 10) | the person's own connection, an admin without a seat, a server with projects off and an archived project all get the 404 of an unknown id, and nobody opens it for another | `opens_projects` · `mark_project_entry_seen_in_tx` (`routes/inbox.rs`) |
//!
//! `#[ignore]` — needs a real Postgres (superuser `DATABASE_URL`; the harness applies every
//! migration and `bootstrap_roles.sql`):
//!
//! ```text
//! cargo test -p momo-server --test projects_pg -- --ignored --test-threads=1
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

const TEST_JWT_SECRET: &str = "projects-pg-signing-secret";
const TEST_PASSWORD: &str = "projects-pg-password";
const TABLES: [&str; 5] = [
    "project",
    "project_member",
    "project_stage",
    "project_milestone",
    "project_channel",
];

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

pub(super) struct Person {
    pub(super) id: Uuid,
    pub(super) jwt: String,
}

pub(super) struct Stage {
    _guard: tokio::sync::MutexGuard<'static, ()>,
    pub(super) su: PgPool,
    pub(super) app: PgPool,
    pub(super) http: reqwest::Client,
    pub(super) base: String,
    pub(super) ws: Uuid,
    /// The workspace owner. Leads nothing unless a test says so.
    pub(super) owner: Person,
    pub(super) lead: Person,
    pub(super) member: Person,
    pub(super) other: Person,
    pub(super) agent: Uuid,
}

async fn serve(state: AppState) -> String {
    serve_router(build_app(state)).await
}

pub(super) async fn serve_router(app: axum::Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind momo-server");
    let address: SocketAddr = listener.local_addr().expect("server address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{address}")
}

pub(super) fn state(pool: PgPool) -> AppState {
    AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
}

pub(super) async fn seed_workspace(su: &PgPool) -> Uuid {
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
    pub(super) async fn new() -> Stage {
        Stage::with(|state| state.with_projects_enabled(true)).await
    }

    pub(super) async fn with(configure: impl FnOnce(AppState) -> AppState) -> Stage {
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
    pub(super) async fn raw(
        &self,
        who: &str,
        method: Method,
        path: &str,
        body: Value,
    ) -> (u16, String) {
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

    pub(super) async fn call(
        &self,
        who: &Person,
        method: Method,
        path: &str,
        body: Value,
    ) -> (u16, Value) {
        let (status, text) = self.raw(&who.jwt, method, path, body).await;
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    pub(super) async fn ok(&self, who: &Person, method: Method, path: &str, body: Value) -> Value {
        let (status, answer) = self.call(who, method.clone(), path, body).await;
        assert!(
            (200..300).contains(&status),
            "{method} {path}: {status} {answer}"
        );
        answer
    }

    pub(super) async fn refused(
        &self,
        who: &Person,
        method: Method,
        path: &str,
        body: Value,
        want: u16,
    ) {
        let (status, answer) = self.call(who, method.clone(), path, body).await;
        assert_eq!(status, want, "{method} {path}: {answer}");
    }

    /// A project led by `lead`, by path (`/projects/{id}`).
    pub(super) async fn project(&self, lead: &Person) -> String {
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

    pub(super) async fn add(&self, lead: &Person, project: &str, member: Uuid) -> Value {
        self.ok(
            lead,
            Method::POST,
            &format!("{project}/members"),
            json!({"memberId": member}),
        )
        .await
    }

    async fn set_role(&self, lead: &Person, project: &str, member: Uuid, role: &str) -> u16 {
        self.call(
            lead,
            Method::PATCH,
            &format!("{project}/members/{member}"),
            json!({"role": role}),
        )
        .await
        .0
    }

    pub(super) async fn workspace_role(&self, member: Uuid, role: &str) {
        self.ok(
            &self.owner,
            Method::PATCH,
            &format!("/members/{member}/role"),
            json!({"role": role}),
        )
        .await;
    }

    pub(super) async fn suspend(&self, member: Uuid) {
        self.ok(
            &self.owner,
            Method::POST,
            &format!("/members/{member}/suspend"),
            Value::Null,
        )
        .await;
    }

    /// `(role, left)` of a stored seat.
    async fn seat(&self, project: &str, member: Uuid) -> Option<(String, bool)> {
        sqlx::query_as(
            "SELECT role, left_at IS NOT NULL FROM project_member \
              WHERE workspace_id = $1 AND project_id = $2 AND member_id = $3",
        )
        .bind(self.ws)
        .bind(id_of(project))
        .bind(member)
        .fetch_optional(&self.su)
        .await
        .expect("read the seat")
    }

    pub(super) async fn count(&self, table: &str) -> i64 {
        sqlx::query_scalar(&format!(
            "SELECT count(*) FROM {table} WHERE workspace_id = $1"
        ))
        .bind(self.ws)
        .fetch_one(&self.su)
        .await
        .expect("count")
    }

    pub(super) async fn app_tx(&self, ws: Uuid) -> sqlx::Transaction<'static, sqlx::Postgres> {
        let mut tx = self.app.begin().await.expect("begin as momo_app");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("SET LOCAL app.workspace_id");
        tx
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

pub(super) fn id_of(project: &str) -> Uuid {
    Uuid::parse_str(project.trim_start_matches("/projects/")).expect("project id")
}

pub(super) fn stage_at(detail: &Value, position: usize) -> &Value {
    &detail["stages"][position - 1]
}

fn stage_path(project: &str, detail: &Value, position: usize) -> String {
    format!(
        "{project}/stages/{}",
        stage_at(detail, position)["id"].as_str().expect("stage id")
    )
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_five_tables_are_rls_forced_and_nobody_deletes() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    let elsewhere = seed_workspace(&s.su).await;
    for table in TABLES {
        let forced: (bool, bool) = sqlx::query_as(
            "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass",
        )
        .bind(table)
        .fetch_one(&s.su)
        .await
        .expect("pg_class");
        assert_eq!(forced, (true, true), "{table}");
        let held: Vec<(String, String)> = sqlx::query_as(
            "SELECT r.role, p.priv \
               FROM unnest(ARRAY['momo_app','momo_relay','momo_worker','momo_notifier']) r(role), \
                    unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p(priv) \
              WHERE has_table_privilege(r.role, $1, p.priv) ORDER BY 2",
        )
        .bind(table)
        .fetch_all(&s.su)
        .await
        .expect("privileges");
        let want = ["INSERT", "SELECT", "UPDATE"].map(|p| ("momo_app".to_string(), p.to_string()));
        assert_eq!(held, want, "{table}");
    }
    let mut tx = s.app_tx(elsewhere).await;
    let seen: i64 = sqlx::query_scalar("SELECT count(*) FROM project")
        .fetch_one(&mut *tx)
        .await
        .expect("count from another workspace");
    assert_eq!(seen, 0);
    let forged = sqlx::query(
        "INSERT INTO project (workspace_id, name, created_by_member_id) VALUES ($1, 'x', $2)",
    )
    .bind(s.ws)
    .bind(s.lead.id)
    .execute(&mut *tx)
    .await;
    assert!(forged.is_err(), "another workspace's row is not writable");
    drop(tx);
    // The pair: the project's own workspace reads it.
    let mut tx = s.app_tx(s.ws).await;
    let seen: i64 = sqlx::query_scalar("SELECT count(*) FROM project WHERE id = $1")
        .bind(id_of(&project))
        .fetch_one(&mut *tx)
        .await
        .expect("count at home");
    assert_eq!(seen, 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_database_refuses_what_the_routes_would_not_write() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    s.add(&s.lead, &project, s.owner.id).await;
    let agent = seed_agent(&s.su, s.ws, s.owner.id).await;
    let outsider = s.other.id;
    let elsewhere = seed_workspace(&s.su).await;
    let stranger = seed_member(&s.su, elsewhere, "human", "member").await;
    let run = |sql: String| {
        let su = s.su.clone();
        async move {
            let mut tx = su.begin().await.expect("begin");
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
    };
    let (ws, id, lead, owner) = (s.ws, id_of(&project), s.lead.id, s.owner.id);
    let seat = |member: Uuid, role: &str, extra: (&str, &str)| {
        format!(
            "INSERT INTO project_member (workspace_id, project_id, member_id, role, \
                                         added_by_member_id{}) \
             VALUES ('{ws}', '{id}', '{member}', '{role}', '{lead}'{})",
            extra.0, extra.1
        )
    };
    assert_eq!(run(seat(agent, "member", ("", ""))).await, "ok");
    assert_eq!(
        run(seat(agent, "lead", ("", ""))).await,
        "23514",
        "an agent never leads"
    );
    assert_eq!(run(seat(outsider, "lead", ("", ""))).await, "ok");
    assert_eq!(
        run(seat(outsider, "lead", (", left_at", ", now()"))).await,
        "23514",
        "a departed lead"
    );
    assert_eq!(
        run(seat(stranger, "member", ("", ""))).await,
        "23503",
        "another workspace's member"
    );
    let stage = |columns: &str, values: String| {
        format!(
            "INSERT INTO project_stage (workspace_id, project_id, position, name, {columns}) \
             VALUES ('{ws}', '{id}', 9, '확인', {values})"
        )
    };
    let reviewer = "actor, reviewer_member_id";
    assert_eq!(
        run(stage(reviewer, format!("'person', '{owner}'"))).await,
        "ok"
    );
    assert_eq!(
        run(stage(reviewer, format!("'person', '{outsider}'"))).await,
        "23503",
        "a reviewer holds a seat in this project"
    );
    seat_directly(&s.su, ws, id, agent, lead).await;
    assert_eq!(
        run(stage(reviewer, format!("'person', '{agent}'"))).await,
        "23514",
        "an agent never confirms"
    );
    assert_eq!(
        run(stage(reviewer, format!("'agent', '{owner}'"))).await,
        "23514",
        "an agent stage has no reviewer"
    );
    assert_eq!(run(stage("actor", "'agent'".into())).await, "23514");
    assert_eq!(
        run(stage("actor, handler", "'agent', 'any'".into())).await,
        "ok"
    );
    assert_eq!(
        run(stage("actor, handler", "'person', 'any'".into())).await,
        "23514"
    );
    let connection = "actor, handler, connection_owner_member_id, connection_tool";
    assert_eq!(
        run(stage(
            connection,
            format!("'agent', 'connection', '{owner}', 'codex'")
        ))
        .await,
        "ok"
    );
    assert_eq!(
        run(stage(
            connection,
            format!("'agent', 'connection', '{owner}', NULL")
        ))
        .await,
        "23514",
        "a connection without a tool"
    );
    assert_eq!(
        run(stage(
            connection,
            format!("'agent', 'connection', '{agent}', 'codex'")
        ))
        .await,
        "23514",
        "an agent has no connections"
    );
    let handler = "actor, handler, agent_member_id";
    assert_eq!(
        run(stage(handler, format!("'agent', 'agent', '{agent}'"))).await,
        "ok"
    );
    assert_eq!(
        run(stage(handler, format!("'agent', 'agent', '{owner}'"))).await,
        "23514",
        "a person is not an agent handler"
    );
    let set = |change: &str| format!("UPDATE project SET {change} WHERE id = '{id}'");
    assert_eq!(run(set("max_active_steps = 10")).await, "ok");
    assert_eq!(run(set("max_active_steps = 11")).await, "23514");
    assert_eq!(
        run(set("state = 'archived'")).await,
        "23514",
        "archived by nobody"
    );
    assert_eq!(
        run(set(&format!("created_by_member_id = '{owner}'"))).await,
        "23514"
    );
}

/// A seat written past the routes.
async fn seat_directly(su: &PgPool, ws: Uuid, project: Uuid, member: Uuid, by: Uuid) {
    sqlx::query(
        "INSERT INTO project_member (workspace_id, project_id, member_id, added_by_member_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(ws)
    .bind(project)
    .bind(member)
    .bind(by)
    .execute(su)
    .await
    .expect("seat");
}

// ---------------------------------------------------------------------------
// Who sees, who may
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn an_admin_without_a_seat_sees_no_name_and_no_count() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    let detail = s.add(&s.lead, &project, s.member.id).await;
    let unknown = format!("/projects/{}", Uuid::new_v4());
    let stage = stage_path("", &detail, 1);
    for (method, tail, body) in [
        (Method::GET, String::new(), Value::Null),
        (Method::PATCH, String::new(), json!({"name": "x"})),
        (
            Method::POST,
            "/lead".into(),
            json!({"memberId": s.owner.id}),
        ),
        (
            Method::POST,
            "/members".into(),
            json!({"memberId": s.owner.id}),
        ),
        (
            Method::PATCH,
            format!("/members/{}", s.member.id),
            json!({"role": "lead"}),
        ),
        (
            Method::DELETE,
            format!("/members/{}", s.member.id),
            Value::Null,
        ),
        (
            Method::DELETE,
            format!("/members/{}", s.owner.id),
            Value::Null,
        ),
        (Method::PATCH, stage, json!({"name": "x"})),
        (Method::POST, "/milestones".into(), json!({"name": "x"})),
    ] {
        let real = s
            .raw(
                &s.owner.jwt,
                method.clone(),
                &format!("{project}{tail}"),
                body.clone(),
            )
            .await;
        let none = s
            .raw(
                &s.owner.jwt,
                method.clone(),
                &format!("{unknown}{tail}"),
                body,
            )
            .await;
        assert_eq!(real.0, 404, "{method} {tail}: {}", real.1);
        assert_eq!(real, none, "{method} {tail}");
    }
    for path in [
        "/projects",
        "/projects?state=archived",
        "/projects/leaderless",
    ] {
        let (status, body) = s.raw(&s.owner.jwt, Method::GET, path, Value::Null).await;
        assert_eq!(status, 200, "{path}: {body}");
        assert!(
            !body.contains(&id_of(&project).to_string()),
            "{path}: {body}"
        );
        assert!(body.contains("\"projects\":[]"), "{path}: {body}");
    }
    // The pair: a member reads it, and stops reading it as a guest without losing the seat.
    let sees = |who: &Person| {
        let jwt = who.jwt.clone();
        let (s, project) = (&s, project.clone());
        async move { s.raw(&jwt, Method::GET, &project, Value::Null).await.0 }
    };
    assert_eq!(sees(&s.member).await, 200);
    s.workspace_role(s.member.id, "guest").await;
    assert_eq!(sees(&s.member).await, 404);
    let mine = s.ok(&s.member, Method::GET, "/projects", Value::Null).await;
    assert_eq!(mine["projects"], json!([]));
    assert_eq!(
        s.seat(&project, s.member.id).await,
        Some(("member".into(), false))
    );
    let detail = s.ok(&s.lead, Method::GET, &project, Value::Null).await;
    let seat = detail["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["memberId"] == json!(s.member.id))
        .expect("the seat is kept");
    assert_eq!(seat["available"], json!(false));
    s.workspace_role(s.member.id, "member").await;
    assert_eq!(sees(&s.member).await, 200);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn only_a_person_in_the_app_makes_or_changes_a_project() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    let detail = s.add(&s.lead, &project, s.agent).await;
    let agent_bearer = agent_bearer(&s).await;
    let connection = developer_token(&s, s.lead.id).await;
    let (projects, audits) = (s.count("project").await, s.count("audit_log").await);
    for (who, token) in [("agent", &agent_bearer), ("connection", &connection)] {
        for (method, path, body) in [
            (
                Method::POST,
                "/projects".to_string(),
                json!({"name": "x", "template": "writing"}),
            ),
            (Method::GET, "/projects".into(), Value::Null),
            (Method::GET, "/projects/leaderless".into(), Value::Null),
            (Method::GET, project.clone(), Value::Null),
            (Method::PATCH, project.clone(), json!({"name": "x"})),
            (
                Method::PUT,
                format!("{project}/news-channel"),
                json!({"channelId": null}),
            ),
            (
                Method::POST,
                format!("{project}/lead"),
                json!({"memberId": s.lead.id}),
            ),
            (
                Method::POST,
                format!("{project}/members"),
                json!({"memberId": s.member.id}),
            ),
            (
                Method::PATCH,
                format!("{project}/members/{}", s.lead.id),
                json!({"connectionsBlocked": true}),
            ),
            (
                Method::DELETE,
                format!("{project}/members/{}", s.agent),
                Value::Null,
            ),
            (
                Method::PATCH,
                stage_path(&project, &detail, 4),
                json!({"handler": {"kind": "any"}}),
            ),
            (
                Method::POST,
                format!("{project}/milestones"),
                json!({"name": "x"}),
            ),
        ] {
            let (status, answer) = s.raw(token, method.clone(), &path, body).await;
            assert_eq!(status, 403, "{who} {method} {path}: {answer}");
        }
    }
    assert_eq!(s.count("project").await, projects);
    assert_eq!(s.count("audit_log").await, audits);
    // The pair: the same person in the app.
    s.ok(&s.lead, Method::PATCH, &project, json!({"name": "새 이름"}))
        .await;

    let create = json!({"name": "봄 소식지", "template": "writing"});
    s.workspace_role(s.other.id, "guest").await;
    s.refused(&s.other, Method::POST, "/projects", create.clone(), 403)
        .await;
    assert_eq!(s.count("project").await, projects);
    s.workspace_role(s.other.id, "member").await;
    s.ok(&s.other, Method::POST, "/projects", create).await;
}

pub(super) async fn agent_bearer(s: &Stage) -> String {
    let token = format!("momo_agent_v1.{}.{}", s.ws.hyphenated(), "A".repeat(43));
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'projects-test')",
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
pub(super) async fn developer_token(s: &Stage, owner: Uuid) -> String {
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

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_switch_ships_off() {
    let s = Stage::with(|state| state).await;
    for (method, path, body) in [
        (
            Method::POST,
            "/projects".to_string(),
            json!({"name": "x", "template": "writing"}),
        ),
        (Method::GET, "/projects".into(), Value::Null),
        (Method::GET, "/projects/leaderless".into(), Value::Null),
        (
            Method::GET,
            format!("/projects/{}", Uuid::new_v4()),
            Value::Null,
        ),
    ] {
        s.refused(&s.owner, method, &path, body, 404).await;
    }
    assert_eq!(s.count("project").await, 0);
}

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_project_keeps_an_active_lead() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    let me = format!("{project}/members/{}", s.lead.id);
    s.add(&s.lead, &project, s.member.id).await;
    s.add(&s.lead, &project, s.agent).await;
    assert_eq!(
        s.set_role(&s.lead, &project, s.lead.id, "member").await,
        409
    );
    s.refused(&s.lead, Method::DELETE, &me, Value::Null, 409)
        .await;
    assert_eq!(
        s.set_role(&s.lead, &project, s.agent, "lead").await,
        400,
        "an agent never leads"
    );
    // A lead who is suspended, or a guest now, does not count.
    assert_eq!(
        s.set_role(&s.lead, &project, s.member.id, "lead").await,
        200
    );
    s.workspace_role(s.member.id, "guest").await;
    assert_eq!(
        s.set_role(&s.lead, &project, s.lead.id, "member").await,
        409
    );
    s.workspace_role(s.member.id, "member").await;
    s.suspend(s.member.id).await;
    assert_eq!(
        s.set_role(&s.lead, &project, s.lead.id, "member").await,
        409
    );
    s.refused(&s.lead, Method::DELETE, &me, Value::Null, 409)
        .await;
    // The pair: with another active lead both ways out open.
    s.add(&s.lead, &project, s.other.id).await;
    assert_eq!(s.set_role(&s.lead, &project, s.other.id, "lead").await, 200);
    assert_eq!(
        s.set_role(&s.lead, &project, s.lead.id, "member").await,
        200
    );
    assert_eq!(
        s.set_role(&s.lead, &project, s.lead.id, "lead").await,
        403,
        "a member does not promote themselves"
    );
    s.ok(&s.lead, Method::DELETE, &me, Value::Null).await;
    assert_eq!(
        s.seat(&project, s.lead.id).await,
        Some(("member".into(), true))
    );
    s.refused(&s.lead, Method::GET, &project, Value::Null, 404)
        .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn two_leads_stepping_down_at_once_leave_one() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    s.add(&s.lead, &project, s.member.id).await;
    assert_eq!(
        s.set_role(&s.lead, &project, s.member.id, "lead").await,
        200
    );
    // Hold the project row until both requests are waiting for it.
    let mut held = s.su.begin().await.expect("begin");
    sqlx::query("SELECT 1 FROM project WHERE id = $1 FOR UPDATE")
        .bind(id_of(&project))
        .execute(&mut *held)
        .await
        .expect("hold the project");
    let (a, b, ()) = tokio::join!(
        // Each removes the other: the second one is no longer a lead when it gets the lock.
        s.set_role(&s.lead, &project, s.member.id, "member"),
        s.set_role(&s.member, &project, s.lead.id, "member"),
        async {
            wait_for_lock_waiters(&s.su, 2).await;
            held.rollback().await.expect("let go");
        }
    );
    let mut answers = [a, b];
    answers.sort_unstable();
    assert_eq!(answers, [200, 403]);
    let leads: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM project_member WHERE project_id = $1 AND role = 'lead'",
    )
    .bind(id_of(&project))
    .fetch_one(&s.su)
    .await
    .expect("count leads");
    assert_eq!(leads, 1);
}

pub(super) async fn wait_for_lock_waiters(su: &PgPool, want: i64) {
    for _ in 0..200 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
              WHERE datname = current_database() AND usename = 'momo_app' AND wait_event_type = 'Lock'",
        )
        .fetch_one(su)
        .await
        .expect("pg_stat_activity");
        if waiting >= want {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("{want} request(s) never waited for the lock");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn without_an_active_lead_an_admin_only_restores_a_remaining_person() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    s.add(&s.lead, &project, s.member.id).await;
    s.add(&s.lead, &project, s.owner.id).await;
    s.add(&s.lead, &project, s.agent).await;
    let lead_path = format!("{project}/lead");
    let restore = |who: Uuid| {
        let (s, path) = (&s, lead_path.clone());
        async move {
            s.call(&s.owner, Method::POST, &path, json!({"memberId": who}))
                .await
                .0
        }
    };
    assert_eq!(
        restore(s.member.id).await,
        404,
        "a project with a lead is not this door's"
    );

    s.suspend(s.lead.id).await;
    let listed = s
        .ok(&s.owner, Method::GET, "/projects/leaderless", Value::Null)
        .await;
    let row = &listed["projects"][0];
    let mut keys: Vec<&String> = row.as_object().expect("a row").keys().collect();
    keys.sort();
    assert_eq!(
        keys,
        ["id", "name", "people"],
        "the name and the people only"
    );
    assert_eq!(
        row["people"].as_array().unwrap().len(),
        3,
        "people only: {row}"
    );
    s.refused(
        &s.member,
        Method::GET,
        "/projects/leaderless",
        Value::Null,
        403,
    )
    .await;
    s.refused(
        &s.member,
        Method::POST,
        &lead_path,
        json!({"memberId": s.member.id}),
        403,
    )
    .await;
    assert_eq!(
        restore(s.owner.id).await,
        403,
        "an admin with a seat does not pick themselves"
    );
    assert_eq!(restore(s.lead.id).await, 403, "nor a suspended person");
    assert_eq!(restore(s.other.id).await, 403, "nor an outsider");
    assert_eq!(restore(s.agent).await, 403, "nor an agent");
    assert_eq!(restore(s.member.id).await, 204);
    assert_eq!(
        s.seat(&project, s.member.id).await,
        Some(("lead".into(), false))
    );

    // The only active person left is the admin: now it is them.
    s.workspace_role(s.member.id, "guest").await;
    assert_eq!(restore(s.owner.id).await, 204);

    // Everyone turned into a guest keeps their seat, so an outsider admin does not get in.
    let second = s.project(&s.member_again().await).await;
    let taken = format!("{second}/lead");
    let maker =
        sqlx::query_scalar::<_, Uuid>("SELECT created_by_member_id FROM project WHERE id = $1")
            .bind(id_of(&second))
            .fetch_one(&s.su)
            .await
            .expect("maker");
    s.workspace_role(maker, "guest").await;
    s.refused(
        &s.owner,
        Method::POST,
        &taken,
        json!({"memberId": s.owner.id}),
        403,
    )
    .await;
    s.refused(&s.owner, Method::GET, &second, Value::Null, 404)
        .await;
    // Gone from the workspace, they do.
    s.ok(
        &s.owner,
        Method::DELETE,
        &format!("/members/{maker}"),
        Value::Null,
    )
    .await;
    s.ok(
        &s.owner,
        Method::POST,
        &taken,
        json!({"memberId": s.owner.id}),
    )
    .await;
    s.ok(&s.owner, Method::GET, &second, Value::Null).await;
    let actions: Vec<String> = sqlx::query_scalar(
        "SELECT action FROM audit_log WHERE workspace_id = $1 AND actor_member_id = $2 \
            AND action IN ('project.lead_restored', 'project.taken_over') ORDER BY created_at, id",
    )
    .bind(s.ws)
    .bind(s.owner.id)
    .fetch_all(&s.su)
    .await
    .expect("audit");
    assert_eq!(
        actions,
        [
            "project.lead_restored",
            "project.lead_restored",
            "project.taken_over"
        ]
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn an_archived_project_still_lets_people_out_and_nobody_in() {
    let s = Stage::new().await;
    let project = s.project(&s.owner).await;
    for seat in [s.lead.id, s.member.id, s.other.id, s.agent] {
        s.add(&s.owner, &project, seat).await;
    }
    let made = json!({"title": "비밀 결제", "projectId": id_of(&project)});
    s.ok(&s.owner, Method::POST, "/work-items", made).await;
    s.ok(
        &s.owner,
        Method::PATCH,
        &project,
        json!({"state": "archived"}),
    )
    .await;
    let seat = |who: Uuid| format!("{project}/members/{who}");
    let delete = Method::DELETE;
    // Who may not, and by what credential nobody may.
    s.refused(
        &s.member,
        delete.clone(),
        &seat(s.other.id),
        Value::Null,
        403,
    )
    .await;
    s.refused(
        &s.owner,
        delete.clone(),
        &seat(s.owner.id),
        Value::Null,
        409,
    )
    .await;
    s.refused(&s.owner, delete.clone(), &seat(s.agent), Value::Null, 409)
        .await;
    for token in [
        developer_token(&s, s.owner.id).await,
        agent_bearer(&s).await,
    ] {
        let (status, _) = s
            .raw(&token, delete.clone(), &seat(s.member.id), Value::Null)
            .await;
        assert_eq!(status, 403);
    }
    // One is taken out and one leaves; to both the project and its work are not there any more.
    s.ok(&s.owner, delete.clone(), &seat(s.member.id), Value::Null)
        .await;
    s.ok(&s.other, delete.clone(), &seat(s.other.id), Value::Null)
        .await;
    for gone in [&s.member, &s.other] {
        for (path, unknown) in [
            ("/work-items/1".to_string(), "/work-items/999".to_string()),
            (project.clone(), format!("/projects/{}", Uuid::new_v4())),
        ] {
            let seen = s.raw(&gone.jwt, Method::GET, &path, Value::Null).await;
            let unknown = s.raw(&gone.jwt, Method::GET, &unknown, Value::Null).await;
            assert_eq!(seen, unknown, "{path}");
            assert_eq!(seen.0, 404);
        }
        // The door does not open the other way.
        let back = json!({"memberId": gone.id});
        let members = format!("{project}/members");
        s.refused(&s.owner, Method::POST, &members, back, 409).await;
    }
    s.ok(&s.lead, Method::GET, "/work-items/1", Value::Null)
        .await;
    for (method, path, body) in [
        (Method::PATCH, project.clone(), json!({"name": "x"})),
        (Method::PATCH, seat(s.lead.id), json!({"role": "lead"})),
        (
            Method::PATCH,
            seat(s.lead.id),
            json!({"connectionsBlocked": true}),
        ),
    ] {
        s.refused(&s.owner, method, &path, body, 409).await;
    }
    let left: Vec<(Uuid, Value)> = sqlx::query_as(
        "SELECT subject_member_id, detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'project.member_left' ORDER BY created_at, id",
    )
    .bind(s.ws)
    .fetch_all(&s.su)
    .await
    .expect("audit");
    let why = |row: &(Uuid, Value)| (row.0, row.1["reason"].as_str().unwrap_or("").to_string());
    assert_eq!(
        left.iter().map(why).collect::<Vec<_>>(),
        [
            (s.member.id, "removed".to_string()),
            (s.other.id, "left".to_string())
        ]
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn an_archived_project_left_without_a_lead_gets_a_remaining_person_and_no_admin() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    for seat in [s.member.id, s.other.id] {
        s.add(&s.lead, &project, seat).await;
    }
    s.ok(
        &s.lead,
        Method::PATCH,
        &project,
        json!({"state": "archived"}),
    )
    .await;
    let listed = async || {
        let page = s
            .ok(&s.owner, Method::GET, "/projects/leaderless", Value::Null)
            .await;
        page["projects"].as_array().expect("rows").clone()
    };
    let restore = async |who: Uuid| {
        let body = json!({"memberId": who});
        s.call(&s.owner, Method::POST, &format!("{project}/lead"), body)
            .await
            .0
    };
    assert_eq!(listed().await.len(), 0, "it has a lead");
    assert_eq!(restore(s.member.id).await, 404);
    s.ok(&s.lead, Method::DELETE, "/members/me", Value::Null)
        .await;
    let rows = listed().await;
    assert_eq!(rows[0]["people"].as_array().expect("people").len(), 2);
    assert_eq!(
        rows[0].as_object().expect("row").len(),
        3,
        "no more than before"
    );
    assert_eq!(restore(s.owner.id).await, 403, "an admin does not step in");
    s.refused(&s.owner, Method::GET, &project, Value::Null, 404)
        .await;
    assert_eq!(restore(s.member.id).await, 204);
    let other = format!("{project}/members/{}", s.other.id);
    s.ok(&s.member, Method::DELETE, &other, Value::Null).await;

    // The last one leaves the workspace: an active project would be taken over, this one is not even named.
    s.ok(&s.member, Method::DELETE, "/members/me", Value::Null)
        .await;
    assert_eq!(listed().await.len(), 0);
    assert_eq!(restore(s.owner.id).await, 404);
    let actions: Vec<String> = sqlx::query_scalar(
        "SELECT action FROM audit_log WHERE workspace_id = $1 AND actor_member_id = $2 \
            AND action IN ('project.lead_restored', 'project.taken_over')",
    )
    .bind(s.ws)
    .bind(s.owner.id)
    .fetch_all(&s.su)
    .await
    .expect("audit");
    assert_eq!(actions, ["project.lead_restored"]);
}

impl Stage {
    /// Another ordinary person of the workspace.
    async fn member_again(&self) -> Person {
        person(&self.su, &self.http, &self.base, self.ws, "member").await
    }
}

// ---------------------------------------------------------------------------
// Leaving the workspace
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn leaving_the_workspace_closes_every_seat() {
    let s = Stage::new().await;
    let (first, second) = (s.project(&s.lead).await, s.project(&s.lead).await);
    for project in [&first, &second] {
        s.add(&s.lead, project, s.member.id).await;
        s.add(&s.lead, project, s.other.id).await;
    }
    // A server with every switch at its default: handoff notices off, projects off.
    let plain = serve(state(s.app.clone())).await;
    let gone = Some(("member".to_string(), true));
    let left = s
        .http
        .delete(format!("{plain}/v1/workspaces/{}/members/me", s.ws))
        .bearer_auth(&s.lead.jwt)
        .send()
        .await
        .expect("leave");
    assert_eq!(
        left.status(),
        200,
        "the last lead may still leave the workspace"
    );
    let removed = s
        .http
        .delete(format!(
            "{plain}/v1/workspaces/{}/members/{}",
            s.ws, s.member.id
        ))
        .bearer_auth(&s.owner.jwt)
        .send()
        .await
        .expect("remove");
    assert_eq!(removed.status(), 200);
    for project in [&first, &second] {
        assert_eq!(s.seat(project, s.lead.id).await, gone);
        assert_eq!(s.seat(project, s.member.id).await, gone);
        assert_eq!(
            s.seat(project, s.other.id).await,
            Some(("member".into(), false)),
            "nobody else moved"
        );
    }
    // Back in the workspace: no project comes back with them.
    sqlx::query("UPDATE member SET status = 'active' WHERE id = $1")
        .bind(s.member.id)
        .execute(&s.su)
        .await
        .expect("reactivate");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
    )
    .bind(s.ws)
    .bind(s.member.id)
    .execute(&s.su)
    .await
    .expect("rejoin");
    let back = Person {
        id: s.member.id,
        jwt: login(&s.http, &s.base, s.ws, s.member.id).await,
    };
    let mine = s.ok(&back, Method::GET, "/projects", Value::Null).await;
    assert_eq!(mine["projects"], json!([]));
    s.refused(&back, Method::GET, &first, Value::Null, 404)
        .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_departure_and_an_invitation_at_once_leave_no_seat() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    let mut departure = s.app_tx(s.ws).await;
    momo_settings::terminate_workspace_membership_in_tx(&mut departure, s.ws, s.member.id)
        .await
        .expect("a departure, not committed yet");
    let members = format!("{project}/members");
    let ((status, answer), ()) = tokio::join!(
        s.call(
            &s.lead,
            Method::POST,
            &members,
            json!({"memberId": s.member.id}),
        ),
        async {
            wait_for_lock_waiters(&s.su, 1).await;
            departure.commit().await.expect("commit the departure");
        }
    );
    assert_eq!(status, 404, "{answer}");
    assert_eq!(s.seat(&project, s.member.id).await, None);
    // The pair: the same add with nobody leaving.
    s.add(&s.lead, &project, s.other.id).await;
}

// ---------------------------------------------------------------------------
// Stages, agents, connections
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn only_a_lead_names_the_reviewer_and_a_departed_one_stays_named() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    let detail = s.add(&s.lead, &project, s.member.id).await;
    let confirm = stage_path(&project, &detail, 4);
    let naming = |who: Value| json!({"handler": {"kind": "person", "memberId": who}});
    assert_eq!(
        stage_at(&detail, 4)["handler"],
        json!({"kind": "person", "memberId": null, "ownerMemberId": null, "tool": null, "available": true})
    );
    s.refused(
        &s.member,
        Method::PATCH,
        &confirm,
        naming(json!(s.member.id)),
        403,
    )
    .await;
    s.refused(
        &s.lead,
        Method::PATCH,
        &confirm,
        naming(json!(s.other.id)),
        400,
    )
    .await;
    s.add(&s.lead, &project, s.agent).await;
    s.refused(
        &s.lead,
        Method::PATCH,
        &confirm,
        naming(json!(s.agent)),
        400,
    )
    .await;
    let named = s
        .ok(&s.lead, Method::PATCH, &confirm, naming(json!(s.member.id)))
        .await;
    assert_eq!(
        stage_at(&named, 4)["handler"]["memberId"],
        json!(s.member.id)
    );
    assert_eq!(stage_at(&named, 4)["handler"]["available"], json!(true));
    // Suspended, then gone: still named, not available, never the assignee instead.
    s.suspend(s.member.id).await;
    let after = s.ok(&s.lead, Method::GET, &project, Value::Null).await;
    assert_eq!(stage_at(&after, 4)["handler"]["available"], json!(false));
    s.ok(
        &s.owner,
        Method::DELETE,
        &format!("/members/{}", s.member.id),
        Value::Null,
    )
    .await;
    let after = s.ok(&s.lead, Method::GET, &project, Value::Null).await;
    assert_eq!(
        stage_at(&after, 4)["handler"]["memberId"],
        json!(s.member.id)
    );
    assert_eq!(stage_at(&after, 4)["handler"]["available"], json!(false));
    let trail: Value = sqlx::query_scalar(
        "SELECT detail FROM audit_log WHERE workspace_id = $1 AND action = 'project.stage_updated'",
    )
    .bind(s.ws)
    .fetch_one(&s.su)
    .await
    .expect("one stage change, one row");
    assert_eq!(trail["handler_from"]["member_id"], Value::Null);
    assert_eq!(trail["handler_to"]["member_id"], json!(s.member.id));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn an_agent_is_usable_only_if_the_lead_can_call_it() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    let members = format!("{project}/members");
    // An agent only its connector owner may call.
    let private = seed_agent(&s.su, s.ws, s.owner.id).await;
    sqlx::query("UPDATE agent SET connector_owner_human_id = $2 WHERE member_id = $1")
        .bind(private)
        .bind(s.owner.id)
        .execute(&s.su)
        .await
        .expect("a private agent");
    let ask = |who: Uuid| json!({"memberId": who});
    let hidden = s
        .raw(&s.lead.jwt, Method::POST, &members, ask(private))
        .await;
    let unknown = s
        .raw(&s.lead.jwt, Method::POST, &members, ask(Uuid::new_v4()))
        .await;
    assert_eq!(hidden.0, 404, "{}", hidden.1);
    assert_eq!(hidden, unknown);
    assert_eq!(s.seat(&project, private).await, None);
    // The pair: the same agent, asked for by the one who can call it.
    let owners = s.project(&s.owner).await;
    s.add(&s.owner, &owners, private).await;

    // The stage may name only an agent that holds a seat here.
    let detail = s.ok(&s.lead, Method::GET, &project, Value::Null).await;
    let build = stage_path(&project, &detail, 2);
    let naming = json!({"handler": {"kind": "agent", "memberId": s.agent}});
    assert_eq!(stage_at(&detail, 2)["handler"]["kind"], json!("any"));
    s.refused(&s.lead, Method::PATCH, &build, naming.clone(), 400)
        .await;
    s.add(&s.lead, &project, s.agent).await;
    let (status, _) = s.call(&s.lead, Method::POST, &members, ask(s.agent)).await;
    assert_eq!(status, 200, "adding twice adds once");
    let named = s.ok(&s.lead, Method::PATCH, &build, naming).await;
    assert_eq!(stage_at(&named, 2)["handler"]["available"], json!(true));
    // Switched off: the stage says it has nobody, and nobody is put there instead.
    s.ok(
        &s.lead,
        Method::DELETE,
        &format!("{members}/{}", s.agent),
        Value::Null,
    )
    .await;
    let off = s.ok(&s.lead, Method::GET, &project, Value::Null).await;
    assert_eq!(
        stage_at(&off, 2)["handler"],
        json!({"kind": "agent", "memberId": s.agent, "ownerMemberId": null, "tool": null, "available": false})
    );
    s.add(&s.lead, &project, s.agent).await;
    // A plain member neither adds nor removes.
    s.add(&s.lead, &project, s.member.id).await;
    s.refused(&s.member, Method::POST, &members, ask(s.other.id), 403)
        .await;
    s.refused(
        &s.member,
        Method::DELETE,
        &format!("{members}/{}", s.agent),
        Value::Null,
        403,
    )
    .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn blocked_connections_stay_blocked_on_the_person() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    let detail = s.add(&s.lead, &project, s.member.id).await;
    s.add(&s.lead, &project, s.agent).await;
    let build = stage_path(&project, &detail, 2);
    let seat = format!("{project}/members/{}", s.member.id);
    let naming = json!({
        "handler": {"kind": "connection", "ownerMemberId": s.member.id, "tool": "claude_code"}
    });
    let named = s.ok(&s.lead, Method::PATCH, &build, naming.clone()).await;
    assert_eq!(stage_at(&named, 2)["handler"]["available"], json!(true));
    s.refused(
        &s.member,
        Method::PATCH,
        &seat,
        json!({"connectionsBlocked": true}),
        403,
    )
    .await;
    s.refused(
        &s.lead,
        Method::PATCH,
        &format!("{project}/members/{}", s.agent),
        json!({"connectionsBlocked": true}),
        400,
    )
    .await;
    let blocked = s
        .ok(
            &s.lead,
            Method::PATCH,
            &seat,
            json!({"connectionsBlocked": true}),
        )
        .await;
    assert_eq!(stage_at(&blocked, 2)["handler"]["available"], json!(false));
    s.refused(
        &s.lead,
        Method::PATCH,
        &stage_path(&project, &detail, 3),
        naming.clone(),
        400,
    )
    .await;
    // Out and in again: still blocked, until a lead opens it.
    s.ok(&s.member, Method::DELETE, &seat, Value::Null).await;
    let back = s.add(&s.lead, &project, s.member.id).await;
    let row = back["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["memberId"] == json!(s.member.id))
        .expect("back")
        .clone();
    assert_eq!(row["connectionsBlocked"], json!(true));
    let open = s
        .ok(
            &s.lead,
            Method::PATCH,
            &seat,
            json!({"connectionsBlocked": false}),
        )
        .await;
    assert_eq!(stage_at(&open, 2)["handler"]["available"], json!(true));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn stages_and_milestones_are_named_and_ordered() {
    let s = Stage::new().await;
    let names = |detail: &Value, list: &str| -> Vec<String> {
        detail[list]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["name"].as_str().unwrap().to_string())
            .collect()
    };
    let made = s
        .ok(
            &s.lead,
            Method::POST,
            "/projects",
            json!({"name": "봄 소식지", "goal": "한 달에 한 번", "template": "writing"}),
        )
        .await;
    assert_eq!(
        names(&made, "stages"),
        ["고르기", "쓰기", "다듬기", "확인", "보내기"]
    );
    assert_eq!(made["project"]["myRole"], json!("lead"));
    assert_eq!(made["project"]["maxActiveSteps"], json!(10));
    let project = format!("/projects/{}", made["project"]["id"].as_str().unwrap());
    let renamed = s
        .ok(
            &s.lead,
            Method::PATCH,
            &stage_path(&project, &made, 2),
            json!({"name": "초안", "onDone": "ask"}),
        )
        .await;
    assert_eq!(
        names(&renamed, "stages"),
        ["고르기", "초안", "다듬기", "확인", "보내기"]
    );
    assert_eq!(stage_at(&renamed, 2)["onDone"], json!("ask"));
    assert_eq!(stage_at(&renamed, 2)["handler"]["kind"], json!("any"));

    let milestones = format!("{project}/milestones");
    let mut detail = Value::Null;
    for name in ["하나", "둘", "셋"] {
        detail = s
            .ok(&s.lead, Method::POST, &milestones, json!({"name": name}))
            .await;
    }
    let at = |detail: &Value, i: usize| {
        format!(
            "{milestones}/{}",
            detail["milestones"][i]["id"].as_str().unwrap()
        )
    };
    let last = at(&detail, 2);
    detail = s
        .ok(
            &s.lead,
            Method::PATCH,
            &last,
            json!({"position": 1, "dueDate": "2027-01-15"}),
        )
        .await;
    assert_eq!(names(&detail, "milestones"), ["셋", "하나", "둘"]);
    assert_eq!(detail["milestones"][0]["dueDate"], json!("2027-01-15"));
    detail = s
        .ok(
            &s.lead,
            Method::PATCH,
            &last,
            json!({"position": 2, "dueDate": null, "name": "세 번째"}),
        )
        .await;
    assert_eq!(names(&detail, "milestones"), ["하나", "세 번째", "둘"]);
    assert_eq!(detail["milestones"][1]["dueDate"], Value::Null);
    s.refused(&s.lead, Method::PATCH, &last, json!({"position": 4}), 400)
        .await;

    s.refused(
        &s.lead,
        Method::PATCH,
        &project,
        json!({"maxActiveSteps": 11}),
        400,
    )
    .await;
    s.ok(
        &s.lead,
        Method::PATCH,
        &project,
        json!({"maxActiveSteps": 5, "paused": true}),
    )
    .await;
    // Archived: read only, and in the other list.
    s.ok(
        &s.lead,
        Method::PATCH,
        &project,
        json!({"state": "archived"}),
    )
    .await;
    for (method, path, body) in [
        (Method::PATCH, project.clone(), json!({"name": "x"})),
        (
            Method::POST,
            format!("{project}/members"),
            json!({"memberId": s.other.id}),
        ),
        (
            Method::PATCH,
            stage_path(&project, &made, 1),
            json!({"name": "x"}),
        ),
        (Method::POST, milestones.clone(), json!({"name": "x"})),
    ] {
        s.refused(&s.lead, method, &path, body, 409).await;
    }
    s.ok(&s.lead, Method::GET, &project, Value::Null).await;
    let open = s.project(&s.lead).await;
    let listed = |state: &'static str| {
        let s = &s;
        async move {
            let page = s
                .ok(
                    &s.lead,
                    Method::GET,
                    &format!("/projects?state={state}"),
                    Value::Null,
                )
                .await;
            page["projects"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| format!("/projects/{}", p["id"].as_str().unwrap()))
                .collect::<Vec<_>>()
        }
    };
    assert_eq!(listed("active").await, std::slice::from_ref(&open));
    assert_eq!(listed("archived").await, [project]);
    // Paging: one at a time, newest first, then the end.
    let older = open;
    let newer = s.project(&s.lead).await;
    let first = s
        .ok(&s.lead, Method::GET, "/projects?limit=1", Value::Null)
        .await;
    assert_eq!(first["projects"][0]["id"], json!(id_of(&newer)));
    let cursor = first["nextCursor"].as_str().expect("a second page");
    let second = s
        .ok(
            &s.lead,
            Method::GET,
            &format!("/projects?limit=1&cursor={cursor}"),
            Value::Null,
        )
        .await;
    assert_eq!(second["projects"][0]["id"], json!(id_of(&older)));
    assert_eq!(second["nextCursor"], Value::Null);

    let details: Vec<String> = sqlx::query_scalar(
        "SELECT detail::text FROM audit_log WHERE workspace_id = $1 AND action LIKE 'project.%'",
    )
    .bind(s.ws)
    .fetch_all(&s.su)
    .await
    .expect("audit");
    assert!(details.len() >= 8, "every change leaves a row: {details:?}");
    for name in ["소식지", "한 달", "초안", "하나", "세 번째", "결제"] {
        assert!(
            !details.iter().any(|d| d.contains(name)),
            "{name} in {details:?}"
        );
    }
}

// ---- 「들어감」 (#8202, ADR-0236 증보 #work-arrivals 가3 · 가7) --------------------------------------

impl Stage {
    /// The projects `who` was put in and has not opened, by their app's inbox.
    async fn joined(&self, who: &Person) -> Vec<Value> {
        let page = self.ok(who, Method::GET, "/inbox", Value::Null).await;
        let rows = page["workArrivalsPending"].as_array();
        rows.cloned().unwrap_or_default()
    }

    async fn open(&self, who: &str, project: Uuid) -> (u16, String) {
        let path = format!("/inbox/{project}/read");
        self.raw(who, Method::PUT, &path, Value::Null).await
    }

    /// The whole seat, and how much this workspace has written about anything.
    async fn kept(&self, project: &str, member: Uuid) -> (Value, i64, i64) {
        sqlx::query_as(
            "SELECT to_jsonb(s), (SELECT count(*) FROM audit_log WHERE workspace_id = $1), \
                    (SELECT count(*) FROM outbox WHERE workspace_id = $1) \
               FROM project_member s WHERE s.workspace_id = $1 AND s.project_id = $2 AND s.member_id = $3",
        )
        .bind(self.ws)
        .bind(id_of(project))
        .bind(member)
        .fetch_one(&self.su)
        .await
        .expect("a seat")
    }

    async fn unseen(&self, project: &str, member: Uuid) -> bool {
        self.kept(project, member).await.0["entry_unseen"] == true
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn being_put_in_a_project_is_told_until_it_is_opened() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    assert!(s.joined(&s.lead).await.is_empty(), "I made it");
    s.add(&s.lead, &project, s.member.id).await;
    s.add(&s.lead, &project, s.agent).await;
    assert!(!s.unseen(&project, s.agent).await, "an agent opens nothing");
    let row = [json!({"kind": "joined", "projectId": id_of(&project),
                      "projectName": "결제 새로 짓기", "byMemberId": s.lead.id})];
    assert_eq!(s.joined(&s.member).await, row, "these keys only: no time");
    // Every screen with a list of projects reads them all, so reading one is not opening it.
    s.ok(&s.member, Method::GET, &project, Value::Null).await;
    assert_eq!(s.joined(&s.member).await, row);

    let mut before = s.kept(&project, s.member.id).await;
    assert_eq!(before.0["entry_unseen"], true);
    for _ in 0..2 {
        let (status, answer) = s.open(&s.member.jwt, id_of(&project)).await;
        assert_eq!(status, 200, "{answer}");
        let answer: Value = serde_json::from_str(&answer).expect("json");
        assert_eq!(answer["id"], json!(id_of(&project)));
        assert!(
            answer["readAt"].is_string(),
            "the app asks for it: {answer}"
        );
        assert_eq!(answer["unreadCount"], 0);
        assert!(s.joined(&s.member).await.is_empty());
    }
    before.0["entry_unseen"] = json!(false);
    let after = s.kept(&project, s.member.id).await;
    assert_eq!(after, before, "one switch: no time, no audit row, no frame");
    s.set_role(&s.lead, &project, s.member.id, "lead").await;
    assert!(s.joined(&s.member).await.is_empty(), "made a lead");

    let seat = |project: &str, member: Uuid| format!("{project}/members/{member}");
    let mine = seat(&project, s.member.id);
    s.ok(&s.lead, Method::DELETE, &mine, Value::Null).await;
    s.add(&s.lead, &project, s.member.id).await;
    assert_eq!(s.joined(&s.member).await, row, "put in once more");

    // An admin who steps into a project everybody left was not put in it, even if they once were.
    let maker = s.member_again().await;
    let left = s.project(&maker).await;
    s.add(&maker, &left, s.owner.id).await;
    let owners = seat(&left, s.owner.id);
    s.ok(&maker, Method::DELETE, &owners, Value::Null).await;
    assert!(s.unseen(&left, s.owner.id).await, "what the old seat kept");
    s.add(&maker, &left, s.other.id).await;
    let leaves = async |who: Uuid| {
        let path = format!("/members/{who}");
        s.ok(&s.owner, Method::DELETE, &path, Value::Null).await;
    };
    let in_charge = async |who: Uuid| {
        let path = format!("{left}/lead");
        s.ok(&s.owner, Method::POST, &path, json!({"memberId": who}))
            .await;
    };
    leaves(maker.id).await;
    in_charge(s.other.id).await;
    assert_eq!(s.joined(&s.other).await.len(), 1, "still not opened");
    leaves(s.other.id).await;
    in_charge(s.owner.id).await;
    assert!(s.joined(&s.owner).await.is_empty());
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn only_the_one_put_in_opens_it() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    for member in [s.member.id, s.other.id] {
        s.add(&s.lead, &project, member).await;
    }
    let id = id_of(&project);
    let unknown = s.open(&s.member.jwt, Uuid::new_v4()).await;
    assert_eq!(unknown.0, 404);
    let connection = developer_token(&s, s.member.id).await;
    let agent = agent_bearer(&s).await;
    for (who, why) in [
        (&connection, "the same person's connection"),
        (&s.owner.jwt, "an admin without a seat"),
    ] {
        assert_eq!(s.open(who, id).await, unknown, "{why}");
    }
    assert_eq!(
        s.open(&agent, id).await,
        s.open(&agent, Uuid::new_v4()).await
    );
    // The switch off, and the handler with no door in front: a credential of theirs nobody thought about.
    let off = serve(state(s.app.clone())).await;
    let door_less = axum::Router::new()
        .route(
            "/{ws}/inbox/{item}/read",
            axum::routing::put(momo_server::routes::inbox::read_item),
        )
        .layer(axum::Extension(momo_auth::Principal {
            kind: momo_auth::PrincipalKind::Human,
            member_id: s.member.id,
            workspace_id: s.ws,
            token_id: None,
            scopes: Vec::new(),
        }))
        .with_state(state(s.app.clone()).with_projects_enabled(true));
    let door_less = serve_router(door_less).await;
    for base in [format!("{off}/v1/workspaces"), door_less] {
        let path = format!("{base}/{}/inbox/{id}/read", s.ws);
        let answer = s.http.put(&path).bearer_auth(&s.member.jwt).send().await;
        let answer = answer.expect("http call");
        let answer = (answer.status().as_u16(), answer.text().await.expect("body"));
        assert_eq!(answer, unknown, "{path}");
    }
    let page = s.http.get(format!("{off}/v1/workspaces/{}/inbox", s.ws));
    let page = page.bearer_auth(&s.member.jwt).send().await;
    let page: Value = page.expect("http call").json().await.expect("json");
    assert!(page["items"].is_array(), "{page}");
    assert!(
        page.get("workArrivalsPending").is_none(),
        "switched off, the row it still keeps is not told: {page}"
    );

    let second = s.project(&s.lead).await;
    s.add(&s.lead, &second, s.other.id).await;
    assert_eq!(s.joined(&s.other).await.len(), 2);
    assert_eq!(s.open(&s.other.jwt, id).await.0, 200, "their own only");
    assert!(!s.unseen(&project, s.other.id).await);
    let left = s.joined(&s.other).await;
    assert_eq!(left.len(), 1, "one project at a time");
    assert_eq!(left[0]["projectId"], json!(id_of(&second)));
    assert!(s.unseen(&project, s.member.id).await);
    assert_eq!(s.joined(&s.member).await.len(), 1);

    let archive = json!({"state": "archived"});
    s.ok(&s.lead, Method::PATCH, &project, archive).await;
    assert!(s.joined(&s.member).await.is_empty());
    assert_eq!(s.open(&s.member.jwt, id).await, unknown, "read only now");
    assert!(s.unseen(&project, s.member.id).await);
}

/// The handlers' own second layer: no middleware, no database.
mod session_gate {
    use super::*;
    use axum::routing::{get, patch, post};
    use axum::{Extension, Router};
    use momo_auth::{Principal, PrincipalKind};
    use momo_server::auth::FullPersonSession;
    use momo_server::routes::{project_panes as panes, projects};

    async fn mounted(kind: PrincipalKind, marker: bool, ws: Uuid) -> String {
        let pool = PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(250))
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .expect("a lazy pool never dials");
        let mut app = Router::new()
            .route(
                "/{ws}/projects/{project}/news-channel",
                axum::routing::put(projects::set_news_channel),
            )
            .route(
                "/{ws}/projects/{project}/lookup",
                post(momo_server::routes::project_news::lookup),
            )
            .route("/{ws}/projects", post(projects::create).get(projects::list))
            .route("/{ws}/projects/leaderless", get(projects::list_leaderless))
            .route(
                "/{ws}/projects/{project}",
                patch(projects::update).get(projects::get_one),
            )
            .route(
                "/{ws}/projects/{project}/lead",
                post(projects::restore_lead),
            )
            .route(
                "/{ws}/projects/{project}/members",
                post(projects::add_member),
            )
            .route(
                "/{ws}/projects/{project}/members/{member}",
                patch(projects::update_member).delete(projects::remove_member),
            )
            .route(
                "/{ws}/projects/{project}/stages/{stage}",
                patch(projects::update_stage),
            )
            .route(
                "/{ws}/projects/{project}/milestones",
                post(projects::create_milestone),
            )
            .route(
                "/{ws}/projects/{project}/milestones/{milestone}",
                patch(projects::update_milestone),
            )
            .route("/{ws}/panes", get(panes::list))
            .route("/{ws}/projects/{project}/panes", get(panes::project_list))
            .route("/{ws}/panes/{pane}/stop", post(panes::stop))
            .route(
                "/{ws}/project-groups",
                get(panes::groups).post(panes::create_group),
            )
            .route("/{ws}/project-groups/{group}", patch(panes::update_group))
            .layer(Extension(Principal {
                kind,
                member_id: Uuid::from_u128(3),
                workspace_id: ws,
                token_id: None,
                scopes: vec!["messages:write".to_string()],
            }));
        if marker {
            app = app.layer(Extension(FullPersonSession));
        }
        let app = app.with_state(
            state(pool)
                .with_projects_enabled(true)
                .with_project_panes_enabled(true),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind an ephemeral port");
        let address = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{address}/{ws}")
    }

    #[tokio::test]
    async fn every_handler_refuses_anything_but_a_full_person_session() {
        let http = reqwest::Client::new();
        let (ws, id) = (Uuid::from_u128(1), Uuid::from_u128(2));
        for (kind, marker, want) in [
            (PrincipalKind::Human, false, 403),
            (PrincipalKind::Agent, true, 403),
            (PrincipalKind::WorkHost, true, 403),
            (PrincipalKind::Human, true, 500),
        ] {
            let workspace = mounted(kind, marker, ws).await;
            let base = format!("{workspace}/projects");
            for (method, path, body) in [
                (
                    Method::POST,
                    String::new(),
                    json!({"name": "x", "template": "writing"}),
                ),
                (Method::GET, String::new(), Value::Null),
                (Method::GET, "/leaderless".into(), Value::Null),
                (Method::GET, format!("/{id}"), Value::Null),
                (Method::PATCH, format!("/{id}"), json!({"name": "x"})),
                (
                    Method::PUT,
                    format!("/{id}/news-channel"),
                    json!({"channelId":null}),
                ),
                (
                    Method::POST,
                    format!("/{id}/lookup"),
                    json!({"messageIds":[id]}),
                ),
                (Method::POST, format!("/{id}/lead"), json!({"memberId": id})),
                (
                    Method::POST,
                    format!("/{id}/members"),
                    json!({"memberId": id}),
                ),
                (
                    Method::PATCH,
                    format!("/{id}/members/{id}"),
                    json!({"role": "lead"}),
                ),
                (Method::DELETE, format!("/{id}/members/{id}"), Value::Null),
                (
                    Method::PATCH,
                    format!("/{id}/stages/{id}"),
                    json!({"name": "x"}),
                ),
                (
                    Method::POST,
                    format!("/{id}/milestones"),
                    json!({"name": "x"}),
                ),
                (
                    Method::PATCH,
                    format!("/{id}/milestones/{id}"),
                    json!({"name": "x"}),
                ),
            ]
            .into_iter()
            .map(|(method, path, body)| (method, format!("{base}{path}"), body))
            .chain([
                (Method::GET, format!("{workspace}/panes"), Value::Null),
                (Method::GET, format!("{base}/{id}/panes"), Value::Null),
                (
                    Method::POST,
                    format!("{workspace}/panes/{id}/stop"),
                    json!({"clientRequestId":id,"generation":id}),
                ),
                (
                    Method::GET,
                    format!("{workspace}/project-groups"),
                    Value::Null,
                ),
                (
                    Method::POST,
                    format!("{workspace}/project-groups"),
                    json!({"clientRequestId":id,"name":"x"}),
                ),
                (
                    Method::PATCH,
                    format!("{workspace}/project-groups/{id}"),
                    json!({"clientRequestId":id,"collapsed":true}),
                ),
            ]) {
                let mut request = http.request(method.clone(), &path);
                if !body.is_null() {
                    request = request.json(&body);
                }
                let status = request.send().await.expect("request").status();
                assert_eq!(status, want, "{kind:?} marker={marker} {method} {path}");
            }
        }
    }
}

// ADR-0236 §1. Seed only the room. All changes to the link go through the app.
impl Stage {
    pub(super) async fn news_room(&self, kind: &str, members: &[Uuid]) -> Uuid {
        let id = Uuid::new_v4();
        let dm = matches!(kind, "dm" | "group");
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by) \
             VALUES ($1,$2,$3::channel_kind,$4,$5,$6)",
        )
        .bind(id)
        .bind(self.ws)
        .bind(if dm { "dm" } else { kind })
        .bind((!dm).then(|| format!("room-{}", &id.simple().to_string()[..10])))
        .bind(dm.then(|| format!("{kind}:{id}")))
        .bind(self.owner.id)
        .execute(&self.su)
        .await
        .unwrap();
        sqlx::query("INSERT INTO channel_seq (workspace_id, channel_id) VALUES ($1,$2)")
            .bind(self.ws)
            .bind(id)
            .execute(&self.su)
            .await
            .unwrap();
        for member in members {
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1,$2,$3)",
            )
            .bind(self.ws)
            .bind(id)
            .bind(member)
            .execute(&self.su)
            .await
            .unwrap();
        }
        id
    }

    pub(super) async fn link(&self, project: &str, id: Option<Uuid>) -> Value {
        self.ok(
            &self.lead,
            Method::PUT,
            &format!("{project}/news-channel"),
            json!({"channelId":id}),
        )
        .await
    }

    pub(super) async fn make_confidential(&self, id: Uuid) {
        sqlx::query("INSERT INTO channel_file_policy (workspace_id, channel_id, is_confidential, export_scope, content_read_ceiling, organize_mode) VALUES ($1,$2,true,'channel_only','none','off')")
            .bind(self.ws).bind(id).execute(&self.su).await.unwrap();
    }

    pub(super) async fn leave_news_room(&self, id: Uuid, who: Uuid) {
        sqlx::query(
            "UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2",
        )
        .bind(id)
        .bind(who)
        .execute(&self.su)
        .await
        .unwrap();
    }

    async fn current_news(&self, project: &str) -> Value {
        self.ok(&self.lead, Method::GET, project, Value::Null).await["newsChannel"].take()
    }

    async fn live_links(&self, project: &str) -> Vec<(Uuid, Uuid, chrono::DateTime<chrono::Utc>)> {
        sqlx::query_as(
            "SELECT channel_id, linked_by_member_id, linked_at FROM project_channel \
                         WHERE workspace_id = $1 AND project_id = $2 AND unlinked_at IS NULL",
        )
        .bind(self.ws)
        .bind(id_of(project))
        .fetch_all(&self.su)
        .await
        .unwrap()
    }
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn only_a_lead_in_the_channel_can_link_it() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    s.add(&s.lead, &project, s.member.id).await;
    let ch = s.news_room("public", &[s.lead.id, s.member.id]).await;
    let path = format!("{project}/news-channel");
    assert_eq!(
        s.current_news(&project).await,
        json!({"linked":false,"stopped":false})
    );
    for (who, status) in [(&s.member, 403), (&s.owner, 404)] {
        s.refused(who, Method::PUT, &path, json!({"channelId":ch}), status)
            .await;
    }
    let answer = s.link(&project, Some(ch)).await;
    assert_eq!(answer["newsChannel"]["channelId"], json!(ch));
    assert_eq!(answer["newsChannel"], s.current_news(&project).await);
    let detail = s.ok(&s.member, Method::GET, &project, Value::Null).await;
    assert!(detail.get("newsChannel").is_none());
    assert_eq!(s.live_links(&project).await[0].1, s.lead.id);
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn a_guest_in_a_public_or_private_channel_does_not_block_linking() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    s.workspace_role(s.other.id, "guest").await;
    for kind in ["public", "private"] {
        let ch = s.news_room(kind, &[s.lead.id, s.other.id]).await;
        let answer = s.link(&project, Some(ch)).await;
        let name: String = sqlx::query_scalar("SELECT name FROM channel WHERE id = $1")
            .bind(ch)
            .fetch_one(&s.su)
            .await
            .unwrap();
        assert_eq!(
            answer,
            json!({"newsChannel":{"linked":true,"stopped":false,"channelId":ch,"name":name,"kind":kind}})
        );
    }
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn ineligible_channels_match_missing_and_keep_the_old_link() {
    let s = Stage::new().await;
    let project = s.project(&s.lead).await;
    let path = format!("{project}/news-channel");
    let old = s.news_room("private", &[s.lead.id]).await;
    s.link(&project, Some(old)).await;
    let before = s.live_links(&project).await;
    let archived = s.news_room("public", &[s.lead.id]).await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(archived)
        .execute(&s.su)
        .await
        .unwrap();
    let confidential = s.news_room("private", &[s.lead.id]).await;
    s.make_confidential(confidential).await;
    let elsewhere = seed_workspace(&s.su).await;
    let foreign: Uuid = sqlx::query_scalar(
        "INSERT INTO channel (workspace_id,kind,name) VALUES ($1,'public','other') RETURNING id",
    )
    .bind(elsewhere)
    .fetch_one(&s.su)
    .await
    .unwrap();
    for id in [
        Uuid::new_v4(),
        foreign,
        archived,
        confidential,
        s.news_room("public", &[]).await,
        s.news_room("dm", &[s.lead.id, s.member.id]).await,
        s.news_room("group", &[s.lead.id, s.member.id, s.other.id])
            .await,
    ] {
        let response = s
            .call(&s.lead, Method::PUT, &path, json!({"channelId":id}))
            .await;
        assert_eq!(
            response,
            (404, json!({"error":{"message":"channel not found"}}))
        );
        assert_eq!(s.live_links(&project).await, before);
    }
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn a_lead_can_unlink_an_unseen_channel_without_its_id() {
    let s = Stage::new().await;
    let p = s.project(&s.lead).await;
    let ch = s.news_room("private", &[s.lead.id]).await;
    s.link(&p, Some(ch)).await;
    s.leave_news_room(ch, s.lead.id).await;
    assert_eq!(
        s.current_news(&p).await,
        json!({"linked":true,"stopped":true})
    );
    assert_eq!(
        s.link(&p, None).await,
        json!({"newsChannel":{"linked":false,"stopped":false}})
    );
    assert!(s.live_links(&p).await.is_empty());
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn concurrent_replacements_leave_one_link_and_relink_advances_time() {
    let s = Stage::new().await;
    let p = s.project(&s.lead).await;
    let a = s.news_room("public", &[s.lead.id, s.member.id]).await;
    let b = s.news_room("private", &[s.lead.id]).await;
    let c = s.news_room("public", &[s.lead.id]).await;
    s.link(&p, Some(a)).await;
    s.add(&s.lead, &p, s.member.id).await;
    assert_eq!(s.set_role(&s.lead, &p, s.member.id, "lead").await, 200);
    let before = s.live_links(&p).await;
    let path = format!("{p}/news-channel");
    let audit = s.count("audit_log").await;
    let saved = s
        .ok(&s.member, Method::PUT, &path, json!({"channelId":a}))
        .await;
    assert_eq!(saved["newsChannel"]["stopped"], false);
    assert_eq!(s.live_links(&p).await, before);
    assert_eq!(s.count("audit_log").await, audit);

    s.leave_news_room(a, s.lead.id).await;
    let stopped = s.ok(&s.member, Method::GET, &p, Value::Null).await;
    assert_eq!(stopped["newsChannel"]["channelId"], json!(a));
    assert_eq!(stopped["newsChannel"]["stopped"], true);
    let resumed = s
        .ok(&s.member, Method::PUT, &path, json!({"channelId":a}))
        .await;
    assert_eq!(resumed, saved);
    assert_eq!(s.live_links(&p).await, vec![(a, s.member.id, before[0].2)]);
    assert_eq!(s.count("audit_log").await, audit + 1);
    // The first lead cannot see this channel, but the link is working.
    assert_eq!(
        s.current_news(&p).await,
        json!({"linked":true,"stopped":false})
    );
    tokio::join!(s.link(&p, Some(b)), s.link(&p, Some(c)));
    let current = s.live_links(&p).await;
    assert_eq!(current.len(), 1);
    assert!([b, c].contains(&current[0].0));
    s.ok(&s.member, Method::PUT, &path, json!({"channelId":a}))
        .await;
    assert!(s.live_links(&p).await[0].2 > before[0].2);
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn only_explicit_null_clears_the_link() {
    let s = Stage::new().await;
    let p = s.project(&s.lead).await;
    let ch = s.news_room("public", &[s.lead.id]).await;
    s.link(&p, Some(ch)).await;
    let before = s.count("audit_log").await;
    for bad in [
        json!({}),
        json!({"channelId":"bad"}),
        json!({"channelId":null,"other":1}),
    ] {
        s.refused(&s.lead, Method::PUT, &format!("{p}/news-channel"), bad, 400)
            .await;
    }
    assert_eq!(s.live_links(&p).await[0].0, ch);
    for _ in 0..2 {
        assert_eq!(
            s.link(&p, None).await,
            json!({"newsChannel":{"linked":false,"stopped":false}})
        );
    }
    assert_eq!(s.count("audit_log").await, before + 1);
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn archived_project_rejects_channel_changes() {
    let s = Stage::new().await;
    let p = s.project(&s.lead).await;
    let ch = s.news_room("public", &[s.lead.id]).await;
    s.link(&p, Some(ch)).await;
    s.ok(&s.lead, Method::PATCH, &p, json!({"state":"archived"}))
        .await;
    let before = s.count("audit_log").await;
    for id in [None, Some(ch)] {
        let (status, body) = s
            .call(
                &s.lead,
                Method::PUT,
                &format!("{p}/news-channel"),
                json!({"channelId":id}),
            )
            .await;
        assert_eq!(status, 409);
        assert_eq!(body["error"]["code"], "project_archived");
    }
    assert_eq!(s.live_links(&p).await[0].0, ch);
    assert_eq!(s.count("audit_log").await, before);
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn database_allows_only_one_live_news_channel_per_project() {
    let s = Stage::new().await;
    let p = s.project(&s.lead).await;
    let a = s.news_room("public", &[s.lead.id]).await;
    let b = s.news_room("private", &[s.lead.id]).await;
    s.link(&p, Some(a)).await;
    let mut tx = s.app_tx(s.ws).await;
    let err = sqlx::query(
        "INSERT INTO project_channel (workspace_id, project_id, channel_id, linked_by_member_id)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(s.ws)
    .bind(id_of(&p))
    .bind(b)
    .bind(s.lead.id)
    .execute(&mut *tx)
    .await
    .expect_err("a second active link must fail");
    assert_eq!(
        err.as_database_error().unwrap().constraint(),
        Some("project_channel_live_uk")
    );
    tx.rollback().await.unwrap();
    s.link(&p, Some(b)).await;
    assert_eq!(s.live_links(&p).await[0].0, b);
}
#[path = "projects/panes.rs"]
mod project_panes;
