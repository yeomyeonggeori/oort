//! #6457 (ADR-0229 D1-8 · R19 · D3, ADR-0225, ADR-0224 D6) —
//! `POST /v1/workspaces/{ws}/channels/{ch}/archive` and
//! `POST /v1/workspaces/{ws}/channels/{ch}/unarchive`.
//!
//! `#[ignore]` — needs an isolated PostgreSQL 18:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:26457/momo \
//!   cargo test -p momo-server --test channel_archive_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```

mod common;

use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use common::{serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::SettingsConfig;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const CONCURRENT_RACE_TIMEOUT: Duration = Duration::from_secs(10);

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

struct Human {
    id: Uuid,
    email: String,
}

struct WorkspaceFixture {
    id: Uuid,
    owner: Human,
    admin: Human,
    channel_admin: Human,
    neighbor_channel_admin: Human,
    member: Human,
    guest: Human,
    operator_only: Human,
    agent: Uuid,
}

async fn seed_human(su: &PgPool, workspace: Uuid, role: &str, display_name: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@example.test");
    let handle = format!("h{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(display_name)
    .bind(&handle)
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

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $4)",
    )
    .bind(agent)
    .bind(workspace)
    .bind("workspace-helper")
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

async fn seed_hosted_sentinel_agent(su: &PgPool, workspace: Uuid, owner: Uuid) -> Uuid {
    // `hosted_agent_connection` accepts only the ADR-0162 dedicated sentinel agent shape
    // (migration 069 trigger `hosted_agent_connection_requires_dedicated_sentinel`).
    let sentinel = Uuid::new_v4();
    let handle = format!("hs-{}", &sentinel.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'hosted-helper', $3)",
    )
    .bind(sentinel)
    .bind(workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed sentinel member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config) \
         VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', $3, \
                 '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
    )
    .bind(sentinel)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed sentinel agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(sentinel)
    .execute(su)
    .await
    .expect("seed sentinel membership");
    sentinel
}

async fn seed_workspace(su: &PgPool, hint: &str) -> WorkspaceFixture {
    let id = Uuid::new_v4();
    let slug = format!("{hint}-{id}");
    let name = format!("Archive Workspace {hint}");
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(&slug)
        .bind(&name)
        .execute(su)
        .await
        .expect("seed workspace");
    let owner = seed_human(su, id, "owner", "ws-owner").await;
    let admin = seed_human(su, id, "admin", "ws-admin").await;
    let channel_admin = seed_human(su, id, "member", "ch-admin").await;
    let neighbor_channel_admin = seed_human(su, id, "member", "neighbor-ch-admin").await;
    let member = seed_human(su, id, "member", "ws-member").await;
    let guest = seed_human(su, id, "guest", "ws-guest").await;
    let operator_only = seed_human(su, id, "member", "instance-operator").await;
    let agent = seed_agent(su, id, owner.id).await;
    WorkspaceFixture {
        id,
        owner,
        admin,
        channel_admin,
        neighbor_channel_admin,
        member,
        guest,
        operator_only,
        agent,
    }
}

async fn bearer_for_agent(su: &PgPool, workspace: Uuid, agent: Uuid) -> String {
    // `momo_agent_v1.<ws>.<secret>` requires >= 43 secret chars (`MINIMUM_SECRET_CHARS`);
    // two simple UUIDs give 64 hex chars (note: `uuid::fmt::Simple` ignores `{:0>43}` padding).
    let token = format!(
        "momo_agent_v1.{}.{}{}",
        workspace.hyphenated(),
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    assert_eq!(
        momo_auth::agent_bearer_workspace_id(&token),
        Some(workspace),
        "seeded agent bearer must parse as a valid momo_agent_v1 envelope"
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'archive-test')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

async fn insert_channel(
    su: &PgPool,
    workspace: Uuid,
    kind: &str,
    name: Option<&str>,
    archived: bool,
    creator: Uuid,
) -> Uuid {
    let id = Uuid::new_v4();
    let dm_key = if kind == "dm" {
        Some(format!("k-{id}"))
    } else {
        None
    };
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by, archived_at, browse_listed) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $6, \
                 CASE WHEN $7 THEN now() ELSE NULL END, \
                 ($3::channel_kind = 'public'))",
    )
    .bind(id)
    .bind(workspace)
    .bind(kind)
    .bind(name)
    .bind(dm_key)
    .bind(creator)
    .bind(archived)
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

async fn seed_membership(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET role = EXCLUDED.role, left_at = NULL",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("seed membership");
}

async fn seed_message(su: &PgPool, workspace: Uuid, channel: Uuid, author: Uuid, seq: i64) {
    sqlx::query(
        "INSERT INTO message (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, body) \
         VALUES ($1, $2, $3, 1700000000000, 0, $4, $5)",
    )
    .bind(workspace)
    .bind(channel)
    .bind(seq)
    .bind(author)
    .bind(format!("history-line-{seq}"))
    .execute(su)
    .await
    .expect("seed message");
    sqlx::query("UPDATE channel_seq SET last_seq = GREATEST(last_seq, $2) WHERE channel_id = $1")
        .bind(channel)
        .bind(seq)
        .execute(su)
        .await
        .expect("advance channel_seq");
}

async fn seed_hosted_channel_approval(
    su: &PgPool,
    workspace: Uuid,
    sentinel: Uuid,
    approved_by: Uuid,
    approved_channels: &[Uuid],
) -> (Uuid, String) {
    let conn_id = Uuid::new_v4();
    let scopes: Vec<String> = ["agent:port:connect", "messages:read", "messages:write"]
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, \
            detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, \
            created_by) \
         VALUES ($1, $2, $3, 'detected', now(), now(), $4, $4, now(), $5, $6, $4)",
    )
    .bind(conn_id)
    .bind(workspace)
    .bind(sentinel)
    .bind(approved_by)
    .bind(approved_channels.to_vec())
    .bind(&scopes)
    .execute(su)
    .await
    .expect("seed hosted_agent_connection");

    let bearer = format!(
        "momo_agent_v1.{}.{}{}",
        workspace.hyphenated(),
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    assert_eq!(
        momo_auth::agent_bearer_workspace_id(&bearer),
        Some(workspace),
        "seeded hosted agent bearer must parse as a valid momo_agent_v1 envelope"
    );
    let token_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token \
           (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
            credential_class, hosted_connection_id, audience, created_by) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), $4, 'archive-hosted-test', \
                 'hosted_active', $5, '/v1/mcp/agent-port', $6) \
         RETURNING id",
    )
    .bind(workspace)
    .bind(sentinel)
    .bind(&bearer)
    .bind(&scopes)
    .bind(conn_id)
    .bind(approved_by)
    .fetch_one(su)
    .await
    .expect("seed hosted_active token");

    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'active', active_token_id = $3, proved_at = now(), proved_by = $4 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace)
    .bind(conn_id)
    .bind(token_id)
    .bind(sentinel)
    .execute(su)
    .await
    .expect("activate hosted_agent_connection");

    (conn_id, bearer)
}

async fn login(http: &reqwest::Client, base: &str, workspace: Uuid, human: &Human) -> String {
    common::login(http, base, workspace, &human.email).await
}

struct Rig {
    su: PgPool,
    http: reqwest::Client,
    base: String,
    ws: WorkspaceFixture,
    owner: String,
    admin: String,
    channel_admin: String,
    neighbor_channel_admin: String,
    member: String,
    guest: String,
    operator_only: String,
    agent: String,
}

async fn boot_rig(hint: &str, archive_enabled: bool) -> Rig {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let ws = seed_workspace(&su, hint).await;
    let settings = SettingsConfig {
        platform_admin_emails: vec![ws.operator_only.email.to_ascii_lowercase()],
        ..SettingsConfig::default()
    };
    let mut state = AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(settings);
    if archive_enabled {
        state = state.with_channel_archive_enabled(true);
    }
    let base = serve_state(state).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, ws.id, &ws.owner).await;
    let admin = login(&http, &base, ws.id, &ws.admin).await;
    let channel_admin = login(&http, &base, ws.id, &ws.channel_admin).await;
    let neighbor_channel_admin = login(&http, &base, ws.id, &ws.neighbor_channel_admin).await;
    let member = login(&http, &base, ws.id, &ws.member).await;
    let guest = login(&http, &base, ws.id, &ws.guest).await;
    let operator_only = login(&http, &base, ws.id, &ws.operator_only).await;
    let agent = bearer_for_agent(&su, ws.id, ws.agent).await;
    Rig {
        su,
        http,
        base,
        ws,
        owner,
        admin,
        channel_admin,
        neighbor_channel_admin,
        member,
        guest,
        operator_only,
        agent,
    }
}

async fn call_raw(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    body: Option<&Value>,
) -> (StatusCode, String, Value) {
    let mut req = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        req = req.json(body);
    }
    let resp = req.send().await.expect("http send");
    let status = resp.status();
    let text = resp.text().await.expect("read body text");
    let json = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, text, json)
}

async fn post_archive(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    ch: Uuid,
    token: &str,
) -> (StatusCode, String, Value) {
    let url = format!("{base}/v1/workspaces/{ws}/channels/{ch}/archive");
    call_raw(http, Method::POST, &url, token, None).await
}

async fn post_unarchive(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    ch: Uuid,
    token: &str,
    body: Option<&Value>,
) -> (StatusCode, String, Value) {
    let url = format!("{base}/v1/workspaces/{ws}/channels/{ch}/unarchive");
    call_raw(http, Method::POST, &url, token, body).await
}

async fn post_create_channel(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    token: &str,
    kind: &str,
    name: &str,
) -> (StatusCode, String, Value) {
    let url = format!("{base}/v1/workspaces/{ws}/channels");
    let body = json!({ "kind": kind, "name": name });
    call_raw(http, Method::POST, &url, token, Some(&body)).await
}

async fn patch_channel(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    ch: Uuid,
    token: &str,
    body: &Value,
) -> (StatusCode, String, Value) {
    let url = format!("{base}/v1/workspaces/{ws}/channels/{ch}");
    call_raw(http, Method::PATCH, &url, token, Some(body)).await
}

async fn channel_state(su: &PgPool, ch: Uuid) -> (String, Option<i64>, i64) {
    sqlx::query_as(
        "SELECT name, \
                CASE WHEN archived_at IS NULL THEN NULL \
                     ELSE floor(extract(epoch FROM archived_at) * 1000)::bigint END, \
                floor(extract(epoch FROM updated_at) * 1000000)::bigint \
           FROM channel WHERE id = $1",
    )
    .bind(ch)
    .fetch_one(su)
    .await
    .expect("read channel state")
}

async fn audit_rows(su: &PgPool, ws: Uuid, action: &str) -> Vec<(Uuid, Option<Uuid>, Value)> {
    sqlx::query_as(
        "SELECT actor_member_id, target_id, detail \
           FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 \
          ORDER BY created_at, id",
    )
    .bind(ws)
    .bind(action)
    .fetch_all(su)
    .await
    .expect("read audit rows")
}

async fn total_archive_audits(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log \
          WHERE workspace_id = $1 AND action IN ('channel.archived', 'channel.unarchived')",
    )
    .bind(ws)
    .fetch_one(su)
    .await
    .expect("count archive audits")
}

async fn snapshot_memberships(pool: &PgPool, ch: Uuid) -> Vec<(Uuid, Uuid, Option<i64>)> {
    sqlx::query_as(
        "SELECT id, member_id, \
                CASE WHEN left_at IS NULL THEN NULL \
                     ELSE floor(extract(epoch FROM left_at) * 1000)::bigint END \
           FROM membership WHERE channel_id = $1 ORDER BY id",
    )
    .bind(ch)
    .fetch_all(pool)
    .await
    .expect("read memberships")
}

// ---------------------------------------------------------------------------
// 1. Authorization matrix (workspace owner/admin, target channel admin vs
//    neighbor channel admin, member, guest, agent, instance-operator-only)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0229 R19, #6457)"]
async fn authorized_roles_succeed_and_unauthorized_roles_leave_zero_state_and_zero_audit() {
    let _guard = test_lock().await;
    let r = boot_rig("auth-matrix", true).await;

    // Target public and private channels, plus a neighbor channel where:
    //   - `neighbor_channel_admin` IS channel admin of `neighbor` AND an ordinary member
    //     of the target channels (expects 403 Forbidden).
    //   - `neighbor_only_channel_admin` IS channel admin ONLY of `neighbor` and holds NO
    //     seat in `target_pub` or `target_priv` (expects 404 NotFound on both). Because
    //     this actor holds exactly one active membership row in the workspace, removing
    //     `AND actor.channel_id = c.id` in `lock_channel_archive_target_in_tx` makes them
    //     succeed with 200 deterministically regardless of scan/heap order.
    let target_pub = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("archive-pub"),
        false,
        r.ws.owner.id,
    )
    .await;
    let target_priv = insert_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("archive-priv"),
        false,
        r.ws.owner.id,
    )
    .await;
    let neighbor = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("neighbor-room"),
        false,
        r.ws.owner.id,
    )
    .await;

    let neighbor_only_channel_admin =
        seed_human(&r.su, r.ws.id, "member", "neighbor-only-ch-admin").await;
    let neighbor_only_channel_admin_token =
        login(&r.http, &r.base, r.ws.id, &neighbor_only_channel_admin).await;

    let hosted_agent = seed_hosted_sentinel_agent(&r.su, r.ws.id, r.ws.owner.id).await;
    for ch in [target_pub, target_priv] {
        seed_membership(&r.su, r.ws.id, ch, r.ws.owner.id, "owner").await;
        seed_membership(&r.su, r.ws.id, ch, r.ws.admin.id, "member").await;
        seed_membership(&r.su, r.ws.id, ch, r.ws.channel_admin.id, "admin").await;
        seed_membership(&r.su, r.ws.id, ch, r.ws.neighbor_channel_admin.id, "member").await;
        seed_membership(&r.su, r.ws.id, ch, r.ws.member.id, "member").await;
        // Even a stale channel admin role on a workspace guest must be refused.
        seed_membership(&r.su, r.ws.id, ch, r.ws.guest.id, "admin").await;
        seed_membership(&r.su, r.ws.id, ch, r.ws.operator_only.id, "member").await;
        seed_membership(&r.su, r.ws.id, ch, r.ws.agent, "member").await;
        seed_membership(&r.su, r.ws.id, ch, hosted_agent, "member").await;
    }
    let (_, hosted_agent_bearer) = seed_hosted_channel_approval(
        &r.su,
        r.ws.id,
        hosted_agent,
        r.ws.owner.id,
        &[target_pub, target_priv],
    )
    .await;
    seed_membership(
        &r.su,
        r.ws.id,
        neighbor,
        r.ws.neighbor_channel_admin.id,
        "admin",
    )
    .await;
    seed_membership(
        &r.su,
        r.ws.id,
        neighbor,
        neighbor_only_channel_admin.id,
        "admin",
    )
    .await;
    let neighbor_only_seats: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM membership \
          WHERE workspace_id = $1 AND member_id = $2 AND left_at IS NULL",
    )
    .bind(r.ws.id)
    .bind(neighbor_only_channel_admin.id)
    .fetch_one(&r.su)
    .await
    .expect("count neighbor_only_channel_admin seats");
    assert_eq!(
        neighbor_only_seats, 1,
        "neighbor-only admin must hold exactly one active seat (the neighbor channel)"
    );

    // Positive control: the generic agent bearer actually authenticates on an allowed
    // route (`GET …/messages`), proving the 403 below is a route/role refusal rather than
    // a malformed or unseeded token.
    let history_url = format!(
        "{}/v1/workspaces/{}/channels/{}/messages",
        r.base, r.ws.id, target_pub
    );
    let (probe_status, _, probe_body) =
        call_raw(&r.http, Method::GET, &history_url, &r.agent, None).await;
    assert_eq!(
        probe_status,
        StatusCode::OK,
        "seeded agent bearer must authenticate on an allowed route: {probe_body}"
    );

    // Negative controls on live target channels: every unauthorized actor is refused
    // with 0 state change and 0 audit rows.
    for ch in [target_pub, target_priv] {
        for (who, token, expected_status, expect_agent_refusal) in [
            (
                "neighbor_channel_admin",
                &r.neighbor_channel_admin,
                StatusCode::FORBIDDEN,
                false,
            ),
            (
                "neighbor_only_channel_admin",
                &neighbor_only_channel_admin_token,
                StatusCode::NOT_FOUND,
                false,
            ),
            ("ordinary_member", &r.member, StatusCode::FORBIDDEN, false),
            (
                "guest_with_stale_ch_admin",
                &r.guest,
                StatusCode::FORBIDDEN,
                false,
            ),
            ("agent_credential", &r.agent, StatusCode::FORBIDDEN, true),
            (
                "hosted_agent_credential",
                &hosted_agent_bearer,
                StatusCode::FORBIDDEN,
                true,
            ),
            (
                "instance_operator_only",
                &r.operator_only,
                StatusCode::FORBIDDEN,
                false,
            ),
        ] {
            let (status, _, body) = post_archive(&r.http, &r.base, r.ws.id, ch, token).await;
            assert_eq!(
                status, expected_status,
                "{who} must be refused archive: {body}"
            );
            if expect_agent_refusal {
                assert_eq!(
                    body["error"]["message"], "agent bearer is not allowed for this route",
                    "{who} archive refusal message: {body}"
                );
            }
            let (_, archived_at, _) = channel_state(&r.su, ch).await;
            assert!(archived_at.is_none(), "{who} must not archive channel");
            assert_eq!(
                total_archive_audits(&r.su, r.ws.id).await,
                0,
                "{who} refusal must write 0 audits"
            );
        }
    }

    // Positive controls: workspace owner, workspace admin, and target channel admin
    // each archive and unarchive both public and private channels.
    let mut expected_audits = 0_i64;
    for ch in [target_pub, target_priv] {
        for (who, actor_id, token) in [
            ("ws_owner", r.ws.owner.id, &r.owner),
            ("ws_admin", r.ws.admin.id, &r.admin),
            ("channel_admin", r.ws.channel_admin.id, &r.channel_admin),
        ] {
            let (status, _, body) = post_archive(&r.http, &r.base, r.ws.id, ch, token).await;
            assert_eq!(status, StatusCode::OK, "{who} archive failed: {body}");
            assert!(body["channel"]["archivedAtMs"].is_i64(), "{who}: {body}");
            expected_audits += 1;
            assert_eq!(total_archive_audits(&r.su, r.ws.id).await, expected_audits);

            // While archived, every unauthorized actor is ALSO refused on unarchive.
            for (bad_who, bad_token, expected_status, expect_agent_refusal) in [
                (
                    "neighbor_channel_admin",
                    &r.neighbor_channel_admin,
                    StatusCode::FORBIDDEN,
                    false,
                ),
                (
                    "neighbor_only_channel_admin",
                    &neighbor_only_channel_admin_token,
                    StatusCode::NOT_FOUND,
                    false,
                ),
                ("ordinary_member", &r.member, StatusCode::FORBIDDEN, false),
                ("guest", &r.guest, StatusCode::FORBIDDEN, false),
                ("agent_credential", &r.agent, StatusCode::FORBIDDEN, true),
                (
                    "hosted_agent_credential",
                    &hosted_agent_bearer,
                    StatusCode::FORBIDDEN,
                    true,
                ),
                (
                    "instance_operator_only",
                    &r.operator_only,
                    StatusCode::FORBIDDEN,
                    false,
                ),
            ] {
                let (bad_status, _, bad_body) =
                    post_unarchive(&r.http, &r.base, r.ws.id, ch, bad_token, None).await;
                assert_eq!(
                    bad_status, expected_status,
                    "{bad_who} must be refused unarchive: {bad_body}"
                );
                if expect_agent_refusal {
                    assert_eq!(
                        bad_body["error"]["message"], "agent bearer is not allowed for this route",
                        "{bad_who} unarchive refusal message: {bad_body}"
                    );
                }
                let (_, archived_at, _) = channel_state(&r.su, ch).await;
                assert!(archived_at.is_some(), "{bad_who} must not unarchive");
                assert_eq!(total_archive_audits(&r.su, r.ws.id).await, expected_audits);
            }

            let (status, _, body) =
                post_unarchive(&r.http, &r.base, r.ws.id, ch, token, None).await;
            assert_eq!(status, StatusCode::OK, "{who} unarchive failed: {body}");
            assert!(
                body["channel"].get("archivedAtMs").is_none(),
                "{who} unarchive must clear archivedAtMs: {body}"
            );
            expected_audits += 1;
            assert_eq!(total_archive_audits(&r.su, r.ws.id).await, expected_audits);

            let unarchive_log = audit_rows(&r.su, r.ws.id, "channel.unarchived").await;
            let (logged_actor, logged_target, detail) =
                unarchive_log.last().expect("unarchive audit row");
            assert_eq!(*logged_actor, actor_id);
            assert_eq!(*logged_target, Some(ch));
            assert_eq!(detail["schema"], "momo.channel.unarchived.v1");
            assert_eq!(detail["old"], detail["new"]);
        }
    }
}

// ---------------------------------------------------------------------------
// 2. Seat, message, and existing approval preservation across archive/unarchive
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0229 R19, #6457)"]
async fn archive_and_unarchive_preserve_human_and_agent_seats_messages_and_approvals() {
    let _guard = test_lock().await;
    let r = boot_rig("preserve", true).await;

    let ch = insert_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("project-vault"),
        false,
        r.ws.owner.id,
    )
    .await;
    let hosted_agent = seed_hosted_sentinel_agent(&r.su, r.ws.id, r.ws.owner.id).await;
    seed_membership(&r.su, r.ws.id, ch, r.ws.owner.id, "owner").await;
    seed_membership(&r.su, r.ws.id, ch, r.ws.member.id, "member").await;
    seed_membership(&r.su, r.ws.id, ch, r.ws.agent, "member").await;
    seed_membership(&r.su, r.ws.id, ch, hosted_agent, "member").await;
    seed_message(&r.su, r.ws.id, ch, r.ws.owner.id, 1).await;
    seed_message(&r.su, r.ws.id, ch, r.ws.agent, 2).await;
    seed_message(&r.su, r.ws.id, ch, hosted_agent, 3).await;
    let (conn_id, _hosted_bearer) =
        seed_hosted_channel_approval(&r.su, r.ws.id, hosted_agent, r.ws.owner.id, &[ch]).await;

    let before_seats = snapshot_memberships(&r.su, ch).await;
    assert_eq!(
        before_seats.len(),
        4,
        "two humans + generic agent + hosted sentinel agent"
    );
    assert!(before_seats.iter().all(|(_, _, left)| left.is_none()));

    let before_msg_count: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM message WHERE channel_id = $1")
            .bind(ch)
            .fetch_one(&r.su)
            .await
            .expect("count messages");
    assert_eq!(before_msg_count, 3);

    // Archive.
    let (status, _, body) = post_archive(&r.http, &r.base, r.ws.id, ch, &r.owner).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["channel"]["id"], ch.to_string());
    assert!(body["channel"]["archivedAtMs"].is_i64());

    let after_archive_seats = snapshot_memberships(&r.su, ch).await;
    assert_eq!(
        after_archive_seats, before_seats,
        "archive must keep exact membership ids and 0 newly stamped left_at"
    );
    let after_archive_msgs: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM message WHERE channel_id = $1")
            .bind(ch)
            .fetch_one(&r.su)
            .await
            .expect("count messages after archive");
    assert_eq!(after_archive_msgs, before_msg_count);

    let approved_after_archive: Vec<Uuid> = sqlx::query_scalar(
        "SELECT approved_channel_ids FROM hosted_agent_connection WHERE id = $1",
    )
    .bind(conn_id)
    .fetch_one(&r.su)
    .await
    .expect("read approved_channel_ids");
    assert_eq!(approved_after_archive, vec![ch]);

    // Unarchive.
    let (status, _, body) = post_unarchive(&r.http, &r.base, r.ws.id, ch, &r.owner, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["channel"]["id"], ch.to_string());
    assert_eq!(body["channel"]["name"], "project-vault");
    assert!(body["channel"].get("archivedAtMs").is_none());

    let after_unarchive_seats = snapshot_memberships(&r.su, ch).await;
    assert_eq!(
        after_unarchive_seats, before_seats,
        "unarchive must preserve exact channel id and memberships"
    );
    let after_unarchive_msgs: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM message WHERE channel_id = $1")
            .bind(ch)
            .fetch_one(&r.su)
            .await
            .expect("count messages after unarchive");
    assert_eq!(after_unarchive_msgs, before_msg_count);

    let approved_after_unarchive: Vec<Uuid> = sqlx::query_scalar(
        "SELECT approved_channel_ids FROM hosted_agent_connection WHERE id = $1",
    )
    .bind(conn_id)
    .fetch_one(&r.su)
    .await
    .expect("read approved_channel_ids after unarchive");
    assert_eq!(approved_after_unarchive, vec![ch]);
}

// ---------------------------------------------------------------------------
// 3. Name conflict, validation, and concurrent unarchive race
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0229 R19, #6457)"]
async fn unarchive_name_conflict_requires_valid_new_name_and_serializes_concurrent_racers() {
    let _guard = test_lock().await;
    let r = boot_rig("name-conflict", true).await;

    let old_ch = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("release-notes"),
        false,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, old_ch, r.ws.owner.id, "owner").await;

    let (status, _, _) = post_archive(&r.http, &r.base, r.ws.id, old_ch, &r.owner).await;
    assert_eq!(status, StatusCode::OK);

    // Another live channel now takes "release-notes".
    let live_ch = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("release-notes"),
        false,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, live_ch, r.ws.owner.id, "owner").await;
    let live_before = channel_state(&r.su, live_ch).await;
    let audits_before = total_archive_audits(&r.su, r.ws.id).await;

    // 1) Unarchive without new name -> 409 channel_name_conflict, live channel untouched.
    let (status, _, body) = post_unarchive(&r.http, &r.base, r.ws.id, old_ch, &r.owner, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "channel_name_conflict");
    assert_eq!(channel_state(&r.su, live_ch).await, live_before);
    assert!(channel_state(&r.su, old_ch).await.1.is_some());
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, audits_before);

    // 2) New name collides again (case/whitespace folded) -> 409, live channel untouched.
    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        old_ch,
        &r.owner,
        Some(&json!({"name": " Release Notes "})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "channel_name_conflict");
    assert_eq!(channel_state(&r.su, live_ch).await, live_before);
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, audits_before);

    // 3) New name breaks ADR-0225 rule -> 400.
    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        old_ch,
        &r.owner,
        Some(&json!({"name": "bad!name"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(channel_state(&r.su, old_ch).await.1.is_some());
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, audits_before);

    // 4) Valid available new name -> 200, same channel id restored with normalized name,
    //    live channel untouched, audit records old & new names.
    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        old_ch,
        &r.owner,
        Some(&json!({"name": "릴리즈 노트 2"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["channel"]["id"], old_ch.to_string());
    assert_eq!(body["channel"]["name"], "릴리즈-노트-2");
    assert!(body["channel"].get("archivedAtMs").is_none());
    assert_eq!(channel_state(&r.su, live_ch).await, live_before);

    let unarchives = audit_rows(&r.su, r.ws.id, "channel.unarchived").await;
    let (_, target, detail) = unarchives.last().expect("unarchive audit");
    assert_eq!(*target, Some(old_ch));
    assert_eq!(detail["old"], "release-notes");
    assert_eq!(detail["new"], "릴리즈-노트-2");

    // 5) Two archived channels concurrently unarchive with the SAME new name ->
    //    exactly 1 succeeds (200) and 1 gets 409 channel_name_conflict.
    let race_a = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("race-a"),
        true,
        r.ws.owner.id,
    )
    .await;
    let race_b = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("race-b"),
        true,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, race_a, r.ws.owner.id, "owner").await;
    seed_membership(&r.su, r.ws.id, race_b, r.ws.owner.id, "owner").await;
    let audits_pre_race = total_archive_audits(&r.su, r.ws.id).await;
    let race_body = json!({"name": "shared-restored-name"});

    let ((st_a, _, body_a), (st_b, _, body_b)) =
        tokio::time::timeout(CONCURRENT_RACE_TIMEOUT, async {
            tokio::join!(
                post_unarchive(
                    &r.http,
                    &r.base,
                    r.ws.id,
                    race_a,
                    &r.owner,
                    Some(&race_body)
                ),
                post_unarchive(
                    &r.http,
                    &r.base,
                    r.ws.id,
                    race_b,
                    &r.owner,
                    Some(&race_body)
                ),
            )
        })
        .await
        .expect("concurrent same-name unarchives must complete within timeout");
    let statuses = BTreeSet::from([st_a, st_b]);
    assert_eq!(
        statuses,
        BTreeSet::from([StatusCode::OK, StatusCode::CONFLICT]),
        "exactly one racer must win: a={st_a} {body_a}, b={st_b} {body_b}"
    );
    let loser_body = if st_a == StatusCode::CONFLICT {
        &body_a
    } else {
        &body_b
    };
    assert_eq!(loser_body["error"]["code"], "channel_name_conflict");
    assert_eq!(
        total_archive_audits(&r.su, r.ws.id).await,
        audits_pre_race + 1,
        "only the winning unarchive writes an audit row"
    );

    // 6) Two concurrent unarchive requests against the SAME archived channel ->
    //    exactly 1 succeeds (200) and 1 gets 409 channel_not_archived.
    let race_same = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("race-same"),
        true,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, race_same, r.ws.owner.id, "owner").await;
    let audits_pre_same = total_archive_audits(&r.su, r.ws.id).await;
    let same_body = json!({"name": "race-same-restored"});
    let ((s1, _, b1), (s2, _, b2)) = tokio::time::timeout(CONCURRENT_RACE_TIMEOUT, async {
        tokio::join!(
            post_unarchive(
                &r.http,
                &r.base,
                r.ws.id,
                race_same,
                &r.owner,
                Some(&same_body)
            ),
            post_unarchive(
                &r.http,
                &r.base,
                r.ws.id,
                race_same,
                &r.owner,
                Some(&same_body)
            ),
        )
    })
    .await
    .expect("same-channel concurrent unarchives must complete within timeout");
    assert_eq!(
        BTreeSet::from([s1, s2]),
        BTreeSet::from([StatusCode::OK, StatusCode::CONFLICT]),
        "same-channel concurrent unarchive must succeed once: 1={s1} {b1}, 2={s2} {b2}"
    );
    assert_eq!(
        total_archive_audits(&r.su, r.ws.id).await,
        audits_pre_same + 1
    );
}

// ---------------------------------------------------------------------------
// 4. Idempotency (archive twice = 1 change + 1 audit; unarchive live = 0 change)
//    and ADR-0224 D6 default channel archive refusal
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0229 R19, #6457)"]
async fn duplicate_archive_is_idempotent_and_unarchive_live_or_default_archive_leaves_zero_change()
{
    let _guard = test_lock().await;
    let r = boot_rig("idempotent", true).await;

    let ch = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("ops-log"),
        false,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, ch, r.ws.owner.id, "owner").await;

    // Unarchiving a live channel -> 409 channel_not_archived, 0 state change, 0 audit.
    let live_before = channel_state(&r.su, ch).await;
    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        ch,
        &r.owner,
        Some(&json!({"name": "should-not-rename"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "channel_not_archived");
    assert_eq!(channel_state(&r.su, ch).await, live_before);
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 0);

    // First archive -> 200, 1 state change, 1 audit.
    let (st1, _, body1) = post_archive(&r.http, &r.base, r.ws.id, ch, &r.owner).await;
    assert_eq!(st1, StatusCode::OK, "{body1}");
    let after_first = channel_state(&r.su, ch).await;
    assert!(after_first.1.is_some());
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 1);

    // Second archive -> 200, 0 state change (archived_at & updated_at unchanged), still 1 audit.
    let (st2, _, body2) = post_archive(&r.http, &r.base, r.ws.id, ch, &r.owner).await;
    assert_eq!(st2, StatusCode::OK, "{body2}");
    assert_eq!(channel_state(&r.su, ch).await, after_first);
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 1);

    // Default channel cannot be archived (ADR-0224 D6).
    let def_ch = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("general"),
        false,
        r.ws.owner.id,
    )
    .await;
    sqlx::query("UPDATE channel SET is_default = true WHERE id = $1")
        .bind(def_ch)
        .execute(&r.su)
        .await
        .expect("mark default");
    seed_membership(&r.su, r.ws.id, def_ch, r.ws.owner.id, "owner").await;
    let (status, _, body) = post_archive(&r.http, &r.base, r.ws.id, def_ch, &r.owner).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "default_channel_not_archivable");
    assert!(channel_state(&r.su, def_ch).await.1.is_none());
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 1);
}

// ---------------------------------------------------------------------------
// 5. DM / group DM == unknown id, and private channel existence hiding for outsiders
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0229 R19, #6457)"]
async fn dm_group_dm_and_hidden_private_channel_match_unknown_id_byte_for_byte() {
    let _guard = test_lock().await;
    let r = boot_rig("hiding", true).await;

    let dm = insert_channel(&r.su, r.ws.id, "dm", None, false, r.ws.owner.id).await;
    seed_membership(&r.su, r.ws.id, dm, r.ws.owner.id, "member").await;
    seed_membership(&r.su, r.ws.id, dm, r.ws.member.id, "member").await;

    let group_dm = insert_channel(
        &r.su,
        r.ws.id,
        "dm",
        Some("trio-room"),
        false,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, group_dm, r.ws.owner.id, "member").await;
    seed_membership(&r.su, r.ws.id, group_dm, r.ws.admin.id, "member").await;
    seed_membership(&r.su, r.ws.id, group_dm, r.ws.member.id, "member").await;

    // Private channel that ONLY `channel_admin` sits in — everyone else is an outsider.
    let secret_priv = insert_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("secret-private"),
        false,
        r.ws.channel_admin.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, secret_priv, r.ws.channel_admin.id, "owner").await;

    let unknown = Uuid::new_v4();

    // DM and group DM answer the EXACT same status + body as an unknown id.
    for (who, token) in [
        ("owner", &r.owner),
        ("admin", &r.admin),
        ("member", &r.member),
        ("guest", &r.guest),
    ] {
        let unk_arch = post_archive(&r.http, &r.base, r.ws.id, unknown, token).await;
        let unk_unarch = post_unarchive(&r.http, &r.base, r.ws.id, unknown, token, None).await;
        for (label, target) in [("dm", dm), ("group_dm", group_dm)] {
            let arch = post_archive(&r.http, &r.base, r.ws.id, target, token).await;
            let unarch = post_unarchive(&r.http, &r.base, r.ws.id, target, token, None).await;
            assert_eq!(
                (arch.0, arch.1),
                (unk_arch.0, unk_arch.1.clone()),
                "{who} archive on {label} must match unknown id"
            );
            assert_eq!(
                (unarch.0, unarch.1),
                (unk_unarch.0, unk_unarch.1.clone()),
                "{who} unarchive on {label} must match unknown id"
            );
        }
    }

    // Outsiders to `secret_priv` (including workspace owner/admin outside it, neighbor
    // channel admin, ordinary member, guest, instance-operator-only) see 0 difference
    // between `secret_priv` and an unknown UUID.
    for (who, token) in [
        ("outside_owner", &r.owner),
        ("outside_admin", &r.admin),
        ("outside_neighbor_ch_admin", &r.neighbor_channel_admin),
        ("outside_member", &r.member),
        ("outside_guest", &r.guest),
        ("outside_operator_only", &r.operator_only),
    ] {
        let unk_arch = post_archive(&r.http, &r.base, r.ws.id, unknown, token).await;
        let priv_arch = post_archive(&r.http, &r.base, r.ws.id, secret_priv, token).await;
        assert_eq!(
            (priv_arch.0, priv_arch.1),
            (unk_arch.0, unk_arch.1),
            "{who} archive must not distinguish private channel from unknown id"
        );

        let unk_unarch = post_unarchive(&r.http, &r.base, r.ws.id, unknown, token, None).await;
        let priv_unarch = post_unarchive(&r.http, &r.base, r.ws.id, secret_priv, token, None).await;
        assert_eq!(
            (priv_unarch.0, priv_unarch.1),
            (unk_unarch.0, unk_unarch.1),
            "{who} unarchive must not distinguish private channel from unknown id"
        );
    }

    assert!(channel_state(&r.su, secret_priv).await.1.is_none());
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 0);
}

// ---------------------------------------------------------------------------
// 6. Switch OFF (default): closed + existing archived state untouched +
//    last-member-leave auto-archive & existing channel contracts unchanged
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0229 R19, #6457)"]
async fn switch_off_default_closes_routes_preserves_archived_state_and_keeps_auto_archive() {
    let _guard = test_lock().await;
    let r = boot_rig("switch-off", false).await;

    let live = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("live-room"),
        false,
        r.ws.owner.id,
    )
    .await;
    let already_archived = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("old-room"),
        true,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, live, r.ws.owner.id, "owner").await;
    seed_membership(&r.su, r.ws.id, already_archived, r.ws.owner.id, "owner").await;
    let live_before = channel_state(&r.su, live).await;
    let archived_before = channel_state(&r.su, already_archived).await;

    // Both routes are closed (404) and change nothing.
    let (st_arch, _, _) = post_archive(&r.http, &r.base, r.ws.id, live, &r.owner).await;
    assert_eq!(st_arch, StatusCode::NOT_FOUND);
    let (st_unarch, _, _) =
        post_unarchive(&r.http, &r.base, r.ws.id, already_archived, &r.owner, None).await;
    assert_eq!(st_unarch, StatusCode::NOT_FOUND);

    assert_eq!(channel_state(&r.su, live).await, live_before);
    assert_eq!(
        channel_state(&r.su, already_archived).await,
        archived_before
    );
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 0);

    // Existing auto-archive when the last member leaves a private channel still works.
    let solo_priv = insert_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("solo-private"),
        false,
        r.ws.member.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, solo_priv, r.ws.member.id, "owner").await;
    let leave_url = format!(
        "{}/v1/workspaces/{}/channels/{}/members/me",
        r.base, r.ws.id, solo_priv
    );
    let (leave_status, _, leave_body) =
        call_raw(&r.http, Method::DELETE, &leave_url, &r.member, None).await;
    assert_eq!(leave_status, StatusCode::OK, "{leave_body}");
    assert_eq!(leave_body["archived"], true, "{leave_body}");
    assert!(
        channel_state(&r.su, solo_priv).await.1.is_some(),
        "last-member leave must still auto-archive a private channel"
    );
}

// ---------------------------------------------------------------------------
// 7. Cross-workspace isolation (two workspaces)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0229 R19, #6457)"]
async fn cross_workspace_requests_make_zero_changes_to_foreign_channels() {
    let _guard = test_lock().await;
    let r = boot_rig("xws-a", true).await;
    let ws_b = seed_workspace(&r.su, "xws-b").await;
    let owner_b = login(&r.http, &r.base, ws_b.id, &ws_b.owner).await;

    let ch_a = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("ws-a-room"),
        false,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, ch_a, r.ws.owner.id, "owner").await;
    let before = channel_state(&r.su, ch_a).await;

    // Workspace B owner targeting ws_a channel via ws_b path (RLS + workspace_id -> 404).
    let (st1, _, _) = post_archive(&r.http, &r.base, ws_b.id, ch_a, &owner_b).await;
    assert_eq!(st1, StatusCode::NOT_FOUND);
    let (st2, _, _) = post_unarchive(&r.http, &r.base, ws_b.id, ch_a, &owner_b, None).await;
    assert_eq!(st2, StatusCode::NOT_FOUND);

    // Workspace B owner targeting ws_a channel via ws_a path (workspace_scope -> 403).
    let (st3, _, _) = post_archive(&r.http, &r.base, r.ws.id, ch_a, &owner_b).await;
    assert_eq!(st3, StatusCode::FORBIDDEN);
    let (st4, _, _) = post_unarchive(&r.http, &r.base, r.ws.id, ch_a, &owner_b, None).await;
    assert_eq!(st4, StatusCode::FORBIDDEN);

    assert_eq!(channel_state(&r.su, ch_a).await, before);
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 0);
    assert_eq!(total_archive_audits(&r.su, ws_b.id).await, 0);
}

// ---------------------------------------------------------------------------
// 8. Bidirectional `general` lock on unarchive (ADR-0225 D10, review M1)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0225 D10, ADR-0229 R19, #6457)"]
async fn unarchive_locks_general_in_both_directions() {
    let _guard = test_lock().await;
    let r = boot_rig("general-lock", true).await;

    // Non-default `general` channel: archiving succeeds, then supplying a different
    // `name` on unarchive must be refused 409 `general_channel_locked` with 0 writes
    // and 0 audits.
    let gen_ch = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("general"),
        false,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, gen_ch, r.ws.owner.id, "owner").await;

    let (arch_st, _, arch_body) = post_archive(&r.http, &r.base, r.ws.id, gen_ch, &r.owner).await;
    assert_eq!(arch_st, StatusCode::OK, "{arch_body}");
    let gen_before = channel_state(&r.su, gen_ch).await;
    assert!(gen_before.1.is_some());
    let audits_before = total_archive_audits(&r.su, r.ws.id).await;
    assert_eq!(audits_before, 1);

    // Direction 1a: leaving `general` via a different `name` is refused when no
    // other live `general` exists (same-name restore is covered in test 9).
    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        gen_ch,
        &r.owner,
        Some(&json!({"name": "general-renamed"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "general_channel_locked");
    assert_eq!(channel_state(&r.su, gen_ch).await, gen_before);
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, audits_before);

    // Direction 1b: archived legacy spellings of `general` stay locked too.
    for (idx, stored) in [
        "General",
        "  general ",
        "\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}",
    ]
    .into_iter()
    .enumerate()
    {
        let legacy =
            insert_channel(&r.su, r.ws.id, "public", Some(stored), true, r.ws.owner.id).await;
        seed_membership(&r.su, r.ws.id, legacy, r.ws.owner.id, "owner").await;
        let legacy_before = channel_state(&r.su, legacy).await;
        let (status, _, body) = post_unarchive(
            &r.http,
            &r.base,
            r.ws.id,
            legacy,
            &r.owner,
            Some(&json!({"name": format!("legacy-renamed-{idx}")})),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "stored={stored:?}: {body}");
        assert_eq!(body["error"]["code"], "general_channel_locked");
        assert_eq!(channel_state(&r.su, legacy).await, legacy_before);
        assert_eq!(total_archive_audits(&r.su, r.ws.id).await, audits_before);
    }

    // Direction 2: another archived channel taking `general` via `name` is also refused.
    let other_ch = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("lounge"),
        true,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, other_ch, r.ws.owner.id, "owner").await;
    let other_before = channel_state(&r.su, other_ch).await;
    for spelling in [
        "general",
        "General",
        "\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}",
        "  GENERAL  ",
    ] {
        let (status, _, body) = post_unarchive(
            &r.http,
            &r.base,
            r.ws.id,
            other_ch,
            &r.owner,
            Some(&json!({"name": spelling})),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::CONFLICT,
            "spelling={spelling:?}: {body}"
        );
        assert_eq!(body["error"]["code"], "general_channel_locked");
        assert_eq!(channel_state(&r.su, other_ch).await, other_before);
        assert_eq!(total_archive_audits(&r.su, r.ws.id).await, audits_before);
    }

    // Positive control: unarchiving `general` WITHOUT `name` restores it under `general`.
    let (status, _, body) = post_unarchive(&r.http, &r.base, r.ws.id, gen_ch, &r.owner, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["channel"]["id"], gen_ch.to_string());
    assert_eq!(body["channel"]["name"], "general");
    assert!(body["channel"].get("archivedAtMs").is_none());
    assert_eq!(
        total_archive_audits(&r.su, r.ws.id).await,
        audits_before + 1
    );
}

// ---------------------------------------------------------------------------
// 9. Unarchiving `general` with the same name (#6489 AC 2a)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0225 D10, ADR-0229 R19, #6489)"]
async fn unarchive_general_with_same_name_succeeds_while_rename_stays_locked() {
    let _guard = test_lock().await;
    let r = boot_rig("general-same-name", true).await;

    let gen_ch = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("general"),
        false,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, gen_ch, r.ws.owner.id, "owner").await;

    let (arch_st, _, arch_body) = post_archive(&r.http, &r.base, r.ws.id, gen_ch, &r.owner).await;
    assert_eq!(arch_st, StatusCode::OK, "{arch_body}");
    let gen_before = channel_state(&r.su, gen_ch).await;
    assert!(gen_before.1.is_some());
    let audits_after_first_archive = total_archive_audits(&r.su, r.ws.id).await;
    assert_eq!(audits_after_first_archive, 1);

    // Negative control: a different name still fails 409 `general_channel_locked`.
    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        gen_ch,
        &r.owner,
        Some(&json!({"name": "general-renamed"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "general_channel_locked");
    assert_eq!(channel_state(&r.su, gen_ch).await, gen_before);
    assert_eq!(
        total_archive_audits(&r.su, r.ws.id).await,
        audits_after_first_archive
    );

    // Positive control 1: supplying the exact same name `"general"` restores it (200).
    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        gen_ch,
        &r.owner,
        Some(&json!({"name": "general"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["channel"]["id"], gen_ch.to_string());
    assert_eq!(body["channel"]["name"], "general");
    assert!(body["channel"].get("archivedAtMs").is_none());
    let live_state = channel_state(&r.su, gen_ch).await;
    assert_eq!(live_state.0, "general");
    assert!(live_state.1.is_none());
    let unarch_audits = audit_rows(&r.su, r.ws.id, "channel.unarchived").await;
    assert_eq!(unarch_audits.len(), 1);
    assert_eq!(unarch_audits[0].1, Some(gen_ch));
    assert_eq!(unarch_audits[0].2["old"], "general");
    assert_eq!(unarch_audits[0].2["new"], "general");

    // Positive control 2: re-archive and supply an equivalent folded spelling (`"  General  "`).
    let (arch2_st, _, arch2_body) = post_archive(&r.http, &r.base, r.ws.id, gen_ch, &r.owner).await;
    assert_eq!(arch2_st, StatusCode::OK, "{arch2_body}");
    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        gen_ch,
        &r.owner,
        Some(&json!({"name": "  General  "})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["channel"]["id"], gen_ch.to_string());
    assert_eq!(body["channel"]["name"], "general");
    assert!(body["channel"].get("archivedAtMs").is_none());
    let unarch_audits = audit_rows(&r.su, r.ws.id, "channel.unarchived").await;
    assert_eq!(unarch_audits.len(), 2);
    assert_eq!(unarch_audits[1].2["old"], "general");
    assert_eq!(unarch_audits[1].2["new"], "general");

    // Negative control 2: while `gen_ch` is live as `"general"`, a second archived
    // `"general"` passing `"general"` hits `channel_name_conflict` (not `general_channel_locked`)
    // and leaves the live `general` untouched with 0 audits.
    let dup_gen = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("general"),
        true,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, dup_gen, r.ws.owner.id, "owner").await;
    let live_before = channel_state(&r.su, gen_ch).await;
    let dup_before = channel_state(&r.su, dup_gen).await;
    let audits_before_conflict = total_archive_audits(&r.su, r.ws.id).await;

    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        dup_gen,
        &r.owner,
        Some(&json!({"name": "general"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "channel_name_conflict");
    assert_eq!(channel_state(&r.su, gen_ch).await, live_before);
    assert_eq!(channel_state(&r.su, dup_gen).await, dup_before);
    assert_eq!(
        total_archive_audits(&r.su, r.ws.id).await,
        audits_before_conflict
    );
}

// ---------------------------------------------------------------------------
// 10. Legacy `general` spellings (uppercase, padded, fullwidth) are not trapped
//     on unarchive (#6489 AC 2b)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0225 D10, ADR-0229 R19, #6489)"]
async fn unarchive_legacy_general_spellings_are_not_trapped() {
    let _guard = test_lock().await;
    let r = boot_rig("general-legacy-untrap", true).await;

    // Part A: when no live `general` exists yet:
    //  - renaming a legacy `general` away stays locked (409 `general_channel_locked`).
    //  - passing `"general"` canonicalizes and restores it (200 OK).
    let legacy_upper = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("General"),
        true,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, legacy_upper, r.ws.owner.id, "owner").await;
    let upper_before = channel_state(&r.su, legacy_upper).await;

    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        legacy_upper,
        &r.owner,
        Some(&json!({"name": "legacy-away-blocked"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "general_channel_locked");
    assert_eq!(channel_state(&r.su, legacy_upper).await, upper_before);
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 0);

    let legacy_canon = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("  general "),
        true,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, legacy_canon, r.ws.owner.id, "owner").await;
    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        legacy_canon,
        &r.owner,
        Some(&json!({"name": "general"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["channel"]["id"], legacy_canon.to_string());
    assert_eq!(body["channel"]["name"], "general");
    assert!(body["channel"].get("archivedAtMs").is_none());
    let audits = audit_rows(&r.su, r.ws.id, "channel.unarchived").await;
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0].1, Some(legacy_canon));
    assert_eq!(audits[0].2["old"], "  general ");
    assert_eq!(audits[0].2["new"], "general");

    // Part B: now a live `"general"` (`legacy_canon`) occupies the name.
    // All three archived legacy spellings (uppercase, leading/trailing spaces, fullwidth)
    // must be restorable under a replacement non-`general` name instead of being trapped.
    let live_general_before = channel_state(&r.su, legacy_canon).await;
    let legacy_padded = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("  general "),
        true,
        r.ws.owner.id,
    )
    .await;
    let legacy_fullwidth = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}"),
        true,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, legacy_padded, r.ws.owner.id, "owner").await;
    seed_membership(&r.su, r.ws.id, legacy_fullwidth, r.ws.owner.id, "owner").await;

    // Confirm uppercase `"General"` without `name` collides with live `"general"` (the trap).
    let (status, _, body) =
        post_unarchive(&r.http, &r.base, r.ws.id, legacy_upper, &r.owner, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "channel_name_conflict");
    assert_eq!(channel_state(&r.su, legacy_upper).await, upper_before);
    assert_eq!(
        channel_state(&r.su, legacy_canon).await,
        live_general_before
    );
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 1);

    let cases = [
        (legacy_upper, "General", "general-upper-restored"),
        (legacy_padded, "  general ", "general-padded-restored"),
        (
            legacy_fullwidth,
            "\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}",
            "general-fullwidth-restored",
        ),
    ];

    for (idx, (ch, stored, replacement)) in cases.into_iter().enumerate() {
        let ch_before = channel_state(&r.su, ch).await;
        let audits_before = total_archive_audits(&r.su, r.ws.id).await;

        // Asking for `"general"` while live `"general"` exists gives `channel_name_conflict`.
        let (st_conflict, _, body_conflict) = post_unarchive(
            &r.http,
            &r.base,
            r.ws.id,
            ch,
            &r.owner,
            Some(&json!({"name": "general"})),
        )
        .await;
        assert_eq!(
            st_conflict,
            StatusCode::CONFLICT,
            "{stored:?}: {body_conflict}"
        );
        assert_eq!(body_conflict["error"]["code"], "channel_name_conflict");
        assert_eq!(channel_state(&r.su, ch).await, ch_before);
        assert_eq!(total_archive_audits(&r.su, r.ws.id).await, audits_before);

        // Escaping with a valid non-`general` replacement name succeeds (200 OK).
        let (status, _, body) = post_unarchive(
            &r.http,
            &r.base,
            r.ws.id,
            ch,
            &r.owner,
            Some(&json!({"name": replacement})),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{stored:?} -> {replacement}: {body}"
        );
        assert_eq!(body["channel"]["id"], ch.to_string());
        assert_eq!(body["channel"]["name"], replacement);
        assert!(body["channel"].get("archivedAtMs").is_none());
        let after = channel_state(&r.su, ch).await;
        assert_eq!(after.0, replacement);
        assert!(after.1.is_none());
        assert_eq!(
            channel_state(&r.su, legacy_canon).await,
            live_general_before
        );

        let audits = audit_rows(&r.su, r.ws.id, "channel.unarchived").await;
        assert_eq!(audits.len(), idx + 2);
        let latest = audits.last().expect("latest unarchive audit");
        assert_eq!(latest.1, Some(ch));
        assert_eq!(latest.2["old"], stored);
        assert_eq!(latest.2["new"], replacement);
    }

    // Negative control: even with a live `"general"` present, an unrelated archived channel
    // (`"lounge"`) still cannot take `"general"` (`409 general_channel_locked`, 0 writes/audits).
    let lounge = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("lounge"),
        true,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, lounge, r.ws.owner.id, "owner").await;
    let lounge_before = channel_state(&r.su, lounge).await;
    let audits_before_lounge = total_archive_audits(&r.su, r.ws.id).await;
    let (status, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        lounge,
        &r.owner,
        Some(&json!({"name": "general"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "general_channel_locked");
    assert_eq!(channel_state(&r.su, lounge).await, lounge_before);
    assert_eq!(
        channel_state(&r.su, legacy_canon).await,
        live_general_before
    );
    assert_eq!(
        total_archive_audits(&r.su, r.ws.id).await,
        audits_before_lounge
    );
}

// ---------------------------------------------------------------------------
// 11. Zero-member auto-archived private channel stays 404 fail-closed under
//     current ADR-0229 R19 (#6550 AC 1)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0229 R19, #6550)"]
async fn zero_member_auto_archived_private_channel_stays_404_fail_closed_under_r19() {
    let _guard = test_lock().await;
    let r = boot_rig("zero-member-priv", true).await;

    let unknown = Uuid::new_v4();
    let (unk_owner_st, unk_owner_text, _) =
        post_unarchive(&r.http, &r.base, r.ws.id, unknown, &r.owner, None).await;
    let (unk_admin_st, unk_admin_text, _) =
        post_unarchive(&r.http, &r.base, r.ws.id, unknown, &r.admin, None).await;
    let (unk_ch_admin_st, unk_ch_admin_text, _) =
        post_unarchive(&r.http, &r.base, r.ws.id, unknown, &r.channel_admin, None).await;
    assert_eq!(unk_owner_st, StatusCode::NOT_FOUND);
    assert_eq!(unk_admin_st, StatusCode::NOT_FOUND);
    assert_eq!(unk_ch_admin_st, StatusCode::NOT_FOUND);

    // Case A: last seated channel owner leaves private channel -> auto-archived with 0 active members.
    let priv_by_ch_admin = insert_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("secret-zero-a"),
        false,
        r.ws.channel_admin.id,
    )
    .await;
    seed_membership(
        &r.su,
        r.ws.id,
        priv_by_ch_admin,
        r.ws.channel_admin.id,
        "owner",
    )
    .await;
    let leave_url_a = format!(
        "{}/v1/workspaces/{}/channels/{}/members/me",
        r.base, r.ws.id, priv_by_ch_admin
    );
    let (leave_st, _, leave_body) = call_raw(
        &r.http,
        Method::DELETE,
        &leave_url_a,
        &r.channel_admin,
        None,
    )
    .await;
    assert_eq!(leave_st, StatusCode::OK, "{leave_body}");
    assert_eq!(leave_body["archived"], true, "{leave_body}");
    let after_leave_a = channel_state(&r.su, priv_by_ch_admin).await;
    assert!(after_leave_a.1.is_some());
    let active_a: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM membership \
          WHERE workspace_id = $1 AND channel_id = $2 AND left_at IS NULL",
    )
    .bind(r.ws.id)
    .bind(priv_by_ch_admin)
    .fetch_one(&r.su)
    .await
    .expect("count active memberships");
    assert_eq!(active_a, 0);

    for (label, token, expected_text) in [
        ("ws-owner outsider", &r.owner, &unk_owner_text),
        ("ws-admin outsider", &r.admin, &unk_admin_text),
        ("former channel owner", &r.channel_admin, &unk_ch_admin_text),
    ] {
        let (st, text, _) =
            post_unarchive(&r.http, &r.base, r.ws.id, priv_by_ch_admin, token, None).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{label}: {text}");
        assert_eq!(
            &text, expected_text,
            "{label} must get byte-for-byte identical 404 as unknown id"
        );
    }
    assert_eq!(channel_state(&r.su, priv_by_ch_admin).await, after_leave_a);
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 0);

    // Case B: workspace owner is the last member to leave a private channel -> 0 active seats.
    let priv_by_ws_owner = insert_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("secret-zero-b"),
        false,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, priv_by_ws_owner, r.ws.owner.id, "owner").await;
    let leave_url_b = format!(
        "{}/v1/workspaces/{}/channels/{}/members/me",
        r.base, r.ws.id, priv_by_ws_owner
    );
    let (leave_st_b, _, leave_body_b) =
        call_raw(&r.http, Method::DELETE, &leave_url_b, &r.owner, None).await;
    assert_eq!(leave_st_b, StatusCode::OK, "{leave_body_b}");
    assert_eq!(leave_body_b["archived"], true, "{leave_body_b}");
    let after_leave_b = channel_state(&r.su, priv_by_ws_owner).await;
    assert!(after_leave_b.1.is_some());

    for (label, token, expected_text) in [
        ("departing ws-owner", &r.owner, &unk_owner_text),
        ("ws-admin outsider", &r.admin, &unk_admin_text),
    ] {
        let (st, text, _) =
            post_unarchive(&r.http, &r.base, r.ws.id, priv_by_ws_owner, token, None).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{label}: {text}");
        assert_eq!(&text, expected_text, "{label} must match unknown 404");
    }
    assert_eq!(channel_state(&r.su, priv_by_ws_owner).await, after_leave_b);
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 0);

    // Positive control: a private channel archived while a member remains seated IS restorable.
    let priv_seated = insert_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("secret-seated"),
        false,
        r.ws.channel_admin.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, priv_seated, r.ws.channel_admin.id, "owner").await;
    let (arch_st, _, arch_body) =
        post_archive(&r.http, &r.base, r.ws.id, priv_seated, &r.channel_admin).await;
    assert_eq!(arch_st, StatusCode::OK, "{arch_body}");
    let (unarch_st, _, unarch_body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        priv_seated,
        &r.channel_admin,
        None,
    )
    .await;
    assert_eq!(unarch_st, StatusCode::OK, "{unarch_body}");
    assert!(unarch_body["channel"].get("archivedAtMs").is_none());
}

// ---------------------------------------------------------------------------
// 12. Create, rename, and unarchive share the same folded-name uniqueness
//     rule across legacy spellings and concurrent racers (#6550 AC 2)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0225 D3 · D6, #6550)"]
async fn create_rename_and_unarchive_enforce_same_folded_name_uniqueness_for_legacy_spellings() {
    let _guard = test_lock().await;
    let r = boot_rig("folded-uniq", true).await;

    let nfd_hangul = "\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF}";
    let nfc_hangul = "\u{D55C}\u{AE00}";
    let fullwidth_gamma = "\u{FF47}\u{FF41}\u{FF4D}\u{FF4D}\u{FF41}";

    // Seed legacy live channels (uppercase, leading/trailing spaces, fullwidth,
    // NFD Hangul, inner space) plus a canonical live channel and a rename target.
    let legacy_upper = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("Alpha"),
        false,
        r.ws.owner.id,
    )
    .await;
    let legacy_padded = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("  beta "),
        false,
        r.ws.owner.id,
    )
    .await;
    let legacy_fullwidth = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some(fullwidth_gamma),
        false,
        r.ws.owner.id,
    )
    .await;
    let legacy_nfd = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some(nfd_hangul),
        false,
        r.ws.owner.id,
    )
    .await;
    let legacy_spaced = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("design review"),
        false,
        r.ws.owner.id,
    )
    .await;
    let live_canon = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("canon-only"),
        false,
        r.ws.owner.id,
    )
    .await;
    let lounge = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("lounge"),
        false,
        r.ws.owner.id,
    )
    .await;
    for ch in [
        legacy_upper,
        legacy_padded,
        legacy_fullwidth,
        legacy_nfd,
        legacy_spaced,
        live_canon,
        lounge,
    ] {
        seed_membership(&r.su, r.ws.id, ch, r.ws.owner.id, "owner").await;
    }

    let live_count_before: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM channel \
          WHERE workspace_id = $1 AND kind <> 'dm' AND archived_at IS NULL",
    )
    .bind(r.ws.id)
    .fetch_one(&r.su)
    .await
    .expect("count live");
    assert_eq!(live_count_before, 7);

    // Part A: Create (`POST /channels`) refuses every name folding to a legacy live channel.
    for colliding in [
        "alpha",
        "beta",
        "  BETA  ",
        "gamma",
        "\u{FF27}\u{FF41}\u{FF4D}\u{FF4D}\u{FF41}",
        nfc_hangul,
        nfd_hangul,
        "design-review",
        "design\u{3000}review",
        "canon-only",
    ] {
        let (st, _, body) =
            post_create_channel(&r.http, &r.base, r.ws.id, &r.owner, "public", colliding).await;
        assert_eq!(
            st,
            StatusCode::CONFLICT,
            "create colliding={colliding:?}: {body}"
        );
        assert_eq!(body["error"]["message"], "channel name already exists");
    }
    let live_count_after_create_refusals: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM channel \
          WHERE workspace_id = $1 AND kind <> 'dm' AND archived_at IS NULL",
    )
    .bind(r.ws.id)
    .fetch_one(&r.su)
    .await
    .expect("count live");
    assert_eq!(live_count_after_create_refusals, live_count_before);

    // Positive control: a non-colliding create succeeds (201).
    let (st, _, body) =
        post_create_channel(&r.http, &r.base, r.ws.id, &r.owner, "public", "fresh-room").await;
    assert_eq!(st, StatusCode::CREATED, "{body}");

    // Part B: Rename (`PATCH /channels/{ch}`) refuses every name folding to a legacy live channel.
    let lounge_before = channel_state(&r.su, lounge).await;
    for colliding in ["alpha", "beta", "gamma", nfc_hangul, "design-review"] {
        let (st, _, body) = patch_channel(
            &r.http,
            &r.base,
            r.ws.id,
            lounge,
            &r.owner,
            &json!({ "name": colliding }),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::CONFLICT,
            "rename colliding={colliding:?}: {body}"
        );
        assert_eq!(body["error"]["message"], "channel name already exists");
        assert_eq!(channel_state(&r.su, lounge).await, lounge_before);
    }
    assert!(audit_rows(&r.su, r.ws.id, "channel.renamed")
        .await
        .is_empty());

    // Positive control: canonicalizing `"  beta "` to `"beta"` itself succeeds (excludes self).
    let (st, _, body) = patch_channel(
        &r.http,
        &r.base,
        r.ws.id,
        legacy_padded,
        &r.owner,
        &json!({ "name": "beta" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(body["channel"]["name"], "beta");

    // Part C: Unarchive (`POST /channels/{ch}/unarchive`) enforces folded uniqueness
    // in all directions: archived legacy vs live canonical, archived canonical vs
    // live legacy, archived legacy vs different live legacy, and legacy `general`.
    let arch_padded_canon = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("  canon-only "),
        true,
        r.ws.owner.id,
    )
    .await;
    let arch_fw_canon = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("\u{FF43}\u{FF41}\u{FF4E}\u{FF4F}\u{FF4E}\u{FF0D}\u{FF4F}\u{FF4E}\u{FF4C}\u{FF59}"),
        true,
        r.ws.owner.id,
    )
    .await;
    let arch_canon_gamma =
        insert_channel(&r.su, r.ws.id, "public", Some("gamma"), true, r.ws.owner.id).await;
    let arch_padded_gamma = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("  gamma "),
        true,
        r.ws.owner.id,
    )
    .await;
    let arch_nfc_hangul = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some(nfc_hangul),
        true,
        r.ws.owner.id,
    )
    .await;
    let arch_hyphen_design = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("design-review"),
        true,
        r.ws.owner.id,
    )
    .await;
    let live_general = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("general"),
        false,
        r.ws.owner.id,
    )
    .await;
    let arch_padded_general = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("  general "),
        true,
        r.ws.owner.id,
    )
    .await;
    let arch_fw_general = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}"),
        true,
        r.ws.owner.id,
    )
    .await;

    let colliding_unarchives = [
        ("archived padded vs live canonical", arch_padded_canon, None),
        ("archived fullwidth vs live canonical", arch_fw_canon, None),
        (
            "archived canonical vs live fullwidth",
            arch_canon_gamma,
            None,
        ),
        (
            "archived padded vs live fullwidth (cross-legacy)",
            arch_padded_gamma,
            None,
        ),
        ("archived NFC vs live NFD", arch_nfc_hangul, None),
        (
            "archived hyphen vs live inner-space",
            arch_hyphen_design,
            None,
        ),
        (
            "archived padded general vs live general (omitting name)",
            arch_padded_general,
            None,
        ),
        (
            "archived fullwidth general vs live general (omitting name)",
            arch_fw_general,
            None,
        ),
        (
            "explicit requested name vs live fullwidth",
            arch_padded_canon,
            Some(json!({ "name": "gamma" })),
        ),
        (
            "explicit requested name vs live NFD",
            arch_padded_canon,
            Some(json!({ "name": nfc_hangul })),
        ),
    ];

    for (label, ch, req_body) in colliding_unarchives {
        let before = channel_state(&r.su, ch).await;
        let (st, _, body) =
            post_unarchive(&r.http, &r.base, r.ws.id, ch, &r.owner, req_body.as_ref()).await;
        assert_eq!(st, StatusCode::CONFLICT, "{label}: {body}");
        assert_eq!(body["error"]["code"], "channel_name_conflict", "{label}");
        assert_eq!(channel_state(&r.su, ch).await, before, "{label}");
    }
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 0);
    assert!(channel_state(&r.su, live_general).await.1.is_none());

    // Positive control: restoring with a distinct replacement name succeeds (200).
    let (st, _, body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        arch_padded_canon,
        &r.owner,
        Some(&json!({ "name": "canon-restored-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(body["channel"]["name"], "canon-restored-1");

    // Part D: Concurrent races between different raw spellings folding to the same name
    // (using owner and admin so they do not serialize on the same workspace_membership row).
    let race_a1 = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("  race-a "),
        true,
        r.ws.owner.id,
    )
    .await;
    let race_a2 = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("\u{FF52}\u{FF41}\u{FF43}\u{FF45}\u{FF0D}\u{FF41}"),
        true,
        r.ws.owner.id,
    )
    .await;
    let ((st_a1, _, body_a1), (st_a2, _, body_a2)) =
        tokio::time::timeout(CONCURRENT_RACE_TIMEOUT, async {
            tokio::join!(
                post_unarchive(&r.http, &r.base, r.ws.id, race_a1, &r.owner, None),
                post_unarchive(&r.http, &r.base, r.ws.id, race_a2, &r.admin, None),
            )
        })
        .await
        .expect("concurrent legacy unarchives must complete within timeout");
    let mut a_codes = [st_a1.as_u16(), st_a2.as_u16()];
    a_codes.sort_unstable();
    assert_eq!(
        a_codes,
        [200, 409],
        "concurrent legacy unarchives must serialize: {body_a1} / {body_a2}"
    );

    let race_b = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("  race-b "),
        true,
        r.ws.owner.id,
    )
    .await;
    let ((st_b1, _, body_b1), (st_b2, _, body_b2)) =
        tokio::time::timeout(CONCURRENT_RACE_TIMEOUT, async {
            tokio::join!(
                post_unarchive(&r.http, &r.base, r.ws.id, race_b, &r.owner, None),
                post_create_channel(&r.http, &r.base, r.ws.id, &r.admin, "public", "race-b"),
            )
        })
        .await
        .expect("concurrent legacy unarchive vs create must complete within timeout");
    let b_ok = usize::from(st_b1 == StatusCode::OK) + usize::from(st_b2 == StatusCode::CREATED);
    let b_conflict =
        usize::from(st_b1 == StatusCode::CONFLICT) + usize::from(st_b2 == StatusCode::CONFLICT);
    assert_eq!(
        (b_ok, b_conflict),
        (1, 1),
        "concurrent legacy unarchive vs create must serialize: {st_b1} {body_b1} / {st_b2} {body_b2}"
    );

    // Final invariant: across the entire workspace, 0 pairs of live non-DM channels
    // share a folded name.
    let all_live_names: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM channel \
          WHERE workspace_id = $1 AND kind <> 'dm' AND archived_at IS NULL AND name IS NOT NULL",
    )
    .bind(r.ws.id)
    .fetch_all(&r.su)
    .await
    .expect("read all live names");
    let unique_folded: BTreeSet<String> = all_live_names
        .iter()
        .map(|name| momo_messaging::fold_channel_name(name))
        .collect();
    assert_eq!(
        unique_folded.len(),
        all_live_names.len(),
        "live non-DM channels must have zero duplicate folded names: {all_live_names:?}"
    );
}

// ---------------------------------------------------------------------------
// 13. Create path enforces ADR-0225 D10 `general` lock after archiving
//     original `general` (#6550 AC 3)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0225 D10, #6550)"]
async fn create_channel_locks_general_after_archive_so_slot_cannot_be_stolen() {
    let _guard = test_lock().await;
    let r = boot_rig("create-general-lock", true).await;

    let gen_ch = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("general"),
        false,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, gen_ch, r.ws.owner.id, "owner").await;
    let (arch_st, _, arch_body) = post_archive(&r.http, &r.base, r.ws.id, gen_ch, &r.owner).await;
    assert_eq!(arch_st, StatusCode::OK, "{arch_body}");
    let gen_archived_state = channel_state(&r.su, gen_ch).await;

    // Negative controls: after archiving `general`, neither public nor private
    // `POST /channels` may claim `general` under any folded spelling.
    for kind in ["public", "private"] {
        for spelling in [
            "general",
            "General",
            "  GENERAL  ",
            "\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}",
        ] {
            let (st, _, body) =
                post_create_channel(&r.http, &r.base, r.ws.id, &r.owner, kind, spelling).await;
            assert_eq!(
                st,
                StatusCode::CONFLICT,
                "kind={kind} spelling={spelling:?}: {body}"
            );
            assert_eq!(
                body["error"]["code"], "general_channel_locked",
                "kind={kind} spelling={spelling:?}: {body}"
            );
        }
    }

    // Ordinary member still hits 403 before business-rule 409 (auth order preserved).
    let (member_st, _, member_body) =
        post_create_channel(&r.http, &r.base, r.ws.id, &r.member, "public", "general").await;
    assert_eq!(member_st, StatusCode::FORBIDDEN, "{member_body}");

    // Zero new channels were created, and original archived `general` still cannot
    // be renamed away because no second live `general` could be created.
    let total_channels: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM channel WHERE workspace_id = $1")
            .bind(r.ws.id)
            .fetch_one(&r.su)
            .await
            .expect("count channels");
    assert_eq!(total_channels, 1);

    let (rename_unarch_st, _, rename_unarch_body) = post_unarchive(
        &r.http,
        &r.base,
        r.ws.id,
        gen_ch,
        &r.owner,
        Some(&json!({ "name": "renamed-bypass" })),
    )
    .await;
    assert_eq!(
        rename_unarch_st,
        StatusCode::CONFLICT,
        "{rename_unarch_body}"
    );
    assert_eq!(
        rename_unarch_body["error"]["code"],
        "general_channel_locked"
    );
    assert_eq!(channel_state(&r.su, gen_ch).await, gen_archived_state);

    // Positive controls: creating a non-`general` channel succeeds, and restoring
    // the original `general` succeeds.
    let (other_st, _, other_body) =
        post_create_channel(&r.http, &r.base, r.ws.id, &r.owner, "public", "general-2").await;
    assert_eq!(other_st, StatusCode::CREATED, "{other_body}");

    let (restore_st, _, restore_body) =
        post_unarchive(&r.http, &r.base, r.ws.id, gen_ch, &r.owner, None).await;
    assert_eq!(restore_st, StatusCode::OK, "{restore_body}");
    assert_eq!(restore_body["channel"]["id"], gen_ch.to_string());
    assert_eq!(restore_body["channel"]["name"], "general");

    // While live `general` exists, `POST /channels` keeps the existing plain 409
    // (no error.code) contract pinned by `channel_rename_pg`.
    let (dup_st, _, dup_body) =
        post_create_channel(&r.http, &r.base, r.ws.id, &r.owner, "public", "general").await;
    assert_eq!(dup_st, StatusCode::CONFLICT, "{dup_body}");
    assert!(
        dup_body["error"]["code"].is_null(),
        "live duplicate create keeps plain 409: {dup_body}"
    );
}

// ---------------------------------------------------------------------------
// 14. Unarchive escapes when ONLY the same legacy `general` spelling is live
//     (no plain `"general"` live — #6550 AC 4)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0225 D10, ADR-0229 R19, #6550)"]
async fn unarchive_legacy_general_escapes_when_only_same_legacy_spelling_is_live() {
    let _guard = test_lock().await;

    // Case 1: ONLY `"  general "` is live (0 live channels with `lower(name) = 'general'`).
    {
        let r = boot_rig("legacy-padded-only", true).await;
        let live_padded = insert_channel(
            &r.su,
            r.ws.id,
            "public",
            Some("  general "),
            false,
            r.ws.owner.id,
        )
        .await;
        let arch_padded = insert_channel(
            &r.su,
            r.ws.id,
            "public",
            Some("  general "),
            true,
            r.ws.owner.id,
        )
        .await;
        seed_membership(&r.su, r.ws.id, live_padded, r.ws.owner.id, "owner").await;
        seed_membership(&r.su, r.ws.id, arch_padded, r.ws.owner.id, "owner").await;

        let plain_live_count: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint FROM channel \
              WHERE workspace_id = $1 AND kind <> 'dm' AND archived_at IS NULL \
                AND lower(name) = 'general'",
        )
        .bind(r.ws.id)
        .fetch_one(&r.su)
        .await
        .expect("count plain live general");
        assert_eq!(plain_live_count, 0, "no plain live general may exist");

        let live_before = channel_state(&r.su, live_padded).await;
        let arch_before = channel_state(&r.su, arch_padded).await;

        // Omitting `name` and passing `"general"` both collide with live `"  general "`.
        for req in [None, Some(json!({ "name": "general" }))] {
            let (st, _, body) = post_unarchive(
                &r.http,
                &r.base,
                r.ws.id,
                arch_padded,
                &r.owner,
                req.as_ref(),
            )
            .await;
            assert_eq!(st, StatusCode::CONFLICT, "req={req:?}: {body}");
            assert_eq!(body["error"]["code"], "channel_name_conflict");
            assert_eq!(channel_state(&r.su, arch_padded).await, arch_before);
        }

        // Escaping to a non-`general` name must succeed (200 OK) even with no plain `"general"`.
        let (st, _, body) = post_unarchive(
            &r.http,
            &r.base,
            r.ws.id,
            arch_padded,
            &r.owner,
            Some(&json!({ "name": "general-padded-only-escape" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["channel"]["id"], arch_padded.to_string());
        assert_eq!(body["channel"]["name"], "general-padded-only-escape");
        assert!(body["channel"].get("archivedAtMs").is_none());
        assert_eq!(channel_state(&r.su, live_padded).await, live_before);
        let audits = audit_rows(&r.su, r.ws.id, "channel.unarchived").await;
        assert_eq!(audits.len(), 1);
        assert_eq!(audits[0].2["old"], "  general ");
        assert_eq!(audits[0].2["new"], "general-padded-only-escape");
    }

    // Case 2: ONLY fullwidth `ｇｅｎｅｒａｌ` is live (0 live channels with `lower(name) = 'general'`).
    {
        let r = boot_rig("legacy-fw-only", true).await;
        let fw = "\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}";
        let live_fw =
            insert_channel(&r.su, r.ws.id, "public", Some(fw), false, r.ws.owner.id).await;
        let arch_fw = insert_channel(&r.su, r.ws.id, "public", Some(fw), true, r.ws.owner.id).await;
        let arch_upper = insert_channel(
            &r.su,
            r.ws.id,
            "public",
            Some("General"),
            true,
            r.ws.owner.id,
        )
        .await;
        let lounge = insert_channel(
            &r.su,
            r.ws.id,
            "public",
            Some("lounge"),
            true,
            r.ws.owner.id,
        )
        .await;
        for ch in [live_fw, arch_fw, arch_upper, lounge] {
            seed_membership(&r.su, r.ws.id, ch, r.ws.owner.id, "owner").await;
        }

        let plain_live_count: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint FROM channel \
              WHERE workspace_id = $1 AND kind <> 'dm' AND archived_at IS NULL \
                AND lower(name) = 'general'",
        )
        .bind(r.ws.id)
        .fetch_one(&r.su)
        .await
        .expect("count plain live general");
        assert_eq!(plain_live_count, 0, "no plain live general may exist");

        let live_before = channel_state(&r.su, live_fw).await;

        // Same legacy spelling without `name` collides.
        let (st, _, body) =
            post_unarchive(&r.http, &r.base, r.ws.id, arch_fw, &r.owner, None).await;
        assert_eq!(st, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["error"]["code"], "channel_name_conflict");

        // Same legacy spelling escapes to a replacement name (200 OK).
        let (st, _, body) = post_unarchive(
            &r.http,
            &r.base,
            r.ws.id,
            arch_fw,
            &r.owner,
            Some(&json!({ "name": "general-fullwidth-only-escape" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["channel"]["name"], "general-fullwidth-only-escape");

        // Different archived legacy spelling (`"General"`) also escapes instead of trapping.
        let (st, _, body) = post_unarchive(
            &r.http,
            &r.base,
            r.ws.id,
            arch_upper,
            &r.owner,
            Some(&json!({ "name": "general-cross-legacy-escape" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["channel"]["name"], "general-cross-legacy-escape");
        assert_eq!(channel_state(&r.su, live_fw).await, live_before);

        // Negative control: unrelated `"lounge"` still cannot take `"general"`.
        let (st, _, body) = post_unarchive(
            &r.http,
            &r.base,
            r.ws.id,
            lounge,
            &r.owner,
            Some(&json!({ "name": "general" })),
        )
        .await;
        assert_eq!(st, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["error"]["code"], "general_channel_locked");
    }
}

// ---------------------------------------------------------------------------
// 15. Unarchiving a legacy-spelled `general` channel WITHOUT `name` enforces
//     the same `general` lock as supplying `name` when canonical `"general"`
//     is archived (#6594 AC 2)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0225 D10, ADR-0229 R19, #6594)"]
async fn unarchive_legacy_general_without_name_respects_general_lock_when_canonical_general_is_archived(
) {
    let _guard = test_lock().await;
    let r = boot_rig("legacy-general-no-name", true).await;

    // Seed canonical `"general"` and archive it so no live `general` exists.
    let gen_ch = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("general"),
        false,
        r.ws.owner.id,
    )
    .await;
    seed_membership(&r.su, r.ws.id, gen_ch, r.ws.owner.id, "owner").await;
    let (arch_st, _, arch_body) = post_archive(&r.http, &r.base, r.ws.id, gen_ch, &r.owner).await;
    assert_eq!(arch_st, StatusCode::OK, "{arch_body}");
    let gen_archived_state = channel_state(&r.su, gen_ch).await;

    // Seed other archived channels with legacy spellings folding to `"general"`,
    // plus an unrelated archived channel as a positive control.
    let legacy_upper = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("General"),
        true,
        r.ws.owner.id,
    )
    .await;
    let legacy_padded = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("  general "),
        true,
        r.ws.owner.id,
    )
    .await;
    let legacy_fw = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}"),
        true,
        r.ws.owner.id,
    )
    .await;
    let lounge = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("lounge"),
        true,
        r.ws.owner.id,
    )
    .await;
    for ch in [legacy_upper, legacy_padded, legacy_fw, lounge] {
        seed_membership(&r.su, r.ws.id, ch, r.ws.owner.id, "owner").await;
    }

    let audits_before = total_archive_audits(&r.su, r.ws.id).await;

    // Negative controls: while canonical `"general"` is archived, restoring ANY
    // legacy-spelled `general` channel WITHOUT `name` (`None`) or WITH `name: "general"`
    // or WITH another name must return 409 `general_channel_locked` (0 writes, 0 audits).
    for (label, ch) in [
        ("uppercase General", legacy_upper),
        ("padded general", legacy_padded),
        ("fullwidth general", legacy_fw),
    ] {
        let before = channel_state(&r.su, ch).await;
        for (req_label, body_opt) in [
            ("omitting name", None),
            ("name=general", Some(json!({ "name": "general" }))),
            ("other name", Some(json!({ "name": "escape-too-early" }))),
        ] {
            let (st, _, body) =
                post_unarchive(&r.http, &r.base, r.ws.id, ch, &r.owner, body_opt.as_ref()).await;
            assert_eq!(st, StatusCode::CONFLICT, "{label} ({req_label}): {body}");
            assert_eq!(
                body["error"]["code"], "general_channel_locked",
                "{label} ({req_label}): {body}"
            );
            assert_eq!(
                channel_state(&r.su, ch).await,
                before,
                "{label} ({req_label})"
            );
        }
    }
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, audits_before);
    assert_eq!(channel_state(&r.su, gen_ch).await, gen_archived_state);

    // Positive control 1: an unrelated archived channel restores without `name` (200 OK).
    let (lounge_st, _, lounge_body) =
        post_unarchive(&r.http, &r.base, r.ws.id, lounge, &r.owner, None).await;
    assert_eq!(lounge_st, StatusCode::OK, "{lounge_body}");
    assert_eq!(lounge_body["channel"]["name"], "lounge");

    // Positive control 2: canonical `"general"` itself restores without `name` (200 OK).
    let (gen_st, _, gen_body) =
        post_unarchive(&r.http, &r.base, r.ws.id, gen_ch, &r.owner, None).await;
    assert_eq!(gen_st, StatusCode::OK, "{gen_body}");
    assert_eq!(gen_body["channel"]["id"], gen_ch.to_string());
    assert_eq!(gen_body["channel"]["name"], "general");

    // Once canonical `"general"` is live again, legacy archived channels see
    // `channel_name_conflict` without `name` and can escape to a distinct name (200 OK).
    for (ch, escape_name) in [
        (legacy_upper, "legacy-upper-after-restore"),
        (legacy_padded, "legacy-padded-after-restore"),
        (legacy_fw, "legacy-fw-after-restore"),
    ] {
        let (st_conflict, _, body_conflict) =
            post_unarchive(&r.http, &r.base, r.ws.id, ch, &r.owner, None).await;
        assert_eq!(st_conflict, StatusCode::CONFLICT, "{body_conflict}");
        assert_eq!(body_conflict["error"]["code"], "channel_name_conflict");

        let (st_ok, _, body_ok) = post_unarchive(
            &r.http,
            &r.base,
            r.ws.id,
            ch,
            &r.owner,
            Some(&json!({ "name": escape_name })),
        )
        .await;
        assert_eq!(st_ok, StatusCode::OK, "{body_ok}");
        assert_eq!(body_ok["channel"]["name"], escape_name);
    }
}

// ---------------------------------------------------------------------------
// 16. Deterministic proof that the per-workspace advisory lock serializes
//     concurrent legacy-spelling unarchive / create / rename writes (#6594 AC 4)
// ---------------------------------------------------------------------------

async fn begin_tenant_tx(
    pool: &PgPool,
    workspace_id: Uuid,
) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = pool.begin().await.expect("begin tenant tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(workspace_id.to_string())
        .execute(&mut *tx)
        .await
        .expect("set app.workspace_id");
    tx
}

async fn backend_pid_in_tx(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut **tx)
        .await
        .expect("read pg_backend_pid")
}

async fn wait_for_advisory_lock_waiter<T>(
    su: &PgPool,
    holder_pid: i32,
    task: &tokio::task::JoinHandle<T>,
    timeout: Duration,
) -> (Vec<String>, bool) {
    let deadline = Instant::now() + timeout;
    loop {
        if task.is_finished() {
            return (Vec::new(), true);
        }
        let queries: Vec<String> = sqlx::query_scalar(
            "SELECT COALESCE(a.query, '') \
               FROM pg_locks holder \
               JOIN pg_locks waiter \
                 ON waiter.locktype = 'advisory' \
                AND waiter.database IS NOT DISTINCT FROM holder.database \
                AND waiter.classid IS NOT DISTINCT FROM holder.classid \
                AND waiter.objid IS NOT DISTINCT FROM holder.objid \
                AND waiter.objsubid IS NOT DISTINCT FROM holder.objsubid \
                AND NOT waiter.granted \
                AND waiter.pid <> holder.pid \
               JOIN pg_stat_activity a \
                 ON a.pid = waiter.pid \
                AND a.datname = current_database() \
              WHERE holder.pid = $1 \
                AND holder.locktype = 'advisory' \
                AND holder.granted",
        )
        .bind(holder_pid)
        .fetch_all(su)
        .await
        .expect("read pg_locks advisory lock waiters");
        if queries.iter().any(|q| q.contains("pg_advisory_xact_lock")) {
            return (queries, false);
        }
        if Instant::now() >= deadline {
            return (queries, false);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0225 D3 · D6, #6594 AC 4)"]
async fn workspace_channel_name_advisory_lock_serializes_concurrent_legacy_unarchives_and_creates()
{
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let ws_a = seed_workspace(&su, "advisory-lock-a").await;
    let ws_b = seed_workspace(&su, "advisory-lock-b").await;

    // Part 1: concurrent `unarchive` vs `unarchive` on two archived legacy spellings
    // with distinct `lower(name)` (`"  lock-a "` vs fullwidth `ｌｏｃｋ－ａ`) that
    // `channel_name_uniq` alone cannot equate.
    let ch_a1 = insert_channel(
        &su,
        ws_a.id,
        "public",
        Some("  lock-a "),
        true,
        ws_a.owner.id,
    )
    .await;
    let ch_a2 = insert_channel(
        &su,
        ws_a.id,
        "public",
        Some("\u{FF4C}\u{FF4F}\u{FF43}\u{FF4B}\u{FF0D}\u{FF41}"),
        true,
        ws_a.owner.id,
    )
    .await;

    let mut tx1 = begin_tenant_tx(&app, ws_a.id).await;
    let tx1_pid = backend_pid_in_tx(&mut tx1).await;
    let momo_messaging::ChannelArchiveLockOutcome::Authorized(target1) =
        momo_messaging::lock_channel_archive_target_in_tx(&mut tx1, ws_a.id, ch_a1, ws_a.owner.id)
            .await
            .expect("lock target1")
    else {
        panic!("owner must be authorized for public channel ch_a1");
    };
    let out1 = momo_messaging::unarchive_channel_in_tx(&mut tx1, &target1, None)
        .await
        .expect("unarchive target1");
    assert!(
        matches!(
            out1,
            momo_messaging::ChannelUnarchiveOutcome::Unarchived { .. }
        ),
        "tx1 must unarchive ch_a1: {out1:?}"
    );

    // tx2 uses a different actor (`ws_a.admin`) and a different channel (`ch_a2`) so it
    // does NOT serialize on `workspace_membership` or `channel` row locks — it blocks on
    // the workspace advisory lock (`L0` in `lock_channel_archive_target_in_tx`), while
    // Parts 2 and 3 exercise `lock_workspace_channel_names_in_tx` directly against create
    // and rename (which do not take `L0`).
    let app_p1 = app.clone();
    let ws_a_id = ws_a.id;
    let admin_id = ws_a.admin.id;
    let tx2_handle = tokio::spawn(async move {
        let mut tx2 = begin_tenant_tx(&app_p1, ws_a_id).await;
        let momo_messaging::ChannelArchiveLockOutcome::Authorized(target2) =
            momo_messaging::lock_channel_archive_target_in_tx(&mut tx2, ws_a_id, ch_a2, admin_id)
                .await
                .expect("lock target2")
        else {
            panic!("admin must be authorized for public channel ch_a2");
        };
        let out2 = momo_messaging::unarchive_channel_in_tx(&mut tx2, &target2, None)
            .await
            .expect("unarchive target2");
        tx2.commit().await.expect("commit tx2");
        out2
    });

    let (p1_wait_queries, p1_finished_early) =
        wait_for_advisory_lock_waiter(&su, tx1_pid, &tx2_handle, CONCURRENT_RACE_TIMEOUT).await;
    tx1.commit().await.expect("commit tx1");
    let out2 = tokio::time::timeout(CONCURRENT_RACE_TIMEOUT, tx2_handle)
        .await
        .expect("Part 1: tx2 completes within timeout after tx1 commits")
        .expect("tx2 join");

    assert!(
        !p1_finished_early,
        "Part 1: tx2 must block on workspace advisory lock while tx1 is uncommitted (out2={out2:?})"
    );
    assert!(
        p1_wait_queries
            .iter()
            .any(|q| q.contains("pg_advisory_xact_lock")),
        "Part 1: expected tx2 to wait on tx1's advisory lock in pg_locks (holder_pid={tx1_pid}), saw {p1_wait_queries:?}"
    );
    assert_eq!(
        out2,
        momo_messaging::ChannelUnarchiveOutcome::NameConflict,
        "Part 1: tx2 must see tx1's committed legacy unarchive and return NameConflict"
    );

    // Part 2: concurrent `unarchive` (`"  lock-b "`) vs `create` (`"lock-b"`).
    let ch_b = insert_channel(
        &su,
        ws_a.id,
        "public",
        Some("  lock-b "),
        true,
        ws_a.owner.id,
    )
    .await;
    let mut tx1 = begin_tenant_tx(&app, ws_a.id).await;
    let tx1_pid = backend_pid_in_tx(&mut tx1).await;
    let momo_messaging::ChannelArchiveLockOutcome::Authorized(target_b) =
        momo_messaging::lock_channel_archive_target_in_tx(&mut tx1, ws_a.id, ch_b, ws_a.owner.id)
            .await
            .expect("lock target_b")
    else {
        panic!("owner must be authorized for ch_b");
    };
    let out_b1 = momo_messaging::unarchive_channel_in_tx(&mut tx1, &target_b, None)
        .await
        .expect("unarchive ch_b");
    assert!(matches!(
        out_b1,
        momo_messaging::ChannelUnarchiveOutcome::Unarchived { .. }
    ));

    let app_p2 = app.clone();
    let tx2_handle = tokio::spawn(async move {
        let mut tx2 = begin_tenant_tx(&app_p2, ws_a_id).await;
        let out2 = momo_messaging::create_channel_detailed_in_tx(
            &mut tx2,
            ws_a_id,
            &momo_messaging::NewChannel {
                kind: momo_messaging::ChannelKind::Public,
                name: "lock-b".to_string(),
                topic: None,
                created_by: admin_id,
            },
        )
        .await
        .expect("create lock-b");
        tx2.commit().await.expect("commit tx2 create");
        out2
    });

    let (p2_wait_queries, p2_finished_early) =
        wait_for_advisory_lock_waiter(&su, tx1_pid, &tx2_handle, CONCURRENT_RACE_TIMEOUT).await;
    tx1.commit().await.expect("commit tx1 part 2");
    let out_b2 = tokio::time::timeout(CONCURRENT_RACE_TIMEOUT, tx2_handle)
        .await
        .expect("Part 2: tx2 create completes within timeout after tx1 commits")
        .expect("tx2 create join");

    assert!(
        !p2_finished_early,
        "Part 2: concurrent create must block on workspace advisory lock while legacy unarchive is uncommitted (out_b2={out_b2:?})"
    );
    assert!(
        p2_wait_queries
            .iter()
            .any(|q| q.contains("pg_advisory_xact_lock") && q.contains("6550")),
        "Part 2: expected concurrent create to wait on channel-name advisory lock (6550) in pg_locks (holder_pid={tx1_pid}), saw {p2_wait_queries:?}"
    );
    assert_eq!(
        out_b2,
        momo_messaging::ChannelCreateOutcome::NameTaken,
        "Part 2: concurrent create must return NameTaken after legacy unarchive commits"
    );

    // Part 3: concurrent `rename` (`"lounge-lock"` -> `"lock-c"`) vs `unarchive` (`"  lock-c "`).
    let lounge_lock = insert_channel(
        &su,
        ws_a.id,
        "public",
        Some("lounge-lock"),
        false,
        ws_a.owner.id,
    )
    .await;
    seed_membership(&su, ws_a.id, lounge_lock, ws_a.owner.id, "owner").await;
    let ch_c = insert_channel(
        &su,
        ws_a.id,
        "public",
        Some("  lock-c "),
        true,
        ws_a.owner.id,
    )
    .await;

    let mut tx1 = begin_tenant_tx(&app, ws_a.id).await;
    let tx1_pid = backend_pid_in_tx(&mut tx1).await;
    let edit_target = momo_messaging::lock_channel_edit_target_in_tx(
        &mut tx1,
        ws_a.id,
        lounge_lock,
        ws_a.owner.id,
    )
    .await
    .expect("lock edit target")
    .expect("lounge_lock editable");
    let out_c1 = momo_messaging::rename_channel_in_tx(&mut tx1, &edit_target, "lock-c")
        .await
        .expect("rename lounge-lock");
    assert!(matches!(
        out_c1,
        momo_messaging::ChannelRenameOutcome::Renamed { .. }
    ));

    let app_p3 = app.clone();
    let tx2_handle = tokio::spawn(async move {
        let mut tx2 = begin_tenant_tx(&app_p3, ws_a_id).await;
        let momo_messaging::ChannelArchiveLockOutcome::Authorized(target_c) =
            momo_messaging::lock_channel_archive_target_in_tx(&mut tx2, ws_a_id, ch_c, admin_id)
                .await
                .expect("lock target_c")
        else {
            panic!("admin must be authorized for ch_c");
        };
        let out2 = momo_messaging::unarchive_channel_in_tx(&mut tx2, &target_c, None)
            .await
            .expect("unarchive ch_c");
        tx2.commit().await.expect("commit tx2 part 3");
        out2
    });

    let (p3_wait_queries, p3_finished_early) =
        wait_for_advisory_lock_waiter(&su, tx1_pid, &tx2_handle, CONCURRENT_RACE_TIMEOUT).await;
    tx1.commit().await.expect("commit tx1 part 3");
    let out_c2 = tokio::time::timeout(CONCURRENT_RACE_TIMEOUT, tx2_handle)
        .await
        .expect("Part 3: tx2 unarchive completes within timeout after rename commits")
        .expect("tx2 part 3 join");

    assert!(
        !p3_finished_early,
        "Part 3: concurrent legacy unarchive must block on workspace advisory lock while rename is uncommitted (out_c2={out_c2:?})"
    );
    assert!(
        p3_wait_queries
            .iter()
            .any(|q| q.contains("pg_advisory_xact_lock") && q.contains("6550")),
        "Part 3: expected concurrent legacy unarchive to wait on channel-name advisory lock (6550) in pg_locks (holder_pid={tx1_pid}), saw {p3_wait_queries:?}"
    );
    assert_eq!(
        out_c2,
        momo_messaging::ChannelUnarchiveOutcome::NameConflict,
        "Part 3: concurrent legacy unarchive must return NameConflict after rename commits"
    );

    // Part 4 (positive control): another workspace is NOT blocked while ws_a holds its lock.
    let mut tx_ws_a = begin_tenant_tx(&app, ws_a.id).await;
    let out_a = momo_messaging::create_channel_detailed_in_tx(
        &mut tx_ws_a,
        ws_a.id,
        &momo_messaging::NewChannel {
            kind: momo_messaging::ChannelKind::Public,
            name: "lock-d".to_string(),
            topic: None,
            created_by: ws_a.owner.id,
        },
    )
    .await
    .expect("create lock-d in ws_a");
    assert!(matches!(
        out_a,
        momo_messaging::ChannelCreateOutcome::Created(_)
    ));

    let app_b = app.clone();
    let ws_b_id = ws_b.id;
    let ws_b_owner = ws_b.owner.id;
    let out_b = tokio::time::timeout(Duration::from_secs(2), async move {
        let mut tx_b = begin_tenant_tx(&app_b, ws_b_id).await;
        let out = momo_messaging::create_channel_detailed_in_tx(
            &mut tx_b,
            ws_b_id,
            &momo_messaging::NewChannel {
                kind: momo_messaging::ChannelKind::Public,
                name: "lock-d".to_string(),
                topic: None,
                created_by: ws_b_owner,
            },
        )
        .await
        .expect("create lock-d in ws_b");
        tx_b.commit().await.expect("commit tx_b");
        out
    })
    .await
    .expect("workspace B must not block on workspace A's advisory lock");
    assert!(matches!(
        out_b,
        momo_messaging::ChannelCreateOutcome::Created(_)
    ));
    tx_ws_a.commit().await.expect("commit tx_ws_a");

    // Final invariant: zero duplicate folded live channel names in workspace A.
    let live_names: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM channel \
          WHERE workspace_id = $1 AND kind <> 'dm' AND archived_at IS NULL AND name IS NOT NULL",
    )
    .bind(ws_a.id)
    .fetch_all(&su)
    .await
    .expect("read ws_a live names");
    let unique_folded: BTreeSet<String> = live_names
        .iter()
        .map(|name| momo_messaging::fold_channel_name(name))
        .collect();
    assert_eq!(
        unique_folded.len(),
        live_names.len(),
        "ws_a live non-DM channels must have zero duplicate folded names: {live_names:?}"
    );
}

// ---------------------------------------------------------------------------
// 17. Unlocked preflight before workspace membership lock (L0) (#6564)
// ---------------------------------------------------------------------------

/// #6564 regression: unauthorized callers and missing / DM / invisible targets must be
/// rejected by the unlocked preflight *without* waiting on the workspace membership lock
/// (`L0`), while an authorized channel admin queues behind `L0` and succeeds once it releases.
#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0229 R19, #6564)"]
async fn archive_and_unarchive_reject_unauthorized_without_waiting_on_membership_lock() {
    let _guard = test_lock().await;
    let r = boot_rig("preflight-no-lock", true).await;

    let pub_live = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("preflight-pub-live"),
        false,
        r.ws.owner.id,
    )
    .await;
    let pub_archived = insert_channel(
        &r.su,
        r.ws.id,
        "public",
        Some("preflight-pub-archived"),
        true,
        r.ws.owner.id,
    )
    .await;
    let priv_unseen = insert_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("preflight-priv-unseen"),
        false,
        r.ws.owner.id,
    )
    .await;
    let priv_unseen_archived = insert_channel(
        &r.su,
        r.ws.id,
        "private",
        Some("preflight-priv-unseen-archived"),
        true,
        r.ws.owner.id,
    )
    .await;
    let dm_ch = insert_channel(&r.su, r.ws.id, "dm", None, false, r.ws.owner.id).await;
    let unknown_ch = Uuid::new_v4();

    for ch in [pub_live, pub_archived] {
        seed_membership(&r.su, r.ws.id, ch, r.ws.owner.id, "owner").await;
        seed_membership(&r.su, r.ws.id, ch, r.ws.channel_admin.id, "admin").await;
        seed_membership(&r.su, r.ws.id, ch, r.ws.member.id, "member").await;
    }
    for ch in [priv_unseen, priv_unseen_archived] {
        seed_membership(&r.su, r.ws.id, ch, r.ws.owner.id, "owner").await;
    }
    seed_membership(&r.su, r.ws.id, dm_ch, r.ws.owner.id, "member").await;
    seed_membership(&r.su, r.ws.id, dm_ch, r.ws.member.id, "member").await;

    // Hold L0 exclusively in another open transaction (plus FOR UPDATE on the invisible
    // private channels so even row-level blocking would surface).
    let mut lock_holder = r.su.begin().await.expect("begin L0 holder tx");
    let holder_pid = backend_pid_in_tx(&mut lock_holder).await;
    momo_settings::lock_membership_mutation(&mut lock_holder, r.ws.id)
        .await
        .expect("hold workspace membership lock exclusively");
    sqlx::query("SELECT id FROM channel WHERE id = ANY($1) ORDER BY id FOR UPDATE")
        .bind(&[priv_unseen, priv_unseen_archived][..])
        .fetch_all(&mut *lock_holder)
        .await
        .expect("row-lock unseen private channels inside holder tx");

    let no_wait_limit = Duration::from_secs(2);

    // 1. Negative controls: while L0 is held, non-admin members get 403 without waiting,
    //    and unknown / DM / invisible private channels get identical 404 without waiting.
    let (st, _, body) = tokio::time::timeout(
        no_wait_limit,
        post_archive(&r.http, &r.base, r.ws.id, pub_live, &r.member),
    )
    .await
    .expect("ordinary member archive must return 403 without waiting on L0");
    assert_eq!(st, StatusCode::FORBIDDEN, "{body}");

    let (st, _, body) = tokio::time::timeout(
        no_wait_limit,
        post_unarchive(&r.http, &r.base, r.ws.id, pub_archived, &r.member, None),
    )
    .await
    .expect("ordinary member unarchive must return 403 without waiting on L0");
    assert_eq!(st, StatusCode::FORBIDDEN, "{body}");

    let (st, unknown_arch_text, body) = tokio::time::timeout(
        no_wait_limit,
        post_archive(&r.http, &r.base, r.ws.id, unknown_ch, &r.member),
    )
    .await
    .expect("unknown channel archive must return 404 without waiting on L0");
    assert_eq!(st, StatusCode::NOT_FOUND, "{body}");

    let (st, unknown_unarch_text, body) = tokio::time::timeout(
        no_wait_limit,
        post_unarchive(&r.http, &r.base, r.ws.id, unknown_ch, &r.member, None),
    )
    .await
    .expect("unknown channel unarchive must return 404 without waiting on L0");
    assert_eq!(st, StatusCode::NOT_FOUND, "{body}");

    for (label, token, ch_arch, ch_unarch) in [
        ("member-dm", &r.member, dm_ch, dm_ch),
        (
            "member-unseen-private",
            &r.member,
            priv_unseen,
            priv_unseen_archived,
        ),
        (
            "ws-admin-unseen-private",
            &r.admin,
            priv_unseen,
            priv_unseen_archived,
        ),
    ] {
        let (st, text, body) = tokio::time::timeout(
            no_wait_limit,
            post_archive(&r.http, &r.base, r.ws.id, ch_arch, token),
        )
        .await
        .unwrap_or_else(|_| panic!("{label} archive must return 404 without waiting on L0"));
        assert_eq!(st, StatusCode::NOT_FOUND, "{label} archive: {body}");
        assert_eq!(
            text, unknown_arch_text,
            "{label} archive 404 body must match unknown id"
        );

        let (st, text, body) = tokio::time::timeout(
            no_wait_limit,
            post_unarchive(&r.http, &r.base, r.ws.id, ch_unarch, token, None),
        )
        .await
        .unwrap_or_else(|_| panic!("{label} unarchive must return 404 without waiting on L0"));
        assert_eq!(st, StatusCode::NOT_FOUND, "{label} unarchive: {body}");
        assert_eq!(
            text, unknown_unarch_text,
            "{label} unarchive 404 body must match unknown id"
        );
    }

    let holder_alive: i32 = sqlx::query_scalar("SELECT 1")
        .fetch_one(&mut *lock_holder)
        .await
        .expect("L0 holder tx must remain open while all negative controls returned");
    assert_eq!(holder_alive, 1);
    assert!(channel_state(&r.su, pub_live).await.1.is_none());
    assert!(channel_state(&r.su, pub_archived).await.1.is_some());
    assert_eq!(total_archive_audits(&r.su, r.ws.id).await, 0);

    // 2. Positive control (archive): a channel admin queues behind L0 and succeeds once released.
    let ws_id = r.ws.id;
    let http_a = r.http.clone();
    let base_a = r.base.clone();
    let tok_a = r.channel_admin.clone();
    let archive_task =
        tokio::spawn(async move { post_archive(&http_a, &base_a, ws_id, pub_live, &tok_a).await });
    let (wait_queries, finished_early) =
        wait_for_advisory_lock_waiter(&r.su, holder_pid, &archive_task, CONCURRENT_RACE_TIMEOUT)
            .await;
    lock_holder
        .rollback()
        .await
        .expect("release L0 holder after observing channel admin archive queued");
    let (arch_status, _, arch_body) = tokio::time::timeout(CONCURRENT_RACE_TIMEOUT, archive_task)
        .await
        .expect("channel admin archive completes within timeout after L0 release")
        .expect("join archive task");
    assert!(
        !finished_early,
        "channel admin archive finished before L0 was released: status={arch_status}, body={arch_body}"
    );
    assert!(
        wait_queries
            .iter()
            .any(|q| q.contains("pg_advisory_xact_lock")),
        "expected channel admin archive to wait on L0 behind holder_pid={holder_pid}, saw {wait_queries:?}"
    );
    assert_eq!(
        arch_status,
        StatusCode::OK,
        "channel admin archive must succeed once L0 is released: {arch_body}"
    );
    assert!(
        arch_body["channel"]["archivedAtMs"].is_i64(),
        "archived channel response must include archivedAtMs: {arch_body}"
    );
    assert!(
        channel_state(&r.su, pub_live).await.1.is_some(),
        "pub_live must be archived in DB after release"
    );

    // 3. Positive control (unarchive): a channel admin queues behind L0 and succeeds once released.
    let mut lock_holder2 = r.su.begin().await.expect("begin second L0 holder tx");
    let holder2_pid = backend_pid_in_tx(&mut lock_holder2).await;
    momo_settings::lock_membership_mutation(&mut lock_holder2, r.ws.id)
        .await
        .expect("hold workspace membership lock exclusively for unarchive");

    let http_u = r.http.clone();
    let base_u = r.base.clone();
    let tok_u = r.channel_admin.clone();
    let unarchive_task = tokio::spawn(async move {
        post_unarchive(&http_u, &base_u, ws_id, pub_archived, &tok_u, None).await
    });
    let (wait2_queries, finished2_early) =
        wait_for_advisory_lock_waiter(&r.su, holder2_pid, &unarchive_task, CONCURRENT_RACE_TIMEOUT)
            .await;
    lock_holder2
        .rollback()
        .await
        .expect("release second L0 holder after observing channel admin unarchive queued");
    let (unarch_status, _, unarch_body) =
        tokio::time::timeout(CONCURRENT_RACE_TIMEOUT, unarchive_task)
            .await
            .expect("channel admin unarchive completes within timeout after L0 release")
            .expect("join unarchive task");
    assert!(
        !finished2_early,
        "channel admin unarchive finished before L0 was released: status={unarch_status}, body={unarch_body}"
    );
    assert!(
        wait2_queries
            .iter()
            .any(|q| q.contains("pg_advisory_xact_lock")),
        "expected channel admin unarchive to wait on L0 behind holder2_pid={holder2_pid}, saw {wait2_queries:?}"
    );
    assert_eq!(
        unarch_status,
        StatusCode::OK,
        "channel admin unarchive must succeed once L0 is released: {unarch_body}"
    );
    assert!(
        unarch_body["channel"].get("archivedAtMs").is_none(),
        "unarchived channel response must omit archivedAtMs: {unarch_body}"
    );
    assert!(
        channel_state(&r.su, pub_archived).await.1.is_none(),
        "pub_archived must be live in DB after release"
    );
}

// ---------------------------------------------------------------------------
// ADR-0229 R22 (#6666) — every listed write entry: refused while archived with zero stored change,
// and the same request by the same member succeeds once the channel is restored. The cases are
// keyed by the entry ids of server-rust/crates/momo-messaging/archived-channel-write-entries.json, and the test fails when
// the list names this test for an entry that has no case here.
// ---------------------------------------------------------------------------

const ARCHIVED_WRITE_ENTRIES: &str =
    include_str!("../../../crates/momo-messaging/archived-channel-write-entries.json");

/// What a write entry stored, read with the superuser so RLS does not hide anything.
async fn archived_write_fingerprint(
    su: &PgPool,
    ch: Uuid,
    root: Uuid,
) -> (i64, i64, Option<String>) {
    let messages: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id = $1")
        .bind(ch)
        .fetch_one(su)
        .await
        .expect("count messages");
    let reactions: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM reaction r JOIN message m ON m.id = r.message_id WHERE m.channel_id = $1",
    )
    .bind(ch)
    .fetch_one(su)
    .await
    .expect("count reactions");
    let body: Option<String> = sqlx::query_scalar("SELECT body FROM message WHERE id = $1")
        .bind(root)
        .fetch_one(su)
        .await
        .expect("root body");
    (messages, reactions, body)
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6666 archived channel writes)"]
async fn archived_channel_closes_every_listed_write_entry() {
    let _guard = test_lock().await;
    let rig = boot_rig("r22-entries", true).await;
    let ws = rig.ws.id;
    let ch = insert_channel(
        &rig.su,
        ws,
        "public",
        Some("r22-entries"),
        false,
        rig.ws.admin.id,
    )
    .await;
    seed_membership(&rig.su, ws, ch, rig.ws.admin.id, "admin").await;
    seed_membership(&rig.su, ws, ch, rig.ws.member.id, "member").await;

    let send_url = format!("{}/v1/workspaces/{ws}/channels/{ch}/messages", rig.base);
    // The member's own root message: the target of the reply, the reactions and the edit.
    let (st, text, root) = call_raw(
        &rig.http,
        Method::POST,
        &send_url,
        &rig.member,
        Some(&json!({ "clientMsgId": Uuid::new_v4(), "body": "root" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "seed root: {text}");
    let root_id: Uuid = root["id"].as_str().expect("root id").parse().expect("uuid");
    let reaction_url = format!(
        "{}/v1/workspaces/{ws}/messages/{root_id}/reactions/%F0%9F%91%8D",
        rig.base
    );
    let edit_url = format!("{}/v1/workspaces/{ws}/messages/{root_id}", rig.base);
    // A reaction to take off while archived.
    let (st, text, _) = call_raw(&rig.http, Method::PUT, &reaction_url, &rig.member, None).await;
    assert_eq!(st, StatusCode::OK, "seed reaction: {text}");

    // id → (method, url, body). Each runs once while archived (refused) and once restored (allowed).
    let cases = |phase: &str| -> Vec<(&'static str, Method, String, Option<Value>)> {
        vec![
            (
                "message.thread_reply",
                Method::POST,
                send_url.clone(),
                Some(json!({ "clientMsgId": Uuid::new_v4(), "rootId": root_id, "body": phase })),
            ),
            (
                "reaction.remove",
                Method::DELETE,
                reaction_url.clone(),
                None,
            ),
            ("reaction.add", Method::PUT, reaction_url.clone(), None),
            (
                "message.edit",
                Method::PATCH,
                edit_url.clone(),
                Some(json!({ "body": format!("edited {phase}") })),
            ),
        ]
    };
    let parsed: Value = serde_json::from_str(ARCHIVED_WRITE_ENTRIES).expect("entry list");
    let named_here: BTreeSet<String> = parsed["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .filter(|entry| {
            entry["negativeTest"].as_str().is_some_and(|test| {
                test.ends_with("#archived_channel_closes_every_listed_write_entry")
            })
        })
        .map(|entry| entry["id"].as_str().expect("id").to_string())
        .collect();
    let covered: BTreeSet<String> = cases("probe")
        .iter()
        .map(|case| case.0.to_string())
        .collect();
    assert_eq!(
        covered, named_here,
        "every entry the list assigns to this test has a case"
    );

    let (st, text, _) = post_archive(&rig.http, &rig.base, ws, ch, &rig.admin).await;
    assert_eq!(st, StatusCode::OK, "archive: {text}");
    let before = archived_write_fingerprint(&rig.su, ch, root_id).await;
    for (id, method, url, body) in cases("archived") {
        let (st, text, json) = call_raw(&rig.http, method, &url, &rig.member, body.as_ref()).await;
        assert_eq!(
            st,
            StatusCode::CONFLICT,
            "{id} must be refused while archived: {text}"
        );
        assert_eq!(json["error"]["code"], "channel_archived", "{id}: {text}");
        assert_eq!(
            archived_write_fingerprint(&rig.su, ch, root_id).await,
            before,
            "{id} stored nothing while archived"
        );
    }

    let (st, text, _) =
        post_unarchive(&rig.http, &rig.base, ws, ch, &rig.admin, Some(&json!({}))).await;
    assert_eq!(st, StatusCode::OK, "unarchive: {text}");
    for (id, method, url, body) in cases("restored") {
        let (st, text, _) = call_raw(&rig.http, method, &url, &rig.member, body.as_ref()).await;
        assert!(
            st.is_success(),
            "{id} succeeds after unarchive: {st} {text}"
        );
    }
    assert_ne!(
        archived_write_fingerprint(&rig.su, ch, root_id).await,
        before,
        "the restored writes landed"
    );
}
