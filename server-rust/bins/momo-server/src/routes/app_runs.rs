//! ADR-0238 (#8174) — how often the app was used and how often it went down: counts of a day and nothing else.
//!
//! ```text
//! POST /v1/app-runs                         a person's full app session   → 204
//! GET  /v1/status/app-runs?from=…&to=…      the operator status token     → one finished week
//! ```
//!
//! * **D3's fields are all there is.** Both structs refuse a field they do not know, so a client cannot start sending
//!   something new before the ADR says so.
//! * **The sender opens the door and is forgotten.** `Principal` is used for the limits in memory
//!   ([`crate::app_runs`]) and goes nowhere else: no row, no log line, no audit row. A refusal says nothing about it.
//! * **A new batch, one that came before and one that went to 『그 밖의 판』 all answer the same 204.**
//! * **Reading is the installation operator's** (R86), by the read-only status token of ADR-0234, one finished UTC week
//!   (Monday to Sunday) at a time: any other period could be subtracted down to one day (D5).
//! * Off (`MOMO_APP_RUNS` not exactly `true`), neither path is mounted: both are the 404 of an unknown path.

use std::net::SocketAddr;
use std::time::Duration;

use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{Extensions, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use chrono::{Datelike, Days, NaiveDate, Utc, Weekday};
use momo_auth::Principal;
use momo_db::sqlx;
use serde::{Deserialize, Serialize};
use uuid::{Uuid, Variant};

use crate::app_runs::{refused, Added, Batch, SESSIONS_PER_PERSON};
use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::rate_limit::{client_ip, too_many_requests};
use crate::routes::metrics::operator_token_presented;
use crate::routes::shared::require_human;
use crate::routes::status::{
    record_failed_token_attempt, with_status_headers, STATUS_TOKEN_RATE_LIMIT_PREFIX,
};
use crate::AppState;

/// D3: the largest body.
pub const BODY_LIMIT: usize = 4 * 1024;
const LINES_MAX: usize = 14;
/// Not in the ADR: long enough for any version, short enough that fourteen lines fit the body.
const VERSION_MAX: usize = 32;
const DAYS_BACK: u64 = 14;
const DAYS_AHEAD: u64 = 1;

const APP_SESSION_ONLY: &str = "app runs need a person's app session";
const BAD_BODY: &str =
    "body must be {batch: a UUIDv4, lines: 1 to 14 of {day, surface, app_version, build, \
     sessions, crashed, ended_unknown, screen_lost}} within the limits and nothing else";
const BAD_WEEK: &str =
    "from and to must be the Monday and the Sunday (YYYY-MM-DD, UTC) of one finished week";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppRunBatchRequest {
    batch: String,
    lines: Vec<AppRunLine>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Surface {
    Ios,
    Macos,
}

/// One line, in the names of D3. The add function reads the same names.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AppRunLine {
    day: String,
    surface: Surface,
    app_version: String,
    build: String,
    sessions: u32,
    crashed: u32,
    ended_unknown: u32,
    screen_lost: u32,
}

/// `YYYY-MM-DD` and no other spelling of a date.
fn iso_day(raw: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(raw, "%Y-%m-%d")
        .ok()
        .filter(|day| day.to_string() == raw)
}

/// Digits and dots only (`0.1.50`, `3112`). So the name of 『그 밖의 판』 (`other`) can never come from a client.
fn version_text(raw: &str) -> bool {
    raw.len() <= VERSION_MAX
        && raw
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

fn uuid_v4(raw: &str) -> Option<Uuid> {
    let id = Uuid::parse_str(raw).ok()?;
    (raw.len() == 36 && id.get_version_num() == 4 && id.get_variant() == Variant::RFC4122)
        .then_some(id)
}

/// D3's rules over the whole batch. One bad line is a bad batch.
fn checked(request: AppRunBatchRequest, today: NaiveDate) -> Option<Batch> {
    let id = uuid_v4(&request.batch)?;
    let first = today.checked_sub_days(Days::new(DAYS_BACK))?;
    let last = today.checked_add_days(Days::new(DAYS_AHEAD))?;
    if !(1..=LINES_MAX).contains(&request.lines.len()) {
        return None;
    }
    let mut sessions: u64 = 0;
    for line in &request.lines {
        let down =
            u64::from(line.crashed) + u64::from(line.ended_unknown) + u64::from(line.screen_lost);
        if !(first..=last).contains(&iso_day(&line.day)?)
            // A line of a day the app was not used says nothing, and could still open a row of 『그 밖의 판』.
            || line.sessions == 0
            || !version_text(&line.app_version)
            || !version_text(&line.build)
            || down > u64::from(line.sessions)
        {
            return None;
        }
        sessions += u64::from(line.sessions);
    }
    Some(Batch {
        id,
        lines: serde_json::to_value(&request.lines).ok()?,
        sessions: u32::try_from(sessions)
            .ok()
            .filter(|sum| *sum <= SESSIONS_PER_PERSON)?,
    })
}

/// `POST /v1/app-runs`.
pub async fn add(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    body: Result<Json<AppRunBatchRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    // Defense in depth: the route is only mounted while the switch is on.
    if !state.app_runs_enabled {
        return Err(ApiError::not_found("not found"));
    }
    require_human(&principal, APP_SESSION_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(APP_SESSION_ONLY));
    }
    if let Err(retry_after) = state.app_run_intake.count_send(principal.member_id) {
        return Ok(too_many_requests(retry_after));
    }
    let Json(request) = body.map_err(|rejection| {
        if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
            ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "body is larger than 4 KiB")
        } else {
            ApiError::bad_request(BAD_BODY)
        }
    })?;
    let batch =
        checked(request, Utc::now().date_naive()).ok_or_else(|| ApiError::bad_request(BAD_BODY))?;
    let added = state
        .app_run_intake
        .add(
            &state.pool,
            principal.workspace_id,
            principal.member_id,
            batch,
        )
        .await?;
    Ok(match added {
        Added::Counted => StatusCode::NO_CONTENT.into_response(),
        Added::OverSessions { retry_after } => too_many_requests(retry_after),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppRunWeekQuery {
    from: String,
    to: String,
}

#[derive(Serialize)]
struct AppRunWeekRow {
    surface: String,
    app_version: String,
    build: String,
    sessions: i64,
    crashed: i64,
    ended_unknown: i64,
    screen_lost: i64,
}

#[derive(Serialize)]
struct AppRunWeekResponse {
    from: String,
    to: String,
    rows: Vec<AppRunWeekRow>,
}

/// Monday to Sunday, and Sunday is over.
fn finished_week(query: &AppRunWeekQuery, today: NaiveDate) -> Option<(NaiveDate, NaiveDate)> {
    let (from, to) = (iso_day(&query.from)?, iso_day(&query.to)?);
    (from.weekday() == Weekday::Mon
        && from.checked_add_days(Days::new(6)) == Some(to)
        && to < today)
        .then_some((from, to))
}

async fn read_week(
    state: &AppState,
    query: Result<Query<AppRunWeekQuery>, QueryRejection>,
) -> Result<AppRunWeekResponse, ApiError> {
    let (from, to) = query
        .ok()
        .and_then(|Query(query)| finished_week(&query, Utc::now().date_naive()))
        .ok_or_else(|| ApiError::bad_request(BAD_WEEK))?;
    let rows: Vec<(String, String, String, i64, i64, i64, i64)> = sqlx::query_as(
        "SELECT surface, app_version, build, sessions, crashed, ended_unknown, screen_lost \
           FROM momo_app_runs_private.sum_app_runs_week($1, $2)",
    )
    .bind(from)
    .bind(to)
    .fetch_all(&state.pool)
    .await
    .map_err(|error| refused("app_runs.week", error))?;
    Ok(AppRunWeekResponse {
        from: from.to_string(),
        to: to.to_string(),
        rows: rows
            .into_iter()
            .map(
                |(surface, app_version, build, sessions, crashed, ended_unknown, screen_lost)| {
                    AppRunWeekRow {
                        surface,
                        app_version,
                        build,
                        sessions,
                        crashed,
                        ended_unknown,
                        screen_lost,
                    }
                },
            )
            .collect(),
    })
}

/// `GET /v1/status/app-runs`. The door is the one of `GET /metrics`: exactly one right `X-Oort-Status-Token` and no
/// `Authorization` header, wrong tries counted per address on the budget the three operator doors share.
pub async fn week(
    State(state): State<AppState>,
    query: Result<Query<AppRunWeekQuery>, QueryRejection>,
    headers: HeaderMap,
    extensions: Extensions,
) -> Response {
    // Defense in depth: the route is only mounted while both switches are on.
    if !(state.app_runs_enabled && state.status.enabled) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let peer = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| *addr);
    let ip = client_ip(&headers, peer);
    let exhausted = ip.as_deref().and_then(|ip| {
        state.rate_limit.limiter.exhausted(
            &format!("{STATUS_TOKEN_RATE_LIMIT_PREFIX}:{ip}"),
            state.status.failed_token_per_ip_limit,
            Duration::from_secs(state.rate_limit.config.window_seconds),
        )
    });
    if let Some(retry_after) = exhausted {
        return with_status_headers(too_many_requests(retry_after));
    }
    if !operator_token_presented(&state, &headers) {
        return record_failed_token_attempt(
            &state,
            ip.as_deref(),
            "app runs need the operator status token in X-Oort-Status-Token",
        );
    }
    with_status_headers(match read_week(&state, query).await {
        Ok(week) => Json(week).into_response(),
        Err(error) => error.into_response(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_auth::PrincipalKind;
    use serde_json::json;

    const BATCH: &str = "6f2c1f0e-8a4b-4c1d-9e2f-0a1b2c3d4e5f";

    fn today() -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 12, 24).unwrap()
    }

    fn line() -> serde_json::Value {
        json!({"day": "2026-12-24", "surface": "ios", "app_version": "0.1.50", "build": "3112",
               "sessions": 10, "crashed": 1, "ended_unknown": 2, "screen_lost": 3})
    }

    fn sum_of(body: serde_json::Value) -> Option<u32> {
        let request = serde_json::from_value(body).ok()?;
        checked(request, today()).map(|batch| batch.sessions)
    }

    fn with(change: impl Fn(&mut serde_json::Value)) -> Option<u32> {
        let mut line = line();
        change(&mut line);
        sum_of(json!({"batch": BATCH, "lines": [line]}))
    }

    #[test]
    fn one_line_is_taken_exactly_within_the_limits_of_d3() {
        assert_eq!(with(|_| {}), Some(10));
        for (field, good, bad) in [
            ("day", json!("2026-12-10"), json!("2026-12-09")),
            ("day", json!("2026-12-25"), json!("2026-12-26")),
            ("day", json!("2026-12-24"), json!("2026-12-24T09:00:00Z")),
            ("surface", json!("macos"), json!("android")),
            ("app_version", json!("1"), json!("0.1.50-rc1")),
            ("app_version", json!("9".repeat(32)), json!("9".repeat(33))),
            ("app_version", json!("1.2.3.4"), json!("1..2")),
            ("app_version", json!("0"), json!("")),
            ("app_version", json!("1.0"), json!("other")),
            ("app_version", json!("1.0"), json!("그 밖의 판")),
            ("build", json!("1.2"), json!("1.")),
            ("build", json!("3112"), json!("3112 ")),
            ("build", json!("3112"), json!("٣١١٢")),
            ("sessions", json!(6), json!(5)),
            ("sessions", json!(200), json!(201)),
            ("crashed", json!(5), json!(6)),
            ("crashed", json!(0), json!(-1)),
            ("ended_unknown", json!(0), json!(1.5)),
            ("screen_lost", json!(0), json!("0")),
        ] {
            assert!(
                with(|line| line[field] = good.clone()).is_some(),
                "{field} {good}"
            );
            assert_eq!(
                with(|line| line[field] = bad.clone()),
                None,
                "{field} {bad}"
            );
        }
        for day in [
            "2026-12-1",
            "20261224",
            " 2026-12-24",
            "+2026-12-24",
            "2026-02-30",
        ] {
            assert_eq!(with(|line| line["day"] = json!(day)), None, "{day}");
        }
        // A day without a single use is not a line.
        let only = |sessions: u32| {
            with(|line| {
                for count in ["crashed", "ended_unknown", "screen_lost"] {
                    line[count] = json!(0);
                }
                line["sessions"] = json!(sessions);
            })
        };
        assert_eq!((only(1), only(0)), (Some(1), None));
        assert_eq!(with(|line| line["device"] = json!("iPhone")), None);
        assert_eq!(
            with(|line| {
                line.as_object_mut().unwrap().remove("screen_lost");
            }),
            None
        );
    }

    /// Every narrow credential of today is stopped in front of the handler (the PostgreSQL suite sends each).
    /// This is for the one that comes later, like the sign-in before the password of ADR-0237: a person
    /// without the marker of a full session gets no further than here.
    #[tokio::test]
    async fn the_handler_itself_wants_a_person_and_a_full_session() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .expect("a pool that never connects");
        let state = AppState::new(pool, "secret".into(), "ws://127.0.0.1:1".to_string())
            .with_app_runs_enabled(true);
        let ask = |kind: PrincipalKind, full: bool| {
            let principal = Principal {
                member_id: Uuid::new_v4(),
                workspace_id: Uuid::new_v4(),
                token_id: Some(Uuid::new_v4()),
                scopes: vec![],
                kind,
            };
            let body = Json(AppRunBatchRequest {
                batch: "not a batch".into(),
                lines: vec![],
            });
            let state = state.clone();
            async move {
                let full = full.then_some(Extension(FullPersonSession));
                add(State(state), Extension(principal), full, Ok(body))
                    .await
                    .expect_err("never a good batch")
                    .status
            }
        };
        assert_eq!(
            ask(PrincipalKind::Human, true).await,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            ask(PrincipalKind::Human, false).await,
            StatusCode::FORBIDDEN
        );
        assert_eq!(ask(PrincipalKind::Agent, true).await, StatusCode::FORBIDDEN);
        assert_eq!(
            ask(PrincipalKind::WorkHost, true).await,
            StatusCode::FORBIDDEN
        );
    }

    #[test]
    fn a_batch_has_one_to_fourteen_lines_and_at_most_200_sessions() {
        let batch = |n: usize, sessions: u32| {
            let mut line = line();
            line["sessions"] = json!(sessions);
            sum_of(json!({"batch": BATCH, "lines": vec![line; n]}))
        };
        assert_eq!(batch(0, 10), None);
        assert_eq!(batch(14, 14), Some(196));
        assert_eq!(batch(15, 6), None);
        assert_eq!(batch(2, 100), Some(200));
        assert_eq!(batch(4, 51), None);
        assert_eq!(
            sum_of(json!({"batch": BATCH, "lines": [line()], "sender": "me"})),
            None
        );
    }

    #[test]
    fn a_batch_id_is_a_uuid_v4_in_its_one_spelling() {
        let of = |id: &str| sum_of(json!({"batch": id, "lines": [line()]}));
        assert!(of(BATCH).is_some());
        for bad in [
            "6f2c1f0e-8a4b-1c1d-9e2f-0a1b2c3d4e5f",
            "019b5c1e-8a4b-7c1d-9e2f-0a1b2c3d4e5f",
            "6f2c1f0e-8a4b-4c1d-1e2f-0a1b2c3d4e5f",
            "6f2c1f0e8a4b4c1d9e2f0a1b2c3d4e5f",
            "{6f2c1f0e-8a4b-4c1d-9e2f-0a1b2c3d4e5f}",
            "00000000-0000-0000-0000-000000000000",
            "today",
        ] {
            assert_eq!(of(bad), None, "{bad}");
        }
    }

    #[test]
    fn fourteen_of_the_longest_lines_fit_the_body() {
        let mut line = line();
        line["surface"] = json!("macos");
        line["app_version"] = json!("9".repeat(VERSION_MAX));
        line["build"] = json!("9".repeat(VERSION_MAX));
        for count in ["sessions", "crashed", "ended_unknown", "screen_lost"] {
            line[count] = json!(200);
        }
        let body = json!({"batch": BATCH, "lines": vec![line; LINES_MAX]}).to_string();
        assert!(body.len() <= BODY_LIMIT, "{}", body.len());
    }

    #[test]
    fn a_period_is_one_finished_week_from_monday_to_sunday() {
        // 2026-12-24 is a Thursday.
        let week = |from: &str, to: &str| {
            finished_week(
                &AppRunWeekQuery {
                    from: from.into(),
                    to: to.into(),
                },
                today(),
            )
            .is_some()
        };
        assert!(week("2026-12-14", "2026-12-20"));
        assert!(!week("2026-12-21", "2026-12-27"), "this week");
        assert!(!week("2026-12-15", "2026-12-21"), "a Tuesday");
        assert!(!week("2026-12-14", "2026-12-14"), "one day");
        assert!(!week("2026-12-07", "2026-12-20"), "two weeks");
        assert!(!week("2026-12-14", "2026-12-19"));
        assert!(!week("2026-12-14", "2026-12-20T00:00:00Z"));
        let sunday = NaiveDate::from_ymd_opt(2026, 12, 20).unwrap();
        let query = AppRunWeekQuery {
            from: "2026-12-14".into(),
            to: "2026-12-20".into(),
        };
        assert!(
            finished_week(&query, sunday).is_none(),
            "Sunday is not over"
        );
    }
}
