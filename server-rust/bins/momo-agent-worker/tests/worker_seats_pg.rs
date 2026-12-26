//! ADR-0245 CQ1 · CQ4 · CQ5 (#8097) — several turns side by side in one worker: who may sit down, how a job is held while
//! somebody works on it, and what is left of a turn that did not come to its own end.
//!
//! The **shipped worker binary** runs as a child process, so it can be asked to stop, put to sleep and woken, as a machine
//! would do it. (One test runs the worker in here: a turn has to panic, and nothing in the shipped binary does.) The model is
//! a real HTTP server on the loopback ([`slow_model`]) with gates, so how many turns are with it at an instant is counted on
//! the wire and not guessed from the time.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/<db> … \
//!   cargo test -p momo-agent-worker --test worker_seats_pg -- --ignored --test-threads=1
//! ```
//!
//! `TURN_WORKER_BIN` runs the same tests against another build of the worker.
//!
//! | test | ADR-0245 | revert that makes it red |
//! |---|---|---|
//! | `four_agents_answer_four_people_side_by_side` | CQ1-1 · 2, CQ-A 1 | one seat |
//! | `an_agent_has_one_turn_at_a_time` | CQ1-3, CQ-A 2 | drop the look at what runs from the claim |
//! | `one_person_leaves_a_seat_for_the_others` | CQ1-6, CQ-A 25 | nobody is ever full (`Table::full`) |
//! | `the_claim_knows_who_asked_and_passes_over_whoever_has_enough` | CQ1-6 | read the job alone; compare ids as they are written; leave the full ones out before the lines are made |
//! | `a_job_whose_owner_was_lost_has_nobody_beside_it` | CQ3-5, CQ4-1, CQ-A 29 | let it sit down with the others |
//! | `a_job_that_waits_to_be_alone_does_not_wait_for_a_worker_that_leaves` | CQ3-5, CQ5 | keep its lease when the worker stops |
//! | `a_turn_longer_than_its_lease_keeps_its_job` | CQ4-1, CQ-A 10 | do not lengthen the leases |
//! | `a_worker_that_was_asleep_looks_at_its_leases_first` | CQ4-1, CQ10 18 | claim before the leases are looked at; let a turn go on whose job is lost |
//! | `a_turn_that_never_ends_is_cut_off` | CQ4-2, CQ10 15 | no limit on a turn |
//! | `a_turn_that_panics_ends_alone` | CQ4-3, CQ6-4, CQ-A 8, CQ10 14 | `expect` in place of `into_inner` where the link is kept |
//! | `a_worker_that_is_stopped_hands_on_what_it_cannot_finish` | CQ5-1 · 2 · 3, CQ-A 9, CQ10 5, CQ2-9 | do not put the job back; do not count the call that was out |
//! | `a_step_that_was_cut_off_goes_on_at_once` | CQ5-3 | keep the claim on the step |
//! | `a_turn_outlasts_a_database_that_stands_still` | CQ1-7 | let nobody wait longer than two seconds for a connection of the pool |
//! | `a_drawn_picture_outlasts_a_database_that_stands_still` | CQ1-7 | the same |
//! | `with_one_seat_nothing_is_new` | CQ1-1 · 5, CQ-A 16 | run the new loop whatever the number says |

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use momo_agent_worker::provider::{
    http_provider, ChatCompletion, ChatProvider, ChatRequest, ProviderEndpoint, ProviderError,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_outbox::{claim_agent_job_sparing, AskedJob};
use momo_settings::{redacted_endpoint_label, EgressPolicy};
use momo_test_support::{database_url, momo_worker_pool};

#[path = "common/fake_api.rs"]
mod fake_api;
#[path = "common/slow_model.rs"]
mod slow_model;
#[path = "common/still_db.rs"]
mod still_db;
#[path = "common/turn_rooms.rs"]
mod turn_rooms;
#[path = "common/turn_table.rs"]
mod turn_table;
use fake_api::{AfterStore, ApiBehavior, FakeApi};
use slow_model::{Answer, Asked, Door};
use still_db::StillDb;
use turn_rooms::{send_together, until_over, Told, Worker, MASTER_KEY};
use turn_table::{company, until, Request, Table, SOON};

type Set = Vec<(&'static str, String)>;

/// The smallest picture there is (one transparent PNG pixel).
const PIXEL: &str =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhf\
                     DwAChwGA60e6kgAAAABJRU5ErkJggg==";

fn seats(n: usize) -> Set {
    vec![("WORKER_TURN_SEATS", n.to_string())]
}

/// …with a lease so short that a test can outlast it.
fn seats_with_lease(n: usize, seconds: u32) -> Set {
    let mut set = seats(n);
    set.push(("WORKER_LEASE_SECONDS", seconds.to_string()));
    set
}

/// …two of them, and the database behind a wire that can stand still.
fn seats_on(db: &StillDb) -> Set {
    let mut set = seats(2);
    set.push(("WORKER_DATABASE_URL", db.url()));
    set
}

/// Every answer behind the gate of its kind: `lost-1a2b` waits behind `lost`.
fn by_kind(asked: &Asked) -> Answer {
    let kind = asked.mark.split('-').next().unwrap_or_default().to_string();
    Answer::text(Duration::ZERO, "네, 그렇게 할게요.").behind(kind)
}

/// For so long, `holds` holds — or the test says what does not.
async fn for_a_while<F: std::future::Future<Output = bool>>(
    long: Duration,
    what: &str,
    mut holds: impl FnMut() -> F,
) {
    let since = Instant::now();
    while since.elapsed() < long {
        assert!(
            holds().await,
            "not any more after {:?}: {what}",
            since.elapsed()
        );
        tokio::time::sleep(SOON).await;
    }
}

/// It stands in line and nobody has asked the model about it.
async fn waits(table: &Table, request: &Request) -> bool {
    table.asked(request) == 0 && table.job(request.job).await.status == "pending"
}

async fn answered_once(table: &Table, request: &Request) {
    let end = table.over(request).await;
    assert_eq!(
        (end.status.as_str(), end.answers),
        ("succeeded", 1),
        "{}",
        request.sent.mark
    );
}

/// CQ-A 1. Four people ask four agents at the same instant, and nobody waits for anybody.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn four_agents_answer_four_people_side_by_side() {
    const TURN: Duration = Duration::from_secs(3);
    let table = Table::with(4, 4, |_| Answer::text(TURN, "네, 그렇게 할게요.")).await;
    let _worker = Worker::start(&table.model, &seats(4)).await;
    let asks = (0..4)
        .map(|n| table.room.ask(n, "short", &[table.room.agents[n]]))
        .collect();
    let sent = send_together(asks).await;
    let runs = until_over(&table.su, &sent, Duration::from_secs(60)).await;
    let slowest = runs.iter().filter_map(Told::waited).fold(0.0, f64::max);
    assert_eq!(
        table.model.most_open(),
        4,
        "all four were with the model at once"
    );
    assert!(
        slowest < 2.0 * TURN.as_secs_f64(),
        "the last answer took {slowest:.1} s, and a turn takes {TURN:?}"
    );
    for run in &runs {
        assert_eq!((run.status.as_str(), run.answers), ("succeeded", 1));
    }
}

/// CQ-A 2. Seats are free, and still the second request to the same agent waits for the first.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_agent_has_one_turn_at_a_time() {
    let table = Table::with(3, 2, by_kind).await;
    let [busy, free] = [table.room.agents[0], table.room.agents[1]];
    table.model.shut("short");
    let _worker = Worker::start(&table.model, &seats(4)).await;
    let first = table.ask_as(0, "short", busy).await;
    let second = table.ask_as(1, "short", busy).await;
    let other = table.ask_as(2, "short", free).await;
    table.model.wait_for(&first.sent.mark, 1).await;
    table.model.wait_for(&other.sent.mark, 1).await;
    for_a_while(Duration::from_millis(1500), "the second waits", || {
        waits(&table, &second)
    })
    .await;
    table.model.open("short");
    let ends = [table.over(&first).await, table.over(&second).await];
    assert!(ends[1].taken >= ends[0].answered, "{ends:?}");
    for request in [&first, &second, &other] {
        answered_once(&table, request).await;
        assert_eq!(table.asked(request), 1);
    }
}

/// CQ-A 25. One person asks eight agents and gets three seats. The fourth is there for whoever comes next, again and
/// again, for as long as the three are taken.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn one_person_leaves_a_seat_for_the_others() {
    let table = Table::with(2, 9, by_kind).await;
    table.model.shut("many");
    let mut many = Vec::new();
    for agent in &table.room.agents[..8] {
        many.push(table.ask_as(0, "many", *agent).await);
    }
    let _worker = Worker::start(&table.model, &seats(4)).await;
    let with_the_model = || many.iter().filter(|one| table.asked(one) > 0).count();
    until("three of the eight are with the model", || async {
        with_the_model() == 3
    })
    .await;
    for _ in 0..2 {
        let one = table.ask_as(1, "one", table.room.agents[8]).await;
        answered_once(&table, &one).await;
        assert_eq!(with_the_model(), 3, "and no fourth has sat down");
    }
    table.model.open("many");
    for request in &many {
        answered_once(&table, request).await;
    }
}

/// CQ1-6, the statement itself. Who asked stands on the job, in either case; a step of a long piece of work names nobody,
/// and there it is whoever wrote the message that started its run. What cannot be read as anybody stops no claim. Whoever
/// has enough turns is passed over, and nobody behind them in the line of the same agent goes first.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_claim_knows_who_asked_and_passes_over_whoever_has_enough() {
    let table = Table::with(2, 4, by_kind).await;
    let agents = table.room.agents.clone();
    let busy = table.room.people[0].to_string();
    let first = table.ask_as(0, "short", agents[0]).await;
    let behind = table.ask_as(1, "short", agents[0]).await;
    let step = table.ask_as(0, "short", agents[1]).await;
    let [no_id, nobody] = [
        table.ask_as(1, "short", agents[2]).await,
        table.ask_as(1, "short", agents[3]).await,
    ];
    for (request, patch) in [
        (&first, format!("payload || '{{\"author_member_id\": \"{}\"}}'", busy.to_uppercase())),
        (&step, "payload - 'author_member_id'".to_string()),
        (&no_id, "payload || '{\"author_member_id\": \"Not-An-Id\"}'".to_string()),
        (&nobody, "payload || '{\"author_member_id\": \"\", \"run_id\": \"------------------------------------\"}'".to_string()),
    ] {
        sqlx::query(&format!("UPDATE outbox SET payload = {patch} WHERE id = $1"))
            .bind(request.job)
            .execute(&table.su)
            .await
            .expect("what the job says");
    }
    let worker = momo_worker_pool().await;
    let claim = |full: Vec<String>| {
        let worker = worker.clone();
        async move {
            let claimed = claim_agent_job_sparing(&worker, 300, &full)
                .await
                .expect("a claim");
            claimed.map(|AskedJob { job, asked_by }| (job.id, asked_by))
        }
    };
    let full = || vec![busy.clone()];
    assert_eq!(
        claim(full()).await,
        Some((no_id.job, Some("not-an-id".to_string())))
    );
    assert_eq!(claim(full()).await, Some((nobody.job, None)));
    assert_eq!(
        claim(full()).await,
        None,
        "what is left is theirs, or stands behind them"
    );
    assert_eq!(
        claim(Vec::new()).await,
        Some((first.job, Some(busy.clone())))
    );
    assert_eq!(
        claim(Vec::new()).await,
        Some((step.job, Some(busy.clone())))
    );
    assert_eq!(claim(Vec::new()).await, None, "its agent is busy");
    assert_eq!(table.job(behind.job).await.status, "pending");
}

/// CQ-A 29, CQ3-5. A job that was taken over may be the one that took its worker down: it runs when nothing else does.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_job_whose_owner_was_lost_has_nobody_beside_it() {
    let table = Table::with(4, 4, by_kind).await;
    let agents = table.room.agents.clone();
    for gate in ["lost", "busy"] {
        table.model.shut(gate);
    }
    // it is there when the worker comes, before all others
    let lost = table.ask_as(0, "lost", agents[0]).await;
    dead_owner(&table, &lost).await;
    let next = table.ask_as(1, "next", agents[1]).await;
    let _worker = Worker::start(&table.model, &seats(4)).await;
    table.model.wait_for(&lost.sent.mark, 1).await;
    for_a_while(
        Duration::from_millis(1500),
        "nobody sits down beside it",
        || waits(&table, &next),
    )
    .await;
    table.model.open("lost");
    answered_once(&table, &lost).await;
    answered_once(&table, &next).await;

    // its lease runs out under a turn of this very worker, while another one runs
    table.model.shut("lost");
    let busy = table.ask_as(1, "busy", agents[1]).await;
    let lost = table.ask_as(0, "lost", agents[0]).await;
    table.model.wait_for(&busy.sent.mark, 1).await;
    table.model.wait_for(&lost.sent.mark, 1).await;
    table.lease_runs_out(lost.job).await;
    until("it is taken over", || async {
        table.job(lost.job).await.attempts == 2
    })
    .await;
    let next = table.ask_as(2, "next", agents[2]).await;
    for_a_while(
        Duration::from_millis(1500),
        "it waits for the other to leave, and nobody else sits down",
        || async { table.asked(&lost) == 1 && waits(&table, &next).await },
    )
    .await;
    table.model.open("busy");
    answered_once(&table, &busy).await;
    table.model.wait_for(&lost.sent.mark, 2).await;
    for_a_while(Duration::from_millis(1000), "and then it is alone", || {
        waits(&table, &next)
    })
    .await;
    table.model.open("lost");
    answered_once(&table, &lost).await;
    answered_once(&table, &next).await;
    assert_eq!(table.asked(&lost), 2);
}

/// The five minutes of a worker that has died with the job are over.
async fn dead_owner(table: &Table, request: &Request) {
    sqlx::query(
        "UPDATE outbox SET status = 'processing', attempts = 1, lease_owner = uuidv7(), \
                lease_acquired_at = now() - interval '10 minutes', \
                lease_expires_at = now() - interval '5 minutes' WHERE id = $1",
    )
    .bind(request.job)
    .execute(&table.su)
    .await
    .expect("its owner is gone");
}

/// CQ5. A job that waits for the others to leave has not begun when the worker is stopped. It is not put back like one that
/// has: it stays a job whose owner was lost, and the next worker finds that out at once and not in five minutes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_job_that_waits_to_be_alone_does_not_wait_for_a_worker_that_leaves() {
    let table = Table::with(2, 2, by_kind).await;
    let agents = table.room.agents.clone();
    for gate in ["lost", "busy"] {
        table.model.shut(gate);
    }
    let worker = Worker::start(&table.model, &seats(4)).await;
    let busy = table.ask_as(0, "busy", agents[0]).await;
    let lost = table.ask_as(1, "lost", agents[1]).await;
    table.model.wait_for(&busy.sent.mark, 1).await;
    table.model.wait_for(&lost.sent.mark, 1).await;
    table.lease_runs_out(lost.job).await;
    until("it is taken over, and waits", || async {
        table.job(lost.job).await.attempts == 2
    })
    .await;
    worker.ask_to_stop();
    let since = Instant::now();
    let _next = Worker::start(&table.model, &seats(4)).await;
    table.model.wait_for(&lost.sent.mark, 2).await;
    assert!(
        since.elapsed() < Duration::from_secs(8),
        "{:?}",
        since.elapsed()
    );
    assert_eq!(table.job(lost.job).await.attempts, 3);
    for gate in ["lost", "busy"] {
        table.model.open(gate);
    }
    answered_once(&table, &lost).await;
    answered_once(&table, &busy).await;
}

/// CQ-A 10. The turn takes two and a half leases, and a second worker looks for work all the time.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_turn_longer_than_its_lease_keeps_its_job() {
    let table = Table::set(company).await;
    table.model.shut("model");
    let set = seats_with_lease(4, 2);
    let _first = Worker::start(&table.model, &set).await;
    let request = table.ask("short").await;
    table.model.wait_for(&request.sent.mark, 1).await;
    let owner = table.job(request.job).await.lease_owner;
    let _second = Worker::start(&table.model, &set).await;
    for_a_while(Duration::from_secs(5), "one owner, one attempt", || async {
        let job = table.job(request.job).await;
        (job.lease_owner, job.attempts, table.asked(&request)) == (owner, 1, 1)
    })
    .await;
    table.model.open("model");
    answered_once(&table, &request).await;
    assert_eq!(table.asked(&request), 1);
}

/// CQ10 18. A machine wakes up, and the leases of its jobs have run out meanwhile. If nobody has taken them it goes on
/// where it was: it lengthens them before it looks for work, or it would find its own. If somebody has, it lets go.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_worker_that_was_asleep_looks_at_its_leases_first() {
    let set = seats_with_lease(4, 2);
    for taken in [false, true] {
        let table = Table::set(company).await;
        table.model.shut("model");
        let sleeper = Worker::start(&table.model, &set).await;
        let request = table.ask("short").await;
        table.model.wait_for(&request.sent.mark, 1).await;
        sleeper.fall_asleep();
        tokio::time::sleep(Duration::from_secs(3)).await;
        let other = if taken {
            let other = Worker::start(&table.model, &set).await;
            table.model.wait_for(&request.sent.mark, 2).await;
            Some(other)
        } else {
            None
        };
        let owner = table.job(request.job).await.lease_owner;
        sleeper.wake_up();
        if taken {
            until("what the sleeper has asked for is paid for", || async {
                table.spent(request.run).await.rows == 1
            })
            .await;
        }
        for_a_while(
            Duration::from_millis(1500),
            "the job stays where it is",
            || async {
                let job = table.job(request.job).await;
                job.lease_owner == owner && table.asked(&request) == 1 + usize::from(taken)
            },
        )
        .await;
        table.model.open("model");
        answered_once(&table, &request).await;
        assert_eq!(table.asked(&request), 1 + usize::from(taken));
        assert_eq!(table.spent(request.run).await.rows, 1 + i64::from(taken));
        drop(other);
    }
}

/// CQ10 15. The turn waits for something that never comes — here for a table somebody has locked, before it has asked
/// the model anything. It is cut off, an attempt is spent, and the next one answers.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_turn_that_never_ends_is_cut_off() {
    let table = Table::set(company).await;
    let mut set = seats_with_lease(2, 2);
    set.push(("PROVIDER_REQUEST_TIMEOUT_MS", "500".to_string()));
    let mut holder = table.su.begin().await.expect("a transaction");
    sqlx::query("LOCK TABLE provider_link IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *holder)
        .await
        .expect("nobody reads the link now");
    let _worker = Worker::start(&table.model, &set).await;
    let request = table.ask("short").await;
    until("somebody works on it", || async {
        table.job(request.job).await.status == "processing"
    })
    .await;
    // three times half a second, and the two of the lease
    let since = Instant::now();
    until("it is in line again", || async {
        table.job(request.job).await.status == "pending"
    })
    .await;
    let took = since.elapsed();
    let job = table.job(request.job).await;
    assert!(
        took > Duration::from_secs(3) && took < Duration::from_secs(8),
        "{took:?}"
    );
    assert_eq!((job.attempts, job.lease_owner), (1, None));
    assert_eq!(
        job.last_error.as_deref(),
        Some("the turn took longer than a turn may")
    );
    assert_eq!(table.asked(&request), 0);
    holder.rollback().await.expect("let the link go");
    answered_once(&table, &request).await;
}

/// CQ-A 9, CQ10 5. A deployment stops the worker. It takes nothing new, one turn still comes to its end, and the other is
/// back in line within twelve seconds — for a worker that takes it at once and not after the five minutes of a dead one's
/// lease. The call that was out is paid for, as much as can be known of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_worker_that_is_stopped_hands_on_what_it_cannot_finish() {
    let table = Table::with(3, 3, |asked| match asked.mark.split('-').next() {
        Some("soon") => Answer::text(Duration::from_secs(2), "금방 했어요."),
        _ => by_kind(asked),
    })
    .await;
    let agents = table.room.agents.clone();
    table.model.shut("late");
    let mut worker = Worker::start(&table.model, &seats(4)).await;
    let soon = table.ask_as(0, "soon", agents[0]).await;
    // an agent and the workspace's helper: the two lanes a turn can take
    let late = [
        table.ask_as(1, "late", agents[1]).await,
        table.ask_as(2, "late", table.room.helper).await,
    ];
    for request in late.iter().chain([&soon]) {
        table.model.wait_for(&request.sent.mark, 1).await;
    }
    worker.ask_to_stop();
    let stopped = Instant::now();
    worker.says("shutdown signal received").await;
    let new = table.ask_as(2, "new", agents[2]).await;

    for late in &late {
        until("the job is in line again", || async {
            table.job(late.job).await.status == "pending"
        })
        .await;
        assert!(
            stopped.elapsed() < Duration::from_secs(12),
            "{:?}",
            stopped.elapsed()
        );
        let job = table.job(late.job).await;
        assert_eq!((job.attempts, job.lease_owner), (1, None));
        assert_eq!(job.last_error.as_deref(), Some("the worker was stopped"));
        assert_eq!(
            table.run_status(late.run).await,
            "failed",
            "between two attempts"
        );
    }
    answered_once(&table, &soon).await;
    assert_eq!(table.asked(&soon), 1);
    assert!(
        waits(&table, &new).await,
        "a worker that leaves takes nothing new"
    );
    assert!(
        worker.leaves(Duration::from_secs(10)).await.is_some(),
        "and then it leaves: {}",
        worker.text()
    );
    for late in &late {
        let spent = table.spent(late.run).await;
        assert_eq!(spent.rows, 1);
        assert!(spent.prompt > 0 && spent.completion > 0, "{spent:?}");
        assert!(estimated(&table, late).await);
    }

    let since = Instant::now();
    table.model.open("late");
    let _next = Worker::start(&table.model, &seats(4)).await;
    for request in late.iter().chain([&new]) {
        answered_once(&table, request).await;
    }
    assert!(
        since.elapsed() < Duration::from_secs(15),
        "{:?}",
        since.elapsed()
    );
    for late in &late {
        assert_eq!(table.asked(late), 2);
        assert_eq!(table.spent(late.run).await.rows, 2);
    }
}

async fn estimated(table: &Table, request: &Request) -> bool {
    sqlx::query_scalar("SELECT bool_and(was_estimated) FROM usage_ledger WHERE run_id = $1")
        .bind(request.run)
        .fetch_one(&table.su)
        .await
        .expect("the ledger")
}

/// CQ5-3. A step of a long piece of work is claimed for two minutes besides its job. Cut off, it lets go of both.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_step_that_was_cut_off_goes_on_at_once() {
    let table = Table::set(company).await;
    let mut worker = Worker::start(&table.model, &seats(2)).await;
    table.model.shut("model");
    let request = table.ask("big").await;
    table.model.wait_for(&request.sent.mark, 1).await;
    table.model.open("model");
    until("the first step is answered", || async {
        table.model.answered_with(200) == 1
    })
    .await;
    table.model.shut("model");
    table.model.wait_for(&request.sent.mark, 2).await;
    worker.ask_to_stop();
    assert!(worker.leaves(Duration::from_secs(20)).await.is_some());
    table.model.open("model");
    let since = Instant::now();
    let _next = Worker::start(&table.model, &seats(2)).await;
    let end = table.over(&request).await;
    assert_eq!(end.status, "succeeded");
    assert!(
        since.elapsed() < Duration::from_secs(20),
        "{:?}",
        since.elapsed()
    );
}

/// CQ1-7. The database stands still for four seconds while a turn is on its way to the model. What a turn asks there is asked
/// once — an agent that is pinned to the team's link would end without a word, any other with the sentence of a failure — so
/// it waits for its connection as long as with one seat, and answers late.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_turn_outlasts_a_database_that_stands_still() {
    for (pinned, after) in [
        (
            true,
            "SELECT classification, classification_status, uses_owner_key",
        ),
        (false, "FROM public.model_pricing"),
    ] {
        let table = Table::set(company).await;
        if pinned {
            sqlx::query(
                "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, link_position, \
                                                 link_endpoint_label, pinned_by) \
                 VALUES ($1, $2, 'team_link', 0, $3, $4)",
            )
            .bind(table.room.agents[0])
            .bind(table.room.workspace)
            .bind(redacted_endpoint_label(&table.model.model_url()))
            .bind(table.room.owner)
            .execute(&table.su)
            .await
            .expect("the agent is pinned to the team's link");
        }
        let db = StillDb::start().await;
        let _worker = Worker::start(&table.model, &seats_on(&db)).await;
        db.stand_still_after(after, Duration::from_secs(4));
        let request = table.ask("short").await;
        answered_once(&table, &request).await;
        assert!(db.has_stood_still(), "after {after}");
        assert_eq!(table.asked(&request), 1);
    }
}

/// CQ1-7. Hermes has drawn, and the database stands still when the picture comes back. It is put in the room once and nobody
/// tries that again, so the turn waits for its connection as long as with one seat.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_drawn_picture_outlasts_a_database_that_stands_still() {
    let table = Table::set(|asked| match asked.door {
        Door::Hermes => {
            Answer::text(Duration::ZERO, format!("그렸어요.\n![그림]({PIXEL})")).behind("hermes")
        }
        Door::Model => company(asked),
    })
    .await;
    table.model.shut("hermes");
    table.room.seat_hermes(&table.su).await;
    let api = FakeApi::start(
        table.su.clone(),
        table.app.clone(),
        table.room.workspace,
        ApiBehavior::Store {
            after: AfterStore::Nothing,
        },
    )
    .await;
    let db = StillDb::start().await;
    let mut set = seats_on(&db);
    set.push(("OORT_API_INTERNAL_ORIGIN", api.origin()));
    let _worker = Worker::start(&table.model, &set).await;
    let request = table.ask("draw").await;
    let at_hermes = || {
        let heard = table.model.heard();
        heard.iter().filter(|one| one.door == Door::Hermes).count()
    };
    until("Hermes is asked", || async { at_hermes() == 1 }).await;
    db.stand_still();
    table.model.open("hermes");
    tokio::time::sleep(Duration::from_secs(8)).await;
    db.go_on();
    answered_once(&table, &request).await;
    assert_eq!((at_hermes(), api.connections()), (1, 1));
    let pictures: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM attachment a JOIN message m ON m.id = a.message_id WHERE m.run_id = $1",
    )
    .bind(request.run)
    .fetch_one(&table.su)
    .await
    .expect("the room");
    assert_eq!(pictures, 1, "{:?}", table.said(&request).await);
}

/// CQ-A 16. With one seat — which is what nobody has set — the turns run one after another, and it is the loop that always
/// did it: it takes the whole line in one batch. So does a worker with live key failover, whatever it is asked for.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn with_one_seat_nothing_is_new() {
    let failover = |n| {
        let mut set = seats(n);
        set.push(("OORT_LIVE_KEY_FAILOVER_ENABLED", "true".to_string()));
        set
    };
    for set in [Vec::new(), seats(1), failover(4)] {
        let table = Table::with(4, 4, by_kind).await;
        table.model.shut("short");
        let mut asked = Vec::new();
        for n in 0..4 {
            asked.push(table.ask_as(n, "short", table.room.agents[n]).await);
        }
        let worker = Worker::start(&table.model, &set).await;
        let taken = || async {
            let mut taken = 0;
            for request in &asked {
                taken += usize::from(table.job(request.job).await.status == "processing");
            }
            taken
        };
        until("the whole line is taken", || async { taken().await == 4 }).await;
        assert!(
            !worker.text().contains("seats="),
            "{set:?}: {}",
            worker.text()
        );
        if set.len() == 2 {
            assert!(worker.text().contains("WORKER_TURN_SEATS is read as 1"));
            continue; // what a turn needs to go through with failover on is another suite's business
        }
        table.model.wait_for(&asked[0].sent.mark, 1).await;
        table.model.open("short");
        for request in &asked {
            answered_once(&table, request).await;
        }
        assert_eq!(table.model.most_open(), 1, "{set:?}");
    }
}

// --- a turn that panics --------------------------------------------------------------------------

/// The shipped client, except that the first request of a `dies` turn ends it, with a lock in its hand that every
/// other turn needs.
struct Deadly {
    company: Arc<dyn ChatProvider>,
    worker: OnceLock<Weak<AgentWorker>>,
    died: AtomicBool,
}

#[async_trait]
impl ChatProvider for Deadly {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let dies = request
            .messages
            .iter()
            .any(|said| said.content.contains("[[dies-"));
        if dies && !self.died.swap(true, Ordering::SeqCst) {
            let worker = self
                .worker
                .get()
                .and_then(Weak::upgrade)
                .expect("the worker");
            worker.die_holding_the_link();
        }
        self.company.complete(endpoint, request).await
    }
}

/// CQ-A 8, CQ10 14. One turn panics and leaves a lock poisoned. The one beside it goes on, those that come after it are
/// answered, and only its own job goes back in line.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_turn_that_panics_ends_alone() {
    let table = Table::with(4, 4, by_kind).await;
    let agents = table.room.agents.clone();
    let policy = EgressPolicy {
        allow_local: true,
        ..EgressPolicy::default()
    };
    let mut config = WorkerConfig::for_target(database_url());
    config.provider_link_master_key = Some(MASTER_KEY.to_string());
    config.egress = policy.clone();
    config.turn_seats = 4;
    let deadly = Arc::new(Deadly {
        company: http_provider(Duration::from_secs(60), policy).expect("the shipped client"),
        worker: OnceLock::new(),
        died: AtomicBool::new(false),
    });
    let worker = Arc::new(AgentWorker::new(
        momo_worker_pool().await,
        Arc::clone(&deadly) as Arc<dyn ChatProvider>,
        config,
    ));
    deadly.worker.set(Arc::downgrade(&worker)).expect("once");
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let running = tokio::spawn(async move {
        worker.run(async { drop(stopped.await) }).await;
    });

    table.model.shut("beside");
    let beside = table.ask_as(0, "beside", agents[0]).await;
    table.model.wait_for(&beside.sent.mark, 1).await;
    let dies = table.ask_as(1, "dies", agents[1]).await;
    // it was in line before anybody took it, too
    until("its job is in line again", || async {
        let job = table.job(dies.job).await;
        (job.status.as_str(), job.attempts) == ("pending", 1)
    })
    .await;
    let job = table.job(dies.job).await;
    assert_eq!(
        (job.attempts, job.last_error.as_deref()),
        (1, Some("the turn panicked"))
    );
    assert_eq!(table.asked(&dies), 0);
    let after = [
        table.ask_as(2, "after", agents[2]).await,
        table.ask_as(3, "after", agents[3]).await,
    ];
    for request in &after {
        answered_once(&table, request).await;
    }
    table.model.open("beside");
    answered_once(&table, &beside).await;
    answered_once(&table, &dies).await;
    for request in after.iter().chain([&beside]) {
        assert_eq!(table.job(request.job).await.attempts, 1);
    }
    assert_eq!(table.job(dies.job).await.attempts, 2);
    stop.send(()).expect("the worker runs");
    running.await.expect("and leaves");
}
