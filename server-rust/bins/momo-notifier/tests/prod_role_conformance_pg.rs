//! Production-role conformance (#3377 — the v0.1.16 `momo-notifier` incident).
//!
//! Every other `*_pg.rs` suite provisions roles with the **development** file
//! `bootstrap_roles.sql`, whose `ALTER DEFAULT PRIVILEGES … TO momo_notifier`
//! hands the notifier SELECT/INSERT/UPDATE/DELETE on every table. That is why the
//! share retention sweep (#3319) passed all its tests and then died in production
//! with `permission denied for table work_session_share`: the real notifier
//! role is table-scoped (`bootstrap_runtime_roles.sql`, no DELETE).
//!
//! This suite provisions a **fresh database** exactly the way Railway's api
//! pre-deploy does — `bootstrap_runtime_roles.sql`, then the migrations, then
//! `bootstrap_runtime_roles.sql` again (`momo-migrate` step 6) — and never applies
//! the dev file, but for the one test that is about the dev file itself (#5370 M1,
//! the `dev_roles_file` row below). Then it runs one iteration of each notifier job **as
//! `momo_notifier`** (and its RLS-bound write half as `momo_app`) and fails on any
//! `permission denied`.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:20522/momo \
//!   cargo test -p momo-notifier --test prod_role_conformance_pg -- --ignored --nocapture
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `every_notifier_job_iteration_runs_as_its_production_role` | drop a notifier GRANT the job needs (e.g. `work_session_share`, or #5594's `work_permission_request` read), move a write back onto the notifier pool, or widen #5614's column grant (table SELECT/UPDATE opens the owner-only `preview`) |
//! | `the_notifier_role_has_no_delete_and_no_table_it_does_not_name` | add DELETE / `ALL TABLES` for `momo_notifier` |
//! | `the_helper_read_role_reads_three_channel_seq_columns_of_its_own_workspace_only` (#6870, ADR-0221 증보 D8-a) | widen the `helper-read-channel-seq` grant (`last_seq`, table-level SELECT, a write), drop it (the positive read goes red), or drop FORCE / the `ws_isolation` policy on `channel_seq` |
//! | `a_hosted_work_run_push_and_run_status_trigger_run_as_the_notifier_role` (#3553) | drop `GRANT SELECT (workspace_id, agent_member_id) ON hosted_agent_connection` — the push judgment `wrun` arm and the migration-120 `agent_run` trigger both read it |
//! | `a_hosted_work_run_push_and_run_status_trigger_run_as_the_notifier_role` (#3740) | drop `GRANT SELECT, INSERT ON agent_run_event TO momo_notifier` — the migration-128 ledger trigger appends as the invoking role (verified red: `permission denied for table agent_run_event`) |
//! | `an_approval_audience_is_judged_as_the_production_notifier_role` (ADR-0204 D7, #3928) | drop `GRANT SELECT (workspace_id, member_id, role) ON workspace_membership` — `may_approve_in_tx` reads it for every role-gated card (verified red: `permission denied for table workspace_membership`); or drop a column of the `work_tool_profile` SELECT for default-host eligibility (#8126) |
//! | `the_personal_agent_member_trigger_runs_as_every_role_that_writes_member` (#3591) | drop `GRANT UPDATE ON agent` from a role that can UPDATE `member` (the migration-123 trigger updates `agent` as the invoking role), or add the trigger's table to a lockdown |
//! | `the_other_runtime_roles_reach_every_table_the_migrations_created` | a new table that `app`/`relay`/`worker` cannot read or write, or a cloud-box lockdown, a `scheduled_message*` lockdown (ADR-0208 D3: `momo_app` all four verbs, relay/worker/notifier none), the `self_media_token` lockdown (#4820 C2a L6: `momo_app` SELECT/UPDATE, `momo_worker` SELECT/INSERT/DELETE, relay/notifier none) or the `team_ai_task` lockdown (#4967 r1 M1, v2 #5370: `momo_app` UPDATE and SELECT by column — every column but `delegation_request` —, `momo_worker` SELECT/INSERT/UPDATE, relay/notifier none) that drifts — e.g. dropping the block from `bootstrap_runtime_roles.sql` hands relay and notifier-class write back to the BYPASSRLS roles |
//! | `the_team_ai_task_lockdown_holds_when_the_runtime_roles_file_runs_on_schema_176` (#5370 security review M1) | bring back an early `RETURN` in the `team-ai-task-lockdown` block of `bootstrap_runtime_roles.sql` that skips the block while `delegation_request` is not there yet: on schema 176 (where a deploy runs the roles file first) the `ALL TABLES` grant before it stays, and relay, notifier, `momo_app` and `momo_worker` keep SELECT and DELETE on every tenant's task notes until 177 lands; or hand `momo_app` the table-level `SELECT` back |
//! | `the_team_ai_task_lockdown_holds_when_the_dev_roles_file_runs_on_schema_176` (#5370 security review M1) | the same early `RETURN` in `bootstrap_roles.sql` (the dev file hands the notifier every table too) |
//! | `a_dead_push_token_is_invalidated_by_the_production_notifier_role` (#3930) | drop `GRANT UPDATE (invalidated_at, updated_at) ON push_token TO momo_notifier` — the settle's `UPDATE push_token` dies with `permission denied for table push_token`, and rolls back to its savepoint, so ONLY this suite sees it; widen the grant past those two columns and the denied-write half goes red |
//! | `closing_a_stream_enqueues_its_candidate_as_every_role_that_writes_a_stream` (ADR-0204 증보 1 D8-a, #3987) | revoke `INSERT` on `outbox` from `momo_app` or `momo_worker` (the stream's closing write enqueues the `push_candidate` as the invoking role — the same privilege the 011 trigger already needs for the opening INSERT), or give the outbox a kind-specific lockdown |
//! | `a_woken_uncollected_run_is_ended_by_the_production_notifier_role_with_column_scoped_reads` (ADR-0200 증보 3 E7, #4284) | drop a column from the `hosted_agent_connection` / `hosted_agent_liveness` / `hosted_agent_doorbell_ring` / `agent_provider_pin` GRANT the woken verdict reads (the sweep dies with `permission denied for table …` and rolls back to its savepoint, so ONLY this suite sees it); or grant the notifier `token` / `hosted_agent_doorbell` / a table-level SELECT on the new tables (the denied-read half goes red) |
//! | `a_test_push_runs_as_the_production_app_and_notifier_roles` (ADR-0206 D11·D15, #4341) | drop `momo_app`'s write on the four `notification_rule` test columns or its outbox INSERT (the route's reservation dies with `permission denied`), drop `momo_notifier`'s `outbox` UPDATE or its `push_token`/`device`/`member`/`membership`/`channel_seq` reads (the second drain dies), or give the notifier a way to INSERT `push_system` rows itself |
//! | `a_huddle_start_push_runs_as_the_production_notifier_role` (ADR-0206 증보 6 HN3, #2767) | revoke `GRANT SELECT ON TABLE huddle TO momo_notifier` (judgment dies with `permission denied for table huddle`), or grant `momo_notifier` `UPDATE`/`DELETE` on `huddle` (the denied-write half goes red) |
//! | `an_expired_hosted_proposal_is_swept_by_the_production_notifier_role_without_touching_the_inbox` (ADR-0186 증보 v5 U-f, #4702) | make the approval sweep write the proposer's inbox reference (`append_run_reference_in_tx` from `settle_expired_in_tx`): it dies with `permission denied for table token`, the whole workspace's sweep rolls back and the card stays `pending`; or grant the notifier `token` / a write on the inbox tables (the denied-write half goes red); or drop `momo_app`'s write on the inbox tables (the decision route's reference write goes red) |
//!
//! Why #3553 got through anyway: the first test below already called
//! `judge_targets` as the notifier (Postgres checks table privileges when a
//! statement starts, even for an unknown message id), so it was red from the
//! moment #3533 added `hosted_agent_connection` to the judgment SQL — but nothing
//! ran this suite: it is not wired into any PR gate, only into the manual
//! `scripts/verify_notifier_prod_roles.sh`. The #3553 test also drives a real
//! hosted work run through claim -> judge -> dispatch -> settle and the
//! `agent_run` status trigger, so the proof does not rest on that accident.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};

use momo_agent::{end_parked_run_in_tx, RunStatus};
use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::PgPool;
use momo_drive::StubDriveArchive;
use momo_messaging::{
    opening_stream_props, send_message_in_tx, start_huddle, stream_message_body_in_tx,
    EditedFrameRefs, HuddleActor, MessageType, NewMessage, StreamEdit, STREAM_PROPS_KEY,
};
use momo_notifier::attachment_reclaim::AttachmentReclaimer;
use momo_notifier::avatar_reclaim::AvatarReclaimer;
use momo_notifier::dev_call_retention_sweep::sweep_expired_calls;
use momo_notifier::inbox_retention_sweep::sweep_read_inbox_items;
use momo_notifier::mention_renotify_retention_sweep::sweep_expired_mention_renotify_requests;
use momo_notifier::push::PushDrain;
use momo_notifier::share_retention_sweep::sweep_expired_shares;
use momo_notifier::tool_message_retention_sweep::sweep_expired_tool_messages;
use momo_notifier::webhook_payload_retention_sweep::sweep_expired_webhook_raw_payloads;
use momo_notifier::{
    approval_sweep, control_window_sweep, work_permission_sweep, FixedAdapterResolver, Notifier,
    NotifierConfig, PushConfig,
};
use momo_outbox::{emit_push_system, PushSystemReason};
use momo_push::{
    compute_diagnostics, reserve_test_push_in_tx, settle_dispatch_and_invalidate,
    test_notification_collapse_id, DispatchOutcome, LastTestStatus, PushDispatch, PushDispatcher,
    SettleOutcome, TestPushSlot,
};
use momo_t3::MockProviderAdapter;
use momo_test_support::{
    apply_bootstrap_roles_at as apply_dev_roles, database_url as cluster_url, resolve_psql,
};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use uuid::Uuid;

/// The passwords the runtime file reads through `\getenv`. They match the dev
/// passwords so the shared cluster's other suites keep connecting.
const PASSWORDS: [(&str, &str); 4] = [
    ("MOMO_APP_POSTGRES_PASSWORD", "momo_app_dev_pw"),
    ("RELAY_POSTGRES_PASSWORD", "momo_relay_dev_pw"),
    ("WORKER_POSTGRES_PASSWORD", "momo_worker_dev_pw"),
    ("NOTIFIER_POSTGRES_PASSWORD", "momo_notifier_dev_pw"),
];

fn url_for(database: &str) -> String {
    let base = cluster_url();
    let base = base.split('?').next().unwrap();
    let (head, _) = base.rsplit_once('/').expect("DATABASE_URL has a database");
    format!("{head}/{database}")
}

fn apply_runtime_roles(database_url: &str) {
    let mut command = Command::new(resolve_psql());
    command
        .arg(database_url)
        .args(["-v", "ON_ERROR_STOP=1", "--no-psqlrc", "--quiet"])
        .arg("-f")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../infra/rust/sql/bootstrap_runtime_roles.sql"
        ));
    for (key, value) in PASSWORDS {
        command.env(key, value);
    }
    let status = command.status().expect("spawn psql");
    assert!(status.success(), "bootstrap_runtime_roles.sql failed");
}

/// The two files that provision the runtime roles, for the test that has to try both: production runs
/// [`RolesFile::Runtime`] (Railway's pre-deploy, the compose `runtime-roles` service), the dev and e2e
/// stacks run [`RolesFile::Dev`].
#[derive(Clone, Copy, Debug)]
enum RolesFile {
    Runtime,
    Dev,
}

impl RolesFile {
    fn apply(self, database_url: &str) {
        match self {
            RolesFile::Runtime => apply_runtime_roles(database_url),
            RolesFile::Dev => apply_dev_roles(database_url),
        }
    }
}

/// `bootstrap_runtime_roles.sql` rotates the four runtime roles' passwords and
/// attributes, and roles are cluster-global: only a disposable cluster may be the
/// target. Loopback is accepted; anything else needs an explicit opt-in.
fn assert_disposable_cluster() {
    let options: PgConnectOptions = cluster_url().parse().expect("DATABASE_URL parses");
    let host = options.get_host().to_string();
    let loopback = matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1");
    let opted_in = std::env::var("MOMO_ALLOW_ROLE_REPROVISION").as_deref() == Ok("1");
    assert!(
        loopback || opted_in,
        "refusing to re-provision the runtime roles on non-loopback host {host}; \
         set MOMO_ALLOW_ROLE_REPROVISION=1 only for a disposable cluster"
    );
}

/// Drop databases an earlier panicked run left behind (`finish` never ran).
/// Names carry their creation time, so a sibling test's live database is safe.
async fn drop_stale_databases(admin: &PgPool) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs();
    let names: Vec<String> = sqlx::query_scalar(
        "SELECT datname::text FROM pg_database WHERE datname LIKE 'prodrole\\_%'",
    )
    .fetch_all(admin)
    .await
    .expect("list databases");
    for name in names {
        let created: u64 = name
            .split('_')
            .nth(1)
            .and_then(|secs| secs.parse().ok())
            .unwrap_or(0);
        if now.saturating_sub(created) > 3600 {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {name} WITH (FORCE)"))
                .execute(admin)
                .await
                .expect("drop stale database");
        }
    }
}

/// A throwaway database provisioned the production way. Dropped on `finish`.
struct ProdDb {
    name: String,
    admin: PgPool,
    su: PgPool,
}

/// Copy the migration files numbered below `first_new` into a scratch directory, so that
/// `run_migrations` can lay down "the previous release's schema" before this release's own.
fn migrations_before(first_new: i64) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "momo-migrations-before-{first_new}-{}",
        Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("scratch migrations dir");
    for entry in std::fs::read_dir(default_migrations_dir()).expect("read migrations") {
        let entry = entry.expect("migration entry");
        let name = entry.file_name().to_string_lossy().to_string();
        let number: Option<i64> = name.split('_').next().and_then(|n| n.parse().ok());
        if name.ends_with(".sql") && matches!(number, Some(n) if n < first_new) {
            std::fs::copy(entry.path(), dir.join(&name)).expect("copy migration");
        }
    }
    dir
}

impl ProdDb {
    async fn create() -> ProdDb {
        Self::create_with(None, &[]).await
    }

    /// An **upgrade**: the previous release's schema (every migration below `first_new`)
    /// is already there — with `previous_release_rows` in it — when this release's roles
    /// file runs, before its own migrations (the order Railway's api pre-deploy and the
    /// compose `runtime-roles` service use), and then the rest of the migrations and the
    /// roles file again.
    async fn create_upgrading_from_before(
        first_new: i64,
        previous_release_rows: &[&str],
    ) -> ProdDb {
        Self::create_with(Some(first_new), previous_release_rows).await
    }

    async fn create_with(
        upgrade_from_before: Option<i64>,
        previous_release_rows: &[&str],
    ) -> ProdDb {
        assert_disposable_cluster();
        let admin = PgPoolOptions::new()
            .max_connections(2)
            .connect(&cluster_url())
            .await
            .expect("connect as superuser");
        drop_stale_databases(&admin).await;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_secs();
        let name = format!(
            "prodrole_{now}_{}",
            &Uuid::new_v4().simple().to_string()[..8]
        );
        sqlx::query(&format!("CREATE DATABASE {name}"))
            .execute(&admin)
            .await
            .expect("create database");
        let url = url_for(&name);
        // Same order as Railway's api pre-deploy: roles, migrate, roles again.
        apply_runtime_roles(&url);
        if let Some(first_new) = upgrade_from_before {
            let previous = migrations_before(first_new);
            run_migrations(&url, &previous, SeedMode::None)
                .expect("apply the previous release's migrations");
            let _ = std::fs::remove_dir_all(&previous);
            if !previous_release_rows.is_empty() {
                let previous_pool = PgPoolOptions::new()
                    .max_connections(1)
                    .connect(&url)
                    .await
                    .expect("connect to the previous release's database");
                for statement in previous_release_rows {
                    sqlx::query(statement)
                        .execute(&previous_pool)
                        .await
                        .unwrap_or_else(|error| panic!("seed {statement}: {error}"));
                }
                previous_pool.close().await;
            }
            // This release's pre-deploy runs the roles file on the OLD schema.
            apply_runtime_roles(&url);
        }
        run_migrations(&url, &default_migrations_dir(), SeedMode::None)
            .expect("apply all migrations");
        apply_runtime_roles(&url);
        let su = PgPoolOptions::new()
            .max_connections(4)
            .connect(&url)
            .await
            .expect("connect to the fresh database");
        ProdDb { name, admin, su }
    }

    async fn role(&self, role: &str, password: &str) -> PgPool {
        let options: PgConnectOptions = cluster_url().parse().expect("DATABASE_URL parses");
        PgPoolOptions::new()
            .max_connections(4)
            .connect_with(
                options
                    .database(&self.name)
                    .username(role)
                    .password(password),
            )
            .await
            .unwrap_or_else(|error| panic!("connect as {role}: {error}"))
    }

    async fn finish(self) {
        self.su.close().await;
        sqlx::query(&format!(
            "DROP DATABASE IF EXISTS {} WITH (FORCE)",
            self.name
        ))
        .execute(&self.admin)
        .await
        .expect("drop database");
    }
}

struct NoPush;

#[async_trait::async_trait]
impl PushDispatcher for NoPush {
    async fn dispatch(&self, _dispatch: &PushDispatch) -> DispatchOutcome {
        DispatchOutcome::Accepted {
            apns_status: 200,
            apns_reason: None,
        }
    }
}

/// Records every dispatch (the stand-in for the push relay) and accepts it.
struct RecordingPush {
    sent: Mutex<Vec<PushDispatch>>,
}

#[async_trait::async_trait]
impl PushDispatcher for RecordingPush {
    async fn dispatch(&self, dispatch: &PushDispatch) -> DispatchOutcome {
        self.sent.lock().unwrap().push(dispatch.clone());
        DispatchOutcome::Accepted {
            apns_status: 200,
            apns_reason: None,
        }
    }
}

/// One failing iteration, named by job and role.
struct Report {
    failures: Vec<String>,
}

impl Report {
    fn check<T, E: std::fmt::Display>(&mut self, job: &str, role: &str, result: Result<T, E>) {
        if let Err(error) = result {
            self.failures.push(format!("{job} (as {role}): {error}"));
        }
    }
}

/// Seed an expired shared session and a reclaimable avatar row so the *write*
/// halves of the two-pool jobs really execute, not only their reads.
async fn seed_work(su: &PgPool) {
    let workspace = Uuid::new_v4();
    let member = Uuid::new_v4();
    let channel = Uuid::new_v4();
    let host = Uuid::new_v4();
    let root = Uuid::new_v4();
    let session = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(workspace.to_string())
        .execute(su)
        .await
        .expect("workspace");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', 'p', $3)",
    )
    .bind(member)
    .bind(workspace)
    .bind(member.to_string())
    .execute(su)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', 'c')",
    )
    .bind(channel)
    .bind(workspace)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("channel_seq");
    sqlx::query(
        "INSERT INTO work_host (id, workspace_id, scope, owner_member_id, type, display_name, \
                                public_key, capabilities, last_seen_at) \
         VALUES ($1, $2, 'member', $3, 'app', 'mac', $4, '{}'::jsonb, clock_timestamp())",
    )
    .bind(host)
    .bind(workspace)
    .bind(member)
    .bind("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
    .execute(su)
    .await
    .expect("host");
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, author_member_id, type, props, hlc_ts) \
         VALUES ($1, $2, $3, 1, $4, 'system', '{\"kind\":\"work.session\"}'::jsonb, 1)",
    )
    .bind(root)
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("root message");
    sqlx::query(
        "INSERT INTO work_session (id, workspace_id, channel_id, member_id, host_id, \
                                   root_message_id, tool, label, started_at, origin, folder_label) \
         VALUES ($1, $2, $3, $4, $5, $6, 'shell', 'dev', now() - interval '60 days', \
                 'local_pty', 'momo')",
    )
    .bind(session)
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .bind(host)
    .bind(root)
    .execute(su)
    .await
    .expect("work_session");
    sqlx::query(
        "UPDATE work_session SET status = 'ended', ended_at = now() - interval '40 days' \
          WHERE id = $1",
    )
    .bind(session)
    .execute(su)
    .await
    .expect("end session");
    sqlx::query(
        "INSERT INTO work_session_share (workspace_id, session_id, repo_label, branch, harness, derived_state) \
         VALUES ($1, $2, 'repo', 'main', 'claude', 'done')",
    )
    .bind(workspace)
    .bind(session)
    .execute(su)
    .await
    .expect("share row");
    sqlx::query(
        "INSERT INTO member_avatar_media \
           (workspace_id, member_id, drive_file_id, name, mime, size_bytes, status) \
         VALUES ($1, $2, 'file-1', 'a.png', 'image/png', 10, 'failed')",
    )
    .bind(workspace)
    .bind(member)
    .execute(su)
    .await
    .expect("avatar row");
    // #4443: a completed attachment nothing carries and nothing holds, idle for 40 days —
    // the reclaim's candidate read (column-scoped, as the notifier) and its row delete
    // (as momo_app) both have to run for it to go.
    sqlx::query(
        "INSERT INTO attachment \
           (workspace_id, channel_id, uploader_member_id, drive_file_id, name, mime, size_bytes, \
            status, created_at) \
         VALUES ($1, $2, $3, 'attachment-file-1', 'secret-name.pdf', 'application/pdf', 10, \
                 'complete', now() - interval '40 days')",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("attachment row");
    seed_stop_notice_work(su, workspace, member, channel, host).await;
}

/// #5594: a member Mac that went quiet under a running session that waits on a permission
/// request (the tier sweep orphans it and writes the line; the request is left alone), and a running
/// session on a live Mac whose request passed its deadline (the expiry sweep closes it and writes
/// the line) — both as `momo_notifier`, whose grant on `work_permission_request` is table-scoped.
async fn seed_stop_notice_work(
    su: &PgPool,
    workspace: Uuid,
    member: Uuid,
    channel: Uuid,
    host: Uuid,
) {
    let quiet_host = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO work_host (id, workspace_id, scope, owner_member_id, type, display_name, \
                                public_key, capabilities, last_seen_at) \
         VALUES ($1, $2, 'member', $3, 'workd', 'mac', $4, '{}'::jsonb, \
                 clock_timestamp() - interval '10 minutes')",
    )
    .bind(quiet_host)
    .bind(workspace)
    .bind(member)
    .bind("BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=")
    .execute(su)
    .await
    .expect("quiet host");
    for (seq, session_host, lapsed) in [(2_i64, quiet_host, false), (3_i64, host, true)] {
        let root: Uuid = sqlx::query_scalar(
            "INSERT INTO message (workspace_id, channel_id, seq, author_member_id, type, props, hlc_ts) \
             VALUES ($1, $2, $3, $4, 'system', '{\"kind\":\"work_session\"}'::jsonb, $3) \
             RETURNING id",
        )
        .bind(workspace)
        .bind(channel)
        .bind(seq)
        .bind(member)
        .fetch_one(su)
        .await
        .expect("stop-notice session root");
        let session: Uuid = sqlx::query_scalar(
            "INSERT INTO work_session (workspace_id, channel_id, member_id, host_id, \
                                       root_message_id, tool, label) \
             VALUES ($1, $2, $3, $4, $5, 'claude', 'dev') RETURNING id",
        )
        .bind(workspace)
        .bind(channel)
        .bind(member)
        .bind(session_host)
        .bind(root)
        .fetch_one(su)
        .await
        .expect("stop-notice session");
        sqlx::query(
            "INSERT INTO work_permission_request \
               (workspace_id, work_session_id, host_id, channel_id, request_event_id, options, \
                expires_at) \
             VALUES ($1, $2, $3, $4, $5, \
                     '[{\"option_id\":\"a\",\"kind\":\"allow_once\"}]'::jsonb, \
                     CASE WHEN $6 THEN clock_timestamp() - interval '1 second' \
                          ELSE clock_timestamp() + interval '10 minutes' END)",
        )
        .bind(workspace)
        .bind(session)
        .bind(session_host)
        .bind(channel)
        .bind(Uuid::new_v4())
        .bind(lapsed)
        .execute(su)
        .await
        .expect("stop-notice permission request");
    }
    // #8175: the session of the quiet Mac was called from a message that is deleted since.
    sqlx::query(
        "WITH call AS (INSERT INTO message (workspace_id, channel_id, seq, author_member_id, type, state, \
                                            hlc_ts, deleted_at) \
                       VALUES ($1, $2, 4, $3, 'text', 'deleted', 4, now()) RETURNING id) \
         UPDATE message SET reply_to_id = call.id FROM call \
          WHERE message.workspace_id = $1 AND message.channel_id = $2 AND message.seq = 2",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("a deleted call");
    sqlx::query("UPDATE channel_seq SET last_seq = 4 WHERE channel_id = $1")
        .bind(channel)
        .execute(su)
        .await
        .expect("channel_seq past the seeded roots");
    // #7453: one expired + one fresh row so the dev call retention sweep exercises both the
    // notifier's column-scoped workspace discovery and momo_app's RLS-bound delete.
    let dev_cred = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO dev_credential_call (workspace_id, credential_id, name, result, called_at) \
         VALUES ($1, $2, 'oort_me_read', 'success', now() - interval '721 hours'), \
                ($1, $2, 'oort_me_read', 'success', now() - interval '1 hour')",
    )
    .bind(workspace)
    .bind(dev_cred)
    .execute(su)
    .await
    .expect("seed dev_credential_call rows");
}

#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn every_notifier_job_iteration_runs_as_its_production_role() {
    let db = ProdDb::create().await;
    seed_work(&db.su).await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let app = db.role("momo_app", "momo_app_dev_pw").await;
    let mut report = Report { failures: vec![] };

    let config = NotifierConfig::for_target(url_for(&db.name));
    let service = Notifier::new(
        notifier.clone(),
        config.clone(),
        Arc::new(FixedAdapterResolver::new(Arc::new(
            MockProviderAdapter::mock_a(),
        ))),
    );
    // loops 1 / 2 / 3 — T3 reconcile, tier fallback sweep, lease renewal.
    report.check(
        "t3 reconcile",
        "momo_notifier",
        service.reconcile_once().await,
    );
    report.check(
        "t3 stale sweep",
        "momo_notifier",
        service.sweep_once().await,
    );
    report.check(
        "t3 lease renewal",
        "momo_notifier",
        service.renew_leases_once().await,
    );
    // loop 2b / 2c — approval expiry, control-window lease.
    report.check(
        "approval expiry sweep",
        "momo_notifier",
        approval_sweep::sweep_expired_approvals(&notifier, 32).await,
    );
    report.check(
        "control window sweep",
        "momo_notifier",
        control_window_sweep::sweep_lapsed_control_windows(&notifier, 32).await,
    );
    // loop 2b' — the work-permission expiry sweep (#5594): the read as the notifier, every close
    // and line as momo_app (two pools, #5614 M2).
    report.check(
        "work permission expiry sweep",
        "momo_notifier + momo_app",
        work_permission_sweep::sweep_lapsed_work_permissions(&notifier, &app, 32).await,
    );
    // loop 2c' — share retention.
    report.check(
        "share retention sweep",
        "momo_notifier",
        sweep_expired_shares(&notifier, &app, 32).await,
    );
    // loop 2c'' — inbox retention (#3681): candidate read (notifier) + delete (app).
    report.check(
        "inbox retention sweep",
        "momo_notifier + momo_app",
        sweep_read_inbox_items(&notifier, &app, 32).await,
    );
    // loop 2c''-b — mention renotify retention (#7508): column-scoped candidate read (notifier) + RLS delete (app).
    report.check(
        "mention renotify retention sweep",
        "momo_notifier + momo_app",
        sweep_expired_mention_renotify_requests(&notifier, &app, 32).await,
    );
    // loop 2c''-c — developer call retention (#7453): column-scoped candidate read (notifier) + RLS delete (app).
    report.check(
        "dev call retention sweep",
        "momo_notifier + momo_app",
        sweep_expired_calls(&notifier, &app, 32).await,
    );
    // loop 2c''' — webhook raw payload retention (#6711): candidate read (notifier, column-scoped) + delete (app, RLS).
    report.check(
        "webhook raw payload retention sweep",
        "momo_notifier + momo_app",
        sweep_expired_webhook_raw_payloads(&notifier, &app, 32).await,
    );
    // loop 2c'''' — built-in agent tool message retention (#7414): candidate read (notifier) + in-place blanking UPDATE (app, RLS).
    report.check(
        "tool message retention sweep",
        "momo_notifier + momo_app",
        sweep_expired_tool_messages(&notifier, &app, 30, 32).await,
    );
    // loop 2d — huddle ghost sweep: the candidate read on the notifier pool.
    report.check(
        "huddle sweep candidate read",
        "momo_notifier",
        momo_messaging::huddle_sweep::active_huddles_for_sweep(&notifier, 32).await,
    );
    // loop 2e — avatar reclaim: candidate read (notifier) + settlement (app).
    let reclaimer =
        AvatarReclaimer::new(Arc::new(StubDriveArchive::new("http://drive.invalid")), 10);
    report.check(
        "avatar reclaim",
        "momo_notifier + momo_app",
        reclaimer.sweep_once(&notifier, &app).await,
    );
    // loop 2f — attachment reclaim (#4443). It ships off, so the production default is the
    // dry run: the one cross-tenant read of workspace ids (notifier, column-scoped GRANT)
    // plus the count over the full predicate (app) — and it must delete nothing.
    let dry_run = AttachmentReclaimer::dry_run(10)
        .sweep_once(&notifier, &app)
        .await;
    let dry_run_tally = dry_run.as_ref().ok().and_then(|stats| stats.dry_run);
    report.check(
        "attachment reclaim (dry run, the default)",
        "momo_notifier + momo_app",
        dry_run,
    );
    // …and switched on: the same read, the listing and the delete with its audit row (app).
    let attachment_reclaimer =
        AttachmentReclaimer::new(Arc::new(StubDriveArchive::new("http://drive.invalid")), 10);
    report.check(
        "attachment reclaim",
        "momo_notifier + momo_app",
        attachment_reclaimer.sweep_once(&notifier, &app).await,
    );
    // loop 4 — push drain: claim, and the judgment queries on an unknown message.
    let drain = PushDrain::new(notifier.clone(), PushConfig::for_target(), Arc::new(NoPush));
    report.check(
        "push drain claim",
        "momo_notifier",
        drain.drain_once(8).await,
    );
    {
        let mut conn = notifier.acquire().await.expect("acquire");
        report.check(
            "push judgment",
            "momo_notifier",
            momo_push::judge_targets(&mut conn, Uuid::new_v4(), Uuid::new_v4()).await,
        );
        report.check(
            "push unread badge",
            "momo_notifier",
            momo_push::unread_badge(&mut conn, Uuid::new_v4(), Uuid::new_v4()).await,
        );
    }

    // The write halves really ran (an error-free no-op would prove nothing): the
    // expired payload is gone and the abandoned avatar row is marked reclaimed —
    // both written by `momo_app`, the notifier having no DELETE and no UPDATE on
    // the avatar tables.
    let shares: i64 = sqlx::query_scalar("SELECT count(*) FROM work_session_share")
        .fetch_one(&db.su)
        .await
        .expect("count shares");
    // #5594: both stop notices were written as momo_notifier (the tier sweep swallows a
    // per-candidate error into its stats, so the rows are the proof), the lapsed request was
    // expired by the expiry sweep, and the lost session's request was left to its deadline (the
    // tier sweep does not touch the table).
    let stop_notices: Vec<String> = sqlx::query_scalar(
        "SELECT props->>'code' FROM message WHERE props->>'kind' = 'work_session_notice' \
          ORDER BY props->>'code'",
    )
    .fetch_all(&db.su)
    .await
    .expect("read stop notices");
    // #8175: so was the name of the session it lost, which its deleted call gave it.
    let lost_name: String =
        sqlx::query_scalar("SELECT label FROM work_session WHERE status = 'orphaned'")
            .fetch_one(&db.su)
            .await
            .expect("read the lost session");
    let request_states: Vec<String> =
        sqlx::query_scalar("SELECT status FROM work_permission_request ORDER BY status")
            .fetch_all(&db.su)
            .await
            .expect("read permission requests");
    let unreclaimed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM member_avatar_media WHERE drive_reclaimed_at IS NULL",
    )
    .fetch_one(&db.su)
    .await
    .expect("count avatars");
    let attachments_left: i64 = sqlx::query_scalar("SELECT count(*) FROM attachment")
        .fetch_one(&db.su)
        .await
        .expect("count attachments");
    let dev_calls_left: i64 = sqlx::query_scalar("SELECT count(*) FROM dev_credential_call")
        .fetch_one(&db.su)
        .await
        .expect("count dev_credential_call");
    let dev_call_privileges: (bool, bool, bool, bool, bool, bool, bool) = sqlx::query_as(
        "SELECT has_column_privilege('momo_notifier', 'public.dev_credential_call', 'workspace_id', 'SELECT'), \
                has_column_privilege('momo_notifier', 'public.dev_credential_call', 'called_at', 'SELECT'), \
                has_column_privilege('momo_notifier', 'public.dev_credential_call', 'credential_id', 'SELECT'), \
                has_column_privilege('momo_notifier', 'public.dev_credential_call', 'name', 'SELECT'), \
                has_column_privilege('momo_notifier', 'public.dev_credential_call', 'result', 'SELECT'), \
                has_table_privilege('momo_notifier', 'public.dev_credential_call', 'SELECT'), \
                has_table_privilege('momo_notifier', 'public.dev_credential_call', 'DELETE')",
    )
    .fetch_one(&db.su)
    .await
    .expect("read dev_credential_call privileges");
    // The notifier's grant on `attachment` is column-scoped (#4443): the candidate columns
    // are readable, the Drive id, the file name, the mime and the uploader are not — and
    // the dev bootstrap, which holds table-level grants, cannot show that.
    let readable = sqlx::query(
        "SELECT workspace_id, status, message_id, reserved, unreserved_at, created_at \
           FROM attachment LIMIT 1",
    )
    .fetch_all(&notifier)
    .await;
    let mut unreadable = Vec::new();
    for column in [
        "id",
        "drive_file_id",
        "name",
        "mime",
        "uploader_member_id",
        "channel_id",
        "size_bytes",
    ] {
        let attempt = sqlx::query(&format!("SELECT {column} FROM attachment LIMIT 1"))
            .fetch_all(&notifier)
            .await;
        if attempt.is_ok() {
            unreadable.push(column);
        }
    }
    let sealed = sqlx::query("SELECT attachment_id FROM scheduled_message_attachment LIMIT 1")
        .fetch_all(&notifier)
        .await;
    // #5614 M1: the notifier reads three columns of work_permission_request and writes none.
    let permission_privileges: (bool, bool, bool, bool, bool, bool) = sqlx::query_as(
        "SELECT has_column_privilege('momo_notifier', 'public.work_permission_request', \
                                     'preview', 'SELECT'), \
                has_column_privilege('momo_notifier', 'public.work_permission_request', \
                                     'preview_sha256', 'SELECT'), \
                has_table_privilege('momo_notifier', 'public.work_permission_request', 'SELECT'), \
                has_table_privilege('momo_notifier', 'public.work_permission_request', 'UPDATE'), \
                has_any_column_privilege('momo_notifier', 'public.work_permission_request', \
                                         'UPDATE'), \
                has_column_privilege('momo_notifier', 'public.work_permission_request', \
                                     'expires_at', 'SELECT')",
    )
    .fetch_one(&db.su)
    .await
    .expect("read work_permission_request privileges");
    db.finish().await;
    assert!(
        readable.is_ok(),
        "the production notifier reads the candidate columns of attachment: {readable:?}"
    );
    assert!(
        unreadable.is_empty(),
        "the production notifier must NOT read these attachment columns: {unreadable:?}"
    );
    assert!(
        sealed.is_err(),
        "the reservation table stays sealed from the notifier (ADR-0208 D3)"
    );
    assert_eq!(
        permission_privileges,
        (false, false, false, false, false, true),
        "#5614 M1: momo_notifier reads (workspace_id, status, expires_at) of \
         work_permission_request and nothing else — never the owner-only preview — and writes \
         none of it (preview, preview_sha256, table SELECT, table UPDATE, any column UPDATE, \
         expires_at)"
    );
    assert!(
        report.failures.is_empty(),
        "notifier jobs failed as their production role:\n  {}",
        report.failures.join("\n  ")
    );
    assert_eq!(
        shares, 0,
        "the expired share payload was deleted by the sweep"
    );
    assert_eq!(
        stop_notices,
        vec!["host_lost".to_string(), "permission_expired".to_string()],
        "#5594: both stop notices are written by the production notifier role"
    );
    assert_eq!(
        lost_name,
        momo_t3::session_name::NAME_PLACEHOLDER,
        "#8175: the name of a deleted call is taken out by the production notifier role"
    );
    assert_eq!(
        request_states,
        vec!["expired".to_string(), "pending".to_string()],
        "#5594: the notifier role moves work_permission_request (SELECT, UPDATE grant)"
    );
    assert_eq!(unreclaimed, 0, "the abandoned avatar row was reclaimed");
    assert_eq!(
        attachments_left, 0,
        "the idle unbound attachment was reclaimed (workspace ids read as the notifier, listing and delete as momo_app)"
    );
    assert_eq!(
        dev_calls_left, 1,
        "#7453: the expired dev_credential_call row was deleted by momo_app after momo_notifier discovered its workspace, leaving the fresh row"
    );
    assert_eq!(
        dev_call_privileges,
        (true, true, false, false, false, false, false),
        "#7453: momo_notifier reads only (workspace_id, called_at) on dev_credential_call — never credential_id, name, result, table SELECT or DELETE"
    );
    assert_eq!(
        dry_run_tally,
        Some(momo_messaging::attachment_reclaim::ReclaimTally {
            candidates: 1,
            bytes: 10
        }),
        "the production default counts the one idle file the delete then took, as the production roles"
    );
}

/// **Upgrade order (#4443, migration 150).** The roles file runs before a release's
/// migrations as well as after them, and migration 150 adds `attachment.reserved` /
/// `unreserved_at` — columns the notifier's grant names. On an upgrade the first pass
/// sees the table without the columns; a grant that named them anyway stopped the whole
/// file (`column "reserved" of relation "attachment" does not exist`, ON_ERROR_STOP) and
/// with it the deploy. Every other suite here builds its database from nothing, where the
/// table does not exist yet on the first pass, so none of them could see it.
///
/// The previous release's database also holds a schedule that holds one of two files, so
/// the migration's backfill runs over a **real** reservation row (on an empty table its
/// row-count assertion is 0 = 0 and proves nothing): afterwards the held file is
/// `reserved` and the free one is not.
///
/// Take the existence guard off the grant in `bootstrap_runtime_roles.sql` and this goes
/// red inside `create_upgrading_from_before` (the pre-migrate pass fails); make the
/// backfill set `false`, or miss the row, and the flag assertion (or the migration's own
/// count) goes red.
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn an_upgrade_survives_the_pre_migrate_roles_pass_and_ends_with_the_attachment_grant() {
    const WS: &str = "00000000-0000-4000-8000-0000000000a0";
    const MEMBER: &str = "00000000-0000-4000-8000-0000000000a1";
    const CHANNEL: &str = "00000000-0000-4000-8000-0000000000a2";
    const HELD: &str = "00000000-0000-4000-8000-0000000000a3";
    const FREE: &str = "00000000-0000-4000-8000-0000000000a4";
    const SCHEDULE: &str = "00000000-0000-4000-8000-0000000000a5";
    let previous_release = [
        format!("INSERT INTO workspace (id, slug, name) VALUES ('{WS}', 'upgrade-fixture', 'upgrade-fixture')"),
        format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ('{MEMBER}', '{WS}', 'human', 'u', 'u-upgrade')"
        ),
        format!(
            "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
             VALUES ('{CHANNEL}', '{WS}', 'public', 'upgrade', '{MEMBER}')"
        ),
        format!(
            "INSERT INTO attachment (id, workspace_id, channel_id, uploader_member_id, drive_file_id, \
                                    name, mime, size_bytes, status) \
             VALUES ('{HELD}', '{WS}', '{CHANNEL}', '{MEMBER}', 'upgrade-held', 'a.txt', 'text/plain', 1, 'complete'), \
                    ('{FREE}', '{WS}', '{CHANNEL}', '{MEMBER}', 'upgrade-free', 'b.txt', 'text/plain', 1, 'complete')"
        ),
        format!(
            "INSERT INTO scheduled_message (id, workspace_id, channel_id, author_member_id, body, \
                                            send_at, client_request_id) \
             VALUES ('{SCHEDULE}', '{WS}', '{CHANNEL}', '{MEMBER}', 'later', now() + interval '2 days', \
                     '00000000-0000-4000-8000-0000000000a6')"
        ),
        format!(
            "INSERT INTO scheduled_message_attachment \
               (scheduled_message_id, workspace_id, member_id, attachment_id, position) \
             VALUES ('{SCHEDULE}', '{WS}', '{MEMBER}', '{HELD}', 0)"
        ),
    ];
    let rows: Vec<&str> = previous_release.iter().map(String::as_str).collect();

    let db = ProdDb::create_upgrading_from_before(150, &rows).await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let reads = sqlx::query("SELECT reserved, unreserved_at FROM attachment LIMIT 1")
        .fetch_all(&notifier)
        .await;
    let name = sqlx::query("SELECT name FROM attachment LIMIT 1")
        .fetch_all(&notifier)
        .await;
    let flags: Vec<(String, bool, bool)> = sqlx::query_as(
        "SELECT id::text, reserved, unreserved_at IS NOT NULL FROM attachment ORDER BY id",
    )
    .fetch_all(&db.su)
    .await
    .expect("read the flags");
    db.finish().await;
    assert!(
        reads.is_ok(),
        "after the upgrade the notifier reads the candidate columns: {reads:?}"
    );
    assert!(
        name.is_err(),
        "…and still not the file name: the grant is the six columns of the cross-tenant read only"
    );
    assert_eq!(
        flags,
        vec![
            (HELD.to_string(), true, false),
            (FREE.to_string(), false, false)
        ],
        "the backfill flagged the file the previous release's schedule holds, and only it"
    );
}

impl ProdDb {
    /// An upgrade **stopped between its roles pass and its migration**: a fresh database holding every
    /// migration below `first_new` (the previous release's schema) with `roles` already applied over it,
    /// the way a deploy's pre-migrate step leaves it (Railway runs the roles file first, then `migrate`).
    /// [`ProdDb::create_upgrading_from_before`] runs straight through to the end, so a test that has to
    /// look at the schema in between cannot use it. The rest of the upgrade is
    /// [`ProdDb::run_remaining_migrations`] and then the roles file again.
    async fn create_stopped_before_migration(first_new: i64, roles: RolesFile) -> ProdDb {
        assert_disposable_cluster();
        let admin = PgPoolOptions::new()
            .max_connections(2)
            .connect(&cluster_url())
            .await
            .expect("connect as superuser");
        drop_stale_databases(&admin).await;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_secs();
        // (the name shape of `create_with`, so a run that panics before `finish` is swept by the next one)
        let name = format!(
            "prodrole_{now}_{}",
            &Uuid::new_v4().simple().to_string()[..8]
        );
        sqlx::query(&format!("CREATE DATABASE {name}"))
            .execute(&admin)
            .await
            .expect("create database");
        let url = url_for(&name);
        if matches!(roles, RolesFile::Runtime) {
            // Railway's order: the roles file first, on the empty database (it is made to run before the
            // tables exist), then the migrations, then the roles file again on the old schema
            roles.apply(&url);
        }
        let previous = migrations_before(first_new);
        run_migrations(&url, &previous, SeedMode::None)
            .expect("apply the previous release's migrations");
        let _ = std::fs::remove_dir_all(&previous);
        roles.apply(&url);
        let su = PgPoolOptions::new()
            .max_connections(2)
            .connect(&url)
            .await
            .expect("connect to the stopped upgrade's database");
        ProdDb { name, admin, su }
    }

    /// The migrations a [`ProdDb::create_stopped_before_migration`] database was waiting for.
    fn run_remaining_migrations(&self) {
        run_migrations(
            &url_for(&self.name),
            &default_migrations_dir(),
            SeedMode::None,
        )
        .expect("apply the migrations the stopped upgrade was waiting for");
    }
}

/// What the catalog says about `team_ai_task` at one moment: the columns the table has, and every place a
/// role's privileges differ from what the `team-ai-task-lockdown` block writes (empty = locked as written).
/// The expectation is the block's own: `momo_app` UPDATE on the table and SELECT by column on every column
/// but `delegation_request`, `momo_worker` SELECT/INSERT/UPDATE, relay, notifier and PUBLIC nothing, and
/// DELETE (also TRUNCATE, REFERENCES, TRIGGER) for nobody. `has_table_privilege` and
/// `has_column_privilege` count PUBLIC and role membership, which a hand-read `relacl` would not.
struct TaskPosture {
    columns: Vec<String>,
    table_drift: Vec<String>,
    column_drift: Vec<String>,
}

async fn team_ai_task_posture(su: &PgPool) -> TaskPosture {
    let columns: Vec<String> = sqlx::query_scalar(
        "SELECT attname::text FROM pg_attribute \
          WHERE attrelid = 'public.team_ai_task'::regclass AND attnum > 0 AND NOT attisdropped \
          ORDER BY attnum",
    )
    .fetch_all(su)
    .await
    .expect("team_ai_task columns");
    let table_drift: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s has=%s', r.rolname, p.priv, \
                       has_table_privilege(r.rolname, 'public.team_ai_task', p.priv)) \
           FROM (VALUES ('momo_app'), ('momo_relay'), ('momo_worker'), ('momo_notifier'), ('public')) AS r(rolname) \
           CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv) \
          WHERE has_table_privilege(r.rolname, 'public.team_ai_task', p.priv) \
                IS DISTINCT FROM ((r.rolname = 'momo_app' AND p.priv = 'UPDATE') \
                                  OR (r.rolname = 'momo_worker' AND p.priv IN ('SELECT', 'INSERT', 'UPDATE'))) \
          ORDER BY 1",
    )
    .fetch_all(su)
    .await
    .expect("team_ai_task table privilege scan");
    let column_drift: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s has=%s', r.rolname, a.attname, \
                       has_column_privilege(r.rolname, 'public.team_ai_task', a.attname::text, 'SELECT')) \
           FROM (VALUES ('momo_app'), ('momo_relay'), ('momo_worker'), ('momo_notifier'), ('public')) AS r(rolname) \
           CROSS JOIN pg_attribute a \
          WHERE a.attrelid = 'public.team_ai_task'::regclass AND a.attnum > 0 AND NOT a.attisdropped \
            AND has_column_privilege(r.rolname, 'public.team_ai_task', a.attname::text, 'SELECT') \
                IS DISTINCT FROM (r.rolname = 'momo_worker' \
                                  OR (r.rolname = 'momo_app' AND a.attname <> 'delegation_request')) \
          ORDER BY 1",
    )
    .fetch_all(su)
    .await
    .expect("team_ai_task column privilege scan");
    TaskPosture {
        columns,
        table_drift,
        column_drift,
    }
}

/// #5370 security review M1. A deploy runs the roles file **before** the migrations, so the first deploy
/// that carries migration 177 runs it on schema 176 — where `delegation_request` does not exist yet and the
/// `ALL TABLES` grant at the top of the file has just handed `team_ai_task` (every tenant's task notes) to
/// relay, notifier, `momo_app` and `momo_worker`, DELETE included. The block used to return early in that
/// case and leave all of it standing until 177 landed (and, if 177 failed, until the next good deploy).
/// It now locks the columns that are there: the same posture as before 177, and the same as after it.
///
/// The probe is the catalog at three moments of one upgrade — right after the roles pass on schema 176,
/// right after migration 177 (its own copy of the block), and after the roles pass that follows it — and
/// at each of them relay and notifier hold nothing, nobody holds DELETE, and `momo_app` holds no
/// table-level SELECT but reads every column the table has (but the request sentence once it exists).
async fn the_lockdown_holds_across_an_upgrade_that_runs_the_roles_file_on_schema_176(
    roles: RolesFile,
) {
    let db = ProdDb::create_stopped_before_migration(177, roles).await;
    let on_176 = team_ai_task_posture(&db.su).await;
    db.run_remaining_migrations();
    let after_177 = team_ai_task_posture(&db.su).await;
    roles.apply(&url_for(&db.name));
    let after_roles = team_ai_task_posture(&db.su).await;
    db.finish().await;

    // the probe saw the schema it is about: the table, and not the request column yet
    assert!(
        on_176.columns.len() >= 16 && on_176.columns.iter().any(|c| c == "note"),
        "{roles:?}: the scan must see the table on schema 176, or it proves nothing: {:?}",
        on_176.columns
    );
    assert!(
        !on_176.columns.iter().any(|c| c == "delegation_request"),
        "{roles:?}: schema 176 has no request column yet — the stop is in the wrong place: {:?}",
        on_176.columns
    );
    assert!(
        on_176.table_drift.is_empty(),
        "{roles:?}: after the roles pass on schema 176 the table grants are not the lockdown's \
         (relay and notifier must hold nothing, nobody DELETE, momo_app no table-level SELECT): {:?}",
        on_176.table_drift
    );
    assert!(
        on_176.column_drift.is_empty(),
        "{roles:?}: after the roles pass on schema 176 the column grants are not the lockdown's \
         (momo_app reads every column that exists): {:?}",
        on_176.column_drift
    );
    for (moment, posture) in [
        ("after migration 177", &after_177),
        ("after the roles pass that follows 177", &after_roles),
    ] {
        assert!(
            posture.columns.iter().any(|c| c == "delegation_request"),
            "{roles:?}: {moment}: the request column must exist now: {:?}",
            posture.columns
        );
        assert!(
            posture.table_drift.is_empty(),
            "{roles:?}: {moment}: table grants drifted from the lockdown: {:?}",
            posture.table_drift
        );
        assert!(
            posture.column_drift.is_empty(),
            "{roles:?}: {moment}: column grants drifted from the lockdown (momo_app must not read \
             delegation_request, momo_worker must): {:?}",
            posture.column_drift
        );
    }
}

#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn the_team_ai_task_lockdown_holds_when_the_runtime_roles_file_runs_on_schema_176() {
    the_lockdown_holds_across_an_upgrade_that_runs_the_roles_file_on_schema_176(RolesFile::Runtime)
        .await;
}

#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn the_team_ai_task_lockdown_holds_when_the_dev_roles_file_runs_on_schema_176() {
    the_lockdown_holds_across_an_upgrade_that_runs_the_roles_file_on_schema_176(RolesFile::Dev)
        .await;
}

/// #4443 (owner 승인 2026-10-26, 조건 C): migration 151 removes the file **name** from the
/// `attachment.upload_started` audit rows an older release wrote — and from nothing else.
///
/// The previous release's rows are seeded below schema 151 (the upgrade harness), the rest of the
/// migrations run, and the rows are read back. What the proof pins:
///
/// * the named rows lose exactly the top-level `name` key — a schema-v1 row, a row from the old
///   server that wrote no `schema` key at all, and one in **another workspace** (the scrub is
///   cross-tenant: it runs as the migration role, not as a tenant);
/// * every other key survives, the `schema` string is not rewritten;
/// * rows that must not change do not: a v2 row (no name), another action that has a `name` key
///   (`member.renamed`), another attachment action that happens to carry one, and a `name`
///   nested below the top level (the scrub is top-level only, which is the v1 shape);
/// * no row is lost;
/// * **idempotent**: running the file again changes nothing — not even a row version (`xmin`),
///   so an UPDATE that rewrites rows without a name is caught too.
///
/// Red proof: drop `action = 'attachment.upload_started'` from the UPDATE (`member.renamed` and the
/// completed row lose their `name`); delete a different key than `name` (the named rows keep it);
/// narrow the scrub to `detail->>'schema' = '…v1'` (the schema-less old row keeps its name); drop
/// `detail ? 'name'` (the second run rewrites the v2 row: its `xmin` moves). **Not provable here:**
/// the `SET LOCAL row_security = off` line — this harness connects as a superuser, which bypasses
/// RLS anyway (it is a safety net for a migration role that cannot, exactly as in 150).
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn the_audit_scrub_removes_a_file_name_from_old_upload_rows_and_touches_nothing_else() {
    const WS: &str = "00000000-0000-4000-8000-0000000000d0";
    const WS2: &str = "00000000-0000-4000-8000-0000000000d1";
    const V1: &str = "00000000-0000-4000-8000-0000000000e1";
    const NO_SCHEMA: &str = "00000000-0000-4000-8000-0000000000e2";
    const OTHER_WORKSPACE: &str = "00000000-0000-4000-8000-0000000000e3";
    const V2: &str = "00000000-0000-4000-8000-0000000000e4";
    const OTHER_ACTION: &str = "00000000-0000-4000-8000-0000000000e5";
    const COMPLETED: &str = "00000000-0000-4000-8000-0000000000e6";
    const NESTED: &str = "00000000-0000-4000-8000-0000000000e7";
    const SECRET: &str = "private-payslip-name-visible-nowhere.pdf";

    let audit = |id: &str, workspace: &str, action: &str, detail: &str| {
        format!(
            "INSERT INTO audit_log (id, workspace_id, action, target_type, detail) \
             VALUES ('{id}', '{workspace}', '{action}', 'attachment', '{detail}'::jsonb)"
        )
    };
    let v1_named = format!(
        r#"{{"schema":"momo.attachment.upload_started.v1","channel_id":"c","name":"{SECRET}","mime":"text/plain","size_bytes":"1"}}"#
    );
    let schemaless_named =
        r#"{"name":"old-server-name.pdf","mime":"text/plain","size_bytes":"2"}"#.to_string();
    let v2 = r#"{"schema":"momo.attachment.upload_started.v2","channel_id":"c","mime":"text/plain","size_bytes":"3"}"#;
    let other_action = r#"{"schema":"momo.member.renamed.v1","name":"keep-this-name"}"#;
    let completed = r#"{"schema":"momo.attachment.upload_completed.v1","name":"keep-this-too","expected_mime":"text/plain"}"#;
    let nested = r#"{"schema":"x","file":{"name":"nested-stays"},"mime":"text/plain"}"#;
    let previous_release = [
        format!("INSERT INTO workspace (id, slug, name) VALUES ('{WS}', 'scrub-a', 'scrub-a'), ('{WS2}', 'scrub-b', 'scrub-b')"),
        audit(V1, WS, "attachment.upload_started", &v1_named),
        audit(NO_SCHEMA, WS, "attachment.upload_started", &schemaless_named),
        audit(OTHER_WORKSPACE, WS2, "attachment.upload_started", &v1_named),
        audit(V2, WS, "attachment.upload_started", v2),
        audit(OTHER_ACTION, WS, "member.renamed", other_action),
        audit(COMPLETED, WS, "attachment.upload_completed", completed),
        audit(NESTED, WS, "attachment.upload_started", nested),
    ];
    let rows: Vec<&str> = previous_release.iter().map(String::as_str).collect();

    let db = ProdDb::create_upgrading_from_before(151, &rows).await;

    let ids: Vec<Uuid> = [
        V1,
        NO_SCHEMA,
        OTHER_WORKSPACE,
        V2,
        OTHER_ACTION,
        COMPLETED,
        NESTED,
    ]
    .iter()
    .map(|id| id.parse().expect("uuid"))
    .collect();
    let read_state = |pool: PgPool| {
        let ids = ids.clone();
        async move {
            sqlx::query_as::<_, (String, String, String)>(
                "SELECT id::text, detail::text, xmin::text FROM audit_log \
                  WHERE id = ANY($1) ORDER BY id",
            )
            .bind(ids)
            .fetch_all(&pool)
            .await
            .expect("read the seeded audit rows")
        }
    };
    let detail_is = |id: &'static str, expected: String| {
        let pool = db.su.clone();
        async move {
            sqlx::query_scalar::<_, bool>(
                "SELECT detail = $2::jsonb FROM audit_log WHERE id = $1::uuid",
            )
            .bind(id)
            .bind(expected)
            .fetch_one(&pool)
            .await
            .expect("compare a detail")
        }
    };

    // 1. After the upgrade (migration 151 ran with the rest).
    let first = read_state(db.su.clone()).await;
    assert_eq!(first.len(), 7, "no audit row was lost");
    let v1_scrubbed =
        r#"{"schema":"momo.attachment.upload_started.v1","channel_id":"c","mime":"text/plain","size_bytes":"1"}"#
            .to_string();
    assert!(
        detail_is(V1, v1_scrubbed.clone()).await,
        "v1: only `name` is gone, the schema string and the other keys stay"
    );
    assert!(
        detail_is(
            NO_SCHEMA,
            r#"{"mime":"text/plain","size_bytes":"2"}"#.into()
        )
        .await,
        "the old server's row carried no schema key and lost its name anyway"
    );
    assert!(
        detail_is(OTHER_WORKSPACE, v1_scrubbed).await,
        "the scrub is cross-tenant: another workspace's row is cleaned too"
    );
    assert!(
        detail_is(V2, v2.into()).await,
        "a v2 row (no name) is unchanged"
    );
    assert!(
        detail_is(OTHER_ACTION, other_action.into()).await,
        "another action's `name` is not this scrub's business"
    );
    assert!(
        detail_is(COMPLETED, completed.into()).await,
        "another attachment action's row is unchanged"
    );
    assert!(
        detail_is(NESTED, nested.into()).await,
        "the scrub is top-level only (the v1 shape): a nested `name` stays"
    );
    let still_named: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE action = 'attachment.upload_started' AND detail ? 'name'",
    )
    .fetch_one(&db.su)
    .await
    .expect("count the rows still carrying a name");
    assert_eq!(
        still_named, 0,
        "no upload_started row keeps a top-level name"
    );
    let secret_anywhere: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE detail::text LIKE '%' || $1 || '%'",
    )
    .bind(SECRET)
    .fetch_one(&db.su)
    .await
    .expect("scan every audit detail for the secret name");
    assert_eq!(
        secret_anywhere, 0,
        "the file name appears in no audit detail"
    );

    // 2. Idempotent: the same file again changes nothing — not even a row version.
    let sql = std::fs::read_to_string(
        default_migrations_dir().join("151_audit_attachment_name_scrub.sql"),
    )
    .expect("read migration 151");
    sqlx::raw_sql(&sql)
        .execute(&db.su)
        .await
        .expect("the scrub runs a second time");
    let second = read_state(db.su.clone()).await;
    db.finish().await;
    assert_eq!(
        first, second,
        "a second run is a no-op: same details and the same row versions (an UPDATE that touches \
         a row without a name would move its xmin)"
    );
}

/// A hosted agent's finished `type=work` run, seeded as the production code
/// leaves it: hosted sentinel agent + `hosted_agent_connection`, a succeeded run
/// of 90 s, the requester's `agent.work.queued` audit row, and the agent's answer
/// (`client_msg_id = run_id`) — whose insert fires the 011 trigger and enqueues the
/// push candidate. A second run is parked on an approval for the status trigger.
struct HostedRun {
    workspace: Uuid,
    requester: Uuid,
    answer: Uuid,
    parked_run: Uuid,
    agent: Uuid,
    channel: Uuid,
}

async fn seed_hosted_work_run(su: &PgPool) -> HostedRun {
    let workspace = Uuid::new_v4();
    let requester = Uuid::new_v4();
    let agent = Uuid::new_v4();
    let channel = Uuid::new_v4();
    let device = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(workspace.to_string())
        .execute(su)
        .await
        .expect("workspace");
    for (id, kind, handle) in [(requester, "human", "req"), (agent, "agent", "hosted")] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
             VALUES ($1, $2, $3::member_kind, 'active', $4, $5)",
        )
        .bind(id)
        .bind(workspace)
        .bind(kind)
        .bind(handle)
        .bind(format!("{handle}{}", id.simple()))
        .execute(su)
        .await
        .expect("member");
    }
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, \
                            max_run_steps, owner_human_id, config) \
         VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', 4, 50, $3, \
                 jsonb_build_object('execution_mode', 'hosted_dial_in'))",
    )
    .bind(agent)
    .bind(workspace)
    .bind(requester)
    .execute(su)
    .await
    .expect("agent");
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (workspace_id, agent_member_id, status, created_by, pairing_challenge_hash, \
            pairing_expires_at) \
         VALUES ($1, $2, 'pairing_pending', $3, '\\x00'::bytea, now() + interval '1 hour')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(requester)
    .execute(su)
    .await
    .expect("hosted connection");
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', 'work')",
    )
    .bind(channel)
    .bind(workspace)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("channel_seq");
    for member in [requester, agent] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(workspace)
        .bind(channel)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
    }
    sqlx::query(
        "INSERT INTO device (id, workspace_id, member_id, platform) \
         VALUES ($1, $2, $3, 'ios'::device_platform)",
    )
    .bind(device)
    .bind(workspace)
    .bind(requester)
    .execute(su)
    .await
    .expect("device");
    sqlx::query(
        "INSERT INTO push_token (workspace_id, device_id, member_id, apns_token, env, topic) \
         VALUES ($1, $2, $3, $4, 'sandbox'::push_env, 'kim.dawn.momo.e2e')",
    )
    .bind(workspace)
    .bind(device)
    .bind(requester)
    .bind(Uuid::new_v4().simple().to_string().repeat(2))
    .execute(su)
    .await
    .expect("push token");

    let run = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run \
           (id, workspace_id, agent_member_id, channel_id, status, input, idempotency_key, \
            started_at, finished_at) \
         VALUES ($1, $2, $3, $4, 'succeeded', jsonb_build_object('type', 'work'), $5, \
                 now() - interval '90 seconds', now())",
    )
    .bind(run)
    .bind(workspace)
    .bind(agent)
    .bind(channel)
    .bind(format!("t:{run}"))
    .execute(su)
    .await
    .expect("finished run");
    sqlx::query(
        "INSERT INTO audit_log (workspace_id, actor_member_id, action, target_type, target_id, run_id) \
         VALUES ($1, $2, 'agent.work.queued', 'agent_run', $3, $3)",
    )
    .bind(workspace)
    .bind(requester)
    .bind(run)
    .execute(su)
    .await
    .expect("requester audit row");
    let answer: Uuid = sqlx::query_scalar(
        "INSERT INTO message \
           (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body, \
            client_msg_id, run_id) \
         VALUES ($1, $2, 1, 1, 0, $3, 'text', 'answer', $4, $4) RETURNING id",
    )
    .bind(workspace)
    .bind(channel)
    .bind(agent)
    .bind(run)
    .fetch_one(su)
    .await
    .expect("run answer (fires push_candidate_enqueue_trg)");

    let parked_run = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run \
           (id, workspace_id, agent_member_id, channel_id, status, input, idempotency_key, \
            started_at) \
         VALUES ($1, $2, $3, $4, 'awaiting_approval', jsonb_build_object('type', 'work'), $5, now())",
    )
    .bind(parked_run)
    .bind(workspace)
    .bind(agent)
    .bind(channel)
    .bind(format!("t:{parked_run}"))
    .execute(su)
    .await
    .expect("parked run");
    HostedRun {
        workspace,
        requester,
        answer,
        parked_run,
        agent,
        channel,
    }
}

/// #3553 — the v0.1.18 incident: the push judgment's hosted-work-run arm and the
/// migration-120 `agent_run` status trigger both read `hosted_agent_connection`,
/// which the notifier role could not. Runs the real paths as `momo_notifier`.
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn a_hosted_work_run_push_and_run_status_trigger_run_as_the_notifier_role() {
    let db = ProdDb::create().await;
    let seeded = seed_hosted_work_run(&db.su).await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let mut report = Report { failures: vec![] };

    // The judgment itself, on the real message: the `wrun` arm must select the
    // requester for `work_run_done`.
    {
        let mut conn = notifier.acquire().await.expect("acquire");
        match momo_push::judge_targets(&mut conn, seeded.workspace, seeded.answer).await {
            Ok(targets) => {
                let hit = targets.iter().any(|t| {
                    t.member_id == seeded.requester && t.reason.as_str() == "work_run_done"
                });
                if !hit {
                    report.failures.push(format!(
                        "push judgment (as momo_notifier): no work_run_done target for the requester: {targets:?}"
                    ));
                }
            }
            Err(error) => report
                .failures
                .push(format!("push judgment (as momo_notifier): {error}")),
        }
    }

    // The whole drain: claim → judge → badge → dispatch log → settle.
    let relay = Arc::new(RecordingPush {
        sent: Mutex::new(Vec::new()),
    });
    let drain = PushDrain::new(notifier.clone(), PushConfig::for_target(), relay.clone());
    report.check("push drain", "momo_notifier", drain.drain_once(16).await);
    let sent = relay.sent.lock().unwrap().clone();
    let delivered = sent
        .iter()
        .filter(|d| d.reason == "work_run_done" && d.message_id == seeded.answer.to_string())
        .count();
    if delivered != 1 {
        report.failures.push(format!(
            "push drain (as momo_notifier): expected one work_run_done dispatch, got {delivered}: {sent:?}"
        ));
    }

    // The status trigger: the approval sweep's real statement ends a parked hosted
    // run; migration 120's trigger then reads `hosted_agent_connection` and writes
    // `outbox`, both as the notifier.
    let ended: Result<bool, String> = async {
        let mut tx = notifier.begin().await.map_err(|e| e.to_string())?;
        let ended = end_parked_run_in_tx(
            &mut tx,
            seeded.parked_run,
            RunStatus::TimedOut,
            &serde_json::json!({"code": "approval_expired"}),
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        Ok(ended)
    }
    .await;
    report.check("agent_run status trigger", "momo_notifier", ended.clone());
    if ended == Ok(false) {
        report
            .failures
            .push("agent_run status trigger: the parked run was not ended".to_string());
    }
    let board_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND payload->'data'->>'type' = 'work.run.updated' \
            AND payload->'data'->'payload'->>'run_id' = $2",
    )
    .bind(seeded.workspace)
    .bind(seeded.parked_run.to_string())
    .fetch_one(&db.su)
    .await
    .expect("count board events");

    db.finish().await;
    assert!(
        report.failures.is_empty(),
        "hosted work run paths failed as the production notifier role:\n  {}",
        report.failures.join("\n  ")
    );
    assert!(
        board_events >= 1,
        "the migration-120 trigger wrote a work.run.updated outbox row"
    );
}

/// ADR-0200 D1-4 / D2 (#3744): the two new sweeps do REAL work as their production roles —
/// the stall sweep ends a stalled hosted run as `momo_notifier` (its UPDATE of `agent_run`,
/// the delivery job's retire, the ledger/realtime triggers, the system line, the audit row),
/// and the ledger retention reads as `momo_notifier` and deletes as `momo_app`. The dev
/// bootstrap would hand the notifier every table and pass anyway; this provisions the
/// table-scoped production grants.
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn the_run_stall_and_ledger_retention_sweeps_do_real_work_as_their_production_roles() {
    let db = ProdDb::create().await;
    let seeded = seed_hosted_work_run(&db.su).await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let app = db.role("momo_app", "momo_app_dev_pw").await;

    // a hosted run whose agent claimed it 5 hours ago and never came back
    let stalled = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, status, input, \
                                idempotency_key, started_at, updated_at) \
         VALUES ($1,$2,$3,$4,'running', '{}'::jsonb, $5, now() - interval '5 hours', \
                 now() - interval '4 hours')",
    )
    .bind(stalled)
    .bind(seeded.workspace)
    .bind(seeded.agent)
    .bind(seeded.channel)
    .bind(format!("t:{stalled}"))
    .execute(&db.su)
    .await
    .expect("stalled run");
    sqlx::query(
        "INSERT INTO outbox (workspace_id, kind, status, method, payload, partition_key, \
                             lease_owner, lease_acquired_at, lease_expires_at) \
         VALUES ($1,'agent_job','pending','gateway',$2,$3, uuidv7(), \
                 now() - interval '5 hours', now() - interval '4 hours')",
    )
    .bind(seeded.workspace)
    .bind(serde_json::json!({
        "agent_member_id": seeded.agent.to_string(),
        "run_id": stalled.to_string(),
        "channel_id": seeded.channel.to_string(),
    }))
    .bind(seeded.agent)
    .execute(&db.su)
    .await
    .expect("stalled job");

    // the fixture wrote a message row by hand; bring the channel's counter up to it so the
    // sweep's system line takes the next sequence like any real send
    sqlx::query(
        "UPDATE channel_seq SET last_seq = COALESCE((SELECT max(seq) FROM message WHERE channel_id = $1), 0) \
          WHERE channel_id = $1",
    )
    .bind(seeded.channel)
    .execute(&db.su)
    .await
    .expect("channel_seq catch-up");

    let stats = momo_notifier::run_stall_sweep::sweep_stalled_runs(
        &notifier,
        momo_outbox::StallPolicy::default(),
        32,
    )
    .await
    .expect("the stall sweep runs as the notifier role without a permission error");
    assert_eq!(stats.lease_abandoned, 1, "{stats:?}");
    let (status, code): (String, Option<String>) =
        sqlx::query_as("SELECT status::text, error->>'code' FROM agent_run WHERE id=$1")
            .bind(stalled)
            .fetch_one(&db.su)
            .await
            .unwrap();
    assert_eq!(
        (status.as_str(), code.as_deref()),
        ("timed_out", Some("lease_abandoned"))
    );
    let ledger_last: String = sqlx::query_scalar(
        "SELECT kind FROM agent_run_event WHERE run_id=$1 ORDER BY seq DESC LIMIT 1",
    )
    .bind(stalled)
    .fetch_one(&db.su)
    .await
    .unwrap();
    assert_eq!(
        ledger_last, "timed_out",
        "the ledger trigger appended as the notifier role"
    );
    let frames: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id=$1 AND kind='broadcast' \
           AND payload->'data'->>'type'='agent.run.event' \
           AND lower(payload->'data'->'payload'->>'run_id') = lower($2::text)",
    )
    .bind(seeded.workspace)
    .bind(stalled)
    .fetch_one(&db.su)
    .await
    .unwrap();
    assert!(
        frames >= 1,
        "the realtime trigger emitted as the notifier role"
    );

    // retention: a finished run's ledger past 30 days
    let old = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, status, input, \
                                idempotency_key, finished_at) \
         VALUES ($1,$2,$3,$4,'succeeded','{}'::jsonb,$5, now() - interval '40 days')",
    )
    .bind(old)
    .bind(seeded.workspace)
    .bind(seeded.agent)
    .bind(seeded.channel)
    .bind(format!("t:{old}"))
    .execute(&db.su)
    .await
    .expect("old finished run");
    let retained =
        momo_notifier::run_event_retention_sweep::sweep_expired_run_events(&notifier, &app, 32)
            .await
            .expect("the retention sweep reads as the notifier and deletes as momo_app");
    assert!(retained.deleted >= 1, "{retained:?}");
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM agent_run_event WHERE run_id=$1")
        .bind(old)
        .fetch_one(&db.su)
        .await
        .unwrap();
    assert_eq!(left, 0);
}

#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn dm_expiry_and_stall_lines_run_as_the_production_notifier_without_membership_writes() {
    let db = ProdDb::create().await;
    let seeded = seed_hosted_work_run(&db.su).await;
    sqlx::query("UPDATE channel SET kind='dm', dm_key='admitted:' || id::text WHERE id=$1")
        .bind(seeded.channel)
        .execute(&db.su)
        .await
        .unwrap();
    sqlx::query("INSERT INTO dm_agent_admission(workspace_id,channel_id,agent_member_id,requested_by,trigger_message_id,required_human_ids,expires_at,admitted_at,admitted_after_seq) \
        VALUES($1,$2,$3,$4,$5,ARRAY[$4::uuid],now()+interval '15 minutes',clock_timestamp(),1)")
        .bind(seeded.workspace).bind(seeded.channel).bind(seeded.agent).bind(seeded.requester).bind(seeded.answer)
        .execute(&db.su).await.unwrap();
    sqlx::query("UPDATE channel_seq SET last_seq=1 WHERE channel_id=$1")
        .bind(seeded.channel)
        .execute(&db.su)
        .await
        .unwrap();
    // #3982: expiry settles the request card in place (ADR-0186 v6 R-b) instead of writing a
    // result line, so an approval without a card would prove no write at all. Seed the DM card
    // through the production app role, as the admitted agent.
    let (approval, card) = add_dm_expiry_card(&db, &seeded, seeded.parked_run).await;
    let stalled = Uuid::new_v4();
    sqlx::query("INSERT INTO agent_run(id,workspace_id,agent_member_id,channel_id,status,input,idempotency_key,started_at,updated_at) \
        VALUES($1,$2,$3,$4,'running','{}',$5,now()-interval '5 hours',now()-interval '4 hours')")
        .bind(stalled).bind(seeded.workspace).bind(seeded.agent).bind(seeded.channel).bind(format!("t:{stalled}"))
        .execute(&db.su).await.unwrap();
    sqlx::query("INSERT INTO outbox(workspace_id,kind,status,method,payload,partition_key,lease_owner,lease_acquired_at,lease_expires_at) \
        VALUES($1,'agent_job','pending','gateway',$2,$3,uuidv7(),now()-interval '5 hours',now()-interval '4 hours')")
        .bind(seeded.workspace).bind(serde_json::json!({"agent_member_id":seeded.agent,"run_id":stalled,"channel_id":seeded.channel}))
        .bind(seeded.agent).execute(&db.su).await.unwrap();

    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let actual_role: String = sqlx::query_scalar("SELECT current_user::text")
        .fetch_one(&notifier)
        .await
        .unwrap();
    assert_eq!(actual_role, "momo_notifier");
    let may_update: bool =
        sqlx::query_scalar("SELECT has_any_column_privilege(current_user,'membership','UPDATE')")
            .fetch_one(&notifier)
            .await
            .unwrap();
    assert!(
        !may_update,
        "membership remains SELECT-only for the notifier"
    );
    // ADR-0241 D8 (#8175): 이 공간의 금칙어가 시간 초과 줄에 있는 말이에요. 서버가 쓰는 줄은 금칙어에 대 보지 않고, 이 역할은
    // 설정을 읽지 못해요. 그래서 줄은 적힌 그대로 들어가요.
    sqlx::query("UPDATE workspace SET settings = settings || '{\"message_word_filter\": [\"에이전트가 응답\"]}' WHERE id=$1")
        .bind(seeded.workspace)
        .execute(&db.su)
        .await
        .unwrap();
    for sql in [
        "SELECT settings FROM workspace LIMIT 1",
        "SELECT settings -> 'message_word_filter' FROM workspace LIMIT 1",
    ] {
        let refused = sqlx::query(sql)
            .fetch_optional(&notifier)
            .await
            .expect_err("the notifier reads no settings");
        let code = refused
            .as_database_error()
            .and_then(|e| e.code().map(|code| code.to_string()));
        assert_eq!(code.as_deref(), Some("42501"), "{sql}: {refused}");
    }
    let expired = approval_sweep::sweep_expired_approvals(&notifier, 32)
        .await
        .unwrap();
    assert_eq!(
        expired.expired, 1,
        "the whole expiry transaction must commit in a DM: {expired:?}"
    );
    let stalled_stats = momo_notifier::run_stall_sweep::sweep_stalled_runs(
        &notifier,
        momo_outbox::StallPolicy::default(),
        32,
    )
    .await
    .unwrap();
    assert_eq!(
        stalled_stats.lease_abandoned, 1,
        "the stall line must commit in a DM: {stalled_stats:?}"
    );
    let status: String = sqlx::query_scalar("SELECT status::text FROM approval WHERE id=$1")
        .bind(approval)
        .fetch_one(&db.su)
        .await
        .unwrap();
    assert_eq!(status, "expired");
    let card_status: Option<String> =
        sqlx::query_scalar("SELECT props->>'status' FROM message WHERE id=$1")
            .bind(card)
            .fetch_one(&db.su)
            .await
            .unwrap();
    assert_eq!(
        card_status.as_deref(),
        Some("expired"),
        "the notifier settles the DM card in place"
    );
    // One durable agent-authored message per run: the settled card for the expiry, the
    // timeout line for the stall.
    for run in [seeded.parked_run, stalled] {
        let status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id=$1")
            .bind(run)
            .fetch_one(&db.su)
            .await
            .unwrap();
        assert_eq!(status, "timed_out");
        let lines: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id=$1 AND author_member_id=$2 AND run_id=$3")
            .bind(seeded.channel).bind(seeded.agent).bind(run).fetch_one(&db.su).await.unwrap();
        assert_eq!(lines, 1, "one durable agent-authored line for each sweep");
    }
    let told: String = sqlx::query_scalar("SELECT body FROM message WHERE run_id=$1")
        .bind(stalled)
        .fetch_one(&db.su)
        .await
        .unwrap();
    assert!(told.contains("에이전트가 응답"), "{told}");
    notifier.close().await;
    db.finish().await;
}

#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn the_notifier_role_has_no_delete_and_no_table_it_does_not_name() {
    let db = ProdDb::create().await;
    let offenders: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s', c.relname, p.priv) \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
           CROSS JOIN (VALUES ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv) \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') \
            AND has_table_privilege('momo_notifier', c.oid, p.priv) \
          ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("privilege scan");
    db.finish().await;
    assert!(
        offenders.is_empty(),
        "momo_notifier holds privileges it must never have: {offenders:?}"
    );
}

/// #6870 (ADR-0221 증보 2026-12-11 D8-a, block `helper-read-channel-seq`): on the production
/// provisioning path (runtime roles file → migrations → runtime roles file — the team AI suites run
/// the dev file instead), the team AI's read role holds `channel_seq` by column only: SELECT on
/// `channel_id`, `workspace_id`, `last_readable_seq` and nothing else — no `last_seq`, no
/// table-level privilege, no write. RLS stays ENABLE + FORCE with the one `ws_isolation` policy, so
/// under the role the own workspace's row is read (positive control) and another workspace's is not.
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn the_helper_read_role_reads_three_channel_seq_columns_of_its_own_workspace_only() {
    async fn as_helper_read(
        su: &PgPool,
        workspace: Uuid,
        statement: &str,
    ) -> Result<Vec<(Uuid, Uuid, i64)>, sqlx::Error> {
        let mut tx = su.begin().await?;
        sqlx::query("SET LOCAL ROLE momo_helper_read")
            .execute(&mut *tx)
            .await?;
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(workspace.to_string())
            .execute(&mut *tx)
            .await?;
        let rows = sqlx::query_as(statement).fetch_all(&mut *tx).await;
        tx.rollback().await?;
        rows
    }

    let db = ProdDb::create().await;
    let table_privs: Vec<String> = sqlx::query_scalar(
        "SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p \
          WHERE has_table_privilege('momo_helper_read', 'public.channel_seq', p) ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("table privilege scan");
    let column_privs: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s', a.attname, p.priv) \
           FROM pg_attribute a \
           CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS p(priv) \
          WHERE a.attrelid = 'public.channel_seq'::regclass AND a.attnum > 0 AND NOT a.attisdropped \
            AND has_column_privilege('momo_helper_read', a.attrelid, a.attnum, p.priv) \
          ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("column privilege scan");
    let (rls_on, rls_forced): (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class \
          WHERE oid = 'public.channel_seq'::regclass",
    )
    .fetch_one(&db.su)
    .await
    .expect("rls flags");
    let policies: Vec<String> = sqlx::query_scalar(
        "SELECT polname::text FROM pg_policy WHERE polrelid = 'public.channel_seq'::regclass ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("policies");

    let (ws_a, ws_b, ch_a, ch_b) = (
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    );
    for (ws, ch) in [(ws_a, ch_a), (ws_b, ch_b)] {
        for statement in [
            "INSERT INTO workspace (id, slug, name) VALUES ($1, $1::text, $1::text)",
            "INSERT INTO channel (id, workspace_id, kind, name) \
             VALUES ($2, $1, 'public', 'c6870-' || left(replace($2::text, '-', ''), 8))",
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
             VALUES ($2, $1, 5, 3)",
        ] {
            sqlx::query(statement)
                .bind(ws)
                .bind(ch)
                .execute(&db.su)
                .await
                .unwrap_or_else(|error| panic!("seed {statement}: {error}"));
        }
    }
    let own = as_helper_read(
        &db.su,
        ws_a,
        "SELECT channel_id, workspace_id, last_readable_seq FROM channel_seq ORDER BY 1",
    )
    .await;
    let foreign = as_helper_read(
        &db.su,
        ws_a,
        &format!(
            "SELECT channel_id, workspace_id, last_readable_seq FROM channel_seq WHERE workspace_id = '{ws_b}'"
        ),
    )
    .await;
    let mut refused = Vec::new();
    for statement in [
        "SELECT channel_id, workspace_id, last_seq::bigint FROM channel_seq".to_string(),
        "SELECT channel_id, workspace_id, last_readable_seq FROM channel_seq WHERE last_seq > 0"
            .to_string(),
        "SELECT * FROM channel_seq".to_string(),
        "UPDATE channel_seq SET last_readable_seq = last_readable_seq WHERE false \
         RETURNING channel_id, workspace_id, last_readable_seq"
            .to_string(),
        format!(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) \
             VALUES (gen_random_uuid(), '{ws_a}', 0) \
             RETURNING channel_id, workspace_id, last_readable_seq"
        ),
        "DELETE FROM channel_seq WHERE false RETURNING channel_id, workspace_id, last_readable_seq"
            .to_string(),
    ] {
        let outcome = as_helper_read(&db.su, ws_a, &statement).await;
        let code = outcome
            .as_ref()
            .err()
            .and_then(|error| error.as_database_error())
            .and_then(|error| error.code())
            .map(|code| code.to_string());
        refused.push((statement, code));
    }
    let truncate = {
        let mut tx = db.su.begin().await.expect("begin");
        sqlx::query("SET LOCAL ROLE momo_helper_read")
            .execute(&mut *tx)
            .await
            .expect("set role");
        let outcome = sqlx::query("TRUNCATE channel_seq").execute(&mut *tx).await;
        let _ = tx.rollback().await;
        outcome.err().and_then(|error| {
            error
                .as_database_error()
                .and_then(|e| e.code())
                .map(|c| c.to_string())
        })
    };
    db.finish().await;

    assert!(
        table_privs.is_empty(),
        "momo_helper_read must hold no table-level privilege on channel_seq: {table_privs:?}"
    );
    assert_eq!(
        column_privs,
        vec![
            "channel_id:SELECT".to_string(),
            "last_readable_seq:SELECT".to_string(),
            "workspace_id:SELECT".to_string(),
        ],
        "momo_helper_read holds exactly three column SELECTs on channel_seq"
    );
    assert!(rls_on && rls_forced, "channel_seq keeps RLS ENABLE + FORCE");
    assert_eq!(
        policies,
        vec!["ws_isolation".to_string()],
        "channel_seq keeps its one ws_isolation policy"
    );
    assert_eq!(
        own.expect("the three columns are readable under the role"),
        vec![(ch_a, ws_a, 3)],
        "positive control: the own workspace's row and only that row"
    );
    assert_eq!(
        foreign.expect("an RLS-filtered read is not an error"),
        Vec::new(),
        "another workspace's channel_seq row is invisible under the role"
    );
    for (statement, code) in refused {
        assert_eq!(
            code.as_deref(),
            Some("42501"),
            "momo_helper_read must be refused: {statement}"
        );
    }
    assert_eq!(
        truncate.as_deref(),
        Some("42501"),
        "momo_helper_read must be refused: TRUNCATE channel_seq"
    );
}

/// ADR-0206 증보 1 F1 / #4889 2단계 (migration 165): the `thread_reply` arm of the push judgment
/// reads `thread_follow`, so the production notifier holds **SELECT and nothing else** on it. The
/// writes are the API's and the agent worker's (`momo_app`, `momo_worker`), never the notifier's
/// (its own message lines are `ThreadPolicy::Skip` and never reach the automatic follow), and no
/// role is BYPASSRLS because of this table. Also: the judgment as the production notifier does not
/// die with `permission denied` (Postgres checks table privileges when the statement starts, so an
/// unknown message id is enough to prove the read is granted).
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn the_production_notifier_role_reads_thread_follow_and_writes_nothing_there() {
    let db = ProdDb::create().await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;

    sqlx::query("SELECT count(*) FROM thread_follow")
        .fetch_one(&notifier)
        .await
        .expect("the notifier reads thread_follow (migration 165 + bootstrap_runtime_roles.sql)");
    sqlx::query("SELECT last_read_reply_seq FROM thread_follow WHERE false")
        .fetch_all(&notifier)
        .await
        .expect("the notifier reads the new column too (a table-level SELECT covers it)");

    for (verb, sql) in [
        (
            "INSERT",
            "INSERT INTO thread_follow (workspace_id, channel_id, root_id, member_id, state) \
             SELECT gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'auto' WHERE false",
        ),
        (
            "UPDATE",
            "UPDATE thread_follow SET last_read_reply_seq = last_read_reply_seq WHERE false",
        ),
        ("DELETE", "DELETE FROM thread_follow WHERE false"),
    ] {
        match sqlx::query(sql).execute(&notifier).await {
            Ok(_) => panic!("the production notifier must not {verb} thread_follow"),
            Err(sqlx::Error::Database(error)) if error.code().as_deref() == Some("42501") => {}
            Err(error) => panic!("{verb} thread_follow failed for a reason other than permission: {error}"),
        }
    }

    {
        let mut conn = notifier.acquire().await.expect("acquire");
        let judged = momo_push::judge_targets(&mut conn, Uuid::new_v4(), Uuid::new_v4())
            .await
            .expect("the judgment runs as the production notifier, thread_follow included");
        assert!(judged.is_empty(), "an unknown message notifies nobody");
    }

    notifier.close().await;
    db.finish().await;
}

/// ADR-0206 D4 / #4497 (migration 174): the judgment's Rust tail reads `member_activity`, so the
/// production notifier holds **SELECT and nothing else** on it. The write is the API's (`momo_app`'s
/// heartbeat), never the notifier's.
///
/// This is the one test that can see a missing grant. The tail **fails open** by design (a push must
/// not be lost to a failed look at the clock): without `GRANT SELECT ON member_activity TO
/// momo_notifier` every delay silently turns off and no behaviour test notices. So the tail's own
/// statement is run here as the production notifier and must come back `Ok`, not `permission denied`.
///
/// Sabotage: delete the `member_activity` grant line from `bootstrap_runtime_roles.sql` — the first
/// read and the tail's statement fail.
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn the_production_notifier_role_reads_member_activity_and_writes_nothing_there() {
    let db = ProdDb::create().await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;

    sqlx::query("SELECT seen_at FROM member_activity WHERE false")
        .fetch_all(&notifier)
        .await
        .expect("the notifier reads member_activity (migration 174 + bootstrap_runtime_roles.sql)");

    for (verb, sql) in [
        (
            "INSERT",
            "INSERT INTO member_activity (workspace_id, member_id) \
             SELECT gen_random_uuid(), gen_random_uuid() WHERE false",
        ),
        (
            "UPDATE",
            "UPDATE member_activity SET seen_at = now() WHERE false",
        ),
        ("DELETE", "DELETE FROM member_activity WHERE false"),
    ] {
        match sqlx::query(sql).execute(&notifier).await {
            Ok(_) => panic!("the production notifier must not {verb} member_activity"),
            Err(sqlx::Error::Database(error)) if error.code().as_deref() == Some("42501") => {}
            Err(error) => {
                panic!("{verb} member_activity failed for a reason other than permission: {error}")
            }
        }
    }

    // The tail's real statement, as the production notifier. A phone target with a delayable reason
    // makes it read `member_activity`, `notification_rule`, `read_state` and `message` (an unknown
    // message id is enough: Postgres checks table privileges when the statement starts).
    {
        let workspace = Uuid::new_v4();
        let candidate = momo_push::PushCandidate::decode(
            &serde_json::json!({
                "message_id": Uuid::new_v4(),
                "channel_id": Uuid::new_v4(),
            })
            .to_string(),
        )
        .expect("decode a candidate");
        let target = momo_push::JudgedTarget {
            member_id: Uuid::new_v4(),
            token_id: Uuid::new_v4(),
            device_id: Uuid::new_v4(),
            device_platform: "ios".to_string(),
            apns_token: "t".repeat(64),
            apns_env: "sandbox".to_string(),
            apns_topic: "kim.dawn.momo.e2e".to_string(),
            reason: momo_push::PushReason::Mention,
            kind: None,
            thread_id: Uuid::new_v4(),
            category: momo_push::PushCategory::Mention,
            approval_id: None,
        };
        assert!(momo_push::has_delayable_targets(std::slice::from_ref(
            &target
        )));
        let mut conn = notifier.acquire().await.expect("acquire");
        let refined = momo_push::refine_targets(
            &mut conn,
            workspace,
            &candidate,
            chrono::Utc::now(),
            std::slice::from_ref(&target),
        )
        .await
        .expect("the judgment's tail reads its four tables as the production notifier");
        assert_eq!(
            refined.send.len(),
            1,
            "an unknown message holds nothing back"
        );
    }

    notifier.close().await;
    db.finish().await;
}

/// All table privileges PostgreSQL tracks on regular/partitioned tables.
const LOCKDOWN_TABLE_PRIVS: [&str; 7] = [
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "TRUNCATE",
    "REFERENCES",
    "TRIGGER",
];

/// Column-grantable privileges verified across every live column of every locked-down table.
const LOCKDOWN_COL_PRIVS: [&str; 4] = ["SELECT", "INSERT", "UPDATE", "REFERENCES"];

/// Roles that must always exist in a provisioned `ProdDb` (never silently skipped).
const LOCKDOWN_REQUIRED_ROLES: [&str; 7] = [
    "momo_app",
    "momo_relay",
    "momo_worker",
    "momo_notifier",
    "momo_helper_read",
    "momo_memory",
    "momo_workspace_key_worker",
];

/// Roles checked whenever present in `pg_roles` on the cluster.
const LOCKDOWN_OPTIONAL_ROLES: [&str; 1] = ["momo_platform_admin"];

/// Every role name accepted inside a `lockdown_tables.d/<block>.txt` directive.
const LOCKDOWN_KNOWN_ROLES: [&str; 9] = [
    "momo_app",
    "momo_relay",
    "momo_worker",
    "momo_notifier",
    "momo_platform_admin",
    "momo_helper_read",
    "momo_memory",
    "momo_workspace_key_worker",
    "public",
];

/// Historical blocks that live in `bootstrap_roles.sql` + `bootstrap_runtime_roles.sql` without a
/// migration copy. Any new `-- BEGIN <block>` in the bootstrap files MUST also exist in a
/// migration and match it byte-for-byte.
const BOOTSTRAP_ONLY_SQL_BLOCKS: [&str; 3] = [
    "catalog-readonly-lockdown",
    "cloud-box-lockdown",
    "helper-read",
];

#[derive(Clone, Debug, PartialEq, Eq)]
enum TableCountExpectation {
    Exact(usize),
    Min(usize),
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum ColumnRule {
    Only(BTreeSet<String>),
    Except(BTreeSet<String>),
}

/// One parsed `tests/lockdown_tables.d/<block>.txt` file (#6811, #6864).
#[derive(Clone, Debug)]
struct LockdownBlockSpec {
    file_name: String,
    block_name: String,
    /// Table names or `prefix%` entries declared by the block.
    entries: Vec<String>,
    /// SQL `LIKE` patterns with `_` escaped (`\_`) for the ALL-TABLES exemption scan.
    like_patterns: Vec<String>,
    /// Expected matched public table count.
    table_count: TableCountExpectation,
    /// `(target, role) -> allowed table privileges` (empty set = NONE).
    table_allows: BTreeMap<(String, String), BTreeSet<String>>,
    /// `(target, role, priv_name) -> ColumnRule` (`priv_name` in SELECT/INSERT/UPDATE).
    column_allows: BTreeMap<(String, String, String), ColumnRule>,
}

fn is_valid_sql_ident(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_lowercase())
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

fn is_valid_table_or_prefix(entry: &str) -> bool {
    let stem = entry.strip_suffix('%').unwrap_or(entry);
    is_valid_sql_ident(stem) && (stem.len() == entry.len() || stem.len() >= 3)
}

fn entries_overlap(a: &str, b: &str) -> bool {
    match (a.strip_suffix('%'), b.strip_suffix('%')) {
        (Some(pa), Some(pb)) => pa.starts_with(pb) || pb.starts_with(pa),
        (Some(pa), None) => b.starts_with(pa),
        (None, Some(pb)) => a.starts_with(pb),
        (None, None) => a == b,
    }
}

fn pattern_matches_table(pattern: &str, table: &str) -> bool {
    match pattern.strip_suffix('%') {
        Some(stem) => table.starts_with(stem),
        None => table == pattern,
    }
}

impl LockdownBlockSpec {
    fn matches_table(&self, table: &str) -> bool {
        self.entries
            .iter()
            .any(|entry| pattern_matches_table(entry, table))
    }

    /// Exact-table rule overrides a `prefix%` rule in the same file; unlisted roles hold nothing.
    fn expected_table_privs(&self, table: &str, role: &str) -> BTreeSet<&str> {
        if let Some(privs) = self
            .table_allows
            .get(&(table.to_string(), role.to_string()))
        {
            return privs.iter().map(String::as_str).collect();
        }
        let mut best: Option<(usize, &BTreeSet<String>)> = None;
        for ((target, r), privs) in &self.table_allows {
            if r != role {
                continue;
            }
            if let Some(stem) = target.strip_suffix('%') {
                if table.starts_with(stem) && best.is_none_or(|(len, _)| stem.len() > len) {
                    best = Some((stem.len(), privs));
                }
            }
        }
        best.map(|(_, privs)| privs.iter().map(String::as_str).collect())
            .unwrap_or_default()
    }

    fn expected_col_rule(&self, table: &str, role: &str, priv_name: &str) -> Option<&ColumnRule> {
        if let Some(rule) =
            self.column_allows
                .get(&(table.to_string(), role.to_string(), priv_name.to_string()))
        {
            return Some(rule);
        }
        let mut best: Option<(usize, &ColumnRule)> = None;
        for ((target, r, p), rule) in &self.column_allows {
            if r != role || p != priv_name {
                continue;
            }
            if let Some(stem) = target.strip_suffix('%') {
                if table.starts_with(stem) && best.is_none_or(|(len, _)| stem.len() > len) {
                    best = Some((stem.len(), rule));
                }
            }
        }
        best.map(|(_, rule)| rule)
    }

    fn expected_col_priv(&self, table: &str, col: &str, role: &str, priv_name: &str) -> bool {
        if self.expected_table_privs(table, role).contains(priv_name) {
            return true;
        }
        match self.expected_col_rule(table, role, priv_name) {
            Some(ColumnRule::Only(cols)) => cols.contains(col),
            Some(ColumnRule::Except(cols)) => !cols.contains(col),
            None => false,
        }
    }
}

fn parse_column_rule(file_name: &str, raw: &str) -> Result<ColumnRule, String> {
    let (is_except, csv) = match raw.strip_prefix("except:") {
        Some(rest) => (true, rest),
        None => (false, raw),
    };
    if csv.is_empty() {
        return Err(format!("{file_name}: empty column list in {raw:?}"));
    }
    let mut cols = BTreeSet::new();
    for col in csv.split(',') {
        if !is_valid_sql_ident(col) {
            return Err(format!(
                "{file_name}: invalid column name {col:?} in {raw:?}"
            ));
        }
        if !cols.insert(col.to_string()) {
            return Err(format!("{file_name}: duplicate column {col:?} in {raw:?}"));
        }
    }
    if is_except {
        Ok(ColumnRule::Except(cols))
    } else {
        Ok(ColumnRule::Only(cols))
    }
}

fn parse_lockdown_block_spec(
    file_name: &str,
    block_name: &str,
    text: &str,
) -> Result<LockdownBlockSpec, String> {
    let mut reasons = 0usize;
    let mut entries = Vec::new();
    let mut like_patterns = Vec::new();
    let mut explicit_count: Option<TableCountExpectation> = None;
    let mut table_allows: BTreeMap<(String, String), BTreeSet<String>> = BTreeMap::new();
    let mut column_allows: BTreeMap<(String, String, String), ColumnRule> = BTreeMap::new();

    for (idx, raw_line) in text.lines().enumerate() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(reason) = line.strip_prefix('#') {
            reasons += usize::from(!reason.trim().is_empty());
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        match parts.as_slice() {
            [entry] => {
                if !is_valid_table_or_prefix(entry) {
                    return Err(format!(
                        "{file_name}:{}: {entry:?} is not a table name or prefix%",
                        idx + 1
                    ));
                }
                if entries.iter().any(|seen| seen == entry) {
                    return Err(format!("{file_name}:{}: {entry} is listed twice", idx + 1));
                }
                entries.push((*entry).to_string());
                like_patterns.push(entry.replace('_', "\\_"));
            }
            ["expect-tables", count_str] => {
                if explicit_count.is_some() {
                    return Err(format!(
                        "{file_name}:{}: duplicate table count expectation",
                        idx + 1
                    ));
                }
                let n: usize = count_str.parse().map_err(|_| {
                    format!(
                        "{file_name}:{}: invalid expect-tables {count_str:?}",
                        idx + 1
                    )
                })?;
                if n == 0 {
                    return Err(format!(
                        "{file_name}:{}: expect-tables must be >= 1",
                        idx + 1
                    ));
                }
                explicit_count = Some(TableCountExpectation::Exact(n));
            }
            ["min-tables", count_str] => {
                if explicit_count.is_some() {
                    return Err(format!(
                        "{file_name}:{}: duplicate table count expectation",
                        idx + 1
                    ));
                }
                let n: usize = count_str.parse().map_err(|_| {
                    format!("{file_name}:{}: invalid min-tables {count_str:?}", idx + 1)
                })?;
                if n == 0 {
                    return Err(format!("{file_name}:{}: min-tables must be >= 1", idx + 1));
                }
                explicit_count = Some(TableCountExpectation::Min(n));
            }
            ["allow", target, role, privs_csv] => {
                if !is_valid_table_or_prefix(target) {
                    return Err(format!(
                        "{file_name}:{}: invalid allow target {target:?}",
                        idx + 1
                    ));
                }
                if !LOCKDOWN_KNOWN_ROLES.contains(role) {
                    return Err(format!("{file_name}:{}: unknown role {role:?}", idx + 1));
                }
                let mut privs = BTreeSet::new();
                if *privs_csv != "NONE" {
                    for priv_name in privs_csv.split(',') {
                        if !LOCKDOWN_TABLE_PRIVS.contains(&priv_name) {
                            return Err(format!(
                                "{file_name}:{}: unknown table privilege {priv_name:?}",
                                idx + 1
                            ));
                        }
                        if !privs.insert(priv_name.to_string()) {
                            return Err(format!(
                                "{file_name}:{}: duplicate privilege {priv_name:?}",
                                idx + 1
                            ));
                        }
                    }
                }
                let key = ((*target).to_string(), (*role).to_string());
                if table_allows.insert(key, privs).is_some() {
                    return Err(format!(
                        "{file_name}:{}: duplicate allow rule for ({target}, {role})",
                        idx + 1
                    ));
                }
            }
            [directive @ ("col-select" | "col-insert" | "col-update"), target, role, col_spec] => {
                if !is_valid_table_or_prefix(target) {
                    return Err(format!(
                        "{file_name}:{}: invalid {directive} target {target:?}",
                        idx + 1
                    ));
                }
                if !LOCKDOWN_KNOWN_ROLES.contains(role) {
                    return Err(format!("{file_name}:{}: unknown role {role:?}", idx + 1));
                }
                let priv_name = match *directive {
                    "col-select" => "SELECT",
                    "col-insert" => "INSERT",
                    "col-update" => "UPDATE",
                    _ => unreachable!(),
                };
                let rule = parse_column_rule(file_name, col_spec)?;
                let key = (
                    (*target).to_string(),
                    (*role).to_string(),
                    priv_name.to_string(),
                );
                if column_allows.insert(key, rule).is_some() {
                    return Err(format!(
                        "{file_name}:{}: duplicate {directive} rule for ({target}, {role})",
                        idx + 1
                    ));
                }
            }
            _ => {
                return Err(format!(
                    "{file_name}:{}: unrecognized directive {line:?}",
                    idx + 1
                ));
            }
        }
    }

    if reasons == 0 || entries.is_empty() {
        return Err(format!(
            "{file_name}: needs a # reason line and at least one table"
        ));
    }
    if table_allows.is_empty() && column_allows.is_empty() {
        return Err(format!(
            "{file_name}: must declare at least one `allow` or `col-*` privilege rule"
        ));
    }

    // Disallow overlapping prefix% patterns within one file so precedence stays unambiguous.
    let prefixes: Vec<&str> = entries.iter().filter_map(|e| e.strip_suffix('%')).collect();
    for (i, a) in prefixes.iter().enumerate() {
        for b in &prefixes[i + 1..] {
            if a.starts_with(b) || b.starts_with(a) {
                return Err(format!(
                    "{file_name}: overlapping prefix entries {a}% and {b}%"
                ));
            }
        }
    }

    let has_prefix = !prefixes.is_empty();
    let table_count = match (has_prefix, explicit_count) {
        (true, Some(expect)) => expect,
        (true, None) => {
            return Err(format!(
                "{file_name}: prefix% entry requires `expect-tables <N>` or `min-tables <N>`"
            ));
        }
        (false, None) => TableCountExpectation::Exact(entries.len()),
        (false, Some(TableCountExpectation::Exact(n))) if n == entries.len() => {
            TableCountExpectation::Exact(n)
        }
        (false, Some(TableCountExpectation::Exact(n))) => {
            return Err(format!(
                "{file_name}: expect-tables {n} disagrees with {} listed exact tables",
                entries.len()
            ));
        }
        (false, Some(TableCountExpectation::Min(_))) => {
            return Err(format!(
                "{file_name}: min-tables is only valid with a prefix% entry"
            ));
        }
    };

    // Every rule target must belong to the tables/patterns declared by this same block file.
    let target_covered = |target: &str| -> bool {
        if target.ends_with('%') {
            entries.iter().any(|e| e == target)
        } else {
            entries.iter().any(|e| pattern_matches_table(e, target))
        }
    };
    for (target, _) in table_allows.keys() {
        if !target_covered(target) {
            return Err(format!(
                "{file_name}: allow target {target:?} is outside the file's declared tables {entries:?}"
            ));
        }
    }
    for (target, role, priv_name) in column_allows.keys() {
        if !target_covered(target) {
            return Err(format!(
                "{file_name}: column rule target {target:?} is outside the file's declared tables {entries:?}"
            ));
        }
        // Check effective table privileges (exact OR inherited prefix%), not only exact key:
        // otherwise `allow foo_% role SELECT` + `col-select foo_bar role id` would silently let
        // table-level SELECT shadow the column restriction.
        let effective_table_privs: Option<&BTreeSet<String>> = table_allows
            .get(&(target.clone(), role.clone()))
            .or_else(|| {
                if target.ends_with('%') {
                    return None;
                }
                let mut best: Option<(usize, &BTreeSet<String>)> = None;
                for ((allow_target, allow_role), privs) in &table_allows {
                    if allow_role != role {
                        continue;
                    }
                    if let Some(stem) = allow_target.strip_suffix('%') {
                        if target.starts_with(stem) && best.is_none_or(|(len, _)| stem.len() > len)
                        {
                            best = Some((stem.len(), privs));
                        }
                    }
                }
                best.map(|(_, privs)| privs)
            });
        if effective_table_privs.is_some_and(|privs| privs.contains(priv_name)) {
            return Err(format!(
                "{file_name}: redundant column {priv_name} rule for ({target}, {role}) — table-level {priv_name} already granted (add `allow {target} {role} NONE` to override a prefix rule)"
            ));
        }
    }

    Ok(LockdownBlockSpec {
        file_name: file_name.to_string(),
        block_name: block_name.to_string(),
        entries,
        like_patterns,
        table_count,
        table_allows,
        column_allows,
    })
}

/// Every table a lockdown block takes out of the ALL-TABLES grant AND its expected table/column
/// privilege posture, read fail-closed from `tests/lockdown_tables.d/` (#6811, #6864): one
/// `<block>.txt` per lockdown block of `infra/rust/sql/bootstrap_runtime_roles.sql`, so a new
/// lockdown adds one file without editing `prod_role_conformance_pg.rs`.
fn load_lockdown_block_specs() -> Vec<LockdownBlockSpec> {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/lockdown_tables.d");
    let sql_dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../infra/rust/sql");
    let roles = std::fs::read_to_string(format!("{sql_dir}/bootstrap_runtime_roles.sql"))
        .expect("read bootstrap_runtime_roles.sql");
    // A block may also live in its own file under `lockdown.d/` once the roles file is split.
    let block_files: Vec<String> = std::fs::read_dir(format!("{sql_dir}/lockdown.d"))
        .map(|entries| {
            entries
                .map(|entry| std::fs::read_to_string(entry.expect("lockdown.d entry").path()))
                .collect::<Result<_, _>>()
                .expect("read lockdown.d")
        })
        .unwrap_or_default();
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap_or_else(|error| panic!("read {dir}: {error}"))
        .map(|entry| {
            entry
                .expect("lockdown_tables.d entry")
                .file_name()
                .into_string()
                .expect("utf-8 file name")
        })
        .collect();
    names.sort();
    assert!(
        !names.is_empty(),
        "{dir} is empty: the exemption list must not vanish"
    );
    let mut specs: Vec<LockdownBlockSpec> = Vec::new();
    let mut seen_entries: Vec<(String, String)> = Vec::new();
    for name in names {
        let block = name
            .strip_suffix(".txt")
            .unwrap_or_else(|| panic!("{dir}/{name}: only <block>.txt files belong here"));
        // Whole block name: `-- BEGIN <block> (` — a truncated name (`work-item`) is no block.
        let marker = format!("-- BEGIN {block} ");
        assert!(
            roles.contains(&marker) || block_files.iter().any(|text| text.contains(&marker)),
            "{name}: no lockdown block {block} in bootstrap_runtime_roles.sql"
        );
        let text = std::fs::read_to_string(format!("{dir}/{name}"))
            .unwrap_or_else(|error| panic!("read {dir}/{name}: {error}"));
        let spec = parse_lockdown_block_spec(&name, block, &text)
            .unwrap_or_else(|error| panic!("{error}"));
        for entry in &spec.entries {
            for (prev_file, prev_entry) in &seen_entries {
                assert!(
                    !entries_overlap(prev_entry, entry),
                    "{name}: entry {entry:?} overlaps {prev_entry:?} in {prev_file}"
                );
            }
            seen_entries.push((name.clone(), entry.clone()));
        }
        specs.push(spec);
    }
    specs
}

/// Extract every `-- BEGIN <name> ...` / `-- END <name>` block from a SQL file.
/// Returns `block_name -> (begin_byte_offset, exact_block_text)`.
fn extract_sql_marked_blocks(
    text: &str,
    label: &str,
) -> Result<BTreeMap<String, (usize, String)>, String> {
    let mut blocks: BTreeMap<String, (usize, String)> = BTreeMap::new();
    let mut current: Option<(String, usize, Vec<&str>)> = None;
    let mut byte_offset = 0usize;
    for (line_idx, raw_line) in text.split_inclusive('\n').enumerate() {
        let line_no = line_idx + 1;
        let line = raw_line.trim_end_matches(['\r', '\n']);
        if let Some(rest) = line.strip_prefix("-- BEGIN ") {
            let name = rest.split_whitespace().next().unwrap_or("");
            if name.is_empty()
                || !name
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
            {
                return Err(format!("{label}:{line_no}: invalid BEGIN marker {line:?}"));
            }
            if let Some((open, _, _)) = &current {
                return Err(format!(
                    "{label}:{line_no}: nested BEGIN {name} inside unclosed {open}"
                ));
            }
            current = Some((name.to_string(), byte_offset, vec![line]));
        } else if let Some(rest) = line.strip_prefix("-- END ") {
            let name = rest.trim();
            let Some((open, start, mut lines)) = current.take() else {
                return Err(format!(
                    "{label}:{line_no}: stray END {name} with no matching BEGIN"
                ));
            };
            if open != name {
                return Err(format!(
                    "{label}:{line_no}: END {name} does not match open BEGIN {open}"
                ));
            }
            lines.push(line);
            let body = lines.join("\n");
            if blocks.insert(open.clone(), (start, body)).is_some() {
                return Err(format!(
                    "{label}:{line_no}: duplicate block {open} in the same file"
                ));
            }
        } else if let Some((_, _, lines)) = &mut current {
            lines.push(line);
        }
        byte_offset += raw_line.len();
    }
    if let Some((open, _, _)) = current {
        return Err(format!("{label}: unclosed BEGIN {open}"));
    }
    Ok(blocks)
}

fn first_diff_line(a: &str, b: &str) -> String {
    a.lines()
        .zip(b.lines())
        .position(|(x, y)| x != y)
        .map_or_else(
            || {
                format!(
                    "line count ({} vs {})",
                    a.lines().count(),
                    b.lines().count()
                )
            },
            |i| format!("line {}", i + 1),
        )
}

/// Find the byte offset in `text` of the last occurrence of a SQL phrase, matching
/// ASCII-case-insensitively and treating any run of ASCII whitespace as one space.
fn rfind_sql_phrase(text: &str, normalized_upper_phrase: &str) -> Option<usize> {
    let mut norm = String::with_capacity(text.len());
    let mut orig_offsets: Vec<usize> = Vec::with_capacity(text.len());
    let mut prev_ws = false;
    for (idx, ch) in text.char_indices() {
        if ch.is_ascii_whitespace() {
            if !prev_ws {
                norm.push(' ');
                orig_offsets.push(idx);
                prev_ws = true;
            }
        } else {
            let up = ch.to_ascii_uppercase();
            let mut buf = [0u8; 4];
            let s = up.encode_utf8(&mut buf);
            norm.push_str(s);
            for _ in 0..s.len() {
                orig_offsets.push(idx);
            }
            prev_ws = false;
        }
    }
    norm.rfind(normalized_upper_phrase)
        .map(|pos| orig_offsets[pos])
}

/// Verify byte-for-byte parity of EVERY `-- BEGIN <block>` ... `-- END <block>` across:
///   1. `bootstrap_roles.sql` and `bootstrap_runtime_roles.sql` (same set, same bytes, and every
///      block placed after `ON ALL TABLES IN SCHEMA public` and `ALTER DEFAULT PRIVILEGES`), and
///   2. the latest (highest-numbered) `server/Migrations/*.sql` file carrying that block (#6864).
fn verify_lockdown_block_parity(
    dev_sql: &str,
    prod_sql: &str,
    migrations: &[(i64, String, String)],
) -> Result<(usize, usize), Vec<String>> {
    let mut errors = Vec::new();
    let dev_blocks = match extract_sql_marked_blocks(dev_sql, "bootstrap_roles.sql") {
        Ok(b) => b,
        Err(e) => return Err(vec![e]),
    };
    let prod_blocks = match extract_sql_marked_blocks(prod_sql, "bootstrap_runtime_roles.sql") {
        Ok(b) => b,
        Err(e) => return Err(vec![e]),
    };

    for (label, text, blocks) in [
        ("bootstrap_roles.sql", dev_sql, &dev_blocks),
        ("bootstrap_runtime_roles.sql", prod_sql, &prod_blocks),
    ] {
        let last_all_tables = rfind_sql_phrase(text, "ON ALL TABLES IN SCHEMA PUBLIC");
        let last_default_priv = rfind_sql_phrase(text, "ALTER DEFAULT PRIVILEGES");
        if last_all_tables.is_none() {
            errors.push(format!(
                "{label}: missing `ON ALL TABLES IN SCHEMA public` anchor"
            ));
        }
        if last_default_priv.is_none() {
            errors.push(format!(
                "{label}: missing `ALTER DEFAULT PRIVILEGES` anchor"
            ));
        }
        for (name, (offset, _)) in blocks {
            if let Some(pos) = last_all_tables {
                if *offset <= pos {
                    errors.push(format!(
                        "{label}: {name} appears before `ON ALL TABLES IN SCHEMA public`"
                    ));
                }
            }
            if let Some(pos) = last_default_priv {
                if *offset <= pos {
                    errors.push(format!(
                        "{label}: {name} appears before `ALTER DEFAULT PRIVILEGES`"
                    ));
                }
            }
        }
    }

    for (name, (_, dev_body)) in &dev_blocks {
        match prod_blocks.get(name) {
            None => errors.push(format!(
                "{name}: present in bootstrap_roles.sql but missing from bootstrap_runtime_roles.sql"
            )),
            Some((_, prod_body)) if dev_body != prod_body => {
                errors.push(format!(
                    "{name}: bootstrap_roles.sql and bootstrap_runtime_roles.sql differ at {}",
                    first_diff_line(dev_body, prod_body)
                ));
            }
            Some(_) => {}
        }
    }
    for name in prod_blocks.keys() {
        if !dev_blocks.contains_key(name) {
            errors.push(format!(
                "{name}: present in bootstrap_runtime_roles.sql but missing from bootstrap_roles.sql"
            ));
        }
    }

    let mut ordered_migrations: Vec<&(i64, String, String)> = migrations.iter().collect();
    ordered_migrations.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut latest_mig: BTreeMap<String, (i64, String, String)> = BTreeMap::new();
    for (num, file_name, sql) in ordered_migrations {
        match extract_sql_marked_blocks(sql, file_name) {
            Ok(blocks) => {
                for (name, (_, body)) in blocks {
                    latest_mig.insert(name, (*num, file_name.clone(), body));
                }
            }
            Err(e) => errors.push(e),
        }
    }

    for (name, (_, mig_file, mig_body)) in &latest_mig {
        let Some((_, dev_body)) = dev_blocks.get(name) else {
            errors.push(format!(
                "{name}: present in migration {mig_file} but missing from bootstrap_roles.sql"
            ));
            continue;
        };
        if !prod_blocks.contains_key(name) {
            continue;
        }
        // Historical pre-freeze exception (#3186 / #3200 L-9): migration 101 is frozen while later
        // migrations added worker-only `mem_*` functions to the bootstrap block. If a newer
        // migration ever re-issues `mem-lockdown`, it must match byte-for-byte like every other block.
        if name == "mem-lockdown" && mig_file == "101_mem_lockdown_hardening.sql" {
            for fn_line in mig_body
                .lines()
                .map(str::trim)
                .filter(|line| line.starts_with("'mem_") && line.contains('('))
            {
                let sig = fn_line.trim_end_matches(',');
                if !dev_body.contains(sig) {
                    errors.push(format!(
                        "mem-lockdown: bootstrap block dropped migration-101 function {sig}"
                    ));
                }
            }
            continue;
        }
        if mig_body != dev_body {
            errors.push(format!(
                "{name}: latest migration {mig_file} differs from bootstrap role files at {}",
                first_diff_line(mig_body, dev_body)
            ));
        }
    }

    for name in dev_blocks.keys() {
        if !latest_mig.contains_key(name) && !BOOTSTRAP_ONLY_SQL_BLOCKS.contains(&name.as_str()) {
            errors.push(format!(
                "{name}: present in bootstrap role files but missing from server/Migrations/*.sql"
            ));
        }
    }
    for allow_only in BOOTSTRAP_ONLY_SQL_BLOCKS {
        if !dev_blocks.contains_key(allow_only) {
            errors.push(format!(
                "{allow_only}: stale BOOTSTRAP_ONLY_SQL_BLOCKS entry (block vanished from bootstrap files)"
            ));
        } else if let Some((_, mig_file, _)) = latest_mig.get(allow_only) {
            errors.push(format!(
                "{allow_only}: stale BOOTSTRAP_ONLY_SQL_BLOCKS entry (now exists in {mig_file})"
            ));
        }
    }

    if errors.is_empty() {
        Ok((dev_blocks.len(), latest_mig.len()))
    } else {
        Err(errors)
    }
}

/// The lockdown spec files parse without a database (PR CI): every file names a real lockdown
/// block, carries a reason, lists valid table/prefix patterns, and declares non-empty, valid
/// privilege rules (#6811, #6864).
#[test]
fn lockdown_tables_d_names_real_blocks_and_parses() {
    let specs = load_lockdown_block_specs();
    assert!(
        specs.len() >= 22,
        "expected at least 22 lockdown spec files, got {}",
        specs.len()
    );
    assert!(
        specs
            .iter()
            .flat_map(|s| s.like_patterns.iter())
            .any(|pattern| pattern == "message\\_ref"),
        "the loader must escape `_` so an exact name matches only itself"
    );
    // Negative controls on the parser itself (no DB needed).
    for (case, bad) in [
        ("missing allow rules", "# reason\nfoo_table\n"),
        (
            "prefix without table count",
            "# reason\nfoo_%\nallow foo_% momo_app SELECT\n",
        ),
        (
            "unknown role",
            "# reason\nfoo_table\nallow foo_table momo_ghost SELECT\n",
        ),
        (
            "unknown privilege",
            "# reason\nfoo_table\nallow foo_table momo_app EXECUTE\n",
        ),
        (
            "duplicate allow",
            "# reason\nfoo_table\nallow foo_table momo_app SELECT\nallow foo_table momo_app UPDATE\n",
        ),
        (
            "target outside declared tables",
            "# reason\nfoo_table\nallow bar_table momo_app SELECT\n",
        ),
        (
            "redundant column rule when table SELECT already granted",
            "# reason\nfoo_table\nallow foo_table momo_app SELECT\ncol-select foo_table momo_app id\n",
        ),
        (
            "prefix allow silently shadows exact col-select without NONE override",
            "# reason\nfoo_%\nexpect-tables 1\nallow foo_% momo_app SELECT\ncol-select foo_secret momo_app id\n",
        ),
        (
            "empty except column list",
            "# reason\nfoo_table\nallow foo_table momo_app UPDATE\ncol-select foo_table momo_app except:\n",
        ),
        (
            "mismatched expect-tables for exact names",
            "# reason\nfoo_table\nexpect-tables 2\nallow foo_table momo_app SELECT\n",
        ),
    ] {
        assert!(
            parse_lockdown_block_spec("bad-lockdown.txt", "bad-lockdown", bad).is_err(),
            "parser must reject {case}"
        );
    }
}

/// Every `-- BEGIN <block>` ... `-- END <block>` in `bootstrap_roles.sql`,
/// `bootstrap_runtime_roles.sql`, and the latest `server/Migrations/*.sql` carrying that block
/// is byte-for-byte identical (#6864). Runs without a database (PR CI).
#[test]
fn all_lockdown_blocks_match_between_role_files_and_latest_migration() {
    let sql_dir = PathBuf::from(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql"
    ));
    let dev_sql =
        std::fs::read_to_string(sql_dir.join("bootstrap_roles.sql")).expect("bootstrap_roles.sql");
    let prod_sql = std::fs::read_to_string(sql_dir.join("bootstrap_runtime_roles.sql"))
        .expect("bootstrap_runtime_roles.sql");
    let mut migrations = Vec::new();
    for entry in std::fs::read_dir(default_migrations_dir()).expect("read server/Migrations") {
        let entry = entry.expect("migration dir entry");
        let name = entry.file_name().into_string().expect("utf-8 filename");
        if !name.ends_with(".sql") {
            continue;
        }
        let num: i64 = name
            .split('_')
            .next()
            .and_then(|n| n.parse().ok())
            .unwrap_or_else(|| panic!("migration filename missing numeric prefix: {name}"));
        let sql =
            std::fs::read_to_string(entry.path()).unwrap_or_else(|e| panic!("read {name}: {e}"));
        migrations.push((num, name, sql));
    }
    let (total_blocks, migration_blocks) =
        verify_lockdown_block_parity(&dev_sql, &prod_sql, &migrations).unwrap_or_else(|errors| {
            panic!("lockdown block parity failed:\n  {}", errors.join("\n  "))
        });
    let prod_blocks =
        extract_sql_marked_blocks(&prod_sql, "bootstrap_runtime_roles.sql").expect("parse prod");
    for spec in load_lockdown_block_specs() {
        assert!(
            prod_blocks.contains_key(&spec.block_name),
            "{}: block {} must be a balanced -- BEGIN/-- END block in bootstrap_runtime_roles.sql",
            spec.file_name,
            spec.block_name
        );
    }
    assert!(
        total_blocks >= 25,
        "expected >= 25 marked role blocks, saw {total_blocks}"
    );
    assert!(
        migration_blocks >= 22,
        "expected >= 22 migration-backed lockdown blocks, saw {migration_blocks}"
    );
}

/// Negative controls for [`verify_lockdown_block_parity`]: drift in the migration block,
/// drift between the two bootstrap files, a missing migration block, a missing bootstrap block,
/// or a block placed before `ON ALL TABLES IN SCHEMA public` must all turn red (#6864).
#[test]
fn lockdown_block_parity_catches_migration_and_bootstrap_drift() {
    let header = "GRANT SELECT ON ALL TABLES IN SCHEMA public TO momo_app;\n\
                  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO momo_app;\n";
    let base_blocks = "\
-- BEGIN catalog-readonly-lockdown (test)\nSELECT 1;\n-- END catalog-readonly-lockdown\n\
-- BEGIN cloud-box-lockdown (test)\nSELECT 2;\n-- END cloud-box-lockdown\n\
-- BEGIN helper-read (test)\nSELECT 3;\n-- END helper-read\n";
    let sample_v1 = "-- BEGIN sample-lockdown (#1)\nREVOKE ALL ON TABLE public.sample FROM PUBLIC;\n-- END sample-lockdown";
    let sample_v2 = "-- BEGIN sample-lockdown (#2)\nREVOKE ALL ON TABLE public.sample FROM PUBLIC;\nGRANT SELECT ON TABLE public.sample TO momo_app;\n-- END sample-lockdown";

    let ok_bootstrap = format!("{header}{base_blocks}{sample_v2}\n");
    let ok_migs = vec![
        (
            100,
            "100_sample_v1.sql".to_string(),
            format!("{sample_v1}\n"),
        ),
        (
            200,
            "200_sample_v2.sql".to_string(),
            format!("{sample_v2}\n"),
        ),
    ];
    assert_eq!(
        verify_lockdown_block_parity(&ok_bootstrap, &ok_bootstrap, &ok_migs),
        Ok((4, 1)),
        "matching bootstraps + re-issued latest migration must pass"
    );

    // 1. Latest migration drifted from bootstraps.
    let drifted_migs = vec![
        (
            100,
            "100_sample_v1.sql".to_string(),
            format!("{sample_v1}\n"),
        ),
        (
            200,
            "200_sample_v2.sql".to_string(),
            sample_v2.replace("SELECT", "INSERT"),
        ),
    ];
    let err = verify_lockdown_block_parity(&ok_bootstrap, &ok_bootstrap, &drifted_migs)
        .expect_err("migration drift must fail");
    assert!(
        err.iter()
            .any(|msg| msg.contains("sample-lockdown: latest migration 200_sample_v2.sql differs")),
        "{err:?}"
    );

    // 2. Runtime bootstrap drifted from dev bootstrap.
    let drifted_prod = ok_bootstrap.replace("GRANT SELECT", "GRANT UPDATE");
    let err = verify_lockdown_block_parity(&ok_bootstrap, &drifted_prod, &ok_migs)
        .expect_err("dev/prod drift must fail");
    assert!(
        err.iter()
            .any(|msg| msg.contains("bootstrap_roles.sql and bootstrap_runtime_roles.sql differ")),
        "{err:?}"
    );

    // 3. New block in bootstraps missing from migrations.
    let err = verify_lockdown_block_parity(&ok_bootstrap, &ok_bootstrap, &[])
        .expect_err("missing migration copy must fail");
    assert!(
        err.iter()
            .any(|msg| msg.contains("sample-lockdown: present in bootstrap role files but missing")),
        "{err:?}"
    );

    // 4. Migration block missing from bootstraps.
    let extra_mig = vec![
        (
            200,
            "200_sample_v2.sql".to_string(),
            format!("{sample_v2}\n"),
        ),
        (
            201,
            "201_orphan.sql".to_string(),
            "-- BEGIN orphan-lockdown (#3)\nSELECT 0;\n-- END orphan-lockdown\n".to_string(),
        ),
    ];
    let err = verify_lockdown_block_parity(&ok_bootstrap, &ok_bootstrap, &extra_mig)
        .expect_err("orphan migration block must fail");
    assert!(
        err.iter()
            .any(|msg| msg.contains("orphan-lockdown: present in migration 201_orphan.sql")),
        "{err:?}"
    );

    // 5. Block placed before ON ALL TABLES IN SCHEMA public.
    let before_all = format!("{sample_v2}\n{header}{base_blocks}");
    let err = verify_lockdown_block_parity(&before_all, &before_all, &ok_migs)
        .expect_err("block before ALL TABLES must fail");
    assert!(
        err.iter()
            .any(|msg| msg.contains("appears before `ON ALL TABLES IN SCHEMA public`")),
        "{err:?}"
    );
}

#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn the_other_runtime_roles_reach_every_table_the_migrations_created() {
    let db = ProdDb::create().await;
    // Every table a lockdown block takes out of the ALL-TABLES grant AND its expected table/column
    // privilege posture lives in `tests/lockdown_tables.d/<block>.txt` (one file per block,
    // #6811, #6864). Everything outside those files must be readable and writable by the three
    // ALL-TABLES roles; everything inside them is verified against its exact file spec below.
    let specs = load_lockdown_block_specs();
    let exempt: Vec<(String, String)> = specs
        .iter()
        .flat_map(|spec| {
            spec.like_patterns
                .iter()
                .map(|pattern| (spec.file_name.clone(), pattern.clone()))
        })
        .collect();
    let missing: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s:%s', r.rolname, c.relname, p.priv) \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
           CROSS JOIN (VALUES ('momo_app'), ('momo_relay'), ('momo_worker')) AS r(rolname) \
           CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) AS p(priv) \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') \
            AND NOT (c.relname LIKE ANY ($1::text[])) \
            AND NOT has_table_privilege(r.rolname, c.oid, p.priv) \
          ORDER BY 1",
    )
    .bind(
        exempt
            .iter()
            .map(|(_, pattern)| pattern.clone())
            .collect::<Vec<_>>(),
    )
    .fetch_all(&db.su)
    .await
    .expect("privilege scan");
    // An exemption must still stand for a lockdown: every entry matches at least one table, and
    // no table it matches is fully reachable by the three ALL-TABLES roles (a stale entry would
    // only shrink the scan above).
    let stale_exemptions: Vec<String> = sqlx::query_scalar(
        "SELECT CASE WHEN c.oid IS NULL THEN format('%s: %s matches no table', e.source, e.pattern) \
                     ELSE format('%s: %s is reachable by app/relay/worker, its lockdown is gone', \
                                 e.source, c.relname) END \
           FROM unnest($1::text[], $2::text[]) AS e(source, pattern) \
           LEFT JOIN pg_class c ON c.relnamespace = 'public'::regnamespace \
                AND c.relkind IN ('r', 'p') AND c.relname LIKE e.pattern \
          WHERE c.oid IS NULL \
             OR (SELECT bool_and(has_table_privilege(r, c.oid, p)) \
                   FROM unnest(ARRAY['momo_app', 'momo_relay', 'momo_worker']) AS r, \
                        unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p) \
          ORDER BY 1",
    )
    .bind(exempt.iter().map(|(source, _)| source.clone()).collect::<Vec<_>>())
    .bind(exempt.iter().map(|(_, pattern)| pattern.clone()).collect::<Vec<_>>())
    .fetch_all(&db.su)
    .await
    .expect("lockdown exemption scan");

    // Resolve the checked role set: all 6 required runtime/SET-ROLE roles must exist, plus any
    // optional role present on the cluster, plus PUBLIC.
    let probe_roles: Vec<String> = LOCKDOWN_REQUIRED_ROLES
        .iter()
        .chain(LOCKDOWN_OPTIONAL_ROLES.iter())
        .map(|r| (*r).to_string())
        .collect();
    let existing_roles: BTreeSet<String> = sqlx::query_scalar(
        "SELECT rolname::text FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY 1",
    )
    .bind(&probe_roles)
    .fetch_all(&db.su)
    .await
    .expect("resolve checked roles")
    .into_iter()
    .collect();
    let mut missing_required_roles = Vec::new();
    for required in LOCKDOWN_REQUIRED_ROLES {
        if !existing_roles.contains(required) {
            missing_required_roles.push(required);
        }
    }
    let mut checked_roles: Vec<String> = existing_roles.into_iter().collect();
    checked_roles.push("public".to_string());

    // Fetch every public table and its live columns once, then query effective table and column
    // privileges across all locked-down tables in two catalog scans.
    let public_tables: Vec<String> = sqlx::query_scalar(
        "SELECT c.relname::text \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') \
          ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("list public tables");

    let mut locked_tables: BTreeSet<String> = BTreeSet::new();
    let mut table_owner: BTreeMap<String, String> = BTreeMap::new();
    let mut overlap_failures: Vec<String> = Vec::new();
    for spec in &specs {
        for table in &public_tables {
            if spec.matches_table(table) {
                if let Some(prev) = table_owner.insert(table.clone(), spec.file_name.clone()) {
                    overlap_failures.push(format!(
                        "{}: table {table} is already matched by {prev}",
                        spec.file_name
                    ));
                }
                locked_tables.insert(table.clone());
            }
        }
    }
    let locked_table_list: Vec<String> = locked_tables.iter().cloned().collect();

    let column_rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT c.relname::text, a.attname::text \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') \
            AND c.relname = ANY($1::text[]) \
          ORDER BY c.relname, a.attnum",
    )
    .bind(&locked_table_list)
    .fetch_all(&db.su)
    .await
    .expect("list locked table columns");
    let mut live_columns: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (table, col) in column_rows {
        live_columns.entry(table).or_default().push(col);
    }

    let actual_table_privs: BTreeSet<(String, String, String)> = sqlx::query_as(
        "SELECT c.relname::text, r.rolname::text, p.priv::text \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
           CROSS JOIN unnest($2::text[]) AS r(rolname) \
           CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(priv) \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') \
            AND c.relname = ANY($1::text[]) \
            AND has_table_privilege(r.rolname, c.oid, p.priv)",
    )
    .bind(&locked_table_list)
    .bind(&checked_roles)
    .fetch_all(&db.su)
    .await
    .expect("locked table privilege scan")
    .into_iter()
    .collect();

    let actual_col_privs: BTreeSet<(String, String, String, String)> = sqlx::query_as(
        "SELECT c.relname::text, a.attname::text, r.rolname::text, p.priv::text \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
           CROSS JOIN unnest($2::text[]) AS r(rolname) \
           CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS p(priv) \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') \
            AND c.relname = ANY($1::text[]) \
            AND has_column_privilege(r.rolname, c.oid, a.attnum, p.priv)",
    )
    .bind(&locked_table_list)
    .bind(&checked_roles)
    .fetch_all(&db.su)
    .await
    .expect("locked column privilege scan")
    .into_iter()
    .collect();

    // `model-key-ledger-lockdown` (bootstrap_runtime_roles.sql, #6510): the three ledger tables
    // stay sealed from every BYPASSRLS role and from `momo_key_ref_definer`; `momo_app` holds
    // SELECT/INSERT/UPDATE on `model_key_limit` and SELECT only on the balance/attempt tables.
    let model_key_ledger_drift: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s:%s has=%s', r.rolname, c.relname, p.priv, \
                       has_table_privilege(r.rolname, c.oid, p.priv)) \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
           CROSS JOIN (SELECT rolname FROM pg_roles WHERE rolname IN ( \
                       'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', \
                       'momo_platform_admin', 'momo_helper_read', 'momo_memory', \
                       'momo_key_ledger_worker', 'momo_key_ref_definer')) AS r \
           CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv) \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') \
            AND c.relname IN ('model_key_limit', 'model_key_period_balance', 'model_key_attempt') \
            AND has_table_privilege(r.rolname, c.oid, p.priv) \
                IS DISTINCT FROM ( \
                  (c.relname = 'model_key_limit' AND r.rolname = 'momo_app' AND p.priv IN ('SELECT', 'INSERT', 'UPDATE')) \
                  OR (c.relname IN ('model_key_period_balance', 'model_key_attempt') \
                      AND r.rolname = 'momo_app' AND p.priv = 'SELECT') \
                ) \
          ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("model key ledger privilege scan");
    let model_key_ledger_tables: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') \
            AND c.relname IN ('model_key_limit', 'model_key_period_balance', 'model_key_attempt')",
    )
    .fetch_one(&db.su)
    .await
    .expect("model key ledger table count");
    // Read-only key-ref definer (`momo_key_ref_definer`, #6510): zero table-level privileges on
    // `provider_link` / `provider_link_chain`, column-level SELECT only on `(id, credential_id)`
    // and `(id, enabled)`, zero privileges on those tables for `momo_key_ledger_definer`, and
    // `model_key_team_ref_exists(uuid, boolean)` executable by `momo_app` alone (never PUBLIC).
    let key_ref_definer_table_drift: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s:%s has=%s', r.rolname, c.relname, p.priv, \
                       has_table_privilege(r.rolname, c.oid, p.priv)) \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
           CROSS JOIN (SELECT rolname FROM pg_roles WHERE rolname IN ( \
                       'momo_key_ref_definer', 'momo_key_ledger_definer')) AS r \
           CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv) \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') \
            AND c.relname IN ('provider_link', 'provider_link_chain') \
            AND has_table_privilege(r.rolname, c.oid, p.priv) \
          ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("key ref definer table privilege scan");
    let key_ref_definer_column_drift: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s.%s:%s has=%s', r.rolname, c.relname, a.attname, p.priv, \
                       has_column_privilege(r.rolname, c.oid, a.attnum, p.priv)) \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
           CROSS JOIN (SELECT rolname FROM pg_roles WHERE rolname IN ( \
                       'momo_key_ref_definer', 'momo_key_ledger_definer')) AS r \
           CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) AS p(priv) \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') \
            AND c.relname IN ('provider_link', 'provider_link_chain') \
            AND has_column_privilege(r.rolname, c.oid, a.attnum, p.priv) \
                IS DISTINCT FROM ( \
                  r.rolname = 'momo_key_ref_definer' AND p.priv = 'SELECT' \
                  AND ((c.relname = 'provider_link' AND a.attname IN ('id', 'credential_id')) \
                       OR (c.relname = 'provider_link_chain' AND a.attname IN ('id', 'enabled'))) \
                ) \
          ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("key ref definer column privilege scan");
    let key_ref_fn_drift: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:EXECUTE has=%s', r.rolname, \
                       has_function_privilege(r.rolname, 'public.model_key_team_ref_exists(uuid, boolean)', 'EXECUTE')) \
           FROM (SELECT 'public'::text AS rolname \
                 UNION ALL \
                 SELECT rolname::text FROM pg_roles WHERE rolname IN ( \
                   'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', \
                   'momo_platform_admin', 'momo_helper_read', 'momo_memory', \
                   'momo_key_ledger_worker', 'momo_key_ledger_definer')) AS r \
          WHERE has_function_privilege(r.rolname, 'public.model_key_team_ref_exists(uuid, boolean)', 'EXECUTE') \
                IS DISTINCT FROM (r.rolname = 'momo_app') \
          ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("key ref definer function execute scan");
    let key_ref_definer_role_ok: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner \
            WHERE pr.oid = to_regprocedure('public.model_key_team_ref_exists(uuid, boolean)') \
              AND pr.prosecdef \
              AND o.rolname = 'momo_key_ref_definer' \
              AND NOT (o.rolsuper OR o.rolbypassrls OR o.rolcanlogin) \
         )",
    )
    .fetch_one(&db.su)
    .await
    .expect("key ref definer role ownership check");
    // Catalog-wide boundary for `momo_key_ref_definer` (#6592 AC6): zero CREATE on public,
    // zero members in `pg_auth_members`, zero granted roles, and exactly the two expected
    // readable tables (`public.provider_link`, `public.provider_link_chain`) across every user
    // schema in the entire catalog.
    let key_ref_definer_has_public_create: bool = sqlx::query_scalar(
        "SELECT has_schema_privilege('momo_key_ref_definer', 'public', 'CREATE')",
    )
    .fetch_one(&db.su)
    .await
    .expect("key ref definer schema create check");
    let key_ref_definer_members: Vec<String> = sqlx::query_scalar(
        "SELECT m.rolname::text \
           FROM pg_auth_members am \
           JOIN pg_roles r ON r.oid = am.roleid \
           JOIN pg_roles m ON m.oid = am.member \
          WHERE r.rolname = 'momo_key_ref_definer' \
          ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("key ref definer catalog member scan");
    let key_ref_definer_member_of: Vec<String> = sqlx::query_scalar(
        "SELECT r.rolname::text \
           FROM pg_auth_members am \
           JOIN pg_roles r ON r.oid = am.roleid \
           JOIN pg_roles m ON m.oid = am.member \
          WHERE m.rolname = 'momo_key_ref_definer' \
          ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("key ref definer catalog role grants scan");
    let key_ref_definer_catalog_relations: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s.%s', n.nspname, c.relname) \
           FROM pg_class c \
           JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname !~ '^pg_' \
            AND n.nspname <> 'information_schema' \
            AND c.relkind IN ('r', 'p', 'v', 'm', 'f') \
            AND ( \
              has_any_column_privilege('momo_key_ref_definer', c.oid, 'SELECT') \
              OR has_any_column_privilege('momo_key_ref_definer', c.oid, 'INSERT') \
              OR has_any_column_privilege('momo_key_ref_definer', c.oid, 'UPDATE') \
              OR has_any_column_privilege('momo_key_ref_definer', c.oid, 'REFERENCES') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'SELECT') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'INSERT') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'UPDATE') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'DELETE') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'TRUNCATE') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'REFERENCES') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'TRIGGER') \
            ) \
          ORDER BY 1",
    )
    .fetch_all(&db.su)
    .await
    .expect("key ref definer catalog-wide relation scan");
    db.finish().await;

    assert!(
        missing_required_roles.is_empty(),
        "required runtime/SET-ROLE roles missing from ProdDb: {missing_required_roles:?}"
    );
    assert!(
        missing.is_empty(),
        "runtime roles cannot reach tables: {missing:?}"
    );
    assert!(
        stale_exemptions.is_empty(),
        "lockdown_tables.d names tables that are not locked down: {stale_exemptions:?}"
    );
    assert_eq!(
        model_key_ledger_tables, 3,
        "the scan must actually see all three model_key_* ledger tables, or it proves nothing"
    );
    assert!(
        model_key_ledger_drift.is_empty(),
        "model_key_* privileges drifted from the lockdown: {model_key_ledger_drift:?}"
    );
    assert!(
        key_ref_definer_table_drift.is_empty(),
        "momo_key_ref_definer / momo_key_ledger_definer must hold zero table-level privileges on provider_link*: \
         {key_ref_definer_table_drift:?}"
    );
    assert!(
        key_ref_definer_column_drift.is_empty(),
        "momo_key_ref_definer column privileges drifted (SELECT only on provider_link(id, credential_id) and provider_link_chain(id, enabled)): \
         {key_ref_definer_column_drift:?}"
    );
    assert!(
        key_ref_fn_drift.is_empty(),
        "model_key_team_ref_exists EXECUTE privileges drifted (momo_app alone, never PUBLIC): \
         {key_ref_fn_drift:?}"
    );
    assert!(
        key_ref_definer_role_ok,
        "model_key_team_ref_exists must be SECURITY DEFINER owned by NOLOGIN NOSUPERUSER NOBYPASSRLS momo_key_ref_definer"
    );
    assert!(
        !key_ref_definer_has_public_create,
        "momo_key_ref_definer must not hold CREATE on schema public"
    );
    assert!(
        key_ref_definer_members.is_empty(),
        "momo_key_ref_definer must have 0 members across the entire catalog: {key_ref_definer_members:?}"
    );
    assert!(
        key_ref_definer_member_of.is_empty(),
        "momo_key_ref_definer must be a member of 0 other roles: {key_ref_definer_member_of:?}"
    );
    assert_eq!(
        key_ref_definer_catalog_relations,
        vec![
            "public.provider_link".to_string(),
            "public.provider_link_chain".to_string(),
        ],
        "momo_key_ref_definer must reach ONLY public.provider_link and public.provider_link_chain across the entire catalog"
    );

    let mut block_failures = overlap_failures;
    let mut table_cells_checked = 0usize;
    let mut column_cells_checked = 0usize;

    for spec in &specs {
        let matched: Vec<&String> = public_tables
            .iter()
            .filter(|table| spec.matches_table(table))
            .collect();
        match spec.table_count {
            TableCountExpectation::Exact(want) => {
                if matched.len() != want {
                    block_failures.push(format!(
                        "{}: expected exactly {want} tables, matched {} ({matched:?})",
                        spec.file_name,
                        matched.len()
                    ));
                }
            }
            TableCountExpectation::Min(min) => {
                if matched.len() < min {
                    block_failures.push(format!(
                        "{}: expected at least {min} tables, matched {} ({matched:?})",
                        spec.file_name,
                        matched.len()
                    ));
                }
            }
        }
        // Every exact table target named in allow/col-* must actually exist among matched tables.
        let matched_set: BTreeSet<&str> = matched.iter().map(|t| t.as_str()).collect();
        for target in spec
            .table_allows
            .keys()
            .map(|(t, _)| t)
            .chain(spec.column_allows.keys().map(|(t, _, _)| t))
        {
            if !target.ends_with('%') && !matched_set.contains(target.as_str()) {
                block_failures.push(format!(
                    "{}: rule target {target} matched no public table",
                    spec.file_name
                ));
            }
        }
        // Every column named in a col-* rule (Only or Except) must exist on every matched target table.
        for ((target, role, priv_name), rule) in &spec.column_allows {
            let named_cols = match rule {
                ColumnRule::Only(cols) | ColumnRule::Except(cols) => cols,
            };
            for table in matched
                .iter()
                .filter(|t| pattern_matches_table(target, t.as_str()))
            {
                let table_cols = live_columns.get(table.as_str());
                for col in named_cols {
                    let exists = table_cols.is_some_and(|cols| cols.iter().any(|c| c == col));
                    if !exists {
                        block_failures.push(format!(
                            "{}: col rule ({target}, {role}, {priv_name}) names nonexistent column {table}.{col}",
                            spec.file_name
                        ));
                    }
                }
            }
        }

        for table in &matched {
            for role in &checked_roles {
                let expected_privs = spec.expected_table_privs(table, role);
                for priv_name in LOCKDOWN_TABLE_PRIVS {
                    let actual = actual_table_privs.contains(&(
                        (*table).clone(),
                        role.clone(),
                        priv_name.to_string(),
                    ));
                    let want = expected_privs.contains(priv_name);
                    table_cells_checked += 1;
                    if actual != want {
                        block_failures.push(format!(
                            "{}: {role}:{table}:{priv_name} has={actual} expected={want}",
                            spec.file_name
                        ));
                    }
                }
            }
            let cols = live_columns
                .get(table.as_str())
                .unwrap_or_else(|| panic!("{}: no live columns found for {table}", spec.file_name));
            for col in cols {
                for role in &checked_roles {
                    for priv_name in LOCKDOWN_COL_PRIVS {
                        let actual = actual_col_privs.contains(&(
                            (*table).clone(),
                            col.clone(),
                            role.clone(),
                            priv_name.to_string(),
                        ));
                        let want = spec.expected_col_priv(table, col, role, priv_name);
                        column_cells_checked += 1;
                        if actual != want {
                            block_failures.push(format!(
                                "{}: {role}:{table}.{col}:{priv_name} has={actual} expected={want}",
                                spec.file_name
                            ));
                        }
                    }
                }
            }
        }
    }

    assert!(
        locked_tables.len() >= 49 && table_cells_checked > 0 && column_cells_checked > 0,
        "positive control: locked-down privilege scan went blind (tables={}, table_cells={}, col_cells={})",
        locked_tables.len(),
        table_cells_checked,
        column_cells_checked
    );
    assert!(
        block_failures.is_empty(),
        "lockdown_tables.d privilege drift detected ({} violations):\n  {}",
        block_failures.len(),
        block_failures.join("\n  ")
    );
    println!(
        "lockdown_tables.d: {} blocks, {} locked tables, {} reachable tables, {} table cells, {} column cells, 0 drift",
        specs.len(),
        locked_tables.len(),
        public_tables.len() - locked_tables.len(),
        table_cells_checked,
        column_cells_checked,
    );
}

/// The three tables only a migration (the schema owner) writes. #4372 (SEC-04 follow-up):
/// no runtime role may write them, whatever the ALL TABLES grant or DEFAULT PRIVILEGES say.
const MIGRATION_OWNED_CATALOGS: [&str; 3] = [
    "plugin_registry",
    "schema_migrations",
    "work_cloud_host_transition",
];

/// A real column of each catalog, for the UPDATE probe (a system column or a typo would die in
/// parse analysis, before the permission check, and prove nothing).
fn probe_column(table: &str) -> &'static str {
    match table {
        "plugin_registry" => "plugin_id",
        "schema_migrations" => "version",
        "work_cloud_host_transition" => "from_state",
        other => panic!("no probe column for {other}"),
    }
}

/// Each statement would succeed, or die on a constraint, never on permission, if the role held
/// the verb: `DEFAULT VALUES` on a NOT NULL table fails with 23502 only after the permission
/// check passed. So `42501` is the proof that the privilege itself is gone.
fn write_probes(table: &str) -> [(&'static str, String); 4] {
    [
        (
            "INSERT",
            format!("INSERT INTO public.{table} DEFAULT VALUES"),
        ),
        ("UPDATE", {
            let c = probe_column(table);
            format!("UPDATE public.{table} SET {c} = {c} WHERE false")
        }),
        ("DELETE", format!("DELETE FROM public.{table} WHERE false")),
        ("TRUNCATE", format!("TRUNCATE public.{table}")),
    ]
}

#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn migration_owned_catalogs_are_read_only_for_every_runtime_role() {
    let db = ProdDb::create().await;
    let mut failures: Vec<String> = Vec::new();
    for (role, password) in [
        ("momo_app", "momo_app_dev_pw"),
        ("momo_relay", "momo_relay_dev_pw"),
        ("momo_worker", "momo_worker_dev_pw"),
        ("momo_notifier", "momo_notifier_dev_pw"),
    ] {
        let pool = db.role(role, password).await;
        for table in MIGRATION_OWNED_CATALOGS {
            for (verb, sql) in write_probes(table) {
                match sqlx::query(&sql).execute(&pool).await {
                    Ok(_) => failures.push(format!("{role}: {verb} {table} succeeded")),
                    Err(sqlx::Error::Database(error))
                        if error.code().as_deref() == Some("42501") => {}
                    Err(error) => failures.push(format!(
                        "{role}: {verb} {table} failed for a reason other than permission: {error}"
                    )),
                }
            }
        }
        pool.close().await;
    }
    // The revoke must not take reads with it: the API/relay/worker roles read the catalog and
    // the migration ledger, and the notifier's T3 trigger reads the transition table.
    let mut read_failures: Vec<String> = Vec::new();
    for (role, password, tables) in [
        ("momo_app", "momo_app_dev_pw", &MIGRATION_OWNED_CATALOGS[..]),
        (
            "momo_relay",
            "momo_relay_dev_pw",
            &MIGRATION_OWNED_CATALOGS[..],
        ),
        (
            "momo_worker",
            "momo_worker_dev_pw",
            &MIGRATION_OWNED_CATALOGS[..],
        ),
        (
            "momo_notifier",
            "momo_notifier_dev_pw",
            &MIGRATION_OWNED_CATALOGS[2..],
        ),
    ] {
        let pool = db.role(role, password).await;
        for table in tables {
            let rows: Result<i64, _> =
                sqlx::query_scalar(&format!("SELECT count(*) FROM public.{table}"))
                    .fetch_one(&pool)
                    .await;
            match rows {
                Ok(n) if n > 0 => {}
                Ok(_) => read_failures.push(format!("{role}: {table} reads zero rows")),
                Err(error) => read_failures.push(format!("{role}: SELECT {table}: {error}")),
            }
        }
        pool.close().await;
    }
    db.finish().await;
    assert!(
        failures.is_empty(),
        "runtime roles can still write a migration-owned catalog: {failures:?}"
    );
    assert!(
        read_failures.is_empty(),
        "the lockdown took a needed read away: {read_failures:?}"
    );
}

/// The lockdown block is the same text in the dev and prod bootstrap files and names all three
/// tables, so the CI posture (`bootstrap_roles.sql`) cannot drift from production.
#[test]
fn catalog_readonly_lockdown_block_is_identical_in_both_bootstrap_files() {
    fn block(relative: &str) -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .join(relative);
        let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path:?}: {e}"));
        assert_eq!(
            text.matches("-- BEGIN catalog-readonly-lockdown").count(),
            1,
            "{relative}"
        );
        assert_eq!(
            text.matches("-- END catalog-readonly-lockdown").count(),
            1,
            "{relative}"
        );
        let begin = text.find("-- BEGIN catalog-readonly-lockdown").unwrap();
        let end = text.find("-- END catalog-readonly-lockdown").unwrap();
        assert!(begin < end, "{relative}: markers out of order");
        text[begin..end].to_string()
    }
    let dev = block("infra/rust/sql/bootstrap_roles.sql");
    let prod = block("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "catalog-readonly-lockdown differs between dev and prod bootstrap"
    );
    for table in MIGRATION_OWNED_CATALOGS {
        assert!(
            prod.contains(&format!("'{table}'")),
            "lockdown must name {table}"
        );
    }
    assert!(!prod.contains("GRANT "), "the lockdown revokes only");
}

/// Seed one workspace with an owner and a personal agent, as the superuser.
/// Returns `(workspace, owner, agent)`.
async fn seed_personal_agent(su: &PgPool) -> (Uuid, Uuid, Uuid) {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("pa-{}", &workspace.simple().to_string()[..12]))
        .execute(su)
        .await
        .expect("workspace");
    let owner = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', 'owner', 'owner-h')",
    )
    .bind(owner)
    .bind(workspace)
    .execute(su)
    .await
    .expect("owner");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified) \
         VALUES ($1, $2, 'owner@pa.test', true)",
    )
    .bind(owner)
    .bind(workspace)
    .execute(su)
    .await
    .expect("human");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'owner')",
    )
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("owner membership");
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'owner-claude', 'owner-claude')",
    )
    .bind(agent)
    .bind(workspace)
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id) \
         VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("agent row");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("agent membership");
    (workspace, owner, agent)
}

/// Put the agent back to "personal, switched off by its owner".
async fn arm_personal_agent(su: &PgPool, workspace: Uuid, agent: Uuid) {
    sqlx::query("UPDATE member SET status = 'suspended', deleted_at = NULL WHERE id = $1")
        .bind(agent)
        .execute(su)
        .await
        .expect("reset member");
    sqlx::query(
        "UPDATE agent SET invocation_scope = CASE WHEN subscription_harness IS NULL \
                                                  THEN 'owner_only' ELSE invocation_scope END, \
                subscription_harness = COALESCE(subscription_harness, 'claude_code'), \
                personal_agent = true, personal_disabled_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("arm agent");
}

async fn personal_state(su: &PgPool, agent: Uuid) -> (bool, bool) {
    sqlx::query_as(
        "SELECT personal_agent, personal_disabled_at IS NOT NULL FROM agent WHERE member_id = $1",
    )
    .bind(agent)
    .fetch_one(su)
    .await
    .expect("state")
}

#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn the_personal_agent_member_trigger_runs_as_every_role_that_writes_member() {
    let db = ProdDb::create().await;
    let (workspace, owner, agent) = seed_personal_agent(&db.su).await;
    let mut failures: Vec<String> = vec![];

    // Every role the production grants let UPDATE `member`: the trigger's inner
    // `UPDATE agent` runs as that role (SECURITY INVOKER) and must not be denied.
    // The two BYPASSRLS roles write directly; momo_app writes in a tenant tx.
    for (role, password) in [
        ("momo_relay", "momo_relay_dev_pw"),
        ("momo_worker", "momo_worker_dev_pw"),
    ] {
        let pool = db.role(role, password).await;
        for (what, sql) in [
            (
                "status",
                "UPDATE member SET status = 'suspended' WHERE id = $1",
            ),
            (
                "deleted_at",
                "UPDATE member SET deleted_at = now() WHERE id = $1",
            ),
        ] {
            arm_personal_agent(&db.su, workspace, agent).await;
            match sqlx::query(sql).bind(agent).execute(&pool).await {
                Err(error) => failures.push(format!("{role} {what}: {error}")),
                Ok(_) => {
                    let (personal, disabled) = personal_state(&db.su, agent).await;
                    let expected = if what == "deleted_at" {
                        (false, false)
                    } else {
                        (true, false)
                    };
                    if (personal, disabled) != expected {
                        failures.push(format!(
                            "{role} {what}: trigger ran but left {personal}/{disabled}"
                        ));
                    }
                }
            }
        }
    }

    let app = db.role("momo_app", "momo_app_dev_pw").await;
    for (what, sql) in [
        (
            "status",
            "UPDATE member SET status = 'suspended' WHERE id = $1",
        ),
        (
            "deleted_at",
            "UPDATE member SET deleted_at = now() WHERE id = $1",
        ),
    ] {
        arm_personal_agent(&db.su, workspace, agent).await;
        let outcome = momo_db::tenant::with_tenant_tx(&app, workspace, move |conn| {
            Box::pin(async move {
                sqlx::query(sql).bind(agent).execute(&mut *conn).await?;
                Ok(())
            })
        })
        .await;
        if let Err(error) = outcome {
            failures.push(format!("momo_app {what}: {error}"));
        }
    }

    // The real API through the app role: the administrator's suspension and the
    // member removal (status 'deleted').
    arm_personal_agent(&db.su, workspace, agent).await;
    sqlx::query("UPDATE member SET status = 'active' WHERE id = $1")
        .bind(agent)
        .execute(&db.su)
        .await
        .unwrap();
    sqlx::query("UPDATE agent SET personal_disabled_at = now() WHERE member_id = $1")
        .bind(agent)
        .execute(&db.su)
        .await
        .unwrap();
    let suspended = momo_db::tenant::with_tenant_tx(&app, workspace, move |conn| {
        Box::pin(async move {
            momo_settings::set_member_status_in_tx(
                conn,
                workspace,
                owner,
                agent,
                momo_settings::StatusTransition::Suspend,
            )
            .await
            .map(|inner| inner.is_ok())
        })
    })
    .await;
    match suspended {
        Ok(true) => {
            let (personal, disabled) = personal_state(&db.su, agent).await;
            assert!(personal, "a suspension keeps the personal agent");
            assert!(
                !disabled,
                "an administrator's suspension erases the owner's switch-off evidence"
            );
        }
        Ok(false) => failures.push("set_member_status_in_tx refused the suspension".into()),
        Err(error) => failures.push(format!("set_member_status_in_tx as momo_app: {error}")),
    }
    let removed = momo_db::tenant::with_tenant_tx(&app, workspace, move |conn| {
        Box::pin(async move {
            momo_settings::remove_workspace_member_in_tx(conn, workspace, owner, agent, false, None)
                .await
                .map(|inner| inner.is_ok())
        })
    })
    .await;
    match removed {
        Ok(true) => {
            let (personal, _) = personal_state(&db.su, agent).await;
            assert!(!personal, "removing the member releases the personal slot");
        }
        Ok(false) => failures.push("remove_workspace_member_in_tx refused".into()),
        Err(error) => failures.push(format!(
            "remove_workspace_member_in_tx as momo_app: {error}"
        )),
    }

    // The notifier never reaches the trigger: it holds SELECT on member only, so
    // a write is denied on `member` itself, before any trigger could run.
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let denied = sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
        .bind(agent)
        .execute(&notifier)
        .await
        .expect_err("the notifier must not be able to write member");
    assert!(
        denied
            .to_string()
            .contains("permission denied for table member"),
        "unexpected notifier error: {denied}"
    );

    db.finish().await;
    assert!(
        failures.is_empty(),
        "role failures:\n{}",
        failures.join("\n")
    );
}

// ---------------------------------------------------------------------------
// ADR-0204 D7 (#3928) — the approval audience reads, as the production role
// ---------------------------------------------------------------------------

/// Approval cards exercising the production audience reads:
///
/// | card | the read that decides who is woken | table |
/// |---|---|---|
/// | an admin-gated workspace action | `active_workspace_role` | `workspace_membership` (column grant) |
/// | an `agent_editor` action | `agents_editable_by_in_tx` | `workspace_membership`, `agent` |
/// | a spawn on a personal or workspace host | `eligible_spawn_defaults_in_tx` | `work_host`, `work_tool_profile` (column grant) |
struct AudienceFixture {
    workspace: Uuid,
    owner: Uuid,
    admin: Uuid,
    agent_owner: Uuid,
    people: Vec<Uuid>,
    admin_card: Uuid,
    editor_card: Uuid,
    laptop_card: Uuid,
    team_card: Uuid,
    install_card: Uuid,
    expression_card: Uuid,
    question_card: Uuid,
    invite_card: Uuid,
    requester: Uuid,
    channel: Uuid,
}

async fn seed_audience_fixture(su: &PgPool) -> AudienceFixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(workspace.to_string())
        .execute(su)
        .await
        .expect("workspace");

    let mut people = Vec::new();
    for (handle, role) in [
        ("owner", "owner"),
        ("admin", "admin"),
        ("plain", "member"),
        ("agentowner", "member"),
        ("hostowner", "member"),
    ] {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
             VALUES ($1, $2, 'human', 'active', $3, $3)",
        )
        .bind(id)
        .bind(workspace)
        .bind(handle)
        .execute(su)
        .await
        .expect("human");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, $3::membership_role)",
        )
        .bind(workspace)
        .bind(id)
        .bind(role)
        .execute(su)
        .await
        .expect("workspace membership");
        people.push(id);
    }
    let (owner, admin, _plain, agent_owner, host_owner) =
        (people[0], people[1], people[2], people[3], people[4]);

    let requester = Uuid::new_v4();
    let pet = Uuid::new_v4();
    for (id, handle, owned_by) in [(requester, "requester", owner), (pet, "pet", agent_owner)] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
             VALUES ($1, $2, 'agent', 'active', $3, $3)",
        )
        .bind(id)
        .bind(workspace)
        .bind(handle)
        .execute(su)
        .await
        .expect("agent member");
        sqlx::query(
            "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, \
                                max_run_steps, owner_human_id) \
             VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50, $3)",
        )
        .bind(id)
        .bind(workspace)
        .bind(owned_by)
        .execute(su)
        .await
        .expect("agent");
    }

    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', 'c')",
    )
    .bind(channel)
    .bind(workspace)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("channel_seq");
    for member in people.iter().copied().chain([requester, pet]) {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(workspace)
        .bind(channel)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
    }
    // Every human has a device: a target that is not returned is then the narrowing,
    // not a missing token.
    for human in &people {
        let device = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO device (id, workspace_id, member_id, platform) \
             VALUES ($1, $2, $3, 'ios'::device_platform)",
        )
        .bind(device)
        .bind(workspace)
        .bind(human)
        .execute(su)
        .await
        .expect("device");
        sqlx::query(
            "INSERT INTO push_token (workspace_id, device_id, member_id, apns_token, env, topic) \
             VALUES ($1, $2, $3, $4, 'sandbox'::push_env, 'kim.dawn.momo.e2e')",
        )
        .bind(workspace)
        .bind(device)
        .bind(human)
        .bind(Uuid::new_v4().simple().to_string().repeat(2))
        .execute(su)
        .await
        .expect("push token");
    }

    let laptop = Uuid::new_v4();
    let team = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO work_host (id, workspace_id, scope, owner_member_id, type, display_name, \
                                public_key, capabilities, last_seen_at) \
         VALUES ($1, $2, 'member', $3, 'app', 'laptop', $4, '{}'::jsonb, clock_timestamp()), \
                ($5, $2, 'workspace', $6, 'workd', 'team', $4, '{}'::jsonb, clock_timestamp())",
    )
    .bind(laptop)
    .bind(workspace)
    .bind(host_owner)
    .bind("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
    .bind(team)
    .bind(owner)
    .execute(su)
    .await
    .expect("personal and workspace hosts");

    let run = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run \
           (id, workspace_id, agent_member_id, channel_id, status, input, idempotency_key) \
         VALUES ($1, $2, $3, $4, 'awaiting_approval', jsonb_build_object('type', 'chat'), $5)",
    )
    .bind(run)
    .bind(workspace)
    .bind(requester)
    .bind(channel)
    .bind(format!("t:{run}"))
    .execute(su)
    .await
    .expect("run");

    let spawn = |host: Uuid| {
        serde_json::json!({"execution": {
            "kind": "work_session_spawn", "tool": "codex", "label": "x",
            "requested_host_id": host, "default_host_id": host,
            "host_candidates": [{"host_id": host, "selectable": true}]}})
    };
    let mut cards = Vec::new();
    for (seq, (action_type, payload)) in [
        (
            "workspace_action",
            serde_json::json!({"action": {"id": "channel.create", "args": {}}}),
        ),
        (
            "workspace_action",
            serde_json::json!({"action": {"id": "agent.rename", "args": {},
                                          "pins": {"target": pet.to_string()}}}),
        ),
        ("work.spawn", spawn(laptop)),
        ("work.spawn", spawn(team)),
        (
            "workspace_action",
            serde_json::json!({"action": {"id": "plugin.install",
            "args": {"pluginId": "com.momo.plugins.github"}}}),
        ),
        (
            "workspace_action",
            serde_json::json!({"action": {"id": "expression.create"}}),
        ),
        (
            "question",
            serde_json::json!({"origin": "work_item_question",
            "action": {"pins": {"target": agent_owner}}}),
        ),
        (
            "workspace_action",
            serde_json::json!({"action": {"id": "invite.create",
            "args": {"role": "admin"}}}),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let approval = Uuid::new_v4();
        let message: Uuid = sqlx::query_scalar(
            "INSERT INTO message \
               (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body, props) \
             VALUES ($1, $2, $3, $3, 0, $4, 'approval_request', 'Approve it', \
                     jsonb_build_object('approval_id', $5::text)) \
             RETURNING id",
        )
        .bind(workspace)
        .bind(channel)
        .bind(seq as i64 + 1)
        .bind(requester)
        .bind(approval.to_string())
        .fetch_one(su)
        .await
        .expect("approval card (fires push_candidate_enqueue_trg)");
        sqlx::query(
            "INSERT INTO approval \
               (id, workspace_id, run_id, channel_id, request_message_id, requested_by, \
                action_type, payload, status, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', now() + interval '1 hour')",
        )
        .bind(approval)
        .bind(workspace)
        .bind(run)
        .bind(channel)
        .bind(message)
        .bind(requester)
        .bind(action_type)
        .bind(&payload)
        .execute(su)
        .await
        .expect("approval");
        cards.push(message);
    }

    AudienceFixture {
        workspace,
        owner,
        admin,
        agent_owner,
        people,
        admin_card: cards[0],
        editor_card: cards[1],
        laptop_card: cards[2],
        team_card: cards[3],
        install_card: cards[4],
        expression_card: cards[5],
        question_card: cards[6],
        invite_card: cards[7],
        requester,
        channel,
    }
}

/// ADR-0204 D7 / ADR-0186 R-f: only people who can approve the unchanged card
/// are notified. A personal host needs a different pick, even for its owner.
/// Real cards exercise the per-recipient checks with production grants.
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn an_approval_audience_is_judged_as_the_production_notifier_role() {
    let db = ProdDb::create().await;
    let seeded = seed_audience_fixture(&db.su).await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let mut report = Report { failures: vec![] };

    for (label, card, expected) in [
        (
            "admin-gated action (reads workspace_membership)",
            seeded.admin_card,
            vec![seeded.owner, seeded.admin],
        ),
        (
            "agent_editor action (reads workspace_membership + agent)",
            seeded.editor_card,
            vec![seeded.owner, seeded.admin, seeded.agent_owner],
        ),
        (
            "a personal laptop requires a different host",
            seeded.laptop_card,
            vec![],
        ),
        (
            "online workspace host with an eligible tool",
            seeded.team_card,
            seeded.people,
        ),
    ] {
        let mut conn = notifier.acquire().await.expect("acquire");
        match momo_push::judge_targets(&mut conn, seeded.workspace, card).await {
            Ok(targets) => {
                let mut got: Vec<Uuid> = targets.iter().map(|t| t.member_id).collect();
                got.sort();
                got.dedup();
                let mut want = expected;
                want.sort();
                if got != want {
                    report
                        .failures
                        .push(format!("{label}: expected {want:?}, got {got:?}"));
                }
                if targets
                    .iter()
                    .any(|t| t.reason.as_str() != "approval_request")
                {
                    report
                        .failures
                        .push(format!("{label}: a target with another reason"));
                }
            }
            Err(error) => report
                .failures
                .push(format!("{label} (as momo_notifier): {error}")),
        }
    }

    let readable: Vec<String> = sqlx::query_scalar(
        "SELECT attname::text FROM pg_attribute \
         WHERE attrelid = 'public.work_tool_profile'::regclass AND attnum > 0 AND NOT attisdropped \
           AND has_column_privilege('momo_notifier', attrelid, attnum, 'SELECT') ORDER BY attname",
    )
    .fetch_all(&db.su)
    .await
    .expect("read tool profile privileges");
    if readable != ["launch_template", "tool_key", "workspace_id"] {
        report.failures.push(format!(
            "unexpected readable tool profile columns: {readable:?}"
        ));
    }

    db.finish().await;
    assert!(
        report.failures.is_empty(),
        "the approval audience failed as the production notifier role:\n  {}",
        report.failures.join("\n  ")
    );
}

async fn audience(pool: &PgPool, ws: Uuid, message: Uuid) -> Vec<Uuid> {
    let targets = momo_db::with_tenant_tx(pool, ws, move |conn| {
        Box::pin(async move { momo_push::judge_targets(conn, ws, message).await })
    })
    .await
    .expect("judge as the production notifier in its tenant transaction");
    let mut recipients = Vec::new();
    for target in targets {
        assert_eq!(target.reason.as_str(), "approval_request");
        recipients.push(target.member_id);
    }
    recipients.sort();
    recipients
}

#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn production_audience_checks_install_policy_expressions_questions_and_invites() {
    let db = ProdDb::create().await;
    let f = seed_audience_fixture(&db.su).await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    // Both the owner and admin clear the ordinary gate. Only the owner clears the manifest.
    sqlx::query(
        "WITH policy AS (SELECT plugin_id, jsonb_set(manifest, '{momo,serverPolicy,allowedRoles}', \
            '[\"owner\"]'::jsonb) AS doc FROM plugin_registry WHERE plugin_id='com.momo.plugins.github') \
         UPDATE plugin_registry p SET manifest=doc, manifest_digest='sha256:' || \
            encode(sha256(convert_to(doc::text,'UTF8')), 'hex') FROM policy WHERE p.plugin_id=policy.plugin_id",
    ).execute(&db.su).await.unwrap();
    sqlx::query("INSERT INTO expression_catalog(workspace_id,add_policy) VALUES ($1,'admins')")
        .bind(f.workspace)
        .execute(&db.su)
        .await
        .unwrap();
    let mut admins = vec![f.owner, f.admin];
    admins.sort();
    for (card, expected) in [
        (f.install_card, vec![f.owner]),
        (f.expression_card, admins),
        (f.question_card, vec![f.agent_owner]),
        (f.invite_card, vec![f.owner]),
    ] {
        assert_eq!(audience(&notifier, f.workspace, card).await, expected);
    }
    db.finish().await;
}

#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn production_audience_checks_initiative_without_reading_credentials() {
    let db = ProdDb::create().await;
    let f = seed_audience_fixture(&db.su).await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let foreign_ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES ($1,$1::text,$1::text)")
        .bind(foreign_ws)
        .execute(&db.su)
        .await
        .unwrap();
    let outside = momo_db::with_tenant_tx(&notifier, f.workspace, move |conn| {
        Box::pin(async move {
            Ok(sqlx::query_as::<_, (bool, bool)>(
                "SELECT * FROM public.notifier_initiative_switches($1)",
            )
            .bind(foreign_ws)
            .fetch_optional(conn)
            .await?)
        })
    })
    .await
    .unwrap();
    assert_eq!(
        outside, None,
        "the definer must respect workspace isolation"
    );
    let denied = sqlx::query("SELECT id FROM token LIMIT 0")
        .execute(&notifier)
        .await
        .unwrap_err();
    assert_eq!(
        denied.as_database_error().unwrap().code().as_deref(),
        Some("42501")
    );

    sqlx::query(
        "UPDATE agent SET model='hosted-agent',base_url='https://hosted-agent.invalid/disabled', \
             config=jsonb_build_object('execution_mode','hosted_dial_in') \
          WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(f.workspace)
    .bind(f.requester)
    .execute(&db.su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO hosted_agent_connection(workspace_id,agent_member_id,status,created_by, \
           pairing_challenge_hash,pairing_expires_at) \
         VALUES ($1,$2,'pairing_pending',$3,'\\x00'::bytea,now()+interval '1 hour')",
    )
    .bind(f.workspace)
    .bind(f.requester)
    .bind(f.owner)
    .execute(&db.su)
    .await
    .unwrap();
    let connection =
        activate_seeded_hosted_connection(&db.su, f.workspace, f.requester, f.owner, f.channel)
            .await;
    sqlx::query(
        "UPDATE approval SET payload=payload || jsonb_build_object('origin','agent_initiated', \
          'initiative',jsonb_build_object('connection_id',$1::uuid)) WHERE request_message_id IN ($2,$3)",
    ).bind(connection).bind(f.admin_card).bind(f.expression_card).execute(&db.su).await.unwrap();

    let judge = |card| audience(&notifier, f.workspace, card);
    assert!(
        judge(f.admin_card).await.is_empty(),
        "no workspace:initiate scope"
    );
    sqlx::query("UPDATE hosted_agent_connection SET approved_scopes=array_append(approved_scopes,'workspace:initiate') WHERE id=$1")
        .bind(connection).execute(&db.su).await.unwrap();
    for card in [f.admin_card, f.expression_card] {
        assert_eq!(judge(card).await, [f.owner]);
    }
    sqlx::query("UPDATE hosted_agent_connection SET confirmed_by=$2 WHERE id=$1")
        .bind(connection)
        .bind(f.admin)
        .execute(&db.su)
        .await
        .unwrap();
    assert!(judge(f.admin_card).await.is_empty());
    sqlx::query("UPDATE hosted_agent_connection SET confirmed_by=$2 WHERE id=$1")
        .bind(connection)
        .bind(f.owner)
        .execute(&db.su)
        .await
        .unwrap();
    for (switch, expected) in [
        ("agent_self_expressions", vec![f.owner]),
        ("agent_initiative", vec![]),
    ] {
        sqlx::query("UPDATE workspace SET settings=jsonb_build_object($2::text,false) WHERE id=$1")
            .bind(f.workspace)
            .bind(switch)
            .execute(&db.su)
            .await
            .unwrap();
        assert!(judge(f.expression_card).await.is_empty());
        assert_eq!(judge(f.admin_card).await, expected);
    }
    sqlx::query("UPDATE workspace SET settings='{}' WHERE id=$1")
        .bind(f.workspace)
        .execute(&db.su)
        .await
        .unwrap();
    assert_eq!(judge(f.admin_card).await, [f.owner]);
    sqlx::query("UPDATE hosted_agent_connection SET status='cleanup_pending',active_token_id=NULL WHERE id=$1")
        .bind(connection).execute(&db.su).await.unwrap();
    assert!(judge(f.admin_card).await.is_empty());
    db.finish().await;
}

/// Answers every dispatch the way APNs answers a token that was uninstalled.
struct DeadTokenPush;

#[async_trait::async_trait]
impl PushDispatcher for DeadTokenPush {
    async fn dispatch(&self, _dispatch: &PushDispatch) -> DispatchOutcome {
        DispatchOutcome::Accepted {
            apns_status: 410,
            apns_reason: Some("Unregistered".to_string()),
        }
    }
}

/// ADR-0204 D9 / #3930 — a dead APNs token is invalidated by the PRODUCTION
/// notifier role. The dev role file hands `momo_notifier` every verb on every
/// table, so no other `push_*` suite can see a missing `UPDATE` grant on
/// `push_token` — the v0.1.16 shape (`permission denied for table …` only in
/// production). The invalidation also runs in a SAVEPOINT, so the production
/// failure would be a log line and a token that is never retired: this suite is
/// the only place it turns red.
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn a_dead_push_token_is_invalidated_by_the_production_notifier_role() {
    let db = ProdDb::create().await;
    let seeded = seed_hosted_work_run(&db.su).await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let mut report = Report { failures: vec![] };

    let token_id: Uuid =
        sqlx::query_scalar("SELECT id FROM push_token WHERE workspace_id = $1 AND member_id = $2")
            .bind(seeded.workspace)
            .bind(seeded.requester)
            .fetch_one(&db.su)
            .await
            .expect("the requester's push token");
    let invalidated = |su: PgPool| async move {
        sqlx::query_scalar::<_, bool>(
            "SELECT invalidated_at IS NOT NULL FROM push_token WHERE id = $1",
        )
        .bind(token_id)
        .fetch_one(&su)
        .await
        .expect("read push_token")
    };

    // (1) The settle itself, as the production role, so a missing grant is NAMED:
    // the drain below swallows it (SAVEPOINT) and could only say "not invalidated".
    let log_id: Uuid = sqlx::query_scalar(
        "INSERT INTO push_dispatch_log \
           (workspace_id, message_id, member_id, push_token_id, collapse_id) \
         VALUES ($1, $2, $3, $4, 'm:prod-role-direct') RETURNING id",
    )
    .bind(seeded.workspace)
    .bind(seeded.answer)
    .bind(seeded.requester)
    .bind(token_id)
    .fetch_one(&db.su)
    .await
    .expect("claim a dispatch-log row");
    let workspace = seeded.workspace;
    let outcome = momo_db::tenant::with_tenant_tx(&notifier, workspace, move |conn| {
        Box::pin(async move {
            settle_dispatch_and_invalidate(
                conn,
                workspace,
                log_id,
                token_id,
                410,
                Some("Unregistered"),
            )
            .await
        })
    })
    .await;
    match outcome {
        Ok(SettleOutcome::Invalidated(_)) => {}
        Ok(SettleOutcome::InvalidationFailed { error, .. }) => report.failures.push(format!(
            "settle_dispatch_and_invalidate (as momo_notifier): the UPDATE failed: {error}"
        )),
        Ok(other) => report.failures.push(format!(
            "settle_dispatch_and_invalidate (as momo_notifier): expected Invalidated, got {other:?}"
        )),
        Err(error) => report.failures.push(format!(
            "settle_dispatch_and_invalidate (as momo_notifier): {error}"
        )),
    }
    if !invalidated(db.su.clone()).await {
        report
            .failures
            .push("the token was not invalidated by the settle (as momo_notifier)".to_string());
    }
    let status: Option<i32> =
        sqlx::query_scalar("SELECT apns_status FROM push_dispatch_log WHERE id = $1")
            .bind(log_id)
            .fetch_one(&db.su)
            .await
            .expect("read the settled log row");
    if status != Some(410) {
        report.failures.push(format!(
            "the receipt was not settled with the invalidation: {status:?}"
        ));
    }

    // (2) End to end through the drain: claim -> judge -> dispatch (410) -> settle.
    sqlx::query("UPDATE push_token SET invalidated_at = NULL WHERE id = $1")
        .bind(token_id)
        .execute(&db.su)
        .await
        .expect("revive the token");
    let drain = PushDrain::new(
        notifier.clone(),
        PushConfig::for_target(),
        Arc::new(DeadTokenPush),
    );
    report.check(
        "push drain (410)",
        "momo_notifier",
        drain.drain_once(16).await,
    );
    if !invalidated(db.su.clone()).await {
        report.failures.push(
            "push drain (as momo_notifier): a 410 left the token active — the invalidating UPDATE \
             was denied or skipped (check GRANT UPDATE (invalidated_at, updated_at) ON push_token)"
                .to_string(),
        );
    }

    // (3) The grant is two columns and nothing else: the notifier must not be able
    // to rewrite where a push goes, whose it is, or delete the row.
    for (what, sql) in [
        (
            "apns_token",
            "UPDATE push_token SET apns_token = 'x' WHERE id = $1",
        ),
        (
            "member_id",
            "UPDATE push_token SET member_id = member_id WHERE id = $1",
        ),
        (
            "device_id",
            "UPDATE push_token SET device_id = device_id WHERE id = $1",
        ),
        ("topic", "UPDATE push_token SET topic = 'x' WHERE id = $1"),
        (
            "created_at",
            "UPDATE push_token SET created_at = now() WHERE id = $1",
        ),
        ("DELETE", "DELETE FROM push_token WHERE id = $1"),
    ] {
        match sqlx::query(sql).bind(token_id).execute(&notifier).await {
            Ok(_) => report.failures.push(format!(
                "momo_notifier could write push_token ({what}) — the grant must be exactly \
                 UPDATE (invalidated_at, updated_at)"
            )),
            Err(error) if error.to_string().contains("permission denied") => {}
            Err(error) => report.failures.push(format!(
                "momo_notifier push_token ({what}): unexpected error {error}"
            )),
        }
    }

    db.finish().await;
    assert!(
        report.failures.is_empty(),
        "push token invalidation as the production notifier role failed:\n  {}",
        report.failures.join("\n  ")
    );
}

/// ADR-0204 증보 1 D8-a (#3987): the write that closes a streamed message also enqueues the
/// message's second push candidate, **as the role that closes it**. In production that is
/// `momo_app` (the REST `PATCH` with a `stream` block, in a tenant transaction) and
/// `momo_worker` (the agent worker's commit and cancel). Both can already write the outbox —
/// the 011 trigger inserts a candidate as the role that inserts the message — but a new
/// writer is a new place for "permission denied" to surface only in production, so this
/// opens and closes a stream as each of the two under the PRODUCTION grants
/// (`bootstrap_runtime_roles.sql`, applied in the Railway order), and reads the candidate back.
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn closing_a_stream_enqueues_its_candidate_as_every_role_that_writes_a_stream() {
    let db = ProdDb::create().await;
    let (workspace, owner, agent) = seed_personal_agent(&db.su).await;
    let channel = Uuid::new_v4();
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', 'stream-roles')")
        .bind(channel)
        .bind(workspace)
        .execute(&db.su)
        .await
        .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(&db.su)
        .await
        .expect("channel_seq");
    for member in [owner, agent] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(workspace)
        .bind(channel)
        .bind(member)
        .execute(&db.su)
        .await
        .expect("membership");
    }

    let mut failures: Vec<String> = vec![];
    for (role, password) in [
        ("momo_app", "momo_app_dev_pw"),
        ("momo_worker", "momo_worker_dev_pw"),
    ] {
        let pool = db.role(role, password).await;
        let run = Uuid::new_v4();
        let opened = momo_db::tenant::with_tenant_tx(&pool, workspace, move |conn| {
            Box::pin(async move {
                send_message_in_tx(
                    conn,
                    workspace,
                    NewMessage {
                        channel_id: channel,
                        author_member_id: agent,
                        message_type: MessageType::Text,
                        body: Some("답을 쓰는 중".to_string()),
                        props: serde_json::json!({ STREAM_PROPS_KEY.to_string(): opening_stream_props() }),
                        root_id: None,
                        reply_to_id: None,
                        client_msg_id: Some(run),
                        run_id: None,
                        hlc_ts: None,
                        hlc_count: None,
                    },
                )
                .await
            })
        })
        .await;
        let message = match opened {
            Ok(sent) => sent.message.id,
            Err(error) => {
                failures.push(format!("{role} open: {error}"));
                continue;
            }
        };
        let refs_policy = if role == "momo_app" {
            EditedFrameRefs::IncludeIfEnabled(true)
        } else {
            EditedFrameRefs::OmitForNonAppRole
        };
        let closed = momo_db::tenant::with_tenant_tx(&pool, workspace, move |conn| {
            Box::pin(async move {
                stream_message_body_in_tx(
                    conn,
                    workspace,
                    message,
                    agent,
                    "답이 끝났어요",
                    StreamEdit {
                        rev: 1,
                        is_final: true,
                        outcome: None,
                        provisional: false,
                        over_rest: false,
                        refuse_closed: false,
                    },
                    refs_policy,
                )
                .await
            })
        })
        .await;
        match closed {
            Err(error) => failures.push(format!("{role} close: {error}")),
            Ok(Err(refused)) => failures.push(format!("{role} close refused: {refused}")),
            Ok(Ok(_)) => {
                let candidates: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM outbox WHERE kind = 'push_candidate' \
                        AND payload->>'message_id' = $1 AND payload->>'source' = 'stream_closed'",
                )
                .bind(message.to_string())
                .fetch_one(&db.su)
                .await
                .expect("count the closing candidate");
                if candidates != 1 {
                    failures.push(format!(
                        "{role}: {candidates} closing candidates, expected 1"
                    ));
                }
            }
        }
    }
    db.finish().await;
    assert!(
        failures.is_empty(),
        "closing a stream under the production grants failed:\n  {}",
        failures.join("\n  ")
    );
}

/// A queued chat run raised an hour ago on the seeded hosted agent, its delivery job and ONE
/// `_ok` ring row — the woken-not-collected candidate (#4284; twice in #7144).
async fn queue_woken_run(su: &PgPool, seeded: &HostedRun) -> Uuid {
    let run = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, status, input, \
                                idempotency_key, created_at, updated_at) \
         VALUES ($1,$2,$3,$4,'queued', jsonb_build_object('type','chat'), $5, \
                 now() - interval '1 hour', now() - interval '1 hour')",
    )
    .bind(run)
    .bind(seeded.workspace)
    .bind(seeded.agent)
    .bind(seeded.channel)
    .bind(format!("t:{run}"))
    .execute(su)
    .await
    .expect("queued run");
    sqlx::query(
        "INSERT INTO outbox (workspace_id, kind, status, method, payload, partition_key) \
         VALUES ($1,'agent_job','pending','gateway', \
                 jsonb_build_object('run_id',$2::text,'agent_member_id',$3::text, \
                                    'channel_id',$4::text,'author_member_id',$5::text), $3)",
    )
    .bind(seeded.workspace)
    .bind(run.to_string())
    .bind(seeded.agent)
    .bind(seeded.channel)
    .bind(seeded.requester)
    .execute(su)
    .await
    .expect("delivery job");
    sqlx::query(
        "SELECT agent_run_event_append($1, $2, 'doorbell_rung', NULL, 'leading_ok', NULL, NULL)",
    )
    .bind(seeded.workspace)
    .bind(run)
    .execute(su)
    .await
    .expect("an ok ring row");
    run
}

/// ADR-0200 증보 3 E7 (#4284, acceptance 10): the `woken_not_collected` rule runs as the
/// REAL production notifier role. The dev bootstrap would hand the notifier every table and
/// pass anyway; this provisions the table-scoped production grants, ends a real woken run
/// with them, and then asserts what the role must NOT be able to read.
///
/// Status: written and type-checked, not run in stage 1 of #4284 (no Docker).
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn a_woken_uncollected_run_is_ended_by_the_production_notifier_role_with_column_scoped_reads()
{
    let db = ProdDb::create().await;
    let seeded = seed_hosted_work_run(&db.su).await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;

    // an ACTIVE hosted connection with a real token row (the sweep must not read it)
    let connection: Uuid = sqlx::query_scalar(
        "SELECT id FROM hosted_agent_connection WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(seeded.workspace)
    .bind(seeded.agent)
    .fetch_one(&db.su)
    .await
    .expect("the seeded connection");
    let scopes: Vec<String> = [
        "agent:port:connect",
        "agent:inbox:read",
        "messages:read",
        "messages:write",
        "agent:jobs:read",
        "agent:runs:callback",
    ]
    .iter()
    .map(|scope| (*scope).to_string())
    .collect();
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'detected', pairing_consumed_at = now(), detected_at = now(), \
                detected_by = $3, confirmed_by = $3, confirmed_at = now(), \
                approved_channel_ids = $4, approved_scopes = $5 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(seeded.workspace)
    .bind(connection)
    .bind(seeded.requester)
    .bind(vec![seeded.channel])
    .bind(&scopes)
    .execute(&db.su)
    .await
    .expect("detected connection");
    let token: Uuid = sqlx::query_scalar(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                           credential_class, hosted_connection_id, audience, created_by) \
         VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'),$4,'h', \
                'hosted_active',$5,'/v1/mcp/agent-port',$6) RETURNING id",
    )
    .bind(seeded.workspace)
    .bind(seeded.agent)
    .bind(format!(
        "momo_agent_v1.{}.{}",
        seeded.workspace,
        Uuid::new_v4().simple()
    ))
    .bind(&scopes)
    .bind(connection)
    .bind(seeded.requester)
    .fetch_one(&db.su)
    .await
    .expect("token");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status = 'active', active_token_id = $3, \
                proved_at = now(), proved_by = $4 WHERE workspace_id = $1 AND id = $2",
    )
    .bind(seeded.workspace)
    .bind(connection)
    .bind(token)
    .bind(seeded.agent)
    .execute(&db.su)
    .await
    .expect("activate");

    // a queued chat run raised an hour ago, its delivery job, and ONE `_ok` ring row
    let run = queue_woken_run(&db.su, &seeded).await;
    // the fixture wrote a message row by hand; bring the channel's counter up to it
    sqlx::query(
        "UPDATE channel_seq SET last_seq = COALESCE((SELECT max(seq) FROM message WHERE channel_id = $1), 0) \
          WHERE channel_id = $1",
    )
    .bind(seeded.channel)
    .execute(&db.su)
    .await
    .expect("channel_seq catch-up");
    tokio::time::sleep(std::time::Duration::from_millis(2200)).await;

    let policy = momo_outbox::StallPolicy {
        woken_expire_seconds: 1,
        ..momo_outbox::StallPolicy::default()
    };
    let stats = momo_notifier::run_stall_sweep::sweep_stalled_runs(&notifier, policy, 32)
        .await
        .expect("the sweep runs as the production notifier role without a permission error");
    assert!(stats.woken_not_collected >= 1, "{stats:?}");
    let ended = |run: Uuid| {
        let su = db.su.clone();
        async move {
            let (status, code): (String, Option<String>) =
                sqlx::query_as("SELECT status::text, error->>'code' FROM agent_run WHERE id = $1")
                    .bind(run)
                    .fetch_one(&su)
                    .await
                    .unwrap();
            (status, code)
        }
    };
    let woken_end = (
        "timed_out".to_string(),
        Some("woken_not_collected".to_string()),
    );
    assert_eq!(
        ended(run).await,
        woken_end,
        "the team connection's run ends"
    );

    // #7144: the registration hold, judged by the REAL role on a second run. The agent becomes
    // its owner's own connection (the owner an active non-guest member, PX1) and the workspace
    // switch is off: the facts read without a permission error, the job is not claimable, and the
    // sweep leaves the run queued. Switched back on, it is claimable and the sweep ends it.
    for sql in [
        "UPDATE agent SET classification = 'personal', classification_status = 'classified', \
                classification_source = 'self_registration', classified_at = now(), \
                invocation_scope = 'workspace', personal_external_owner_id = $2 \
          WHERE workspace_id = $1 AND owner_human_id = $2",
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'owner') \
         ON CONFLICT DO NOTHING",
        "UPDATE workspace SET settings = jsonb_set(settings, \
           '{member_personal_hosted_connections}', 'false'::jsonb) WHERE id = $1 AND $2 = $2",
    ] {
        let query = sqlx::query(sql).bind(seeded.workspace).bind(seeded.requester);
        query.execute(&db.su).await.expect(sql);
    }
    let held = queue_woken_run(&db.su, &seeded).await;
    tokio::time::sleep(std::time::Duration::from_millis(2200)).await;
    let claimable = || {
        let (pool, workspace, agent) = (notifier.clone(), seeded.workspace, seeded.agent);
        async move {
            momo_db::with_tenant_tx(&pool, workspace, move |conn| {
                Box::pin(async move {
                    momo_outbox::lock_woken_job_facts_in_tx(
                        conn, workspace, held, agent, connection,
                    )
                    .await
                    .map_err(momo_db::DbError::from)
                })
            })
            .await
            .expect("RED: the verdict's facts read as momo_notifier without a permission error")
            .claimable_by_oort
        }
    };
    assert!(!claimable().await, "RED: the switch is off: not claimable");
    momo_notifier::run_stall_sweep::sweep_stalled_runs(&notifier, policy, 32)
        .await
        .expect("the sweep runs as the production notifier role");
    assert_eq!(
        ended(held).await,
        ("queued".to_string(), None),
        "RED: the hold keeps the run"
    );

    // M1: inside workspace A's tenant tx the function answers A's value and NULL for another
    // workspace B whose switch is ON (RLS on the definer) — NULL is a hold, never a leak.
    let other = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO workspace (id, slug, name, settings) \
         VALUES ($1, $1::text, $1::text, '{\"member_personal_hosted_connections\": true}')",
    )
    .bind(other)
    .execute(&db.su)
    .await
    .expect("another workspace, switch on");
    let read = |id: Uuid| {
        let (pool, workspace) = (notifier.clone(), seeded.workspace);
        async move {
            momo_db::with_tenant_tx(&pool, workspace, move |conn| {
                Box::pin(async move {
                    sqlx::query_scalar::<_, Option<bool>>(
                        "SELECT public.notifier_personal_registration_on($1)",
                    )
                    .bind(id)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(momo_db::DbError::from)
                })
            })
            .await
            .expect("the notifier executes the switch function")
        }
    };
    assert_eq!(
        read(seeded.workspace).await,
        Some(false),
        "own workspace: its value"
    );
    assert_eq!(
        read(other).await,
        None,
        "RED: another workspace's switch must read NULL"
    );

    sqlx::query(
        "UPDATE workspace SET settings = jsonb_set(settings, \
           '{member_personal_hosted_connections}', 'true'::jsonb) WHERE id = $1",
    )
    .bind(seeded.workspace)
    .execute(&db.su)
    .await
    .expect("switch on");
    assert!(
        claimable().await,
        "the switch is on: claimable (positive control)"
    );
    momo_notifier::run_stall_sweep::sweep_stalled_runs(&notifier, policy, 32)
        .await
        .expect("the sweep runs as the production notifier role");
    assert_eq!(
        ended(held).await,
        woken_end,
        "switched back on: the personal run ends"
    );

    // What the role must hold, and must not. `has_*_privilege` answers for the role itself.
    let privilege = |sql: &'static str| {
        let su = db.su.clone();
        async move {
            sqlx::query_scalar::<_, bool>(sql)
                .fetch_one(&su)
                .await
                .unwrap()
        }
    };
    for (what, sql) in [
        (
            "hosted_agent_liveness.last_inbox_read_at",
            "SELECT has_column_privilege('momo_notifier','hosted_agent_liveness','last_inbox_read_at','SELECT')",
        ),
        (
            "hosted_agent_liveness.last_tool_error_at",
            "SELECT has_column_privilege('momo_notifier','hosted_agent_liveness','last_tool_error_at','SELECT')",
        ),
        (
            "hosted_agent_doorbell_ring.requested_at",
            "SELECT has_column_privilege('momo_notifier','hosted_agent_doorbell_ring','requested_at','SELECT')",
        ),
        (
            "agent_provider_pin.kind",
            "SELECT has_column_privilege('momo_notifier','agent_provider_pin','kind','SELECT')",
        ),
        (
            "hosted_agent_connection.approved_scopes",
            "SELECT has_column_privilege('momo_notifier','hosted_agent_connection','approved_scopes','SELECT')",
        ),
    ] {
        assert!(privilege(sql).await, "the notifier must read {what}");
    }
    for (what, sql) in [
        (
            "a table-level SELECT on hosted_agent_liveness",
            "SELECT has_table_privilege('momo_notifier','hosted_agent_liveness','SELECT')",
        ),
        (
            "hosted_agent_liveness.last_tool_call_at (not read)",
            "SELECT has_column_privilege('momo_notifier','hosted_agent_liveness','last_tool_call_at','SELECT')",
        ),
        (
            "a table-level SELECT on hosted_agent_doorbell_ring",
            "SELECT has_table_privilege('momo_notifier','hosted_agent_doorbell_ring','SELECT')",
        ),
        (
            "a table-level SELECT on agent_provider_pin",
            "SELECT has_table_privilege('momo_notifier','agent_provider_pin','SELECT')",
        ),
        (
            "any column of token",
            "SELECT has_any_column_privilege('momo_notifier','token','SELECT')",
        ),
        (
            "any column of hosted_agent_doorbell (url, secret_sealed)",
            "SELECT has_any_column_privilege('momo_notifier','hosted_agent_doorbell','SELECT')",
        ),
        (
            "hosted_agent_connection.pairing_challenge_hash",
            "SELECT has_column_privilege('momo_notifier','hosted_agent_connection','pairing_challenge_hash','SELECT')",
        ),
        (
            "workspace.settings (#7144: one value through the definer function only)",
            "SELECT has_column_privilege('momo_notifier','workspace','settings','SELECT')",
        ),
        (
            "the registration-switch function as momo_app (#7144: momo_notifier only)",
            "SELECT has_function_privilege('momo_app','public.notifier_personal_registration_on(uuid)','EXECUTE')",
        ),
    ] {
        assert!(!privilege(sql).await, "RED: the notifier must NOT hold {what}");
    }

    db.finish().await;
}

/// Make the seeded hosted connection a LIVE one — `active`, proved, with a real token row
/// and the channel approved — the state a hosted proposer is in when its card lapses.
async fn activate_seeded_hosted_connection(
    su: &PgPool,
    workspace: Uuid,
    agent: Uuid,
    requester: Uuid,
    channel: Uuid,
) -> Uuid {
    let connection: Uuid = sqlx::query_scalar(
        "SELECT id FROM hosted_agent_connection WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(workspace)
    .bind(agent)
    .fetch_one(su)
    .await
    .expect("the seeded connection");
    // The reference writer's authority predicate joins the agent's workspace membership and
    // profile rows too; the seeded work-run fixture does not need them and has neither.
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member') \
         ON CONFLICT DO NOTHING",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("agent workspace membership");
    sqlx::query(
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1,$2,$3,false) ON CONFLICT DO NOTHING",
    )
    .bind(agent)
    .bind(workspace)
    .bind(requester)
    .execute(su)
    .await
    .expect("agent profile");
    let scopes: Vec<String> = [
        "agent:port:connect",
        "agent:inbox:read",
        "messages:read",
        "messages:write",
        "agent:jobs:read",
        "agent:runs:callback",
        "workspace:propose",
    ]
    .iter()
    .map(|scope| (*scope).to_string())
    .collect();
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'detected', pairing_consumed_at = now(), detected_at = now(), \
                detected_by = $3, confirmed_by = $3, confirmed_at = now(), \
                approved_channel_ids = $4, approved_scopes = $5 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace)
    .bind(connection)
    .bind(requester)
    .bind(vec![channel])
    .bind(&scopes)
    .execute(su)
    .await
    .expect("detected connection");
    let token: Uuid = sqlx::query_scalar(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                           credential_class, hosted_connection_id, audience, created_by) \
         VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'),$4,'h', \
                'hosted_active',$5,'/v1/mcp/agent-port',$6) RETURNING id",
    )
    .bind(workspace)
    .bind(agent)
    .bind(format!(
        "momo_agent_v1.{}.{}",
        workspace,
        Uuid::new_v4().simple()
    ))
    .bind(&scopes)
    .bind(connection)
    .bind(requester)
    .fetch_one(su)
    .await
    .expect("token");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status = 'active', active_token_id = $3, \
                proved_at = now(), proved_by = $4 WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace)
    .bind(connection)
    .bind(token)
    .bind(agent)
    .execute(su)
    .await
    .expect("activate");
    connection
}

/// ADR-0186 증보 v5 U-f (#4702): a person's decision tells the hosted proposer through its
/// inbox — and **an expiry does not**. The reason is a grant, so only the production roles
/// can show it:
///
/// * the approval sweep runs as `momo_notifier`, which holds no column of `token` (a
///   BYPASSRLS role never reads a credential) and no write on the inbox tables, so a sweep
///   that wrote the proposer's reference would die with `permission denied`, roll the whole
///   workspace's sweep back and leave the run `awaiting_approval`. The dev role file hands the
///   notifier every table, and an inbox write there would pass.
/// * the decision route runs as `momo_app`, whose production grants do cover the reference
///   write — the two statements the approve and reject arms issue run here as that role.
///
/// | revert that makes it red |
/// |---|
/// | call `append_run_reference_in_tx` from `settle_expired_in_tx` (the sweep): `permission denied for table token`, the approval stays `pending` |
/// | grant `momo_notifier` a write on `hosted_agent_inbox_event` / `_counter`, or any column of `token` |
/// | drop `momo_app`'s write on the inbox tables: the reference write below fails |
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn an_expired_hosted_proposal_is_swept_by_the_production_notifier_role_without_touching_the_inbox(
) {
    let db = ProdDb::create().await;
    let seeded = seed_hosted_work_run(&db.su).await;
    let connection = activate_seeded_hosted_connection(
        &db.su,
        seeded.workspace,
        seeded.agent,
        seeded.requester,
        seeded.channel,
    )
    .await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let app = db.role("momo_app", "momo_app_dev_pw").await;

    // A `workspace_action` the hosted agent proposed, parked on the seeded run and overdue.
    let approval = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO approval \
           (id, workspace_id, run_id, channel_id, requested_by, action_type, payload, status, \
            expires_at) \
         VALUES ($1, $2, $3, $4, $5, 'workspace_action', \
                 jsonb_build_object('action', jsonb_build_object('id', 'channel.create', \
                                                                  'args', jsonb_build_object())), \
                 'pending', now() - interval '1 minute')",
    )
    .bind(approval)
    .bind(seeded.workspace)
    .bind(seeded.parked_run)
    .bind(seeded.channel)
    .bind(seeded.agent)
    .execute(&db.su)
    .await
    .expect("an overdue workspace action");
    // The fixture wrote its message row by hand; bring the channel's counter up to it, so the
    // expiry line the sweep writes takes the next `seq` rather than colliding with it.
    sqlx::query(
        "UPDATE channel_seq SET last_seq = COALESCE((SELECT max(seq) FROM message WHERE channel_id = $1), 0) \
          WHERE channel_id = $1",
    )
    .bind(seeded.channel)
    .execute(&db.su)
    .await
    .expect("channel_seq catch-up");

    // #3982: exercise the actual props/body UPDATE and its triggers, rather
    // than settling an approval with no request_message_id (which proves no grants).
    let (ws, channel, agent, run) = (
        seeded.workspace,
        seeded.channel,
        seeded.agent,
        seeded.parked_run,
    );
    let card = momo_db::with_tenant_tx(&app, ws, move |conn| Box::pin(async move {
        send_message_in_tx(conn, ws, NewMessage {
            channel_id: channel, author_member_id: agent, message_type: MessageType::ApprovalRequest,
            body: Some("채널을 만들어도 될까요?".into()),
            props: serde_json::json!({"approval_id": approval, "status":"pending", "last_attempt":"role_required"}),
            root_id: None, reply_to_id: None, client_msg_id: Some(Uuid::new_v4()),
            run_id: Some(run), hlc_ts: None, hlc_count: None,
        }).await
    })).await.expect("request card through the production app role");
    sqlx::query("UPDATE approval SET request_message_id=$2 WHERE id=$1")
        .bind(approval)
        .bind(card.message.id)
        .execute(&db.su)
        .await
        .unwrap();

    let stats = approval_sweep::sweep_expired_approvals(&notifier, 32)
        .await
        .expect("the sweep runs as the production notifier role");
    assert_eq!(
        stats.expired, 1,
        "the overdue card was settled — a sweep that tried to write the proposer's inbox \
         would have been denied and rolled back: {stats:?}"
    );
    let (approval_status, run_status): (String, String) = sqlx::query_as(
        "SELECT a.status::text, r.status::text FROM approval a JOIN agent_run r ON r.id = a.run_id \
          WHERE a.id = $1",
    )
    .bind(approval)
    .fetch_one(&db.su)
    .await
    .expect("the approval and its run");
    assert_eq!(
        (approval_status.as_str(), run_status.as_str()),
        ("expired", "timed_out")
    );
    let (props, body, state, edited): (
        serde_json::Value,
        String,
        String,
        Option<chrono::DateTime<chrono::Utc>>,
    ) = sqlx::query_as("SELECT props,body,state::text,edited_at FROM message WHERE id=$1")
        .bind(card.message.id)
        .fetch_one(&db.su)
        .await
        .unwrap();
    assert_eq!(
        props["status"], "expired",
        "notifier updated the actual card under production grants"
    );
    assert_eq!(props["result"]["line"], body);
    assert_eq!(body, "승인을 기다리다 만료됐어요");
    assert!(props.get("last_attempt").is_none());
    assert_eq!(state, "sent");
    assert!(edited.is_none());
    let frames: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id=$1 \
        AND payload->'data'->>'type'='message.edited' AND payload->'data'->'payload'->>'id'=$2",
    )
    .bind(ws)
    .bind(card.message.id.to_string())
    .fetch_one(&db.su)
    .await
    .unwrap();
    assert_eq!(frames, 1, "the notifier can publish the full row too");

    let inbox_rows = |su: PgPool| async move {
        let events: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM hosted_agent_inbox_event WHERE connection_id = $1",
        )
        .bind(connection)
        .fetch_one(&su)
        .await
        .expect("count inbox events");
        let counter: i64 = sqlx::query_scalar(
            "SELECT coalesce(max(last_seq), 0) FROM hosted_agent_inbox_counter \
              WHERE connection_id = $1",
        )
        .bind(connection)
        .fetch_one(&su)
        .await
        .expect("read the inbox counter");
        (events, counter)
    };
    assert_eq!(
        inbox_rows(db.su.clone()).await,
        (0, 0),
        "an expiry writes nothing to the proposer's inbox"
    );

    // The grants that keep it so.
    let privilege = |sql: &'static str| {
        let su = db.su.clone();
        async move {
            sqlx::query_scalar::<_, bool>(sql)
                .fetch_one(&su)
                .await
                .unwrap()
        }
    };
    for (what, sql) in [
        (
            "any column of token",
            "SELECT has_any_column_privilege('momo_notifier','token','SELECT')",
        ),
        (
            "INSERT on hosted_agent_inbox_event",
            "SELECT has_table_privilege('momo_notifier','hosted_agent_inbox_event','INSERT')",
        ),
        (
            "INSERT on hosted_agent_inbox_counter",
            "SELECT has_table_privilege('momo_notifier','hosted_agent_inbox_counter','INSERT')",
        ),
        (
            "UPDATE on hosted_agent_inbox_counter",
            "SELECT has_table_privilege('momo_notifier','hosted_agent_inbox_counter','UPDATE')",
        ),
    ] {
        assert!(
            !privilege(sql).await,
            "RED: the notifier must NOT hold {what}"
        );
    }

    // The decision route's half, as `momo_app` under the production grants: the reference
    // an approve or reject writes for a run — here the seeded, finished one — is written,
    // and writing it again is the same row.
    let finished_run: Uuid = sqlx::query_scalar(
        "SELECT id FROM agent_run WHERE workspace_id = $1 AND status = 'succeeded'",
    )
    .bind(seeded.workspace)
    .fetch_one(&db.su)
    .await
    .expect("the seeded finished run");
    let (workspace, agent, channel) = (seeded.workspace, seeded.agent, seeded.channel);
    let mut sequences = Vec::new();
    for _ in 0..2 {
        let seq = momo_db::with_tenant_tx(&app, workspace, move |conn| {
            Box::pin(async move {
                momo_messaging::append_run_reference_in_tx(
                    conn,
                    workspace,
                    agent,
                    connection,
                    channel,
                    finished_run,
                )
                .await
            })
        })
        .await
        .expect("momo_app writes the proposer's reference under the production grants");
        sequences.push(seq);
    }
    assert!(
        sequences[0].is_some(),
        "the live connection covers the room"
    );
    assert_eq!(sequences[0], sequences[1], "a replay is the same reference");
    assert_eq!(
        inbox_rows(db.su.clone()).await,
        (1, 1),
        "one run reference, one counter step"
    );

    db.finish().await;
}

// ADR-0217: seed the real card while the agent is seated. Later mutations model
// rows an older deployment left behind, independently of new stop cleanup.
async fn seed_dm_expiry_card(db: &ProdDb) -> (HostedRun, Uuid, Uuid) {
    let seeded = seed_hosted_work_run(&db.su).await;
    sqlx::query("UPDATE channel SET kind='dm',dm_key='admitted:' || id::text WHERE id=$1")
        .bind(seeded.channel)
        .execute(&db.su)
        .await
        .unwrap();
    sqlx::query("INSERT INTO dm_agent_admission(workspace_id,channel_id,agent_member_id,requested_by,trigger_message_id,required_human_ids,expires_at,admitted_at,admitted_after_seq) VALUES($1,$2,$3,$4,$5,ARRAY[$4::uuid],now()+interval '15 minutes',clock_timestamp(),1)")
        .bind(seeded.workspace).bind(seeded.channel).bind(seeded.agent).bind(seeded.requester).bind(seeded.answer).execute(&db.su).await.unwrap();
    sqlx::query("UPDATE channel_seq SET last_seq=(SELECT max(seq) FROM message WHERE channel_id=$1) WHERE channel_id=$1")
        .bind(seeded.channel).execute(&db.su).await.unwrap();
    let (approval, card) = add_dm_expiry_card(db, &seeded, seeded.parked_run).await;
    (seeded, approval, card)
}
async fn add_dm_expiry_card(db: &ProdDb, seeded: &HostedRun, run: Uuid) -> (Uuid, Uuid) {
    let (ws, channel, agent) = (seeded.workspace, seeded.channel, seeded.agent);
    let app = db.role("momo_app", "momo_app_dev_pw").await;
    let result=momo_db::with_tenant_tx(&app,ws,move |conn| Box::pin(async move {
        let approval=Uuid::new_v4();
        sqlx::query("INSERT INTO approval(id,workspace_id,run_id,channel_id,requested_by,action_type,payload,status,expires_at) VALUES($1,$2,$3,$4,$5,'tool_call','{}','pending',now()-interval '1 minute')")
            .bind(approval).bind(ws).bind(run).bind(channel).bind(agent).execute(&mut *conn).await?;
        let mut message=NewMessage::text(channel,agent,"pending card");
        message.message_type=MessageType::ApprovalRequest; message.run_id=Some(run);
        message.props=serde_json::json!({"status":"pending","approval_id":approval});
        let card=send_message_in_tx(conn,ws,message).await?.message.id;
        momo_agent::approval::attach_request_message_in_tx(conn,ws,approval,card).await?;
        Ok((approval,card))
    })).await.unwrap();
    app.close().await;
    result
}

#[tokio::test]
#[ignore = "dedicated real PG; production notifier grants"]
async fn dm_expiry_closes_legacy_cards_after_removal_suspension_and_retirement() {
    let db = ProdDb::create().await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let role: String = sqlx::query_scalar("SELECT current_user::text")
        .fetch_one(&notifier)
        .await
        .unwrap();
    assert_eq!(role, "momo_notifier");
    for state in ["removed", "suspended", "deleted"] {
        let (seeded, approval, card) = seed_dm_expiry_card(&db).await;
        if state == "removed" {
            sqlx::query("UPDATE membership SET left_at=now() WHERE channel_id=$1 AND member_id=$2")
                .bind(seeded.channel)
                .bind(seeded.agent)
                .execute(&db.su)
                .await
                .unwrap();
            sqlx::query("UPDATE dm_agent_admission SET revoked_at=now() WHERE channel_id=$1")
                .bind(seeded.channel)
                .execute(&db.su)
                .await
                .unwrap();
        } else {
            sqlx::query("UPDATE member SET status=$2::member_status WHERE id=$1")
                .bind(seeded.agent)
                .bind(state)
                .execute(&db.su)
                .await
                .unwrap();
        }
        let pass = approval_sweep::sweep_expired_approvals(&notifier, 32)
            .await
            .unwrap();
        assert_eq!(
            (pass.expired, pass.failed),
            (1, 0),
            "old {state} card must settle as notifier: {pass:?}"
        );
        let closed: bool=sqlx::query_scalar("SELECT a.status='expired' AND m.props->>'status'='expired' AND r.status='timed_out' FROM approval a JOIN message m ON m.id=a.request_message_id JOIN agent_run r ON r.id=a.run_id WHERE a.id=$1 AND m.id=$2")
            .bind(approval).bind(card).fetch_one(&db.su).await.unwrap();
        assert!(closed, "both the card and run close after {state}");
        let lines: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE channel_id=$1 AND run_id=$2 AND type='tool_result'",
        )
        .bind(seeded.channel)
        .bind(seeded.parked_run)
        .fetch_one(&db.su)
        .await
        .unwrap();
        assert_eq!(lines, 0, "no fresh agent utterance after {state}");
        let audited: i64=sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action='approval.expired' AND target_id=$2")
            .bind(seeded.workspace).bind(approval).fetch_one(&db.su).await.unwrap();
        assert_eq!(audited, 1, "a skipped line still records the expiry");
    }
    notifier.close().await;
    db.finish().await;
}

#[tokio::test]
#[ignore = "dedicated real PG; production notifier grants"]
async fn dm_expiry_savepoint_isolates_one_bad_card_and_retries_it_next_tick() {
    let db = ProdDb::create().await;
    let (seeded, bad, bad_card) = seed_dm_expiry_card(&db).await;
    let other_run = Uuid::new_v4();
    sqlx::query("INSERT INTO agent_run(id,workspace_id,agent_member_id,channel_id,status,input,idempotency_key) VALUES($1,$2,$3,$4,'awaiting_approval','{}',$5)")
        .bind(other_run).bind(seeded.workspace).bind(seeded.agent).bind(seeded.channel).bind(other_run.to_string()).execute(&db.su).await.unwrap();
    let (good, good_card) = add_dm_expiry_card(&db, &seeded, other_run).await;
    // Fail during card UPDATE, after the approval status and its side effects
    // were written. This proves rollback as well as continuation.
    let fault=format!("CREATE FUNCTION r2_fail_card() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='{bad_card}'::uuid THEN RAISE EXCEPTION 'injected card update failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER r2_fail_card BEFORE UPDATE ON message FOR EACH ROW EXECUTE FUNCTION r2_fail_card();");
    sqlx::raw_sql(&fault).execute(&db.su).await.unwrap();
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;
    let first = approval_sweep::sweep_expired_approvals(&notifier, 32)
        .await
        .unwrap();
    assert_eq!(
        (first.expired, first.failed),
        (1, 1),
        "one failure cannot abort its neighbor: {first:?}"
    );
    for (id, card, want) in [(bad, bad_card, "pending"), (good, good_card, "expired")] {
        let (ledger,face):(String,String)=sqlx::query_as("SELECT a.status::text,m.props->>'status' FROM approval a JOIN message m ON m.id=a.request_message_id WHERE a.id=$1 AND m.id=$2")
            .bind(id).bind(card).fetch_one(&db.su).await.unwrap();
        assert_eq!(
            (ledger.as_str(), face.as_str()),
            (want, want),
            "atomic settlement for {id}"
        );
    }
    sqlx::raw_sql("DROP TRIGGER r2_fail_card ON message; DROP FUNCTION r2_fail_card();")
        .execute(&db.su)
        .await
        .unwrap();
    let second = approval_sweep::sweep_expired_approvals(&notifier, 32)
        .await
        .unwrap();
    assert_eq!(
        (second.expired, second.failed),
        (1, 0),
        "the failed approval is retried next tick"
    );
    let done: bool=sqlx::query_scalar("SELECT a.status='expired' AND r.status='timed_out' FROM approval a JOIN agent_run r ON r.id=a.run_id WHERE a.id=$1").bind(bad).fetch_one(&db.su).await.unwrap();
    assert!(
        done,
        "the retry commits rather than merely skipping the failed card"
    );
    notifier.close().await;
    db.finish().await;
}

/// ADR-0206 D11·D15 (#4341) — the test push runs as the PRODUCTION roles. The dev role file hands
/// every runtime role every verb on every table, so no other suite can see a grant the real roles
/// lack. Here `momo_app` reserves the slot (the four `notification_rule` test columns, the
/// `push_token` count) and enqueues the `push_system` row in one transaction; `momo_notifier`
/// drains it (the `push_system` claim, the token/device/member reads, the dispatch-log claim with
/// a NULL message, the settle); `momo_app` reads the outcome back through the diagnostics. A
/// missing grant on any step is a `permission denied` that only this suite sees.
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn a_test_push_runs_as_the_production_app_and_notifier_roles() {
    let db = ProdDb::create().await;
    let workspace = Uuid::new_v4();
    let member = Uuid::new_v4();
    let device = Uuid::new_v4();
    sqlx::raw_sql(&format!(
        "INSERT INTO workspace (id, slug, name) VALUES ('{workspace}', 'prod-{workspace}', 'prod');
         INSERT INTO member (id, workspace_id, kind, display_name, handle)
           VALUES ('{member}', '{workspace}', 'human', 'prod-me', 'prod-me');
         INSERT INTO device (id, workspace_id, member_id, platform)
           VALUES ('{device}', '{workspace}', '{member}', 'ios'::device_platform);
         INSERT INTO push_token (workspace_id, device_id, member_id, apns_token, env, topic)
           VALUES ('{workspace}', '{device}', '{member}', '{token}', 'sandbox'::push_env, 'kim.dawn.momo.e2e');",
        token = Uuid::new_v4().simple().to_string().repeat(2),
    ))
    .execute(&db.su)
    .await
    .expect("seed a member with one live token");
    let app = db.role("momo_app", "momo_app_dev_pw").await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;

    // (1) As momo_app: reserve and enqueue in one transaction.
    let test_id = momo_db::tenant::with_tenant_tx(&app, workspace, move |conn| {
        Box::pin(async move {
            let TestPushSlot::Reserved {
                test_id,
                device_count,
            } = reserve_test_push_in_tx(conn, workspace, member).await?
            else {
                panic!("a member with a live token must get a slot");
            };
            assert_eq!(device_count, 1);
            emit_push_system(
                conn,
                workspace,
                PushSystemReason::TestNotification,
                member,
                None,
                test_id,
                &test_notification_collapse_id(test_id),
            )
            .await?;
            Ok(test_id)
        })
    })
    .await
    .expect("momo_app reserves the slot and enqueues the push_system row");

    // (2) As momo_notifier: drain the second feed.
    let relay = Arc::new(RecordingPush {
        sent: Mutex::new(Vec::new()),
    });
    let drain = PushDrain::new(notifier.clone(), PushConfig::for_target(), relay.clone());
    let stats = drain
        .drain_system_once(16)
        .await
        .expect("momo_notifier claims the push_system row");
    assert_eq!((stats.claimed, stats.dispatched), (1, 1), "{stats:?}");
    let sent = relay.sent.lock().unwrap().clone();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].reason, "test_notification");
    assert_eq!(sent[0].category, "momo.system");
    let (status, message): (Option<i32>, Option<Uuid>) = sqlx::query_as(
        "SELECT apns_status, message_id FROM push_dispatch_log WHERE collapse_id = $1",
    )
    .bind(test_notification_collapse_id(test_id))
    .fetch_one(&db.su)
    .await
    .expect("the dispatch-log row");
    assert_eq!((status, message), (Some(200), None));

    // (3) As momo_app again: the diagnostics read the result back.
    let diagnostics = momo_db::tenant::with_tenant_tx(&app, workspace, move |conn| {
        Box::pin(async move { compute_diagnostics(conn, workspace, member, None, None).await })
    })
    .await
    .expect("momo_app reads the diagnostics");
    assert!(diagnostics.ok, "{diagnostics:?}");
    let last = diagnostics.last_test.expect("the last test");
    assert_eq!((last.id, last.status), (test_id, LastTestStatus::Sent));

    // (4) The notifier cannot write the feed it drains: a push_system row is the API's to make.
    let denied = sqlx::query(
        "INSERT INTO notification_rule (workspace_id, member_id) VALUES ($1, $2) \
         ON CONFLICT (workspace_id, member_id) DO UPDATE SET last_test_id = $3",
    )
    .bind(workspace)
    .bind(member)
    .bind(Uuid::new_v4())
    .execute(&notifier)
    .await;
    let denied = denied.expect_err("momo_notifier must not be able to write notification_rule");
    assert!(
        denied.to_string().contains("permission denied"),
        "the refusal is a missing grant, not some other error: {denied}"
    );
    notifier.close().await;
    app.close().await;
    db.finish().await;
}

/// ADR-0206 증보 6 HN3 (#2767) — a huddle start record runs through the real `start_huddle`
/// write (`momo_app`) and push judgment + drain (`momo_notifier`) under the production
/// `bootstrap_runtime_roles.sql` grants. `momo_notifier` reads `huddle.record_message_id` and
/// `huddle.ended_at` via its existing `SELECT ON TABLE huddle`, and still cannot mutate `huddle`.
#[tokio::test]
#[ignore = "needs a pgvector/pg18 superuser DB (DATABASE_URL); creates and drops a database"]
async fn a_huddle_start_push_runs_as_the_production_notifier_role() {
    let db = ProdDb::create().await;
    let workspace = Uuid::new_v4();
    let starter = Uuid::new_v4();
    let peer = Uuid::new_v4();
    let channel = Uuid::new_v4();
    let device = Uuid::new_v4();
    sqlx::raw_sql(&format!(
        "INSERT INTO workspace (id, slug, name) VALUES ('{workspace}', 'huddle-prod-{workspace}', 'huddle-prod');
         INSERT INTO member (id, workspace_id, kind, status, display_name, handle)
           VALUES ('{starter}', '{workspace}', 'human', 'active', 'starter', 'starter'),
                  ('{peer}', '{workspace}', 'human', 'active', 'peer', 'peer');
         INSERT INTO workspace_membership (workspace_id, member_id, role)
           VALUES ('{workspace}', '{starter}', 'member'::membership_role),
                  ('{workspace}', '{peer}', 'member'::membership_role);
         INSERT INTO channel (id, workspace_id, kind, name)
           VALUES ('{channel}', '{workspace}', 'public', 'huddle-room');
         INSERT INTO channel_seq (channel_id, workspace_id, last_seq)
           VALUES ('{channel}', '{workspace}', 0);
         INSERT INTO membership (workspace_id, channel_id, member_id)
           VALUES ('{workspace}', '{channel}', '{starter}'),
                  ('{workspace}', '{channel}', '{peer}');
         INSERT INTO device (id, workspace_id, member_id, platform)
           VALUES ('{device}', '{workspace}', '{peer}', 'ios'::device_platform);
         INSERT INTO push_token (workspace_id, device_id, member_id, apns_token, env, topic)
           VALUES ('{workspace}', '{device}', '{peer}', '{token}', 'sandbox'::push_env, 'kim.dawn.momo.e2e');",
        token = Uuid::new_v4().simple().to_string().repeat(2),
    ))
    .execute(&db.su)
    .await
    .expect("seed huddle prod-role world");

    let app = db.role("momo_app", "momo_app_dev_pw").await;
    let notifier = db.role("momo_notifier", "momo_notifier_dev_pw").await;

    let started = start_huddle(
        &app,
        workspace,
        channel,
        HuddleActor {
            member_id: starter,
            via_token_id: None,
        },
    )
    .await
    .expect("momo_app starts huddle and enqueues push_candidate");
    assert!(started.created);

    let relay = Arc::new(RecordingPush {
        sent: Mutex::new(Vec::new()),
    });
    let drain = PushDrain::new(notifier.clone(), PushConfig::for_target(), relay.clone());
    let stats = drain
        .drain_once(16)
        .await
        .expect("momo_notifier judges huddle_start under production role grants");
    assert_eq!((stats.claimed, stats.dispatched), (1, 1), "{stats:?}");
    let sent = relay.sent.lock().unwrap().clone();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].reason, "huddle_start");
    assert_eq!(sent[0].category, "momo.message");
    assert_eq!(sent[0].channel_id, channel.hyphenated().to_string());
    assert_eq!(sent[0].device_id, device.hyphenated().to_string());

    // Least privilege: `momo_notifier` may read `huddle` and settle via `momo_app`, never write
    // `huddle` directly.
    for (verb, sql) in [
        ("UPDATE", "UPDATE huddle SET ended_at = now() WHERE false"),
        ("DELETE", "DELETE FROM huddle WHERE false"),
    ] {
        let err = sqlx::query(sql)
            .execute(&notifier)
            .await
            .expect_err(&format!("momo_notifier must not {verb} huddle"));
        assert!(
            err.to_string().contains("permission denied"),
            "{verb} huddle failed for a reason other than permission: {err}"
        );
    }

    notifier.close().await;
    app.close().await;
    db.finish().await;
}
