//! Public inbound webhook ingress (#1265 / ADR-0115).
//!
//! Two unauthenticated routes, one write path:
//!
//! * `POST /v1/webhooks/{ws}/{installation}` — HMAC headers
//! * `POST /hooks/{token}` — Slack-compatible URL secret
//!
//! Direct `INSERT INTO message` is forbidden; every created row goes through
//! [`momo_messaging::send_message_in_tx`] so `message.seq` is server-assigned
//! and an `outbox` broadcast appears. The shell contract script greps that.
//!
//! Replay must short-circuit **before parse**. The verifier sabotages that
//! order (`WEBHOOK_RUST_PROVE_RED_INGRESS_ORDER=1`): a second delivery with
//! the same `delivery_id` and a body that would 400 if parsed must still 200.
//!
//! `#[ignore]` because it needs a real Postgres. Run:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-server --test webhook_inbound_conformance_pg -- --ignored --nocapture
//! ```

mod common;

use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::sqlx::Row;
use momo_db::PgPool;
use momo_server::config::WebhookSettings;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_OUTBOUND_MASTER_KEY: &str = "webhook-conformance-outbound-master-key";
/// #2066: distinct from the outbound key AND from `TEST_JWT_SECRET`, so a
/// derivation that silently fell back to either one fails these tests.
const TEST_INGRESS_MASTER_KEY: &str = "webhook-conformance-ingress-master-key";
const UNKNOWN: &str = "webhook installation not found";

struct Fixture {
    workspace: Uuid,
    channel: Uuid,
    owner_email: String,
}

async fn seed(su: &PgPool, hint: &str) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");

    let owner = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(owner)
    .bind(workspace)
    .bind(owner.to_string())
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'owner'::membership_role)",
    )
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    let owner_email = format!("{owner}@webhook.test");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(owner)
    .bind(workspace)
    .bind(&owner_email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human");

    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, 'public', 'general', 'webhook target', $3)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");

    Fixture {
        workspace,
        channel,
        owner_email,
    }
}

async fn start_server(pool: PgPool, per_installation_limit: u32) -> String {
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
        per_installation_limit,
    });
    serve_state(state).await
}

async fn create_install(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    workspace: Uuid,
    channel: Uuid,
    mode: &str,
    label: &str,
) -> Value {
    let response = http
        .post(format!("{base}/v1/workspaces/{workspace}/webhooks"))
        .bearer_auth(token)
        .json(&json!({
            "channelId": channel.to_string(),
            "mode": mode,
            "label": label,
        }))
        .send()
        .await
        .expect("create installation");
    assert_eq!(response.status(), 201, "create {mode}");
    response.json().await.expect("create body")
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64
}

struct NativeCreds {
    workspace: Uuid,
    installation: Uuid,
    key_id: Uuid,
    secret: String,
}

fn native_creds(workspace: Uuid, created: &Value) -> NativeCreds {
    NativeCreds {
        workspace,
        installation: created["installation"]["id"]
            .as_str()
            .expect("id")
            .parse()
            .expect("installation uuid"),
        key_id: created["keyId"]
            .as_str()
            .expect("keyId")
            .parse()
            .expect("key uuid"),
        secret: created["secret"]
            .as_str()
            .expect("native secret")
            .to_string(),
    }
}

fn sign(creds: &NativeCreds, timestamp: &str, delivery_id: &str, body: &[u8]) -> String {
    let body_sha = momo_webhook::sha256_hex(body);
    let base = momo_webhook::canonical_signature_base(
        creds.workspace,
        creds.installation,
        timestamp,
        delivery_id,
        &body_sha,
    );
    format!(
        "v1={}",
        momo_webhook::ingress_signature(&creds.secret, &base)
    )
}

async fn post_native(
    http: &reqwest::Client,
    base: &str,
    creds: &NativeCreds,
    delivery_id: &str,
    timestamp: i64,
    body: Vec<u8>,
    signature_override: Option<String>,
) -> reqwest::Response {
    let ts = timestamp.to_string();
    let signature = signature_override.unwrap_or_else(|| sign(creds, &ts, delivery_id, &body));
    http.post(format!(
        "{base}/v1/webhooks/{}/{}",
        creds.workspace, creds.installation
    ))
    .header("x-momo-signature-version", "v1")
    .header("x-momo-key-id", creds.key_id.to_string())
    .header("x-momo-timestamp", &ts)
    .header("x-momo-delivery-id", delivery_id)
    .header("x-momo-signature", signature)
    .header("content-type", "application/json")
    .body(body)
    .send()
    .await
    .expect("native POST")
}

async fn error_of(response: reqwest::Response) -> (u16, String) {
    let status = response.status().as_u16();
    let body: Value = response.json().await.expect("error json");
    let message = body["error"]["message"]
        .as_str()
        .expect("error.message")
        .to_string();
    (status, message)
}

async fn broadcast_count(su: &PgPool, channel: Uuid, message_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM outbox \
          WHERE partition_key = $1 AND kind = 'broadcast' \
            AND payload->'data'->'payload'->>'id' = $2",
    )
    .bind(channel)
    .bind(message_id.to_string())
    .fetch_one(su)
    .await
    .expect("count outbox")
}

/// The `webhook.rate_limited` rows one installation's budget produced, newest
/// first. ADR-0004 증보 4 D3: one row per burst, and the row names the
/// installation and the budget — never the credential.
async fn rate_limited_audit(su: &PgPool, installation: Uuid) -> Vec<Value> {
    sqlx::query_scalar::<_, Value>(
        "SELECT detail FROM audit_log \
          WHERE action = 'webhook.rate_limited' \
            AND target_type = 'webhook_installation' AND target_id = $1 \
          ORDER BY created_at DESC",
    )
    .bind(installation)
    .fetch_all(su)
    .await
    .expect("read webhook.rate_limited audit rows")
}

async fn message_seq(su: &PgPool, message_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT seq FROM message WHERE id = $1")
        .bind(message_id)
        .fetch_one(su)
        .await
        .expect("message seq")
}

// ---------------------------------------------------------------------------
// Native HMAC: ok / forged / expired / unknown / replay-before-parse
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn native_signature_ok_forged_expired_replay_and_unknown_404() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "inbound-native").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let created = create_install(
        &http,
        &base,
        &token,
        fixture.workspace,
        fixture.channel,
        "native",
        "CI",
    )
    .await;
    let creds = native_creds(fixture.workspace, &created);
    let body = br#"{"text":"hello from native"}"#.to_vec();

    let ok = post_native(
        &http,
        &base,
        &creds,
        "delivery-ok-1",
        unix_now(),
        body.clone(),
        None,
    )
    .await;
    assert_eq!(ok.status(), 201, "first native delivery");
    let ok_body: Value = ok.json().await.expect("201 body");
    assert_eq!(ok_body["duplicate"], false);
    let message_id: Uuid = ok_body["messageId"]
        .as_str()
        .expect("messageId")
        .parse()
        .expect("message uuid");
    assert_eq!(message_seq(&su, message_id).await, 1);
    assert_eq!(broadcast_count(&su, fixture.channel, message_id).await, 1);

    let forged = post_native(
        &http,
        &base,
        &creds,
        "delivery-forged",
        unix_now(),
        body.clone(),
        Some("v1=0000000000000000000000000000000000000000000000000000000000000000".into()),
    )
    .await;
    let (forged_status, _) = error_of(forged).await;
    assert_eq!(forged_status, 401, "forged HMAC is 401, not 404");

    let expired = post_native(
        &http,
        &base,
        &creds,
        "delivery-expired",
        unix_now() - 400,
        body.clone(),
        None,
    )
    .await;
    let (expired_status, _) = error_of(expired).await;
    assert_eq!(expired_status, 401, "timestamp outside the 5-minute window");

    let unknown_install = Uuid::new_v4();
    let unknown_url = format!(
        "{base}/v1/webhooks/{}/{}",
        fixture.workspace, unknown_install
    );
    let ts = unix_now().to_string();
    let unknown_body = body.clone();
    let dummy = NativeCreds {
        workspace: fixture.workspace,
        installation: unknown_install,
        key_id: creds.key_id,
        secret: creds.secret.clone(),
    };
    let unknown = http
        .post(&unknown_url)
        .header("x-momo-signature-version", "v1")
        .header("x-momo-key-id", creds.key_id.to_string())
        .header("x-momo-timestamp", &ts)
        .header("x-momo-delivery-id", "delivery-unknown")
        .header(
            "x-momo-signature",
            sign(&dummy, &ts, "delivery-unknown", &unknown_body),
        )
        .header("content-type", "application/json")
        .body(unknown_body)
        .send()
        .await
        .expect("unknown install POST");
    let (unknown_status, unknown_msg) = error_of(unknown).await;
    assert_eq!(unknown_status, 404);
    assert_eq!(unknown_msg, UNKNOWN);

    // Same delivery_id, a body that parse_native would 400, HMAC of *that* body.
    // Must 200 because replay short-circuits above parse. The verifier moves
    // parse above the signature check and this case is the one that goes RED.
    let garbage = br#"{"nope":true}"#.to_vec();
    let replay = post_native(
        &http,
        &base,
        &creds,
        "delivery-ok-1",
        unix_now(),
        garbage,
        None,
    )
    .await;
    assert_eq!(
        replay.status(),
        200,
        "replay of a known delivery_id must not parse the new body"
    );
    let replay_body: Value = replay.json().await.expect("200 body");
    assert_eq!(replay_body["duplicate"], true);
    assert_eq!(replay_body["messageId"], ok_body["messageId"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn native_consecutive_seq_and_outbox_row() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "inbound-seq").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let created = create_install(
        &http,
        &base,
        &token,
        fixture.workspace,
        fixture.channel,
        "native",
        "seq",
    )
    .await;
    let creds = native_creds(fixture.workspace, &created);
    // #7175 (review M-1): the address's author is made a full agent in the channel, so only the
    // closed address state and the closed remaining checks stand between a delivery and a run.
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url) \
         SELECT author_member_id, workspace_id, 'test-model', 'http://127.0.0.1:9/v1' \
           FROM webhook_installation WHERE workspace_id = $1",
    )
    .bind(fixture.workspace)
    .execute(&su)
    .await
    .expect("make the address author an agent");

    let first = post_native(
        &http,
        &base,
        &creds,
        "seq-a",
        unix_now(),
        br#"{"text":"one"}"#.to_vec(),
        None,
    )
    .await;
    assert_eq!(first.status(), 201);
    let first_body: Value = first.json().await.expect("first");
    let second = post_native(
        &http,
        &base,
        &creds,
        "seq-b",
        unix_now(),
        br#"{"text":"two"}"#.to_vec(),
        None,
    )
    .await;
    assert_eq!(second.status(), 201);
    let second_body: Value = second.json().await.expect("second");

    let id1: Uuid = first_body["messageId"].as_str().unwrap().parse().unwrap();
    let id2: Uuid = second_body["messageId"].as_str().unwrap().parse().unwrap();
    let seq1 = message_seq(&su, id1).await;
    let seq2 = message_seq(&su, id2).await;
    assert_eq!(seq2, seq1 + 1, "server-assigned consecutive seq");
    assert_eq!(first_body["seq"], seq1);
    assert_eq!(second_body["seq"], seq2);
    assert_eq!(broadcast_count(&su, fixture.channel, id1).await, 1);
    assert_eq!(broadcast_count(&su, fixture.channel, id2).await, 1);
    let runs: i64 = sqlx::query_scalar("SELECT count(*) FROM agent_run WHERE workspace_id = $1")
        .bind(fixture.workspace)
        .fetch_one(&su)
        .await
        .expect("count runs");
    assert_eq!(
        runs, 0,
        "a received signal makes no run while address settings are closed"
    );
}

// ---------------------------------------------------------------------------
// Slack-compatible token: ok / revoked / typo — same 404 sentence
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn slack_token_ok_revoked_typo_share_the_404_sentence() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "inbound-slack").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let created = create_install(
        &http,
        &base,
        &token,
        fixture.workspace,
        fixture.channel,
        "slack_compatible",
        "grafana",
    )
    .await;
    let url = created["url"].as_str().expect("slack url").to_string();
    assert!(url.starts_with("/hooks/momo_hook_v1."), "{url}");
    let hook_token = url.trim_start_matches("/hooks/");

    let ok = http
        .post(format!("{base}{url}"))
        .json(&json!({ "text": "hello from slack" }))
        .send()
        .await
        .expect("slack ok");
    assert_eq!(ok.status(), 201);
    let ok_body: Value = ok.json().await.expect("slack 201");
    let message_id: Uuid = ok_body["messageId"].as_str().unwrap().parse().unwrap();
    assert_eq!(broadcast_count(&su, fixture.channel, message_id).await, 1);

    let duplicate = http
        .post(format!("{base}{url}"))
        .json(&json!({ "text": "hello from slack" }))
        .send()
        .await
        .expect("slack duplicate");
    assert_eq!(duplicate.status(), 200);
    let dup_body: Value = duplicate.json().await.expect("slack 200");
    assert_eq!(dup_body["duplicate"], true);
    assert_eq!(dup_body["messageId"], ok_body["messageId"]);

    let mut typo = hook_token.to_string();
    let last = typo.pop().expect("token chars");
    typo.push(if last == 'A' { 'B' } else { 'A' });
    let typo_resp = http
        .post(format!("{base}/hooks/{typo}"))
        .json(&json!({ "text": "typo" }))
        .send()
        .await
        .expect("typo");
    let (typo_status, typo_msg) = error_of(typo_resp).await;
    assert_eq!(typo_status, 404);
    assert_eq!(typo_msg, UNKNOWN);

    let installation_id = created["installation"]["id"].as_str().expect("id");
    let revoked = http
        .delete(format!(
            "{base}/v1/workspaces/{}/webhooks/{installation_id}",
            fixture.workspace
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("revoke");
    assert_eq!(revoked.status(), 200);

    let after_revoke = http
        .post(format!("{base}{url}"))
        .json(&json!({ "text": "still here" }))
        .send()
        .await
        .expect("revoked POST");
    let (revoked_status, revoked_msg) = error_of(after_revoke).await;
    assert_eq!(revoked_status, 404);
    assert_eq!(revoked_msg, UNKNOWN);
    assert_eq!(
        typo_msg, revoked_msg,
        "existence leak is the status, not the copy"
    );
}

// ---------------------------------------------------------------------------
// Guards: 413 / 429
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn oversize_body_is_413_on_both_routes() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "inbound-413").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let native = create_install(
        &http,
        &base,
        &token,
        fixture.workspace,
        fixture.channel,
        "native",
        "413",
    )
    .await;
    let slack = create_install(
        &http,
        &base,
        &token,
        fixture.workspace,
        fixture.channel,
        "slack_compatible",
        "413-slack",
    )
    .await;
    let creds = native_creds(fixture.workspace, &native);
    let huge = vec![b'x'; momo_webhook::MAXIMUM_BODY_BYTES + 1];

    let native_big = post_native(
        &http,
        &base,
        &creds,
        "delivery-413",
        unix_now(),
        huge.clone(),
        None,
    )
    .await;
    let (native_status, native_msg) = error_of(native_big).await;
    assert_eq!(native_status, 413);
    assert_eq!(native_msg, "webhook body exceeds 262144 bytes");

    let slack_url = slack["url"].as_str().expect("url");
    let slack_big = http
        .post(format!("{base}{slack_url}"))
        .header("content-type", "application/json")
        .body(huge)
        .send()
        .await
        .expect("slack 413");
    let (slack_status, slack_msg) = error_of(slack_big).await;
    assert_eq!(slack_status, 413);
    assert_eq!(slack_msg, native_msg);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn per_installation_rate_limit_is_429() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "inbound-429").await;
    let base = start_server(momo_app_pool().await, 2).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let created = create_install(
        &http,
        &base,
        &token,
        fixture.workspace,
        fixture.channel,
        "native",
        "429",
    )
    .await;
    let creds = native_creds(fixture.workspace, &created);

    for index in 1..=2 {
        let response = post_native(
            &http,
            &base,
            &creds,
            &format!("delivery-429-{index}"),
            unix_now(),
            br#"{"text":"rate"}"#.to_vec(),
            None,
        )
        .await;
        assert_eq!(response.status(), 201, "admission {index}");
    }
    let limited = post_native(
        &http,
        &base,
        &creds,
        "delivery-429-3",
        unix_now(),
        br#"{"text":"rate"}"#.to_vec(),
        None,
    )
    .await;
    assert_eq!(limited.status(), 429);
    assert!(limited.headers().get("retry-after").is_some());
    let (status, message) = error_of(limited).await;
    assert_eq!(status, 429);
    assert_eq!(message, "rate limit exceeded");

    // -- ADR-0004 증보 4 D3: the burst leaves exactly one durable row --------
    let rows = rate_limited_audit(&su, creds.installation).await;
    assert_eq!(
        rows.len(),
        1,
        "the first denial of a burst writes one webhook.rate_limited row"
    );
    let detail = &rows[0];
    assert_eq!(detail["schema"], "oort.webhook.rate_limited.v1");
    assert_eq!(detail["mode"], "native");
    assert_eq!(detail["limit"], 2);
    assert!(
        detail["window_seconds"].as_i64().unwrap_or_default() >= 1,
        "the row must say what window the budget was measured over: {detail}"
    );

    // The credential must not be recoverable from the record: not the secret,
    // not the reference it is derived from, not a digest of either.
    let rendered = detail.to_string();
    for forbidden in [
        creds.secret.as_str(),
        "momo_whsec_v1",
        "momo_hook_v1",
        "sha256:",
    ] {
        assert!(
            !rendered.contains(forbidden),
            "credential material reached audit_log.detail ({forbidden}): {rendered}"
        );
    }

    // A second denial in the same burst must NOT add a row — a flood that wrote
    // one row per request would be the amplification the budget exists to stop.
    let again = post_native(
        &http,
        &base,
        &creds,
        "delivery-429-4",
        unix_now(),
        br#"{"text":"rate"}"#.to_vec(),
        None,
    )
    .await;
    assert_eq!(again.status(), 429);
    assert_eq!(
        rate_limited_audit(&su, creds.installation).await.len(),
        1,
        "one row per burst, not one per refused request"
    );
}

// ---------------------------------------------------------------------------
// ADR-0229 R22 (#6971): an archived channel refuses a delivery and keeps no receipt
// ---------------------------------------------------------------------------

async fn set_archived(su: &PgPool, channel: Uuid, archived: bool) {
    sqlx::query("UPDATE channel SET archived_at = CASE WHEN $2 THEN now() END WHERE id = $1")
        .bind(channel)
        .bind(archived)
        .execute(su)
        .await
        .expect("set channel archived_at");
}

async fn receipt_count(su: &PgPool, installation: Uuid, delivery_id: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM webhook_receipt \
          WHERE installation_id = $1 AND delivery_id = $2",
    )
    .bind(installation)
    .bind(delivery_id)
    .fetch_one(su)
    .await
    .expect("count webhook_receipt")
}

async fn channel_message_count(su: &PgPool, channel: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*)::bigint FROM message WHERE channel_id = $1")
        .bind(channel)
        .fetch_one(su)
        .await
        .expect("count channel messages")
}

/// The refusal and the receipt roll back together. A delivery into an archived channel answers
/// exactly what it answered before (404, the same sentence as an unprovisioned channel — the
/// archive is not told to the sender) and leaves no `webhook_receipt` row, no message and no seq
/// bump. Once the channel is unarchived the SAME delivery is taken once (201, one message), and a
/// replay of it is still the ordinary duplicate (200, `duplicate: true`, still one message).
///
/// Red when the receipt is committed outside the refusal (the receipt row survives, and the
/// redelivery after unarchive is refused instead of taken).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn archived_channel_refuses_a_delivery_without_keeping_its_receipt() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "inbound-archived").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let created = create_install(
        &http,
        &base,
        &token,
        fixture.workspace,
        fixture.channel,
        "native",
        "archived",
    )
    .await;
    let creds = native_creds(fixture.workspace, &created);
    let body = br#"{"text":"delivered while archived"}"#.to_vec();
    let delivery = "archived-delivery-1";

    set_archived(&su, fixture.channel, true).await;
    for attempt in 1..=2 {
        let refused = post_native(
            &http,
            &base,
            &creds,
            delivery,
            unix_now(),
            body.clone(),
            None,
        )
        .await;
        let (status, message) = error_of(refused).await;
        assert_eq!(
            status, 404,
            "attempt {attempt}: an archived channel is refused"
        );
        assert_eq!(
            message, "webhook channel is not provisioned",
            "attempt {attempt}: the refusal keeps the sentence it always had"
        );
        assert_eq!(
            receipt_count(&su, creds.installation, delivery).await,
            0,
            "attempt {attempt}: the refusal keeps no receipt"
        );
        assert_eq!(
            channel_message_count(&su, fixture.channel).await,
            0,
            "attempt {attempt}: nothing lands in an archived channel"
        );
    }
    let last_seq: i64 =
        sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
            .bind(fixture.channel)
            .fetch_one(&su)
            .await
            .expect("channel_seq");
    assert_eq!(last_seq, 0, "a refused delivery does not advance the seq");

    set_archived(&su, fixture.channel, false).await;
    let taken = post_native(
        &http,
        &base,
        &creds,
        delivery,
        unix_now(),
        body.clone(),
        None,
    )
    .await;
    assert_eq!(
        taken.status(),
        201,
        "after unarchive the same delivery is taken, not treated as already received"
    );
    let taken_body: Value = taken.json().await.expect("201 body");
    assert_eq!(taken_body["duplicate"], false);
    assert_eq!(receipt_count(&su, creds.installation, delivery).await, 1);
    assert_eq!(channel_message_count(&su, fixture.channel).await, 1);

    // A live channel keeps its dedupe: the same delivery again is the duplicate, still one message.
    let replay = post_native(&http, &base, &creds, delivery, unix_now(), body, None).await;
    assert_eq!(
        replay.status(),
        200,
        "a replay on a live channel is a duplicate"
    );
    let replay_body: Value = replay.json().await.expect("200 body");
    assert_eq!(replay_body["duplicate"], true);
    assert_eq!(replay_body["messageId"], taken_body["messageId"]);
    assert_eq!(receipt_count(&su, creds.installation, delivery).await, 1);
    assert_eq!(channel_message_count(&su, fixture.channel).await, 1);
}

// ---------------------------------------------------------------------------
// ADR-0235 D1 · D7 (#7080): a signed body cannot promote its data to the signal block
// ---------------------------------------------------------------------------

/// A real signed native body whose `metadata.signal` is set is taken (201) and stored with that
/// value under the sender's prefixed key `metadata.signal` — never as the server's top-level
/// `signal` — and `source` stays `external_webhook`. A top-level `signal` in the body is not a
/// native field at all: 400, nothing stored.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn native_metadata_signal_is_sender_data_not_the_signal_block() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "inbound-signal").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let created = create_install(
        &http,
        &base,
        &token,
        fixture.workspace,
        fixture.channel,
        "native",
        "signal",
    )
    .await;
    let creds = native_creds(fixture.workspace, &created);

    let body = br#"{"text":"build failed","metadata":{"signal":"forged","ticket":"T-1"}}"#;
    let taken = post_native(
        &http,
        &base,
        &creds,
        "signal-meta",
        unix_now(),
        body.to_vec(),
        None,
    )
    .await;
    assert_eq!(taken.status(), 201, "a signed body with metadata is taken");
    let taken_body: Value = taken.json().await.expect("201 body");
    let id: Uuid = taken_body["messageId"]
        .as_str()
        .expect("messageId")
        .parse()
        .expect("message uuid");
    let props: Value = sqlx::query_scalar("SELECT props FROM message WHERE id = $1")
        .bind(id)
        .fetch_one(&su)
        .await
        .expect("stored props");
    assert_eq!(props["metadata.signal"], json!("forged"), "{props}");
    assert_eq!(props["metadata.ticket"], json!("T-1"), "{props}");
    assert!(props.get("signal").is_none(), "{props}");
    assert_eq!(props["source"], json!("external_webhook"), "{props}");

    let top = br#"{"text":"build failed","signal":{"v":1,"trust":"internal"}}"#;
    let refused = post_native(
        &http,
        &base,
        &creds,
        "signal-top",
        unix_now(),
        top.to_vec(),
        None,
    )
    .await;
    let (status, _) = error_of(refused).await;
    assert_eq!(status, 400, "a top-level signal is not a native field");
    assert_eq!(channel_message_count(&su, fixture.channel).await, 1);
}

// ---------------------------------------------------------------------------
// #7102 (R79 · ADR-0235 D2): an address bound to a DM or group DM receives nothing
// ---------------------------------------------------------------------------

/// A room of `kind` in the fixture's workspace, provisioned the way the send
/// spine needs (a `channel_seq` row), with the owner seated.
async fn seed_room(su: &PgPool, fixture: &Fixture, kind: &str, dm_key: Option<String>) -> Uuid {
    let id = Uuid::new_v4();
    let owner: Uuid = sqlx::query_scalar(
        "SELECT member_id FROM workspace_membership WHERE workspace_id = $1 AND role = 'owner'",
    )
    .bind(fixture.workspace)
    .fetch_one(su)
    .await
    .expect("owner");
    let name = (kind != "dm").then(|| format!("c-{}", id.simple()));
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $6)",
    )
    .bind(id)
    .bind(fixture.workspace)
    .bind(kind)
    .bind(name)
    .bind(dm_key)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed room");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(fixture.workspace)
        .execute(su)
        .await
        .expect("seed room channel_seq");
    sit(su, fixture.workspace, id, owner).await;
    id
}

async fn sit(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("seat member");
}

/// What an address made before #7086 looks like: bound to `room`, its dedicated
/// author seated there — so only the channel-kind check can refuse it.
async fn rebind_legacy(su: &PgPool, workspace: Uuid, created: &Value, room: Uuid) {
    let installation: Uuid = created["installation"]["id"]
        .as_str()
        .expect("id")
        .parse()
        .expect("installation uuid");
    let author: Uuid = created["installation"]["authorMemberId"]
        .as_str()
        .expect("author")
        .parse()
        .expect("author uuid");
    sqlx::query("UPDATE webhook_installation SET channel_id = $2 WHERE id = $1")
        .bind(installation)
        .bind(room)
        .execute(su)
        .await
        .expect("rebind installation");
    sit(su, workspace, room, author).await;
}

async fn installation_receipts(su: &PgPool, created: &Value) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM webhook_receipt WHERE installation_id = $1::uuid",
    )
    .bind(created["installation"]["id"].as_str().expect("id"))
    .fetch_one(su)
    .await
    .expect("count receipts")
}

async fn last_seq(su: &PgPool, channel: Uuid) -> i64 {
    sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
        .bind(channel)
        .fetch_one(su)
        .await
        .expect("channel_seq")
}

/// A native and a URL-token address bound to a 1:1 DM, and a native one bound to
/// a group DM, are refused with the archived-channel sentence: no message, no
/// receipt, no seq bump. A public and a private channel keep receiving (201, one
/// message each) — so a refusal cannot come from a harness that receives nothing.
///
/// Red when the ingress drops the channel predicate (the DM deliveries land).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_address_bound_to_a_dm_receives_nothing_and_channels_keep_receiving() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "inbound-dm").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let dm = seed_room(&su, &fixture, "dm", Some(format!("dm:{}", Uuid::new_v4()))).await;
    let group = seed_room(
        &su,
        &fixture,
        "dm",
        Some(format!("group:{}", Uuid::new_v4())),
    )
    .await;
    let private = seed_room(&su, &fixture, "private", None).await;

    let install = |channel: Uuid, mode: &'static str, label: &'static str| {
        create_install(
            &http,
            &base,
            &token,
            fixture.workspace,
            channel,
            mode,
            label,
        )
    };
    let dm_native = install(fixture.channel, "native", "dm native").await;
    rebind_legacy(&su, fixture.workspace, &dm_native, dm).await;
    let group_native = install(fixture.channel, "native", "group native").await;
    rebind_legacy(&su, fixture.workspace, &group_native, group).await;
    let dm_slack = install(fixture.channel, "slack_compatible", "dm slack").await;
    rebind_legacy(&su, fixture.workspace, &dm_slack, dm).await;
    let public_native = install(fixture.channel, "native", "public native").await;
    let private_native = install(private, "native", "private native").await;

    let send_native = |created: &Value, delivery: &'static str| {
        let creds = native_creds(fixture.workspace, created);
        let http = http.clone();
        let base = base.clone();
        async move {
            post_native(
                &http,
                &base,
                &creds,
                delivery,
                unix_now(),
                br#"{"text":"signal"}"#.to_vec(),
                None,
            )
            .await
        }
    };

    for (label, created, room, response) in [
        (
            "1:1 DM, native",
            &dm_native,
            dm,
            send_native(&dm_native, "dm-1").await,
        ),
        (
            "group DM, native",
            &group_native,
            group,
            send_native(&group_native, "group-1").await,
        ),
        (
            "1:1 DM, URL token",
            &dm_slack,
            dm,
            http.post(format!(
                "{base}{}",
                dm_slack["url"].as_str().expect("slack url")
            ))
            .json(&json!({ "text": "signal" }))
            .send()
            .await
            .expect("slack POST"),
        ),
    ] {
        assert_eq!(response.status().as_u16(), 404, "{label}");
        let body: Value = response.json().await.expect("refusal body");
        assert_eq!(
            body["error"]["message"], "webhook channel is not provisioned",
            "{label}"
        );
        assert_eq!(
            installation_receipts(&su, created).await,
            0,
            "{label}: receipt"
        );
        assert_eq!(
            channel_message_count(&su, room).await,
            0,
            "{label}: message"
        );
        assert_eq!(last_seq(&su, room).await, 0, "{label}: seq");
    }

    for (label, created, room, delivery) in [
        (
            "public channel",
            &public_native,
            fixture.channel,
            "public-1",
        ),
        ("private channel", &private_native, private, "private-1"),
    ] {
        let response = send_native(created, delivery).await;
        assert_eq!(response.status(), 201, "{label} keeps receiving");
        assert_eq!(
            installation_receipts(&su, created).await,
            1,
            "{label}: receipt"
        );
        assert_eq!(
            channel_message_count(&su, room).await,
            1,
            "{label}: message"
        );
    }
}

/// #7675 (ADR-0115 증보 1 · ADR-0235 D2 · D9): paused address rejects after auth and before size
/// with 0 messages/receipts/runs; wrong signature on paused stays 401; resume receives; automation
/// pause posts 1 message with 0 runs.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn paused_address_rejects_after_auth_before_size_and_automation_pause_posts_without_runs() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fx = seed(&su, "inbound-pause").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fx.workspace, &fx.owner_email).await;
    let native = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "native",
        "n",
    )
    .await;
    let raw = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "raw_json",
        "r",
    )
    .await;
    let creds = native_creds(fx.workspace, &native);
    let raw_id = raw["installation"]["id"].as_str().expect("raw id");
    let raw_url = format!("{base}{}", raw["url"].as_str().expect("raw url"));
    let body = br#"{"text":"hello after resume"}"#.to_vec();
    let huge = vec![b'x'; momo_webhook::MAXIMUM_BODY_BYTES + 1];
    let patch_url = |id: &str| format!("{base}/v1/workspaces/{}/webhooks/{id}", fx.workspace);
    let runs = |ws: Uuid| {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*)::bigint FROM agent_run WHERE workspace_id = $1",
            )
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("count agent_run")
        }
    };

    // Baseline 401 for wrong signature on active address.
    let active_bad = error_of(
        post_native(
            &http,
            &base,
            &creds,
            "sig-active",
            unix_now(),
            body.clone(),
            Some("v1=00".into()),
        )
        .await,
    )
    .await;
    assert_eq!(active_bad.0, 401);

    // Pause both addresses.
    for id in [creds.installation.to_string(), raw_id.to_string()] {
        let r = http
            .patch(patch_url(&id))
            .bearer_auth(&token)
            .json(&json!({"ingressStatus": "paused"}))
            .send()
            .await
            .expect("pause");
        assert_eq!(r.status(), 200);
    }

    // Wrong signature on paused native address -> same 401 as active (no state oracle).
    let paused_bad = error_of(
        post_native(
            &http,
            &base,
            &creds,
            "sig-paused",
            unix_now(),
            body.clone(),
            Some("v1=00".into()),
        )
        .await,
    )
    .await;
    assert_eq!(paused_bad, active_bad);

    // Oversized body with valid signature/token on paused addresses -> 404 pause rejection, not 413.
    let paused_huge =
        error_of(post_native(&http, &base, &creds, "huge-paused", unix_now(), huge, None).await)
            .await;
    assert_eq!(
        paused_huge,
        (404, "webhook address is not receiving".into())
    );
    let raw_huge = error_of(
        http.post(&raw_url)
            .header("content-type", "application/json")
            .body(vec![b'a'; momo_webhook::RAW_JSON_MAX_BODY_BYTES + 1])
            .send()
            .await
            .expect("raw huge"),
    )
    .await;
    assert_eq!(raw_huge, (404, "webhook address is not receiving".into()));

    // Normal valid delivery while paused -> 404, 0 messages, 0 receipts, 0 runs.
    let paused_ok = error_of(
        post_native(
            &http,
            &base,
            &creds,
            "delivery-pause",
            unix_now(),
            body.clone(),
            None,
        )
        .await,
    )
    .await;
    assert_eq!(paused_ok, (404, "webhook address is not receiving".into()));
    let raw_paused = error_of(
        http.post(&raw_url)
            .json(&json!({"title": "paused"}))
            .send()
            .await
            .expect("raw paused"),
    )
    .await;
    assert_eq!(raw_paused, (404, "webhook address is not receiving".into()));
    assert_eq!(channel_message_count(&su, fx.channel).await, 0);
    assert_eq!(installation_receipts(&su, &native).await, 0);
    assert_eq!(installation_receipts(&su, &raw).await, 0);
    assert_eq!(runs(fx.workspace).await, 0);

    // Resume native -> same delivery succeeds with 1 message.
    assert_eq!(
        http.patch(patch_url(&creds.installation.to_string()))
            .bearer_auth(&token)
            .json(&json!({"ingressStatus": "active"}))
            .send()
            .await
            .expect("resume")
            .status(),
        200
    );
    let resumed = post_native(
        &http,
        &base,
        &creds,
        "delivery-pause",
        unix_now(),
        body,
        None,
    )
    .await;
    assert_eq!(resumed.status(), 201);
    assert_eq!(channel_message_count(&su, fx.channel).await, 1);
    assert_eq!(installation_receipts(&su, &native).await, 1);

    // Automation-only pause: message lands (1), runs stay 0.
    let ap: Value = http
        .patch(patch_url(&creds.installation.to_string()))
        .bearer_auth(&token)
        .json(&json!({"automationPaused": true}))
        .send()
        .await
        .expect("auto pause")
        .json()
        .await
        .expect("auto pause body");
    assert_eq!(ap["installation"]["ingressStatus"], "active");
    assert_eq!(ap["installation"]["automationPaused"], true);
    let posted = post_native(
        &http,
        &base,
        &creds,
        "delivery-auto-paused",
        unix_now(),
        br#"{"text":"automation paused"}"#.to_vec(),
        None,
    )
    .await;
    assert_eq!(posted.status(), 201);
    assert_eq!(channel_message_count(&su, fx.channel).await, 2);
    assert_eq!(runs(fx.workspace).await, 0);
}

/// #7729 (ADR-0235 D2 · D6 · 불변식 1 · S8): receive path reads stored agent/stage (`NextChecks`
/// -> `Blocked(AssigneePerson)`, 0 runs), delivery body cannot mutate stored settings, and an
/// assigned agent leaving the channel or being suspended posts only without reaching remaining checks.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn inbound_reads_stored_signal_settings_blocks_departed_agent_and_ignores_body_overrides() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed(&su, "inbound-sig").await;
    let owner: Uuid = sqlx::query_scalar(
        "SELECT member_id FROM workspace_membership WHERE workspace_id = $1 AND role = 'owner'",
    )
    .bind(fx.workspace)
    .fetch_one(&su)
    .await
    .expect("owner");
    sit(&su, fx.workspace, fx.channel, owner).await;
    let base = start_server(app.clone(), 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fx.workspace, &fx.owner_email).await;

    let agent = Uuid::new_v4();
    let handle = format!("sig-ag-{}", agent.simple());
    sqlx::query("INSERT INTO member (id, workspace_id, kind, status, display_name, handle) VALUES ($1,$2,'agent','active',$3,$3)")
        .bind(agent).bind(fx.workspace).bind(&handle).execute(&su).await.unwrap();
    sqlx::query("INSERT INTO agent (member_id, workspace_id, model, base_url) VALUES ($1,$2,'test-model','http://127.0.0.1:9/v1')")
        .bind(agent).bind(fx.workspace).execute(&su).await.unwrap();
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1,$2,$3)")
        .bind(fx.workspace)
        .bind(fx.channel)
        .bind(agent)
        .execute(&su)
        .await
        .unwrap();

    let native = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "native",
        "sig-n",
    )
    .await;
    let raw = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "raw_json",
        "sig-r",
    )
    .await;
    let creds = native_creds(fx.workspace, &native);
    let raw_id = raw["installation"]["id"].as_str().unwrap().to_string();
    let raw_url = format!("{base}{}", raw["url"].as_str().unwrap());
    let patch_url = |id: &str| format!("{base}/v1/workspaces/{}/webhooks/{id}", fx.workspace);

    let eval_native = || {
        let app = app.clone();
        async move {
            momo_db::with_tenant_tx(&app, fx.workspace, move |conn| {
                Box::pin(async move {
                    let target = momo_webhook::load_native_ingress(
                        conn,
                        fx.workspace,
                        creds.installation,
                        creds.key_id,
                    )
                    .await?
                    .expect("native target");
                    let gate = momo_server::routes::webhook_ingress::address_gate_state(&target);
                    let g = momo_webhook::ingress_gate(&gate);
                    let d = momo_webhook::decide_signal_job_in_tx(
                        conn,
                        momo_webhook::SignalAddress {
                            workspace_id: fx.workspace,
                            address_id: target.installation_id,
                            channel_id: target.channel_id,
                        },
                        &gate,
                        momo_server::routes::webhook_ingress::UNANSWERED_CHECKS,
                    )
                    .await?;
                    Ok((g, d))
                })
            })
            .await
            .unwrap()
        }
    };

    // Unassigned default: PostOnly (AC-7).
    assert_eq!(
        eval_native().await,
        (
            momo_webhook::IngressGate::PostOnly,
            momo_webhook::SignalDispatch::PostOnly(momo_webhook::PostOnlyReason::NoAssignedAgent)
        )
    );

    // Assign agent + notify_only settings via PATCH, then seed pre-existing open_work in DB (#7987).
    for id in [creds.installation.to_string(), raw_id.clone()] {
        let refused = http
            .patch(patch_url(&id))
            .bearer_auth(&token)
            .json(&json!({"assignedAgentId": agent, "signalType": "feedback", "signalSeverity": "urgent", "groupKeyPath": ["ticket", "id"]}))
            .send()
            .await
            .unwrap();
        assert_eq!(refused.status(), 400);
        let r = http
            .patch(patch_url(&id))
            .bearer_auth(&token)
            .json(&json!({"assignedAgentId": agent, "signalType": "feedback", "signalSeverity": "urgent", "groupKeyPath": ["ticket", "id"], "automationStage": "notify_only"}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        sqlx::query(
            "UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1::uuid",
        )
        .bind(&id)
        .execute(&su)
        .await
        .unwrap();
    }

    // Receive path reads stored values -> NextChecks -> Blocked(AssigneePerson), 0 runs (AC-7, AC-11).
    assert_eq!(
        eval_native().await,
        (
            momo_webhook::IngressGate::NextChecks,
            momo_webhook::SignalDispatch::Blocked(momo_webhook::SignalCheck::AssigneePerson)
        )
    );

    // Delivery body carrying agent/type/severity/stage -> 201, 0 runs, 0 changes to stored settings (AC-8).
    let forged_native = json!({
        "text": "override attempt",
        "metadata": {
            "assignedAgentId": Uuid::new_v4().to_string(),
            "signalType": "alert",
            "signalSeverity": "info",
            "automationStage": "pull_request"
        }
    });
    let forged_raw = json!({
        "text": "override attempt",
        "assignedAgentId": Uuid::new_v4(),
        "signalType": "alert",
        "signalSeverity": "info",
        "automationStage": "pull_request",
        "groupKeyPath": ["evil"]
    });
    assert_eq!(
        post_native(
            &http,
            &base,
            &creds,
            "sig-override-1",
            unix_now(),
            serde_json::to_vec(&forged_native).unwrap(),
            None
        )
        .await
        .status(),
        201
    );
    assert_eq!(
        http.post(&raw_url)
            .json(&forged_raw)
            .send()
            .await
            .unwrap()
            .status(),
        201
    );
    for id in [creds.installation.to_string(), raw_id.clone()] {
        let row = sqlx::query("SELECT assigned_agent_id, signal_type, signal_severity, group_key_path, automation_stage FROM webhook_installation WHERE id = $1::uuid")
            .bind(&id).fetch_one(&su).await.unwrap();
        assert_eq!(row.get::<Option<Uuid>, _>(0), Some(agent));
        assert_eq!(row.get::<String, _>(1), "feedback");
        assert_eq!(row.get::<String, _>(2), "urgent");
        assert_eq!(
            row.get::<Option<Vec<String>>, _>(3),
            Some(vec!["ticket".into(), "id".into()])
        );
        assert_eq!(row.get::<String, _>(4), "open_work");
    }

    // NotifyOnly -> PostOnly even with assigned agent (AC-7).
    assert_eq!(
        http.patch(patch_url(&creds.installation.to_string()))
            .bearer_auth(&token)
            .json(&json!({"automationStage": "notify_only"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        eval_native().await,
        (
            momo_webhook::IngressGate::PostOnly,
            momo_webhook::SignalDispatch::PostOnly(momo_webhook::PostOnlyReason::NotifyOnly)
        )
    );
    assert_eq!(
        http.patch(patch_url(&creds.installation.to_string()))
            .bearer_auth(&token)
            .json(&json!({"automationStage": "open_work"}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    sqlx::query("UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1")
        .bind(creds.installation)
        .execute(&su)
        .await
        .unwrap();

    // Agent leaves channel or is suspended -> post succeeds, does NOT reach AssigneePerson, 0 runs (AC-10).
    for (close_sql, reopen_sql, delivery) in [
        (
            "UPDATE membership SET left_at = now() WHERE member_id = $1",
            "UPDATE membership SET left_at = NULL WHERE member_id = $1",
            "sig-left",
        ),
        (
            "UPDATE member SET status = 'suspended' WHERE id = $1",
            "UPDATE member SET status = 'active' WHERE id = $1",
            "sig-susp",
        ),
    ] {
        sqlx::query(close_sql)
            .bind(agent)
            .execute(&su)
            .await
            .unwrap();
        assert_eq!(
            eval_native().await.1,
            momo_webhook::SignalDispatch::Blocked(momo_webhook::SignalCheck::AgentNotInChannel),
            "{close_sql}"
        );
        assert_eq!(
            post_native(
                &http,
                &base,
                &creds,
                delivery,
                unix_now(),
                br#"{"text":"still posts"}"#.to_vec(),
                None
            )
            .await
            .status(),
            201
        );
        sqlx::query(reopen_sql)
            .bind(agent)
            .execute(&su)
            .await
            .unwrap();
    }

    let runs: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM agent_run WHERE workspace_id = $1")
            .bind(fx.workspace)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(runs, 0);
}

/// #7740 (ADR-0115 증보 1 · ADR-0235 D2 · D10 · S1 · ADR-0229 R19 · R79 · R80):
/// Receive log records accepted + post-auth rejections (paused, body_too_large, rate_limited,
/// duplicate, invalid_payload), keeps 0 rows for unknown addresses and 60 wrong-signature probes,
/// returns newest 50 of 51, exposes strictly five metadata fields with zero body/header/token/secret
/// leakage, enforces human owner/admin + private-channel 404 existence hiding, and isolates tenants
/// under FORCE RLS + momo_app SELECT/INSERT lockdown.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn webhook_receipt_log_records_rejections_enforces_limit_roles_private_404_and_rls() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fx = seed(&su, "receipt-log").await;
    let stranger = seed(&su, "receipt-log-other").await;

    let seed_person = |ws_role: &'static str| {
        let su = su.clone();
        async move {
            let id = Uuid::new_v4();
            let email = format!("{id}@webhook.test");
            sqlx::query(
                "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
                 VALUES ($1,$2,'human',$3,$3)",
            )
            .bind(id)
            .bind(fx.workspace)
            .bind(id.to_string())
            .execute(&su)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO workspace_membership (workspace_id, member_id, role) \
                 VALUES ($1,$2,$3::membership_role)",
            )
            .bind(fx.workspace)
            .bind(id)
            .bind(ws_role)
            .execute(&su)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
                 VALUES ($1,$2,$3,true,momo_password_hash($4))",
            )
            .bind(id)
            .bind(fx.workspace)
            .bind(&email)
            .bind(TEST_PASSWORD)
            .execute(&su)
            .await
            .unwrap();
            (id, email)
        }
    };
    let (admin_id, admin_email) = seed_person("admin").await;
    let (ch_admin_id, ch_admin_email) = seed_person("member").await;
    let (_, member_email) = seed_person("member").await;
    let (_, guest_email) = seed_person("guest").await;
    let (_, op_email) = seed_person("member").await;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) VALUES ($1,$2,$3,'admin')",
    )
    .bind(fx.workspace)
    .bind(fx.channel)
    .bind(ch_admin_id)
    .execute(&su)
    .await
    .unwrap();
    sit(&su, fx.workspace, fx.channel, admin_id).await;

    let agent_id = Uuid::new_v4();
    let agent_handle = format!("ag-{}", agent_id.simple());
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1,$2,'agent',$3,$3)",
    )
    .bind(agent_id)
    .bind(fx.workspace)
    .bind(&agent_handle)
    .execute(&su)
    .await
    .unwrap();
    let agent_bearer = format!(
        "momo_agent_v1.{}.{}{}",
        fx.workspace,
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, token_hash, scopes, label) \
         VALUES ($1,'agent_bearer',$2,NULL,digest($3::text,'sha256'),ARRAY['messages:read']::text[],'ag')",
    )
    .bind(fx.workspace)
    .bind(agent_id)
    .bind(&agent_bearer)
    .execute(&su)
    .await
    .unwrap();

    let state = AppState::new(
        momo_app_pool().await,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(momo_server::config::SettingsConfig {
        env_provider: Default::default(),
        platform_admin_emails: vec![op_email.to_ascii_lowercase()],
        environment: "local".to_string(),
    })
    .with_webhook(WebhookSettings {
        ingress_master_key: TEST_INGRESS_MASTER_KEY.into(),
        outbound_master_key: TEST_OUTBOUND_MASTER_KEY.into(),
        allow_development_http: false,
        doorbell_enabled: false,
        per_installation_limit: 4,
    });
    let base = serve_state(state).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, fx.workspace, &fx.owner_email).await;
    let admin = login(&http, &base, fx.workspace, &admin_email).await;
    let ch_admin = login(&http, &base, fx.workspace, &ch_admin_email).await;
    let member = login(&http, &base, fx.workspace, &member_email).await;
    let guest = login(&http, &base, fx.workspace, &guest_email).await;
    let operator = login(&http, &base, fx.workspace, &op_email).await;

    let private = seed_room(&su, &fx, "private", None).await;
    let native = create_install(
        &http,
        &base,
        &owner,
        fx.workspace,
        fx.channel,
        "native",
        "rcpt-n",
    )
    .await;
    let raw = create_install(
        &http,
        &base,
        &owner,
        fx.workspace,
        fx.channel,
        "raw_json",
        "rcpt-r",
    )
    .await;
    let priv_wh = create_install(
        &http,
        &base,
        &owner,
        fx.workspace,
        private,
        "native",
        "rcpt-p",
    )
    .await;
    let creds = native_creds(fx.workspace, &native);
    let raw_id = raw["installation"]["id"].as_str().unwrap();
    let raw_url_path = raw["url"].as_str().unwrap();
    let raw_url = format!("{base}{raw_url_path}");
    let priv_id = priv_wh["installation"]["id"].as_str().unwrap();
    let rcpt_url = |id: &str| {
        format!(
            "{base}/v1/workspaces/{}/webhooks/{id}/receipts",
            fx.workspace
        )
    };
    let patch_url = format!(
        "{base}/v1/workspaces/{}/webhooks/{}",
        fx.workspace, creds.installation
    );

    // 1) Accepted + 4 rejections + invalid_payload on native (limit=4: ok, dup, invalid, ok2 -> 5th is 429).
    let ok_body = br#"{"text":"body-canary-7740"}"#.to_vec();
    let now_ts = unix_now();
    let ok_hash = momo_webhook::sha256_hex(&ok_body);
    let ok_sig = momo_webhook::ingress_signature(
        &creds.secret,
        &momo_webhook::canonical_signature_base(
            fx.workspace,
            creds.installation,
            &now_ts.to_string(),
            "rcpt-1",
            &ok_hash,
        ),
    );
    let r_ok = http
        .post(format!(
            "{base}/v1/webhooks/{}/{}",
            fx.workspace, creds.installation
        ))
        .header("content-type", "application/json")
        .header("x-momo-signature-version", "v1")
        .header("x-momo-key-id", creds.key_id.to_string())
        .header("x-momo-timestamp", now_ts.to_string())
        .header("x-momo-delivery-id", "rcpt-1")
        .header("x-momo-signature", ok_sig)
        .header("x-custom-canary", "hdr-canary-7740")
        .body(ok_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(r_ok.status(), 201);
    assert_eq!(
        post_native(
            &http,
            &base,
            &creds,
            "rcpt-1",
            unix_now(),
            ok_body.clone(),
            None
        )
        .await
        .status(),
        200
    );
    assert_eq!(
        post_native(
            &http,
            &base,
            &creds,
            "rcpt-bad",
            unix_now(),
            b"{not-json".to_vec(),
            None
        )
        .await
        .status(),
        400
    );
    let huge = vec![b'x'; momo_webhook::MAXIMUM_BODY_BYTES + 1];
    assert_eq!(
        post_native(&http, &base, &creds, "rcpt-big", unix_now(), huge, None)
            .await
            .status(),
        413
    );
    assert_eq!(
        http.patch(&patch_url)
            .bearer_auth(&owner)
            .json(&json!({"ingressStatus":"paused"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        post_native(
            &http,
            &base,
            &creds,
            "rcpt-paused",
            unix_now(),
            ok_body.clone(),
            None
        )
        .await
        .status(),
        404
    );
    assert_eq!(
        http.patch(&patch_url)
            .bearer_auth(&owner)
            .json(&json!({"ingressStatus":"active"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        post_native(
            &http,
            &base,
            &creds,
            "rcpt-4",
            unix_now(),
            ok_body.clone(),
            None
        )
        .await
        .status(),
        201
    );
    assert_eq!(
        post_native(
            &http,
            &base,
            &creds,
            "rcpt-5",
            unix_now(),
            ok_body.clone(),
            None
        )
        .await
        .status(),
        429
    );

    // 2) Unknown address & 60 wrong-signature probes -> 0 rows added, existing rows preserved.
    let before_total: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM webhook_ingress_log WHERE workspace_id = $1",
    )
    .bind(fx.workspace)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(before_total, 7);
    let ghost = NativeCreds {
        workspace: fx.workspace,
        installation: Uuid::new_v4(),
        key_id: creds.key_id,
        secret: creds.secret.clone(),
    };
    assert_eq!(
        post_native(
            &http,
            &base,
            &ghost,
            "ghost-1",
            unix_now(),
            ok_body.clone(),
            None
        )
        .await
        .status(),
        404
    );
    assert_eq!(
        http.post(format!(
            "{base}/hooks/momo_hook_v1.{}.missing",
            fx.workspace
        ))
        .json(&json!({"text":"x"}))
        .send()
        .await
        .unwrap()
        .status(),
        404
    );
    for i in 0..60 {
        let r = post_native(
            &http,
            &base,
            &creds,
            &format!("badsig-{i}"),
            unix_now(),
            ok_body.clone(),
            Some("v1=00".into()),
        )
        .await;
        assert_eq!(r.status(), 401);
    }
    let after_probes: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM webhook_ingress_log WHERE workspace_id = $1",
    )
    .bind(fx.workspace)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        after_probes, 7,
        "unknown addresses and wrong-sig probes must write 0 rows"
    );

    // 3) Read native receipts: newest-first order, exact outcomes, 5-field closed schema, 0 body/header/secret.
    let resp: Value = http
        .get(rcpt_url(&creds.installation.to_string()))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let list = resp["receipts"].as_array().expect("receipts array");
    let outcomes: Vec<&str> = list
        .iter()
        .map(|r| r["outcome"].as_str().unwrap())
        .collect();
    assert_eq!(
        outcomes,
        vec![
            "rate_limited",
            "accepted",
            "paused",
            "body_too_large",
            "invalid_payload",
            "duplicate",
            "accepted"
        ]
    );
    assert_eq!(
        list[3]["bodyBytes"],
        (momo_webhook::MAXIMUM_BODY_BYTES + 1) as i64
    );
    assert_eq!(list[6]["bodyBytes"], ok_body.len() as i64);
    let allowed = [
        "receivedAtMs",
        "outcome",
        "bodyBytes",
        "redactedCount",
        "signalId",
    ];
    for row in list {
        let obj = row.as_object().expect("receipt object");
        assert!(
            obj.keys().all(|k| allowed.contains(&k.as_str())),
            "unexpected field: {obj:?}"
        );
        assert!(obj.get("signalId").is_none());
    }

    // 4) raw_json redactedCount + zero leakage in HTTP response and DB rows.
    let raw_body = br#"{"password":"pw-canary-7740","title":"raw-canary-7740"}"#;
    assert_eq!(
        http.post(&raw_url)
            .header("content-type", "application/json")
            .body(raw_body.to_vec())
            .send()
            .await
            .unwrap()
            .status(),
        201
    );
    let raw_resp: Value = http
        .get(rcpt_url(raw_id))
        .bearer_auth(&owner)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(raw_resp["receipts"].as_array().unwrap().len(), 1);
    assert_eq!(raw_resp["receipts"][0]["outcome"], "accepted");
    assert_eq!(raw_resp["receipts"][0]["bodyBytes"], raw_body.len() as i64);
    assert_eq!(raw_resp["receipts"][0]["redactedCount"], 1);
    let db_dump: String = sqlx::query_scalar(
        "SELECT COALESCE(string_agg(row_to_json(t)::text, ' '), '') FROM webhook_ingress_log t WHERE workspace_id = $1",
    )
    .bind(fx.workspace).fetch_one(&su).await.unwrap();
    let combined = format!("{resp} {raw_resp} {db_dump}");
    let raw_token = raw_url_path.trim_start_matches("/hooks/");
    for secret_canary in [
        "body-canary-7740",
        "hdr-canary-7740",
        "pw-canary-7740",
        "raw-canary-7740",
        creds.secret.as_str(),
        raw_token,
    ] {
        assert!(!combined.contains(secret_canary), "leaked {secret_canary}");
    }

    // 5) 51 rows -> returns strictly 50, newest first.
    let cap_wh = create_install(
        &http,
        &base,
        &owner,
        fx.workspace,
        fx.channel,
        "native",
        "rcpt-51",
    )
    .await;
    let cap_id: Uuid = cap_wh["installation"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    for i in 1..=51_i32 {
        sqlx::query(
            "INSERT INTO webhook_ingress_log (workspace_id, installation_id, received_at, outcome, body_bytes, redacted_count) \
             VALUES ($1, $2, now() + make_interval(secs => $3), 'accepted', $4, 0)",
        )
        .bind(fx.workspace).bind(cap_id).bind(i as f64).bind(i)
        .execute(&su).await.unwrap();
    }
    let cap_resp: Value = http
        .get(rcpt_url(&cap_id.to_string()))
        .bearer_auth(&owner)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let cap_rows = cap_resp["receipts"].as_array().unwrap();
    assert_eq!(cap_rows.len(), 50);
    assert_eq!(cap_rows[0]["bodyBytes"], 51);
    assert_eq!(cap_rows[49]["bodyBytes"], 2);
    assert!(cap_rows
        .windows(2)
        .all(|w| w[0]["receivedAtMs"].as_i64().unwrap() >= w[1]["receivedAtMs"].as_i64().unwrap()));

    // 6) Roles (5 refused -> 403) + private-channel existence hiding (outside admin == missing 404).
    for (who, tok) in [
        ("ch_admin", &ch_admin),
        ("member", &member),
        ("guest", &guest),
        ("agent", &agent_bearer),
        ("operator", &operator),
    ] {
        let r = http
            .get(rcpt_url(&creds.installation.to_string()))
            .bearer_auth(tok)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403, "{who}");
    }
    assert_eq!(
        http.get(rcpt_url(priv_id))
            .bearer_auth(&owner)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let outside_404 = error_of(
        http.get(rcpt_url(priv_id))
            .bearer_auth(&admin)
            .send()
            .await
            .unwrap(),
    )
    .await;
    let missing_404 = error_of(
        http.get(rcpt_url(&Uuid::new_v4().to_string()))
            .bearer_auth(&admin)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(outside_404.0, 404);
    assert_eq!(outside_404, missing_404);

    // 7) RLS isolation (foreign workspace GUC -> 0 rows) + CHECK/FK + role lockdown.
    let app = momo_app_pool().await;
    let foreign_rows: i64 = momo_db::with_tenant_tx(&app, stranger.workspace, move |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar::<_, i64>("SELECT count(*)::bigint FROM webhook_ingress_log")
                    .fetch_one(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .unwrap();
    assert_eq!(foreign_rows, 0);
    let own_rows: i64 = momo_db::with_tenant_tx(&app, fx.workspace, move |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar::<_, i64>("SELECT count(*)::bigint FROM webhook_ingress_log")
                    .fetch_one(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .unwrap();
    assert!(own_rows >= 59);
    for (sql, code) in [
        ("INSERT INTO webhook_ingress_log (workspace_id, installation_id, outcome, body_bytes) VALUES ($1,$2,'bogus',1)", "23514"),
        ("INSERT INTO webhook_ingress_log (workspace_id, installation_id, outcome, body_bytes) VALUES ($1,$2,'accepted',-1)", "23514"),
        ("INSERT INTO webhook_ingress_log (workspace_id, installation_id, outcome, body_bytes, redacted_count) VALUES ($1,$2,'accepted',1,-1)", "23514"),
    ] {
        let err = sqlx::query(sql).bind(fx.workspace).bind(cap_id).execute(&su).await.unwrap_err();
        assert_eq!(err.as_database_error().and_then(|e| e.code()).as_deref(), Some(code), "{sql}");
    }
    let fk_err = sqlx::query("INSERT INTO webhook_ingress_log (workspace_id, installation_id, outcome, body_bytes) VALUES ($1,$2,'accepted',1)")
        .bind(stranger.workspace).bind(cap_id).execute(&su).await.unwrap_err();
    assert_eq!(
        fk_err.as_database_error().and_then(|e| e.code()).as_deref(),
        Some("23503")
    );
}

/// #7741 (ADR-0235 D10 · D2 · O9 · S1 · ADR-0115 D1 · ADR-0229 R19/R79/R80):
/// 3-dialect rotate (`no-store`, 0 leaks), pinned 24h overlap (-1s/+1s) & 0s cut, URL change on
/// URL-secret modes, paused preservation & revoked 409, 5 refused roles + private 404, 0 cfg diff.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn rotate_three_dialects_overlap_cut_paused_roles_and_settings() {
    use chrono::{DateTime, Duration, Utc};
    use momo_webhook::{
        load_native_ingress_at as load_nat, load_url_token_ingress_at as load_tok, token_hash,
    };
    ensure_schema_and_roles();
    let (su, app) = (superuser_pool().await, momo_app_pool().await);
    let fx = seed(&su, "wh-rot").await;
    let (ws, ch) = (fx.workspace, fx.channel);
    let [adm, ch_adm, mem, gst, op, ag] = [(); 6].map(|_| Uuid::new_v4());
    let em = |id: Uuid| format!("{id}@webhook.test");
    let (s1, s2) = (Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let ag_tok = format!("momo_agent_v1.{ws}.{s1}{s2}");
    let mut ddl = String::new();
    for (id, wr, cr) in [
        (adm, "admin", ""),
        (ch_adm, "member", "admin"),
        (mem, "member", "member"),
        (gst, "guest", "member"),
        (op, "member", "member"),
    ] {
        let e = em(id);
        ddl.push_str(&format!(
            "INSERT INTO member (id,workspace_id,kind,display_name,handle) VALUES ('{id}','{ws}','human','{id}','{id}');
             INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ('{ws}','{id}','{wr}'::membership_role);
             INSERT INTO human (member_id,workspace_id,email,email_verified,password_hash) VALUES ('{id}','{ws}','{e}',true,momo_password_hash('{TEST_PASSWORD}'));"
        ));
        if !cr.is_empty() {
            ddl.push_str(&format!("INSERT INTO membership (workspace_id,channel_id,member_id,role) VALUES ('{ws}','{ch}','{id}','{cr}'::membership_role);"));
        }
    }
    let ag_h = format!("ag-{}", ag.simple());
    ddl.push_str(&format!(
        "INSERT INTO member (id,workspace_id,kind,status,display_name,handle) VALUES ('{ag}','{ws}','agent','active','{ag_h}','{ag_h}');
         INSERT INTO agent (member_id,workspace_id,model,base_url) VALUES ('{ag}','{ws}','test-model','http://127.0.0.1:9/v1');
         INSERT INTO membership (workspace_id,channel_id,member_id) VALUES ('{ws}','{ch}','{ag}');
         INSERT INTO token (workspace_id,kind,actor_member_id,subject_member_id,token_hash,scopes,label) VALUES ('{ws}','agent_bearer','{ag}',NULL,digest('{ag_tok}','sha256'),ARRAY['messages:write']::text[],'a');"
    ));
    sqlx::raw_sql(&ddl).execute(&su).await.unwrap();

    let s = AppState::new(app.clone(), TEST_JWT_SECRET.into(), DEFAULT_REALTIME_URL)
        .with_settings(momo_server::config::SettingsConfig {
            env_provider: Default::default(),
            platform_admin_emails: vec![em(op).to_ascii_lowercase()],
            environment: "local".into(),
        })
        .with_webhook(WebhookSettings {
            ingress_master_key: TEST_INGRESS_MASTER_KEY.into(),
            outbound_master_key: TEST_OUTBOUND_MASTER_KEY.into(),
            allow_development_http: false,
            doorbell_enabled: false,
            per_installation_limit: 60,
        });
    let (base, http) = (serve_state(s).await, reqwest::Client::new());
    let owner = login(&http, &base, ws, &fx.owner_email).await;
    let admin = login(&http, &base, ws, &em(adm)).await;
    let coll = format!("{base}/v1/workspaces/{ws}/webhooks");
    let rot = |tok: &str, id: &str, ov: i64| {
        let r = http.post(format!("{coll}/{id}/rotate")).bearer_auth(tok);
        let r = r.json(&json!({"overlapSeconds": ov}));
        async move { r.send().await.unwrap() }
    };
    let (mut revealed, mut ids) = (Vec::new(), Vec::new());

    for mode in ["native", "slack_compatible", "raw_json"] {
        let c0 = create_install(&http, &base, &owner, ws, ch, mode, mode).await;
        let id = c0["installation"]["id"].as_str().unwrap().to_string();
        let inst: Uuid = id.parse().unwrap();
        let k0: Uuid = c0["keyId"].as_str().unwrap().parse().unwrap();
        let fk = if mode == "native" { "secret" } else { "url" };
        let cred0 = c0[fk].as_str().unwrap().to_string();
        revealed.push(cred0.clone());

        let r1 = rot(&owner, &id, 86_400).await;
        assert_eq!(r1.status(), 200, "{mode} 24h rotate");
        assert!(
            r1.headers()["cache-control"] == "no-store" && r1.headers()["pragma"] == "no-cache"
        );
        let b1: Value = r1.json().await.unwrap();
        let k1: Uuid = b1["keyId"].as_str().unwrap().parse().unwrap();
        let cred1 = b1[fk].as_str().unwrap().to_string();
        assert!(b1["overlapSeconds"] == 86_400 && k1 != k0 && cred1 != cred0);
        if mode == "native" {
            assert_eq!(b1["url"], c0["url"]);
        } else {
            let pfx = format!("/hooks/momo_hook_v1.{ws}.");
            assert!(b1.get("secret").is_none() && cred1.starts_with(&pfx));
        }
        revealed.push(cred1.clone());

        let q = "SELECT k.valid_until, a.created_at FROM webhook_secret_key k \
            JOIN audit_log a ON a.workspace_id = k.workspace_id AND a.action = 'webhook.rotated' \
             AND a.target_id = k.installation_id AND a.detail->>'key_id' = $2 WHERE k.id = $1";
        let q = sqlx::query(q).bind(k0).bind(k1.to_string());
        let row = q.fetch_one(&su).await.unwrap();
        let (until, at): (DateTime<Utc>, DateTime<Utc>) = (row.get(0), row.get(1));
        assert_eq!(until - at, Duration::seconds(86_400), "{mode}");
        let (t_in, t_out) = (
            Some(until - Duration::seconds(1)),
            Some(until + Duration::seconds(1)),
        );
        let h0 = token_hash(cred0.trim_start_matches("/hooks/"));
        let h1 = token_hash(cred1.trim_start_matches("/hooks/"));
        let tx = momo_db::with_tenant_tx(&app, ws, move |c| {
            Box::pin(async move {
                if mode == "native" {
                    let a = load_nat(c, ws, inst, k0, t_in).await?.is_some();
                    let b = load_nat(c, ws, inst, k0, t_out).await?.is_some();
                    let d = load_nat(c, ws, inst, k1, t_out).await?.is_some();
                    Ok((a, b, d))
                } else {
                    let a = load_tok(c, ws, &h0, t_in).await?.is_some();
                    let b = load_tok(c, ws, &h0, t_out).await?.is_some();
                    let d = load_tok(c, ws, &h1, t_out).await?.is_some();
                    Ok((a, b, d))
                }
            })
        });
        assert_eq!(tx.await.unwrap(), (true, false, true), "{mode} 24h -1s/+1s");

        let send = |c: &Value, tag: &str| {
            let (http, base, c) = (http.clone(), base.clone(), c.clone());
            let body = format!(r#"{{"text":"{mode}-{tag}"}}"#).into_bytes();
            let did = format!("{mode}-{tag}");
            async move {
                if mode == "native" {
                    let nc = native_creds(ws, &c);
                    post_native(&http, &base, &nc, &did, unix_now(), body, None).await
                } else {
                    let u = format!("{base}{}", c["url"].as_str().unwrap());
                    let r = http.post(u).header("content-type", "application/json");
                    r.body(body).send().await.unwrap()
                }
            }
        };
        assert_eq!(send(&c0, "ov-old").await.status(), 201);
        assert_eq!(send(&b1, "ov-new").await.status(), 201);
        let exp = "UPDATE webhook_secret_key SET valid_from = now() - interval '86401 seconds', \
                   valid_until = now() - interval '1 second' WHERE id = $1";
        sqlx::query(exp).bind(k0).execute(&su).await.unwrap();
        let m0 = channel_message_count(&su, ch).await;
        let e0 = error_of(send(&c0, "ov-exp").await).await;
        assert!(e0 == (404, UNKNOWN.into()) && channel_message_count(&su, ch).await == m0);

        let b2: Value = rot(&owner, &id, 0).await.json().await.unwrap();
        assert!(b2["overlapSeconds"] == 0 && (mode == "native" || b2["url"] != b1["url"]));
        revealed.push(b2[fk].as_str().unwrap().to_string());
        let m1 = channel_message_count(&su, ch).await;
        let e1 = error_of(send(&b1, "cut-old").await).await;
        assert!(e1 == (404, UNKNOWN.into()) && channel_message_count(&su, ch).await == m1);
        assert_eq!(send(&b2, "cut-new").await.status(), 201);
        ids.push(id);
    }

    let tid = &ids[0];
    let body = json!({
        "assignedAgentId": ag, "automationStage": "notify_only", "ingressStatus": "paused",
        "automationPaused": true, "signalType": "feedback", "signalSeverity": "urgent",
        "groupKeyPath": ["ticket", "id"],
    });
    let p_req = http.patch(format!("{coll}/{tid}")).bearer_auth(&owner);
    let patched: Value = p_req
        .json(&body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    sqlx::query(
        "UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1::uuid",
    )
    .bind(tid)
    .execute(&su)
    .await
    .unwrap();
    let cfg_sql = "SELECT row_to_json(t)::text FROM (SELECT assigned_agent_id,automation_stage,ingress_status,automation_paused,signal_type,signal_severity,group_key_path FROM webhook_installation WHERE id=$1::uuid) t";
    let q_cfg = || sqlx::query_scalar::<_, String>(cfg_sql).bind(tid);
    let before = q_cfg().fetch_one(&su).await.unwrap();
    let rp: Value = rot(&owner, tid, 86_400).await.json().await.unwrap();
    let dto = &rp["installation"];
    assert!(dto["ingressStatus"] == "paused" && dto["assignedAgentId"] == ag.to_string());
    assert!(
        dto["automationStage"] == "open_work" && q_cfg().fetch_one(&su).await.unwrap() == before
    );
    let (m2, pnc) = (channel_message_count(&su, ch).await, native_creds(ws, &rp));
    let p_raw = br#"{"text":"no"}"#.to_vec();
    let pe =
        error_of(post_native(&http, &base, &pnc, "p-rot", unix_now(), p_raw, None).await).await;
    assert!(
        pe == (404, "webhook address is not receiving".into())
            && channel_message_count(&su, ch).await == m2
    );
    revealed.push(pnc.secret);

    let priv_ch = seed_room(&su, &fx, "private", None).await;
    let priv_c = create_install(&http, &base, &owner, ws, priv_ch, "raw_json", "priv").await;
    let priv_id = priv_c["installation"]["id"].as_str().unwrap().to_string();
    let k_sql = "SELECT count(*)::bigint FROM webhook_secret_key WHERE workspace_id = $1";
    let q_k = || sqlx::query_scalar::<_, i64>(k_sql).bind(ws);
    let k0_cnt = q_k().fetch_one(&su).await.unwrap();
    for (who, tok) in [
        ("ch_admin", login(&http, &base, ws, &em(ch_adm)).await),
        ("member", login(&http, &base, ws, &em(mem)).await),
        ("guest", login(&http, &base, ws, &em(gst)).await),
        ("agent", ag_tok),
        ("operator", login(&http, &base, ws, &em(op)).await),
    ] {
        assert_eq!(rot(&tok, tid, 0).await.status(), 403, "{who}");
    }
    let miss = error_of(rot(&admin, &Uuid::new_v4().to_string(), 0).await).await;
    assert!(miss.0 == 404 && error_of(rot(&admin, &priv_id, 0).await).await == miss);
    assert_eq!(q_k().fetch_one(&su).await.unwrap(), k0_cnt);
    assert_eq!(rot(&admin, &ids[1], 0).await.status(), 200);
    sit(&su, ws, priv_ch, adm).await;
    assert_eq!(rot(&admin, &priv_id, 0).await.status(), 200);

    let d_req = http.delete(format!("{coll}/{tid}")).bearer_auth(&owner);
    let rev_body: Value = d_req.send().await.unwrap().json().await.unwrap();
    assert_eq!(rot(&owner, tid, 0).await.status(), 409);
    let l_req = http.get(&coll).bearer_auth(&owner);
    let listed = l_req.send().await.unwrap().text().await.unwrap();
    let leak_sql = "SELECT detail::text FROM audit_log WHERE workspace_id=$1 UNION ALL SELECT COALESCE(secret_ref,'') || ' ' || COALESCE(token_hash,'') FROM webhook_secret_key WHERE workspace_id=$1";
    let q_leak = sqlx::query_scalar::<_, String>(leak_sql).bind(ws);
    let rows = q_leak.fetch_all(&su).await.unwrap();
    let hay = format!("{listed}\n{patched}\n{rev_body}\n{}", rows.join(" "));
    for s in &revealed {
        let raw = s.trim_start_matches("/hooks/");
        assert!(!hay.contains(s.as_str()) && !hay.contains(raw), "leak");
    }
}

/// #7754 (ADR-0115 증보 1 · ADR-0235 D2/D10 · O9 · ADR-0229 R19/R79/R80):
/// Test signal posts server-marked message + `outcome=test` log, creates 0 work/runs/PRs even on
/// `pull_request` (with positive control creating 1 run), rejects forged external markers, blocks
/// paused/revoked & 5 non-admin roles & outside private-channel admin (404), returns safe request
/// examples, and does not consume per-installation ingress rate limits or signal run counts.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn webhook_test_signal_posts_marked_message_skips_runs_enforces_roles_and_limits() {
    use momo_server::routes::webhook_ingress::{
        signal_run_for_signal_in_tx, SignalDispatchRuntime, SignalMessageContext,
    };
    use momo_webhook::{
        count_signal_runs, AddressGateState, AutomationStage, IngressStatus, PostOnlyReason,
        RemainingChecks, SignalAddress, SignalDispatch,
    };
    ensure_schema_and_roles();
    let (su, app) = (superuser_pool().await, momo_app_pool().await);
    let fx = seed(&su, "wh-test").await;
    let (ws, ch) = (fx.workspace, fx.channel);
    let owner_id: Uuid = sqlx::query_scalar(
        "SELECT member_id FROM workspace_membership WHERE workspace_id = $1 AND role = 'owner'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    sit(&su, ws, ch, owner_id).await;
    let [adm, ch_adm, mem, gst, op, ag] = [(); 6].map(|_| Uuid::new_v4());
    let em = |id: Uuid| format!("{id}@webhook.test");
    let ag_tok = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let mut ddl = String::new();
    for (id, wr, cr) in [
        (adm, "admin", "member"),
        (ch_adm, "member", "admin"),
        (mem, "member", "member"),
        (gst, "guest", "member"),
        (op, "member", "member"),
    ] {
        let e = em(id);
        ddl.push_str(&format!(
            "INSERT INTO member (id,workspace_id,kind,display_name,handle) VALUES ('{id}','{ws}','human','{id}','{id}');
             INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ('{ws}','{id}','{wr}'::membership_role);
             INSERT INTO human (member_id,workspace_id,email,email_verified,password_hash) VALUES ('{id}','{ws}','{e}',true,momo_password_hash('{TEST_PASSWORD}'));
             INSERT INTO membership (workspace_id,channel_id,member_id,role) VALUES ('{ws}','{ch}','{id}','{cr}'::membership_role);"
        ));
    }
    let ag_h = format!("ag-{}", ag.simple());
    ddl.push_str(&format!(
        "INSERT INTO member (id,workspace_id,kind,status,display_name,handle) VALUES ('{ag}','{ws}','agent','active','{ag_h}','{ag_h}');
         INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ('{ws}','{ag}','member');
         INSERT INTO agent (member_id,workspace_id,model,base_url,owner_human_id,config,max_concurrent_runs)
           VALUES ('{ag}','{ws}','test-model','http://127.0.0.1:9/v1','{owner_id}','{{}}',4);
         INSERT INTO agent_profile (agent_member_id,workspace_id,updated_by,paused) VALUES ('{ag}','{ws}','{owner_id}',false);
         INSERT INTO membership (workspace_id,channel_id,member_id) VALUES ('{ws}','{ch}','{ag}');
         INSERT INTO token (workspace_id,kind,actor_member_id,subject_member_id,token_hash,scopes,label)
           VALUES ('{ws}','agent_bearer','{ag}',NULL,digest('{ag_tok}','sha256'),ARRAY['messages:write']::text[],'a');"
    ));
    sqlx::raw_sql(&ddl).execute(&su).await.unwrap();

    let s = AppState::new(app.clone(), TEST_JWT_SECRET.into(), DEFAULT_REALTIME_URL)
        .with_settings(momo_server::config::SettingsConfig {
            env_provider: Default::default(),
            platform_admin_emails: vec![em(op).to_ascii_lowercase()],
            environment: "local".into(),
        })
        .with_webhook(WebhookSettings {
            ingress_master_key: TEST_INGRESS_MASTER_KEY.into(),
            outbound_master_key: TEST_OUTBOUND_MASTER_KEY.into(),
            allow_development_http: false,
            doorbell_enabled: false,
            per_installation_limit: 2,
        });
    let (base, http) = (serve_state(s).await, reqwest::Client::new());
    let owner = login(&http, &base, ws, &fx.owner_email).await;
    let admin = login(&http, &base, ws, &em(adm)).await;
    let coll = format!("{base}/v1/workspaces/{ws}/webhooks");
    let send_t = |tok: &str, id: &str| {
        let r = http.post(format!("{coll}/{id}/test")).bearer_auth(tok);
        async move { r.send().await.unwrap() }
    };

    // 1) All 3 modes: test-marked message + `outcome=test` log + safe requestExample (0 secrets).
    let mut created = Vec::new();
    for mode in ["native", "slack_compatible", "raw_json"] {
        let c = create_install(&http, &base, &owner, ws, ch, mode, mode).await;
        let id = c["installation"]["id"].as_str().unwrap().to_string();
        let resp = send_t(&owner, &id).await;
        assert_eq!(resp.status(), 201, "{mode}");
        let body: Value = resp.json().await.unwrap();
        let raw_txt = body.to_string();
        if let Some(sec) = c["secret"].as_str() {
            assert!(!raw_txt.contains(sec));
        }
        if mode != "native" {
            let tok = c["url"].as_str().unwrap().trim_start_matches("/hooks/");
            assert!(
                !raw_txt.contains(tok)
                    && body["requestExample"]["path"] == "/hooks/<webhook-token>"
            );
        } else {
            assert!(body["requestExample"]["headers"]
                .get("X-Momo-Signature")
                .is_some());
        }
        let msg_id: Uuid = body["messageId"].as_str().unwrap().parse().unwrap();
        let marked: Option<bool> = sqlx::query_scalar(
            "SELECT (props->>'webhook_test')::bool FROM message WHERE workspace_id=$1 AND id=$2",
        )
        .bind(ws)
        .bind(msg_id)
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(marked, Some(true), "{mode} message marker");
        let rcpts: Value = http
            .get(format!("{coll}/{id}/receipts"))
            .bearer_auth(&owner)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(rcpts["receipts"][0]["outcome"], "test");
        created.push((mode, c, id));
    }

    // 2) Assign agent + pull_request stage: HTTP test creates 0 work/runs/jobs/PRs.
    let nat_creds = native_creds(ws, &created[0].1);
    let nat_id = &created[0].2;
    sqlx::query("UPDATE webhook_installation SET assigned_agent_id=$2, automation_stage='pull_request' WHERE id=$1")
        .bind(nat_creds.installation).bind(ag).execute(&su).await.unwrap();
    let pr_resp: Value = send_t(&admin, nat_id).await.json().await.unwrap();
    let pr_msg: Uuid = pr_resp["messageId"].as_str().unwrap().parse().unwrap();
    let pr_seq = pr_resp["seq"].as_i64().unwrap();
    for (name, sql) in [
        (
            "work_item",
            "SELECT count(*)::bigint FROM work_item WHERE workspace_id=$1",
        ),
        (
            "agent_run",
            "SELECT count(*)::bigint FROM agent_run WHERE workspace_id=$1",
        ),
        (
            "outbox(agent_job)",
            "SELECT count(*)::bigint FROM outbox WHERE workspace_id=$1 AND kind='agent_job'",
        ),
        (
            "github_gate_job",
            "SELECT count(*)::bigint FROM github_gate_job WHERE workspace_id=$1",
        ),
        (
            "signal_state",
            "SELECT count(*)::bigint FROM signal_state WHERE workspace_id=$1",
        ),
    ] {
        let cnt: i64 = sqlx::query_scalar(sql)
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
        assert_eq!(cnt, 0, "{name} must stay 0 after test signal");
    }

    // 3) Positive vs negative control on `pull_request` with ALL_OPEN: test creates 0 runs, normal creates 1.
    let author_id: Uuid =
        sqlx::query_scalar("SELECT author_member_id FROM webhook_installation WHERE id=$1")
            .bind(nat_creds.installation)
            .fetch_one(&su)
            .await
            .unwrap();
    let pr_state = AddressGateState {
        ingress_status: IngressStatus::Active,
        automation_paused: false,
        assigned_agent_id: Some(ag),
        automation_stage: AutomationStage::PullRequest,
    };
    let all_open = RemainingChecks {
        assignee_person_valid: true,
        execution_site_confirmed: true,
        switches_on: true,
        group_idle: true,
    };
    let rt = SignalDispatchRuntime {
        gateway_enabled: false,
        hosted_delivery_enabled: false,
        context_max_messages: 20,
        instance_id: None,
    };
    let at = SignalAddress {
        workspace_id: ws,
        address_id: nat_creds.installation,
        channel_id: ch,
    };
    let rt_test = rt.clone();
    let test_d = momo_db::with_tenant_tx(&app, ws, move |conn| {
        let rt = rt_test.clone();
        Box::pin(async move {
            signal_run_for_signal_in_tx(
                conn,
                at,
                SignalMessageContext {
                    signal_id: Uuid::new_v4(),
                    message_id: pr_msg,
                    message_seq: pr_seq,
                    author_member_id: author_id,
                    body: "test",
                    hlc_ts: 1,
                    group_key: "g-t",
                    self_reentry: false,
                },
                &pr_state,
                all_open,
                &rt,
                true,
            )
            .await
        })
    })
    .await
    .unwrap();
    assert_eq!(test_d, SignalDispatch::PostOnly(PostOnlyReason::TestSignal));
    let runs_after_test: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM agent_run WHERE workspace_id=$1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    let jobs_after_test: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM outbox WHERE workspace_id=$1 AND kind='agent_job'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(runs_after_test, 0, "test signal must create 0 runs");
    assert_eq!(jobs_after_test, 0, "test signal must create 0 agent_jobs");

    let norm_d = momo_db::with_tenant_tx(&app, ws, move |conn| {
        let rt = rt.clone();
        Box::pin(async move {
            signal_run_for_signal_in_tx(
                conn,
                at,
                SignalMessageContext {
                    signal_id: Uuid::new_v4(),
                    message_id: pr_msg,
                    message_seq: pr_seq,
                    author_member_id: author_id,
                    body: "live",
                    hlc_ts: 2,
                    group_key: "g-l",
                    self_reentry: false,
                },
                &pr_state,
                all_open,
                &rt,
                false,
            )
            .await
        })
    })
    .await
    .unwrap();
    assert!(
        matches!(norm_d, SignalDispatch::CreateRun { agent_member_id, .. } if agent_member_id == ag)
    );
    let runs_after: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM agent_run WHERE workspace_id=$1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    let jobs_after: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM outbox WHERE workspace_id=$1 AND kind='agent_job'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(runs_after, 1, "only positive control creates 1 run");
    assert_eq!(jobs_after, 1, "only positive control creates 1 agent_job");

    // 4) Forged external `webhook_test` marker is stripped and logged as `accepted`, not `test`.
    let raw_url = format!("{base}{}", created[2].1["url"].as_str().unwrap());
    let forged: Value = http
        .post(&raw_url)
        .header("content-type", "application/json")
        .body(br#"{"webhook_test":true,"text":"ext"}"#.to_vec())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let f_msg: Uuid = forged["messageId"].as_str().unwrap().parse().unwrap();
    let f_mark: Option<String> =
        sqlx::query_scalar("SELECT props->>'webhook_test' FROM message WHERE id=$1")
            .bind(f_msg)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(f_mark.is_none(), "external body cannot forge webhook_test");
    let raw_rcpts: Value = http
        .get(format!("{coll}/{}/receipts", created[2].2))
        .bearer_auth(&owner)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(raw_rcpts["receipts"][0]["outcome"], "accepted");

    // 5) 10 test sends do not consume per-installation rate limit (limit=2) or signal run counts.
    let runs_before = momo_db::with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { count_signal_runs(conn, ws, nat_creds.installation, ag).await })
    })
    .await
    .unwrap();
    for _ in 0..10 {
        assert_eq!(send_t(&owner, nat_id).await.status(), 201);
    }
    let runs_after_10 = momo_db::with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { count_signal_runs(conn, ws, nat_creds.installation, ag).await })
    })
    .await
    .unwrap();
    assert_eq!(runs_after_10, runs_before);
    let live_res = post_native(
        &http,
        &base,
        &nat_creds,
        "after-10-tests",
        unix_now(),
        br#"{"text":"ok"}"#.to_vec(),
        None,
    )
    .await;
    assert_eq!(
        live_res.status(),
        201,
        "10 test sends must not exhaust ingress rate limit"
    );

    // 6) Roles (5 refused -> 403, 0 msgs) + private channel outside admin -> 404 == missing.
    let priv_ch = seed_room(&su, &fx, "private", None).await;
    let priv_c = create_install(&http, &base, &owner, ws, priv_ch, "native", "priv-t").await;
    let priv_id = priv_c["installation"]["id"].as_str().unwrap();
    let m_before = channel_message_count(&su, ch).await;
    for (who, tok) in [
        ("ch_admin", login(&http, &base, ws, &em(ch_adm)).await),
        ("member", login(&http, &base, ws, &em(mem)).await),
        ("guest", login(&http, &base, ws, &em(gst)).await),
        ("agent", ag_tok),
        ("operator", login(&http, &base, ws, &em(op)).await),
    ] {
        assert_eq!(send_t(&tok, nat_id).await.status(), 403, "{who}");
    }
    assert_eq!(channel_message_count(&su, ch).await, m_before);
    let miss = error_of(send_t(&admin, &Uuid::new_v4().to_string()).await).await;
    assert_eq!(miss.0, 404);
    assert_eq!(error_of(send_t(&admin, priv_id).await).await, miss);
    assert_eq!(channel_message_count(&su, priv_ch).await, 0);

    // 7) Paused & revoked addresses reject test signal (409) with 0 messages.
    assert_eq!(
        http.patch(format!("{coll}/{nat_id}"))
            .bearer_auth(&owner)
            .json(&json!({"ingressStatus":"paused"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(send_t(&owner, nat_id).await.status(), 409);
    assert_eq!(
        http.delete(format!("{coll}/{nat_id}"))
            .bearer_auth(&owner)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(send_t(&owner, nat_id).await.status(), 409);
    assert_eq!(channel_message_count(&su, ch).await, m_before);
}

/// #7826 (ADR-0231 D5·D6 · ADR-0115 증보 1 · ADR-0235 D2): confidential channels block new
/// addresses, pre-transition/overlap/test deliveries, and signal dispatch with 0 writes/leaks.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn confidential_channel_blocks_new_existing_rotated_test_and_leaks() {
    use momo_webhook::{
        decide_signal_job_in_tx, AddressGateState, AutomationStage, IngressStatus, RemainingChecks,
        SignalAddress, SignalCheck, SignalDispatch,
    };
    ensure_schema_and_roles();
    let (su, app) = (superuser_pool().await, momo_app_pool().await);
    let (fx, other) = (seed(&su, "wh-conf-a").await, seed(&su, "wh-conf-b").await);
    let (ws, ch_norm, ows) = (fx.workspace, fx.channel, other.workspace);
    let [adm, mem, gst, ag, cpub, cpriv, priv_ch, arch, pre, rev] =
        [(); 10].map(|_| Uuid::new_v4());
    let em = |id: Uuid| format!("{id}@webhook.test");
    let oconf = seed_room(&su, &other, "public", None).await;
    let (s_pub, s_priv, s_pre) = ("conf-pub-7826", "conf-priv-7826", "conf-pre-7826");
    let ddl = format!(
        "INSERT INTO member (id,workspace_id,kind,status,display_name,handle) VALUES ('{adm}','{ws}','human','active','{adm}','{adm}'),('{mem}','{ws}','human','active','{mem}','{mem}'),('{gst}','{ws}','human','active','{gst}','{gst}'),('{ag}','{ws}','agent','active','ag-7826','ag-7826');
         INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ('{ws}','{adm}','admin'),('{ws}','{mem}','member'),('{ws}','{gst}','guest');
         INSERT INTO human (member_id,workspace_id,email,email_verified,password_hash) VALUES ('{adm}','{ws}','{}',true,momo_password_hash('{TEST_PASSWORD}')),('{mem}','{ws}','{}',true,momo_password_hash('{TEST_PASSWORD}')),('{gst}','{ws}','{}',true,momo_password_hash('{TEST_PASSWORD}'));
         INSERT INTO agent (member_id,workspace_id,model,base_url) VALUES ('{ag}','{ws}','test-model','http://127.0.0.1:9/v1');
         WITH ow AS (SELECT member_id AS id FROM workspace_membership WHERE workspace_id='{ws}' AND role='owner' LIMIT 1)
         INSERT INTO channel (id,workspace_id,kind,name,archived_at,created_by) SELECT v.id,'{ws}',v.k::channel_kind,v.n,v.a,ow.id FROM ow, (VALUES ('{cpub}'::uuid,'public','{s_pub}',NULL::timestamptz),('{cpriv}'::uuid,'private','{s_priv}',NULL),('{priv_ch}'::uuid,'private','priv-reg',NULL),('{arch}'::uuid,'public','arch-ch',now()),('{pre}'::uuid,'public','{s_pre}',NULL),('{rev}'::uuid,'private','rev-ch',NULL)) v(id,k,n,a);
         INSERT INTO channel_seq (channel_id,workspace_id,last_seq) VALUES ('{cpub}','{ws}',0),('{cpriv}','{ws}',0),('{priv_ch}','{ws}',0),('{arch}','{ws}',0),('{pre}','{ws}',0),('{rev}','{ws}',0);
         INSERT INTO membership (workspace_id,channel_id,member_id) SELECT '{ws}',c.id,wm.member_id FROM channel c JOIN workspace_membership wm ON wm.workspace_id=c.workspace_id AND wm.role='owner' WHERE c.id IN ('{cpub}','{cpriv}','{priv_ch}','{arch}','{pre}','{rev}') UNION ALL VALUES ('{ws}'::uuid,'{cpriv}'::uuid,'{adm}'::uuid),('{ws}','{cpriv}','{mem}'),('{ws}','{cpub}','{mem}'),('{ws}','{cpub}','{gst}'),('{ws}','{ch_norm}','{mem}'),('{ws}','{ch_norm}','{gst}'),('{ws}','{pre}','{ag}');
         INSERT INTO channel_file_policy (workspace_id,channel_id,export_scope,content_read_ceiling,is_confidential,organize_mode) VALUES ('{ws}','{cpub}','channel_only','none',true,'on_ask'),('{ws}','{cpriv}','channel_only','none',true,'on_ask'),('{ows}','{oconf}','channel_only','none',true,'on_ask');",
        em(adm), em(mem), em(gst)
    );
    sqlx::raw_sql(&ddl).execute(&su).await.unwrap();

    let (base, http) = (start_server(app.clone(), 60).await, reqwest::Client::new());
    let owner = login(&http, &base, ws, &fx.owner_email).await;
    let admin = login(&http, &base, ws, &em(adm)).await;
    let member = login(&http, &base, ws, &em(mem)).await;
    let guest = login(&http, &base, ws, &em(gst)).await;
    let o_owner = login(&http, &base, ows, &other.owner_email).await;
    let coll = format!("{base}/v1/workspaces/{ws}/webhooks");
    let mut refusals: Vec<String> = Vec::new();
    let cnt = |q: String| {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, i64>(&q)
                .fetch_one(&su)
                .await
                .unwrap()
        }
    };
    let go = |rb: reqwest::RequestBuilder| async move {
        let r = rb.send().await.unwrap();
        (r.status().as_u16(), r.text().await.unwrap())
    };
    let mk = |t: &str, c: Uuid| {
        http.post(&coll)
            .bearer_auth(t)
            .json(&json!({"channelId": c, "mode": "native", "label": "n"}))
    };
    let rot_req = |id: &str, t: &str, ov: i64| {
        http.post(format!("{coll}/{id}/rotate"))
            .bearer_auth(t)
            .json(&json!({"overlapSeconds": ov}))
    };

    // 1) Normal positive control + confidential/guest/outside-private/archived/cross-ws refusals.
    let norm = create_install(&http, &base, &admin, ws, ch_norm, "native", "ok").await;
    let nc_ok = native_creds(ws, &norm);
    let ok_b = br#"{"text":"ok"}"#.to_vec();
    let ok = post_native(&http, &base, &nc_ok, "p1", unix_now(), ok_b, None).await;
    assert_eq!(ok.status(), 201);
    let ok_v: Value = ok.json().await.unwrap();
    let mid: Uuid = ok_v["messageId"].as_str().unwrap().parse().unwrap();
    assert_eq!(channel_message_count(&su, ch_norm).await, 1);
    assert_eq!(broadcast_count(&su, ch_norm, mid).await, 1);

    let (ms, miss) = go(mk(&owner, Uuid::new_v4())).await;
    assert_eq!(ms, 404);
    let iq = format!("SELECT count(*)::bigint FROM webhook_installation WHERE workspace_id='{ws}'");
    let cnt0 = cnt(iq.clone()).await;
    for (t, chs) in [
        (&owner, &[cpub, cpriv, arch, oconf][..]),
        (&admin, &[cpub, cpriv, priv_ch][..]),
    ] {
        for &c in chs {
            let (st, txt) = go(mk(t, c)).await;
            assert!(st == 404 && txt == miss);
            refusals.push(txt);
        }
    }
    for (t, chs) in [(&member, [cpub, cpriv]), (&guest, [ch_norm, cpub])] {
        for c in chs {
            let (st, txt) = go(mk(t, c)).await;
            assert_eq!(st, 403);
            refusals.push(txt);
        }
    }
    assert_eq!(cnt(iq).await, cnt0);

    // 2) Pre-transition (+ 24h overlap rotation) -> confidential -> duplicate/overlap/test/dispatch = 0.
    let n0 = create_install(&http, &base, &owner, ws, pre, "native", "pn").await;
    let r0 = create_install(&http, &base, &owner, ws, pre, "raw_json", "pu").await;
    let nid = n0["installation"]["id"].as_str().unwrap().to_string();
    let uid = r0["installation"]["id"].as_str().unwrap().to_string();
    let n1: Value = serde_json::from_str(&go(rot_req(&nid, &owner, 86_400)).await.1).unwrap();
    let r1: Value = serde_json::from_str(&go(rot_req(&uid, &owner, 86_400)).await.1).unwrap();
    let (nc0, nc1) = (native_creds(ws, &n0), native_creds(ws, &n1));
    let (u0, u1) = (r0["url"].as_str().unwrap(), r1["url"].as_str().unwrap());
    let flip = format!("UPDATE webhook_installation SET assigned_agent_id='{ag}',automation_stage='open_work' WHERE id='{nid}'; INSERT INTO channel_file_policy (workspace_id,channel_id,export_scope,content_read_ceiling,is_confidential,organize_mode) VALUES ('{ws}','{pre}','channel_only','none',true,'on_ask');");
    sqlx::raw_sql(&flip).execute(&su).await.unwrap();

    let marker = "body-sentinel-7826";
    let payload = format!(r#"{{"text":"{marker}"}}"#).into_bytes();
    for _ in 1..=2 {
        for (c, d) in [(&nc1, "dup-nat"), (&nc0, "dup-old")] {
            let r = post_native(&http, &base, c, d, unix_now(), payload.clone(), None).await;
            let (st, t) = (r.status().as_u16(), r.text().await.unwrap());
            assert!(st == 404 && t.contains("webhook channel is not provisioned"));
            refusals.push(t);
        }
        for p in [&u1, &u0] {
            let rb = http.post(format!("{base}{p}")).body(payload.clone());
            let (st, t) = go(rb.header("content-type", "application/json")).await;
            assert!(st == 404 && t.contains("webhook channel is not provisioned"));
            refusals.push(t);
        }
    }
    for id in [&nid, &uid] {
        let (st, t) = go(http.post(format!("{coll}/{id}/test")).bearer_auth(&owner)).await;
        assert_eq!(st, 404);
        refusals.push(t);
    }
    let disp = momo_db::with_tenant_tx(&app, ws, move |c| {
        Box::pin(async move {
            let at = SignalAddress {
                workspace_id: ws,
                address_id: nc0.installation,
                channel_id: pre,
            };
            let st = AddressGateState {
                ingress_status: IngressStatus::Active,
                automation_paused: false,
                assigned_agent_id: Some(ag),
                automation_stage: AutomationStage::OpenWork,
            };
            let rem = RemainingChecks {
                assignee_person_valid: true,
                execution_site_confirmed: true,
                switches_on: true,
                group_idle: true,
            };
            decide_signal_job_in_tx(c, at, &st, rem).await
        })
    });
    assert_eq!(
        disp.await.unwrap(),
        SignalDispatch::Blocked(SignalCheck::ChannelClosed)
    );
    let pre_q = format!("SELECT ((SELECT count(*) FROM message WHERE channel_id='{pre}') + (SELECT count(*) FROM outbox WHERE workspace_id='{ws}' AND (partition_key='{pre}' OR kind='agent_job')) + (SELECT count(*) FROM agent_run WHERE workspace_id='{ws}') + (SELECT count(*) FROM webhook_receipt WHERE installation_id IN ('{nid}','{uid}')) + (SELECT last_seq FROM channel_seq WHERE channel_id='{pre}'))::bigint");
    assert_eq!(cnt(pre_q).await, 0);

    // Authority revocation (DELETE revoke + private author removal) before duplicate delivery -> 0 writes.
    let rc_v = create_install(&http, &base, &owner, ws, rev, "native", "rev").await;
    let lc_v = create_install(&http, &base, &owner, ws, rev, "native", "left").await;
    let rid = rc_v["installation"]["id"].as_str().unwrap();
    let lid = lc_v["installation"]["id"].as_str().unwrap();
    let lauth = lc_v["installation"]["authorMemberId"].as_str().unwrap();
    let del_r = http.delete(format!("{coll}/{rid}")).bearer_auth(&owner);
    assert_eq!(go(del_r).await.0, 200);
    let leave = format!("UPDATE membership SET left_at=now() WHERE workspace_id='{ws}' AND channel_id='{rev}' AND member_id='{lauth}';");
    sqlx::raw_sql(&leave).execute(&su).await.unwrap();
    let (rc, lc) = (native_creds(ws, &rc_v), native_creds(ws, &lc_v));
    for _ in 1..=2 {
        for (c, d) in [(&rc, "rev-d"), (&lc, "left-d")] {
            let r = post_native(&http, &base, c, d, unix_now(), payload.clone(), None).await;
            assert_eq!(r.status(), 404);
        }
    }
    let rev_q = format!("SELECT ((SELECT count(*) FROM message WHERE channel_id='{rev}') + (SELECT count(*) FROM outbox WHERE workspace_id='{ws}' AND partition_key='{rev}') + (SELECT count(*) FROM webhook_receipt WHERE installation_id IN ('{rid}','{lid}')))::bigint");
    assert_eq!(cnt(rev_q).await, 0);

    // 3) Cross-workspace isolation, management scope unchanged, and 0 secret/channel/body leakage.
    let b_ok = create_install(&http, &base, &o_owner, ows, other.channel, "native", "b").await;
    let b_nc = native_creds(ows, &b_ok);
    let b_b = br#"{"text":"b"}"#.to_vec();
    let b_r = post_native(&http, &base, &b_nc, "b1", unix_now(), b_b, None).await;
    assert_eq!(b_r.status(), 201);
    let rls = momo_db::with_tenant_tx(&app, ows, move |c| {
        Box::pin(async move {
            let q = "SELECT count(*)::bigint FROM channel_file_policy WHERE channel_id=$1";
            Ok(sqlx::query_scalar::<_, i64>(q)
                .bind(pre)
                .fetch_one(&mut *c)
                .await?)
        })
    });
    assert_eq!(rls.await.unwrap(), 0);

    let pc = create_install(&http, &base, &owner, ws, priv_ch, "native", "priv").await;
    let pid = pc["installation"]["id"].as_str().unwrap();
    let (_, list_s) = go(http.get(&coll).bearer_auth(&owner)).await;
    assert!(!list_s.contains(&nid) && !list_s.contains(&uid) && list_s.contains(pid));
    for (id, t, w) in [(nid.as_str(), &owner, 404), (pid, &admin, 404)] {
        let (s1, t1) = go(rot_req(id, t, 0)).await;
        let (s2, t2) = go(http.delete(format!("{coll}/{id}")).bearer_auth(t)).await;
        assert_eq!((s1, s2), (w, w));
        refusals.extend([t1, t2]);
    }
    for t in [&member, &guest] {
        let (s0, t0) = go(http.get(&coll).bearer_auth(t)).await;
        let (s1, t1) = go(rot_req(&nid, t, 0)).await;
        let (s2, t2) = go(http.delete(format!("{coll}/{nid}")).bearer_auth(t)).await;
        assert_eq!((s0, s1, s2), (403, 403, 403));
        refusals.extend([t0, t1, t2]);
    }
    let log_q = format!("SELECT COALESCE(string_agg(x,' '),'') FROM (SELECT detail::text AS x FROM audit_log WHERE workspace_id='{ws}' UNION ALL SELECT row_to_json(t)::text FROM webhook_ingress_log t WHERE workspace_id='{ws}' UNION ALL SELECT payload_json::text FROM webhook_raw_payload WHERE workspace_id='{ws}') s");
    let db_hay: String = sqlx::query_scalar(&log_q).fetch_one(&su).await.unwrap();
    let hay = format!("{}\n{db_hay}", refusals.join("\n"));
    for n in [s_pub, s_priv, s_pre, marker, &nc0.secret, &nc1.secret] {
        assert!(!hay.contains(n), "leaked {n}");
    }
    assert!(
        !hay.contains(u0.trim_start_matches("/hooks/"))
            && !hay.contains(u1.trim_start_matches("/hooks/"))
    );
}
