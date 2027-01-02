//! `momo-db` — DB foundation for the Rust rewrite (ADR-0145 B안, D1/D2).
//!
//! This crate owns the two invariant-bearing DB seams that the whole server
//! leans on:
//!
//! * **RLS GUC wiring is here and only here** — [`tenant::with_tenant_tx`] is the
//!   single place that sets `app.workspace_id` (via `SET LOCAL`, transaction
//!   scoped). Invariant #6 (RLS FORCE) becomes structural: a domain query that
//!   does not go through a tenant transaction never gets the GUC, so the DB
//!   policies filter it to zero rows. Ports Swift `DB/Database.swift:85-105`.
//! * **The migration runner reuses the existing 65 SQL files in place**
//!   (`server/Migrations/NNN_*.sql`), unmodified — the DB enforcement layer is
//!   language independent (ADR-0145). See [`migrate`].
//!
//! B0 scope: pool setup, tenant/variant transaction guards, migration
//! discovery+runner, and an `audit_log` write stub. No domain queries (B1+),
//! no new migrations.

pub mod alert_audit;
pub mod audit;
pub mod dev_calls;
pub mod error;
pub mod guest;
pub mod heartbeat;
pub mod member_block;
pub mod migrate;
pub mod moderation;
pub mod pool;
pub mod small_dm;
pub mod stickers;
pub mod tenant;

pub use alert_audit::{
    record_installation_alert, AlertSendResult, InstallationAlertEvent,
    INSTALLATION_ALERT_ADMIN_GUC,
};
pub use error::DbError;
pub use heartbeat::{
    default_heartbeat_interval, list_worker_heartbeats, upsert_worker_heartbeat, DrainProgress,
    HeartbeatErrorCode, HeartbeatStatus, WorkerHeartbeatRow, WorkerHeartbeatUpdate, WorkerService,
    DEFAULT_HEARTBEAT_INTERVAL_SECS, DEFAULT_HEARTBEAT_STALE_SECS, DEFAULT_LAG_DEGRADED_SECS,
    DEFAULT_RELAY_DRAIN_STALL_SECS,
};
pub use migrate::{run_migrations, MigrationReport, SeedMode};
pub use pool::{connect, PoolConfig};
pub use tenant::{
    rebind_tenant_guc, run_as_worker_workspace_key_in_tx, with_github_app_admin_tx, with_github_tx,
    with_provider_link_admin_readonly_tx, with_provider_link_admin_tx,
    with_provider_quota_ingest_tx, with_tenant_tx, with_tenant_tx_prelude,
    with_worker_github_signal_pr_tx, with_worker_key_ledger_tx, with_worker_workspace_key_tx,
    GithubGuc, GithubScope,
};

// Re-export the sqlx types domain crates build on, so B1+ crates depend on one
// pinned sqlx through `momo-db` rather than each pinning their own.
pub use sqlx::{self, PgConnection, PgPool, Postgres, Transaction};
