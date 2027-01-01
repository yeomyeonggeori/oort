//! ADR-0229 R07/R08. Exercise real send, work, delegation and gateway paths.
use super::*;
use momo_agent::teammate_call::server::{self, Entry};
use momo_agent::{create_agent_run_in_tx, A2aLimits, NewAgentRun, RunTrigger};
use momo_agent_worker::a2a::{route_a2a_mentions_with_shared_runner_in_tx, A2aSend};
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
        Self::with(|state| state).await
    }

    async fn with(shape: impl FnOnce(AppState) -> AppState) -> Self {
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
        .with_group_dm_enabled(true)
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
        let base = common::serve_state_with_connect_info(shape(state)).await;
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
        self.jobs_for(self.agent).await
    }

    async fn jobs_for(&self, agent: Uuid) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id=$1 AND partition_key=$2 AND kind='agent_job'")
            .bind(self.ws).bind(agent).fetch_one(&self.su).await.unwrap()
    }

    async fn claim(&self) -> Vec<Value> {
        self.claim_for(self.agent).await
    }

    async fn claim_for(&self, agent: Uuid) -> Vec<Value> {
        let response = self
            .http
            .get(format!("{}/agents/{agent}/gateway/jobs/pending", self.api))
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

    async fn team_key_personal(&self) -> (Uuid, String) {
        let (agent, handle) = seed_classified_agent(
            &self.su,
            self.ws,
            AgentSeed {
                handle_prefix: "teamkey",
                display_name: "팀키개인",
                model: "model",
                base_url: DEFAULT_AGENT_BASE_URL,
                owner: Some(self.owner),
                classification: Some("personal"),
                classification_status: "classified",
                classification_source: Some("self_registration"),
                co_managing_owner: None,
                invocation_scope: "workspace",
                subscription_harness: None,
                uses_owner_key: false,
                config: json!({}),
            },
        )
        .await;
        (agent, handle)
    }

    async fn open_dm_with(&self, token: &str, peer: Uuid) -> Uuid {
        let response = self
            .http
            .post(format!("{}/dms", self.api))
            .bearer_auth(token)
            .json(&json!({"memberId":peer}))
            .send()
            .await
            .unwrap();
        assert!(matches!(response.status().as_u16(), 200 | 201));
        response.json::<Value>().await.unwrap()["channel"]["id"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap()
    }

    async fn create_group(&self, token: &str, members: &[Uuid], req_id: &str) -> (u16, Value) {
        let response = self
            .http
            .post(format!("{}/dms/groups", self.api))
            .bearer_auth(token)
            .json(&json!({"memberIds":members,"clientRequestId":req_id}))
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn decide(&self, token: &str, approval_id: Uuid, approve: bool) -> (u16, Value) {
        let response = self
            .http
            .post(format!("{}/approvals/{approval_id}/decision", self.api))
            .bearer_auth(token)
            .json(&json!({
                "approvalId": approval_id,
                "approve": approve,
                "clientDecisionId": Uuid::new_v4(),
            }))
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn admission_card(&self, ch: Uuid, agent: Uuid, voter: Uuid) -> Uuid {
        sqlx::query_scalar(
            "SELECT a.id FROM approval a \
               JOIN dm_agent_admission d \
                 ON d.workspace_id = a.workspace_id AND d.id::text = a.payload->>'dm_admission_id' \
              WHERE a.workspace_id = $1 AND d.channel_id = $2 AND d.agent_member_id = $3 \
                AND a.payload->'action'->'pins'->>'target' = $4 \
              ORDER BY a.created_at DESC LIMIT 1",
        )
        .bind(self.ws)
        .bind(ch)
        .bind(agent)
        .bind(voter.to_string())
        .fetch_one(&self.su)
        .await
        .unwrap()
    }

    async fn dm_admissions(&self, agent: Uuid, ch: Option<Uuid>) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM dm_agent_admission \
              WHERE workspace_id = $1 AND agent_member_id = $2 \
                AND ($3::uuid IS NULL OR channel_id = $3)",
        )
        .bind(self.ws)
        .bind(agent)
        .bind(ch)
        .fetch_one(&self.su)
        .await
        .unwrap()
    }

    async fn agent_seats(&self, ch: Uuid, agent: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM membership \
              WHERE workspace_id = $1 AND channel_id = $2 \
                AND member_id = $3 AND left_at IS NULL",
        )
        .bind(self.ws)
        .bind(ch)
        .bind(agent)
        .fetch_one(&self.su)
        .await
        .unwrap()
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
        self.delegate_from(source, human, mention, false).await
    }

    async fn delegate_from(
        &self,
        source: Uuid,
        human: Uuid,
        mention: String,
        woken_by_reply: bool,
    ) -> usize {
        let (ws, ch) = (self.ws, self.ch);
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                let question =
                    send_message_in_tx(conn, ws, NewMessage::text(ch, human, "요청".to_owned()))
                        .await?;
                let message_id = question.message.id;
                let trigger = if woken_by_reply {
                    RunTrigger::ThreadReply {
                        message_id,
                        agent_member_id: source,
                    }
                } else {
                    RunTrigger::Mention {
                        message_id,
                        agent_member_id: source,
                    }
                };
                let parent = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: ch,
                        trigger,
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
                let routing = route_a2a_mentions_with_shared_runner_in_tx(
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
                    &["model".to_string()],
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
    // Nor does a person who only replied in a thread become one, even the owner (ADR-0222 증보
    // 2026-12-23 N5, #8096): the audit row may name them, this door may not read it.
    for replier in [r.owner, member] {
        let mention = format!("@{} 정리", r.handle);
        assert_eq!(r.delegate_from(source, replier, mention, true).await, 0);
    }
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

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn team_key_personal_dm_preadmission_and_mention_follow_teammate_calls() {
    let r = Rig::new().await;
    let (agent, handle) = r.team_key_personal().await;
    let (teammate, teammate_jwt) = r.human("member").await;
    let (peer, peer_jwt) = r.human("member").await;
    let (guest, guest_jwt) = r.human("member").await;
    let mention = format!("@{handle} 들어와");

    // Human-only DMs built before demoting `guest` so guest can post in `dm_guest`.
    let dm_guest = r.open_dm_with(&guest_jwt, peer).await;
    let dm_pair = r.open_dm_with(&teammate_jwt, peer).await;
    sqlx::query(
        "UPDATE workspace_membership SET role='guest' WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(r.ws)
    .bind(guest)
    .execute(&r.su)
    .await
    .unwrap();

    // 1. Default OFF: teammate & guest cannot pre-admit into a group DM or propose via mention.
    let (st, body) = r
        .create_group(&teammate_jwt, &[peer, agent], "7657-tk-off-teammate")
        .await;
    assert_eq!(st, 400, "{body}");
    assert_eq!(body["error"]["code"], "group_dm_agent_not_callable");
    let (st_guest, _) = r
        .create_group(&guest_jwt, &[peer, agent], "7657-tk-off-guest")
        .await;
    assert_ne!(st_guest, 201);
    r.send(&teammate_jwt, dm_pair, &mention, None).await;
    r.send(&guest_jwt, dm_guest, &mention, None).await;
    assert_eq!(r.dm_admissions(agent, None).await, 0);
    assert_eq!(r.jobs_for(agent).await, 0);

    // 2. Default OFF positive control: the owner can still pre-admit into a group DM.
    let (st, body) = r
        .create_group(&r.jwt, &[teammate, peer, agent], "7657-tk-off-owner")
        .await;
    assert_eq!(st, 201, "{body}");
    let ch_owner: Uuid = body["channel"]["id"].as_str().unwrap().parse().unwrap();
    let card_t = r.admission_card(ch_owner, agent, teammate).await;
    let card_p = r.admission_card(ch_owner, agent, peer).await;
    assert_eq!(r.decide(&teammate_jwt, card_t, true).await.0, 200);
    assert_eq!(r.decide(&peer_jwt, card_p, true).await.0, 200);
    assert_eq!(r.agent_seats(ch_owner, agent).await, 1);

    // 3. Turn teammate calls ON (team-key billing: ownerPays=false).
    assert_eq!(
        r.setting(agent, &r.jwt, Some(true)).await,
        (200, json!({"enabled":true,"ownerPays":false}))
    );

    // 3a. Guest stays refused on both group DM admission proof and DM mention proposal.
    let (ws, a, g) = (r.ws, agent, guest);
    let guest_pre = with_tenant_tx(&r.app, ws, move |conn| {
        Box::pin(async move { server::dm_admission_call_in_tx(conn, ws, None, a, g).await })
    })
    .await
    .unwrap();
    assert_eq!(guest_pre, server::Call::Closed);
    r.send(&guest_jwt, dm_guest, &mention, None).await;
    assert_eq!(r.dm_admissions(agent, Some(dm_guest)).await, 0);
    assert_eq!(r.agent_seats(dm_guest, agent).await, 0);

    // 3b. Enabled ON positive control: teammate pre-admits into group DM and seats on consent.
    let (st, body) = r
        .create_group(&teammate_jwt, &[peer, agent], "7657-tk-on-group")
        .await;
    assert_eq!(st, 201, "{body}");
    let ch_on: Uuid = body["channel"]["id"].as_str().unwrap().parse().unwrap();
    let card = r.admission_card(ch_on, agent, peer).await;
    assert_eq!(r.decide(&peer_jwt, card, true).await.0, 200);
    assert_eq!(r.agent_seats(ch_on, agent).await, 1);

    // 3c. Enabled ON positive control: teammate mentions in human DM -> card -> seats + 1 job.
    r.send(&teammate_jwt, dm_pair, &mention, None).await;
    assert_eq!(r.dm_admissions(agent, Some(dm_pair)).await, 1);
    let card = r.admission_card(dm_pair, agent, peer).await;
    assert_eq!(r.decide(&peer_jwt, card, true).await.0, 200);
    assert_eq!(r.agent_seats(dm_pair, agent).await, 1);
    assert_eq!(r.jobs_for(agent).await, 1);
    assert_eq!(r.claim_for(agent).await.len(), 1);

    // 4. Re-proof refuses a pending pre-admission once teammate calls are turned back OFF.
    let (st, body) = r
        .create_group(&teammate_jwt, &[peer, agent], "7657-tk-reproof")
        .await;
    assert_eq!(st, 201, "{body}");
    let ch_revoked: Uuid = body["channel"]["id"].as_str().unwrap().parse().unwrap();
    let card = r.admission_card(ch_revoked, agent, peer).await;
    // Toggle the stored setting off directly so the card stays pending and hits `reprove_dm_admission_in_tx`.
    sqlx::query(
        "UPDATE agent_teammate_call SET enabled_since = NULL \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(r.ws)
    .bind(agent)
    .execute(&r.su)
    .await
    .unwrap();
    let (st_vote, _) = r.decide(&peer_jwt, card, true).await;
    assert_ne!(st_vote, 200);
    assert_eq!(r.agent_seats(ch_revoked, agent).await, 0);
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn personal_key_personal_dm_preadmission_and_mention_open_when_enabled() {
    let r = Rig::new().await;
    let (_, teammate_jwt) = r.human("member").await;
    let (peer, peer_jwt) = r.human("member").await;
    let (guest, guest_jwt) = r.human("member").await;
    let mention = format!("@{} 들어와", r.handle);

    let dm_guest = r.open_dm_with(&guest_jwt, peer).await;
    let dm_pair = r.open_dm_with(&teammate_jwt, peer).await;
    sqlx::query(
        "UPDATE workspace_membership SET role='guest' WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(r.ws)
    .bind(guest)
    .execute(&r.su)
    .await
    .unwrap();

    // Default OFF: teammate refused on both group DM pre-admission and DM mention.
    let (st, body) = r
        .create_group(&teammate_jwt, &[peer, r.agent], "7657-pk-off")
        .await;
    assert_eq!(st, 400, "{body}");
    assert_eq!(body["error"]["code"], "group_dm_agent_not_callable");
    r.send(&teammate_jwt, dm_pair, &mention, None).await;
    assert_eq!(r.dm_admissions(r.agent, None).await, 0);

    // Enabled ON: guest stays refused; teammate can pre-admit into group DM and seat via mention.
    r.set(true).await;
    r.send(&guest_jwt, dm_guest, &mention, None).await;
    assert_eq!(r.dm_admissions(r.agent, Some(dm_guest)).await, 0);

    let (st, body) = r
        .create_group(&teammate_jwt, &[peer, r.agent], "7657-pk-on-group")
        .await;
    assert_eq!(st, 201, "{body}");
    let ch_group: Uuid = body["channel"]["id"].as_str().unwrap().parse().unwrap();
    let card = r.admission_card(ch_group, r.agent, peer).await;
    assert_eq!(r.decide(&peer_jwt, card, true).await.0, 200);
    assert_eq!(r.agent_seats(ch_group, r.agent).await, 1);

    r.send(&teammate_jwt, dm_pair, &mention, None).await;
    assert_eq!(r.dm_admissions(r.agent, Some(dm_pair)).await, 1);
    let card = r.admission_card(dm_pair, r.agent, peer).await;
    assert_eq!(r.decide(&peer_jwt, card, true).await.0, 200);
    assert_eq!(r.agent_seats(dm_pair, r.agent).await, 1);
    assert_eq!(r.jobs().await, 1);
    assert_eq!(r.claim().await.len(), 1);
}

// ---------------------------------------------------------------------------
// ADR-0241 D6 (#8175) — the owner keeps away from whoever calls
// ---------------------------------------------------------------------------

/// The agent runs on the owner's own key, or on the shared runner.
#[derive(Clone, Copy, Debug)]
enum Runs {
    OwnKey,
    SharedRunner,
}

/// The text without what is another one each time: ids, numbers and times.
fn plain(text: &str) -> String {
    let mut plain = String::new();
    for word in text.split_inclusive(|c: char| !(c.is_ascii_alphanumeric() || c == '-')) {
        let bare = word.trim_end_matches(|c: char| !(c.is_ascii_alphanumeric() || c == '-'));
        if bare.contains(|c: char| c.is_ascii_digit()) {
            plain.push('#');
            plain.push_str(&word[bare.len()..]);
        } else {
            plain.push_str(word);
        }
    }
    plain
}

impl Rig {
    async fn on(runs: Runs) -> Self {
        let mut r = Rig::with(|state| {
            state
                .with_shared_runner_profiles_enabled(true)
                .with_shared_runner_allowed_models(vec!["model".to_string()])
        })
        .await;
        if let Runs::SharedRunner = runs {
            (r.agent, r.handle) = r.team_key_personal().await;
            join_channel(&r.su, r.ws, r.ch, r.agent, "member").await;
            sqlx::raw_sql(&format!(
                "INSERT INTO shared_runner_profile (workspace_id, owner_member_id, agent_member_id, created_by_member_id) \
                   VALUES ('{ws}', '{owner}', '{agent}', '{owner}'); \
                 UPDATE agent SET max_concurrent_runs = 40, thread_reply_wake = true, \
                        base_url = 'https://shared-runner.invalid/v1', config = '{{\"execution_mode\": \"shared_runner\"}}' \
                  WHERE member_id = '{agent}'; \
                 UPDATE workspace SET settings = settings || '{{\"allowed_agent_models\": [\"model\"]}}'::jsonb WHERE id = '{ws}'",
                ws = r.ws, owner = r.owner, agent = r.agent
            ))
            .execute(&r.su)
            .await
            .unwrap();
        }
        let set = r.setting(r.agent, &r.jwt, Some(true)).await;
        assert_eq!((set.0, &set.1["enabled"]), (200, &json!(true)), "{runs:?}");
        r
    }

    async fn block(&self, who: Uuid) {
        let done = self
            .http
            .put(format!("{}/members/me/blocks/{who}", self.api))
            .bearer_auth(&self.jwt)
            .send()
            .await
            .unwrap();
        assert_eq!(done.status().as_u16(), 200);
    }

    /// The jobs, cards, seats asked for and frames of this agent, and the lines of the rooms that are not somebody's own.
    async fn made(&self) -> Vec<i64> {
        sqlx::query_scalar(
            "SELECT ARRAY[(SELECT count(*) FROM agent_run WHERE workspace_id=$1 AND agent_member_id=$2), \
                          (SELECT count(*) FROM outbox WHERE workspace_id=$1 AND partition_key=$2), \
                          (SELECT count(*) FROM approval WHERE workspace_id=$1), \
                          (SELECT count(*) FROM dm_agent_admission WHERE workspace_id=$1), \
                          (SELECT count(*) FROM inbox_item WHERE workspace_id=$1 AND member_id=$2), \
                          (SELECT count(*) FROM message m JOIN member w ON w.id=m.author_member_id \
                            WHERE m.workspace_id=$1 AND (m.type='system' OR w.kind='agent'))]",
        )
        .bind(self.ws)
        .bind(self.agent)
        .fetch_one(&self.su)
        .await
        .unwrap()
    }

    /// Everything a call leaves: what the caller is answered, and the audit. Not the sentence that a closed call leaves in the
    /// room now and then: a call that a block closed leaves none (ADR-0241 D6), and the others only one in a while.
    async fn trace(&self, entry: Entry, jwt: &str, who: Uuid, source: Uuid) -> String {
        let since: i64 = sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id=$1")
            .bind(self.ws)
            .fetch_one(&self.su)
            .await
            .unwrap();
        let mention = format!("@{} 정리", self.handle);
        let post = |path: String, body: Value| {
            let request = self.http.post(format!("{}/{path}", self.api));
            let request = request.bearer_auth(jwt).json(&body);
            async move {
                let answer = request.send().await.unwrap();
                format!("{} {}", answer.status(), answer.text().await.unwrap())
            }
        };
        let line = |body: &str, root: Option<Uuid>| json!({"clientMsgId":Uuid::new_v4(),"body":body,"rootId":root});
        let answer = match entry {
            Entry::Mention => {
                post(
                    format!("channels/{}/messages", self.ch),
                    line(&mention, None),
                )
                .await
            }
            Entry::ThreadReply => {
                let root = self.thread_root().await;
                post(
                    format!("channels/{}/messages", self.ch),
                    line("계속", Some(root)),
                )
                .await
            }
            Entry::Work => {
                let work = json!({"agent_member_id":self.agent,"client_run_id":Uuid::new_v4(),
                    "input":{"type":"work","title":"정리","brief":"내용 정리"}});
                post(format!("channels/{}/agent-runs", self.ch), work).await
            }
            Entry::Delegation => self.delegate(source, who, mention).await.to_string(),
            Entry::DirectMessage => unreachable!("the 1:1 of the two takes nothing new"),
        };
        let audit: Vec<String> = sqlx::query_scalar(
            "SELECT concat_ws(' ', action, target_type, detail) FROM (SELECT * FROM audit_log WHERE workspace_id=$1 ORDER BY id OFFSET $2) AS new \
              WHERE action NOT LIKE 'agent.subscription.notice_%' ORDER BY id",
        )
        .bind(self.ws)
        .bind(since)
        .fetch_all(&self.su)
        .await
        .unwrap();
        plain(&format!("{answer}\n{}", audit.join("\n")))
    }
}

const DOORS: [Entry; 4] = [
    Entry::Mention,
    Entry::ThreadReply,
    Entry::Work,
    Entry::Delegation,
];

/// Whoever the owner blocked gets in by no door, and it is like a call that is closed. Everybody else calls as before.
#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn whoever_the_owner_blocked_starts_nothing() {
    for runs in [Runs::OwnKey, Runs::SharedRunner] {
        let r = Rig::on(runs).await;
        let source = r.other_agent(Some("team"), false).await;
        let (them, theirs) = r.human("member").await;
        let (other, others) = r.human("member").await;
        let them_dm = r.dm(&theirs).await;
        let caller = (them, theirs.as_str(), them_dm);
        let another = (other, others.as_str(), r.dm(&others).await);
        let owner = (r.owner, r.jwt.as_str(), r.dm(&r.jwt).await);
        for entry in Entry::ALL {
            r.attempt(entry, source, caller, true, &[]).await;
        }
        r.block(them).await;
        for entry in DOORS {
            // The thread the agent opens, the question and the answer of the other agent are lines of this test.
            let own = match entry {
                Entry::ThreadReply | Entry::Delegation => 1,
                _ => 0,
            };
            let mut before = r.made().await;
            r.attempt(entry, source, caller, false, &[]).await;
            before[5] += own;
            assert_eq!(r.made().await, before, "{runs:?} {entry:?}");
        }
        for entry in Entry::ALL {
            r.attempt(entry, source, another, true, &[]).await;
            r.attempt(entry, source, owner, true, &[]).await;
        }
        let told: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND detail::text ILIKE '%block%'",
        )
        .bind(r.ws)
        .fetch_one(&r.su)
        .await
        .unwrap();
        assert_eq!(told, 0);
    }
}

impl Rig {
    /// What the newest job of this agent carries.
    async fn carried(&self) -> String {
        sqlx::query_scalar(
            "SELECT payload::text FROM outbox WHERE workspace_id=$1 AND partition_key=$2 AND kind='agent_job' ORDER BY id DESC LIMIT 1",
        )
        .bind(self.ws)
        .bind(self.agent)
        .fetch_one(&self.su)
        .await
        .unwrap()
    }

    /// A conversation of the two in which this agent sits and has just answered whoever called it.
    async fn answered_between(&self, theirs: &str, (peer, peers): (Uuid, &str)) -> Uuid {
        let room = self.open_dm_with(theirs, peer).await;
        self.send(theirs, room, &format!("@{} 들어와", self.handle), None)
            .await;
        let card = self.admission_card(room, self.agent, peer).await;
        let (status, body) = self.decide(peers, card, true).await;
        assert_eq!(status, 200, "{body}");
        sqlx::raw_sql(&format!(
            "WITH run AS (SELECT id, trigger_message_id FROM agent_run WHERE channel_id = '{room}' AND status = 'queued'), \
                  s AS (UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = '{room}' RETURNING last_seq) \
             INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts, run_id, reply_to_id) \
               SELECT '{ws}', '{room}', '{agent}', '여기 있어요', s.last_seq, 0, run.id, run.trigger_message_id FROM s, run; \
             UPDATE agent_run SET status = 'running', started_at = now() WHERE channel_id = '{room}' AND status = 'queued'; \
             UPDATE agent_run SET status = 'succeeded', finished_at = now() WHERE channel_id = '{room}' AND status = 'running'; \
             UPDATE outbox SET status = 'done' WHERE workspace_id = '{ws}' AND kind = 'agent_job'",
            ws = self.ws,
            agent = self.agent
        ))
        .execute(&self.su)
        .await
        .unwrap();
        room
    }
}

/// A turn that waits takes the next line of whoever asked, and it does so when the agent's model is not to be had any more.
/// Once the owner blocked them it takes nothing, and what it carries is as it was.
#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn a_turn_that_waits_takes_nothing_of_whoever_the_owner_blocked() {
    for (what, models) in [
        ("a thread", "model"),
        ("a thread", "another"),
        ("a conversation of two", "model"),
        ("a conversation of two", "another"),
    ] {
        let r = Rig::on(Runs::SharedRunner).await;
        let (them, theirs) = r.human("member").await;
        let (peer, peers) = r.human("member").await;
        let (room, root) = if what == "a thread" {
            (r.ch, Some(r.thread_root().await))
        } else {
            (r.answered_between(&theirs, (peer, &peers)).await, None)
        };
        let before = r.jobs().await;
        r.send(&theirs, room, "첫째 줄이에요", root).await;
        assert_eq!(r.jobs().await, before + 1, "{what}: a turn waits");
        sqlx::query("UPDATE workspace SET settings = settings || jsonb_build_object('allowed_agent_models', jsonb_build_array($2::text)) WHERE id=$1")
            .bind(r.ws)
            .bind(models)
            .execute(&r.su)
            .await
            .unwrap();
        r.send(&theirs, room, "둘째 줄이에요", root).await;
        let carried = r.carried().await;
        assert!(carried.contains("둘째"), "{what}, {models}: {carried}");
        r.block(them).await;
        r.send(&theirs, room, "셋째 줄이에요", root).await;
        assert_eq!(r.carried().await, carried, "{what}, {models}");
        assert_eq!(r.jobs().await, before + 1, "{what}, {models}");
    }
}

/// What the caller is answered and what is written about it are those of a call that is closed anyway, letter by letter.
#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn a_block_answers_like_a_call_that_is_closed() {
    let r = Rig::on(Runs::OwnKey).await;
    let source = r.other_agent(Some("team"), false).await;
    let (them, theirs) = r.human("member").await;
    let (guest, guests) = r.human("member").await;
    let traces = |who: Uuid, jwt: String| {
        let r = &r;
        async move {
            let mut all = Vec::new();
            for entry in DOORS {
                all.push((entry, r.trace(entry, &jwt, who, source).await));
            }
            all
        }
    };
    let sql = |sql: String| {
        let su = r.su.clone();
        async move { sqlx::raw_sql(&sql).execute(&su).await.unwrap() }
    };
    let open = traces(them, theirs.clone()).await;
    r.set(false).await;
    let closed = traces(them, theirs.clone()).await;
    for ((entry, open), (_, closed)) in open.iter().zip(&closed) {
        assert_ne!(open, closed, "{entry:?}: the two can be told apart");
    }
    sql(format!(
        "UPDATE member SET status='suspended' WHERE id='{}'",
        r.owner
    ))
    .await;
    let away = traces(them, theirs.clone()).await;
    sql(format!(
        "UPDATE workspace_membership SET role='guest' WHERE member_id='{guest}'"
    ))
    .await;
    let by_a_guest_away = traces(guest, guests.clone()).await;
    sql(format!(
        "UPDATE member SET status='active' WHERE id='{}'",
        r.owner
    ))
    .await;
    r.set(true).await;
    let by_a_guest = traces(guest, guests.clone()).await;

    r.block(them).await;
    r.block(guest).await;
    assert_eq!(
        traces(them, theirs.clone()).await,
        closed,
        "open to teammates"
    );
    assert_eq!(traces(guest, guests.clone()).await, by_a_guest);
    r.set(false).await;
    assert_eq!(traces(them, theirs.clone()).await, closed, "closed to them");
    sql(format!(
        "UPDATE member SET status='suspended' WHERE id='{}'",
        r.owner
    ))
    .await;
    assert_eq!(traces(them, theirs).await, away, "the owner is away");
    assert_eq!(traces(guest, guests).await, by_a_guest_away);
}

/// What was asked before goes on to its end: a job that waits, a card that stands, and the first run after it. Nothing new is
/// asked for.
#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn what_was_asked_before_the_block_goes_on() {
    let r = Rig::on(Runs::OwnKey).await;
    let (them, theirs) = r.human("member").await;
    let (peer, peers) = r.human("member").await;
    let pair = r.open_dm_with(&theirs, peer).await;
    let call = format!("@{} 들어와", r.handle);

    r.send(&theirs, r.ch, &call, None).await;
    r.send(&theirs, pair, &call, None).await;
    let (status, group) = r
        .create_group(&theirs, &[peer, r.agent], "8175-before")
        .await;
    assert_eq!(status, 201, "{group}");
    let group: Uuid = group["channel"]["id"].as_str().unwrap().parse().unwrap();
    assert_eq!(r.jobs().await, 1);
    r.block(them).await;

    assert_eq!(r.claim().await.len(), 1, "the job that waited");
    for room in [pair, group] {
        let card = r.admission_card(room, r.agent, peer).await;
        let (status, body) = r.decide(&peers, card, true).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(r.agent_seats(room, r.agent).await, 1);
    }
    assert_eq!(r.jobs().await, 2, "the first run of the one they called in");
    assert_eq!(r.claim().await.len(), 1);
    let ended: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id=$1 AND agent_member_id=$2 AND (status='cancelled' OR error IS NOT NULL)",
    )
    .bind(r.ws)
    .bind(r.agent)
    .fetch_one(&r.su)
    .await
    .unwrap();
    assert_eq!(ended, 0);

    // Anew: no card, no seat, and the answers of an agent that cannot be called.
    let another = r.open_dm_with(&theirs, r.human("member").await.0).await;
    let before = r.made().await;
    r.send(&theirs, another, &call, None).await;
    let refused = r
        .create_group(&theirs, &[peer, r.agent], "8175-after")
        .await;
    assert_eq!(r.made().await, before);
    r.set(false).await;
    let closed = r
        .create_group(&theirs, &[peer, r.agent], "8175-closed")
        .await;
    assert_eq!(refused, closed);
    assert_eq!(refused.0, 400);
}
