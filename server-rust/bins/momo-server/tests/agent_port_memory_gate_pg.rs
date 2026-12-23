//! #7382 — Agent Port memory entry gate ① (`public.mem_agent_port_gate`) isolated PG conformance.
//!
//! Grounded in:
//! * ADR-0196 증보 2026-12-02 불변식 1 · 3 · 4 (Accepted)
//! * ADR-0229 D2 · D3 (R55 · R56 · R57)
//! * ADR-0162 증보 13 PX5 ② (teammate-call closed tool list & audit row)
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test agent_port_memory_gate_pg -- --ignored --test-threads=1 --nocapture
//! ```

use momo_agent::teammate_call::{
    GUARD_TOOL, TEAMMATE_JOB_REFUSED_ACTION, TEAMMATE_JOB_REFUSED_SCHEMA, TEAMMATE_JOB_TOOLS,
};
use momo_agent::{
    call_mem_agent_port_gate_in_tx, AgentPortMemoryGateCode, AgentPortMemoryGateVerdict,
    MemoryOperatorSwitches, MEM_AGENT_PORT_GATE_SIGNATURE,
};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::sqlx::Row;
use momo_db::PgPool;
use momo_mcp::{encode_lease_handle, LeaseHandle};
use momo_server::routes::agent_port_memory_gate::evaluate_agent_port_memory_gate_in_tx;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_password, momo_app_pool_with_max,
    superuser_pool_with_max, test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

const AUDIENCE: &str = "/v1/mcp/agent-port";
const ENVELOPE_SECRET: &str = "test-agent-port-memory-gate-envelope-secret-7382";
const FULL_SCOPES: &[&str] = &[
    "agent:port:connect",
    "agent:inbox:read",
    "messages:read",
    "messages:write",
    "agent:jobs:read",
    "agent:runs:callback",
];
const BOTH_ON: MemoryOperatorSwitches = MemoryOperatorSwitches {
    read_tools_enabled: true,
    off_server_delivery_enabled: true,
    agent_default_enabled: true,
};

fn sqlstate(err: &sqlx::Error) -> String {
    err.as_database_error()
        .and_then(|d| d.code())
        .map(|c| c.into_owned())
        .unwrap_or_else(|| format!("{err}"))
}

async fn role_pool(role: &str) -> PgPool {
    let options: PgConnectOptions = database_url().parse().expect("database url");
    PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options.username(role).password(&if role == "momo_app" {
            momo_app_password()
        } else {
            format!("{role}_dev_pw")
        }))
        .await
        .unwrap_or_else(|e| panic!("connect as {role}: {e}"))
}

struct HostedAgent {
    agent: Uuid,
    connection: Uuid,
    token: Uuid,
}

struct LeasedRun {
    run_id: Uuid,
    job_id: i64,
    lease_id: Uuid,
    channel_id: Uuid,
    sealed_handle: String,
}

struct World {
    ws: Uuid,
    ws_other: Uuid,
    admin: Uuid,
    owner: Uuid,
    teammate: Uuid,
    channel: Uuid,
    team_agent: HostedAgent,
    other_agent: HostedAgent,
    personal_agent: HostedAgent,
}

async fn seed_workspace(su: &PgPool) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("apmg-{}", ws.simple()))
        .execute(su)
        .await
        .expect("workspace");
    ws
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(name)
    .bind(format!("h-{}", &id.simple().to_string()[..10]))
    .execute(su)
    .await
    .expect("human member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("workspace_membership");
    id
}

async fn seed_channel(su: &PgPool, ws: Uuid, creator: Uuid, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, 'public', $3, '', $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(format!("{name}-{}", &id.simple().to_string()[..8]))
    .bind(creator)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    id
}

async fn join_channel(su: &PgPool, ws: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member'::membership_role) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL",
    )
    .bind(ws)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("membership");
}

#[derive(Clone, Copy)]
enum AgentClassificationSeed {
    TeamClassified { owner: Uuid },
    PersonalMarked { owner: Uuid },
    PersonalUnmarked { owner: Uuid },
    PendingWithOwner { owner: Uuid },
    PendingNoOwner,
}

async fn seed_hosted_agent_with_classification(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    creator: Uuid,
    kind: AgentClassificationSeed,
    name: &str,
) -> HostedAgent {
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $4)",
    )
    .bind(agent)
    .bind(ws)
    .bind(name)
    .bind(format!("a-{}", &agent.simple().to_string()[..10]))
    .execute(su)
    .await
    .expect("agent member");

    let conn_actor = match kind {
        AgentClassificationSeed::TeamClassified { owner } => {
            sqlx::query(
                "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, \
                                    classification, classification_status, classification_source, \
                                    classified_at) \
                 VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', $3, \
                         '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb, \
                         'team', 'classified', 'team_registration', now())",
            )
            .bind(agent)
            .bind(ws)
            .bind(owner)
            .execute(su)
            .await
            .expect("team external agent");
            creator
        }
        AgentClassificationSeed::PersonalMarked { owner } => {
            sqlx::query(
                "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, \
                                    classification, classification_status, classification_source, \
                                    classified_at, personal_external_owner_id) \
                 VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', $3, \
                         '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb, \
                         'personal', 'classified', 'self_registration', now(), $3)",
            )
            .bind(agent)
            .bind(ws)
            .bind(owner)
            .execute(su)
            .await
            .expect("personal external agent");
            owner
        }
        AgentClassificationSeed::PersonalUnmarked { owner } => {
            sqlx::query(
                "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, \
                                    classification, classification_status, classification_source, \
                                    classified_at) \
                 VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', $3, \
                         '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb, \
                         'personal', 'classified', 'self_registration', now())",
            )
            .bind(agent)
            .bind(ws)
            .bind(owner)
            .execute(su)
            .await
            .expect("unmarked personal external agent");
            owner
        }
        AgentClassificationSeed::PendingWithOwner { owner } => {
            sqlx::query(
                "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config) \
                 VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', $3, \
                         '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
            )
            .bind(agent)
            .bind(ws)
            .bind(owner)
            .execute(su)
            .await
            .expect("pending agent with owner");
            owner
        }
        AgentClassificationSeed::PendingNoOwner => {
            sqlx::query(
                "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config) \
                 VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', NULL, \
                         '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
            )
            .bind(agent)
            .bind(ws)
            .execute(su)
            .await
            .expect("pending agent without owner");
            creator
        }
    };

    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("agent ws membership");
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1, $2, $3, false)",
    )
    .bind(agent)
    .bind(ws)
    .bind(creator)
    .execute(su)
    .await
    .expect("agent_profile");
    join_channel(su, ws, channel, agent).await;

    let connection = Uuid::new_v4();
    let scopes: Vec<String> = FULL_SCOPES.iter().map(|s| (*s).to_string()).collect();
    sqlx::query(
        "INSERT INTO hosted_agent_connection ( \
           id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, \
           detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by \
         ) VALUES ($1, $2, $3, 'detected', now(), now(), $4, $4, now(), $5, $6, $4)",
    )
    .bind(connection)
    .bind(ws)
    .bind(agent)
    .bind(conn_actor)
    .bind(vec![channel])
    .bind(&scopes)
    .execute(su)
    .await
    .expect("hosted_agent_connection");

    let raw_secret = format!("momo_agent_v1.{}.{}", ws.simple(), Uuid::new_v4().simple());
    let token: Uuid = sqlx::query_scalar(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                            credential_class, hosted_connection_id, audience, created_by) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), $4, 'hosted gate test', \
                 'hosted_active', $5, $6, $7) RETURNING id",
    )
    .bind(ws)
    .bind(agent)
    .bind(&raw_secret)
    .bind(&scopes)
    .bind(connection)
    .bind(AUDIENCE)
    .bind(conn_actor)
    .fetch_one(su)
    .await
    .expect("token");

    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'active', active_token_id = $3, proved_at = now(), proved_by = $4 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(connection)
    .bind(token)
    .bind(agent)
    .execute(su)
    .await
    .expect("activate hosted_agent_connection");

    HostedAgent {
        agent,
        connection,
        token,
    }
}

async fn seed_hosted_agent(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    creator: Uuid,
    personal_owner: Option<Uuid>,
    name: &str,
) -> HostedAgent {
    let kind = match personal_owner {
        Some(owner) => AgentClassificationSeed::PersonalMarked { owner },
        None => AgentClassificationSeed::TeamClassified { owner: creator },
    };
    seed_hosted_agent_with_classification(su, ws, channel, creator, kind, name).await
}

async fn grant_team_memory(su: &PgPool, ws: Uuid, agent: Uuid, admin: Uuid) {
    sqlx::query(
        "INSERT INTO agent_team_memory_grant \
           (workspace_id, agent_member_id, granted_by_member_id, granted_at, owner_opted_out) \
         VALUES ($1, $2, $3, clock_timestamp(), false) \
         ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
           SET granted_by_member_id = EXCLUDED.granted_by_member_id, \
               granted_at = EXCLUDED.granted_at, \
               revoked_by_member_id = NULL, \
               revoked_at = NULL, \
               owner_opted_out = false, \
               owner_opted_out_by = NULL, \
               owner_opted_out_at = NULL, \
               updated_at = now()",
    )
    .bind(ws)
    .bind(agent)
    .bind(admin)
    .execute(su)
    .await
    .expect("grant team memory");
}

async fn seed_message(su: &PgPool, ws: Uuid, channel: Uuid, author: Uuid, body: &str) -> Uuid {
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 \
          WHERE workspace_id = $1 AND channel_id = $2 RETURNING last_seq",
    )
    .bind(ws)
    .bind(channel)
    .fetch_one(su)
    .await
    .expect("bump seq");
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
         author_member_id, body, type) \
         VALUES ($1, $2, $3, $4, 0, 0, $5, $6, 'text'::message_type)",
    )
    .bind(id)
    .bind(ws)
    .bind(channel)
    .bind(seq)
    .bind(author)
    .bind(body)
    .execute(su)
    .await
    .expect("message");
    id
}

#[allow(clippy::too_many_arguments)]
async fn seed_leased_run(
    su: &PgPool,
    ws: Uuid,
    hosted: &HostedAgent,
    channel: Uuid,
    trigger_message_id: Option<Uuid>,
    author_member_id: Option<Uuid>,
    invoker_relation: Option<&str>,
    parent_run_id: Option<Uuid>,
    depth: i32,
    run_status: &str,
) -> LeasedRun {
    let run_id = Uuid::new_v4();
    let finished_at_sql = if matches!(
        run_status,
        "succeeded" | "failed" | "cancelled" | "timed_out"
    ) {
        "now()"
    } else {
        "NULL"
    };
    let sql = format!(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id, \
                                parent_run_id, status, depth, finished_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7::run_status, $8, {finished_at_sql})"
    );
    sqlx::query(&sql)
        .bind(run_id)
        .bind(ws)
        .bind(hosted.agent)
        .bind(channel)
        .bind(trigger_message_id)
        .bind(parent_run_id)
        .bind(run_status)
        .bind(depth)
        .execute(su)
        .await
        .expect("agent_run");

    let mut payload = json!({
        "run_id": run_id.to_string(),
        "agent_member_id": hosted.agent.to_string(),
        "channel_id": channel.to_string(),
    });
    if let Some(author) = author_member_id {
        payload["author_member_id"] = Value::String(author.to_string());
    }
    if let Some(rel) = invoker_relation {
        payload["invoker_relation"] = Value::String(rel.to_string());
    }

    let lease_id = Uuid::new_v4();
    let job_id: i64 = sqlx::query_scalar(
        "INSERT INTO outbox (workspace_id, kind, status, method, payload, partition_key, \
                             lease_owner, lease_acquired_at, lease_expires_at) \
         VALUES ($1, 'agent_job'::outbox_kind, 'pending'::outbox_status, 'gateway', $2, $3, \
                 $4, now(), now() + interval '30 minutes') RETURNING id",
    )
    .bind(ws)
    .bind(payload)
    .bind(hosted.agent)
    .bind(lease_id)
    .fetch_one(su)
    .await
    .expect("outbox job");

    let sealed_handle = encode_lease_handle(
        LeaseHandle {
            workspace_id: ws,
            agent_member_id: hosted.agent,
            connection_id: hosted.connection,
            channel_id: channel,
            run_id,
            job_id,
            lease_id,
        },
        ENVELOPE_SECRET,
    )
    .expect("encode handle");

    LeasedRun {
        run_id,
        job_id,
        lease_id,
        channel_id: channel,
        sealed_handle,
    }
}

async fn seed_world(su: &PgPool) -> World {
    let ws = seed_workspace(su).await;
    let ws_other = seed_workspace(su).await;
    let admin = seed_human(su, ws, "admin", "Admin").await;
    let owner = seed_human(su, ws, "member", "Owner").await;
    let teammate = seed_human(su, ws, "member", "Teammate").await;
    let channel = seed_channel(su, ws, admin, "general").await;
    for m in [admin, owner, teammate] {
        join_channel(su, ws, channel, m).await;
    }

    let team_agent = seed_hosted_agent(su, ws, channel, admin, None, "TeamExt").await;
    let other_agent = seed_hosted_agent(su, ws, channel, admin, None, "OtherExt").await;
    let personal_agent =
        seed_hosted_agent(su, ws, channel, owner, Some(owner), "PersonalExt").await;

    grant_team_memory(su, ws, team_agent.agent, admin).await;
    grant_team_memory(su, ws, other_agent.agent, admin).await;
    grant_team_memory(su, ws, personal_agent.agent, admin).await;

    // Enable personal external teammate call on the channel for PX5 tests.
    sqlx::query(
        "INSERT INTO hosted_channel_call_policy \
           (workspace_id, agent_member_id, channel_id, value, set_by_member_id) \
         VALUES ($1, $2, $3, 'teammates', $4)",
    )
    .bind(ws)
    .bind(personal_agent.agent)
    .bind(channel)
    .bind(owner)
    .execute(su)
    .await
    .expect("teammate call policy");

    World {
        ws,
        ws_other,
        admin,
        owner,
        teammate,
        channel,
        team_agent,
        other_agent,
        personal_agent,
    }
}

fn assert_verdict_shape_has_zero_memory_fields(verdict: AgentPortMemoryGateVerdict) {
    let json_val = verdict.to_json();
    let obj = json_val.as_object().expect("object");
    let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, vec!["allowed", "code"]);
}

async fn eval_gate(
    app: &PgPool,
    ws: Uuid,
    hosted: &HostedAgent,
    raw_handle: Option<&str>,
    tool_name: &str,
    switches: MemoryOperatorSwitches,
) -> AgentPortMemoryGateVerdict {
    let raw_owned = raw_handle.map(str::to_string);
    let tool = tool_name.to_string();
    let agent = hosted.agent;
    let token = hosted.token;
    let verdict = momo_db::with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            evaluate_agent_port_memory_gate_in_tx(
                conn,
                ws,
                agent,
                token,
                raw_owned.as_deref(),
                ENVELOPE_SECRET,
                &tool,
                switches,
            )
            .await
        })
    })
    .await
    .expect("evaluate gate");
    assert_verdict_shape_has_zero_memory_fields(verdict);
    verdict
}

async fn eval_sql_gate(
    app: &PgPool,
    ws: Uuid,
    job_id: Option<i64>,
    lease_owner: Option<Uuid>,
    token_id: Uuid,
    switches: MemoryOperatorSwitches,
) -> AgentPortMemoryGateVerdict {
    let verdict = momo_db::with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            call_mem_agent_port_gate_in_tx(conn, job_id, lease_owner, token_id, switches).await
        })
    })
    .await
    .expect("call_mem_agent_port_gate_in_tx");
    assert_verdict_shape_has_zero_memory_fields(verdict);
    verdict
}

// ---------------------------------------------------------------------------
// Acceptance 1: role isolation & unchanged role membership
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ac1_api_role_isolation_and_membership_unchanged() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let app = momo_app_pool_with_max(4).await;
    let worker = role_pool("momo_worker").await;
    let w = seed_world(&su).await;

    // 1) Exact role memberships for mem_definer and momo_memory remain unchanged.
    let mem_definer_members: Vec<String> = sqlx::query_scalar(
        "SELECT r.rolname::text FROM pg_roles r \
          WHERE NOT r.rolsuper AND r.rolname <> 'mem_definer' \
            AND pg_has_role(r.oid, 'mem_definer', 'MEMBER') ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("mem_definer members");
    assert!(
        mem_definer_members.is_empty(),
        "no non-superuser role may be a member of mem_definer: {mem_definer_members:?}"
    );

    let momo_memory_members: Vec<String> = sqlx::query_scalar(
        "SELECT r.rolname::text FROM pg_roles r \
          WHERE NOT r.rolsuper AND r.rolname <> 'momo_memory' \
            AND pg_has_role(r.oid, 'momo_memory', 'MEMBER') ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("momo_memory members");
    assert_eq!(
        momo_memory_members,
        vec!["momo_worker".to_string()],
        "momo_worker alone may hold momo_memory (momo_app must NOT)"
    );
    let worker_inherits: bool =
        sqlx::query_scalar("SELECT pg_has_role('momo_worker', 'momo_memory', 'USAGE')")
            .fetch_one(&su)
            .await
            .expect("inherit check");
    assert!(
        !worker_inherits,
        "momo_worker must keep INHERIT FALSE on momo_memory"
    );

    // 2) EXECUTE privilege on mem_agent_port_gate: momo_app ONLY (not PUBLIC, not worker/relay/notifier/admin/momo_memory).
    let sig = format!("public.{MEM_AGENT_PORT_GATE_SIGNATURE}");
    for (role, expect_exec) in [
        ("momo_app", true),
        ("public", false),
        ("momo_relay", false),
        ("momo_worker", false),
        ("momo_notifier", false),
        ("momo_platform_admin", false),
        ("momo_memory", false),
    ] {
        if role != "public" {
            let exists: bool =
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                    .bind(role)
                    .fetch_one(&su)
                    .await
                    .expect("pg_roles");
            if !exists {
                continue;
            }
        }
        let can: bool =
            sqlx::query_scalar("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')")
                .bind(role)
                .bind(&sig)
                .fetch_one(&su)
                .await
                .expect("has_function_privilege");
        assert_eq!(can, expect_exec, "{role} EXECUTE {sig}");
    }

    // Live SQL execution as momo_worker fails with 42501.
    let mut wtx = worker.begin().await.expect("worker tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(w.ws.to_string())
        .execute(&mut *wtx)
        .await
        .expect("guc");
    let err =
        sqlx::query("SELECT * FROM public.mem_agent_port_gate(NULL, NULL, NULL, false, false)")
            .fetch_all(&mut *wtx)
            .await
            .expect_err("momo_worker must not execute mem_agent_port_gate");
    assert_eq!(sqlstate(&err), "42501");
    wtx.rollback().await.expect("rollback");

    // 3) momo_app still cannot call worker-only memory functions or read locked memory tables.
    for worker_fn in [
        "public.mem_serve_candidates(uuid, bigint, integer, integer)",
        "public.mem_serve_gate(uuid)",
        "public.mem_serve_items(uuid, integer, integer)",
        "public.mem_serve_items_fused(uuid, integer, integer, text, text, real, real)",
        "public.mem_serve_query(uuid)",
        "public.mem_serve_requester(uuid)",
        "public.mem_serve_topics(uuid, integer, boolean)",
        "public.mem_serve_topic_evidence(uuid, uuid, uuid, uuid, boolean)",
        "public.mem_record_serving(uuid, uuid, uuid[], uuid[], integer, integer, integer)",
        "public.mem_run_team_memory_ok(uuid)",
    ] {
        let can: bool = sqlx::query_scalar(
            "SELECT has_function_privilege('momo_app', $1::regprocedure, 'EXECUTE')",
        )
        .bind(worker_fn)
        .fetch_one(&su)
        .await
        .expect("worker fn privilege");
        assert!(!can, "momo_app must still NOT execute {worker_fn}");
    }
    let mut atx = app.begin().await.expect("app tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(w.ws.to_string())
        .execute(&mut *atx)
        .await
        .expect("guc");
    for forbidden_sql in [
        format!("SELECT public.mem_serve_requester('{}')", Uuid::new_v4()),
        format!("SELECT public.mem_run_team_memory_ok('{}')", Uuid::new_v4()),
        "SELECT count(*) FROM public.mem_topic".to_string(),
        "SELECT count(*) FROM public.mem_topic_summary".to_string(),
    ] {
        let mut sp = sqlx::Connection::begin(&mut *atx).await.expect("savepoint");
        let err = sqlx::query(&forbidden_sql)
            .fetch_all(&mut *sp)
            .await
            .expect_err("momo_app must be refused");
        assert_eq!(sqlstate(&err), "42501", "sql: {forbidden_sql}");
        sp.rollback().await.expect("sp rollback");
    }
    atx.rollback().await.expect("app rollback");

    // 4) mem_definer has zero write privileges on the newly readable tables and cannot read secret hashes.
    for table in [
        "public.outbox",
        "public.hosted_agent_connection",
        "public.token",
        "public.agent",
        "public.agent_profile",
        "public.dm_agent_admission",
    ] {
        for priv_name in ["INSERT", "UPDATE", "DELETE", "TRUNCATE"] {
            let has: bool = sqlx::query_scalar("SELECT has_table_privilege('mem_definer', $1, $2)")
                .bind(table)
                .bind(priv_name)
                .fetch_one(&su)
                .await
                .expect("definer write check");
            assert!(!has, "mem_definer must NOT have {priv_name} on {table}");
        }
    }
    for (table, secret_col) in [
        ("public.token", "token_hash"),
        ("public.hosted_agent_connection", "pairing_challenge_hash"),
    ] {
        let has: bool =
            sqlx::query_scalar("SELECT has_column_privilege('mem_definer', $1, $2, 'SELECT')")
                .bind(table)
                .bind(secret_col)
                .fetch_one(&su)
                .await
                .expect("secret col check");
        assert!(
            !has,
            "mem_definer must NOT have SELECT on secret column {table}.{secret_col}"
        );
    }
}

// ---------------------------------------------------------------------------
// Acceptance 2, 4, 7: signature, search_path, definer allow-list, response shape
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ac2_ac4_ac7_signature_search_path_allowlist_and_response_shape() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;

    let row = sqlx::query(
        "SELECT p.oid::regprocedure::text AS regproc, \
                pg_get_function_identity_arguments(p.oid) AS identity_args, \
                pg_get_function_arguments(p.oid) AS full_args, \
                pg_get_function_result(p.oid) AS result_shape, \
                pg_get_userbyid(p.proowner)::text AS owner_name, \
                p.prosecdef, \
                p.provolatile::text AS volatility, \
                COALESCE(p.proconfig, ARRAY[]::text[]) AS proconfig, \
                pg_get_functiondef(p.oid) AS def_src \
           FROM pg_proc p \
           JOIN pg_namespace n ON n.oid = p.pronamespace \
          WHERE n.nspname = 'public' AND p.proname = 'mem_agent_port_gate' \
          ORDER BY p.pronargs DESC",
    )
    .fetch_all(&su)
    .await
    .expect("pg_proc lookup");

    // The one a server calls today, and the shell an older server still calls: it hands over "the
    // workspace default may not count" and decides nothing itself (#8222, ADR-0196 MG9).
    assert_eq!(
        row.iter()
            .map(|r| r.get::<String, _>("regproc"))
            .collect::<Vec<_>>(),
        [
            MEM_AGENT_PORT_GATE_SIGNATURE,
            "mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean)",
        ],
        "exactly these mem_agent_port_gate overloads must exist"
    );
    assert!(row[1].get::<bool, _>("prosecdef"));
    assert_eq!(row[1].get::<String, _>("owner_name"), "mem_definer");
    assert!(row[1].get::<String, _>("def_src").contains(
        "SELECT * FROM public.mem_agent_port_gate(p_job_id, p_lease_owner, p_token_id, \
         p_read_tools_enabled, p_off_server_delivery_enabled, false)"
    ));
    let r = &row[0];
    let regproc: String = r.try_get("regproc").unwrap();
    let full_args: String = r.try_get("full_args").unwrap();
    let result_shape: String = r.try_get("result_shape").unwrap();
    let owner_name: String = r.try_get("owner_name").unwrap();
    let prosecdef: bool = r.try_get("prosecdef").unwrap();
    let volatility: String = r.try_get("volatility").unwrap();
    let proconfig: Vec<String> = r.try_get("proconfig").unwrap();
    let def_src: String = r.try_get("def_src").unwrap();

    // AC 2: derives run/connection/agent/requester/channel from handle; no member or channel args.
    assert_eq!(regproc, MEM_AGENT_PORT_GATE_SIGNATURE);
    for forbidden_arg in ["member", "channel", "requester", "viewer", "agent", "run"] {
        assert!(
            !full_args.to_ascii_lowercase().contains(forbidden_arg),
            "entry function must not take {forbidden_arg} argument: {full_args}"
        );
    }

    // AC 4: SECURITY DEFINER, owned by mem_definer, pinned search_path ending in pg_temp.
    assert!(prosecdef);
    assert_eq!(owner_name, "mem_definer");
    assert_eq!(volatility, "s", "must be STABLE (read-only verdict)");
    assert!(
        proconfig
            .iter()
            .any(|cfg| cfg == "search_path=pg_catalog, public, pg_temp"),
        "search_path must be pinned with pg_temp last: {proconfig:?}"
    );

    // AC 7: returns ONLY allowed + closed code; zero memory titles/bodies/counts and zero mem_* table reads.
    assert_eq!(result_shape, "TABLE(allowed boolean, code text)");
    for forbidden_table in [
        "mem_digest",
        "mem_item",
        "mem_topic",
        "mem_evidence",
        "mem_serving",
    ] {
        assert!(
            !def_src.contains(forbidden_table),
            "slice ① entry function must not touch {forbidden_table}"
        );
    }
}

// ---------------------------------------------------------------------------
// Acceptance 3: six refusal samples + positive control
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ac3_six_refusal_samples_and_positive_control() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let app = momo_app_pool_with_max(4).await;
    let w = seed_world(&su).await;

    let msg_id = seed_message(&su, w.ws, w.channel, w.admin, "기억 확인 요청").await;
    let good = seed_leased_run(
        &su,
        w.ws,
        &w.team_agent,
        w.channel,
        Some(msg_id),
        Some(w.admin),
        None,
        None,
        0,
        "running",
    )
    .await;

    // Positive control: active run, active connection, human requester, scopes + grant + switches ON.
    let ok = eval_gate(
        &app,
        w.ws,
        &w.team_agent,
        Some(&good.sealed_handle),
        "oort_memory_search",
        BOTH_ON,
    )
    .await;
    assert_eq!(
        ok,
        AgentPortMemoryGateVerdict {
            allowed: true,
            code: AgentPortMemoryGateCode::Allowed,
        }
    );

    // 1) 손잡이 없음: None, empty, forged, unknown job_id.
    for bad_handle in [None, Some(""), Some("   "), Some("momo_lease_v1.forged")] {
        let v = eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            bad_handle,
            "oort_memory_search",
            BOTH_ON,
        )
        .await;
        assert!(!v.allowed);
        assert_eq!(v.code, AgentPortMemoryGateCode::HandleMissing);
    }
    let unknown_job = eval_sql_gate(
        &app,
        w.ws,
        Some(i64::MAX - 1),
        Some(Uuid::new_v4()),
        w.team_agent.token,
        BOTH_ON,
    )
    .await;
    assert_eq!(
        unknown_job,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::HandleMissing)
    );

    // Cross-workspace GUC isolation: workspace B sees nothing of workspace A's handle.
    let cross_ws = eval_sql_gate(
        &app,
        w.ws_other,
        Some(good.job_id),
        Some(good.lease_id),
        w.team_agent.token,
        BOTH_ON,
    )
    .await;
    assert_eq!(
        cross_ws,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::HandleMissing)
    );

    // Missing app.workspace_id GUC raises 42501.
    let mut bare = app.begin().await.expect("bare tx");
    let no_ws_err = call_mem_agent_port_gate_in_tx(
        &mut bare,
        Some(good.job_id),
        Some(good.lease_id),
        w.team_agent.token,
        BOTH_ON,
    )
    .await
    .expect_err("missing app.workspace_id must fail with 42501");
    assert!(
        format!("{no_ws_err}").contains("app.workspace_id")
            || format!("{no_ws_err}").contains("42501"),
        "unexpected error: {no_ws_err}"
    );
    bare.rollback().await.expect("rollback");

    // 2) 끝난 실행: succeeded / failed / cancelled / timed_out / awaiting_approval / paused / done outbox.
    for status in [
        "succeeded",
        "failed",
        "cancelled",
        "timed_out",
        "awaiting_approval",
        "paused",
    ] {
        let ended = seed_leased_run(
            &su,
            w.ws,
            &w.team_agent,
            w.channel,
            Some(msg_id),
            Some(w.admin),
            None,
            None,
            0,
            status,
        )
        .await;
        let v = eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&ended.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await;
        assert_eq!(
            v,
            AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RunNotActive),
            "status={status} must be refused as run_not_active"
        );
    }
    let settled = seed_leased_run(
        &su,
        w.ws,
        &w.team_agent,
        w.channel,
        Some(msg_id),
        Some(w.admin),
        None,
        None,
        0,
        "running",
    )
    .await;
    sqlx::query(
        "UPDATE outbox SET status = 'done'::outbox_status, processed_at = now() WHERE id = $1",
    )
    .bind(settled.job_id)
    .execute(&su)
    .await
    .expect("mark outbox done");
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&settled.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RunNotActive)
    );

    // 3) 다른 연결이 맡은 실행:
    //    (a) Connection B calls with Connection A's handle (both Rust wrapper and direct SQL).
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.other_agent,
            Some(&good.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RunNotOwnedByConnection)
    );
    assert_eq!(
        eval_sql_gate(
            &app,
            w.ws,
            Some(good.job_id),
            Some(good.lease_id),
            w.other_agent.token,
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RunNotOwnedByConnection)
    );
    //    (b) Re-claimed lease (different lease_owner).
    assert_eq!(
        eval_sql_gate(
            &app,
            w.ws,
            Some(good.job_id),
            Some(Uuid::new_v4()),
            w.team_agent.token,
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RunNotOwnedByConnection)
    );
    //    (c) Same-agent handle sealed with an older connection_id.
    let stale_conn_handle = encode_lease_handle(
        LeaseHandle {
            workspace_id: w.ws,
            agent_member_id: w.team_agent.agent,
            connection_id: Uuid::new_v4(),
            channel_id: good.channel_id,
            run_id: good.run_id,
            job_id: good.job_id,
            lease_id: good.lease_id,
        },
        ENVELOPE_SECRET,
    )
    .expect("stale handle");
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&stale_conn_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::RunNotOwnedByConnection)
    );

    // 4) 연결이 해제됨: disconnected connection, revoked token, paused agent profile.
    let disconn_agent = seed_hosted_agent(&su, w.ws, w.channel, w.admin, None, "DisconnExt").await;
    grant_team_memory(&su, w.ws, disconn_agent.agent, w.admin).await;
    let disconn_run = seed_leased_run(
        &su,
        w.ws,
        &disconn_agent,
        w.channel,
        Some(msg_id),
        Some(w.admin),
        None,
        None,
        0,
        "running",
    )
    .await;
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &disconn_agent,
            Some(&disconn_run.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await
        .code,
        AgentPortMemoryGateCode::Allowed
    );
    sqlx::query(
        "UPDATE hosted_agent_connection SET status = 'cleanup_pending' WHERE workspace_id = $1 AND id = $2",
    )
    .bind(w.ws)
    .bind(disconn_agent.connection)
    .execute(&su)
    .await
    .expect("disconnect");
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &disconn_agent,
            Some(&disconn_run.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ConnectionInactive)
    );

    // 5) 사람 요청자가 없는 실행:
    //    (a) trigger_message_id IS NULL (welcome / scheduled run)
    let no_trigger = seed_leased_run(
        &su,
        w.ws,
        &w.team_agent,
        w.channel,
        None,
        None,
        None,
        None,
        0,
        "running",
    )
    .await;
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&no_trigger.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::NoHumanRequester)
    );
    //    (b) trigger message authored by an agent
    let agent_msg = seed_message(&su, w.ws, w.channel, w.other_agent.agent, "에이전트 글").await;
    let agent_triggered = seed_leased_run(
        &su,
        w.ws,
        &w.team_agent,
        w.channel,
        Some(agent_msg),
        Some(w.other_agent.agent),
        None,
        None,
        0,
        "running",
    )
    .await;
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&agent_triggered.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::NoHumanRequester)
    );

    // 6) 맡겨진 하위 실행: parent_run_id IS NOT NULL and depth > 0.
    let child_run = seed_leased_run(
        &su,
        w.ws,
        &w.team_agent,
        w.channel,
        Some(msg_id),
        Some(w.admin),
        None,
        Some(good.run_id),
        1,
        "running",
    )
    .await;
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&child_run.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::SubrunNotAllowed)
    );
}

// ---------------------------------------------------------------------------
// Acceptance 5: teammate-invoked personal external job refused (exec 0 · audit 1),
//               TEAMMATE_JOB_TOOLS unchanged, owner-invoked job on same connection passes
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ac5_teammate_job_refused_with_single_audit_row_and_owner_positive() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let app = momo_app_pool_with_max(4).await;
    let w = seed_world(&su).await;

    // 1) PX5 ② closed 7-tool list constant is untouched.
    assert_eq!(
        TEAMMATE_JOB_TOOLS,
        [
            "oort_job_start",
            "oort_job_renew",
            "oort_job_release",
            "oort_run_event",
            "oort_run_complete",
            "oort_conversation_read",
            "oort_message_post",
        ]
    );

    // 2) Teammate calls the personal external connection → refused with 1 audit row (no args).
    let tm_msg = seed_message(
        &su,
        w.ws,
        w.channel,
        w.teammate,
        "팀원 질문 본문 SECRET_BODY",
    )
    .await;
    let tm_run = seed_leased_run(
        &su,
        w.ws,
        &w.personal_agent,
        w.channel,
        Some(tm_msg),
        Some(w.teammate),
        Some("teammate"),
        None,
        0,
        "running",
    )
    .await;

    let before_audit: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 AND target_id = $3",
    )
    .bind(w.ws)
    .bind(TEAMMATE_JOB_REFUSED_ACTION)
    .bind(tm_run.run_id)
    .fetch_one(&su)
    .await
    .expect("before audit count");
    assert_eq!(before_audit, 0);

    let refused = eval_gate(
        &app,
        w.ws,
        &w.personal_agent,
        Some(&tm_run.sealed_handle),
        "oort_memory_search",
        BOTH_ON,
    )
    .await;
    assert_eq!(
        refused,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );

    let audit_rows: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 AND target_id = $3",
    )
    .bind(w.ws)
    .bind(TEAMMATE_JOB_REFUSED_ACTION)
    .bind(tm_run.run_id)
    .fetch_all(&su)
    .await
    .expect("audit rows");
    assert_eq!(
        audit_rows.len(),
        1,
        "teammate handle refusal must write exactly one PX5 ② audit row"
    );
    let detail = &audit_rows[0];
    assert_eq!(detail["schema"], json!(TEAMMATE_JOB_REFUSED_SCHEMA));
    assert_eq!(detail["guard"], json!(GUARD_TOOL));
    assert_eq!(detail["tool"], json!("oort_memory_search"));
    assert_eq!(detail["run_id"], json!(tm_run.run_id.to_string()));
    assert_eq!(
        detail["connection_id"],
        json!(w.personal_agent.connection.to_string())
    );
    assert_eq!(detail["caller_member_id"], json!(w.teammate.to_string()));
    assert_eq!(detail["channel_id"], json!(w.channel.to_string()));
    let detail_text = detail.to_string();
    assert!(
        !detail_text.contains("SECRET_BODY") && detail.get("arguments").is_none(),
        "audit row must carry zero tool arguments or message body: {detail_text}"
    );

    // Direct SQL entry function also refuses the teammate job independently.
    assert_eq!(
        eval_sql_gate(
            &app,
            w.ws,
            Some(tm_run.job_id),
            Some(tm_run.lease_id),
            w.personal_agent.token,
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );

    // 3) Positive control: the SAME personal external connection invoked by its OWNER passes (0 refusal audit rows).
    let owner_msg = seed_message(&su, w.ws, w.channel, w.owner, "주인 질문").await;
    let owner_run = seed_leased_run(
        &su,
        w.ws,
        &w.personal_agent,
        w.channel,
        Some(owner_msg),
        Some(w.owner),
        Some("owner"),
        None,
        0,
        "running",
    )
    .await;

    let passed = eval_gate(
        &app,
        w.ws,
        &w.personal_agent,
        Some(&owner_run.sealed_handle),
        "oort_memory_search",
        BOTH_ON,
    )
    .await;
    assert_eq!(
        passed,
        AgentPortMemoryGateVerdict {
            allowed: true,
            code: AgentPortMemoryGateCode::Allowed,
        }
    );
    let owner_refusal_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 AND target_id = $3",
    )
    .bind(w.ws)
    .bind(TEAMMATE_JOB_REFUSED_ACTION)
    .bind(owner_run.run_id)
    .fetch_one(&su)
    .await
    .expect("owner audit count");
    assert_eq!(owner_refusal_audits, 0);
}

// ---------------------------------------------------------------------------
// Acceptance 6: per-agent grant · both operator switches · connect & read scopes
//               — removing each one individually yields closed refusal & 0 body
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ac6_grant_switches_and_scopes_each_removed_individually() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let app = momo_app_pool_with_max(4).await;
    let w = seed_world(&su).await;

    let msg = seed_message(&su, w.ws, w.channel, w.admin, "스위치 · 허용 · 범위 대조").await;
    let run = seed_leased_run(
        &su,
        w.ws,
        &w.team_agent,
        w.channel,
        Some(msg),
        Some(w.admin),
        None,
        None,
        0,
        "running",
    )
    .await;

    // Baseline positive.
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&run.sealed_handle),
            "oort_memory_search",
            BOTH_ON
        )
        .await,
        AgentPortMemoryGateVerdict {
            allowed: true,
            code: AgentPortMemoryGateCode::Allowed,
        }
    );

    // 1) Operator switch 1 off (`MEMORY_READ_TOOLS_ENABLED=false`).
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&run.sealed_handle),
            "oort_memory_search",
            MemoryOperatorSwitches {
                read_tools_enabled: false,
                off_server_delivery_enabled: true,
                agent_default_enabled: true,
            },
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ReadToolsDisabled)
    );

    // 2) Operator switch 2 off (`MEMORY_OFF_SERVER_DELIVERY_ENABLED=false`).
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&run.sealed_handle),
            "oort_memory_search",
            MemoryOperatorSwitches {
                read_tools_enabled: true,
                off_server_delivery_enabled: false,
                agent_default_enabled: true,
            },
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::OffServerDeliveryDisabled)
    );

    // 3) Per-agent grant revoked -> TeamMemoryNotGranted; re-granted -> Allowed.
    sqlx::query(
        "UPDATE agent_team_memory_grant \
            SET revoked_by_member_id = $3, revoked_at = clock_timestamp(), updated_at = now() \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(w.ws)
    .bind(w.team_agent.agent)
    .bind(w.admin)
    .execute(&su)
    .await
    .expect("revoke grant");
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&run.sealed_handle),
            "oort_memory_search",
            BOTH_ON
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );
    grant_team_memory(&su, w.ws, w.team_agent.agent, w.admin).await;

    // 4) Owner opted out -> TeamMemoryNotGranted; restored -> Allowed.
    sqlx::query(
        "UPDATE agent_team_memory_grant \
            SET owner_opted_out = true, owner_opted_out_by = $3, \
                owner_opted_out_at = clock_timestamp(), updated_at = now() \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(w.ws)
    .bind(w.team_agent.agent)
    .bind(w.admin)
    .execute(&su)
    .await
    .expect("opt out");
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&run.sealed_handle),
            "oort_memory_search",
            BOTH_ON
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );
    sqlx::query(
        "UPDATE agent_team_memory_grant \
            SET owner_opted_out = false, owner_opted_out_by = NULL, \
                owner_opted_out_at = NULL, updated_at = now() \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(w.ws)
    .bind(w.team_agent.agent)
    .execute(&su)
    .await
    .expect("restore owner opt-out");

    // 5) Missing grant row -> TeamMemoryNotGranted.
    let ungranted = seed_hosted_agent(&su, w.ws, w.channel, w.admin, None, "UngrantedExt").await;
    let ungranted_run = seed_leased_run(
        &su,
        w.ws,
        &ungranted,
        w.channel,
        Some(msg),
        Some(w.admin),
        None,
        None,
        0,
        "running",
    )
    .await;
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &ungranted,
            Some(&ungranted_run.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeamMemoryNotGranted)
    );

    let full: Vec<String> = FULL_SCOPES.iter().map(|s| (*s).to_string()).collect();
    // 6) token.scopes cannot lack `agent:port:connect` (token_hosted_binding_ck), so the connect
    //    scope is exercised on the connection side below.

    // 7) Missing `agent:port:connect` on hosted_agent_connection.approved_scopes -> ConnectScopeMissing.
    sqlx::query("UPDATE hosted_agent_connection SET approved_scopes = '{}'::text[] WHERE id = $1")
        .bind(w.team_agent.connection)
        .execute(&su)
        .await
        .expect("drop connect from connection");
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&run.sealed_handle),
            "oort_memory_search",
            BOTH_ON
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ConnectScopeMissing)
    );
    sqlx::query("UPDATE hosted_agent_connection SET approved_scopes = $2 WHERE id = $1")
        .bind(w.team_agent.connection)
        .bind(&full)
        .execute(&su)
        .await
        .expect("restore connection scopes");

    // 8) Missing `messages:read` on token.scopes -> ReadScopeMissing.
    sqlx::query("UPDATE token SET scopes = ARRAY['agent:port:connect']::text[] WHERE id = $1")
        .bind(w.team_agent.token)
        .execute(&su)
        .await
        .expect("drop messages:read from token");
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&run.sealed_handle),
            "oort_memory_search",
            BOTH_ON
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ReadScopeMissing)
    );
    sqlx::query("UPDATE token SET scopes = $2 WHERE id = $1")
        .bind(w.team_agent.token)
        .bind(&full)
        .execute(&su)
        .await
        .expect("restore token scopes");

    // 9) Missing `messages:read` on hosted_agent_connection.approved_scopes -> ReadScopeMissing.
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET approved_scopes = ARRAY['agent:port:connect']::text[] WHERE id = $1",
    )
    .bind(w.team_agent.connection)
    .execute(&su)
    .await
    .expect("drop messages:read from connection");
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&run.sealed_handle),
            "oort_memory_search",
            BOTH_ON
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ReadScopeMissing)
    );
    sqlx::query("UPDATE hosted_agent_connection SET approved_scopes = $2 WHERE id = $1")
        .bind(w.team_agent.connection)
        .bind(&full)
        .execute(&su)
        .await
        .expect("restore connection scopes");

    // 10) Agent removed from channel -> ChannelNotApproved; rejoined -> Allowed.
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(w.ws)
    .bind(w.channel)
    .bind(w.team_agent.agent)
    .execute(&su)
    .await
    .expect("remove agent from channel");
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&run.sealed_handle),
            "oort_memory_search",
            BOTH_ON
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ChannelNotApproved)
    );
    join_channel(&su, w.ws, w.channel, w.team_agent.agent).await;

    // 11) Channel removed from hosted_agent_connection.approved_channel_ids -> ChannelNotApproved.
    sqlx::query(
        "UPDATE hosted_agent_connection SET approved_channel_ids = '{}'::uuid[] WHERE id = $1",
    )
    .bind(w.team_agent.connection)
    .execute(&su)
    .await
    .expect("revoke channel approval");
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&run.sealed_handle),
            "oort_memory_search",
            BOTH_ON
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ChannelNotApproved)
    );
    sqlx::query("UPDATE hosted_agent_connection SET approved_channel_ids = $2 WHERE id = $1")
        .bind(w.team_agent.connection)
        .bind(vec![w.channel])
        .execute(&su)
        .await
        .expect("restore channel approval");

    // 12) Restored baseline passes again.
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.team_agent,
            Some(&run.sealed_handle),
            "oort_memory_search",
            BOTH_ON
        )
        .await,
        AgentPortMemoryGateVerdict {
            allowed: true,
            code: AgentPortMemoryGateCode::Allowed,
        }
    );
}

// ---------------------------------------------------------------------------
// Acceptance 9: every negative guard is load-bearing (sabotage inside rolled-back tx)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ac9_removing_each_negative_guard_breaks_its_negative_sample() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let w = seed_world(&su).await;

    let orig_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean,boolean)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("get functiondef");

    let msg = seed_message(&su, w.ws, w.channel, w.admin, "변조 대조").await;
    let good = seed_leased_run(
        &su,
        w.ws,
        &w.team_agent,
        w.channel,
        Some(msg),
        Some(w.admin),
        None,
        None,
        0,
        "running",
    )
    .await;
    let ended = seed_leased_run(
        &su,
        w.ws,
        &w.team_agent,
        w.channel,
        Some(msg),
        Some(w.admin),
        None,
        None,
        0,
        "succeeded",
    )
    .await;
    let subrun = seed_leased_run(
        &su,
        w.ws,
        &w.team_agent,
        w.channel,
        Some(msg),
        Some(w.admin),
        None,
        Some(good.run_id),
        1,
        "running",
    )
    .await;
    let no_req = seed_leased_run(
        &su,
        w.ws,
        &w.team_agent,
        w.channel,
        None,
        None,
        None,
        None,
        0,
        "running",
    )
    .await;
    let tm_msg = seed_message(&su, w.ws, w.channel, w.teammate, "팀원 변조 대조").await;
    let tm_run = seed_leased_run(
        &su,
        w.ws,
        &w.personal_agent,
        w.channel,
        Some(tm_msg),
        Some(w.teammate),
        Some("teammate"),
        None,
        0,
        "running",
    )
    .await;
    let ungranted = seed_hosted_agent(&su, w.ws, w.channel, w.admin, None, "SabUngranted").await;
    let ungranted_run = seed_leased_run(
        &su,
        w.ws,
        &ungranted,
        w.channel,
        Some(msg),
        Some(w.admin),
        None,
        None,
        0,
        "running",
    )
    .await;
    let disconn = seed_hosted_agent(&su, w.ws, w.channel, w.admin, None, "SabDisconn").await;
    grant_team_memory(&su, w.ws, disconn.agent, w.admin).await;
    let disconn_run = seed_leased_run(
        &su,
        w.ws,
        &disconn,
        w.channel,
        Some(msg),
        Some(w.admin),
        None,
        None,
        0,
        "running",
    )
    .await;
    sqlx::query("UPDATE hosted_agent_connection SET status = 'cleanup_pending' WHERE id = $1")
        .bind(disconn.connection)
        .execute(&su)
        .await
        .expect("disconnect");
    let no_connect = seed_hosted_agent(&su, w.ws, w.channel, w.admin, None, "SabNoConn").await;
    grant_team_memory(&su, w.ws, no_connect.agent, w.admin).await;
    let no_connect_run = seed_leased_run(
        &su,
        w.ws,
        &no_connect,
        w.channel,
        Some(msg),
        Some(w.admin),
        None,
        None,
        0,
        "running",
    )
    .await;
    sqlx::query("UPDATE hosted_agent_connection SET approved_scopes = '{}'::text[] WHERE id = $1")
        .bind(no_connect.connection)
        .execute(&su)
        .await
        .expect("drop connect");
    let no_read = seed_hosted_agent(&su, w.ws, w.channel, w.admin, None, "SabNoRead").await;
    grant_team_memory(&su, w.ws, no_read.agent, w.admin).await;
    let no_read_run = seed_leased_run(
        &su,
        w.ws,
        &no_read,
        w.channel,
        Some(msg),
        Some(w.admin),
        None,
        None,
        0,
        "running",
    )
    .await;
    sqlx::query("UPDATE token SET scopes = ARRAY['agent:port:connect']::text[] WHERE id = $1")
        .bind(no_read.token)
        .execute(&su)
        .await
        .expect("drop read");
    let pending_owned = seed_hosted_agent_with_classification(
        &su,
        w.ws,
        w.channel,
        w.admin,
        AgentClassificationSeed::PendingWithOwner { owner: w.owner },
        "SabPendingOwned",
    )
    .await;
    grant_team_memory(&su, w.ws, pending_owned.agent, w.admin).await;
    let owner_msg = seed_message(&su, w.ws, w.channel, w.owner, "미확정 주인 변조 대조").await;
    let pending_owner_run = seed_leased_run(
        &su,
        w.ws,
        &pending_owned,
        w.channel,
        Some(owner_msg),
        Some(w.owner),
        None,
        None,
        0,
        "running",
    )
    .await;

    struct SabCase {
        label: &'static str,
        needle: &'static str,
        replacement: &'static str,
        job_id: Option<i64>,
        lease_owner: Option<Uuid>,
        token_id: Uuid,
        switches: MemoryOperatorSwitches,
        expected_real_code: AgentPortMemoryGateCode,
    }

    let cases = [
        SabCase {
            label: "connection_inactive",
            needle: "AND hc.status = 'active'",
            replacement: "AND hc.status IN ('active', 'cleanup_pending')",
            job_id: Some(disconn_run.job_id),
            lease_owner: Some(disconn_run.lease_id),
            token_id: disconn.token,
            switches: BOTH_ON,
            expected_real_code: AgentPortMemoryGateCode::ConnectionInactive,
        },
        SabCase {
            label: "run_not_owned_by_connection",
            needle: "RETURN QUERY SELECT false, 'run_not_owned_by_connection'::text;\n    RETURN;",
            replacement: "NULL;",
            job_id: Some(good.job_id),
            lease_owner: Some(good.lease_id),
            token_id: w.other_agent.token,
            switches: BOTH_ON,
            expected_real_code: AgentPortMemoryGateCode::RunNotOwnedByConnection,
        },
        SabCase {
            label: "run_not_active",
            needle: "RETURN QUERY SELECT false, 'run_not_active'::text;\n    RETURN;",
            replacement: "NULL;",
            job_id: Some(ended.job_id),
            lease_owner: Some(ended.lease_id),
            token_id: w.team_agent.token,
            switches: BOTH_ON,
            expected_real_code: AgentPortMemoryGateCode::RunNotActive,
        },
        SabCase {
            label: "subrun_not_allowed",
            needle: "RETURN QUERY SELECT false, 'subrun_not_allowed'::text;\n    RETURN;",
            replacement: "NULL;",
            job_id: Some(subrun.job_id),
            lease_owner: Some(subrun.lease_id),
            token_id: w.team_agent.token,
            switches: BOTH_ON,
            expected_real_code: AgentPortMemoryGateCode::SubrunNotAllowed,
        },
        SabCase {
            label: "no_human_requester",
            needle: "RETURN QUERY SELECT false, 'no_human_requester'::text;\n    RETURN;",
            replacement: "NULL;",
            job_id: Some(no_req.job_id),
            lease_owner: Some(no_req.lease_id),
            token_id: w.team_agent.token,
            switches: BOTH_ON,
            expected_real_code: AgentPortMemoryGateCode::NoHumanRequester,
        },
        SabCase {
            label: "teammate_job_closed",
            needle: "RETURN QUERY SELECT false, 'teammate_job_closed'::text;\n      RETURN;",
            replacement: "NULL;",
            job_id: Some(tm_run.job_id),
            lease_owner: Some(tm_run.lease_id),
            token_id: w.personal_agent.token,
            switches: BOTH_ON,
            expected_real_code: AgentPortMemoryGateCode::TeammateJobClosed,
        },
        SabCase {
            label: "classification_pending",
            needle: "RETURN QUERY SELECT false, 'classification_pending'::text;\n    RETURN;",
            replacement: "NULL;",
            job_id: Some(pending_owner_run.job_id),
            lease_owner: Some(pending_owner_run.lease_id),
            token_id: pending_owned.token,
            switches: BOTH_ON,
            expected_real_code: AgentPortMemoryGateCode::ClassificationPending,
        },
        SabCase {
            label: "connect_scope_missing",
            needle: "RETURN QUERY SELECT false, 'connect_scope_missing'::text;\n    RETURN;",
            replacement: "NULL;",
            job_id: Some(no_connect_run.job_id),
            lease_owner: Some(no_connect_run.lease_id),
            token_id: no_connect.token,
            switches: BOTH_ON,
            expected_real_code: AgentPortMemoryGateCode::ConnectScopeMissing,
        },
        SabCase {
            label: "read_scope_missing",
            needle: "RETURN QUERY SELECT false, 'read_scope_missing'::text;\n    RETURN;",
            replacement: "NULL;",
            job_id: Some(no_read_run.job_id),
            lease_owner: Some(no_read_run.lease_id),
            token_id: no_read.token,
            switches: BOTH_ON,
            expected_real_code: AgentPortMemoryGateCode::ReadScopeMissing,
        },
        SabCase {
            label: "team_memory_not_granted",
            needle: "RETURN QUERY SELECT false, 'team_memory_not_granted'::text;\n    RETURN;",
            replacement: "NULL;",
            job_id: Some(ungranted_run.job_id),
            lease_owner: Some(ungranted_run.lease_id),
            token_id: ungranted.token,
            switches: BOTH_ON,
            expected_real_code: AgentPortMemoryGateCode::TeamMemoryNotGranted,
        },
        SabCase {
            label: "read_tools_disabled",
            needle: "RETURN QUERY SELECT false, 'read_tools_disabled'::text;\n    RETURN;",
            replacement: "NULL;",
            job_id: Some(good.job_id),
            lease_owner: Some(good.lease_id),
            token_id: w.team_agent.token,
            switches: MemoryOperatorSwitches {
                read_tools_enabled: false,
                off_server_delivery_enabled: true,
                agent_default_enabled: true,
            },
            expected_real_code: AgentPortMemoryGateCode::ReadToolsDisabled,
        },
        SabCase {
            label: "off_server_delivery_disabled",
            needle: "RETURN QUERY SELECT false, 'off_server_delivery_disabled'::text;\n    RETURN;",
            replacement: "NULL;",
            job_id: Some(good.job_id),
            lease_owner: Some(good.lease_id),
            token_id: w.team_agent.token,
            switches: MemoryOperatorSwitches {
                read_tools_enabled: true,
                off_server_delivery_enabled: false,
                agent_default_enabled: true,
            },
            expected_real_code: AgentPortMemoryGateCode::OffServerDeliveryDisabled,
        },
    ];

    for c in cases {
        // Real function refuses with the exact closed code.
        let mut real_tx = su.begin().await.expect("real tx");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(w.ws.to_string())
            .execute(&mut *real_tx)
            .await
            .expect("guc");
        sqlx::query("SET LOCAL ROLE momo_app")
            .execute(&mut *real_tx)
            .await
            .expect("role");
        let real_verdict = call_mem_agent_port_gate_in_tx(
            &mut real_tx,
            c.job_id,
            c.lease_owner,
            c.token_id,
            c.switches,
        )
        .await
        .expect("real call");
        real_tx.rollback().await.expect("real rollback");
        assert_eq!(
            real_verdict,
            AgentPortMemoryGateVerdict::refused(c.expected_real_code),
            "[real] {} must refuse with {:?}",
            c.label,
            c.expected_real_code
        );

        // Sabotaged function (rolled back at end of tx) fails to catch this negative sample.
        assert!(
            orig_def.contains(c.needle),
            "sabotage needle for {} not found in pg_get_functiondef",
            c.label
        );
        let mut sabotaged_def = orig_def.replace(c.needle, c.replacement);
        if c.label == "no_human_requester" {
            // mem_member_can_read(channel, NULL) also fails closed with
            // requester_cannot_read_channel (#7788), so remove that downstream guard too.
            let read_ch_needle =
                "RETURN QUERY SELECT false, 'requester_cannot_read_channel'::text;\n    RETURN;";
            assert!(
                orig_def.contains(read_ch_needle),
                "requester_cannot_read_channel needle missing"
            );
            sabotaged_def = sabotaged_def.replace(read_ch_needle, "NULL;");
        }
        if c.label == "connect_scope_missing" {
            // The connection-side connect scope cannot be cleared without also clearing
            // messages:read (hosted_agent_connection_scopes_ck), so the next guard is removed too.
            let read_needle = "RETURN QUERY SELECT false, 'read_scope_missing'::text;\n    RETURN;";
            assert!(orig_def.contains(read_needle), "read needle missing");
            sabotaged_def = sabotaged_def.replace(read_needle, "NULL;");
        }
        let mut sab_tx = su.begin().await.expect("sab tx");
        sqlx::raw_sql(&sabotaged_def)
            .execute(&mut *sab_tx)
            .await
            .unwrap_or_else(|e| panic!("apply sabotage for {}: {e}", c.label));
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(w.ws.to_string())
            .execute(&mut *sab_tx)
            .await
            .expect("guc");
        sqlx::query("SET LOCAL ROLE momo_app")
            .execute(&mut *sab_tx)
            .await
            .expect("role");
        let sab_verdict = call_mem_agent_port_gate_in_tx(
            &mut sab_tx,
            c.job_id,
            c.lease_owner,
            c.token_id,
            c.switches,
        )
        .await
        .expect("sabotaged call");
        sab_tx.rollback().await.expect("sab rollback");

        assert_ne!(
            sab_verdict, real_verdict,
            "[sabotage {}] removing guard must change outcome (RED)",
            c.label
        );
        assert!(
            sab_verdict.allowed,
            "[sabotage {}] removing guard should allow the negative sample through (got {:?})",
            c.label, sab_verdict
        );
        eprintln!(
            "AC9 SABOTAGE RED [{}]: real={:?} -> without-guard={:?}",
            c.label, real_verdict.code, sab_verdict.code
        );
    }
}

// ---------------------------------------------------------------------------
// #7430: personal-agent predicate parity with mem_run_read_tools_gate &
//        unconfirmed-classification fail-closed gate
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn t7430_personal_predicate_parity_and_unconfirmed_classification_closed() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let app = momo_app_pool_with_max(4).await;
    let w = seed_world(&su).await;

    // 0) Both gates share the exact same personal-agent predicate in live pg_proc source.
    let port_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean,boolean)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("mem_agent_port_gate def");
    let worker_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_run_read_tools_gate(uuid,boolean,boolean,uuid,boolean)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("mem_run_read_tools_gate def");
    for (name, def) in [
        ("mem_agent_port_gate", &port_def),
        ("mem_run_read_tools_gate", &worker_def),
    ] {
        assert!(
            def.contains("v_classification = 'personal'")
                && def.contains("v_classification IS NULL AND v_owner_human_id IS NOT NULL"),
            "{name} must carry the shared personal-agent predicate"
        );
    }

    let admin_msg = seed_message(&su, w.ws, w.channel, w.admin, "관리자 호출").await;
    let owner_msg = seed_message(&su, w.ws, w.channel, w.owner, "주인 호출").await;
    let tm_msg = seed_message(&su, w.ws, w.channel, w.teammate, "팀원 호출 SECRET_7430").await;

    // 1) Positive control — confirmed team agent (`classification = 'team', classification_status = 'classified'`).
    //    Passes for both its creator (admin) and another teammate (owner_human_id does not trigger personal rule).
    for (label, caller, msg_id) in [
        ("admin", w.admin, admin_msg),
        ("teammate", w.teammate, tm_msg),
    ] {
        let team_run = seed_leased_run(
            &su,
            w.ws,
            &w.team_agent,
            w.channel,
            Some(msg_id),
            Some(caller),
            None,
            None,
            0,
            "running",
        )
        .await;
        let expected = AgentPortMemoryGateVerdict {
            allowed: true,
            code: AgentPortMemoryGateCode::Allowed,
        };
        assert_eq!(
            eval_gate(
                &app,
                w.ws,
                &w.team_agent,
                Some(&team_run.sealed_handle),
                "oort_memory_search",
                BOTH_ON,
            )
            .await,
            expected,
            "confirmed team agent must pass when invoked by {label}"
        );
        assert_eq!(
            eval_sql_gate(
                &app,
                w.ws,
                Some(team_run.job_id),
                Some(team_run.lease_id),
                w.team_agent.token,
                BOTH_ON,
            )
            .await,
            expected,
            "SQL gate must pass confirmed team agent when invoked by {label}"
        );
    }

    // 2) Marked personal external connection (`personal_external_owner_id = owner`):
    //    owner passes, teammate is refused with TeammateJobClosed.
    let marked_owner_run = seed_leased_run(
        &su,
        w.ws,
        &w.personal_agent,
        w.channel,
        Some(owner_msg),
        Some(w.owner),
        Some("owner"),
        None,
        0,
        "running",
    )
    .await;
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.personal_agent,
            Some(&marked_owner_run.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict {
            allowed: true,
            code: AgentPortMemoryGateCode::Allowed,
        }
    );
    let marked_tm_run = seed_leased_run(
        &su,
        w.ws,
        &w.personal_agent,
        w.channel,
        Some(tm_msg),
        Some(w.teammate),
        Some("teammate"),
        None,
        0,
        "running",
    )
    .await;
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &w.personal_agent,
            Some(&marked_tm_run.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );

    // 3) Unmarked personal shape #1: `classification = 'personal', classification_status = 'classified'`,
    //    `personal_external_owner_id IS NULL`.
    //    Teammate call MUST be refused (TeammateJobClosed + 1 audit row, 0 body); owner call passes.
    let unmarked_personal = seed_hosted_agent_with_classification(
        &su,
        w.ws,
        w.channel,
        w.admin,
        AgentClassificationSeed::PersonalUnmarked { owner: w.owner },
        "UnmarkedPersonalExt",
    )
    .await;
    grant_team_memory(&su, w.ws, unmarked_personal.agent, w.admin).await;

    let unmarked_tm_run = seed_leased_run(
        &su,
        w.ws,
        &unmarked_personal,
        w.channel,
        Some(tm_msg),
        Some(w.teammate),
        None, // Unmarked agents do not stamp invoker_relation.
        None,
        0,
        "running",
    )
    .await;
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &unmarked_personal,
            Some(&unmarked_tm_run.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
    assert_eq!(
        eval_sql_gate(
            &app,
            w.ws,
            Some(unmarked_tm_run.job_id),
            Some(unmarked_tm_run.lease_id),
            unmarked_personal.token,
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
    let unmarked_audits: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 AND target_id = $3",
    )
    .bind(w.ws)
    .bind(TEAMMATE_JOB_REFUSED_ACTION)
    .bind(unmarked_tm_run.run_id)
    .fetch_all(&su)
    .await
    .expect("unmarked personal audit rows");
    assert_eq!(unmarked_audits.len(), 1);
    assert_eq!(
        unmarked_audits[0]["caller_member_id"],
        json!(w.teammate.to_string())
    );
    assert_eq!(
        unmarked_audits[0]["channel_id"],
        json!(w.channel.to_string())
    );
    assert!(
        !unmarked_audits[0].to_string().contains("SECRET_7430"),
        "refusal audit row must not leak trigger message body"
    );

    let unmarked_owner_run = seed_leased_run(
        &su,
        w.ws,
        &unmarked_personal,
        w.channel,
        Some(owner_msg),
        Some(w.owner),
        None,
        None,
        0,
        "running",
    )
    .await;
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &unmarked_personal,
            Some(&unmarked_owner_run.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict {
            allowed: true,
            code: AgentPortMemoryGateCode::Allowed,
        }
    );

    // 4) Unmarked personal shape #2: `classification IS NULL, classification_status = 'pending'`,
    //    `owner_human_id = owner, personal_external_owner_id IS NULL`.
    //    - Teammate call MUST be refused by the personal-agent predicate (`TeammateJobClosed`).
    //    - Owner call MUST STILL be refused because classification is not confirmed (`ClassificationPending`).
    let pending_owned = seed_hosted_agent_with_classification(
        &su,
        w.ws,
        w.channel,
        w.admin,
        AgentClassificationSeed::PendingWithOwner { owner: w.owner },
        "PendingOwnedExt",
    )
    .await;
    grant_team_memory(&su, w.ws, pending_owned.agent, w.admin).await;

    let pending_tm_run = seed_leased_run(
        &su,
        w.ws,
        &pending_owned,
        w.channel,
        Some(tm_msg),
        Some(w.teammate),
        None,
        None,
        0,
        "running",
    )
    .await;
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &pending_owned,
            Some(&pending_tm_run.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
    assert_eq!(
        eval_sql_gate(
            &app,
            w.ws,
            Some(pending_tm_run.job_id),
            Some(pending_tm_run.lease_id),
            pending_owned.token,
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
    let pending_tm_audits: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 AND target_id = $3",
    )
    .bind(w.ws)
    .bind(TEAMMATE_JOB_REFUSED_ACTION)
    .bind(pending_tm_run.run_id)
    .fetch_all(&su)
    .await
    .expect("pending owned teammate audit rows");
    assert_eq!(pending_tm_audits.len(), 1);
    assert_eq!(
        pending_tm_audits[0]["caller_member_id"],
        json!(w.teammate.to_string())
    );

    let pending_owner_run = seed_leased_run(
        &su,
        w.ws,
        &pending_owned,
        w.channel,
        Some(owner_msg),
        Some(w.owner),
        None,
        None,
        0,
        "running",
    )
    .await;
    assert_eq!(
        eval_gate(
            &app,
            w.ws,
            &pending_owned,
            Some(&pending_owner_run.sealed_handle),
            "oort_memory_search",
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ClassificationPending)
    );
    assert_eq!(
        eval_sql_gate(
            &app,
            w.ws,
            Some(pending_owner_run.job_id),
            Some(pending_owner_run.lease_id),
            pending_owned.token,
            BOTH_ON,
        )
        .await,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ClassificationPending)
    );
    let pending_owner_refusal_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 AND target_id = $3",
    )
    .bind(w.ws)
    .bind(TEAMMATE_JOB_REFUSED_ACTION)
    .bind(pending_owner_run.run_id)
    .fetch_one(&su)
    .await
    .expect("pending owner audit count");
    assert_eq!(pending_owner_refusal_audits, 0);

    // 5) Unconfirmed classification with NO owner (`classification IS NULL, classification_status = 'pending', owner_human_id IS NULL`):
    //    closed regardless of caller (admin or teammate) with `ClassificationPending`.
    let pending_unowned = seed_hosted_agent_with_classification(
        &su,
        w.ws,
        w.channel,
        w.admin,
        AgentClassificationSeed::PendingNoOwner,
        "PendingUnownedExt",
    )
    .await;
    grant_team_memory(&su, w.ws, pending_unowned.agent, w.admin).await;

    for (label, caller, msg_id) in [
        ("admin", w.admin, admin_msg),
        ("teammate", w.teammate, tm_msg),
    ] {
        let run = seed_leased_run(
            &su,
            w.ws,
            &pending_unowned,
            w.channel,
            Some(msg_id),
            Some(caller),
            None,
            None,
            0,
            "running",
        )
        .await;
        assert_eq!(
            eval_gate(
                &app,
                w.ws,
                &pending_unowned,
                Some(&run.sealed_handle),
                "oort_memory_search",
                BOTH_ON,
            )
            .await,
            AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ClassificationPending),
            "pending unowned agent must refuse {label} with ClassificationPending"
        );
        assert_eq!(
            eval_sql_gate(
                &app,
                w.ws,
                Some(run.job_id),
                Some(run.lease_id),
                pending_unowned.token,
                BOTH_ON,
            )
            .await,
            AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ClassificationPending),
            "SQL gate must refuse pending unowned agent for {label} with ClassificationPending"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn t7430_reverting_personal_predicate_or_classification_guard_turns_red() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(4).await;
    let w = seed_world(&su).await;

    let orig_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_agent_port_gate(bigint,uuid,uuid,boolean,boolean,boolean)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("get functiondef");

    let personal_predicate_needle = "v_is_personal := (v_classification = 'personal')\n                   OR (v_classification IS NULL AND v_owner_human_id IS NOT NULL);";
    let old_predicate_replacement = "v_is_personal := (v_personal_owner_id IS NOT NULL);";
    let classification_guard_needle =
        "RETURN QUERY SELECT false, 'classification_pending'::text;\n    RETURN;";

    assert!(
        orig_def.contains(personal_predicate_needle),
        "new personal-agent predicate must appear verbatim in mem_agent_port_gate"
    );
    assert!(
        orig_def.contains(classification_guard_needle),
        "classification_pending guard must appear verbatim in mem_agent_port_gate"
    );

    let admin_msg = seed_message(&su, w.ws, w.channel, w.admin, "변조 관리자").await;
    let owner_msg = seed_message(&su, w.ws, w.channel, w.owner, "변조 주인").await;
    let tm_msg = seed_message(&su, w.ws, w.channel, w.teammate, "변조 팀원").await;

    let unmarked_personal = seed_hosted_agent_with_classification(
        &su,
        w.ws,
        w.channel,
        w.admin,
        AgentClassificationSeed::PersonalUnmarked { owner: w.owner },
        "SabUnmarkedPersonal",
    )
    .await;
    grant_team_memory(&su, w.ws, unmarked_personal.agent, w.admin).await;
    let unmarked_tm_run = seed_leased_run(
        &su,
        w.ws,
        &unmarked_personal,
        w.channel,
        Some(tm_msg),
        Some(w.teammate),
        None,
        None,
        0,
        "running",
    )
    .await;

    let pending_owned = seed_hosted_agent_with_classification(
        &su,
        w.ws,
        w.channel,
        w.admin,
        AgentClassificationSeed::PendingWithOwner { owner: w.owner },
        "SabPendingOwned2",
    )
    .await;
    grant_team_memory(&su, w.ws, pending_owned.agent, w.admin).await;
    let pending_tm_run = seed_leased_run(
        &su,
        w.ws,
        &pending_owned,
        w.channel,
        Some(tm_msg),
        Some(w.teammate),
        None,
        None,
        0,
        "running",
    )
    .await;
    let pending_owner_run = seed_leased_run(
        &su,
        w.ws,
        &pending_owned,
        w.channel,
        Some(owner_msg),
        Some(w.owner),
        None,
        None,
        0,
        "running",
    )
    .await;

    let pending_unowned = seed_hosted_agent_with_classification(
        &su,
        w.ws,
        w.channel,
        w.admin,
        AgentClassificationSeed::PendingNoOwner,
        "SabPendingUnowned",
    )
    .await;
    grant_team_memory(&su, w.ws, pending_unowned.agent, w.admin).await;
    let pending_unowned_run = seed_leased_run(
        &su,
        w.ws,
        &pending_unowned,
        w.channel,
        Some(admin_msg),
        Some(w.admin),
        None,
        None,
        0,
        "running",
    )
    .await;

    // Helper: run mem_agent_port_gate as momo_app inside a rolled-back transaction with an optional mutated definition.
    let run_with_def =
        |def_override: Option<String>, job_id: i64, lease_owner: Uuid, token_id: Uuid| {
            let su = su.clone();
            let ws = w.ws;
            async move {
                let mut tx = su.begin().await.expect("tx");
                if let Some(def) = def_override {
                    sqlx::raw_sql(&def)
                        .execute(&mut *tx)
                        .await
                        .expect("apply sabotaged functiondef");
                }
                sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
                    .bind(ws.to_string())
                    .execute(&mut *tx)
                    .await
                    .expect("guc");
                sqlx::query("SET LOCAL ROLE momo_app")
                    .execute(&mut *tx)
                    .await
                    .expect("role");
                let verdict = call_mem_agent_port_gate_in_tx(
                    &mut tx,
                    Some(job_id),
                    Some(lease_owner),
                    token_id,
                    BOTH_ON,
                )
                .await
                .expect("call gate");
                tx.rollback().await.expect("rollback");
                verdict
            }
        };

    // 1) Reverting personal-agent predicate to old `personal_external_owner_id IS NOT NULL`:
    let old_pred_def = orig_def.replace(personal_predicate_needle, old_predicate_replacement);

    //    (a) Unmarked personal (`classification='personal'`, no mark) called by teammate:
    //        Real = TeammateJobClosed, Old predicate = Allowed (RED!).
    let real_unmarked = run_with_def(
        None,
        unmarked_tm_run.job_id,
        unmarked_tm_run.lease_id,
        unmarked_personal.token,
    )
    .await;
    assert_eq!(
        real_unmarked,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
    let sab_unmarked = run_with_def(
        Some(old_pred_def.clone()),
        unmarked_tm_run.job_id,
        unmarked_tm_run.lease_id,
        unmarked_personal.token,
    )
    .await;
    assert!(
        sab_unmarked.allowed,
        "reverting personal predicate must open unmarked personal agent to teammate (RED), got {sab_unmarked:?}"
    );

    //    (b) Pending + owner called by teammate:
    //        Real = TeammateJobClosed, Old predicate = no longer caught by teammate guard (ClassificationPending),
    //        and with classification guard also absent = Allowed (RED!).
    let real_pending_tm = run_with_def(
        None,
        pending_tm_run.job_id,
        pending_tm_run.lease_id,
        pending_owned.token,
    )
    .await;
    assert_eq!(
        real_pending_tm,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::TeammateJobClosed)
    );
    let sab_pending_tm_old_pred = run_with_def(
        Some(old_pred_def.clone()),
        pending_tm_run.job_id,
        pending_tm_run.lease_id,
        pending_owned.token,
    )
    .await;
    assert_ne!(
        sab_pending_tm_old_pred.code,
        AgentPortMemoryGateCode::TeammateJobClosed,
        "reverting personal predicate must stop classifying pending+owner teammate call as TeammateJobClosed"
    );
    let old_pred_and_no_class_def = old_pred_def.replace(classification_guard_needle, "NULL;");
    let sab_pending_tm_both = run_with_def(
        Some(old_pred_and_no_class_def),
        pending_tm_run.job_id,
        pending_tm_run.lease_id,
        pending_owned.token,
    )
    .await;
    assert!(
        sab_pending_tm_both.allowed,
        "old gate (old predicate + no classification guard) must open pending+owner to teammate (RED), got {sab_pending_tm_both:?}"
    );

    // 2) Removing `classification_pending` guard opens pending agents to owner and unowned callers (RED!).
    let no_class_def = orig_def.replace(classification_guard_needle, "NULL;");
    let real_pending_owner = run_with_def(
        None,
        pending_owner_run.job_id,
        pending_owner_run.lease_id,
        pending_owned.token,
    )
    .await;
    assert_eq!(
        real_pending_owner,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ClassificationPending)
    );
    let sab_pending_owner = run_with_def(
        Some(no_class_def.clone()),
        pending_owner_run.job_id,
        pending_owner_run.lease_id,
        pending_owned.token,
    )
    .await;
    assert!(
        sab_pending_owner.allowed,
        "removing classification_pending guard must open pending+owner to owner (RED), got {sab_pending_owner:?}"
    );

    let real_pending_unowned = run_with_def(
        None,
        pending_unowned_run.job_id,
        pending_unowned_run.lease_id,
        pending_unowned.token,
    )
    .await;
    assert_eq!(
        real_pending_unowned,
        AgentPortMemoryGateVerdict::refused(AgentPortMemoryGateCode::ClassificationPending)
    );
    let sab_pending_unowned = run_with_def(
        Some(no_class_def),
        pending_unowned_run.job_id,
        pending_unowned_run.lease_id,
        pending_unowned.token,
    )
    .await;
    assert!(
        sab_pending_unowned.allowed,
        "removing classification_pending guard must open pending+unowned to admin (RED), got {sab_pending_unowned:?}"
    );

    eprintln!(
        "T7430 SABOTAGE RED: unmarked_personal={:?}->{:?}, pending_tm={:?}->{:?}/{:?}, pending_owner={:?}->{:?}, pending_unowned={:?}->{:?}",
        real_unmarked.code,
        sab_unmarked.code,
        real_pending_tm.code,
        sab_pending_tm_old_pred.code,
        sab_pending_tm_both.code,
        real_pending_owner.code,
        sab_pending_owner.code,
        real_pending_unowned.code,
        sab_pending_unowned.code
    );
}
