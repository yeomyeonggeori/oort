//! #6175 (ADR-0227 D9) — sign in by workspace name (slug), without the login door telling
//! anyone whether a name, an address or an account exists, under one attempt budget.
//!
//! Real router on an ephemeral port, the server on the `momo_app` (NOBYPASSRLS) pool, fixtures
//! seeded by the superuser. Every test seeds its own random workspaces and addresses.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `a_name_an_id_and_blank_each_sign_in` | a name (any case, padded) → 200 in that workspace; its id → 200; blank → the default workspace; a deleted workspace's name answers as an unknown name; the switch off → a name is the old 400 and the id still works | the lookup, the lower-casing, the switch |
//! | `three_failures_answer_alike` | unknown name · a name without this address's account · wrong password: the same status, body bytes and headers (the clock's `date` aside) | any branch that tells the three apart |
//! | `every_path_compares_one_password` | name · id · blank paths, with no account, wrong, right, unknown name, stored hashes bcrypt would not run on, and an empty password: exactly one bcrypt comparison each (in a database of its own) | the decoy comparison is skipped for a missing or unusable hash or an empty password |
//! | `a_name_no_workspace_has_signs_nobody_in` | a name no workspace has never issues a session or a 403 — even when the tenant such a login runs on holds an active and a suspended account with that address and password: the wrong password's 401, and no token row (in a database of its own) | the answer follows the rows the placeholder tenant holds instead of the lookup that missed |
//! | `a_name_and_its_id_are_one_budget` | the budget spent by id is spent for the name, the one spent by name is spent for the id, and the one spent blank is spent for the default workspace's name | the name path keyed apart from the id path |
//! | `the_budget_does_not_care_whether_the_name_exists` | five attempts then 429, for an unknown name and for an existing one, a right password included, with no caller address known | the account axis, counting only wrong passwords, a budget keyed by existence |
//! | `the_budget_is_spent_before_the_membership_lock` | five attempts that end in 503 (lock taken) spend the budget; the sixth is 429 with the right password | the budget is spent after the lock |
//! | `one_budget_whatever_the_spelling_of_the_address` | upper case · surrounding space · non-ASCII upper case: one budget each | the key is built from the address as typed, or normalised outside SQL |
//! | `the_window_does_not_go_under_a_minute` | with the shared window at one second, the spent budget is still spent two seconds on | the floor |
//! | `a_failing_address_is_turned_away` | thirty failures from one forwarded address → 429 for a fresh account from that address; another address is not | the address axis |
//! | `the_name_and_the_address_stay_out_of_the_logs` | at TRACE, across 401 · 429 · 400 · 200, neither a typed name nor a typed address appears | a log line that prints the request |
//!
//! Isolated database only:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test login_by_workspace_name_pg -- --ignored --test-threads=1
//! ```

use std::io::{self, Write};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};

use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_server::config::RateLimitConfig;
use momo_server::{build_app, AppState};
use serde_json::{json, Value};
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::util::SubscriberInitExt;
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "login-by-name-conformance-app-signing-secret";
const RIGHT: &str = "login-by-name-right-password";
const WRONG: &str = "login-by-name-wrong-password";
/// `DEMO_WORKSPACE_ID` — where a login that names no workspace lands.
const DEMO_WORKSPACE: Uuid = Uuid::from_u128(0x0000_0000_0000_7000_8000_0000_0000_0001);
/// `LOGIN_PLACEHOLDER_WORKSPACE_ID` — the tenant a login by a name no workspace has runs on.
const PLACEHOLDER_WORKSPACE: Uuid = Uuid::from_u128(0x0000_0000_0000_0000_8000_0000_0000_6175);

fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("set DATABASE_URL to a pgvector/pg18 superuser DB")
}

fn momo_app_password() -> String {
    std::env::var("MOMO_APP_PASSWORD").unwrap_or_else(|_| "momo_app_dev_pw".to_string())
}

async fn superuser_pool() -> PgPool {
    superuser_pool_at(&database_url()).await
}

async fn superuser_pool_at(url: &str) -> PgPool {
    PgPoolOptions::new()
        .max_connections(4)
        .connect(url)
        .await
        .expect("connect to conformance DB as superuser")
}

async fn momo_app_pool() -> PgPool {
    momo_app_pool_at(&database_url()).await
}

async fn momo_app_pool_at(url: &str) -> PgPool {
    let options: PgConnectOptions = url
        .parse()
        .expect("DATABASE_URL parses as a postgres connect string");
    let options = options.username("momo_app").password(&momo_app_password());
    PgPoolOptions::new()
        .max_connections(8)
        .connect_with(options)
        .await
        .expect("connect as momo_app (run bootstrap_roles.sql first)")
}

fn resolve_psql() -> PathBuf {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("psql");
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    for candidate in [
        "/opt/homebrew/opt/libpq/bin/psql",
        "/usr/local/opt/libpq/bin/psql",
    ] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return path;
        }
    }
    panic!("psql client not found on PATH or Homebrew libpq locations");
}

fn ensure_schema_and_roles() {
    static READY: Mutex<bool> = Mutex::new(false);
    let mut ready = READY.lock().unwrap();
    if *ready {
        return;
    }
    apply_schema_and_roles(&database_url());
    *ready = true;
}

/// One database at a time: the migrations and `bootstrap_roles.sql` alter cluster-wide roles,
/// and two databases doing that at once collide.
fn apply_schema_and_roles(url: &str) {
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _turn = ONE_AT_A_TIME
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    run_migrations(url, &default_migrations_dir(), SeedMode::None).expect("apply all migrations");
    let path = PathBuf::from(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql/bootstrap_roles.sql"
    ));
    let status = Command::new(resolve_psql())
        .arg(url)
        .args(["-v", "ON_ERROR_STOP=1"])
        .arg("--no-psqlrc")
        .arg("--quiet")
        .arg("--single-transaction")
        .arg("-f")
        .arg(path)
        .status()
        .expect("spawn psql for bootstrap_roles.sql");
    assert!(status.success(), "bootstrap_roles.sql failed to apply");
}

/// A database of its own, for a test that changes what every login in its database sees (a
/// swapped function, a tenant on the placeholder id): made from the superuser URL, migrated and
/// bootstrapped, dropped by [`OwnDatabase::drop_now`].
struct OwnDatabase {
    name: String,
    url: String,
}

impl OwnDatabase {
    async fn create(label: &str) -> OwnDatabase {
        ensure_schema_and_roles();
        let name = format!(
            "login6175_{label}_{}",
            &Uuid::new_v4().simple().to_string()[..10]
        );
        sqlx::query(&format!("CREATE DATABASE {name}"))
            .execute(&superuser_pool().await)
            .await
            .expect("create a database of its own");
        let url = own_database_url(&name);
        let migrate_url = url.clone();
        tokio::task::spawn_blocking(move || apply_schema_and_roles(&migrate_url))
            .await
            .expect("migrate the database of its own");
        OwnDatabase { name, url }
    }

    async fn drop_now(self) {
        sqlx::query(&format!(
            "DROP DATABASE IF EXISTS {} WITH (FORCE)",
            self.name
        ))
        .execute(&superuser_pool().await)
        .await
        .expect("drop the database of its own");
    }
}

/// `DATABASE_URL` with its database name swapped for `name`.
fn own_database_url(name: &str) -> String {
    let base = database_url();
    let (head, tail) = base.split_once("://").expect("a postgres URL");
    let (authority, rest) = tail.split_once('/').unwrap_or((tail, ""));
    let query = rest.split_once('?').map(|(_, query)| format!("?{query}"));
    format!("{head}://{authority}/{name}{}", query.unwrap_or_default())
}

async fn start(state: AppState) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind momo-server");
    let address: SocketAddr = listener.local_addr().expect("server address");
    let app = build_app(state);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{address}")
}

async fn server(config: RateLimitConfig) -> String {
    server_with(config, true).await
}

async fn server_with(config: RateLimitConfig, by_name: bool) -> String {
    server_on(momo_app_pool().await, config, by_name).await
}

async fn server_on(pool: PgPool, config: RateLimitConfig, by_name: bool) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_rate_limit(config)
    .with_login_by_workspace_name(by_name);
    start(state).await
}

struct Workspace {
    id: Uuid,
    slug: String,
}

async fn seed_workspace(su: &PgPool, label: &str) -> Workspace {
    let id = Uuid::new_v4();
    let slug = format!("{label}-{}", &id.simple().to_string()[..10]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(id)
        .bind(&slug)
        .execute(su)
        .await
        .expect("seed workspace");
    Workspace { id, slug }
}

/// What a seeded account's `password_hash` holds.
#[derive(Clone, Copy)]
enum Stored {
    Right,
    Null,
    Empty,
    Malformed,
}

/// One human in `workspace`, `active`, with an address of the given local part. Returns the
/// stored (lower-case) address.
async fn seed_account(su: &PgPool, workspace: Uuid, local: &str, stored: Stored) -> String {
    let member = Uuid::new_v4();
    let email = format!(
        "{local}-{}@login-name.test",
        &member.simple().to_string()[..10]
    );
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(member)
    .bind(workspace)
    .bind(member.to_string())
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role)",
    )
    .bind(workspace)
    .bind(member)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    let kind = match stored {
        Stored::Right => "right",
        Stored::Null => "null",
        Stored::Empty => "empty",
        Stored::Malformed => "malformed",
    };
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, CASE $5::text \
                   WHEN 'right' THEN momo_password_hash($4::text) \
                   WHEN 'empty' THEN '' \
                   WHEN 'malformed' THEN 'not-a-bcrypt-hash' \
                   ELSE NULL END)",
    )
    .bind(member)
    .bind(workspace)
    .bind(&email)
    .bind(RIGHT)
    .bind(kind)
    .execute(su)
    .await
    .expect("seed human");
    email
}

/// The default workspace, made if this database does not have it yet.
async fn ensure_demo_workspace(su: &PgPool) {
    sqlx::query(
        "INSERT INTO workspace (id, slug, name) VALUES ($1, 'demo-6175', 'demo') \
         ON CONFLICT DO NOTHING",
    )
    .bind(DEMO_WORKSPACE)
    .execute(su)
    .await
    .expect("seed the default workspace");
}

struct Answer {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Answer {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    /// Every header but the clock's.
    fn headers_but_date(&self) -> Vec<(String, String)> {
        self.headers
            .iter()
            .filter(|(name, _)| name != "date")
            .cloned()
            .collect()
    }
}

async fn login_from(
    http: &reqwest::Client,
    base: &str,
    forwarded: Option<&str>,
    workspace: Option<&str>,
    email: &str,
    password: &str,
) -> Answer {
    let mut body = json!({ "email": email, "password": password });
    if let Some(workspace) = workspace {
        body["workspace"] = json!(workspace);
    }
    let mut request = http.post(format!("{base}/v1/auth/login")).json(&body);
    if let Some(forwarded) = forwarded {
        request = request.header("x-forwarded-for", forwarded);
    }
    let response = request.send().await.expect("POST /v1/auth/login");
    let status = response.status().as_u16();
    let mut headers: Vec<(String, String)> = response
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().to_string(),
                value.to_str().unwrap_or("").to_string(),
            )
        })
        .collect();
    headers.sort();
    let body = response.bytes().await.expect("body").to_vec();
    Answer {
        status,
        headers,
        body,
    }
}

async fn login(
    http: &reqwest::Client,
    base: &str,
    workspace: Option<&str>,
    email: &str,
    password: &str,
) -> Answer {
    login_from(http, base, None, workspace, email, password).await
}

fn a_name_nobody_has() -> String {
    format!("nobody-{}", &Uuid::new_v4().simple().to_string()[..12])
}

// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_name_an_id_and_blank_each_sign_in() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    ensure_demo_workspace(&su).await;
    let ws = seed_workspace(&su, "dawn").await;
    let email = seed_account(&su, ws.id, "kim", Stored::Right).await;
    let in_demo = seed_account(&su, DEMO_WORKSPACE, "kim-demo", Stored::Right).await;
    let base = server(RateLimitConfig::default()).await;
    let http = reqwest::Client::new();

    for typed in [
        ws.slug.clone(),
        ws.slug.to_uppercase(),
        format!("  {}\t", ws.slug),
    ] {
        let answer = login(&http, &base, Some(&typed), &email, RIGHT).await;
        assert_eq!(answer.status, 200, "{typed:?}: {}", answer.text());
        assert_eq!(
            answer.json()["member"]["workspaceId"],
            json!(ws.id.to_string()),
            "{typed:?} signs into the workspace it names"
        );
    }
    let by_id = login(&http, &base, Some(&ws.id.to_string()), &email, RIGHT).await;
    assert_eq!(by_id.status, 200, "{}", by_id.text());
    assert_eq!(
        by_id.json()["member"]["workspaceId"],
        json!(ws.id.to_string())
    );

    let blank = login(&http, &base, None, &in_demo, RIGHT).await;
    assert_eq!(blank.status, 200, "{}", blank.text());
    assert_eq!(
        blank.json()["member"]["workspaceId"],
        json!(DEMO_WORKSPACE.to_string())
    );

    // A deleted workspace's name is a name no workspace has.
    let gone = seed_workspace(&su, "gone").await;
    let gone_email = seed_account(&su, gone.id, "kim", Stored::Right).await;
    sqlx::query("UPDATE workspace SET deleted_at = now() WHERE id = $1")
        .bind(gone.id)
        .execute(&su)
        .await
        .expect("delete workspace");
    let deleted = login(&http, &base, Some(&gone.slug), &gone_email, RIGHT).await;
    let unknown = login(&http, &base, Some(&a_name_nobody_has()), &gone_email, RIGHT).await;
    assert_eq!(deleted.status, 401, "{}", deleted.text());
    assert_eq!(deleted.body, unknown.body);

    // The switch off: a name is the 400 it was before names were read; the id still works.
    let off = server_with(RateLimitConfig::default(), false).await;
    let refused = login(&http, &off, Some(&ws.slug), &email, RIGHT).await;
    assert_eq!(refused.status, 400, "{}", refused.text());
    assert_eq!(
        refused.json()["error"]["message"],
        json!("workspace must be a workspace id (uuid), or omitted to use the default workspace")
    );
    let still = login(&http, &off, Some(&ws.id.to_string()), &email, RIGHT).await;
    assert_eq!(still.status, 200, "{}", still.text());
}

/// I-10: the three failures a name can meet are one answer — status, body bytes, headers.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn three_failures_answer_alike() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "alike").await;
    let email = seed_account(&su, ws.id, "kim", Stored::Right).await;
    let elsewhere = seed_workspace(&su, "elsewhere").await;
    let not_here = seed_account(&su, elsewhere.id, "lee", Stored::Right).await;
    let base = server(RateLimitConfig::default()).await;
    let http = reqwest::Client::new();

    let unknown_name = login(&http, &base, Some(&a_name_nobody_has()), &email, RIGHT).await;
    let no_account_here = login(&http, &base, Some(&ws.slug), &not_here, RIGHT).await;
    let wrong_password = login(&http, &base, Some(&ws.slug), &email, WRONG).await;

    assert_eq!(wrong_password.status, 401, "{}", wrong_password.text());
    for (case, answer) in [
        ("a name no workspace has", &unknown_name),
        ("a name without this address's account", &no_account_here),
    ] {
        assert_eq!(answer.status, wrong_password.status, "{case}");
        assert_eq!(
            answer.body,
            wrong_password.body,
            "{case}: {}",
            answer.text()
        );
        assert_eq!(
            answer.headers_but_date(),
            wrong_password.headers_but_date(),
            "{case}"
        );
        assert_eq!(
            answer.headers.len(),
            wrong_password.headers.len(),
            "{case}: the same headers, the clock's included"
        );
    }
}

/// The comparison counter: the test database's `momo_password_verify` is swapped for one
/// that does the same and counts each bcrypt run it makes. Restored when dropped.
struct CountedComparisons {
    su: PgPool,
}

impl CountedComparisons {
    async fn install(su: &PgPool) -> Self {
        for statement in [
            "CREATE SEQUENCE IF NOT EXISTS login6175_bcrypt_runs",
            "GRANT USAGE ON SEQUENCE login6175_bcrypt_runs TO momo_app",
            r#"CREATE OR REPLACE FUNCTION momo_password_verify(raw_password text, stored_hash text)
               RETURNS boolean LANGUAGE plpgsql VOLATILE AS $f$
               BEGIN
                 IF raw_password IS NULL OR raw_password = '' THEN RETURN false; END IF;
                 IF stored_hash IS NULL OR stored_hash = '' THEN RETURN false; END IF;
                 IF stored_hash !~ '^\$2[abxy]?\$[0-9]{2}\$[./A-Za-z0-9]{53}$' THEN RETURN false; END IF;
                 PERFORM nextval('login6175_bcrypt_runs');
                 RETURN crypt(raw_password, stored_hash) = stored_hash;
               END $f$"#,
        ] {
            sqlx::query(statement)
                .execute(su)
                .await
                .expect("install the comparison counter");
        }
        CountedComparisons { su: su.clone() }
    }

    async fn runs(&self) -> i64 {
        sqlx::query_scalar(
            "SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM login6175_bcrypt_runs",
        )
        .fetch_one(&self.su)
        .await
        .expect("read the counter")
    }

    async fn restore(self) {
        sqlx::query(
            r#"CREATE OR REPLACE FUNCTION momo_password_verify(raw_password text, stored_hash text)
               RETURNS boolean LANGUAGE sql STABLE AS $f$
                 SELECT CASE
                   WHEN raw_password IS NULL OR raw_password = '' THEN false
                   WHEN stored_hash IS NULL OR stored_hash = '' THEN false
                   WHEN stored_hash !~ '^\$2[abxy]?\$[0-9]{2}\$[./A-Za-z0-9]{53}$' THEN false
                   ELSE crypt(raw_password, stored_hash) = stored_hash
                 END;
               $f$"#,
        )
        .execute(&self.su)
        .await
        .expect("restore momo_password_verify");
    }
}

/// ADR-0227 D9: on every path, with or without an account, exactly one bcrypt comparison —
/// against the stored hash or against the decoy. (Time is not measured: runtime-unverified.)
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn every_path_compares_one_password() {
    // Its own database: the counter swaps `momo_password_verify` for every login in it, and
    // another test's logins must neither be counted here nor run on the swapped function.
    let own = OwnDatabase::create("count").await;
    let su = superuser_pool_at(&own.url).await;
    ensure_demo_workspace(&su).await;
    let ws = seed_workspace(&su, "once").await;
    let right = seed_account(&su, ws.id, "right", Stored::Right).await;
    let sso = seed_account(&su, ws.id, "sso", Stored::Null).await;
    let empty = seed_account(&su, ws.id, "empty", Stored::Empty).await;
    let malformed = seed_account(&su, ws.id, "malformed", Stored::Malformed).await;
    let base = server_on(
        momo_app_pool_at(&own.url).await,
        RateLimitConfig::default(),
        true,
    )
    .await;
    let http = reqwest::Client::new();
    // Make the decoy before counting (one hash per process, by `momo_password_hash`).
    login(&http, &base, None, "warm-up@login-name.test", WRONG).await;

    let counter = CountedComparisons::install(&su).await;
    let slug = ws.slug.as_str();
    let id = ws.id.to_string();
    let nobody = a_name_nobody_has();
    let unknown_id = Uuid::new_v4().to_string();
    let cases: Vec<(&str, Option<&str>, String, &str, u16)> = vec![
        (
            "name, no account",
            Some(slug),
            "none-1@login-name.test".into(),
            WRONG,
            401,
        ),
        (
            "name, wrong password",
            Some(slug),
            right.clone(),
            WRONG,
            401,
        ),
        (
            "name, right password",
            Some(slug),
            right.clone(),
            RIGHT,
            200,
        ),
        (
            "name, stored hash NULL",
            Some(slug),
            sso.clone(),
            RIGHT,
            401,
        ),
        (
            "name, stored hash empty",
            Some(slug),
            empty.clone(),
            RIGHT,
            401,
        ),
        (
            "name, stored hash malformed",
            Some(slug),
            malformed.clone(),
            RIGHT,
            401,
        ),
        (
            "a name nobody has",
            Some(nobody.as_str()),
            right.clone(),
            RIGHT,
            401,
        ),
        (
            "id, no account",
            Some(id.as_str()),
            "none-2@login-name.test".into(),
            WRONG,
            401,
        ),
        (
            "id, wrong password",
            Some(id.as_str()),
            right.clone(),
            WRONG,
            401,
        ),
        (
            "an id nobody has",
            Some(unknown_id.as_str()),
            right.clone(),
            RIGHT,
            401,
        ),
        (
            "blank, no account",
            None,
            "none-3@login-name.test".into(),
            WRONG,
            401,
        ),
        ("name, empty password", Some(slug), right.clone(), "", 401),
        (
            "id, empty password",
            Some(id.as_str()),
            right.clone(),
            "",
            401,
        ),
        (
            "blank, empty password",
            None,
            "none-4@login-name.test".into(),
            "",
            401,
        ),
    ];
    let mut failures = Vec::new();
    for (case, workspace, email, password, status) in &cases {
        let before = counter.runs().await;
        let answer = login(&http, &base, *workspace, email, password).await;
        let after = counter.runs().await;
        if answer.status != *status || after - before != 1 {
            failures.push(format!(
                "{case}: status {} (want {status}), comparisons {}",
                answer.status,
                after - before
            ));
        }
    }
    counter.restore().await;
    su.close().await;
    own.drop_now().await;
    assert!(failures.is_empty(), "{failures:#?}");
}

/// ADR-0227 D9: a login by a name no workspace has runs on the placeholder tenant and can never
/// end anywhere but the wrong password's 401 — not if that tenant holds an account with the very
/// address and password typed, active (no session, no token row) or suspended (no 403). Its own
/// database, because it makes the placeholder id a real workspace.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_name_no_workspace_has_signs_nobody_in() {
    let own = OwnDatabase::create("placeholder").await;
    let su = superuser_pool_at(&own.url).await;
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, 'placeholder-6175', 'p')")
        .bind(PLACEHOLDER_WORKSPACE)
        .execute(&su)
        .await
        .expect("a workspace on the placeholder id");
    let active = seed_account(&su, PLACEHOLDER_WORKSPACE, "active", Stored::Right).await;
    let suspended = seed_account(&su, PLACEHOLDER_WORKSPACE, "suspended", Stored::Right).await;
    sqlx::query(
        "UPDATE member SET status = 'suspended' \
          WHERE id = (SELECT member_id FROM human WHERE email = $1)",
    )
    .bind(&suspended)
    .execute(&su)
    .await
    .expect("suspend one");
    let base = server_on(
        momo_app_pool_at(&own.url).await,
        RateLimitConfig::default(),
        true,
    )
    .await;
    let http = reqwest::Client::new();
    // The tenant is real: its id signs the active account in.
    let by_id = login(
        &http,
        &base,
        Some(&PLACEHOLDER_WORKSPACE.to_string()),
        &active,
        RIGHT,
    )
    .await;
    assert_eq!(by_id.status, 200, "the fixture: {}", by_id.text());
    let tokens = |email: String| {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM token \
                  WHERE actor_member_id = (SELECT member_id FROM human WHERE email = $1)",
            )
            .bind(email)
            .fetch_one(&su)
            .await
            .expect("count token rows")
        }
    };
    let before = tokens(active.clone()).await;
    assert!(before > 0, "the count reads the rows a sign-in writes");

    let wrong = login(&http, &base, Some(&a_name_nobody_has()), &active, WRONG).await;
    assert_eq!(wrong.status, 401, "{}", wrong.text());
    for (case, email) in [("active", &active), ("suspended", &suspended)] {
        let answer = login(&http, &base, Some(&a_name_nobody_has()), email, RIGHT).await;
        assert_eq!(answer.status, 401, "{case}: {}", answer.text());
        assert_eq!(answer.body, wrong.body, "{case}");
        assert_eq!(
            answer.headers_but_date(),
            wrong.headers_but_date(),
            "{case}"
        );
    }
    assert_eq!(
        tokens(active.clone()).await,
        before,
        "no token row for a login by a name no workspace has"
    );
    assert_eq!(tokens(suspended.clone()).await, 0);
    su.close().await;
    own.drop_now().await;
}

/// ADR-0227 D9: a workspace's name, its id and (for the default workspace) the blank box are
/// one budget per account — the path does not buy a second one, in either direction.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_name_and_its_id_are_one_budget() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    ensure_demo_workspace(&su).await;
    let demo_slug: String = sqlx::query_scalar("SELECT slug FROM workspace WHERE id = $1")
        .bind(DEMO_WORKSPACE)
        .fetch_one(&su)
        .await
        .expect("the default workspace's name");
    let ws = seed_workspace(&su, "onebudget").await;
    let by_id_first = seed_account(&su, ws.id, "idfirst", Stored::Right).await;
    let by_name_first = seed_account(&su, ws.id, "namefirst", Stored::Right).await;
    let blank_first = seed_account(&su, DEMO_WORKSPACE, "blankfirst", Stored::Right).await;
    let base = server(RateLimitConfig::default()).await;
    let http = reqwest::Client::new();
    let id = ws.id.to_string();

    for (case, spend, then, email) in [
        (
            "id, then name",
            Some(id.as_str()),
            Some(ws.slug.as_str()),
            &by_id_first,
        ),
        (
            "name, then id",
            Some(ws.slug.as_str()),
            Some(id.as_str()),
            &by_name_first,
        ),
        (
            "blank, then the default's name",
            None,
            Some(demo_slug.as_str()),
            &blank_first,
        ),
    ] {
        for attempt in 0..5 {
            let answer = login(&http, &base, spend, email, WRONG).await;
            assert_eq!(answer.status, 401, "{case}: attempt {attempt}");
        }
        let other_path = login(&http, &base, then, email, RIGHT).await;
        assert_eq!(other_path.status, 429, "{case}: {}", other_path.text());
    }
}

/// ADR-0227 D9 (I-10): the account axis is five a window, every attempt counted (a right one
/// too), and it counts the same for a name that exists and a name that does not — with no
/// caller address known (the in-process server has none and no `X-Forwarded-For` is sent).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_budget_does_not_care_whether_the_name_exists() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "budget").await;
    let email = seed_account(&su, ws.id, "kim", Stored::Right).await;
    let base = server(RateLimitConfig::default()).await;
    let http = reqwest::Client::new();
    let nobody = a_name_nobody_has();

    let mut seen = Vec::new();
    for (case, name) in [
        ("existing name", ws.slug.as_str()),
        ("unknown name", nobody.as_str()),
    ] {
        let mut statuses = Vec::new();
        for _ in 0..5 {
            statuses.push(login(&http, &base, Some(name), &email, WRONG).await.status);
        }
        let sixth = login(&http, &base, Some(name), &email, RIGHT).await;
        statuses.push(sixth.status);
        assert_eq!(statuses, vec![401, 401, 401, 401, 401, 429], "{case}");
        assert!(
            sixth.headers.iter().any(|(name, _)| name == "retry-after"),
            "{case}"
        );
        seen.push(sixth);
    }
    assert_eq!(seen[0].body, seen[1].body, "the two 429s are one answer");
    let names = |answer: &Answer| -> Vec<String> {
        answer
            .headers
            .iter()
            .map(|(name, _)| name.clone())
            .collect()
    };
    assert_eq!(names(&seen[0]), names(&seen[1]));
}

/// ADR-0227 D9: the budget is spent before the workspace's membership lock is looked at, so an
/// attempt that ends in 503 still counts, and the sixth attempt — the right password, the lock
/// free again — is 429.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_budget_is_spent_before_the_membership_lock() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "locked").await;
    let email = seed_account(&su, ws.id, "kim", Stored::Right).await;
    let base = server(RateLimitConfig::default()).await;
    let http = reqwest::Client::new();

    // A membership change in progress: the exclusive lock, held in an open transaction.
    let mut holder = su.begin().await.expect("begin");
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 128))")
        .bind(ws.id.to_string())
        .execute(&mut *holder)
        .await
        .expect("take the membership lock");
    for attempt in 0..5 {
        let answer = login(&http, &base, Some(&ws.slug), &email, RIGHT).await;
        assert_eq!(answer.status, 503, "attempt {attempt}: {}", answer.text());
    }
    holder.rollback().await.expect("release the lock");

    let sixth = login(&http, &base, Some(&ws.slug), &email, RIGHT).await;
    assert_eq!(sixth.status, 429, "{}", sixth.text());
}

/// ADR-0227 D9: the key's address is the address as SQL normalises it for the lookup, so
/// changing its case, its surrounding space, or the case of a non-ASCII letter is one budget.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn one_budget_whatever_the_spelling_of_the_address() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "spelling").await;
    let stored = seed_account(&su, ws.id, "kim", Stored::Right).await;
    let spaced = seed_account(&su, ws.id, "lee", Stored::Right).await;
    let base = server(RateLimitConfig::default()).await;
    let http = reqwest::Client::new();
    let tag = &Uuid::new_v4().simple().to_string()[..8];
    let non_ascii = format!("àda-{tag}@login-name.test");
    let non_ascii_upper = format!("ÀDA-{tag}@LOGIN-NAME.TEST");

    let cases: Vec<(&str, Vec<String>)> = vec![
        (
            "upper case (an account that exists)",
            vec![
                stored.to_uppercase(),
                stored.clone(),
                stored.to_uppercase(),
                stored.clone(),
                stored.to_uppercase(),
                stored.clone(),
            ],
        ),
        (
            "surrounding space (an account that exists)",
            // `btrim` trims spaces (only): the lookup's own rule, which the key follows.
            vec![
                format!("  {spaced}"),
                format!("{spaced} "),
                format!(" {spaced}  "),
                spaced.clone(),
                format!(" {spaced} "),
                format!("   {spaced}"),
            ],
        ),
        (
            "non-ASCII upper case (no account)",
            vec![
                non_ascii_upper.clone(),
                non_ascii.clone(),
                non_ascii_upper.clone(),
                non_ascii.clone(),
                non_ascii_upper.clone(),
                non_ascii.clone(),
            ],
        ),
    ];
    for (case, spellings) in cases {
        let mut statuses = Vec::new();
        for spelling in &spellings {
            statuses.push(
                login(&http, &base, Some(&ws.slug), spelling, WRONG)
                    .await
                    .status,
            );
        }
        assert_eq!(statuses, vec![401, 401, 401, 401, 401, 429], "{case}");
    }
}

/// ADR-0227 D9 (O-4): the account axis's window never goes under a minute, however short the
/// shared `RATE_LIMIT_WINDOW_SECONDS` is, and a budget of 0 does not switch it off.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_window_does_not_go_under_a_minute() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "floor").await;
    let email = seed_account(&su, ws.id, "kim", Stored::Right).await;
    let base = server(RateLimitConfig {
        window_seconds: 1,
        // …and a 0 here is the default, not "off" (ADR-0215 D6).
        password_guess_per_account_limit: 0,
        ..RateLimitConfig::default()
    })
    .await;
    let http = reqwest::Client::new();
    for _ in 0..5 {
        assert_eq!(
            login(&http, &base, Some(&ws.slug), &email, WRONG)
                .await
                .status,
            401
        );
    }
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    let later = login(&http, &base, Some(&ws.slug), &email, RIGHT).await;
    assert_eq!(later.status, 429, "{}", later.text());
}

/// ADR-0227 D9 — the address axis (a courtesy limit): thirty failures from one forwarded
/// address turn that address away, even for an account it has not tried; another address
/// is not.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_failing_address_is_turned_away() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "address").await;
    let fresh = seed_account(&su, ws.id, "fresh", Stored::Right).await;
    let base = server(RateLimitConfig::default()).await;
    let http = reqwest::Client::new();
    let (from, other) = ("203.0.113.61", "203.0.113.62");
    for n in 0..30 {
        let email = format!("try-{n}@login-name.test");
        let answer = login_from(&http, &base, Some(from), Some(&ws.slug), &email, WRONG).await;
        assert_eq!(answer.status, 401, "failure {n}");
    }
    let turned = login_from(&http, &base, Some(from), Some(&ws.slug), &fresh, RIGHT).await;
    assert_eq!(turned.status, 429, "{}", turned.text());
    let elsewhere = login_from(&http, &base, Some(other), Some(&ws.slug), &fresh, RIGHT).await;
    assert_eq!(elsewhere.status, 200, "{}", elsewhere.text());
}

#[derive(Clone, Default)]
struct BufferWriter(Arc<Mutex<Vec<u8>>>);

impl Write for BufferWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for BufferWriter {
    type Writer = BufferWriter;
    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

/// Everything this test binary logs at TRACE from the first call on. Process-wide, not
/// thread-scoped: a `set_default` subscriber on the test's thread missed the server's lines
/// when the other tests of this binary ran beside it (the default parallel run).
fn captured_logs() -> Arc<Mutex<Vec<u8>>> {
    static LOGS: OnceLock<Arc<Mutex<Vec<u8>>>> = OnceLock::new();
    LOGS.get_or_init(|| {
        let logs = Arc::new(Mutex::new(Vec::new()));
        tracing_subscriber::fmt()
            .with_writer(BufferWriter(logs.clone()))
            .with_max_level(tracing::Level::TRACE)
            .finish()
            .try_init()
            .expect("the only global subscriber of this test binary");
        logs
    })
    .clone()
}

/// ADR-0227 D9: what a person typed as the name and the address is not written to the logs —
/// on a 401, on the 429 that logs the burst, on a 400, on a 200. (Audit: login writes no
/// audit row; limiter keys: `rate_limit::tests::a_guess_key_holds_no_address_and_no_name`.)
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_name_and_the_address_stay_out_of_the_logs() {
    let logs = captured_logs();
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "quiet").await;
    let email = seed_account(&su, ws.id, "quietkim", Stored::Right).await;
    let base = server(RateLimitConfig::default()).await;
    let http = reqwest::Client::new();
    let made_up = format!("madeupname{}", &Uuid::new_v4().simple().to_string()[..8]);
    let made_up_address = format!(
        "madeupaddress{}@login-name.test",
        &Uuid::new_v4().simple().to_string()[..8]
    );

    for _ in 0..6 {
        login(&http, &base, Some(&made_up), &made_up_address, WRONG).await;
    }
    for _ in 0..6 {
        login(&http, &base, Some(&ws.slug), &email, WRONG).await;
    }
    login(
        &http,
        &base,
        Some("madeup name with space"),
        &made_up_address,
        WRONG,
    )
    .await;
    let other = seed_account(&su, ws.id, "quietlee", Stored::Right).await;
    assert_eq!(
        login(&http, &base, Some(&ws.slug), &other, RIGHT)
            .await
            .status,
        200
    );

    let written = String::from_utf8_lossy(&logs.lock().unwrap()).into_owned();
    let workspace = ws.id.to_string();
    assert!(
        written
            .lines()
            .any(|line| line.contains("over budget (login)") && line.contains(&workspace)),
        "the capture works: this test's own burst line is there"
    );
    let local = email.split('@').next().expect("local part").to_string();
    for typed in [
        made_up.as_str(),
        made_up_address.as_str(),
        "madeupaddress",
        local.as_str(),
        ws.slug.as_str(),
        "madeup name",
    ] {
        assert!(!written.contains(typed), "{typed:?} reached the logs");
    }
}
