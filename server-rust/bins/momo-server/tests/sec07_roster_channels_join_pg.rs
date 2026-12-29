//! SEC-07 (#4245) — roster / channel list / invite-create / join assertions that
//! the retired Swift-era `scripts/verify_roster.sh`, `verify_channel_list.sh` and
//! `verify_join.sh` made and no Rust test did. Everything here goes through the
//! real HTTP router on `momo_app` (NOBYPASSRLS); fixtures are written as the
//! superuser so RLS does not hide setup.
//!
//! `#[ignore]` because it needs a real Postgres. Run:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-server --test sec07_roster_channels_join_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | what it pins |
//! |---|---|
//! | `roster_projection_membership_gate_and_tenant_isolation_over_http` | a `member` row without `workspace_membership` is not on the roster; the human row carries its email; an agent row never carries `baseUrl`; a no-membership token is 403; cross-tenant paths are 403 "workspace scope mismatch" in both directions; the other tenant's roster is only that tenant's rows |
//! | `channel_list_excludes_left_and_archived_and_honours_include_archived` | default list = active memberships of non-archived channels; `include_archived=true` (and the camel alias) adds archived channels with `archivedAtMs`, never a left one; every row's `workspaceId` is the requested workspace; names are returned; no-membership token 403; cross-tenant 403/isolation |
//! | `invite_create_and_regenerate_contract_and_admin_signup_chain` | default expiry is exactly 7 days; create body keys; `invite.created` audit target; `role:"owner"` is 400 with no row; regenerate revokes the old row (`revoked_by`, reason) and preserves role/max_uses of the new row, audit detail; admin-role invite makes an admin; that admin can create a member invite whose row is `created_by` the admin; the joiner can read the joined channel |
//! | `empty_password_login_is_401` | `password: ""` is 401 even for an account whose stored hash is the hash of `""` |
//! | `roster_online_is_read_from_the_transport_only_for_rows_the_viewer_may_see` | #4692: `online` is set on human rows the roster query returned and nowhere else — an agent row has no key, a guest's roster holds only people sharing a channel with them and nothing about anyone else the broker listed (an agent, a suspended member, another tenant's member, a person outside the guest's channels), and a client id the broker reported never reaches a response. Sabotage: pass `viewer_is_guest = false` to the roster query; drop the `kind != Human` guard in `apply_availability`; ask the broker for another workspace's channel |
//! | `roster_online_is_absent_not_false_when_the_broker_cannot_answer` | #4692: a broker that answers 503, an error envelope or nothing at all, and an instance with no transport credential, all return the same roster **without an `online` key on any row** — unknown is not offline. Sabotage: map `OnlineRead::Unavailable` to an empty set in `read_availability` |
//!
//! Harness contract is the same as `invite_lifecycle_conformance_pg.rs`:
//! `DATABASE_URL` connects as a superuser (migrations + `bootstrap_roles.sql`).
//! Fixture people are fictional (이도현·박서연·최민수·정하윤, `@example.test`).

mod common;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::State as AxumState;
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json as AxumJson, Router};

use common::login_with_password as login;
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::EphemeralSettings;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "sec07-roster-channels-join-app-signing-secret";
const OWNER_PASSWORD: &str = "sec07-owner-password";
const MEMBER_PASSWORD: &str = "sec07-member-password";
const JOIN_PASSWORD: &str = "sec07-join-password";
const AGENT_MODEL: &str = "hermes-agent";
/// A host nobody else in the repo uses, so its presence in a roster body can
/// only come from the agent row's `base_url` column.
const AGENT_BASE_URL_SENTINEL: &str = "sec07-agent-gateway.example.test";
const COMPANY: &str = "달무리 스튜디오";

// ---------------------------------------------------------------------------
// harness (same shape as invite_lifecycle_conformance_pg.rs)
// ---------------------------------------------------------------------------

async fn start_server(pool: PgPool) -> String {
    common::start_server_with_secret(pool, TEST_JWT_SECRET).await
}

// ---------------------------------------------------------------------------
// fixtures (superuser → RLS bypassed)
// ---------------------------------------------------------------------------

struct Person {
    id: Uuid,
    email: String,
    handle: String,
    display: String,
}

async fn seed_workspace(su: &PgPool, slug_hint: &str) -> Uuid {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(workspace)
        .bind(format!("{slug_hint}-{workspace}"))
        .bind(COMPANY)
        .execute(su)
        .await
        .expect("seed workspace");
    workspace
}

/// A login-able human. `workspace_role: None` seeds the `member` + `human` rows
/// **without** a `workspace_membership` row — the state R6/R11/C10 are about.
async fn seed_person(
    su: &PgPool,
    workspace: Uuid,
    workspace_role: Option<&str>,
    display: &str,
    hint: &str,
    password: &str,
) -> Person {
    let id = Uuid::new_v4();
    let handle = format!("{hint}-{}", &id.to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(display)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed member");
    if let Some(role) = workspace_role {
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
    }
    let email = format!("{hint}-{id}@example.test");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(id)
    .bind(workspace)
    .bind(&email)
    .bind(password)
    .execute(su)
    .await
    .expect("seed human");
    Person {
        id,
        email,
        handle,
        display: display.to_string(),
    }
}

async fn seed_channel(
    su: &PgPool,
    workspace: Uuid,
    kind: &str,
    name: &str,
    topic: Option<&str>,
    created_by: Uuid,
    archived: bool,
) -> Uuid {
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by, archived_at) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $6, CASE WHEN $7 THEN now() END)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(kind)
    .bind(name)
    .bind(topic)
    .bind(created_by)
    .bind(archived)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    channel
}

async fn seed_channel_member(
    su: &PgPool,
    workspace: Uuid,
    channel: Uuid,
    member: Uuid,
    role: &str,
    left: bool,
) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role, left_at) \
         VALUES ($1, $2, $3, $4::membership_role, CASE WHEN $5 THEN now() END)",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .bind(role)
    .bind(left)
    .execute(su)
    .await
    .expect("seed channel membership");
}

/// An agent member carrying a recognisable `base_url`.
async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid, handle: &str) -> Uuid {
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, \
                            max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, $3, $4, 4, 50, $5)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(AGENT_MODEL)
    .bind(format!("https://{AGENT_BASE_URL_SENTINEL}/v1"))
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
    .expect("seed agent workspace membership");
    agent
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

struct Attempt {
    status: u16,
    body: Value,
}

async fn send(builder: reqwest::RequestBuilder) -> Attempt {
    let response = builder.send().await.expect("request");
    let status = response.status().as_u16();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    Attempt { status, body }
}

fn error_message(body: &Value) -> &str {
    body["error"]["message"].as_str().unwrap_or("")
}

async fn try_login(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    email: &str,
    password: &str,
) -> Attempt {
    send(http.post(format!("{base}/v1/auth/login")).json(&json!({
        "email": email,
        "password": password,
        "workspace": workspace.to_string(),
    })))
    .await
}

async fn get(http: &reqwest::Client, base: &str, token: &str, path: &str) -> Attempt {
    send(http.get(format!("{base}{path}")).bearer_auth(token)).await
}

fn members(body: &Value) -> &Vec<Value> {
    body["members"].as_array().expect("members array")
}

fn row_by_id(body: &Value, id: Uuid) -> &Value {
    members(body)
        .iter()
        .find(|row| row["id"] == json!(id.to_string()))
        .unwrap_or_else(|| panic!("{id} must be on the roster: {body}"))
}

fn channel_names(body: &Value) -> Vec<String> {
    body["channels"]
        .as_array()
        .expect("channels array")
        .iter()
        .map(|channel| channel["name"].as_str().unwrap_or("<no name>").to_string())
        .collect()
}

fn channel_by_name<'a>(body: &'a Value, name: &str) -> &'a Value {
    body["channels"]
        .as_array()
        .expect("channels array")
        .iter()
        .find(|channel| channel["name"] == json!(name))
        .unwrap_or_else(|| panic!("channel {name} must be listed: {body}"))
}

// ---------------------------------------------------------------------------
// 1 — roster
// ---------------------------------------------------------------------------

/// verify_roster.sh R4, R6, R7, R11, R12, R14, R15.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn roster_projection_membership_gate_and_tenant_isolation_over_http() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;

    // Tenant A: owner 이도현, member 박서연, agent, and 최민수 who has member +
    // human rows but NO workspace_membership.
    let a_workspace = seed_workspace(&su, "sec07-roster-a").await;
    let owner = seed_person(
        &su,
        a_workspace,
        Some("owner"),
        "이도현",
        "dohyeon",
        OWNER_PASSWORD,
    )
    .await;
    let member = seed_person(
        &su,
        a_workspace,
        Some("member"),
        "박서연",
        "seoyeon",
        MEMBER_PASSWORD,
    )
    .await;
    let ghost = seed_person(&su, a_workspace, None, "최민수", "minsu", MEMBER_PASSWORD).await;
    let agent = seed_agent(&su, a_workspace, owner.id, "intern-bot").await;
    let general = seed_channel(
        &su,
        a_workspace,
        "public",
        "general",
        Some("전체 공지"),
        owner.id,
        false,
    )
    .await;
    for who in [owner.id, member.id, agent] {
        seed_channel_member(&su, a_workspace, general, who, "member", false).await;
    }

    // Tenant B: only 정하윤.
    let b_workspace = seed_workspace(&su, "sec07-roster-b").await;
    let b_owner = seed_person(
        &su,
        b_workspace,
        Some("owner"),
        "정하윤",
        "hayun",
        OWNER_PASSWORD,
    )
    .await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let owner_token = login(&http, &base, a_workspace, &owner.email, OWNER_PASSWORD).await;
    let b_token = login(&http, &base, b_workspace, &b_owner.email, OWNER_PASSWORD).await;
    let ghost_token = login(&http, &base, a_workspace, &ghost.email, MEMBER_PASSWORD).await;

    // -- R4 / R6 / R7: what the roster contains ----------------------------
    let a_roster = get(
        &http,
        &base,
        &owner_token,
        &format!("/v1/workspaces/{a_workspace}/roster"),
    )
    .await;
    assert_eq!(a_roster.status, 200, "{}", a_roster.body);
    let body = &a_roster.body;
    assert_eq!(
        members(body).len(),
        3,
        "owner + member + agent, and not the member row with no workspace_membership: {body}"
    );
    assert_eq!(body["humanCount"], 2, "{body}");
    assert_eq!(body["agentCount"], 1, "{body}");
    for row in members(body) {
        assert_eq!(
            row["workspaceId"],
            json!(a_workspace.to_string()),
            "a roster row from another workspace: {body}"
        );
    }

    // R6: absent by id, by handle and by email (three independent spellings).
    let text = body.to_string();
    assert!(
        !members(body)
            .iter()
            .any(|row| row["id"] == json!(ghost.id.to_string())),
        "a member without workspace_membership must not be on the roster: {body}"
    );
    assert!(
        !text.contains(&ghost.handle) && !text.contains(&ghost.email),
        "…and not leaked through any other field: {body}"
    );

    // R4: the human row names kind, handle and email.
    let owner_row = row_by_id(body, owner.id);
    assert_eq!(owner_row["kind"], "human");
    assert_eq!(owner_row["handle"], json!(owner.handle));
    assert_eq!(owner_row["displayName"], json!(owner.display));
    assert_eq!(owner_row["email"], json!(owner.email));
    assert_eq!(owner_row["role"], "owner");
    let member_row = row_by_id(body, member.id);
    assert_eq!(member_row["email"], json!(member.email));
    assert_eq!(member_row["handle"], json!(member.handle));

    // R7: an agent row never exposes the gateway it dials.
    let agent_row = row_by_id(body, agent);
    assert_eq!(agent_row["kind"], "agent");
    assert_eq!(agent_row["agentModel"], AGENT_MODEL);
    assert!(
        agent_row.get("email").is_none(),
        "an agent has no email: {agent_row}"
    );
    assert!(
        !text.contains(AGENT_BASE_URL_SENTINEL)
            && !text.contains("baseUrl")
            && !text.contains("base_url"),
        "the roster must not carry the agent's base_url in any key or value: {body}"
    );

    // -- R11: a token whose member has no workspace_membership --------------
    let ghost_roster = get(
        &http,
        &base,
        &ghost_token,
        &format!("/v1/workspaces/{a_workspace}/roster"),
    )
    .await;
    assert_eq!(ghost_roster.status, 403, "{}", ghost_roster.body);
    assert_eq!(error_message(&ghost_roster.body), "not a workspace member");

    // -- R12 / R15: the path workspace must be the token's workspace --------
    // The message is part of the assertion: without the scope guard the request
    // would still be 403, but from the *membership* guard ("not a workspace
    // member") — a different, weaker line of defence.
    let a_into_b = get(
        &http,
        &base,
        &owner_token,
        &format!("/v1/workspaces/{b_workspace}/roster"),
    )
    .await;
    assert_eq!(a_into_b.status, 403, "{}", a_into_b.body);
    assert_eq!(error_message(&a_into_b.body), "workspace scope mismatch");
    let b_into_a = get(
        &http,
        &base,
        &b_token,
        &format!("/v1/workspaces/{a_workspace}/roster"),
    )
    .await;
    assert_eq!(b_into_a.status, 403, "{}", b_into_a.body);
    assert_eq!(error_message(&b_into_a.body), "workspace scope mismatch");

    // -- R13 / R14: the other tenant's roster is exactly its own row --------
    let b_roster = get(
        &http,
        &base,
        &b_token,
        &format!("/v1/workspaces/{b_workspace}/roster"),
    )
    .await;
    assert_eq!(b_roster.status, 200, "{}", b_roster.body);
    let b_body = &b_roster.body;
    assert_eq!(members(b_body).len(), 1, "{b_body}");
    assert_eq!(b_body["humanCount"], 1, "{b_body}");
    assert_eq!(b_body["agentCount"], 0, "{b_body}");
    assert_eq!(members(b_body)[0]["id"], json!(b_owner.id.to_string()));
    for row in members(b_body) {
        assert_eq!(
            row["workspaceId"],
            json!(b_workspace.to_string()),
            "{b_body}"
        );
    }
    let b_text = b_body.to_string();
    for foreign in [
        owner.handle.as_str(),
        owner.email.as_str(),
        member.handle.as_str(),
        AGENT_BASE_URL_SENTINEL,
    ] {
        assert!(
            !b_text.contains(foreign),
            "tenant A data ({foreign}) leaked into tenant B's roster: {b_body}"
        );
    }
}

// ---------------------------------------------------------------------------
// 2 — channel list
// ---------------------------------------------------------------------------

/// verify_channel_list.sh C4, C6–C14.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn channel_list_excludes_left_and_archived_and_honours_include_archived() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;

    let a_workspace = seed_workspace(&su, "sec07-chan-a").await;
    let owner = seed_person(
        &su,
        a_workspace,
        Some("owner"),
        "이도현",
        "dohyeon",
        OWNER_PASSWORD,
    )
    .await;
    let ghost = seed_person(&su, a_workspace, None, "최민수", "minsu", MEMBER_PASSWORD).await;
    // Seeded in an order that is not the expected output order.
    let general = seed_channel(
        &su,
        a_workspace,
        "public",
        "general",
        Some("전체 공지"),
        owner.id,
        false,
    )
    .await;
    let lab = seed_channel(
        &su,
        a_workspace,
        "public",
        "agent-lab",
        Some("에이전트 실험실"),
        owner.id,
        false,
    )
    .await;
    let left = seed_channel(
        &su,
        a_workspace,
        "public",
        "left-room",
        None,
        owner.id,
        false,
    )
    .await;
    let archived = seed_channel(
        &su,
        a_workspace,
        "public",
        "archived-room",
        None,
        owner.id,
        true,
    )
    .await;
    let archived_left = seed_channel(
        &su,
        a_workspace,
        "public",
        "archived-left-room",
        None,
        owner.id,
        true,
    )
    .await;
    // The owner never joined this one.
    let hidden = seed_channel(
        &su,
        a_workspace,
        "private",
        "hidden-room",
        None,
        owner.id,
        false,
    )
    .await;
    for (channel, left_at) in [
        (general, false),
        (lab, false),
        (left, true),
        (archived, false),
        (archived_left, true),
    ] {
        seed_channel_member(&su, a_workspace, channel, owner.id, "member", left_at).await;
    }

    let b_workspace = seed_workspace(&su, "sec07-chan-b").await;
    let b_owner = seed_person(
        &su,
        b_workspace,
        Some("owner"),
        "정하윤",
        "hayun",
        OWNER_PASSWORD,
    )
    .await;
    let b_general = seed_channel(
        &su,
        b_workspace,
        "public",
        "b-general",
        Some("정하윤의 채널"),
        b_owner.id,
        false,
    )
    .await;
    seed_channel_member(&su, b_workspace, b_general, b_owner.id, "member", false).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, a_workspace, &owner.email, OWNER_PASSWORD).await;
    let b_token = login(&http, &base, b_workspace, &b_owner.email, OWNER_PASSWORD).await;
    let ghost_token = login(&http, &base, a_workspace, &ghost.email, MEMBER_PASSWORD).await;
    let list_path = format!("/v1/workspaces/{a_workspace}/channels");

    // -- C7 (+C4, C6): default list ---------------------------------------
    let default = get(&http, &base, &token, &list_path).await;
    assert_eq!(default.status, 200, "{}", default.body);
    assert_eq!(
        channel_names(&default.body),
        vec!["agent-lab".to_string(), "general".to_string()],
        "only active memberships of non-archived channels, public group by name: {}",
        default.body
    );
    for channel in default.body["channels"].as_array().unwrap() {
        assert_eq!(
            channel["workspaceId"],
            json!(a_workspace.to_string()),
            "{channel}"
        );
        assert_eq!(channel["kind"], "public", "{channel}");
        assert!(
            channel.get("archivedAtMs").is_none(),
            "a live channel has no archivedAtMs: {channel}"
        );
    }
    assert_eq!(
        channel_by_name(&default.body, "general")["id"],
        json!(general.to_string())
    );
    assert_eq!(
        channel_by_name(&default.body, "agent-lab")["topic"],
        "에이전트 실험실"
    );
    let default_text = default.body.to_string();
    for absent in [left, archived, archived_left, hidden] {
        assert!(
            !default_text.contains(&absent.to_string()),
            "{absent} must not be in the default list: {}",
            default.body
        );
    }

    // -- C8 / C9: include_archived ----------------------------------------
    for query in ["include_archived=true", "includeArchived=true"] {
        let with = get(&http, &base, &token, &format!("{list_path}?{query}")).await;
        assert_eq!(with.status, 200, "{query}: {}", with.body);
        assert_eq!(
            channel_names(&with.body),
            vec![
                "agent-lab".to_string(),
                "archived-room".to_string(),
                "general".to_string()
            ],
            "{query}: archived joins the list; left channels (archived or not) never do: {}",
            with.body
        );
        for channel in with.body["channels"].as_array().unwrap() {
            assert_eq!(
                channel["workspaceId"],
                json!(a_workspace.to_string()),
                "{channel}"
            );
        }
        let archived_row = channel_by_name(&with.body, "archived-room");
        assert!(
            archived_row["archivedAtMs"]
                .as_i64()
                .is_some_and(|ms| ms > 0),
            "{query}: an archived channel reports archivedAtMs: {archived_row}"
        );
        assert!(channel_by_name(&with.body, "general")
            .get("archivedAtMs")
            .is_none());
        let text = with.body.to_string();
        for absent in [left, archived_left, hidden] {
            assert!(
                !text.contains(&absent.to_string()),
                "{query}: {absent} leaked: {text}"
            );
        }
    }
    // Only the literal "true" opts in (`ChannelListQuery::include_archived`).
    let not_true = get(
        &http,
        &base,
        &token,
        &format!("{list_path}?include_archived=1"),
    )
    .await;
    assert_eq!(not_true.status, 200, "{}", not_true.body);
    assert_eq!(
        channel_names(&not_true.body),
        vec!["agent-lab".to_string(), "general".to_string()],
        "include_archived=1 is not the literal true: {}",
        not_true.body
    );

    // -- C10: no workspace_membership -------------------------------------
    let ghost_list = get(&http, &base, &ghost_token, &list_path).await;
    assert_eq!(ghost_list.status, 403, "{}", ghost_list.body);
    assert_eq!(error_message(&ghost_list.body), "not a workspace member");

    // -- C11 / C14: path workspace must be the token's --------------------
    let a_into_b = get(
        &http,
        &base,
        &token,
        &format!("/v1/workspaces/{b_workspace}/channels"),
    )
    .await;
    assert_eq!(a_into_b.status, 403, "{}", a_into_b.body);
    assert_eq!(error_message(&a_into_b.body), "workspace scope mismatch");
    let b_into_a = get(&http, &base, &b_token, &list_path).await;
    assert_eq!(b_into_a.status, 403, "{}", b_into_a.body);
    assert_eq!(error_message(&b_into_a.body), "workspace scope mismatch");

    // -- C12 / C13: the other tenant sees exactly its own channel ---------
    let b_list = get(
        &http,
        &base,
        &b_token,
        &format!("/v1/workspaces/{b_workspace}/channels?include_archived=true"),
    )
    .await;
    assert_eq!(b_list.status, 200, "{}", b_list.body);
    assert_eq!(
        channel_names(&b_list.body),
        vec!["b-general".to_string()],
        "{}",
        b_list.body
    );
    let b_row = &b_list.body["channels"][0];
    assert_eq!(b_row["workspaceId"], json!(b_workspace.to_string()));
    assert_eq!(b_row["id"], json!(b_general.to_string()));
    let b_text = b_list.body.to_string();
    for foreign in [general, lab, left, archived, archived_left, hidden] {
        assert!(
            !b_text.contains(&foreign.to_string()),
            "tenant A channel {foreign} leaked into tenant B: {b_text}"
        );
    }
}

// ---------------------------------------------------------------------------
// 3 — invite create / regenerate / admin signup chain
// ---------------------------------------------------------------------------

struct InviteRow {
    role: String,
    max_uses: i32,
    revoked: bool,
    revoked_by: Option<Uuid>,
    revocation_reason: Option<String>,
    created_by: Uuid,
}

async fn invite_row(su: &PgPool, invite: Uuid) -> InviteRow {
    let row: (String, i32, bool, Option<Uuid>, Option<String>, Uuid) = sqlx::query_as(
        "SELECT role::text, max_uses, revoked_at IS NOT NULL, revoked_by, \
                revocation_reason, created_by \
           FROM invite_code WHERE id = $1",
    )
    .bind(invite)
    .fetch_one(su)
    .await
    .expect("invite row");
    InviteRow {
        role: row.0,
        max_uses: row.1,
        revoked: row.2,
        revoked_by: row.3,
        revocation_reason: row.4,
        created_by: row.5,
    }
}

async fn invite_count(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*)::bigint FROM invite_code WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("count invites")
}

async fn workspace_role_of(su: &PgPool, workspace: Uuid, member: Uuid) -> Option<String> {
    sqlx::query_scalar(
        "SELECT role::text FROM workspace_membership WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace)
    .bind(member)
    .fetch_optional(su)
    .await
    .expect("workspace role")
}

/// `(actor_member_id, subject_member_id, detail)` of the single audit row for
/// `action` on `target`; panics if there is not exactly one.
async fn one_audit(
    su: &PgPool,
    workspace: Uuid,
    action: &str,
    target: Uuid,
) -> (Option<Uuid>, Option<Uuid>, Value) {
    let rows: Vec<(Option<Uuid>, Option<Uuid>, Value)> = sqlx::query_as(
        "SELECT actor_member_id, subject_member_id, detail FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 AND target_id = $3",
    )
    .bind(workspace)
    .bind(action)
    .bind(target)
    .fetch_all(su)
    .await
    .expect("audit rows");
    assert_eq!(rows.len(), 1, "exactly one {action} audit row for {target}");
    rows.into_iter().next().unwrap()
}

async fn create_invite(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    workspace: Uuid,
    payload: Value,
) -> Attempt {
    send(
        http.post(format!("{base}/v1/workspaces/{workspace}/invites"))
            .bearer_auth(token)
            .json(&payload),
    )
    .await
}

async fn post_join(http: &reqwest::Client, base: &str, code: &str, email: &str) -> Attempt {
    send(http.post(format!("{base}/v1/join")).json(&json!({
        "code": code,
        "email": email,
        "displayName": "박서연",
        "password": JOIN_PASSWORD,
    })))
    .await
}

fn joiner_email(hint: &str) -> String {
    format!("{hint}-{}@example.test", Uuid::new_v4())
}

/// verify_join.sh J2–J8, J10–J12, J17, J19, J20.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn invite_create_and_regenerate_contract_and_admin_signup_chain() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;

    let workspace = seed_workspace(&su, "sec07-join").await;
    let owner = seed_person(
        &su,
        workspace,
        Some("owner"),
        "이도현",
        "dohyeon",
        OWNER_PASSWORD,
    )
    .await;
    let general = seed_channel(
        &su,
        workspace,
        "public",
        "general",
        Some("전체 공지"),
        owner.id,
        false,
    )
    .await;
    seed_channel_member(&su, workspace, general, owner.id, "owner", false).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let owner_token = login(&http, &base, workspace, &owner.email, OWNER_PASSWORD).await;

    // -- J2 / J3 / J4: create with no expiresAtMs --------------------------
    let created = create_invite(
        &http,
        &base,
        &owner_token,
        workspace,
        json!({"role": "member", "maxUses": 2}),
    )
    .await;
    assert_eq!(created.status, 201, "{}", created.body);
    let mut keys: Vec<&str> = created
        .body
        .as_object()
        .expect("create body is an object")
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(keys, vec!["code", "invite"], "{}", created.body);
    assert!(
        created.body["code"]
            .as_str()
            .is_some_and(|code| code.len() > 6),
        "the raw code is returned once: {}",
        created.body
    );
    let invite = &created.body["invite"];
    let expires = invite["expiresAtMs"].as_i64().expect("expiresAtMs");
    let created_at = invite["createdAtMs"].as_i64().expect("createdAtMs");
    assert_eq!(
        expires - created_at,
        7 * 24 * 60 * 60 * 1000,
        "no expiresAtMs → exactly seven days: {invite}"
    );
    assert_eq!(invite["role"], "member");
    assert_eq!(invite["maxUses"], 2);
    assert_eq!(invite["createdBy"], json!(owner.id.to_string()));
    let created_id = Uuid::parse_str(invite["id"].as_str().expect("invite id")).unwrap();
    let (actor, _, detail) = one_audit(&su, workspace, "invite.created", created_id).await;
    assert_eq!(actor, Some(owner.id), "the creator is the audit actor");
    assert_eq!(detail["role"], "member", "{detail}");
    assert_eq!(detail["max_uses"], 2, "{detail}");
    assert!(
        !detail
            .to_string()
            .contains(created.body["code"].as_str().unwrap()),
        "an audit row never carries the code: {detail}"
    );

    // -- J5: owner is not an invitable role --------------------------------
    let before = invite_count(&su, workspace).await;
    let owner_invite = create_invite(
        &http,
        &base,
        &owner_token,
        workspace,
        json!({"role": "owner", "maxUses": 1}),
    )
    .await;
    assert_eq!(owner_invite.status, 400, "{}", owner_invite.body);
    assert_eq!(
        error_message(&owner_invite.body),
        "invite role must be admin or member"
    );
    assert_eq!(
        invite_count(&su, workspace).await,
        before,
        "a refused owner invite must not leave a row"
    );
    let owner_rows: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM invite_code WHERE workspace_id = $1 AND role = 'owner'",
    )
    .bind(workspace)
    .fetch_one(&su)
    .await
    .expect("owner invites");
    assert_eq!(owner_rows, 0);

    // -- J6 / J7 / J8: regenerate a non-default invite ---------------------
    // The role in one and the uses in the other, so "preserved" cannot be the column
    // default. (An invite for an admin is for one person: ADR-0243 D3.)
    for (role, max_uses) in [("admin", 1), ("member", 7)] {
        let source = create_invite(
            &http,
            &base,
            &owner_token,
            workspace,
            json!({"role": role, "maxUses": max_uses}),
        )
        .await;
        assert_eq!(source.status, 201, "{}", source.body);
        let source_id = Uuid::parse_str(source.body["invite"]["id"].as_str().unwrap()).unwrap();
        let regenerated = send(
            http.post(format!(
                "{base}/v1/workspaces/{workspace}/invites/{source_id}/regenerate"
            ))
            .bearer_auth(&owner_token),
        )
        .await;
        assert_eq!(regenerated.status, 201, "{}", regenerated.body);
        let new_invite = &regenerated.body["invite"];
        let new_id = Uuid::parse_str(new_invite["id"].as_str().unwrap()).unwrap();
        assert_ne!(new_id, source_id);
        assert_eq!(new_invite["role"], role, "{new_invite}");
        assert_eq!(new_invite["maxUses"], max_uses, "{new_invite}");
        assert!(new_invite.get("revokedAtMs").is_none(), "{new_invite}");

        let old_row = invite_row(&su, source_id).await;
        assert!(old_row.revoked, "the old invite must be revoked");
        assert_eq!(old_row.revoked_by, Some(owner.id));
        assert_eq!(old_row.revocation_reason.as_deref(), Some("regenerated"));
        let new_row = invite_row(&su, new_id).await;
        assert!(!new_row.revoked, "the replacement is live");
        assert_eq!(new_row.role, role);
        assert_eq!(new_row.max_uses, max_uses);
        assert_eq!(new_row.created_by, owner.id);
        let (_, _, regen_detail) = one_audit(&su, workspace, "invite.regenerated", source_id).await;
        assert_eq!(
            regen_detail["new_invite_id"],
            json!(new_id.to_string()),
            "{regen_detail}"
        );
        assert_eq!(regen_detail["role"], role, "{regen_detail}");
        assert_eq!(regen_detail["max_uses"], max_uses, "{regen_detail}");
    }

    // -- J10: an admin invite makes an admin -------------------------------
    let admin_invite = create_invite(
        &http,
        &base,
        &owner_token,
        workspace,
        json!({"role": "admin", "maxUses": 1}),
    )
    .await;
    assert_eq!(admin_invite.status, 201, "{}", admin_invite.body);
    let admin_code = admin_invite.body["code"].as_str().unwrap().to_string();
    let admin_invite_id =
        Uuid::parse_str(admin_invite.body["invite"]["id"].as_str().unwrap()).unwrap();
    let admin_join = post_join(&http, &base, &admin_code, &joiner_email("seoyeon-admin")).await;
    assert_eq!(admin_join.status, 201, "{}", admin_join.body);
    let admin_token = admin_join.body["accessToken"]
        .as_str()
        .expect("join returns an access token")
        .to_string();
    let admin_id = Uuid::parse_str(admin_join.body["member"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        workspace_role_of(&su, workspace, admin_id).await.as_deref(),
        Some("admin"),
        "the joiner holds the invite's role at workspace level"
    );

    // -- J19 / J20: redemption row and join audit name the right ids -------
    let redemption_id = Uuid::parse_str(admin_join.body["redemptionId"].as_str().unwrap()).unwrap();
    let redemption: (Uuid, Uuid, Uuid) = sqlx::query_as(
        "SELECT id, invite_code_id, member_id FROM invite_code_redemption \
          WHERE workspace_id = $1 AND invite_code_id = $2",
    )
    .bind(workspace)
    .bind(admin_invite_id)
    .fetch_one(&su)
    .await
    .expect("exactly one redemption row");
    assert_eq!(redemption, (redemption_id, admin_invite_id, admin_id));
    let (join_actor, join_subject, join_detail) =
        one_audit(&su, workspace, "invite.join", admin_invite_id).await;
    assert_eq!(join_actor, Some(admin_id));
    assert_eq!(join_subject, Some(admin_id));
    assert_eq!(join_detail["role"], "admin", "{join_detail}");

    // -- J11 / J12: the new admin (not an owner) mints a member invite -----
    let by_admin = create_invite(
        &http,
        &base,
        &admin_token,
        workspace,
        json!({"role": "member", "maxUses": 3}),
    )
    .await;
    assert_eq!(
        by_admin.status, 201,
        "an admin may create invites: {}",
        by_admin.body
    );
    let by_admin_id = Uuid::parse_str(by_admin.body["invite"]["id"].as_str().unwrap()).unwrap();
    let by_admin_row = invite_row(&su, by_admin_id).await;
    assert_eq!(by_admin_row.created_by, admin_id);
    assert_eq!(by_admin_row.role, "member");
    assert_eq!(by_admin_row.max_uses, 3);
    let by_admin_code = by_admin.body["code"].as_str().unwrap().to_string();
    let member_join = post_join(&http, &base, &by_admin_code, &joiner_email("minsu-member")).await;
    assert_eq!(member_join.status, 201, "{}", member_join.body);
    let joined_channels = member_join.body["memberships"]
        .as_array()
        .expect("memberships");
    assert!(!joined_channels.is_empty(), "{}", member_join.body);
    for membership in joined_channels {
        assert_eq!(membership["role"], "member", "{membership}");
    }
    let joined_member =
        Uuid::parse_str(member_join.body["member"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        workspace_role_of(&su, workspace, joined_member)
            .await
            .as_deref(),
        Some("member")
    );

    // -- J17: the join-issued token can read the channel it was put in -----
    let member_token = member_join.body["accessToken"].as_str().unwrap();
    let channel_id = joined_channels[0]["channelId"].as_str().unwrap();
    assert_eq!(channel_id, general.to_string());
    let messages = get(
        &http,
        &base,
        member_token,
        &format!("/v1/workspaces/{workspace}/channels/{channel_id}/messages"),
    )
    .await;
    assert_eq!(messages.status, 200, "{}", messages.body);
    assert!(messages.body["messages"].is_array(), "{}", messages.body);
}

// ---------------------------------------------------------------------------
// 4 — empty password
// ---------------------------------------------------------------------------

/// verify_join.sh J15. The account's stored hash is `momo_password_hash('')`,
/// the one shape for which "empty password" could otherwise authenticate.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn empty_password_login_is_401() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let workspace = seed_workspace(&su, "sec07-empty-pw").await;
    let person = seed_person(
        &su,
        workspace,
        Some("member"),
        "정하윤",
        "hayun",
        OWNER_PASSWORD,
    )
    .await;
    let blank = seed_person(&su, workspace, Some("member"), "최민수", "minsu", "").await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();

    let empty = try_login(&http, &base, workspace, &person.email, "").await;
    assert_eq!(empty.status, 401, "{}", empty.body);
    assert_eq!(error_message(&empty.body), "invalid credentials");

    let blank_hash = try_login(&http, &base, workspace, &blank.email, "").await;
    assert_eq!(
        blank_hash.status, 401,
        "an account whose hash is the hash of the empty string is still not enterable with \"\": {}",
        blank_hash.body
    );

    // The same account is not simply unusable.
    let ok = try_login(&http, &base, workspace, &person.email, OWNER_PASSWORD).await;
    assert_eq!(ok.status, 200, "{}", ok.body);
}

// ---------------------------------------------------------------------------
// 5 — roster availability (#4692, ADR-0160 ②)
// ---------------------------------------------------------------------------
//
// The roster carries `online` on a human row: does this person have a live
// connection to the workspace. It is read from Centrifugo's presence table by the
// api and **only ever looked up by rows the roster query already returned**, so
// what a viewer can learn is exactly the roster they may already read. The
// broker here is a stand-in that reports a presence table on purpose stuffed with
// people the viewer must never hear about.

/// A fragment no real id contains: if it shows up in a response, a presence
/// entry's `client` field (a device) leaked.
const BROKER_CLIENT_SENTINEL: &str = "broker-client-sentinel-";
const TEST_CENT_API_KEY: &str = "sec07-online-conformance-api-key";

type Rolls = Arc<HashMap<String, Vec<String>>>;

/// A Centrifugo that answers `POST /presence` for the channels it is given and
/// says `unknown channel` for every other — so a handler that asked about the
/// wrong workspace gets an error, not somebody else's table.
async fn spawn_presence_broker(rolls: HashMap<String, Vec<String>>) -> String {
    let app = Router::new()
        .route(
            "/presence",
            post(
                |AxumState(rolls): AxumState<Rolls>, AxumJson(body): AxumJson<Value>| async move {
                    let channel = body["channel"].as_str().unwrap_or_default().to_string();
                    match rolls.get(&channel) {
                        Some(users) => {
                            let mut presence = serde_json::Map::new();
                            for (index, user) in users.iter().enumerate() {
                                let client =
                                    format!("{BROKER_CLIENT_SENTINEL}{index}-{}", Uuid::new_v4());
                                presence.insert(
                                    client.clone(),
                                    json!({"user": user, "client": client}),
                                );
                            }
                            AxumJson(json!({"result": {"presence": presence}}))
                        }
                        None => {
                            AxumJson(json!({"error": {"code": 102, "message": "unknown channel"}}))
                        }
                    }
                },
            ),
        )
        .with_state(Arc::new(rolls));
    serve_on_loopback(app).await
}

/// A Centrifugo that is up and answers every call with a 503.
async fn spawn_failing_broker() -> String {
    let app = Router::new().route(
        "/presence",
        post(|| async { StatusCode::SERVICE_UNAVAILABLE }),
    );
    serve_on_loopback(app).await
}

async fn serve_on_loopback(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind broker stand-in");
    let address: SocketAddr = listener.local_addr().expect("broker address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{address}")
}

async fn start_server_with_broker(pool: PgPool, cent_api_url: Option<&str>) -> String {
    let mut state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        common::DEFAULT_REALTIME_URL.to_string(),
    );
    if let Some(url) = cent_api_url {
        state = state.with_ephemeral(EphemeralSettings {
            cent_api_url: Some(url.to_string()),
            cent_api_key: Some(TEST_CENT_API_KEY.to_string()),
            ..EphemeralSettings::default()
        });
    }
    common::serve_state(state).await
}

/// What the broker reports for a member: upper-case, as the connection token's
/// `sub` is.
fn broker_user(id: Uuid) -> String {
    id.to_string().to_uppercase()
}

struct Team {
    workspace: Uuid,
    owner: Person,
    alice: Person,
    bob: Person,
    guest: Person,
    agent: Uuid,
    suspended: Person,
}

/// One workspace, arranged so that every kind of person the broker might list
/// is present: a non-guest viewer (owner), two members (one connected, one not),
/// a guest who shares a channel with alice **only**, an agent, and a suspended
/// member.
async fn seed_team(su: &PgPool) -> Team {
    let workspace = seed_workspace(su, "sec07-online").await;
    let owner = seed_person(
        su,
        workspace,
        Some("owner"),
        "이도현",
        "owner",
        OWNER_PASSWORD,
    )
    .await;
    let alice = seed_person(
        su,
        workspace,
        Some("member"),
        "박서연",
        "alice",
        MEMBER_PASSWORD,
    )
    .await;
    let bob = seed_person(
        su,
        workspace,
        Some("member"),
        "최민수",
        "bob",
        MEMBER_PASSWORD,
    )
    .await;
    let guest = seed_person(
        su,
        workspace,
        Some("guest"),
        "정하윤",
        "guest",
        MEMBER_PASSWORD,
    )
    .await;
    let suspended = seed_person(
        su,
        workspace,
        Some("member"),
        "한지우",
        "suspended",
        MEMBER_PASSWORD,
    )
    .await;
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
        .bind(suspended.id)
        .execute(su)
        .await
        .expect("suspend a member");
    let agent = seed_agent(su, workspace, owner.id, "helper").await;

    // `shared`: the guest and alice. `private`: the owner and bob. The guest
    // shares nothing with the owner or bob.
    let shared = seed_channel(su, workspace, "public", "shared", None, alice.id, false).await;
    seed_channel_member(su, workspace, shared, alice.id, "owner", false).await;
    seed_channel_member(su, workspace, shared, guest.id, "member", false).await;
    let private = seed_channel(su, workspace, "private", "private", None, owner.id, false).await;
    seed_channel_member(su, workspace, private, owner.id, "owner", false).await;
    seed_channel_member(su, workspace, private, bob.id, "member", false).await;

    Team {
        workspace,
        owner,
        alice,
        bob,
        guest,
        agent,
        suspended,
    }
}

fn ids_of(body: &Value) -> Vec<String> {
    members(body)
        .iter()
        .map(|row| row["id"].as_str().unwrap_or_default().to_string())
        .collect()
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn roster_online_is_read_from_the_transport_only_for_rows_the_viewer_may_see() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let team = seed_team(&su).await;

    // Another tenant, with its own person and its own connected table. Its member
    // is in the presence table of the workspace under test **on purpose**: a broker
    // that listed a stranger there must still leave no trace in any response.
    let other_workspace = seed_workspace(&su, "sec07-online-other").await;
    let stranger = seed_person(
        &su,
        other_workspace,
        Some("owner"),
        "윤재민",
        "stranger",
        OWNER_PASSWORD,
    )
    .await;

    let mut rolls = HashMap::new();
    rolls.insert(
        momo_ephemeral::online_channel(team.workspace),
        vec![
            broker_user(team.owner.id),
            // lower-case on purpose: the id is the same person however it is spelled
            team.alice.id.to_string().to_lowercase(),
            broker_user(team.guest.id),
            // an agent (no availability), a suspended person (listed only to an
            // owner/admin who asks, since #5814, never with availability), a stranger:
            broker_user(team.agent),
            broker_user(team.suspended.id),
            broker_user(stranger.id),
            // a connection that names nobody
            String::new(),
        ],
    );
    rolls.insert(
        momo_ephemeral::online_channel(other_workspace),
        vec![broker_user(stranger.id)],
    );
    let broker = spawn_presence_broker(rolls).await;
    let base = start_server_with_broker(app_pool, Some(&broker)).await;
    let http = reqwest::Client::new();
    let roster_path = format!("/v1/workspaces/{}/roster", team.workspace);

    // -- a non-guest viewer: every person the roster lists, with their availability --
    let owner_token = login(
        &http,
        &base,
        team.workspace,
        &team.owner.email,
        OWNER_PASSWORD,
    )
    .await;
    let owner_view = get(&http, &base, &owner_token, &roster_path).await;
    assert_eq!(owner_view.status, 200, "{}", owner_view.body);
    let body = &owner_view.body;
    assert_eq!(
        row_by_id(body, team.owner.id)["online"],
        json!(true),
        "{body}"
    );
    assert_eq!(
        row_by_id(body, team.alice.id)["online"],
        json!(true),
        "the broker spelled her id in lower case; it is still her: {body}"
    );
    assert_eq!(
        row_by_id(body, team.guest.id)["online"],
        json!(true),
        "{body}"
    );
    assert_eq!(
        row_by_id(body, team.bob.id)["online"],
        json!(false),
        "bob is on the roster and the broker does not list him: offline, not unknown: {body}"
    );
    assert!(
        row_by_id(body, team.agent).get("online").is_none(),
        "an agent's liveness is its agent_run: the key is absent, not false (ADR-0160 D4): {body}"
    );
    let owner_ids = ids_of(body);
    assert!(
        !owner_ids.contains(&team.suspended.id.to_string()),
        "a suspended member is not on the roster, whatever the broker says: {body}"
    );
    let owner_text = body.to_string();
    for forbidden in [
        stranger.id.to_string(),
        BROKER_CLIENT_SENTINEL.to_string(),
        "conn_info".to_string(),
    ] {
        assert!(
            !owner_text.contains(&forbidden),
            "{forbidden} reached a response: {owner_text}"
        );
    }

    // #5814: the owner's members tab asks for suspended people. The row is listed
    // (so the suspension can be undone from the screen) but never with
    // availability, whatever the broker says.
    let asked = get(
        &http,
        &base,
        &owner_token,
        &format!("{roster_path}?include=suspended"),
    )
    .await;
    assert_eq!(asked.status, 200, "{}", asked.body);
    let body = &asked.body;
    let suspended_row = row_by_id(body, team.suspended.id);
    assert_eq!(suspended_row["status"], json!("suspended"), "{body}");
    assert!(
        suspended_row.get("online").is_none(),
        "a suspended member carries no availability, whatever the broker says: {body}"
    );
    let asked_text = body.to_string();
    for forbidden in [stranger.id.to_string(), BROKER_CLIENT_SENTINEL.to_string()] {
        assert!(
            !asked_text.contains(&forbidden),
            "{forbidden} reached a response: {asked_text}"
        );
    }

    // -- a guest: the roster's own narrowing, and nothing the broker said widens it --
    let guest_token = login(
        &http,
        &base,
        team.workspace,
        &team.guest.email,
        MEMBER_PASSWORD,
    )
    .await;
    let guest_view = get(&http, &base, &guest_token, &roster_path).await;
    assert_eq!(guest_view.status, 200, "{}", guest_view.body);
    let body = &guest_view.body;
    let mut guest_ids = ids_of(body);
    guest_ids.sort();
    let mut expected = vec![team.guest.id.to_string(), team.alice.id.to_string()];
    expected.sort();
    assert_eq!(
        guest_ids, expected,
        "a guest sees only people who share a channel with them: {body}"
    );
    assert_eq!(
        row_by_id(body, team.alice.id)["online"],
        json!(true),
        "{body}"
    );
    assert_eq!(
        row_by_id(body, team.guest.id)["online"],
        json!(true),
        "{body}"
    );
    let guest_text = body.to_string();
    for (what, hidden) in [
        ("the owner", team.owner.id.to_string()),
        ("the owner's handle", team.owner.handle.clone()),
        ("the owner's name", team.owner.display.clone()),
        ("bob", team.bob.id.to_string()),
        ("bob's handle", team.bob.handle.clone()),
        ("the agent", team.agent.to_string()),
        ("the suspended member", team.suspended.id.to_string()),
        ("another tenant's member", stranger.id.to_string()),
        (
            "a presence entry's device id",
            BROKER_CLIENT_SENTINEL.to_string(),
        ),
    ] {
        assert!(
            !guest_text.contains(&hidden),
            "{what} is outside this guest's roster and must leave no trace: {guest_text}"
        );
    }

    // -- the other tenant: its own table, none of ours --
    let stranger_token = login(
        &http,
        &base,
        other_workspace,
        &stranger.email,
        OWNER_PASSWORD,
    )
    .await;
    let stranger_view = get(
        &http,
        &base,
        &stranger_token,
        &format!("/v1/workspaces/{other_workspace}/roster"),
    )
    .await;
    assert_eq!(stranger_view.status, 200, "{}", stranger_view.body);
    assert_eq!(ids_of(&stranger_view.body), vec![stranger.id.to_string()]);
    assert_eq!(
        row_by_id(&stranger_view.body, stranger.id)["online"],
        json!(true)
    );
    let stranger_text = stranger_view.body.to_string();
    for ours in [team.owner.id, team.alice.id, team.bob.id, team.guest.id] {
        assert!(
            !stranger_text.contains(&ours.to_string()),
            "another tenant's roster must not mention {ours}: {stranger_text}"
        );
    }

    // -- an agents-only listing has no human row to annotate --
    let agents_only = get(
        &http,
        &base,
        &owner_token,
        &format!("{roster_path}?kind=agent"),
    )
    .await;
    assert_eq!(agents_only.status, 200, "{}", agents_only.body);
    assert!(members(&agents_only.body)
        .iter()
        .all(|row| row.get("online").is_none()));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn roster_online_is_absent_not_false_when_the_broker_cannot_answer() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let team = seed_team(&su).await;
    let roster_path = format!("/v1/workspaces/{}/roster", team.workspace);
    let http = reqwest::Client::new();

    // The control: a broker that answers. Without it, "no online key anywhere"
    // below would also pass on a server that never reads availability at all.
    let mut rolls = HashMap::new();
    rolls.insert(
        momo_ephemeral::online_channel(team.workspace),
        vec![broker_user(team.owner.id)],
    );
    let healthy = spawn_presence_broker(rolls).await;
    let base = start_server_with_broker(app_pool.clone(), Some(&healthy)).await;
    let token = login(
        &http,
        &base,
        team.workspace,
        &team.owner.email,
        OWNER_PASSWORD,
    )
    .await;
    let answered = get(&http, &base, &token, &roster_path).await;
    assert_eq!(answered.status, 200, "{}", answered.body);
    assert_eq!(
        row_by_id(&answered.body, team.owner.id)["online"],
        json!(true)
    );
    assert_eq!(
        row_by_id(&answered.body, team.alice.id)["online"],
        json!(false)
    );

    // Three ways of not answering, and the instance that was never given a transport.
    let failing = spawn_failing_broker().await;
    let silent_about_this_workspace = spawn_presence_broker(HashMap::new()).await; // `unknown channel`
    let refused = {
        // A port nothing listens on: bind, note the address, drop.
        let probe = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = probe.local_addr().expect("addr");
        drop(probe);
        format!("http://{address}")
    };
    let cases: [(&str, Option<&str>); 4] = [
        ("a broker answering 503", Some(&failing)),
        (
            "a broker with no such namespace",
            Some(&silent_about_this_workspace),
        ),
        ("a broker that refuses connections", Some(&refused)),
        ("an instance with no CENT_API_URL/KEY", None),
    ];
    for (what, url) in cases {
        let base = start_server_with_broker(app_pool.clone(), url).await;
        let token = login(
            &http,
            &base,
            team.workspace,
            &team.owner.email,
            OWNER_PASSWORD,
        )
        .await;
        let view = get(&http, &base, &token, &roster_path).await;
        assert_eq!(
            view.status, 200,
            "{what}: the roster itself must not depend on the broker: {}",
            view.body
        );
        assert!(
            ids_of(&view.body).contains(&team.alice.id.to_string()),
            "{what}: the roster is otherwise unchanged: {}",
            view.body
        );
        assert!(
            members(&view.body)
                .iter()
                .all(|row| row.get("online").is_none()),
            "{what}: unknown must not be reported as offline (no row may carry `online`): {}",
            view.body
        );
    }
}

/// #7168 (ADR-0229 D1-6 · R12): the four agent-identity doors judge the same sample the same way.
/// A guest shares two rooms with one agent (its owner is in neither) and no room with a teammate's
/// personal key agent; a plain teammate (not its owner) sees both; another workspace sees
/// neither. Sabotage:
/// drop the guest predicate from the roster query, the verdict from `list_by_agent`, or the
/// `addressed.retain` filter in `route_agent_mentions_in_tx` — the matching block goes red.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn agent_identity_doors_share_one_reader_verdict() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "doors-7168-a").await;
    let owner = seed_person(&su, ws, Some("owner"), "이도현", "dohyeon", OWNER_PASSWORD).await;
    let mate = seed_person(
        &su,
        ws,
        Some("member"),
        "박서연",
        "seoyeon",
        MEMBER_PASSWORD,
    )
    .await;
    let guest = seed_person(&su, ws, Some("guest"), "정하윤", "hayun", MEMBER_PASSWORD).await;
    let shared = seed_agent(&su, ws, owner.id, "doors-shared").await;
    let hidden = seed_agent(&su, ws, owner.id, "doors-hidden").await;
    sqlx::query(
        "UPDATE agent SET invocation_scope = 'owner_only', uses_owner_key = true, \
                classification = 'personal', classification_status = 'classified', \
                classification_source = 'self_registration', classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(hidden)
    .execute(&su)
    .await
    .expect("owner-only personal agent");
    let mut rooms = Vec::new();
    for (name, people) in [
        ("lobby", vec![guest.id, shared]),
        ("lobby-2", vec![guest.id, shared]),
        ("guest-alone", vec![guest.id]),
        ("team", vec![owner.id, mate.id, hidden]),
    ] {
        let room = seed_channel(&su, ws, "public", name, None, owner.id, false).await;
        for who in people {
            seed_channel_member(&su, ws, room, who, "member", false).await;
        }
        rooms.push(room);
    }
    let other = seed_workspace(&su, "doors-7168-b").await;
    let outsider = seed_person(&su, other, Some("owner"), "최민수", "minsu", OWNER_PASSWORD).await;

    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let mate_t = login(&http, &base, ws, &mate.email, MEMBER_PASSWORD).await;
    let guest_t = login(&http, &base, ws, &guest.email, MEMBER_PASSWORD).await;
    let outsider_t = login(&http, &base, other, &outsider.email, OWNER_PASSWORD).await;
    let agent_ids = |body: &Value| -> Vec<String> {
        let rows = members(body).iter().filter(|row| row["kind"] == "agent");
        rows.map(|row| row["id"].as_str().unwrap_or("").to_string())
            .collect()
    };

    // Doors 1 · 2 — the roster (the list) and its `kind=agent` search: verdict first, then count.
    for query in ["", "?kind=agent"] {
        let path = format!("/v1/workspaces/{ws}/roster{query}");
        let seen = get(&http, &base, &mate_t, &path).await;
        assert_eq!(seen.status, 200, "{}", seen.body);
        let ids = agent_ids(&seen.body);
        assert!(
            ids.contains(&hidden.to_string()),
            "a teammate's owner-only agent is on the roster"
        );
        assert_eq!(seen.body["agentCount"].as_u64(), Some(ids.len() as u64));
        let by_guest = get(&http, &base, &guest_t, &path).await;
        assert_eq!(
            agent_ids(&by_guest.body),
            vec![shared.to_string()],
            "two rooms, one row"
        );
        assert_eq!(by_guest.body["agentCount"], json!(1), "{}", by_guest.body);
        let text = by_guest.body.to_string();
        for leak in [
            owner.id.to_string(),
            owner.display.clone(),
            hidden.to_string(),
        ] {
            assert!(!text.contains(&leak), "guest roster carries {leak}: {text}");
        }
        let row = row_by_id(&by_guest.body, shared);
        let mut keys: Vec<&str> = row
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, GUEST_AGENT_ROW_KEYS, "guest agent row fields");
        let foreign = get(
            &http,
            &base,
            &outsider_t,
            &format!("/v1/workspaces/{other}/roster{query}"),
        )
        .await;
        assert!(
            !foreign.body.to_string().contains(&hidden.to_string()),
            "another workspace: 0"
        );
    }

    // Door 3 — direct id lookup: a hidden agent is the same 404 as an id that does not exist.
    let runs = |token: &str, workspace: Uuid, agent: Uuid| {
        let path = format!("/v1/workspaces/{workspace}/agents/{agent}/runs");
        let token = token.to_string();
        let (http, base) = (http.clone(), base.clone());
        async move { get(&http, &base, &token, &path).await }
    };
    assert_eq!(runs(&guest_t, ws, shared).await.status, 200);
    assert_eq!(runs(&mate_t, ws, hidden).await.status, 200);
    let probe = runs(&guest_t, ws, hidden).await;
    let nothing = runs(&guest_t, ws, Uuid::new_v4()).await;
    assert_eq!((probe.status, &probe.body), (404, &nothing.body));
    assert_eq!(
        runs(&outsider_t, other, hidden).await.status,
        404,
        "another workspace: 0"
    );

    // Door 4 — a mention typed by the guest addresses only an agent the guest may see.
    let send_url = format!("{base}/v1/workspaces/{ws}/channels/{}/messages", rooms[2]);
    for handle in ["doors-shared", "doors-hidden"] {
        let body = json!({ "clientMsgId": Uuid::new_v4(), "body": format!("@{handle} 안녕") });
        let sent = send(http.post(&send_url).bearer_auth(&guest_t).json(&body)).await;
        assert_eq!(sent.status, 201, "{}", sent.body);
    }
    let skipped = |agent: Uuid| {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM audit_log WHERE workspace_id = $1 \
               AND action = 'agent.mention.skipped' AND subject_member_id = $2",
        )
        .bind(ws)
        .bind(agent)
        .fetch_one(&su)
    };
    assert_eq!(
        skipped(shared).await.unwrap(),
        1,
        "a visible agent is addressed"
    );
    assert_eq!(
        skipped(hidden).await.unwrap(),
        0,
        "a hidden agent is not addressed"
    );
}

/// The agent row a guest reads (owner not on the guest's roster), pinned so a PR that adds a
/// field to it shows up here (#7168 · #7424 · ADR-0229 R12).
const GUEST_AGENT_ROW_KEYS: [&str; 20] = [
    "agentModel",
    "brain",
    "callableBy",
    "capabilities",
    "channelCount",
    "channelIds",
    "classificationStatus",
    "createdAtMs",
    "displayName",
    "handle",
    "id",
    "kind",
    "maxConcurrentRuns",
    "maxRunSteps",
    "origin",
    "paused",
    "role",
    "status",
    "updatedAtMs",
    "workspaceId",
];

/// Top-level keys of `GET /roster` for a guest viewer — pinned so additive fields never grow the
/// guest response (#7424 · ADR-0229 R12).
const GUEST_ROSTER_TOP_KEYS: [&str; 3] = ["agentCount", "humanCount", "members"];

async fn seed_applied_agent_avatar(su: &PgPool, workspace: Uuid, agent: Uuid) -> Uuid {
    // Minimal 1x1 PNG bytes.
    let png_bytes: Vec<u8> = vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    let image_id = Uuid::new_v4();
    // Migration 131: rows are born `staged` and then transition `staged → applied`.
    sqlx::query(
        "INSERT INTO agent_avatar_image \
            (id, workspace_id, member_id, proposed_by, source, mime, width, height, \
             size_bytes, sha256, bytes, status) \
         VALUES ($1, $2, $3, $3, 'generated', 'image/png', 1, 1, $4, sha256($5), $5, 'staged')",
    )
    .bind(image_id)
    .bind(workspace)
    .bind(agent)
    .bind(png_bytes.len() as i32)
    .bind(&png_bytes)
    .execute(su)
    .await
    .expect("seed staged agent avatar");
    sqlx::query("UPDATE agent_avatar_image SET status = 'applied' WHERE id = $1")
        .bind(image_id)
        .execute(su)
        .await
        .expect("apply agent avatar");
    sqlx::query("UPDATE member SET avatar_image_id = $1 WHERE workspace_id = $2 AND id = $3")
        .bind(image_id)
        .bind(workspace)
        .bind(agent)
        .execute(su)
        .await
        .expect("attach avatar_image_id");
    image_id
}

/// #7424 (ADR-0229 D1-1 · D1-6 · R12 · 「아8·아9 · 명부」): all eight identity doors agree on the
/// exact same sample (one positive + one negative per door), three roles (owner, regular teammate,
/// guest) receive exact unique counts with zero hidden-member count leak, a guest sharing rooms
/// only with an agent sees 0 owner names/ids and 0 added response fields, and only the owner
/// sees the personal subscription.
///
/// Sabotage: remove `members_visible_to_viewer_in_tx` from `member_avatar::content`,
/// `agents::allowed_models`, `agent_runs::list_by_agent`, `agent_mentions::route_agent_mentions_in_tx`,
/// `agent_owner_notifications::list`, `usage::load_visibility`, or `team_ai_tools::{list_members,
/// list_agent_runs}` — the corresponding door block turns red.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn eight_agent_identity_doors_agree_on_same_sample() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let ws = seed_workspace(&su, "eight-7424-a").await;
    let owner = seed_person(
        &su,
        ws,
        Some("owner"),
        "이도현",
        "dohyeon7424",
        OWNER_PASSWORD,
    )
    .await;
    let mate = seed_person(
        &su,
        ws,
        Some("member"),
        "박서연",
        "seoyeon7424",
        MEMBER_PASSWORD,
    )
    .await;
    let guest = seed_person(
        &su,
        ws,
        Some("guest"),
        "정하윤",
        "hayun7424",
        MEMBER_PASSWORD,
    )
    .await;

    let shared = seed_agent(&su, ws, owner.id, "shared7424").await;
    let hidden = seed_agent(&su, ws, owner.id, "hidden7424").await;
    sqlx::query(
        "UPDATE agent SET invocation_scope = 'workspace', classification = 'team', \
                classification_status = 'classified', classification_source = 'team_registration', \
                classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(shared)
    .execute(&su)
    .await
    .expect("classify shared team agent");
    sqlx::query(
        "UPDATE agent SET invocation_scope = 'owner_only', subscription_harness = 'claude_code', \
                classification = 'personal', classification_status = 'classified', \
                classification_source = 'self_registration', classified_at = now(), \
                config = jsonb_set(COALESCE(config, '{}'::jsonb), '{execution_mode}', '\"member_host\"') \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(hidden)
    .execute(&su)
    .await
    .expect("classify hidden owner-only personal agent");

    // Seed rooms: guest shares TWO rooms with `shared` (owner is in NEITHER), and NO room with
    // `hidden`. `mate` is in `team-room` with `owner` and `hidden`.
    let lobby_a = seed_channel(&su, ws, "public", "lobby-a", None, owner.id, false).await;
    let lobby_b = seed_channel(&su, ws, "public", "lobby-b", None, owner.id, false).await;
    let guest_alone = seed_channel(&su, ws, "public", "guest-alone", None, owner.id, false).await;
    let team_room = seed_channel(&su, ws, "private", "team-room", None, owner.id, false).await;
    for (ch, who) in [
        (lobby_a, guest.id),
        (lobby_a, shared),
        (lobby_b, guest.id),
        (lobby_b, shared),
        (guest_alone, guest.id),
        (team_room, owner.id),
        (team_room, mate.id),
        (team_room, hidden),
    ] {
        seed_channel_member(&su, ws, ch, who, "member", false).await;
    }

    // Seed applied avatars for both agents.
    let shared_img = seed_applied_agent_avatar(&su, ws, shared).await;
    let hidden_img = seed_applied_agent_avatar(&su, ws, hidden).await;

    // Seed messages for message search door.
    for (ch, author, body) in [
        (lobby_a, shared, "alpha7424 shared message"),
        (team_room, hidden, "omega7424 hidden message"),
    ] {
        sqlx::query(
            "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
                author_member_id, type, body) \
             VALUES ($1, $2, $3, 1, 1, 0, $4, 'text', $5)",
        )
        .bind(Uuid::new_v4())
        .bind(ws)
        .bind(ch)
        .bind(author)
        .bind(body)
        .execute(&su)
        .await
        .expect("seed search message");
        sqlx::query("UPDATE channel_seq SET last_seq = 1 WHERE channel_id = $1")
            .bind(ch)
            .execute(&su)
            .await
            .expect("bump channel_seq");
    }

    // Seed usage ledger rows for both agents (aggregate door).
    for (agent, model, tokens) in [
        (shared, "m-shared-7424", 1000),
        (hidden, "m-hidden-7424", 5000),
    ] {
        sqlx::query(
            "INSERT INTO usage_ledger (workspace_id, agent_member_id, model, prompt_tokens, completion_tokens, source) \
             VALUES ($1, $2, $3, $4, 100, 'measured')",
        )
        .bind(ws)
        .bind(agent)
        .bind(model)
        .bind(tokens)
        .execute(&su)
        .await
        .expect("seed usage");
    }

    // Seed audit-shaped owner notifications (audit door):
    // 1. owner's notice about `hidden` (positive for owner)
    // 2. guest's notice about `shared` (positive for guest — shared channel)
    // 3. guest's stale notice about `hidden` (negative for guest — hidden agent must be stripped)
    //    with action `removed`: the owner-keeps-own-removed carve-out must not apply to a guest
    for (agent, recipient, actor, action) in [
        (hidden, owner.id, mate.id, "paused"),
        (shared, guest.id, owner.id, "paused"),
        (hidden, guest.id, owner.id, "removed"),
    ] {
        let audit_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO audit_log (id, workspace_id, actor_member_id, subject_member_id, action, target_type, target_id, detail) \
             VALUES ($1, $2, $3, $4, 'agent.profile.paused', 'agent_profile', $4, '{}'::jsonb)",
        )
        .bind(audit_id)
        .bind(ws)
        .bind(actor)
        .bind(agent)
        .execute(&su)
        .await
        .expect("seed audit_log");
        sqlx::query(
            "INSERT INTO agent_owner_notification \
                (workspace_id, agent_member_id, recipient_member_id, actor_member_id, action, audit_log_id, summary_line) \
             VALUES ($1, $2, $3, $4, $6, $5, '관리자가 개인 에이전트의 응답을 멈췄어요')",
        )
        .bind(ws)
        .bind(agent)
        .bind(recipient)
        .bind(actor)
        .bind(audit_id)
        .bind(action)
        .execute(&su)
        .await
        .expect("seed owner notification");
    }

    // Foreign workspace for cross-tenant negative control.
    let other_ws = seed_workspace(&su, "eight-7424-b").await;
    let outsider = seed_person(
        &su,
        other_ws,
        Some("owner"),
        "최민수",
        "minsu7424",
        OWNER_PASSWORD,
    )
    .await;

    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let owner_t = login(&http, &base, ws, &owner.email, OWNER_PASSWORD).await;
    let mate_t = login(&http, &base, ws, &mate.email, MEMBER_PASSWORD).await;
    let guest_t = login(&http, &base, ws, &guest.email, MEMBER_PASSWORD).await;
    let outsider_t = login(&http, &base, other_ws, &outsider.email, OWNER_PASSWORD).await;

    let agent_ids = |body: &Value| -> Vec<String> {
        members(body)
            .iter()
            .filter(|row| row["kind"] == "agent")
            .map(|row| row["id"].as_str().unwrap_or("").to_string())
            .collect()
    };

    // ---- Door 1: Management list (GET /roster & /members) — 3 roles unique counts + guest zero growth
    for (label, token, exp_humans, exp_agents) in [
        ("owner", &owner_t, 3u64, 2u64),
        ("member", &mate_t, 3u64, 1u64),
        ("guest", &guest_t, 1u64, 1u64),
    ] {
        let resp = get(&http, &base, token, &format!("/v1/workspaces/{ws}/roster")).await;
        assert_eq!(resp.status, 200, "{label}: {}", resp.body);
        assert_eq!(
            resp.body["humanCount"].as_u64(),
            Some(exp_humans),
            "{label}"
        );
        assert_eq!(
            resp.body["agentCount"].as_u64(),
            Some(exp_agents),
            "{label}"
        );
        assert_eq!(
            members(&resp.body).len() as u64,
            exp_humans + exp_agents,
            "{label}: total rows match unique visible members"
        );
        let ids = agent_ids(&resp.body);
        assert_eq!(ids.len() as u64, exp_agents, "{label}: unique agent rows");
        assert_eq!(ids.contains(&hidden.to_string()), label == "owner");
        if label == "guest" {
            assert_eq!(ids, vec![shared.to_string()], "two rooms → one row");
            let text = resp.body.to_string();
            for leak in [
                owner.id.to_string(),
                owner.display.clone(),
                hidden.to_string(),
            ] {
                assert!(!text.contains(&leak), "guest roster leaked {leak}: {text}");
            }
            let mut top_keys: Vec<&str> = resp
                .body
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            top_keys.sort_unstable();
            assert_eq!(
                top_keys, GUEST_ROSTER_TOP_KEYS,
                "guest top-level keys must not grow"
            );
            let mut row_keys: Vec<&str> = row_by_id(&resp.body, shared)
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            row_keys.sort_unstable();
            // The sample agent is classified (`classification`, #6470) and carries an applied
            // photo (`avatarUrl`): both are pre-existing conditional guest row fields, so the
            // pin is the 20 base keys plus exactly those two — nothing else may appear.
            let mut expected_keys: Vec<&str> = GUEST_AGENT_ROW_KEYS.to_vec();
            expected_keys.extend(["avatarUrl", "classification"]);
            expected_keys.sort_unstable();
            assert_eq!(
                row_keys, expected_keys,
                "guest agent row keys must not grow"
            );
        }
    }
    let foreign_roster = get(
        &http,
        &base,
        &outsider_t,
        &format!("/v1/workspaces/{other_ws}/roster"),
    )
    .await;
    assert_eq!(foreign_roster.status, 200);
    assert!(
        !foreign_roster
            .body
            .to_string()
            .contains(&hidden.to_string()),
        "other workspace must see 0 of hidden personal agent"
    );

    // ---- Door 2: Search (GET /roster?kind=agent & GET /search/messages)
    let guest_search_roster = get(
        &http,
        &base,
        &guest_t,
        &format!("/v1/workspaces/{ws}/roster?kind=agent"),
    )
    .await;
    assert_eq!(guest_search_roster.status, 200);
    assert_eq!(
        agent_ids(&guest_search_roster.body),
        vec![shared.to_string()]
    );
    assert_eq!(guest_search_roster.body["agentCount"], json!(1));
    let msg_pos = get(
        &http,
        &base,
        &guest_t,
        &format!("/v1/workspaces/{ws}/search/messages?q=alpha7424"),
    )
    .await;
    assert_eq!(msg_pos.status, 200);
    assert_eq!(msg_pos.body["hits"].as_array().unwrap().len(), 1);
    let msg_neg = get(
        &http,
        &base,
        &guest_t,
        &format!("/v1/workspaces/{ws}/search/messages?q=omega7424"),
    )
    .await;
    assert_eq!(msg_neg.status, 200);
    assert!(msg_neg.body["hits"].as_array().unwrap().is_empty());

    // ---- Door 3: Direct ID lookup (GET /agents/{agent}/runs & /allowed-models)
    let absent = Uuid::new_v4();
    for suffix in ["runs", "allowed-models"] {
        let pos = get(
            &http,
            &base,
            &guest_t,
            &format!("/v1/workspaces/{ws}/agents/{shared}/{suffix}"),
        )
        .await;
        assert_eq!(pos.status, 200, "guest visible {suffix}: {}", pos.body);
        let neg = get(
            &http,
            &base,
            &guest_t,
            &format!("/v1/workspaces/{ws}/agents/{hidden}/{suffix}"),
        )
        .await;
        let missing = get(
            &http,
            &base,
            &guest_t,
            &format!("/v1/workspaces/{ws}/agents/{absent}/{suffix}"),
        )
        .await;
        assert_eq!(
            (neg.status, &neg.body),
            (404, &missing.body),
            "guest hidden {suffix} must match absent 404"
        );
    }

    // ---- Door 4: Photo (GET /members/{member}/avatar/content)
    let avatar_pos = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/members/{shared}/avatar/content?v={shared_img}"
        ))
        .bearer_auth(&guest_t)
        .send()
        .await
        .expect("guest visible avatar");
    assert_eq!(avatar_pos.status().as_u16(), 200);
    let avatar_mate = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/members/{hidden}/avatar/content?v={hidden_img}"
        ))
        .bearer_auth(&mate_t)
        .send()
        .await
        .expect("teammate avatar request");
    assert_eq!(avatar_mate.status().as_u16(), 404);
    let avatar_neg = get(
        &http,
        &base,
        &guest_t,
        &format!("/v1/workspaces/{ws}/members/{hidden}/avatar/content?v={hidden_img}"),
    )
    .await;
    let avatar_absent = get(
        &http,
        &base,
        &guest_t,
        &format!("/v1/workspaces/{ws}/members/{absent}/avatar/content"),
    )
    .await;
    assert_eq!(
        (avatar_neg.status, &avatar_neg.body),
        (404, &avatar_absent.body),
        "guest hidden avatar must match absent 404"
    );

    // ---- Door 5: Mention (POST /channels/{ch}/messages)
    let send_url = format!("{base}/v1/workspaces/{ws}/channels/{guest_alone}/messages");
    for handle in ["shared7424", "hidden7424"] {
        let body = json!({ "clientMsgId": Uuid::new_v4(), "body": format!("@{handle} 안녕") });
        let sent = send(http.post(&send_url).bearer_auth(&guest_t).json(&body)).await;
        assert_eq!(sent.status, 201, "{}", sent.body);
    }
    let skipped = |agent: Uuid| {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM audit_log WHERE workspace_id = $1 \
               AND action = 'agent.mention.skipped' AND subject_member_id = $2",
        )
        .bind(ws)
        .bind(agent)
        .fetch_one(&su)
    };
    assert_eq!(
        skipped(shared).await.unwrap(),
        1,
        "visible mention addressed"
    );
    assert_eq!(skipped(hidden).await.unwrap(), 0, "hidden mention ignored");

    // ---- Door 6: Audit-shaped owner notifications (GET /agent-owner-notifications)
    let owner_notifs = get(
        &http,
        &base,
        &owner_t,
        &format!("/v1/workspaces/{ws}/agent-owner-notifications"),
    )
    .await;
    assert_eq!(owner_notifs.status, 200);
    assert_eq!(
        owner_notifs.body["notifications"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        owner_notifs.body["notifications"][0]["agentMemberId"],
        json!(hidden.to_string())
    );
    let guest_notifs = get(
        &http,
        &base,
        &guest_t,
        &format!("/v1/workspaces/{ws}/agent-owner-notifications"),
    )
    .await;
    assert_eq!(guest_notifs.status, 200);
    let guest_rows = guest_notifs.body["notifications"].as_array().unwrap();
    assert_eq!(guest_rows.len(), 1, "guest sees only visible agent notice");
    assert_eq!(guest_rows[0]["agentMemberId"], json!(shared.to_string()));
    assert!(!guest_notifs.body.to_string().contains(&hidden.to_string()));
    let guest_filtered = get(
        &http,
        &base,
        &guest_t,
        &format!("/v1/workspaces/{ws}/agent-owner-notifications?agentMemberId={hidden}"),
    )
    .await;
    assert_eq!(guest_filtered.status, 200);
    assert!(guest_filtered.body["notifications"]
        .as_array()
        .unwrap()
        .is_empty());

    // ---- Door 7: Aggregates (GET /usage/agents & /usage/summary)
    let db_now: chrono::DateTime<chrono::Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&su)
        .await
        .expect("db clock");
    let to_param = db_now.to_rfc3339_opts(chrono::SecondsFormat::Micros, true);
    let owner_usage = get(
        &http,
        &base,
        &owner_t,
        &format!("/v1/workspaces/{ws}/usage/agents?to={to_param}"),
    )
    .await;
    assert_eq!(owner_usage.status, 200);
    assert_eq!(owner_usage.body["agents"].as_array().unwrap().len(), 2);
    assert_eq!(owner_usage.body["hiddenPersonalAgents"], json!(0));
    let guest_usage = get(
        &http,
        &base,
        &guest_t,
        &format!("/v1/workspaces/{ws}/usage/agents?to={to_param}"),
    )
    .await;
    assert_eq!(guest_usage.status, 200);
    assert_eq!(guest_usage.body["agents"].as_array().unwrap().len(), 1);
    assert_eq!(
        guest_usage.body["agents"][0]["agentMemberId"],
        json!(shared.to_string())
    );
    assert_eq!(
        guest_usage.body["hiddenPersonalAgents"],
        json!(0),
        "unshared personal agent must not leak into guest hiddenPersonalAgents count"
    );
    assert!(!guest_usage.body.to_string().contains(&hidden.to_string()));
    let guest_summary = get(
        &http,
        &base,
        &guest_t,
        &format!("/v1/workspaces/{ws}/usage/summary?to={to_param}"),
    )
    .await;
    assert_eq!(guest_summary.status, 200);
    assert!(!guest_summary.body.to_string().contains(&hidden.to_string()));

    // ---- Door 8: Helper response (momo_workspace_actions::team_ai_tools under momo_helper_read)
    use momo_workspace_actions::team_ai_tools::{
        enter_helper_read_role, execute_read_tool_in_tx, load_scope_in_tx, Audience, ToolOutcome,
    };
    // The workspace's designated team AI is the only identity `load_scope_in_tx` gives a channel
    // scope (#7788: an ordinary agent, like `shared`, gets an empty audience). Seed it last so the
    // earlier doors' rosters and samples are unchanged.
    let helper = seed_agent(&su, ws, owner.id, "helper7424").await;
    sqlx::query(
        "UPDATE workspace SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), \
                '{team_ai_agent_member_id}', to_jsonb($2::text)) WHERE id = $1",
    )
    .bind(ws)
    .bind(helper.to_string())
    .execute(&su)
    .await
    .expect("designate the team AI helper");
    // Guest helper scope in lobby_a (guest room → shared only).
    let (guest_list, guest_runs_pos, guest_runs_neg, guest_runs_absent) =
        momo_db::with_tenant_tx(&su, ws, move |conn| {
            Box::pin(async move {
                enter_helper_read_role(conn).await?;
                let scope = load_scope_in_tx(conn, ws, helper, guest.id, lobby_a).await?;
                let list =
                    execute_read_tool_in_tx(conn, &scope, "list_members", &json!({})).await?;
                let runs_pos = execute_read_tool_in_tx(
                    conn,
                    &scope,
                    "list_agent_runs",
                    &json!({ "agent": "@shared7424" }),
                )
                .await?;
                let runs_neg = execute_read_tool_in_tx(
                    conn,
                    &scope,
                    "list_agent_runs",
                    &json!({ "agent": "@hidden7424" }),
                )
                .await?;
                let runs_absent = execute_read_tool_in_tx(
                    conn,
                    &scope,
                    "list_agent_runs",
                    &json!({ "agent": "@nonexistent7424" }),
                )
                .await?;
                Ok((list, runs_pos, runs_neg, runs_absent))
            })
        })
        .await
        .expect("helper read tx");
    match guest_list {
        ToolOutcome::Data(text) => {
            assert!(text.contains("shared7424"), "visible agent listed: {text}");
            assert!(!text.contains("hidden7424"), "hidden agent absent: {text}");
            assert!(
                !text.contains(&owner.display),
                "hidden owner absent: {text}"
            );
        }
        other => panic!("expected Data from guest list_members, got {other:?}"),
    }
    // In a helper DM the requester reads workspace names through the same roster rule.
    for viewer in [owner.id, mate.id, guest.id] {
        let dm = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
             VALUES ($1, $2, 'dm', $3, $4)",
        )
        .bind(dm)
        .bind(ws)
        .bind(format!("{viewer}:{helper}"))
        .bind(viewer)
        .execute(&su)
        .await
        .expect("helper dm");
        for member in [viewer, helper] {
            seed_channel_member(&su, ws, dm, member, "member", false).await;
        }
        let list = momo_db::with_tenant_tx(&su, ws, move |conn| {
            Box::pin(async move {
                enter_helper_read_role(conn).await?;
                let scope = load_scope_in_tx(conn, ws, helper, viewer, dm).await?;
                assert_eq!(scope.audience, Audience::RequesterView);
                execute_read_tool_in_tx(conn, &scope, "list_members", &json!({})).await
            })
        })
        .await
        .expect("helper dm list_members");
        let ToolOutcome::Data(text) = list else {
            panic!("expected Data from the helper DM, got {list:?}");
        };
        assert!(text.contains("shared7424"), "visible agent listed: {text}");
        assert_eq!(text.contains("hidden7424"), viewer == owner.id, "{text}");
        assert_eq!(text.contains(&owner.display), viewer != guest.id, "{text}");
    }
    assert!(
        matches!(guest_runs_pos, ToolOutcome::Data(_)),
        "guest list_agent_runs for visible agent must succeed: {guest_runs_pos:?}"
    );
    assert_eq!(
        guest_runs_neg,
        ToolOutcome::NotFound,
        "guest list_agent_runs for hidden agent must be NotFound"
    );
    assert_eq!(
        guest_runs_neg, guest_runs_absent,
        "hidden agent handle must match absent handle"
    );
}

/// #7424 (ADR-0228 · ADR-0229 「아8·아9 · 명부」):
/// 1. Visible unique agent counts 0 · 1 · 4 produce overview cards 0 · 1 · 3 in exact
///    `mine` → `team` → `teammates` order, with duplicate channel paths counted once.
/// 2. Each of the five sections (`local_machine`, `our_space`, `teammate_agents`, `team_agents`,
///    `external`) distinguishes an empty list (`200`, `members: []`) from permission refusal (`403`).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn roster_overview_zero_one_four_and_five_sections_empty_vs_forbidden() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let ws = seed_workspace(&su, "sections-7424").await;
    let owner = seed_person(&su, ws, Some("owner"), "이도현", "secowner", OWNER_PASSWORD).await;
    let mate = seed_person(
        &su,
        ws,
        Some("member"),
        "박서연",
        "secmate",
        MEMBER_PASSWORD,
    )
    .await;
    let guest = seed_person(
        &su,
        ws,
        Some("guest"),
        "정하윤",
        "secguest",
        MEMBER_PASSWORD,
    )
    .await;
    // Member row with NO workspace_membership → 403 across all five sections.
    let outsider = seed_person(&su, ws, None, "최민수", "secout", MEMBER_PASSWORD).await;

    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let mate_t = login(&http, &base, ws, &mate.email, MEMBER_PASSWORD).await;
    let guest_t = login(&http, &base, ws, &guest.email, MEMBER_PASSWORD).await;
    let outsider_t = login(&http, &base, ws, &outsider.email, MEMBER_PASSWORD).await;

    // ---- 0 visible unique agents → overview 0 cards, all 5 sections empty (200) vs forbidden (403)
    let r0 = get(
        &http,
        &base,
        &mate_t,
        &format!("/v1/workspaces/{ws}/roster"),
    )
    .await;
    assert_eq!(r0.status, 200);
    assert_eq!(r0.body["agentCount"], json!(0));
    assert_eq!(r0.body["agentOverview"]["totalCount"], json!(0));
    assert_eq!(
        r0.body["agentOverview"]["items"].as_array().unwrap().len(),
        0
    );
    assert_eq!(
        r0.body["agentOverview"]["groups"].as_array().unwrap().len(),
        0
    );

    for section in [
        "local_machine",
        "our_space",
        "teammate_agents",
        "team_agents",
        "external",
    ] {
        let empty = get(
            &http,
            &base,
            &mate_t,
            &format!("/v1/workspaces/{ws}/roster?section={section}"),
        )
        .await;
        assert_eq!(empty.status, 200, "empty {section}: {}", empty.body);
        assert_eq!(empty.body["agentCount"], json!(0));
        assert!(empty.body["members"].as_array().unwrap().is_empty());

        let denied = get(
            &http,
            &base,
            &outsider_t,
            &format!("/v1/workspaces/{ws}/roster?section={section}"),
        )
        .await;
        assert_eq!(denied.status, 403, "forbidden {section}: {}", denied.body);
        assert_ne!(empty.status, denied.status, "{section}: empty != forbidden");
    }
    // Guest is additionally forbidden on personal local/workspace sections (`local_machine`, `our_space`).
    for guest_denied_sec in ["local_machine", "our_space"] {
        let denied = get(
            &http,
            &base,
            &guest_t,
            &format!("/v1/workspaces/{ws}/roster?section={guest_denied_sec}"),
        )
        .await;
        assert_eq!(
            denied.status, 403,
            "guest {guest_denied_sec}: {}",
            denied.body
        );
    }
    let guest_empty_team = get(
        &http,
        &base,
        &guest_t,
        &format!("/v1/workspaces/{ws}/roster?section=team_agents"),
    )
    .await;
    assert_eq!(guest_empty_team.status, 200);
    assert_eq!(guest_empty_team.body["agentCount"], json!(0));
    let mut g_keys: Vec<&str> = guest_empty_team
        .body
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    g_keys.sort_unstable();
    assert_eq!(g_keys, GUEST_ROSTER_TOP_KEYS);

    // ---- 1 visible unique agent (in 2 channels) → overview 1 card, counted once
    let team_agent = seed_agent(&su, ws, owner.id, "team-one-7424").await;
    sqlx::query(
        "UPDATE agent SET invocation_scope = 'workspace', classification = 'team', \
                classification_status = 'classified', classification_source = 'team_registration', \
                classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(team_agent)
    .execute(&su)
    .await
    .unwrap();
    let ch1 = seed_channel(&su, ws, "public", "c1-7424", None, owner.id, false).await;
    let ch2 = seed_channel(&su, ws, "public", "c2-7424", None, owner.id, false).await;
    for (ch, who) in [
        (ch1, mate.id),
        (ch1, team_agent),
        (ch2, mate.id),
        (ch2, team_agent),
    ] {
        seed_channel_member(&su, ws, ch, who, "member", false).await;
    }

    let r1 = get(
        &http,
        &base,
        &mate_t,
        &format!("/v1/workspaces/{ws}/roster"),
    )
    .await;
    assert_eq!(r1.status, 200);
    assert_eq!(r1.body["agentCount"], json!(1));
    assert_eq!(r1.body["agentOverview"]["totalCount"], json!(1));
    assert_eq!(
        r1.body["agentOverview"]["items"].as_array().unwrap().len(),
        1
    );
    assert_eq!(r1.body["agentOverview"]["items"][0]["group"], json!("team"));

    // ---- 4 visible unique agents (1 mine + 1 team + 2 teammates) → overview 3 cards in
    //      exact `mine` → `team` → `teammates` order
    let my_local = seed_agent(&su, ws, mate.id, "my-local-7424").await;
    let owner_p1 = seed_agent(&su, ws, owner.id, "owner-p1-7424").await;
    let owner_p2 = seed_agent(&su, ws, owner.id, "owner-p2-7424").await;
    for (aid, exec_mode) in [
        (my_local, "member_host"),
        (owner_p1, "hosted_dial_in"),
        (owner_p2, "shared_runner"),
    ] {
        sqlx::query(
            "UPDATE agent SET personal_external_owner_id = CASE WHEN $3 = 'hosted_dial_in' THEN owner_human_id END, \
                    classification = 'personal', classification_status = 'classified', classification_source = 'self_registration', \
                    classified_at = now(), \
                    config = jsonb_set(COALESCE(config, '{}'::jsonb), '{execution_mode}', to_jsonb($3::text)) \
              WHERE workspace_id = $1 AND member_id = $2",
        )
        .bind(ws)
        .bind(aid)
        .bind(exec_mode)
        .execute(&su)
        .await
        .unwrap();
    }

    let r4 = get(
        &http,
        &base,
        &mate_t,
        &format!("/v1/workspaces/{ws}/roster"),
    )
    .await;
    assert_eq!(r4.status, 200);
    assert_eq!(r4.body["agentCount"], json!(4));
    assert_eq!(r4.body["agentOverview"]["totalCount"], json!(4));
    let items = r4.body["agentOverview"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 3, "4 visible agents → 3 overview cards");
    let item_groups: Vec<&str> = items
        .iter()
        .map(|item| item["group"].as_str().unwrap())
        .collect();
    assert_eq!(item_groups, vec!["mine", "team", "teammates"]);
    let group_order: Vec<&str> = r4.body["agentOverview"]["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["group"].as_str().unwrap())
        .collect();
    assert_eq!(group_order, vec!["mine", "team", "teammates"]);

    // Sum of the five sections equals unique visible agent count (4).
    let section_sum: u64 = r4.body["agentSections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["count"].as_u64().unwrap())
        .sum();
    assert_eq!(section_sum, 4);
}

/// ADR-0198 D7 · ADR-0229 R12. Handles sort private rows first, including one in
/// the guest's room. The first page must fill from the same set as the full list.
#[tokio::test]
#[ignore = "needs isolated PostgreSQL"]
async fn personal_cli_visibility_across_roster_and_direct_reads() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "cli-roster").await;
    let mut people = Vec::new();
    for (name, role) in [
        ("holder", "member"),
        ("peer", "member"),
        ("admin", "admin"),
        ("owner", "owner"),
        ("guest", "guest"),
    ] {
        people.push(seed_person(&su, ws, Some(role), name, name, MEMBER_PASSWORD).await);
    }
    let holder = people[0].id;
    let shared = seed_channel(&su, ws, "public", "shared", None, holder, false).await;
    let room = seed_channel(&su, ws, "public", "mentions", None, holder, false).await;
    for person in &people {
        for channel in [shared, room] {
            seed_channel_member(&su, ws, channel, person.id, "member", false).await;
        }
    }

    let mut cases = Vec::new();
    // Handle, harness, alias flag, visible to other readers.
    for (handle, harness, alias, public) in [
        ("a-seated", Some("claude_code"), true, false),
        ("b-enabled", Some("codex"), true, false),
        ("c-disabled", Some("grok_build"), true, false),
        ("d-unpaired", Some("antigravity"), true, false),
        ("e-legacy", Some("codex"), false, false),
        ("f-pending", Some("claude_code"), false, false),
        ("g-team", Some("codex"), false, true),
        ("h-server", None, false, true),
        ("i-external", None, false, true),
        ("j-key", None, false, true),
    ] {
        let id = seed_agent(&su, ws, holder, handle).await;
        let active = handle != "c-disabled";
        let mode = match handle {
            "i-external" | "e-legacy" | "g-team" => "hosted_dial_in",
            _ if alias => "member_host",
            _ => "shared_runner",
        };
        sqlx::query(
            "UPDATE agent SET invocation_scope = CASE WHEN $2::text IS NOT NULL OR $3 THEN 'owner_only' ELSE 'workspace' END, \
                    subscription_harness = $2, uses_owner_key = $3, personal_agent = $4, \
                    config = jsonb_build_object('execution_mode', $5::text), \
                    classification = CASE WHEN $6 THEN NULL WHEN $7 THEN 'team' ELSE 'personal' END, \
                    classification_status = CASE WHEN $6 THEN 'pending' ELSE 'classified' END, \
                    classification_source = CASE WHEN $6 THEN NULL WHEN $7 THEN 'team_registration' ELSE 'self_registration' END, \
                    classified_at = CASE WHEN NOT $6 THEN now() END, \
                    personal_external_owner_id = CASE WHEN $8 THEN owner_human_id END \
              WHERE member_id = $1",
        )
        .bind(id)
        .bind(harness)
        .bind(handle == "j-key")
        .bind(alias)
        .bind(mode)
        .bind(handle == "f-pending")
        .bind(handle == "g-team")
        .bind(handle == "i-external")
        .execute(&su)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by) VALUES ($1,$2,$3)",
        )
        .bind(id)
        .bind(ws)
        .bind(holder)
        .execute(&su)
        .await
        .unwrap();
        if handle == "b-enabled" {
            // Keep the earlier connection on a converted alias.
            sqlx::query(
                "UPDATE agent SET model='hosted-agent', base_url='https://hosted-agent.invalid/disabled', \
                 config=jsonb_build_object('execution_mode','hosted_dial_in') WHERE member_id=$1",
            )
            .bind(id)
            .execute(&su)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO hosted_agent_connection (workspace_id, agent_member_id, status, created_by, \
                      pairing_consumed_at, detected_at, detected_by) \
                 VALUES ($1,$2,'expired',$3,now(),now(),$2)",
            )
            .bind(ws)
            .bind(id)
            .bind(holder)
            .execute(&su)
            .await
            .unwrap();
            sqlx::query(
                "UPDATE agent SET config=jsonb_build_object('execution_mode','member_host') WHERE member_id=$1",
            )
            .bind(id)
            .execute(&su)
            .await
            .unwrap();
        }
        if public || matches!(handle, "a-seated" | "e-legacy" | "f-pending") {
            seed_channel_member(&su, ws, shared, id, "member", false).await;
        }
        let image = seed_applied_agent_avatar(&su, ws, id).await;
        if !active {
            sqlx::query("UPDATE member SET status='suspended' WHERE id=$1")
                .bind(id)
                .execute(&su)
                .await
                .unwrap();
            sqlx::query("UPDATE agent SET personal_disabled_at=now() WHERE member_id=$1")
                .bind(id)
                .execute(&su)
                .await
                .unwrap();
        }
        cases.push((handle, id, image, active, public));
    }

    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let path = format!("/v1/workspaces/{ws}");
    for person in &people {
        let token = login(&http, &base, ws, &person.email, MEMBER_PASSWORD).await;
        let mine = person.id == holder;
        let expected: Vec<_> = cases
            .iter()
            .filter(|(_, _, _, active, public)| *active && (mine || *public))
            .map(|(_, id, ..)| id.to_string())
            .collect();
        for limit in [1, 500] {
            let page = get(
                &http,
                &base,
                &token,
                &format!("{path}/roster?kind=agent&limit={limit}"),
            )
            .await;
            assert_eq!(page.status, 200, "{}", page.body);
            let ids = &expected[..limit.min(expected.len())];
            assert_eq!(ids_of(&page.body), ids, "{} limit {limit}", person.display);
            assert_eq!(page.body["agentCount"], json!(ids.len()));
            if person.display != "guest" {
                assert_eq!(page.body["agentOverview"]["totalCount"], json!(ids.len()));
            }
        }
        let open = |id: Uuid| {
            send(
                http.post(format!("{base}{path}/dms"))
                    .bearer_auth(&token)
                    .json(&json!({"memberId": id})),
            )
        };
        let missing = open(Uuid::new_v4()).await;
        assert_eq!(missing.status, 404);
        for &(handle, id, image, active, public) in &cases {
            let label = format!("{} / {handle}", person.display);
            let visible = mine || public;
            let listed = visible && active;
            let runs = get(&http, &base, &token, &format!("{path}/agents/{id}/runs")).await;
            assert_eq!(runs.status, if listed { 200 } else { 404 }, "{label} runs");
            let profile = get(&http, &base, &token, &format!("{path}/agents/{id}/profile")).await;
            let editor = mine
                || (handle == "g-team" && matches!(person.display.as_str(), "owner" | "admin"));
            assert_eq!(
                profile.status,
                if !listed {
                    404
                } else if editor {
                    200
                } else {
                    403
                },
                "{label} profile {}",
                profile.body
            );
            let avatar = get(
                &http,
                &base,
                &token,
                &format!("{path}/members/{id}/avatar/content?v={image}"),
            )
            .await;
            assert_eq!(
                avatar.status,
                if visible { 200 } else { 404 },
                "{label} avatar"
            );

            // The mention room has no agent seats. A visible name reaches the delivery
            // gate and leaves a skip, while an invisible name addresses nobody.
            let sent = send(
                http.post(format!("{base}{path}/channels/{room}/messages"))
                    .bearer_auth(&token)
                    .json(
                        &json!({"clientMsgId": Uuid::new_v4(), "body": format!("@{handle} 확인")}),
                    ),
            )
            .await;
            assert_eq!(sent.status, 201, "{label} {}", sent.body);
            let message: Uuid = serde_json::from_value(sent.body["id"].clone()).unwrap();
            let addressed: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM audit_log WHERE workspace_id=$1 AND target_id=$2 \
                  AND subject_member_id=$3 AND action='agent.mention.skipped')",
            )
            .bind(ws)
            .bind(message)
            .bind(id)
            .fetch_one(&su)
            .await
            .unwrap();
            assert_eq!(addressed, listed, "{label} mention");
            let dm = open(id).await;
            if listed {
                assert_eq!(dm.status, 201, "{label} DM {}", dm.body);
            } else {
                assert_eq!((dm.status, &dm.body), (404, &missing.body), "{label} DM");
                assert!(!sent.body.to_string().contains(&id.to_string()), "{label}");
            }
        }
    }
}
