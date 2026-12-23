//! Conformance suite for #7757 (발5 · 팀 구독의 차례 — 로그인과 요청자별 제한 · 시작 직전 재검사 · 재연결).
//!
//! Covers ADR-0228 D3 「구독의 차례」 · 「상한과 끄는 값」 · 「로9 · 구독 차례」.
//!
//! Run against an isolated migrated PostgreSQL 18 + pgvector instance:
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/momo_7757 \
//!   cargo test -p momo-server --test team_subscription_turns_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | acceptance covered | sabotage that makes it red |
//! |---|---|---|
//! | `team_subscription_lockdown_blocks_match_across_three_files` (no DB) | RLS · 역할 잠금 동기화 | drift `team-subscription-turns-lockdown` between migration 288 and bootstrap role SQL |
//! | `ac1_and_ac2_concurrency_turn_sharing_same_login_20_limit_and_other_login_isolation` | AC1 · AC2 | raise/drop default 1/20, skip concurrency wait filter, or stop sharing counts across same-login agents |
//! | `ac3_admin_policy_update_zero_block_role_auth_and_zero_vault_or_reservation` | AC3 | allow non-admin policy edit, ignore 0 block, or write vault/amount reservation rows |
//! | `ac4_waiting_turn_pre_execution_recheck_blocks_departed_lost_permission_and_archived_agent` | AC4 | remove `if !facts.requester_eligible` in `decide_pre_execution` (departure test turns red) |
//! | `ac5_login_owner_departure_or_suspension_stops_runs_notifies_admins_and_reconnect_reopens` | AC5 | drop departure/suspend stop hook, omit admin notification, or fail to reopen after reconnect |
//! | `ac6_personal_subscription_and_personal_agents_are_never_limited` | AC6 | apply team subscription turn limits to a classified personal agent |
//! | `n8096_a_person_who_only_replied_never_spends_a_team_subscription_through_an_agent` | #8096 N5 | read the first person instead of `on_behalf_of_member_id` in the A2A subscription gate, or fill that column for a thread reply |
//! | `rls_and_role_lockdown_enforced_across_workspaces` | 테넌트 격리 | drop FORCE RLS or `ws_isolation` on any of the 4 new tables |

mod common;

use common::{
    login, serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD,
};
use momo_agent::team_subscription::{
    on_member_unavailable_for_team_subscriptions_in_tx,
    recheck_and_acquire_team_subscription_turn_in_tx, record_login_reconnected_in_tx,
    TeamSubscriptionCancelReason, TeamSubscriptionDepartureReason, TeamSubscriptionStartVerdict,
    SKIP_TEAM_SUBSCRIPTION_HOURLY_LIMIT, SKIP_TEAM_SUBSCRIPTION_LIMIT_ZERO,
    SKIP_TEAM_SUBSCRIPTION_LOGIN_UNAVAILABLE, SKIP_TEAM_SUBSCRIPTION_SIGNAL_UNSUPPORTED,
};
use momo_db::sqlx;
use momo_db::tenant::with_tenant_tx;
use momo_db::PgPool;
use momo_messaging::{send_message_in_tx, MessageType, NewMessage};
use momo_outbox::claim_agent_job_batch;
use momo_server::config::RateLimitConfig;
use momo_server::routes::webhook_ingress::{
    signal_run_in_tx, SignalDispatchRuntime, SignalMessageContext,
};
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool, test_lock,
};
use momo_webhook::{
    AddressGateState, AutomationStage, IngressStatus, RemainingChecks, SignalAddress,
};
use serde_json::{json, Value};
use std::path::Path;
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Static no-DB guard (runs in default `cargo test`)
// ---------------------------------------------------------------------------

#[test]
fn team_subscription_lockdown_blocks_match_across_three_files() {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let begin = "-- BEGIN team-subscription-turns-lockdown";
    let end = "-- END team-subscription-turns-lockdown";
    let extract = |relative: &str| -> (String, String) {
        let full = std::fs::read_to_string(repo_root.join(relative))
            .unwrap_or_else(|e| panic!("read {relative}: {e}"));
        let start = full
            .find(begin)
            .unwrap_or_else(|| panic!("{relative}: missing {begin}"));
        let stop = full[start..]
            .find(end)
            .map(|off| start + off + end.len())
            .unwrap_or_else(|| panic!("{relative}: missing {end}"));
        let slice = full[start..stop].to_string();
        (full, slice)
    };
    let (_, mig) = extract("server/Migrations/290_team_subscription_turns.sql");
    let (dev_full, dev) = extract("infra/rust/sql/bootstrap_roles.sql");
    let (rt_full, rt) = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    let (dev_in_full, dev_in) = extract("infra/rust/sql/roles/dev/bootstrap.sql.in");
    let (rt_in_full, rt_in) = extract("infra/rust/sql/roles/runtime/bootstrap.sql.in");
    assert_eq!(
        mig, dev,
        "migration 288 and bootstrap_roles.sql lockdown must match"
    );
    assert_eq!(
        mig, rt,
        "migration 288 and bootstrap_runtime_roles.sql lockdown must match"
    );
    assert_eq!(
        mig, dev_in,
        "migration 288 and roles/dev/bootstrap.sql.in lockdown must match"
    );
    assert_eq!(
        mig, rt_in,
        "migration 288 and roles/runtime/bootstrap.sql.in lockdown must match"
    );
    for (name, full) in [
        ("bootstrap_roles.sql", &dev_full),
        ("bootstrap_runtime_roles.sql", &rt_full),
        ("roles/dev/bootstrap.sql.in", &dev_in_full),
        ("roles/runtime/bootstrap.sql.in", &rt_in_full),
    ] {
        let broad = full
            .rfind("ON ALL TABLES IN SCHEMA public")
            .expect("broad ALL TABLES grant");
        let lock = full.find(begin).expect("lockdown marker");
        assert!(
            lock > broad,
            "{name}: team-subscription-turns-lockdown must appear after every ALL TABLES grant"
        );
    }
    for table in [
        "team_subscription_turn_policy",
        "team_subscription_login_state",
        "team_subscription_turn",
        "team_subscription_admin_notification",
    ] {
        assert!(mig.contains(table), "lockdown must cover {table}");
    }

    // #7797: `prod_role_conformance_pg` reads the expected least-privilege posture from
    // `lockdown_tables.d/team-subscription-turns-lockdown.txt`; keep it in lockstep with
    // `team-subscription-turns-lockdown` and forbid DELETE / relay / notifier / worker-admin grants.
    let spec = std::fs::read_to_string(repo_root.join(
        "server-rust/bins/momo-notifier/tests/lockdown_tables.d/team-subscription-turns-lockdown.txt",
    ))
    .expect("read team-subscription-turns-lockdown.txt");
    for needle in [
        "team_subscription_turn_policy",
        "team_subscription_login_state",
        "team_subscription_turn",
        "team_subscription_admin_notification",
        "allow team_subscription_turn_policy momo_app SELECT,INSERT,UPDATE",
        "allow team_subscription_turn_policy momo_worker SELECT",
        "allow team_subscription_login_state momo_app SELECT,INSERT,UPDATE",
        "allow team_subscription_login_state momo_worker SELECT",
        "allow team_subscription_turn momo_app SELECT,INSERT,UPDATE",
        "allow team_subscription_turn momo_worker SELECT,INSERT,UPDATE",
        "allow team_subscription_admin_notification momo_app SELECT,INSERT,UPDATE",
    ] {
        assert!(
            spec.lines().any(|line| line.trim() == needle),
            "lockdown_tables.d/team-subscription-turns-lockdown.txt missing `{needle}`"
        );
    }
    let active_rules: Vec<&str> = spec
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .collect();
    for forbidden in [
        "DELETE",
        "momo_relay",
        "momo_notifier",
        "team_subscription_admin_notification momo_worker",
    ] {
        assert!(
            !active_rules.iter().any(|line| line.contains(forbidden)),
            "lockdown_tables.d/team-subscription-turns-lockdown.txt must not grant `{forbidden}`"
        );
    }
}

// ---------------------------------------------------------------------------
// PG test helpers
// ---------------------------------------------------------------------------

fn app_state(app_pool: PgPool) -> AppState {
    AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_rate_limit(RateLimitConfig {
        per_ip_limit: 0,
        claim_per_ip_limit: 0,
        ..RateLimitConfig::default()
    })
    .with_team_agent_archive_enabled(true)
}

async fn seed_workspace(su: &PgPool, tag: &str) -> Uuid {
    let ws = Uuid::new_v4();
    let slug = format!("p7757-{tag}-{}", &ws.simple().to_string()[..8]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(&slug)
        .execute(su)
        .await
        .expect("seed workspace");
    ws
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, name: &str) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let short = &id.simple().to_string()[..8];
    let email = format!("{name}-{short}@example.test");
    let handle = format!("{name}_{short}");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, handle, display_name, status) \
         VALUES ($1, $2, 'human', $3, $4, 'active')",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .bind(name)
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, password_hash, email_verified) \
         VALUES ($1, $2, $3, momo_password_hash($4), true)",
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
    .expect("seed workspace membership");
    (id, email)
}

async fn seed_channel(su: &PgPool, ws: Uuid, creator: Uuid, members: &[Uuid]) -> Uuid {
    let ch = Uuid::new_v4();
    let slug = format!("ch-{}", &ch.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public'::channel_kind, $3, $4)",
    )
    .bind(ch)
    .bind(ws)
    .bind(&slug)
    .bind(creator)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch)
        .bind(ws)
        .execute(su)
        .await
        .expect("seed channel_seq");
    for member in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member'::membership_role) ON CONFLICT DO NOTHING",
        )
        .bind(ws)
        .bind(ch)
        .bind(member)
        .execute(su)
        .await
        .expect("seed channel membership");
    }
    ch
}

async fn seed_team_subscription_agent(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    owner: Uuid,
    handle: &str,
    model_provider: Option<&str>,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, handle, display_name, status) \
         VALUES ($1, $2, 'agent', $3, $3, 'active')",
    )
    .bind(id)
    .bind(ws)
    .bind(handle)
    .execute(su)
    .await
    .expect("seed team agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, model_source, base_url, owner_human_id, \
                            invocation_scope, classification, classification_status, classification_source, \
                            classified_at, registered_by_member_id) \
         VALUES ($1, $2, 'hermes-agent', 'agent', 'https://cohosted-agent.invalid/v1', $3, \
                 'workspace', 'team', 'classified', 'team_registration', now(), $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed team agent row");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed agent workspace membership");
    sqlx::query(
        "INSERT INTO agent_profile (workspace_id, agent_member_id, instructions, paused, updated_by) \
         VALUES ($1, $2, '', false, $3)",
    )
    .bind(ws)
    .bind(id)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent profile");
    if let Some(provider) = model_provider {
        sqlx::query(
            "INSERT INTO agent_provider_pin \
               (agent_member_id, workspace_id, kind, pinned_by, model_provider, model_id) \
             VALUES ($1, $2, 'operator_env', $3, $4, 'sub-model')",
        )
        .bind(id)
        .bind(ws)
        .bind(owner)
        .bind(provider)
        .execute(su)
        .await
        .expect("seed operator_env pin with provider");
    } else {
        sqlx::query(
            "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, pinned_by) \
             VALUES ($1, $2, 'operator_env', $3)",
        )
        .bind(id)
        .bind(ws)
        .bind(owner)
        .execute(su)
        .await
        .expect("seed operator_env pin");
    }
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(channel)
    .bind(id)
    .execute(su)
    .await
    .expect("seat agent in channel");
    id
}

async fn send_mention(
    http: &reqwest::Client,
    base: &str,
    bearer: &str,
    ws: Uuid,
    ch: Uuid,
    handle: &str,
    text: &str,
) -> Value {
    let resp = http
        .post(format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"))
        .bearer_auth(bearer)
        .json(&json!({
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{handle} {text}"),
        }))
        .send()
        .await
        .expect("send mention");
    assert_eq!(resp.status(), 201);
    resp.json().await.expect("message json")
}

async fn latest_run_for(su: &PgPool, ws: Uuid, agent: Uuid) -> Option<Uuid> {
    sqlx::query_scalar(
        "SELECT id FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2 \
          ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(ws)
    .bind(agent)
    .fetch_optional(su)
    .await
    .expect("latest run")
}

async fn run_count(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM agent_run WHERE workspace_id = $1")
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("run count")
}

async fn finish_run(su: &PgPool, ws: Uuid, run_id: Uuid) {
    with_tenant_tx(su, ws, move |conn| {
        Box::pin(async move {
            let ok = momo_agent::finish_run_in_tx(conn, run_id, true, &json!({}), None).await?;
            assert!(ok, "finish run {run_id}");
            sqlx::query(
                "UPDATE outbox SET status = 'done', processed_at = now() \
                  WHERE workspace_id = $1 AND kind = 'agent_job' \
                    AND lower(payload->>'run_id') = $2",
            )
            .bind(ws)
            .bind(run_id.to_string().to_lowercase())
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect("finish run tx");
}

// ---------------------------------------------------------------------------
// AC1 & AC2: default 1 concurrent / 20 hourly, waiting turn promoted on free,
// two team agents on same login share count, other teammate & other login unaffected
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18+pgvector DB"]
async fn ac1_and_ac2_concurrency_turn_sharing_same_login_20_limit_and_other_login_isolation() {
    let _guard = test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let worker = momo_worker_pool().await;
    // Retire unrelated pending jobs from earlier tests in the shared DB.
    sqlx::query("UPDATE outbox SET status = 'done' WHERE kind = 'agent_job' AND status IN ('pending','processing')")
        .execute(&su)
        .await
        .expect("clear stale jobs");

    let base = serve_state_with_connect_info(app_state(app.clone())).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac12").await;
    let (owner, _) = seed_human(&su, ws, "owner", "owner").await;
    let (alice, alice_email) = seed_human(&su, ws, "member", "alice").await;
    let (bob, bob_email) = seed_human(&su, ws, "member", "bob").await;
    let ch = seed_channel(&su, ws, owner, &[owner, alice, bob]).await;

    // Two team agents sharing login `operator_env:openai-codex` + one on `operator_env:anthropic`.
    let a1 =
        seed_team_subscription_agent(&su, ws, ch, owner, "codex_a", Some("openai-codex")).await;
    let a2 =
        seed_team_subscription_agent(&su, ws, ch, owner, "codex_b", Some("openai-codex")).await;
    let a3 = seed_team_subscription_agent(&su, ws, ch, owner, "claude_c", Some("anthropic")).await;

    let alice_tok = login(&http, &base, ws, &alice_email).await;
    let bob_tok = login(&http, &base, ws, &bob_email).await;

    // 1. Alice sends 1st request to a1 -> claimed & acquired (`running`).
    send_mention(&http, &base, &alice_tok, ws, ch, "codex_a", "turn-1").await;
    let run1 = latest_run_for(&su, ws, a1).await.expect("run1");
    let claimed1 = claim_agent_job_batch(&worker, 10, 300)
        .await
        .expect("claim1");
    assert_eq!(claimed1.len(), 1);
    let v1 = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn, ws, run1,
        ))
    })
    .await
    .expect("acquire run1");
    assert_eq!(v1, TeamSubscriptionStartVerdict::Acquired);

    // 2. While run1 is running, Alice sends 2nd request to a2 (same login) -> waits!
    send_mention(&http, &base, &alice_tok, ws, ch, "codex_b", "turn-2").await;
    let run2 = latest_run_for(&su, ws, a2).await.expect("run2");
    let v2_busy = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn, ws, run2,
        ))
    })
    .await
    .expect("recheck run2 while busy");
    assert_eq!(v2_busy, TeamSubscriptionStartVerdict::Wait);
    let claimed_while_busy = claim_agent_job_batch(&worker, 10, 300)
        .await
        .expect("claim while busy");
    assert!(
        claimed_while_busy.is_empty(),
        "Alice's 2nd turn on same login must wait while her 1st is running"
    );

    // 3. Bob sends request to a2 (same login) -> Bob's slot is free, claimed immediately!
    send_mention(&http, &base, &bob_tok, ws, ch, "codex_b", "bob-1").await;
    let bob_run1 = latest_run_for(&su, ws, a2).await.expect("bob_run1");
    let claimed_bob = claim_agent_job_batch(&worker, 10, 300)
        .await
        .expect("claim bob");
    assert_eq!(claimed_bob.len(), 1);
    assert!(claimed_bob[0]
        .payload
        .to_lowercase()
        .contains(&bob_run1.to_string()));
    let vb = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn, ws, bob_run1,
        ))
    })
    .await
    .expect("acquire bob_run1");
    assert_eq!(vb, TeamSubscriptionStartVerdict::Acquired);
    finish_run(&su, ws, bob_run1).await;

    // 4. Alice's run1 finishes -> Alice's waiting run2 now gets its turn!
    finish_run(&su, ws, run1).await;
    let claimed_after_free = claim_agent_job_batch(&worker, 10, 300)
        .await
        .expect("claim run2 after free");
    assert_eq!(claimed_after_free.len(), 1);
    let v2_free = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn, ws, run2,
        ))
    })
    .await
    .expect("acquire run2 after free");
    assert_eq!(v2_free, TeamSubscriptionStartVerdict::Acquired);
    finish_run(&su, ws, run2).await;

    // 5. AC2: Alice alternates between codex_a and codex_b for requests 3..=20 (total 20 in 60 min).
    for i in 3..=20 {
        let target_handle = if i % 2 == 0 { "codex_b" } else { "codex_a" };
        let target_agent = if i % 2 == 0 { a2 } else { a1 };
        send_mention(
            &http,
            &base,
            &alice_tok,
            ws,
            ch,
            target_handle,
            &format!("req-{i}"),
        )
        .await;
        let rid = latest_run_for(&su, ws, target_agent).await.expect("run");
        finish_run(&su, ws, rid).await;
    }
    let before_21 = run_count(&su, ws).await;

    // 6. Alice's 21st request on codex_a (same login) is NOT accepted!
    send_mention(&http, &base, &alice_tok, ws, ch, "codex_a", "req-21").await;
    assert_eq!(
        run_count(&su, ws).await,
        before_21,
        "21st request on same login must be rejected"
    );
    let skipped_reason: String = sqlx::query_scalar(
        "SELECT detail->>'reason' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent.mention.skipped' \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("skipped audit");
    assert_eq!(skipped_reason, SKIP_TEAM_SUBSCRIPTION_HOURLY_LIMIT);

    // 7. Bob's count on same login is unaffected -> Bob's call is accepted!
    send_mention(&http, &base, &bob_tok, ws, ch, "codex_a", "bob-2").await;
    assert_eq!(run_count(&su, ws).await, before_21 + 1);

    // 8. Alice's call on a3 (different login `operator_env:anthropic`) IS accepted!
    send_mention(
        &http,
        &base,
        &alice_tok,
        ws,
        ch,
        "claude_c",
        "alice-other-login",
    )
    .await;
    assert_eq!(run_count(&su, ws).await, before_21 + 2);
    assert!(latest_run_for(&su, ws, a3).await.is_some());
}

/// #8136 (ADR-0218 §22 R11): a run whose finished work waits on a hosted expression card gives its
/// requester's turn back; a run parked on any other approval keeps it, because work follows the answer.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18+pgvector DB"]
async fn a_finished_expression_card_gives_the_turn_back_and_any_other_approval_keeps_it() {
    let _guard = test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let worker = momo_worker_pool().await;
    sqlx::query("UPDATE outbox SET status = 'done' WHERE kind = 'agent_job' AND status IN ('pending','processing')")
        .execute(&su)
        .await
        .expect("clear stale jobs");
    let base = serve_state_with_connect_info(app_state(app.clone())).await;
    let http = reqwest::Client::new();
    let ws = seed_workspace(&su, "card").await;
    let (owner, _) = seed_human(&su, ws, "owner", "owner").await;
    let (alice, email) = seed_human(&su, ws, "member", "alice").await;
    let ch = seed_channel(&su, ws, owner, &[owner, alice]).await;
    let agent =
        seed_team_subscription_agent(&su, ws, ch, owner, "painter", Some("openai-codex")).await;
    let token = login(&http, &base, ws, &email).await;
    let acquire = |run: Uuid| {
        let app = app.clone();
        async move {
            with_tenant_tx(&app, ws, move |conn| {
                Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
                    conn, ws, run,
                ))
            })
            .await
            .expect("recheck")
        }
    };
    let live = || {
        let app = app.clone();
        async move {
            with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move { momo_agent::live_run_count_in_tx(conn, ws, agent).await })
            })
            .await
            .expect("live runs")
        }
    };

    send_mention(&http, &base, &token, ws, ch, "painter", "first").await;
    let first = latest_run_for(&su, ws, agent).await.expect("first run");
    let claimed = claim_agent_job_batch(&worker, 10, 300)
        .await
        .expect("claim");
    assert_eq!(claimed.len(), 1);
    assert_eq!(acquire(first).await, TeamSubscriptionStartVerdict::Acquired);
    sqlx::query("UPDATE agent_run SET status = 'running' WHERE id = $1")
        .bind(first)
        .execute(&su)
        .await
        .expect("running");
    sqlx::query("UPDATE outbox SET status = 'done' WHERE id = $1")
        .bind(claimed[0].id)
        .execute(&su)
        .await
        .expect("the first job is done");
    send_mention(&http, &base, &token, ws, ch, "painter", "second").await;
    let second = latest_run_for(&su, ws, agent).await.expect("second run");
    assert_ne!(first, second);

    // An ordinary approval: the first run has work left, so the second waits its turn.
    let deadline = chrono::Utc::now() + chrono::Duration::hours(1);
    with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            assert!(momo_agent::park_run_for_approval_in_tx(conn, first, deadline).await?);
            Ok(())
        })
    })
    .await
    .expect("ordinary hold");
    assert!(claim_agent_job_batch(&worker, 10, 300)
        .await
        .expect("claim")
        .is_empty());
    assert_eq!(acquire(second).await, TeamSubscriptionStartVerdict::Wait);
    assert_eq!(live().await, 2);
    // Past its deadline nobody can answer it any more: it holds nothing, closed or not (#8197).
    let set_deadline = |interval: &'static str| {
        let su = su.clone();
        async move {
            sqlx::query(
                "UPDATE agent_run SET deadline_at = now() + $2::text::interval WHERE id = $1",
            )
            .bind(first)
            .bind(interval)
            .execute(&su)
            .await
            .expect("move the deadline");
        }
    };
    set_deadline("-1 second").await;
    assert_eq!(live().await, 1);
    let lapsed = claim_agent_job_batch(&worker, 10, 300)
        .await
        .expect("claim");
    assert_eq!(lapsed.len(), 1, "the lapsed hold does not keep the turn");
    sqlx::query(
        "UPDATE outbox SET status = 'pending', lease_owner = NULL, lease_acquired_at = NULL, \
                lease_expires_at = NULL WHERE id = $1",
    )
    .bind(lapsed[0].id)
    .execute(&su)
    .await
    .expect("hand the job back");
    set_deadline("1 hour").await;
    assert_eq!(acquire(second).await, TeamSubscriptionStartVerdict::Wait);

    // The same run held on a finished card: the second starts at once.
    sqlx::query("UPDATE agent_run SET status = 'running' WHERE id = $1")
        .bind(first)
        .execute(&su)
        .await
        .expect("running again");
    with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            assert!(
                momo_agent::run::park_finished_run_on_expression_card_in_tx(conn, first, deadline)
                    .await?
            );
            Ok(())
        })
    })
    .await
    .expect("card hold");
    assert_eq!(live().await, 1);
    let claimed = claim_agent_job_batch(&worker, 10, 300)
        .await
        .expect("claim");
    assert_eq!(claimed.len(), 1, "the card does not hold the turn");
    assert!(claimed[0]
        .payload
        .to_lowercase()
        .contains(&second.to_string()));
    assert_eq!(
        acquire(second).await,
        TeamSubscriptionStartVerdict::Acquired
    );
}

// ---------------------------------------------------------------------------
// AC3: admin policy updates apply on next request, 0 blocks, non-admin refused,
// 0 vault writes and 0 subscription amount reservations
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18+pgvector DB"]
async fn ac3_admin_policy_update_zero_block_role_auth_and_zero_vault_or_reservation() {
    let _guard = test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let base = serve_state_with_connect_info(app_state(app.clone())).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac3").await;
    let (admin, admin_email) = seed_human(&su, ws, "admin", "admin").await;
    let (member, member_email) = seed_human(&su, ws, "member", "member").await;
    let (guest, guest_email) = seed_human(&su, ws, "guest", "guest").await;
    let ch = seed_channel(&su, ws, admin, &[admin, member, guest]).await;
    let a1 =
        seed_team_subscription_agent(&su, ws, ch, admin, "sub_one", Some("openai-codex")).await;
    let a2 =
        seed_team_subscription_agent(&su, ws, ch, admin, "sub_two", Some("openai-codex")).await;

    let admin_tok = login(&http, &base, ws, &admin_email).await;
    let member_tok = login(&http, &base, ws, &member_email).await;
    let guest_tok = login(&http, &base, ws, &guest_email).await;

    // Non-admins refused (403).
    for tok in [&member_tok, &guest_tok] {
        let g = http
            .get(format!(
                "{base}/v1/workspaces/{ws}/team-subscription-turns/policy"
            ))
            .bearer_auth(tok)
            .send()
            .await
            .expect("get policy");
        assert_eq!(g.status(), 403);
        let p = http
            .put(format!(
                "{base}/v1/workspaces/{ws}/team-subscription-turns/policy"
            ))
            .bearer_auth(tok)
            .json(&json!({"maxConcurrentPerRequester": 2, "maxHourlyPerRequester": 30}))
            .send()
            .await
            .expect("put policy");
        assert_eq!(p.status(), 403);
    }

    // Default read = 1 / 20.
    let def: Value = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/team-subscription-turns/policy"
        ))
        .bearer_auth(&admin_tok)
        .send()
        .await
        .expect("get default")
        .json()
        .await
        .expect("json");
    assert_eq!(def["maxConcurrentPerRequester"], 1);
    assert_eq!(def["maxHourlyPerRequester"], 20);
    assert_eq!(def["isDefault"], true);

    // Admin raises limits to 2 concurrent / 2 hourly -> next 2 concurrent turns BOTH acquire!
    let put_ok = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/team-subscription-turns/policy"
        ))
        .bearer_auth(&admin_tok)
        .json(&json!({"maxConcurrentPerRequester": 2, "maxHourlyPerRequester": 2}))
        .send()
        .await
        .expect("put 2/2");
    assert_eq!(put_ok.status(), 200);

    send_mention(&http, &base, &member_tok, ws, ch, "sub_one", "c1").await;
    send_mention(&http, &base, &member_tok, ws, ch, "sub_two", "c2").await;
    let r1 = latest_run_for(&su, ws, a1).await.expect("r1");
    let r2 = latest_run_for(&su, ws, a2).await.expect("r2");
    assert_eq!(
        with_tenant_tx(&app, ws, move |conn| Box::pin(
            recheck_and_acquire_team_subscription_turn_in_tx(conn, ws, r1)
        ))
        .await
        .unwrap(),
        TeamSubscriptionStartVerdict::Acquired
    );
    assert_eq!(
        with_tenant_tx(&app, ws, move |conn| Box::pin(
            recheck_and_acquire_team_subscription_turn_in_tx(conn, ws, r2)
        ))
        .await
        .unwrap(),
        TeamSubscriptionStartVerdict::Acquired
    );
    // 3rd request blocked by updated hourly limit 2.
    let before_3 = run_count(&su, ws).await;
    send_mention(&http, &base, &member_tok, ws, ch, "sub_one", "c3").await;
    assert_eq!(run_count(&su, ws).await, before_3);

    // Admin sets concurrent = 0 -> blocks new requests immediately (`team_subscription_turn_limit_zero`).
    let put_zero = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/team-subscription-turns/policy"
        ))
        .bearer_auth(&admin_tok)
        .json(&json!({"maxConcurrentPerRequester": 0, "maxHourlyPerRequester": 20}))
        .send()
        .await
        .expect("put 0/20");
    assert_eq!(put_zero.status(), 200);
    send_mention(
        &http,
        &base,
        &admin_tok,
        ws,
        ch,
        "sub_one",
        "blocked-by-zero",
    )
    .await;
    assert_eq!(run_count(&su, ws).await, before_3);
    let reason: String = sqlx::query_scalar(
        "SELECT detail->>'reason' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent.mention.skipped' \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("zero audit");
    assert_eq!(reason, SKIP_TEAM_SUBSCRIPTION_LIMIT_ZERO);

    // Zero vault writes and zero subscription amount reservations for this workspace.
    let personal_keys: i64 =
        sqlx::query_scalar("SELECT count(*) FROM personal_provider_link WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("personal_provider_link count");
    let reservations: i64 =
        sqlx::query_scalar("SELECT count(*) FROM model_key_attempt WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("model_key_attempt count");
    assert_eq!(
        personal_keys, 0,
        "subscription login must never enter vault"
    );
    assert_eq!(
        reservations, 0,
        "subscription turns must never create amount reservations"
    );
}

// ---------------------------------------------------------------------------
// AC4: waiting turn cancelled at pre-execution recheck on departure, lost call
// permission (left channel / guest), or archived agent (0 deliveries)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18+pgvector DB"]
async fn ac4_waiting_turn_pre_execution_recheck_blocks_departed_lost_permission_and_archived_agent()
{
    let _guard = test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let base = serve_state_with_connect_info(app_state(app.clone())).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac4").await;
    let (owner, owner_email) = seed_human(&su, ws, "owner", "owner").await;
    let (leaver, leaver_email) = seed_human(&su, ws, "member", "leaver").await;
    let (ch_leaver, ch_leaver_email) = seed_human(&su, ws, "member", "chleaver").await;
    let (arch_caller, arch_caller_email) = seed_human(&su, ws, "member", "archcaller").await;
    let ch = seed_channel(&su, ws, owner, &[owner, leaver, ch_leaver, arch_caller]).await;
    let a1 =
        seed_team_subscription_agent(&su, ws, ch, owner, "hermes_one", Some("openai-codex")).await;
    let a2 =
        seed_team_subscription_agent(&su, ws, ch, owner, "hermes_two", Some("openai-codex")).await;

    let owner_tok = login(&http, &base, ws, &owner_email).await;
    let leaver_tok = login(&http, &base, ws, &leaver_email).await;
    let ch_leaver_tok = login(&http, &base, ws, &ch_leaver_email).await;
    let arch_tok = login(&http, &base, ws, &arch_caller_email).await;

    // 4a. Departed workspace while waiting -> pre-execution recheck cancels with 0 deliveries.
    send_mention(&http, &base, &leaver_tok, ws, ch, "hermes_one", "first").await;
    let r1 = latest_run_for(&su, ws, a1).await.expect("r1");
    assert_eq!(
        with_tenant_tx(&app, ws, move |conn| Box::pin(
            recheck_and_acquire_team_subscription_turn_in_tx(conn, ws, r1)
        ))
        .await
        .unwrap(),
        TeamSubscriptionStartVerdict::Acquired
    );
    send_mention(
        &http,
        &base,
        &leaver_tok,
        ws,
        ch,
        "hermes_two",
        "waiting-before-leave",
    )
    .await;
    let r_leave = latest_run_for(&su, ws, a2).await.expect("r_leave");

    // Leaver leaves workspace while r_leave is still waiting.
    let leave_resp = http
        .delete(format!("{base}/v1/workspaces/{ws}/members/me"))
        .bearer_auth(&leaver_tok)
        .send()
        .await
        .expect("leave ws");
    assert_eq!(leave_resp.status(), 200);
    finish_run(&su, ws, r1).await;

    // Pre-execution recheck MUST cancel r_leave (sabotaging requester_eligible check breaks this!).
    let v_leave = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn, ws, r_leave,
        ))
    })
    .await
    .expect("recheck after leave");
    assert_eq!(
        v_leave,
        TeamSubscriptionStartVerdict::Cancel(TeamSubscriptionCancelReason::RequesterIneligible),
        "departed requester's waiting turn must be cancelled at pre-execution recheck"
    );

    // 4b. Lost call permission (left channel) while waiting -> Cancel(RequesterIneligible).
    send_mention(
        &http,
        &base,
        &ch_leaver_tok,
        ws,
        ch,
        "hermes_one",
        "waiting-before-ch-leave",
    )
    .await;
    let r_ch = latest_run_for(&su, ws, a1).await.expect("r_ch");
    let ch_leave_resp = http
        .delete(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/members/me"
        ))
        .bearer_auth(&ch_leaver_tok)
        .send()
        .await
        .expect("leave ch");
    assert_eq!(ch_leave_resp.status(), 200);
    let v_ch = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn, ws, r_ch,
        ))
    })
    .await
    .expect("recheck after channel leave");
    assert_eq!(
        v_ch,
        TeamSubscriptionStartVerdict::Cancel(TeamSubscriptionCancelReason::RequesterIneligible)
    );

    // 4c. Agent archived while waiting -> Cancel(AgentIneligible).
    send_mention(
        &http,
        &base,
        &arch_tok,
        ws,
        ch,
        "hermes_two",
        "waiting-before-archive",
    )
    .await;
    let r_arch = latest_run_for(&su, ws, a2).await.expect("r_arch");
    let arch_resp = http
        .post(format!("{base}/v1/workspaces/{ws}/agents/{a2}/archive"))
        .bearer_auth(&owner_tok)
        .send()
        .await
        .expect("archive agent");
    assert_eq!(arch_resp.status(), 200);
    let v_arch = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn, ws, r_arch,
        ))
    })
    .await
    .expect("recheck after archive");
    assert_eq!(
        v_arch,
        TeamSubscriptionStartVerdict::Cancel(TeamSubscriptionCancelReason::AgentIneligible)
    );

    // 4d. Channel guest (`ms.role = 'guest'`) while waiting -> Cancel(RequesterIneligible).
    send_mention(
        &http,
        &base,
        &arch_tok,
        ws,
        ch,
        "hermes_one",
        "waiting-before-channel-guest",
    )
    .await;
    let r_guest = latest_run_for(&su, ws, a1).await.expect("r_guest");
    sqlx::query(
        "UPDATE membership SET role = 'guest'::membership_role \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(arch_caller)
    .execute(&su)
    .await
    .expect("demote to channel guest");
    let v_guest = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn, ws, r_guest,
        ))
    })
    .await
    .expect("recheck after channel guest demotion");
    assert_eq!(
        v_guest,
        TeamSubscriptionStartVerdict::Cancel(TeamSubscriptionCancelReason::RequesterIneligible)
    );

    // 4e. Resting agent (`team_agent_lifecycle.state = 'resting'`, even if `paused = false`) -> Cancel(AgentIneligible).
    send_mention(
        &http,
        &base,
        &owner_tok,
        ws,
        ch,
        "hermes_one",
        "waiting-before-resting",
    )
    .await;
    let r_rest = latest_run_for(&su, ws, a1).await.expect("r_rest");
    sqlx::query(
        "INSERT INTO team_agent_lifecycle (workspace_id, agent_member_id, state, updated_by) \
         VALUES ($1, $2, 'resting', $3) \
         ON CONFLICT (workspace_id, agent_member_id) DO UPDATE SET state = 'resting'",
    )
    .bind(ws)
    .bind(a1)
    .bind(owner)
    .execute(&su)
    .await
    .expect("mark agent resting");
    let v_rest = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn, ws, r_rest,
        ))
    })
    .await
    .expect("recheck after resting");
    assert_eq!(
        v_rest,
        TeamSubscriptionStartVerdict::Cancel(TeamSubscriptionCancelReason::AgentIneligible)
    );
}

// ---------------------------------------------------------------------------
// AC5: login owner suspended / left -> waiting cancelled, new runs 0, admin
// notified; admin reconnects with new login -> 1 allowed call executes
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18+pgvector DB"]
async fn ac5_login_owner_departure_or_suspension_stops_runs_notifies_admins_and_reconnect_reopens()
{
    let _guard = test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let base = serve_state_with_connect_info(app_state(app.clone())).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac5").await;
    let (owner, owner_email) = seed_human(&su, ws, "owner", "owner").await;
    let (steward, _) = seed_human(&su, ws, "admin", "steward").await;
    let (member, member_email) = seed_human(&su, ws, "member", "member").await;
    let ch = seed_channel(&su, ws, owner, &[owner, steward, member]).await;
    let agent =
        seed_team_subscription_agent(&su, ws, ch, steward, "team_sub", Some("openai-codex")).await;

    let owner_tok = login(&http, &base, ws, &owner_email).await;
    let member_tok = login(&http, &base, ws, &member_email).await;

    // Member queues a waiting turn before steward is suspended.
    send_mention(
        &http,
        &base,
        &member_tok,
        ws,
        ch,
        "team_sub",
        "before-suspend",
    )
    .await;
    let waiting_run = latest_run_for(&su, ws, agent).await.expect("waiting run");
    let before_count = run_count(&su, ws).await;

    // Suspend login steward -> stops login, cancels waiting turn, notifies owner!
    let susp = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/members/{steward}/suspend"
        ))
        .bearer_auth(&owner_tok)
        .send()
        .await
        .expect("suspend steward");
    assert_eq!(susp.status(), 200);

    // Waiting run is cancelled; new call produces 0 runs!
    let waiting_status: String = sqlx::query_scalar(
        "SELECT status::text FROM agent_run WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(waiting_run)
    .fetch_one(&su)
    .await
    .expect("waiting run status");
    assert_eq!(waiting_status, "cancelled");

    send_mention(
        &http,
        &base,
        &member_tok,
        ws,
        ch,
        "team_sub",
        "while-stopped",
    )
    .await;
    assert_eq!(
        run_count(&su, ws).await,
        before_count,
        "new runs must be 0 while login owner is suspended"
    );
    let skip_reason: String = sqlx::query_scalar(
        "SELECT detail->>'reason' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent.mention.skipped' \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("skip audit");
    assert_eq!(skip_reason, SKIP_TEAM_SUBSCRIPTION_LOGIN_UNAVAILABLE);

    // Owner sees 1 admin notification; member gets 403.
    let m_notif = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/team-subscription-turns/notifications"
        ))
        .bearer_auth(&member_tok)
        .send()
        .await
        .expect("member notif");
    assert_eq!(m_notif.status(), 403);
    let o_notif: Value = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/team-subscription-turns/notifications"
        ))
        .bearer_auth(&owner_tok)
        .send()
        .await
        .expect("owner notif")
        .json()
        .await
        .expect("notif json");
    let list = o_notif["notifications"].as_array().expect("array");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["loginKey"], "operator_env:openai-codex");
    assert_eq!(list[0]["reason"], "owner_suspended");

    // Non-admin reconnect refused (403); admin reconnects -> allowed call 1 executes!
    let m_rec = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/team-subscription-turns/logins/reconnect"
        ))
        .bearer_auth(&member_tok)
        .json(&json!({"loginKey": "operator_env:openai-codex"}))
        .send()
        .await
        .expect("member reconnect");
    assert_eq!(m_rec.status(), 403);

    let o_rec = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/team-subscription-turns/logins/reconnect"
        ))
        .bearer_auth(&owner_tok)
        .json(&json!({"loginKey": "operator_env:openai-codex"}))
        .send()
        .await
        .expect("owner reconnect");
    assert_eq!(o_rec.status(), 200);
    let o_rec_json: Value = o_rec.json().await.expect("reconnect json");
    assert!(
        o_rec_json["generation"].as_i64().unwrap_or(0) >= 2,
        "reconnect must advance generation to >= 2"
    );

    // Stale departure callback for old owner after reconnect must not overwrite new active owner (TOCTOU guard).
    let stale_loss = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(on_member_unavailable_for_team_subscriptions_in_tx(
            conn,
            ws,
            steward,
            TeamSubscriptionDepartureReason::OwnerSuspended,
        ))
    })
    .await
    .expect("stale departure after reconnect");
    assert!(stale_loss.stopped_login_keys.is_empty());
    assert!(stale_loss.cancelled_run_ids.is_empty());
    assert!(stale_loss.notices.is_empty());
    let live_status: String = sqlx::query_scalar(
        "SELECT status FROM team_subscription_login_state \
          WHERE workspace_id = $1 AND login_key = 'operator_env:openai-codex'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("login state after stale callback");
    assert_eq!(live_status, "active");

    send_mention(
        &http,
        &base,
        &member_tok,
        ws,
        ch,
        "team_sub",
        "after-reconnect",
    )
    .await;
    assert_eq!(run_count(&su, ws).await, before_count + 1);
    let reopened_run = latest_run_for(&su, ws, agent).await.expect("reopened run");
    let v_reopened = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn,
            ws,
            reopened_run,
        ))
    })
    .await
    .expect("acquire reopened run");
    assert_eq!(v_reopened, TeamSubscriptionStartVerdict::Acquired);

    // Fresh reconnect on a login with no prior state row starts at generation = 2, invalidating gen-1 waiting turns.
    let fresh_agent =
        seed_team_subscription_agent(&su, ws, ch, owner, "fresh_sub", Some("anthropic")).await;
    send_mention(
        &http,
        &base,
        &member_tok,
        ws,
        ch,
        "fresh_sub",
        "before-fresh-reconnect",
    )
    .await;
    let pre_rec_run = latest_run_for(&su, ws, fresh_agent)
        .await
        .expect("pre_rec_run");
    let (_, fresh_state) = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(record_login_reconnected_in_tx(
            conn,
            ws,
            "operator_env:anthropic",
            owner,
            "login_relay",
        ))
    })
    .await
    .expect("fresh reconnect");
    assert_eq!(fresh_state.generation, 2);
    let v_stale_gen = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn,
            ws,
            pre_rec_run,
        ))
    })
    .await
    .expect("recheck pre-reconnect gen-1 turn");
    assert_eq!(
        v_stale_gen,
        TeamSubscriptionStartVerdict::Cancel(TeamSubscriptionCancelReason::LoginOwnerUnavailable)
    );
}

// ---------------------------------------------------------------------------
// AC6: personal subscription / personal agents are NEVER limited by team rules
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18+pgvector DB"]
async fn ac6_personal_subscription_and_personal_agents_are_never_limited() {
    let _guard = test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let base = serve_state_with_connect_info(app_state(app.clone())).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ac6").await;
    let (owner, owner_email) = seed_human(&su, ws, "owner", "owner").await;
    let (teammate, teammate_email) = seed_human(&su, ws, "member", "teammate").await;
    let ch = seed_channel(&su, ws, owner, &[owner, teammate]).await;

    // Set team subscription policy to 0/0 to prove personal calls are completely unaffected!
    let owner_tok = login(&http, &base, ws, &owner_email).await;
    let teammate_tok = login(&http, &base, ws, &teammate_email).await;
    let put_zero = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/team-subscription-turns/policy"
        ))
        .bearer_auth(&owner_tok)
        .json(&json!({"maxConcurrentPerRequester": 0, "maxHourlyPerRequester": 0}))
        .send()
        .await
        .expect("put 0/0");
    assert_eq!(put_zero.status(), 200);

    // Seed a classified personal server agent with teammate calls enabled (#7657).
    let personal_agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, handle, display_name, status) \
         VALUES ($1, $2, 'agent', 'my_personal', 'my_personal', 'active')",
    )
    .bind(personal_agent)
    .bind(ws)
    .execute(&su)
    .await
    .expect("seed personal member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, model_source, base_url, owner_human_id, \
                            invocation_scope, uses_owner_key, classification, classification_status, \
                            classification_source, classified_at, registered_by_member_id) \
         VALUES ($1, $2, 'personal-model', 'agent', 'https://provider.example/v1', $3, \
                 'owner_only', true, 'personal', 'classified', 'self_registration', now(), $3)",
    )
    .bind(personal_agent)
    .bind(ws)
    .bind(owner)
    .execute(&su)
    .await
    .expect("seed personal agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(personal_agent)
    .execute(&su)
    .await
    .expect("seed personal agent workspace membership");
    sqlx::query(
        "INSERT INTO agent_profile (workspace_id, agent_member_id, instructions, paused, updated_by) \
         VALUES ($1, $2, '', false, $3)",
    )
    .bind(ws)
    .bind(personal_agent)
    .bind(owner)
    .execute(&su)
    .await
    .expect("seed profile");
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(ch)
    .bind(personal_agent)
    .execute(&su)
    .await
    .expect("seat personal agent");
    sqlx::query(
        "INSERT INTO agent_teammate_call (workspace_id, agent_member_id, owner_member_id, enabled_since) \
         VALUES ($1, $2, $3, now() - interval '1 minute')",
    )
    .bind(ws)
    .bind(personal_agent)
    .bind(owner)
    .execute(&su)
    .await
    .expect("enable teammate call");

    // Teammate sends 22 concurrent calls (never finishing earlier ones) -> ALL 22 succeed!
    for i in 1..=22 {
        send_mention(
            &http,
            &base,
            &teammate_tok,
            ws,
            ch,
            "my_personal",
            &format!("p-{i}"),
        )
        .await;
    }
    assert_eq!(run_count(&su, ws).await, 22);
    let team_turn_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM team_subscription_turn WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("team_subscription_turn count");
    assert_eq!(
        team_turn_rows, 0,
        "personal agent calls must incur 0 team subscription turn rows or limits"
    );
    let last_run = latest_run_for(&su, ws, personal_agent)
        .await
        .expect("last run");
    let v = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn, ws, last_run,
        ))
    })
    .await
    .expect("recheck personal");
    assert_eq!(v, TeamSubscriptionStartVerdict::NotApplicable);
}

// ---------------------------------------------------------------------------
// Tenant RLS isolation across workspaces
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18+pgvector DB"]
async fn webhook_signal_fails_closed_for_team_subscription_agent() {
    let _guard = test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;

    let ws = seed_workspace(&su, "sig").await;
    let (owner, _) = seed_human(&su, ws, "owner", "owner").await;
    let ch = seed_channel(&su, ws, owner, &[owner]).await;
    let agent =
        seed_team_subscription_agent(&su, ws, ch, owner, "sig_sub", Some("openai-codex")).await;

    // Seed a dedicated webhook author + webhook_installation bound to this channel and team subscription agent.
    let hook_author = Uuid::new_v4();
    let audit_id = Uuid::new_v4();
    let plug_id = Uuid::new_v4();
    let addr_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, handle, display_name, status) \
         VALUES ($1, $2, 'agent', 'hook_author', 'Hook Author', 'active')",
    )
    .bind(hook_author)
    .bind(ws)
    .execute(&su)
    .await
    .expect("seed hook author");
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(ch)
    .bind(hook_author)
    .execute(&su)
    .await
    .expect("seat hook author in channel");
    sqlx::query(
        "INSERT INTO audit_log (id, workspace_id, actor_member_id, action) \
         VALUES ($1, $2, $3, 'webhook.issued')",
    )
    .bind(audit_id)
    .bind(ws)
    .bind(owner)
    .execute(&su)
    .await
    .expect("seed webhook audit");
    sqlx::query(
        "INSERT INTO workspace_plugin_install \
           (id, workspace_id, plugin_id, installed_by, installed_audit_id) \
         VALUES ($1, $2, 'external_webhook', $3, $4)",
    )
    .bind(plug_id)
    .bind(ws)
    .bind(owner)
    .bind(audit_id)
    .execute(&su)
    .await
    .expect("seed plugin install");
    sqlx::query(
        "INSERT INTO webhook_installation \
           (id, workspace_id, channel_id, plugin_install_id, author_member_id, mode, label, \
            created_by, created_audit_id) \
         VALUES ($1, $2, $3, $4, $5, 'raw_json', 'sub-signal', $6, $7)",
    )
    .bind(addr_id)
    .bind(ws)
    .bind(ch)
    .bind(plug_id)
    .bind(hook_author)
    .bind(owner)
    .bind(audit_id)
    .execute(&su)
    .await
    .expect("seed webhook_installation");

    let gate = AddressGateState {
        ingress_status: IngressStatus::Active,
        automation_paused: false,
        assigned_agent_id: Some(agent),
        automation_stage: AutomationStage::OpenWork,
    };
    let open = RemainingChecks {
        assignee_person_valid: true,
        execution_site_confirmed: true,
        switches_on: true,
        group_idle: true,
    };
    let rt = SignalDispatchRuntime {
        gateway_enabled: false,
        hosted_delivery_enabled: false,
        context_max_messages: 20,
        instance_id: None,
    };

    with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let sent = send_message_in_tx(
                conn,
                ws,
                NewMessage {
                    channel_id: ch,
                    author_member_id: hook_author,
                    message_type: MessageType::Text,
                    body: Some("webhook alert".into()),
                    props: json!({"source": "external_webhook"}),
                    root_id: None,
                    reply_to_id: None,
                    client_msg_id: None,
                    run_id: None,
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;
            let _ = signal_run_in_tx(
                conn,
                SignalAddress {
                    workspace_id: ws,
                    address_id: addr_id,
                    channel_id: ch,
                },
                SignalMessageContext {
                    signal_id: Uuid::new_v4(),
                    message_id: sent.message.id,
                    message_seq: sent.message.seq,
                    author_member_id: hook_author,
                    body: "webhook alert",
                    hlc_ts: sent.message.hlc_ts,
                    group_key: "alert-1",
                    self_reentry: false,
                },
                &gate,
                open,
                &rt,
            )
            .await?;
            Ok(())
        })
    })
    .await
    .expect("signal dispatch tx");

    assert_eq!(
        run_count(&su, ws).await,
        0,
        "webhook signals must not enqueue runs on team subscription agents"
    );
    let skip_reason: String = sqlx::query_scalar(
        "SELECT detail->>'reason' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent.mention.skipped' \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("signal skip audit row");
    assert_eq!(skip_reason, SKIP_TEAM_SUBSCRIPTION_SIGNAL_UNSUPPORTED);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18+pgvector DB"]
async fn rls_and_role_lockdown_enforced_across_workspaces() {
    let _guard = test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let app = momo_app_pool().await;
    let worker = momo_worker_pool().await;

    let ws_a = seed_workspace(&su, "rlsa").await;
    let ws_b = seed_workspace(&su, "rlsb").await;
    let (owner_a, _) = seed_human(&su, ws_a, "owner", "ownera").await;
    let (member_a, _) = seed_human(&su, ws_a, "member", "membera").await;
    let _ = seed_human(&su, ws_b, "owner", "ownerb").await;
    let ch_a = seed_channel(&su, ws_a, owner_a, &[owner_a, member_a]).await;
    let agent_a =
        seed_team_subscription_agent(&su, ws_a, ch_a, owner_a, "rls_sub_a", Some("openai-codex"))
            .await;

    // Seed 1 row in each of the 4 new tables in ws_a.
    sqlx::query(
        "INSERT INTO team_subscription_turn_policy \
           (workspace_id, max_concurrent_per_requester, max_hourly_per_requester, updated_by) \
         VALUES ($1, 3, 40, $2)",
    )
    .bind(ws_a)
    .bind(owner_a)
    .execute(&su)
    .await
    .expect("seed policy a");

    sqlx::query(
        "INSERT INTO team_subscription_login_state \
           (workspace_id, login_key, owner_member_id, owner_source, status, generation) \
         VALUES ($1, 'operator_env:openai-codex', $2, 'connection_register', 'active', 1)",
    )
    .bind(ws_a)
    .bind(owner_a)
    .execute(&su)
    .await
    .expect("seed login state a");

    let run_a = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, channel_id, agent_member_id, status, idempotency_key, input) \
         VALUES ($1, $2, $3, $4, 'queued'::run_status, $5, '{}'::jsonb)",
    )
    .bind(run_a)
    .bind(ws_a)
    .bind(ch_a)
    .bind(agent_a)
    .bind(format!("rls-run-{run_a}"))
    .execute(&su)
    .await
    .expect("seed run a");

    sqlx::query(
        "INSERT INTO team_subscription_turn \
           (workspace_id, run_id, agent_member_id, channel_id, requester_member_id, \
            login_key, login_generation, status) \
         VALUES ($1, $2, $3, $4, $5, 'operator_env:openai-codex', 1, 'waiting')",
    )
    .bind(ws_a)
    .bind(run_a)
    .bind(agent_a)
    .bind(ch_a)
    .bind(member_a)
    .execute(&su)
    .await
    .expect("seed turn a");

    sqlx::query(
        "INSERT INTO team_subscription_admin_notification \
           (workspace_id, recipient_member_id, login_key, departed_owner_member_id, \
            reason, dedup_key, summary_line) \
         VALUES ($1, $2, 'operator_env:openai-codex', $2, 'owner_suspended', 'rls-dedup-1', 'stopped')",
    )
    .bind(ws_a)
    .bind(owner_a)
    .execute(&su)
    .await
    .expect("seed admin notification a");

    const TABLES: [&str; 4] = [
        "team_subscription_turn_policy",
        "team_subscription_login_state",
        "team_subscription_turn",
        "team_subscription_admin_notification",
    ];

    // Positive control: Workspace A reads its own row in every one of the 4 tables.
    for table in TABLES {
        let q = format!("SELECT count(*) FROM {table}");
        let visible_to_a: i64 = with_tenant_tx(&app, ws_a, move |conn| {
            let q = q.clone();
            Box::pin(async move {
                let n: i64 = sqlx::query_scalar(&q).fetch_one(&mut *conn).await?;
                Ok(n)
            })
        })
        .await
        .unwrap_or_else(|e| panic!("read {table} as ws_a: {e}"));
        assert_eq!(visible_to_a, 1, "ws_a must see its own row in {table}");
    }

    // Negative control: Workspace B reads 0 rows from Workspace A across all 4 tables.
    for table in TABLES {
        let q = format!("SELECT count(*) FROM {table}");
        let visible_to_b: i64 = with_tenant_tx(&app, ws_b, move |conn| {
            let q = q.clone();
            Box::pin(async move {
                let n: i64 = sqlx::query_scalar(&q).fetch_one(&mut *conn).await?;
                Ok(n)
            })
        })
        .await
        .unwrap_or_else(|e| panic!("read {table} as ws_b: {e}"));
        assert_eq!(visible_to_b, 0, "ws_b must see 0 rows in {table}");
    }

    // Empty GUC reads 0 rows without error across all 4 tables.
    let mut conn = app.acquire().await.expect("conn");
    for table in TABLES {
        let q = format!("SELECT count(*) FROM {table}");
        let empty_guc: i64 = sqlx::query_scalar(&q)
            .fetch_one(&mut *conn)
            .await
            .unwrap_or_else(|e| panic!("empty guc on {table}: {e}"));
        assert_eq!(empty_guc, 0, "empty GUC must see 0 rows in {table}");
    }

    // Actual runtime execution role (`momo_worker`) executes pre-execution recheck and acquires slot.
    let worker_verdict = with_tenant_tx(&worker, ws_a, move |conn| {
        Box::pin(recheck_and_acquire_team_subscription_turn_in_tx(
            conn, ws_a, run_a,
        ))
    })
    .await
    .expect("momo_worker pre-execution recheck");
    assert_eq!(worker_verdict, TeamSubscriptionStartVerdict::Acquired);

    // Role lockdown: `momo_worker` holds 0 privileges on `team_subscription_admin_notification`.
    let worker_notif_err =
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM team_subscription_admin_notification")
            .fetch_one(&worker)
            .await;
    assert!(
        worker_notif_err.is_err(),
        "momo_worker must be denied SELECT on team_subscription_admin_notification"
    );
}

// ---------------------------------------------------------------------------
// #8096 (ADR-0222 증보 2026-12-23 N5): the audit row may name a person this gate may not read
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18+pgvector DB"]
async fn n8096_a_person_who_only_replied_never_spends_a_team_subscription_through_an_agent() {
    use momo_agent::{create_agent_run_in_tx, A2aLimits, NewAgentRun, RunTrigger};
    use momo_agent_worker::a2a::{route_a2a_mentions_in_tx, A2aSend};

    let _guard = test_lock().await;
    let su = superuser_pool().await;
    ensure_schema_and_roles();
    let ws = seed_workspace(&su, "n8096").await;
    let (owner, _) = seed_human(&su, ws, "owner", "owner").await;
    let (teammate, _) = seed_human(&su, ws, "member", "teammate").await;
    let ch = seed_channel(&su, ws, owner, &[owner, teammate]).await;
    let caller = seed_team_subscription_agent(&su, ws, ch, owner, "caller", None).await;
    let target = seed_team_subscription_agent(&su, ws, ch, owner, "target", None).await;
    let worker = momo_worker_pool().await;

    for (called_directly, delegated) in [(true, 1_usize), (false, 0)] {
        let routing = with_tenant_tx(&worker, ws, move |conn| {
            Box::pin(async move {
                let asked = NewMessage::text(ch, teammate, "정리해 주세요");
                let message_id = send_message_in_tx(conn, ws, asked).await?.message.id;
                let trigger = if called_directly {
                    RunTrigger::Mention {
                        message_id,
                        agent_member_id: caller,
                    }
                } else {
                    RunTrigger::ThreadReply {
                        message_id,
                        agent_member_id: caller,
                    }
                };
                let source = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: ch,
                        trigger,
                        parent_run_id: None,
                        max_steps: 50,
                        depth: 0,
                        input: json!({}),
                    },
                )
                .await?;
                let body = "@target 이어서 부탁해요";
                let answer = NewMessage::text(ch, caller, body);
                let answer = send_message_in_tx(conn, ws, answer).await?.message;
                route_a2a_mentions_in_tx(
                    conn,
                    A2aSend {
                        workspace_id: ws,
                        channel_id: ch,
                        message_id: answer.id,
                        message_seq: answer.seq,
                        root_id: None,
                        author_agent_member_id: caller,
                        source_run_id: source.id,
                        body,
                        hlc_ts: answer.hlc_ts,
                        gateway_enabled: false,
                        context_max_messages: 20,
                        limits: A2aLimits::default(),
                    },
                )
                .await
            })
        })
        .await
        .expect("route the answer");
        assert_eq!(routing.delegated.len(), delegated, "{routing:?}");
    }
    let turns: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM team_subscription_turn WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(target)
    .fetch_one(&su)
    .await
    .expect("count turns");
    assert_eq!(turns, 1, "only the direct call took a turn");
    let reason: String = sqlx::query_scalar(
        "SELECT detail->>'reason' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent.mention.skipped' AND subject_member_id = $2",
    )
    .bind(ws)
    .bind(target)
    .fetch_one(&su)
    .await
    .expect("the refusal");
    assert_eq!(
        reason, "a2a_source_run_unavailable",
        "the person is in the channel, so it is this gate that refused"
    );
}
