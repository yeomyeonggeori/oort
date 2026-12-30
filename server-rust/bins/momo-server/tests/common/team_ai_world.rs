//! The world two suites share (ADR-0245 CQ7 · CQ8, #8097): a workspace with the team AI switched on, the
//! people who call it, the real router on a `momo_app` (NOBYPASSRLS) pool, one real worker on
//! `momo_worker`, and a model that is a loopback HTTP server ([`FakeModel`]) — so what a test asserts is
//! what went over the wire.
//!
//! `#[path = "common/team_ai_world.rs"] mod team_ai_world;` beside `mod common;`. A suite takes the parts
//! it needs; the others are another suite's.

#![allow(dead_code)]

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{routing::post, Json, Router};
use momo_agent_worker::provider::http_provider;
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_settings::{seal_bearer, upsert_link, EgressPolicy};
use momo_test_support::{
    database_url, ensure_schema_and_roles_pg_env as ensure_schema_and_roles,
    momo_app_pool_with_max, momo_worker_pool_with_max, superuser_pool,
};
use momo_workspace_actions::team_ai_hermes::HermesDeclarations;
use momo_workspace_actions::team_ai_limits::HermesCeiling;
use serde_json::{json, Value};
use uuid::Uuid;

use momo_server::config::AgentPortConfig;
use momo_server::AppState;

use crate::common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET};

pub fn master_key() -> &'static str {
    static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    KEY.get_or_init(|| Uuid::new_v4().to_string())
}

// ---------------------------------------------------------------------------
// the model: a loopback HTTP server
// ---------------------------------------------------------------------------

pub const MODEL_CREDENTIAL: &str = "team-model-fixture";

pub enum Reply {
    Disconnect,
    Stall,
    Limited(&'static str),
    Say(&'static str),
    Call(&'static str, Value),
    /// The provider says no: the status, the `Retry-After` it sends if any, and the body.
    Refuse(u16, Option<String>, Value),
}

#[derive(Clone, Default)]
struct ModelState {
    seen: Arc<Mutex<Vec<(Instant, Value)>>>,
    script: Arc<Mutex<VecDeque<Reply>>>,
}

pub struct FakeModel {
    pub base_url: String,
    state: ModelState,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for FakeModel {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn complete(State(state): State<ModelState>, Json(request): Json<Value>) -> Response {
    state.seen.lock().unwrap().push((Instant::now(), request));
    let reply = state.script.lock().unwrap().pop_front();
    let message = match reply.unwrap_or(Reply::Say("네, 했어요.")) {
        Reply::Refuse(status, retry_after, body) => {
            let headers: HeaderMap = retry_after
                .map(|wait| {
                    let value = HeaderValue::from_str(&wait).expect("a header value");
                    (HeaderName::from_static("retry-after"), value)
                })
                .into_iter()
                .collect();
            let status = StatusCode::from_u16(status).expect("a status");
            return (status, headers, Json(body)).into_response();
        }
        Reply::Disconnect => {
            let chunks = futures::stream::iter([
                Ok("{"),
                Err(std::io::Error::from(std::io::ErrorKind::ConnectionReset)),
            ]);
            return Response::new(axum::body::Body::from_stream(chunks));
        }
        Reply::Stall => {
            return std::future::pending().await;
        }
        Reply::Limited(text) => {
            return Json(json!({"choices": [{
                "message": {"role": "assistant", "content": text}, "finish_reason": "length"
            }]}))
            .into_response();
        }
        Reply::Say(text) => json!({"role": "assistant", "content": text}),
        Reply::Call(name, arguments) => json!({
            "role": "assistant",
            "content": null,
            "tool_calls": [{
                "id": format!("call_{}", Uuid::new_v4().simple()),
                "type": "function",
                "function": {"name": name, "arguments": arguments.to_string()},
            }],
        }),
    };
    (
        StatusCode::OK,
        HeaderMap::new(),
        Json(json!({
            "choices": [{"message": message}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5},
        })),
    )
        .into_response()
}

impl FakeModel {
    pub async fn start() -> FakeModel {
        let state = ModelState::default();
        let app = Router::new()
            .route("/v1/chat/completions", post(complete))
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind the fake model");
        let base_url = format!("http://{}/v1", listener.local_addr().expect("address"));
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        FakeModel {
            base_url,
            state,
            server,
        }
    }

    pub fn script(&self, replies: impl IntoIterator<Item = Reply>) {
        self.state.script.lock().unwrap().extend(replies);
    }

    /// Every request body, in order.
    pub fn requests(&self) -> Vec<Value> {
        let seen = self.state.seen.lock().unwrap();
        seen.iter().map(|(_, request)| request.clone()).collect()
    }

    /// When each request arrived, in order.
    pub fn arrivals(&self) -> Vec<Instant> {
        let seen = self.state.seen.lock().unwrap();
        seen.iter().map(|(at, _)| *at).collect()
    }

    /// What the person is quoted as saying in each request (the last `user` turn), in order.
    pub fn turns(&self) -> Vec<String> {
        self.requests().iter().map(user_turn).collect()
    }
}

pub fn user_turn(request: &Value) -> String {
    request["messages"]
        .as_array()
        .expect("messages")
        .iter()
        .rev()
        .find(|message| message["role"] == json!("user"))
        .map(|message| match &message["content"] {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
        .expect("a user turn")
}

/// Is `words` anywhere in any of the requests?
pub fn sent_anywhere(requests: &[Value], words: &str) -> bool {
    requests
        .iter()
        .any(|request| request.to_string().contains(words))
}

// ---------------------------------------------------------------------------
// the world
// ---------------------------------------------------------------------------

pub struct Person {
    pub id: Uuid,
    pub handle: String,
    pub jwt: String,
}

pub struct World {
    pub su: PgPool,
    pub base: String,
    pub http: reqwest::Client,
    pub workspace: Uuid,
    /// The person who asks, and a teammate in the same room.
    pub me: Person,
    pub mate: Person,
    pub helper: Uuid,
    pub channel: Uuid,
    /// The asker's 1:1 with the team AI.
    pub dm: Uuid,
    pub model: FakeModel,
    pub hermes: FakeModel,
    pub worker: AgentWorker,
}

/// The claim is global and the provider link is the instance's: another suite's leftovers would be this
/// one's.
pub async fn reset_instance(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(su)
    .await
    .expect("sweep residual agent_jobs");
    for table in [
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("empty an instance table");
    }
}

pub async fn seed_member(su: &PgPool, workspace: Uuid, kind: &str, name: &str, role: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,$3::member_kind,$4,$5)",
    )
    .bind(id)
    .bind(workspace)
    .bind(kind)
    .bind(name)
    .bind(format!("h{}", &id.simple().to_string()[..10]))
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1,$2,$3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace membership");
    id
}

pub async fn seed_person(su: &PgPool, workspace: Uuid, name: &str, role: &str) -> Person {
    let id = seed_member(su, workspace, "human", name, role).await;
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) VALUES($1,$2,$3,true)",
    )
    .bind(id)
    .bind(workspace)
    .bind(format!("{id}@team-ai-world.test"))
    .execute(su)
    .await
    .expect("seed human identity");
    let jwt = momo_auth::sign_access(id, workspace, &[], TEST_JWT_SECRET)
        .expect("sign a human App JWT")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1,'session',$2,digest($3::text,'sha256'),ARRAY[]::text[],'team-ai-world')",
    )
    .bind(workspace)
    .bind(id)
    .bind(&jwt)
    .execute(su)
    .await
    .expect("record the session token");
    Person {
        id,
        handle: format!("h{}", &id.simple().to_string()[..10]),
        jwt,
    }
}

pub async fn seed_agent(su: &PgPool, workspace: Uuid, name: &str, owner: Uuid) -> Uuid {
    let id = seed_member(su, workspace, "agent", name, "member").await;
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, max_concurrent_runs) \
         VALUES($1,$2,'hermes-agent','https://x.invalid/v1',$3,4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
    id
}

pub async fn seed_channel(su: &PgPool, workspace: Uuid, members: &[Uuid]) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO channel(id, workspace_id, kind, name) VALUES($1,$2,'public',$3)")
        .bind(id)
        .bind(workspace)
        .bind(format!("room-{}", &id.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
        .bind(id)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    for member in members {
        sqlx::query("INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)")
            .bind(workspace)
            .bind(id)
            .bind(member)
            .execute(su)
            .await
            .expect("seed membership");
    }
    id
}

pub async fn open_dm(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    who: &Person,
    with: Uuid,
) -> Uuid {
    let response = http
        .post(format!("{base}/v1/workspaces/{workspace}/dms"))
        .bearer_auth(&who.jwt)
        .json(&json!({"memberId": with}))
        .send()
        .await
        .expect("open dm");
    let status = response.status().as_u16();
    let body: Value = response.json().await.expect("dm body");
    assert!(status == 200 || status == 201, "open dm: {status} {body}");
    Uuid::parse_str(body["channel"]["id"].as_str().expect("channel id")).expect("uuid")
}

/// The api as a self-hosted instance runs it — jobs go to our worker — with the door for hosted agents open.
pub async fn start_api(pool: PgPool, change: impl FnOnce(AppState) -> AppState) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_agent_port(AgentPortConfig {
        external_origin: None,
        window_seconds: 60,
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        oauth: Default::default(),
    });
    serve_state_with_connect_info(change(state)).await
}

pub async fn world() -> World {
    world_with(|_| {}).await
}

/// [`world`], with the worker set up as `change` says.
pub async fn world_with(change: impl FnOnce(&mut WorkerConfig)) -> World {
    world_of(change, |state| state).await
}

/// [`world_with`], and with the api set up as `api` says.
pub async fn world_of(
    change: impl FnOnce(&mut WorkerConfig),
    api: impl FnOnce(AppState) -> AppState,
) -> World {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1,$2,$2)")
        .bind(workspace)
        .bind(format!("team-{}", workspace.simple()))
        .execute(&su)
        .await
        .expect("seed workspace");
    let me = seed_person(&su, workspace, "지은", "owner").await;
    let mate = seed_person(&su, workspace, "민수", "member").await;
    let owner = me.id;
    let helper = with_tenant_tx(&su, workspace, move |conn| {
        Box::pin(async move {
            momo_workspace_actions::team_ai::enable_in_tx(conn, workspace, owner).await
        })
    })
    .await
    .expect("switch the team AI on");
    let channel = seed_channel(&su, workspace, &[me.id, mate.id, helper]).await;
    let base = start_api(momo_app_pool_with_max(8).await, api).await;
    let http = reqwest::Client::new();
    let dm = open_dm(&http, &base, workspace, &me, helper).await;

    // The team's own link is the fake model; the operator's co-hosted Hermes is a second one.
    let model = FakeModel::start().await;
    let hermes = FakeModel::start().await;
    let sealed = seal_bearer(MODEL_CREDENTIAL, master_key()).expect("seal");
    let mut conn = su.acquire().await.expect("acquire");
    upsert_link(
        &mut conn,
        &model.base_url,
        &sealed,
        "external-hermes",
        owner,
    )
    .await
    .expect("the team link");
    drop(conn);
    let policy = EgressPolicy::default()
        .with_operator_base_url(&model.base_url)
        .with_operator_base_url(&hermes.base_url);
    let mut config = WorkerConfig::for_target(database_url())
        .with_hermes_declarations(HermesDeclarations {
            tools_locked: true,
            search_tool: true,
            ..HermesDeclarations::default()
        })
        .with_hermes_daily_cap(HermesCeiling::Ceiling(30));
    config.provider_link_master_key = Some(master_key().to_string());
    config.provider.base_url = hermes.base_url.clone();
    config.provider.bearer = Uuid::new_v4().to_string();
    config.egress = policy.clone();
    change(&mut config);
    let worker = AgentWorker::new(
        momo_worker_pool_with_max(4).await,
        http_provider(Duration::from_secs(20), policy).expect("the guarded provider"),
        config,
    );
    World {
        su,
        base,
        http,
        workspace,
        me,
        mate,
        helper,
        channel,
        dm,
        model,
        hermes,
        worker,
    }
}

impl World {
    /// `GET` as `who`: the status and the body.
    pub async fn get(&self, who: &Person, path: &str) -> (u16, Value) {
        let response = self
            .http
            .get(format!(
                "{}/v1/workspaces/{}{path}",
                self.base, self.workspace
            ))
            .bearer_auth(&who.jwt)
            .send()
            .await
            .expect("get");
        let status = response.status().as_u16();
        (status, response.json().await.expect("body"))
    }

    pub async fn post(&self, who: &Person, channel: Uuid, request: Value) -> Uuid {
        let response = self
            .http
            .post(format!(
                "{}/v1/workspaces/{}/channels/{channel}/messages",
                self.base, self.workspace
            ))
            .bearer_auth(&who.jwt)
            .json(&request)
            .send()
            .await
            .expect("send");
        let status = response.status().as_u16();
        let body: Value = response.json().await.expect("send body");
        assert_eq!(status, 201, "send: {body}");
        Uuid::parse_str(body["id"].as_str().expect("message id")).expect("uuid")
    }

    /// A person's message through the product's own door.
    pub async fn say(&self, who: &Person, channel: Uuid, root: Option<Uuid>, body: &str) -> Uuid {
        let mut request = json!({"clientMsgId": Uuid::new_v4(), "body": body});
        if let Some(root) = root {
            request["rootId"] = json!(root);
        }
        self.post(who, channel, request).await
    }

    pub async fn say_with_files(&self, channel: Uuid, body: &str, files: &[Uuid]) -> Uuid {
        let request = json!({"clientMsgId": Uuid::new_v4(), "body": body, "attachmentIds": files});
        self.post(&self.me, channel, request).await
    }

    /// A message row written on the send spine without the mention pass: nothing is routed.
    pub async fn written(
        &self,
        author: Uuid,
        channel: Uuid,
        root: Option<Uuid>,
        body: &str,
    ) -> Uuid {
        let (workspace, body) = (self.workspace, body.to_string());
        with_tenant_tx(&self.su, workspace, move |conn| {
            Box::pin(async move {
                let mut message = NewMessage::text(channel, author, body);
                message.root_id = root;
                message.client_msg_id = Some(Uuid::new_v4());
                Ok(send_message_in_tx(conn, workspace, message)
                    .await?
                    .message
                    .id)
            })
        })
        .await
        .expect("write a message")
    }

    pub async fn delete(&self, who: &Person, message: Uuid) {
        let response = self
            .http
            .delete(format!(
                "{}/v1/workspaces/{}/messages/{message}",
                self.base, self.workspace
            ))
            .bearer_auth(&who.jwt)
            .send()
            .await
            .expect("delete");
        assert!(
            response.status().is_success(),
            "delete: {}",
            response.status()
        );
    }

    /// The trigger message of every run of `agent`, oldest first.
    pub async fn triggers_of(&self, agent: Uuid) -> Vec<Uuid> {
        sqlx::query_scalar(
            "SELECT trigger_message_id FROM agent_run \
              WHERE workspace_id = $1 AND agent_member_id = $2 ORDER BY created_at",
        )
        .bind(self.workspace)
        .bind(agent)
        .fetch_all(&self.su)
        .await
        .expect("runs")
    }

    pub async fn triggers(&self) -> Vec<Uuid> {
        self.triggers_of(self.helper).await
    }

    /// The payload of every waiting job of `agent`, oldest first.
    pub async fn waiting_jobs(&self, agent: Uuid) -> Vec<Value> {
        sqlx::query_scalar(
            "SELECT payload FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job' \
                AND partition_key = $2 AND status = 'pending' ORDER BY id",
        )
        .bind(self.workspace)
        .bind(agent)
        .fetch_all(&self.su)
        .await
        .expect("jobs")
    }

    /// The ids a job lists beside its trigger.
    pub async fn folded(&self) -> Vec<Vec<Uuid>> {
        self.waiting_jobs(self.helper)
            .await
            .iter()
            .map(|payload| {
                payload["folded_message_ids"]
                    .as_array()
                    .map(|ids| {
                        ids.iter()
                            .map(|id| Uuid::parse_str(id.as_str().expect("id")).expect("uuid"))
                            .collect()
                    })
                    .unwrap_or_default()
            })
            .collect()
    }

    /// Change every waiting job of the team AI with one SQL expression over `payload`.
    pub async fn rewrite_jobs(&self, expression: &str, value: Value) {
        sqlx::query(&format!(
            "UPDATE outbox SET payload = {expression} \
              WHERE workspace_id = $1 AND kind = 'agent_job' AND partition_key = $2 \
                AND status = 'pending'"
        ))
        .bind(self.workspace)
        .bind(self.helper)
        .bind(value)
        .execute(&self.su)
        .await
        .expect("rewrite the waiting jobs");
    }

    pub async fn audits(&self, action: &str, message: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2 \
                AND target_id = $3 AND run_id IS NOT NULL",
        )
        .bind(self.workspace)
        .bind(action)
        .bind(message)
        .fetch_one(&self.su)
        .await
        .expect("audit rows")
    }

    /// Run the worker until nothing is claimable.
    pub async fn drain(&self) {
        for _ in 0..12 {
            if self.worker.drain_once().await.expect("drain").claimed == 0 {
                return;
            }
        }
        panic!("the queue does not empty");
    }

    pub async fn seed_file(&self, channel: Uuid, mime: &str) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO attachment(id, workspace_id, channel_id, uploader_member_id, drive_file_id, \
                                    name, mime, size_bytes, status) \
             VALUES($1,$2,$3,$4,$5,'f',$6,24,'complete')",
        )
        .bind(id)
        .bind(self.workspace)
        .bind(channel)
        .bind(self.me.id)
        .bind(format!("drive-{id}"))
        .bind(mime)
        .execute(&self.su)
        .await
        .expect("seed a finished upload");
        id
    }
}

// ---------------------------------------------------------------------------
// runs and their jobs
// ---------------------------------------------------------------------------

pub async fn run_of(w: &World, message: Uuid) -> Uuid {
    sqlx::query_scalar(
        "SELECT id FROM agent_run WHERE workspace_id = $1 AND trigger_message_id = $2",
    )
    .bind(w.workspace)
    .bind(message)
    .fetch_one(&w.su)
    .await
    .expect("the message made a run")
}

/// Change the job of `run` with one SQL assignment list.
pub async fn set_job(w: &World, run: Uuid, assignments: &str) {
    let changed = sqlx::query(&format!(
        "UPDATE outbox SET {assignments} \
          WHERE workspace_id = $1 AND kind = 'agent_job' AND lower(payload->>'run_id') = $2"
    ))
    .bind(w.workspace)
    .bind(run.to_string())
    .execute(&w.su)
    .await
    .expect("change a job");
    assert_eq!(changed.rows_affected(), 1);
}

/// What a job looks like while a worker holds it.
pub const TAKEN: &str =
    "status = 'processing', lease_owner = uuidv7(), lease_acquired_at = now(), \
                     lease_expires_at = now() + interval '5 minutes'";

pub async fn set_run(w: &World, run: Uuid, status: &str) {
    sqlx::query("UPDATE agent_run SET status = $2::run_status, started_at = now() WHERE id = $1")
        .bind(run)
        .bind(status)
        .execute(&w.su)
        .await
        .expect("change a run");
}

/// An agent that dials in from outside, live and approved for `channel`. Returns its handle.
pub async fn seed_hosted(w: &World, channel: Uuid) -> String {
    seed_hosted_via(w, channel, "pairing").await
}

pub async fn seed_hosted_via(w: &World, channel: Uuid, entry: &str) -> String {
    let agent = seed_member(&w.su, w.workspace, "agent", "그록봇", "member").await;
    let handle = format!("h{}", &agent.simple().to_string()[..10]);
    for (sql, extra) in [
        (
            "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config, \
                               max_concurrent_runs) \
             VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                    '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb,4)",
            w.me.id,
        ),
        (
            "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
             VALUES($1,$2,$3,false)",
            w.me.id,
        ),
        (
            "INSERT INTO membership(member_id, workspace_id, channel_id) VALUES($1,$2,$3)",
            channel,
        ),
    ] {
        sqlx::query(sql)
            .bind(agent)
            .bind(w.workspace)
            .bind(extra)
            .execute(&w.su)
            .await
            .expect("seed a hosted agent");
    }
    let connection = Uuid::new_v4();
    let scopes: Vec<&str> = vec![
        "agent:port:connect",
        "agent:inbox:read",
        "messages:read",
        "messages:write",
        "agent:jobs:read",
        "agent:runs:callback",
    ];
    sqlx::query(
        "INSERT INTO hosted_agent_connection( \
           id,workspace_id,agent_member_id,status,pairing_consumed_at,detected_at,detected_by, \
           confirmed_by,confirmed_at,approved_channel_ids,approved_scopes,created_by,entry_path) \
         VALUES($1,$2,$3,'detected',now(),now(),$4,$4,now(),$5,$6,$4,$7)",
    )
    .bind(connection)
    .bind(w.workspace)
    .bind(agent)
    .bind(w.me.id)
    .bind(vec![channel])
    .bind(&scopes)
    .bind(entry)
    .execute(&w.su)
    .await
    .expect("seed a hosted connection");
    let token: Uuid = sqlx::query_scalar(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                           credential_class, hosted_connection_id, audience, created_by) \
         VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'),$4,'hosted agent port', \
                'hosted_active',$5,'/v1/mcp/agent-port',$6) RETURNING id",
    )
    .bind(w.workspace)
    .bind(agent)
    .bind(format!(
        "momo_agent_v1.{}.{}",
        w.workspace,
        Uuid::new_v4().simple()
    ))
    .bind(&scopes)
    .bind(connection)
    .bind(w.me.id)
    .fetch_one(&w.su)
    .await
    .expect("seed its bearer");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status='active', active_token_id=$3, \
           proved_at=now(), proved_by=$4 WHERE workspace_id=$1 AND id=$2",
    )
    .bind(w.workspace)
    .bind(connection)
    .bind(token)
    .bind(agent)
    .execute(&w.su)
    .await
    .expect("activate it");
    handle
}
