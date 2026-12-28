//! ADR-0162 증보 12 · ADR-0171 #6744 증보 (#6767) — the Agent Port event subscription against a
//! real PG: the api half (door, subscribe, verify cap, switch) run as `momo_app` in tenant
//! transactions, the sender half run as `momo_relay` (the role its DSN falls back to), and a mock
//! receiver behind the `EventTransport` seam with a scripted resolver.
//!
//! Needs the `<NNN>_agent_port_event_subscription` migration in `server/Migrations`.
//!
//! ```text
//! DATABASE_URL=postgres://momo:change-me-postgres@localhost:23202/momo \
//!   cargo test -p momo-webhook-sender --test agent_events_conformance_pg -- --ignored --test-threads=1
//! ```
//!
//! Every "zero" below is preceded by a positive control through the same fixture (a signal that
//! does leave), so a fixture the liveness join never claims cannot turn a negative green.
//! Real-socket pinning (`resolve_to_addrs` in `PinnedEventTransport`) is not measured here:
//! the seam hands the transport the vetted address, and these tests assert that address and the
//! resolver call count.

use std::collections::VecDeque;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use momo_db::sqlx;
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_messaging::NewMessage;
use momo_test_support::{
    ensure_schema_and_roles as ensure_schema, momo_app_pool, momo_relay_pool_with_max,
    superuser_pool,
};
use momo_webhook::agent_events::{self as events, BeginSubscribe, Subscribed, VerificationState};
use momo_webhook::{HostResolver, OutboundUrl, OutboundUrlError};
use momo_webhook_sender::agent_events::{
    EventSenderConfig, EventSignalWorker, EventTransport, TransportAnswer,
};
use serde_json::Value;
use uuid::Uuid;

const MASTER_KEY: &str = "agent-events-conformance-master-key";
/// `whsec_` + base64 of 32 bytes of 7.
const SECRET: &str = "whsec_BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=";
const KEY: [u8; 32] = [7u8; 32];
/// The secret a host changes to: `whsec_` + base64 of 32 bytes of 8.
const NEXT_SECRET: &str = "whsec_CAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg=";
const NEXT_KEY: [u8; 32] = [8u8; 32];
const RECEIVER_HOST: &str = "receiver.example.com";
const CALLBACK: &str = "https://receiver.example.com/oort/events";
const PUBLIC_IP: IpAddr = IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34));
const LOOPBACK_IP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const PRIVATE_IP: IpAddr = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5));

const OAUTH_SCOPES: [&str; 6] = [
    "agent:port:connect",
    "agent:inbox:read",
    "messages:read",
    "messages:write",
    "agent:jobs:read",
    "agent:runs:callback",
];

// ---------------------------------------------------------------------------
// The receiver and the resolver
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct ScriptedResolver {
    script: Arc<Mutex<VecDeque<Vec<IpAddr>>>>,
    fallback: Arc<Mutex<Vec<IpAddr>>>,
    calls: Arc<AtomicUsize>,
}

impl ScriptedResolver {
    fn public() -> Self {
        ScriptedResolver {
            script: Arc::new(Mutex::new(VecDeque::new())),
            fallback: Arc::new(Mutex::new(vec![PUBLIC_IP])),
            calls: Arc::new(AtomicUsize::new(0)),
        }
    }
    /// The next resolution answers `answers`; later ones fall back.
    fn then(&self, answers: Vec<IpAddr>) {
        self.script.lock().unwrap().push_back(answers);
    }
    fn always(&self, answers: Vec<IpAddr>) {
        *self.fallback.lock().unwrap() = answers;
    }
    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl HostResolver for ScriptedResolver {
    async fn resolve(&self, _authority: &str) -> Result<Vec<IpAddr>, OutboundUrlError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let next = self.script.lock().unwrap().pop_front();
        Ok(next.unwrap_or_else(|| self.fallback.lock().unwrap().clone()))
    }
}

#[derive(Debug, Clone)]
struct Received {
    pinned: SocketAddr,
    host: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Received {
    fn header(&self, name: &str) -> &str {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
            .unwrap_or_else(|| panic!("header {name} missing"))
    }
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("JSON body")
    }
    fn is_verification(&self) -> bool {
        self.json().get("type").and_then(Value::as_str) == Some("verification")
    }
    /// A receiver's own check: HMAC-SHA256 over `id.timestamp.body` with the decoded secret.
    fn signature_verifies(&self) -> bool {
        self.signed_by(&KEY)
    }
    fn signed_by(&self, key: &[u8]) -> bool {
        let id = self.header("webhook-id");
        let timestamp: i64 = self.header("webhook-timestamp").parse().expect("timestamp");
        self.header("webhook-signature")
            == events::standard_webhook_signature(key, id, timestamp, &self.body)
    }
}

#[derive(Debug, Clone, Copy)]
enum Answer {
    /// Echo a verification's challenge; answer any delivery 200 `{}`.
    Echo,
    /// A 2xx that carries a different value.
    WrongEcho,
    Status(u16),
}

#[derive(Clone)]
struct MockReceiver {
    received: Arc<Mutex<Vec<Received>>>,
    script: Arc<Mutex<VecDeque<Answer>>>,
    fallback: Arc<Mutex<Answer>>,
}

impl MockReceiver {
    fn new() -> Self {
        MockReceiver {
            received: Arc::new(Mutex::new(Vec::new())),
            script: Arc::new(Mutex::new(VecDeque::new())),
            fallback: Arc::new(Mutex::new(Answer::Echo)),
        }
    }
    fn then(&self, answer: Answer) {
        self.script.lock().unwrap().push_back(answer);
    }
    fn always(&self, answer: Answer) {
        *self.fallback.lock().unwrap() = answer;
    }
    fn all(&self) -> Vec<Received> {
        self.received.lock().unwrap().clone()
    }
    fn deliveries(&self) -> Vec<Received> {
        self.all()
            .into_iter()
            .filter(|r| !r.is_verification())
            .collect()
    }
    fn verifications(&self) -> Vec<Received> {
        self.all()
            .into_iter()
            .filter(Received::is_verification)
            .collect()
    }
}

impl EventTransport for MockReceiver {
    async fn post(
        &self,
        url: &OutboundUrl,
        pinned: SocketAddr,
        headers: &[(&'static str, String)],
        body: &[u8],
    ) -> TransportAnswer {
        self.received.lock().unwrap().push(Received {
            pinned,
            host: url.host.clone(),
            headers: headers
                .iter()
                .map(|(n, v)| ((*n).to_string(), v.clone()))
                .collect(),
            body: body.to_vec(),
        });
        let answer = self
            .script
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(*self.fallback.lock().unwrap());
        match answer {
            Answer::Echo => {
                let challenge = serde_json::from_slice::<Value>(body).ok().and_then(|v| {
                    v.get("challenge")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                });
                let out = match challenge {
                    Some(challenge) => serde_json::json!({ "challenge": challenge }),
                    None => serde_json::json!({}),
                };
                TransportAnswer {
                    status: Some(200),
                    body: serde_json::to_vec(&out).expect("json"),
                    timed_out: false,
                }
            }
            Answer::WrongEcho => TransportAnswer {
                status: Some(200),
                body: br#"{"challenge":"chl_00000000000000000000000000000000"}"#.to_vec(),
                timed_out: false,
            },
            Answer::Status(code) => TransportAnswer {
                status: Some(code),
                body: Vec::new(),
                timed_out: false,
            },
        }
    }
}

type Worker = EventSignalWorker<MockReceiver, ScriptedResolver>;

fn config(enabled: bool) -> EventSenderConfig {
    EventSenderConfig {
        enabled,
        allowed_hosts: vec![RECEIVER_HOST.to_string()],
        master_key: MASTER_KEY.to_string(),
        batch_size: 50,
        cooldown: Duration::from_secs(60),
        urgent_gap: Duration::from_secs(10),
        poll_interval: Duration::from_secs(1),
    }
}

fn worker(
    relay: &PgPool,
    receiver: &MockReceiver,
    resolver: &ScriptedResolver,
    enabled: bool,
) -> Worker {
    EventSignalWorker::with_resolver(
        relay.clone(),
        receiver.clone(),
        resolver.clone(),
        config(enabled),
    )
}

// ---------------------------------------------------------------------------
// The fixture: an active OAuth connection, seeded row by row in the shape the OAuth arm leaves
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct Fixture {
    workspace: Uuid,
    human: Uuid,
    agent: Uuid,
    channel: Uuid,
    connection: Uuid,
    access_token: Uuid,
    refresh_token: Uuid,
}

async fn exec(pool: &PgPool, sql: &str, label: &str) {
    sqlx::query(sql)
        .execute(pool)
        .await
        .unwrap_or_else(|e| panic!("{label}: {e}"));
}

async fn seed(su: &PgPool, app: &PgPool) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1,$2,$2)")
        .bind(workspace)
        .bind(format!("ev-{}", workspace.simple()))
        .execute(su)
        .await
        .expect("workspace");
    seed_in(su, app, workspace).await
}

/// One more connection, with an agent, an owner and a channel of its own, in a workspace that exists.
async fn seed_in(su: &PgPool, app: &PgPool, workspace: Uuid) -> Fixture {
    let human = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'human','Owner',$3)",
    )
    .bind(human)
    .bind(workspace)
    .bind(format!("o-{}", human.simple()))
    .execute(su)
    .await
    .expect("human");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'owner')",
    )
    .bind(workspace)
    .bind(human)
    .execute(su)
    .await
    .expect("owner membership");
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'agent','hosted',$3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(format!("a-{}", agent.simple()))
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config) \
         VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(human)
    .execute(su)
    .await
    .expect("agent row");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("agent membership");
    sqlx::query(
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1,$2,$3,false)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(human)
    .execute(su)
    .await
    .expect("profile");
    let channel = Uuid::new_v4();
    sqlx::query("INSERT INTO channel(id, workspace_id, kind, name) VALUES($1,$2,'public',$3)")
        .bind(channel)
        .bind(workspace)
        .bind(format!("ev-{}", channel.simple()))
        .execute(su)
        .await
        .expect("channel");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("channel seq");
    for member in [human, agent] {
        sqlx::query("INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)")
            .bind(workspace)
            .bind(channel)
            .bind(member)
            .execute(su)
            .await
            .expect("channel membership");
    }
    let scopes: Vec<String> = OAUTH_SCOPES.iter().map(|s| (*s).to_string()).collect();
    // The OAuth arm: pairing_pending → detected (consent) → active (first proof).
    let connection = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection(id,workspace_id,agent_member_id,status,auth_mode,created_by) \
         VALUES($1,$2,$3,'pairing_pending','oauth',$4)",
    )
    .bind(connection)
    .bind(workspace)
    .bind(agent)
    .bind(human)
    .execute(su)
    .await
    .expect("oauth connection");
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status='detected', detected_at=now(), detected_by=agent_member_id, \
                confirmed_by=$3, confirmed_at=now(), approved_channel_ids=$4, approved_scopes=$5 \
          WHERE workspace_id=$1 AND id=$2",
    )
    .bind(workspace)
    .bind(connection)
    .bind(human)
    .bind(vec![channel])
    .bind(&scopes)
    .execute(su)
    .await
    .expect("detected");
    let request: Uuid = sqlx::query_scalar(
        "INSERT INTO hosted_oauth_authorization_request \
           (workspace_id, hosted_connection_id, agent_member_id, request_nonce, client_id, \
            redirect_uri, resource, requested_scopes, approved_scopes, code_challenge, \
            code_challenge_method, status, decided_by, code_hash, code_expires_at) \
         VALUES ($1,$2,$3,$4,'conformance-client','https://client.example/callback', \
                 '/v1/mcp/agent-port',$5,$5,$6,'S256','approved',$7, \
                 digest($8::text,'sha256'), now() + interval '60 seconds') RETURNING id",
    )
    .bind(workspace)
    .bind(connection)
    .bind(agent)
    .bind(Uuid::new_v4())
    .bind(&scopes)
    .bind("c".repeat(43))
    .bind(human)
    .bind(Uuid::new_v4().to_string())
    .fetch_one(su)
    .await
    .expect("authorization request");
    let mint = |class: &'static str, ttl: &'static str| {
        let scopes = scopes.clone();
        async move {
            let id: Uuid = sqlx::query_scalar(&format!(
                "INSERT INTO token (workspace_id, actor_member_id, kind, token_hash, scopes, label, \
                                    credential_class, hosted_connection_id, audience, expires_at, \
                                    oauth_client_id, oauth_request_id) \
                 VALUES ($1,$2,'agent_bearer',digest($3::text,'sha256'),$4,'ev conformance', \
                         '{class}',$5,'/v1/mcp/agent-port',now() + interval '{ttl}', \
                         'conformance-client',$6) RETURNING id"
            ))
            .bind(workspace)
            .bind(agent)
            .bind(Uuid::new_v4().to_string())
            .bind(&scopes)
            .bind(connection)
            .bind(request)
            .fetch_one(su)
            .await
            .unwrap_or_else(|e| panic!("{class} token: {e}"));
            id
        }
    };
    let access_token = mint("hosted_oauth_access", "1 hour").await;
    let refresh_token = mint("hosted_oauth_refresh", "30 days").await;
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status='active', active_token_id=$3, proved_at=now(), proved_by=agent_member_id \
          WHERE workspace_id=$1 AND id=$2",
    )
    .bind(workspace)
    .bind(connection)
    .bind(access_token)
    .execute(su)
    .await
    .expect("active");
    let fixture = Fixture {
        workspace,
        human,
        agent,
        channel,
        connection,
        access_token,
        refresh_token,
    };
    set_switch(app, &fixture, true).await;
    fixture
}

/// The BYPASSRLS drain sees every tenant: start each test from empty event tables.
async fn isolate(su: &PgPool) {
    for table in [
        "agent_port_event_subscription",
        "agent_port_event_verification",
        "agent_port_event_attempt",
    ] {
        exec(su, &format!("DELETE FROM {table}"), table).await;
    }
}

async fn pools() -> (PgPool, PgPool, PgPool) {
    ensure_schema();
    let su = superuser_pool().await;
    isolate(&su).await;
    (su, momo_app_pool().await, momo_relay_pool_with_max(4).await)
}

async fn set_switch(app: &PgPool, f: &Fixture, enabled: bool) -> u64 {
    let (ws, human) = (f.workspace, f.human);
    with_tenant_tx(app, ws, move |c| {
        Box::pin(async move { events::set_workspace_switch_in_tx(c, ws, enabled, human).await })
    })
    .await
    .expect("workspace switch")
    .1
}

async fn door(app: &PgPool, f: &Fixture, token: Uuid) -> Option<Uuid> {
    let (ws, agent) = (f.workspace, f.agent);
    with_tenant_tx(app, ws, move |c| {
        Box::pin(async move { events::door_open_in_tx(c, ws, agent, token).await })
    })
    .await
    .expect("door")
    .map(|d| d.connection_id)
}

async fn count_attempt(app: &PgPool, f: &Fixture) -> bool {
    let (ws, conn) = (f.workspace, f.connection);
    with_tenant_tx(app, ws, move |c| {
        Box::pin(async move { events::count_subscribe_attempt_in_tx(c, ws, conn).await })
    })
    .await
    .expect("subscribe attempt")
}

async fn begin(app: &PgPool, f: &Fixture, url: &str) -> BeginSubscribe {
    begin_with(app, f, url, SECRET).await
}

async fn begin_with(app: &PgPool, f: &Fixture, url: &str, secret: &'static str) -> BeginSubscribe {
    begin_lasting(app, f, url, secret, events::SUBSCRIPTION_TTL_SECONDS).await
}

async fn begin_lasting(
    app: &PgPool,
    f: &Fixture,
    url: &str,
    secret: &'static str,
    ttl_seconds: i64,
) -> BeginSubscribe {
    let (ws, conn) = (f.workspace, f.connection);
    let url = url.to_string();
    with_tenant_tx(app, ws, move |c| {
        Box::pin(async move {
            events::begin_subscribe_in_tx(c, ws, conn, &url, secret, MASTER_KEY, ttl_seconds).await
        })
    })
    .await
    .expect("begin subscribe")
}

/// The api's last step, once the sender's verdict is in.
async fn finish(
    app: &PgPool,
    f: &Fixture,
    verification_id: Uuid,
    verified: bool,
) -> Option<Subscribed> {
    let (ws, conn) = (f.workspace, f.connection);
    with_tenant_tx(app, ws, move |c| {
        Box::pin(async move {
            events::finish_subscribe_in_tx(c, ws, conn, verification_id, verified).await
        })
    })
    .await
    .expect("finish subscribe")
}

async fn subscribe(app: &PgPool, f: &Fixture, w: &Worker, url: &str) -> Result<Subscribed, String> {
    subscribe_with(app, f, w, url, SECRET).await
}

/// The api's subscribe call end to end, with the sender's drain standing in for the wait: door →
/// attempt → begin → the sender verifies → finish. `Err` carries the closed reason.
async fn subscribe_with(
    app: &PgPool,
    f: &Fixture,
    w: &Worker,
    url: &str,
    secret: &'static str,
) -> Result<Subscribed, String> {
    if door(app, f, f.access_token).await != Some(f.connection) {
        return Err("door_closed".into());
    }
    if count_attempt(app, f).await {
        return Err("subscribe_cap".into());
    }
    let verification_id = match begin_with(app, f, url, secret).await {
        BeginSubscribe::Verifying { verification_id } => verification_id,
        BeginSubscribe::Refreshed {
            subscription_id,
            expires_at,
        } => {
            return Ok(Subscribed {
                subscription_id,
                expires_at,
            })
        }
        other => return Err(format!("{other:?}")),
    };
    w.drain_once().await.expect("drain (verification)");
    let ws = f.workspace;
    let verdict = with_tenant_tx(app, ws, move |c| {
        Box::pin(async move { events::verification_state_in_tx(c, ws, verification_id).await })
    })
    .await
    .expect("verification state");
    let verified = verdict == VerificationState::Verified;
    let done = finish(app, f, verification_id, verified).await;
    match (done, verdict) {
        (Some(done), _) => Ok(done),
        (None, VerificationState::Failed(reason)) => Err(reason),
        (None, other) => Err(format!("{other:?}")),
    }
}

/// A queued hosted run with its gateway job and the inbox `agent_job` reference, written by the
/// real producer (`append_job_reference_in_tx`).
async fn append_job(su: &PgPool, f: &Fixture) {
    let run = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run(id,workspace_id,agent_member_id,channel_id,idempotency_key) \
         VALUES($1,$2,$3,$4,$5)",
    )
    .bind(run)
    .bind(f.workspace)
    .bind(f.agent)
    .bind(f.channel)
    .bind(run.to_string())
    .execute(su)
    .await
    .expect("run");
    let job: i64 = sqlx::query_scalar(
        "INSERT INTO outbox(workspace_id,kind,status,method,payload,partition_key) \
         VALUES($1,'agent_job','pending','gateway', \
           jsonb_build_object('run_id',upper($2::text),'agent_member_id',upper($3::text)),$3) \
         RETURNING id",
    )
    .bind(f.workspace)
    .bind(run.to_string())
    .bind(f.agent)
    .fetch_one(su)
    .await
    .expect("job");
    let (ws, agent, conn, channel) = (f.workspace, f.agent, f.connection, f.channel);
    let appended = with_tenant_tx(su, ws, move |c| {
        Box::pin(async move {
            momo_messaging::append_job_reference_in_tx(c, ws, agent, conn, channel, job, run).await
        })
    })
    .await
    .expect("job reference");
    assert!(
        appended.is_some(),
        "the producer must accept a live connection's job"
    );
}

/// An `agent_run` inbox row written straight into the tables (no producer authority check), for
/// the send-time re-check after a teardown the producer would itself refuse.
async fn inject_run_event(su: &PgPool, f: &Fixture) {
    let run = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run(id,workspace_id,agent_member_id,channel_id,idempotency_key) \
         VALUES($1,$2,$3,$4,$5)",
    )
    .bind(run)
    .bind(f.workspace)
    .bind(f.agent)
    .bind(f.channel)
    .bind(run.to_string())
    .execute(su)
    .await
    .expect("run");
    sqlx::query(
        "INSERT INTO hosted_agent_inbox_counter (workspace_id, agent_member_id, connection_id) \
         VALUES ($1,$2,$3) ON CONFLICT (workspace_id, connection_id) DO NOTHING",
    )
    .bind(f.workspace)
    .bind(f.agent)
    .bind(f.connection)
    .execute(su)
    .await
    .expect("counter");
    let seq: i64 = sqlx::query_scalar(
        "UPDATE hosted_agent_inbox_counter SET last_seq=last_seq+1, updated_at=now() \
          WHERE workspace_id=$1 AND connection_id=$2 RETURNING last_seq",
    )
    .bind(f.workspace)
    .bind(f.connection)
    .fetch_one(su)
    .await
    .expect("bump counter");
    sqlx::query(
        "INSERT INTO hosted_agent_inbox_event \
           (workspace_id,agent_member_id,connection_id,inbox_seq,event_kind,source_channel_id,source_run_id) \
         VALUES ($1,$2,$3,$4,'agent_run',$5,$6)",
    )
    .bind(f.workspace)
    .bind(f.agent)
    .bind(f.connection)
    .bind(seq)
    .bind(f.channel)
    .bind(run)
    .execute(su)
    .await
    .expect("inbox run event");
}

async fn append_message(su: &PgPool, f: &Fixture, author: Uuid, body: &str) {
    let (ws, channel) = (f.workspace, f.channel);
    let body = body.to_string();
    with_tenant_tx(su, ws, move |c| {
        Box::pin(async move {
            let sent =
                momo_messaging::send_message_in_tx(c, ws, NewMessage::text(channel, author, body))
                    .await?;
            momo_messaging::fan_out_message_reference_in_tx(
                c,
                ws,
                channel,
                sent.message.id,
                author,
                true,
                true,
            )
            .await?;
            Ok(())
        })
    })
    .await
    .expect("send + fan-out");
}

/// Close the 60-second window so the next wake is due again.
async fn rewind_window(su: &PgPool, f: &Fixture) {
    sqlx::query(
        "UPDATE agent_port_event_subscription \
            SET window_started_at = now() - interval '61 seconds' WHERE connection_id = $1",
    )
    .bind(f.connection)
    .execute(su)
    .await
    .expect("rewind window");
}

async fn count(su: &PgPool, table: &str, f: &Fixture) -> i64 {
    sqlx::query_scalar(&format!(
        "SELECT count(*)::bigint FROM {table} WHERE connection_id = $1"
    ))
    .bind(f.connection)
    .fetch_one(su)
    .await
    .unwrap_or_else(|e| panic!("count {table}: {e}"))
}

async fn inbox_seq(su: &PgPool, f: &Fixture) -> i64 {
    sqlx::query_scalar::<_, i64>(
        "SELECT COALESCE((SELECT last_seq FROM hosted_agent_inbox_counter \
                           WHERE workspace_id=$1 AND connection_id=$2), 0)",
    )
    .bind(f.workspace)
    .bind(f.connection)
    .fetch_one(su)
    .await
    .expect("inbox seq")
}

async fn subscription_row(su: &PgPool, f: &Fixture) -> (Option<String>, i32, bool) {
    sqlx::query_as(
        "SELECT last_result, consecutive_failures, suspended_at IS NOT NULL \
           FROM agent_port_event_subscription WHERE connection_id = $1",
    )
    .bind(f.connection)
    .fetch_one(su)
    .await
    .expect("subscription row")
}

/// Put a subscription row back by hand (superuser), as if a teardown's same-transaction delete
/// had been lost — what is left to stop a signal is the sender's send-time liveness join.
async fn reinsert_subscription(su: &PgPool, f: &Fixture, subscription_id: &str) {
    exec(
        su,
        &format!(
            "DELETE FROM agent_port_event_subscription WHERE connection_id = '{}'",
            f.connection
        ),
        "drop row",
    )
    .await;
    let sealed = events::seal_signing_secret(SECRET, MASTER_KEY).expect("seal");
    let seq = inbox_seq(su, f).await;
    sqlx::query(
        "INSERT INTO agent_port_event_subscription \
           (workspace_id, connection_id, subscription_id, callback_url, callback_host, \
            secret_sealed, expires_at, last_seen_inbox_seq) \
         VALUES ($1,$2,$3,$4,$5,$6, now() + interval '1 hour', $7)",
    )
    .bind(f.workspace)
    .bind(f.connection)
    .bind(subscription_id)
    .bind(CALLBACK)
    .bind(RECEIVER_HOST)
    .bind(sealed)
    .bind(seq)
    .execute(su)
    .await
    .expect("re-insert subscription");
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Teardown {
    /// Control: nothing changes.
    None,
    Disconnect,
    MemberSuspended,
    AgentPaused,
    ChannelApprovalRevoked,
    /// A 1:1 approval taken back (`approved_dm_channel_ids` shrinks).
    DmApprovalRevoked,
    GrantRevoked,
    WorkspaceSwitchOff,
}

/// Each teardown as the api writes it: `momo_app`, one tenant transaction.
async fn tear_down(app: &PgPool, f: &Fixture, kind: Teardown) {
    let Fixture {
        workspace: ws,
        human,
        agent,
        connection: conn,
        ..
    } = *f;
    if kind == Teardown::WorkspaceSwitchOff {
        set_switch(app, f, false).await;
        return;
    }
    with_tenant_tx(app, ws, move |c| {
        Box::pin(async move {
            match kind {
                Teardown::None | Teardown::WorkspaceSwitchOff => {}
                Teardown::Disconnect => {
                    momo_auth::start_hosted_disconnect_in_tx(c, ws, conn, human, &[])
                        .await
                        .map_err(DbError::from)?;
                }
                Teardown::MemberSuspended => {
                    sqlx::query(
                        "UPDATE member SET status='suspended' WHERE workspace_id=$1 AND id=$2",
                    )
                    .bind(ws)
                    .bind(agent)
                    .execute(&mut *c)
                    .await?;
                }
                Teardown::AgentPaused => {
                    sqlx::query(
                        "UPDATE agent_profile SET paused=true WHERE workspace_id=$1 AND agent_member_id=$2",
                    )
                    .bind(ws)
                    .bind(agent)
                    .execute(&mut *c)
                    .await?;
                }
                Teardown::ChannelApprovalRevoked => {
                    sqlx::query(
                        "UPDATE hosted_agent_connection SET approved_channel_ids='{}'::uuid[] \
                          WHERE workspace_id=$1 AND id=$2",
                    )
                    .bind(ws)
                    .bind(conn)
                    .execute(&mut *c)
                    .await?;
                }
                Teardown::DmApprovalRevoked => {
                    // Grow first (no trigger: nothing is taken back), then take it back.
                    let dm = Uuid::new_v4();
                    for sql in [
                        "UPDATE hosted_agent_connection SET approved_dm_channel_ids = ARRAY[$3]::uuid[] \
                          WHERE workspace_id=$1 AND id=$2",
                        "UPDATE hosted_agent_connection \
                            SET approved_dm_channel_ids = array_remove(approved_dm_channel_ids, $3) \
                          WHERE workspace_id=$1 AND id=$2",
                    ] {
                        sqlx::query(sql)
                            .bind(ws)
                            .bind(conn)
                            .bind(dm)
                            .execute(&mut *c)
                            .await?;
                    }
                }
                Teardown::GrantRevoked => {
                    // The bulk revoke: every live credential of the connection.
                    sqlx::query(
                        "UPDATE token SET revoked_at=now() \
                          WHERE workspace_id=$1 AND hosted_connection_id=$2 AND revoked_at IS NULL",
                    )
                    .bind(ws)
                    .bind(conn)
                    .execute(&mut *c)
                    .await?;
                }
            }
            Ok(())
        })
    })
    .await
    .unwrap_or_else(|e| panic!("{kind:?} as momo_app: {e}"));
}

// ---------------------------------------------------------------------------
// EV-T1 ① — the door
// ---------------------------------------------------------------------------

/// EV-T1 ① · EV8: the door opens only for a live OAuth **access** credential of an active
/// connection whose agent is active and unpaused, with the workspace switch on. RED: dropping any
/// one predicate of `door_open_in_tx` opens one of the closed rows below.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t1_the_door_opens_only_for_a_live_oauth_access_credential_with_the_switch_on() {
    let (su, app, _relay) = pools().await;
    let f = seed(&su, &app).await;
    assert_eq!(
        door(&app, &f, f.access_token).await,
        Some(f.connection),
        "control"
    );
    assert_eq!(
        door(&app, &f, f.refresh_token).await,
        None,
        "a refresh credential never opens the door"
    );
    set_switch(&app, &f, false).await;
    assert_eq!(
        door(&app, &f, f.access_token).await,
        None,
        "workspace switch off"
    );
    set_switch(&app, &f, true).await;
    assert_eq!(
        door(&app, &f, f.access_token).await,
        Some(f.connection),
        "back on"
    );
    tear_down(&app, &f, Teardown::AgentPaused).await;
    assert_eq!(door(&app, &f, f.access_token).await, None, "paused agent");

    let g = seed(&su, &app).await;
    sqlx::query(
        "UPDATE hosted_agent_connection SET approved_scopes = array_remove(approved_scopes, 'agent:inbox:read') \
          WHERE id = $1",
    )
    .bind(g.connection)
    .execute(&su)
    .await
    .expect("drop inbox scope from the approval");
    assert_eq!(
        door(&app, &g, g.access_token).await,
        None,
        "no agent:inbox:read"
    );

    let h = seed(&su, &app).await;
    tear_down(&app, &h, Teardown::MemberSuspended).await;
    assert_eq!(
        door(&app, &h, h.access_token).await,
        None,
        "suspended agent member"
    );
}

// ---------------------------------------------------------------------------
// EV-T4 · EV-T2 · EV-T3 · EV2 ⑤ — the round trip with a mock receiver
// ---------------------------------------------------------------------------

/// Subscribe (the sender verifies against the mock), a job reaches the inbox, one signed,
/// content-free signal leaves to the pinned address. RED: a field added to the body, an id
/// derived from a stored id, a header or signature dropped, or the echo comparison removed
/// (`ev_t4_a_wrong_echo…` below).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t4_a_mock_receiver_round_trip_verifies_signs_and_carries_no_content() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);

    let subscribed = subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
    assert!(subscribed.subscription_id.starts_with("sub_"));
    let verifications = receiver.verifications();
    assert_eq!(verifications.len(), 1, "one first verification");
    assert!(
        verifications[0].signature_verifies(),
        "the verification is signed"
    );
    assert_eq!(
        verifications[0].header(events::SUBSCRIPTION_ID_HEADER),
        subscribed.subscription_id
    );
    assert_eq!(count(&su, "agent_port_event_subscription", &f).await, 1);
    assert_eq!(count(&su, "agent_port_event_verification", &f).await, 0);

    append_job(&su, &f).await;
    let stats = w.drain_once().await.expect("drain");
    assert_eq!(stats.sent, 1, "{stats:?}");
    rewind_window(&su, &f).await;
    append_job(&su, &f).await;
    assert_eq!(w.drain_once().await.expect("drain 2").sent, 1);

    let deliveries = receiver.deliveries();
    assert_eq!(deliveries.len(), 2);
    let forbidden: Vec<String> = [f.workspace, f.connection, f.channel, f.agent, f.human]
        .iter()
        .flat_map(|id| {
            [
                id.to_string(),
                id.simple().to_string(),
                id.to_string().to_uppercase(),
            ]
        })
        .collect();
    let mut event_ids = Vec::new();
    for delivery in &deliveries {
        assert!(delivery.signature_verifies(), "EV2 ⑤ signature");
        assert_eq!(delivery.pinned, SocketAddr::new(PUBLIC_IP, 443), "pinned");
        assert_eq!(delivery.host, RECEIVER_HOST);
        assert_eq!(
            delivery.header(events::SUBSCRIPTION_ID_HEADER),
            subscribed.subscription_id
        );
        let body = delivery.json();
        let keys: Vec<&str> = body
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        let mut keys = keys;
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["cursor", "data", "eventId", "name", "timestamp"],
            "EV-T2 key set"
        );
        assert_eq!(body["data"], serde_json::json!({}), "EV-T2 data is empty");
        assert_eq!(body["cursor"], Value::Null);
        assert_eq!(body["name"], events::EVENT_NAME);
        let event_id = body["eventId"].as_str().expect("eventId").to_string();
        assert_eq!(delivery.header("webhook-id"), event_id);
        assert!(
            event_id.starts_with("evt_") && event_id.len() == 36,
            "{event_id}"
        );
        let raw = String::from_utf8_lossy(&delivery.body).to_string();
        let all_headers: String = delivery.headers.iter().map(|(_, v)| v.as_str()).collect();
        for id in &forbidden {
            assert!(!raw.contains(id.as_str()), "EV-T3: body names {id}");
            assert!(
                !all_headers.contains(id.as_str()),
                "EV-T3: a header names {id}"
            );
        }
        assert!(!all_headers.contains("whsec_"), "no secret in a header");
        event_ids.push(event_id);
    }
    assert_ne!(
        event_ids[0], event_ids[1],
        "EV-T3: two signals, two random ids"
    );

    // EV10: the status read carries the host only.
    let (ws, conn) = (f.workspace, f.connection);
    let status = with_tenant_tx(&app, ws, move |c| {
        Box::pin(async move { events::load_event_signal_status_in_tx(c, ws, conn).await })
    })
    .await
    .expect("status");
    assert!(status.subscribed);
    assert_eq!(status.callback_host.as_deref(), Some(RECEIVER_HOST));
    assert_eq!(status.sent_today, 2);
    assert_eq!(status.last_result.as_deref(), Some("ok_200"));

    // Audit lines carry no path and no secret.
    let leaked: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log a WHERE a.workspace_id = $1 \
            AND (a::text LIKE '%/oort/events%' OR a::text LIKE '%whsec_%')",
    )
    .bind(f.workspace)
    .fetch_one(&su)
    .await
    .expect("audit scan");
    assert_eq!(leaked, 0);
}

/// EV-T4: a different value, a non-2xx, or a redirect leaves no subscription. RED: removing the
/// echo comparison or the 2xx test in `verify_one`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t4_a_wrong_echo_a_non_2xx_or_a_redirect_leaves_no_subscription() {
    let (su, app, relay) = pools().await;
    for (answer, reason) in [
        (Answer::WrongEcho, "challenge_failed"),
        (Answer::Status(500), "http_status"),
        (Answer::Status(302), "redirect"),
    ] {
        let f = seed(&su, &app).await;
        let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
        receiver.always(answer);
        let w = worker(&relay, &receiver, &resolver, true);
        assert_eq!(
            subscribe(&app, &f, &w, CALLBACK).await,
            Err(reason.to_string()),
            "{answer:?}"
        );
        assert_eq!(
            receiver.verifications().len(),
            1,
            "{answer:?}: one request, no retry"
        );
        assert_eq!(
            count(&su, "agent_port_event_subscription", &f).await,
            0,
            "{answer:?}"
        );
        append_job(&su, &f).await;
        w.drain_once().await.expect("drain");
        assert_eq!(
            receiver.deliveries().len(),
            0,
            "{answer:?}: nothing to deliver to"
        );
    }
}

// ---------------------------------------------------------------------------
// EV-T5 · EV6 — teardown
// ---------------------------------------------------------------------------

const TEARDOWNS: [Teardown; 8] = [
    Teardown::None,
    Teardown::Disconnect,
    Teardown::MemberSuspended,
    Teardown::AgentPaused,
    Teardown::ChannelApprovalRevoked,
    Teardown::DmApprovalRevoked,
    Teardown::GrantRevoked,
    Teardown::WorkspaceSwitchOff,
];

/// Each teardown ends the subscription **in its own transaction** (the triggers, run as the
/// writer `momo_app`), and a later wake sends nothing. The `None` row is the control: the same
/// wake does leave. RED: dropping one trigger (or its same-transaction delete) leaves that row's
/// subscription count at 1.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t5_each_teardown_ends_the_subscription_in_its_own_transaction() {
    let (su, app, relay) = pools().await;
    for kind in TEARDOWNS {
        isolate(&su).await;
        let f = seed(&su, &app).await;
        let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
        let w = worker(&relay, &receiver, &resolver, true);
        subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
        // Positive control through this very fixture: a wake leaves.
        append_job(&su, &f).await;
        assert_eq!(
            w.drain_once().await.expect("control").sent,
            1,
            "{kind:?} control"
        );
        rewind_window(&su, &f).await;

        tear_down(&app, &f, kind).await;
        let rows = count(&su, "agent_port_event_subscription", &f).await;
        assert_eq!(
            rows,
            i64::from(kind == Teardown::None),
            "{kind:?}: rows after teardown"
        );
        inject_run_event(&su, &f).await;
        w.drain_once().await.expect("drain");
        let want = usize::from(kind == Teardown::None) + 1;
        assert_eq!(
            receiver.deliveries().len(),
            want,
            "{kind:?}: signals after teardown"
        );
    }
}

/// EV6 with a subscribe call under way: the road that ends the connection holds it (a refresh token
/// used twice locks it before it revokes anything) when the call comes back with its verdict. The
/// call waits, finds its verification gone and makes nothing, and the road never has to give way.
/// RED: `finish_subscribe_in_tx` taking the verification before the connection: the two wait for each
/// other and the database throws one of them out.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t5_a_subscribe_call_that_comes_back_while_its_connection_ends_makes_nothing() {
    let (su, app, _) = pools().await;
    let f = seed(&su, &app).await;
    let BeginSubscribe::Verifying { verification_id } =
        begin_with(&app, &f, CALLBACK, SECRET).await
    else {
        panic!("verified before it stands");
    };
    let mut road = su.begin().await.expect("the road");
    let holder: i32 = sqlx::query_scalar(
        "SELECT pg_backend_pid() FROM hosted_agent_connection WHERE id = $1 FOR UPDATE",
    )
    .bind(f.connection)
    .fetch_one(&mut *road)
    .await
    .expect("the road holds the connection");
    let call = tokio::spawn(async move { finish(&app, &f, verification_id, true).await });
    let mut waits = false;
    for _ in 0..500 {
        waits = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))",
        )
        .bind(holder)
        .fetch_one(&su)
        .await
        .expect("who waits");
        if waits {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(waits, "the call waits for the road");
    let ended = events::end_event_subscription_in_tx(
        &mut road,
        f.workspace,
        f.connection,
        events::EndReason::Disconnected,
        None,
    )
    .await
    .expect("the road goes on");
    assert!(!ended, "there was no subscription yet");
    road.commit().await.expect("the road ends");
    assert_eq!(call.await.expect("the call returns"), None);
    assert_eq!(count(&su, "agent_port_event_subscription", &f).await, 0);
}

/// The send-time re-check, measured apart from the triggers: the subscription row is put back by
/// hand after each teardown, and the drain still sends nothing (`LIVE_CONNECTION_SQL`). The
/// two approval rows are left out on purpose: the re-check is connection-level (the connection
/// stays active), and that teardown is closed by its trigger plus the producer's own channel
/// check. RED: dropping one predicate of `LIVE_CONNECTION_SQL` turns that row's count to 1.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t5_a_subscription_row_that_survives_teardown_still_sends_zero() {
    let (su, app, relay) = pools().await;
    for kind in TEARDOWNS.into_iter().filter(|k| {
        !matches!(
            k,
            Teardown::ChannelApprovalRevoked | Teardown::DmApprovalRevoked
        )
    }) {
        isolate(&su).await;
        let f = seed(&su, &app).await;
        let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
        let w = worker(&relay, &receiver, &resolver, true);
        let subscribed = subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
        tear_down(&app, &f, kind).await;
        reinsert_subscription(&su, &f, &subscribed.subscription_id).await;
        inject_run_event(&su, &f).await;
        w.drain_once().await.expect("drain");
        assert_eq!(
            receiver.deliveries().len(),
            usize::from(kind == Teardown::None),
            "{kind:?}: the send-time liveness join"
        );
    }
}

/// The EV6 triggers are SECURITY INVOKER and skip a writer that holds no privilege on the event
/// tables instead of failing its write. `momo_worker` (no event-table privileges) pauses the agent
/// and suspends the member: both writes commit, the row is left, and the send-time join still sends
/// nothing. RED: removing a `has_table_privilege` guard makes the worker's UPDATE fail.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t5_a_writer_without_event_privileges_is_not_broken_and_still_sends_zero() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
    append_job(&su, &f).await;
    assert_eq!(w.drain_once().await.expect("control").sent, 1, "control");
    rewind_window(&su, &f).await;
    let mut tx = su.begin().await.expect("tx");
    for sql in [
        "SET LOCAL ROLE momo_worker",
        "UPDATE agent_profile SET paused = true WHERE agent_member_id = $1",
        "UPDATE member SET status = 'suspended' WHERE id = $1",
        "RESET ROLE",
    ] {
        let query = sqlx::query(sql);
        let query = if sql.contains("$1") {
            query.bind(f.agent)
        } else {
            query
        };
        query
            .execute(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("{sql} as momo_worker: {e}"));
    }
    tx.commit().await.expect("the worker's writes commit");
    assert_eq!(
        count(&su, "agent_port_event_subscription", &f).await,
        1,
        "skipped, not deleted, for a role without DELETE"
    );
    inject_run_event(&su, &f).await;
    w.drain_once().await.expect("drain");
    assert_eq!(receiver.deliveries().len(), 1, "only the control signal");
}

// ---------------------------------------------------------------------------
// EV-T6 · EV8 — the install switch
// ---------------------------------------------------------------------------

/// With the install switch off the sender reads and sends nothing, even through an existing
/// subscription; the same wake leaves once it is on (control). RED: dropping the
/// `if !self.config.enabled` early return in `drain_once`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t6_the_install_switch_off_sends_zero_through_an_existing_subscription() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let on = worker(&relay, &receiver, &resolver, true);
    let off = worker(&relay, &receiver, &resolver, false);
    subscribe(&app, &f, &on, CALLBACK)
        .await
        .expect("subscribed");
    append_job(&su, &f).await;
    let calls_before = resolver.calls();
    let stats = off.drain_once().await.expect("off drain");
    assert_eq!(stats, Default::default(), "nothing read");
    assert_eq!(receiver.deliveries().len(), 0);
    assert_eq!(resolver.calls(), calls_before, "no resolution either");
    // A verification queued while off is not performed either.
    let g = seed(&su, &app).await;
    assert!(matches!(
        begin(&app, &g, CALLBACK).await,
        BeginSubscribe::Verifying { .. }
    ));
    off.drain_once().await.expect("off drain 2");
    assert_eq!(
        receiver.verifications().len(),
        1,
        "only the first fixture's"
    );
    // Control: the same wake leaves when the switch is on.
    assert_eq!(on.drain_once().await.expect("on drain").sent, 1);
}

// ---------------------------------------------------------------------------
// EV-T7 · EV7 — failures
// ---------------------------------------------------------------------------

/// `410` deletes the subscription and nothing is sent again; `413` is not retried; a `503` is
/// retried with the same event id, counted once against the caps. RED: retrying a 410/413, or a
/// retry that mints a new id.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t7_gone_deletes_too_large_is_not_retried_and_a_retry_keeps_the_event_id() {
    let (su, app, relay) = pools().await;

    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
    receiver.then(Answer::Status(410));
    append_job(&su, &f).await;
    w.drain_once().await.expect("drain 410");
    assert_eq!(receiver.deliveries().len(), 1);
    assert_eq!(
        count(&su, "agent_port_event_subscription", &f).await,
        0,
        "410 deletes"
    );
    append_job(&su, &f).await;
    w.drain_once().await.expect("drain after 410");
    assert_eq!(receiver.deliveries().len(), 1, "never sent again");

    isolate(&su).await;
    let g = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    subscribe(&app, &g, &w, CALLBACK).await.expect("subscribed");
    receiver.then(Answer::Status(413));
    append_job(&su, &g).await;
    w.drain_once().await.expect("drain 413");
    assert_eq!(receiver.deliveries().len(), 1, "413 is not retried");
    let (result, failures, suspended) = subscription_row(&su, &g).await;
    assert_eq!(
        (result.as_deref(), failures, suspended),
        (Some("http_413"), 1, false)
    );

    isolate(&su).await;
    let h = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    subscribe(&app, &h, &w, CALLBACK).await.expect("subscribed");
    receiver.then(Answer::Status(503));
    append_job(&su, &h).await;
    assert_eq!(w.drain_once().await.expect("drain 503").sent, 1);
    let deliveries = receiver.deliveries();
    assert_eq!(deliveries.len(), 2, "one retry");
    assert_eq!(
        deliveries[0].header("webhook-id"),
        deliveries[1].header("webhook-id")
    );
    assert_eq!(deliveries[0].body, deliveries[1].body, "the same event");
    assert!(deliveries.iter().all(Received::signature_verifies));
    let sent: i64 = sqlx::query_scalar(
        "SELECT cardinality(recent_sent_at)::bigint FROM agent_port_event_subscription WHERE connection_id=$1",
    )
    .bind(h.connection)
    .fetch_one(&su)
    .await
    .expect("sent count");
    assert_eq!(sent, 1, "a retry is not a second send against the caps");
}

/// Five failed deliveries in a row suspend the subscription; nothing is sent after that and the
/// status says so. RED: removing the `suspended_at` write or its check in the liveness join.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t7_consecutive_failures_suspend_the_subscription() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
    receiver.always(Answer::Status(404));
    for round in 1..=events::SUSPEND_AFTER_CONSECUTIVE_FAILURES {
        append_job(&su, &f).await;
        w.drain_once().await.expect("drain");
        rewind_window(&su, &f).await;
        let (_, failures, suspended) = subscription_row(&su, &f).await;
        assert_eq!(failures, round);
        assert_eq!(
            suspended,
            round == events::SUSPEND_AFTER_CONSECUTIVE_FAILURES
        );
    }
    let before = receiver.deliveries().len();
    append_job(&su, &f).await;
    w.drain_once().await.expect("drain after suspension");
    assert_eq!(
        receiver.deliveries().len(),
        before,
        "a suspended subscription sends nothing"
    );
}

/// Five failing deliveries in a row stop the subscription (the path
/// `ev_t7_consecutive_failures_suspend_the_subscription` measures step by step).
async fn suspend_by_failures(su: &PgPool, f: &Fixture, w: &Worker, receiver: &MockReceiver) {
    receiver.always(Answer::Status(404));
    for _ in 0..events::SUSPEND_AFTER_CONSECUTIVE_FAILURES {
        append_job(su, f).await;
        w.drain_once().await.expect("drain (failing delivery)");
        rewind_window(su, f).await;
    }
    let (_, failures, suspended) = subscription_row(su, f).await;
    assert_eq!(
        (failures, suspended),
        (events::SUSPEND_AFTER_CONSECUTIVE_FAILURES, true),
        "the subscription stopped itself"
    );
}

/// The subscription's end, in microseconds since the epoch.
async fn expires_micros(su: &PgPool, f: &Fixture) -> i64 {
    sqlx::query_scalar(
        "SELECT (extract(epoch FROM expires_at) * 1000000)::bigint \
           FROM agent_port_event_subscription WHERE connection_id = $1",
    )
    .bind(f.connection)
    .fetch_one(su)
    .await
    .expect("subscription end")
}

/// A stopped subscription resumes only through a fresh verification round trip: the same
/// address and secret go to the receiver again under the id it already knows (EV-T13), the stop
/// and the failure count are cleared, and the next job signals. Control: while the subscription is
/// live the same call is a refresh in place (same id, no verification). RED: letting a suspended
/// row take the refresh path in `begin_subscribe_in_tx` answers with no verification and leaves
/// the row stopped.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t7_a_suspended_subscription_resumes_only_through_a_fresh_verification() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    let first = subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
    let refreshed = subscribe(&app, &f, &w, CALLBACK).await.expect("refreshed");
    assert_eq!(
        refreshed.subscription_id, first.subscription_id,
        "control: a live subscription refreshes in place"
    );
    assert_eq!(
        receiver.verifications().len(),
        1,
        "control: a refresh sends no verification"
    );

    suspend_by_failures(&su, &f, &w, &receiver).await;
    receiver.always(Answer::Echo);
    let resumed = subscribe(&app, &f, &w, CALLBACK)
        .await
        .expect("verified again");
    assert_eq!(
        receiver.verifications().len(),
        2,
        "a stopped subscription is verified again before it resumes"
    );
    assert_eq!(
        resumed.subscription_id, first.subscription_id,
        "the address keeps its id through the fresh verification"
    );
    assert_eq!(
        receiver.verifications()[1].header(events::SUBSCRIPTION_ID_HEADER),
        first.subscription_id,
        "and the receiver is asked under that id"
    );
    let (_, failures, suspended) = subscription_row(&su, &f).await;
    assert_eq!(
        (failures, suspended),
        (0, false),
        "the verified call clears the stop and the failure count"
    );

    let before = receiver.deliveries().len();
    append_job(&su, &f).await;
    assert_eq!(
        w.drain_once().await.expect("drain after resuming").sent,
        1,
        "the resumed subscription signals again"
    );
    let deliveries = receiver.deliveries();
    assert_eq!(deliveries.len(), before + 1);
    assert_eq!(
        deliveries[before].header(events::SUBSCRIPTION_ID_HEADER),
        resumed.subscription_id
    );
}

/// A stopped subscription does not outlive its lifetime by being called again: a re-subscribe
/// whose verification fails answers the failure, leaves the end where it was and the row
/// stopped, and once the end passes the sender's sweep removes the row. Control: refreshing a
/// live subscription moves its end forward. RED: letting a suspended row take the refresh path
/// in `begin_subscribe_in_tx` answers success with no verification and pushes the end out.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t7_a_suspended_subscription_does_not_outlive_its_lifetime_by_refreshing() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
    let shorten = "UPDATE agent_port_event_subscription \
                      SET expires_at = now() + interval '1 hour' WHERE connection_id = $1";
    sqlx::query(shorten)
        .bind(f.connection)
        .execute(&su)
        .await
        .expect("shorten (control)");
    let live_end = expires_micros(&su, &f).await;
    assert!(
        matches!(
            begin(&app, &f, CALLBACK).await,
            BeginSubscribe::Refreshed { .. }
        ),
        "control: a live subscription refreshes"
    );
    assert!(
        expires_micros(&su, &f).await > live_end,
        "control: a refresh moves the end forward"
    );

    suspend_by_failures(&su, &f, &w, &receiver).await;
    sqlx::query(shorten)
        .bind(f.connection)
        .execute(&su)
        .await
        .expect("shorten (stopped)");
    let stopped_end = expires_micros(&su, &f).await;
    receiver.always(Answer::Status(500));
    for call in 1..events::VERIFY_FAILURES_BEFORE_BLOCK {
        assert_eq!(
            subscribe(&app, &f, &w, CALLBACK).await,
            Err("http_status".to_string()),
            "call {call}: the answer says the verification failed"
        );
    }
    assert_eq!(
        receiver.verifications().len(),
        1 + usize::try_from(events::VERIFY_FAILURES_BEFORE_BLOCK - 1).expect("small"),
        "each call on the stopped subscription went through verification"
    );
    assert_eq!(
        expires_micros(&su, &f).await,
        stopped_end,
        "a stopped subscription's end does not move"
    );
    let (_, failures, suspended) = subscription_row(&su, &f).await;
    assert_eq!(
        (failures, suspended),
        (events::SUSPEND_AFTER_CONSECUTIVE_FAILURES, true),
        "still stopped"
    );

    sqlx::query(
        "UPDATE agent_port_event_subscription \
            SET expires_at = now() - interval '1 second' WHERE connection_id = $1",
    )
    .bind(f.connection)
    .execute(&su)
    .await
    .expect("end passes");
    w.drain_once().await.expect("drain (sweep)");
    assert_eq!(
        count(&su, "agent_port_event_subscription", &f).await,
        0,
        "the stopped subscription ends at its end"
    );
}

/// EV-T13 · EV4: the id belongs to the address. A changed secret is verified again (EV3) under the
/// id the receiver already knows, and from then on only the new secret signs; another address is
/// another subscription with another id. RED: a random id for every verification in
/// `begin_subscribe_in_tx`, or keeping the id when the address changed.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t13_a_changed_secret_keeps_the_id_and_a_changed_address_does_not() {
    const ELSEWHERE: &str = "https://receiver.example.com/oort/other";
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    let first = subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");

    let rotated = subscribe_with(&app, &f, &w, CALLBACK, NEXT_SECRET)
        .await
        .expect("verified with the next secret");
    assert_eq!(rotated.subscription_id, first.subscription_id);
    let verifications = receiver.verifications();
    assert_eq!(verifications.len(), 2, "a changed secret is verified");
    assert_eq!(
        verifications[1].header(events::SUBSCRIPTION_ID_HEADER),
        first.subscription_id
    );
    append_job(&su, &f).await;
    assert_eq!(w.drain_once().await.expect("drain").sent, 1);
    for signed in [&verifications[1], &receiver.deliveries()[0]] {
        assert!(!signed.signature_verifies(), "the old secret signs nothing");
        assert!(signed.signed_by(&NEXT_KEY));
    }

    let moved = subscribe_with(&app, &f, &w, ELSEWHERE, NEXT_SECRET)
        .await
        .expect("verified at the other address");
    assert_ne!(moved.subscription_id, first.subscription_id);
    assert_eq!(count(&su, "agent_port_event_subscription", &f).await, 1);
}

/// Every line of `f`'s connection that says a subscription ended: (reason, whose act, the detail's
/// keys and host).
async fn end_lines(su: &PgPool, f: &Fixture) -> Vec<(String, Option<Uuid>, Value)> {
    sqlx::query_as(
        "SELECT detail->>'reason', actor_member_id, detail - 'reason' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent_port.events.ended' \
            AND target_type = 'hosted_agent_connection' AND target_id = $2 \
          ORDER BY created_at",
    )
    .bind(f.workspace)
    .bind(f.connection)
    .fetch_all(su)
    .await
    .expect("end lines")
}

/// EV-T13 · EV4 (ADR-0162 증보 21 DP6): the row of an ended subscription is gone, and its id is not.
/// The same connection subscribing again with the same address is checked under the id the receiver
/// filed its secret under, whichever way the subscription ended: unsubscribed, run out, answered
/// `410`, switched off. Another address, and another connection of the same workspace with the same
/// address, have other ids. EV10: each end the host did not ask for left one line that names the host
/// and says why. RED: a random id in `begin_subscribe_in_tx`; an id derived without the address or
/// without the connection; `delete_expired_subscriptions` or `set_workspace_switch_in_tx` without its
/// line.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t13_the_same_address_has_the_same_id_after_the_subscription_is_gone() {
    const ELSEWHERE: &str = "https://receiver.example.com/oort/other";
    let mut seen: Vec<String> = Vec::new();
    for end in ["unsubscribed", "expired", "gone", "switch_off"] {
        let (su, app, relay) = pools().await;
        let f = seed(&su, &app).await;
        let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
        let w = worker(&relay, &receiver, &resolver, true);
        let first = subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
        let (ws, conn) = (f.workspace, f.connection);
        match end {
            "unsubscribed" => {
                with_tenant_tx(&app, ws, move |c| {
                    Box::pin(async move { events::unsubscribe_in_tx(c, ws, conn, CALLBACK).await })
                })
                .await
                .expect("unsubscribe");
            }
            "expired" => {
                sqlx::query(
                    "UPDATE agent_port_event_subscription SET expires_at = now() - interval '1 second' \
                      WHERE connection_id = $1",
                )
                .bind(conn)
                .execute(&su)
                .await
                .expect("the end passes");
                w.drain_once().await.expect("the sweep");
            }
            "gone" => {
                receiver.then(Answer::Status(410));
                append_job(&su, &f).await;
                w.drain_once().await.expect("the 410");
            }
            _ => {
                assert_eq!(set_switch(&app, &f, false).await, 1);
                set_switch(&app, &f, true).await;
            }
        }
        assert_eq!(count(&su, "agent_port_event_subscription", &f).await, 0);
        let detail =
            serde_json::json!({"schema": "momo.agent_port.events.ended.v1", "host": RECEIVER_HOST});
        assert_eq!(
            end_lines(&su, &f).await,
            match end {
                "expired" => vec![("expired".to_string(), None, detail)],
                "switch_off" => vec![("switch_off".to_string(), Some(f.human), detail)],
                _ => Vec::new(), // these two have lines of their own
            },
            "{end}"
        );

        let again = subscribe(&app, &f, &w, CALLBACK).await.expect("again");
        assert_eq!(again.subscription_id, first.subscription_id, "{end}");
        let verifications = receiver.verifications();
        assert_eq!(verifications.len(), 2, "{end}: checked again");
        assert_eq!(
            verifications[1].header(events::SUBSCRIPTION_ID_HEADER),
            first.subscription_id,
            "{end}: under the id it knows"
        );
        let moved = subscribe(&app, &f, &w, ELSEWHERE).await.expect("moved");
        let back = subscribe(&app, &f, &w, CALLBACK).await.expect("back");
        assert_eq!(back.subscription_id, first.subscription_id, "{end}");
        let next_to_it = seed_in(&su, &app, ws).await;
        let other = subscribe(&app, &next_to_it, &w, CALLBACK)
            .await
            .expect("other");
        seen.extend([
            first.subscription_id,
            moved.subscription_id,
            other.subscription_id,
        ]);
    }
    let all = seen.len();
    seen.sort();
    seen.dedup();
    assert_eq!(seen.len(), all, "one id per connection and address");
}

/// EV-T13 · EV4: work that comes while a changed secret is being checked waits for the check, and
/// its signal is signed with the secret that came out of it. The id stays the same, so a receiver
/// that already holds the next secret under it would answer the old signature 401, and the read mark
/// would be spent. A check that fails, or that nobody finishes, holds nothing back for longer. RED:
/// dropping the pending verification from `claim_event_batch`, or its deadline.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t13_a_signal_due_while_a_changed_secret_is_checked_waits_for_the_check() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    let first = subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");

    append_job(&su, &f).await;
    let rotated = subscribe_with(&app, &f, &w, CALLBACK, NEXT_SECRET)
        .await
        .expect("verified with the next secret");
    assert_eq!(rotated.subscription_id, first.subscription_id);
    assert_eq!(
        receiver.deliveries().len(),
        0,
        "the drain that checked the next secret signed nothing with the old one"
    );
    assert_eq!(w.drain_once().await.expect("after the check").sent, 1);
    let deliveries = receiver.deliveries();
    assert!(deliveries[0].signed_by(&NEXT_KEY), "the wake was kept");
    assert_eq!(
        deliveries[0].header(events::SUBSCRIPTION_ID_HEADER),
        first.subscription_id
    );

    // The check fails: the secret the receiver still holds signs the signal.
    rewind_window(&su, &f).await;
    append_job(&su, &f).await;
    receiver.then(Answer::WrongEcho);
    assert_eq!(
        subscribe_with(&app, &f, &w, CALLBACK, SECRET).await,
        Err("challenge_failed".to_string())
    );
    assert_eq!(receiver.deliveries().len(), 1, "held during the check");
    assert_eq!(w.drain_once().await.expect("after the failure").sent, 1);
    assert!(receiver.deliveries()[1].signed_by(&NEXT_KEY));

    // Nobody finishes the check (the api that asked went away): it holds until its deadline only.
    rewind_window(&su, &f).await;
    append_job(&su, &f).await;
    assert!(matches!(
        begin_with(&app, &f, CALLBACK, SECRET).await,
        BeginSubscribe::Verifying { .. }
    ));
    assert_eq!(w.drain_once().await.expect("under way").sent, 0);
    sqlx::query(
        "UPDATE agent_port_event_verification SET deadline_at = now() - interval '1 second' \
          WHERE connection_id = $1",
    )
    .bind(f.connection)
    .execute(&su)
    .await
    .expect("the deadline passes");
    assert_eq!(w.drain_once().await.expect("past the deadline").sent, 1);
    assert!(receiver.deliveries()[2].signed_by(&NEXT_KEY));
}

/// A receiver whose host subscribes again while the first delivery is on its way, with `secret` and,
/// when `left` is set, after it unsubscribed: what a second sender process makes possible.
struct SubscribesMeanwhile {
    receiver: MockReceiver,
    app: PgPool,
    f: Fixture,
    left: bool,
    secret: &'static str,
}

impl EventTransport for SubscribesMeanwhile {
    async fn post(
        &self,
        url: &OutboundUrl,
        pinned: SocketAddr,
        headers: &[(&'static str, String)],
        body: &[u8],
    ) -> TransportAnswer {
        if self.receiver.deliveries().is_empty() {
            if self.left {
                let (ws, conn) = (self.f.workspace, self.f.connection);
                with_tenant_tx(&self.app, ws, move |c| {
                    Box::pin(async move { events::unsubscribe_in_tx(c, ws, conn, CALLBACK).await })
                })
                .await
                .expect("unsubscribe");
            }
            let BeginSubscribe::Verifying { verification_id } =
                begin_with(&self.app, &self.f, CALLBACK, self.secret).await
            else {
                panic!("verified before it stands");
            };
            finish(&self.app, &self.f, verification_id, true)
                .await
                .expect("the subscription stands");
        }
        self.receiver.post(url, pinned, headers, body).await
    }
}

/// EV-T13 · EV7: a delivery belongs to the secret that signed it. Once the subscription has the next
/// one, the old one signs no retry, and what the receiver answered to it (a 410, a 401, even a
/// 200) is not written on the changed subscription, although the id is the same. RED: matching
/// `subscription_still_live` or one arm of `record_event_delivery` by the id alone.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t13_a_delivery_under_way_does_not_touch_the_subscription_whose_secret_changed() {
    a_delivery_under_way_belongs_to_what_it_left_for(false, NEXT_SECRET, &NEXT_KEY).await;
}

/// The same of a subscription that ended meanwhile and was made again with the very secret it had:
/// id, address and secret are the same, and still a late `410` to the ended one does not take the new
/// one away. What tells them apart is the sealed value, which every verification makes anew. RED:
/// matching by the id alone, or by the id and the opened secret.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t13_a_delivery_under_way_does_not_touch_the_subscription_made_again_after_the_end() {
    a_delivery_under_way_belongs_to_what_it_left_for(true, SECRET, &KEY).await;
}

async fn a_delivery_under_way_belongs_to_what_it_left_for(
    left: bool,
    secret: &'static str,
    key: &[u8],
) {
    for answer in [
        Answer::Status(503),
        Answer::Status(410),
        Answer::Status(401),
        Answer::Echo,
    ] {
        let (su, app, relay) = pools().await;
        let f = seed(&su, &app).await;
        let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
        let w = worker(&relay, &receiver, &resolver, true);
        subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
        append_job(&su, &f).await;
        receiver.then(answer);
        let other = EventSignalWorker::with_resolver(
            relay.clone(),
            SubscribesMeanwhile {
                receiver: receiver.clone(),
                app: app.clone(),
                f,
                left,
                secret,
            },
            resolver.clone(),
            config(true),
        );
        other.drain_once().await.expect("drain");
        let deliveries = receiver.deliveries();
        assert_eq!(
            deliveries.len(),
            1,
            "{answer:?}: no retry of what it left for"
        );
        assert!(deliveries[0].signature_verifies(), "control: signed before");
        assert_eq!(
            count(&su, "agent_port_event_subscription", &f).await,
            1,
            "{answer:?}: the subscription made meanwhile stands"
        );
        assert_eq!(
            subscription_row(&su, &f).await,
            (None, 0, false),
            "{answer:?}: and carries nothing of the old answer"
        );

        rewind_window(&su, &f).await;
        append_job(&su, &f).await;
        assert_eq!(w.drain_once().await.expect("the next wake").sent, 1);
        assert!(receiver.deliveries()[1].signed_by(key));
    }
}

/// EV-T15 · P6: a host may bring a new secret with every refresh, and each one is a verification.
/// Granted the floor and refreshing halfway through, it is never capped, so the subscription never
/// runs out. RED: a floor of 15 minutes (the sixth verification of the hour is refused, and so on
/// until the subscription ends).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t15_a_new_secret_at_every_early_refresh_never_reaches_the_verification_cap() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    let granted = events::granted_ttl_seconds(Some(1));
    let halfway = granted / 2;
    let rounds = 3 * 60 * 60 / halfway;
    for round in 0..rounds {
        let secret = if round % 2 == 0 { SECRET } else { NEXT_SECRET };
        assert!(!count_attempt(&app, &f).await, "round {round}: capped");
        let verification_id = match begin_lasting(&app, &f, CALLBACK, secret, granted).await {
            BeginSubscribe::Verifying { verification_id } => verification_id,
            other => panic!("round {round} of {rounds}, every {halfway}s: {other:?}"),
        };
        w.drain_once().await.expect("drain (verification)");
        finish(&app, &f, verification_id, true)
            .await
            .expect("the subscription stands");
        for pass in [
            "UPDATE agent_port_event_attempt \
                SET attempted_at = attempted_at - $2::bigint * interval '1 second' \
              WHERE connection_id = $1",
            "UPDATE agent_port_event_subscription \
                SET expires_at = expires_at - $2::bigint * interval '1 second' \
              WHERE connection_id = $1",
        ] {
            sqlx::query(pass)
                .bind(f.connection)
                .bind(halfway)
                .execute(&su)
                .await
                .expect("time passes");
        }
    }
    assert_eq!(receiver.verifications().len() as i64, rounds);
}

/// EV4 · EV3: a subscription past its end is over, also while its row still waits for the sender's
/// sweep. The same call again is a new verification (under the id the receiver knows), not a
/// refresh. EV10: either way the end has its one line, whether the sweep or the call gets to the row
/// first. Control: a moment before the end it is a refresh and nothing ended. RED: letting a row past
/// its end take the refresh path in `begin_subscribe_in_tx`, or `finish_subscribe_in_tx` taking its
/// place without a line.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t13_a_subscription_past_its_end_is_checked_again_before_it_resumes() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    let first = subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
    let ends = |end: &'static str| {
        let su = su.clone();
        async move {
            sqlx::query(&format!(
                "UPDATE agent_port_event_subscription SET expires_at = now() + interval '{end}' \
                  WHERE connection_id = $1"
            ))
            .bind(f.connection)
            .execute(&su)
            .await
            .expect("move the end");
        }
    };
    ends("5 minutes").await;
    subscribe(&app, &f, &w, CALLBACK).await.expect("refreshed");
    assert_eq!(receiver.verifications().len(), 1, "control: a refresh");
    assert_eq!(end_lines(&su, &f).await, Vec::new(), "control: no end");

    ends("-1 second").await;
    let resumed = subscribe(&app, &f, &w, CALLBACK).await.expect("resumed");
    let verifications = receiver.verifications();
    assert_eq!(verifications.len(), 2, "checked again");
    for id in [
        verifications[1].header(events::SUBSCRIPTION_ID_HEADER),
        &resumed.subscription_id,
    ] {
        assert_eq!(id, first.subscription_id, "under the id it knows");
    }
    append_job(&su, &f).await;
    assert_eq!(w.drain_once().await.expect("drain").sent, 1);
    let line = |su: PgPool| async move {
        let lines = end_lines(&su, &f).await;
        assert!(lines.iter().all(|(reason, by, detail)| {
            reason == "expired" && by.is_none() && detail["host"] == RECEIVER_HOST
        }));
        lines.len()
    };
    assert_eq!(line(su.clone()).await, 1, "the sweep's");

    // The end comes while the next secret is being checked. The call takes the place of the row before
    // the sweep gets there, and what the sweep then finds has not ended.
    let BeginSubscribe::Verifying { verification_id } =
        begin_with(&app, &f, CALLBACK, NEXT_SECRET).await
    else {
        panic!("a changed secret is verified");
    };
    w.drain_once().await.expect("the check");
    ends("-1 second").await;
    finish(&app, &f, verification_id, true)
        .await
        .expect("resumed");
    assert_eq!(line(su.clone()).await, 2, "the call's");
    w.drain_once().await.expect("the sweep");
    assert_eq!(line(su.clone()).await, 2, "and no second one");
}

// ---------------------------------------------------------------------------
// EV-T1 ④ · P6 — caps
// ---------------------------------------------------------------------------

/// The 25th send in an hour leaves, the 26th is held (`capped`); the 500th in a day leaves, the
/// 501st is held. RED: removing the cap comparison in `decide_event_send`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t1_the_hourly_and_daily_caps_hold_the_signal() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
    let fill = |sql: &'static str| {
        let su = su.clone();
        async move {
            sqlx::query(sql)
                .bind(f.connection)
                .execute(&su)
                .await
                .expect("fill recent sends");
        }
    };
    fill(
        "UPDATE agent_port_event_subscription SET recent_sent_at = \
           ARRAY(SELECT now() - make_interval(mins => g) FROM generate_series(1, 24) g) \
         WHERE connection_id = $1",
    )
    .await;
    append_job(&su, &f).await;
    assert_eq!(
        w.drain_once().await.expect("25th").sent,
        1,
        "the 25th leaves"
    );
    rewind_window(&su, &f).await;
    append_job(&su, &f).await;
    let held = w.drain_once().await.expect("26th");
    assert_eq!((held.sent, held.capped), (0, 1), "the 26th is held");
    assert_eq!(subscription_row(&su, &f).await.0.as_deref(), Some("capped"));

    fill(
        "UPDATE agent_port_event_subscription SET recent_sent_at = \
           ARRAY(SELECT now() - interval '2 hours' - make_interval(secs => g) \
                   FROM generate_series(1, 499) g), window_started_at = NULL \
         WHERE connection_id = $1",
    )
    .await;
    append_job(&su, &f).await;
    assert_eq!(
        w.drain_once().await.expect("500th").sent,
        1,
        "the 500th leaves"
    );
    rewind_window(&su, &f).await;
    append_job(&su, &f).await;
    let held = w.drain_once().await.expect("501st");
    assert_eq!((held.sent, held.capped), (0, 1), "the 501st is held");
    assert_eq!(receiver.deliveries().len(), 2);
}

// ---------------------------------------------------------------------------
// EV-T9 — why a signal leaves
// ---------------------------------------------------------------------------

/// Plain messages never send; the agent's own message does not even enter its inbox (the
/// fan-out skips the author — this test pins that), so it cannot wake it. Control: a job sends.
/// RED: dropping the author skip in `fan_out_message_reference_in_tx` bumps the inbox, or
/// dropping the plain-message branch of `decide_event_send` sends.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t9_plain_messages_send_zero_and_the_agents_own_message_enters_no_inbox() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    subscribe(&app, &f, &w, CALLBACK).await.expect("subscribed");
    append_job(&su, &f).await;
    assert_eq!(w.drain_once().await.expect("control").sent, 1, "control");
    rewind_window(&su, &f).await;

    let before = inbox_seq(&su, &f).await;
    for _ in 0..3 {
        append_message(&su, &f, f.human, "hello").await;
    }
    assert_eq!(
        inbox_seq(&su, &f).await,
        before + 3,
        "the human's messages reach the inbox"
    );
    let stats = w.drain_once().await.expect("drain plain");
    assert_eq!(stats.sent, 0, "plain messages never send");
    assert_eq!(stats.advanced, 1, "the mark moves past them");

    let before = inbox_seq(&su, &f).await;
    append_message(&su, &f, f.agent, "my own words").await;
    assert_eq!(
        inbox_seq(&su, &f).await,
        before,
        "the author never receives its own message"
    );
    let wakes: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM hosted_agent_inbox_event \
          WHERE connection_id = $1 AND inbox_seq > $2",
    )
    .bind(f.connection)
    .bind(before)
    .fetch_one(&su)
    .await
    .expect("rows");
    assert_eq!(wakes, 0);
    w.drain_once().await.expect("drain own");
    assert_eq!(receiver.deliveries().len(), 1, "only the control signal");
}

// ---------------------------------------------------------------------------
// EV-T10 · EV2 ② — address rules and pinning
// ---------------------------------------------------------------------------

/// Every refused address shape, and a name with a private or loopback answer, yields zero requests
/// and no subscription. RED: removing one rule of `vet_callback_url` or the any-private check.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t10_refused_addresses_make_no_request_and_no_subscription() {
    let (su, app, relay) = pools().await;
    let allow = vec![RECEIVER_HOST.to_string()];
    let shapes = [
        (
            "https://receiver.example.com:8443/x",
            events::CallbackRefusal::Port,
        ),
        (
            "https://user@receiver.example.com/x",
            events::CallbackRefusal::UserInfo,
        ),
        (
            "https://user:pw@receiver.example.com/x",
            events::CallbackRefusal::UserInfo,
        ),
        (
            "https://93.184.216.34/x",
            events::CallbackRefusal::IpLiteral,
        ),
        (
            "https://[2606:2800:220:1::]/x",
            events::CallbackRefusal::IpLiteral,
        ),
        ("https://1572395042/x", events::CallbackRefusal::IpLiteral),
        (
            "https://elsewhere.example.org/x",
            events::CallbackRefusal::NotAllowlisted,
        ),
        (
            "http://receiver.example.com/x",
            events::CallbackRefusal::NotHttps,
        ),
    ];
    for (url, refusal) in shapes {
        // What the api answers before it queues anything.
        assert_eq!(
            events::vet_callback_url(url, &allow).err(),
            Some(refusal),
            "{url}"
        );
        assert!(
            events::vet_callback_url(url, &[]).is_err(),
            "{url}: empty allowlist"
        );
    }
    assert!(
        events::vet_callback_url(CALLBACK, &allow).is_ok(),
        "control"
    );
    assert!(
        events::vet_callback_url(CALLBACK, &[]).is_err(),
        "empty allowlist refuses all"
    );

    // The sender's own check, even when a refused address reached the queue.
    for (url, answers) in [
        ("https://receiver.example.com:8443/x", None),
        ("https://user@receiver.example.com/x", None),
        ("https://93.184.216.34/x", None),
        ("https://elsewhere.example.org/x", None),
        (CALLBACK, Some(vec![PUBLIC_IP, PRIVATE_IP])),
        (CALLBACK, Some(vec![LOOPBACK_IP])),
    ] {
        isolate(&su).await;
        let f = seed(&su, &app).await;
        let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
        if let Some(answers) = answers.clone() {
            resolver.always(answers);
        }
        let w = worker(&relay, &receiver, &resolver, true);
        assert_eq!(
            subscribe(&app, &f, &w, url).await,
            Err("address_refused".to_string()),
            "{url} {answers:?}"
        );
        assert_eq!(receiver.all().len(), 0, "{url} {answers:?}: zero requests");
        assert_eq!(
            resolver.calls(),
            usize::from(answers.is_some()),
            "{url}: a shape refusal never resolves"
        );
        assert_eq!(count(&su, "agent_port_event_subscription", &f).await, 0);
    }
}

/// Pinning: the resolver answers a public address once, then loopback forever. The verification
/// dials the checked public address; the delivery's own fresh check sees loopback and refuses, so
/// the loopback side receives nothing, and every request resolved exactly once. RED: a second
/// resolution at connect time, or skipping the per-request check.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t10_each_request_is_pinned_to_the_address_it_checked() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    resolver.then(vec![PUBLIC_IP]);
    resolver.always(vec![LOOPBACK_IP]);
    let w = worker(&relay, &receiver, &resolver, true);
    subscribe(&app, &f, &w, CALLBACK)
        .await
        .expect("subscribed on the public answer");
    assert_eq!(resolver.calls(), 1);
    append_job(&su, &f).await;
    let stats = w.drain_once().await.expect("drain");
    assert_eq!(stats.sent, 0);
    assert_eq!(resolver.calls(), 2, "one resolution per request");
    let all = receiver.all();
    assert_eq!(all.len(), 1, "only the verification left");
    assert!(all.iter().all(|r| r.pinned.ip() == PUBLIC_IP));
    assert!(
        all.iter().all(|r| r.pinned.ip() != LOOPBACK_IP),
        "loopback receives nothing"
    );
    let (result, failures, _) = subscription_row(&su, &f).await;
    assert_eq!((result.as_deref(), failures), (Some("address_refused"), 1));
}

// ---------------------------------------------------------------------------
// EV-T11 · EV3 — attempt caps
// ---------------------------------------------------------------------------

/// Ten subscribe attempts an hour per connection (counted whatever the outcome); three failed
/// verifications in a row block subscribing; five verifications an hour; another connection is
/// untouched. RED: removing the attempt count, the block, or the verify cap.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t11_attempt_caps_and_the_verification_block_are_per_connection() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let other = seed(&su, &app).await;
    for attempt in 1..=events::SUBSCRIBE_ATTEMPTS_PER_HOUR {
        assert!(!count_attempt(&app, &f).await, "attempt {attempt}");
    }
    assert!(count_attempt(&app, &f).await, "attempt 11 is refused");
    assert!(
        !count_attempt(&app, &other).await,
        "another connection is untouched"
    );

    isolate(&su).await;
    let g = seed(&su, &app).await;
    let h = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    receiver.always(Answer::Status(500));
    let w = worker(&relay, &receiver, &resolver, true);
    for _ in 0..events::VERIFY_FAILURES_BEFORE_BLOCK {
        assert_eq!(
            subscribe(&app, &g, &w, CALLBACK).await,
            Err("http_status".to_string())
        );
    }
    assert_eq!(begin(&app, &g, CALLBACK).await, BeginSubscribe::Blocked);
    assert_eq!(
        receiver.verifications().len(),
        usize::try_from(events::VERIFY_FAILURES_BEFORE_BLOCK).expect("small"),
        "blocked: no request"
    );
    assert!(matches!(
        begin(&app, &h, CALLBACK).await,
        BeginSubscribe::Verifying { .. }
    ));

    isolate(&su).await;
    let k = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    for n in 0..events::VERIFY_ATTEMPTS_PER_HOUR {
        let url = format!("{CALLBACK}/{n}");
        subscribe(&app, &k, &w, &url).await.expect("verified");
    }
    assert_eq!(
        begin(&app, &k, &format!("{CALLBACK}/last")).await,
        BeginSubscribe::AttemptCapped
    );
    assert_eq!(
        receiver.verifications().len(),
        usize::try_from(events::VERIFY_ATTEMPTS_PER_HOUR).expect("small")
    );
}

// ---------------------------------------------------------------------------
// EV-T8 · EV9 — one receiver per connection
// ---------------------------------------------------------------------------

/// A connection with a doorbell takes no subscription (RED: removing the doorbell check in
/// `begin_subscribe_in_tx`); a connection with a subscription reads as such to the doorbell
/// route. The route's own 409 is measured over HTTP by
/// `agent_port_events_conformance_pg::ev_t8_a_connection_with_a_subscription_takes_no_doorbell`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t8_a_doorbell_and_a_subscription_exclude_each_other() {
    let (su, app, relay) = pools().await;
    let f = seed(&su, &app).await;
    let sealed = momo_webhook::seal_doorbell_secret("doorbell-bearer", MASTER_KEY).expect("seal");
    sqlx::query(
        "INSERT INTO hosted_agent_doorbell \
           (workspace_id, connection_id, url, secret_sealed, secret_masked, registered_by) \
         VALUES ($1,$2,'https://example.com/hook',$3,'••••arer',$4)",
    )
    .bind(f.workspace)
    .bind(f.connection)
    .bind(sealed)
    .bind(f.human)
    .execute(&su)
    .await
    .expect("doorbell");
    assert_eq!(
        begin(&app, &f, CALLBACK).await,
        BeginSubscribe::DoorbellPresent
    );
    assert_eq!(count(&su, "agent_port_event_verification", &f).await, 0);

    let g = seed(&su, &app).await;
    let (receiver, resolver) = (MockReceiver::new(), ScriptedResolver::public());
    let w = worker(&relay, &receiver, &resolver, true);
    let (ws, conn) = (g.workspace, g.connection);
    let has = |app: PgPool| async move {
        with_tenant_tx(&app, ws, move |c| {
            Box::pin(async move { events::has_event_subscription_in_tx(c, ws, conn).await })
        })
        .await
        .expect("has subscription")
    };
    assert!(!has(app.clone()).await, "control");
    subscribe(&app, &g, &w, CALLBACK).await.expect("subscribed");
    assert!(
        has(app.clone()).await,
        "the doorbell route refuses this connection"
    );
}
