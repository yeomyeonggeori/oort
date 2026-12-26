//! #8175 — reports and the case inbox in the database (ADR-0241 5절의 ①): four tables, their policies, the functions that
//! file, purge and remind, and the move of the old expression reports.
//!
//! The PG tests need an isolated pgvector/pg18 superuser DATABASE_URL (--ignored --test-threads=1) and apply every
//! migration plus bootstrap_roles.sql themselves. Every read a person makes here is a plain SELECT as momo_app with no
//! check of the server's own, so a zero is the policy's zero.
//!
//! | test | goes red when |
//! |---|---|
//! | the_policy_alone_decides_who_sees_a_case | one condition of the case policy is dropped, or the report, reporter or action policy stops inheriting it |
//! | an_earlier_report_never_shows_to_an_administrator_seated_later | a report is joined to a frozen case whose roster is not exactly today's |
//! | names_are_hidden_when_nobody_knows_who_asked | an undecided agent, a webhook identity, an agent's rewritten line or an unknown DM is treated as known |
//! | a_report_joins_only_a_case_with_the_same_people_and_the_same_name_rule | the join ignores who is involved, whether names show, or the person's own open report |
//! | a_hidden_report_reads_the_same_whoever_made_it | a report that hides a name joins another one, or its roster is frozen for some reporters only |
//! | thirty_pairs_of_first_reports_open_one_case_each | the lock on the target is dropped |
//! | thirty_at_once_leave_twenty_and_eight_at_one_person_leave_five | the lock on the person, or either daily limit, is dropped |
//! | a_case_that_closes_while_a_report_arrives_keeps_no_received_line | the open cases are not locked before they are read again |
//! | a_case_open_for_180_days_expires_and_the_next_report_opens_a_new_one | an old case is still joined, or its reporters are told it was handled |
//! | the_copy_is_what_was_there_when_it_was_reported | the copy is read later, or a confidential channel leaks that there were files |
//! | a_report_runs_out_by_its_own_clock_and_not_by_the_case_it_joined | the 180 days or the day of a person's report are told by the case, or reporting again leaves two lines |
//! | purging_empties_the_case_and_keeps_the_veil | a period is wrong, something is left, or a file another case holds is given up |
//! | a_case_reminds_once_and_counts_from_the_first_report | a later report postpones the reminder, or two callers both get it |
//! | every_function_but_one_refuses_a_missing_or_foreign_workspace | a workspace check is dropped, or a function role sees another workspace |
//! | each_role_holds_exactly_the_columns_written_down | a revoke or a column list of moderation-lockdown changes |
//! | the_reporter_is_in_one_table_only | a report reaches the audit log, another table or the text of an error |
//! | who_may_report_and_what | the function files for somebody who may not, or on something that cannot be reported |
//! | the_old_expression_reports_move_once | the move loses a row, shows a name it cannot vouch for, or runs twice |
//! | the_move_lets_a_report_of_the_previous_release_finish_first | the migration takes the old table without the catalogue |
//! | a_hidden_expression_comes_back_only_through_its_case | the trigger opens another way back, or a restored expression hides again for "other" |
//!
//! The desk (339):
//!
//! | test | goes red when |
//! |---|---|
//! | whoever_may_not_see_a_case_gets_the_answer_of_a_missing_one | `close_case` tells the two apart, by its answer or by waiting for the lock of a case the person cannot see |
//! | thirty_presses_end_a_case_once | the case is judged before it is locked |
//! | an_end_and_a_report_at_the_same_moment_leave_nobody_waiting | `close_case` tells only those who had reported before it had the case, or a report joins a case that is ending |
//! | the_record_says_what_was_done | an outcome, a state, a date or the work left to the server is another one than the table of D7 says |
//! | nobody_takes_down_alone_what_they_reported_unless_only_they_can_see_it | one of the two conditions of a reporter's own case is dropped, `who_takes_down` and `close_case` disagree, or it tells whether the other viewer reported it too |
//! | an_expression_comes_back_only_when_every_report_gave_another_reason | only the reports of the pressed case are looked at |
//! | whoever_rises_is_followed_by_nobody | `freeze_cases` misses a case, or freezes one that is about somebody else |
//! | a_report_and_a_promotion_at_the_same_moment_leave_no_open_roster | the lock that a report shares with a promotion is dropped on either side |
//! | a_role_change_waits_for_every_press_alike | a role change waits only for a press about the person it is about, which tells that there is a case |
//! | the_files_of_a_deleted_message_are_named_until_they_are_gone | a purge forgets files that the archive did not delete |
//! | two_cases_emptied_at_once_do_not_leave_a_file_to_each_other | the purges of one target do not wait for each other |
//! | reminders_are_found_across_workspaces | a case that is closed, or not due, is named |

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicI64, Ordering};

use futures::future::{join_all, BoxFuture};
use momo_db::migrate::default_migrations_dir;
use momo_db::moderation::{
    close_case_in_tx, due_cases, due_files, due_reminders, freeze_cases_in_tx, my_reports_in_tx,
    who_takes_down_in_tx, CaseRef, DeskPress, DeskVerdict, DeskWork, ReportTarget, SeenCase,
    TakeDownBy,
};
use momo_db::sqlx;
use momo_db::tenant::REQUEST_HUMAN_MEMBER;
use momo_db::{with_tenant_tx, DbError, PgConnection, PgPool};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, momo_notifier_pool_with_max,
    momo_relay_pool_with_max, momo_worker_pool_with_max, superuser_pool_with_max, test_lock,
};
use uuid::Uuid;

// ---- a workspace -------------------------------------------------------------------------------------------------

/// One workspace. The display names are the field names, so that two worlds built alike read alike.
struct World {
    ws: Uuid,
    owner: Uuid,
    x: Uuid,
    y: Uuid,
    m1: Uuid,
    m2: Uuid,
    guest: Uuid,
    /// The owner's personal agent, a team agent, an undecided agent that names an owner, an undecided agent that names
    /// nobody, and an identity without an agent row (a webhook or GitHub).
    personal: Uuid,
    team: Uuid,
    pending: Uuid,
    unmarked: Uuid,
    hook: Uuid,
    room: Uuid,
    /// m1 and x sit in it.
    private: Uuid,
    /// m1, x and the undecided agent sit in it.
    dm: Uuid,
}

static SEQ: AtomicI64 = AtomicI64::new(1);

impl World {
    async fn new(su: &PgPool) -> World {
        let [ws, owner, x, y, m1, m2, guest] = [(); 7].map(|_| Uuid::new_v4());
        let [personal, team, pending, unmarked, hook, room, private, dm] =
            [(); 8].map(|_| Uuid::new_v4());
        let tag = &ws.simple().to_string()[..12];
        let people = [
            (owner, "human", "owner", Some("owner")),
            (x, "human", "x", Some("admin")),
            (y, "human", "y", Some("admin")),
            (m1, "human", "m1", Some("member")),
            (m2, "human", "m2", Some("member")),
            (guest, "human", "guest", Some("guest")),
            (personal, "agent", "personal", Some("member")),
            (team, "agent", "team", Some("member")),
            (pending, "agent", "pending", Some("member")),
            (unmarked, "agent", "unmarked", Some("member")),
            (hook, "agent", "hook", None),
        ];
        let mut sql =
            format!("INSERT INTO workspace (id, slug, name) VALUES ('{ws}', 'mod-{tag}', 'mod');");
        for (id, kind, name, role) in people {
            sql += &format!(
                "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
                 VALUES ('{id}', '{ws}', '{kind}', '{name}', '{name}-{tag}');"
            );
            if let Some(role) = role {
                sql += &format!(
                    "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{ws}', '{id}', '{role}');"
                );
            }
        }
        sql += &format!(
            "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, classification, \
                                classification_status, classification_source, classified_at) VALUES \
               ('{personal}', '{ws}', 'm', 'http://agent.invalid', '{owner}', 'personal', 'classified', 'self_registration', now()), \
               ('{team}', '{ws}', 'm', 'http://agent.invalid', '{owner}', 'team', 'classified', 'team_registration', now()), \
               ('{pending}', '{ws}', 'm', 'http://agent.invalid', '{owner}', NULL, 'pending', NULL, NULL), \
               ('{unmarked}', '{ws}', 'm', 'http://agent.invalid', NULL, NULL, 'pending', NULL, NULL); \
             INSERT INTO channel (id, workspace_id, kind, name, created_by) VALUES \
               ('{room}', '{ws}', 'public', 'room', '{owner}'), ('{private}', '{ws}', 'private', 'private', '{owner}'); \
             INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) VALUES ('{dm}', '{ws}', 'dm', '{tag}', '{m1}'); \
             INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ('{room}', '{ws}', 1), ('{private}', '{ws}', 1), ('{dm}', '{ws}', 1); \
             INSERT INTO membership (workspace_id, channel_id, member_id) SELECT '{ws}', '{room}', id FROM member WHERE workspace_id = '{ws}'; \
             INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ('{ws}', '{private}', '{m1}'), ('{ws}', '{private}', '{x}'), \
               ('{ws}', '{dm}', '{m1}'), ('{ws}', '{dm}', '{x}'), ('{ws}', '{dm}', '{pending}');"
        );
        exec(su, &sql).await;
        World {
            ws,
            owner,
            x,
            y,
            m1,
            m2,
            guest,
            personal,
            team,
            pending,
            unmarked,
            hook,
            room,
            private,
            dm,
        }
    }

    /// A message, as if it had been posted.
    async fn say(&self, su: &PgPool, channel: Uuid, author: Uuid, body: &str) -> Uuid {
        let (id, seq) = (Uuid::new_v4(), SEQ.fetch_add(1, Ordering::Relaxed));
        sqlx::query(
            "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, body) VALUES ($1, $2, $3, $4, 0, $5, $6)",
        )
        .bind(id)
        .bind(self.ws)
        .bind(channel)
        .bind(seq)
        .bind(author)
        .bind(body)
        .execute(su)
        .await
        .expect("seed a message");
        id
    }

    /// An expression with a small and a large picture.
    async fn expression(&self, su: &PgPool, by: Uuid, proposer: Option<Uuid>) -> Uuid {
        let id = Uuid::new_v4();
        let name = &id.simple().to_string()[..20];
        let proposer = proposer.map_or("NULL".to_string(), |p| format!("'{p}'"));
        let ws = self.ws;
        exec(su, &format!(
            "INSERT INTO expression (workspace_id, id, name, display_name, tags, origin, created_by, proposed_by, version) \
               VALUES ('{ws}', '{id}', '{name}', 'face', '[]', '{{\"kind\":\"upload\"}}', '{by}', {proposer}, 1); \
             INSERT INTO expression_image (workspace_id, expression_id, variant, mime, bytes, sha256, width, height, frame_count, duration_ms) \
               SELECT '{ws}', '{id}', v, 'image/png', b, encode(sha256(b), 'hex'), 8, 8, 1, 0 \
                 FROM (VALUES ('small', 'small picture'::bytea), ('large', 'large picture'::bytea)) AS p(v, b);"
        ))
        .await;
        id
    }

    async fn role(&self, su: &PgPool, member: Uuid, role: &str) {
        let ws = self.ws;
        exec(su, &format!(
            "UPDATE workspace_membership SET role = '{role}' WHERE workspace_id = '{ws}' AND member_id = '{member}'"
        ))
        .await;
    }

    /// A new administrator, seated now.
    async fn seat(&self, su: &PgPool, name: &str) -> Uuid {
        let (id, ws) = (Uuid::new_v4(), self.ws);
        let tag = &id.simple().to_string()[..12];
        exec(su, &format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ('{id}', '{ws}', 'human', '{name}', '{name}-{tag}'); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{ws}', '{id}', 'admin'); \
             INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ('{ws}', '{}', '{id}');",
            self.room
        ))
        .await;
        id
    }

    /// The ids of this world by name and the lines in order, so that two worlds can be compared letter by letter.
    fn named(&self, text: &str, more: &[(&str, Uuid)]) -> String {
        let mut out = text.to_string();
        let mine = [
            ("owner", self.owner),
            ("x", self.x),
            ("y", self.y),
            ("m1", self.m1),
            ("m2", self.m2),
        ];
        for (name, id) in mine.iter().chain(more) {
            out = out.replace(&id.to_string(), &format!("<{name}>"));
        }
        let mut lines: Vec<&str> = out.lines().collect();
        lines.sort_unstable();
        lines.join("\n")
    }
}

async fn exec(pool: &PgPool, sql: &str) {
    sqlx::raw_sql(sql)
        .execute(pool)
        .await
        .unwrap_or_else(|e| panic!("{e}: {sql}"));
}

async fn one<T>(pool: &PgPool, sql: &str) -> T
where
    T: Send + Unpin + for<'r> sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres>,
{
    sqlx::query_scalar(sql)
        .fetch_one(pool)
        .await
        .unwrap_or_else(|e| panic!("{e}: {sql}"))
}

async fn setup() -> (PgPool, PgPool) {
    ensure_schema_and_roles();
    (
        superuser_pool_with_max(6).await,
        momo_app_pool_with_max(12).await,
    )
}

// ---- asking the way the server asks ------------------------------------------------------------------------------

/// The body in one tenant transaction, with the signed-in person bound by the same task-local the human door sets.
async fn as_person<T, F>(app: &PgPool, ws: Uuid, me: Option<Uuid>, body: F) -> Result<T, DbError>
where
    T: Send,
    F: for<'c> FnOnce(&'c mut PgConnection) -> BoxFuture<'c, Result<T, DbError>> + Send,
{
    let run = with_tenant_tx(app, ws, body);
    match me {
        Some(me) => REQUEST_HUMAN_MEMBER.scope(me, run).await,
        None => run.await,
    }
}

fn code(error: &DbError) -> String {
    match error {
        DbError::Sqlx(sqlx::Error::Database(e)) => e.code().expect("SQLSTATE").to_string(),
        other => panic!("not a database refusal: {other}"),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Answer {
    result: String,
    name_hidden: bool,
    note_dropped: bool,
    hide_expression: bool,
    viewer_ids: Vec<Uuid>,
}

#[derive(Clone)]
struct Report {
    kind: &'static str,
    target: Uuid,
    reason: &'static str,
    note: Option<&'static str>,
    involved: Vec<Uuid>,
    unknown: Option<bool>,
    words: Vec<String>,
}

fn message(target: Uuid) -> Report {
    Report {
        kind: "message",
        target,
        reason: "spam",
        note: None,
        involved: Vec::new(),
        unknown: Some(false),
        words: Vec::new(),
    }
}

fn member(target: Uuid) -> Report {
    Report {
        kind: "member",
        ..message(target)
    }
}

fn expression(target: Uuid, reason: &'static str) -> Report {
    Report {
        kind: "expression",
        reason,
        ..message(target)
    }
}

/// File once. A lock that a busy machine did not hand over in time is asked for again; every other answer stands.
async fn try_file(app: &PgPool, w: &World, me: Uuid, report: &Report) -> Result<Answer, DbError> {
    loop {
        let (r, ws) = (report.clone(), w.ws);
        let done = as_person(app, ws, Some(me), move |conn| {
            Box::pin(async move {
                let (result, name_hidden, note_dropped, hide_expression, viewer_ids) = sqlx::query_as(
                    "SELECT * FROM momo_moderation_private.file_report($1, $2, $3, $4, $5, $6, $7, $8)",
                )
                .bind(ws)
                .bind(r.kind)
                .bind(r.target)
                .bind(r.reason)
                .bind(r.note)
                .bind(r.involved)
                .bind(r.unknown)
                .bind(r.words)
                .fetch_one(&mut *conn)
                .await?;
                Ok(Answer { result, name_hidden, note_dropped, hide_expression, viewer_ids })
            })
        })
        .await;
        match done {
            Err(e) if code(&e) == "55P03" => continue,
            done => return done,
        }
    }
}

async fn file(app: &PgPool, w: &World, me: Uuid, report: &Report) -> Answer {
    try_file(app, w, me, report).await.expect("file a report")
}

/// One text column of every row "sql" gives this person.
async fn rows(app: &PgPool, ws: Uuid, me: Option<Uuid>, sql: &str) -> Vec<String> {
    let sql = sql.to_string();
    as_person(app, ws, me, move |conn| {
        Box::pin(async move { Ok(sqlx::query_scalar(&sql).fetch_all(&mut *conn).await?) })
    })
    .await
    .expect("read as momo_app")
}

const COUNTS: &str = "SELECT concat_ws(' ', (SELECT count(*) FROM moderation_case), (SELECT count(*) FROM moderation_report), \
                                       (SELECT count(*) FROM moderation_reporter), (SELECT count(*) FROM moderation_action))";

/// How many cases, reports, reporters and actions this person can read with a bare SELECT.
async fn seen(app: &PgPool, w: &World, me: Option<Uuid>) -> String {
    rows(app, w.ws, me, COUNTS).await.remove(0)
}

/// Everything this person can read about cases, without the random ids and with times only as differences.
async fn whole_view(app: &PgPool, w: &World, me: Uuid) -> String {
    rows(app, w.ws, Some(me),
        "SELECT 'case ' || row(c.target_id, c.names_shown, c.remind_at - c.opened_at, c.closed_at, c.outcome, c.closed_by, c.purged_at)::text \
           FROM moderation_case c \
         UNION ALL \
         SELECT 'report ' || row(r.reason, r.note, r.reported_at = c.opened_at, r.subject_name, r.message_type, r.body, r.card_words, \
                                 r.edited, r.attachment_ids, r.avatar_media_id)::text \
           FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id \
         UNION ALL \
         SELECT 'reporter ' || row(l.reporter_id, l.target_id, l.aimed_member_id, l.state, l.report_id IS NOT NULL)::text FROM moderation_reporter l \
         UNION ALL \
         SELECT 'action ' || row(a.actor_id, a.action, a.note)::text FROM moderation_action a \
         ORDER BY 1",
    )
    .await
    .join("\n")
}

/// Close every open case of a target the way the closing function will: the case first, then its reporters.
async fn close(su: &PgPool, w: &World, target: Uuid, by: Uuid) {
    let tx = closing(su, w, target, by).await;
    tx.commit().await.expect("commit");
}

/// [close], done and not committed: the cases stay locked until the transaction ends.
async fn closing(
    su: &PgPool,
    w: &World,
    target: Uuid,
    by: Uuid,
) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let ws = w.ws;
    let mut tx = su.begin().await.expect("begin");
    sqlx::raw_sql(&format!(
        "CREATE TEMP TABLE closing ON COMMIT DROP AS \
           SELECT id FROM moderation_case WHERE workspace_id = '{ws}' AND target_id = '{target}' AND closed_at IS NULL ORDER BY id FOR UPDATE; \
         INSERT INTO moderation_action (workspace_id, case_id, actor_id, action) SELECT '{ws}', id, '{by}', 'keep' FROM closing; \
         UPDATE moderation_reporter SET state = 'handled' WHERE state = 'received' \
            AND report_id IN (SELECT id FROM moderation_report WHERE case_id IN (SELECT id FROM closing)); \
         UPDATE moderation_case SET closed_at = now(), outcome = 'kept', closed_by = '{by}', remind_at = NULL WHERE id IN (SELECT id FROM closing)"
    ))
    .execute(&mut *tx)
    .await
    .expect("close the cases");
    tx
}

/// Move every time of the cases of a target into the past.
async fn age(su: &PgPool, target: Uuid, days: i32) {
    exec(su, &format!(
        "UPDATE moderation_reporter SET reported_at = reported_at - interval '{days} days' WHERE target_id = '{target}'; \
         UPDATE moderation_case SET opened_at = opened_at - interval '{days} days', closed_at = closed_at - interval '{days} days', \
                remind_at = remind_at - interval '{days} days' WHERE target_id = '{target}'"
    ))
    .await;
}

async fn cases(su: &PgPool, target: Uuid) -> Vec<Uuid> {
    sqlx::query_scalar("SELECT id FROM moderation_case WHERE target_id = $1 ORDER BY opened_at, id")
        .bind(target)
        .fetch_all(su)
        .await
        .expect("cases of a target")
}

/// The state of a person's lines on one target, oldest first.
async fn states(app: &PgPool, w: &World, me: Uuid, target: Uuid) -> Vec<String> {
    rows(app, w.ws, Some(me), &format!(
        "SELECT state FROM moderation_reporter WHERE reporter_id = '{me}' AND target_id = '{target}' ORDER BY reported_at"
    ))
    .await
}

// ---- who sees a case ---------------------------------------------------------------------------------------------

const IN_WORKSPACE: &str =
    "workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid";
const NOT_INVOLVED: &str =
    "NOT (NULLIF(current_setting('app.requester_member_id', true), '')::uuid = ANY (hidden_from))";
const ON_THE_ROSTER: &str = "(only_for IS NULL OR NULLIF(current_setting('app.requester_member_id', true), '')::uuid = ANY (only_for))";
const AN_ADMIN_NOW: &str = "(SELECT momo_moderation_private.requester_is_admin())";

/// [seen], in a transaction where the case policy has lost one of its four conditions.
async fn seen_without(su: &PgPool, ws: Uuid, me: Option<Uuid>, dropped: &str) -> String {
    let kept: Vec<&str> = [IN_WORKSPACE, NOT_INVOLVED, ON_THE_ROSTER, AN_ADMIN_NOW]
        .into_iter()
        .filter(|condition| *condition != dropped)
        .collect();
    let mut tx = su.begin().await.expect("begin");
    sqlx::raw_sql(&format!(
        "ALTER POLICY moderation_case_viewer ON moderation_case USING ({}); SET LOCAL ROLE momo_app",
        kept.join(" AND ")
    ))
    .execute(&mut *tx)
    .await
    .expect("weaken the policy");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true), set_config('app.requester_member_id', $2, true)")
        .bind(ws.to_string())
        .bind(me.map(|id| id.to_string()).unwrap_or_default())
        .execute(&mut *tx)
        .await
        .expect("bind");
    sqlx::query_scalar(COUNTS)
        .fetch_one(&mut *tx)
        .await
        .expect("count")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_policy_alone_decides_who_sees_a_case() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let note = |case: Uuid, w: &World| {
        format!(
            "INSERT INTO moderation_action (workspace_id, case_id, actor_id, action, note) VALUES ('{}', '{case}', '{}', 'note', 'words')",
            w.ws, w.y
        )
    };

    // Not involved. m2 was a member when the message was reported, so the roster is open; now m2 is an administrator.
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.m2, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    exec(&su, &note(cases(&su, said).await[0], &w)).await;
    w.role(&su, w.m2, "admin").await;
    assert_eq!(
        seen(&app, &w, Some(w.y)).await,
        "1 1 1 1",
        "a viewer sees all four"
    );
    assert_eq!(seen(&app, &w, Some(w.m2)).await, "0 0 0 0");
    assert_eq!(
        seen_without(&su, w.ws, Some(w.m2), NOT_INVOLVED).await,
        "1 1 1 1"
    );
    // The person who reported sees one line, their own, and nothing of the case.
    assert_eq!(seen(&app, &w, Some(w.m1)).await, "0 0 1 0");
    assert_eq!(seen(&app, &w, Some(w.guest)).await, "0 0 0 0");

    // On the roster, and still an administrator. The owner is reported, so the roster is x and y of that moment.
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.owner, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    exec(&su, &note(cases(&su, said).await[0], &w)).await;
    let later = w.seat(&su, "later").await;
    assert_eq!(seen(&app, &w, Some(w.x)).await, "1 1 1 1");
    assert_eq!(seen(&app, &w, Some(w.owner)).await, "0 0 0 0");
    assert_eq!(seen(&app, &w, Some(later)).await, "0 0 0 0");
    assert_eq!(
        seen_without(&su, w.ws, Some(later), ON_THE_ROSTER).await,
        "1 1 1 1"
    );
    w.role(&su, w.x, "member").await;
    exec(
        &su,
        &format!(
            "UPDATE member SET status = 'suspended' WHERE id = '{}'",
            w.y
        ),
    )
    .await;
    for gone in [w.x, w.y] {
        assert_eq!(seen(&app, &w, Some(gone)).await, "0 0 0 0");
        assert_eq!(
            seen_without(&su, w.ws, Some(gone), AN_ADMIN_NOW).await,
            "1 1 1 1"
        );
    }

    // Nobody is involved in a team agent's message, so both lists let an empty requester through; and another workspace.
    let (w, other) = (World::new(&su).await, World::new(&su).await);
    let said = w.say(&su, w.room, w.team, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    assert_eq!(
        seen(&app, &w, Some(w.owner)).await,
        "1 1 1 0",
        "a team agent's owner is not involved"
    );
    assert_eq!(seen(&app, &w, None).await, "0 0 0 0");
    assert_eq!(seen_without(&su, w.ws, None, AN_ADMIN_NOW).await, "1 1 1 0");
    assert_eq!(seen(&app, &other, Some(other.owner)).await, "0 0 0 0");
    let theirs = "SELECT count(*)::text FROM moderation_case WHERE target_id = ";
    assert_eq!(
        rows(
            &app,
            other.ws,
            Some(other.owner),
            &format!("{theirs}'{said}'")
        )
        .await,
        ["0"]
    );
    assert_ne!(
        seen_without(&su, other.ws, Some(other.owner), IN_WORKSPACE).await,
        "0 0 0 0"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_earlier_report_never_shows_to_an_administrator_seated_later() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    // An owner who wants to know whether a message of theirs was reported can seat somebody and have them report it. What
    // that person is told and can read must be the same whether or not somebody reported it before. x is demoted in some
    // worlds, because then the earlier roster has nobody left in common with today's.
    for (reported, others_leave) in [
        ("message", false),
        ("message", true),
        ("member", false),
        ("member", true),
    ] {
        let (mut worlds, mut opened) = (Vec::new(), Vec::new());
        for earlier in [true, false] {
            let w = World::new(&su).await;
            let target = match reported {
                "message" => message(w.say(&su, w.room, w.owner, "words").await),
                _ => member(w.owner),
            };
            if earlier {
                file(
                    &app,
                    &w,
                    w.m1,
                    &Report {
                        reason: "other",
                        note: Some("from m1"),
                        ..target.clone()
                    },
                )
                .await;
            }
            let z = w.seat(&su, "z").await;
            if others_leave {
                w.role(&su, w.x, "member").await;
                w.role(&su, w.y, "member").await;
            }
            let names = [("z", z), ("target", target.target)];
            let mut shown = String::new();
            for _ in ["the first time", "and again"] {
                let answer = file(&app, &w, z, &target).await;
                let told: Vec<String> = answer
                    .viewer_ids
                    .iter()
                    .map(|id| format!("told {id}\n"))
                    .collect();
                shown += &format!(
                    "{:?}\n{}",
                    Answer {
                        viewer_ids: vec![],
                        ..answer
                    },
                    told.concat()
                );
            }
            shown += &format!(
                "{}\n{}",
                seen(&app, &w, Some(z)).await,
                whole_view(&app, &w, z).await
            );
            opened.push(cases(&su, target.target).await.len());
            // A report that comes after z was seated is z's to see, like a report of any other message.
            file(&app, &w, w.m2, &target).await;
            let after = whole_view(&app, &w, z).await;
            worlds.push([w.named(&shown, &names), w.named(&after, &names)]);
        }
        assert_eq!(
            worlds[0], worlds[1],
            "{reported}, others leave: {others_leave}"
        );
        assert_eq!(
            opened,
            [2, 1],
            "the earlier report was there, in a case of its own"
        );
        assert!(worlds[0][0].contains("<z>"), "{}", worlds[0][0]);
        assert!(!worlds[0][0].contains("<m1>"), "{}", worlds[0][0]);
        assert!(
            worlds[0][1].contains("<m2>") && !worlds[0][1].contains("from m1"),
            "{}",
            worlds[0][1]
        );
    }

    // Taken off the list for a moment and put back: what came meanwhile was for the others only, and whether something was
    // there before must not decide where it lands.
    let mut worlds = Vec::new();
    for earlier in [true, false] {
        let w = World::new(&su).await;
        let target = message(w.say(&su, w.room, w.owner, "words").await);
        if earlier {
            file(&app, &w, w.m1, &target).await;
        }
        let z = w.seat(&su, "z").await;
        file(&app, &w, z, &target).await;
        w.role(&su, z, "member").await;
        let meanwhile = Report {
            reason: "other",
            note: Some("from m2"),
            ..target.clone()
        };
        file(&app, &w, w.m2, &meanwhile).await;
        w.role(&su, z, "admin").await;
        let shown = whole_view(&app, &w, z).await;
        worlds.push(w.named(&shown, &[("z", z), ("target", target.target)]));
    }
    assert_eq!(worlds[0], worlds[1], "z was away for a moment");
    assert!(worlds[0].contains("<z>"), "{}", worlds[0]);
    for hidden in ["<m1>", "<m2>", "from m2"] {
        assert!(!worlds[0].contains(hidden), "{hidden}: {}", worlds[0]);
    }

    // Nobody can see it now: the answer is the same with an earlier report and without one.
    let mut answers = Vec::new();
    for earlier in [true, false] {
        let w = World::new(&su).await;
        let said = w.say(&su, w.room, w.owner, "words").await;
        if earlier {
            file(&app, &w, w.m1, &message(said)).await;
        }
        w.role(&su, w.x, "member").await;
        w.role(&su, w.y, "member").await;
        answers.push(file(&app, &w, w.m2, &message(said)).await);
        assert_eq!(states(&app, &w, w.m2, said).await, ["no_viewer"]);
        assert_eq!(cases(&su, said).await.len(), usize::from(earlier));
    }
    assert_eq!(answers[0].result, "no_viewer");
    assert_eq!(answers[0], answers[1]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn names_are_hidden_when_nobody_knows_who_asked() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let noted = |r: Report| Report {
        reason: "other",
        note: Some("I asked it at noon"),
        ..r
    };
    let said = |by: Uuid| w.say(&su, w.room, by, "words");
    let known = said(w.team).await;
    let unsure = |unknown: Option<bool>, target: Uuid| Report {
        unknown,
        ..message(target)
    };
    // One a personal agent proposed and y approved, and one a team agent made on the standing approval of y.
    let proposed = w.expression(&su, w.y, Some(w.personal)).await;
    let made = w.expression(&su, w.y, Some(w.team)).await;
    exec(&su, &format!(
        "BEGIN; SET LOCAL session_replication_role = replica; UPDATE expression SET grant_id = id WHERE id = '{made}'; COMMIT"
    ))
    .await;

    // Written again after it was finished. The words copied now are not the ones the server looked behind.
    let [rewritten, corrected] = [said(w.team).await, said(w.m2).await];
    exec(
        &su,
        &format!("UPDATE message SET edited_at = now() WHERE id IN ('{rewritten}', '{corrected}')"),
    )
    .await;

    // (what is reported, the name is hidden, who does not see the case)
    let table: Vec<(Report, bool, Vec<Uuid>)> = vec![
        (message(known), false, vec![]),
        (unsure(Some(true), said(w.team).await), true, vec![]),
        (unsure(None, said(w.team).await), true, vec![]),
        (message(rewritten), true, vec![]),
        (message(corrected), false, vec![]),
        (message(said(w.personal).await), false, vec![w.owner]),
        (message(said(w.pending).await), true, vec![]),
        (message(said(w.unmarked).await), false, vec![]),
        (message(said(w.hook).await), true, vec![]),
        (member(w.pending), true, vec![]),
        (member(w.hook), true, vec![]),
        (member(w.personal), false, vec![w.owner]),
        (expression(proposed, "other"), false, vec![w.owner, w.y]),
        (expression(made, "other"), true, vec![w.y]),
        // The other administrator in the room may be the one who asked. The one who is not in it still sees the case.
        (
            message(w.say(&su, w.dm, w.pending, "words").await),
            true,
            vec![w.x],
        ),
    ];
    for (n, (report, hidden, blind)) in table.into_iter().enumerate() {
        let answer = file(&app, &w, w.m1, &noted(report.clone())).await;
        assert_eq!(
            (answer.name_hidden, answer.note_dropped),
            (hidden, hidden),
            "row {n}"
        );
        for admin in [w.owner, w.x, w.y] {
            let sees = usize::from(!blind.contains(&admin));
            let case = format!(
                "SELECT c.id::text FROM moderation_case c WHERE c.target_id = '{}'",
                report.target
            );
            assert_eq!(
                rows(&app, w.ws, Some(admin), &case).await.len(),
                sees,
                "row {n}"
            );
            assert_eq!(answer.viewer_ids.contains(&admin), sees == 1, "row {n}");
            let line = format!(
                "SELECT l.id::text FROM moderation_reporter l WHERE l.target_id = '{}'",
                report.target
            );
            assert_eq!(
                rows(&app, w.ws, Some(admin), &line).await.len(),
                usize::from(sees == 1 && !hidden),
                "row {n}"
            );
            let note = format!(
                "SELECT coalesce(r.note, '-') FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id WHERE c.target_id = '{}'",
                report.target
            );
            let want = if hidden { "-" } else { "I asked it at noon" };
            assert_eq!(
                rows(&app, w.ws, Some(admin), &note).await,
                vec![want; sees],
                "row {n}"
            );
        }
    }

    // An open case that shows names does not take in a report that must hide one.
    file(
        &app,
        &w,
        w.m2,
        &Report {
            unknown: Some(true),
            ..message(known)
        },
    )
    .await;
    let shown: Vec<bool> = sqlx::query_scalar(
        "SELECT names_shown FROM moderation_case WHERE target_id = $1 ORDER BY opened_at",
    )
    .bind(known)
    .fetch_all(&su)
    .await
    .expect("both cases");
    assert_eq!(shown, [true, false]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_report_joins_only_a_case_with_the_same_people_and_the_same_name_rule() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.team, "words").await;

    // The same people, the same rule: one case, two reports, and a roster that is not frozen.
    file(&app, &w, w.m1, &message(said)).await;
    // Only people of this workspace count. An agent or a stranger in the list of the server changes nothing.
    let not_people = Report {
        involved: vec![w.team, Uuid::new_v4()],
        ..message(said)
    };
    file(&app, &w, w.y, &not_people).await;
    assert_eq!(cases(&su, said).await.len(), 1);
    assert_eq!(seen(&app, &w, Some(w.owner)).await, "1 2 2 0");
    // The server found that a guest asked for it. No list of administrators changes, but the guest must not see this one if
    // they ever become one, so it is a case of its own.
    let asked_by_guest = Report {
        involved: vec![w.guest],
        ..message(said)
    };
    file(&app, &w, w.m2, &asked_by_guest).await;
    assert_eq!(cases(&su, said).await.len(), 2);

    // The server found that x asked for it: x must not see this one, and it is frozen for the others.
    let asked_by_x = Report {
        involved: vec![w.x],
        ..message(said)
    };
    let answer = file(&app, &w, w.guest, &asked_by_x).await;
    assert_eq!(sorted(answer.viewer_ids), sorted(vec![w.owner, w.y]));
    assert_eq!(cases(&su, said).await.len(), 3);
    assert_eq!(
        seen(&app, &w, Some(w.x)).await,
        "2 3 3 0",
        "x still sees only the first two"
    );
    // x reports it too: the person who reports is never taken off the list, so this is a case with x on it.
    let answer = file(&app, &w, w.x, &asked_by_x).await;
    assert_eq!(sorted(answer.viewer_ids), sorted(vec![w.owner, w.x, w.y]));
    assert_eq!(cases(&su, said).await.len(), 4);

    // Reporting again is the same answer and the same one line, even after the administrators changed: otherwise a second
    // press would show the name to somebody seated since.
    let said = w.say(&su, w.room, w.owner, "words").await;
    let first = file(&app, &w, w.m1, &message(said)).await;
    let later = w.seat(&su, "later").await;
    let again = file(&app, &w, w.m1, &message(said)).await;
    assert_eq!(
        Answer {
            viewer_ids: vec![],
            ..first
        },
        again,
        "the same answer, and nobody is told a second time"
    );
    assert_eq!(states(&app, &w, w.m1, said).await, ["received"]);
    assert_eq!(cases(&su, said).await.len(), 1);
    assert_eq!(
        seen(&app, &w, Some(later)).await,
        "2 3 3 0",
        "only the two cases of the team agent that are not frozen"
    );

    // Once it is over, the next report is a new case.
    close(&su, &w, said, w.x).await;
    file(&app, &w, w.m1, &message(said)).await;
    assert_eq!(cases(&su, said).await.len(), 2);
    assert_eq!(states(&app, &w, w.m1, said).await, ["handled", "received"]);

    // Nobody can see it: no case and no copy, only the person's own line. When somebody can, the same line is sent.
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.owner, "words").await;
    for admin in [w.x, w.y] {
        w.role(&su, admin, "member").await;
    }
    for _ in 0..2 {
        assert_eq!(
            file(&app, &w, w.m1, &message(said)).await.result,
            "no_viewer"
        );
        assert_eq!(states(&app, &w, w.m1, said).await, ["no_viewer"]);
        assert_eq!(cases(&su, said).await.len(), 0);
    }
    w.role(&su, w.y, "admin").await;
    let answer = file(&app, &w, w.m1, &message(said)).await;
    assert_eq!(
        (answer.result.as_str(), answer.viewer_ids),
        ("sent", vec![w.y])
    );
    assert_eq!(states(&app, &w, w.m1, said).await, ["received"]);
}

/// What one administrator learns from the reports of a thing whose reporters are hidden: what is there, what is there once
/// they report it too, and what somebody they seat afterwards finds.
async fn learned(
    su: &PgPool,
    app: &PgPool,
    kind: &str,
    reporters: &[&str],
    viewer: &str,
) -> [String; 3] {
    let w = World::new(su).await;
    let who = |name: &str| match name {
        "owner" => w.owner,
        "x" => w.x,
        "y" => w.y,
        "m1" => w.m1,
        "m2" => w.m2,
        "guest" => w.guest,
        other => panic!("nobody is called {other}"),
    };
    for person in [w.m2, w.guest] {
        exec(su, &format!(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ('{}', '{}', '{person}')",
            w.ws, w.dm
        ))
        .await;
    }
    let (room, agent, involved) = match kind {
        "m1 asked" => (w.room, w.team, vec![w.m1]),
        "x asked" => (w.room, w.team, vec![w.x]),
        _ => (w.dm, w.pending, vec![]),
    };
    let target = Report {
        involved,
        unknown: Some(true),
        ..message(w.say(su, room, agent, "words").await)
    };
    for reporter in reporters {
        let answer = file(app, &w, who(reporter), &target).await;
        assert_eq!((answer.result.as_str(), answer.name_hidden), ("sent", true));
    }
    let before = whole_view(app, &w, who(viewer)).await;
    file(app, &w, who(viewer), &target).await;
    let after = whole_view(app, &w, who(viewer)).await;
    let seated = w.seat(su, "seated").await;
    let later = whole_view(app, &w, seated).await;
    [before, after, later]
        .map(|seen| w.named(&seen, &[("target", target.target), ("agent", agent)]))
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_hidden_report_reads_the_same_whoever_made_it() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    // Whoever reports is taken off the list of those involved. So the list of a report differs when the person who asked
    // the agent, or an administrator of the room, is the one who reports, and nothing an administrator can read may
    // differ with it: not how many cases there are, and not whom they are shown to.
    let one: &[&[&str]] = &[&["m1"], &["m2"], &["guest"], &["x"], &["y"], &["owner"]];
    let one_of_the_dm: &[&[&str]] = &[&["m1"], &["m2"], &["x"]];
    let two_of_the_dm: &[&[&str]] = &[&["m1", "m2"], &["m1", "x"], &["guest", "x"]];
    for (kind, reporters, seated_sees) in [
        ("m1 asked", one, true),
        ("x asked", one, false),
        ("one of a DM", one_of_the_dm, false),
        ("two of a DM", two_of_the_dm, false),
    ] {
        for viewer in ["owner", "x", "y"] {
            let mut first: Option<[String; 3]> = None;
            for by in reporters.iter().filter(|by| !by.contains(&viewer)) {
                let seen = learned(&su, &app, kind, by, viewer).await;
                if let Some(first) = &first {
                    assert_eq!(&seen, first, "{kind}, {viewer} looks, reported by {by:?}");
                } else {
                    // Everybody but the one who may have asked sees a case for each report, and nobody's name.
                    let kept_out = viewer == "x" && kind != "m1 asked";
                    let shown = if kept_out { 0 } else { by.len() };
                    assert_eq!(seen[0].matches("case (").count(), shown, "{kind}: {seen:?}");
                    assert!(!seen[0].contains("reporter ("), "{kind}: {seen:?}");
                    assert_eq!(seen[2].contains("case ("), seated_sees, "{kind}: {seen:?}");
                }
                first.get_or_insert(seen);
            }
        }
    }
}

fn sorted(mut ids: Vec<Uuid>) -> Vec<Uuid> {
    ids.sort();
    ids
}

// ---- at the same time --------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn thirty_pairs_of_first_reports_open_one_case_each() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    // Two people a round, and every round another author, so that no daily limit is in the way.
    let (mut reporters, mut authors) = (Vec::new(), Vec::new());
    for _ in 0..4 {
        reporters.push(w.seat(&su, "reporter").await);
    }
    for _ in 0..15 {
        authors.push(w.seat(&su, "author").await);
    }
    for round in 0..30 {
        // An author who is an administrator freezes the roster; a team agent does not. Both keys must hold.
        let author = if round % 2 == 0 {
            authors[round / 2]
        } else {
            w.team
        };
        let said = message(w.say(&su, w.room, author, "words").await);
        let pair = if author == w.team {
            [w.seat(&su, "a").await, w.seat(&su, "b").await]
        } else {
            [reporters[round % 4], reporters[(round + 1) % 4]]
        };
        let answers = join_all([
            file(&app, &w, pair[0], &said),
            file(&app, &w, pair[1], &said),
            // The first person presses twice.
            file(&app, &w, pair[0], &said),
        ])
        .await;
        assert!(
            answers.iter().all(|a| a.result == "sent"),
            "round {round}: {answers:?}"
        );
        assert_eq!(cases(&su, said.target).await.len(), 1, "round {round}");
        let lines: Vec<(Uuid, i64)> = sqlx::query_as(
            "SELECT reporter_id, count(*) FROM moderation_reporter WHERE target_id = $1 GROUP BY 1",
        )
        .bind(said.target)
        .fetch_all(&su)
        .await
        .expect("lines");
        assert_eq!(
            (lines.len(), lines.iter().all(|(_, n)| *n == 1)),
            (2, true),
            "round {round}"
        );
        let copies: i64 = one(&su, &format!(
            "SELECT count(*) FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id WHERE c.target_id = '{}'",
            said.target
        ))
        .await;
        assert_eq!(copies, 2, "round {round}");
    }

    // Behind the locks, the indexes refuse a second open case, frozen or not, and a second open line.
    let case = "INSERT INTO moderation_case (workspace_id, message_id, hidden_from, only_for, names_shown) \
                  SELECT workspace_id, message_id, hidden_from, only_for, names_shown FROM moderation_case \
                   WHERE workspace_id = $1 AND closed_at IS NULL AND only_for IS";
    let line = "INSERT INTO moderation_reporter (workspace_id, reporter_id, message_id, state, reported_at) \
                  SELECT workspace_id, reporter_id, message_id, 'no_viewer', reported_at FROM moderation_reporter \
                   WHERE workspace_id = $1 AND report_id IS";
    for (again, which) in [(case, "NULL"), (case, "NOT NULL"), (line, "NOT NULL")] {
        let refused = sqlx::query(&format!("{again} {which}"))
            .bind(w.ws)
            .execute(&su)
            .await
            .expect_err("a second one");
        let refused = refused.as_database_error().expect("from the database");
        assert!(refused.is_unique_violation(), "{which}: {refused}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn thirty_at_once_leave_twenty_and_eight_at_one_person_leave_five() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let count =
        |answers: &[Answer], result: &str| answers.iter().filter(|a| a.result == result).count();

    // Thirty different things of ten different people, a third of them expressions, which aim at nobody.
    let w = World::new(&su).await;
    let mut targets = Vec::new();
    for _ in 0..10 {
        let author = w.seat(&su, "author").await;
        targets.push(message(w.say(&su, w.room, author, "words").await));
        targets.push(message(w.say(&su, w.room, author, "more words").await));
        targets.push(expression(w.expression(&su, author, None).await, "other"));
    }
    let answers = join_all(targets.iter().map(|t| file(&app, &w, w.m1, t))).await;
    assert_eq!(
        (count(&answers, "sent"), count(&answers, "over_limit")),
        (20, 10)
    );
    let mine = format!(
        "SELECT count(*) FROM moderation_reporter WHERE reporter_id = '{}'",
        w.m1
    );
    assert_eq!(one::<i64>(&su, &mine).await, 20);
    // Reporting one of the twenty again is not another report.
    let sent = answers
        .iter()
        .position(|a| a.result == "sent")
        .expect("one was sent");
    assert_eq!(file(&app, &w, w.m1, &targets[sent]).await.result, "sent");
    assert_eq!(one::<i64>(&su, &mine).await, 20);
    // Somebody else still can, and so can the same person a day later.
    let refused = answers
        .iter()
        .position(|a| a.result == "over_limit")
        .expect("one was refused");
    assert_eq!(file(&app, &w, w.m2, &targets[refused]).await.result, "sent");
    exec(&su, &format!("UPDATE moderation_reporter SET reported_at = now() - interval '25 hours' WHERE reporter_id = '{}'", w.m1)).await;
    assert_eq!(file(&app, &w, w.m1, &targets[refused]).await.result, "sent");

    // Eight messages of one person at once.
    let w = World::new(&su).await;
    let mut targets = Vec::new();
    for _ in 0..8 {
        targets.push(message(w.say(&su, w.room, w.m2, "words").await));
    }
    let answers = join_all(targets.iter().map(|t| file(&app, &w, w.m1, t))).await;
    assert_eq!(
        (count(&answers, "sent"), count(&answers, "over_limit")),
        (5, 3)
    );
    assert_eq!(
        file(&app, &w, w.m1, &member(w.m2)).await.result,
        "over_limit",
        "the person counts with their messages"
    );
    assert_eq!(file(&app, &w, w.m1, &member(w.owner)).await.result, "sent");

    // Five of the only administrator, which nobody can see. When somebody can, the same five are not five more.
    let w = World::new(&su).await;
    for admin in [w.x, w.y] {
        w.role(&su, admin, "member").await;
    }
    let mut targets = Vec::new();
    for _ in 0..6 {
        targets.push(message(w.say(&su, w.room, w.owner, "words").await));
    }
    let (five, sixth) = targets.split_at(5);
    for (role, answer) in [("member", "no_viewer"), ("admin", "sent")] {
        w.role(&su, w.x, role).await;
        for target in five {
            assert_eq!(file(&app, &w, w.m1, target).await.result, answer);
        }
        let more = file(&app, &w, w.m1, &sixth[0]).await;
        assert_eq!(more.result, "over_limit");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_case_that_closes_while_a_report_arrives_keeps_no_received_line() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.team, "words").await;
    for round in 0..30 {
        let [first, second] = [w.seat(&su, "first").await, w.seat(&su, "second").await];
        file(&app, &w, first, &message(said)).await;
        let target = message(said);
        // The case is closed but not committed when the report arrives. It commits once the report waits for it.
        let closing = closing(&su, &w, said, w.x).await;
        let commit = async {
            let waiting =
                "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() \
                              AND wait_event_type = 'Lock' AND query LIKE '%file_report%'";
            let mut met = false;
            for _ in 0..1_000 {
                met = one::<i64>(&su, waiting).await > 0;
                if met {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            assert!(met, "round {round}: the report did not meet the closing");
            closing.commit().await.expect("commit");
        };
        let (answer, ()) = tokio::join!(file(&app, &w, second, &target), commit);
        assert_eq!(answer.result, "sent", "round {round}");
        let stuck: i64 = one(&su, &format!(
            "SELECT count(*) FROM moderation_reporter l JOIN moderation_report r ON r.id = l.report_id JOIN moderation_case c ON c.id = r.case_id \
              WHERE c.target_id = '{said}' AND (c.closed_at IS NULL) <> (l.state = 'received')"
        ))
        .await;
        assert_eq!(
            stuck, 0,
            "round {round}: a closed case tells everybody it is over, an open one nobody"
        );
        assert_eq!(
            states(&app, &w, second, said).await,
            ["received"],
            "round {round}: it opened a case of its own"
        );
        close(&su, &w, said, w.x).await;
    }
}

// ---- time --------------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_case_open_for_180_days_expires_and_the_next_report_opens_a_new_one() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.team, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    age(&su, said, 179).await;
    file(&app, &w, w.m2, &message(said)).await;
    assert_eq!(cases(&su, said).await.len(), 1, "one day is left");
    age(&su, said, 2).await;
    file(&app, &w, w.m1, &message(said)).await;
    let all = cases(&su, said).await;
    assert_eq!(all.len(), 2);
    let old: (String, bool, bool, bool) = sqlx::query_as(
        "SELECT outcome, closed_at IS NOT NULL, closed_by IS NULL, remind_at IS NULL FROM moderation_case WHERE id = $1",
    )
    .bind(all[0])
    .fetch_one(&su)
    .await
    .expect("the old case");
    assert_eq!(old, ("expired".into(), true, true, true));
    assert_eq!(states(&app, &w, w.m1, said).await, ["expired", "received"]);
    assert_eq!(states(&app, &w, w.m2, said).await, ["expired"]);
}

type Purged = (bool, Vec<Uuid>);

async fn purge(app: &PgPool, w: &World, case: Uuid) -> Purged {
    let ws = w.ws;
    as_person(app, ws, None, move |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_as("SELECT * FROM momo_moderation_private.purge_due($1, $2)")
                    .bind(ws)
                    .bind(case)
                    .fetch_one(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .expect("purge")
}

async fn holds(app: &PgPool, w: &World, file: Uuid) -> bool {
    let ws = w.ws;
    as_person(app, ws, None, move |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar("SELECT momo_moderation_private.holds_file($1, $2)")
                    .bind(ws)
                    .bind(file)
                    .fetch_one(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .expect("ask")
}

/// A file attached to a message.
async fn attach(su: &PgPool, w: &World, said: Uuid) -> Uuid {
    let (id, ws) = (Uuid::new_v4(), w.ws);
    exec(su, &format!(
        "INSERT INTO attachment (id, workspace_id, channel_id, uploader_member_id, message_id, drive_file_id, name, mime, size_bytes, status) \
         SELECT '{id}', '{ws}', channel_id, author_member_id, id, '{id}', 'plan.pdf', 'application/pdf', 7, 'complete' FROM message WHERE id = '{said}'"
    ))
    .await;
    id
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_report_runs_out_by_its_own_clock_and_not_by_the_case_it_joined() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    // m2 reports what m1 reported 180 days before, short of four hours. The case ends by m1's clock, and what m2 is told
    // about their own report must not say that there was one.
    let mut worlds = Vec::new();
    for earlier in [true, false] {
        let w = World::new(&su).await;
        let said = w.say(&su, w.room, w.team, "words").await;
        let pass = |hours: i32| {
            let (su, app, w) = (&su, &app, &w);
            async move {
                exec(su, &format!(
                    "UPDATE moderation_reporter SET reported_at = reported_at - interval '{hours} hours' WHERE target_id = '{said}'; \
                     UPDATE moderation_case SET opened_at = opened_at - interval '{hours} hours' WHERE target_id = '{said}'"
                ))
                .await;
                for case in cases(su, said).await {
                    purge(app, w, case).await;
                }
            }
        };
        let told = || {
            let (app, ws, me) = (&app, w.ws, w.m2);
            async move {
                let mine = as_person(app, ws, Some(me), move |conn| {
                    Box::pin(async move { my_reports_in_tx(conn, ws, me).await })
                })
                .await
                .expect("my reports");
                let now =
                    one::<i64>(app, "SELECT (extract(epoch FROM now()) * 1000)::bigint").await;
                let hours = |at: i64| (now - at + 1_800_000) / 3_600_000;
                let lines = mine
                    .iter()
                    .filter(|r| r.target == ReportTarget::Message(said))
                    .map(|r| (r.state.clone(), r.contact_due, hours(r.reported_at_ms)));
                lines.collect::<Vec<_>>()
            }
        };
        if earlier {
            file(&app, &w, w.m1, &message(said)).await;
            pass(180 * 24 - 4).await;
        }
        let answer = file(&app, &w, w.m2, &message(said)).await;
        assert_eq!(answer.viewer_ids.len(), 3);
        let mut seen = vec![format!("{} {}", answer.result, answer.name_hidden)];
        for hours in [5, 11 * 24] {
            pass(hours).await;
            seen.push(format!("{:?}", told().await));
        }
        let left = usize::from(!earlier);
        assert_eq!(
            seen_reports(&su, said).await,
            left,
            "control: the copy is gone"
        );
        // Reporting it again brings it back to the administrators, and m2 still has the one report they made. It is not
        // another one for the day's limit either.
        for _ in 0..5 {
            let more = w.say(&su, w.room, w.team, "more words").await;
            assert_eq!(file(&app, &w, w.m2, &message(more)).await.result, "sent");
        }
        assert_eq!(file(&app, &w, w.m2, &message(said)).await.result, "sent");
        assert_eq!(seen_reports(&su, said).await, 1);
        assert_eq!(states(&app, &w, w.m2, said).await, ["received"]);
        seen.push(format!("{:?}", told().await));
        worlds.push(seen);
        if !earlier {
            pass(170 * 24).await;
            assert_eq!(told().await, [("expired".to_string(), true, 5 + 181 * 24)]);
        }
    }
    assert_eq!(worlds[0], worlds[1]);
    assert_eq!(worlds[0][1], r#"[("received", false, 5)]"#);
    assert_eq!(worlds[0][2], r#"[("received", true, 269)]"#);
    assert_eq!(worlds[0][3], worlds[0][2]);
}

/// How many copies of a target there are.
async fn seen_reports(su: &PgPool, target: Uuid) -> usize {
    let copies: i64 = one(su, &format!(
        "SELECT count(*) FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id WHERE c.target_id = '{target}'"
    ))
    .await;
    usize::try_from(copies).expect("a count")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn purging_empties_the_case_and_keeps_the_veil() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let left = "SELECT concat_ws(' ', (SELECT count(*) FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id WHERE c.target_id = '{t}'), \
                        (SELECT count(a.note) FROM moderation_action a JOIN moderation_case c ON c.id = a.case_id WHERE c.target_id = '{t}'), \
                        (SELECT count(*) FROM moderation_action a JOIN moderation_case c ON c.id = a.case_id WHERE c.target_id = '{t}'), \
                        (SELECT count(purged_at) FROM moderation_case WHERE target_id = '{t}'))";
    let left = |target: Uuid| left.replace("{t}", &target.to_string());

    // (days between opening and closing, days since closing, is it time)
    for (open_for, closed_for, due) in [
        (1, 29, false),
        (1, 31, true),
        (175, 4, false),
        (175, 6, true), // 181 days since it was opened, although it closed six days ago
    ] {
        let w = World::new(&su).await;
        let said = w.say(&su, w.room, w.team, "words").await;
        file(
            &app,
            &w,
            w.m1,
            &Report {
                reason: "other",
                note: Some("a line"),
                ..message(said)
            },
        )
        .await;
        let case = cases(&su, said).await[0];
        exec(&su, &format!(
            "INSERT INTO moderation_action (workspace_id, case_id, actor_id, action, note) VALUES ('{}', '{case}', '{}', 'note', 'a memo')",
            w.ws, w.y
        ))
        .await;
        age(&su, said, open_for).await;
        close(&su, &w, said, w.x).await;
        age(&su, said, closed_for).await;
        assert_eq!(
            purge(&app, &w, case).await.0,
            due,
            "{open_for} + {closed_for}"
        );
        assert_eq!(
            one::<String>(&su, &left(said)).await,
            if due { "0 0 2 1" } else { "1 1 2 0" }
        );
        assert!(
            !purge(&app, &w, case).await.0 || !due,
            "a second time there is nothing to do"
        );
        // The veil over the message on the reporter's own screen stays, with the state it had.
        assert_eq!(states(&app, &w, w.m1, said).await, ["handled"]);
        assert_eq!(
            seen(&app, &w, Some(w.y)).await,
            if due { "1 0 0 2" } else { "1 1 1 2" }
        );
    }

    // Nobody closed it for 180 days: it closes as expired and is emptied at once.
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.team, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    age(&su, said, 181).await;
    assert!(purge(&app, &w, cases(&su, said).await[0]).await.0);
    assert_eq!(states(&app, &w, w.m1, said).await, ["expired"]);
    assert_eq!(
        one::<String>(
            &su,
            &format!("SELECT outcome FROM moderation_case WHERE target_id = '{said}'")
        )
        .await,
        "expired"
    );

    // Two cases of one message hold its files until the last of them is emptied.
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.team, "words").await;
    let files = [attach(&su, &w, said).await, attach(&su, &w, said).await];
    file(&app, &w, w.m1, &message(said)).await;
    file(
        &app,
        &w,
        w.m2,
        &Report {
            unknown: Some(true),
            ..message(said)
        },
    )
    .await;
    let both = cases(&su, said).await;
    assert_eq!(both.len(), 2);
    // The first is closed by deleting the message, a month before the second is closed.
    close(&su, &w, said, w.x).await;
    exec(
        &su,
        &format!(
            "UPDATE moderation_action SET action = 'delete_message' WHERE case_id = '{}'",
            both[0]
        ),
    )
    .await;
    exec(&su, &format!("UPDATE moderation_case SET closed_at = now() - interval '31 days', opened_at = opened_at - interval '31 days' WHERE id = '{}'", both[0])).await;
    assert_eq!(
        purge(&app, &w, both[0]).await,
        (true, vec![]),
        "the message was deleted from this case, and the other one still needs its files"
    );
    assert!(
        holds(&app, &w, files[0]).await && holds(&app, &w, files[1]).await,
        "the other case still holds them"
    );
    age(&su, said, 31).await;
    let last = purge(&app, &w, both[1]).await;
    assert_eq!(
        (last.0, sorted(last.1)),
        (true, sorted(files.to_vec())),
        "the last case hands them out"
    );
    assert!(!holds(&app, &w, files[0]).await && !holds(&app, &w, files[1]).await);
    // A message that was kept keeps its files.
    let kept = w.say(&su, w.room, w.team, "words").await;
    attach(&su, &w, kept).await;
    file(&app, &w, w.m1, &message(kept)).await;
    close(&su, &w, kept, w.x).await;
    age(&su, kept, 31).await;
    assert_eq!(
        purge(&app, &w, cases(&su, kept).await[0]).await,
        (true, vec![])
    );

    // Somebody who left: the line goes with the copy it was linked to, and a line linked to nothing goes with the next purge.
    // While the case lives, the line still leads to what they wrote.
    let w = World::new(&su).await;
    let [said, other] = [
        w.say(&su, w.room, w.team, "a").await,
        w.say(&su, w.room, w.team, "b").await,
    ];
    file(
        &app,
        &w,
        w.m1,
        &Report {
            reason: "other",
            note: Some("a line"),
            ..message(said)
        },
    )
    .await;
    file(&app, &w, w.m2, &message(other)).await;
    exec(&su, &format!("INSERT INTO moderation_reporter (workspace_id, reporter_id, member_id, state, reported_at) VALUES ('{}', '{}', '{}', 'no_viewer', now())", w.ws, w.m1, w.x)).await;
    exec(
        &su,
        &format!(
            "DELETE FROM workspace_membership WHERE member_id = '{}'",
            w.m1
        ),
    )
    .await;
    let mine = format!(
        "SELECT count(*)::text || coalesce(max(r.note), '') FROM moderation_reporter l LEFT JOIN moderation_report r ON r.id = l.report_id WHERE l.reporter_id = '{}'",
        w.m1
    );
    assert_eq!(one::<String>(&su, &mine).await, "2a line");
    for (target, by_m1) in [(other, "1a line"), (said, "0")] {
        close(&su, &w, target, w.x).await;
        age(&su, target, 31).await;
        assert!(purge(&app, &w, cases(&su, target).await[0]).await.0);
        assert_eq!(one::<String>(&su, &mine).await, by_m1);
    }
    assert_eq!(
        states(&app, &w, w.m2, other).await,
        ["handled"],
        "a person who stayed keeps the veil"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_case_reminds_once_and_counts_from_the_first_report() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.owner, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    let case = cases(&su, said).await[0];
    let remind = || {
        let ws = w.ws;
        as_person(&app, ws, None, move |conn| {
            Box::pin(async move {
                Ok(sqlx::query_scalar::<_, Uuid>(
                    "SELECT * FROM momo_moderation_private.remind_case($1, $2)",
                )
                .bind(ws)
                .bind(case)
                .fetch_all(&mut *conn)
                .await?)
            })
        })
    };
    let due_in = format!("SELECT coalesce(round(extract(epoch FROM remind_at - now()) / 3600)::text, 'never') FROM moderation_case WHERE id = '{case}'");
    let hours = |n: i32| {
        format!("UPDATE moderation_case SET remind_at = remind_at - interval '{n} hours' WHERE id = '{case}'")
    };

    assert_eq!(one::<String>(&su, &due_in).await, "20");
    exec(&su, &hours(19)).await;
    file(&app, &w, w.m2, &message(said)).await;
    assert_eq!(
        one::<String>(&su, &due_in).await,
        "1",
        "a later report does not postpone it"
    );
    assert_eq!(remind().await.expect("ask"), Vec::<Uuid>::new(), "not yet");
    exec(&su, &hours(2)).await;
    w.role(&su, w.y, "member").await;
    let all = join_all((0..30).map(|_| remind())).await;
    let told: Vec<Vec<Uuid>> = all
        .into_iter()
        .map(|r| r.expect("ask"))
        .filter(|v| !v.is_empty())
        .collect();
    assert_eq!(
        told,
        [vec![w.x]],
        "one of thirty is told, and only who can see it now"
    );
    assert_eq!(one::<String>(&su, &due_in).await, "never");
    w.role(&su, w.y, "admin").await;
    file(&app, &w, w.guest, &message(said)).await;
    assert_eq!(cases(&su, said).await, [case]);
    assert_eq!(
        one::<String>(&su, &due_in).await,
        "20",
        "counted anew from the report that came after"
    );
    close(&su, &w, said, w.x).await;
    assert_eq!(
        remind().await.expect("ask"),
        Vec::<Uuid>::new(),
        "a closed case is quiet"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_copy_is_what_was_there_when_it_was_reported() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let copies = |target: Uuid| {
        format!(
            "SELECT row(r.subject_name, r.message_type, r.body, r.card_words, r.edited, cardinality(r.attachment_ids), r.avatar_media_id IS NOT NULL, \
                        encode(r.image, 'escape'), r.image_mime)::text \
               FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id WHERE c.target_id = '{target}' ORDER BY r.reported_at"
        )
    };

    // Any type of message. The words of the card come from the server; the body, the type and whether it was edited do not.
    let said = w.say(&su, w.room, w.m2, "first words").await;
    attach(&su, &w, said).await;
    exec(
        &su,
        &format!("UPDATE message SET type = 'tool_call' WHERE id = '{said}'"),
    )
    .await;
    let card = Report {
        words: vec!["run it".into(), "rm".into()],
        ..message(said)
    };
    file(&app, &w, w.m1, &card).await;
    exec(&su, &format!("UPDATE message SET type = 'system', body = 'other words', edited_at = now() WHERE id = '{said}'")).await;
    file(&app, &w, w.guest, &message(said)).await;
    exec(&su, &format!(
        "UPDATE message SET state = 'deleted', deleted_at = now(), body = NULL WHERE id = '{said}'; UPDATE member SET display_name = 'renamed' WHERE id = '{}'",
        w.m2
    ))
    .await;
    assert_eq!(
        rows(&app, w.ws, Some(w.y), &copies(said)).await,
        [
            r#"(m2,tool_call,"first words","{""run it"",rm}",f,1,f,,)"#,
            r#"(m2,system,"other words",{},t,1,f,,)"#
        ]
    );
    assert_eq!(
        file(&app, &w, w.m1, &message(said)).await.result,
        "not_found",
        "a deleted message cannot be reported"
    );

    // A confidential channel: the words, and nothing about files, not even that there were some.
    let said = w.say(&su, w.private, w.x, "plain words").await;
    attach(&su, &w, said).await;
    exec(&su, &format!(
        "INSERT INTO channel_file_policy (workspace_id, channel_id, is_confidential, export_scope, content_read_ceiling, organize_mode) \
         VALUES ('{}', '{}', true, 'channel_only', 'none', 'off')",
        w.ws, w.private
    ))
    .await;
    file(
        &app,
        &w,
        w.m1,
        &Report {
            words: vec!["card".into()],
            ..message(said)
        },
    )
    .await;
    assert_eq!(
        rows(&app, w.ws, Some(w.y), &copies(said)).await,
        [r#"(x,text,"plain words",{card},f,0,f,,)"#]
    );

    // A person: the name and the photo of that moment. The photo is held, not copied.
    let (photo, drawn) = (Uuid::new_v4(), Uuid::new_v4());
    let ws = w.ws;
    exec(&su, &format!(
        "INSERT INTO member_avatar_media (id, workspace_id, member_id, drive_file_id, name, mime, size_bytes, status) \
           VALUES ('{photo}', '{ws}', '{m2}', '{photo}', 'face.png', 'image/png', 9, 'complete'); \
         UPDATE member SET avatar_media_id = '{photo}' WHERE id = '{m2}'; \
         INSERT INTO agent_avatar_image (id, workspace_id, member_id, proposed_by, source, mime, width, height, size_bytes, sha256, bytes) \
           VALUES ('{drawn}', '{ws}', '{team}', '{team}', 'generated', 'image/png', 8, 8, 5, sha256('drawn'), 'drawn'); \
         UPDATE member SET avatar_image_id = '{drawn}' WHERE id = '{team}'",
        m2 = w.m2,
        team = w.team
    ))
    .await;
    for target in [w.m2, w.team] {
        file(&app, &w, w.m1, &member(target)).await;
    }
    exec(&su, &format!(
        "UPDATE member SET avatar_media_id = NULL, avatar_image_id = NULL, display_name = 'somebody else' WHERE workspace_id = '{ws}'; \
         DELETE FROM agent_avatar_image WHERE id = '{drawn}'"
    ))
    .await;
    assert_eq!(
        rows(&app, ws, Some(w.y), &copies(w.m2)).await,
        ["(renamed,,,{},f,0,t,,)"]
    );
    assert_eq!(
        rows(&app, ws, Some(w.y), &copies(w.team)).await,
        ["(team,,,{},f,0,f,drawn,image/png)"]
    );
    assert!(holds(&app, &w, photo).await);
    assert!(
        !holds(&app, &w, drawn).await,
        "a copied picture is not a held file"
    );

    // An expression keeps its picture in the case after the person who made it deletes it, once per case.
    let face = w.expression(&su, w.m2, None).await;
    file(&app, &w, w.m1, &expression(face, "face")).await;
    file(&app, &w, w.guest, &expression(face, "copyright")).await;
    exec(&su, &format!("UPDATE expression SET status = 'deleted' WHERE id = '{face}'; DELETE FROM expression_image WHERE expression_id = '{face}'")).await;
    assert_eq!(
        rows(&app, ws, Some(w.y), &copies(face)).await,
        [
            r#"(face,,,{},f,0,f,"large picture",image/png)"#,
            "(face,,,{},f,0,f,,)"
        ]
    );
}

// ---- the edges of the functions ----------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn who_may_report_and_what() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let (w, other) = (World::new(&su).await, World::new(&su).await);
    let nothing = |result: &str| Answer {
        result: result.into(),
        name_hidden: false,
        note_dropped: false,
        hide_expression: false,
        viewer_ids: vec![],
    };

    // Their own, themselves, what is not there or is deleted, what is in another workspace and what they cannot read.
    let mine = w.say(&su, w.room, w.m1, "words").await;
    let theirs = other.say(&su, other.room, other.m1, "words").await;
    let closed = w.say(&su, w.private, w.x, "words").await;
    let open = w.say(&su, w.room, w.x, "words").await;
    let (deleted, erased) = (
        w.say(&su, w.room, w.x, "words").await,
        w.seat(&su, "erased").await,
    );
    exec(
        &su,
        &format!(
            "UPDATE message SET state = 'deleted', deleted_at = now() WHERE id = '{deleted}'; \
         UPDATE member SET status = 'deleted', deleted_at = now() WHERE id = '{erased}'"
        ),
    )
    .await;
    for own in [message(mine), member(w.m1)] {
        assert_eq!(file(&app, &w, w.m1, &own).await, nothing("own"));
    }
    for target in [Uuid::new_v4(), theirs, closed, deleted] {
        assert_eq!(
            file(&app, &w, w.m2, &message(target)).await,
            nothing("not_found")
        );
    }
    for target in [other.m1, erased] {
        assert_eq!(
            file(&app, &w, w.m2, &member(target)).await,
            nothing("not_found")
        );
    }
    assert_eq!(
        file(&app, &w, w.m2, &expression(open, "other")).await,
        nothing("not_found"),
        "the kind is part of the name"
    );
    // A guest reads the channels they sit in, and no other public channel. A member may read any public channel.
    exec(&su, &format!("UPDATE membership SET left_at = now() WHERE channel_id = '{}' AND member_id IN ('{}', '{}')", w.room, w.guest, w.m2)).await;
    assert_eq!(
        file(&app, &w, w.guest, &message(open)).await,
        nothing("not_found")
    );
    assert_eq!(file(&app, &w, w.m2, &message(open)).await.result, "sent");
    assert_eq!(
        one::<i64>(
            &su,
            &format!(
                "SELECT count(*) FROM moderation_reporter WHERE workspace_id IN ('{}', '{}')",
                w.ws, other.ws
            )
        )
        .await,
        1,
        "what could not be reported left nothing"
    );

    // A line goes with "other" only; an expression takes one with any of its three reasons.
    let (pool, world) = (&app, &w);
    let refused = |r: Report| async move {
        code(
            &try_file(pool, world, world.m1, &r)
                .await
                .expect_err("refused"),
        )
    };
    let long: &'static str = Box::leak("가".repeat(501).into_boxed_str());
    for bad in [
        Report {
            note: Some("a line"),
            ..message(open)
        },
        Report {
            reason: "copyright",
            ..message(open)
        },
        Report {
            reason: "nonsense",
            ..message(open)
        },
        Report {
            reason: "other",
            note: Some(long),
            ..message(open)
        },
        Report {
            reason: "spam",
            ..expression(open, "other")
        },
        Report {
            kind: "channel",
            ..message(open)
        },
    ] {
        assert_eq!(refused(bad).await, "22023");
    }
    let face = w.expression(&su, w.m2, None).await;
    assert_eq!(
        file(
            &app,
            &w,
            w.m1,
            &Report {
                note: Some("a line"),
                ..expression(face, "face")
            }
        )
        .await
        .result,
        "sent"
    );
    let blank = Report {
        reason: "other",
        note: Some("  \n"),
        ..message(open)
    };
    assert!(!file(&app, &w, w.m1, &blank).await.note_dropped);

    // Only an active person of this workspace: not somebody suspended, not somebody who left, not an agent, not nobody.
    exec(&su, &format!(
        "UPDATE member SET status = 'suspended' WHERE id = '{}'; DELETE FROM workspace_membership WHERE member_id = '{}'",
        w.m2, w.guest
    ))
    .await;
    for who in [w.m2, w.guest, w.team, other.m1, Uuid::new_v4()] {
        let e = try_file(&app, &w, who, &message(open))
            .await
            .expect_err("refused");
        assert_eq!(code(&e), "42501");
    }
}

/// Every function that takes a workspace, called for the workspace of "w".
fn calls(w: &World) -> [String; 7] {
    let (ws, id) = (w.ws, w.m2);
    [
        format!("SELECT count(*) FROM momo_moderation_private.file_report('{ws}', 'member', '{id}', 'spam', NULL, '{{}}', false, NULL)"),
        format!("SELECT count(*) FROM momo_moderation_private.purge_due('{ws}', '{id}')"),
        format!("SELECT count(*) FROM momo_moderation_private.remind_case('{ws}', '{id}')"),
        format!("SELECT count(*) FROM (SELECT momo_moderation_private.holds_file('{ws}', '{id}')) AS q"),
        format!("SELECT count(*) FROM momo_moderation_private.close_case('{ws}', '{id}', 'keep', 'open', false, NULL)"),
        format!("SELECT count(momo_moderation_private.who_takes_down('{ws}', '{id}'))"),
        format!("SELECT count(*) FROM (SELECT momo_moderation_private.freeze_cases('{ws}', '{id}')) AS q"),
    ]
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn every_function_but_one_refuses_a_missing_or_foreign_workspace() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let (w, other) = (World::new(&su).await, World::new(&su).await);
    for (sql, bound) in calls(&w)
        .iter()
        .flat_map(|sql| [None, Some(other.ws), Some(w.ws)].map(|bound| (sql.clone(), bound)))
    {
        let mut tx = app.begin().await.expect("begin");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true), set_config('app.requester_member_id', $2, true)")
            .bind(bound.map(|id| id.to_string()).unwrap_or_default())
            .bind(w.m1.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind");
        let done: Result<i64, sqlx::Error> = sqlx::query_scalar(&sql).fetch_one(&mut *tx).await;
        match done {
            Ok(_) => assert_eq!(bound, Some(w.ws), "{sql}"),
            Err(e) => {
                assert_ne!(bound, Some(w.ws), "{sql}: {e}");
                assert_eq!(code(&DbError::from(e)), "42501", "{sql}");
            }
        }
    }

    // Two workspaces with a case each, both due; one more that is not.
    let mut due = Vec::new();
    for world in [&w, &other] {
        let said = world.say(&su, world.room, world.team, "words").await;
        file(&app, world, world.m1, &message(said)).await;
        age(&su, said, 181).await;
        due.push((world.ws, cases(&su, said).await[0]));
    }
    let young = w.say(&su, w.room, w.team, "words").await;
    file(&app, &w, w.m1, &message(young)).await;
    let young = cases(&su, young).await[0];

    // The function roles, looked at from inside. The one that files sees its workspace and no other; the one that looks
    // across workspaces sees due cases, and of those the ids and times.
    let inside = |role: &'static str, ws: String, sql: String| {
        let su = su.clone();
        async move {
            let mut tx = su.begin().await.expect("begin");
            sqlx::raw_sql(&format!(
                "SELECT set_config('app.workspace_id', '{ws}', true); SET LOCAL ROLE {role}"
            ))
            .execute(&mut *tx)
            .await
            .expect("become the function role");
            sqlx::query_scalar::<_, i64>(&sql)
                .fetch_one(&mut *tx)
                .await
                .map_err(DbError::from)
        }
    };
    for table in ["case", "report", "reporter"] {
        let mine = format!(
            "SELECT count(*) FROM moderation_{table} WHERE workspace_id = '{}'",
            w.ws
        );
        let theirs = format!(
            "SELECT count(*) FROM moderation_{table} WHERE workspace_id <> '{}'",
            w.ws
        );
        let bound = w.ws.to_string();
        assert_eq!(
            inside("momo_moderation_definer", bound.clone(), mine.clone())
                .await
                .expect("read"),
            2
        );
        assert_eq!(
            inside("momo_moderation_definer", bound, theirs)
                .await
                .expect("read"),
            0
        );
        assert_eq!(
            inside("momo_moderation_definer", String::new(), mine)
                .await
                .expect("read"),
            0
        );
    }
    let these = |ids: &[Uuid]| {
        ids.iter()
            .map(|id| format!("'{id}'"))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let all = these(&[due[0].1, due[1].1, young]);
    let looked = format!("SELECT count(*) FROM moderation_case WHERE id IN ({all}) AND workspace_id IS NOT NULL AND opened_at IS NOT NULL");
    assert_eq!(
        inside("momo_moderation_due_definer", String::new(), looked)
            .await
            .expect("read"),
        2,
        "the young case is not shown"
    );
    for column in [
        "target_id",
        "hidden_from",
        "only_for",
        "names_shown",
        "outcome",
    ] {
        let peek = format!("SELECT count({column}) FROM moderation_case");
        assert_eq!(
            code(
                &inside("momo_moderation_due_definer", String::new(), peek)
                    .await
                    .expect_err("closed")
            ),
            "42501"
        );
    }

    // due_cases finds both, without a workspace, and takes a limit.
    let found: Vec<(Uuid, Uuid)> =
        sqlx::query_as("SELECT * FROM momo_moderation_private.due_cases(200)")
            .fetch_all(&app)
            .await
            .expect("due cases");
    assert!(
        due.iter().all(|case| found.contains(case)) && found.iter().all(|(_, id)| *id != young)
    );
    let one_only: Vec<(Uuid, Uuid)> =
        sqlx::query_as("SELECT * FROM momo_moderation_private.due_cases(1)")
            .fetch_all(&app)
            .await
            .expect("due cases");
    assert_eq!(one_only.len(), 1);
    // One workspace cannot fill the list: 25 at a time.
    exec(&su, &format!(
        "INSERT INTO moderation_case (workspace_id, member_id, hidden_from, names_shown, opened_at, closed_at, outcome) \
         SELECT '{}', '{}', '{{}}', true, now() - interval '400 days', now() - interval '31 days', 'expired' FROM generate_series(1, 40)",
        w.ws, w.m2
    ))
    .await;
    let found: Vec<(Uuid, Uuid)> =
        sqlx::query_as("SELECT * FROM momo_moderation_private.due_cases(200)")
            .fetch_all(&app)
            .await
            .expect("due cases");
    assert_eq!(found.iter().filter(|(ws, _)| *ws == w.ws).count(), 25);
    assert!(
        found.contains(&due[1]),
        "the other workspace still gets its turn"
    );
}

// ---- roles -------------------------------------------------------------------------------------------------------

const ROLES: [&str; 10] = [
    "momo_app",
    "momo_relay",
    "momo_worker",
    "momo_notifier",
    "momo_platform_admin",
    "momo_helper_read",
    "momo_memory",
    "momo_key_ledger_worker",
    "momo_workspace_key_worker",
    "momo_github_signal_pr_worker",
];
const TABLES: [&str; 4] = [
    "moderation_case",
    "moderation_report",
    "moderation_reporter",
    "moderation_action",
];

/// The migration of the reports.
fn migration() -> String {
    migration_named("_moderation_reports.sql")
}

/// A migration, found by what it is called and not by its number.
fn migration_named(ending: &str) -> String {
    let dir = default_migrations_dir();
    let path = std::fs::read_dir(&dir)
        .expect("migrations")
        .map(|entry| entry.expect("entry").path())
        .find(|path| path.to_string_lossy().ends_with(ending))
        .expect("the migration of this test");
    std::fs::read_to_string(path).expect("read the migration")
}

/// The text of the migration between two marker lines.
fn section<'a>(text: &'a str, begin: &str, end: &str) -> &'a str {
    let from = text.find(begin).unwrap_or_else(|| panic!("no {begin}"));
    let to = text[from..].find(end).unwrap_or_else(|| panic!("no {end}"));
    &text[from..from + to]
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn each_role_holds_exactly_the_columns_written_down() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let may_read = |role: &str, table: &str, column: &str| match (role, table) {
        ("momo_app", "moderation_case") => {
            !["hidden_from", "only_for", "files_named_at"].contains(&column)
        }
        ("momo_app", _) => true,
        ("momo_notifier", "moderation_report") => column == "avatar_media_id",
        _ => false,
    };

    // All ten roles, also those this database was not given, after somebody granted them everything: the block takes it
    // back. In one transaction that is thrown away.
    let mut tx = su.begin().await.expect("begin");
    for role in ROLES {
        sqlx::raw_sql(&format!(
            "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{role}') THEN CREATE ROLE {role} NOLOGIN; END IF; END $$; \
             GRANT ALL ON {} TO {role}; GRANT UPDATE (note) ON moderation_action TO {role}; \
             GRANT ALL ON SCHEMA momo_moderation_private TO {role}; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA momo_moderation_private TO {role}",
            TABLES.join(", ")
        ))
        .execute(&mut *tx)
        .await
        .expect("grant everything");
    }
    // The migration that last issued the block.
    let text = migration_named("_moderation_desk.sql");
    sqlx::raw_sql(section(
        &text,
        "-- BEGIN moderation-lockdown",
        "-- END moderation-lockdown",
    ))
    .execute(&mut *tx)
    .await
    .expect("the lockdown block");
    let held: Vec<(String, String, String, String, bool)> = sqlx::query_as(
        "SELECT r, c.relname::text, a.attname::text, p, has_column_privilege(r, c.oid, a.attnum, p) \
           FROM unnest($1::text[]) AS r, pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped, \
                unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS p \
          WHERE c.oid = ANY (ARRAY(SELECT to_regclass('public.' || t) FROM unnest($2::text[]) AS t))",
    )
    .bind(ROLES.to_vec())
    .bind(TABLES.to_vec())
    .fetch_all(&mut *tx)
    .await
    .expect("column privileges");
    assert_eq!(
        held.len(),
        10 * 4 * 50,
        "ten roles, four privileges, every column of the four tables"
    );
    for (role, table, column, privilege, holds) in &held {
        let want = privilege == "SELECT" && may_read(role, table, column);
        assert_eq!(*holds, want, "{role} {privilege} {table}.{column}");
    }
    let whole: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT r, t, p FROM unnest($1::text[]) AS r, unnest($2::text[]) AS t, unnest(ARRAY['DELETE', 'TRUNCATE', 'TRIGGER']) AS p \
          WHERE has_table_privilege(r, 'public.' || t, p)",
    )
    .bind(ROLES.to_vec())
    .bind(TABLES.to_vec())
    .fetch_all(&mut *tx)
    .await
    .expect("table privileges");
    assert_eq!(whole, []);
    let runs: Vec<(String, String)> = sqlx::query_as(
        "SELECT r, p.proname::text FROM unnest($1::text[] || 'public'::text) AS r, pg_proc p \
          WHERE p.pronamespace = 'momo_moderation_private'::regnamespace AND has_function_privilege(r, p.oid, 'EXECUTE') ORDER BY 1, 2",
    )
    .bind(ROLES.to_vec())
    .fetch_all(&mut *tx)
    .await
    .expect("who runs what");
    let only_app = [
        "behind_member",
        "close_case",
        "due_cases",
        "due_files",
        "due_reminders",
        "file_report",
        "freeze_cases",
        "holds_file",
        "purge_due",
        "remind_case",
        "requester_is_admin",
        "who_takes_down",
    ];
    assert_eq!(
        runs,
        only_app.map(|f| ("momo_app".to_string(), f.to_string()))
    );
    tx.rollback().await.expect("rollback");

    // The four that log in, against the tables as they are: the columns above answer, every other one and every write does not.
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.team, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    let logins = [
        ("momo_app", app.clone()),
        ("momo_notifier", momo_notifier_pool_with_max(1).await),
        ("momo_worker", momo_worker_pool_with_max(1).await),
        ("momo_relay", momo_relay_pool_with_max(1).await),
    ];
    for (role, pool) in &logins {
        for (table, column) in held
            .iter()
            .map(|h| (&h.1, &h.2))
            .collect::<std::collections::BTreeSet<_>>()
        {
            let read = sqlx::query(&format!("SELECT {column} FROM {table}"))
                .fetch_all(pool)
                .await;
            assert_eq!(
                read.is_ok(),
                may_read(role, table, column),
                "{role} {table}.{column}: {read:?}"
            );
        }
        for table in TABLES {
            for write in [
                format!("DELETE FROM {table}"),
                format!("UPDATE {table} SET id = id"),
                format!("INSERT INTO {table} (id) VALUES (gen_random_uuid())"),
                format!("SELECT id FROM {table} FOR UPDATE"),
            ] {
                let e = sqlx::query(&write)
                    .execute(pool)
                    .await
                    .expect_err("no writes");
                assert_eq!(code(&DbError::from(e)), "42501", "{role}: {write}");
            }
        }
    }
    for inner in [
        "admins_of(gen_random_uuid())",
        "viewers_of(gen_random_uuid(), '{}', NULL)",
        "own_report_allows(gen_random_uuid(), gen_random_uuid(), gen_random_uuid())",
        "expire_cases(gen_random_uuid(), '{}')",
        "place_report(gen_random_uuid(), gen_random_uuid(), 'member', gen_random_uuid(), 'spam', NULL, '{}', false, NULL, NULL)",
    ] {
        let e = sqlx::query(&format!("SELECT momo_moderation_private.{inner}")).execute(&app).await.expect_err("inner");
        assert_eq!(code(&DbError::from(e)), "42501", "{inner}");
    }
}

// ---- where a name could leak -------------------------------------------------------------------------------------

/// How many rows of every table mention a text, in any column.
async fn mentions(su: &PgPool, text: &str) -> BTreeMap<String, i64> {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT c.oid::regclass::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1",
    )
    .fetch_all(su)
    .await
    .expect("tables");
    assert!(
        tables.len() > 150,
        "every table is looked at: {}",
        tables.len()
    );
    let mut found = BTreeMap::new();
    for table in tables {
        let n = one::<i64>(
            su,
            &format!("SELECT count(*) FROM {table} AS t WHERE t::text LIKE '%{text}%'"),
        )
        .await;
        if n > 0 {
            found.insert(table, n);
        }
    }
    found
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_reporter_is_in_one_table_only() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let id = w.m1.to_string();
    let mut targets = vec![member(w.owner), member(w.pending)];
    for author in [w.owner, w.team, w.personal, w.pending, w.hook] {
        targets.push(message(w.say(&su, w.room, author, "words").await));
    }
    for _ in 0..15 {
        targets.push(expression(w.expression(&su, w.m2, None).await, "copyright"));
    }
    let before = mentions(&su, &id).await;
    let mut results = Vec::new();
    for target in &targets {
        results.push(file(&app, &w, w.m1, target).await.result);
    }
    // One with a line that names the person, then a twenty-first and twenty-second that are refused.
    let refused = results.iter().filter(|r| *r == "over_limit").count();
    assert_eq!((results.len(), refused), (22, 2));
    let mut after = mentions(&su, &id).await;
    assert_eq!(after.remove("moderation_reporter"), Some(20));
    assert_eq!(
        after, before,
        "no other table gained a row that names the person who reported"
    );

    // The line somebody writes is kept with the copy and nowhere else, and not at all when the name is hidden.
    let marker: &'static str = Box::leak(format!("only I know {}", w.ws).into_boxed_str());
    let said = w.say(&su, w.room, w.team, "words").await;
    let noted = Report {
        reason: "other",
        note: Some(marker),
        ..message(said)
    };
    file(&app, &w, w.m2, &noted).await;
    assert_eq!(
        mentions(&su, marker).await,
        BTreeMap::from([("moderation_report".to_string(), 1)])
    );
    file(
        &app,
        &w,
        w.guest,
        &Report {
            unknown: Some(true),
            ..noted.clone()
        },
    )
    .await;
    assert_eq!(
        mentions(&su, marker).await,
        BTreeMap::from([("moderation_report".to_string(), 1)])
    );

    // What PostgreSQL sends with an error is what it writes to its own log. A row that breaks a constraint comes with the
    // whole row in the detail, unless the role that wrote it is under row-level security, as the function's role is. The
    // second call is the control: the same report by a role that is not.
    let said = w.say(&su, w.room, w.team, "words").await;
    let calls = [
        (
            "momo_app",
            "file_report($1, 'message', $2, 'other', $3, '{}', false, NULL)".to_string(),
            false,
        ),
        (
            "NONE",
            format!(
                "place_report($1, '{}', 'message', $2, 'other', $3, '{{}}', false, NULL, NULL)",
                w.m2
            ),
            true,
        ),
    ];
    for (table, broken) in [
        ("moderation_report", "reason <> 'other'"),
        ("moderation_reporter", "state <> 'received'"),
    ] {
        for (role, call, named) in &calls {
            let mut tx = su.begin().await.expect("begin");
            sqlx::raw_sql(&format!(
                "ALTER TABLE {table} ADD CONSTRAINT broken CHECK ({broken}) NOT VALID; SET LOCAL ROLE {role}; \
                 SELECT set_config('app.workspace_id', '{}', true), set_config('app.requester_member_id', '{}', true)",
                w.ws, w.m2
            ))
            .execute(&mut *tx)
            .await
            .expect("a constraint that the report breaks");
            let done = sqlx::query(&format!("SELECT * FROM momo_moderation_private.{call}"))
                .bind(w.ws)
                .bind(said)
                .bind(marker)
                .fetch_one(&mut *tx)
                .await;
            let Err(sqlx::Error::Database(e)) = done else {
                panic!("{table}: the constraint must refuse the report")
            };
            assert!(e.is_check_violation(), "{table}: {e}");
            let sent = format!("{e:?}");
            let names = [marker, &w.m2.to_string(), &said.to_string()];
            assert_eq!(
                names.iter().any(|name| sent.contains(name)),
                *named,
                "{table}: {sent}"
            );
        }
    }
}

// ---- expressions -------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_old_expression_reports_move_once() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let (w, alone) = (World::new(&su).await, World::new(&su).await);
    for admin in [alone.x, alone.y] {
        alone.role(&su, admin, "member").await;
    }
    let [uploaded, proposed, deleted, own] = [
        w.expression(&su, w.m2, None).await,
        w.expression(&su, w.x, Some(w.team)).await,
        w.expression(&su, w.m2, None).await,
        w.expression(&su, w.m2, None).await,
    ];
    let unseen = alone.expression(&su, alone.owner, None).await;
    exec(
        &su,
        &format!("UPDATE expression SET status = 'deleted' WHERE id = '{deleted}'"),
    )
    .await;
    let old = |w: &World, face: Uuid, by: Uuid, reason: &str, note: &str| {
        format!(
            "INSERT INTO expression_report (workspace_id, expression_id, reporter_id, reason, detail, created_at) \
               VALUES ('{ws}', '{face}', '{by}', '{reason}', {note}, now() - interval '3 days'); \
             INSERT INTO audit_log (workspace_id, actor_member_id, subject_member_id, action, target_type, target_id, detail, ip_addr) \
               VALUES ('{ws}', '{by}', '{by}', 'expression.hidden', 'expression', '{face}', '{{\"version\":\"7\"}}', '192.0.2.1');",
            ws = w.ws
        )
    };
    let long = format!("'{}'", "가".repeat(500));
    exec(
        &su,
        &[
            old(&w, uploaded, w.m1, "other", &long),
            old(&w, uploaded, w.guest, "copyright", "NULL"),
            old(&w, proposed, w.m1, "other", "'I am the one who asked'"),
            old(&w, deleted, w.m1, "face", "NULL"),
            old(&w, own, w.m2, "other", "''"),
            old(&alone, unseen, alone.m1, "other", "'a line'"),
        ]
        .concat(),
    )
    .await;
    // Twenty-five more of one person within the hour, and one of somebody who has left since.
    for _ in 0..25 {
        let face = w.expression(&su, w.m2, None).await;
        exec(
            &su,
            &old(&w, face, w.m1, "other", "NULL").replace("3 days", "10 minutes"),
        )
        .await;
    }
    let left = w.seat(&su, "left").await;
    exec(&su, &old(&w, own, left, "face", "NULL")).await;
    exec(
        &su,
        &format!("DELETE FROM workspace_membership WHERE member_id = '{left}'"),
    )
    .await;
    let audits = "SELECT concat_ws(' ', count(*), count(actor_member_id), count(subject_member_id), count(ip_addr), count(DISTINCT target_id)) \
                    FROM audit_log WHERE action = 'expression.hidden' AND workspace_id IN ";
    let audits = format!("{audits}('{}', '{}')", w.ws, alone.ws);
    assert_eq!(one::<String>(&su, &audits).await, "32 32 32 32 30");
    // What the same person did to the same expression in another way keeps its names.
    let kept = audits.replace("expression.hidden", "expression.deleted");
    exec(
        &su,
        &format!(
            "INSERT INTO audit_log (workspace_id, actor_member_id, subject_member_id, action, target_type, target_id, ip_addr) \
               VALUES ('{}', '{by}', '{by}', 'expression.deleted', 'expression', '{deleted}', '192.0.2.1')",
            w.ws,
            by = w.m1
        ),
    )
    .await;

    // The two sections of the migration, as the later one that drops the old table will run them again.
    let text = migration();
    let sections = format!(
        "BEGIN; {}\n{}\nCOMMIT;",
        section(&text, "-- AUDIT SCRUB START", "-- AUDIT SCRUB END"),
        section(&text, "-- MOVE START", "-- MOVE END")
    );
    let moved = |face: Uuid| {
        format!(
            "SELECT row(r.reason, char_length(r.note), encode(r.image, 'escape'), c.names_shown, c.remind_at, c.closed_at, \
                        now() - r.reported_at > interval '2 days', now() - c.opened_at < interval '1 day')::text \
               FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id WHERE c.target_id = '{face}' ORDER BY r.reason DESC"
        )
    };
    for round in ["first", "again"] {
        exec(&su, &sections).await;
        assert_eq!(
            one::<i64>(&su, "SELECT count(*) FROM expression_report").await,
            0,
            "{round}"
        );
        assert_eq!(
            one::<String>(&su, &audits).await,
            "32 0 0 0 30",
            "{round}: the rows stay, the names go"
        );
        assert_eq!(one::<String>(&su, &kept).await, "1 1 1 1 1", "{round}");
        assert_eq!(
            rows(&app, w.ws, Some(w.y), &moved(uploaded)).await,
            [
                r#"(other,500,"large picture",t,,,t,t)"#,
                "(copyright,,,t,,,t,t)"
            ],
            "{round}"
        );
        // An agent proposed it: SQL cannot tell who asked, so no name and no line, and not for the person who approved it.
        assert_eq!(
            rows(&app, w.ws, Some(w.y), &moved(proposed)).await,
            [r#"(other,,"large picture",f,,,t,t)"#],
            "{round}"
        );
        assert_eq!(
            rows(&app, w.ws, Some(w.x), &moved(proposed)).await,
            Vec::<String>::new(),
            "{round}"
        );
        assert_eq!(
            cases(&su, deleted).await.len() + cases(&su, unseen).await.len(),
            0,
            "{round}: nothing to look at, nobody to look"
        );
        assert_eq!(
            states(&app, &w, w.m1, deleted).await,
            ["handled"],
            "{round}"
        );
        assert_eq!(
            states(&app, &alone, alone.m1, unseen).await,
            ["no_viewer"],
            "{round}"
        );
        assert_eq!(
            states(&app, &w, w.m1, proposed).await,
            ["received"],
            "{round}"
        );
        let lines = format!(
            "SELECT count(*) FROM moderation_reporter WHERE workspace_id IN ('{}', '{}')",
            w.ws, alone.ws
        );
        assert_eq!(
            one::<i64>(&su, &lines).await,
            32,
            "{round}: every old row has its line"
        );
    }

    // A server of the previous release keeps writing to the old table. Its rows join what is there.
    exec(&su, &old(&w, uploaded, w.x, "face", "NULL")).await;
    exec(&su, &old(&w, uploaded, w.m1, "copyright", "NULL")).await;
    exec(&su, &sections).await;
    assert_eq!(cases(&su, uploaded).await.len(), 1);
    assert_eq!(rows(&app, w.ws, Some(w.y), &moved(uploaded)).await.len(), 3);
    assert_eq!(states(&app, &w, w.m1, uploaded).await, ["received"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_move_lets_a_report_of_the_previous_release_finish_first() {
    let _guard = test_lock().await;
    let (su, _) = setup().await;
    let w = World::new(&su).await;
    let (ws, face) = (w.ws, w.expression(&su, w.m2, None).await);
    let old = |by: Uuid| {
        format!("INSERT INTO expression_report (workspace_id, expression_id, reporter_id, reason) VALUES ('{ws}', '{face}', '{by}', 'other')")
    };
    exec(&su, &old(w.m1)).await;

    // The previous release takes a report: the catalogue, then the row of the expression, then the old table.
    let mut report = su.begin().await.expect("begin");
    sqlx::raw_sql(&format!(
        "INSERT INTO expression_catalog (workspace_id) VALUES ('{ws}') ON CONFLICT DO NOTHING; \
         SELECT version FROM expression_catalog WHERE workspace_id = '{ws}' FOR UPDATE; \
         SELECT id FROM expression WHERE id = '{face}' FOR UPDATE"
    ))
    .execute(&mut *report)
    .await
    .expect("the locks of a report");
    let text = migration();
    let sections = format!(
        "BEGIN; {}\n{}\n{}\nCOMMIT;",
        section(&text, "-- MOVE LOCK START", "-- MOVE LOCK END"),
        section(&text, "-- AUDIT SCRUB START", "-- AUDIT SCRUB END"),
        section(&text, "-- MOVE START", "-- MOVE END")
    );
    let pool = su.clone();
    let moving = tokio::spawn(async move { exec(&pool, &sections).await });
    let waiting = "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() \
                      AND wait_event_type = 'Lock' AND query LIKE '%MOVE LOCK START%' AND pid <> pg_backend_pid()";
    let mut met = false;
    for _ in 0..2_000 {
        met = one::<i64>(&su, waiting).await > 0;
        if met {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert!(met, "the move did not meet the report");
    sqlx::raw_sql(&format!(
        "{}; UPDATE expression SET status = 'hidden', version = version + 1 WHERE id = '{face}'",
        old(w.guest)
    ))
    .execute(&mut *report)
    .await
    .expect("the report goes on: nobody waits for it and is waited for");
    report.commit().await.expect("commit");
    moving.await.expect("the move ends too");
    let both = format!("SELECT count(*) FROM moderation_reporter WHERE target_id = '{face}' AND state = 'received'");
    assert_eq!(
        one::<i64>(&su, &both).await,
        2,
        "and takes both reports along"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_hidden_expression_comes_back_only_through_its_case() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let face = w.expression(&su, w.m2, None).await;
    let hide = format!(
        "UPDATE expression SET status = 'hidden', version = version + 1 WHERE id = '{face}'"
    );
    let answer = file(&app, &w, w.m1, &expression(face, "other")).await;
    assert!(answer.hide_expression);
    exec(&su, &hide).await;
    let case = cases(&su, face).await[0];

    // The way the closing function will do it: the action and the update in one transaction, as momo_app for an administrator.
    let restore = |action: &'static str, in_one: bool, about: Uuid| {
        let (su, w) = (su.clone(), &w);
        async move {
            let act = format!(
                "INSERT INTO moderation_action (workspace_id, case_id, actor_id, action) VALUES ('{}', '{about}', '{}', '{action}')",
                w.ws, w.y
            );
            if !in_one {
                exec(&su, &act).await;
            }
            let mut tx = su.begin().await.expect("begin");
            if in_one {
                sqlx::query(&act)
                    .execute(&mut *tx)
                    .await
                    .expect("the action");
            }
            sqlx::raw_sql(&format!(
                "SET LOCAL ROLE momo_app; SELECT set_config('app.workspace_id', '{}', true), set_config('app.requester_member_id', '{}', true)",
                w.ws, w.y
            ))
            .execute(&mut *tx)
            .await
            .expect("bind");
            let done = sqlx::query(
                "UPDATE expression SET status = 'active', version = version + 1 WHERE id = $1",
            )
            .bind(face)
            .execute(&mut *tx)
            .await
            .map_err(DbError::from);
            match done {
                Ok(_) => tx
                    .commit()
                    .await
                    .map(|()| "back".to_string())
                    .expect("commit"),
                Err(e) => code(&e),
            }
        }
    };
    let elsewhere = w.expression(&su, w.m2, None).await;
    file(&app, &w, w.m1, &expression(elsewhere, "other")).await;
    let elsewhere = cases(&su, elsewhere).await[0];
    assert_eq!(
        restore("keep", true, case).await,
        "23514",
        "another action does not bring it back"
    );
    assert_eq!(
        restore("restore_expression", true, elsewhere).await,
        "23514",
        "nor does another expression's case"
    );
    assert_eq!(
        restore("restore_expression", false, case).await,
        "23514",
        "nor does an earlier transaction"
    );
    exec(
        &su,
        &format!("DELETE FROM moderation_action WHERE case_id = '{case}'"),
    )
    .await;
    assert_eq!(restore("restore_expression", true, case).await, "back");
    close(&su, &w, face, w.y).await;

    // Restored by an administrator: "other" opens a case and leaves it in place, copyright and a face hide it all the same.
    let again = file(&app, &w, w.m1, &expression(face, "other")).await;
    assert_eq!(
        (again.result.as_str(), again.hide_expression),
        ("sent", false)
    );
    let raised = file(&app, &w, w.m1, &expression(face, "copyright")).await;
    assert_eq!(
        (raised.result.as_str(), raised.hide_expression),
        ("sent", true)
    );
    let reasons = format!(
        "SELECT r.reason FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id WHERE c.target_id = '{face}' AND c.closed_at IS NULL"
    );
    assert_eq!(
        rows(&app, w.ws, Some(w.y), &reasons).await,
        ["copyright"],
        "one report, with the reason that cannot be restored"
    );
    assert!(
        file(&app, &w, w.guest, &expression(face, "face"))
            .await
            .hide_expression
    );

    // Every other rule of the trigger is as it was, also for a role that cannot read the case tables.
    exec(&su, &hide).await;
    for broken in [
        "stays_hidden = false",
        "name = 'other_name'",
        "status = 'deleted', created_by = proposed_by",
        "status = 'active'",
    ] {
        let done = sqlx::query(&format!(
            "UPDATE expression SET {broken} WHERE id = '{face}'"
        ))
        .execute(&su)
        .await;
        assert_eq!(
            code(&DbError::from(done.expect_err(broken))),
            "23514",
            "{broken}"
        );
    }
    let mut tx = su.begin().await.expect("begin");
    sqlx::raw_sql(&format!(
        "SET LOCAL ROLE momo_worker; UPDATE expression SET status = 'deleted' WHERE id = '{face}'"
    ))
    .execute(&mut *tx)
    .await
    .expect("a role with no access to the case tables still makes the other changes");
}

// ---- the desk ----------------------------------------------------------------------------------------------------

const OPEN: SeenCase = SeenCase::Open;
const KEPT: SeenCase = SeenCase::Kept;

fn remove(seen: SeenCase, delete_message: bool) -> DeskPress<'static> {
    DeskPress::RemoveMember {
        seen,
        delete_message,
    }
}

async fn press(
    app: &PgPool,
    w: &World,
    me: Uuid,
    case: Uuid,
    button: DeskPress<'static>,
) -> DeskVerdict {
    let ws = w.ws;
    as_person(app, ws, Some(me), move |conn| {
        Box::pin(async move { close_case_in_tx(conn, ws, case, button).await })
    })
    .await
    .expect("press a button")
}

async fn who_takes_down(app: &PgPool, w: &World, me: Uuid, case: Uuid) -> Option<TakeDownBy> {
    let ws = w.ws;
    as_person(app, ws, Some(me), move |conn| {
        Box::pin(async move { who_takes_down_in_tx(conn, ws, case).await })
    })
    .await
    .expect("ask")
}

fn done(verdict: DeskVerdict) -> DeskWork {
    match verdict {
        DeskVerdict::Done(work) => work,
        other => panic!("not done: {other:?}"),
    }
}

/// The new role, and the freeze that belongs to it, as one transaction.
async fn rise(app: &PgPool, w: &World, member: Uuid, role: &'static str) {
    let ws = w.ws;
    as_person(app, ws, Some(w.owner), move |conn| {
        Box::pin(async move { raise(conn, ws, member, role).await })
    })
    .await
    .expect("a new role");
}

async fn raise(conn: &mut PgConnection, ws: Uuid, member: Uuid, role: &str) -> Result<(), DbError> {
    sqlx::query("UPDATE workspace_membership SET role = $3::membership_role WHERE workspace_id = $1 AND member_id = $2")
        .bind(ws)
        .bind(member)
        .bind(role)
        .execute(&mut *conn)
        .await?;
    freeze_cases_in_tx(conn, ws, member).await
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_may_not_see_a_case_gets_the_answer_of_a_missing_one() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let (w, other) = (World::new(&su).await, World::new(&su).await);
    let said = w.say(&su, w.room, w.owner, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    let case = cases(&su, said).await[0];
    let later = w.seat(&su, "later").await;
    let buttons = [
        DeskPress::Keep(OPEN),
        DeskPress::Keep(KEPT),
        DeskPress::DeleteMessage(OPEN),
        remove(OPEN, true),
        DeskPress::RestoreExpression(OPEN),
        DeskPress::DeleteExpression(OPEN),
        DeskPress::Note("words"),
    ];

    // Somebody is busy with the case for as long as this block runs. Whoever cannot see it is answered all the same.
    let mut busy = su.begin().await.expect("begin");
    sqlx::query("SELECT 1 FROM moderation_case WHERE id = $1 FOR UPDATE")
        .bind(case)
        .execute(&mut *busy)
        .await
        .expect("hold the case");
    for (world, who) in [
        (&w, w.owner),
        (&w, later),
        (&w, w.m1),
        (&w, w.guest),
        (&w, w.team),
        (&other, other.owner),
    ] {
        for button in buttons {
            for case in [case, Uuid::new_v4()] {
                assert_eq!(
                    press(&app, world, who, case, button).await,
                    DeskVerdict::NotFound,
                    "{button:?}"
                );
            }
        }
        assert_eq!(who_takes_down(&app, world, who, case).await, None);
    }
    busy.rollback().await.expect("let go");

    // Control: x can. And an administrator who was made a member while waiting for the case cannot any more.
    let mut demotion = su.begin().await.expect("begin");
    sqlx::raw_sql(&format!(
        "SELECT 1 FROM moderation_case WHERE id = '{case}' FOR UPDATE; \
         UPDATE workspace_membership SET role = 'member' WHERE member_id = '{}'",
        w.y
    ))
    .execute(&mut *demotion)
    .await
    .expect("demote y");
    let (verdict, ()) = tokio::join!(press(&app, &w, w.y, case, DeskPress::Keep(OPEN)), async {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        demotion.commit().await.expect("commit");
    });
    assert_eq!(verdict, DeskVerdict::NotFound);
    done(press(&app, &w, w.x, case, DeskPress::Keep(OPEN)).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn thirty_presses_end_a_case_once() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.m2, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    let case = cases(&su, said).await[0];
    // The case is held until every connection waits for it. Otherwise one press could be over before the next one starts.
    let mut busy = su.begin().await.expect("begin");
    sqlx::query("SELECT 1 FROM moderation_case WHERE id = $1 FOR UPDATE")
        .bind(case)
        .execute(&mut *busy)
        .await
        .expect("hold the case");
    let presses = join_all((0..30).map(|n| {
        let (app, w) = (&app, &w);
        let button = [DeskPress::Keep(OPEN), DeskPress::DeleteMessage(OPEN)][n % 2];
        async move { press(app, w, [w.x, w.y, w.owner][n % 3], case, button).await }
    }));
    let (all, ()) = tokio::join!(presses, async {
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
        busy.rollback().await.expect("let go");
    });
    let ended = all
        .iter()
        .filter(|verdict| matches!(verdict, DeskVerdict::Done(_)))
        .count();
    let late = all
        .iter()
        .filter(|verdict| **verdict == DeskVerdict::CaseClosed)
        .count();
    assert_eq!((ended, late), (1, 29));
    let actions = format!("SELECT count(*) FROM moderation_action WHERE case_id = '{case}'");
    assert_eq!(one::<i64>(&su, &actions).await, 1);
}

/// Whoever came first is through but has not committed. That happens once the other one waits for it.
async fn commit_when_waited_for(
    su: &PgPool,
    first: sqlx::Transaction<'static, sqlx::Postgres>,
    second: &str,
) {
    let waiting = format!(
        "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%{second}%'"
    );
    let started = std::time::Instant::now();
    while one::<i64>(su, &waiting).await == 0 {
        assert!(started.elapsed().as_secs() < 5, "{second} did not wait");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    first.commit().await.expect("commit");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_end_and_a_report_at_the_same_moment_leave_nobody_waiting() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let begin = async |me: Uuid| {
        let mut tx = app.begin().await.expect("begin");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true), set_config('app.requester_member_id', $2, true)")
            .bind(w.ws.to_string())
            .bind(me.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind");
        tx
    };
    for round in 0..30 {
        // A new message and new reporters every time: a person may report only so often in a day.
        let said = w.say(&su, w.room, w.team, "words").await;
        let [first, second] = [w.seat(&su, "first").await, w.seat(&su, "second").await];
        file(&app, &w, first, &message(said)).await;
        let case = cases(&su, said).await[0];
        let end_comes_first = round % 2 == 0;
        if end_comes_first {
            let mut end = begin(w.x).await;
            let verdict = close_case_in_tx(&mut end, w.ws, case, DeskPress::Keep(OPEN)).await;
            done(verdict.expect("press"));
            let target = message(said);
            let report = file(&app, &w, second, &target);
            let (answer, ()) =
                tokio::join!(report, commit_when_waited_for(&su, end, "file_report"));
            assert_eq!(answer.result, "sent", "round {round}");
        } else {
            let mut report = begin(second).await;
            let filed: String = sqlx::query_scalar(
                "SELECT result FROM momo_moderation_private.file_report($1, 'message', $2, 'spam', NULL, '{}', false, '{}')",
            )
            .bind(w.ws)
            .bind(said)
            .fetch_one(&mut *report)
            .await
            .expect("file");
            assert_eq!(filed, "sent", "round {round}");
            let end = press(&app, &w, w.x, case, DeskPress::Keep(OPEN));
            let (verdict, ()) =
                tokio::join!(end, commit_when_waited_for(&su, report, "close_case"));
            done(verdict);
        }
        // Too late for the case, the second report opens one of its own. In time, it ends with it.
        let (state, how_many) = if end_comes_first {
            ("received", 2)
        } else {
            ("handled", 1)
        };
        assert_eq!(
            states(&app, &w, first, said).await,
            ["handled"],
            "round {round}"
        );
        assert_eq!(
            states(&app, &w, second, said).await,
            [state],
            "round {round}"
        );
        assert_eq!(cases(&su, said).await.len(), how_many, "round {round}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_record_says_what_was_done() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let recorded = |case: Uuid| {
        format!(
            "SELECT concat_ws(' ', c.outcome, c.closed_by = '{x}', c.remind_at IS NULL, \
                    (SELECT string_agg(a.action || CASE WHEN a.message_deleted THEN '+message' ELSE '' END, ',' ORDER BY a.action) \
                       FROM moderation_action a WHERE a.case_id = c.id), \
                    (SELECT string_agg(DISTINCT l.state, ',') FROM moderation_reporter l JOIN moderation_report r ON r.id = l.report_id WHERE r.case_id = c.id)) \
               FROM moderation_case c WHERE c.id = '{case}'",
            x = w.x
        )
    };
    let (gone, leaver) = (Uuid::new_v4(), Uuid::new_v4());
    for id in [gone, leaver] {
        exec(&su, &format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ('{id}', '{}', 'human', 'gone', '{id}')",
            w.ws
        ))
        .await;
    }

    // What was reported, the button, and then: the outcome and the action on record, and whether the server has a message
    // to delete and somebody to remove.
    for (target, button, outcome, action, message_too, person_too) in [
        (
            Some(w.m2),
            DeskPress::Keep(OPEN),
            "kept",
            "keep",
            false,
            false,
        ),
        (
            Some(w.m2),
            DeskPress::DeleteMessage(OPEN),
            "message_deleted",
            "delete_message",
            true,
            false,
        ),
        (
            Some(w.team),
            DeskPress::DeleteMessage(OPEN),
            "message_deleted",
            "delete_message",
            true,
            false,
        ),
        (
            Some(w.m2),
            remove(OPEN, true),
            "message_deleted_member_removed",
            "remove_member+message",
            true,
            true,
        ),
        (
            Some(w.m2),
            remove(OPEN, false),
            "member_removed",
            "remove_member",
            false,
            true,
        ),
        // They left by themselves. What is written down is what happened, not what was pressed.
        (
            Some(gone),
            remove(OPEN, true),
            "message_deleted",
            "delete_message",
            true,
            false,
        ),
        (
            Some(gone),
            remove(OPEN, false),
            "kept",
            "keep",
            false,
            false,
        ),
    ] {
        let author = target.expect("an author");
        let said = w.say(&su, w.room, author, "words").await;
        file(&app, &w, w.guest, &message(said)).await;
        let case = cases(&su, said).await[0];
        let work = done(press(&app, &w, w.x, case, button).await);
        assert_eq!(
            work,
            DeskWork {
                outcome: Some(outcome.into()),
                message_to_delete: message_too.then_some(said),
                member_to_remove: person_too.then_some(author),
                expression_to_change: None,
                told: sorted(vec![w.owner, w.x, w.y, w.guest]),
            },
            "{button:?}"
        );
        assert_eq!(
            one::<String>(&su, &recorded(case)).await,
            format!("{outcome} t t {action} handled"),
            "{button:?}"
        );
        exec(
            &su,
            "DELETE FROM moderation_reporter WHERE reported_at IS NOT NULL",
        )
        .await;
    }

    // Somebody who is reported as a person, and left before anybody looked.
    exec(&su, &format!(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{}', '{leaver}', 'member')", w.ws
    ))
    .await;
    file(&app, &w, w.m1, &member(leaver)).await;
    exec(
        &su,
        &format!("DELETE FROM workspace_membership WHERE member_id = '{leaver}'"),
    )
    .await;
    let case = cases(&su, leaver).await[0];
    let nothing_left = DeskWork {
        outcome: Some("kept".into()),
        message_to_delete: None,
        member_to_remove: None,
        expression_to_change: None,
        told: sorted(vec![w.owner, w.x, w.y, w.m1]),
    };
    assert_eq!(
        done(press(&app, &w, w.x, case, remove(OPEN, true)).await),
        nothing_left,
        "there is no message to delete either"
    );
    // And again from there: there is still nothing to do, and no second line says so.
    assert_eq!(
        done(press(&app, &w, w.x, case, remove(KEPT, true)).await),
        nothing_left
    );
    assert_eq!(
        one::<String>(&su, &recorded(case)).await,
        "kept t t keep handled"
    );

    // Kept by mistake: one more end, with the day of the first one. Then it is over.
    let said = w.say(&su, w.room, w.m2, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    let case = cases(&su, said).await[0];
    done(press(&app, &w, w.y, case, DeskPress::Keep(OPEN)).await);
    exec(&su, &format!("UPDATE moderation_case SET closed_at = closed_at - interval '3 days' WHERE id = '{case}'")).await;
    let first_day = format!("SELECT closed_at::text FROM moderation_case WHERE id = '{case}'");
    let first_day = (one::<String>(&su, &first_day).await, first_day);
    for stale in [
        DeskPress::Keep(OPEN),
        DeskPress::Keep(KEPT),
        DeskPress::DeleteMessage(OPEN),
        remove(OPEN, false),
    ] {
        assert_eq!(
            press(&app, &w, w.x, case, stale).await,
            DeskVerdict::CaseClosed,
            "{stale:?}"
        );
    }
    let work = done(press(&app, &w, w.x, case, DeskPress::DeleteMessage(KEPT)).await);
    assert_eq!(work.message_to_delete, Some(said));
    assert_eq!(
        one::<String>(&su, &recorded(case)).await,
        "message_deleted t t delete_message,keep handled"
    );
    assert_eq!(
        one::<String>(&su, &first_day.1).await,
        first_day.0,
        "it is emptied when it would have been"
    );
    for over in [OPEN, KEPT] {
        assert_eq!(
            press(&app, &w, w.y, case, remove(over, true)).await,
            DeskVerdict::CaseClosed
        );
    }

    // Notes, before the end and after it, and only the viewers are told.
    let note = press(&app, &w, w.x, case, DeskPress::Note("  a memo ")).await;
    assert_eq!(
        done(note),
        DeskWork {
            outcome: Some("message_deleted".into()),
            message_to_delete: None,
            member_to_remove: None,
            expression_to_change: None,
            told: sorted(vec![w.owner, w.x, w.y]),
        }
    );
    let notes =
        format!("SELECT string_agg(note, ',') FROM moderation_action WHERE case_id = '{case}'");
    assert_eq!(one::<String>(&su, &notes).await, "a memo");
    exec(&su, &format!("UPDATE moderation_case SET opened_at = opened_at - interval '60 days', closed_at = closed_at - interval '40 days' WHERE id = '{case}'")).await;
    assert!(purge(&app, &w, case).await.0);
    for button in [
        DeskPress::Note("late"),
        DeskPress::DeleteMessage(KEPT),
        DeskPress::Keep(OPEN),
    ] {
        assert_eq!(
            press(&app, &w, w.x, case, button).await,
            DeskVerdict::CaseClosed,
            "an emptied case"
        );
    }
    // One that was kept is emptied too, and what was allowed until then is not any more.
    let said = w.say(&su, w.room, w.m2, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    let case = cases(&su, said).await[0];
    done(press(&app, &w, w.y, case, DeskPress::Keep(OPEN)).await);
    age(&su, said, 31).await;
    assert!(purge(&app, &w, case).await.0);
    assert_eq!(
        press(&app, &w, w.x, case, DeskPress::DeleteMessage(KEPT)).await,
        DeskVerdict::CaseClosed
    );

    // What cannot be done about this. An agent, a webhook's name and an expression are not removed from here.
    let face = w.expression(&su, w.m2, None).await;
    let theirs = w.say(&su, w.room, w.team, "words").await;
    for (report, wrong) in [
        (
            message(theirs),
            vec![
                remove(OPEN, true),
                DeskPress::RestoreExpression(OPEN),
                DeskPress::DeleteExpression(OPEN),
            ],
        ),
        (
            member(w.team),
            vec![remove(OPEN, false), DeskPress::DeleteMessage(OPEN)],
        ),
        (
            member(w.m2),
            vec![
                DeskPress::DeleteMessage(OPEN),
                DeskPress::RestoreExpression(OPEN),
            ],
        ),
        (
            expression(face, "other"),
            vec![remove(OPEN, false), DeskPress::DeleteMessage(OPEN)],
        ),
    ] {
        file(&app, &w, w.guest, &report).await;
        let case = cases(&su, report.target).await[0];
        for button in wrong {
            assert_eq!(
                press(&app, &w, w.x, case, button).await,
                DeskVerdict::WrongTarget,
                "{} {button:?}",
                report.kind
            );
        }
        assert_eq!(
            states(&app, &w, w.guest, report.target).await,
            ["received"],
            "nothing was written"
        );
    }
    // A conversation x left and came back to: they do not see what was said before, and still handle what is reported.
    exec(&su, &format!(
        "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ('{ws}', '{dm}', '{guest}'); \
         UPDATE membership SET history_from_seq = 1000000000 WHERE channel_id = '{dm}' AND member_id = '{x}'",
        ws = w.ws, dm = w.dm, guest = w.guest, x = w.x
    ))
    .await;
    let earlier = w.say(&su, w.dm, w.m1, "words").await;
    file(&app, &w, w.guest, &message(earlier)).await;
    let count = format!("SELECT count(*)::text FROM message WHERE id = '{earlier}'");
    assert_eq!(
        rows(&app, w.ws, Some(w.x), &count).await,
        ["0"],
        "x does not see it"
    );
    let work = done(
        press(
            &app,
            &w,
            w.x,
            cases(&su, earlier).await[0],
            remove(OPEN, false),
        )
        .await,
    );
    assert_eq!(work.member_to_remove, Some(w.m1));
    // The hook has no agent row and no seat; a message of it is a person's no more than the agent's is.
    let hooked = w.say(&su, w.room, w.hook, "words").await;
    file(&app, &w, w.m1, &message(hooked)).await;
    assert_eq!(
        press(
            &app,
            &w,
            w.x,
            cases(&su, hooked).await[0],
            remove(OPEN, true)
        )
        .await,
        DeskVerdict::WrongTarget
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nobody_takes_down_alone_what_they_reported_unless_only_they_can_see_it() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    // Who wrote it, who reports it, who is no administrator any more, whether somebody reported it too, and who may take it
    // down, asked by the reporter.
    struct Shape {
        why: &'static str,
        author: fn(&World) -> Uuid,
        involved: fn(&World) -> Vec<Uuid>,
        reporter: fn(&World) -> Uuid,
        demoted: fn(&World) -> Vec<Uuid>,
        reported_too: bool,
        who: TakeDownBy,
    }
    let shapes = [
        Shape {
            why: "somebody else can see it",
            author: |w| w.m2,
            involved: |_| vec![],
            reporter: |w| w.x,
            demoted: |w| vec![w.y],
            reported_too: false,
            who: TakeDownBy::Another,
        },
        Shape {
            why: "one owner and one administrator, who reports the owner",
            author: |w| w.owner,
            involved: |_| vec![],
            reporter: |w| w.x,
            demoted: |w| vec![w.y],
            reported_too: false,
            who: TakeDownBy::Nobody,
        },
        Shape {
            why: "and the owner's personal agent",
            author: |w| w.personal,
            involved: |_| vec![],
            reporter: |w| w.x,
            demoted: |w| vec![w.y],
            reported_too: false,
            who: TakeDownBy::Nobody,
        },
        Shape {
            why: "somebody of the same rank is behind it, and nobody else is left",
            author: |w| w.y,
            involved: |w| vec![w.owner],
            reporter: |w| w.x,
            demoted: |_| vec![],
            reported_too: false,
            who: TakeDownBy::Nobody,
        },
        Shape {
            why: "one administrator about the other, with no owner who could look",
            author: |w| w.y,
            involved: |_| vec![],
            reporter: |w| w.x,
            demoted: |w| vec![w.owner],
            reported_too: false,
            who: TakeDownBy::Nobody,
        },
        Shape {
            why: "the only owner, about a member",
            author: |w| w.m2,
            involved: |_| vec![],
            reporter: |w| w.owner,
            demoted: |w| vec![w.x, w.y],
            reported_too: false,
            who: TakeDownBy::You,
        },
        Shape {
            why: "the only owner, about an answer they asked for themselves",
            author: |w| w.team,
            involved: |w| vec![w.owner],
            reporter: |w| w.owner,
            demoted: |w| vec![w.x, w.y],
            reported_too: false,
            who: TakeDownBy::You,
        },
        Shape {
            why: "the owner, about the one administrator there is",
            author: |w| w.x,
            involved: |_| vec![],
            reporter: |w| w.owner,
            demoted: |w| vec![w.y],
            reported_too: false,
            who: TakeDownBy::You,
        },
        Shape {
            why: "a member reported it as well, and it is still their own report",
            author: |w| w.m2,
            involved: |_| vec![],
            reporter: |w| w.x,
            demoted: |w| vec![w.y],
            reported_too: true,
            who: TakeDownBy::Another,
        },
    ];
    for shape in shapes {
        let w = World::new(&su).await;
        for admin in (shape.demoted)(&w) {
            w.role(&su, admin, "member").await;
        }
        let said = w.say(&su, w.room, (shape.author)(&w), "words").await;
        let me = (shape.reporter)(&w);
        let report = Report {
            involved: (shape.involved)(&w),
            ..message(said)
        };
        file(&app, &w, me, &report).await;
        let case = if shape.reported_too {
            // Not the case of their own report: another one of the same message.
            file(
                &app,
                &w,
                w.guest,
                &Report {
                    unknown: Some(true),
                    ..report
                },
            )
            .await;
            one::<Uuid>(
                &su,
                &format!(
                    "SELECT id FROM moderation_case WHERE target_id = '{said}' AND NOT names_shown"
                ),
            )
            .await
        } else {
            cases(&su, said).await[0]
        };
        assert_eq!(
            who_takes_down(&app, &w, me, case).await,
            Some(shape.who),
            "{}",
            shape.why
        );
        let mut buttons = vec![DeskPress::DeleteMessage(OPEN)];
        if [w.owner, w.x, w.y, w.m2].contains(&(shape.author)(&w)) {
            buttons.push(remove(OPEN, true));
        }
        if shape.who != TakeDownBy::You {
            for button in buttons {
                assert_eq!(
                    press(&app, &w, me, case, button).await,
                    DeskVerdict::OwnReport,
                    "{}: {button:?}",
                    shape.why
                );
            }
            assert_eq!(
                seen(&app, &w, Some(me)).await.split(' ').next_back(),
                Some("0"),
                "{}: nothing on record",
                shape.why
            );
            // They may keep it, and somebody who did not report it may take it down.
            if (shape.author)(&w) == w.m2 {
                assert_eq!(
                    who_takes_down(&app, &w, w.owner, case).await,
                    Some(TakeDownBy::You),
                    "{}",
                    shape.why
                );
                assert_eq!(
                    done(press(&app, &w, w.owner, case, DeskPress::DeleteMessage(OPEN)).await)
                        .message_to_delete,
                    Some(said)
                );
            } else {
                done(press(&app, &w, me, case, DeskPress::Keep(OPEN)).await);
            }
        } else {
            assert_eq!(
                done(press(&app, &w, me, case, buttons[0]).await).message_to_delete,
                Some(said),
                "{}",
                shape.why
            );
        }
    }

    // Two administrators see a case that hides names. Whether the other one reported it as well would name them.
    let w = World::new(&su).await;
    w.role(&su, w.owner, "member").await;
    let said = w.say(&su, w.room, w.m2, "words").await;
    let hidden = Report {
        unknown: Some(true),
        ..message(said)
    };
    file(&app, &w, w.x, &hidden).await;
    let case = cases(&su, said).await[0];
    let before = who_takes_down(&app, &w, w.x, case).await;
    file(&app, &w, w.y, &hidden).await;
    assert_eq!(before, Some(TakeDownBy::Another));
    assert_eq!(who_takes_down(&app, &w, w.x, case).await, before);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_expression_comes_back_only_when_every_report_gave_another_reason() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let restore = DeskPress::RestoreExpression(OPEN);

    // Only for another reason.
    let face = w.expression(&su, w.m2, None).await;
    file(&app, &w, w.m1, &expression(face, "other")).await;
    let work = done(press(&app, &w, w.x, cases(&su, face).await[0], restore).await);
    assert_eq!(
        (work.outcome.as_deref(), work.expression_to_change),
        (Some("expression_restored"), Some(face))
    );

    // An administrator who uploaded it cannot see the report about its rights. They report it themselves, for another
    // reason, and get a case of their own.
    let face = w.expression(&su, w.x, None).await;
    file(&app, &w, w.m1, &expression(face, "copyright")).await;
    file(&app, &w, w.x, &expression(face, "other")).await;
    let theirs = rows(
        &app,
        w.ws,
        Some(w.x),
        &format!("SELECT id::text FROM moderation_case WHERE target_id = '{face}'"),
    )
    .await;
    let theirs: Uuid = theirs[0].parse().expect("one case");
    assert_eq!(cases(&su, face).await.len(), 2);
    assert_eq!(
        press(&app, &w, w.x, theirs, restore).await,
        DeskVerdict::OwnReport
    );
    // Nor does somebody else put it back from there. It may stay hidden or go.
    assert_eq!(
        press(&app, &w, w.y, theirs, restore).await,
        DeskVerdict::OtherReasons
    );
    let work = done(press(&app, &w, w.y, theirs, DeskPress::DeleteExpression(OPEN)).await);
    assert_eq!(
        (work.outcome.as_deref(), work.expression_to_change),
        (Some("expression_deleted"), Some(face))
    );

    // What it was reported for is remembered when the report is gone, or was never kept: said the second time by the same
    // person, and said while nobody could see it, the first time or the second.
    let alone = World::new(&su).await;
    for admin in [alone.x, alone.y] {
        alone.role(&su, admin, "member").await;
    }
    let mut marked = Vec::new();
    for (w, reasons) in [
        (&w, ["other", "face"]),
        (&w, ["other", "other"]),
        (&alone, ["other", "copyright"]),
        (&alone, ["face", "other"]),
        (&alone, ["other", "other"]),
    ] {
        let face = w.expression(&su, w.owner, None).await;
        for reason in reasons {
            file(&app, w, w.m1, &expression(face, reason)).await;
        }
        let stays = reasons != ["other", "other"];
        marked.push((face, stays, w.ws == alone.ws));
        let kept = format!("SELECT stays_hidden FROM expression WHERE id = '{face}'");
        assert_eq!(one::<bool>(&su, &kept).await, stays, "{reasons:?}");
    }
    alone.role(&su, alone.y, "admin").await;
    for (face, stays, nobody_saw) in &marked {
        let (w, by) = if *nobody_saw {
            (&alone, alone.y)
        } else {
            (&w, w.x)
        };
        if !nobody_saw {
            close(&su, w, *face, w.y).await;
            age(&su, *face, 31).await;
            assert!(purge(&app, w, cases(&su, *face).await[0]).await.0);
        }
        file(&app, w, w.m2, &expression(*face, "other")).await;
        let last = one::<Uuid>(
            &su,
            &format!(
                "SELECT id FROM moderation_case WHERE target_id = '{face}' AND closed_at IS NULL"
            ),
        )
        .await;
        let verdict = press(&app, w, by, last, restore).await;
        match stays {
            true => assert_eq!(verdict, DeskVerdict::OtherReasons),
            false => assert_eq!(done(verdict).expression_to_change, Some(*face)),
        }
    }
    // The migration fills it in from what there is. A line whose reason is gone counts as one that forbids it.
    let rights = w.expression(&su, w.m2, None).await;
    file(&app, &w, w.m1, &expression(rights, "copyright")).await;
    let another = w.expression(&su, w.m2, None).await;
    file(&app, &w, w.m1, &expression(another, "other")).await;
    let untouched = w.expression(&su, w.m2, None).await;
    let text = migration_named("_moderation_desk.sql");
    exec(&su, &format!(
        "BEGIN; SET LOCAL session_replication_role = replica; UPDATE expression SET stays_hidden = false; SET LOCAL session_replication_role = origin; \
         {}\nCOMMIT;",
        section(&text, "-- FILL START", "-- FILL END")
    ))
    .await;
    let mut want = vec![(rights, true), (another, false), (untouched, false)];
    want.extend(marked.iter().map(|(face, ..)| (*face, true)));
    for (face, stays) in want {
        let kept = format!("SELECT stays_hidden FROM expression WHERE id = '{face}'");
        assert_eq!(one::<bool>(&su, &kept).await, stays, "{face}");
    }

    // Deleted since: there is no picture to bring back.
    let face = w.expression(&su, w.m2, None).await;
    file(&app, &w, w.m1, &expression(face, "other")).await;
    exec(
        &su,
        &format!("UPDATE expression SET status = 'deleted' WHERE id = '{face}'"),
    )
    .await;
    assert_eq!(
        press(&app, &w, w.x, cases(&su, face).await[0], restore).await,
        DeskVerdict::WrongTarget
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_rises_is_followed_by_nobody() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let their_case =
        |target: Uuid| format!("SELECT id::text FROM moderation_case WHERE target_id = '{target}'");
    let see = |who: Uuid, target: Uuid| {
        let sql = their_case(target);
        let (app, ws) = (app.clone(), w.ws);
        async move { rows(&app, ws, Some(who), &sql).await.len() }
    };

    // Reported while m2 was a member: open, ended, emptied, about them as a person, and an answer nobody can vouch for
    // that m2 reported and may have asked for. And one that has nothing to do with m2.
    let mut theirs = Vec::new();
    for n in 0..3 {
        let said = w.say(&su, w.room, w.m2, "words").await;
        file(&app, &w, w.m1, &message(said)).await;
        if n > 0 {
            done(
                press(
                    &app,
                    &w,
                    w.x,
                    cases(&su, said).await[0],
                    DeskPress::Keep(OPEN),
                )
                .await,
            );
        }
        if n > 1 {
            age(&su, said, 31).await;
            assert!(purge(&app, &w, cases(&su, said).await[0]).await.0);
        }
        theirs.push(said);
    }
    file(&app, &w, w.m1, &member(w.m2)).await;
    theirs.push(w.m2);
    let answer = w.say(&su, w.room, w.team, "words").await;
    file(
        &app,
        &w,
        w.m2,
        &Report {
            unknown: Some(true),
            ..message(answer)
        },
    )
    .await;
    theirs.push(answer);
    let unrelated = w.say(&su, w.room, w.guest, "words").await;
    file(&app, &w, w.m1, &message(unrelated)).await;

    // m2 is made an administrator, and makes z one.
    rise(&app, &w, w.m2, "admin").await;
    let z = w.seat(&su, "z").await;
    for target in &theirs {
        assert_eq!(see(z, *target).await, 0, "seated after m2 rose");
        for viewer in [w.owner, w.x, w.y] {
            assert_eq!(
                see(viewer, *target).await,
                1,
                "whoever could see it still can"
            );
        }
    }
    assert_eq!(see(z, unrelated).await, 1, "not about m2");
    // The same word for an owner.
    let said = w.say(&su, w.room, w.guest, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    rise(&app, &w, w.guest, "owner").await;
    let late = w.seat(&su, "late").await;
    assert_eq!((see(late, said).await, see(z, said).await), (0, 1));

    // Down and up again with a new report in between. The second freeze must not run into the first one.
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.m2, "words").await;
    for reporter in [w.m1, w.guest] {
        file(&app, &w, reporter, &message(said)).await;
        rise(&app, &w, w.m2, "admin").await;
        w.role(&su, w.m2, "member").await;
    }
    assert_eq!(cases(&su, said).await.len(), 2);

    // Nobody is left who could see it when m2 rises. The case stays open, for nobody: the reporter's own list points at
    // the operator after a day.
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.m2, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    for admin in [w.owner, w.x, w.y] {
        w.role(&su, admin, "member").await;
    }
    rise(&app, &w, w.m2, "owner").await;
    let ally = w.seat(&su, "ally").await;
    let count = format!("SELECT count(*)::text FROM moderation_case WHERE target_id = '{said}'");
    for who in [w.m2, ally] {
        assert_eq!(rows(&app, w.ws, Some(who), &count).await, ["0"]);
    }
    assert_eq!(one::<i64>(&su, &format!("SELECT count(*) FROM moderation_case WHERE target_id = '{said}' AND closed_at IS NULL")).await, 1);
    age(&su, said, 2).await;
    let (ws, m1) = (w.ws, w.m1);
    let mine = as_person(&app, ws, Some(m1), move |conn| {
        Box::pin(async move { my_reports_in_tx(conn, ws, m1).await })
    })
    .await
    .expect("my reports");
    assert_eq!(
        (mine[0].state.as_str(), mine[0].contact_due),
        ("received", true)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_report_and_a_promotion_at_the_same_moment_leave_no_open_roster() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let open_rosters = |ws: Uuid| {
        format!(
            "SELECT count(*) FROM moderation_case WHERE workspace_id = '{ws}' AND only_for IS NULL"
        )
    };
    let bind = "SELECT set_config('app.workspace_id', $1, true), set_config('app.requester_member_id', $2, true)";
    let pause = std::time::Duration::from_millis(300);

    // The report read the old role and is not through yet when m2 rises.
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.m2, "words").await;
    let mut report = app.begin().await.expect("begin");
    sqlx::query(bind)
        .bind(w.ws.to_string())
        .bind(w.m1.to_string())
        .execute(&mut *report)
        .await
        .expect("bind");
    let filed: String = sqlx::query_scalar("SELECT result FROM momo_moderation_private.file_report($1, 'message', $2, 'spam', NULL, '{}', false, '{}')")
        .bind(w.ws)
        .bind(said)
        .fetch_one(&mut *report)
        .await
        .expect("file");
    assert_eq!(filed, "sent");
    tokio::join!(rise(&app, &w, w.m2, "admin"), async {
        tokio::time::sleep(pause).await;
        report.commit().await.expect("commit");
    });
    assert_eq!(
        one::<i64>(&su, &open_rosters(w.ws)).await,
        0,
        "the promotion waited and saw the case"
    );

    // m2 rose, and that is not through yet when the report arrives.
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.m2, "words").await;
    let mut promotion = app.begin().await.expect("begin");
    sqlx::query(bind)
        .bind(w.ws.to_string())
        .bind(w.owner.to_string())
        .execute(&mut *promotion)
        .await
        .expect("bind");
    raise(&mut promotion, w.ws, w.m2, "admin")
        .await
        .expect("a new role");
    let report = message(said);
    tokio::join!(file(&app, &w, w.m1, &report), async {
        tokio::time::sleep(pause).await;
        promotion.commit().await.expect("commit");
    });
    assert_eq!(cases(&su, said).await.len(), 1);
    assert_eq!(
        one::<i64>(&su, &open_rosters(w.ws)).await,
        0,
        "the report waited and saw the new role"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_role_change_waits_for_every_press_alike() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.m2, "words").await;
    file(&app, &w, w.m1, &message(said)).await;
    let case = cases(&su, said).await[0];
    // m2 is in a case and m1 is in none. Somebody presses on that case, on one they may not see, or on none at all.
    for who in [w.m2, w.m1] {
        for (desk, pressed) in [(w.x, case), (w.m1, case), (w.x, Uuid::new_v4())] {
            let mut press = app.begin().await.expect("begin");
            sqlx::query("SELECT set_config('app.workspace_id', $1, true), set_config('app.requester_member_id', $2, true)")
                .bind(w.ws.to_string())
                .bind(desk.to_string())
                .execute(&mut *press)
                .await
                .expect("bind");
            close_case_in_tx(&mut press, w.ws, pressed, DeskPress::Note("a note"))
                .await
                .expect("press");
            tokio::join!(
                rise(&app, &w, who, "admin"),
                commit_when_waited_for(&su, press, "freeze_cases")
            );
            w.role(&su, who, "member").await;
        }
    }
}

/// The cases to empty, and the emptied ones with files left.
async fn due(app: &PgPool, ws: Uuid) -> (Vec<Uuid>, Vec<Uuid>) {
    let mut conn = app.acquire().await.expect("a connection");
    let here = |found: Vec<CaseRef>| {
        let found = found.into_iter().filter(|case| case.workspace_id == ws);
        found.map(|case| case.case_id).collect()
    };
    (
        here(due_cases(&mut conn, 200).await.expect("due cases")),
        here(due_files(&mut conn, 200).await.expect("due files")),
    )
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_files_of_a_deleted_message_are_named_until_they_are_gone() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let w = World::new(&su).await;
    let said = w.say(&su, w.room, w.m2, "words").await;
    let files = sorted(vec![
        attach(&su, &w, said).await,
        attach(&su, &w, said).await,
    ]);
    file(&app, &w, w.m1, &message(said)).await;
    let case = cases(&su, said).await[0];
    done(press(&app, &w, w.x, case, DeskPress::DeleteMessage(OPEN)).await);
    assert_eq!(due(&app, w.ws).await, (vec![], vec![]));
    age(&su, said, 31).await;
    assert_eq!(due(&app, w.ws).await, (vec![case], vec![]));
    assert_eq!(purge(&app, &w, case).await, (true, files.clone()));

    // The archive did not answer. The case is empty, its files are still there, and it comes back, apart from the new ones.
    let fresh = w.say(&su, w.room, w.m2, "words").await;
    let last = attach(&su, &w, fresh).await;
    file(&app, &w, w.m1, &message(fresh)).await;
    let fresh = cases(&su, fresh).await[0];
    done(press(&app, &w, w.x, fresh, DeskPress::DeleteMessage(OPEN)).await);
    exec(&su, &format!(
        "UPDATE moderation_case SET opened_at = opened_at - interval '60 days', closed_at = closed_at - interval '31 days' WHERE id = '{fresh}'"
    ))
    .await;
    assert_eq!(due(&app, w.ws).await, (vec![fresh], vec![case]));
    // Whichever was named longest ago comes first, whatever is older.
    assert_eq!(purge(&app, &w, fresh).await, (true, vec![last]));
    assert_eq!(due(&app, w.ws).await, (vec![], vec![case, fresh]));
    assert_eq!(purge(&app, &w, case).await, (false, files.clone()));
    assert_eq!(due(&app, w.ws).await, (vec![], vec![fresh, case]));
    let purged_at = format!("SELECT purged_at::text FROM moderation_case WHERE id = '{case}'");
    let first = one::<String>(&su, &purged_at).await;
    exec(
        &su,
        &format!("DELETE FROM attachment WHERE id = '{}'", files[0]),
    )
    .await;
    assert_eq!(purge(&app, &w, case).await, (false, vec![files[1]]));
    exec(
        &su,
        &format!("DELETE FROM attachment WHERE id = '{}'", files[1]),
    )
    .await;
    assert_eq!(
        due(&app, w.ws).await,
        (vec![], vec![fresh, case]),
        "until it is asked once more"
    );
    assert_eq!(purge(&app, &w, case).await, (false, vec![]));
    assert_eq!(due(&app, w.ws).await, (vec![], vec![fresh]));
    assert_eq!(
        one::<String>(&su, &purged_at).await,
        first,
        "emptied when it was emptied"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn two_cases_emptied_at_once_do_not_leave_a_file_to_each_other() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    for _ in 0..15 {
        let w = World::new(&su).await;
        let said = w.say(&su, w.room, w.team, "words").await;
        let held = attach(&su, &w, said).await;
        for (reporter, unknown) in [(w.m1, false), (w.m2, true)] {
            file(
                &app,
                &w,
                reporter,
                &Report {
                    unknown: Some(unknown),
                    ..message(said)
                },
            )
            .await;
        }
        let both = cases(&su, said).await;
        assert_eq!(both.len(), 2);
        done(press(&app, &w, w.x, both[0], DeskPress::DeleteMessage(OPEN)).await);
        age(&su, said, 181).await;
        let (one, other) = tokio::join!(purge(&app, &w, both[0]), purge(&app, &w, both[1]));
        let named: Vec<Uuid> = one.1.into_iter().chain(other.1).collect();
        assert_eq!((one.0, other.0, named), (true, true, vec![held]));
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn reminders_are_found_across_workspaces() {
    let _guard = test_lock().await;
    let (su, app) = setup().await;
    let mut waiting = Vec::new();
    for hours in [21, 22] {
        let w = World::new(&su).await;
        let [due, young, closed] = [
            w.say(&su, w.room, w.m2, "words").await,
            w.say(&su, w.room, w.m2, "words").await,
            w.say(&su, w.room, w.m2, "words").await,
        ];
        for said in [due, young, closed] {
            file(&app, &w, w.m1, &message(said)).await;
        }
        for said in [due, closed] {
            exec(&su, &format!("UPDATE moderation_case SET remind_at = remind_at - interval '{hours} hours' WHERE target_id = '{said}'")).await;
        }
        done(
            press(
                &app,
                &w,
                w.x,
                cases(&su, closed).await[0],
                DeskPress::Keep(OPEN),
            )
            .await,
        );
        waiting.push(CaseRef {
            workspace_id: w.ws,
            case_id: cases(&su, due).await[0],
        });
    }
    let mine: Vec<Uuid> = waiting.iter().map(|case| case.workspace_id).collect();
    let mut conn = app.acquire().await.expect("a connection");
    let found = due_reminders(&mut conn, 200).await.expect("reminders");
    let found: Vec<CaseRef> = found
        .into_iter()
        .filter(|case| mine.contains(&case.workspace_id))
        .collect();
    waiting.reverse();
    assert_eq!(
        found, waiting,
        "the oldest first, and nothing that is closed or not due"
    );
}
