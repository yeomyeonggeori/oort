//! #6646 (ADR-0229 D1-5 · D3 · R24 · R25~R27 · R30 · R31) — three-tier channel
//! read grants: schema + RLS, idempotent legacy team-seat migration, pure
//! read-verdict boundary checks, R30 direct-add grant, R24 downgrade, archived
//! channel rules, default-off switch preservation, audit accounting, and
//! cross-workspace isolation on a real PostgreSQL 18.
//!
//! `#[ignore]` — needs an isolated PostgreSQL 18 with every migration
//! (including the `agent_channel_read_grant` migration) and `bootstrap_roles.sql`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:26646/momo \
//!   cargo test -p momo-server --test channel_read_grant_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```

mod common;

use chrono::{DateTime, Duration, Utc};
use common::{serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent::{
    can_agent_read_channel_message, load_channel_read_grant_state_in_tx,
    migrate_workspace_agent_channel_read_grants_in_tx, ChannelMessageReadCandidate,
    ChannelReadAllowReason, ChannelReadDenyReason, ChannelReadVerdict, EffectiveChannelReadGrant,
    MentionThreadContext, AUDIT_CHANNEL_READ_GRANT_APPROVED, AUDIT_CHANNEL_READ_GRANT_DOWNGRADED,
    CODE_CHANNEL_ACCESS_LAYER_DISABLED, CODE_CHANNEL_ARCHIVED, CODE_CLASSIFICATION_PENDING,
    CODE_PERSONAL_AGENT_DIRECT_GRANT_FORBIDDEN, CODE_READ_TIER_UPGRADE_NOT_ALLOWED,
};
use momo_db::sqlx::{self, Row};
use momo_db::{with_tenant_tx, PgPool};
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

struct WorkspaceActors {
    ws: Uuid,
    owner: Human,
    admin_in_ch: Human,
    admin_outside: Human,
    channel_admin: Human,
    neighbor_channel_admin: Human,
    member: Human,
    guest: Human,
}

async fn seed_workspace(su: &PgPool, hint: &str) -> WorkspaceActors {
    let ws = Uuid::new_v4();
    let slug = format!("crg-{hint}-{}", &ws.simple().to_string()[..8]);
    let name = format!("Channel Read Grant {hint}");
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(ws)
        .bind(&slug)
        .bind(&name)
        .execute(su)
        .await
        .expect("seed workspace");

    let owner = seed_human(su, ws, "owner", "ws-owner").await;
    let admin_in_ch = seed_human(su, ws, "admin", "ws-admin-in").await;
    let admin_outside = seed_human(su, ws, "admin", "ws-admin-out").await;
    let channel_admin = seed_human(su, ws, "member", "ch-admin").await;
    let neighbor_channel_admin = seed_human(su, ws, "member", "neighbor-ch-admin").await;
    let member = seed_human(su, ws, "member", "ws-member").await;
    let guest = seed_human(su, ws, "guest", "ws-guest").await;

    WorkspaceActors {
        ws,
        owner,
        admin_in_ch,
        admin_outside,
        channel_admin,
        neighbor_channel_admin,
        member,
        guest,
    }
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, display_name: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@example.test");
    let handle = format!("h{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(ws)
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
    .bind(ws)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human");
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

enum SeedAgentKind {
    Team,
    Personal,
    Pending,
}

async fn seed_agent(su: &PgPool, ws: Uuid, owner: Uuid, kind: SeedAgentKind) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag{}", &agent.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $4)",
    )
    .bind(agent)
    .bind(ws)
    .bind(format!("agent-{handle}"))
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");

    match kind {
        SeedAgentKind::Team => {
            sqlx::query(
                "INSERT INTO agent \
                   (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, \
                    owner_human_id, classification, classification_status, classification_source, \
                    classified_at, registered_by_member_id) \
                 VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, \
                         $3, 'team', 'classified', 'team_registration', now(), $3)",
            )
            .bind(agent)
            .bind(ws)
            .bind(owner)
            .execute(su)
            .await
            .expect("seed team agent");
        }
        SeedAgentKind::Personal => {
            sqlx::query(
                "INSERT INTO agent \
                   (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, \
                    owner_human_id, invocation_scope, uses_owner_key, classification, \
                    classification_status, classification_source, classified_at, \
                    registered_by_member_id) \
                 VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, \
                         $3, 'owner_only', true, 'personal', 'classified', 'self_registration', \
                         now(), $3)",
            )
            .bind(agent)
            .bind(ws)
            .bind(owner)
            .execute(su)
            .await
            .expect("seed personal agent");
        }
        SeedAgentKind::Pending => {
            sqlx::query(
                "INSERT INTO agent \
                   (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, \
                    owner_human_id, classification, classification_status, classification_source, \
                    classified_at) \
                 VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, \
                         $3, NULL, 'pending', NULL, NULL)",
            )
            .bind(agent)
            .bind(ws)
            .bind(owner)
            .execute(su)
            .await
            .expect("seed pending agent");
        }
    }

    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent workspace_membership");

    agent
}

async fn bearer_for_agent(su: &PgPool, ws: Uuid, agent: Uuid) -> String {
    let token = format!(
        "momo_agent_v1.{}.{}{}",
        ws.hyphenated(),
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'crg-test')",
    )
    .bind(ws)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

async fn seed_channel(
    su: &PgPool,
    ws: Uuid,
    kind: &str,
    name: Option<&str>,
    archived: bool,
    creator: Uuid,
) -> Uuid {
    let id = Uuid::new_v4();
    let dm_key = if kind == "dm" {
        Some(format!("dm-{id}"))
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
    .bind(ws)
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
        .bind(ws)
        .execute(su)
        .await
        .expect("seed channel_seq");
    id
}

async fn seed_membership(su: &PgPool, ws: Uuid, ch: Uuid, member: Uuid, role: &str) {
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
    .expect("seed membership");
}

async fn seed_message(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    author: Uuid,
    body: &str,
    root_id: Option<Uuid>,
    created_at: DateTime<Utc>,
) -> Uuid {
    let id = Uuid::new_v4();
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 \
          WHERE workspace_id = $1 AND channel_id = $2 \
         RETURNING last_seq",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(su)
    .await
    .expect("bump channel_seq");
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, \
            type, body, root_id, client_msg_id, created_at) \
         VALUES ($1, $2, $3, $4, $5, 0, $6, 'text', $7, $8, $9, $10)",
    )
    .bind(id)
    .bind(ws)
    .bind(ch)
    .bind(seq)
    .bind(created_at.timestamp_millis())
    .bind(author)
    .bind(body)
    .bind(root_id)
    .bind(Uuid::new_v4())
    .bind(created_at)
    .execute(su)
    .await
    .expect("seed message");
    id
}

async fn count_audits(su: &PgPool, ws: Uuid, action: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(ws)
    .bind(action)
    .fetch_one(su)
    .await
    .expect("count audit_log")
}

async fn count_all_audits(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*)::bigint FROM audit_log WHERE workspace_id = $1")
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("count all audit_log")
}

async fn count_outbox(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*)::bigint FROM outbox WHERE workspace_id = $1")
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("count outbox")
}

async fn count_grants(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM agent_channel_read_grant WHERE workspace_id = $1",
    )
    .bind(ws)
    .fetch_one(su)
    .await
    .expect("count grants")
}

async fn call_json(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    body: Option<&Value>,
) -> (StatusCode, Value) {
    let mut req = http.request(method, url).bearer_auth(token);
    if let Some(payload) = body {
        req = req.json(payload);
    }
    let resp = req.send().await.expect("http send");
    let status = resp.status();
    let value = resp.json::<Value>().await.unwrap_or_else(|_| json!({}));
    (status, value)
}

async fn read_channel_messages_snapshot(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    ch: Uuid,
    agent_token: &str,
) -> Vec<(String, i64, String)> {
    let url = format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages");
    let (status, body) = call_json(http, Method::GET, &url, agent_token, None).await;
    assert_eq!(status, StatusCode::OK, "GET messages failed: {body}");
    body["messages"]
        .as_array()
        .expect("messages array")
        .iter()
        .map(|m| {
            (
                m["id"].as_str().unwrap_or_default().to_string(),
                m["seq"].as_i64().unwrap_or(-1),
                m["body"].as_str().unwrap_or_default().to_string(),
            )
        })
        .collect()
}

async fn start_server(app_pool: PgPool, access_layer_enabled: bool) -> String {
    let state = AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_channel_access_layer_enabled(access_layer_enabled);
    serve_state(state).await
}

// ===========================================================================
// 1. Legacy team migration: idempotent (2nd run = 0), 3x2 read parity,
//    personal/pending/post-migration team = 0 legacy grants
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn legacy_team_migration_idempotent_zero_second_run_and_preserves_read_parity_across_3x2_sample(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let actors = seed_workspace(&su, "mig").await;
    let team_a = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let team_b = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let personal = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Personal).await;
    let pending = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Pending).await;

    let ch1 = seed_channel(
        &su,
        actors.ws,
        "public",
        Some("mig-ch1"),
        false,
        actors.owner.id,
    )
    .await;
    let ch2 = seed_channel(
        &su,
        actors.ws,
        "public",
        Some("mig-ch2"),
        false,
        actors.owner.id,
    )
    .await;
    let ch3 = seed_channel(
        &su,
        actors.ws,
        "private",
        Some("mig-ch3"),
        false,
        actors.owner.id,
    )
    .await;
    let dm = seed_channel(&su, actors.ws, "dm", None, false, actors.owner.id).await;

    let channels = [ch1, ch2, ch3];
    let t0 = Utc::now() - Duration::hours(2);
    for (idx, &ch) in channels.iter().enumerate() {
        seed_membership(&su, actors.ws, ch, actors.owner.id, "owner").await;
        seed_membership(&su, actors.ws, ch, team_a, "member").await;
        seed_membership(&su, actors.ws, ch, team_b, "member").await;
        seed_membership(&su, actors.ws, ch, personal, "member").await;
        seed_membership(&su, actors.ws, ch, pending, "member").await;
        seed_message(
            &su,
            actors.ws,
            ch,
            actors.owner.id,
            &format!("legacy-msg-{idx}-a"),
            None,
            t0 + Duration::minutes(idx as i64),
        )
        .await;
        seed_message(
            &su,
            actors.ws,
            ch,
            actors.owner.id,
            &format!("legacy-msg-{idx}-b"),
            None,
            t0 + Duration::minutes(idx as i64 + 10),
        )
        .await;
    }
    // DM seat must never get a channel read grant.
    seed_membership(&su, actors.ws, dm, actors.owner.id, "member").await;
    seed_membership(&su, actors.ws, dm, team_a, "member").await;

    let base = start_server(app.clone(), true).await;
    let http = reqwest::Client::new();
    let owner_token = common::login(&http, &base, actors.ws, &actors.owner.email).await;
    let team_a_token = bearer_for_agent(&su, actors.ws, team_a).await;
    let team_b_token = bearer_for_agent(&su, actors.ws, team_b).await;

    // Pre-migration read snapshots across 3 channels x 2 team agents. Taken from a server whose
    // access layer is still off: the legacy team seats read everything before the layer existed,
    // and the R31 migration must keep exactly that (#7437: with the layer on, a seat without a
    // stored row now starts at tier 1 on the REST reads too, so the legacy state is the off one).
    let base_legacy = start_server(app.clone(), false).await;
    let mut before_reads = Vec::new();
    for &ch in &channels {
        before_reads.push((
            ch,
            team_a,
            read_channel_messages_snapshot(&http, &base_legacy, actors.ws, ch, &team_a_token).await,
        ));
        before_reads.push((
            ch,
            team_b,
            read_channel_messages_snapshot(&http, &base_legacy, actors.ws, ch, &team_b_token).await,
        ));
    }

    // First migration run -> exactly 3 x 2 = 6 legacy team grants.
    let ws = actors.ws;
    let first_run = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { migrate_workspace_agent_channel_read_grants_in_tx(conn, ws).await })
    })
    .await
    .expect("first migration run");
    assert_eq!(first_run, 6, "3 channels x 2 team agents = 6 legacy grants");

    let snapshot_after_first: Vec<(Uuid, String, i64, i64)> = sqlx::query(
        "SELECT id, tier, \
                floor(extract(epoch from approved_at) * 1000000)::bigint AS approved_us, \
                floor(extract(epoch from updated_at) * 1000000)::bigint AS updated_us \
           FROM agent_channel_read_grant \
          WHERE workspace_id = $1 \
          ORDER BY id",
    )
    .bind(actors.ws)
    .fetch_all(&su)
    .await
    .expect("snapshot grants after first run")
    .into_iter()
    .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
    .collect();
    assert_eq!(snapshot_after_first.len(), 6);

    // Second migration run -> 0 rows changed, exact rows preserved.
    let second_run = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { migrate_workspace_agent_channel_read_grants_in_tx(conn, ws).await })
    })
    .await
    .expect("second migration run");
    assert_eq!(second_run, 0, "second migration run must change 0 rows");

    let snapshot_after_second: Vec<(Uuid, String, i64, i64)> = sqlx::query(
        "SELECT id, tier, \
                floor(extract(epoch from approved_at) * 1000000)::bigint AS approved_us, \
                floor(extract(epoch from updated_at) * 1000000)::bigint AS updated_us \
           FROM agent_channel_read_grant \
          WHERE workspace_id = $1 \
          ORDER BY id",
    )
    .bind(actors.ws)
    .fetch_all(&su)
    .await
    .expect("snapshot grants after second run")
    .into_iter()
    .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
    .collect();
    assert_eq!(snapshot_after_first, snapshot_after_second);

    // Verify 3x2 read parity and management tier ③ ('history') on all 6 pairs.
    for (ch, agent_id, before) in &before_reads {
        let tok = if *agent_id == team_a {
            &team_a_token
        } else {
            &team_b_token
        };
        let after = read_channel_messages_snapshot(&http, &base, actors.ws, *ch, tok).await;
        assert_eq!(
            after, *before,
            "read output diff must be 0 across pre/post migration for ch={ch} agent={agent_id}"
        );

        let url = format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent_id}/read-grant",
            actors.ws
        );
        let (st, body) = call_json(&http, Method::GET, &url, &owner_token, None).await;
        assert_eq!(st, StatusCode::OK, "GET read-grant failed: {body}");
        assert_eq!(body["effectiveTier"], "history");
        assert_eq!(body["grant"]["tier"], "history");
        assert_eq!(body["grant"]["grantSource"], "legacy_team_migration");
        assert!(body["grant"]["approvedByMemberId"].is_null());
    }

    // Existing personal agent & pending agent got 0 legacy grants; effective tier is ①.
    for (label, ag) in [("personal", personal), ("pending", pending)] {
        let url = format!(
            "{base}/v1/workspaces/{}/channels/{ch1}/agents/{ag}/read-grant",
            actors.ws
        );
        let (st, body) = call_json(&http, Method::GET, &url, &owner_token, None).await;
        assert_eq!(st, StatusCode::OK, "{label} GET failed: {body}");
        assert_eq!(body["effectiveTier"], "mention_thread");
        assert!(
            body["grant"].is_null(),
            "{label} seat must have 0 legacy migration grants"
        );
    }

    // New team agent seated AFTER migration (via membership-only add) gets 0 legacy grants,
    // even if the migration function is called again.
    let team_post = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let add_url = format!("{base}/v1/workspaces/{}/channels/{ch1}/members", actors.ws);
    let (add_st, add_body) = call_json(
        &http,
        Method::POST,
        &add_url,
        &owner_token,
        Some(&json!({"memberId": team_post})),
    )
    .await;
    assert_eq!(
        add_st,
        StatusCode::OK,
        "add post-mig team agent: {add_body}"
    );
    assert!(add_body.get("readGrant").is_none());

    let third_run = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { migrate_workspace_agent_channel_read_grants_in_tx(conn, ws).await })
    })
    .await
    .expect("third migration run");
    assert_eq!(
        third_run, 0,
        "post-migration team seat must get 0 legacy grants"
    );

    let post_url = format!(
        "{base}/v1/workspaces/{}/channels/{ch1}/agents/{team_post}/read-grant",
        actors.ws
    );
    let (post_st, post_body) = call_json(&http, Method::GET, &post_url, &owner_token, None).await;
    assert_eq!(post_st, StatusCode::OK);
    assert_eq!(post_body["effectiveTier"], "mention_thread");
    assert!(post_body["grant"].is_null());
}

// ===========================================================================
// 2. Verdict function boundary (2 messages around approved_at) + ③ -> ② downgrade
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn verdict_function_boundary_two_messages_and_tier_three_to_two_downgrade() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let actors = seed_workspace(&su, "verdict").await;
    let team = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let ch = seed_channel(
        &su,
        actors.ws,
        "public",
        Some("verdict-ch"),
        false,
        actors.owner.id,
    )
    .await;
    seed_membership(&su, actors.ws, ch, actors.owner.id, "owner").await;
    seed_membership(&su, actors.ws, ch, actors.channel_admin.id, "admin").await;

    let base = start_server(app.clone(), true).await;
    let http = reqwest::Client::new();
    let owner_token = common::login(&http, &base, actors.ws, &actors.owner.email).await;
    let ch_admin_token = common::login(&http, &base, actors.ws, &actors.channel_admin.email).await;

    // Direct add team agent at tier ③ ('history').
    let add_url = format!("{base}/v1/workspaces/{}/channels/{ch}/members", actors.ws);
    let (st, add_body) = call_json(
        &http,
        Method::POST,
        &add_url,
        &owner_token,
        Some(&json!({"memberId": team, "readTier": "history"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "direct add tier 3: {add_body}");

    let ws = actors.ws;
    let snap3 = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { load_channel_read_grant_state_in_tx(conn, ws, ch, team).await })
    })
    .await
    .expect("load grant state");
    let grant3 = snap3.live_grant.as_ref().expect("live tier 3 grant");
    let approved_at = grant3.approved_at;

    // Seed real DB messages: just before approved_at, just after approved_at,
    // a mention thread, and a sibling thread in the same channel.
    let before_id = seed_message(
        &su,
        actors.ws,
        ch,
        actors.owner.id,
        "just-before",
        None,
        approved_at - Duration::milliseconds(1),
    )
    .await;
    let after_id = seed_message(
        &su,
        actors.ws,
        ch,
        actors.owner.id,
        "just-after",
        None,
        approved_at + Duration::milliseconds(1),
    )
    .await;
    let reply_same_id = seed_message(
        &su,
        actors.ws,
        ch,
        actors.owner.id,
        "reply-same-thread",
        Some(before_id),
        approved_at + Duration::seconds(2),
    )
    .await;
    let other_root_id = seed_message(
        &su,
        actors.ws,
        ch,
        actors.owner.id,
        "other-thread-root",
        None,
        approved_at - Duration::seconds(30),
    )
    .await;
    let other_reply_id = seed_message(
        &su,
        actors.ws,
        ch,
        actors.owner.id,
        "other-thread-reply",
        Some(other_root_id),
        approved_at - Duration::seconds(10),
    )
    .await;

    let msg_before = ChannelMessageReadCandidate {
        channel_id: ch,
        message_id: before_id,
        root_id: None,
        created_at: approved_at - Duration::milliseconds(1),
    };
    let msg_after = ChannelMessageReadCandidate {
        channel_id: ch,
        message_id: after_id,
        root_id: None,
        created_at: approved_at + Duration::milliseconds(1),
    };
    let msg_reply_same = ChannelMessageReadCandidate {
        channel_id: ch,
        message_id: reply_same_id,
        root_id: Some(before_id),
        created_at: approved_at + Duration::seconds(2),
    };
    let msg_other_reply = ChannelMessageReadCandidate {
        channel_id: ch,
        message_id: other_reply_id,
        root_id: Some(other_root_id),
        created_at: approved_at - Duration::seconds(10),
    };

    // Tier ③ allows past messages.
    let eff3 = EffectiveChannelReadGrant::from_stored(Some(grant3));
    assert_eq!(
        can_agent_read_channel_message(ch, eff3, None, &msg_before),
        ChannelReadVerdict::Allow(ChannelReadAllowReason::FullChannelHistory)
    );

    // Downgrade ③ -> ② via channel admin; approved_at must stay identical.
    let patch_url = format!(
        "{base}/v1/workspaces/{}/channels/{ch}/agents/{team}/read-grant",
        actors.ws
    );
    let (pst, pbody) = call_json(
        &http,
        Method::PATCH,
        &patch_url,
        &ch_admin_token,
        Some(&json!({"tier": "since_approved"})),
    )
    .await;
    assert_eq!(pst, StatusCode::OK, "downgrade 3->2: {pbody}");
    assert_eq!(pbody["changed"], true);
    assert_eq!(pbody["effectiveTier"], "since_approved");

    let snap2 = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { load_channel_read_grant_state_in_tx(conn, ws, ch, team).await })
    })
    .await
    .expect("load downgraded grant");
    let grant2 = snap2.live_grant.as_ref().expect("live tier 2 grant");
    assert_eq!(
        grant2.approved_at, approved_at,
        "tier downgrade must never modify approved_at"
    );

    // Immediately after ③ -> ②, verdict function denies just-before and allows just-after.
    let eff2 = EffectiveChannelReadGrant::from_stored(Some(grant2));
    assert_eq!(
        can_agent_read_channel_message(ch, eff2, None, &msg_before),
        ChannelReadVerdict::Deny(ChannelReadDenyReason::BeforeApprovedAt)
    );
    assert_eq!(
        can_agent_read_channel_message(ch, eff2, None, &msg_after),
        ChannelReadVerdict::Allow(ChannelReadAllowReason::SinceApprovedWindow)
    );

    // Tier ① allows calling message + its thread, denies sibling thread.
    let mention_ctx = MentionThreadContext {
        channel_id: ch,
        trigger_message_id: before_id,
        thread_root_id: before_id,
    };
    let eff1 = EffectiveChannelReadGrant::DEFAULT_MENTION_THREAD;
    assert!(can_agent_read_channel_message(ch, eff1, Some(mention_ctx), &msg_before).is_allowed());
    assert!(
        can_agent_read_channel_message(ch, eff1, Some(mention_ctx), &msg_reply_same).is_allowed()
    );
    assert_eq!(
        can_agent_read_channel_message(ch, eff1, Some(mention_ctx), &msg_other_reply),
        ChannelReadVerdict::Deny(ChannelReadDenyReason::OutsideMentionThread)
    );
}

// ===========================================================================
// 3. R30 direct channel add with chosen tier: negative & positive controls + audit
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn direct_channel_add_with_chosen_tier_r30_authority_audit_and_refusals() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let actors = seed_workspace(&su, "r30").await;
    let team = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let personal = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Personal).await;
    let pending = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Pending).await;

    let pub_ch = seed_channel(
        &su,
        actors.ws,
        "public",
        Some("r30-pub"),
        false,
        actors.owner.id,
    )
    .await;
    let priv_ch = seed_channel(
        &su,
        actors.ws,
        "private",
        Some("r30-priv"),
        false,
        actors.owner.id,
    )
    .await;

    for ch in [pub_ch, priv_ch] {
        seed_membership(&su, actors.ws, ch, actors.admin_in_ch.id, "member").await;
        seed_membership(&su, actors.ws, ch, actors.channel_admin.id, "admin").await;
    }

    let base = start_server(app.clone(), true).await;
    let http = reqwest::Client::new();
    let ch_admin_tok = common::login(&http, &base, actors.ws, &actors.channel_admin.email).await;
    let ws_admin_in_tok = common::login(&http, &base, actors.ws, &actors.admin_in_ch.email).await;
    let ws_admin_out_tok =
        common::login(&http, &base, actors.ws, &actors.admin_outside.email).await;

    let pub_members_url = format!(
        "{base}/v1/workspaces/{}/channels/{pub_ch}/members",
        actors.ws
    );
    let priv_members_url = format!(
        "{base}/v1/workspaces/{}/channels/{priv_ch}/members",
        actors.ws
    );

    let audits_before = count_all_audits(&su, actors.ws).await;
    let outbox_before = count_outbox(&su, actors.ws).await;

    // Negative 1: channel-only admin cannot direct-add with readTier -> 403, 0 rows, 0 audit, 0 outbox.
    let (st, _) = call_json(
        &http,
        Method::POST,
        &pub_members_url,
        &ch_admin_tok,
        Some(&json!({"memberId": team, "readTier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(count_grants(&su, actors.ws).await, 0);
    assert_eq!(count_all_audits(&su, actors.ws).await, audits_before);
    assert_eq!(count_outbox(&su, actors.ws).await, outbox_before);

    // Negative 2: workspace admin outside public channel (while in-channel approver exists) -> 403.
    let (st, _) = call_json(
        &http,
        Method::POST,
        &pub_members_url,
        &ws_admin_out_tok,
        Some(&json!({"memberId": team, "readTier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Negative 3: workspace admin outside private channel -> 404 (no existence leak).
    let (st, _) = call_json(
        &http,
        Method::POST,
        &priv_members_url,
        &ws_admin_out_tok,
        Some(&json!({"memberId": team, "readTier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Negative 4: personal agent / pending agent / human target refused with 0 grants & 0 audits.
    let (st, body) = call_json(
        &http,
        Method::POST,
        &pub_members_url,
        &ws_admin_in_tok,
        Some(&json!({"memberId": personal, "readTier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(
        body["error"]["code"],
        CODE_PERSONAL_AGENT_DIRECT_GRANT_FORBIDDEN
    );

    let (st, body) = call_json(
        &http,
        Method::POST,
        &pub_members_url,
        &ws_admin_in_tok,
        Some(&json!({"memberId": pending, "readTier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(body["error"]["code"], CODE_CLASSIFICATION_PENDING);

    let (st, _) = call_json(
        &http,
        Method::POST,
        &pub_members_url,
        &ws_admin_in_tok,
        Some(&json!({"memberId": actors.member.id, "readTier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    assert_eq!(count_grants(&su, actors.ws).await, 0);
    assert_eq!(count_all_audits(&su, actors.ws).await, audits_before);
    assert_eq!(count_outbox(&su, actors.ws).await, outbox_before);

    // Positive: workspace admin seated in channel direct-adds team agent with chosen tier ->
    // 200 OK, exactly 1 grant with approver + timestamp, exactly 1 audit row.
    let (st, body) = call_json(
        &http,
        Method::POST,
        &pub_members_url,
        &ws_admin_in_tok,
        Some(&json!({"memberId": team, "readTier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "in-channel ws admin direct-add: {body}");
    assert_eq!(body["readGrant"]["tier"], "since_approved");
    assert_eq!(body["readGrant"]["grantSource"], "direct_channel_add");
    assert_eq!(
        body["readGrant"]["approvedByMemberId"],
        actors.admin_in_ch.id.to_string()
    );
    assert!(body["readGrant"]["approvedAtMs"].as_i64().unwrap_or(0) > 0);
    assert_eq!(count_grants(&su, actors.ws).await, 1);
    assert_eq!(
        count_audits(&su, actors.ws, AUDIT_CHANNEL_READ_GRANT_APPROVED).await,
        1
    );

    // Negative 5: re-posting with a wider tier for an already-seated/granted agent is refused (409).
    let (st, _) = call_json(
        &http,
        Method::POST,
        &pub_members_url,
        &ws_admin_in_tok,
        Some(&json!({"memberId": team, "readTier": "history"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(count_grants(&su, actors.ws).await, 1);
    assert_eq!(
        count_audits(&su, actors.ws, AUDIT_CHANNEL_READ_GRANT_APPROVED).await,
        1
    );
}

// ===========================================================================
// 4. R24 downgrade: 4 refusals, 2 approvals, approved_at immutability, DB guard
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn downgrade_authorization_four_refusals_two_approvals_immutability_and_audit() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let actors = seed_workspace(&su, "r24").await;
    let team = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;

    let ch_a = seed_channel(
        &su,
        actors.ws,
        "public",
        Some("r24-a"),
        false,
        actors.owner.id,
    )
    .await;
    let ch_b = seed_channel(
        &su,
        actors.ws,
        "public",
        Some("r24-b"),
        false,
        actors.owner.id,
    )
    .await;

    seed_membership(&su, actors.ws, ch_a, actors.admin_in_ch.id, "member").await;
    seed_membership(&su, actors.ws, ch_a, actors.channel_admin.id, "admin").await;
    seed_membership(
        &su,
        actors.ws,
        ch_a,
        actors.neighbor_channel_admin.id,
        "member",
    )
    .await;
    seed_membership(&su, actors.ws, ch_a, actors.member.id, "member").await;
    // Deliberately seed stale channel 'admin' role on guest to prove workspace guest is still refused.
    seed_membership(&su, actors.ws, ch_a, actors.guest.id, "admin").await;
    // Neighbor-channel admin is admin ONLY in ch_b.
    seed_membership(
        &su,
        actors.ws,
        ch_b,
        actors.neighbor_channel_admin.id,
        "admin",
    )
    .await;

    let base = start_server(app.clone(), true).await;
    let http = reqwest::Client::new();
    let ws_admin_in_tok = common::login(&http, &base, actors.ws, &actors.admin_in_ch.email).await;
    let ch_admin_tok = common::login(&http, &base, actors.ws, &actors.channel_admin.email).await;
    let neighbor_tok = common::login(
        &http,
        &base,
        actors.ws,
        &actors.neighbor_channel_admin.email,
    )
    .await;
    let member_tok = common::login(&http, &base, actors.ws, &actors.member.email).await;
    let guest_tok = common::login(&http, &base, actors.ws, &actors.guest.email).await;
    let agent_tok = bearer_for_agent(&su, actors.ws, team).await;

    // Seed initial tier ③ grant via direct add.
    let add_url = format!("{base}/v1/workspaces/{}/channels/{ch_a}/members", actors.ws);
    let (st, add_body) = call_json(
        &http,
        Method::POST,
        &add_url,
        &ws_admin_in_tok,
        Some(&json!({"memberId": team, "readTier": "history"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "seed tier 3: {add_body}");
    let grant_id: Uuid =
        Uuid::parse_str(add_body["readGrant"]["id"].as_str().expect("id")).unwrap();
    let original_approved_ms = add_body["readGrant"]["approvedAtMs"].as_i64().expect("ms");

    let patch_url = format!(
        "{base}/v1/workspaces/{}/channels/{ch_a}/agents/{team}/read-grant",
        actors.ws
    );
    let audits_before = count_all_audits(&su, actors.ws).await;
    let outbox_before = count_outbox(&su, actors.ws).await;

    // Four required refusals: member, neighbor-channel admin, guest, agent itself.
    for (label, tok) in [
        ("ordinary member", member_tok.as_str()),
        ("neighbor channel admin", neighbor_tok.as_str()),
        ("workspace guest", guest_tok.as_str()),
        ("agent itself", agent_tok.as_str()),
    ] {
        let (st, body) = call_json(
            &http,
            Method::PATCH,
            &patch_url,
            tok,
            Some(&json!({"tier": "since_approved"})),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{label} must be refused 403, got {st}: {body}"
        );
    }
    assert_eq!(count_all_audits(&su, actors.ws).await, audits_before);
    assert_eq!(count_outbox(&su, actors.ws).await, outbox_before);

    let tier_now: String = sqlx::query_scalar(
        "SELECT tier FROM agent_channel_read_grant WHERE workspace_id = $1 AND id = $2",
    )
    .bind(actors.ws)
    .bind(grant_id)
    .fetch_one(&su)
    .await
    .expect("tier unchanged");
    assert_eq!(tier_now, "history");

    // Positive 1: this channel's admin downgrades ③ -> ②.
    let (st, body) = call_json(
        &http,
        Method::PATCH,
        &patch_url,
        &ch_admin_tok,
        Some(&json!({"tier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "channel admin downgrade: {body}");
    assert_eq!(body["changed"], true);
    assert_eq!(body["previousTier"], "history");
    assert_eq!(body["effectiveTier"], "since_approved");
    assert_eq!(body["grant"]["approvedAtMs"], original_approved_ms);
    assert_eq!(
        count_audits(&su, actors.ws, AUDIT_CHANNEL_READ_GRANT_DOWNGRADED).await,
        1
    );

    // Positive 2: workspace admin seated in the channel downgrades ② -> ①.
    let (st, body) = call_json(
        &http,
        Method::PATCH,
        &patch_url,
        &ws_admin_in_tok,
        Some(&json!({"tier": "mention_thread"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "in-channel ws admin downgrade: {body}");
    assert_eq!(body["changed"], true);
    assert_eq!(body["previousTier"], "since_approved");
    assert_eq!(body["effectiveTier"], "mention_thread");
    assert_eq!(body["grant"]["approvedAtMs"], original_approved_ms);
    assert_eq!(
        count_audits(&su, actors.ws, AUDIT_CHANNEL_READ_GRANT_DOWNGRADED).await,
        2
    );

    // Widening ① -> ② via PATCH is refused 409 with 0 audit.
    let (st, body) = call_json(
        &http,
        Method::PATCH,
        &patch_url,
        &ws_admin_in_tok,
        Some(&json!({"tier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(body["error"]["code"], CODE_READ_TIER_UPGRADE_NOT_ALLOWED);
    assert_eq!(
        count_audits(&su, actors.ws, AUDIT_CHANNEL_READ_GRANT_DOWNGRADED).await,
        2
    );

    // DB trigger enforces approved_at immutability and forbids UPDATE widening directly.
    let ws = actors.ws;
    let ts_err = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE agent_channel_read_grant SET approved_at = now() + interval '1 hour' \
                  WHERE workspace_id = $1 AND id = $2",
            )
            .bind(ws)
            .bind(grant_id)
            .execute(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect_err("DB trigger must reject approved_at mutation");
    assert!(
        format!("{ts_err:?}").contains("23514"),
        "expected SQLSTATE 23514 for approved_at mutation, got {ts_err:?}"
    );

    let widen_err = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE agent_channel_read_grant SET tier = 'history' \
                  WHERE workspace_id = $1 AND id = $2",
            )
            .bind(ws)
            .bind(grant_id)
            .execute(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect_err("DB trigger must reject UPDATE tier widening");
    assert!(
        format!("{widen_err:?}").contains("23514"),
        "expected SQLSTATE 23514 for UPDATE tier widening, got {widen_err:?}"
    );
}

// ===========================================================================
// 5. Archived channel: 0 new grants, 0 upgrades, downgrade succeeds
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn archived_channel_blocks_new_grants_and_upgrades_but_allows_downgrade() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let actors = seed_workspace(&su, "arch").await;
    let team_existing = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let team_new = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;

    let ch = seed_channel(
        &su,
        actors.ws,
        "public",
        Some("arch-ch"),
        false,
        actors.owner.id,
    )
    .await;
    seed_membership(&su, actors.ws, ch, actors.admin_in_ch.id, "member").await;
    seed_membership(&su, actors.ws, ch, actors.channel_admin.id, "admin").await;

    let base = start_server(app.clone(), true).await;
    let http = reqwest::Client::new();
    let ws_admin_in_tok = common::login(&http, &base, actors.ws, &actors.admin_in_ch.email).await;
    let ch_admin_tok = common::login(&http, &base, actors.ws, &actors.channel_admin.email).await;

    // Grant tier ③ while live, then archive the channel.
    let add_url = format!("{base}/v1/workspaces/{}/channels/{ch}/members", actors.ws);
    let (st, add_body) = call_json(
        &http,
        Method::POST,
        &add_url,
        &ws_admin_in_tok,
        Some(&json!({"memberId": team_existing, "readTier": "history"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "seed live grant: {add_body}");
    let original_approved_ms = add_body["readGrant"]["approvedAtMs"].as_i64().unwrap();

    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(actors.ws)
        .bind(ch)
        .execute(&su)
        .await
        .expect("archive channel");

    let audits_before = count_all_audits(&su, actors.ws).await;

    // New grant on archived channel -> 409 channel_archived, 0 rows, 0 audits.
    let (st, body) = call_json(
        &http,
        Method::POST,
        &add_url,
        &ws_admin_in_tok,
        Some(&json!({"memberId": team_new, "readTier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(body["error"]["code"], CODE_CHANNEL_ARCHIVED);
    assert_eq!(count_grants(&su, actors.ws).await, 1);
    assert_eq!(count_all_audits(&su, actors.ws).await, audits_before);

    // Upgrade attempt for ungranted agent on archived channel -> 409 channel_archived, 0 audits.
    let new_patch_url = format!(
        "{base}/v1/workspaces/{}/channels/{ch}/agents/{team_new}/read-grant",
        actors.ws
    );
    let (st, body) = call_json(
        &http,
        Method::PATCH,
        &new_patch_url,
        &ch_admin_tok,
        Some(&json!({"tier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(body["error"]["code"], CODE_CHANNEL_ARCHIVED);
    assert_eq!(count_all_audits(&su, actors.ws).await, audits_before);

    // Downgrade ③ -> ② on archived channel succeeds, keeps approved_at, writes 1 audit.
    let existing_patch_url = format!(
        "{base}/v1/workspaces/{}/channels/{ch}/agents/{team_existing}/read-grant",
        actors.ws
    );
    let (st, body) = call_json(
        &http,
        Method::PATCH,
        &existing_patch_url,
        &ch_admin_tok,
        Some(&json!({"tier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "downgrade on archived channel: {body}");
    assert_eq!(body["changed"], true);
    assert_eq!(body["effectiveTier"], "since_approved");
    assert_eq!(body["grant"]["approvedAtMs"], original_approved_ms);
    assert_eq!(
        count_audits(&su, actors.ws, AUDIT_CHANNEL_READ_GRANT_DOWNGRADED).await,
        1
    );
}

// ===========================================================================
// 6. Switch off: 0 new grants/upgrades, stored tier & revocation preserved,
//    existing read output unchanged
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn switch_off_blocks_new_grants_and_upgrades_preserves_state_and_keeps_reads_identical() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let actors = seed_workspace(&su, "sw").await;
    let team_live = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let team_revoked = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let team_fresh = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;

    let ch = seed_channel(
        &su,
        actors.ws,
        "public",
        Some("sw-ch"),
        false,
        actors.owner.id,
    )
    .await;
    seed_membership(&su, actors.ws, ch, actors.owner.id, "owner").await;
    seed_membership(&su, actors.ws, ch, team_live, "member").await;
    seed_message(
        &su,
        actors.ws,
        ch,
        actors.owner.id,
        "before-switch-message",
        None,
        Utc::now() - Duration::minutes(10),
    )
    .await;

    let team_live_tok = bearer_for_agent(&su, actors.ws, team_live).await;

    // 1) Baseline read while switch is OFF (before ever enabling).
    let base_off_before = start_server(app.clone(), false).await;
    let http = reqwest::Client::new();
    let baseline_read =
        read_channel_messages_snapshot(&http, &base_off_before, actors.ws, ch, &team_live_tok)
            .await;
    assert_eq!(baseline_read.len(), 1);

    // 2) Turn switch ON, record one live grant (downgraded to ②) and one revoked grant.
    let base_on = start_server(app.clone(), true).await;
    let owner_tok_on = common::login(&http, &base_on, actors.ws, &actors.owner.email).await;
    let ws = actors.ws;
    // Migrate existing team_live to ③ then downgrade to ②.
    let migrated = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { migrate_workspace_agent_channel_read_grants_in_tx(conn, ws).await })
    })
    .await
    .expect("migrate");
    assert_eq!(migrated, 1);

    let live_grant_url_on = format!(
        "{base_on}/v1/workspaces/{}/channels/{ch}/agents/{team_live}/read-grant",
        actors.ws
    );
    let (st, _) = call_json(
        &http,
        Method::PATCH,
        &live_grant_url_on,
        &owner_tok_on,
        Some(&json!({"tier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Direct-add team_revoked at ③ then stamp revocation in DB.
    let add_url_on = format!(
        "{base_on}/v1/workspaces/{}/channels/{ch}/members",
        actors.ws
    );
    let (st, add_rev) = call_json(
        &http,
        Method::POST,
        &add_url_on,
        &owner_tok_on,
        Some(&json!({"memberId": team_revoked, "readTier": "history"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let revoked_grant_id =
        Uuid::parse_str(add_rev["readGrant"]["id"].as_str().expect("rev grant id")).unwrap();
    sqlx::query(
        "UPDATE agent_channel_read_grant \
            SET revoked_by_member_id = $3, revoked_at = clock_timestamp() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(actors.ws)
    .bind(revoked_grant_id)
    .bind(actors.owner.id)
    .execute(&su)
    .await
    .expect("stamp revocation");

    // 3) Turn switch OFF again: new grants and upgrades are 0, stored state stays intact,
    //    and existing reads match pre-enable baseline.
    let base_off_after = start_server(app.clone(), false).await;
    let owner_tok_off = common::login(&http, &base_off_after, actors.ws, &actors.owner.email).await;
    let grants_before = count_grants(&su, actors.ws).await;
    let audits_before = count_all_audits(&su, actors.ws).await;

    let add_url_off = format!(
        "{base_off_after}/v1/workspaces/{}/channels/{ch}/members",
        actors.ws
    );
    let (st, body) = call_json(
        &http,
        Method::POST,
        &add_url_off,
        &owner_tok_off,
        Some(&json!({"memberId": team_fresh, "readTier": "since_approved"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(body["error"]["code"], CODE_CHANNEL_ACCESS_LAYER_DISABLED);

    let live_url_off = format!(
        "{base_off_after}/v1/workspaces/{}/channels/{ch}/agents/{team_live}/read-grant",
        actors.ws
    );
    let (st, body) = call_json(
        &http,
        Method::PATCH,
        &live_url_off,
        &owner_tok_off,
        Some(&json!({"tier": "history"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(body["error"]["code"], CODE_CHANNEL_ACCESS_LAYER_DISABLED);

    assert_eq!(count_grants(&su, actors.ws).await, grants_before);
    assert_eq!(count_all_audits(&su, actors.ws).await, audits_before);

    // Stored tier (②) and revocation timestamp are preserved while switch is off.
    let (st, body) = call_json(&http, Method::GET, &live_url_off, &owner_tok_off, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["effectiveTier"], "since_approved");
    assert_eq!(body["grant"]["tier"], "since_approved");

    let rev_url_off = format!(
        "{base_off_after}/v1/workspaces/{}/channels/{ch}/agents/{team_revoked}/read-grant",
        actors.ws
    );
    let (st, body) = call_json(&http, Method::GET, &rev_url_off, &owner_tok_off, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["effectiveTier"], "mention_thread");
    assert!(body["grant"].is_null());
    assert!(
        body["lastRevokedAtMs"].as_i64().unwrap_or(0) > 0,
        "revocation timestamp must remain preserved while switch is off"
    );

    // A live stored row is enforced as stored whatever the switch says (ADR-0229 D3, same as the
    // Agent Port): the seat stored at tier 2 reads only what came after its approval, so the
    // pre-switch message the baseline saw stays hidden on the REST read too (#7437). The switch
    // being off must not widen it back to the baseline.
    let off_after_read =
        read_channel_messages_snapshot(&http, &base_off_after, actors.ws, ch, &team_live_tok).await;
    assert_eq!(
        baseline_read.len(),
        1,
        "baseline read before any switch/row"
    );
    assert!(
        off_after_read.is_empty(),
        "stored tier 2 stays enforced with the switch off: {off_after_read:?}"
    );
}

// ===========================================================================
// 7. Two workspaces RLS isolation (0 cross-tenant rows) + 0 new BYPASSRLS roles
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn two_workspaces_rls_isolation_zero_cross_tenant_rows_and_zero_new_bypassrls() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let ws_a = seed_workspace(&su, "rls-a").await;
    let ws_b = seed_workspace(&su, "rls-b").await;

    let ag_a = seed_agent(&su, ws_a.ws, ws_a.owner.id, SeedAgentKind::Team).await;
    let ag_b = seed_agent(&su, ws_b.ws, ws_b.owner.id, SeedAgentKind::Team).await;
    let ch_a = seed_channel(
        &su,
        ws_a.ws,
        "public",
        Some("rls-a-ch"),
        false,
        ws_a.owner.id,
    )
    .await;
    let ch_b = seed_channel(
        &su,
        ws_b.ws,
        "public",
        Some("rls-b-ch"),
        false,
        ws_b.owner.id,
    )
    .await;
    seed_membership(&su, ws_a.ws, ch_a, ag_a, "member").await;
    seed_membership(&su, ws_b.ws, ch_b, ag_b, "member").await;

    let a_id = ws_a.ws;
    let b_id = ws_b.ws;

    // Migrate A only -> B must remain untouched (0 rows).
    let inserted_a = with_tenant_tx(&app, a_id, move |conn| {
        Box::pin(async move { migrate_workspace_agent_channel_read_grants_in_tx(conn, a_id).await })
    })
    .await
    .expect("migrate A");
    assert_eq!(inserted_a, 1);
    assert_eq!(count_grants(&su, b_id).await, 0);

    // Migrate B -> 1 row in B.
    let inserted_b = with_tenant_tx(&app, b_id, move |conn| {
        Box::pin(async move { migrate_workspace_agent_channel_read_grants_in_tx(conn, b_id).await })
    })
    .await
    .expect("migrate B");
    assert_eq!(inserted_b, 1);

    // Without app.workspace_id, momo_app sees 0 rows in both tables.
    let no_ctx_grants: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM agent_channel_read_grant")
            .fetch_one(&app)
            .await
            .expect("select without context");
    assert_eq!(no_ctx_grants, 0);
    let no_ctx_mig: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM agent_channel_read_migration")
            .fetch_one(&app)
            .await
            .expect("select migration without context");
    assert_eq!(no_ctx_mig, 0);

    // Inside workspace A context, workspace B rows are 0 (and A's own row is 1 — positive control).
    let (own_a, seen_b_from_a, mig_b_from_a): (i64, i64, i64) =
        with_tenant_tx(&app, a_id, move |conn| {
            Box::pin(async move {
                let own_a: i64 = sqlx::query_scalar(
                    "SELECT count(*)::bigint FROM agent_channel_read_grant WHERE workspace_id = $1",
                )
                .bind(a_id)
                .fetch_one(&mut *conn)
                .await?;
                let seen_b: i64 = sqlx::query_scalar(
                    "SELECT count(*)::bigint FROM agent_channel_read_grant WHERE workspace_id = $1",
                )
                .bind(b_id)
                .fetch_one(&mut *conn)
                .await?;
                let mig_b: i64 = sqlx::query_scalar(
                    "SELECT count(*)::bigint FROM agent_channel_read_migration WHERE workspace_id = $1",
                )
                .bind(b_id)
                .fetch_one(&mut *conn)
                .await?;
                Ok((own_a, seen_b, mig_b))
            })
        })
        .await
        .expect("cross-workspace select");
    assert_eq!(own_a, 1, "positive control: A sees its own grant");
    assert_eq!(seen_b_from_a, 0, "A must see 0 grant rows from B");
    assert_eq!(mig_b_from_a, 0, "A must see 0 migration rows from B");

    // Cross-workspace INSERT under A's context targeting B is rejected by RLS WITH CHECK.
    let cross_insert = with_tenant_tx(&app, a_id, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO agent_channel_read_grant \
                   (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
                 VALUES ($1, $2, $3, 'since_approved', 'direct_channel_add', $4)",
            )
            .bind(b_id)
            .bind(ch_b)
            .bind(ag_b)
            .bind(ws_b.owner.id)
            .execute(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await;
    assert!(
        cross_insert.is_err(),
        "RLS WITH CHECK must refuse cross-tenant INSERT"
    );

    // RLS ENABLE + FORCE + ws_isolation on both tables, and 0 new BYPASSRLS roles.
    for tbl in ["agent_channel_read_grant", "agent_channel_read_migration"] {
        let (rls, force, has_pol): (bool, bool, bool) = sqlx::query_as(
            "SELECT c.relrowsecurity, c.relforcerowsecurity, \
                    EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'ws_isolation') \
               FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
              WHERE n.nspname = 'public' AND c.relname = $1",
        )
        .bind(tbl)
        .fetch_one(&su)
        .await
        .expect("check RLS metadata");
        assert!(
            rls && force && has_pol,
            "{tbl} must have RLS+FORCE+ws_isolation"
        );
    }

    let unexpected_bypass: Vec<String> = sqlx::query_scalar(
        "SELECT rolname::text FROM pg_roles \
          WHERE rolbypassrls AND NOT rolsuper \
            AND rolname NOT IN ('momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin') \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("scan bypassrls roles");
    assert!(
        unexpected_bypass.is_empty(),
        "0 new BYPASSRLS roles allowed, found: {unexpected_bypass:?}"
    );
}
