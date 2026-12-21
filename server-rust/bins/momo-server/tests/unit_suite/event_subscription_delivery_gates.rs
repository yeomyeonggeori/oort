//! #6746 security review r1 M1 — the delivery log's role lockdown is one text in three places.
//!
//! `event-subscription-delivery-lockdown` must be byte-for-byte identical in the migration that
//! creates `event_subscription_delivery`, `bootstrap_roles.sql` and `bootstrap_runtime_roles.sql`,
//! and in the two bootstrap files it must run after every ALL TABLES grant and default privilege,
//! or the broad grant lands after it and wins. The privileges it leaves are measured against a
//! real database by `prod_role_conformance_pg` and `webhook_delivery_ops_pg`.

use std::path::PathBuf;

#[test]
fn event_subscription_delivery_lockdown_is_one_text_after_every_broad_grant() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let begin = "-- BEGIN event-subscription-delivery-lockdown";
    let end = "-- END event-subscription-delivery-lockdown";

    let extract = |relative: &str| -> String {
        let text = std::fs::read_to_string(repo_root.join(relative))
            .unwrap_or_else(|e| panic!("read {relative}: {e}"));
        assert_eq!(
            text.matches(begin).count(),
            1,
            "{relative}: expected exactly one `{begin}`"
        );
        assert_eq!(
            text.matches(end).count(),
            1,
            "{relative}: expected exactly one `{end}`"
        );
        let start = text.find(begin).unwrap();
        let stop = text[start..].find(end).unwrap() + start + end.len();
        if let Some(last_all_tables) = text.rfind("ON ALL TABLES IN SCHEMA public") {
            assert!(
                start > last_all_tables,
                "{relative}: the lockdown must appear after every ALL TABLES grant"
            );
        }
        if let Some(last_default_priv) = text.rfind("ALTER DEFAULT PRIVILEGES") {
            assert!(
                start > last_default_priv,
                "{relative}: the lockdown must appear after ALTER DEFAULT PRIVILEGES"
            );
        }
        text[start..stop].to_string()
    };

    // The migration's number is assigned at landing; find it by name.
    let migration = std::fs::read_dir(repo_root.join("server/Migrations"))
        .expect("read server/Migrations")
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with("_event_subscription_delivery.sql"))
        .collect::<Vec<_>>();
    assert_eq!(
        migration.len(),
        1,
        "exactly one *_event_subscription_delivery.sql migration: {migration:?}"
    );

    let from_migration = extract(&format!("server/Migrations/{}", migration[0]));
    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "the lockdown must be identical in bootstrap_roles.sql and bootstrap_runtime_roles.sql"
    );
    assert_eq!(
        from_migration, prod,
        "the lockdown must be identical in the migration and bootstrap_runtime_roles.sql"
    );
    for needle in [
        "'event_subscription_delivery'",
        "r = 'momo_app' THEN ARRAY['SELECT', 'INSERT']",
        "r = 'momo_relay' THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']",
        "'momo_worker'",
        "'momo_notifier'",
        "'momo_platform_admin'",
        "'momo_helper_read'",
        "'momo_memory'",
        "REVOKE ALL ON TABLE public.%I FROM PUBLIC",
        "RAISE EXCEPTION",
    ] {
        assert!(prod.contains(needle), "the lockdown lost `{needle}`");
    }
}
