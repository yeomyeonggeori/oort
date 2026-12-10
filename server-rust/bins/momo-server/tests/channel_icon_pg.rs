//! #6548 (ADR-0225 증보 2026-11-30 I1·I2·I3) — channel icon server conformance
//! against an isolated PostgreSQL 18 database (`momo_app` NOBYPASSRLS role).
//!
//! Run after placing the `<NNN>_channel_icon.sql` migration:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:15648/momo_test \
//!   cargo test --manifest-path server-rust/Cargo.toml \
//!     -p momo-server --test channel_icon_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```

mod common;

use axum::extract::{Path, State};
use axum::http::StatusCode as AxumStatusCode;
use axum::{Extension, Json};
use common::{serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_auth::{Principal, PrincipalKind};
use momo_db::sqlx;
use momo_db::{rebind_tenant_guc, with_tenant_tx, PgPool};
use momo_messaging::{
    channel_icon_read_rejected_count, channel_summary_in_tx, list_browsable_channels_in_tx,
    list_workspace_channels, lock_channel_edit_target_in_tx, set_channel_icon_in_tx, ChannelIcon,
    ChannelIconChange, ALLOWED_TAG_FLAGS, LOCK_EMOJI_REJECT_LIST,
};
use momo_server::config::RateLimitConfig;
use momo_server::{routes, AppState};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const VECTORS_JSON: &str = include_str!("../../../../docs/api/channel-icon.vectors.json");

/// Minimal valid 1x1 transparent RGBA PNG (67 bytes) for seeding `expression_image`
/// rows without requiring an external decoder child binary.
const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

struct Human {
    id: Uuid,
    email: String,
}

struct WorkspaceFixture {
    id: Uuid,
    owner: Human,
    admin: Human,
    member: Human,
    guest: Human,
    agent: Uuid,
}

struct Rig {
    su: PgPool,
    app: PgPool,
    state: AppState,
    http: reqwest::Client,
    base: String,
    ws: WorkspaceFixture,
    owner: String,
    admin: String,
    member: String,
    guest: String,
    agent_token: String,
}

async fn seed_human(su: &PgPool, workspace: Uuid, role: &str, label: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@icon.test");
    let handle = format!("h{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(label)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed human");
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

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid, role: &str) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'helper-bot', $3)",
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
    .expect("seed agent row");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(agent)
    .bind(role)
    .execute(su)
    .await
    .expect("seed agent membership");
    agent
}

async fn seed_workspace(su: &PgPool, tag: &str) -> WorkspaceFixture {
    let id = Uuid::new_v4();
    let slug = format!("icon-{tag}-{}", &id.simple().to_string()[..8]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(&slug)
        .bind(format!("WS {tag}"))
        .execute(su)
        .await
        .expect("seed workspace");
    let owner = seed_human(su, id, "owner", "ws-owner").await;
    let admin = seed_human(su, id, "admin", "ws-admin").await;
    let member = seed_human(su, id, "member", "ws-member").await;
    let guest = seed_human(su, id, "guest", "ws-guest").await;
    let agent = seed_agent(su, id, owner.id, "member").await;
    WorkspaceFixture {
        id,
        owner,
        admin,
        member,
        guest,
        agent,
    }
}

async fn bearer_for_agent(su: &PgPool, workspace: Uuid, agent: Uuid) -> String {
    let suffix = format!("{}{}", Uuid::new_v4().simple(), "A".repeat(11));
    let token = format!("momo_agent_v1.{}.{}", workspace.hyphenated(), suffix);
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'icon-test')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

async fn login(http: &reqwest::Client, base: &str, workspace: Uuid, person: &Human) -> String {
    let resp = http
        .post(format!("{base}/v1/auth/login"))
        .json(&json!({
            "email": person.email,
            "password": TEST_PASSWORD,
            "workspace": workspace,
        }))
        .send()
        .await
        .expect("login request");
    assert_eq!(resp.status(), StatusCode::OK, "login failed");
    let body: Value = resp.json().await.expect("login json");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

#[allow(clippy::too_many_arguments)]
async fn seed_channel(
    su: &PgPool,
    workspace: Uuid,
    kind: &str,
    name: Option<&str>,
    dm_key: Option<&str>,
    creator: Option<Uuid>,
    archived: bool,
    browse_listed: bool,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel \
           (id, workspace_id, kind, name, dm_key, created_by, archived_at, browse_listed) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $6, CASE WHEN $7 THEN now() ELSE NULL END, $8)",
    )
    .bind(id)
    .bind(workspace)
    .bind(kind)
    .bind(name)
    .bind(dm_key)
    .bind(creator)
    .bind(archived)
    .bind(browse_listed)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    id
}

async fn join_channel(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member'::membership_role) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("join channel");
}

/// Seed a workspace expression (active, hidden, or deleted) with valid PNG
/// renditions so both `PATCH …/channels/{ch}` and `GET …/expressions/{id}/image`
/// work against real rows without needing an external decoder child.
async fn seed_expression(
    su: &PgPool,
    workspace: Uuid,
    creator: Uuid,
    name: &str,
    status: &str,
) -> (Uuid, String) {
    let expr_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO expression_catalog (workspace_id, version, add_policy) \
         VALUES ($1, 1, 'members') \
         ON CONFLICT (workspace_id) DO UPDATE SET version = expression_catalog.version + 1",
    )
    .bind(workspace)
    .execute(su)
    .await
    .expect("seed expression_catalog");
    let version: i64 =
        sqlx::query_scalar("SELECT version FROM expression_catalog WHERE workspace_id = $1")
            .bind(workspace)
            .fetch_one(su)
            .await
            .expect("catalog version");
    sqlx::query(
        "INSERT INTO expression \
           (workspace_id, id, name, display_name, tags, origin, created_by, status, version, \
            hidden_at, deleted_at, kind) \
         VALUES ($1, $2, $3, $4, '[]'::jsonb, '{\"kind\":\"upload\"}'::jsonb, $5, $6, $7, \
                 CASE WHEN $6 = 'hidden' THEN now() ELSE NULL END, \
                 CASE WHEN $6 = 'deleted' THEN now() ELSE NULL END, 'emoji')",
    )
    .bind(workspace)
    .bind(expr_id)
    .bind(name)
    .bind(name)
    .bind(creator)
    .bind(status)
    .bind(version)
    .execute(su)
    .await
    .expect("seed expression");

    let sha: String = sqlx::query_scalar("SELECT encode(sha256($1::bytea), 'hex')")
        .bind(TINY_PNG)
        .fetch_one(su)
        .await
        .expect("sha256");

    if status != "deleted" {
        for variant in ["small", "large", "thumb"] {
            sqlx::query(
                "INSERT INTO expression_image \
                   (workspace_id, expression_id, variant, mime, bytes, sha256, \
                    width, height, frame_count, duration_ms) \
                 VALUES ($1, $2, $3, 'image/png', $4, $5, 1, 1, 1, 0)",
            )
            .bind(workspace)
            .bind(expr_id)
            .bind(variant)
            .bind(TINY_PNG)
            .bind(&sha)
            .execute(su)
            .await
            .expect("seed expression_image");
        }
    }
    (expr_id, sha)
}

async fn setup_rig(tag: &str) -> Rig {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    // Generous edit limit so vector sweeps do not hit 429 during one test.
    let limits = RateLimitConfig {
        channel_edit_per_member_limit: 0,
        ..RateLimitConfig::default()
    };
    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_rate_limit(limits);
    let base = serve_state(state.clone()).await;
    let http = reqwest::Client::new();
    let ws = seed_workspace(&su, tag).await;
    let owner = login(&http, &base, ws.id, &ws.owner).await;
    let admin = login(&http, &base, ws.id, &ws.admin).await;
    let member = login(&http, &base, ws.id, &ws.member).await;
    let guest = login(&http, &base, ws.id, &ws.guest).await;
    let agent_token = bearer_for_agent(&su, ws.id, ws.agent).await;
    Rig {
        su,
        app,
        state,
        http,
        base,
        ws,
        owner,
        admin,
        member,
        guest,
        agent_token,
    }
}

async fn patch_raw(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    channel: Uuid,
    token: &str,
    body: &Value,
) -> (StatusCode, String) {
    let resp = http
        .request(
            Method::PATCH,
            format!("{base}/v1/workspaces/{workspace}/channels/{channel}"),
        )
        .bearer_auth(token)
        .json(body)
        .send()
        .await
        .expect("PATCH channel");
    let status = resp.status();
    let text = resp.text().await.expect("response body");
    (status, text)
}

async fn get_json(http: &reqwest::Client, url: &str, token: &str) -> (StatusCode, Value) {
    let resp = http
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .expect("GET request");
    let status = resp.status();
    let body: Value = resp.json().await.expect("json body");
    (status, body)
}

async fn icon_audit_count(su: &PgPool, workspace: Uuid, channel: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'channel.icon' AND target_id = $2",
    )
    .bind(workspace)
    .bind(channel)
    .fetch_one(su)
    .await
    .expect("count channel.icon audits")
}

async fn raw_channel_icon(su: &PgPool, channel: Uuid) -> Option<Value> {
    sqlx::query_scalar("SELECT icon FROM channel WHERE id = $1")
        .bind(channel)
        .fetch_one(su)
        .await
        .expect("read channel.icon")
}

async fn latest_icon_audit_detail(su: &PgPool, workspace: Uuid, channel: Uuid) -> Value {
    sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'channel.icon' AND target_id = $2 \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(workspace)
    .bind(channel)
    .fetch_one(su)
    .await
    .expect("read latest channel.icon audit detail")
}

fn assert_channel_icon_check_violation(
    res: Result<sqlx::postgres::PgQueryResult, sqlx::Error>,
    label: &str,
) {
    let err = res.expect_err(&format!("DB CHECK must reject {label}"));
    let db_err = err
        .as_database_error()
        .unwrap_or_else(|| panic!("{label}: expected PgDatabaseError, got {err:?}"));
    assert_eq!(
        db_err.code().as_deref(),
        Some("23514"),
        "{label}: expected check_violation (23514), got {:?}",
        db_err.code()
    );
    assert_eq!(
        db_err.constraint(),
        Some("channel_icon_valid_ck"),
        "{label}: expected constraint channel_icon_valid_ck, got {:?}",
        db_err.constraint()
    );
}

/// Acceptance #1: owner & admin 200; member, guest, agent 403; unreachable
/// channels answer byte-for-byte identical 404; direct handler invocation with
/// an agent principal carrying workspace `admin` role still fails 403 via
/// `require_human` (deleting `require_human` turns this red).
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0225 I1-I3 #6548)"]
async fn roles_reachability_and_human_only_guard_are_enforced() {
    let _guard = test_lock().await;
    let r = setup_rig("roles").await;

    let pub_ch = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("icon-pub"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    join_channel(&r.su, r.ws.id, pub_ch, r.ws.owner.id).await;
    join_channel(&r.su, r.ws.id, pub_ch, r.ws.admin.id).await;
    join_channel(&r.su, r.ws.id, pub_ch, r.ws.member.id).await;
    join_channel(&r.su, r.ws.id, pub_ch, r.ws.guest.id).await;

    let unjoined_private = seed_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("icon-secret"),
        None,
        Some(r.ws.member.id),
        false,
        false,
    )
    .await;
    join_channel(&r.su, r.ws.id, unjoined_private, r.ws.member.id).await;

    let unjoined_unlisted_pub = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("icon-unlisted"),
        None,
        Some(r.ws.member.id),
        false,
        false,
    )
    .await;
    join_channel(&r.su, r.ws.id, unjoined_unlisted_pub, r.ws.member.id).await;

    let other_ws = seed_workspace(&r.su, "roles-other").await;
    let other_ch = seed_channel(
        &r.su,
        other_ws.id,
        "public",
        Some("other-pub"),
        None,
        Some(other_ws.owner.id),
        false,
        true,
    )
    .await;

    let payload = json!({"icon": {"kind": "emoji", "value": "\u{1F680}"}});

    // Member, guest, and agent bearer are refused 403 with 0 writes and 0 audits.
    for (who, token) in [
        ("member", &r.member),
        ("guest", &r.guest),
        ("agent", &r.agent_token),
    ] {
        let (status, _) = patch_raw(&r.http, &r.base, r.ws.id, pub_ch, token, &payload).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who} must get 403");
    }
    assert_eq!(raw_channel_icon(&r.su, pub_ch).await, None);
    assert_eq!(icon_audit_count(&r.su, r.ws.id, pub_ch).await, 0);

    // Direct handler call with an Agent principal that even holds an `admin`
    // workspace_membership row: deleting `require_human` in `channels::update`
    // lets this succeed with 200 and turns this test red immediately.
    let admin_agent = seed_agent(&r.su, r.ws.id, r.ws.owner.id, "admin").await;
    let direct_err = routes::channels::update(
        State(r.state.clone()),
        Extension(Principal {
            kind: PrincipalKind::Agent,
            member_id: admin_agent,
            workspace_id: r.ws.id,
            token_id: None,
            scopes: vec!["messages:write".to_string()],
        }),
        Path((r.ws.id.to_string(), pub_ch.to_string())),
        Json(payload.clone()),
    )
    .await
    .expect_err("require_human must refuse even an admin-role agent principal");
    assert_eq!(direct_err.status, AxumStatusCode::FORBIDDEN);
    assert_eq!(raw_channel_icon(&r.su, pub_ch).await, None);
    assert_eq!(icon_audit_count(&r.su, r.ws.id, pub_ch).await, 0);

    // Unreachable channels answer byte-for-byte identical 404 to an unknown UUID.
    let (st_unknown, body_unknown) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        Uuid::new_v4(),
        &r.admin,
        &payload,
    )
    .await;
    assert_eq!(st_unknown, StatusCode::NOT_FOUND);
    for (label, target) in [
        ("unjoined private", unjoined_private),
        ("unjoined browse-off public", unjoined_unlisted_pub),
        ("other workspace channel", other_ch),
    ] {
        let (st, body) = patch_raw(&r.http, &r.base, r.ws.id, target, &r.admin, &payload).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{label} must be 404");
        assert_eq!(
            body, body_unknown,
            "{label} 404 body must match unknown id byte-for-byte"
        );
    }

    // Owner succeeds (200), then admin changes it (200).
    let (st_owner, body_owner) =
        patch_raw(&r.http, &r.base, r.ws.id, pub_ch, &r.owner, &payload).await;
    assert_eq!(st_owner, StatusCode::OK, "{body_owner}");
    let v_owner: Value = serde_json::from_str(&body_owner).unwrap();
    assert_eq!(
        v_owner["channel"]["icon"],
        json!({"kind": "emoji", "value": "\u{1F680}"})
    );

    let fire = json!({"icon": {"kind": "emoji", "value": "\u{1F525}"}});
    let (st_admin, body_admin) =
        patch_raw(&r.http, &r.base, r.ws.id, pub_ch, &r.admin, &fire).await;
    assert_eq!(st_admin, StatusCode::OK, "{body_admin}");
    let v_admin: Value = serde_json::from_str(&body_admin).unwrap();
    assert_eq!(
        v_admin["channel"]["icon"],
        json!({"kind": "emoji", "value": "\u{1F525}"})
    );
}

/// Acceptance #2, #3, #4: all 8 outside-closed-set values return 400 with 0
/// writes, and every vector in `docs/api/channel-icon.vectors.json` (accepted
/// emoji forms + refused sequences + all 4 lock emojis & VS16 variants) gives
/// its exact HTTP 200 / 400 outcome over real HTTP + PG.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0225 I1-I3 #6548)"]
async fn closed_value_refusals_and_emoji_vectors_are_enforced_with_zero_writes() {
    let _guard = test_lock().await;
    let r = setup_rig("vectors").await;
    let ch = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("icon-vec"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    join_channel(&r.su, r.ws.id, ch, r.ws.owner.id).await;

    let eight_outside: Vec<(&str, Value)> = vec![
        ("svg string", json!({"icon": "<svg onload=alert(1)/>"})),
        ("url shape", json!({"icon": "https://evil.test/i.png"})),
        (
            "hex color #RRGGBB",
            json!({"icon": {"kind": "icon", "name": "rocket", "tone": "#FF0000"}}),
        ),
        (
            "unknown kind",
            json!({"icon": {"kind": "svg", "value": "<svg/>"}}),
        ),
        (
            "unknown key",
            json!({"icon": {"kind": "emoji", "value": "\u{1F680}", "extra": 1}}),
        ),
        (
            "over 256 bytes",
            json!({"icon": {"kind": "emoji", "value": "a".repeat(260)}}),
        ),
        (
            "letters in emoji",
            json!({"icon": {"kind": "emoji", "value": "\u{1F680}abc"}}),
        ),
        (
            "icon name outside allowlist",
            json!({"icon": {"kind": "icon", "name": "rocket", "tone": "signal"}}),
        ),
    ];

    let mut baseline_400_body: Option<String> = None;
    for (label, body) in eight_outside {
        let (st, text) = patch_raw(&r.http, &r.base, r.ws.id, ch, &r.owner, &body).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{label}: {text}");
        match &baseline_400_body {
            None => baseline_400_body = Some(text),
            Some(expected) => assert_eq!(
                &text, expected,
                "{label} 400 body must match other invalid icon refusals byte-for-byte"
            ),
        }
    }
    let baseline_400_body = baseline_400_body.expect("baseline 400 body");
    assert_eq!(raw_channel_icon(&r.su, ch).await, None);
    assert_eq!(icon_audit_count(&r.su, r.ws.id, ch).await, 0);

    // Drive every row of `docs/api/channel-icon.vectors.json` over real HTTP.
    let doc: Value = serde_json::from_str(VECTORS_JSON).expect("parse vectors");
    let cases = doc["emojiCases"].as_array().expect("emojiCases");
    for case in cases {
        let input = case["input"].as_str().expect("input");
        let verdict = case["verdict"].as_str().expect("verdict");
        let note = case["note"].as_str().expect("note");
        let body = json!({"icon": {"kind": "emoji", "value": input}});
        let before_icon = raw_channel_icon(&r.su, ch).await;
        let before_audits = icon_audit_count(&r.su, r.ws.id, ch).await;

        let (st, text) = patch_raw(&r.http, &r.base, r.ws.id, ch, &r.owner, &body).await;
        if verdict == "ok" {
            assert_eq!(
                st,
                StatusCode::OK,
                "accepted vector failed ({note}): {text}"
            );
            let parsed: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(
                parsed["channel"]["icon"],
                json!({"kind": "emoji", "value": input}),
                "echo mismatch ({note})"
            );
        } else {
            assert_eq!(
                st,
                StatusCode::BAD_REQUEST,
                "refused vector was not 400 ({note}, expected {verdict}): {text}"
            );
            assert_eq!(
                text, baseline_400_body,
                "refused vector 400 body must not leak which rule rejected it ({note})"
            );
            assert_eq!(
                raw_channel_icon(&r.su, ch).await,
                before_icon,
                "refused vector mutated channel.icon ({note})"
            );
            assert_eq!(
                icon_audit_count(&r.su, r.ws.id, ch).await,
                before_audits,
                "refused vector wrote audit row ({note})"
            );
        }
    }
}

/// Acceptance #5: active expression in same workspace -> 200; unknown,
/// foreign-workspace, hidden, and deleted -> byte-for-byte identical 400.
/// After setting an active expression, hiding (reporting) or deleting it keeps
/// the DB value intact while BOTH channel responses omit `icon` AND the
/// expression image route returns 404.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0225 I1-I3 #6548)"]
async fn team_expression_liveness_and_post_set_hide_or_delete_server_guarantee() {
    let _guard = test_lock().await;
    let r = setup_rig("expr").await;
    let other_ws = seed_workspace(&r.su, "expr-other").await;

    let ch1 = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("icon-expr-hide"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    let ch2 = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("icon-expr-del"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    for ch in [ch1, ch2] {
        join_channel(&r.su, r.ws.id, ch, r.ws.owner.id).await;
        join_channel(&r.su, r.ws.id, ch, r.ws.member.id).await;
    }

    let (active1, sha1) = seed_expression(&r.su, r.ws.id, r.ws.owner.id, "ship_it", "active").await;
    let (active2, sha2) =
        seed_expression(&r.su, r.ws.id, r.ws.owner.id, "party_hat", "active").await;
    let (hidden_expr, _) =
        seed_expression(&r.su, r.ws.id, r.ws.owner.id, "already_hidden", "hidden").await;
    let (deleted_expr, _) =
        seed_expression(&r.su, r.ws.id, r.ws.owner.id, "already_deleted", "deleted").await;
    let (other_ws_expr, _) = seed_expression(
        &r.su,
        other_ws.id,
        other_ws.owner.id,
        "foreign_em",
        "active",
    )
    .await;

    // Four invalid expression references must produce byte-for-byte identical 400s.
    let (st_missing, body_missing) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        ch1,
        &r.owner,
        &json!({"icon": {"kind": "expression", "id": Uuid::new_v4()}}),
    )
    .await;
    assert_eq!(st_missing, StatusCode::BAD_REQUEST, "{body_missing}");

    for (label, bad_id) in [
        ("other workspace active expression", other_ws_expr),
        ("hidden expression", hidden_expr),
        ("deleted expression", deleted_expr),
    ] {
        let (st, body) = patch_raw(
            &r.http,
            &r.base,
            r.ws.id,
            ch1,
            &r.owner,
            &json!({"icon": {"kind": "expression", "id": bad_id}}),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{label}: {body}");
        assert_eq!(
            body, body_missing,
            "{label} 400 body must match unknown id byte-for-byte"
        );
    }
    assert_eq!(raw_channel_icon(&r.su, ch1).await, None);
    assert_eq!(icon_audit_count(&r.su, r.ws.id, ch1).await, 0);

    // Active expressions in the same workspace succeed (200) and appear on list + browse.
    for (ch, expr_id, sha) in [(ch1, active1, &sha1), (ch2, active2, &sha2)] {
        let (st, body) = patch_raw(
            &r.http,
            &r.base,
            r.ws.id,
            ch,
            &r.owner,
            &json!({"icon": {"kind": "expression", "id": expr_id}}),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            v["channel"]["icon"],
            json!({"kind": "expression", "id": expr_id})
        );

        let img_resp = r
            .http
            .get(format!(
                "{}/v1/workspaces/{}/expressions/{}/image?size=small&v={}",
                r.base, r.ws.id, expr_id, sha
            ))
            .bearer_auth(&r.member)
            .send()
            .await
            .expect("GET expression image");
        assert_eq!(img_resp.status(), StatusCode::OK);
    }

    // 1) Report/hide active1 via real HTTP route.
    let report_resp = r
        .http
        .post(format!(
            "{}/v1/workspaces/{}/expressions/{}/report",
            r.base, r.ws.id, active1
        ))
        .bearer_auth(&r.member)
        .json(&json!({"reason": "other", "detail": "test hide"}))
        .send()
        .await
        .expect("report expression");
    assert_eq!(report_resp.status(), StatusCode::OK);

    // DB column keeps stored value (not rewritten by hide), while channel responses
    // omit `icon` AND the expression image route refuses with 404.
    assert_eq!(
        raw_channel_icon(&r.su, ch1).await,
        Some(json!({"kind": "expression", "id": active1}))
    );
    let (st_list, list_body) = get_json(
        &r.http,
        &format!("{}/v1/workspaces/{}/channels", r.base, r.ws.id),
        &r.member,
    )
    .await;
    assert_eq!(st_list, StatusCode::OK);
    let ch1_row = list_body["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == ch1.to_string())
        .expect("ch1 in list");
    assert!(
        ch1_row.get("icon").is_none(),
        "hidden expression icon must be omitted from GET /channels: {ch1_row}"
    );
    let ch2_row = list_body["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == ch2.to_string())
        .expect("ch2 in list");
    assert_eq!(
        ch2_row["icon"],
        json!({"kind": "expression", "id": active2}),
        "active expression on sibling channel remains visible"
    );

    let (st_browse, browse_body) = get_json(
        &r.http,
        &format!("{}/v1/workspaces/{}/channels/browse", r.base, r.ws.id),
        &r.member,
    )
    .await;
    assert_eq!(st_browse, StatusCode::OK);
    let ch1_browse = browse_body["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == ch1.to_string())
        .expect("ch1 in browse");
    assert!(
        ch1_browse.get("icon").is_none(),
        "hidden expression icon must be omitted from GET /channels/browse: {ch1_browse}"
    );

    // PATCH response path while the hidden expression icon is still stored in DB:
    // editing an unrelated field must return 200 with `icon` omitted (not leaking
    // the hidden expression) while leaving the raw column intact (#6575).
    let (st_patch_hidden, patch_hidden_body) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        ch1,
        &r.owner,
        &json!({"name": "icon-expr-hide-renamed"}),
    )
    .await;
    assert_eq!(st_patch_hidden, StatusCode::OK, "{patch_hidden_body}");
    let v_patch_hidden: Value = serde_json::from_str(&patch_hidden_body).unwrap();
    assert!(
        v_patch_hidden["channel"].get("icon").is_none(),
        "hidden expression icon must be omitted from PATCH response: {v_patch_hidden}"
    );
    assert_eq!(
        raw_channel_icon(&r.su, ch1).await,
        Some(json!({"kind": "expression", "id": active1})),
        "unrelated PATCH must preserve stored raw icon column"
    );

    let img_hidden = r
        .http
        .get(format!(
            "{}/v1/workspaces/{}/expressions/{}/image?size=small&v={}",
            r.base, r.ws.id, active1, sha1
        ))
        .bearer_auth(&r.member)
        .send()
        .await
        .expect("GET hidden expression image");
    assert_eq!(img_hidden.status(), StatusCode::NOT_FOUND);

    // Re-submitting the now-hidden expression id returns 400 (identical to unknown id).
    let (st_resubmit, body_resubmit) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        ch1,
        &r.owner,
        &json!({"icon": {"kind": "expression", "id": active1}}),
    )
    .await;
    assert_eq!(st_resubmit, StatusCode::BAD_REQUEST);
    assert_eq!(body_resubmit, body_missing);

    // Clearing the channel whose stored icon points to the hidden expression still
    // records a real change (DB was non-null -> NULL) and writes 1 audit row.
    let audits_before_clear = icon_audit_count(&r.su, r.ws.id, ch1).await;
    let (st_clear, clear_text) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        ch1,
        &r.owner,
        &json!({"icon": null}),
    )
    .await;
    assert_eq!(st_clear, StatusCode::OK, "{clear_text}");
    assert_eq!(raw_channel_icon(&r.su, ch1).await, None);
    assert_eq!(
        icon_audit_count(&r.su, r.ws.id, ch1).await,
        audits_before_clear + 1
    );

    // 2) Delete active2 via real HTTP route.
    let del_resp = r
        .http
        .delete(format!(
            "{}/v1/workspaces/{}/expressions/{}",
            r.base, r.ws.id, active2
        ))
        .bearer_auth(&r.owner)
        .send()
        .await
        .expect("delete expression");
    assert_eq!(del_resp.status(), StatusCode::OK);

    assert_eq!(
        raw_channel_icon(&r.su, ch2).await,
        Some(json!({"kind": "expression", "id": active2}))
    );
    let (_, list_after_del) = get_json(
        &r.http,
        &format!("{}/v1/workspaces/{}/channels", r.base, r.ws.id),
        &r.member,
    )
    .await;
    let ch2_after_del = list_after_del["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == ch2.to_string())
        .expect("ch2 in list");
    assert!(
        ch2_after_del.get("icon").is_none(),
        "deleted expression icon must be omitted from GET /channels"
    );

    // Deleted expression icon must also be omitted from GET /channels/browse and
    // PATCH response paths (#6575).
    let (st_browse_del, browse_after_del) = get_json(
        &r.http,
        &format!("{}/v1/workspaces/{}/channels/browse", r.base, r.ws.id),
        &r.member,
    )
    .await;
    assert_eq!(st_browse_del, StatusCode::OK);
    let ch2_browse_del = browse_after_del["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == ch2.to_string())
        .expect("ch2 in browse after delete");
    assert!(
        ch2_browse_del.get("icon").is_none(),
        "deleted expression icon must be omitted from GET /channels/browse: {ch2_browse_del}"
    );

    let (st_patch_del, patch_del_body) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        ch2,
        &r.owner,
        &json!({"name": "icon-expr-del-renamed"}),
    )
    .await;
    assert_eq!(st_patch_del, StatusCode::OK, "{patch_del_body}");
    let v_patch_del: Value = serde_json::from_str(&patch_del_body).unwrap();
    assert!(
        v_patch_del["channel"].get("icon").is_none(),
        "deleted expression icon must be omitted from PATCH response: {v_patch_del}"
    );

    let img_deleted = r
        .http
        .get(format!(
            "{}/v1/workspaces/{}/expressions/{}/image?size=small&v={}",
            r.base, r.ws.id, active2, sha2
        ))
        .bearer_auth(&r.member)
        .send()
        .await
        .expect("GET deleted expression image");
    assert_eq!(img_deleted.status(), StatusCode::NOT_FOUND);
}

/// Acceptance #6: DM, group DM, and archived channel are refused with the
/// existing 404 rule (both set and clear `null`); `general` allows icon writes;
/// multi-field PATCH judges every field before the first write.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0225 I1-I3 #6548)"]
async fn dm_group_dm_archived_refused_and_general_allowed_with_multi_field_atomicity() {
    let _guard = test_lock().await;
    let r = setup_rig("kinds").await;

    let general = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("general"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    let archived = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("old-room"),
        None,
        Some(r.ws.owner.id),
        true,
        false,
    )
    .await;
    let dm = seed_channel(
        &r.su,
        r.ws.id,
        "dm",
        None,
        Some("pair-hash-1"),
        Some(r.ws.owner.id),
        false,
        false,
    )
    .await;
    let group_dm = seed_channel(
        &r.su,
        r.ws.id,
        "dm",
        Some("group chat"),
        Some(&format!("group:{}", Uuid::new_v4())),
        Some(r.ws.owner.id),
        false,
        false,
    )
    .await;
    for ch in [general, archived, dm, group_dm] {
        join_channel(&r.su, r.ws.id, ch, r.ws.owner.id).await;
    }

    let emoji = json!({"icon": {"kind": "emoji", "value": "\u{1F680}"}});
    let clear = json!({"icon": null});

    // Baseline 404 body for an unknown channel id (both set and clear): DM,
    // group DM, and archived channel refusals must match byte-for-byte (#6575).
    let (st_unknown_set, body_unknown_set) =
        patch_raw(&r.http, &r.base, r.ws.id, Uuid::new_v4(), &r.owner, &emoji).await;
    assert_eq!(st_unknown_set, StatusCode::NOT_FOUND, "{body_unknown_set}");
    let (st_unknown_clear, body_unknown_clear) =
        patch_raw(&r.http, &r.base, r.ws.id, Uuid::new_v4(), &r.owner, &clear).await;
    assert_eq!(
        st_unknown_clear,
        StatusCode::NOT_FOUND,
        "{body_unknown_clear}"
    );
    assert_eq!(body_unknown_clear, body_unknown_set);

    for (label, target) in [
        ("1:1 DM", dm),
        ("group DM", group_dm),
        ("archived channel", archived),
    ] {
        for (op, body, expected_body) in [
            ("set", &emoji, &body_unknown_set),
            ("clear", &clear, &body_unknown_clear),
        ] {
            let (st, text) = patch_raw(&r.http, &r.base, r.ws.id, target, &r.owner, body).await;
            assert_eq!(st, StatusCode::NOT_FOUND, "{label} ({op}): {text}");
            assert_eq!(
                &text, expected_body,
                "{label} ({op}) 404 body must match unknown channel id byte-for-byte"
            );
        }
        assert_eq!(raw_channel_icon(&r.su, target).await, None);
        assert_eq!(icon_audit_count(&r.su, r.ws.id, target).await, 0);
    }

    // `general` allows setting an icon (unlike `name`, which stays 409 locked).
    let (st_gen, body_gen) = patch_raw(&r.http, &r.base, r.ws.id, general, &r.owner, &emoji).await;
    assert_eq!(st_gen, StatusCode::OK, "{body_gen}");
    let v_gen: Value = serde_json::from_str(&body_gen).unwrap();
    assert_eq!(
        v_gen["channel"]["icon"],
        json!({"kind": "emoji", "value": "\u{1F680}"})
    );

    // Multi-field atomicity: renaming `general` + changing icon in one body
    // fails 409 `general_channel_locked` and leaves icon untouched.
    let (st_atomic1, text_atomic1) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        general,
        &r.owner,
        &json!({
            "name": "not-general",
            "icon": {"kind": "emoji", "value": "\u{1F525}"}
        }),
    )
    .await;
    assert_eq!(st_atomic1, StatusCode::CONFLICT, "{text_atomic1}");
    assert_eq!(
        raw_channel_icon(&r.su, general).await,
        Some(json!({"kind": "emoji", "value": "\u{1F680}"}))
    );

    // Multi-field atomicity: valid rename + invalid expression icon fails 400
    // before any write and leaves channel name untouched.
    let room = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("atomic-room"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    join_channel(&r.su, r.ws.id, room, r.ws.owner.id).await;
    let (st_atomic2, text_atomic2) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        room,
        &r.owner,
        &json!({
            "name": "atomic-room-renamed",
            "icon": {"kind": "expression", "id": Uuid::new_v4()}
        }),
    )
    .await;
    assert_eq!(st_atomic2, StatusCode::BAD_REQUEST, "{text_atomic2}");
    let stored_name: String = sqlx::query_scalar("SELECT name FROM channel WHERE id = $1")
        .bind(room)
        .fetch_one(&r.su)
        .await
        .unwrap();
    assert_eq!(stored_name, "atomic-room");
}

/// Acceptance #7: changing writes 1 audit row (`channel.icon`); repeating the
/// same value does 0 writes and 0 audits; `null` clears and omits `icon`; DB
/// CHECK `channel_icon_valid_ck` rejects malformed direct writes.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0225 I1-I3 #6548)"]
async fn audit_idempotency_clear_null_and_db_check_constraint() {
    let _guard = test_lock().await;
    let r = setup_rig("audit").await;

    let ch = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("icon-audit"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    join_channel(&r.su, r.ws.id, ch, r.ws.owner.id).await;

    // 1) Set emoji -> 1 audit row.
    let rocket = json!({"icon": {"kind": "emoji", "value": "\u{1F680}"}});
    let (st1, _) = patch_raw(&r.http, &r.base, r.ws.id, ch, &r.owner, &rocket).await;
    assert_eq!(st1, StatusCode::OK);
    assert_eq!(icon_audit_count(&r.su, r.ws.id, ch).await, 1);

    let detail: Value = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'channel.icon' AND target_id = $2 \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(r.ws.id)
    .bind(ch)
    .fetch_one(&r.su)
    .await
    .unwrap();
    assert_eq!(detail["schema"], "momo.channel.icon.v1");
    assert_eq!(detail["kind"], "emoji");
    assert_eq!(detail["name"], "\u{1F680}");
    assert_eq!(detail["old"], Value::Null);
    assert_eq!(
        detail["new"],
        json!({"kind": "emoji", "value": "\u{1F680}"})
    );
    assert!(
        detail.get("previous_rejected").is_none(),
        "normal icon set must omit previous_rejected: {detail}"
    );

    // 2) Repeat exact same value -> 200, 0 writes (`updated_at` unchanged), 0 new audits.
    let updated_before: chrono::DateTime<chrono::Utc> =
        sqlx::query_scalar("SELECT updated_at FROM channel WHERE id = $1")
            .bind(ch)
            .fetch_one(&r.su)
            .await
            .unwrap();
    let (st_same, _) = patch_raw(&r.http, &r.base, r.ws.id, ch, &r.owner, &rocket).await;
    assert_eq!(st_same, StatusCode::OK);
    let updated_after: chrono::DateTime<chrono::Utc> =
        sqlx::query_scalar("SELECT updated_at FROM channel WHERE id = $1")
            .bind(ch)
            .fetch_one(&r.su)
            .await
            .unwrap();
    assert_eq!(updated_before, updated_after, "same icon must not UPDATE");
    assert_eq!(
        icon_audit_count(&r.su, r.ws.id, ch).await,
        1,
        "same icon must not write a second audit row"
    );

    // 3) Clear with `null` -> 200, key omitted from PATCH/list/browse, 1 new audit row.
    let (st_clear, body_clear) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        ch,
        &r.owner,
        &json!({"icon": null}),
    )
    .await;
    assert_eq!(st_clear, StatusCode::OK, "{body_clear}");
    let v_clear: Value = serde_json::from_str(&body_clear).unwrap();
    assert!(v_clear["channel"].get("icon").is_none());
    assert_eq!(icon_audit_count(&r.su, r.ws.id, ch).await, 2);

    // 4) Repeat `null` -> 200, 0 writes, 0 new audits.
    let (st_clear2, _) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        ch,
        &r.owner,
        &json!({"icon": null}),
    )
    .await;
    assert_eq!(st_clear2, StatusCode::OK);
    assert_eq!(icon_audit_count(&r.su, r.ws.id, ch).await, 2);

    // 5) DB CHECK constraint `channel_icon_valid_ck` (#6548 + tightened in #6575):
    //    verify positive controls (direct writes of every closed kind + exact 256B
    //    boundary + NULL on public and private channels) and negative controls
    //    (non-object, JSON null, >256B independent sample, DM row, unknown/missing
    //    kind, wrong per-kind key sets, invalid value types/ranges/tones), each
    //    asserting SQLSTATE 23514 and exact constraint name `channel_icon_valid_ck`.
    let priv_ch = seed_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("icon-audit-priv"),
        None,
        Some(r.ws.owner.id),
        false,
        false,
    )
    .await;
    let sample_uuid = Uuid::new_v4().to_string();

    // Positive controls on both public and private channels (including the 3
    // allowed tag flags, pirate flag, non-lookalike neighbors, canonical UUID,
    // and all 6 preset tones).
    let mut valid_direct_writes: Vec<(&str, Value)> = vec![
        ("emoji", json!({"kind": "emoji", "value": "\u{1F680}"})),
        (
            "tag flag England",
            json!({"kind": "emoji", "value": ALLOWED_TAG_FLAGS[0]}),
        ),
        (
            "tag flag Scotland",
            json!({"kind": "emoji", "value": ALLOWED_TAG_FLAGS[1]}),
        ),
        (
            "tag flag Wales",
            json!({"kind": "emoji", "value": ALLOWED_TAG_FLAGS[2]}),
        ),
        (
            "pirate flag",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{200D}\u{2620}\u{FE0F}"}),
        ),
        (
            "neighbor magnifying glass U+1F50E",
            json!({"kind": "emoji", "value": "\u{1F50E}"}),
        ),
        (
            "neighbor bell U+1F514",
            json!({"kind": "emoji", "value": "\u{1F514}"}),
        ),
        (
            "neighbor clamp U+1F5DC+VS16",
            json!({"kind": "emoji", "value": "\u{1F5DC}\u{FE0F}"}),
        ),
        (
            "neighbor newspaper U+1F5DE+VS16",
            json!({"kind": "emoji", "value": "\u{1F5DE}\u{FE0F}"}),
        ),
        (
            "neighbor hammer-wrench U+1F6E0+VS16",
            json!({"kind": "emoji", "value": "\u{1F6E0}\u{FE0F}"}),
        ),
        (
            "neighbor oil drum U+1F6E2+VS16",
            json!({"kind": "emoji", "value": "\u{1F6E2}\u{FE0F}"}),
        ),
        (
            "expression",
            json!({"kind": "expression", "id": sample_uuid}),
        ),
    ];
    for tone in momo_messaging::CHANNEL_ICON_TONES {
        valid_direct_writes.push((
            "icon preset tone",
            json!({"kind": "icon", "name": "arrow-up-2", "tone": tone}),
        ));
    }

    for target_ch in [ch, priv_ch] {
        for (label, val) in &valid_direct_writes {
            sqlx::query("UPDATE channel SET icon = $2 WHERE id = $1")
                .bind(target_ch)
                .bind(val)
                .execute(&r.su)
                .await
                .unwrap_or_else(|e| panic!("DB CHECK positive control failed ({label}): {e}"));
        }
        sqlx::query("UPDATE channel SET icon = NULL WHERE id = $1")
            .bind(target_ch)
            .execute(&r.su)
            .await
            .expect("DB CHECK positive control: NULL");
    }

    // Negative controls: non-object and JSON null.
    for (label, bad_sql) in [
        (
            "json string",
            "UPDATE channel SET icon = '\"not-an-object\"'::jsonb WHERE id = $1",
        ),
        (
            "json array",
            "UPDATE channel SET icon = '[]'::jsonb WHERE id = $1",
        ),
        (
            "json null",
            "UPDATE channel SET icon = 'null'::jsonb WHERE id = $1",
        ),
    ] {
        let res = sqlx::query(bad_sql).bind(ch).execute(&r.su).await;
        assert_channel_icon_check_violation(res, label);
    }

    let huge = json!({"kind": "emoji", "value": "a".repeat(250)});
    let res_huge = sqlx::query("UPDATE channel SET icon = $2 WHERE id = $1")
        .bind(ch)
        .bind(&huge)
        .execute(&r.su)
        .await;
    assert_channel_icon_check_violation(res_huge, ">256B emoji jsonb");

    // Tightened kind + per-kind key-set / field-shape / lookalike / tag-flag /
    // canonical expression UUID negative controls (#6575, #6599).
    let mut invalid_objects: Vec<(&str, Value)> = vec![
        ("empty object", json!({})),
        ("missing kind", json!({"value": "\u{1F680}"})),
        ("null kind", json!({"kind": null, "value": "\u{1F680}"})),
        ("non-string kind", json!({"kind": 1, "value": "\u{1F680}"})),
        (
            "unknown kind svg",
            json!({"kind": "svg", "value": "<svg/>"}),
        ),
        (
            "unknown kind url",
            json!({"kind": "url", "value": "https://example.test/i.png"}),
        ),
        ("emoji missing value", json!({"kind": "emoji"})),
        (
            "emoji extra key",
            json!({"kind": "emoji", "value": "\u{1F680}", "extra": 1}),
        ),
        (
            "emoji non-string value",
            json!({"kind": "emoji", "value": 123}),
        ),
        ("emoji null value", json!({"kind": "emoji", "value": null})),
        ("emoji empty value", json!({"kind": "emoji", "value": ""})),
        (
            "emoji >32B value",
            json!({"kind": "emoji", "value": "a".repeat(33)}),
        ),
        (
            "ZWJ-smuggled key",
            json!({"kind": "emoji", "value": "\u{1F680}\u{200D}\u{1F511}"}),
        ),
        (
            "ZWJ-smuggled old key VS16",
            json!({"kind": "emoji", "value": "\u{1F680}\u{200D}\u{1F5DD}\u{FE0F}"}),
        ),
        (
            "ZWJ-smuggled shield VS16",
            json!({"kind": "emoji", "value": "\u{1F680}\u{200D}\u{1F6E1}\u{FE0F}"}),
        ),
        (
            "non-RGI tag flag uscali",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0075}\u{E0073}\u{E0063}\u{E0061}\u{E006C}\u{E0069}\u{E007F}"}),
        ),
        (
            "non-RGI tag flag ustx",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0075}\u{E0073}\u{E0074}\u{E0078}\u{E007F}"}),
        ),
        (
            "uppercase tag flag GBENG",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0047}\u{E0042}\u{E0045}\u{E004E}\u{E0047}\u{E007F}"}),
        ),
        (
            "space tag flag gb eng",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0020}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"}),
        ),
        (
            "space-only tag flag",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0020}\u{E007F}"}),
        ),
        (
            "punctuation tag flag gb!en",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0021}\u{E0065}\u{E006E}\u{E007F}"}),
        ),
        (
            "bare tag characters",
            json!({"kind": "emoji", "value": "\u{E0067}\u{E0062}\u{E007F}"}),
        ),
        (
            "unclosed tag sequence",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0067}\u{E0062}"}),
        ),
        (
            "allowed tag flag + trailing VS16",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}\u{FE0F}"}),
        ),
        (
            "icon missing tone",
            json!({"kind": "icon", "name": "rocket"}),
        ),
        (
            "icon missing name",
            json!({"kind": "icon", "tone": "signal"}),
        ),
        (
            "icon extra key",
            json!({"kind": "icon", "name": "rocket", "tone": "signal", "extra": true}),
        ),
        (
            "icon hex tone",
            json!({"kind": "icon", "name": "rocket", "tone": "#FF0000"}),
        ),
        (
            "icon non-string tone",
            json!({"kind": "icon", "name": "rocket", "tone": 1}),
        ),
        (
            "icon path name",
            json!({"kind": "icon", "name": "../lock", "tone": "default"}),
        ),
        (
            "icon uppercase name",
            json!({"kind": "icon", "name": "Rocket", "tone": "default"}),
        ),
        (
            "icon double hyphen name",
            json!({"kind": "icon", "name": "a--b", "tone": "default"}),
        ),
        (
            "icon empty name",
            json!({"kind": "icon", "name": "", "tone": "default"}),
        ),
        (
            "icon >40 char name",
            json!({"kind": "icon", "name": "a".repeat(41), "tone": "default"}),
        ),
        ("expression missing id", json!({"kind": "expression"})),
        (
            "expression extra key",
            json!({"kind": "expression", "id": sample_uuid, "url": "https://x"}),
        ),
        (
            "expression non-string id",
            json!({"kind": "expression", "id": 123}),
        ),
        (
            "expression null id",
            json!({"kind": "expression", "id": null}),
        ),
        (
            "expression empty id",
            json!({"kind": "expression", "id": ""}),
        ),
        (
            "expression malformed non-uuid id",
            json!({"kind": "expression", "id": "not-a-uuid"}),
        ),
        (
            "expression overlong non-uuid id",
            json!({"kind": "expression", "id": "a".repeat(224)}),
        ),
        (
            "expression non-hyphenated uuid",
            json!({"kind": "expression", "id": sample_uuid.replace('-', "")}),
        ),
        (
            "expression uppercase uuid",
            json!({"kind": "expression", "id": sample_uuid.to_uppercase()}),
        ),
        (
            "expression urn uuid",
            json!({"kind": "expression", "id": format!("urn:uuid:{sample_uuid}")}),
        ),
    ];
    for lookalike in LOCK_EMOJI_REJECT_LIST {
        invalid_objects.push((
            "lookalike emoji in DB CHECK",
            json!({"kind": "emoji", "value": lookalike}),
        ));
    }
    for (label, bad_val) in invalid_objects {
        let res = sqlx::query("UPDATE channel SET icon = $2 WHERE id = $1")
            .bind(ch)
            .bind(&bad_val)
            .execute(&r.su)
            .await;
        assert_channel_icon_check_violation(res, label);
    }

    let dm = seed_channel(
        &r.su,
        r.ws.id,
        "dm",
        None,
        Some("check-dm-key"),
        Some(r.ws.owner.id),
        false,
        false,
    )
    .await;
    let res_dm = sqlx::query(
        "UPDATE channel SET icon = '{\"kind\":\"emoji\",\"value\":\"\u{1F680}\"}'::jsonb WHERE id = $1",
    )
    .bind(dm)
    .execute(&r.su)
    .await;
    assert_channel_icon_check_violation(res_dm, "icon on DM row");
}

/// Acceptance #8 & #9: two workspaces RLS isolation (0 rows across tenants),
/// non-member sees 0 icons of private or browse-off channels on every read
/// surface, and existing membership / messaging / read-state / notification /
/// search contracts behave identically on a channel carrying an icon.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0225 I1-I3 #6548)"]
async fn two_workspaces_rls_non_member_zero_leak_and_existing_contracts_unchanged() {
    let _guard = test_lock().await;
    let r = setup_rig("rls").await;
    let ws2 = seed_workspace(&r.su, "rls-ws2").await;

    let secret_priv = seed_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("priv-icon-room"),
        None,
        Some(r.ws.owner.id),
        false,
        false,
    )
    .await;
    let unlisted_pub = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("unlisted-icon-room"),
        None,
        Some(r.ws.owner.id),
        false,
        false,
    )
    .await;
    let shared_pub = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("shared-icon-room"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    for ch in [secret_priv, unlisted_pub, shared_pub] {
        join_channel(&r.su, r.ws.id, ch, r.ws.owner.id).await;
    }

    // Set distinct icons on all three channels as owner.
    for (ch, emoji) in [
        (secret_priv, "\u{1F98A}"),
        (unlisted_pub, "\u{1F989}"),
        (shared_pub, "\u{1F680}"),
    ] {
        let (st, text) = patch_raw(
            &r.http,
            &r.base,
            r.ws.id,
            ch,
            &r.owner,
            &json!({"icon": {"kind": "emoji", "value": emoji}}),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{text}");
    }

    // 1) Two workspaces RLS: run the exact same query under WS1 (positive control)
    //    and WS2 (negative control) tenant contexts (#6575).
    const RLS_CHANNEL_COUNT_SQL: &str =
        "SELECT count(*), count(icon) FROM channel WHERE id = ANY($1::uuid[])";
    let ws1_ids = [secret_priv, unlisted_pub, shared_pub];

    let (ws1_rows_from_ws1, ws1_icons_from_ws1): (i64, i64) =
        with_tenant_tx(&r.app, r.ws.id, move |conn| {
            Box::pin(async move {
                sqlx::query_as(RLS_CHANNEL_COUNT_SQL)
                    .bind(&ws1_ids[..])
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(momo_db::DbError::from)
            })
        })
        .await
        .expect("ws1 tenant tx");
    assert_eq!(
        (ws1_rows_from_ws1, ws1_icons_from_ws1),
        (3, 3),
        "positive control: WS1 RLS context must observe all 3 WS1 channel rows and their icons"
    );

    let (ws1_rows_from_ws2, ws1_icons_from_ws2): (i64, i64) =
        with_tenant_tx(&r.app, ws2.id, move |conn| {
            Box::pin(async move {
                sqlx::query_as(RLS_CHANNEL_COUNT_SQL)
                    .bind(&ws1_ids[..])
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(momo_db::DbError::from)
            })
        })
        .await
        .expect("ws2 tenant tx");
    assert_eq!(
        (ws1_rows_from_ws2, ws1_icons_from_ws2),
        (0, 0),
        "WS2 RLS context must observe 0 WS1 channel rows and 0 icons"
    );

    // 2) WS1 member who sits in neither `secret_priv` nor `unlisted_pub` sees 0 icons for them.
    let (_, member_list) = get_json(
        &r.http,
        &format!("{}/v1/workspaces/{}/channels", r.base, r.ws.id),
        &r.member,
    )
    .await;
    let member_list_text = member_list.to_string();
    assert!(!member_list_text.contains("\u{1F98A}"));
    assert!(!member_list_text.contains("\u{1F989}"));

    let (_, member_browse) = get_json(
        &r.http,
        &format!("{}/v1/workspaces/{}/channels/browse", r.base, r.ws.id),
        &r.member,
    )
    .await;
    let member_browse_text = member_browse.to_string();
    assert!(!member_browse_text.contains("\u{1F98A}"));
    assert!(!member_browse_text.contains("\u{1F989}"));
    assert!(
        member_browse_text.contains("\u{1F680}"),
        "control: visible public channel icon appears in browse"
    );

    let (st_prev, _) = get_json(
        &r.http,
        &format!(
            "{}/v1/workspaces/{}/channels/{}/preview",
            r.base, r.ws.id, secret_priv
        ),
        &r.member,
    )
    .await;
    assert_eq!(st_prev, StatusCode::NOT_FOUND);

    // 3) Existing membership / message / read-state / notification-pref / search
    //    contracts behave identically on `shared_pub` with an icon set.
    let add_resp = r
        .http
        .post(format!(
            "{}/v1/workspaces/{}/channels/{}/members",
            r.base, r.ws.id, shared_pub
        ))
        .bearer_auth(&r.owner)
        .json(&json!({"memberId": r.ws.member.id}))
        .send()
        .await
        .expect("add member");
    assert_eq!(add_resp.status(), StatusCode::OK);

    let msg_resp = r
        .http
        .post(format!(
            "{}/v1/workspaces/{}/channels/{}/messages",
            r.base, r.ws.id, shared_pub
        ))
        .bearer_auth(&r.member)
        .json(&json!({
            "body": "channel icon regression sentinel xyz987",
            "clientMsgId": Uuid::new_v4(),
        }))
        .send()
        .await
        .expect("send message");
    assert_eq!(msg_resp.status(), StatusCode::CREATED);
    let msg_json: Value = msg_resp.json().await.unwrap();
    let seq = msg_json["seq"].as_i64().expect("seq");

    let read_resp = r
        .http
        .put(format!(
            "{}/v1/workspaces/{}/channels/{}/read-state",
            r.base, r.ws.id, shared_pub
        ))
        .bearer_auth(&r.member)
        .json(&json!({"last_read_seq": seq}))
        .send()
        .await
        .expect("update read-state");
    assert_eq!(read_resp.status(), StatusCode::OK);

    let mute_resp = r
        .http
        .put(format!(
            "{}/v1/workspaces/{}/channels/{}/notification-pref",
            r.base, r.ws.id, shared_pub
        ))
        .bearer_auth(&r.member)
        .json(&json!({"muted": true}))
        .send()
        .await
        .expect("mute channel");
    assert_eq!(mute_resp.status(), StatusCode::OK);

    let (st_search, search_body) = get_json(
        &r.http,
        &format!(
            "{}/v1/workspaces/{}/search/messages?q=xyz987&channel={}",
            r.base, r.ws.id, shared_pub
        ),
        &r.member,
    )
    .await;
    assert_eq!(st_search, StatusCode::OK, "{search_body}");
    assert!(
        search_body.to_string().contains("xyz987"),
        "search must still return channel messages: {search_body}"
    );
}

/// #6575 & #6599 follow-up:
/// 1) Direct DB writes outside the server closed set (SVG in emoji, disallowed
///    preset icon name) are re-validated on every HTTP read path (list, browse,
///    PATCH response, and audit `old`) and emitted as absent.
/// 2) Malformed/disallowed non-NULL stored icons can still be cleared to SQL
///    `NULL` via `PATCH {"icon": null}` (before: treated as `Unchanged` and left
///    stuck in DB), writing 1 audit row with `old: null`, `previous_rejected: true`,
///    and zero raw payload.
/// 3) Pre-existing / legacy rows violating the newly tightened #6599 rules
///    (key, old key, shield + VS16/ZWJ, non-RGI tag flags, uppercase/space/
///    punctuation tags, and malformed `expression.id` `"not-a-uuid"`) are tested
///    inside a rolled-back PG transaction with `channel_icon_valid_ck` dropped
///    locally: every read query (`list_workspace_channels`,
///    `list_browsable_channels_in_tx`, `channel_summary_in_tx`,
///    `lock_channel_edit_target_in_tx`) succeeds without error (no 500),
///    returns `icon: None` while keeping valid siblings intact, increments the
///    value-less read-rejection counter, and lets `set_channel_icon_in_tx` clear
///    them to SQL `NULL` with `previous_rejected: true`.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0225 I1-I3 #6575, #6599)"]
async fn direct_db_writes_revalidated_on_all_read_paths_malformed_clearable_and_broken_expr_id_keeps_list_200(
) {
    let _guard = test_lock().await;
    let r = setup_rig("readval").await;

    let ch_svg = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("icon-direct-svg"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    let ch_preset = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("icon-direct-preset"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    let ch_preset_overwrite = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("icon-direct-preset-over"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    let ch_valid = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("icon-direct-valid"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    for ch in [ch_svg, ch_preset, ch_preset_overwrite, ch_valid] {
        join_channel(&r.su, r.ws.id, ch, r.ws.owner.id).await;
        join_channel(&r.su, r.ws.id, ch, r.ws.member.id).await;
    }

    // Positive control sibling channel set via the normal HTTP path.
    let (st_valid, valid_body) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        ch_valid,
        &r.owner,
        &json!({"icon": {"kind": "emoji", "value": "\u{1F680}"}}),
    )
    .await;
    assert_eq!(st_valid, StatusCode::OK, "{valid_body}");

    // Seed direct-DB values that still pass the tightened DB CHECK shape
    // constraint, yet fail the server closed-set validator.
    let direct_samples = [
        (
            "svg in emoji",
            ch_svg,
            json!({"kind": "emoji", "value": "<svg onload=alert(1)/>"}),
        ),
        (
            "disallowed preset icon",
            ch_preset,
            json!({"kind": "icon", "name": "lock", "tone": "default"}),
        ),
        (
            "disallowed preset icon for overwrite",
            ch_preset_overwrite,
            json!({"kind": "icon", "name": "shield", "tone": "warn"}),
        ),
    ];
    for (label, ch, bad_icon) in &direct_samples {
        sqlx::query("UPDATE channel SET icon = $2 WHERE id = $1")
            .bind(ch)
            .bind(bad_icon)
            .execute(&r.su)
            .await
            .unwrap_or_else(|e| panic!("seed direct DB icon ({label}): {e}"));
    }

    // 1) GET /channels answers 200, omits `icon` on all disallowed direct-DB
    //    rows, and keeps the valid sibling's icon intact.
    let (st_list, list_body) = get_json(
        &r.http,
        &format!("{}/v1/workspaces/{}/channels", r.base, r.ws.id),
        &r.member,
    )
    .await;
    assert_eq!(st_list, StatusCode::OK, "{list_body}");
    let list_channels = list_body["channels"].as_array().expect("channels array");
    for (label, ch, _) in &direct_samples {
        let row = list_channels
            .iter()
            .find(|c| c["id"] == ch.to_string())
            .unwrap_or_else(|| panic!("{label} missing from GET /channels"));
        assert!(
            row.get("icon").is_none(),
            "GET /channels leaked disallowed direct-DB icon ({label}): {row}"
        );
    }
    let valid_list_row = list_channels
        .iter()
        .find(|c| c["id"] == ch_valid.to_string())
        .expect("valid channel in GET /channels");
    assert_eq!(
        valid_list_row["icon"],
        json!({"kind": "emoji", "value": "\u{1F680}"}),
        "positive control: valid sibling icon must still appear in GET /channels"
    );

    // 2) GET /channels/browse likewise answers 200, omits disallowed icons, and
    //    keeps the valid sibling's icon intact.
    let (st_browse, browse_body) = get_json(
        &r.http,
        &format!("{}/v1/workspaces/{}/channels/browse", r.base, r.ws.id),
        &r.member,
    )
    .await;
    assert_eq!(st_browse, StatusCode::OK, "{browse_body}");
    let browse_channels = browse_body["channels"].as_array().expect("browse array");
    for (label, ch, _) in &direct_samples {
        let row = browse_channels
            .iter()
            .find(|c| c["id"] == ch.to_string())
            .unwrap_or_else(|| panic!("{label} missing from GET /channels/browse"));
        assert!(
            row.get("icon").is_none(),
            "GET /channels/browse leaked disallowed direct-DB icon ({label}): {row}"
        );
    }
    let valid_browse_row = browse_channels
        .iter()
        .find(|c| c["id"] == ch_valid.to_string())
        .expect("valid channel in GET /channels/browse");
    assert_eq!(
        valid_browse_row["icon"],
        json!({"kind": "emoji", "value": "\u{1F680}"}),
        "positive control: valid sibling icon must still appear in GET /channels/browse"
    );

    // 3) PATCH response path on unrelated field edits answers 200 and omits
    //    the disallowed stored icons.
    for (label, ch, new_name) in [
        ("svg in emoji", ch_svg, "icon-direct-svg-renamed"),
        ("disallowed preset", ch_preset, "icon-direct-preset-renamed"),
    ] {
        let (st, text) = patch_raw(
            &r.http,
            &r.base,
            r.ws.id,
            ch,
            &r.owner,
            &json!({"name": new_name}),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{label} PATCH rename failed: {text}");
        let v: Value = serde_json::from_str(&text).unwrap();
        assert!(
            v["channel"].get("icon").is_none(),
            "PATCH response leaked disallowed stored icon ({label}): {v}"
        );
    }

    // 4) Clearing disallowed stored values (`{"icon": null}`) rewrites DB to
    //    NULL and records 1 audit row with `old: null`, `previous_rejected: true`,
    //    and zero raw payload.
    for (label, ch, forbidden_substr) in [
        ("svg in emoji", ch_svg, "<svg"),
        ("disallowed preset", ch_preset, "\"lock\""),
    ] {
        assert!(
            raw_channel_icon(&r.su, ch).await.is_some(),
            "precondition: {label} row must still have non-NULL stored icon"
        );
        let audits_before = icon_audit_count(&r.su, r.ws.id, ch).await;
        let (st_clear, clear_text) = patch_raw(
            &r.http,
            &r.base,
            r.ws.id,
            ch,
            &r.owner,
            &json!({"icon": null}),
        )
        .await;
        assert_eq!(st_clear, StatusCode::OK, "clear {label}: {clear_text}");
        let v_clear: Value = serde_json::from_str(&clear_text).unwrap();
        assert!(v_clear["channel"].get("icon").is_none());
        assert_eq!(
            raw_channel_icon(&r.su, ch).await,
            None,
            "clearing {label} must actually rewrite channel.icon to SQL NULL"
        );
        assert_eq!(
            icon_audit_count(&r.su, r.ws.id, ch).await,
            audits_before + 1,
            "clearing {label} must record 1 channel.icon audit row"
        );
        let detail = latest_icon_audit_detail(&r.su, r.ws.id, ch).await;
        assert_eq!(
            detail["old"],
            Value::Null,
            "audit old must not leak disallowed stored icon ({label}): {detail}"
        );
        assert_eq!(detail["new"], Value::Null);
        assert_eq!(
            detail["previous_rejected"],
            Value::Bool(true),
            "audit detail must flag previous_rejected without raw value ({label}): {detail}"
        );
        assert!(
            !detail.to_string().contains(forbidden_substr),
            "audit detail must not echo disallowed raw payload ({label}): {detail}"
        );

        // Second `{"icon": null}` after the column is truly NULL is a no-op (0 new audits).
        let (st_repeat, _) = patch_raw(
            &r.http,
            &r.base,
            r.ws.id,
            ch,
            &r.owner,
            &json!({"icon": null}),
        )
        .await;
        assert_eq!(st_repeat, StatusCode::OK);
        assert_eq!(
            icon_audit_count(&r.su, r.ws.id, ch).await,
            audits_before + 1
        );
    }

    // 5) Overwriting a disallowed stored value with a valid icon writes the
    //    valid value and records audit `old: null`, `previous_rejected: true`.
    let (st_overwrite, overwrite_text) = patch_raw(
        &r.http,
        &r.base,
        r.ws.id,
        ch_preset_overwrite,
        &r.owner,
        &json!({"icon": {"kind": "emoji", "value": "\u{1F525}"}}),
    )
    .await;
    assert_eq!(st_overwrite, StatusCode::OK, "{overwrite_text}");
    assert_eq!(
        raw_channel_icon(&r.su, ch_preset_overwrite).await,
        Some(json!({"kind": "emoji", "value": "\u{1F525}"}))
    );
    let overwrite_detail = latest_icon_audit_detail(&r.su, r.ws.id, ch_preset_overwrite).await;
    assert_eq!(
        overwrite_detail["old"],
        Value::Null,
        "audit old must treat disallowed preset icon as null: {overwrite_detail}"
    );
    assert_eq!(
        overwrite_detail["new"],
        json!({"kind": "emoji", "value": "\u{1F525}"})
    );
    assert_eq!(overwrite_detail["previous_rejected"], Value::Bool(true));

    // 6) Acceptance #3 (#6599) + #6575 broken `expression.id`: simulate rows
    //    stored BEFORE the tightened DB CHECK inside a rolled-back transaction
    //    so `channel_icon_valid_ck` is never mutated outside this transaction.
    let legacy_cases: [(&str, Value); 11] = [
        (
            "legacy key U+1F511",
            json!({"kind": "emoji", "value": "\u{1F511}"}),
        ),
        (
            "legacy key VS16",
            json!({"kind": "emoji", "value": "\u{1F511}\u{FE0F}"}),
        ),
        (
            "legacy old key U+1F5DD",
            json!({"kind": "emoji", "value": "\u{1F5DD}"}),
        ),
        (
            "legacy old key VS16",
            json!({"kind": "emoji", "value": "\u{1F5DD}\u{FE0F}"}),
        ),
        (
            "legacy shield U+1F6E1",
            json!({"kind": "emoji", "value": "\u{1F6E1}"}),
        ),
        (
            "legacy shield VS16",
            json!({"kind": "emoji", "value": "\u{1F6E1}\u{FE0F}"}),
        ),
        (
            "legacy non-RGI tag flag uscali",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0075}\u{E0073}\u{E0063}\u{E0061}\u{E006C}\u{E0069}\u{E007F}"}),
        ),
        (
            "legacy uppercase tag flag GBENG",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0047}\u{E0042}\u{E0045}\u{E004E}\u{E0047}\u{E007F}"}),
        ),
        (
            "legacy space tag flag gb eng",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0020}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"}),
        ),
        (
            "legacy punctuation tag flag gb!en",
            json!({"kind": "emoji", "value": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0021}\u{E0065}\u{E006E}\u{E007F}"}),
        ),
        (
            "legacy malformed expression.id",
            json!({"kind": "expression", "id": "not-a-uuid"}),
        ),
    ];
    let mut legacy_channels: Vec<(&str, Uuid, Value)> = Vec::with_capacity(legacy_cases.len());
    for (idx, (label, val)) in legacy_cases.into_iter().enumerate() {
        let ch = seed_channel(
            &r.su,
            r.ws.id,
            "public",
            Some(&format!("icon-legacy-{idx}")),
            None,
            Some(r.ws.owner.id),
            false,
            true,
        )
        .await;
        join_channel(&r.su, r.ws.id, ch, r.ws.owner.id).await;
        join_channel(&r.su, r.ws.id, ch, r.ws.member.id).await;
        legacy_channels.push((label, ch, val));
    }
    let ch_pos_flag = seed_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("icon-legacy-pos-flag"),
        None,
        Some(r.ws.owner.id),
        false,
        true,
    )
    .await;
    join_channel(&r.su, r.ws.id, ch_pos_flag, r.ws.owner.id).await;
    join_channel(&r.su, r.ws.id, ch_pos_flag, r.ws.member.id).await;

    let mut tx = r.su.begin().await.expect("begin legacy readval tx");
    sqlx::query("ALTER TABLE channel DROP CONSTRAINT channel_icon_valid_ck")
        .execute(&mut *tx)
        .await
        .expect("drop check inside rolled-back tx");
    for (label, ch, val) in &legacy_channels {
        sqlx::query("UPDATE channel SET icon = $2 WHERE id = $1")
            .bind(ch)
            .bind(val)
            .execute(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("seed legacy row ({label}): {e}"));
    }
    sqlx::query("UPDATE channel SET icon = $2 WHERE id = $1")
        .bind(ch_pos_flag)
        .bind(json!({"kind": "emoji", "value": ALLOWED_TAG_FLAGS[0]}))
        .execute(&mut *tx)
        .await
        .expect("seed positive England tag flag");

    // Run every production SQL read and clear helper under the NOBYPASSRLS
    // `momo_app` tenant role so RLS + CHANNEL_VISIBLE_ICON_SQL + Rust read-path
    // revalidation all run together.
    sqlx::query("SET LOCAL ROLE momo_app")
        .execute(&mut *tx)
        .await
        .expect("switch to momo_app inside tx");
    rebind_tenant_guc(&mut tx, r.ws.id)
        .await
        .expect("bind tenant workspace GUC");

    let rejected_before_reads = channel_icon_read_rejected_count();
    let listed = list_workspace_channels(&mut tx, r.ws.id, r.ws.member.id, false, 100)
        .await
        .expect("list_workspace_channels must succeed (not 500) on legacy disallowed icons");
    let browsed = list_browsable_channels_in_tx(&mut tx, r.ws.id, r.ws.member.id, None, None, 100)
        .await
        .expect("list_browsable_channels_in_tx must succeed (not 500) on legacy disallowed icons");

    for (label, ch, _) in &legacy_channels {
        let list_row = listed
            .iter()
            .find(|c| c.id == *ch)
            .unwrap_or_else(|| panic!("{label} missing from list_workspace_channels"));
        assert_eq!(
            list_row.icon, None,
            "list_workspace_channels must degrade legacy value to None ({label})"
        );
        let browse_row = browsed
            .iter()
            .find(|c| c.id == *ch)
            .unwrap_or_else(|| panic!("{label} missing from list_browsable_channels_in_tx"));
        assert_eq!(
            browse_row.icon, None,
            "list_browsable_channels_in_tx must degrade legacy value to None ({label})"
        );
        let summary = channel_summary_in_tx(&mut tx, r.ws.id, r.ws.owner.id, *ch)
            .await
            .unwrap_or_else(|e| panic!("channel_summary_in_tx failed on {label}: {e}"))
            .expect("summary row present");
        assert_eq!(
            summary.icon, None,
            "channel_summary_in_tx must degrade legacy value to None ({label})"
        );
    }

    // Positive control inside the exact same read pass: England tag flag stays intact.
    let pos_list = listed
        .iter()
        .find(|c| c.id == ch_pos_flag)
        .expect("positive England tag flag in list");
    assert_eq!(
        pos_list.icon,
        Some(ChannelIcon::Emoji {
            value: ALLOWED_TAG_FLAGS[0].to_string(),
        })
    );
    let pos_browse = browsed
        .iter()
        .find(|c| c.id == ch_pos_flag)
        .expect("positive England tag flag in browse");
    assert_eq!(
        pos_browse.icon,
        Some(ChannelIcon::Emoji {
            value: ALLOWED_TAG_FLAGS[0].to_string(),
        })
    );
    assert!(
        channel_icon_read_rejected_count() > rejected_before_reads,
        "reading legacy disallowed icons must increment the value-less read-rejection counter"
    );

    // Clearing a legacy disallowed row (key emoji) inside the same tenant role
    // rewrites it to NULL and returns `previous_rejected: true`.
    let (_, ch_legacy_key, _) = &legacy_channels[0];
    let target = lock_channel_edit_target_in_tx(&mut tx, r.ws.id, *ch_legacy_key, r.ws.owner.id)
        .await
        .expect("lock legacy key target")
        .expect("legacy key target present");
    assert_eq!(target.icon, None);
    assert!(target.icon_column_present);
    let change = set_channel_icon_in_tx(&mut tx, &target, &None)
        .await
        .expect("clear legacy key row");
    assert_eq!(
        change,
        ChannelIconChange::Changed {
            previous: None,
            previous_rejected: true,
        }
    );

    tx.rollback().await.expect("rollback legacy readval tx");

    // Post-rollback control: `channel_icon_valid_ck` is completely intact and
    // still rejects direct writes of the new lookalike emoji.
    let res_post_rollback = sqlx::query(
        "UPDATE channel SET icon = '{\"kind\":\"emoji\",\"value\":\"\u{1F511}\"}'::jsonb WHERE id = $1",
    )
    .bind(ch_valid)
    .execute(&r.su)
    .await;
    assert_channel_icon_check_violation(
        res_post_rollback,
        "post-rollback channel_icon_valid_ck must still block U+1F511",
    );
}
