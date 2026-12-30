//! ADR-0204 LA-T9..T14. Same delivery code as the notifier, stopping at
//! the signed relay boundary. No test clock sleeps, real separate DB roles.
//! The database writes the times here and the app's clock reads most of them. The two are not one clock, so what is due is
//! due by a second.
use super::*;
use momo_notifier::live_activity::ActivityDrain;
use momo_push::{
    live_activity_delivery::{delivery_workspaces, ActivityOutcome, ActivitySender},
    live_activity_dispatch::LiveActivityTarget,
    DEFAULT_IOS_BUNDLE_ID,
};
use std::collections::VecDeque;

#[derive(Default)]
struct Recorder {
    calls: Mutex<Vec<Value>>,
    replies: Mutex<VecDeque<ActivityOutcome>>,
}

#[async_trait::async_trait]
impl ActivitySender for Recorder {
    async fn send(&self, target: LiveActivityTarget) -> ActivityOutcome {
        let bytes = target
            .into_body(
                "srv",
                "sandbox",
                DEFAULT_IOS_BUNDLE_ID,
                chrono::Utc::now().timestamp(),
            )
            .unwrap();
        let mut body: Value = serde_json::from_slice(&bytes).unwrap();
        body.as_object_mut().unwrap().remove("apns_token");
        self.calls.lock().unwrap().push(body);
        self.replies
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(ActivityOutcome::Delivered)
    }
}

struct Fixture {
    su: PgPool,
    app: PgPool,
    reader: PgPool,
    ws: Uuid,
    member: Uuid,
    run: Uuid,
    registration: Uuid,
    session: Uuid,
    recorder: Arc<Recorder>,
    drain: ActivityDrain,
}

impl Fixture {
    async fn seed() -> Self {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_test_support::momo_app_pool().await;
        let reader = momo_notifier_pool().await;
        let room = seed_approval_room(&su).await;
        let ws = room.workspace_id;
        let run = room.run_id;
        let member = room.id(Who::Admin);
        let device = seed_device_for(&su, ws, member).await;
        let registration = Uuid::new_v4();
        let session = Uuid::new_v4();
        approval_card(
            &su,
            &room,
            "workspace_action",
            &workspace_action("channel.create", json!({})),
        )
        .await;
        sqlx::query(
            "INSERT INTO audit_log (workspace_id,actor_member_id,action,target_type,target_id,run_id)
             VALUES ($1,$2,'agent.work.queued','agent_run',$3,$3)"
        ).bind(ws).bind(member).bind(run).execute(&su).await.unwrap();
        sqlx::query(
            "INSERT INTO token (workspace_id,kind,actor_member_id,token_hash,label,expires_at,session_id)
             VALUES ($1,'session',$2,sha256(uuid_send(gen_random_uuid())),'refresh',now()+interval '1 day',$3)"
        ).bind(ws).bind(member).bind(session).execute(&su).await.unwrap();
        sqlx::query(
            "INSERT INTO live_activity_registration
            (id,workspace_id,device_id,member_id,session_id,run_id,channel_id,activity_id,
             activity_push_token,token_hash,token_suffix,apns_env,apns_topic,expires_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,'local',$8,sha256(convert_to($8,'UTF8')),right($8,8),
                    'sandbox','app.momo.ios.push-type.liveactivity',now()+interval '8 hours')",
        )
        .bind(registration)
        .bind(ws)
        .bind(device)
        .bind(member)
        .bind(session)
        .bind(run)
        .bind(room.channel_id)
        .bind(Uuid::new_v4().simple().to_string().repeat(2))
        .execute(&su)
        .await
        .unwrap();
        let recorder = Arc::new(Recorder::default());
        let drain = ActivityDrain::new(reader.clone(), app.clone(), Some(recorder.clone()), 1, 3);
        Self {
            su,
            app,
            reader,
            ws,
            member,
            run,
            registration,
            session,
            recorder,
            drain,
        }
    }

    async fn check(&self) {
        self.drain.reconcile(self.ws).await.unwrap();
    }

    async fn state(&self, label: &str) {
        sqlx::query(
            "UPDATE agent_run SET status=$2::run_status, updated_at=now(),
             finished_at=CASE WHEN $2::run_status='succeeded' THEN now() END WHERE id=$1",
        )
        .bind(self.run)
        .bind(label)
        .execute(&self.su)
        .await
        .unwrap();
    }

    async fn change(&self, sql: &str) {
        assert_eq!(
            sqlx::query(sql)
                .bind(self.registration)
                .execute(&self.su)
                .await
                .unwrap()
                .rows_affected(),
            1
        );
    }

    fn calls(&self) -> Vec<Value> {
        self.recorder.calls.lock().unwrap().clone()
    }

    fn reply(&self, outcome: ActivityOutcome) {
        self.recorder.replies.lock().unwrap().push_back(outcome);
    }

    async fn closed(&self, reason: &str) {
        let actual: Option<String> = sqlx::query_scalar(
            "SELECT end_reason FROM live_activity_registration WHERE id=$1 AND ended_at IS NOT NULL
              AND activity_push_token IS NULL AND token_hash IS NULL AND pending_end_token IS NULL",
        )
        .bind(self.registration)
        .fetch_one(&self.su)
        .await
        .unwrap();
        assert_eq!(actual.as_deref(), Some(reason));
    }
}

fn assert_empty_end(body: &Value) {
    assert_eq!(body["event"], "end");
    assert_eq!(body["priority"], 10);
    assert_eq!(body["dismissal_date"], body["timestamp"]);
    assert_eq!(
        body["content_state"],
        json!({"status":"ended","selected_at":0,"last_confirmed_at":0})
    );
}

#[tokio::test]
#[ignore = "isolated PG18 with LA-E3"]
async fn live_activity_committed_approval_resume_and_single_end() {
    let _guard = drain_test_lock().await;
    let f = Fixture::seed().await;
    f.check().await;
    f.state("running").await;
    f.check().await;
    assert_eq!(f.calls().len(), 1);
    f.change("UPDATE live_activity_registration SET last_dispatched_at=now()-interval '31 seconds' WHERE id=$1").await;
    f.check().await;
    f.state("succeeded").await;
    let (a, b) = tokio::join!(f.drain.reconcile(f.ws), f.drain.reconcile(f.ws));
    a.unwrap();
    b.unwrap();
    f.check().await;
    let calls = f.calls();
    assert_eq!(calls.len(), 3);
    for (i, (status, priority, event)) in [
        ("awaiting_approval", 10, "update"),
        ("running", 5, "update"),
        ("succeeded", 10, "end"),
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(calls[i]["content_state"]["status"], status);
        assert_eq!(calls[i]["priority"], priority);
        assert_eq!(calls[i]["event"], event);
        assert_eq!(calls[i]["content_state"].as_object().unwrap().len(), 3);
        if i < 2 {
            assert_eq!(
                calls[i]["stale_date"],
                calls[i]["content_state"]["last_confirmed_at"]
                    .as_i64()
                    .unwrap()
                    + 300
            );
        }
    }
    assert!(calls[2]["timestamp"].as_i64().unwrap() > calls[1]["timestamp"].as_i64().unwrap());
    let finished: i64 = sqlx::query_scalar(
        "SELECT floor(extract(epoch FROM finished_at))::bigint FROM agent_run WHERE id=$1",
    )
    .bind(f.run)
    .fetch_one(&f.su)
    .await
    .unwrap();
    assert_eq!(calls[2]["dismissal_date"], finished + 300);
    f.closed("run_finished").await;
}

#[tokio::test]
#[ignore = "isolated PG18 with LA-E3"]
async fn live_activity_rechecks_decision_and_visibility_before_a_retry() {
    let _guard = drain_test_lock().await;
    let f = Fixture::seed().await;
    f.reply(ActivityOutcome::Transient);
    f.check().await;
    assert_eq!(f.calls()[0]["content_state"]["status"], "awaiting_approval");
    sqlx::query(
        "UPDATE workspace_membership SET role='member' WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(f.ws)
    .bind(f.member)
    .execute(&f.su)
    .await
    .unwrap();
    f.check().await;
    assert_eq!(f.calls()[1]["content_state"]["status"], "running");
    sqlx::query("UPDATE membership SET left_at=now() WHERE workspace_id=$1 AND member_id=$2")
        .bind(f.ws)
        .bind(f.member)
        .execute(&f.su)
        .await
        .unwrap();
    f.reply(ActivityOutcome::Transient);
    f.check().await;
    f.check().await;
    let calls = f.calls();
    assert_eq!(calls.len(), 3);
    assert_empty_end(&calls[2]);
    f.closed("permission_revoked").await;
}

#[tokio::test]
#[ignore = "isolated PG18 with LA-E3"]
async fn live_activity_logout_beats_a_queued_update_and_clears_one_shot_target() {
    let _guard = drain_test_lock().await;
    let f = Fixture::seed().await;
    f.reply(ActivityOutcome::Transient);
    f.check().await;
    let mut tx = f.su.begin().await.unwrap();
    sqlx::query("UPDATE token SET revoked_at=now() WHERE session_id=$1")
        .bind(f.session)
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        momo_push::end_session_live_activities_in_tx(&mut tx, f.ws, f.member, f.session)
            .await
            .unwrap(),
        1
    );
    let (commit, drain) = tokio::join!(tx.commit(), f.drain.reconcile(f.ws));
    commit.unwrap();
    drain.unwrap();
    f.check().await;
    let calls = f.calls();
    assert_eq!(calls.len(), 2);
    assert_empty_end(&calls[1]);
    f.closed("session_ended").await;
}

#[tokio::test]
#[ignore = "isolated PG18 with LA-E3"]
async fn live_activity_invalid_unsupported_and_expired_never_restart() {
    let _guard = drain_test_lock().await;
    for outcome in [
        ActivityOutcome::InvalidActivityToken,
        ActivityOutcome::RelayUnsupported,
        ActivityOutcome::Refused,
    ] {
        let f = Fixture::seed().await;
        f.reply(outcome);
        f.check().await;
        f.check().await;
        assert_eq!(f.calls().len(), 1);
        if outcome == ActivityOutcome::InvalidActivityToken {
            f.closed("apns_invalidated").await;
        } else {
            let active: bool = sqlx::query_scalar(
                "SELECT ended_at IS NULL AND activity_push_token IS NOT NULL FROM live_activity_registration WHERE id=$1")
                .bind(f.registration).fetch_one(&f.su).await.unwrap();
            assert!(active);
            if outcome == ActivityOutcome::RelayUnsupported {
                sqlx::query("UPDATE live_activity_registration SET activity_push_token=$2,
                              token_suffix=right($2,8),token_hash=sha256(convert_to($2,'UTF8')) WHERE id=$1")
                    .bind(f.registration).bind(Uuid::new_v4().simple().to_string().repeat(2))
                    .execute(&f.su).await.unwrap();
                f.state("running").await;
                f.check().await;
                assert_eq!(f.calls().len(), 1);
            }
        }
    }
    let f = Fixture::seed().await;
    f.change("UPDATE live_activity_registration SET selected_at=now()-interval '8 hours 1 second',expires_at=now()-interval '1 second' WHERE id=$1").await;
    f.check().await;
    f.check().await;
    assert_eq!(f.calls().len(), 1);
    assert_empty_end(&f.calls()[0]);
    f.closed("ttl_expired").await;
}

#[tokio::test]
#[ignore = "isolated PG18 with LA-E3"]
async fn live_activity_two_pools_and_seven_day_cleanup() {
    let _guard = drain_test_lock().await;
    let f = Fixture::seed().await;
    let spaces = delivery_workspaces(&mut f.reader.acquire().await.unwrap(), None, i64::MAX, true)
        .await
        .unwrap();
    assert!(spaces.contains(&f.ws));
    for sql in [
        "SELECT activity_push_token FROM live_activity_registration",
        "SELECT pending_end_token FROM live_activity_registration",
        "UPDATE live_activity_registration SET delivery_stopped=true WHERE false",
        "DELETE FROM live_activity_registration WHERE false",
    ] {
        let err = sqlx::query(sql).execute(&f.reader).await.unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().code().as_deref(),
            Some("42501")
        );
    }
    let unsafe_drain = ActivityDrain::new(
        f.reader.clone(),
        f.reader.clone(),
        Some(f.recorder.clone()),
        1,
        3,
    );
    assert!(unsafe_drain.sweep(true).await.is_err());
    let id = f.registration;
    let sender = f.recorder.clone();
    let ws = f.ws;
    let cross = with_tenant_tx(&f.app, Uuid::new_v4(), move |conn| {
        Box::pin(async move {
            momo_push::live_activity_delivery::deliver_in_tx(conn, ws, id, Some(sender.as_ref()), 3)
                .await
        })
    })
    .await
    .unwrap();
    assert_eq!(cross, None);
    assert!(f.calls().is_empty());
    f.state("succeeded").await;
    f.check().await;
    assert_eq!(f.calls()[0]["event"], "end");
    f.closed("run_finished").await;
    f.change("UPDATE live_activity_registration SET ended_at=now()-interval '7 days 1 second' WHERE id=$1")
        .await;
    f.drain.reconcile(Uuid::new_v4()).await.unwrap();
    f.closed("run_finished").await;
    f.check().await;
    let left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM live_activity_registration WHERE id=$1")
            .bind(id)
            .fetch_one(&f.su)
            .await
            .unwrap();
    assert_eq!(left, 0);

    let old = Fixture::seed().await;
    old.change(
        "UPDATE live_activity_registration SET ended_at=now()-interval '5 minutes 1 second',
                end_reason='run_finished' WHERE id=$1",
    )
    .await;
    old.check().await;
    old.closed("run_finished").await;
    assert!(old.calls().is_empty());
}

#[tokio::test]
#[ignore = "isolated PG18 with LA-E3"]
async fn live_activity_stale_lease_is_not_a_failed_run() {
    let _guard = drain_test_lock().await;
    let f = Fixture::seed().await;
    f.state("running").await;
    sqlx::query("INSERT INTO outbox(workspace_id,kind,method,payload,partition_key,
                      lease_owner,lease_acquired_at,lease_expires_at)
                 SELECT workspace_id,'agent_job','gateway',jsonb_build_object('run_id',id),agent_member_id,
                      gen_random_uuid(),now()-interval '2 minutes',now()-interval '1 minute'
                   FROM agent_run WHERE id=$1").bind(f.run).execute(&f.su).await.unwrap();
    f.change("UPDATE live_activity_registration SET selected_at=now()-interval '8 minutes',expires_at=now()+interval '472 minutes',last_confirmed_at=now()-interval '6 minutes' WHERE id=$1").await;
    f.check().await;
    let calls = f.calls();
    assert_eq!(calls[0]["event"], "update");
    assert_eq!(calls[0]["content_state"]["status"], "delayed");
    assert_eq!(calls[0]["stale_date"], calls[0]["timestamp"]);
    assert!(
        calls[0]["content_state"]["last_confirmed_at"]
            .as_i64()
            .unwrap()
            <= calls[0]["timestamp"].as_i64().unwrap() - 360
    );
    f.state("succeeded").await;
    f.check().await;
    assert_eq!(f.calls()[1]["content_state"]["status"], "succeeded");
    f.closed("run_finished").await;
}

#[tokio::test]
#[ignore = "isolated PG18 with LA-E3"]
async fn live_activity_missing_wake_rechecks_only_committed_changes_and_new_cards() {
    let _guard = drain_test_lock().await;
    let f = Fixture::seed().await;
    let ws = f.ws;
    let pending = || {
        with_tenant_tx(&f.app, ws, move |conn| {
            Box::pin(momo_push::live_activity_delivery::candidates_in_tx(
                conn, ws, false, true, None, 10,
            ))
        })
    };
    assert_eq!(pending().await.unwrap(), [f.registration]);
    f.check().await;
    assert!(pending().await.unwrap().is_empty());
    let mut change = f.su.begin().await.unwrap();
    sqlx::query("INSERT INTO agent_run_event(workspace_id,run_id,kind) VALUES($1,$2,'resumed')")
        .bind(ws)
        .bind(f.run)
        .execute(&mut *change)
        .await
        .unwrap();
    assert!(pending().await.unwrap().is_empty());
    change.commit().await.unwrap();
    assert_eq!(pending().await.unwrap(), [f.registration]);
    f.check().await;
    assert!(pending().await.unwrap().is_empty());
    assert_eq!(f.calls().len(), 1);

    f.change("UPDATE live_activity_registration SET selected_at=now()-interval '5 minutes',expires_at=now()+interval '475 minutes',
              last_confirmed_at=now()-interval '4 minutes 1 second',last_dispatched_at=now()-interval '4 minutes 1 second',
              delivery_check_at=now() WHERE id=$1").await;
    f.check().await;
    let heartbeat = &f.calls()[1];
    assert_eq!(heartbeat["priority"], 5);
    assert_eq!(heartbeat["content_state"]["status"], "awaiting_approval");
    assert_eq!(
        heartbeat["stale_date"],
        heartbeat["content_state"]["last_confirmed_at"]
            .as_i64()
            .unwrap()
            + 300
    );

    sqlx::query(
        "UPDATE approval SET status='approved',decided_by=$2,decided_at=now() WHERE run_id=$1",
    )
    .bind(f.run)
    .bind(f.member)
    .execute(&f.su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO approval (workspace_id,run_id,channel_id,requested_by,action_type,payload,status,expires_at)
                 SELECT workspace_id,run_id,channel_id,requested_by,action_type,payload,'pending',now()+interval '1 hour'
                 FROM approval WHERE run_id=$1").bind(f.run).execute(&f.su).await.unwrap();
    assert_eq!(pending().await.unwrap(), [f.registration]);
    f.reply(ActivityOutcome::Transient);
    f.check().await;
    assert_eq!(f.calls()[2]["priority"], 10);
    f.change(
        "UPDATE live_activity_registration SET retry_at=now()-interval '1 second' WHERE id=$1",
    )
    .await;
    f.check().await;
    assert_eq!(f.calls()[3]["priority"], 10);
}

#[tokio::test]
#[ignore = "isolated PG18 with LA-E3"]
async fn live_activity_replacement_discards_updates_and_expired_dismissals() {
    let _guard = drain_test_lock().await;
    for expired in [false, true] {
        let f = Fixture::seed().await;
        f.reply(ActivityOutcome::Transient);
        f.check().await;
        f.change(
            "UPDATE live_activity_registration SET ended_at=now(),end_reason='replaced',
                  activity_push_token=NULL,token_hash=NULL WHERE id=$1",
        )
        .await;
        let disabled = ActivityDrain::new(f.reader.clone(), f.app.clone(), None, 1, 3);
        disabled.reconcile(f.ws).await.unwrap();
        if expired {
            f.change("UPDATE live_activity_registration SET ended_at=now()-interval '5 minutes 1 second' WHERE id=$1").await;
        }
        f.check().await;
        f.check().await;
        let calls = f.calls();
        if expired {
            assert_eq!(calls.len(), 1)
        } else {
            assert_eq!(calls.len(), 2);
            assert_empty_end(&calls[1]);
        }
        f.closed("replaced").await;
    }
}

#[tokio::test]
#[ignore = "isolated PG18 with LA-E3"]
async fn live_activity_disabled_sweep_scrubs_overdue_terminal_without_sending() {
    let _guard = drain_test_lock().await;
    let f = Fixture::seed().await;
    f.state("succeeded").await;
    f.reply(ActivityOutcome::Transient);
    f.check().await;
    let disabled = ActivityDrain::new(f.reader.clone(), f.app.clone(), None, 1, 3);
    disabled.reconcile(f.ws).await.unwrap();
    f.change(
        "UPDATE live_activity_registration SET selected_at=now()-interval '6 minutes',
              expires_at=now()+interval '474 minutes' WHERE id=$1 AND ended_at IS NULL",
    )
    .await;
    sqlx::query("UPDATE agent_run SET finished_at=now()-interval '5 minutes 1 second' WHERE id=$1")
        .bind(f.run)
        .execute(&f.su)
        .await
        .unwrap();
    disabled.reconcile(f.ws).await.unwrap();
    f.closed("run_finished").await;
    f.check().await;
    assert_eq!(f.calls().len(), 1);
}
