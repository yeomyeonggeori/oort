#![allow(dead_code)]
//! #6740 — 바깥 에이전트 호스트의 모의(HTTP로만 부르는 클라이언트)와 그 모의가 붙는 서버.
//!
//! 두 PostgreSQL 시험(`external_host_static_mock_pg.rs` · `external_host_oauth_mock_pg.rs`)이
//! 함께 쓰고, 뒤따르는 칸(OAuth 연결 만들기 · OAuth 전용 호스트 맞춤 · 사건 구독)이 수용 시험으로
//! 다시 써요. 세 가지를 담아요.
//!
//! * [`start_mock_server`] — 실제 Axum 라우터를 `momo_app`(NOBYPASSRLS) 풀 위에 띄워요. 포트를
//!   **먼저** 잡고 그 주소를 OAuth 발급자로 넣어서, 모의가 알림 문서에 적힌 주소를 글자 그대로
//!   따라가도 이 서버에 닿아요. Origin 설정 값도 고를 수 있어요(`apps_pg::start_server`는 늘 비움).
//! * [`MockHost`] — 요청마다 판을 싣는 새 꼴(`2026-07-28`)과 `initialize`로 시작하는 옛 꼴
//!   (`2025-11-25`)을 둘 다 말하는 클라이언트예요. 서버 안쪽 함수는 부르지 않아요.
//! * [`Walk`] — 걸음마다 「지금 무엇을 답했나」를 적는 기록이에요. 시험은 걸음 중간에 멈추지
//!   않고 끝까지 적은 뒤, 기록 전체를 「지금의 답」 표와 한 번에 대조해요. 어긋나면 표 전체를
//!   보여 줘서 한 번 돌려 어느 줄이 달라졌는지 다 보이게 해요. 고치는 칸은 표의 그 줄을 뒤집어요.
//!
//! 이 모듈은 루프백(`127.0.0.1`)의 시험 서버에만 요청을 보내요. 돌아갈 주소(`redirect_uri`)는
//! 등록만 하고 부르지 않아요. 이름 · 글은 모두 지어낸 것이에요.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, AgentPortOauthConfig,
    CohostedAgentConfig, RegisteredOauthClient, SettingsConfig,
};
use momo_server::{build_app, AppState};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::apps_pg::TEST_JWT_SECRET;

pub const MODERN: &str = "2026-07-28";
pub const LEGACY: &str = "2025-11-25";
pub const PORT_PATH: &str = "/v1/mcp/agent-port";
pub const ACCEPT: &str = "application/json, text/event-stream";
/// 동의 화면 주소. 서버가 `request=`를 붙여 이리로 보내요. 모의는 이 주소를 부르지 않고
/// `Location`에서 `request=`만 읽어요(사람이 보는 화면을 대신해요).
pub const CONSENT_PATH: &str = "/mock-consent";
/// 고정 값 연결의 정식 자격이 받는 여섯 범위(`apps_pg::seed_hosted_agent`와 같아요).
pub const HOSTED_SCOPES: [&str; 6] = [
    "agent:port:connect",
    "agent:inbox:read",
    "messages:read",
    "messages:write",
    "agent:jobs:read",
    "agent:runs:callback",
];

// ---------------------------------------------------------------------------
// 서버
// ---------------------------------------------------------------------------

/// 모의가 붙는 서버의 설정. 처음 값은 **기본 서버**예요: 받은함 전달 꺼짐 · Origin 비움 ·
/// OAuth 꺼짐.
#[derive(Clone, Default)]
pub struct MockServerOptions {
    /// `MOMO_HOSTED_DELIVERY_ENABLED`.
    pub hosted_delivery_enabled: bool,
    /// 에이전트 문이 받아 주는 Origin 하나(정규화된 꼴). `None`이면 Origin이 있는 호출은 모두 거절.
    pub external_origin: Option<String>,
    /// OAuth 인가 서버를 켜고 이 클라이언트 하나를 운영자 목록에 적어요: `(client_id, redirect_uri)`.
    pub oauth_client: Option<(String, String)>,
}

/// 포트를 먼저 잡고, 그 주소(`http://127.0.0.1:<port>`)를 발급자로 삼아 서버를 띄워요.
pub async fn start_mock_server(pool: PgPool, options: MockServerOptions) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind the mock-host server");
    let address: SocketAddr = listener.local_addr().expect("server address");
    let base = format!("http://{address}");
    let oauth = match &options.oauth_client {
        Some((client_id, redirect_uri)) => AgentPortOauthConfig::for_tests(
            &base,
            &format!("{base}{CONSENT_PATH}"),
            vec![RegisteredOauthClient {
                client_id: client_id.clone(),
                redirect_uris: vec![redirect_uri.clone()],
            }],
        ),
        None => AgentPortOauthConfig::default(),
    };
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_settings(SettingsConfig::default())
    .with_cohosted(
        CohostedAgentConfig::default(),
        Arc::new(momo_provider_probe::GuardedProviderProbe::new(
            momo_settings::EgressPolicy::default(),
            Duration::from_secs(5),
        )),
    )
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: "external-host-mock-gateway-secret".to_string(),
        allow_legacy_secret: false,
    })
    .with_agent_port(AgentPortConfig {
        external_origin: options.external_origin.clone(),
        window_seconds: 60,
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: options.hosted_delivery_enabled,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        oauth,
    });
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            build_app(state).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    base
}

/// 리다이렉트를 따라가지 않는 클라이언트. `Location` 자체가 기록할 답이라서예요.
pub fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("build a non-following HTTP client")
}

/// 사람이 고를 수 있는 공개 채널(채널 둘러보기에 보임 = 사람에게 열림, ADR-0224 D13).
/// 고정 값 연결의 승인과 OAuth 동의는 이런 채널만 받아요.
pub async fn seed_open_channel(su: &PgPool, workspace: Uuid, members: &[Uuid]) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel(id, workspace_id, kind, name, browse_listed) \
         VALUES($1,$2,'public',$3,true)",
    )
    .bind(id)
    .bind(workspace)
    .bind(format!("mock-{}", id.simple()))
    .execute(su)
    .await
    .expect("open channel");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
        .bind(id)
        .bind(workspace)
        .execute(su)
        .await
        .expect("channel_seq");
    for member in members {
        sqlx::query("INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)")
            .bind(workspace)
            .bind(id)
            .bind(member)
            .execute(su)
            .await
            .expect("membership");
    }
    id
}

// ---------------------------------------------------------------------------
// 걸음 기록
// ---------------------------------------------------------------------------

/// 걸음 하나: 이름과 서버가 지금 답한 것(상태 코드 + 짧은 사실).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Step {
    pub name: String,
    pub observed: String,
}

#[derive(Debug, Default)]
pub struct Walk {
    pub steps: Vec<Step>,
}

impl Walk {
    pub fn record(&mut self, name: &str, observed: impl Into<String>) {
        self.steps.push(Step {
            name: name.to_string(),
            observed: observed.into(),
        });
    }

    /// 기록 전체를 「지금의 답」 표와 대조해요. 셋째 칸(어느 칸이 고치나)은 대조하지 않고
    /// 어긋날 때 함께 보여 주기만 해요.
    pub fn assert_matches(&self, title: &str, expected: &[(&str, &str, &str)]) {
        let observed: Vec<(String, String)> = self
            .steps
            .iter()
            .map(|step| (step.name.clone(), step.observed.clone()))
            .collect();
        let wanted: Vec<(String, String)> = expected
            .iter()
            .map(|(name, answer, _)| ((*name).to_string(), (*answer).to_string()))
            .collect();
        if observed == wanted {
            return;
        }
        let mut table = format!(
            "\n{title} — 지금 서버가 답한 것과 표\n| 걸음 | 지금의 답 | 표의 걸음: 표의 답 | 고치는 칸 |\n|---|---|---|---|\n"
        );
        for index in 0..observed.len().max(wanted.len()) {
            let (name, got) = observed
                .get(index)
                .cloned()
                .unwrap_or_else(|| ("(없음)".to_string(), "(없음)".to_string()));
            let (want, fixer) = expected
                .get(index)
                .map(|(want_name, want, fixer)| (format!("{want_name}: {want}"), *fixer))
                .unwrap_or_else(|| ("(없음)".to_string(), ""));
            let mark = if observed.get(index) == wanted.get(index) {
                ""
            } else {
                " ←"
            };
            table.push_str(&format!("| {name} | {got}{mark} | {want} | {fixer} |\n"));
        }
        panic!("{table}");
    }
}

// ---------------------------------------------------------------------------
// HTTP 답
// ---------------------------------------------------------------------------

pub struct Answer {
    pub status: u16,
    /// `WWW-Authenticate` 그대로(없으면 `None`).
    pub challenge: Option<String>,
    /// `Location` 그대로(없으면 `None`).
    pub location: Option<String>,
    pub body: Value,
}

impl std::fmt::Debug for Answer {
    // 본문에는 자격 값이 실릴 수 있어서(연결 값 · 정식 자격 · 토큰) 상태와 오류 꼴만 보여요.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Answer")
            .field("status", &self.status)
            .field("challenge", &self.challenge)
            .field("rpc_code", &self.rpc_code())
            .finish()
    }
}

impl Answer {
    pub fn structured(&self) -> &Value {
        &self.body["result"]["structuredContent"]
    }

    pub fn rpc_code(&self) -> Option<i64> {
        self.body["error"]["code"].as_i64()
    }

    pub fn is_ok(&self) -> bool {
        self.status == 200 && self.body.get("error").is_none()
    }

    /// 걸음 기록에 적을 짧은 사실: 상태 코드, 그리고 JSON-RPC 오류 번호 · 인증 거절의 종류 ·
    /// OAuth 오류 이름 가운데 있는 것.
    pub fn brief(&self) -> String {
        if let Some(code) = self.rpc_code() {
            return format!("{} rpc {code}", self.status);
        }
        if let Some(challenge) = &self.challenge {
            if challenge.contains("error=\"invalid_token\"") {
                return format!("{} invalid_token", self.status);
            }
            if challenge.contains("error=\"insufficient_scope\"") {
                return format!("{} insufficient_scope", self.status);
            }
            return format!("{} challenge", self.status);
        }
        if let Some(error) = self.body.get("error").and_then(Value::as_str) {
            return format!("{} {error}", self.status);
        }
        self.status.to_string()
    }
}

pub async fn answer_of(response: reqwest::Response) -> Answer {
    let status = response.status().as_u16();
    let header = |name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    };
    let challenge = header("www-authenticate");
    let location = header("location");
    let text = response.text().await.unwrap_or_default();
    let body = serde_json::from_str(&text).unwrap_or(Value::Null);
    Answer {
        status,
        challenge,
        location,
        body,
    }
}

pub async fn get_json(http: &reqwest::Client, url: &str, jwt: Option<&str>) -> Answer {
    let mut request = http.get(url);
    if let Some(jwt) = jwt {
        request = request.bearer_auth(jwt);
    }
    answer_of(request.send().await.expect("GET responds")).await
}

pub async fn post_json(http: &reqwest::Client, url: &str, jwt: &str, body: &Value) -> Answer {
    answer_of(
        http.post(url)
            .bearer_auth(jwt)
            .json(body)
            .send()
            .await
            .expect("POST responds"),
    )
    .await
}

pub async fn post_form(http: &reqwest::Client, url: &str, form: &[(&str, &str)]) -> Answer {
    answer_of(
        http.post(url)
            .form(form)
            .send()
            .await
            .expect("form POST responds"),
    )
    .await
}

// ---------------------------------------------------------------------------
// 사람 쪽 HTTP(관리자 · 멤버의 앱 세션)
// ---------------------------------------------------------------------------

/// 관리자가 연결을 만들어요. `auth_mode`가 `None`이면 그 칸을 싣지 않아요(처음 값 = 고정 값).
pub async fn create_connection(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    jwt: &str,
    handle: &str,
    auth_mode: Option<&str>,
) -> Answer {
    let mut body = json!({"displayName": "모의 호스트", "handle": handle});
    if let Some(mode) = auth_mode {
        body["authMode"] = json!(mode);
    }
    post_json(
        http,
        &format!("{base}/v1/workspaces/{workspace}/hosted-agent-connections"),
        jwt,
        &body,
    )
    .await
}

/// 관리자가 감지된 연결을 승인해요(정식 자격이 한 번 돌아와요).
pub async fn confirm_connection(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    jwt: &str,
    connection: &str,
    agent: &str,
    channels: &[Uuid],
) -> Answer {
    post_json(
        http,
        &format!("{base}/v1/workspaces/{workspace}/hosted-agent-connections/{connection}/confirm"),
        jwt,
        &json!({
            "agentMemberId": agent,
            "audience": PORT_PATH,
            "approvedChannelIds": channels,
            "approvedScopes": HOSTED_SCOPES,
            "authMode": "static_bearer",
        }),
    )
    .await
}

/// 연결의 지금 상태(관리자 읽기). 못 읽으면 그 상태 코드를 글로.
pub async fn connection_status(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    jwt: &str,
    connection: &str,
) -> String {
    let answer = get_json(
        http,
        &format!("{base}/v1/workspaces/{workspace}/hosted-agent-connections/{connection}"),
        Some(jwt),
    )
    .await;
    answer.body["connection"]["status"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| format!("read {}", answer.status))
}

/// 사람이 채널에 글을 써요.
pub async fn say(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    jwt: &str,
    channel: Uuid,
    text: &str,
) -> Answer {
    post_json(
        http,
        &format!("{base}/v1/workspaces/{workspace}/channels/{channel}/messages"),
        jwt,
        &json!({"clientMsgId": Uuid::new_v4(), "body": text}),
    )
    .await
}

/// 이 에이전트에게 쌓인 맡긴 일(outbox `agent_job`) 수.
pub async fn jobs_of(su: &PgPool, workspace: Uuid, agent: Uuid) -> i64 {
    crate::apps_pg::jobs_for(su, workspace, agent).await
}

// ---------------------------------------------------------------------------
// 모의 호스트(에이전트 문을 부르는 쪽)
// ---------------------------------------------------------------------------

/// 호스트가 말하는 꼴.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Era {
    /// 요청마다 판을 싣는 꼴: 헤더 `mcp-protocol-version: 2026-07-28` + `params._meta`.
    Modern,
    /// `initialize`로 시작하고, 뒤따르는 호출에 `mcp-protocol-version: 2025-11-25` 헤더를 싣는 꼴.
    Legacy,
}

pub struct MockHost {
    pub http: reqwest::Client,
    pub base: String,
    pub era: Era,
    /// 지금 들고 있는 자격(연결 값 → 정식 자격으로 바꿔 끼워요). 없으면 `Authorization` 없이 불러요.
    pub bearer: Option<String>,
    /// 실어 보낼 Origin(브라우저에서 도는 호스트 흉내).
    pub origin: Option<String>,
    next_id: AtomicI64,
}

impl MockHost {
    pub fn new(base: &str, era: Era, bearer: Option<&str>) -> MockHost {
        MockHost {
            http: http_client(),
            base: base.to_string(),
            era,
            bearer: bearer.map(str::to_string),
            origin: None,
            next_id: AtomicI64::new(1),
        }
    }

    /// 같은 꼴 · 같은 Origin, 다른 자격.
    pub fn with_bearer(&self, bearer: Option<&str>) -> MockHost {
        let mut host = MockHost::new(&self.base, self.era, bearer);
        host.origin = self.origin.clone();
        host
    }

    /// 같은 꼴 · 같은 자격, 다른 Origin.
    pub fn with_origin(&self, origin: Option<&str>) -> MockHost {
        let mut host = MockHost::new(&self.base, self.era, self.bearer.as_deref());
        host.origin = origin.map(str::to_string);
        host
    }

    fn id(&self) -> i64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// 아무 꼴의 JSON-RPC 본문과 헤더로 한 번 POST.
    pub async fn post(&self, body: &Value, headers: &[(&str, &str)]) -> Answer {
        let mut request = self
            .http
            .post(format!("{}{PORT_PATH}", self.base))
            .header("content-type", "application/json")
            .header("accept", ACCEPT)
            .body(serde_json::to_vec(body).expect("body"));
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        if let Some(bearer) = &self.bearer {
            request = request.bearer_auth(bearer);
        }
        if let Some(origin) = &self.origin {
            request = request.header("origin", origin);
        }
        answer_of(request.send().await.expect("agent port POST")).await
    }

    fn modern_meta() -> Value {
        json!({
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientCapabilities": {}
        })
    }

    /// 처음 거는 호출(「감지」와 「증명」은 이 꼴의 호출에서만 일어나요).
    /// 새 꼴은 `server/discover`, 옛 꼴은 `initialize`(`2025-11-25`).
    pub async fn foundation(&self) -> Answer {
        match self.era {
            Era::Modern => {
                let body = json!({"jsonrpc": "2.0", "id": self.id(), "method": "server/discover",
                                  "params": {"_meta": Self::modern_meta()}});
                self.post(
                    &body,
                    &[
                        ("mcp-protocol-version", MODERN),
                        ("mcp-method", "server/discover"),
                    ],
                )
                .await
            }
            Era::Legacy => self.initialize(LEGACY).await,
        }
    }

    /// 옛 꼴 `initialize`. 판 헤더는 싣지 않아요(옛 꼴 클라이언트는 첫 호출에 헤더가 없어요).
    pub async fn initialize(&self, version: &str) -> Answer {
        let body = json!({"jsonrpc": "2.0", "id": self.id(), "method": "initialize", "params": {
            "protocolVersion": version,
            "capabilities": {},
            "clientInfo": {"name": "mock-host", "version": "0.1.0"}
        }});
        self.post(&body, &[]).await
    }

    /// 옛 꼴 `notifications/initialized`(id 없는 알림).
    pub async fn initialized(&self) -> Answer {
        let body = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
        self.post(&body, &[("mcp-protocol-version", LEGACY)]).await
    }

    pub async fn list(&self) -> Answer {
        match self.era {
            Era::Modern => {
                let body = json!({"jsonrpc": "2.0", "id": self.id(), "method": "tools/list",
                                  "params": {"_meta": Self::modern_meta()}});
                self.post(
                    &body,
                    &[
                        ("mcp-protocol-version", MODERN),
                        ("mcp-method", "tools/list"),
                    ],
                )
                .await
            }
            Era::Legacy => {
                let body = json!({"jsonrpc": "2.0", "id": self.id(), "method": "tools/list"});
                self.post(&body, &[("mcp-protocol-version", LEGACY)]).await
            }
        }
    }

    pub async fn tool(&self, name: &str, arguments: Value) -> Answer {
        match self.era {
            Era::Modern => {
                let body = json!({"jsonrpc": "2.0", "id": self.id(), "method": "tools/call",
                                  "params": {"_meta": Self::modern_meta(),
                                             "name": name, "arguments": arguments}});
                self.post(
                    &body,
                    &[
                        ("mcp-protocol-version", MODERN),
                        ("mcp-method", "tools/call"),
                        ("mcp-name", name),
                    ],
                )
                .await
            }
            Era::Legacy => {
                let body = json!({"jsonrpc": "2.0", "id": self.id(), "method": "tools/call",
                                  "params": {"name": name, "arguments": arguments}});
                self.post(&body, &[("mcp-protocol-version", LEGACY)]).await
            }
        }
    }

    /// 도구 밖의 메서드 하나(인자 없음) — 지금 서버가 모르는 메서드의 답을 적을 때.
    pub async fn method(&self, method: &str) -> Answer {
        match self.era {
            Era::Modern => {
                let body = json!({"jsonrpc": "2.0", "id": self.id(), "method": method,
                                  "params": {"_meta": Self::modern_meta()}});
                self.post(
                    &body,
                    &[("mcp-protocol-version", MODERN), ("mcp-method", method)],
                )
                .await
            }
            Era::Legacy => {
                let body = json!({"jsonrpc": "2.0", "id": self.id(), "method": method});
                self.post(&body, &[("mcp-protocol-version", LEGACY)]).await
            }
        }
    }

    pub async fn ping(&self) -> Answer {
        self.tool("oort_ping", json!({"state": "idle"})).await
    }

    pub async fn inbox(&self, cursor: Option<&str>) -> Answer {
        match cursor {
            Some(cursor) => {
                self.tool("oort_inbox_read", json!({"cursor": cursor}))
                    .await
            }
            None => self.tool("oort_inbox_read", json!({})).await,
        }
    }

    pub async fn job_start(&self) -> Answer {
        self.tool("oort_job_start", json!({})).await
    }

    pub async fn run_event(&self, handle: &str, stage: &str) -> Answer {
        self.tool(
            "oort_run_event",
            json!({"leaseHandle": handle, "status": "running", "stage": stage,
                   "eventId": Uuid::new_v4()}),
        )
        .await
    }

    pub async fn run_complete(&self, handle: &str, text: &str) -> Answer {
        self.tool(
            "oort_run_complete",
            json!({"leaseHandle": handle, "status": "succeeded", "body": text}),
        )
        .await
    }
}

/// `oort_inbox_read` 답의 `(kind, channelId)` 목록(소문자 id).
pub fn inbox_events(answer: &Answer) -> Vec<(String, String)> {
    answer.structured()["events"]
        .as_array()
        .map(|events| {
            events
                .iter()
                .map(|event| {
                    (
                        event["kind"].as_str().unwrap_or_default().to_string(),
                        event["channelId"]
                            .as_str()
                            .unwrap_or_default()
                            .to_lowercase(),
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 한 채널의 사건 종류만, 정렬해서 `+`로 이어요(`agent_job+message`). 없으면 `없음`.
pub fn kinds_in(answer: &Answer, channel: Uuid) -> String {
    let channel = channel.to_string().to_lowercase();
    let mut kinds: Vec<String> = inbox_events(answer)
        .into_iter()
        .filter(|(_, event_channel)| *event_channel == channel)
        .map(|(kind, _)| kind)
        .collect();
    kinds.sort();
    if kinds.is_empty() {
        "없음".to_string()
    } else {
        kinds.join("+")
    }
}

/// 받은함 → 일 가져가기 → 진행 보고 → 완료. 걸음마다 `walk`에 적고, 일이 없으면 거기서 멈춰요.
/// `prefix`는 걸음 이름 앞머리예요. 다음 받은함 읽기에 쓸 이어 읽기 값을 돌려줘요.
pub async fn work_one_turn(
    walk: &mut Walk,
    host: &MockHost,
    prefix: &str,
    channel: Uuid,
    cursor: Option<&str>,
    answer_text: &str,
) -> Option<String> {
    let inbox = host.inbox(cursor).await;
    walk.record(
        &format!("{prefix} 받은함 읽기"),
        format!("{} {}", inbox.brief(), kinds_in(&inbox, channel)),
    );
    let start = host.job_start().await;
    let job = start.structured()["job"].clone();
    let same_channel = job["work"]["channelId"].as_str().map(str::to_lowercase)
        == Some(channel.to_string().to_lowercase());
    walk.record(
        &format!("{prefix} 일 가져가기"),
        format!(
            "{} {}",
            start.brief(),
            if !job.is_object() {
                "일 없음"
            } else if same_channel {
                "그 채널의 일"
            } else {
                "다른 채널의 일"
            }
        ),
    );
    let handle = job["leaseHandle"].as_str()?.to_string();
    let event = host.run_event(&handle, "자료 정리 중").await;
    walk.record(&format!("{prefix} 진행 보고"), event.brief());
    let done = host.run_complete(&handle, answer_text).await;
    walk.record(
        &format!("{prefix} 완료"),
        format!(
            "{} {}",
            done.brief(),
            if done.structured()["messageId"].is_string() {
                "답 글 있음"
            } else {
                "답 글 없음"
            }
        ),
    );
    inbox.structured()["nextCursor"]
        .as_str()
        .map(str::to_string)
}
