//! #6067 — the agent status reactions against a real PG18 (ADR-0200 증보 8).
//!
//! `DATABASE_URL` is a disposable superuser URL; the harness applies every migration and
//! `bootstrap_roles.sql`. Every write under test runs as `momo_app` (`rolbypassrls = false`) in a
//! tenant transaction — the api's and the request's shape. The run's own status change is written
//! in the same transaction right before the module is called, as the call sites do.
//!
//! | test | acceptance |
//! |---|---|
//! | `a_succeeded_run_ends_with_one_check_and_no_eye` | LA1 ①, LA2, LA3, LA8 |
//! | `every_other_end_leaves_no_eye_and_no_check` | LA1 ② ③ ④, LA2 |
//! | `a_queued_run_has_no_eye_and_the_fourth_take_adds_none` | LA4 |
//! | `the_switch_closes_adding_but_never_removing` | LA5 |
//! | `the_follow_up_removal_takes_the_notifiers_leftovers_in_its_own_tenant_only` | LA1 ⑤ ⑥, LA10, LA13 |
//! | `a_refused_reaction_never_holds_the_run` | LA6, LA7, LA9 |
//! | `a_database_error_inside_the_savepoint_never_holds_the_end` | L7 3 (#6122) |
//! | `the_follow_up_removal_and_a_new_take_leave_one_eye_in_either_order` | N2 (#6122) |
//! | `a_failed_read_of_the_batch_release_never_holds_the_caller` | L7 3, the batch read (#6122) |
//! | `a_message_at_the_reaction_cap_takes_nothing_and_the_run_still_ends` | LA7 (#6122) |
//! | `a_closed_dm_stays_closed_and_its_read_state_stays` | LA3 (#6122) |
//! | `where_at_most_two_people_sit_the_answer_stands_for_the_check` | 증보 9 (#8097), as `momo_app` and as `momo_worker` |
//! | `a_one_to_one_success_with_no_answer_left_keeps_the_check` | 증보 9 (#8097), as both roles |
//! | `every_other_room_keeps_the_check_beside_the_answer` | 증보 9 (#8097), as both roles |
//! | `a_one_to_one_end_that_is_not_a_success_is_as_before` | 증보 9 (#8097), L6 |
//! | `a_check_that_is_already_there_is_left_alone` | 증보 9 (#8097), L5 |
//!
//! LA12 (the notifier holds no `reaction` privilege) is the runtime-role grant test
//! `scripts/tests/test_notifier_role_grants.sh` — this harness applies the development bootstrap.
//!
//! Run: `DATABASE_URL=… cargo test -p momo-messaging --test status_reaction_pg -- --ignored --test-threads=1`

use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_messaging::status_reaction::{
    on_run_released_in_tx, on_run_taken_in_tx, on_run_terminal_in_tx, sweep_settled_eyes_in_tx,
    StatusReactionOutcome, STATUS_CHECK, STATUS_EYE,
};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, momo_worker_pool, superuser_pool,
};
use uuid::Uuid;

struct Pools {
    su: PgPool,
    app: PgPool,
}

async fn pools() -> Pools {
    ensure_schema_and_roles();
    Pools {
        su: superuser_pool().await,
        app: momo_app_pool_with_max(16).await,
    }
}

async fn seed_workspace(su: &PgPool) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id,slug,name) VALUES($1,$2,$2)")
        .bind(ws)
        .bind(ws.to_string())
        .execute(su)
        .await
        .expect("workspace");
    ws
}

async fn seed_member(su: &PgPool, ws: Uuid, kind: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id,workspace_id,kind,status,display_name,handle) \
         VALUES($1,$2,$3::member_kind,'active',$4,$4)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(id.to_string())
    .execute(su)
    .await
    .expect("member");
    id
}

/// A public channel with its sequence row and the given members in it.
async fn seed_channel(su: &PgPool, ws: Uuid, creator: Uuid, members: &[Uuid]) -> Uuid {
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public', $3, $4)",
    )
    .bind(channel)
    .bind(ws)
    .bind(format!("c-{}", channel.simple()))
    .bind(creator)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    for member in members {
        sqlx::query("INSERT INTO membership(workspace_id,channel_id,member_id) VALUES($1,$2,$3)")
            .bind(ws)
            .bind(channel)
            .bind(member)
            .execute(su)
            .await
            .expect("membership");
    }
    channel
}

async fn seed_message(su: &PgPool, ws: Uuid, channel: Uuid, author: Uuid) -> Uuid {
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
    )
    .bind(channel)
    .fetch_one(su)
    .await
    .expect("seq");
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
         author_member_id, type, body) VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', 'x')",
    )
    .bind(id)
    .bind(ws)
    .bind(channel)
    .bind(seq)
    .bind(author)
    .execute(su)
    .await
    .expect("message");
    id
}

async fn seed_run(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    trigger: Option<Uuid>,
    status: &str,
) -> Uuid {
    let run = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id, \
         status, idempotency_key) VALUES ($1, $2, $3, $4, $5, $6::run_status, $7)",
    )
    .bind(run)
    .bind(ws)
    .bind(agent)
    .bind(channel)
    .bind(trigger)
    .bind(status)
    .bind(format!("status-reaction:{run}"))
    .execute(su)
    .await
    .expect("run");
    run
}

#[derive(Clone, Copy)]
struct World {
    ws: Uuid,
    alice: Uuid,
    agent: Uuid,
    channel: Uuid,
    trigger: Uuid,
    run: Uuid,
}

async fn seed_agent_row(su: &PgPool, ws: Uuid, agent: Uuid) {
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url) VALUES ($1, $2, 'm', 'http://agent.invalid')",
    )
    .bind(agent)
    .bind(ws)
    .execute(su)
    .await
    .expect("agent row");
}

async fn world(su: &PgPool, status: &str) -> World {
    let ws = seed_workspace(su).await;
    let alice = seed_member(su, ws, "human").await;
    let agent = seed_member(su, ws, "agent").await;
    seed_agent_row(su, ws, agent).await;
    let channel = seed_channel(su, ws, alice, &[alice, agent]).await;
    let trigger = seed_message(su, ws, channel, alice).await;
    let run = seed_run(su, ws, channel, agent, Some(trigger), status).await;
    World {
        ws,
        alice,
        agent,
        channel,
        trigger,
        run,
    }
}

/// Write the run's status (as the caller would) and call `step` in the same momo_app tenant tx.
async fn step(
    app: &PgPool,
    w: World,
    run: Uuid,
    status: &str,
    call: &'static str,
) -> StatusReactionOutcome {
    let ws = w.ws;
    let status = status.to_string();
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            sqlx::query("UPDATE agent_run SET status = $2::run_status WHERE id = $1")
                .bind(run)
                .bind(&status)
                .execute(&mut *conn)
                .await
                .map_err(DbError::from)?;
            match call {
                "take" => on_run_taken_in_tx(conn, ws, run).await,
                "release" => on_run_released_in_tx(conn, ws, run).await,
                _ => on_run_terminal_in_tx(conn, ws, run).await,
            }
        })
    })
    .await
    .expect("tenant tx")
}

async fn count_reaction(su: &PgPool, message: Uuid, member: Uuid, emoji: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM reaction WHERE message_id=$1 AND member_id=$2 AND emoji=$3",
    )
    .bind(message)
    .bind(member)
    .bind(emoji)
    .fetch_one(su)
    .await
    .expect("count reaction")
}

async fn frames(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id=$1           AND (payload::text LIKE '%reaction.added%' OR payload::text LIKE '%reaction.removed%')",
    )
    .bind(ws)
    .fetch_one(su)
    .await
    .expect("frames")
}

async fn set_workspace_switch(su: &PgPool, ws: Uuid, value: serde_json::Value) {
    sqlx::query("UPDATE workspace SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{agent_reactions}', $2) WHERE id=$1")
        .bind(ws)
        .bind(value)
        .execute(su)
        .await
        .expect("switch");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn a_succeeded_run_ends_with_one_check_and_no_eye() {
    let p = pools().await;
    let w = world(&p.su, "queued").await;
    let before: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM outbox WHERE workspace_id=$1 AND kind='push_candidate'),                 (SELECT count(*) FROM inbox_item WHERE workspace_id=$1),                 (SELECT last_seq FROM channel_seq WHERE channel_id=$2)",
    )
    .bind(w.ws)
    .bind(w.channel)
    .fetch_one(&p.su)
    .await
    .expect("before");
    assert!(step(&p.app, w, w.run, "running", "take").await.eye_added);
    assert_eq!(
        count_reaction(&p.su, w.trigger, w.agent, STATUS_EYE).await,
        1
    );
    let out = step(&p.app, w, w.run, "succeeded", "terminal").await;
    assert!(out.eye_removed && out.check_added, "{out:?}");
    // A replayed completion adds nothing.
    let again = step(&p.app, w, w.run, "succeeded", "terminal").await;
    assert!(!again.check_added && !again.eye_removed);
    assert_eq!(
        count_reaction(&p.su, w.trigger, w.agent, STATUS_EYE).await,
        0
    );
    assert_eq!(
        count_reaction(&p.su, w.trigger, w.agent, STATUS_CHECK).await,
        1
    );
    let after: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM outbox WHERE workspace_id=$1 AND kind='push_candidate'),                 (SELECT count(*) FROM inbox_item WHERE workspace_id=$1),                 (SELECT last_seq FROM channel_seq WHERE channel_id=$2)",
    )
    .bind(w.ws)
    .bind(w.channel)
    .fetch_one(&p.su)
    .await
    .expect("after");
    assert_eq!(
        before, after,
        "LA3: push candidates, inbox rows and the channel seq stay"
    );
    assert_eq!(
        frames(&p.su, w.ws).await,
        3,
        "add eye, remove eye, add check"
    );
    let audited: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND run_id=$2           AND action LIKE 'reaction.%' AND detail->>'derived' = 'run_lifecycle'",
    )
    .bind(w.ws)
    .bind(w.run)
    .fetch_one(&p.su)
    .await
    .expect("audit");
    assert_eq!(
        audited, 3,
        "LA8: one audit row per change, derived + run_id"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn every_other_end_leaves_no_eye_and_no_check() {
    let p = pools().await;
    for end in ["failed", "cancelled", "timed_out"] {
        let w = world(&p.su, "queued").await;
        assert!(
            step(&p.app, w, w.run, "running", "take").await.eye_added,
            "{end}"
        );
        let out = step(&p.app, w, w.run, end, "terminal").await;
        assert!(out.eye_removed && !out.check_added, "{end}: {out:?}");
        assert_eq!(
            count_reaction(&p.su, w.trigger, w.agent, STATUS_EYE).await,
            0,
            "{end}"
        );
        assert_eq!(
            count_reaction(&p.su, w.trigger, w.agent, STATUS_CHECK).await,
            0,
            "{end}"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn a_queued_run_has_no_eye_and_the_fourth_take_adds_none() {
    let p = pools().await;
    let w = world(&p.su, "queued").await;
    // Queued and not leased: not taken, no eye.
    assert!(!step(&p.app, w, w.run, "queued", "take").await.eye_added);
    assert_eq!(
        count_reaction(&p.su, w.trigger, w.agent, STATUS_EYE).await,
        0
    );
    for take in 1..=4 {
        let took = step(&p.app, w, w.run, "running", "take").await;
        assert!(
            !took.rolled_back,
            "take {take}: the cap is the predicate, not a CHECK error"
        );
        let added = took.eye_added;
        let eyes = count_reaction(&p.su, w.trigger, w.agent, STATUS_EYE).await;
        if take <= 3 {
            assert!(added && eyes == 1, "take {take}");
        } else {
            assert!(!added && eyes == 0, "take {take}: the cap");
        }
        // Handed back: queued again, the eye comes off.
        step(&p.app, w, w.run, "queued", "release").await;
        assert_eq!(
            count_reaction(&p.su, w.trigger, w.agent, STATUS_EYE).await,
            0,
            "release {take}"
        );
    }
    step(&p.app, w, w.run, "running", "take").await;
    step(&p.app, w, w.run, "succeeded", "terminal").await;
    assert!(
        frames(&p.su, w.ws).await <= 7,
        "LA4: at most seven status frames a run"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn the_switch_closes_adding_but_never_removing() {
    let p = pools().await;
    // Workspace off: no eye.
    let w = world(&p.su, "queued").await;
    set_workspace_switch(&p.su, w.ws, serde_json::json!("off")).await;
    assert!(!step(&p.app, w, w.run, "running", "take").await.eye_added);
    // A word outside the three reads as off.
    let w2 = world(&p.su, "queued").await;
    set_workspace_switch(&p.su, w2.ws, serde_json::json!(true)).await;
    assert!(!step(&p.app, w2, w2.run, "running", "take").await.eye_added);
    // Turned off mid-run: the end still removes the eye, adds no check.
    let w3 = world(&p.su, "queued").await;
    assert!(step(&p.app, w3, w3.run, "running", "take").await.eye_added);
    set_workspace_switch(&p.su, w3.ws, serde_json::json!("off")).await;
    let out = step(&p.app, w3, w3.run, "succeeded", "terminal").await;
    assert!(out.eye_removed && !out.check_added, "{out:?}");
    // An agent value wider than the workspace's is read narrowed; narrower wins.
    let w4 = world(&p.su, "queued").await;
    sqlx::query("UPDATE agent SET agent_reactions='off' WHERE member_id=$1")
        .bind(w4.agent)
        .execute(&p.su)
        .await
        .expect("agent off");
    assert!(!step(&p.app, w4, w4.run, "running", "take").await.eye_added);
    let w5 = world(&p.su, "queued").await;
    set_workspace_switch(&p.su, w5.ws, serde_json::json!("off")).await;
    sqlx::query("UPDATE agent SET agent_reactions='free' WHERE member_id=$1")
        .bind(w5.agent)
        .execute(&p.su)
        .await
        .expect("agent free");
    assert!(!step(&p.app, w5, w5.run, "running", "take").await.eye_added);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn the_follow_up_removal_takes_the_notifiers_leftovers_in_its_own_tenant_only() {
    let p = pools().await;
    let a = world(&p.su, "queued").await;
    let b = world(&p.su, "queued").await;
    for w in [a, b] {
        assert!(step(&p.app, w, w.run, "running", "take").await.eye_added);
        // The notifier's end: a status write with no reaction write (superuser stands in for it).
        sqlx::query("UPDATE agent_run SET status='timed_out', finished_at=now() WHERE id=$1")
            .bind(w.run)
            .execute(&p.su)
            .await
            .expect("notifier end");
        assert_eq!(
            count_reaction(&p.su, w.trigger, w.agent, STATUS_EYE).await,
            1
        );
    }
    // The same-tx end of one run keeps the eye while another run of the pair is taken (LA10).
    let pair = world(&p.su, "queued").await;
    assert!(
        step(&p.app, pair, pair.run, "running", "take")
            .await
            .eye_added
    );
    let other = seed_run(
        &p.su,
        pair.ws,
        pair.channel,
        pair.agent,
        Some(pair.trigger),
        "running",
    )
    .await;
    let out = step(&p.app, pair, pair.run, "failed", "terminal").await;
    assert!(!out.eye_removed, "LA10: {out:?}");
    assert_eq!(
        count_reaction(&p.su, pair.trigger, pair.agent, STATUS_EYE).await,
        1
    );
    let out = step(&p.app, pair, other, "succeeded", "terminal").await;
    assert!(out.eye_removed && out.check_added, "{out:?}");
    // A second run of the same (message, agent) in A that is still taken keeps that eye...
    let live = seed_run(&p.su, a.ws, a.channel, a.agent, Some(a.trigger), "running").await;
    let kept = with_tenant_tx(&p.app, a.ws, move |conn| {
        Box::pin(async move { sweep_settled_eyes_in_tx(conn, a.ws, 100).await })
    })
    .await
    .expect("sweep a");
    assert_eq!(kept, 0, "LA10: a live run of the pair keeps the eye");
    assert_eq!(
        count_reaction(&p.su, a.trigger, a.agent, STATUS_EYE).await,
        1
    );
    // ...and once it ends, the next pass takes it.
    sqlx::query("UPDATE agent_run SET status='timed_out' WHERE id=$1")
        .bind(live)
        .execute(&p.su)
        .await
        .expect("live ends");
    let removed = with_tenant_tx(&p.app, a.ws, move |conn| {
        Box::pin(async move { sweep_settled_eyes_in_tx(conn, a.ws, 100).await })
    })
    .await
    .expect("sweep a again");
    assert_eq!(removed, 1);
    assert_eq!(
        count_reaction(&p.su, a.trigger, a.agent, STATUS_EYE).await,
        0
    );
    // B was not looked at: its eye stays until B's own pass.
    assert_eq!(
        count_reaction(&p.su, b.trigger, b.agent, STATUS_EYE).await,
        1,
        "two tenants"
    );
    let audited: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action='reaction.removed'           AND detail->>'derived'='run_lifecycle'",
    )
    .bind(a.ws)
    .fetch_one(&p.su)
    .await
    .expect("audit");
    assert_eq!(audited, 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn a_refused_reaction_never_holds_the_run() {
    let p = pools().await;
    // The agent left the channel: the end removes the eye, adds no check, and commits.
    let w = world(&p.su, "queued").await;
    assert!(step(&p.app, w, w.run, "running", "take").await.eye_added);
    sqlx::query("UPDATE membership SET left_at=now() WHERE channel_id=$1 AND member_id=$2")
        .bind(w.channel)
        .bind(w.agent)
        .execute(&p.su)
        .await
        .expect("leave");
    let out = step(&p.app, w, w.run, "succeeded", "terminal").await;
    assert!(out.eye_removed && !out.check_added, "LA9: {out:?}");
    // The trigger message deleted: nothing added, the run still ends.
    let d = world(&p.su, "queued").await;
    sqlx::query("UPDATE message SET deleted_at=now(), state='deleted' WHERE id=$1")
        .bind(d.trigger)
        .execute(&p.su)
        .await
        .expect("delete");
    let out = step(&p.app, d, d.run, "succeeded", "terminal").await;
    assert!(!out.check_added && !out.rolled_back, "LA7: {out:?}");
    let status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id=$1")
        .bind(d.run)
        .fetch_one(&p.su)
        .await
        .expect("status");
    assert_eq!(status, "succeeded");
    // No trigger at all: nothing.
    let n = world(&p.su, "queued").await;
    let bare = seed_run(&p.su, n.ws, n.channel, n.agent, None, "queued").await;
    assert_eq!(
        step(&p.app, n, bare, "running", "take").await,
        StatusReactionOutcome::default()
    );
    assert_eq!(
        step(&p.app, n, bare, "succeeded", "terminal").await,
        StatusReactionOutcome::default()
    );
    let _ = n.alice;
}

// ---------------------------------------------------------------------------
// #6122 — the review follow-ups of #6067 (PR #6120 M1 · M3, LA3 · LA7)
// ---------------------------------------------------------------------------

async fn eye_count(su: &PgPool, w: World) -> i64 {
    count_reaction(su, w.trigger, w.agent, STATUS_EYE).await
}

async fn run_status(su: &PgPool, run: Uuid) -> String {
    sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id=$1")
        .bind(run)
        .fetch_one(su)
        .await
        .expect("run status")
}

/// L7 3 / M3: a **database error** inside the savepoint (not a refusal) rolls back to it, and the
/// caller's transaction — the run's terminal write — still commits. The eye it could not remove is
/// the follow-up removal's to take.
#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn a_database_error_inside_the_savepoint_never_holds_the_end() {
    let p = pools().await;
    let w = world(&p.su, "queued").await;
    assert!(step(&p.app, w, w.run, "running", "take").await.eye_added);
    // A raising trigger on `reaction`, scoped to this workspace only.
    let name = format!("status_reaction_6122_fail_{}", w.ws.simple());
    sqlx::query(&format!(
        "CREATE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql AS $f$ \
         BEGIN \
           IF COALESCE(NEW.workspace_id, OLD.workspace_id) = '{ws}'::uuid THEN \
             RAISE EXCEPTION 'injected reaction write failure'; \
           END IF; \
           RETURN COALESCE(NEW, OLD); \
         END $f$",
        ws = w.ws
    ))
    .execute(&p.su)
    .await
    .expect("failing trigger function");
    sqlx::query(&format!(
        "CREATE TRIGGER {name} BEFORE INSERT OR DELETE ON reaction \
         FOR EACH ROW EXECUTE FUNCTION {name}()"
    ))
    .execute(&p.su)
    .await
    .expect("failing trigger");

    // Not `step`: the trigger is dropped before anything is asserted, even when the end fails.
    let ended = with_tenant_tx(&p.app, w.ws, move |conn| {
        Box::pin(async move {
            sqlx::query("UPDATE agent_run SET status = 'succeeded' WHERE id = $1")
                .bind(w.run)
                .execute(&mut *conn)
                .await
                .map_err(DbError::from)?;
            on_run_terminal_in_tx(conn, w.ws, w.run).await
        })
    })
    .await;

    sqlx::query(&format!("DROP TRIGGER {name} ON reaction"))
        .execute(&p.su)
        .await
        .expect("drop trigger");
    sqlx::query(&format!("DROP FUNCTION {name}()"))
        .execute(&p.su)
        .await
        .expect("drop function");
    let out = ended.expect("the terminal write commits");
    assert!(
        out.rolled_back && !out.eye_removed && !out.check_added,
        "{out:?}"
    );
    assert_eq!(
        run_status(&p.su, w.run).await,
        "succeeded",
        "the terminal write committed"
    );
    assert_eq!(eye_count(&p.su, w).await, 1, "the removal was rolled back");
    let removed = with_tenant_tx(&p.app, w.ws, move |conn| {
        Box::pin(async move { sweep_settled_eyes_in_tx(conn, w.ws, 100).await })
    })
    .await
    .expect("follow-up removal");
    assert_eq!(removed, 1);
    assert_eq!(eye_count(&p.su, w).await, 0);
}

/// Backends of this database waiting on a lock, other than the asking one.
async fn lock_waiters(su: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM pg_stat_activity \
          WHERE datname = current_database() AND wait_event_type = 'Lock' \
            AND pid <> pg_backend_pid()",
    )
    .fetch_one(su)
    .await
    .expect("lock waiters")
}

async fn until_waiters(su: &PgPool, n: i64) {
    for _ in 0..600 {
        if lock_waiters(su).await >= n {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("never saw {n} lock waiter(s)");
}

/// N2 / M3: the follow-up removal and a new take of the **same** (message, agent) overlap. The
/// removal has already read the pair as settled (the new take is not committed yet) and both wait
/// on the message row. Whichever gets it first, one eye is left: removal first → the take adds a
/// fresh one; take first → the removal judges again after the lock and keeps it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL"]
async fn the_follow_up_removal_and_a_new_take_leave_one_eye_in_either_order() {
    let p = pools().await;
    for removal_first in [true, false] {
        let w = world(&p.su, "queued").await;
        assert!(step(&p.app, w, w.run, "running", "take").await.eye_added);
        // The notifier ended the first run (no reaction write); a second run of the pair is queued.
        sqlx::query("UPDATE agent_run SET status='timed_out', finished_at=now() WHERE id=$1")
            .bind(w.run)
            .execute(&p.su)
            .await
            .expect("notifier end");
        let again = seed_run(&p.su, w.ws, w.channel, w.agent, Some(w.trigger), "queued").await;

        // The controller holds the message row so both sides queue behind it in a known order.
        let mut controller = p.su.begin().await.expect("controller tx");
        sqlx::query("SELECT 1 FROM message WHERE id = $1 FOR UPDATE")
            .bind(w.trigger)
            .execute(&mut *controller)
            .await
            .expect("controller lock");
        let app = p.app.clone();
        let sweep = move || {
            let app = app.clone();
            tokio::spawn(async move {
                with_tenant_tx(&app, w.ws, move |conn| {
                    Box::pin(async move { sweep_settled_eyes_in_tx(conn, w.ws, 100).await })
                })
                .await
                .expect("follow-up removal")
            })
        };
        let app = p.app.clone();
        let take = move || {
            let app = app.clone();
            tokio::spawn(async move { step(&app, w, again, "running", "take").await })
        };
        let (removed, took) = if removal_first {
            let s = sweep();
            until_waiters(&p.su, 1).await;
            let t = take();
            until_waiters(&p.su, 2).await;
            controller.rollback().await.expect("release");
            (s.await.expect("sweep task"), t.await.expect("take task"))
        } else {
            let t = take();
            until_waiters(&p.su, 1).await;
            let s = sweep();
            until_waiters(&p.su, 2).await;
            controller.rollback().await.expect("release");
            (s.await.expect("sweep task"), t.await.expect("take task"))
        };
        assert_eq!(
            eye_count(&p.su, w).await,
            1,
            "removal_first={removal_first}: removed {removed}, take {took:?}"
        );
        if removal_first {
            assert!(removed == 1 && took.eye_added, "{removed} {took:?}");
        } else {
            assert!(removed == 0 && !took.eye_added, "{removed} {took:?}");
        }
        assert_eq!(run_status(&p.su, again).await, "running");
    }
}

/// M1: the read of the batch hand-back (`on_agent_jobs_released_in_tx`) runs in its own savepoint.
/// A read that fails — here a lock timeout behind another session's lock on `reaction` — removes
/// nothing, and the caller's transaction (a claim, a hand-back, a disconnect, an authentication)
/// goes on and commits.
#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn a_failed_read_of_the_batch_release_never_holds_the_caller() {
    use momo_messaging::status_reaction::on_agent_jobs_released_in_tx;

    let p = pools().await;
    let w = world(&p.su, "queued").await;
    assert!(step(&p.app, w, w.run, "running", "take").await.eye_added);
    let mut controller = p.su.begin().await.expect("controller tx");
    sqlx::query("LOCK TABLE reaction IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *controller)
        .await
        .expect("controller lock");
    let outcome = with_tenant_tx(&p.app, w.ws, move |conn| {
        Box::pin(async move {
            sqlx::query("SET LOCAL lock_timeout = '300ms'")
                .execute(&mut *conn)
                .await
                .map_err(DbError::from)?;
            // The caller's own write (the hand-back), then the batch release, then another
            // statement of the caller: all of it must commit.
            sqlx::query("UPDATE agent_run SET status = 'queued' WHERE id = $1")
                .bind(w.run)
                .execute(&mut *conn)
                .await
                .map_err(DbError::from)?;
            let removed = on_agent_jobs_released_in_tx(conn, w.ws, w.agent).await?;
            sqlx::query("UPDATE agent_run SET updated_at = now() WHERE id = $1")
                .bind(w.run)
                .execute(&mut *conn)
                .await
                .map_err(DbError::from)?;
            Ok::<_, DbError>(removed)
        })
    })
    .await;
    controller.rollback().await.expect("release");
    assert_eq!(outcome.expect("the caller's transaction commits"), 0);
    assert_eq!(run_status(&p.su, w.run).await, "queued");
    assert_eq!(
        eye_count(&p.su, w).await,
        1,
        "the failed read removed nothing"
    );
    let removed = with_tenant_tx(&p.app, w.ws, move |conn| {
        Box::pin(async move { sweep_settled_eyes_in_tx(conn, w.ws, 100).await })
    })
    .await
    .expect("follow-up removal");
    assert_eq!(removed, 1, "the follow-up removal takes it later");
}

/// LA7: a message at the 200-reaction cap takes no eye and no check, and the run's end is the
/// same as without reactions (no rollback, the terminal status commits).
#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn a_message_at_the_reaction_cap_takes_nothing_and_the_run_still_ends() {
    let p = pools().await;
    let w = world(&p.su, "queued").await;
    sqlx::query(
        "INSERT INTO reaction (workspace_id, message_id, member_id, emoji) \
         SELECT $1, $2, $3, 'r' || g FROM generate_series(1, 200) g",
    )
    .bind(w.ws)
    .bind(w.trigger)
    .bind(w.alice)
    .execute(&p.su)
    .await
    .expect("fill to the cap");
    let took = step(&p.app, w, w.run, "running", "take").await;
    assert_eq!(took, StatusReactionOutcome::default(), "no eye at the cap");
    let out = step(&p.app, w, w.run, "succeeded", "terminal").await;
    assert_eq!(out, StatusReactionOutcome::default(), "no check at the cap");
    assert_eq!(run_status(&p.su, w.run).await, "succeeded");
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM reaction WHERE message_id=$1")
        .bind(w.trigger)
        .fetch_one(&p.su)
        .await
        .expect("total");
    assert_eq!(total, 200);
    assert_eq!(frames(&p.su, w.ws).await, 0);
}

/// LA3: in a DM the person closed and read, the eye → check cycle leaves the closure, the read
/// state and the channel's sequence numbers exactly as they were (a reaction reopens nothing).
#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn a_closed_dm_stays_closed_and_its_read_state_stays() {
    let p = pools().await;
    let ws = seed_workspace(&p.su).await;
    let alice = seed_member(&p.su, ws, "human").await;
    let agent = seed_member(&p.su, ws, "agent").await;
    seed_agent_row(&p.su, ws, agent).await;
    let dm = seed_dm(&p.su, ws, alice, "dm:", &[alice, agent]).await;
    let trigger = seed_message(&p.su, ws, dm, alice).await;
    let run = seed_run(&p.su, ws, dm, agent, Some(trigger), "queued").await;
    sqlx::query(
        "INSERT INTO read_state (workspace_id, channel_id, member_id, last_read_seq) \
         SELECT $1, $2, $3, last_seq FROM channel_seq WHERE channel_id = $2",
    )
    .bind(ws)
    .bind(dm)
    .bind(alice)
    .execute(&p.su)
    .await
    .expect("read state");
    sqlx::query(
        "INSERT INTO dm_closure (workspace_id, member_id, channel_id, closed_at_seq) \
         SELECT $1, $3, $2, last_seq FROM channel_seq WHERE channel_id = $2",
    )
    .bind(ws)
    .bind(dm)
    .bind(alice)
    .execute(&p.su)
    .await
    .expect("closed dm");
    let snapshot = || async {
        sqlx::query_scalar::<_, String>(
            "SELECT concat_ws(' | ', \
               (SELECT string_agg(row_to_json(rs)::text, ',') FROM read_state rs WHERE rs.channel_id = $1), \
               (SELECT string_agg(row_to_json(dc)::text, ',') FROM dm_closure dc WHERE dc.channel_id = $1), \
               (SELECT row_to_json(cs)::text FROM channel_seq cs WHERE cs.channel_id = $1), \
               (SELECT count(*)::text FROM message m WHERE m.channel_id = $1), \
               (SELECT count(*)::text FROM inbox_item i WHERE i.workspace_id = $2), \
               (SELECT count(*)::text FROM outbox o WHERE o.workspace_id = $2 AND o.kind = 'push_candidate'))",
        )
        .bind(dm)
        .bind(ws)
        .fetch_one(&p.su)
        .await
        .expect("snapshot")
    };
    let before = snapshot().await;
    let w = World {
        ws,
        alice,
        agent,
        channel: dm,
        trigger,
        run,
    };
    assert!(step(&p.app, w, run, "running", "take").await.eye_added);
    let out = step(&p.app, w, run, "succeeded", "terminal").await;
    assert!(out.eye_removed && out.check_added, "{out:?}");
    assert_eq!(
        snapshot().await,
        before,
        "LA3: closure, read state, seq, inbox, push"
    );
}

// ---- 증보 9 (#8097): where at most two people sit in a DM the answer stands for the check ----

/// The rooms a run can be asked in, by what decides whether its answer stands among the people's lines.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Room {
    OneToOne,
    /// Said (and answered) inside a thread of the 1:1.
    OneToOneThread,
    /// Two people and an agent, and a key that says nothing.
    TwoPeople,
    /// Two people and the agent they let in. Its key says so from then on.
    TwoPeopleWhoLetItIn,
    /// Said (and answered) inside a thread there.
    TwoPeoplesThread,
    /// A group DM by its key, in which one person is left.
    GroupByKey,
    /// Three people and an agent, whatever the key says.
    ThreePeople,
    ThreePeopleWhoLetItIn,
    Channel,
    ChannelThread,
}

/// A run of `w.agent` that `w.trigger` started in `room`, and the thread it was asked in.
async fn world_in(su: &PgPool, room: Room) -> (World, Option<Uuid>) {
    let ws = seed_workspace(su).await;
    let alice = seed_member(su, ws, "human").await;
    let agent = seed_member(su, ws, "agent").await;
    seed_agent_row(su, ws, agent).await;
    let mut people = vec![alice, agent];
    let others = match room {
        Room::TwoPeople | Room::TwoPeopleWhoLetItIn | Room::TwoPeoplesThread => 1,
        Room::ThreePeople | Room::ThreePeopleWhoLetItIn => 2,
        _ => 0,
    };
    for _ in 0..others {
        people.push(seed_member(su, ws, "human").await);
    }
    let channel = match room {
        Room::Channel | Room::ChannelThread => seed_channel(su, ws, alice, &people).await,
        _ => {
            let prefix = match room {
                Room::GroupByKey => "group:",
                Room::TwoPeopleWhoLetItIn
                | Room::TwoPeoplesThread
                | Room::ThreePeopleWhoLetItIn => "admitted:",
                _ => "",
            };
            seed_dm(su, ws, alice, prefix, &people).await
        }
    };
    let root = match room {
        Room::OneToOneThread | Room::TwoPeoplesThread | Room::ChannelThread => {
            Some(seed_message(su, ws, channel, alice).await)
        }
        _ => None,
    };
    let trigger = seed_line(su, ws, channel, alice, "text", None, root).await;
    let run = seed_run(su, ws, channel, agent, Some(trigger), "queued").await;
    let w = World {
        ws,
        alice,
        agent,
        channel,
        trigger,
        run,
    };
    (w, root)
}

async fn seed_dm(su: &PgPool, ws: Uuid, creator: Uuid, prefix: &str, members: &[Uuid]) -> Uuid {
    let dm = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
         VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(dm)
    .bind(ws)
    .bind(format!("{prefix}{}", dm.simple()))
    .bind(creator)
    .execute(su)
    .await
    .expect("dm channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(dm)
        .bind(ws)
        .execute(su)
        .await
        .expect("dm seq");
    for member in members {
        sqlx::query("INSERT INTO membership(workspace_id,channel_id,member_id) VALUES($1,$2,$3)")
            .bind(ws)
            .bind(dm)
            .bind(member)
            .execute(su)
            .await
            .expect("dm membership");
    }
    dm
}

/// One line of the conversation, under `run` when it is a run's.
async fn seed_line(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    author: Uuid,
    message_type: &str,
    run: Option<Uuid>,
    root: Option<Uuid>,
) -> Uuid {
    let id = seed_message(su, ws, channel, author).await;
    sqlx::query(
        "UPDATE message SET type = $2::message_type, run_id = $3, root_id = $4 WHERE id = $1",
    )
    .bind(id)
    .bind(message_type)
    .bind(run)
    .bind(root)
    .execute(su)
    .await
    .expect("line");
    id
}

/// The run's answer, as every door leaves it: `text`, by the agent, under the run.
async fn seed_answer(su: &PgPool, w: World, root: Option<Uuid>) -> Uuid {
    seed_line(su, w.ws, w.channel, w.agent, "text", Some(w.run), root).await
}

async fn marks(su: &PgPool, w: World) -> (i64, i64) {
    (
        count_reaction(su, w.trigger, w.agent, STATUS_EYE).await,
        count_reaction(su, w.trigger, w.agent, STATUS_CHECK).await,
    )
}

/// The two roles that write a terminal status and the marks with it: the api and the worker. A
/// privilege either one lacks would roll the savepoint back and leave the eye.
async fn writers(p: &Pools) -> [(&'static str, PgPool); 2] {
    [
        ("momo_app", p.app.clone()),
        ("momo_worker", momo_worker_pool().await),
    ]
}

/// The eye comes off and no check goes on: two frames and two audit rows for the whole run. A
/// completion that arrives again changes nothing.
#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn where_at_most_two_people_sit_the_answer_stands_for_the_check() {
    let p = pools().await;
    for (role, pool) in writers(&p).await {
        for room in [
            Room::OneToOne,
            Room::OneToOneThread,
            Room::TwoPeople,
            Room::TwoPeopleWhoLetItIn,
            Room::TwoPeoplesThread,
            Room::GroupByKey,
        ] {
            let at = format!("{role} {room:?}");
            let (w, root) = world_in(&p.su, room).await;
            assert!(
                step(&pool, w, w.run, "running", "take").await.eye_added,
                "{at}"
            );
            seed_answer(&p.su, w, root).await;
            let out = step(&pool, w, w.run, "succeeded", "terminal").await;
            assert_eq!(
                out,
                StatusReactionOutcome {
                    eye_removed: true,
                    ..StatusReactionOutcome::default()
                },
                "{at}"
            );
            assert_eq!(marks(&p.su, w).await, (0, 0), "{at}: no eye, no check");
            let again = step(&pool, w, w.run, "succeeded", "terminal").await;
            assert_eq!(again, StatusReactionOutcome::default(), "{at}: replayed");
            assert_eq!(marks(&p.su, w).await, (0, 0), "{at}: replayed");
            assert_eq!(
                frames(&p.su, w.ws).await,
                2,
                "{at}: the eye on, the eye off, and nothing after it"
            );
            let audited: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND run_id = $2 \
                   AND action LIKE 'reaction.%'",
            )
            .bind(w.ws)
            .bind(w.run)
            .fetch_one(&p.su)
            .await
            .expect("audit");
            assert_eq!(audited, 2, "{at}");
        }
    }
}

/// Where no answer of this run stands, the check is the only thing that says the run is over.
#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn a_one_to_one_success_with_no_answer_left_keeps_the_check() {
    let p = pools().await;
    for (role, pool) in writers(&p).await {
        for left in [
            "nothing",
            "a deleted answer",
            "a tool's lines, a card and a system line",
            "the answer of another run",
            "a line of the person under the run",
        ] {
            let at = format!("{role}: {left}");
            let (w, _) = world_in(&p.su, Room::OneToOne).await;
            assert!(
                step(&pool, w, w.run, "running", "take").await.eye_added,
                "{at}"
            );
            match left {
                "a deleted answer" => {
                    let answer = seed_answer(&p.su, w, None).await;
                    sqlx::query(
                        "UPDATE message SET state = 'deleted', body = NULL, deleted_at = now() \
                          WHERE id = $1",
                    )
                    .bind(answer)
                    .execute(&p.su)
                    .await
                    .expect("take the answer down");
                }
                "a tool's lines, a card and a system line" => {
                    for kind in ["tool_call", "tool_result", "approval_request", "system"] {
                        seed_line(&p.su, w.ws, w.channel, w.agent, kind, Some(w.run), None).await;
                    }
                }
                "the answer of another run" => {
                    let before = seed_message(&p.su, w.ws, w.channel, w.alice).await;
                    let other =
                        seed_run(&p.su, w.ws, w.channel, w.agent, Some(before), "succeeded").await;
                    seed_line(&p.su, w.ws, w.channel, w.agent, "text", Some(other), None).await;
                }
                "a line of the person under the run" => {
                    seed_line(&p.su, w.ws, w.channel, w.alice, "text", Some(w.run), None).await;
                }
                _ => {}
            }
            let out = step(&pool, w, w.run, "succeeded", "terminal").await;
            assert!(
                out.eye_removed && out.check_added && !out.rolled_back,
                "{at}: {out:?}"
            );
            let again = step(&pool, w, w.run, "succeeded", "terminal").await;
            assert_eq!(again, StatusReactionOutcome::default(), "{at}: replayed");
            assert_eq!(marks(&p.su, w).await, (0, 1), "{at}");
            assert_eq!(frames(&p.su, w.ws).await, 3, "{at}");
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn every_other_room_keeps_the_check_beside_the_answer() {
    let p = pools().await;
    for (role, pool) in writers(&p).await {
        for room in [
            Room::ThreePeople,
            Room::ThreePeopleWhoLetItIn,
            Room::Channel,
            Room::ChannelThread,
        ] {
            let at = format!("{role} {room:?}");
            let (w, root) = world_in(&p.su, room).await;
            assert!(
                step(&pool, w, w.run, "running", "take").await.eye_added,
                "{at}"
            );
            seed_answer(&p.su, w, root).await;
            let out = step(&pool, w, w.run, "succeeded", "terminal").await;
            assert!(
                out.eye_removed && out.check_added && !out.rolled_back,
                "{at}: {out:?}"
            );
            assert_eq!(marks(&p.su, w).await, (0, 1), "{at}");
        }
    }
}

/// L6 stands in a 1:1 too: whatever the run had written, a failure and a stop leave no mark.
#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn a_one_to_one_end_that_is_not_a_success_is_as_before() {
    let p = pools().await;
    for end in ["failed", "cancelled", "timed_out"] {
        for answered in [false, true] {
            let at = format!("{end}, answered={answered}");
            let (w, _) = world_in(&p.su, Room::OneToOne).await;
            assert!(
                step(&p.app, w, w.run, "running", "take").await.eye_added,
                "{at}"
            );
            if answered {
                seed_answer(&p.su, w, None).await;
            }
            let out = step(&p.app, w, w.run, end, "terminal").await;
            assert!(
                out.eye_removed && !out.check_added && !out.rolled_back,
                "{at}: {out:?}"
            );
            assert_eq!(marks(&p.su, w).await, (0, 0), "{at}");
            assert_eq!(frames(&p.su, w.ws).await, 2, "{at}");
        }
    }
}

/// L5: a check is a fact of the past. A later run of the same message that does leave an answer adds
/// none and takes none off.
#[tokio::test]
#[ignore = "needs DATABASE_URL"]
async fn a_check_that_is_already_there_is_left_alone() {
    let p = pools().await;
    let (w, _) = world_in(&p.su, Room::OneToOne).await;
    step(&p.app, w, w.run, "running", "take").await;
    assert!(
        step(&p.app, w, w.run, "succeeded", "terminal")
            .await
            .check_added
    );
    let again = seed_run(&p.su, w.ws, w.channel, w.agent, Some(w.trigger), "queued").await;
    assert!(step(&p.app, w, again, "running", "take").await.eye_added);
    seed_line(&p.su, w.ws, w.channel, w.agent, "text", Some(again), None).await;
    let out = step(&p.app, w, again, "succeeded", "terminal").await;
    assert!(out.eye_removed && !out.check_added, "{out:?}");
    assert_eq!(marks(&p.su, w).await, (0, 1));
}
