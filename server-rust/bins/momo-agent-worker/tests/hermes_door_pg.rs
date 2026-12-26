//! ADR-0245 CQ6-7, CQ-A 28 (#8097) — our own Hermes hears as many requests at a time as the operator says, one unless
//! said otherwise, whoever they come from. Whoever finds it busy does not wait in a seat.
//!
//! One worker of this process has several seats here: each runs the shipped `drain_once` over and over. Both the
//! team's model and Hermes are one real HTTP server on the loopback ([`slow_model`]), so how many requests Hermes had
//! open at once is counted on the wire.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/<db> … \
//!   cargo test -p momo-agent-worker --test hermes_door_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | ADR-0245 | revert that makes it red |
//! |---|---|---|
//! | `hermes_hears_one_request_at_a_time_and_everybody_else_is_answered` | CQ6-7, CQ-A 28, CQ11 18 | let everybody in (`HermesDoor::enter`); spend an attempt on the wait; leave the run `running`; take the person's turn of the login first |
//! | `a_helper_that_is_hermes_itself_needs_one_place` | CQ6-7 | give the step of a delegation a place of its own beside its turn's; put the run of a step back to `queued` (`wait_for_hermes`) |
//! | `an_agent_with_no_other_model_comes_through_the_same_door` | CQ6-7 | ask only the agents that are pinned to it for a place |
//! | `a_search_that_was_out_when_its_worker_was_stopped_is_not_asked_for_again` | CQ5-3 · 5 | keep the claim on the step; ask although the marker says `called` |

use std::sync::Arc;
use std::time::Duration;

use momo_agent_worker::provider::http_provider;
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::PgPool;
use momo_settings::EgressPolicy;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
    test_lock,
};
use momo_workspace_actions::team_ai_hermes::HermesDeclarations;
use serde_json::json;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use uuid::Uuid;

#[path = "common/slow_model.rs"]
mod slow_model;
#[path = "common/turn_rooms.rs"]
mod turn_rooms;
use slow_model::{Answer, Asked, Door, SlowModel};
use turn_rooms::{link, send, sweep, until_over, Room, Sent, MASTER_KEY};

/// What the two of them say. Hermes answers behind a gate; the helper's model hands a search on when it may, and writes
/// the answer afterwards.
fn company(asked: &Asked) -> Answer {
    let now = Duration::ZERO;
    let may_hand_on = asked.body["tools"].to_string().contains("ask_hermes");
    if asked.mark.starts_with("search") && may_hand_on {
        let search = json!({"kind": "web_search", "request": "오늘 서울 날씨를 찾아 주세요"});
        return Answer::call(now, "ask_hermes", search);
    }
    match asked.door {
        Door::Hermes => Answer::text(now, "맑고 12도예요.").behind("hermes"),
        Door::Model => Answer::text(now, "네, 그렇게 할게요."),
    }
}

async fn worker(config: WorkerConfig) -> Arc<AgentWorker> {
    let provider =
        http_provider(Duration::from_secs(60), config.egress.clone()).expect("the shipped client");
    Arc::new(AgentWorker::new(momo_worker_pool().await, provider, config))
}

struct Office {
    su: PgPool,
    app: PgPool,
    model: SlowModel,
    config: WorkerConfig,
    worker: Arc<AgentWorker>,
    seats: Vec<JoinHandle<()>>,
    _alone: tokio::sync::MutexGuard<'static, ()>,
}

impl Drop for Office {
    fn drop(&mut self) {
        for seat in &self.seats {
            seat.abort();
        }
    }
}

impl Office {
    async fn open() -> Office {
        let alone = test_lock().await;
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        sweep(&su).await;
        let model = SlowModel::start(company).await;
        let policy = EgressPolicy {
            allow_local: true,
            ..EgressPolicy::default()
        }
        .with_operator_base_url(&model.hermes_url());
        let mut config = WorkerConfig::for_target(database_url())
            .with_env_bearer("hermes-conformance-bearer-for-the-8097-door")
            .with_hermes_declarations(HermesDeclarations {
                tools_locked: true,
                search_tool: true,
                ..HermesDeclarations::default()
            });
        config.provider.base_url = model.hermes_url();
        config.provider_link_master_key = Some(MASTER_KEY.to_string());
        config.egress = policy;
        config.claim_batch_size = 1;
        let worker = worker(config.clone()).await;
        Office {
            su,
            app: momo_app_pool().await,
            model,
            config,
            worker,
            seats: Vec::new(),
            _alone: alone,
        }
    }

    /// A workspace with a Hermes of its own, which sits in the channel like every other agent.
    async fn room(&self) -> (Room, Uuid) {
        let room = Room::open(&self.su, &self.app, 1, 1).await;
        link(&self.su, &self.model, room.owner).await;
        let hermes = room.seat_hermes(&self.su).await;
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(room.workspace)
        .bind(room.channel)
        .bind(hermes)
        .execute(&self.su)
        .await
        .expect("Hermes sits in the channel");
        (room, hermes)
    }

    /// A worker with two seats of its own, until it is asked to stop.
    async fn hire(&self) -> (oneshot::Sender<()>, JoinHandle<()>) {
        let mut config = self.config.clone();
        config.turn_seats = 2;
        let worker = worker(config).await;
        let (stop, stopped) = oneshot::channel::<()>();
        let working = tokio::spawn(async move { worker.run(async { drop(stopped.await) }).await });
        (stop, working)
    }

    async fn ask(&self, room: &Room, what: &str, whom: Uuid) -> Sent {
        send(&self.app, room.ask(0, what, &[whom])).await
    }

    fn add_seats(&mut self, n: usize) {
        for _ in 0..n {
            let worker = Arc::clone(&self.worker);
            self.seats.push(tokio::spawn(async move {
                loop {
                    let drained = worker.drain_once().await.expect("a drain");
                    if drained.claimed == 0 {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }));
        }
    }

    fn heard_by_hermes(&self) -> usize {
        let heard = self.model.heard();
        heard.iter().filter(|one| one.door == Door::Hermes).count()
    }

    async fn until_hermes_has_heard(&self, n: usize) {
        for _ in 0..600 {
            if self.heard_by_hermes() >= n {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("request {n} never reached Hermes");
    }

    /// Each of these requests has come to Hermes, which had heard `before` until then, or was sent away.
    async fn until_settled(&self, before: usize, sent: &[&Sent]) {
        for _ in 0..600 {
            if self.heard_by_hermes() - before + self.sent_away(sent).await == sent.len() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Of these requests: how many stand in line again, with why, and no attempt spent on it.
    async fn sent_away(&self, sent: &[&Sent]) -> usize {
        let runs: Vec<String> = sent.iter().map(|one| one.runs[0].to_string()).collect();
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM outbox WHERE kind = 'agent_job' AND status = 'pending' \
                AND attempts = 0 AND last_error IS NOT NULL AND payload->>'run_id' = ANY($1)",
        )
        .bind(runs)
        .fetch_one(&self.su)
        .await
        .expect("the jobs in line");
        usize::try_from(waiting).expect("a count")
    }

    /// The agent works with a login of the team's, of which a person has one turn at a time (ADR-0228 D3). This request
    /// waits for it, as the send route writes it.
    async fn on_the_teams_login(&self, sent: &Sent, agent: Uuid) {
        for statement in [
            "UPDATE agent SET classification = 'team', classification_status = 'classified', \
                    classification_source = 'team_registration', classified_at = now() \
              WHERE member_id = $2 AND $1::uuid IS NOT NULL AND $3::uuid IS NOT NULL",
            "INSERT INTO team_subscription_turn \
               (workspace_id, run_id, agent_member_id, channel_id, requester_member_id, login_key) \
             SELECT workspace_id, id, agent_member_id, channel_id, $3, 'operator_env:default' \
               FROM agent_run WHERE id = $1 AND agent_member_id = $2",
        ] {
            let done = sqlx::query(statement)
                .bind(sent.runs[0])
                .bind(agent)
                .bind(sent.author)
                .execute(&self.su)
                .await
                .unwrap_or_else(|error| panic!("{statement}: {error}"));
            assert_eq!(done.rows_affected(), 1, "{statement}");
        }
    }

    async fn turn_of_the_login(&self, sent: &Sent) -> String {
        sqlx::query_scalar("SELECT status FROM team_subscription_turn WHERE run_id = $1")
            .bind(sent.runs[0])
            .fetch_one(&self.su)
            .await
            .expect("the turn of the login")
    }

    async fn run_status(&self, sent: &Sent) -> String {
        sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
            .bind(sent.runs[0])
            .fetch_one(&self.su)
            .await
            .expect("the run")
    }
}

/// Hermes is at work for a person of one workspace. A person of another asks their Hermes, and the first one's helper
/// hands a search on: neither request is made, both stand in line and nothing is counted against them. An agent that
/// needs no Hermes answers in the meantime, and so do the two, one after the other, once Hermes is free.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn hermes_hears_one_request_at_a_time_and_everybody_else_is_answered() {
    let mut office = Office::open().await;
    let (here, hermes) = office.room().await;
    let (there, their_hermes) = office.room().await;
    office.model.shut("hermes");
    let first = office.ask(&here, "short", hermes).await;
    office.add_seats(1);
    office.until_hermes_has_heard(1).await;

    let second = office.ask(&there, "short", their_hermes).await;
    // a worker that went home had begun it
    sqlx::query("UPDATE agent_run SET status = 'running', started_at = now() WHERE id = $1")
        .bind(second.runs[0])
        .execute(&office.su)
        .await
        .expect("a run that has begun");
    office.on_the_teams_login(&second, their_hermes).await;
    let handed_on = office.ask(&here, "search", here.helper).await;
    let needs_none = office.ask(&here, "short", here.agents[0]).await;
    office.add_seats(3);

    let soon = Duration::from_secs(60);
    let answered = until_over(&office.su, std::slice::from_ref(&needs_none), soon).await;
    assert_eq!(answered[0].status, "succeeded");
    let both = [&second, &handed_on];
    office.until_settled(1, &both).await;
    assert_eq!(
        (office.heard_by_hermes(), office.sent_away(&both).await),
        (1, 2),
        "requests Hermes has heard, requests that stand in line"
    );
    assert_eq!(office.run_status(&first).await, "running");
    assert_eq!(
        office.run_status(&handed_on).await,
        "running",
        "that work is under way"
    );
    assert_eq!(
        office.run_status(&second).await,
        "queued",
        "nobody is at work on it, whatever it was before"
    );

    assert_eq!(
        office.turn_of_the_login(&second).await,
        "waiting",
        "a turn that stands in line keeps nobody from the login"
    );

    office.model.open("hermes");
    let all = [first, second, handed_on];
    let ends = until_over(&office.su, &all, soon).await;
    for end in &ends {
        assert_eq!(
            (end.status.as_str(), end.answers),
            ("succeeded", 1),
            "{ends:#?}"
        );
    }
    assert_eq!(
        (office.heard_by_hermes(), office.model.most_open_at_hermes()),
        (3, 1),
        "requests Hermes has heard, how many of them at once"
    );
}

/// The workspace's helper may itself be pinned to our Hermes. Its turn has a place then, and the search it hands on is
/// asked for from inside: a second place would never come free. While somebody else is there its next step waits like
/// everybody, but its work is under way: a message that were put into a `queued` run now would be read by nobody.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_helper_that_is_hermes_itself_needs_one_place() {
    let mut office = Office::open().await;
    let (room, hermes) = office.room().await;
    sqlx::query(
        "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, pinned_by) \
         VALUES ($1, $2, 'operator_env', $3)",
    )
    .bind(room.helper)
    .bind(room.workspace)
    .bind(room.owner)
    .execute(&office.su)
    .await
    .expect("the helper is our Hermes");
    office.model.shut("hermes");
    let helped = office.ask(&room, "search", room.helper).await;
    let other = office.ask(&room, "short", hermes).await;
    // one after the other: the helper hands the search on, and before that is asked for the other one is at work
    office.add_seats(1);
    office.until_hermes_has_heard(2).await;
    office.add_seats(1);
    office.until_settled(2, &[&helped]).await;
    assert_eq!(
        (office.heard_by_hermes(), office.sent_away(&[&helped]).await),
        (2, 1),
        "requests Hermes has heard, requests that stand in line"
    );
    assert_eq!(office.run_status(&helped).await, "running");

    office.model.open("hermes");
    let ends = until_over(&office.su, &[helped, other], Duration::from_secs(60)).await;
    assert!(
        ends.iter()
            .all(|end| (end.status.as_str(), end.answers) == ("succeeded", 1)),
        "{ends:#?}"
    );
    // the helper asked to hand on, the search, and the words made of it; and the other one
    assert_eq!(
        (office.heard_by_hermes(), office.model.most_open_at_hermes()),
        (4, 1),
        "requests Hermes has heard, how many of them at once"
    );
}

/// An installation may have no other model than our Hermes. An agent that is pinned to nothing goes there as well then.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_agent_with_no_other_model_comes_through_the_same_door() {
    let mut office = Office::open().await;
    let (room, hermes) = office.room().await;
    sqlx::query("DELETE FROM provider_link")
        .execute(&office.su)
        .await
        .expect("no other model");
    office.model.shut("hermes");
    let first = office.ask(&room, "short", hermes).await;
    office.add_seats(1);
    office.until_hermes_has_heard(1).await;
    let second = office.ask(&room, "short", room.agents[0]).await;
    office.add_seats(1);
    office.until_settled(1, &[&second]).await;
    assert_eq!(
        (office.heard_by_hermes(), office.sent_away(&[&second]).await),
        (1, 1),
        "requests Hermes has heard, requests that stand in line"
    );
    office.model.open("hermes");
    let ends = until_over(&office.su, &[first, second], Duration::from_secs(60)).await;
    assert!(
        ends.iter().all(|end| end.status == "succeeded"),
        "{ends:#?}"
    );
    assert_eq!(
        (office.heard_by_hermes(), office.model.most_open_at_hermes()),
        (2, 1),
        "requests Hermes has heard, how many of them at once"
    );
}

/// CQ5-5. The worker is stopped while Hermes searches for the helper. Whether Hermes has done it nobody can know any more, so it is
/// not asked again — and the person is told so by the next worker at once, not when the claim on that step has run out.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_search_that_was_out_when_its_worker_was_stopped_is_not_asked_for_again() {
    let office = Office::open().await;
    let (room, _) = office.room().await;
    office.model.shut("hermes");
    let (stop, working) = office.hire().await;
    let asked = office.ask(&room, "search", room.helper).await;
    office.until_hermes_has_heard(1).await;
    stop.send(()).expect("the worker runs");
    working.await.expect("and leaves");
    office.model.open("hermes");

    let (stop, working) = office.hire().await;
    let ends = until_over(&office.su, &[asked], Duration::from_secs(20)).await;
    assert_eq!(ends[0].answers, 1, "{ends:#?}");
    assert_eq!(office.heard_by_hermes(), 1);
    stop.send(()).expect("the worker runs");
    working.await.expect("and leaves");
}
