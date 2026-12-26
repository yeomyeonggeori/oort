//! ADR-0245 CQ6-2 (#8097) — an agent hands work to an agent our own worker runs: the work stands in that
//! agent's line instead of being refused, and starts only while the person who began the chain is still in
//! the room.
//!
//! The person speaks through the real router on a `momo_app` (NOBYPASSRLS) pool, one real worker runs both
//! agents, and the model is a loopback HTTP server, so 「the model was not asked」 is a count of requests.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `work_for_a_busy_agent_of_ours_waits_in_its_line` (CQ-A 12) | the target is busy up to its limit: the hand-over is queued, starts when the line is free, and is answered | the snapshot counts the target's running runs whoever runs it |
//! | `an_agent_outside_our_line_is_still_refused_while_it_is_busy` (CQ-A 12) | the same scene on the gateway's queue is refused at G1 with its line; an agent that dials in gets no run at all | the count is dropped for every target |
//! | `the_other_limits_still_hold_in_our_line` | a target that is busy *and* has answered its fill since a person last spoke is refused for the second | the whole gate is skipped for our line |
//! | `a_person_who_left_while_it_waited_ends_it_before_the_model` (CQ-A 27) | the run ends `cancelled` with its reason, the model is not asked, the room is told nothing, the job is over, and it is recorded once | the check at the start, or the cancel's audit row |
//! | `an_attempt_that_failed_before_it_began_is_still_waiting` | a run marked `failed` between attempts that never began is asked too, and ends `cancelled` | the check looks at `queued` runs alone, or the mark is not lifted before the cancel |
//! | `a_chain_nobody_can_follow_does_not_start` | an unknown root ends it as at the hand-over | unknown reads as nobody |
//! | `whoever_is_still_here_is_answered` | the person is there · is a guest there · nobody asked: all start | the check refuses more than the hand-over does |
//! | `leaving_after_it_began_changes_nothing` | a run that began keeps going: a failed attempt tried again, and a run an approval sends back to the line | the check asks every time the job is taken |
//! | `another_persons_reply_does_not_end_with_the_work_that_waited` | a teammate's reply in the thread where the work waits has a turn of its own, and is answered though the first person left | the reply is folded into the handed-over run |
//! | `a_run_nobody_handed_over_is_not_asked` | a request with no parent is answered though its root cannot be read | the check forgets to ask for a parent |
//!
//! Isolated database only:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo PGHOST=127.0.0.1 PGPORT=<port> \
//!   PGUSER=momo PGPASSWORD=momo PGDATABASE=momo \
//!   cargo test -p momo-server --test delegated_runs_wait_in_line_pg -- --ignored --test-threads=1
//! ```

mod common;
#[path = "common/team_ai_world.rs"]
mod team_ai_world;

use momo_db::sqlx::{self, Row};
use serde_json::{json, Value};
use team_ai_world::{
    run_of, seed_agent, seed_hosted, set_job, set_run, world, world_with, Reply, World, TAKEN,
};
use uuid::Uuid;

const BETA_SAYS: &str = "이어서 끝냈어요.";

/// How the person began the chain. A mention also leaves their name on the run
/// (`on_behalf_of_member_id`), where a later door reads it (#7790); a reply in the agent's thread leaves
/// none, so only the check of this suite can see that person.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Began {
    Mention,
    ThreadReply,
}

/// Two agents of ours in the room: the one a person calls, and the one it hands the work to.
struct Pair {
    alpha_id: Uuid,
    alpha: String,
    beta_id: Uuid,
    beta: String,
}

fn handle(id: Uuid) -> String {
    format!("h{}", &id.simple().to_string()[..10])
}

/// One run at a time each, as an agent is made.
async fn pair(w: &World) -> Pair {
    let alpha_id = seed_agent(&w.su, w.workspace, "알파", w.me.id).await;
    let beta_id = seed_agent(&w.su, w.workspace, "베타", w.me.id).await;
    sqlx::query("UPDATE agent SET max_concurrent_runs = 1 WHERE member_id = ANY($1)")
        .bind(vec![alpha_id, beta_id])
        .execute(&w.su)
        .await
        .expect("one at a time");
    for agent in [alpha_id, beta_id] {
        sqlx::query("INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)")
            .bind(w.workspace)
            .bind(w.channel)
            .bind(agent)
            .execute(&w.su)
            .await
            .expect("join the room");
    }
    Pair {
        alpha_id,
        alpha: handle(alpha_id),
        beta_id,
        beta: handle(beta_id),
    }
}

fn says(words: String) -> Reply {
    Reply::Say(Box::leak(words.into_boxed_str()))
}

/// Somebody else's work holds β: its run is running and its job is held, as while another turn is on.
async fn keep_beta_busy(w: &World, p: &Pair) -> Uuid {
    let message = w
        .say(&w.mate, w.channel, None, &format!("@{} 긴 일", p.beta))
        .await;
    let run = run_of(w, message).await;
    set_run(w, run, "running").await;
    set_job(w, run, TAKEN).await;
    run
}

/// The person asks α. Returns α's run.
async fn ask_alpha(w: &World, p: &Pair, how: Began) -> Uuid {
    let asked = match how {
        Began::Mention => {
            let words = format!("@{} 정리해 줘", p.alpha);
            w.say(&w.me, w.channel, None, &words).await
        }
        Began::ThreadReply => {
            let opened = w.written(p.alpha_id, w.channel, None, "시작할게요").await;
            w.say(&w.me, w.channel, Some(opened), "이어서 정리해 줘")
                .await
        }
    };
    run_of(w, asked).await
}

/// The person asks α and α's answer hands the work to `to`. Returns α's run.
async fn hand_over(w: &World, p: &Pair, how: Began, to: &str) -> Uuid {
    w.model.script([says(format!("@{to} 이어서 부탁해요"))]);
    let run = ask_alpha(w, p, how).await;
    let stats = w.worker.drain_once().await.expect("drain");
    assert_eq!(
        (stats.claimed, stats.answered),
        (1, 1),
        "α answered: {stats:?}"
    );
    run
}

struct Child {
    id: Uuid,
    status: String,
    error: Value,
    started: bool,
}

/// The run α's answer made, if it made one.
async fn child_of(w: &World, parent: Uuid) -> Option<Child> {
    sqlx::query(
        "SELECT id, status::text AS status, COALESCE(error, 'null'::jsonb) AS error, \
                started_at IS NOT NULL AS started \
           FROM agent_run WHERE workspace_id = $1 AND parent_run_id = $2",
    )
    .bind(w.workspace)
    .bind(parent)
    .fetch_optional(&w.su)
    .await
    .expect("read the handed-over run")
    .map(|row| Child {
        id: row.get("id"),
        status: row.get("status"),
        error: row.get("error"),
        started: row.get("started"),
    })
}

/// A hand-over that waits, with β free: the run is there and nobody has taken it.
async fn waiting(w: &World, p: &Pair, how: Began) -> (Uuid, Uuid) {
    let parent = hand_over(w, p, how, &p.beta).await;
    let child = child_of(w, parent).await.expect("the hand-over made a run");
    assert_eq!((child.status.as_str(), child.started), ("queued", false));
    w.model.script([Reply::Say(BETA_SAYS)]);
    (parent, child.id)
}

/// Every refusal of a hand-over: the reason, its `a2a` detail and the run it names.
async fn refusals(w: &World) -> Vec<(String, Value, Option<Uuid>)> {
    sqlx::query(
        "SELECT detail->>'reason' AS reason, detail, run_id FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent.mention.skipped' ORDER BY created_at, id",
    )
    .bind(w.workspace)
    .fetch_all(&w.su)
    .await
    .expect("read the audit rows")
    .into_iter()
    .map(|row| (row.get("reason"), row.get("detail"), row.get("run_id")))
    .collect()
}

async fn lines(w: &World, kind: &str) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT COALESCE(body, '') FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type::text = $3 ORDER BY seq",
    )
    .bind(w.workspace)
    .bind(w.channel)
    .bind(kind)
    .fetch_all(&w.su)
    .await
    .expect("read the room")
}

async fn job_status(w: &World, run: Uuid) -> String {
    sqlx::query_scalar(
        "SELECT status::text FROM outbox \
          WHERE workspace_id = $1 AND kind = 'agent_job' AND lower(payload->>'run_id') = $2",
    )
    .bind(w.workspace)
    .bind(run.to_string())
    .fetch_one(&w.su)
    .await
    .expect("the run's job")
}

async fn change(w: &World, sql: &str, id: Uuid) {
    let changed = sqlx::query(sql)
        .bind(w.workspace)
        .bind(id)
        .execute(&w.su)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"));
    assert_eq!(changed.rows_affected(), 1, "{sql}");
}

/// Does the room's rail learn that `run` was cancelled?
async fn rail_heard(w: &World, run: Uuid) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM outbox WHERE workspace_id = $1 AND kind = 'broadcast' \
                AND payload#>>'{data,payload,run_id}' = $2 \
                AND payload#>>'{data,payload,run_status}' = 'cancelled')",
    )
    .bind(w.workspace)
    .bind(run.to_string().to_uppercase())
    .fetch_one(&w.su)
    .await
    .expect("the rail's frames")
}

async fn i_leave(w: &World) {
    let left = sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(w.workspace)
    .bind(w.channel)
    .bind(w.me.id)
    .execute(&w.su)
    .await
    .expect("leave the room");
    assert_eq!(left.rows_affected(), 1);
}

fn upper(id: Uuid) -> Value {
    json!(id.to_string().to_uppercase())
}

// ---------------------------------------------------------------------------
// CQ-A 12: a busy target
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn work_for_a_busy_agent_of_ours_waits_in_its_line() {
    let w = world().await;
    let p = pair(&w).await;
    let busy = keep_beta_busy(&w, &p).await;

    let parent = hand_over(&w, &p, Began::Mention, &p.beta).await;
    assert!(refusals(&w).await.is_empty(), "busy is not a refusal");
    assert!(lines(&w, "system").await.is_empty());
    let child = child_of(&w, parent).await.expect("the work is in line");
    assert_eq!((child.status.as_str(), child.started), ("queued", false));

    // One at a time still holds: nothing is taken while the other turn is on.
    assert_eq!(w.worker.drain_once().await.expect("drain").claimed, 0);
    assert_eq!(w.model.requests().len(), 1);

    set_run(&w, busy, "succeeded").await;
    set_job(&w, busy, "status = 'done', processed_at = now()").await;
    w.model.script([Reply::Say(BETA_SAYS)]);
    w.drain().await;
    assert_eq!(w.model.requests().len(), 2, "β was asked once");
    let child = child_of(&w, parent).await.expect("the same run");
    assert_eq!(child.status, "succeeded");
    assert_eq!(
        lines(&w, "text").await.last().map(String::as_str),
        Some(BETA_SAYS)
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn an_agent_outside_our_line_is_still_refused_while_it_is_busy() {
    let w = world_with(|config| config.gateway_enabled = true).await;
    let p = pair(&w).await;
    keep_beta_busy(&w, &p).await;
    let parent = hand_over(&w, &p, Began::Mention, &p.beta).await;
    assert!(child_of(&w, parent).await.is_none());
    let refused = refusals(&w).await;
    assert_eq!(refused.len(), 1, "{refused:?}");
    assert_eq!(refused[0].0, "a2a_loop_gate_g1");
    assert_eq!(refused[0].1["a2a"]["active_other_runs"], json!(1));
    let told = lines(&w, "system").await;
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(told[0].contains("동시 실행 한도"), "{told:?}");

    // An agent that dials in, on a server whose own agents wait in our line.
    let w = world().await;
    let p = pair(&w).await;
    let grok = seed_hosted(&w, w.channel).await;
    let parent = hand_over(&w, &p, Began::Mention, &grok).await;
    assert!(child_of(&w, parent).await.is_none());
    let refused = refusals(&w).await;
    assert_eq!(refused.len(), 1, "{refused:?}");
    assert_eq!(refused[0].0, "hosted_delivery_not_enabled");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn the_other_limits_still_hold_in_our_line() {
    let w = world().await;
    let p = pair(&w).await;
    let parent = ask_alpha(&w, &p, Began::Mention).await;
    // Three answers of β since a person last spoke is the most it gives on its own.
    for words in ["하나", "둘", "셋"] {
        w.written(p.beta_id, w.channel, None, words).await;
    }
    let busy: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_run(workspace_id, agent_member_id, channel_id, status, started_at, \
                               idempotency_key, input) \
         VALUES($1,$2,$3,'running',now(),$4,'{}'::jsonb) RETURNING id",
    )
    .bind(w.workspace)
    .bind(p.beta_id)
    .bind(w.channel)
    .bind(format!("test:{}", Uuid::new_v4()))
    .fetch_one(&w.su)
    .await
    .expect("β is busy");
    w.model
        .script([says(format!("@{} 이어서 부탁해요", p.beta))]);
    assert_eq!(w.worker.drain_once().await.expect("drain").answered, 1);
    assert_ne!(parent, busy);
    assert!(child_of(&w, parent).await.is_none());
    let refused = refusals(&w).await;
    assert_eq!(refused.len(), 1, "{refused:?}");
    assert_eq!(refused[0].0, "a2a_loop_gate_g2");
}

// ---------------------------------------------------------------------------
// CQ-A 27: who began it, asked again at the start
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_person_who_left_while_it_waited_ends_it_before_the_model() {
    for (how, basis) in [
        (Began::Mention, "mention"),
        (Began::ThreadReply, "thread_reply"),
    ] {
        let w = world().await;
        let p = pair(&w).await;
        let (parent, child) = waiting(&w, &p, how).await;
        let before = lines(&w, "text").await;
        i_leave(&w).await;
        w.drain().await;

        assert_eq!(
            w.model.requests().len(),
            1,
            "{how:?}: β's model was not asked"
        );
        let ended = child_of(&w, parent).await.expect("the run stays on record");
        assert_eq!(ended.status, "cancelled", "{how:?}: {}", ended.error);
        assert!(!ended.started, "{how:?}: it never began");
        assert_eq!(ended.error["code"], json!("a2a_first_person_absent"));
        // The run's error reaches the room's own reads; who left is for the audit row alone.
        let me = w.me.id.to_string();
        assert!(!ended.error.to_string().to_lowercase().contains(&me));
        assert_eq!(job_status(&w, child).await, "done");
        assert_eq!(
            lines(&w, "text").await,
            before,
            "{how:?}: the room is told nothing"
        );
        assert!(lines(&w, "system").await.is_empty(), "{how:?}");

        let refused = refusals(&w).await;
        assert_eq!(refused.len(), 1, "{how:?}: {refused:?}");
        let (reason, detail, run) = &refused[0];
        assert_eq!(reason, "a2a_first_person_absent");
        assert_eq!(*run, Some(child));
        assert_eq!(detail["a2a"]["root_run_id"], upper(parent));
        assert_eq!(
            detail["a2a"]["first_person"],
            json!({"member_id": upper(w.me.id), "basis": basis})
        );
        assert_eq!(detail["parent_run_id"], upper(parent));
        assert_eq!(detail["agent_member_id"], upper(p.beta_id));
        assert_eq!(detail["author_member_id"], upper(p.alpha_id));

        assert!(
            rail_heard(&w, child).await,
            "whoever watches it wait learns it is over"
        );

        // A worker that dies before it closes the job leaves it to be taken again: the same end, said once.
        set_job(&w, child, "status = 'pending', processed_at = NULL").await;
        w.drain().await;
        assert_eq!(w.model.requests().len(), 1);
        assert_eq!(refusals(&w).await.len(), 1);
        assert_eq!(job_status(&w, child).await, "done");
    }
}

/// A read before the start can fail (the database was away for a moment): the run is marked `failed` until
/// the next attempt, and it has not begun.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn an_attempt_that_failed_before_it_began_is_still_waiting() {
    let w = world().await;
    let p = pair(&w).await;
    let (parent, child) = waiting(&w, &p, Began::ThreadReply).await;
    change(
        &w,
        "UPDATE agent_run SET status = 'failed', finished_at = now(), \
                error = '{\"code\":\"provider_failed\"}'::jsonb \
          WHERE workspace_id = $1 AND id = $2",
        child,
    )
    .await;
    set_job(&w, child, "attempts = 1").await;
    i_leave(&w).await;
    w.drain().await;
    assert_eq!(w.model.requests().len(), 1);
    let ended = child_of(&w, parent).await.expect("the run");
    assert_eq!((ended.status.as_str(), ended.started), ("cancelled", false));
    assert_eq!(ended.error["code"], json!("a2a_first_person_absent"));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_chain_nobody_can_follow_does_not_start() {
    let w = world().await;
    let p = pair(&w).await;
    let (parent, child) = waiting(&w, &p, Began::ThreadReply).await;
    change(
        &w,
        "UPDATE agent_run SET idempotency_key = 'later:' || id WHERE workspace_id = $1 AND id = $2",
        parent,
    )
    .await;
    w.drain().await;
    assert_eq!(w.model.requests().len(), 1);
    let ended = child_of(&w, parent).await.expect("the run");
    assert_eq!(ended.status, "cancelled");
    assert_eq!(ended.error["code"], json!("a2a_first_person_unresolved"));
    let refused = refusals(&w).await;
    assert_eq!(refused.len(), 1, "{refused:?}");
    assert_eq!(refused[0].0, "a2a_first_person_unresolved");
    assert_eq!(refused[0].2, Some(child));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn whoever_is_still_here_is_answered() {
    for who in ["a member", "a guest", "nobody"] {
        let w = world().await;
        let p = pair(&w).await;
        let (parent, _) = waiting(&w, &p, Began::ThreadReply).await;
        match who {
            "a guest" => {
                change(
                    &w,
                    "UPDATE workspace_membership SET role = 'guest' \
                      WHERE workspace_id = $1 AND member_id = $2",
                    w.me.id,
                )
                .await;
            }
            // A line the server wrote in the person's name: nobody asked, so nobody can have left.
            "nobody" => {
                change(
                    &w,
                    "UPDATE message SET sent_via = 'server_template' WHERE workspace_id = $1 \
                        AND id = (SELECT trigger_message_id FROM agent_run WHERE id = $2)",
                    parent,
                )
                .await;
                i_leave(&w).await;
            }
            _ => {}
        }
        w.drain().await;
        assert_eq!(w.model.requests().len(), 2, "{who}: β was asked");
        let child = child_of(&w, parent).await.expect("the run");
        assert_eq!(child.status, "succeeded", "{who}: {}", child.error);
        assert!(refusals(&w).await.is_empty(), "{who}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn leaving_after_it_began_changes_nothing() {
    // The provider is down for the first attempt.
    let w = world().await;
    let p = pair(&w).await;
    let parent = hand_over(&w, &p, Began::ThreadReply, &p.beta).await;
    w.model.script([
        Reply::Refuse(503, None, json!({"error": {"message": "down"}})),
        Reply::Say(BETA_SAYS),
    ]);
    let stats = w.worker.drain_once().await.expect("drain");
    assert_eq!((stats.claimed, stats.requeued), (1, 1), "{stats:?}");
    let child = child_of(&w, parent).await.expect("the run");
    assert!(child.started);
    i_leave(&w).await;
    set_job(&w, child.id, "available_at = now()").await;
    w.drain().await;
    assert_eq!(w.model.requests().len(), 3);
    assert_eq!(
        child_of(&w, parent).await.expect("the run").status,
        "succeeded"
    );

    // An approval puts a run that began back into the line as `queued`.
    let w = world().await;
    let p = pair(&w).await;
    let (parent, child) = waiting(&w, &p, Began::ThreadReply).await;
    set_run(&w, child, "queued").await;
    i_leave(&w).await;
    w.drain().await;
    assert_eq!(w.model.requests().len(), 2);
    assert_eq!(
        child_of(&w, parent).await.expect("the run").status,
        "succeeded"
    );
    assert!(refusals(&w).await.is_empty());
}

/// β opened the thread; the work handed to it there is mine, and ends with me. What somebody else says to β in
/// the meantime is theirs.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn another_persons_reply_does_not_end_with_the_work_that_waited() {
    let w = world().await;
    let p = pair(&w).await;
    let root = w
        .written(p.beta_id, w.channel, None, "자료를 모아 뒀어요")
        .await;
    let busy = keep_beta_busy(&w, &p).await;
    w.model
        .script([says(format!("@{} 이어서 부탁해요", p.beta))]);
    let asked = w
        .say(
            &w.me,
            w.channel,
            Some(root),
            &format!("@{} 정리해 줘", p.alpha),
        )
        .await;
    let parent = run_of(&w, asked).await;
    assert_eq!(w.worker.drain_once().await.expect("drain").answered, 1);
    let child = child_of(&w, parent).await.expect("the work is in line");
    assert_eq!(child.status, "queued");

    let reply = w
        .say(
            &w.mate,
            w.channel,
            Some(root),
            "저도 내일까지 표가 필요해요",
        )
        .await;
    assert_eq!(
        w.triggers_of(p.beta_id).await.last(),
        Some(&reply),
        "a turn of its own"
    );
    // A second line of theirs joins that one, as before.
    w.say(&w.mate, w.channel, Some(root), "두 장이면 돼요")
        .await;
    assert_eq!(w.triggers_of(p.beta_id).await.last(), Some(&reply));

    i_leave(&w).await;
    set_run(&w, busy, "succeeded").await;
    set_job(&w, busy, "status = 'done', processed_at = now()").await;
    w.model.script([Reply::Say(BETA_SAYS)]);
    w.drain().await;
    let ended = child_of(&w, parent).await.expect("the run");
    assert_eq!(ended.error["code"], json!("a2a_first_person_absent"));
    let requests = w.model.requests();
    assert_eq!(requests.len(), 2, "α once, and β for the teammate");
    for words in ["표가 필요해요", "두 장이면 돼요"] {
        assert!(requests[1].to_string().contains(words), "{words}");
    }
    assert_eq!(
        lines(&w, "text").await.last().map(String::as_str),
        Some(BETA_SAYS)
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_run_nobody_handed_over_is_not_asked() {
    let w = world().await;
    let p = pair(&w).await;
    let run = ask_alpha(&w, &p, Began::ThreadReply).await;
    // A root nobody can read ends a hand-over. The person's own request it leaves alone.
    change(
        &w,
        "UPDATE agent_run SET idempotency_key = 'later:' || id WHERE workspace_id = $1 AND id = $2",
        run,
    )
    .await;
    w.drain().await;
    assert_eq!(w.model.requests().len(), 1);
    let status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(run)
        .fetch_one(&w.su)
        .await
        .expect("the run");
    assert_eq!(status, "succeeded");
    assert!(refusals(&w).await.is_empty());
}
