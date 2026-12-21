//! #7761 (ADR-0235 D2 · D4 · D8 · ADR-0229 R79 · R80): separate admin confirmations for
//! off-server payload egress and non-per-request tool restriction on incoming webhook addresses.

mod common;

use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::WebhookSettings;
use momo_server::routes::webhook_ingress::{
    address_gate_state, remaining_checks_for_ingress_in_tx,
};
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use momo_webhook::{
    canonical_signature_base, decide_signal_job_in_tx, execution_site_confirmed_for_target_in_tx,
    ingress_signature, load_native_ingress, load_url_token_ingress, token_hash, RemainingChecks,
    SignalAddress, SignalCheck, SignalDispatch, COHOSTED_HERMES_BASE_URL,
};
use serde_json::{json, Value};
use uuid::Uuid;

const INGRESS_KEY: &str = "wh-exec-site-in";
const OUTBOUND_KEY: &str = "wh-exec-site-out";

async fn seed_person(su: &PgPool, ws: Uuid, role: &str) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let email = format!("{id}@exec.test");
    sqlx::query("INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1,$2,'human',$3,$3)")
        .bind(id).bind(ws).bind(id.to_string()).execute(su).await.unwrap();
    sqlx::query("INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1,$2,$3::membership_role)")
        .bind(ws).bind(id).bind(role).execute(su).await.unwrap();
    sqlx::query("INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) VALUES ($1,$2,$3,true,momo_password_hash($4))")
        .bind(id).bind(ws).bind(&email).bind(TEST_PASSWORD).execute(su).await.unwrap();
    (id, email)
}

async fn seed_agent(su: &PgPool, ws: Uuid, channel: Uuid, owner: Uuid, kind: &str) -> Uuid {
    let id = Uuid::new_v4();
    let handle = format!("ag-{}", id.simple());
    sqlx::query("INSERT INTO member (id, workspace_id, kind, status, display_name, handle) VALUES ($1,$2,'agent','active',$3,$3)")
        .bind(id).bind(ws).bind(&handle).execute(su).await.unwrap();
    let (model, base_url, cfg) = match kind {
        "hosted" => (
            "hosted-agent",
            "https://hosted-agent.invalid/disabled",
            json!({"execution_mode": "hosted_dial_in"}),
        ),
        "hermes" => ("hermes-agent", COHOSTED_HERMES_BASE_URL, json!({})),
        _ => ("test-model", "http://127.0.0.1:9/v1", json!({})),
    };
    sqlx::query("INSERT INTO agent (member_id, workspace_id, model, base_url, config) VALUES ($1,$2,$3,$4,$5)")
        .bind(id).bind(ws).bind(model).bind(base_url).bind(cfg).execute(su).await.unwrap();
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id, role) VALUES ($1,$2,$3,'member')")
        .bind(ws).bind(channel).bind(id).execute(su).await.unwrap();
    if kind == "hosted" {
        let hc_id = Uuid::new_v4();
        let tok_id = Uuid::new_v4();
        sqlx::query("INSERT INTO hosted_agent_connection (id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, detected_by, approved_channel_ids, approved_scopes, created_by) VALUES ($1,$2,$3,'detected',now(),now(),$4,ARRAY[$5]::uuid[],ARRAY['agent:port:connect']::text[],$4)")
            .bind(hc_id).bind(ws).bind(id).bind(owner).bind(channel).execute(su).await.unwrap();
        sqlx::query("INSERT INTO token (id, workspace_id, kind, credential_class, hosted_connection_id, actor_member_id, audience, token_hash, scopes, label) VALUES ($1,$2,'agent_bearer','hosted_active',$3,$4,'/v1/mcp/agent-port',digest($5::text,'sha256'),ARRAY['agent:port:connect']::text[],'hc')")
            .bind(tok_id).bind(ws).bind(hc_id).bind(id).bind(format!("hc-{}", hc_id.simple())).execute(su).await.unwrap();
        sqlx::query("UPDATE hosted_agent_connection SET status='active', confirmed_by=$2, confirmed_at=now(), proved_by=$2, proved_at=now(), active_token_id=$3 WHERE id=$1")
            .bind(hc_id).bind(owner).bind(tok_id).execute(su).await.unwrap();
    }
    id
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn webhook_execution_site_confirmations_enforce_roles_matrix_spoofing_and_rls() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let ws = Uuid::new_v4();
    let other_ws = Uuid::new_v4();
    for (id, slug) in [
        (ws, format!("exec-{ws}")),
        (other_ws, format!("other-{other_ws}")),
    ] {
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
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
        (pub_ch, ws, "public", "pub-sig", owner_id),
        (priv_ch, ws, "private", "priv-sig", owner_id),
        (other_ch, other_ws, "public", "other-sig", stranger_id),
    ] {
        sqlx::query("INSERT INTO channel (id, workspace_id, kind, name, created_by) VALUES ($1,$2,$3::channel_kind,$4,$5)")
            .bind(cid).bind(w).bind(kind).bind(name).bind(creator).execute(&su).await.unwrap();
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
        (priv_ch, owner_id, "admin"), // admin_id is deliberately OUTSIDE priv_ch
    ] {
        sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id, role) VALUES ($1,$2,$3,$4::membership_role)")
            .bind(ws).bind(cid).bind(mid).bind(role).execute(&su).await.unwrap();
    }

    let hosted1 = seed_agent(&su, ws, pub_ch, owner_id, "hosted").await;
    let hosted2 = seed_agent(&su, ws, pub_ch, owner_id, "hosted").await;
    let hermes = seed_agent(&su, ws, pub_ch, owner_id, "hermes").await;
    let managed = seed_agent(&su, ws, pub_ch, owner_id, "managed").await;
    let priv_agent = seed_agent(&su, ws, priv_ch, owner_id, "hosted").await;
    let other_agent = seed_agent(&su, other_ws, other_ch, stranger_id, "managed").await;

    let ag_secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let ag_tok = format!("momo_agent_v1.{ws}.{ag_secret}");
    sqlx::query("INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, token_hash, scopes, label) VALUES ($1,'agent_bearer',$2,NULL,digest($3::text,'sha256'),ARRAY['messages:write']::text[],'a')")
        .bind(ws).bind(managed).bind(&ag_tok).execute(&su).await.unwrap();

    let state = AppState::new(app.clone(), TEST_JWT_SECRET.into(), DEFAULT_REALTIME_URL)
        .with_webhook(WebhookSettings {
            ingress_master_key: INGRESS_KEY.into(),
            outbound_master_key: OUTBOUND_KEY.into(),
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
    let raw_c: Value = http
        .post(&coll)
        .bearer_auth(&owner)
        .json(&json!({"channelId": pub_ch, "mode": "raw_json", "label": "Raw Exec"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let raw_id = raw_c["installation"]["id"].as_str().unwrap().to_string();
    let raw_url = raw_c["url"].as_str().unwrap().to_string();
    let raw_token = raw_url.strip_prefix("/hooks/").unwrap().to_string();

    let nat_c: Value = http
        .post(&coll)
        .bearer_auth(&owner)
        .json(&json!({"channelId": pub_ch, "mode": "native", "label": "Nat Exec"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let nat_id: Uuid = nat_c["installation"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let nat_key_id: Uuid = nat_c["keyId"].as_str().unwrap().parse().unwrap();
    let nat_secret = nat_c["secret"].as_str().unwrap().to_string();

    let priv_c: Value = http
        .post(&coll)
        .bearer_auth(&owner)
        .json(&json!({"channelId": priv_ch, "mode": "raw_json", "label": "Priv Exec"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let priv_id = priv_c["installation"]["id"].as_str().unwrap().to_string();
    assert_eq!(
        http.patch(format!("{coll}/{priv_id}"))
            .bearer_auth(&owner)
            .json(&json!({"assignedAgentId": priv_agent, "automationStage": "notify_only"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    // AC-1: non-admin roles 403; outside workspace admin on private channel 404 + 0 DB changes.
    for (tok, label) in [
        (&ch_admin, "ch_admin"),
        (&member, "member"),
        (&guest, "guest"),
        (&ag_tok, "agent"),
    ] {
        let r = http
            .patch(format!("{coll}/{raw_id}"))
            .bearer_auth(tok)
            .json(&json!({"confirmExternalPayload": true}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403, "{label} must be refused");
    }
    let outside = http
        .patch(format!("{coll}/{priv_id}"))
        .bearer_auth(&admin)
        .json(&json!({"confirmExternalPayload": true, "confirmUnrestrictedTools": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        outside.status(),
        404,
        "outside admin must get 404 on private channel"
    );
    let priv_confirmed: (bool, bool) = sqlx::query_as(
        "SELECT external_payload_confirmed_at IS NOT NULL, unrestricted_tools_confirmed_at IS NOT NULL \
           FROM webhook_installation WHERE id = $1::uuid",
    )
    .bind(&priv_id).fetch_one(&su).await.unwrap();
    assert_eq!(
        priv_confirmed,
        (false, false),
        "private channel row must stay untouched"
    );

    // Confirming without an assigned agent returns 400 execution_site_confirmation_requires_agent.
    let no_agent = http
        .patch(format!("{coll}/{raw_id}"))
        .bearer_auth(&admin)
        .json(&json!({"confirmExternalPayload": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(no_agent.status(), 400);
    assert_eq!(
        no_agent.json::<Value>().await.unwrap()["error"]["code"],
        "execution_site_confirmation_requires_agent"
    );

    // Assign external agent hosted1 in notify_only, then seed pre-existing open_work (#7987).
    for id in [&raw_id, &nat_id.to_string()] {
        let r = http
            .patch(format!("{coll}/{id}"))
            .bearer_auth(&admin)
            .json(&json!({"assignedAgentId": hosted1, "automationStage": "notify_only"}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        sqlx::query(
            "UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1::uuid",
        )
        .bind(id)
        .execute(&su)
        .await
        .unwrap();
    }

    let eval_raw = || {
        let app = app.clone();
        let h = token_hash(&raw_token);
        async move {
            momo_db::with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    let target = load_url_token_ingress(conn, ws, &h)
                        .await?
                        .expect("raw target");
                    let exec_ok =
                        execution_site_confirmed_for_target_in_tx(conn, ws, &target).await?;
                    let live_checks =
                        remaining_checks_for_ingress_in_tx(conn, ws, &target, None).await?;
                    let isolated_checks = RemainingChecks {
                        assignee_person_valid: true,
                        execution_site_confirmed: exec_ok,
                        switches_on: false,
                        group_idle: false,
                    };
                    let gate = address_gate_state(&target);
                    let at = SignalAddress {
                        workspace_id: ws,
                        address_id: target.installation_id,
                        channel_id: target.channel_id,
                    };
                    let isolated =
                        decide_signal_job_in_tx(conn, at, &gate, isolated_checks).await?;
                    let live = decide_signal_job_in_tx(conn, at, &gate, live_checks).await?;
                    Ok((exec_ok, isolated, live, live_checks))
                })
            })
            .await
            .unwrap()
        }
    };
    let msg_count = || {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, i64>("SELECT count(*)::bigint FROM message WHERE workspace_id=$1 AND channel_id=$2 AND type='text'")
                .bind(ws).bind(pub_ch).fetch_one(&su).await.unwrap()
        }
    };
    let run_count = || {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*)::bigint FROM agent_run WHERE workspace_id=$1",
            )
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap()
        }
    };

    // AC-2 · AC-3 · 검수: all 4 combinations on the SAME external-agent address + channel post stays alive.
    let cases = [
        (false, false, false, SignalCheck::ExecutionSite),
        (true, false, false, SignalCheck::ExecutionSite),
        (false, true, false, SignalCheck::ExecutionSite),
        (true, true, true, SignalCheck::Switches),
    ];
    for (idx, (ext, tools, want_exec_ok, want_isolated_block)) in cases.into_iter().enumerate() {
        let updated: Value = http
            .patch(format!("{coll}/{raw_id}"))
            .bearer_auth(&owner)
            .json(&json!({"confirmExternalPayload": ext, "confirmUnrestrictedTools": tools}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(updated["installation"]["externalPayloadConfirmed"], ext);
        assert_eq!(updated["installation"]["unrestrictedToolsConfirmed"], tools);

        let (exec_ok, isolated, live, live_checks) = eval_raw().await;
        assert_eq!(exec_ok, want_exec_ok, "case ({ext}, {tools})");
        assert_eq!(
            isolated,
            SignalDispatch::Blocked(want_isolated_block),
            "case ({ext}, {tools})"
        );
        assert!(
            live_checks.assignee_person_valid
                && !live_checks.switches_on
                && !live_checks.group_idle
        );
        assert_eq!(
            live,
            SignalDispatch::Blocked(want_isolated_block),
            "case ({ext}, {tools})"
        );

        let before = msg_count().await;
        let post = http
            .post(format!("{base}{raw_url}"))
            .json(&json!({"title": format!("signal-case-{idx}")}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            post.status(),
            201,
            "channel post must still succeed for ({ext}, {tools})"
        );
        assert_eq!(msg_count().await, before + 1);
        assert_eq!(run_count().await, 0);
    }

    // Reassigning to hosted2 resets confirmations; co-hosted Hermes needs tools only; SharedRunner needs neither.
    let swapped: Value = http
        .patch(format!("{coll}/{raw_id}"))
        .bearer_auth(&owner)
        .json(&json!({"assignedAgentId": hosted2, "automationStage": "notify_only"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    sqlx::query(
        "UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1::uuid",
    )
    .bind(&raw_id)
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(swapped["installation"]["externalPayloadConfirmed"], false);
    assert_eq!(swapped["installation"]["unrestrictedToolsConfirmed"], false);
    assert!(!eval_raw().await.0);

    // AC-4: delivery body spoofing (raw_json + native) yields 0 confirmation passes and 0 runs.
    let spoof_raw = http
        .post(format!("{base}{raw_url}"))
        .json(&json!({
            "title": "spoof-raw",
            "confirmExternalPayload": true,
            "confirmUnrestrictedTools": true,
            "externalPayloadConfirmed": true,
            "unrestrictedToolsConfirmed": true,
            "executionSiteConfirmed": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(spoof_raw.status(), 201);
    assert!(
        !eval_raw().await.0,
        "raw_json body must not satisfy execution-site check"
    );

    let nat_body = serde_json::to_vec(&json!({
        "text": "spoof-native",
        "metadata": {
            "confirmExternalPayload": "true",
            "confirmUnrestrictedTools": "true",
            "externalPayloadConfirmed": "true",
            "unrestrictedToolsConfirmed": "true",
            "executionSiteConfirmed": "true"
        }
    }))
    .unwrap();
    let ts = chrono::Utc::now().timestamp().to_string();
    let deliv = format!("d-{}", Uuid::new_v4().simple());
    let sha = momo_webhook::sha256_hex(&nat_body);
    let sig = ingress_signature(
        &nat_secret,
        &canonical_signature_base(ws, nat_id, &ts, &deliv, &sha),
    );
    let spoof_nat = http
        .post(format!("{base}/v1/webhooks/{ws}/{nat_id}"))
        .header("content-type", "application/json")
        .header("x-momo-signature-version", "v1")
        .header("x-momo-key-id", nat_key_id.to_string())
        .header("x-momo-timestamp", &ts)
        .header("x-momo-delivery-id", &deliv)
        .header("x-momo-signature", &sig)
        .body(nat_body)
        .send()
        .await
        .unwrap();
    assert_eq!(spoof_nat.status(), 201);
    let nat_msg_id: Uuid = spoof_nat.json::<Value>().await.unwrap()["messageId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let nat_props: Value = sqlx::query_scalar("SELECT props FROM message WHERE id = $1")
        .bind(nat_msg_id)
        .fetch_one(&su)
        .await
        .unwrap();
    for key in [
        "confirmExternalPayload",
        "confirmUnrestrictedTools",
        "externalPayloadConfirmed",
        "unrestrictedToolsConfirmed",
        "executionSiteConfirmed",
    ] {
        assert!(
            nat_props.get(key).is_none(),
            "spoofed key {key} must be stripped: {nat_props}"
        );
    }
    let nat_exec_ok: bool = momo_db::with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let target = load_native_ingress(conn, ws, nat_id, nat_key_id)
                .await?
                .expect("nat target");
            execution_site_confirmed_for_target_in_tx(conn, ws, &target).await
        })
    })
    .await
    .unwrap();
    assert!(
        !nat_exec_ok,
        "native body must not satisfy execution-site check"
    );
    assert_eq!(run_count().await, 0);

    // Co-hosted Hermes: payload stays on server, tools cannot be restricted per request.
    assert_eq!(
        http.patch(format!("{coll}/{raw_id}")).bearer_auth(&owner)
            .json(&json!({"assignedAgentId": hermes, "automationStage": "notify_only", "confirmExternalPayload": true, "confirmUnrestrictedTools": false}))
            .send().await.unwrap().status(),
        200
    );
    sqlx::query(
        "UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1::uuid",
    )
    .bind(&raw_id)
    .execute(&su)
    .await
    .unwrap();
    assert!(
        !eval_raw().await.0,
        "Hermes without tool confirmation must stay closed"
    );
    assert_eq!(
        http.patch(format!("{coll}/{raw_id}"))
            .bearer_auth(&owner)
            .json(&json!({"confirmExternalPayload": false, "confirmUnrestrictedTools": true}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert!(
        eval_raw().await.0,
        "Hermes with tool confirmation passes execution-site check"
    );

    // Managed SharedRunner: neither confirmation is required.
    assert_eq!(
        http.patch(format!("{coll}/{raw_id}"))
            .bearer_auth(&owner)
            .json(&json!({"assignedAgentId": managed, "automationStage": "notify_only"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert!(
        eval_raw().await.0,
        "SharedRunner requires neither confirmation"
    );

    // AC-5: DB CHECK constraints, cross-workspace composite FKs, and FORCE RLS read/write 0 rows.
    for bad_sql in [
        "UPDATE webhook_installation SET external_payload_confirmed_at = now(), external_payload_confirmed_by = NULL WHERE id = $1::uuid",
        "UPDATE webhook_installation SET external_payload_confirmed_at = NULL, external_payload_confirmed_by = $2 WHERE id = $1::uuid",
        "UPDATE webhook_installation SET unrestricted_tools_confirmed_at = now(), unrestricted_tools_confirmed_by = NULL WHERE id = $1::uuid",
        "UPDATE webhook_installation SET unrestricted_tools_confirmed_at = NULL, unrestricted_tools_confirmed_by = $2 WHERE id = $1::uuid",
    ] {
        let mut q = sqlx::query(bad_sql).bind(&raw_id);
        if bad_sql.contains("$2") {
            q = q.bind(owner_id);
        }
        let err = q.execute(&su).await.unwrap_err();
        assert_eq!(err.as_database_error().and_then(|e| e.code()).as_deref(), Some("23514"), "{bad_sql}");
    }
    for (fk_sql, foreign_id) in [
        ("UPDATE webhook_installation SET external_payload_confirmed_at = now(), external_payload_confirmed_by = $2 WHERE id = $1::uuid", stranger_id),
        ("UPDATE webhook_installation SET unrestricted_tools_confirmed_at = now(), unrestricted_tools_confirmed_by = $2 WHERE id = $1::uuid", stranger_id),
        ("UPDATE webhook_installation SET execution_site_confirmed_agent_id = $2 WHERE id = $1::uuid", other_agent),
    ] {
        let err = sqlx::query(fk_sql).bind(&raw_id).bind(foreign_id).execute(&su).await.unwrap_err();
        assert_eq!(err.as_database_error().and_then(|e| e.code()).as_deref(), Some("23503"), "{fk_sql}");
    }

    let (foreign_read, foreign_updated): (i64, u64) = momo_db::with_tenant_tx(&app, other_ws, {
        let rid = raw_id.clone();
        move |conn| {
            Box::pin(async move {
                let n: i64 = sqlx::query_scalar("SELECT count(*)::bigint FROM webhook_installation WHERE id = $1::uuid")
                    .bind(&rid).fetch_one(&mut *conn).await?;
                let u = sqlx::query("UPDATE webhook_installation SET external_payload_confirmed_at = now(), external_payload_confirmed_by = $2 WHERE id = $1::uuid")
                    .bind(&rid).bind(stranger_id).execute(&mut *conn).await?.rows_affected();
                Ok((n, u))
            })
        }
    }).await.unwrap();
    assert_eq!(
        (foreign_read, foreign_updated),
        (0, 0),
        "foreign workspace must read 0 and update 0 rows"
    );

    let own_read: i64 = momo_db::with_tenant_tx(&app, ws, {
        let rid = raw_id.clone();
        move |conn| {
            Box::pin(async move {
                Ok(sqlx::query_scalar(
                    "SELECT count(*)::bigint FROM webhook_installation WHERE id = $1::uuid",
                )
                .bind(&rid)
                .fetch_one(&mut *conn)
                .await?)
            })
        }
    })
    .await
    .unwrap();
    assert_eq!(own_read, 1, "owning workspace control must see its row");
}
