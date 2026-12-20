//! DB-backed conformance for built-in agent tool message payload retention
//! (#7414, ADR-0196 증보 2026-12-14 D29 · ADR-0200).
//!
//! Covers:
//! - Static contract check on the migration SQL and untouched `schema_v0.sql` (offline).
//! - Isolated PG18 verification (`#[ignore]`, requires superuser `DATABASE_URL` + `psql`/
//!   `pg_dump`/`pg_restore`):
//!   1. `t7414_prunes_31d_tool_call_and_result_keeps_30d_and_metadata_without_side_effects`
//!      - 31d `tool_call.props.arguments`, `tool_result.props.output`, and `tool_result.body`
//!        are all blanked (0 occurrences of unique canaries across every column of the row).
//!      - 30d (positive control) keeps all 3 places intact.
//!      - Row counts & channel `seq` are identical before and after; `name`, `call_id`,
//!        `is_error` (both `false` and `true`), `payload_expired`, and `original_*_length` stay.
//!      - `edited_at` stays `NULL`, `state` stays `'sent'`, and `outbox` / `push_candidate` /
//!        `inbox_item` / `event_subscription_delivery` row counts are unchanged.
//!      - Approval cards (`approval_request`), approval result lines (`momo.action_result`,
//!        `approval_id` rejected/expired, `bundle_of`), human messages (both `text` and
//!        human-authored `tool_result`), and agent `text` answers are untouched.
//!      - Second sweep pass is idempotent (`pruned() == 0`).
//!   2. `t7414_retention_days_zero_disables_sweep_and_custom_days_applies`
//!      - `retention_days = 0` disables pruning completely; custom `retention_days = 7` prunes
//!        10d-old rows while keeping 5d-old rows.
//!   3. `t7414_per_tenant_tx_batch_cap_rls_enforcement_and_benchmark`
//!      - Per-workspace bounded batch cap (`batch = 10`) drains cleanly across ticks without
//!        starving a second tenant.
//!      - BYPASSRLS write pool is refused with `Err` and 0 rows modified (negative control).
//!      - Measures and prints batch size and elapsed milliseconds for a 100-row batch
//!        (`-- --ignored --nocapture`).
//!   4. `t7414_dump_and_restore_preserves_pruned_tool_messages`
//!      - `pg_dump -Fc` -> `pg_restore` into a fresh DB preserves pruned 31d tool rows (0 canary
//!        occurrences, metadata + original length intact), unpruned 30d rows, and the partial
//!        index.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:23802/momo \
//!   cargo test -p momo-notifier --test tool_message_retention_conformance_pg -- --ignored --test-threads=1 --nocapture
//! ```

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_messaging::{
    DEFAULT_TOOL_MESSAGE_RETENTION_DAYS, TOOL_ORIGINAL_ARGUMENTS_LENGTH_KEY,
    TOOL_ORIGINAL_OUTPUT_LENGTH_KEY, TOOL_PAYLOAD_EXPIRED_KEY,
};
use momo_notifier::tool_message_retention_sweep::sweep_expired_tool_messages;
use momo_test_support::{database_url, ensure_schema_and_roles, resolve_psql, test_lock};
use serde_json::{json, Value};
use uuid::Uuid;

const MIGRATION_SUFFIX: &str = "_message_tool_payload_retention_idx.sql";
const MIGRATION_ENV_OVERRIDE: &str = "MOMO_TOOL_MESSAGE_RETENTION_MIGRATION";
const PARTIAL_INDEX_NAME: &str = "message_tool_payload_retention_idx";

fn repo_root() -> PathBuf {
    PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."))
}

fn resolve_migration_path() -> PathBuf {
    if let Ok(path) = std::env::var(MIGRATION_ENV_OVERRIDE) {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            assert!(
                p.is_file(),
                "{MIGRATION_ENV_OVERRIDE} points to missing file: {}",
                p.display()
            );
            return p;
        }
    }

    let dir = default_migrations_dir();
    let mut matches: Vec<PathBuf> = std::fs::read_dir(&dir)
        .unwrap_or_else(|err| panic!("read {}: {err}", dir.display()))
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|name| name.ends_with(MIGRATION_SUFFIX))
        })
        .collect();
    matches.sort();
    assert_eq!(
        matches.len(),
        1,
        "expected exactly one *{MIGRATION_SUFFIX} migration under {}, found {:?}",
        dir.display(),
        matches
    );
    matches.remove(0)
}

fn strip_sql_line_comments(sql: &str) -> String {
    sql.lines()
        .map(|line| line.split("--").next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n")
}

fn replace_database_in_url(url: &str, new_db: &str) -> String {
    let (without_query, query_part) = match url.find('?') {
        Some(idx) => (&url[..idx], &url[idx..]),
        None => (url, ""),
    };
    let scheme_end = without_query
        .find("://")
        .map(|idx| idx + 3)
        .unwrap_or_else(|| panic!("DATABASE_URL must be a postgres:// URI"));
    let path_start = without_query[scheme_end..]
        .find('/')
        .map(|rel| scheme_end + rel)
        .unwrap_or(without_query.len());
    format!("{}/{}{}", &without_query[..path_start], new_db, query_part)
}

fn resolve_pg_tool(name: &str) -> PathBuf {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    for dir in [
        "/opt/homebrew/opt/libpq/bin",
        "/usr/local/opt/libpq/bin",
        "/usr/lib/postgresql/18/bin",
        "/usr/lib/postgresql/16/bin",
    ] {
        let candidate = Path::new(dir).join(name);
        if candidate.is_file() {
            return candidate;
        }
    }
    panic!("{name} client not found on PATH or standard libpq locations");
}

fn run_psql_single_tx_file(db_url: &str, sql_file: &Path) {
    let output = Command::new(resolve_psql())
        .arg(db_url)
        .args([
            "-v",
            "ON_ERROR_STOP=1",
            "--no-psqlrc",
            "--quiet",
            "--single-transaction",
            "-f",
        ])
        .arg(sql_file)
        .output()
        .unwrap_or_else(|err| panic!("spawn psql for {}: {err}", sql_file.display()));
    assert!(
        output.status.success(),
        "psql {} failed: {}",
        sql_file.display(),
        String::from_utf8_lossy(&output.stderr)
    );
}

struct TempDb {
    admin_url: String,
    name: String,
    url: String,
}

impl TempDb {
    fn create_empty(admin_url: &str, tag: &str) -> Self {
        let suffix = &Uuid::new_v4().simple().to_string()[..8];
        let name = format!("tool_ret_{tag}_{suffix}");
        let sql = format!("CREATE DATABASE {name};");
        let output = Command::new(resolve_psql())
            .arg(admin_url)
            .args([
                "-v",
                "ON_ERROR_STOP=1",
                "--no-psqlrc",
                "--quiet",
                "-c",
                &sql,
            ])
            .output()
            .expect("spawn psql for CREATE DATABASE");
        assert!(
            output.status.success(),
            "CREATE DATABASE {name} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let url = replace_database_in_url(admin_url, &name);
        Self {
            admin_url: admin_url.to_string(),
            name,
            url,
        }
    }

    async fn pool(&self, max_conns: u32) -> PgPool {
        let opts: PgConnectOptions = self
            .url
            .parse()
            .unwrap_or_else(|err| panic!("parse temp DB URL: {err}"));
        PgPoolOptions::new()
            .max_connections(max_conns)
            .connect_with(opts)
            .await
            .unwrap_or_else(|err| panic!("connect to {}: {err}", self.name))
    }

    async fn role_pool(&self, role: &str, password: &str, max_conns: u32) -> PgPool {
        let opts: PgConnectOptions = self
            .url
            .parse::<PgConnectOptions>()
            .expect("parse temp DB URL")
            .username(role)
            .password(password);
        PgPoolOptions::new()
            .max_connections(max_conns)
            .connect_with(opts)
            .await
            .unwrap_or_else(|err| panic!("connect to {} as {role}: {err}", self.name))
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        let sql = format!("DROP DATABASE IF EXISTS {} WITH (FORCE);", self.name);
        let _ = Command::new(resolve_psql())
            .arg(&self.admin_url)
            .args([
                "-v",
                "ON_ERROR_STOP=1",
                "--no-psqlrc",
                "--quiet",
                "-c",
                &sql,
            ])
            .output();
    }
}

async fn superuser_pool() -> PgPool {
    momo_test_support::superuser_pool_with_max(4).await
}

async fn role_pool(role: &str, password: &str) -> PgPool {
    momo_test_support::role_pool_with_max(role, password, 4).await
}

struct WorkspaceFixture {
    workspace: Uuid,
    channel: Uuid,
    human: Uuid,
    agent: Uuid,
}

async fn seed_workspace(su: &PgPool) -> WorkspaceFixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(workspace.to_string())
        .execute(su)
        .await
        .expect("workspace");

    let human = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', 'Human', $3)",
    )
    .bind(human)
    .bind(workspace)
    .bind(format!("h-{}", &human.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("human member");

    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'Agent', $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(format!("a-{}", &agent.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("agent member");

    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public', $3, $4)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(format!("c-{}", &channel.simple().to_string()[..8]))
    .bind(human)
    .execute(su)
    .await
    .expect("channel");

    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("channel_seq");

    for member in [human, agent] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(workspace)
        .bind(channel)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
    }

    WorkspaceFixture {
        workspace,
        channel,
        human,
        agent,
    }
}

async fn insert_message_aged(
    su: &PgPool,
    fx: &WorkspaceFixture,
    author: Uuid,
    msg_type: &str,
    body: Option<&str>,
    props: Value,
    age_seconds: i64,
) -> (Uuid, i64) {
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
    )
    .bind(fx.channel)
    .fetch_one(su)
    .await
    .expect("next seq");
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, \
            type, state, body, props, created_at) \
         VALUES ($1, $2, $3, $4, $5, 0, $6, $7::message_type, 'sent', $8, $9, \
                 now() - make_interval(secs => $10))",
    )
    .bind(id)
    .bind(fx.workspace)
    .bind(fx.channel)
    .bind(seq)
    .bind(seq)
    .bind(author)
    .bind(msg_type)
    .bind(body)
    .bind(props)
    .bind(age_seconds as f64)
    .execute(su)
    .await
    .expect("insert message");
    (id, seq)
}

#[derive(Debug, PartialEq, Eq)]
struct SideEffectCounts {
    messages: i64,
    outbox: i64,
    push_candidates: i64,
    inbox_items: i64,
    event_deliveries: i64,
}

async fn snapshot_side_effects(su: &PgPool, workspace: Uuid) -> SideEffectCounts {
    let messages: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("message count");
    let outbox: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("outbox count");
    let push_candidates: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'push_candidate'::outbox_kind")
            .bind(workspace)
            .fetch_one(su)
            .await
            .expect("push_candidate count");
    let inbox_items: i64 =
        sqlx::query_scalar("SELECT count(*) FROM inbox_item WHERE workspace_id = $1")
            .bind(workspace)
            .fetch_one(su)
            .await
            .expect("inbox_item count");
    let event_deliveries: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM event_subscription_delivery WHERE workspace_id = $1",
    )
    .bind(workspace)
    .fetch_one(su)
    .await
    .expect("event_subscription_delivery count");
    SideEffectCounts {
        messages,
        outbox,
        push_candidates,
        inbox_items,
        event_deliveries,
    }
}

async fn row_as_json_text(su: &PgPool, message_id: Uuid) -> String {
    sqlx::query_scalar("SELECT row_to_json(m)::text FROM message m WHERE m.id = $1")
        .bind(message_id)
        .fetch_one(su)
        .await
        .expect("row_to_json")
}

async fn read_message_fields(
    su: &PgPool,
    message_id: Uuid,
) -> (i64, String, Option<String>, Value, bool) {
    sqlx::query_as(
        "SELECT seq, state::text, body, props, edited_at IS NULL \
           FROM message WHERE id = $1",
    )
    .bind(message_id)
    .fetch_one(su)
    .await
    .expect("read message fields")
}

/// Offline contract check on the migration SQL and untouched `schema_v0.sql`.
///
/// Red proof: removing the partial index, `lock_timeout`, the `payload_expired` or approval
/// exclusion predicate, or touching `schema_v0.sql` fails this test immediately.
#[test]
fn migration_sql_contract() {
    let path = resolve_migration_path();
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|err| panic!("read {}: {err}", path.display()));
    let first_line = raw.lines().next().unwrap_or("");
    assert!(
        first_line.starts_with("--") && first_line.contains("#7414"),
        "migration must begin with a one-line #7414 summary comment: {first_line:?}"
    );
    let body = strip_sql_line_comments(&raw);
    assert!(
        body.contains("set_config('lock_timeout'"),
        "migration must bound DDL wait with lock_timeout"
    );
    assert!(
        body.contains(&format!("CREATE INDEX IF NOT EXISTS {PARTIAL_INDEX_NAME}")),
        "migration must create partial index {PARTIAL_INDEX_NAME} idempotently"
    );
    assert!(
        body.contains("'tool_call'::public.message_type")
            && body.contains("'tool_result'::public.message_type"),
        "partial index must restrict to tool_call and tool_result"
    );
    assert!(
        body.contains(TOOL_PAYLOAD_EXPIRED_KEY)
            && body.contains("approval_id")
            && body.contains("momo.action_result")
            && body.contains("bundle_of"),
        "partial index must exclude already-expired rows and approval result lines"
    );
    assert!(
        !body.to_ascii_uppercase().contains("SECURITY DEFINER"),
        "no new SECURITY DEFINER function expected in this migration"
    );

    let schema_v0 =
        std::fs::read_to_string(repo_root().join("schema_v0.sql")).expect("read schema_v0.sql");
    assert!(
        !schema_v0.contains(PARTIAL_INDEX_NAME) && !schema_v0.contains(TOOL_PAYLOAD_EXPIRED_KEY),
        "schema_v0.sql must remain untouched"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + roles"]
async fn t7414_prunes_31d_tool_call_and_result_keeps_30d_and_metadata_without_side_effects() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", "momo_app_dev_pw").await;
    let notifier = role_pool("momo_notifier", "momo_notifier_dev_pw").await;

    // Ensure the partial index migration is applied even before planner places it in server/Migrations.
    run_psql_single_tx_file(&database_url(), &resolve_migration_path());
    let idx_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1)",
    )
    .bind(PARTIAL_INDEX_NAME)
    .fetch_one(&su)
    .await
    .expect("pg_indexes");
    assert!(idx_exists, "partial index {PARTIAL_INDEX_NAME} must exist");

    let fx = seed_workspace(&su).await;
    const DAY: i64 = 86_400;
    let age_31d = 31 * DAY;
    // Within 30 days (30d - 120s so wall clock elapsed during the test stays <= 30d).
    let age_30d_within = 30 * DAY - 120;

    let canary_call_31d = format!("CANARY-CALL-31D-{}", Uuid::new_v4().simple());
    let canary_res_ok_31d = format!("CANARY-RES-OK-31D-{}", Uuid::new_v4().simple());
    let canary_res_err_31d = format!("CANARY-RES-ERR-31D-{}", Uuid::new_v4().simple());
    let canary_call_30d = format!("CANARY-CALL-30D-{}", Uuid::new_v4().simple());
    let canary_res_30d = format!("CANARY-RES-30D-{}", Uuid::new_v4().simple());
    let canary_approval_card = format!("CANARY-APPROVAL-CARD-{}", Uuid::new_v4().simple());
    let canary_action_res = format!("CANARY-ACTION-RES-{}", Uuid::new_v4().simple());
    let canary_approval_rejected = format!("CANARY-APPROVAL-REJ-{}", Uuid::new_v4().simple());
    let canary_approval_expired = format!("CANARY-APPROVAL-EXP-{}", Uuid::new_v4().simple());
    let canary_bundle_line = format!("CANARY-BUNDLE-LINE-{}", Uuid::new_v4().simple());
    let canary_human_text = format!("CANARY-HUMAN-TEXT-{}", Uuid::new_v4().simple());
    let canary_human_tool = format!("CANARY-HUMAN-TOOL-{}", Uuid::new_v4().simple());
    let canary_agent_text = format!("CANARY-AGENT-TEXT-{}", Uuid::new_v4().simple());

    // --- 31-day-old targets (MUST be blanked) ---
    let (call_31d, call_31d_seq) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_call",
        Some("Tool call: work.session.end"),
        json!({
            "name": "work.session.end",
            "arguments": {"session": "s-1", "secret": canary_call_31d},
            "call_id": "call-31d-ok"
        }),
        age_31d,
    )
    .await;
    let expected_call_31d_orig_len: i64 = sqlx::query_scalar(
        "SELECT pg_catalog.char_length((props -> 'arguments')::text)::bigint FROM message WHERE id = $1",
    )
    .bind(call_31d)
    .fetch_one(&su)
    .await
    .expect("orig call len");

    let (res_ok_31d, res_ok_31d_seq) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_res_ok_31d),
        json!({
            "call_id": "call-31d-ok",
            "output": canary_res_ok_31d,
            "is_error": false
        }),
        age_31d,
    )
    .await;

    let (res_err_31d, res_err_31d_seq) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_res_err_31d),
        json!({
            "call_id": "call-31d-err",
            "output": canary_res_err_31d,
            "is_error": true
        }),
        age_31d,
    )
    .await;

    // --- 30-day positive controls (MUST stay intact) ---
    let (call_30d, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_call",
        Some("Tool call: work.session.end"),
        json!({
            "name": "work.session.end",
            "arguments": {"secret": canary_call_30d},
            "call_id": "call-30d"
        }),
        age_30d_within,
    )
    .await;
    let (res_30d, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_res_30d),
        json!({
            "call_id": "call-30d",
            "output": canary_res_30d,
            "is_error": false
        }),
        age_30d_within,
    )
    .await;

    // --- 31-day protected rows (MUST NOT be touched) ---
    let (approval_card, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "approval_request",
        Some(&canary_approval_card),
        json!({
            "approval_id": Uuid::new_v4().to_string(),
            "action_type": "tool_call",
            "tool_name": "work.session.end",
            "arguments": {"secret": canary_approval_card},
            "status": "approved"
        }),
        age_31d,
    )
    .await;
    let (action_result_line, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_action_res),
        json!({
            "momo.action_result": {
                "v": 1,
                "action_id": "invite.create",
                "status": "executed",
                "approval_id": Uuid::new_v4().to_string(),
                "line": canary_action_res
            }
        }),
        age_31d,
    )
    .await;
    let (approval_rejected_line, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_approval_rejected),
        json!({
            "approval_id": Uuid::new_v4().to_string(),
            "status": "rejected",
            "code": "approval_rejected",
            "output": canary_approval_rejected,
            "is_error": true
        }),
        age_31d,
    )
    .await;
    let (approval_expired_line, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_approval_expired),
        json!({
            "call_id": "",
            "approval_id": Uuid::new_v4().to_string(),
            "status": "expired",
            "output": canary_approval_expired,
            "is_error": true
        }),
        age_31d,
    )
    .await;
    let (bundle_line, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_bundle_line),
        json!({
            "bundle_of": Uuid::new_v4().to_string(),
            "output": canary_bundle_line
        }),
        age_31d,
    )
    .await;
    let (human_text, _) = insert_message_aged(
        &su,
        &fx,
        fx.human,
        "text",
        Some(&canary_human_text),
        json!({}),
        age_31d,
    )
    .await;
    let (human_tool, _) = insert_message_aged(
        &su,
        &fx,
        fx.human,
        "tool_result",
        Some(&canary_human_tool),
        json!({"call_id": "h-1", "output": canary_human_tool, "is_error": false}),
        age_31d,
    )
    .await;
    let (agent_text, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "text",
        Some(&canary_agent_text),
        json!({}),
        age_31d,
    )
    .await;

    let before_counts = snapshot_side_effects(&su, fx.workspace).await;
    let before_seqs: Vec<(Uuid, i64)> =
        sqlx::query_as("SELECT id, seq FROM message WHERE workspace_id = $1 ORDER BY seq")
            .bind(fx.workspace)
            .fetch_all(&su)
            .await
            .expect("seqs before");

    let stats =
        sweep_expired_tool_messages(&notifier, &app, DEFAULT_TOOL_MESSAGE_RETENTION_DAYS, 100)
            .await
            .expect("sweep");
    assert_eq!(stats.failed, 0);
    assert!(stats.pruned_tool_calls >= 1);
    assert!(stats.pruned_tool_results >= 2);

    // 1) Row counts, seqs, and side-effect tables are identical.
    let after_counts = snapshot_side_effects(&su, fx.workspace).await;
    assert_eq!(
        after_counts, before_counts,
        "pruning must not add/remove message, outbox, push_candidate, inbox_item, or event_subscription_delivery rows"
    );
    let after_seqs: Vec<(Uuid, i64)> =
        sqlx::query_as("SELECT id, seq FROM message WHERE workspace_id = $1 ORDER BY seq")
            .bind(fx.workspace)
            .fetch_all(&su)
            .await
            .expect("seqs after");
    assert_eq!(after_seqs, before_seqs, "channel seq must be unchanged");

    // 2) 31d tool_call: arguments blanked, canary 0 across every column, metadata & length kept.
    let call_31d_row_text = row_as_json_text(&su, call_31d).await;
    assert!(
        !call_31d_row_text.contains(&canary_call_31d),
        "31d tool_call canary must appear 0 times across all columns"
    );
    let (seq, state, body, props, edited_is_null) = read_message_fields(&su, call_31d).await;
    assert_eq!(seq, call_31d_seq);
    assert_eq!(state, "sent");
    assert!(edited_is_null, "edited_at must remain NULL");
    assert_eq!(body.as_deref(), Some("Tool call: work.session.end"));
    assert_eq!(props["name"], json!("work.session.end"));
    assert_eq!(props["call_id"], json!("call-31d-ok"));
    assert_eq!(props["arguments"], json!({}));
    assert_eq!(props[TOOL_PAYLOAD_EXPIRED_KEY], json!(true));
    assert_eq!(
        props[TOOL_ORIGINAL_ARGUMENTS_LENGTH_KEY],
        json!(expected_call_31d_orig_len)
    );

    // 3) 31d tool_result (ok & error): output AND body blanked, canary 0 across every column,
    //    is_error + call_id + original_output_length preserved, edited_at NULL.
    for (id, expected_seq, canary, expected_is_error, expected_call_id) in [
        (
            res_ok_31d,
            res_ok_31d_seq,
            &canary_res_ok_31d,
            false,
            "call-31d-ok",
        ),
        (
            res_err_31d,
            res_err_31d_seq,
            &canary_res_err_31d,
            true,
            "call-31d-err",
        ),
    ] {
        let row_text = row_as_json_text(&su, id).await;
        assert!(
            !row_text.contains(canary.as_str()),
            "31d tool_result canary must appear 0 times across all columns"
        );
        let (seq, state, body, props, edited_is_null) = read_message_fields(&su, id).await;
        assert_eq!(seq, expected_seq);
        assert_eq!(state, "sent");
        assert!(edited_is_null, "edited_at must remain NULL");
        assert_eq!(body.as_deref(), Some(""));
        assert_eq!(props["call_id"], json!(expected_call_id));
        assert_eq!(props["is_error"], json!(expected_is_error));
        assert_eq!(props["output"], json!(""));
        assert_eq!(props[TOOL_PAYLOAD_EXPIRED_KEY], json!(true));
        assert_eq!(
            props[TOOL_ORIGINAL_OUTPUT_LENGTH_KEY],
            json!(canary.chars().count() as i64)
        );
    }

    // 4) 30d positive controls: all three places untouched.
    let (_, _, _, call_30d_props, _) = read_message_fields(&su, call_30d).await;
    assert_eq!(
        call_30d_props["arguments"]["secret"],
        json!(canary_call_30d)
    );
    assert!(call_30d_props.get(TOOL_PAYLOAD_EXPIRED_KEY).is_none());

    let (_, _, res_30d_body, res_30d_props, _) = read_message_fields(&su, res_30d).await;
    assert_eq!(res_30d_body.as_deref(), Some(canary_res_30d.as_str()));
    assert_eq!(res_30d_props["output"], json!(canary_res_30d));
    assert!(res_30d_props.get(TOOL_PAYLOAD_EXPIRED_KEY).is_none());

    // 5) Protected rows (approval card, approval result lines, human messages, agent text) untouched.
    for (label, id, canary) in [
        ("approval_card", approval_card, &canary_approval_card),
        ("action_result_line", action_result_line, &canary_action_res),
        (
            "approval_rejected_line",
            approval_rejected_line,
            &canary_approval_rejected,
        ),
        (
            "approval_expired_line",
            approval_expired_line,
            &canary_approval_expired,
        ),
        ("bundle_line", bundle_line, &canary_bundle_line),
        ("human_text", human_text, &canary_human_text),
        ("human_tool", human_tool, &canary_human_tool),
        ("agent_text", agent_text, &canary_agent_text),
    ] {
        let row_text = row_as_json_text(&su, id).await;
        assert!(
            row_text.contains(canary.as_str()),
            "{label} must remain untouched by tool payload retention"
        );
        let (_, _, _, props, _) = read_message_fields(&su, id).await;
        assert!(
            props.get(TOOL_PAYLOAD_EXPIRED_KEY).is_none(),
            "{label} must not be stamped with {TOOL_PAYLOAD_EXPIRED_KEY}"
        );
    }

    // 6) Idempotent second pass touches nothing further for this workspace.
    let second_count: u64 = momo_db::with_tenant_tx(&app, fx.workspace, move |conn| {
        Box::pin(async move {
            Ok::<_, momo_db::DbError>(
                momo_messaging::prune_expired_tool_messages_in_tx(
                    conn,
                    fx.workspace,
                    DEFAULT_TOOL_MESSAGE_RETENTION_DAYS,
                    100,
                )
                .await?
                .total(),
            )
        })
    })
    .await
    .expect("idempotent second pass");
    assert_eq!(second_count, 0, "second pass must be a no-op");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + roles"]
async fn t7414_retention_days_zero_disables_sweep_and_custom_days_applies() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", "momo_app_dev_pw").await;
    let notifier = role_pool("momo_notifier", "momo_notifier_dev_pw").await;
    run_psql_single_tx_file(&database_url(), &resolve_migration_path());

    let fx = seed_workspace(&su).await;
    const DAY: i64 = 86_400;
    let canary_40d = format!("CANARY-40D-{}", Uuid::new_v4().simple());
    let canary_10d = format!("CANARY-10D-{}", Uuid::new_v4().simple());
    let canary_5d = format!("CANARY-5D-{}", Uuid::new_v4().simple());

    let (old_40d, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_40d),
        json!({"call_id": "c40", "output": canary_40d, "is_error": false}),
        40 * DAY,
    )
    .await;
    let (mid_10d, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_10d),
        json!({"call_id": "c10", "output": canary_10d, "is_error": false}),
        10 * DAY,
    )
    .await;
    let (fresh_5d, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_5d),
        json!({"call_id": "c5", "output": canary_5d, "is_error": false}),
        5 * DAY,
    )
    .await;

    // retention_days = 0 disables pruning completely.
    let disabled = sweep_expired_tool_messages(&notifier, &app, 0, 100)
        .await
        .expect("0-day disabled sweep");
    assert_eq!(disabled.workspaces, 0);
    assert_eq!(disabled.pruned(), 0);
    assert!(row_as_json_text(&su, old_40d).await.contains(&canary_40d));

    // retention_days = 7 prunes 40d and 10d, keeps 5d.
    let custom = sweep_expired_tool_messages(&notifier, &app, 7, 100)
        .await
        .expect("7-day custom sweep");
    assert_eq!(custom.failed, 0);
    assert!(!row_as_json_text(&su, old_40d).await.contains(&canary_40d));
    assert!(!row_as_json_text(&su, mid_10d).await.contains(&canary_10d));
    assert!(row_as_json_text(&su, fresh_5d).await.contains(&canary_5d));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + roles"]
async fn t7414_per_tenant_tx_batch_cap_rls_enforcement_and_benchmark() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", "momo_app_dev_pw").await;
    let notifier = role_pool("momo_notifier", "momo_notifier_dev_pw").await;
    run_psql_single_tx_file(&database_url(), &resolve_migration_path());

    let fx_a = seed_workspace(&su).await;
    let fx_b = seed_workspace(&su).await;
    const DAY: i64 = 86_400;

    // Seed 25 expired rows in tenant A and 4 in tenant B.
    for i in 0..25 {
        insert_message_aged(
            &su,
            &fx_a,
            fx_a.agent,
            "tool_result",
            Some(&format!("secret-a-{i}")),
            json!({"call_id": format!("ca-{i}"), "output": format!("secret-a-{i}"), "is_error": false}),
            (31 + i as i64) * DAY,
        )
        .await;
    }
    for i in 0..4 {
        insert_message_aged(
            &su,
            &fx_b,
            fx_b.agent,
            "tool_call",
            Some("Tool call: read_file"),
            json!({"name": "read_file", "arguments": {"path": format!("/secret-b-{i}")}, "call_id": format!("cb-{i}")}),
            (35 + i as i64) * DAY,
        )
        .await;
    }

    // Negative control: BYPASSRLS write pool MUST be refused before modifying any row.
    let refused = sweep_expired_tool_messages(&su, &su, 30, 10).await;
    assert!(refused.is_err(), "BYPASSRLS write pool must be refused");

    // Batch cap = 10 per workspace per tick.
    let pruned_a_1 = momo_db::with_tenant_tx(&app, fx_a.workspace, move |conn| {
        Box::pin(async move {
            momo_messaging::prune_expired_tool_messages_in_tx(conn, fx_a.workspace, 30, 10).await
        })
    })
    .await
    .expect("tenant A batch 1");
    assert_eq!(
        pruned_a_1.total(),
        10,
        "tenant A tick 1 must cap at batch=10"
    );

    // Tenant B was untouched by tenant A's transaction (RLS isolation).
    let unpruned_b: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE workspace_id = $1 AND NOT (props @> '{\"payload_expired\": true}'::jsonb)",
    )
    .bind(fx_b.workspace)
    .fetch_one(&su)
    .await
    .expect("count b");
    assert_eq!(unpruned_b, 4, "tenant A tx must not touch tenant B");

    // Drain remaining rows of A and B through the full two-pool sweep.
    for _ in 0..4 {
        let _ = sweep_expired_tool_messages(&notifier, &app, 30, 10)
            .await
            .expect("drain sweep");
    }
    for (label, ws) in [("tenant A", fx_a.workspace), ("tenant B", fx_b.workspace)] {
        let left: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message \
              WHERE workspace_id = $1 \
                AND type IN ('tool_call', 'tool_result') \
                AND NOT (props @> '{\"payload_expired\": true}'::jsonb)",
        )
        .bind(ws)
        .fetch_one(&su)
        .await
        .expect("count left");
        assert_eq!(left, 0, "{label} should drain to 0 unpruned expired rows");
    }

    // Benchmark 100-row batch (default batch size) for PR body evidence.
    let fx_bench = seed_workspace(&su).await;
    let payload_2k = "x".repeat(2_000);
    for i in 0..50 {
        insert_message_aged(
            &su,
            &fx_bench,
            fx_bench.agent,
            "tool_call",
            Some("Tool call: shell"),
            json!({"name": "shell", "arguments": {"cmd": payload_2k, "idx": i}, "call_id": format!("bench-c-{i}")}),
            40 * DAY,
        )
        .await;
        insert_message_aged(
            &su,
            &fx_bench,
            fx_bench.agent,
            "tool_result",
            Some(&payload_2k),
            json!({"call_id": format!("bench-c-{i}"), "output": payload_2k, "is_error": false}),
            40 * DAY,
        )
        .await;
    }
    let started = Instant::now();
    let bench_counts = momo_db::with_tenant_tx(&app, fx_bench.workspace, move |conn| {
        Box::pin(async move {
            momo_messaging::prune_expired_tool_messages_in_tx(conn, fx_bench.workspace, 30, 100)
                .await
        })
    })
    .await
    .expect("benchmark batch");
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(bench_counts.tool_calls, 50);
    assert_eq!(bench_counts.tool_results, 50);
    println!(
        "t7414 benchmark: batch=100 (50 tool_call + 50 tool_result, 2KB payloads) pruned in {elapsed_ms:.2} ms"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + psql/pg_dump/pg_restore"]
async fn t7414_dump_and_restore_preserves_pruned_tool_messages() {
    let _guard = test_lock().await;
    let admin_url = database_url();

    let src_db = TempDb::create_empty(&admin_url, "src");
    run_migrations(&src_db.url, &default_migrations_dir(), SeedMode::None)
        .expect("apply migrations on src temp db");
    run_psql_single_tx_file(&src_db.url, &resolve_migration_path());
    run_psql_single_tx_file(
        &src_db.url,
        &repo_root().join("infra/rust/sql/bootstrap_roles.sql"),
    );

    let su = src_db.pool(4).await;
    let app = src_db.role_pool("momo_app", "momo_app_dev_pw", 4).await;
    let notifier = src_db
        .role_pool("momo_notifier", "momo_notifier_dev_pw", 4)
        .await;

    let fx = seed_workspace(&su).await;
    const DAY: i64 = 86_400;
    let canary_31d_call = format!("DUMP-CALL-31D-{}", Uuid::new_v4().simple());
    let canary_31d_res = format!("DUMP-RES-31D-{}", Uuid::new_v4().simple());
    let canary_30d_res = format!("DUMP-RES-30D-{}", Uuid::new_v4().simple());

    let (call_31d, call_31d_seq) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_call",
        Some("Tool call: read_file"),
        json!({"name": "read_file", "arguments": {"secret": canary_31d_call}, "call_id": "d-31"}),
        31 * DAY,
    )
    .await;
    let (res_31d, res_31d_seq) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_31d_res),
        json!({"call_id": "d-31", "output": canary_31d_res, "is_error": true}),
        31 * DAY,
    )
    .await;
    let (res_30d, _) = insert_message_aged(
        &su,
        &fx,
        fx.agent,
        "tool_result",
        Some(&canary_30d_res),
        json!({"call_id": "d-30", "output": canary_30d_res, "is_error": false}),
        30 * DAY - 120,
    )
    .await;

    let stats = sweep_expired_tool_messages(&notifier, &app, 30, 100)
        .await
        .expect("sweep before dump");
    assert_eq!(stats.pruned_tool_calls, 1);
    assert_eq!(stats.pruned_tool_results, 1);

    let (_, _, _, src_call_props, _) = read_message_fields(&su, call_31d).await;
    let (_, _, _, src_res_props, _) = read_message_fields(&su, res_31d).await;
    su.close().await;
    app.close().await;
    notifier.close().await;

    let pg_dump = resolve_pg_tool("pg_dump");
    let pg_restore = resolve_pg_tool("pg_restore");
    let dump_dir =
        std::env::temp_dir().join(format!("momo-t7414-dump-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dump_dir).expect("create temp dump dir");
    let dump_file = dump_dir.join("pruned.dump");

    let dump_out = Command::new(&pg_dump)
        .args(["-Fc", "-f"])
        .arg(&dump_file)
        .arg(&src_db.url)
        .output()
        .expect("run pg_dump -Fc");
    assert!(
        dump_out.status.success(),
        "pg_dump -Fc failed: {}",
        String::from_utf8_lossy(&dump_out.stderr)
    );

    let dst_db = TempDb::create_empty(&admin_url, "dst");
    let restore_out = Command::new(&pg_restore)
        .args(["--no-owner", "-d", &dst_db.url])
        .arg(&dump_file)
        .output()
        .expect("run pg_restore");
    assert!(
        restore_out.status.success(),
        "pg_restore failed: {}",
        String::from_utf8_lossy(&restore_out.stderr)
    );
    let _ = std::fs::remove_dir_all(&dump_dir);

    let dst_su = dst_db.pool(2).await;

    // Verify pruned 31d tool_call & tool_result remain pruned after restore.
    assert!(
        !row_as_json_text(&dst_su, call_31d)
            .await
            .contains(&canary_31d_call),
        "restored 31d tool_call must contain 0 occurrences of secret canary"
    );
    assert!(
        !row_as_json_text(&dst_su, res_31d)
            .await
            .contains(&canary_31d_res),
        "restored 31d tool_result must contain 0 occurrences of secret canary"
    );
    let (seq, state, body, props, edited_is_null) = read_message_fields(&dst_su, call_31d).await;
    assert_eq!(seq, call_31d_seq);
    assert_eq!(state, "sent");
    assert!(edited_is_null);
    assert_eq!(body.as_deref(), Some("Tool call: read_file"));
    assert_eq!(props, src_call_props);

    let (seq, state, body, props, edited_is_null) = read_message_fields(&dst_su, res_31d).await;
    assert_eq!(seq, res_31d_seq);
    assert_eq!(state, "sent");
    assert!(edited_is_null);
    assert_eq!(body.as_deref(), Some(""));
    assert_eq!(props, src_res_props);

    // Positive control: 30d unpruned row stays intact after restore.
    let (_, _, body_30d, props_30d, _) = read_message_fields(&dst_su, res_30d).await;
    assert_eq!(body_30d.as_deref(), Some(canary_30d_res.as_str()));
    assert_eq!(props_30d["output"], json!(canary_30d_res));

    // Partial index survived dump/restore.
    let idx_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1)",
    )
    .bind(PARTIAL_INDEX_NAME)
    .fetch_one(&dst_su)
    .await
    .expect("pg_indexes on restored db");
    assert!(idx_exists, "partial index must survive dump/restore");
    dst_su.close().await;
}
