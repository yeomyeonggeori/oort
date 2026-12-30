//! #8097 / ADR-0249 D1, R2. Use an isolated, migrated PG18 superuser DATABASE_URL.
//! The settings race uses two real transactions and observes the blocker before releasing it.
//! The registration fixture enables the switch only inside a transaction or disposable database.

use momo_db::{sqlx, PgConnection, PgPool};
use momo_test_support::{superuser_pool_with_max, test_lock};
use uuid::Uuid;

async fn exec(conn: &mut PgConnection, statement: &str) {
    sqlx::raw_sql(statement)
        .execute(conn)
        .await
        .unwrap_or_else(|e| panic!("{statement}: {e}"));
}

async fn denied(conn: &mut PgConnection, statement: &str, code: &str, detail: &str) {
    exec(conn, "SAVEPOINT before_write").await;
    let err = sqlx::raw_sql(statement)
        .execute(&mut *conn)
        .await
        .expect_err(statement);
    let db = err.as_database_error().unwrap();
    assert_eq!(db.code().as_deref(), Some(code), "{statement}: {err}");
    assert!(db.message().contains(detail), "{statement}: {err}");
    exec(conn, "ROLLBACK TO before_write; RELEASE before_write").await;
}

struct Seat {
    ws: Uuid,
    actor: Uuid,
    id: Uuid,
    request: Uuid,
}

impl Seat {
    async fn seed(conn: &mut PgConnection) -> Self {
        let ws = Uuid::new_v4();
        let actor = Uuid::new_v4();
        exec(
            conn,
            &format!(
                "INSERT INTO workspace (id,slug,name) VALUES ('{ws}','{ws}','cometto');
             INSERT INTO member (workspace_id,id,kind,status,display_name,handle)
               VALUES ('{ws}','{actor}','human','active','Owner','owner');
             INSERT INTO workspace_membership(workspace_id,member_id,role)
               VALUES ('{ws}','{actor}','owner')"
            ),
        )
        .await;
        Self {
            ws,
            actor,
            id: Uuid::new_v4(),
            request: Uuid::new_v4(),
        }
    }

    async fn bind(&self, conn: &mut PgConnection) {
        exec(
            conn,
            &format!(
                "SET LOCAL ROLE momo_app; SET LOCAL app.workspace_id = '{}';
             SET LOCAL app.requester_member_id = '{}'; SET LOCAL lock_timeout = '5s'",
                self.ws, self.actor
            ),
        )
        .await;
    }

    fn register(&self) -> String {
        format!(
            "SELECT momo_cometto_private.register('{}','{}','{}',decode(repeat('ab',32),'hex'),1,
             'Scout','scout','Review','review','Reviews releases','#123abc')",
            self.ws, self.id, self.request
        )
    }

    fn make_default(&self, id: Uuid) -> String {
        format!("UPDATE workspace SET settings=settings || jsonb_build_object('team_ai_agent_member_id','{id}') WHERE id='{}'", self.ws)
    }
}

#[tokio::test]
#[ignore = "isolated migrated PG18"]
async fn registration_is_atomic_tenant_bound_and_preserves_ordinary_agents() {
    let _guard = test_lock().await;
    let pool = superuser_pool_with_max(1).await;
    let mut tx = pool.begin().await.unwrap();
    let seat = Seat::seed(&mut tx).await;
    let Seat { ws, actor, id, .. } = seat;
    let register = seat.register();
    seat.bind(&mut tx).await;
    let switches: Vec<(bool, i64)> =
        sqlx::query_as("SELECT * FROM momo_cometto_private.operation()")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    assert_eq!(switches, [(false, 1)]);
    denied(&mut tx, &register, "42501", "unavailable").await;
    denied(
        &mut tx,
        "UPDATE cometto_operation SET enabled=true",
        "42501",
        "",
    )
    .await;
    exec(
        &mut tx,
        "RESET ROLE; UPDATE cometto_operation SET enabled=true; SET LOCAL ROLE momo_app",
    )
    .await;
    denied(
        &mut tx,
        &register.replace("'hex'),1", "'hex'),2"),
        "42501",
        "unavailable",
    )
    .await;
    exec(&mut tx, "SET LOCAL app.requester_member_id = ''").await;
    denied(&mut tx, &register, "42501", "unavailable").await;
    seat.bind(&mut tx).await;
    exec(
        &mut tx,
        &format!("UPDATE workspace_membership SET role='member' WHERE member_id='{actor}'"),
    )
    .await;
    denied(&mut tx, &register, "42501", "administrator").await;
    exec(
        &mut tx,
        &format!("UPDATE workspace_membership SET role='admin' WHERE member_id='{actor}'"),
    )
    .await;
    for change in ["'Bad key'", "repeat('x',49)"] {
        denied(
            &mut tx,
            &register.replace("'review'", change),
            "23514",
            "role_key",
        )
        .await;
    }
    // Retrying the same member id after a late CHECK failure proves the earlier inserts rolled back.
    for _ in 0..2 {
        let got: Uuid = sqlx::query_scalar(&register)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert_eq!(got, id);
    }
    denied(
        &mut tx,
        &register.replace("'ab'", "'cd'"),
        "23505",
        "request changed",
    )
    .await;
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM dedicated_cometto d JOIN agent a USING(workspace_id,member_id)
         JOIN member m ON m.id=a.member_id AND m.workspace_id=a.workspace_id
         JOIN workspace_membership wm ON wm.workspace_id=m.workspace_id AND wm.member_id=m.id
         JOIN agent_profile p ON p.workspace_id=m.workspace_id AND p.agent_member_id=m.id
         JOIN team_agent_lifecycle l ON l.workspace_id=m.workspace_id AND l.agent_member_id=m.id
         WHERE m.kind='agent' AND a.classification='team' AND a.classification_status='classified'
         AND a.owner_human_id IS NULL AND a.co_managing_owner_id IS NULL AND wm.role='member'
         AND a.registered_by_member_id=d.registered_by_member_id AND a.model_source='instance_default'
         AND p.instructions='Review' AND p.version=1 AND NOT p.paused AND l.state='active'"
    ).fetch_one(&mut *tx).await.unwrap();
    assert_eq!(count, 1);
    denied(&mut tx, &seat.make_default(id), "23514", "overlap").await;
    // The memory functions trim the setting before comparing it, so surrounding space is no way round.
    denied(
        &mut tx,
        &format!(
            "UPDATE workspace SET settings=settings || jsonb_build_object('team_ai_agent_member_id',E' {id}\\n') WHERE id='{}'",
            seat.ws
        ),
        "23514",
        "overlap",
    )
    .await;
    let basic = Uuid::new_v4();
    let team = Uuid::new_v4();
    for (other, name) in [(basic, "cometto"), (team, "ordinary")] {
        exec(
            &mut tx,
            &format!(
                "INSERT INTO member(workspace_id,id,kind,status,display_name,handle)
          VALUES ('{ws}','{other}','agent','active','{name}','{name}')"
            ),
        )
        .await;
        let create = format!(
            "INSERT INTO agent(workspace_id,member_id,model,base_url,model_source,classification,
               classification_status,classification_source,registered_by_member_id,classified_at,owner_human_id,co_managing_owner_id)
             VALUES ('{ws}','{other}','team-ai-default','https://team-ai.invalid/v1','instance_default',
               'team','classified','team_registration','{actor}',now(),'{actor}','{actor}')");
        denied(
            &mut tx,
            &create.replace(&format!("now(),'{actor}','{actor}'"), "now(),NULL,NULL"),
            "23514",
            "ownerless",
        )
        .await;
        exec(&mut tx, &create).await;
        exec(&mut tx,&format!(
            "UPDATE agent SET co_managing_owner_id=NULL WHERE member_id='{other}';
             INSERT INTO agent_profile(workspace_id,agent_member_id,instructions,updated_by)
               SELECT workspace_id,'{other}',instructions,updated_by FROM agent_profile WHERE agent_member_id='{id}';
             UPDATE agent_profile SET paused=true WHERE agent_member_id='{other}'")).await;
        denied(
            &mut tx,
            &format!("UPDATE agent SET owner_human_id=NULL WHERE member_id='{other}'"),
            "23514",
            "ownerless",
        )
        .await;
        denied(&mut tx,&format!("INSERT INTO dedicated_cometto
              SELECT workspace_id,'{other}',role_key,introduction,background_color,role_version,
                     registered_by_member_id,gen_random_uuid(),content_hash,NULL FROM dedicated_cometto"),
               "23514","registration required").await;
        exec(&mut tx, &seat.make_default(other)).await;
    }
    exec(&mut tx, &seat.make_default(basic)).await;
    // A valid ordinary bearer can still be issued, but cannot be moved to this identity.
    exec(
        &mut tx,
        &format!(
            "INSERT INTO token(workspace_id,actor_member_id,kind,token_hash)
          VALUES ('{ws}','{team}','agent_bearer',gen_random_bytes(32))"
        ),
    )
    .await;
    denied(
        &mut tx,
        &format!("UPDATE token SET actor_member_id='{id}' WHERE actor_member_id='{team}'"),
        "23514",
        "ineligible external",
    )
    .await;
    denied(
        &mut tx,
        "UPDATE dedicated_cometto SET introduction='Changed without version'",
        "23514",
        "stale",
    )
    .await;
    exec(
        &mut tx,
        "UPDATE dedicated_cometto SET introduction='New', role_version=2",
    )
    .await;
    denied(
        &mut tx,
        "UPDATE dedicated_cometto SET request_id=gen_random_uuid()",
        "42501",
        "",
    )
    .await;
    denied(&mut tx, "DELETE FROM dedicated_cometto", "42501", "").await;
    let members: Vec<Uuid> = sqlx::query_scalar("SELECT member_id FROM dedicated_cometto")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert_eq!(members, [id]);
    let lock = format!("SELECT momo_cometto_private.lock_role('{ws}','{id}',2)");
    denied(&mut tx, &lock, "42501", "").await;
    exec(&mut tx, "SET LOCAL ROLE momo_worker").await;
    denied(&mut tx, &lock, "42501", "").await;
    denied(
        &mut tx,
        "UPDATE dedicated_cometto SET role_version=3",
        "42501",
        "",
    )
    .await;
    for scope in [Uuid::new_v4().to_string(), String::new(), ws.to_string()] {
        exec(
            &mut tx,
            &format!("SET LOCAL ROLE momo_app; SET LOCAL app.workspace_id='{scope}'"),
        )
        .await;
        let here = scope == ws.to_string();
        let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM dedicated_cometto")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert_eq!(rows, i64::from(here));
        if !here {
            denied(&mut tx, &register, "42501", "unavailable").await;
        }
        exec(
            &mut tx,
            "SET LOCAL ROLE momo_cometto_worker; SELECT * FROM momo_cometto_private.operation()",
        )
        .await;
        denied(&mut tx, "SELECT * FROM dedicated_cometto", "42501", "").await;
        denied(&mut tx, &register, "42501", "").await;
        let ok: bool = sqlx::query_scalar(&lock).fetch_one(&mut *tx).await.unwrap();
        assert_eq!(ok, here);
    }
    exec(
        &mut tx,
        "SET LOCAL ROLE momo_app; UPDATE dedicated_cometto SET retired_at=now()",
    )
    .await;
    denied(
        &mut tx,
        "UPDATE dedicated_cometto SET retired_at=NULL",
        "23514",
        "retired",
    )
    .await;
    tx.rollback().await.unwrap();
}

#[tokio::test]
#[ignore = "isolated migrated PG18"]
async fn confirming_an_ownerless_agent_and_losing_its_co_manager_do_not_make_it_dedicated() {
    let _guard = test_lock().await;
    let pool = superuser_pool_with_max(1).await;
    let mut tx = pool.begin().await.unwrap();
    let seat = Seat::seed(&mut tx).await;
    let Seat { ws, id, .. } = seat;
    let manager = Uuid::new_v4();
    seat.bind(&mut tx).await;
    exec(&mut tx, &format!(
        "INSERT INTO member(workspace_id,id,kind,status,display_name,handle) VALUES
           ('{ws}','{id}','agent','active','Legacy','legacy'),
           ('{ws}','{manager}','human','active','Manager','manager');
         INSERT INTO workspace_membership(workspace_id,member_id,role) VALUES ('{ws}','{manager}','member');
         INSERT INTO agent(workspace_id,member_id,model,base_url,classification_status,classification_pending_reason)
           VALUES ('{ws}','{id}','legacy','https://legacy.invalid','pending','missing_owner');
         UPDATE agent SET classification='team',classification_status='classified',
           classification_source='legacy_team_registration',classification_pending_reason=NULL,
           classified_at=now(),co_managing_owner_id=NULL WHERE member_id='{id}';
         UPDATE agent SET co_managing_owner_id='{manager}' WHERE member_id='{id}';
         RESET ROLE; DELETE FROM member WHERE id='{manager}'; SET LOCAL ROLE momo_app"
    )).await;
    let ordinary: bool = sqlx::query_scalar(
        "SELECT classification='team' AND owner_human_id IS NULL AND co_managing_owner_id IS NULL
           AND NOT EXISTS (SELECT FROM dedicated_cometto WHERE workspace_id=$1 AND member_id=$2)
         FROM agent WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(ws)
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert!(ordinary);
    tx.rollback().await.unwrap();
}

#[tokio::test]
#[ignore = "isolated migrated PG18"]
async fn dedicated_identity_cannot_acquire_an_owner_or_external_connection() {
    let _guard = test_lock().await;
    let pool = superuser_pool_with_max(1).await;
    let mut tx = pool.begin().await.unwrap();
    let seat = Seat::seed(&mut tx).await;
    let Seat { ws, actor, id, .. } = seat;
    exec(&mut tx, "UPDATE cometto_operation SET enabled=true").await;
    seat.bind(&mut tx).await;
    exec(&mut tx, &seat.register()).await;
    for change in [
        format!("classification='personal', owner_human_id='{actor}'"),
        format!("owner_human_id='{actor}'"),
        format!("co_managing_owner_id='{actor}'"),
        format!("owner_human_id='{actor}',uses_owner_key=true,invocation_scope='owner_only'"),
        format!(
            "owner_human_id='{actor}',subscription_harness='codex',invocation_scope='owner_only'"
        ),
        "model_source='agent'".into(),
        "registered_by_member_id=NULL".into(),
        "classification_source='legacy_team_registration'".into(),
        "model='different-model'".into(),
        "base_url='https://different.invalid/v1'".into(),
        "config=jsonb_build_object('execution_mode','hosted_dial_in')".into(),
    ] {
        denied(
            &mut tx,
            &format!("UPDATE agent SET {change} WHERE member_id='{id}'"),
            "23514",
            "identity is fixed",
        )
        .await;
    }
    denied(
        &mut tx,
        &format!("UPDATE member SET kind='human' WHERE id='{id}'"),
        "23514",
        "remain an agent",
    )
    .await;
    // Some of these writes normally come from a different runtime role. Exercise the
    // trigger even with table privileges and BYPASSRLS, before unrelated NOT NULL checks.
    exec(&mut tx, "RESET ROLE; SET LOCAL app.workspace_id=''").await;
    let other_ws = Seat::seed(&mut tx).await.ws;
    for (table, key) in [
        ("hosted_agent_connection", "agent_member_id"),
        ("hosted_oauth_authorization_request", "agent_member_id"),
        ("agent_card_registration", "agent_member_id"),
        ("agent_upload_token", "agent_member_id"),
        ("hosted_channel_call_policy", "agent_member_id"),
        ("hosted_seat_request", "agent_member_id"),
        ("hosted_teammate_forward", "agent_member_id"),
        ("agent_provider_pin", "agent_member_id"),
        ("team_subscription_turn", "agent_member_id"),
        ("agent_subscription_fee", "agent_member_id"),
        ("shared_runner_profile", "agent_member_id"),
        ("agent_teammate_call", "agent_member_id"),
        ("agent_ownership_transition", "agent_member_id"),
        ("signal_state", "agent_member_id"),
        ("webhook_installation", "assigned_agent_id"),
        ("webhook_installation", "execution_site_confirmed_agent_id"),
        ("webhook_installation", "author_member_id"),
        ("webhook_installation", "assignee_member_id"),
        ("webhook_installation", "pending_assignee_member_id"),
        ("token", "actor_member_id"),
        ("token", "subject_member_id"),
        ("credential_claim", "member_id"),
        ("personal_provider_link", "owner_member_id"),
    ] {
        denied(
            &mut tx,
            &format!("INSERT INTO {table}(workspace_id,{key}) VALUES ('{ws}','{id}')"),
            "23514",
            "ineligible external",
        )
        .await;
        denied(
            &mut tx,
            &format!("INSERT INTO {table}(workspace_id,{key}) VALUES ('{other_ws}','{id}')"),
            "23503",
            "member unavailable",
        )
        .await;
    }
    denied(
        &mut tx,
        &format!(
            "INSERT INTO dm_agent_admission(workspace_id,agent_member_id,connection_id)
        VALUES ('{ws}','{id}',gen_random_uuid())"
        ),
        "23514",
        "ineligible external",
    )
    .await;
    tx.rollback().await.unwrap();
}

async fn race(pool: &PgPool, registration_first: bool) {
    let seat = Seat::seed(&mut pool.acquire().await.unwrap()).await;
    let mut first = pool.begin().await.unwrap();
    let mut second = pool.begin().await.unwrap();
    let register = seat.register();
    let default = seat.make_default(seat.id);
    let (winner, waiter) = if registration_first {
        exec(&mut first, "UPDATE cometto_operation SET enabled=true").await;
        (register, default)
    } else {
        exec(&mut second, "UPDATE cometto_operation SET enabled=true").await;
        (default, register)
    };
    seat.bind(&mut first).await;
    seat.bind(&mut second).await;
    exec(&mut first, &winner).await;
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *second)
        .await
        .unwrap();
    let attempt = async {
        let result = sqlx::query(&waiter).execute(&mut *second).await;
        second.rollback().await.unwrap();
        result
    };
    let release = async {
        // Observe a real lock wait. Never infer serialization from which task won a sleep.
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let blocked: bool =
                    sqlx::query_scalar("SELECT pg_backend_pid() = ANY(pg_blocking_pids($1))")
                        .bind(pid)
                        .fetch_one(&mut *first)
                        .await
                        .unwrap();
                if blocked {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the second writer must wait for the workspace lock");
        if registration_first {
            exec(
                &mut first,
                "RESET ROLE; UPDATE cometto_operation SET enabled=false",
            )
            .await;
        } else {
            // A settings writer must still be able to take the alias lock while
            // registration waits for its workspace row.
            let available: bool = sqlx::query_scalar(
                "SELECT pg_try_advisory_xact_lock(hashtextextended('team-ai-alias:' || $1::text, 0))",
            )
            .bind(seat.ws.to_string())
            .fetch_one(&mut *first)
            .await
            .unwrap();
            assert!(available, "registration locked aliases before settings");
        }
        first.commit().await.unwrap();
    };
    let (result, ()) = tokio::join!(attempt, release);
    let err = result.expect_err("the second writer must reject the overlap");
    assert_eq!(
        err.as_database_error().unwrap().code().as_deref(),
        Some("23514"),
        "{err}"
    );
    assert!(err.to_string().contains("default and dedicated overlap"));
    let state: (bool, bool) = sqlx::query_as(
        "SELECT EXISTS(SELECT FROM dedicated_cometto WHERE workspace_id=$1 AND member_id=$2),
          coalesce(settings->>'team_ai_agent_member_id' = $2::uuid::text,false) FROM workspace WHERE id=$1"
    ).bind(seat.ws).bind(seat.id).fetch_one(pool).await.unwrap();
    assert_eq!(state, (registration_first, !registration_first));
    sqlx::query("DELETE FROM workspace WHERE id=$1")
        .bind(seat.ws)
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "isolated migrated PG18"]
async fn settings_and_registration_serialize_in_both_orders() {
    let _guard = test_lock().await;
    let pool = superuser_pool_with_max(2).await;
    race(&pool, true).await;
    race(&pool, false).await;
}

#[tokio::test]
#[ignore = "isolated migrated PG18"]
async fn worker_shared_locks_hold_both_versions_until_transaction_end() {
    let _guard = test_lock().await;
    let pool = superuser_pool_with_max(2).await;
    let mut setup = pool.begin().await.unwrap();
    let seat = Seat::seed(&mut setup).await;
    let Seat { ws, id, .. } = seat;
    exec(&mut setup, "UPDATE cometto_operation SET enabled=true").await;
    seat.bind(&mut setup).await;
    exec(&mut setup, &seat.register()).await;
    exec(
        &mut setup,
        "RESET ROLE; UPDATE cometto_operation SET enabled=false",
    )
    .await;
    setup.commit().await.unwrap();

    // Neither session owns the setup writes. Two readers can share each row,
    // but neither version may change until the other reader finishes.
    let mut reader = pool.begin().await.unwrap();
    let mut writer = pool.begin().await.unwrap();
    for tx in [&mut reader, &mut writer] {
        seat.bind(tx).await;
        exec(
            tx,
            "SET LOCAL ROLE momo_cometto_worker; SET LOCAL lock_timeout='250ms'",
        )
        .await;
        let locked: bool = sqlx::query_scalar(
            "SELECT momo_cometto_private.lock_role($1,$2,1) FROM momo_cometto_private.operation()",
        )
        .bind(ws)
        .bind(id)
        .fetch_one(&mut **tx)
        .await
        .unwrap();
        assert!(locked);
    }
    exec(&mut writer, "RESET ROLE").await;
    let updates = [
        "UPDATE cometto_operation SET operation_version=2".to_owned(),
        format!("UPDATE dedicated_cometto SET role_version=2 WHERE workspace_id='{ws}' AND member_id='{id}'"),
    ];
    for update in &updates {
        denied(&mut writer, update, "55P03", "").await;
    }
    reader.commit().await.unwrap();
    for update in &updates {
        let result = sqlx::query(update).execute(&mut *writer).await.unwrap();
        assert_eq!(result.rows_affected(), 1);
    }
    writer.rollback().await.unwrap();
    sqlx::query("DELETE FROM workspace WHERE id=$1")
        .bind(ws)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "isolated migrated PG18"]
async fn installed_role_matrix() {
    let _guard = test_lock().await;
    let pool = superuser_pool_with_max(1).await;
    let roles: Vec<String> = sqlx::query_scalar(
        "SELECT rolname::text FROM pg_roles WHERE (starts_with(rolname,'momo_') OR rolname='mem_definer')
         AND rolname <> 'momo_cometto_definer' UNION ALL SELECT 'public'"
    ).fetch_all(&pool).await.unwrap();
    for required in [
        "momo_app",
        "momo_worker",
        "momo_relay",
        "momo_notifier",
        "momo_cometto_worker",
        "momo_helper_read",
        "momo_memory",
    ] {
        assert!(roles.iter().any(|r| r == required), "{required}");
    }
    for role in roles {
        let mut expected = Vec::new();
        if role == "momo_app" {
            expected.extend(
                [
                    "dedicated_cometto:INSERT",
                    "dedicated_cometto:SELECT",
                    "execute:operation",
                    "execute:register",
                ]
                .map(String::from),
            );
        } else if role == "momo_cometto_worker" {
            expected.extend(["execute:lock_role", "execute:operation"].map(String::from));
        }
        let grants: Vec<String> = sqlx::query_scalar(
            "SELECT t||':'||p FROM unnest(ARRAY['dedicated_cometto','cometto_operation']) t,
               unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p
             WHERE has_table_privilege($1,t,p)
             UNION ALL SELECT 'execute:'||proname FROM pg_proc
               WHERE pronamespace='momo_cometto_private'::regnamespace AND has_function_privilege($1,oid,'EXECUTE')
             ORDER BY 1"
        ).bind(&role).fetch_all(&pool).await.unwrap();
        assert_eq!(grants, expected, "{role}");
        let columns: Vec<String> = sqlx::query_scalar(
            "SELECT attname::text||':'||p FROM pg_attribute,
               unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p
             WHERE attrelid IN ('dedicated_cometto'::regclass,'cometto_operation'::regclass)
               AND attnum>0 AND NOT attisdropped AND NOT has_table_privilege($1,attrelid,p)
               AND has_column_privilege($1,attrelid,attnum,p) ORDER BY 1",
        )
        .bind(&role)
        .fetch_all(&pool)
        .await
        .unwrap();
        let expected: &[&str] = if role == "momo_app" {
            &[
                "background_color:UPDATE",
                "introduction:UPDATE",
                "retired_at:UPDATE",
                "role_key:UPDATE",
                "role_version:UPDATE",
            ]
        } else {
            &[]
        };
        assert_eq!(columns, expected, "{role}");
    }
    let roles_ok: bool = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM pg_roles WHERE rolname IN ('momo_cometto_worker','momo_cometto_definer')
                   AND NOT (rolsuper OR rolbypassrls OR rolcanlogin)) = 2
            AND (SELECT count(*) = 1 AND bool_and(member='momo_worker'::regrole AND roleid='momo_cometto_worker'::regrole
                      AND set_option AND NOT inherit_option AND NOT admin_option)
                 FROM pg_auth_members WHERE roleid IN ('momo_cometto_worker'::regrole,'momo_cometto_definer'::regrole)
                    OR member IN ('momo_cometto_worker'::regrole,'momo_cometto_definer'::regrole))
            AND (SELECT bool_and(proowner='momo_cometto_definer'::regrole AND proconfig[1]='search_path=pg_catalog, pg_temp')
                 FROM pg_proc WHERE pronamespace='momo_cometto_private'::regnamespace)"
    ).fetch_one(&pool).await.unwrap();
    assert!(roles_ok);
}
