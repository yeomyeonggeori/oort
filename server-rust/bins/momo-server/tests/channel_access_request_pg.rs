//! #7663 (ADR-0229 R23 · R24 · D3) — in-channel access request cards,
//! approval/decline authority & concurrency, out-of-channel fallback redaction,
//! post-decline agent cooldown, execution-place-moved-outside alert, archived
//! channels, switch-off preservation, and cross-workspace RLS on PostgreSQL 18.
//!
//! `#[ignore]` — needs an isolated PostgreSQL 18 with every migration
//! (including the `agent_channel_access_request` migration) and `bootstrap_roles.sql`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:27663/momo \
//!   cargo test -p momo-server --test channel_access_request_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```

mod common;

use chrono::{DateTime, Duration, Utc};
use common::{serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent::{
    ACCESS_NOTIF_KIND_EXECUTION_MOVED_OUTSIDE, ACCESS_NOTIF_KIND_FALLBACK_DECISION,
    AUDIT_CHANNEL_ACCESS_REQUEST_APPROVED, AUDIT_CHANNEL_ACCESS_REQUEST_CREATED,
    AUDIT_CHANNEL_ACCESS_REQUEST_DECLINED, CHANNEL_ACCESS_REQUEST_CARD_SOURCE,
    CODE_ACCESS_REQUEST_ALREADY_DECIDED, CODE_ACCESS_REQUEST_DECLINED_REQUIRES_HUMAN,
    CODE_AGENT_NOT_CALLABLE_IN_CHANNEL, CODE_AGENT_NOT_IN_CHANNEL,
    CODE_CHANNEL_ACCESS_LAYER_DISABLED, CODE_CHANNEL_ARCHIVED,
};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{cent_channel, mention_id_token, read_state_channel};
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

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
    let slug = format!("car-{hint}-{}", &ws.simple().to_string()[..8]);
    let name = format!("Channel Access Req {hint}");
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
    PersonalOwnerKey,
    PersonalConvertibleSub,
}

async fn seed_agent(su: &PgPool, ws: Uuid, owner: Uuid, kind: SeedAgentKind) -> (Uuid, String) {
    let agent = Uuid::new_v4();
    let handle = format!("ag{}", &agent.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $4)",
    )
    .bind(agent)
    .bind(ws)
    .bind(format!("Bot-{handle}"))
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
                 VALUES ($1, $2, 'gpt-4.1', 'https://gateway.invalid/v1', 2, 50, \
                         $3, 'team', 'classified', 'team_registration', now(), $3)",
            )
            .bind(agent)
            .bind(ws)
            .bind(owner)
            .execute(su)
            .await
            .expect("seed team agent");
        }
        SeedAgentKind::PersonalOwnerKey => {
            sqlx::query(
                "INSERT INTO agent \
                   (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, \
                    owner_human_id, invocation_scope, uses_owner_key, classification, \
                    classification_status, classification_source, classified_at, \
                    registered_by_member_id) \
                 VALUES ($1, $2, 'gpt-4.1', 'https://gateway.invalid/v1', 2, 50, \
                         $3, 'owner_only', true, 'personal', 'classified', 'self_registration', \
                         now(), $3)",
            )
            .bind(agent)
            .bind(ws)
            .bind(owner)
            .execute(su)
            .await
            .expect("seed personal owner-key agent");
        }
        SeedAgentKind::PersonalConvertibleSub => {
            sqlx::query(
                "INSERT INTO agent \
                   (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, \
                    owner_human_id, invocation_scope, subscription_harness, personal_agent, \
                    uses_owner_key, classification, classification_status, classification_source, \
                    classified_at, registered_by_member_id) \
                 VALUES ($1, $2, 'gpt-4.1', 'https://gateway.invalid/v1', 2, 50, \
                         $3, 'owner_only', 'codex', false, false, 'personal', 'classified', \
                         'self_registration', now(), $3)",
            )
            .bind(agent)
            .bind(ws)
            .bind(owner)
            .execute(su)
            .await
            .expect("seed convertible subscription agent");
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

    (agent, handle)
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
                 ARRAY['messages:write','messages:read','agent:runs:callback']::text[], 'car-test')",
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
    name: &str,
    archived: bool,
    creator: Uuid,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by, archived_at, browse_listed) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, CASE WHEN $6 THEN now() ELSE NULL END, \
                 ($3::channel_kind = 'public'))",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(name)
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

#[allow(clippy::too_many_arguments)]
async fn seed_message_at(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    author: Uuid,
    body: &str,
    root_id: Option<Uuid>,
    props: Value,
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
            type, body, props, root_id, client_msg_id, created_at) \
         VALUES ($1, $2, $3, $4, $5, 0, $6, 'text', $7, $8, $9, $10, $11)",
    )
    .bind(id)
    .bind(ws)
    .bind(ch)
    .bind(seq)
    .bind(created_at.timestamp_millis())
    .bind(author)
    .bind(body)
    .bind(props)
    .bind(root_id)
    .bind(Uuid::new_v4())
    .bind(created_at)
    .execute(su)
    .await
    .expect("seed message");
    id
}

async fn seed_active_run(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    agent: Uuid,
    trigger_message: Uuid,
) -> Uuid {
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, channel_id, agent_member_id, \
                                trigger_message_id, status, input) \
         VALUES ($1, $2, $3, $4, $5, 'running'::run_status, '{}'::jsonb)",
    )
    .bind(run_id)
    .bind(ws)
    .bind(ch)
    .bind(agent)
    .bind(trigger_message)
    .execute(su)
    .await
    .expect("seed active agent_run");
    run_id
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

async fn login(client: &reqwest::Client, base: &str, ws: Uuid, human: &Human) -> String {
    let resp = client
        .post(format!("{base}/v1/auth/login"))
        .json(&json!({
            "workspace": ws.to_string(),
            "email": human.email,
            "password": TEST_PASSWORD,
        }))
        .send()
        .await
        .expect("login");
    assert_eq!(resp.status(), StatusCode::OK, "login failed");
    let body: Value = resp.json().await.expect("login json");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

async fn api(
    client: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = client.request(method, url).bearer_auth(token);
    if let Some(payload) = body {
        req = req.json(&payload);
    }
    let resp = req.send().await.expect("http send");
    let status = resp.status();
    let text = resp.text().await.expect("http body");
    let json = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
    (status, json)
}

async fn count_table(su: &PgPool, table: &str, ws: Uuid) -> i64 {
    let sql = format!("SELECT count(*)::bigint FROM {table} WHERE workspace_id = $1");
    sqlx::query_scalar(&sql)
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("count table")
}

async fn count_audits(su: &PgPool, ws: Uuid, action: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(ws)
    .bind(action)
    .fetch_one(su)
    .await
    .expect("count audits")
}

async fn agent_visible_message_ids(
    client: &reqwest::Client,
    base: &str,
    ws: Uuid,
    ch: Uuid,
    agent_token: &str,
) -> Vec<String> {
    let (status, body) = api(
        client,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"),
        agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "agent history read failed: {body}");
    body["messages"]
        .as_array()
        .expect("messages array")
        .iter()
        .filter_map(|m| m["id"].as_str().map(str::to_string))
        .collect()
}

// ---------------------------------------------------------------------------
// AC1 & AC2: Pending request never widens read scope; approved tiers enforce
// tier ① other-thread denial and tier ② pre-approval denial.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 with agent_channel_access_request migration"]
async fn ac1_and_ac2_pending_request_never_widens_read_and_approved_tiers_enforce_boundaries() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    let actors = seed_workspace(&su, "ac12").await;
    let ch = seed_channel(&su, actors.ws, "public", "eng-ac12", false, actors.owner.id).await;
    let (agent, handle) = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    seed_membership(&su, actors.ws, ch, actors.channel_admin.id, "admin").await;
    seed_membership(&su, actors.ws, ch, actors.member.id, "member").await;
    seed_membership(&su, actors.ws, ch, agent, "member").await;

    let agent_token = bearer_for_agent(&su, actors.ws, agent).await;
    let member_token = login(&client, &base, actors.ws, &actors.member).await;
    let ch_admin_token = login(&client, &base, actors.ws, &actors.channel_admin).await;

    let db_now: DateTime<Utc> = sqlx::query_scalar("SELECT now()")
        .fetch_one(&su)
        .await
        .expect("db now");
    let m_old = seed_message_at(
        &su,
        actors.ws,
        ch,
        actors.member.id,
        "old-history-line",
        None,
        json!({}),
        db_now - Duration::minutes(30),
    )
    .await;
    let m_other_root = seed_message_at(
        &su,
        actors.ws,
        ch,
        actors.member.id,
        "other-thread-root",
        None,
        json!({}),
        db_now - Duration::minutes(20),
    )
    .await;
    let m_other_reply = seed_message_at(
        &su,
        actors.ws,
        ch,
        actors.member.id,
        "other-thread-reply",
        Some(m_other_root),
        json!({}),
        db_now - Duration::minutes(19),
    )
    .await;
    let m_mention = seed_message_at(
        &su,
        actors.ws,
        ch,
        actors.member.id,
        &format!("hello @{handle} please help"),
        None,
        json!({ "mention_member_ids": [mention_id_token(agent)] }),
        db_now - Duration::minutes(10),
    )
    .await;
    let m_mention_reply = seed_message_at(
        &su,
        actors.ws,
        ch,
        actors.member.id,
        "reply in calling thread",
        Some(m_mention),
        json!({}),
        db_now - Duration::minutes(9),
    )
    .await;
    let m_just_before = seed_message_at(
        &su,
        actors.ws,
        ch,
        actors.member.id,
        "just-before-approval",
        None,
        json!({}),
        db_now - Duration::seconds(2),
    )
    .await;

    // Register a valid agent run triggered by `m_mention` so tier ① recognizes the calling thread.
    seed_active_run(&su, actors.ws, ch, agent, m_mention).await;

    // 1. Before any request: tier ① sees ONLY calling thread (0 other-thread messages, AC2 ①).
    let before_req = agent_visible_message_ids(&client, &base, actors.ws, ch, &agent_token).await;
    assert!(before_req.contains(&m_mention.to_string()));
    assert!(before_req.contains(&m_mention_reply.to_string()));
    assert!(!before_req.contains(&m_old.to_string()));
    assert!(!before_req.contains(&m_other_root.to_string()));
    assert!(!before_req.contains(&m_other_reply.to_string()));
    assert!(!before_req.contains(&m_just_before.to_string()));

    // 2. Request tier ② (`since_approved`): while pending, read scope change is 0 (AC1).
    let (status, created_two) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent}/access-requests",
            actors.ws
        ),
        &member_token,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create tier 2 req: {created_two}"
    );
    let req_two_id = created_two["request"]["id"].as_str().expect("req id");
    assert_eq!(
        count_table(&su, "agent_channel_read_grant", actors.ws).await,
        0,
        "pending request must create 0 grants"
    );

    let while_pending =
        agent_visible_message_ids(&client, &base, actors.ws, ch, &agent_token).await;
    assert_eq!(
        while_pending, before_req,
        "AC1: pending request must cause 0 change in read scope"
    );

    // 3. Approve tier ②: post a message after approval; verify tier ② allows post-approval
    // and calling thread while STILL denying `m_just_before` and other-thread pre-approval (AC2 ②).
    let (status, approved_two) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{req_two_id}/decision",
            actors.ws
        ),
        &ch_admin_token,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "approve tier 2: {approved_two}");
    assert_eq!(approved_two["changed"], json!(true));
    assert_eq!(approved_two["grant"]["tier"], json!("since_approved"));
    let approved_two_ms = approved_two["grant"]["approvedAtMs"]
        .as_i64()
        .expect("approvedAtMs");

    let m_after = seed_message_at(
        &su,
        actors.ws,
        ch,
        actors.member.id,
        "after-approval-line",
        None,
        json!({}),
        DateTime::<Utc>::from_timestamp_millis(approved_two_ms + 2_000).expect("after approval ts"),
    )
    .await;
    let after_two = agent_visible_message_ids(&client, &base, actors.ws, ch, &agent_token).await;
    assert!(after_two.contains(&m_mention.to_string()));
    assert!(after_two.contains(&m_mention_reply.to_string()));
    assert!(after_two.contains(&m_after.to_string()));
    assert!(
        !after_two.contains(&m_just_before.to_string()),
        "AC2: tier ② must deny message created just before approval outside mention thread"
    );
    assert!(!after_two.contains(&m_old.to_string()));
    assert!(!after_two.contains(&m_other_root.to_string()));
    assert!(!after_two.contains(&m_other_reply.to_string()));

    // 4. Request tier ③ (`history`): while pending, `m_old` stays hidden; after approval, widens.
    let (status, created_three) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent}/access-requests",
            actors.ws
        ),
        &member_token,
        Some(json!({ "requestedTier": "history" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let req_three_id = created_three["request"]["id"].as_str().expect("req3 id");
    let while_pending_three =
        agent_visible_message_ids(&client, &base, actors.ws, ch, &agent_token).await;
    assert!(!while_pending_three.contains(&m_old.to_string()));

    let (status, approved_three) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{req_three_id}/decision",
            actors.ws
        ),
        &ch_admin_token,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "approve tier 3: {approved_three}");
    let after_three = agent_visible_message_ids(&client, &base, actors.ws, ch, &agent_token).await;
    assert!(after_three.contains(&m_old.to_string()));
    assert!(after_three.contains(&m_just_before.to_string()));
    assert!(after_three.contains(&m_after.to_string()));
}

// ---------------------------------------------------------------------------
// AC3 & AC4: Channel admin, in-channel workspace admin, out-of-channel fallback
// (only when zero in-channel approvers), and 5 refused roles with 0 changes.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 with agent_channel_access_request migration"]
async fn ac3_and_ac4_decider_authority_matrix_and_five_refused_roles_leave_zero_changes() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    let actors = seed_workspace(&su, "ac34").await;
    let personal_owner = seed_human(&su, actors.ws, "member", "personal-owner").await;

    let ch_with_approvers = seed_channel(
        &su,
        actors.ws,
        "public",
        "with-approvers",
        false,
        actors.owner.id,
    )
    .await;
    let ch_neighbor = seed_channel(
        &su,
        actors.ws,
        "public",
        "neighbor-room",
        false,
        actors.owner.id,
    )
    .await;
    let ch_no_approver = seed_channel(
        &su,
        actors.ws,
        "public",
        "no-approver-room",
        false,
        actors.owner.id,
    )
    .await;

    let (agent_team, _) = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let (agent_personal, _) = seed_agent(
        &su,
        actors.ws,
        personal_owner.id,
        SeedAgentKind::PersonalOwnerKey,
    )
    .await;
    let (agent_fallback, _) =
        seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;

    // Seat roles in `ch_with_approvers`.
    seed_membership(
        &su,
        actors.ws,
        ch_with_approvers,
        actors.channel_admin.id,
        "admin",
    )
    .await;
    seed_membership(
        &su,
        actors.ws,
        ch_with_approvers,
        actors.admin_in_ch.id,
        "member",
    )
    .await;
    seed_membership(
        &su,
        actors.ws,
        ch_with_approvers,
        actors.member.id,
        "member",
    )
    .await;
    seed_membership(&su, actors.ws, ch_with_approvers, actors.guest.id, "member").await;
    seed_membership(
        &su,
        actors.ws,
        ch_with_approvers,
        personal_owner.id,
        "member",
    )
    .await;
    seed_membership(&su, actors.ws, ch_with_approvers, agent_team, "member").await;
    seed_membership(&su, actors.ws, ch_with_approvers, agent_personal, "member").await;

    // Neighbor channel admin is admin ONLY in `ch_neighbor`, ordinary member in `ch_with_approvers`.
    seed_membership(
        &su,
        actors.ws,
        ch_neighbor,
        actors.neighbor_channel_admin.id,
        "admin",
    )
    .await;
    seed_membership(
        &su,
        actors.ws,
        ch_with_approvers,
        actors.neighbor_channel_admin.id,
        "member",
    )
    .await;

    // `ch_no_approver` has ZERO channel admins and ZERO workspace admins inside!
    seed_membership(&su, actors.ws, ch_no_approver, actors.member.id, "member").await;
    seed_membership(&su, actors.ws, ch_no_approver, agent_fallback, "member").await;

    let tok_ch_admin = login(&client, &base, actors.ws, &actors.channel_admin).await;
    let tok_ws_admin_in = login(&client, &base, actors.ws, &actors.admin_in_ch).await;
    let tok_ws_admin_out = login(&client, &base, actors.ws, &actors.admin_outside).await;
    let tok_neighbor = login(&client, &base, actors.ws, &actors.neighbor_channel_admin).await;
    let tok_member = login(&client, &base, actors.ws, &actors.member).await;
    let tok_guest = login(&client, &base, actors.ws, &actors.guest).await;
    let tok_personal_owner = login(&client, &base, actors.ws, &personal_owner).await;
    let tok_agent_personal = bearer_for_agent(&su, actors.ws, agent_personal).await;

    // Create a pending request on `agent_personal` (requested by its non-admin owner).
    let (status, created) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch_with_approvers}/agents/{agent_personal}/access-requests",
            actors.ws
        ),
        &tok_personal_owner,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create req: {created}");
    let req_id = created["request"]["id"].as_str().expect("req id");

    let audits_before = count_audits(&su, actors.ws, AUDIT_CHANNEL_ACCESS_REQUEST_APPROVED).await;
    let notifs_before = count_table(&su, "agent_channel_access_notification", actors.ws).await;

    // AC4: 5 refused roles + AC3 out-of-channel workspace admin while in-channel approver exists.
    for (label, token) in [
        ("ordinary member", tok_member.as_str()),
        ("neighbor channel admin", tok_neighbor.as_str()),
        ("guest", tok_guest.as_str()),
        ("agent itself", tok_agent_personal.as_str()),
        ("non-admin agent owner", tok_personal_owner.as_str()),
        (
            "out-of-channel ws admin while approver exists",
            tok_ws_admin_out.as_str(),
        ),
    ] {
        let (st, body) = api(
            &client,
            Method::POST,
            &format!(
                "{base}/v1/workspaces/{}/channel-access-requests/{req_id}/decision",
                actors.ws
            ),
            token,
            Some(json!({ "approve": true })),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{label} must be 403, got {body}");
    }
    assert_eq!(
        count_table(&su, "agent_channel_read_grant", actors.ws).await,
        0
    );
    assert_eq!(
        count_audits(&su, actors.ws, AUDIT_CHANNEL_ACCESS_REQUEST_APPROVED).await,
        audits_before
    );
    assert_eq!(
        count_table(&su, "agent_channel_access_notification", actors.ws).await,
        notifs_before
    );

    // AC3 positive 1: channel admin approves -> 200.
    let (st, res1) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{req_id}/decision",
            actors.ws
        ),
        &tok_ch_admin,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "channel admin must succeed: {res1}");
    assert_eq!(res1["request"]["status"], json!("approved"));
    assert_eq!(res1["request"]["decidedAsFallback"], json!(false));

    // AC3 positive 2: in-channel workspace admin approves another card -> 200.
    let (st, created2) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch_with_approvers}/agents/{agent_team}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let req2_id = created2["request"]["id"].as_str().expect("req2 id");
    let (st, res2) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{req2_id}/decision",
            actors.ws
        ),
        &tok_ws_admin_in,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "in-channel ws admin must succeed: {res2}"
    );
    assert_eq!(res2["request"]["decidedAsFallback"], json!(false));

    // AC3 positive 3: out-of-channel workspace admin succeeds ONLY in `ch_no_approver`.
    let (st, created3) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch_no_approver}/agents/{agent_fallback}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let req3_id = created3["request"]["id"].as_str().expect("req3 id");
    let (st, res3) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{req3_id}/decision",
            actors.ws
        ),
        &tok_ws_admin_out,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "fallback ws admin must succeed: {res3}");
    assert_eq!(res3["request"]["decidedAsFallback"], json!(true));
    assert_eq!(
        res3["request"]["decisionMode"],
        json!("out_of_channel_fallback")
    );
}

// ---------------------------------------------------------------------------
// AC5: Six card fields for in-channel approver; zero channel name & body for
// out-of-channel fallback notifications, realtime frames, GET, and decision.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 with agent_channel_access_request migration"]
async fn ac5_card_six_fields_and_out_of_channel_fallback_redacts_channel_name_and_body() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    let actors = seed_workspace(&su, "ac5").await;
    let hidden_ch_name = "plans-room";
    let hidden_msg_body = "body that must stay hidden";

    // Channel 1: has channel admin, owner is NOT a member of this channel (`ownerIsChannelMember == false`).
    let ch_in = seed_channel(
        &su,
        actors.ws,
        "public",
        "in-channel-room",
        false,
        actors.owner.id,
    )
    .await;
    let (agent_in, _) = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    seed_membership(&su, actors.ws, ch_in, actors.channel_admin.id, "admin").await;
    seed_membership(&su, actors.ws, ch_in, actors.member.id, "member").await;
    seed_membership(&su, actors.ws, ch_in, agent_in, "member").await;

    let tok_member = login(&client, &base, actors.ws, &actors.member).await;
    let tok_ch_admin = login(&client, &base, actors.ws, &actors.channel_admin).await;
    let tok_ws_admin_out = login(&client, &base, actors.ws, &actors.admin_outside).await;

    let (st, created_in) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch_in}/agents/{agent_in}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "history" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let req_in_id = created_in["request"]["id"].as_str().expect("req_in_id");

    // Verify all 6 fields on GET as in-channel approver.
    let (st, card_in) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{req_in_id}",
            actors.ws
        ),
        &tok_ch_admin,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "get in-channel card: {card_in}");
    let r = &card_in["request"];
    assert_eq!(r["agentMemberId"], json!(agent_in.to_string()));
    assert_eq!(r["ownerMemberId"], json!(actors.owner.id.to_string()));
    assert_eq!(r["ownerDisplayName"], json!("ws-owner"));
    assert_eq!(r["executionPlace"], json!("shared_runner"));
    assert_eq!(r["channelId"], json!(ch_in.to_string()));
    assert_eq!(r["channelName"], json!("in-channel-room"));
    assert_eq!(r["requestedTier"], json!("history"));
    assert_eq!(r["ownerIsChannelMember"], json!(false));

    // Also verify the posted system card message carries non-sensitive card
    // metadata in `props` while omitting out-of-channel owner identity
    // (`owner_member_id` / `owner_display_name`) so shared channel streams
    // never leak owner identity to guests (ADR-0229 아8 · 아9).
    let card_msg_id = Uuid::parse_str(r["cardMessageId"].as_str().expect("cardMessageId")).unwrap();
    let props: Value =
        sqlx::query_scalar("SELECT props FROM message WHERE workspace_id = $1 AND id = $2")
            .bind(actors.ws)
            .bind(card_msg_id)
            .fetch_one(&su)
            .await
            .expect("load card message props");
    assert_eq!(props["source"], json!(CHANNEL_ACCESS_REQUEST_CARD_SOURCE));
    assert_eq!(props["access_request_id"], json!(req_in_id));
    assert_eq!(props["agent_member_id"], json!(agent_in.to_string()));
    assert!(
        props.get("owner_member_id").is_none(),
        "channel message props must omit owner_member_id"
    );
    assert!(
        props.get("owner_display_name").is_none(),
        "channel message props must omit owner_display_name"
    );
    assert_eq!(props["execution_place"], json!("shared_runner"));
    assert_eq!(props["channel_id"], json!(ch_in.to_string()));
    assert_eq!(props["channel_name"], json!("in-channel-room"));
    assert_eq!(props["requested_tier"], json!("history"));
    assert_eq!(props["owner_is_channel_member"], json!(false));

    // Seat owner into `ch_in` and confirm `ownerIsChannelMember` reflects live `true`.
    seed_membership(&su, actors.ws, ch_in, actors.owner.id, "member").await;
    let (st, card_in2) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{req_in_id}",
            actors.ws
        ),
        &tok_ch_admin,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(card_in2["request"]["ownerIsChannelMember"], json!(true));

    // Channel 2: private channel with ZERO in-channel approvers -> fallback to workspace admin.
    let ch_priv = seed_channel(
        &su,
        actors.ws,
        "private",
        hidden_ch_name,
        false,
        actors.member.id,
    )
    .await;
    let (agent_priv, _) = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    seed_membership(&su, actors.ws, ch_priv, actors.member.id, "member").await;
    seed_membership(&su, actors.ws, ch_priv, agent_priv, "member").await;
    seed_message_at(
        &su,
        actors.ws,
        ch_priv,
        actors.member.id,
        hidden_msg_body,
        None,
        json!({}),
        Utc::now(),
    )
    .await;

    let (st, created_priv) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch_priv}/agents/{agent_priv}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let req_priv_id = created_priv["request"]["id"].as_str().expect("req_priv_id");

    // 1. Check fallback notification endpoint for out-of-channel workspace admin.
    let (st, notifs) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-notifications",
            actors.ws
        ),
        &tok_ws_admin_out,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let notif_list = notifs["notifications"].as_array().expect("notifications");
    assert!(
        notif_list
            .iter()
            .any(|n| n["kind"] == ACCESS_NOTIF_KIND_FALLBACK_DECISION
                && n["requestId"] == req_priv_id),
        "fallback admin must receive fallback_decision_needed notification"
    );
    let notifs_str = notifs.to_string();
    assert!(
        !notifs_str.contains(hidden_ch_name),
        "channel name leaked in notifications"
    );
    assert!(
        !notifs_str.contains(hidden_msg_body),
        "message body leaked in notifications"
    );

    // 2. Check outbox realtime broadcast frame for out-of-channel workspace admin.
    let outbox_payloads: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 \
            AND kind = 'broadcast' \
            AND method = 'publish' \
            AND partition_key = $2 \
            AND payload->>'channel' = $3",
    )
    .bind(actors.ws)
    .bind(actors.admin_outside.id)
    .bind(read_state_channel(actors.admin_outside.id))
    .fetch_all(&su)
    .await
    .expect("load outbox");
    assert!(!outbox_payloads.is_empty());
    let outbox_str = json!(outbox_payloads).to_string();
    assert!(
        !outbox_str.contains(hidden_ch_name),
        "channel name leaked in realtime frame"
    );
    assert!(
        !outbox_str.contains(hidden_msg_body),
        "message body leaked in realtime frame"
    );

    // 3. Check GET card response for out-of-channel fallback admin.
    let (st, fallback_get) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{req_priv_id}",
            actors.ws
        ),
        &tok_ws_admin_out,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(fallback_get["request"].get("channelName").is_none());
    assert!(fallback_get["request"].get("channelId").is_none());
    let fallback_get_str = fallback_get.to_string();
    assert!(!fallback_get_str.contains(hidden_ch_name));
    assert!(!fallback_get_str.contains(hidden_msg_body));

    // 4. Check POST decision response for out-of-channel fallback admin.
    let (st, fallback_decide) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{req_priv_id}/decision",
            actors.ws
        ),
        &tok_ws_admin_out,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(fallback_decide["request"].get("channelName").is_none());
    assert!(fallback_decide["request"].get("channelId").is_none());
    assert!(fallback_decide["grant"].get("channelId").is_none());
    let fallback_decide_str = fallback_decide.to_string();
    assert!(!fallback_decide_str.contains(hidden_ch_name));
    assert!(!fallback_decide_str.contains(hidden_msg_body));
}

// ---------------------------------------------------------------------------
// AC6, AC7, AC8: Guest & non-callable member refused; 3 requests -> 1 open
// card; post-decline agent cooldown lifted only by a human request.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 with agent_channel_access_request migration"]
async fn ac6_ac7_ac8_request_eligibility_dedup_and_post_decline_agent_cooldown() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    let actors = seed_workspace(&su, "ac678").await;
    let ch = seed_channel(
        &su,
        actors.ws,
        "public",
        "room-ac678",
        false,
        actors.owner.id,
    )
    .await;
    let (agent_team, _) = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let (agent_personal, _) = seed_agent(
        &su,
        actors.ws,
        actors.owner.id,
        SeedAgentKind::PersonalOwnerKey,
    )
    .await;

    seed_membership(&su, actors.ws, ch, actors.channel_admin.id, "admin").await;
    seed_membership(&su, actors.ws, ch, actors.member.id, "member").await;
    seed_membership(&su, actors.ws, ch, actors.guest.id, "member").await;
    seed_membership(&su, actors.ws, ch, actors.owner.id, "member").await;
    seed_membership(&su, actors.ws, ch, agent_team, "member").await;
    seed_membership(&su, actors.ws, ch, agent_personal, "member").await;

    let tok_guest = login(&client, &base, actors.ws, &actors.guest).await;
    let tok_member = login(&client, &base, actors.ws, &actors.member).await;
    let tok_owner = login(&client, &base, actors.ws, &actors.owner).await;
    let tok_ch_admin = login(&client, &base, actors.ws, &actors.channel_admin).await;
    let tok_agent_team = bearer_for_agent(&su, actors.ws, agent_team).await;

    // AC6a: Guest request -> 403, 0 rows/audits/notifs.
    let (st, _) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent_team}/access-requests",
            actors.ws
        ),
        &tok_guest,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(
        count_table(&su, "agent_channel_access_request", actors.ws).await,
        0
    );
    assert_eq!(
        count_audits(&su, actors.ws, AUDIT_CHANNEL_ACCESS_REQUEST_CREATED).await,
        0
    );

    // AC6b: Non-owner member requesting for an `owner_only` personal agent they cannot call -> 403.
    let (st, body) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent_personal}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(
        body["error"]["code"],
        json!(CODE_AGENT_NOT_CALLABLE_IN_CHANNEL)
    );
    assert_eq!(
        count_table(&su, "agent_channel_access_request", actors.ws).await,
        0
    );

    // Positive control: owner who CAN call `agent_personal` succeeds.
    let (st, _) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent_personal}/access-requests",
            actors.ws
        ),
        &tok_owner,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // AC7: Three requests for `(agent_team, ch, since_approved)` produce exactly ONE open card.
    let mut ids = Vec::new();
    for i in 0..3 {
        let (st, body) = api(
            &client,
            Method::POST,
            &format!(
                "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent_team}/access-requests",
                actors.ws
            ),
            &tok_member,
            Some(json!({ "requestedTier": "since_approved" })),
        )
        .await;
        assert_eq!(
            st,
            if i == 0 {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            }
        );
        assert_eq!(body["created"], json!(i == 0));
        ids.push(body["request"]["id"].as_str().unwrap().to_string());
    }
    assert_eq!(ids[0], ids[1]);
    assert_eq!(ids[1], ids[2]);
    let open_count: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM agent_channel_access_request \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND requested_tier = 'since_approved' AND status = 'pending'",
    )
    .bind(actors.ws)
    .bind(ch)
    .bind(agent_team)
    .fetch_one(&su)
    .await
    .expect("count open");
    assert_eq!(open_count, 1);

    // AC8: Agent proposes `history`, admin declines -> agent retry is blocked (0 new cards),
    // then human re-request succeeds with 1 new card.
    let trigger = seed_message_at(
        &su,
        actors.ws,
        ch,
        actors.member.id,
        "call",
        None,
        json!({}),
        Utc::now(),
    )
    .await;
    let run_id = seed_active_run(&su, actors.ws, ch, agent_team, trigger).await;

    let (st, agent_req) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent_team}/access-requests",
            actors.ws
        ),
        &tok_agent_team,
        Some(json!({ "requestedTier": "history", "runId": run_id })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "agent proposal: {agent_req}");
    let agent_req_id = agent_req["request"]["id"].as_str().unwrap();

    let (st, declined) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{agent_req_id}/decision",
            actors.ws
        ),
        &tok_ch_admin,
        Some(json!({ "approve": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(declined["request"]["status"], json!("declined"));

    let rows_before_retry = count_table(&su, "agent_channel_access_request", actors.ws).await;
    let audits_before_retry =
        count_audits(&su, actors.ws, AUDIT_CHANNEL_ACCESS_REQUEST_CREATED).await;

    // Agent alone retries same `(agent, ch, history)` -> 409 cooldown, 0 rows/audits.
    let (st, retry_err) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent_team}/access-requests",
            actors.ws
        ),
        &tok_agent_team,
        Some(json!({ "requestedTier": "history", "runId": run_id })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(
        retry_err["error"]["code"],
        json!(CODE_ACCESS_REQUEST_DECLINED_REQUIRES_HUMAN)
    );
    assert_eq!(
        count_table(&su, "agent_channel_access_request", actors.ws).await,
        rows_before_retry
    );
    assert_eq!(
        count_audits(&su, actors.ws, AUDIT_CHANNEL_ACCESS_REQUEST_CREATED).await,
        audits_before_retry
    );

    // Human explicitly re-requests -> 201 Created, 1 new open card!
    let (st, human_re) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent_team}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "history" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(human_re["created"], json!(true));
    assert_eq!(
        count_table(&su, "agent_channel_access_request", actors.ws).await,
        rows_before_retry + 1
    );
}

// ---------------------------------------------------------------------------
// AC9 & AC10: Duplicate approve = 1 grant; concurrent approve+decline = 1
// outcome + 1 audit; demoted admin & removed agent both refused on approval.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 with agent_channel_access_request migration"]
async fn ac9_ac10_duplicate_approve_concurrent_race_and_live_recheck_on_decision() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    let actors = seed_workspace(&su, "ac910").await;
    let ch = seed_channel(
        &su,
        actors.ws,
        "public",
        "room-ac910",
        false,
        actors.owner.id,
    )
    .await;
    let (agent1, _) = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let (agent2, _) = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let (agent3, _) = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;

    seed_membership(&su, actors.ws, ch, actors.channel_admin.id, "admin").await;
    seed_membership(&su, actors.ws, ch, actors.admin_in_ch.id, "member").await;
    seed_membership(&su, actors.ws, ch, actors.member.id, "member").await;
    seed_membership(&su, actors.ws, ch, agent1, "member").await;
    seed_membership(&su, actors.ws, ch, agent2, "member").await;
    seed_membership(&su, actors.ws, ch, agent3, "member").await;

    let tok_member = login(&client, &base, actors.ws, &actors.member).await;
    let tok_ch_admin = login(&client, &base, actors.ws, &actors.channel_admin).await;
    let tok_ws_admin_in = login(&client, &base, actors.ws, &actors.admin_in_ch).await;

    // AC9a: Duplicate approve on `agent1` -> 1 grant, 1 audit.
    let (st, c1) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent1}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let r1 = c1["request"]["id"].as_str().unwrap();

    let (st_a, res_a) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{r1}/decision",
            actors.ws
        ),
        &tok_ch_admin,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(st_a, StatusCode::OK);
    assert_eq!(res_a["changed"], json!(true));

    let (st_b, res_b) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{r1}/decision",
            actors.ws
        ),
        &tok_ch_admin,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(st_b, StatusCode::OK);
    assert_eq!(res_b["changed"], json!(false));
    assert_eq!(
        count_table(&su, "agent_channel_read_grant", actors.ws).await,
        1
    );
    assert_eq!(
        count_audits(&su, actors.ws, AUDIT_CHANNEL_ACCESS_REQUEST_APPROVED).await,
        1
    );

    // AC9b: Concurrent approve + decline on `agent2` -> 1 winner (200), 1 loser (409), 1 audit.
    let (st, c2) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent2}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let r2 = c2["request"]["id"].as_str().unwrap().to_string();
    let url2 = format!(
        "{base}/v1/workspaces/{}/channel-access-requests/{r2}/decision",
        actors.ws
    );

    let approved_before = count_audits(&su, actors.ws, AUDIT_CHANNEL_ACCESS_REQUEST_APPROVED).await;
    let declined_before = count_audits(&su, actors.ws, AUDIT_CHANNEL_ACCESS_REQUEST_DECLINED).await;

    let (res_approve, res_decline) = tokio::join!(
        api(
            &client,
            Method::POST,
            &url2,
            &tok_ch_admin,
            Some(json!({ "approve": true }))
        ),
        api(
            &client,
            Method::POST,
            &url2,
            &tok_ws_admin_in,
            Some(json!({ "approve": false }))
        ),
    );
    let statuses = [res_approve.0, res_decline.0];
    assert!(
        statuses.contains(&StatusCode::OK) && statuses.contains(&StatusCode::CONFLICT),
        "concurrent race must yield one 200 and one 409, got {statuses:?}"
    );
    let loser = if res_approve.0 == StatusCode::CONFLICT {
        &res_approve.1
    } else {
        &res_decline.1
    };
    assert_eq!(
        loser["error"]["code"],
        json!(CODE_ACCESS_REQUEST_ALREADY_DECIDED)
    );

    let decision_audit_delta =
        (count_audits(&su, actors.ws, AUDIT_CHANNEL_ACCESS_REQUEST_APPROVED).await
            - approved_before)
            + (count_audits(&su, actors.ws, AUDIT_CHANNEL_ACCESS_REQUEST_DECLINED).await
                - declined_before);
    assert_eq!(
        decision_audit_delta, 1,
        "concurrent race must write exactly 1 decision audit"
    );

    // AC10a: Card raised while `channel_admin` has admin role -> demoted -> approval refused 403.
    let (st, c3) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent3}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let r3 = c3["request"]["id"].as_str().unwrap();

    sqlx::query(
        "UPDATE membership SET role = 'member' \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(actors.ws)
    .bind(ch)
    .bind(actors.channel_admin.id)
    .execute(&su)
    .await
    .expect("demote channel admin");

    let (st, _) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{r3}/decision",
            actors.ws
        ),
        &tok_ch_admin,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "demoted admin must be refused 403"
    );

    // AC10b: Agent removed from channel -> remaining in-channel workspace admin approval refused 409.
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(actors.ws)
    .bind(ch)
    .bind(agent3)
    .execute(&su)
    .await
    .expect("remove agent from channel");

    let (st, body) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{r3}/decision",
            actors.ws
        ),
        &tok_ws_admin_in,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(body["error"]["code"], json!(CODE_AGENT_NOT_IN_CHANNEL));
}

// ---------------------------------------------------------------------------
// AC11: Moving execution place outside server notifies the approving admin
// once, while grant tier and approved_at stay 100% unchanged.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 with agent_channel_access_request migration"]
async fn ac11_execution_place_moved_outside_notifies_approver_once_without_changing_grant() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    // R24 addresses the approver. R12 independently filters the list by CLI ownership.
    for owns_agent in [true, false] {
        check_execution_move(&su, &client, &base, owns_agent).await;
    }
}

async fn check_execution_move(su: &PgPool, client: &reqwest::Client, base: &str, owns_agent: bool) {
    let actors = seed_workspace(su, "ac11").await;
    let owner = if owns_agent {
        &actors.channel_admin
    } else {
        &actors.member
    };
    let ch = seed_channel(su, actors.ws, "public", "room-ac11", false, actors.owner.id).await;
    let (agent, _) = seed_agent(
        su,
        actors.ws,
        owner.id,
        SeedAgentKind::PersonalConvertibleSub,
    )
    .await;

    seed_membership(su, actors.ws, ch, actors.channel_admin.id, "admin").await;
    seed_membership(su, actors.ws, ch, actors.member.id, "member").await;
    seed_membership(su, actors.ws, ch, agent, "member").await;

    let tok_owner = login(client, base, actors.ws, owner).await;
    let tok_ch_admin = login(client, base, actors.ws, &actors.channel_admin).await;
    let tok_other_admin = login(client, base, actors.ws, &actors.admin_outside).await;
    let tok_agent = bearer_for_agent(su, actors.ws, agent).await;

    // 1. Assigned agent requests tier ② while running inside the server; channel admin approves.
    let trigger = seed_message_at(
        su,
        actors.ws,
        ch,
        owner.id,
        "trigger",
        None,
        json!({}),
        Utc::now(),
    )
    .await;
    let run_id = seed_active_run(su, actors.ws, ch, agent, trigger).await;
    let (st, created) = api(
        client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent}/access-requests",
            actors.ws
        ),
        &tok_agent,
        Some(json!({ "requestedTier": "since_approved", "runId": run_id })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create req: {created}");
    let req_id = created["request"]["id"].as_str().unwrap();

    let (st, approved) = api(
        client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{req_id}/decision",
            actors.ws
        ),
        &tok_ch_admin,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "approve req: {approved}");
    let grant_id = approved["grant"]["id"].as_str().unwrap().to_string();
    let approved_at_before = approved["grant"]["approvedAtMs"].as_i64().unwrap();
    assert_eq!(approved["grant"]["tier"], json!("since_approved"));

    // Revoke the temporary agent bearer before in-place personal-agent conversion so
    // `mark_personal_agent_in_tx`'s no-live-token check passes.
    sqlx::query(
        "UPDATE token SET revoked_at = now() \
          WHERE workspace_id = $1 AND actor_member_id = $2 AND revoked_at IS NULL",
    )
    .bind(actors.ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("revoke agent token before conversion");

    // 2. Owner converts the server-inside agent to a local-machine personal agent (`LocalMachine`).
    let (st, conv) = api(
        client,
        Method::POST,
        &format!("{base}/v1/workspaces/{}/personal-agents", actors.ws),
        &tok_owner,
        Some(json!({ "harness": "codex", "agentMemberId": agent })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "personal agent convert: {conv}");

    // 3. Approving admin gets exactly 1 notification; non-approving admin gets 0.
    let (st, notifs) = api(
        client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-notifications",
            actors.ws
        ),
        &tok_ch_admin,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let items: Vec<&Value> = notifs["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["kind"] == ACCESS_NOTIF_KIND_EXECUTION_MOVED_OUTSIDE)
        .collect();
    if owns_agent {
        assert_eq!(
            items.len(),
            1,
            "approving owner must see exactly one notice"
        );
        assert_eq!(items[0]["grantId"], json!(grant_id));
        assert_eq!(items[0]["executionPlace"], json!("local_machine"));
    } else {
        assert_eq!(notifs["notifications"], json!([]), "private CLI: {notifs}");
    }
    assert!(!notifs.to_string().contains("room-ac11"));

    let moved_outbox: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 \
            AND kind = 'broadcast' \
            AND method = 'publish' \
            AND partition_key = $2 \
            AND payload->>'channel' = $3",
    )
    .bind(actors.ws)
    .bind(actors.channel_admin.id)
    .bind(read_state_channel(actors.channel_admin.id))
    .fetch_all(su)
    .await
    .expect("load execution_place_moved_outside outbox");
    assert_eq!(
        moved_outbox.len(),
        1,
        "approving admin must get 1 publish broadcast frame"
    );
    assert!(!json!(moved_outbox).to_string().contains("room-ac11"));

    let (st, other_notifs) = api(
        client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-notifications",
            actors.ws
        ),
        &tok_other_admin,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(other_notifs["notifications"].as_array().unwrap().len(), 0);

    // 4. Grant tier and approved_at are 100% unchanged!
    let (st, grant_after) = api(
        client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent}/read-grant",
            actors.ws
        ),
        &tok_ch_admin,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(grant_after["effectiveTier"], json!("since_approved"));
    assert_eq!(
        grant_after["grant"]["approvedAtMs"].as_i64().unwrap(),
        approved_at_before
    );
}

// ---------------------------------------------------------------------------
// AC12, AC13, AC14: Archived channels refuse request & approval; switch-off
// refuses request & approval while keeping stored tier; cross-workspace RLS
// returns 0 rows.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 with agent_channel_access_request migration"]
async fn ac12_ac13_ac14_archived_switch_off_and_cross_workspace_rls_isolation() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base_on = start_server(app.clone(), true).await;
    let base_off = start_server(app.clone(), false).await;
    let client = reqwest::Client::new();

    let ws_a = seed_workspace(&su, "ac1234a").await;
    let ws_b = seed_workspace(&su, "ac1234b").await;

    let ch_arch = seed_channel(&su, ws_a.ws, "public", "archived-room", true, ws_a.owner.id).await;
    let ch_live = seed_channel(&su, ws_a.ws, "public", "live-room", false, ws_a.owner.id).await;
    let (agent, _) = seed_agent(&su, ws_a.ws, ws_a.owner.id, SeedAgentKind::Team).await;

    for ch in [ch_arch, ch_live] {
        seed_membership(&su, ws_a.ws, ch, ws_a.channel_admin.id, "admin").await;
        seed_membership(&su, ws_a.ws, ch, ws_a.member.id, "member").await;
        seed_membership(&su, ws_a.ws, ch, agent, "member").await;
    }

    let tok_a_member = login(&client, &base_on, ws_a.ws, &ws_a.member).await;
    let tok_a_admin = login(&client, &base_on, ws_a.ws, &ws_a.channel_admin).await;
    let tok_b_owner = login(&client, &base_on, ws_b.ws, &ws_b.owner).await;

    // AC12a: Archived channel refuses new request (0 rows, 0 audits).
    let (st, body) = api(
        &client,
        Method::POST,
        &format!(
            "{base_on}/v1/workspaces/{}/channels/{ch_arch}/agents/{agent}/access-requests",
            ws_a.ws
        ),
        &tok_a_member,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(body["error"]["code"], json!(CODE_CHANNEL_ARCHIVED));
    assert_eq!(
        count_table(&su, "agent_channel_access_request", ws_a.ws).await,
        0
    );

    // Approve tier ② on `ch_live`, then raise pending tier ③ card.
    let (st, c_two) = api(
        &client,
        Method::POST,
        &format!(
            "{base_on}/v1/workspaces/{}/channels/{ch_live}/agents/{agent}/access-requests",
            ws_a.ws
        ),
        &tok_a_member,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let r_two = c_two["request"]["id"].as_str().unwrap();
    let (st, app_two) = api(
        &client,
        Method::POST,
        &format!(
            "{base_on}/v1/workspaces/{}/channel-access-requests/{r_two}/decision",
            ws_a.ws
        ),
        &tok_a_admin,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let saved_approved_ms = app_two["grant"]["approvedAtMs"].as_i64().unwrap();

    let (st, c_three) = api(
        &client,
        Method::POST,
        &format!(
            "{base_on}/v1/workspaces/{}/channels/{ch_live}/agents/{agent}/access-requests",
            ws_a.ws
        ),
        &tok_a_member,
        Some(json!({ "requestedTier": "history" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let r_three = c_three["request"]["id"].as_str().unwrap();

    // AC13: With switch OFF, new request and approval are both refused 409,
    // while stored tier ② stays intact.
    let (st, body) = api(
        &client,
        Method::POST,
        &format!(
            "{base_off}/v1/workspaces/{}/channels/{ch_live}/agents/{agent}/access-requests",
            ws_a.ws
        ),
        &tok_a_member,
        Some(json!({ "requestedTier": "history" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(
        body["error"]["code"],
        json!(CODE_CHANNEL_ACCESS_LAYER_DISABLED)
    );

    let (st, body) = api(
        &client,
        Method::POST,
        &format!(
            "{base_off}/v1/workspaces/{}/channel-access-requests/{r_three}/decision",
            ws_a.ws
        ),
        &tok_a_admin,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(
        body["error"]["code"],
        json!(CODE_CHANNEL_ACCESS_LAYER_DISABLED)
    );

    let (st, grant_check) = api(
        &client,
        Method::GET,
        &format!(
            "{base_off}/v1/workspaces/{}/channels/{ch_live}/agents/{agent}/read-grant",
            ws_a.ws
        ),
        &tok_a_admin,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(grant_check["effectiveTier"], json!("since_approved"));
    assert_eq!(
        grant_check["grant"]["approvedAtMs"],
        json!(saved_approved_ms)
    );

    // AC12b: Archive `ch_live` while `r_three` is pending -> approval refused 409 channel_archived.
    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(ws_a.ws)
        .bind(ch_live)
        .execute(&su)
        .await
        .expect("archive live channel");
    let (st, body) = api(
        &client,
        Method::POST,
        &format!(
            "{base_on}/v1/workspaces/{}/channel-access-requests/{r_three}/decision",
            ws_a.ws
        ),
        &tok_a_admin,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(body["error"]["code"], json!(CODE_CHANNEL_ARCHIVED));

    // AC14: Cross-workspace HTTP & raw RLS isolation (momo_app under ws_b reads 0 rows).
    let (st, _) = api(
        &client,
        Method::GET,
        &format!(
            "{base_on}/v1/workspaces/{}/channel-access-requests/{r_three}",
            ws_b.ws
        ),
        &tok_b_owner,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    let (st, _) = api(
        &client,
        Method::GET,
        &format!(
            "{base_on}/v1/workspaces/{}/channel-access-requests/{r_three}",
            ws_a.ws
        ),
        &tok_b_owner,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (ws_b_req_rows, ws_b_notif_rows): (i64, i64) = with_tenant_tx(&app, ws_b.ws, |conn| {
        Box::pin(async move {
            let reqs: i64 =
                sqlx::query_scalar("SELECT count(*)::bigint FROM agent_channel_access_request")
                    .fetch_one(&mut *conn)
                    .await?;
            let notifs: i64 = sqlx::query_scalar(
                "SELECT count(*)::bigint FROM agent_channel_access_notification",
            )
            .fetch_one(&mut *conn)
            .await?;
            Ok((reqs, notifs))
        })
    })
    .await
    .expect("rls query under ws_b");
    assert_eq!(
        ws_b_req_rows, 0,
        "AC14: ws_b RLS context must see 0 access requests"
    );
    assert_eq!(
        ws_b_notif_rows, 0,
        "AC14: ws_b RLS context must see 0 access notifications"
    );
}

// ---------------------------------------------------------------------------
// High-1 regression: guest channel + out-of-channel owner (`owner_is_channel_member == false`)
// yields 0 owner ID/name occurrences in guest history and realtime outbox frames,
// while authorized in-channel decider GET still returns all 6 card values.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 with agent_channel_access_request migration"]
async fn high1_guest_channel_card_omits_out_of_channel_owner_in_history_and_realtime() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    let actors = seed_workspace(&su, "high1").await;
    let hidden_owner_name = "OutOfChannelOwner-Secret-7663";
    let hidden_owner = seed_human(&su, actors.ws, "member", hidden_owner_name).await;

    let ch = seed_channel(
        &su,
        actors.ws,
        "public",
        "guest-shared-room",
        false,
        actors.channel_admin.id,
    )
    .await;
    let (agent, _) = seed_agent(&su, actors.ws, hidden_owner.id, SeedAgentKind::Team).await;

    // Seat channel_admin, member, guest, and agent — intentionally NOT `hidden_owner`.
    seed_membership(&su, actors.ws, ch, actors.channel_admin.id, "admin").await;
    seed_membership(&su, actors.ws, ch, actors.member.id, "member").await;
    seed_membership(&su, actors.ws, ch, actors.guest.id, "member").await;
    seed_membership(&su, actors.ws, ch, agent, "member").await;

    let tok_member = login(&client, &base, actors.ws, &actors.member).await;
    let tok_ch_admin = login(&client, &base, actors.ws, &actors.channel_admin).await;
    let tok_guest = login(&client, &base, actors.ws, &actors.guest).await;

    let (st, created) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch}/agents/{agent}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "history" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create card: {created}");
    let req_id = created["request"]["id"].as_str().expect("req_id");
    let card_msg_id = created["request"]["cardMessageId"]
        .as_str()
        .expect("cardMessageId");

    // 1. Guest reading channel history sees the card message with 0 owner ID / name leaks.
    let (st, guest_history) = api(
        &client,
        Method::GET,
        &format!("{base}/v1/workspaces/{}/channels/{ch}/messages", actors.ws),
        &tok_guest,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "guest history: {guest_history}");
    let msgs = guest_history["messages"]
        .as_array()
        .expect("messages array");
    let card_msg = msgs
        .iter()
        .find(|m| m["id"].as_str() == Some(card_msg_id))
        .expect("guest channel history must include the card message");
    assert_eq!(
        card_msg["props"]["source"],
        json!(CHANNEL_ACCESS_REQUEST_CARD_SOURCE)
    );
    assert!(card_msg["props"].get("owner_member_id").is_none());
    assert!(card_msg["props"].get("owner_display_name").is_none());
    let history_str = guest_history.to_string();
    assert!(
        !history_str.contains(&hidden_owner.id.to_string()),
        "guest history leaked out-of-channel owner id: {history_str}"
    );
    assert!(
        !history_str.contains(hidden_owner_name),
        "guest history leaked out-of-channel owner display name: {history_str}"
    );

    // 2. Shared channel realtime `outbox` broadcast frame has 0 owner ID / name leaks.
    let channel_frames: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 \
            AND kind = 'broadcast' \
            AND method = 'publish' \
            AND payload->>'channel' = $2",
    )
    .bind(actors.ws)
    .bind(cent_channel(actors.ws, ch))
    .fetch_all(&su)
    .await
    .expect("load channel outbox frames");
    assert!(
        channel_frames
            .iter()
            .any(|f| f.to_string().contains(card_msg_id)),
        "channel outbox must contain the card message broadcast frame"
    );
    let frames_str = json!(channel_frames).to_string();
    assert!(
        !frames_str.contains(&hidden_owner.id.to_string()),
        "realtime broadcast leaked out-of-channel owner id: {frames_str}"
    );
    assert!(
        !frames_str.contains(hidden_owner_name),
        "realtime broadcast leaked out-of-channel owner display name: {frames_str}"
    );

    // 3. In-channel approver GET still receives all 6 card values including owner identity.
    let (st, card_view) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{req_id}",
            actors.ws
        ),
        &tok_ch_admin,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "approver get card: {card_view}");
    let r = &card_view["request"];
    assert_eq!(r["agentMemberId"], json!(agent.to_string()));
    assert_eq!(r["ownerMemberId"], json!(hidden_owner.id.to_string()));
    assert_eq!(r["ownerDisplayName"], json!(hidden_owner_name));
    assert_eq!(r["executionPlace"], json!("shared_runner"));
    assert_eq!(r["channelId"], json!(ch.to_string()));
    assert_eq!(r["channelName"], json!("guest-shared-room"));
    assert_eq!(r["requestedTier"], json!("history"));
    assert_eq!(r["ownerIsChannelMember"], json!(false));
}

// ---------------------------------------------------------------------------
// High-2 regression: `GET .../channel-access-notifications` re-verifies active
// human membership, guest demotion, workspace-admin loss for fallback notices,
// and agent visibility via `members_visible_to_viewer_in_tx`.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 with agent_channel_access_request migration"]
async fn high2_notifications_recheck_active_member_guest_demotion_admin_loss_and_agent_visibility()
{
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    let actors = seed_workspace(&su, "high2").await;

    // Channel 1: zero in-channel approvers -> fallback notification for `admin_outside`.
    let ch_fallback = seed_channel(
        &su,
        actors.ws,
        "private",
        "priv-fallback-high2",
        false,
        actors.member.id,
    )
    .await;
    let (agent_fb, _) = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    seed_membership(&su, actors.ws, ch_fallback, actors.member.id, "member").await;
    seed_membership(&su, actors.ws, ch_fallback, agent_fb, "member").await;

    // Channel 2: the approving admin owns the CLI so the notice is visible before
    // suspension, removal and agent deletion (ADR-0198 D7, ADR-0229 R12).
    let ch_move = seed_channel(
        &su,
        actors.ws,
        "public",
        "room-move-high2",
        false,
        actors.owner.id,
    )
    .await;
    let (agent_mv, _) = seed_agent(
        &su,
        actors.ws,
        actors.channel_admin.id,
        SeedAgentKind::PersonalConvertibleSub,
    )
    .await;
    seed_membership(&su, actors.ws, ch_move, actors.channel_admin.id, "admin").await;
    seed_membership(&su, actors.ws, ch_move, actors.owner.id, "member").await;
    seed_membership(&su, actors.ws, ch_move, agent_mv, "member").await;

    let tok_member = login(&client, &base, actors.ws, &actors.member).await;
    let tok_ch_admin = login(&client, &base, actors.ws, &actors.channel_admin).await;
    let tok_ws_admin_out = login(&client, &base, actors.ws, &actors.admin_outside).await;

    // Trigger fallback notification for `admin_outside`.
    let (st, created_fb) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch_fallback}/agents/{agent_fb}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let fb_req_id = created_fb["request"]["id"].as_str().unwrap().to_string();

    // Trigger execution-place-moved-outside notification for `channel_admin`.
    // `PersonalConvertibleSub` has `invocation_scope = 'owner_only'` without
    // `uses_owner_key` or an active hosted connection, so a human caller is
    // refused by `is_human_callable_agent_in_channel` (ADR-0229 R23 / #2924).
    // Raise the card via the assigned-agent proposal path, then revoke the
    // temporary bearer before in-place conversion, matching `ac11`.
    let tok_agent_mv = bearer_for_agent(&su, actors.ws, agent_mv).await;
    let trigger_mv = seed_message_at(
        &su,
        actors.ws,
        ch_move,
        actors.channel_admin.id,
        "trigger-high2",
        None,
        json!({}),
        Utc::now(),
    )
    .await;
    let run_mv = seed_active_run(&su, actors.ws, ch_move, agent_mv, trigger_mv).await;
    let (st, created_mv) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch_move}/agents/{agent_mv}/access-requests",
            actors.ws
        ),
        &tok_agent_mv,
        Some(json!({ "requestedTier": "since_approved", "runId": run_mv })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create mv req: {created_mv}");
    let mv_req_id = created_mv["request"]["id"].as_str().unwrap();
    let (st, _) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-requests/{mv_req_id}/decision",
            actors.ws
        ),
        &tok_ch_admin,
        Some(json!({ "approve": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    sqlx::query(
        "UPDATE token SET revoked_at = now() \
          WHERE workspace_id = $1 AND actor_member_id = $2 AND revoked_at IS NULL",
    )
    .bind(actors.ws)
    .bind(agent_mv)
    .execute(&su)
    .await
    .expect("revoke agent token before conversion");
    let (st, _) = api(
        &client,
        Method::POST,
        &format!("{base}/v1/workspaces/{}/personal-agents", actors.ws),
        &tok_ch_admin,
        Some(json!({ "harness": "codex", "agentMemberId": agent_mv })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // Positive controls before demotions.
    let (st, fb_before) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-notifications",
            actors.ws
        ),
        &tok_ws_admin_out,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(fb_before["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n["kind"] == ACCESS_NOTIF_KIND_FALLBACK_DECISION && n["requestId"] == fb_req_id));

    let (st, mv_before) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-notifications",
            actors.ws
        ),
        &tok_ch_admin,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(mv_before["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(
        mv_before["notifications"][0]["kind"],
        ACCESS_NOTIF_KIND_EXECUTION_MOVED_OUTSIDE
    );

    // 1. Demote `admin_outside` from workspace admin to ordinary `member` ->
    //    `fallback_decision_needed` disappears (zero `requestId` leak).
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member'::membership_role \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(actors.ws)
    .bind(actors.admin_outside.id)
    .execute(&su)
    .await
    .expect("demote admin_outside to member");
    let (st, fb_as_member) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-notifications",
            actors.ws
        ),
        &tok_ws_admin_out,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        fb_as_member["notifications"].as_array().unwrap().len(),
        0,
        "demoted workspace member must not see fallback_decision_needed notifications"
    );

    // 2. Demote `admin_outside` to `guest` -> 403 Forbidden.
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest'::membership_role \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(actors.ws)
    .bind(actors.admin_outside.id)
    .execute(&su)
    .await
    .expect("demote admin_outside to guest");
    let (st, _) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-notifications",
            actors.ws
        ),
        &tok_ws_admin_out,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "guest demotion must yield 403");

    // 3. Suspend `channel_admin` -> 403 Forbidden (even with existing valid JWT).
    sqlx::query("UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2")
        .bind(actors.ws)
        .bind(actors.channel_admin.id)
        .execute(&su)
        .await
        .expect("suspend channel_admin");
    let (st, _) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-notifications",
            actors.ws
        ),
        &tok_ch_admin,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "suspended human must yield 403");

    // 4. Reactivate `channel_admin`, remove workspace_membership -> 403 Forbidden.
    sqlx::query("UPDATE member SET status = 'active' WHERE workspace_id = $1 AND id = $2")
        .bind(actors.ws)
        .bind(actors.channel_admin.id)
        .execute(&su)
        .await
        .expect("reactivate channel_admin");
    sqlx::query("DELETE FROM workspace_membership WHERE workspace_id = $1 AND member_id = $2")
        .bind(actors.ws)
        .bind(actors.channel_admin.id)
        .execute(&su)
        .await
        .expect("remove workspace_membership");
    let (st, _) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-notifications",
            actors.ws
        ),
        &tok_ch_admin,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "removed workspace member must yield 403"
    );

    // 5. Restore `channel_admin` membership and soft-delete the agent ->
    //    `members_visible_to_viewer_in_tx` hides deleted agent rows.
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role)",
    )
    .bind(actors.ws)
    .bind(actors.channel_admin.id)
    .execute(&su)
    .await
    .expect("restore channel_admin workspace_membership");
    sqlx::query("UPDATE member SET deleted_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(actors.ws)
        .bind(agent_mv)
        .execute(&su)
        .await
        .expect("soft-delete agent_mv");
    let (st, after_agent_delete) = api(
        &client,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/channel-access-notifications",
            actors.ws
        ),
        &tok_ch_admin,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        after_agent_delete["notifications"]
            .as_array()
            .unwrap()
            .len(),
        0,
        "notifications for non-visible/deleted agents must be filtered out"
    );
}

// ---------------------------------------------------------------------------
// High-3 regression: private channel & request ID existence/archival state are
// hidden from unjoined agents and workspace guests.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 with agent_channel_access_request migration"]
async fn high3_private_channel_and_request_existence_hidden_from_agents_and_guests() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    let actors = seed_workspace(&su, "high3").await;
    let ch_priv_live = seed_channel(
        &su,
        actors.ws,
        "private",
        "priv-live-high3",
        false,
        actors.owner.id,
    )
    .await;
    let ch_priv_arch = seed_channel(
        &su,
        actors.ws,
        "private",
        "priv-arch-high3",
        true,
        actors.owner.id,
    )
    .await;
    let (agent_in, _) = seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;
    let (agent_outsider, _) =
        seed_agent(&su, actors.ws, actors.owner.id, SeedAgentKind::Team).await;

    seed_membership(&su, actors.ws, ch_priv_live, actors.owner.id, "owner").await;
    seed_membership(&su, actors.ws, ch_priv_live, actors.member.id, "member").await;
    seed_membership(&su, actors.ws, ch_priv_live, agent_in, "member").await;

    let tok_member = login(&client, &base, actors.ws, &actors.member).await;
    let tok_guest = login(&client, &base, actors.ws, &actors.guest).await;
    let tok_outsider_agent = bearer_for_agent(&su, actors.ws, agent_outsider).await;

    let (st, created) = api(
        &client,
        Method::POST,
        &format!(
            "{base}/v1/workspaces/{}/channels/{ch_priv_live}/agents/{agent_in}/access-requests",
            actors.ws
        ),
        &tok_member,
        Some(json!({ "requestedTier": "since_approved" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let existing_priv_req_id = created["request"]["id"].as_str().expect("req_id");

    let missing_ch = Uuid::new_v4();
    let missing_req = Uuid::new_v4();
    let fake_run = Uuid::new_v4();

    // 1. Agent probing nonexistent vs unjoined live private vs unjoined archived private
    //    channel MUST receive identical 404 (no existence or archival state oracle).
    for (label, ch_id) in [
        ("nonexistent channel", missing_ch),
        ("unjoined live private channel", ch_priv_live),
        ("unjoined archived private channel", ch_priv_arch),
    ] {
        let (st, body) = api(
            &client,
            Method::POST,
            &format!(
                "{base}/v1/workspaces/{}/channels/{ch_id}/agents/{agent_outsider}/access-requests",
                actors.ws
            ),
            &tok_outsider_agent,
            Some(json!({ "requestedTier": "since_approved", "runId": fake_run })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::NOT_FOUND,
            "agent probe on {label} must return 404, got {body}"
        );
    }

    // 2. Guest probing create/get/decide on nonexistent vs existing private channel/request
    //    MUST uniformly receive 403 before channel/request lookup.
    for (label, ch_id) in [
        ("nonexistent channel", missing_ch),
        ("unjoined private channel", ch_priv_live),
    ] {
        let (st, body) = api(
            &client,
            Method::POST,
            &format!(
                "{base}/v1/workspaces/{}/channels/{ch_id}/agents/{agent_in}/access-requests",
                actors.ws
            ),
            &tok_guest,
            Some(json!({ "requestedTier": "since_approved" })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "guest create on {label} must return 403, got {body}"
        );
    }

    for (label, req_id) in [
        ("nonexistent request", missing_req.to_string()),
        ("existing private request", existing_priv_req_id.to_string()),
    ] {
        let (st_get, body_get) = api(
            &client,
            Method::GET,
            &format!(
                "{base}/v1/workspaces/{}/channel-access-requests/{req_id}",
                actors.ws
            ),
            &tok_guest,
            None,
        )
        .await;
        assert_eq!(
            st_get,
            StatusCode::FORBIDDEN,
            "guest GET on {label} must return 403, got {body_get}"
        );

        let (st_dec, body_dec) = api(
            &client,
            Method::POST,
            &format!(
                "{base}/v1/workspaces/{}/channel-access-requests/{req_id}/decision",
                actors.ws
            ),
            &tok_guest,
            Some(json!({ "approve": true })),
        )
        .await;
        assert_eq!(
            st_dec,
            StatusCode::FORBIDDEN,
            "guest decide on {label} must return 403, got {body_dec}"
        );
    }
}
