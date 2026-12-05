//! #4234 / ADR-0208 D10 증보 — the per-member write budget on the **real routes**, against real
//! Postgres.
//!
//! `member_write_rate_limit_edge.rs` proves the middleware's mechanics without a database. This
//! file proves what needs one: that `build_app` mounts it on exactly the routes the ADR names (and
//! not on the ones it must not touch), that a refusal leaves exactly one well-formed
//! `rate_limit.exceeded` audit row, and that the **shipped defaults** let ordinary use through.
//! Everything goes through the same seams production uses: REST on an ephemeral port as
//! `momo_app` (NOBYPASSRLS), real logins for people, a real `agent_bearer` token row for the agent,
//! fixtures and reads as the superuser.
//!
//! | test | what it keeps | revert that makes it red |
//! |---|---|---|
//! | `a_human_is_refused_after_the_send_budget_and_nothing_is_stored` | N sends pass, the N+1st is 429 + `Retry-After` + the standard envelope, the refused message is not in the table, reads are untouched | `route_layer(member_write(MessageSend))` removed from `POST …/messages`; the `Retry-After` header dropped |
//! | `a_refusal_is_answered_before_the_body_is_read` | the gate runs ahead of the JSON extractor: a refused request with a malformed body is a 429, not a 4xx parse error | the check moved into the handler (after the extractors) |
//! | `an_agent_has_its_own_send_budget` | the limit follows `Principal::kind` on the real route (a real `agent_bearer`) | the kind branch removed |
//! | `a_burst_leaves_one_audit_row_of_the_documented_shape` | one `rate_limit.exceeded` row per burst with exactly the documented detail, attributed to the member and the credential, inside the member's workspace | the audit write removed; the burst marker **and** the audit slot both ignored (a row per refusal; the marker alone is seen by `member_write_rate_limit_audit_retry.rs`); the detail gains a field |
//! | `a_flood_of_parallel_refusals_writes_one_audit_row` | forty refusals at the same instant leave one row, not forty | the burst marker **and** the audit slot both ignored (either one alone still leaves one row; the marker's own job — one log line and one trip to the database per burst — is pinned by `member_write_rate_limit_audit_retry.rs`) |
//! | `a_client_that_hangs_up_while_its_refusal_is_recorded_still_leaves_exactly_one_row` | the audit write is not part of the request: a client that hangs up while the INSERT waits (here: behind a table lock) neither cancels the row nor, by being dropped, leaves a slot that lets a second row in | the write run inline in the request future again (`audit_denial_detached` replaced by `audit_denial_once`) |
//! | `budgets_are_per_member_and_per_surface` | spending one member's / one surface's budget refuses nobody else (the other surfaces have the same small limit, so a shared bucket cannot hide) | the key loses the member id or the surface prefix |
//! | `a_schedule_create_and_edit_spend_the_schedule_budget_and_cancel_never_does` | create + edit are budgeted, cancel and list are not, and a spent schedule budget does not touch sending | `DELETE` gets the layer (the layer attached after the second verb); `update` loses its layer |
//! | `send_now_spends_the_send_budget` | the canonical send has one budget however it is reached | `send-now` mounted with `ScheduledWrite`, or not at all |
//! | `upload_starts_are_refused_before_the_drive_is_called` | a refused start costs no Drive session and no `pending` row | the gate moved after `create_resumable_upload` |
//! | `streaming_edits_and_reads_are_outside_the_budget` | `PATCH …/messages/{id}` (the stream slices) and history are never budgeted | the layer attached to the whole message path |
//! | `zero_turns_each_axis_off_and_no_row_is_written` | the operator's off switch, per axis | 0 no longer meaning "off" end to end (clamped to 1, say). The two layers that implement it — the early return in `member_write` and the limiter's own 0 handling — cover for each other, so removing either one alone is not seen here (the limiter's is pinned by the unit test `a_zero_limit_disables_the_axis`) |
//! | `the_shipped_defaults_pass_ordinary_use_and_stop_at_the_documented_numbers` | **the measurement**: 100 human sends and 300 tool_call/tool_result sends from one agent all pass at the defaults; the 121st / 601st in a window is the first refusal | a default changed |
//! | `a_huddle_start_past_the_budget_is_429_and_writes_no_huddle_record_or_push_candidate` (#6405) | N huddle starts pass, N+1st is 429 + `Retry-After` with 0 new huddle / record message / `push_candidate` / outbox rows and 1 `rate_limit.exceeded` audit row (`surface="huddle_start"`); another member, `active`/`join`/`leave`, and `POST …/messages` stay open | `route_layer(member_write(HuddleStart))` removed from `POST …/channels/{ch}/huddles`; `Retry-After` dropped; `HuddleStart` sharing a key space with `MessageSend` |
//! | `ordinary_huddle_start_and_restart_after_end_pass_at_shipped_defaults` (#6405) | positive control at shipped defaults (start → end → restart all 201) plus limit=0 off switch | default dropped below 2 or 0 no longer disabling the axis |
//! | `an_agent_credential_cannot_bypass_the_huddle_start_budget` (#6405) | an agent bearer cannot reach `POST …/channels/{ch}/huddles` (403, 0 rows written), and the `member_write(HuddleStart)` gate itself holds `Agent` and `WorkHost` to `huddle_start_per_member_limit` with `rate_limit.exceeded` audit rows (never `message_send_per_agent_limit`) | `POST …/huddles` opened to agent bearers, or `member_write_limit(HuddleStart, Agent|WorkHost)` diverged from `huddle_start_per_member_limit` |
//!
//! `#[ignore]` — needs a real PG18 superuser DB plus the runtime roles:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:24234/momo \
//!   PGHOST=127.0.0.1 PGPORT=24234 PGUSER=momo PGPASSWORD=momo PGDATABASE=momo \
//!   cargo test -p momo-server --test member_write_rate_limit_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! Assertion messages never interpolate a body or a token. Fixture people are made up
//! (달무리 스튜디오); nothing here is a real person's name, address or sentence.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use axum::extract::Request;
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::routing::post;
use axum::Router;
use momo_auth::{Principal, PrincipalKind};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_drive::{DriveArchive, DriveContent, DriveError, DriveFile, DriveUploadSession};
use momo_server::config::{LiveKitConfig, RateLimitConfig};
use momo_server::rate_limit::{member_write, MemberWrite};
use momo_server::{build_app, AppState};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "member-write-rate-limit-signing-secret";
const TEST_PASSWORD: &str = "member-write-rate-limit-password";
const WORKSPACE_NAME: &str = "달무리 스튜디오";

async fn momo_app_pool() -> PgPool {
    momo_app_pool_with_max(10).await
}

/// A Drive that counts the sessions it was asked to open and refuses everything else: the
/// upload tests need to know whether the Drive API was **called**, not whether a row exists.
#[derive(Debug, Default)]
struct CountingDrive {
    sessions: AtomicUsize,
}

#[async_trait]
impl DriveArchive for CountingDrive {
    async fn create_resumable_upload(
        &self,
        _channel_id: Uuid,
        _name: &str,
        _mime: &str,
        _size_bytes: i64,
    ) -> Result<DriveUploadSession, DriveError> {
        let n = self.sessions.fetch_add(1, Ordering::SeqCst);
        Ok(DriveUploadSession {
            drive_file_id: format!("counted-{n}-{}", Uuid::new_v4().simple()),
            upload_url: "https://drive.invalid/resumable/counted".to_string(),
        })
    }

    async fn file_metadata(&self, _file_id: &str) -> Result<DriveFile, DriveError> {
        Err(DriveError::Unavailable)
    }

    async fn file_content(
        &self,
        _file_id: &str,
        _max_bytes: i64,
    ) -> Result<DriveContent, DriveError> {
        Err(DriveError::Unavailable)
    }
}

// ---------------------------------------------------------------------------
// fixtures (superuser → RLS bypassed)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Human {
    id: Uuid,
    email: String,
}

async fn seed_workspace(su: &PgPool) -> Uuid {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(workspace)
        .bind(format!("mwrl-{workspace}"))
        .bind(WORKSPACE_NAME)
        .execute(su)
        .await
        .expect("seed workspace");
    workspace
}

async fn seed_human(su: &PgPool, workspace: Uuid, handle: &str, role: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@mwrl.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(handle)
    .bind(format!("{handle}-{}", &id.simple().to_string()[..6]))
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(id)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human auth");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    Human { id, email }
}

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid, handle: &str) -> Uuid {
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $4)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(handle)
    .bind(format!("{handle}-{}", agent.simple()))
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config) \
         VALUES ($1, $2, 'prime-agent', 'https://gateway.invalid/v1', $3, '{}'::jsonb)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent workspace membership");
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1, $2, $3, false)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent profile");
    agent
}

/// A generic agent bearer, the credential an adapter holds. Returns the raw credential and the
/// `token.id` an audit row's `via_token_id` must name.
async fn agent_bearer(su: &PgPool, workspace: Uuid, agent: Uuid) -> (String, Uuid) {
    let raw = format!(
        "momo_agent_v1.{workspace}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read'], 'mwrl') \
         RETURNING id",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&raw)
    .fetch_one(su)
    .await
    .expect("seed agent bearer");
    (raw, id)
}

async fn seed_channel(su: &PgPool, workspace: Uuid, created_by: Uuid, members: &[Uuid]) -> Uuid {
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, 'public', $3, '', $4)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(format!("ch-{}", &channel.simple().to_string()[..8]))
    .bind(created_by)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    for member in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(workspace)
        .bind(channel)
        .bind(member)
        .execute(su)
        .await
        .expect("seed channel membership");
    }
    channel
}

struct Fixture {
    workspace: Uuid,
    /// Two ordinary members of one channel (이도현·박서연: made up).
    dohyun: Human,
    seoyeon: Human,
    channel: Uuid,
}

async fn fixture(su: &PgPool) -> Fixture {
    let workspace = seed_workspace(su).await;
    let owner = seed_human(su, workspace, "owner", "owner").await;
    let dohyun = seed_human(su, workspace, "dohyun", "member").await;
    let seoyeon = seed_human(su, workspace, "seoyeon", "member").await;
    let channel = seed_channel(su, workspace, owner.id, &[owner.id, dohyun.id, seoyeon.id]).await;
    Fixture {
        workspace,
        dohyun,
        seoyeon,
        channel,
    }
}

// ---------------------------------------------------------------------------
// the rig
// ---------------------------------------------------------------------------

struct Rig {
    su: PgPool,
    base: String,
    http: reqwest::Client,
    drive: Arc<CountingDrive>,
}

/// What a request answered with, minus anything that could carry a token.
struct Reply {
    status: u16,
    retry_after: Option<String>,
    body: Value,
}

impl Rig {
    async fn new(config: RateLimitConfig) -> Rig {
        Self::build(config, None).await
    }

    async fn new_with_huddles(config: RateLimitConfig) -> Rig {
        let livekit = LiveKitConfig::parse(
            Some("mwrl-huddle-livekit-key"),
            Some("mwrl-huddle-livekit-secret"),
            Some("ws://127.0.0.1:7880"),
        )
        .expect("valid test livekit config");
        Self::build(config, Some(livekit)).await
    }

    async fn build(config: RateLimitConfig, livekit: Option<LiveKitConfig>) -> Rig {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_app_pool().await;
        let drive = Arc::new(CountingDrive::default());
        let mut state = AppState::new(
            app,
            TEST_JWT_SECRET.to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        )
        .with_rate_limit(config)
        .with_drive(drive.clone());
        if let Some(livekit) = livekit {
            state = state.with_livekit(livekit);
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind momo-server");
        let address: SocketAddr = listener.local_addr().expect("server address");
        let served = build_app(state);
        tokio::spawn(async move {
            let _ = axum::serve(listener, served).await;
        });
        Rig {
            su,
            base: format!("http://{address}"),
            http: reqwest::Client::new(),
            drive,
        }
    }

    fn url(&self, workspace: Uuid, path: &str) -> String {
        format!("{}/v1/workspaces/{workspace}{path}", self.base)
    }

    async fn login(&self, workspace: Uuid, human: &Human) -> String {
        let response = self
            .http
            .post(format!("{}/v1/auth/login", self.base))
            .json(&json!({
                "email": human.email,
                "password": TEST_PASSWORD,
                "workspace": workspace.to_string(),
            }))
            .send()
            .await
            .expect("login");
        assert_eq!(response.status().as_u16(), 200, "a seeded human logs in");
        let body: Value = response.json().await.expect("login body");
        body["accessToken"].as_str().expect("access").to_string()
    }

    async fn call(
        &self,
        method: reqwest::Method,
        url: String,
        token: &str,
        body: Option<Value>,
    ) -> Reply {
        let mut request = self.http.request(method, url).bearer_auth(token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.expect("request");
        let status = response.status().as_u16();
        let retry_after = response
            .headers()
            .get("retry-after")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let text = response.text().await.unwrap_or_default();
        Reply {
            status,
            retry_after,
            body: serde_json::from_str(&text).unwrap_or(Value::Null),
        }
    }

    async fn send(&self, token: &str, workspace: Uuid, channel: Uuid, body: &str) -> Reply {
        self.send_typed(token, workspace, channel, "text", body)
            .await
    }

    async fn send_typed(
        &self,
        token: &str,
        workspace: Uuid,
        channel: Uuid,
        message_type: &str,
        body: &str,
    ) -> Reply {
        self.call(
            reqwest::Method::POST,
            self.url(workspace, &format!("/channels/{channel}/messages")),
            token,
            Some(json!({
                "clientMsgId": Uuid::new_v4(),
                "type": message_type,
                "body": body,
            })),
        )
        .await
    }

    async fn history(&self, token: &str, workspace: Uuid, channel: Uuid) -> Reply {
        self.call(
            reqwest::Method::GET,
            self.url(workspace, &format!("/channels/{channel}/messages")),
            token,
            None,
        )
        .await
    }

    async fn schedule(&self, token: &str, workspace: Uuid, channel: Uuid, text: &str) -> Reply {
        self.call(
            reqwest::Method::POST,
            self.url(
                workspace,
                &format!("/channels/{channel}/scheduled-messages"),
            ),
            token,
            Some(json!({
                "body": text,
                "sendAtMs": chrono::Utc::now().timestamp_millis() + 3_600_000,
                "clientRequestId": Uuid::new_v4(),
            })),
        )
        .await
    }

    async fn upload_start(&self, token: &str, workspace: Uuid, channel: Uuid) -> Reply {
        self.call(
            reqwest::Method::POST,
            self.url(
                workspace,
                &format!("/channels/{channel}/attachments/uploads"),
            ),
            token,
            Some(json!({"name": "회의록.txt", "mime": "text/plain", "size": 12})),
        )
        .await
    }

    async fn audit_rows(&self, workspace: Uuid, member: Uuid) -> Vec<Value> {
        sqlx::query_scalar::<_, Value>(
            "SELECT jsonb_build_object(\
                'target_type', target_type, 'via_token_id', via_token_id, \
                'subject', subject_member_id, 'detail', detail) \
               FROM audit_log \
              WHERE workspace_id = $1 AND actor_member_id = $2 \
                AND action = 'rate_limit.exceeded' ORDER BY created_at",
        )
        .bind(workspace)
        .bind(member)
        .fetch_all(&self.su)
        .await
        .expect("read audit rows")
    }

    async fn stored_messages(&self, author: Uuid) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM message WHERE author_member_id = $1")
            .bind(author)
            .fetch_one(&self.su)
            .await
            .expect("count messages")
    }

    async fn huddle_start(&self, token: &str, workspace: Uuid, channel: Uuid) -> Reply {
        self.call(
            reqwest::Method::POST,
            self.url(workspace, &format!("/channels/{channel}/huddles")),
            token,
            None,
        )
        .await
    }

    async fn huddle_active(&self, token: &str, workspace: Uuid, channel: Uuid) -> Reply {
        self.call(
            reqwest::Method::GET,
            self.url(workspace, &format!("/channels/{channel}/huddles/active")),
            token,
            None,
        )
        .await
    }

    async fn huddle_join(&self, token: &str, workspace: Uuid, huddle: Uuid) -> Reply {
        self.call(
            reqwest::Method::POST,
            self.url(workspace, &format!("/huddles/{huddle}/join")),
            token,
            None,
        )
        .await
    }

    async fn huddle_leave(&self, token: &str, workspace: Uuid, huddle: Uuid) -> Reply {
        self.call(
            reqwest::Method::POST,
            self.url(workspace, &format!("/huddles/{huddle}/leave")),
            token,
            None,
        )
        .await
    }

    async fn huddle_count(&self, workspace: Uuid, channel: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM huddle WHERE workspace_id = $1 AND channel_id = $2",
        )
        .bind(workspace)
        .bind(channel)
        .fetch_one(&self.su)
        .await
        .expect("count huddles")
    }

    async fn huddle_record_message_count(&self, workspace: Uuid, channel: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM message \
              WHERE workspace_id = $1 AND channel_id = $2 \
                AND type = 'system' AND props->>'kind' = 'huddle'",
        )
        .bind(workspace)
        .bind(channel)
        .fetch_one(&self.su)
        .await
        .expect("count huddle record messages")
    }

    async fn push_candidate_count(&self, workspace: Uuid, channel: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM outbox \
              WHERE workspace_id = $1 AND kind = 'push_candidate' \
                AND payload->>'channel_id' = $2",
        )
        .bind(workspace)
        .bind(channel.to_string())
        .fetch_one(&self.su)
        .await
        .expect("count push_candidate outbox rows")
    }

    async fn outbox_count(&self, workspace: Uuid) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
            .bind(workspace)
            .fetch_one(&self.su)
            .await
            .expect("count outbox rows")
    }
}

fn limits(send: u32, agent: u32, schedule: u32, upload: u32) -> RateLimitConfig {
    RateLimitConfig {
        message_send_per_member_limit: send,
        message_send_per_agent_limit: agent,
        scheduled_write_per_member_limit: schedule,
        upload_start_per_member_limit: upload,
        ..RateLimitConfig::default()
    }
}

fn assert_refused(reply: &Reply, what: &str) {
    assert_eq!(reply.status, 429, "{what}: the budget is spent");
    let retry_after: u64 = reply
        .retry_after
        .as_deref()
        .unwrap_or_else(|| panic!("{what}: a 429 carries Retry-After"))
        .parse()
        .unwrap_or_else(|_| panic!("{what}: Retry-After is whole seconds"));
    assert!(
        (1..=60).contains(&retry_after),
        "{what}: Retry-After {retry_after} is within 1..=60"
    );
    assert_eq!(
        reply.body,
        json!({"error": {"message": "rate limit exceeded"}}),
        "{what}: the standard envelope, the same as every other limiter here"
    );
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_human_is_refused_after_the_send_budget_and_nothing_is_stored() {
    let rig = Rig::new(limits(5, 50, 50, 50)).await;
    let fx = fixture(&rig.su).await;
    let token = rig.login(fx.workspace, &fx.dohyun).await;

    for index in 0..5 {
        let reply = rig
            .send(
                &token,
                fx.workspace,
                fx.channel,
                &format!("회의 자료 {index}"),
            )
            .await;
        assert_eq!(reply.status, 201, "send {index} is inside the budget");
    }
    let refused = rig
        .send(&token, fx.workspace, fx.channel, "여섯 번째 메시지")
        .await;
    assert_refused(&refused, "the 6th send");
    assert_refused(
        &rig.send(&token, fx.workspace, fx.channel, "일곱 번째 메시지")
            .await,
        "the 7th send",
    );
    assert_eq!(
        rig.stored_messages(fx.dohyun.id).await,
        5,
        "a refused send is not stored: the gate is ahead of the transaction"
    );
    assert_eq!(
        rig.history(&token, fx.workspace, fx.channel).await.status,
        200,
        "reading is not budgeted"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_refusal_is_answered_before_the_body_is_read() {
    let rig = Rig::new(limits(1, 50, 50, 50)).await;
    let fx = fixture(&rig.su).await;
    let token = rig.login(fx.workspace, &fx.dohyun).await;
    let url = rig.url(fx.workspace, &format!("/channels/{}/messages", fx.channel));
    let malformed = |http: &reqwest::Client, token: &str, url: &str| {
        http.post(url.to_string())
            .bearer_auth(token.to_string())
            .header("content-type", "application/json")
            .body("{ this is not json")
            .send()
    };

    // Inside the budget a malformed body is the extractor's 4xx — the control that makes the
    // second half mean something: this route *does* parse the body when it gets that far.
    let parsed = malformed(&rig.http, &token, &url).await.expect("request");
    assert!(
        parsed.status().is_client_error() && parsed.status().as_u16() != 429,
        "the control: an admitted malformed body is a parse error, not a 429 (got {})",
        parsed.status()
    );
    // That request spent the one send in the budget, so now the same bytes meet the gate first.
    let gated = malformed(&rig.http, &token, &url).await.expect("request");
    assert_eq!(
        gated.status().as_u16(),
        429,
        "a refused request is not parsed: the gate is ahead of the extractors"
    );
    assert!(gated.headers().contains_key("retry-after"));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_agent_has_its_own_send_budget() {
    let rig = Rig::new(limits(2, 6, 50, 50)).await;
    let fx = fixture(&rig.su).await;
    let agent = seed_agent(&rig.su, fx.workspace, fx.dohyun.id, "prime").await;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(fx.workspace)
    .bind(fx.channel)
    .bind(agent)
    .execute(&rig.su)
    .await
    .expect("agent joins the channel");
    let (bearer, _) = agent_bearer(&rig.su, fx.workspace, agent).await;
    let human = rig.login(fx.workspace, &fx.dohyun).await;

    for index in 0..6 {
        let reply = rig
            .send_typed(
                &bearer,
                fx.workspace,
                fx.channel,
                if index % 2 == 0 {
                    "tool_call"
                } else {
                    "tool_result"
                },
                &format!("도구 실행 {index}"),
            )
            .await;
        assert_eq!(
            reply.status, 201,
            "agent send {index} is inside its budget of 6"
        );
    }
    assert_refused(
        &rig.send_typed(
            &bearer,
            fx.workspace,
            fx.channel,
            "tool_result",
            "일곱 번째",
        )
        .await,
        "the agent's 7th send",
    );
    for index in 0..2 {
        assert_eq!(
            rig.send(&human, fx.workspace, fx.channel, &format!("확인 {index}"))
                .await
                .status,
            201
        );
    }
    assert_refused(
        &rig.send(&human, fx.workspace, fx.channel, "세 번째").await,
        "the human's 3rd send (budget 2, not the agent's 6)",
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_burst_leaves_one_audit_row_of_the_documented_shape() {
    let rig = Rig::new(limits(3, 50, 50, 50)).await;
    let fx = fixture(&rig.su).await;
    let token = rig.login(fx.workspace, &fx.dohyun).await;

    for index in 0..3 {
        assert_eq!(
            rig.send(&token, fx.workspace, fx.channel, &format!("정상 {index}"))
                .await
                .status,
            201
        );
    }
    for index in 0..10 {
        assert_eq!(
            rig.send(&token, fx.workspace, fx.channel, &format!("초과 {index}"))
                .await
                .status,
            429,
            "refusal {index}"
        );
    }
    let rows = rig.audit_rows(fx.workspace, fx.dohyun.id).await;
    assert_eq!(
        rows.len(),
        1,
        "ten refusals in one burst are one audit row, not ten"
    );
    let row = &rows[0];
    assert_eq!(row["target_type"], "route");
    assert_eq!(
        row["subject"],
        json!(fx.dohyun.id),
        "attributed to the member, as actor and subject"
    );
    assert!(
        row["via_token_id"].is_string(),
        "…and to the credential that made the request"
    );
    assert_eq!(
        row["detail"],
        json!({
            "schema": "oort.rate_limit.exceeded.v1",
            "scope": "member",
            "surface": "message_send",
            "kind": "human",
            "limit": 3,
            "window_seconds": 60,
        }),
        "exactly the documented fields: no path, no body, no ids from the request"
    );
    // The row lives in the member's own workspace and nowhere else.
    let elsewhere: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE action = 'rate_limit.exceeded' AND workspace_id <> $1 AND actor_member_id = $2",
    )
    .bind(fx.workspace)
    .bind(fx.dohyun.id)
    .fetch_one(&rig.su)
    .await
    .expect("count");
    assert_eq!(elsewhere, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_flood_of_parallel_refusals_writes_one_audit_row() {
    let rig = Rig::new(limits(2, 50, 50, 50)).await;
    let fx = fixture(&rig.su).await;
    let token = rig.login(fx.workspace, &fx.dohyun).await;
    for index in 0..2 {
        assert_eq!(
            rig.send(&token, fx.workspace, fx.channel, &format!("정상 {index}"))
                .await
                .status,
            201
        );
    }

    // Forty refused requests in flight at once: none of them has seen another's audit row commit.
    let bodies: Vec<String> = (0..40).map(|index| format!("동시 {index}")).collect();
    let flood = futures::future::join_all(
        bodies
            .iter()
            .map(|body| rig.send(&token, fx.workspace, fx.channel, body)),
    )
    .await;
    assert!(
        flood.iter().all(|reply| reply.status == 429),
        "every one of the forty is refused"
    );
    assert_eq!(
        rig.audit_rows(fx.workspace, fx.dohyun.id).await.len(),
        1,
        "forty parallel refusals leave one row: the burst marker and the audit slot each hold the rest back"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn budgets_are_per_member_and_per_surface() {
    // The schedule and upload budgets are as small as the send budget on purpose: with a larger
    // one a shared bucket would still have room for the single request each makes below.
    let rig = Rig::new(limits(2, 50, 2, 2)).await;
    let fx = fixture(&rig.su).await;
    let dohyun = rig.login(fx.workspace, &fx.dohyun).await;
    let seoyeon = rig.login(fx.workspace, &fx.seoyeon).await;

    for index in 0..2 {
        assert_eq!(
            rig.send(&dohyun, fx.workspace, fx.channel, &format!("도현 {index}"))
                .await
                .status,
            201
        );
    }
    assert_eq!(
        rig.send(&dohyun, fx.workspace, fx.channel, "도현 초과")
            .await
            .status,
        429
    );
    assert_eq!(
        rig.send(&seoyeon, fx.workspace, fx.channel, "서연")
            .await
            .status,
        201,
        "another member's budget is untouched"
    );
    assert_eq!(
        rig.schedule(&dohyun, fx.workspace, fx.channel, "예약")
            .await
            .status,
        201,
        "a spent send budget does not touch the schedule surface"
    );
    assert_eq!(
        rig.upload_start(&dohyun, fx.workspace, fx.channel)
            .await
            .status,
        201,
        "…nor the upload surface"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_schedule_create_and_edit_spend_the_schedule_budget_and_cancel_never_does() {
    let rig = Rig::new(limits(50, 50, 3, 50)).await;
    let fx = fixture(&rig.su).await;
    let token = rig.login(fx.workspace, &fx.dohyun).await;

    let first = rig
        .schedule(&token, fx.workspace, fx.channel, "첫 예약")
        .await;
    assert_eq!(first.status, 201);
    let second = rig
        .schedule(&token, fx.workspace, fx.channel, "둘째 예약")
        .await;
    assert_eq!(second.status, 201);
    let first_id = first.body["scheduledMessage"]["id"]
        .as_str()
        .expect("id")
        .to_string();
    let second_id = second.body["scheduledMessage"]["id"]
        .as_str()
        .expect("id")
        .to_string();
    let edit = rig
        .call(
            reqwest::Method::PATCH,
            rig.url(fx.workspace, &format!("/scheduled-messages/{first_id}")),
            &token,
            Some(json!({"body": "고친 예약"})),
        )
        .await;
    assert_eq!(
        edit.status, 200,
        "the edit is the 3rd write in the budget of 3"
    );

    // The budget is spent: both verbs of the write are refused …
    assert_refused(
        &rig.schedule(&token, fx.workspace, fx.channel, "넷째 예약")
            .await,
        "a 4th create",
    );
    assert_refused(
        &rig.call(
            reqwest::Method::PATCH,
            rig.url(fx.workspace, &format!("/scheduled-messages/{first_id}")),
            &token,
            Some(json!({"body": "또 고침"})),
        )
        .await,
        "a 4th write, an edit",
    );
    // … and the things that are not writes of this kind are not.
    let list = rig
        .call(
            reqwest::Method::GET,
            rig.url(fx.workspace, "/scheduled-messages"),
            &token,
            None,
        )
        .await;
    assert_eq!(list.status, 200, "listing is not budgeted");
    for id in [&first_id, &second_id] {
        let cancelled = rig
            .call(
                reqwest::Method::DELETE,
                rig.url(fx.workspace, &format!("/scheduled-messages/{id}")),
                &token,
                None,
            )
            .await;
        assert!(
            cancelled.status == 200 || cancelled.status == 204,
            "cancelling is the safety action and is never budgeted (got {})",
            cancelled.status
        );
    }
    assert_eq!(
        rig.send(&token, fx.workspace, fx.channel, "예약과 별개로 보내기")
            .await
            .status,
        201,
        "a spent schedule budget does not touch sending"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn send_now_spends_the_send_budget() {
    let rig = Rig::new(limits(2, 50, 50, 50)).await;
    let fx = fixture(&rig.su).await;
    let token = rig.login(fx.workspace, &fx.dohyun).await;
    let ids: Vec<String> = {
        let mut ids = Vec::new();
        for index in 0..3 {
            let created = rig
                .schedule(&token, fx.workspace, fx.channel, &format!("예약 {index}"))
                .await;
            assert_eq!(created.status, 201);
            ids.push(
                created.body["scheduledMessage"]["id"]
                    .as_str()
                    .expect("id")
                    .to_string(),
            );
        }
        ids
    };
    let send_now = |id: String| {
        let (rig, token, workspace) = (&rig, token.clone(), fx.workspace);
        async move {
            rig.call(
                reqwest::Method::POST,
                rig.url(workspace, &format!("/scheduled-messages/{id}/send-now")),
                &token,
                None,
            )
            .await
        }
    };

    assert_eq!(
        rig.send(&token, fx.workspace, fx.channel, "직접 보냄")
            .await
            .status,
        201
    );
    assert_eq!(
        send_now(ids[0].clone()).await.status,
        200,
        "the 2nd send of the budget, reached through send-now"
    );
    assert_refused(
        &send_now(ids[1].clone()).await,
        "a send-now past the budget",
    );
    assert_refused(
        &rig.send(&token, fx.workspace, fx.channel, "또 직접 보냄")
            .await,
        "a REST send after send-now spent the shared budget",
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn upload_starts_are_refused_before_the_drive_is_called() {
    let rig = Rig::new(limits(50, 50, 50, 3)).await;
    let fx = fixture(&rig.su).await;
    let token = rig.login(fx.workspace, &fx.dohyun).await;

    for index in 0..3 {
        assert_eq!(
            rig.upload_start(&token, fx.workspace, fx.channel)
                .await
                .status,
            201,
            "start {index} is inside the budget"
        );
    }
    for index in 0..4 {
        assert_refused(
            &rig.upload_start(&token, fx.workspace, fx.channel).await,
            &format!("refused start {index}"),
        );
    }
    assert_eq!(
        rig.drive.sessions.load(Ordering::SeqCst),
        3,
        "the Drive API was called for the three admitted starts and for none of the refused ones"
    );
    let pending: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM attachment WHERE uploader_member_id = $1 AND status = 'pending'",
    )
    .bind(fx.dohyun.id)
    .fetch_one(&rig.su)
    .await
    .expect("count pending attachments");
    assert_eq!(pending, 3, "…and a refused start leaves no pending row");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn streaming_edits_and_reads_are_outside_the_budget() {
    let rig = Rig::new(limits(1, 50, 50, 50)).await;
    let fx = fixture(&rig.su).await;
    let token = rig.login(fx.workspace, &fx.dohyun).await;

    let sent = rig.send(&token, fx.workspace, fx.channel, "처음 글").await;
    assert_eq!(sent.status, 201);
    assert_eq!(
        rig.send(&token, fx.workspace, fx.channel, "두 번째 글")
            .await
            .status,
        429,
        "the send budget of 1 is spent"
    );
    let id = sent.body["id"].as_str().expect("message id").to_string();
    for revision in 0..15 {
        let edited = rig
            .call(
                reqwest::Method::PATCH,
                rig.url(fx.workspace, &format!("/messages/{id}")),
                &token,
                Some(json!({"body": format!("고친 글 {revision}")})),
            )
            .await;
        assert_eq!(
            edited.status, 200,
            "edit {revision}: PATCH …/messages/{{id}} is the stream-slice path and is never budgeted"
        );
    }
    for _ in 0..5 {
        assert_eq!(
            rig.history(&token, fx.workspace, fx.channel).await.status,
            200
        );
    }
}

/// The gate sits inside `require_principal`: whatever the auth layer refuses is its 401 or 403,
/// however often it is asked, and it costs no budget and leaves no audit row. Only a caller
/// the server can name is ever counted — which is also why the key can never be anything the
/// request chose.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn what_the_auth_layer_refuses_is_never_a_429_and_spends_no_budget() {
    let rig = Rig::new(limits(2, 2, 2, 2)).await;
    let fx = fixture(&rig.su).await;
    let agent = seed_agent(&rig.su, fx.workspace, fx.dohyun.id, "prime").await;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(fx.workspace)
    .bind(fx.channel)
    .bind(agent)
    .execute(&rig.su)
    .await
    .expect("agent joins the channel");
    let (bearer, _) = agent_bearer(&rig.su, fx.workspace, agent).await;
    let human = rig.login(fx.workspace, &fx.dohyun).await;

    // The five budgeted endpoints. The ids in the paths need not exist: the auth layer answers
    // before any handler looks at them.
    let ghost = Uuid::new_v4();
    let channel = fx.channel;
    let message = json!({"clientMsgId": Uuid::new_v4(), "type": "text", "body": "x"});
    let schedule = json!({
        "body": "x",
        "sendAtMs": chrono::Utc::now().timestamp_millis() + 3_600_000,
        "clientRequestId": Uuid::new_v4(),
    });
    let routes: Vec<(&str, reqwest::Method, String, Value)> = vec![
        (
            "send",
            reqwest::Method::POST,
            rig.url(fx.workspace, &format!("/channels/{channel}/messages")),
            message,
        ),
        (
            "upload start",
            reqwest::Method::POST,
            rig.url(
                fx.workspace,
                &format!("/channels/{channel}/attachments/uploads"),
            ),
            json!({"name": "x.txt", "mime": "text/plain", "size": 1}),
        ),
        (
            "schedule create",
            reqwest::Method::POST,
            rig.url(
                fx.workspace,
                &format!("/channels/{channel}/scheduled-messages"),
            ),
            schedule,
        ),
        (
            "schedule edit",
            reqwest::Method::PATCH,
            rig.url(fx.workspace, &format!("/scheduled-messages/{ghost}")),
            json!({"body": "y"}),
        ),
        (
            "send-now",
            reqwest::Method::POST,
            rig.url(
                fx.workspace,
                &format!("/scheduled-messages/{ghost}/send-now"),
            ),
            json!({}),
        ),
    ];

    // Four rounds against budgets of two: if any of these were counted, round three would
    // already be a 429.
    for round in 0..4 {
        for (name, method, url, body) in &routes {
            let anonymous = rig
                .http
                .request(method.clone(), url.clone())
                .json(body)
                .send()
                .await
                .expect("request");
            assert_eq!(
                anonymous.status().as_u16(),
                401,
                "{name}, round {round}: no credential at all is the auth layer's 401"
            );
            let not_a_token = rig
                .call(
                    method.clone(),
                    url.clone(),
                    "not.a.token",
                    Some(body.clone()),
                )
                .await;
            assert_eq!(
                not_a_token.status, 401,
                "{name}, round {round}: a bearer that is not a token is a 401"
            );
            if *name != "send" {
                let agent_reply = rig
                    .call(method.clone(), url.clone(), &bearer, Some(body.clone()))
                    .await;
                assert_eq!(
                    agent_reply.status, 403,
                    "{name}, round {round}: an agent bearer off its allow-list is the auth \
                     layer's 403, not a budget refusal"
                );
            }
        }
    }

    // Nothing above was counted or recorded: both credentials still have their whole budget.
    for index in 0..2 {
        assert_eq!(
            rig.send(&human, fx.workspace, fx.channel, &format!("확인 {index}"))
                .await
                .status,
            201,
            "the person's send {index} is inside a budget that was never touched"
        );
    }
    assert_refused(
        &rig.send(&human, fx.workspace, fx.channel, "세 번째").await,
        "the person's 3rd send: the budget of 2 is exact, so nothing above was counted",
    );
    for index in 0..2 {
        assert_eq!(
            rig.send_typed(&bearer, fx.workspace, fx.channel, "tool_call", "도구")
                .await
                .status,
            201,
            "the agent's send {index} is inside a budget that was never touched"
        );
    }
    assert_refused(
        &rig.send_typed(&bearer, fx.workspace, fx.channel, "tool_call", "도구")
            .await,
        "the agent's 3rd send",
    );
    assert!(
        rig.audit_rows(fx.workspace, agent).await.len() <= 1,
        "the agent's one audit row is for its own spent send budget, not for the 403s"
    );
}

/// Send a request on a raw socket and hand the socket back, so the test decides when the client
/// goes away. `Connection: close` and a body the gate never reads: the server learns of the
/// hang-up the way it does from a real client.
fn raw_post(address: &str, path: &str, token: &str, body: &str) -> std::net::TcpStream {
    use std::io::Write;
    let mut stream = std::net::TcpStream::connect(address).expect("connect");
    let _ = stream.set_nodelay(true);
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: test\r\nAuthorization: Bearer {token}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .expect("write the request");
    stream
}

/// Independent security review r1, H-1 (#4234). A server drops the future of a request whose
/// client went away. With the audit write inside that future, a hang-up while the INSERT is
/// still waiting rolled the row back (a caller that always hangs up was never audited), and a
/// hang-up between the COMMIT and its answer committed a row whose guard then reopened the slot
/// for a second one. Here the INSERT is held behind a table lock, the client hangs up while it
/// waits, and the lock is released: the row must still arrive, exactly once, and a patient
/// refusal of the same window must add nothing.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_client_that_hangs_up_while_its_refusal_is_recorded_still_leaves_exactly_one_row() {
    let rig = Rig::new(limits(1, 50, 50, 50)).await;
    let fx = fixture(&rig.su).await;
    let token = rig.login(fx.workspace, &fx.dohyun).await;
    assert_eq!(
        rig.send(&token, fx.workspace, fx.channel, "첫 글")
            .await
            .status,
        201,
        "the budget of 1 is spent"
    );

    // Keep the audit table busy: the refusal's INSERT has to queue behind this lock, which holds
    // the write in flight for as long as the test wants.
    let mut blocker = rig.su.begin().await.expect("begin");
    sqlx::query("LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .expect("lock the audit table");

    let address = rig.base.trim_start_matches("http://").to_string();
    let path = format!(
        "/v1/workspaces/{}/channels/{}/messages",
        fx.workspace, fx.channel
    );
    let body =
        json!({"clientMsgId": Uuid::new_v4(), "type": "text", "body": "예산 밖"}).to_string();
    let stream = raw_post(&address, &path, &token, &body);

    // The server is parked in the audit INSERT: it shows up as a lock wait. Only this test's own
    // database counts: Security pack targets run side by side (#5495), and another target's blocked
    // `INSERT INTO audit_log` in a different database must not read as this one being parked.
    let mut parked = false;
    for _ in 0..400 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
              WHERE datname = current_database() AND wait_event_type = 'Lock' \
                AND query LIKE 'INSERT INTO audit_log%'",
        )
        .fetch_one(&rig.su)
        .await
        .expect("read activity");
        if waiting > 0 {
            parked = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        parked,
        "the refusal reached its audit INSERT and is waiting for the table"
    );

    // The client hangs up. A server that ties the write to the request drops it here.
    drop(stream);
    tokio::time::sleep(Duration::from_millis(500)).await;
    blocker.commit().await.expect("release the audit table");

    let mut rows = Vec::new();
    for _ in 0..200 {
        rows = rig.audit_rows(fx.workspace, fx.dohyun.id).await;
        if !rows.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(rows.len(), 1, "the hung-up refusal still left its row");

    assert_refused(
        &rig.send(&token, fx.workspace, fx.channel, "참을성 있는 요청")
            .await,
        "a patient refusal inside the same window",
    );
    assert_eq!(
        rig.audit_rows(fx.workspace, fx.dohyun.id).await.len(),
        1,
        "one row per member and surface per window, hang-up or not"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn zero_turns_each_axis_off_and_no_row_is_written() {
    let rig = Rig::new(limits(0, 0, 0, 0)).await;
    let fx = fixture(&rig.su).await;
    let token = rig.login(fx.workspace, &fx.dohyun).await;

    for index in 0..30 {
        assert_eq!(
            rig.send(
                &token,
                fx.workspace,
                fx.channel,
                &format!("제한 없음 {index}")
            )
            .await
            .status,
            201
        );
    }
    for _ in 0..10 {
        assert_eq!(
            rig.schedule(&token, fx.workspace, fx.channel, "예약")
                .await
                .status,
            201
        );
        assert_eq!(
            rig.upload_start(&token, fx.workspace, fx.channel)
                .await
                .status,
            201
        );
    }
    assert!(rig.audit_rows(fx.workspace, fx.dohyun.id).await.is_empty());
}

/// **The measurement** (acceptance 2): at the shipped defaults, ordinary use is never refused and
/// the documented numbers are where the first refusal is.
///
/// * a person sending 100 messages back to back (a client flushing its queue after a reconnect)
///   is 100 × 201 — the human budget is 120;
/// * one agent identity posting 150 tool executions as one `tool_call` and one `tool_result`
///   each (the Prime adapter's pattern; 300 sends at line rate, which no model-paced run
///   reaches) is 300 × 201 — the agent budget is 600;
/// * the 121st human send and the 601st agent send inside one window are the first 429s.
///
/// The window is widened to an hour so a slow machine cannot let the first requests age out
/// before the last one arrives; the numbers under test are the defaults' *limits*.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_shipped_defaults_pass_ordinary_use_and_stop_at_the_documented_numbers() {
    // The numbers the docs quote (ADR-0208 증보 1, openapi `RateLimited`, `.env.example`) are
    // pinned here **by value**. Reading them back from the config would make the boundary below
    // follow whatever the default is, and a changed default would pass (sabotage E22).
    const DOCUMENTED_HUMAN: u32 = 120;
    const DOCUMENTED_AGENT: u32 = 600;
    let defaults = RateLimitConfig::default();
    assert_eq!(defaults.message_send_per_member_limit, DOCUMENTED_HUMAN);
    assert_eq!(defaults.message_send_per_agent_limit, DOCUMENTED_AGENT);
    let rig = Rig::new(RateLimitConfig {
        window_seconds: 3600,
        ..defaults
    })
    .await;
    let fx = fixture(&rig.su).await;
    let agent = seed_agent(&rig.su, fx.workspace, fx.dohyun.id, "prime").await;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(fx.workspace)
    .bind(fx.channel)
    .bind(agent)
    .execute(&rig.su)
    .await
    .expect("agent joins the channel");
    let (bearer, _) = agent_bearer(&rig.su, fx.workspace, agent).await;
    let human = rig.login(fx.workspace, &fx.dohyun).await;

    // ordinary human use: 100 back to back
    let started = Instant::now();
    for index in 0..100 {
        let reply = rig
            .send(
                &human,
                fx.workspace,
                fx.channel,
                &format!("밀린 메시지 {index}"),
            )
            .await;
        assert_eq!(
            reply.status, 201,
            "human send {index} of 100 at the defaults"
        );
    }
    let human_secs = started.elapsed().as_secs_f64();

    // a bulk tool-result run: 150 tool executions = 300 sends from one agent identity
    let started = Instant::now();
    for index in 0..150 {
        for (message_type, label) in [("tool_call", "호출"), ("tool_result", "결과")] {
            let reply = rig
                .send_typed(
                    &bearer,
                    fx.workspace,
                    fx.channel,
                    message_type,
                    &format!("도구 {index} {label}"),
                )
                .await;
            assert_eq!(
                reply.status, 201,
                "agent {message_type} {index} of 150 pairs at the defaults"
            );
        }
    }
    let agent_secs = started.elapsed().as_secs_f64();
    println!(
        "MEASURED at defaults (human {}/window, agent {}/window): \
         100 human sends in {human_secs:.2}s ({:.0}/s), \
         300 agent tool_call+tool_result sends in {agent_secs:.2}s ({:.0}/s), zero refusals",
        defaults.message_send_per_member_limit,
        defaults.message_send_per_agent_limit,
        100.0 / human_secs,
        300.0 / agent_secs,
    );

    // the first refusal is exactly where the documented numbers say
    for index in 100..i64::from(DOCUMENTED_HUMAN) {
        assert_eq!(
            rig.send(&human, fx.workspace, fx.channel, &format!("계속 {index}"))
                .await
                .status,
            201,
            "human send {index}"
        );
    }
    assert_eq!(
        rig.send(&human, fx.workspace, fx.channel, "초과")
            .await
            .status,
        429,
        "the human budget is {DOCUMENTED_HUMAN} per window"
    );
    for index in 300..i64::from(DOCUMENTED_AGENT) {
        assert_eq!(
            rig.send_typed(
                &bearer,
                fx.workspace,
                fx.channel,
                "tool_result",
                &format!("도구 {index}")
            )
            .await
            .status,
            201,
            "agent send {index}"
        );
    }
    assert_eq!(
        rig.send_typed(&bearer, fx.workspace, fx.channel, "tool_result", "초과")
            .await
            .status,
        429,
        "the agent budget is {DOCUMENTED_AGENT} per window"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_huddle_start_past_the_budget_is_429_and_writes_no_huddle_record_or_push_candidate() {
    let rig = Rig::new_with_huddles(RateLimitConfig {
        window_seconds: 60,
        huddle_start_per_member_limit: 2,
        message_send_per_member_limit: 50,
        ..RateLimitConfig::default()
    })
    .await;
    let fx = fixture(&rig.su).await;
    let dohyun = rig.login(fx.workspace, &fx.dohyun).await;
    let seoyeon = rig.login(fx.workspace, &fx.seoyeon).await;

    // N = 2 starts succeed: start -> join -> leave (ends huddle) twice in the same channel.
    for attempt in 1..=2 {
        let started = rig.huddle_start(&dohyun, fx.workspace, fx.channel).await;
        assert_eq!(
            started.status, 201,
            "start {attempt} is inside the huddle_start budget"
        );
        let huddle_id = Uuid::parse_str(
            started.body["huddle"]["id"]
                .as_str()
                .expect("huddle id in 201 body"),
        )
        .expect("uuid huddle id");
        let joined = rig.huddle_join(&dohyun, fx.workspace, huddle_id).await;
        assert_eq!(joined.status, 200, "join after start {attempt}");
        let left = rig.huddle_leave(&dohyun, fx.workspace, huddle_id).await;
        assert_eq!(left.status, 200, "leave after start {attempt}");
        assert_eq!(
            left.body["ended"],
            json!(true),
            "sole participant leaving ends the huddle"
        );
    }

    assert_eq!(rig.huddle_count(fx.workspace, fx.channel).await, 2);
    assert_eq!(
        rig.huddle_record_message_count(fx.workspace, fx.channel)
            .await,
        2
    );
    assert_eq!(rig.push_candidate_count(fx.workspace, fx.channel).await, 2);
    let outbox_before_refusal = rig.outbox_count(fx.workspace).await;

    // N+1st start is 429 + Retry-After and writes zero huddle / record / push_candidate / outbox rows.
    let refused = rig.huddle_start(&dohyun, fx.workspace, fx.channel).await;
    assert_refused(&refused, "3rd huddle start past limit 2");
    assert_eq!(
        rig.huddle_count(fx.workspace, fx.channel).await,
        2,
        "refused huddle start must write 0 huddle rows"
    );
    assert_eq!(
        rig.huddle_record_message_count(fx.workspace, fx.channel)
            .await,
        2,
        "refused huddle start must write 0 huddle record messages"
    );
    assert_eq!(
        rig.push_candidate_count(fx.workspace, fx.channel).await,
        2,
        "refused huddle start must enqueue 0 push_candidate rows"
    );
    assert_eq!(
        rig.outbox_count(fx.workspace).await,
        outbox_before_refusal,
        "refused huddle start must write 0 outbox rows"
    );

    // Exactly one rate_limit.exceeded audit row with surface="huddle_start" for the burst.
    assert_refused(
        &rig.huddle_start(&dohyun, fx.workspace, fx.channel).await,
        "4th huddle start in the same burst",
    );
    let audits = rig.audit_rows(fx.workspace, fx.dohyun.id).await;
    assert_eq!(
        audits.len(),
        1,
        "one rate_limit.exceeded row per burst on huddle_start"
    );
    assert_eq!(audits[0]["target_type"], "route");
    assert_eq!(
        audits[0]["detail"],
        json!({
            "schema": "oort.rate_limit.exceeded.v1",
            "scope": "member",
            "surface": "huddle_start",
            "kind": "human",
            "limit": 2,
            "window_seconds": 60,
        })
    );

    // Surface and member isolation + safety actions stay unbudgeted:
    assert_eq!(
        rig.send(&dohyun, fx.workspace, fx.channel, "일반 메시지는 열려 있음")
            .await
            .status,
        201,
        "spending huddle_start must not block message_send"
    );
    assert_eq!(
        rig.huddle_active(&dohyun, fx.workspace, fx.channel)
            .await
            .status,
        200,
        "GET .../huddles/active is outside the budget"
    );
    let other_started = rig.huddle_start(&seoyeon, fx.workspace, fx.channel).await;
    assert_eq!(
        other_started.status, 201,
        "another member has an independent huddle_start budget"
    );
    let other_huddle_id = Uuid::parse_str(
        other_started.body["huddle"]["id"]
            .as_str()
            .expect("other member huddle id"),
    )
    .expect("uuid");
    assert_eq!(
        rig.huddle_join(&dohyun, fx.workspace, other_huddle_id)
            .await
            .status,
        200,
        "join stays open even when the caller's start budget is spent"
    );
    assert_eq!(
        rig.huddle_leave(&dohyun, fx.workspace, other_huddle_id)
            .await
            .status,
        200,
        "leave is a safety action and stays open even when the start budget is spent"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn ordinary_huddle_start_and_restart_after_end_pass_at_shipped_defaults() {
    let defaults = RateLimitConfig::default();
    assert_eq!(defaults.huddle_start_per_member_limit, 10);
    assert!(
        defaults.huddle_start_per_member_limit < defaults.message_send_per_member_limit,
        "huddle start default must be stricter than message send"
    );

    let rig = Rig::new_with_huddles(defaults).await;
    let fx = fixture(&rig.su).await;
    let dohyun = rig.login(fx.workspace, &fx.dohyun).await;

    // Positive control: start once, join, leave (end), and restart.
    for round in 1..=2 {
        let started = rig.huddle_start(&dohyun, fx.workspace, fx.channel).await;
        assert_eq!(
            started.status, 201,
            "ordinary huddle start round {round} must pass at shipped defaults"
        );
        let huddle_id = Uuid::parse_str(started.body["huddle"]["id"].as_str().expect("huddle id"))
            .expect("uuid");
        let joined = rig.huddle_join(&dohyun, fx.workspace, huddle_id).await;
        assert_eq!(joined.status, 200);
        let left = rig.huddle_leave(&dohyun, fx.workspace, huddle_id).await;
        assert_eq!(left.status, 200);
        assert_eq!(left.body["ended"], json!(true));
    }
    assert_eq!(rig.huddle_count(fx.workspace, fx.channel).await, 2);
    assert_eq!(
        rig.huddle_record_message_count(fx.workspace, fx.channel)
            .await,
        2
    );
    assert_eq!(rig.push_candidate_count(fx.workspace, fx.channel).await, 2);
    assert!(rig.audit_rows(fx.workspace, fx.dohyun.id).await.is_empty());

    // Operator off switch (0): repeated starts pass with zero audit rows.
    let unlimited = Rig::new_with_huddles(RateLimitConfig {
        huddle_start_per_member_limit: 0,
        ..RateLimitConfig::default()
    })
    .await;
    let fx0 = fixture(&unlimited.su).await;
    let token0 = unlimited.login(fx0.workspace, &fx0.dohyun).await;
    for _ in 0..4 {
        let started = unlimited
            .huddle_start(&token0, fx0.workspace, fx0.channel)
            .await;
        assert_eq!(started.status, 201);
        let huddle_id = Uuid::parse_str(started.body["huddle"]["id"].as_str().unwrap()).unwrap();
        assert_eq!(
            unlimited
                .huddle_join(&token0, fx0.workspace, huddle_id)
                .await
                .status,
            200
        );
        assert_eq!(
            unlimited
                .huddle_leave(&token0, fx0.workspace, huddle_id)
                .await
                .status,
            200
        );
    }
    assert!(unlimited
        .audit_rows(fx0.workspace, fx0.dohyun.id)
        .await
        .is_empty());
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_agent_credential_cannot_bypass_the_huddle_start_budget() {
    let config = RateLimitConfig {
        window_seconds: 60,
        huddle_start_per_member_limit: 1,
        message_send_per_member_limit: 50,
        message_send_per_agent_limit: 50,
        ..RateLimitConfig::default()
    };
    let rig = Rig::new_with_huddles(config).await;
    let fx = fixture(&rig.su).await;
    let agent = seed_agent(&rig.su, fx.workspace, fx.dohyun.id, "huddle-agent").await;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(fx.workspace)
    .bind(fx.channel)
    .bind(agent)
    .execute(&rig.su)
    .await
    .expect("agent joins channel");
    let (bearer, token_id) = agent_bearer(&rig.su, fx.workspace, agent).await;

    // Layer 1 (auth allow-list): real agent_bearer is refused (403) on POST .../huddles and writes 0 rows.
    let agent_reply = rig.huddle_start(&bearer, fx.workspace, fx.channel).await;
    assert_eq!(
        agent_reply.status, 403,
        "an agent bearer cannot reach POST .../huddles"
    );
    assert_eq!(rig.huddle_count(fx.workspace, fx.channel).await, 0);
    assert_eq!(
        rig.huddle_record_message_count(fx.workspace, fx.channel)
            .await,
        0
    );
    assert_eq!(rig.push_candidate_count(fx.workspace, fx.channel).await, 0);

    // Layer 2 (budget gate itself, ADR-0208 D10-b): even if an agent or work_host credential
    // reaches the member_write(HuddleStart) layer, it is held to the exact same limit (1, never
    // message_send_per_agent_limit = 50) and writes the documented audit row.
    let state = AppState::new(
        momo_app_pool().await,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_rate_limit(config);
    let workspace = fx.workspace;
    let host_member = fx.seoyeon.id;
    let stand_in_auth = move |mut request: Request, next: Next| async move {
        let principal = match request
            .headers()
            .get("x-test-kind")
            .and_then(|v| v.to_str().ok())
        {
            Some("agent") => Principal {
                member_id: agent,
                workspace_id: workspace,
                token_id: Some(token_id),
                scopes: Vec::new(),
                kind: PrincipalKind::Agent,
            },
            _ => Principal {
                member_id: host_member,
                workspace_id: workspace,
                token_id: None,
                scopes: Vec::new(),
                kind: PrincipalKind::WorkHost,
            },
        };
        request.extensions_mut().insert(principal);
        next.run(request).await
    };
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_for_handler = hits.clone();
    let app = Router::new()
        .route(
            "/huddle-start",
            post(move || {
                let hits = hits_for_handler.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    StatusCode::CREATED
                }
            })
            .route_layer(middleware::from_fn_with_state(
                (state, MemberWrite::HuddleStart),
                member_write,
            )),
        )
        .layer(middleware::from_fn(stand_in_auth));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind huddle gate");
    let address = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let url = format!("http://{address}/huddle-start");

    for (kind_header, expected_kind, actor_id, expected_via_token) in [
        ("agent", "agent", agent, json!(token_id.to_string())),
        ("work_host", "work_host", host_member, Value::Null),
    ] {
        let first = rig
            .http
            .post(&url)
            .header("x-test-kind", kind_header)
            .send()
            .await
            .expect("1st gate request");
        assert_eq!(first.status().as_u16(), 201);

        let second = rig
            .http
            .post(&url)
            .header("x-test-kind", kind_header)
            .send()
            .await
            .expect("2nd gate request");
        assert_eq!(
            second.status().as_u16(),
            429,
            "{expected_kind} must be stopped at huddle_start limit 1, never agent send limit 50"
        );
        assert!(second.headers().contains_key("retry-after"));

        let audits = rig.audit_rows(fx.workspace, actor_id).await;
        assert_eq!(
            audits.len(),
            1,
            "{expected_kind} refusal writes one audit row"
        );
        assert_eq!(audits[0]["via_token_id"], expected_via_token);
        assert_eq!(
            audits[0]["detail"],
            json!({
                "schema": "oort.rate_limit.exceeded.v1",
                "scope": "member",
                "surface": "huddle_start",
                "kind": expected_kind,
                "limit": 1,
                "window_seconds": 60,
            })
        );
    }
    assert_eq!(
        hits.load(Ordering::SeqCst),
        2,
        "only one admitted request per credential reached the handler"
    );
}
