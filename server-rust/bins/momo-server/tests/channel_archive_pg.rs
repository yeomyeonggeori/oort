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

    let ((st_a, _, body_a), (st_b, _, body_b)) = tokio::join!(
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
    );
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
    let ((s1, _, b1), (s2, _, b2)) = tokio::join!(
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
    );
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

    // Non-default `general` channel: archiving succeeds, then supplying `name` on
    // unarchive must be refused 409 `general_channel_locked` with 0 writes and 0 audits.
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
// 7. Unlocked preflight before workspace membership lock (L0) (#6564)
// ---------------------------------------------------------------------------

async fn wait_for_advisory_lock_waiter<T>(
    su: &PgPool,
    holder_pid: i32,
    task: &tokio::task::JoinHandle<T>,
) -> (Vec<String>, bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if task.is_finished() {
            return (Vec::new(), true);
        }
        let queries: Vec<String> = sqlx::query_scalar(
            "SELECT COALESCE(a.query, '') \
               FROM pg_stat_activity a \
              WHERE a.datname = current_database() \
                AND a.wait_event_type = 'Lock' \
                AND a.pid <> $1 \
                AND $1 = ANY(pg_blocking_pids(a.pid))",
        )
        .bind(holder_pid)
        .fetch_all(su)
        .await
        .expect("read pg_stat_activity lock waiters");
        if queries.iter().any(|q| q.contains("pg_advisory_xact_lock")) {
            return (queries, false);
        }
        if Instant::now() >= deadline {
            return (queries, false);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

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
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *lock_holder)
        .await
        .expect("read L0 holder pid");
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
        wait_for_advisory_lock_waiter(&r.su, holder_pid, &archive_task).await;
    lock_holder
        .rollback()
        .await
        .expect("release L0 holder after observing channel admin archive queued");
    let (arch_status, _, arch_body) = archive_task.await.expect("join archive task");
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
    let holder2_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *lock_holder2)
        .await
        .expect("read second L0 holder pid");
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
        wait_for_advisory_lock_waiter(&r.su, holder2_pid, &unarchive_task).await;
    lock_holder2
        .rollback()
        .await
        .expect("release second L0 holder after observing channel admin unarchive queued");
    let (unarch_status, _, unarch_body) = unarchive_task.await.expect("join unarchive task");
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
