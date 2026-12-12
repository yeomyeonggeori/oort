//! #7111 — signal run counts fed to the ceilings (ADR-0235 D9 · P5 · S8 and its #7111 amendment).
//!
//! Needs an isolated pgvector/pg18 superuser `DATABASE_URL` (`--ignored --test-threads=1`); the
//! harness applies every migration and `bootstrap_roles.sql`. Counting runs as `momo_app` with
//! `SET LOCAL app.workspace_id`, so RLS is in play. Rows are seeded as the superuser.
//!
//! | test | goes red when |
//! |---|---|
//! | `the_agent_day_sums_every_address_and_holds_a_fresh_one` | the agent count is narrowed to the address |
//! | `another_agents_runs_and_ordinary_runs_stay_out` | the agent predicate is dropped, the address count is narrowed to the agent, or the receipt join becomes a left join (dropping only `ar.workspace_id = $1` stays green: RLS still bounds it) |
//! | `windows_are_the_last_sixty_minutes_and_the_last_twenty_four_hours` | either window changes length, the day becomes a calendar day or the upper bound goes |
//! | `the_default_count_is_as_of_the_transaction_clock` | `count_signal_runs` stops reading the database clock |
//! | `the_default_count_sees_a_run_committed_after_its_transaction_began` | the default upper bound goes back to the transaction's `now()` |

use chrono::{DateTime, Utc};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool_with_max, test_lock,
};
use momo_webhook::{
    count_signal_runs, count_signal_runs_as_of, signal_run_limit, SignalLimitDecision,
    SignalLimitHit, SignalRunCounts,
};
use uuid::Uuid;

/// The instant every count is taken at: 01:00 UTC, so 61 minutes back is already yesterday.
const AS_OF: &str = "2026-12-13T01:00:00Z";

fn as_of() -> DateTime<Utc> {
    AS_OF.parse().expect("AS_OF")
}

struct Space {
    ws: Uuid,
    author: Uuid,
    channel: Uuid,
    agents: Vec<Uuid>,
    addresses: Vec<Uuid>,
}

/// One workspace with a human author, `agents` agents and `addresses` inbound addresses on one channel.
async fn seed(su: &PgPool, tag: &str, agents: usize, addresses: usize) -> Space {
    let [ws, author, channel, audit, install] = [(); 5].map(|_| Uuid::new_v4());
    let agents: Vec<Uuid> = (0..agents).map(|_| Uuid::new_v4()).collect();
    let addresses: Vec<Uuid> = (0..addresses).map(|_| Uuid::new_v4()).collect();
    let short = &ws.simple().to_string()[..10];
    let mut sql = format!(
        "INSERT INTO workspace (id, slug, name) VALUES ('{ws}', '{tag}-{short}', '{tag}');
         INSERT INTO member (id, workspace_id, kind, display_name, handle)
           VALUES ('{author}', '{ws}', 'human', 'author', 'author-{short}');
         INSERT INTO channel (id, workspace_id, kind, name, created_by)
           VALUES ('{channel}', '{ws}', 'public', 'signals-{short}', '{author}');
         INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ('{channel}', '{ws}', 0);
         INSERT INTO audit_log (id, workspace_id, actor_member_id, action)
           VALUES ('{audit}', '{ws}', '{author}', 'webhook.issued');
         INSERT INTO workspace_plugin_install (id, workspace_id, plugin_id, installed_by, installed_audit_id)
           VALUES ('{install}', '{ws}', 'external_webhook', '{author}', '{audit}');"
    );
    for (i, agent) in agents.iter().enumerate() {
        sql.push_str(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle)
               VALUES ('{agent}', '{ws}', 'agent', 'agent', 'agent{i}-{short}');"
        ));
    }
    for (i, address) in addresses.iter().enumerate() {
        sql.push_str(&format!(
            "INSERT INTO webhook_installation (id, workspace_id, channel_id, plugin_install_id,
               author_member_id, mode, label, created_by, created_audit_id)
             VALUES ('{address}', '{ws}', '{channel}', '{install}', '{author}', 'slack_compatible',
               'address {i}', '{author}', '{audit}');"
        ));
    }
    sqlx::raw_sql(&sql)
        .execute(su)
        .await
        .expect("seed a workspace");
    Space {
        ws,
        author,
        channel,
        agents,
        addresses,
    }
}

/// `count` runs of `agent`, each made `ago` before [`AS_OF`] (a PG interval, `-1 minute` is
/// after it). With `Some(address)` each run's trigger is a message that address posted (a signal
/// run); with `None` it is an ordinary message (a mention run).
async fn runs(su: &PgPool, s: &Space, address: Option<Uuid>, agent: Uuid, ago: &str, count: usize) {
    let (ws, channel, author) = (s.ws, s.channel, s.author);
    let mut sql = String::new();
    for _ in 0..count {
        let [message, run] = [(); 2].map(|_| Uuid::new_v4());
        sql.push_str(&format!(
            "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = '{channel}';
             INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, body, props)
               SELECT '{message}', '{ws}', '{channel}', last_seq, 0, '{author}', 'signal', '{{}}'
                 FROM channel_seq WHERE channel_id = '{channel}';"
        ));
        if let Some(address) = address {
            sql.push_str(&format!(
                "INSERT INTO webhook_receipt (workspace_id, installation_id, mode, body_sha256,
                   dedupe_window_start, client_msg_id, message_id, message_seq)
                 SELECT '{ws}', '{address}', 'slack_compatible',
                        'sha256:' || encode(sha256(convert_to('{message}', 'UTF8')), 'hex'),
                        now(), '{run}', id, seq FROM message WHERE id = '{message}';"
            ));
        }
        sql.push_str(&format!(
            "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id,
               idempotency_key, created_at)
             VALUES ('{run}', '{ws}', '{agent}', '{channel}', '{message}', 'run-{run}',
               timestamptz '{AS_OF}' - interval '{ago}');"
        ));
    }
    sqlx::raw_sql(&sql).execute(su).await.expect("seed runs");
}

/// Counts as `momo_app` bound to `guc`, as of [`AS_OF`].
async fn counts(app: &PgPool, guc: Uuid, address: Uuid, agent: Uuid) -> SignalRunCounts {
    let mut tx = app.begin().await.expect("begin");
    sqlx::raw_sql(&format!("SET LOCAL app.workspace_id = '{guc}'"))
        .execute(&mut *tx)
        .await
        .expect("SET LOCAL app.workspace_id");
    let counts = count_signal_runs_as_of(&mut tx, guc, address, agent, as_of())
        .await
        .expect("count signal runs");
    tx.rollback().await.expect("rollback");
    counts
}

fn used(address_last_hour: i64, address_last_day: i64, agent_last_day: i64) -> SignalRunCounts {
    SignalRunCounts {
        address_last_hour,
        address_last_day,
        agent_last_day,
    }
}

async fn setup() -> (PgPool, PgPool) {
    ensure_schema_and_roles();
    (
        superuser_pool_with_max(2).await,
        momo_app_pool_with_max(2).await,
    )
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_agent_day_sums_every_address_and_holds_a_fresh_one() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let s = seed(&su, "sig-sum", 1, 3).await;
    let (agent, [a1, a2, a3]) = (
        s.agents[0],
        [s.addresses[0], s.addresses[1], s.addresses[2]],
    );
    runs(&su, &s, Some(a1), agent, "2 hours", 30).await;
    runs(&su, &s, Some(a2), agent, "3 hours", 29).await;
    let fresh = counts(&app, s.ws, a3, agent).await;
    assert_eq!(fresh, used(0, 0, 59), "30 + 29 over two other addresses");
    assert_eq!(signal_run_limit(fresh), SignalLimitDecision::WithinLimits);

    runs(&su, &s, Some(a2), agent, "3 hours", 1).await;
    let fresh = counts(&app, s.ws, a3, agent).await;
    assert_eq!(fresh, used(0, 0, 60), "30 + 30 over two other addresses");
    assert_eq!(
        signal_run_limit(fresh),
        SignalLimitDecision::HoldJob(SignalLimitHit::AgentDaily),
        "the third address's first job is held"
    );
    assert_eq!(counts(&app, s.ws, a1, agent).await, used(0, 30, 60));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn another_agents_runs_and_ordinary_runs_stay_out() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let s = seed(&su, "sig-other", 2, 2).await;
    let ([mine, other], [a1, a2]) = ([s.agents[0], s.agents[1]], [s.addresses[0], s.addresses[1]]);
    runs(&su, &s, Some(a1), other, "2 hours", 60).await;
    runs(&su, &s, None, mine, "2 hours", 60).await;

    // An address counts every run started from it, whichever agent took it.
    assert_eq!(counts(&app, s.ws, a1, mine).await, used(0, 60, 0));

    let fresh = counts(&app, s.ws, a2, mine).await;
    assert_eq!(
        fresh,
        used(0, 0, 0),
        "another agent's 60 and 60 mention runs"
    );
    assert_eq!(signal_run_limit(fresh), SignalLimitDecision::WithinLimits);
    // The other agent's runs are visible to the same query, so the 0 above is not a blind read.
    assert_eq!(counts(&app, s.ws, a2, other).await, used(0, 0, 60));

    // Another workspace's address and agent count 0 here and 60 in their own workspace.
    let b = seed(&su, "sig-other-b", 1, 1).await;
    runs(&su, &b, Some(b.addresses[0]), b.agents[0], "2 hours", 60).await;
    let across = counts(&app, s.ws, b.addresses[0], b.agents[0]).await;
    assert_eq!(across, used(0, 0, 0), "bound to another workspace");
    let own = counts(&app, b.ws, b.addresses[0], b.agents[0]).await;
    assert_eq!(own, used(0, 60, 60), "its own workspace");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn windows_are_the_last_sixty_minutes_and_the_last_twenty_four_hours() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let s = seed(&su, "sig-window", 1, 1).await;
    let (agent, address) = (s.agents[0], s.addresses[0]);
    // 00:01 today · 23:59 and 01:01 yesterday · 00:59 yesterday · 01:01 today (after AS_OF).
    for ago in [
        "59 minutes",
        "61 minutes",
        "23 hours 59 minutes",
        "24 hours 1 minute",
        "-1 minute",
    ] {
        runs(&su, &s, Some(address), agent, ago, 1).await;
    }
    assert_eq!(counts(&app, s.ws, address, agent).await, used(1, 3, 3));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_default_count_is_as_of_the_transaction_clock() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let s = seed(&su, "sig-now", 1, 1).await;
    let (agent, address) = (s.agents[0], s.addresses[0]);
    runs(&su, &s, Some(address), agent, "0 minutes", 2).await;
    // One run a minute ago and one 25 hours ago, by the database clock.
    sqlx::raw_sql(&format!(
        "UPDATE agent_run SET created_at = now() - interval '1 minute'
          WHERE id = (SELECT id FROM agent_run WHERE workspace_id = '{ws}' ORDER BY id LIMIT 1);
         UPDATE agent_run SET created_at = now() - interval '25 hours'
          WHERE workspace_id = '{ws}' AND created_at = timestamptz '{AS_OF}';",
        ws = s.ws
    ))
    .execute(&su)
    .await
    .expect("move the runs to the database clock");
    let mut tx = app.begin().await.expect("begin");
    sqlx::raw_sql(&format!("SET LOCAL app.workspace_id = '{}'", s.ws))
        .execute(&mut *tx)
        .await
        .expect("SET LOCAL app.workspace_id");
    let now = count_signal_runs(&mut tx, s.ws, address, agent)
        .await
        .expect("count signal runs");
    tx.rollback().await.expect("rollback");
    assert_eq!(now, used(1, 1, 1));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_default_count_sees_a_run_committed_after_its_transaction_began() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let s = seed(&su, "sig-race", 1, 1).await;
    let (agent, address) = (s.agents[0], s.addresses[0]);
    // The receive transaction begins first ...
    let mut tx = app.begin().await.expect("begin");
    sqlx::raw_sql(&format!("SET LOCAL app.workspace_id = '{}'", s.ws))
        .execute(&mut *tx)
        .await
        .expect("SET LOCAL app.workspace_id");
    std::thread::sleep(std::time::Duration::from_millis(200));
    // ... then another transaction makes a run (created_at = its own start) and commits.
    runs(&su, &s, Some(address), agent, "0 minutes", 1).await;
    sqlx::raw_sql(&format!(
        "UPDATE agent_run SET created_at = now() WHERE workspace_id = '{}'",
        s.ws
    ))
    .execute(&su)
    .await
    .expect("stamp the run with its committing transaction's clock");
    let later: bool = sqlx::query_scalar(
        "SELECT now() < (SELECT max(created_at) FROM agent_run WHERE workspace_id = $1)",
    )
    .bind(s.ws)
    .fetch_one(&mut *tx)
    .await
    .expect("compare clocks");
    assert!(later, "the run sits above this transaction's now()");
    let seen = count_signal_runs(&mut tx, s.ws, address, agent)
        .await
        .expect("count signal runs");
    tx.rollback().await.expect("rollback");
    assert_eq!(seen, used(1, 1, 1));
}
