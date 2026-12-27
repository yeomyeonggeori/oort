//! #6714 — End-to-end isolated PostgreSQL + local mock Slack/Discord server
//! conformance tests for outbound webhook adapters:
//!
//! 1. Pure format conversion (Slack Block Kit + Discord Embed) with official
//!    character limits, per-event templates, body inclusion policy, mention/ping
//!    suppression (`&`/`<`/`>` escaping + `allowed_mentions.parse = []`), and
//!    zero sealed-URL marker leakage across DB/audit/outbox.
//! 2. `429 Too Many Requests` (`Retry-After` header & Discord `retry_after`
//!    JSON): waits the signaled delay, retries, and NEVER increments
//!    `delivery_failure_count` or disables the subscription.
//! 3. Gone-endpoint responses (Slack `404`/`410`/`no_service`, Discord `404`):
//!    does NOT retry, immediately disables with `disabled_reason = 'destination_gone'`
//!    and `event_subscription.auto_disabled` audit row; while Slack
//!    `403 action_prohibited` and Discord `401`/`403` fail without retrying and
//!    without disabling.
//! 4. Per-subscription pacing: spaces burst sends per subscription, honors
//!    Discord `X-RateLimit-Remaining: 0` + `X-RateLimit-Reset-After` without
//!    burning attempts, and keeps independent subscriptions unblocked.
//! 5. Legacy `oort` compatibility + `SafeWebhookTransport::deliver_adapter`
//!    host/SSRF double-check refusal.
//!
//! Run against an isolated Postgres 18 after placing the #6714 migration:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:15714/momo_test \
//!   cargo test -p momo-webhook-sender --test slack_discord_delivery_pg -- --ignored --test-threads=1 --nocapture
//! ```

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use momo_db::sqlx;
use momo_db::sqlx::Row;
use momo_db::PgPool;
use momo_test_support::{database_url, ensure_schema_and_roles as ensure_schema, superuser_pool};
use momo_webhook::{
    create_subscription, masked_subscription_url, seal_subscription_url, validated_url_for_format,
    OutboundUrl, SubscriptionDestination, SubscriptionFormat, DISABLED_REASON_DESTINATION_GONE,
};
use momo_webhook_sender::delivery::{
    adapter_request_parts, classify, classify_adapter_response, DeliveryResult, WebhookTransport,
    DISCORD_USER_AGENT,
};
use momo_webhook_sender::format::{
    discord_embeds_total_chars, DISCORD_EMBEDS_TOTAL_MAX_CHARS,
    DISCORD_EMBED_DESCRIPTION_MAX_CHARS, SLACK_MAX_BLOCKS, SLACK_SECTION_TEXT_MAX_CHARS,
    SLACK_TEXT_MAX_CHARS,
};
use momo_webhook_sender::{SafeWebhookTransport, SenderConfig, WebhookSender};
use serde_json::Value;
use uuid::Uuid;

const TEST_MASTER_KEY: &str = "slack-discord-delivery-master-key-6714";

// ---------------------------------------------------------------------------
// Configurable local mock Slack / Discord HTTP server
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct MockReply {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl MockReply {
    fn ok(status: u16, body: impl Into<String>) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: body.into(),
        }
    }

    fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }
}

#[derive(Debug, Clone)]
struct RecordedCall {
    path_and_query: String,
    user_agent: String,
    has_momo_signature: bool,
    body: String,
    received_at: Instant,
}

#[derive(Clone)]
struct MockEndpoint {
    replies: Arc<Mutex<Vec<MockReply>>>,
    default_reply: Arc<Mutex<MockReply>>,
    calls: Arc<Mutex<Vec<RecordedCall>>>,
}

impl MockEndpoint {
    fn new(default_reply: MockReply) -> Self {
        Self {
            replies: Arc::new(Mutex::new(Vec::new())),
            default_reply: Arc::new(Mutex::new(default_reply)),
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn push_reply(&self, reply: MockReply) {
        self.replies.lock().unwrap().push(reply);
    }

    fn set_default(&self, reply: MockReply) {
        *self.default_reply.lock().unwrap() = reply;
    }

    fn calls(&self) -> Vec<RecordedCall> {
        self.calls.lock().unwrap().clone()
    }
}

async fn handle_mock(
    State(state): State<MockEndpoint>,
    headers: HeaderMap,
    Query(query): Query<Vec<(String, String)>>,
    body: String,
) -> Response {
    let ua = headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let has_sig = headers.contains_key("x-momo-signature");
    let query_str = if query.is_empty() {
        String::new()
    } else {
        let pairs: Vec<String> = query.into_iter().map(|(k, v)| format!("{k}={v}")).collect();
        format!("?{}", pairs.join("&"))
    };
    state.calls.lock().unwrap().push(RecordedCall {
        path_and_query: format!("/mock{query_str}"),
        user_agent: ua,
        has_momo_signature: has_sig,
        body,
        received_at: Instant::now(),
    });

    let reply = {
        let mut queue = state.replies.lock().unwrap();
        if !queue.is_empty() {
            queue.remove(0)
        } else {
            state.default_reply.lock().unwrap().clone()
        }
    };
    let status = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::OK);
    let mut response = (status, reply.body).into_response();
    for (k, v) in reply.headers {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(&v),
        ) {
            response.headers_mut().insert(name, val);
        }
    }
    response
}

async fn start_mock_server(default_reply: MockReply) -> (SocketAddr, MockEndpoint) {
    let endpoint = MockEndpoint::new(default_reply);
    let app = Router::new()
        .route("/mock", post(handle_mock))
        .with_state(endpoint.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (addr, endpoint)
}

/// Test transport that keeps real production URL validation, request headers,
/// Discord `?wait=true`, and [`classify_adapter_response`], routing only the
/// final TCP socket to the local mock server (because `SafeWebhookTransport`
/// intentionally refuses loopback and real `hooks.slack.com`/`discord.com` are
/// never dialed in tests).
struct MockAdapterTransport {
    slack_addr: SocketAddr,
    discord_addr: SocketAddr,
    oort_addr: Option<SocketAddr>,
}

impl WebhookTransport for MockAdapterTransport {
    async fn deliver(
        &self,
        url: &OutboundUrl,
        delivery_id: &str,
        event_kind: &str,
        secret: &str,
        body: &[u8],
    ) -> DeliveryResult {
        let target = match self.oort_addr {
            Some(addr) => format!("http://{addr}/mock"),
            None => url.absolute.clone(),
        };
        let ts = chrono::Utc::now().timestamp().to_string();
        let sig = momo_webhook::delivery_signature(secret, &ts, body);
        let resp = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .expect("client")
            .post(&target)
            .header("Content-Type", "application/json")
            .header("User-Agent", "momo-outbound-webhook/1")
            .header("X-Momo-Delivery", delivery_id)
            .header("X-Momo-Event", event_kind)
            .header("X-Momo-Timestamp", &ts)
            .header("X-Momo-Signature", format!("v1={sig}"))
            .body(body.to_vec())
            .send()
            .await;
        match resp {
            Ok(r) => classify(r.status().as_u16()),
            Err(_) => DeliveryResult::Transient {
                reason: "request failed".to_string(),
                status: None,
            },
        }
    }

    async fn deliver_adapter(
        &self,
        format: SubscriptionFormat,
        url: &OutboundUrl,
        body: &[u8],
    ) -> DeliveryResult {
        // Run production's format/host/path check before forwarding to mock.
        if validated_url_for_format(&url.absolute, format, false).is_err() {
            return DeliveryResult::Permanent {
                reason: "SSRF guard rejected destination".to_string(),
                status: None,
            };
        }
        let (prod_url, user_agent, content_type) = adapter_request_parts(format, url);
        let query_suffix = prod_url
            .split_once('?')
            .map(|(_, q)| format!("?{q}"))
            .unwrap_or_default();
        let mock_addr = match format {
            SubscriptionFormat::Slack => self.slack_addr,
            SubscriptionFormat::Discord => self.discord_addr,
            SubscriptionFormat::Oort => unreachable!(),
        };
        let target = format!("http://{mock_addr}/mock{query_suffix}");
        let resp = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .expect("client")
            .post(&target)
            .header("Content-Type", content_type)
            .header("User-Agent", user_agent)
            .body(body.to_vec())
            .send()
            .await;
        match resp {
            Ok(r) => {
                let status = r.status().as_u16();
                let headers = r.headers().clone();
                let bytes = r.bytes().await.unwrap_or_default();
                classify_adapter_response(format, status, &headers, &bytes)
            }
            Err(_) => DeliveryResult::Transient {
                reason: "request failed".to_string(),
                status: None,
            },
        }
    }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

struct Tenant {
    workspace: Uuid,
    member: Uuid,
    channel: Uuid,
}

async fn seed_tenant(su: &PgPool) -> Tenant {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("adapter-{workspace}"))
        .execute(su)
        .await
        .expect("workspace");
    let member = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(member)
    .bind(workspace)
    .bind(member.to_string())
    .execute(su)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'owner')",
    )
    .bind(workspace)
    .bind(member)
    .execute(su)
    .await
    .expect("membership");
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public', 'general', $3)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(member)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("channel_seq");
    Tenant {
        workspace,
        member,
        channel,
    }
}

async fn install_sealed_subscription(
    su: &PgPool,
    tenant: &Tenant,
    format: SubscriptionFormat,
    raw_url: &str,
    kinds: &[&str],
) -> Uuid {
    let parsed = validated_url_for_format(raw_url, format, false).expect("valid adapter url");
    let sealed = seal_subscription_url(&parsed.absolute, TEST_MASTER_KEY, tenant.workspace, format)
        .expect("seal");
    let masked = masked_subscription_url(&parsed);
    let kinds_vec: Vec<String> = kinds.iter().map(|k| (*k).to_string()).collect();
    let mut conn = su.acquire().await.expect("conn");
    let row = create_subscription(
        &mut conn,
        tenant.workspace,
        SubscriptionDestination::Sealed {
            format,
            url_sealed: &sealed,
            url_masked: &masked,
        },
        &[],
        &kinds_vec,
        false,
        true,
        tenant.member,
    )
    .await
    .expect("create sealed subscription");
    row.id
}

async fn post_mention(su: &PgPool, tenant: &Tenant, seq: i64, body: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props) \
         VALUES ($1, $2, $3, $4, $5, $6, 'text', $7, \
                 jsonb_build_object('mention_member_ids', jsonb_build_array($6::text)))",
    )
    .bind(id)
    .bind(tenant.workspace)
    .bind(tenant.channel)
    .bind(seq)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(tenant.member)
    .bind(body)
    .execute(su)
    .await
    .expect("post mention");
    id
}

async fn post_approval_request(su: &PgPool, tenant: &Tenant, seq: i64, body: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props) \
         VALUES ($1, $2, $3, $4, $5, $6, 'approval_request', $7, \
                 jsonb_build_object('internal_only', 'SHOULD_NOT_DUMP'))",
    )
    .bind(id)
    .bind(tenant.workspace)
    .bind(tenant.channel)
    .bind(seq)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(tenant.member)
    .bind(body)
    .execute(su)
    .await
    .expect("post approval_request");
    id
}

fn fast_config() -> SenderConfig {
    let mut cfg = SenderConfig::for_target(database_url(), TEST_MASTER_KEY)
        .with_adapter_pacing(Duration::from_millis(20), Duration::from_millis(500));
    cfg.allow_development_http = true;
    cfg
}

// ---------------------------------------------------------------------------
// 1. End-to-end transform, length bounds, mention suppression, zero leak
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn slack_and_discord_deliver_formatted_bounded_mention_safe_bodies_without_leaking_url() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let (slack_addr, slack_mock) = start_mock_server(MockReply::ok(200, "ok")).await;
    let (discord_addr, discord_mock) = start_mock_server(MockReply::ok(200, "{}")).await;

    let slack_marker = "SLK_DELIVER_MARKER_4321";
    let discord_marker = "DSC_DELIVER_MARKER_8765";
    let slack = install_sealed_subscription(
        &su,
        &tenant,
        SubscriptionFormat::Slack,
        &format!("https://hooks.slack.com/services/T11111111/B22222222/{slack_marker}"),
        &["mention", "approval_request"],
    )
    .await;
    let _discord_sub = install_sealed_subscription(
        &su,
        &tenant,
        SubscriptionFormat::Discord,
        &format!("https://discord.com/api/webhooks/111222333444555666/{discord_marker}"),
        &["mention", "approval_request"],
    )
    .await;

    let huge_body = format!(
        "<!channel> <!here> <!everyone> <@U99999> @everyone @here <@123456789> {}",
        "긴본문테스트&<>".repeat(450)
    );
    post_mention(&su, &tenant, 1, &huge_body).await;
    post_approval_request(&su, &tenant, 2, "배포 승인 요청 <!channel>").await;

    let transport = MockAdapterTransport {
        slack_addr,
        discord_addr,
        oort_addr: None,
    };
    let sender = WebhookSender::new(su.clone(), transport, fast_config());
    let stats = sender.drain_once().await.expect("drain");
    assert_eq!(stats.claimed, 4);
    assert_eq!(stats.delivered, 4, "{stats:?}");

    // Verify Slack deliveries.
    let slack_calls = slack_mock.calls();
    assert_eq!(slack_calls.len(), 2);
    for call in &slack_calls {
        assert!(!call.has_momo_signature, "Slack requests must be unsigned");
        let payload: Value = serde_json::from_str(&call.body).expect("slack json");
        let text = payload["text"].as_str().expect("slack text required");
        assert!(!text.is_empty());
        assert!(text.chars().count() <= SLACK_TEXT_MAX_CHARS);
        assert!(!text.contains('<') && !text.contains('>'), "{text}");
        let blocks = payload["blocks"].as_array().expect("blocks");
        assert!(blocks.len() <= SLACK_MAX_BLOCKS);
        let section_text = blocks[1]["text"]["text"].as_str().expect("section text");
        assert!(section_text.chars().count() <= SLACK_SECTION_TEXT_MAX_CHARS);
        assert!(!section_text.contains('<') && !section_text.contains('>'));
        assert!(!call.body.contains("SHOULD_NOT_DUMP"));
    }
    assert!(slack_calls[0].body.contains("&lt;!channel&gt;"));
    assert!(slack_calls[1].body.contains("승인 요청"));

    // Verify Discord deliveries.
    let discord_calls = discord_mock.calls();
    assert_eq!(discord_calls.len(), 2);
    let original: Vec<Value> = sqlx::query_scalar(
        "SELECT payload->'event' FROM outbox WHERE kind='webhook_delivery' AND partition_key=$1 ORDER BY id",
    ).bind(slack).fetch_all(&su).await.unwrap();
    assert_eq!(original.len(), 2);
    for (i, source) in original.iter().enumerate() {
        use momo_webhook_sender::format_delivery_body;
        let bytes = |format| format_delivery_body(format, source).unwrap().body;
        let slack = bytes(SubscriptionFormat::Slack);
        let discord = bytes(SubscriptionFormat::Discord);
        assert_eq!(slack_calls[i].body.as_bytes(), slack);
        assert_eq!(discord_calls[i].body.as_bytes(), discord);
    }
    for call in &discord_calls {
        assert!(
            !call.has_momo_signature,
            "Discord requests must be unsigned"
        );
        assert_eq!(call.path_and_query, "/mock?wait=true");
        assert_eq!(call.user_agent, DISCORD_USER_AGENT);
        let payload: Value = serde_json::from_str(&call.body).expect("discord json");
        assert_eq!(
            payload["allowed_mentions"],
            serde_json::json!({"parse": []})
        );
        let embeds = payload["embeds"].as_array().expect("embeds");
        assert_eq!(embeds.len(), 1);
        let desc = embeds[0]["description"].as_str().expect("description");
        assert!(desc.chars().count() <= DISCORD_EMBED_DESCRIPTION_MAX_CHARS);
        assert!(discord_embeds_total_chars(embeds) <= DISCORD_EMBEDS_TOTAL_MAX_CHARS);
        assert!(!call.body.contains("SHOULD_NOT_DUMP"));
    }

    // Delivery audit rows record host only, zero body, zero URL marker.
    let audits: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'event_subscription.delivered'",
    )
    .bind(tenant.workspace)
    .fetch_all(&su)
    .await
    .expect("read audits");
    assert_eq!(audits.len(), 4);
    for detail in &audits {
        let s = detail.to_string();
        assert!(!s.contains(slack_marker), "{s}");
        assert!(!s.contains(discord_marker), "{s}");
        assert!(!s.contains("긴본문테스트"), "{s}");
        assert!(!s.contains("배포 승인 요청"), "{s}");
        let host = detail["target_host"].as_str().expect("host");
        assert!(host == "hooks.slack.com" || host == "discord.com", "{host}");
    }
}

/// #8079: an invite pasted into the message leaves the server in no format — the kinds whose body the enqueue
/// trigger writes into the event (`mention`, `approval_request`) go through the same mask `message.created` does.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_invite_in_the_message_leaves_the_server_in_no_format() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let (slack_addr, slack_mock) = start_mock_server(MockReply::ok(200, "ok")).await;
    let (discord_addr, discord_mock) = start_mock_server(MockReply::ok(200, "{}")).await;
    let (oort_addr, oort_mock) = start_mock_server(MockReply::ok(200, "")).await;
    let kinds = ["mention", "approval_request"];
    for (format, url) in [
        (
            SubscriptionFormat::Slack,
            "https://hooks.slack.com/services/T11111111/B22222222/INVITEMASK4321",
        ),
        (
            SubscriptionFormat::Discord,
            "https://discord.com/api/webhooks/111222333444555666/INVITEMASK8765",
        ),
    ] {
        install_sealed_subscription(&su, &tenant, format, url, &kinds).await;
    }
    sqlx::query(
        "INSERT INTO event_subscription (workspace_id, url, secret_ref, event_kinds, created_by, updated_by, envelope_version) \
         SELECT $1, $2, $3, $4, $5, $5, v FROM unnest(ARRAY['v0','v1']) v",
    )
    .bind(tenant.workspace)
    .bind(format!("http://{oort_addr}/mock"))
    .bind(momo_webhook::random_reference())
    .bind(kinds.map(String::from).to_vec())
    .bind(tenant.member)
    .execute(&su)
    .await
    .expect("oort subscriptions of both envelopes");

    let half = "Zq7-_kW2mN8vB4xC6lJ1hG5fD3sA9pO0iU7yT2rE4w1";
    let code = format!("momo_ainv_v1.{}.{half}", Uuid::nil());
    let said = format!(
        "MASKED8079 https://oort.example/v1/agent-invites/1#{code} {code}, https://oort.example/join?code=Jq7kW2mN8vB4xC6lJ1hG5"
    );
    post_mention(&su, &tenant, 1, &said).await;
    post_approval_request(&su, &tenant, 2, &said).await;

    let transport = MockAdapterTransport {
        slack_addr,
        discord_addr,
        oort_addr: Some(oort_addr),
    };
    let sender = WebhookSender::new(su.clone(), transport, fast_config());
    let stats = sender.drain_once().await.expect("drain");
    assert_eq!(stats.delivered, 8, "{stats:?}");
    let mocks = [
        ("slack", &slack_mock),
        ("discord", &discord_mock),
        ("oort", &oort_mock),
    ];
    for (format, mock) in mocks {
        let calls = mock.calls();
        assert_eq!(
            calls.len(),
            if format == "oort" { 4 } else { 2 },
            "{format}"
        );
        for call in calls {
            assert!(call.body.contains("MASKED8079"), "{format}: {}", call.body);
            assert!(call.body.contains("초대 링크"), "{format}: {}", call.body);
            for part in [&half[..12], &half[14..26], "momo_ainv", "Jq7kW2"] {
                assert!(!call.body.contains(part), "{format}: {}", call.body);
            }
        }
    }

    // Every shape the app takes for a person's invite (ADR-0243 D12), each with a code of its own, and few enough to a
    // message that no format cuts one off.
    let code = || momo_test_support::made_up_code(Uuid::new_v4().as_bytes());
    let count = momo_test_support::invite_shapes_of(&code()).len();
    let shapes: Vec<_> = (0..count)
        .map(|at| {
            let shape = momo_test_support::invite_shapes_of(&code()).swap_remove(at);
            (format!("앞말{at:02}"), shape)
        })
        .collect();
    let mut shown = std::collections::BTreeSet::new();
    for (turn, few) in shapes.chunks(5).enumerate() {
        let said: Vec<String> = few
            .iter()
            .map(|(mark, shape)| format!("{mark} {}", shape.text))
            .collect();
        let seen = mocks.map(|(_, mock)| mock.calls().len());
        let seq = 3 + 2 * turn as i64;
        post_mention(&su, &tenant, seq, &said.join("\n")).await;
        post_approval_request(&su, &tenant, seq + 1, &said.join("\n")).await;
        let stats = sender.drain_once().await.expect("drain");
        assert_eq!(stats.delivered, 8, "{stats:?}");
        for ((format, mock), seen) in mocks.into_iter().zip(seen) {
            for call in &mock.calls()[seen..] {
                for (mark, shape) in few {
                    assert!(call.body.contains(mark), "{format}: {mark} {}", call.body);
                    if momo_test_support::shows_code(&call.body, &shape.code) {
                        shown.insert(format!("{format}: {}", shape.name));
                    }
                }
            }
        }
    }
    assert!(shown.is_empty(), "a code left the server: {shown:#?}");
}

// ---------------------------------------------------------------------------
// 2. 429 Retry-After waits and NEVER counts as consecutive failure
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn rate_limit_429_waits_signaled_retry_after_and_does_not_count_as_failure() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let (slack_addr, slack_mock) = start_mock_server(MockReply::ok(200, "ok")).await;
    let (discord_addr, discord_mock) = start_mock_server(MockReply::ok(200, "{}")).await;

    slack_mock.push_reply(MockReply::ok(429, "rate_limited").with_header("Retry-After", "6"));
    discord_mock.push_reply(MockReply::ok(
        429,
        r#"{"message":"You are being rate limited.","retry_after":5.2}"#,
    ));

    let slack_sub = install_sealed_subscription(
        &su,
        &tenant,
        SubscriptionFormat::Slack,
        "https://hooks.slack.com/services/T11111111/B22222222/RateLimitSlack1234",
        &["mention"],
    )
    .await;
    let discord_sub = install_sealed_subscription(
        &su,
        &tenant,
        SubscriptionFormat::Discord,
        "https://discord.com/api/webhooks/111222333444555666/RateLimitDiscord1234",
        &["mention"],
    )
    .await;

    post_mention(&su, &tenant, 1, "rate limit check").await;

    let mut cfg = fast_config();
    // Even with threshold = 1, a 429 MUST NOT count or disable.
    cfg.disable_after_server_failures = 1;
    let sender = WebhookSender::new(
        su.clone(),
        MockAdapterTransport {
            slack_addr,
            discord_addr,
            oort_addr: None,
        },
        cfg,
    );

    let stats = sender.drain_once().await.expect("drain 429");
    assert_eq!(stats.requeued, 2, "{stats:?}");
    assert_eq!(stats.failed, 0);

    // Check failure count stays 0, enabled stays true, and available_at matches Retry-After.
    for (sub_id, min_wait_secs) in [(slack_sub, 4.0_f64), (discord_sub, 4.0_f64)] {
        let ledger: (i32, bool, Option<String>) = sqlx::query(
            "SELECT delivery_failure_count, enabled, disabled_reason \
               FROM event_subscription WHERE id = $1",
        )
        .bind(sub_id)
        .fetch_one(&su)
        .await
        .map(|r| (r.get(0), r.get(1), r.get(2)))
        .expect("ledger");
        assert_eq!(
            ledger,
            (0, true, None),
            "429 must not increment failure count"
        );

        let wait_secs: f64 = sqlx::query_scalar(
            "SELECT EXTRACT(EPOCH FROM (available_at - now()))::double precision \
               FROM outbox WHERE kind = 'webhook_delivery' AND partition_key = $1",
        )
        .bind(sub_id)
        .fetch_one(&su)
        .await
        .expect("available_at delta");
        assert!(
            wait_secs >= min_wait_secs,
            "expected Retry-After delay >= {min_wait_secs}s (not default 2s backoff), got {wait_secs}s"
        );
    }

    // Re-arm due rows (mock now returns 200) -> succeeds cleanly.
    sqlx::query("UPDATE outbox SET available_at = now() WHERE partition_key IN ($1, $2)")
        .bind(slack_sub)
        .bind(discord_sub)
        .execute(&su)
        .await
        .expect("re-arm");
    // Wait out the in-memory cooldown would be >5s, so use a fresh sender instance representing the retry after waiting.
    let retry_sender = WebhookSender::new(
        su.clone(),
        MockAdapterTransport {
            slack_addr,
            discord_addr,
            oort_addr: None,
        },
        fast_config(),
    );
    let stats2 = retry_sender.drain_once().await.expect("drain retry");
    assert_eq!(stats2.delivered, 2, "{stats2:?}");
}

// ---------------------------------------------------------------------------
// 3. Gone endpoints auto-disable with audit; 403/401 fail without retry/disable
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn gone_endpoints_disable_immediately_with_audit_while_403_and_401_keep_enabled_without_retry(
) {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;

    // -- Part A: Slack `no_service` (status 400/undocumented) & Discord `404` -> auto-disable
    let (slack_addr, slack_mock) = start_mock_server(MockReply::ok(400, "no_service")).await;
    let (discord_addr, discord_mock) = start_mock_server(MockReply::ok(
        404,
        r#"{"code":10015,"message":"Unknown Webhook"}"#,
    ))
    .await;

    let slack_gone = install_sealed_subscription(
        &su,
        &tenant,
        SubscriptionFormat::Slack,
        "https://hooks.slack.com/services/T11111111/B22222222/SLK_GONE_MARKER_1111",
        &["mention"],
    )
    .await;
    let discord_gone = install_sealed_subscription(
        &su,
        &tenant,
        SubscriptionFormat::Discord,
        "https://discord.com/api/webhooks/111222333444555666/DSC_GONE_MARKER_2222",
        &["mention"],
    )
    .await;

    post_mention(&su, &tenant, 1, "gone endpoint test").await;
    let sender = WebhookSender::new(
        su.clone(),
        MockAdapterTransport {
            slack_addr,
            discord_addr,
            oort_addr: None,
        },
        fast_config(),
    );
    let stats = sender.drain_once().await.expect("drain gone");
    assert_eq!(stats.failed, 2, "{stats:?}");
    assert_eq!(stats.requeued, 0, "gone endpoints must never retry");

    for (sub_id, expected_code, expected_mask) in [
        (slack_gone, "no_service", "hooks.slack.com/••••1111"),
        (discord_gone, "unknown_webhook", "discord.com/••••2222"),
    ] {
        let row = sqlx::query(
            "SELECT enabled, disabled_reason, disabled_at IS NOT NULL AS has_ts \
               FROM event_subscription WHERE id = $1",
        )
        .bind(sub_id)
        .fetch_one(&su)
        .await
        .expect("read sub");
        assert!(!row.get::<bool, _>("enabled"));
        assert_eq!(
            row.get::<Option<String>, _>("disabled_reason").as_deref(),
            Some(DISABLED_REASON_DESTINATION_GONE)
        );
        assert!(row.get::<bool, _>("has_ts"));

        let audit: Value = sqlx::query_scalar(
            "SELECT detail FROM audit_log \
              WHERE workspace_id = $1 AND target_id = $2 \
                AND action = 'event_subscription.auto_disabled'",
        )
        .bind(tenant.workspace)
        .bind(sub_id)
        .fetch_one(&su)
        .await
        .expect("auto_disabled audit");
        assert_eq!(audit["reason"], DISABLED_REASON_DESTINATION_GONE);
        assert_eq!(audit["provider_code"], expected_code);
        assert_eq!(audit["url_masked"], expected_mask);
        let rendered = audit.to_string();
        assert!(!rendered.contains("SLK_GONE_MARKER"), "{rendered}");
        assert!(!rendered.contains("DSC_GONE_MARKER"), "{rendered}");
    }

    // -- Part B: Slack `410 channel_is_archived` -> also auto-disables
    slack_mock.set_default(MockReply::ok(410, "channel_is_archived"));
    let slack_archived = install_sealed_subscription(
        &su,
        &tenant,
        SubscriptionFormat::Slack,
        "https://hooks.slack.com/services/T11111111/B22222222/SLK_ARCH_MARKER_3333",
        &["mention"],
    )
    .await;
    post_mention(&su, &tenant, 2, "archived channel").await;
    let stats_arch = sender.drain_once().await.expect("drain archived");
    assert_eq!(stats_arch.failed, 1);
    let arch_reason: Option<String> =
        sqlx::query_scalar("SELECT disabled_reason FROM event_subscription WHERE id = $1")
            .bind(slack_archived)
            .fetch_one(&su)
            .await
            .expect("arch reason");
    assert_eq!(
        arch_reason.as_deref(),
        Some(DISABLED_REASON_DESTINATION_GONE)
    );

    // -- Part C: Slack `403 action_prohibited` and Discord `401` -> permanent fail, NO retry, stays enabled
    slack_mock.set_default(MockReply::ok(403, "action_prohibited"));
    discord_mock.set_default(MockReply::ok(
        401,
        r#"{"code":50027,"message":"Invalid Webhook Token"}"#,
    ));
    let slack_403 = install_sealed_subscription(
        &su,
        &tenant,
        SubscriptionFormat::Slack,
        "https://hooks.slack.com/services/T11111111/B22222222/SLK_403_MARKER_4444",
        &["mention"],
    )
    .await;
    let discord_401 = install_sealed_subscription(
        &su,
        &tenant,
        SubscriptionFormat::Discord,
        "https://discord.com/api/webhooks/111222333444555666/DSC_401_MARKER_5555",
        &["mention"],
    )
    .await;
    post_mention(&su, &tenant, 3, "non-gone permanent error").await;
    let stats_perm = sender.drain_once().await.expect("drain perm");
    assert_eq!(stats_perm.failed, 2);
    assert_eq!(stats_perm.requeued, 0, "403/401 must not retry");
    for sub_id in [slack_403, discord_401] {
        let enabled: bool =
            sqlx::query_scalar("SELECT enabled FROM event_subscription WHERE id = $1")
                .bind(sub_id)
                .fetch_one(&su)
                .await
                .expect("enabled");
        assert!(
            enabled,
            "403 action_prohibited and Discord 401 must not auto-disable"
        );
    }
}

// ---------------------------------------------------------------------------
// 4. Per-subscription pacing + Discord X-RateLimit-* headers + isolation
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn per_subscription_pacing_spaces_bursts_and_defers_on_discord_ratelimit_headers() {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let (slack_addr, slack_mock) = start_mock_server(MockReply::ok(200, "ok")).await;
    let (discord_addr, discord_mock) = start_mock_server(MockReply::ok(200, "{}")).await;

    // First Discord response signals bucket exhausted for 5 seconds.
    discord_mock.push_reply(
        MockReply::ok(200, "{}")
            .with_header("X-RateLimit-Remaining", "0")
            .with_header("X-RateLimit-Reset-After", "5.0"),
    );

    let _slack_sub = install_sealed_subscription(
        &su,
        &tenant,
        SubscriptionFormat::Slack,
        "https://hooks.slack.com/services/T11111111/B22222222/PaceSlackToken1234",
        &["mention"],
    )
    .await;
    let discord_sub = install_sealed_subscription(
        &su,
        &tenant,
        SubscriptionFormat::Discord,
        "https://discord.com/api/webhooks/111222333444555666/PaceDiscordToken5678",
        &["mention"],
    )
    .await;

    post_mention(&su, &tenant, 1, "burst 1").await;
    post_mention(&su, &tenant, 2, "burst 2").await;
    post_mention(&su, &tenant, 3, "burst 3").await;

    let cfg = SenderConfig::for_target(database_url(), TEST_MASTER_KEY)
        .with_adapter_pacing(Duration::from_millis(120), Duration::from_millis(500));
    let sender = WebhookSender::new(
        su.clone(),
        MockAdapterTransport {
            slack_addr,
            discord_addr,
            oort_addr: None,
        },
        cfg,
    );
    let stats = sender.drain_once().await.expect("drain paced");
    // Slack: 3 delivered (spaced >= 120ms); Discord: 1 delivered + 2 deferred (5s > 500ms inline cap).
    assert_eq!(stats.delivered, 4, "{stats:?}");
    assert_eq!(stats.requeued, 2, "{stats:?}");

    let slack_calls = slack_mock.calls();
    assert_eq!(slack_calls.len(), 3);
    assert!(
        slack_calls[1]
            .received_at
            .duration_since(slack_calls[0].received_at)
            >= Duration::from_millis(95),
        "consecutive Slack sends to the same subscription must be paced"
    );
    assert!(
        slack_calls[2]
            .received_at
            .duration_since(slack_calls[1].received_at)
            >= Duration::from_millis(95),
        "third Slack send must also be paced"
    );

    // Discord sent only 1 request; the other 2 were deferred with attempts rolled back to 0.
    assert_eq!(discord_mock.calls().len(), 1);
    let deferred_attempts: Vec<i32> = sqlx::query_scalar(
        "SELECT attempts FROM outbox \
          WHERE kind = 'webhook_delivery' AND partition_key = $1 AND status = 'pending'",
    )
    .bind(discord_sub)
    .fetch_all(&su)
    .await
    .expect("deferred rows");
    assert_eq!(deferred_attempts, vec![0, 0]);
}

// ---------------------------------------------------------------------------
// 5. Legacy oort compatibility + SafeWebhookTransport double guard
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn legacy_oort_subscription_keeps_signed_verbatim_delivery_and_safe_transport_blocks_bad_hosts(
) {
    ensure_schema();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let (oort_addr, oort_mock) = start_mock_server(MockReply::ok(200, "")).await;
    let (slack_addr, _) = start_mock_server(MockReply::ok(200, "ok")).await;
    let (discord_addr, _) = start_mock_server(MockReply::ok(200, "{}")).await;

    let secret_ref = momo_webhook::random_reference();
    let mut conn = su.acquire().await.expect("conn");
    let fresh = create_subscription(
        &mut conn,
        tenant.workspace,
        SubscriptionDestination::Oort {
            url: &format!("http://{oort_addr}/mock"),
            secret_ref: &secret_ref,
        },
        &[],
        &["mention".to_string()],
        false,
        false,
        tenant.member,
    )
    .await
    .expect("create oort");

    sqlx::query("INSERT INTO event_subscription (workspace_id,url,secret_ref,event_kinds,created_by,updated_by,envelope_version)
                 SELECT workspace_id,url,secret_ref,event_kinds,created_by,updated_by,'v0' FROM event_subscription WHERE id=$1")
        .bind(fresh.id).execute(&mut *conn).await.unwrap();
    post_mention(&su, &tenant, 1, "legacy oort body").await;

    let sender = WebhookSender::new(
        su.clone(),
        MockAdapterTransport {
            slack_addr,
            discord_addr,
            oort_addr: Some(oort_addr),
        },
        fast_config(),
    );
    let stats = sender.drain_once().await.expect("drain oort");
    assert_eq!(stats.delivered, 1, "{stats:?}");
    let calls = oort_mock.calls();
    assert_eq!(calls.len(), 1);
    assert!(calls[0].has_momo_signature, "oort must remain HMAC-signed");
    let ev: Value = serde_json::from_str(&calls[0].body).expect("oort envelope");
    assert_eq!(ev["schema"], "momo.event.v0");
    assert_eq!(ev["data"]["body"], "legacy oort body");

    // Production SafeWebhookTransport refuses loopback and foreign hosts for adapters.
    let safe = SafeWebhookTransport::new(true, Duration::from_millis(200));
    let loopback_slack = OutboundUrl {
        scheme: "http".into(),
        host: "127.0.0.1".into(),
        port: Some(slack_addr.port()),
        path_and_query: "/services/T1/B1/tok12345678".into(),
        absolute: format!("http://{slack_addr}/services/T1/B1/tok12345678"),
    };
    let refused = safe
        .deliver_adapter(SubscriptionFormat::Slack, &loopback_slack, b"{}")
        .await;
    assert_eq!(refused.delivered_status(), None);
}
