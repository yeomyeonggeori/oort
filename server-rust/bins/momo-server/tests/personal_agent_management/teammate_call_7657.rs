//! ADR-0229 R07/R08. Exercise real send, work, delegation and gateway paths.
use super::*;
use momo_agent::teammate_call::server::{self, Entry};
use momo_agent::{create_agent_run_in_tx, A2aLimits, NewAgentRun, RunTrigger};
use momo_agent_worker::a2a::{route_a2a_mentions_in_tx, A2aSend};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_server::config::{AgentGatewayMode, AgentGatewaySettings};

const GATEWAY: &str = "test-7657-gateway-204813bd8f2347f7";
const ACTION: &str = "agent.teammate_call.changed";

struct Rig {
    su: PgPool,
    app: PgPool,
    http: reqwest::Client,
    api: String,
    ws: Uuid,
    ch: Uuid,
    owner: Uuid,
    agent: Uuid,
    handle: String,
    jwt: String,
}

impl Rig {
    async fn new() -> Self {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = role_pool("momo_app", &momo_app_password()).await;
        let ws = seed_workspace(&su, "calls").await;
        let (owner, email) = seed_human(&su, ws, "member", "주인", "holder").await;
        let ch = seed_channel(&su, ws, "calls", owner).await;
        let (agent, handle) = seed_personal_key_agent(
            &su,
            ws,
            "helper",
            "개인비서",
            "personal-model",
            owner,
            json!({}),
        )
        .await;
        for id in [owner, agent] {
            join_channel(&su, ws, ch, id, "member").await;
        }
        sqlx::query(
            "UPDATE agent SET max_concurrent_runs=40, thread_reply_wake=true WHERE member_id=$1",
        )
        .bind(agent)
        .execute(&su)
        .await
        .unwrap();
        let state = AppState::new(
            app.clone(),
            common::TEST_JWT_SECRET.to_owned(),
            common::DEFAULT_REALTIME_URL.to_owned(),
        )
        .with_rate_limit(RateLimitConfig {
            per_ip_limit: 0,
            claim_per_ip_limit: 0,
            ..Default::default()
        })
        .with_agent_gateway(AgentGatewaySettings {
            mode: AgentGatewayMode::Gateway,
            secret: GATEWAY.to_owned(),
            allow_legacy_secret: true,
        });
        let base = common::serve_state_with_connect_info(state).await;
        let http = reqwest::Client::new();
        let jwt = login(&http, &base, ws, &email).await;
        let api = format!("{base}/v1/workspaces/{ws}");
        Self {
            su,
            app,
            http,
            api,
            ws,
            ch,
            owner,
            agent,
            handle,
            jwt,
        }
    }

    async fn human(&self, role: &str) -> (Uuid, String) {
        let (id, email) = seed_human(&self.su, self.ws, role, role, role).await;
        join_channel(&self.su, self.ws, self.ch, id, role).await;
        let base = self.api.split("/v1/").next().unwrap();
        (id, login(&self.http, base, self.ws, &email).await)
    }

    async fn setting(&self, agent: Uuid, jwt: &str, value: Option<bool>) -> (u16, Value) {
        let url = format!("{}/personal-agents/{agent}/teammate-calls", self.api);
        let request = match value {
            Some(enabled) => self.http.put(url).json(&json!({"enabled":enabled})),
            None => self.http.get(url),
        };
        let response = request.bearer_auth(jwt).send().await.unwrap();
        let status = response.status().as_u16();
        if status == 200 {
            assert_eq!(response.headers()["cache-control"], "no-store");
        }
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn set(&self, enabled: bool) {
        let expected = (200, json!({"enabled":enabled,"ownerPays":true}));
        assert_eq!(
            self.setting(self.agent, &self.jwt, Some(enabled)).await,
            expected
        );
        assert_eq!(self.setting(self.agent, &self.jwt, None).await, expected);
    }

    async fn effects(&self) -> (i64, i64, i64) {
        sqlx::query_as(
            "SELECT (SELECT count(*) FROM agent_teammate_call WHERE workspace_id=$1), \
                    (SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action=$2), \
                    (SELECT count(*) FROM agent_team_memory_notification WHERE workspace_id=$1 AND kind='teammate_call_enabled')",
        ).bind(self.ws).bind(ACTION).fetch_one(&self.su).await.unwrap()
    }

    // PostgreSQL changes xmin even for an UPDATE that writes the old value.
    async fn stored_version(&self) -> Option<String> {
        sqlx::query_scalar(
            "SELECT xmin::text FROM agent_teammate_call WHERE workspace_id=$1 AND agent_member_id=$2",
        )
        .bind(self.ws)
        .bind(self.agent)
        .fetch_optional(&self.su)
        .await
        .unwrap()
    }

    async fn axes(&self) -> (momo_agent::AgentReadAxes, Option<(Uuid, String)>) {
        let (ws, agent) = (self.ws, self.agent);
        let facts = with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                Ok(momo_agent::load_agent_read_facts_in_tx(conn, ws, &[agent])
                    .await?
                    .remove(0))
            })
        })
        .await
        .unwrap();
        (facts.axes, facts.owner)
    }

    async fn other_agent(&self, class: Option<&str>, local: bool) -> Uuid {
        let (agent, _) = seed_classified_agent(
            &self.su,
            self.ws,
            AgentSeed {
                handle_prefix: "other",
                display_name: "다른비서",
                model: "model",
                base_url: DEFAULT_AGENT_BASE_URL,
                owner: Some(self.owner),
                classification: class,
                classification_status: if class.is_some() {
                    "classified"
                } else {
                    "pending"
                },
                classification_source: class.map(|c| {
                    if c == "team" {
                        "team_registration"
                    } else {
                        "self_registration"
                    }
                }),
                co_managing_owner: None,
                invocation_scope: if local { "owner_only" } else { "workspace" },
                subscription_harness: local.then_some("codex"),
                uses_owner_key: false,
                config: if local {
                    json!({"execution_mode":"member_host"})
                } else {
                    json!({})
                },
            },
        )
        .await;
        if local {
            sqlx::query("UPDATE agent SET personal_agent=true WHERE member_id=$1")
                .bind(agent)
                .execute(&self.su)
                .await
                .unwrap();
        }
        join_channel(&self.su, self.ws, self.ch, agent, "member").await;
        agent
    }

    async fn send(&self, jwt: &str, ch: Uuid, body: &str, root: Option<Uuid>) {
        let response = self
            .http
            .post(format!("{}/channels/{ch}/messages", self.api))
            .bearer_auth(jwt)
            .json(&json!({"clientMsgId":Uuid::new_v4(),"body":body,"rootId":root}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.status().as_u16(),
            201,
            "{}",
            response.text().await.unwrap()
        );
    }

    async fn jobs(&self) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id=$1 AND partition_key=$2 AND kind='agent_job'")
            .bind(self.ws).bind(self.agent).fetch_one(&self.su).await.unwrap()
    }

    async fn claim(&self) -> Vec<Value> {
        let response = self
            .http
            .get(format!(
                "{}/agents/{}/gateway/jobs/pending",
                self.api, self.agent
            ))
            .header(momo_server::auth::GATEWAY_SECRET_HEADER, GATEWAY)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        response.json::<Value>().await.unwrap()["jobs"]
            .as_array()
            .unwrap()
            .clone()
    }
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn only_the_owner_changes_the_setting_once_and_keeps_the_same_axes() {
    let mut r = Rig::new().await;
    let (admin, admin_jwt) = r.human("admin").await;
    let (member, member_jwt) = r.human("member").await;
    let (guest, guest_jwt) = r.human("guest").await;
    let (operator, email) = seed_human(&r.su, r.ws, "member", "운영", "operator").await;
    verify_human_email(&r.su, r.ws, operator).await;
    let base = start_test_server_with_surfaces(r.app.clone(), vec![email.clone()]).await;
    let operator_jwt = login(&r.http, &base, r.ws, &email).await;
    r.api = format!("{base}/v1/workspaces/{}", r.ws);
    let agent_url = format!("{}/agents/{}", r.api, r.agent);
    let credential = r
        .http
        .post(format!("{agent_url}/credentials"))
        .bearer_auth(&r.jwt)
        .json(&json!({"scopes":["messages:write"]}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let agent_token = credential["token"].as_str().expect("agent bearer");
    let actors = [
        (admin, admin_jwt.as_str()),
        (member, &member_jwt),
        (guest, &guest_jwt),
        (r.agent, agent_token),
        (operator, &operator_jwt),
    ];
    let (ws, agent, owner) = (r.ws, r.agent, r.owner);
    sqlx::query("INSERT INTO agent_team_memory_grant (workspace_id,agent_member_id,granted_by_member_id,granted_at) VALUES ($1,$2,$3,now())")
        .bind(ws).bind(agent).bind(admin).execute(&r.su).await.unwrap();
    let before = r.axes().await;
    assert_eq!(
        before.0.classification,
        Some(momo_agent::AgentClassification::Personal)
    );
    assert_eq!(
        before.0.invocation_scope,
        momo_agent::AgentInvocationScope::OwnerOnly
    );
    assert_eq!(before.1.as_ref().unwrap().0, owner);
    assert_eq!(
        r.setting(agent, &r.jwt, None).await,
        (200, json!({"enabled":false,"ownerPays":true}))
    );
    for enabled in [true, false] {
        let effects = r.effects().await;
        let version = r.stored_version().await;
        let mut leaked = Vec::new();
        for (actor, _) in actors {
            // Test the owner check independently of token and route filters.
            let accepted = with_tenant_tx(&r.app, ws, move |conn| {
                Box::pin(async move {
                    Ok(server::setting_in_tx(conn, ws, agent, actor, Some(enabled))
                        .await?
                        .is_some())
                })
            })
            .await
            .unwrap();
            if accepted {
                leaked.push(actor);
            }
        }
        assert!(leaked.is_empty(), "non-owners accepted: {leaked:?}");
        for (_, token) in actors {
            for value in [Some(enabled), None] {
                let (status, _) = r.setting(agent, token, value).await;
                assert!(
                    matches!(status, 401 | 403 | 404),
                    "unexpected response {status}"
                );
            }
        }
        assert_eq!(r.effects().await, effects);
        assert_eq!(r.stored_version().await, version);
        r.set(enabled).await;
        let changed = r.stored_version().await;
        assert_ne!(changed, version);
        r.set(enabled).await;
        assert_eq!(r.stored_version().await, changed);
        assert_eq!(r.axes().await, before);
        assert_eq!(r.effects().await, (1, if enabled { 1 } else { 2 }, 1));
        if enabled {
            for request in [
                r.http.patch(&agent_url).json(&json!({"displayName":"새이름"})),
                r.http.put(format!("{agent_url}/profile")).json(&json!({"instructions":"수정","enabledTools":[],"triggers":{"mention":true}})),
                r.http.put(format!("{agent_url}/profile")).json(&json!({"instructions":"그대로","modelPref":"personal-model","enabledTools":[],"triggers":{"mention":true}})),
                r.http.post(format!("{agent_url}/credentials")).json(&json!({"scopes":["messages:write"]})),
            ] {
                assert_eq!(request.bearer_auth(&admin_jwt).send().await.unwrap().status().as_u16(), 403);
            }
        }
    }
    sqlx::query(
        "UPDATE workspace_membership SET role='guest' WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(ws)
    .bind(owner)
    .execute(&r.su)
    .await
    .unwrap();
    assert_eq!(r.setting(agent, &r.jwt, Some(true)).await.0, 404);
    sqlx::query("DELETE FROM workspace_membership WHERE workspace_id=$1 AND member_id=$2")
        .bind(ws)
        .bind(owner)
        .execute(&r.su)
        .await
        .unwrap();
    assert!(matches!(
        r.setting(agent, &r.jwt, Some(true)).await.0,
        401 | 403 | 404
    ));
    assert_eq!(r.effects().await, (1, 2, 1));
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn closed_targets_and_team_key_billing_and_tenant_isolation() {
    let r = Rig::new().await;
    let (hosted, _) = seed_personal_hosted_agent(&r.su, r.ws, "hosted", "연결", r.owner).await;
    for agent in [
        hosted,
        r.other_agent(Some("team"), false).await,
        r.other_agent(None, false).await,
        r.other_agent(Some("personal"), true).await,
    ] {
        let (status, body) = r.setting(agent, &r.jwt, Some(true)).await;
        assert_eq!(status, 404);
        assert_eq!(body["error"]["code"], "server_teammate_call_unavailable");
        assert_eq!(r.effects().await, (0, 0, 0));
    }
    let agent = r.other_agent(Some("personal"), false).await;
    for value in [Some(true), None] {
        assert_eq!(
            r.setting(agent, &r.jwt, value).await,
            (200, json!({"enabled":true,"ownerPays":false}))
        );
    }
    let ws = r.ws;
    let foreign = seed_workspace(&r.su, "foreign").await;
    for (tenant, expected) in [(ws, 1_i64), (foreign, 0)] {
        let count: i64 = with_tenant_tx(&r.app,tenant,move |conn| Box::pin(async move {
            Ok(sqlx::query_scalar("SELECT count(*) FROM agent_teammate_call WHERE workspace_id=$1 AND agent_member_id=$2")
                .bind(ws).bind(agent).fetch_one(conn).await?)
        })).await.unwrap();
        assert_eq!(count, expected);
    }
    let (target, owner) = (r.agent, r.owner);
    let denied = with_tenant_tx(&r.app,foreign,move |conn| Box::pin(async move {
        sqlx::query("INSERT INTO agent_teammate_call (workspace_id,agent_member_id,owner_member_id,enabled_since) VALUES ($1,$2,$3,now())")
            .bind(ws).bind(target).bind(owner).execute(conn).await?;
        Ok(())
    })).await.unwrap_err();
    let momo_db::DbError::Sqlx(sqlx::Error::Database(error)) = denied else {
        panic!("expected RLS rejection, got {denied}");
    };
    assert_eq!(error.code().as_deref(), Some("42501"));
    assert!(error.message().contains("row-level security"));
    assert_eq!(r.effects().await, (1, 1, 0));

    // Subscription metadata on a non-device runner affects the billing
    // answer only. It does not turn on any subscription transport.
    let (subscription, _) = seed_personal_hosted_agent(&r.su, ws, "sub", "구독", owner).await;
    sqlx::query("UPDATE agent SET config='{}'::jsonb WHERE workspace_id=$1 AND member_id=$2")
        .bind(ws)
        .bind(subscription)
        .execute(&r.su)
        .await
        .unwrap();
    for value in [Some(true), None] {
        assert_eq!(
            r.setting(subscription, &r.jwt, value).await,
            (200, json!({"enabled":true,"ownerPays":true}))
        );
    }
}

impl Rig {
    async fn owner_app_bundle(&self) -> Vec<(String, String)> {
        use apps_pg::{install_app, GMAIL};
        use momo_agent::app_tool_grants::{
            attach_tool_grants, host_app_tools, load_app_tool_grants_in_tx,
        };
        let (ws, owner) = (self.ws, self.owner);
        let (admin, _) = self.human("admin").await;
        install_app(&self.su, ws, GMAIL, admin, true).await;
        let grant = self
            .http
            .post(format!("{}/plugins/{GMAIL}/grants", self.api))
            .bearer_auth(&self.jwt)
            .json(&json!({"scope":"gmail:read"}))
            .send()
            .await
            .unwrap();
        assert_eq!(grant.status().as_u16(), 201);
        let grants = with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(load_app_tool_grants_in_tx(conn, ws, owner))
        })
        .await
        .unwrap();
        let bundle: Vec<_> = grants
            .iter()
            .flat_map(|grant| {
                grant
                    .tools
                    .iter()
                    .map(|tool| (grant.plugin_id.clone(), tool.clone()))
            })
            .collect();
        let mut control = json!({});
        attach_tool_grants(&mut control, &grants);
        assert!(!host_app_tools(&bundle, &control).is_empty());
        bundle
    }

    async fn dm(&self, token: &str) -> Uuid {
        let response = self
            .http
            .post(format!("{}/dms", self.api))
            .bearer_auth(token)
            .json(&json!({"memberId":self.agent}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 201);
        response.json::<Value>().await.unwrap()["channel"]["id"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap()
    }

    async fn delegate(&self, source: Uuid, human: Uuid, mention: String) -> usize {
        let (ws, ch) = (self.ws, self.ch);
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                let question =
                    send_message_in_tx(conn, ws, NewMessage::text(ch, human, "요청".to_owned()))
                        .await?;
                let parent = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: ch,
                        trigger: RunTrigger::Mention {
                            message_id: question.message.id,
                            agent_member_id: source,
                        },
                        parent_run_id: None,
                        max_steps: 50,
                        depth: 0,
                        input: json!({}),
                    },
                )
                .await?;
                let reply =
                    send_message_in_tx(conn, ws, NewMessage::text(ch, source, mention.clone()))
                        .await?;
                let routing = route_a2a_mentions_in_tx(
                    conn,
                    A2aSend {
                        workspace_id: ws,
                        channel_id: ch,
                        message_id: reply.message.id,
                        message_seq: reply.message.seq,
                        root_id: None,
                        author_agent_member_id: source,
                        source_run_id: parent.id,
                        body: &mention,
                        hlc_ts: reply.message.hlc_ts,
                        gateway_enabled: true,
                        context_max_messages: 20,
                        limits: A2aLimits::default(),
                    },
                )
                .await?;
                Ok(routing.delegated.len())
            })
        })
        .await
        .unwrap()
    }

    async fn thread_root(&self) -> Uuid {
        let (ws, ch, agent) = (self.ws, self.ch, self.agent);
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                Ok(
                    send_message_in_tx(conn, ws, NewMessage::text(ch, agent, "시작".to_string()))
                        .await?
                        .message
                        .id,
                )
            })
        })
        .await
        .unwrap()
    }

    async fn attempt(
        &self,
        entry: Entry,
        source: Uuid,
        caller: (Uuid, &str, Uuid),
        allowed: bool,
        apps: &[(String, String)],
    ) {
        let (id, jwt, dm) = caller;
        let before = self.jobs().await;
        let mention = format!("@{} 정리", self.handle);
        match entry {
            Entry::Mention => self.send(jwt, self.ch, &mention, None).await,
            Entry::DirectMessage => self.send(jwt, dm, "정리", None).await,
            Entry::ThreadReply => {
                let root = self.thread_root().await;
                self.send(jwt, self.ch, "계속", Some(root)).await;
            }
            Entry::Work => {
                let res = self
                    .http
                    .post(format!("{}/channels/{}/agent-runs", self.api, self.ch))
                    .bearer_auth(jwt)
                    .json(
                        &json!({"agent_member_id":self.agent,"client_run_id":Uuid::new_v4(),
                    "input":{"type":"work","title":"정리","brief":"내용 정리"}}),
                    )
                    .send()
                    .await
                    .unwrap();
                assert_eq!(
                    res.status().as_u16(),
                    if allowed { 201 } else { 403 },
                    "{}",
                    res.text().await.unwrap()
                );
            }
            Entry::Delegation => {
                assert_eq!(
                    self.delegate(source, id, mention).await,
                    usize::from(allowed)
                );
            }
        }
        assert_eq!(
            self.jobs().await - before,
            i64::from(allowed),
            "enqueue {entry:?} caller {id}"
        );
        let claimed = self.claim().await;
        assert_eq!(
            claimed.len(),
            usize::from(allowed),
            "delivery {entry:?} caller {id}"
        );
        if allowed && id != self.owner {
            let payload = &claimed[0]["payload"];
            assert!(payload.is_object());
            assert!(momo_agent::app_tool_grants::granted_apps_from_payload(payload).is_empty());
            assert!(payload.get("tool_grants").is_none());
            assert!(payload.get("app_result_policy").is_none());
            assert!(momo_agent::app_tool_grants::host_app_tools(apps, payload).is_empty());
        }
    }
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn every_entry_checks_the_human_and_the_current_setting() {
    let r = Rig::new().await;
    let source = r.other_agent(Some("team"), false).await;
    let apps = r.owner_app_bundle().await;
    let (member, token) = r.human("member").await;
    let (guest, guest_token) = r.human("member").await;
    let owner = (r.owner, r.jwt.as_str(), r.dm(&r.jwt).await);
    let teammate = (member, token.as_str(), r.dm(&token).await);
    let guest_call = (guest, guest_token.as_str(), r.dm(&guest_token).await);
    sqlx::query(
        "UPDATE workspace_membership SET role='guest' WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(r.ws)
    .bind(guest)
    .execute(&r.su)
    .await
    .unwrap();
    for entry in Entry::ALL {
        r.attempt(entry, source, owner, true, &apps).await;
        r.attempt(entry, source, teammate, false, &apps).await;
    }
    r.set(true).await;
    // A parent triggered by an agent, with no human requester, stays closed.
    let before = r.jobs().await;
    assert_eq!(
        r.delegate(source, source, format!("@{} 정리", r.handle))
            .await,
        0
    );
    assert_eq!(r.jobs().await, before);
    for entry in Entry::ALL {
        r.attempt(entry, source, teammate, true, &apps).await;
        r.attempt(entry, source, guest_call, false, &apps).await;
    }
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn disabling_retires_two_pending_calls_and_preserves_the_owner() {
    let r = Rig::new().await;
    let (_, token) = r.human("member").await;
    r.set(true).await;
    for jwt in [&token, &token, &r.jwt] {
        r.send(jwt, r.ch, &format!("@{} 정리", r.handle), None)
            .await;
    }
    assert_eq!(r.jobs().await, 3);
    r.set(false).await;
    let cancelled: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id=$1 AND agent_member_id=$2 \
           AND status='cancelled' AND error->>'code'='teammate_call_disabled'",
    )
    .bind(r.ws)
    .bind(r.agent)
    .fetch_one(&r.su)
    .await
    .unwrap();
    assert_eq!(cancelled, 2);
    let wakes: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id=$1 AND partition_key=$2 \
           AND kind='broadcast' AND status='pending' AND payload#>>'{data,type}'='agent.job'",
    )
    .bind(r.ws)
    .bind(r.agent)
    .fetch_one(&r.su)
    .await
    .unwrap();
    assert_eq!(wakes, 1);
    let jobs = r.claim().await;
    assert_eq!(jobs.len(), 1);
    let author: Uuid = jobs[0]["payload"]["author_member_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(author, r.owner);
    r.set(true).await;
    assert!(r.claim().await.is_empty());
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn thread_wakes_keep_different_callers_separate() {
    let r = Rig::new().await;
    let (_, token) = r.human("member").await;
    let root = r.thread_root().await;
    r.set(true).await;
    r.send(&r.jwt, r.ch, "첫 요청", Some(root)).await;
    r.send(&token, r.ch, "다른 요청", Some(root)).await;
    assert_eq!(r.jobs().await, 2);
    r.set(false).await;
    let jobs = r.claim().await;
    assert_eq!(jobs.len(), 1);
    let caller: Uuid = jobs[0]["payload"]["author_member_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(caller, r.owner);
}
