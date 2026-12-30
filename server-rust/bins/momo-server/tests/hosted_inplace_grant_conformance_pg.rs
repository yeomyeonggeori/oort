//! ADR-0162 증보 5 G1~G6 (#3857) — the in-place 「이 채널에서 쓰기」 card, end
//! to end through the real Axum router on a `momo_app` (NOBYPASSRLS) pool.
//!
//! | test | G6 | proves |
//! |---|---|---|
//! | `an_unapproved_mention_holds_a_run_and_raises_one_card_with_no_job` | ① ⑥ | run `awaiting_approval` (hold marker, deadline), 1 pending approval (`server_in_place`, pins = this room on the connection that raised it, #4821), 1 card in the caller's thread, **0 job / 0 inbox / 0 notice**, no `queued` ledger row; a second call is coalesced (0 run, 0 card, 1 audit); the held run does not use the concurrency slot; only admins list it |
//! | `approving_widens_the_grant_and_releases_exactly_one_job` | ② ⑨ | 200; channel granted + agent seated; run `queued`; exactly 1 job + 1 inbox reference; replay = same receipt, still 1 job; another decision = 409, still 1 job; two concurrent claims hand it out once |
//! | `a_run_that_left_the_hold_rolls_the_whole_decision_back` | ③ | person's cancel before approval → 200 `cancelled`, channel not granted, 0 job; a run that left the hold under a still-pending approval → 409 `run_not_parked`, grant rolled back, approval still pending |
//! | `expiry_settles_the_held_run_and_there_is_no_job_to_reclaim` | ④ | the production sweep → `timed_out{approval_expired}`, 0 job, channel not granted, Korean line; a late click settles the same way; a new call after expiry raises a new card |
//! | `only_an_admin_in_the_room_can_decide_and_outsiders_see_nothing` | ⑤ | non-member admin → 404 identical to an unknown id; plain member → 403 `role_required`, nothing spent |
//! | `dm_agent_authored_and_switched_off_calls_keep_the_old_line` | ⑦ | DM, an agent's send, and the switch off → notice line (or A2A skip), 0 card |
//! | `rejection_ends_the_held_run_with_a_reason_the_caller_reads` | G4 | run `cancelled{channel_grant_rejected}`, Korean outcome line, 0 job, channel not granted; next call raises a new card |
//! | `the_per_connection_ceiling_falls_back_to_the_notice_line` | G2 | 5 pending cards per connection, the 6th room gets the notice line |
//! | `a_card_decided_after_the_agent_reconnected_is_refused_and_moves_nothing` | #4821 | the agent pairs a fresh connection after the card was raised → 409 `action_args_invalid`, approval pending, every row as it was, no grant on the old or the new connection, run still held, 0 job, exactly 1 `action.refused{hosted_connection_changed}`; a rejection still ends the held run; in a second tenant whose agent kept its connection the same approval is 200 with exactly one job, and the first tenant's refusal wrote nothing there |
//! | `a_card_without_the_connection_that_raised_it_waits_for_rejection_or_expiry` | #4821 | a card with no `hostedConnection` pin, and one whose pin names another connection → the same refusal (same rows, same one audit) and the same rejection |
//!
//! | `read_tier_6996::the_job_snapshot_and_the_call_threads_follow_the_stored_read_tier_6996` | #6996 | a job's `work.recentMessages` (claim and `oort_job_start`) follows the same floor as the page (③ 8 · ② 4 · ① 3 ids); ①'s thread opens only for a human's mention that made a run of this agent (a run-less mention and another agent's call do not); the agent's own top-level post is not ①; revoked-only reads ①; `after` stays in the floor; inbox events carry no content |
//! | `read_tier_7014::the_gateway_job_snapshot_follows_the_stored_read_tier_7014` | #7014 | the REST gateway's `payload.recent_messages` follows the same floor at hand-out (no row + layer off: payload equals the queued one · ③ 5 · ② 4 · ① 3 ids); the job's own trigger stays at ① even outside the floor; the workspace's team AI keeps all five at ① (D3 helper exception) |
//! | `read_tier_7014::the_gateway_snapshot_starts_at_tier_one_when_the_access_layer_is_on_7023` | #7023 | access layer on + no stored tier row: the gateway snapshot is ① (call threads only); red if the server's switch never reaches the gateway claim |
//! | `read_tier_7014::the_agent_port_snapshot_needs_messages_read_7030` | #7030 (ADR-0162 증보 16) | without `messages:read` the claim and `oort_job_start` carry no `work.recentMessages` (the prompt still rides); with it back the same lease carries the snapshot |
//! | `read_tier_7085::the_read_tier_said_is_the_floor_enforced_and_the_inbox_follows_it_7085` | #7085 | both teammate-call reads say as `readTier` the floor the conversation read enforces (no row: layer off `history` · on `mention_thread`; ③ · ② · ①; revoked only `mention_thread`), checked against the page ids; a rejected held run's call opens no thread while a stopped run's call does; the inbox drops message references outside the floor (③ shows the same one); a thread-reply wake job keeps its prompt while its snapshot and page follow ①; an agent's call makes no run; an archived channel shows no message reference at ③ or ① |
//! | `read_tier_7104::an_agents_call_gives_an_external_connection_no_job_at_any_tier_7104` | #7104 | the managed worker's A2A pass gives a team external connection no run and no job at ③ or ① (audited `hosted_delivery_not_enabled`) while the same reply delegates to a plain managed agent; the agent's call is in the connection's page at ③ and not at ①, its inbox references it at neither (the worker's answer spine projects no inbox reference), and there is nothing to claim; a personal external connection · `owner_only` · connector target get zero under their own reasons |
//! | `read_tier_6982::agent_port_conversation_read_follows_the_stored_read_tier_6982` | #6982 | the conversation read and a claimed job's conversation follow the stored read tier (③ 8 · ② 6 · ① 3 ids); a refused range equals an empty approved channel; a seat with no stored tier reads the whole channel with the access layer off and only its calls with it on |
//! | `read_tier_7437::rest_read_doors_enforce_tiers_boundaries_forged_root_attachments_and_switch_7437` | #7437 | agent REST history/replies follow ①/②(1ms boundary + called thread before approval)/③, forged other-thread `rootId` = 0, hidden quote stripped, attachment names/bytes 0, preview/inbox 403, switch-off/human/DM parity |
//! | `read_tier_7437::pagination_filters_before_slicing_across_history_replies_and_hosted_inbox_7437` | #7437 | limit 20 over 15 hidden + 10 visible interleaved yields 10 items and `hasMore = false` / `nextCursor = null` across history, replies, and `oort_inbox_read` |
//! | `read_tier_7437::channel_leave_revokes_read_grant_so_rejoin_cannot_revive_tier_or_block_direct_add_7437` | #7437 | channel removal revokes live read grant so rejoin without tier stays ① and rejoin with chosen tier is never blocked by `read_grant_already_exists` |
//!
//! | `guest_calls_8175` (four tests) | #8175 (ADR-0219 D8-2) | a guest's call of this outside agent, on every road, starts nothing and leaves one audit row; a member's starts what it did |
//!
//! Run through `scripts/verify_agent_port_tools.sh` so the database is isolated.

mod common;

use common::serve_state_with_connect_info;
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::{AgentPortConfig, MentionSettings};
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles_pg_env as ensure_schema_and_roles, momo_app_pool_with_max,
    momo_notifier_pool_with_max, superuser_pool,
};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "hosted-inplace-grant-pg-conformance-signing-secret";
const MODERN_VERSION: &str = "2026-07-28";
const PATH: &str = "/v1/mcp/agent-port";
const AUDIENCE: &str = "/v1/mcp/agent-port";
const FULL_SCOPES: [&str; 7] = [
    "agent:port:connect",
    "agent:inbox:read",
    "messages:read",
    "messages:write",
    "agent:jobs:read",
    "agent:runs:callback",
    "workspace:propose",
];

async fn momo_app_pool() -> PgPool {
    momo_app_pool_with_max(16).await
}

async fn momo_notifier_pool() -> PgPool {
    momo_notifier_pool_with_max(16).await
}

async fn start_server(pool: PgPool, inplace_grant_enabled: bool) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        ..AgentPortConfig::default()
    })
    .with_mentions(MentionSettings {
        hosted_inplace_grant_enabled: inplace_grant_enabled,
        ..MentionSettings::default()
    });
    serve_state_with_connect_info(state).await
}

// ---------------------------------------------------------------------------
// fixture
// ---------------------------------------------------------------------------

struct Person {
    id: Uuid,
    jwt: String,
}

struct Fixture {
    workspace: Uuid,
    /// Workspace owner, in every room — the decider.
    owner: Person,
    /// Plain workspace member, in `room` — sees the card, cannot decide it.
    member: Person,
    /// Workspace admin who is in NO room but `home`.
    outsider_admin: Person,
    agent: Uuid,
    agent_handle: String,
    connection: Uuid,
    bearer: String,
    /// A second hosted agent approved for `home` AND `room` (the A2A case).
    helper_bearer: String,
    /// Approved for the agent's connection at confirm.
    home: Uuid,
    /// Not approved — where the card is raised.
    room: Uuid,
}

fn raw_credential(workspace: Uuid) -> String {
    format!(
        "momo_agent_v1.{workspace}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    )
}

async fn seed_human(pool: &PgPool, workspace: Uuid, name: &str, role: &str) -> Person {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'human',$3,$4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(name)
    .bind(format!("{name}-{}", id.simple()))
    .execute(pool)
    .await
    .expect("seed human");
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) VALUES($1,$2,$3,true)",
    )
    .bind(id)
    .bind(workspace)
    .bind(format!("{id}@grant.test"))
    .execute(pool)
    .await
    .expect("seed human identity");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1,$2,$3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(pool)
    .await
    .expect("seed workspace membership");
    let jwt = momo_auth::sign_access(id, workspace, &[], TEST_JWT_SECRET)
        .expect("sign a human App JWT")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1,'session',$2,digest($3::text,'sha256'),ARRAY[]::text[],'inplace-grant')",
    )
    .bind(workspace)
    .bind(id)
    .bind(&jwt)
    .execute(pool)
    .await
    .expect("record the session token");
    Person { id, jwt }
}

async fn seed_channel(pool: &PgPool, workspace: Uuid, name: &str, members: &[Uuid]) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO channel(id, workspace_id, kind, name) VALUES($1,$2,'public',$3)")
        .bind(id)
        .bind(workspace)
        .bind(format!("{name}-{}", &id.simple().to_string()[..8]))
        .execute(pool)
        .await
        .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
        .bind(id)
        .bind(workspace)
        .execute(pool)
        .await
        .expect("seed channel_seq");
    for member in members {
        sqlx::query("INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)")
            .bind(workspace)
            .bind(id)
            .bind(member)
            .execute(pool)
            .await
            .expect("seed membership");
    }
    id
}

/// A hosted agent with an active, proved connection approved for `approved`.
async fn seed_hosted_agent(
    pool: &PgPool,
    workspace: Uuid,
    owner: Uuid,
    handle: &str,
    approved: &[Uuid],
) -> (Uuid, Uuid, String) {
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'agent',$3,$4)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(format!("{handle} 봇"))
    .bind(format!("{handle}-{}", agent.simple()))
    .execute(pool)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config, \
                           classification, classification_status, classification_source, classified_at) \
         VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb, \
                'team', 'classified', 'legacy_team_hosted', now())",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(pool)
    .await
    .expect("seed agent row");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(pool)
    .await
    .expect("seed agent membership");
    sqlx::query(
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1,$2,$3,false)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(pool)
    .await
    .expect("seed agent profile");

    let (connection, bearer) = seed_connection(pool, workspace, owner, agent, approved).await;
    (agent, connection, bearer)
}

/// One live connection for `agent`, approved for `approved`: `detected`, a hosted
/// bearer bound to it, then `active` and proved — what confirm and the first
/// proof leave behind. Returns `(connection id, bearer)`.
async fn seed_connection(
    pool: &PgPool,
    workspace: Uuid,
    owner: Uuid,
    agent: Uuid,
    approved: &[Uuid],
) -> (Uuid, String) {
    let connection = Uuid::new_v4();
    let scopes: Vec<String> = FULL_SCOPES.iter().map(|s| s.to_string()).collect();
    sqlx::query(
        "INSERT INTO hosted_agent_connection( \
           id,workspace_id,agent_member_id,status,pairing_consumed_at,detected_at,detected_by, \
           confirmed_by,confirmed_at,approved_channel_ids,approved_scopes,created_by) \
         VALUES($1,$2,$3,'detected',now(),now(),$4,$4,now(),$5,$6,$4)",
    )
    .bind(connection)
    .bind(workspace)
    .bind(agent)
    .bind(owner)
    .bind(approved.to_vec())
    .bind(&scopes)
    .execute(pool)
    .await
    .expect("seed hosted connection");
    let bearer = raw_credential(workspace);
    let token: Uuid = sqlx::query_scalar(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                           credential_class, hosted_connection_id, audience, created_by) \
         VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'),$4,'hosted agent port', \
                'hosted_active',$5,$6,$7) RETURNING id",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&bearer)
    .bind(&scopes)
    .bind(connection)
    .bind(AUDIENCE)
    .bind(owner)
    .fetch_one(pool)
    .await
    .expect("seed hosted bearer");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status='active', active_token_id=$3, \
           proved_at=now(), proved_by=$4 WHERE workspace_id=$1 AND id=$2",
    )
    .bind(workspace)
    .bind(connection)
    .bind(token)
    .bind(agent)
    .execute(pool)
    .await
    .expect("activate hosted connection");
    (connection, bearer)
}

/// The agent drops its connection and pairs a fresh one: same agent, same
/// owner, same approvals at confirm — only the connection id differs. The old
/// bearer is revoked first and the old row ends with its token released in one
/// statement (an `active` row must keep its token, and `…_live_uniq` lets a
/// second live row in only once the first is `expired`). Returns the new id.
async fn reconnect(pool: &PgPool, f: &Fixture) -> Uuid {
    sqlx::query(
        "UPDATE token SET revoked_at=now() WHERE workspace_id=$1 AND hosted_connection_id=$2",
    )
    .bind(f.workspace)
    .bind(f.connection)
    .execute(pool)
    .await
    .expect("revoke the old hosted bearer");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status='expired', active_token_id=NULL \
          WHERE workspace_id=$1 AND id=$2",
    )
    .bind(f.workspace)
    .bind(f.connection)
    .execute(pool)
    .await
    .expect("end the old connection");
    let (connection, _) = seed_connection(pool, f.workspace, f.owner.id, f.agent, &[f.home]).await;
    connection
}

async fn join(pool: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .execute(pool)
    .await
    .expect("join channel");
}

async fn seed(pool: &PgPool) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1,$2,$2)")
        .bind(workspace)
        .bind(format!("grant-{}", workspace.simple()))
        .execute(pool)
        .await
        .expect("seed workspace");
    let owner = seed_human(pool, workspace, "owner", "owner").await;
    let member = seed_human(pool, workspace, "member", "member").await;
    let outsider_admin = seed_human(pool, workspace, "outsider", "admin").await;

    let home = seed_channel(
        pool,
        workspace,
        "home",
        &[owner.id, member.id, outsider_admin.id],
    )
    .await;
    let room = seed_channel(pool, workspace, "room", &[owner.id, member.id]).await;

    let (agent, connection, bearer) =
        seed_hosted_agent(pool, workspace, owner.id, "grok", &[home]).await;
    let (helper, _, helper_bearer) =
        seed_hosted_agent(pool, workspace, owner.id, "helper", &[home, room]).await;
    for channel in [home, room] {
        join(pool, workspace, channel, agent).await;
        join(pool, workspace, channel, helper).await;
    }
    let agent_handle: String = sqlx::query_scalar("SELECT handle FROM member WHERE id=$1")
        .bind(agent)
        .fetch_one(pool)
        .await
        .unwrap();
    Fixture {
        workspace,
        owner,
        member,
        outsider_admin,
        agent,
        agent_handle,
        connection,
        bearer,
        helper_bearer,
        home,
        room,
    }
}

// ---------------------------------------------------------------------------
// wire + read helpers
// ---------------------------------------------------------------------------

async fn send(
    client: &reqwest::Client,
    base: &str,
    f: &Fixture,
    jwt: &str,
    channel: Uuid,
    body: &str,
) -> Value {
    let response = client
        .post(format!(
            "{base}/v1/workspaces/{}/channels/{channel}/messages",
            f.workspace
        ))
        .bearer_auth(jwt)
        .json(&json!({"clientMsgId": Uuid::new_v4(), "body": body}))
        .send()
        .await
        .expect("send responds");
    let status = response.status().as_u16();
    let value: Value = response.json().await.expect("send body");
    assert!(
        (200..300).contains(&status) && value["id"].is_string(),
        "{status} {value}"
    );
    value
}

async fn decide(
    client: &reqwest::Client,
    base: &str,
    f: &Fixture,
    jwt: &str,
    approval: Uuid,
    approve: bool,
    client_decision_id: Uuid,
) -> (u16, Value) {
    let told = common::before_press(client, base, f.workspace, jwt, approval).await;
    let response = client
        .post(format!(
            "{base}/v1/workspaces/{}/approvals/{approval}/decision",
            f.workspace
        ))
        .bearer_auth(jwt)
        .json(&json!({
            "approval_id": approval,
            "approve": approve,
            "client_decision_id": client_decision_id,
        }))
        .send()
        .await
        .expect("decision responds");
    let status = response.status().as_u16();
    let answer = response.json().await.unwrap_or(Value::Null);
    if approve {
        common::assert_as_told(approval, told, status, &answer).await;
    }
    (status, answer)
}

async fn tool(
    client: &reqwest::Client,
    base: &str,
    bearer: &str,
    name: &str,
    args: Value,
) -> Value {
    let body = json!({
        "jsonrpc": "2.0",
        "id": Uuid::new_v4().to_string(),
        "method": "tools/call",
        "params": {
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {}
            },
            "name": name,
            "arguments": args,
        }
    });
    let response = client
        .post(format!("{base}{PATH}"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MODERN_VERSION)
        .header("mcp-method", "tools/call")
        .header("mcp-name", name)
        .bearer_auth(bearer)
        .json(&body)
        .send()
        .await
        .expect("tools/call responds");
    assert_eq!(response.status().as_u16(), 200);
    response.json().await.expect("JSON-RPC body")
}

async fn count(pool: &PgPool, sql: &str, workspace: Uuid) -> i64 {
    sqlx::query_scalar(sql)
        .bind(workspace)
        .fetch_one(pool)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"))
}

/// `agent_run.input.hold` of `run` (#7085: the read floor's valid-call condition reads it).
async fn run_hold_7085(pool: &PgPool, run: Uuid) -> Option<String> {
    sqlx::query_scalar("SELECT input->>'hold' FROM agent_run WHERE id = $1")
        .bind(run)
        .fetch_one(pool)
        .await
        .expect("read the run's hold marker")
}

async fn jobs_for_agent(pool: &PgPool, f: &Fixture) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id=$1 AND kind='agent_job' \
           AND partition_key=$2",
    )
    .bind(f.workspace)
    .bind(f.agent)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn inbox_events(pool: &PgPool, f: &Fixture) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM hosted_agent_inbox_event WHERE workspace_id=$1 \
           AND agent_member_id=$2",
    )
    .bind(f.workspace)
    .bind(f.agent)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn room_granted(pool: &PgPool, f: &Fixture, channel: Uuid) -> bool {
    connection_covers(pool, f, f.connection, channel).await
}

/// Whether `connection` (any of the workspace's, not only the fixture's first)
/// lists `channel` as approved.
async fn connection_covers(pool: &PgPool, f: &Fixture, connection: Uuid, channel: Uuid) -> bool {
    sqlx::query_scalar(
        "SELECT $3 = ANY(approved_channel_ids) FROM hosted_agent_connection \
          WHERE workspace_id=$1 AND id=$2",
    )
    .bind(f.workspace)
    .bind(connection)
    .bind(channel)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// `(approval id, run id, card message id)` of the pending in-place cards in
/// `channel`, oldest first.
async fn in_place_cards(pool: &PgPool, f: &Fixture, channel: Uuid) -> Vec<(Uuid, Uuid, Uuid)> {
    sqlx::query_as(
        "SELECT id, run_id, request_message_id FROM approval \
          WHERE workspace_id=$1 AND channel_id=$2 AND payload->>'origin'='server_in_place' \
          ORDER BY created_at",
    )
    .bind(f.workspace)
    .bind(channel)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn run_state(pool: &PgPool, run: Uuid) -> (String, Option<String>) {
    sqlx::query_as("SELECT status::text, error->>'code' FROM agent_run WHERE id=$1")
        .bind(run)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn notices(pool: &PgPool, f: &Fixture, channel: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT props->>'reason' FROM message WHERE workspace_id=$1 AND channel_id=$2 \
            AND props->>'source'='server.hosted_agent.notice.v1' ORDER BY seq",
    )
    .bind(f.workspace)
    .bind(channel)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn approvals_listed(
    client: &reqwest::Client,
    base: &str,
    f: &Fixture,
    jwt: &str,
) -> Vec<String> {
    let value: Value = client
        .get(format!(
            "{base}/v1/workspaces/{}/approvals?status=pending",
            f.workspace
        ))
        .bearer_auth(jwt)
        .send()
        .await
        .expect("list approvals")
        .json()
        .await
        .expect("approvals body");
    value["approvals"]
        .as_array()
        .expect("approvals array")
        .iter()
        .map(|row| row["id"].as_str().unwrap().to_string())
        .collect()
}

/// One explicit mention of the agent in `room`, then the one card it raised.
async fn raise_card(
    client: &reqwest::Client,
    base: &str,
    su: &PgPool,
    f: &Fixture,
    room: Uuid,
) -> (Uuid, Uuid, Uuid) {
    send(
        client,
        base,
        f,
        &f.owner.jwt,
        room,
        &format!("@{} 이 방 PR 좀 봐 줄래요?", f.agent_handle),
    )
    .await;
    let cards = in_place_cards(su, f, room).await;
    assert_eq!(cards.len(), 1, "one card for the call");
    cards[0]
}

// ---------------------------------------------------------------------------
// ① ⑥ — the producer
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#3857)"]
async fn an_unapproved_mention_holds_a_run_and_raises_one_card_with_no_job() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    // A thread in the room, so "the card lands where the person spoke" is
    // measurable.
    let root = send(&client, &base, &f, &f.owner.jwt, f.room, "배포 얘기").await;
    let root_id = Uuid::parse_str(root["id"].as_str().unwrap()).unwrap();
    let response = client
        .post(format!(
            "{base}/v1/workspaces/{}/channels/{}/messages",
            f.workspace, f.room
        ))
        .bearer_auth(&f.owner.jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4(),
            "rootId": root_id,
            "body": format!("@{} 이 스레드 정리해 줘요", f.agent_handle),
        }))
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success(), "{}", response.status());

    // ① — run, approval and card, each exactly once; NO job.
    let cards = in_place_cards(&su, &f, f.room).await;
    assert_eq!(cards.len(), 1, "{cards:?}");
    let (approval, run, card) = cards[0];
    let (status, _) = run_state(&su, run).await;
    assert_eq!(status, "awaiting_approval");
    let (hold, has_deadline, trigger_kind): (Option<String>, bool, Option<String>) =
        sqlx::query_as(
            "SELECT input->>'hold', deadline_at IS NOT NULL, input->>'surface' \
               FROM agent_run WHERE id=$1",
        )
        .bind(run)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(hold.as_deref(), Some("channel_grant"));
    assert!(has_deadline, "the hold is bounded by the approval's expiry");
    assert_eq!(trigger_kind.as_deref(), Some("mention"));

    let payload: Value = sqlx::query_scalar("SELECT payload FROM approval WHERE id=$1")
        .bind(approval)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(payload["action"]["id"], json!("hosted.channels.grant"));
    assert_eq!(payload["origin"], json!("server_in_place"));
    // #4821: the card also names the connection it was raised on, in the one key
    // the decision compares for every hosted proposer's card. A card without it
    // can never be approved, so the producer must write it.
    assert_eq!(
        payload["action"]["pins"],
        json!({
            "connection": f.connection.to_string(),
            "channels": [f.room.to_string()],
            "hostedConnection": f.connection.to_string(),
        }),
        "exactly this room, on the connection that raised the card"
    );
    assert_eq!(payload["requested_for"], json!(f.owner.id.to_string()));

    let (card_type, card_author, card_root, props, card_body): (
        String,
        Uuid,
        Option<Uuid>,
        Value,
        String,
    ) = sqlx::query_as(
        "SELECT type::text, author_member_id, root_id, props, body FROM message WHERE id=$1",
    )
    .bind(card)
    .fetch_one(&su)
    .await
    .unwrap();
    // ADR-0204 증보 6 D6-2 · D6-3: the card the server raised in place is the one
    // `hosted.channels.grant` still decided from the banner, and it says one question.
    assert_eq!(props["decision_mode"], json!("inline"));
    assert_eq!(card_body, "이 채널에서 읽고 쓰게 해도 될까요?");
    assert_eq!(card_type, "approval_request");
    assert_eq!(card_author, f.agent);
    assert_eq!(
        card_root,
        Some(root_id),
        "in the thread the person spoke in"
    );
    assert_eq!(props["title"], json!("이 채널에서 쓰기"));
    assert_eq!(props["origin"], json!("server_in_place"));
    assert_eq!(props["action"]["required_role"], json!("admin"));
    let rows = props["action"]["rows"].as_array().unwrap();
    assert_eq!(rows[0]["label"], json!("에이전트"));
    assert_eq!(rows[1]["label"], json!("채널"));
    assert_eq!(
        rows[2],
        json!({"label": "승인 채널 수", "value": "1개 → 2개"})
    );

    assert_eq!(jobs_for_agent(&su, &f).await, 0, "no job before approval");
    assert_eq!(inbox_events(&su, &f).await, 0, "nothing reached the agent");
    assert!(
        notices(&su, &f, f.room).await.is_empty(),
        "the card replaces the notice line"
    );
    // The ledger never claims a queued/started turn for a held run.
    let kinds: Vec<String> =
        sqlx::query_scalar("SELECT kind FROM agent_run_event WHERE run_id=$1 ORDER BY seq")
            .bind(run)
            .fetch_all(&su)
            .await
            .unwrap();
    assert_eq!(kinds, vec!["approval_requested".to_string()]);
    let claimed = tool(&client, &base, &f.bearer, "oort_jobs_claim", json!({})).await;
    assert_eq!(claimed["result"]["structuredContent"]["jobs"], json!([]));

    // ⑥ — a second call while the card waits: no run, no card, one audit row.
    let runs_before = count(
        &su,
        "SELECT count(*) FROM agent_run WHERE workspace_id=$1",
        f.workspace,
    )
    .await;
    send(
        &client,
        &base,
        &f,
        &f.member.jwt,
        f.room,
        &format!("@{} 저도 부탁해요", f.agent_handle),
    )
    .await;
    assert_eq!(in_place_cards(&su, &f, f.room).await.len(), 1);
    assert_eq!(
        count(
            &su,
            "SELECT count(*) FROM agent_run WHERE workspace_id=$1",
            f.workspace
        )
        .await,
        runs_before
    );
    assert_eq!(
        count(
            &su,
            "SELECT count(*) FROM audit_log WHERE workspace_id=$1 \
               AND action='agent.hosted_grant_card.coalesced'",
            f.workspace
        )
        .await,
        1
    );
    assert!(notices(&su, &f, f.room).await.is_empty());

    // The held run does not take the agent's only concurrency slot: a work
    // request in the approved room still starts.
    let response = client
        .post(format!(
            "{base}/v1/workspaces/{}/channels/{}/agent-runs",
            f.workspace, f.home
        ))
        .bearer_auth(&f.owner.jwt)
        .json(&json!({
            "agent_member_id": f.agent,
            "client_run_id": Uuid::new_v4(),
            "input": {"type": "work", "title": "PR 정리", "brief": "열린 PR을 정리해 주세요"},
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.status().as_u16(),
        201,
        "{:?}",
        response.text().await
    );

    // Who lists it: the deciding admin does; a plain member and an admin
    // outside the room do not.
    let id = approval.to_string();
    assert!(approvals_listed(&client, &base, &f, &f.owner.jwt)
        .await
        .contains(&id));
    assert!(!approvals_listed(&client, &base, &f, &f.member.jwt)
        .await
        .contains(&id));
    assert!(!approvals_listed(&client, &base, &f, &f.outsider_admin.jwt)
        .await
        .contains(&id));
}

// ---------------------------------------------------------------------------
// ② ⑨ — approval releases exactly one job
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#3857)"]
async fn approving_widens_the_grant_and_releases_exactly_one_job() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    let (approval, run, _) = raise_card(&client, &base, &su, &f, f.room).await;
    // A second call is coalesced; its message must be in the first job's window.
    send(
        &client,
        &base,
        &f,
        &f.member.jwt,
        f.room,
        &format!("@{} 테스트 결과도 같이요", f.agent_handle),
    )
    .await;
    assert!(!room_granted(&su, &f, f.room).await);

    let decision_id = Uuid::new_v4();
    let (status, receipt) = decide(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        approval,
        true,
        decision_id,
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["status"], json!("approved"));
    assert!(
        room_granted(&su, &f, f.room).await,
        "the room is now granted"
    );
    assert_eq!(run_state(&su, run).await.0, "queued");
    // #7085: approval clears the hold marker, so the approved call opens its ① thread.
    assert_eq!(run_hold_7085(&su, run).await, None);
    // Independent review of #3858: the hold marker leaves with the hold. A
    // released run that later parks on an ordinary approval must count against
    // the concurrency cap again (`live_run_count_in_tx`).
    let hold: Option<String> =
        sqlx::query_scalar("SELECT input->>'hold' FROM agent_run WHERE id=$1")
            .bind(run)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(hold, None, "the released run no longer reads as held");
    assert_eq!(jobs_for_agent(&su, &f).await, 1, "exactly one job");
    assert_eq!(inbox_events(&su, &f).await, 1, "one inbox reference");
    let job_payload: Value = sqlx::query_scalar(
        "SELECT payload FROM outbox WHERE workspace_id=$1 AND kind='agent_job' \
           AND partition_key=$2",
    )
    .bind(f.workspace)
    .bind(f.agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        job_payload["run_id"].as_str().unwrap().to_lowercase(),
        run.to_string()
    );
    let window = job_payload["recent_messages"].to_string();
    assert!(
        window.contains("테스트 결과도 같이요"),
        "the coalesced call is read on the first turn: {window}"
    );
    let via: Option<String> = sqlx::query_scalar(
        "SELECT detail->>'via' FROM audit_log WHERE workspace_id=$1 \
           AND action='hosted_connection.channels_granted'",
    )
    .bind(f.workspace)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(via.as_deref(), Some("in_place_card"));
    let card_status: String = sqlx::query_scalar(
        "SELECT m.props->>'status' FROM approval a JOIN message m ON m.id=a.request_message_id \
          WHERE a.id=$1",
    )
    .bind(approval)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(card_status, "approved");
    let kinds: Vec<String> =
        sqlx::query_scalar("SELECT kind FROM agent_run_event WHERE run_id=$1 ORDER BY seq")
            .bind(run)
            .fetch_all(&su)
            .await
            .unwrap();
    assert_eq!(
        kinds,
        vec!["approval_requested", "approval_decided", "queued"]
    );

    // ② — the same decision again: the original receipt, still one job.
    let (status, replay) = decide(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        approval,
        true,
        decision_id,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(replay, receipt);
    // A different decision on the same card: already decided, still one job.
    let (status, again) = decide(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        approval,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 409, "{again}");
    assert_eq!(jobs_for_agent(&su, &f).await, 1);
    assert_eq!(in_place_cards(&su, &f, f.room).await.len(), 1);

    // ⑨ — two simultaneous claims hand the job out once.
    let (a, b) = tokio::join!(
        tool(
            &client,
            &base,
            &f.bearer,
            "oort_jobs_claim",
            json!({"limit": 10})
        ),
        tool(
            &client,
            &base,
            &f.bearer,
            "oort_jobs_claim",
            json!({"limit": 10})
        ),
    );
    let got = |value: &Value| {
        value["result"]["structuredContent"]["jobs"]
            .as_array()
            .map(Vec::len)
            .unwrap_or(0)
    };
    assert_eq!(got(&a) + got(&b), 1, "{a} {b}");

    // A later call in the now-granted room is an ordinary queued mention.
    send(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        f.room,
        &format!("@{} 하나 더요", f.agent_handle),
    )
    .await;
    assert_eq!(
        in_place_cards(&su, &f, f.room).await.len(),
        1,
        "no new card"
    );
    assert_eq!(jobs_for_agent(&su, &f).await, 2);
}

// ---------------------------------------------------------------------------
// ③ — a run that left the hold rolls the decision back
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#3857)"]
async fn a_run_that_left_the_hold_rolls_the_whole_decision_back() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    // (a) A person stops the held run from the room, then an admin approves.
    let (approval, run, _) = raise_card(&client, &base, &su, &f, f.room).await;
    let response = client
        .post(format!(
            "{base}/v1/workspaces/{}/agent-runs/{run}/cancel",
            f.workspace
        ))
        .bearer_auth(&f.member.jwt)
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success(), "{}", response.status());
    let (status, body) = decide(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        approval,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["status"], json!("cancelled"), "{body}");
    assert!(
        !room_granted(&su, &f, f.room).await,
        "no grant for a stopped run"
    );
    assert_eq!(jobs_for_agent(&su, &f).await, 0);

    // (b) The run leaves the hold while the approval itself is still pending
    //     (the race the guard exists for): the grant written earlier in the
    //     decision transaction must roll back with it.
    let other = seed_channel(&su, f.workspace, "race", &[f.owner.id, f.agent]).await;
    let (approval, run, _) = raise_card(&client, &base, &su, &f, other).await;
    sqlx::query("UPDATE agent_run SET status='timed_out', finished_at=now() WHERE id=$1")
        .bind(run)
        .execute(&su)
        .await
        .unwrap();
    let (status, body) = decide(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        approval,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["status"], json!("run_not_parked"), "{body}");
    assert!(!room_granted(&su, &f, other).await, "the grant rolled back");
    assert_eq!(jobs_for_agent(&su, &f).await, 0);
    let still: String = sqlx::query_scalar("SELECT status::text FROM approval WHERE id=$1")
        .bind(approval)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(still, "pending", "nothing was decided");
}

// ---------------------------------------------------------------------------
// ④ — expiry
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#3857)"]
async fn expiry_settles_the_held_run_and_there_is_no_job_to_reclaim() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    let (approval, run, _) = raise_card(&client, &base, &su, &f, f.room).await;
    sqlx::query("UPDATE approval SET expires_at = now() - interval '1 minute' WHERE id=$1")
        .bind(approval)
        .execute(&su)
        .await
        .unwrap();
    let stats =
        momo_notifier::approval_sweep::sweep_expired_approvals(&momo_notifier_pool().await, 50)
            .await
            .expect("the production sweep");
    assert!(stats.expired >= 1, "{stats:?}");
    assert_eq!(
        run_state(&su, run).await,
        (
            "timed_out".to_string(),
            Some("approval_expired".to_string())
        )
    );
    assert_eq!(jobs_for_agent(&su, &f).await, 0, "there was never a job");
    assert!(!room_granted(&su, &f, f.room).await);
    let line: String = sqlx::query_scalar(
        "SELECT body FROM message WHERE workspace_id=$1 AND channel_id=$2 \
           AND type='approval_request' AND props->>'approval_id'=$3::text",
    )
    .bind(f.workspace)
    .bind(f.room)
    .bind(approval)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(line, "승인을 기다리다 만료됐어요");
    // The 24-hour stall sweep has nothing of this run to reclaim: it was never
    // queued or running.
    let reclaimable: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE id=$1 AND status IN ('queued','running')",
    )
    .bind(run)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(reclaimable, 0);

    // Calling again after expiry raises a fresh card.
    send(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        f.room,
        &format!("@{} 다시 부탁해요", f.agent_handle),
    )
    .await;
    let cards = in_place_cards(&su, &f, f.room).await;
    assert_eq!(cards.len(), 2);
    // A late click on that fresh card after ITS deadline settles it the same way.
    let (fresh, fresh_run, _) = cards[1];
    sqlx::query("UPDATE approval SET expires_at = now() - interval '1 minute' WHERE id=$1")
        .bind(fresh)
        .execute(&su)
        .await
        .unwrap();
    let (status, body) = decide(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        fresh,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["status"], json!("expired"));
    assert_eq!(run_state(&su, fresh_run).await.0, "timed_out");
    assert_eq!(jobs_for_agent(&su, &f).await, 0);
    assert!(!room_granted(&su, &f, f.room).await);
}

// ---------------------------------------------------------------------------
// ⑤ — who may decide
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#3857)"]
async fn only_an_admin_in_the_room_can_decide_and_outsiders_see_nothing() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    let (approval, run, card) = raise_card(&client, &base, &su, &f, f.room).await;

    // An admin outside the room: the same answer an unknown id gets.
    let (status, outsider) = decide(
        &client,
        &base,
        &f,
        &f.outsider_admin.jwt,
        approval,
        true,
        Uuid::new_v4(),
    )
    .await;
    let unknown_id = Uuid::new_v4();
    let (unknown_status, unknown) = decide(
        &client,
        &base,
        &f,
        &f.outsider_admin.jwt,
        unknown_id,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!((status, unknown_status), (404, 404), "{outsider} {unknown}");
    assert_eq!(outsider["status"], unknown["status"]);
    assert_eq!(outsider["decisionReason"], unknown["decisionReason"]);
    // The other decision route — by run — says the same, whichever run is named: a run in the path
    // that is not the card's must not tell an outsider "there is such a card" (400) from "there is
    // none" (404). (The card's own run is the card's room's business; a run that is not its own is
    // the case this closes — security review of #4704 PR B, M1, which widened the hiding of an
    // unasked card to the in-place card's shared definition.)
    for (label, run_in_path) in [("another run", Uuid::new_v4()), ("its own run", run)] {
        let response = client
            .post(format!("{base}/v1/agent-runs/{run_in_path}/approval-decisions"))
            .bearer_auth(&f.outsider_admin.jwt)
            .json(&json!({"approvalId": approval, "approve": true, "clientDecisionId": Uuid::new_v4()}))
            .send()
            .await
            .expect("by-run decision responds");
        let by_run_status = response.status().as_u16();
        let by_run: Value = response.json().await.unwrap_or(Value::Null);
        assert_eq!(by_run_status, 404, "outsider, {label}: {by_run}");
        assert_eq!(by_run["status"], unknown["status"], "outsider, {label}");
        assert_eq!(
            by_run["decisionReason"], unknown["decisionReason"],
            "outsider, {label}"
        );
    }
    // …and cannot read the card's room at all.
    let messages = client
        .get(format!(
            "{base}/v1/workspaces/{}/channels/{}/messages",
            f.workspace, f.room
        ))
        .bearer_auth(&f.outsider_admin.jwt)
        .send()
        .await
        .unwrap();
    assert!(!messages.status().is_success(), "{}", messages.status());

    // A plain member of the room: refused, nothing spent.
    let (status, member) = decide(
        &client,
        &base,
        &f,
        &f.member.jwt,
        approval,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 403, "{member}");
    assert_eq!(member["status"], json!("role_required"));
    // …and the same member saying no is refused the same way (independent
    // review of #3858): the decider is an admin in the room for both halves
    // (G2), and the outcome line says 「관리자가 … 승인하지 않아서」.
    let (status, member_no) = decide(
        &client,
        &base,
        &f,
        &f.member.jwt,
        approval,
        false,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 403, "{member_no}");
    assert_eq!(member_no["status"], json!("role_required"));
    let outcome_lines = count(
        &su,
        "SELECT count(*) FROM message WHERE workspace_id=$1 AND type='tool_result'",
        f.workspace,
    )
    .await;
    assert_eq!(
        outcome_lines, 0,
        "a refused rejection writes no outcome line"
    );
    let still: String = sqlx::query_scalar("SELECT status::text FROM approval WHERE id=$1")
        .bind(approval)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(still, "pending");
    assert_eq!(run_state(&su, run).await.0, "awaiting_approval");
    assert!(!room_granted(&su, &f, f.room).await);
    assert_eq!(jobs_for_agent(&su, &f).await, 0);
    let _ = card;

    // The owner (admin + in the room) can.
    let (status, ok) = decide(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        approval,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 200, "{ok}");
    assert_eq!(jobs_for_agent(&su, &f).await, 1);
}

// ---------------------------------------------------------------------------
// ⑦ — every other shape keeps the old line
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#3857)"]
async fn dm_agent_authored_and_switched_off_calls_keep_the_old_line() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let client = reqwest::Client::new();

    // The switch off: the notice line, no card, no run.
    let off = start_server(momo_app_pool().await, false).await;
    send(
        &client,
        &off,
        &f,
        &f.owner.jwt,
        f.room,
        &format!("@{} 여기서도 돼요?", f.agent_handle),
    )
    .await;
    assert!(in_place_cards(&su, &f, f.room).await.is_empty());
    assert_eq!(
        notices(&su, &f, f.room).await,
        vec!["hosted_channel_unapproved".to_string()]
    );
    assert_eq!(
        count(
            &su,
            "SELECT count(*) FROM agent_run WHERE workspace_id=$1",
            f.workspace
        )
        .await,
        0
    );

    let on = start_server(momo_app_pool().await, true).await;

    // An agent's send that names the agent in a room unapproved for it: the
    // A2A rule skips it before any hosted question, so no card.
    let posted = tool(
        &client,
        &on,
        &f.helper_bearer,
        "oort_message_post",
        json!({
            "channelId": f.room,
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{} 같이 봐 줘", f.agent_handle),
        }),
    )
    .await;
    assert!(posted["error"].is_null(), "{posted}");
    assert!(in_place_cards(&su, &f, f.room).await.is_empty());

    // A DM with a non-owner and the agent: the DM rules, never a card.
    let dm = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, dm_key, created_by) \
         VALUES ($1, $2, 'dm', NULL, NULL, $3, $4)",
    )
    .bind(dm)
    .bind(f.workspace)
    .bind(dm.to_string())
    .bind(f.member.id)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(dm)
        .bind(f.workspace)
        .execute(&su)
        .await
        .unwrap();
    join(&su, f.workspace, dm, f.member.id).await;
    join(&su, f.workspace, dm, f.agent).await;
    send(
        &client,
        &on,
        &f,
        &f.member.jwt,
        dm,
        &format!("@{} DM으로 부탁해요", f.agent_handle),
    )
    .await;
    assert!(in_place_cards(&su, &f, dm).await.is_empty());
    assert_eq!(notices(&su, &f, dm).await.len(), 1, "the DM sentence");
    assert_eq!(jobs_for_agent(&su, &f).await, 0);
}

// ---------------------------------------------------------------------------
// G4 — rejection
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#3857)"]
async fn rejection_ends_the_held_run_with_a_reason_the_caller_reads() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    let (approval, run, _) = raise_card(&client, &base, &su, &f, f.room).await;
    let (status, receipt) = decide(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        approval,
        false,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["status"], json!("rejected"));
    assert_eq!(
        run_state(&su, run).await,
        (
            "cancelled".to_string(),
            Some("channel_grant_rejected".to_string())
        )
    );
    // #7085: a rejection leaves the hold marker, so this call opens no ① thread.
    assert_eq!(
        run_hold_7085(&su, run).await.as_deref(),
        Some("channel_grant")
    );
    assert_eq!(jobs_for_agent(&su, &f).await, 0);
    assert_eq!(
        inbox_events(&su, &f).await,
        0,
        "a rejected in-place card tells the agent nothing in its inbox: the room is not one its \
         connection covers (ADR-0186 증보 v5 U-f), and a rejection is not a wake-up"
    );
    assert!(!room_granted(&su, &f, f.room).await);
    let line: String = sqlx::query_scalar(
        "SELECT body FROM message WHERE workspace_id=$1 AND channel_id=$2 \
           AND type='approval_request' AND props->>'approval_id'=$3::text",
    )
    .bind(f.workspace)
    .bind(f.room)
    .bind(approval)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(line, "거부됐어요");

    // After a rejection, calling again asks again.
    send(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        f.room,
        &format!("@{} 한 번 더 부탁해요", f.agent_handle),
    )
    .await;
    assert_eq!(in_place_cards(&su, &f, f.room).await.len(), 2);
}

// ---------------------------------------------------------------------------
// #4821 — the card is bound to the connection that raised it
// ---------------------------------------------------------------------------
//
// The approvals above prove the other half: a decision on the very connection
// that raised the card goes through (200, grant, exactly one job). Here the
// card is not on the connection that stands now — the agent paired a fresh one,
// or the card carries no pin / a pin naming some other connection — and the
// same admin's approval must be refused with nothing written but its audit row.

/// Every row a refused decision must leave exactly as it found it. `audit_log`
/// is left out on purpose: the refusal writes its one audit row, counted apart.
async fn decision_effects(pool: &PgPool, workspace: Uuid) -> Value {
    let mut snapshot = json!({});
    for table in [
        "approval",
        "approval_decision",
        "agent_run",
        "agent_run_event",
        "message",
        "outbox",
        "membership",
        "channel_seq",
        "hosted_agent_connection",
    ] {
        let rows: Value = sqlx::query_scalar(&format!(
            "SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]'::jsonb) \
               FROM {table} t WHERE workspace_id=$1"
        ))
        .bind(workspace)
        .fetch_one(pool)
        .await
        .unwrap();
        snapshot[table] = rows;
    }
    snapshot
}

async fn approval_status(pool: &PgPool, approval: Uuid) -> String {
    sqlx::query_scalar("SELECT status::text FROM approval WHERE id=$1")
        .bind(approval)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The owner's approval of a card that is not bound to the connection standing
/// now is refused and nothing happens: 409 `action_args_invalid`, the approval
/// still pending, every row as it was, no channel granted on any of
/// `connections`, the run still held, no job, and exactly one `action.refused`
/// audit row saying why. A rejection then still works and ends the held run the
/// way any rejection does — a person can always say no.
async fn assert_stale_connection_refusal(
    client: &reqwest::Client,
    base: &str,
    su: &PgPool,
    f: &Fixture,
    approval: Uuid,
    run: Uuid,
    connections: &[Uuid],
) {
    let audit_rows = "SELECT count(*) FROM audit_log WHERE workspace_id=$1";
    let effects_before = decision_effects(su, f.workspace).await;
    let audits_before = count(su, audit_rows, f.workspace).await;

    let (status, receipt) = decide(
        client,
        base,
        f,
        &f.owner.jwt,
        approval,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 409, "{receipt}");
    assert_eq!(receipt["status"], json!("action_args_invalid"), "{receipt}");
    assert_eq!(approval_status(su, approval).await, "pending");
    assert_eq!(
        decision_effects(su, f.workspace).await,
        effects_before,
        "a refused decision writes no row but its audit"
    );
    for connection in connections {
        assert!(
            !connection_covers(su, f, *connection, f.room).await,
            "no channel is granted on {connection}"
        );
    }
    assert_eq!(run_state(su, run).await.0, "awaiting_approval");
    assert_eq!(jobs_for_agent(su, f).await, 0);
    assert_eq!(inbox_events(su, f).await, 0);
    assert_eq!(
        count(su, audit_rows, f.workspace).await,
        audits_before + 1,
        "exactly one refusal audit"
    );
    let refusals: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log WHERE workspace_id=$1 AND action='action.refused' \
          ORDER BY created_at",
    )
    .bind(f.workspace)
    .fetch_all(su)
    .await
    .unwrap();
    assert_eq!(refusals.len(), 1, "{refusals:?}");
    assert_eq!(refusals[0]["schema"], json!("momo.action.refused.v1"));
    assert_eq!(refusals[0]["reason"], json!("hosted_connection_changed"));
    assert_eq!(refusals[0]["approval_id"], json!(approval.to_string()));
    assert_eq!(
        count(
            su,
            "SELECT count(*) FROM audit_log WHERE workspace_id=$1 \
                AND action='hosted_connection.channels_granted'",
            f.workspace,
        )
        .await,
        0,
        "no grant was written"
    );

    let (status, receipt) = decide(
        client,
        base,
        f,
        &f.owner.jwt,
        approval,
        false,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["status"], json!("rejected"));
    assert_eq!(
        run_state(su, run).await,
        (
            "cancelled".to_string(),
            Some("channel_grant_rejected".to_string())
        )
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#3857)"]
async fn a_card_decided_after_the_agent_reconnected_is_refused_and_moves_nothing() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    // Two tenants on one server and one non-bypass role: the first tenant's agent
    // pairs a fresh connection after its card was raised, the second never does.
    let (f, other) = (seed(&su).await, seed(&su).await);
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    let (approval, run, _) = raise_card(&client, &base, &su, &f, f.room).await;
    let (other_approval, other_run, _) = raise_card(&client, &base, &su, &other, other.room).await;
    // The agent drops its connection and pairs a fresh, equally valid one for the
    // same owner. The card was raised on the first; the second is not who asked.
    let fresh = reconnect(&su, &f).await;
    assert_ne!(fresh, f.connection);
    let stands: bool = sqlx::query_scalar(
        "SELECT status = 'active' AND proved_at IS NOT NULL FROM hosted_agent_connection \
          WHERE workspace_id=$1 AND id=$2",
    )
    .bind(f.workspace)
    .bind(fresh)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        stands,
        "the replacement is itself a live, proved connection"
    );

    let other_before = decision_effects(&su, other.workspace).await;
    assert_stale_connection_refusal(
        &client,
        &base,
        &su,
        &f,
        approval,
        run,
        &[f.connection, fresh],
    )
    .await;
    assert_eq!(
        decision_effects(&su, other.workspace).await,
        other_before,
        "a refusal in one tenant writes nothing in the other"
    );

    // The second tenant's agent kept its connection: the very same decision there
    // is a plain approval — the grant, the released run, exactly one job.
    let (status, receipt) = decide(
        &client,
        &base,
        &other,
        &other.owner.jwt,
        other_approval,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["status"], json!("approved"));
    assert!(room_granted(&su, &other, other.room).await);
    assert_eq!(run_state(&su, other_run).await.0, "queued");
    assert_eq!(jobs_for_agent(&su, &other).await, 1, "exactly one job");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#3857)"]
async fn a_card_without_the_connection_that_raised_it_waits_for_rejection_or_expiry() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    // `None`: a card written before the pin existed. `Some(other)`: a pin that names
    // a connection that is not the one standing. Both are closed, not guessed at.
    for pin in [None, Some(Uuid::new_v4())] {
        let f = seed(&su).await;
        let (approval, run, _) = raise_card(&client, &base, &su, &f, f.room).await;
        match pin {
            None => sqlx::query(
                "UPDATE approval SET payload = payload #- '{action,pins,hostedConnection}' \
                  WHERE id=$1",
            )
            .bind(approval),
            Some(other) => sqlx::query(
                "UPDATE approval SET payload = jsonb_set(payload, \
                   '{action,pins,hostedConnection}', to_jsonb($2::text)) WHERE id=$1",
            )
            .bind(approval)
            .bind(other.to_string()),
        }
        .execute(&su)
        .await
        .unwrap();

        assert_stale_connection_refusal(&client, &base, &su, &f, approval, run, &[f.connection])
            .await;
    }
}

// ---------------------------------------------------------------------------
// G2 — the per-connection ceiling
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#3857)"]
async fn the_per_connection_ceiling_falls_back_to_the_notice_line() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    let mut rooms = Vec::new();
    for index in 0..6 {
        rooms.push(
            seed_channel(
                &su,
                f.workspace,
                &format!("cap{index}"),
                &[f.owner.id, f.agent],
            )
            .await,
        );
    }
    for room in &rooms[..5] {
        raise_card(&client, &base, &su, &f, *room).await;
    }
    send(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        rooms[5],
        &format!("@{} 여섯 번째 방", f.agent_handle),
    )
    .await;
    assert!(in_place_cards(&su, &f, rooms[5]).await.is_empty());
    assert_eq!(
        notices(&su, &f, rooms[5]).await,
        vec!["hosted_channel_unapproved".to_string()]
    );
    assert_eq!(jobs_for_agent(&su, &f).await, 0);
}

#[path = "hosted_inplace_grant/guest_calls_8175.rs"]
mod guest_calls_8175;

#[path = "hosted_inplace_grant/read_tier_6982.rs"]
mod read_tier_6982;

#[path = "hosted_inplace_grant/read_tier_6996.rs"]
mod read_tier_6996;

#[path = "hosted_inplace_grant/read_tier_7014.rs"]
mod read_tier_7014;

#[path = "hosted_inplace_grant/read_tier_7085.rs"]
mod read_tier_7085;

#[path = "hosted_inplace_grant/read_tier_7104.rs"]
mod read_tier_7104;

#[path = "hosted_inplace_grant/read_tier_7437.rs"]
mod read_tier_7437;

// ---------------------------------------------------------------------------
// #6581 — a pending classification keeps the connection range it held
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6581)"]
async fn a_pending_classification_agent_keeps_its_range_and_the_card_records_why() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();
    let (approval, run, _) = raise_card(&client, &base, &su, &f, f.room).await;

    // The agent is moved back to pending (the state a not-yet-resolved legacy row is in).
    sqlx::query(
        "UPDATE agent SET classification = NULL, classification_status = 'pending', \
                classification_source = NULL, classified_at = NULL, \
                classification_pending_reason = 'missing_evidence' \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(f.workspace)
    .bind(f.agent)
    .execute(&su)
    .await
    .expect("move the agent to pending");
    // NEGATIVE: the approval is refused with the closed 409 and writes nothing.
    let (status, receipt) = decide(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        approval,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 409, "{receipt}");
    assert_eq!(
        receipt["status"],
        json!("classification_pending"),
        "{receipt}"
    );
    assert!(
        !room_granted(&su, &f, f.room).await,
        "the range did not widen"
    );
    assert!(!connection_covers(&su, &f, f.connection, f.room).await);
    assert_eq!(approval_status(&su, approval).await, "pending");
    assert_eq!(run_state(&su, run).await.0, "awaiting_approval");
    assert_eq!(jobs_for_agent(&su, &f).await, 0, "no job");
    let granted_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 \
           AND action = 'hosted_connection.channels_granted'",
    )
    .bind(f.workspace)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(granted_audits, 0, "no grant was audited");
    let last_attempt: Option<String> = sqlx::query_scalar(
        "SELECT m.props->>'last_attempt' FROM approval a \
           JOIN message m ON m.id = a.request_message_id WHERE a.id = $1",
    )
    .bind(approval)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        last_attempt.as_deref(),
        Some("classification_pending"),
        "the card keeps the reason"
    );

    // POSITIVE: once the row is classified the same card widens the range.
    sqlx::query(
        "UPDATE agent SET classification = 'team', classification_status = 'classified', \
                classification_source = 'legacy_team_hosted', classified_at = now(), \
                classification_pending_reason = NULL \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(f.workspace)
    .bind(f.agent)
    .execute(&su)
    .await
    .expect("classify the agent");
    let (status, receipt) = decide(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        approval,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert!(
        room_granted(&su, &f, f.room).await,
        "a classified agent widens"
    );
}
