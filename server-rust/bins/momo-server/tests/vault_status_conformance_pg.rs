//! #6484 + #6517 + #6562 (ADR-0228 D5 · 로3 · ADR-0229 R35 · R42 · R46) — role-scoped read-only
//! vault status (`GET /v1/workspaces/{ws}/vault/status`) on the real Axum router
//! against an isolated PostgreSQL 18 `momo_app` (NOBYPASSRLS) pool.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `three_roles_and_two_workspaces_enforce_strict_scope_and_tenant_boundaries` | installation rows only for installation operators; workspace rows only for workspace owners/admins (operator-only gets 0 workspace rows, admin-only gets 0 installation rows); personal rows & aliases only for self; 0 cross-workspace rows/counts; guests, suspended members, agents, dev tokens refused appropriately; `Cache-Control: no-store` on every 200; re-runnable on the same DB without unique-fingerprint collision | drop `is_installation_operator` / `is_workspace_admin` / `owner_member_id = $2` / `workspace_scope` / `FullPersonSession` / `label` exclusion / `no_store` |
//! | `no_data_no_permission_and_real_zero_are_distinct_on_empty_installation_and_workspace` | `no_data`, `no_permission`, and `empty` (real 0 count) appear as three distinct states; 0 `empty` rows without `source`/`checkedAtMs`; 0 `lastUsedAtMs == issuedAtMs` | collapse `no_data` into `empty`, omit `source`/`checkedAtMs`, or substitute `issuedAtMs` for `lastUsedAtMs` |
//! | `hundred_http_reads_perform_zero_decryptions_zero_http_zero_db_writes_and_zero_secret_leaks` | 100 consecutive HTTP GET calls across all three roles trigger 0 `open_bearer` calls, 0 `ProviderProbe` calls, 0 write transaction IDs (`pg_snapshot_xmax`), 0 per-table DB tuple mutations (measured after all other client backends and the server pool shut down and flush stats), 0 `audit_log`/`outbox` row increases, and 0 plaintext/4-char-tail/fingerprint occurrences in responses and server tracing logs (after UUID stripping). Known measurement gaps documented in function comments (#6562 AC4): one-shot XID-only writes coinciding with an autovacuum retry window, and sequence advances (`nextval`/`setval`) outside `READ ONLY` transactions | call `decrypt_link`/`open_bearer`, dial `provider_probe`, write an audit/table row (e.g. `UPDATE token SET last_used_at = now()`), or log/echo secret, masked 4-char tail, or fingerprint |
//! | `workspace_server_team_keys_definer_catalog_and_column_boundaries` | workspace-admin server-key lookup runs via `momo_vault_private.workspace_visible_server_team_keys()` without `app.provider_link_admin`; `PUBLIC` & non-API roles hold 0 EXECUTE; definer role `momo_vault_ref_definer` is `NOLOGIN NOSUPERUSER NOBYPASSRLS`, cannot SELECT ciphertext/mode/updated_by or disabled backups; DB function itself returns redacted `base_url` (`scheme://host[:port][path]` with userinfo/query/fragment stripped, #6562 AC2); non-admin/guest/suspended callers get `42501` | grant `PUBLIC` EXECUTE, widen `momo_vault_ref_definer` column/row grants, remove role check in function, return raw `base_url` with userinfo/query/fragment from DB function, or re-open `app.provider_link_admin` for workspace admins |
//! | `log_tail_guard_strips_uuids_and_catches_masked_four_char_tails_in_plain_logs` | offline control: `strip_uuid_like_tokens` strips prefixed hyphenated (`legacy_personal:<uuid>`, `server_config:backup:<uuid>`, `installation:backup:<uuid>`) and 32-hex UUIDs without blinding 4-char masked-tail detection on plain tracing logs or JSON values | skip non-JSON tail scan in `assert_no_secrets_or_fingerprints` or corrupt UUID stripping |
//! | `table_write_diff_reports_per_table_and_per_kind_deltas` | offline control: per-table write diffing names every mutated `schema.table` and its `ins`/`upd`/`del` deltas while ignoring unchanged tables | drop per-table diffing or omit table names / write kinds from failure output |

use std::collections::BTreeMap;
use std::io;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::sqlx::{self, Row};
use momo_db::PgPool;
use momo_provider_probe::{ProbeReport, ProbeTarget, ProviderProbe};
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, SettingsConfig,
};
use momo_server::{build_app, AppState};
use momo_settings::{
    key_fingerprint, open_bearer_call_count, read_workspace_visible_server_team_keys_in_tx,
    seal_bearer,
};
use momo_test_support::{
    apply_bootstrap_roles, database_url, ensure_schema_and_roles_pg_env, momo_app_password,
    momo_app_pool_with_max, momo_notifier_pool_with_max, momo_relay_pool_with_max,
    momo_worker_pool_with_max, superuser_pool, test_lock,
};
use serde_json::Value;
use tracing_subscriber::fmt::MakeWriter;
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "vault-status-pg-conformance-signing-secret";
const MASTER_KEY: &str = "vault-status-pg-conformance-master-6484";
// Use non-hex 4-char tails so timestamps/ports/UUIDs never collide with them, while
// UUID stripping still keeps hex-like tokens in logs/JSON from causing false positives.
const PRIMARY_SECRET: &str = "sk-live-vault6484-primary-aaaa1111k9z2m7x4";
const BACKUP_SECRET: &str = "sk-live-vault6484-backup-cccc3333p3w6q8v1";
const ENV_SECRET: &str = "sk-live-vault6484-env-eeee5555r5n9t2y7";
// 살아 있는 개인 키의 지문은 설치 전체에서 하나뿐이라(유일 제약 `personal_provider_link_fp_active_uk`),
// 같은 DB에서 시험을 다시 돌려도 준비 자료가 겹치지 않게 매 실행마다 고유 UUID를 섞되 끝 8글자·4글자
// 꼬리 센티널은 유지한다(#6562).
const ALICE_KEY_TAIL8: &str = "h4j8k6n3";
const BOB_KEY_TAIL8: &str = "w9p2x5v8";
const CAROL_KEY_TAIL8: &str = "z7q4m9y2";
const DAVE_KEY_TAIL8: &str = "n3t8r6w5";

fn unique_personal_secret(tag: &str, tail8: &str) -> String {
    format!(
        "sk-live-vault6484-{tag}-{}-{tail8}",
        Uuid::new_v4().simple()
    )
}

const KEY_TAILS: [&str; 7] = ["m7x4", "q8v1", "t2y7", "k6n3", "x5v8", "m9y2", "r6w5"];

const ALICE_ALIAS: &str = "alice-private-alias-6484";
const BOB_ALIAS: &str = "bob-private-alias-6484";
const CAROL_WS2_ALIAS: &str = "carol-ws2-private-alias-6484";
const WS2_ENDPOINT: &str = "ws2-secret-provider.example.test";
const DISABLED_BACKUP_ENDPOINT: &str = "disabled-installation-backup.example.test";

struct CountingProbe {
    calls: AtomicUsize,
}

#[async_trait::async_trait]
impl ProviderProbe for CountingProbe {
    async fn probe(&self, _target: &ProbeTarget) -> ProbeReport {
        self.calls.fetch_add(1, Ordering::SeqCst);
        panic!("vault status endpoint must never invoke ProviderProbe / outbound HTTP");
    }
}

#[derive(Clone)]
struct BufferWriter(Arc<Mutex<Vec<u8>>>);

struct GuardWriter(Arc<Mutex<Vec<u8>>>);

impl io::Write for GuardWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().expect("log lock").extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for BufferWriter {
    type Writer = GuardWriter;

    fn make_writer(&'a self) -> Self::Writer {
        GuardWriter(self.0.clone())
    }
}

struct TestServer {
    base: String,
    pool: PgPool,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl TestServer {
    fn base(&self) -> &str {
        &self.base
    }

    /// Stop accepting requests, wait briefly for the Axum server task to finish,
    /// and close its database pool so PostgreSQL backends disconnect and flush
    /// cumulative table statistics synchronously via `pgstat_shutdown_hook`.
    async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(mut task) = self.task.take() {
            if tokio::time::timeout(Duration::from_secs(5), &mut task)
                .await
                .is_err()
            {
                task.abort();
                let _ = task.await;
            }
        }
        self.pool.close().await;
    }
}

async fn start_server(
    pool: PgPool,
    platform_admin_emails: Vec<String>,
    env_provider: momo_settings::ProviderConfig,
    probe: Arc<CountingProbe>,
) -> TestServer {
    let pool_handle = pool.clone();
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_settings(SettingsConfig {
        provider_link_master_key: Some(MASTER_KEY.to_string()),
        env_provider,
        platform_admin_emails,
        environment: "local".to_string(),
    })
    .with_provider_probe(probe)
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: "vault-status-pg-gateway-secret".to_string(),
        allow_legacy_secret: false,
    })
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: false,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        subscription_agents_enabled: false,
        ..AgentPortConfig::default()
    });
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind momo-server");
    let address: SocketAddr = listener.local_addr().expect("server address");
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        })
        .await;
    });
    TestServer {
        base: format!("http://{address}"),
        pool: pool_handle,
        shutdown: Some(shutdown_tx),
        task: Some(task),
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct TableWriteCounts {
    ins: i64,
    upd: i64,
    del: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TableWriteDelta {
    table: String,
    ins: i64,
    upd: i64,
    del: i64,
}

impl TableWriteDelta {
    fn total(&self) -> i64 {
        self.ins + self.upd + self.del
    }
}

struct DbWriteStatsSnapshot {
    tables: BTreeMap<String, TableWriteCounts>,
    autovac_ops: i64,
}

fn diff_table_writes(
    before: &BTreeMap<String, TableWriteCounts>,
    after: &BTreeMap<String, TableWriteCounts>,
) -> Vec<TableWriteDelta> {
    let mut diffs = Vec::new();
    for (table, after_counts) in after {
        let before_counts = before.get(table).copied().unwrap_or_default();
        let ins = after_counts.ins - before_counts.ins;
        let upd = after_counts.upd - before_counts.upd;
        let del = after_counts.del - before_counts.del;
        if ins != 0 || upd != 0 || del != 0 {
            diffs.push(TableWriteDelta {
                table: table.clone(),
                ins,
                upd,
                del,
            });
        }
    }
    diffs
}

fn format_table_write_diffs(diffs: &[TableWriteDelta]) -> String {
    if diffs.is_empty() {
        return "none".to_string();
    }
    diffs
        .iter()
        .map(|d| {
            format!(
                "  - {}: ins={:+}, upd={:+}, del={:+} (total={:+})",
                d.table,
                d.ins,
                d.upd,
                d.del,
                d.total()
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

async fn named_superuser_pool(max_connections: u32, app_name: &str) -> PgPool {
    debug_assert!(
        app_name.len() <= 63,
        "PostgreSQL application_name is truncated at NAMEDATALEN - 1 (63 bytes)"
    );
    let options: PgConnectOptions = database_url()
        .parse()
        .expect("DATABASE_URL parses as a postgres connect string");
    PgPoolOptions::new()
        .max_connections(max_connections)
        .connect_with(options.application_name(app_name))
        .await
        .expect("connect to conformance DB as superuser")
}

async fn named_momo_app_pool(max_connections: u32, app_name: &str) -> PgPool {
    debug_assert!(
        app_name.len() <= 63,
        "PostgreSQL application_name is truncated at NAMEDATALEN - 1 (63 bytes)"
    );
    let options: PgConnectOptions = database_url()
        .parse()
        .expect("DATABASE_URL parses as a postgres connect string");
    PgPoolOptions::new()
        .max_connections(max_connections)
        .connect_with(
            options
                .username("momo_app")
                .password(&momo_app_password())
                .application_name(app_name),
        )
        .await
        .expect("connect as momo_app")
}

/// Wait until every backend tagged with `app_name` disappears from `pg_stat_activity`.
///
/// PostgreSQL runs `before_shmem_exit(pgstat_shutdown_hook)` (`pgstat_report_stat(true)`)
/// before `on_shmem_exit(pgstat_beshutdown_hook)` removes the row from `pg_stat_activity`,
/// so once `count == 0` every pending table stat from those backends is already flushed
/// into shared memory.
async fn wait_backends_gone(observer: &PgPool, app_name: &str, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        let active: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint \
               FROM pg_stat_activity \
              WHERE datname = current_database() \
                AND application_name = $1",
        )
        .bind(app_name)
        .fetch_one(observer)
        .await
        .expect("query pg_stat_activity for exiting backends");
        if active == 0 {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for PostgreSQL backends `{app_name}` to exit and flush stats (still active: {active})"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Wait until every other client backend on this database (e.g. a previous test's
/// closing `su`/`app` pool or the just-closed `setup_su` pool) disappears from
/// `pg_stat_activity`, ensuring all prior backends have completed `pgstat_shutdown_hook`
/// before we capture the read-window baseline (#6562).
async fn wait_other_client_backends_gone(observer: &PgPool, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        let active: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint \
               FROM pg_stat_activity \
              WHERE datname = current_database() \
                AND pid <> pg_backend_pid() \
                AND backend_type = 'client backend'",
        )
        .fetch_one(observer)
        .await
        .expect("query other client backends in pg_stat_activity");
        if active == 0 {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for other PostgreSQL client backends to exit and flush stats (still active: {active})"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn active_autovacuum_workers(observer: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint \
           FROM pg_stat_activity \
          WHERE datname = current_database() \
            AND backend_type = 'autovacuum worker'",
    )
    .fetch_one(observer)
    .await
    .expect("query active autovacuum workers")
}

async fn wait_autovacuum_idle(observer: &PgPool, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        let active = active_autovacuum_workers(observer).await;
        if active == 0 {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for autovacuum worker(s) to finish (still active: {active})"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Read the next unassigned 64-bit transaction ID (`latestCompletedXid + 1`)
/// without allocating a transaction ID for this query.
async fn current_next_xid(observer: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT pg_snapshot_xmax(pg_current_snapshot())::text::bigint")
        .fetch_one(observer)
        .await
        .expect("read pg_snapshot_xmax(pg_current_snapshot())")
}

/// Clear the single-connection observer's local stats cache and read fresh
/// per-table tuple write counters plus autovacuum/autoanalyze operation counts.
async fn snapshot_db_write_stats(observer: &PgPool) -> DbWriteStatsSnapshot {
    sqlx::query("SELECT pg_stat_clear_snapshot()")
        .execute(observer)
        .await
        .expect("pg_stat_clear_snapshot");
    let rows: Vec<(String, String, i64, i64, i64)> = sqlx::query_as(
        "SELECT schemaname::text, \
                relname::text, \
                COALESCE(n_tup_ins, 0)::bigint, \
                COALESCE(n_tup_upd, 0)::bigint, \
                COALESCE(n_tup_del, 0)::bigint \
           FROM pg_stat_user_tables \
          ORDER BY schemaname, relname",
    )
    .fetch_all(observer)
    .await
    .expect("read pg_stat_user_tables");
    let mut tables = BTreeMap::new();
    for (schema, relname, ins, upd, del) in rows {
        tables.insert(
            format!("{schema}.{relname}"),
            TableWriteCounts { ins, upd, del },
        );
    }
    let autovac_ops: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(COALESCE(autovacuum_count, 0) + COALESCE(autoanalyze_count, 0)), 0)::bigint \
           FROM pg_stat_all_tables",
    )
    .fetch_one(observer)
    .await
    .expect("read autovacuum/autoanalyze counts");
    DbWriteStatsSnapshot {
        tables,
        autovac_ops,
    }
}

async fn insert_workspace(pool: &PgPool, tag: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1, $2, $2)")
        .bind(id)
        .bind(format!("{tag}-{}", id.simple()))
        .execute(pool)
        .await
        .expect("workspace");
    id
}

async fn insert_human(
    pool: &PgPool,
    workspace: Uuid,
    name: &str,
    email: &str,
    role: &str,
    scopes: &[String],
) -> (Uuid, String) {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(name)
    .bind(format!("h-{}", id.simple()))
    .execute(pool)
    .await
    .expect("human member");
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) VALUES($1, $2, $3, true)",
    )
    .bind(id)
    .bind(workspace)
    .bind(email)
    .execute(pool)
    .await
    .expect("human identity");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1, $2, $3::text::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(pool)
    .await
    .expect("workspace_membership");
    let jwt = momo_auth::sign_access(id, workspace, scopes, TEST_JWT_SECRET)
        .expect("sign")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1, 'session', $2, digest($3::text, 'sha256'), $4, 'vault-status-pg')",
    )
    .bind(workspace)
    .bind(id)
    .bind(&jwt)
    .bind(scopes)
    .execute(pool)
    .await
    .expect("session token");
    (id, jwt)
}

struct SeedPersonalKey<'a> {
    workspace: Uuid,
    owner: Uuid,
    issued_by: Uuid,
    format: &'a str,
    base_url: &'a str,
    secret: &'a str,
    label: Option<&'a str>,
    revoked: bool,
}

async fn insert_personal_key(pool: &PgPool, seed: SeedPersonalKey<'_>) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let sealed = seal_bearer(seed.secret, MASTER_KEY).expect("seal personal key");
    let fp = key_fingerprint(seed.secret, MASTER_KEY);
    sqlx::query(
        "INSERT INTO personal_provider_link \
         (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, \
          key_fingerprint, label, issued_by, revoked_at, revoked_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, \
                 CASE WHEN $10 THEN now() ELSE NULL END, \
                 CASE WHEN $10 THEN $9 ELSE NULL END)",
    )
    .bind(id)
    .bind(seed.workspace)
    .bind(seed.owner)
    .bind(seed.format)
    .bind(seed.base_url)
    .bind(sealed)
    .bind(&fp)
    .bind(seed.label)
    .bind(seed.issued_by)
    .bind(seed.revoked)
    .execute(pool)
    .await
    .expect("personal_provider_link");
    (id, fp)
}

async fn clear_global_provider_tables(su: &PgPool) {
    sqlx::query("DELETE FROM provider_link_chain")
        .execute(su)
        .await
        .expect("clear provider_link_chain");
    sqlx::query("DELETE FROM provider_link")
        .execute(su)
        .await
        .expect("clear provider_link");
}

async fn get_vault_status(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    token: &str,
) -> (u16, Value, String) {
    let resp = http
        .get(format!("{base}/v1/workspaces/{workspace}/vault/status"))
        .bearer_auth(token)
        .send()
        .await
        .expect("send vault status");
    let status = resp.status().as_u16();
    if status == 200 {
        let cache_control = resp
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok());
        assert_eq!(
            cache_control,
            Some("no-store"),
            "200 vault/status response must carry Cache-Control: no-store (#6517)"
        );
        let pragma = resp
            .headers()
            .get(reqwest::header::PRAGMA)
            .and_then(|v| v.to_str().ok());
        assert_eq!(
            pragma,
            Some("no-cache"),
            "200 vault/status response must carry Pragma: no-cache (#6517)"
        );
    }
    let raw = resp.text().await.expect("response body");
    let json: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
    (status, json, raw)
}

fn assert_state_and_provenance_invariants(json: &Value) {
    for section_name in ["installation", "workspace", "personal"] {
        let section = &json["sections"][section_name];
        match section["status"].as_str().expect("section status") {
            "no_permission" => {
                assert!(section["source"].is_null());
                assert!(section["checkedAtMs"].is_null());
                assert_eq!(section["rows"].as_array().expect("rows").len(), 0);
            }
            "ok" => {
                assert!(section["source"].as_str().is_some_and(|s| !s.is_empty()));
                assert!(section["checkedAtMs"].as_i64().is_some_and(|t| t > 0));
            }
            other => panic!("unexpected section status `{other}`"),
        }
        for row in section["rows"].as_array().expect("rows") {
            match row["status"].as_str().expect("row status") {
                "ok" | "empty" => {
                    assert!(
                        row["source"].as_str().is_some_and(|s| !s.is_empty()),
                        "ok/empty row must carry source: {row}"
                    );
                    assert!(
                        row["checkedAtMs"].as_i64().is_some_and(|t| t > 0),
                        "ok/empty row must carry checkedAtMs: {row}"
                    );
                    assert!(!row["value"].is_null(), "ok/empty row must carry value");
                }
                "no_data" => {
                    assert!(row["source"].is_null());
                    assert!(row["checkedAtMs"].is_null());
                    assert!(row["value"].is_null());
                }
                other => panic!("unexpected row status `{other}`"),
            }
        }
    }
}

/// Strip hyphenated (`8-4-4-4-12`) and compact 32-hex (`simple`) UUID tokens from
/// free-form text (logs or JSON strings like `legacy_personal:<uuid>`), leaving
/// surrounding text and longer hex digests (such as 64-char SHA-256 fingerprints) intact.
fn strip_uuid_like_tokens(text: &str) -> String {
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        let prev_is_hex = i > 0 && bytes[i - 1].is_ascii_hexdigit();
        if !prev_is_hex && is_hyphenated_uuid_at(bytes, i) {
            let end = i + 36;
            if end == len || !bytes[end].is_ascii_hexdigit() {
                out.push_str("<uuid>");
                i = end;
                continue;
            }
        }
        if !prev_is_hex && is_compact_uuid_at(bytes, i) {
            let end = i + 32;
            if end == len || !bytes[end].is_ascii_hexdigit() {
                out.push_str("<uuid>");
                i = end;
                continue;
            }
        }
        let ch = text[i..].chars().next().expect("valid utf-8 boundary");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_hyphenated_uuid_at(bytes: &[u8], start: usize) -> bool {
    if start + 36 > bytes.len() {
        return false;
    }
    let slice = &bytes[start..start + 36];
    for (idx, b) in slice.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if *b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn is_compact_uuid_at(bytes: &[u8], start: usize) -> bool {
    start + 32 <= bytes.len() && bytes[start..start + 32].iter().all(u8::is_ascii_hexdigit)
}

fn assert_no_key_tail_hints_in_text(text: &str, tails: &[&str], context: &str) {
    let scrubbed = strip_uuid_like_tokens(text);
    for tail in tails {
        assert!(
            !scrubbed.contains(tail),
            "key tail hint `{tail}` leaked in {context}"
        );
    }
}

/// 키 끝자리 힌트(끝 네 글자)가 응답 JSON의 문자열 값과 키 이름에 실리지 않는다(UUID 꼴을 지운 뒤 대조).
fn assert_no_key_tail_hints(value: &serde_json::Value) {
    match value {
        serde_json::Value::String(text) => {
            assert_no_key_tail_hints_in_text(text, &KEY_TAILS, "JSON string value");
        }
        serde_json::Value::Array(items) => items.iter().for_each(assert_no_key_tail_hints),
        serde_json::Value::Object(map) => {
            for (key, item) in map {
                assert_no_key_tail_hints_in_text(key, &KEY_TAILS, "JSON field name");
                assert_no_key_tail_hints(item);
            }
        }
        _ => {}
    }
}

fn assert_no_secrets_or_fingerprints(raw: &str, extra_secrets: &[String], fingerprints: &[String]) {
    for secret in [
        MASTER_KEY,
        PRIMARY_SECRET,
        BACKUP_SECRET,
        ENV_SECRET,
        // 비밀의 끝 여덟 글자. 날 문자열 전체에서 찾아도 우연히 맞을 일이 없는 길이다.
        "k9z2m7x4",
        "p3w6q8v1",
        "r5n9t2y7",
        ALICE_KEY_TAIL8,
        BOB_KEY_TAIL8,
        CAROL_KEY_TAIL8,
        DAVE_KEY_TAIL8,
    ] {
        assert!(!raw.contains(secret), "secret needle `{secret}` leaked");
    }
    for secret in extra_secrets {
        assert!(!secret.is_empty(), "extra secret needle must be non-empty");
        assert!(!raw.contains(secret), "secret needle `{secret}` leaked");
    }
    for fp in fingerprints {
        assert!(!raw.contains(fp), "fingerprint `{fp}` leaked");
    }
    // 끝 네 글자(가린 꼬리 힌트)는 JSON 문자열 값뿐 아니라 일반 서버 로그에도 UUID 꼴을 지운 뒤 대조한다(#6517, #6562).
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) {
        assert_no_key_tail_hints(&value);
    } else {
        assert_no_key_tail_hints_in_text(raw, &KEY_TAILS, "plain log/raw output");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0228 로3)"]
async fn three_roles_and_two_workspaces_enforce_strict_scope_and_tenant_boundaries() {
    let _lock = test_lock().await;
    ensure_schema_and_roles_pg_env();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(16).await;
    clear_global_provider_tables(&su).await;

    let ws1 = insert_workspace(&su, "vault-ws1").await;
    let ws2 = insert_workspace(&su, "vault-ws2").await;

    let combined_email = format!("ops-owner-{}@vault.test", Uuid::new_v4().simple());
    let (combined_owner, combined_jwt) =
        insert_human(&su, ws1, "운영자겸주인", &combined_email, "owner", &[]).await;
    let (pure_operator, pure_op_jwt) = insert_human(
        &su,
        ws1,
        "운영자단독",
        &format!("pure-op-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &["platform:read".to_string()],
    )
    .await;
    let (_ws1_admin, ws1_admin_jwt) = insert_human(
        &su,
        ws1,
        "공간관리자",
        &format!("ws1-admin-{}@vault.test", Uuid::new_v4().simple()),
        "admin",
        &[],
    )
    .await;
    let (alice, alice_jwt) = insert_human(
        &su,
        ws1,
        "앨리스",
        &format!("alice-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;
    let (bob, bob_jwt) = insert_human(
        &su,
        ws1,
        "밥",
        &format!("bob-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;
    let (_guest, guest_jwt) = insert_human(
        &su,
        ws1,
        "게스트",
        &format!("guest-{}@vault.test", Uuid::new_v4().simple()),
        "guest",
        &["platform:read".to_string()],
    )
    .await;
    let (suspended, suspended_jwt) = insert_human(
        &su,
        ws1,
        "정지멤버",
        &format!("suspended-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1 AND workspace_id = $2")
        .bind(suspended)
        .bind(ws1)
        .execute(&su)
        .await
        .expect("suspend member");

    let (ws2_owner, _ws2_owner_jwt) = insert_human(
        &su,
        ws2,
        "타공간주인",
        &format!("ws2-owner-{}@vault.test", Uuid::new_v4().simple()),
        "owner",
        &[],
    )
    .await;
    let (carol, _carol_jwt) = insert_human(
        &su,
        ws2,
        "캐롤",
        &format!("carol-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;

    // Seed installation primary + 1 enabled v1 backup + 1 disabled unknown-format backup.
    let sealed_primary = seal_bearer(PRIMARY_SECRET, MASTER_KEY).expect("seal primary");
    let sealed_backup = seal_bearer(BACKUP_SECRET, MASTER_KEY).expect("seal backup");
    sqlx::query(
        "INSERT INTO provider_link(id, base_url, bearer_ciphertext, mode, updated_by) \
         VALUES(true, 'https://api.openai.com/v1', $1, 'external-hermes', $2)",
    )
    .bind(&sealed_primary)
    .bind(combined_owner)
    .execute(&su)
    .await
    .expect("insert provider_link");
    sqlx::query(
        "INSERT INTO provider_link_chain(position, base_url, bearer_ciphertext, mode, enabled, updated_by) \
         VALUES (1, 'https://api.anthropic.com/v1', $1, 'external-hermes', true, $2), \
                (2, $3, $4, 'external-hermes', false, $2)",
    )
    .bind(&sealed_backup)
    .bind(combined_owner)
    .bind(format!("https://{DISABLED_BACKUP_ENDPOINT}/v1"))
    .bind(vec![0x02u8, 0xaa, 0xbb, 0xcc])
    .execute(&su)
    .await
    .expect("insert provider_link_chain");

    let alice_secret = unique_personal_secret("alice", ALICE_KEY_TAIL8);
    let bob_secret = unique_personal_secret("bob", BOB_KEY_TAIL8);
    let carol_secret = unique_personal_secret("carol", CAROL_KEY_TAIL8);
    let (_, fp_alice) = insert_personal_key(
        &su,
        SeedPersonalKey {
            workspace: ws1,
            owner: alice,
            issued_by: combined_owner,
            format: "openai",
            base_url: "https://api.openai.com/v1",
            secret: &alice_secret,
            label: Some(ALICE_ALIAS),
            revoked: false,
        },
    )
    .await;
    let (_, fp_bob) = insert_personal_key(
        &su,
        SeedPersonalKey {
            workspace: ws1,
            owner: bob,
            issued_by: combined_owner,
            format: "anthropic",
            base_url: "https://api.anthropic.com/v1",
            secret: &bob_secret,
            label: Some(BOB_ALIAS),
            revoked: true,
        },
    )
    .await;
    let ws2_base_url = format!("https://{WS2_ENDPOINT}/v1");
    let (_, fp_carol) = insert_personal_key(
        &su,
        SeedPersonalKey {
            workspace: ws2,
            owner: carol,
            issued_by: ws2_owner,
            format: "openai",
            base_url: &ws2_base_url,
            secret: &carol_secret,
            label: Some(CAROL_WS2_ALIAS),
            revoked: false,
        },
    )
    .await;
    let extra_secrets = vec![alice_secret, bob_secret, carol_secret];
    let fingerprints = vec![fp_alice, fp_bob, fp_carol];

    let probe = Arc::new(CountingProbe {
        calls: AtomicUsize::new(0),
    });
    let server = start_server(
        app,
        vec![combined_email.to_ascii_lowercase()],
        momo_settings::ProviderConfig {
            mode: momo_settings::ProviderMode::ExternalHermes,
            base_url: "https://env.example.test/v1".into(),
            bearer: ENV_SECRET.into(),
            allow_local_loopback: false,
        },
        probe.clone(),
    )
    .await;
    let base = server.base().to_string();
    let http = reqwest::Client::new();

    // 1. Pure operator (platform:read + Member): installation OK, workspace = 0 rows, personal = own only.
    let (st, op_json, op_raw) = get_vault_status(&http, &base, ws1, &pure_op_jwt).await;
    assert_eq!(st, 200, "{op_raw}");
    assert_state_and_provenance_invariants(&op_json);
    assert_eq!(op_json["viewer"]["memberId"], pure_operator.to_string());
    assert_eq!(op_json["viewer"]["isInstallationOperator"], true);
    assert_eq!(op_json["viewer"]["isWorkspaceAdmin"], false);
    assert_eq!(op_json["sections"]["installation"]["status"], "ok");
    assert_eq!(
        op_json["sections"]["installation"]["rows"][1]["value"]["totalSealed"],
        3
    );
    assert_eq!(
        op_json["sections"]["installation"]["rows"][1]["value"]["legacyV1"],
        2
    );
    assert_eq!(
        op_json["sections"]["installation"]["rows"][1]["value"]["unknownFormat"],
        1
    );
    assert_eq!(op_json["sections"]["workspace"]["status"], "no_permission");
    assert_eq!(
        op_json["sections"]["workspace"]["rows"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        op_json["sections"]["personal"]["rows"][0]["status"],
        "empty"
    );
    assert!(!op_raw.contains(ALICE_ALIAS));
    assert!(!op_raw.contains(BOB_ALIAS));
    assert!(!op_raw.contains(CAROL_WS2_ALIAS));
    assert!(!op_raw.contains(WS2_ENDPOINT));
    assert_no_secrets_or_fingerprints(&op_raw, &extra_secrets, &fingerprints);

    // 2. Workspace Admin ONLY: installation = 0 rows, workspace OK (no personal aliases, no disabled backups, no WS2).
    let (st, adm_json, adm_raw) = get_vault_status(&http, &base, ws1, &ws1_admin_jwt).await;
    assert_eq!(st, 200, "{adm_raw}");
    assert_state_and_provenance_invariants(&adm_json);
    assert_eq!(adm_json["viewer"]["isInstallationOperator"], false);
    assert_eq!(adm_json["viewer"]["isWorkspaceAdmin"], true);
    assert_eq!(
        adm_json["sections"]["installation"]["status"],
        "no_permission"
    );
    assert_eq!(
        adm_json["sections"]["installation"]["rows"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(adm_json["sections"]["workspace"]["status"], "ok");
    assert_eq!(
        adm_json["sections"]["workspace"]["rows"][0]["value"]["totalCount"], 2,
        "only primary + enabled backup are visible to workspace admin"
    );
    assert_eq!(
        adm_json["sections"]["workspace"]["rows"][1]["value"]["activeCount"],
        1
    );
    assert_eq!(
        adm_json["sections"]["workspace"]["rows"][1]["value"]["revokedCount"],
        1
    );
    for item in adm_json["sections"]["workspace"]["rows"][1]["value"]["items"]
        .as_array()
        .unwrap()
    {
        assert!(item.get("alias").is_none());
        assert!(item.get("label").is_none());
        assert!(item.get("billingAccount").is_none());
        assert!(item.get("appName").is_none());
    }
    assert!(!adm_raw.contains(DISABLED_BACKUP_ENDPOINT));
    assert!(!adm_raw.contains(ALICE_ALIAS));
    assert!(!adm_raw.contains(BOB_ALIAS));
    assert!(!adm_raw.contains(CAROL_WS2_ALIAS));
    assert!(!adm_raw.contains(WS2_ENDPOINT));
    assert_no_secrets_or_fingerprints(&adm_raw, &extra_secrets, &fingerprints);

    // 3. Combined operator + owner: gets BOTH installation AND workspace, still 0 personal aliases of others & 0 WS2.
    let (st, comb_json, comb_raw) = get_vault_status(&http, &base, ws1, &combined_jwt).await;
    assert_eq!(st, 200, "{comb_raw}");
    assert_state_and_provenance_invariants(&comb_json);
    assert_eq!(comb_json["sections"]["installation"]["status"], "ok");
    assert_eq!(comb_json["sections"]["workspace"]["status"], "ok");
    assert!(!comb_raw.contains(ALICE_ALIAS));
    assert!(!comb_raw.contains(BOB_ALIAS));
    assert!(!comb_raw.contains(CAROL_WS2_ALIAS));
    assert!(!comb_raw.contains(WS2_ENDPOINT));
    assert_no_secrets_or_fingerprints(&comb_raw, &extra_secrets, &fingerprints);

    // 4. Member Alice: installation = no_permission (0 rows), workspace = no_permission (0 rows),
    //    personal = Alice's active key ONLY (with Alice's alias and lastUsedAtMs == null).
    let (st, alice_json, alice_raw) = get_vault_status(&http, &base, ws1, &alice_jwt).await;
    assert_eq!(st, 200, "{alice_raw}");
    assert_state_and_provenance_invariants(&alice_json);
    assert_eq!(
        alice_json["sections"]["installation"]["status"],
        "no_permission"
    );
    assert_eq!(
        alice_json["sections"]["workspace"]["status"],
        "no_permission"
    );
    let alice_row = &alice_json["sections"]["personal"]["rows"][0];
    assert_eq!(alice_row["status"], "ok");
    assert_eq!(alice_row["value"]["activeCount"], 1);
    assert_eq!(alice_row["value"]["revokedCount"], 0);
    let alice_item = &alice_row["value"]["items"][0];
    assert_eq!(alice_item["alias"], ALICE_ALIAS);
    assert_eq!(alice_item["status"], "active");
    assert!(alice_item["lastUsedAtMs"].is_null());
    assert_ne!(alice_item["lastUsedAtMs"], alice_item["issuedAtMs"]);
    assert!(!alice_raw.contains(BOB_ALIAS));
    assert!(!alice_raw.contains(CAROL_WS2_ALIAS));
    assert!(!alice_raw.contains(WS2_ENDPOINT));
    assert_no_secrets_or_fingerprints(&alice_raw, &extra_secrets, &fingerprints);

    // 5. Member Bob: sees only Bob's revoked key with Bob's alias.
    let (st, bob_json, bob_raw) = get_vault_status(&http, &base, ws1, &bob_jwt).await;
    assert_eq!(st, 200, "{bob_raw}");
    assert_state_and_provenance_invariants(&bob_json);
    let bob_item = &bob_json["sections"]["personal"]["rows"][0]["value"]["items"][0];
    assert_eq!(bob_item["alias"], BOB_ALIAS);
    assert_eq!(bob_item["status"], "revoked");
    assert!(bob_item["lastUsedAtMs"].is_null());
    assert!(!bob_raw.contains(ALICE_ALIAS));
    assert_no_secrets_or_fingerprints(&bob_raw, &extra_secrets, &fingerprints);

    // 6. Guest (even with platform:read): NEVER gets installation or workspace rows.
    let (st, guest_json, guest_raw) = get_vault_status(&http, &base, ws1, &guest_jwt).await;
    assert_eq!(st, 200, "{guest_raw}");
    assert_state_and_provenance_invariants(&guest_json);
    assert_eq!(guest_json["viewer"]["isInstallationOperator"], false);
    assert_eq!(guest_json["viewer"]["isWorkspaceAdmin"], false);
    assert_eq!(
        guest_json["sections"]["installation"]["status"],
        "no_permission"
    );
    assert_eq!(
        guest_json["sections"]["workspace"]["status"],
        "no_permission"
    );

    // 7. Cross-workspace request: WS1 operator/admin/member calling WS2 -> 403, 0 WS2 leakage.
    for token in [&pure_op_jwt, &ws1_admin_jwt, &alice_jwt] {
        let (st, _, raw) = get_vault_status(&http, &base, ws2, token).await;
        assert_eq!(st, 403, "cross-workspace read must be 403: {raw}");
        assert!(!raw.contains(CAROL_WS2_ALIAS));
        assert!(!raw.contains(WS2_ENDPOINT));
    }

    // 8. Suspended member -> 403; unauthenticated -> 401.
    let (st, _, _) = get_vault_status(&http, &base, ws1, &suspended_jwt).await;
    assert_eq!(st, 403, "suspended member must be refused");
    let unauth = http
        .get(format!("{base}/v1/workspaces/{ws1}/vault/status"))
        .send()
        .await
        .expect("unauth");
    assert_eq!(unauth.status().as_u16(), 401);

    assert_eq!(probe.calls.load(Ordering::SeqCst), 0);
    drop(http);
    server.shutdown().await;
    clear_global_provider_tables(&su).await;
    su.close().await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0228 로3)"]
async fn no_data_no_permission_and_real_zero_are_distinct_on_empty_installation_and_workspace() {
    let _lock = test_lock().await;
    ensure_schema_and_roles_pg_env();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(16).await;
    clear_global_provider_tables(&su).await;

    let ws = insert_workspace(&su, "vault-empty").await;
    let owner_email = format!("empty-owner-{}@vault.test", Uuid::new_v4().simple());
    let (_owner, owner_jwt) = insert_human(&su, ws, "오너", &owner_email, "owner", &[]).await;
    let (_member, member_jwt) = insert_human(
        &su,
        ws,
        "멤버",
        &format!("empty-member-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;

    let probe = Arc::new(CountingProbe {
        calls: AtomicUsize::new(0),
    });
    // Default ProviderConfig carries placeholder bearer -> key_configured() == false -> real 0 keys.
    let server = start_server(
        app,
        vec![owner_email.to_ascii_lowercase()],
        momo_settings::ProviderConfig::default(),
        probe,
    )
    .await;
    let base = server.base().to_string();
    let http = reqwest::Client::new();

    let (st, owner_json, owner_raw) = get_vault_status(&http, &base, ws, &owner_jwt).await;
    assert_eq!(st, 200, "{owner_raw}");
    assert_state_and_provenance_invariants(&owner_json);
    assert_eq!(
        owner_json["sections"]["installation"]["rows"][0]["status"],
        "empty"
    );
    assert_eq!(
        owner_json["sections"]["installation"]["rows"][1]["status"],
        "empty"
    );
    assert_eq!(
        owner_json["sections"]["installation"]["rows"][2]["status"],
        "no_data"
    );
    assert_eq!(
        owner_json["sections"]["workspace"]["rows"][0]["status"],
        "empty"
    );
    assert_eq!(
        owner_json["sections"]["workspace"]["rows"][1]["status"],
        "empty"
    );
    assert_eq!(
        owner_json["sections"]["workspace"]["rows"][2]["status"],
        "no_data"
    );
    assert_eq!(
        owner_json["sections"]["personal"]["rows"][0]["status"],
        "empty"
    );
    assert_eq!(
        owner_json["sections"]["personal"]["rows"][1]["status"],
        "no_data"
    );

    let (st, member_json, member_raw) = get_vault_status(&http, &base, ws, &member_jwt).await;
    assert_eq!(st, 200, "{member_raw}");
    assert_state_and_provenance_invariants(&member_json);
    assert_eq!(
        member_json["sections"]["installation"]["status"],
        "no_permission"
    );
    assert_eq!(
        member_json["sections"]["workspace"]["status"],
        "no_permission"
    );
    assert_eq!(
        member_json["sections"]["personal"]["rows"][0]["status"],
        "empty"
    );
    assert_eq!(
        member_json["sections"]["personal"]["rows"][1]["status"],
        "no_data"
    );
    drop(http);
    server.shutdown().await;
    su.close().await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0228 로3)"]
async fn hundred_http_reads_perform_zero_decryptions_zero_http_zero_db_writes_and_zero_secret_leaks(
) {
    let _lock = test_lock().await;
    ensure_schema_and_roles_pg_env();

    // Isolate all setup writes on a dedicated tagged pool and close it before
    // taking the baseline so setup tuple counts are flushed synchronously via
    // `pgstat_shutdown_hook` and can never bleed into the read window.
    let setup_app_name = format!("vault_setup_{}", Uuid::new_v4().simple());
    let setup_su = named_superuser_pool(2, &setup_app_name).await;
    clear_global_provider_tables(&setup_su).await;

    let ws = insert_workspace(&setup_su, "vault-100").await;
    let owner_email = format!("ops100-{}@vault.test", Uuid::new_v4().simple());
    let (owner, owner_jwt) =
        insert_human(&setup_su, ws, "운영자", &owner_email, "owner", &[]).await;
    let (_admin, admin_jwt) = insert_human(
        &setup_su,
        ws,
        "관리자",
        &format!("adm100-{}@vault.test", Uuid::new_v4().simple()),
        "admin",
        &[],
    )
    .await;
    let (member, member_jwt) = insert_human(
        &setup_su,
        ws,
        "멤버",
        &format!("mem100-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;

    let sealed_primary = seal_bearer(PRIMARY_SECRET, MASTER_KEY).expect("seal primary");
    sqlx::query(
        "INSERT INTO provider_link(id, base_url, bearer_ciphertext, mode, updated_by) \
         VALUES(true, 'https://api.openai.com/v1', $1, 'external-hermes', $2)",
    )
    .bind(&sealed_primary)
    .bind(owner)
    .execute(&setup_su)
    .await
    .expect("provider_link");
    let dave_secret = unique_personal_secret("dave", DAVE_KEY_TAIL8);
    let (_, fp) = insert_personal_key(
        &setup_su,
        SeedPersonalKey {
            workspace: ws,
            owner: member,
            issued_by: owner,
            format: "openai",
            base_url: "https://api.openai.com/v1",
            secret: &dave_secret,
            label: Some(ALICE_ALIAS),
            revoked: false,
        },
    )
    .await;
    let extra_secrets = vec![dave_secret];
    setup_su.close().await;

    // Dedicated single-connection read-only observer pool for snapshots and
    // backend exit polling. Wait for BOTH `setup_su` and any prior test's closing
    // client backends to leave `pg_stat_activity` so no delayed stat flush from
    // another connection can land inside the read window (#6562).
    let observer_app_name = format!("vault_obs_{}", Uuid::new_v4().simple());
    let observer = named_superuser_pool(1, &observer_app_name).await;
    wait_backends_gone(&observer, &setup_app_name, Duration::from_secs(5)).await;
    wait_other_client_backends_gone(&observer, Duration::from_secs(5)).await;

    let probe = Arc::new(CountingProbe {
        calls: AtomicUsize::new(0),
    });
    let log_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let subscriber = tracing_subscriber::fmt()
        .with_writer(BufferWriter(log_buf.clone()))
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .finish();
    let _log_guard = tracing::subscriber::set_default(subscriber);

    // Measure zero DB writes via two independent, flush-independent checks plus
    // exact row-count checks (`audit_log`, `outbox`):
    //   1. `pg_snapshot_xmax(pg_current_snapshot())` delta across the 100 reads
    //      (catches any write transaction across any connection immediately,
    //      including rolled-back writes or row locks).
    //   2. Per-table `pg_stat_user_tables` diff AFTER shutting down the server
    //      and waiting for every `momo_app` backend to exit `pg_stat_activity`
    //      (forces synchronous `pgstat_report_stat(true)` on every server
    //      connection so no write can hide behind delayed stat flushing, and
    //      identifies the exact schema.table + ins/upd/del counts on failure).
    //
    // Autovacuum/autoanalyze never increments `pg_stat_user_tables` write
    // counters, but can allocate an XID when updating system catalogs. If and
    // only if user-table diffs are 0 AND an autovacuum/autoanalyze worker ran
    // during the window, wait for it to finish and re-run the measurement
    // window (bounded to 3 attempts).
    //
    // Remaining measurement gaps documented honestly (#6562 AC4, see also
    // `docs/runbooks/development-validation.md` and `docs/security/README.ko.md`):
    //   * One-shot XID-only writes: if an operation allocates an XID without
    //     modifying any user table tuple (e.g. a one-time row lock or empty
    //     write tx) ONLY on attempt 0 AND autovacuum happens to overlap attempt 0,
    //     the retry window could observe `xid_delta == 0` and miss that one-shot
    //     event.
    //   * Sequence advances (`nextval` / `setval`): PostgreSQL sequence advances
    //     are non-transactional — they neither allocate an XID nor increment
    //     `pg_stat_user_tables` tuple write counters. Inside `vault_status::get`
    //     both transactions run `SET TRANSACTION ... READ ONLY`, so PostgreSQL
    //     refuses `nextval`/`setval` with SQLSTATE `25006`; however, a sequence
    //     advance placed in a non-`READ ONLY` middleware transaction ahead of the
    //     handler would not be caught by this check alone.
    const MAX_XID_ATTEMPTS: usize = 3;
    let tokens = [&owner_jwt, &admin_jwt, &member_jwt];
    let mut measured_clean_xid = false;

    for attempt in 0..MAX_XID_ATTEMPTS {
        wait_autovacuum_idle(&observer, Duration::from_secs(5)).await;

        let app_name = format!("vault_app_{attempt}_{}", Uuid::new_v4().simple());
        let app = named_momo_app_pool(16, &app_name).await;
        let server = start_server(
            app,
            vec![owner_email.to_ascii_lowercase()],
            momo_settings::ProviderConfig {
                mode: momo_settings::ProviderMode::ExternalHermes,
                base_url: "https://env.example.test/v1".into(),
                bearer: ENV_SECRET.into(),
                allow_local_loopback: false,
            },
            probe.clone(),
        )
        .await;
        let base = server.base().to_string();
        let http = reqwest::Client::new();

        let stats_before = snapshot_db_write_stats(&observer).await;
        let xid_before = current_next_xid(&observer).await;
        let audit_before: i64 = sqlx::query_scalar("SELECT count(*)::bigint FROM audit_log")
            .fetch_one(&observer)
            .await
            .expect("audit_log before");
        let outbox_before: i64 = sqlx::query_scalar("SELECT count(*)::bigint FROM outbox")
            .fetch_one(&observer)
            .await
            .expect("outbox before");
        let opens_before = open_bearer_call_count();
        let probe_before = probe.calls.load(Ordering::SeqCst);

        for i in 0..100usize {
            let token = tokens[i % tokens.len()];
            let (st, json, raw) = get_vault_status(&http, &base, ws, token).await;
            assert_eq!(st, 200, "iteration {i}: {raw}");
            assert_state_and_provenance_invariants(&json);
            assert_no_secrets_or_fingerprints(&raw, &extra_secrets, std::slice::from_ref(&fp));
        }

        let opens_after = open_bearer_call_count();
        let probe_after = probe.calls.load(Ordering::SeqCst);
        let xid_after = current_next_xid(&observer).await;
        let autovac_active_now = active_autovacuum_workers(&observer).await;

        // Drop HTTP keep-alive sockets, stop the server, close `momo_app` pool,
        // and wait until every server backend has exited and flushed its stats.
        drop(http);
        server.shutdown().await;
        wait_backends_gone(&observer, &app_name, Duration::from_secs(5)).await;
        if autovac_active_now > 0 {
            wait_autovacuum_idle(&observer, Duration::from_secs(5)).await;
        }

        let stats_after = snapshot_db_write_stats(&observer).await;
        let audit_after: i64 = sqlx::query_scalar("SELECT count(*)::bigint FROM audit_log")
            .fetch_one(&observer)
            .await
            .expect("audit_log after");
        let outbox_after: i64 = sqlx::query_scalar("SELECT count(*)::bigint FROM outbox")
            .fetch_one(&observer)
            .await
            .expect("outbox after");

        let xid_delta = xid_after - xid_before;
        let table_diffs = diff_table_writes(&stats_before.tables, &stats_after.tables);
        let total_tuple_writes: i64 = table_diffs.iter().map(TableWriteDelta::total).sum();
        let formatted_diffs = format_table_write_diffs(&table_diffs);
        let autovac_delta = stats_after.autovac_ops - stats_before.autovac_ops;

        assert_eq!(
            opens_after - opens_before,
            0,
            "100 vault reads must perform 0 envelope decryptions"
        );
        assert_eq!(
            probe_after - probe_before,
            0,
            "100 vault reads must perform 0 outbound provider HTTP calls"
        );
        assert!(
            table_diffs.is_empty(),
            "100 vault reads must perform 0 database tuple writes \
             (total={total_tuple_writes:+}, xid_delta={xid_delta:+}); per-table diffs:\n\
             {formatted_diffs}"
        );
        assert_eq!(audit_after - audit_before, 0, "0 audit rows written");
        assert_eq!(outbox_after - outbox_before, 0, "0 outbox rows written");

        if xid_delta == 0 {
            measured_clean_xid = true;
            break;
        }

        let autovac_interfered = autovac_delta > 0 || autovac_active_now > 0;
        if autovac_interfered && attempt + 1 < MAX_XID_ATTEMPTS {
            wait_autovacuum_idle(&observer, Duration::from_secs(5)).await;
            continue;
        }

        panic!(
            "100 vault reads must allocate 0 write transaction IDs \
             (xid_delta={xid_delta:+}, autovac_delta={autovac_delta:+}, \
             autovac_active={autovac_active_now}, attempt={}/{MAX_XID_ATTEMPTS}); \
             per-table diffs:\n{formatted_diffs}",
            attempt + 1
        );
    }
    assert!(
        measured_clean_xid,
        "100 vault reads must complete with xid_delta == 0"
    );

    let logs = String::from_utf8_lossy(&log_buf.lock().expect("log lock")).to_string();
    assert_no_secrets_or_fingerprints(&logs, &extra_secrets, std::slice::from_ref(&fp));

    // Self-control: proving that appending a masked 4-char tail line to `logs`
    // immediately turns this log check red.
    let poisoned_logs = format!("{logs}\n2026-12-07T00:00:00Z INFO vault_status tail=****r6w5\n");
    assert!(
        std::panic::catch_unwind(|| {
            assert_no_secrets_or_fingerprints(
                &poisoned_logs,
                &extra_secrets,
                std::slice::from_ref(&fp),
            );
        })
        .is_err(),
        "poisoned log containing masked 4-char tail `r6w5` must fail the check"
    );

    clear_global_provider_tables(&observer).await;
    observer.close().await;
}

async fn sqlstate_on_query(pool: &PgPool, sql: &str) -> Option<String> {
    match sqlx::query(sql).fetch_all(pool).await {
        Ok(_) => None,
        Err(sqlx::Error::Database(db)) => db.code().map(|c| c.into_owned()),
        Err(other) => panic!("unexpected non-database error for `{sql}`: {other}"),
    }
}

async fn probe_as_vault_ref_definer(su: &PgPool, sql: &str) -> Result<i64, String> {
    let mut tx = su.begin().await.expect("begin definer probe");
    sqlx::query("SET LOCAL ROLE momo_vault_ref_definer")
        .execute(&mut *tx)
        .await
        .expect("set local role momo_vault_ref_definer");
    let outcome = match sqlx::query(sql).fetch_all(&mut *tx).await {
        Ok(rows) => Ok(rows.len() as i64),
        Err(sqlx::Error::Database(db)) => {
            Err(db.code().map(|c| c.into_owned()).unwrap_or_default())
        }
        Err(other) => panic!("unexpected error probing as definer `{sql}`: {other}"),
    };
    let _ = tx.rollback().await;
    outcome
}

/// #6517 Acceptance #1: catalog, privilege, column/row boundary, and runtime
/// negative/positive controls for `momo_vault_private.workspace_visible_server_team_keys()`.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0228 로3 · #6517)"]
async fn workspace_server_team_keys_definer_catalog_and_column_boundaries() {
    let _lock = test_lock().await;
    ensure_schema_and_roles_pg_env();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(8).await;
    clear_global_provider_tables(&su).await;

    // 1. Catalog posture: SECURITY DEFINER, owned by NOLOGIN NOSUPERUSER NOBYPASSRLS
    //    `momo_vault_ref_definer`, search_path ends with pg_temp, 0 runtime role members.
    let fn_row = sqlx::query(
        "SELECT p.prosecdef, \
                pg_get_userbyid(p.proowner)::text AS owner_name, \
                COALESCE(p.proconfig, ARRAY[]::text[]) AS proconfig \
           FROM pg_proc p \
          WHERE p.oid = to_regprocedure('momo_vault_private.workspace_visible_server_team_keys()')",
    )
    .fetch_one(&su)
    .await
    .expect("workspace_visible_server_team_keys must exist in pg_proc");
    assert!(
        fn_row.get::<bool, _>("prosecdef"),
        "must be SECURITY DEFINER"
    );
    assert_eq!(
        fn_row.get::<String, _>("owner_name"),
        "momo_vault_ref_definer"
    );
    let proconfig: Vec<String> = fn_row.get("proconfig");
    assert!(
        proconfig
            .iter()
            .any(|c| c == "search_path=pg_catalog, pg_temp"),
        "search_path must pin pg_catalog, pg_temp: {proconfig:?}"
    );

    let role_row = sqlx::query(
        "SELECT rolsuper, rolbypassrls, rolcanlogin \
           FROM pg_roles WHERE rolname = 'momo_vault_ref_definer'",
    )
    .fetch_one(&su)
    .await
    .expect("momo_vault_ref_definer must exist");
    assert!(
        !role_row.get::<bool, _>("rolsuper"),
        "must not be superuser"
    );
    assert!(
        !role_row.get::<bool, _>("rolbypassrls"),
        "must not have BYPASSRLS"
    );
    assert!(!role_row.get::<bool, _>("rolcanlogin"), "must be NOLOGIN");

    let members: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_auth_members m \
           JOIN pg_roles g ON g.oid = m.roleid \
          WHERE g.rolname = 'momo_vault_ref_definer'",
    )
    .fetch_one(&su)
    .await
    .expect("definer membership count");
    assert_eq!(
        members, 0,
        "no runtime role may be a member of momo_vault_ref_definer"
    );

    // 2. Output columns are strictly the 5 reference columns — no ciphertext/mode/updated_by.
    let out_cols: Vec<String> = sqlx::query_scalar(
        "SELECT a.attname::text \
           FROM pg_proc p, unnest(p.proargnames) WITH ORDINALITY AS a(attname, n) \
          WHERE p.oid = to_regprocedure('momo_vault_private.workspace_visible_server_team_keys()') \
            AND p.proargmodes[a.n] = 't' \
          ORDER BY a.n",
    )
    .fetch_all(&su)
    .await
    .expect("output column names");
    assert_eq!(
        out_cols,
        vec![
            "entry_kind",
            "backup_id",
            "hop_position",
            "base_url",
            "updated_at_ms"
        ]
    );

    // 3. PUBLIC and BYPASSRLS runtime roles hold 0 EXECUTE / schema USAGE; only momo_app may call.
    let public_exec: bool = sqlx::query_scalar(
        "SELECT has_function_privilege('public', 'momo_vault_private.workspace_visible_server_team_keys()', 'EXECUTE')",
    )
    .fetch_one(&su)
    .await
    .expect("public execute check");
    assert!(!public_exec, "PUBLIC must not hold EXECUTE");
    let public_schema: bool =
        sqlx::query_scalar("SELECT has_schema_privilege('public', 'momo_vault_private', 'USAGE')")
            .fetch_one(&su)
            .await
            .expect("public schema check");
    assert!(!public_schema, "PUBLIC must not hold schema USAGE");

    let call_sql = "SELECT * FROM momo_vault_private.workspace_visible_server_team_keys()";
    for (name, pool) in [
        ("momo_relay", momo_relay_pool_with_max(1).await),
        ("momo_worker", momo_worker_pool_with_max(1).await),
        ("momo_notifier", momo_notifier_pool_with_max(1).await),
    ] {
        assert_eq!(
            sqlstate_on_query(&pool, call_sql).await.as_deref(),
            Some("42501"),
            "{name} must be denied EXECUTE on workspace_visible_server_team_keys"
        );
    }

    // 4. Column- and row-level boundary directly on `momo_vault_ref_definer`.
    let ws = insert_workspace(&su, "vault-definer-ws").await;
    let (owner, _) = insert_human(
        &su,
        ws,
        "오너",
        &format!("def-owner-{}@vault.test", Uuid::new_v4().simple()),
        "owner",
        &[],
    )
    .await;
    let (admin, _) = insert_human(
        &su,
        ws,
        "관리자",
        &format!("def-admin-{}@vault.test", Uuid::new_v4().simple()),
        "admin",
        &[],
    )
    .await;
    let (member, _) = insert_human(
        &su,
        ws,
        "일반멤버",
        &format!("def-member-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;
    let (guest, _) = insert_human(
        &su,
        ws,
        "게스트",
        &format!("def-guest-{}@vault.test", Uuid::new_v4().simple()),
        "guest",
        &[],
    )
    .await;
    let (suspended_admin, _) = insert_human(
        &su,
        ws,
        "정지관리자",
        &format!("def-susp-{}@vault.test", Uuid::new_v4().simple()),
        "admin",
        &[],
    )
    .await;
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1 AND workspace_id = $2")
        .bind(suspended_admin)
        .bind(ws)
        .execute(&su)
        .await
        .expect("suspend admin");

    // Seed URLs containing userinfo, port, query, and fragment (#6562 AC2) so we can
    // prove `momo_vault_private.workspace_visible_server_team_keys()` strips them inside
    // PostgreSQL itself before returning `base_url`.
    let sealed_primary = seal_bearer(PRIMARY_SECRET, MASTER_KEY).expect("seal primary");
    let sealed_backup = seal_bearer(BACKUP_SECRET, MASTER_KEY).expect("seal backup");
    sqlx::query(
        "INSERT INTO provider_link(id, base_url, bearer_ciphertext, mode, updated_by) \
         VALUES(true, 'https://user:db-primary-secret@api.openai.com:8443/v1?api_key=db-primary-query#db-primary-frag', $1, 'external-hermes', $2)",
    )
    .bind(&sealed_primary)
    .bind(owner)
    .execute(&su)
    .await
    .expect("seed provider_link");
    sqlx::query(
        "INSERT INTO provider_link_chain(position, base_url, bearer_ciphertext, mode, enabled, updated_by) \
         VALUES (1, 'https://backup-user:db-backup-secret@api.anthropic.com/v1?token=db-backup-query#db-backup-frag', $1, 'external-hermes', true, $2), \
                (2, $3, $4, 'external-hermes', false, $2), \
                (3, 'https://ipv6-user:db-ipv6-secret@[::1]:8443/v1?k=db-ipv6-query#db-ipv6-frag', $1, 'external-hermes', true, $2), \
                (4, 'https://api.example.com/v1 db-space-secret', $1, 'external-hermes', true, $2), \
                (5, 'https://db-pct-secret%3Aevil.example.com/v1', $1, 'external-hermes', true, $2), \
                (6, 'https://[db-not-ipv6-secret]/v1', $1, 'external-hermes', true, $2)",
    )
    .bind(&sealed_backup)
    .bind(owner)
    .bind(format!("https://{DISABLED_BACKUP_ENDPOINT}/v1"))
    .bind(vec![0x02u8, 0xaa, 0xbb, 0xcc])
    .execute(&su)
    .await
    .expect("seed provider_link_chain");

    for forbidden_select in [
        "SELECT bearer_ciphertext FROM public.provider_link",
        "SELECT sealed_envelope FROM public.provider_link",
        "SELECT mode FROM public.provider_link",
        "SELECT updated_by FROM public.provider_link",
        "SELECT bearer_ciphertext FROM public.provider_link_chain",
        "SELECT sealed_envelope FROM public.provider_link_chain",
        "SELECT mode FROM public.provider_link_chain",
        "SELECT updated_by FROM public.provider_link_chain",
    ] {
        assert_eq!(
            probe_as_vault_ref_definer(&su, forbidden_select).await,
            Err("42501".to_string()),
            "momo_vault_ref_definer must not read `{forbidden_select}`"
        );
    }
    assert_eq!(
        probe_as_vault_ref_definer(
            &su,
            "SELECT id, position, base_url FROM public.provider_link_chain"
        )
        .await,
        Ok(5),
        "momo_vault_ref_definer RLS policy must expose only enabled=true backup rows"
    );

    // 5. Runtime negative controls as `momo_app` without `app.provider_link_admin`:
    //    missing context, regular member, guest, suspended admin -> all 42501.
    for (label, ctx_ws, ctx_actor) in [
        ("missing_context", None, None),
        ("regular_member", Some(ws), Some(member)),
        ("guest", Some(ws), Some(guest)),
        ("suspended_admin", Some(ws), Some(suspended_admin)),
    ] {
        let mut tx = app.begin().await.expect("begin neg tx");
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *tx)
            .await
            .expect("readonly");
        if let Some(w) = ctx_ws {
            sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
                .bind(w.to_string())
                .execute(&mut *tx)
                .await
                .expect("set ws");
        }
        if let Some(a) = ctx_actor {
            sqlx::query("SELECT set_config('app.requester_member_id', $1, true)")
                .bind(a.to_string())
                .execute(&mut *tx)
                .await
                .expect("set actor");
        }
        let err = read_workspace_visible_server_team_keys_in_tx(&mut tx)
            .await
            .expect_err(&format!("{label} must be refused"));
        match err {
            momo_db::DbError::Sqlx(sqlx::Error::Database(db)) => {
                assert_eq!(
                    db.code().as_deref(),
                    Some("42501"),
                    "{label}: expected SQLSTATE 42501"
                );
            }
            other => panic!("{label}: expected SQLSTATE 42501 database error, got {other}"),
        }
        let _ = tx.rollback().await;
    }

    // 6. Positive control as `momo_app` active workspace admin WITHOUT `app.provider_link_admin`:
    //    direct SELECT on `provider_link` sees 0 rows, while the narrowed function returns primary + 1 enabled backup.
    {
        let mut tx = app.begin().await.expect("begin pos tx");
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *tx)
            .await
            .expect("readonly");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true), set_config('app.requester_member_id', $2, true)")
            .bind(ws.to_string())
            .bind(admin.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind tenant + requester");

        let guc: Option<String> = sqlx::query_scalar(
            "SELECT NULLIF(current_setting('app.provider_link_admin', true), '')",
        )
        .fetch_one(&mut *tx)
        .await
        .expect("check provider_link_admin guc");
        assert!(
            guc.is_none(),
            "workspace-admin transaction must NOT enable app.provider_link_admin"
        );
        let direct_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM public.provider_link")
            .fetch_one(&mut *tx)
            .await
            .expect("direct provider_link count");
        assert_eq!(
            direct_rows, 0,
            "without app.provider_link_admin, direct SELECT on provider_link returns 0 rows"
        );

        // #6562 AC2: verify raw SQL output of `momo_vault_private.workspace_visible_server_team_keys()`
        // directly (BEFORE Rust's `redacted_endpoint_label` runs) so userinfo, query, and
        // fragment are guaranteed stripped inside PostgreSQL itself.
        let raw_db_rows: Vec<(String, i32, String)> = sqlx::query_as(
            "SELECT entry_kind, hop_position, base_url \
               FROM momo_vault_private.workspace_visible_server_team_keys()",
        )
        .fetch_all(&mut *tx)
        .await
        .expect("direct SQL read from workspace_visible_server_team_keys");
        assert_eq!(
            raw_db_rows,
            vec![
                (
                    "primary".to_string(),
                    0,
                    "https://api.openai.com:8443/v1".to_string(),
                ),
                (
                    "backup".to_string(),
                    1,
                    "https://api.anthropic.com/v1".to_string(),
                ),
                (
                    "backup".to_string(),
                    3,
                    "https://[::1]:8443/v1".to_string(),
                ),
                // Malformed addresses close to 'invalid url' inside PostgreSQL (#6562 review r1):
                // inner whitespace + token, '%' in a plain host, non-IPv6 text in brackets.
                ("backup".to_string(), 4, "invalid url".to_string()),
                ("backup".to_string(), 5, "invalid url".to_string()),
                ("backup".to_string(), 6, "invalid url".to_string()),
            ],
            "DB function must return scheme://host[:port][path] only (userinfo/query/fragment stripped in DB)"
        );
        for (_, _, db_url) in &raw_db_rows {
            for forbidden in [
                "@",
                "?",
                "#",
                "db-primary-secret",
                "db-primary-query",
                "db-primary-frag",
                "db-backup-secret",
                "db-backup-query",
                "db-backup-frag",
                "db-ipv6-secret",
                "db-ipv6-query",
                "db-ipv6-frag",
                "db-space-secret",
                "db-pct-secret",
                "db-not-ipv6-secret",
            ] {
                assert!(
                    !db_url.contains(forbidden),
                    "DB function output `{db_url}` must not contain `{forbidden}`"
                );
            }
        }

        let keys = read_workspace_visible_server_team_keys_in_tx(&mut tx)
            .await
            .expect("active workspace admin reads visible server team keys");
        assert_eq!(
            keys.primary().map(|p| p.endpoint_label.as_str()),
            Some("https://api.openai.com:8443/v1")
        );
        assert_eq!(keys.enabled_backups().len(), 5);
        assert_eq!(
            keys.enabled_backups()[0].endpoint_label,
            "https://api.anthropic.com/v1"
        );
        assert_eq!(
            keys.enabled_backups()[1].endpoint_label,
            "https://[::1]:8443/v1"
        );
        for malformed in &keys.enabled_backups()[2..] {
            assert!(
                !malformed.endpoint_label.contains("secret"),
                "malformed backup address must not echo its content: {}",
                malformed.endpoint_label
            );
        }
        tx.commit().await.expect("commit pos tx");
    }

    // 7. Bootstrap re-seals a careless PUBLIC GRANT.
    sqlx::query(
        "GRANT EXECUTE ON FUNCTION momo_vault_private.workspace_visible_server_team_keys() TO PUBLIC",
    )
    .execute(&su)
    .await
    .expect("temporarily grant PUBLIC");
    apply_bootstrap_roles();
    let public_exec_after: bool = sqlx::query_scalar(
        "SELECT has_function_privilege('public', 'momo_vault_private.workspace_visible_server_team_keys()', 'EXECUTE')",
    )
    .fetch_one(&su)
    .await
    .expect("public execute after bootstrap");
    assert!(
        !public_exec_after,
        "bootstrap_roles.sql must revoke PUBLIC EXECUTE"
    );

    clear_global_provider_tables(&su).await;
    su.close().await;
    app.close().await;
}

/// Offline control (#6517 Acceptance #2): proves that `assert_no_secrets_or_fingerprints`
/// strips hyphenated and 32-hex UUID tokens AND rejects plain tracing logs containing a
/// masked 4-char key tail.
///
/// Breaks red if `assert_no_secrets_or_fingerprints` stops scanning non-JSON text for
/// `KEY_TAILS`, or if `strip_uuid_like_tokens` fails to strip UUID shapes.
#[test]
fn log_tail_guard_strips_uuids_and_catches_masked_four_char_tails_in_plain_logs() {
    // 1. UUID tokens containing hex 4-char sequences are stripped cleanly without false positives.
    let clean_log = concat!(
        "2026-12-07T05:30:00.123456Z INFO vault_status ",
        "ws=550e8400-e29b-41d4-a716-446655442222 ",
        "member=11112222333344445555666677778888 status=200\n"
    );
    let scrubbed = strip_uuid_like_tokens(clean_log);
    assert!(
        scrubbed.contains("ws=<uuid>"),
        "hyphenated UUID stripped: {scrubbed}"
    );
    assert!(
        scrubbed.contains("member=<uuid>"),
        "compact 32-hex UUID stripped: {scrubbed}"
    );
    assert_no_key_tail_hints_in_text(clean_log, &["2222", "8888"], "clean log with UUIDs");
    assert_no_secrets_or_fingerprints(clean_log, &[], &[]);

    // 2. A 64-char SHA-256 fingerprint is NOT stripped as a 32-hex UUID.
    let fp = "a".repeat(64);
    assert_eq!(strip_uuid_like_tokens(&fp), fp);

    // 3. Capturing a real tracing log line with a masked 4-char key tail MUST panic (RED).
    let log_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let subscriber = tracing_subscriber::fmt()
        .with_writer(BufferWriter(log_buf.clone()))
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .finish();
    tracing::subscriber::with_default(subscriber, || {
        tracing::info!(
            ws = "550e8400-e29b-41d4-a716-446655442222",
            masked = "sk-****r6w5",
            "simulated masked tail leak"
        );
    });
    let captured = String::from_utf8_lossy(&log_buf.lock().expect("log lock")).to_string();
    assert!(
        std::panic::catch_unwind(|| assert_no_secrets_or_fingerprints(&captured, &[], &[]))
            .is_err(),
        "plain tracing log containing masked 4-char tail `r6w5` must fail loudly"
    );

    // 4. Prefixed UUIDs in JSON keyRef strings (`legacy_personal:<uuid>`,
    //    `server_config:backup:<uuid>`, `installation:backup:<uuid>`) strip the UUID
    //    so coincidental 4-hex matches inside the UUID never flake, while a 4-char tail
    //    outside the UUID still fails loudly (#6562).
    for prefixed_ref in [
        "legacy_personal:550e8400-e29b-41d4-a716-446655442222",
        "server_config:backup:deadbeef-1111-2222-3333-444455556666",
        "installation:backup:abcdef01-2345-6789-abcd-ef0123454444",
    ] {
        let stripped = strip_uuid_like_tokens(prefixed_ref);
        assert!(
            stripped.ends_with(":<uuid>"),
            "prefixed UUID `{prefixed_ref}` must strip to `<prefix>:<uuid>`, got `{stripped}`"
        );
        assert_no_key_tail_hints_in_text(
            prefixed_ref,
            &["2222", "4444", "beef"],
            "prefixed UUID keyRef",
        );
    }
    let clean_json = r#"{"keyRef":"legacy_personal:550e8400-e29b-41d4-a716-446655442222"}"#;
    assert_no_secrets_or_fingerprints(clean_json, &[], &[]);
    let leaked_json = r#"{"endpointLabel":"https://api.openai.com/****m7x4"}"#;
    assert!(
        std::panic::catch_unwind(|| assert_no_secrets_or_fingerprints(leaked_json, &[], &[]))
            .is_err(),
        "JSON string containing masked 4-char tail `m7x4` must fail loudly"
    );
    let leaked_hex_outside_uuid =
        "legacy_personal:550e8400-e29b-41d4-a716-446655442222 tail=****beef";
    assert!(
        std::panic::catch_unwind(|| {
            assert_no_key_tail_hints_in_text(
                leaked_hex_outside_uuid,
                &["beef"],
                "hex tail outside prefixed UUID",
            );
        })
        .is_err(),
        "4-char hex tail outside prefixed UUID must still fail loudly"
    );
}

/// Offline control: per-table write diffing reports every mutated `schema.table`
/// and each write kind (`ins`, `upd`, `del`) while ignoring unchanged tables.
#[test]
fn table_write_diff_reports_per_table_and_per_kind_deltas() {
    let mut before = BTreeMap::new();
    before.insert(
        "public.member".to_string(),
        TableWriteCounts {
            ins: 3,
            upd: 0,
            del: 0,
        },
    );
    before.insert(
        "public.token".to_string(),
        TableWriteCounts {
            ins: 3,
            upd: 0,
            del: 0,
        },
    );

    assert!(diff_table_writes(&before, &before).is_empty());
    assert_eq!(format_table_write_diffs(&[]), "none");

    let mut after = before.clone();
    after.get_mut("public.token").expect("token").upd = 100;
    after.insert(
        "public.audit_log".to_string(),
        TableWriteCounts {
            ins: 2,
            upd: 0,
            del: 1,
        },
    );

    let diffs = diff_table_writes(&before, &after);
    assert_eq!(diffs.len(), 2);
    assert_eq!(diffs[0].table, "public.audit_log");
    assert_eq!((diffs[0].ins, diffs[0].upd, diffs[0].del), (2, 0, 1));
    assert_eq!(diffs[0].total(), 3);
    assert_eq!(diffs[1].table, "public.token");
    assert_eq!((diffs[1].ins, diffs[1].upd, diffs[1].del), (0, 100, 0));
    assert_eq!(diffs[1].total(), 100);

    let formatted = format_table_write_diffs(&diffs);
    assert!(formatted.contains("public.audit_log: ins=+2, upd=+0, del=+1 (total=+3)"));
    assert!(formatted.contains("public.token: ins=+0, upd=+100, del=+0 (total=+100)"));
    assert!(!formatted.contains("public.member"));
}
