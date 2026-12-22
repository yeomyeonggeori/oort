//! #7786 (ADR-0235 D2 · D4 · D9 · ADR-0229 R79 · R80): per-address run and PR limit lowering,
//! server ceiling enforcement, `paused` signal state + single shared assignee inbox item,
//! concurrent last-two-request races (address vs agent daily 60 in separate fixtures), and RLS.

mod common;

use std::time::Duration;

use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, MessageType, NewMessage};
use momo_server::config::WebhookSettings;
use momo_server::routes::webhook_ingress::{
    signal_run_in_tx, SignalDispatchRuntime, SignalMessageContext,
};
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_app_pool_with_max, superuser_pool,
    superuser_pool_with_max, test_lock,
};
use momo_webhook::{
    load_installation_signal_limits, notify_signal_assignee_inbox_in_tx, AddressGateState,
    AddressSignalLimits, AutomationStage, IngressStatus, RemainingChecks, SignalAddress,
    SignalDispatch, SignalLimitHit,
};
use serde_json::{json, Value};
use uuid::Uuid;

const INGRESS_M: &str = "wh-lim-in";
const OUTBOUND_M: &str = "wh-lim-out";

const ALL_OPEN: RemainingChecks = RemainingChecks {
    assignee_person_valid: true,
    execution_site_confirmed: true,
    switches_on: true,
    group_idle: true,
};

async fn seed_person(su: &PgPool, ws: Uuid, role: &str) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let email = format!("{id}@lim.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1,$2,'human',$3,$3)",
    )
    .bind(id)
    .bind(ws)
    .bind(id.to_string())
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1,$2,$3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1,$2,$3,true,momo_password_hash($4))",
    )
    .bind(id)
    .bind(ws)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .unwrap();
    (id, email)
}

async fn seed_agent(su: &PgPool, ws: Uuid, channel: Uuid, owner: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    let handle = format!("ag-{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1,$2,'agent','active',$3,$3)",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1,$2,'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, max_concurrent_runs) \
         VALUES ($1,$2,'test-model','http://127.0.0.1:9/v1',$3,'{}',4)",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1,$2,$3,false)",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1,$2,$3,'member')",
    )
    .bind(ws)
    .bind(channel)
    .bind(id)
    .execute(su)
    .await
    .unwrap();
    id
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn webhook_signal_limits_enforce_roles_ceilings_pr_isolation_spoofing_and_rls() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let ws = Uuid::new_v4();
    let other_ws = Uuid::new_v4();
    for (id, slug) in [
        (ws, format!("lim-{ws}")),
        (other_ws, format!("lim-oth-{other_ws}")),
    ] {
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1,$2,$2)")
            .bind(id)
            .bind(&slug)
            .execute(&su)
            .await
            .unwrap();
    }
    let (owner_id, owner_email) = seed_person(&su, ws, "owner").await;
    let (admin_id, admin_email) = seed_person(&su, ws, "admin").await;
    let (ch_admin_id, ch_admin_email) = seed_person(&su, ws, "member").await;
    let (member_id, member_email) = seed_person(&su, ws, "member").await;
    let (guest_id, guest_email) = seed_person(&su, ws, "guest").await;
    let (stranger_id, _) = seed_person(&su, other_ws, "owner").await;

    let pub_ch = Uuid::new_v4();
    let priv_ch = Uuid::new_v4();
    let other_ch = Uuid::new_v4();
    for (cid, w, kind, name, creator) in [
        (pub_ch, ws, "public", "pub-lim", owner_id),
        (priv_ch, ws, "private", "priv-lim", owner_id),
        (other_ch, other_ws, "public", "oth-lim", stranger_id),
    ] {
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
             VALUES ($1,$2,$3::channel_kind,$4,$5)",
        )
        .bind(cid)
        .bind(w)
        .bind(kind)
        .bind(name)
        .bind(creator)
        .execute(&su)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1,$2,0)",
        )
        .bind(cid)
        .bind(w)
        .execute(&su)
        .await
        .unwrap();
    }
    for (cid, mid, role) in [
        (pub_ch, owner_id, "admin"),
        (pub_ch, admin_id, "member"),
        (pub_ch, ch_admin_id, "admin"),
        (pub_ch, member_id, "member"),
        (pub_ch, guest_id, "member"),
        (priv_ch, owner_id, "admin"), // admin_id is deliberately outside priv_ch
    ] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1,$2,$3,$4::membership_role)",
        )
        .bind(ws)
        .bind(cid)
        .bind(mid)
        .bind(role)
        .execute(&su)
        .await
        .unwrap();
    }

    let agent_id = seed_agent(&su, ws, pub_ch, owner_id).await;
    let ag_part = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let ag_bearer = format!("momo_agent_v1.{ws}.{ag_part}");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, token_hash, scopes, label) \
         VALUES ($1,'agent_bearer',$2,NULL,digest($3::text,'sha256'),ARRAY['messages:write']::text[],'ag')",
    )
    .bind(ws)
    .bind(agent_id)
    .bind(&ag_bearer)
    .execute(&su)
    .await
    .unwrap();

    let state = AppState::new(app.clone(), TEST_JWT_SECRET.into(), DEFAULT_REALTIME_URL)
        .with_webhook(WebhookSettings {
            ingress_master_key: INGRESS_M.into(),
            outbound_master_key: OUTBOUND_M.into(),
            allow_development_http: false,
            doorbell_enabled: false,
            per_installation_limit: 60,
        });
    let base = serve_state(state).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, ws, &owner_email).await;
    let admin = login(&http, &base, ws, &admin_email).await;
    let ch_admin = login(&http, &base, ws, &ch_admin_email).await;
    let member = login(&http, &base, ws, &member_email).await;
    let guest = login(&http, &base, ws, &guest_email).await;

    let coll = format!("{base}/v1/workspaces/{ws}/webhooks");
    let create_hook = |cid: Uuid, label: &str| {
        let http = http.clone();
        let coll = coll.clone();
        let owner = owner.clone();
        let label = label.to_string();
        async move {
            let v: Value = http
                .post(&coll)
                .bearer_auth(&owner)
                .json(&json!({"channelId": cid, "mode": "raw_json", "label": label}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let id: Uuid = v["installation"]["id"].as_str().unwrap().parse().unwrap();
            (id, v)
        }
    };
    let (addr_a, a_created) = create_hook(pub_ch, "Addr A").await;
    let (addr_b, _) = create_hook(pub_ch, "Addr B").await;
    let (priv_addr, _) = create_hook(priv_ch, "Priv Addr").await;

    // AC 2: defaults are 6/hour, 30/day, 5 PR/day.
    assert_eq!(a_created["installation"]["maxRunsPerHour"], 6);
    assert_eq!(a_created["installation"]["maxRunsPerDay"], 30);
    assert_eq!(a_created["installation"]["maxPrsPerDay"], 5);
    let loaded_default = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { load_installation_signal_limits(conn, ws, addr_a).await })
    })
    .await
    .unwrap();
    assert_eq!(loaded_default, Some(AddressSignalLimits::default()));

    // AC 2: 7 / 31 / 6 (and 0 / -1) are refused with 400 and never raise server ceilings.
    let audit_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'webhook.updated'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    for bad in [
        json!({"maxRunsPerHour": 7}),
        json!({"maxRunsPerDay": 31}),
        json!({"maxPrsPerDay": 6}),
        json!({"maxRunsPerHour": 0}),
        json!({"maxRunsPerDay": -1}),
        json!({"maxPrsPerDay": 0}),
    ] {
        let r = http
            .patch(format!("{coll}/{addr_a}"))
            .bearer_auth(&owner)
            .json(&bad)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 400, "must reject {bad}");
        let body: Value = r.json().await.unwrap();
        assert_eq!(body["error"]["code"], "invalid_signal_limits", "{body}");
    }

    // AC 1: non-admin roles 403; workspace admin outside private channel 404 + 0 DB/audit changes.
    for (tok, label) in [
        (&ch_admin, "ch_admin"),
        (&member, "member"),
        (&guest, "guest"),
        (&ag_bearer, "agent"),
    ] {
        let r = http
            .patch(format!("{coll}/{addr_a}"))
            .bearer_auth(tok)
            .json(&json!({"maxRunsPerHour": 2}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403, "{label} must be refused");
    }
    let outside = http
        .patch(format!("{coll}/{priv_addr}"))
        .bearer_auth(&admin)
        .json(&json!({"maxRunsPerHour": 2, "maxPrsPerDay": 2}))
        .send()
        .await
        .unwrap();
    assert_eq!(outside.status(), 404, "outside admin must see 404");

    let audit_after_refusals: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'webhook.updated'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(audit_after_refusals, audit_before, "refusals write 0 audit");
    for id in [addr_a, priv_addr] {
        let lim = with_tenant_tx(&app, ws, move |conn| {
            Box::pin(async move { load_installation_signal_limits(conn, ws, id).await })
        })
        .await
        .unwrap();
        assert_eq!(lim, Some(AddressSignalLimits::default()));
    }

    // AC 1 positive controls + AC 5 PR limit persistence across run-limit edits + sibling isolation.
    let priv_ok = http
        .patch(format!("{coll}/{priv_addr}"))
        .bearer_auth(&owner)
        .json(&json!({"maxRunsPerHour": 3}))
        .send()
        .await
        .unwrap();
    assert_eq!(priv_ok.status(), 200);

    let set_pr: Value = http
        .patch(format!("{coll}/{addr_a}"))
        .bearer_auth(&admin)
        .json(&json!({"maxPrsPerDay": 3}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(set_pr["installation"]["maxRunsPerHour"], 6);
    assert_eq!(set_pr["installation"]["maxRunsPerDay"], 30);
    assert_eq!(set_pr["installation"]["maxPrsPerDay"], 3);

    // Changing run limits keeps stored PR limit (3) intact and leaves addr_b at defaults.
    let set_runs: Value = http
        .patch(format!("{coll}/{addr_a}"))
        .bearer_auth(&owner)
        .json(&json!({"maxRunsPerHour": 2, "maxRunsPerDay": 10}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(set_runs["installation"]["maxRunsPerHour"], 2);
    assert_eq!(set_runs["installation"]["maxRunsPerDay"], 10);
    assert_eq!(set_runs["installation"]["maxPrsPerDay"], 3);

    let list: Value = http
        .get(&coll)
        .bearer_auth(&owner)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let by_id = |target: Uuid| {
        list["installations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == target.to_string())
            .cloned()
            .unwrap()
    };
    let a_row = by_id(addr_a);
    assert_eq!(a_row["maxRunsPerHour"], 2);
    assert_eq!(a_row["maxRunsPerDay"], 10);
    assert_eq!(a_row["maxPrsPerDay"], 3);
    let b_row = by_id(addr_b);
    assert_eq!(b_row["maxRunsPerHour"], 6);
    assert_eq!(b_row["maxRunsPerDay"], 30);
    assert_eq!(b_row["maxPrsPerDay"], 5);

    // Delivery payload cannot change stored limits.
    let a_url = a_created["url"].as_str().unwrap();
    let spoof = http
        .post(format!("{base}{a_url}"))
        .json(&json!({
            "text": "external signal",
            "maxRunsPerHour": 99,
            "maxRunsPerDay": 99,
            "maxPrsPerDay": 99
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(spoof.status(), 201);
    let after_spoof = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { load_installation_signal_limits(conn, ws, addr_a).await })
    })
    .await
    .unwrap();
    assert_eq!(
        after_spoof,
        Some(AddressSignalLimits {
            max_runs_per_hour: 2,
            max_runs_per_day: 10,
            max_prs_per_day: 3,
        })
    );

    // AC 6: DB CHECK refuses out-of-range values with 23514.
    for sql in [
        "UPDATE webhook_installation SET max_runs_per_hour = 7 WHERE id = $1",
        "UPDATE webhook_installation SET max_runs_per_hour = 0 WHERE id = $1",
        "UPDATE webhook_installation SET max_runs_per_day = 31 WHERE id = $1",
        "UPDATE webhook_installation SET max_runs_per_day = 0 WHERE id = $1",
        "UPDATE webhook_installation SET max_prs_per_day = 6 WHERE id = $1",
        "UPDATE webhook_installation SET max_prs_per_day = 0 WHERE id = $1",
    ] {
        let err = sqlx::query(sql)
            .bind(addr_a)
            .execute(&su)
            .await
            .expect_err("CHECK must reject");
        let code = err
            .as_database_error()
            .and_then(|d| d.code())
            .map(|c| c.into_owned());
        assert_eq!(code.as_deref(), Some("23514"), "{sql}");
    }

    // AC 6: FORCE RLS — foreign workspace session reads 0 rows and updates 0 rows.
    let (r_ws_arg, r_other_arg, upd_rows) = with_tenant_tx(&app, other_ws, move |conn| {
        Box::pin(async move {
            let r1 = load_installation_signal_limits(conn, ws, addr_a).await?;
            let r2 = load_installation_signal_limits(conn, other_ws, addr_a).await?;
            let upd =
                sqlx::query("UPDATE webhook_installation SET max_runs_per_hour = 1 WHERE id = $1")
                    .bind(addr_a)
                    .execute(&mut *conn)
                    .await?;
            Ok((r1, r2, upd.rows_affected()))
        })
    })
    .await
    .unwrap();
    assert_eq!(r_ws_arg, None);
    assert_eq!(r_other_arg, None);
    assert_eq!(upd_rows, 0);
}

struct DispatchFixture {
    ws: Uuid,
    assignee: Uuid,
    bystander: Uuid,
    service: Uuid,
    channel: Uuid,
    agent: Uuid,
    addresses: Vec<Uuid>,
}

fn db_sqlstate(err: &momo_db::DbError) -> Option<String> {
    match err {
        momo_db::DbError::Sqlx(sqlx::Error::Database(db)) => db.code().map(|c| c.into_owned()),
        _ => None,
    }
}

async fn seed_dispatch_fixture(su: &PgPool, tag: &str, count: usize) -> DispatchFixture {
    let [ws, assignee, bystander, service, channel, audit, plug] = [(); 7].map(|_| Uuid::new_v4());
    let s = &ws.simple().to_string()[..8];
    sqlx::raw_sql(&format!(
        "INSERT INTO workspace (id, slug, name) VALUES ('{ws}', '{tag}-{s}', '{tag}');
         INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES
           ('{assignee}', '{ws}', 'human', 'assignee', 'asg-{s}'),
           ('{bystander}', '{ws}', 'human', 'bystander', 'bys-{s}'),
           ('{service}', '{ws}', 'agent', 'hook', 'hook-{s}');
         INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES
           ('{ws}', '{assignee}', 'owner'),
           ('{ws}', '{bystander}', 'member');
         INSERT INTO channel (id, workspace_id, kind, name, created_by)
           VALUES ('{channel}', '{ws}', 'public', 'sig-{s}', '{assignee}');
         INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ('{channel}', '{ws}', 0);
         INSERT INTO membership (workspace_id, channel_id, member_id) VALUES
           ('{ws}', '{channel}', '{assignee}'),
           ('{ws}', '{channel}', '{bystander}'),
           ('{ws}', '{channel}', '{service}');
         INSERT INTO audit_log (id, workspace_id, actor_member_id, action)
           VALUES ('{audit}', '{ws}', '{assignee}', 'webhook.issued');
         INSERT INTO workspace_plugin_install (id, workspace_id, plugin_id, installed_by, installed_audit_id)
           VALUES ('{plug}', '{ws}', 'external_webhook', '{assignee}', '{audit}');"
    ))
    .execute(su)
    .await
    .unwrap();
    let agent = seed_agent(su, ws, channel, assignee).await;
    let mut addresses = Vec::with_capacity(count);
    for i in 0..count {
        let addr = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO webhook_installation \
               (id, workspace_id, channel_id, plugin_install_id, author_member_id, mode, label, \
                created_by, created_audit_id, assigned_agent_id, automation_stage, \
                assignee_member_id, assignee_accepted_at) \
             VALUES ($1,$2,$3,$4,$5,'raw_json',$6,$7,$8,$9,'open_work',$7,now())",
        )
        .bind(addr)
        .bind(ws)
        .bind(channel)
        .bind(plug)
        .bind(service)
        .bind(format!("addr-{i}"))
        .bind(assignee)
        .bind(audit)
        .bind(agent)
        .execute(su)
        .await
        .unwrap();
        addresses.push(addr);
    }
    DispatchFixture {
        ws,
        assignee,
        bystander,
        service,
        channel,
        agent,
        addresses,
    }
}

fn open_gate(agent: Uuid) -> AddressGateState {
    AddressGateState {
        ingress_status: IngressStatus::Active,
        automation_paused: false,
        assigned_agent_id: Some(agent),
        automation_stage: AutomationStage::OpenWork,
    }
}

fn dispatch_runtime() -> SignalDispatchRuntime {
    SignalDispatchRuntime {
        gateway_enabled: false,
        hosted_delivery_enabled: false,
        context_max_messages: 20,
        instance_id: Some("inst-7786".into()),
    }
}

async fn seed_past_signal_runs(
    su: &PgPool,
    fx: &DispatchFixture,
    addr: Uuid,
    ago: &str,
    count: usize,
) {
    for _ in 0..count {
        let msg = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = '{ch}';
             INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, body, props)
               SELECT '{msg}', '{ws}', '{ch}', last_seq, 0, '{author}', 'past', '{{}}'
                 FROM channel_seq WHERE channel_id = '{ch}';
             INSERT INTO webhook_receipt (workspace_id, installation_id, mode, body_sha256,
               dedupe_window_start, client_msg_id, message_id, message_seq)
               SELECT '{ws}', '{addr}', 'raw_json',
                      'sha256:' || encode(sha256(convert_to('{msg}', 'UTF8')), 'hex'),
                      now(), '{msg}', id, seq FROM message WHERE id = '{msg}';
             INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id,
               idempotency_key, created_at)
               VALUES ('{ws}', '{ag}', '{ch}', '{msg}', 'past-{msg}', now() - interval '{ago}');",
            ws = fx.ws,
            ch = fx.channel,
            author = fx.service,
            ag = fx.agent,
        ))
        .execute(su)
        .await
        .unwrap();
    }
}

async fn dispatch_one_signal(
    app: &PgPool,
    fx: &DispatchFixture,
    addr: Uuid,
    group_key: &str,
) -> (Uuid, Uuid, i64, SignalDispatch) {
    let signal_id = Uuid::new_v4();
    let gk = group_key.to_string();
    let (ws, ch, author, agent) = (fx.ws, fx.channel, fx.service, fx.agent);
    let rt = dispatch_runtime();
    let (msg_id, msg_seq, dispatch) = with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            let sent = send_message_in_tx(
                conn,
                ws,
                NewMessage {
                    channel_id: ch,
                    author_member_id: author,
                    message_type: MessageType::Text,
                    body: Some("signal summary".into()),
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
            sqlx::query(
                "INSERT INTO webhook_receipt \
                   (workspace_id, installation_id, mode, body_sha256, dedupe_window_start, \
                    client_msg_id, message_id, message_seq) \
                 VALUES ($1,$2,'raw_json','sha256:' || encode(sha256(convert_to($3::text,'UTF8')),'hex'), \
                         now(),$3,$3,$4)",
            )
            .bind(ws)
            .bind(addr)
            .bind(sent.message.id)
            .bind(sent.message.seq)
            .execute(&mut *conn)
            .await?;
            let d = signal_run_in_tx(
                conn,
                SignalAddress {
                    workspace_id: ws,
                    address_id: addr,
                    channel_id: ch,
                },
                SignalMessageContext {
                    signal_id,
                    message_id: sent.message.id,
                    message_seq: sent.message.seq,
                    author_member_id: author,
                    body: "signal summary",
                    hlc_ts: sent.message.hlc_ts,
                    group_key: &gk,
                    self_reentry: false,
                },
                &open_gate(agent),
                ALL_OPEN,
                &rt,
            )
            .await?;
            Ok((sent.message.id, sent.message.seq, d))
        })
    })
    .await
    .unwrap();
    (signal_id, msg_id, msg_seq, dispatch)
}

async fn seed_signal_message_for_race(
    su: &PgPool,
    fx: &DispatchFixture,
    addr: Uuid,
) -> (Uuid, i64) {
    let msg_id = Uuid::new_v4();
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 \
          WHERE channel_id = $1 AND workspace_id = $2 \
        RETURNING last_seq",
    )
    .bind(fx.channel)
    .bind(fx.ws)
    .fetch_one(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, body, props) \
         VALUES ($1,$2,$3,$4,0,$5,'race signal','{\"source\":\"external_webhook\"}'::jsonb)",
    )
    .bind(msg_id)
    .bind(fx.ws)
    .bind(fx.channel)
    .bind(seq)
    .bind(fx.service)
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO webhook_receipt \
           (workspace_id, installation_id, mode, body_sha256, dedupe_window_start, \
            client_msg_id, message_id, message_seq) \
         VALUES ($1,$2,'raw_json','sha256:' || encode(sha256(convert_to($3::text,'UTF8')),'hex'), \
                 now(),$3,$3,$4)",
    )
    .bind(fx.ws)
    .bind(addr)
    .bind(msg_id)
    .bind(seq)
    .execute(su)
    .await
    .unwrap();
    (msg_id, seq)
}

#[allow(clippy::too_many_arguments)]
async fn begin_dispatch_tx(
    app: PgPool,
    ws: Uuid,
    ch: Uuid,
    author: Uuid,
    agent: Uuid,
    addr: Uuid,
    msg_id: Uuid,
    msg_seq: i64,
    gk: String,
) -> (
    sqlx::Transaction<'static, sqlx::Postgres>,
    Uuid,
    SignalDispatch,
) {
    let signal_id = Uuid::new_v4();
    let rt = dispatch_runtime();
    let mut tx = app.begin().await.unwrap();
    sqlx::raw_sql(&format!("SET LOCAL app.workspace_id = '{ws}'"))
        .execute(&mut *tx)
        .await
        .unwrap();
    let d = signal_run_in_tx(
        &mut tx,
        SignalAddress {
            workspace_id: ws,
            address_id: addr,
            channel_id: ch,
        },
        SignalMessageContext {
            signal_id,
            message_id: msg_id,
            message_seq: msg_seq,
            author_member_id: author,
            body: "race signal",
            hlc_ts: 0,
            group_key: &gk,
            self_reentry: false,
        },
        &open_gate(agent),
        ALL_OPEN,
        &rt,
    )
    .await
    .unwrap();
    (tx, signal_id, d)
}

async fn someone_waits_for_advisory(su: &PgPool) -> bool {
    for _ in 0..50 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
        )
        .fetch_one(su)
        .await
        .unwrap();
        if waiting > 0 {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn lowered_address_limit_passes_two_holds_third_as_paused_with_one_assignee_inbox_and_isolates_sibling(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(4).await;

    // Sample 1: per-address lowered limit (2/hr), untouched sibling, info mute, and concurrent race.
    let fx = seed_dispatch_fixture(&su, "lim-addr", 4).await;
    let [addr_low, addr_sibling, addr_info, addr_race] = [
        fx.addresses[0],
        fx.addresses[1],
        fx.addresses[2],
        fx.addresses[3],
    ];
    sqlx::query("UPDATE webhook_installation SET max_runs_per_hour = 2 WHERE id = ANY($1)")
        .bind(vec![addr_low, addr_race])
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE webhook_installation SET max_runs_per_hour = 1, signal_severity = 'info' WHERE id = $1",
    )
    .bind(addr_info)
    .execute(&su)
    .await
    .unwrap();

    // AC 3: two signals pass, third posts signal only + paused + 1 inbox item for assignee.
    let (_, msg1, _, d1) = dispatch_one_signal(&app, &fx, addr_low, "gk-1").await;
    let (_, _, _, d2) = dispatch_one_signal(&app, &fx, addr_low, "gk-2").await;
    let (sig3, msg3, seq3, d3) = dispatch_one_signal(&app, &fx, addr_low, "gk-3").await;
    assert!(matches!(d1, SignalDispatch::CreateRun { .. }));
    assert!(matches!(d2, SignalDispatch::CreateRun { .. }));
    assert_eq!(d3, SignalDispatch::HoldJob(SignalLimitHit::AddressHourly));

    let runs_low: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run ar JOIN webhook_receipt wr \
            ON wr.workspace_id = ar.workspace_id AND wr.message_id = ar.trigger_message_id \
          WHERE ar.workspace_id = $1 AND wr.installation_id = $2",
    )
    .bind(fx.ws)
    .bind(addr_low)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(runs_low, 2, "only 2 runs created under lowered limit 2");

    let status3: String = sqlx::query_scalar(
        "SELECT status FROM signal_state WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(fx.ws)
    .bind(sig3)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(status3, "paused");

    // ADR-0235 D1: signal message stays immutable; DB props and outbox `message.new` payload match
    // before and after ceiling pause, with zero `mention_member_ids` and zero `mention_count` bump.
    let (db_props1, outbox_props1): (Value, Value) = (
        sqlx::query_scalar("SELECT props FROM message WHERE workspace_id = $1 AND id = $2")
            .bind(fx.ws)
            .bind(msg1)
            .fetch_one(&su)
            .await
            .unwrap(),
        sqlx::query_scalar(
            "SELECT payload->'data'->'payload'->'props' FROM outbox \
              WHERE workspace_id = $1 AND kind = 'broadcast' \
                AND payload->'data'->>'type' = 'message.new' \
                AND payload->'data'->'payload'->>'id' = $2",
        )
        .bind(fx.ws)
        .bind(msg1.to_string())
        .fetch_one(&su)
        .await
        .unwrap(),
    );
    let (db_props3, outbox_props3): (Value, Value) = (
        sqlx::query_scalar("SELECT props FROM message WHERE workspace_id = $1 AND id = $2")
            .bind(fx.ws)
            .bind(msg3)
            .fetch_one(&su)
            .await
            .unwrap(),
        sqlx::query_scalar(
            "SELECT payload->'data'->'payload'->'props' FROM outbox \
              WHERE workspace_id = $1 AND kind = 'broadcast' \
                AND payload->'data'->>'type' = 'message.new' \
                AND payload->'data'->'payload'->>'id' = $2",
        )
        .bind(fx.ws)
        .bind(msg3.to_string())
        .fetch_one(&su)
        .await
        .unwrap(),
    );
    assert!(
        db_props1.get("mention_member_ids").is_none(),
        "pre-ceiling signal message has no mention_member_ids: {db_props1}"
    );
    assert!(
        db_props3.get("mention_member_ids").is_none(),
        "paused signal message must not gain mention_member_ids: {db_props3}"
    );
    assert_eq!(
        db_props1, outbox_props1,
        "pre-ceiling DB message props match outbox message.new payload"
    );
    assert_eq!(
        db_props3, outbox_props3,
        "paused DB message props match outbox message.new payload"
    );
    assert_eq!(
        db_props1.get("mention_member_ids"),
        db_props3.get("mention_member_ids")
    );

    let mention_count_after_pause: i32 = sqlx::query_scalar(
        "SELECT COALESCE( \
           (SELECT mention_count FROM read_state \
             WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3), \
           0)",
    )
    .bind(fx.ws)
    .bind(fx.channel)
    .bind(fx.assignee)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        mention_count_after_pause, 0,
        "paused signal inbox item must not increment read_state.mention_count"
    );

    let inbox_assignee_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM inbox_item WHERE workspace_id = $1 AND member_id = $2 AND message_id = $3",
    )
    .bind(fx.ws)
    .bind(fx.assignee)
    .bind(msg3)
    .fetch_all(&su)
    .await
    .unwrap();
    let inbox_bystander: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND member_id = $2 AND message_id = $3",
    )
    .bind(fx.ws)
    .bind(fx.bystander)
    .bind(msg3)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        inbox_assignee_ids.len(),
        1,
        "assignee receives exactly 1 inbox item"
    );
    assert_eq!(inbox_bystander, 0, "other channel members receive 0 items");

    let inbox_item_id_upper = inbox_assignee_ids[0].to_string().to_uppercase();
    let assignee_upper = fx.assignee.to_string().to_uppercase();
    let inbox_created_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'inbox_item.created' \
            AND payload->'data'->'payload'->>'member_id' = $2 \
            AND payload->'data'->'payload'->>'item_id' = $3",
    )
    .bind(fx.ws)
    .bind(&assignee_upper)
    .bind(&inbox_item_id_upper)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        inbox_created_events, 1,
        "fresh paused signal publishes exactly 1 inbox_item.created outbox event"
    );

    // Integrity guard still blocks forged inbox_item for a bystander on the paused signal.
    let forged_bystander = with_tenant_tx(&app, fx.ws, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO inbox_item \
                   (workspace_id, member_id, kind, reasons, channel_id, message_id, seq, \
                    actor_member_id, created_at) \
                 SELECT workspace_id, $2, 'mention', ARRAY['mention']::text[], \
                        channel_id, id, seq, author_member_id, created_at \
                   FROM message WHERE id = $1",
            )
            .bind(msg3)
            .bind(fx.bystander)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect_err("non-assignee must not receive a forged signal inbox_item");
    assert_eq!(
        db_sqlstate(&forged_bystander).as_deref(),
        Some("23514"),
        "expected check_violation for forged bystander inbox_item: {forged_bystander:?}"
    );

    // Shared inbox helper is idempotent when called again (e.g. by wh-SG2 ②).
    let second_notify = with_tenant_tx(&app, fx.ws, move |conn| {
        Box::pin(async move {
            notify_signal_assignee_inbox_in_tx(conn, fx.ws, addr_low, fx.channel, msg3, seq3).await
        })
    })
    .await
    .unwrap();
    assert_eq!(second_notify, None);
    let inbox_after_replay: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND member_id = $2 AND message_id = $3",
    )
    .bind(fx.ws)
    .bind(fx.assignee)
    .bind(msg3)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(inbox_after_replay, 1);
    let inbox_events_after_replay: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'inbox_item.created' \
            AND payload->'data'->'payload'->>'member_id' = $2 \
            AND payload->'data'->'payload'->>'item_id' = $3",
    )
    .bind(fx.ws)
    .bind(&assignee_upper)
    .bind(&inbox_item_id_upper)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        inbox_events_after_replay, 1,
        "replaying inbox helper emits 0 extra inbox_item.created events"
    );
    let db_props3_after_replay: Value =
        sqlx::query_scalar("SELECT props FROM message WHERE workspace_id = $1 AND id = $2")
            .bind(fx.ws)
            .bind(msg3)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        db_props3_after_replay, outbox_props3,
        "replaying inbox helper leaves message.props identical to outbox payload"
    );
    let mention_count_after_replay: i32 = sqlx::query_scalar(
        "SELECT COALESCE( \
           (SELECT mention_count FROM read_state \
             WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3), \
           0)",
    )
    .bind(fx.ws)
    .bind(fx.channel)
    .bind(fx.assignee)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(mention_count_after_replay, 0);

    // Sibling address was never lowered and passes 3 runs cleanly.
    for i in 0..3 {
        let (_, _, _, d) = dispatch_one_signal(&app, &fx, addr_sibling, &format!("sib-{i}")).await;
        assert!(matches!(d, SignalDispatch::CreateRun { .. }));
    }

    // Info-severity address stays silent (0 inbox items) when paused by ceiling.
    let (_, _, _, info1) = dispatch_one_signal(&app, &fx, addr_info, "info-1").await;
    let (info_sig2, info_msg2, _, info2) =
        dispatch_one_signal(&app, &fx, addr_info, "info-2").await;
    assert!(matches!(info1, SignalDispatch::CreateRun { .. }));
    assert_eq!(
        info2,
        SignalDispatch::HoldJob(SignalLimitHit::AddressHourly)
    );
    let info_status: String = sqlx::query_scalar(
        "SELECT status FROM signal_state WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(fx.ws)
    .bind(info_sig2)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(info_status, "paused");
    let info_inbox: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND message_id = $2",
    )
    .bind(fx.ws)
    .bind(info_msg2)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(info_inbox, 0, "info severity stays silent");
    let forged_info = with_tenant_tx(&app, fx.ws, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO inbox_item \
                   (workspace_id, member_id, kind, reasons, channel_id, message_id, seq, \
                    actor_member_id, created_at) \
                 SELECT workspace_id, $2, 'mention', ARRAY['mention']::text[], \
                        channel_id, id, seq, author_member_id, created_at \
                   FROM message WHERE id = $1",
            )
            .bind(info_msg2)
            .bind(fx.assignee)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect_err("info-severity signal must be refused by inbox_item integrity guard");
    assert_eq!(
        db_sqlstate(&forged_info).as_deref(),
        Some("23514"),
        "expected check_violation for info-severity inbox_item: {forged_info:?}"
    );

    // Concurrent last two deliveries on addr_race (limit = 2, 1 past run): 2nd wins, 3rd pauses.
    seed_past_signal_runs(&su, &fx, addr_race, "5 minutes", 1).await;
    let (race_msg1, race_seq1) = seed_signal_message_for_race(&su, &fx, addr_race).await;
    let (race_msg2, race_seq2) = seed_signal_message_for_race(&su, &fx, addr_race).await;
    let (tx1, _, d_first) = begin_dispatch_tx(
        app.clone(),
        fx.ws,
        fx.channel,
        fx.service,
        fx.agent,
        addr_race,
        race_msg1,
        race_seq1,
        "race-a".into(),
    )
    .await;
    assert!(matches!(d_first, SignalDispatch::CreateRun { .. }));
    let second_fut = begin_dispatch_tx(
        app.clone(),
        fx.ws,
        fx.channel,
        fx.service,
        fx.agent,
        addr_race,
        race_msg2,
        race_seq2,
        "race-b".into(),
    );
    tokio::pin!(second_fut);
    let waited = tokio::select! {
        (_, _, early) = &mut second_fut => panic!("second did not wait on lock: {early:?}"),
        waited = someone_waits_for_advisory(&su) => waited,
    };
    assert!(waited);
    tx1.commit().await.unwrap();
    let (tx2, race_sig2, d_second) = tokio::time::timeout(Duration::from_secs(10), second_fut)
        .await
        .expect("second completes after commit");
    tx2.commit().await.unwrap();
    assert_eq!(
        d_second,
        SignalDispatch::HoldJob(SignalLimitHit::AddressHourly)
    );
    let race_status: String = sqlx::query_scalar(
        "SELECT status FROM signal_state WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(fx.ws)
    .bind(race_sig2)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(race_status, "paused");
    let race_inbox: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND member_id = $2 AND message_id = $3",
    )
    .bind(fx.ws)
    .bind(fx.assignee)
    .bind(race_msg2)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(race_inbox, 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn agent_daily_sixty_ceiling_across_addresses_races_cleanly_and_pauses_with_one_inbox_item() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(4).await;

    // Sample 2 (separate workspace): agent daily 60 ceiling across 3 addresses + concurrent last 2.
    let fx = seed_dispatch_fixture(&su, "lim-ag60", 3).await;
    // Seed an existing read_state row so we also verify mention_count is never bumped on UPDATE.
    sqlx::query(
        "INSERT INTO read_state \
           (workspace_id, channel_id, member_id, last_read_seq, last_read_at, mention_count) \
         VALUES ($1, $2, $3, 0, now(), 0)",
    )
    .bind(fx.ws)
    .bind(fx.channel)
    .bind(fx.assignee)
    .execute(&su)
    .await
    .unwrap();
    let [a1, a2, a3] = [fx.addresses[0], fx.addresses[1], fx.addresses[2]];
    seed_past_signal_runs(&su, &fx, a1, "2 hours", 29).await;
    seed_past_signal_runs(&su, &fx, a2, "2 hours", 29).await;
    seed_past_signal_runs(&su, &fx, a3, "2 hours", 1).await;

    let (ag_msg1, ag_seq1) = seed_signal_message_for_race(&su, &fx, a2).await;
    let (held_msg, ag_seq2) = seed_signal_message_for_race(&su, &fx, a3).await;
    let (tx1, _, d1) = begin_dispatch_tx(
        app.clone(),
        fx.ws,
        fx.channel,
        fx.service,
        fx.agent,
        a2,
        ag_msg1,
        ag_seq1,
        "ag60-1".into(),
    )
    .await;
    assert!(matches!(d1, SignalDispatch::CreateRun { .. }));

    let second_fut = begin_dispatch_tx(
        app.clone(),
        fx.ws,
        fx.channel,
        fx.service,
        fx.agent,
        a3,
        held_msg,
        ag_seq2,
        "ag60-2".into(),
    );
    tokio::pin!(second_fut);
    let waited = tokio::select! {
        (_, _, early) = &mut second_fut => panic!("second did not wait on agent lock: {early:?}"),
        waited = someone_waits_for_advisory(&su) => waited,
    };
    assert!(waited);
    tx1.commit().await.unwrap();
    let (tx2, held_sig, d2) = tokio::time::timeout(Duration::from_secs(10), second_fut)
        .await
        .expect("second completes after commit");
    tx2.commit().await.unwrap();
    assert_eq!(d2, SignalDispatch::HoldJob(SignalLimitHit::AgentDaily));

    let total_runs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run ar JOIN webhook_receipt wr \
            ON wr.workspace_id = ar.workspace_id AND wr.message_id = ar.trigger_message_id \
          WHERE ar.workspace_id = $1",
    )
    .bind(fx.ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(total_runs, 60, "59 + 1 = 60, never 61");

    let held_jobs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job' \
            AND payload->'signal'->>'id' = $2",
    )
    .bind(fx.ws)
    .bind(held_sig.to_string())
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(held_jobs, 0, "held 61st signal creates 0 agent_job rows");

    let held_status: String = sqlx::query_scalar(
        "SELECT status FROM signal_state WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(fx.ws)
    .bind(held_sig)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(held_status, "paused");

    let inbox_assignee: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND member_id = $2 AND message_id = $3",
    )
    .bind(fx.ws)
    .bind(fx.assignee)
    .bind(held_msg)
    .fetch_one(&su)
    .await
    .unwrap();
    let inbox_bystander: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND member_id = $2 AND message_id = $3",
    )
    .bind(fx.ws)
    .bind(fx.bystander)
    .bind(held_msg)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(inbox_assignee, 1);
    assert_eq!(inbox_bystander, 0);
    let held_props: Value =
        sqlx::query_scalar("SELECT props FROM message WHERE workspace_id = $1 AND id = $2")
            .bind(fx.ws)
            .bind(held_msg)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(
        held_props.get("mention_member_ids").is_none(),
        "held 61st signal message must remain untouched: {held_props}"
    );
    let ag60_mention_count: i32 = sqlx::query_scalar(
        "SELECT mention_count FROM read_state \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(fx.ws)
    .bind(fx.channel)
    .bind(fx.assignee)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        ag60_mention_count, 0,
        "pre-existing read_state.mention_count must not increase on paused signal"
    );
}
