//! #6714 — Isolated PostgreSQL conformance tests for Slack/Discord outbound
//! event subscription management: format validation, official host/path
//! enforcement, AEAD URL sealing at rest, zero marker leakage across API/DB/
//! audit, tenant RLS isolation, and legacy `oort` compatibility.
//!
//! Run against an isolated Postgres 18 after placing the #6714 migration:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:15714/momo_test \
//!   cargo test -p momo-server --test event_subscription_formats_pg -- --ignored --test-threads=1 --nocapture
//! ```

mod common;

use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::sqlx::Row;
use momo_db::PgPool;
use momo_server::config::WebhookSettings;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use momo_webhook::{open_subscription_url, SubscriptionFormat};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_OUTBOUND_MASTER_KEY: &str = "formats-pg-outbound-master-key-6714";
const TEST_INGRESS_MASTER_KEY: &str = "formats-pg-ingress-master-key-6714";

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
    owner_email: String,
    member_email: String,
}

async fn seed(su: &PgPool, hint: &str) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");

    let mut emails = Vec::new();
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
        let email = format!("{id}@formats.test");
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
        emails.push(email);
    }

    Fixture {
        workspace,
        owner_email: emails.remove(0),
        member_email: emails.remove(0),
    }
}

/// AC-2: Slack and Discord subscriptions refuse foreign hosts, legacy
/// `discordapp.com`, GovSlack, wrong path shapes, HTTP, and private IPs with
/// coded 400 errors and write zero rows. Plain members receive 403.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn host_path_and_ssrf_mismatches_are_rejected_with_coded_400_and_zero_rows() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "fmt-reject").await;
    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let owner_token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let member_token = login(&http, &base, fixture.workspace, &fixture.member_email).await;
    let collection = format!(
        "{base}/v1/workspaces/{}/event-subscriptions",
        fixture.workspace
    );

    // Non-admin cannot create Slack/Discord subscriptions.
    let forbidden = http
        .post(&collection)
        .bearer_auth(&member_token)
        .json(&json!({
            "format": "slack",
            "url": "https://hooks.slack.com/services/T11111111/B22222222/MemberForbidden1234",
            "eventKinds": ["mention"]
        }))
        .send()
        .await
        .expect("member post");
    assert_eq!(forbidden.status(), 403);

    // Host, path, scheme, SSRF, and format rejections.
    let cases = [
        (
            "slack",
            "https://example.com/services/T11111111/B22222222/ForeignHost1234",
            "invalid_slack_webhook_url",
        ),
        (
            "slack",
            "https://hooks.slack-gov.com/services/T11111111/B22222222/GovSlack1234",
            "invalid_slack_webhook_url",
        ),
        (
            "slack",
            "https://discord.com/api/webhooks/123456789012345678/WrongFormat1234",
            "invalid_slack_webhook_url",
        ),
        (
            "slack",
            "http://hooks.slack.com/services/T11111111/B22222222/InsecureHttp1234",
            "webhook_url_insecure_http",
        ),
        (
            "slack",
            "https://127.0.0.1/services/T11111111/B22222222/LoopbackIp1234",
            "webhook_url_private_address",
        ),
        (
            "discord",
            "https://discordapp.com/api/webhooks/123456789012345678/LegacyHost1234",
            "invalid_discord_webhook_url",
        ),
        (
            "discord",
            "https://ptb.discord.com/api/webhooks/123456789012345678/PtbHost1234",
            "invalid_discord_webhook_url",
        ),
        (
            "discord",
            "https://example.com/api/webhooks/123456789012345678/ForeignHost1234",
            "invalid_discord_webhook_url",
        ),
        (
            "discord",
            "https://discord.com/api/webhooks/123456789012345678/SlackCompat1234/slack",
            "invalid_discord_webhook_url",
        ),
        (
            "teams",
            "https://hooks.slack.com/services/T11111111/B22222222/BadFormat1234",
            "invalid_subscription_format",
        ),
    ];

    for (format, url, expected_code) in cases {
        let resp = http
            .post(&collection)
            .bearer_auth(&owner_token)
            .json(&json!({
                "format": format,
                "url": url,
                "eventKinds": ["mention"]
            }))
            .send()
            .await
            .expect("post rejected");
        assert_eq!(resp.status(), 400, "case ({format}, {url}) must return 400");
        let body: Value = resp.json().await.expect("error json");
        assert_eq!(
            body["error"]["code"], expected_code,
            "case ({format}, {url}) body: {body}"
        );
    }

    let count: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM event_subscription WHERE workspace_id = $1",
    )
    .bind(fixture.workspace)
    .fetch_one(&su)
    .await
    .expect("count rows");
    assert_eq!(count, 0, "rejected requests must leave zero rows");
}

/// AC-1 · AC-2 · AC-3: Slack and Discord URLs are AEAD-sealed in Postgres,
/// never returned in plaintext on create/list/update/delete or audit_log,
/// honor host validation on update too, and stay isolated by RLS.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn slack_and_discord_seal_urls_at_rest_and_never_leak_markers_across_api_db_or_audit() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let owner = seed(&su, "fmt-seal").await;
    let stranger = seed(&su, "fmt-stranger").await;
    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, owner.workspace, &owner.owner_email).await;
    let collection = format!(
        "{base}/v1/workspaces/{}/event-subscriptions",
        owner.workspace
    );

    let slack_marker = "SLK_PG_SECRET_MARKER_1234";
    let slack_rotated_marker = "SLK_PG_ROTATED_MARKER_9999";
    let discord_marker = "DSC_PG_SECRET_MARKER_5678";
    let slack_url = format!("https://hooks.slack.com/services/T77777777/B66666666/{slack_marker}");
    let slack_rotated_url =
        format!("https://hooks.slack.com/services/T77777777/B66666666/{slack_rotated_marker}");
    let discord_url =
        format!("https://discord.com/api/webhooks/123456789012345678/{discord_marker}");

    // -- 1. Create Slack subscription ---------------------------------------
    let slack_resp = http
        .post(&collection)
        .bearer_auth(&token)
        .json(&json!({
            "format": "slack",
            "url": slack_url,
            "eventKinds": ["mention", "approval_request"]
        }))
        .send()
        .await
        .expect("create slack");
    assert_eq!(slack_resp.status(), 201);
    assert_eq!(
        slack_resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let slack_created: Value = slack_resp.json().await.expect("slack json");
    let slack_id: Uuid = slack_created["eventSubscription"]["id"]
        .as_str()
        .expect("id")
        .parse()
        .expect("uuid");
    assert_eq!(slack_created["eventSubscription"]["format"], "slack");
    assert_eq!(
        slack_created["eventSubscription"]["url"],
        "hooks.slack.com/••••1234"
    );
    assert_eq!(
        slack_created["eventSubscription"]["urlMasked"],
        "hooks.slack.com/••••1234"
    );
    assert!(slack_created.get("secret").is_none());
    assert!(slack_created.get("signatureVersion").is_none());
    assert!(slack_created.get("algorithm").is_none());

    // -- 2. Create Discord subscription -------------------------------------
    let discord_resp = http
        .post(&collection)
        .bearer_auth(&token)
        .json(&json!({
            "format": "discord",
            "url": discord_url,
            "eventKinds": ["work.status_changed"]
        }))
        .send()
        .await
        .expect("create discord");
    assert_eq!(discord_resp.status(), 201);
    let discord_created: Value = discord_resp.json().await.expect("discord json");
    let discord_id: Uuid = discord_created["eventSubscription"]["id"]
        .as_str()
        .expect("id")
        .parse()
        .expect("uuid");
    assert_eq!(discord_created["eventSubscription"]["format"], "discord");
    assert_eq!(
        discord_created["eventSubscription"]["url"],
        "discord.com/••••5678"
    );
    assert_eq!(
        discord_created["eventSubscription"]["urlMasked"],
        "discord.com/••••5678"
    );
    assert!(discord_created.get("secret").is_none());

    // -- 3. Verify DB stores sealed bytes only (url IS NULL, secret_ref IS NULL)
    let db_slack = sqlx::query(
        "SELECT format, url, url_sealed, url_masked, secret_ref \
           FROM event_subscription WHERE id = $1",
    )
    .bind(slack_id)
    .fetch_one(&su)
    .await
    .expect("read slack row");
    assert_eq!(db_slack.get::<String, _>("format"), "slack");
    assert_eq!(db_slack.get::<Option<String>, _>("url"), None);
    assert_eq!(db_slack.get::<Option<String>, _>("secret_ref"), None);
    assert_eq!(
        db_slack.get::<Option<String>, _>("url_masked").as_deref(),
        Some("hooks.slack.com/••••1234")
    );
    let sealed_bytes: Vec<u8> = db_slack
        .get::<Option<Vec<u8>>, _>("url_sealed")
        .expect("url_sealed");
    assert_eq!(
        open_subscription_url(
            &sealed_bytes,
            TEST_OUTBOUND_MASTER_KEY,
            owner.workspace,
            SubscriptionFormat::Slack,
        )
        .expect("open"),
        slack_url
    );
    assert!(
        open_subscription_url(
            &sealed_bytes,
            TEST_OUTBOUND_MASTER_KEY,
            stranger.workspace,
            SubscriptionFormat::Slack,
        )
        .is_err(),
        "AAD must prevent cross-workspace decryption"
    );

    // -- 4. Update Slack URL: foreign host rejected, valid Slack URL re-sealed
    let bad_update = http
        .put(format!("{collection}/{slack_id}"))
        .bearer_auth(&token)
        .json(&json!({ "url": "https://example.com/hijack" }))
        .send()
        .await
        .expect("bad update");
    assert_eq!(bad_update.status(), 400);
    let bad_update_body: Value = bad_update.json().await.expect("bad update json");
    assert_eq!(
        bad_update_body["error"]["code"],
        "invalid_slack_webhook_url"
    );

    let good_update: Value = http
        .put(format!("{collection}/{slack_id}"))
        .bearer_auth(&token)
        .json(&json!({ "url": slack_rotated_url, "enabled": false }))
        .send()
        .await
        .expect("good update")
        .json()
        .await
        .expect("good update json");
    assert_eq!(
        good_update["eventSubscription"]["url"],
        "hooks.slack.com/••••9999"
    );
    assert_eq!(good_update["eventSubscription"]["enabled"], false);

    // -- 5. List + Delete responses -----------------------------------------
    let listed: Value = http
        .get(&collection)
        .bearer_auth(&token)
        .send()
        .await
        .expect("list")
        .json()
        .await
        .expect("list json");

    // -- 6. Marker zero-leak sweep across ALL responses, DB rows, and audit --
    let audit_dump: Vec<String> =
        sqlx::query_scalar("SELECT detail::text FROM audit_log WHERE workspace_id = $1")
            .bind(owner.workspace)
            .fetch_all(&su)
            .await
            .expect("read audits");
    let sub_dump: Vec<String> = sqlx::query_scalar(
        "SELECT COALESCE(url, '') || '|' || COALESCE(url_masked, '') || '|' || \
                COALESCE(secret_ref, '') || '|' || COALESCE(encode(url_sealed, 'escape'), '') \
           FROM event_subscription WHERE workspace_id = $1",
    )
    .bind(owner.workspace)
    .fetch_all(&su)
    .await
    .expect("read subs");

    let combined = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        slack_created,
        discord_created,
        good_update,
        listed,
        audit_dump.join("\n"),
        sub_dump.join("\n")
    );
    for forbidden in [
        "SLK_PG_SECRET_MARKER",
        "SLK_PG_ROTATED_MARKER",
        "T77777777",
        "B66666666",
        "DSC_PG_SECRET_MARKER",
        "123456789012345678",
    ] {
        assert!(
            !combined.contains(forbidden),
            "plaintext secret marker `{forbidden}` leaked into response/DB/audit"
        );
    }

    // -- 7. RLS isolation: foreign workspace sees 0, owner sees 2 -----------
    let app_pool = momo_app_pool().await;
    let foreign_count: usize =
        momo_db::with_tenant_tx(&app_pool, stranger.workspace, move |conn| {
            Box::pin(async move {
                Ok(momo_webhook::list_subscriptions(conn, stranger.workspace)
                    .await?
                    .len())
            })
        })
        .await
        .expect("foreign list");
    assert_eq!(foreign_count, 0);

    let owner_count: usize = momo_db::with_tenant_tx(&app_pool, owner.workspace, move |conn| {
        Box::pin(async move {
            Ok(momo_webhook::list_subscriptions(conn, owner.workspace)
                .await?
                .len())
        })
    })
    .await
    .expect("owner list");
    assert_eq!(owner_count, 2);

    // Delete discord subscription and verify marker-free snapshot.
    let deleted: Value = http
        .delete(format!("{collection}/{discord_id}"))
        .bearer_auth(&token)
        .send()
        .await
        .expect("delete")
        .json()
        .await
        .expect("delete json");
    assert_eq!(deleted["eventSubscription"]["url"], "discord.com/••••5678");
    assert!(!deleted.to_string().contains("DSC_PG_SECRET_MARKER"));
}

/// AC-1: Creating a subscription without `format` defaults to `oort` and keeps
/// plaintext URL + HMAC signing secret behavior byte-for-byte compatible.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn omitted_format_defaults_to_oort_with_legacy_plaintext_url_and_signing_secret() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "fmt-legacy").await;
    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let collection = format!(
        "{base}/v1/workspaces/{}/event-subscriptions",
        fixture.workspace
    );

    let resp = http
        .post(&collection)
        .bearer_auth(&token)
        .json(&json!({
            "url": "https://example.com/legacy-oort-hook",
            "eventKinds": ["mention"]
        }))
        .send()
        .await
        .expect("create oort");
    assert_eq!(resp.status(), 201);
    let created: Value = resp.json().await.expect("oort json");
    assert_eq!(created["eventSubscription"]["format"], "oort");
    assert_eq!(
        created["eventSubscription"]["url"],
        "https://example.com/legacy-oort-hook"
    );
    assert!(created["eventSubscription"].get("urlMasked").is_none());
    assert!(created["secret"]
        .as_str()
        .expect("oort secret")
        .starts_with("momo_evtsec_v1."));
    assert_eq!(created["signatureVersion"], "v1");
    assert_eq!(created["algorithm"], "HMAC-SHA256");
}
