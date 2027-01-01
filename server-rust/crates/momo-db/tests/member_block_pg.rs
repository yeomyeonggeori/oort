//! #8175 — who blocked whom, in the database (ADR-0241 section 5, migrations 340 and 359): one table that only its person reads, and
//! the functions that answer about it. What the server makes of it is `momo-server:dm_unavailable_pg` and
//! `momo-server:member_blocks_pg`.
//!
//! Needs an isolated pgvector/pg18 superuser DATABASE_URL (--ignored --test-threads=1); applies every migration plus
//! bootstrap_roles.sql itself. Every read a person makes here is a plain SELECT as momo_app, so a zero is the policy's zero.
//!
//! | test | goes red when |
//! |---|---|
//! | a_line_is_read_by_the_person_who_wrote_it | the policy shows it to the other one, to an owner, or to nobody in particular; or lets one be written for somebody else |
//! | the_question_is_answered_the_same_from_either_side | the functions' role loses its policy: whoever was blocked is told that they are not |
//! | outside_its_own_workspace_it_is_an_error | an unbound transaction reads "not blocked" |
//! | it_is_asked_only_where_it_can_read_again | the question is answered from a snapshot that is older than the lock |
//! | a_line_waits_for_the_question_and_the_question_for_the_line | the lock of the two is not taken on one of the sides, or not for the same two |
//! | whom_the_question_is_about | another number of people, somebody else's agent, a team agent or somebody who is away is looked at |
//! | a_line_names_two_people_of_one_workspace | the trigger or a key of the table is dropped |
//! | a_line_goes_with_the_one_who_wrote_it | the two foreign keys change sides |
//! | whoever_keeps_away_is_left_out | one of the four sides of a line is not looked at, a team agent's owner or somebody else is, or one of the three roles hears otherwise |
//! | which_run_posted_a_line_is_said_once_and_by_the_api | another role says it, it is said twice or later, or of a run that is not the author's |
//! | a_run_of_another_workspace_is_an_error_and_an_unknown_one_is_nobody | first_person answers "nobody" where it should refuse |
//! | the_people_question_waits_for_nobody | it takes the lock of the 1:1, or refuses a snapshot |
//! | each_role_holds_exactly_what_is_written_down | a revoke or a grant of member-block-lockdown changes |
//! | the_file_that_closes_it_again_says_what_the_role_files_say | the block changes in the role files and not in close_member_block_grants.sql, or that file does more than the block |
//! | a_role_file_that_does_not_know_the_table_opens_it_and_that_file_closes_it | the file leaves a role with more, or less, than the role files give it |
//! | the_file_for_0_1_56_says_what_the_role_files_say | a block of a table or function made by migrations 351 to 357 changes and close_0_1_56_grants.sql does not |
//! | an_older_role_file_opens_the_tables_of_0_1_56_and_that_file_closes_them | that file leaves a table or a function with other rights than the role files |

use momo_db::member_block::{block_in_tx, my_blocks_in_tx, unblock_in_tx, BlockOutcome};
use momo_db::tenant::REQUEST_HUMAN_MEMBER;
use momo_db::{sqlx, with_tenant_tx, DbError, PgConnection, PgPool};
use momo_test_support::{
    apply_sql_file_at, bootstrap_roles_path, database_url, ensure_schema_and_roles,
    momo_app_pool_with_max, momo_notifier_pool_with_max, momo_relay_pool_with_max,
    momo_worker_pool_with_max, superuser_pool_with_max, test_lock,
};
use uuid::Uuid;

const DM_BLOCKED: &str = "SELECT momo_block_private.dm_blocked($1, $2)";
const WITH_ANY: &str = "SELECT momo_block_private.blocked_with_any($1, $2, $3)";

struct World {
    su: PgPool,
    app: PgPool,
    ws: Uuid,
    owner: Uuid,
    a: Uuid,
    b: Uuid,
    c: Uuid,
    /// A 1:1 of `a` and `b`.
    room: Uuid,
}

async fn exec(pool: &PgPool, sql: &str) {
    sqlx::raw_sql(sql)
        .execute(pool)
        .await
        .unwrap_or_else(|e| panic!("{e}: {sql}"));
}

fn code(error: &DbError) -> String {
    match error {
        DbError::Sqlx(sqlx::Error::Database(error)) => error.code().unwrap_or_default().to_string(),
        other => format!("{other:?}"),
    }
}

impl World {
    async fn new() -> World {
        ensure_schema_and_roles();
        let su = superuser_pool_with_max(4).await;
        let app = momo_app_pool_with_max(6).await;
        let ws = Uuid::new_v4();
        exec(
            &su,
            &format!(
                "INSERT INTO workspace (id, slug, name) VALUES ('{ws}', 'b-{}', 'b')",
                ws.simple()
            ),
        )
        .await;
        let mut world = World {
            su,
            app,
            ws,
            owner: ws,
            a: ws,
            b: ws,
            c: ws,
            room: ws,
        };
        world.owner = world.member("human", "owner").await;
        world.a = world.member("human", "member").await;
        world.b = world.member("human", "member").await;
        world.c = world.member("human", "member").await;
        world.room = world.dm(&[world.a, world.b]).await;
        world
    }

    async fn member(&self, kind: &str, role: &str) -> Uuid {
        let (id, ws) = (Uuid::new_v4(), self.ws);
        exec(&self.su, &format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ('{id}', '{ws}', '{kind}', 'n', 'n-{}'); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{ws}', '{id}', '{role}')",
            id.simple()
        ))
        .await;
        id
    }

    /// An agent and what the table knows about whose it is.
    async fn agent(&self, columns: &str, values: &str) -> Uuid {
        let (id, ws) = (self.member("agent", "member").await, self.ws);
        exec(&self.su, &format!(
            "INSERT INTO agent (member_id, workspace_id, model, base_url{columns}) VALUES ('{id}', '{ws}', 'm', 'https://agent.invalid'{values})"
        ))
        .await;
        id
    }

    async fn dm(&self, seats: &[Uuid]) -> Uuid {
        let (id, ws) = (Uuid::new_v4(), self.ws);
        exec(&self.su, &format!("INSERT INTO channel (id, workspace_id, kind, dm_key) VALUES ('{id}', '{ws}', 'dm', 'b:{id}')")).await;
        for seat in seats {
            exec(&self.su, &format!("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ('{ws}', '{id}', '{seat}')")).await;
        }
        id
    }

    async fn block(&self, who: Uuid, whom: Uuid) -> Result<BlockOutcome, DbError> {
        let ws = self.ws;
        let work = with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move { block_in_tx(conn, ws, who, whom).await })
        });
        REQUEST_HUMAN_MEMBER.scope(who, work).await
    }

    /// The question about `room`, in a transaction of this workspace, by whoever asks.
    async fn shut(&self, pool: &PgPool, room: Uuid) -> bool {
        let ws = self.ws;
        with_tenant_tx(pool, ws, move |conn| {
            Box::pin(async move {
                Ok(sqlx::query_scalar(DM_BLOCKED)
                    .bind(ws)
                    .bind(room)
                    .fetch_one(&mut *conn)
                    .await?)
            })
        })
        .await
        .expect("an answer")
    }
}

async fn bind(conn: &mut PgConnection, ws: &str, who: Option<Uuid>) {
    sqlx::query("SELECT set_config('app.workspace_id', $1, true), set_config('app.requester_member_id', $2, true)")
        .bind(ws)
        .bind(who.map(|who| who.to_string()).unwrap_or_default())
        .execute(&mut *conn)
        .await
        .expect("bind");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_line_is_read_by_the_person_who_wrote_it() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let listed = w.block(w.a, w.b).await.expect("block");
    assert!(matches!(listed, BlockOutcome::Listed { added: true, .. }));

    let (ws, a, b) = (w.ws, w.a, w.b);
    let read = |ws: String, who: Option<Uuid>| {
        let app = w.app.clone();
        async move {
            let mut tx = app.begin().await.expect("begin");
            bind(&mut tx, &ws, who).await;
            let n: i64 = sqlx::query_scalar("SELECT count(*) FROM member_block")
                .fetch_one(&mut *tx)
                .await
                .expect("read");
            n
        }
    };
    assert_eq!(read(ws.to_string(), Some(a)).await, 1);
    for (what, ws, who) in [
        ("the one it is about", ws.to_string(), Some(b)),
        ("an owner", ws.to_string(), Some(w.owner)),
        ("nobody in particular", ws.to_string(), None),
        ("another workspace", Uuid::new_v4().to_string(), Some(a)),
        ("no workspace", String::new(), Some(a)),
    ] {
        assert_eq!(read(ws, who).await, 0, "{what}");
    }

    // Nobody writes or removes a line for somebody else, and a line is never rewritten.
    for (what, who, sql, expected) in [
        ("for somebody else", w.c, format!("INSERT INTO member_block (workspace_id, blocker_id, blocked_id) VALUES ('{ws}', '{b}', '{a}')"), "42501"),
        ("rewriting", a, "UPDATE member_block SET blocked_at = now()".to_string(), "42501"),
    ] {
        let mut tx = w.app.begin().await.expect("begin");
        bind(&mut tx, &ws.to_string(), Some(who)).await;
        let refused = sqlx::query(&sql).execute(&mut *tx).await.expect_err(what);
        assert_eq!(code(&refused.into()), expected, "{what}");
    }
    let mut tx = w.app.begin().await.expect("begin");
    bind(&mut tx, &ws.to_string(), Some(b)).await;
    let gone = sqlx::query("DELETE FROM member_block")
        .execute(&mut *tx)
        .await
        .expect("nothing to remove");
    assert_eq!(gone.rows_affected(), 0);
    drop(tx);

    let work = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let before = my_blocks_in_tx(conn, ws, a).await?;
            let (once, twice) = (
                unblock_in_tx(conn, ws, a, b).await?,
                unblock_in_tx(conn, ws, a, b).await?,
            );
            Ok((
                before.len(),
                once,
                twice,
                my_blocks_in_tx(conn, ws, a).await?.len(),
            ))
        })
    });
    assert_eq!(
        REQUEST_HUMAN_MEMBER.scope(a, work).await.expect("read"),
        (1, true, false, 0)
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn the_question_is_answered_the_same_from_either_side() {
    let _guard = test_lock().await;
    let w = World::new().await;
    assert!(!w.shut(&w.app, w.room).await);
    w.block(w.a, w.b).await.expect("block");

    let (ws, room, a, b, c) = (w.ws, w.room, w.a, w.b, w.c);
    for who in [Some(a), Some(b), Some(c), None] {
        let mut tx = w.app.begin().await.expect("begin");
        bind(&mut tx, &ws.to_string(), who).await;
        let shut: bool = sqlx::query_scalar(DM_BLOCKED)
            .bind(ws)
            .bind(room)
            .fetch_one(&mut *tx)
            .await
            .expect("asked");
        assert!(shut, "{who:?}");
        for (one, others, expected) in [
            (a, vec![c, b], true),
            (b, vec![a], true),
            (c, vec![a, b], false),
            (a, vec![], false),
        ] {
            let apart: bool = sqlx::query_scalar(WITH_ANY)
                .bind(ws)
                .bind(one)
                .bind(&others)
                .fetch_one(&mut *tx)
                .await
                .expect("asked");
            assert_eq!(apart, expected, "{one} and {others:?}");
        }
    }
    // The other two that write lines ask without anybody's name.
    for pool in [
        momo_worker_pool_with_max(2).await,
        momo_notifier_pool_with_max(2).await,
    ] {
        assert!(w.shut(&pool, room).await);
    }
    // It says so about these two only.
    assert!(!w.shut(&w.app, w.dm(&[a, c]).await).await);
    assert!(!w.shut(&w.app, Uuid::new_v4()).await);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn outside_its_own_workspace_it_is_an_error() {
    let _guard = test_lock().await;
    let w = World::new().await;
    w.block(w.a, w.b).await.expect("block");
    for (what, bound) in [
        ("unbound", String::new()),
        ("another workspace", Uuid::new_v4().to_string()),
    ] {
        for pool in [
            w.app.clone(),
            momo_worker_pool_with_max(2).await,
            momo_notifier_pool_with_max(2).await,
        ] {
            let mut tx = pool.begin().await.expect("begin");
            bind(&mut tx, &bound, Some(w.a)).await;
            let asked = sqlx::query_scalar::<_, bool>(DM_BLOCKED)
                .bind(w.ws)
                .bind(w.room)
                .fetch_one(&mut *tx)
                .await;
            assert_eq!(code(&asked.expect_err(what).into()), "42501", "{what}");
        }
        let mut tx = w.app.begin().await.expect("begin");
        bind(&mut tx, &bound, Some(w.a)).await;
        let asked = sqlx::query_scalar::<_, bool>(WITH_ANY)
            .bind(w.ws)
            .bind(w.a)
            .bind(vec![w.b])
            .fetch_one(&mut *tx)
            .await;
        assert_eq!(code(&asked.expect_err(what).into()), "42501", "{what}");
        for asks in [
            "SELECT count(*) > 0 FROM momo_block_private.blocked_among($1, ARRAY[$2]::uuid[], NULL, $3)",
            "SELECT momo_block_private.has_blocks($1, $2) AND $3 IS NOT NULL",
        ] {
            let mut tx = w.app.begin().await.expect("begin");
            bind(&mut tx, &bound, Some(w.a)).await;
            let asked = sqlx::query_scalar::<_, bool>(asks)
                .bind(w.ws)
                .bind(w.a)
                .bind(w.b)
                .fetch_one(&mut *tx)
                .await;
            assert_eq!(code(&asked.expect_err(what).into()), "42501", "{what}: {asks}");
        }
    }
}

const KEEPS_AWAY: &str = "SELECT blocker_id, message_id FROM momo_block_private.blocked_among($1, $2, $3, $4) ORDER BY 1, 2";

impl World {
    /// A line of `author` in the 1:1, as it is stored.
    async fn line(&self, author: Uuid, run: Option<Uuid>) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts, run_id) \
             SELECT $1, $2, $3, 'x', coalesce(max(seq), 0) + 1, 0, $4 FROM message WHERE channel_id = $2 RETURNING id",
        )
        .bind(self.ws)
        .bind(self.room)
        .bind(author)
        .bind(run)
        .fetch_one(&self.su)
        .await
        .expect("a line")
    }

    /// A line that says inside which run a tool posted it, as this role would store it.
    async fn posted(&self, pool: &PgPool, author: Uuid, run: Uuid) -> Result<Uuid, DbError> {
        let mut tx = pool.begin().await?;
        bind(&mut tx, &self.ws.to_string(), None).await;
        let line = sqlx::query_scalar(
            "INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts, posted_in_run_id) \
             SELECT $1, $2, $3, 'x', coalesce(max(seq), 0) + 1, 0, $4 FROM message WHERE channel_id = $2 RETURNING id",
        )
        .bind(self.ws)
        .bind(self.room)
        .bind(author)
        .bind(run)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(line)
    }

    async fn run(
        &self,
        agent: Uuid,
        key: String,
        trigger: Option<Uuid>,
        parent: Option<Uuid>,
    ) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, idempotency_key, trigger_message_id, parent_run_id, \
                                    depth, status, finished_at) \
             VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $6 IS NULL THEN 0 ELSE 1 END, 'succeeded', now()) RETURNING id",
        )
        .bind(self.ws)
        .bind(agent)
        .bind(self.room)
        .bind(key)
        .bind(trigger)
        .bind(parent)
        .fetch_one(&self.su)
        .await
        .expect("a run")
    }

    async fn away(
        &self,
        pool: &PgPool,
        people: &[Uuid],
        lines: &[Uuid],
        by: Option<Uuid>,
    ) -> Vec<(Uuid, Option<Uuid>)> {
        let mut tx = pool.begin().await.expect("begin");
        bind(&mut tx, &self.ws.to_string(), None).await;
        sqlx::query_as(KEEPS_AWAY)
            .bind(self.ws)
            .bind(people)
            .bind(lines)
            .bind(by)
            .fetch_all(&mut *tx)
            .await
            .expect("asked")
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn whoever_keeps_away_is_left_out() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (a, b, c) = (w.a, w.b, w.c);
    w.block(a, b).await.expect("block");
    let whose = ", owner_human_id, classification, classification_status, classification_source, classified_at";
    let own = w
        .agent(
            whose,
            &format!(", '{b}', 'personal', 'classified', 'self_registration', now()"),
        )
        .await;
    let team = w
        .agent(
            whose,
            &format!(", '{b}', 'team', 'classified', 'team_registration', now()"),
        )
        .await;

    let (theirs, others) = (w.line(b, None).await, w.line(c, None).await);
    let called = |line: Uuid| {
        format!("mention:{line}:{team}")
            .to_uppercase()
            .replace("MENTION", "mention")
    };
    let asked_by_them = w.run(team, called(theirs), Some(theirs), None).await;
    let handed_on = w
        .run(team, "handed-on".into(), None, Some(asked_by_them))
        .await;
    let work = format!("work:{}:{b}:{team}:{}", w.room, Uuid::new_v4());
    let work = w.run(team, work, None, None).await;
    let asked_by_another = w.run(team, called(others), Some(others), None).await;
    let by_itself = w
        .run(
            team,
            format!("agent_initiated:{team}:{}", Uuid::new_v4()),
            None,
            None,
        )
        .await;
    let on_behalf = w.line(team, None).await;
    exec(&w.su, &format!(
        "INSERT INTO message_ref (workspace_id, message_id, ordinal, role, kind, target_id, run_id, on_behalf_of_member_id) \
         VALUES ('{}', '{on_behalf}', 0, 'origin', 'message', '{others}', '{asked_by_another}', '{b}')",
        w.ws
    ))
    .await;
    // Posted with a tool inside a run: the line says nothing of it where others read.
    let with_a_tool = w.posted(&w.su, team, work).await.expect("a line");
    let for_another = w
        .posted(&w.su, team, asked_by_another)
        .await
        .expect("a line");
    let pools = [
        w.app.clone(),
        momo_worker_pool_with_max(2).await,
        momo_notifier_pool_with_max(2).await,
    ];
    for (what, line, left_out) in [
        ("a tool posted it for them", with_a_tool, true),
        ("a tool posted it for somebody else", for_another, false),
        ("a line of theirs", theirs, true),
        ("a line of their own agent", w.line(own, None).await, true),
        (
            "an answer they asked a team agent for",
            w.line(team, Some(asked_by_them)).await,
            true,
        ),
        (
            "an answer to what was handed on from there",
            w.line(team, Some(handed_on)).await,
            true,
        ),
        (
            "an answer to work they asked for",
            w.line(team, Some(work)).await,
            true,
        ),
        ("a line on their behalf", on_behalf, true),
        ("a line of somebody else", others, false),
        ("a team agent they own", w.line(team, None).await, false),
        (
            "an answer somebody else asked for",
            w.line(team, Some(asked_by_another)).await,
            false,
        ),
        (
            "what an agent began by itself",
            w.line(team, Some(by_itself)).await,
            false,
        ),
        ("a line that is not there", Uuid::new_v4(), false),
    ] {
        let expected: Vec<(Uuid, Option<Uuid>)> =
            left_out.then_some((a, Some(line))).into_iter().collect();
        for pool in &pools {
            assert_eq!(
                w.away(pool, &[a, c], &[line], None).await,
                expected,
                "{what}"
            );
        }
        // It is said of whoever is asked about, and of nobody else.
        assert_eq!(w.away(&w.app, &[c], &[line], None).await, [], "{what}");
    }
    // Whoever was blocked is not kept from the other's lines.
    let mine = w.line(a, None).await;
    assert_eq!(w.away(&w.app, &[b, c], &[mine], None).await, []);
    // Several lines at once, and a call without a line.
    let both = [theirs, others];
    assert_eq!(w.away(&w.app, &[a], &both, None).await, [(a, Some(theirs))]);
    assert_eq!(w.away(&w.app, &[a, c], &[], Some(b)).await, [(a, None)]);
    assert_eq!(w.away(&w.app, &[a, c], &[], Some(c)).await, []);
    assert_eq!(w.away(&w.app, &[], &both, Some(b)).await, []);
}

/// Say of `line` which run posted it, in the transaction that is open.
async fn say_run(conn: &mut PgConnection, line: Uuid, run: Option<Uuid>) -> Result<u64, DbError> {
    let done = sqlx::query("UPDATE message SET posted_in_run_id = $2 WHERE id = $1")
        .bind(line)
        .bind(run)
        .execute(conn)
        .await?;
    Ok(done.rows_affected())
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn which_run_posted_a_line_is_said_once_and_by_the_api() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (team, other) = (w.agent("", "").await, w.agent("", "").await);
    let key = || format!("posted:{}", Uuid::new_v4());
    let run = w.run(team, key(), None, None).await;
    let again = w.run(team, key(), None, None).await;
    let anothers = w.run(other, key(), None, None).await;
    let elsewhere = World::new().await;
    let their_agent = elsewhere.agent("", "").await;
    let theirs = elsewhere.run(their_agent, key(), None, None).await;
    let ws = w.ws.to_string();

    // The way the api does it: the line, and then the run, in one transaction. Once.
    let mut tx = w.app.begin().await.expect("begin");
    bind(&mut tx, &ws, None).await;
    let line: Uuid = sqlx::query_scalar(
        "INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts) \
         SELECT $1, $2, $3, 'x', coalesce(max(seq), 0) + 1, 0 FROM message WHERE channel_id = $2 RETURNING id",
    )
    .bind(w.ws)
    .bind(w.room)
    .bind(team)
    .fetch_one(&mut *tx)
    .await
    .expect("a line");
    for (what, wrong) in [
        ("another agent's", anothers),
        ("another workspace's", theirs),
        ("none", Uuid::new_v4()),
    ] {
        sqlx::query("SAVEPOINT s").execute(&mut *tx).await.unwrap();
        let said = say_run(&mut tx, line, Some(wrong)).await;
        assert_eq!(code(&said.expect_err(what)), "23514", "{what}");
        sqlx::query("ROLLBACK TO s")
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    assert_eq!(say_run(&mut tx, line, Some(run)).await.expect("said"), 1);
    for (what, next) in [("another", Some(again)), ("nothing", None)] {
        sqlx::query("SAVEPOINT s").execute(&mut *tx).await.unwrap();
        let said = say_run(&mut tx, line, next).await;
        assert_eq!(
            code(&said.expect_err(what)),
            "23514",
            "{what}, in the same breath"
        );
        sqlx::query("ROLLBACK TO s")
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    tx.commit().await.expect("commit");

    // Later nobody changes it, takes it away, or says it of a line that was posted without.
    let silent = w.line(team, None).await;
    let pools = [
        ("app", w.app.clone(), "23514"),
        ("relay", momo_relay_pool_with_max(1).await, "42501"),
        ("worker", momo_worker_pool_with_max(1).await, "42501"),
        ("notifier", momo_notifier_pool_with_max(1).await, "42501"),
    ];
    for (role, pool, refused) in &pools {
        for (what, of, next) in [
            ("another", line, Some(again)),
            ("nothing", line, None),
            ("late", silent, Some(run)),
        ] {
            let mut tx = pool.begin().await.expect("begin");
            bind(&mut tx, &ws, None).await;
            let said = say_run(&mut tx, of, next).await;
            assert_eq!(code(&said.expect_err(what)), *refused, "{role}: {what}");
        }
        // With the line itself it is the same rule.
        let posted = w.posted(pool, team, run).await;
        if *role == "app" {
            posted.expect("the api posts");
            for wrong in [anothers, theirs, Uuid::new_v4()] {
                let posted = w.posted(pool, team, wrong).await;
                assert_eq!(code(&posted.expect_err("not its run")), "23514");
            }
            let by_a_person = w.posted(pool, w.a, run).await;
            assert_eq!(code(&by_a_person.expect_err("a person")), "23514");
        } else {
            assert_eq!(code(&posted.expect_err(role)), *refused, "{role}");
        }
        // Everything else about the line is written as before.
        let mut tx = pool.begin().await.expect("begin");
        bind(&mut tx, &ws, None).await;
        let other = sqlx::query("UPDATE message SET body = 'y' WHERE id = $1")
            .bind(line)
            .execute(&mut *tx)
            .await;
        assert_eq!(other.expect(role).rows_affected(), 1, "{role}");
    }
    let kept: Option<Uuid> =
        sqlx::query_scalar("SELECT posted_in_run_id FROM message WHERE id = $1")
            .bind(line)
            .fetch_one(&w.su)
            .await
            .expect("the line");
    assert_eq!(kept, Some(run));

    // An ordinary line does not wake the function at all.
    let wakes: Vec<String> = sqlx::query_scalar(
        "SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = 'public.message'::regclass \
            AND tgfoid = 'public.message_posted_in_run_guard()'::regprocedure ORDER BY tgname",
    )
    .fetch_all(&w.su)
    .await
    .expect("the triggers");
    assert_eq!(wakes.len(), 2);
    assert!(
        wakes[0].contains("BEFORE INSERT ON")
            && wakes[0].contains("WHEN ((new.posted_in_run_id IS NOT NULL))"),
        "{}",
        wakes[0]
    );
    assert!(
        wakes[1].contains("BEFORE UPDATE OF posted_in_run_id ON"),
        "{}",
        wakes[1]
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_run_of_another_workspace_is_an_error_and_an_unknown_one_is_nobody() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let team = w.agent("", "").await;
    let work = format!("work:{}:{}:{team}:{}", w.room, w.b, Uuid::new_v4());
    let run = w.run(team, work, None, None).await;
    let asks = "SELECT momo_block_private.first_person($1, $2)";
    // A connection on which the value was never set, and one on which it is empty: they are two things to PostgreSQL.
    let fresh = momo_app_pool_with_max(1).await;
    let mut tx = fresh.begin().await.expect("begin");
    let unset: Option<String> =
        sqlx::query_scalar("SELECT current_setting('app.workspace_id', true)")
            .fetch_one(&mut *tx)
            .await
            .expect("the setting");
    assert_eq!(unset, None);
    let asked = sqlx::query_scalar::<_, Option<Uuid>>(asks)
        .bind(w.ws)
        .bind(run)
        .fetch_one(&mut *tx)
        .await;
    assert_eq!(code(&asked.expect_err("never set").into()), "42501");
    drop(tx);
    let answer = |bound: String, run: Uuid| {
        let (app, ws, a) = (w.app.clone(), w.ws, w.a);
        async move {
            let mut tx = app.begin().await.expect("begin");
            bind(&mut tx, &bound, Some(a)).await;
            sqlx::query_scalar::<_, Option<Uuid>>(asks)
                .bind(ws)
                .bind(run)
                .fetch_one(&mut *tx)
                .await
        }
    };
    for bound in [String::new(), Uuid::new_v4().to_string()] {
        let asked = answer(bound.clone(), run).await;
        assert_eq!(
            code(&asked.expect_err("refused").into()),
            "42501",
            "{bound}"
        );
    }
    let ours = w.ws.to_string();
    assert_eq!(answer(ours.clone(), run).await.expect("ours"), Some(w.b));
    let unknown = answer(ours, Uuid::new_v4()).await;
    assert_eq!(unknown.expect("an unknown run"), None);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn the_people_question_waits_for_nobody() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let line = w.line(w.b, None).await;
    let mut writing = w.app.begin().await.expect("begin");
    bind(&mut writing, &w.ws.to_string(), Some(w.a)).await;
    block_in_tx(&mut writing, w.ws, w.a, w.b)
        .await
        .expect("block");
    let (people, lines) = ([w.a], [line]);
    let asked = w.away(&w.app, &people, &lines, None);
    let told = tokio::time::timeout(std::time::Duration::from_secs(5), asked).await;
    assert_eq!(told.expect("no waiting"), [], "not committed yet");
    writing.commit().await.expect("commit");

    let mut tx = w.app.begin().await.expect("begin");
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .expect("level");
    bind(&mut tx, &w.ws.to_string(), Some(w.a)).await;
    let told: Vec<(Uuid, Option<Uuid>)> = sqlx::query_as(KEEPS_AWAY)
        .bind(w.ws)
        .bind(vec![w.a])
        .bind(vec![line])
        .bind(None::<Uuid>)
        .fetch_all(&mut *tx)
        .await
        .expect("asked");
    assert_eq!(told, [(w.a, Some(line))]);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn it_is_asked_only_where_it_can_read_again() {
    let _guard = test_lock().await;
    let w = World::new().await;
    for level in ["REPEATABLE READ", "SERIALIZABLE"] {
        let mut tx = w.app.begin().await.expect("begin");
        sqlx::query(&format!("SET TRANSACTION ISOLATION LEVEL {level}"))
            .execute(&mut *tx)
            .await
            .expect("level");
        bind(&mut tx, &w.ws.to_string(), Some(w.a)).await;
        let asked = sqlx::query_scalar::<_, bool>(DM_BLOCKED)
            .bind(w.ws)
            .bind(w.room)
            .fetch_one(&mut *tx)
            .await;
        assert_eq!(code(&asked.expect_err(level).into()), "25000", "{level}");
    }
    let volatile: String = sqlx::query_scalar(
        "SELECT provolatile::text FROM pg_proc WHERE oid = 'momo_block_private.dm_blocked(uuid, uuid)'::regprocedure",
    )
    .fetch_one(&w.su)
    .await
    .expect("the function");
    assert_eq!(volatile, "v");
}

/// Whether somebody waits for an advisory lock, for up to two seconds.
async fn somebody_waits(su: &PgPool) -> bool {
    for _ in 0..100 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_locks l JOIN pg_database d ON d.oid = l.database \
              WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted",
        )
        .fetch_one(su)
        .await
        .expect("locks");
        if waiting > 0 {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    false
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_line_waits_for_the_question_and_the_question_for_the_line() {
    let _guard = test_lock().await;
    let w = World::new().await;
    // Whoever asked first writes first: the block waits until they are done.
    let mut asked = w.app.begin().await.expect("begin");
    bind(&mut asked, &w.ws.to_string(), None).await;
    let shut: bool = sqlx::query_scalar(DM_BLOCKED)
        .bind(w.ws)
        .bind(w.room)
        .fetch_one(&mut *asked)
        .await
        .expect("asked");
    assert!(!shut);
    let (blocked, waited) = tokio::join!(w.block(w.b, w.a), async {
        let waited = somebody_waits(&w.su).await;
        asked.commit().await.expect("commit");
        waited
    });
    blocked.expect("block");
    assert!(waited, "a block waits for whoever has asked");

    // Whoever asks while a block is written waits, and then hears of it.
    let (ws, c, a) = (w.ws, w.c, w.a);
    let room = w.dm(&[a, c]).await;
    let mut writing = w.app.begin().await.expect("begin");
    bind(&mut writing, &ws.to_string(), Some(c)).await;
    block_in_tx(&mut writing, ws, c, a).await.expect("block");
    let (shut, waited) = tokio::join!(w.shut(&w.app, room), async {
        let waited = somebody_waits(&w.su).await;
        writing.commit().await.expect("commit");
        waited
    });
    assert!(waited && shut, "waited {waited}, shut {shut}");

    // Nobody else's conversation waits for it.
    let mut writing = w.app.begin().await.expect("begin");
    bind(&mut writing, &ws.to_string(), Some(w.owner)).await;
    block_in_tx(&mut writing, ws, w.owner, a)
        .await
        .expect("block");
    let elsewhere = w.dm(&[w.b, c]).await;
    let answered =
        tokio::time::timeout(std::time::Duration::from_secs(2), w.shut(&w.app, elsewhere)).await;
    assert_eq!(answered.ok(), Some(false));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn whom_the_question_is_about() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (a, b, c) = (w.a, w.b, w.c);
    w.block(b, a).await.expect("block");
    let owner = |who: Uuid| format!(", '{who}'");
    let whose = ", owner_human_id, classification, classification_status, classification_source, classified_at";
    let own = w
        .agent(
            whose,
            &format!(
                "{}, 'personal', 'classified', 'self_registration', now()",
                owner(b)
            ),
        )
        .await;
    let team = w
        .agent(
            whose,
            &format!(
                "{}, 'team', 'classified', 'team_registration', now()",
                owner(b)
            ),
        )
        .await;
    let undecided = w
        .agent(
            ", registered_by_member_id, classification_status",
            &format!("{}, 'pending'", owner(b)),
        )
        .await;
    let nobodys = w.agent(", classification_status", ", 'pending'").await;
    for (what, seats, expected) in [
        ("the two of them", vec![a, b], true),
        ("the two and an agent", vec![a, b, team], true),
        ("three people", vec![a, b, c], false),
        ("one of them and somebody else", vec![a, c], false),
        (
            "one of them and somebody else, and the other's agent",
            vec![a, c, own],
            false,
        ),
        ("one of them and the other's own agent", vec![a, own], true),
        (
            "one of them and the other's team agent",
            vec![a, team],
            false,
        ),
        (
            "one of them and an agent the other brought",
            vec![a, undecided],
            true,
        ),
        (
            "one of them and an agent of nobody",
            vec![a, nobodys],
            false,
        ),
        ("the other one and their own agent", vec![b, own], false),
        ("agents only", vec![own, team], false),
    ] {
        assert_eq!(w.shut(&w.app, w.dm(&seats).await).await, expected, "{what}");
    }
    // Whoever is away is not counted, and what they wrote is not told by this function.
    let (both, theirs) = (w.dm(&[a, b]).await, w.dm(&[a, own]).await);
    exec(
        &w.su,
        &format!("UPDATE member SET status = 'suspended' WHERE id = '{b}'"),
    )
    .await;
    assert!(!w.shut(&w.app, both).await);
    assert!(!w.shut(&w.app, theirs).await);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_line_names_two_people_of_one_workspace() {
    let _guard = test_lock().await;
    let (w, other) = (World::new().await, World::new().await);
    let agent = w.agent("", "").await;
    for (what, who, whom, expected) in [
        ("oneself", w.a, w.a, "23514"),
        ("an agent", w.a, agent, "23514"),
        ("somebody of another workspace", w.a, other.a, "23514"),
        ("nobody", w.a, Uuid::new_v4(), "23514"),
    ] {
        let refused = w.block(who, whom).await.expect_err(what);
        assert_eq!(code(&refused), expected, "{what}: {refused}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_line_goes_with_the_one_who_wrote_it() {
    let _guard = test_lock().await;
    let w = World::new().await;
    for (who, whom) in [(w.a, w.b), (w.b, w.a), (w.c, w.a)] {
        w.block(who, whom).await.expect("block");
    }
    exec(
        &w.su,
        &format!(
            "DELETE FROM workspace_membership WHERE member_id = '{}'",
            w.a
        ),
    )
    .await;
    let left: Vec<Uuid> = sqlx::query_scalar(
        "SELECT blocker_id FROM member_block WHERE workspace_id = $1 ORDER BY blocker_id",
    )
    .bind(w.ws)
    .fetch_all(&w.su)
    .await
    .expect("read");
    let mut expected = [w.b, w.c];
    expected.sort_unstable();
    assert_eq!(
        left, expected,
        "theirs is gone, and they are still on the lists of the others"
    );
}

/// Every role that may do something with the table or its functions, and what.
async fn held(su: &PgPool) -> Vec<(String, String)> {
    let roles: Vec<String> = sqlx::query_scalar(
        "SELECT rolname::text FROM pg_roles WHERE rolname LIKE 'momo\\_%' AND rolname <> 'momo_block_definer' ORDER BY 1",
    )
    .fetch_all(su)
    .await
    .expect("roles");
    assert!(roles.len() > 4, "every role is asked about: {roles:?}");
    let mut found = Vec::new();
    for role in roles {
        let may: Vec<String> = sqlx::query_scalar(
            "SELECT what FROM (VALUES \
               ('SELECT', has_table_privilege($1, 'member_block', 'SELECT') OR has_any_column_privilege($1, 'member_block', 'SELECT')), \
               ('INSERT', has_table_privilege($1, 'member_block', 'INSERT') OR has_any_column_privilege($1, 'member_block', 'INSERT')), \
               ('UPDATE', has_table_privilege($1, 'member_block', 'UPDATE') OR has_any_column_privilege($1, 'member_block', 'UPDATE')), \
               ('DELETE', has_table_privilege($1, 'member_block', 'DELETE')), \
               ('TRUNCATE', has_table_privilege($1, 'member_block', 'TRUNCATE')), \
               ('blocked_among', has_function_privilege($1, 'momo_block_private.blocked_among(uuid, uuid[], uuid[], uuid)', 'EXECUTE')), \
               ('has_blocks', has_function_privilege($1, 'momo_block_private.has_blocks(uuid, uuid)', 'EXECUTE')), \
               ('first_person', has_function_privilege($1, 'momo_block_private.first_person(uuid, uuid)', 'EXECUTE')), \
               ('dm_blocked', has_function_privilege($1, 'momo_block_private.dm_blocked(uuid, uuid)', 'EXECUTE')), \
               ('blocked_with_any', has_function_privilege($1, 'momo_block_private.blocked_with_any(uuid, uuid, uuid[])', 'EXECUTE')), \
               ('pair_key', has_function_privilege($1, 'momo_block_private.pair_key(uuid, uuid, uuid)', 'EXECUTE')), \
               ('member_block_guard', has_function_privilege($1, 'momo_block_private.member_block_guard()', 'EXECUTE')) \
             ) AS held(what, yes) WHERE yes",
        )
        .bind(&role)
        .fetch_all(su)
        .await
        .expect("privileges");
        if !may.is_empty() {
            found.push((role, may.join(" ")));
        }
    }
    found
}

fn written_down() -> Vec<(String, String)> {
    [
        (
            "momo_app",
            "SELECT INSERT DELETE blocked_among has_blocks first_person dm_blocked blocked_with_any",
        ),
        ("momo_notifier", "blocked_among dm_blocked"),
        ("momo_worker", "blocked_among dm_blocked"),
    ]
    .map(|(role, may)| (role.to_string(), may.to_string()))
    .to_vec()
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn each_role_holds_exactly_what_is_written_down() {
    let _guard = test_lock().await;
    let w = World::new().await;
    assert_eq!(held(&w.su).await, written_down());
    let shape: Vec<(String, bool, bool, bool, bool)> = sqlx::query_as(
        "SELECT p.proname::text, p.prosecdef, o.rolcanlogin OR o.rolbypassrls OR o.rolsuper, \
                p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'], has_function_privilege('public', p.oid, 'EXECUTE') \
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_roles o ON o.oid = p.proowner \
          WHERE n.nspname = 'momo_block_private' ORDER BY 1",
    )
    .fetch_all(&w.su)
    .await
    .expect("functions");
    assert_eq!(shape.len(), 7);
    for (name, definer, strong_owner, fixed_path, for_everybody) in shape {
        assert_eq!(definer, name != "pair_key", "{name}");
        assert!(!strong_owner && fixed_path && !for_everybody, "{name}");
    }
    let forced: (bool, bool) = sqlx::query_as("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'member_block'::regclass")
        .fetch_one(&w.su)
        .await
        .expect("the table");
    assert_eq!(forced, (true, true));
}

/// What an operator runs after a release that does not know this table has put its own role file over it
/// (docs/RELEASING.md, section 1.5).
const CLOSING: &str = "close_member_block_grants.sql";

fn role_sql(name: &str) -> String {
    let path = bootstrap_roles_path().with_file_name(name);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// `text` cut at the marked block: what is before it, the block, what is after it.
fn around_the_block(text: &str) -> (&str, &str, &str) {
    around(text, "member-block")
}

fn around<'a>(text: &'a str, name: &str) -> (&'a str, &'a str, &'a str) {
    let (begin, end) = (
        format!("-- BEGIN {name}-lockdown"),
        format!("-- END {name}-lockdown"),
    );
    let start = text.find(&begin).expect("begins");
    let end = start + text[start..].find(&end).expect("ends") + end.len();
    (&text[..start], &text[start..end], &text[end..])
}

/// The lines of `text` that run.
fn run(text: &str) -> Vec<String> {
    text.lines()
        .filter(|line| !line.is_empty() && !line.starts_with("--"))
        .map(str::to_string)
        .collect()
}

/// The role files are held to the latest migration that has the block (`prod_role_conformance_pg`), and this file to them.
#[test]
fn the_file_that_closes_it_again_says_what_the_role_files_say() {
    let (closing, roles) = (role_sql(CLOSING), role_sql("bootstrap_runtime_roles.sql"));
    let (before, block, after) = around_the_block(&closing);
    assert_eq!(block, around_the_block(&roles).1);
    assert_eq!(
        (run(before), run(after)),
        (vec!["BEGIN;".to_string()], vec!["COMMIT;".to_string()])
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_role_file_that_does_not_know_the_table_opens_it_and_that_file_closes_it() {
    let _guard = test_lock().await;
    let w = World::new().await;
    assert_eq!(held(&w.su).await, written_down());

    // The role file of a release from before the table: today's, without the block.
    let today = role_sql("bootstrap_roles.sql");
    let (before, _, after) = around_the_block(&today);
    let older = std::env::temp_dir().join(format!("roles-{}.sql", Uuid::new_v4().simple()));
    std::fs::write(&older, format!("{before}{after}")).expect("write");
    apply_sql_file_at(&database_url(), &older);
    std::fs::remove_file(&older).expect("remove");
    let opened = held(&w.su).await;
    assert!(
        opened
            .iter()
            .any(|(role, may)| role != "momo_app" && may.contains("SELECT")),
        "nothing was opened, so nothing below is about closing: {opened:?}"
    );

    apply_sql_file_at(
        &database_url(),
        &bootstrap_roles_path().with_file_name(CLOSING),
    );
    assert_eq!(held(&w.su).await, written_down());
}

/// The same after a release that does not know what migrations 351 to 357 made.
const CLOSING_0_1_56: &str = "close_0_1_56_grants.sql";
const MADE_IN_0_1_56: [&str; 5] = [
    "project-news",
    "dedicated-cometto",
    "agent-memory-eligibility",
    "ai-consent",
    "project-pane",
];

#[test]
fn the_file_for_0_1_56_says_what_the_role_files_say() {
    let closing = role_sql(CLOSING_0_1_56);
    let mut left = closing.clone();
    for roles in ["bootstrap_runtime_roles.sql", "bootstrap_roles.sql"].map(role_sql) {
        for name in MADE_IN_0_1_56 {
            assert_eq!(around(&closing, name).1, around(&roles, name).1, "{name}");
        }
    }
    for name in MADE_IN_0_1_56 {
        left = left.replace(around(&closing, name).1, "");
    }
    assert_eq!(run(&left), ["BEGIN;", "COMMIT;"]);
}

/// Every right anybody holds on a table, a column, a function or a schema.
async fn all_rights(su: &PgPool) -> std::collections::BTreeSet<String> {
    sqlx::query_scalar::<_, String>(
        "SELECT concat_ws(' ', what, coalesce(pg_get_userbyid(nullif(a.grantee, 0)), 'PUBLIC'), a.privilege_type)            FROM (SELECT oid::regclass::text AS what, relacl AS acl FROM pg_class                   WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'                  UNION ALL                  SELECT attrelid::regclass::text || '.' || attname, attacl FROM pg_attribute WHERE attacl IS NOT NULL                  UNION ALL                  SELECT oid::regprocedure::text, coalesce(proacl, acldefault('f', proowner)) FROM pg_proc                   WHERE pronamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')                  UNION ALL                  SELECT 'schema ' || nspname, nspacl FROM pg_namespace WHERE nspname LIKE 'momo%') AS held,                 LATERAL aclexplode(held.acl) AS a",
    )
    .fetch_all(su)
    .await
    .expect("rights")
    .into_iter()
    .collect()
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn an_older_role_file_opens_the_tables_of_0_1_56_and_that_file_closes_them() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let written = all_rights(&w.su).await;

    // The role file of a release from before them: today's, without the five blocks.
    let mut older = role_sql("bootstrap_roles.sql");
    for name in MADE_IN_0_1_56 {
        let (before, _, after) = around(&older, name);
        older = format!("{before}{after}");
    }
    let file = std::env::temp_dir().join(format!("roles-{}.sql", Uuid::new_v4().simple()));
    std::fs::write(&file, older).expect("write");
    apply_sql_file_at(&database_url(), &file);
    std::fs::remove_file(&file).expect("remove");
    let opened = all_rights(&w.su).await;
    for table in [
        "ai_consent",
        "cometto_operation",
        "dedicated_cometto",
        "project_news",
        "project_pane",
    ] {
        assert!(
            opened.contains(&format!("{table} momo_relay SELECT")),
            "{table} was not opened, so nothing below is about closing it"
        );
    }

    apply_sql_file_at(
        &database_url(),
        &bootstrap_roles_path().with_file_name(CLOSING_0_1_56),
    );
    assert_eq!(all_rights(&w.su).await, written);
}
