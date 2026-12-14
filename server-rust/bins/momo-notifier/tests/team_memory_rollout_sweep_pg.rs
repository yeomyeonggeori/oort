//! DB-backed conformance for the one-time team-memory rollout notification sweep
//! (#7381 AC4 · AC6 · AC9, ADR-0196 증보 「배포 날의 자동 싣기」).
//!
//! The candidate discovery read runs on a BYPASSRLS notifier-like pool (column
//! `SELECT (workspace_id)` on `agent_team_memory_rollout`), and every write runs
//! inside `with_tenant_tx` on an RLS-bound `momo_app` pool (`ensure_write_pool_rls_bound`).
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:<port>/momo_test \
//!   cargo test -p momo-notifier --test team_memory_rollout_sweep_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `rollout_sweep_notifies_each_admin_once_skips_agentless_workspaces_and_is_idempotent` | emit notices for agentless workspace, skip rollout claim, or emit duplicates on rerun |
//! | `rollout_sweep_refuses_a_bypassrls_write_pool` | drop `ensure_write_pool_rls_bound` from `sweep_team_memory_rollout_notices` |

use momo_agent::{TEAM_MEMORY_ADMIN_NOTIFIED_EVENT, TEAM_MEMORY_NOTIF_KIND_ROLLOUT};
use momo_db::PgPool;
use momo_notifier::team_memory_rollout_sweep::sweep_team_memory_rollout_notices;
use momo_test_support::{ensure_schema_and_roles, test_lock};
use uuid::Uuid;

async fn superuser_pool() -> PgPool {
    momo_test_support::superuser_pool_with_max(4).await
}

async fn app_pool() -> PgPool {
    momo_test_support::role_pool_with_max("momo_app", "momo_app_dev_pw", 4).await
}

async fn notifier_pool() -> PgPool {
    momo_test_support::role_pool_with_max("momo_notifier", "momo_notifier_dev_pw", 4).await
}

async fn seed_workspace(su: &PgPool, prefix: &str) -> Uuid {
    let ws = Uuid::new_v4();
    let slug = format!("{prefix}-{}", &ws.simple().to_string()[..10]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(&slug)
        .execute(su)
        .await
        .expect("seed workspace");
    ws
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, prefix: &str) -> Uuid {
    let id = Uuid::new_v4();
    let tag = &id.simple().to_string()[..8];
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(format!("{prefix} {tag}"))
    .bind(format!("{prefix}-{tag}"))
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace membership");
    id
}

async fn seed_agent(su: &PgPool, ws: Uuid, admin_id: Uuid, prefix: &str) -> Uuid {
    let id = Uuid::new_v4();
    let tag = &id.simple().to_string()[..8];
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(format!("{prefix} {tag}"))
    .bind(format!("{prefix}-{tag}"))
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, config, owner_human_id, \
            max_concurrent_runs, max_run_steps, invocation_scope, subscription_harness, \
            uses_owner_key, personal_agent, classification, classification_status, \
            classification_source, registered_by_member_id, co_managing_owner_id, classified_at) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', '{}'::jsonb, $3, \
                 2, 50, 'workspace', NULL, \
                 false, false, 'team', 'classified', \
                 'team_registration', $3, NULL, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(admin_id)
    .execute(su)
    .await
    .expect("seed agent");
    id
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB + momo_app role"]
async fn rollout_sweep_notifies_each_admin_once_skips_agentless_workspaces_and_is_idempotent() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = app_pool().await;
    let notifier = notifier_pool().await;

    // Workspace A: 2 active admins (owner + admin), 1 ordinary member, 1 active agent.
    let ws_a = seed_workspace(&su, "tmr-a").await;
    let admin1 = seed_human(&su, ws_a, "owner", "owner").await;
    let admin2 = seed_human(&su, ws_a, "admin", "admin").await;
    let member = seed_human(&su, ws_a, "member", "member").await;
    let _agent = seed_agent(&su, ws_a, admin1, "bot-a").await;

    // Workspace B: 1 active admin, 0 agents.
    let ws_b = seed_workspace(&su, "tmr-b").await;
    let _admin_b = seed_human(&su, ws_b, "owner", "owner-b").await;

    // First sweep: read_pool = momo_notifier (BYPASSRLS col-select only), write_pool = momo_app (RLS-bound).
    // Workspace A admins each get exactly 1 rollout notice; member gets 0; workspace B gets 0.
    let first = sweep_team_memory_rollout_notices(&notifier, &app, 500)
        .await
        .expect("first rollout sweep");
    assert!(first.workspaces >= 1);
    assert!(first.notified >= 2);

    for (label, ws, recipient, expected) in [
        ("ws_a owner", ws_a, admin1, 1_i64),
        ("ws_a admin", ws_a, admin2, 1_i64),
        ("ws_a ordinary member", ws_a, member, 0_i64),
    ] {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM agent_team_memory_notification \
              WHERE workspace_id = $1 AND recipient_member_id = $2 AND kind = $3",
        )
        .bind(ws)
        .bind(recipient)
        .bind(TEAM_MEMORY_NOTIF_KIND_ROLLOUT)
        .fetch_one(&su)
        .await
        .expect("count rollout notices");
        assert_eq!(count, expected, "{label} after first sweep");
    }

    let ws_b_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_team_memory_notification WHERE workspace_id = $1",
    )
    .bind(ws_b)
    .fetch_one(&su)
    .await
    .expect("count ws_b notices");
    assert_eq!(
        ws_b_count, 0,
        "workspace with zero agents must receive 0 rollout notices"
    );

    // One personal-channel broadcast outbox row per notified admin.
    let outbox_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload #>> '{data,type}' = $2",
    )
    .bind(ws_a)
    .bind(TEAM_MEMORY_ADMIN_NOTIFIED_EVENT)
    .fetch_one(&su)
    .await
    .expect("count outbox frames");
    assert_eq!(outbox_count, 2, "one broadcast frame per notified admin");

    // Second sweep (redeploy / worker restart): 0 additional notices anywhere.
    let second = sweep_team_memory_rollout_notices(&notifier, &app, 500)
        .await
        .expect("second rollout sweep");
    assert_eq!(second.notified, 0, "second sweep must notify 0 admins");

    let ws_a_total: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_team_memory_notification WHERE workspace_id = $1",
    )
    .bind(ws_a)
    .fetch_one(&su)
    .await
    .expect("count ws_a total");
    assert_eq!(
        ws_a_total, 2,
        "ws_a notice count must remain 2 after second sweep"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB + momo_app role"]
async fn rollout_sweep_refuses_a_bypassrls_write_pool() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let notifier = notifier_pool().await;

    let refused = sweep_team_memory_rollout_notices(&notifier, &notifier, 100).await;
    assert!(
        refused.is_err(),
        "rollout sweep must refuse a BYPASSRLS write pool"
    );

    // Direct write attempt by momo_notifier to either rollout table must also fail at PG ACL level.
    let direct_insert = sqlx::query(
        "INSERT INTO agent_team_memory_rollout (workspace_id, notified_admin_count) VALUES ($1, 0)",
    )
    .bind(Uuid::new_v4())
    .execute(&notifier)
    .await;
    assert!(
        direct_insert.is_err(),
        "momo_notifier must have zero write privileges on agent_team_memory_rollout"
    );
}
