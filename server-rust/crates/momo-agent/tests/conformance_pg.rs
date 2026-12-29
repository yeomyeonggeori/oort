//! DB-backed conformance for the agent-run + LLM-billing spine (B2.6).
//!
//! These are the orchestrator's docker-gate red tests. Each proves one invariant
//! with a **named assertion that goes red if the enforcement is reverted** (momo
//! red-test discipline). They are `#[ignore]` because they need a throwaway
//! `pgvector/pgvector:pg18` superuser DB plus the runtime `momo_app` role:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-agent --test conformance_pg -- --ignored --nocapture
//! ```
//!
//! Harness contract (identical to `momo-t3`'s and `momo-messaging`'s suites):
//!   * `DATABASE_URL` connects as a **superuser** — applies all migrations via
//!     `momo_db::run_migrations` + `infra/rust/sql/bootstrap_roles.sql` through psql,
//!     and seeds fixtures bypassing RLS;
//!   * every assertion under test runs as the runtime **`momo_app`** role
//!     (`NOBYPASSRLS`), the only faithful way to exercise the DB policies.
//!
//! ## Shared-DB isolation: why this suite needs no residue sweep
//!
//! `momo-relay`'s suite opens with `settle_residual_broadcasts`, which marks
//! every leftover `pending` broadcast `done` before it starts. That is necessary
//! *there* because `claim_broadcast_batch` is a **global** consumer claim —
//! `WHERE kind = 'broadcast' AND status = 'pending'`, no workspace predicate, on
//! a pool that sets no tenant GUC — so an earlier binary's rows land in the
//! relay's own batch.
//!
//! The gateway claim is not that shape. `claim_gateway_jobs_in_tx` filters on
//! `workspace_id`, `partition_key = <agent>` **and**
//! `payload->>'agent_member_id' = <agent>`, and runs inside `with_tenant_tx`
//! under FORCE RLS; every test here seeds a brand-new workspace and agent uuid.
//! No other suite's rows can enter the claim set, so a residue sweep here would
//! be cargo-culting the relay's fix onto a claim that does not have its problem
//! — and would quietly mark unrelated suites' jobs `done`. Do not add one.
//!
//! Every assertion below is likewise scoped to its own fresh `workspace_id`, so
//! this suite returns the same verdict on a fresh database and on one a full
//! `--test-threads=1` gate run has already been through.
//!
//! What each test breaks when reverted:
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `b26_1_ledger_row_matches_the_summary_aggregate` | drop the `NOT EXISTS` guard in `record_run_usage_in_tx`, or change the summary's inclusive window / `was_estimated` FILTER |
//! | `b26_2_one_trigger_produces_one_live_run` | drop `agent_run_idem_uniq`, or replace the `ON CONFLICT … DO NOTHING` with a read-then-write |
//! | `b26_3_an_unauthorized_gateway_callback_is_refused` | widen `gateway_lease_authorized`, or drop the run/agent binding from `lock_gateway_lease_in_tx` |
//! | `b26_4_the_shared_schema_still_carries_this_batchs_columns` | any migration edit that moves `usage_ledger.effort`, the `agent_run` idempotency key, or the 008 lease columns |
//! | `t4622_the_snapshot_names_the_live_thread_the_trigger_sits_in` | stop reading the trigger's root (every answer leaves its thread again), or drop one of the root's three conditions — still live by `deleted_at`, still live by `state`, itself top-level, in this run's channel — so a deleted, nested or foreign root becomes the place an answer is written |

use std::collections::BTreeMap;

use momo_agent::{
    create_agent_run_in_tx, find_agent_run_by_trigger_in_tx, load_eligible_agent_in_tx,
    lock_gateway_run_in_tx, record_run_usage_in_tx, usage_summary_in_tx, validated_window,
    NewAgentRun, RunStatus, RunTrigger, RunUsageReport, MAX_EFFORT_LENGTH,
};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{
    claim_gateway_jobs_in_tx, emit_outbox, gateway_lease_authorized, lock_gateway_lease_in_tx,
    GatewayLeaseBinding, OutboxKind,
};
use momo_test_support::{ensure_schema_and_roles, superuser_pool};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

async fn momo_app_pool() -> PgPool {
    momo_test_support::momo_app_pool_with_max(16).await
}

// ---------------------------------------------------------------------------
// fixtures (superuser → RLS bypassed)
// ---------------------------------------------------------------------------

/// A workspace with a human, an agent (member + `agent` row), a channel both are
/// members of, and the channel's `channel_seq` row.
struct Tenant {
    workspace_id: Uuid,
    human_id: Uuid,
    agent_id: Uuid,
    channel_id: Uuid,
}

const AGENT_MODEL: &str = "hermes-agent";

async fn seed_tenant(su: &PgPool) -> Tenant {
    let workspace_id = Uuid::new_v4();
    let human_id = Uuid::new_v4();
    let agent_id = Uuid::new_v4();
    let channel_id = Uuid::new_v4();

    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace_id)
        .bind(workspace_id.to_string())
        .execute(su)
        .await
        .expect("seed workspace");

    for (id, kind) in [(human_id, "human"), (agent_id, "agent")] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, $3::member_kind, $4, $4)",
        )
        .bind(id)
        .bind(workspace_id)
        .bind(kind)
        .bind(id.to_string())
        .execute(su)
        .await
        .expect("seed member");
    }
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, \
                            max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, $3, 'https://gateway.invalid/v1', 4, 50)",
    )
    .bind(agent_id)
    .bind(workspace_id)
    .bind(AGENT_MODEL)
    .execute(su)
    .await
    .expect("seed agent");

    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(channel_id)
        .bind(workspace_id)
        .bind(format!("b26-{}", &channel_id.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel_id)
        .bind(workspace_id)
        .execute(su)
        .await
        .expect("seed channel_seq");

    // Both members are in the channel — `lock_gateway_run_in_tx` requires the
    // agent's membership, so a fixture without it would make every callback 404.
    for member_id in [human_id, agent_id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .bind(member_id)
        .execute(su)
        .await
        .expect("seed membership");
    }

    Tenant {
        workspace_id,
        human_id,
        agent_id,
        channel_id,
    }
}

fn work_input(title: &str) -> serde_json::Value {
    json!({"type": "work", "title": title, "brief": "conformance run"})
}

fn work_trigger(tenant: &Tenant, client_run_id: Uuid) -> RunTrigger {
    RunTrigger::Work {
        channel_id: tenant.channel_id,
        actor_member_id: tenant.human_id,
        agent_member_id: tenant.agent_id,
        client_run_id,
    }
}

/// Create a run and enqueue its gateway `agent_job`, the way the route does —
/// through `emit_outbox`, in the run's own transaction.
async fn create_run_with_job(app: &PgPool, tenant: &Tenant, client_run_id: Uuid) -> (Uuid, i64) {
    let workspace_id = tenant.workspace_id;
    let channel_id = tenant.channel_id;
    let agent_id = tenant.agent_id;
    let trigger = work_trigger(tenant, client_run_id);

    with_tenant_tx(app, workspace_id, move |conn| {
        Box::pin(async move {
            let created = create_agent_run_in_tx(
                conn,
                workspace_id,
                NewAgentRun {
                    channel_id,
                    trigger,
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: work_input("conformance"),
                },
            )
            .await?;
            let payload = json!({
                "run_id": created.id.to_string(),
                "workspace_id": workspace_id.to_string(),
                "channel_id": channel_id.to_string(),
                "agent_member_id": agent_id.to_string(),
                "model": AGENT_MODEL,
                "delivery": "gateway",
            });
            let job_id = emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                "gateway",
                &payload,
                Some(agent_id),
            )
            .await?;
            Ok((created.id, job_id))
        })
    })
    .await
    .expect("create a run and its gateway job")
}

/// Claim the agent's pending jobs **in one batch** — what a real gateway consumer
/// does — and index the minted leases by run id.
///
/// The batch shape is the contract, not an implementation detail: one claim
/// leases every eligible job it sees (up to `limit`) and mints a *separate*
/// `lease_owner` on each. A helper that claimed "the job for run X" would work
/// once and then find nothing, because the first call already leased the rest for
/// `GATEWAY_LEASE_SECONDS` — which is exactly the property
/// `b26_3`'s second assertion goes on to prove.
async fn claim_agent_jobs(app: &PgPool, tenant: &Tenant) -> BTreeMap<Uuid, GatewayLeaseBinding> {
    let workspace_id = tenant.workspace_id;
    let agent_id = tenant.agent_id;
    with_tenant_tx(app, workspace_id, move |conn| {
        Box::pin(async move {
            let claimed = claim_gateway_jobs_in_tx(conn, workspace_id, agent_id, 10)
                .await
                .map_err(momo_db::DbError::from)?;
            Ok(claimed
                .into_iter()
                .map(|job| {
                    let run_id = Uuid::parse_str(job.run_id_field())
                        .expect("every agent_job this suite enqueues names its run");
                    (
                        run_id,
                        GatewayLeaseBinding {
                            job_id: job.id,
                            lease_id: job.lease_id,
                        },
                    )
                })
                .collect::<BTreeMap<_, _>>())
        })
    })
    .await
    .expect("claim the agent's gateway jobs")
}

// ---------------------------------------------------------------------------
// 1. the bill and the number the workspace is shown are the same number
// ---------------------------------------------------------------------------

/// **Ledger ↔ summary agreement, and the replay that must not double-charge.**
///
/// Two runs are completed with measured usage, then the same completion is
/// replayed. The summary must report the sum of the two rows — not three rows'
/// worth — and every dimension it slices by (`byModel`, `byAgent`, `buckets`,
/// `estimatedMicroUsd`) must add back up to the same total.
///
/// Goes red if the `NOT EXISTS` guard in `record_run_usage_in_tx` is dropped
/// (the replay charges twice), or if the summary's window stops being inclusive
/// on both ends, or if the `was_estimated` FILTER is lost.
#[tokio::test]
#[ignore = "requires a live pgvector/pg18 database (docker gate)"]
async fn b26_1_ledger_row_matches_the_summary_aggregate() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;

    // Two completed runs: one measured, one the adapter could not measure.
    let measured = json!({"cost_micro_usd": 4_200i64, "prompt_tokens": 100,
                          "completion_tokens": 20, "was_estimated": false});
    let estimated = json!({"cost_micro_usd": 800i64, "prompt_tokens": 10,
                           "completion_tokens": 5, "was_estimated": true});
    let mut run_ids = Vec::new();
    for usage in [&measured, &estimated] {
        let (run_id, _) = create_run_with_job(&app, &tenant, Uuid::new_v4()).await;
        run_ids.push(run_id);
        charge_run(&app, &tenant, run_id, usage).await;
    }

    // The replay: same run, same completion, a second time.
    charge_run(&app, &tenant, run_ids[0], &measured).await;

    let workspace_id = tenant.workspace_id;
    let agent_id = tenant.agent_id;
    let ledger_rows: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM usage_ledger WHERE workspace_id = $1")
            .bind(workspace_id)
            .fetch_one(&su)
            .await
            .expect("count ledger rows");
    assert_eq!(
        ledger_rows, 2,
        "a replayed completion must not append a second ledger row — \
         usage_ledger has no UPDATE path, so a double row is a double charge \
         nothing can undo"
    );

    // `now` must come from the clock that stamped the rows. `usage_ledger.created_at`
    // defaults to the database's `now()`, so a host `Utc::now()` here mixes two
    // clocks: a database clock even a few milliseconds ahead of the test host
    // (a Docker/Colima VM drifting after sleep) puts both rows after `to` and the
    // inclusive window reports 0 (#2950). The route reads its own clock too, but
    // that is a single-request default, not an equality this test can assert
    // across hosts — so the test asks the database what time it is.
    let db_now: chrono::DateTime<chrono::Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&su)
        .await
        .expect("read the database clock");
    let window =
        validated_window(None, None, Some("day"), db_now).expect("the default 30-day window");
    let summary = with_tenant_tx(&app, workspace_id, move |conn| {
        Box::pin(async move { usage_summary_in_tx(conn, workspace_id, window).await })
    })
    .await
    .expect("aggregate the ledger");

    assert_eq!(
        summary.totals.cost_micro_usd, 5_000,
        "the summary must report exactly the two ledger rows (4200 + 800)"
    );
    assert_eq!(
        summary.totals.estimated_micro_usd, 800,
        "estimatedMicroUsd isolates the spend the adapter did not measure"
    );
    assert_eq!(summary.totals.prompt_tokens, 110);
    assert_eq!(summary.totals.completion_tokens, 25);

    // Every slice must re-sum to the same total: a projection that disagreed
    // with its own total is how a billing dispute starts.
    let bucket_sum: i64 = summary.buckets.iter().map(|b| b.cost_micro_usd).sum();
    let model_sum: i64 = summary.by_model.iter().map(|m| m.cost_micro_usd).sum();
    let agent_sum: i64 = summary.by_agent.iter().map(|a| a.cost_micro_usd).sum();
    assert_eq!(
        bucket_sum, summary.totals.cost_micro_usd,
        "buckets vs total"
    );
    assert_eq!(model_sum, summary.totals.cost_micro_usd, "byModel vs total");
    assert_eq!(agent_sum, summary.totals.cost_micro_usd, "byAgent vs total");

    assert_eq!(summary.by_model.len(), 1);
    assert_eq!(
        summary.by_model[0].model, AGENT_MODEL,
        "an unreported model falls back to the agent's configured one"
    );
    assert_eq!(summary.by_agent.len(), 1);
    assert_eq!(summary.by_agent[0].agent_member_id, agent_id);

    // A window that ends before the rows exist must report zero, not the total —
    // this is the half that catches an aggregation ignoring its predicate.
    let past = validated_window(
        Some("2020-01-01"),
        Some("2020-02-01"),
        Some("day"),
        chrono::Utc::now(),
    )
    .expect("a past window");
    let empty = with_tenant_tx(&app, workspace_id, move |conn| {
        Box::pin(async move { usage_summary_in_tx(conn, workspace_id, past).await })
    })
    .await
    .expect("aggregate an empty window");
    assert_eq!(empty.totals.cost_micro_usd, 0);
    assert!(empty.buckets.is_empty());
}

/// Complete a run the way the gateway does: lock it, then append the ledger row.
async fn charge_run(app: &PgPool, tenant: &Tenant, run_id: Uuid, usage: &serde_json::Value) {
    let workspace_id = tenant.workspace_id;
    let report = RunUsageReport {
        cost_micro_usd: usage["cost_micro_usd"].as_i64(),
        prompt_tokens: usage["prompt_tokens"].as_i64().map(|v| v as i32),
        completion_tokens: usage["completion_tokens"].as_i64().map(|v| v as i32),
        was_estimated: usage["was_estimated"].as_bool(),
        ..RunUsageReport::default()
    };
    with_tenant_tx(app, workspace_id, move |conn| {
        Box::pin(async move {
            let run = lock_gateway_run_in_tx(conn, workspace_id, run_id)
                .await?
                .expect("the run is callable");
            let resolved = RunUsageReport::resolve(
                Some(&report),
                &run.model,
                run.requested_effort.as_deref(),
                run.profile_effort_pref.as_deref(),
            );
            record_run_usage_in_tx(
                conn,
                workspace_id,
                run_id,
                run.agent_member_id,
                run.channel_id,
                &resolved,
            )
            .await?;
            Ok(())
        })
    })
    .await
    .expect("charge the run");
}

// ---------------------------------------------------------------------------
// 2. one trigger, one run
// ---------------------------------------------------------------------------

/// **A re-triggered run is the same run, and the database is what says so.**
///
/// The same trigger is submitted twice — sequentially, then concurrently — and
/// must yield one `agent_run` row, one live run, and the same id both times.
///
/// Goes red if `agent_run_idem_uniq` is dropped, if the idempotency key stops
/// being derived from the trigger, or if `create_agent_run_in_tx` is rewritten as
/// a read-then-write (which the concurrent half of this test races directly).
#[tokio::test]
#[ignore = "requires a live pgvector/pg18 database (docker gate)"]
async fn b26_2_one_trigger_produces_one_live_run() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;

    let client_run_id = Uuid::new_v4();
    let (first_id, _) = create_run_with_job(&app, &tenant, client_run_id).await;
    let (second_id, _) = create_run_with_job(&app, &tenant, client_run_id).await;
    assert_eq!(
        first_id, second_id,
        "the same trigger must return the run it already created"
    );

    // Concurrency: N simultaneous submissions of one trigger. Exactly one may
    // insert; the rest must read the winner's row rather than erroring or
    // inserting a sibling.
    let concurrent_trigger = Uuid::new_v4();
    let mut handles = Vec::new();
    for _ in 0..8 {
        let app = app.clone();
        let workspace_id = tenant.workspace_id;
        let channel_id = tenant.channel_id;
        let trigger = work_trigger(&tenant, concurrent_trigger);
        handles.push(tokio::spawn(async move {
            with_tenant_tx(&app, workspace_id, move |conn| {
                Box::pin(async move {
                    create_agent_run_in_tx(
                        conn,
                        workspace_id,
                        NewAgentRun {
                            channel_id,
                            trigger,
                            parent_run_id: None,
                            max_steps: 50,
                            depth: 0,
                            input: work_input("racing"),
                        },
                    )
                    .await
                })
            })
            .await
        }));
    }
    let mut ids = Vec::new();
    let mut creators = 0;
    for handle in handles {
        let created = handle
            .await
            .expect("task joins")
            .expect("a concurrent create never fails; it either inserts or reads");
        if created.created {
            creators += 1;
        }
        ids.push(created.id);
    }
    assert_eq!(
        creators, 1,
        "exactly one concurrent submission may insert — more means the unique \
         index is gone and a retry storm can fan out into N runs (and N bills)"
    );
    assert!(
        ids.windows(2).all(|pair| pair[0] == pair[1]),
        "every concurrent caller must hold the same run id"
    );

    let workspace_id = tenant.workspace_id;
    let agent_id = tenant.agent_id;
    let live: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM agent_run \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
            AND status IN ('queued','running','awaiting_approval','paused')",
    )
    .bind(workspace_id)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .expect("count live runs");
    assert_eq!(
        live, 2,
        "two distinct triggers produced two runs; the repeats produced none"
    );

    // The trigger is the lookup key, not an opaque id the caller has to keep.
    let trigger = work_trigger(&tenant, client_run_id);
    let found = with_tenant_tx(&app, workspace_id, move |conn| {
        Box::pin(async move { find_agent_run_by_trigger_in_tx(conn, workspace_id, &trigger).await })
    })
    .await
    .expect("look the run up by its trigger")
    .expect("the trigger names a run");
    assert_eq!(found.id, first_id);
    assert_eq!(found.status, RunStatus::Queued);
}

// ---------------------------------------------------------------------------
// 3. an unauthorized callback writes nothing
// ---------------------------------------------------------------------------

/// **The lease is the callback's only authority.**
///
/// Four callers are refused against a real, live job: one presenting a forged
/// lease id, one presenting another run's genuine lease, one presenting the right
/// lease against the wrong run, and one presenting a lease for another agent.
/// Only the true owner is authorized.
///
/// Goes red if `gateway_lease_authorized` stops comparing the owner, or if the
/// `payload->>'run_id'` / `agent_member_id` predicates are dropped from
/// `lock_gateway_lease_in_tx` — either of which would let anybody who learned a
/// `run_id` complete (and bill) somebody else's run.
#[tokio::test]
#[ignore = "requires a live pgvector/pg18 database (docker gate)"]
async fn b26_3_an_unauthorized_gateway_callback_is_refused() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;

    let (run_a, _) = create_run_with_job(&app, &tenant, Uuid::new_v4()).await;
    let (run_b, _) = create_run_with_job(&app, &tenant, Uuid::new_v4()).await;

    // One claim, both jobs — and a distinct lease on each. Two consumers holding
    // one lease id would make every ownership assertion below vacuous.
    let leases = claim_agent_jobs(&app, &tenant).await;
    assert_eq!(
        leases.len(),
        2,
        "a single claim leases every eligible job for the agent, not one per call"
    );
    let lease_a = leases[&run_a];
    let lease_b = leases[&run_b];
    assert_ne!(lease_a.lease_id, lease_b.lease_id);
    assert_ne!(lease_a.job_id, lease_b.job_id);

    let workspace_id = tenant.workspace_id;
    let agent_id = tenant.agent_id;
    let other_agent = Uuid::new_v4();

    let authorized = |run_id: Uuid, agent: Uuid, lease: GatewayLeaseBinding| {
        let app = app.clone();
        async move {
            with_tenant_tx(&app, workspace_id, move |conn| {
                Box::pin(async move {
                    let snapshot =
                        lock_gateway_lease_in_tx(conn, workspace_id, run_id, agent, lease).await?;
                    Ok(gateway_lease_authorized(snapshot, lease.lease_id, false))
                })
            })
            .await
            .expect("the lease read never fails")
        }
    };

    assert!(
        authorized(run_a, agent_id, lease_a).await,
        "the true owner must be authorized, or this test proves nothing"
    );
    assert!(
        !authorized(
            run_a,
            agent_id,
            GatewayLeaseBinding {
                job_id: lease_a.job_id,
                lease_id: Uuid::new_v4(),
            }
        )
        .await,
        "a forged lease id must be refused"
    );
    assert!(
        !authorized(
            run_a,
            agent_id,
            GatewayLeaseBinding {
                job_id: lease_a.job_id,
                lease_id: lease_b.lease_id,
            }
        )
        .await,
        "another job's GENUINE lease must not authorize this one"
    );
    assert!(
        !authorized(run_b, agent_id, lease_a).await,
        "a valid lease for run A must not authorize a callback about run B"
    );
    assert!(
        !authorized(run_a, other_agent, lease_a).await,
        "the lease is bound to the run's agent, not just to the job id"
    );

    // A second claimer must not be handed the same job: the claim is
    // `FOR UPDATE … SKIP LOCKED` over rows whose lease has not expired.
    let reclaimed = with_tenant_tx(&app, workspace_id, move |conn| {
        Box::pin(async move {
            claim_gateway_jobs_in_tx(conn, workspace_id, agent_id, 10)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("a second claim attempt");
    assert!(
        reclaimed.is_empty(),
        "both jobs are already leased; a second consumer must get nothing, or two \
         gateways would start provider work for one run"
    );

    // Nothing above wrote to the ledger.
    let charged: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM usage_ledger WHERE workspace_id = $1")
            .bind(workspace_id)
            .fetch_one(&su)
            .await
            .expect("count ledger rows");
    assert_eq!(charged, 0, "a refused callback must never bill");
}

// ---------------------------------------------------------------------------
// 4. the shared schema still carries what this batch depends on
// ---------------------------------------------------------------------------

/// **No-regression premise: this batch adds no migration, so it depends entirely
/// on columns the shared schema already has.**
///
/// Every fact asserted here is one the Rust code above would silently
/// mis-execute against a drifted schema: the `agent_run` idempotency uniqueness,
/// `usage_ledger.effort`'s nullable-`text`-with-length-CHECK shape (041), the
/// migration-008 lease columns, and `usage_ledger`'s FORCE RLS.
///
/// Goes red on any migration edit that moves them — which is exactly the review
/// signal wanted, since `server/Migrations/` is shared with the Swift server.
#[tokio::test]
#[ignore = "requires a live pgvector/pg18 database (docker gate)"]
async fn b26_4_the_shared_schema_still_carries_this_batchs_columns() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    // agent_run: the trigger-bound idempotency key is UNIQUE per workspace.
    let idem_unique: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM pg_constraint \
            WHERE conrelid = 'agent_run'::regclass \
              AND conname = 'agent_run_idem_uniq' \
              AND contype = 'u')",
    )
    .fetch_one(&su)
    .await
    .expect("inspect agent_run constraints");
    assert!(
        idem_unique,
        "agent_run_idem_uniq (001:290) is what makes one trigger produce one run; \
         without it create_agent_run_in_tx's ON CONFLICT has no target"
    );

    // usage_ledger.effort — added by 041 as nullable text, length 1..32.
    let effort = sqlx::query(
        "SELECT data_type, is_nullable FROM information_schema.columns \
          WHERE table_name = 'usage_ledger' AND column_name = 'effort'",
    )
    .fetch_optional(&su)
    .await
    .expect("inspect usage_ledger.effort")
    .expect("041 added usage_ledger.effort");
    assert_eq!(effort.get::<String, _>("data_type"), "text");
    assert_eq!(
        effort.get::<String, _>("is_nullable"),
        "YES",
        "NULL is the honest value for a run with no chosen or inherited effort (041)"
    );
    let effort_check: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM pg_constraint \
            WHERE conrelid = 'usage_ledger'::regclass \
              AND conname = 'usage_ledger_effort_ck')",
    )
    .fetch_one(&su)
    .await
    .expect("inspect usage_ledger constraints");
    assert!(
        effort_check,
        "the 1..32 length CHECK is the DB half of momo_agent::effort's cap"
    );
    // The cap is enforced by the DATABASE, not only by the Rust normalizer.
    //
    // The insert uses a REAL tenant on purpose: with a random workspace/member
    // the row would be refused for referential reasons and a bare `is_err()`
    // would pass while proving nothing about the CHECK. Satisfying the foreign
    // keys leaves the length constraint as the only thing that can refuse it —
    // and the assertion names it, so the test cannot go green on a different
    // error.
    let ledger_tenant = seed_tenant(&su).await;
    let insert_effort = |effort: String| {
        let su = su.clone();
        let workspace_id = ledger_tenant.workspace_id;
        let agent_id = ledger_tenant.agent_id;
        async move {
            sqlx::query(
                "INSERT INTO usage_ledger \
                   (workspace_id, agent_member_id, model, effort) \
                 VALUES ($1, $2, 'm', $3)",
            )
            .bind(workspace_id)
            .bind(agent_id)
            .bind(effort)
            .execute(&su)
            .await
        }
    };

    let refused = insert_effort("x".repeat(MAX_EFFORT_LENGTH + 1))
        .await
        .expect_err("a 33-character effort must be refused even as superuser");
    assert_eq!(
        refused
            .as_database_error()
            .and_then(|error| error.constraint()),
        Some("usage_ledger_effort_ck"),
        "the row must be refused by the 041 length CHECK specifically — a \
         different error would mean this assertion is not testing the cap"
    );
    // Positive control: the boundary value is accepted, so the CHECK is a cap
    // rather than a blanket refusal.
    insert_effort("x".repeat(MAX_EFFORT_LENGTH))
        .await
        .expect("a 32-character effort is inside the 041 bound");

    // usage_ledger has no natural uniqueness on run_id — which is precisely why
    // record_run_usage_in_tx's NOT EXISTS guard must run under the run's lock.
    let run_unique: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM pg_index i \
            WHERE i.indrelid = 'usage_ledger'::regclass AND i.indisunique \
              AND pg_get_indexdef(i.indexrelid) LIKE '%run_id%')",
    )
    .fetch_one(&su)
    .await
    .expect("inspect usage_ledger indexes");
    assert!(
        !run_unique,
        "if a UNIQUE(run_id) index is ever added, record_run_usage_in_tx's \
         NOT EXISTS guard should be replaced by ON CONFLICT DO NOTHING — this \
         assertion exists so that change is a decision, not a surprise"
    );

    // migration 008 lease columns + their shape CHECK.
    for column in ["lease_owner", "lease_acquired_at", "lease_expires_at"] {
        let present: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
               SELECT 1 FROM information_schema.columns \
                WHERE table_name = 'outbox' AND column_name = $1)",
        )
        .bind(column)
        .fetch_one(&su)
        .await
        .expect("inspect outbox columns");
        assert!(present, "008 added outbox.{column}");
    }
    let lease_shape: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM pg_constraint \
            WHERE conrelid = 'outbox'::regclass \
              AND conname = 'outbox_gateway_lease_shape_ck')",
    )
    .fetch_one(&su)
    .await
    .expect("inspect outbox constraints");
    assert!(
        lease_shape,
        "the all-or-nothing lease CHECK (008) is what stops a half-written claim"
    );

    // FORCE RLS on both tables this batch writes.
    for table in ["agent_run", "usage_ledger"] {
        let row = sqlx::query(
            "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1",
        )
        .bind(table)
        .fetch_one(&su)
        .await
        .expect("inspect pg_class");
        assert!(
            row.get::<bool, _>("relrowsecurity") && row.get::<bool, _>("relforcerowsecurity"),
            "{table} must be FORCE ROW LEVEL SECURITY (invariant #6)"
        );
    }
}

/// **The work surface's agent read carries the profile's tools** (goal SRV-B5a).
///
/// `load_eligible_agent_in_tx` is the only agent read the work-run create path
/// makes, and until this goal it selected `paused` off `agent_profile` and
/// nothing else — so `work_job_payload` had no `tools` key at all and an agent
/// that could use a tool when mentioned silently could not when started from the
/// work surface (#1018 이탈 1).
///
/// This asserts the LOADER because that is where the gap was. The payload half
/// is pure and pinned by `agent_runs.rs`'s own unit tests; the HTTP half has no
/// harness on this server at all (see the PR body — `POST …/agent-runs` requires
/// gateway mode and no suite configures it).
///
/// | revert | how it goes red |
/// |---|---|---|
/// | drop `ap.enabled_tools` from the query | the enabled list comes back empty |
/// | drop `a.tool_schema` | the operator's own JSON is lost |
/// | read the profile without the LEFT JOIN | the no-profile case 404s instead of returning an agent with no tools |
#[tokio::test]
#[ignore = "requires DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn b5a_the_work_surface_reads_the_profiles_tools() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;

    // ---- no profile row at all: an agent, with no tools --------------------
    let bare = with_tenant_tx(&app, tenant.workspace_id, move |conn| {
        Box::pin(async move {
            load_eligible_agent_in_tx(
                conn,
                tenant.workspace_id,
                tenant.channel_id,
                tenant.agent_id,
            )
            .await
        })
    })
    .await
    .expect("the read succeeds")
    .expect("an active channel agent is eligible");
    assert!(
        bare.enabled_tools.is_empty(),
        "an agent nobody configured has nothing switched on: {:?}",
        bare.enabled_tools
    );
    assert!(!bare.paused, "…and is not paused either");

    // ---- with a profile: exactly what the operator turned on ---------------
    sqlx::query(
        "INSERT INTO agent_profile \
           (agent_member_id, workspace_id, instructions, enabled_tools, version, \
            updated_by, updated_at) \
         VALUES ($1, $2, '', $3, 1, $4, now())",
    )
    .bind(tenant.agent_id)
    .bind(tenant.workspace_id)
    .bind(serde_json::json!(["work.session.end", "web.search"]))
    .bind(tenant.human_id)
    .execute(&su)
    .await
    .expect("seed the profile");

    sqlx::query("UPDATE agent SET tool_schema = $2 WHERE member_id = $1")
        .bind(tenant.agent_id)
        .bind(serde_json::json!([{"type": "function", "name": "operator_thing"}]))
        .execute(&su)
        .await
        .expect("seed the operator's own tool json");

    let armed = with_tenant_tx(&app, tenant.workspace_id, move |conn| {
        Box::pin(async move {
            load_eligible_agent_in_tx(
                conn,
                tenant.workspace_id,
                tenant.channel_id,
                tenant.agent_id,
            )
            .await
        })
    })
    .await
    .expect("the read succeeds")
    .expect("still eligible");
    assert_eq!(
        armed.enabled_tools,
        vec!["work.session.end".to_string(), "web.search".to_string()],
        "the work surface reads the SAME column the mention surface does — raw, \
         because the intersection with a build's catalog belongs to the worker"
    );
    assert_eq!(
        armed.tool_schema[0]["name"],
        serde_json::json!("operator_thing"),
        "and the operator's own provider JSON rides along: {:?}",
        armed.tool_schema
    );
}

// ---------------------------------------------------------------------------
// #4622 — the thread a run's final answer belongs in
// ---------------------------------------------------------------------------

/// A second channel in the tenant (the human is in it), for a root that is in the wrong room.
async fn seed_other_channel(su: &PgPool, tenant: &Tenant) -> Uuid {
    let channel_id = Uuid::new_v4();
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(channel_id)
        .bind(tenant.workspace_id)
        .bind(format!("t4622-{}", &channel_id.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("seed the other channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel_id)
        .bind(tenant.workspace_id)
        .execute(su)
        .await
        .expect("seed the other channel's seq");
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(tenant.workspace_id)
        .bind(channel_id)
        .bind(tenant.human_id)
        .execute(su)
        .await
        .expect("seed the other channel's membership");
    channel_id
}

/// The human says `body` in `channel` — inside the thread of `root` when given — and the id comes back.
async fn say(app: &PgPool, tenant: &Tenant, channel: Uuid, root: Option<Uuid>, body: &str) -> Uuid {
    let (workspace_id, human_id, body) = (tenant.workspace_id, tenant.human_id, body.to_string());
    with_tenant_tx(app, workspace_id, move |conn| {
        Box::pin(async move {
            let said = NewMessage {
                root_id: root,
                ..NewMessage::text(channel, human_id, body)
            };
            Ok(send_message_in_tx(conn, workspace_id, said)
                .await?
                .message
                .id)
        })
    })
    .await
    .expect("the human says something")
}

/// A run raised by `trigger` (a work run with no trigger when `None`), read back the way every writer of a
/// final answer reads it: `(trigger_message_id, trigger_root_id)` off [`lock_gateway_run_in_tx`], as the
/// `momo_app` runtime role under RLS.
async fn trigger_and_root_of_a_run_raised_by(
    app: &PgPool,
    tenant: &Tenant,
    trigger: Option<Uuid>,
) -> (Option<Uuid>, Option<Uuid>) {
    trigger_and_root_in(app, tenant, tenant.channel_id, trigger).await
}

/// [`trigger_and_root_of_a_run_raised_by`] for a run in `channel_id` (a DM, say) rather than the tenant's
/// public channel.
async fn trigger_and_root_in(
    app: &PgPool,
    tenant: &Tenant,
    channel_id: Uuid,
    trigger: Option<Uuid>,
) -> (Option<Uuid>, Option<Uuid>) {
    let (workspace_id, agent_id) = (tenant.workspace_id, tenant.agent_id);
    let run_trigger = match trigger {
        Some(message_id) => RunTrigger::Mention {
            message_id,
            agent_member_id: agent_id,
        },
        None => work_trigger(tenant, Uuid::new_v4()),
    };
    with_tenant_tx(app, workspace_id, move |conn| {
        Box::pin(async move {
            let created = create_agent_run_in_tx(
                conn,
                workspace_id,
                NewAgentRun {
                    channel_id,
                    trigger: run_trigger,
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: work_input("t4622"),
                },
            )
            .await?;
            let run = lock_gateway_run_in_tx(conn, workspace_id, created.id)
                .await?
                .expect("the run is callable");
            Ok((run.trigger_message_id, run.trigger_root_id))
        })
    })
    .await
    .expect("raise a run and lock it")
}

/// **The one place a run's final answer learns its thread.** `lock_gateway_run_in_tx` reads the trigger's root
/// in the statement that locks the run, so the gateway completion, the managed worker (commit and streamed
/// opening write) and the team AI all get the same answer — and a root they must not write under comes back
/// as `None`, which is the main flow they always used.
///
/// Each defensive condition has its own case, because the four behaviour suites only ever meet a *live*
/// root and would stay green if one of them were dropped: a root deleted by `deleted_at` alone, one deleted
/// by `state` alone, one that is itself a reply (a thread has one level), and one that sits in another
/// channel. The seeding of the last three bypasses the product's validation on purpose (an UPDATE as the
/// superuser) — they are exactly the rows a bug elsewhere could leave behind.
#[tokio::test]
#[ignore = "requires a live pgvector/pg18 database (docker gate)"]
async fn t4622_the_snapshot_names_the_live_thread_the_trigger_sits_in() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;
    let other_channel = seed_other_channel(&su, &tenant).await;
    let here = tenant.channel_id;

    let root = say(&app, &tenant, here, None, "다음 주 배포 일정").await;

    // A request at a channel's top level (#4646): the request is the root of the thread its answer opens.
    let top = say(&app, &tenant, here, None, "@hermes 정리해줘").await;
    assert_eq!(
        trigger_and_root_of_a_run_raised_by(&app, &tenant, Some(top)).await,
        (Some(top), Some(top)),
        "a top-level channel trigger roots its own thread"
    );

    // A request inside a live thread: that thread's root.
    let asked = say(&app, &tenant, here, Some(root), "@hermes 이어서 정리해줘").await;
    assert_eq!(
        trigger_and_root_of_a_run_raised_by(&app, &tenant, Some(asked)).await,
        (Some(asked), Some(root)),
        "an in-thread trigger names the thread's root"
    );

    // A run nobody said anything to raise (a work run): nothing to belong to.
    assert_eq!(
        trigger_and_root_of_a_run_raised_by(&app, &tenant, None).await,
        (None, None),
        "a run with no trigger has no thread"
    );

    // A root that was deleted — spelled either way the schema allows — is no place to answer.
    for (spelling, set) in [
        ("deleted_at only", "deleted_at = now()"),
        ("state only", "state = 'deleted'"),
    ] {
        let gone = say(&app, &tenant, here, None, "곧 지울 글").await;
        let under_gone = say(&app, &tenant, here, Some(gone), "@hermes 이어서").await;
        sqlx::query(&format!("UPDATE message SET {set} WHERE id = $1"))
            .bind(gone)
            .execute(&su)
            .await
            .expect("delete the root");
        assert_eq!(
            trigger_and_root_of_a_run_raised_by(&app, &tenant, Some(under_gone)).await,
            (Some(under_gone), None),
            "a root deleted ({spelling}) is not a thread an answer may join"
        );
    }

    // A root that is itself a reply: a thread has one level, so it is not a root.
    let nested = say(&app, &tenant, here, Some(root), "스레드 안의 답글").await;
    let under_nested = say(&app, &tenant, here, None, "@hermes 중첩").await;
    sqlx::query("UPDATE message SET root_id = $2 WHERE id = $1")
        .bind(under_nested)
        .bind(nested)
        .execute(&su)
        .await
        .expect("point a message at a reply as if it were a root");
    assert_eq!(
        trigger_and_root_of_a_run_raised_by(&app, &tenant, Some(under_nested)).await,
        (Some(under_nested), None),
        "a reply is not a thread root"
    );

    // A root in another channel: the answer would be written in this run's channel under a foreign root.
    let foreign_root = say(&app, &tenant, other_channel, None, "다른 채널의 글").await;
    let stray = say(&app, &tenant, here, None, "@hermes 엉뚱한 root").await;
    sqlx::query("UPDATE message SET root_id = $2 WHERE id = $1")
        .bind(stray)
        .bind(foreign_root)
        .execute(&su)
        .await
        .expect("point a message at another channel's root");
    assert_eq!(
        trigger_and_root_of_a_run_raised_by(&app, &tenant, Some(stray)).await,
        (Some(stray), None),
        "a root in another channel is not this run's thread"
    );

    // The live case still answers after all of that: nothing above turned the read into a constant `None`.
    let again = say(&app, &tenant, here, Some(root), "@hermes 한 번 더").await;
    assert_eq!(
        trigger_and_root_of_a_run_raised_by(&app, &tenant, Some(again)).await,
        (Some(again), Some(root)),
        "the live thread is still named"
    );
}

/// A DM channel with the tenant's human and agent (a 1:1 DM), plus `extra_humans` more people and the
/// given `dm_key`. `left_extras` marks the extras as having left (so they are not active).
async fn seed_dm(
    su: &PgPool,
    tenant: &Tenant,
    dm_key: &str,
    extra_humans: usize,
    left_extras: bool,
) -> Uuid {
    let channel_id = Uuid::new_v4();
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, dm_key) VALUES ($1, $2, 'dm', $3)")
        .bind(channel_id)
        .bind(tenant.workspace_id)
        .bind(dm_key.replace("{id}", &channel_id.simple().to_string()))
        .execute(su)
        .await
        .expect("seed the dm");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel_id)
        .bind(tenant.workspace_id)
        .execute(su)
        .await
        .expect("seed the dm's seq");
    for member_id in [tenant.human_id, tenant.agent_id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(tenant.workspace_id)
        .bind(channel_id)
        .bind(member_id)
        .execute(su)
        .await
        .expect("seed the dm's membership");
    }
    for _ in 0..extra_humans {
        let other = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'human'::member_kind, $3, $3)",
        )
        .bind(other)
        .bind(tenant.workspace_id)
        .bind(other.to_string())
        .execute(su)
        .await
        .expect("seed another person");
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, left_at) \
             VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END)",
        )
        .bind(tenant.workspace_id)
        .bind(channel_id)
        .bind(other)
        .bind(left_extras)
        .execute(su)
        .await
        .expect("seed another person's membership");
    }
    channel_id
}

/// **The place table (#4646, ADR-0148 증보 2026-11-05 · ADR-0186 증보 v6 R-c).** One row per kind of
/// conversation the request can be made in, read off the locked snapshot every writer shares.
///
/// The DM rows are the ones the pure-function test cannot prove: whether the SQL really counts the
/// people who sit there. Since #8097 (ADR-0148 증보 2026-12-28) that number decides: with at most two of
/// them the answer stands in the conversation, with three it opens a thread, and a `dm_key` that says
/// `group:` or `admitted:` decides nothing. So each spelling has a row on either side. A deleted trigger
/// is a root nobody can reply under — both spellings of "deleted".
#[tokio::test]
#[ignore = "requires a live pgvector/pg18 database (docker gate)"]
async fn t4646_the_snapshot_names_where_the_runs_lines_belong() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;

    // (what the conversation is, the DM it is spoken in) -> the root, or None for the main flow.
    let one_to_one = seed_dm(&su, &tenant, "dm-{id}", 0, false).await;
    let admitted = seed_dm(&su, &tenant, "admitted:{id}", 1, false).await;
    let grouped_by_key = seed_dm(&su, &tenant, "group:{id}", 0, false).await;
    let grouped_by_count = seed_dm(&su, &tenant, "dm-{id}", 1, false).await;
    let after_the_third_left = seed_dm(&su, &tenant, "dm-{id}", 1, true).await;
    let admitted_by_three = seed_dm(&su, &tenant, "admitted:{id}", 2, false).await;
    let group_of_three = seed_dm(&su, &tenant, "group:{id}", 2, false).await;
    let three_by_count = seed_dm(&su, &tenant, "dm-{id}", 2, false).await;
    let group_that_shrank = seed_dm(&su, &tenant, "group:{id}", 2, true).await;

    for (label, channel, expect_thread) in [
        ("1:1 DM", one_to_one, false),
        (
            "a plain DM whose third person already left",
            after_the_third_left,
            false,
        ),
        (
            "two people and an agent they let in (ADR-0217)",
            admitted,
            false,
        ),
        (
            "a group DM by key (ADR-0221 `group:`) with one person in it",
            grouped_by_key,
            false,
        ),
        (
            "two people and an agent, and a key that says nothing",
            grouped_by_count,
            false,
        ),
        (
            "a group of three people two of whom left",
            group_that_shrank,
            false,
        ),
        (
            "three people and an agent they let in",
            admitted_by_three,
            true,
        ),
        ("a group DM of three people", group_of_three, true),
        (
            "three people and an agent, and a key that says nothing",
            three_by_count,
            true,
        ),
    ] {
        let top = say(&app, &tenant, channel, None, "@hermes 정리해줘").await;
        let expected = expect_thread.then_some(top);
        assert_eq!(
            trigger_and_root_in(&app, &tenant, channel, Some(top)).await,
            (Some(top), expected),
            "{label}: a top-level request is {}",
            if expect_thread {
                "the root of a new thread"
            } else {
                "answered in the main flow"
            }
        );
    }

    // A thread inside a DM is still a thread, however few people sit there: its root, never the main flow.
    for dm in [one_to_one, admitted] {
        let dm_root = say(&app, &tenant, dm, None, "DM 안의 글").await;
        let dm_asked = say(&app, &tenant, dm, Some(dm_root), "@hermes 이어서").await;
        assert_eq!(
            trigger_and_root_in(&app, &tenant, dm, Some(dm_asked)).await,
            (Some(dm_asked), Some(dm_root)),
            "a request made inside a DM's thread is answered in that thread"
        );
    }

    // A top-level request that was deleted while the agent worked is no root: main flow, either spelling.
    for (spelling, set) in [
        ("deleted_at only", "deleted_at = now()"),
        ("state only", "state = 'deleted'"),
    ] {
        let gone = say(
            &app,
            &tenant,
            tenant.channel_id,
            None,
            "@hermes 곧 지울 요청",
        )
        .await;
        sqlx::query(&format!("UPDATE message SET {set} WHERE id = $1"))
            .bind(gone)
            .execute(&su)
            .await
            .expect("delete the request");
        assert_eq!(
            trigger_and_root_of_a_run_raised_by(&app, &tenant, Some(gone)).await,
            (Some(gone), None),
            "a request deleted ({spelling}) is not a thread an answer may open"
        );
    }

    // A run nobody said anything to raise has no place, whatever room it is in.
    assert_eq!(
        trigger_and_root_in(&app, &tenant, admitted, None).await,
        (None, None),
        "a work run has no trigger to root a thread at"
    );
}

// ---------------------------------------------------------------------------
// ADR-0229 R22 (#6666): work queued before its channel was archived
// ---------------------------------------------------------------------------

async fn set_channel_archived(su: &PgPool, channel_id: Uuid, archived: bool) {
    sqlx::query(
        "UPDATE channel SET archived_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id = $1",
    )
    .bind(channel_id)
    .bind(archived)
    .execute(su)
    .await
    .expect("set channel archived_at");
}

async fn job_state(su: &PgPool, job_id: i64) -> (String, Option<String>, Option<Uuid>) {
    let row = sqlx::query(
        "SELECT status::text AS status, last_error, lease_owner FROM outbox WHERE id = $1",
    )
    .bind(job_id)
    .fetch_one(su)
    .await
    .expect("read the job row");
    (
        row.get("status"),
        row.get("last_error"),
        row.get("lease_owner"),
    )
}

async fn run_state(su: &PgPool, run_id: Uuid) -> (String, Option<String>) {
    let row = sqlx::query(
        "SELECT status::text AS status, error->>'code' AS code FROM agent_run WHERE id = $1",
    )
    .bind(run_id)
    .fetch_one(su)
    .await
    .expect("read the run row");
    (row.get("status"), row.get("code"))
}

/// **A gateway job queued before its channel was archived is never handed out.**
///
/// Two jobs are queued while the channel is live, then the channel is archived. The gateway
/// claim returns nothing (no lease minted, so no work or conversation leaves the server), each
/// job closes `done` with the archived reason and each run closes `cancelled` with code
/// `channel_archived` — a recorded end, not a silent drop. After the channel is restored, new
/// work is claimed as usual (positive control), and the closed runs stay closed.
#[tokio::test]
#[ignore = "requires a live pgvector/pg18 database (docker gate)"]
async fn r22_gateway_claim_withholds_and_closes_jobs_of_an_archived_channel() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let tenant = seed_tenant(&su).await;

    let (run_a, job_a) = create_run_with_job(&app, &tenant, Uuid::new_v4()).await;
    let (run_b, job_b) = create_run_with_job(&app, &tenant, Uuid::new_v4()).await;
    for job in [job_a, job_b] {
        assert_eq!(
            job_state(&su, job).await,
            ("pending".to_string(), None, None),
            "queued while the channel is live"
        );
    }

    set_channel_archived(&su, tenant.channel_id, true).await;
    let claimed = claim_agent_jobs(&app, &tenant).await;
    assert!(
        claimed.is_empty(),
        "no job of an archived channel is leased: {claimed:?}"
    );
    for job in [job_a, job_b] {
        assert_eq!(
            job_state(&su, job).await,
            (
                "done".to_string(),
                Some(momo_outbox::CHANNEL_ARCHIVED_JOB_LAST_ERROR.to_string()),
                None
            ),
            "the job is closed with its reason and was never leased"
        );
    }
    for run in [run_a, run_b] {
        assert_eq!(
            run_state(&su, run).await,
            (
                "cancelled".to_string(),
                Some("channel_archived".to_string())
            ),
            "the run is closed as cancelled, code channel_archived"
        );
    }

    set_channel_archived(&su, tenant.channel_id, false).await;
    let (run_c, job_c) = create_run_with_job(&app, &tenant, Uuid::new_v4()).await;
    let claimed = claim_agent_jobs(&app, &tenant).await;
    assert_eq!(
        claimed.keys().copied().collect::<Vec<_>>(),
        vec![run_c],
        "after restore, only the new job is claimed"
    );
    assert_eq!(claimed[&run_c].job_id, job_c);
    assert_eq!(run_state(&su, run_a).await.0, "cancelled");
}
