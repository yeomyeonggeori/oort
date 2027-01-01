//! #8222 (ADR-0196 증보 2026-12-23 MG1 ~ MG3 · MG9 · MG10) — the one verdict, measured on a real database.
//!
//! | test | acceptance | what turns it red |
//! |---|---|---|
//! | `without_a_default_every_answer_equals_the_old_functions` | MG-A1 | any change to who reads in a workspace with no default row |
//! | `the_default_reaches_only_the_closed_four` | MG-A5 | opening the list to an unknown mode, or dropping one off-server signal |
//! | `turning_off_works_without_a_grant_and_outlives_all_on` | MG-A2 · A3 · A4 | the old "nothing to revoke" no-op |
//! | `a_personal_profile_reads_by_default_for_its_owner_only` | MG-A6 | dropping the owner comparison of step 5 |
//! | `no_database_function_but_the_verdict_reads_the_grant_table` | MG-A14 | a second reader in SQL |
//! | `the_screen_says_what_serving_does` | MG-A14 | a second verdict in Rust |
//! | `the_default_row_is_guarded` | MG9 | a trigger rule or a privilege |
//!
//! The Agent Port entry with and without the new argument (MG-A15) is the end of the first test. Every other
//! entry (MG-A15) and guests (MG-A13) are measured next to the worker's serving fixtures:
//! `momo-agent-worker` `memory_team_memory_grant_serving_pg`.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test workspace_agent_memory_default_pg -- --ignored --test-threads=1
//! ```

use std::path::PathBuf;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::{AgentMemoryVerdictReason, MemoryOperatorSwitches};
use momo_auth::{Principal, PrincipalKind};
use momo_db::sqlx::{self, Row};
use momo_db::{with_tenant_tx, PgConnection, PgPool};
use momo_server::auth::FullPersonSession;
use momo_server::routes::agent_team_memory_grants::{
    get as get_grant, grant as put_grant, list as list_grants, put_owner_opt_out,
    revoke as delete_grant, AgentTeamMemoryGrantMutationResponse, PutOwnerTeamMemoryOptOutRequest,
};
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, momo_worker_pool_with_max,
    superuser_pool_with_max, test_lock,
};
use uuid::Uuid;

const COHOSTED_URL: &str = "https://cohosted-agent.invalid/v1";
const PLAIN_URL: &str = "https://api.example.invalid/v1";
const MARKER: &str = "MARKER-8222";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

async fn exec(conn: &mut PgConnection, sql: &str) {
    sqlx::raw_sql(sql)
        .execute(conn)
        .await
        .unwrap_or_else(|e| panic!("{e}\n{sql}"));
}

async fn seed_ws(conn: &mut PgConnection) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("s8222-{}", ws.simple()))
        .execute(conn)
        .await
        .expect("workspace");
    ws
}

async fn seed_member(
    conn: &mut PgConnection,
    ws: Uuid,
    kind: &str,
    role: &str,
    name: &str,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, $3::member_kind, $4, $5)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(name)
    .bind(format!("m{}", &id.simple().to_string()[..12]))
    .execute(&mut *conn)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(conn)
    .await
    .expect("workspace_membership");
    id
}

async fn seed_channel(conn: &mut PgConnection, ws: Uuid, members: &[Uuid]) -> Uuid {
    let ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) \
         VALUES ($1, $2, 'private'::channel_kind, $3)",
    )
    .bind(ch)
    .bind(ws)
    .bind(format!("c8222-{}", &ch.simple().to_string()[..8]))
    .execute(&mut *conn)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch)
        .bind(ws)
        .execute(&mut *conn)
        .await
        .expect("channel_seq");
    for member in members {
        join(conn, ws, ch, *member).await;
    }
    ch
}

async fn join(conn: &mut PgConnection, ws: Uuid, ch: Uuid, member: Uuid) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(ch)
    .bind(member)
    .execute(conn)
    .await
    .expect("membership");
}

async fn seed_msg(
    conn: &mut PgConnection,
    ws: Uuid,
    ch: Uuid,
    author: Uuid,
    body: &str,
) -> (Uuid, i64) {
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
    )
    .bind(ch)
    .fetch_one(&mut *conn)
    .await
    .expect("seq");
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, author_member_id, seq, hlc_ts, hlc_count, type, body) \
         VALUES ($1, $2, $3, $4, $5, 0, 0, 'text'::message_type, $6)",
    )
    .bind(id)
    .bind(ws)
    .bind(ch)
    .bind(author)
    .bind(seq)
    .bind(body)
    .execute(conn)
    .await
    .expect("message");
    (id, seq)
}

/// One digest and one item in `ch`, both resting on one message of `author`.
async fn seed_memory(conn: &mut PgConnection, ws: Uuid, ch: Uuid, author: Uuid) {
    let (msg, seq) = seed_msg(conn, ws, ch, author, MARKER).await;
    let (digest, item) = (Uuid::new_v4(), Uuid::new_v4());
    sqlx::query(
        "INSERT INTO mem_digest (id, workspace_id, channel_id, level, from_seq, to_seq, body, source_count, prompt_version) \
         VALUES ($1, $2, $3, 'day', $4, $4, $5, 1, 'v0')",
    )
    .bind(digest)
    .bind(ws)
    .bind(ch)
    .bind(seq)
    .bind(format!("요약 {MARKER}"))
    .execute(&mut *conn)
    .await
    .expect("mem_digest");
    sqlx::query(
        "INSERT INTO mem_item (id, workspace_id, space_kind, channel_id, kind, origin, body, \
                               valid_from, content_hash, extractor_version, source_count) \
         VALUES ($1, $2, 'channel', $3, 'fact', 'confirmed', $4, now(), $5, 'v1', 1)",
    )
    .bind(item)
    .bind(ws)
    .bind(ch)
    .bind(format!("항목 {MARKER}"))
    .bind(format!("hash-8222-{}", item.simple()))
    .execute(&mut *conn)
    .await
    .expect("mem_item");
    for (column, id) in [("digest_id", digest), ("item_id", item)] {
        sqlx::query(&format!(
            "INSERT INTO mem_evidence (workspace_id, {column}, channel_id, message_id) \
             VALUES ($1, $2, $3, $4)"
        ))
        .bind(ws)
        .bind(id)
        .bind(ch)
        .bind(msg)
        .execute(&mut *conn)
        .await
        .expect("mem_evidence");
    }
}

/// The columns of `agent` this file varies.
#[derive(Clone, Copy)]
struct Shape {
    /// `None` = classification not settled.
    class: Option<&'static str>,
    mode: Option<&'static str>,
    base_url: &'static str,
    /// Subscription harness and device of an agent on its owner's computer.
    device: bool,
}

const TEAM: Shape = Shape {
    class: Some("team"),
    mode: None,
    base_url: PLAIN_URL,
    device: false,
};
const PERSONAL: Shape = Shape {
    class: Some("personal"),
    ..TEAM
};

async fn seed_agent(
    conn: &mut PgConnection,
    ws: Uuid,
    owner: Uuid,
    name: &str,
    shape: Shape,
) -> Uuid {
    let agent = seed_member(conn, ws, "agent", "member", name).await;
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, \
                            invocation_scope, subscription_harness, subscription_device_id, \
                            classification, classification_status, classification_source, classified_at) \
         VALUES ($1, $2, CASE WHEN $5::text = 'hosted_dial_in' THEN 'hosted-agent' ELSE 'gpt-5' END, \
                 CASE WHEN $5::text = 'hosted_dial_in' THEN 'https://hosted-agent.invalid/disabled' ELSE $3 END, $4, \
                 CASE WHEN $5::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('execution_mode', $5::text) END, \
                 CASE WHEN $6 THEN 'owner_only' ELSE 'workspace' END, \
                 CASE WHEN $6 THEN 'claude_code' END, CASE WHEN $6 THEN 'device-' || left($1::text, 8) END, \
                 $7::text, CASE WHEN $7::text IS NULL THEN 'pending' ELSE 'classified' END, \
                 CASE $7::text WHEN 'team' THEN 'team_registration' WHEN 'personal' THEN 'self_registration' END, \
                 CASE WHEN $7::text IS NOT NULL THEN now() END)",
    )
    .bind(agent)
    .bind(ws)
    .bind(shape.base_url)
    .bind(owner)
    .bind(shape.mode)
    .bind(shape.device)
    .bind(shape.class)
    .execute(&mut *conn)
    .await
    .expect("agent");
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1, $2, $3, false)",
    )
    .bind(agent)
    .bind(ws)
    .bind(owner)
    .execute(conn)
    .await
    .expect("agent_profile");
    agent
}

async fn add_profile_row(conn: &mut PgConnection, ws: Uuid, owner: Uuid, agent: Uuid) {
    sqlx::query(
        "INSERT INTO shared_runner_profile (workspace_id, owner_member_id, agent_member_id, created_by_member_id) \
         VALUES ($1, $2, $3, $2)",
    )
    .bind(ws)
    .bind(owner)
    .bind(agent)
    .execute(conn)
    .await
    .expect("shared_runner_profile");
}

async fn add_card(conn: &mut PgConnection, ws: Uuid, admin: Uuid, agent: Uuid) {
    sqlx::query(
        "INSERT INTO agent_card_registration (workspace_id, source_url, card_url, name, agent_url, \
                                              capabilities, raw_card, status, created_by, agent_member_id, confirmed_at) \
         VALUES ($1, 'https://card.example.invalid', 'https://card.example.invalid/card', 'card', \
                 'https://card.example.invalid/a2a', '{}', '{}', 'confirmed', $2, $3, now())",
    )
    .bind(ws)
    .bind(admin)
    .bind(agent)
    .execute(conn)
    .await
    .expect("agent_card_registration");
}

/// An active external connection with its credential; returns `(connection, token)`.
async fn connect(
    conn: &mut PgConnection,
    ws: Uuid,
    agent: Uuid,
    owner: Uuid,
    ch: Uuid,
) -> (Uuid, Uuid) {
    let scopes: Vec<String> = [
        "agent:port:connect",
        "agent:inbox:read",
        "messages:read",
        "messages:write",
        "agent:jobs:read",
        "agent:runs:callback",
    ]
    .map(str::to_string)
    .to_vec();
    let (connection, token) = (Uuid::new_v4(), Uuid::new_v4());
    sqlx::query(
        "INSERT INTO hosted_agent_connection ( \
           id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, \
           detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by \
         ) VALUES ($1, $2, $3, 'detected', now(), now(), $4, $4, now(), $5, $6, $4)",
    )
    .bind(connection)
    .bind(ws)
    .bind(agent)
    .bind(owner)
    .bind(vec![ch])
    .bind(&scopes)
    .execute(&mut *conn)
    .await
    .expect("hosted_agent_connection");
    sqlx::query(
        "INSERT INTO token (id, workspace_id, kind, token_hash, actor_member_id, scopes, label, \
                            audience, credential_class, hosted_connection_id, created_by) \
         VALUES ($1, $2, 'agent_bearer', digest($3::text, 'sha256'), $4, $5, 'hosted-8222', \
                 '/v1/mcp/agent-port', 'hosted_active', $6, $7)",
    )
    .bind(token)
    .bind(ws)
    .bind(token.to_string())
    .bind(agent)
    .bind(&scopes)
    .bind(connection)
    .bind(owner)
    .execute(&mut *conn)
    .await
    .expect("token");
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'active', active_token_id = $2, proved_at = now(), proved_by = $3 WHERE id = $1",
    )
    .bind(connection)
    .bind(token)
    .bind(agent)
    .execute(conn)
    .await
    .expect("activate");
    (connection, token)
}

/// A running run `requester` called in `ch`, and the leased job an external agent would hold.
struct Run {
    id: Uuid,
    job: i64,
    lease: Uuid,
}

async fn seed_run(
    conn: &mut PgConnection,
    ws: Uuid,
    agent: Uuid,
    ch: Uuid,
    requester: Uuid,
) -> Run {
    let (msg, _) = seed_msg(conn, ws, ch, requester, "기억 확인").await;
    let (id, lease) = (Uuid::new_v4(), Uuid::new_v4());
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id, status, depth) \
         VALUES ($1, $2, $3, $4, $5, 'running'::run_status, 0)",
    )
    .bind(id)
    .bind(ws)
    .bind(agent)
    .bind(ch)
    .bind(msg)
    .execute(&mut *conn)
    .await
    .expect("agent_run");
    let job = sqlx::query_scalar(
        "INSERT INTO outbox (workspace_id, kind, status, method, payload, partition_key, \
                             lease_owner, lease_acquired_at, lease_expires_at) \
         VALUES ($1, 'agent_job'::outbox_kind, 'pending'::outbox_status, 'gateway', \
                 jsonb_build_object('run_id', $2::uuid, 'agent_member_id', $3::uuid, 'channel_id', $4::uuid, \
                                    'author_member_id', $5::uuid), \
                 $3, $6, now(), now() + interval '30 minutes') RETURNING id",
    )
    .bind(ws)
    .bind(id)
    .bind(agent)
    .bind(ch)
    .bind(requester)
    .bind(lease)
    .fetch_one(conn)
    .await
    .expect("outbox");
    Run { id, job, lease }
}

async fn write_grant(conn: &mut PgConnection, ws: Uuid, agent: Uuid, admin: Uuid) {
    sqlx::query(
        "INSERT INTO agent_team_memory_grant (workspace_id, agent_member_id, granted_by_member_id, granted_at) \
         VALUES ($1, $2, $3, clock_timestamp())",
    )
    .bind(ws)
    .bind(agent)
    .bind(admin)
    .execute(conn)
    .await
    .expect("grant");
}

/// Set the workspace default the way MG-3's route will: through `momo_app`, one step of `seq` at a time.
async fn set_default(app: &PgPool, ws: Uuid, admin: Uuid, on: bool) {
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO workspace_agent_memory_default \
                   (workspace_id, default_on, set_by_member_id, set_place, last_all_off_at) \
                 VALUES ($1, $2, $3, 'settings', CASE WHEN $2 THEN NULL ELSE clock_timestamp() END) \
                 ON CONFLICT (workspace_id) DO UPDATE \
                   SET default_on = EXCLUDED.default_on, \
                       seq = workspace_agent_memory_default.seq + 1, \
                       set_by_member_id = EXCLUDED.set_by_member_id, \
                       set_place = EXCLUDED.set_place, \
                       last_all_off_at = COALESCE(EXCLUDED.last_all_off_at, workspace_agent_memory_default.last_all_off_at)",
            )
            .bind(ws)
            .bind(on)
            .bind(admin)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect("set the workspace default");
}

/// `(digests served, characters of tool output)` for a run, as the worker's memory role reads them.
async fn serve(
    wp: &PgPool,
    ws: Uuid,
    run: &Run,
    ch: Uuid,
    agent: Uuid,
    default_ok: bool,
) -> (usize, usize) {
    let mut tx = wp.begin().await.expect("tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("guc");
    exec(&mut tx, "SET LOCAL ROLE momo_memory").await;
    let digests: Vec<Option<Uuid>> =
        sqlx::query_scalar("SELECT digest_id FROM mem_serve_candidates($1, NULL, 20, 3000, $2)")
            .bind(run.id)
            .bind(default_ok)
            .fetch_all(&mut *tx)
            .await
            .expect("mem_serve_candidates");
    let entries: Vec<Option<serde_json::Value>> = sqlx::query_scalar(
        "SELECT entry FROM mem_tool_candidates($1, $2, $3, true, 'oort_memory_search', $4, NULL, NULL, NULL, $5)",
    )
    .bind(run.id)
    .bind(ch)
    .bind(agent)
    .bind(MARKER)
    .bind(default_ok)
    .fetch_all(&mut *tx)
    .await
    .expect("mem_tool_candidates");
    tx.rollback().await.expect("rollback");
    (
        digests.into_iter().flatten().count(),
        entries
            .into_iter()
            .flatten()
            .map(|entry| entry.to_string().chars().count())
            .sum(),
    )
}

fn person(ws: Uuid, member_id: Uuid) -> Principal {
    Principal {
        kind: PrincipalKind::Human,
        member_id,
        workspace_id: ws,
        token_id: None,
        scopes: vec![],
    }
}

fn state(app: &PgPool, agent_default_enabled: bool) -> AppState {
    AppState::new(app.clone(), "state-8222".into(), "ws://127.0.0.1:8000/ws")
        .with_memory_operator_switches(MemoryOperatorSwitches {
            agent_default_enabled,
            ..MemoryOperatorSwitches::default()
        })
}

/// Which admin or owner route to call.
#[derive(Clone, Copy)]
enum Act {
    Grant,
    Off,
    OwnerOff,
    OwnerResume,
}

async fn act(
    state: &AppState,
    ws: Uuid,
    actor: Uuid,
    agent: Uuid,
    act: Act,
) -> Result<AgentTeamMemoryGrantMutationResponse, StatusCode> {
    let (st, who, full, path) = (
        State(state.clone()),
        Extension(person(ws, actor)),
        Some(Extension(FullPersonSession)),
        Path((ws.to_string(), agent.to_string())),
    );
    let result = match act {
        Act::Grant => put_grant(st, who, full, path).await,
        Act::Off => delete_grant(st, who, full, path).await,
        Act::OwnerOff | Act::OwnerResume => {
            let request = PutOwnerTeamMemoryOptOutRequest {
                opted_out: matches!(act, Act::OwnerOff),
            };
            put_owner_opt_out(st, who, full, path, Json(request)).await
        }
    };
    result.map(|Json(body)| body).map_err(|error| error.status)
}

async fn guard_refuses(conn: &mut PgConnection, sql: &str, fragment: &str) {
    exec(conn, "SAVEPOINT refused").await;
    let error = sqlx::raw_sql(sql)
        .execute(&mut *conn)
        .await
        .expect_err(sql)
        .to_string();
    exec(conn, "ROLLBACK TO SAVEPOINT refused").await;
    assert!(error.contains(fragment), "{sql}\n-> {error}");
}

// ---------------------------------------------------------------------------
// MG-A1
// ---------------------------------------------------------------------------

/// A function of migration 301 under another name: the oracle is the file that is live before 324.
fn old_function(name: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../server/Migrations/301_memory_execution_site_scope.sql");
    let text = std::fs::read_to_string(path).expect("migration 301");
    let start = text
        .find(&format!("CREATE OR REPLACE FUNCTION public.{name}("))
        .expect(name);
    let rest = &text[start..];
    let quote = if rest.find("AS $function$").unwrap_or(usize::MAX)
        < rest.find("AS $$").unwrap_or(usize::MAX)
    {
        "$function$"
    } else {
        "$$"
    };
    let open = rest.find(&format!("AS {quote}")).expect("body") + 3 + quote.len();
    let end = open + rest[open..].find(quote).expect("end of body") + quote.len();
    rest[..end]
        .replace(
            "public.mem_run_team_memory_ok(",
            "public.old301_team_memory_ok(",
        )
        .replace(
            "public.mem_run_read_tools_gate(",
            "public.old301_tools_gate(",
        )
        .replace("public.mem_agent_port_gate(", "public.old301_port_gate(")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stored {
    NoRow,
    Granted,
    AdminOff,
    OwnerOff,
    OwnerOffNeverGranted,
    AdminAndOwnerOff,
    GrantedButInactive,
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn without_a_default_every_answer_equals_the_old_functions() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let mut tx = su.begin().await.expect("tx");
    let c = &mut *tx;
    for name in [
        "mem_run_team_memory_ok",
        "mem_run_read_tools_gate",
        "mem_agent_port_gate",
    ] {
        exec(c, &old_function(name)).await;
    }
    exec(
        c,
        "ALTER FUNCTION public.old301_team_memory_ok(uuid) OWNER TO mem_definer; \
         ALTER FUNCTION public.old301_tools_gate(uuid, boolean, boolean, uuid) OWNER TO mem_definer; \
         ALTER FUNCTION public.old301_port_gate(bigint, uuid, uuid, boolean, boolean) OWNER TO mem_definer;",
    )
    .await;

    let ws = seed_ws(c).await;
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *c)
        .await
        .expect("guc");
    let admin = seed_member(c, ws, "human", "admin", "Admin").await;
    let owner = seed_member(c, ws, "human", "member", "Owner").await;
    let teammate = seed_member(c, ws, "human", "member", "Teammate").await;
    let ch = seed_channel(c, ws, &[admin, owner, teammate]).await;

    let (mut compared, mut allowed, mut codes) = (0, 0, std::collections::BTreeSet::new());
    let mut external = Vec::new();
    // Five places of the roster, plus two shapes SQL used to call "server".
    for site in [
        "server team",
        "shared runner profile",
        "owner device",
        "external connection",
        "external personal",
        "card",
        "dedicated runner",
        "unsettled",
        "unsettled outside",
    ] {
        for stored in [
            Stored::NoRow,
            Stored::Granted,
            Stored::AdminOff,
            Stored::OwnerOff,
            Stored::OwnerOffNeverGranted,
            Stored::AdminAndOwnerOff,
            Stored::GrantedButInactive,
        ] {
            for (drift, delivery) in [(false, false), (true, false), (false, true), (true, true)] {
                if delivery
                    && (site != "owner device"
                        || stored == Stored::OwnerOffNeverGranted
                        || stored == Stored::NoRow)
                {
                    continue;
                }
                let shape = match site {
                    "shared runner profile" => Shape {
                        mode: Some("shared_runner"),
                        ..PERSONAL
                    },
                    "owner device" => Shape {
                        mode: Some("hosted_dial_in"),
                        device: true,
                        ..PERSONAL
                    },
                    "external connection" => Shape {
                        mode: Some("hosted_dial_in"),
                        ..TEAM
                    },
                    "external personal" => Shape {
                        mode: Some("hosted_dial_in"),
                        ..PERSONAL
                    },
                    "dedicated runner" => Shape {
                        mode: Some("dedicated_runner"),
                        ..TEAM
                    },
                    "unsettled" => Shape {
                        class: None,
                        ..TEAM
                    },
                    "unsettled outside" => Shape {
                        class: None,
                        mode: Some("hosted_dial_in"),
                        ..TEAM
                    },
                    _ => TEAM,
                };
                let agent = seed_agent(c, ws, owner, site, shape).await;
                join(c, ws, ch, agent).await;
                let token = match site {
                    "owner device"
                    | "external connection"
                    | "external personal"
                    | "unsettled outside" => Some(connect(c, ws, agent, owner, ch).await.1),
                    "card" => {
                        add_card(c, ws, admin, agent).await;
                        None
                    }
                    _ => None,
                };
                if site == "external personal" {
                    exec(c, &format!("UPDATE agent SET personal_external_owner_id = owner_human_id WHERE member_id = '{agent}'")).await;
                }
                if !matches!(stored, Stored::NoRow | Stored::OwnerOffNeverGranted) {
                    write_grant(c, ws, agent, admin).await;
                }
                if delivery {
                    exec(c, &format!(
                        "UPDATE agent_team_memory_grant SET teammate_device_delivery_allowed = true, \
                                teammate_device_delivery_by = '{admin}', teammate_device_delivery_at = clock_timestamp() \
                          WHERE agent_member_id = '{agent}'"
                    )).await;
                }
                let owner_off = "owner_opted_out = true, owner_opted_out_at = clock_timestamp()";
                match stored {
                    Stored::NoRow | Stored::Granted => {}
                    Stored::OwnerOffNeverGranted => exec(c, &format!(
                        "INSERT INTO agent_team_memory_grant (workspace_id, agent_member_id, owner_opted_out, owner_opted_out_by, owner_opted_out_at) \
                         VALUES ('{ws}', '{agent}', true, '{owner}', clock_timestamp())"
                    )).await,
                    Stored::GrantedButInactive => {
                        exec(c, &format!("UPDATE member SET status = 'suspended' WHERE id = '{agent}'")).await;
                    }
                    Stored::AdminOff | Stored::OwnerOff | Stored::AdminAndOwnerOff => {
                        if stored != Stored::AdminOff {
                            exec(c, &format!("UPDATE agent_team_memory_grant SET {owner_off}, owner_opted_out_by = '{owner}' WHERE agent_member_id = '{agent}'")).await;
                        }
                        if stored != Stored::OwnerOff {
                            exec(c, &format!("UPDATE agent_team_memory_grant SET revoked_by_member_id = '{admin}', revoked_at = clock_timestamp() WHERE agent_member_id = '{agent}'")).await;
                        }
                    }
                }
                if drift {
                    exec(
                        c,
                        &format!(
                            "UPDATE agent SET model = 'another-model' WHERE member_id = '{agent}'"
                        ),
                    )
                    .await;
                }
                for requester in [owner, teammate, admin] {
                    let run = seed_run(c, ws, agent, ch, requester).await;
                    let label = format!("{site} · {stored:?} · drift {drift} · delivery {delivery} · owner calls {}", requester == owner);
                    exec(c, "SET LOCAL ROLE mem_definer").await;
                    let row = sqlx::query(
                        "SELECT public.old301_team_memory_ok($1) AS old_ok, public.mem_run_team_memory_ok($1) AS same, \
                                public.mem_run_team_memory_ok($1, true) AS told",
                    )
                    .bind(run.id)
                    .fetch_one(&mut *c)
                    .await
                    .expect("ok");
                    let (old, same, told): (bool, bool, bool) =
                        (row.get(0), row.get(1), row.get(2));
                    assert_eq!((same, told), (old, old), "verdict: {label}");
                    allowed += usize::from(old);
                    let gates: Vec<String> = sqlx::query_scalar(
                        "SELECT row_to_json(g)::text FROM public.old301_tools_gate($1, true, false, NULL) g \
                         UNION ALL SELECT row_to_json(g)::text FROM public.mem_run_read_tools_gate($1, true, false, NULL) g \
                         UNION ALL SELECT row_to_json(g)::text FROM public.mem_run_read_tools_gate($1, true, false, NULL, true) g",
                    )
                    .bind(run.id)
                    .fetch_all(&mut *c)
                    .await
                    .expect("tools gate");
                    assert_eq!(gates.len(), 3);
                    assert!(
                        gates.iter().all(|g| *g == gates[0]),
                        "tools gate: {label}: {gates:?}"
                    );
                    exec(c, "RESET ROLE").await;
                    let port: Vec<String> = sqlx::query_scalar(
                        "SELECT row_to_json(g)::text FROM public.old301_port_gate($1, $2, $3, true, true) g \
                         UNION ALL SELECT row_to_json(g)::text FROM public.mem_agent_port_gate($1, $2, $3, true, true) g \
                         UNION ALL SELECT row_to_json(g)::text FROM public.mem_agent_port_gate($1, $2, $3, true, true, true) g",
                    )
                    .bind(run.job)
                    .bind(run.lease)
                    .bind(token)
                    .fetch_all(&mut *c)
                    .await
                    .expect("port gate");
                    assert_eq!(port.len(), 3);
                    assert!(
                        port.iter().all(|g| *g == port[0]),
                        "port gate: {label}: {port:?}"
                    );
                    codes.insert(
                        gates[0]
                            .split("\"code\":")
                            .nth(1)
                            .unwrap_or_default()
                            .to_string(),
                    );
                    codes.insert(format!("port {}", port[0]));
                    if token.is_some() {
                        external.push((label, run, token, port[0].clone()));
                    }
                    compared += 1;
                }
            }
        }
    }
    // MG-A15 for the Agent Port entry: the same external runs once the workspace turned the default on.
    // The default never reaches them, whatever the entry is told, and direct grants answer as before.
    exec(
        c,
        &format!(
            "INSERT INTO workspace_agent_memory_default (workspace_id, default_on, set_by_member_id, set_place) \
             VALUES ('{ws}', true, '{admin}', 'settings')"
        ),
    )
    .await;
    let mut open = 0;
    for (label, run, token, before) in &external {
        let now: Vec<String> = sqlx::query_scalar(
            "SELECT row_to_json(g)::text FROM public.mem_agent_port_gate($1, $2, $3, true, true) g \
             UNION ALL SELECT row_to_json(g)::text FROM public.mem_agent_port_gate($1, $2, $3, true, true, false) g \
             UNION ALL SELECT row_to_json(g)::text FROM public.mem_agent_port_gate($1, $2, $3, true, true, true) g",
        )
        .bind(run.job)
        .bind(run.lease)
        .bind(token)
        .fetch_all(&mut *c)
        .await
        .expect("port gate");
        assert_eq!(now.len(), 3);
        assert!(
            now.iter().all(|answer| answer == before),
            "port gate with the default on: {label}: {before} -> {now:?}"
        );
        open += usize::from(before.contains("true"));
    }
    assert!(
        external.len() > 150 && open > 0,
        "{} external runs, {open} open",
        external.len()
    );
    tx.rollback().await.expect("rollback");
    // The comparison is worth something only if both answers and the teammate branches occur.
    eprintln!("compared {compared} runs, {allowed} allowed, answers: {codes:#?}");
    assert!(compared > 400 && allowed >= 40 && allowed < compared / 2);
    for needed in [
        "allowed",
        "team_memory_not_granted",
        "teammate_personal_agent_closed",
        "teammate_job_closed",
        "classification_pending",
    ] {
        assert!(
            codes.iter().any(|code| code.contains(needed)),
            "no combination answered {needed}"
        );
    }
}

// ---------------------------------------------------------------------------
// MG-A5
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_default_reaches_only_the_closed_four() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let mut tx = su.begin().await.expect("tx");
    let c = &mut *tx;
    // Some of these shapes cannot be written today. The list must not lean on that, so this transaction
    // (rolled back) lets them in.
    exec(
        c,
        "DO $$ DECLARE t text; n text; BEGIN \
           FOR t, n IN SELECT conrelid::regclass, conname FROM pg_constraint \
                        WHERE conrelid IN ('agent'::regclass, 'hosted_agent_connection'::regclass) AND contype = 'c' LOOP \
             EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', t, n); \
           END LOOP; END $$; \
         ALTER TABLE agent DISABLE TRIGGER USER; \
         ALTER TABLE hosted_agent_connection DISABLE TRIGGER USER; \
         ALTER TABLE agent_provider_pin DISABLE TRIGGER USER;",
    )
    .await;
    let ws = seed_ws(c).await;
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *c)
        .await
        .expect("guc");
    let admin = seed_member(c, ws, "human", "admin", "Admin").await;
    let ch = seed_channel(c, ws, &[admin]).await;
    exec(
        c,
        &format!(
            "INSERT INTO workspace_agent_memory_default (workspace_id, default_on, set_by_member_id, set_place) \
             VALUES ('{ws}', true, '{admin}', 'settings')"
        ),
    )
    .await;

    async fn reads(
        c: &mut PgConnection,
        ws: Uuid,
        agent: Uuid,
        ch: Uuid,
        owner: Uuid,
    ) -> (Option<String>, bool, String) {
        let run = seed_run(c, ws, agent, ch, owner).await;
        exec(c, "SET LOCAL ROLE mem_definer").await;
        let row = sqlx::query(
            "SELECT public.mem_agent_default_reach($1, $2) AS reach, public.mem_run_team_memory_ok($3, true) AS ok, \
                    (SELECT v.reason FROM public.mem_agent_memory_verdict($1, $2, NULL, true, true) v) AS reason",
        )
        .bind(ws)
        .bind(agent)
        .bind(run.id)
        .fetch_one(&mut *c)
        .await
        .expect("verdict");
        exec(c, "RESET ROLE").await;
        (row.get("reach"), row.get("ok"), row.get("reason"))
    }
    /// An agent of the listed kind, with nothing pointing off the server.
    async fn listed(
        c: &mut PgConnection,
        ws: Uuid,
        ch: Uuid,
        kind: &str,
        class: &'static str,
    ) -> (Uuid, Uuid) {
        let owner = seed_member(c, ws, "human", "member", "Owner").await;
        join(c, ws, ch, owner).await;
        let shape = Shape {
            class: Some(class),
            mode: (kind == "shared_runner_profile").then_some("shared_runner"),
            base_url: if kind == "cohosted_hermes" {
                COHOSTED_URL
            } else {
                PLAIN_URL
            },
            device: false,
        };
        let agent = seed_agent(c, ws, owner, "Listed", shape).await;
        join(c, ws, ch, agent).await;
        match kind {
            "team_ai" => exec(c, &format!(
                "UPDATE workspace SET settings = COALESCE(settings, '{{}}') || jsonb_build_object('team_ai_agent_member_id', '{agent}') WHERE id = '{ws}'"
            )).await,
            "shared_runner_profile" => add_profile_row(c, ws, owner, agent).await,
            "operator_pinned" => exec(c, &format!(
                "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind) VALUES ('{agent}', '{ws}', 'operator_env')"
            )).await,
            _ => {}
        }
        (agent, owner)
    }

    let kinds = [
        "team_ai",
        "shared_runner_profile",
        "operator_pinned",
        "cohosted_hermes",
    ];
    // One off-server signal, a mode nobody knows, or an unsettled classification: each alone closes it.
    let closing = [
        ("personal alias", "UPDATE agent SET personal_agent = true WHERE member_id = '{agent}'"),
        ("member_host", "UPDATE agent SET config = config || '{\"execution_mode\":\"member_host\"}' WHERE member_id = '{agent}'"),
        ("hosted_dial_in", "UPDATE agent SET config = config || '{\"execution_mode\":\"hosted_dial_in\"}' WHERE member_id = '{agent}'"),
        ("dedicated runner", "UPDATE agent SET config = config || '{\"execution_mode\":\"dedicated_runner\"}' WHERE member_id = '{agent}'"),
        ("unknown mode", "UPDATE agent SET config = config || '{\"execution_mode\":\"orbital_runner\"}' WHERE member_id = '{agent}'"),
        ("mode in another case", "UPDATE agent SET config = config || '{\"execution_mode\":\"Shared_Runner\"}' WHERE member_id = '{agent}'"),
        ("leftover subscription device", "UPDATE agent SET subscription_device_id = 'device-left' WHERE member_id = '{agent}'"),
        ("blank subscription device", "UPDATE agent SET subscription_device_id = '' WHERE member_id = '{agent}'"),
        ("live connection", "INSERT INTO hosted_agent_connection (workspace_id, agent_member_id, status, created_by) VALUES ('{ws}', '{agent}', 'pairing_pending', '{admin}')"),
        ("disconnected connection", "INSERT INTO hosted_agent_connection (workspace_id, agent_member_id, status, created_by) VALUES ('{ws}', '{agent}', 'disconnected', '{admin}')"),
        ("confirmed card", "INSERT INTO agent_card_registration (workspace_id, source_url, card_url, name, agent_url, capabilities, raw_card, status, created_by, agent_member_id, confirmed_at) VALUES ('{ws}', 'https://c.invalid', 'https://c.invalid/c', 'c', 'https://c.invalid/a', '{}', '{}', 'confirmed', '{admin}', '{agent}', now())"),
        ("classification not settled", "UPDATE agent SET classification = NULL, classification_status = 'pending' WHERE member_id = '{agent}'"),
    ];
    for kind in kinds {
        for class in ["team", "personal"] {
            let (agent, owner) = listed(c, ws, ch, kind, class).await;
            let reason = if class == "team" {
                "workspace_default"
            } else {
                "workspace_default_owner_calls"
            };
            assert_eq!(
                reads(c, ws, agent, ch, owner).await,
                (Some(kind.to_string()), true, reason.to_string()),
                "{kind} {class}: the default reaches it"
            );
            for (signal, sql) in closing {
                let (agent, owner) = listed(c, ws, ch, kind, class).await;
                exec(
                    c,
                    &sql.replace("{agent}", &agent.to_string())
                        .replace("{ws}", &ws.to_string())
                        .replace("{admin}", &admin.to_string()),
                )
                .await;
                assert_eq!(
                    reads(c, ws, agent, ch, owner).await,
                    (None, false, "needs_grant".to_string()),
                    "{kind} {class} + {signal}: closed"
                );
            }
        }
    }

    // Close to the list, but not on it. A name is never evidence.
    exec(
        c,
        &format!("UPDATE workspace SET settings = '{{}}' WHERE id = '{ws}'"),
    )
    .await;
    for (name, shape, extra) in [
        ("Hermes", TEAM, ""),
        ("코메토", TEAM, ""),
        ("cohosted address with a slash", Shape { base_url: "https://cohosted-agent.invalid/v1/", ..TEAM }, ""),
        ("cohosted address on the shared runner", Shape { base_url: COHOSTED_URL, mode: Some("shared_runner"), ..TEAM }, ""),
        ("shared runner without a profile row", Shape { mode: Some("shared_runner"), ..PERSONAL }, ""),
        ("shared runner address only", Shape { base_url: "https://shared-runner.invalid/v1", ..PERSONAL }, ""),
        ("pinned to a team link", TEAM, "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, link_position, link_endpoint_label) VALUES ('{agent}', '{ws}', 'team_link', 0, 'team')"),
        ("profile row without the mode", PERSONAL, "INSERT INTO shared_runner_profile (workspace_id, owner_member_id, agent_member_id, created_by_member_id) VALUES ('{ws}', '{owner}', '{agent}', '{owner}')"),
    ] {
        let owner = seed_member(c, ws, "human", "member", "Owner").await;
        join(c, ws, ch, owner).await;
        let agent = seed_agent(c, ws, owner, name, shape).await;
        join(c, ws, ch, agent).await;
        exec(c, &extra.replace("{agent}", &agent.to_string()).replace("{ws}", &ws.to_string()).replace("{owner}", &owner.to_string())).await;
        assert_eq!(
            reads(c, ws, agent, ch, owner).await,
            (None, false, "needs_grant".to_string()),
            "{name}: not on the list"
        );
    }
    tx.rollback().await.expect("rollback");
}

// ---------------------------------------------------------------------------
// MG-A2 · MG-A3 · the grant side of MG-A4
// ---------------------------------------------------------------------------

struct Place {
    ws: Uuid,
    admin: Uuid,
    owner: Uuid,
    teammate: Uuid,
    ch: Uuid,
}

async fn place(su: &PgPool) -> Place {
    let mut conn = su.acquire().await.expect("conn");
    let ws = seed_ws(&mut conn).await;
    let admin = seed_member(&mut conn, ws, "human", "admin", "Admin").await;
    let owner = seed_member(&mut conn, ws, "human", "member", "Owner").await;
    let teammate = seed_member(&mut conn, ws, "human", "member", "Teammate").await;
    let ch = seed_channel(&mut conn, ws, &[admin, owner, teammate]).await;
    seed_memory(&mut conn, ws, ch, admin).await;
    Place {
        ws,
        admin,
        owner,
        teammate,
        ch,
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn turning_off_works_without_a_grant_and_outlives_all_on() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let app = momo_app_pool_with_max(4).await;
    let wp = momo_worker_pool_with_max(2).await;
    let p = place(&su).await;
    let (agent, outside, run) = {
        let mut conn = su.acquire().await.expect("conn");
        // The same server's Hermes, with a person who looks after it.
        let agent = seed_agent(
            &mut conn,
            p.ws,
            p.owner,
            "Hermes",
            Shape {
                base_url: COHOSTED_URL,
                ..TEAM
            },
        )
        .await;
        sqlx::query("UPDATE agent SET co_managing_owner_id = $2 WHERE member_id = $1")
            .bind(agent)
            .bind(p.owner)
            .execute(&mut *conn)
            .await
            .expect("co-managing owner");
        join(&mut conn, p.ws, p.ch, agent).await;
        let outside = seed_agent(
            &mut conn,
            p.ws,
            p.owner,
            "Outside",
            Shape {
                mode: Some("hosted_dial_in"),
                ..TEAM
            },
        )
        .await;
        join(&mut conn, p.ws, p.ch, outside).await;
        connect(&mut conn, p.ws, outside, p.owner, p.ch).await;
        let run = seed_run(&mut conn, p.ws, agent, p.ch, p.owner).await;
        (agent, outside, run)
    };
    let st = state(&app, true);
    let served = || serve(&wp, p.ws, &run, p.ch, agent, true);

    // No default yet: nothing is read. Turning it on reads without anyone granting this agent, and the
    // screen says so in the words an old client knows.
    assert_eq!(served().await, (0, 0));
    set_default(&app, p.ws, p.admin, true).await;
    let (digests, tool_chars) = served().await;
    assert!(
        digests == 1 && tool_chars > 0,
        "{digests} digests, {tool_chars} chars"
    );
    let shown = |state: AppState, viewer: Uuid| {
        let p = &p;
        async move {
            get_grant(
                State(state),
                Extension(person(p.ws, viewer)),
                Some(Extension(FullPersonSession)),
                Path((p.ws.to_string(), agent.to_string())),
            )
            .await
            .expect("get")
            .0
            .grant
        }
    };
    let grant = shown(st.clone(), p.admin).await;
    assert_eq!(
        (
            grant.grant_state,
            grant.can_read_team_memory,
            grant.admin_granted,
            grant.granted_by_member_id
        ),
        ("granted", true, false, None)
    );
    // The operator's switch: same row, same screen, closed.
    let grant = shown(state(&app, false), p.admin).await;
    assert_eq!(
        (grant.grant_state, grant.can_read_team_memory),
        ("not_granted", false)
    );

    // MG-A3: the owner turns it off and on again.
    let off = act(&st, p.ws, p.owner, agent, Act::OwnerOff)
        .await
        .expect("owner off");
    assert_eq!(
        (
            off.changed,
            off.grant.grant_state,
            off.grant.can_read_team_memory
        ),
        (true, "owner_opted_out", false)
    );
    assert_eq!(served().await, (0, 0));
    let on = act(&st, p.ws, p.owner, agent, Act::OwnerResume)
        .await
        .expect("owner resume");
    assert_eq!(
        (
            on.changed,
            on.grant.grant_state,
            on.grant.can_read_team_memory
        ),
        (true, "granted", true)
    );
    assert_eq!(served().await.0, 1);

    // MG-A2: an administrator turns off an agent nobody granted. The answer is the new verdict.
    let off = act(&st, p.ws, p.admin, agent, Act::Off)
        .await
        .expect("admin off");
    assert_eq!(
        (
            off.changed,
            off.grant.grant_state,
            off.grant.can_read_team_memory
        ),
        (true, "revoked", false)
    );
    assert_eq!(off.grant.revoked_by_member_id, Some(p.admin.to_string()));
    assert_eq!(served().await, (0, 0));
    let again = act(&st, p.ws, p.admin, agent, Act::Off)
        .await
        .expect("again");
    assert!(!again.changed, "a repeat writes nothing");
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'memory.agent_grant.revoked'",
    )
    .bind(p.ws)
    .fetch_one(&su)
    .await
    .expect("audits");
    assert_eq!(audits, 1);
    // The owner cannot undo what the administrator did.
    assert_eq!(
        act(&st, p.ws, p.owner, agent, Act::OwnerResume).await.err(),
        Some(StatusCode::CONFLICT)
    );
    // All off, all on, twice: this agent stays off.
    for _ in 0..2 {
        set_default(&app, p.ws, p.admin, false).await;
        assert_eq!(served().await, (0, 0));
        set_default(&app, p.ws, p.admin, true).await;
        assert_eq!(
            served().await,
            (0, 0),
            "all on does not bring back an agent that was turned off"
        );
    }

    // A grant by hand brings it back, and "turn every agent off" ends that grant without touching it.
    let on = act(&st, p.ws, p.admin, agent, Act::Grant)
        .await
        .expect("grant");
    assert_eq!(
        (on.changed, on.grant.granted_by_member_id),
        (true, Some(p.admin.to_string()))
    );
    let granted_outside = act(&st, p.ws, p.admin, outside, Act::Grant)
        .await
        .expect("grant outside");
    assert!(granted_outside.grant.can_read_team_memory);
    assert_eq!(served().await.0, 1);
    set_default(&app, p.ws, p.admin, false).await;
    assert_eq!(served().await, (0, 0));
    // Old callers see the same end: it is step 4, not the default.
    assert_eq!(serve(&wp, p.ws, &run, p.ch, agent, false).await, (0, 0));
    let ended = shown(st.clone(), p.admin).await;
    assert_eq!(
        (
            ended.grant_state,
            ended.admin_granted,
            ended.granted_by_member_id
        ),
        ("not_granted", false, None)
    );
    // Granted again after it: only that one reads, and all on does not revive the one off the server.
    let on = act(&st, p.ws, p.admin, agent, Act::Grant)
        .await
        .expect("grant again");
    assert_eq!((on.changed, on.grant.can_read_team_memory), (true, true));
    assert_eq!(served().await.0, 1);
    set_default(&app, p.ws, p.admin, true).await;
    let listed = list_grants(
        State(st.clone()),
        Extension(person(p.ws, p.admin)),
        Some(Extension(FullPersonSession)),
        Path(p.ws.to_string()),
    )
    .await
    .expect("list")
    .0;
    let row = |id: Uuid| {
        listed
            .agents
            .iter()
            .find(|a| a.agent_id == id.to_string())
            .expect("listed")
    };
    assert!(row(agent).can_read_team_memory);
    assert_eq!(
        (row(outside).grant_state, row(outside).can_read_team_memory),
        ("not_granted", false)
    );
    let back = act(&st, p.ws, p.admin, outside, Act::Grant)
        .await
        .expect("grant outside again");
    assert!(back.changed && back.grant.can_read_team_memory);
}

// ---------------------------------------------------------------------------
// MG-A6
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_personal_profile_reads_by_default_for_its_owner_only() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let app = momo_app_pool_with_max(4).await;
    let wp = momo_worker_pool_with_max(2).await;
    let p = place(&su).await;
    set_default(&app, p.ws, p.admin, true).await;
    let seed = |name: &'static str, owner: Uuid| {
        let (su, p) = (&su, &p);
        async move {
            let mut conn = su.acquire().await.expect("conn");
            let agent = seed_agent(
                &mut conn,
                p.ws,
                owner,
                name,
                Shape {
                    mode: Some("shared_runner"),
                    ..PERSONAL
                },
            )
            .await;
            add_profile_row(&mut conn, p.ws, owner, agent).await;
            join(&mut conn, p.ws, p.ch, agent).await;
            let by_owner = seed_run(&mut conn, p.ws, agent, p.ch, owner).await;
            let by_other = seed_run(&mut conn, p.ws, agent, p.ch, p.admin).await;
            (agent, by_owner, by_other)
        }
    };
    let verdict = |agent: Uuid| {
        let (app, ws) = (app.clone(), p.ws);
        async move {
            with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    momo_agent::agent_memory_verdict_in_tx(conn, ws, agent, true).await
                })
            })
            .await
            .expect("verdict")
        }
    };

    let (agent, by_owner, by_other) = seed("Mine", p.owner).await;
    assert_eq!(
        serve(&wp, p.ws, &by_owner, p.ch, agent, true).await.0,
        1,
        "its owner calls it"
    );
    assert_eq!(
        serve(&wp, p.ws, &by_other, p.ch, agent, true).await,
        (0, 0),
        "someone else calls it"
    );
    assert_eq!(
        verdict(agent).await.reason,
        AgentMemoryVerdictReason::WorkspaceDefaultOwnerCalls
    );

    // Moved to the team: anyone's call reads, and the transition says the agent reads team memory.
    let (ws, owner, admin) = (p.ws, p.owner, p.admin);
    let outcome = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let proposal = momo_agent::propose_agent_promotion_in_tx(
                conn,
                ws,
                agent,
                owner,
                Some(momo_agent::PromotionDecisionRole::Owner),
                momo_agent::PromotionRetentionInput::default(),
            )
            .await?
            .expect("propose");
            momo_agent::decide_agent_promotion_in_tx(
                conn,
                ws,
                agent,
                proposal.proposal_id,
                admin,
                Some(momo_agent::PromotionDecisionRole::WorkspaceAdmin),
                momo_agent::PromotionDecisionKind::Approve,
                momo_agent::PromotionRetentionInput::default(),
            )
            .await?
            .expect("approve");
            Ok(momo_agent::transfer_agent_to_team_in_tx(
                conn,
                ws,
                agent,
                owner,
                momo_agent::TransferRetentionInput::default(),
                true,
            )
            .await?
            .expect("transfer"))
        })
    })
    .await
    .expect("promotion");
    assert!(outcome.team_memory_allowed, "the transition says it");
    assert_eq!(
        verdict(agent).await.reason,
        AgentMemoryVerdictReason::WorkspaceDefault
    );
    assert_eq!(
        serve(&wp, p.ws, &by_other, p.ch, agent, true).await.0,
        1,
        "a team agent, anyone calls"
    );

    // Granted by hand: as today, automatic serving does not ask who calls a personal agent on the server.
    let (agent, _, by_other) = seed("Granted", p.teammate).await;
    act(&state(&app, true), p.ws, p.admin, agent, Act::Grant)
        .await
        .expect("grant");
    for default_ok in [true, false] {
        assert_eq!(
            serve(&wp, p.ws, &by_other, p.ch, agent, default_ok).await.0,
            1
        );
    }
}

// ---------------------------------------------------------------------------
// MG-A14
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn no_database_function_but_the_verdict_reads_the_grant_table() {
    const READERS: &str = "SELECT p.oid::regprocedure::text FROM pg_proc p \
          JOIN pg_namespace n ON n.oid = p.pronamespace \
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') \
           AND pg_get_functiondef(p.oid) ~ '(^|[^[:alnum:]_])agent_team_memory_grant([^[:alnum:]_]|$)' \
           AND p.prokind = 'f' ORDER BY 1";
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let mut tx = su.begin().await.expect("tx");
    let expected = [
        "agent_team_memory_grant_guard()",
        "mem_agent_memory_verdict(uuid,uuid,uuid,boolean,boolean)",
    ];
    let found: Vec<String> = sqlx::query_scalar(READERS)
        .fetch_all(&mut *tx)
        .await
        .expect("scan");
    assert_eq!(
        found, expected,
        "ask mem_agent_memory_verdict instead of reading the grant row"
    );
    let views: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_views WHERE definition ~ 'agent_team_memory_grant'",
    )
    .fetch_one(&mut *tx)
    .await
    .expect("views");
    assert_eq!(views, 0);
    // The scan sees a new reader.
    exec(
        &mut tx,
        "CREATE FUNCTION public.sneaky_reader() RETURNS bigint LANGUAGE sql AS \
         $$ SELECT count(*) FROM public.agent_team_memory_grant $$",
    )
    .await;
    let found: Vec<String> = sqlx::query_scalar(READERS)
        .fetch_all(&mut *tx)
        .await
        .expect("scan");
    assert_eq!(found.len(), expected.len() + 1, "{found:?}");
    tx.rollback().await.expect("rollback");
}

/// Every agent's value on the administrator's screen, and the value the previews use, equal what a run
/// its owner asked for is served — with a drifted device and an ended grant among them.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_screen_says_what_serving_does() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let app = momo_app_pool_with_max(4).await;
    let wp = momo_worker_pool_with_max(2).await;
    let p = place(&su).await;
    let mut agents = Vec::new();
    {
        let mut conn = su.acquire().await.expect("conn");
        for (name, shape, connected, grant_it) in [
            (
                "listed",
                Shape {
                    base_url: COHOSTED_URL,
                    ..TEAM
                },
                false,
                false,
            ),
            ("plain", TEAM, false, false),
            ("plain granted", TEAM, false, true),
            (
                "outside",
                Shape {
                    mode: Some("hosted_dial_in"),
                    ..TEAM
                },
                true,
                false,
            ),
            (
                "outside granted",
                Shape {
                    mode: Some("hosted_dial_in"),
                    ..TEAM
                },
                true,
                true,
            ),
            (
                "outside drifted",
                Shape {
                    mode: Some("hosted_dial_in"),
                    ..TEAM
                },
                true,
                true,
            ),
            (
                "device granted",
                Shape {
                    mode: Some("hosted_dial_in"),
                    device: true,
                    ..PERSONAL
                },
                true,
                true,
            ),
        ] {
            let agent = seed_agent(&mut conn, p.ws, p.owner, name, shape).await;
            join(&mut conn, p.ws, p.ch, agent).await;
            if connected {
                connect(&mut conn, p.ws, agent, p.owner, p.ch).await;
            }
            if grant_it {
                write_grant(&mut conn, p.ws, agent, p.admin).await;
            }
            if name == "outside drifted" {
                exec(
                    &mut conn,
                    &format!(
                        "UPDATE agent SET model = 'another-model' WHERE member_id = '{agent}'"
                    ),
                )
                .await;
            }
            let run = seed_run(&mut conn, p.ws, agent, p.ch, p.owner).await;
            agents.push((name, agent, run));
        }
    }
    let mut readers = Vec::new();
    for step in ["no default", "default on", "switch closed", "all off"] {
        match step {
            "default on" => set_default(&app, p.ws, p.admin, true).await,
            "all off" => set_default(&app, p.ws, p.admin, false).await,
            _ => {}
        }
        let switch = step != "switch closed";
        let screen = list_grants(
            State(state(&app, switch)),
            Extension(person(p.ws, p.admin)),
            Some(Extension(FullPersonSession)),
            Path(p.ws.to_string()),
        )
        .await
        .expect("list")
        .0;
        let mut now = Vec::new();
        for (name, agent, run) in &agents {
            let (ws, id) = (p.ws, *agent);
            let preview = with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    momo_agent::can_agent_read_team_memory_in_tx(conn, ws, id, switch).await
                })
            })
            .await
            .expect("preview");
            let shown = screen
                .agents
                .iter()
                .find(|a| a.agent_id == id.to_string())
                .expect("on the screen")
                .can_read_team_memory;
            let served = serve(&wp, ws, run, p.ch, id, switch).await.0 > 0;
            assert_eq!((shown, preview), (served, served), "{step}: {name}");
            if served {
                now.push(*name);
            }
        }
        readers.push((step, now));
    }
    assert_eq!(
        readers,
        [
            (
                "no default",
                vec!["plain granted", "outside granted", "device granted"]
            ),
            (
                "default on",
                vec![
                    "listed",
                    "plain granted",
                    "outside granted",
                    "device granted"
                ]
            ),
            (
                "switch closed",
                vec!["plain granted", "outside granted", "device granted"]
            ),
            ("all off", vec![]),
        ]
    );
}

// ---------------------------------------------------------------------------
// MG9 — the row, the grant table's new shape, and who may touch them
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_default_row_is_guarded() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let mut tx = su.begin().await.expect("tx");
    let c = &mut *tx;
    let (ws, other) = (seed_ws(c).await, seed_ws(c).await);
    // Making a workspace (and the migration) makes no row.
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_agent_memory_default WHERE workspace_id IN ($1, $2)",
    )
    .bind(ws)
    .bind(other)
    .fetch_one(&mut *c)
    .await
    .expect("rows");
    assert_eq!(rows, 0);
    let migration = std::fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../server/Migrations/324_mem_workspace_agent_default.sql"),
    )
    .expect("migration");
    assert!(!migration.contains("INSERT INTO public.workspace_agent_memory_default"));

    let admin = seed_member(c, ws, "human", "admin", "Admin").await;
    let member = seed_member(c, ws, "human", "member", "Member").await;
    let stranger = seed_member(c, other, "human", "owner", "Elsewhere").await;
    let agent = seed_agent(c, ws, member, "Agent", TEAM).await;
    let insert = |who: &str, on: &str, place: &str, more: &str| {
        let who = if who.is_empty() {
            "NULL".to_string()
        } else {
            format!("'{who}'")
        };
        let (columns, values) = more.split_once('=').unwrap_or(("", ""));
        let (columns, values) = if columns.is_empty() {
            (String::new(), String::new())
        } else {
            (format!(", {columns}"), format!(", {values}"))
        };
        format!(
            "INSERT INTO workspace_agent_memory_default (workspace_id, default_on, set_by_member_id, set_place{columns}) \
             VALUES ('{ws}', {on}, {who}, '{place}'{values})"
        )
    };
    let (admin_s, member_s, stranger_s, agent_s) = (
        admin.to_string(),
        member.to_string(),
        stranger.to_string(),
        agent.to_string(),
    );
    for (sql, fragment) in [
        (
            insert(&member_s, "true", "settings", ""),
            "active human workspace admin",
        ),
        (
            insert(&agent_s, "true", "settings", ""),
            "active human workspace admin",
        ),
        (
            insert(&stranger_s, "true", "settings", ""),
            "active human workspace admin",
        ),
        (
            insert(&admin_s, "true", "settings", "seq=2"),
            "starts at seq 1",
        ),
        (insert("", "true", "settings", ""), "initial_ck"),
        (insert(&admin_s, "true", "creation", ""), "initial_ck"),
        (insert(&admin_s, "true", "somewhere", ""), "place_ck"),
        (
            insert(
                &admin_s,
                "true",
                "settings",
                "last_all_off_at=clock_timestamp()",
            ),
            "setting the default to off",
        ),
        (
            insert("", "false", "creation", "last_all_off_at=clock_timestamp()"),
            "setting the default to off",
        ),
    ] {
        guard_refuses(c, &sql, fragment).await;
    }
    // Nobody set the initial value; every later one names an administrator.
    exec(c, &insert("", "true", "creation", "")).await;
    let update = |set: &str| {
        format!("UPDATE workspace_agent_memory_default SET {set} WHERE workspace_id = '{ws}'")
    };
    let by = format!("set_by_member_id = '{admin}', set_place = 'settings'");
    for (sql, fragment) in [
        (update(&format!("default_on = false, {by}")), "exactly one"),
        (update(&format!("default_on = false, seq = seq + 2, {by}")), "exactly one"),
        (update("default_on = false, seq = seq + 1"), "may have no setter"),
        (update(&format!("default_on = false, seq = seq + 1, last_all_off_at = clock_timestamp() + interval '1 hour', {by}")), "only moves forward"),
        (update(&format!("seq = seq + 1, last_all_off_at = clock_timestamp(), {by}")), "setting the default to off"),
        (update(&format!("seq = seq + 1, workspace_id = '{other}', {by}")), "immutable"),
    ] {
        guard_refuses(c, &sql, fragment).await;
    }
    exec(
        c,
        &update(&format!(
            "default_on = false, seq = seq + 1, last_all_off_at = clock_timestamp(), {by}"
        )),
    )
    .await;
    for moved in ["NULL", "last_all_off_at - interval '1 second'"] {
        guard_refuses(
            c,
            &update(&format!("seq = seq + 1, last_all_off_at = {moved}, {by}")),
            "only moves forward",
        )
        .await;
    }

    // The grant table: off without a grant, and who may leave the person out.
    let off = |who: &str, reason: &str| {
        let who = if who.is_empty() {
            "NULL".to_string()
        } else {
            format!("'{who}'")
        };
        format!(
            "INSERT INTO agent_team_memory_grant (workspace_id, agent_member_id, revoked_by_member_id, revoked_at, revoked_reason) \
             VALUES ('{ws}', '{agent}', {who}, clock_timestamp(), {reason})"
        )
    };
    for (sql, fragment) in [
        (off("", "NULL"), "revoker must be an active human workspace admin"),
        (off("", "'person'"), "revoker must be an active human workspace admin"),
        (off("", "'returned'"), "revoker must be an active human workspace admin"),
        (off(&member_s, "'person'"), "revoker must be an active human workspace admin"),
        (off(&member_s, "'inherited'"), "revoker must be an active human workspace admin"),
        (off(&admin_s, "'bored'"), "revoked_reason_ck"),
        (format!(
            "INSERT INTO agent_team_memory_grant (workspace_id, agent_member_id, granted_by_member_id, granted_at, revoked_by_member_id, revoked_at) \
             VALUES ('{ws}', '{agent}', '{admin}', now(), '{admin}', now())"), "granted and already revoked"),
    ] {
        guard_refuses(c, &sql, fragment).await;
    }
    for reason in ["'inherited'", "'not_admin_added'"] {
        exec(c, "SAVEPOINT keep").await;
        exec(c, &off("", reason)).await;
        exec(c, "ROLLBACK TO SAVEPOINT keep").await;
    }
    // A server that does not know the column still turns off and grants again.
    exec(c, &off(&admin_s, "NULL")).await;
    let reason = "SELECT revoked_reason FROM agent_team_memory_grant WHERE agent_member_id = $1";
    let stored: Option<String> = sqlx::query_scalar(reason)
        .bind(agent)
        .fetch_one(&mut *c)
        .await
        .expect("reason");
    assert_eq!(stored.as_deref(), Some("person"));
    exec(c, &format!(
        "UPDATE agent_team_memory_grant SET granted_by_member_id = '{admin}', granted_at = clock_timestamp(), \
                revoked_by_member_id = NULL, revoked_at = NULL WHERE agent_member_id = '{agent}'"
    ))
    .await;
    let stored: Option<String> = sqlx::query_scalar(reason)
        .bind(agent)
        .fetch_one(&mut *c)
        .await
        .expect("reason");
    assert_eq!(stored, None);

    // "Turn every agent off" ends a grant of the same instant; one a microsecond later counts (MG2).
    let reads = "SELECT allowed FROM public.mem_agent_memory_verdict($1, $2, NULL, true, true)";
    for (granted, counts) in [
        ("d.last_all_off_at", false),
        ("d.last_all_off_at + interval '1 microsecond'", true),
    ] {
        exec(c, &format!(
            "ALTER TABLE agent_team_memory_grant DISABLE TRIGGER USER; \
             UPDATE agent_team_memory_grant g SET granted_at = {granted} \
               FROM workspace_agent_memory_default d WHERE d.workspace_id = g.workspace_id AND g.agent_member_id = '{agent}'; \
             ALTER TABLE agent_team_memory_grant ENABLE TRIGGER USER;"
        ))
        .await;
        let allowed: bool = sqlx::query_scalar(reads)
            .bind(ws)
            .bind(agent)
            .fetch_one(&mut *c)
            .await
            .expect("verdict");
        assert_eq!(allowed, counts, "granted at {granted}");
    }

    // Another workspace's context sees and writes nothing.
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(other.to_string())
        .execute(&mut *c)
        .await
        .expect("guc");
    exec(c, "SET LOCAL ROLE momo_app").await;
    let seen: i64 = sqlx::query_scalar("SELECT count(*) FROM workspace_agent_memory_default")
        .fetch_one(&mut *c)
        .await
        .expect("rls");
    assert_eq!(seen, 0);
    guard_refuses(
        c,
        &format!("DELETE FROM workspace_agent_memory_default WHERE workspace_id = '{ws}'"),
        "permission denied",
    )
    .await;
    exec(c, "RESET ROLE").await;
    let (rls, forced): (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'workspace_agent_memory_default'::regclass",
    )
    .fetch_one(&mut *c)
    .await
    .expect("rls flags");
    assert!(rls && forced);
    let held: Vec<String> = sqlx::query_scalar(
        "SELECT g.grantee::text || ' ' || string_agg(g.privilege_type::text, ',' ORDER BY g.privilege_type) \
           FROM information_schema.role_table_grants g \
          WHERE g.table_name = 'workspace_agent_memory_default' \
            AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = g.grantee) \
          GROUP BY g.grantee ORDER BY 1",
    )
    .fetch_all(&mut *c)
    .await
    .expect("privileges");
    assert_eq!(
        held,
        ["mem_definer SELECT", "momo_app INSERT,SELECT,UPDATE"]
    );
    tx.rollback().await.expect("rollback");
}

/// MG-A7. Real memory-role reads, including a run whose answer is outside
/// the source channel. Count returned content, ignoring empty gate rows.
async fn served_content(wp: &PgPool, ws: Uuid, run: &Run) -> (i64, i64, i64) {
    let mut tx = wp.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    exec(&mut tx, "SET LOCAL ROLE momo_memory").await;
    let counts = sqlx::query_as(
        "SELECT (SELECT count(digest_id) FROM mem_serve_candidates($1,NULL,20,3000,true)),
                (SELECT count(item_id) FROM mem_serve_items($1,20,3000,true)),
                (SELECT count(topic_id) FROM mem_serve_topics($1,10,false,true))",
    )
    .bind(run.id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    counts
}

#[tokio::test]
#[ignore = "isolated PG18 (#8120)"]
async fn confidential_channel_closes_default_in_source_and_dm_until_cleared() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(3).await;
    let wp = momo_worker_pool_with_max(2).await;
    let p = place(&su).await;
    let (ws, ch) = (p.ws, p.ch);
    let mut c = su.acquire().await.unwrap();
    let agent = seed_agent(
        &mut c,
        ws,
        p.owner,
        "Hermes",
        Shape {
            base_url: COHOSTED_URL,
            ..TEAM
        },
    )
    .await;
    join(&mut c, ws, ch, agent).await;
    let dm = seed_channel(&mut c, ws, &[p.owner, agent]).await;
    exec(&mut c, &format!(
        "UPDATE channel SET kind='dm', dm_key='{agent}:{owner}', name=NULL WHERE id='{dm}';
         WITH topic AS (
           INSERT INTO mem_topic(workspace_id,channel_id,label,label_key,created_by_item_id)
             SELECT workspace_id,channel_id,'일정','schedule',id FROM mem_item WHERE channel_id='{ch}'
             RETURNING id,created_by_item_id)
         UPDATE mem_item i SET topic_id=t.id, body='기억 확인 ' || i.body FROM topic t WHERE i.id=t.created_by_item_id;",
        owner=p.owner,
    )).await;
    let source = seed_run(&mut c, ws, agent, ch, p.owner).await;
    let direct = seed_run(&mut c, ws, agent, dm, p.owner).await;
    set_default(&app, ws, p.admin, true).await;
    let server = state(&app, true);
    for (confidential, granted, reason) in [
        (false, false, "workspace_default"),
        (true, false, "confidential_channel"),
        (false, false, "workspace_default"),
        (true, true, "direct_grant"),
    ] {
        sqlx::query("INSERT INTO channel_file_policy
            (workspace_id,channel_id,is_confidential,export_scope,content_read_ceiling,organize_mode)
            VALUES ($1,$2,$3,'channel_only','none','off')
            ON CONFLICT (workspace_id,channel_id) DO UPDATE SET is_confidential=$3")
            .bind(ws).bind(ch).bind(confidential).execute(&mut *c).await.unwrap();
        if granted {
            assert!(
                act(&server, ws, p.admin, agent, Act::Grant)
                    .await
                    .unwrap()
                    .changed
            );
        }
        let reads = !confidential || granted;
        let expected = if reads { (1, 1, 1) } else { (0, 0, 0) };
        let both = (
            served_content(&wp, ws, &source).await,
            served_content(&wp, ws, &direct).await,
        );
        assert_eq!(
            both,
            (expected, expected),
            "{reason}: (digest,item,topic) in source and DM"
        );
        assert_eq!(
            serve(&wp, ws, &source, ch, agent, true).await.1 > 0,
            reads,
            "tools"
        );
        let screen = list_grants(
            State(server.clone()),
            Extension(person(ws, p.admin)),
            Some(Extension(FullPersonSession)),
            Path(ws.to_string()),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(screen.agent_default.default_on, Some(true));
        assert_eq!(
            screen.agent_default.eligible_count,
            i64::from(!confidential)
        );
        let row = &screen.agents[0];
        assert_eq!(row.reason, reason);
        assert_eq!(row.default_eligible, !confidential);
        assert_eq!(row.can_read_team_memory, reads);
        let preview = with_tenant_tx(&app, ws, move |conn| {
            Box::pin(async move {
                momo_agent::can_agent_read_team_memory_in_tx(conn, ws, agent, true).await
            })
        })
        .await
        .unwrap();
        assert_eq!(preview, reads);
        let notice = momo_server::routes::memory::get_notice(
            State(server.clone()),
            Extension(person(ws, p.owner)),
            Path(ws.to_string()),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(notice.agent_default_on, Some(!confidential));
    }
}

#[tokio::test]
#[ignore = "isolated PG18 (#8120)"]
async fn dedicated_cometto_precedes_even_stored_grants_and_rejects_new_ones() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let app = momo_app_pool_with_max(3).await;
    let p = place(&su).await;
    let ws = p.ws;
    let mut c = su.acquire().await.unwrap();
    let agent = Uuid::new_v4();
    let mut tx = su.begin().await.unwrap();
    exec(&mut tx,&format!(
        "UPDATE cometto_operation SET enabled=true;
         SET LOCAL app.workspace_id='{ws}';
         SET LOCAL app.requester_member_id='{admin}';
         SET LOCAL ROLE momo_app;
         SELECT momo_cometto_private.register('{ws}','{agent}',gen_random_uuid(),
           digest('fixture','sha256'),1,'전용 도우미','specialist','역할','helper','소개','#123456');",
        admin=p.admin)).await;
    exec(
        &mut tx,
        "RESET ROLE; UPDATE cometto_operation SET enabled=false",
    )
    .await;
    tx.commit().await.unwrap();
    set_default(&app, ws, p.admin, true).await;
    let server = state(&app, true);
    assert_eq!(
        act(&server, ws, p.admin, agent, Act::Grant).await.err(),
        Some(StatusCode::CONFLICT)
    );
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM agent_team_memory_grant WHERE agent_member_id=$1")
            .bind(agent)
            .fetch_one(&mut *c)
            .await
            .unwrap();
    assert_eq!(count, 0);
    // Model a grant left by a pre-352 server, independently of the HTTP refusal.
    let mut tx = su.begin().await.unwrap();
    exec(
        &mut tx,
        "ALTER TABLE agent_team_memory_grant DISABLE TRIGGER cometto_memory_grant",
    )
    .await;
    write_grant(&mut tx, ws, agent, p.admin).await;
    exec(
        &mut tx,
        "ALTER TABLE agent_team_memory_grant ENABLE TRIGGER cometto_memory_grant",
    )
    .await;
    tx.commit().await.unwrap();
    join(&mut c, ws, p.ch, agent).await;
    let run = seed_run(&mut c, ws, agent, p.ch, p.owner).await;
    let wp = momo_worker_pool_with_max(2).await;
    assert_eq!(serve(&wp, ws, &run, p.ch, agent, true).await, (0, 0));
    // The team-default model lookup requires the human context bound by auth middleware.
    let screen = momo_db::tenant::REQUEST_HUMAN_MEMBER
        .scope(
            p.admin,
            list_grants(
                State(server),
                Extension(person(ws, p.admin)),
                Some(Extension(FullPersonSession)),
                Path(ws.to_string()),
            ),
        )
        .await
        .unwrap()
        .0;
    assert_eq!(screen.agent_default.eligible_count, 0);
    let row = &screen.agents[0];
    assert_eq!(row.reason, "dedicated_cometto");
    assert_eq!(row.grant_state, "not_granted");
    assert!(!row.can_read_team_memory && !row.default_eligible && !row.admin_granted);
}
