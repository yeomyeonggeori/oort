//! **#6746 — the four operator routes of outbound delivery, against the real router.**
//!
//! | test | what turns it RED |
//! |---|---|
//! | `only_a_human_admin_opens_the_delivery_routes` | adding a #6746 path to the agent or developer route tables, or dropping the handler's human/admin gate (each door must write nothing) |
//! | `a_test_send_queues_one_ping_for_that_subscription_only_and_is_budgeted` | the test enqueue fanning out, the per-subscription budget removed, or a body/URL/secret in its audit line |
//! | `rotation_answers_the_new_secret_once_and_stores_none` | the secret stored or re-answered, or no overlap kept |
//! | `a_test_send_is_refused_for_slack_and_discord_and_queues_nothing` | the route's format check removed (a Slack/Discord test then posts into a real channel), or a refused test queuing a row, a log line or an audit line |
//! | `rotation_is_refused_for_slack_and_discord_and_leaves_the_row_untouched` | the route's format check removed (a Slack/Discord rotate then trips migration 221's shape CHECK as a 500), or a refused rotate writing a row change or audit line |
//! | `redelivery_queues_a_new_delivery_of_the_same_event_once` | re-delivering a non-failed / out-of-window / disabled / already re-queued delivery |
//! | `redelivery_is_capped_per_subscription_and_other_subscriptions_keep_theirs` | either re-delivery limit removed (in flight, per minute), the limits shared across subscriptions, or a refused request queuing anyway |
//!
//! `#[ignore]`: needs a real Postgres with the #6746 migration applied.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-server --test event_subscription_ops_pg -- --ignored --test-threads=1
//! ```

mod common;

use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::sqlx::Row;
use momo_db::PgPool;
use momo_server::config::WebhookSettings;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_OUTBOUND_MASTER_KEY: &str = "event-subscription-ops-outbound-master-key";
const TEST_INGRESS_MASTER_KEY: &str = "event-subscription-ops-ingress-master-key";

async fn start_server(pool: PgPool) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_webhook(WebhookSettings {
        ingress_master_key: TEST_INGRESS_MASTER_KEY.to_string(),
        outbound_master_key: TEST_OUTBOUND_MASTER_KEY.to_string(),
        allow_development_http: false,
        doorbell_enabled: false,
        per_installation_limit: 60,
    });
    serve_state(state).await
}

struct Fixture {
    workspace: Uuid,
    owner: Uuid,
    agent: Uuid,
    owner_email: String,
    member_email: String,
}

async fn seed(su: &PgPool) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("evtsub-ops-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    let mut people = Vec::new();
    for role in ["owner", "member"] {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'human', $3, $3)",
        )
        .bind(id)
        .bind(workspace)
        .bind(id.to_string())
        .execute(su)
        .await
        .expect("seed member");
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
        let email = format!("{id}@evtsub-ops.test");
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
        .expect("seed human");
        people.push((id, email));
    }
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'ops agent', $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(format!("ag-{}", &agent.simple().to_string()[..8]))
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
    .bind(people[0].0)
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
    Fixture {
        workspace,
        owner: people[0].0,
        agent,
        owner_email: people[0].1.clone(),
        member_email: people[1].1.clone(),
    }
}

async fn agent_bearer(su: &PgPool, workspace: Uuid, agent: Uuid) -> String {
    let token = format!(
        "momo_agent_v1.{}.{}",
        workspace.hyphenated(),
        "B".repeat(43)
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'evtsub-ops-test')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

/// A real developer token held by the owner — every developer scope.
async fn developer_token(app: &PgPool, workspace: Uuid, owner: Uuid) -> String {
    use momo_auth::dev_token::{
        issue_dev_card_in_tx, DevTool, NewDevCard, DEV_SCOPES, FIXED_POLICY,
    };
    let card = NewDevCard {
        label: "evtsub-ops-doors".to_string(),
        tool: DevTool::Cli,
        scopes: DEV_SCOPES.iter().map(|scope| scope.to_string()).collect(),
        channel_ids: None,
        expires_in_days: 30,
    };
    momo_db::with_tenant_tx(app, workspace, move |conn| {
        Box::pin(async move {
            issue_dev_card_in_tx(conn, workspace, owner, &card, FIXED_POLICY)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("issuing transaction")
    .expect("a card is issuable to an owner")
    .secret
}

async fn call(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    body: Option<&Value>,
) -> (StatusCode, Value) {
    let mut request = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request.send().await.expect("http call");
    let status = response.status();
    let body = response.json().await.unwrap_or(Value::Null);
    (status, body)
}

/// Create a subscription through the real route; `(id, secret)`.
async fn create(http: &reqwest::Client, base: &str, fx: &Fixture, jwt: &str) -> (Uuid, String) {
    let (status, body) = call(
        http,
        Method::POST,
        &format!("{base}/v1/workspaces/{}/event-subscriptions", fx.workspace),
        jwt,
        Some(&json!({ "url": "https://example.com/oort-hook", "eventKinds": ["mention"] })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let id = Uuid::parse_str(body["eventSubscription"]["id"].as_str().expect("id")).unwrap();
    (id, body["secret"].as_str().expect("secret").to_string())
}

async fn outbox_for(su: &PgPool, subscription: Uuid) -> Vec<(i64, String, Value)> {
    sqlx::query(
        "SELECT id, status::text, payload FROM outbox \
          WHERE kind = 'webhook_delivery' AND partition_key = $1 ORDER BY id",
    )
    .bind(subscription)
    .fetch_all(su)
    .await
    .expect("outbox")
    .into_iter()
    .map(|row| (row.get(0), row.get(1), row.get(2)))
    .collect()
}

async fn audits(su: &PgPool, workspace: Uuid, action: &str) -> Vec<Value> {
    sqlx::query_scalar(
        "SELECT detail FROM audit_log WHERE workspace_id = $1 AND action = $2 ORDER BY created_at",
    )
    .bind(workspace)
    .bind(action)
    .fetch_all(su)
    .await
    .expect("audits")
}

/// Stand in for the sender: finish every pending test line of this workspace
/// as delivered, so the test route's wait returns at once.
fn finish_tests_in_background(su: PgPool, workspace: Uuid) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            let _ = sqlx::query(
                "UPDATE event_subscription_delivery \
                    SET outcome = 'delivered', attempts = 1, http_status = 204, \
                        duration_ms = 3, last_attempt_at = now(), finished_at = now() \
                  WHERE workspace_id = $1 AND is_test AND outcome = 'pending'",
            )
            .bind(workspace)
            .execute(&su)
            .await;
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
}

/// Settle every delivery this test queued in its own workspace, and check none
/// is left due. The sender's claim is not scoped to a workspace, so a `pending`
/// row left here is drained by the next sender test sharing the database and
/// breaks its exact counts: #6751's `gone_endpoints_…` claimed 9 extra rows
/// (6 test pings and 3 re-deliveries from this file) and went red.
async fn settle_leftover_deliveries(su: &PgPool, workspace: Uuid) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now(), \
                last_error = 'settled by the test that queued it', \
                lease_owner = NULL, lease_acquired_at = NULL, lease_expires_at = NULL \
          WHERE kind = 'webhook_delivery' AND workspace_id = $1 \
            AND status IN ('pending', 'processing')",
    )
    .bind(workspace)
    .execute(su)
    .await
    .expect("settle leftover deliveries");
    let left: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE kind = 'webhook_delivery' AND workspace_id = $1 \
            AND status IN ('pending', 'processing')",
    )
    .bind(workspace)
    .fetch_one(su)
    .await
    .expect("leftover count");
    assert_eq!(
        left, 0,
        "this test leaves no delivery for another test's sender"
    );
}

fn routes(base: &str, workspace: Uuid, subscription: Uuid) -> Vec<(Method, String, Option<Value>)> {
    let root = format!("{base}/v1/workspaces/{workspace}/event-subscriptions/{subscription}");
    vec![
        (Method::GET, format!("{root}/deliveries"), None),
        (Method::POST, format!("{root}/test"), None),
        (Method::POST, format!("{root}/deliveries/1/redeliver"), None),
        (Method::POST, format!("{root}/rotate"), Some(json!({}))),
    ]
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn only_a_human_admin_opens_the_delivery_routes() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fx.workspace, &fx.owner_email).await;
    let member = login(&http, &base, fx.workspace, &fx.member_email).await;
    let (subscription, _) = create(&http, &base, &fx, &owner).await;
    let agent = agent_bearer(&su, fx.workspace, fx.agent).await;
    let developer = developer_token(&app, fx.workspace, fx.owner).await;

    for (who, token) in [
        ("member", &member),
        ("agent", &agent),
        ("developer", &developer),
    ] {
        for (method, url, body) in routes(&base, fx.workspace, subscription) {
            let (status, reply) = call(&http, method.clone(), &url, token, body.as_ref()).await;
            assert!(
                !status.is_success(),
                "{who} must not open {method} {url}: {status} {reply}"
            );
            assert!(
                reply.get("secret").is_none() && reply.get("deliveries").is_none(),
                "{who} got an answer body from {url}: {reply}"
            );
        }
    }
    assert!(
        outbox_for(&su, subscription).await.is_empty(),
        "no door wrote a delivery"
    );
    for action in [
        "event_subscription.test_sent",
        "event_subscription.redelivered",
        "event_subscription.secret_rotated",
    ] {
        assert!(
            audits(&su, fx.workspace, action).await.is_empty(),
            "{action}"
        );
    }

    // Positive control: the owner opens the log.
    let (status, body) = call(
        &http,
        Method::GET,
        &routes(&base, fx.workspace, subscription)[0].1,
        &owner,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["deliveries"], json!([]));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn a_test_send_queues_one_ping_for_that_subscription_only_and_is_budgeted() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fx.workspace, &fx.owner_email).await;
    let (sub_a, _) = create(&http, &base, &fx, &owner).await;
    let (sub_b, _) = create(&http, &base, &fx, &owner).await;
    let sender = finish_tests_in_background(su.clone(), fx.workspace);

    let url = format!(
        "{base}/v1/workspaces/{}/event-subscriptions/{sub_a}/test",
        fx.workspace
    );
    let (status, body) = call(&http, Method::POST, &url, &owner, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["completed"], true);
    assert_eq!(body["delivery"]["eventKind"], "ping");
    assert_eq!(body["delivery"]["test"], true);
    assert_eq!(body["delivery"]["httpStatus"], 204);
    assert!(body["delivery"].get("durationMs").is_some());

    let queued = outbox_for(&su, sub_a).await;
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].2["test"], true);
    assert_eq!(queued[0].2["subscription_id"], sub_a.to_string());
    assert_eq!(queued[0].2["event"]["kind"], "ping");
    assert_eq!(queued[0].2["event"]["data"], json!({}));
    assert!(
        outbox_for(&su, sub_b).await.is_empty(),
        "a test never reaches another subscription"
    );

    let audit = audits(&su, fx.workspace, "event_subscription.test_sent").await;
    assert_eq!(audit.len(), 1);
    let rendered = audit[0].to_string();
    for forbidden in ["example.com", "secret", "body"] {
        assert!(!rendered.contains(forbidden), "{rendered}");
    }

    // The budget: TEST_SENDS_PER_MINUTE per subscription per minute.
    for _ in 1..momo_webhook::TEST_SENDS_PER_MINUTE {
        let (status, body) = call(&http, Method::POST, &url, &owner, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (status, body) = call(&http, Method::POST, &url, &owner, None).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
    assert_eq!(
        outbox_for(&su, sub_a).await.len() as i64,
        momo_webhook::TEST_SENDS_PER_MINUTE,
        "a refused test queues nothing"
    );
    // Another subscription has its own budget.
    let (status, body) = call(
        &http,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/event-subscriptions/{sub_b}/test",
            fx.workspace
        ),
        &owner,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    sender.abort();

    // The log shows the tests, metadata only.
    let (status, body) = call(
        &http,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/event-subscriptions/{sub_a}/deliveries",
            fx.workspace
        ),
        &owner,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let lines = body["deliveries"].as_array().expect("lines");
    assert_eq!(lines.len() as i64, momo_webhook::TEST_SENDS_PER_MINUTE);
    for line in lines {
        for forbidden in ["body", "url", "secret", "payload", "data"] {
            assert!(line.get(forbidden).is_none(), "{line}");
        }
    }
    settle_leftover_deliveries(&su, fx.workspace).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn rotation_answers_the_new_secret_once_and_stores_none() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fx.workspace, &fx.owner_email).await;
    let (subscription, first) = create(&http, &base, &fx, &owner).await;
    let before: String =
        sqlx::query_scalar("SELECT secret_ref FROM event_subscription WHERE id = $1")
            .bind(subscription)
            .fetch_one(&su)
            .await
            .expect("ref");

    let (status, body) = call(
        &http,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/event-subscriptions/{subscription}/rotate",
            fx.workspace
        ),
        &owner,
        Some(&json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let second = body["secret"].as_str().expect("new secret").to_string();
    assert_ne!(second, first);
    assert!(
        body.get("previousSecretExpiresAtMs").is_some(),
        "default overlap: {body}"
    );

    let row = sqlx::query(
        "SELECT secret_ref, previous_secret_ref, \
                previous_secret_expires_at > now() + interval '23 hours' AS long_enough \
           FROM event_subscription WHERE id = $1",
    )
    .bind(subscription)
    .fetch_one(&su)
    .await
    .expect("row");
    assert_eq!(
        row.get::<Option<String>, _>("previous_secret_ref"),
        Some(before)
    );
    assert_eq!(row.get::<Option<bool>, _>("long_enough"), Some(true));
    let stored: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM event_subscription \
          WHERE secret_ref IN ($1, $2) OR previous_secret_ref IN ($1, $2)",
    )
    .bind(&first)
    .bind(&second)
    .fetch_one(&su)
    .await
    .expect("scan");
    assert_eq!(stored, 0, "no secret is stored, only references");
    let audit = audits(&su, fx.workspace, "event_subscription.secret_rotated").await;
    assert_eq!(audit.len(), 1);
    assert!(!audit[0].to_string().contains(&second));

    let (_, list) = call(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{}/event-subscriptions", fx.workspace),
        &owner,
        None,
    )
    .await;
    assert!(
        !list.to_string().contains(&second),
        "the list never repeats the secret"
    );

    // overlapSeconds 0 cuts the old secret off at once.
    let (status, body) = call(
        &http,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/event-subscriptions/{subscription}/rotate",
            fx.workspace
        ),
        &owner,
        Some(&json!({ "overlapSeconds": 0 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("previousSecretExpiresAtMs").is_none());
    let previous: Option<String> =
        sqlx::query_scalar("SELECT previous_secret_ref FROM event_subscription WHERE id = $1")
            .bind(subscription)
            .fetch_one(&su)
            .await
            .expect("previous");
    assert_eq!(previous, None);
}

/// #6951: a Slack/Discord destination is a human-read channel, so a test send
/// is a coded 400 that queues nothing, logs nothing and audits nothing. An oort
/// subscription in the same workspace is still tested (positive control).
/// Without the check the refused calls queue a ping each — the status/code and
/// the outbox/log/audit counts are what go red.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn a_test_send_is_refused_for_slack_and_discord_and_queues_nothing() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fx.workspace, &fx.owner_email).await;
    let collection = format!("{base}/v1/workspaces/{}/event-subscriptions", fx.workspace);

    for (format, url) in [
        (
            "slack",
            "https://hooks.slack.com/services/T69510001/B69510002/TestRefusal6951",
        ),
        (
            "discord",
            "https://discord.com/api/webhooks/695100000000000001/TestRefusal6951",
        ),
    ] {
        let (status, body) = call(
            &http,
            Method::POST,
            &collection,
            &owner,
            Some(&json!({ "format": format, "url": url, "eventKinds": ["mention"] })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{format}: {body}");
        let subscription =
            Uuid::parse_str(body["eventSubscription"]["id"].as_str().expect("id")).unwrap();

        let (status, body) = call(
            &http,
            Method::POST,
            &format!("{collection}/{subscription}/test"),
            &owner,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{format}: {body}");
        assert_eq!(
            body["error"]["code"], "event_subscription_test_unsupported_format",
            "{format}: {body}"
        );
        assert!(
            outbox_for(&su, subscription).await.is_empty(),
            "{format}: a refused test queues nothing"
        );
        let lines: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint FROM event_subscription_delivery WHERE subscription_id = $1",
        )
        .bind(subscription)
        .fetch_one(&su)
        .await
        .expect("log lines");
        assert_eq!(lines, 0, "{format}: a refused test writes no log line");
    }
    assert!(
        audits(&su, fx.workspace, "event_subscription.test_sent")
            .await
            .is_empty(),
        "a refused test writes no audit line"
    );

    // An oort subscription in the same workspace is still tested.
    let sender = finish_tests_in_background(su.clone(), fx.workspace);
    let (subscription, _) = create(&http, &base, &fx, &owner).await;
    let (status, body) = call(
        &http,
        Method::POST,
        &format!("{collection}/{subscription}/test"),
        &owner,
        None,
    )
    .await;
    sender.abort();
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["delivery"]["eventKind"], "ping");
    assert_eq!(outbox_for(&su, subscription).await.len(), 1);
    // No sender drains this database's rows here: settle the ping so a later
    // suite's drain does not pick it up.
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'webhook_delivery' AND partition_key = $1",
    )
    .bind(subscription)
    .execute(&su)
    .await
    .expect("settle the ping");
    assert_eq!(
        audits(&su, fx.workspace, "event_subscription.test_sent")
            .await
            .len(),
        1
    );
}

/// The whole row as one text, so "untouched" covers every column.
async fn row_snapshot(su: &PgPool, subscription: Uuid) -> String {
    sqlx::query_scalar("SELECT to_jsonb(s)::text FROM event_subscription s WHERE id = $1")
        .bind(subscription)
        .fetch_one(su)
        .await
        .expect("row snapshot")
}

/// #6769: a Slack/Discord subscription has no signing secret. Rotating one is a
/// coded 400 that changes nothing; an oort subscription in the same workspace
/// still rotates. Without the check the UPDATE trips the shape CHECK, the tx
/// rolls back and the answer is a 500 — the status/code asserts are what go red.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn rotation_is_refused_for_slack_and_discord_and_leaves_the_row_untouched() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fx.workspace, &fx.owner_email).await;
    let collection = format!("{base}/v1/workspaces/{}/event-subscriptions", fx.workspace);

    for (format, url) in [
        (
            "slack",
            "https://hooks.slack.com/services/T60000001/B60000002/RotateRefusal6769",
        ),
        (
            "discord",
            "https://discord.com/api/webhooks/676900000000000001/RotateRefusal6769",
        ),
    ] {
        let (status, body) = call(
            &http,
            Method::POST,
            &collection,
            &owner,
            Some(&json!({ "format": format, "url": url, "eventKinds": ["mention"] })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{format}: {body}");
        let subscription =
            Uuid::parse_str(body["eventSubscription"]["id"].as_str().expect("id")).unwrap();
        let before = row_snapshot(&su, subscription).await;

        let (status, body) = call(
            &http,
            Method::POST,
            &format!("{collection}/{subscription}/rotate"),
            &owner,
            Some(&json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{format}: {body}");
        assert_eq!(
            body["error"]["code"], "event_subscription_rotate_unsupported_format",
            "{format}: {body}"
        );
        assert!(body.get("secret").is_none(), "{format}: {body}");
        assert_eq!(
            row_snapshot(&su, subscription).await,
            before,
            "{format}: a refused rotate changes nothing"
        );
    }
    assert!(
        audits(&su, fx.workspace, "event_subscription.secret_rotated")
            .await
            .is_empty(),
        "a refused rotate writes no audit line"
    );

    // An oort subscription in the same workspace still rotates.
    let (subscription, first) = create(&http, &base, &fx, &owner).await;
    let (status, body) = call(
        &http,
        Method::POST,
        &format!("{collection}/{subscription}/rotate"),
        &owner,
        Some(&json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let second = body["secret"].as_str().expect("new secret");
    assert_ne!(second, first);
    assert_eq!(
        audits(&su, fx.workspace, "event_subscription.secret_rotated")
            .await
            .len(),
        1
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn redelivery_queues_a_new_delivery_of_the_same_event_once() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fx.workspace, &fx.owner_email).await;
    let (subscription, _) = create(&http, &base, &fx, &owner).await;

    // A failed delivery of a real event, as the sender would have left it.
    let event_id = Uuid::new_v4();
    let event = json!({
        "schema": "momo.event.v0", "id": event_id, "kind": "mention",
        "workspace_id": fx.workspace, "occurred_at": "2026-12-10T00:00:00Z",
        "data": { "message_id": event_id }
    });
    let failed: i64 = {
        let mut conn = su.acquire().await.expect("conn");
        momo_outbox::enqueue_single_webhook_delivery_in_tx(
            &mut conn,
            fx.workspace,
            subscription,
            &event,
            None,
            false,
        )
        .await
        .expect("enqueue")
    };
    sqlx::query(
        "UPDATE outbox SET status = 'failed', attempts = 8, processed_at = now(), \
                last_error = 'max attempts: HTTP 503' WHERE id = $1",
    )
    .bind(failed)
    .execute(&su)
    .await
    .expect("fail it");
    let redeliver = |id: i64| {
        format!(
            "{base}/v1/workspaces/{}/event-subscriptions/{subscription}/deliveries/{id}/redeliver",
            fx.workspace
        )
    };

    let (status, body) = call(&http, Method::POST, &redeliver(failed), &owner, None).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
    let new_id: i64 = body["delivery"]["id"]
        .as_str()
        .expect("id")
        .parse()
        .unwrap();
    assert_ne!(new_id, failed);
    assert_eq!(body["delivery"]["redeliveryOf"], failed.to_string());
    assert_eq!(body["delivery"]["eventId"], event_id.to_string());
    let queued = outbox_for(&su, subscription).await;
    let again = queued.iter().find(|row| row.0 == new_id).expect("new row");
    assert_eq!(again.1, "pending");
    assert_eq!(again.2["event"], event, "the same event, verbatim");
    assert_eq!(again.2["redelivery_of"], failed);

    // Once: a second request while the first is queued is refused.
    let (status, body) = call(&http, Method::POST, &redeliver(failed), &owner, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    // Not failed (the new, pending row) → nothing to re-deliver.
    let (status, _) = call(&http, Method::POST, &redeliver(new_id), &owner, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // Outside the window → nothing to re-deliver.
    sqlx::query("UPDATE event_subscription_delivery SET outcome = 'failed', finished_at = now() WHERE outbox_id = $1")
        .bind(new_id)
        .execute(&su)
        .await
        .expect("finish the re-delivery line");
    sqlx::query("UPDATE outbox SET processed_at = now() - interval '8 days' WHERE id = $1")
        .bind(failed)
        .execute(&su)
        .await
        .expect("age");
    let (status, _) = call(&http, Method::POST, &redeliver(failed), &owner, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // A switched-off subscription is not re-delivered to.
    sqlx::query("UPDATE outbox SET processed_at = now() WHERE id = $1")
        .bind(failed)
        .execute(&su)
        .await
        .expect("un-age");
    sqlx::query(
        "UPDATE event_subscription SET enabled = false, disabled_at = now(), \
                disabled_reason = 'disabled_by_admin' WHERE id = $1",
    )
    .bind(subscription)
    .execute(&su)
    .await
    .expect("disable");
    let (status, _) = call(&http, Method::POST, &redeliver(failed), &owner, None).await;
    assert_eq!(status, StatusCode::CONFLICT);

    let audit = audits(&su, fx.workspace, "event_subscription.redelivered").await;
    assert_eq!(audit.len(), 1, "one accepted re-delivery, one line");
    assert_eq!(audit[0]["redelivery_of"].as_i64(), Some(failed));
    assert!(!audit[0].to_string().contains("example.com"));
    settle_leftover_deliveries(&su, fx.workspace).await;
}

/// A failed delivery of a real event on `subscription`, as the sender would
/// have left it. Returns its delivery id.
async fn failed_delivery(su: &PgPool, workspace: Uuid, subscription: Uuid) -> i64 {
    let event_id = Uuid::new_v4();
    let event = json!({
        "schema": "momo.event.v0", "id": event_id, "kind": "mention",
        "workspace_id": workspace, "occurred_at": "2026-12-10T00:00:00Z",
        "data": { "message_id": event_id }
    });
    let id: i64 = {
        let mut conn = su.acquire().await.expect("conn");
        momo_outbox::enqueue_single_webhook_delivery_in_tx(
            &mut conn,
            workspace,
            subscription,
            &event,
            None,
            false,
        )
        .await
        .expect("enqueue")
    };
    sqlx::query(
        "UPDATE outbox SET status = 'failed', attempts = 8, processed_at = now(), \
                last_error = 'max attempts: HTTP 503' WHERE id = $1",
    )
    .bind(id)
    .execute(su)
    .await
    .expect("fail it");
    id
}

/// One re-delivery request: `(status, Retry-After, error code)`.
async fn redeliver_once(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    subscription: Uuid,
    delivery: i64,
    token: &str,
) -> (StatusCode, Option<String>, Option<String>) {
    let response = http
        .post(format!(
            "{base}/v1/workspaces/{workspace}/event-subscriptions/{subscription}/deliveries/{delivery}/redeliver"
        ))
        .bearer_auth(token)
        .send()
        .await
        .expect("redeliver call");
    let status = response.status();
    let retry_after = response
        .headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let body: Value = response.json().await.unwrap_or(Value::Null);
    let code = body["error"]["code"].as_str().map(str::to_string);
    (status, retry_after, code)
}

/// Re-delivery rows of `subscription` in the outbox.
async fn redelivery_rows(su: &PgPool, subscription: Uuid) -> Vec<i64> {
    outbox_for(su, subscription)
        .await
        .into_iter()
        .filter(|row| row.2.get("redelivery_of").is_some())
        .map(|row| row.0)
        .collect()
}

/// #6746 security review r1 M3. Each limit is reached on its own (the other one
/// has room), so removing either one turns its half of this test RED; the
/// codes tell the two refusals apart.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #6746 migration"]
async fn redelivery_is_capped_per_subscription_and_other_subscriptions_keep_theirs() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fx.workspace, &fx.owner_email).await;
    let (sub_a, _) = create(&http, &base, &fx, &owner).await;
    let (sub_b, _) = create(&http, &base, &fx, &owner).await;
    // The in-flight half below needs room under the per-minute limit
    // (REDELIVERIES_IN_FLIGHT_MAX < REDELIVERIES_PER_MINUTE; the unit test of
    // `redelivery_budget` pins both values).
    let in_flight_max = momo_webhook::REDELIVERIES_IN_FLIGHT_MAX;
    let per_minute = momo_webhook::REDELIVERIES_PER_MINUTE;
    // Distinct failed originals: one original is refused a second time by its
    // own 409, so every request here names a new one.
    let mut originals = Vec::new();
    for _ in 0..(per_minute + 1) {
        originals.push(failed_delivery(&su, fx.workspace, sub_a).await);
    }
    let other = failed_delivery(&su, fx.workspace, sub_b).await;
    let mut next = originals.into_iter();

    // In flight: REDELIVERIES_IN_FLIGHT_MAX queued, the next one is refused
    // (the per-minute count is still below its limit).
    for _ in 0..in_flight_max {
        let (status, _, code) = redeliver_once(
            &http,
            &base,
            fx.workspace,
            sub_a,
            next.next().unwrap(),
            &owner,
        )
        .await;
        assert_eq!(status, StatusCode::ACCEPTED, "{code:?}");
    }
    let refused = next.next().unwrap();
    let (status, retry_after, code) =
        redeliver_once(&http, &base, fx.workspace, sub_a, refused, &owner).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        code.as_deref(),
        Some("event_subscription_redelivery_too_many_in_flight")
    );
    assert_eq!(retry_after.as_deref(), Some("60"));
    assert_eq!(
        redelivery_rows(&su, sub_a).await.len() as i64,
        in_flight_max,
        "a refused re-delivery queues nothing"
    );
    // Another subscription has its own limits.
    let (status, _, code) = redeliver_once(&http, &base, fx.workspace, sub_b, other, &owner).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{code:?}");

    // Per minute: finish every queued re-delivery after each request (in flight
    // stays 0) and keep asking inside the same minute until the per-minute
    // limit holds. The original refused above is still failed and not
    // re-queued, so it is asked again first.
    let finish = |su: PgPool| async move {
        sqlx::query(
            "UPDATE outbox SET status = 'done', processed_at = now() \
              WHERE kind = 'webhook_delivery' AND partition_key = $1 \
                AND status IN ('pending', 'processing') AND payload ? 'redelivery_of'",
        )
        .bind(sub_a)
        .execute(&su)
        .await
        .expect("finish re-deliveries");
    };
    finish(su.clone()).await;
    let mut pending = std::iter::once(refused).chain(next);
    for _ in in_flight_max..per_minute {
        let original = pending.next().expect("enough originals");
        let (status, _, code) =
            redeliver_once(&http, &base, fx.workspace, sub_a, original, &owner).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{code:?}");
        finish(su.clone()).await;
    }
    let (status, retry_after, code) = redeliver_once(
        &http,
        &base,
        fx.workspace,
        sub_a,
        pending.next().expect("one more original"),
        &owner,
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        code.as_deref(),
        Some("event_subscription_redelivery_rate_limited")
    );
    assert_eq!(retry_after.as_deref(), Some("60"));
    assert_eq!(
        redelivery_rows(&su, sub_a).await.len() as i64,
        per_minute,
        "a refused re-delivery queues nothing"
    );
    // The other subscription is still untouched by the first one's minute.
    let other_again = failed_delivery(&su, fx.workspace, sub_b).await;
    let (status, _, code) =
        redeliver_once(&http, &base, fx.workspace, sub_b, other_again, &owner).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{code:?}");

    let audit = audits(&su, fx.workspace, "event_subscription.redelivered").await;
    assert_eq!(
        audit.len() as i64,
        per_minute + 2,
        "one audit line per accepted re-delivery, none for a refused one"
    );
    settle_leftover_deliveries(&su, fx.workspace).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #7719 migration"]
async fn channel_scope_validation_auth_switch_and_workspace_cap() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let other_ws = seed(&su).await;
    let http = reqwest::Client::new();
    let mut chs = Vec::new();
    for (ws, owner_id, kind, dm_key, archived) in [
        (fx.workspace, fx.owner, "public", None, false),
        (fx.workspace, fx.owner, "public", None, false),
        (fx.workspace, fx.owner, "private", None, false),
        (
            fx.workspace,
            fx.owner,
            "dm",
            Some(format!("dm:{}", Uuid::new_v4())),
            false,
        ),
        (
            fx.workspace,
            fx.owner,
            "dm",
            Some(format!("group:{}", Uuid::new_v4())),
            false,
        ),
        (fx.workspace, fx.owner, "public", None, true),
        (other_ws.workspace, other_ws.owner, "public", None, false),
    ] {
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO channel (id,workspace_id,kind,name,dm_key,created_by,archived_at) VALUES ($1,$2,$3::channel_kind,$4,$5,$6,CASE WHEN $7 THEN now() ELSE NULL END)")
            .bind(id).bind(ws).bind(kind).bind(format!("c-{}", &id.simple().to_string()[..6])).bind(dm_key)
            .bind(owner_id).bind(archived).execute(&su).await.unwrap();
        chs.push(id);
    }
    let (pub1, pub2) = (chs[0], chs[1]);
    let bad_channels = &chs[2..];
    let mut users = Vec::new();
    for ws_role in ["admin", "member", "guest", "member"] {
        let id = Uuid::new_v4();
        let email = format!("{id}@chscope.test");
        sqlx::query("INSERT INTO member (id,workspace_id,kind,display_name,handle) VALUES ($1,$2,'human',$3,$3)").bind(id).bind(fx.workspace).bind(id.to_string()).execute(&su).await.unwrap();
        sqlx::query("INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ($1,$2,$3::membership_role)").bind(fx.workspace).bind(id).bind(ws_role).execute(&su).await.unwrap();
        sqlx::query("INSERT INTO human (member_id,workspace_id,email,email_verified,password_hash) VALUES ($1,$2,$3,true,momo_password_hash($4))").bind(id).bind(fx.workspace).bind(&email).bind(TEST_PASSWORD).execute(&su).await.unwrap();
        users.push((id, email));
    }
    let (admin_email, (ch_admin_id, ch_admin_email), guest_email, op_email) = (
        users[0].1.clone(),
        users[1].clone(),
        users[2].1.clone(),
        users[3].1.clone(),
    );
    sqlx::query(
        "INSERT INTO membership (workspace_id,channel_id,member_id,role) VALUES ($1,$2,$3,'admin')",
    )
    .bind(fx.workspace)
    .bind(pub1)
    .bind(ch_admin_id)
    .execute(&su)
    .await
    .unwrap();

    // 1. Switch OFF (default) refuses channel subscription creation with 0 rows.
    let base_off = start_server(app.clone()).await;
    let owner = login(&http, &base_off, fx.workspace, &fx.owner_email).await;
    let (st, body) = call(&http, Method::POST, &format!("{base_off}/v1/workspaces/{}/event-subscriptions", fx.workspace), &owner,
        Some(&json!({"url":"https://example.com/hook","eventKinds":["mention"],"scope":"channels","channelIds":[pub1]}))).await;
    assert_eq!(st, StatusCode::CONFLICT, "{body}");
    assert_eq!(
        body["error"]["code"],
        "event_subscription_channel_scope_disabled"
    );

    // 2. Switch ON: 5 ineligible channels rejected with 0 rows.
    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_webhook(WebhookSettings {
        ingress_master_key: TEST_INGRESS_MASTER_KEY.into(),
        outbound_master_key: TEST_OUTBOUND_MASTER_KEY.into(),
        ..WebhookSettings::default()
    })
    .with_settings(momo_server::config::SettingsConfig {
        platform_admin_emails: vec![op_email.clone()],
        ..Default::default()
    })
    .with_channel_subscriptions_enabled(true);
    let base = serve_state(state).await;
    let col = format!("{base}/v1/workspaces/{}/event-subscriptions", fx.workspace);
    for bad in bad_channels {
        let (st, body) = call(&http, Method::POST, &col, &owner,
            Some(&json!({"url":"https://example.com/hook","eventKinds":["mention"],"scope":"channels","channelIds":[bad]}))).await;
        if *bad == chs[5] {
            assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(
                body["error"]["code"],
                "event_subscription_ineligible_channel"
            );
        } else {
            assert_eq!(st, StatusCode::NOT_FOUND, "{body}");
        }
    }
    let count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM event_subscription WHERE workspace_id=$1")
            .bind(fx.workspace)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(count, 0);

    // 3. Owner & admin positive controls; 5 non-admin roles refused on create/update/delete.
    let (st, created) = call(&http, Method::POST, &col, &owner,
        Some(&json!({"url":"https://example.com/hook","eventKinds":["mention"],"scope":"channels","channelIds":[pub1, pub2]}))).await;
    assert_eq!(st, StatusCode::CREATED, "{created}");
    assert_eq!(created["eventSubscription"]["scope"], "channels");
    let sub_id = created["eventSubscription"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let item = format!("{col}/{sub_id}");
    let denied_tokens = [
        login(&http, &base, fx.workspace, &ch_admin_email).await,
        login(&http, &base, fx.workspace, &fx.member_email).await,
        login(&http, &base, fx.workspace, &guest_email).await,
        agent_bearer(&su, fx.workspace, fx.agent).await,
        login(&http, &base, fx.workspace, &op_email).await,
    ];
    for tok in &denied_tokens {
        for (m, u, b) in [
            (
                Method::POST,
                col.as_str(),
                Some(
                    json!({"url":"https://example.com/h","eventKinds":["mention"],"scope":"channels","channelIds":[pub1]}),
                ),
            ),
            (Method::PUT, item.as_str(), Some(json!({"enabled":false}))),
            (Method::DELETE, item.as_str(), None),
        ] {
            let (st, body) = call(&http, m, u, tok, b.as_ref()).await;
            assert_eq!(st, StatusCode::FORBIDDEN, "{body}");
        }
    }
    let admin = login(&http, &base, fx.workspace, &admin_email).await;
    let (st, upd) = call(
        &http,
        Method::PUT,
        &item,
        &admin,
        Some(&json!({"channelIds":[pub1]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{upd}");
    assert_eq!(upd["eventSubscription"]["channelIds"], json!([pub1]));
    let (st, _) = call(&http, Method::DELETE, &item, &admin, None).await;
    assert_eq!(st, StatusCode::OK);

    // 4. Workspace cap of 20 across all scopes: 20th succeeds, 21st refused.
    for _ in 0..19 {
        sqlx::query("INSERT INTO event_subscription (workspace_id,url,secret_ref,event_kinds,created_by,updated_by) VALUES ($1,'https://example.com/h',$2,ARRAY['mention'],$3,$3)")
            .bind(fx.workspace).bind(momo_webhook::random_reference()).bind(fx.owner).execute(&su).await.unwrap();
    }
    let (st, _) = call(&http, Method::POST, &col, &owner,
        Some(&json!({"url":"https://example.com/h20","eventKinds":["mention"],"scope":"channels","channelIds":[pub1]}))).await;
    assert_eq!(st, StatusCode::CREATED);
    for payload in [
        json!({"url":"https://example.com/h21","eventKinds":["mention"]}),
        json!({"url":"https://example.com/h21","eventKinds":["mention"],"scope":"channels","channelIds":[pub1]}),
    ] {
        let (st, body) = call(&http, Method::POST, &col, &owner, Some(&payload)).await;
        assert_eq!(st, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["error"]["code"], "event_subscription_limit_reached");
    }
    let final_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM event_subscription WHERE workspace_id=$1")
            .bind(fx.workspace)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(final_count, 20);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #7720 migration"]
async fn message_created_switch_format_and_include_body_audit() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let http = reqwest::Client::new();
    let base_off = start_server(app.clone()).await;
    let owner = login(&http, &base_off, fx.workspace, &fx.owner_email).await;
    let url = format!(
        "{base_off}/v1/workspaces/{}/event-subscriptions",
        fx.workspace
    );

    // Default switch OFF refuses message.created with 409.
    let resp = http
        .post(&url)
        .bearer_auth(&owner)
        .json(&json!({"url": "https://example.com/hook", "eventKinds": ["message.created"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(
        body["error"]["code"],
        "event_subscription_message_created_disabled"
    );

    // Server with switch ON: slack refused (400), oort created with includeBody=false default.
    let state_on = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_webhook(WebhookSettings {
        ingress_master_key: TEST_INGRESS_MASTER_KEY.to_string(),
        outbound_master_key: TEST_OUTBOUND_MASTER_KEY.to_string(),
        allow_development_http: true,
        doorbell_enabled: false,
        per_installation_limit: 60,
    })
    .with_message_created_events_enabled(true);
    let base_on = serve_state(state_on).await;
    let url_on = format!(
        "{base_on}/v1/workspaces/{}/event-subscriptions",
        fx.workspace
    );
    let slack_resp = http
        .post(&url_on)
        .bearer_auth(&owner)
        .json(&json!({
            "url": "https://hooks.slack.com/services/T11111111/B22222222/sample-secret-1",
            "format": "slack",
            "eventKinds": ["message.created"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(slack_resp.status(), StatusCode::BAD_REQUEST);
    let slack_body: Value = slack_resp.json().await.unwrap();
    assert_eq!(
        slack_body["error"]["code"],
        "event_subscription_message_created_unsupported"
    );

    let created_resp = http
        .post(&url_on)
        .bearer_auth(&owner)
        .json(&json!({"url": "https://example.com/mc", "eventKinds": ["message.created"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(created_resp.status(), StatusCode::CREATED);
    let created: Value = created_resp.json().await.unwrap();
    assert_eq!(created["eventSubscription"]["includeBody"], false);
    let sub_id = created["eventSubscription"]["id"].as_str().unwrap();
    assert_eq!(
        audits(&su, fx.workspace, "event_subscription.include_body_changed")
            .await
            .len(),
        0
    );

    // Toggle includeBody true -> 1 audit row; toggle false -> 2nd audit row.
    for expected in [true, false] {
        let put_resp = http
            .put(format!("{url_on}/{sub_id}"))
            .bearer_auth(&owner)
            .json(&json!({"includeBody": expected}))
            .send()
            .await
            .unwrap();
        assert_eq!(put_resp.status(), StatusCode::OK);
        let updated: Value = put_resp.json().await.unwrap();
        assert_eq!(updated["eventSubscription"]["includeBody"], expected);
    }
    let body_audits = audits(&su, fx.workspace, "event_subscription.include_body_changed").await;
    assert_eq!(body_audits.len(), 2);
    assert_eq!(body_audits[0]["previous"], false);
    assert_eq!(body_audits[0]["include_body"], true);
    assert_eq!(body_audits[1]["previous"], true);
    assert_eq!(body_audits[1]["include_body"], false);

    // Legacy v0 subscription cannot opt into message.created via PUT.
    let v0_id: Uuid = sqlx::query_scalar(
        "INSERT INTO event_subscription \
           (workspace_id, url, secret_ref, event_kinds, created_by, updated_by, envelope_version) \
         VALUES ($1, 'https://example.com/v0', $2, ARRAY['mention'], $3, $3, 'v0') RETURNING id",
    )
    .bind(fx.workspace)
    .bind(momo_webhook::random_reference())
    .bind(fx.owner)
    .fetch_one(&su)
    .await
    .unwrap();
    let v0_resp = http
        .put(format!("{url_on}/{v0_id}"))
        .bearer_auth(&owner)
        .json(&json!({"eventKinds": ["message.created"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(v0_resp.status(), StatusCode::BAD_REQUEST);
    let v0_body: Value = v0_resp.json().await.unwrap();
    assert_eq!(
        v0_body["error"]["code"],
        "event_subscription_message_created_unsupported"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + #7732 migration"]
async fn private_channel_membership_existence_hiding_and_notices() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let http = reqwest::Client::new();

    // Seed an active workspace admin outside the private channel.
    let admin_out = Uuid::new_v4();
    let admin_out_email = format!("{admin_out}@priv7732.test");
    sqlx::query("INSERT INTO member (id,workspace_id,kind,display_name,handle) VALUES ($1,$2,'human',$3,$3)")
        .bind(admin_out).bind(fx.workspace).bind(admin_out.to_string()).execute(&su).await.unwrap();
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ($1,$2,'admin')",
    )
    .bind(fx.workspace)
    .bind(admin_out)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO human (member_id,workspace_id,email,email_verified,password_hash) VALUES ($1,$2,$3,true,momo_password_hash($4))")
        .bind(admin_out).bind(fx.workspace).bind(&admin_out_email).bind(TEST_PASSWORD).execute(&su).await.unwrap();

    // Channels: pub1, priv1 (owner in, admin_out NOT in), priv2 (owner in), dm1 & gdm1 (owner in).
    let mut chs = Vec::new();
    for (kind, dm_key) in [
        ("public", None),
        ("private", None),
        ("private", None),
        ("dm", Some(format!("dm:{}", Uuid::new_v4()))),
        ("dm", Some(format!("group:{}", Uuid::new_v4()))),
    ] {
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO channel (id,workspace_id,kind,name,dm_key,created_by) VALUES ($1,$2,$3::channel_kind,$4,$5,$6)")
            .bind(id).bind(fx.workspace).bind(kind).bind(format!("p-{}", &id.simple().to_string()[..6])).bind(dm_key).bind(fx.owner)
            .execute(&su).await.unwrap();
        sqlx::query("INSERT INTO channel_seq (channel_id,workspace_id,last_seq) VALUES ($1,$2,0)")
            .bind(id)
            .bind(fx.workspace)
            .execute(&su)
            .await
            .unwrap();
        sqlx::query("INSERT INTO membership (workspace_id,channel_id,member_id,role) VALUES ($1,$2,$3,'member')")
            .bind(fx.workspace).bind(id).bind(fx.owner).execute(&su).await.unwrap();
        chs.push(id);
    }
    let (pub1, priv1, priv2, dm1, gdm1) = (chs[0], chs[1], chs[2], chs[3], chs[4]);
    sqlx::query("INSERT INTO membership (workspace_id,channel_id,member_id,role) VALUES ($1,$2,$3,'member')")
        .bind(fx.workspace).bind(priv2).bind(admin_out).execute(&su).await.unwrap();

    let state = AppState::new(app, TEST_JWT_SECRET.into(), DEFAULT_REALTIME_URL)
        .with_webhook(WebhookSettings {
            ingress_master_key: TEST_INGRESS_MASTER_KEY.into(),
            outbound_master_key: TEST_OUTBOUND_MASTER_KEY.into(),
            ..WebhookSettings::default()
        })
        .with_channel_subscriptions_enabled(true);
    let base = serve_state(state).await;
    let col = format!("{base}/v1/workspaces/{}/event-subscriptions", fx.workspace);
    let owner_jwt = login(&http, &base, fx.workspace, &fx.owner_email).await;
    let out_jwt = login(&http, &base, fx.workspace, &admin_out_email).await;

    // 1. Mixed private + other and DM/group DM (even as active member) refused with 0 rows & 0 notices.
    for ids in [vec![priv1, pub1], vec![priv1, priv2], vec![dm1], vec![gdm1]] {
        let (st, body) = call(&http, Method::POST, &col, &owner_jwt,
            Some(&json!({"url":"https://example.com/p","eventKinds":["mention"],"scope":"channels","channelIds":ids}))).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(
            body["error"]["code"],
            "event_subscription_ineligible_channel"
        );
    }

    // 2. Outside admin POST on private channel (alone or mixed) matches missing-channel 404 identically.
    let missing_ch = Uuid::new_v4();
    let (st_miss, body_miss) = call(&http, Method::POST, &col, &out_jwt,
        Some(&json!({"url":"https://example.com/p","eventKinds":["mention"],"scope":"channels","channelIds":[missing_ch]}))).await;
    assert_eq!(st_miss, StatusCode::NOT_FOUND, "{body_miss}");
    for probe in [vec![priv1], vec![pub1, priv1]] {
        let (st, body) = call(&http, Method::POST, &col, &out_jwt,
            Some(&json!({"url":"https://example.com/p","eventKinds":["mention"],"scope":"channels","channelIds":probe}))).await;
        assert_eq!((st, body), (st_miss, body_miss.clone()));
    }
    let notices_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id=$1")
            .bind(priv1)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(notices_before, 0);

    // 3. Active member creates single private-channel subscription -> 201 + 1 server notice (host & actor only).
    let path_marker = "private-path-seg-7732";
    let (st, created) = call(&http, Method::POST, &col, &owner_jwt,
        Some(&json!({"url": format!("https://example.com/{path_marker}?x=1"), "eventKinds":["mention"], "scope":"channels", "channelIds":[priv1]}))).await;
    assert_eq!(st, StatusCode::CREATED, "{created}");
    let sub_id = created["eventSubscription"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let created_sig = created["secret"].as_str().unwrap().to_string();
    let sub_uuid = Uuid::parse_str(&sub_id).unwrap();

    // Public channel subscription writes 0 notices.
    let (st_pub, _) = call(&http, Method::POST, &col, &owner_jwt,
        Some(&json!({"url":"https://example.com/pub","eventKinds":["mention"],"scope":"channels","channelIds":[pub1]}))).await;
    assert_eq!(st_pub, StatusCode::CREATED);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM message WHERE channel_id=$1")
            .bind(pub1)
            .fetch_one(&su)
            .await
            .unwrap(),
        0
    );

    // Verify attach notice content: host + actor only, 0 full URL / path / query / signing value.
    let notices: Vec<(String, Option<String>, Value)> = sqlx::query_as(
        "SELECT type::text, body, props FROM message WHERE channel_id=$1 ORDER BY seq",
    )
    .bind(priv1)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].0, "system");
    assert!(notices[0].1.is_none());
    assert_eq!(
        notices[0].2,
        json!({
            "kind": momo_webhook::EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND,
            "action": "attached",
            "actor_member_id": fx.owner.to_string(),
            "destination_host": "example.com"
        })
    );
    let notice_text = notices[0].2.to_string();
    for forbidden in [path_marker, "?x=1", "https://", created_sig.as_str()] {
        assert!(
            !notice_text.contains(forbidden),
            "leaked {forbidden}: {notice_text}"
        );
    }

    // 4. Outside admin sees 0 private subs in list and gets identical missing-sub 404 on all 6 ops with 0 side effects.
    let (st, list_body) = call(&http, Method::GET, &col, &out_jwt, None).await;
    assert_eq!(st, StatusCode::OK, "{list_body}");
    let listed_ids: Vec<&str> = list_body["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect();
    assert!(
        !listed_ids.contains(&sub_id.as_str()),
        "private sub leaked in list: {list_body}"
    );

    let audits_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id=$1")
            .bind(fx.workspace)
            .fetch_one(&su)
            .await
            .unwrap();
    let missing_sub = Uuid::new_v4();
    for (method, suffix, payload) in [
        (Method::PUT, "", Some(json!({"enabled": false}))),
        (Method::DELETE, "", None),
        (Method::GET, "/deliveries", None),
        (Method::POST, "/test", None),
        (Method::POST, "/deliveries/1/redeliver", None),
        (Method::POST, "/rotate", Some(json!({}))),
    ] {
        let (ms, mb) = call(
            &http,
            method.clone(),
            &format!("{col}/{missing_sub}{suffix}"),
            &out_jwt,
            payload.as_ref(),
        )
        .await;
        let (ps, pb) = call(
            &http,
            method.clone(),
            &format!("{col}/{sub_id}{suffix}"),
            &out_jwt,
            payload.as_ref(),
        )
        .await;
        assert_eq!(ms, StatusCode::NOT_FOUND, "{method} {suffix}: {mb}");
        assert_eq!((ps, pb), (ms, mb), "{method} {suffix} must hide existence");
    }
    assert_eq!(outbox_for(&su, sub_uuid).await.len(), 0);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM audit_log WHERE workspace_id=$1")
            .bind(fx.workspace)
            .fetch_one(&su)
            .await
            .unwrap(),
        audits_before
    );
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT enabled FROM event_subscription WHERE id=$1")
            .bind(sub_uuid)
            .fetch_one(&su)
            .await
            .unwrap()
    );

    // 5. Idempotency + detach via PUT + delete + repeat DELETE -> exact notice count, mixed PUT refused.
    let item = format!("{col}/{sub_id}");
    let (st, _) = call(
        &http,
        Method::PUT,
        &item,
        &owner_jwt,
        Some(&json!({"scope":"channels","channelIds":[priv1, pub1]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _) = call(
        &http,
        Method::PUT,
        &item,
        &owner_jwt,
        Some(&json!({"scope":"channels","channelIds":[priv1]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM message WHERE channel_id=$1")
            .bind(priv1)
            .fetch_one(&su)
            .await
            .unwrap(),
        1
    );
    let (st, _) = call(
        &http,
        Method::PUT,
        &item,
        &owner_jwt,
        Some(&json!({"scope":"workspace"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(
        &http,
        Method::PUT,
        &item,
        &owner_jwt,
        Some(&json!({"scope":"workspace"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(
        &http,
        Method::PUT,
        &item,
        &owner_jwt,
        Some(&json!({"scope":"channels","channelIds":[priv1]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(&http, Method::DELETE, &item, &owner_jwt, None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(&http, Method::DELETE, &item, &owner_jwt, None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let actions: Vec<String> = sqlx::query_scalar(
        "SELECT props->>'action' FROM message WHERE channel_id=$1 AND props->>'kind'=$2 ORDER BY seq",
    ).bind(priv1).bind(momo_webhook::EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND).fetch_all(&su).await.unwrap();
    assert_eq!(
        actions,
        vec!["attached", "detached", "attached", "detached"]
    );

    // 6. REST forgery of the server-only notice kind stores 0 forged notice rows: the system
    //    line is refused whole (#8126), and an ordinary line keeps no server-only kind.
    for (message_type, expected) in [
        ("system", StatusCode::BAD_REQUEST),
        ("text", StatusCode::CREATED),
    ] {
        let (st, forge_body) = call(
            &http,
            Method::POST,
            &format!(
                "{base}/v1/workspaces/{}/channels/{priv1}/messages",
                fx.workspace
            ),
            &owner_jwt,
            Some(&json!({
                "clientMsgId": Uuid::new_v4(),
                "type": message_type,
                "body": "spoof",
                "props": {
                    "kind": momo_webhook::EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND,
                    "action": "attached"
                }
            })),
        )
        .await;
        assert_eq!(st, expected, "{message_type}: {forge_body}");
    }
    let notice_total: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE channel_id=$1 AND props->>'kind'=$2",
    )
    .bind(priv1)
    .bind(momo_webhook::EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        notice_total, 4,
        "forged REST message must not persist server-only notice kind"
    );

    // 7. Workspace admin inside priv2 creates Slack sub -> 201 + host-only notice ("hooks.slack.com").
    let slack_tail = "sample-tail-7732";
    let (st_sl, sl_body) = call(&http, Method::POST, &col, &out_jwt,
        Some(&json!({"url": format!("https://hooks.slack.com/services/T11111111/B22222222/{slack_tail}"), "format":"slack", "eventKinds":["mention"], "scope":"channels", "channelIds":[priv2]}))).await;
    assert_eq!(st_sl, StatusCode::CREATED, "{sl_body}");
    let sl_props: Value =
        sqlx::query_scalar("SELECT props FROM message WHERE channel_id=$1 ORDER BY seq LIMIT 1")
            .bind(priv2)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(sl_props["destination_host"], "hooks.slack.com");
    assert!(!sl_props.to_string().contains(slack_tail));
    assert!(!sl_props.to_string().contains("T11111111"));

    // 8. High 1 API-level: single public-channel sub stays unapproved after DB public->private
    //    conversion until an inside-channel admin explicitly re-attaches it with a notice.
    let (st_pub_conv, pub_conv_body) = call(
        &http,
        Method::POST,
        &col,
        &owner_jwt,
        Some(&json!({
            "url": "https://example.com/pub-conv",
            "eventKinds": ["mention"],
            "scope": "channels",
            "channelIds": [pub1]
        })),
    )
    .await;
    assert_eq!(st_pub_conv, StatusCode::CREATED, "{pub_conv_body}");
    let pub_conv_sub_id =
        Uuid::parse_str(pub_conv_body["eventSubscription"]["id"].as_str().unwrap()).unwrap();
    let approved_before: Option<Uuid> = sqlx::query_scalar(
        "SELECT approved_private_channel_id FROM event_subscription WHERE id=$1",
    )
    .bind(pub_conv_sub_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(approved_before.is_none());

    sqlx::query(
        "UPDATE channel SET kind='private', browse_listed=false, is_default=false WHERE id=$1",
    )
    .bind(pub1)
    .execute(&su)
    .await
    .unwrap();

    // Non-scope PUT must NOT silently approve the converted channel or write a notice.
    let (st_toggle, _) = call(
        &http,
        Method::PUT,
        &format!("{col}/{pub_conv_sub_id}"),
        &owner_jwt,
        Some(&json!({"enabled": true})),
    )
    .await;
    assert_eq!(st_toggle, StatusCode::OK);
    let approved_after_toggle: Option<Uuid> = sqlx::query_scalar(
        "SELECT approved_private_channel_id FROM event_subscription WHERE id=$1",
    )
    .bind(pub_conv_sub_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(approved_after_toggle.is_none());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM message WHERE channel_id=$1")
            .bind(pub1)
            .fetch_one(&su)
            .await
            .unwrap(),
        0
    );

    // Inside-channel admin explicitly re-attaches -> approved_private_channel_id set + 1 notice.
    let (st_reattach, _) = call(
        &http,
        Method::PUT,
        &format!("{col}/{pub_conv_sub_id}"),
        &owner_jwt,
        Some(&json!({"scope": "channels", "channelIds": [pub1]})),
    )
    .await;
    assert_eq!(st_reattach, StatusCode::OK);
    let approved_after_reattach: Option<Uuid> = sqlx::query_scalar(
        "SELECT approved_private_channel_id FROM event_subscription WHERE id=$1",
    )
    .bind(pub_conv_sub_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(approved_after_reattach, Some(pub1));
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM message WHERE channel_id=$1 AND props->>'kind'=$2 AND props->>'action'='attached'",
        )
        .bind(pub1)
        .bind(momo_webhook::EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND)
        .fetch_one(&su)
        .await
        .unwrap(),
        1
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + #7732 migration"]
async fn revocation_race_blocks_subscription_mutations_under_membership_lock() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let http = reqwest::Client::new();

    // Seed an active workspace admin who is also an active member of priv1.
    let admin_in = Uuid::new_v4();
    let admin_in_email = format!("{admin_in}@race7732.test");
    sqlx::query(
        "INSERT INTO member (id,workspace_id,kind,display_name,handle) VALUES ($1,$2,'human',$3,$3)",
    )
    .bind(admin_in)
    .bind(fx.workspace)
    .bind(admin_in.to_string())
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ($1,$2,'admin')",
    )
    .bind(fx.workspace)
    .bind(admin_in)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO human (member_id,workspace_id,email,email_verified,password_hash) \
         VALUES ($1,$2,$3,true,momo_password_hash($4))",
    )
    .bind(admin_in)
    .bind(fx.workspace)
    .bind(&admin_in_email)
    .bind(TEST_PASSWORD)
    .execute(&su)
    .await
    .unwrap();

    let priv1 = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id,workspace_id,kind,name,created_by) VALUES ($1,$2,'private','priv-race',$3)",
    )
    .bind(priv1)
    .bind(fx.workspace)
    .bind(fx.owner)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO channel_seq (channel_id,workspace_id,last_seq) VALUES ($1,$2,0)")
        .bind(priv1)
        .bind(fx.workspace)
        .execute(&su)
        .await
        .unwrap();
    for m in [fx.owner, admin_in] {
        sqlx::query(
            "INSERT INTO membership (workspace_id,channel_id,member_id,role) VALUES ($1,$2,$3,'member')",
        )
        .bind(fx.workspace)
        .bind(priv1)
        .bind(m)
        .execute(&su)
        .await
        .unwrap();
    }

    let state = AppState::new(app, TEST_JWT_SECRET.into(), DEFAULT_REALTIME_URL)
        .with_webhook(WebhookSettings {
            ingress_master_key: TEST_INGRESS_MASTER_KEY.into(),
            outbound_master_key: TEST_OUTBOUND_MASTER_KEY.into(),
            ..WebhookSettings::default()
        })
        .with_channel_subscriptions_enabled(true);
    let base = serve_state(state).await;
    let col = format!("{base}/v1/workspaces/{}/event-subscriptions", fx.workspace);
    let admin_jwt = login(&http, &base, fx.workspace, &admin_in_email).await;

    // Create one private subscription and one workspace subscription.
    let (st, created_priv) = call(
        &http,
        Method::POST,
        &col,
        &admin_jwt,
        Some(&json!({
            "url": "https://example.com/priv-orig",
            "eventKinds": ["mention"],
            "scope": "channels",
            "channelIds": [priv1]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{created_priv}");
    let priv_sub =
        Uuid::parse_str(created_priv["eventSubscription"]["id"].as_str().unwrap()).unwrap();

    let (st, created_ws) = call(
        &http,
        Method::POST,
        &col,
        &admin_jwt,
        Some(&json!({
            "url": "https://example.com/ws-orig",
            "eventKinds": ["mention"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{created_ws}");
    let ws_sub = Uuid::parse_str(created_ws["eventSubscription"]["id"].as_str().unwrap()).unwrap();

    // Seed one failed outbox delivery for priv_sub so redeliver is also exercised.
    let failed_outbox_id: i64 = sqlx::query_scalar(
        "INSERT INTO outbox (workspace_id,kind,method,payload,partition_key,status,attempts,processed_at,last_error) \
         VALUES ($1,'webhook_delivery','post',$2,$3,'failed',8,now(),'500') RETURNING id",
    )
    .bind(fx.workspace)
    .bind(json!({
        "schema": "momo.webhook_delivery.v1",
        "subscription_id": priv_sub,
        "event": {
            "schema": "momo.event.v0",
            "id": Uuid::new_v4(),
            "kind": "mention",
            "workspace_id": fx.workspace,
            "occurred_at": "2026-12-20T00:00:00Z",
            "data": { "message_id": Uuid::new_v4(), "channel_id": priv1 }
        }
    }))
    .bind(priv_sub)
    .fetch_one(&su)
    .await
    .unwrap();

    let snapshot = |sub: Uuid| {
        let su = su.clone();
        let ws = fx.workspace;
        async move {
            let sub_state: (Option<String>, Option<String>, Option<String>, bool) = sqlx::query_as(
                "SELECT url, secret_ref, previous_secret_ref, enabled \
                       FROM event_subscription WHERE id=$1",
            )
            .bind(sub)
            .fetch_one(&su)
            .await
            .unwrap();
            let audits: i64 =
                sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id=$1")
                    .bind(ws)
                    .fetch_one(&su)
                    .await
                    .unwrap();
            let outbox_cnt: i64 =
                sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id=$1")
                    .bind(ws)
                    .fetch_one(&su)
                    .await
                    .unwrap();
            let notices: i64 =
                sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id=$1")
                    .bind(priv1)
                    .fetch_one(&su)
                    .await
                    .unwrap();
            (sub_state, audits, outbox_cnt, notices)
        }
    };
    let priv_before = snapshot(priv_sub).await;

    // 1. While membership revocation holds L0 exclusively, every write op returns 503 + Retry-After: 1
    //    and leaves subscription, secret, audit, outbox, and notices untouched.
    let mut rev_tx = su.begin().await.unwrap();
    momo_settings::lock_membership_mutation(&mut rev_tx, fx.workspace)
        .await
        .unwrap();

    for (method, path, payload) in [
        (
            Method::POST,
            col.clone(),
            Some(json!({
                "url": "https://example.com/new-during-lock",
                "eventKinds": ["mention"],
                "scope": "channels",
                "channelIds": [priv1]
            })),
        ),
        (
            Method::PUT,
            format!("{col}/{priv_sub}"),
            Some(json!({"url": "https://example.com/mutated-during-lock"})),
        ),
        (
            Method::POST,
            format!("{col}/{priv_sub}/rotate"),
            Some(json!({})),
        ),
        (Method::POST, format!("{col}/{priv_sub}/test"), None),
        (
            Method::POST,
            format!("{col}/{priv_sub}/deliveries/{failed_outbox_id}/redeliver"),
            None,
        ),
        (Method::DELETE, format!("{col}/{priv_sub}"), None),
    ] {
        let mut req = http.request(method.clone(), &path).bearer_auth(&admin_jwt);
        if let Some(body) = payload {
            req = req.json(&body);
        }
        let resp = req.send().await.unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::SERVICE_UNAVAILABLE,
            "{method} {path} must fail closed with 503 while membership lock is held"
        );
        assert_eq!(
            resp.headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok()),
            Some("1")
        );
    }
    assert_eq!(snapshot(priv_sub).await, priv_before);

    // 2. Commit private-channel removal under the held lock -> all private-channel mutations fail 404
    //    with 0 subscription, secret, audit, outbox, or notice changes.
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 AND left_at IS NULL",
    )
    .bind(fx.workspace)
    .bind(priv1)
    .bind(admin_in)
    .execute(&mut *rev_tx)
    .await
    .unwrap();
    rev_tx.commit().await.unwrap();

    for (method, path, payload) in [
        (
            Method::POST,
            col.clone(),
            Some(json!({
                "url": "https://example.com/after-remove",
                "eventKinds": ["mention"],
                "scope": "channels",
                "channelIds": [priv1]
            })),
        ),
        (
            Method::PUT,
            format!("{col}/{priv_sub}"),
            Some(json!({"url": "https://example.com/after-remove"})),
        ),
        (
            Method::POST,
            format!("{col}/{priv_sub}/rotate"),
            Some(json!({})),
        ),
        (Method::POST, format!("{col}/{priv_sub}/test"), None),
        (
            Method::POST,
            format!("{col}/{priv_sub}/deliveries/{failed_outbox_id}/redeliver"),
            None,
        ),
        (Method::DELETE, format!("{col}/{priv_sub}"), None),
    ] {
        let (st, body) = call(&http, method.clone(), &path, &admin_jwt, payload.as_ref()).await;
        assert_eq!(
            st,
            StatusCode::NOT_FOUND,
            "{method} {path} after channel removal: {body}"
        );
    }
    assert_eq!(snapshot(priv_sub).await, priv_before);

    // 3. Commit workspace role demotion under L0 -> all workspace subscription mutations fail 403
    //    with 0 subscription, secret, audit, or outbox changes.
    let ws_before = snapshot(ws_sub).await;
    let mut demote_tx = su.begin().await.unwrap();
    momo_settings::lock_membership_mutation(&mut demote_tx, fx.workspace)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(fx.workspace)
    .bind(admin_in)
    .execute(&mut *demote_tx)
    .await
    .unwrap();
    demote_tx.commit().await.unwrap();

    for (method, path, payload) in [
        (
            Method::POST,
            col.clone(),
            Some(json!({
                "url": "https://example.com/after-demote",
                "eventKinds": ["mention"]
            })),
        ),
        (
            Method::PUT,
            format!("{col}/{ws_sub}"),
            Some(json!({"url": "https://example.com/after-demote"})),
        ),
        (
            Method::POST,
            format!("{col}/{ws_sub}/rotate"),
            Some(json!({})),
        ),
        (Method::POST, format!("{col}/{ws_sub}/test"), None),
        (
            Method::POST,
            format!("{col}/{ws_sub}/deliveries/1/redeliver"),
            None,
        ),
        (Method::DELETE, format!("{col}/{ws_sub}"), None),
    ] {
        let (st, body) = call(&http, method.clone(), &path, &admin_jwt, payload.as_ref()).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{method} {path} after workspace demotion: {body}"
        );
    }
    assert_eq!(snapshot(ws_sub).await, ws_before);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + #7732 migration"]
async fn create_idempotency_retry_and_concurrent_requests_emit_one_sub_notice_and_delivery() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let http = reqwest::Client::new();

    let mut privs = Vec::new();
    for name in ["priv-idem-seq", "priv-idem-conc"] {
        let ch = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO channel (id,workspace_id,kind,name,created_by) VALUES ($1,$2,'private',$3,$4)",
        )
        .bind(ch)
        .bind(fx.workspace)
        .bind(name)
        .bind(fx.owner)
        .execute(&su)
        .await
        .unwrap();
        sqlx::query("INSERT INTO channel_seq (channel_id,workspace_id,last_seq) VALUES ($1,$2,0)")
            .bind(ch)
            .bind(fx.workspace)
            .execute(&su)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO membership (workspace_id,channel_id,member_id,role) VALUES ($1,$2,$3,'member')",
        )
        .bind(fx.workspace)
        .bind(ch)
        .bind(fx.owner)
        .execute(&su)
        .await
        .unwrap();
        privs.push(ch);
    }
    let (priv_seq, priv_conc) = (privs[0], privs[1]);

    let state = AppState::new(app, TEST_JWT_SECRET.into(), DEFAULT_REALTIME_URL)
        .with_webhook(WebhookSettings {
            ingress_master_key: TEST_INGRESS_MASTER_KEY.into(),
            outbound_master_key: TEST_OUTBOUND_MASTER_KEY.into(),
            ..WebhookSettings::default()
        })
        .with_channel_subscriptions_enabled(true);
    let base = serve_state(state).await;
    let col = format!("{base}/v1/workspaces/{}/event-subscriptions", fx.workspace);
    let owner_jwt = login(&http, &base, fx.workspace, &fx.owner_email).await;

    // 1. Invalid / explicit null clientRequestId is refused with 400.
    for bad_body in [
        json!({"url":"https://example.com/bad","eventKinds":["mention"],"clientRequestId":"bad key!"}),
        json!({"url":"https://example.com/bad","eventKinds":["mention"],"clientRequestId":null}),
    ] {
        let (st, body) = call(&http, Method::POST, &col, &owner_jwt, Some(&bad_body)).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
    }

    // 2. Sequential POST retry with same clientRequestId -> 201 + secret once, then 200 without secret,
    //    1 subscription, 1 notice, 1 audit, and 1 webhook_delivery per event.
    let seq_req = json!({
        "url": "https://example.com/idem-seq",
        "eventKinds": ["mention"],
        "scope": "channels",
        "channelIds": [priv_seq],
        "clientRequestId": "req-7732-seq-1"
    });
    let (st1, body1) = call(&http, Method::POST, &col, &owner_jwt, Some(&seq_req)).await;
    assert_eq!(st1, StatusCode::CREATED, "{body1}");
    let seq_sub_id = body1["eventSubscription"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(body1["secret"].as_str().is_some_and(|s| !s.is_empty()));
    assert_eq!(body1["signatureVersion"], "v1");
    assert_eq!(body1["algorithm"], "HMAC-SHA256");

    let (st2, body2) = call(&http, Method::POST, &col, &owner_jwt, Some(&seq_req)).await;
    assert_eq!(st2, StatusCode::OK, "{body2}");
    assert_eq!(body2["eventSubscription"]["id"], seq_sub_id);
    assert!(
        body2.get("secret").is_none(),
        "replay must not re-expose secret: {body2}"
    );
    assert!(body2.get("signatureVersion").is_none(), "{body2}");
    assert!(body2.get("algorithm").is_none(), "{body2}");

    // Reusing the same clientRequestId with different parameters -> 409 conflict, 0 extra rows/notices.
    let (st_conflict, body_conflict) = call(
        &http,
        Method::POST,
        &col,
        &owner_jwt,
        Some(&json!({
            "url": "https://example.com/idem-seq-different",
            "eventKinds": ["mention"],
            "scope": "channels",
            "channelIds": [priv_seq],
            "clientRequestId": "req-7732-seq-1"
        })),
    )
    .await;
    assert_eq!(st_conflict, StatusCode::CONFLICT, "{body_conflict}");
    assert_eq!(
        body_conflict["error"]["code"],
        "event_subscription_client_request_conflict"
    );
    assert!(body_conflict.get("secret").is_none());

    let seq_sub_uuid = Uuid::parse_str(&seq_sub_id).unwrap();
    let seq_sub_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM event_subscription WHERE workspace_id=$1 AND $2 = ANY(channel_ids)",
    )
    .bind(fx.workspace)
    .bind(priv_seq)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(seq_sub_count, 1);
    let seq_notice_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE channel_id=$1 AND props->>'kind'=$2",
    )
    .bind(priv_seq)
    .bind(momo_webhook::EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(seq_notice_count, 1);
    let seq_audit_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action='event_subscription.created' AND target_id=$2",
    )
    .bind(fx.workspace)
    .bind(seq_sub_uuid)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(seq_audit_count, 1);

    // Emit 1 mention in priv_seq -> exactly 1 webhook_delivery outbox row.
    {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
            .bind(fx.workspace)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "SELECT set_config('app.event_subscription_channel_scope_enabled', 'true', true)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        let mut msg = momo_messaging::NewMessage::text(priv_seq, fx.owner, "@agent ping seq");
        msg.props = json!({"mention_member_ids": [fx.agent.to_string()]});
        momo_messaging::send_message_in_tx(&mut tx, fx.workspace, msg)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    let seq_deliveries: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id=$1 AND kind='webhook_delivery' AND payload->'event'->'data'->>'channel_id'=$2",
    )
    .bind(fx.workspace)
    .bind(priv_seq.to_string())
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(seq_deliveries, 1);

    // 3. Concurrent POST requests with the same clientRequestId -> exactly one 201 with secret,
    //    the rest 200 without secret, all same id, 1 sub, 1 notice, 1 audit, 1 delivery per event.
    let conc_req = json!({
        "url": "https://example.com/idem-conc",
        "eventKinds": ["mention"],
        "scope": "channels",
        "channelIds": [priv_conc],
        "clientRequestId": "req-7732-conc-1"
    });
    let (r1, r2, r3) = tokio::join!(
        call(&http, Method::POST, &col, &owner_jwt, Some(&conc_req)),
        call(&http, Method::POST, &col, &owner_jwt, Some(&conc_req)),
        call(&http, Method::POST, &col, &owner_jwt, Some(&conc_req)),
    );
    let results = [r1, r2, r3];
    let created_count = results
        .iter()
        .filter(|(st, _)| *st == StatusCode::CREATED)
        .count();
    let replayed_count = results
        .iter()
        .filter(|(st, _)| *st == StatusCode::OK)
        .count();
    assert_eq!((created_count, replayed_count), (1, 2), "{results:?}");

    let conc_sub_id = results[0].1["eventSubscription"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    for (st, body) in &results {
        assert_eq!(body["eventSubscription"]["id"], conc_sub_id);
        if *st == StatusCode::CREATED {
            assert!(body["secret"].as_str().is_some_and(|s| !s.is_empty()));
            assert_eq!(body["signatureVersion"], "v1");
            assert_eq!(body["algorithm"], "HMAC-SHA256");
        } else {
            assert!(
                body.get("secret").is_none(),
                "concurrent replay must not re-expose secret: {body}"
            );
            assert!(body.get("signatureVersion").is_none());
            assert!(body.get("algorithm").is_none());
        }
    }

    let conc_sub_uuid = Uuid::parse_str(&conc_sub_id).unwrap();
    let conc_sub_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM event_subscription WHERE workspace_id=$1 AND $2 = ANY(channel_ids)",
    )
    .bind(fx.workspace)
    .bind(priv_conc)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(conc_sub_count, 1);
    let conc_notice_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE channel_id=$1 AND props->>'kind'=$2",
    )
    .bind(priv_conc)
    .bind(momo_webhook::EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(conc_notice_count, 1);
    let conc_audit_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action='event_subscription.created' AND target_id=$2",
    )
    .bind(fx.workspace)
    .bind(conc_sub_uuid)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(conc_audit_count, 1);

    {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
            .bind(fx.workspace)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "SELECT set_config('app.event_subscription_channel_scope_enabled', 'true', true)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        let mut msg = momo_messaging::NewMessage::text(priv_conc, fx.owner, "@agent ping conc");
        msg.props = json!({"mention_member_ids": [fx.agent.to_string()]});
        momo_messaging::send_message_in_tx(&mut tx, fx.workspace, msg)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    let conc_deliveries: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id=$1 AND kind='webhook_delivery' AND payload->'event'->'data'->>'channel_id'=$2",
    )
    .bind(fx.workspace)
    .bind(priv_conc.to_string())
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(conc_deliveries, 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + the #7734 migration"]
async fn lifecycle_events_switch_format_and_selection() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let http = reqwest::Client::new();
    let base_off = start_server(app.clone()).await;
    let owner = login(&http, &base_off, fx.workspace, &fx.owner_email).await;
    let url = format!(
        "{base_off}/v1/workspaces/{}/event-subscriptions",
        fx.workspace
    );

    // Default switch OFF refuses both new kinds with 409.
    for kind in ["approval.resolved", "subscription.disabled"] {
        let resp = http
            .post(&url)
            .bearer_auth(&owner)
            .json(&json!({"url": "https://example.com/hook", "eventKinds": [kind]}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(
            body["error"]["code"],
            "event_subscription_lifecycle_events_disabled"
        );
    }

    // Switch ON: oort v1 succeeds; slack & v0 rejected with 400.
    let state_on = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_webhook(WebhookSettings {
        ingress_master_key: TEST_INGRESS_MASTER_KEY.to_string(),
        outbound_master_key: TEST_OUTBOUND_MASTER_KEY.to_string(),
        allow_development_http: true,
        doorbell_enabled: false,
        per_installation_limit: 60,
    })
    .with_lifecycle_events_enabled(true);
    let base_on = serve_state(state_on).await;
    let url_on = format!(
        "{base_on}/v1/workspaces/{}/event-subscriptions",
        fx.workspace
    );

    let created = http
        .post(&url_on)
        .bearer_auth(&owner)
        .json(&json!({
            "url": "https://example.com/lc",
            "eventKinds": ["approval.resolved", "subscription.disabled"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(created.status(), StatusCode::CREATED);

    let slack_resp = http
        .post(&url_on)
        .bearer_auth(&owner)
        .json(&json!({
            "url": "https://hooks.slack.com/services/T11111111/B22222222/sample-ref-2",
            "format": "slack",
            "eventKinds": ["approval.resolved"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(slack_resp.status(), StatusCode::BAD_REQUEST);
    let slack_body: Value = slack_resp.json().await.unwrap();
    assert_eq!(
        slack_body["error"]["code"],
        "event_subscription_lifecycle_events_unsupported"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn orphan_subscription_notices_and_private_zero_admin_auto_pause() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su).await;
    let fx_other = seed(&su).await;
    let http = reqwest::Client::new();

    // Seed three additional humans in fx.workspace: creator_admin, in_ch_admin, out_admin;
    // fx.member becomes channel admin of priv_ch (not a workspace admin).
    let mut extra = Vec::new();
    for (tag, role) in [
        ("creator", "admin"),
        ("inadm", "admin"),
        ("outadm", "admin"),
    ] {
        let id = Uuid::new_v4();
        let email = format!("{tag}-{id}@evtsub-ops.test");
        sqlx::query("INSERT INTO member (id,workspace_id,kind,display_name,handle) VALUES ($1,$2,'human',$3,$3)")
            .bind(id).bind(fx.workspace).bind(format!("{tag}-{}", &id.simple().to_string()[..6])).execute(&su).await.unwrap();
        sqlx::query("INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ($1,$2,$3::membership_role)")
            .bind(fx.workspace).bind(id).bind(role).execute(&su).await.unwrap();
        sqlx::query("INSERT INTO human (member_id,workspace_id,email,email_verified,password_hash) VALUES ($1,$2,$3,true,momo_password_hash($4))")
            .bind(id).bind(fx.workspace).bind(&email).bind(TEST_PASSWORD).execute(&su).await.unwrap();
        extra.push((id, email));
    }
    let ((creator, creator_email), (in_adm, in_adm_email), (out_adm, out_adm_email)) =
        (extra[0].clone(), extra[1].clone(), extra[2].clone());
    let ch_admin: Uuid =
        sqlx::query_scalar("SELECT member_id FROM human WHERE workspace_id=$1 AND email=$2")
            .bind(fx.workspace)
            .bind(&fx.member_email)
            .fetch_one(&su)
            .await
            .unwrap();

    // Channels: pub_ch (public) and priv_ch (private, named "secret-room-7733").
    let pub_ch = Uuid::new_v4();
    let priv_ch = Uuid::new_v4();
    for (id, kind, name) in [
        (pub_ch, "public", "pub-7733"),
        (priv_ch, "private", "secret-room-7733"),
    ] {
        sqlx::query("INSERT INTO channel (id,workspace_id,kind,name,created_by) VALUES ($1,$2,$3::channel_kind,$4,$5)")
            .bind(id).bind(fx.workspace).bind(kind).bind(name).bind(creator).execute(&su).await.unwrap();
        sqlx::query("INSERT INTO channel_seq (channel_id,workspace_id,last_seq) VALUES ($1,$2,0)")
            .bind(id)
            .bind(fx.workspace)
            .execute(&su)
            .await
            .unwrap();
    }
    for (m, role) in [(creator, "member"), (in_adm, "member"), (ch_admin, "admin")] {
        sqlx::query("INSERT INTO membership (workspace_id,channel_id,member_id,role) VALUES ($1,$2,$3,$4::membership_role)")
            .bind(fx.workspace).bind(priv_ch).bind(m).bind(role).execute(&su).await.unwrap();
    }

    let state = AppState::new(app.clone(), TEST_JWT_SECRET.into(), DEFAULT_REALTIME_URL)
        .with_webhook(WebhookSettings {
            ingress_master_key: TEST_INGRESS_MASTER_KEY.into(),
            outbound_master_key: TEST_OUTBOUND_MASTER_KEY.into(),
            ..WebhookSettings::default()
        })
        .with_channel_subscriptions_enabled(true);
    let base = serve_state(state).await;
    let col = format!("{base}/v1/workspaces/{}/event-subscriptions", fx.workspace);
    let inbox_url = format!("{base}/v1/workspaces/{}/inbox", fx.workspace);
    let owner_jwt = login(&http, &base, fx.workspace, &fx.owner_email).await;
    let creator_jwt = login(&http, &base, fx.workspace, &creator_email).await;
    let in_adm_jwt = login(&http, &base, fx.workspace, &in_adm_email).await;
    let out_adm_jwt = login(&http, &base, fx.workspace, &out_adm_email).await;
    let ch_adm_jwt = login(&http, &base, fx.workspace, &fx.member_email).await;
    let other_jwt = login(&http, &base, fx_other.workspace, &fx_other.owner_email).await;

    let notices_of = |body: &Value| -> Vec<Value> {
        body.get("eventSubscriptionNotices")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };

    // Create ws, public-channel (slack), and private-channel subscriptions as creator_admin.
    let (st, ws_res) = call(
        &http,
        Method::POST,
        &col,
        &creator_jwt,
        Some(&json!({"url":"https://example.com/ws-path-7733","eventKinds":["mention"]})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{ws_res}");
    let ws_sub = ws_res["eventSubscription"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let ws_sig = ws_res["secret"].as_str().unwrap().to_string();

    let (st, pub_res) = call(&http, Method::POST, &col, &creator_jwt,
        Some(&json!({"url":"https://hooks.slack.com/services/T11111111/B22222222/tail-7733","format":"slack","eventKinds":["mention"],"scope":"channels","channelIds":[pub_ch]}))).await;
    assert_eq!(st, StatusCode::CREATED, "{pub_res}");
    let pub_sub = pub_res["eventSubscription"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let (st, priv_res) = call(&http, Method::POST, &col, &creator_jwt,
        Some(&json!({"url":"https://example.com/priv-path-7733","eventKinds":["mention"],"scope":"channels","channelIds":[priv_ch]}))).await;
    assert_eq!(st, StatusCode::CREATED, "{priv_res}");
    let priv_sub_str = priv_res["eventSubscription"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let priv_sub = Uuid::parse_str(&priv_sub_str).unwrap();
    let priv_sig = priv_res["secret"].as_str().unwrap().to_string();

    // 1. creator leaves priv_ch while in_adm remains -> ONLY in_adm gets 1 orphaned notice;
    //    outside admins (owner, out_adm) & channel admin (ch_admin) get 0; priv_sub stays enabled.
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!(
            "{base}/v1/workspaces/{}/channels/{priv_ch}/members/me",
            fx.workspace
        ),
        &creator_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let in_notices = notices_of(
        &call(&http, Method::GET, &inbox_url, &in_adm_jwt, None)
            .await
            .1,
    );
    assert_eq!(in_notices.len(), 1, "{in_notices:?}");
    assert_eq!(in_notices[0]["kind"], "orphaned");
    assert_eq!(in_notices[0]["subscriptionId"], priv_sub_str);
    let priv_orphan_notice_id = in_notices[0]["id"].as_str().unwrap().to_string();
    for jwt in [&owner_jwt, &out_adm_jwt, &ch_adm_jwt] {
        assert!(notices_of(&call(&http, Method::GET, &inbox_url, jwt, None).await.1).is_empty());
    }
    let persisted_recipients: Vec<Uuid> = sqlx::query_scalar(
        "SELECT recipient_member_id FROM event_subscription_notice \
          WHERE workspace_id=$1 AND subscription_id=$2 AND kind='orphaned' \
          ORDER BY recipient_member_id",
    )
    .bind(fx.workspace)
    .bind(priv_sub)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        persisted_recipients,
        vec![in_adm],
        "private-channel orphan notice must only be persisted for in-channel admins"
    );
    let priv_enabled: bool =
        sqlx::query_scalar("SELECT enabled FROM event_subscription WHERE id=$1")
            .bind(priv_sub)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(priv_enabled);

    // 2. owner demotes creator -> ws_sub & pub_sub stay enabled and notify each workspace admin once;
    //    subsequent removal of creator does NOT duplicate notices.
    let (st, _) = call(
        &http,
        Method::PATCH,
        &format!(
            "{base}/v1/workspaces/{}/members/{creator}/role",
            fx.workspace
        ),
        &owner_jwt,
        Some(&json!({"role":"member"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    for (jwt, expected_count) in [
        (&owner_jwt, 2usize),
        (&out_adm_jwt, 2),
        (&in_adm_jwt, 3),
        (&ch_adm_jwt, 0),
    ] {
        let list = notices_of(&call(&http, Method::GET, &inbox_url, jwt, None).await.1);
        assert_eq!(list.len(), expected_count, "{list:?}");
    }
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{}/members/{creator}", fx.workspace),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        notices_of(
            &call(&http, Method::GET, &inbox_url, &owner_jwt, None)
                .await
                .1
        )
        .len(),
        2
    );
    for sub in [&ws_sub, &pub_sub] {
        let on: bool = sqlx::query_scalar("SELECT enabled FROM event_subscription WHERE id=$1")
            .bind(Uuid::parse_str(sub).unwrap())
            .fetch_one(&su)
            .await
            .unwrap();
        assert!(on, "public/ws sub must stay enabled on orphan");
    }

    // 3. in_adm leaves priv_ch -> 0 active workspace admins remain (ch_admin does not count) ->
    //    priv_sub immediately pauses with no_channel_admin, 0 new deliveries, channel-free notice.
    let (st, _) = call(
        &http,
        Method::DELETE,
        &format!(
            "{base}/v1/workspaces/{}/channels/{priv_ch}/members/me",
            fx.workspace
        ),
        &in_adm_jwt,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (enabled, reason): (bool, Option<String>) =
        sqlx::query_as("SELECT enabled, disabled_reason FROM event_subscription WHERE id=$1")
            .bind(priv_sub)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(!enabled);
    assert_eq!(
        reason.as_deref(),
        Some(momo_webhook::DISABLED_REASON_NO_CHANNEL_ADMIN)
    );

    // New mention in priv_ch produces 0 new outbox rows for paused priv_sub.
    {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
            .bind(fx.workspace)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "SELECT set_config('app.event_subscription_channel_scope_enabled', 'true', true)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        let mut msg = momo_messaging::NewMessage::text(priv_ch, ch_admin, "msg-body-7733");
        msg.props = json!({"mention_member_ids": [fx.agent.to_string()]});
        momo_messaging::send_message_in_tx(&mut tx, fx.workspace, msg)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    assert!(outbox_for(&su, priv_sub).await.is_empty());

    // Leaving priv_ch immediately hides the prior private-channel orphaned notice from in_adm
    // on both GET /inbox and PUT /inbox/{id}/read (read-time membership re-check).
    let (st_in_inbox, in_inbox_after_leave) =
        call(&http, Method::GET, &inbox_url, &in_adm_jwt, None).await;
    assert_eq!(st_in_inbox, StatusCode::OK, "{in_inbox_after_leave}");
    let in_notices_after_leave = notices_of(&in_inbox_after_leave);
    assert_eq!(
        in_notices_after_leave.len(),
        3,
        "in_adm should see ws_sub + pub_sub orphaned + auto_paused notices only: {in_notices_after_leave:?}"
    );
    assert!(
        !in_notices_after_leave.iter().any(|n| {
            n["id"] == priv_orphan_notice_id || n.get("subscriptionId") == Some(&json!(priv_sub_str))
        }),
        "leaving priv_ch must immediately hide the private-channel orphaned notice: {in_notices_after_leave:?}"
    );
    assert_eq!(in_inbox_after_leave["unreadCount"], 3);
    let (st_hidden_read, _) = call(
        &http,
        Method::PUT,
        &format!("{inbox_url}/{priv_orphan_notice_id}/read"),
        &in_adm_jwt,
        None,
    )
    .await;
    assert_eq!(
        st_hidden_read,
        StatusCode::NOT_FOUND,
        "hidden private-channel notice must not be markable as read after leaving priv_ch"
    );

    // Workspace admins get 1 auto_paused_no_channel_admin notice with 0 channel name/id/url/secret/body.
    let (st_owner_inbox, owner_inbox) =
        call(&http, Method::GET, &inbox_url, &owner_jwt, None).await;
    assert_eq!(st_owner_inbox, StatusCode::OK, "{owner_inbox}");
    let owner_notices = notices_of(&owner_inbox);
    assert_eq!(owner_notices.len(), 3, "{owner_notices:?}");
    assert_eq!(owner_inbox["unreadCount"], 3);
    let paused_notice = owner_notices
        .iter()
        .find(|n| n["kind"] == "auto_paused_no_channel_admin")
        .expect("paused notice");
    assert!(paused_notice.get("subscriptionId").is_none());
    let paused_notice_id = paused_notice["id"].as_str().unwrap().to_string();

    // Mark one notice read via PUT /inbox/{id}/read and remaining notices via POST /inbox/read-all.
    let (st_read_one, read_one_body) = call(
        &http,
        Method::PUT,
        &format!("{inbox_url}/{paused_notice_id}/read"),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(st_read_one, StatusCode::OK, "{read_one_body}");
    assert_eq!(read_one_body["id"], paused_notice_id);
    assert!(read_one_body["readAt"].is_string(), "{read_one_body}");
    assert_eq!(read_one_body["unreadCount"], 2);
    let (st_owner_after_one, owner_inbox_after_one) =
        call(&http, Method::GET, &inbox_url, &owner_jwt, None).await;
    assert_eq!(
        st_owner_after_one,
        StatusCode::OK,
        "{owner_inbox_after_one}"
    );
    assert_eq!(owner_inbox_after_one["unreadCount"], 2);
    let paused_after_one = notices_of(&owner_inbox_after_one)
        .into_iter()
        .find(|n| n["id"] == paused_notice_id)
        .expect("paused notice after read");
    assert!(paused_after_one["readAt"].is_string(), "{paused_after_one}");
    let (st_read_all, read_all_body) = call(
        &http,
        Method::POST,
        &format!("{inbox_url}/read-all"),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(st_read_all, StatusCode::OK, "{read_all_body}");
    assert_eq!(read_all_body["marked"], 2);
    assert_eq!(read_all_body["unreadCount"], 0);

    let mut audit_blob = String::new();
    for (action, expected_rows) in [
        ("event_subscription.orphaned", 3usize),
        ("event_subscription.auto_disabled", 1usize),
    ] {
        let rows = audits(&su, fx.workspace, action).await;
        assert!(
            !rows.is_empty(),
            "expected at least one audit row for {action}"
        );
        assert_eq!(
            rows.len(),
            expected_rows,
            "unexpected audit row count for {action}: {rows:?}"
        );
        for detail in rows {
            audit_blob.push_str(&detail.to_string());
        }
    }
    let notice_blob = serde_json::to_string(&owner_notices).unwrap();
    for forbidden in [
        "secret-room-7733",
        &priv_ch.to_string(),
        "ws-path-7733",
        "priv-path-7733",
        "tail-7733",
        &ws_sig,
        &priv_sig,
        "msg-body-7733",
    ] {
        assert!(
            !notice_blob.contains(forbidden),
            "notice leaked {forbidden}: {notice_blob}"
        );
        assert!(
            !audit_blob.contains(forbidden),
            "audit leaked {forbidden}: {audit_blob}"
        );
    }

    // 4. Adding out_adm to priv_ch does NOT auto-resume priv_sub; out_adm must re-enable manually.
    let (st, add_body) = call(
        &http,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{priv_ch}/members",
            fx.workspace
        ),
        &owner_jwt,
        Some(&json!({"memberId": out_adm})),
    )
    .await;
    assert!(st.is_success(), "add out_adm to priv_ch: {st} {add_body}");
    let out_adm_notices = notices_of(
        &call(&http, Method::GET, &inbox_url, &out_adm_jwt, None)
            .await
            .1,
    );
    assert!(
        !out_adm_notices
            .iter()
            .any(|n| n["kind"] == "orphaned" && n["subscriptionId"] == priv_sub_str),
        "outside admin must not inherit a prior private-channel orphan notice on join: {out_adm_notices:?}"
    );
    let still_off: bool = sqlx::query_scalar("SELECT enabled FROM event_subscription WHERE id=$1")
        .bind(priv_sub)
        .fetch_one(&su)
        .await
        .unwrap();
    assert!(!still_off, "paused subscription must not auto-resume");
    let (st, resumed) = call(
        &http,
        Method::PUT,
        &format!("{col}/{priv_sub}"),
        &out_adm_jwt,
        Some(&json!({"enabled": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{resumed}");
    assert_eq!(resumed["eventSubscription"]["enabled"], true);
    assert!(resumed["eventSubscription"]["disabledReason"].is_null());
    {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1::text, true)")
            .bind(fx.workspace)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "SELECT set_config('app.event_subscription_channel_scope_enabled', 'true', true)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        let mut msg = momo_messaging::NewMessage::text(priv_ch, ch_admin, "resumed-mention-7733");
        msg.props = json!({"mention_member_ids": [fx.agent.to_string()]});
        momo_messaging::send_message_in_tx(&mut tx, fx.workspace, msg)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    assert_eq!(
        outbox_for(&su, priv_sub).await.len(),
        1,
        "manually re-enabled subscription must resume queueing new mentions"
    );

    // 5. Cross-workspace session reads 0 notices & 0 subscriptions (HTTP + RLS).
    let (st_x_inbox, _) = call(&http, Method::GET, &inbox_url, &other_jwt, None).await;
    assert_eq!(st_x_inbox, StatusCode::FORBIDDEN);
    let (st_x_sub, _) = call(&http, Method::GET, &col, &other_jwt, None).await;
    assert_eq!(st_x_sub, StatusCode::FORBIDDEN);
    let (other_notices, other_subs): (i64, i64) =
        momo_db::with_tenant_tx(&app, fx_other.workspace, |conn| {
            Box::pin(async move {
                let n: i64 = sqlx::query_scalar("SELECT count(*) FROM event_subscription_notice")
                    .fetch_one(&mut *conn)
                    .await?;
                let s: i64 = sqlx::query_scalar("SELECT count(*) FROM event_subscription")
                    .fetch_one(&mut *conn)
                    .await?;
                Ok((n, s))
            })
        })
        .await
        .unwrap();
    assert_eq!((other_notices, other_subs), (0, 0));
}

/// #7839 (ADR-0231 D5·D6 · ADR-0233 D4): confidential channels refused on subscription create/update
/// with 0 partial writes, 0 notices, 0 leakage, lock-ordered race refusal, and create idempotency.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pg18 superuser DB + bootstrap_roles.sql + #7839"]
async fn confidential_channels_blocked_on_subscription_create_and_update() {
    ensure_schema_and_roles();
    let (su, app) = (superuser_pool().await, momo_app_pool().await);
    let (fx, fx_other) = (seed(&su).await, seed(&su).await);
    let (ws, ows) = (fx.workspace, fx_other.workspace);
    let http = reqwest::Client::new();
    let [admin_in, admin_out, guest] = [(); 3].map(|_| Uuid::new_v4());
    let em = |id: Uuid| format!("{id}@conf7839.test");
    let [pub1, pub2, priv1, priv_id, conf_pub, conf_priv, arch_pub, arch_priv, race_priv, race_pub] =
        [(); 10].map(|_| Uuid::new_v4());
    let names = [
        "conf-pub-7839",
        "conf-priv-7839",
        "arch-pub-7839",
        "arch-priv-7839",
        "conf-race-7839",
        "conf-upd-7839",
    ];
    let ddl = format!(
        "INSERT INTO member (id,workspace_id,kind,status,display_name,handle) VALUES \
           ('{admin_in}','{ws}','human','active','ai-7839','ai-7839'),('{admin_out}','{ws}','human','active','ao-7839','ao-7839'),('{guest}','{ws}','human','active','gs-7839','gs-7839');
         INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ('{ws}','{admin_in}','admin'),('{ws}','{admin_out}','admin'),('{ws}','{guest}','guest');
         INSERT INTO human (member_id,workspace_id,email,email_verified,password_hash) VALUES \
           ('{admin_in}','{ws}','{}',true,momo_password_hash('{TEST_PASSWORD}')),('{admin_out}','{ws}','{}',true,momo_password_hash('{TEST_PASSWORD}')),('{guest}','{ws}','{}',true,momo_password_hash('{TEST_PASSWORD}'));
         INSERT INTO channel (id,workspace_id,kind,name,archived_at,created_by) \
           SELECT v.id,'{ws}',v.k::channel_kind,v.n,v.a,'{}'::uuid FROM (VALUES \
             ('{pub1}'::uuid,'public','pub1-7839',NULL::timestamptz),('{pub2}','public','pub2-7839',NULL),\
             ('{priv1}','private','priv1-7839',NULL),('{priv_id}','private','priv-id-7839',NULL),\
             ('{conf_pub}','public','{}',NULL),('{conf_priv}','private','{}',NULL),\
             ('{arch_pub}','public','{}',now()),('{arch_priv}','private','{}',now()),\
             ('{race_priv}','private','{}',NULL),('{race_pub}','public','{}',NULL)) v(id,k,n,a);
         INSERT INTO channel_seq (channel_id,workspace_id,last_seq) SELECT id,'{ws}',0 FROM channel WHERE workspace_id='{ws}';
         INSERT INTO membership (workspace_id,channel_id,member_id,role) VALUES \
           ('{ws}','{priv1}','{admin_in}','member'),('{ws}','{priv_id}','{admin_in}','member'),('{ws}','{conf_pub}','{admin_in}','member'),\
           ('{ws}','{conf_priv}','{admin_in}','member'),('{ws}','{race_priv}','{admin_in}','member'),('{ws}','{conf_pub}','{guest}','guest'),('{ws}','{conf_priv}','{guest}','guest');
         INSERT INTO channel_file_policy (workspace_id,channel_id,export_scope,content_read_ceiling,is_confidential,organize_mode) VALUES \
           ('{ws}','{conf_pub}','channel_only','none',true,'on_ask'),('{ws}','{conf_priv}','channel_only','none',true,'on_ask'),\
           ('{ws}','{race_pub}','workspace','granted_collections',false,'suggest_confirm');",
        em(admin_in), em(admin_out), em(guest), fx.owner,
        names[0], names[1], names[2], names[3], names[4], names[5],
    );
    sqlx::raw_sql(&ddl).execute(&su).await.unwrap();

    let base = serve_state(
        AppState::new(app.clone(), TEST_JWT_SECRET.into(), DEFAULT_REALTIME_URL)
            .with_webhook(WebhookSettings {
                ingress_master_key: TEST_INGRESS_MASTER_KEY.into(),
                outbound_master_key: TEST_OUTBOUND_MASTER_KEY.into(),
                ..WebhookSettings::default()
            })
            .with_channel_subscriptions_enabled(true),
    )
    .await;
    let (col, ocol) = (
        format!("{base}/v1/workspaces/{ws}/event-subscriptions"),
        format!("{base}/v1/workspaces/{ows}/event-subscriptions"),
    );
    let (ij, oj, gj, xj) = (
        login(&http, &base, ws, &em(admin_in)).await,
        login(&http, &base, ws, &em(admin_out)).await,
        login(&http, &base, ws, &em(guest)).await,
        login(&http, &base, ows, &fx_other.owner_email).await,
    );
    let post = |u: &str, j: &str, ids: &[Uuid], rk: Option<&str>| {
        let (h, u, j) = (http.clone(), u.to_string(), j.to_string());
        let mut b = json!({"url":"https://example.com/e","eventKinds":["mention"],"scope":"channels","channelIds":ids});
        if let Some(k) = rk {
            b["clientRequestId"] = json!(k);
        }
        async move { call(&h, Method::POST, &u, &j, Some(&b)).await }
    };
    let put = |u: &str, j: &str, ids: &[Uuid]| {
        let (h, u, j) = (http.clone(), u.to_string(), j.to_string());
        let b = json!({"channelIds": ids});
        async move { call(&h, Method::PUT, &u, &j, Some(&b)).await }
    };
    let inel = |(s, b): (StatusCode, Value), r: &mut Vec<String>| {
        assert_eq!(s, StatusCode::BAD_REQUEST, "{b}");
        assert_eq!(b["error"]["code"], "event_subscription_ineligible_channel");
        r.push(b.to_string());
    };
    let mut refusals = Vec::new();

    // 1. Positive controls: regular public multi-channel & single member private channel succeed.
    let (s, r) = post(&col, &ij, &[pub1, pub2], None).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    let pub_sub = Uuid::parse_str(r["eventSubscription"]["id"].as_str().unwrap()).unwrap();
    let (s, r) = post(&col, &ij, &[priv1], None).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    let snap = || {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, Value>(
                "SELECT jsonb_build_object('s',row_to_json(e),'n',(SELECT count(*) FROM event_subscription WHERE workspace_id=$1),\
                  'a',(SELECT count(*) FROM audit_log WHERE workspace_id=$1),'m',(SELECT count(*) FROM message WHERE workspace_id=$1)) \
                 FROM event_subscription e WHERE e.id=$2",
            ).bind(ws).bind(pub_sub).fetch_one(&su).await.unwrap()
        }
    };
    let before = snap().await;
    assert_eq!(before["m"], 1, "expected 1 attach notice in priv1");
    let pub_url = format!("{col}/{pub_sub}");

    // 2. Negative controls: in-channel admin refused on confidential (single/mixed) & archived (POST/PUT).
    for ids in [
        &[conf_pub][..],
        &[conf_priv],
        &[pub1, conf_pub],
        &[pub1, conf_priv],
        &[arch_pub],
    ] {
        inel(post(&col, &ij, ids, None).await, &mut refusals);
        inel(put(&pub_url, &ij, ids).await, &mut refusals);
    }
    assert_eq!(snap().await, before);

    // 3. Non-leakage: outside admin, guest, and foreign workspace get identical 404/403 with 0 names.
    let (ms, mb) = post(&col, &oj, &[Uuid::new_v4()], None).await;
    assert_eq!(ms, StatusCode::NOT_FOUND, "{mb}");
    for probe in [&[conf_priv][..], &[pub1, conf_priv], &[arch_priv]] {
        let (ps, pb) = post(&col, &oj, probe, None).await;
        let (us, ub) = put(&pub_url, &oj, probe).await;
        assert_eq!((ps, &pb, us, &ub), (ms, &mb, ms, &mb));
        refusals.extend([pb.to_string(), ub.to_string()]);
    }
    for ch in [conf_pub, conf_priv] {
        let (gs, gb) = post(&col, &gj, &[ch], None).await;
        let (os, ob) = post(&ocol, &xj, &[ch], None).await;
        assert_eq!((gs, os, &ob), (StatusCode::FORBIDDEN, ms, &mb));
        refusals.extend([gb.to_string(), ob.to_string()]);
    }
    let (xs, xb) = post(&col, &xj, &[conf_pub], None).await;
    assert_eq!(xs, StatusCode::FORBIDDEN, "{xb}");
    refusals.push(xb.to_string());
    let rls_cnt: i64 = momo_db::with_tenant_tx(&app, ows, move |c| {
        Box::pin(async move {
            Ok(sqlx::query_scalar::<_, i64>(
                "SELECT (SELECT count(*) FROM channel_file_policy WHERE channel_id=$1)+(SELECT count(*) FROM event_subscription WHERE $2=ANY(channel_ids))",
            ).bind(conf_pub).bind(pub1).fetch_one(&mut *c).await?)
        })
    }).await.unwrap();
    assert_eq!(rls_cnt, 0);

    // 4. Isolated PG races: confidential transition committed first blocks in-flight POST & PUT.
    let mut conf_tx = su.begin().await.unwrap();
    sqlx::raw_sql(&format!(
        "SELECT 1 FROM channel WHERE workspace_id='{ws}' AND id='{race_priv}' FOR UPDATE; \
         INSERT INTO channel_file_policy (workspace_id,channel_id,export_scope,content_read_ceiling,is_confidential,organize_mode) \
         VALUES ('{ws}','{race_priv}','channel_only','none',true,'on_ask');"
    )).execute(&mut *conf_tx).await.unwrap();
    let race_post = tokio::spawn(post(&col, &ij, &[race_priv], None));
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    conf_tx.commit().await.unwrap();
    inel(race_post.await.unwrap(), &mut refusals);

    let mut upd_tx = su.begin().await.unwrap();
    sqlx::raw_sql(&format!(
        "UPDATE channel_file_policy SET export_scope='channel_only',content_read_ceiling='none',is_confidential=true,organize_mode='on_ask' \
         WHERE workspace_id='{ws}' AND channel_id='{race_pub}';"
    )).execute(&mut *upd_tx).await.unwrap();
    let race_put = tokio::spawn(put(&pub_url, &ij, &[race_pub]));
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    upd_tx.commit().await.unwrap();
    inel(race_put.await.unwrap(), &mut refusals);
    assert_eq!(snap().await, before);

    // 5. Create idempotency: duplicate eligible POST -> max 1 row & 1 notice; confidential -> 0 rows.
    let (is1, ib1) = post(&col, &ij, &[priv_id], Some("idem-7839-ok")).await;
    let (is2, ib2) = post(&col, &ij, &[priv_id], Some("idem-7839-ok")).await;
    assert_eq!((is1, is2), (StatusCode::CREATED, StatusCode::OK));
    assert_eq!(
        ib1["eventSubscription"]["id"],
        ib2["eventSubscription"]["id"]
    );
    for _ in 0..2 {
        let r = post(&col, &ij, &[conf_pub], Some("idem-7839-conf")).await;
        inel(r, &mut refusals);
    }
    let id_cnts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM event_subscription WHERE workspace_id=$1 AND $2=ANY(channel_ids)),\
                (SELECT count(*) FROM message WHERE channel_id=$2),\
                (SELECT count(*) FROM event_subscription WHERE workspace_id=$1 AND $3=ANY(channel_ids))",
    ).bind(ws).bind(priv_id).bind(conf_pub).fetch_one(&su).await.unwrap();
    assert_eq!(id_cnts, (1, 1, 0));

    // 6. Admin revocation committed first blocks subsequent POST & PUT with original untouched.
    let mut dem_tx = su.begin().await.unwrap();
    momo_settings::lock_membership_mutation(&mut dem_tx, ws)
        .await
        .unwrap();
    sqlx::raw_sql(&format!("UPDATE workspace_membership SET role='member' WHERE workspace_id='{ws}' AND member_id='{admin_in}';"))
        .execute(&mut *dem_tx).await.unwrap();
    dem_tx.commit().await.unwrap();
    let (ds1, db1) = post(&col, &ij, &[pub1], None).await;
    let (ds2, db2) = put(&pub_url, &ij, &[pub2]).await;
    assert_eq!((ds1, ds2), (StatusCode::FORBIDDEN, StatusCode::FORBIDDEN));
    assert_eq!(snap().await["s"], before["s"]);
    refusals.extend([db1.to_string(), db2.to_string()]);

    let audit_hay: String = sqlx::query_scalar("SELECT COALESCE(string_agg(detail::text,' '),'') FROM audit_log WHERE workspace_id IN ($1,$2)")
        .bind(ws).bind(ows).fetch_one(&su).await.unwrap();
    let hay = format!("{}\n{audit_hay}", refusals.join("\n"));
    for name in names {
        assert!(!hay.contains(name), "leaked channel name {name}");
    }
}
