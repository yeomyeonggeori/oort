//! #8071 (ADR-0222 증보 2026-12-22 K1 · K2 · K3 · K7, 칸 DW-5a) — work items that come out of a run, on the
//! real router and the real tick, as the **production** roles (`bootstrap_runtime_roles.sql`): the api and
//! the tick as `momo_app`, a turn's reports and end as `momo_worker`, the approval expiry as
//! `momo_notifier`.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `a_start_report_alone_makes_no_work_item` | the first stage after a pickup is the server's; the next one is the agent's; a team-AI turn has no pickup | `REAL_STAGE` |
//! | `a_card_the_server_raised_is_not_a_signal` | three origins 0, the agent's own card 1 | `AGENT_ASKED` |
//! | `only_a_persons_call_from_the_app_makes_an_item` | K1's table, the stamp, that it cannot change and is told to nobody | `may_make_an_item`; the `called_via` bind; `agent_run_called_via_immutable` |
//! | `the_stamp_is_given_in_three_places_only` (no DB) | no fourth sender stamps | a new non-`false` `called_from_app` |
//! | `a_connections_message_neither_creates_attaches_nor_moves` | a developer token's and the timed tick's message in the same thread do nothing; the app's joins | the `from_app` check in `follow_run_in_tx` |
//! | `a_reassigned_item_follows_its_assignee_not_its_first_caller` | who joins which, who moves it | the ORDER BY of `item_to_join_in_tx`; `caller == assignee` in `decide` |
//! | `concurrent_signals_make_one_item_and_one_number` | one item, one number, under eight ticks at once | the advisory key **and** `work_item_run_source_uk` |
//! | `every_writer_of_a_run_is_followed_without_new_grants` | worker, notifier and api writes all arrive; none of them holds anything on `work_item` | any follow trigger; the notifier's or worker's INSERT in the lockdown block |
//! | `a_lost_wake_is_caught_by_the_sweep` | rows left while nobody ran are worked by the next start | the loop's look |
//! | `a_signal_committed_during_a_follow_is_not_lost` | an end committed after the facts were read stays in the list; a second follower reads after the lock | the seq list in the DELETE; the lock before `load_facts_in_tx` |
//! | `a_poison_row_blocks_nobody` | five tries, then left; others go on; 25 per workspace | `attempts`; the interleaving in `due_work_item_runs` |
//! | `a_work_only_connection_reads_no_message_text_through_a_title` | list, one, close: `withheld`; the cap applies on the next request | `withhold_message_title` |
//! | `leaving_the_channel_serializes_with_creation` | a leave, or a change to guest, that is not committed yet decides | the `membership … FOR SHARE`; the `workspace_membership … FOR SHARE` |
//! | `item_frames_follow_the_history_floor` | both frames carry the seq they are judged by, before and after the message is deleted; `momo-relay` `room_floor_routing_pg` has the other half (who then hears them) | `title_message_seq_in_tx` in the emitters |
//! | `a_failed_follow_never_fails_the_report` | the report commits, the row stays | the separate transaction |
//! | `a_root_with_children_is_attached_whole_or_not_at_all` | the chain in one statement; no second item; a child born during the attach | `agent_run_work_item_chain_check`; `FOR UPDATE` in `lock_chains_in_tx` with `FOR KEY SHARE` in the guard |
//! | `a_title_is_cleaned_and_a_persons_title_survives_the_message` | K2-1 · K2-3, closed items too | `title_from`; the title columns the PATCH clears |
//! | `an_auto_item_grants_the_agent_nothing` | no doer, no participant, the run's requester and rights columns unchanged | `doer_member_id` in the INSERT |
//! | `no_title_leaves_through_audit_frame_or_queue` | 0 characters of the title | — |
//! | `the_switch_stops_creation_and_does_not_backfill` | off throws the rows away; a later row does not bring the past back; the recount | `discard_once`; judging the claimed rows instead of the run's past; `recount_workspace` |
//! | `many_reports_and_many_agents_in_one_thread_make_one_work_item` | one key | the join before the INSERT |
//! | `the_daily_cap_stops_items_but_not_runs_and_burns_no_number` | 30 per person, 100 per channel, before the INSERT | `under_the_daily_cap_in_tx` |
//! | `an_outsider_reads_no_title_number_or_count_of_a_private_channels_item` | 404, empty list, zero counts | `VISIBLE_ITEM` |
//! | `a_member_below_the_history_floor_does_not_see_the_item` | the item is not there, and still not after the message is deleted | `title_above_floor` |
//! | `deleting_or_editing_the_call_rewrites_the_title_in_the_same_transaction` | same commit, any state | `retitle_*_in_tx` in the two handlers |
//! | `a_caller_who_left_or_became_a_guest_gets_no_item` | the caller is judged when the item is made | the eligibility read |
//! | `a_title_tells_nothing_about_rooms_the_caller_is_not_in` | the same title whether or not the guessed room exists, made and edited (review r1 M1) | channel names in `names_in_message_in_tx` |
//! | `a_persons_streamed_edit_rewrites_the_title_too` | the `stream` form of the edit (L1) | `retitle_edited_in_tx` in `stream_edit` |
//! | `a_long_blocked_run_waits_longer_and_is_counted_in_the_end` | (L2) | the wait and the `attempts` of a lock conflict in `put_back` |
//! | `a_recount_comes_back_for_an_item_that_was_busy` | (L2) | `Recounted::left` |
//! | `a_progress_line_about_a_run_does_not_deadlock_with_its_worker` | (L3) | `FOR NO KEY UPDATE OF w` in `scoped_item_in_tx` |
//! | `a_worker_adding_a_child_while_the_item_is_held_does_not_deadlock` | K7's lock strength | `FOR NO KEY UPDATE` → `FOR UPDATE` |
//!
//! `#[ignore]` — needs a real, disposable Postgres (superuser `DATABASE_URL`):
//!
//! ```text
//! cargo test -p momo-server --test work_item_from_run_pg -- --ignored --test-threads=1
//! ```

use std::net::SocketAddr;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use momo_auth::dev_token::{DevTool, NewDevCard, FIXED_POLICY};
use momo_db::sqlx::{self, Row as _};
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_server::config::{AgentGatewayMode, AgentGatewaySettings, SchedulerSettings};
use momo_server::work_item_follow::{
    discard_once, follow_once, recount_workspace, start, FollowReport, DAILY_ITEMS_PER_CHANNEL,
    DAILY_ITEMS_PER_PERSON, MAX_ATTEMPTS,
};
use momo_server::{build_app, scheduler, AppState};
use momo_test_support::{
    database_url, momo_app_pool, momo_notifier_pool, momo_worker_pool, resolve_psql,
    superuser_pool, test_lock,
};
use reqwest::Method;
use serde_json::{json, Value};
use tokio::sync::watch;
use uuid::Uuid;

const PASSWORD: &str = "work-item-from-run-pg";

/// Migrations, then the file production provisions its roles with. The dev file is never applied: its
/// blanket grants would hide a privilege a role is missing.
fn ensure_schema_and_production_roles() {
    static READY: Mutex<bool> = Mutex::new(false);
    let mut ready = READY.lock().expect("schema lock");
    if *ready {
        return;
    }
    let roles = || {
        let mut command = Command::new(resolve_psql());
        command
            .arg(database_url())
            .args(["-v", "ON_ERROR_STOP=1", "--no-psqlrc", "--quiet", "-f"])
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../infra/rust/sql/bootstrap_runtime_roles.sql"
            ))
            .stderr(std::process::Stdio::null());
        for (key, value) in [
            (
                "MOMO_APP_POSTGRES_PASSWORD",
                momo_test_support::momo_app_password(),
            ),
            (
                "RELAY_POSTGRES_PASSWORD",
                momo_test_support::momo_relay_password(),
            ),
            (
                "WORKER_POSTGRES_PASSWORD",
                momo_test_support::momo_worker_password(),
            ),
            (
                "NOTIFIER_POSTGRES_PASSWORD",
                momo_test_support::momo_notifier_password(),
            ),
        ] {
            command.env(key, value);
        }
        assert!(
            command.status().expect("spawn psql").success(),
            "bootstrap_runtime_roles.sql failed"
        );
    };
    roles();
    momo_db::migrate::run_migrations(
        &database_url(),
        &momo_db::migrate::default_migrations_dir(),
        momo_db::migrate::SeedMode::None,
    )
    .expect("apply all migrations");
    roles();
    *ready = true;
}

struct Person {
    id: Uuid,
    jwt: String,
}

struct World {
    su: PgPool,
    app: PgPool,
    worker: PgPool,
    notifier: PgPool,
    state: AppState,
    http: reqwest::Client,
    base: String,
    ws: Uuid,
    owner: Person,
    caller: Person,
    other: Person,
    /// Three agents of the room.
    agents: [Uuid; 3],
    /// Public; everyone above is in it.
    room: Uuid,
    /// Private; the caller and the agents only.
    private: Uuid,
}

async fn seed_channel(su: &PgPool, ws: Uuid, kind: &str, by: Uuid, members: &[Uuid]) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by) \
         VALUES ($1, $2, $3::channel_kind, CASE WHEN $3 <> 'dm' THEN 'c-' || left($1::text, 8) END, \
                 CASE WHEN $3 = 'dm' THEN 'k-' || $1::text END, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(by)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    for member in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(id)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
    }
    id
}

async fn seed_person(su: &PgPool, ws: Uuid, role: &str, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, 'h' || left(replace($1::text, '-', ''), 10))",
    )
    .bind(id)
    .bind(ws)
    .bind(name)
    .execute(su)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $1::text || '@example.test', true, momo_password_hash($3))",
    )
    .bind(id)
    .bind(ws)
    .bind(PASSWORD)
    .execute(su)
    .await
    .expect("human");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("workspace_membership");
    id
}

async fn seed_agent(su: &PgPool, ws: Uuid, owner: Uuid, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, 'ag-' || left($1::text, 8))",
    )
    .bind(id)
    .bind(ws)
    .bind(name)
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, \
                            max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 200, 50, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("agent workspace_membership");
    id
}

/// One answer, status and JSON.
async fn call(
    http: &reqwest::Client,
    method: Method,
    url: String,
    token: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let mut request = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.expect("http call");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

async fn world() -> World {
    world_with_projects(false).await
}

async fn world_with_projects(projects: bool) -> World {
    ensure_schema_and_production_roles();
    let su = superuser_pool().await;
    // The list is one for the whole database; what an earlier test left is not this one's.
    sqlx::query("DELETE FROM work_item_follow_signal")
        .execute(&su)
        .await
        .expect("empty list");
    let app = momo_app_pool().await;
    let state = AppState::new(
        app.clone(),
        "work-item-from-run-pg-signing-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_projects_enabled(projects)
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: "test-only".to_string(),
        allow_legacy_secret: false,
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let address: SocketAddr = listener.local_addr().expect("address");
    let router = build_app(state.clone());
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    let (http, base) = (reqwest::Client::new(), format!("http://{address}"));

    let ws = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO workspace (id, slug, name) VALUES ($1, 'w-' || $1::text, '달무리 스튜디오')",
    )
    .bind(ws)
    .execute(&su)
    .await
    .expect("workspace");
    let mut people = Vec::new();
    for (role, name) in [
        ("owner", "이도현"),
        ("member", "최민수"),
        ("member", "박서연"),
    ] {
        let id = seed_person(&su, ws, role, name).await;
        let (status, body) = call(
            &http,
            Method::POST,
            format!("{base}/v1/auth/login"),
            "",
            Some(json!({"email": format!("{id}@example.test"), "password": PASSWORD, "workspace": ws})),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        people.push(Person {
            id,
            jwt: body["accessToken"].as_str().expect("token").to_string(),
        });
    }
    let [owner, caller, other]: [Person; 3] = people.try_into().ok().expect("three people");
    let agents = [
        seed_agent(&su, ws, owner.id, "코메토").await,
        seed_agent(&su, ws, owner.id, "정리 도우미").await,
        seed_agent(&su, ws, owner.id, "검토 도우미").await,
    ];
    let mut all = vec![owner.id, caller.id, other.id];
    all.extend(agents);
    let room = seed_channel(&su, ws, "public", owner.id, &all).await;
    let private = seed_channel(
        &su,
        ws,
        "private",
        caller.id,
        &[caller.id, agents[0], agents[1]],
    )
    .await;
    World {
        su,
        app,
        worker: momo_worker_pool().await,
        notifier: momo_notifier_pool().await,
        state,
        http,
        base,
        ws,
        owner,
        caller,
        other,
        agents,
        room,
        private,
    }
}

/// An item as the database holds it.
#[derive(Debug, Clone, PartialEq)]
struct Item {
    id: Uuid,
    number: i64,
    title: String,
    state: String,
    assignee_member_id: Uuid,
    created_by_member_id: Uuid,
    title_source: Option<String>,
    closed_via: Option<String>,
    closed_by_member_id: Option<Uuid>,
}

impl World {
    fn url(&self, tail: &str) -> String {
        format!("{}/v1/workspaces/{}/{tail}", self.base, self.ws)
    }

    async fn send(&self, token: &str, channel: Uuid, root: Option<Uuid>, body: &str) -> Uuid {
        let mut request = json!({"clientMsgId": Uuid::new_v4(), "body": body});
        if let Some(root) = root {
            request["rootId"] = json!(root);
        }
        let (status, sent) = call(
            &self.http,
            Method::POST,
            self.url(&format!("channels/{channel}/messages")),
            token,
            Some(request),
        )
        .await;
        assert_eq!(status, 201, "{sent}");
        sent["id"].as_str().expect("id").parse().expect("uuid")
    }

    async fn runs_of(&self, message: Uuid) -> Vec<Uuid> {
        sqlx::query_scalar("SELECT id FROM agent_run WHERE trigger_message_id = $1 ORDER BY id")
            .bind(message)
            .fetch_all(&self.su)
            .await
            .expect("runs")
    }

    /// A person calls the first agent from the app. The message and its one run.
    async fn call_agent(
        &self,
        person: &Person,
        channel: Uuid,
        root: Option<Uuid>,
        words: &str,
    ) -> (Uuid, Uuid) {
        let message = self
            .send(
                &person.jwt,
                channel,
                root,
                &format!("<@{}> {words}", self.agents[0]),
            )
            .await;
        let runs = self.runs_of(message).await;
        assert_eq!(runs.len(), 1, "one agent, one run");
        (message, runs[0])
    }

    /// One row of the run's own record, written by the worker's role.
    async fn event(&self, run: Uuid, kind: &str, stage: Option<&str>) {
        sqlx::query("SELECT agent_run_event_append($1, $2, $3, $4, NULL, NULL, NULL)")
            .bind(self.ws)
            .bind(run)
            .bind(kind)
            .bind(stage)
            .execute(&self.worker)
            .await
            .expect("event");
    }

    async fn set_status(&self, run: Uuid, status: &str) {
        sqlx::query(
            "UPDATE agent_run SET status = $2::run_status, updated_at = now(), \
                    started_at = COALESCE(started_at, now()), \
                    finished_at = CASE WHEN $2 IN ('succeeded','failed','timed_out','cancelled') \
                                       THEN now() END \
              WHERE id = $1",
        )
        .bind(run)
        .bind(status)
        .execute(&self.worker)
        .await
        .expect("status");
    }

    /// The agent names a step of its own: a pickup, its start report, and a step.
    async fn signal(&self, run: Uuid) {
        self.event(run, "claimed", None).await;
        self.event(run, "stage", Some("시작: 요청 확인")).await;
        self.event(run, "stage", Some("자료 읽는 중")).await;
        self.set_status(run, "running").await;
    }

    async fn approval(&self, run: Uuid, channel: Uuid, payload: Value) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO approval (workspace_id, run_id, channel_id, requested_by, action_type, payload, \
                                   expires_at) \
             VALUES ($1, $2, $3, $4, 'tool_call', $5, now() + interval '1 hour') RETURNING id",
        )
        .bind(self.ws)
        .bind(run)
        .bind(channel)
        .bind(self.agents[0])
        .bind(payload)
        .fetch_one(&self.worker)
        .await
        .expect("approval")
    }

    async fn tick(&self) -> FollowReport {
        let report = follow_once(&self.app).await.expect("a look");
        assert_eq!(report.failed, 0, "{report:?}");
        report
    }

    async fn items(&self) -> Vec<Item> {
        sqlx::query(
            "SELECT id, number, title, state, assignee_member_id, created_by_member_id, title_source, \
                    closed_via, closed_by_member_id \
               FROM work_item WHERE workspace_id = $1 ORDER BY number",
        )
        .bind(self.ws)
        .fetch_all(&self.su)
        .await
        .expect("items")
        .iter()
        .map(|row| Item {
            id: row.get("id"),
            number: row.get("number"),
            title: row.get("title"),
            state: row.get("state"),
            assignee_member_id: row.get("assignee_member_id"),
            created_by_member_id: row.get("created_by_member_id"),
            title_source: row.get("title_source"),
            closed_via: row.get("closed_via"),
            closed_by_member_id: row.get("closed_by_member_id"),
        })
        .collect()
    }

    async fn only_item(&self) -> Item {
        let items = self.items().await;
        assert_eq!(items.len(), 1, "{items:?}");
        items.into_iter().next().unwrap()
    }

    async fn item_of(&self, run: Uuid) -> Option<Uuid> {
        sqlx::query_scalar("SELECT work_item_id FROM agent_run WHERE id = $1")
            .bind(run)
            .fetch_one(&self.su)
            .await
            .expect("run")
    }

    async fn last_number(&self) -> i64 {
        sqlx::query_scalar(
            "SELECT COALESCE(max(last_number), 0) FROM work_item_counter WHERE workspace_id = $1",
        )
        .bind(self.ws)
        .fetch_one(&self.su)
        .await
        .expect("counter")
    }

    async fn waiting(&self) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM work_item_follow_signal WHERE workspace_id = $1")
            .bind(self.ws)
            .fetch_one(&self.su)
            .await
            .expect("waiting rows")
    }

    /// A run no route makes in this file, put in place as the superuser.
    async fn raw_run(
        &self,
        channel: Uuid,
        message: Option<Uuid>,
        parent: Option<Uuid>,
        called_via: Option<&str>,
        on_behalf_of: Option<Uuid>,
    ) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id, \
                                    parent_run_id, called_via, on_behalf_of_member_id, depth) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $5::uuid IS NULL THEN 0 ELSE 1 END) RETURNING id",
        )
        .bind(self.ws)
        .bind(self.agents[1])
        .bind(channel)
        .bind(message)
        .bind(parent)
        .bind(called_via)
        .bind(on_behalf_of)
        .fetch_one(&self.su)
        .await
        .expect("raw run")
    }

    async fn sql(&self, sql: &str, ids: &[Uuid]) {
        let mut query = sqlx::query(sql);
        for id in ids {
            query = query.bind(id);
        }
        query.execute(&self.su).await.expect(sql);
    }

    async fn card(&self, member: Uuid, scopes: &[&str]) -> String {
        let ws = self.ws;
        let card = NewDevCard {
            label: "시험 도구".to_string(),
            tool: DevTool::Cli,
            scopes: scopes.iter().map(|scope| (*scope).to_string()).collect(),
            channel_ids: None,
            expires_in_days: 30,
        };
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                Ok::<_, DbError>(
                    momo_auth::dev_token::issue_dev_card_in_tx(
                        conn,
                        ws,
                        member,
                        &card,
                        FIXED_POLICY,
                    )
                    .await?,
                )
            })
        })
        .await
        .expect("card transaction")
        .expect("card")
        .secret
    }

    /// Every `ch:` frame of the two work-item types in the outbox, oldest first.
    async fn item_frames(&self) -> Vec<Value> {
        sqlx::query_scalar(
            "SELECT payload->'data' FROM outbox WHERE workspace_id = $1 AND kind = 'broadcast' \
                AND payload->'data'->>'type' IN ('work_item.changed', 'work_item.event') ORDER BY id",
        )
        .bind(self.ws)
        .fetch_all(&self.su)
        .await
        .expect("frames")
    }
}

// ---------------------------------------------------------------------------
// K1 — what is a signal
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_start_report_alone_makes_no_work_item() {
    let _guard = test_lock().await;
    let w = world().await;
    let (_, run) = w
        .call_agent(&w.caller, w.room, None, "온보딩 문구 봐 줘")
        .await;
    w.event(run, "claimed", None).await;
    w.event(run, "stage", Some("시작: 요청 확인")).await;
    w.set_status(run, "running").await;
    w.set_status(run, "succeeded").await;
    w.tick().await;
    assert_eq!(w.items().await, vec![], "a short answer is not work");

    // The name the agent gave its start changes nothing, and neither does being picked up again.
    let (_, run) = w.call_agent(&w.caller, w.room, None, "다시 봐 줘").await;
    w.event(run, "claimed", None).await;
    w.event(run, "stage", Some("문구를 읽어요")).await;
    w.event(run, "claimed", None).await;
    w.event(run, "stage", Some("시작: 요청 확인")).await;
    w.tick().await;
    assert_eq!(w.items().await, vec![]);
    assert_eq!(w.last_number().await, 0, "and no number was spent");

    // The next step is the agent's own.
    w.event(run, "stage", Some("초안 쓰는 중")).await;
    w.tick().await;
    let item = w.only_item().await;
    assert_eq!(
        (item.title.as_str(), item.state.as_str()),
        ("다시 봐 줘", "open")
    );
    assert_eq!(item.assignee_member_id, w.caller.id);
    assert_eq!(w.item_of(run).await, Some(item.id));

    // A turn nobody picks up (the team AI's) has no start report: its first step counts.
    let (_, run) = w.call_agent(&w.caller, w.room, None, "회의록 정리").await;
    w.event(run, "stage", Some("회의록 읽는 중")).await;
    w.tick().await;
    assert_eq!(w.items().await.len(), 2);

    // A plan of one step is not a plan; two are.
    let (_, run) = w.call_agent(&w.caller, w.room, None, "일정 잡기").await;
    let plan = |steps: usize| {
        json!((0..steps)
            .map(|n| json!({"text": format!("걸음 {n}"), "status": "pending"}))
            .collect::<Vec<_>>())
    };
    for (steps, items) in [(1, 2), (2, 3)] {
        sqlx::query("SELECT agent_run_activity_record($1, $2, $3, NULL, $4)")
            .bind(w.ws)
            .bind(run)
            .bind(w.agents[0])
            .bind(plan(steps))
            .execute(&w.worker)
            .await
            .expect("plan");
        w.tick().await;
        assert_eq!(w.items().await.len(), items, "{steps} step(s)");
    }

    // A result someone can open is one too; `no_change` is not.
    for (kind, items) in [("no_change", 3), ("branch_only", 4)] {
        let (_, run) = w.call_agent(&w.caller, w.room, None, "고쳐 줘").await;
        sqlx::query("UPDATE agent_run SET output = $2 WHERE id = $1")
            .bind(run)
            .bind(json!({"artifacts": {"resultKind": kind, "toolCounts": {"edit": 2}}}))
            .execute(&w.worker)
            .await
            .expect("output");
        w.set_status(run, "succeeded").await;
        w.tick().await;
        assert_eq!(w.items().await.len(), items, "{kind}");
    }
    assert_eq!(
        w.items().await[3].state,
        "done",
        "an item made by its run's end is already over"
    );
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_card_the_server_raised_is_not_a_signal() {
    let _guard = test_lock().await;
    let w = world().await;
    for origin in ["server_in_place", "dm_agent_admission", "agent_initiated"] {
        let (_, run) = w
            .call_agent(&w.caller, w.room, None, "이 방에 글 써도 돼?")
            .await;
        w.approval(run, w.room, json!({"origin": origin})).await;
        w.set_status(run, "awaiting_approval").await;
        w.tick().await;
        assert_eq!(w.items().await, vec![], "{origin}");
    }
    let (_, run) = w.call_agent(&w.caller, w.room, None, "배포해 줘").await;
    w.approval(run, w.room, json!({"tool": "deploy"})).await;
    w.set_status(run, "awaiting_approval").await;
    w.tick().await;
    assert_eq!(w.only_item().await.title, "배포해 줘");
}

// ---------------------------------------------------------------------------
// K1 — which run may
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn only_a_persons_call_from_the_app_makes_an_item() {
    let _guard = test_lock().await;
    let w = world().await;

    // --- 예: an app mention, 「맡기기」, 「지금 보내기」 ---
    let (_, mention) = w.call_agent(&w.caller, w.room, None, "앱에서 부름").await;
    let (status, made) = call(
        &w.http,
        Method::POST,
        w.url(&format!("channels/{}/agent-runs", w.room)),
        &w.caller.jwt,
        Some(json!({
            "agent_member_id": w.agents[0], "client_run_id": Uuid::new_v4(),
            "input": {"type": "work", "title": "**맡긴** 제목", "brief": "본문"},
        })),
    )
    .await;
    assert_eq!(status, 201, "{made}");
    let work: Uuid = sqlx::query_scalar(
        "SELECT id FROM agent_run WHERE workspace_id = $1 AND input->>'type' = 'work'",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("work run");
    let schedule = |body: String| {
        json!({"body": body, "clientRequestId": Uuid::new_v4(),
               "sendAtMs": chrono::Utc::now().timestamp_millis() + 3_600_000})
    };
    let mut timed = Vec::new();
    for words in ["지금 보낸 예약", "정시에 나간 예약"] {
        let (status, made) = call(
            &w.http,
            Method::POST,
            w.url(&format!("channels/{}/scheduled-messages", w.room)),
            &w.caller.jwt,
            Some(schedule(format!("<@{}> {words}", w.agents[0]))),
        )
        .await;
        assert_eq!(status, 201, "{made}");
        timed.push(
            made["scheduledMessage"]["id"]
                .as_str()
                .expect("schedule id")
                .parse::<Uuid>()
                .unwrap(),
        );
    }
    let (status, sent) = call(
        &w.http,
        Method::POST,
        w.url(&format!("scheduled-messages/{}/send-now", timed[0])),
        &w.caller.jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "{sent}");
    w.sql(
        "UPDATE scheduled_message SET send_at = now() - interval '1 minute' WHERE id = $1",
        &[timed[1]],
    )
    .await;
    let (_keep, stop) = watch::channel(false);
    let report = scheduler::run_tick(
        &w.app,
        &w.state,
        &SchedulerSettings::default(),
        &mut scheduler::TickMemory::default(),
        &stop,
    )
    .await
    .expect("scheduler tick");
    assert_eq!(report.sent.len(), 1, "{report:?}");
    let run_of = |words: &'static str| {
        let su = w.su.clone();
        let ws = w.ws;
        async move {
            sqlx::query_as::<_, (Uuid, Option<String>)>(
                "SELECT r.id, r.called_via FROM agent_run r JOIN message m ON m.id = r.trigger_message_id \
                  WHERE r.workspace_id = $1 AND m.body LIKE '%' || $2",
            )
            .bind(ws)
            .bind(words)
            .fetch_one(&su)
            .await
            .expect(words)
        }
    };
    let (sent_now, now_stamp) = run_of("지금 보낸 예약").await;
    let (ticked, tick_stamp) = run_of("정시에 나간 예약").await;
    assert_eq!(now_stamp.as_deref(), Some("app"));
    assert_eq!(tick_stamp, None, "the clock is not a person");

    // --- 아니요: a developer connection, a run with no stamp, a plain thread reply, a DM, an archived
    //     channel, a child ---
    let token = w
        .card(
            w.caller.id,
            &[
                "dev:identity",
                "dev:channels:read",
                "dev:messages:read",
                "dev:inbox:read",
                "dev:messages:write",
            ],
        )
        .await;
    let by_dev = w
        .send(
            &token,
            w.room,
            None,
            &format!("<@{}> 연결로 쓴 글", w.agents[0]),
        )
        .await;
    let by_dev = w.runs_of(by_dev).await[0];
    let plain = w.send(&w.caller.jwt, w.room, None, "글 하나").await;
    let me = Some(w.caller.id);
    let unstamped = w.raw_run(w.room, Some(plain), None, None, me).await;
    let reply_wake = w
        .raw_run(w.room, Some(plain), None, Some("app"), None)
        .await;
    let dm = seed_channel(&w.su, w.ws, "dm", w.caller.id, &[w.caller.id, w.other.id]).await;
    let shelved = seed_channel(&w.su, w.ws, "public", w.caller.id, &[w.caller.id]).await;
    let mut elsewhere = Vec::new();
    for channel in [dm, shelved] {
        let message = w.send(&w.caller.jwt, channel, None, "여기서 부름").await;
        elsewhere.push(
            w.raw_run(channel, Some(message), None, Some("app"), me)
                .await,
        );
    }
    w.sql(
        "UPDATE channel SET archived_at = now() WHERE id = $1",
        &[shelved],
    )
    .await;
    let child = w.raw_run(w.room, None, Some(unstamped), None, None).await;

    let no = [
        by_dev,
        ticked,
        unstamped,
        reply_wake,
        elsewhere[0],
        elsewhere[1],
        child,
    ];
    for run in no {
        w.signal(run).await;
    }
    w.tick().await;
    assert_eq!(w.items().await, vec![], "none of the 「아니요」 rows");
    for run in no {
        assert_eq!(w.item_of(run).await, None);
    }

    // The three 「예」 rows. 「맡기기」 needs no signal: starting is enough.
    w.signal(mention).await;
    w.signal(sent_now).await;
    w.set_status(work, "running").await;
    w.tick().await;
    let items = w.items().await;
    let mut titles: Vec<&str> = items.iter().map(|item| item.title.as_str()).collect();
    titles.sort_unstable();
    assert_eq!(titles, ["맡긴 제목", "앱에서 부름", "지금 보낸 예약"]);
    let from_request = items.iter().find(|item| item.title == "맡긴 제목").unwrap();
    assert_eq!(from_request.title_source.as_deref(), Some("request"));
    let (requested_by, on_behalf_of): (Option<Uuid>, Option<Uuid>) = sqlx::query_as(
        "SELECT requested_by_member_id, on_behalf_of_member_id FROM agent_run WHERE id = $1",
    )
    .bind(work)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        (requested_by, on_behalf_of),
        (me, None),
        "K4: who asked, not a right"
    );

    // The stamp cannot be given, taken or changed afterwards, by any role.
    for (run, value) in [(unstamped, "'app'"), (mention, "NULL")] {
        for pool in [&w.worker, &w.su] {
            let refused = sqlx::query(&format!(
                "UPDATE agent_run SET called_via = {value} WHERE id = $1"
            ))
            .bind(run)
            .execute(pool)
            .await
            .expect_err("the stamp is written once");
            assert!(refused.to_string().contains("never changes"), "{refused}");
        }
    }
    // And nobody is told.
    let (status, detail) = call(
        &w.http,
        Method::GET,
        w.url(&format!("agent-runs/{mention}")),
        &w.caller.jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "{detail}");
    let told: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM outbox WHERE workspace_id = $1 AND payload::text ~ 'called_?via|calledVia') \
              + (SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND detail::text ~ 'called_?via|calledVia')",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(told, 0);
    assert!(!detail.to_string().contains("called"), "{detail}");
}

/// Without the stamp's bind an app mention makes nothing, so what keeps the 「아니요」 rows out is that
/// nobody else gives it. Every `called_from_app` in the sources that is not `false` is one of these.
#[test]
fn the_stamp_is_given_in_three_places_only() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut given = Vec::new();
    let mut dirs = vec![root.clone()];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(dir).expect("src") {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                dirs.push(path);
                continue;
            }
            if path.extension().is_none_or(|ext| ext != "rs") {
                continue;
            }
            for line in std::fs::read_to_string(&path).expect("read").lines() {
                let line = line.trim();
                if line.starts_with("//") || line.contains("pub called_from_app: bool") {
                    continue;
                }
                let gives = line.contains("full_person_session.is_some()")
                    && (line.contains("called_from_app") || line.contains("called_via"));
                let other = line.contains("called_from_app: true")
                    || line.contains("called_from_app = true");
                if gives || other {
                    given.push(path.strip_prefix(&root).unwrap().display().to_string());
                }
            }
        }
    }
    given.sort();
    assert_eq!(
        given,
        [
            "routes/agent_runs.rs",
            "routes/messages.rs",
            "routes/scheduled_messages.rs"
        ]
    );
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_connections_message_neither_creates_attaches_nor_moves() {
    let _guard = test_lock().await;
    let w = world().await;
    let (root, run) = w.call_agent(&w.caller, w.room, None, "문서 정리").await;
    w.signal(run).await;
    w.set_status(run, "succeeded").await;
    w.tick().await;
    let done = w.only_item().await;
    assert_eq!(
        (done.state.as_str(), done.closed_via.as_deref()),
        ("done", Some("run"))
    );

    let token = w
        .card(
            w.caller.id,
            &[
                "dev:identity",
                "dev:channels:read",
                "dev:messages:read",
                "dev:inbox:read",
                "dev:messages:write",
            ],
        )
        .await;
    let words = format!("<@{}> 마저 해 줘", w.agents[0]);
    let by_dev = w.send(&token, w.room, Some(root), &words).await;
    let by_dev = w.runs_of(by_dev).await[0];
    // The timed tick's message has no stamp either; it is the same run shape.
    let timed_message = w
        .send(&w.caller.jwt, w.room, Some(root), "정시에 나간 글")
        .await;
    let timed = w
        .raw_run(w.room, Some(timed_message), None, None, Some(w.caller.id))
        .await;
    for run in [by_dev, timed] {
        w.signal(run).await;
    }
    w.tick().await;
    for run in [by_dev, timed] {
        assert_eq!(w.item_of(run).await, None, "joins nothing");
    }
    assert_eq!(w.only_item().await, done, "makes nothing, opens nothing");

    // The same words from the app join it, and a real step opens it again.
    let from_app = w.send(&w.caller.jwt, w.room, Some(root), &words).await;
    let from_app = w.runs_of(from_app).await[0];
    w.tick().await;
    assert_eq!(w.item_of(from_app).await, Some(done.id));
    assert_eq!(
        w.only_item().await.state,
        "done",
        "a call alone opens nothing"
    );
    w.signal(from_app).await;
    w.tick().await;
    let item = w.only_item().await;
    assert_eq!((item.state.as_str(), item.closed_via), ("open", None));
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_reassigned_item_follows_its_assignee_not_its_first_caller() {
    let _guard = test_lock().await;
    let w = world().await;
    let (root, first) = w.call_agent(&w.caller, w.room, None, "견적 비교").await;
    w.signal(first).await;
    w.tick().await;
    let item = w.only_item().await;
    let (status, body) = call(
        &w.http,
        Method::PUT,
        w.url(&format!("work-items/{}/assignee", item.number)),
        &w.caller.jwt,
        Some(json!({"memberId": w.other.id})),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    // Handed over mid-run: its end counts for nobody, and "nobody" is not "all done".
    w.set_status(first, "succeeded").await;
    w.tick().await;
    assert_eq!(w.only_item().await.state, "open");

    // The new assignee's call joins it and moves it.
    let (_, theirs) = w.call_agent(&w.other, w.room, Some(root), "이어서").await;
    w.set_status(theirs, "succeeded").await;
    w.tick().await;
    assert_eq!(w.item_of(theirs).await, Some(item.id));
    let after = w.only_item().await;
    assert_eq!(
        (after.state.as_str(), after.closed_via.as_deref()),
        ("done", Some("run"))
    );
    assert_eq!(after.closed_by_member_id, None);

    // The first caller's joins it and moves nothing, signal or not.
    let (_, mine) = w.call_agent(&w.caller, w.room, Some(root), "나도").await;
    w.signal(mine).await;
    w.tick().await;
    assert_eq!(w.item_of(mine).await, Some(item.id));
    assert_eq!(w.only_item().await.state, "done");

    // The new assignee also has an item of their own in the thread: only the newer one is joined.
    w.sql(
        "INSERT INTO work_item (workspace_id, number, home_channel_id, title, assignee_member_id, \
             requested_by_member_id, on_behalf_of_member_id, created_by_member_id, created_via, \
             open_status, source_root_message_id, title_source) \
         VALUES ($1, 0, $2, '제 업무', $3, $3, $3, $3, 'run', 'in_progress', $4, 'blank')",
        &[w.ws, w.room, w.other.id, root],
    )
    .await;
    let own = w.items().await[1].clone();
    let (_, again) = w
        .call_agent(&w.other, w.room, Some(root), "둘 중 하나")
        .await;
    w.tick().await;
    assert_eq!(w.item_of(again).await, Some(own.id));
    assert_eq!(w.items().await[0].state, "done");
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn concurrent_signals_make_one_item_and_one_number() {
    let _guard = test_lock().await;
    let w = world().await;
    for round in 0..6 {
        let message = w
            .send(
                &w.caller.jwt,
                w.room,
                None,
                &format!(
                    "<@{}> <@{}> <@{}> 같이 봐 줘 {round}",
                    w.agents[0], w.agents[1], w.agents[2]
                ),
            )
            .await;
        let runs = w.runs_of(message).await;
        assert_eq!(runs.len(), 3);
        tokio::join!(w.signal(runs[0]), w.signal(runs[1]), w.signal(runs[2]));
        let ticks = (0..8).map(|_| {
            let pool = w.app.clone();
            tokio::spawn(async move { follow_once(&pool).await.expect("a look") })
        });
        for tick in futures::future::join_all(ticks).await {
            assert_eq!(tick.expect("task").failed, 0);
        }
        // Rows put off because somebody else held the key come back in a moment.
        w.sql(
            "UPDATE work_item_follow_signal SET next_attempt_at = now()",
            &[],
        )
        .await;
        w.tick().await;
        let items = w.items().await;
        assert_eq!(items.len(), round + 1, "{items:?}");
        assert_eq!(
            w.last_number().await,
            round as i64 + 1,
            "no number is skipped"
        );
        for run in runs {
            assert_eq!(w.item_of(run).await, Some(items[round].id));
        }
    }
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn many_reports_and_many_agents_in_one_thread_make_one_work_item() {
    let _guard = test_lock().await;
    let w = world().await;
    let root = w
        .send(
            &w.caller.jwt,
            w.room,
            None,
            &format!(
                "<@{}> <@{}> <@{}> 셋이 나눠서",
                w.agents[0], w.agents[1], w.agents[2]
            ),
        )
        .await;
    let runs = w.runs_of(root).await;
    // Only one of them says anything; the other two belong to the same sentence.
    w.signal(runs[0]).await;
    w.tick().await;
    let item = w.only_item().await;
    for run in &runs {
        assert_eq!(w.item_of(*run).await, Some(item.id));
    }
    // It is not over while one of the three still works.
    w.set_status(runs[0], "succeeded").await;
    w.set_status(runs[1], "succeeded").await;
    w.tick().await;
    assert_eq!(w.only_item().await.state, "open");
    for n in 0..20 {
        w.event(runs[2], "stage", Some(&format!("걸음 {n}"))).await;
    }
    let (_, again) = w.call_agent(&w.caller, w.room, Some(root), "하나 더").await;
    w.signal(again).await;
    w.tick().await;
    assert_eq!(w.only_item().await.id, item.id);
    assert_eq!(w.last_number().await, 1);
    for run in [runs[2], again] {
        w.set_status(run, "succeeded").await;
    }
    w.tick().await;
    assert_eq!(w.only_item().await.state, "done");

    // Somebody else's call in the thread is somebody else's item.
    let (_, theirs) = w.call_agent(&w.other, w.room, Some(root), "제 것도").await;
    w.signal(theirs).await;
    w.tick().await;
    let items = w.items().await;
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].state, "done", "and mine does not move");
    assert_eq!(items[1].assignee_member_id, w.other.id);

    // What a person closed is finished: the next call is a new item.
    w.sql(
        "UPDATE work_item SET state = 'open', closed_at = NULL, closed_via = NULL, open_status = 'in_progress' \
          WHERE id = $1",
        &[item.id],
    )
    .await;
    let (status, body) = call(
        &w.http,
        Method::POST,
        w.url(&format!("work-items/{}/close", item.number)),
        &w.caller.jwt,
        Some(json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (_, fresh) = w.call_agent(&w.caller, w.room, Some(root), "새로").await;
    w.signal(fresh).await;
    w.tick().await;
    let items = w.items().await;
    assert_eq!(items.len(), 3);
    assert_eq!(w.item_of(fresh).await, Some(items[2].id));
    assert_eq!(items[0].closed_by_member_id, Some(w.caller.id));
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn the_daily_cap_stops_items_but_not_runs_and_burns_no_number() {
    let _guard = test_lock().await;
    let w = world().await;
    let fill = |member: Uuid, count: i64| {
        let (su, ws, room) = (w.su.clone(), w.ws, w.room);
        async move {
            sqlx::query(
                "INSERT INTO work_item (workspace_id, number, home_channel_id, title, assignee_member_id, \
                     requested_by_member_id, on_behalf_of_member_id, created_by_member_id, created_via) \
                 SELECT $1, 0, $2, '지난 업무', $3, $3, $3, $3, 'run' FROM generate_series(1, $4)",
            )
            .bind(ws)
            .bind(room)
            .bind(member)
            .bind(count)
            .execute(&su)
            .await
            .expect("fill");
        }
    };
    fill(w.caller.id, DAILY_ITEMS_PER_PERSON).await;
    let before = w.last_number().await;
    let (_, mine) = w.call_agent(&w.caller, w.room, None, "서른한 번째").await;
    let (_, theirs) = w.call_agent(&w.other, w.room, None, "다른 사람").await;
    w.signal(mine).await;
    w.signal(theirs).await;
    w.tick().await;
    assert_eq!(w.item_of(mine).await, None);
    assert!(
        w.item_of(theirs).await.is_some(),
        "the person cap is one person's"
    );
    assert_eq!(
        w.last_number().await,
        before + 1,
        "a refusal spends no number"
    );
    w.set_status(mine, "succeeded").await;
    w.tick().await;
    let status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(mine)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(status, "succeeded", "the run is not touched");

    // The channel cap, reached by other people. Yesterday's do not count.
    fill(
        w.owner.id,
        DAILY_ITEMS_PER_CHANNEL - DAILY_ITEMS_PER_PERSON - 1,
    )
    .await;
    let (_, over) = w.call_agent(&w.other, w.room, None, "백한 번째").await;
    w.signal(over).await;
    w.tick().await;
    assert_eq!(w.item_of(over).await, None);
    // `created_at` never changes, for the superuser either; the age is made with the guard off.
    w.sql(
        "ALTER TABLE work_item DISABLE TRIGGER work_item_people_guard",
        &[],
    )
    .await;
    w.sql(
        "UPDATE work_item SET created_at = now() - interval '25 hours' WHERE workspace_id = $1",
        &[w.ws],
    )
    .await;
    w.sql(
        "ALTER TABLE work_item ENABLE TRIGGER work_item_people_guard",
        &[],
    )
    .await;
    w.event(over, "stage", Some("하루가 지난 뒤")).await;
    w.tick().await;
    assert!(w.item_of(over).await.is_some());
}

// ---------------------------------------------------------------------------
// K7 — the list, the locks, the roles
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn every_writer_of_a_run_is_followed_without_new_grants() {
    let _guard = test_lock().await;
    let w = world().await;
    // The worker parks the run on a card and names a step; the api is not involved.
    let (_, run) = w
        .call_agent(&w.caller, w.room, None, "승인 기다리는 일")
        .await;
    let card = w.approval(run, w.room, json!({"tool": "deploy"})).await;
    w.set_status(run, "awaiting_approval").await;
    w.tick().await;
    assert_eq!(w.only_item().await.state, "open");

    // The notifier's own expiry statements, on its own connection, in one transaction. If the trigger
    // could not write its row this would be a 42501 and the card would stay pending.
    let mut tx = w.notifier.begin().await.expect("begin as the notifier");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    momo_agent::mark_approval_expired_in_tx(&mut tx, card, chrono::Utc::now(), "expired")
        .await
        .expect("the notifier expires the card");
    assert!(momo_agent::end_parked_run_in_tx(
        &mut tx,
        run,
        momo_agent::RunStatus::TimedOut,
        &json!({"code": "approval_expired"})
    )
    .await
    .expect("the notifier ends the run"));
    tx.commit().await.expect("and commits");
    let report = w.tick().await;
    assert!(report.runs >= 1, "{report:?}");
    assert_eq!(
        w.only_item().await.state,
        "open",
        "timed out is a problem, not an end"
    );

    // The worker ends a turn.
    let (_, run) = w.call_agent(&w.caller, w.room, None, "끝나는 일").await;
    w.signal(run).await;
    w.set_status(run, "succeeded").await;
    w.tick().await;
    assert_eq!(w.items().await[1].state, "done");

    // The person stops one through the api.
    let (_, run) = w.call_agent(&w.caller, w.room, None, "멈추는 일").await;
    w.signal(run).await;
    let (status, body) = call(
        &w.http,
        Method::POST,
        w.url(&format!("agent-runs/{run}/cancel")),
        &w.caller.jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    w.tick().await;
    assert_eq!(w.items().await[2].state, "cancelled");

    let held: Vec<String> = sqlx::query_scalar(
        "SELECT r || ' ' || p || ' ' || t \
           FROM unnest(ARRAY['momo_relay', 'momo_worker', 'momo_notifier']) r, \
                unnest(ARRAY['work_item', 'work_item_counter', 'work_item_event', 'work_item_follow_signal']) t, \
                unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p \
          WHERE has_table_privilege(r, t, p) ORDER BY 1",
    )
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert_eq!(
        held,
        [
            "momo_notifier INSERT work_item_follow_signal",
            "momo_relay INSERT work_item_follow_signal",
            "momo_worker INSERT work_item_follow_signal"
        ]
    );
    // The list is closed to another workspace, and the tenant-choosing read hands out ids only.
    let mut tx = w.app.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(Uuid::new_v4().to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    w.event(run, "stage", Some("남는 줄")).await;
    let seen: i64 = sqlx::query_scalar("SELECT count(*) FROM work_item_follow_signal")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(seen, 0);
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_lost_wake_is_caught_by_the_sweep() {
    let _guard = test_lock().await;
    let w = world().await;
    let (_, run) = w
        .call_agent(&w.caller, w.room, None, "서버가 쉬는 동안")
        .await;
    w.signal(run).await;
    assert!(w.waiting().await > 0, "the rows outlive the process");
    // Nobody is told anything; a fresh start finds them.
    let (stop, stopped) = watch::channel(false);
    let task = start(
        w.app.clone(),
        true,
        Arc::clone(&w.state.status_reaction_touched),
        stopped,
    )
    .await
    .expect("the tick starts as momo_app");
    for _ in 0..100 {
        if w.waiting().await == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    stop.send(true).unwrap();
    task.await.expect("the tick stops");
    assert_eq!(w.item_of(run).await, Some(w.only_item().await.id));
    assert_eq!(w.waiting().await, 0);

    // A role that skips row security is refused: every write must be held by the tenant policies.
    let (_keep, stopped) = watch::channel(false);
    assert!(start(
        w.su.clone(),
        true,
        Arc::clone(&w.state.status_reaction_touched),
        stopped
    )
    .await
    .is_none());
}

/// Holds an advisory lock a test trigger waits for, so a follow can be stopped at a chosen point: the
/// INSERT into `table` for which `when` holds.
async fn gate(w: &World, table: &str, when: &str) -> sqlx::Transaction<'static, sqlx::Postgres> {
    sqlx::raw_sql(&format!(
        "CREATE OR REPLACE FUNCTION test_gate() RETURNS trigger LANGUAGE plpgsql AS \
           $$ BEGIN PERFORM pg_advisory_xact_lock(807100); RETURN NEW; END $$; \
         DROP TRIGGER IF EXISTS test_gate ON {table}; \
         CREATE TRIGGER test_gate BEFORE INSERT ON {table} FOR EACH ROW WHEN ({when}) \
           EXECUTE FUNCTION test_gate();"
    ))
    .execute(&w.su)
    .await
    .expect("gate");
    let mut tx = w.su.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(807100)")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

/// Wait until some backend waits for the gate (or any lock when `kind` is not `advisory`).
async fn until_waiting(w: &World, kind: &str) {
    for _ in 0..200 {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
                             WHERE datname = current_database() AND wait_event_type = 'Lock' \
                               AND ($1 = '' OR wait_event = $1))",
        )
        .bind(kind)
        .fetch_one(&w.su)
        .await
        .unwrap();
        if waiting {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("nobody waits for {kind:?}");
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_signal_committed_during_a_follow_is_not_lost() {
    let _guard = test_lock().await;
    let w = world().await;

    // (1) The run's end is being written on its item: the follow has read its facts and is stopped at the
    // frame it sends last. Meanwhile the run goes on after all, and that is committed.
    let (_, run) = w.call_agent(&w.caller, w.room, None, "엇갈리는 끝").await;
    w.signal(run).await;
    w.tick().await;
    w.set_status(run, "succeeded").await;
    let held = gate(
        &w,
        "outbox",
        "NEW.payload->'data'->>'type' = 'work_item.changed'",
    )
    .await;
    let pool = w.app.clone();
    let follow = tokio::spawn(async move { follow_once(&pool).await.expect("a look") });
    until_waiting(&w, "advisory").await;
    w.set_status(run, "running").await;
    held.commit().await.unwrap();
    let report = follow.await.expect("follow");
    assert_eq!((report.moved, report.deferred), (1, 0), "{report:?}");
    w.sql("DROP TRIGGER test_gate ON outbox", &[]).await;
    assert_eq!(
        w.only_item().await.state,
        "done",
        "what the follow had read"
    );
    assert_eq!(w.waiting().await, 1, "only the claimed rows are gone");
    w.tick().await;
    assert_eq!(
        w.only_item().await.state,
        "open",
        "and the later fact arrives"
    );
    assert_eq!(w.waiting().await, 0);

    // (2) Two follows of one item: the second waits for the item, and reads after it has it.
    let (root, first) = w.call_agent(&w.caller, w.room, None, "둘이 따라감").await;
    w.signal(first).await;
    w.tick().await;
    let (_, second) = w.call_agent(&w.caller, w.room, Some(root), "하나 더").await;
    w.tick().await;
    let item = w.items().await[1].clone();
    w.set_status(first, "succeeded").await;
    let mut holder = w.su.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM work_item WHERE id = $1 FOR UPDATE")
        .bind(item.id)
        .execute(&mut *holder)
        .await
        .unwrap();
    let pool = w.app.clone();
    let follow = tokio::spawn(async move { follow_once(&pool).await.expect("a look") });
    until_waiting(&w, "").await;
    // By now the follow has claimed `first`'s row. The other run ends before it gets the item.
    w.set_status(second, "succeeded").await;
    holder.commit().await.unwrap();
    follow.await.expect("follow");
    assert_eq!(
        w.items().await[1].state,
        "done",
        "the facts are read after the lock, so the later end is in them"
    );
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_poison_row_blocks_nobody() {
    let _guard = test_lock().await;
    let w = world().await;
    let (_, poison) = w
        .call_agent(&w.caller, w.room, None, "늘 실패하는 일")
        .await;
    w.signal(poison).await;
    sqlx::raw_sql(
        "CREATE OR REPLACE FUNCTION test_poison() RETURNS trigger LANGUAGE plpgsql AS \
           $$ BEGIN IF NEW.title = '늘 실패하는 일' THEN RAISE EXCEPTION 'poison'; END IF; RETURN NEW; END $$; \
         CREATE TRIGGER test_poison BEFORE INSERT ON work_item FOR EACH ROW EXECUTE FUNCTION test_poison();",
    )
    .execute(&w.su)
    .await
    .unwrap();
    // Forty more in the same workspace, after it, and one in another workspace's place in the line.
    for n in 0..MAX_ATTEMPTS {
        let (_, fine) = w
            .call_agent(&w.caller, w.room, None, &format!("되는 일 {n}"))
            .await;
        w.signal(fine).await;
        let report = follow_once(&w.app).await.expect("a look");
        assert_eq!(report.failed, 1, "try {n}: {report:?}");
        assert!(w.item_of(fine).await.is_some(), "try {n}: the others go on");
        let (attempts, later): (i32, bool) = sqlx::query_as(
            "SELECT min(attempts), bool_and(next_attempt_at > now() + interval '3 seconds') \
               FROM work_item_follow_signal WHERE run_id = $1",
        )
        .bind(poison)
        .fetch_one(&w.su)
        .await
        .unwrap();
        assert_eq!((attempts, later), (n + 1, true));
        // Not due yet, so the next look leaves it alone.
        assert_eq!(follow_once(&w.app).await.unwrap().runs, 0);
        w.sql(
            "UPDATE work_item_follow_signal SET next_attempt_at = now()",
            &[],
        )
        .await;
    }
    let report = follow_once(&w.app).await.unwrap();
    assert_eq!(
        (report.runs, report.failed),
        (0, 0),
        "after five tries it is left alone"
    );
    let stopped: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_follow_signal WHERE run_id = $1 AND attempts >= 5",
    )
    .bind(poison)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(stopped > 0, "and still there for the doctor to count");

    // A new fact of the same run is worked again, and takes the old rows with it.
    w.sql("DROP TRIGGER test_poison ON work_item", &[]).await;
    w.event(poison, "stage", Some("이제 되는 걸음")).await;
    w.tick().await;
    assert!(w.item_of(poison).await.is_some());
    assert_eq!(w.waiting().await, 0);

    // One workspace's backlog does not fill the list: 25 of its runs, and the other workspace's one.
    let quiet = Uuid::new_v4();
    w.sql(
        "INSERT INTO workspace (id, slug, name) VALUES ($1, 'q-' || $1::text, 'q')",
        &[quiet],
    )
    .await;
    w.sql(
        "INSERT INTO work_item_follow_signal (workspace_id, run_id, reason) \
         SELECT $1, gen_random_uuid(), 'run_changed' FROM generate_series(1, 60)",
        &[w.ws],
    )
    .await;
    w.sql(
        "INSERT INTO work_item_follow_signal (workspace_id, run_id, reason) VALUES ($1, gen_random_uuid(), 'run_changed')",
        &[quiet],
    )
    .await;
    let due: Vec<(Uuid, Uuid)> =
        sqlx::query_as("SELECT * FROM momo_work_follow_private.due_work_item_runs(200)")
            .fetch_all(&w.app)
            .await
            .expect("due");
    assert_eq!(due.iter().filter(|(ws, _)| *ws == w.ws).count(), 25);
    assert!(
        due.iter().take(2).any(|(ws, _)| *ws == quiet),
        "interleaved"
    );
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_failed_follow_never_fails_the_report() {
    let _guard = test_lock().await;
    let w = world().await;
    let (_, run) = w
        .call_agent(&w.caller, w.room, None, "업무가 안 되는 날")
        .await;
    // Nothing on the item side works at all.
    w.sql("REVOKE INSERT ON work_item FROM momo_app", &[]).await;
    w.signal(run).await;
    let report = follow_once(&w.app).await.expect("the look itself goes on");
    w.sql("GRANT INSERT ON work_item TO momo_app", &[]).await;
    assert_eq!((report.failed, report.created), (1, 0), "{report:?}");
    let stages: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run_event WHERE run_id = $1 AND kind = 'stage'",
    )
    .bind(run)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(stages, 2, "the agent's reports are kept");
    assert!(w.waiting().await > 0, "and so is the row");
    w.sql(
        "UPDATE work_item_follow_signal SET next_attempt_at = now()",
        &[],
    )
    .await;
    w.tick().await;
    assert!(w.item_of(run).await.is_some());
    assert_eq!(w.last_number().await, 1);
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn leaving_the_channel_serializes_with_creation() {
    let _guard = test_lock().await;
    let w = world().await;

    // A change of workspace role that is not committed yet: a guest gets no item either (review r1 L5).
    let (_, run) = w
        .call_agent(&w.caller, w.room, None, "게스트가 되면서 맡긴 일")
        .await;
    w.signal(run).await;
    let mut demotion = w.su.begin().await.unwrap();
    sqlx::query("UPDATE workspace_membership SET role = 'guest' WHERE member_id = $1")
        .bind(w.caller.id)
        .execute(&mut *demotion)
        .await
        .unwrap();
    let pool = w.app.clone();
    let follow = tokio::spawn(async move { follow_once(&pool).await.expect("a look") });
    until_waiting(&w, "").await;
    demotion.commit().await.unwrap();
    follow.await.unwrap();
    assert_eq!(w.items().await, vec![], "the new guest gets no item");
    w.sql(
        "UPDATE workspace_membership SET role = 'member' WHERE member_id = $1",
        &[w.caller.id],
    )
    .await;

    for leaves in [true, false] {
        let (_, run) = w
            .call_agent(&w.caller, w.room, None, "나가면서 맡긴 일")
            .await;
        w.signal(run).await;
        let mut leave = w.su.begin().await.unwrap();
        // A leave (or, the second time, a change of role) that is not committed yet.
        sqlx::query(if leaves {
            "UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2"
        } else {
            "UPDATE membership SET role = 'admin' WHERE channel_id = $1 AND member_id = $2"
        })
        .bind(w.room)
        .bind(w.caller.id)
        .execute(&mut *leave)
        .await
        .unwrap();
        let pool = w.app.clone();
        let follow = tokio::spawn(async move { follow_once(&pool).await.expect("a look") });
        until_waiting(&w, "").await;
        leave.commit().await.unwrap();
        follow.await.unwrap();
        assert_eq!(
            w.items().await.len(),
            usize::from(!leaves),
            "the one who left gets no item"
        );
        w.sql(
            "UPDATE membership SET left_at = NULL WHERE channel_id = $1 AND member_id = $2",
            &[w.room, w.caller.id],
        )
        .await;
    }
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_caller_who_left_or_became_a_guest_gets_no_item() {
    let _guard = test_lock().await;
    let w = world().await;
    let cases = [
        (
            "UPDATE membership SET left_at = now() WHERE workspace_id = $1 AND member_id = $2",
            "UPDATE membership SET left_at = NULL WHERE workspace_id = $1 AND member_id = $2",
        ),
        (
            "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
            "UPDATE workspace_membership SET role = 'member' WHERE workspace_id = $1 AND member_id = $2",
        ),
        (
            "UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2",
            "UPDATE member SET status = 'active' WHERE workspace_id = $1 AND id = $2",
        ),
    ];
    for (n, (lose, regain)) in cases.into_iter().enumerate() {
        let (_, run) = w.call_agent(&w.caller, w.room, None, "부르고 나감").await;
        w.sql(lose, &[w.ws, w.caller.id]).await;
        w.signal(run).await;
        w.tick().await;
        assert_eq!(w.item_of(run).await, None, "{lose}");
        assert_eq!(
            w.last_number().await,
            n as i64,
            "{lose}: no number is spent"
        );
        w.sql(regain, &[w.ws, w.caller.id]).await;
        w.event(run, "stage", Some("돌아온 뒤")).await;
        w.tick().await;
        assert!(w.item_of(run).await.is_some(), "the pair: {regain}");
    }
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_root_with_children_is_attached_whole_or_not_at_all() {
    let _guard = test_lock().await;
    let w = world().await;
    let (_, root) = w
        .call_agent(&w.caller, w.room, None, "나눠서 하는 일")
        .await;
    let child = w.raw_run(w.room, None, Some(root), None, None).await;
    let grandchild = w.raw_run(w.room, None, Some(child), None, None).await;
    w.signal(root).await;
    w.tick().await;
    let item = w.only_item().await;
    for run in [root, child, grandchild] {
        assert_eq!(w.item_of(run).await, Some(item.id));
    }

    // The database: a chain moves whole, in one statement, once.
    let (_, alone) = w
        .call_agent(&w.caller, w.room, None, "아직 업무 아님")
        .await;
    let kid = w.raw_run(w.room, None, Some(alone), None, None).await;
    let attempt = |sql: &'static str, ids: Vec<Uuid>| {
        let su = w.su.clone();
        async move {
            let mut query = sqlx::query(sql);
            for id in ids {
                query = query.bind(id);
            }
            query.execute(&su).await.map_err(|error| error.to_string())
        }
    };
    let one = "UPDATE agent_run SET work_item_id = $1 WHERE id = $2";
    for part in [alone, kid] {
        let refused = attempt(one, vec![item.id, part]).await.expect_err("a part");
        assert!(refused.contains("work item"), "{refused}");
    }
    let second: Uuid = sqlx::query_scalar(
        "INSERT INTO work_item (workspace_id, number, home_channel_id, title, assignee_member_id, \
             requested_by_member_id, on_behalf_of_member_id, created_by_member_id) \
         VALUES ($1, 0, $2, '다른 업무', $3, $3, $3, $3) RETURNING id",
    )
    .bind(w.ws)
    .bind(w.room)
    .bind(w.caller.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    for target in ["$1", "NULL"] {
        let refused = sqlx::query(&format!(
            "UPDATE agent_run SET work_item_id = {target} WHERE id IN ($2, $3, $4) AND $1::uuid IS NOT NULL"
        ))
        .bind(second)
        .bind(root)
        .bind(child)
        .bind(grandchild)
        .execute(&w.su)
        .await
        .expect_err("an attached chain stays")
        .to_string();
        assert!(refused.contains("cannot change its work item"), "{refused}");
    }
    attempt(
        "UPDATE agent_run SET work_item_id = $1 WHERE id IN ($2, $3)",
        vec![second, alone, kid],
    )
    .await
    .expect("the whole chain in one statement");

    // Somebody else attached the run first (「업무로 올리기」): the follower makes no second item.
    w.signal(alone).await;
    let before = w.items().await.len();
    w.tick().await;
    assert_eq!(w.items().await.len(), before);
    assert_eq!(w.item_of(alone).await, Some(second));

    // A child born while its root is being attached waits, and carries the item.
    let (_, busy) = w
        .call_agent(&w.caller, w.room, None, "붙는 중에 생긴 자식")
        .await;
    w.signal(busy).await;
    let held = gate(&w, "work_item_event", "true").await;
    let pool = w.app.clone();
    let follow = tokio::spawn(async move { follow_once(&pool).await.expect("a look") });
    until_waiting(&w, "advisory").await;
    let (worker, ws, agent, room) = (w.worker.clone(), w.ws, w.agents[1], w.room);
    let born = tokio::spawn(async move {
        sqlx::query_scalar::<_, Uuid>(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, parent_run_id, depth) \
             VALUES ($1, $2, $3, $4, 1) RETURNING id",
        )
        .bind(ws)
        .bind(agent)
        .bind(room)
        .bind(busy)
        .fetch_one(&worker)
        .await
        .expect("the child is born")
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!born.is_finished(), "it waits for its parent's item");
    held.commit().await.unwrap();
    follow.await.unwrap();
    let born = born.await.unwrap();
    w.sql("DROP TRIGGER test_gate ON work_item_event", &[])
        .await;
    assert!(w.item_of(busy).await.is_some());
    assert_eq!(w.item_of(born).await, w.item_of(busy).await);
}

/// K7: a worker holds a run while it adds a child whose foreign key wants the item; the follower holds
/// the item while it wants the run. With `FOR UPDATE` on the item one of them would be killed.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_worker_adding_a_child_while_the_item_is_held_does_not_deadlock() {
    let _guard = test_lock().await;
    let w = world().await;
    let (root, first) = w.call_agent(&w.caller, w.room, None, "먼저 부른 일").await;
    w.signal(first).await;
    w.tick().await;
    let item = w.only_item().await;
    // A second call in the thread; the worker already holds its run.
    let (_, second) = w.call_agent(&w.caller, w.room, Some(root), "이어서").await;
    let mut worker = w.worker.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM agent_run WHERE id = $1 FOR UPDATE")
        .bind(second)
        .execute(&mut *worker)
        .await
        .unwrap();
    let pool = w.app.clone();
    let follow = tokio::spawn(async move { follow_once(&pool).await.expect("a look") });
    until_waiting(&w, "").await; // the follower has the item and waits for the run
    let child: Uuid = tokio::time::timeout(
        Duration::from_secs(2),
        sqlx::query_scalar(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, parent_run_id, work_item_id, depth) \
             VALUES ($1, $2, $3, $4, $5, 1) RETURNING id",
        )
        .bind(w.ws)
        .bind(w.agents[1])
        .bind(w.room)
        .bind(first)
        .bind(item.id)
        .fetch_one(&mut *worker),
    )
    .await
    .expect("the child's foreign key does not wait for the follower")
    .expect("child");
    worker.commit().await.unwrap();
    let report = follow.await.unwrap();
    assert_eq!((report.failed, report.deferred), (0, 0), "{report:?}");
    assert_eq!(w.item_of(second).await, Some(item.id));
    assert_eq!(w.item_of(child).await, Some(item.id));
}

/// Review r1 L3: the same pair, with the item held by a person's progress line that names the run.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_progress_line_about_a_run_does_not_deadlock_with_its_worker() {
    let _guard = test_lock().await;
    let w = world().await;
    let (_, run) = w.call_agent(&w.caller, w.room, None, "진행 기록").await;
    w.signal(run).await;
    w.tick().await;
    let item = w.only_item().await;
    let mut worker = w.worker.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM agent_run WHERE id = $1 FOR UPDATE")
        .bind(run)
        .execute(&mut *worker)
        .await
        .unwrap();
    let (http, url, jwt) = (
        w.http.clone(),
        w.url(&format!("work-items/{}/events", item.number)),
        w.caller.jwt.clone(),
    );
    let line = tokio::spawn(async move {
        let body = json!({"kind": "prompt", "body": "이 부분도 봐 주세요", "runId": run});
        call(&http, Method::POST, url, &jwt, Some(body)).await
    });
    until_waiting(&w, "").await; // the line holds the item and waits for the run
    tokio::time::timeout(
        Duration::from_millis(1500),
        sqlx::query(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, parent_run_id, work_item_id, depth) \
             VALUES ($1, $2, $3, $4, $5, 1)",
        )
        .bind(w.ws)
        .bind(w.agents[1])
        .bind(w.room)
        .bind(run)
        .bind(item.id)
        .execute(&mut *worker),
    )
    .await
    .expect("the child's foreign key does not wait for the line")
    .expect("child");
    worker.commit().await.unwrap();
    let (status, body) = line.await.unwrap();
    assert_eq!(status, 201, "{body}");
}

/// Review r1 L2: a run whose locks stay taken comes back less and less often, and is counted once it is
/// ten minutes old.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_long_blocked_run_waits_longer_and_is_counted_in_the_end() {
    let _guard = test_lock().await;
    let w = world().await;
    let (_, run) = w.call_agent(&w.caller, w.room, None, "막힌 일").await;
    w.signal(run).await;
    for (age, tries, from, to) in [
        ("0 seconds", 0, 0, 5),
        ("100 seconds", 0, 20, 40),
        ("11 minutes", 1, 50, 65),
    ] {
        sqlx::query(
            "UPDATE work_item_follow_signal SET attempts = 0, next_attempt_at = now(), \
                    enqueued_at = now() - $1::text::interval",
        )
        .bind(age)
        .execute(&w.su)
        .await
        .unwrap();
        let mut holder = w.su.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM membership WHERE member_id = $1 FOR UPDATE")
            .bind(w.caller.id)
            .execute(&mut *holder)
            .await
            .unwrap();
        let report = follow_once(&w.app).await.expect("a look");
        holder.rollback().await.unwrap();
        assert_eq!(
            (report.deferred, report.failed),
            (1, 0),
            "{age}: {report:?}"
        );
        let (attempts, wait): (i32, i32) = sqlx::query_as(
            "SELECT max(attempts), round(extract(epoch FROM max(next_attempt_at) - now()))::int \
               FROM work_item_follow_signal WHERE run_id = $1",
        )
        .bind(run)
        .fetch_one(&w.su)
        .await
        .unwrap();
        assert_eq!(attempts, tries, "{age}");
        assert!((from..=to).contains(&wait), "{age}: waits {wait} s");
    }
}

/// Review r1 L2: an item that is busy while the recount after a start passes is not forgotten.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_recount_comes_back_for_an_item_that_was_busy() {
    let _guard = test_lock().await;
    let w = world().await;
    let (_, run) = w
        .call_agent(&w.caller, w.room, None, "꺼진 동안 끝난 일")
        .await;
    w.signal(run).await;
    w.tick().await;
    let item = w.only_item().await;
    w.set_status(run, "succeeded").await;
    discard_once(&w.app).await.unwrap();
    let mut holder = w.su.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM work_item WHERE id = $1 FOR UPDATE")
        .bind(item.id)
        .execute(&mut *holder)
        .await
        .unwrap();
    let touched = Arc::new(momo_server::attachment_reclaim::TouchedWorkspaces::default());
    touched.touch(w.ws);
    let (stop, stopped) = watch::channel(false);
    let task = start(w.app.clone(), true, touched, stopped)
        .await
        .expect("the tick starts");
    // Longer than the tick waits for a lock: its first pass over the item has failed by now.
    until_waiting(&w, "").await;
    tokio::time::sleep(Duration::from_millis(3500)).await;
    assert_eq!(w.only_item().await.state, "open");
    holder.rollback().await.unwrap();
    for _ in 0..200 {
        if w.only_item().await.state == "done" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    stop.send(true).unwrap();
    task.await.expect("the tick stops");
    assert_eq!(w.only_item().await.state, "done");
}

// ---------------------------------------------------------------------------
// K2 — the title and who may read it
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_title_is_cleaned_and_a_persons_title_survives_the_message() {
    let _guard = test_lock().await;
    let w = world().await;
    let room: String = sqlx::query_scalar("SELECT name FROM channel WHERE id = $1")
        .bind(w.room)
        .fetch_one(&w.su)
        .await
        .unwrap();
    let words = [
        (
            format!("#{room} **글** 모아서 https://example.test/x?y=1 정리"),
            "글 모아서 정리",
            "message",
        ),
        (
            "\u{26A0}\u{FE0F} 배포 확인".to_string(),
            "\u{26A0} 배포 확인",
            "message",
        ),
        (format!("#{room} https://example.test/x"), "업무", "blank"),
    ];
    for (n, (text, title, source)) in words.iter().enumerate() {
        let (_, run) = w.call_agent(&w.caller, w.room, None, text).await;
        w.signal(run).await;
        w.tick().await;
        let item = w.items().await[n].clone();
        assert_eq!(
            (item.title.as_str(), item.title_source.as_deref()),
            (*title, Some(*source))
        );
    }

    // A person sets the title: the message no longer has a say.
    let (message, run) = w.call_agent(&w.caller, w.room, None, "처음 말").await;
    w.signal(run).await;
    w.tick().await;
    let item = w.items().await[3].clone();
    let url = w.url(&format!("work-items/{}", item.number));
    let (status, body) = call(
        &w.http,
        Method::PATCH,
        url.clone(),
        &w.caller.jwt,
        Some(json!({"title": "제가 정한 제목"})),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert!(body["workItem"].get("titleSource").is_none(), "{body}");
    let edit = w.url(&format!("messages/{message}"));
    let (status, _) = call(
        &w.http,
        Method::PATCH,
        edit.clone(),
        &w.caller.jwt,
        Some(json!({"body": "고친 말"})),
    )
    .await;
    assert_eq!(status, 200);
    let (status, _) = call(&w.http, Method::DELETE, edit, &w.caller.jwt, None).await;
    assert_eq!(status, 200);
    assert_eq!(w.items().await[3].title, "제가 정한 제목");
    // It is still followed: a title is not a status.
    w.set_status(run, "succeeded").await;
    w.tick().await;
    assert_eq!(w.items().await[3].state, "done");

    // A status a person set ends the following.
    let (_, run) = w.call_agent(&w.caller, w.room, None, "제가 옮긴 일").await;
    w.signal(run).await;
    w.tick().await;
    let number = w.items().await[4].number;
    let (status, body) = call(
        &w.http,
        Method::PATCH,
        w.url(&format!("work-items/{number}")),
        &w.caller.jwt,
        Some(json!({"openStatus": "planned"})),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    w.set_status(run, "succeeded").await;
    w.tick().await;
    assert_eq!(w.items().await[4].state, "open");
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn deleting_or_editing_the_call_rewrites_the_title_in_the_same_transaction() {
    let _guard = test_lock().await;
    let w = world().await;
    // One open, one the server closed, one a person closed.
    let mut calls = Vec::new();
    for n in 0..3 {
        let (message, run) = w
            .call_agent(&w.caller, w.room, None, &format!("처음 {n}"))
            .await;
        w.signal(run).await;
        if n == 1 {
            w.set_status(run, "succeeded").await;
        }
        w.tick().await;
        calls.push(message);
    }
    let (status, body) = call(
        &w.http,
        Method::POST,
        w.url("work-items/3/close"),
        &w.caller.jwt,
        Some(json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let states: Vec<String> = w.items().await.into_iter().map(|item| item.state).collect();
    assert_eq!(states, ["open", "done", "done"]);

    for (n, message) in calls.iter().enumerate() {
        let url = w.url(&format!("messages/{message}"));
        let words = format!("<@{}> 고친 {n}", w.agents[0]);
        let (status, body) = call(
            &w.http,
            Method::PATCH,
            url.clone(),
            &w.caller.jwt,
            Some(json!({"body": words})),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        // Read right after the answer: no tick ran.
        assert_eq!(w.items().await[n].title, format!("고친 {n}"));
        let (same_tx,): (bool,) = sqlx::query_as(
            "SELECT m.xmin = i.xmin FROM message m JOIN work_item i ON i.title_message_id = m.id WHERE m.id = $1",
        )
        .bind(message)
        .fetch_one(&w.su)
        .await
        .unwrap();
        assert!(same_tx, "one transaction wrote both rows");
        let (status, body) = call(
            &w.http,
            Method::PATCH,
            url.clone(),
            &w.caller.jwt,
            Some(json!({"body": "https://example.test/only"})),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(w.items().await[n].title_source.as_deref(), Some("blank"));
        let (status, _) = call(&w.http, Method::DELETE, url, &w.caller.jwt, None).await;
        assert_eq!(status, 200);
        let item = w.items().await[n].clone();
        assert_eq!(
            (item.title.as_str(), item.title_source.as_deref()),
            ("업무", Some("removed"))
        );
    }
    let leftovers: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item WHERE workspace_id = $1 \
            AND (title_message_id IS NOT NULL OR title_message_seq IS NULL)",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(leftovers, 0, "the link goes, the seq stays");

    // The edit waits for a writer that holds the item, and answers a retryable 409 instead of leaving a
    // changed message with an old title. (Here the wait is cut short by the statement timeout of the
    // session holding it; the deadlock answers the same way through the same mapping.)
    let (message, run) = w.call_agent(&w.caller, w.room, None, "엇갈림").await;
    w.signal(run).await;
    w.tick().await;
    let item = w.items().await[3].clone();
    let mut writer = w.su.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM work_item WHERE id = $1 FOR UPDATE")
        .bind(item.id)
        .execute(&mut *writer)
        .await
        .unwrap();
    let (http, url, jwt) = (
        w.http.clone(),
        w.url(&format!("messages/{message}")),
        w.caller.jwt.clone(),
    );
    let edit = tokio::spawn(async move {
        call(
            &http,
            Method::PATCH,
            url,
            &jwt,
            Some(json!({"body": "나중 말"})),
        )
        .await
    });
    until_waiting(&w, "").await;
    // The writer now wants the message the edit holds: a cycle. One of the two is told to try again.
    let writers = sqlx::query("SELECT 1 FROM message WHERE id = $1 FOR KEY SHARE")
        .bind(message)
        .execute(&mut *writer)
        .await;
    let survived = writers.is_ok();
    writer.rollback().await.ok();
    let (status, body) = edit.await.unwrap();
    let title = w.items().await[3].title.clone();
    if survived {
        assert_eq!(status, 409, "{body}");
        assert_eq!(body["error"]["code"], "work_item_lock_conflict");
        assert_eq!(title, "엇갈림", "neither changed");
    } else {
        assert_eq!(status, 200, "{body}");
        assert_eq!(title, "나중 말", "both changed");
    }
}

/// Review r1 L1: the same `PATCH` with a `stream` block rewrites the words too.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_persons_streamed_edit_rewrites_the_title_too() {
    let _guard = test_lock().await;
    let w = world().await;
    let (message, run) = w.call_agent(&w.caller, w.room, None, "처음 말").await;
    w.signal(run).await;
    w.tick().await;
    for (rev, words, title) in [
        (2, "스트림으로 고친 말", "스트림으로 고친 말"),
        // Not newer than what is stored: the message keeps its words and the title with it.
        (1, "늦게 온 옛 조각", "스트림으로 고친 말"),
    ] {
        let (status, body) = call(
            &w.http,
            Method::PATCH,
            w.url(&format!("messages/{message}")),
            &w.caller.jwt,
            Some(json!({"body": words, "stream": {"rev": rev, "final": true}})),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(w.only_item().await.title, title, "rev {rev}");
    }
}

/// Review r1 M1: the person who wrote the message reads the title, so it must not come out differently
/// because a room they are not in has the name they guessed — made or edited.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_title_tells_nothing_about_rooms_the_caller_is_not_in() {
    let _guard = test_lock().await;
    let w = world().await;
    let guesses = ["#인수 합병 검토", "#2026 정리"];
    let mut titles: Vec<Vec<String>> = Vec::new();
    for rooms_exist in [false, true] {
        if rooms_exist {
            // A group DM's name may hold a space; a private channel's may be all digits.
            for (kind, name) in [("dm", "인수 합병"), ("private", "2026")] {
                let id =
                    seed_channel(&w.su, w.ws, kind, w.other.id, &[w.other.id, w.owner.id]).await;
                sqlx::query("UPDATE channel SET name = $2 WHERE id = $1")
                    .bind(id)
                    .bind(name)
                    .execute(&w.su)
                    .await
                    .expect("name the room");
            }
        }
        let mut seen = Vec::new();
        for guess in guesses {
            let (message, run) = w.call_agent(&w.caller, w.room, None, guess).await;
            w.signal(run).await;
            w.tick().await;
            seen.push(w.items().await.pop().unwrap().title);
            for words in guesses {
                let (status, body) = call(
                    &w.http,
                    Method::PATCH,
                    w.url(&format!("messages/{message}")),
                    &w.caller.jwt,
                    Some(json!({"body": words})),
                )
                .await;
                assert_eq!(status, 200, "{body}");
                seen.push(w.items().await.pop().unwrap().title);
            }
        }
        titles.push(seen);
    }
    assert_eq!(titles[0], titles[1]);
    assert_eq!(titles[0][..2], ["합병 검토", "합병 검토"]);
    assert_eq!(titles[0][2], "#2026 정리");
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_work_only_connection_reads_no_message_text_through_a_title() {
    let _guard = test_lock().await;
    let w = world().await;
    let secret = "비공개 방의 첫 줄";
    let (_, run) = w.call_agent(&w.caller, w.private, None, secret).await;
    w.signal(run).await;
    w.tick().await;
    let (status, own) = call(
        &w.http,
        Method::POST,
        w.url("work-items"),
        &w.caller.jwt,
        Some(json!({"title": "사람이 정한 제목", "homeChannelId": w.private})),
    )
    .await;
    assert_eq!(status, 201, "{own}");

    let work = ["dev:identity", "dev:work:read", "dev:work:write"];
    let both = [
        "dev:identity",
        "dev:messages:read",
        "dev:work:read",
        "dev:work:write",
    ];
    let (narrow, wide) = (
        w.card(w.caller.id, &work).await,
        w.card(w.caller.id, &both).await,
    );
    let get = |token: String, tail: &'static str| {
        let (http, url) = (w.http.clone(), w.url(tail));
        async move {
            let (status, body) = call(&http, Method::GET, url, &token, None).await;
            assert_eq!(status, 200, "{body}");
            body
        }
    };
    for tail in ["work-items", "work-items/1"] {
        let body = get(narrow.clone(), tail).await;
        assert!(!body.to_string().contains(secret), "{body}");
        assert!(body.to_string().contains("\"withheld\""), "{body}");
        let body = get(wide.clone(), tail).await;
        assert!(body.to_string().contains(secret), "{body}");
        let body = get(w.caller.jwt.clone(), tail).await;
        assert!(body.to_string().contains(secret), "{body}");
    }
    for token in [&narrow, &wide] {
        let body = get(token.clone(), "work-items/2").await;
        assert_eq!(body["workItem"]["title"], "사람이 정한 제목");
        assert!(body["workItem"].get("titleSource").is_none());
    }

    // The workspace turns message reading off for connections: the very next request is told less.
    w.sql(
        "INSERT INTO workspace_dev_access_policy (workspace_id, allowed_scopes) \
         VALUES ($1, ARRAY['dev:identity', 'dev:work:read', 'dev:work:write']) \
         ON CONFLICT (workspace_id) DO UPDATE SET allowed_scopes = EXCLUDED.allowed_scopes",
        &[w.ws],
    )
    .await;
    for tail in ["work-items", "work-items/1"] {
        let body = get(wide.clone(), tail).await;
        assert!(!body.to_string().contains(secret), "{body}");
    }
    let (status, closed) = call(
        &w.http,
        Method::POST,
        w.url("work-items/1/close"),
        &narrow,
        Some(json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 200, "{closed}");
    assert!(!closed.to_string().contains(secret), "{closed}");
    assert_eq!(closed["workItem"]["titleSource"], "withheld");
    let stored = w.items().await[0].clone();
    assert_eq!(
        (stored.title.as_str(), stored.title_source.as_deref()),
        (secret, Some("message")),
        "withheld is never stored"
    );
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn an_outsider_reads_no_title_number_or_count_of_a_private_channels_item() {
    let _guard = test_lock().await;
    let w = world().await;
    let (_, run) = w
        .call_agent(&w.caller, w.private, None, "비공개 채널의 일")
        .await;
    w.signal(run).await;
    w.tick().await;
    let number = w.only_item().await.number;
    // The owner is a workspace admin and is not in the channel either.
    for person in [&w.other, &w.owner] {
        let (status, body) = call(
            &w.http,
            Method::GET,
            w.url(&format!("work-items/{number}")),
            &person.jwt,
            None,
        )
        .await;
        let (missing, none) = call(
            &w.http,
            Method::GET,
            w.url("work-items/999"),
            &person.jwt,
            None,
        )
        .await;
        assert_eq!((status, &body), (missing, &none));
        assert_eq!(status, 404);
        let (_, page) = call(&w.http, Method::GET, w.url("work-items"), &person.jwt, None).await;
        assert_eq!(page["workItems"], json!([]));
        assert_eq!(page["counts"]["open"], 0);
    }
    let (_, page) = call(
        &w.http,
        Method::GET,
        w.url("work-items"),
        &w.caller.jwt,
        None,
    )
    .await;
    assert_eq!(page["workItems"][0]["title"], "비공개 채널의 일");
    assert_eq!(page["workItems"][0]["createdVia"], "run");
    assert_eq!(page["counts"]["open"], 1);
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_member_below_the_history_floor_does_not_see_the_item() {
    let _guard = test_lock().await;
    let w = world().await;
    let (message, run) = w
        .call_agent(&w.caller, w.room, None, "들어오기 전의 일")
        .await;
    w.signal(run).await;
    w.tick().await;
    w.sql(
        "UPDATE membership SET history_from_seq = (SELECT seq + 1 FROM message WHERE id = $3) \
          WHERE channel_id = $1 AND member_id = $2",
        &[w.room, w.other.id, message],
    )
    .await;
    // The two handoff reads name the title on their own.
    let item = w.only_item().await;
    w.sql(
        "INSERT INTO work_item_handoff (workspace_id, work_item_id, home_channel_id, departed_member_id, \
             departure_kind, departure_id) \
         SELECT workspace_id, id, home_channel_id, $2, 'workspace_left', gen_random_uuid() FROM work_item WHERE id = $1",
        &[item.id, w.owner.id],
    )
    .await;
    for deleted in [false, true] {
        if deleted {
            let (status, _) = call(
                &w.http,
                Method::DELETE,
                w.url(&format!("messages/{message}")),
                &w.caller.jwt,
                None,
            )
            .await;
            assert_eq!(status, 200);
        }
        for tail in ["work-items/1", "work-items/1/events", "work-items/1/links"] {
            let (status, body) = call(&w.http, Method::GET, w.url(tail), &w.other.jwt, None).await;
            assert_eq!(status, 404, "{tail}: {body}");
        }
        let (status, _) = call(
            &w.http,
            Method::PATCH,
            w.url("work-items/1"),
            &w.other.jwt,
            Some(json!({"openStatus": "planned"})),
        )
        .await;
        assert_eq!(status, 404, "nor write it");
        let (_, page) = call(
            &w.http,
            Method::GET,
            w.url("work-items"),
            &w.other.jwt,
            None,
        )
        .await;
        assert_eq!(
            (&page["workItems"], &page["counts"]["open"]),
            (&json!([]), &json!(0))
        );
        let (status, page) = call(
            &w.http,
            Method::GET,
            w.url("work-item-handoffs"),
            &w.other.jwt,
            None,
        )
        .await;
        assert_eq!((status, &page["handoffs"]), (200, &json!([])));
        let (_, page) = call(
            &w.http,
            Method::GET,
            w.url("work-item-handoffs"),
            &w.caller.jwt,
            None,
        )
        .await;
        assert_eq!(
            page["handoffs"].as_array().map(Vec::len),
            Some(1),
            "the pair"
        );
        let (status, _) = call(
            &w.http,
            Method::GET,
            w.url("work-items/1"),
            &w.caller.jwt,
            None,
        )
        .await;
        assert_eq!(status, 200, "the pair");
    }
    // A person's own words are nobody's message: the item is an ordinary one again.
    let (status, body) = call(
        &w.http,
        Method::PATCH,
        w.url("work-items/1"),
        &w.caller.jwt,
        Some(json!({"title": "사람이 다시 쓴 제목"})),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (status, _) = call(
        &w.http,
        Method::GET,
        w.url("work-items/1"),
        &w.other.jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn item_frames_follow_the_history_floor() {
    let _guard = test_lock().await;
    let w = world().await;
    let (message, run) = w.call_agent(&w.caller, w.room, None, "하한 앞의 일").await;
    let seq: i64 = sqlx::query_scalar("SELECT seq FROM message WHERE id = $1")
        .bind(message)
        .fetch_one(&w.su)
        .await
        .unwrap();
    w.signal(run).await;
    w.tick().await;
    let (status, _) = call(
        &w.http,
        Method::DELETE,
        w.url(&format!("messages/{message}")),
        &w.caller.jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    w.set_status(run, "succeeded").await;
    w.tick().await;
    let frames = w.item_frames().await;
    let kinds: Vec<&str> = frames
        .iter()
        .map(|frame| frame["type"].as_str().unwrap())
        .collect();
    // made: line + item · deleted: item · done: line + item
    assert_eq!(
        kinds,
        [
            "work_item.event",
            "work_item.changed",
            "work_item.changed",
            "work_item.event",
            "work_item.changed"
        ]
    );
    // Each names the message's place in the history, read by the relay; it stays after the deletion.
    for frame in &frames {
        assert_eq!(frame["payload"]["title_message_seq"], json!(seq), "{frame}");
    }
    // An item with a person's title goes to the room, floor or not.
    let (status, _) = call(
        &w.http,
        Method::POST,
        w.url("work-items"),
        &w.caller.jwt,
        Some(json!({"title": "보통 업무", "homeChannelId": w.room})),
    )
    .await;
    assert_eq!(status, 201);
    let frame = w.item_frames().await.pop().unwrap();
    assert!(
        frame["payload"].get("title_message_seq").is_none(),
        "{frame}"
    );
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn no_title_leaves_through_audit_frame_or_queue() {
    let _guard = test_lock().await;
    let w = world().await;
    let secret = "어디에도안실리는낱말";
    let (message, run) = w.call_agent(&w.caller, w.private, None, secret).await;
    // The message's own frames, inbox rows and the agent's job carry the message; what comes after is ours.
    let mark: i64 = sqlx::query_scalar("SELECT max(id) FROM outbox")
        .fetch_one(&w.su)
        .await
        .unwrap();
    w.signal(run).await;
    w.tick().await;
    w.set_status(run, "succeeded").await;
    w.tick().await;
    let items = w.items().await;
    assert_eq!(
        (items[0].title.as_str(), items[0].state.as_str()),
        (secret, "done")
    );
    for (what, sql) in [
        ("frames and pushes", "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND id > $2 AND payload::text LIKE '%' || $3 || '%'"),
        ("audit", "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND $2 > 0 AND detail::text LIKE '%' || $3 || '%'"),
        ("progress lines", "SELECT count(*) FROM work_item_event e WHERE workspace_id = $1 AND $2 > 0 AND to_jsonb(e)::text LIKE '%' || $3 || '%'"),
        ("the list", "SELECT count(*) FROM work_item_follow_signal s WHERE workspace_id = $1 AND $2 > 0 AND to_jsonb(s)::text LIKE '%' || $3 || '%'"),
    ] {
        let found: i64 = sqlx::query_scalar(sql).bind(w.ws).bind(mark).bind(secret).fetch_one(&w.su).await.unwrap();
        assert_eq!(found, 0, "{what}");
    }
    // The control: the item really was announced and audited.
    let audited: Vec<String> = sqlx::query_scalar(
        "SELECT action FROM audit_log WHERE workspace_id = $1 AND target_type = 'work_item' ORDER BY id",
    )
    .bind(w.ws)
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert_eq!(audited, ["work_item.created", "work_item.followed"]);
    assert_eq!(w.item_frames().await.len(), 4);
    assert!(!w.runs_of(message).await.is_empty());
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn an_auto_item_grants_the_agent_nothing() {
    let _guard = test_lock().await;
    let w = world().await;
    // Everything on the run a permission is judged from, with and without an item.
    let rights = |run: Uuid| {
        let su = w.su.clone();
        async move {
            sqlx::query_scalar::<_, Value>(
                "SELECT to_jsonb(r) - ARRAY['id','work_item_id','trigger_message_id','idempotency_key','input', \
                        'created_at','updated_at','started_at','finished_at'] FROM agent_run r WHERE id = $1",
            )
            .bind(run)
            .fetch_one(&su)
            .await
            .unwrap()
        }
    };
    let (_, with) = w
        .call_agent(&w.caller, w.room, None, "업무가 되는 일")
        .await;
    let (_, without) = w.call_agent(&w.caller, w.room, None, "짧은 답").await;
    let before = rights(with).await;
    w.signal(with).await;
    w.set_status(without, "running").await;
    w.tick().await;
    let item = w.only_item().await;
    assert_eq!(
        (w.item_of(with).await, w.item_of(without).await),
        (Some(item.id), None)
    );
    assert_eq!(rights(with).await, rights(without).await);
    assert_eq!(before["on_behalf_of_member_id"], json!(w.caller.id));
    assert_eq!(
        rights(with).await["on_behalf_of_member_id"],
        before["on_behalf_of_member_id"]
    );
    assert_eq!(rights(with).await["restricted"], before["restricted"]);

    let (doer, participants): (Option<Uuid>, i64) = sqlx::query_as(
        "SELECT doer_member_id, (SELECT count(*) FROM work_item_participant p WHERE p.work_item_id = w.id) \
           FROM work_item w WHERE id = $1",
    )
    .bind(item.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!((doer, participants), (None, 0));
    // An empty doer is what keeps the agent from attaching links (R99).
    let bearer = format!("momo_agent_v1.{}.{}", w.ws, "A".repeat(43));
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), ARRAY['messages:write','messages:read'], 't')",
    )
    .bind(w.ws)
    .bind(w.agents[0])
    .bind(&bearer)
    .execute(&w.su)
    .await
    .unwrap();
    let (status, body) = call(
        &w.http,
        Method::POST,
        w.url(&format!("work-items/{}/links", item.number)),
        &bearer,
        Some(json!({"url": "https://github.com/example/repo/pull/1"})),
    )
    .await;
    assert_eq!(status, 403, "{body}");
}

// ---------------------------------------------------------------------------
// the switch
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn the_switch_stops_creation_and_does_not_backfill() {
    let _guard = test_lock().await;
    let w = world().await;
    // While on: an item whose run will end while off.
    let (_, earlier) = w
        .call_agent(&w.caller, w.room, None, "켜져 있을 때 시작")
        .await;
    w.signal(earlier).await;
    w.tick().await;
    let item = w.only_item().await;

    // Off.
    let (_, unfinished) = w
        .call_agent(&w.caller, w.room, None, "꺼진 동안 단계를 냄")
        .await;
    w.signal(unfinished).await;
    let (_, finished) = w
        .call_agent(&w.caller, w.room, None, "꺼진 동안 끝남")
        .await;
    w.signal(finished).await;
    w.set_status(finished, "succeeded").await;
    w.set_status(earlier, "succeeded").await;
    let report = discard_once(&w.app)
        .await
        .expect("a look with the switch off");
    assert!(report.discarded > 0 && report.created == 0, "{report:?}");
    assert_eq!(w.waiting().await, 0, "nothing is kept for later");
    assert_eq!(w.only_item().await.state, "open", "off follows nothing");
    let status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(finished)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(status, "succeeded", "the runs go on as before");

    // On again. What ended meanwhile closes its item, on the first look at the workspace.
    let recounted = recount_workspace(&w.app, w.ws).await.unwrap();
    assert_eq!((recounted.moved, recounted.left.len()), (1, 0));
    let after = w.only_item().await;
    assert_eq!(
        (after.id, after.state.as_str(), after.closed_via.as_deref()),
        (item.id, "done", Some("run"))
    );
    w.tick().await;
    assert_eq!(
        w.items().await.len(),
        1,
        "nothing of that time becomes an item"
    );

    // A row that is not itself a signal does not bring the past back: the run is picked up again (a
    // start report), and later just ends.
    w.event(unfinished, "claimed", None).await;
    w.event(unfinished, "stage", Some("시작: 요청 확인")).await;
    w.tick().await;
    assert_eq!(
        w.items().await.len(),
        1,
        "a start report after the switch is still a start report"
    );
    let (_, ends) = w
        .call_agent(&w.caller, w.room, None, "켠 뒤 그냥 끝남")
        .await;
    w.signal(ends).await;
    discard_once(&w.app).await.unwrap();
    w.set_status(ends, "succeeded").await;
    w.tick().await;
    assert_eq!(w.items().await.len(), 1);

    // A new step after it is on does.
    w.event(unfinished, "stage", Some("켠 뒤의 걸음")).await;
    w.tick().await;
    assert!(w.item_of(unfinished).await.is_some());
    assert_eq!(w.items().await.len(), 2);
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn transfer_keeps_one_open_item_per_thread() {
    let _guard = test_lock().await;
    let w = world_with_projects(true).await;
    let (root, run) = w.call_agent(&w.caller, w.room, None, "회의 준비").await;
    w.signal(run).await;
    w.tick().await;
    let item = w.only_item().await;
    let post = async |tail: &str, body: Value| {
        let (code, answer) = call(
            &w.http,
            Method::POST,
            w.url(tail),
            &w.caller.jwt,
            Some(body),
        )
        .await;
        assert!((200..300).contains(&code), "{code} {answer}");
        answer
    };
    let made = post("projects", json!({"name":"회의","template":"development"})).await;
    let project = &made["project"]["id"];
    let preview = post(
        "work-items/transfer",
        json!({"preview":true,"channelId":w.room,"projectId":project,"numbers":[1]}),
    )
    .await;
    let moved=post("work-items/transfer",json!({"preview":false,"channelId":w.room,"projectId":project,"keepInChannel":true,
        "newViewerIds":[],"items":[{"number":1,"textVersion":preview["items"][0]["textVersion"],"linkIds":[],"dueDate":null}]})).await;
    assert_eq!(moved, json!({"movedNumbers":[1]}));
    let check = async || {
        let ok:bool=sqlx::query_scalar("SELECT state='open' AND open_status IS NULL AND status_set_at IS NOT NULL
            AND title_message_id IS NULL AND title_message_seq IS NULL AND title_source IS NULL
            AND origin_title_message_seq IS NOT NULL AND doer_member_id IS NULL AND stage_id IS NOT NULL
            FROM work_item WHERE id=$1").bind(item.id).fetch_one(&w.su).await.unwrap();
        assert!(ok);
        let counted:i64=sqlx::query_scalar("SELECT count(*) FROM work_item WHERE workspace_id=$1
            AND COALESCE(home_channel_id,origin_channel_id)=$2 AND created_via='run' AND created_at>now()-interval '24 hours'")
            .bind(w.ws).bind(w.room).fetch_one(&w.su).await.unwrap();
        assert_eq!(counted, 1);
    };
    check().await;
    let (_, second) = w
        .call_agent(&w.caller, w.room, Some(root), "자료 모으기")
        .await;
    w.signal(second).await;
    w.tick().await;
    assert_eq!(w.item_of(second).await, Some(item.id));
    w.set_status(run, "succeeded").await;
    w.set_status(second, "succeeded").await;
    w.tick().await;
    check().await;
    post("work-items/1/close", json!({"state":"cancelled"})).await;
    let (_, third) = w
        .call_agent(&w.caller, w.room, Some(root), "다음 회의")
        .await;
    w.signal(third).await;
    w.tick().await;
    assert_eq!(w.last_number().await, 2);
    assert_ne!(w.item_of(third).await.unwrap(), item.id);
}
