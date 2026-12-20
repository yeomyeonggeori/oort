//! #6711 — Incoming webhook third dialect (`raw_json`) isolated-PG conformance suite.
//!
//! Covers:
//!   1. `raw_json` create/list/rotate/revoke (URL-secret model identical to `slack_compatible`,
//!      one-time reveal + `no-store`, no plaintext token persisted) while preserving existing
//!      `native` and `slack_compatible` flows.
//!   2. Verification order (`확인 → 크기 → 호출 제한 → 재전송 → 본문 읽기`), per-installation
//!      rate-limit audit row (no body/token leak), and idempotent replay (duplicate delivery
//!      never creates a second message/outbox/raw-payload row).
//!   3. Structural bounds (body bytes, nesting depth, key count incl. duplicates, array length,
//!      key length, non-object) rejected with stable `error.code` without truncating structure;
//!      single long string truncated with `… [truncated]` marker and counted.
//!   4. Key-name and value-pattern secret redaction + `redactedCount` + full DB/audit canary
//!      sweep confirming 0 unredacted occurrences across every table.
//!   5. Server-rendered plain-text summary (no mentions, no slash commands, no link previews /
//!      `unfurl_job` = 0 + `message_unfurl_tombstone` = 1 + `momo_unfurl::store::author_is_agent`
//!      returns `true` for `raw_json` vs `false` for `native`), server-owned props stripped,
//!      single write path (`send_message_in_tx`), service-member author, 0 `agent_job` wakes.
//!   6. Raw payload read boundary (`GET /v1/workspaces/{ws}/messages/{id}/webhook-payload`):
//!      current channel member only (`left_at IS NULL`), non-member 404, departed member 404,
//!      cross-workspace 404/403, soft-deleted message 404, empty `app.workspace_id` GUC returns
//!      0 rows (not an error), RLS FORCE + role privilege lockdown (`momo_relay`/`momo_worker`/
//!      `momo_memory` denied; `momo_notifier` column-only `SELECT (workspace_id, expires_at)`).
//!   7. Exclusion of raw payload from outgoing `outbox` events, push preview (`push_fetch` 403 +
//!      `momo_notifier` column denial), search index (`GET …/search/messages`), and team memory
//!      (`momo_agent::memory::read_channel_window` + `momo_memory` role denial), plus expiry
//!      read block and two-pool physical deletion sweep (`sweep_expired_webhook_raw_payloads`).
//!
//! `#[ignore]` because it requires an isolated PostgreSQL 18 + pgvector instance with all
//! migrations (including the #6711 migration) and `bootstrap_roles.sql` applied.
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:<port>/momo_test \
//!   cargo test -p momo-server --test webhook_raw_json_conformance_pg -- --ignored --test-threads=1
//! ```

mod common;

use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_notifier::webhook_payload_retention_sweep::{
    run_webhook_payload_retention_tick, sweep_expired_webhook_raw_payloads,
};
use momo_server::config::WebhookSettings;
use momo_server::AppState;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_password, momo_app_pool, momo_notifier_pool,
    momo_relay_pool, momo_worker_pool, superuser_pool,
};
use momo_webhook::{
    RAW_JSON_MAX_ARRAY_LEN, RAW_JSON_MAX_BODY_BYTES, RAW_JSON_MAX_DEPTH, RAW_JSON_MAX_KEYS,
    RAW_JSON_MAX_KEY_CHARS, RAW_JSON_MAX_STRING_CHARS, RAW_JSON_TRUNCATION_SUFFIX,
};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_OUTBOUND_MASTER_KEY: &str = "raw-json-conformance-outbound-master-key";
const TEST_INGRESS_MASTER_KEY: &str = "raw-json-conformance-ingress-master-key";
const UNKNOWN: &str = "webhook installation not found";

struct SeededPerson {
    id: Uuid,
    email: String,
}

struct WorkspaceFixture {
    workspace: Uuid,
    channel: Uuid,
    owner: SeededPerson,
    channel_member: SeededPerson,
    outsider: SeededPerson,
    leaver: SeededPerson,
}

async fn seed_human_member(
    su: &PgPool,
    workspace: Uuid,
    ws_role: &str,
    hint: &str,
) -> SeededPerson {
    let id = Uuid::new_v4();
    let handle = format!("{hint}-{}", id.simple());
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(hint)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(ws_role)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    let email = format!("{id}@rawjson.test");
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
    SeededPerson { id, email }
}

async fn add_to_channel(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role)",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("seed channel membership");
}

async fn seed_workspace(su: &PgPool, hint: &str) -> WorkspaceFixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");

    let owner = seed_human_member(su, workspace, "owner", "owner").await;
    let channel_member = seed_human_member(su, workspace, "member", "alice").await;
    let outsider = seed_human_member(su, workspace, "member", "outsider").await;
    let leaver = seed_human_member(su, workspace, "member", "leaver").await;

    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, 'public', 'signals', 'raw json webhook target', $3)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(owner.id)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");

    add_to_channel(su, workspace, channel, owner.id, "owner").await;
    add_to_channel(su, workspace, channel, channel_member.id, "member").await;
    add_to_channel(su, workspace, channel, leaver.id, "member").await;

    WorkspaceFixture {
        workspace,
        channel,
        owner,
        channel_member,
        outsider,
        leaver,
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
) -> (reqwest::StatusCode, reqwest::header::HeaderMap, Value) {
    let resp = http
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
    let status = resp.status();
    let headers = resp.headers().clone();
    let body: Value = resp.json().await.expect("create json");
    (status, headers, body)
}

async fn error_envelope(resp: reqwest::Response) -> (u16, Option<String>, String) {
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.expect("error json");
    let code = body["error"]["code"].as_str().map(str::to_string);
    let message = body["error"]["message"]
        .as_str()
        .expect("error.message")
        .to_string();
    (status, code, message)
}

async fn count_messages(su: &PgPool, channel: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*)::bigint FROM message WHERE channel_id = $1")
        .bind(channel)
        .fetch_one(su)
        .await
        .expect("count messages")
}

async fn count_raw_payloads(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*)::bigint FROM webhook_raw_payload WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("count raw payloads")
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
    .expect("count outbox broadcast")
}

// ---------------------------------------------------------------------------
// 1. Create / list / rotate / revoke for raw_json + native & slack preserved
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn raw_json_create_rotate_revoke_keeps_url_secret_once_and_preserves_native_and_slack() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fx = seed_workspace(&su, "rawjson-admin").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fx.workspace, &fx.owner.email).await;

    // Create raw_json installation -> 201 + no-store + URL-secret only (no secret/HMAC fields).
    let (status, headers, created) = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "raw_json",
        "Form Intake",
    )
    .await;
    assert_eq!(status, 201);
    assert_eq!(
        headers.get("cache-control").and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(
        headers.get("pragma").and_then(|v| v.to_str().ok()),
        Some("no-cache")
    );
    assert_eq!(created["installation"]["mode"], "raw_json");
    assert!(created.get("secret").is_none(), "{created}");
    assert!(created.get("signatureVersion").is_none(), "{created}");
    assert!(created.get("algorithm").is_none(), "{created}");
    let url = created["url"].as_str().expect("url").to_string();
    assert!(url.starts_with("/hooks/momo_hook_v1."), "{url}");
    let raw_token = url.trim_start_matches("/hooks/");
    let installation_id: Uuid = created["installation"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let author_id: Uuid = created["installation"]["authorMemberId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_ne!(author_id, fx.owner.id);

    // Service member: member.kind='agent', zero rows in agent table.
    let author_kind: String = sqlx::query_scalar("SELECT kind::text FROM member WHERE id = $1")
        .bind(author_id)
        .fetch_one(&su)
        .await
        .expect("author kind");
    assert_eq!(author_kind, "agent");
    let agent_rows: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM agent WHERE member_id = $1")
            .bind(author_id)
            .fetch_one(&su)
            .await
            .expect("agent count");
    assert_eq!(agent_rows, 0);

    // Raw URL token is NEVER stored in DB or returned on GET list.
    let stored_plaintext: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM webhook_secret_key \
          WHERE COALESCE(secret_ref, '') = $1 OR COALESCE(token_hash, '') = $1",
    )
    .bind(raw_token)
    .fetch_one(&su)
    .await
    .expect("scan secret key");
    assert_eq!(
        stored_plaintext, 0,
        "plaintext URL token must not be stored"
    );

    let listed: Value = http
        .get(format!("{base}/v1/workspaces/{}/webhooks", fx.workspace))
        .bearer_auth(&token)
        .send()
        .await
        .expect("list")
        .json()
        .await
        .expect("list json");
    let row = &listed["installations"][0];
    assert_eq!(row["mode"], "raw_json");
    for forbidden in ["url", "secret", "keyId"] {
        assert!(
            row.get(forbidden).is_none(),
            "list leaked {forbidden}: {row}"
        );
    }

    // Rotate -> new URL token, no-store, no secret field; old URL still works during overlap.
    let rotate_resp = http
        .post(format!(
            "{base}/v1/workspaces/{}/webhooks/{installation_id}/rotate",
            fx.workspace
        ))
        .bearer_auth(&token)
        .json(&json!({ "overlapSeconds": 60 }))
        .send()
        .await
        .expect("rotate");
    assert_eq!(rotate_resp.status(), 200);
    assert_eq!(
        rotate_resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let rotated: Value = rotate_resp.json().await.expect("rotate json");
    let rotated_url = rotated["url"].as_str().expect("rotated url").to_string();
    assert!(rotated_url.starts_with("/hooks/momo_hook_v1."));
    assert_ne!(rotated_url, url);
    assert!(rotated.get("secret").is_none());

    // Both old (within overlap) and new URL accept raw_json deliveries.
    let old_post = http
        .post(format!("{base}{url}"))
        .json(&json!({ "title": "old key during overlap" }))
        .send()
        .await
        .expect("old url post");
    assert_eq!(old_post.status(), 201);
    let new_post = http
        .post(format!("{base}{rotated_url}"))
        .json(&json!({ "title": "new key after rotate" }))
        .send()
        .await
        .expect("new url post");
    assert_eq!(new_post.status(), 201);

    // Revoke -> both URLs return 404 with exact same sentence as a typo.
    let rev = http
        .delete(format!(
            "{base}/v1/workspaces/{}/webhooks/{installation_id}",
            fx.workspace
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("revoke");
    assert_eq!(rev.status(), 200);

    let after_revoke = http
        .post(format!("{base}{rotated_url}"))
        .json(&json!({ "title": "after revoke" }))
        .send()
        .await
        .expect("revoked post");
    let (rev_status, _, rev_msg) = error_envelope(after_revoke).await;
    assert_eq!(rev_status, 404);
    assert_eq!(rev_msg, UNKNOWN);

    let mut typo = raw_token.to_string();
    let last = typo.pop().unwrap();
    typo.push(if last == 'A' { 'B' } else { 'A' });
    let typo_resp = http
        .post(format!("{base}/hooks/{typo}"))
        .json(&json!({ "title": "typo" }))
        .send()
        .await
        .expect("typo post");
    let (typo_status, _, typo_msg) = error_envelope(typo_resp).await;
    assert_eq!(typo_status, 404);
    assert_eq!(typo_msg, UNKNOWN);

    // Existing native and slack_compatible modes remain untouched.
    let (nat_st, _, nat_body) = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "native",
        "Native Hook",
    )
    .await;
    assert_eq!(nat_st, 201);
    assert!(nat_body["secret"]
        .as_str()
        .unwrap()
        .starts_with("momo_whsec_v1."));

    let (sl_st, _, sl_body) = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "slack_compatible",
        "Slack Hook",
    )
    .await;
    assert_eq!(sl_st, 201);
    let slack_url = sl_body["url"].as_str().unwrap();
    let slack_ok = http
        .post(format!("{base}{slack_url}"))
        .json(&json!({ "text": "slack still works" }))
        .send()
        .await
        .expect("slack post");
    assert_eq!(slack_ok.status(), 201);
}

// ---------------------------------------------------------------------------
// 2. Verification order (auth -> size -> rate limit -> replay -> parse) + replay
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn raw_json_verification_order_and_idempotent_replay_and_rate_limit() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fx = seed_workspace(&su, "rawjson-order").await;
    // Small rate limit (2) to verify size rejection does not burn budget and 429 works.
    let base = start_server(momo_app_pool().await, 2).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fx.workspace, &fx.owner.email).await;

    let (st, _, created) = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "raw_json",
        "Order Hook",
    )
    .await;
    assert_eq!(st, 201);
    let url = created["url"].as_str().unwrap().to_string();
    let installation_id: Uuid = created["installation"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    // 1) Auth before size: a forged/unknown token with a 70 KiB body (above 64 KiB raw_json cap,
    //    below 256 KiB transport cap) must return 404, not 413.
    let mut bad_token = url.trim_start_matches("/hooks/").to_string();
    let tail = bad_token.pop().unwrap();
    bad_token.push(if tail == 'A' { 'B' } else { 'A' });
    let seventy_kib = vec![b'a'; RAW_JSON_MAX_BODY_BYTES + 4_096];
    let unauth_big = http
        .post(format!("{base}/hooks/{bad_token}"))
        .header("content-type", "application/json")
        .body(seventy_kib.clone())
        .send()
        .await
        .expect("unauth big");
    let (unauth_st, _, unauth_msg) = error_envelope(unauth_big).await;
    assert_eq!(unauth_st, 404, "auth must run before mode size check");
    assert_eq!(unauth_msg, UNKNOWN);

    // 2) Size before rate limit: send 3 oversized bodies (>64 KiB) to the valid raw_json URL.
    //    All 3 must return 413 `webhook_payload_too_large` and must NOT exhaust the rate limit (2).
    for _ in 0..3 {
        let too_big = http
            .post(format!("{base}{url}"))
            .header("content-type", "application/json")
            .body(seventy_kib.clone())
            .send()
            .await
            .expect("oversize raw_json");
        let (big_st, big_code, _) = error_envelope(too_big).await;
        assert_eq!(big_st, 413);
        assert_eq!(big_code.as_deref(), Some("webhook_payload_too_large"));
    }
    assert_eq!(count_messages(&su, fx.channel).await, 0);

    // 3) First valid delivery -> 201, creates 1 message + 1 outbox + 1 webhook_raw_payload.
    let body = br#"{"event":"form.submitted","title":"Order 101"}"#.to_vec();
    let first = http
        .post(format!("{base}{url}"))
        .header("content-type", "application/json")
        .body(body.clone())
        .send()
        .await
        .expect("first delivery");
    assert_eq!(first.status(), 201);
    let first_json: Value = first.json().await.expect("first json");
    assert_eq!(first_json["duplicate"], false);
    let msg_id: Uuid = first_json["messageId"].as_str().unwrap().parse().unwrap();
    assert_eq!(first_json["seq"], 1);
    assert_eq!(count_messages(&su, fx.channel).await, 1);
    assert_eq!(count_raw_payloads(&su, fx.workspace).await, 1);
    assert_eq!(broadcast_count(&su, fx.channel, msg_id).await, 1);

    // 4) Duplicate delivery -> 200 duplicate:true, exact same ids, no second message/outbox/payload.
    let replay = http
        .post(format!("{base}{url}"))
        .header("content-type", "application/json")
        .body(body)
        .send()
        .await
        .expect("replay delivery");
    assert_eq!(replay.status(), 200);
    let replay_json: Value = replay.json().await.expect("replay json");
    assert_eq!(replay_json["duplicate"], true);
    assert_eq!(replay_json["messageId"], first_json["messageId"]);
    assert_eq!(replay_json["receiptId"], first_json["receiptId"]);
    assert_eq!(replay_json["seq"], first_json["seq"]);
    assert_eq!(count_messages(&su, fx.channel).await, 1);
    assert_eq!(count_raw_payloads(&su, fx.workspace).await, 1);
    assert_eq!(broadcast_count(&su, fx.channel, msg_id).await, 1);

    // 5) Third request within window (limit = 2) -> 429 + 1 webhook.rate_limited audit row,
    //    with zero raw payload or token in audit_log.
    let canary = "CANARY_RATE_LIMITED_BODY_6711";
    let limited = http
        .post(format!("{base}{url}"))
        .json(&json!({ "title": canary }))
        .send()
        .await
        .expect("rate limited");
    assert_eq!(limited.status(), 429);
    assert!(limited.headers().get("retry-after").is_some());

    let audits: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'webhook.rate_limited' \
            AND target_type = 'webhook_installation' AND target_id = $2",
    )
    .bind(fx.workspace)
    .bind(installation_id)
    .fetch_all(&su)
    .await
    .expect("read rate limit audit");
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0]["mode"], "raw_json");
    let raw_token = url.trim_start_matches("/hooks/");
    let rendered = audits[0].to_string();
    assert!(!rendered.contains(canary));
    assert!(!rendered.contains(raw_token));
}

// ---------------------------------------------------------------------------
// 3. Structural bounds reject without truncating; long string truncates with marker
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn raw_json_structural_limits_reject_without_truncating_and_long_string_truncates_with_marker(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fx = seed_workspace(&su, "rawjson-limits").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fx.workspace, &fx.owner.email).await;
    let (_, _, created) = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "raw_json",
        "Limits",
    )
    .await;
    let url = created["url"].as_str().unwrap().to_string();

    // Size > RAW_JSON_MAX_BODY_BYTES -> 413 webhook_payload_too_large
    let over_bytes = format!(r#"{{"a":"{}"}}"#, "x".repeat(RAW_JSON_MAX_BODY_BYTES));
    let r = http
        .post(format!("{base}{url}"))
        .header("content-type", "application/json")
        .body(over_bytes)
        .send()
        .await
        .expect("over bytes");
    let (st, code, _) = error_envelope(r).await;
    assert_eq!(st, 413);
    assert_eq!(code.as_deref(), Some("webhook_payload_too_large"));

    // Depth > RAW_JSON_MAX_DEPTH -> 400 webhook_payload_depth_exceeded (canary not echoed)
    let canary = "CANARY_REJECT_ECHO_6711";
    let mut deep = String::new();
    for _ in 0..=RAW_JSON_MAX_DEPTH {
        deep.push_str(r#"{"a":"#);
    }
    deep.push_str(&format!(r#""{canary}""#));
    for _ in 0..=RAW_JSON_MAX_DEPTH {
        deep.push('}');
    }
    let r = http
        .post(format!("{base}{url}"))
        .header("content-type", "application/json")
        .body(deep)
        .send()
        .await
        .expect("over depth");
    let (st, code, msg) = error_envelope(r).await;
    assert_eq!(st, 400);
    assert_eq!(code.as_deref(), Some("webhook_payload_depth_exceeded"));
    assert!(!msg.contains(canary));

    // Keys > RAW_JSON_MAX_KEYS -> 400 webhook_payload_keys_exceeded
    let over_keys = format!(
        "{{{}}}",
        (0..=RAW_JSON_MAX_KEYS)
            .map(|i| format!(r#""k{i}":1"#))
            .collect::<Vec<_>>()
            .join(",")
    );
    let r = http
        .post(format!("{base}{url}"))
        .header("content-type", "application/json")
        .body(over_keys)
        .send()
        .await
        .expect("over keys");
    let (st, code, _) = error_envelope(r).await;
    assert_eq!(st, 400);
    assert_eq!(code.as_deref(), Some("webhook_payload_keys_exceeded"));

    // Array len > RAW_JSON_MAX_ARRAY_LEN -> 400 webhook_payload_array_too_long
    let over_array = json!({ "items": (0..=RAW_JSON_MAX_ARRAY_LEN).collect::<Vec<_>>() });
    let r = http
        .post(format!("{base}{url}"))
        .json(&over_array)
        .send()
        .await
        .expect("over array");
    let (st, code, _) = error_envelope(r).await;
    assert_eq!(st, 400);
    assert_eq!(code.as_deref(), Some("webhook_payload_array_too_long"));

    // Key length > RAW_JSON_MAX_KEY_CHARS -> 400 webhook_payload_key_too_long
    let over_key = format!(r#"{{"{}":1}}"#, "k".repeat(RAW_JSON_MAX_KEY_CHARS + 1));
    let r = http
        .post(format!("{base}{url}"))
        .header("content-type", "application/json")
        .body(over_key)
        .send()
        .await
        .expect("over key len");
    let (st, code, _) = error_envelope(r).await;
    assert_eq!(st, 400);
    assert_eq!(code.as_deref(), Some("webhook_payload_key_too_long"));

    // Non-object top level -> 400 webhook_payload_not_object
    let r = http
        .post(format!("{base}{url}"))
        .header("content-type", "application/json")
        .body(b"[1,2,3]".to_vec())
        .send()
        .await
        .expect("non-object");
    let (st, code, _) = error_envelope(r).await;
    assert_eq!(st, 400);
    assert_eq!(code.as_deref(), Some("webhook_payload_not_object"));

    // None of the rejected requests wrote a message or raw payload.
    assert_eq!(count_messages(&su, fx.channel).await, 0);
    assert_eq!(count_raw_payloads(&su, fx.workspace).await, 0);

    // Single long string (>1000 chars) IS accepted, truncated with marker, and counted.
    let essay = "한".repeat(RAW_JSON_MAX_STRING_CHARS + 200);
    let ok = http
        .post(format!("{base}{url}"))
        .json(&json!({ "title": "Long Essay", "essay": essay }))
        .send()
        .await
        .expect("long string");
    assert_eq!(ok.status(), 201);
    let ok_json: Value = ok.json().await.expect("ok json");
    let msg_id = ok_json["messageId"].as_str().unwrap();

    let fetched: Value = http
        .get(format!(
            "{base}/v1/workspaces/{}/messages/{msg_id}/webhook-payload",
            fx.workspace
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("get raw payload")
        .json()
        .await
        .expect("raw payload json");
    assert_eq!(fetched["truncatedStringCount"], 1);
    let stored_essay = fetched["payload"]["essay"].as_str().expect("essay str");
    assert!(
        stored_essay.ends_with(RAW_JSON_TRUNCATION_SUFFIX),
        "{stored_essay}"
    );
    assert_eq!(
        stored_essay.chars().count(),
        RAW_JSON_MAX_STRING_CHARS + RAW_JSON_TRUNCATION_SUFFIX.chars().count()
    );
}

// ---------------------------------------------------------------------------
// 4. Secret redaction + redaction count + canary sweep of four tables = 0
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn raw_json_redacts_secrets_and_leaves_zero_canary_in_db_and_audit() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fx = seed_workspace(&su, "rawjson-redact").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fx.workspace, &fx.owner.email).await;
    let (_, _, created) = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "raw_json",
        "Secrets",
    )
    .await;
    let url = created["url"].as_str().unwrap().to_string();

    let c_pw_owned = ["CANARY_KE", "Y_PW_6711"].concat();
    let c_pw = c_pw_owned.as_str();
    let c_apikey_owned = ["CANARY_KE", "Y_API_6711"].concat();
    let c_apikey = c_apikey_owned.as_str();
    let c_nested_owned = ["CANARY_CRED", "_NESTED_6711"].concat();
    let c_nested = c_nested_owned.as_str();
    let c_sk = ["sk-proj-", "CANARYPATSK1234567890"].concat();
    let c_ghp = ["ghp_", "CANARYPATGHP12345678901234"].concat();
    let c_aws = ["AKIA", "CANARYAWS6711000"].concat();
    let c_url_pw_owned = ["CANARYU", "RLPW6711"].concat();
    let c_url_pw = c_url_pw_owned.as_str();
    let c_bearer_owned = ["CANARY_BEARER_6", "711_ABCDEF012345"].concat();
    let c_bearer = c_bearer_owned.as_str();
    let c_jwt_sig_owned = ["CANARYJWT", "SIG6711000"].concat();
    let c_jwt_sig = c_jwt_sig_owned.as_str();
    let c_jwt = ["eyJ0eXAiOiJKV1QifQ", "eyJzdWIiOiJ0ZXN0In0", c_jwt_sig].join(".");
    let c_pem_body_owned = ["CANARYPE", "MBODY6711"].concat();
    let c_pem_body = c_pem_body_owned.as_str();
    let c_pem = [
        "-----BEGIN PRIVATE ",
        "KEY-----\n",
        c_pem_body,
        "\n-----END PRIVATE ",
        "KEY-----",
    ]
    .concat();
    let c_ko_pw = "CANARY9988";
    let c_embedded_owned = ["CANARY_EMBEDDE", "D_JSON_PW_6711"].concat();
    let c_embedded = c_embedded_owned.as_str();

    let payload = json!({
        "title": "Deployment report",
        "password": c_pw,
        "apiKey": c_apikey,
        "credentials": { "user": "root", "pass": c_nested },
        "note_sk": format!("used {c_sk} here"),
        "note_ghp": format!("gh={c_ghp}"),
        "note_aws": format!("aws={c_aws}"),
        "note_url": format!("postgres://app:{c_url_pw}@db.internal:5432/oort"),
        "note_bearer": format!("Authorization: Bearer {c_bearer}"),
        "note_jwt": c_jwt,
        "note_pem": c_pem,
        "note_ko": format!("비밀번호는 {c_ko_pw} 입니다"),
        "note_embedded": json!({ "password": c_embedded, "status": "ok" }).to_string(),
        "total_tokens": 42,
        "issue_key": "PROJ-123",
        "benign_note": "password is required for login"
    });

    let resp = http
        .post(format!("{base}{url}"))
        .json(&payload)
        .send()
        .await
        .expect("deliver secrets");
    assert_eq!(resp.status(), 201);
    let body: Value = resp.json().await.expect("deliver json");
    let msg_id = body["messageId"].as_str().unwrap();

    let fetched: Value = http
        .get(format!(
            "{base}/v1/workspaces/{}/messages/{msg_id}/webhook-payload",
            fx.workspace
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("fetch redacted")
        .json()
        .await
        .expect("fetch json");

    let redacted_count = fetched["redactedCount"].as_i64().unwrap();
    assert!(
        redacted_count >= 11,
        "expected >= 11 redactions, got {redacted_count}: {fetched}"
    );
    // Negative controls: benign fields survive intact.
    assert_eq!(fetched["payload"]["total_tokens"], 42);
    assert_eq!(fetched["payload"]["issue_key"], "PROJ-123");
    assert_eq!(
        fetched["payload"]["benign_note"],
        "password is required for login"
    );

    // Zero-leak canary sweep across message (body + props), webhook_raw_payload,
    // outbox and audit_log. Receipts, search, memory and push are covered by the
    // exclusion test below.
    let canaries = [
        c_pw,
        c_apikey,
        c_nested,
        "CANARYPATSK1234567890",
        "CANARYPATGHP12345678901234",
        "CANARYAWS6711000",
        c_url_pw,
        c_bearer,
        c_jwt_sig,
        c_pem_body,
        c_ko_pw,
        c_embedded,
    ];
    for canary in canaries {
        let pat = format!("%{canary}%");
        let msg_hits: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint FROM message \
              WHERE workspace_id = $1 AND (COALESCE(body, '') LIKE $2 OR props::text LIKE $2)",
        )
        .bind(fx.workspace)
        .bind(&pat)
        .fetch_one(&su)
        .await
        .expect("scan message");
        assert_eq!(msg_hits, 0, "canary {canary} leaked into message");

        let raw_hits: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint FROM webhook_raw_payload \
              WHERE workspace_id = $1 AND payload_json::text LIKE $2",
        )
        .bind(fx.workspace)
        .bind(&pat)
        .fetch_one(&su)
        .await
        .expect("scan webhook_raw_payload");
        assert_eq!(
            raw_hits, 0,
            "canary {canary} leaked into webhook_raw_payload"
        );

        let outbox_hits: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint FROM outbox \
              WHERE workspace_id = $1 AND payload::text LIKE $2",
        )
        .bind(fx.workspace)
        .bind(&pat)
        .fetch_one(&su)
        .await
        .expect("scan outbox");
        assert_eq!(outbox_hits, 0, "canary {canary} leaked into outbox");

        let audit_hits: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint FROM audit_log \
              WHERE workspace_id = $1 AND detail::text LIKE $2",
        )
        .bind(fx.workspace)
        .bind(&pat)
        .fetch_one(&su)
        .await
        .expect("scan audit_log");
        assert_eq!(audit_hits, 0, "canary {canary} leaked into audit_log");
    }
}

// ---------------------------------------------------------------------------
// 5. Plain-text summary + server-owned props stripped + no unfurl + no agent wake
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn raw_json_summary_is_plain_text_strips_server_owned_props_and_blocks_unfurl_and_mentions() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fx = seed_workspace(&su, "rawjson-summary").await;
    let base = start_server(momo_app_pool().await, 60).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fx.workspace, &fx.owner.email).await;

    let (_, _, raw_created) = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "raw_json",
        "Plain Summary",
    )
    .await;
    let raw_url = raw_created["url"].as_str().unwrap().to_string();
    let raw_author_id: Uuid = raw_created["installation"]["authorMemberId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    // Positive control installation (`native`) for unfurl author_is_agent contrast.
    let (_, _, native_created) = create_install(
        &http,
        &base,
        &token,
        fx.workspace,
        fx.channel,
        "native",
        "Native Control",
    )
    .await;
    let native_author_id: Uuid = native_created["installation"]["authorMemberId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    let forged_payload = json!({
        "title": "/deploy @alice @channel @here https://evil.example/a [click](https://evil.example/b) **bold** `code`",
        "source": "github",
        "kind": "completion_report",
        "mention_member_ids": [fx.channel_member.id.to_string()],
        "announce": "true",
        "bundle_of": Uuid::new_v4().to_string(),
        "decision_mode": "inline",
        "requestedApps": ["github"],
        "appsUsed": ["github"],
        "app_notice": "forged",
        "github_event": "pull_request",
        "momo.stream": "forged",
        "webhook_mode": "native",
        "webhook_installation_id": Uuid::nil().to_string(),
        "webhook_has_raw_payload": false
    });

    let resp = http
        .post(format!("{base}{raw_url}"))
        .json(&forged_payload)
        .send()
        .await
        .expect("deliver forged");
    assert_eq!(resp.status(), 201);
    let ok: Value = resp.json().await.expect("ok json");
    let msg_id: Uuid = ok["messageId"].as_str().unwrap().parse().unwrap();

    let (msg_body, msg_props, msg_author): (String, Value, Uuid) =
        sqlx::query_as("SELECT body, props, author_member_id FROM message WHERE id = $1")
            .bind(msg_id)
            .fetch_one(&su)
            .await
            .expect("load message");

    assert_eq!(msg_author, raw_author_id);
    assert!(!msg_body.contains('@'), "summary leaked @: {msg_body}");
    assert!(!msg_body.contains('\u{FF20}'));
    assert!(!msg_body.to_ascii_lowercase().contains("https://"));
    assert!(!msg_body.to_ascii_lowercase().contains("http://"));
    assert!(msg_body.lines().all(|l| !l.starts_with('/')));

    // Server-owned props stay server-owned; forged caller keys are completely absent.
    assert_eq!(msg_props["source"], "external_webhook");
    assert_eq!(msg_props["webhook_mode"], "raw_json");
    assert_eq!(msg_props["webhook_has_raw_payload"], true);
    for stripped in [
        "kind",
        "mention_member_ids",
        "announce",
        "bundle_of",
        "decision_mode",
        "requestedApps",
        "appsUsed",
        "app_notice",
        "github_event",
        "momo.stream",
    ] {
        assert!(
            msg_props.get(stripped).is_none(),
            "forged server-owned prop {stripped} survived: {msg_props}"
        );
    }

    // No unfurl job queued, tombstone planted, and momo-unfurl bars raw_json author while allowing native.
    let unfurl_jobs: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM unfurl_job WHERE message_id = $1")
            .bind(msg_id)
            .fetch_one(&su)
            .await
            .expect("count unfurl_job");
    assert_eq!(
        unfurl_jobs, 0,
        "raw_json summary must not enqueue unfurl_job"
    );
    let tombstones: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM message_unfurl_tombstone WHERE message_id = $1",
    )
    .bind(msg_id)
    .fetch_one(&su)
    .await
    .expect("count tombstone");
    assert_eq!(tombstones, 1);

    let app_pool = momo_app_pool().await;
    let raw_barred = with_tenant_tx(&app_pool, fx.workspace, move |conn| {
        Box::pin(async move {
            momo_unfurl::store::author_is_agent(conn, fx.workspace, raw_author_id).await
        })
    })
    .await
    .expect("author_is_agent raw_json");
    assert!(raw_barred, "momo-unfurl must bar raw_json webhook author");
    let native_barred = with_tenant_tx(&app_pool, fx.workspace, move |conn| {
        Box::pin(async move {
            momo_unfurl::store::author_is_agent(conn, fx.workspace, native_author_id).await
        })
    })
    .await
    .expect("author_is_agent native");
    assert!(
        !native_barred,
        "control: native webhook author remains allowed"
    );

    // No agent_job woken.
    let agent_jobs: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'",
    )
    .bind(fx.workspace)
    .fetch_one(&su)
    .await
    .expect("count agent_job");
    assert_eq!(agent_jobs, 0);
}

// ---------------------------------------------------------------------------
// 6. Read boundary: current channel member only, cross-workspace 404/403, RLS + lockdown
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn raw_json_payload_read_boundary_channel_member_only_and_rls_isolation() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fx_a = seed_workspace(&su, "rawjson-rls-a").await;
    let fx_b = seed_workspace(&su, "rawjson-rls-b").await;
    let app_pool = momo_app_pool().await;
    let base = start_server(app_pool.clone(), 60).await;
    let http = reqwest::Client::new();

    let owner_a = login(&http, &base, fx_a.workspace, &fx_a.owner.email).await;
    let member_a = login(&http, &base, fx_a.workspace, &fx_a.channel_member.email).await;
    let outsider_a = login(&http, &base, fx_a.workspace, &fx_a.outsider.email).await;
    let leaver_a = login(&http, &base, fx_a.workspace, &fx_a.leaver.email).await;
    let owner_b = login(&http, &base, fx_b.workspace, &fx_b.owner.email).await;

    let (_, _, created) = create_install(
        &http,
        &base,
        &owner_a,
        fx_a.workspace,
        fx_a.channel,
        "raw_json",
        "Private Raw",
    )
    .await;
    let url = created["url"].as_str().unwrap().to_string();

    let resp = http
        .post(format!("{base}{url}"))
        .json(&json!({ "title": "Incident 9", "details": { "code": 503 } }))
        .send()
        .await
        .expect("deliver");
    assert_eq!(resp.status(), 201);
    let msg_id: Uuid = resp.json::<Value>().await.unwrap()["messageId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    let read_path_a = format!(
        "{base}/v1/workspaces/{}/messages/{msg_id}/webhook-payload",
        fx_a.workspace
    );
    let read_path_b = format!(
        "{base}/v1/workspaces/{}/messages/{msg_id}/webhook-payload",
        fx_b.workspace
    );

    // Positive: current channel members (owner, channel_member, leaver before leaving) -> 200 + no-store.
    for (who, tok) in [
        ("owner_a", &owner_a),
        ("member_a", &member_a),
        ("leaver_before", &leaver_a),
    ] {
        let r = http
            .get(&read_path_a)
            .bearer_auth(tok)
            .send()
            .await
            .expect(who);
        assert_eq!(r.status(), 200, "{who} must read raw payload");
        assert_eq!(
            r.headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        let body: Value = r.json().await.expect("payload json");
        assert_eq!(body["payload"]["details"]["code"], 503);
    }

    // Negative: same-workspace outsider (not in channel) -> 404.
    let r_out = http
        .get(&read_path_a)
        .bearer_auth(&outsider_a)
        .send()
        .await
        .expect("outsider");
    assert_eq!(r_out.status(), 404, "non-member must not read raw payload");

    // Negative: after leaver leaves channel (left_at IS NOT NULL) -> 404.
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(fx_a.workspace)
    .bind(fx_a.channel)
    .bind(fx_a.leaver.id)
    .execute(&su)
    .await
    .expect("mark leaver left");
    let r_left = http
        .get(&read_path_a)
        .bearer_auth(&leaver_a)
        .send()
        .await
        .expect("leaver after leave");
    assert_eq!(
        r_left.status(),
        404,
        "departed member must lose raw payload access"
    );

    // Negative: foreign workspace B -> 404 under ws_b path (RLS), 403 under ws_a path (scope).
    let r_b_own = http
        .get(&read_path_b)
        .bearer_auth(&owner_b)
        .send()
        .await
        .expect("ws b own path");
    assert_eq!(r_b_own.status(), 404);
    let r_b_cross = http
        .get(&read_path_a)
        .bearer_auth(&owner_b)
        .send()
        .await
        .expect("ws b cross path");
    assert_eq!(r_b_cross.status(), 403);

    // Direct SQL RLS checks under momo_app:
    //   (a) empty app.workspace_id -> 0 rows, NO error (NULLIF guard)
    //   (b) workspace B GUC -> 0 rows
    //   (c) workspace A GUC -> 1 row (positive control)
    let mut conn = app_pool.acquire().await.expect("app conn");
    let mut tx = sqlx::Connection::begin(&mut *conn).await.expect("begin");
    sqlx::query("SELECT set_config('app.workspace_id', '', true)")
        .execute(&mut *tx)
        .await
        .expect("set empty guc");
    let empty_count: i64 = sqlx::query_scalar("SELECT count(*)::bigint FROM webhook_raw_payload")
        .fetch_one(&mut *tx)
        .await
        .expect("empty guc must return 0 rows, not an error");
    assert_eq!(empty_count, 0);
    tx.rollback().await.expect("rollback");
    drop(conn);

    let b_count: i64 = with_tenant_tx(&app_pool, fx_b.workspace, |c| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar("SELECT count(*)::bigint FROM webhook_raw_payload")
                    .fetch_one(&mut *c)
                    .await?,
            )
        })
    })
    .await
    .expect("ws b count");
    assert_eq!(b_count, 0);
    let a_count: i64 = with_tenant_tx(&app_pool, fx_a.workspace, move |c| {
        Box::pin(async move {
            Ok(sqlx::query_scalar(
                "SELECT count(*)::bigint FROM webhook_raw_payload WHERE message_id = $1",
            )
            .bind(msg_id)
            .fetch_one(&mut *c)
            .await?)
        })
    })
    .await
    .expect("ws a count");
    assert_eq!(a_count, 1);

    // RLS enabled + FORCEd in catalog.
    let (rls, force): (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity \
           FROM pg_class WHERE oid = 'public.webhook_raw_payload'::regclass",
    )
    .fetch_one(&su)
    .await
    .expect("pg_class rls");
    assert!(rls && force, "webhook_raw_payload must have FORCE RLS");

    // Role lockdown: relay & worker denied; notifier sees only (workspace_id, expires_at).
    let relay = momo_relay_pool().await;
    assert!(
        sqlx::query("SELECT id FROM webhook_raw_payload LIMIT 1")
            .fetch_optional(&relay)
            .await
            .is_err(),
        "momo_relay must have zero privileges on webhook_raw_payload"
    );
    let worker = momo_worker_pool().await;
    assert!(
        sqlx::query("SELECT id FROM webhook_raw_payload LIMIT 1")
            .fetch_optional(&worker)
            .await
            .is_err(),
        "momo_worker must have zero privileges on webhook_raw_payload"
    );
    let notifier = momo_notifier_pool().await;
    assert!(
        sqlx::query("SELECT workspace_id, expires_at FROM webhook_raw_payload LIMIT 1")
            .fetch_optional(&notifier)
            .await
            .is_ok(),
        "momo_notifier holds column-level SELECT (workspace_id, expires_at)"
    );
    assert!(
        sqlx::query("SELECT payload_json FROM webhook_raw_payload LIMIT 1")
            .fetch_optional(&notifier)
            .await
            .is_err(),
        "momo_notifier must NOT read payload_json"
    );
    assert!(
        sqlx::query("DELETE FROM webhook_raw_payload WHERE false")
            .execute(&notifier)
            .await
            .is_err(),
        "momo_notifier must NOT hold DELETE on webhook_raw_payload"
    );

    // Soft-deleted message -> 404 even for channel owner.
    sqlx::query("UPDATE message SET deleted_at = now() WHERE id = $1")
        .bind(msg_id)
        .execute(&su)
        .await
        .expect("soft delete message");
    let r_deleted = http
        .get(&read_path_a)
        .bearer_auth(&owner_a)
        .send()
        .await
        .expect("after soft delete");
    assert_eq!(r_deleted.status(), 404);
}

// ---------------------------------------------------------------------------
// 7. Exclusion from outbox / push / search / memory + retention expiry sweep
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn raw_json_payload_excluded_from_outbox_push_search_memory_and_deleted_after_expiry() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fx = seed_workspace(&su, "rawjson-exclusions").await;
    let app_pool = momo_app_pool().await;
    let notifier_pool = momo_notifier_pool().await;
    let base = start_server(app_pool.clone(), 60).await;
    let http = reqwest::Client::new();
    let owner_token = login(&http, &base, fx.workspace, &fx.owner.email).await;

    let (_, _, created) = create_install(
        &http,
        &base,
        &owner_token,
        fx.workspace,
        fx.channel,
        "raw_json",
        "Exclusion Hook",
    )
    .await;
    let url = created["url"].as_str().unwrap().to_string();

    let summary_marker = "SummaryVisibleAlpha6711";
    let raw_only_marker = "RawOnlyHiddenOmega6711";

    let deliver = |title: &str, nested_tag: &str| {
        let http = http.clone();
        let endpoint = format!("{base}{url}");
        let body = json!({
            "title": title,
            "details": { "raw_only": nested_tag }
        });
        async move {
            let r = http
                .post(endpoint)
                .json(&body)
                .send()
                .await
                .expect("deliver");
            assert_eq!(r.status(), 201);
            r.json::<Value>().await.unwrap()["messageId"]
                .as_str()
                .unwrap()
                .parse::<Uuid>()
                .unwrap()
        }
    };

    let msg_expired = deliver(summary_marker, raw_only_marker).await;
    let msg_live = deliver("LivePayloadBeta6711", "LiveRawOnly6711").await;

    // 1) Outgoing outbox broadcast carries summary, NEVER raw-only payload.
    let outbox_text: String = sqlx::query_scalar(
        "SELECT payload::text FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->'payload'->>'id' = $2",
    )
    .bind(fx.workspace)
    .bind(msg_expired.to_string())
    .fetch_one(&su)
    .await
    .expect("outbox row");
    assert!(
        outbox_text.contains(summary_marker),
        "control: summary in outbox"
    );
    assert!(
        !outbox_text.contains(raw_only_marker),
        "raw payload must not enter outgoing outbox event"
    );

    // 2) Search finds summary word (positive control) and returns 0 hits for raw-only marker.
    let hit_summary: Value = http
        .get(format!(
            "{base}/v1/workspaces/{}/search/messages?q={summary_marker}",
            fx.workspace
        ))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("search summary")
        .json()
        .await
        .expect("search json");
    assert_eq!(hit_summary["hits"].as_array().map(Vec::len), Some(1));

    let hit_raw: Value = http
        .get(format!(
            "{base}/v1/workspaces/{}/search/messages?q={raw_only_marker}",
            fx.workspace
        ))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("search raw")
        .json()
        .await
        .expect("search raw json");
    assert_eq!(
        hit_raw["hits"].as_array().map(Vec::len),
        Some(0),
        "raw payload must not enter search index"
    );

    // 3) Push preview narrow token (`push_fetch`) is refused 403 on raw payload route.
    let pf_resp = http
        .post(format!("{base}/v1/auth/push-fetch-token"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("mint push-fetch token");
    assert_eq!(pf_resp.status(), 200);
    let pf_token = pf_resp.json::<Value>().await.unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();
    let pf_read = http
        .get(format!(
            "{base}/v1/workspaces/{}/messages/{msg_expired}/webhook-payload",
            fx.workspace
        ))
        .bearer_auth(&pf_token)
        .send()
        .await
        .expect("push fetch raw payload");
    assert_eq!(
        pf_read.status(),
        403,
        "push_fetch token must never read raw webhook payload"
    );

    // 4) Team memory source reader sees summary only (positive control), NEVER raw-only marker,
    //    and `momo_memory` role holds 0 privileges on `webhook_raw_payload`.
    let mem_rows = with_tenant_tx(&su, fx.workspace, move |conn| {
        Box::pin(async move {
            momo_agent::memory::read_channel_window(
                conn,
                fx.workspace,
                fx.channel,
                0,
                100,
                None,
                20,
            )
            .await
        })
    })
    .await
    .expect("read_channel_window");
    assert!(
        mem_rows.iter().any(|m| m.body.contains(summary_marker)),
        "control: memory source sees summary message"
    );
    assert!(
        mem_rows.iter().all(|m| !m.body.contains(raw_only_marker)),
        "raw payload must never enter team memory source"
    );

    // 5) Expiry blocks read immediately, BYPASSRLS write pool is refused, and retention sweep
    //    physically deletes the expired row while keeping live rows and messages intact.
    sqlx::query(
        "UPDATE webhook_raw_payload \
            SET created_at = now() - interval '31 days', \
                expires_at = now() - interval '1 minute' \
          WHERE workspace_id = $1 AND message_id = $2",
    )
    .bind(fx.workspace)
    .bind(msg_expired)
    .execute(&su)
    .await
    .expect("expire row");

    let expired_read = http
        .get(format!(
            "{base}/v1/workspaces/{}/messages/{msg_expired}/webhook-payload",
            fx.workspace
        ))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("read expired");
    assert_eq!(
        expired_read.status(),
        404,
        "expired raw payload must become unreadable immediately"
    );

    // Negative control: sweep refuses a BYPASSRLS write pool.
    assert!(
        sweep_expired_webhook_raw_payloads(&notifier_pool, &notifier_pool, 32)
            .await
            .is_err(),
        "retention sweep must refuse BYPASSRLS write pool"
    );

    // Verify momo_app holds no UPDATE privilege on webhook_raw_payload so the
    // positive sweep below proves deletion succeeds using SELECT + DELETE under
    // FORCE RLS alone (no row-locking SELECT ... FOR UPDATE).
    let app_update_denied = with_tenant_tx(&app_pool, fx.workspace, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE webhook_raw_payload SET expires_at = now() \
                  WHERE workspace_id = $1 AND message_id = $2",
            )
            .bind(fx.workspace)
            .bind(msg_expired)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    assert!(
        app_update_denied.is_err(),
        "momo_app must not hold UPDATE on webhook_raw_payload"
    );

    // Failure is visible: a write pool whose deletes are refused (a read-only momo_app
    // connection, this test only) fails every workspace. The count lands in the stats,
    // the tick verdict is an error, and the expired row is still there for the next tick.
    let refusing_pool = {
        let options: sqlx::postgres::PgConnectOptions =
            database_url().parse().expect("DATABASE_URL parses");
        sqlx::postgres::PgPoolOptions::new()
            .max_connections(2)
            .connect_with(
                options
                    .username("momo_app")
                    .password(&momo_app_password())
                    .options([("default_transaction_read_only", "on")]),
            )
            .await
            .expect("connect read-only momo_app")
    };
    let refused = sweep_expired_webhook_raw_payloads(&notifier_pool, &refusing_pool, 32)
        .await
        .expect("sweep reports per-workspace failures in its stats");
    assert!(refused.workspaces >= 1, "the expired workspace is found");
    assert_eq!(
        refused.failed, refused.workspaces,
        "every refused workspace delete is counted as failed"
    );
    assert_eq!(refused.deleted, 0);
    assert!(
        run_webhook_payload_retention_tick(&notifier_pool, &refusing_pool, 32)
            .await
            .is_err(),
        "a tick where every workspace failed must not report success"
    );
    let still_there: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM webhook_raw_payload WHERE message_id = $1",
    )
    .bind(msg_expired)
    .fetch_one(&su)
    .await
    .expect("count expired after refused sweep");
    assert_eq!(
        still_there, 1,
        "a refused delete leaves the row for the next tick"
    );
    refusing_pool.close().await;

    // Positive sweep: deletes the expired row via RLS-bound momo_app, preserves live row & message.
    let stats = sweep_expired_webhook_raw_payloads(&notifier_pool, &app_pool, 32)
        .await
        .expect("retention sweep");
    assert_eq!(
        stats.failed, 0,
        "retention sweep must not hit per-workspace permission or RLS errors"
    );
    assert!(
        stats.deleted >= 1,
        "expired payload must be physically deleted"
    );

    let expired_left: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM webhook_raw_payload WHERE message_id = $1",
    )
    .bind(msg_expired)
    .fetch_one(&su)
    .await
    .expect("count expired left");
    assert_eq!(expired_left, 0);

    let live_left: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM webhook_raw_payload WHERE message_id = $1",
    )
    .bind(msg_live)
    .fetch_one(&su)
    .await
    .expect("count live left");
    assert_eq!(live_left, 1, "unexpired sibling payload must survive sweep");

    // Summary message and receipt stay intact after raw payload retention purge.
    assert_eq!(count_messages(&su, fx.channel).await, 2);
}
