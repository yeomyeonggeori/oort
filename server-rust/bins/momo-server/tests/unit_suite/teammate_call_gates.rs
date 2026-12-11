//! #6760 — static gates for the personal external connection's teammate-call lockdown
//! (ADR-0162 증보 13 · ADR-0229 R87 ~ R92). The migration number is checked from the migrations
//! folder; these gates hold the two bootstrap copies and the catalog-read RLS and lockdown lists.

use std::path::PathBuf;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("bins/")
        .parent()
        .expect("server-rust/")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

/// The lockdown block is byte-identical in both bootstrap files, sits after the broad ALL TABLES
/// grant (so its REVOKE wins), grants the two cross-tenant roles SELECT on the policy table only,
/// and the three new tenant tables are inside what `scripts/verify_rls.sh` and the role-conformance
/// test read from the catalog (#6811).
#[test]
fn teammate_call_lockdown_is_identical_and_the_catalog_gates_cover_the_tables() {
    let root = repo_root();
    let roles = std::fs::read_to_string(root.join("infra/rust/sql/bootstrap_roles.sql"))
        .expect("read bootstrap_roles.sql");
    let runtime = std::fs::read_to_string(root.join("infra/rust/sql/bootstrap_runtime_roles.sql"))
        .expect("read bootstrap_runtime_roles.sql");
    let begin = "-- BEGIN personal-external-teammate-call-lockdown";
    let end = "-- END personal-external-teammate-call-lockdown";
    let extract = |text: &str, name: &str| -> String {
        let start = text
            .find(begin)
            .unwrap_or_else(|| panic!("{name} missing {begin}"));
        let finish = text[start..]
            .find(end)
            .unwrap_or_else(|| panic!("{name} missing {end}"));
        let all_tables = text
            .rfind("ON ALL TABLES IN SCHEMA public")
            .unwrap_or_else(|| panic!("{name} missing ALL TABLES grant"));
        assert!(
            start > all_tables,
            "{name}: the teammate-call lockdown must appear after ALL TABLES grants"
        );
        text[start..start + finish + end.len()].to_string()
    };
    let block_roles = extract(&roles, "bootstrap_roles.sql");
    let block_runtime = extract(&runtime, "bootstrap_runtime_roles.sql");
    assert_eq!(
        block_roles, block_runtime,
        "the teammate-call lockdown must be byte-identical across both bootstrap files"
    );
    for table in [
        "'hosted_channel_call_policy'",
        "'hosted_teammate_forward'",
        "'hosted_seat_request'",
    ] {
        assert!(block_roles.contains(table), "lockdown misses {table}");
    }
    // The app role gets no DELETE; the two cross-tenant readers get SELECT on the policy table only.
    assert!(block_roles.contains("WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']"));
    assert!(block_roles.contains(
        "WHEN r IN ('momo_worker', 'momo_notifier') AND t = 'hosted_channel_call_policy' THEN ARRAY['SELECT']"
    ));
    assert!(!block_roles.contains("'DELETE']"));
    assert!(!block_roles.contains("CREATE ROLE") && !block_roles.contains("ALTER ROLE"));

    // #6811: scripts/verify_rls.sh measures every public table with a workspace_id column from
    // the catalog, and the role-conformance test reads the tables a lockdown block takes out of
    // the ALL TABLES grant from one file per block. So the three tables are covered when the
    // migration gives each a workspace_id and FORCE, no RLS exception names them, and the
    // block's own file lists them.
    let migration = std::fs::read_dir(root.join("server/Migrations"))
        .expect("read server/Migrations")
        .map(|entry| entry.expect("migration entry").path())
        .find(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with("_personal_external_teammate_call.sql"))
        })
        .expect("the personal_external_teammate_call migration");
    let migration = std::fs::read_to_string(migration).expect("read the migration");
    let exceptions = std::fs::read_to_string(root.join("infra/rust/sql/rls_force_exceptions.txt"))
        .expect("read rls_force_exceptions.txt");
    let lockdown_list = std::fs::read_to_string(root.join(
        "server-rust/bins/momo-notifier/tests/lockdown_tables.d/personal-external-teammate-call-lockdown.txt",
    ))
    .expect("read lockdown_tables.d/personal-external-teammate-call-lockdown.txt");
    for table in [
        "hosted_channel_call_policy",
        "hosted_teammate_forward",
        "hosted_seat_request",
    ] {
        let create = format!("CREATE TABLE {table} (");
        let body = migration
            .split(&create)
            .nth(1)
            .unwrap_or_else(|| panic!("the migration must create {table}"));
        let body = &body[..body.find(");").expect("end of CREATE TABLE")];
        assert!(
            body.lines().any(|line| {
                let line = line.trim_start();
                line.starts_with("workspace_id ") && line.contains("uuid NOT NULL")
            }),
            "{table} needs a workspace_id column so verify_rls.sh measures it"
        );
        assert!(
            migration.contains(&format!("ALTER TABLE {table} FORCE ROW LEVEL SECURITY;")),
            "{table} must be FORCEd"
        );
        assert!(
            !exceptions
                .lines()
                .any(|line| line.split_whitespace().next() == Some(table)),
            "{table} must not be excepted from the RLS/FORCE check"
        );
        assert!(
            lockdown_list.lines().any(|line| line.trim() == table),
            "lockdown_tables.d/personal-external-teammate-call-lockdown.txt must list {table}"
        );
    }
}
