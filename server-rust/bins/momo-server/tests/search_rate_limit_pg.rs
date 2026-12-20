//! #6677 — Per-member rate limit on `GET /v1/workspaces/{ws}/search/messages` over real HTTP +
//! real PostgreSQL.
//!
//! | test | what it proves | revert that makes it red |
//! |---|---|---|
//! | `message_search_past_budget_is_429_with_retry_after_and_audit_row_while_others_and_writes_stay_open` | N searches across two device sessions of one member pass (200); the N+1st is 429 with `Retry-After` (`1..=60`) and `{"error":{"message":"rate limit exceeded"}}`; even a malformed short query (`q=a`) past the budget answers 429 before handler validation; at most 1 `rate_limit.exceeded` (`surface = "message_search"`) audit row is written; another member's search and the caller's message send stay open | `route_layer(member_write(MemberWrite::MessageSearch))` dropped from `lib.rs`, `Retry-After` dropped, key using `token_id` instead of `member_id`, or `MessageSearch` sharing a key space with another member/surface |
//! | `message_search_preserves_auth_and_permission_precedence_shipped_default_and_zero_off_switch` | unauthenticated (401) and agent bearer (403) refusals happen before the gate and spend no budget or audit row; inside the budget, valid hits (200), short query (400), foreign workspace (403), and non-member channel (404) behave unchanged; shipped default admits 30 requests and refuses the 31st with 429 + `Retry-After`; `RATE_LIMIT_MESSAGE_SEARCH_PER_MEMBER=0` disables the gate with 0 audit rows | shipped default changed from 30, auth layer moved inside rate limit, `0` no longer disabling the axis, or existing search response/permission rules altered |
//!
//! `#[ignore]` — needs an isolated Postgres (pgvector/pg18).
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:15432/momo \
//!   cargo test -p momo-server --test search_rate_limit_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```

mod common;

use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::RateLimitConfig;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::{json, Value};
use uuid::Uuid;

const NEEDLE: &str = "ratelimit-needle";

struct Human {
    id: Uuid,
    email: String,
}

struct Fixture {
    workspace: Uuid,
    other_workspace: Uuid,
    alice: Human,
    bob: Human,
    agent: Uuid,
    shared_channel: Uuid,
    bob_private_channel: Uuid,
}

async fn seed_workspace(su: &PgPool, hint: &str) -> Uuid {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    workspace
}

async fn seed_human(su: &PgPool, workspace: Uuid, handle: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@search-rate-limit.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(handle)
    .bind(handle)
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
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(id)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    Human { id, email }
}

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3)",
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
    .expect("seed agent membership");
    agent
}

async fn seed_channel(
    su: &PgPool,
    workspace: Uuid,
    created_by: Uuid,
    kind: &str,
    name: &str,
) -> Uuid {
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, $3::channel_kind, $4, '', $5)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(kind)
    .bind(format!("{name}-{}", &channel.simple().to_string()[..8]))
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
    channel
}

async fn seed_membership(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("seed membership");
}

async fn seed_message(su: &PgPool, workspace: Uuid, channel: Uuid, author: Uuid, body: &str) {
    sqlx::query("UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1")
        .bind(channel)
        .execute(su)
        .await
        .expect("bump seq");
    let seq: i64 = sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
        .bind(channel)
        .fetch_one(su)
        .await
        .expect("seq");
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
         author_member_id, type, body) \
         VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', $6)",
    )
    .bind(Uuid::new_v4())
    .bind(workspace)
    .bind(channel)
    .bind(seq)
    .bind(author)
    .bind(body)
    .execute(su)
    .await
    .expect("seed message");
}

async fn seed_agent_bearer(su: &PgPool, workspace: Uuid, agent: Uuid) -> String {
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let token = format!("momo_agent_v1.{workspace}.{secret}");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'search-rate-limit-pg')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

async fn seed(su: &PgPool, hint: &str) -> Fixture {
    let workspace = seed_workspace(su, hint).await;
    let other_workspace = seed_workspace(su, &format!("{hint}-other")).await;
    let alice = seed_human(
        su,
        workspace,
        &format!("al-{}", &Uuid::new_v4().simple().to_string()[..8]),
    )
    .await;
    let bob = seed_human(
        su,
        workspace,
        &format!("bo-{}", &Uuid::new_v4().simple().to_string()[..8]),
    )
    .await;
    let agent = seed_agent(su, workspace, alice.id).await;

    let shared_channel = seed_channel(su, workspace, alice.id, "public", "shared").await;
    let bob_private_channel = seed_channel(su, workspace, bob.id, "private", "bob-only").await;
    seed_membership(su, workspace, shared_channel, alice.id).await;
    seed_membership(su, workspace, shared_channel, bob.id).await;
    seed_membership(su, workspace, bob_private_channel, bob.id).await;

    seed_message(
        su,
        workspace,
        shared_channel,
        alice.id,
        &format!("{NEEDLE} shared visible"),
    )
    .await;
    seed_message(
        su,
        workspace,
        bob_private_channel,
        bob.id,
        &format!("{NEEDLE} private secret"),
    )
    .await;

    Fixture {
        workspace,
        other_workspace,
        alice,
        bob,
        agent,
        shared_channel,
        bob_private_channel,
    }
}

async fn start_with_rate_limit(pool: PgPool, rate_limit: RateLimitConfig) -> String {
    serve_state(
        AppState::new(
            pool,
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_rate_limit(rate_limit),
    )
    .await
}

fn search_url(base: &str, workspace: Uuid, query: &str) -> String {
    format!("{base}/v1/workspaces/{workspace}/search/messages?{query}")
}

async fn assert_429_rate_limited(response: reqwest::Response, max_window: u64) {
    assert_eq!(response.status().as_u16(), 429, "expected HTTP 429");
    let retry_after: u64 = response
        .headers()
        .get("retry-after")
        .expect("429 carries Retry-After")
        .to_str()
        .expect("Retry-After ascii")
        .parse()
        .expect("Retry-After whole seconds");
    assert!(
        (1..=max_window).contains(&retry_after),
        "Retry-After {retry_after} out of 1..={max_window}"
    );
    let body: Value = response.json().await.expect("429 JSON error envelope");
    assert_eq!(body, json!({"error": {"message": "rate limit exceeded"}}));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn message_search_past_budget_is_429_with_retry_after_and_audit_row_while_others_and_writes_stay_open(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su, "search-rl-1").await;

    let base = start_with_rate_limit(
        app,
        RateLimitConfig {
            window_seconds: 60,
            message_search_per_member_limit: 2,
            message_send_per_member_limit: 2,
            ..RateLimitConfig::default()
        },
    )
    .await;
    let http = reqwest::Client::new();

    // Two independent device sessions of the same human member share one bucket.
    let alice_dev1 = login(&http, &base, fx.workspace, &fx.alice.email).await;
    let alice_dev2 = login(&http, &base, fx.workspace, &fx.alice.email).await;
    let bob_token = login(&http, &base, fx.workspace, &fx.bob.email).await;

    // 1st search via device 1 -> 200 and only the readable channel's hit.
    let first = http
        .get(search_url(&base, fx.workspace, &format!("q={NEEDLE}")))
        .bearer_auth(&alice_dev1)
        .send()
        .await
        .expect("1st search");
    assert_eq!(first.status().as_u16(), 200);
    let first_body: Value = first.json().await.expect("1st body");
    let hits = first_body["hits"].as_array().expect("hits array");
    assert_eq!(hits.len(), 1, "private channel hit must stay hidden");
    assert_eq!(hits[0]["channelId"], fx.shared_channel.to_string());

    // 2nd search via device 2 -> 200 (consumes Alice's 2nd slot).
    let second = http
        .get(search_url(&base, fx.workspace, &format!("q={NEEDLE}")))
        .bearer_auth(&alice_dev2)
        .send()
        .await
        .expect("2nd search");
    assert_eq!(second.status().as_u16(), 200);

    // 3rd search via device 1 -> 429 + Retry-After + standard error envelope.
    let third = http
        .get(search_url(&base, fx.workspace, &format!("q={NEEDLE}")))
        .bearer_auth(&alice_dev1)
        .send()
        .await
        .expect("3rd search");
    assert_429_rate_limited(third, 60).await;

    // 4th search via device 2 with a 1-char query that the handler would answer 400 to:
    // the route_layer runs before query validation and Postgres, so it still answers 429.
    let fourth = http
        .get(search_url(&base, fx.workspace, "q=a"))
        .bearer_auth(&alice_dev2)
        .send()
        .await
        .expect("4th search");
    assert_429_rate_limited(fourth, 60).await;

    // Audit row: at most 1 row for the burst, with the documented schema & surface.
    let audit_rows: Vec<(Uuid, Value)> = sqlx::query_as(
        "SELECT actor_member_id, detail \
           FROM audit_log \
          WHERE workspace_id = $1 AND action = 'rate_limit.exceeded'",
    )
    .bind(fx.workspace)
    .fetch_all(&su)
    .await
    .expect("read audit_log");
    assert_eq!(
        audit_rows.len(),
        1,
        "burst of refusals must leave exactly one rate_limit.exceeded audit row"
    );
    assert_eq!(audit_rows[0].0, fx.alice.id);
    assert_eq!(
        audit_rows[0].1,
        json!({
            "schema": "oort.rate_limit.exceeded.v1",
            "scope": "member",
            "surface": "message_search",
            "kind": "human",
            "limit": 2,
            "window_seconds": 60,
        })
    );

    // Positive control: Bob's search budget is untouched (sees both shared and his private channel).
    let bob_res = http
        .get(search_url(&base, fx.workspace, &format!("q={NEEDLE}")))
        .bearer_auth(&bob_token)
        .send()
        .await
        .expect("bob search");
    assert_eq!(bob_res.status().as_u16(), 200);
    let bob_body: Value = bob_res.json().await.expect("bob body");
    assert_eq!(bob_body["hits"].as_array().expect("bob hits").len(), 2);

    // Positive control: Alice's MessageSend surface is separate from MessageSearch.
    let send_res = http
        .post(format!(
            "{base}/v1/workspaces/{}/channels/{}/messages",
            fx.workspace, fx.shared_channel
        ))
        .bearer_auth(&alice_dev1)
        .json(&json!({
            "clientMsgId": Uuid::new_v4(),
            "type": "text",
            "body": "search budget does not block sends",
        }))
        .send()
        .await
        .expect("alice send");
    assert_eq!(send_res.status().as_u16(), 201);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn message_search_preserves_auth_and_permission_precedence_shipped_default_and_zero_off_switch(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su, "search-rl-default").await;

    let base = start_with_rate_limit(app.clone(), RateLimitConfig::default()).await;
    let http = reqwest::Client::new();
    let alice_token = login(&http, &base, fx.workspace, &fx.alice.email).await;
    let agent_token = seed_agent_bearer(&su, fx.workspace, fx.agent).await;

    // 1. Auth layer refusals run before the rate limit and never become 429 or write audit rows.
    for _ in 0..5 {
        let unauth = http
            .get(search_url(&base, fx.workspace, &format!("q={NEEDLE}")))
            .send()
            .await
            .expect("unauth");
        assert_eq!(unauth.status().as_u16(), 401);

        let agent_refused = http
            .get(search_url(&base, fx.workspace, &format!("q={NEEDLE}")))
            .bearer_auth(&agent_token)
            .send()
            .await
            .expect("agent refused");
        assert_eq!(agent_refused.status().as_u16(), 403);
    }

    // 2. Inside the shipped default (30/60s), existing validation and permission judgments hold.
    // Request 1: short query -> 400
    let short_q = http
        .get(search_url(&base, fx.workspace, "q=a"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .expect("short q");
    assert_eq!(short_q.status().as_u16(), 400);

    // Request 2: foreign workspace -> 403
    let foreign_ws = http
        .get(search_url(
            &base,
            fx.other_workspace,
            &format!("q={NEEDLE}"),
        ))
        .bearer_auth(&alice_token)
        .send()
        .await
        .expect("foreign ws");
    assert_eq!(foreign_ws.status().as_u16(), 403);

    // Request 3: non-member private channel -> 404 (no membership oracle)
    let stranger_ch = http
        .get(search_url(
            &base,
            fx.workspace,
            &format!("q={NEEDLE}&channel={}", fx.bob_private_channel),
        ))
        .bearer_auth(&alice_token)
        .send()
        .await
        .expect("stranger channel");
    assert_eq!(stranger_ch.status().as_u16(), 404);

    // Requests 4..=30: valid searches all return 200 with intact shape.
    for n in 4..=30 {
        let ok = http
            .get(search_url(&base, fx.workspace, &format!("q={NEEDLE}")))
            .bearer_auth(&alice_token)
            .send()
            .await
            .expect("valid search");
        assert_eq!(
            ok.status().as_u16(),
            200,
            "request {n} must pass default 30"
        );
    }

    // Request 31: first refusal at the shipped default (30).
    let over = http
        .get(search_url(&base, fx.workspace, &format!("q={NEEDLE}")))
        .bearer_auth(&alice_token)
        .send()
        .await
        .expect("31st search");
    assert_429_rate_limited(over, 60).await;

    // 3. Operator off switch (`0`): 35 consecutive searches all pass with 0 audit rows.
    let off_fx = seed(&su, "search-rl-off").await;
    let off_base = start_with_rate_limit(
        app,
        RateLimitConfig {
            message_search_per_member_limit: 0,
            ..RateLimitConfig::default()
        },
    )
    .await;
    let off_token = login(&http, &off_base, off_fx.workspace, &off_fx.alice.email).await;
    for n in 1..=35 {
        let res = http
            .get(search_url(
                &off_base,
                off_fx.workspace,
                &format!("q={NEEDLE}"),
            ))
            .bearer_auth(&off_token)
            .send()
            .await
            .expect("unlimited search");
        assert_eq!(res.status().as_u16(), 200, "off-switch request {n}");
    }
    let off_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'rate_limit.exceeded'",
    )
    .bind(off_fx.workspace)
    .fetch_one(&su)
    .await
    .expect("count off-switch audits");
    assert_eq!(off_audits, 0);
}
