//! #7175 — the receive path's signal → run order (ADR-0235 D4 · S8): gate → lock → ceilings →
//! remaining checks → run.
//!
//! Needs an isolated pgvector/pg18 superuser `DATABASE_URL` (`--ignored --test-threads=1`). The
//! decision runs as `momo_app` with `SET LOCAL app.workspace_id`; rows are seeded as the superuser.
//!
//! | test | goes red when |
//! |---|---|
//! | `concurrent_signals_to_one_address_stop_at_the_hourly_ceiling` | the address lock goes (the second signal, for the address's next agent, stops waiting and makes a 7th run) |
//! | `two_addresses_sharing_an_agent_stop_at_the_agent_ceiling` | the agent lock goes (a 61st agent run) |
//! | `a_closed_check_makes_no_run_under_every_ceiling` | any gate · channel · agent · remaining check stops closing the run |

use std::time::Duration;

use momo_db::sqlx;
use momo_db::PgPool;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool_with_max, test_lock,
};
use momo_webhook::{
    decide_signal_job_in_tx, AddressGateState, AutomationStage, IngressStatus, PostOnlyReason,
    RemainingChecks, SignalAddress, SignalCheck, SignalDispatch, SignalLimitHit,
};
use uuid::Uuid;

const ALL_OPEN: RemainingChecks = RemainingChecks {
    assignee_person_valid: true,
    execution_site_confirmed: true,
    switches_on: true,
    group_idle: true,
};

struct Space {
    ws: Uuid,
    author: Uuid,
    channel: Uuid,
    agent: Uuid,
    addresses: Vec<Uuid>,
}

/// One workspace, one channel, one agent that is a channel member, `addresses` inbound addresses.
async fn seed(su: &PgPool, tag: &str, addresses: usize) -> Space {
    let [ws, author, channel, audit, install, agent] = [(); 6].map(|_| Uuid::new_v4());
    let addresses: Vec<Uuid> = (0..addresses).map(|_| Uuid::new_v4()).collect();
    let short = &ws.simple().to_string()[..10];
    let mut sql = format!(
        "INSERT INTO workspace (id, slug, name) VALUES ('{ws}', '{tag}-{short}', '{tag}');
         INSERT INTO member (id, workspace_id, kind, display_name, handle)
           VALUES ('{author}', '{ws}', 'human', 'author', 'author-{short}'),
                  ('{agent}', '{ws}', 'agent', 'agent', 'agent-{short}');
         INSERT INTO agent (member_id, workspace_id, model, base_url)
           VALUES ('{agent}', '{ws}', 'test-model', 'http://127.0.0.1:9/v1');
         INSERT INTO channel (id, workspace_id, kind, name, created_by)
           VALUES ('{channel}', '{ws}', 'public', 'signals-{short}', '{author}');
         INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ('{channel}', '{ws}', 0);
         INSERT INTO membership (workspace_id, channel_id, member_id)
           VALUES ('{ws}', '{channel}', '{agent}');
         INSERT INTO audit_log (id, workspace_id, actor_member_id, action)
           VALUES ('{audit}', '{ws}', '{author}', 'webhook.issued');
         INSERT INTO workspace_plugin_install (id, workspace_id, plugin_id, installed_by, installed_audit_id)
           VALUES ('{install}', '{ws}', 'external_webhook', '{author}', '{audit}');"
    );
    for (i, address) in addresses.iter().enumerate() {
        sql.push_str(&format!(
            "INSERT INTO webhook_installation (id, workspace_id, channel_id, plugin_install_id,
               author_member_id, mode, label, created_by, created_audit_id)
             VALUES ('{address}', '{ws}', '{channel}', '{install}', '{author}', 'raw_json',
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
        agent,
        addresses,
    }
}

/// A committed signal message that `address` posted; returns its id.
async fn signal_message(su: &PgPool, s: &Space, address: Uuid) -> Uuid {
    let (ws, channel, author, message) = (s.ws, s.channel, s.author, Uuid::new_v4());
    sqlx::raw_sql(&format!(
        "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = '{channel}';
         INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, body, props)
           SELECT '{message}', '{ws}', '{channel}', last_seq, 0, '{author}', 'signal', '{{}}'
             FROM channel_seq WHERE channel_id = '{channel}';
         INSERT INTO webhook_receipt (workspace_id, installation_id, mode, body_sha256,
           dedupe_window_start, client_msg_id, message_id, message_seq)
         SELECT '{ws}', '{address}', 'raw_json',
                'sha256:' || encode(sha256(convert_to('{message}', 'UTF8')), 'hex'),
                now(), '{message}', id, seq FROM message WHERE id = '{message}';"
    ))
    .execute(su)
    .await
    .expect("seed a signal message");
    message
}

/// `count` committed signal runs from `address`, made `ago` before the database clock.
async fn past_runs(su: &PgPool, s: &Space, address: Uuid, ago: &str, count: usize) {
    for _ in 0..count {
        let message = signal_message(su, s, address).await;
        sqlx::raw_sql(&format!(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id,
               idempotency_key, created_at)
             VALUES ('{ws}', '{agent}', '{channel}', '{message}', 'past-{message}',
               now() - interval '{ago}');",
            ws = s.ws,
            agent = s.agent,
            channel = s.channel,
        ))
        .execute(su)
        .await
        .expect("seed a past signal run");
    }
}

/// A second agent, also a member of the channel.
async fn another_agent(su: &PgPool, s: &Space) -> Uuid {
    let (ws, channel, agent) = (s.ws, s.channel, Uuid::new_v4());
    let short = &agent.simple().to_string()[..10];
    sqlx::raw_sql(&format!(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle)
           VALUES ('{agent}', '{ws}', 'agent', 'next', 'next-{short}');
         INSERT INTO agent (member_id, workspace_id, model, base_url)
           VALUES ('{agent}', '{ws}', 'test-model', 'http://127.0.0.1:9/v1');
         INSERT INTO membership (workspace_id, channel_id, member_id)
           VALUES ('{ws}', '{channel}', '{agent}');"
    ))
    .execute(su)
    .await
    .expect("seed another agent");
    agent
}

fn open(agent: Uuid) -> AddressGateState {
    AddressGateState {
        ingress_status: IngressStatus::Active,
        automation_paused: false,
        assigned_agent_id: Some(agent),
        automation_stage: AutomationStage::OpenWork,
    }
}

fn at(s: &Space, address: Uuid) -> SignalAddress {
    SignalAddress {
        workspace_id: s.ws,
        address_id: address,
        channel_id: s.channel,
    }
}

async fn begin(app: &PgPool, ws: Uuid) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = app.begin().await.expect("begin");
    sqlx::raw_sql(&format!("SET LOCAL app.workspace_id = '{ws}'"))
        .execute(&mut *tx)
        .await
        .expect("SET LOCAL app.workspace_id");
    tx
}

/// One receive transaction: decide, and on `CreateRun` make the run bound to the signal message
/// (what the route does), then commit.
async fn receive(
    app: PgPool,
    at: SignalAddress,
    agent: Uuid,
    message: Uuid,
) -> (sqlx::Transaction<'static, sqlx::Postgres>, SignalDispatch) {
    let mut tx = begin(&app, at.workspace_id).await;
    let dispatch = decide_signal_job_in_tx(&mut tx, at, &open(agent), ALL_OPEN)
        .await
        .expect("decide");
    if let SignalDispatch::CreateRun { .. } = dispatch {
        sqlx::query(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id,
               idempotency_key) VALUES ($1, $2, $3, $4, 'signal-' || $4::text)",
        )
        .bind(at.workspace_id)
        .bind(agent)
        .bind(at.channel_id)
        .bind(message)
        .execute(&mut *tx)
        .await
        .expect("make the signal run");
    }
    (tx, dispatch)
}

async fn signal_runs(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM agent_run ar JOIN webhook_receipt wr
            ON wr.workspace_id = ar.workspace_id AND wr.message_id = ar.trigger_message_id
          WHERE ar.workspace_id = $1",
    )
    .bind(ws)
    .fetch_one(su)
    .await
    .expect("count signal runs")
}

/// Waits until some advisory lock request is not granted, i.e. a receive transaction is waiting.
async fn someone_waits(su: &PgPool) -> bool {
    for _ in 0..50 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
        )
        .fetch_one(su)
        .await
        .expect("read pg_locks");
        if waiting > 0 {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

/// Two receive transactions on one address, interleaved by hand: the first holds the lock with
/// its 6th run uncommitted; the second must wait, then count 6 and hold its job.
async fn race(
    su: &PgPool,
    app: &PgPool,
    s: &Space,
    (first, first_agent): (Uuid, Uuid),
    (second, second_agent): (Uuid, Uuid),
) -> SignalDispatch {
    let (m1, m2) = (
        signal_message(su, s, first).await,
        signal_message(su, s, second).await,
    );
    let (tx1, d1) = receive(app.clone(), at(s, first), first_agent, m1).await;
    assert!(
        matches!(d1, SignalDispatch::CreateRun { .. }),
        "first: {d1:?}"
    );
    let other = receive(app.clone(), at(s, second), second_agent, m2);
    tokio::pin!(other);
    // Drive the second receive until it blocks: it must not finish while the first holds the lock.
    let waited = tokio::select! {
        (_, early) = &mut other => panic!("the second receive did not wait: {early:?}"),
        waited = someone_waits(su) => waited,
    };
    assert!(waited, "the second receive waits for the first");
    tx1.commit().await.expect("commit the first");
    let (tx2, d2) = tokio::time::timeout(Duration::from_secs(10), other)
        .await
        .expect("the second receive finishes");
    tx2.commit().await.expect("commit the second");
    d2
}

async fn setup() -> (PgPool, PgPool) {
    ensure_schema_and_roles();
    (
        superuser_pool_with_max(2).await,
        momo_app_pool_with_max(3).await,
    )
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn concurrent_signals_to_one_address_stop_at_the_hourly_ceiling() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let s = seed(&su, "sig-race-addr", 1).await;
    let address = s.addresses[0];
    past_runs(&su, &s, address, "5 minutes", 5).await;
    // The address is reassigned between the two deliveries: only the address lock is shared.
    let next = another_agent(&su, &s).await;
    let second = race(&su, &app, &s, (address, s.agent), (address, next)).await;
    assert_eq!(
        second,
        SignalDispatch::HoldJob(SignalLimitHit::AddressHourly)
    );
    assert_eq!(
        signal_runs(&su, s.ws).await,
        6,
        "5 + the first signal, never 7"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn concurrent_signals_to_a_lowered_address_stop_at_the_lowered_hourly_limit() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let s = seed(&su, "sig-race-low", 2).await;
    let [lowered, sibling] = [s.addresses[0], s.addresses[1]];
    sqlx::query("UPDATE webhook_installation SET max_runs_per_hour = 2 WHERE id = $1")
        .bind(lowered)
        .execute(&su)
        .await
        .expect("lower hourly limit to 2");
    past_runs(&su, &s, lowered, "5 minutes", 1).await;
    let second = race(&su, &app, &s, (lowered, s.agent), (lowered, s.agent)).await;
    assert_eq!(
        second,
        SignalDispatch::HoldJob(SignalLimitHit::AddressHourly)
    );
    assert_eq!(
        signal_runs(&su, s.ws).await,
        2,
        "1 past + 2nd signal, never 3rd under lowered limit 2"
    );
    // Sibling address stays at server default 6 and still dispatches its 3rd run.
    past_runs(&su, &s, sibling, "5 minutes", 2).await;
    let mut tx = begin(&app, s.ws).await;
    let sib_dispatch = decide_signal_job_in_tx(&mut tx, at(&s, sibling), &open(s.agent), ALL_OPEN)
        .await
        .expect("sibling decide");
    tx.rollback().await.expect("rollback");
    assert!(matches!(sib_dispatch, SignalDispatch::CreateRun { .. }));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn two_addresses_sharing_an_agent_stop_at_the_agent_ceiling() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let s = seed(&su, "sig-race-agent", 3).await;
    let [a1, a2, a3] = [s.addresses[0], s.addresses[1], s.addresses[2]];
    // 29 + 29 + 1 = 59 agent runs today, none in the last hour, every address under 30.
    past_runs(&su, &s, a1, "2 hours", 29).await;
    past_runs(&su, &s, a2, "2 hours", 29).await;
    past_runs(&su, &s, a3, "2 hours", 1).await;
    let second = race(&su, &app, &s, (a2, s.agent), (a3, s.agent)).await;
    assert_eq!(second, SignalDispatch::HoldJob(SignalLimitHit::AgentDaily));
    assert_eq!(
        signal_runs(&su, s.ws).await,
        60,
        "59 + the first signal, never 61"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_closed_check_makes_no_run_under_every_ceiling() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let s = seed(&su, "sig-closed", 1).await;
    let (address, agent) = (s.addresses[0], s.agent);
    let decide = |state: AddressGateState, remaining: RemainingChecks| {
        let app = app.clone();
        let at = at(&s, address);
        async move {
            let mut tx = begin(&app, at.workspace_id).await;
            let d = decide_signal_job_in_tx(&mut tx, at, &state, remaining)
                .await
                .expect("decide");
            tx.rollback().await.expect("rollback");
            d
        }
    };
    // Positive control: 0 runs used, every check open → exactly the run.
    assert_eq!(
        decide(open(agent), ALL_OPEN).await,
        SignalDispatch::CreateRun {
            agent_member_id: agent,
            max_steps: 50
        }
    );

    // The receive gate, under every ceiling.
    let mut paused = open(agent);
    paused.automation_paused = true;
    let mut notify = open(agent);
    notify.automation_stage = AutomationStage::NotifyOnly;
    let mut unassigned = open(agent);
    unassigned.assigned_agent_id = None;
    let mut stopped = open(agent);
    stopped.ingress_status = IngressStatus::Paused;
    for (state, want) in [
        (
            paused,
            SignalDispatch::PostOnly(PostOnlyReason::AutomationPaused),
        ),
        (notify, SignalDispatch::PostOnly(PostOnlyReason::NotifyOnly)),
        (
            unassigned,
            SignalDispatch::PostOnly(PostOnlyReason::NoAssignedAgent),
        ),
        (stopped, SignalDispatch::Reject),
    ] {
        assert_eq!(decide(state, ALL_OPEN).await, want, "{state:?}");
    }

    // Each remaining check, alone.
    for (i, check) in [
        SignalCheck::AssigneePerson,
        SignalCheck::ExecutionSite,
        SignalCheck::Switches,
        SignalCheck::GroupRunning,
    ]
    .into_iter()
    .enumerate()
    {
        let mut one = [true; 4];
        one[i] = false;
        let remaining = RemainingChecks {
            assignee_person_valid: one[0],
            execution_site_confirmed: one[1],
            switches_on: one[2],
            group_idle: one[3],
        };
        assert_eq!(
            decide(open(agent), remaining).await,
            SignalDispatch::Blocked(check)
        );
    }

    // The agent and the channel, read in the receive transaction.
    for (close, reopen, want) in [
        (
            "UPDATE membership SET left_at = now() WHERE member_id = $1",
            "UPDATE membership SET left_at = NULL WHERE member_id = $1",
            SignalCheck::AgentNotInChannel,
        ),
        (
            "UPDATE member SET status = 'suspended' WHERE id = $1",
            "UPDATE member SET status = 'active' WHERE id = $1",
            SignalCheck::AgentNotInChannel,
        ),
    ] {
        sqlx::query(close)
            .bind(agent)
            .execute(&su)
            .await
            .expect("close");
        assert_eq!(
            decide(open(agent), ALL_OPEN).await,
            SignalDispatch::Blocked(want),
            "{close}"
        );
        sqlx::query(reopen)
            .bind(agent)
            .execute(&su)
            .await
            .expect("reopen");
    }
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(s.channel)
        .execute(&su)
        .await
        .expect("archive");
    assert_eq!(
        decide(open(agent), ALL_OPEN).await,
        SignalDispatch::Blocked(SignalCheck::ChannelClosed)
    );
    assert_eq!(signal_runs(&su, s.ws).await, 0);
}
