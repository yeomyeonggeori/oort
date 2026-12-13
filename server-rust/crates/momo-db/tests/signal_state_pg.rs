//! #7082 — `signal_state`, a signal's mutable state kept apart from its message (ADR-0235 D1 · D5).
//!
//! The PG tests need an isolated pgvector/pg18 superuser `DATABASE_URL` (`--ignored
//! --test-threads=1`) and apply every migration plus `bootstrap_roles.sql` themselves.
//!
//! | test | goes red when |
//! |---|---|
//! | `the_migration_touches_only_its_own_table` | the migration gains another statement (DML on another table, a GRANT, a role), or the lockdown grants, drifts between its three copies or runs before a broad grant |
//! | `the_bypassrls_runtime_roles_can_neither_read_nor_write_it` | a revoke line of `signal-state-lockdown` is dropped (from the roles file, which runs last) |
//! | `one_row_per_signal_linked_only_inside_its_workspace` | the PK, the one-state-per-message UNIQUE or a composite FK is dropped or narrowed to `id` |
//! | `every_d5_status_is_stored_and_an_unlisted_one_is_refused` | the status CHECK loses a D5 value or is dropped |
//! | `another_workspace_reads_and_writes_zero_rows_and_cannot_insert_across` | FORCE RLS, the `ws_isolation` policy, its WITH CHECK or a workspace-keyed FK is dropped |

use momo_db::migrate::default_migrations_dir;
use momo_db::sqlx;
use momo_db::PgPool;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, momo_notifier_password, momo_relay_password,
    momo_worker_password, role_pool_with_max, superuser_pool_with_max, test_lock,
};
use uuid::Uuid;

/// ADR-0235 D5, in table order.
#[rustfmt::skip]
const D5: [&str; 11] = [
    "received", "triaging", "work_opened", "working", "pr_opened", "awaiting_merge",
    "resolved", "dismissed", "handed_off", "paused", "failed",
];

const BEGIN: &str = "-- BEGIN signal-state-lockdown";
const END: &str = "-- END signal-state-lockdown";

fn read(relative: &str) -> String {
    let root = default_migrations_dir().join("../..");
    std::fs::read_to_string(root.join(relative)).unwrap_or_else(|e| panic!("read {relative}: {e}"))
}

/// The marked lockdown block of `text` and the text with the block cut out.
fn split_block(text: &str, label: &str) -> (String, String) {
    let start = text
        .find(BEGIN)
        .unwrap_or_else(|| panic!("{label}: no {BEGIN}"));
    let end = text[start..]
        .find(END)
        .map(|i| start + i + END.len())
        .expect("END marker");
    (
        text[start..end].to_string(),
        format!("{}{}", &text[..start], &text[end..]),
    )
}

#[test]
fn the_migration_touches_only_its_own_table() {
    let (block, rest) = split_block(&read("server/Migrations/234_signal_state.sql"), "migration");
    let code: Vec<&str> = rest
        .lines()
        .map(|l| l.split("--").next().unwrap_or(""))
        .collect();
    let code = code.join("\n");
    let starts: Vec<&str> = code
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    #[rustfmt::skip]
    let allowed = [
        "CREATE TABLE signal_state (", "COMMENT ON TABLE signal_state IS",
        "ALTER TABLE signal_state ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE signal_state FORCE ROW LEVEL SECURITY", "CREATE POLICY ws_isolation ON signal_state",
    ];
    assert_eq!(starts.len(), allowed.len(), "statements: {starts:#?}");
    for (statement, start) in starts.iter().zip(allowed) {
        assert!(
            statement.starts_with(start),
            "expected {start}, found: {statement}"
        );
    }
    // The lockdown only revokes, and it is one text in the migration and both roles files, after
    // every broad grant there (a later `GRANT … ON ALL TABLES` would hand the privileges back).
    let block_code: Vec<&str> = block.lines().filter(|l| !l.starts_with("--")).collect();
    assert!(
        !block_code.join("\n").contains("GRANT"),
        "the lockdown must grant nothing"
    );
    for file in ["bootstrap_roles.sql", "bootstrap_runtime_roles.sql"] {
        let text = read(&format!("infra/rust/sql/{file}"));
        assert_eq!(
            split_block(&text, file).0,
            block,
            "{file}: the lockdown differs"
        );
        let at = text.find(BEGIN).expect("BEGIN");
        for broad in ["ON ALL TABLES", "ALTER DEFAULT PRIVILEGES"] {
            assert!(
                text.rfind(broad).expect("broad grant") < at,
                "{file}: lockdown before {broad}"
            );
        }
    }
}

struct Space {
    ws: Uuid,
    agent: Uuid,
    messages: [Uuid; 2],
}

/// One workspace with a human author, an agent and two messages, seeded as the superuser.
async fn seed(su: &PgPool, tag: &str) -> Space {
    let [ws, author, agent, channel, m0, m1] = [(); 6].map(|_| Uuid::new_v4());
    let short = &ws.simple().to_string()[..10];
    sqlx::raw_sql(&format!(
        "INSERT INTO workspace (id, slug, name) VALUES ('{ws}', '{tag}-{short}', '{tag}');
         INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES
           ('{author}', '{ws}', 'human', 'author', 'author-{short}'),
           ('{agent}', '{ws}', 'agent', 'agent', 'agent-{short}');
         INSERT INTO channel (id, workspace_id, kind, name, created_by)
           VALUES ('{channel}', '{ws}', 'public', 'signals-{short}', '{author}');
         INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ('{channel}', '{ws}', 2);
         INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, body, props)
           VALUES ('{m0}', '{ws}', '{channel}', 1, 0, '{author}', 'summary', '{{\"k\": \"v\"}}'),
                  ('{m1}', '{ws}', '{channel}', 2, 0, '{author}', 'summary', '{{}}');"
    ))
    .execute(su)
    .await
    .expect("seed a workspace");
    Space {
        ws,
        agent,
        messages: [m0, m1],
    }
}

async fn setup(tag: &str) -> (PgPool, PgPool, Space, Space) {
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(2).await;
    let (a, b) = (
        seed(&su, &format!("{tag}-a")).await,
        seed(&su, &format!("{tag}-b")).await,
    );
    (su, momo_app_pool_with_max(2).await, a, b)
}

/// Run `sql` in one transaction — bound to `guc` with `SET LOCAL app.workspace_id` when given —
/// and commit. Rows affected, or the SQLSTATE of the refusal.
async fn run(pool: &PgPool, guc: Option<Uuid>, sql: &str) -> Result<u64, String> {
    let mut tx = pool.begin().await.expect("begin");
    if let Some(ws) = guc {
        sqlx::raw_sql(&format!("SET LOCAL app.workspace_id = '{ws}'"))
            .execute(&mut *tx)
            .await
            .expect("SET LOCAL app.workspace_id");
    }
    match sqlx::raw_sql(sql).execute(&mut *tx).await {
        Ok(done) => {
            tx.commit().await.expect("commit");
            Ok(done.rows_affected())
        }
        Err(sqlx::Error::Database(e)) => Err(e.code().expect("SQLSTATE").to_string()),
        Err(e) => panic!("unexpected error: {e}"),
    }
}

fn insert(ws: Uuid, signal: Uuid, message: Uuid, agent: Option<Uuid>) -> String {
    let agent = agent.map_or("NULL".to_string(), |id| format!("'{id}'"));
    format!(
        "INSERT INTO signal_state (workspace_id, signal_id, message_id, agent_member_id) \
         VALUES ('{ws}', '{signal}', '{message}', {agent})"
    )
}

type Row = (String, Option<Uuid>, Option<Uuid>, Option<i32>);

/// The one row a signal id + `workspace_id` finds, read as the superuser.
async fn row_of(su: &PgPool, ws: Uuid, signal: Uuid) -> Row {
    sqlx::query_as(
        "SELECT status, agent_member_id, work_item_id, pr_number FROM signal_state \
          WHERE workspace_id = $1 AND signal_id = $2",
    )
    .bind(ws)
    .bind(signal)
    .fetch_one(su)
    .await
    .expect("exactly one row")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn one_row_per_signal_linked_only_inside_its_workspace() {
    let _guard = test_lock().await;
    let (su, app, a, b) = setup("sig-link").await;
    let (s1, s2, [m0, m1]) = (Uuid::new_v4(), Uuid::new_v4(), a.messages);
    let app = &app;
    let in_a = |sql: String| async move { run(app, Some(a.ws), &sql).await };
    assert_eq!(in_a(insert(a.ws, s1, m0, None)).await, Ok(1));
    assert_eq!(
        row_of(&su, a.ws, s1).await,
        ("received".into(), None, None, None)
    );
    #[rustfmt::skip]
    let refused = [
        (insert(a.ws, s1, m1, None), "23505", "the same signal id twice"),
        (insert(a.ws, s2, m0, None), "23505", "a second state for one message"),
        (insert(a.ws, s2, b.messages[0], None), "23503", "a message of another workspace"),
        (insert(a.ws, s2, m1, Some(b.agent)), "23503", "an agent of another workspace"),
    ];
    for (sql, code, why) in refused {
        assert_eq!(in_a(sql).await, Err(code.to_string()), "{why}");
    }
    assert_eq!(in_a(insert(a.ws, s2, m1, Some(a.agent))).await, Ok(1));
    assert_eq!(row_of(&su, a.ws, s2).await.1, Some(a.agent), "own agent");
    // The composite FK holds on its own, with RLS out of the way (superuser).
    let su_insert = insert(a.ws, Uuid::new_v4(), b.messages[1], None);
    assert_eq!(run(&su, None, &su_insert).await, Err("23503".into()));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn every_d5_status_is_stored_and_an_unlisted_one_is_refused() {
    let _guard = test_lock().await;
    let (su, app, a, _) = setup("sig-status").await;
    let (ws, signal) = (a.ws, Uuid::new_v4());
    let app = &app;
    let in_a = |sql: String| async move { run(app, Some(ws), &sql).await };
    let status = || async { row_of(&su, ws, signal).await.0 };
    assert_eq!(in_a(insert(ws, signal, a.messages[0], None)).await, Ok(1));
    let message = || {
        sqlx::query_as::<_, (Option<String>, String, String, bool)>(
            "SELECT body, props::text, state::text, edited_at IS NULL FROM message WHERE id = $1",
        )
        .bind(a.messages[0])
        .fetch_one(&su)
    };
    let before = message().await.expect("message before");
    let set =
        |to: &str| format!("UPDATE signal_state SET status = '{to}' WHERE signal_id = '{signal}'");
    assert_eq!(in_a(set("triaging")).await, Ok(1));
    assert_eq!(status().await, "triaging");
    assert_eq!(
        message().await.expect("message after"),
        before,
        "message unchanged"
    );
    for to in D5 {
        assert_eq!(in_a(set(to)).await, Ok(1), "{to}");
        assert_eq!(status().await, to);
    }
    assert_eq!(in_a(set("closed")).await, Err("23514".into()), "outside D5");
    assert_eq!(status().await, "failed");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn another_workspace_reads_and_writes_zero_rows_and_cannot_insert_across() {
    let _guard = test_lock().await;
    let (su, app, a, b) = setup("sig-rls").await;
    let signal = Uuid::new_v4();
    let app = &app;
    let in_a = |sql: String| async move { run(app, Some(a.ws), &sql).await };
    assert_eq!(in_a(insert(a.ws, signal, a.messages[0], None)).await, Ok(1));
    let read = format!("SELECT 1 FROM signal_state WHERE signal_id = '{signal}'");
    let update = format!("UPDATE signal_state SET status = 'failed' WHERE signal_id = '{signal}'");
    let delete = format!("DELETE FROM signal_state WHERE signal_id = '{signal}'");
    assert_eq!(in_a(read.clone()).await, Ok(1), "its own workspace sees it");
    for guc in [Some(b.ws), None] {
        for sql in [&read, &update, &delete] {
            assert_eq!(run(app, guc, sql).await, Ok(0), "{sql} under {guc:?}");
        }
    }
    assert_eq!(row_of(&su, a.ws, signal).await.0, "received", "untouched");
    let across = insert(b.ws, Uuid::new_v4(), b.messages[0], None);
    assert_eq!(in_a(across).await, Err("42501".into()), "cross insert");
    let catalog: (bool, bool, Vec<String>, Vec<String>) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity, \
                ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1), \
                ARRAY(SELECT confrelid::regclass::text FROM pg_constraint f, pg_attribute w \
                       WHERE f.conrelid = c.oid AND f.contype = 'f' AND cardinality(f.conkey) = 2 \
                         AND w.attrelid = c.oid AND w.attname = 'workspace_id' \
                         AND w.attnum = ANY (f.conkey) ORDER BY 1) \
           FROM pg_class c WHERE c.oid = 'public.signal_state'::regclass",
    )
    .fetch_one(&su)
    .await
    .expect("catalog");
    let fks = ["member", "message", "work_item"]
        .map(String::from)
        .to_vec();
    assert_eq!(catalog, (true, true, vec!["ws_isolation".to_string()], fks));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_bypassrls_runtime_roles_can_neither_read_nor_write_it() {
    let _guard = test_lock().await;
    let (_su, app, a, _) = setup("sig-roles").await;
    let signal = Uuid::new_v4();
    assert_eq!(
        run(&app, Some(a.ws), &insert(a.ws, signal, a.messages[0], None)).await,
        Ok(1)
    );
    let read = format!("SELECT 1 FROM signal_state WHERE signal_id = '{signal}'");
    let write = insert(a.ws, Uuid::new_v4(), a.messages[1], None);
    #[rustfmt::skip]
    let roles = [
        ("momo_relay", momo_relay_password()), ("momo_worker", momo_worker_password()),
        ("momo_notifier", momo_notifier_password()),
    ];
    for (role, password) in roles {
        let pool = role_pool_with_max(role, &password, 1).await;
        for sql in [&read, &write] {
            assert_eq!(
                run(&pool, Some(a.ws), sql).await,
                Err("42501".into()),
                "{role}: {sql}"
            );
        }
    }
    assert_eq!(
        run(&app, Some(a.ws), &read).await,
        Ok(1),
        "momo_app keeps its access"
    );
}
