//! #7679 (ADR-0231 D2 · D4 · D5 · D7) — 채널 파일 규칙 ① 격리 PostgreSQL 적합성 시험.
//!
//! `#[ignore]` — 격리 PostgreSQL (`DATABASE_URL`)에 신규 `channel_file_policy` migration과
//! `bootstrap_roles.sql`을 적용한 뒤 실행한다:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!   --test channel_file_policy_pg -- --ignored --test-threads=1
//! ```

#![allow(dead_code)]

use std::net::SocketAddr;

use base64::Engine as _;
use momo_auth::dev_token::{issue_dev_card_in_tx, DevTool, NewDevCard, DEV_SCOPES, FIXED_POLICY};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_server::config::AgentPortConfig;
use momo_server::{build_app, AppState};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool, test_lock,
};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SIGNING: &str = "channel-file-policy-pg-jwt-value";
const TEST_LOGIN_PASS: &str = "channel-file-policy-pg-pass";

struct Human {
    id: Uuid,
    email: String,
}

async fn spawn_server(app_pool: PgPool) -> String {
    let state = AppState::new(
        app_pool,
        TEST_JWT_SIGNING.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_agent_port(AgentPortConfig {
        hosted_delivery_enabled: true,
        subscription_agents_enabled: true,
        ..Default::default()
    })
    .with_hosted_quick_add_enabled(true)
    .with_hosted_quick_add_preview_key([0x5a_u8; 32]);
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr: SocketAddr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    format!("http://{addr}")
}

async fn seed_workspace(su: &PgPool, hint: &str) -> Uuid {
    let id = Uuid::new_v4();
    let slug = format!("cfp-{hint}-{}", &id.simple().to_string()[..8]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(&slug)
        .bind(format!("WS {hint}"))
        .execute(su)
        .await
        .expect("seed workspace");
    id
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, label: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@example.test");
    let handle = format!("u{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(label)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(id)
    .bind(ws)
    .bind(&email)
    .bind(TEST_LOGIN_PASS)
    .execute(su)
    .await
    .expect("seed human auth");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    Human { id, email }
}

async fn seed_agent_with_bearer(su: &PgPool, ws: Uuid, owner: Uuid) -> (Uuid, String) {
    let agent = Uuid::new_v4();
    let handle = format!("ag{}", &agent.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'Organizer Agent', $3)",
    )
    .bind(agent)
    .bind(ws)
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
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent ws membership");
    let raw_part = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let bearer = format!("momo_agent_v1.{ws}.{raw_part}");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:read', 'messages:write'], 'cfp-agent-test')",
    )
    .bind(ws)
    .bind(agent)
    .bind(&bearer)
    .execute(su)
    .await
    .expect("seed agent bearer");
    (agent, bearer)
}

async fn seed_channel(su: &PgPool, ws: Uuid, kind: &str, name: &str, creator: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    let (stored_name, dm_key) = if kind == "dm" {
        (None, Some(format!("dm-{}", id.simple())))
    } else {
        (Some(name), None)
    };
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $6)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(stored_name)
    .bind(dm_key)
    .bind(creator)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("seed channel_seq");
    id
}

async fn seed_group_dm(su: &PgPool, ws: Uuid, name: &str, creator: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by) \
         VALUES ($1, $2, 'dm'::channel_kind, $3, $4, $5)",
    )
    .bind(id)
    .bind(ws)
    .bind(name)
    .bind(format!("group:{id}"))
    .bind(creator)
    .execute(su)
    .await
    .expect("seed group dm");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("seed group dm seq");
    id
}

async fn join_channel(su: &PgPool, ws: Uuid, ch: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role) \
         ON CONFLICT (channel_id, member_id) \
         DO UPDATE SET role = EXCLUDED.role, left_at = NULL",
    )
    .bind(ws)
    .bind(ch)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("join channel");
}

async fn login(http: &reqwest::Client, base: &str, ws: Uuid, human: &Human) -> String {
    let resp = http
        .post(format!("{base}/v1/auth/login"))
        .json(&json!({
            "workspace": ws.to_string(),
            "email": human.email,
            "password": TEST_LOGIN_PASS,
        }))
        .send()
        .await
        .expect("login");
    assert_eq!(resp.status(), StatusCode::OK, "login must succeed");
    let body: Value = resp.json().await.expect("login json");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

async fn send_json(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    bearer: &str,
    payload: Option<Value>,
) -> (StatusCode, Value, String) {
    let mut req = http.request(method, url).bearer_auth(bearer);
    if let Some(body) = payload {
        req = req.json(&body);
    }
    let resp = req.send().await.expect("http request");
    let status = resp.status();
    let text = resp.text().await.expect("http body");
    let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
    (status, parsed, text)
}

async fn set_file_collections_switch(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    owner_bearer: &str,
    enabled: bool,
) {
    let (st, body, _) = send_json(
        http,
        Method::PATCH,
        &format!("{base}/v1/workspaces/{ws}/settings"),
        owner_bearer,
        Some(json!({ "file_collections": enabled })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "toggle switch: {body}");
}

async fn mint_dev_credential(app: &PgPool, ws: Uuid, owner: Uuid) -> String {
    let card = NewDevCard {
        label: "cfp-pg-dev".to_string(),
        tool: DevTool::Cli,
        scopes: DEV_SCOPES.iter().map(|s| s.to_string()).collect(),
        channel_ids: None,
        expires_in_days: 30,
    };
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            issue_dev_card_in_tx(conn, ws, owner, &card, FIXED_POLICY)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("dev tx")
    .expect("dev card")
    .secret
}

async fn register_work_host(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    owner_bearer: &str,
) -> (Uuid, [u8; 32]) {
    let mut seed = [0u8; 32];
    seed[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    seed[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    let public = ed25519_dalek::SigningKey::from_bytes(&seed)
        .verifying_key()
        .to_bytes();
    let (st, body, _) = send_json(
        http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/work-hosts"),
        owner_bearer,
        Some(json!({
            "scope": "workspace",
            "type": "workd",
            "displayName": "cfp-pg-host",
            "publicKey": base64::engine::general_purpose::STANDARD.encode(public),
            "capabilities": { "terminal_attach": false },
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "register host: {body}");
    let id = Uuid::parse_str(body["workHost"]["id"].as_str().unwrap()).unwrap();
    (id, seed)
}

async fn signed_host_request(
    http: &reqwest::Client,
    base: &str,
    method: Method,
    ws: Uuid,
    host: (Uuid, &[u8; 32]),
    path: &str,
    body_bytes: &[u8],
) -> StatusCode {
    let (host_id, seed) = host;
    let digest = momo_wire::signing::sha256_hex(body_bytes);
    let request_id = Uuid::new_v4();
    let sent_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let payload = momo_wire::signing::request_payload(
        method.as_str(),
        path,
        ws,
        host_id,
        sent_at_ms,
        &digest,
        request_id,
    );
    let signature = momo_wire::signing::sign_base64(seed, &payload).expect("sign");
    let mut req = http
        .request(method, format!("{base}{path}"))
        .header("Authorization", format!("MomoHost {host_id}"))
        .header("X-Momo-Work-Host-Sent-At", sent_at_ms.to_string())
        .header("X-Momo-Work-Host-Signature", signature)
        .header("X-Momo-Work-Host-Request-ID", request_id.to_string());
    if !body_bytes.is_empty() {
        req = req
            .header("Content-Type", "application/json")
            .body(body_bytes.to_vec());
    }
    req.send().await.expect("signed host req").status()
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with channel_file_policy migration"]
async fn channel_file_policy_rls_force_unset_session_checks_composite_fk_and_zero_new_bypassrls() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(4).await;

    let ws_a = seed_workspace(&su, "rls-a").await;
    let ws_b = seed_workspace(&su, "rls-b").await;
    let owner_a = seed_human(&su, ws_a, "owner", "Owner A").await;
    let owner_b = seed_human(&su, ws_b, "owner", "Owner B").await;
    let ch_a = seed_channel(&su, ws_a, "public", "alpha", owner_a.id).await;
    let (agent_b, _) = seed_agent_with_bearer(&su, ws_b, owner_b.id).await;

    // Seed one valid row in ws_a as superuser.
    sqlx::query(
        "INSERT INTO channel_file_policy (workspace_id, channel_id, updated_by_member_id) \
         VALUES ($1, $2, $3)",
    )
    .bind(ws_a)
    .bind(ch_a)
    .bind(owner_a.id)
    .execute(&su)
    .await
    .expect("seed policy row");

    // 1. Unset and empty app.workspace_id return 0 rows (not error); matching workspace returns 1.
    {
        let mut conn = app.acquire().await.expect("app conn");
        let unset_cnt: i64 = sqlx::query_scalar("SELECT count(*) FROM channel_file_policy")
            .fetch_one(&mut *conn)
            .await
            .expect("unset GUC must return 0 rows");
        assert_eq!(unset_cnt, 0);

        let mut tx = app.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', '', true)")
            .execute(&mut *tx)
            .await
            .unwrap();
        let empty_cnt: i64 = sqlx::query_scalar("SELECT count(*) FROM channel_file_policy")
            .fetch_one(&mut *tx)
            .await
            .expect("empty GUC must return 0 rows");
        assert_eq!(empty_cnt, 0);
        tx.rollback().await.unwrap();
    }
    let cross_cnt: i64 = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar("SELECT count(*) FROM channel_file_policy")
                .fetch_one(&mut *conn)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .unwrap();
    assert_eq!(cross_cnt, 0, "ws_b must see 0 rows of ws_a");

    let own_cnt: i64 = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar("SELECT count(*) FROM channel_file_policy")
                .fetch_one(&mut *conn)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .unwrap();
    assert_eq!(own_cnt, 1, "positive control: ws_a sees its own policy row");

    // 2. DB CHECK constraints reject out-of-set values and confidential mismatches.
    for bad_sql in [
        "UPDATE channel_file_policy SET export_scope = 'internet' WHERE workspace_id = $1 AND channel_id = $2",
        "UPDATE channel_file_policy SET content_read_ceiling = 'full' WHERE workspace_id = $1 AND channel_id = $2",
        "UPDATE channel_file_policy SET organize_mode = 'chaos' WHERE workspace_id = $1 AND channel_id = $2",
        "UPDATE channel_file_policy SET organize_mode = 'suggest_by_name' WHERE workspace_id = $1 AND channel_id = $2",
        "UPDATE channel_file_policy SET is_confidential = true WHERE workspace_id = $1 AND channel_id = $2",
        "UPDATE channel_file_policy SET revision = 0 WHERE workspace_id = $1 AND channel_id = $2",
    ] {
        let err = sqlx::query(bad_sql)
            .bind(ws_a)
            .bind(ch_a)
            .execute(&su)
            .await
            .expect_err("out-of-set value must be rejected by DB CHECK");
        let code = err.as_database_error().and_then(|e| e.code());
        assert_eq!(code.as_deref(), Some("23514"), "expected check_violation for: {bad_sql}");
    }

    // 3. Composite FK prevents linking another workspace's agent ID.
    let fk_err = sqlx::query(
        "UPDATE channel_file_policy SET organizer_agent_member_id = $3 \
          WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(ws_a)
    .bind(ch_a)
    .bind(agent_b)
    .execute(&su)
    .await
    .expect_err("cross-workspace agent FK must fail");
    assert_eq!(
        fk_err.as_database_error().and_then(|e| e.code()).as_deref(),
        Some("23503")
    );

    // 4. Zero new BYPASSRLS roles beyond the existing 3 poller roles in bootstrap_roles.sql.
    let bypass_roles: Vec<String> = sqlx::query_scalar(
        "SELECT rolname::text FROM pg_roles \
          WHERE rolbypassrls AND NOT rolsuper \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        bypass_roles,
        vec!["momo_notifier", "momo_relay", "momo_worker"]
    );
    let app_bypass: bool = sqlx::query_scalar(
        "SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = 'momo_app'",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(!app_bypass, "momo_app must stay NOSUPERUSER NOBYPASSRLS");
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with channel_file_policy migration"]
async fn get_defaults_without_row_and_patch_authority_matrix_locked_transitions_and_events() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(8).await;
    let base = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "auth").await;
    let ws_owner = seed_human(&su, ws, "owner", "WS Owner").await;
    let ws_admin_in = seed_human(&su, ws, "admin", "WS Admin In").await;
    let ws_admin_out = seed_human(&su, ws, "admin", "WS Admin Out").await;
    let ch_admin = seed_human(&su, ws, "member", "Ch Admin").await;
    let neighbor_admin = seed_human(&su, ws, "member", "Neighbor Admin").await;
    let member = seed_human(&su, ws, "member", "Regular Member").await;
    let guest = seed_human(&su, ws, "guest", "Channel Guest").await;
    let guest_out = seed_human(&su, ws, "guest", "Outside Guest").await;

    let ch = seed_channel(&su, ws, "private", "secret-proj", ws_owner.id).await;
    let other_ch = seed_channel(&su, ws, "public", "neighbor", ws_owner.id).await;

    join_channel(&su, ws, ch, ws_owner.id, "owner").await;
    join_channel(&su, ws, ch, ws_admin_in.id, "member").await;
    join_channel(&su, ws, ch, ch_admin.id, "admin").await;
    join_channel(&su, ws, ch, member.id, "member").await;
    join_channel(&su, ws, ch, guest.id, "guest").await;
    join_channel(&su, ws, other_ch, neighbor_admin.id, "admin").await;
    join_channel(&su, ws, other_ch, guest_out.id, "guest").await;

    let owner_tok = login(&http, &base, ws, &ws_owner).await;
    set_file_collections_switch(&http, &base, ws, &owner_tok, true).await;
    let ws_admin_in_tok = login(&http, &base, ws, &ws_admin_in).await;
    let ws_admin_out_tok = login(&http, &base, ws, &ws_admin_out).await;
    let ch_admin_tok = login(&http, &base, ws, &ch_admin).await;
    let neighbor_admin_tok = login(&http, &base, ws, &neighbor_admin).await;
    let member_tok = login(&http, &base, ws, &member).await;
    let guest_tok = login(&http, &base, ws, &guest).await;
    let guest_out_tok = login(&http, &base, ws, &guest_out).await;

    let url = format!("{base}/v1/workspaces/{ws}/channels/{ch}/file-policy");
    let missing_url = format!(
        "{base}/v1/workspaces/{ws}/channels/{}/file-policy",
        Uuid::new_v4()
    );

    // AC 5: GET on channel with no row returns defaults and inserts 0 rows.
    let (st, body, _) = send_json(&http, Method::GET, &url, &member_tok, None).await;
    assert_eq!(st, StatusCode::OK, "member GET default policy: {body}");
    assert_eq!(body["exportScope"], "workspace");
    assert_eq!(body["contentReadCeiling"], "granted_collections");
    assert_eq!(body["isConfidential"], false);
    assert_eq!(body["organizeMode"], "suggest_confirm");
    assert_eq!(body["newAttachmentMetadataRead"], false);
    assert_eq!(body["allowExceptionRequests"], false);
    assert_eq!(body["weeklyDigestEnabled"], false);
    assert_eq!(body["revision"], 0);
    let rows_after_get: i64 =
        sqlx::query_scalar("SELECT count(*) FROM channel_file_policy WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(rows_after_get, 0, "GET must never create a row");

    // AC 6: Non-member GET (even workspace admin outside channel) matches nonexistent channel 404.
    let (st_missing, _, raw_missing) =
        send_json(&http, Method::GET, &missing_url, &ws_admin_out_tok, None).await;
    let (st_nonmem, _, raw_nonmem) =
        send_json(&http, Method::GET, &url, &ws_admin_out_tok, None).await;
    assert_eq!(st_missing, StatusCode::NOT_FOUND);
    assert_eq!(st_nonmem, st_missing);
    assert_eq!(
        raw_nonmem, raw_missing,
        "non-member GET must match missing channel byte-for-byte"
    );

    // AC 7 positive #1: channel admin PATCH succeeds and records file_collection_event.
    let (st, body, _) = send_json(
        &http,
        Method::PATCH,
        &url,
        &ch_admin_tok,
        Some(json!({
            "expectedRevision": 0,
            "contentReadCeiling": "all_attachments",
            "organizeMode": "auto_collect",
            "newAttachmentMetadataRead": true,
            "allowExceptionRequests": true,
            "weeklyDigestEnabled": true,
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "channel admin PATCH must succeed: {body}"
    );
    assert_eq!(body["revision"], 1);
    assert_eq!(body["contentReadCeiling"], "all_attachments");
    assert_eq!(body["organizeMode"], "auto_collect");
    assert_eq!(body["newAttachmentMetadataRead"], true);
    assert_eq!(body["updatedByMemberId"], ch_admin.id.to_string());

    // AC 7 positive #2: in-channel workspace admin PATCH succeeds.
    let (st, body, _) = send_json(
        &http,
        Method::PATCH,
        &url,
        &ws_admin_in_tok,
        Some(json!({ "expectedRevision": 1, "organizeMode": "on_ask" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "in-channel ws admin PATCH must succeed: {body}"
    );
    assert_eq!(body["revision"], 2);
    assert_eq!(body["organizeMode"], "on_ask");

    // AC 12: Verify two policy_changed rows in file_collection_event with exact actors.
    let event_actors: Vec<Uuid> = sqlx::query_scalar(
        "SELECT actor_member_id FROM file_collection_event \
          WHERE workspace_id = $1 AND channel_id = $2 AND event_kind = 'policy_changed' \
          ORDER BY created_at ASC, id ASC",
    )
    .bind(ws)
    .bind(ch)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(event_actors, vec![ch_admin.id, ws_admin_in.id]);

    // AC 7 negative four: ordinary member, neighbor admin (outside & ordinary member), outside
    // workspace admin, and guest -> all refused with 0 changes.
    for (label, tok, expected_st) in [
        (
            "ordinary member",
            member_tok.as_str(),
            StatusCode::FORBIDDEN,
        ),
        (
            "neighbor admin outside",
            neighbor_admin_tok.as_str(),
            StatusCode::NOT_FOUND,
        ),
        (
            "ws admin outside",
            ws_admin_out_tok.as_str(),
            StatusCode::NOT_FOUND,
        ),
        ("guest", guest_tok.as_str(), StatusCode::FORBIDDEN),
    ] {
        let (st, _, _) = send_json(
            &http,
            Method::PATCH,
            &url,
            tok,
            Some(json!({ "expectedRevision": 2, "organizeMode": "off" })),
        )
        .await;
        assert_eq!(st, expected_st, "{label} PATCH must be refused");
    }
    // Non-member guest PATCH on another private channel must match nonexistent channel 404
    // byte-for-byte (no channel-existence oracle via 403 vs 404).
    let patch_probe = json!({ "expectedRevision": 2, "organizeMode": "off" });
    let (st_guest_missing, _, raw_guest_missing) = send_json(
        &http,
        Method::PATCH,
        &missing_url,
        &guest_out_tok,
        Some(patch_probe.clone()),
    )
    .await;
    let (st_guest_out, _, raw_guest_out) = send_json(
        &http,
        Method::PATCH,
        &url,
        &guest_out_tok,
        Some(patch_probe),
    )
    .await;
    assert_eq!(st_guest_missing, StatusCode::NOT_FOUND);
    assert_eq!(st_guest_out, st_guest_missing);
    assert_eq!(
        raw_guest_out, raw_guest_missing,
        "non-member guest PATCH must match missing channel byte-for-byte"
    );
    // Also test neighbor channel admin who joins target channel as an ordinary member.
    join_channel(&su, ws, ch, neighbor_admin.id, "member").await;
    let (st, _, _) = send_json(
        &http,
        Method::PATCH,
        &url,
        &neighbor_admin_tok,
        Some(json!({ "expectedRevision": 2, "organizeMode": "off" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "neighbor channel admin as ordinary member refused"
    );

    // AC 4 & AC 10: Locked transitions refused with 409 and 0 DB changes.
    for locked_body in [
        json!({ "expectedRevision": 2, "exportScope": "channel_only" }),
        json!({ "expectedRevision": 2, "organizeMode": "suggest_by_name" }),
        json!({ "expectedRevision": 2, "isConfidential": true }),
    ] {
        let (st, err_body, _) =
            send_json(&http, Method::PATCH, &url, &ch_admin_tok, Some(locked_body)).await;
        assert_eq!(
            st,
            StatusCode::CONFLICT,
            "locked transition must return 409"
        );
        assert_eq!(
            err_body["error"]["code"],
            "confidential_transition_not_available"
        );
    }

    // Confirm revision and event count remained untouched across all refusals.
    let rev_now: i64 = sqlx::query_scalar(
        "SELECT revision FROM channel_file_policy WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(rev_now, 2);
    let ev_cnt: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM file_collection_event \
          WHERE workspace_id = $1 AND channel_id = $2 AND event_kind = 'policy_changed'",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(ev_cnt, 2);
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with channel_file_policy migration"]
async fn concurrent_patches_only_one_wins_and_organizer_agent_must_be_seated() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(8).await;
    let base = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "conc").await;
    let other_ws = seed_workspace(&su, "other").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let other_owner = seed_human(&su, other_ws, "owner", "Other Owner").await;
    let ch = seed_channel(&su, ws, "public", "ops", owner.id).await;
    join_channel(&su, ws, ch, owner.id, "owner").await;

    let (seated_agent, _) = seed_agent_with_bearer(&su, ws, owner.id).await;
    let (unseated_agent, _) = seed_agent_with_bearer(&su, ws, owner.id).await;
    let (foreign_agent, _) = seed_agent_with_bearer(&su, other_ws, other_owner.id).await;
    join_channel(&su, ws, ch, seated_agent, "member").await;

    let owner_tok = login(&http, &base, ws, &owner).await;
    set_file_collections_switch(&http, &base, ws, &owner_tok, true).await;
    let url = format!("{base}/v1/workspaces/{ws}/channels/{ch}/file-policy");

    // AC 8: Two concurrent PATCHes at expectedRevision=0 -> exactly one succeeds.
    let (r1, r2) = tokio::join!(
        send_json(
            &http,
            Method::PATCH,
            &url,
            &owner_tok,
            Some(json!({ "expectedRevision": 0, "organizeMode": "off" })),
        ),
        send_json(
            &http,
            Method::PATCH,
            &url,
            &owner_tok,
            Some(json!({ "expectedRevision": 0, "organizeMode": "on_ask" })),
        ),
    );
    let mut statuses = [r1.0, r2.0];
    statuses.sort_by_key(|s| s.as_u16());
    assert_eq!(statuses, [StatusCode::OK, StatusCode::CONFLICT]);

    // AC 9: Seated agent succeeds; unseated agent, human, and foreign-workspace agent refused.
    for bad_agent in [unseated_agent, owner.id, foreign_agent] {
        let (st, err_body, _) = send_json(
            &http,
            Method::PATCH,
            &url,
            &owner_tok,
            Some(json!({
                "expectedRevision": 1,
                "organizerAgentMemberId": bad_agent.to_string(),
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::CONFLICT,
            "unseated/non-agent/foreign agent must fail"
        );
        assert_eq!(err_body["error"]["code"], "organizer_agent_not_in_channel");
    }

    let (st, body, _) = send_json(
        &http,
        Method::PATCH,
        &url,
        &owner_tok,
        Some(json!({
            "expectedRevision": 1,
            "organizerAgentMemberId": seated_agent.to_string(),
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "seated agent must succeed: {body}");
    assert_eq!(body["organizerAgentMemberId"], seated_agent.to_string());
    assert_eq!(body["revision"], 2);

    // Clearing organizer agent with explicit null succeeds.
    let (st, body, _) = send_json(
        &http,
        Method::PATCH,
        &url,
        &owner_tok,
        Some(json!({ "expectedRevision": 2, "organizerAgentMemberId": null })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "clearing organizer agent must succeed: {body}"
    );
    assert!(body["organizerAgentMemberId"].is_null());
    assert_eq!(body["revision"], 3);
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with channel_file_policy migration"]
async fn dm_archived_switch_off_non_person_creds_and_quick_add_confidential_bridge() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(8).await;
    let base = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "edges").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let peer = seed_human(&su, ws, "member", "Peer").await;
    let ch = seed_channel(&su, ws, "public", "general", owner.id).await;
    let archived_ch = seed_channel(&su, ws, "public", "old-room", owner.id).await;
    let dm = seed_channel(&su, ws, "dm", "", owner.id).await;
    let group_dm = seed_group_dm(&su, ws, "trio", owner.id).await;

    for c in [ch, archived_ch, dm, group_dm] {
        join_channel(&su, ws, c, owner.id, "owner").await;
    }
    join_channel(&su, ws, dm, peer.id, "member").await;
    join_channel(&su, ws, group_dm, peer.id, "member").await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(archived_ch)
        .execute(&su)
        .await
        .unwrap();

    let (agent_id, agent_tok) = seed_agent_with_bearer(&su, ws, owner.id).await;
    join_channel(&su, ws, ch, agent_id, "member").await;

    let owner_tok = login(&http, &base, ws, &owner).await;
    let ch_path = format!("/v1/workspaces/{ws}/channels/{ch}/file-policy");
    let ch_url = format!("{base}{ch_path}");
    let patch_body = json!({ "expectedRevision": 0, "organizeMode": "off" });

    // AC 15: Switch off -> GET and PATCH return 404 file_collections_disabled.
    let (st_g, body_g, _) = send_json(&http, Method::GET, &ch_url, &owner_tok, None).await;
    assert_eq!(st_g, StatusCode::NOT_FOUND);
    assert_eq!(body_g["error"]["code"], "file_collections_disabled");
    let (st_p, body_p, _) = send_json(
        &http,
        Method::PATCH,
        &ch_url,
        &owner_tok,
        Some(patch_body.clone()),
    )
    .await;
    assert_eq!(st_p, StatusCode::NOT_FOUND);
    assert_eq!(body_p["error"]["code"], "file_collections_disabled");

    // Turn switch ON.
    set_file_collections_switch(&http, &base, ws, &owner_tok, true).await;

    // AC 13: DM and group DM refused on GET and PATCH.
    for dm_id in [dm, group_dm] {
        let dm_url = format!("{base}/v1/workspaces/{ws}/channels/{dm_id}/file-policy");
        assert_eq!(
            send_json(&http, Method::GET, &dm_url, &owner_tok, None)
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            send_json(
                &http,
                Method::PATCH,
                &dm_url,
                &owner_tok,
                Some(patch_body.clone())
            )
            .await
            .0,
            StatusCode::NOT_FOUND
        );
    }

    // AC 13: Archived channel allows GET (200) and refuses PATCH (409 channel_archived).
    let arch_url = format!("{base}/v1/workspaces/{ws}/channels/{archived_ch}/file-policy");
    assert_eq!(
        send_json(&http, Method::GET, &arch_url, &owner_tok, None)
            .await
            .0,
        StatusCode::OK
    );
    let (st_arch_p, body_arch_p, _) = send_json(
        &http,
        Method::PATCH,
        &arch_url,
        &owner_tok,
        Some(patch_body.clone()),
    )
    .await;
    assert_eq!(st_arch_p, StatusCode::CONFLICT);
    assert_eq!(body_arch_p["error"]["code"], "channel_archived");

    // AC 14: Agent bearer, developer token, and signed work-host all refused (403) on GET & PATCH.
    let dev_tok = mint_dev_credential(&app, ws, owner.id).await;
    let (host_id, host_seed) = register_work_host(&http, &base, ws, &owner_tok).await;

    // Positive controls for agent bearer, dev token, and signed work-host.
    assert_eq!(
        send_json(
            &http,
            Method::GET,
            &format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"),
            &agent_tok,
            None,
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        send_json(
            &http,
            Method::GET,
            &format!("{base}/v1/workspaces/{ws}/channels"),
            &dev_tok,
            None,
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        signed_host_request(
            &http,
            &base,
            Method::GET,
            ws,
            (host_id, &host_seed),
            &format!("/v1/workspaces/{ws}/work-hosts/{host_id}/pending-controls"),
            b"",
        )
        .await,
        StatusCode::OK,
        "control: signed work-host succeeds on allow-listed pending-controls route"
    );

    for (label, tok) in [("agent", agent_tok.as_str()), ("dev", dev_tok.as_str())] {
        assert_eq!(
            send_json(&http, Method::GET, &ch_url, tok, None).await.0,
            StatusCode::FORBIDDEN,
            "{label} GET refused"
        );
        assert_eq!(
            send_json(&http, Method::PATCH, &ch_url, tok, Some(patch_body.clone()))
                .await
                .0,
            StatusCode::FORBIDDEN,
            "{label} PATCH refused"
        );
    }
    let patch_bytes = patch_body.to_string().into_bytes();
    // Signed work hosts fail closed with 401 on any route outside `is_allowed_signed_path`.
    assert_eq!(
        signed_host_request(
            &http,
            &base,
            Method::GET,
            ws,
            (host_id, &host_seed),
            &ch_path,
            b""
        )
        .await,
        StatusCode::UNAUTHORIZED,
        "signed work-host GET refused"
    );
    assert_eq!(
        signed_host_request(
            &http,
            &base,
            Method::PATCH,
            ws,
            (host_id, &host_seed),
            &ch_path,
            &patch_bytes,
        )
        .await,
        StatusCode::UNAUTHORIZED,
        "signed work-host PATCH refused"
    );

    // AC 11: hosted_team_quick_add `channel_is_confidential` reads `channel_file_policy`.
    let qa_url = format!("{base}/v1/workspaces/{ws}/channels/{ch}/hosted-team-agents/addable");
    let (st_qa1, body_qa1, _) = send_json(&http, Method::GET, &qa_url, &owner_tok, None).await;
    assert_eq!(
        st_qa1,
        StatusCode::OK,
        "quick-add list_addable before confidential: {body_qa1}"
    );
    assert_eq!(body_qa1["channel"]["isConfidential"], false);

    sqlx::query(
        "INSERT INTO channel_file_policy \
           (workspace_id, channel_id, export_scope, content_read_ceiling, is_confidential, \
            organize_mode, updated_by_member_id) \
         VALUES ($1, $2, 'channel_only', 'none', true, 'on_ask', $3)",
    )
    .bind(ws)
    .bind(ch)
    .bind(owner.id)
    .execute(&su)
    .await
    .expect("seed confidential policy row");

    let (st_qa2, body_qa2, _) = send_json(&http, Method::GET, &qa_url, &owner_tok, None).await;
    assert_eq!(
        st_qa2,
        StatusCode::OK,
        "quick-add list_addable when confidential: {body_qa2}"
    );
    assert_eq!(body_qa2["channel"]["isConfidential"], true);
    assert_eq!(body_qa2["channel"]["eligibleForQuickAdd"], false);

    // #7946: confidential metadata execution-place judgment against live DB policy & agent site.
    use momo_agent::{
        load_agent_execution_place_in_tx as load_place, AgentExecutionPlace as A,
        COHOSTED_HERMES_BASE_URL,
    };
    use momo_messaging::{
        get_channel_file_policy_in_tx as get_pol, judge_confidential_file_metadata as judge,
        ConfidentialFileMetadataInput as In, ConfidentialFileMetadataVerdict as V,
        ConfidentialMetadataDenyReason as R, FileMetadataCallPurpose as C,
        FileMetadataExecutionPlace as P,
    };
    sqlx::query("UPDATE channel_file_policy SET organizer_agent_member_id=$3 WHERE workspace_id=$1 AND channel_id=$2")
        .bind(ws).bind(ch).bind(agent_id).execute(&su).await.unwrap();
    let (helper_id, _) = seed_agent_with_bearer(&su, ws, owner.id).await;
    let eval = |tc, actor, helper, base_ok| {
        let app = app.clone();
        async move {
            with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    let pol = get_pol(conn, ws, tc, owner.id).await?.unwrap();
                    let pl = load_place(conn, ws, actor).await?;
                    let v = judge(&In {
                        policy: &pol,
                        call_channel_id: tc,
                        base_read_allowed: base_ok,
                        actor_agent_member_id: actor,
                        is_team_helper: helper,
                        execution_place: pl.and_then(|p| P::parse(p.as_str())),
                        call_purpose: C::OrganizeOnAsk,
                    });
                    Ok((pl, v))
                })
            })
            .await
            .unwrap()
        }
    };
    let ok = V::AllowConfidentialNameAndKind;
    let out = V::Deny(R::OutsideServerExecutionPlace);
    let sh = Some(A::SharedRunner);
    assert_eq!(eval(ch, agent_id, false, true).await, (sh, ok));
    assert_eq!(eval(ch, helper_id, true, true).await, (sh, ok));
    let gv = eval(archived_ch, agent_id, false, true).await;
    assert_eq!(gv, (sh, V::GeneralChannelUseExistingPolicy));
    let rv = eval(ch, agent_id, false, false).await;
    assert_eq!(rv, (sh, V::Deny(R::BaseReadRevokedOrDenied)));
    let same = format!("UPDATE agent SET base_url='{COHOSTED_HERMES_BASE_URL}' WHERE workspace_id=$1 AND member_id=$2");
    for (sql, exp_place, exp) in [
        (same.as_str(), Some(A::SameServer), ok),
        ("UPDATE agent SET base_url='https://gateway.invalid/v1',config='{\"execution_mode\":\"dedicated_runner\"}'::jsonb WHERE workspace_id=$1 AND member_id=$2", Some(A::DedicatedRunner), out),
        ("UPDATE agent SET config='{\"execution_mode\":\"member_host\"}'::jsonb WHERE workspace_id=$1 AND member_id=$2", Some(A::LocalMachine), out),
        ("UPDATE agent SET config='{\"execution_mode\":\"hosted_dial_in\"}'::jsonb WHERE workspace_id=$1 AND member_id=$2", Some(A::ExternalConnection), out),
        ("UPDATE agent SET invocation_scope='owner_only',subscription_harness='codex',personal_agent=true,config='{}'::jsonb WHERE workspace_id=$1 AND member_id=$2", Some(A::LocalMachine), out),
        ("UPDATE member SET deleted_at=now() WHERE workspace_id=$1 AND id=$2", None, V::Deny(R::UnknownExecutionPlace)),
    ] {
        sqlx::query(sql).bind(ws).bind(agent_id).execute(&su).await.unwrap();
        assert_eq!(eval(ch, agent_id, false, true).await, (exp_place, exp));
    }
}
