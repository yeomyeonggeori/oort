//! #8092 — ADR-0162 증보 22 (WK1 ~ WK5): the wake address of an outside agent, through the real router as `momo_app`.
//! The working out of a value is tested in `momo_agent::wake_value`, the shape of an address in `momo_auth::agent_wake`, and
//! how a push path ends an address in `agent_port_events_conformance_pg`. What other answers say while the switch is on is in
//! `agent_wake_answers_8092`.
//!
//! The door of these servers remembers no answer unless a test says so: every look is answered by the database.
//!
//! | test | proves |
//! |---|---|
//! | `a_hundred_looks_change_nothing_but_when_it_was_looked_at` | every table and sequence and the value itself stay as they were; the first look is noted before its answer and not answered without, a later one once in thirty seconds after it; HEAD is `405` and notes nothing |
//! | `whatever_is_not_an_address_of_ours_gets_the_answer_of_an_unknown_path` | another workspace's number, an address nobody was given, wrong shapes, the key in the path and a server with the switch off, with and without `Origin`: one 404, header for header |
//! | `a_flood_of_addresses_nobody_signed_never_reaches_the_database` | with every connection of the door taken they still get their 404, and a signed one 503; the two pools take nothing from each other |
//! | `two_hundred_addresses_of_one_workspace_leave_the_others_their_seats` | another workspace's look is 200 and a message 201 meanwhile, and one connection is all they hold |
//! | `an_answer_is_given_again_for_three_seconds_and_an_ended_one_for_good` | the memory of the door as it ships, and that a credential that is only bad now is not remembered as over |
//! | `the_address_comes_with_the_code_and_lives_through_the_first_connection` | null before the first connection, a value right after it, the same address; the secret before this one still opens it |
//! | `an_invite_that_ended_before_entry_takes_its_address_with_it` | copied anew, cancelled, past its ten minutes: `410`; the new copy's address is another one and `200` |
//! | `nothing_wakes_an_agent_that_is_stopped_or_may_not_answer` | paused, archived, without `agent:runs:callback`: null, and the address lives on |
//! | `each_reason_is_read_from_what_waits_now` | a call, a lease that ran out, a job put back (twice, not three times), a decided proposal: a new value each, and null once it is over |
//! | `two_at_once_leave_one_address_and_no_error` | `oort_wake_setup` twice at the same moment |
//! | `an_address_says_whether_its_connection_ended_too` | disconnecting, an owner who leaves, a dead credential: `true`; made again, ended by a person: `false` |
//! | `five_addresses_a_day_and_the_last_one_lives` | the sixth is refused, and only the tool is |
//! | `whoever_manages_the_connection_ends_its_address` | an administrator for the team's, its owner for a personal one, nobody else; also with the switch off |
//! | `the_tool_adds_one_name_to_the_closed_lists` | `oort_wake_setup` and nothing else, for the five permissions and for all eight |
//! | `a_server_with_the_switch_off_answers_as_before` | the exchange of a code, the tools, an unknown tool, the instructions |
//! | `no_table_or_log_keeps_an_address` | the whole life of three addresses, then every table and every log line searched |

use super::*;
use chrono::{DateTime, Utc};
use momo_auth::agent_wake::AgentWakeKeys;
use momo_server::config::SettingsConfig;
use momo_server::routes::agent_wake::{WakeDoor, WAKE_DOOR_CONNECTIONS};
use momo_test_support::momo_app_pool_with_max;
use reqwest::Method;
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// What other answers carry while the switch is on (WK6, WK8, WK9).
#[path = "agent_wake_answers_8092.rs"]
mod answers;

const EIGHT: [&str; 8] = [
    "agent:port:connect",
    "agent:inbox:read",
    "messages:read",
    "messages:write",
    "agent:jobs:read",
    "agent:runs:callback",
    "workspace:propose",
    "workspace:initiate",
];
const ELSEWHERE: Option<&str> = Some("https://evil.example");

/// The operator lets sign-ins subscribe to events. One switch for the whole process, and the first to ask settles it: every test
/// here opens it, for the ones that need it.
fn open_event_subscriptions() {
    use momo_server::routes::agent_port_events::{pin_install_for_tests, EventsInstallConfig};
    pin_install_for_tests(EventsInstallConfig {
        enabled: true,
        allowed_hosts: Vec::new(),
    });
}

fn wake_keys() -> AgentWakeKeys {
    AgentWakeKeys::new(TEST_JWT_SECRET.as_bytes(), None)
}

fn with_door(mut state: AppState, pool: PgPool, same_answer_for: Duration) -> AppState {
    let door = WakeDoor::new(pool, wake_keys()).with_same_answer_for(same_answer_for);
    state.agent_wake = Some(Arc::new(door));
    state
}

/// The door's own pool, and the one of every other request.
struct Pools {
    door: PgPool,
    requests: PgPool,
}

/// Every connection `pool` has, until it is dropped.
async fn take_all(pool: &PgPool) -> Vec<sqlx::pool::PoolConnection<sqlx::Postgres>> {
    let mut held = Vec::new();
    for _ in 0..pool.options().get_max_connections() {
        held.push(pool.acquire().await.expect("a connection"));
    }
    held
}

/// An agent that came in, and the address it was given with its credential.
struct Seated {
    made: Made,
    credential: String,
    path: String,
}

/// One answer of the door: the status, every header but the date, and the body.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Look {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl Look {
    fn header(&self, name: &str) -> Option<&str> {
        let mut found = self.headers.iter().filter(|(key, _)| key == name);
        found.next().map(|(_, value)| value.as_str())
    }
}

fn over(connection_ended: bool) -> (u16, Value) {
    (410, json!({"connectionEnded": connection_ended}))
}

impl World {
    async fn awake() -> (World, Pools) {
        open_event_subscriptions();
        ensure_schema_and_roles();
        let door = momo_app_pool_with_max(WAKE_DOOR_CONNECTIONS).await;
        let mut requests = None;
        let world = World::boot_with(|state| {
            requests = Some(state.pool.clone());
            with_door(state, door.clone(), Duration::ZERO)
        })
        .await;
        let requests = requests.expect("the request pool");
        (world, Pools { door, requests })
    }

    /// The same workspace and people at another server.
    fn at(&self, base: &str) -> World {
        World {
            su: self.su.clone(),
            http: self.http.clone(),
            base: base.to_string(),
            ws: self.ws,
            admin: Person {
                id: self.admin.id,
                token: self.admin.token.clone(),
            },
            channel: self.channel,
        }
    }

    /// A look at every one of them, all under way together. Each sets out a moment after the one before, which is as fast as a
    /// listener takes them in.
    async fn crowd(&self, paths: &[String]) -> Vec<Look> {
        let looks = paths.iter().enumerate().map(|(n, path)| async move {
            tokio::time::sleep(Duration::from_millis(3 * n as u64)).await;
            self.ask_door(&self.base, Method::GET, path, None).await
        });
        futures::future::join_all(looks).await
    }

    async fn ask_door(&self, base: &str, method: Method, path: &str, origin: Option<&str>) -> Look {
        let mut request = self.http.request(method, format!("{base}{path}"));
        if let Some(origin) = origin {
            request = request.header("origin", origin);
        }
        let response = request.send().await.expect("an answer of the door");
        let status = response.status().as_u16();
        let named = response
            .headers()
            .iter()
            .filter(|(name, _)| *name != "date");
        let mut headers: Vec<_> = named
            .map(|(name, value)| (name.to_string(), value.to_str().unwrap().to_string()))
            .collect();
        headers.sort();
        let body = response.text().await.unwrap();
        Look {
            status,
            headers,
            body,
        }
    }

    /// What an agent's script does: it looks, and a `503` is no answer, so it looks again.
    async fn look_through(&self, base: &str, path: &str) -> (u16, Value) {
        let mut look = self.ask_door(base, Method::GET, path, None).await;
        for _ in 0..4 {
            if look.status != 503 {
                break;
            }
            look = self.ask_door(base, Method::GET, path, None).await;
        }
        assert_eq!(look.header("cache-control"), Some("no-store"));
        (
            look.status,
            serde_json::from_str(&look.body).unwrap_or(Value::Null),
        )
    }

    async fn look(&self, path: &str) -> (u16, Value) {
        self.look_through(&self.base, path).await
    }

    /// The value of an address that lives.
    async fn value(&self, path: &str) -> Option<String> {
        let (status, body) = self.look(path).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(keys(&body), ["v"]);
        body["v"].as_str().map(str::to_string)
    }

    /// Exchange the code: the credential and the address.
    async fn redeemed(&self, made: &Made) -> (String, String) {
        let (status, _, body) = self.redeem(made).await;
        assert_eq!(status, 200, "{body}");
        let body: Value = serde_json::from_str(&body).expect("redeem JSON");
        let word = |key: &str| body[key].as_str().expect(key).to_string();
        (word("credential"), word("wakePath"))
    }

    async fn seat_of(&self, made: Made) -> Seated {
        let (credential, path) = self.redeemed(&made).await;
        assert_eq!(self.connect(&credential).await.0, 200);
        Seated {
            made,
            credential,
            path,
        }
    }

    async fn seated(&self) -> Seated {
        self.seat_of(self.invite().await).await
    }

    /// An invite with all eight permissions, not used yet.
    async fn invite_with_everything(&self) -> Made {
        let handle = format!("w{}", &Uuid::new_v4().simple().to_string()[..12]);
        let body = json!({"displayName": "뮤즈", "handle": handle, "approvedScopes": EIGHT});
        let (status, _, body) = self.create(&self.admin, self.channel, body).await;
        assert_eq!(status, 201, "{body}");
        let invite = &body["invite"];
        Made {
            id: uuid(&invite["id"]),
            connection: uuid(&invite["connectionId"]),
            agent: uuid(&invite["agentMemberId"]),
            handle,
            channel: self.channel,
            code: body["code"].as_str().expect("code").to_string(),
        }
    }

    /// An agent that was given all eight permissions.
    async fn seated_with_everything(&self) -> Seated {
        self.seat_of(self.invite_with_everything().await).await
    }

    /// `oort_wake_setup`: the new address, or what it was refused with.
    async fn set_up(&self, credential: &str) -> Result<String, Value> {
        let call = ("oort_wake_setup", json!({}));
        let (_, _, body) = self.port(credential, "tools/call", Some(call)).await;
        match body["result"]["structuredContent"]["wakePath"].as_str() {
            Some(path) => Ok(path.to_string()),
            None => Err(body),
        }
    }

    /// When the connection's live address was first and last looked at.
    async fn seen(&self, made: &Made) -> (Option<DateTime<Utc>>, Option<DateTime<Utc>>) {
        sqlx::query_as(
            "SELECT first_seen_at, last_seen_at FROM hosted_agent_wake_address \
              WHERE connection_id = $1 AND ended_at IS NULL",
        )
        .bind(made.connection)
        .fetch_one(&self.su)
        .await
        .expect("a live address")
    }

    /// `made_via:end_reason` of the connection's addresses in the order they were made, `-` for one that lives.
    async fn addresses(&self, made: &Made) -> String {
        self.text(&format!(
            "SELECT string_agg(made_via || ':' || COALESCE(end_reason, '-'), ' ' ORDER BY created_at) \
               FROM hosted_agent_wake_address WHERE connection_id = '{}'",
            made.connection
        ))
        .await
        .expect("addresses")
    }

    /// Nobody writes on the connection's live address until this transaction ends.
    async fn hold_address(&self, made: &Made) -> sqlx::Transaction<'static, sqlx::Postgres> {
        let mut hold = self.su.begin().await.unwrap();
        sqlx::query(
            "SELECT 1 FROM hosted_agent_wake_address \
              WHERE connection_id = $1 AND ended_at IS NULL FOR UPDATE",
        )
        .bind(made.connection)
        .execute(&mut *hold)
        .await
        .unwrap();
        hold
    }

    /// Change rows past their guards, as nobody but a test may.
    async fn force(&self, sql: &str) {
        let sql = format!("BEGIN; SET LOCAL session_replication_role = replica; {sql}; COMMIT;");
        run(&self.su, &sql).await;
    }

    async fn call_agent(&self, seated: &Seated, words: &str) {
        let text = format!("@{} {words}", seated.made.handle);
        let (status, body) = self.say(&self.admin, self.channel, None, &text).await;
        assert_eq!(status, 201, "{body}");
    }

    /// Take the oldest waiting job: its lease handle.
    async fn start(&self, seated: &Seated) -> String {
        let job = self
            .tool(&seated.credential, "oort_job_start", json!({}))
            .await;
        find(&job, "leaseHandle").unwrap_or_else(|| panic!("a job, not {job}"))
    }

    async fn end_address(&self, token: &str, connection: Uuid) -> u16 {
        let path = format!("/hosted-agent-connections/{connection}/wake-address");
        self.call(Method::DELETE, token, &path, None).await.0
    }

    /// The agent becomes `owner`'s own.
    async fn make_personal(&self, made: &Made, owner: &Person) {
        self.force(&format!(
            "UPDATE agent SET classification = 'personal', classification_source = 'self_registration', \
                    invocation_scope = 'workspace', owner_human_id = '{owner}', co_managing_owner_id = NULL, \
                    personal_external_owner_id = '{owner}' WHERE member_id = '{agent}'; \
             UPDATE workspace SET settings = jsonb_set(settings, '{{member_personal_hosted_connections}}', 'true') \
              WHERE id = '{ws}'",
            owner = owner.id,
            agent = made.agent,
            ws = self.ws
        ))
        .await;
    }

    async fn tool_list(&self, base: &str, credential: &str) -> Vec<Value> {
        let there = self.at(base);
        let (status, _, listed) = there.port(credential, "tools/list", None).await;
        assert_eq!(status, 200, "{listed}");
        listed["result"]["tools"].as_array().expect("tools").clone()
    }

    /// Every row of every table and every sequence, but for when an address was looked at.
    async fn everything(&self) -> Vec<(String, Option<String>)> {
        let tables: Vec<String> = sqlx::query_scalar(
            "SELECT tablename::text FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
        )
        .fetch_all(&self.su)
        .await
        .unwrap();
        assert!(tables.len() > 100);
        let mut all = Vec::new();
        for table in tables {
            let row = match table.as_str() {
                "hosted_agent_wake_address" => {
                    "to_jsonb(t) - '{first_seen_at,last_seen_at}'::text[]"
                }
                _ => "to_jsonb(t)",
            };
            let sql = format!(
                "SELECT md5(string_agg(line, '|' ORDER BY line)) FROM (SELECT ({row})::text AS line FROM public.{table} t) lines"
            );
            let sum = self.text(&sql).await;
            all.push((table, sum));
        }
        let sequences = "SELECT string_agg(sequencename || '=' || COALESCE(last_value::text, '-'), ',' ORDER BY sequencename) \
                           FROM pg_sequences WHERE schemaname = 'public'";
        all.push(("sequences".to_string(), self.text(sequences).await));
        all
    }
}

/// How many backends wait for a row lock inside a statement that contains `fragment`.
async fn waiting(su: &PgPool, fragment: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' \
            AND pid <> pg_backend_pid() AND query LIKE '%' || $1 || '%'",
    )
    .bind(fragment)
    .fetch_one(su)
    .await
    .unwrap()
}

/// WK2 · WK3. "100번 읽어도 「본 때」 말고는 모든 표와 값이 그대로, HEAD는 `405`이고 「본 때」도 빔."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_hundred_looks_change_nothing_but_when_it_was_looked_at() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated().await;
    for method in [
        Method::HEAD,
        Method::POST,
        Method::PUT,
        Method::PATCH,
        Method::DELETE,
        Method::OPTIONS,
    ] {
        let refused = w.ask_door(&w.base, method.clone(), &a.path, None).await;
        assert_eq!(refused.status, 405, "{method}: {refused:?}");
        assert_eq!(refused.header("cache-control"), Some("no-store"));
        assert!(refused.header("allow").unwrap().starts_with("GET"));
    }
    assert_eq!(
        w.seen(&a.made).await,
        (None, None),
        "none of them is a look"
    );

    w.call_agent(&a, "배포 상태 알려 줘요").await;
    // The first look is noted before anybody is told anything: while it cannot be, there is no answer.
    let hold = w.hold_address(&a.made).await;
    let untold = w.ask_door(&w.base, Method::GET, &a.path, None).await;
    assert_eq!(untold.status, 503);
    hold.rollback().await.unwrap();
    let value = w.value(&a.path).await.expect("a reason to wake");
    assert_eq!(value.len(), 22);
    let noted = w.seen(&a.made).await;
    assert!(
        noted.0.is_some() && noted.0 == noted.1,
        "noted before the answer"
    );

    let before = w.everything().await;
    let answer = w.ask_door(&w.base, Method::GET, &a.path, None).await;
    assert_eq!((answer.status, answer.header("etag")), (200, None));
    assert_eq!(answer.body, json!({"v": value}).to_string());
    for _ in 0..99 {
        assert_eq!(
            w.ask_door(&w.base, Method::GET, &a.path, None).await,
            answer
        );
    }
    assert_eq!(w.look_through(&w.base, &a.path).await.0, 200);
    assert_eq!(w.everything().await, before);
    assert_eq!(
        w.seen(&a.made).await,
        noted,
        "a note stands for thirty seconds"
    );

    // Older than that, the next look writes a new one once it has answered, and leaves the first look where it was. The answer
    // does not wait for it.
    w.force(&format!(
        "UPDATE hosted_agent_wake_address SET first_seen_at = first_seen_at - interval '31 seconds', \
                last_seen_at = last_seen_at - interval '31 seconds' WHERE connection_id = '{}'",
        a.made.connection
    ))
    .await;
    let (first, old) = w.seen(&a.made).await;
    let hold = w.hold_address(&a.made).await;
    assert_eq!(w.value(&a.path).await.as_ref(), Some(&value));
    hold.rollback().await.unwrap();
    for tries in 0.. {
        let (still, last) = w.seen(&a.made).await;
        assert_eq!(still, first);
        if last > old {
            break;
        }
        assert!(tries < 100, "the look was not noted");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(w.everything().await, before);

    // All of them asked the database: it says something else the moment a row does.
    w.force(&format!(
        "UPDATE agent_profile SET paused = true WHERE agent_member_id = '{}'",
        a.made.agent
    ))
    .await;
    assert_eq!(w.value(&a.path).await, None);
}

/// WK1 · WK4. "다른 공간 번호 · 모르는 것 · 틀린 꼴 · 길에 실린 열쇠 · 꺼짐(`Origin`이 있어도)이 같은 `404`."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whatever_is_not_an_address_of_ours_gets_the_answer_of_an_unknown_path() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let another = World::boot().await;
    let a = w.seated().await;
    let off = w
        .also(state(momo_app_pool().await, unlimited(), true, true))
        .await;
    let raw = a.path.strip_prefix("/v1/agent-wake?k=").expect("a path");
    let nobodys = |workspace: Uuid| wake_keys().mint(workspace).unwrap().path();
    let as_k = |k: &str| format!("/v1/agent-wake?k={k}");
    // Signed by this server and given to nobody: in this workspace, in another, in none.
    let signed = [nobodys(w.ws), nobodys(another.ws), nobodys(Uuid::new_v4())];
    let mut strangers = vec![
        // The right key under another workspace's number.
        as_k(&raw.replace(&w.ws.to_string(), &another.ws.to_string())),
        // Not one `k` as it was given.
        "/v1/agent-wake".to_string(),
        "/v1/agent-wake?k".to_string(),
        as_k(""),
        format!("/v1/agent-wake?K={raw}"),
        as_k(&format!("{raw}&k={raw}")),
        as_k(&format!("{raw}&x=1")),
        format!("/v1/agent-wake?x=1&k={raw}"),
        as_k(&raw.replace('.', "%2E")),
        as_k(&raw[..raw.len() - 1]),
        as_k(&format!("{raw}A")),
        as_k(&a.made.code),
        as_k(&a.credential),
        // In the path.
        format!("/v1/agent-wake/{raw}"),
        format!("/v1/agent-wake/{raw}?k={raw}"),
    ];
    for origin in [None, ELSEWHERE] {
        let nowhere = "/v1/no-such-path";
        let unknown = w.ask_door(&w.base, Method::GET, nowhere, origin).await;
        assert_eq!((unknown.status, unknown.body.as_str()), (404, ""));
        for path in &strangers {
            let answer = w.ask_door(&w.base, Method::GET, path, origin).await;
            assert_eq!(answer, unknown, "{path}");
        }
        for path in signed.iter().filter(|_| origin.is_none()) {
            let answer = w.ask_door(&w.base, Method::GET, path, origin).await;
            assert_eq!(answer, unknown, "{path}");
        }
    }
    // A page of somebody else's site is refused as at the Agent Port before the database is asked, so it does not learn
    // whether there is such an address either, and it is no look.
    let refused = w.ask_door(&w.base, Method::GET, &a.path, ELSEWHERE).await;
    assert_eq!((refused.status, refused.body.as_str()), (403, ""));
    for path in &signed {
        let answer = w.ask_door(&w.base, Method::GET, path, ELSEWHERE).await;
        assert_eq!(answer, refused, "{path}");
    }
    assert_eq!(w.seen(&a.made).await, (None, None));
    assert_eq!(w.look(&a.path).await.0, 200, "the good one is good");

    // With the switch off every one of them is an unknown path, the good one too.
    strangers.extend(signed);
    strangers.push(a.path.clone());
    for origin in [None, ELSEWHERE] {
        for method in [Method::GET, Method::HEAD, Method::POST] {
            let nowhere = "/v1/no-such-path";
            let unknown = w.ask_door(&off, method.clone(), nowhere, origin).await;
            assert_eq!(unknown.status, 404);
            for path in &strangers {
                let answer = w.ask_door(&off, method.clone(), path, origin).await;
                assert_eq!(answer, unknown, "{method} {path}");
            }
        }
    }
}

/// WK4. "서명이 틀린 주소가 몰려도 DB 0", and a pool of its own.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_flood_of_addresses_nobody_signed_never_reaches_the_database() {
    let _guard = test_lock().await;
    let (w, pools) = World::awake().await;
    let a = w.seated().await;
    let (rest, key) = a.path.rsplit_once('.').unwrap();
    let forged: Vec<String> = (0..200)
        .map(|n| format!("{rest}.{n:03}{}", &key[3..]))
        .filter(|path| *path != a.path)
        .collect();

    // With no connection left to ask with, they are answered like any other time.
    let held = take_all(&pools.door).await;
    let asked = Instant::now();
    for answer in w.crowd(&forged).await {
        assert_eq!((answer.status, answer.body.as_str()), (404, ""));
    }
    assert!(asked.elapsed() < Duration::from_secs(20));
    // One that was signed needs the database, and is told when to look again.
    let full = w.ask_door(&w.base, Method::GET, &a.path, None).await;
    assert_eq!((full.status, full.header("retry-after")), (503, Some("5")));
    // Nobody else waits for this door.
    let said = w.say(&w.admin, w.channel, None, "그동안 하던 이야기").await;
    assert_eq!(said.0, 201);
    drop(held);
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(w.look(&a.path).await.0, 200);

    // Nor does this door wait for anybody else.
    let held = take_all(&pools.requests).await;
    assert_eq!(w.look(&a.path).await.0, 200);
    drop(held);
}

/// WK4. "한 공간의 주소 200개가 몰려도 다른 공간은 `200`, 글 보내기는 `201`."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn two_hundred_addresses_of_one_workspace_leave_the_others_their_seats() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated().await;
    // Two hundred more like it, each with an address of its own that nobody has looked at.
    let copy = |table: &str, key: &str, whose: Uuid, new: &str| {
        format!(
            "INSERT INTO {table} SELECT (jsonb_populate_record(old, jsonb_build_object({new}))).* \
               FROM {table} old, twin WHERE old.{key} = '{whose}';"
        )
    };
    let (agent, connection) = (a.made.agent, a.made.connection);
    w.force(&format!(
        "CREATE TABLE wake_twin_8092 AS SELECT n, gen_random_uuid() AS agent, gen_random_uuid() AS connection, \
                gen_random_uuid() AS token FROM generate_series(1, 200) n; {}{}{}{}{}{} SELECT 1",
        copy("member", "id", agent, "'id', agent, 'handle', 'twin-' || left(agent::text, 13)"),
        copy("agent", "member_id", agent, "'member_id', agent"),
        copy(
            "workspace_membership",
            "member_id",
            agent,
            "'id', gen_random_uuid(), 'member_id', agent"
        ),
        copy("agent_profile", "agent_member_id", agent, "'agent_member_id', agent"),
        copy(
            "hosted_agent_connection",
            "id",
            connection,
            "'id', connection, 'agent_member_id', agent, 'active_token_id', token"
        ),
        copy(
            "token",
            "hosted_connection_id",
            connection,
            "'id', token, 'actor_member_id', agent, 'hosted_connection_id', connection, \
             'token_hash', '\\x' || md5(token::text) || md5(agent::text)"
        ),
    ).replace("twin WHERE", "wake_twin_8092 twin WHERE"))
    .await;
    let twins: Vec<Uuid> = sqlx::query_scalar("SELECT connection FROM wake_twin_8092")
        .fetch_all(&w.su)
        .await
        .unwrap();
    run(&w.su, "DROP TABLE wake_twin_8092").await;
    let mut paths = Vec::new();
    for twin in twins {
        let path = wake_keys().mint(w.ws).unwrap().path();
        let raw = path.strip_prefix("/v1/agent-wake?k=").unwrap();
        sqlx::query(
            "INSERT INTO hosted_agent_wake_address (workspace_id, connection_id, address_hash, made_via) \
             VALUES ($1, $2, $3, 'tool')",
        )
        .bind(w.ws)
        .bind(twin)
        .bind(wake_keys().open(raw).unwrap().hash.as_slice())
        .execute(&w.su)
        .await
        .unwrap();
        paths.push(path);
    }
    let other = World::boot().await;
    let b = other.at(&w.base).seated().await;

    // Somebody holds the rows of the two hundred, so a look at one of them stays with the database for as long as it may.
    let mut hold = w.su.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM hosted_agent_wake_address WHERE workspace_id = $1 FOR UPDATE")
        .bind(w.ws)
        .fetch_all(&mut *hold)
        .await
        .unwrap();
    let at_most_one = || async {
        let held = waiting(&w.su, "hosted_agent_wake_address").await;
        assert!(held <= 1, "{held} connections for one workspace");
    };
    let meanwhile = async {
        until_waiting(&w.su, "hosted_agent_wake_address").await;
        // While all of them come in, and before anybody has given up.
        for _ in 0..20 {
            at_most_one().await;
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        for _ in 0..10 {
            let look = w.look(&b.path).await;
            assert_eq!(look.0, 200, "the other workspace: {look:?}");
            let said = w.say(&w.admin, w.channel, None, "여기는 그대로예요").await;
            assert_eq!(said.0, 201);
            at_most_one().await;
        }
    };
    let (answers, ()) = tokio::join!(w.crowd(&paths), meanwhile);
    assert_eq!(answers.len(), 200);
    for answer in answers {
        assert_eq!(
            (answer.status, answer.header("retry-after")),
            (503, Some("5"))
        );
    }
    hold.rollback().await.unwrap();
    // Positive control: each of them is an address like any other.
    tokio::time::sleep(Duration::from_secs(5)).await;
    for path in paths.iter().step_by(40) {
        assert!(w.value(path).await.is_some());
    }
}

/// WK4. "3초 안에 또 읽으면 방금 한 답을 그대로 줘요. 끝난 주소의 `410`도 서버가 기억해서 DB를 읽지 않아요."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_answer_is_given_again_for_three_seconds_and_an_ended_one_for_good() {
    let _guard = test_lock().await;
    let (w, pools) = World::awake().await;
    let as_it_ships = state(momo_app_pool().await, unlimited(), true, true)
        .with_agent_wake(pools.door.clone(), None);
    let base = w.also(as_it_ships).await;
    let look = |path: &str| {
        let path = path.to_string();
        let (w, base) = (&w, &base);
        async move { w.look_through(base, &path).await }
    };
    let past_the_memory = || tokio::time::sleep(Duration::from_millis(3_200));
    let (a, b) = (w.seated().await, w.seated().await);
    // Asked again it says the same without the database, and only what was asked before. On a machine so busy that the three
    // seconds went by meanwhile, once more.
    for tries in 1.. {
        let asked = Instant::now();
        let first = w.ask_door(&base, Method::GET, &a.path, None).await;
        let held = take_all(&pools.door).await;
        let again = w.ask_door(&base, Method::GET, &a.path, None).await;
        let in_time = asked.elapsed() < Duration::from_secs(3);
        if first.status == 200 && in_time {
            assert_eq!(again, first);
            let other = w.ask_door(&base, Method::GET, &b.path, None).await;
            assert_eq!(other.status, 503);
            break;
        }
        assert!(tries < 10, "never within three seconds");
        drop(held);
        past_the_memory().await;
    }

    // Ended, it says so within three seconds, and from then on without the database.
    assert_eq!(look(&a.path).await.0, 200);
    assert_eq!(w.end_address(&w.admin.token, a.made.connection).await, 204);
    past_the_memory().await;
    assert_eq!(look(&a.path).await, over(false));
    let held = take_all(&pools.door).await;
    past_the_memory().await;
    let still = w.ask_door(&base, Method::GET, &a.path, None).await;
    assert_eq!(still.status, 410);
    drop(held);

    // A credential that is not good now may be good again: that is asked again like everything else.
    let suspended = |yes: bool| {
        let status = if yes { "suspended" } else { "active" };
        let sql = format!(
            "UPDATE member SET status = '{status}' WHERE id = '{}'",
            b.made.agent
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    suspended(true).await;
    assert_eq!(look(&b.path).await, over(true));
    suspended(false).await;
    past_the_memory().await;
    assert_eq!(look(&b.path).await.0, 200);
}

/// WK2 · WK5. "`detected`가 되어도 주소가 살아 있음."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_address_comes_with_the_code_and_lives_through_the_first_connection() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let made = w.invite().await;
    let (credential, path) = w.redeemed(&made).await;
    let expected = format!("/v1/agent-wake?k=momo_wake_v1.{}.", w.ws);
    assert!(path.starts_with(&expected), "{path}");
    assert_eq!(w.addresses(&made).await, "invite:-");
    // The code was exchanged and nobody has come in: the address answers, and there is nothing to wake for. An agent is paused
    // until it comes in, and that is not the only thing that says so.
    assert_eq!(w.value(&path).await, None);
    let paused = |yes: bool| {
        let sql = format!(
            "UPDATE agent_profile SET paused = {yes} WHERE agent_member_id = '{}'",
            made.agent
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    paused(false).await;
    assert_eq!(w.value(&path).await, None);
    paused(true).await;
    assert_eq!(w.connect(&credential).await.0, 200);
    let first = w.value(&path).await.expect("the first check");
    assert_eq!(w.value(&path).await, Some(first));
    assert_eq!(w.addresses(&made).await, "invite:-");

    // Of what a connection can become, `detected` is on the way in, and the others are its end. One that is
    // `disconnected` was `cleanup_pending` before.
    for (becomes, ends) in [
        ("detected", false),
        ("expired", true),
        ("cleanup_pending", true),
    ] {
        let mut tx = w.su.begin().await.unwrap();
        sqlx::query("UPDATE hosted_agent_connection SET status = $2 WHERE id = $1")
            .bind(made.connection)
            .bind(becomes)
            .execute(&mut *tx)
            .await
            .unwrap();
        let why: Option<String> = sqlx::query_scalar(
            "SELECT end_reason FROM hosted_agent_wake_address WHERE connection_id = $1",
        )
        .bind(made.connection)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert_eq!(why.as_deref(), ends.then_some("connection"), "{becomes}");
        tx.rollback().await.unwrap();
    }

    // The server's secret changes. The one before it still opens its addresses, for as long as the operator leaves it there.
    let after = "the-server-secret-after-this-one-8092";
    let on_the_new_secret = || async {
        AppState::new(
            momo_app_pool().await,
            after.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
    };
    let door = momo_app_pool_with_max(WAKE_DOOR_CONNECTIONS).await;
    let during = on_the_new_secret().await;
    let during = during.with_agent_wake(door.clone(), Some(TEST_JWT_SECRET));
    let during = w.also(during).await;
    assert_eq!(w.look_through(&during, &path).await.0, 200);
    let later = on_the_new_secret().await.with_agent_wake(door, None);
    let later = w.also(later).await;
    assert_eq!(w.look_through(&later, &path).await.0, 404);
}

/// WK4. "코드를 쓰고 안 들어온 뒤 새로 복사한 초대로 들어오면 첫 주소 `410`, 둘째 `200`."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_invite_that_ended_before_entry_takes_its_address_with_it() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let made = w.invite().await;
    let (_, first) = w.redeemed(&made).await;
    assert_eq!(w.value(&first).await, None);
    let (status, _, renewed) = w
        .post(&w.admin.token, &format!("/agent-invites/{}/renew", made.id))
        .await;
    assert_eq!(status, 201, "{renewed}");
    assert_eq!(w.look(&first).await, over(true));
    let copied = Made {
        id: uuid(&renewed["invite"]["id"]),
        code: renewed["code"].as_str().unwrap().to_string(),
        ..made.clone()
    };
    assert_eq!(uuid(&renewed["invite"]["connectionId"]), made.connection);
    let (credential, second) = w.redeemed(&copied).await;
    assert_ne!(first, second);
    assert_eq!(w.look(&first).await, over(true));
    assert_eq!(w.value(&second).await, None);
    assert_eq!(w.connect(&credential).await.0, 200);
    assert!(w.value(&second).await.is_some());
    assert_eq!(w.look(&first).await, over(true));
    assert_eq!(w.addresses(&made).await, "invite:connection invite:-");

    let cancelled = w.invite().await;
    let (_, path) = w.redeemed(&cancelled).await;
    let cancel = format!("/agent-invites/{}/cancel", cancelled.id);
    assert_eq!(w.post(&w.admin.token, &cancel).await.0, 200);
    assert_eq!(w.look(&path).await, over(true));
    // Nothing has come by to clear up what is past its ten minutes, and it is over all the same.
    let late = w.invite().await;
    let (_, path) = w.redeemed(&late).await;
    w.age(&late, "11 minutes").await;
    assert_eq!(w.look(&path).await, over(true));
}

/// WK1 · WK4. "멈춤 · `agent:runs:callback` 없음은 `null`", and none of them ends the address.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nothing_wakes_an_agent_that_is_stopped_or_may_not_answer() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated().await;
    w.call_agent(&a, "이거 봐 주세요").await;
    let value = w.value(&a.path).await;
    assert!(value.is_some());
    let (agent, connection) = (a.made.agent, a.made.connection);
    let without = "array_remove(scopes, 'agent:runs:callback')";
    let with = "array_append(scopes, 'agent:runs:callback')";
    let approved = |change: &str| {
        let change = change.replace("scopes", "approved_scopes");
        format!("UPDATE hosted_agent_connection SET approved_scopes = {change} WHERE id = '{connection}'")
    };
    let held = |change: &str| {
        format!("UPDATE token SET scopes = {change} WHERE hosted_connection_id = '{connection}'")
    };
    let paused = |yes: bool| {
        format!("UPDATE agent_profile SET paused = {yes} WHERE agent_member_id = '{agent}'")
    };
    for (why, stop, go_on) in [
        ("paused", paused(true), paused(false)),
        ("not in the credential", held(without), held(with)),
        ("not approved", approved(without), approved(with)),
    ] {
        w.force(&stop).await;
        assert_eq!(w.value(&a.path).await, None, "{why}");
        w.force(&go_on).await;
        assert_eq!(w.value(&a.path).await, value, "{why}, and no more");
    }
    let owner = w.person("owner").await;
    let archive = |verb: &str| {
        let path = format!("/agents/{agent}/{verb}");
        let (w, token) = (&w, owner.token.clone());
        async move { w.post(&token, &path).await.0 }
    };
    assert_eq!(archive("archive").await, 200);
    assert_eq!(w.value(&a.path).await, None, "archived");
    assert_eq!(archive("restore").await, 200);
    assert!(
        w.value(&a.path).await.is_some(),
        "the first check still waits"
    );
    assert_eq!(w.addresses(&a.made).await, "invite:-");
}

/// WK2. The four reasons as the database has them. A request of the agent leaves it alone for a minute (`answers`), which is
/// moved on by hand here, as is what it was told.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn each_reason_is_read_from_what_waits_now() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated_with_everything().await;
    let mut path = a.path.clone();
    let mut seen: Vec<String> = Vec::new();
    let address = |change: &str| {
        let sql = format!(
            "UPDATE hosted_agent_wake_address SET {change} WHERE connection_id = '{}' AND ended_at IS NULL",
            a.made.connection
        );
        let w = &w;
        async move { run(&w.su, &sql).await }
    };
    macro_rules! wakes {
        ($why:expr) => {{
            let value = w
                .value(&path)
                .await
                .unwrap_or_else(|| panic!("{}: null", $why));
            assert!(!seen.contains(&value), "{}: a value it has seen", $why);
            assert_eq!(w.value(&path).await.as_ref(), Some(&value));
            seen.push(value);
        }};
    }
    macro_rules! rests {
        ($why:expr) => {
            assert_eq!(w.value(&path).await, None, "{}", $why)
        };
    }

    wakes!("the first check");
    address("confirmed_at = clock_timestamp()").await;
    rests!("confirmed, and nothing waits");
    let a_minute_later = || address("quiet_until = clock_timestamp()");

    w.call_agent(&a, "하나 해 주세요").await;
    wakes!("a call");
    w.start(&a).await;
    a_minute_later().await;
    rests!("taken");
    w.force(&format!(
        "UPDATE outbox SET lease_acquired_at = now() - interval '30 minutes', lease_expires_at = now() \
          WHERE workspace_id = '{}' AND kind = 'agent_job' AND lease_owner IS NOT NULL",
        w.ws
    ))
    .await;
    wakes!("the lease ran out");
    let put_back = |lease: String| {
        let (w, a) = (&w, &a);
        async move {
            let handle = json!({"leaseHandle": lease});
            w.tool(&a.credential, "oort_job_release", handle).await
        }
    };
    let lease = w.start(&a).await;
    a_minute_later().await;
    rests!("taken again");
    put_back(lease).await;
    wakes!("put back");
    let lease = w.start(&a).await;
    put_back(lease).await;
    a_minute_later().await;
    rests!("let go for the third time");

    // It is still there for whoever comes: the agent takes it, and proposes something in it.
    let lease = w.start(&a).await;
    let ask = json!({"handle": lease, "actionId": "invite.create", "args": {"role": "member"}});
    let proposed = w.tool(&a.credential, "oort_action_propose", ask).await;
    let approval = find(&proposed, "approvalId").unwrap_or_else(|| panic!("{proposed}"));
    a_minute_later().await;
    rests!("nobody has decided");
    let decision =
        json!({"approval_id": approval, "approve": true, "client_decision_id": Uuid::new_v4()});
    let decide = format!("/approvals/{approval}/decision");
    let decided = w
        .call(Method::POST, &w.admin.token, &decide, Some(decision))
        .await;
    assert_eq!(decided.0, 200, "{}", decided.2);
    wakes!("a person decided what it proposed");
    // Only a connection that reads the conversation learns more by waking.
    let reads = |change: &str| {
        let sql = format!(
            "UPDATE token SET scopes = {change} WHERE hosted_connection_id = '{}'",
            a.made.connection
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    reads("array_remove(scopes, 'messages:read')").await;
    rests!("it may not read what came of it");
    reads("array_append(scopes, 'messages:read')").await;
    assert_eq!(w.value(&path).await.as_ref(), seen.last());
    let day_old = |sign: char| {
        let sql = format!(
            "UPDATE approval SET decided_at = decided_at {sign} interval '24 hours' WHERE id = '{approval}'"
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    day_old('-').await;
    rests!("a day ago");
    day_old('+').await;
    assert_eq!(w.value(&path).await.as_ref(), seen.last());
    address(&format!(
        "told_decision_at = (SELECT decided_at FROM approval WHERE id = '{approval}')"
    ))
    .await;
    rests!("it was told");
    // Nor is it told again at its next address.
    path = w.set_up(&a.credential).await.expect("another address");
    wakes!("the first check of the other address");
    address("confirmed_at = clock_timestamp()").await;
    rests!("it was told at the address before");

    // What the agent could not take does not wake it, and what was put off waits for its minute.
    w.call_agent(&a, "둘 해 주세요").await;
    address("quiet_until = clock_timestamp() + interval '1 minute'").await;
    rests!("at work");
    address("quiet_until = clock_timestamp()").await;
    wakes!("a call after the pause");
    run(
        &w.su,
        &format!(
            "UPDATE channel SET archived_at = now() WHERE id = '{}'",
            w.channel
        ),
    )
    .await;
    rests!("in a channel that was put away");
}

/// WK4. "동시에 두 번 만들어도 산 주소 하나이고 오류 0."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn two_at_once_leave_one_address_and_no_error() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated().await;
    for before in ["invite:-", "invite:remade tool:remade tool:-"] {
        assert_eq!(w.addresses(&a.made).await, before);
        // A call is proved, with the connection to itself, before it looks whether its tool is there. Both are stopped at that
        // look, and then at the connection: so they really meet where the address is made.
        let until_both_wait = |statement: &'static str| {
            let su = &w.su;
            async move {
                for _ in 0..400 {
                    if waiting(su, statement).await == 2 {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                panic!("two came to wait in {statement}");
            }
        };
        let mut looking = w.su.begin().await.unwrap();
        sqlx::query("LOCK TABLE hosted_agent_doorbell IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *looking)
            .await
            .unwrap();
        let call = || {
            let (w, credential) = (w.at(&w.base), a.credential.clone());
            tokio::spawn(async move { w.set_up(&credential).await })
        };
        let (one, two) = (call(), call());
        until_both_wait("hosted_agent_doorbell").await;
        let mut making = w.su.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM hosted_agent_connection WHERE id = $1 FOR UPDATE")
            .bind(a.made.connection)
            .execute(&mut *making)
            .await
            .unwrap();
        looking.rollback().await.unwrap();
        until_both_wait("FOR NO KEY UPDATE").await;
        making.rollback().await.unwrap();
        let (one, two) = (one.await.unwrap(), two.await.unwrap());
        let mut looks = [
            w.look(&one.expect("one")).await,
            w.look(&two.expect("two")).await,
        ];
        looks.sort_by_key(|look| look.0);
        assert_eq!((looks[0].0, &looks[1]), (200, &over(false)));
        assert!(looks[0].1["v"].is_string());
        assert_eq!(w.look(&a.path).await, over(false));
        assert_eq!(
            w.count(&format!(
                "SELECT count(*) FROM hosted_agent_wake_address WHERE connection_id = '{}' AND ended_at IS NULL",
                a.made.connection
            ))
            .await,
            1
        );
    }
    let audits = |what: &str| {
        let sql = format!(
            "SELECT count(*) FROM audit_log WHERE action = 'hosted_agent.wake_address.{what}' AND target_id = '{}'",
            a.made.connection
        );
        let w = &w;
        async move { w.count(&sql).await }
    };
    assert_eq!((audits("made").await, audits("ended").await), (5, 4));
}

/// WK1 · WK4. "끊기 · 주인 떠남의 바로 뒤에 `410`과 맞는 `connectionEnded`."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_address_says_whether_its_connection_ended_too() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let owner = w.person("owner").await;

    let a = w.seated().await;
    assert_eq!(w.look(&a.path).await.0, 200);
    let disconnect = format!("/hosted-agent-connections/{}/disconnect", a.made.connection);
    assert_eq!(w.post(&w.admin.token, &disconnect).await.0, 200);
    assert_eq!(w.look(&a.path).await, over(true));
    assert_eq!(w.addresses(&a.made).await, "invite:connection");

    for how in ["suspend", "remove", "leave workspace"] {
        let a = w.seated().await;
        let whose = w.person("member").await;
        w.make_personal(&a.made, &whose).await;
        assert_eq!(w.look(&a.path).await.0, 200, "{how}");
        lose_inviter(&w, &owner, &whose, how).await;
        assert_eq!(w.look(&a.path).await, over(true), "{how}");
        assert_eq!(w.addresses(&a.made).await, "invite:connection", "{how}");
    }

    // The credential is gone and nobody has settled the connection yet: the row lives, and the answer is the same.
    let a = w.seated().await;
    let token = |change: &str| {
        let sql = format!(
            "UPDATE token SET {change} WHERE hosted_connection_id = '{}'",
            a.made.connection
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    token("revoked_at = now()").await;
    assert_eq!(w.look(&a.path).await, over(true));
    assert_eq!(w.addresses(&a.made).await, "invite:-");
    token("revoked_at = NULL").await;
    assert_eq!(w.look(&a.path).await.0, 200);
    // So is one whose agent was suspended, or put out.
    let suspend = format!("/members/{}/suspend", a.made.agent);
    assert_eq!(w.post(&owner.token, &suspend).await.0, 200);
    assert_eq!(w.look(&a.path).await, over(true));

    // Only the address ended.
    let a = w.seated().await;
    let again = w.set_up(&a.credential).await.expect("another address");
    assert_eq!(w.look(&a.path).await, over(false));
    assert_eq!(w.look(&again).await.0, 200);
    assert_eq!(w.end_address(&w.admin.token, a.made.connection).await, 204);
    assert_eq!(w.look(&again).await, over(false));
    assert_eq!(
        w.connect(&a.credential).await.0,
        200,
        "the connection stands"
    );
    // And when the connection ends after it, that address still tells only its own end.
    let disconnect = format!("/hosted-agent-connections/{}/disconnect", a.made.connection);
    assert_eq!(w.post(&w.admin.token, &disconnect).await.0, 200);
    assert_eq!(w.look(&again).await, over(false));
    assert_eq!(w.addresses(&a.made).await, "invite:remade tool:person");
    // Over is over: not even the owner of the table brings a row back.
    let back = format!(
        "UPDATE hosted_agent_wake_address SET ended_at = NULL, end_reason = NULL WHERE connection_id = '{}'",
        a.made.connection
    );
    let refused = sqlx::query(&back).execute(&w.su).await.unwrap_err();
    assert!(refused.to_string().contains("cannot change"), "{refused}");
}

/// WK4. "연결마다 24시간에 다섯 번까지이고, 넘으면 도구만 거절되고 지금 주소는 살아요."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn five_addresses_a_day_and_the_last_one_lives() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated().await;
    let mut path = a.path.clone();
    for _ in 0..5 {
        let next = w.set_up(&a.credential).await.expect("one of five");
        assert_eq!(w.look(&path).await, over(false));
        path = next;
    }
    let trouble = format!(
        "SELECT count(*) FROM hosted_agent_liveness l WHERE l.agent_member_id = '{}' \
            AND l.last_tool_error_at IS NOT NULL",
        a.made.agent
    );
    let before = w.addresses(&a.made).await;
    for _ in 0..2 {
        let refused = w.set_up(&a.credential).await.expect_err("the sixth");
        assert_eq!(refused["error"]["code"], -32005, "{refused}");
    }
    assert_eq!(w.addresses(&a.made).await, before);
    assert_eq!(w.look(&path).await.0, 200);
    assert_eq!(w.count(&trouble).await, 0, "the door did its job");
    // The day moves on.
    w.force(&format!(
        "UPDATE hosted_agent_wake_address SET created_at = created_at - interval '24 hours' \
          WHERE connection_id = '{}'",
        a.made.connection
    ))
    .await;
    w.set_up(&a.credential).await.expect("the next day");
    assert_eq!(w.look(&path).await, over(false));
}

/// WK4 · 「저장 · 스위치 · 되돌리기」. "사람이 주소를 끝내는 길은 꺼져 있어도 돼요."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_manages_the_connection_ends_its_address() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let (owner, member) = (w.person("owner").await, w.person("member").await);
    let (guest, channel_admin) = (w.person("guest").await, w.person("member").await);
    seat(&w.su, w.ws, w.channel, member.id, "member").await;
    seat(&w.su, w.ws, w.channel, channel_admin.id, "admin").await;
    let elsewhere = World::boot().await.admin;
    let a = w.seated().await;
    let connection = a.made.connection;
    for (who, token, status) in [
        ("a member", member.token.as_str(), 403),
        (
            "the channel's administrator",
            channel_admin.token.as_str(),
            403,
        ),
        ("a guest", guest.token.as_str(), 403),
        (
            "another workspace's administrator",
            elsewhere.token.as_str(),
            403,
        ),
        ("the agent itself", a.credential.as_str(), 403),
        ("nobody", "nonsense", 401),
    ] {
        assert_eq!(w.end_address(token, connection).await, status, "{who}");
    }
    // Making one is the agent's alone: no person gets past its door.
    for person in [&w.admin, &owner, &member] {
        let call = ("oort_wake_setup", json!({}));
        let (status, _, _) = w.port(&person.token, "tools/call", Some(call)).await;
        assert_eq!(status, 401);
    }
    // The permission table says so of all seven (ADR-0229 R129).
    let table = include_str!("../../../../../docs/api/permission-matrix.golden.json");
    let table: Value = serde_json::from_str(table).expect("the permission table");
    let mut rows = table["rows"].as_array().expect("rows").iter();
    let row = rows.find(|row| row["id"] == "R129").expect("R129");
    assert_eq!(
        row["roles"],
        json!({"workspace_admin": "◐", "channel_admin": "×", "member": "×", "guest": "×",
               "owner": "◐", "self_agent": "◐", "operator": "×"})
    );
    assert_eq!(w.end_address(&w.admin.token, Uuid::new_v4()).await, 404);
    assert_eq!(w.look(&a.path).await.0, 200);
    let audits = format!(
        "SELECT count(*) FROM audit_log WHERE action = 'hosted_agent.wake_address.ended' AND target_id = '{connection}' \
            AND actor_member_id = '{}' AND detail->>'reason' = 'person'",
        w.admin.id
    );
    for _ in 0..2 {
        assert_eq!(w.end_address(&w.admin.token, connection).await, 204);
        assert_eq!(w.look(&a.path).await, over(false));
        assert_eq!(w.count(&audits).await, 1, "once is once");
    }

    // Somebody's own agent is theirs alone.
    let a = w.seated().await;
    w.make_personal(&a.made, &member).await;
    for who in [&w.admin, &owner] {
        let status = w.end_address(&who.token, a.made.connection).await;
        assert!([403, 404].contains(&status), "{status}");
    }
    assert_eq!(w.look(&a.path).await.0, 200);
    assert_eq!(w.end_address(&member.token, a.made.connection).await, 204);
    assert_eq!(w.look(&a.path).await, over(false));

    // On a server whose door is shut, too.
    let a = w.seated().await;
    let off = w
        .also(state(momo_app_pool().await, unlimited(), true, true))
        .await;
    let path = format!(
        "{off}/v1/workspaces/{}/hosted-agent-connections/{}/wake-address",
        w.ws, a.made.connection
    );
    let ended = w.http.delete(path).bearer_auth(&w.admin.token);
    assert_eq!(answer(ended).await.0, 204);
    assert_eq!(w.look(&a.path).await, over(false));
}

/// ADR-0229 R129 at the doors: making an address, ending it and seeing when it was last looked at, for each of the seven, and
/// for whoever may, with one condition missing at a time. How often it is made is counted in
/// `five_addresses_a_day_and_the_last_one_lives`, and that ending goes on while the switch is off is in the test before this one.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn r129_wake_address_matrix() {
    let _guard = test_lock().await;
    let (w, pools) = World::awake().await;
    let table = include_str!("../../../../../docs/api/permission-matrix.golden.json");
    let table: Value = serde_json::from_str(table).expect("the permission table");
    let mut rows = table["rows"].as_array().expect("rows").iter();
    let row = rows.find(|row| row["id"] == "R129").expect("R129");
    let (member, guest) = (w.person("member").await, w.person("guest").await);
    let (channel_admin, owner) = (w.person("member").await, w.person("member").await);
    seat(&w.su, w.ws, w.channel, member.id, "member").await;
    seat(&w.su, w.ws, w.channel, channel_admin.id, "admin").await;
    // Whoever runs the installation, from a workspace of their own.
    let elsewhere = World::boot().await;
    let (id, email) = seed_human(&w.su, elsewhere.ws, "owner").await;
    let run_by_them = SettingsConfig {
        platform_admin_emails: vec![email.clone()],
        ..SettingsConfig::default()
    };
    let run_by_them =
        state(momo_app_pool().await, unlimited(), true, true).with_settings(run_by_them);
    let base = w
        .also(with_door(run_by_them, pools.door.clone(), Duration::ZERO))
        .await;
    let w = w.at(&base);
    let token = common::login(&w.http, &w.base, elsewhere.ws, &email).await;
    let operator = Person { id, token };
    let default_key = w.http.get(format!("{base}/v1/provider/link"));
    let default_key = answer(default_key.bearer_auth(&operator.token)).await;
    assert_eq!(default_key.0, 200, "they do run it: {}", default_key.2);

    // `team` is the team's, `own` is the owner's.
    let (team, own) = (w.seated().await, w.seated().await);
    w.make_personal(&own.made, &owner).await;
    for a in [&team, &own] {
        assert_eq!(w.look(&a.path).await.0, 200);
    }
    // What `token` reads of the connection: when it was last looked at, or the refusal.
    let sees = |token: &str, connection: Uuid| {
        let (w, token) = (&w, token.to_string());
        async move {
            let path = format!("/hosted-agent-connections/{connection}");
            let (status, _, body) = w.get(&token, &path).await;
            if status == 200 {
                let look = &body["connection"]["liveness"]["wake"]["lastLookAtMs"];
                assert!(look.is_i64(), "{body}");
            } else {
                assert!(!body.to_string().contains("lastLook"), "{body}");
            }
            // Nor is it in the list of whoever may not read this one.
            let (listed, _, page) = w.get(&token, "/hosted-agent-connections").await;
            let mut all = page["connections"].as_array().into_iter().flatten();
            let mine = all.find(|one| one["id"] == json!(connection.to_string()));
            assert_eq!(listed == 200 && mine.is_some(), status == 200, "{page}");
            status
        }
    };
    let makes = |token: &str| {
        let (w, token) = (&w, token.to_string());
        async move { w.set_up(&token).await.is_ok() }
    };
    let mut asked = 0;
    for (role, token) in [
        ("workspace_admin", &w.admin.token),
        ("channel_admin", &channel_admin.token),
        ("member", &member.token),
        ("guest", &guest.token),
        ("owner", &owner.token),
        ("self_agent", &team.credential),
        ("operator", &operator.token),
    ] {
        // Theirs alone: the team's connection for an administrator, their own one for the owner, the address for the agent.
        let (of_team, of_own) = (role == "workspace_admin", role == "owner");
        assert_eq!(makes(token).await, role == "self_agent", "{role} makes");
        let again = makes(&team.credential).await && makes(&own.credential).await;
        assert!(again, "the agents do, whoever asked before");
        for (whose, may) in [(&team, of_team), (&own, of_own)] {
            let connection = whose.made.connection;
            assert_eq!(sees(token, connection).await == 200, may, "{role} sees");
            let ended = w.end_address(token, connection).await;
            assert_eq!(ended == 204, may, "{role} ends: {ended}");
            assert!(may || [403, 404].contains(&ended), "{role} ends: {ended}");
        }
        let allowed = of_team || of_own || role == "self_agent";
        assert_eq!(
            row["roles"][role],
            if allowed { "◐" } else { "×" },
            "{role}"
        );
        // One of a day's five each time, and there are seven of them.
        w.force("UPDATE hosted_agent_wake_address SET created_at = created_at - interval '1 day'")
            .await;
        asked += 1;
    }
    assert_eq!(asked, 7);

    // Making it, with one of the conditions missing.
    let a = &team;
    let connection = a.made.connection;
    let scopes = |change: &str| {
        let sql = format!(
            "UPDATE hosted_agent_connection SET approved_scopes = {change} WHERE id = '{connection}'"
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    for scope in ["agent:jobs:read", "agent:runs:callback"] {
        scopes(&format!("array_remove(approved_scopes, '{scope}')")).await;
        assert!(!makes(&a.credential).await, "without {scope}");
        scopes(&format!("array_append(approved_scopes, '{scope}')")).await;
        assert!(makes(&a.credential).await);
    }
    w.force(&format!(
        "INSERT INTO hosted_agent_doorbell (workspace_id, connection_id, url, secret_sealed, secret_masked, registered_by) \
         VALUES ('{}', '{connection}', 'https://hook.example/doorbell', decode(repeat('00', 32), 'hex'), '****1234', '{}')",
        w.ws, w.admin.id
    ))
    .await;
    assert!(!makes(&a.credential).await, "a doorbell rings for it");
    w.force(&format!(
        "DELETE FROM hosted_agent_doorbell WHERE connection_id = '{connection}'"
    ))
    .await;
    assert!(makes(&a.credential).await);
    let shut = state(momo_app_pool().await, unlimited(), true, true);
    let shut = w.at(&w.also(shut).await);
    assert!(
        shut.set_up(&a.credential).await.is_err(),
        "the switch is off"
    );
}

fn names(tools: &[Value]) -> Vec<&str> {
    let mut names: Vec<&str> = tools
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    names.sort_unstable();
    names
}

/// WK5. "도구 목록은 닫힌 목록에 하나만 늘어남."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_tool_adds_one_name_to_the_closed_lists() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let five = w.seated().await;
    let tools = w.tool_list(&w.base, &five.credential).await;
    assert_eq!(
        names(&tools),
        [
            "oort_card_suggest",
            "oort_inbox_read",
            "oort_job_release",
            "oort_job_renew",
            "oort_job_start",
            "oort_jobs_claim",
            "oort_message_post",
            "oort_ping",
            "oort_run_complete",
            "oort_run_event",
            "oort_wake_setup",
        ]
    );
    let all = w.seated_with_everything().await;
    let tools = w.tool_list(&w.base, &all.credential).await;
    assert_eq!(
        names(&tools),
        [
            "oort_action_claim_secret",
            "oort_action_initiate",
            "oort_action_propose",
            "oort_card_suggest",
            "oort_conversation_read",
            "oort_expression_assemble",
            "oort_inbox_read",
            "oort_job_release",
            "oort_job_renew",
            "oort_job_start",
            "oort_jobs_claim",
            "oort_message_post",
            "oort_ping",
            "oort_run_complete",
            "oort_run_event",
            "oort_wake_setup",
        ]
    );
    // It is there for a connection that may take a job and answer it.
    w.force(&format!(
        "UPDATE token SET scopes = array_remove(scopes, 'agent:runs:callback') WHERE hosted_connection_id = '{}'",
        five.made.connection
    ))
    .await;
    let tools = w.tool_list(&w.base, &five.credential).await;
    assert!(!names(&tools).contains(&"oort_wake_setup"), "{tools:?}");
    let refused = w.set_up(&five.credential).await.expect_err("not its tool");
    assert_eq!(refused["error"]["message"], "unknown tool");
    assert_eq!(
        w.look(&five.path).await.0,
        200,
        "what it has is still there"
    );
}

/// "스위치가 꺼진 서버의 답은 바이트까지 지금과 같아요(초대 답 · 도구 목록 · 401 · 404)."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_server_with_the_switch_off_answers_as_before() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let shut = state(momo_app_pool().await, unlimited(), true, true);
    let shut = w.at(&w.also(shut).await);
    let made = shut.invite().await;
    let (status, _, body) = shut.redeem(&made).await;
    assert_eq!(status, 200, "{body}");
    let redeemed: Value = serde_json::from_str(&body).unwrap();
    let before = [
        "agentPortPath",
        "channelId",
        "connectBeforeMs",
        "credential",
        "tokenType",
    ];
    assert_eq!(keys(&redeemed), before);
    // The words are in the order they were in.
    let mut at = 0;
    for key in [
        "credential",
        "tokenType",
        "agentPortPath",
        "channelId",
        "connectBeforeMs",
    ] {
        let found = body.find(&format!("\"{key}\":")).expect(key);
        assert!(found >= at, "{key}");
        at = found;
    }
    let rows = "SELECT count(*) FROM hosted_agent_wake_address";
    assert_eq!(
        w.count(rows).await,
        w.count(&format!(
            "{rows} WHERE connection_id <> '{}'",
            made.connection
        ))
        .await
    );
    let credential = redeemed["credential"].as_str().unwrap();
    assert_eq!(shut.connect(credential).await.0, 200);

    // The tools are the ones of the open door without its one, word for word and in the same order.
    let mut open = w.tool_list(&w.base, credential).await;
    let listed = w.tool_list(&shut.base, credential).await;
    assert!(!names(&listed).contains(&"oort_wake_setup"));
    open.retain(|tool| tool["name"] != "oort_wake_setup");
    assert_eq!(json!(open).to_string(), json!(listed).to_string());
    // Called all the same, it is a name like any other that does not exist.
    let call = |name: &'static str| shut.port(credential, "tools/call", Some((name, json!({}))));
    let (named, other) = (call("oort_wake_setup").await, call("oort_no_such").await);
    assert_eq!((named.0, &named.2["error"]), (other.0, &other.2["error"]));
    assert_eq!(named.2["error"]["message"], "unknown tool");
    assert_eq!(shut.port("nonsense", "tools/list", None).await.0, 401);

    let page = |base: String| {
        let request = w.http.get(format!("{base}/v1/agent-invites/{}", made.id));
        async move { request.send().await.unwrap().text().await.unwrap() }
    };
    assert_eq!(page(w.base.clone()).await, page(shut.base.clone()).await);
}

/// WK4, and the limits of the task: the address is in no log, metric, audit row, error or copy. The looks go out over a bare
/// socket, so that the only lines about them are the server's.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn no_table_or_log_keeps_an_address() {
    let _guard = test_lock().await;
    let logs = capture_logs();
    let (w, pools) = World::awake().await;
    let host = w.base.strip_prefix("http://").unwrap().to_string();
    // On a machine that is busy a look may be told to look again, and does.
    let look = |path: String, expected: u16| {
        let host = host.clone();
        async move {
            let ask = format!("GET {path} HTTP/1.1\r\nhost: {host}\r\nconnection: close\r\n\r\n");
            let mut status = 0;
            for _ in 0..5 {
                let mut socket = tokio::net::TcpStream::connect(&host).await.unwrap();
                socket.write_all(ask.as_bytes()).await.unwrap();
                let mut answer = String::new();
                socket.read_to_string(&mut answer).await.unwrap();
                status = answer.split(' ').nth(1).unwrap().parse().unwrap();
                if status != 503 || expected == 503 {
                    break;
                }
            }
            assert_eq!(status, expected);
        }
    };
    let a = w.seated().await;
    w.call_agent(&a, "안녕하세요").await;
    look(a.path.clone(), 200).await;
    let second = w.set_up(&a.credential).await.expect("the second");
    look(a.path.clone(), 410).await;
    // The door is full, and then its database refuses.
    let held = take_all(&pools.door).await;
    look(second.clone(), 503).await;
    drop(held);
    tokio::time::sleep(Duration::from_secs(3)).await;
    run(
        &w.su,
        "ALTER TABLE hosted_agent_wake_address RENAME TO wake_away_8092",
    )
    .await;
    let broken = tokio::spawn(look(second.clone(), 503)).await;
    run(
        &w.su,
        "ALTER TABLE wake_away_8092 RENAME TO hosted_agent_wake_address",
    )
    .await;
    broken.expect("a 503 when the database refuses");
    // Spoiled.
    let raw = second.strip_prefix("/v1/agent-wake?k=").unwrap();
    look(format!("/v1/agent-wake?k={raw}x"), 404).await;
    let third = w.set_up(&a.credential).await.expect("the third");
    look(third.clone(), 200).await;
    assert_eq!(w.end_address(&w.admin.token, a.made.connection).await, 204);
    look(third.clone(), 410).await;

    let logs = String::from_utf8_lossy(&logs.lock().unwrap()).into_owned();
    assert!(logs.contains("a wake address could not be looked at"));
    let mut parts = Vec::new();
    for path in [&a.path, &second, &third] {
        let raw = path.strip_prefix("/v1/agent-wake?k=").unwrap();
        let hash = wake_keys().open(raw).unwrap().hash;
        let hash: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
        let mut of = raw.rsplit('.');
        parts.push((of.next().unwrap().to_string(), "the key"));
        parts.push((of.next().unwrap().to_string(), "the signature"));
        parts.push((hash, "the hash"));
    }
    let tables: Vec<String> =
        sqlx::query_scalar("SELECT tablename::text FROM pg_tables WHERE schemaname = 'public'")
            .fetch_all(&w.su)
            .await
            .unwrap();
    for (part, what) in &parts {
        let line = logs.lines().find(|line| line.contains(part.as_str()));
        assert_eq!(line, None, "{what} in a log line");
        for table in &tables {
            let sql =
                format!("SELECT count(*) FROM public.{table} t WHERE t::text LIKE '%{part}%'");
            let mine = table == "hosted_agent_wake_address" && *what == "the hash";
            assert_eq!(w.count(&sql).await, i64::from(mine), "{what} in {table}");
        }
    }
}
