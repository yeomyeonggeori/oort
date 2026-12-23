//! #8174 (ADR-0238 CR-1) — how often the app was used and how often it went down, on a real PostgreSQL.
//!
//! The function tests call the three definer functions as `momo_app`, the only role that may; the HTTP tests drive the
//! real router over them with the real limits; the `booted_*` tests start the actual binary, because the log and the
//! purge with the switch off are what `main.rs` makes of it. The rules of one line over HTTP are also unit tests in
//! `routes::app_runs`.
//!
//! | test | ADR-0238 | revert that makes it red |
//! |---|---|---|
//! | `add_refuses_what_d3_refuses_and_keeps_nothing` | D3 · D6 | a check is dropped from `add_app_runs`, or a bad line leaves the good ones |
//! | `a_batch_counts_once_even_when_its_content_changes` | D6 | the batch id is not looked up, or a resend is charged or refused |
//! | `two_adds_that_overlap_add_up_and_one_of_them_brings_the_new_version` | D6 | the lock in `add_app_runs` goes, or the sum is read and written back |
//! | `one_finished_week_and_nothing_else_comes_out_of_the_function` | D5 | the week rule is only in the route, or reads the session's TimeZone |
//! | `the_purge_takes_whole_weeks_and_old_batches_on_every_weekday` | D6 | a week is cut in the middle, or a day is off by one |
//! | `no_runtime_role_touches_the_tables_and_only_the_api_runs_the_functions` | D6 | a grant is left in `app-runs-lockdown`, in the migration or after a second bootstrap |
//! | `only_a_persons_full_session_may_send` | D3 | a narrow credential is let through to the route (that the handler asks for the full session itself is a unit test there) |
//! | `only_the_operator_token_reads_and_only_a_finished_week` | D5 · R86 | an admin session opens the read, or the route takes another period |
//! | `a_bad_body_is_refused_whole_over_http` | D3 | unknown fields are ignored, the body limit goes |
//! | `made_up_versions_stop_at_the_person_the_workspace_and_the_installation` | D3 | one of the three limits on new versions goes, or an overflow is refused |
//! | `a_mac_that_was_off_for_ten_days_makes_no_other_row` | D3 | versions are counted per day |
//! | `a_person_sends_twelve_times_an_hour_and_200_sessions_a_day` | D3 | one of the two goes, or a resend is charged |
//! | `requests_that_overlap_add_up` | D6 | the add is not one statement in the database |
//! | `nothing_says_who_sent_it_in_a_table_or_the_audit_log` | D3 | a sender column, an audit row |
//! | `a_signed_in_app_reads_whether_the_server_takes_app_runs_and_nobody_else_does` | 증보 1 | the field does not follow the switch, or is in an answer without a login |
//! | `booted_with_the_switch_off_it_purges_and_has_neither_path` | D4 · D6 | `main.rs` starts the purge only when the switch is on |
//! | `booted_with_the_switch_on_the_log_never_says_who_sent` | D3 | a log line names the member, the workspace or the batch |
//!
//! `#[ignore]` — needs a real PG18 superuser database:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:<port>/momo_test \
//!   cargo test -p momo-server --test app_runs_pg -- --ignored --test-threads=1
//! ```

mod common;

use std::fs::File;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use chrono::{Datelike, Days, NaiveDate, Utc};
use common::TEST_JWT_SECRET;
use momo_db::sqlx::{self, postgres::PgConnectOptions};
use momo_db::PgPool;
use momo_server::config::StatusSettings;
use momo_server::routes::status::STATUS_TOKEN_HEADER;
use momo_server::AppState;
use momo_test_support::{
    apply_bootstrap_roles, database_url, ensure_schema_and_roles, momo_app_password, momo_app_pool,
    superuser_pool, test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

const STATUS_TOKEN: &str = "appRunsTok9xP2mQ7wL4vR8nB3cF6hJ1kD5zY0aE9uW";
const OTHER: &str = "other";
const RUNTIME_ROLES: [&str; 10] = [
    "momo_app",
    "momo_relay",
    "momo_worker",
    "momo_notifier",
    "momo_platform_admin",
    "momo_helper_read",
    "momo_memory",
    "momo_key_ledger_worker",
    "momo_workspace_key_worker",
    "momo_github_signal_pr_worker",
];
const TABLES: [&str; 2] = ["app_run_daily", "app_run_batch"];
const FUNCTIONS: [&str; 3] = [
    "momo_app_runs_private.add_app_runs(uuid, jsonb, integer, integer)",
    "momo_app_runs_private.sum_app_runs_week(date, date)",
    "momo_app_runs_private.purge_app_runs()",
];

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/// A superuser over two empty tables, and the UTC day. Close to midnight it waits for the next day, so that no test
/// sees "today" change under it.
async fn clean() -> (PgPool, NaiveDate) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    sqlx::query("TRUNCATE app_run_daily, app_run_batch")
        .execute(&su)
        .await
        .expect("start from empty tables");
    let now = Utc::now();
    let left = 86_400 - now.timestamp().rem_euclid(86_400);
    if left < 90 {
        tokio::time::sleep(Duration::from_secs(left.unsigned_abs() + 1)).await;
    }
    (su, Utc::now().date_naive())
}

fn before(day: NaiveDate, days: u64) -> NaiveDate {
    day - Days::new(days)
}

/// The Monday of the last week that is over.
fn last_monday(today: NaiveDate) -> NaiveDate {
    before(today, u64::from(today.weekday().num_days_from_monday()) + 7)
}

fn line(day: NaiveDate, surface: &str, version: &str, build: &str, counts: [i64; 4]) -> Value {
    json!({"day": day.to_string(), "surface": surface, "app_version": version, "build": build,
           "sessions": counts[0], "crashed": counts[1], "ended_unknown": counts[2], "screen_lost": counts[3]})
}

fn body(lines: Vec<Value>) -> Value {
    json!({"batch": Uuid::new_v4(), "lines": lines})
}

/// Every row, oldest first: (day, surface, version, build, the four counts).
type Row = (NaiveDate, String, String, String, [i64; 4]);

async fn rows(su: &PgPool) -> Vec<Row> {
    type Raw = (NaiveDate, String, String, String, i64, i64, i64, i64);
    let rows: Vec<Raw> = sqlx::query_as(
        "SELECT day, surface, app_version, build, sessions, crashed, ended_unknown, screen_lost \
           FROM app_run_daily ORDER BY day, surface, app_version, build",
    )
    .fetch_all(su)
    .await
    .expect("read the counts as superuser");
    rows.into_iter()
        .map(|(day, surface, version, build, a, b, c, d)| {
            (day, surface, version, build, [a, b, c, d])
        })
        .collect()
}

async fn batches(su: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app_run_batch")
        .fetch_one(su)
        .await
        .expect("count batches")
}

/// (versions other than 『그 밖의 판』, sessions in 『그 밖의 판』)
async fn versions_and_other(su: &PgPool) -> (i64, i64) {
    sqlx::query_as(
        "SELECT count(DISTINCT (surface, app_version, build)) FILTER (WHERE app_version <> 'other'), \
                coalesce(sum(sessions) FILTER (WHERE app_version = 'other'), 0)::bigint \
           FROM app_run_daily",
    )
    .fetch_one(su)
    .await
    .expect("count versions")
}

async fn add(
    pool: &PgPool,
    batch: &str,
    lines: &Value,
    left: (i32, i32),
) -> Result<(String, i32), sqlx::Error> {
    sqlx::query_as(
        "SELECT outcome, new_versions FROM momo_app_runs_private.add_app_runs($1::text::uuid, $2, $3, $4)",
    )
    .bind(batch)
    .bind(lines)
    .bind(left.0)
    .bind(left.1)
    .fetch_one(pool)
    .await
}

fn sqlstate(error: &sqlx::Error) -> String {
    error
        .as_database_error()
        .and_then(|error| error.code())
        .map(|code| code.into_owned())
        .unwrap_or_else(|| error.to_string())
}

struct Person {
    workspace: Uuid,
    id: Uuid,
    token: String,
}

async fn workspace(su: &PgPool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(id)
        .bind(format!("runs-{id}"))
        .execute(su)
        .await
        .expect("workspace");
    id
}

async fn person(su: &PgPool, workspace: Uuid, role: &str) -> Person {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1, $2, 'human', 'runs', $3)",
    )
    .bind(id)
    .bind(workspace)
    .bind(format!("r{}", &id.simple().to_string()[..10]))
    .execute(su)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, 'not-a-hash')",
    )
    .bind(id)
    .bind(workspace)
    .bind(email(id))
    .execute(su)
    .await
    .expect("human");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("workspace_membership");
    // What a sign-in leaves behind, without the slow password check: hundreds of people sign in here.
    let token = momo_auth::sign_access(id, workspace, &[], TEST_JWT_SECRET)
        .expect("sign an access token")
        .token;
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label, expires_at, session_id) \
         VALUES ($1, 'session', $2, digest($3::text, 'sha256'), '{}', 'access', now() + interval '15 minutes', gen_random_uuid())",
    )
    .bind(workspace)
    .bind(id)
    .bind(&token)
    .execute(su)
    .await
    .expect("record the session");
    Person {
        workspace,
        id,
        token,
    }
}

fn email(member: Uuid) -> String {
    format!("{member}@runs.test")
}

fn status_settings() -> StatusSettings {
    StatusSettings {
        enabled: true,
        token: Some(STATUS_TOKEN.to_string()),
        failed_token_per_ip_limit: 1_000,
        ..StatusSettings::default()
    }
}

/// A server of its own: what it remembers about who sent how much starts empty.
async fn server(enabled: bool, status: StatusSettings) -> String {
    let state = AppState::new(
        momo_app_pool().await,
        TEST_JWT_SECRET.to_string(),
        common::DEFAULT_REALTIME_URL.to_string(),
    )
    .with_app_runs_enabled(enabled)
    .with_status(status);
    common::serve_state_with_connect_info(state).await
}

async fn send(base: &str, token: &str, body: &Value) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("{base}/v1/app-runs"))
        .bearer_auth(token)
        .json(body)
        .send()
        .await
        .expect("POST /v1/app-runs")
}

async fn sent(base: &str, who: &Person, lines: Vec<Value>) {
    let response = send(base, &who.token, &body(lines)).await;
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    assert_eq!((status, text.as_str()), (204, ""), "a batch is taken");
}

async fn read(base: &str, token: Option<&str>, query: &str) -> (u16, Value) {
    let mut request = reqwest::Client::new().get(format!("{base}/v1/status/app-runs{query}"));
    if let Some(token) = token {
        request = request.header(STATUS_TOKEN_HEADER, token);
    }
    let response = request.send().await.expect("GET /v1/status/app-runs");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

// ---------------------------------------------------------------------------
// the functions, called as momo_app
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn add_refuses_what_d3_refuses_and_keeps_nothing() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let app = momo_app_pool().await;
    let v4 = || Uuid::new_v4().to_string();
    let good = || line(today, "ios", "0.1.50", "3112", [10, 1, 1, 1]);
    let with = |field: &str, value: Value| {
        let mut line = good();
        line[field] = value;
        json!([good(), good(), line])
    };

    let mut bad: Vec<(&str, String, Value)> = vec![
        (
            "a v1 id",
            "6f2c1f0e-8a4b-1c1d-9e2f-0a1b2c3d4e5f".into(),
            json!([good()]),
        ),
        (
            "a v7 id",
            "019b5c1e-8a4b-7c1d-9e2f-0a1b2c3d4e5f".into(),
            json!([good()]),
        ),
        (
            "a v4 id of another variant",
            "6f2c1f0e-8a4b-4c1d-1e2f-0a1b2c3d4e5f".into(),
            json!([good()]),
        ),
        ("no line", v4(), json!([])),
        ("not a list", v4(), good()),
        ("fifteen lines", v4(), json!(vec![good(); 15])),
        (
            "201 sessions over the lines",
            v4(),
            json!([
                line(today, "ios", "1", "1", [100, 0, 0, 0]),
                line(today, "ios", "1", "1", [101, 0, 0, 0])
            ]),
        ),
    ];
    for (what, field, value) in [
        ("15 days ago", "day", json!(before(today, 15).to_string())),
        (
            "two days ahead",
            "day",
            json!((today + Days::new(2)).to_string()),
        ),
        ("another surface", "surface", json!("android")),
        ("letters in the version", "app_version", json!("0.1.50-rc1")),
        ("the name of the other row", "app_version", json!(OTHER)),
        ("a version of 33", "app_version", json!("9".repeat(33))),
        ("a trailing newline", "build", json!("3112\n")),
        ("letters in the build", "build", json!("3112a")),
        ("201 sessions", "sessions", json!(201)),
        ("more down than used", "crashed", json!(9)),
        ("less than none", "screen_lost", json!(-1)),
        ("no surface", "surface", Value::Null),
        ("no count", "ended_unknown", Value::Null),
    ] {
        bad.push((what, v4(), with(field, value)));
    }
    for (what, batch, lines) in &bad {
        let error = add(&app, batch, lines, (200, 3))
            .await
            .expect_err(&format!("{what} must be refused"));
        assert_eq!(sqlstate(&error), "22023", "{what}: {error}");
        assert_eq!(
            (rows(&su).await, batches(&su).await),
            (vec![], 0),
            "{what} left something"
        );
    }

    // The edges that are inside.
    let edge = json!([
        line(
            before(today, 14),
            "ios",
            "0.1.50",
            "3112",
            [100, 50, 25, 25]
        ),
        line(
            today + Days::new(1),
            "macos",
            &"9".repeat(32),
            "1.2.3",
            [100, 0, 0, 0]
        ),
    ]);
    assert_eq!(
        add(&app, &v4(), &edge, (200, 3)).await.unwrap(),
        ("added".into(), 2)
    );
    assert_eq!(rows(&su).await.len(), 2);

    // Even the owner of the table cannot keep a line that says more went down than was used, or a made-up name.
    for values in [
        "('ios', '1', '1', DATE '2026-12-01', 1, 1, 1, 0)",
        "('ios', '1', '1', DATE '2026-12-01', 1, -1, 0, 0)",
        "('ios', 'other', '1', DATE '2026-12-01', 1, 0, 0, 0)",
        "('ios', '1 (kim)', '1', DATE '2026-12-01', 1, 0, 0, 0)",
        "('watch', '1', '1', DATE '2026-12-01', 1, 0, 0, 0)",
    ] {
        let error = sqlx::query(&format!("INSERT INTO app_run_daily VALUES {values}"))
            .execute(&su)
            .await
            .expect_err(values);
        assert_eq!(sqlstate(&error), "23514", "{values}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_batch_counts_once_even_when_its_content_changes() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let base = server(true, status_settings()).await;
    let home = workspace(&su).await;
    let me = person(&su, home, "member").await;
    let other_person = person(&su, home, "member").await;

    let first = body(vec![line(today, "ios", "0.1.50", "3112", [150, 2, 1, 0])]);
    let mut changed = first.clone();
    changed["lines"] = json!([line(today, "macos", "0.1.51", "1", [200, 0, 0, 0])]);
    let mut answers = Vec::new();
    // 150 twice is more than the 200 of a day: a resend that was charged would be refused here.
    for (who, body) in [
        (&me, &first),
        (&me, &first),
        (&me, &changed),
        (&other_person, &first),
    ] {
        let response = send(&base, &who.token, body).await;
        let status = response.status().as_u16();
        let headers: Vec<String> = response
            .headers()
            .keys()
            .map(|name| name.to_string())
            .filter(|name| name != "date")
            .collect();
        answers.push((status, headers, response.text().await.unwrap()));
    }
    assert_eq!(answers[0].0, 204);
    assert!(
        answers.iter().all(|answer| answer == &answers[0]),
        "a resend is not told apart from the first: {answers:?}"
    );
    assert_eq!(
        rows(&su).await,
        vec![(
            today,
            "ios".into(),
            "0.1.50".into(),
            "3112".into(),
            [150, 2, 1, 0]
        )]
    );
    assert_eq!(batches(&su).await, 1);
    // What is left of the day is 50, not less.
    sent(
        &base,
        &me,
        vec![line(today, "ios", "0.1.50", "3112", [50, 0, 0, 0])],
    )
    .await;
    assert_eq!(rows(&su).await[0].4, [200, 2, 1, 0]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn two_adds_that_overlap_add_up_and_one_of_them_brings_the_new_version() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let app = momo_app_pool().await;
    let lines = json!([line(today, "ios", "0.1.50", "3112", [7, 1, 0, 0])]);

    let mut first = app.begin().await.expect("begin");
    let added: (String, i32) = sqlx::query_as(
        "SELECT outcome, new_versions FROM momo_app_runs_private.add_app_runs($1, $2, 200, 3)",
    )
    .bind(Uuid::new_v4())
    .bind(&lines)
    .fetch_one(&mut *first)
    .await
    .expect("the first add");
    assert_eq!(added, ("added".to_string(), 1));

    let second = tokio::spawn({
        let (app, lines) = (app.clone(), lines.clone());
        async move { add(&app, &Uuid::new_v4().to_string(), &lines, (200, 3)).await }
    });
    let started = Instant::now();
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
              WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%add_app_runs%'",
        )
        .fetch_one(&su)
        .await
        .unwrap();
        if waiting == 1 {
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "the second add did not wait"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    first.commit().await.expect("commit the first add");
    assert_eq!(
        second.await.unwrap().expect("the second add"),
        ("added".to_string(), 0),
        "the version was there by then"
    );
    assert_eq!(
        rows(&su).await,
        vec![(
            today,
            "ios".into(),
            "0.1.50".into(),
            "3112".into(),
            [14, 2, 0, 0]
        )]
    );
}

/// Run the statements in a transaction whose copy of `function` believes it is `today`, and throw the copy away. The
/// answers are one number each.
async fn as_if_today(
    su: &PgPool,
    function: &str,
    today: NaiveDate,
    statements: &[&str],
) -> Result<Vec<i64>, sqlx::Error> {
    let mut tx = su.begin().await?;
    let source: String = sqlx::query_scalar("SELECT pg_get_functiondef($1::text::regprocedure)")
        .bind(function)
        .fetch_one(&mut *tx)
        .await?;
    let moved = source.replace("now()", &format!("timestamptz '{today} 12:00:00+00'"));
    assert_ne!(moved, source, "{function} asks now() for the day");
    sqlx::query(&moved).execute(&mut *tx).await?;
    let mut answers = Vec::new();
    for statement in statements {
        answers.push(sqlx::query_scalar(statement).fetch_one(&mut *tx).await?);
    }
    tx.rollback().await?;
    Ok(answers)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn one_finished_week_and_nothing_else_comes_out_of_the_function() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let app = momo_app_pool().await;
    let monday = last_monday(today);
    let sunday = monday + Days::new(6);
    for (day, version) in [
        (before(monday, 1), "1"),
        (monday, "1"),
        (sunday, "1"),
        (monday, OTHER),
        (sunday + Days::new(1), "1"),
    ] {
        sqlx::query("INSERT INTO app_run_daily VALUES ('macos', $1, $1, $2, 10, 1, 2, 3)")
            .bind(version)
            .bind(day)
            .execute(&su)
            .await
            .unwrap();
    }
    let week = |from: Option<NaiveDate>, to: Option<NaiveDate>, zone: &'static str| {
        let app = app.clone();
        async move {
            let mut tx = app.begin().await.unwrap();
            sqlx::query("SELECT set_config('TimeZone', $1, true)")
                .bind(zone)
                .execute(&mut *tx)
                .await
                .unwrap();
            type Sum = (String, i64, i64, i64, i64);
            let rows: Result<Vec<Sum>, sqlx::Error> = sqlx::query_as(
                "SELECT app_version, sessions, crashed, ended_unknown, screen_lost \
                   FROM momo_app_runs_private.sum_app_runs_week($1, $2)",
            )
            .bind(from)
            .bind(to)
            .fetch_all(&mut *tx)
            .await;
            rows
        }
    };
    let whole = vec![
        ("1".to_string(), 20, 2, 4, 6),
        (OTHER.to_string(), 10, 1, 2, 3),
    ];
    for zone in ["UTC", "Pacific/Kiritimati", "Pacific/Pago_Pago"] {
        assert_eq!(
            week(Some(monday), Some(sunday), zone).await.unwrap(),
            whole,
            "{zone}"
        );
        let day = |n: u64| Some(monday + Days::new(n));
        for (what, from, to) in [
            ("one day", day(0), day(0)),
            ("six days", day(0), day(5)),
            ("a Tuesday start", day(1), day(7)),
            (
                "the week before from a Sunday",
                Some(before(monday, 1)),
                day(5),
            ),
            ("two weeks", Some(before(monday, 7)), day(6)),
            ("this week", day(7), day(13)),
            ("a week to come", day(14), day(20)),
            ("no start", None, day(6)),
            ("no end", day(0), None),
        ] {
            let error = week(from, to, zone).await.expect_err(what);
            assert_eq!(sqlstate(&error), "22023", "{what} in {zone}: {error}");
        }
    }

    // On each day of a week: the week before is over, the week itself is not until Monday.
    let base = NaiveDate::from_ymd_opt(2026, 12, 14).unwrap();
    for n in 0..=7 {
        let today = base + Days::new(n);
        let result = as_if_today(
            &su,
            FUNCTIONS[1],
            today,
            &["SELECT count(*) FROM momo_app_runs_private.sum_app_runs_week('2026-12-14', '2026-12-20')"],
        )
        .await;
        assert_eq!(result.is_ok(), n == 7, "{today}: {result:?}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn the_purge_takes_whole_weeks_and_old_batches_on_every_weekday() {
    let _lock = test_lock().await;
    let (su, _) = clean().await;
    let base = NaiveDate::from_ymd_opt(2026, 12, 14).unwrap();
    sqlx::query(
        "INSERT INTO app_run_daily SELECT 'ios', '1', '1', $1::date - n, 1, 0, 0, 0 FROM generate_series(-10, 130) n",
    )
    .bind(base)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO app_run_batch SELECT gen_random_uuid(), $1::date - n FROM generate_series(-10, 60) n")
        .bind(base)
        .execute(&su)
        .await
        .unwrap();
    for n in 0..7 {
        let today = base + Days::new(n);
        // A week goes when its Sunday is more than 90 days ago; a batch when it came more than 30 days ago.
        let old_day = format!("day + (7 - extract(isodow FROM day)::int) < date '{today}' - 90");
        let old_batch = format!("received_on < date '{today}' - 30");
        let answers = as_if_today(
            &su,
            FUNCTIONS[2],
            today,
            &[
                &format!("SELECT count(*) FROM app_run_daily WHERE {old_day}"),
                &format!("SELECT count(*) FROM app_run_batch WHERE {old_batch}"),
                "SELECT daily_rows * 1000 + batches FROM momo_app_runs_private.purge_app_runs()",
                &format!("SELECT count(*) FROM app_run_daily WHERE {old_day}"),
                &format!("SELECT count(*) FROM app_run_batch WHERE {old_batch}"),
                "SELECT count(*) FROM app_run_daily",
                "SELECT count(*) FROM app_run_batch",
            ],
        )
        .await
        .unwrap();
        let (days, old) = (answers[0], answers[1]);
        assert!(days >= 28 && old >= 30, "{today}: {days} {old}");
        assert_eq!(
            answers[2..],
            [days * 1000 + old, 0, 0, 141 - days, 71 - old],
            "{today}: exactly the old ones go"
        );
    }
}

async fn assert_lockdown(su: &PgPool, when: &str) {
    for role in RUNTIME_ROLES {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                .bind(role)
                .fetch_one(su)
                .await
                .unwrap();
        if !exists {
            // Made by the operator, not by the bootstrap.
            assert_eq!(
                role, "momo_platform_admin",
                "{role} is there to be measured"
            );
            continue;
        }
        let mut statements = Vec::new();
        for table in TABLES {
            for statement in [
                format!("SELECT count(*) FROM {table}"),
                format!("INSERT INTO {table} DEFAULT VALUES"),
                format!(
                    "UPDATE {table} SET {} = NULL",
                    if table == TABLES[0] {
                        "day"
                    } else {
                        "received_on"
                    }
                ),
                format!("DELETE FROM {table}"),
                format!("TRUNCATE {table}"),
            ] {
                statements.push((statement, false));
            }
        }
        for call in [
            "SELECT * FROM momo_app_runs_private.add_app_runs(gen_random_uuid(), '[]', 0, 0)",
            "SELECT * FROM momo_app_runs_private.sum_app_runs_week('2026-12-14', '2026-12-14')",
            "SELECT * FROM momo_app_runs_private.purge_app_runs()",
        ] {
            statements.push((call.to_string(), role == "momo_app"));
        }
        for (statement, allowed) in statements {
            let mut tx = su.begin().await.unwrap();
            sqlx::query(&format!("SET LOCAL ROLE {role}"))
                .execute(&mut *tx)
                .await
                .unwrap();
            let outcome = sqlx::query(&statement).execute(&mut *tx).await;
            let code = outcome.as_ref().err().map(sqlstate).unwrap_or_default();
            assert_eq!(
                code != "42501",
                allowed,
                "{when}: {role} · {statement} · {outcome:?}"
            );
            tx.rollback().await.unwrap();
        }
    }
    // Nor through PUBLIC: a role that was granted nothing.
    let mut tx = su.begin().await.unwrap();
    sqlx::query("CREATE ROLE runs_public_probe")
        .execute(&mut *tx)
        .await
        .unwrap();
    let held: Vec<String> = sqlx::query_scalar(
        "SELECT t || ' ' || p FROM unnest($1::text[]) t, \
                unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p \
          WHERE has_table_privilege('runs_public_probe', t, p) \
         UNION ALL SELECT f FROM unnest($2::text[]) f WHERE has_function_privilege('runs_public_probe', f, 'EXECUTE') \
         UNION ALL SELECT 'schema' WHERE has_schema_privilege('runs_public_probe', 'momo_app_runs_private', 'USAGE')",
    )
    .bind(TABLES.map(String::from).to_vec())
    .bind(FUNCTIONS.map(String::from).to_vec())
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(held, Vec::<String>::new(), "{when}: PUBLIC");
    // The owner of the functions: no login, no bypass, and these two tables only.
    let owner: (bool, Vec<String>) = sqlx::query_as(
        "SELECT NOT (rolsuper OR rolbypassrls OR rolcanlogin OR rolcreaterole OR rolcreatedb OR rolreplication), \
                ARRAY(SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, \
                             aclexplode(c.relacl) a \
                       WHERE a.grantee = r.oid GROUP BY 1 ORDER BY 1) \
           FROM pg_roles r WHERE rolname = 'momo_app_runs_definer'",
    )
    .fetch_one(su)
    .await
    .unwrap();
    assert_eq!(
        owner,
        (
            true,
            vec!["public.app_run_batch".into(), "public.app_run_daily".into()]
        ),
        "{when}"
    );
    let settings: Vec<(String, Vec<String>)> = sqlx::query_as(
        "SELECT p.proname::text, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
          WHERE n.nspname = 'momo_app_runs_private' ORDER BY 1",
    )
    .fetch_all(su)
    .await
    .unwrap();
    assert_eq!(settings.len(), 3, "{when}: three functions and no more");
    for (name, config) in settings {
        assert!(
            config.contains(&"search_path=pg_catalog, pg_temp".to_string()),
            "{when}: {name} {config:?}"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn no_runtime_role_touches_the_tables_and_only_the_api_runs_the_functions() {
    let _lock = test_lock().await;
    let (su, _) = clean().await;
    assert_lockdown(&su, "after the bootstrap").await;
    // Something granted by hand in between is taken back by the next bootstrap.
    for grant in [
        "GRANT SELECT, INSERT ON app_run_daily TO momo_app, PUBLIC",
        "GRANT DELETE ON app_run_batch TO momo_worker",
        "GRANT EXECUTE ON FUNCTION momo_app_runs_private.purge_app_runs() TO PUBLIC, momo_relay",
        "GRANT USAGE ON SCHEMA momo_app_runs_private TO momo_notifier, PUBLIC",
    ] {
        sqlx::query(grant).execute(&su).await.unwrap();
    }
    apply_bootstrap_roles();
    assert_lockdown(&su, "after a second bootstrap").await;
}

// ---------------------------------------------------------------------------
// the routes
// ---------------------------------------------------------------------------

/// Every credential of the people of one workspace that is not a person's full app session.
async fn narrow_credentials(su: &PgPool, base: &str, admin: &Person) -> Vec<(String, String)> {
    use momo_auth::{
        issue_dev_card_in_tx, issue_dev_login_in_tx, DevTool, NewDevCard, NewDevLogin,
        DEV_FIXED_POLICY, DEV_SCOPES,
    };
    use momo_db::{with_tenant_tx, DbError};

    let mut credentials = Vec::new();
    // The narrow push tokens hang on a real login.
    sqlx::query("UPDATE human SET password_hash = momo_password_hash($2) WHERE member_id = $1")
        .bind(admin.id)
        .bind(common::TEST_PASSWORD)
        .execute(su)
        .await
        .unwrap();
    let http = reqwest::Client::new();
    let session = common::login(&http, base, admin.workspace, &email(admin.id)).await;
    for path in ["push-fetch-token", "push-action-token"] {
        let minted: Value = http
            .post(format!("{base}/v1/auth/{path}"))
            .bearer_auth(&session)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let token = minted["token"]
            .as_str()
            .unwrap_or_else(|| panic!("{path}: {minted}"));
        credentials.push((path.to_string(), token.to_string()));
    }

    let app = momo_app_pool().await;
    let (ws, holder) = (admin.workspace, admin.id);
    let scopes: Vec<String> = DEV_SCOPES.iter().map(|scope| scope.to_string()).collect();
    let card = NewDevCard {
        label: "runs".into(),
        tool: DevTool::Cli,
        scopes: scopes.clone(),
        channel_ids: None,
        expires_in_days: 30,
    };
    let card = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            Ok::<_, DbError>(issue_dev_card_in_tx(conn, ws, holder, &card, DEV_FIXED_POLICY).await?)
        })
    })
    .await
    .unwrap()
    .expect("a developer card");
    credentials.push(("developer card".into(), card.secret));
    let login = NewDevLogin {
        label: "runs".into(),
        tool: DevTool::Cli,
        client: "oort-cli".into(),
        device_name: None,
        scopes,
        channel_ids: None,
    };
    let login = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            Ok::<_, DbError>(
                issue_dev_login_in_tx(conn, ws, holder, &login, DEV_FIXED_POLICY).await?,
            )
        })
    })
    .await
    .unwrap()
    .expect("a developer login");
    credentials.push(("developer login".into(), login.access));

    let agent = Uuid::new_v4();
    for statement in [
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1, $2, 'agent', 'bot', $3::text)",
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50, $3::text::uuid)",
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($2, $1, $3::text::membership_role)",
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($2, 'agent_bearer', $1, digest($3::text, 'sha256'), \
                 ARRAY['agent:port:connect','agent:runs:callback','agent:messages:write'], 'runs')",
    ] {
        let bearer = momo_auth::mint_agent_bearer(ws).unwrap();
        let third = if statement.contains(" member (") {
            format!("b{}", &agent.simple().to_string()[..10])
        } else if statement.contains(" agent (") {
            holder.to_string()
        } else if statement.contains("membership") {
            "owner".to_string()
        } else {
            credentials.push(("agent bearer".into(), bearer.clone()));
            bearer
        };
        sqlx::query(statement)
            .bind(agent)
            .bind(ws)
            .bind(third)
            .execute(su)
            .await
            .unwrap_or_else(|error| panic!("{statement}: {error}"));
    }
    credentials.push((
        "a refresh token".into(),
        momo_auth::sign_refresh(holder, ws, &[], TEST_JWT_SECRET)
            .unwrap()
            .token,
    ));
    credentials.push((
        "the operator status token as a bearer".into(),
        STATUS_TOKEN.into(),
    ));
    credentials
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn only_a_persons_full_session_may_send() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let base = server(true, status_settings()).await;
    let home = workspace(&su).await;
    let admin = person(&su, home, "admin").await;
    let good = || body(vec![line(today, "ios", "0.1.50", "3112", [1, 0, 0, 0])]);

    let mut answers = Vec::new();
    for (what, token) in narrow_credentials(&su, &base, &admin).await {
        let status = send(&base, &token, &good()).await.status().as_u16();
        answers.push(format!("{what}: {status}"));
        assert!(matches!(status, 401 | 403), "{what}: {status}");
    }
    println!("APP-RUNS NARROW {}", answers.join(" · "));
    let anonymous = reqwest::Client::new()
        .post(format!("{base}/v1/app-runs"))
        .json(&good())
        .send()
        .await
        .unwrap();
    assert_eq!(anonymous.status(), 401, "no login");
    let operator = reqwest::Client::new()
        .post(format!("{base}/v1/app-runs"))
        .header(STATUS_TOKEN_HEADER, STATUS_TOKEN)
        .json(&good())
        .send()
        .await
        .unwrap();
    assert_eq!(operator.status(), 401, "the reading token does not write");
    assert_eq!((rows(&su).await, batches(&su).await), (vec![], 0));

    // Any person of any workspace, a guest too, with the app's own session.
    for role in ["owner", "admin", "member", "guest"] {
        let who = person(&su, home, role).await;
        assert_eq!(
            send(&base, &who.token, &good()).await.status(),
            204,
            "{role}"
        );
    }
    assert_eq!(rows(&su).await[0].4, [4, 0, 0, 0]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn only_the_operator_token_reads_and_only_a_finished_week() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let base = server(true, status_settings()).await;
    let home = workspace(&su).await;
    let me = person(&su, home, "member").await;
    let monday = last_monday(today);
    let sunday = monday + Days::new(6);
    sent(
        &base,
        &me,
        vec![
            line(monday, "ios", "0.1.50", "3112", [10, 1, 0, 0]),
            line(sunday, "ios", "0.1.50", "3112", [20, 0, 2, 0]),
            line(sunday, "macos", "0.1.49", "7", [5, 0, 0, 1]),
            line(
                sunday + Days::new(1),
                "ios",
                "0.1.50",
                "3112",
                [99, 0, 0, 0],
            ),
        ],
    )
    .await;
    // A fourth new version of the day: the reader sees that something overflowed.
    sent(
        &base,
        &me,
        vec![
            line(monday, "ios", "0.1.51", "1", [1, 0, 0, 0]),
            line(monday, "ios", "0.1.52", "1", [1, 1, 0, 0]),
        ],
    )
    .await;

    let week = format!("?from={monday}&to={sunday}");
    let (status, answer) = read(&base, Some(STATUS_TOKEN), &week).await;
    assert_eq!(status, 200, "{answer}");
    let row = |surface: &str, version: &str, build: &str, counts: [i64; 4]| {
        json!({"surface": surface, "app_version": version, "build": build, "sessions": counts[0],
               "crashed": counts[1], "ended_unknown": counts[2], "screen_lost": counts[3]})
    };
    assert_eq!(
        answer,
        json!({"from": monday.to_string(), "to": sunday.to_string(), "rows": [
            row("ios", "0.1.50", "3112", [30, 1, 2, 0]),
            row("ios", "0.1.51", "1", [1, 0, 0, 0]),
            row("ios", OTHER, OTHER, [1, 1, 0, 0]),
            row("macos", "0.1.49", "7", [5, 0, 0, 1]),
        ]})
    );

    let day = |n: u64| monday + Days::new(n);
    for (what, query) in [
        ("one day", format!("?from={monday}&to={monday}")),
        ("a Tuesday start", format!("?from={}&to={}", day(1), day(7))),
        ("this week", format!("?from={}&to={}", day(7), day(13))),
        (
            "two weeks",
            format!("?from={}&to={sunday}", before(monday, 7)),
        ),
        ("no period", String::new()),
        ("half a period", format!("?from={monday}")),
        ("something more", format!("{week}&workspace={home}")),
        (
            "another spelling",
            format!("?from={monday}T00:00:00Z&to={sunday}"),
        ),
    ] {
        let (status, answer) = read(&base, Some(STATUS_TOKEN), &query).await;
        assert_eq!(status, 400, "{what}: {answer}");
        assert!(answer.get("rows").is_none(), "{what}");
        // The route says it itself; that the function refuses too is held by the direct calls.
        let said = answer["error"]["message"].as_str().unwrap_or_default();
        assert!(said.contains("Monday"), "{what}: {answer}");
    }

    // The door is judged before the period, and no session of a person opens it.
    for query in [week.as_str(), ""] {
        assert_eq!(read(&base, None, query).await.0, 401, "no token");
        assert_eq!(
            read(&base, Some("wrong"), query).await.0,
            401,
            "a wrong token"
        );
        for role in ["owner", "admin", "member"] {
            let who = person(&su, home, role).await;
            let response = reqwest::Client::new()
                .get(format!("{base}/v1/status/app-runs{query}"))
                .bearer_auth(&who.token)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 401, "{role} {query}");
            assert!(!response.text().await.unwrap().contains("sessions"));
        }
    }
    let response = reqwest::Client::new()
        .get(format!("{base}/v1/status/app-runs{week}"))
        .header(STATUS_TOKEN_HEADER, STATUS_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(response.headers()["cache-control"], "no-store");

    // Wrong tries are counted, on the budget of the other operator doors.
    let strict = server(
        true,
        StatusSettings {
            failed_token_per_ip_limit: 2,
            ..status_settings()
        },
    )
    .await;
    let mut tries = Vec::new();
    for token in ["a", "b", "c", STATUS_TOKEN] {
        tries.push(read(&strict, Some(token), &week).await.0);
    }
    assert_eq!(tries[..2], [401, 401]);
    assert_eq!(
        tries[2..],
        [429, 429],
        "the right one too, once the budget is gone"
    );

    // Off, and on without the status door: both are the 404 of an unknown path.
    for (what, base, sends) in [
        (
            "both off",
            server(false, StatusSettings::default()).await,
            404,
        ),
        (
            "the switch off",
            server(false, status_settings()).await,
            404,
        ),
        (
            "the status door off",
            server(true, StatusSettings::default()).await,
            204,
        ),
    ] {
        assert_eq!(
            read(&base, Some(STATUS_TOKEN), &week).await.0,
            404,
            "{what}"
        );
        let response = send(
            &base,
            &me.token,
            &body(vec![line(today, "ios", "0.1.50", "3112", [1, 0, 0, 0])]),
        )
        .await;
        assert_eq!(response.status().as_u16(), sends, "{what}");
        let unknown = reqwest::Client::new()
            .post(format!("{base}/v1/app-runs"))
            .send()
            .await
            .unwrap()
            .status()
            .as_u16();
        assert_eq!(
            unknown,
            if sends == 404 { 404 } else { 401 },
            "{what}, no login"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_bad_body_is_refused_whole_over_http() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let base = server(true, status_settings()).await;
    let home = workspace(&su).await;
    let good = || line(today, "ios", "0.1.50", "3112", [10, 1, 1, 1]);
    let with = |field: &str, value: Value| {
        let mut line = good();
        line[field] = value;
        line
    };
    let mut bodies: Vec<(&str, Value)> = vec![
        (
            "an unknown field in a line",
            body(vec![good(), with("device", json!("iPhone 17"))]),
        ),
        (
            "a version with letters",
            body(vec![good(), with("app_version", json!("0.1.50b"))]),
        ),
        (
            "15 days ago",
            body(vec![
                good(),
                with("day", json!(before(today, 15).to_string())),
            ]),
        ),
        (
            "two days ahead",
            body(vec![
                good(),
                with("day", json!((today + Days::new(2)).to_string())),
            ]),
        ),
        ("15 lines", body(vec![good(); 15])),
        (
            "over the sum",
            body(vec![good(), with("crashed", json!(9))]),
        ),
        (
            "201 sessions",
            body(vec![
                line(today, "ios", "1", "1", [100, 0, 0, 0]),
                line(today, "ios", "1", "1", [101, 0, 0, 0]),
            ]),
        ),
        (
            "the name of the other row",
            body(vec![good(), with("app_version", json!("그 밖의 판"))]),
        ),
        (
            "not v4",
            json!({"batch": "019b5c1e-8a4b-7c1d-9e2f-0a1b2c3d4e5f", "lines": [good()]}),
        ),
        ("no batch", json!({"lines": [good()]})),
        ("a list", json!([good()])),
    ];
    let mut named = body(vec![good()]);
    named["sender"] = json!("kim");
    bodies.push(("an unknown field beside the lines", named));
    for (what, body) in &bodies {
        // A person each: twelve sends an hour would end this list.
        let who = person(&su, home, "member").await;
        let response = send(&base, &who.token, body).await;
        assert_eq!(response.status(), 400, "{what}");
        let text = response.text().await.unwrap();
        assert!(
            !text.contains("iPhone") && !text.contains("kim"),
            "{what}: {text}"
        );
        assert_eq!((rows(&su).await, batches(&su).await), (vec![], 0), "{what}");
    }
    let who = person(&su, home, "member").await;
    let mut large = body(vec![good()]);
    large["lines"][0]["build"] = json!("9".repeat(4096));
    assert_eq!(send(&base, &who.token, &large).await.status(), 413);
    let plain = reqwest::Client::new()
        .post(format!("{base}/v1/app-runs"))
        .bearer_auth(&who.token)
        .body(body(vec![good()]).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(plain.status(), 400, "no JSON content type");
    assert_eq!((rows(&su).await, batches(&su).await), (vec![], 0));
}

/// Three lines of versions nobody has.
fn made_up(day: NaiveDate, next: &mut u32) -> Vec<Value> {
    (0..3)
        .map(|_| {
            *next += 1;
            line(day, "ios", &format!("9.{next}"), "1", [1, 0, 0, 0])
        })
        .collect()
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn made_up_versions_stop_at_the_person_the_workspace_and_the_installation() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let base = server(true, status_settings()).await;
    let mut next = 0;
    // The version the installation really runs has been there since yesterday.
    sqlx::query("INSERT INTO app_run_daily VALUES ('ios', '0.1.50', '3112', $1, 1, 0, 0, 0)")
        .bind(before(today, 1))
        .execute(&su)
        .await
        .unwrap();
    let real = || line(today, "ios", "0.1.50", "3112", [1, 0, 0, 0]);

    // One person: three new ones in a day, over two batches; the rest is counted without a name.
    let first = workspace(&su).await;
    let one = person(&su, first, "member").await;
    sent(&base, &one, made_up(today, &mut next)).await;
    assert_eq!(versions_and_other(&su).await, (1 + 3, 0));
    let mut more = made_up(today, &mut next);
    more.push(real());
    sent(&base, &one, more).await;
    assert_eq!(
        versions_and_other(&su).await,
        (1 + 3, 3),
        "the person's three are gone"
    );

    // One workspace: forty. Thirteen people bring 39, the fourteenth one more.
    for _ in 0..12 {
        let who = person(&su, first, "member").await;
        sent(&base, &who, made_up(today, &mut next)).await;
    }
    assert_eq!(versions_and_other(&su).await, (1 + 39, 3));
    let who = person(&su, first, "member").await;
    sent(&base, &who, made_up(today, &mut next)).await;
    assert_eq!(
        versions_and_other(&su).await,
        (1 + 40, 5),
        "the workspace's forty are gone"
    );
    let who = person(&su, first, "member").await;
    sent(&base, &who, made_up(today, &mut next)).await;
    assert_eq!(versions_and_other(&su).await, (1 + 40, 8));
    sent(&base, &who, vec![real()]).await;

    // Another workspace is not in that count, until the installation's 200 are gone.
    for _ in 0..4 {
        let place = workspace(&su).await;
        for _ in 0..13 {
            let who = person(&su, place, "member").await;
            sent(&base, &who, made_up(today, &mut next)).await;
        }
        let who = person(&su, place, "member").await;
        sent(
            &base,
            &who,
            vec![line(
                today,
                "macos",
                &format!("8.{}", place.as_u128() % 1_000_000_007),
                "1",
                [1, 0, 0, 0],
            )],
        )
        .await;
    }
    assert_eq!(versions_and_other(&su).await, (1 + 200, 8));
    let innocent = person(&su, workspace(&su).await, "member").await;
    let mut lines = made_up(today, &mut next);
    lines.push(real());
    lines.push(line(today, "macos", "0.1.50", "1", [2, 1, 0, 0]));
    sent(&base, &innocent, lines).await;
    assert_eq!(
        versions_and_other(&su).await,
        (1 + 200, 8 + 5),
        "the installation's 200 are gone"
    );

    // The real version counted for everyone: the person over the three, the workspace over the forty, the innocent.
    let rows = rows(&su).await;
    let real: Vec<_> = rows
        .iter()
        .filter(|row| row.2 == "0.1.50" && row.0 == today)
        .collect();
    assert_eq!(real.len(), 1);
    assert_eq!(real[0].4, [3, 0, 0, 0]);
    // One other row for a day and a surface, whatever overflowed.
    let other: Vec<_> = rows.iter().filter(|row| row.2 == OTHER).cloned().collect();
    assert_eq!(
        other,
        vec![
            (
                today,
                "ios".into(),
                OTHER.into(),
                OTHER.into(),
                [11, 0, 0, 0]
            ),
            (
                today,
                "macos".into(),
                OTHER.into(),
                OTHER.into(),
                [2, 1, 0, 0]
            ),
        ]
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_mac_that_was_off_for_ten_days_makes_no_other_row() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let base = server(true, status_settings()).await;
    let mac = person(&su, workspace(&su).await, "member").await;
    // The only Mac: a version nobody has, on ten days, and the update in the middle.
    let lines: Vec<Value> = (0..10)
        .map(|n| {
            let version = if n < 5 { "0.1.50" } else { "0.1.49" };
            line(before(today, n), "macos", version, "1", [8, 0, 1, 0])
        })
        .collect();
    sent(&base, &mac, lines).await;
    assert_eq!(versions_and_other(&su).await, (2, 0));
    assert_eq!(rows(&su).await.len(), 10);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_person_sends_twelve_times_an_hour_and_200_sessions_a_day() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let base = server(true, status_settings()).await;
    let home = workspace(&su).await;
    let me = person(&su, home, "member").await;
    let runs = |sessions: i64| vec![line(today, "ios", "0.1.50", "3112", [sessions, 0, 0, 0])];

    sent(&base, &me, runs(150)).await;
    let over = body(runs(51));
    let response = send(&base, &me.token, &over).await;
    assert_eq!(response.status(), 429);
    let wait: i64 = response.headers()["retry-after"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    let midnight = 86_400 - Utc::now().timestamp().rem_euclid(86_400);
    assert!(
        (wait - midnight).abs() <= 5,
        "until the next UTC day: {wait} {midnight}"
    );
    assert_eq!(
        rows(&su).await[0].4,
        [150, 0, 0, 0],
        "nothing of it was kept"
    );
    assert_eq!(batches(&su).await, 1, "so the same batch is good tomorrow");
    sent(&base, &me, runs(50)).await;
    sent(&base, &me, runs(0)).await;
    assert_eq!(send(&base, &me.token, &body(runs(1))).await.status(), 429);

    // Five so far. A refused body is a send too.
    for n in 0..7 {
        let status = send(&base, &me.token, &json!({"n": n}))
            .await
            .status()
            .as_u16();
        assert_eq!(status, 400, "send {}", n + 6);
    }
    let response = send(&base, &me.token, &body(runs(0))).await;
    assert_eq!(response.status(), 429, "the thirteenth");
    let wait: i64 = response.headers()["retry-after"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((3_500..=3_600).contains(&wait), "{wait}");
    let colleague = person(&su, home, "member").await;
    sent(&base, &colleague, runs(200)).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn requests_that_overlap_add_up() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let base = server(true, status_settings()).await;
    let home = workspace(&su).await;
    let mut tasks = Vec::new();
    let mut people = Vec::new();
    for _ in 0..8 {
        people.push(person(&su, home, "member").await);
    }
    let started = std::sync::Arc::new(tokio::sync::Barrier::new(people.len() * 3));
    for who in &people {
        for _ in 0..3 {
            let (base, token, started) = (base.clone(), who.token.clone(), started.clone());
            tasks.push(tokio::spawn(async move {
                let body = body(vec![
                    line(today, "ios", "0.1.50", "3112", [3, 1, 1, 0]),
                    line(today, "macos", "0.1.50", "7", [2, 0, 0, 2]),
                ]);
                started.wait().await;
                send(&base, &token, &body).await.status().as_u16()
            }));
        }
    }
    for task in tasks {
        assert_eq!(task.await.unwrap(), 204);
    }
    assert_eq!(
        rows(&su).await,
        vec![
            (
                today,
                "ios".into(),
                "0.1.50".into(),
                "3112".into(),
                [72, 24, 24, 0]
            ),
            (
                today,
                "macos".into(),
                "0.1.50".into(),
                "7".into(),
                [48, 0, 0, 48]
            ),
        ]
    );
    assert_eq!(batches(&su).await, 24);
}

async fn columns(su: &PgPool, table: &str) -> Vec<(String, String)> {
    sqlx::query_as(
        "SELECT column_name::text, data_type::text FROM information_schema.columns \
          WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name",
    )
    .bind(table)
    .fetch_all(su)
    .await
    .unwrap()
}

async fn audit_rows(su: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_log")
        .fetch_one(su)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn nothing_says_who_sent_it_in_a_table_or_the_audit_log() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let base = server(true, status_settings()).await;
    let me = person(&su, workspace(&su).await, "member").await;
    let audited = audit_rows(&su).await;

    let first = body(vec![line(today, "ios", "0.1.50", "3112", [150, 0, 0, 0])]);
    for (body, status) in [
        (&first, 204),
        (&first, 204),
        (
            &body(vec![line(today, "ios", "0.1.50", "3112", [100, 0, 0, 0])]),
            429,
        ),
        (&json!({"lines": []}), 400),
    ] {
        assert_eq!(send(&base, &me.token, body).await.status().as_u16(), status);
    }
    assert_eq!(audit_rows(&su).await, audited, "no audit row for a send");

    let of = |columns: &[(&str, &str)]| -> Vec<(String, String)> {
        columns
            .iter()
            .map(|(name, kind)| (name.to_string(), kind.to_string()))
            .collect()
    };
    assert_eq!(
        columns(&su, "app_run_daily").await,
        of(&[
            ("app_version", "text"),
            ("build", "text"),
            ("crashed", "bigint"),
            ("day", "date"),
            ("ended_unknown", "bigint"),
            ("screen_lost", "bigint"),
            ("sessions", "bigint"),
            ("surface", "text"),
        ])
    );
    assert_eq!(
        columns(&su, "app_run_batch").await,
        of(&[("batch", "uuid"), ("received_on", "date")])
    );
    let kept: Vec<(String, NaiveDate)> =
        sqlx::query_as("SELECT batch::text, received_on FROM app_run_batch")
            .fetch_all(&su)
            .await
            .unwrap();
    assert_eq!(
        kept,
        vec![(first["batch"].as_str().unwrap().to_string(), today)]
    );
}

/// ADR-0238 증보 1: the app asks before it tells the person anything. What a missing field means is held by
/// `routes::workspaces`' unit tests.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_signed_in_app_reads_whether_the_server_takes_app_runs_and_nobody_else_does() {
    let _lock = test_lock().await;
    let (su, _) = clean().await;
    let home = workspace(&su).await;
    let http = reqwest::Client::new();
    for enabled in [true, false] {
        // With the operator's reading door shut too: the app is told about the send.
        let base = server(enabled, StatusSettings::default()).await;
        let url = format!("{base}/v1/workspaces/{home}");
        for role in ["owner", "member", "guest"] {
            let who = person(&su, home, role).await;
            let shown: Value = http
                .get(&url)
                .bearer_auth(&who.token)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(
                shown["workspace"]["appRunsEnabled"], enabled,
                "{role}: {shown}"
            );
        }
        let stranger = person(&su, workspace(&su).await, "owner").await;
        for (what, request) in [
            ("no login", http.get(&url)),
            (
                "another workspace",
                http.get(&url).bearer_auth(&stranger.token),
            ),
            ("the health answer", http.get(format!("{base}/healthz"))),
            ("the public status", http.get(format!("{base}/v1/status"))),
        ] {
            let response = request.send().await.unwrap();
            let status = response.status().as_u16();
            let text = response.text().await.unwrap();
            assert!(
                !text.to_lowercase().contains("appruns"),
                "{what} {status}: {text}"
            );
            assert!(!text.contains("app-runs"), "{what}: {text}");
            if what == "no login" {
                assert_eq!(status, 401);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// the binary
// ---------------------------------------------------------------------------

/// A running `momo-server`, killed by its own PID if a test panics.
struct Server {
    child: Child,
    log: PathBuf,
    base: String,
}

impl Server {
    /// Start the binary with nothing in its environment but what is named here.
    async fn start(extra: &[(&str, &str)]) -> Server {
        let port = {
            let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("a free port");
            probe.local_addr().expect("addr").port()
        };
        let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL parses");
        let url = format!(
            "postgres://momo_app:{}@{}:{}/{}",
            momo_app_password(),
            options.get_host(),
            options.get_port(),
            options.get_database().unwrap_or("momo")
        );
        let log = std::env::temp_dir().join(format!("momo-app-runs-{}.log", Uuid::new_v4()));
        let sink = File::create(&log).expect("log file");
        let mut command = Command::new(env!("CARGO_BIN_EXE_momo-server"));
        command
            .env_clear()
            .env("HOST", "127.0.0.1")
            .env("PORT", port.to_string())
            .env("DATABASE_URL", url)
            .env("JWT_HMAC", TEST_JWT_SECRET)
            .env(
                "WEBHOOK_INGRESS_MASTER_KEY",
                "app-runs-test-ingress-key-0123456789abcdef",
            )
            .env(
                "OUTBOUND_WEBHOOK_MASTER_KEY",
                "app-runs-test-outbound-key-0123456789abcdef",
            )
            .env("MOMO_ENV", "local")
            .env("MOMO_SCHEDULER_ENABLED", "0")
            .env("OORT_STATUS_ENABLED", "true")
            .env("OORT_STATUS_TOKEN", STATUS_TOKEN)
            .env("RUST_LOG", "info,momo_server=trace")
            .env("NO_COLOR", "1")
            .stdout(Stdio::from(sink.try_clone().expect("clone log")))
            .stderr(Stdio::from(sink));
        for (key, value) in extra {
            command.env(key, value);
        }
        let mut server = Server {
            child: command.spawn().expect("spawn momo-server"),
            log,
            base: format!("http://127.0.0.1:{port}"),
        };
        server.wait_for_log("listening").await;
        server
    }

    fn log(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }

    async fn wait_for_log(&mut self, needle: &str) {
        let started = Instant::now();
        while !self.log().contains(needle) {
            if let Ok(Some(status)) = self.child.try_wait() {
                panic!(
                    "momo-server exited ({status}) before {needle:?}:\n{}",
                    self.log()
                );
            }
            assert!(
                started.elapsed() < Duration::from_secs(40),
                "no {needle:?} in:\n{}",
                self.log()
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        let _ = std::fs::remove_file(&self.log);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn booted_with_the_switch_off_it_purges_and_has_neither_path() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let me = person(&su, workspace(&su).await, "owner").await;
    // The week that holds the day 90 days ago stays whole; the one before it goes whole.
    let ninety = before(today, 90);
    let kept_monday = before(ninety, u64::from(ninety.weekday().num_days_from_monday()));
    sqlx::query("INSERT INTO app_run_daily SELECT 'ios', '1', '1', $1::date + n, 1, 0, 0, 0 FROM generate_series(-7, 6) n")
        .bind(kept_monday)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app_run_batch VALUES (gen_random_uuid(), $1::date - 31), (gen_random_uuid(), $1::date - 30)")
        .bind(today)
        .execute(&su)
        .await
        .unwrap();
    // Anything but the exact word is off.
    for switch in [None, Some("TRUE"), Some("1"), Some(" true ")] {
        let extra: Vec<(&str, &str)> = switch
            .iter()
            .map(|value| ("MOMO_APP_RUNS", *value))
            .collect();
        let mut server = Server::start(&extra).await;
        server.wait_for_log("app runs purged").await;
        let monday = last_monday(today);
        let week = format!("?from={monday}&to={}", monday + Days::new(6));
        assert_eq!(
            read(&server.base, Some(STATUS_TOKEN), &week).await.0,
            404,
            "{switch:?}"
        );
        let body = body(vec![line(today, "ios", "0.1.50", "3112", [1, 0, 0, 0])]);
        assert_eq!(
            send(&server.base, &me.token, &body).await.status(),
            404,
            "{switch:?}"
        );
        let status = reqwest::Client::new()
            .get(format!("{}/v1/status", server.base))
            .header(STATUS_TOKEN_HEADER, STATUS_TOKEN)
            .send()
            .await
            .unwrap();
        assert!(status.status() != 404, "the status door itself is open");
    }
    let days: Vec<NaiveDate> = rows(&su).await.into_iter().map(|row| row.0).collect();
    let week: Vec<NaiveDate> = (0..7).map(|n| kept_monday + Days::new(n)).collect();
    assert_eq!(days, week);
    let received: Vec<NaiveDate> = sqlx::query_scalar("SELECT received_on FROM app_run_batch")
        .fetch_all(&su)
        .await
        .unwrap();
    assert_eq!(received, vec![before(today, 30)]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn booted_with_the_switch_on_the_log_never_says_who_sent() {
    let _lock = test_lock().await;
    let (su, today) = clean().await;
    let me = person(&su, workspace(&su).await, "member").await;
    let audited = audit_rows(&su).await;
    let mut server = Server::start(&[("MOMO_APP_RUNS", "true")]).await;
    server.wait_for_log("app runs purged").await;

    let first = body(vec![line(today, "ios", "0.1.50", "3112", [150, 0, 0, 0])]);
    let mut asked = vec![first.clone(), first.clone()];
    asked.push(body(vec![line(
        today,
        "ios",
        "0.1.50",
        "3112",
        [100, 0, 0, 0],
    )]));
    asked.push(json!({"batch": Uuid::new_v4(), "lines": [], "sender": email(me.id)}));
    let mut statuses = Vec::new();
    for body in &asked {
        statuses.push(send(&server.base, &me.token, body).await.status().as_u16());
    }
    // The database refuses: the api may not run the function for a moment.
    sqlx::query("REVOKE EXECUTE ON FUNCTION momo_app_runs_private.add_app_runs(uuid, jsonb, integer, integer) FROM momo_app")
        .execute(&su)
        .await
        .unwrap();
    asked.push(body(vec![line(
        today,
        "ios",
        "0.1.50",
        "3112",
        [1, 0, 0, 0],
    )]));
    let refused = send(&server.base, &me.token, asked.last().unwrap())
        .await
        .status()
        .as_u16();
    sqlx::query("GRANT EXECUTE ON FUNCTION momo_app_runs_private.add_app_runs(uuid, jsonb, integer, integer) TO momo_app")
        .execute(&su)
        .await
        .unwrap();
    statuses.push(refused);
    while statuses.len() < 13 {
        statuses.push(
            send(&server.base, &me.token, &json!({}))
                .await
                .status()
                .as_u16(),
        );
    }
    assert_eq!(
        statuses,
        [204, 204, 429, 400, 500, 400, 400, 400, 400, 400, 400, 400, 429]
    );

    server.wait_for_log("app_runs.add").await;
    let log = server.log();
    let token_id = momo_auth::verify_app_access(&me.token, TEST_JWT_SECRET)
        .expect("our own token")
        .token_id;
    let mut secrets = vec![
        ("the member", me.id.to_string()),
        ("the member, bare", me.id.simple().to_string()),
        ("the workspace", me.workspace.to_string()),
        ("the address", email(me.id)),
        ("the token", me.token.clone()),
        ("the token's id", format!("{token_id:?}")),
    ];
    for body in &asked {
        secrets.push(("a batch", body["batch"].as_str().unwrap().to_string()));
    }
    for (what, secret) in secrets {
        assert!(!log.contains(&secret), "the log names {what}:\n{log}");
    }
    assert_eq!(audit_rows(&su).await, audited);
    assert_eq!(rows(&su).await[0].4, [150, 0, 0, 0]);
}
