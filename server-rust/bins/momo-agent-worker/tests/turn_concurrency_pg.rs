//! ADR-0245 CQ-T (#8097) — how long people wait when several ask at the same instant.
//!
//! The **shipped worker binary** runs as a child process against a real Postgres and a model that takes its
//! time ([`slow_model`]: 8 s for a short answer, 45 s for a step of a long piece of work — a tenth of that
//! unless told otherwise). Every test is one scene of the ADR's table: it prints one row of that table and
//! asserts only what has to hold in **every** version of the worker — nobody is answered twice and nobody's
//! request is lost. The last two are not scenes: one reads from the worker's log how the company refused, the
//! other arranges the one deadlock the ADR names (F26) and holds that it does not happen any more (CQ-A 24).
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/<db> … \
//!   cargo test -p momo-agent-worker --test turn_concurrency_pg -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | variable | what it sets | default |
//! |---|---|---|
//! | `TURN_PEOPLE` | how many people ask at the same instant | 5 |
//! | `TURN_SCALE` | how long a second lasts (1 = the real 8 s and 45 s); the job lease shrinks with it | 0.1 |
//! | `TURN_SEATS` | how many turns each worker runs side by side (`WORKER_TURN_SEATS`) | 1 |
//! | `TURN_WORKER_BIN` | another build of the worker, to measure two builds on one machine | the one just built |
//!
//! What a row does **not** say: when the person sees 「받았어요」 (the send route writes that in the message's
//! own transaction, F16, and no server runs here), and what the other services hold of the database's
//! connections. The numbers are of a debug build; the machine's load is printed beside them.

use std::collections::HashSet;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::time::Duration;

use momo_db::PgPool;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use serde_json::json;
use uuid::Uuid;

#[path = "common/fake_api.rs"]
mod fake_api;
#[path = "common/slow_model.rs"]
mod slow_model;
#[path = "common/turn_rooms.rs"]
mod turn_rooms;
use fake_api::{AfterStore, ApiBehavior, FakeApi};
use slow_model::{Answer, Asked, Door, SlowModel};
use turn_rooms::{
    link, send, send_together, sweep, until_over, until_waiting, Room, Sent, Told, Worker, PROPOSE,
};

/// A short answer, and one step of a long piece of work, in real seconds (CQ-T).
const SHORT_SECS: f64 = 8.0;
const STEP_SECS: f64 = 45.0;
/// A step is several calls: the worker cuts one call at 40 s, so no single call lasts a step.
const CALLS_PER_STEP: usize = 3;
const STEPS: usize = 4;
/// What the worker leases a job for in production.
const LEASE_SECS: f64 = 300.0;

fn number(name: &str, default: f64) -> f64 {
    std::env::var(name)
        .ok()
        .and_then(|raw| raw.trim().parse().ok())
        .unwrap_or(default)
}

fn people() -> usize {
    number("TURN_PEOPLE", 5.0) as usize
}

fn scale() -> f64 {
    number("TURN_SCALE", 0.1)
}

fn seats() -> usize {
    number("TURN_SEATS", 1.0) as usize
}

/// So many real seconds, at this run's speed.
fn secs(real: f64) -> Duration {
    Duration::from_secs_f64(real * scale())
}

/// How the worker of a scene differs from the shipped defaults: the lease shrinks with the time, and it has as many
/// seats as this run measures.
fn quick() -> Vec<(&'static str, String)> {
    let lease = (LEASE_SECS * scale()).ceil() as i64;
    vec![
        ("WORKER_LEASE_SECONDS", lease.to_string()),
        ("WORKER_TURN_SEATS", seats().to_string()),
    ]
}

/// How long a scene may take before it is called stuck.
fn patience() -> Duration {
    Duration::from_secs(180).max(secs(1800.0))
}

async fn worker(scene: &Scene) -> Worker {
    Worker::start(&scene.model, &quick()).await
}

// --- the model company ---------------------------------------------------------------------------

/// The smallest picture there is (one transparent PNG pixel).
const PIXEL: &str =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhf\
                     DwAChwGA60e6kgAAAABJRU5ErkJggg==";

fn may_propose(asked: &Asked) -> bool {
    asked.body["tools"]
        .as_array()
        .is_some_and(|tools| tools.iter().any(|tool| tool["function"]["name"] == PROPOSE))
}

/// What the company says, by the kind of request: `big` is four steps of three calls (two readings and a
/// decision each), `card` a proposal from whoever may propose and a sentence from everyone else, `draw` a
/// picture handed to Hermes and a sentence about it, anything else one sentence.
fn company(channel: &str, asked: &Asked) -> Answer {
    let short = secs(SHORT_SECS);
    if asked.door == Door::Hermes {
        return Answer::text(secs(STEP_SECS), format!("그렸어요.\n![그림]({PIXEL})"));
    }
    let kind = asked.mark.split('-').next().unwrap_or_default();
    match kind {
        "big" => {
            // a hair under the third of a step: all of them come in the time the model is told a step has
            let each = secs(STEP_SECS / CALLS_PER_STEP as f64 - 1.0);
            let (step, call) = (asked.nth / CALLS_PER_STEP, asked.nth % CALLS_PER_STEP);
            if call + 1 < CALLS_PER_STEP {
                Answer::call(
                    each,
                    "read_channel",
                    json!({"channel": format!("#{channel}")}),
                )
            } else if step + 1 < STEPS {
                let left: Vec<String> =
                    (step + 1..STEPS).map(|n| format!("{n}번째 읽기")).collect();
                Answer::call(
                    each,
                    "task_continue",
                    json!({"plan": left, "note": format!("{step}번째까지 읽었어요.")}),
                )
            } else {
                Answer::text(each, "조사를 마쳤어요.")
            }
        }
        "card" if may_propose(asked) => Answer::call(
            short,
            PROPOSE,
            json!({"actionId": "channel.create", "args": {"name": asked.mark},
                   "rationale": "회의 채널이 필요하다고 했어요"}),
        )
        .behind("card"),
        "draw" if asked.nth == 0 => Answer::call(
            short,
            "ask_hermes",
            json!({"kind": "image", "request": "파란 고양이를 그려 주세요"}),
        ),
        _ => Answer::text(short, "네, 그렇게 할게요.").behind("answer"),
    }
}

// --- the numbers of a row ------------------------------------------------------------------------

/// The most the worker held at once: connections (open, and in use), and memory.
#[derive(Clone, Copy, Default)]
struct Peaks {
    connections: i64,
    busy: i64,
    memory_kb: u64,
}

struct Watch {
    stop: Arc<AtomicBool>,
    peaks: Arc<Mutex<Peaks>>,
    task: tokio::task::JoinHandle<()>,
}

impl Watch {
    fn start(su: PgPool) -> Watch {
        let stop = Arc::new(AtomicBool::new(false));
        let peaks = Arc::new(Mutex::new(Peaks::default()));
        let task = {
            let (stop, peaks) = (stop.clone(), peaks.clone());
            tokio::spawn(async move {
                let mut turn = 0u32;
                while !stop.load(Ordering::SeqCst) {
                    let (open, busy): (i64, i64) = sqlx::query_as(
                        "SELECT count(*), count(*) FILTER (WHERE state <> 'idle') \
                           FROM pg_stat_activity \
                          WHERE usename = 'momo_worker' AND datname = current_database()",
                    )
                    .fetch_one(&su)
                    .await
                    .unwrap_or_default();
                    {
                        let mut peaks = peaks.lock().unwrap();
                        peaks.connections = peaks.connections.max(open);
                        peaks.busy = peaks.busy.max(busy);
                    }
                    if turn.is_multiple_of(10) {
                        let kb = worker_memory_kb();
                        let mut peaks = peaks.lock().unwrap();
                        peaks.memory_kb = peaks.memory_kb.max(kb);
                    }
                    turn += 1;
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
        };
        Watch { stop, peaks, task }
    }

    async fn finish(self) -> Peaks {
        self.stop.store(true, Ordering::SeqCst);
        let _ = self.task.await;
        let peaks = *self.peaks.lock().unwrap();
        peaks
    }
}

/// The memory of the biggest child of this process (the worker), in KiB. 0 where `ps` is not there.
fn worker_memory_kb() -> u64 {
    let me = std::process::id().to_string();
    Command::new("ps")
        .args(["-axo", "ppid=,rss="])
        .output()
        .map(|out| {
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .filter_map(|line| line.trim().split_once(char::is_whitespace))
                .filter(|(parent, _)| *parent == me)
                .filter_map(|(_, rss)| rss.trim().parse::<u64>().ok())
                .max()
                .unwrap_or(0)
        })
        .unwrap_or(0)
}

async fn deadlocks(su: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
        .fetch_one(su)
        .await
        .expect("pg_stat_database")
}

fn load() -> String {
    Command::new("sh")
        .args(["-c", "uptime"])
        .output()
        .ok()
        .and_then(|out| {
            String::from_utf8_lossy(&out.stdout)
                .split("load average")
                .nth(1)
                .map(|rest| rest.trim_start_matches(['s', ':', ' ']).to_string())
        })
        .and_then(|rest| {
            rest.split([',', ' '])
                .find(|part| !part.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "?".to_string())
}

fn middle(mut values: Vec<f64>) -> Option<f64> {
    values.sort_by(f64::total_cmp);
    (!values.is_empty()).then(|| values[values.len() / 2])
}

fn last(values: &[f64]) -> Option<f64> {
    values.iter().copied().max_by(f64::total_cmp)
}

fn first(values: &[f64]) -> Option<f64> {
    values.iter().copied().min_by(f64::total_cmp)
}

fn shown(value: Option<f64>) -> String {
    value.map_or("—".to_string(), |value| format!("{value:.1}"))
}

/// One scene: the rooms, the company, and the numbers of the table.
struct Scene {
    name: &'static str,
    su: PgPool,
    model: SlowModel,
    rooms: Vec<Room>,
    deadlocks_before: i64,
    watch: Watch,
    _alone: tokio::sync::MutexGuard<'static, ()>,
}

/// What a scene ended with, for the assertions only some scenes make.
struct Outcome {
    twice: usize,
    lost: usize,
    failed: usize,
    deadlocks: i64,
}

impl Scene {
    /// `rooms` are (people, agents) of each workspace.
    async fn open(
        name: &'static str,
        rooms: &[(usize, usize)],
        script: impl Fn(&str, &Asked) -> Answer + Send + Sync + 'static,
    ) -> Scene {
        let alone = momo_test_support::test_lock().await;
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        sweep(&su).await;
        let app = momo_app_pool().await;
        let mut opened = Vec::new();
        for (people, agents) in rooms {
            opened.push(Room::open(&su, &app, *people, *agents).await);
        }
        let channel = opened[0].channel_name.clone();
        let model = SlowModel::start(move |asked| script(&channel, asked)).await;
        link(&su, &model, opened[0].owner).await;
        Scene {
            name,
            deadlocks_before: deadlocks(&su).await,
            watch: Watch::start(su.clone()),
            su,
            model,
            rooms: opened,
            _alone: alone,
        }
    }

    /// Print the scene's row once every request is over and its workers are gone.
    async fn close(self, sent: &[Sent], workers: Vec<Worker>) -> Outcome {
        let runs = until_over(&self.su, sent, patience()).await;
        let peaks = self.watch.finish().await;
        let log: String = workers.iter().map(Worker::text).collect();
        drop(workers); // a backend reports its deadlocks when it leaves
        tokio::time::sleep(Duration::from_millis(500)).await;
        let find = |run: &Uuid| {
            runs.iter()
                .find(|told| told.run == *run)
                .expect("a row per run")
        };
        let of = |wanted: &dyn Fn(&Sent) -> bool| -> Vec<f64> {
            sent.iter()
                .filter(|one| wanted(one))
                .flat_map(|one| one.runs.iter().filter_map(|run| find(run).waited()))
                .collect()
        };
        let big = |one: &Sent| one.mark.starts_with("big") || one.mark.starts_with("draw");
        let alone = |one: &Sent| sent.iter().filter(|two| two.author == one.author).count() == 1;
        let (short, long) = (of(&|one| !big(one)), of(&big));
        let askers: HashSet<Uuid> = sent.iter().map(|one| one.author).collect();
        let taken: Vec<f64> = runs
            .iter()
            .filter_map(|run| Some((run.taken? - run.asked).as_seconds_f64().max(0.0)))
            .collect();
        let outcome = Outcome {
            twice: runs.iter().filter(|run| run.answers > 1).count(),
            lost: runs.iter().filter(|run| run.answers == 0).count(),
            failed: runs.iter().filter(|run| run.status == "failed").count(),
            deadlocks: deadlocks(&self.su).await - self.deadlocks_before,
        };
        static HEAD: Once = Once::new();
        HEAD.call_once(|| {
            println!(
                "| 장면 | 자리 | 사람 | 배속 | 맡을 때까지 가운데 · 끝 | 짧은 답 첫 | 짧은 답 가운데 | 짧은 답 끝 | 큰 일 끝 \
                 | 하나씩 시킨 사람 최장 | 두 번 답 | 잃음 | 실패로 끝남 | 모델 부름 · 함께 | 429 \
                 | 교착 | DB 연결 · 쓰는 중 | 메모리 MB | 부하 |"
            );
            println!("|{}", "---|".repeat(19));
        });
        println!(
            "| {} | {} | {} | {} | {} · {} | {} | {} | {} | {} | {} | {} | {} | {} | {} · {} | {} | {} (로그 {}) | {} · {} | {} | {} |",
            self.name,
            seats(),
            askers.len(),
            scale(),
            shown(middle(taken.clone())),
            shown(last(&taken)),
            shown(first(&short)),
            shown(middle(short.clone())),
            shown(last(&short)),
            shown(last(&long)),
            shown(last(&of(&alone))),
            outcome.twice,
            outcome.lost,
            outcome.failed,
            self.model.heard().len(),
            self.model.most_open(),
            self.model.answered_with(429),
            outcome.deadlocks,
            log.matches("deadlock detected").count(),
            peaks.connections,
            peaks.busy,
            peaks.memory_kb / 1024,
            load(),
        );
        outcome
    }
}

impl Outcome {
    /// What no version of the worker may do.
    fn nobody_is_answered_twice_or_forgotten(&self) {
        assert_eq!(self.twice, 0, "somebody was answered twice");
        assert_eq!(self.lost, 0, "somebody's request was lost");
    }
}

// --- the scenes ----------------------------------------------------------------------------------

/// 가 — everybody asks a different agent for a short answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_a_everybody_asks_another_agent() {
    let n = people();
    let scene = Scene::open("가", &[(n, n)], company).await;
    let one = worker(&scene).await;
    let room = &scene.rooms[0];
    let sent = send_together(
        (0..n)
            .map(|who| room.ask(who, "short", &[room.agents[who]]))
            .collect(),
    )
    .await;
    let outcome = scene.close(&sent, vec![one]).await;
    outcome.nobody_is_answered_twice_or_forgotten();
    assert_eq!(outcome.failed, 0);
}

/// 나 — everybody asks the helper for a short answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_b_everybody_asks_the_helper() {
    let n = people();
    let scene = Scene::open("나", &[(n, 0)], company).await;
    let one = worker(&scene).await;
    let room = &scene.rooms[0];
    let sent = send_together(
        (0..n)
            .map(|who| room.ask(who, "short", &[room.helper]))
            .collect(),
    )
    .await;
    let outcome = scene.close(&sent, vec![one]).await;
    outcome.nobody_is_answered_twice_or_forgotten();
    assert_eq!(outcome.failed, 0);
}

/// 다 — everybody asks the helper; three of them for a long piece of work.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_c_three_of_them_ask_for_something_long() {
    let n = people();
    let scene = Scene::open("다", &[(n, 0)], company).await;
    let one = worker(&scene).await;
    let room = &scene.rooms[0];
    let sent = send_together(
        (0..n)
            .map(|who| {
                let what = if who < 3 { "big" } else { "short" };
                room.ask(who, what, &[room.helper])
            })
            .collect(),
    )
    .await;
    let outcome = scene.close(&sent, vec![one]).await;
    outcome.nobody_is_answered_twice_or_forgotten();
    assert_eq!(outcome.failed, 0);
}

/// 라 — one person asks the helper ten things, the others one each right after.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_d_one_person_asks_ten_things() {
    let n = people();
    let scene = Scene::open("라", &[(n, 0)], company).await;
    let one = worker(&scene).await;
    let room = &scene.rooms[0];
    let mut sent = send_together(
        (0..10)
            .map(|_| room.ask(0, "short", &[room.helper]))
            .collect(),
    )
    .await;
    sent.extend(
        send_together(
            (1..n)
                .map(|who| room.ask(who, "short", &[room.helper]))
                .collect(),
        )
        .await,
    );
    let outcome = scene.close(&sent, vec![one]).await;
    outcome.nobody_is_answered_twice_or_forgotten();
    assert_eq!(outcome.failed, 0);
}

/// 마-1 — the worker is killed in the middle of the second answer; another starts at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_e1_the_worker_is_killed() {
    let n = people();
    let scene = Scene::open("마-죽임", &[(n, n)], company).await;
    let mut one = worker(&scene).await;
    let room = &scene.rooms[0];
    let sent = send_together(
        (0..n)
            .map(|who| room.ask(who, "short", &[room.agents[who]]))
            .collect(),
    )
    .await;
    tokio::time::sleep(secs(SHORT_SECS * 1.5)).await;
    one.kill();
    let next = worker(&scene).await;
    let outcome = scene.close(&sent, vec![one, next]).await;
    outcome.nobody_is_answered_twice_or_forgotten();
    assert_eq!(outcome.failed, 0);
}

/// 마-2 — the worker is asked to stop in the middle of the second answer and, ten seconds later (what a deployment
/// waits), killed; another starts at once. A worker with several seats leaves by itself, in up to twelve **real** seconds
/// however fast the rest of the scene goes, and is waited for as long as the deployment files say.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_e2_the_worker_is_asked_to_stop() {
    let n = people();
    let scene = Scene::open("마-끔", &[(n, n)], company).await;
    let mut one = worker(&scene).await;
    let room = &scene.rooms[0];
    let sent = send_together(
        (0..n)
            .map(|who| room.ask(who, "short", &[room.agents[who]]))
            .collect(),
    )
    .await;
    tokio::time::sleep(secs(SHORT_SECS * 1.5)).await;
    one.ask_to_stop();
    let next = worker(&scene).await;
    if seats() > 1 {
        one.leaves(Duration::from_secs(20)).await;
    } else {
        tokio::time::sleep(secs(10.0)).await;
    }
    one.kill();
    let outcome = scene.close(&sent, vec![one, next]).await;
    outcome.nobody_is_answered_twice_or_forgotten();
    assert_eq!(outcome.failed, 0);
}

/// Every fourth request the company answers 「too many requests」, at once.
fn company_with_limits(channel: &str, asked: &Asked) -> Answer {
    if asked.total % 4 == 1 {
        Answer::status(secs(0.3), 429)
    } else {
        company(channel, asked)
    }
}

/// 바-1 — a quarter of the requests to the company come back 429; everybody asks another agent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_f1_the_company_says_too_many_requests_to_agents() {
    let n = people();
    let scene = Scene::open("바-에이전트", &[(n, n)], company_with_limits).await;
    let one = worker(&scene).await;
    let room = &scene.rooms[0];
    let sent = send_together(
        (0..n)
            .map(|who| room.ask(who, "short", &[room.agents[who]]))
            .collect(),
    )
    .await;
    let outcome = scene.close(&sent, vec![one]).await;
    outcome.nobody_is_answered_twice_or_forgotten();
}

/// 바-2 — the same, and everybody asks the helper.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_f2_the_company_says_too_many_requests_to_the_helper() {
    let n = people();
    let scene = Scene::open("바-도우미", &[(n, 0)], company_with_limits).await;
    let one = worker(&scene).await;
    let room = &scene.rooms[0];
    let sent = send_together(
        (0..n)
            .map(|who| room.ask(who, "short", &[room.helper]))
            .collect(),
    )
    .await;
    let outcome = scene.close(&sent, vec![one]).await;
    outcome.nobody_is_answered_twice_or_forgotten();
}

/// 사 — everybody's message names the helper (which raises a card) and an agent (which answers). Two workers
/// run, as during a deployment: one alone never has two turns of one message open.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_g_a_card_and_an_answer_to_one_message() {
    let n = people();
    let scene = Scene::open("사(워커 둘)", &[(n, n)], company).await;
    let workers = vec![worker(&scene).await, worker(&scene).await];
    let room = &scene.rooms[0];
    let sent = send_together(
        (0..n)
            .map(|who| room.ask(who, "card", &[room.helper, room.agents[who]]))
            .collect(),
    )
    .await;
    let outcome = scene.close(&sent, workers).await;
    outcome.nobody_is_answered_twice_or_forgotten();
    assert_eq!(outcome.deadlocks, 0);
}

/// 아 — one person asks eight agents, the others one each right after.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_h_one_person_asks_eight_agents() {
    let n = people();
    let scene = Scene::open("아", &[(n, 8 + n)], company).await;
    let one = worker(&scene).await;
    let room = &scene.rooms[0];
    let mut sent = send_together(
        (0..8)
            .map(|agent| room.ask(0, "short", &[room.agents[agent]]))
            .collect(),
    )
    .await;
    sent.extend(
        send_together(
            (1..n)
                .map(|who| room.ask(who, "short", &[room.agents[8 + who]]))
                .collect(),
        )
        .await,
    );
    let outcome = scene.close(&sent, vec![one]).await;
    outcome.nobody_is_answered_twice_or_forgotten();
    assert_eq!(outcome.failed, 0);
}

/// 자 — three people ask the helper for a picture (Hermes draws it).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_i_three_people_ask_for_a_picture() {
    let scene = Scene::open("자(세 사람)", &[(3, 0)], company).await;
    let room = &scene.rooms[0];
    room.seat_hermes(&scene.su).await;
    let api = FakeApi::start(
        scene.su.clone(),
        momo_app_pool().await,
        room.workspace,
        ApiBehavior::Store {
            after: AfterStore::Nothing,
        },
    )
    .await;
    let mut set = quick();
    set.push(("OORT_API_INTERNAL_ORIGIN", api.origin()));
    let one = Worker::start(&scene.model, &set).await;
    let sent = send_together(
        (0..3)
            .map(|who| room.ask(who, "draw", &[room.helper]))
            .collect(),
    )
    .await;
    until_over(&scene.su, &sent, patience()).await;
    let drawn = scene
        .model
        .heard()
        .iter()
        .filter(|heard| heard.door == Door::Hermes)
        .count();
    let outcome = scene.close(&sent, vec![one]).await;
    outcome.nobody_is_answered_twice_or_forgotten();
    assert_eq!(drawn, 3, "Hermes was asked once for each picture");
    assert_eq!(api.connections(), 3, "three pictures were kept");
}

/// 차 — two workspaces: twenty people of one ask its helper, one person of the other asks theirs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn scene_j_a_busy_workspace_and_a_quiet_one() {
    let scene = Scene::open("차(스물 · 하나)", &[(20, 0), (1, 0)], company).await;
    let one = worker(&scene).await;
    let (busy, quiet) = (&scene.rooms[0], &scene.rooms[1]);
    let mut sent = send_together(
        (0..20)
            .map(|who| busy.ask(who, "short", &[busy.helper]))
            .collect(),
    )
    .await;
    sent.extend(send_together(vec![quiet.ask(0, "short", &[quiet.helper])]).await);
    let runs = until_over(&scene.su, &sent, patience()).await;
    let quiet_run = sent[20].runs[0];
    let waited = runs
        .iter()
        .find(|run| run.run == quiet_run)
        .and_then(Told::waited);
    let outcome = scene.close(&sent, vec![one]).await;
    println!("| 차 | 조용한 공간의 한 사람 | {} |", shown(waited));
    outcome.nobody_is_answered_twice_or_forgotten();
    assert_eq!(outcome.failed, 0);
}

// --- what the log says ---------------------------------------------------------------------------

/// How many 429s there were could not be read from a log: it said that a call of the helper had failed, and
/// whether it had run out of time. Each of the three calls that are not tried again — a short answer, a step
/// of a long piece of work, the one that puts what Hermes found into words — says the company's status now,
/// and only that: its words may repeat what it was sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_refused_call_leaves_its_status_in_the_log_and_none_of_the_companys_words() {
    let scene = Scene::open("로그", &[(3, 0)], |_, asked| {
        let now = Duration::ZERO;
        match (asked.mark.split('-').next(), asked.nth) {
            _ if asked.door == Door::Hermes => Answer::text(now, "내일은 맑아요."),
            (Some("big"), 0) => Answer::call(
                now,
                "task_continue",
                json!({"plan": ["읽기"], "note": "시작했어요."}),
            ),
            (Some("seek"), 0) => Answer::call(
                now,
                "ask_hermes",
                json!({"kind": "web_search", "request": "내일 날씨를 찾아 주세요"}),
            ),
            _ => Answer::status(now, 429),
        }
    })
    .await;
    let room = &scene.rooms[0];
    room.seat_hermes(&scene.su).await;
    // the operator's Hermes may search
    let mut set = quick();
    set.push(("OORT_COHOSTED_AGENT_SEARCH_TOOL", "1".to_string()));
    let one = Worker::start(&scene.model, &set).await;
    let sent = send_together(
        ["short", "big", "seek"]
            .iter()
            .enumerate()
            .map(|(who, what)| room.ask(who, what, &[room.helper]))
            .collect(),
    )
    .await;
    until_over(&scene.su, &sent, patience()).await;
    let log = one.text();
    for call in [
        "team ai model call produced no usable answer",
        "team ai task step: the model call produced no usable answer",
        "team ai delegation: the merging call produced no usable answer",
    ] {
        let said: Vec<&str> = log.lines().filter(|line| line.contains(call)).collect();
        assert!(!said.is_empty(), "never said: {call}\n{log}");
        assert!(
            said.iter().all(|line| line.contains("status=429")),
            "{said:#?}"
        );
    }
    assert!(!log.contains(slow_model::REFUSAL), "{log}");
}

// --- the deadlock --------------------------------------------------------------------------------

/// F26, CQ-A 24, arranged instead of hoped for. One message names the helper and an agent. The card's transaction
/// used to hold that message when it came to the channel's counter, and the answer's has the counter when it comes
/// to the message (its eye goes off last). The test holds the message until both stand in line — the card in front —
/// and lets go: each then waited for what the other had, and one of them was undone.
///
/// The card held the message twice over. The 「보는 중」 mark now comes after the card (CQ2-7). And the run refers to
/// the message: its second update in one transaction checks that reference again and keeps the message with it. The
/// eye does not wait for such a reference any more (`momo_messaging::status_reaction`).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_card_and_an_answer_to_one_message_do_not_wait_for_each_other() {
    let scene = Scene::open("사(차례를 맞춤)", &[(1, 1)], company).await;
    // one job each: the two turns have to be in two hands
    let mut set = quick();
    set.push(("WORKER_CLAIM_BATCH", "1".to_string()));
    let workers = vec![
        Worker::start(&scene.model, &set).await,
        Worker::start(&scene.model, &set).await,
    ];
    let room = &scene.rooms[0];
    scene.model.shut("card");
    scene.model.shut("answer");
    let sent = vec![
        send(
            &momo_app_pool().await,
            room.ask(0, "card", &[room.helper, room.agents[0]]),
        )
        .await,
    ];
    scene.model.wait_for(&sent[0].mark, 2).await;

    let mut holder = scene.su.begin().await.expect("a transaction");
    sqlx::query("SELECT 1 FROM message WHERE id = $1 FOR UPDATE")
        .bind(sent[0].trigger)
        .execute(&mut *holder)
        .await
        .expect("hold the message");
    scene.model.open("card");
    until_waiting(&scene.su, 1).await;
    scene.model.open("answer");
    until_waiting(&scene.su, 2).await;
    holder.commit().await.expect("let the message go");

    let outcome = scene.close(&sent, workers).await;
    outcome.nobody_is_answered_twice_or_forgotten();
    assert_eq!(outcome.deadlocks, 0);
}
