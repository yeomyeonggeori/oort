//! #7505 (ADR-0162 증보 17, AI-E1) — isolated-PG conformance tests for admin
//! channel quick-add of already-connected team hosted agents (`QA-T1` ~ `QA-T14`).
//!
//! Run with isolated PG18 + migrated schema (including the
//! `hosted_quick_add_preview_consumption` migration):
//!   `cargo test -p momo-server --test hosted_team_quick_add_pg -- --ignored --test-threads=1`

mod common;

use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent::{
    in_place_grant::{in_place_grant_payload, RUN_HOLD_CHANNEL_GRANT, RUN_HOLD_KEY},
    AUDIT_CHANNELS_GRANTED, CODE_CLASSIFICATION_PENDING,
};
use momo_auth::{
    compute_snapshot_sha256, derive_preview_key_hkdf_sha256, mint_preview_token,
    QuickAddEffectiveReadTier, QuickAddPreviewBinding, QuickAddSnapshotInput,
    HOSTED_QUICK_ADD_AUDIT_VIA, MAX_HOSTED_APPROVED_CHANNELS,
};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::{AgentPortConfig, RateLimitConfig};
use momo_server::routes::hosted_team_quick_add::{
    AUDIT_QUICK_ADD_REFUSED, CODE_ALREADY_SEATED, CODE_APPROVAL_PREVIEW_EXPIRED,
    CODE_APPROVAL_PREVIEW_REUSED, CODE_APPROVAL_PREVIEW_STALE, CODE_CHANNEL_LIMIT_REACHED,
    CODE_CHANNEL_NOT_ELIGIBLE_QUICK_ADD, CODE_CONNECTION_NOT_READY, CODE_FORBIDDEN,
    CODE_HOSTED_DELIVERY_DISABLED, CODE_INVALID_REQUEST, CODE_NOT_FOUND,
    CODE_PENDING_APPROVAL_EXISTS, CODE_PERSONAL_CONNECTION_REQUIRES_SEAT_REQUEST,
    CODE_SCOPE_COMBINATION_NOT_ELIGIBLE,
};
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::{json, Value};
use uuid::Uuid;

const DEFAULT_TEAM_SCOPES: &[&str] = &["agent:port:connect", "agent:inbox:read", "messages:write"];
const READ_TEAM_SCOPES: &[&str] = &[
    "agent:port:connect",
    "agent:inbox:read",
    "messages:write",
    "messages:read",
];

struct World {
    su: PgPool,
    http: reqwest::Client,
    base: String,
    ws: Uuid,
    preview_key: [u8; 32],
}

#[derive(Clone)]
struct Person {
    id: Uuid,
    token: String,
}

#[derive(Clone)]
struct HostedSeed {
    agent_id: Uuid,
    connection_id: Uuid,
    token_id: Uuid,
}

struct ServerKnobs {
    hosted_delivery_enabled: bool,
    hosted_quick_add_enabled: bool,
    channel_access_layer_enabled: bool,
    preview_key: [u8; 32],
}

impl Default for ServerKnobs {
    fn default() -> Self {
        Self {
            hosted_delivery_enabled: true,
            hosted_quick_add_enabled: true,
            channel_access_layer_enabled: true,
            preview_key: derive_preview_key_hkdf_sha256(TEST_JWT_SECRET.as_bytes()),
        }
    }
}

impl World {
    async fn boot(knobs: ServerKnobs) -> Self {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let state = AppState::new(
            momo_app_pool().await,
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_rate_limit(RateLimitConfig::default())
        .with_agent_port(AgentPortConfig {
            hosted_delivery_enabled: knobs.hosted_delivery_enabled,
            subscription_agents_enabled: true,
            ..Default::default()
        })
        .with_channel_access_layer_enabled(knobs.channel_access_layer_enabled)
        .with_team_agent_archive_enabled(true)
        .with_hosted_quick_add_enabled(knobs.hosted_quick_add_enabled)
        .with_hosted_quick_add_preview_key(knobs.preview_key);
        let base = serve_state_with_connect_info(state).await;
        let ws = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "INSERT INTO workspace (id, slug, name, settings) VALUES ('{ws}', 'qa-{ws}', 'qa', \
               '{{\"member_personal_hosted_connections\": true}}'::jsonb)"
        ))
        .execute(&su)
        .await
        .expect("seed workspace");
        World {
            su,
            http: reqwest::Client::new(),
            base,
            ws,
            preview_key: knobs.preview_key,
        }
    }

    async fn human(&self, name: &str, ws_role: &str) -> Person {
        let (ws, id) = (self.ws, Uuid::new_v4());
        let email = format!("{id}@quick-add.test");
        sqlx::raw_sql(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{id}', '{ws}', 'human', '{name}', 'u{h}'); \
             INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
               VALUES ('{id}', '{ws}', '{email}', true, momo_password_hash('{TEST_PASSWORD}')); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) \
               VALUES ('{ws}', '{id}', '{ws_role}');",
            h = &id.simple().to_string()[..10],
        ))
        .execute(&self.su)
        .await
        .expect("seed human");
        let token = common::login(&self.http, &self.base, ws, &email).await;
        Person { id, token }
    }

    async fn channel(&self, name: &str, kind: &str, browse_listed: bool, archived: bool) -> Uuid {
        let (ws, ch) = (self.ws, Uuid::new_v4());
        let archived_expr = if archived { "now()" } else { "NULL" };
        let dm_key_expr = if kind == "dm" {
            format!("'qa-dm-{ch}'")
        } else {
            "NULL".to_string()
        };
        sqlx::raw_sql(&format!(
            "INSERT INTO channel (id, workspace_id, kind, name, browse_listed, archived_at, dm_key) \
               VALUES ('{ch}', '{ws}', '{kind}', '{name}', {browse_listed}, {archived_expr}, {dm_key_expr}); \
             INSERT INTO channel_seq (workspace_id, channel_id, last_seq) \
               VALUES ('{ws}', '{ch}', 0);"
        ))
        .execute(&self.su)
        .await
        .expect("seed channel");
        ch
    }

    async fn seat(&self, channel_id: Uuid, member_id: Uuid, role: &str) {
        sqlx::raw_sql(&format!(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
               VALUES ('{ws}', '{channel_id}', '{member_id}', '{role}') \
             ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL, role = EXCLUDED.role;",
            ws = self.ws,
        ))
        .execute(&self.su)
        .await
        .expect("seat member");
    }

    async fn team_connection(
        &self,
        creator: Uuid,
        name: &str,
        scopes: &[&str],
        approved_channels: &[Uuid],
    ) -> HostedSeed {
        let (ws, agent, conn, tok) = (self.ws, Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let scopes_sql = format!(
            "ARRAY[{}]::text[]",
            scopes
                .iter()
                .map(|s| format!("'{s}'"))
                .collect::<Vec<_>>()
                .join(",")
        );
        let chs_sql = if approved_channels.is_empty() {
            "ARRAY[]::uuid[]".to_string()
        } else {
            format!(
                "ARRAY[{}]::uuid[]",
                approved_channels
                    .iter()
                    .map(|id| format!("'{id}'"))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        };
        sqlx::raw_sql(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{agent}', '{ws}', 'agent', '{name}', 't{h}'); \
             INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, \
                                classification, classification_status, classification_source, \
                                classified_at, max_concurrent_runs) \
               VALUES ('{agent}', '{ws}', 'hosted-agent', 'https://hosted-agent.invalid/disabled', \
                       '{creator}', '{{\"execution_mode\":\"hosted_dial_in\"}}'::jsonb, 'team', \
                       'classified', 'team_registration', now(), 2); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) \
               VALUES ('{ws}', '{agent}', 'member'); \
             INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
               VALUES ('{agent}', '{ws}', '{creator}', false); \
             INSERT INTO hosted_agent_connection (id, workspace_id, agent_member_id, status, \
                 pairing_consumed_at, detected_at, detected_by, confirmed_by, confirmed_at, \
                 approved_channel_ids, approved_scopes, created_by) \
               VALUES ('{conn}', '{ws}', '{agent}', 'detected', now(), now(), '{creator}', \
                       '{creator}', now(), {chs_sql}, {scopes_sql}, '{creator}'); \
             INSERT INTO token (id, workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                                credential_class, hosted_connection_id, audience, created_by) \
               VALUES ('{tok}', '{ws}', 'agent_bearer', '{agent}', digest('{conn}-qa', 'sha256'), \
                       {scopes_sql}, 'hosted agent port', 'hosted_active', '{conn}', \
                       '/v1/mcp/agent-port', '{creator}'); \
             UPDATE hosted_agent_connection SET status = 'active', proved_at = now(), \
                    proved_by = '{agent}', active_token_id = '{tok}' \
              WHERE workspace_id = '{ws}' AND id = '{conn}';",
            h = &agent.simple().to_string()[..10],
        ))
        .execute(&self.su)
        .await
        .expect("seed team hosted connection");
        HostedSeed {
            agent_id: agent,
            connection_id: conn,
            token_id: tok,
        }
    }

    /// A team connection whose host signed in: an access token for half an hour and a refresh token for
    /// thirty days, in the shape the code exchange leaves them.
    async fn signed_in_connection(&self, creator: Uuid, name: &str) -> HostedSeed {
        let seed = self
            .team_connection(creator, name, DEFAULT_TEAM_SCOPES, &[])
            .await;
        let (ws, agent, conn) = (self.ws, seed.agent_id, seed.connection_id);
        let (access, request) = (Uuid::new_v4(), Uuid::new_v4());
        let scopes = format!("'{{{}}}'::text[]", DEFAULT_TEAM_SCOPES.join(","));
        let token = |id: Uuid, class: &str, life: &str| {
            format!(
                "INSERT INTO token (id, workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                                    credential_class, hosted_connection_id, audience, expires_at, \
                                    oauth_client_id, oauth_request_id) \
                   VALUES ('{id}', '{ws}', 'agent_bearer', '{agent}', digest('{id}', 'sha256'), {scopes}, \
                           'hosted agent port', '{class}', '{conn}', '/v1/mcp/agent-port', \
                           now() + interval '{life}', 'qa-client', '{request}');"
            )
        };
        sqlx::raw_sql(&format!(
            "UPDATE token SET revoked_at = now() WHERE id = '{old}'; \
             UPDATE hosted_agent_connection SET auth_mode = 'oauth', pairing_consumed_at = NULL \
              WHERE id = '{conn}'; \
             INSERT INTO hosted_oauth_authorization_request (id, workspace_id, hosted_connection_id, \
                 agent_member_id, request_nonce, client_id, redirect_uri, resource, requested_scopes, \
                 approved_scopes, code_challenge, code_challenge_method, status, decided_by, code_hash, \
                 code_expires_at) \
               VALUES ('{request}', '{ws}', '{conn}', '{agent}', '{request}', 'qa-client', \
                       'https://client.example/callback', '/v1/mcp/agent-port', {scopes}, {scopes}, \
                       repeat('c', 43), 'S256', 'approved', '{creator}', digest('{request}', 'sha256'), \
                       now() + interval '10 minutes'); \
             {access_row} {refresh_row} \
             UPDATE hosted_agent_connection SET active_token_id = '{access}' WHERE id = '{conn}';",
            old = seed.token_id,
            access_row = token(access, "hosted_oauth_access", "30 minutes"),
            refresh_row = token(Uuid::new_v4(), "hosted_oauth_refresh", "30 days"),
        ))
        .execute(&self.su)
        .await
        .expect("the host signs in");
        HostedSeed {
            token_id: access,
            ..seed
        }
    }

    /// The credential of `class` is a minute past its end, as if the clock had been turned.
    async fn pass_the_end(&self, seed: &HostedSeed, class: &str) {
        let moved = sqlx::query(
            "UPDATE token SET expires_at = now() - interval '1 minute' \
              WHERE hosted_connection_id = $1 AND credential_class = $2",
        )
        .bind(seed.connection_id)
        .bind(class)
        .execute(&self.su)
        .await
        .expect("turn the clock");
        assert_eq!(moved.rows_affected(), 1, "{class}");
    }

    async fn personal_connection(&self, owner: Uuid, name: &str) -> HostedSeed {
        let (ws, agent, conn, tok) = (self.ws, Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        sqlx::raw_sql(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{agent}', '{ws}', 'agent', '{name}', 'p{h}'); \
             INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, \
                                classification, classification_status, classification_source, \
                                classified_at, personal_external_owner_id, max_concurrent_runs) \
               VALUES ('{agent}', '{ws}', 'hosted-agent', 'https://hosted-agent.invalid/disabled', \
                       '{owner}', '{{\"execution_mode\":\"hosted_dial_in\"}}'::jsonb, 'personal', \
                       'classified', 'self_registration', now(), '{owner}', 2); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) \
               VALUES ('{ws}', '{agent}', 'member'); \
             INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
               VALUES ('{agent}', '{ws}', '{owner}', false); \
             INSERT INTO hosted_agent_connection (id, workspace_id, agent_member_id, status, \
                 pairing_consumed_at, detected_at, detected_by, confirmed_by, confirmed_at, \
                 approved_scopes, created_by) \
               VALUES ('{conn}', '{ws}', '{agent}', 'detected', now(), now(), '{owner}', \
                       '{owner}', now(), ARRAY['agent:port:connect','agent:inbox:read','messages:write']::text[], '{owner}'); \
             INSERT INTO token (id, workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                                credential_class, hosted_connection_id, audience, created_by) \
               VALUES ('{tok}', '{ws}', 'agent_bearer', '{agent}', digest('{conn}-pqa', 'sha256'), \
                       ARRAY['agent:port:connect','agent:inbox:read','messages:write']::text[], \
                       'hosted agent port', 'hosted_active', '{conn}', '/v1/mcp/agent-port', '{owner}'); \
             UPDATE hosted_agent_connection SET status = 'active', proved_at = now(), \
                    proved_by = '{agent}', active_token_id = '{tok}' \
              WHERE workspace_id = '{ws}' AND id = '{conn}';",
            h = &agent.simple().to_string()[..10],
        ))
        .execute(&self.su)
        .await
        .expect("seed personal hosted connection");
        HostedSeed {
            agent_id: agent,
            connection_id: conn,
            token_id: tok,
        }
    }

    async fn get_addable(&self, bearer: &str, ch: Uuid) -> (u16, Option<String>, Value) {
        let url = format!(
            "{}/v1/workspaces/{}/channels/{ch}/hosted-team-agents/addable",
            self.base, self.ws
        );
        let resp = self
            .http
            .get(url)
            .bearer_auth(bearer)
            .send()
            .await
            .expect("GET addable");
        let status = resp.status().as_u16();
        let cc = resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        (status, cc, resp.json().await.unwrap_or(Value::Null))
    }

    async fn post_approve(
        &self,
        bearer: &str,
        ch: Uuid,
        conn: Uuid,
        body: Value,
    ) -> (u16, Option<String>, Value) {
        let url = format!(
            "{}/v1/workspaces/{}/channels/{ch}/hosted-team-agents/{conn}/approve",
            self.base, self.ws
        );
        let resp = self
            .http
            .post(url)
            .bearer_auth(bearer)
            .json(&body)
            .send()
            .await
            .expect("POST approve");
        let status = resp.status().as_u16();
        let cc = resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        (status, cc, resp.json().await.unwrap_or(Value::Null))
    }

    async fn count_sql(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sql)
            .fetch_one(&self.su)
            .await
            .expect("count query")
    }
}

/// The preview token of one connection in the list, when it is listed.
fn preview_of(body: &Value, seed: &HostedSeed) -> Option<Value> {
    body["candidates"]
        .as_array()
        .expect("candidates")
        .iter()
        .find(|candidate| candidate["connectionId"] == seed.connection_id.to_string())
        .map(|candidate| candidate["previewToken"].clone())
}

fn error_code(body: &Value) -> Option<&str> {
    body.get("error")
        .and_then(|e| e.get("code"))
        .and_then(Value::as_str)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB with hosted_quick_add_preview_consumption"]
async fn qa_t1_t14_approver_boundary_and_no_store_headers() {
    let _guard = test_lock().await;
    let w = World::boot(ServerKnobs::default()).await;
    let admin = w.human("Admin", "owner").await;
    let outside_admin = w.human("OutsideAdmin", "admin").await;
    let member = w.human("Member", "member").await;
    let ch_admin_only = w.human("ChannelAdminOnly", "member").await;
    let guest = w.human("Guest", "guest").await;

    let pub_ch = w.channel("team-pub", "public", true, false).await;
    let priv_ch = w.channel("team-priv", "private", false, false).await;
    w.seat(pub_ch, admin.id, "member").await;
    w.seat(priv_ch, admin.id, "member").await;
    w.seat(pub_ch, member.id, "member").await;
    w.seat(pub_ch, ch_admin_only.id, "admin").await;

    let guest_ch = w.channel("with-guest", "public", true, false).await;
    w.seat(guest_ch, admin.id, "member").await;
    w.seat(guest_ch, guest.id, "guest").await;

    let team = w
        .team_connection(admin.id, "Muse", DEFAULT_TEAM_SCOPES, &[])
        .await;

    // Unauthenticated -> 401 + Cache-Control: no-store
    let unauth = w
        .http
        .get(format!(
            "{}/v1/workspaces/{}/channels/{pub_ch}/hosted-team-agents/addable",
            w.base, w.ws
        ))
        .send()
        .await
        .expect("unauth GET");
    assert_eq!(unauth.status().as_u16(), 401);
    assert_eq!(
        unauth
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );

    // Ordinary member, channel-admin-only, guest -> 403 forbidden + no-store (0 connection exposure)
    for caller in [&member, &ch_admin_only, &guest] {
        let (st, cc, body) = w.get_addable(&caller.token, pub_ch).await;
        assert_eq!(st, 403);
        assert_eq!(cc.as_deref(), Some("no-store"));
        assert_eq!(error_code(&body), Some(CODE_FORBIDDEN));
        assert!(body.get("candidates").is_none());

        let (pst, pcc, pbody) = w
            .post_approve(
                &caller.token,
                pub_ch,
                team.connection_id,
                json!({"previewToken": "qapv1.x.y"}),
            )
            .await;
        assert_eq!(pst, 403);
        assert_eq!(pcc.as_deref(), Some("no-store"));
        assert_eq!(error_code(&pbody), Some(CODE_FORBIDDEN));
    }

    // Outsider workspace admin on BOTH public and private channel -> 404 not_found (existence hidden)
    for ch in [pub_ch, priv_ch] {
        let (st, cc, body) = w.get_addable(&outside_admin.token, ch).await;
        assert_eq!(st, 404);
        assert_eq!(cc.as_deref(), Some("no-store"));
        assert_eq!(error_code(&body), Some(CODE_NOT_FOUND));

        let (pst, pcc, pbody) = w
            .post_approve(
                &outside_admin.token,
                ch,
                team.connection_id,
                json!({"previewToken": "qapv1.x.y"}),
            )
            .await;
        assert_eq!(pst, 404);
        assert_eq!(pcc.as_deref(), Some("no-store"));
        assert_eq!(error_code(&pbody), Some(CODE_NOT_FOUND));
    }

    // In-channel workspace admin -> 200 OK + no-store + 0 secrets
    let (st, cc, body) = w.get_addable(&admin.token, pub_ch).await;
    assert_eq!(st, 200);
    assert_eq!(cc.as_deref(), Some("no-store"));
    let cands = body["candidates"].as_array().expect("candidates array");
    assert_eq!(cands.len(), 1);
    assert_eq!(cands[0]["classification"], "team");
    assert_eq!(cands[0]["executionPlace"], "external_connection");
    assert!(cands[0]["verifiedBrandBadge"].is_null());
    assert_eq!(cands[0]["jobsEnqueuedOnApprove"], 0);
    let raw_text = body.to_string();
    assert!(!raw_text.contains("token_hash"));
    assert!(!raw_text.contains("doorbell_secret"));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB with hosted_quick_add_preview_consumption"]
async fn qa_t2_t3_switches_channel_exclusions_and_connection_readiness() {
    let _guard = test_lock().await;
    // Switch OFF (hosted_quick_add_enabled = false) -> 409 hosted_delivery_disabled on GET & POST
    let w_off = World::boot(ServerKnobs {
        hosted_quick_add_enabled: false,
        ..Default::default()
    })
    .await;
    let admin_off = w_off.human("AdminOff", "owner").await;
    let ch_off = w_off.channel("general", "public", true, false).await;
    w_off.seat(ch_off, admin_off.id, "member").await;
    let team_off = w_off
        .team_connection(admin_off.id, "Muse", DEFAULT_TEAM_SCOPES, &[])
        .await;
    let (st, _, body) = w_off.get_addable(&admin_off.token, ch_off).await;
    assert_eq!(st, 409);
    assert_eq!(error_code(&body), Some(CODE_HOSTED_DELIVERY_DISABLED));
    let (pst, _, pbody) = w_off
        .post_approve(
            &admin_off.token,
            ch_off,
            team_off.connection_id,
            json!({"previewToken": "qapv1.x.y"}),
        )
        .await;
    assert_eq!(pst, 409);
    assert_eq!(error_code(&pbody), Some(CODE_HOSTED_DELIVERY_DISABLED));

    // Switches ON: test guest room, archived channel, DM, pending classification, paused, owner_only
    let w = World::boot(ServerKnobs::default()).await;
    let admin = w.human("Admin", "owner").await;
    let other_admin = w.human("OtherAdmin", "admin").await;
    let guest = w.human("Guest", "guest").await;

    let clean_ch = w.channel("clean", "public", true, false).await;
    let guest_ch = w.channel("guests", "public", true, false).await;
    let archived_ch = w.channel("archived", "public", true, true).await;
    let dm_ch = w.channel("dm-room", "dm", false, false).await;
    let nameless_dm = w.channel("one-to-one", "dm", false, false).await;
    sqlx::query("UPDATE channel SET name = NULL WHERE id = $1")
        .bind(nameless_dm)
        .execute(&w.su)
        .await
        .unwrap();
    for ch in [clean_ch, guest_ch, archived_ch, dm_ch, nameless_dm] {
        w.seat(ch, admin.id, "member").await;
    }
    w.seat(clean_ch, other_admin.id, "member").await;
    w.seat(guest_ch, guest.id, "guest").await;

    let ready = w
        .team_connection(admin.id, "Ready", DEFAULT_TEAM_SCOPES, &[])
        .await;
    let paused = w
        .team_connection(admin.id, "Paused", DEFAULT_TEAM_SCOPES, &[])
        .await;
    sqlx::raw_sql(&format!(
        "UPDATE agent_profile SET paused = true WHERE workspace_id = '{}' AND agent_member_id = '{}';",
        w.ws, paused.agent_id
    ))
    .execute(&w.su)
    .await
    .unwrap();
    // Seed an owner-bound pending-classification agent (`owner_human_id = admin.id` kept).
    let pending_cls = w
        .team_connection(admin.id, "PendingCls", DEFAULT_TEAM_SCOPES, &[])
        .await;
    sqlx::raw_sql(&format!(
        "UPDATE agent SET classification_status = 'pending', classification = NULL, \
                classification_source = NULL, classified_at = NULL \
          WHERE workspace_id = '{}' AND member_id = '{}';",
        w.ws, pending_cls.agent_id
    ))
    .execute(&w.su)
    .await
    .unwrap();

    // Excluded rooms return 200 with eligibleForQuickAdd=false, candidates=[] on GET, 409 on POST
    for (ch, expected_reason) in [
        (guest_ch, "has_guests"),
        (archived_ch, "archived"),
        (dm_ch, "dm"),
        (nameless_dm, "dm"),
    ] {
        let (st, _, body) = w.get_addable(&admin.token, ch).await;
        assert_eq!(st, 200, "{expected_reason}: {body}");
        assert!(body["channel"]["channelName"].is_string(), "{body}");
        assert_eq!(body["channel"]["eligibleForQuickAdd"], false);
        assert_eq!(body["channel"]["ineligibleReason"], expected_reason);
        assert_eq!(body["candidates"].as_array().unwrap().len(), 0);

        let (pst, _, pbody) = w
            .post_approve(
                &admin.token,
                ch,
                ready.connection_id,
                json!({"previewToken": "qapv1.x.y"}),
            )
            .await;
        assert_eq!(pst, 409);
        assert_eq!(
            error_code(&pbody),
            Some(CODE_CHANNEL_NOT_ELIGIBLE_QUICK_ADD)
        );
    }

    // Clean channel lists ONLY `ready` for BOTH the pending agent's owner and another admin
    // (`paused` and owner-bound `pending_cls` are excluded from one-click candidates).
    for caller in [&admin, &other_admin] {
        let (st, _, body) = w.get_addable(&caller.token, clean_ch).await;
        assert_eq!(st, 200);
        let cands = body["candidates"].as_array().unwrap();
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0]["connectionId"], ready.connection_id.to_string());
    }

    // Direct POST on paused -> 409 connection_not_ready
    let (pst, _, pbody) = w
        .post_approve(
            &admin.token,
            clean_ch,
            paused.connection_id,
            json!({"previewToken": "qapv1.x.y"}),
        )
        .await;
    assert_eq!(pst, 409);
    assert_eq!(error_code(&pbody), Some(CODE_CONNECTION_NOT_READY));

    // Owner-bound pending classification:
    // - owner (`admin`) -> 409 classification_pending (NOT 409 personal_connection_requires_seat_request)
    // - non-owner (`other_admin`) -> 404 not_found (existence does not leak)
    let (pst, _, pbody) = w
        .post_approve(
            &admin.token,
            clean_ch,
            pending_cls.connection_id,
            json!({"previewToken": "qapv1.x.y"}),
        )
        .await;
    assert_eq!(pst, 409);
    assert_eq!(error_code(&pbody), Some(CODE_CLASSIFICATION_PENDING));

    let (nost, _, nobody) = w
        .post_approve(
            &other_admin.token,
            clean_ch,
            pending_cls.connection_id,
            json!({"previewToken": "qapv1.x.y"}),
        )
        .await;
    assert_eq!(nost, 404);
    assert_eq!(error_code(&nobody), Some(CODE_NOT_FOUND));
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM audit_log WHERE workspace_id = '{}' AND action = '{AUDIT_QUICK_ADD_REFUSED}'",
            w.ws
        ))
        .await,
        0
    );
}

/// QA-T3 (ADR-0162 증보 21 DP2): a host that signed in and rests past its access token is attached, so
/// it is listed, one press seats it, and a call in that channel queues its work. With the refresh token
/// past its end too it is neither listed nor taken, also by a preview that was read while it was. RED:
/// the access token's own end, by hand, in the list (0 candidates) or in the confirmation (409).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB with hosted_quick_add_preview_consumption"]
async fn qa_t3_a_host_that_rests_past_its_access_token_is_listed_seated_and_called() {
    let _guard = test_lock().await;
    let w = World::boot(ServerKnobs::default()).await;
    let admin = w.human("Admin", "owner").await;
    let ch = w.channel("rest", "public", true, false).await;
    w.seat(ch, admin.id, "member").await;
    let resting = w.signed_in_connection(admin.id, "Resting").await;
    let gone = w.signed_in_connection(admin.id, "Gone").await;
    for seed in [&resting, &gone] {
        w.pass_the_end(seed, "hosted_oauth_access").await;
    }

    let (st, _, body) = w.get_addable(&admin.token, ch).await;
    assert_eq!(st, 200, "{body}");
    let while_it_rested = preview_of(&body, &gone).expect("resting, so listed");

    w.pass_the_end(&gone, "hosted_oauth_refresh").await;
    let (_, _, body) = w.get_addable(&admin.token, ch).await;
    assert_eq!(
        preview_of(&body, &gone),
        None,
        "nothing left to renew: {body}"
    );
    let (st, _, refused) = w
        .post_approve(
            &admin.token,
            ch,
            gone.connection_id,
            json!({"previewToken": while_it_rested}),
        )
        .await;
    assert_eq!(
        (st, error_code(&refused)),
        (409, Some(CODE_CONNECTION_NOT_READY))
    );

    let preview = preview_of(&body, &resting).expect("still listed");
    let (st, _, seated) = w
        .post_approve(
            &admin.token,
            ch,
            resting.connection_id,
            json!({"previewToken": preview}),
        )
        .await;
    assert_eq!(st, 200, "{seated}");
    let handle: String = sqlx::query_scalar("SELECT handle FROM member WHERE id = $1")
        .bind(resting.agent_id)
        .fetch_one(&w.su)
        .await
        .expect("handle");
    let sent = w
        .http
        .post(format!(
            "{}/v1/workspaces/{}/channels/{ch}/messages",
            w.base, w.ws
        ))
        .bearer_auth(&admin.token)
        .json(&json!({"clientMsgId": Uuid::new_v4(), "body": format!("@{handle} 정리해 주세요")}))
        .send()
        .await
        .expect("send");
    assert!(sent.status().is_success(), "{}", sent.status());
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{}' AND kind = 'agent_job' \
                AND partition_key = '{}'",
            w.ws, resting.agent_id
        ))
        .await,
        1,
        "the call is queued for it"
    );
}

/// QA-T3 (증보 17 QA1 ②): an archived agent's connection stays attached while its host rests, and the
/// agent is neither listed nor seated, also by a preview that was read before the archive. Restored, it is
/// both again. RED: either archive clause, the list's or `WideningTarget::is_ready`'s.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB with hosted_quick_add_preview_consumption"]
async fn qa_t3_an_archived_agent_is_neither_listed_nor_seated_until_it_is_restored() {
    let _guard = test_lock().await;
    let w = World::boot(ServerKnobs::default()).await;
    let admin = w.human("Admin", "owner").await;
    let ch = w.channel("archive", "public", true, false).await;
    w.seat(ch, admin.id, "member").await;
    let seed = w.signed_in_connection(admin.id, "Archived").await;
    w.pass_the_end(&seed, "hosted_oauth_access").await;
    let turn = |to: &'static str| {
        let (w, admin, seed) = (&w, &admin, &seed);
        async move {
            let answer = w
                .http
                .post(format!(
                    "{}/v1/workspaces/{}/agents/{}/{to}",
                    w.base, w.ws, seed.agent_id
                ))
                .bearer_auth(&admin.token)
                .send()
                .await
                .expect(to);
            assert_eq!(answer.status().as_u16(), 200, "{to}");
        }
    };
    let press = |preview: Value| {
        let (w, admin, seed) = (&w, &admin, &seed);
        async move {
            let (st, _, body) = w
                .post_approve(
                    &admin.token,
                    ch,
                    seed.connection_id,
                    json!({"previewToken": preview}),
                )
                .await;
            (st, error_code(&body).map(str::to_string))
        }
    };
    let seats = format!(
        "SELECT (SELECT count(*) FROM membership WHERE member_id = '{}') \
              + (SELECT cardinality(approved_channel_ids) FROM hosted_agent_connection WHERE id = '{}')",
        seed.agent_id, seed.connection_id
    );

    let (_, _, body) = w.get_addable(&admin.token, ch).await;
    let before = preview_of(&body, &seed).expect("working, so listed");
    turn("archive").await;
    let (_, _, body) = w.get_addable(&admin.token, ch).await;
    assert_eq!(
        (preview_of(&body, &seed).is_some(), press(before).await),
        (false, (409, Some(CODE_CONNECTION_NOT_READY.to_string()))),
        "{body}"
    );
    assert_eq!(w.count_sql(&seats).await, 0, "no seat and no approval");

    turn("restore").await;
    let (_, _, body) = w.get_addable(&admin.token, ch).await;
    let again = preview_of(&body, &seed).expect("restored, so listed");
    assert_eq!(press(again).await, (200, None));
    assert_eq!(w.count_sql(&seats).await, 2, "one seat and its approval");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB with hosted_quick_add_preview_consumption"]
async fn qa_t4_scope_matrix_truthful_read_tier_and_zero_widening() {
    let _guard = test_lock().await;
    let w = World::boot(ServerKnobs {
        channel_access_layer_enabled: false,
        ..Default::default()
    })
    .await;
    let admin = w.human("Admin", "owner").await;
    let ch = w.channel("eng", "public", true, false).await;
    w.seat(ch, admin.id, "member").await;

    // 1. messages:read + never_tiered + access_layer_enabled=false -> excluded (OD-Q2)
    let read_untiered = w
        .team_connection(admin.id, "ReadUntiered", READ_TEAM_SCOPES, &[])
        .await;
    // 2. Pre-seated via ordinary membership with live tier ③ (`history`) -> MUST be truthfully shown!
    let pre_seated_hist = w
        .team_connection(admin.id, "PreSeatedHist", READ_TEAM_SCOPES, &[])
        .await;
    w.seat(ch, pre_seated_hist.agent_id, "member").await;
    let grant_id = Uuid::new_v4();
    sqlx::raw_sql(&format!(
        "INSERT INTO agent_channel_read_grant \
           (id, workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ('{grant_id}', '{}', '{ch}', '{}', 'history', 'direct_channel_add', '{}');",
        w.ws, pre_seated_hist.agent_id, admin.id
    ))
    .execute(&w.su)
    .await
    .unwrap();

    // 3. Disallowed high-priv scope `workspace:initiate` -> excluded (OD-Q3)
    let with_initiate = w
        .team_connection(
            admin.id,
            "WithInit",
            &[
                "agent:port:connect",
                "agent:inbox:read",
                "messages:write",
                "workspace:initiate",
            ],
            &[],
        )
        .await;

    let (st, _, body) = w.get_addable(&admin.token, ch).await;
    assert_eq!(st, 200);
    let cands = body["candidates"].as_array().unwrap();
    assert_eq!(cands.len(), 1);
    assert_eq!(
        cands[0]["connectionId"],
        pre_seated_hist.connection_id.to_string()
    );
    assert_eq!(cands[0]["effectiveReadTier"], "history");
    assert_eq!(cands[0]["effectiveReadGrantId"], grant_id.to_string());
    assert!(cands[0]["effectiveReadApprovedAtMs"].as_i64().is_some());
    assert_eq!(cands[0]["alreadyChannelMember"], true);

    // Approve pre_seated_hist -> 200, audit records effective_read_tier = "history", 0 new read_grant rows
    let token = cands[0]["previewToken"].as_str().unwrap().to_string();
    let (ast, _, abody) = w
        .post_approve(
            &admin.token,
            ch,
            pre_seated_hist.connection_id,
            json!({"previewToken": token}),
        )
        .await;
    assert_eq!(ast, 200);
    assert_eq!(abody["effectiveReadTier"], "history");
    assert_eq!(abody["effectiveReadGrantId"], grant_id.to_string());
    assert_eq!(abody["jobsEnqueued"], 0);
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM agent_channel_read_grant WHERE workspace_id = '{}' AND agent_member_id = '{}'",
            w.ws, pre_seated_hist.agent_id
        ))
        .await,
        1
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM agent_team_memory_grant WHERE workspace_id = '{}'",
            w.ws
        ))
        .await,
        0
    );

    // Direct POST on read_untiered & with_initiate with validly minted token -> 409 scope_combination_not_eligible
    for bad in [&read_untiered, &with_initiate] {
        let binding = QuickAddPreviewBinding {
            workspace_id: w.ws,
            channel_id: ch,
            connection_id: bad.connection_id,
            agent_member_id: bad.agent_id,
            approver_member_id: admin.id,
        };
        let (tok, _) = mint_preview_token(
            &w.preview_key,
            binding,
            [0u8; 32],
            chrono::Utc::now().timestamp_millis(),
        );
        let (pst, _, pbody) = w
            .post_approve(
                &admin.token,
                ch,
                bad.connection_id,
                json!({"previewToken": tok}),
            )
            .await;
        assert_eq!(pst, 409);
        assert_eq!(
            error_code(&pbody),
            Some(CODE_SCOPE_COMBINATION_NOT_ELIGIBLE)
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB with hosted_quick_add_preview_consumption"]
async fn qa_t5_t6_atomic_zero_jobs_concurrent_double_click_reseat_and_cap() {
    let _guard = test_lock().await;
    let w = World::boot(ServerKnobs::default()).await;
    let admin = w.human("Admin", "owner").await;
    let ch = w.channel("ops", "public", true, false).await;
    w.seat(ch, admin.id, "member").await;

    let team = w
        .team_connection(admin.id, "Muse", DEFAULT_TEAM_SCOPES, &[])
        .await;

    let (st, _, body) = w.get_addable(&admin.token, ch).await;
    assert_eq!(st, 200);
    let token = body["candidates"][0]["previewToken"]
        .as_str()
        .unwrap()
        .to_string();

    // Concurrent double-click with the SAME previewToken -> exactly 1x200 + 1x409 already_seated
    let (r1, r2) = tokio::join!(
        w.post_approve(
            &admin.token,
            ch,
            team.connection_id,
            json!({"previewToken": token})
        ),
        w.post_approve(
            &admin.token,
            ch,
            team.connection_id,
            json!({"previewToken": token})
        ),
    );
    let mut statuses = [r1.0, r2.0];
    statuses.sort();
    assert_eq!(statuses, [200, 409]);
    let loser = if r1.0 == 409 { &r1.2 } else { &r2.2 };
    assert_eq!(error_code(loser), Some(CODE_ALREADY_SEATED));

    // Exactly 1 success audit, 0 refusal audits, 0 runs, 0 jobs, 0 inbox rows
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM audit_log WHERE workspace_id = '{}' AND action = '{AUDIT_CHANNELS_GRANTED}' AND detail->>'via' = '{HOSTED_QUICK_ADD_AUDIT_VIA}'",
            w.ws
        ))
        .await,
        1
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM audit_log WHERE workspace_id = '{}' AND action = '{AUDIT_QUICK_ADD_REFUSED}'",
            w.ws
        ))
        .await,
        0
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM agent_run WHERE workspace_id = '{}'",
            w.ws
        ))
        .await,
        0
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{}' AND kind = 'agent_job'",
            w.ws
        ))
        .await,
        0
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM hosted_agent_inbox_event WHERE workspace_id = '{}'",
            w.ws
        ))
        .await,
        0
    );

    // Re-seat after remove_member (left_at IS NOT NULL) -> fresh preview succeeds with reSeated=true
    sqlx::raw_sql(&format!(
        "UPDATE membership SET left_at = now() WHERE workspace_id = '{}' AND channel_id = '{ch}' AND member_id = '{}';",
        w.ws, team.agent_id
    ))
    .execute(&w.su)
    .await
    .unwrap();
    let (st2, _, body2) = w.get_addable(&admin.token, ch).await;
    assert_eq!(st2, 200);
    assert_eq!(body2["candidates"][0]["reSeat"], true);
    let token2 = body2["candidates"][0]["previewToken"]
        .as_str()
        .unwrap()
        .to_string();
    let (ast2, _, abody2) = w
        .post_approve(
            &admin.token,
            ch,
            team.connection_id,
            json!({"previewToken": token2}),
        )
        .await;
    assert_eq!(ast2, 200);
    assert_eq!(abody2["reSeated"], true);
    assert_eq!(abody2["jobsEnqueued"], 0);

    // 50-channel cap -> excluded from GET, POST returns 409 channel_limit_reached
    let mut fifty = Vec::with_capacity(MAX_HOSTED_APPROVED_CHANNELS);
    for _ in 0..MAX_HOSTED_APPROVED_CHANNELS {
        fifty.push(Uuid::new_v4());
    }
    let capped = w
        .team_connection(admin.id, "Capped", DEFAULT_TEAM_SCOPES, &fifty)
        .await;
    let binding = QuickAddPreviewBinding {
        workspace_id: w.ws,
        channel_id: ch,
        connection_id: capped.connection_id,
        agent_member_id: capped.agent_id,
        approver_member_id: admin.id,
    };
    let (cap_tok, _) = mint_preview_token(
        &w.preview_key,
        binding,
        [0u8; 32],
        chrono::Utc::now().timestamp_millis(),
    );
    let (cst, _, cbody) = w
        .post_approve(
            &admin.token,
            ch,
            capped.connection_id,
            json!({"previewToken": cap_tok}),
        )
        .await;
    assert_eq!(cst, 409);
    assert_eq!(error_code(&cbody), Some(CODE_CHANNEL_LIMIT_REACHED));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB with hosted_quick_add_preview_consumption"]
async fn qa_t7_pending_approval_conflict_never_auto_runs_waiting_work() {
    let _guard = test_lock().await;
    let w = World::boot(ServerKnobs::default()).await;
    let admin = w.human("Admin", "owner").await;
    let ch = w.channel("pending-room", "public", true, false).await;
    w.seat(ch, admin.id, "member").await;
    let team = w
        .team_connection(admin.id, "Muse", DEFAULT_TEAM_SCOPES, &[])
        .await;

    // Fetch a valid preview BEFORE a pending in-place grant card arrives.
    let (st, _, body) = w.get_addable(&admin.token, ch).await;
    assert_eq!(st, 200);
    let token = body["candidates"][0]["previewToken"]
        .as_str()
        .unwrap()
        .to_string();

    // Seed a pending in-place grant card + awaiting_approval run.
    let run_id = Uuid::new_v4();
    let trigger_msg_id = Uuid::new_v4();
    let payload = in_place_grant_payload(
        team.agent_id,
        admin.id,
        team.connection_id,
        ch,
        "pending-room",
        trigger_msg_id,
    );
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, channel_id, agent_member_id, status, input) \
         VALUES ($1, $2, $3, $4, 'awaiting_approval', jsonb_build_object($5::text, $6::text))",
    )
    .bind(run_id)
    .bind(w.ws)
    .bind(ch)
    .bind(team.agent_id)
    .bind(RUN_HOLD_KEY)
    .bind(RUN_HOLD_CHANNEL_GRANT)
    .execute(&w.su)
    .await
    .unwrap();
    let approval_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO approval (id, workspace_id, run_id, channel_id, requested_by, action_type, status, payload, expires_at) \
         VALUES ($1, $2, $3, $4, $5, 'workspace_action', 'pending', $6, now() + interval '1 hour')",
    )
    .bind(approval_id)
    .bind(w.ws)
    .bind(run_id)
    .bind(ch)
    .bind(team.agent_id)
    .bind(&payload)
    .execute(&w.su)
    .await
    .unwrap();

    // GET excludes it; POST returns 409 pending_approval_exists with 0 writes, 0 jobs, run untouched.
    let (gst, _, gbody) = w.get_addable(&admin.token, ch).await;
    assert_eq!(gst, 200);
    assert_eq!(gbody["candidates"].as_array().unwrap().len(), 0);

    let (pst, _, pbody) = w
        .post_approve(
            &admin.token,
            ch,
            team.connection_id,
            json!({"previewToken": token}),
        )
        .await;
    assert_eq!(pst, 409);
    assert_eq!(error_code(&pbody), Some(CODE_PENDING_APPROVAL_EXISTS));

    let run_status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(run_id)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(run_status, "awaiting_approval");
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{}' AND kind = 'agent_job'",
            w.ws
        ))
        .await,
        0
    );

    // Once the pending card is rejected, quick-add succeeds with 0 jobs!
    sqlx::raw_sql(&format!(
        "UPDATE approval SET status = 'rejected', decided_by = '{}' WHERE id = '{approval_id}';",
        admin.id
    ))
    .execute(&w.su)
    .await
    .unwrap();
    let (pst2, _, pbody2) = w
        .post_approve(
            &admin.token,
            ch,
            team.connection_id,
            json!({"previewToken": token}),
        )
        .await;
    assert_eq!(pst2, 200);
    assert_eq!(pbody2["jobsEnqueued"], 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB with hosted_quick_add_preview_consumption"]
async fn qa_t8_personal_connection_separation_and_px2_preserved() {
    let _guard = test_lock().await;
    let w = World::boot(ServerKnobs::default()).await;
    let admin = w.human("Admin", "owner").await;
    let other_admin = w.human("OtherAdmin", "admin").await;
    let member = w.human("Member", "member").await;
    let ch = w.channel("shared", "public", true, false).await;
    w.seat(ch, admin.id, "member").await;
    w.seat(ch, other_admin.id, "member").await;
    w.seat(ch, member.id, "member").await;

    let admin_personal = w.personal_connection(admin.id, "AdminMine").await;
    let member_personal = w.personal_connection(member.id, "MemberMine").await;

    // 0 personal connections in GET addable
    let (st, _, body) = w.get_addable(&admin.token, ch).await;
    assert_eq!(st, 200);
    assert_eq!(body["candidates"].as_array().unwrap().len(), 0);

    // Foreign personal connection -> 404 not_found (non-existence oracle, 0 refusal audits)
    let (fst, _, fbody) = w
        .post_approve(
            &admin.token,
            ch,
            member_personal.connection_id,
            json!({"previewToken": "qapv1.x.y"}),
        )
        .await;
    assert_eq!(fst, 404);
    assert_eq!(error_code(&fbody), Some(CODE_NOT_FOUND));
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM audit_log WHERE workspace_id = '{}' AND action = '{AUDIT_QUICK_ADD_REFUSED}'",
            w.ws
        ))
        .await,
        0
    );

    // Admin's own personal connection -> 409 personal_connection_requires_seat_request (+ 1 separate-tx audit)
    let (ost, _, obody) = w
        .post_approve(
            &admin.token,
            ch,
            admin_personal.connection_id,
            json!({"previewToken": "qapv1.x.y"}),
        )
        .await;
    assert_eq!(ost, 409);
    assert_eq!(
        error_code(&obody),
        Some(CODE_PERSONAL_CONNECTION_REQUIRES_SEAT_REQUEST)
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM audit_log WHERE workspace_id = '{}' AND action = '{AUDIT_QUICK_ADD_REFUSED}' AND detail->>'refusal_code' = '{CODE_PERSONAL_CONNECTION_REQUIRES_SEAT_REQUEST}'",
            w.ws
        ))
        .await,
        1
    );

    // Existing PX2 seat-request + self-approval refusal + other-admin approval still work!
    let req_resp = w
        .http
        .post(format!(
            "{}/v1/workspaces/{}/hosted-agent-connections/{}/seat-requests",
            w.base, w.ws, admin_personal.connection_id
        ))
        .bearer_auth(&admin.token)
        .json(&json!({"channelId": ch}))
        .send()
        .await
        .unwrap();
    assert_eq!(req_resp.status().as_u16(), 201);
    let req_body: Value = req_resp.json().await.unwrap();
    let seat_req_id = req_body["seatRequestId"].as_str().unwrap();

    // Owner self-approval -> 403 seat_request_self_approval
    let self_dec = w
        .http
        .post(format!(
            "{}/v1/workspaces/{}/hosted-seat-requests/{seat_req_id}/decision",
            w.base, w.ws
        ))
        .bearer_auth(&admin.token)
        .json(&json!({"approve": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(self_dec.status().as_u16(), 403);

    // Other admin in channel -> 200 approved
    let other_dec = w
        .http
        .post(format!(
            "{}/v1/workspaces/{}/hosted-seat-requests/{seat_req_id}/decision",
            w.base, w.ws
        ))
        .bearer_auth(&other_admin.token)
        .json(&json!({"approve": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(other_dec.status().as_u16(), 200);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB with hosted_quick_add_preview_consumption"]
async fn qa_t9_t10_toctou_stale_expired_replay_cross_ws_and_bounded_refusal_audit() {
    let _guard = test_lock().await;
    let w = World::boot(ServerKnobs::default()).await;
    let admin = w.human("Admin", "owner").await;
    let admin2 = w.human("Admin2", "admin").await;
    let ch = w.channel("toctou", "public", true, false).await;
    w.seat(ch, admin.id, "member").await;
    w.seat(ch, admin2.id, "member").await;

    let team = w
        .team_connection(admin.id, "Muse", READ_TEAM_SCOPES, &[])
        .await;

    // 1. Get preview, then mutate agent_channel_read_grant (S9) -> 409 approval_preview_stale + refusal audit 1
    let (_, _, preview_body) = w.get_addable(&admin.token, ch).await;
    let stale_tok = preview_body["candidates"][0]["previewToken"]
        .as_str()
        .unwrap()
        .to_string();
    sqlx::raw_sql(&format!(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ('{}', '{ch}', '{}', 'history', 'direct_channel_add', '{}');",
        w.ws, team.agent_id, admin.id
    ))
    .execute(&w.su)
    .await
    .unwrap();
    let (st, _, body) = w
        .post_approve(
            &admin.token,
            ch,
            team.connection_id,
            json!({"previewToken": stale_tok}),
        )
        .await;
    assert_eq!(st, 409);
    assert_eq!(error_code(&body), Some(CODE_APPROVAL_PREVIEW_STALE));
    // Repeat identical refusal within 60s -> deduped (still exactly 1 refusal audit row!)
    let (st_dup, _, _) = w
        .post_approve(
            &admin.token,
            ch,
            team.connection_id,
            json!({"previewToken": stale_tok}),
        )
        .await;
    assert_eq!(st_dup, 409);
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM audit_log WHERE workspace_id = '{}' AND action = '{AUDIT_QUICK_ADD_REFUSED}' AND detail->>'refusal_code' = '{CODE_APPROVAL_PREVIEW_STALE}'",
            w.ws
        ))
        .await,
        1
    );

    // 2. Expired token (> 5 min old) -> 409 approval_preview_expired + 1 refusal audit
    let binding = QuickAddPreviewBinding {
        workspace_id: w.ws,
        channel_id: ch,
        connection_id: team.connection_id,
        agent_member_id: team.agent_id,
        approver_member_id: admin.id,
    };
    let (expired_tok, _) = mint_preview_token(
        &w.preview_key,
        binding,
        [1u8; 32],
        chrono::Utc::now().timestamp_millis() - 400_000,
    );
    let (est, _, ebody) = w
        .post_approve(
            &admin.token,
            ch,
            team.connection_id,
            json!({"previewToken": expired_tok}),
        )
        .await;
    assert_eq!(est, 409);
    assert_eq!(error_code(&ebody), Some(CODE_APPROVAL_PREVIEW_EXPIRED));

    // 3. Wrong approver (admin2 submits admin's previewToken) & App JWT in previewToken -> 409 approval_preview_stale
    let (_, _, fresh_body) = w.get_addable(&admin.token, ch).await;
    let admin_tok = fresh_body["candidates"][0]["previewToken"]
        .as_str()
        .unwrap()
        .to_string();
    let (wst, _, wbody) = w
        .post_approve(
            &admin2.token,
            ch,
            team.connection_id,
            json!({"previewToken": admin_tok}),
        )
        .await;
    assert_eq!(wst, 409);
    assert_eq!(error_code(&wbody), Some(CODE_APPROVAL_PREVIEW_STALE));

    let (jst, _, jbody) = w
        .post_approve(
            &admin.token,
            ch,
            team.connection_id,
            json!({"previewToken": admin.token}),
        )
        .await;
    assert_eq!(jst, 409);
    assert_eq!(error_code(&jbody), Some(CODE_APPROVAL_PREVIEW_STALE));

    // 4. Replay after approve -> remove -> resubmit same token T within 5 min -> 409 approval_preview_reused
    let (ok_st, _, _) = w
        .post_approve(
            &admin.token,
            ch,
            team.connection_id,
            json!({"previewToken": admin_tok}),
        )
        .await;
    assert_eq!(ok_st, 200);
    sqlx::raw_sql(&format!(
        "UPDATE membership SET left_at = now() WHERE workspace_id = '{}' AND channel_id = '{ch}' AND member_id = '{}';",
        w.ws, team.agent_id
    ))
    .execute(&w.su)
    .await
    .unwrap();
    let (rst, _, rbody) = w
        .post_approve(
            &admin.token,
            ch,
            team.connection_id,
            json!({"previewToken": admin_tok}),
        )
        .await;
    assert_eq!(rst, 409);
    assert_eq!(error_code(&rbody), Some(CODE_APPROVAL_PREVIEW_REUSED));

    // 5. Cross-workspace submission (ws A ids + token submitted under ws B) -> 404 (RLS)
    let w_b = World::boot(ServerKnobs::default()).await;
    let admin_b = w_b.human("AdminB", "owner").await;
    let (xst, _, xbody) = w_b
        .post_approve(
            &admin_b.token,
            ch,
            team.connection_id,
            json!({"previewToken": admin_tok}),
        )
        .await;
    assert_eq!(xst, 404);
    assert_eq!(error_code(&xbody), Some(CODE_NOT_FOUND));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB with hosted_quick_add_preview_consumption"]
async fn qa_t11_t12_t13_closed_body_v82_and_d13_boundary() {
    let _guard = test_lock().await;
    let w = World::boot(ServerKnobs::default()).await;
    let admin = w.human("Admin", "owner").await;
    let pub_ch = w.channel("listed", "public", true, false).await;
    let unlisted_ch = w.channel("unlisted", "public", false, false).await;
    let priv_ch = w.channel("secret-team", "private", false, false).await;
    for ch in [pub_ch, unlisted_ch, priv_ch] {
        w.seat(ch, admin.id, "member").await;
    }

    let team = w
        .team_connection(admin.id, "Muse", DEFAULT_TEAM_SCOPES, &[])
        .await;

    // QA-T11: extra keys in body -> 400 invalid_request
    let (bst, _, bbody) = w
        .post_approve(
            &admin.token,
            pub_ch,
            team.connection_id,
            json!({"previewToken": "qapv1.a.b", "productName": "oort Official", "readTier": "history"}),
        )
        .await;
    assert_eq!(bst, 400);
    assert_eq!(error_code(&bbody), Some(CODE_INVALID_REQUEST));

    // QA-T13 (OD-Q1 default = D13): non-member on unlisted public or private -> 0 candidates, POST 409
    for ch in [unlisted_ch, priv_ch] {
        let (st, _, body) = w.get_addable(&admin.token, ch).await;
        assert_eq!(st, 200);
        assert_eq!(body["candidates"].as_array().unwrap().len(), 0);

        let binding = QuickAddPreviewBinding {
            workspace_id: w.ws,
            channel_id: ch,
            connection_id: team.connection_id,
            agent_member_id: team.agent_id,
            approver_member_id: admin.id,
        };
        let scopes: Vec<String> = DEFAULT_TEAM_SCOPES.iter().map(|s| s.to_string()).collect();
        let snap = compute_snapshot_sha256(&QuickAddSnapshotInput {
            active_token_id: team.token_id,
            effective_scopes: &scopes,
            channel_access_layer_enabled: true,
            hosted_delivery_enabled: true,
            effective_read_tier: QuickAddEffectiveReadTier::None,
            effective_read_grant_id: None,
            effective_read_approved_at_ms: None,
            existing_team_memory_grant: false,
            channel_kind: if ch == priv_ch { "private" } else { "public" },
            browse_listed: false,
            archived: false,
            has_guests: false,
            is_confidential: false,
            approved_channel_count_before: 0,
            connection_status: "active",
            auth_mode: "static_bearer",
            agent_classification: "team",
            agent_paused: false,
        });
        let (tok, _) = mint_preview_token(
            &w.preview_key,
            binding,
            snap,
            chrono::Utc::now().timestamp_millis(),
        );
        let (pst, _, pbody) = w
            .post_approve(
                &admin.token,
                ch,
                team.connection_id,
                json!({"previewToken": tok}),
            )
            .await;
        assert_eq!(pst, 409);
        assert_eq!(
            error_code(&pbody),
            Some(CODE_CHANNEL_NOT_ELIGIBLE_QUICK_ADD)
        );
    }

    // QA-T12 (ADR-0186 V8-2, narrowed by ADR-0162 증보 20 SY2): an ordinary POST .../members by an
    // administrator who could not approve there seats the agent and does NOT widen approved_channel_ids.
    // By one who could, it does: `agent_invites_pg::seat_is_approval_8092`.
    let outside_admin = w.human("OutsideAdmin", "admin").await;
    let add_resp = w
        .http
        .post(format!(
            "{}/v1/workspaces/{}/channels/{priv_ch}/members",
            w.base, w.ws
        ))
        .bearer_auth(&outside_admin.token)
        .json(&json!({"memberId": team.agent_id}))
        .send()
        .await
        .unwrap();
    assert_eq!(add_resp.status().as_u16(), 200);
    let approved_after_plain_add: i32 = sqlx::query_scalar(
        "SELECT cardinality(approved_channel_ids) FROM hosted_agent_connection WHERE id = $1",
    )
    .bind(team.connection_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(approved_after_plain_add, 0);

    // Once pre-seated on priv_ch, D13 is satisfied -> quick-add succeeds 200!
    let (gst, _, gbody) = w.get_addable(&admin.token, priv_ch).await;
    assert_eq!(gst, 200);
    assert_eq!(gbody["candidates"].as_array().unwrap().len(), 1);
    let tok = gbody["candidates"][0]["previewToken"]
        .as_str()
        .unwrap()
        .to_string();
    let (ast, _, abody) = w
        .post_approve(
            &admin.token,
            priv_ch,
            team.connection_id,
            json!({"previewToken": tok}),
        )
        .await;
    assert_eq!(ast, 200);
    assert_eq!(abody["approvedChannelCount"], 1);
    assert_eq!(abody["jobsEnqueued"], 0);
}

fn strip_rust_comments(src: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut rest = src;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("//") {
            match after.find('\n') {
                Some(nl) => {
                    out.push('\n');
                    rest = &after[nl + 1..];
                }
                None => break,
            }
        } else if let Some(after) = rest.strip_prefix("/*") {
            match after.find("*/") {
                Some(end) => rest = &after[end + 2..],
                None => break,
            }
        } else {
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            rest = &rest[ch.len_utf8()..];
        }
    }
    out
}

fn extract_channel_is_confidential_body(route_src: &str) -> &str {
    let prod = route_src.split("#[cfg(test)]").next().unwrap_or(route_src);
    let fn_start = prod
        .find("fn channel_is_confidential(")
        .expect("hosted_team_quick_add.rs must define fn channel_is_confidential");
    let after_sig = &prod[fn_start..];
    let brace_open = after_sig
        .find('{')
        .expect("fn channel_is_confidential must have a body");
    let body_slice = &after_sig[brace_open..];
    let mut depth = 0usize;
    for (idx, ch) in body_slice.char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return &body_slice[..=idx];
                }
            }
            _ => {}
        }
    }
    panic!("unbalanced braces in fn channel_is_confidential");
}

fn verify_confidential_predicate_wired(
    landed_columns: &[(String, String)],
    fn_body: &str,
) -> Result<(), String> {
    if landed_columns.is_empty() {
        return Ok(());
    }
    let code = strip_rust_comments(fn_body);
    let compact: String = code.chars().filter(|c| !c.is_whitespace()).collect();
    if compact == "{Ok(false)}" || compact == "{false}" {
        return Err(format!(
            "ADR-0231 confidential schema landed ({landed_columns:?}), \
             but channel_is_confidential still returns constant false"
        ));
    }
    let code_lower = code.to_ascii_lowercase();
    if !code_lower.contains("select") {
        return Err(format!(
            "ADR-0231 confidential schema landed ({landed_columns:?}), \
             but channel_is_confidential does not execute a SELECT query"
        ));
    }
    let reads_any = landed_columns.iter().any(|(table, col)| {
        let table_lower = table.to_ascii_lowercase();
        let col_lower = col.to_ascii_lowercase();
        if table_lower == "channel" {
            code_lower.contains(&col_lower)
        } else {
            code_lower.contains(&table_lower)
                && (col_lower == "channel_id" || code_lower.contains(&col_lower))
        }
    });
    if !reads_any {
        return Err(format!(
            "ADR-0231 confidential schema landed ({landed_columns:?}), \
             but channel_is_confidential does not read the landed confidential column/table"
        ));
    }
    Ok(())
}

/// Fail-closed schema guard for ADR-0231 confidential channels:
/// inspects `information_schema.columns` on the migrated Postgres database and fails RED
/// as soon as `channel` gains a confidential column (e.g. `is_confidential`) or ADR-0231 D7's
/// `channel_file_policy` table lands unless `channel_is_confidential` reads that schema.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB with hosted_quick_add_preview_consumption"]
async fn qa_confidential_channel_schema_guard() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    const SCHEMA_SQL: &str = "SELECT table_name, column_name \
         FROM information_schema.columns \
        WHERE table_schema = current_schema() \
          AND ( \
                (table_name = 'channel' AND column_name ILIKE '%confidential%') \
             OR (table_name = 'channel_file_policy' AND column_name ILIKE '%confidential%') \
             OR (table_name = 'channel_file_policy' AND column_name = 'channel_id') \
          ) \
        ORDER BY table_name, column_name";

    let landed: Vec<(String, String)> = sqlx::query_as(SCHEMA_SQL)
        .fetch_all(&su)
        .await
        .expect("query information_schema for ADR-0231 confidential columns");

    let route_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/routes/hosted_team_quick_add.rs");
    let route_src = std::fs::read_to_string(&route_path).expect("read hosted_team_quick_add.rs");
    let fn_body = extract_channel_is_confidential_body(&route_src);

    verify_confidential_predicate_wired(&landed, fn_body).unwrap_or_else(|msg| panic!("{msg}"));

    // Pre-ADR-0231 live self-check inside a rolled-back transaction: prove that adding
    // `channel.is_confidential` is caught by `information_schema` and fails the guard RED
    // while `channel_is_confidential` still returns constant `Ok(false)`.
    if landed.is_empty() {
        let mut tx = su.begin().await.expect("begin rollback-only DDL check tx");
        sqlx::raw_sql(
            "ALTER TABLE channel ADD COLUMN is_confidential boolean NOT NULL DEFAULT false",
        )
        .execute(&mut *tx)
        .await
        .expect("add temporary channel.is_confidential inside rolled-back tx");

        let simulated: Vec<(String, String)> = sqlx::query_as(SCHEMA_SQL)
            .fetch_all(&mut *tx)
            .await
            .expect("query information_schema after synthetic column add");
        tx.rollback().await.expect("rollback synthetic DDL tx");

        assert_eq!(
            simulated,
            vec![("channel".to_string(), "is_confidential".to_string())],
            "information_schema query must detect channel.is_confidential"
        );
        assert!(
            verify_confidential_predicate_wired(&simulated, fn_body).is_err(),
            "guard MUST fail RED when channel.is_confidential exists but channel_is_confidential still returns constant false"
        );
    }
}
