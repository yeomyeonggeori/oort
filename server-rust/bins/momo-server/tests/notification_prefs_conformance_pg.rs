//! `GET|PATCH …/notification-prefs` — ADR-0206 D5·D13, 수용 기준 27·40 and the `kind_off` half of
//! 수용 기준 1 (#4494 N3).
//!
//! The caller's per-kind switches (kind × surface), sound slots, work hours, phone delay and
//! pass-through switches, with the server's own `effective` evaluation. Every test proves one rule
//! with a named assertion that goes red when the rule is reverted (the sabotage that turns it red is
//! in the table below; the handoff lists the measured REDs). All are `#[ignore]`: they need a
//! `pgvector/pgvector:pg18` superuser DB plus the runtime roles.
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:26917/s8_4494 \
//!   cargo test -p momo-server --test notification_prefs_conformance_pg -- --ignored --test-threads=1
//! ```
//!
//! Harness contract is `notification_diagnostics_conformance_pg.rs`'s: `DATABASE_URL` is a
//! superuser (migrations + fixtures), the API runs as `momo_app` (NOBYPASSRLS), two tenants are used
//! where isolation matters.
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `a_member_with_no_row_reads_the_kind_table_and_a_get_writes_nothing` | change a default (desktop `dm` on, a phone cell off), or let GET materialize the row |
//! | `patch_merges_per_cell_and_per_kind_and_a_null_resets_the_default` | replace the stored `kinds` instead of merging per cell, or store `null` instead of deleting the cell |
//! | `a_refused_patch_is_a_400_and_writes_nothing_not_even_a_row` | materialize the row before the checks, or accept a cell the kind does not have |
//! | `turning_approval_push_off_needs_the_confirm_token_and_leaves_one_audit_row` | drop the confirmation check, audit every approval write, or warn when it was already off |
//! | `work_done_phone_is_the_work_complete_push_switch_in_both_directions` | store `workDone.phone` in `kinds` instead of `work_complete_push` |
//! | `an_agent_bearer_is_refused_and_so_is_a_stranger` | drop `require_human` from a handler **and** list the path for agents |
//! | `two_tenants_never_see_each_others_preferences` | read the row without the tenant (`USING (true)`) |
//! | `kind_off_is_reported_for_a_kind_whose_phone_switch_is_off` | stop passing the kind into the diagnostics, or read the wrong kind's cell |
//! | `the_older_writes_leave_the_new_columns_alone` | make the old rule upsert write the new columns |
//! | `effective_quiet_is_the_servers_own_evaluation` | evaluate the window on UTC instead of the schedule's zone |
//! | `a_schedule_is_replaced_whole_and_null_removes_it` | merge a schedule field by field |
//! | `two_people_of_one_workspace_never_touch_each_others_row` | drop `member_id = $2` from the PATCH's `UPDATE`, or from the `SELECT_PREFS` join the GET reads through (#4494 review M-1) |
//! | `kind_off_never_reads_another_persons_switch` | drop `member_id = $2` from `kind_phone_switch_in_tx` (M-1) |
//! | `a_patch_locks_only_the_callers_own_row` | drop `member_id = $2` from the row-lock read (M-1) |
//! | `a_patch_body_over_the_limit_is_refused_and_the_largest_honest_one_fits` | drop the `DefaultBodyLimit` of the route (L-1) |
//! | `an_unchanged_time_zone_skips_the_name_scan_and_a_stale_one_does_not` | scan `pg_timezone_names` for every name (the equal name is then refused), or trust an equal name without checking it still resolves (L-1) |
//! | `a_refused_patch_is_a_400_and_writes_nothing_not_even_a_row` (the echo check) | put the caller's key back into the `unknown_kind` sentence (L-2) |

mod common;

use std::time::Duration;

use common::start_server;
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool_with_max};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_PASSWORD: &str = "notification-prefs-password";

const KINDS: [&str; 11] = [
    "dm",
    "mentionHuman",
    "mentionAgent",
    "agentAnswer",
    "approval",
    "workDone",
    "keyword",
    "channelAll",
    "threadReply",
    "scheduledFailed",
    "huddleStart",
];

async fn superuser_pool() -> PgPool {
    superuser_pool_with_max(4).await
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

struct Tenant {
    workspace: Uuid,
    me: Uuid,
    email: String,
    agent: Uuid,
    channel: Uuid,
}

async fn seed_tenant(su: &PgPool) -> Tenant {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("prefs-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    let me = Uuid::new_v4();
    let handle = format!("h-{}", &me.simple().to_string()[..10]);
    let email = format!("{me}@prefs.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(me)
    .bind(workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(me)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(me)
    .execute(su)
    .await
    .expect("seed workspace membership");

    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(format!("ag-{}", &agent.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, \
                            max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(me)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent workspace membership");

    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, 'public', $3, '', $4)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(format!("ch-{}", &channel.simple().to_string()[..8]))
    .bind(me)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(workspace)
        .bind(channel)
        .bind(me)
        .execute(su)
        .await
        .expect("seed channel membership");
    Tenant {
        workspace,
        me,
        email,
        agent,
        channel,
    }
}

/// A second person in the **same workspace** (and the same channel) as `tenant.me`, reusing its agent.
/// The tenant tests cannot see this boundary: row-level security fences workspaces, so what keeps one
/// member's preferences from another's is the `member_id` predicate of every statement (#4494 review
/// M-1) — and only a test with two people in one workspace can tell whether it is there.
async fn add_human(su: &PgPool, tenant: &Tenant) -> Tenant {
    let me = Uuid::new_v4();
    let handle = format!("h-{}", &me.simple().to_string()[..10]);
    let email = format!("{me}@prefs.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(me)
    .bind(tenant.workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed second member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(me)
    .bind(tenant.workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed second human");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
    )
    .bind(tenant.workspace)
    .bind(me)
    .execute(su)
    .await
    .expect("seed second workspace membership");
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(tenant.workspace)
        .bind(tenant.channel)
        .bind(me)
        .execute(su)
        .await
        .expect("seed second channel membership");
    Tenant {
        workspace: tenant.workspace,
        me,
        email,
        agent: tenant.agent,
        channel: tenant.channel,
    }
}

/// The member's whole stored row as JSON (every column, `updated_at` included), or `None` without one.
async fn row_snapshot(su: &PgPool, tenant: &Tenant) -> Option<Value> {
    sqlx::query_scalar(
        "SELECT to_jsonb(r) FROM notification_rule r WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(tenant.workspace)
    .bind(tenant.me)
    .fetch_optional(su)
    .await
    .expect("snapshot the rule row")
}

async fn agent_bearer(su: &PgPool, tenant: &Tenant) -> String {
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let token = format!("momo_agent_v1.{}.{secret}", tenant.workspace);
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write']::text[], 'notification-prefs-conformance')",
    )
    .bind(tenant.workspace)
    .bind(tenant.agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

/// What the tests call: the server, an HTTP client and the member's bearer.
struct Caller {
    http: reqwest::Client,
    base: String,
    workspace: Uuid,
    token: String,
}

impl Caller {
    async fn of(base: &str, tenant: &Tenant) -> Caller {
        let http = reqwest::Client::new();
        let response = http
            .post(format!("{base}/v1/auth/login"))
            .json(&json!({
                "email": tenant.email,
                "password": TEST_PASSWORD,
                "workspace": tenant.workspace.to_string(),
            }))
            .send()
            .await
            .expect("login");
        assert_eq!(response.status(), 200, "seeded human logs in");
        let body: Value = response.json().await.expect("login body");
        Caller {
            http,
            base: base.to_string(),
            workspace: tenant.workspace,
            token: body["accessToken"].as_str().expect("token").to_string(),
        }
    }

    fn url(&self, tail: &str) -> String {
        format!("{}/v1/workspaces/{}/{tail}", self.base, self.workspace)
    }

    async fn get(&self, tail: &str) -> (u16, Value) {
        let response = self
            .http
            .get(self.url(tail))
            .bearer_auth(&self.token)
            .send()
            .await
            .expect("GET");
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn send(&self, method: reqwest::Method, tail: &str, body: &Value) -> (u16, Value) {
        let response = self
            .http
            .request(method, self.url(tail))
            .bearer_auth(&self.token)
            .json(body)
            .send()
            .await
            .expect("request");
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn prefs(&self) -> Value {
        let (status, body) = self.get("notification-prefs").await;
        assert_eq!(status, 200, "{body}");
        body
    }

    async fn patch(&self, body: Value) -> (u16, Value) {
        self.send(reqwest::Method::PATCH, "notification-prefs", &body)
            .await
    }

    async fn patch_ok(&self, body: Value) -> Value {
        let (status, response) = self.patch(body.clone()).await;
        assert_eq!(status, 200, "PATCH {body} -> {response}");
        response
    }
}

async fn rule_rows(su: &PgPool, tenant: &Tenant) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM notification_rule WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(tenant.workspace)
    .bind(tenant.me)
    .fetch_one(su)
    .await
    .expect("count rule rows")
}

async fn stored_kinds(su: &PgPool, tenant: &Tenant) -> Option<Value> {
    sqlx::query_scalar(
        "SELECT kinds FROM notification_rule WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(tenant.workspace)
    .bind(tenant.me)
    .fetch_one(su)
    .await
    .expect("read stored kinds")
}

fn error_code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

/// 행 부재 = 오늘: a member with no row reads the kind table's defaults — every phone switch on,
/// desktop on except `dm`, a desktop cell only where the kind has one — and reading writes nothing.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn a_member_with_no_row_reads_the_kind_table_and_a_get_writes_nothing() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;

    let body = me.prefs().await;
    let kinds = body["kinds"].as_object().expect("kinds object");
    assert_eq!(kinds.len(), 11, "every kind is present: {body}");
    for kind in KINDS {
        assert_eq!(kinds[kind]["phone"], true, "{kind} phone defaults on");
    }
    for (kind, desktop) in [
        ("dm", Some(false)),
        ("mentionHuman", Some(true)),
        ("mentionAgent", Some(true)),
        ("approval", Some(true)),
        ("workDone", Some(true)),
        ("channelAll", Some(true)),
        ("huddleStart", Some(true)),
        // No desktop cell: the desktop cannot know these.
        ("agentAnswer", None),
        ("keyword", None),
        ("threadReply", None),
        ("scheduledFailed", None),
    ] {
        match desktop {
            Some(value) => assert_eq!(kinds[kind]["desktop"], value, "{kind} desktop"),
            None => assert!(
                kinds[kind].get("desktop").is_none(),
                "{kind} has no desktop cell: {body}"
            ),
        }
    }
    assert_eq!(body["presentation"], json!({"sounds": {}}));
    assert_eq!(body["schedule"], Value::Null);
    assert_eq!(body["phoneDelaySecs"], 60);
    assert_eq!(body["keywordOverridesMute"], true);
    assert_eq!(body["approvalTimeSensitive"], false);
    assert_eq!(
        body["effective"],
        json!({"paused": false, "pausedUntilMs": null,
               "quiet": {"active": false, "resumesAtMs": null}})
    );
    assert!(
        body.get("warnings").is_none(),
        "warnings is a PATCH-only key"
    );
    assert_eq!(rule_rows(&su, &tenant).await, 0, "a GET writes no row");
}

/// PATCH merges per cell (kind × surface) and per sound kind; `null` resets a cell to its default
/// and an emptied `kinds` leaves no trace; the scalars are independent fields.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn patch_merges_per_cell_and_per_kind_and_a_null_resets_the_default() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;

    let body = me
        .patch_ok(json!({"kinds": {"dm": {"phone": false}, "mentionHuman": {"desktop": false}}}))
        .await;
    assert_eq!(
        body["kinds"]["dm"],
        json!({"phone": false, "desktop": false})
    );
    assert_eq!(
        body["kinds"]["mentionHuman"],
        json!({"phone": true, "desktop": false})
    );
    assert!(body.get("warnings").is_none());
    assert_eq!(me.prefs().await, body, "GET answers what PATCH answered");

    // A second patch names only the other cell of `dm`: the first is kept.
    let body = me
        .patch_ok(json!({"kinds": {"dm": {"desktop": true}}}))
        .await;
    assert_eq!(
        body["kinds"]["dm"],
        json!({"phone": false, "desktop": true})
    );
    assert_eq!(
        body["kinds"]["mentionHuman"]["desktop"], false,
        "another kind is untouched"
    );

    // `null` resets one cell to its default.
    let body = me.patch_ok(json!({"kinds": {"dm": {"phone": null}}})).await;
    assert_eq!(body["kinds"]["dm"], json!({"phone": true, "desktop": true}));

    // Sounds merge per kind; `null` takes one back to its default.
    me.patch_ok(json!({"presentation": {"sounds": {"dm": "oort.dm", "mentionHuman": "none"}}}))
        .await;
    let body = me
        .patch_ok(json!({"presentation": {"sounds": {"dm": null, "approval": "oort.approval"}}}))
        .await;
    assert_eq!(
        body["presentation"]["sounds"],
        json!({"mentionHuman": "none", "approval": "oort.approval"})
    );

    // The scalars are their own fields: naming one keeps the others.
    let body = me
        .patch_ok(json!({"phoneDelaySecs": 300, "keywordOverridesMute": false,
                         "approvalTimeSensitive": true}))
        .await;
    assert_eq!(
        (
            &body["phoneDelaySecs"],
            &body["keywordOverridesMute"],
            &body["approvalTimeSensitive"]
        ),
        (&json!(300), &json!(false), &json!(true))
    );
    let body = me.patch_ok(json!({"phoneDelaySecs": 0})).await;
    assert_eq!(body["phoneDelaySecs"], 0);
    assert_eq!(body["keywordOverridesMute"], false);
    assert_eq!(
        body["kinds"]["mentionHuman"]["desktop"], false,
        "kinds survive a scalar patch"
    );

    // Reset everything that was ever set: the stored `kinds` is gone (SQL NULL), not an object of
    // empty objects. (`dm.desktop` was set explicitly above: a cell equal to its default is still a
    // stored cell until it is reset.)
    assert_eq!(
        stored_kinds(&su, &tenant).await,
        Some(json!({"dm": {"desktop": true}, "mentionHuman": {"desktop": false}})),
        "only the cells that were set are stored"
    );
    me.patch_ok(json!({"kinds": {"mentionHuman": {"desktop": null}}}))
        .await;
    assert_eq!(
        stored_kinds(&su, &tenant).await,
        Some(json!({"dm": {"desktop": true}})),
        "a kind with no cell left is dropped"
    );
    me.patch_ok(json!({"kinds": {"dm": {"desktop": null}}}))
        .await;
    assert_eq!(
        stored_kinds(&su, &tenant).await,
        None,
        "an emptied kinds leaves no trace"
    );
}

/// Every refusal is a 400 (or the extractor's 422) **before the first write**: a member who only ever
/// sent bad patches has no row at all.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn a_refused_patch_is_a_400_and_writes_nothing_not_even_a_row() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;

    let schedule = |tz: &str, days: Value, start: &str, end: &str| {
        json!({"schedule": {"enabled": true, "tz": tz, "days": days, "start": start, "end": end,
                            "passThrough": ["approval"]}})
    };
    let refused: Vec<(&str, Value, u16, &str)> = vec![
        ("empty body", json!({}), 400, ""),
        ("empty kinds", json!({"kinds": {}}), 400, ""),
        (
            "keyword has no desktop cell",
            json!({"kinds": {"keyword": {"desktop": true}}}),
            400,
            "surface_not_applicable",
        ),
        (
            "threadReply has no desktop cell (증보 1 F5)",
            json!({"kinds": {"threadReply": {"desktop": true}}}),
            400,
            "surface_not_applicable",
        ),
        (
            "resetting a cell that does not exist",
            json!({"kinds": {"scheduledFailed": {"desktop": null}}}),
            400,
            "surface_not_applicable",
        ),
        (
            "a personal sound file is #4345's",
            json!({"presentation": {"sounds": {"dm": "user:abc"}}}),
            400,
            "unknown_sound",
        ),
        (
            "a sound slot of something that is not a kind",
            json!({"presentation": {"sounds": {"gong": "none"}}}),
            400,
            "unknown_kind",
        ),
        (
            "huddleStart has no dedicated sound slot (ADR-0206 증보 6 HN1)",
            json!({"presentation": {"sounds": {"huddleStart": "oort.message"}}}),
            400,
            "unknown_kind",
        ),
        (
            "resetting huddleStart sound slot is also refused",
            json!({"presentation": {"sounds": {"huddleStart": null}}}),
            400,
            "unknown_kind",
        ),
        (
            "a delay of 30",
            json!({"phoneDelaySecs": 30}),
            400,
            "invalid_phone_delay",
        ),
        (
            "a time zone abbreviation",
            schedule("PST", json!([1]), "09:00", "18:00"),
            400,
            "invalid_time_zone",
        ),
        (
            "a POSIX time zone (the sign is inverted)",
            schedule("UTC+9", json!([1]), "09:00", "18:00"),
            400,
            "invalid_time_zone",
        ),
        (
            "a zone that does not exist",
            schedule("Mars/Phobos", json!([1]), "09:00", "18:00"),
            400,
            "invalid_time_zone",
        ),
        (
            "start == end",
            schedule("Asia/Seoul", json!([1]), "09:00", "09:00"),
            400,
            "invalid_schedule",
        ),
        (
            "an enabled schedule with no day",
            schedule("Asia/Seoul", json!([]), "09:00", "18:00"),
            400,
            "invalid_schedule",
        ),
        (
            "a clock that is not HH:MM",
            schedule("Asia/Seoul", json!([1]), "9:00", "18:00"),
            400,
            "invalid_schedule",
        ),
        (
            "approval off without the confirmation",
            json!({"kinds": {"approval": {"phone": false}}}),
            400,
            "confirmation_required",
        ),
        (
            "approval off beside valid fields is still refused as a whole",
            json!({"phoneDelaySecs": 300, "kinds": {"approval": {"phone": false}}}),
            400,
            "confirmation_required",
        ),
        // The extractor's 422: unknown fields, kinds, surfaces and tokens.
        ("an unknown field", json!({"nope": 1}), 422, ""),
        (
            "an unknown kind",
            json!({"kinds": {"channel_message": {"phone": false}}}),
            422,
            "",
        ),
        (
            "an unknown surface",
            json!({"kinds": {"dm": {"tablet": false}}}),
            422,
            "",
        ),
        (
            "an unknown token",
            json!({"confirm": ["yes_really"]}),
            422,
            "",
        ),
    ];
    for (label, body, status, code) in refused {
        let (got, response) = me.patch(body.clone()).await;
        assert_eq!(got, status, "{label}: {response}");
        assert_eq!(error_code(&response), code, "{label}: {response}");
    }
    // A refusal never echoes the caller's own text back (#4494 review L-2): the sentence is fixed.
    let probe = format!("echo-probe-{}", "k".repeat(500));
    let (status, response) = me
        .patch(json!({"presentation": {"sounds": {probe.clone(): "none"}}}))
        .await;
    assert_eq!((status, error_code(&response)), (400, "unknown_kind"));
    assert!(
        !response.to_string().contains("echo-probe"),
        "the refusal must not carry the caller's key back: {response}"
    );
    assert_eq!(
        rule_rows(&su, &tenant).await,
        0,
        "every refusal is decided before the first write — no row, not even the default one"
    );

    // And the zone check lets a real, fixed-offset name through (D13: `Etc/GMT+5` is in the table).
    me.patch_ok(schedule("Etc/GMT+5", json!([1]), "09:00", "18:00"))
        .await;
    assert_eq!(rule_rows(&su, &tenant).await, 1);
}

/// D5: turning approval push from on to off needs `confirm: ["approval_push_off"]`; with it the
/// response warns and the write is audited — once. Already off, or back on, or a reset, needs nothing.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn turning_approval_push_off_needs_the_confirm_token_and_leaves_one_audit_row() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;
    let audits = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM audit_log \
              WHERE workspace_id = $1 AND action = 'notification_prefs.approval_push_off'",
        )
        .bind(tenant.workspace)
        .fetch_one(&su)
        .await
        .expect("count audit rows")
    };

    // Without the token: 400, nothing changed, nothing audited.
    let (status, body) = me
        .patch(json!({"kinds": {"approval": {"phone": false}}}))
        .await;
    assert_eq!((status, error_code(&body)), (400, "confirmation_required"));
    assert_eq!(me.prefs().await["kinds"]["approval"]["phone"], true);
    assert_eq!(audits().await, 0);

    // The token alone is not a change.
    let (status, _) = me.patch(json!({"confirm": ["approval_push_off"]})).await;
    assert_eq!(status, 400);

    // With the token: 200, the warning, one audit row naming this member.
    let body = me
        .patch_ok(
            json!({"kinds": {"approval": {"phone": false}}, "confirm": ["approval_push_off"]}),
        )
        .await;
    assert_eq!(body["kinds"]["approval"]["phone"], false);
    assert_eq!(body["warnings"], json!(["approval_push_off"]));
    assert_eq!(audits().await, 1);
    let (actor, subject, schema): (Uuid, Uuid, String) = sqlx::query_as(
        "SELECT actor_member_id, subject_member_id, detail->>'schema' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'notification_prefs.approval_push_off'",
    )
    .bind(tenant.workspace)
    .fetch_one(&su)
    .await
    .expect("read the audit row");
    assert_eq!((actor, subject), (tenant.me, tenant.me));
    assert_eq!(schema, "momo.notification_prefs.approval_push_off.v1");
    assert!(
        me.prefs().await.get("warnings").is_none(),
        "the warning is the answer of the write that turned it off, not a standing key"
    );

    // Already off: writing it off again needs no token, warns nothing, audits nothing more.
    let body = me
        .patch_ok(json!({"kinds": {"approval": {"phone": false}}}))
        .await;
    assert!(body.get("warnings").is_none(), "{body}");
    assert_eq!(audits().await, 1);

    // Back on, and a reset, need no token.
    let body = me
        .patch_ok(json!({"kinds": {"approval": {"phone": true}}}))
        .await;
    assert_eq!(body["kinds"]["approval"]["phone"], true);
    me.patch_ok(json!({"kinds": {"approval": {"phone": false}}, "confirm": ["approval_push_off"]}))
        .await;
    assert_eq!(
        audits().await,
        2,
        "a second turn-off is a second audited event"
    );
    let body = me
        .patch_ok(json!({"kinds": {"approval": {"phone": null}}}))
        .await;
    assert_eq!(body["kinds"]["approval"]["phone"], true);
    assert_eq!(audits().await, 2);

    // Turning the *desktop* approval switch off is not the dangerous one: no token.
    let body = me
        .patch_ok(json!({"kinds": {"approval": {"desktop": false}}}))
        .await;
    assert_eq!(body["kinds"]["approval"]["desktop"], false);
    assert!(body.get("warnings").is_none());
    assert_eq!(audits().await, 2);
}

/// D5 별칭: `workDone.phone` and `work_complete_push` (read and written by
/// `…/notification-rules/push-kinds`) are one stored value; the `kinds` document never keeps a second.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn work_done_phone_is_the_work_complete_push_switch_in_both_directions() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;
    let column = || async {
        sqlx::query_scalar::<_, bool>(
            "SELECT work_complete_push FROM notification_rule \
              WHERE workspace_id = $1 AND member_id = $2",
        )
        .bind(tenant.workspace)
        .bind(tenant.me)
        .fetch_one(&su)
        .await
        .expect("read work_complete_push")
    };

    // Prefs → the column → the old surface.
    let body = me
        .patch_ok(json!({"kinds": {"workDone": {"phone": false, "desktop": false}}}))
        .await;
    assert_eq!(
        body["kinds"]["workDone"],
        json!({"phone": false, "desktop": false})
    );
    assert!(!column().await);
    let (status, old) = me.get("notification-rules/push-kinds").await;
    assert_eq!((status, &old["workComplete"]), (200, &json!(false)));
    assert_eq!(
        stored_kinds(&su, &tenant).await,
        Some(json!({"workDone": {"desktop": false}})),
        "only the desktop cell is in kinds; the phone switch is the column"
    );

    // The old surface → the column → prefs.
    let (status, _) = me
        .send(
            reqwest::Method::PATCH,
            "notification-rules/push-kinds",
            &json!({"workComplete": true}),
        )
        .await;
    assert_eq!(status, 200);
    assert!(column().await);
    assert_eq!(me.prefs().await["kinds"]["workDone"]["phone"], true);

    // `null` is the default (on).
    me.patch_ok(json!({"kinds": {"workDone": {"phone": false}}}))
        .await;
    assert!(!column().await);
    me.patch_ok(json!({"kinds": {"workDone": {"phone": null}}}))
        .await;
    assert!(column().await, "a reset is the default, on");
}

/// AC 40: an agent bearer is 403 on both methods (and nothing is written); no credential is 401; a
/// person of another tenant addressing this path is refused.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn an_agent_bearer_is_refused_and_so_is_a_stranger() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let elsewhere = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let url = format!(
        "{base}/v1/workspaces/{}/notification-prefs",
        tenant.workspace
    );
    let agent = agent_bearer(&su, &tenant).await;
    let body = json!({"phoneDelaySecs": 300});

    assert_eq!(
        http.get(&url)
            .bearer_auth(&agent)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        http.patch(&url)
            .bearer_auth(&agent)
            .json(&body)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(http.get(&url).send().await.unwrap().status(), 401);
    assert_eq!(
        http.patch(&url).json(&body).send().await.unwrap().status(),
        401
    );

    let stranger = Caller::of(&base, &elsewhere).await;
    assert_eq!(
        http.get(&url)
            .bearer_auth(&stranger.token)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        http.patch(&url)
            .bearer_auth(&stranger.token)
            .json(&body)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        rule_rows(&su, &tenant).await,
        0,
        "nothing was written for the refused"
    );
    assert_eq!(rule_rows(&su, &elsewhere).await, 0);
}

/// Two tenants: one member's switches are invisible to the other, a write never crosses, and the
/// table itself is RLS-bound (a `momo_app` transaction of the other tenant sees no row of this one).
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn two_tenants_never_see_each_others_preferences() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let (a, b) = (seed_tenant(&su).await, seed_tenant(&su).await);
    let app = momo_app_pool().await;
    let base = start_server(app.clone()).await;
    let (alice, bob) = (Caller::of(&base, &a).await, Caller::of(&base, &b).await);

    alice
        .patch_ok(json!({"kinds": {"dm": {"phone": false}}, "phoneDelaySecs": 300}))
        .await;
    let seen_by_bob = bob.prefs().await;
    assert_eq!(seen_by_bob["kinds"]["dm"]["phone"], true);
    assert_eq!(seen_by_bob["phoneDelaySecs"], 60);

    bob.patch_ok(json!({"kinds": {"mentionHuman": {"phone": false}}}))
        .await;
    let seen_by_alice = alice.prefs().await;
    assert_eq!(seen_by_alice["kinds"]["mentionHuman"]["phone"], true);
    assert_eq!(seen_by_alice["kinds"]["dm"]["phone"], false);

    // The row of A is not visible from B's tenant context, whatever the query says.
    let b_workspace = b.workspace;
    let visible: i64 = with_tenant_tx(&app, b_workspace, move |conn| {
        Box::pin(async move {
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM notification_rule")
                .fetch_one(&mut *conn)
                .await?;
            Ok::<_, momo_db::DbError>(count)
        })
    })
    .await
    .expect("count rows from B's context");
    assert_eq!(visible, 1, "B's context sees B's own row and nothing of A");
}

/// 수용 기준 1 / 27: the diagnostics' `kind_off` — the request names a kind and the member's **phone**
/// switch for it is off. It sits after `channel_muted` in the fixed order, carries the kind, and is
/// absent for another kind, for no kind, and when only the desktop cell is off.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn kind_off_is_reported_for_a_kind_whose_phone_switch_is_off() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;
    let codes = |body: &Value| -> Vec<String> {
        body["blockers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|blocker| blocker["code"].as_str().unwrap().to_string())
            .collect()
    };
    let diagnostics = |query: String| {
        let me = &me;
        async move {
            let (status, body) = me.get(&format!("notification-diagnostics{query}")).await;
            assert_eq!(status, 200, "{body}");
            body
        }
    };

    // Nothing switched off: no `kind_off`, for any kind.
    for kind in KINDS {
        let body = diagnostics(format!("?kind={kind}")).await;
        assert!(
            !codes(&body).contains(&"kind_off".to_string()),
            "{kind}: {body}"
        );
    }

    me.patch_ok(json!({"kinds": {"dm": {"phone": false}, "mentionHuman": {"desktop": false}}}))
        .await;
    // A pause and a mute beside it: `kind_off` takes its place after `channel_muted`.
    sqlx::query(
        "INSERT INTO notification_rule (workspace_id, member_id, dnd) VALUES ($1, $2, true) \
         ON CONFLICT (workspace_id, member_id) DO UPDATE SET dnd = true, dnd_until = NULL",
    )
    .bind(tenant.workspace)
    .bind(tenant.me)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO notification_pref (workspace_id, member_id, channel_id, muted_until) \
         VALUES ($1, $2, $3, NULL)",
    )
    .bind(tenant.workspace)
    .bind(tenant.me)
    .bind(tenant.channel)
    .execute(&su)
    .await
    .unwrap();

    let body = diagnostics(format!("?channelId={}&kind=dm", tenant.channel)).await;
    assert_eq!(
        codes(&body),
        ["paused", "channel_muted", "kind_off", "no_device"],
        "{body}"
    );
    let blocker = body["blockers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|blocker| blocker["code"] == "kind_off")
        .unwrap();
    assert_eq!(blocker, &json!({"code": "kind_off", "kind": "dm"}));
    assert_eq!(body["ok"], false);

    // Another kind, no kind, and a kind whose only *desktop* cell is off: not blocked.
    for query in ["?kind=mentionAgent", "?kind=mentionHuman", ""] {
        let body = diagnostics(query.to_string()).await;
        assert!(
            !codes(&body).contains(&"kind_off".to_string()),
            "{query}: {body}"
        );
    }

    // `workDone` is read from `work_complete_push`, the same value the old surface writes.
    me.patch_ok(json!({"kinds": {"workDone": {"phone": false}}}))
        .await;
    let body = diagnostics("?kind=workDone".to_string()).await;
    let blocker = body["blockers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|blocker| blocker["code"] == "kind_off")
        .expect("workDone is off");
    assert_eq!(blocker["kind"], "workDone");
}

/// The older writes name their own columns: a `PUT …/notification-rules` and a pause written after the
/// new preferences leave every new column as it was (and the pause reads through `effective`).
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn the_older_writes_leave_the_new_columns_alone() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;

    me.patch_ok(json!({
        "kinds": {"dm": {"phone": false}}, "phoneDelaySecs": 300, "approvalTimeSensitive": true,
        "presentation": {"sounds": {"dm": "oort.dm"}},
        "schedule": {"enabled": false, "tz": "Asia/Seoul", "days": [1, 2], "start": "09:00",
                     "end": "18:00", "passThrough": ["approval"]},
    }))
    .await;

    let until = chrono::Utc::now().timestamp_millis() + 3_600_000;
    for (method, tail, body) in [
        (
            reqwest::Method::PUT,
            "notification-rules",
            json!({"dnd": true, "mentionOverridesMute": true, "dndUntilMs": until}),
        ),
        (
            reqwest::Method::PATCH,
            "notification-rules",
            json!({"mentionOverridesMute": false}),
        ),
    ] {
        let (status, response) = me.send(method, tail, &body).await;
        assert_eq!(status, 200, "{response}");
    }

    let body = me.prefs().await;
    assert_eq!(body["kinds"]["dm"]["phone"], false);
    assert_eq!(body["phoneDelaySecs"], 300);
    assert_eq!(body["approvalTimeSensitive"], true);
    assert_eq!(body["presentation"]["sounds"]["dm"], "oort.dm");
    assert_eq!(body["schedule"]["tz"], "Asia/Seoul");
    assert_eq!(body["effective"]["paused"], true);
    assert_eq!(body["effective"]["pausedUntilMs"], until);
}

/// `effective.quiet` is the server's own evaluation, in the schedule's zone: inside the window it is
/// inactive; outside it is active and says when the window next opens; a schedule that is off — or
/// names a zone the database no longer knows — is "no schedule", never an error.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn effective_quiet_is_the_servers_own_evaluation() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;

    // Seoul has no DST: its wall clock is UTC+9 all year, so the expectation is plain arithmetic on
    // `now()`. Taken in one statement so the strings and the instant agree.
    let (inside_start, inside_end, ahead_start, ahead_end, ahead_instant_ms): (
        String,
        String,
        String,
        String,
        i64,
    ) = sqlx::query_as(
        "SELECT to_char(now() AT TIME ZONE 'Asia/Seoul' - interval '1 hour', 'HH24:MI'), \
                to_char(now() AT TIME ZONE 'Asia/Seoul' + interval '1 hour', 'HH24:MI'), \
                to_char(now() AT TIME ZONE 'Asia/Seoul' + interval '1 hour', 'HH24:MI'), \
                to_char(now() AT TIME ZONE 'Asia/Seoul' + interval '2 hours', 'HH24:MI'), \
                (extract(epoch FROM date_trunc('minute', now() + interval '1 hour')) * 1000)::bigint",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    let every_day = json!([0, 1, 2, 3, 4, 5, 6]);
    let schedule = |enabled: bool, start: &str, end: &str| {
        json!({"schedule": {"enabled": enabled, "tz": "Asia/Seoul", "days": every_day,
                            "start": start, "end": end, "passThrough": ["approval"]}})
    };

    // Inside the window (an hour either side of now, every day): flowing.
    let body = me
        .patch_ok(schedule(true, &inside_start, &inside_end))
        .await;
    assert_eq!(
        body["effective"]["quiet"],
        json!({"active": false, "resumesAtMs": null}),
        "{body}"
    );

    // The window opens an hour from now: quiet, and it says exactly when.
    let body = me.patch_ok(schedule(true, &ahead_start, &ahead_end)).await;
    assert_eq!(body["effective"]["quiet"]["active"], true, "{body}");
    assert_eq!(
        body["effective"]["quiet"]["resumesAtMs"], ahead_instant_ms,
        "{body}"
    );
    assert_eq!(
        me.prefs().await["effective"]["quiet"],
        body["effective"]["quiet"]
    );

    // The same window switched off is no schedule.
    let body = me.patch_ok(schedule(false, &ahead_start, &ahead_end)).await;
    assert_eq!(
        body["effective"]["quiet"],
        json!({"active": false, "resumesAtMs": null})
    );

    // A stored zone the database does not know (a tzdata change, a hand edit): the read still
    // answers, and it reads as no schedule.
    me.patch_ok(schedule(true, &ahead_start, &ahead_end)).await;
    sqlx::query(
        "UPDATE notification_rule SET schedule = jsonb_set(schedule, '{tz}', '\"Mars/Phobos\"') \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(tenant.workspace)
    .bind(tenant.me)
    .execute(&su)
    .await
    .unwrap();
    let body = me.prefs().await;
    assert_eq!(
        body["effective"]["quiet"],
        json!({"active": false, "resumesAtMs": null}),
        "{body}"
    );
}

/// A schedule is replaced whole (D13: no partial merge) and `null` removes it.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn a_schedule_is_replaced_whole_and_null_removes_it() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;

    let first = json!({"enabled": true, "tz": "Asia/Seoul", "days": [1, 2, 3], "start": "09:00",
                       "end": "18:00", "passThrough": ["approval", "dm"]});
    let body = me.patch_ok(json!({"schedule": first})).await;
    assert_eq!(body["schedule"], first);

    // A different schedule replaces every field — including the pass-through list.
    let second = json!({"enabled": false, "tz": "America/Los_Angeles", "days": [5],
                        "start": "22:00", "end": "06:00", "passThrough": []});
    let body = me.patch_ok(json!({"schedule": second})).await;
    assert_eq!(body["schedule"], second);
    assert_eq!(me.prefs().await["schedule"], second);

    // A duplicate in the pass-through list is folded; the day list is stored as sent.
    let body = me
        .patch_ok(
            json!({"schedule": {"enabled": true, "tz": "UTC", "days": [0], "start": "01:00",
                                      "end": "02:00", "passThrough": ["dm", "dm", "approval"]}}),
        )
        .await;
    assert_eq!(body["schedule"]["passThrough"], json!(["dm", "approval"]));

    // `null` removes it.
    let body = me.patch_ok(json!({"schedule": null})).await;
    assert_eq!(body["schedule"], Value::Null);
    assert_eq!(body["effective"]["quiet"]["active"], false);
}

/// #4494 review M-1. Two people in one workspace: row-level security fences the *workspace*, so the
/// only thing between one member's preferences and another's is the `member_id` of every statement.
/// Each PATCH changes something of every stored kind (the aliased work switch and a schedule
/// included); the other person's row must stay byte for byte what it was — `updated_at` too — and each
/// person's GET must show only their own values.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn two_people_of_one_workspace_never_touch_each_others_row() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let a = seed_tenant(&su).await;
    let b = add_human(&su, &a).await;
    let base = start_server(momo_app_pool().await).await;
    let (alice, bob) = (Caller::of(&base, &a).await, Caller::of(&base, &b).await);

    // Bob stores one of everything, the dangerous switch and the aliased work switch included.
    bob.patch_ok(json!({
        "kinds": {"dm": {"phone": false}, "mentionAgent": {"desktop": false},
                  "approval": {"phone": false}, "workDone": {"phone": false}},
        "phoneDelaySecs": 0, "keywordOverridesMute": false, "approvalTimeSensitive": true,
        "presentation": {"sounds": {"dm": "oort.dm"}},
        "schedule": {"enabled": false, "tz": "Asia/Seoul", "days": [1, 2], "start": "09:00",
                     "end": "18:00", "passThrough": ["approval"]},
        "confirm": ["approval_push_off"],
    }))
    .await;
    let bobs_row = row_snapshot(&su, &b).await.expect("bob has a row");
    let bobs_view = bob.prefs().await;

    // Alice changes something of every kind, with values that differ from Bob's.
    alice
        .patch_ok(json!({
            "kinds": {"dm": {"phone": true, "desktop": true}, "mentionHuman": {"phone": false},
                      "workDone": {"phone": false}, "approval": {"desktop": false}},
            "phoneDelaySecs": 300, "keywordOverridesMute": true, "approvalTimeSensitive": false,
            "presentation": {"sounds": {"mentionHuman": "none"}},
            "schedule": {"enabled": false, "tz": "America/Los_Angeles", "days": [5],
                         "start": "22:00", "end": "06:00", "passThrough": []},
        }))
        .await;
    assert_eq!(
        row_snapshot(&su, &b).await.as_ref(),
        Some(&bobs_row),
        "alice's PATCH changed bob's stored row"
    );
    assert_eq!(
        bob.prefs().await,
        bobs_view,
        "bob reads what he stored, not what alice wrote"
    );

    // Alice reads her own values and nothing of Bob's.
    let alices_view = alice.prefs().await;
    assert_eq!(
        alices_view["kinds"]["dm"],
        json!({"phone": true, "desktop": true})
    );
    assert_eq!(
        alices_view["kinds"]["approval"]["phone"], true,
        "bob's off switch is not alice's"
    );
    assert_eq!(alices_view["kinds"]["mentionHuman"]["phone"], false);
    assert_eq!(alices_view["phoneDelaySecs"], 300);
    assert_eq!(alices_view["approvalTimeSensitive"], false);
    assert_eq!(
        alices_view["presentation"]["sounds"],
        json!({"mentionHuman": "none"})
    );
    assert_eq!(alices_view["schedule"]["tz"], "America/Los_Angeles");

    // The other way round: Bob's PATCH leaves Alice's row alone.
    let alices_row = row_snapshot(&su, &a).await.expect("alice has a row");
    bob.patch_ok(
        json!({"kinds": {"mentionHuman": {"phone": true}, "dm": {"phone": null}},
                        "phoneDelaySecs": 60}),
    )
    .await;
    assert_eq!(
        row_snapshot(&su, &a).await.as_ref(),
        Some(&alices_row),
        "bob's PATCH changed alice's stored row"
    );
    assert_eq!(alice.prefs().await, alices_view);
}

/// #4494 review M-1, the diagnostics half: `kind_off` reads the **caller's** switch. Bob's `dm` and
/// `workDone` are off, Alice's `mentionAgent` is off; each is asked about all three and only the
/// person who turned a kind off is told so.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn kind_off_never_reads_another_persons_switch() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let a = seed_tenant(&su).await;
    let b = add_human(&su, &a).await;
    let base = start_server(momo_app_pool().await).await;
    let (alice, bob) = (Caller::of(&base, &a).await, Caller::of(&base, &b).await);
    bob.patch_ok(json!({"kinds": {"dm": {"phone": false}, "workDone": {"phone": false}}}))
        .await;
    alice
        .patch_ok(json!({"kinds": {"mentionAgent": {"phone": false}}}))
        .await;

    let kind_off = |who: &Caller, kind: &str| {
        let tail = format!("notification-diagnostics?kind={kind}");
        let who_http = who.http.clone();
        let (url, token) = (who.url(&tail), who.token.clone());
        async move {
            let response = who_http
                .get(url)
                .bearer_auth(token)
                .send()
                .await
                .expect("GET diagnostics");
            assert_eq!(response.status(), 200);
            let body: Value = response.json().await.expect("diagnostics body");
            body["blockers"]
                .as_array()
                .expect("blockers")
                .iter()
                .find(|blocker| blocker["code"] == "kind_off")
                .map(|blocker| blocker["kind"].as_str().unwrap_or("").to_string())
        }
    };
    for (kind, bob_turned_it_off, alice_turned_it_off) in [
        ("dm", true, false),
        ("workDone", true, false),
        ("mentionAgent", false, true),
    ] {
        assert_eq!(
            kind_off(&bob, kind).await.is_some(),
            bob_turned_it_off,
            "bob asks about {kind}"
        );
        assert_eq!(
            kind_off(&alice, kind).await.is_some(),
            alice_turned_it_off,
            "alice asks about {kind}"
        );
    }
}

/// #4494 review M-1, the locking half: a PATCH takes **its own** row's lock and nobody else's. Bob's
/// row is held by another transaction; Alice's PATCH must go through at once. A statement of hers that
/// selected or updated her workspace's rows without her `member_id` would queue behind Bob's lock.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn a_patch_locks_only_the_callers_own_row() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let a = seed_tenant(&su).await;
    let b = add_human(&su, &a).await;
    let base = start_server(momo_app_pool().await).await;
    let (alice, bob) = (Caller::of(&base, &a).await, Caller::of(&base, &b).await);
    alice.patch_ok(json!({"phoneDelaySecs": 300})).await;
    bob.patch_ok(json!({"phoneDelaySecs": 0})).await;

    let mut held = su.begin().await.expect("begin the holding transaction");
    sqlx::query(
        "SELECT 1 FROM notification_rule WHERE workspace_id = $1 AND member_id = $2 FOR UPDATE",
    )
    .bind(b.workspace)
    .bind(b.me)
    .fetch_one(&mut *held)
    .await
    .expect("hold bob's row lock");

    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        alice.patch(json!({"phoneDelaySecs": 60, "kinds": {"dm": {"phone": false}}})),
    )
    .await;
    held.rollback().await.expect("release bob's row lock");
    let (status, body) = outcome
        .expect("alice's PATCH queued behind bob's row lock: a statement of hers reaches his row");
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["phoneDelaySecs"], 60);
    assert_eq!(
        bob.prefs().await["phoneDelaySecs"],
        0,
        "bob's value is still bob's"
    );
}

/// #4494 review L-1: the route reads at most 8 KiB (axum's default is 2 MiB, the honest maximum is about
/// 1.5 KiB). The largest honest body — every kind with every cell it has, every sound slot, a schedule
/// that lets all ten kinds through — fits with room; a body over the limit is 413 and writes nothing.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn a_patch_body_over_the_limit_is_refused_and_the_largest_honest_one_fits() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;

    let mut kinds = serde_json::Map::new();
    for kind in KINDS {
        let has_desktop =
            !["agentAnswer", "keyword", "threadReply", "scheduledFailed"].contains(&kind);
        let cells = if has_desktop {
            json!({"phone": true, "desktop": true})
        } else {
            json!({"phone": true})
        };
        kinds.insert(kind.to_string(), cells);
    }
    let sounds: serde_json::Map<String, Value> = KINDS
        .iter()
        .filter(|kind| **kind != "huddleStart")
        .map(|kind| (kind.to_string(), json!("oort.message.b")))
        .collect();
    // A canonical zone, not a backward link: Debian trixie moved the links (`ComodRivadavia`) to
    // `tzdata-legacy`, so a link name is only valid on some PG images (#7275).
    let honest = json!({
        "kinds": kinds,
        "presentation": {"sounds": sounds},
        "schedule": {"enabled": true, "tz": "America/Argentina/Buenos_Aires",
                     "days": [0, 1, 2, 3, 4, 5, 6], "start": "09:00", "end": "18:00",
                     "passThrough": KINDS},
        "phoneDelaySecs": 300, "keywordOverridesMute": false, "approvalTimeSensitive": true,
        "confirm": ["approval_push_off"],
    });
    let size = serde_json::to_vec(&honest).unwrap().len();
    assert!(
        size < 4 * 1024,
        "the honest maximum is {size} bytes: well inside the 8 KiB limit"
    );
    let (status, body) = me.patch(honest).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(rule_rows(&su, &tenant).await, 1);

    // Over the limit: refused before the body is parsed; the stored row is untouched.
    let before = row_snapshot(&su, &tenant).await;
    let (status, _) = me
        .patch(json!({"phoneDelaySecs": 0, "padding": "x".repeat(9 * 1024)}))
        .await;
    assert_eq!(status, 413, "a 9 KiB body is over the limit");
    assert_eq!(
        row_snapshot(&su, &tenant).await,
        before,
        "a refused body writes nothing"
    );
}

/// #4494 review L-1: a schedule is replaced whole, so a client sends its zone back with every edit; an
/// unchanged name needs no 15 ms scan of `pg_timezone_names`. Observed through two hand-made stored
/// zones: one the scan does not list but the database still resolves (the equal name is accepted — that
/// is the skip), one the database no longer resolves (the equal name is **not** vouched for and takes
/// the scan, which refuses it, so a retired name cannot be saved again).
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn an_unchanged_time_zone_skips_the_name_scan_and_a_stale_one_does_not() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;
    let schedule = |tz: &str| {
        json!({"schedule": {"enabled": false, "tz": tz, "days": [1], "start": "09:00",
                            "end": "18:00", "passThrough": ["approval"]}})
    };
    let store_tz = |tz: &'static str| {
        let (su, tenant) = (su.clone(), (tenant.workspace, tenant.me));
        async move {
            sqlx::query(
                "UPDATE notification_rule SET schedule = jsonb_set(schedule, '{tz}', to_jsonb($3::text)) \
                  WHERE workspace_id = $1 AND member_id = $2",
            )
            .bind(tenant.0)
            .bind(tenant.1)
            .bind(tz)
            .execute(&su)
            .await
            .expect("store a zone by hand");
        }
    };

    // A real zone is looked up the first time and stored.
    me.patch_ok(schedule("Asia/Seoul")).await;

    // `UTC+9` resolves (a POSIX form) but is not in `pg_timezone_names`. Stored by hand, the **same**
    // name is accepted again: it is not scanned for, it only has to still resolve.
    store_tz("UTC+9").await;
    let (status, body) = me.patch(schedule("UTC+9")).await;
    assert_eq!(
        status, 200,
        "an unchanged name is not looked up again: {body}"
    );
    // A different name of the same kind is a new name and takes the scan, which refuses it.
    let (status, body) = me.patch(schedule("UTC+8")).await;
    assert_eq!((status, error_code(&body)), (400, "invalid_time_zone"));

    // A stored name the database no longer resolves is not vouched for: the equal name is scanned
    // for, found missing and refused — it cannot be saved again.
    store_tz("Mars/Phobos").await;
    let (status, body) = me.patch(schedule("Mars/Phobos")).await;
    assert_eq!((status, error_code(&body)), (400, "invalid_time_zone"));
    // And the way out is a real zone.
    me.patch_ok(schedule("Europe/Berlin")).await;
}

/// ADR-0206 증보 6 HN1·HN5 (#2767): `huddleStart` exposes independent `phone` and `desktop`
/// cells (both default `true`, `null` resets to `true`), accepts `schedule.passThrough`, refuses
/// `presentation.sounds.huddleStart` with 400 `unknown_kind`, and drives `kind_off` in
/// diagnostics solely from its `phone` cell.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a real Postgres"]
async fn huddle_start_switches_sound_refusal_pass_through_and_diagnostics() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let tenant = seed_tenant(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let me = Caller::of(&base, &tenant).await;
    let codes = |body: &Value| -> Vec<String> {
        body["blockers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|blocker| blocker["code"].as_str().unwrap().to_string())
            .collect()
    };

    // Absent row reads both cells as true and writes nothing.
    let initial = me.prefs().await;
    assert_eq!(
        initial["kinds"]["huddleStart"],
        json!({"phone": true, "desktop": true})
    );
    assert_eq!(rule_rows(&su, &tenant).await, 0);

    // Refused sound write leaves no row behind.
    let (status, refused) = me
        .patch(json!({"presentation": {"sounds": {"huddleStart": "oort.message"}}}))
        .await;
    assert_eq!((status, error_code(&refused)), (400, "unknown_kind"));
    assert_eq!(rule_rows(&su, &tenant).await, 0);

    // Turning only `desktop` off leaves `phone` on and does not raise `kind_off`.
    let body = me
        .patch_ok(json!({"kinds": {"huddleStart": {"desktop": false}}}))
        .await;
    assert_eq!(
        body["kinds"]["huddleStart"],
        json!({"phone": true, "desktop": false})
    );
    let (status, diag) = me
        .get(&format!(
            "notification-diagnostics?channelId={}&kind=huddleStart",
            tenant.channel
        ))
        .await;
    assert_eq!(status, 200, "{diag}");
    assert!(!codes(&diag).contains(&"kind_off".to_string()), "{diag}");

    // Turning `phone` off raises `kind_off` (alongside `paused` and `channel_muted` in order)
    // while keeping `desktop` independent.
    let body = me
        .patch_ok(json!({"kinds": {"huddleStart": {"phone": false}}}))
        .await;
    assert_eq!(
        body["kinds"]["huddleStart"],
        json!({"phone": false, "desktop": false})
    );
    sqlx::query(
        "UPDATE notification_rule SET dnd = true, dnd_until = NULL \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(tenant.workspace)
    .bind(tenant.me)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO notification_pref (workspace_id, member_id, channel_id, muted_until) \
         VALUES ($1, $2, $3, NULL)",
    )
    .bind(tenant.workspace)
    .bind(tenant.me)
    .bind(tenant.channel)
    .execute(&su)
    .await
    .unwrap();

    let (status, diag) = me
        .get(&format!(
            "notification-diagnostics?channelId={}&kind=huddleStart",
            tenant.channel
        ))
        .await;
    assert_eq!(status, 200, "{diag}");
    assert_eq!(
        codes(&diag),
        ["paused", "channel_muted", "kind_off", "no_device"],
        "{diag}"
    );
    let blocker = diag["blockers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["code"] == "kind_off")
        .expect("huddleStart kind_off");
    assert_eq!(blocker, &json!({"code": "kind_off", "kind": "huddleStart"}));

    // `null` resets each cell back to `true` and drops the stored object when empty.
    let body = me
        .patch_ok(json!({"kinds": {"huddleStart": {"phone": null}}}))
        .await;
    assert_eq!(
        body["kinds"]["huddleStart"],
        json!({"phone": true, "desktop": false})
    );
    let (status, diag) = me
        .get(&format!(
            "notification-diagnostics?channelId={}&kind=huddleStart",
            tenant.channel
        ))
        .await;
    assert_eq!(status, 200, "{diag}");
    assert!(!codes(&diag).contains(&"kind_off".to_string()), "{diag}");

    let body = me
        .patch_ok(json!({"kinds": {"huddleStart": {"desktop": null}}}))
        .await;
    assert_eq!(
        body["kinds"]["huddleStart"],
        json!({"phone": true, "desktop": true})
    );
    assert_eq!(stored_kinds(&su, &tenant).await, None);

    // `schedule.passThrough` accepts `huddleStart`.
    let body = me
        .patch_ok(json!({
            "schedule": {
                "enabled": true,
                "tz": "Asia/Seoul",
                "days": [1, 2, 3, 4, 5],
                "start": "09:00",
                "end": "18:00",
                "passThrough": ["huddleStart"]
            }
        }))
        .await;
    assert_eq!(body["schedule"]["passThrough"], json!(["huddleStart"]));
}
