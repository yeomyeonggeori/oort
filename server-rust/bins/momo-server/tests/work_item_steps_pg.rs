//! #8191 (ADR-0236 WV-3a) — how a project's work item goes through its stages, on the real router against a
//! `momo_app` (NOBYPASSRLS) pool.
//!
//! No route holds an agent stage yet (WV-3b), so [`Stage::hold`] writes the hold past the routes and
//! [`Stage::hand_on`] ends it with the function the hand-over will call.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `only_the_reviewer_in_the_app_confirms` | not the lead, a workspace owner, the same person's connection or an agent; a late press is 409; no approval is filled; a connection closes a channel's item and not this one | the reviewer check or the step id in `confirm_in_tx` |
//! | `a_reviewer_is_named_by_a_lead_only` | a member is 403 on the item and through the assignee; the waiting step is returned and only the new person passes the new one; the other person stage is untouched | the lead checks in `choose_in_tx` and `set_assignee` · `reopen_if_reviewer_changed_in_tx` |
//! | `changing_the_flow_returns_what_waits_and_halts` | taking a stage out, giving it to an agent and moving it: returned, stopped, not done, only a lead goes on | `halt_items_on_stage_in_tx` · the `flow` arm of `move_in_tx` |
//! | `a_skip_never_passes_a_person_stage` | a skip written for an agent stage does not skip the person's stage it became | `place` |
//! | `moving_past_a_confirmation_is_the_reviewers` | forward past it is a skip and the reviewer's alone; going back asks again; a finished item opens again, a cancelled one does not | the `passes` loop · the kept confirmations in `stand_in_tx` |
//! | `asking_first_waits_for_the_assignee` | 「다음으로」 is the assignee's in the app; the last one closes it in their name | `next` · the `asks` arm of `go_on_in_tx` |
//! | `who_closed_it_and_when_a_tool_worked` | an agent's report closes it in nobody's name; its times are its owner's alone | `EndedBy::closer` · `shows_closed_at` · `own` in `step_dto` |
//! | `every_end_kills_the_token` | cancelling, moving, a new assignee and a new taker | `token_hash = NULL` · `release_in_tx` |
//! | `the_database_keeps_the_steps` | an ended step changes once and is not deleted; a person's stage ends in the app by its reviewer; nothing opens or finishes past it | the guards of migration 323 |
//! | `words_are_taken_out_once_by_those_who_may` | writer, assignee, lead; nobody else; no words in the audit; the confirmation stays | `redact_in_tx` |
//! | `needs_never_make_a_circle_even_at_once` | circle, limit, other projects; only `done` lets it start | `work_item_need_guard` · `blocked` |
//! | `a_proposal_blocks_nobody_until_accepted` | accepting together or not at all; the assignee takes what others gave or rewrote; words changed since they were read are a 409 | `work_item_accept_check` · `rewrites` |
//! | `my_turn_is_counted_for_me_in_the_app_only` | in the inbox of the reviewer's app session; a connection's inbox keeps its bytes | `with_work` in `list` |
//! | `a_confirmation_put_in_front_opens_first` | an item already past it does not finish without it | `first_unconfirmed` |
//! | `a_confirmation_does_not_outlive_the_place_it_guarded` | after the order changes, or a person's stage was an agent's for a while: a confirmation given and one that waits both stop counting, on open and finished items; two other stages changing places do no harm | the `place_rev` join in `load_standing_in_tx` · `changes` in `update_stage_in_tx` |
//! | `the_database_binds_a_confirmation_to_its_place` | the same with the server's part left out | `project_stage_order_changed` · `project_stage_place_rev` · `stage_place_rev` in the guards |
//! | `an_archived_project_still_lets_words_be_taken_out` | redaction alone, by the same people | `item_for_redaction_in_tx` |
//! | `a_flow_change_and_a_confirmation_at_once` | one of the two wins; never both | the project lock of `locked_project_in_tx` |
//! | `the_three_tables_are_rls_forced_and_nobody_deletes` | RLS and the closed privileges | the RLS and lockdown blocks of 323 |
//! | `every_handler_refuses_anything_but_a_full_person_session` | without the router's door too | `enter` |
//! | `my_work_is_mine_and_what_i_confirm` (#8202) | `view=mine_or_confirm`: both in one read, each once, the rows of the inbox's 「내 확인 차례」; stage name, holder, titles of what it waits for, whose turn; `mine` as it was | `confirms_now` · `load_now_in_tx` |
//! | `my_work_tells_nothing_of_what_i_cannot_see` (#8202) | no seat, left, a guest, archived, the switch off: no row; a title of a project I am not in is not told, nor its number; not for a connection or an agent | `visible_item_sql` in `load_now_in_tx` · `PROJECT_OPEN` |
//! | `my_work_costs_no_query_per_item` (#8202) | twenty items take as many statements as one, two more than `mine` | any read of `load_now_in_tx` once per item |
//!
//! What came to me (#8202, ADR-0236 증보 `#work-arrivals`; the numbers are the rows of its 가10, and the reverts are in
//! `routes/inbox.rs`). 5-2, 6 and a tool's return are in `work_item_take_pg`, 9 and the opening of 10 in `projects_pg`.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `what_someone_gives_me_stands_until_i_accept_it` (1 · 2) | to its assignee alone, by whom, without a time; words changed since they were read are a 409 and it stays; accepted, cancelled or still a proposal, it is not there | `w.state` · `w.accepted_at` |
//! | `naming_the_same_assignee_again_gives_nothing` (3) | naming myself again accepts nothing; what I took on myself is not told, nor when someone names me again | the `from` condition of `LAST_GIVEN` · `by_id` in `assigned` |
//! | `new_words_from_someone_else_are_mine_to_accept_again` (4) | a title or a description of someone else's; not a date, a priority or words of mine; a description is not accepted from the row | the `actor_member_id` or `changed` condition of `LAST_GIVEN` · the filter of `text_version` |
//! | `a_return_stands_with_its_reason_until_it_moves_on` (5 · 7) | 「수정 요청」 and the reviewer's own move back; reading the item ends nothing, moving on does; a reason taken out is nowhere in the answer | `to_accept` around `has_description` |
//! | `what_i_or_the_server_sent_back_is_not_told` (5) | my own return, and what a new assignee or reviewer sends back | `b.by_id <> $2` |
//! | `sent_back_and_rewritten_is_one_row` (5-1) | the return and its reason, with the words to accept; accepting leaves the row | `given_at IS NULL` |
//! | `a_new_assignee_accepts_it_before_they_see_why_it_came_back` (5-3) | given after the return: accept first, the reason after; who took it on themselves sees the reason at once, and still after someone else rewrites it | the comparison with `given_at` · its `CASE` in `LAST_GIVEN` |
//! | `a_reason_outlives_a_change_of_the_flow` (5-4) | nothing while it is stopped, the same reason when it goes on; a return of the server's alone is none | `reason_code` in `STEP_BEFORE` |
//! | `going_on_is_not_a_return` (5-5) | confirmed, moved by a lead, opened again, waiting for 「다음으로」, or behind a confirmation put in front | `outcome` in `came_back` · `step_actor` in `STEP_BEFORE` |
//! | `my_turn_comes_first_and_a_stopped_item_still_stands` (8) | an item to confirm stands there alone; one with no open step is still to be accepted | `IS NOT TRUE` over `MY_TURN`, gone or written as `NOT` |
//! | `what_came_is_told_to_me_in_the_app_alone` (10 · 11) | a connection of any scope and an agent get the same bytes as before it came; a guest, a suspended or departed member and an outside admin get none, an archived project tells none | `with_work` · the `archived_at` conditions · `visible_project_sql` |
//! | `the_projects_come_last_and_no_other_number_counts_them` (12) | after the work, twenty rows, on the first page; `todoCount` and `unreadCount` as before; 「모두 읽음」 leaves them | `part` in the `ORDER BY` · `first_page` |
//!
//! `#[ignore]` — needs a real Postgres (superuser `DATABASE_URL`; the harness applies every
//! migration and `bootstrap_roles.sql`):
//!
//! ```text
//! cargo test -p momo-server --test work_item_steps_pg -- --ignored --test-threads=1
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
use momo_server::routes::work_item_flow::{hand_on_held_step_in_tx, EndedBy, Via, Words};
use momo_server::{build_app, AppState};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "work-item-steps-pg-secret";
const TEST_PASSWORD: &str = "work-item-steps-pg-password";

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
        .bind(format!("steps-{id}"))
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
    developer_token_with(s, owner, &momo_auth::dev_token::DEV_SCOPES).await
}

async fn developer_token_with(s: &Stage, owner: Uuid, scopes: &[&str]) -> String {
    use momo_auth::dev_token::{issue_dev_card_in_tx, DevTool, NewDevCard, FIXED_POLICY};
    let workspace = s.ws;
    let card = NewDevCard {
        label: "projects-doors".to_string(),
        tool: DevTool::Cli,
        scopes: scopes.iter().map(|scope| scope.to_string()).collect(),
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

    /// One transaction, rolled back: every statement but the last goes through, and this is the last one's code.
    async fn sql_code_after(&self, statements: &[String]) -> String {
        let mut tx = self.su.begin().await.expect("begin");
        let (last, before) = statements.split_last().expect("a statement");
        for sql in before {
            sqlx::query(sql).execute(&mut *tx).await.expect(sql);
        }
        let code = match sqlx::query(last).execute(&mut *tx).await {
            Ok(_) => "ok".to_string(),
            Err(error) => error
                .as_database_error()
                .and_then(|e| e.code().map(|c| c.to_string()))
                .unwrap_or_else(|| error.to_string()),
        };
        tx.rollback().await.expect("rollback");
        code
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

    /// The ids of the flow's stages, in order.
    async fn stages(&self, project: &str) -> Vec<String> {
        self.ok(&self.lead, Method::GET, project, Value::Null).await["stages"]
            .as_array()
            .expect("stages")
            .iter()
            .map(|stage| stage["id"].as_str().expect("id").to_string())
            .collect()
    }

    async fn read(&self, who: &Person, item: &str) -> Value {
        self.ok(who, Method::GET, item, Value::Null).await["workItem"].take()
    }

    /// Newest first.
    async fn steps(&self, who: &Person, item: &str) -> Vec<Value> {
        let path = format!("{item}/steps");
        let mut page = self.ok(who, Method::GET, &path, Value::Null).await;
        match page["steps"].take() {
            Value::Array(steps) => steps,
            other => panic!("steps: {other}"),
        }
    }

    async fn item_id(&self, item: &str) -> Uuid {
        let number: i64 = item
            .trim_start_matches("/work-items/")
            .parse()
            .expect("number");
        sqlx::query_scalar("SELECT id FROM work_item WHERE workspace_id = $1 AND number = $2")
            .bind(self.ws)
            .bind(number)
            .fetch_one(&self.su)
            .await
            .expect("item id")
    }

    /// A connection of `owner` takes the open step.
    async fn hold(&self, item: &str, owner: Uuid) {
        let held = sqlx::query(
            "UPDATE work_item_step \
                SET holder_member_id = $3, holder_via = 'connection', \
                    holder_connection_id = gen_random_uuid(), holder_session_name = '밤샘 세션', \
                    token_hash = repeat('a', 64), taken_at = now() \
              WHERE workspace_id = $1 AND work_item_id = $2 AND ended_at IS NULL",
        )
        .bind(self.ws)
        .bind(self.item_id(item).await)
        .bind(owner)
        .execute(&self.su)
        .await
        .expect("hold the open step");
        assert_eq!(held.rows_affected(), 1, "{item} has an open step");
    }

    /// The connection that holds the open step of `item`.
    async fn holding(&self, item: &str) -> Uuid {
        sqlx::query_scalar(
            "SELECT holder_connection_id FROM work_item_step \
              WHERE workspace_id = $1 AND work_item_id = $2 AND ended_at IS NULL",
        )
        .bind(self.ws)
        .bind(self.item_id(item).await)
        .fetch_one(&self.su)
        .await
        .expect("a held step")
    }

    /// ... and hands it on.
    async fn hand_on(&self, item: &str, owner: Uuid) {
        self.hold(item, owner).await;
        let (ws, id) = (self.ws, self.item_id(item).await);
        momo_db::with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                let by = EndedBy {
                    member: owner,
                    via: Via::Connection,
                };
                let words = Words {
                    done: Some("비밀번호를 옮겼어요".into()),
                    left: Some("시험은 아직이에요".into()),
                    ..Words::default()
                };
                hand_on_held_step_in_tx(conn, ws, id, by, words).await
            })
        })
        .await
        .expect("hand on");
    }

    /// An item of `member` that waits for its confirmation (stage 4 of both templates).
    async fn waiting(&self, project: &str) -> String {
        let (item, _) = self.item(&self.member, project, "결제 화면").await;
        for _ in 0..3 {
            self.hand_on(&item, self.member.id).await;
        }
        let now = self.read(&self.member, &item).await;
        assert!(now["flow"]["reviewerMemberId"].is_string(), "{now}");
        item
    }

    async fn confirm(&self, who: &Person, item: &str, decision: &str) -> (u16, Value) {
        let step = self.read(who, item).await["flow"]["stepId"].take();
        let mut body = json!({"stepId": step, "decision": decision});
        if decision == "return" {
            body["reason"] = json!("금액이 달라요");
        }
        let path = format!("{item}/confirm");
        self.call(who, Method::POST, &path, body).await
    }

    /// Where it stands: the 1-based place of its stage, and whether a step is open there.
    async fn stands(&self, project: &str, item: &str) -> (usize, bool) {
        let now = self.read(&self.lead, item).await;
        let stage = now["flow"]["stageId"].as_str().expect("a stage");
        let stages = self.stages(project).await;
        let at = stages.iter().position(|id| id == stage);
        (at.map_or(0, |at| at + 1), now["flow"]["stepId"].is_string())
    }

    async fn token_hashes(&self, item: &str) -> i64 {
        sqlx::query_scalar(
            "SELECT count(token_hash) FROM work_item_step WHERE workspace_id = $1 AND work_item_id = $2",
        )
        .bind(self.ws)
        .bind(self.item_id(item).await)
        .fetch_one(&self.su)
        .await
        .expect("token hashes")
    }
}

fn code(answer: &Value) -> &str {
    answer["error"]["code"].as_str().unwrap_or("")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn only_the_reviewer_in_the_app_confirms() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let item = s.waiting(&project).await;
    let room = s.channel("업무방", &[s.member.id, s.agent]).await;
    let run: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, work_item_id, status) \
         VALUES ($1, $2, $3, $4, 'awaiting_approval') RETURNING id",
    )
    .bind(s.ws)
    .bind(s.agent)
    .bind(room)
    .bind(s.item_id(&item).await)
    .fetch_one(&s.su)
    .await
    .expect("run");
    sqlx::query(
        "INSERT INTO approval (workspace_id, run_id, channel_id, requested_by, action_type) \
         VALUES ($1, $2, $3, $4, 'shell')",
    )
    .bind(s.ws)
    .bind(run)
    .bind(room)
    .bind(s.agent)
    .execute(&s.su)
    .await
    .expect("approval");

    let step = s.read(&s.member, &item).await["flow"]["stepId"].take();
    let path = format!("{item}/confirm");
    let pass = json!({"stepId": step, "decision": "pass"});
    let connection = developer_token(&s, s.member.id).await;
    let agent = agent_bearer(&s).await;
    for (who, want, why) in [
        (&s.lead.jwt, 403, "the lead"),
        (&s.owner.jwt, 404, "a workspace owner without a seat"),
        (&connection, 403, "the reviewer's own connection"),
        (&agent, 403, "an agent"),
    ] {
        let (status, answer) = s.raw(who, Method::POST, &path, pass.clone()).await;
        assert_eq!(status, want, "{why}: {answer}");
    }
    let no_reason = json!({"stepId": step, "decision": "return"});
    s.refused(&s.member, Method::POST, &path, no_reason, 400)
        .await;
    assert_eq!(s.stands(&project, &item).await, (4, true), "still waiting");

    s.ok(&s.member, Method::POST, &path, pass.clone()).await;
    assert_eq!(s.stands(&project, &item).await, (5, true));
    let (status, answer) = s.call(&s.member, Method::POST, &path, pass).await;
    assert_eq!((status, code(&answer)), (409, "work_item_step_closed"));
    let passed = &s.steps(&s.lead, &item).await[1];
    assert_eq!(passed["outcome"], "handed_on");
    assert_eq!(passed["endedByMemberId"], json!(s.member.id));
    assert_eq!(passed["agentReport"], false);
    let approval: String =
        sqlx::query_scalar("SELECT status::text FROM approval WHERE run_id = $1")
            .bind(run)
            .fetch_one(&s.su)
            .await
            .expect("approval");
    assert_eq!(approval, "pending");

    // Closing by hand: nobody finishes a project's item, and a connection still closes a channel's.
    let done = json!({"state": "done"});
    let close = format!("{item}/close");
    let (status, _) = s.raw(&connection, Method::POST, &close, done.clone()).await;
    assert_eq!(status, 404, "a connection does not reach it before WV-2c");
    let (status, answer) = s.call(&s.member, Method::POST, &close, done.clone()).await;
    assert_eq!(
        (status, code(&answer)),
        (409, "work_item_state_from_stages")
    );
    let of_room = json!({"title": "채널 일", "homeChannelId": room});
    let made = s.ok(&s.member, Method::POST, "/work-items", of_room).await;
    assert!(made["workItem"].get("flow").is_none(), "{made}");
    let close = format!("/work-items/{}/close", made["workItem"]["number"]);
    let (status, answer) = s.raw(&connection, Method::POST, &close, done).await;
    assert_eq!(status, 200, "{answer}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_reviewer_is_named_by_a_lead_only() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let person = |id: Uuid| json!({"handler": {"kind": "person", "memberId": id}});
    // A second confirmation, at the end.
    let two = json!({"name": "마지막 확인", "handler": {"kind": "person", "memberId": s.lead.id}});
    s.ok(&s.lead, Method::POST, &format!("{project}/stages"), two)
        .await;
    let item = s.waiting(&project).await;
    let stages = s.stages(&project).await;
    let choose = |at: usize| format!("{item}/stages/{}", stages[at - 1]);

    s.refused(&s.member, Method::PUT, &choose(4), person(s.member.id), 403)
        .await;
    s.refused(&s.lead, Method::PUT, &choose(4), person(s.other.id), 400)
        .await;
    let any = json!({"handler": {"kind": "any"}});
    s.refused(&s.lead, Method::PUT, &choose(4), any.clone(), 400)
        .await;
    s.refused(&s.member, Method::PUT, &choose(5), person(s.member.id), 400)
        .await;
    let to_lead = json!({"memberId": s.lead.id});
    let assignee = format!("{item}/assignee");
    s.refused(&s.member, Method::PUT, &assignee, to_lead.clone(), 403)
        .await;

    let old = s.read(&s.member, &item).await["flow"]["stepId"].take();
    s.ok(&s.lead, Method::PUT, &choose(4), person(s.lead.id))
        .await;
    let steps = s.steps(&s.member, &item).await;
    assert_eq!(steps[1]["outcome"], "returned");
    assert_eq!(steps[1]["reasonCode"], "reviewer_changed");
    assert_eq!(steps[1]["endedByMemberId"], json!(s.lead.id));
    assert_eq!(steps[0]["outcome"], "open");
    assert_eq!(steps[0]["reviewerMemberId"], json!(s.lead.id));
    let late = json!({"stepId": old, "decision": "pass"});
    let (status, answer) = s
        .call(&s.member, Method::POST, &format!("{item}/confirm"), late)
        .await;
    assert_eq!((status, code(&answer)), (409, "work_item_step_closed"));
    assert_eq!(s.confirm(&s.member, &item, "pass").await.0, 403);
    assert_eq!(s.confirm(&s.lead, &item, "pass").await.0, 200);

    // The other person stage still has the reviewer the flow gave it, and an agent stage takes any member's word.
    s.ok(&s.member, Method::PUT, &choose(5), any).await;
    s.hand_on(&item, s.member.id).await;
    let now = s.read(&s.member, &item).await;
    assert_eq!(now["flow"]["reviewerMemberId"], json!(s.lead.id));
    let page = s
        .ok(
            &s.member,
            Method::GET,
            &format!("{item}/steps"),
            Value::Null,
        )
        .await;
    assert_eq!(page["stageChoices"].as_array().map(Vec::len), Some(2));

    // While an item waits for its assignee, naming another assignee is naming the reviewer.
    let item = s.waiting(&project).await;
    let assignee = format!("{item}/assignee");
    s.refused(&s.member, Method::PUT, &assignee, to_lead.clone(), 403)
        .await;
    let answer = s.ok(&s.lead, Method::PUT, &assignee, to_lead).await;
    let flow = &answer["workItem"]["flow"];
    assert_eq!(flow["reviewerMemberId"], json!(s.lead.id));
    assert_eq!(
        s.steps(&s.lead, &item).await[1]["reasonCode"],
        "reviewer_changed"
    );

    // Named in the flow: every item that waits there, but the one with a reviewer of its own.
    let own = s.waiting(&project).await;
    let choice = format!("{own}/stages/{}", stages[3]);
    s.ok(&s.lead, Method::PUT, &choice, person(s.member.id))
        .await;
    let follows = s.waiting(&project).await;
    let stage = format!("{project}/stages/{}", stages[3]);
    s.ok(&s.lead, Method::PATCH, &stage, person(s.lead.id))
        .await;
    let reviewer =
        async |item: &str| s.read(&s.lead, item).await["flow"]["reviewerMemberId"].take();
    assert_eq!(reviewer(&own).await, json!(s.member.id));
    assert_eq!(reviewer(&follows).await, json!(s.lead.id));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn changing_the_flow_returns_what_waits_and_halts() {
    let s = Stage::new().await;
    for (method, body, why) in [
        (Method::DELETE, Value::Null, "taken out"),
        (
            Method::PATCH,
            json!({"handler": {"kind": "any"}}),
            "given to an agent",
        ),
        (Method::PATCH, json!({"position": 1}), "moved"),
    ] {
        let project = s.staffed().await;
        let item = s.waiting(&project).await;
        let (ahead, _) = s.item(&s.member, &project, "아직 앞이에요").await;
        let confirm = format!("{project}/stages/{}", s.stages(&project).await[3]);
        s.refused(&s.member, method.clone(), &confirm, body.clone(), 403)
            .await;
        let impact = s
            .ok(
                &s.member,
                Method::GET,
                &format!("{confirm}/impact"),
                Value::Null,
            )
            .await;
        assert_eq!(
            impact,
            json!({"standing": 1, "waiting": 1, "stops": 1, "ahead": 1})
        );
        s.ok(&s.lead, method.clone(), &confirm, body).await;

        let now = s.read(&s.member, &item).await;
        assert_eq!(now["state"], "open", "{why}");
        assert_eq!(now["flow"]["halt"], "flow", "{why}");
        assert!(now["flow"].get("stepId").is_none(), "{why}: {now}");
        let last = &s.steps(&s.member, &item).await[0];
        assert_eq!(last["outcome"], "returned", "{why}");
        assert_eq!(last["reasonCode"], "flow_changed", "{why}");
        assert_eq!(last["endedByMemberId"], json!(s.lead.id), "{why}");
        assert!(s.stands(&project, &ahead).await.1, "{why}: goes on");

        let first_agent = s.ok(&s.lead, Method::GET, &project, Value::Null).await["stages"]
            .as_array()
            .expect("stages")
            .iter()
            .find(|stage| stage["handler"]["kind"] == "any")
            .expect("an agent stage")["id"]
            .clone();
        let go = json!({"stageId": first_agent});
        let path = format!("{item}/move");
        s.refused(&s.member, Method::POST, &path, go.clone(), 403)
            .await;
        if why == "moved" {
            // The confirmation now stands in front and nobody gave it: the lead cannot step over it.
            s.refused(&s.lead, Method::POST, &path, go, 403).await;
            let to_it = json!({"stageId": s.stages(&project).await[0]});
            s.ok(&s.lead, Method::POST, &path, to_it).await;
            assert_eq!(s.confirm(&s.member, &item, "pass").await.0, 200);
            assert_eq!(s.stands(&project, &item).await, (2, true));
        } else {
            s.ok(&s.lead, Method::POST, &path, go).await;
            assert_eq!(s.stands(&project, &item).await, (1, true), "{why}");
        }
    }
    // An agent's step goes on when its stage only moves, and a flow keeps one stage.
    let project = s.staffed().await;
    let (item, _) = s.item(&s.member, &project, "일").await;
    let first = format!("{project}/stages/{}", s.stages(&project).await[0]);
    s.hold(&item, s.member.id).await;
    s.ok(&s.lead, Method::PATCH, &first, json!({"position": 2}))
        .await;
    assert_eq!(s.token_hashes(&item).await, 1);
    let stages = s.stages(&project).await;
    for stage in &stages[..4] {
        let path = format!("{project}/stages/{stage}");
        s.ok(&s.lead, Method::DELETE, &path, Value::Null).await;
    }
    let last = format!("{project}/stages/{}", stages[4]);
    let (status, answer) = s.call(&s.lead, Method::DELETE, &last, Value::Null).await;
    assert_eq!((status, code(&answer)), (409, "project_last_stage"));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_skip_never_passes_a_person_stage() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let stages = s.stages(&project).await;
    let make = |skip: Value| json!({"title": "짧은 일", "projectId": id_of(&project), "skipStageIds": skip});
    let person = make(json!([stages[3]]));
    s.refused(&s.member, Method::POST, "/work-items", person, 400)
        .await;
    let unknown = make(json!([Uuid::new_v4()]));
    s.refused(&s.member, Method::POST, "/work-items", unknown, 400)
        .await;
    let made = s
        .ok(
            &s.member,
            Method::POST,
            "/work-items",
            make(json!([stages[0], stages[1]])),
        )
        .await;
    let item = format!("/work-items/{}", made["workItem"]["number"]);
    assert_eq!(s.stands(&project, &item).await, (3, true));
    // The second stage becomes a person's: the skip written for an agent's stage does not reach it.
    let second = format!("{project}/stages/{}", stages[1]);
    let to_person = json!({"handler": {"kind": "person", "memberId": s.lead.id}});
    s.ok(&s.lead, Method::PATCH, &second, to_person).await;
    s.hand_on(&item, s.member.id).await;
    assert_eq!(s.stands(&project, &item).await, (2, true));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn moving_past_a_confirmation_is_the_reviewers() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let stages = s.stages(&project).await;
    let (item, _) = s.item(&s.member, &project, "일").await;
    let path = format!("{item}/move");
    let to = |at: usize| json!({"stageId": stages[at - 1]});
    s.ok(&s.lead, Method::POST, &path, to(3)).await;
    s.refused(&s.lead, Method::POST, &path, to(5), 403).await;
    let done = json!({"done": true});
    s.refused(&s.lead, Method::POST, &path, done.clone(), 403)
        .await;
    assert_eq!(s.stands(&project, &item).await, (3, true), "nothing moved");
    s.ok(&s.member, Method::POST, &path, to(5)).await;
    let outcomes: Vec<Value> = s
        .steps(&s.lead, &item)
        .await
        .iter()
        .map(|step| step["outcome"].clone())
        .collect();
    assert_eq!(outcomes, ["open", "skipped", "moved", "moved"]);

    // A reviewer who neither leads nor is assigned confirms, and moves nothing past their own stage.
    s.add(&s.lead, &project, s.other.id).await;
    let theirs = s.waiting(&project).await;
    let choice = format!("{theirs}/stages/{}", stages[3]);
    let named = json!({"handler": {"kind": "person", "memberId": s.other.id}});
    s.ok(&s.lead, Method::PUT, &choice, named).await;
    let move_theirs = format!("{theirs}/move");
    for body in [to(5), done.clone()] {
        s.refused(&s.other, Method::POST, &move_theirs, body, 403)
            .await;
    }
    assert_eq!(s.confirm(&s.other, &theirs, "skip").await.0, 200);
    assert_eq!(s.stands(&project, &theirs).await, (5, true));

    // Back before it, and the confirmation is asked for again.
    s.ok(&s.lead, Method::POST, &path, to(2)).await;
    s.refused(&s.lead, Method::POST, &path, to(5), 403).await;
    s.hand_on(&item, s.member.id).await;
    s.hand_on(&item, s.member.id).await;
    assert_eq!(s.stands(&project, &item).await, (4, true));
    // While it waits, moving it is the reviewer's, and backwards needs a word.
    s.refused(&s.lead, Method::POST, &path, to(1), 403).await;
    s.refused(&s.member, Method::POST, &path, to(1), 400).await;
    assert_eq!(s.confirm(&s.member, &item, "return").await.0, 200);
    assert_eq!(
        s.stands(&project, &item).await,
        (3, true),
        "the nearest one"
    );
    s.hand_on(&item, s.member.id).await;
    assert_eq!(s.confirm(&s.member, &item, "pass").await.0, 200);

    let finished = s.ok(&s.lead, Method::POST, &path, done.clone()).await;
    assert_eq!(finished["workItem"]["state"], "done");
    assert_eq!(finished["workItem"]["closedByMemberId"], json!(s.lead.id));
    s.refused(&s.lead, Method::POST, &path, done, 409).await;
    let again = s.ok(&s.member, Method::POST, &path, to(1)).await;
    assert_eq!(again["workItem"]["state"], "open");
    assert!(again["workItem"].get("closedByMemberId").is_none());
    let cancel = json!({"state": "cancelled"});
    s.ok(&s.member, Method::POST, &format!("{item}/close"), cancel)
        .await;
    s.refused(&s.lead, Method::POST, &path, to(1), 409).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn asking_first_waits_for_the_assignee() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let stages = s.stages(&project).await;
    for at in [0, 4] {
        let path = format!("{project}/stages/{}", stages[at]);
        s.ok(&s.lead, Method::PATCH, &path, json!({"onDone": "ask"}))
            .await;
    }
    let (item, _) = s.item(&s.member, &project, "일").await;
    let next = format!("{item}/next");
    s.refused(&s.member, Method::POST, &next, Value::Null, 409)
        .await;
    s.hand_on(&item, s.member.id).await;
    let now = s.read(&s.member, &item).await;
    assert_eq!(now["flow"]["halt"], "ask");
    assert!(now["flow"].get("stepId").is_none(), "{now}");
    s.refused(&s.lead, Method::POST, &next, Value::Null, 403)
        .await;
    let connection = developer_token(&s, s.member.id).await;
    let (status, _) = s.raw(&connection, Method::POST, &next, Value::Null).await;
    assert_eq!(status, 403, "not through their connection");
    s.ok(&s.member, Method::POST, &next, Value::Null).await;
    assert_eq!(s.stands(&project, &item).await, (2, true));

    s.hand_on(&item, s.member.id).await;
    s.hand_on(&item, s.member.id).await;
    assert_eq!(s.confirm(&s.member, &item, "pass").await.0, 200);
    s.hand_on(&item, s.member.id).await;
    assert_eq!(s.read(&s.member, &item).await["state"], "open");
    let done = s.ok(&s.member, Method::POST, &next, Value::Null).await;
    assert_eq!(done["workItem"]["state"], "done");
    assert_eq!(done["workItem"]["closedByMemberId"], json!(s.member.id));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn who_closed_it_and_when_a_tool_worked() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let item = s.waiting(&project).await;
    assert_eq!(s.confirm(&s.member, &item, "pass").await.0, 200);
    s.hand_on(&item, s.member.id).await;
    let list = "/work-items?group=done";
    for (who, own) in [(&s.member, true), (&s.lead, false)] {
        let listed = s.ok(who, Method::GET, list, Value::Null).await["workItems"][0].take();
        for row in [s.read(who, &item).await, listed] {
            assert_eq!(row["state"], "done", "{row}");
            assert_eq!(row["closedVia"], "flow", "{row}");
            assert!(row.get("closedByMemberId").is_none(), "{row}");
            assert_eq!(row.get("closedAtMs").is_some(), own, "{row}");
        }
        let steps = s.steps(who, &item).await;
        let last = &steps[0];
        assert_eq!(last["agentReport"], true);
        assert_eq!(last["holderMemberId"], json!(s.member.id));
        assert!(last.get("endedByMemberId").is_none(), "{last}");
        assert_eq!(last["note"]["left"], "시험은 아직이에요");
        for key in [
            "openedAtMs",
            "endedAtMs",
            "sessionName",
            "holderConnectionId",
        ] {
            assert_eq!(last.get(key).is_some(), own, "{key}: {last}");
        }
        assert_eq!(steps[1].get("endedAtMs").is_some(), own, "a person's turn");
        assert!(steps[1].get("holderConnectionId").is_none(), "{steps:?}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn every_end_kills_the_token() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let stages = s.stages(&project).await;
    let first = format!("/stages/{}", stages[0]);
    s.add(&s.lead, &project, s.agent).await;
    let taker = json!({"handler": {"kind": "agent", "memberId": s.agent}});
    for (who, method, rest, body, open) in [
        (
            &s.member,
            Method::POST,
            "/close",
            json!({"state": "cancelled"}),
            false,
        ),
        (
            &s.lead,
            Method::POST,
            "/move",
            json!({"stageId": stages[1]}),
            true,
        ),
        (
            &s.member,
            Method::PUT,
            "/assignee",
            json!({"memberId": s.lead.id}),
            true,
        ),
        (&s.member, Method::PUT, first.as_str(), taker.clone(), true),
    ] {
        let (item, _) = s.item(&s.member, &project, "일").await;
        s.hold(&item, s.member.id).await;
        assert_eq!(s.read(&s.lead, &item).await["flow"]["held"], true);
        s.ok(who, method, &format!("{item}{rest}"), body).await;
        assert_eq!(s.token_hashes(&item).await, 0, "{rest}");
        let flow = s.read(&s.lead, &item).await["flow"].take();
        assert_eq!(flow["held"], false, "{rest}");
        assert_eq!(flow.get("stepId").is_some(), open, "{rest}: {flow}");
    }
    // The flow names another taker: the ones without a taker of their own are let go of.
    let (item, _) = s.item(&s.member, &project, "일").await;
    s.hold(&item, s.member.id).await;
    s.ok(&s.lead, Method::PATCH, &format!("{project}{first}"), taker)
        .await;
    assert_eq!(s.token_hashes(&item).await, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_database_keeps_the_steps() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let item = s.waiting(&project).await;
    let id = s.item_id(&item).await;
    let stages = s.stages(&project).await;
    let (member, lead) = (s.member.id, s.lead.id);
    let ended = format!("UPDATE work_item_step SET {{}} WHERE work_item_id = '{id}' AND seq = 1");
    let open = format!("UPDATE work_item_step SET {{}} WHERE work_item_id = '{id}' AND seq = 4");
    let whole = format!("UPDATE work_item SET {{}} WHERE id = '{id}'");
    let set = |template: &str, change: &str| template.replace("{}", change);
    let redact = "note_done = NULL, note_left = NULL, holder_session_name = NULL, \
                  redacted_at = now(), redacted_by_member_id = ";
    let end = "ended_at = now(), ended_by_member_id = ";
    let next = format!(
        "INSERT INTO work_item_step (workspace_id, project_id, work_item_id, seq, stage_id, stage_name, \
                                     stage_position, actor) \
         SELECT workspace_id, project_id, '{id}', 1, id, name, position, actor FROM project_stage \
          WHERE id = '{}'",
        stages[4]
    );
    let ended_by_hand = format!(
        "WITH e AS (UPDATE work_item_step SET {end}'{member}', outcome = 'cancelled', ended_via = 'app' \
                     WHERE work_item_id = '{id}' AND ended_at IS NULL RETURNING 1) \
         SELECT count(*) FROM e"
    );
    for (sql, want, why) in [
        (set(&ended, "outcome = 'returned'"), "23001", "rewriting"),
        (set(&ended, "note_done = '다른 말'"), "23001", "rewording"),
        (
            format!("DELETE FROM work_item_step WHERE work_item_id = '{id}'"),
            "23001",
            "deleting",
        ),
        (
            set(&ended, &format!("{redact}'{lead}'")),
            "ok",
            "taking the words out",
        ),
        (
            set(&open, &format!("{end}'{member}', outcome = 'handed_on', ended_via = 'connection'")),
            "23514",
            "a person's stage through a connection",
        ),
        (
            set(&open, &format!("{end}'{lead}', outcome = 'handed_on', ended_via = 'app'")),
            "23514",
            "someone else's confirmation",
        ),
        (
            set(&open, &format!("{end}'{lead}', outcome = 'skipped', ended_via = 'app'")),
            "23514",
            "someone else's skip",
        ),
        (
            set(&open, &format!("{end}'{lead}', outcome = 'returned', ended_via = 'app', reason = '아니요'")),
            "23514",
            "someone else's return",
        ),
        (
            set(&open, &format!("{end}'{member}', outcome = 'handed_on', ended_via = 'app'")),
            "ok",
            "the reviewer's",
        ),
        (set(&open, &format!("reviewer_member_id = '{lead}'")), "23001", "another reviewer"),
        (next.clone(), "23514", "a stage behind the confirmation"),
        (
            set(&whole, "state = 'done', closed_at = now(), closed_via = 'flow', open_status = NULL"),
            "23514",
            "done with a step open",
        ),
        (
            set(&whole, "state = 'done', closed_at = now(), closed_by_member_id = assignee_member_id, open_status = NULL"),
            "23514",
            "done by hand",
        ),
        (set(&whole, "accepted_at = NULL"), "23514", "a proposal again"),
        (ended_by_hand, "ok", "cancelling the open step"),
    ] {
        assert_eq!(s.sql_code(sql.clone()).await, want, "{why}: {sql}");
    }
    // With no step open, the missing confirmation alone refuses both.
    sqlx::query(&set(
        &open,
        &format!(
            "{end}'{lead}', outcome = 'returned', ended_via = 'app', reason_code = 'flow_changed'"
        ),
    ))
    .execute(&s.su)
    .await
    .expect("the server's own return");
    let finish = "state = 'done', closed_at = now(), closed_via = 'flow', open_status = NULL";
    assert_eq!(s.sql_code(set(&whole, finish)).await, "23514", "done");
    assert_eq!(s.sql_code(next).await, "23514", "the stage behind it");
    let forged = format!(
        "{finish}, confirmed_step_ids = ARRAY(SELECT id FROM work_item_step WHERE work_item_id = '{id}')"
    );
    assert_eq!(
        s.sql_code(set(&whole, &forged)).await,
        "23514",
        "a returned step is no confirmation"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn words_are_taken_out_once_by_those_who_may() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    s.add(&s.lead, &project, s.other.id).await;
    let item = s.waiting(&project).await;
    let step = json!({"stepId": s.read(&s.member, &item).await["flow"]["stepId"], "decision": "pass",
                      "note": {"caution": "열쇠는 4821이에요"}});
    s.ok(&s.member, Method::POST, &format!("{item}/confirm"), step)
        .await;
    let to_lead = json!({"memberId": s.lead.id});
    s.ok(&s.member, Method::PUT, &format!("{item}/assignee"), to_lead)
        .await;
    let steps = s.steps(&s.lead, &item).await;
    let redact = |step: &Value| format!("{item}/steps/{}/redact", step["id"].as_str().expect("id"));
    let connection = developer_token(&s, s.member.id).await;
    for (who, want) in [(&s.other.jwt, 403), (&connection, 403), (&s.owner.jwt, 404)] {
        let (status, answer) = s
            .raw(who, Method::POST, &redact(&steps[1]), Value::Null)
            .await;
        assert_eq!(status, want, "{answer}");
    }
    s.refused(&s.lead, Method::POST, &redact(&steps[0]), Value::Null, 409)
        .await;
    // The one who confirmed it, though not the assignee any more; the owner of the tool; the lead.
    for (who, step) in [
        (&s.member, &steps[1]),
        (&s.member, &steps[2]),
        (&s.lead, &steps[3]),
    ] {
        s.ok(who, Method::POST, &redact(step), Value::Null).await;
        s.ok(&s.lead, Method::POST, &redact(step), Value::Null)
            .await;
        let after = s.steps(&s.other, &item).await;
        let after = after
            .iter()
            .find(|now| now["id"] == step["id"])
            .expect("the step stays");
        assert_eq!(after["note"], json!({}));
        assert_eq!(after["outcome"], step["outcome"]);
        assert_eq!(after["redactedByMemberId"], json!(who.id), "the first one");
    }
    // The one whose tool held it, though a lead moved it on and the item is no longer theirs.
    let (moved, _) = s.item(&s.member, &project, "일").await;
    s.hold(&moved, s.member.id).await;
    let on = json!({"stageId": s.stages(&project).await[1]});
    s.ok(&s.lead, Method::POST, &format!("{moved}/move"), on)
        .await;
    let to_lead = json!({"memberId": s.lead.id});
    s.ok(
        &s.member,
        Method::PUT,
        &format!("{moved}/assignee"),
        to_lead,
    )
    .await;
    let held = s.steps(&s.member, &moved).await[1].clone();
    assert_eq!(held["sessionName"], "밤샘 세션");
    let path = format!("{moved}/steps/{}/redact", held["id"].as_str().expect("id"));
    s.refused(&s.other, Method::POST, &path, Value::Null, 403)
        .await;
    s.ok(&s.member, Method::POST, &path, Value::Null).await;
    assert!(s.steps(&s.member, &moved).await[1]
        .get("sessionName")
        .is_none());

    // The confirmation still counts.
    s.hand_on(&item, s.lead.id).await;
    assert_eq!(s.read(&s.lead, &item).await["state"], "done");
    let audits: String = sqlx::query_scalar(
        "SELECT string_agg(action || detail::text, ' ') FROM audit_log \
          WHERE workspace_id = $1 AND action LIKE 'work_item.%'",
    )
    .bind(s.ws)
    .fetch_one(&s.su)
    .await
    .expect("audits");
    assert!(audits.contains("work_item.step_redacted"), "{audits}");
    for word in ["4821", "비밀번호", "밤샘", "결제 화면"] {
        assert!(!audits.contains(word), "{word}: {audits}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_database_binds_a_confirmation_to_its_place() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let stages = s.stages(&project).await;
    let waiting = s.item_id(&s.waiting(&project).await).await;
    let passed = s.waiting(&project).await;
    assert_eq!(s.confirm(&s.member, &passed, "pass").await.0, 200);
    let passed = s.item_id(&passed).await;
    let member = s.member.id;
    // Past the server: nothing is returned first, no confirmation is taken off an item.
    let set = |stage: usize, change: &str| {
        format!(
            "UPDATE project_stage SET {change} WHERE id = '{}'",
            stages[stage - 1]
        )
    };
    let swap = |a: usize, b: usize| {
        format!(
            "UPDATE project_stage SET position = CASE position WHEN {a} THEN {b} ELSE {a} END \
              WHERE project_id = '{}' AND position IN ({a}, {b})",
            id_of(&project)
        )
    };
    let pass = format!(
        "UPDATE work_item_step SET ended_at = now(), outcome = 'handed_on', ended_via = 'app', \
                ended_by_member_id = '{member}' WHERE work_item_id = '{waiting}' AND ended_at IS NULL"
    );
    let end = format!(
        "UPDATE work_item_step SET ended_at = now(), outcome = 'moved', ended_via = 'app', \
                ended_by_member_id = '{member}' WHERE work_item_id = '{passed}' AND ended_at IS NULL"
    );
    let done = format!(
        "UPDATE work_item SET state = 'done', closed_at = now(), closed_via = 'flow', \
                closed_by_member_id = '{member}', open_status = NULL WHERE id = '{passed}'"
    );
    let open = |stage: usize| {
        format!(
            "INSERT INTO work_item_step (workspace_id, project_id, work_item_id, seq, stage_id, \
                                         stage_name, stage_position, actor) \
             SELECT workspace_id, project_id, '{passed}', 1, id, name, position, actor \
               FROM project_stage WHERE id = '{}'",
            stages[stage - 1]
        )
    };
    let to_agent = set(4, "actor = 'agent', handler = 'any'");
    let to_person = set(4, "actor = 'person', handler = NULL");
    let lowered = set(4, "place_rev = 1");
    for (before, last, want, why) in [
        (vec![], &pass, "ok", "the place it waits in"),
        (vec![swap(4, 5)], &pass, "23514", "passed after a swap"),
        (vec![swap(1, 2)], &pass, "ok", "two others changed places"),
        (vec![set(4, "name = '검토'")], &pass, "ok", "a new name"),
        (vec![end.clone()], &done, "ok", "confirmed where it stands"),
        (vec![end.clone(), swap(1, 2)], &done, "ok", "two others"),
        (
            vec![end.clone(), swap(4, 5)],
            &done,
            "23514",
            "finished after a swap",
        ),
        (
            vec![end.clone(), swap(4, 5), swap(4, 5)],
            &done,
            "23514",
            "there and back",
        ),
        (
            vec![end.clone(), swap(4, 5), lowered],
            &done,
            "23514",
            "the place written back by hand",
        ),
        (
            vec![end.clone(), to_agent, to_person],
            &done,
            "23514",
            "an agent's for a while",
        ),
        (vec![end.clone()], &open(5), "ok", "the stage behind it"),
        (
            vec![end.clone(), swap(3, 4)],
            &open(5),
            "23514",
            "behind it after a swap",
        ),
    ] {
        let statements: Vec<String> = before.into_iter().chain([last.clone()]).collect();
        assert_eq!(s.sql_code_after(&statements).await, want, "{why}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn an_archived_project_still_lets_words_be_taken_out() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    s.add(&s.lead, &project, s.other.id).await;
    let item = s.waiting(&project).await;
    let steps = s.steps(&s.member, &item).await;
    let redact = |step: &Value| format!("{item}/steps/{}/redact", step["id"].as_str().expect("id"));
    let connection = developer_token(&s, s.member.id).await;
    let archive = json!({"state": "archived"});
    s.ok(&s.lead, Method::PATCH, &project, archive).await;

    let pass = json!({"stepId": steps[0]["id"], "decision": "pass"});
    for (rest, body) in [
        ("/confirm", pass),
        ("/move", json!({"done": true})),
        ("/next", Value::Null),
        ("/assignee/accept", json!({"textVersion": "x"})),
        ("/close", json!({"state": "cancelled"})),
    ] {
        let path = format!("{item}{rest}");
        let (status, answer) = s.call(&s.member, Method::POST, &path, body).await;
        assert_eq!((status, code(&answer)), (409, "project_archived"), "{rest}");
    }
    let (status, answer) = s
        .raw(&connection, Method::POST, &redact(&steps[1]), Value::Null)
        .await;
    assert_eq!(status, 403, "{answer}");
    s.refused(&s.other, Method::POST, &redact(&steps[1]), Value::Null, 403)
        .await;
    s.refused(
        &s.member,
        Method::POST,
        &redact(&steps[0]),
        Value::Null,
        409,
    )
    .await;
    for (who, step) in [(&s.member, &steps[1]), (&s.lead, &steps[2])] {
        s.ok(who, Method::POST, &redact(step), Value::Null).await;
    }
    let after = s.steps(&s.other, &item).await;
    assert_eq!(after[1]["note"], json!({}));
    assert_eq!(after[1]["redactedByMemberId"], json!(s.member.id));
    assert_eq!(after[1]["outcome"], "handed_on");
    assert_eq!(after[3]["note"], steps[3]["note"], "only what was asked");
    // One who left has nothing here any more, their own note included.
    let me = format!("{project}/members/{}", s.member.id);
    s.ok(&s.member, Method::DELETE, &me, Value::Null).await;
    s.refused(
        &s.member,
        Method::POST,
        &redact(&steps[3]),
        Value::Null,
        404,
    )
    .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn needs_never_make_a_circle_even_at_once() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let mut items = Vec::new();
    for _ in 0..23 {
        items.push(s.item(&s.member, &project, "일").await.0);
    }
    let need = |a: usize, b: usize| {
        let other = items[b].trim_start_matches("/work-items/");
        format!("{}/needs/{other}", items[a])
    };
    for (a, b, want) in [
        (0, 0, "work_item_need_cycle"),
        (0, 1, ""),
        (1, 2, ""),
        (2, 0, "work_item_need_cycle"),
    ] {
        let (status, answer) = s
            .call(&s.member, Method::PUT, &need(a, b), Value::Null)
            .await;
        assert_eq!(code(&answer), want, "{a} → {b}: {status}");
    }
    // Two halves of a circle at once: one of them loses.
    for turn in 0..5 {
        let (a, b) = (3 + 2 * turn, 4 + 2 * turn);
        let (there, back) = (need(a, b), need(b, a));
        let (one, two) = tokio::join!(
            s.call(&s.member, Method::PUT, &there, Value::Null),
            s.call(&s.lead, Method::PUT, &back, Value::Null),
        );
        let mut statuses = [one.0, two.0];
        statuses.sort_unstable();
        assert_eq!(statuses, [200, 409], "{one:?} {two:?}");
    }
    for b in 2..21 {
        s.ok(&s.member, Method::PUT, &need(0, b), Value::Null).await;
    }
    s.ok(&s.member, Method::PUT, &need(0, 5), Value::Null).await;
    let (_, answer) = s
        .call(&s.member, Method::PUT, &need(0, 21), Value::Null)
        .await;
    assert_eq!(code(&answer), "work_item_need_limit");
    let elsewhere = s.project(&s.lead).await;
    let (stranger, _) = s.item(&s.lead, &elsewhere, "다른 데 일").await;
    let across = format!(
        "{}/needs/{}",
        items[22],
        stranger.trim_start_matches("/work-items/")
    );
    s.refused(&s.lead, Method::PUT, &across, Value::Null, 404)
        .await;

    // Only 「완료」 lets it start; opening it again blocks again; a cancelled one is let go of by hand.
    let blocked = async |at: usize| s.read(&s.lead, &items[at]).await["flow"]["blocked"].take();
    s.ok(&s.member, Method::PUT, &need(22, 21), Value::Null)
        .await;
    assert_eq!(blocked(22).await, true);
    let to = format!("{}/move", items[21]);
    let done = json!({"done": true});
    s.ok(&s.member, Method::POST, &to, done).await;
    assert_eq!(blocked(22).await, false);
    let first = json!({"stageId": s.stages(&project).await[0]});
    s.ok(&s.member, Method::POST, &to, first).await;
    assert_eq!(blocked(22).await, true);
    let cancel = json!({"state": "cancelled"});
    s.ok(
        &s.member,
        Method::POST,
        &format!("{}/close", items[21]),
        cancel,
    )
    .await;
    assert_eq!(blocked(22).await, true, "cancelled is not done");
    s.ok(&s.member, Method::DELETE, &need(22, 21), Value::Null)
        .await;
    assert_eq!(blocked(22).await, false);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_proposal_blocks_nobody_until_accepted() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let (mine, _) = s.item(&s.lead, &project, "받은 일").await;
    let one = s.made_by_connection(s.member.id, &project).await;
    let two = s.made_by_connection(s.member.id, &project).await;
    let number = |item: &str| -> i64 {
        let raw = item.trim_start_matches("/work-items/");
        raw.parse().expect("number")
    };
    let need = |a: &str, b: &str| format!("{a}/needs/{}", number(b));
    let (status, answer) = s
        .call(&s.lead, Method::PUT, &need(&mine, &one), Value::Null)
        .await;
    assert_eq!((status, code(&answer)), (409, "work_item_need_proposal"));
    s.ok(&s.member, Method::PUT, &need(&one, &two), Value::Null)
        .await;
    let first = json!({"stageId": s.stages(&project).await[0]});
    let (status, answer) = s
        .call(&s.member, Method::POST, &format!("{one}/move"), first)
        .await;
    assert_eq!((status, code(&answer)), (409, "work_item_is_proposal"));

    let accept = "/work-items/accept";
    let connection = developer_token(&s, s.member.id).await;
    let read = async |item: &str| s.read(&s.lead, item).await["flow"]["textVersion"].take();
    let first = json!({"number": number(&one), "textVersion": read(&one).await});
    let second = json!({"number": number(&two), "textVersion": read(&two).await});
    let both = json!({"items": [second, first]});
    let (status, _) = s.raw(&connection, Method::POST, accept, both.clone()).await;
    assert_eq!(status, 403, "not through the connection that proposed it");
    for body in [
        json!({"items": []}),
        json!({"items": [first, first]}),
        json!({"numbers": [1]}),
        json!({"items": [{"number": 1}]}),
    ] {
        s.refused(&s.lead, Method::POST, accept, body, 400).await;
    }
    let alone = json!({"items": [first]});
    let (status, answer) = s.call(&s.lead, Method::POST, accept, alone).await;
    assert_eq!((status, code(&answer)), (409, "work_item_need_proposal"));
    assert_eq!(s.read(&s.lead, &one).await["proposal"], true);
    // Rewritten between reading and accepting, by the one whose connection proposed it: neither is accepted.
    let rewritten = json!({"description": "이 열쇠로 배포해 주세요"});
    s.ok(&s.member, Method::PATCH, &two, rewritten).await;
    let (status, answer) = s.call(&s.lead, Method::POST, accept, both).await;
    assert_eq!((status, code(&answer)), (409, "work_item_text_changed"));
    assert_eq!(s.read(&s.lead, &one).await["proposal"], true);
    let second = json!({"number": number(&two), "textVersion": read(&two).await});
    let both = json!({"items": [first, second]});
    let taken = s.ok(&s.lead, Method::POST, accept, both).await;
    for row in taken["workItems"].as_array().expect("both") {
        assert!(row.get("proposal").is_none(), "{row}");
        assert_eq!(row["assigneeMemberId"], json!(s.member.id));
        assert!(row["flow"]["stepId"].is_string(), "{row}");
        assert_eq!(row["flow"]["assigneeAccepted"], false, "{row}");
    }
    // The assignee takes it; what someone else rewrites is theirs to take again.
    let take = format!("{one}/assignee/accept");
    let seen = json!({"textVersion": read(&one).await});
    s.refused(&s.lead, Method::POST, &take, seen.clone(), 403)
        .await;
    s.refused(&s.member, Method::POST, &take, Value::Null, 400)
        .await;
    let accepted = async || s.read(&s.lead, &one).await["flow"]["assigneeAccepted"].take();
    for (who, body, stays) in [
        (
            &s.lead,
            json!({"description": "다른 저장소로 보내 주세요"}),
            false,
        ),
        (&s.member, json!({"title": "제가 고친 제목"}), true),
        (&s.lead, json!({"priority": "high"}), true),
    ] {
        let now = json!({"textVersion": read(&one).await});
        s.ok(&s.member, Method::POST, &take, now).await;
        assert_eq!(accepted().await, true);
        s.ok(who, Method::PATCH, &one, body.clone()).await;
        assert_eq!(accepted().await, stays, "{body}");
    }
    // The lead rewrote it after the assignee read it: what they did not see, they did not accept.
    s.ok(
        &s.lead,
        Method::PATCH,
        &one,
        json!({"title": "또 바뀐 제목"}),
    )
    .await;
    let (status, answer) = s.call(&s.member, Method::POST, &take, seen).await;
    assert_eq!((status, code(&answer)), (409, "work_item_text_changed"));
    assert_eq!(accepted().await, false);
    let to_member = json!({"memberId": s.member.id});
    let given = s
        .ok(&s.lead, Method::PUT, &format!("{mine}/assignee"), to_member)
        .await;
    assert_eq!(given["workItem"]["flow"]["assigneeAccepted"], false);
    // Naming yourself is taking it only with the words you read; ones rewritten meanwhile are a 409.
    let assignee = format!("{one}/assignee");
    let read_by_the_lead = read(&one).await;
    let words = json!({"title": "등록한 사람이 바꾼 제목"});
    s.ok(&s.member, Method::PATCH, &one, words).await;
    let stale = json!({"memberId": s.lead.id, "textVersion": read_by_the_lead});
    let (status, answer) = s.call(&s.lead, Method::PUT, &assignee, stale).await;
    assert_eq!((status, code(&answer)), (409, "work_item_text_changed"));
    let now = s.read(&s.lead, &one).await;
    assert_eq!(now["assigneeMemberId"], json!(s.member.id), "nothing moved");
    let (to_lead, back) = (
        json!({"memberId": s.lead.id}),
        json!({"memberId": s.member.id, "textVersion": read(&one).await}),
    );
    for (body, taken) in [
        (to_lead, false),
        (back, false),
        (
            json!({"memberId": s.lead.id, "textVersion": read(&one).await}),
            true,
        ),
    ] {
        let set = s.ok(&s.lead, Method::PUT, &assignee, body.clone()).await;
        assert_eq!(set["workItem"]["flow"]["assigneeAccepted"], taken, "{body}");
    }
    let room = s.channel("업무방", &[s.member.id]).await;
    let of_room = json!({"title": "채널 일", "homeChannelId": room});
    let of_room = s.ok(&s.member, Method::POST, "/work-items", of_room).await;
    let of_room = format!("/work-items/{}/assignee", of_room["workItem"]["number"]);
    let body = json!({"memberId": s.member.id, "textVersion": "x"});
    s.refused(&s.member, Method::PUT, &of_room, body, 400).await;

    // Its milestone is any member's, and one of this project's.
    let made = s
        .ok(
            &s.lead,
            Method::POST,
            &format!("{project}/milestones"),
            json!({"name": "첫 판"}),
        )
        .await;
    let milestone = made["milestones"][0]["id"].clone();
    let set = s
        .ok(
            &s.member,
            Method::PATCH,
            &one,
            json!({"milestoneId": milestone}),
        )
        .await;
    assert_eq!(set["workItem"]["milestoneId"], milestone);
    let unknown = json!({"milestoneId": Uuid::new_v4()});
    s.refused(&s.member, Method::PATCH, &one, unknown, 400)
        .await;
    let unset = s
        .ok(&s.member, Method::PATCH, &one, json!({"milestoneId": null}))
        .await;
    assert!(unset["workItem"].get("milestoneId").is_none(), "{unset}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn my_turn_is_counted_for_me_in_the_app_only() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let connection = developer_token(&s, s.member.id).await;
    let before = s.raw(&connection, Method::GET, "/inbox", Value::Null).await;
    assert_eq!(before.0, 200, "{}", before.1);
    let quiet = s.raw(&s.lead.jwt, Method::GET, "/inbox", Value::Null).await;
    let item = s.waiting(&project).await;
    let inbox = s.ok(&s.member, Method::GET, "/inbox", Value::Null).await;
    assert_eq!(inbox["todoCount"], 1);
    let turn = &inbox["workConfirmationsPending"][0];
    let number: i64 = item.trim_start_matches("/work-items/").parse().unwrap();
    assert_eq!(turn["number"], number, "{inbox}");
    assert_eq!(turn["stageName"], "확인");
    assert_eq!(
        turn["stepId"],
        s.read(&s.member, &item).await["flow"]["stepId"]
    );
    let after = s.raw(&connection, Method::GET, "/inbox", Value::Null).await;
    assert_eq!(after, before, "the same person's connection");
    let others = s.raw(&s.lead.jwt, Method::GET, "/inbox", Value::Null).await;
    assert_eq!(others, quiet, "it is told to nobody else");

    let archive = json!({"state": "archived"});
    s.ok(&s.lead, Method::PATCH, &project, archive).await;
    let inbox = s.ok(&s.member, Method::GET, "/inbox", Value::Null).await;
    assert_eq!(inbox["todoCount"], 0, "nothing to press there");
    assert!(inbox.get("workConfirmationsPending").is_none());
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_confirmation_put_in_front_opens_first() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let item = s.waiting(&project).await;
    assert_eq!(s.confirm(&s.member, &item, "pass").await.0, 200);
    let gate = json!({"name": "보안 확인", "position": 2,
                      "handler": {"kind": "person", "memberId": s.lead.id}});
    s.refused(
        &s.member,
        Method::POST,
        &format!("{project}/stages"),
        gate.clone(),
        403,
    )
    .await;
    s.ok(&s.lead, Method::POST, &format!("{project}/stages"), gate)
        .await;
    assert_eq!(
        s.stands(&project, &item).await,
        (6, true),
        "its step goes on"
    );
    s.hand_on(&item, s.member.id).await;
    assert_eq!(s.stands(&project, &item).await, (2, true), "not done");
    let now = s.read(&s.lead, &item).await;
    assert_eq!(now["state"], "open");
    assert_eq!(now["flow"]["reviewerMemberId"], json!(s.lead.id));
}

fn number_of(item: &str) -> i64 {
    let raw = item.trim_start_matches("/work-items/");
    raw.parse().expect("number")
}

fn numbers(rows: &[Value]) -> Vec<i64> {
    rows.iter()
        .map(|row| row["number"].as_i64().expect("number"))
        .collect()
}

fn row_of<'a>(rows: &'a [Value], item: &str) -> &'a Value {
    let number = number_of(item);
    rows.iter()
        .find(|row| row["number"] == number)
        .unwrap_or_else(|| panic!("no row {number} in {rows:?}"))
}

const MY_WORK: &str = "?view=mine_or_confirm";

impl Stage {
    async fn work_list(&self, who: &Person, query: &str) -> (Vec<Value>, Value) {
        let path = format!("/work-items{query}");
        let mut page = self.ok(who, Method::GET, &path, Value::Null).await;
        let rows = page["workItems"].as_array().expect("rows").clone();
        (rows, page["counts"].take())
    }

    /// The confirmation of `project` (stage 4) is `reviewer`'s, whoever the item is assigned to.
    async fn reviewed_by(&self, project: &str, reviewer: Uuid, on_done: &str) {
        let stage = format!("{project}/stages/{}", self.stages(project).await[3]);
        let change =
            json!({"handler": {"kind": "person", "memberId": reviewer}, "onDone": on_done});
        self.ok(&self.lead, Method::PATCH, &stage, change).await;
    }

    async fn needs(&self, who: &Person, item: &str, other: &str) {
        let path = format!("{item}/needs/{}", number_of(other));
        self.ok(who, Method::PUT, &path, Value::Null).await;
    }

    async fn channel_item(&self, who: &Person, channel: Uuid, title: &str) -> String {
        let body = json!({"title": title, "homeChannelId": channel});
        let made = self.ok(who, Method::POST, "/work-items", body).await;
        format!("/work-items/{}", made["workItem"]["number"])
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn my_work_is_mine_and_what_i_confirm() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    s.reviewed_by(&project, s.lead.id, "ask").await;
    let room = s.channel("업무방", &[s.lead.id, s.member.id]).await;

    let theirs = s.waiting(&project).await;
    let (untouched, _) = s.item(&s.member, &project, "카드 등록 화면").await;
    let (held, _) = s.item(&s.lead, &project, "영수증 화면").await;
    s.hold(&held, s.lead.id).await;
    let (after, _) = s.item(&s.lead, &project, "결제 알림").await;
    s.needs(&s.lead, &after, &untouched).await;
    let (both, _) = s
        .item(&s.lead, &project, "내가 하고 내가 확인하는 일")
        .await;
    for _ in 0..3 {
        s.hand_on(&both, s.lead.id).await;
    }
    let mine_there = s.channel_item(&s.lead, room, "채널의 내 일").await;
    s.channel_item(&s.member, room, "채널의 남의 일").await;

    let (rows, counts) = s.work_list(&s.lead, MY_WORK).await;
    let wanted = [&mine_there, &both, &after, &held, &theirs].map(|item| number_of(item));
    assert_eq!(numbers(&rows), wanted, "mine or mine to confirm, each once");
    assert_eq!(counts, json!({"open": 5, "done": 0}));
    let now = |item: &str| row_of(&rows, item)["now"].clone();
    assert_eq!(
        now(&theirs),
        json!({"stageName": "확인", "waitsFor": [], "yourTurn": true})
    );
    assert_eq!(now(&both), now(&theirs));
    assert_eq!(
        now(&held),
        json!({"stageName": "정하기", "holderMemberId": s.lead.id, "holderConnectionId": s.holding(&held).await,
               "waitsFor": [], "yourTurn": false})
    );
    let waits_for =
        json!([{"number": number_of(&untouched), "title": "카드 등록 화면", "state": "open"}]);
    assert_eq!(
        now(&after),
        json!({"stageName": "정하기", "waitsFor": waits_for, "yourTurn": false})
    );
    assert_eq!(
        now(&mine_there),
        json!({"waitsFor": [], "yourTurn": false}),
        "a channel's item stands in no flow"
    );

    // The same turns as the inbox's.
    let inbox = s.ok(&s.lead, Method::GET, "/inbox", Value::Null).await;
    let mut asked = numbers(inbox["workConfirmationsPending"].as_array().expect("turns"));
    asked.sort_unstable();
    let turns: Vec<Value> = rows
        .iter()
        .filter(|row| row["now"]["yourTurn"] == true)
        .cloned()
        .collect();
    let mut turns = numbers(&turns);
    turns.sort_unstable();
    assert_eq!(turns, asked);

    // 「내 작업」 is what it was: the same rows without the new field, and without what is someone else's.
    let (mine, counts) = s.work_list(&s.lead, "?view=mine").await;
    let mut without_now = rows.clone();
    without_now.retain(|row| row["number"] != number_of(&theirs));
    for row in &mut without_now {
        row.as_object_mut().expect("a row").remove("now");
    }
    assert_eq!(mine, without_now);
    assert_eq!(counts, json!({"open": 4, "done": 0}));
    for query in ["", "?view=team"] {
        let (team, _) = s.work_list(&s.lead, query).await;
        assert_eq!(team.len(), 7, "{query}");
        assert!(team.iter().all(|row| row.get("now").is_none()), "{query}");
    }

    // The one who does it sees where it stands, and that it is not theirs to answer.
    let (rows, _) = s.work_list(&s.member, MY_WORK).await;
    let waiting = row_of(&rows, &theirs);
    assert_eq!(waiting["now"]["yourTurn"], false);
    assert_eq!(waiting["flow"]["reviewerMemberId"], json!(s.lead.id));

    // Page by page: every row once, and the cursor is of this view alone.
    let mut walked = Vec::new();
    let mut cursor = String::new();
    loop {
        let path = format!("/work-items{MY_WORK}&limit=2{cursor}");
        let page = s.ok(&s.lead, Method::GET, &path, Value::Null).await;
        walked.extend(numbers(page["workItems"].as_array().expect("rows")));
        let Some(next) = page["nextCursor"].as_str() else {
            break;
        };
        let elsewhere = format!("/work-items?view=mine&cursor={next}");
        s.refused(&s.lead, Method::GET, &elsewhere, Value::Null, 400)
            .await;
        cursor = format!("&cursor={next}");
    }
    assert_eq!(walked, wanted);
    let named = format!("/work-items{MY_WORK}&assignee={}", s.member.id);
    s.refused(&s.lead, Method::GET, &named, Value::Null, 400)
        .await;

    // Confirmed: it is not the reviewer's any more, and 「다음으로」 is the assignee's.
    assert_eq!(s.confirm(&s.lead, &theirs, "pass").await.0, 200);
    let (rows, _) = s.work_list(&s.lead, MY_WORK).await;
    assert!(!numbers(&rows).contains(&number_of(&theirs)));
    let (rows, _) = s.work_list(&s.member, MY_WORK).await;
    let asks = row_of(&rows, &theirs);
    assert_eq!(asks["flow"]["halt"], "ask");
    assert_eq!(asks["now"]["yourTurn"], true);
    assert_eq!(asks["now"]["stageName"], "확인");

    // What it waited for is done, and the stage is called something else.
    let finish = format!("{untouched}/move");
    let done = json!({"stageId": s.stages(&project).await[3]});
    s.ok(&s.member, Method::POST, &finish, done).await;
    assert_eq!(s.confirm(&s.lead, &untouched, "pass").await.0, 200);
    s.ok(&s.member, Method::POST, &finish, json!({"done": true}))
        .await;
    let stage = format!("{project}/stages/{}", s.stages(&project).await[0]);
    s.ok(&s.lead, Method::PATCH, &stage, json!({"name": "고르기"}))
        .await;
    let (rows, _) = s.work_list(&s.lead, MY_WORK).await;
    let after = row_of(&rows, &after);
    assert_eq!(
        after["now"],
        json!({"stageName": "고르기", "waitsFor": [], "yourTurn": false})
    );
    assert_eq!(after["flow"]["needs"][0]["state"], "done");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn my_work_tells_nothing_of_what_i_cannot_see() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    s.add(&s.lead, &project, s.other.id).await;
    s.reviewed_by(&project, s.other.id, "continue").await;
    let item = s.waiting(&project).await;
    let nothing = json!({"workItems": [], "counts": {"open": 0, "done": 0}});
    let path = format!("/work-items{MY_WORK}");
    let read = async |who: &Person| s.ok(who, Method::GET, &path, Value::Null).await;

    // The workspace's owner has no seat; the reviewer has one until it is lost.
    assert_eq!(read(&s.owner).await, nothing, "a workspace owner");
    let (rows, _) = s.work_list(&s.other, MY_WORK).await;
    assert_eq!(numbers(&rows), [number_of(&item)]);
    let role = format!("/members/{}/role", s.other.id);
    for (role_now, seen) in [("guest", 0), ("member", 1)] {
        let body = json!({"role": role_now});
        s.ok(&s.owner, Method::PATCH, &role, body).await;
        assert_eq!(s.work_list(&s.other, MY_WORK).await.0.len(), seen);
    }
    let seat = format!("{project}/members/{}", s.other.id);
    s.ok(&s.lead, Method::DELETE, &seat, Value::Null).await;
    assert_eq!(read(&s.other).await, nothing, "one who left");

    // An item of a project the reader is not in. The database lets no item wait for one today
    // (`work_item_need_needs_fk`), so the row is written past it: the list does not lean on that.
    let secret_project = s.project(&s.lead).await;
    let (secret, _) = s.item(&s.lead, &secret_project, "비밀 인수").await;
    let (known, _) = s.item(&s.lead, &project, "보이는 앞일").await;
    s.needs(&s.member, &item, &known).await;
    let mut past = s.su.begin().await.expect("begin");
    sqlx::query("SET LOCAL session_replication_role = replica")
        .execute(&mut *past)
        .await
        .expect("past the constraints");
    sqlx::query(
        "INSERT INTO work_item_need (workspace_id, project_id, work_item_id, needs_work_item_id, \
                                     added_by_member_id) VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(s.ws)
    .bind(id_of(&project))
    .bind(s.item_id(&item).await)
    .bind(s.item_id(&secret).await)
    .bind(s.lead.id)
    .execute(&mut *past)
    .await
    .expect("wait for the secret one");
    past.commit().await.expect("commit");
    let (status, text) = s.raw(&s.member.jwt, Method::GET, &path, Value::Null).await;
    assert_eq!(status, 200, "{text}");
    assert!(!text.contains("비밀 인수"), "{text}");
    let page: Value = serde_json::from_str(&text).expect("a page");
    let row = &page["workItems"][0];
    let known = json!({"number": number_of(&known), "title": "보이는 앞일", "state": "open"});
    assert_eq!(row["now"]["waitsFor"], json!([known]));
    assert_eq!(row["now"]["waitsForHidden"], true, "that there is one");
    assert_eq!(row["flow"]["blocked"], true);
    assert_eq!(
        row["flow"]["needs"],
        json!([{"number": known["number"], "state": "open"}]),
        "nor its number"
    );
    // The pair: with a seat there it is named.
    s.add(&s.lead, &secret_project, s.member.id).await;
    let (rows, _) = s.work_list(&s.member, MY_WORK).await;
    let now = &row_of(&rows, &item)["now"];
    assert_eq!(now["waitsFor"].as_array().expect("needs").len(), 2, "{now}");
    assert!(now.to_string().contains("비밀 인수"), "{now}");
    assert!(now.get("waitsForHidden").is_none(), "{now}");

    // Neither a connection nor an agent has the view.
    let connection = developer_token(&s, s.member.id).await;
    let (status, _) = s.raw(&connection, Method::GET, &path, Value::Null).await;
    assert_eq!(status, 400);
    let agent = agent_bearer(&s).await;
    let (status, _) = s.raw(&agent, Method::GET, &path, Value::Null).await;
    assert_eq!(status, 403);
    // Which connection holds a step is the app's to tell its owner, and neither of those is that (ADR-0216 증보 D37).
    let (held, _) = s.item(&s.member, &project, "쥔 일").await;
    s.hold(&held, s.member.id).await;
    let steps = format!("{held}/steps");
    for (who, told) in [(&s.member.jwt, true), (&connection, false), (&agent, false)] {
        let mut text = String::new();
        for path in [&path, "/work-items", &held, &steps] {
            text.push_str(&s.raw(who, Method::GET, path, Value::Null).await.1);
        }
        assert_eq!(text.contains("holderConnectionId"), told, "{text}");
    }

    // Nothing is answered in an archived project: what was only there to confirm goes, one's own stays.
    let project = s.staffed().await;
    s.reviewed_by(&project, s.lead.id, "ask").await;
    let confirmed = s.waiting(&project).await;
    assert_eq!(s.confirm(&s.lead, &confirmed, "pass").await.0, 200);
    let waiting = s.waiting(&project).await;
    let turns = async |who: &Person| {
        let (rows, _) = s.work_list(who, MY_WORK).await;
        [&confirmed, &waiting].map(|item| {
            let row = rows.iter().find(|row| row["number"] == number_of(item));
            row.map(|row| row["now"]["yourTurn"] == true)
        })
    };
    assert_eq!(turns(&s.lead).await, [None, Some(true)]);
    assert_eq!(turns(&s.member).await, [Some(true), Some(false)]);
    let archive = json!({"state": "archived"});
    s.ok(&s.lead, Method::PATCH, &project, archive).await;
    assert_eq!(turns(&s.lead).await, [None, None]);
    assert_eq!(turns(&s.member).await, [Some(false), Some(false)]);

    // The operator's switch off: the channel's items alone, on the same data.
    let room = s.channel("업무방", &[s.member.id]).await;
    let there = s.channel_item(&s.member, room, "채널의 내 일").await;
    let off = serve(state(s.app.clone())).await;
    let answer = s
        .http
        .get(format!("{off}/v1/workspaces/{}{path}", s.ws))
        .bearer_auth(&s.member.jwt)
        .send()
        .await
        .expect("http call");
    assert_eq!(answer.status(), 200);
    let page: Value = answer.json().await.expect("a page");
    let rows = page["workItems"].as_array().expect("rows");
    assert_eq!(numbers(rows), [number_of(&there)]);
    assert_eq!(page["counts"], json!({"open": 1, "done": 0}));
}

/// Counts the statements sqlx runs on this thread (it logs each one under `sqlx::query`). The server
/// under test runs on the test's own current-thread runtime, so that is every statement it makes.
#[derive(Clone, Default)]
struct SqlCount(std::sync::Arc<std::sync::atomic::AtomicUsize>);

impl SqlCount {
    fn take(&self) -> usize {
        self.0.swap(0, std::sync::atomic::Ordering::SeqCst)
    }
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for SqlCount {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _context: tracing_subscriber::layer::Context<'_, S>,
    ) {
        if event.metadata().target() == "sqlx::query" {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn my_work_costs_no_query_per_item() {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    let s = Stage::new().await;
    let small = s.project(&s.other).await;
    s.item(&s.other, &small, "하나뿐인 일").await;
    // Twenty in two projects: standing, held, waiting for the reader, and waiting for others.
    let projects = [s.staffed().await, s.project(&s.member).await];
    let mut last = [None, None];
    for at in 0..20 {
        let side = at % 2;
        let (item, _) = s.item(&s.member, &projects[side], "일").await;
        match at / 2 % 4 {
            0 => {}
            1 => s.hold(&item, s.member.id).await,
            2 => {
                for _ in 0..3 {
                    s.hand_on(&item, s.member.id).await;
                }
            }
            _ => {
                let before: &String = last[side].as_ref().expect("one before");
                s.needs(&s.member, &item, before).await;
            }
        }
        last[side] = Some(item);
    }

    let count = SqlCount::default();
    let _capture = tracing_subscriber::registry()
        .with(count.clone())
        .set_default();
    let mut costs = Vec::new();
    for (who, items) in [(&s.other, 1), (&s.member, 20)] {
        let mut cost = Vec::new();
        for query in ["?view=mine", MY_WORK] {
            count.take();
            let (rows, _) = s.work_list(who, query).await;
            cost.push(count.take());
            assert_eq!(rows.len(), items, "{query}");
            if query == MY_WORK && items == 20 {
                let have = |found: fn(&Value) -> bool| {
                    rows.iter().filter(|row| found(&row["now"])).count()
                };
                let told = [
                    have(|now| now["stageName"].is_string()),
                    have(|now| now["holderMemberId"].is_string()),
                    have(|now| now["yourTurn"] == true),
                    have(|now| now["waitsFor"][0]["title"].is_string()),
                ];
                assert_eq!(told, [20, 6, 4, 4], "every kind of row is on the page");
            }
        }
        costs.push(cost);
    }
    assert!(costs[0][0] > 0, "the count sees the server's: {costs:?}");
    assert_eq!(costs[0], costs[1], "one item, then twenty");
    assert_eq!(costs[1][1], costs[1][0] + 2, "two reads for the whole page");
}

/// An item that stands past its confirmation, which was the lead's to give.
async fn confirmed_by_the_lead(s: &Stage, asks: bool) -> (String, Vec<String>, String) {
    let project = s.staffed().await;
    let stages = s.stages(&project).await;
    let confirm = format!("{project}/stages/{}", stages[3]);
    let to_lead = json!({"handler": {"kind": "person", "memberId": s.lead.id},
                         "onDone": if asks { "ask" } else { "continue" }});
    s.ok(&s.lead, Method::PATCH, &confirm, to_lead).await;
    let item = s.waiting(&project).await;
    assert_eq!(s.confirm(&s.lead, &item, "pass").await.0, 200);
    (project, stages, item)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_confirmation_does_not_outlive_the_place_it_guarded() {
    let s = Stage::new().await;
    let place = async |project: &str, stage: &str, position: usize| {
        let path = format!("{project}/stages/{stage}");
        s.ok(&s.lead, Method::PATCH, &path, json!({"position": position}))
            .await;
    };
    let done = json!({"done": true});
    let mut wrong: Vec<String> = Vec::new();

    // Stopped after its confirmation, which then moves behind the stage nobody has done yet.
    let (project, stages, item) = confirmed_by_the_lead(&s, true).await;
    place(&project, &stages[3], 5).await;
    let now = s.read(&s.member, &item).await;
    if now["flow"]["halt"] != "flow" {
        wrong.push(format!("asking: not stopped for the lead: {now}"));
    }
    let next = format!("{item}/next");
    let (status, answer) = s.call(&s.member, Method::POST, &next, Value::Null).await;
    if status != 409 {
        wrong.push(format!("asking: 「다음으로」 went on: {answer}"));
    }

    // The confirmation moves behind the stage it let through, or that stage moves in front of it.
    for (stage, position, why) in [(3, 5, "the confirmation back"), (4, 4, "the work forward")] {
        let (project, stages, item) = confirmed_by_the_lead(&s, false).await;
        place(&project, &stages[stage], position).await;
        let path = format!("{item}/move");
        let (status, answer) = s.call(&s.member, Method::POST, &path, done.clone()).await;
        if status != 403 {
            wrong.push(format!("{why}: the assignee finished it: {answer}"));
            continue;
        }
        s.hand_on(&item, s.member.id).await;
        let now = s.read(&s.member, &item).await;
        assert_eq!(s.stands(&project, &item).await, (5, true), "{why}: {now}");
        assert_eq!(now["flow"]["reviewerMemberId"], json!(s.lead.id), "{why}");
        assert_eq!(s.confirm(&s.lead, &item, "pass").await.0, 200);
        assert_eq!(s.read(&s.member, &item).await["state"], "done", "{why}");
    }

    // Finished, then the order changes, then it is opened again.
    let (project, stages, item) = confirmed_by_the_lead(&s, false).await;
    s.hand_on(&item, s.member.id).await;
    assert_eq!(s.read(&s.member, &item).await["state"], "done");
    place(&project, &stages[3], 2).await;
    let path = format!("{item}/move");
    let body = json!({"stageId": stages[2]});
    let (status, answer) = s.call(&s.member, Method::POST, &path, body).await;
    if status != 403 {
        wrong.push(format!("opened again: past the old confirmation: {answer}"));
    } else {
        s.ok(
            &s.member,
            Method::POST,
            &path,
            json!({"stageId": stages[0]}),
        )
        .await;
        s.hand_on(&item, s.member.id).await;
        assert_eq!(s.stands(&project, &item).await, (2, true));
    }

    // An agent's stage for a while, then a person's again.
    let (project, stages, item) = confirmed_by_the_lead(&s, false).await;
    let confirm = format!("{project}/stages/{}", stages[3]);
    for handler in [
        json!({"kind": "any"}),
        json!({"kind": "person", "memberId": s.lead.id}),
    ] {
        s.ok(
            &s.lead,
            Method::PATCH,
            &confirm,
            json!({"handler": handler}),
        )
        .await;
    }
    s.hand_on(&item, s.member.id).await;
    if s.read(&s.member, &item).await["state"] != "open" {
        wrong.push("a person's again: the old confirmation came back".into());
    }

    // It waits, and another stage moves in front of it.
    let project = s.staffed().await;
    let stages = s.stages(&project).await;
    let item = s.waiting(&project).await;
    let step = s.read(&s.member, &item).await["flow"]["stepId"].take();
    let impact = format!("{project}/stages/{}/impact", stages[4]);
    for (query, want) in [("", [0, 0, 0, 1]), ("?position=4", [1, 1, 1, 0])] {
        let path = format!("{impact}{query}");
        let told = s.ok(&s.lead, Method::GET, &path, Value::Null).await;
        let told = ["standing", "waiting", "stops", "ahead"].map(|key| told[key].clone());
        assert_eq!(told, want.map(|n| json!(n)), "{query}");
    }
    place(&project, &stages[4], 4).await;
    let now = s.read(&s.member, &item).await;
    if now["flow"]["halt"] != "flow" {
        wrong.push(format!("waiting: not returned: {now}"));
    }
    let late = json!({"stepId": step, "decision": "pass"});
    let path = format!("{item}/confirm");
    let (status, answer) = s.call(&s.member, Method::POST, &path, late).await;
    if status != 409 {
        wrong.push(format!("waiting: passed over the stage in front: {answer}"));
    }

    // The pair: two stages before it change places among themselves, and it still counts.
    let (project, stages, item) = confirmed_by_the_lead(&s, false).await;
    place(&project, &stages[0], 2).await;
    s.hand_on(&item, s.member.id).await;
    assert_eq!(s.read(&s.member, &item).await["state"], "done");
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_flow_change_and_a_confirmation_at_once() {
    let s = Stage::new().await;
    for turn in 0..6 {
        let project = s.staffed().await;
        let item = s.waiting(&project).await;
        let stage = format!("{project}/stages/{}", s.stages(&project).await[3]);
        let step = s.read(&s.member, &item).await["flow"]["stepId"].take();
        let path = format!("{item}/confirm");
        let pass = s.call(
            &s.member,
            Method::POST,
            &path,
            json!({"stepId": step, "decision": "pass"}),
        );
        let removed = s.call(&s.lead, Method::DELETE, &stage, Value::Null);
        // Whoever is polled first usually wins, so both orders are asked for.
        let (pass, removed) = if turn % 2 == 0 {
            tokio::join!(pass, removed)
        } else {
            let (removed, pass) = tokio::join!(removed, pass);
            (pass, removed)
        };
        assert_eq!(removed.0, 200, "{removed:?}");
        let now = s.read(&s.lead, &item).await;
        assert_eq!(now["state"], "open");
        if pass.0 == 200 {
            assert_eq!(s.stands(&project, &item).await, (4, true), "{now}");
        } else {
            assert_eq!(code(&pass.1), "work_item_step_closed", "{pass:?}");
            assert_eq!(now["flow"]["halt"], "flow", "{now}");
        }
    }
    // A confirmation that waited for the project while its reviewer was changed does not land.
    let project = s.staffed().await;
    let item = s.waiting(&project).await;
    let step = s.read(&s.member, &item).await["flow"]["stepId"].take();
    let mut changing = s.su.begin().await.expect("begin");
    sqlx::query("SELECT 1 FROM project WHERE id = $1 FOR NO KEY UPDATE")
        .bind(id_of(&project))
        .execute(&mut *changing)
        .await
        .expect("hold the project");
    sqlx::query(
        "UPDATE work_item_step SET ended_at = now(), outcome = 'returned', ended_by_member_id = $2, \
                ended_via = 'app', reason_code = 'reviewer_changed' \
          WHERE work_item_id = $1 AND ended_at IS NULL",
    )
    .bind(s.item_id(&item).await)
    .bind(s.lead.id)
    .execute(&mut *changing)
    .await
    .expect("return it");
    let path = format!("{item}/confirm");
    let body = json!({"stepId": step, "decision": "pass"});
    let pressing = s.call(&s.member, Method::POST, &path, body);
    let committing = async {
        s.wait_for_a_lock_waiter().await;
        changing.commit().await.expect("commit");
    };
    let ((status, answer), ()) = tokio::join!(pressing, committing);
    assert_eq!((status, code(&answer)), (409, "work_item_step_closed"));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_three_tables_are_rls_forced_and_nobody_deletes() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let (item, _) = s.item(&s.member, &project, "일").await;
    for table in ["work_item_step", "work_item_need", "work_item_stage_choice"] {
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
    let id = s.item_id(&item).await;
    let elsewhere = seed_workspace(&s.su).await;
    for (ws, want) in [(s.ws, 1), (elsewhere, 0)] {
        let seen: i64 = momo_db::with_tenant_tx(&s.app, ws, move |conn| {
            Box::pin(async move {
                sqlx::query_scalar("SELECT count(*) FROM work_item_step WHERE work_item_id = $1")
                    .bind(id)
                    .fetch_one(conn)
                    .await
                    .map_err(momo_db::DbError::from)
            })
        })
        .await
        .expect("count");
        assert_eq!(seen, want);
    }
}

/// Past the router's door: a dead pool answers 500 to the one kind of session that is let through.
#[tokio::test]
async fn every_handler_refuses_anything_but_a_full_person_session() {
    use axum::routing::{get, post, put};
    use axum::{Extension, Router};
    use momo_auth::{Principal, PrincipalKind};
    use momo_server::auth::FullPersonSession;
    use momo_server::routes::{projects, work_item_steps as steps};

    let (ws, id) = (Uuid::from_u128(1), Uuid::from_u128(2));
    let http = reqwest::Client::new();
    for (kind, marker, want) in [
        (PrincipalKind::Human, false, 403),
        (PrincipalKind::Agent, true, 403),
        (PrincipalKind::WorkHost, true, 403),
        (PrincipalKind::Human, true, 500),
    ] {
        let pool = PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(200))
            .connect_lazy("postgres://nobody:nobody@127.0.0.1:1/nowhere")
            .expect("a lazy pool never dials");
        let mut app = Router::new()
            .route("/{ws}/w/accept", post(steps::accept))
            .route("/{ws}/w/{number}/steps", get(steps::list))
            .route("/{ws}/w/{number}/steps/{step}/redact", post(steps::redact))
            .route("/{ws}/w/{number}/confirm", post(steps::confirm))
            .route("/{ws}/w/{number}/next", post(steps::next))
            .route("/{ws}/w/{number}/move", post(steps::move_to))
            .route(
                "/{ws}/w/{number}/stages/{stage}",
                put(steps::choose_handler),
            )
            .route(
                "/{ws}/w/{number}/needs/{other}",
                put(steps::add_need).delete(steps::remove_need),
            )
            .route(
                "/{ws}/w/{number}/assignee/accept",
                post(steps::accept_assignment),
            )
            .route("/{ws}/p/{project}/stages", post(projects::create_stage))
            .route(
                "/{ws}/p/{project}/stages/{stage}",
                axum::routing::delete(projects::remove_stage),
            )
            .route(
                "/{ws}/p/{project}/stages/{stage}/impact",
                get(projects::stage_impact),
            )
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
        let app = app.with_state(state(pool).with_projects_enabled(true));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind an ephemeral port");
        let address = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        for (method, path, body) in [
            (
                Method::POST,
                "w/accept".to_string(),
                json!({"items": [{"number": 1, "textVersion": "x"}]}),
            ),
            (Method::GET, "w/1/steps".into(), Value::Null),
            (Method::POST, format!("w/1/steps/{id}/redact"), Value::Null),
            (
                Method::POST,
                "w/1/confirm".into(),
                json!({"stepId": id, "decision": "pass"}),
            ),
            (Method::POST, "w/1/next".into(), Value::Null),
            (Method::POST, "w/1/move".into(), json!({"stageId": id})),
            (
                Method::PUT,
                format!("w/1/stages/{id}"),
                json!({"handler": null}),
            ),
            (Method::PUT, "w/1/needs/2".into(), Value::Null),
            (Method::DELETE, "w/1/needs/2".into(), Value::Null),
            (
                Method::POST,
                "w/1/assignee/accept".into(),
                json!({"textVersion": "x"}),
            ),
            (
                Method::POST,
                format!("p/{id}/stages"),
                json!({"name": "x", "handler": {"kind": "any"}}),
            ),
            (Method::DELETE, format!("p/{id}/stages/{id}"), Value::Null),
            (
                Method::GET,
                format!("p/{id}/stages/{id}/impact"),
                Value::Null,
            ),
        ] {
            let mut request = http.request(method.clone(), format!("http://{address}/{ws}/{path}"));
            if !body.is_null() {
                request = request.json(&body);
            }
            let status = request.send().await.expect("request").status();
            assert_eq!(status, want, "{kind:?} marker={marker} {method} {path}");
        }
    }
}

// ---- 「업무가 나에게 왔을 때」 (#8202, ADR-0236 증보 #work-arrivals 가10) ----------------------------

impl Stage {
    /// What came to `who`, by the first page of their app's inbox.
    async fn arrivals(&self, who: &Person) -> Vec<Value> {
        let mut page = self.ok(who, Method::GET, "/inbox", Value::Null).await;
        match page["workArrivalsPending"].take() {
            Value::Null => Vec::new(),
            Value::Array(rows) if !rows.is_empty() => rows,
            other => panic!("left out when empty: {other}"),
        }
    }

    /// The row of `item` among them. An item stands in one inbox once, whatever it waits for there.
    async fn arrival(&self, who: &Person, item: &str) -> Option<Value> {
        let page = self.ok(who, Method::GET, "/inbox", Value::Null).await;
        let of = |key: &str| -> Vec<Value> {
            let rows = page[key].as_array().into_iter().flatten();
            rows.filter(|row| row["number"] == number_of(item))
                .cloned()
                .collect()
        };
        let mut came = of("workArrivalsPending");
        let stands = came.len() + of("workConfirmationsPending").len();
        assert!(stands <= 1, "{item} stands once: {page}");
        came.pop()
    }

    /// 「assigned by lead」, or nothing when no row of `item` stands.
    async fn came(&self, who: &Person, item: &str) -> String {
        let Some(row) = self.arrival(who, item).await else {
            return String::new();
        };
        let by = [
            ("owner", &self.owner),
            ("lead", &self.lead),
            ("member", &self.member),
            ("other", &self.other),
        ]
        .into_iter()
        .find(|(_, person)| row["byMemberId"] == json!(person.id));
        let by = by.map_or("nobody", |(name, _)| name);
        format!("{} by {by}", row["kind"].as_str().expect("kind"))
    }

    async fn assign(&self, who: &Person, item: &str, to: Uuid) {
        let path = format!("{item}/assignee");
        self.ok(who, Method::PUT, &path, json!({"memberId": to}))
            .await;
    }

    /// 「받기」 of the words `who` reads now.
    async fn accept(&self, who: &Person, item: &str) {
        let seen = self.read(who, item).await["flow"]["textVersion"].take();
        let path = format!("{item}/assignee/accept");
        self.ok(who, Method::POST, &path, json!({"textVersion": seen}))
            .await;
    }

    async fn change(&self, who: &Person, item: &str, words: Value) {
        self.ok(who, Method::PATCH, item, words).await;
    }

    async fn move_to(&self, who: &Person, item: &str, stage: &str) {
        let body = json!({"stageId": stage, "reason": "처음부터 다시 봐 주세요"});
        self.ok(who, Method::POST, &format!("{item}/move"), body)
            .await;
    }

    async fn make_lead(&self, project: &str, member: Uuid) {
        let path = format!("{project}/members/{member}");
        self.ok(&self.lead, Method::PATCH, &path, json!({"role": "lead"}))
            .await;
    }

    async fn remove_stage(&self, project: &str, stage: &str) {
        let path = format!("{project}/stages/{stage}");
        self.ok(&self.lead, Method::DELETE, &path, Value::Null)
            .await;
    }

    /// An item the lead made and gave to `member`.
    async fn given(&self, project: &str, title: &str) -> String {
        let (item, _) = self.item(&self.lead, project, title).await;
        self.assign(&self.lead, &item, self.member.id).await;
        item
    }

    /// A project the lead confirms in, and an item of `member` that the lead sent back there.
    async fn sent_back(&self) -> (String, String) {
        let project = self.staffed().await;
        self.reviewed_by(&project, self.lead.id, "continue").await;
        let item = self.waiting(&project).await;
        assert_eq!(self.confirm(&self.lead, &item, "return").await.0, 200);
        (project, item)
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn what_someone_gives_me_stands_until_i_accept_it() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    s.add(&s.lead, &project, s.other.id).await;
    let item = s.given(&project, "안내문 쓰기").await;
    let version = async || s.read(&s.member, &item).await["flow"]["textVersion"].take();
    let first = version().await;
    let mut want = json!({
        "kind": "assigned", "projectId": id_of(&project), "projectName": "결제 새로 짓기",
        "byMemberId": s.lead.id, "number": number_of(&item), "title": "안내문 쓰기",
        "hasDescription": false, "textVersion": first,
    });
    let row = s.arrival(&s.member, &item).await;
    assert_eq!(row, Some(want.clone()), "these keys only: no time");
    for who in [&s.lead, &s.other] {
        assert_eq!(s.came(who, &item).await, "", "told to the assignee alone");
    }

    // Rewritten since the row was read: its words are refused, and it stands with the new ones.
    s.change(&s.lead, &item, json!({"title": "초대장 쓰기"}))
        .await;
    let accept = format!("{item}/assignee/accept");
    let old = json!({"textVersion": first});
    let (status, answer) = s.call(&s.member, Method::POST, &accept, old).await;
    assert_eq!((status, code(&answer)), (409, "work_item_text_changed"));
    want["title"] = json!("초대장 쓰기");
    want["textVersion"] = version().await;
    assert_eq!(s.arrival(&s.member, &item).await, Some(want.clone()));
    let new = json!({"textVersion": want["textVersion"]});
    s.ok(&s.member, Method::POST, &accept, new).await;
    assert_eq!(s.came(&s.member, &item).await, "");

    let item = s.given(&project, "그만둘 일").await;
    let cancel = json!({"state": "cancelled"});
    s.ok(&s.lead, Method::POST, &format!("{item}/close"), cancel)
        .await;
    assert_eq!(s.came(&s.member, &item).await, "", "cancelled");
    // A proposal is nobody's work yet, whoever it names.
    let item = s.made_by_connection(s.lead.id, &project).await;
    s.assign(&s.lead, &item, s.member.id).await;
    assert_eq!(s.came(&s.member, &item).await, "", "a proposal");
    let seen = s.read(&s.lead, &item).await["flow"]["textVersion"].take();
    let taken = json!({"items": [{"number": number_of(&item), "textVersion": seen}]});
    s.ok(&s.lead, Method::POST, "/work-items/accept", taken)
        .await;
    assert_eq!(s.came(&s.member, &item).await, "assigned by lead");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn naming_the_same_assignee_again_gives_nothing() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    s.add(&s.lead, &project, s.other.id).await;
    s.make_lead(&project, s.other.id).await;
    let item = s.given(&project, "맡긴 일").await;
    s.assign(&s.member, &item, s.member.id).await;
    assert_eq!(
        s.came(&s.member, &item).await,
        "assigned by lead",
        "naming myself once more does not accept it"
    );

    let (item, _) = s.item(&s.member, &project, "내가 맡을 일").await;
    s.assign(&s.lead, &item, s.lead.id).await;
    let now = s.read(&s.lead, &item).await;
    assert_eq!(now["flow"]["assigneeAccepted"], false, "{now}");
    assert_eq!(s.came(&s.lead, &item).await, "", "I took it on myself");
    s.assign(&s.other, &item, s.lead.id).await;
    assert_eq!(s.came(&s.lead, &item).await, "", "I had it already");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn new_words_from_someone_else_are_mine_to_accept_again() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    s.add(&s.lead, &project, s.other.id).await;
    let (item, _) = s.item(&s.member, &project, "내 일").await;
    assert_eq!(s.came(&s.member, &item).await, "", "I made it");
    for (who, change, told) in [
        (
            &s.lead,
            json!({"title": "남이 고친 제목"}),
            "assigned by lead",
        ),
        (
            &s.lead,
            json!({"dueDate": "2027-01-05", "priority": "high"}),
            "",
        ),
        (&s.member, json!({"title": "내가 고친 제목"}), ""),
        (
            &s.lead,
            json!({"description": "남이 적은 설명"}),
            "assigned by lead",
        ),
    ] {
        s.change(who, &item, change.clone()).await;
        assert_eq!(s.came(&s.member, &item).await, told, "{change}");
        if !told.is_empty() {
            let row = s.arrival(&s.member, &item).await.expect("a row");
            let described = change.get("description").is_some();
            assert_eq!(row["hasDescription"], described, "{row}");
            assert_eq!(
                row.get("textVersion").is_none(),
                described,
                "a description the row does not show is not accepted from it: {row}"
            );
            s.accept(&s.member, &item).await;
        }
        assert_eq!(s.came(&s.member, &item).await, "");
    }

    // Not accepted yet: what is not new words from someone else changes neither the row nor whose it is.
    let item = s.given(&project, "맡긴 일").await;
    s.change(&s.other, &item, json!({"dueDate": "2027-01-06"}))
        .await;
    s.change(&s.member, &item, json!({"title": "내가 다듬은 제목"}))
        .await;
    assert_eq!(s.came(&s.member, &item).await, "assigned by lead");
    // The description alone, by another lead: the words to accept are theirs now, whoever gave the item.
    s.make_lead(&project, s.other.id).await;
    s.change(
        &s.other,
        &item,
        json!({"description": "다른 사람이 적은 설명"}),
    )
    .await;
    assert_eq!(s.came(&s.member, &item).await, "assigned by other");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_return_stands_with_its_reason_until_it_moves_on() {
    let s = Stage::new().await;
    let (project, item) = s.sent_back().await;
    let want = json!({
        "kind": "returned", "projectId": id_of(&project), "projectName": "결제 새로 짓기",
        "byMemberId": s.lead.id, "number": number_of(&item), "title": "결제 화면",
        "reason": "금액이 달라요",
    });
    assert_eq!(s.arrival(&s.member, &item).await, Some(want.clone()));
    s.read(&s.member, &item).await;
    s.steps(&s.member, &item).await;
    let row = s.arrival(&s.member, &item).await;
    assert_eq!(row, Some(want), "looking at it ends nothing");
    assert_eq!(s.came(&s.lead, &item).await, "", "not the one who sent it");

    // 「다음으로」 by hand, and sent back again to a stage the reviewer picked.
    let stages = s.stages(&project).await;
    s.move_to(&s.member, &item, &stages[3]).await;
    assert_eq!(s.came(&s.member, &item).await, "");
    s.move_to(&s.lead, &item, &stages[0]).await;
    let row = s.arrival(&s.member, &item).await.expect("a row");
    assert_eq!(row["kind"], "returned");
    assert_eq!(row["reason"], "처음부터 다시 봐 주세요");

    let step = s.steps(&s.member, &item).await[1]["id"].take();
    let redact = format!("{item}/steps/{}/redact", step.as_str().expect("id"));
    s.ok(&s.member, Method::POST, &redact, Value::Null).await;
    let (_, page) = s
        .raw(&s.member.jwt, Method::GET, "/inbox", Value::Null)
        .await;
    assert!(!page.contains("처음부터"), "{page}");
    let row = s.arrival(&s.member, &item).await.expect("it still stands");
    assert_eq!(row["kind"], "returned");
    assert!(row.get("reason").is_none(), "{row}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn what_i_or_the_server_sent_back_is_not_told() {
    let s = Stage::new().await;
    // Its assignee confirms.
    let project = s.staffed().await;
    s.add(&s.lead, &project, s.other.id).await;
    let item = s.waiting(&project).await;
    assert_eq!(s.confirm(&s.member, &item, "return").await.0, 200);
    assert_eq!(s.steps(&s.member, &item).await[1]["outcome"], "returned");
    assert_eq!(s.came(&s.member, &item).await, "", "I did it myself");

    let another_assignee = s.waiting(&project).await;
    s.assign(&s.lead, &another_assignee, s.other.id).await;
    let another_reviewer = s.waiting(&project).await;
    let stage = s.stages(&project).await[3].clone();
    let to_lead = json!({"handler": {"kind": "person", "memberId": s.lead.id}});
    let choice = format!("{another_reviewer}/stages/{stage}");
    s.ok(&s.lead, Method::PUT, &choice, to_lead).await;
    for item in [&another_assignee, &another_reviewer] {
        let before = &s.steps(&s.lead, item).await[1];
        assert_eq!(before["reasonCode"], "reviewer_changed", "{before}");
        for who in [&s.member, &s.other] {
            assert_eq!(s.came(who, item).await, "", "{item}");
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn sent_back_and_rewritten_is_one_row() {
    let s = Stage::new().await;
    let (_, item) = s.sent_back().await;
    let plain = s.arrival(&s.member, &item).await.expect("returned");
    for (change, described) in [
        (json!({"title": "결제 화면 다시"}), false),
        (json!({"description": "부가세까지 적어 주세요"}), true),
    ] {
        s.change(&s.lead, &item, change).await;
        let now = s.read(&s.member, &item).await;
        let mut want = plain.clone();
        want["title"] = now["title"].clone();
        let accepted = want.clone();
        want["hasDescription"] = json!(described);
        if !described {
            want["textVersion"] = now["flow"]["textVersion"].clone();
        }
        assert_eq!(s.arrival(&s.member, &item).await, Some(want));
        s.accept(&s.member, &item).await;
        let row = s.arrival(&s.member, &item).await;
        assert_eq!(row, Some(accepted), "accepted, and still to be redone");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_new_assignee_accepts_it_before_they_see_why_it_came_back() {
    let s = Stage::new().await;
    let (project, item) = s.sent_back().await;
    s.add(&s.lead, &project, s.other.id).await;
    s.add(&s.lead, &project, s.owner.id).await;
    s.make_lead(&project, s.owner.id).await;
    s.assign(&s.lead, &item, s.other.id).await;
    assert_eq!(s.came(&s.member, &item).await, "", "not theirs any more");
    assert_eq!(s.came(&s.other, &item).await, "assigned by lead");
    s.accept(&s.other, &item).await;
    let row = s.arrival(&s.other, &item).await.expect("a row");
    assert_eq!(row["kind"], "returned");
    assert_eq!(row["reason"], "금액이 달라요");

    // Someone who takes it on themselves was given nothing: the reason is there at once, and so is 「받기」. It
    // stays there when someone else rewrites the item before they accept it.
    s.assign(&s.owner, &item, s.owner.id).await;
    for title in ["결제 화면", "결제 화면 다시"] {
        s.change(&s.lead, &item, json!({"title": title})).await;
        let row = s.arrival(&s.owner, &item).await.expect("a row");
        assert_eq!(row["kind"], "returned", "{row}");
        assert_eq!(row["reason"], "금액이 달라요");
        assert_eq!(row["title"], title);
        assert_eq!(row["hasDescription"], false, "{row}");
        assert!(row["textVersion"].is_string(), "{row}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_reason_outlives_a_change_of_the_flow() {
    let s = Stage::new().await;
    let (project, item) = s.sent_back().await;
    let waits = s.waiting(&project).await;
    let stages = s.stages(&project).await;
    // The stage it was sent back to is taken out, then the one the other waits on.
    s.remove_stage(&project, &stages[2]).await;
    s.remove_stage(&project, &stages[3]).await;
    for item in [&item, &waits] {
        assert_eq!(s.read(&s.lead, item).await["flow"]["halt"], "flow");
        assert_eq!(s.came(&s.member, item).await, "", "stopped, it is no turn");
        s.move_to(&s.lead, item, &stages[1]).await;
        let before = &s.steps(&s.lead, item).await[1];
        assert_eq!(before["reasonCode"], "flow_changed", "{before}");
    }
    let row = s.arrival(&s.member, &item).await.expect("a row");
    assert_eq!(row["kind"], "returned");
    assert_eq!(row["reason"], "금액이 달라요");
    assert_eq!(s.came(&s.member, &waits).await, "", "only the server did");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn going_on_is_not_a_return() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    s.reviewed_by(&project, s.lead.id, "continue").await;
    let stages = s.stages(&project).await;
    let quiet = async |item: &str, why: &str| {
        assert_eq!(s.came(&s.member, item).await, "", "{why}");
    };
    let pass = async |item: &str| {
        assert_eq!(s.confirm(&s.lead, item, "pass").await.0, 200);
    };
    let item = s.waiting(&project).await;
    quiet(&item, "it waits for the lead").await;
    pass(&item).await;
    quiet(&item, "confirmed: the next stage").await;
    s.move_to(&s.lead, &item, &stages[2]).await;
    quiet(&item, "moved between two agent stages").await;
    s.hand_on(&item, s.member.id).await;
    pass(&item).await;
    s.hand_on(&item, s.member.id).await;
    assert_eq!(s.read(&s.lead, &item).await["state"], "done");
    s.move_to(&s.lead, &item, &stages[0]).await;
    assert_eq!(s.read(&s.lead, &item).await["state"], "open");
    quiet(&item, "opened again").await;

    s.reviewed_by(&project, s.lead.id, "ask").await;
    let item = s.waiting(&project).await;
    pass(&item).await;
    assert_eq!(s.read(&s.lead, &item).await["flow"]["halt"], "ask");
    quiet(&item, "it waits for 「다음으로」").await;

    // A confirmation put in front while it waits opens before the stage it is sent back to.
    let item = s.waiting(&project).await;
    let gate = json!({"name": "보안 확인", "position": 1,
                      "handler": {"kind": "person", "memberId": s.lead.id}});
    s.ok(&s.lead, Method::POST, &format!("{project}/stages"), gate)
        .await;
    assert_eq!(s.confirm(&s.lead, &item, "return").await.0, 200);
    assert_eq!(s.stands(&project, &item).await, (1, true));
    quiet(&item, "the new confirmation comes first").await;
    pass(&item).await;
    assert_eq!(s.stands(&project, &item).await, (2, true));
    quiet(&item, "confirmed since").await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn my_turn_comes_first_and_a_stopped_item_still_stands() {
    let s = Stage::new().await;
    let project = s.staffed().await;
    let turn = s.given(&project, "내가 확인할 일").await;
    assert_eq!(s.came(&s.member, &turn).await, "assigned by lead");
    for _ in 0..3 {
        s.hand_on(&turn, s.member.id).await;
    }
    let now = s.read(&s.member, &turn).await;
    assert_eq!(now["flow"]["assigneeAccepted"], false, "{now}");
    let page = s.ok(&s.member, Method::GET, "/inbox", Value::Null).await;
    let turns = page["workConfirmationsPending"].as_array().expect("turns");
    assert_eq!(numbers(turns), [number_of(&turn)]);
    assert_eq!(s.came(&s.member, &turn).await, "", "to confirm it");

    // No step is open on it.
    let stopped = s.given(&project, "멈출 일").await;
    let first = s.stages(&project).await[0].clone();
    s.remove_stage(&project, &first).await;
    assert_eq!(s.read(&s.member, &stopped).await["flow"]["halt"], "flow");
    assert_eq!(s.came(&s.member, &stopped).await, "assigned by lead");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_projects_come_last_and_no_other_number_counts_them() {
    let s = Stage::new().await;
    let quiet = s.ok(&s.member, Method::GET, "/inbox", Value::Null).await;
    let (project, _) = s.sent_back().await;
    s.given(&project, "맡긴 일").await;
    // Put in after both, so only the rule puts it last.
    s.staffed().await;
    let page = s.ok(&s.member, Method::GET, "/inbox", Value::Null).await;
    let rows = s.arrivals(&s.member).await;
    let kinds: Vec<&Value> = rows.iter().map(|row| &row["kind"]).collect();
    assert_eq!(kinds, ["assigned", "returned", "joined", "joined"]);
    assert_eq!(
        rows[3]["projectId"],
        json!(id_of(&project)),
        "newest first in each"
    );
    for key in ["todoCount", "unreadCount"] {
        assert_eq!(page[key], quiet[key], "{key}");
    }
    s.ok(&s.member, Method::POST, "/inbox/read-all", Value::Null)
        .await;
    assert_eq!(s.arrivals(&s.member).await, rows, "「모두 읽음」 ends none");

    let cursor = momo_messaging::InboxCursor {
        created_at: chrono::Utc::now(),
        id: Uuid::new_v4(),
    };
    let next = format!("/inbox?cursor={}", cursor.encode());
    let next = s.ok(&s.member, Method::GET, &next, Value::Null).await;
    assert!(next.get("workArrivalsPending").is_none(), "first page only");
    for _ in 0..20 {
        s.given(&project, "더 맡긴 일").await;
    }
    let rows = s.arrivals(&s.member).await;
    assert_eq!(rows.len(), 20, "one screenful");
    assert!(rows.iter().all(|row| row["kind"] == "assigned"), "{rows:?}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn what_came_is_told_to_me_in_the_app_alone() {
    let s = Stage::new().await;
    let every_scope = developer_token(&s, s.member.id).await;
    let no_work = developer_token_with(
        &s,
        s.member.id,
        &["dev:channels:read", "dev:messages:read", "dev:inbox:read"],
    )
    .await;
    let agent = agent_bearer(&s).await;
    let doors = [&every_scope, &no_work, &agent];
    let read = async |who: &str| s.raw(who, Method::GET, "/inbox", Value::Null).await;
    let mut before = Vec::new();
    for door in doors {
        before.push(read(door).await);
    }
    assert_eq!([before[0].0, before[1].0], [200, 200], "{before:?}");

    let (project, _) = s.sent_back().await;
    s.given(&project, "맡긴 일").await;
    let kinds = async || -> Vec<Value> {
        let rows = s.arrivals(&s.member).await;
        rows.iter().map(|row| row["kind"].clone()).collect()
    };
    let all = ["assigned", "returned", "joined"];
    assert_eq!(kinds().await, all);
    for (door, before) in doors.into_iter().zip(&before) {
        assert_eq!(&read(door).await, before, "the same bytes");
    }
    for who in [&s.owner, &s.other] {
        let rows = s.arrivals(who).await;
        assert!(rows.is_empty(), "no seat, an admin or not: {rows:?}");
    }

    // Everything that ends the seeing ends all three, and what gives it back brings them back.
    let role = async |role: &str| {
        let path = format!("/members/{}/role", s.member.id);
        s.ok(&s.owner, Method::PATCH, &path, json!({"role": role}))
            .await;
    };
    role("guest").await;
    assert!(kinds().await.is_empty(), "a guest");
    role("member").await;
    assert_eq!(kinds().await, all);
    let status = async |status: &str| {
        sqlx::query("UPDATE member SET status = $2::member_status WHERE id = $1")
            .bind(s.member.id)
            .bind(status)
            .execute(&s.su)
            .await
            .expect("status");
    };
    status("suspended").await;
    let (refused, answer) = read(&s.member.jwt).await;
    assert!(refused >= 400 && !answer.contains("맡긴 일"), "{answer}");
    status("active").await;
    let seat = format!("{project}/members/{}", s.member.id);
    s.ok(&s.lead, Method::DELETE, &seat, Value::Null).await;
    assert!(kinds().await.is_empty(), "taken out");
    s.add(&s.lead, &project, s.member.id).await;
    assert_eq!(kinds().await, all);
    let archive = json!({"state": "archived"});
    s.ok(&s.lead, Method::PATCH, &project, archive).await;
    assert!(kinds().await.is_empty(), "archived");
}
