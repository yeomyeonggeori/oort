//! DB-backed conformance for the mention re-notification retention sweep
//! (#7508 A1, ADR-0199 증보 3 R5: `retain_until < now()` cleanup via two-pool
//! pattern — column-scoped SELECT on `momo_notifier`, RLS-bound DELETE on
//! `momo_app`, zero BYPASSRLS writes, source `message`/`inbox_item`/`read_state`
//! untouched).
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -j 4 -p momo-notifier --test mention_renotify_retention_conformance_pg \
//!   -- --ignored --test-threads=1
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `sweep_deletes_only_rows_past_retain_until_and_preserves_24h_to_7d_rows` | sweep on `expires_at` instead of `retain_until`, or delete source rows |
//! | `a_write_pool_that_bypasses_rls_is_refused` | drop `ensure_write_pool_rls_bound` |
//! | `a_second_run_is_idempotent` | double-count or fail when zero expired rows remain |

use momo_db::PgPool;
use momo_notifier::mention_renotify_retention_sweep::sweep_expired_mention_renotify_requests;
use momo_test_support::{ensure_schema_and_roles, test_lock};
use uuid::Uuid;

async fn superuser_pool() -> PgPool {
    momo_test_support::superuser_pool_with_max(4).await
}

async fn app_pool() -> PgPool {
    momo_test_support::role_pool_with_max("momo_app", "momo_app_dev_pw", 4).await
}

struct Seeded {
    workspace: Uuid,
    expired_msg: Uuid,
    past_display_within_retain_msg: Uuid,
    fresh_msg: Uuid,
}

async fn seed(su: &PgPool) -> Seeded {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("renotify-ret-{workspace}"))
        .execute(su)
        .await
        .unwrap();

    let mut members = Vec::new();
    for handle in ["sender", "target"] {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'human', $3, $3)",
        )
        .bind(id)
        .bind(workspace)
        .bind(format!("{handle}-{}", &id.simple().to_string()[..6]))
        .execute(su)
        .await
        .unwrap();
        members.push(id);
    }
    let (sender, target) = (members[0], members[1]);

    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public', $3, $4)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(format!("c-{}", &channel.simple().to_string()[..8]))
    .bind(sender)
    .execute(su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .unwrap();
    for m in &members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(workspace)
        .bind(channel)
        .bind(m)
        .execute(su)
        .await
        .unwrap();
    }

    let insert_req = async |age_interval: &str| -> Uuid {
        let seq: i64 = sqlx::query_scalar(
            "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
        )
        .bind(channel)
        .fetch_one(su)
        .await
        .unwrap();
        let msg_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
             VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', 'ping')",
        )
        .bind(msg_id)
        .bind(workspace)
        .bind(channel)
        .bind(seq)
        .bind(sender)
        .execute(su)
        .await
        .unwrap();
        sqlx::query(&format!(
            "INSERT INTO mention_renotify_request \
               (workspace_id, channel_id, message_id, requester_member_id, target_member_id, \
                client_request_id, created_at, expires_at, retain_until) \
             VALUES ($1, $2, $3, $4, $5, $6, \
                     now() - interval '{age_interval}', \
                     now() - interval '{age_interval}' + interval '24 hours', \
                     now() - interval '{age_interval}' + interval '7 days')"
        ))
        .bind(workspace)
        .bind(channel)
        .bind(msg_id)
        .bind(sender)
        .bind(target)
        .bind(Uuid::new_v4())
        .execute(su)
        .await
        .unwrap();
        msg_id
    };

    // > 7 days old -> retain_until < now() (must be deleted).
    let expired_msg = insert_req("8 days").await;
    // 2 days old -> display window (24h) expired, retain_until (7d) still active (must be KEPT).
    let past_display_within_retain_msg = insert_req("2 days").await;
    // 1 hour old -> both display and retain active (must be KEPT).
    let fresh_msg = insert_req("1 hour").await;

    Seeded {
        workspace,
        expired_msg,
        past_display_within_retain_msg,
        fresh_msg,
    }
}

#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn sweep_deletes_only_rows_past_retain_until_and_preserves_24h_to_7d_rows() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = app_pool().await;
    let s = seed(&su).await;

    let stats = sweep_expired_mention_renotify_requests(&su, &app, 100)
        .await
        .expect("sweep");
    assert!(stats.deleted >= 1);

    let remaining: Vec<Uuid> = sqlx::query_scalar(
        "SELECT message_id FROM mention_renotify_request WHERE workspace_id = $1 ORDER BY message_id",
    )
    .bind(s.workspace)
    .fetch_all(&su)
    .await
    .unwrap();
    assert!(
        !remaining.contains(&s.expired_msg),
        "expired row must be deleted"
    );
    assert!(
        remaining.contains(&s.past_display_within_retain_msg),
        "24h..7d row must be retained to block duplicate requests"
    );
    assert!(
        remaining.contains(&s.fresh_msg),
        "fresh row must be retained"
    );

    // Source messages must stay untouched.
    let msg_count: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1")
        .bind(s.workspace)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(msg_count, 3);
}

#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn a_write_pool_that_bypasses_rls_is_refused() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let refused = sweep_expired_mention_renotify_requests(&su, &su, 100).await;
    assert!(refused.is_err(), "BYPASSRLS write pool must be refused");
}

#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn a_second_run_is_idempotent() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = app_pool().await;
    let _ = seed(&su).await;

    sweep_expired_mention_renotify_requests(&su, &app, 100)
        .await
        .expect("first");
    let again = sweep_expired_mention_renotify_requests(&su, &app, 100)
        .await
        .expect("second");
    assert_eq!(again.deleted, 0);
}
