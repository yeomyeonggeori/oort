//! #7104 — ADR-0229 D3 읽는 단계 × 에이전트 간 부름(A2A): the managed worker's
//! `route_a2a_mentions_in_tx` (the only producer that turns an agent's `@부름` into a run) gives a
//! team-classified external connection **no run and no job** at ③ or ①, with the audited reason
//! `hosted_delivery_not_enabled`; the same reply delegates to a plain managed agent (positive
//! control, so the zero is the gate and not a missed parse or a missing source run). The agent's
//! call itself follows the connection's floor on the Agent Port: ③ reads it, ① does not; the inbox
//! references it at neither (the worker's answer spine projects no inbox reference), and there is
//! no job to claim. A personal external
//! connection, an `owner_only` agent and a connector agent get zero under their own reasons.
//!
//! | target of agent A's call | tier | run · job | audited reason |
//! |---|---|---|---|
//! | plain managed agent C | — | 1 · 1 (positive control) | — (`agent.mention.queued`) |
//! | external connection B (team) | ③ · ① | 0 · 0 | `hosted_delivery_not_enabled` |
//! | B as a personal external connection | — | 0 · 0 | `personal_external_non_owner` |
//! | `owner_only` agent D | — | 0 · 0 | `owner_only_non_owner` |
//! | connector agent E | — | 0 · 0 | `connector_owner_non_owner` |
use super::read_tier_6996::seed_message_6996;
use super::read_tier_7085::{inbox_messages_7085, page_7085, set_tier_7085, start_server_7085};
use super::*;

use chrono::{DateTime, Utc};
use momo_agent::teammate_call::SKIP_PERSONAL_EXTERNAL_NON_OWNER;
use momo_agent::{A2aLimits, SKIP_CONNECTOR_OWNER_NON_OWNER, SKIP_OWNER_ONLY_NON_OWNER};
use momo_agent_worker::a2a::{route_a2a_mentions_in_tx, A2aRouting, A2aSend};
use momo_messaging::{send_thread_notice_in_tx, NewMessage};

/// A plain managed agent in `home` (no hosted connection): the kind the worker runs and delegates to.
pub(super) async fn seed_managed_agent_7104(
    su: &PgPool,
    f: &Fixture,
    label: &str,
) -> (Uuid, String) {
    let agent = Uuid::new_v4();
    let handle = format!("{label}7104-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'agent',$3,$3)",
    )
    .bind(agent)
    .bind(f.workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed managed agent member");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, max_concurrent_runs, \
                           max_run_steps, owner_human_id) \
         VALUES($1,$2,'managed-agent','https://managed.invalid/v1',4,50,$3)",
    )
    .bind(agent)
    .bind(f.workspace)
    .bind(f.owner.id)
    .execute(su)
    .await
    .expect("seed managed agent row");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
    )
    .bind(f.workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed managed agent membership");
    join(su, f.workspace, f.home, agent).await;
    (agent, handle)
}

/// Agent A's reply in `home` and the worker's A2A pass over it, in one tenant transaction — what
/// `AgentWorker::commit_turn` does after a succeeded turn.
async fn route_7104(
    su: &PgPool,
    f: &Fixture,
    author: Uuid,
    source_run: Uuid,
    body: &str,
    gateway_enabled: bool,
) -> (Uuid, A2aRouting) {
    let mut tx = su.begin().await.expect("begin");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(f.workspace.to_string())
        .execute(&mut *tx)
        .await
        .expect("tenant GUC");
    // The worker writes its answer on this spine (`commit_turn`), which projects no inbox reference.
    let reply = send_thread_notice_in_tx(
        &mut tx,
        f.workspace,
        NewMessage::text(f.home, author, body.to_string()),
    )
    .await
    .expect("agent A's reply");
    let routing = route_a2a_mentions_in_tx(
        &mut tx,
        A2aSend {
            workspace_id: f.workspace,
            channel_id: f.home,
            message_id: reply.message.id,
            message_seq: reply.message.seq,
            root_id: reply.message.root_id,
            author_agent_member_id: author,
            source_run_id: source_run,
            body,
            hlc_ts: reply.message.hlc_ts,
            gateway_enabled,
            context_max_messages: 20,
            limits: A2aLimits::default(),
        },
    )
    .await
    .expect("the worker's A2A pass");
    tx.commit().await.expect("commit");
    (reply.message.id, routing)
}

/// `(runs, jobs)` of `agent`.
async fn work_of_7104(su: &PgPool, f: &Fixture, agent: Uuid) -> (i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2), \
                (SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job' \
                    AND partition_key = $2)",
    )
    .bind(f.workspace)
    .bind(agent)
    .fetch_one(su)
    .await
    .expect("count the agent's runs and jobs")
}

/// The audited skip reasons for `agent` on `message`.
async fn skip_reasons_7104(su: &PgPool, f: &Fixture, message: Uuid, agent: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT detail->>'reason' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent.mention.skipped' \
            AND detail->>'message_id' = upper($2::uuid::text) \
            AND detail->>'agent_member_id' = upper($3::uuid::text)",
    )
    .bind(f.workspace)
    .bind(message)
    .bind(agent)
    .fetch_all(su)
    .await
    .expect("read the skip reasons")
}

/// One call by A naming `target` and C: `target` gets nothing and is skipped under `reason`, C gets
/// exactly one run and one job from the same pass.
async fn assert_zero_7104(
    su: &PgPool,
    f: &Fixture,
    (author, source_run): (Uuid, Uuid),
    (target, target_handle): (Uuid, &str),
    (control, control_handle): (Uuid, &str),
    reason: &str,
    gateway_enabled: bool,
) -> Uuid {
    let before = work_of_7104(su, f, target).await;
    let control_before = work_of_7104(su, f, control).await;
    let body = format!("@{target_handle} @{control_handle} 이것 좀 같이 봐 줘");
    let (reply, routing) = route_7104(su, f, author, source_run, &body, gateway_enabled).await;
    assert_eq!(
        work_of_7104(su, f, target).await,
        before,
        "{reason}: no run, no job"
    );
    assert!(
        routing
            .delegated
            .iter()
            .all(|d| d.agent_member_id != target),
        "{reason}: {routing:?}"
    );
    assert_eq!(
        skip_reasons_7104(su, f, reply, target).await,
        vec![reason.to_string()],
        "the gate that held"
    );
    let delegated: Vec<_> = routing
        .delegated
        .iter()
        .filter(|d| d.agent_member_id == control)
        .collect();
    assert_eq!(delegated.len(), 1, "positive control: {routing:?}");
    assert_eq!(
        work_of_7104(su, f, control).await,
        (control_before.0 + 1, control_before.1 + 1),
        "positive control: the same pass made C's run and job"
    );
    reply
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7104)"]
async fn an_agents_call_gives_an_external_connection_no_job_at_any_tier_7104() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let ws = f.workspace;
    // B: the fixture's hosted agent, explicitly a team external connection.
    sqlx::query(
        "UPDATE agent SET classification = 'team', classification_status = 'classified', \
                classification_source = 'team_registration', classified_at = now(), \
                classification_pending_reason = NULL \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(f.agent)
    .execute(&su)
    .await
    .expect("make B a team external connection");
    let (author, _) = seed_managed_agent_7104(&su, &f, "a").await;
    let (control, control_handle) = seed_managed_agent_7104(&su, &f, "c").await;
    // A's turn: a person called A, and A's run is what the worker is committing.
    let approved_at: DateTime<Utc> = sqlx::query_scalar("SELECT now() - interval '30 minutes'")
        .fetch_one(&su)
        .await
        .unwrap();
    let call =
        seed_message_6996(&su, ws, f.home, f.owner.id, approved_at, None, Some(author)).await;
    sqlx::query(
        "UPDATE channel_seq SET last_seq = GREATEST(last_seq, \
            (SELECT COALESCE(max(seq), 0) FROM message m WHERE m.channel_id = channel_seq.channel_id)) \
          WHERE workspace_id = $1",
    )
    .bind(ws)
    .execute(&su)
    .await
    .expect("bring the channel counter up to the seeded row");
    let source_run: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id, \
            status, idempotency_key) \
         VALUES ($1, $2, $3, $4, 'running', 'mention:' || $4::text || ':' || $2::text) RETURNING id",
    )
    .bind(ws)
    .bind(author)
    .bind(f.home)
    .bind(call)
    .fetch_one(&su)
    .await
    .expect("A's running turn");
    let a = (author, source_run);
    let c = (control, control_handle.as_str());
    let b = (f.agent, f.agent_handle.as_str());
    let off = start_server_7085(momo_app_pool().await, false).await;
    let client = reqwest::Client::new();

    // ③ — B is called by A: nothing for B, while the call itself is in B's page and inbox.
    set_tier_7085(&su, &f, "history", approved_at).await;
    let wide = assert_zero_7104(&su, &f, a, b, c, "hosted_delivery_not_enabled", false).await;
    assert!(
        page_7085(&client, &off, &f).await.contains(&wide),
        "③: A's call is in B's conversation (positive control)"
    );
    // The inbox: a person's plain message is referenced at ③ (positive control); the worker's answer
    // is not, at any tier — its spine projects no `message` reference.
    let human = send(&client, &off, &f, &f.owner.jwt, f.home, "점심 메뉴요").await;
    let human = Uuid::parse_str(human["id"].as_str().unwrap()).unwrap();
    let inbox = inbox_messages_7085(&client, &off, &f).await;
    assert!(inbox.contains(&human), "③: the inbox read works: {inbox:?}");
    assert!(
        !inbox.contains(&wide),
        "③: no reference to A's call: {inbox:?}"
    );

    // ① — the same call again (REST gateway mode this time): still nothing for B, and neither call
    // is in the conversation or the inbox (an agent's call is not a valid call).
    set_tier_7085(&su, &f, "mention_thread", approved_at).await;
    let narrow = assert_zero_7104(&su, &f, a, b, c, "hosted_delivery_not_enabled", true).await;
    let page = page_7085(&client, &off, &f).await;
    assert!(
        !page.contains(&wide) && !page.contains(&narrow),
        "①: no agent call in the conversation: {page:?}"
    );
    let inbox = inbox_messages_7085(&client, &off, &f).await;
    assert!(
        !inbox.contains(&wide) && !inbox.contains(&narrow),
        "①: no agent call referenced in the inbox: {inbox:?}"
    );
    let claimed = tool(&client, &off, &f.bearer, "oort_jobs_claim", json!({})).await;
    let jobs = claimed["result"]["structuredContent"]["jobs"]
        .as_array()
        .unwrap_or_else(|| panic!("jobs: {claimed}"));
    assert!(jobs.is_empty(), "no job for B to claim: {claimed}");

    // The three targets the human path already refuses to an agent caller.
    sqlx::query(
        "UPDATE agent SET classification = 'personal', classification_status = 'classified', \
                classification_source = 'self_registration', classified_at = now(), \
                classification_pending_reason = NULL, invocation_scope = 'workspace', \
                personal_external_owner_id = owner_human_id \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(f.agent)
    .execute(&su)
    .await
    .expect("make B a personal external connection");
    assert_zero_7104(&su, &f, a, b, c, SKIP_PERSONAL_EXTERNAL_NON_OWNER, false).await;

    let (owner_only, owner_only_handle) = seed_managed_agent_7104(&su, &f, "d").await;
    sqlx::query(
        "UPDATE agent SET invocation_scope = 'owner_only', uses_owner_key = true, \
                classification = 'personal', classification_status = 'classified', \
                classification_source = 'legacy_assigned_key', classified_at = now(), \
                classification_pending_reason = NULL \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(owner_only)
    .execute(&su)
    .await
    .expect("make D owner_only");
    let d = (owner_only, owner_only_handle.as_str());
    assert_zero_7104(&su, &f, a, d, c, SKIP_OWNER_ONLY_NON_OWNER, false).await;

    let (connector, connector_handle) = seed_managed_agent_7104(&su, &f, "e").await;
    sqlx::query(
        "UPDATE agent SET connector_owner_human_id = owner_human_id \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(connector)
    .execute(&su)
    .await
    .expect("make E a connector agent");
    let e = (connector, connector_handle.as_str());
    assert_zero_7104(&su, &f, a, e, c, SKIP_CONNECTOR_OWNER_NON_OWNER, false).await;
}
