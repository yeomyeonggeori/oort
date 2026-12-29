//! ADR-0245 CQ16-2, the part that comes before the seats (칸 5b, #8097) — the provider says 429 and how long
//! to wait: the helper's short answer waits that long **once**, if the wait still leaves the request room to
//! be answered.
//!
//! The model is a loopback HTTP server behind the shipped provider client, so the header travels the real
//! way: response → error → scrub → turn.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `the_wait_the_provider_named_is_waited_once` | `Retry-After: 1`: two requests a second apart, the answer in the room, one ledger row with what the answer cost, and the 429 on the log | the header is not read, is lost by `scrub`, or the wait is shorter |
//! | `a_date_is_a_wait_too` | the header's other form | only seconds are read |
//! | `a_second_429_is_the_end` | one wait a request: a 429 after the wait, or on a later call of the same request, ends it with the usual sentence | the wait is counted per call, or not at all |
//! | `a_wait_that_does_not_fit_is_not_begun` | a minute, no header, a header that says nothing, and a used-up quota: one request and no wait | the deadline is not asked, or a bare 429 waits a made-up time |
//! | `the_last_call_may_wait_too` | a 429 on the fourth and last call is still tried again | the wait is a new round of the loop |
//! | `a_request_stopped_while_it_waits_asks_no_more` | a person stops the run during the wait: no second request, no line | nobody looks after the wait |
//!
//! Isolated database only:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo PGHOST=127.0.0.1 PGPORT=<port> \
//!   PGUSER=momo PGPASSWORD=momo PGDATABASE=momo \
//!   cargo test -p momo-server --test team_ai_waits_out_a_429_pg -- --ignored --test-threads=1
//! ```

mod common;
#[path = "common/team_ai_world.rs"]
mod team_ai_world;

use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use momo_db::sqlx::{self, Row};
use serde_json::{json, Value};
use team_ai_world::{run_of, world, Reply, World};
use uuid::Uuid;

const ANSWER: &str = "정리했어요.";
const LIMITED: &str = "요청 한도에 걸렸어요. 잠시 뒤에 다시 불러 주세요.";

fn throttled(retry_after: Option<&str>) -> Reply {
    let body = json!({"error": {"type": "rate_limit_error", "message": "too many requests"}});
    Reply::Refuse(429, retry_after.map(str::to_string), body)
}

fn read_the_room() -> Reply {
    Reply::Call("list_members", json!({}))
}

/// The person asks in the 1:1. Returns the run.
async fn ask(w: &World) -> Uuid {
    let message = w.say(&w.me, w.dm, None, "회의록을 정리해 줘").await;
    run_of(w, message).await
}

async fn run_row(w: &World, run: Uuid) -> (String, Value) {
    let row = sqlx::query(
        "SELECT status::text AS status, COALESCE(error, 'null'::jsonb) AS error \
           FROM agent_run WHERE id = $1",
    )
    .bind(run)
    .fetch_one(&w.su)
    .await
    .expect("the run");
    (row.get("status"), row.get("error"))
}

/// What the helper said in the 1:1.
async fn said(w: &World) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT COALESCE(body, '') FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3 \
            AND type = 'text' ORDER BY seq",
    )
    .bind(w.workspace)
    .bind(w.dm)
    .bind(w.helper)
    .fetch_all(&w.su)
    .await
    .expect("the helper's lines")
}

/// `(prompt, completion, was_estimated)` of every ledger row of the run.
async fn ledger(w: &World, run: Uuid) -> Vec<(i32, i32, bool)> {
    sqlx::query(
        "SELECT prompt_tokens, completion_tokens, was_estimated FROM usage_ledger WHERE run_id = $1",
    )
    .bind(run)
    .fetch_all(&w.su)
    .await
    .expect("the ledger")
    .into_iter()
    .map(|row| (row.get(0), row.get(1), row.get(2)))
    .collect()
}

#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Log {
    /// The lines the worker writes while `work` runs.
    async fn of(work: impl std::future::Future<Output = ()>) -> String {
        let log = Log::default();
        let sink = log.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_writer(move || sink.clone())
            .finish();
        let guard = tracing::subscriber::set_default(subscriber);
        work.await;
        drop(guard);
        let written = log.0.lock().unwrap().clone();
        String::from_utf8(written).expect("a log is text")
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn the_wait_the_provider_named_is_waited_once() {
    let w = world().await;
    w.model.script([throttled(Some("1")), Reply::Say(ANSWER)]);
    let run = ask(&w).await;
    let log = Log::of(w.drain()).await;

    let arrivals = w.model.arrivals();
    assert_eq!(arrivals.len(), 2, "asked, waited, asked again");
    assert!(
        arrivals[1] - arrivals[0] >= Duration::from_secs(1),
        "not before the provider said: {:?}",
        arrivals[1] - arrivals[0]
    );
    let requests = w.model.requests();
    assert_eq!(requests[0], requests[1], "the same request");
    assert_eq!(run_row(&w, run).await.0, "succeeded");
    assert_eq!(said(&w).await, [ANSWER]);
    assert_eq!(
        ledger(&w, run).await,
        [(10, 5, false)],
        "a refused call costs nothing; the answer costs what it cost"
    );
    let calls: Option<i32> = sqlx::query_scalar(
        "SELECT (detail->>'model_calls')::int FROM audit_log \
          WHERE workspace_id = $1 AND run_id = $2 AND action = 'team_ai.turn'",
    )
    .bind(w.workspace)
    .bind(run)
    .fetch_one(&w.su)
    .await
    .expect("the turn's audit row");
    assert_eq!(calls, Some(1), "one call, tried again");
    // A 429 that was waited out is still a 429 the operator counts (CQ9).
    let counted = log
        .lines()
        .filter(|line| line.contains("status=429"))
        .count();
    assert_eq!(counted, 1, "{log}");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_date_is_a_wait_too() {
    let w = world().await;
    let when = chrono::Utc::now() + chrono::Duration::seconds(3);
    let when = when.format("%a, %d %b %Y %H:%M:%S GMT").to_string();
    w.model.script([throttled(Some(&when)), Reply::Say(ANSWER)]);
    let run = ask(&w).await;
    w.drain().await;
    let arrivals = w.model.arrivals();
    assert_eq!(arrivals.len(), 2);
    assert!(arrivals[1] - arrivals[0] >= Duration::from_secs(1));
    assert_eq!(run_row(&w, run).await.0, "succeeded");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_second_429_is_the_end() {
    for (label, script, requests) in [
        (
            "right after the wait",
            vec![throttled(Some("1")), throttled(Some("1"))],
            2,
        ),
        (
            "on a later call of the same request",
            vec![throttled(Some("1")), read_the_room(), throttled(Some("1"))],
            3,
        ),
    ] {
        let w = world().await;
        w.model.script(script);
        let run = ask(&w).await;
        w.drain().await;
        assert_eq!(w.model.requests().len(), requests, "{label}");
        let (status, error) = run_row(&w, run).await;
        assert_eq!(
            (status.as_str(), &error["code"]),
            ("failed", &json!("provider_rate_limited")),
            "{label}"
        );
        let said = said(&w).await;
        assert_eq!(said.len(), 1, "{label}: {said:?}");
        assert!(said[0].contains(LIMITED), "{label}: {said:?}");
        assert_eq!(ledger(&w, run).await.len(), 1, "{label}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_wait_that_does_not_fit_is_not_begun() {
    let quota = Reply::Refuse(
        429,
        Some("1".to_string()),
        json!({"error": {"code": "insufficient_quota", "message": "no credit left"}}),
    );
    for (label, refusal) in [
        ("a minute", throttled(Some("60"))),
        ("longer than a seat is held for it", throttled(Some("44"))),
        ("no header", throttled(None)),
        ("a header that says nothing", throttled(Some("soon"))),
        ("a quota that is used up", quota),
    ] {
        let w = world().await;
        w.model.script([refusal]);
        let run = ask(&w).await;
        let started = Instant::now();
        w.drain().await;
        assert_eq!(w.model.requests().len(), 1, "{label}");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{label}: no wait"
        );
        assert_eq!(
            run_row(&w, run).await.1["code"],
            json!("provider_rate_limited"),
            "{label}"
        );
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn the_last_call_may_wait_too() {
    let w = world().await;
    w.model.script([
        read_the_room(),
        read_the_room(),
        read_the_room(),
        throttled(Some("1")),
        Reply::Say(ANSWER),
    ]);
    let run = ask(&w).await;
    w.drain().await;
    assert_eq!(w.model.requests().len(), 5);
    let (status, error) = run_row(&w, run).await;
    assert_eq!(status, "succeeded", "{error}");
    assert_eq!(said(&w).await, [ANSWER]);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_request_stopped_while_it_waits_asks_no_more() {
    let w = world().await;
    w.model.script([throttled(Some("2")), Reply::Say(ANSWER)]);
    let run = ask(&w).await;
    let stop = async {
        while w.model.requests().is_empty() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let response = w
            .http
            .post(format!(
                "{}/v1/workspaces/{}/agent-runs/{run}/cancel",
                w.base, w.workspace
            ))
            .bearer_auth(&w.me.jwt)
            .json(&json!({}))
            .send()
            .await
            .expect("stop it");
        assert!(response.status().is_success(), "{}", response.status());
    };
    tokio::join!(w.drain(), stop);
    assert_eq!(w.model.requests().len(), 1);
    assert_eq!(run_row(&w, run).await.0, "cancelled");
    assert!(said(&w).await.is_empty());
}

mod refusals {
    use super::*;
    use team_ai_world::{seed_hosted, world_with, MODEL_CREDENTIAL};

    const AUTH: &str =
        "AI 서비스가 키를 거절했어요. 관리자는 AI 키를 확인하고, 멤버는 관리자에게 알려 주세요.";
    const FAILED: &str = "AI 서비스가 응답하지 못했어요. 잠시 뒤에 다시 불러 주세요.";
    const SLOW: &str = "지금은 제가 제때 답하지 못했어요. 잠시 뒤에 다시 불러 주세요.";
    const DETAIL: &str = "diagnostic supplied by the test model";

    fn refusal(status: u16) -> Reply {
        Reply::Refuse(
            status,
            None,
            json!({"error": {"message": format!("{DETAIL} {MODEL_CREDENTIAL}")}}),
        )
    }

    async fn check(reply: impl Fn() -> Reply, reason: &str, sentence: &str) {
        for available in [false, true] {
            let w = world_with(|config| config.team_ai_model_timeout = Duration::from_millis(500))
                .await;
            let who = if available {
                seed_hosted(&w, w.channel).await;
                &w.mate
            } else {
                &w.me
            };
            w.model.script([reply()]);
            let trigger = w
                .say(who, w.channel, None, "@oort-helper 회의록을 정리해 줘")
                .await;
            let run = run_of(&w, trigger).await;
            let log = Log::of(w.drain()).await;
            tokio::time::sleep(Duration::from_millis(210)).await;
            assert_eq!(w.model.requests().len(), 1);
            let (status, error) = run_row(&w, run).await;
            let rows: Vec<(String, Value, Value)> = sqlx::query_as(
                "SELECT m.body, m.props, a.detail FROM message m JOIN audit_log a \
                 ON a.workspace_id = m.workspace_id AND a.run_id = m.run_id \
                 WHERE m.workspace_id = $1 AND m.run_id = $2 AND a.action = 'team_ai.turn'",
            )
            .bind(w.workspace)
            .bind(run)
            .fetch_all(&w.su)
            .await
            .unwrap();
            let recorded = format!("{rows:?}{error}{log}");
            assert!(!recorded.contains(DETAIL) && !recorded.contains(MODEL_CREDENTIAL));
            assert_eq!(rows.len(), 1);
            let (body, props, audit) = &rows[0];
            assert_eq!(status, "failed");
            assert_eq!(props["reason"], reason);
            assert_eq!(error["code"], reason);
            assert_eq!(audit["outcome"], reason);
            assert_eq!(
                props["delegate"]["candidates"].as_array().unwrap().len(),
                usize::from(available)
            );
            let offer = if available {
                " 다른 에이전트에게 맡길 수 있어요."
            } else {
                ""
            };
            assert_eq!(body, &format!("{sentence}{offer}"));
        }
    }

    #[tokio::test]
    #[ignore = "needs an isolated PostgreSQL 18"]
    async fn unauthorized() {
        check(|| refusal(401), "provider_auth_failed", AUTH).await;
    }

    #[tokio::test]
    #[ignore = "needs an isolated PostgreSQL 18"]
    async fn forbidden() {
        check(|| refusal(403), "provider_auth_failed", AUTH).await;
    }

    #[tokio::test]
    #[ignore = "needs an isolated PostgreSQL 18"]
    async fn rate_limit() {
        check(|| refusal(429), "provider_rate_limited", LIMITED).await;
    }

    #[tokio::test]
    #[ignore = "needs an isolated PostgreSQL 18"]
    async fn server_error() {
        check(|| refusal(500), "provider_failed", FAILED).await;
    }

    #[tokio::test]
    #[ignore = "needs an isolated PostgreSQL 18"]
    async fn lost_connection() {
        check(|| Reply::Disconnect, "provider_failed", FAILED).await;
    }

    #[tokio::test]
    #[ignore = "needs an isolated PostgreSQL 18"]
    async fn an_answer_stopped_at_the_output_limit_is_marked() {
        let w = world().await;
        w.model.script([Reply::Limited("여기까지")]);
        let run = ask(&w).await;
        w.drain().await;
        assert_eq!(run_row(&w, run).await.0, "succeeded");
        assert_eq!(said(&w).await, ["여기까지\n\n[응답이 끊김]"]);
    }

    #[tokio::test]
    #[ignore = "needs an isolated PostgreSQL 18"]
    async fn deadline() {
        check(|| Reply::Stall, "slow", SLOW).await;
    }
}
