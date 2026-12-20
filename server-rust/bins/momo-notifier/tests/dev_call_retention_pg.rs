//! ADR-0216 D25. Even a workspace with no recent requests is swept.
use momo_notifier::dev_call_retention_sweep::sweep_expired_calls;
use momo_test_support::{ensure_schema_and_roles, role_pool_with_max, test_lock};
use uuid::Uuid;

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#7453)"]
async fn expired_calls_are_removed_only_under_rls_in_each_idle_workspace() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = momo_test_support::superuser_pool_with_max(4).await;
    let notifier = role_pool_with_max("momo_notifier", "momo_notifier_dev_pw", 4).await;
    let app = role_pool_with_max("momo_app", "momo_app_dev_pw", 4).await;
    let workspaces = [Uuid::new_v4(), Uuid::new_v4()];
    let credential = Uuid::new_v4();
    for ws in workspaces {
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(ws)
            .bind(format!("call-{ws}"))
            .execute(&su)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO dev_credential_call (workspace_id, credential_id, name, result, called_at)
             SELECT $1, $2, 'oort_me_read', 'success', now() - interval '720 hours' + delta
             FROM unnest(ARRAY[interval '-1 minute', interval '0', interval '5 minutes']) AS d(delta)",
        ).bind(ws).bind(credential).execute(&su).await.unwrap();
    }
    for query in [
        "SELECT credential_id FROM dev_credential_call LIMIT 1",
        "SELECT name FROM dev_credential_call LIMIT 1",
        "SELECT result FROM dev_credential_call LIMIT 1",
        "DELETE FROM dev_credential_call WHERE false",
    ] {
        let err = sqlx::query(query).execute(&notifier).await.unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().code().as_deref(),
            Some("42501")
        );
    }
    assert!(sweep_expired_calls(&notifier, &su, 500).await.is_err());
    let count = |ws| {
        sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM dev_credential_call WHERE workspace_id = $1 AND credential_id = $2",
    ).bind(ws).bind(credential).fetch_one(&su)
    };
    for ws in workspaces {
        assert_eq!(count(ws).await.unwrap(), 3);
    }
    assert!(sweep_expired_calls(&notifier, &app, 500).await.unwrap() >= 4);
    for ws in workspaces {
        assert_eq!(count(ws).await.unwrap(), 1);
        let fresh: bool = sqlx::query_scalar(
            "SELECT called_at > now() - interval '720 hours' FROM dev_credential_call
             WHERE workspace_id = $1 AND credential_id = $2",
        )
        .bind(ws)
        .bind(credential)
        .fetch_one(&su)
        .await
        .unwrap();
        assert!(fresh);
    }
}
