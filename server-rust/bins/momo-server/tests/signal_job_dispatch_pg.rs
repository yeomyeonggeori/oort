//! #7742 (ADR-0235 D4 · D5 · 불변식 8 · S4 · S5 · ADR-0162 증보 10): signal → agent_job
//! dispatch, inbox/doorbell, lease 0/1/2/3 expiry, per-address grouping, loop breakers, and
//! closed-address invariants against an isolated PostgreSQL 18 DB (`--ignored --test-threads=1`).

mod common;

use momo_agent::{evaluate_a2a_spawn, load_a2a_gate_snapshot_in_tx, A2aBlock, A2aLimits};
use momo_db::sqlx::{self, Row};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, MessageType, NewMessage};
use momo_outbox::{
    claim_agent_job_batch, claim_hosted_gateway_jobs_in_tx, list_claimable_hosted_jobs_in_tx,
    release_gateway_lease_in_tx, renew_hosted_gateway_lease_in_tx, GatewayLeaseBinding,
    SignalLeaseSweep,
};
use momo_server::routes::agent_gateway::reclaim_expired_signal_jobs_and_runs_in_tx;
use momo_server::routes::webhook_ingress::{
    signal_run_in_tx, SignalDispatchRuntime, SignalMessageContext,
};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, momo_worker_pool_with_max,
    superuser_pool_with_max, test_lock,
};
use momo_webhook::{
    claim_doorbell_batch, compute_signal_group_key, decide_doorbell_action,
    is_self_outbound_reentry, outbound_delivery_exists_in_tx, register_doorbell_in_tx,
    AddressGateState, AutomationStage, CoalesceAction, DoorbellDecisionInput, IngressStatus,
    OutboundReentryHeaders, PostOnlyReason, RemainingChecks, SignalAddress, SignalCheck,
    SignalDispatch, SignalGroupInput, DOORBELL_BODY,
};
use serde_json::json;
use uuid::Uuid;

const ALL_OPEN: RemainingChecks = RemainingChecks {
    assignee_person_valid: true,
    execution_site_confirmed: true,
    switches_on: true,
    group_idle: true,
};

struct Space {
    ws: Uuid,
    human: Uuid,
    service: Uuid,
    channel: Uuid,
    managed: Uuid,
    other: Uuid,
    hosted: Uuid,
    conn_id: Uuid,
    addr1: Uuid,
    addr2: Uuid,
}

async fn seed(su: &PgPool, tag: &str) -> Space {
    let [ws, human, service, channel, managed, other, hosted, conn_id, addr1, addr2, audit, plug] =
        [(); 12].map(|_| Uuid::new_v4());
    let s = &ws.simple().to_string()[..8];
    let bearer_val = format!("sig-bearer-{s}");
    let sql = format!(
        "INSERT INTO workspace (id, slug, name) VALUES ('{ws}', '{tag}-{s}', '{tag}');
         INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES
           ('{human}', '{ws}', 'human', 'owner', 'own-{s}'),
           ('{service}', '{ws}', 'agent', 'hook', 'hook-{s}'),
           ('{managed}', '{ws}', 'agent', 'srv-ag', 'srv-{s}'),
           ('{other}', '{ws}', 'agent', 'oth-ag', 'oth-{s}'),
           ('{hosted}', '{ws}', 'agent', 'ext-ag', 'ext-{s}');
         INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES
           ('{ws}', '{human}', 'owner'), ('{ws}', '{managed}', 'member'),
           ('{ws}', '{other}', 'member'), ('{ws}', '{hosted}', 'member');
         INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, max_concurrent_runs) VALUES
           ('{managed}', '{ws}', 'test-model', 'http://127.0.0.1:9/v1', '{human}', '{{}}', 4),
           ('{other}', '{ws}', 'test-model', 'http://127.0.0.1:9/v1', '{human}', '{{}}', 4),
           ('{hosted}', '{ws}', 'hosted-agent', 'https://hosted-agent.invalid/disabled', '{human}', '{{\"execution_mode\":\"hosted_dial_in\"}}', 4);
         INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) VALUES
           ('{managed}', '{ws}', '{human}', false),
           ('{other}', '{ws}', '{human}', false),
           ('{hosted}', '{ws}', '{human}', false);
         INSERT INTO channel (id, workspace_id, kind, name, created_by)
           VALUES ('{channel}', '{ws}', 'public', 'sig-{s}', '{human}');
         INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ('{channel}', '{ws}', 0);
         INSERT INTO membership (workspace_id, channel_id, member_id) VALUES
           ('{ws}', '{channel}', '{human}'), ('{ws}', '{channel}', '{service}'),
           ('{ws}', '{channel}', '{managed}'), ('{ws}', '{channel}', '{other}'),
           ('{ws}', '{channel}', '{hosted}');
         INSERT INTO hosted_agent_connection
           (id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at,
            detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by)
           VALUES ('{conn_id}', '{ws}', '{hosted}', 'detected', now(), now(), '{human}', '{human}', now(),
             ARRAY['{channel}']::uuid[],
             ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write','agent:jobs:read','agent:runs:callback']::text[],
             '{human}');
         INSERT INTO audit_log (id, workspace_id, actor_member_id, action)
           VALUES ('{audit}', '{ws}', '{human}', 'webhook.issued');
         INSERT INTO workspace_plugin_install (id, workspace_id, plugin_id, installed_by, installed_audit_id)
           VALUES ('{plug}', '{ws}', 'external_webhook', '{human}', '{audit}');
         INSERT INTO webhook_installation
           (id, workspace_id, channel_id, plugin_install_id, author_member_id, mode, label, created_by, created_audit_id) VALUES
           ('{addr1}', '{ws}', '{channel}', '{plug}', '{service}', 'raw_json', 'LABEL_MARKER_7742', '{human}', '{audit}'),
           ('{addr2}', '{ws}', '{channel}', '{plug}', '{service}', 'raw_json', 'OTHER_ADDR_7742', '{human}', '{audit}');"
    );
    sqlx::raw_sql(&sql).execute(su).await.expect("seed space");
    let tok_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
           credential_class, hosted_connection_id, audience, created_by) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), $4, 'sig-port', \
                 'hosted_active', $5, '/v1/mcp/agent-port', $6) RETURNING id",
    )
    .bind(ws)
    .bind(hosted)
    .bind(&bearer_val)
    .bind(vec![
        "agent:port:connect".to_string(),
        "agent:inbox:read".to_string(),
        "messages:read".to_string(),
        "messages:write".to_string(),
        "agent:jobs:read".to_string(),
        "agent:runs:callback".to_string(),
    ])
    .bind(conn_id)
    .bind(human)
    .fetch_one(su)
    .await
    .expect("seed hosted token");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status = 'active', active_token_id = $3, \
            proved_at = now(), proved_by = $4 WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(conn_id)
    .bind(tok_id)
    .bind(hosted)
    .execute(su)
    .await
    .expect("activate hosted conn");
    Space {
        ws,
        human,
        service,
        channel,
        managed,
        other,
        hosted,
        conn_id,
        addr1,
        addr2,
    }
}

fn open(agent: Uuid) -> AddressGateState {
    AddressGateState {
        ingress_status: IngressStatus::Active,
        automation_paused: false,
        assigned_agent_id: Some(agent),
        automation_stage: AutomationStage::OpenWork,
    }
}

fn runtime(hosted_enabled: bool) -> SignalDispatchRuntime {
    SignalDispatchRuntime {
        gateway_enabled: false,
        hosted_delivery_enabled: hosted_enabled,
        context_max_messages: 20,
        instance_id: Some("inst-7742".into()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn post_and_dispatch(
    app: &PgPool,
    ws: Uuid,
    addr: Uuid,
    channel: Uuid,
    author: Uuid,
    body: &str,
    group_key: &str,
    gate: AddressGateState,
    self_reentry: bool,
    rt: SignalDispatchRuntime,
) -> (Uuid, Uuid, SignalDispatch) {
    let signal_id = Uuid::new_v4();
    let body_owned = body.to_string();
    let gk = group_key.to_string();
    let (msg_id, dispatch) = with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            let sent = send_message_in_tx(
                conn,
                ws,
                NewMessage {
                    channel_id: channel,
                    author_member_id: author,
                    message_type: MessageType::Text,
                    body: Some(body_owned.clone()),
                    props: json!({"source": "external_webhook"}),
                    root_id: None,
                    reply_to_id: None,
                    client_msg_id: None,
                    run_id: None,
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;
            let dispatch = signal_run_in_tx(
                conn,
                SignalAddress {
                    workspace_id: ws,
                    address_id: addr,
                    channel_id: channel,
                },
                SignalMessageContext {
                    signal_id,
                    message_id: sent.message.id,
                    message_seq: sent.message.seq,
                    author_member_id: author,
                    body: &body_owned,
                    hlc_ts: sent.message.hlc_ts,
                    group_key: &gk,
                    self_reentry,
                },
                &gate,
                ALL_OPEN,
                &rt,
            )
            .await?;
            Ok((sent.message.id, dispatch))
        })
    })
    .await
    .expect("post_and_dispatch tx");
    (signal_id, msg_id, dispatch)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn signal_creates_run_job_inbox_doorbell_and_triages_on_claim() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(4).await;
    let worker = momo_worker_pool_with_max(2).await;
    let s = seed(&su, "sig-job").await;

    // Retire leftover worker jobs from other suites so claim_agent_job_batch sees ours.
    sqlx::query(
        "UPDATE outbox SET status = 'done' WHERE kind = 'agent_job' AND status = 'pending'",
    )
    .execute(&su)
    .await
    .unwrap();

    // 1. Same-server (managed) agent: run + publish job + signal_state in one tx; worker claims.
    let (sig_m, _, d_m) = post_and_dispatch(
        &app,
        s.ws,
        s.addr1,
        s.channel,
        s.service,
        "SUMMARY_MARKER_7742",
        "gk-managed",
        open(s.managed),
        false,
        runtime(true),
    )
    .await;
    assert!(
        matches!(d_m, SignalDispatch::CreateRun { agent_member_id, .. } if agent_member_id == s.managed)
    );
    let worker_claimed = claim_agent_job_batch(&worker, 10, 60).await.unwrap();
    let ours = worker_claimed
        .iter()
        .find(|j| j.workspace_id == s.ws && j.partition_key == Some(s.managed))
        .expect("worker immediately claims same-server signal job");
    let worker_payload: serde_json::Value = serde_json::from_str(&ours.payload).unwrap();
    assert_eq!(worker_payload["wake_reason"], json!("signal"));
    assert_eq!(worker_payload["signal"]["id"], json!(sig_m.to_string()));

    // 2. Hosted agent: register doorbell, dispatch signal, verify inbox kind + doorbell body 0 + triaging on claim.
    with_tenant_tx(&app, s.ws, move |conn| {
        Box::pin(async move {
            let res = register_doorbell_in_tx(
                conn,
                s.ws,
                s.conn_id,
                s.human,
                "https://hooks.example.test/ring",
                "ring-pass",
                "doorbell-master",
            )
            .await?;
            assert!(res.is_ok());
            Ok(())
        })
    })
    .await
    .unwrap();

    // Match DB webhook_installation.assigned_agent_id to the hosted assignee so
    // CLAIMABLE_JOB_PREDICATE's live-assignment check sees the active address.
    sqlx::query(
        "UPDATE webhook_installation SET assigned_agent_id = $3 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(s.ws)
    .bind(s.addr1)
    .bind(s.hosted)
    .execute(&su)
    .await
    .expect("assign hosted agent on addr1");

    let (sig_h, _, d_h) = post_and_dispatch(
        &app,
        s.ws,
        s.addr1,
        s.channel,
        s.service,
        "SUMMARY_MARKER_7742 RAW_BODY_MARKER_7742",
        "gk-hosted",
        open(s.hosted),
        false,
        runtime(true),
    )
    .await;
    assert!(
        matches!(d_h, SignalDispatch::CreateRun { agent_member_id, .. } if agent_member_id == s.hosted)
    );

    let inbox_kind: String = sqlx::query_scalar(
        "SELECT event_kind FROM hosted_agent_inbox_event WHERE workspace_id = $1 AND connection_id = $2 ORDER BY inbox_seq DESC LIMIT 1",
    )
    .bind(s.ws)
    .bind(s.conn_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(inbox_kind, "agent_job");

    // Doorbell fires with 0 content (AC 3).
    let mut su_conn = su.acquire().await.unwrap();
    let claims = claim_doorbell_batch(&mut su_conn, 1000, 60_000, 5_000, 30)
        .await
        .unwrap();
    let bell = claims
        .iter()
        .find(|c| c.connection_id == s.conn_id)
        .expect("doorbell claim for signal job");
    let action = decide_doorbell_action(DoorbellDecisionInput {
        has_any_new_event: bell.inbox_last_seq > bell.last_seen_inbox_seq,
        has_new_wake_event: bell.has_new_wake_event,
        has_new_job_event: bell.has_new_job,
        pending_trailing: bell.pending_trailing,
        manual_ring_pending: false,
        window_open: false,
        urgent_gap_open: false,
        work_only: true,
        fires_in_last_hour: bell.fires_in_last_hour as u32,
        hourly_cap: 30,
    });
    assert_eq!(action, CoalesceAction::Leading);
    let bell_body = std::str::from_utf8(DOORBELL_BODY).unwrap();
    for marker in [
        "SUMMARY_MARKER_7742",
        "RAW_BODY_MARKER_7742",
        "LABEL_MARKER_7742",
    ] {
        assert!(!bell_body.contains(marker), "doorbell leaked {marker}");
    }

    // Before claim: signal_state is received with NULL agent; after claim: triaging + hosted agent (AC 5).
    let before: (String, Option<Uuid>) = sqlx::query_as(
        "SELECT status, agent_member_id FROM signal_state WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(s.ws)
    .bind(sig_h)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(before, ("received".into(), None));

    let claimed = with_tenant_tx(&app, s.ws, move |conn| {
        Box::pin(async move {
            claim_hosted_gateway_jobs_in_tx(conn, s.ws, s.hosted, s.conn_id, 5, 600)
                .await
                .map_err(Into::into)
        })
    })
    .await
    .unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].payload["wake_reason"], json!("signal"));
    assert_eq!(claimed[0].payload["signal"]["id"], json!(sig_h.to_string()));

    let after: (String, Option<Uuid>) = sqlx::query_as(
        "SELECT status, agent_member_id FROM signal_state WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(s.ws)
    .bind(sig_h)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(after, ("triaging".into(), Some(s.hosted)));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn signal_lease_requeues_twice_and_fails_on_third_expiry() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(4).await;
    let s = seed(&su, "sig-lease").await;

    sqlx::query(
        "UPDATE webhook_installation SET assigned_agent_id = $3 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(s.ws)
    .bind(s.addr1)
    .bind(s.hosted)
    .execute(&su)
    .await
    .expect("assign hosted agent on addr1");

    let (sig_id, _, _) = post_and_dispatch(
        &app,
        s.ws,
        s.addr1,
        s.channel,
        s.service,
        "lease test",
        "gk-lease",
        open(s.hosted),
        false,
        runtime(true),
    )
    .await;

    // Requeue count = 0: 1 claimable job, signal_state = received.
    let claimable_0 = with_tenant_tx(&app, s.ws, move |c| {
        Box::pin(async move {
            list_claimable_hosted_jobs_in_tx(c, s.ws, s.hosted, 10)
                .await
                .map_err(Into::into)
        })
    })
    .await
    .unwrap();
    assert_eq!(claimable_0.len(), 1);
    let job_id = claimable_0[0].id;

    // Claim + renew + explicit release keeps attempts = 0 and re-exposes cleanly.
    let leased = with_tenant_tx(&app, s.ws, move |c| {
        Box::pin(async move {
            let jobs =
                claim_hosted_gateway_jobs_in_tx(c, s.ws, s.hosted, s.conn_id, 5, 600).await?;
            let binding = GatewayLeaseBinding {
                job_id: jobs[0].id,
                lease_id: jobs[0].lease_id,
            };
            assert!(
                renew_hosted_gateway_lease_in_tx(c, s.ws, s.hosted, binding, 600)
                    .await?
                    .is_some()
            );
            assert!(release_gateway_lease_in_tx(c, s.ws, s.hosted, binding).await?);
            Ok(jobs[0].id)
        })
    })
    .await
    .unwrap();
    assert_eq!(leased, job_id);
    let attempts_after_release: i32 =
        sqlx::query_scalar("SELECT attempts FROM outbox WHERE id = $1")
            .bind(job_id)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(attempts_after_release, 0);

    // Expiries 1 and 2 re-expose (still 1 claimable job, signal != failed); expiry 3 fails (0 jobs, signal = failed).
    for expiry in 1..=3 {
        let taken = with_tenant_tx(&app, s.ws, move |c| {
            Box::pin(async move {
                claim_hosted_gateway_jobs_in_tx(c, s.ws, s.hosted, s.conn_id, 5, 600)
                    .await
                    .map_err(Into::into)
            })
        })
        .await
        .unwrap();
        assert_eq!(taken.len(), 1, "claim before expiry {expiry}");
        sqlx::query(
            "UPDATE outbox SET lease_acquired_at = now() - interval '10 seconds', \
                lease_expires_at = now() - interval '1 second' WHERE id = $1",
        )
        .bind(job_id)
        .execute(&su)
        .await
        .unwrap();

        let sweep = with_tenant_tx(&app, s.ws, move |c| {
            Box::pin(
                async move { reclaim_expired_signal_jobs_and_runs_in_tx(c, s.ws, s.hosted).await },
            )
        })
        .await
        .unwrap();
        let claimable = with_tenant_tx(&app, s.ws, move |c| {
            Box::pin(async move {
                list_claimable_hosted_jobs_in_tx(c, s.ws, s.hosted, 10)
                    .await
                    .map_err(Into::into)
            })
        })
        .await
        .unwrap();
        let sig_status: String = sqlx::query_scalar(
            "SELECT status FROM signal_state WHERE workspace_id = $1 AND signal_id = $2",
        )
        .bind(s.ws)
        .bind(sig_id)
        .fetch_one(&su)
        .await
        .unwrap();
        let (outbox_status, attempts): (String, i32) =
            sqlx::query_as("SELECT status::text, attempts FROM outbox WHERE id = $1")
                .bind(job_id)
                .fetch_one(&su)
                .await
                .unwrap();
        assert_eq!(attempts, expiry);
        if expiry < 3 {
            assert_eq!(
                sweep,
                SignalLeaseSweep {
                    requeued: 1,
                    failed: 0
                }
            );
            assert_eq!(claimable.len(), 1, "requeue {expiry} keeps 1 claimable job");
            assert_eq!(outbox_status, "pending");
            assert_eq!(sig_status, "received");
        } else {
            assert_eq!(
                sweep,
                SignalLeaseSweep {
                    requeued: 0,
                    failed: 1
                }
            );
            assert_eq!(claimable.len(), 0, "3rd expiry leaves 0 claimable jobs");
            assert_eq!(outbox_status, "failed");
            assert_eq!(sig_status, "failed");
            let run_status: String = sqlx::query_scalar(
                "SELECT status::text FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2 ORDER BY created_at DESC LIMIT 1",
            )
            .bind(s.ws)
            .bind(s.hosted)
            .fetch_one(&su)
            .await
            .unwrap();
            assert_eq!(run_status, "failed");
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn signal_grouping_blocks_inflight_allows_after_finish_and_isolates_addresses() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(4).await;
    let s = seed(&su, "sig-grp").await;

    let payload = json!({"ticket": {"id": "T-100"}});
    let digest = momo_webhook::sha256_hex(b"body");
    let gk1 = compute_signal_group_key(&SignalGroupInput {
        workspace_id: s.ws,
        address_id: s.addr1,
        path: Some(&["ticket", "id"]),
        redacted_payload: &payload,
        body_sha256: &digest,
        received_at: chrono::Utc::now(),
        previous_same_body: None,
    })
    .unwrap()
    .key;
    let gk2 = compute_signal_group_key(&SignalGroupInput {
        workspace_id: s.ws,
        address_id: s.addr2,
        path: Some(&["ticket", "id"]),
        redacted_payload: &payload,
        body_sha256: &digest,
        received_at: chrono::Utc::now(),
        previous_same_body: None,
    })
    .unwrap()
    .key;
    assert_ne!(gk1, gk2);

    // 1st on addr1 -> 1 run, 1 job.
    let (_, _, d1) = post_and_dispatch(
        &app,
        s.ws,
        s.addr1,
        s.channel,
        s.service,
        "first",
        &gk1,
        open(s.managed),
        false,
        runtime(true),
    )
    .await;
    assert!(matches!(d1, SignalDispatch::CreateRun { .. }));

    // 2nd on addr1 with same group_key while 1st is in flight -> GroupRunning, 0 new runs/jobs.
    let (_, _, d2) = post_and_dispatch(
        &app,
        s.ws,
        s.addr1,
        s.channel,
        s.service,
        "second",
        &gk1,
        open(s.managed),
        false,
        runtime(true),
    )
    .await;
    assert_eq!(d2, SignalDispatch::Blocked(SignalCheck::GroupRunning));

    // Negative control: same ticket on addr2 is NOT grouped with addr1.
    let (_, _, d_other) = post_and_dispatch(
        &app,
        s.ws,
        s.addr2,
        s.channel,
        s.service,
        "other addr",
        &gk2,
        open(s.managed),
        false,
        runtime(true),
    )
    .await;
    assert!(matches!(d_other, SignalDispatch::CreateRun { .. }));

    // Finish addr1's first run -> next signal on addr1 creates a fresh run + job.
    sqlx::query(
        "UPDATE agent_run SET status = 'succeeded' \
          WHERE workspace_id = $1 AND input->'signal'->>'address_id' = $2",
    )
    .bind(s.ws)
    .bind(s.addr1.to_string())
    .execute(&su)
    .await
    .unwrap();
    let (_, _, d3) = post_and_dispatch(
        &app,
        s.ws,
        s.addr1,
        s.channel,
        s.service,
        "after finish",
        &gk1,
        open(s.managed),
        false,
        runtime(true),
    )
    .await;
    assert!(matches!(d3, SignalDispatch::CreateRun { .. }));

    let runs: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM agent_run WHERE workspace_id = $1")
            .bind(s.ws)
            .fetch_one(&su)
            .await
            .unwrap();
    let jobs: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'",
    )
    .bind(s.ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!((runs, jobs), (3, 3));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn signal_loop_breakers_stop_agent_author_signal_mention_and_self_reentry() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(4).await;
    let s = seed(&su, "sig-loop").await;

    // 1. Agent-authored message -> LoopAgentAuthor, 0 runs, 0 jobs.
    let (_, _, d_agent) = post_and_dispatch(
        &app,
        s.ws,
        s.addr1,
        s.channel,
        s.managed,
        "agent spoke",
        "gk-a",
        open(s.other),
        false,
        runtime(true),
    )
    .await;
    assert_eq!(
        d_agent,
        SignalDispatch::Blocked(SignalCheck::LoopAgentAuthor)
    );

    // 2. Self outbound event re-entry (v1 + delivery ledger) -> message posts, LoopOutboundReentry, 0 runs/jobs.
    let sub_id = Uuid::new_v4();
    let outbox_id: i64 = ((Uuid::new_v4().as_u128() & 0x3fff_ffff_ffff_ffff) as i64).max(1);
    let outbox_id_str = outbox_id.to_string();
    let secret_ref = "a".repeat(43);
    sqlx::query(
        "INSERT INTO event_subscription (id, workspace_id, url, secret_ref, event_kinds, created_by, updated_by) \
         VALUES ($1, $2, 'https://hook.example.test/in', $3, ARRAY['message.created'], $4, $4)",
    )
    .bind(sub_id)
    .bind(s.ws)
    .bind(&secret_ref)
    .bind(s.human)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO event_subscription_delivery (outbox_id, workspace_id, subscription_id, event_kind) \
         VALUES ($1, $2, $3, 'message.created')",
    )
    .bind(outbox_id)
    .bind(s.ws)
    .bind(sub_id)
    .execute(&su)
    .await
    .unwrap();
    let outbox_id_for_tx = outbox_id_str.clone();
    let matched = with_tenant_tx(&app, s.ws, move |c| {
        Box::pin(async move { outbound_delivery_exists_in_tx(c, s.ws, &outbox_id_for_tx).await })
    })
    .await
    .unwrap();
    assert!(matched);
    let self_hdr = OutboundReentryHeaders {
        delivery_id: Some(&outbox_id_str),
        event_kind: Some("message.created"),
        signature: Some("v1=deadbeef"),
        instance_id: Some("inst-7742"),
        delivery_matches_workspace: matched,
    };
    assert!(is_self_outbound_reentry(
        s.ws,
        s.addr1,
        Some("inst-7742"),
        &self_hdr,
        None
    ));
    let (_, reentry_msg, d_reentry) = post_and_dispatch(
        &app,
        s.ws,
        s.addr1,
        s.channel,
        s.service,
        "reentry post",
        "gk-r",
        open(s.managed),
        true,
        runtime(true),
    )
    .await;
    assert_eq!(
        d_reentry,
        SignalDispatch::Blocked(SignalCheck::LoopOutboundReentry)
    );
    let msg_exists: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM message WHERE id = $1)")
            .bind(reentry_msg)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(msg_exists, "re-entry still posts the notice message");

    // 3. Signal run writing a mention -> A2A spawn blocked (`SignalRunSource`), while a human run is allowed.
    let (_, _, d_ok) = post_and_dispatch(
        &app,
        s.ws,
        s.addr1,
        s.channel,
        s.service,
        "real signal",
        "gk-s",
        open(s.managed),
        false,
        runtime(true),
    )
    .await;
    assert!(matches!(d_ok, SignalDispatch::CreateRun { .. }));
    let signal_run_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM agent_run WHERE workspace_id = $1 AND idempotency_key LIKE 'signal:%' LIMIT 1",
    )
    .bind(s.ws)
    .fetch_one(&su)
    .await
    .unwrap();
    let human_run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, idempotency_key, input) \
         VALUES ($1, $2, $3, $4, 'mention:ctrl', '{\"addressing\":\"mention\"}')",
    )
    .bind(human_run_id)
    .bind(s.ws)
    .bind(s.managed)
    .bind(s.channel)
    .execute(&su)
    .await
    .unwrap();

    let (sig_verdict, human_verdict) = with_tenant_tx(&app, s.ws, move |c| {
        Box::pin(async move {
            let limits = A2aLimits::default();
            let snap_sig =
                load_a2a_gate_snapshot_in_tx(c, s.ws, signal_run_id, s.other, 0, false, &limits)
                    .await?
                    .expect("signal run snapshot");
            let snap_hum =
                load_a2a_gate_snapshot_in_tx(c, s.ws, human_run_id, s.other, 0, false, &limits)
                    .await?
                    .expect("human run snapshot");
            Ok((
                evaluate_a2a_spawn(&snap_sig, &limits),
                evaluate_a2a_spawn(&snap_hum, &limits),
            ))
        })
    })
    .await
    .unwrap();
    assert_eq!(sig_verdict, Err(A2aBlock::SignalRunSource));
    assert_eq!(human_verdict, Ok(()));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn closed_address_settings_post_only_with_zero_runs_and_jobs() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(4).await;
    let s = seed(&su, "sig-closed").await;

    let cases = [
        (
            AddressGateState {
                ingress_status: IngressStatus::Active,
                automation_paused: false,
                assigned_agent_id: None,
                automation_stage: AutomationStage::OpenWork,
            },
            PostOnlyReason::NoAssignedAgent,
        ),
        (
            AddressGateState {
                ingress_status: IngressStatus::Active,
                automation_paused: false,
                assigned_agent_id: Some(s.managed),
                automation_stage: AutomationStage::NotifyOnly,
            },
            PostOnlyReason::NotifyOnly,
        ),
        (
            AddressGateState {
                ingress_status: IngressStatus::Active,
                automation_paused: true,
                assigned_agent_id: Some(s.managed),
                automation_stage: AutomationStage::OpenWork,
            },
            PostOnlyReason::AutomationPaused,
        ),
    ];
    for (i, (gate, want)) in cases.into_iter().enumerate() {
        let (_, msg_id, dispatch) = post_and_dispatch(
            &app,
            s.ws,
            s.addr1,
            s.channel,
            s.service,
            &format!("closed-{i}"),
            &format!("gk-c-{i}"),
            gate,
            false,
            runtime(true),
        )
        .await;
        assert_eq!(dispatch, SignalDispatch::PostOnly(want));
        let posted: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM message WHERE id = $1)")
                .bind(msg_id)
                .fetch_one(&su)
                .await
                .unwrap();
        assert!(posted);
    }
    let row = sqlx::query(
        "SELECT (SELECT count(*)::bigint FROM agent_run WHERE workspace_id = $1) AS runs, \
                (SELECT count(*)::bigint FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job') AS jobs",
    )
    .bind(s.ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(row.get::<i64, _>("runs"), 0);
    assert_eq!(row.get::<i64, _>("jobs"), 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn signal_rejects_owner_only_personal_connector_and_personal_external_agents() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(4).await;
    let s = seed(&su, "sig-priv").await;

    let [owner_key, sub_agent, personal_agent, connector_agent, personal_ext, sub_conn, ext_conn] =
        [(); 7].map(|_| Uuid::new_v4());
    let tag = &s.ws.simple().to_string()[..8];
    let sql = format!(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES
           ('{owner_key}', '{ws}', 'agent', 'own-key', 'okey-{tag}'),
           ('{sub_agent}', '{ws}', 'agent', 'own-sub', 'osub-{tag}'),
           ('{personal_agent}', '{ws}', 'agent', 'pers-ag', 'pers-{tag}'),
           ('{connector_agent}', '{ws}', 'agent', 'conn-ag', 'conn-{tag}'),
           ('{personal_ext}', '{ws}', 'agent', 'pext-ag', 'pext-{tag}');
         INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES
           ('{ws}', '{owner_key}', 'member'),
           ('{ws}', '{sub_agent}', 'member'),
           ('{ws}', '{personal_agent}', 'member'),
           ('{ws}', '{connector_agent}', 'member'),
           ('{ws}', '{personal_ext}', 'member');
         INSERT INTO agent (
           member_id, workspace_id, model, base_url, owner_human_id, config, max_concurrent_runs,
           invocation_scope, uses_owner_key, subscription_harness, personal_agent,
           connector_owner_human_id, personal_external_owner_id,
           classification, classification_status, classification_source, classified_at
         ) VALUES
           ('{owner_key}', '{ws}', 'test-model', 'http://127.0.0.1:9/v1', '{human}', '{{}}', 4,
            'owner_only', true, NULL, false, NULL, NULL,
            'personal', 'classified', 'self_registration', now()),
           ('{sub_agent}', '{ws}', 'hosted-agent', 'https://hosted-agent.invalid/disabled', '{human}', '{{\"execution_mode\":\"hosted_dial_in\"}}', 4,
            'owner_only', false, 'codex', false, NULL, NULL,
            'personal', 'classified', 'self_registration', now()),
           ('{personal_agent}', '{ws}', 'hosted-agent', 'https://hosted-agent.invalid/disabled', '{human}', '{{\"execution_mode\":\"hosted_dial_in\"}}', 4,
            'owner_only', false, 'codex', true, NULL, NULL,
            'personal', 'classified', 'self_registration', now()),
           ('{connector_agent}', '{ws}', 'test-model', 'http://127.0.0.1:9/v1', '{human}', '{{}}', 4,
            'workspace', false, NULL, false, '{human}', NULL,
            'team', 'classified', 'team_registration', now()),
           ('{personal_ext}', '{ws}', 'hosted-agent', 'https://hosted-agent.invalid/disabled', '{human}', '{{\"execution_mode\":\"hosted_dial_in\"}}', 4,
            'workspace', false, NULL, false, NULL, '{human}',
            'personal', 'classified', 'self_registration', now());
         INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) VALUES
           ('{owner_key}', '{ws}', '{human}', false),
           ('{sub_agent}', '{ws}', '{human}', false),
           ('{personal_agent}', '{ws}', '{human}', false),
           ('{connector_agent}', '{ws}', '{human}', false),
           ('{personal_ext}', '{ws}', '{human}', false);
         INSERT INTO membership (workspace_id, channel_id, member_id) VALUES
           ('{ws}', '{ch}', '{owner_key}'),
           ('{ws}', '{ch}', '{sub_agent}'),
           ('{ws}', '{ch}', '{personal_agent}'),
           ('{ws}', '{ch}', '{connector_agent}'),
           ('{ws}', '{ch}', '{personal_ext}');
         INSERT INTO hosted_agent_connection
           (id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at,
            detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by)
           VALUES
             ('{sub_conn}', '{ws}', '{sub_agent}', 'detected', now(), now(), '{human}', '{human}', now(),
              ARRAY['{ch}']::uuid[],
              ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write','agent:jobs:read','agent:runs:callback']::text[],
              '{human}'),
             ('{ext_conn}', '{ws}', '{personal_ext}', 'detected', now(), now(), '{human}', '{human}', now(),
              ARRAY['{ch}']::uuid[],
              ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write','agent:jobs:read','agent:runs:callback']::text[],
              '{human}');",
        ws = s.ws,
        human = s.human,
        ch = s.channel,
    );
    sqlx::raw_sql(&sql)
        .execute(&su)
        .await
        .expect("seed private/personal agents");
    for (idx, (agent_id, conn_id)) in [(sub_agent, sub_conn), (personal_ext, ext_conn)]
        .into_iter()
        .enumerate()
    {
        let tok_id: Uuid = sqlx::query_scalar(
            "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
               credential_class, hosted_connection_id, audience, created_by) \
             VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), $4, 'sig-priv-port', \
                     'hosted_active', $5, '/v1/mcp/agent-port', $6) RETURNING id",
        )
        .bind(s.ws)
        .bind(agent_id)
        .bind(format!("sig-priv-bearer-{tag}-{idx}"))
        .bind(vec![
            "agent:port:connect".to_string(),
            "agent:inbox:read".to_string(),
            "messages:read".to_string(),
            "messages:write".to_string(),
            "agent:jobs:read".to_string(),
            "agent:runs:callback".to_string(),
        ])
        .bind(conn_id)
        .bind(s.human)
        .fetch_one(&su)
        .await
        .expect("seed hosted token");
        sqlx::query(
            "UPDATE hosted_agent_connection SET status = 'active', active_token_id = $3, \
                proved_at = now(), proved_by = $4 WHERE workspace_id = $1 AND id = $2",
        )
        .bind(s.ws)
        .bind(conn_id)
        .bind(tok_id)
        .bind(agent_id)
        .execute(&su)
        .await
        .expect("activate hosted conn");
    }

    for (label, agent_id) in [
        ("owner_key", owner_key),
        ("subscription", sub_agent),
        ("personal_agent", personal_agent),
        ("connector_owner", connector_agent),
        ("personal_external", personal_ext),
    ] {
        let (_, _, dispatch) = post_and_dispatch(
            &app,
            s.ws,
            s.addr1,
            s.channel,
            s.service,
            &format!("blocked-{label}"),
            &format!("gk-priv-{label}"),
            open(agent_id),
            false,
            runtime(true),
        )
        .await;
        assert_eq!(
            dispatch,
            SignalDispatch::Blocked(SignalCheck::AgentNotInChannel),
            "{label} must be blocked from signal dispatch"
        );
    }

    let row = sqlx::query(
        "SELECT (SELECT count(*)::bigint FROM agent_run WHERE workspace_id = $1) AS runs, \
                (SELECT count(*)::bigint FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job') AS jobs, \
                (SELECT count(*)::bigint FROM hosted_agent_inbox_event WHERE workspace_id = $1) AS inbox",
    )
    .bind(s.ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(row.get::<i64, _>("runs"), 0);
    assert_eq!(row.get::<i64, _>("jobs"), 0);
    assert_eq!(row.get::<i64, _>("inbox"), 0);
}

/// #8092 (ADR-0235 D4): an outside agent that is paused or archived does not work in the channel, so a
/// signal makes no run for it, though its connection stays attached. Control: awake again, the same
/// address makes one. RED: either clause out of `hosted_works_in_channel_sql`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn signal_makes_no_run_for_a_paused_or_archived_outside_agent() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(4).await;
    let s = seed(&su, "sig-rest").await;
    let agent = s.hosted;
    sqlx::query(
        "UPDATE agent SET classification = 'team', classification_status = 'classified', \
                classification_source = 'team_registration', classified_at = now() \
          WHERE member_id = $1",
    )
    .bind(agent)
    .execute(&su)
    .await
    .expect("a team agent");
    let paused = |on: bool| {
        format!("UPDATE agent_profile SET paused = {on} WHERE agent_member_id = '{agent}'")
    };
    let archived = format!(
        "INSERT INTO team_agent_lifecycle \
           (workspace_id, agent_member_id, state, archived_at, archived_by, updated_by) \
         VALUES ('{}', '{agent}', 'archived', now(), '{human}', '{human}')",
        s.ws,
        human = s.human
    );
    let restored = format!("DELETE FROM team_agent_lifecycle WHERE agent_member_id = '{agent}'");
    for (label, before, runs) in [
        ("paused", paused(true), false),
        ("awake", paused(false), true),
        ("archived", archived, false),
        ("restored", restored, true),
    ] {
        sqlx::query(&before).execute(&su).await.expect(label);
        let (_, _, dispatch) = post_and_dispatch(
            &app,
            s.ws,
            s.addr1,
            s.channel,
            s.service,
            &format!("rest-{label}"),
            &format!("gk-rest-{label}"),
            open(agent),
            false,
            runtime(true),
        )
        .await;
        if runs {
            assert!(
                matches!(dispatch, SignalDispatch::CreateRun { agent_member_id, .. } if agent_member_id == agent),
                "{label}: {dispatch:?}"
            );
        } else {
            assert_eq!(
                dispatch,
                SignalDispatch::Blocked(SignalCheck::AgentNotInChannel),
                "{label}"
            );
        }
    }
}

/// #7833 (ADR-0235 D2·D4·D5·D9, ADR-0229 R80): missing key fails closed, 4 active vs 4 terminal
/// statuses, cross-addr/ws isolation, concurrent same-group race (post-lock check), leave/guest/
/// archive races, ceiling & block order, and real HTTP ingress keeping `switches_on = false`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn signal_group_idle_ingress_race_isolation_and_revocation() {
    use common::{serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET};
    use momo_server::routes::webhook_ingress::{
        address_gate_state as gate_of, remaining_checks_for_ingress_in_tx as rem_chk,
    };
    use momo_webhook::installations::channel_accepts_new_installation_by as ch_ok_fn;
    use momo_webhook::{
        decide_signal_job_for_signal_in_tx as dec_fn, is_signal_group_idle_in_tx as idle_fn,
        load_url_token_ingress as load_t, pause_webhooks_for_ineligible_member_in_tx as pause_asgn,
        slack_token, token_hash, AssigneePauseReason::*, SignalLimitHit,
    };
    use SignalCheck::*;
    use SignalDispatch::*;
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(6).await;
    let (s, s2) = (seed(&su, "sig-gi").await, seed(&su, "sig-gi-o").await);
    let [pv_ch, ar_ch, pv_ad, ar_ad, u_lv, u_gs, m1_id, m2_id] = [(); 8].map(|_| Uuid::new_v4());
    let (tok1, tok_p, tok_a) = (slack_token(s.ws), slack_token(s.ws), slack_token(s.ws));
    let (h1, hp, ha) = (token_hash(&tok1), token_hash(&tok_p), token_hash(&tok_a));
    let (w, h, sv, ag, a1, a2, ch) = (
        s.ws, s.human, s.service, s.managed, s.addr1, s.addr2, s.channel,
    );
    let sh = &w.simple().to_string()[..8];
    async fn tx_ws(app: &PgPool, w: Uuid) -> sqlx::Transaction<'static, sqlx::Postgres> {
        let mut tx = app.begin().await.unwrap();
        let q = format!("SET LOCAL app.workspace_id='{w}'");
        sqlx::raw_sql(&q).execute(&mut *tx).await.unwrap();
        tx
    }
    async fn cnt(su: &PgPool, q: &str) -> i64 {
        sqlx::query_scalar(q).fetch_one(su).await.unwrap()
    }
    async fn exec(su: &PgPool, q: &str) {
        sqlx::raw_sql(q).execute(su).await.unwrap();
    }
    async fn wait_q(su: &PgPool, q: &str) {
        for _ in 0..300 {
            if cnt(su, q).await > 0 {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
        panic!("timed out waiting for query to become non-zero: {q}");
    }
    let init = format!(
        "UPDATE webhook_installation SET assigned_agent_id='{ag}',assignee_member_id='{h}',assignee_accepted_at=now(),automation_stage='open_work',group_key_path=ARRAY['ticket','id'] WHERE id IN ('{a1}','{a2}');\
         INSERT INTO member (id,workspace_id,kind,display_name,handle) VALUES ('{u_lv}','{w}','human','lv','lv-{sh}'),('{u_gs}','{w}','human','gs','gs-{sh}');\
         INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ('{w}','{u_lv}','member'),('{w}','{u_gs}','member');\
         INSERT INTO channel (id,workspace_id,kind,name,created_by) VALUES ('{pv_ch}','{w}','private','pv-{sh}','{h}'),('{ar_ch}','{w}','public','ar-{sh}','{h}');\
         INSERT INTO channel_seq (channel_id,workspace_id,last_seq) VALUES ('{pv_ch}','{w}',0),('{ar_ch}','{w}',0);\
         INSERT INTO membership (workspace_id,channel_id,member_id) VALUES ('{w}','{pv_ch}','{h}'),('{w}','{pv_ch}','{sv}'),('{w}','{pv_ch}','{ag}'),('{w}','{pv_ch}','{u_lv}'),('{w}','{pv_ch}','{u_gs}'),('{w}','{ar_ch}','{h}'),('{w}','{ar_ch}','{sv}'),('{w}','{ar_ch}','{ag}');\
         INSERT INTO webhook_installation (id,workspace_id,channel_id,plugin_install_id,author_member_id,mode,label,created_by,created_audit_id,assigned_agent_id,assignee_member_id,assignee_accepted_at,automation_stage) SELECT x.i,'{w}',x.c,p.id,'{sv}','raw_json',x.l,'{h}',a.id,'{ag}',x.u,now(),'open_work' FROM (VALUES ('{pv_ad}'::uuid,'{pv_ch}'::uuid,'pv','{u_lv}'::uuid),('{ar_ad}'::uuid,'{ar_ch}'::uuid,'ar','{h}'::uuid)) AS x(i,c,l,u),(SELECT id FROM workspace_plugin_install WHERE workspace_id='{w}' LIMIT 1) p,(SELECT id FROM audit_log WHERE workspace_id='{w}' LIMIT 1) a;\
         INSERT INTO webhook_secret_key (workspace_id,installation_id,mode,token_hash,created_by,created_audit_id) SELECT '{w}',x.i,'raw_json',x.h,'{h}',a.id FROM (VALUES ('{a1}'::uuid,'{h1}'),('{pv_ad}'::uuid,'{hp}'),('{ar_ad}'::uuid,'{ha}')) AS x(i,h),(SELECT id FROM audit_log WHERE workspace_id='{w}' LIMIT 1) a;\
         UPDATE channel_seq SET last_seq=2 WHERE channel_id='{ch}';\
         INSERT INTO message (id,workspace_id,channel_id,seq,hlc_ts,author_member_id,body,props) VALUES ('{m1_id}','{w}','{ch}',1,0,'{sv}','r1','{{\"source\":\"external_webhook\"}}'::jsonb),('{m2_id}','{w}','{ch}',2,0,'{sv}','r2','{{\"source\":\"external_webhook\"}}'::jsonb);"
    );
    exec(&su, &init).await;
    let mut tx = tx_ws(&app, w).await;
    let t1 = load_t(&mut tx, w, &h1).await.unwrap().unwrap();
    let dig = momo_webhook::sha256_hex(b"gidle");
    let [gk, rk] = ["T-7833", "T-RACE"].map(|tid| {
        let p = json!({"ticket": {"id": tid}});
        let i = SignalGroupInput {
            workspace_id: w,
            address_id: a1,
            path: Some(&["ticket", "id"]),
            redacted_payload: &p,
            body_sha256: &dig,
            received_at: chrono::Utc::now(),
            previous_same_body: None,
        };
        compute_signal_group_key(&i).unwrap().key
    });
    let (rt, g1) = (runtime(false), gate_of(&t1));
    let mk_at = move |ad, c| SignalAddress {
        workspace_id: w,
        address_id: ad,
        channel_id: c,
    };
    let at1 = mk_at(a1, ch);

    // AC-1: missing/blank key fails closed; 4 active close; 4 terminal reopen; other addr/ws = 0.
    for bad in [None, Some(""), Some("   ")] {
        let c = rem_chk(&mut tx, w, &t1, bad).await.unwrap();
        assert!(!c.group_idle && !c.switches_on);
    }
    assert!(!idle_fn(&mut tx, w, a1, "   ").await.unwrap());
    let d0 = dec_fn(&mut tx, at1, &g1, ALL_OPEN, Some(""), None, false, false).await;
    assert_eq!(d0.unwrap(), Blocked(GroupRunning));
    let c0 = rem_chk(&mut tx, w, &t1, Some(&gk)).await.unwrap();
    assert!(
        c0.assignee_person_valid && c0.execution_site_confirmed && c0.group_idle && !c0.switches_on
    );
    drop(tx);
    let rid = Uuid::new_v4();
    let ins_run = |id: Uuid, ws: Uuid, a: Uuid, c: Uuid, ad: Uuid, st: &str| {
        format!("INSERT INTO agent_run (id,workspace_id,agent_member_id,channel_id,idempotency_key,status,input) VALUES ('{id}','{ws}','{a}','{c}','gi-{id}','{st}'::run_status,'{{\"signal\":{{\"address_id\":\"{ad}\",\"group_key\":\"{gk}\"}}}}'::jsonb)")
    };
    exec(&su, &ins_run(rid, w, ag, ch, a1, "queued")).await;
    let sts = "queued running awaiting_approval paused succeeded failed cancelled timed_out";
    for (i, st) in sts.split_whitespace().enumerate() {
        let q = format!("UPDATE agent_run SET status='{st}'::run_status WHERE id='{rid}'");
        exec(&su, &q).await;
        let mut tx = tx_ws(&app, w).await;
        let mut c = rem_chk(&mut tx, w, &t1, Some(&gk)).await.unwrap();
        assert_eq!((c.group_idle, c.switches_on), (i >= 4, false), "{st}");
        if i < 4 {
            c.switches_on = true;
            let d = dec_fn(&mut tx, at1, &g1, c, Some(&gk), None, false, false).await;
            assert_eq!(d.unwrap(), Blocked(GroupRunning), "{st}");
        }
    }
    let ia = ins_run(Uuid::new_v4(), w, ag, ch, a2, "running");
    let iw = ins_run(Uuid::new_v4(), s2.ws, s2.managed, s2.channel, a1, "running");
    exec(&su, &format!("{ia};{iw}")).await;
    let mut tx = tx_ws(&app, w).await;
    let iso = rem_chk(&mut tx, w, &t1, Some(&gk)).await.unwrap();
    assert!(iso.group_idle);
    drop(tx);

    // AC-2: tx2 reads group_idle=true before lock, tx1 starts first -> tx2 waits & fails post-lock.
    let (mut tx2, mut tx1) = (tx_ws(&app, w).await, tx_ws(&app, w).await);
    let mut c2 = rem_chk(&mut tx2, w, &t1, Some(&rk)).await.unwrap();
    let mut c1 = rem_chk(&mut tx1, w, &t1, Some(&rk)).await.unwrap();
    assert!(c2.group_idle && !c2.switches_on && c1.group_idle && !c1.switches_on);
    (c1.switches_on, c2.switches_on) = (true, true);
    let mk_ctx = move |mid, seq, k: &'static str| SignalMessageContext {
        signal_id: Uuid::new_v4(),
        message_id: mid,
        message_seq: seq,
        author_member_id: sv,
        body: "r",
        hlc_ts: 0,
        group_key: k,
        self_reentry: false,
    };
    let rk_s: &'static str = Box::leak(rk.clone().into_boxed_str());
    let d1 = signal_run_in_tx(&mut tx1, at1, mk_ctx(m1_id, 1, rk_s), &g1, c1, &rt).await;
    assert!(matches!(d1.unwrap(), CreateRun { .. }));
    let rt2 = rt.clone();
    let second = tokio::spawn(async move {
        let d = signal_run_in_tx(&mut tx2, at1, mk_ctx(m2_id, 2, rk_s), &g1, c2, &rt2).await;
        tx2.commit().await.unwrap();
        d.unwrap()
    });
    let q_lk = "SELECT count(*)::bigint FROM pg_locks WHERE locktype='advisory' AND NOT granted";
    wait_q(&su, q_lk).await;
    tx1.commit().await.unwrap();
    assert_eq!(second.await.unwrap(), Blocked(GroupRunning));
    let q_r = format!("SELECT count(*)::bigint FROM agent_run WHERE workspace_id='{w}' AND input->'signal'->>'group_key'='{rk}'");
    let q_j = format!(
        "SELECT count(*)::bigint FROM outbox WHERE workspace_id='{w}' AND kind='agent_job'"
    );
    assert_eq!((cnt(&su, &q_r).await, cnt(&su, &q_j).await), (1, 1));

    // AC-3: ceiling & block order, HTTP ingress switches_on=false, leave/guest/archive races.
    let q_lim = format!("INSERT INTO webhook_receipt (workspace_id,installation_id,mode,body_sha256,dedupe_window_start,client_msg_id,message_id,message_seq) VALUES ('{w}','{a1}','raw_json','sha256:{dig}',now(),'{m1_id}','{m1_id}',1);UPDATE webhook_installation SET max_runs_per_hour=1 WHERE id='{a1}'");
    exec(&su, &q_lim).await;
    let mut tx = tx_ws(&app, w).await;
    let lim = dec_fn(&mut tx, at1, &g1, ALL_OPEN, Some(&rk), None, false, false).await;
    assert_eq!(lim.unwrap(), HoldJob(SignalLimitHit::AddressHourly));
    drop(tx);
    let q_rst = format!("UPDATE webhook_installation SET max_runs_per_hour=6 WHERE id='{a1}'");
    exec(&su, &q_rst).await;
    let mut tx = tx_ws(&app, w).await;
    let checks = [AssigneePerson, ExecutionSite, Switches, GroupRunning];
    for (i, ck) in checks.into_iter().enumerate() {
        let r = RemainingChecks {
            assignee_person_valid: i > 0,
            execution_site_confirmed: i > 1,
            switches_on: i > 2,
            group_idle: i > 3,
        };
        let d = dec_fn(&mut tx, at1, &g1, r, Some(&rk), None, false, false).await;
        assert_eq!(d.unwrap(), Blocked(ck));
    }
    drop(tx);
    let st_a =
        momo_server::AppState::new(app.clone(), TEST_JWT_SECRET.into(), DEFAULT_REALTIME_URL);
    let url = format!("{}/hooks/{tok1}", serve_state(st_a).await);
    let body = json!({"ticket": {"id": "T-HTTP"}, "title": "hi"});
    let code = reqwest::Client::new()
        .post(&url)
        .json(&body)
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!((code.as_u16(), cnt(&su, &q_j).await), (201, 1));

    let p_p = PostOnly(PostOnlyReason::AutomationPaused);
    let q_lv = format!("UPDATE membership SET left_at=now() WHERE workspace_id='{w}' AND channel_id='{pv_ch}' AND member_id='{u_lv}'");
    let q_gs = format!("UPDATE workspace_membership SET role='guest'::membership_role WHERE workspace_id='{w}' AND member_id='{u_gs}'");
    let q_ar =
        format!("UPDATE channel SET archived_at=now() WHERE id='{ar_ch}' AND workspace_id='{w}'");
    let races = [
        ("leave", hp.clone(), Some((u_lv, ChannelLeft)), q_lv, p_p),
        ("guest", hp, Some((u_gs, ConvertedToGuest)), q_gs, p_p),
        ("archive", ha, None, q_ar, Blocked(ChannelClosed)),
    ];
    for (tag, h_tok, pa, sql_rev, want) in races {
        if let Some((u, _)) = pa {
            let q = format!("UPDATE webhook_installation SET assignee_member_id='{u}',assignee_accepted_at=now(),automation_paused=false WHERE id='{pv_ad}'");
            exec(&su, &q).await;
        }
        let (ltx, lrx) = tokio::sync::oneshot::channel::<i32>();
        let (rtx, rrx) = tokio::sync::oneshot::channel::<()>();
        let (app_r, app_c) = (app.clone(), app.clone());
        let rev = tokio::spawn(async move {
            with_tenant_tx(&app_r, w, move |c| {
                Box::pin(async move {
                    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
                        .fetch_one(&mut *c)
                        .await?;
                    sqlx::query(&sql_rev).execute(&mut *c).await?;
                    if let Some((u, r)) = pa {
                        pause_asgn(c, w, Some(pv_ch), u, r, h, None).await?;
                    }
                    let _ = ltx.send(pid);
                    let _ = rrx.await;
                    Ok(())
                })
            })
            .await
            .unwrap();
        });
        let pid = lrx.await.unwrap();
        let racer = tokio::spawn(async move {
            with_tenant_tx(&app_c, w, move |c| {
                Box::pin(async move {
                    let t = load_t(c, w, &h_tok).await?.unwrap();
                    let ok = ch_ok_fn(c, w, t.channel_id, t.author_member_id).await?;
                    let mut r = rem_chk(c, w, &t, Some("gk-rev")).await?;
                    assert!(
                        !r.assignee_person_valid && (tag != "archive" || !ok),
                        "{tag}: assignee_person_valid={} ok={ok}",
                        r.assignee_person_valid
                    );
                    r.switches_on = true;
                    let (at, gt) = (mk_at(t.installation_id, t.channel_id), gate_of(&t));
                    dec_fn(c, at, &gt, r, Some("gk-rev"), None, false, false).await
                })
            })
            .await
            .unwrap()
        });
        let q_b = format!(
            "SELECT count(*)::bigint FROM pg_stat_activity WHERE {pid}=ANY(pg_blocking_pids(pid))"
        );
        wait_q(&su, &q_b).await;
        let _ = rtx.send(());
        rev.await.unwrap();
        assert_eq!(racer.await.unwrap(), want, "{tag}");
    }
    let q_z = format!("SELECT count(*)::bigint FROM agent_run WHERE workspace_id='{w}' AND channel_id IN ('{pv_ch}','{ar_ch}')");
    assert_eq!(cnt(&su, &q_z).await, 0);
}
