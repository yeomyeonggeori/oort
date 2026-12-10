//! #6760 — static gates for the personal external connection's teammate-call lockdown
//! (ADR-0162 증보 13 · ADR-0229 R87 ~ R92). The migration file itself is numbered by the
//! integrator; these gates hold the two bootstrap copies and the RLS checklist.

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
/// and `scripts/verify_rls.sh` lists the three new tenant tables in its RLS/FORCE checklist.
#[test]
fn teammate_call_lockdown_matches_across_both_bootstrap_files_and_verify_rls_lists_the_tables() {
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

    let verify_rls =
        std::fs::read_to_string(root.join("scripts/verify_rls.sh")).expect("read verify_rls.sh");
    for table in [
        "'hosted_channel_call_policy'",
        "'hosted_teammate_forward'",
        "'hosted_seat_request'",
    ] {
        assert!(
            verify_rls.contains(table),
            "scripts/verify_rls.sh must list {table} in its RLS/FORCE checklist"
        );
    }
}
