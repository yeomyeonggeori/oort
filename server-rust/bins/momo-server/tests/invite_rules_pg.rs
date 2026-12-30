//! The rules of an invite on a real PostgreSQL (ADR-0243 D3 · D12, #4253).
//!
//! People and the agent act through the real router as `momo_app`. The superuser pool seeds, moves time, puts a row
//! where no door would, and counts. Three changes of standing have no route — an owner made an admin, somebody who was
//! let back in, a deleted workspace — and those legs run the crate's own functions in a tenant transaction.
//!
//! | test | what it holds |
//! |---|---|
//! | `an_invite_does_not_come_back_with_its_makers_standing` | acceptance 15: suspended, removed, left, demoted — and back |
//! | `an_owner_made_an_admin_loses_the_invites_for_admins_and_no_other` | acceptance 15: demotion of an owner, the workspace handed over |
//! | `an_admin_makes_no_invite_for_an_admin_by_any_door` | acceptance 16: make, make anew, approve |
//! | `an_admin_invite_is_for_one_person_and_seven_days_whatever_is_written_on_it` | acceptance 16: rows that say more than the limit |
//! | `every_condition_ends_an_invite_at_every_door` | one condition at a time × join, own use, an agent's collecting, the page (acceptance 2) |
//! | `no_door_makes_an_invite_past_the_limits` | make, make anew, propose, approve |
//! | `a_change_of_standing_and_an_invite_never_pass_each_other` | the two at once, both ways round |
//! | `a_door_waits_for_a_change_of_standing_with_no_row_in_its_hand` | the order of the locks |
//! | `the_card_says_what_the_request_said_and_an_old_row_answers_as_it_did` | acceptance 5, the shapes of the answers |
//! | `a_persons_invite_is_in_no_copy_of_its_message_in_any_shape` | acceptance 6: every shape × every place, and what else a connection reads: props, topics, work |
//! | `every_answer_about_work_a_connection_gets_is_without_a_code` | I-6: make, report, read, list, close |
//! | `an_invite_address_is_not_read_for_a_card` | acceptance 17 |
//!
//!   `cargo test -p momo-server --test invite_rules_pg -- --ignored --test-threads=1`

mod common;

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_auth::WorkspaceRole;
use momo_db::{sqlx, with_tenant_tx, DbError, PgPool};
use momo_server::config::{AgentPortConfig, RateLimitConfig};
use momo_server::AppState;
use momo_settings::{InviteEnd, InviteKey, InviteUnusable};
use momo_test_support::{
    ensure_schema_and_roles, invite_placeholder, invite_shapes_of, made_up_code, momo_app_pool,
    shows_code, superuser_pool, test_lock,
};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

const MCP: &str = "2026-07-28";
const DAY_MS: i64 = 86_400_000;
const SCOPES: &str =
    "ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write',\
    'agent:jobs:read','agent:runs:callback','workspace:propose']::text[]";

type Answer = (u16, Value);

struct Person {
    id: Uuid,
    email: String,
    token: String,
}

/// An outside agent that may read, answer and propose.
struct Agent {
    id: Uuid,
    handle: String,
    bearer: String,
}

/// An invite and the code its maker was shown.
#[derive(Clone, Debug)]
struct Made {
    id: Uuid,
    code: String,
}

/// A proposal somebody has to approve, and the lease it was made under.
struct Card {
    approval: Uuid,
    message: Uuid,
    lease: String,
}

struct World {
    su: PgPool,
    app: PgPool,
    http: reqwest::Client,
    base: String,
    ws: Uuid,
    owner: Person,
    /// Rooms where the owner, the agent and everybody [`World::person`] adds sit. The first is the one people talk in.
    rooms: Vec<Uuid>,
    agent: Agent,
}

/// Every budget these tests would run into lifted: they all come from one address.
fn state(pool: PgPool) -> AppState {
    let limits = RateLimitConfig {
        per_ip_limit: 0,
        channel_edit_per_member_limit: 0,
        message_search_per_member_limit: 0,
        work_item_create_per_member_limit: 0,
        ..RateLimitConfig::default()
    };
    let port = AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        subscription_agents_enabled: true,
        ..Default::default()
    };
    let secret = TEST_JWT_SECRET.to_string();
    AppState::new(pool, secret, DEFAULT_REALTIME_URL.to_string())
        .with_rate_limit(limits)
        .with_agent_port(port)
}

impl World {
    async fn boot() -> World {
        World::boot_with(1, |state| state).await
    }

    async fn boot_with(rooms: usize, tune: impl FnOnce(AppState) -> AppState) -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_app_pool().await;
        let base = serve_state_with_connect_info(tune(state(app.clone()))).await;
        let http = reqwest::Client::new();
        let ws = Uuid::new_v4();
        run(
            &su,
            &format!(
                "INSERT INTO workspace (id, slug, name) VALUES ('{ws}', 'ir-{ws}', '달무리 팀')"
            ),
        )
        .await;
        let owner = seed_person(&su, &http, &base, ws, "owner").await;
        let mut seeded = Vec::new();
        for at in 0..rooms {
            let room = Uuid::new_v4();
            let name = if at == 0 {
                "general".into()
            } else {
                format!("room-{at}")
            };
            run(
                &su,
                &format!(
                    "INSERT INTO channel (id, workspace_id, kind, name, browse_listed, created_by) \
                       VALUES ('{room}', '{ws}', 'public', '{name}', true, '{o}'); \
                     INSERT INTO channel_seq (workspace_id, channel_id, last_seq) VALUES ('{ws}', '{room}', 0) \
                       ON CONFLICT DO NOTHING;",
                    o = owner.id
                ),
            )
            .await;
            seeded.push(room);
        }
        let agent = seed_agent(&su, ws, owner.id, &seeded).await;
        let world = World {
            su,
            app,
            http,
            base,
            ws,
            owner,
            rooms: seeded,
            agent,
        };
        world.seat(world.owner.id).await;
        world.seat(world.agent.id).await;
        world
    }

    fn channel(&self) -> Uuid {
        self.rooms[0]
    }

    async fn seat(&self, member: Uuid) {
        for room in &self.rooms {
            run(
                &self.su,
                &format!(
                    "INSERT INTO membership (workspace_id, channel_id, member_id) \
                       VALUES ('{}', '{room}', '{member}')",
                    self.ws
                ),
            )
            .await;
        }
    }

    /// Somebody of this standing who sits in every room.
    async fn person(&self, role: &str) -> Person {
        let person = self.outsider(role).await;
        self.seat(person.id).await;
        person
    }

    /// Somebody of this standing who sits in none.
    async fn outsider(&self, role: &str) -> Person {
        seed_person(&self.su, &self.http, &self.base, self.ws, role).await
    }

    // -- the product's own doors --------------------------------------------------

    async fn call(&self, method: Method, token: &str, path: &str, body: Option<Value>) -> Answer {
        let url = format!("{}/v1/workspaces/{}{path}", self.base, self.ws);
        let mut request = self.http.request(method, url).bearer_auth(token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        answer(request).await
    }

    async fn get(&self, token: &str, path: &str) -> Value {
        let (status, body) = self.call(Method::GET, token, path, None).await;
        assert_eq!(status, 200, "GET {path}: {body}");
        body
    }

    async fn make(&self, by: &Person, body: Value) -> Answer {
        self.call(Method::POST, &by.token, "/invites", Some(body))
            .await
    }

    async fn made(&self, by: &Person, role: &str) -> Made {
        let uses = if role == "admin" { 1 } else { 9 };
        let (status, body) = self.make(by, json!({"role": role, "maxUses": uses})).await;
        assert_eq!(status, 201, "{body}");
        made(&body)
    }

    async fn make_anew(&self, by: &Person, invite: Uuid, body: Option<Value>) -> Answer {
        let path = format!("/invites/{invite}/regenerate");
        self.call(Method::POST, &by.token, &path, body).await
    }

    /// The row of the list the invite screen draws, with the ended ones asked for.
    async fn listed(&self, invite: Uuid) -> Value {
        let list = self
            .get(&self.owner.token, "/invites?includeRevoked=true&limit=200")
            .await;
        let id = json!(invite.to_string());
        let rows = list["invites"].as_array().expect("a list");
        rows.iter()
            .find(|row| row["id"] == id)
            .cloned()
            .expect("listed")
    }

    /// Somebody new comes in with the code.
    async fn join(&self, code: &str) -> Answer {
        let join = json!({
            "code": code,
            "email": format!("{}@join.test", Uuid::new_v4()),
            "displayName": "박서연",
            "password": TEST_PASSWORD,
        });
        answer(self.http.post(format!("{}/v1/join", self.base)).json(&join)).await
    }

    /// Somebody already here uses the code for themselves.
    async fn redeem(&self, by: &Person, code: &str) -> Answer {
        let body = Some(json!({"code": code}));
        self.call(Method::POST, &by.token, "/invites/redeem", body)
            .await
    }

    async fn role(&self, by: &Person, member: Uuid, role: &str) -> Answer {
        let path = format!("/members/{member}/role");
        self.call(Method::PATCH, &by.token, &path, Some(json!({"role": role})))
            .await
    }

    async fn say(&self, by: &Person, room: Uuid, body: Value) -> Value {
        let mut body = body;
        body["clientMsgId"] = json!(Uuid::new_v4());
        let path = format!("/channels/{room}/messages");
        let (status, said) = self.call(Method::POST, &by.token, &path, Some(body)).await;
        assert_eq!(status, 201, "{said}");
        said
    }

    /// What the page an invite link opens says, headers included (`Date` is the clock's).
    async fn page(&self, code: &str) -> (u16, Vec<(String, String)>, String) {
        let page = self.http.get(format!("{}/join?code={code}", self.base));
        let page = page.send().await.expect("the page");
        let headers = page.headers().iter().filter(|(name, _)| *name != "date");
        let headers = headers.map(|(name, value)| (name.to_string(), format!("{value:?}")));
        let (status, headers) = (page.status().as_u16(), headers.collect());
        (status, headers, page.text().await.expect("the body"))
    }

    // -- the agent's ----------------------------------------------------------------

    async fn tool(&self, name: &str, arguments: Value) -> Answer {
        let request = self
            .http
            .post(format!("{}/v1/mcp/agent-port", self.base))
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", MCP)
            .header("mcp-method", "tools/call")
            .header("mcp-name", name)
            .bearer_auth(&self.agent.bearer)
            .json(&json!({
                "jsonrpc": "2.0", "id": Uuid::new_v4().to_string(), "method": "tools/call",
                "params": {
                    "_meta": {
                        "io.modelcontextprotocol/protocolVersion": MCP,
                        "io.modelcontextprotocol/clientCapabilities": {}
                    },
                    "name": name, "arguments": arguments
                }
            }));
        answer(request).await
    }

    /// A tool of somebody's own coding assistant, with their developer connection.
    async fn assistant(&self, connection: &str, name: &str, arguments: Value) -> Value {
        let request = self
            .http
            .post(format!("{}/v1/mcp/me", self.base))
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2025-11-25")
            .header("mcp-method", "tools/call")
            .header("mcp-name", name)
            .bearer_auth(connection)
            .json(&json!({
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": name, "arguments": arguments}
            }));
        let (status, body) = answer(request).await;
        assert_eq!(status, 200, "{name}: {body}");
        assert_eq!(body["result"]["isError"], false, "{name}: {body}");
        body["result"]["structuredContent"].clone()
    }

    /// A developer connection of this person that reads, and works on work.
    async fn connection(&self, of: &Person) -> String {
        use momo_auth::dev_token::{
            issue_dev_card_in_tx, DevTool, NewDevCard, DEV_READ_ONLY_SCOPES, FIXED_POLICY,
            SCOPE_DEV_WORK_READ, SCOPE_DEV_WORK_REPORT, SCOPE_DEV_WORK_WRITE,
        };
        let work = [
            SCOPE_DEV_WORK_READ,
            SCOPE_DEV_WORK_WRITE,
            SCOPE_DEV_WORK_REPORT,
        ];
        let scopes = DEV_READ_ONLY_SCOPES.into_iter().chain(work);
        let card = NewDevCard {
            label: "노트북".into(),
            tool: DevTool::Cli,
            scopes: scopes.map(str::to_string).collect(),
            channel_ids: None,
            expires_in_days: 30,
        };
        let (ws, member) = (self.ws, of.id);
        let made = with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                let made = issue_dev_card_in_tx(conn, ws, member, &card, FIXED_POLICY).await;
                made.map_err(DbError::from)
            })
        });
        made.await.expect("issue").expect("a connection").secret
    }

    /// The agent is asked, takes the job and proposes an invite.
    async fn propose(&self, args: Value) -> (Answer, String) {
        let ask = format!("@{} 초대 링크 하나 만들어 줘", self.agent.handle);
        self.say(&self.owner, self.channel(), json!({"body": ask}))
            .await;
        let (status, jobs) = self.tool("oort_jobs_claim", json!({"limit": 10})).await;
        assert_eq!(status, 200, "{jobs}");
        let jobs = &jobs["result"]["structuredContent"]["jobs"];
        let lease = jobs[0]["leaseHandle"]
            .as_str()
            .expect("a lease")
            .to_string();
        let proposal = json!({
            "handle": lease, "actionId": "invite.create", "args": args, "rationale": "새 팀원이 와요"
        });
        (self.tool("oort_action_propose", proposal).await, lease)
    }

    async fn card(&self, args: Value) -> Card {
        let ((status, proposed), lease) = self.propose(args).await;
        assert_eq!(status, 200, "{proposed}");
        let proposed = &proposed["result"]["structuredContent"];
        Card {
            approval: uuid(&proposed["approvalId"]),
            message: uuid(&proposed["cardMessageId"]),
            lease,
        }
    }

    async fn approve(&self, by: &Person, card: &Card) -> Answer {
        let path = format!("/approvals/{}/decision", card.approval);
        let body = json!({
            "approvalId": card.approval, "approve": true, "clientDecisionId": Uuid::new_v4()
        });
        self.call(Method::POST, &by.token, &path, Some(body)).await
    }

    /// A card somebody approved, and the invite that made.
    async fn approved(&self, by: &Person, args: Value) -> (Card, Uuid) {
        let card = self.card(args).await;
        let (status, approved) = self.approve(by, &card).await;
        assert_eq!(status, 200, "{approved}");
        (card, uuid(&approved["result"]["ref"]["id"]))
    }

    /// The agent collects the link of an approved invite.
    async fn collect(&self, card: &Card) -> Answer {
        let asked = json!({"handle": card.lease, "approvalId": card.approval});
        self.tool("oort_action_claim_secret", asked).await
    }

    // -- the database -----------------------------------------------------------------

    async fn count(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sql)
            .fetch_one(&self.su)
            .await
            .unwrap_or_else(|error| panic!("{sql}: {error}"))
    }

    async fn text(&self, sql: &str) -> String {
        let text: Option<String> = sqlx::query_scalar(sql)
            .fetch_one(&self.su)
            .await
            .unwrap_or_else(|error| panic!("{sql}: {error}"));
        text.unwrap_or_default()
    }

    /// How many invites there are, and how many people came in or spent one.
    async fn invites_and_uses(&self) -> (i64, i64) {
        let ws = self.ws;
        let invites = format!("SELECT count(*) FROM invite_code WHERE workspace_id = '{ws}'");
        let uses = format!(
            "SELECT (SELECT count(*) FROM invite_code_redemption WHERE workspace_id = '{ws}') \
                  + (SELECT coalesce(sum(used_count), 0) FROM invite_code WHERE workspace_id = '{ws}') \
                  + (SELECT count(*) FROM member WHERE workspace_id = '{ws}')"
        );
        (self.count(&invites).await, self.count(&uses).await)
    }

    /// An invite as it might be written in the table, whatever a door would say to it.
    async fn planted(
        &self,
        by: Uuid,
        role: &str,
        max_uses: i32,
        made_ago: &str,
        until: &str,
    ) -> Made {
        let (id, code) = (
            Uuid::new_v4(),
            format!("planted-{}", Uuid::new_v4().simple()),
        );
        run(
            &self.su,
            &format!(
                "INSERT INTO invite_code (id, workspace_id, code_hash, code_preview, role, max_uses, created_by, \
                                          created_at, expires_at) \
                   VALUES ('{id}', '{}', momo_invite_code_hash('{code}'), right('{code}', 6), '{role}', {max_uses}, \
                           '{by}', now() - interval '{made_ago}', now() + interval '{until}')",
                self.ws
            ),
        )
        .await;
        Made { id, code }
    }

    /// Change somebody's role where there is no route for it, as every route does: under the membership lock, with
    /// what they may no longer make ended in the same transaction.
    async fn restand(&self, member: Uuid, from: WorkspaceRole, to: WorkspaceRole) {
        let ws = self.ws;
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                momo_settings::lock_membership_mutation(conn, ws).await?;
                set_role(conn, ws, member, to).await?;
                momo_settings::end_invites_beyond_standing_in_tx(
                    conn,
                    ws,
                    member,
                    Some(from),
                    Some(to),
                    member,
                )
                .await?;
                Ok(())
            })
        })
        .await
        .expect("restand");
    }
}

async fn set_role(
    conn: &mut momo_db::PgConnection,
    ws: Uuid,
    member: Uuid,
    role: WorkspaceRole,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE workspace_membership SET role = $3::membership_role \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(member)
    .bind(role.as_db_label())
    .execute(&mut *conn)
    .await?;
    Ok(())
}

fn made(body: &Value) -> Made {
    Made {
        id: uuid(&body["invite"]["id"]),
        code: body["code"].as_str().expect("the code, once").to_string(),
    }
}

fn uuid(value: &Value) -> Uuid {
    let text = value
        .as_str()
        .unwrap_or_else(|| panic!("a uuid, not {value}"));
    Uuid::parse_str(text).expect("uuid")
}

fn said(body: &Value) -> &str {
    body["error"]["message"].as_str().unwrap_or_default()
}

/// The name a refusal gives itself, for a screen to say it in its own words.
fn named(body: &Value) -> Option<&str> {
    body["error"]["code"].as_str()
}

/// What an admin is told who asks for an invite that brings an admin in.
const OWNERS_ALONE: &str = "invite_owner_required";

/// What a door says of an invite somebody ended.
fn is_revoked(answer: &Answer) -> bool {
    answer.0 == 410 && said(&answer.1) == "invite code is revoked"
}

async fn answer(request: reqwest::RequestBuilder) -> Answer {
    let response = request.send().await.expect("request");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

async fn run(su: &PgPool, sql: &str) {
    sqlx::raw_sql(sql)
        .execute(su)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"));
}

async fn seed_person(
    su: &PgPool,
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    role: &str,
) -> Person {
    let id = Uuid::new_v4();
    let email = format!("{id}@rules.test");
    run(
        su,
        &format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{id}', '{ws}', 'human', '사람', 'u{h}'); \
             INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
               VALUES ('{id}', '{ws}', '{email}', true, momo_password_hash('{TEST_PASSWORD}')); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) \
               VALUES ('{ws}', '{id}', '{role}');",
            h = &id.simple().to_string()[..12],
        ),
    )
    .await;
    let token = common::login(http, base, ws, &email).await;
    Person { id, email, token }
}

/// A connected outside agent the owner approved for these rooms, proposing included.
async fn seed_agent(su: &PgPool, ws: Uuid, owner: Uuid, rooms: &[Uuid]) -> Agent {
    let (id, connection, token) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let handle = format!("g{}", &id.simple().to_string()[..12]);
    let bearer = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let rooms: Vec<String> = rooms.iter().map(|room| format!("'{room}'")).collect();
    run(
        su,
        &format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{id}', '{ws}', 'agent', '코코', '{handle}'); \
             INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, classification, \
                                classification_status, classification_source, co_managing_owner_id, classified_at) \
               VALUES ('{id}', '{ws}', 'hosted-agent', 'https://hosted-agent.invalid/disabled', '{owner}', \
                       '{{\"execution_mode\":\"hosted_dial_in\"}}', 'team', 'classified', 'legacy_team_hosted', \
                       '{owner}', now()); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{ws}', '{id}', 'member'); \
             INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
               VALUES ('{id}', '{ws}', '{owner}', false); \
             INSERT INTO hosted_agent_connection (id, workspace_id, agent_member_id, status, pairing_consumed_at, \
                 detected_at, detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by) \
               VALUES ('{connection}', '{ws}', '{id}', 'detected', now(), now(), '{owner}', '{owner}', now(), \
                       ARRAY[{rooms}]::uuid[], {SCOPES}, '{owner}'); \
             INSERT INTO token (id, workspace_id, kind, actor_member_id, token_hash, scopes, label, credential_class, \
                                hosted_connection_id, audience, created_by) \
               VALUES ('{token}', '{ws}', 'agent_bearer', '{id}', digest('{bearer}', 'sha256'), {SCOPES}, \
                       'invite rules', 'hosted_active', '{connection}', '/v1/mcp/agent-port', '{owner}'); \
             UPDATE hosted_agent_connection SET status = 'active', active_token_id = '{token}', proved_at = now(), \
                    proved_by = '{id}' WHERE id = '{connection}';",
            rooms = rooms.join(","),
        ),
    )
    .await;
    Agent { id, handle, bearer }
}

// ---------------------------------------------------------------------------
// the maker's standing
// ---------------------------------------------------------------------------

/// Take somebody's standing away as a person would, through its own route.
async fn lose(w: &World, who: &Person, how: &str) {
    let id = who.id;
    let (method, token, path, body) = match how {
        "suspended" => (
            Method::POST,
            &w.owner.token,
            format!("/members/{id}/suspend"),
            None,
        ),
        "removed" => (
            Method::DELETE,
            &w.owner.token,
            format!("/members/{id}"),
            None,
        ),
        "left" => (Method::DELETE, &who.token, "/members/me".to_string(), None),
        "made a member" => {
            let role = Some(json!({"role": "member"}));
            (
                Method::PATCH,
                &w.owner.token,
                format!("/members/{id}/role"),
                role,
            )
        }
        "made a guest" => {
            let role = Some(json!({"role": "guest"}));
            (
                Method::PATCH,
                &w.owner.token,
                format!("/members/{id}/role"),
                role,
            )
        }
        other => panic!("{other}"),
    };
    let (status, body) = w.call(method, token, &path, body).await;
    assert!((200..300).contains(&status), "{how}: {status} {body}");
}

/// Give it back. Nobody can be let back in through a route once they are gone, so that is written by hand.
async fn regain(w: &World, who: &Person, how: &str) {
    let id = who.id;
    let answer = match how {
        "suspended" => {
            let path = format!("/members/{id}/reinstate");
            w.call(Method::POST, &w.owner.token, &path, None).await
        }
        "removed" | "left" => {
            let back = format!(
                "UPDATE member SET status = 'active', deleted_at = NULL WHERE id = '{id}'; \
                 INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{}', '{id}', 'admin')",
                w.ws
            );
            run(&w.su, &back).await;
            (200, Value::Null)
        }
        _ => w.role(&w.owner, id, "admin").await,
    };
    assert!(
        (200..300).contains(&answer.0),
        "{how}, and back: {answer:?}"
    );
    let standing = format!(
        "SELECT wm.role::text || ' ' || m.status::text FROM member m \
           JOIN workspace_membership wm ON wm.member_id = m.id WHERE m.id = '{id}'"
    );
    assert_eq!(w.text(&standing).await, "admin active", "{how}");
}

/// Acceptance 15 (I-11). Whatever took the standing away and whatever gave it back, an invite made before stays ended:
/// its code is refused, and the list says so.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_invite_does_not_come_back_with_its_makers_standing() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let reader = w.person("member").await;
    for (how, change) in [
        ("suspended", "suspended"),
        ("removed", "removed"),
        ("left", "left"),
        ("made a member", "role_changed"),
        ("made a guest", "role_changed"),
    ] {
        let maker = w.person("admin").await;
        let invites = [
            w.made(&maker, "member").await,
            w.made(&maker, "member").await,
        ];
        let neighbour = w.made(&w.owner, "member").await;
        let used = w.join(&invites[0].code).await;
        assert_eq!(used.0, 201, "{how}: it works while they stand: {}", used.1);

        lose(&w, &maker, how).await;
        for invite in &invites {
            let refused = w.join(&invite.code).await;
            assert!(is_revoked(&refused), "{how}: {refused:?}");
        }
        // A planted row whose maker may not make it, and that nobody ended.
        let early = w.planted(maker.id, "member", 9, "1 hour", "1 day").await;
        regain(&w, &maker, how).await;

        for invite in &invites {
            let refused = w.join(&invite.code).await;
            assert!(is_revoked(&refused), "{how}, and back: {refused:?}");
            assert_eq!(
                w.redeem(&reader, &invite.code).await.0,
                400,
                "{how}, and back"
            );
            // 「해지됨」 is what a row with this date reads.
            let row = w.listed(invite.id).await;
            assert!(row["revokedAtMs"].is_i64(), "{how}: {row}");
            assert_eq!(
                row["revocationReason"], "inviter_standing_lost",
                "{how}: {row}"
            );
            let record = format!(
                "SELECT string_agg(detail::text, ' ') FROM audit_log WHERE workspace_id = '{}' \
                    AND action = 'invite.revoked' AND target_id = '{}'",
                w.ws, invite.id
            );
            let record: Value = w.text(&record).await.parse().expect("one record of it");
            assert_eq!(record["reason"], "inviter_standing_lost", "{how}: {record}");
            assert_eq!(record["change"], change, "{how}: {record}");
            assert!(!shows_code(&record.to_string(), &invite.code), "{how}");
        }
        if ["suspended", "made a member", "made a guest"].contains(&how) {
            let refused = w.join(&early.code).await;
            assert!(is_revoked(&refused), "{how}, and back: {refused:?}");
        }
        // Nobody else's went with them, and what they make now is an invite like any other.
        assert_eq!(w.join(&neighbour.code).await.0, 201, "{how}");
        let token = common::login(&w.http, &w.base, w.ws, &maker.email).await;
        let maker = Person { token, ..maker };
        let fresh = w.made(&maker, "member").await;
        assert_eq!(w.join(&fresh.code).await.0, 201, "{how}");
    }
}

/// Acceptance 15, the owner's half. An owner who becomes an admin may still bring members in, so those invites stand;
/// the ones that bring an admin in end, and becoming the owner again does not bring them back.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_owner_made_an_admin_loses_the_invites_for_admins_and_no_other() {
    use WorkspaceRole::{Admin, Owner};
    let _guard = test_lock().await;
    let w = World::boot().await;

    let second = w.person("owner").await;
    let for_admin = w.made(&second, "admin").await;
    let for_member = w.made(&second, "member").await;
    w.restand(second.id, Owner, Admin).await;
    assert!(is_revoked(&w.join(&for_admin.code).await));
    assert_eq!(w.join(&for_member.code).await.0, 201, "as an admin");
    w.restand(second.id, Admin, Owner).await;
    let refused = w.join(&for_admin.code).await;
    assert!(is_revoked(&refused), "an owner again: {refused:?}");
    assert!(w.listed(for_admin.id).await["revokedAtMs"].is_i64());
    assert_eq!(w.join(&for_member.code).await.0, 201, "an owner again");
    assert!(w.listed(for_member.id).await["revokedAtMs"].is_null());

    // The workspace is handed over, and handed back.
    let (giver, heir) = (w.person("owner").await, w.person("admin").await);
    let givers = [
        w.made(&giver, "admin").await,
        w.made(&giver, "member").await,
    ];
    let heirs = w.made(&heir, "member").await;
    // A planted row whose maker may not make it. It must not wait for them to become somebody who may.
    let early = w.planted(heir.id, "admin", 1, "1 hour", "1 day").await;
    let appointed = w.role(&giver, heir.id, "owner").await;
    assert_eq!(appointed.0, 200, "{appointed:?}");
    w.restand(giver.id, Owner, Admin).await;
    for when in ["handed over", "handed back"] {
        for ended in [&givers[0], &early] {
            let refused = w.join(&ended.code).await;
            assert!(is_revoked(&refused), "{when}: {refused:?}");
            assert!(w.listed(ended.id).await["revokedAtMs"].is_i64(), "{when}");
        }
        for standing in [&givers[1], &heirs] {
            assert_eq!(w.join(&standing.code).await.0, 201, "{when}");
        }
        w.restand(giver.id, Admin, Owner).await;
        w.restand(heir.id, Owner, Admin).await;
    }
}

// ---------------------------------------------------------------------------
// an invite that brings an admin in
// ---------------------------------------------------------------------------

/// Acceptance 16 (I-12). Making one, making one anew and approving one are the owner's, each a 403 for an admin that
/// leaves nothing behind. The card says whose it is and waits for them.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_admin_makes_no_invite_for_an_admin_by_any_door() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (admin, member) = (w.person("admin").await, w.person("member").await);
    let owners = w.made(&w.owner, "admin").await;
    let card = w.card(json!({"role": "admin"})).await;
    let before = w.invites_and_uses().await;

    let refused = w.make(&admin, json!({"role": "admin"})).await;
    assert_eq!(
        (refused.0, said(&refused.1), named(&refused.1)),
        (403, "workspace owner required", Some(OWNERS_ALONE))
    );
    // Whoever may not make it is told that, and not what is wrong with it.
    let refused = w.make(&admin, json!({"role": "admin", "maxUses": 7})).await;
    assert_eq!(
        (refused.0, said(&refused.1)),
        (403, "workspace owner required")
    );
    for role in ["admin", "member"] {
        let refused = w.make(&member, json!({"role": role})).await;
        assert_eq!(
            (refused.0, said(&refused.1), named(&refused.1)),
            (403, "workspace admin required", None),
            "{role}"
        );
    }

    let refused = w.make_anew(&admin, owners.id, None).await;
    assert_eq!(
        (refused.0, said(&refused.1), named(&refused.1)),
        (403, "workspace owner required", Some(OWNERS_ALONE))
    );
    assert!(
        w.listed(owners.id).await["revokedAtMs"].is_null(),
        "the owner's stands"
    );

    let props = format!(
        "SELECT props::text FROM message WHERE id = '{}'",
        card.message
    );
    let props: Value = w.text(&props).await.parse().expect("card");
    assert_eq!(props["action"]["required_role"], "owner", "{props}");
    assert!(
        props["summary"]
            .as_str()
            .is_some_and(|line| line.contains("소유자 권한")),
        "{props}"
    );
    let refused = w.approve(&admin, &card).await;
    assert_eq!(
        (refused.0, &refused.1["status"]),
        (403, &json!("role_required")),
        "{refused:?}"
    );
    let waiting = format!(
        "SELECT status::text FROM approval WHERE id = '{}'",
        card.approval
    );
    assert_eq!(w.text(&waiting).await, "pending");
    assert_eq!(w.invites_and_uses().await, before, "three doors, no invite");

    // The owner presses the same card.
    let (status, approved) = w.approve(&w.owner, &card).await;
    assert_eq!(status, 200, "{approved}");
    let row = w.listed(uuid(&approved["result"]["ref"]["id"])).await;
    assert_eq!(row["createdBy"], json!(w.owner.id.to_string()));
    assert_eq!(
        (&row["role"], &row["maxUses"]),
        (&json!("admin"), &json!(1)),
        "{row}"
    );
    let (status, given) = w.collect(&card).await;
    assert_eq!(status, 200, "{given}");
    let link = given["result"]["structuredContent"]["value"]
        .as_str()
        .expect("the link");
    let code = link.split_once("code=").expect("a code").1;
    let (status, joined) = w.join(code).await;
    assert_eq!(status, 201, "{joined}");
    let role = format!(
        "SELECT role::text FROM workspace_membership WHERE member_id = '{}'",
        uuid(&joined["member"]["id"])
    );
    assert_eq!(w.text(&role).await, "admin");
    let second = w.join(code).await;
    assert_eq!(
        (second.0, said(&second.1)),
        (409, "invite code is exhausted")
    );
}

/// Acceptance 16, for a row that says more than the limit: what is written on it does not make it wider.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_admin_invite_is_for_one_person_and_seven_days_whatever_is_written_on_it() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (admin, reader) = (w.person("admin").await, w.person("member").await);
    let wide =
        |made_ago: &'static str| w.planted(w.owner.id, "admin", 10_000, made_ago, "365 days");
    let stands = |row: &Value| {
        row["expiresAtMs"].as_i64().expect("expiry") - row["createdAtMs"].as_i64().expect("made")
    };

    let invite = wide("1 hour").await;
    let row = w.listed(invite.id).await;
    assert_eq!(
        (&row["maxUses"], stands(&row)),
        (&json!(1), 7 * DAY_MS),
        "{row}"
    );
    assert_eq!(w.join(&invite.code).await.0, 201, "one person");
    let second = w.join(&invite.code).await;
    assert_eq!(
        (second.0, said(&second.1)),
        (409, "invite code is exhausted")
    );
    assert_eq!(w.redeem(&reader, &invite.code).await.0, 400);
    let row = w.listed(invite.id).await;
    assert!(
        row["usedCount"].as_i64() >= row["maxUses"].as_i64(),
        "the list says so: {row}"
    );

    assert_eq!(
        w.join(&wide("6 days 23 hours").await.code).await.0,
        201,
        "within the week"
    );
    let late = w.join(&wide("7 days 1 second").await.code).await;
    assert_eq!((late.0, said(&late.1)), (410, "invite code is expired"));

    // Made anew: one person, seven days, whatever the old one said and whether it was over.
    for old in [wide("1 hour").await, wide("30 days").await, invite] {
        let (status, body) = w.make_anew(&w.owner, old.id, None).await;
        assert_eq!(status, 201, "{body}");
        let row = &body["invite"];
        assert_eq!(
            (&row["maxUses"], stands(row)),
            (&json!(1), 7 * DAY_MS),
            "{row}"
        );
        assert_eq!(w.join(&made(&body).code).await.0, 201);
        assert!(is_revoked(&w.join(&old.code).await), "the old one is over");
    }

    // A planted row whose maker may not make it brings nobody in.
    let early = w.planted(admin.id, "admin", 1, "1 hour", "1 day").await;
    let refused = w.join(&early.code).await;
    assert!(is_revoked(&refused), "{refused:?}");

    // An invite for members keeps what is written on it. One made anew is within the limit.
    let members = w
        .planted(w.owner.id, "member", 10_000, "1 hour", "365 days")
        .await;
    let row = w.listed(members.id).await;
    assert!(
        row["maxUses"] == 10_000 && stands(&row) > 300 * DAY_MS,
        "{row}"
    );
    for _ in 0..2 {
        assert_eq!(w.join(&members.code).await.0, 201);
    }
    let (status, body) = w.make_anew(&w.owner, members.id, None).await;
    assert_eq!(status, 201, "{body}");
    let row = &body["invite"];
    assert_eq!(
        (&row["maxUses"], stands(row)),
        (&json!(10_000), 7 * DAY_MS),
        "{row}"
    );
}

// ---------------------------------------------------------------------------
// one condition at a time, at every door
// ---------------------------------------------------------------------------

/// The public join for whoever holds the account: these doors are asked with nobody guessing.
struct NoGuesses;

impl momo_settings::PasswordGuessBudget for NoGuesses {
    fn spend(&self, _: Uuid, _: Uuid, _: &str) -> Result<(), momo_settings::GuessRefused> {
        Ok(())
    }
}

/// ADR-0243 D3 · I-3 · I-4. An invite is over for one reason at a time here, and the public join, somebody using the code
/// for themselves, and the agent collecting an approved one all refuse it, with nothing written. `read_invite_life` gives
/// the same reason, and the page that asks it gives none: it is the page of a code nobody made, to the byte. Take one
/// condition out of the rules and its row is red at every door, by name.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn every_condition_ends_an_invite_at_every_door() {
    let _guard = test_lock().await;
    let with_the_page = |state: AppState| state.with_join_page_enabled(true);
    let w = World::boot_with(1, with_the_page).await;
    let nobodys = w.page(&made_up_code(b"nobody made this one")).await;
    let can_be_used = |page: &str| page.contains("/#join?code=");
    assert!(nobodys.0 == 200 && !can_be_used(&nobodys.2));
    let reader = w.person("member").await;
    let invite = |set: &str| format!("UPDATE invite_code SET {set} WHERE id IN ({{invites}})");
    let mut wrong: Vec<String> = Vec::new();
    for (name, role, change, end) in [
        ("revoked", "member", invite("revoked_at = now(), revoked_by = created_by"), InviteEnd::Revoked),
        (
            "past its day",
            "member",
            invite("created_at = now() - interval '2 days', expires_at = now() - interval '1 second'"),
            InviteEnd::Expired,
        ),
        ("no seat left", "member", invite("used_count = max_uses"), InviteEnd::Exhausted),
        ("a paused role", "member", invite("role = 'guest'"), InviteEnd::RolePaused),
        (
            "an admin's, used once",
            "admin",
            invite("max_uses = 10000, used_count = 1"),
            InviteEnd::Exhausted,
        ),
        (
            "an admin's, a week old",
            "admin",
            invite("created_at = now() - interval '7 days 1 minute', expires_at = now() + interval '1 year'"),
            InviteEnd::Expired,
        ),
        (
            "its maker suspended",
            "member",
            "UPDATE member SET status = 'suspended' WHERE id = '{maker}'".into(),
            InviteEnd::MakerLostStanding,
        ),
        (
            "its maker deleted",
            "member",
            "UPDATE member SET deleted_at = now() WHERE id = '{maker}'".into(),
            InviteEnd::MakerLostStanding,
        ),
        (
            "its maker out of the workspace",
            "member",
            "DELETE FROM workspace_membership WHERE member_id = '{maker}'".into(),
            InviteEnd::MakerLostStanding,
        ),
        (
            "its maker a member",
            "member",
            "UPDATE workspace_membership SET role = 'member' WHERE member_id = '{maker}'".into(),
            InviteEnd::MakerLostStanding,
        ),
        (
            "an admin's, its maker an admin",
            "admin",
            "UPDATE workspace_membership SET role = 'admin' WHERE member_id = '{maker}'".into(),
            InviteEnd::MakerLostStanding,
        ),
    ] {
        let maker = w.person("owner").await;
        let shown = w.made(&maker, role).await;
        let own = w.made(&maker, role).await;
        let (card, approved) = w.approved(&maker, json!({"role": role})).await;
        for alive in [shown.id, own.id, approved] {
            assert_eq!(life(&w, alive).await, None, "{name}: alive before");
        }
        assert!(can_be_used(&w.page(&shown.code).await.2), "{name}: alive before");
        let ids = [shown.id, own.id, approved].map(|id| format!("'{id}'")).join(",");
        let change = change.replace("{invites}", &ids).replace("{maker}", &maker.id.to_string());
        run(&w.su, &format!("SET session_replication_role = replica; {change}; RESET session_replication_role;")).await;

        for over in [shown.id, own.id, approved] {
            let read = life(&w, over).await;
            if read != Some(end) {
                wrong.push(format!("{name} × reading it: {read:?}"));
            }
        }
        let before = w.invites_and_uses().await;
        for over in [&shown.code, &own.code] {
            if w.page(over).await != nobodys {
                wrong.push(format!("{name} × opening its page"));
            }
        }
        let (status, sentence) = match end {
            InviteEnd::Expired => (410, "invite code is expired"),
            InviteEnd::Exhausted => (409, "invite code is exhausted"),
            InviteEnd::RolePaused => (400, momo_settings::GUEST_INVITES_PAUSED_MESSAGE),
            // The maker's standing is not a reason of its own.
            _ => (410, "invite code is revoked"),
        };
        let joined = w.join(&shown.code).await;
        if (joined.0, said(&joined.1)) != (status, sentence) {
            wrong.push(format!("{name} × joining: {} {}", joined.0, said(&joined.1)));
        }
        let used = w.redeem(&reader, &own.code).await;
        let paused = used.1["error"]["code"] == momo_settings::GUEST_INVITES_PAUSED_CODE;
        if used.0 != 400 || paused != (end == InviteEnd::RolePaused) {
            wrong.push(format!("{name} × using it for oneself: {} {}", used.0, said(&used.1)));
        }
        // Collecting holds the approved invite and then has a new one made from it. The making would refuse most of
        // these once more, so the holding is asked by itself too.
        let kept = held(&w, approved).await;
        if kept != Some(InviteUnusable::Ended(end)) {
            wrong.push(format!("{name} × holding it to collect: {kept:?}"));
        }
        let collected = w.collect(&card).await;
        if (collected.0, &collected.1["error"]["code"]) != (409, &json!(-32004)) {
            wrong.push(format!("{name} × collecting it: {}", collected.0));
        }
        if w.invites_and_uses().await != before {
            wrong.push(format!("{name}: something was written"));
        }
    }

    // A deleted workspace has no sessions to ask through, so its doors are asked where they judge.
    let gone = World::boot_with(1, with_the_page).await;
    let shown = gone.made(&gone.owner, "member").await;
    let deleted = format!(
        "UPDATE workspace SET deleted_at = now() WHERE id = '{}'",
        gone.ws
    );
    run(&gone.su, &deleted).await;
    let (ws, member, code) = (gone.ws, gone.owner.id, shown.code.clone());
    if life(&gone, shown.id).await != Some(InviteEnd::WorkspaceGone) {
        wrong.push("a deleted workspace × reading it".into());
    }
    if gone.page(&shown.code).await != gone.page(&made_up_code(b"nobody made this one")).await {
        wrong.push("a deleted workspace × opening its page".into());
    }
    let joined = with_tenant_tx(&gone.app, ws, move |conn| {
        Box::pin(async move {
            let values = momo_settings::JoinRequestValues {
                email: "new@join.test".into(),
                display_name: "박서연".into(),
                requested_handle: None,
                fallback_handle: "new".into(),
                password: TEST_PASSWORD.into(),
                time_zone: "Asia/Seoul".into(),
            };
            let joined =
                momo_settings::redeem_invite_in_tx(conn, ws, &code, &values, None, &NoGuesses)
                    .await;
            Ok(joined.map(|_| ()).map_err(|refused| refused.to_string()))
        })
    })
    .await
    .expect("join");
    if joined != Err("invite code is invalid".to_string()) {
        wrong.push(format!("a deleted workspace × joining: {joined:?}"));
    }
    let code = shown.code.clone();
    let used = with_tenant_tx(&gone.app, ws, move |conn| {
        Box::pin(async move {
            momo_settings::redeem_invite_for_member(conn, ws, member, &code, None).await
        })
    })
    .await
    .expect("use");
    if used != Err(momo_settings::InviteRedeemInvalid::Unusable) {
        wrong.push(format!(
            "a deleted workspace × using it for oneself: {used:?}"
        ));
    }
    let kept = held(&gone, shown.id).await;
    if kept != Some(InviteUnusable::Ended(InviteEnd::WorkspaceGone)) {
        wrong.push(format!(
            "a deleted workspace × holding it to collect: {kept:?}"
        ));
    }
    assert!(
        wrong.is_empty(),
        "an invite that is over was not:\n{}",
        wrong.join("\n")
    );

    // The same three doors with nothing wrong: they are open.
    for role in ["member", "admin"] {
        let maker = w.person("owner").await;
        assert_eq!(
            w.join(&w.made(&maker, role).await.code).await.0,
            201,
            "{role}"
        );
        let own = w.made(&maker, role).await;
        let used = w.redeem(&reader, &own.code).await;
        assert_eq!(used.0, 200, "{role}: {}", used.1);
        let (card, _) = w.approved(&maker, json!({"role": role})).await;
        assert_eq!(w.collect(&card).await.0, 200, "{role}");
    }
}

/// Why this invite cannot be held to be used; `None` when it can.
async fn held(w: &World, invite: Uuid) -> Option<InviteUnusable> {
    let ws = w.ws;
    let held = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let held = momo_settings::hold_live_invite(conn, ws, InviteKey::Id(invite)).await?;
            Ok(held.err())
        })
    });
    held.await.expect("hold")
}

/// How this invite is over, as the page will ask it.
async fn life(w: &World, invite: Uuid) -> Option<InviteEnd> {
    let ws = w.ws;
    let life = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(
            async move { momo_settings::read_invite_life(conn, ws, InviteKey::Id(invite)).await },
        )
    });
    life.await.expect("read").expect("it is there").end
}

// ---------------------------------------------------------------------------
// how large
// ---------------------------------------------------------------------------

/// ADR-0243 D3. Making, making anew, proposing and approving go through one function with one set of limits.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn no_door_makes_an_invite_past_the_limits() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let now = chrono::Utc::now().timestamp_millis();
    let days = |days: i64| now + days * DAY_MS;
    let before = w.invites_and_uses().await;
    // A limit this server is the first to have says which one it is, for a screen to say it in its own words.
    for (body, sentence, name) in [
        (
            json!({"role": "admin", "maxUses": 2}),
            "an admin invite is for one person: maxUses must be 1",
            Some("admin_invite_one_person"),
        ),
        (
            json!({"role": "admin", "expiresAtMs": days(8)}),
            "an admin invite stands for at most 7 days",
            Some("admin_invite_expiry_too_far"),
        ),
        (
            json!({"role": "member", "expiresAtMs": days(31)}),
            "expiresAtMs must be within 30 days",
            Some("invite_expiry_too_far"),
        ),
        (
            json!({"maxUses": 10_001}),
            "maxUses must be between 1 and 10000",
            None,
        ),
        (
            json!({"expiresAtMs": now - 1}),
            "expiresAtMs must be in the future",
            None,
        ),
    ] {
        let refused = w.make(&w.owner, body.clone()).await;
        assert_eq!(
            (refused.0, said(&refused.1), named(&refused.1)),
            (400, sentence, name),
            "{body}"
        );
    }
    // What nobody could approve is not raised.
    for args in [
        json!({"role": "admin", "maxUses": 2}),
        json!({"role": "admin", "expiresInDays": 8}),
        json!({"role": "member", "expiresInDays": 31}),
    ] {
        let ((_, refused), _) = w.propose(args.clone()).await;
        assert_eq!(refused["error"]["code"], json!(-32602), "{args}: {refused}");
    }
    let raised = format!(
        "SELECT count(*) FROM approval WHERE workspace_id = '{}'",
        w.ws
    );
    assert_eq!(w.count(&raised).await, 0);

    // A card that asks for more than the limit is not carried out: it stays, and says it no longer holds.
    for (args, by) in [
        (
            json!({"role": "member", "maxUses": 1, "expiresInDays": 90}),
            &w.owner,
        ),
        (
            json!({"role": "admin", "maxUses": 3, "expiresInDays": 7}),
            &w.owner,
        ),
    ] {
        let card = w.card(json!({"role": args["role"]})).await;
        let early = format!(
            "SET session_replication_role = replica; \
             UPDATE approval SET payload = jsonb_set(payload, '{{action,args}}', '{args}') WHERE id = '{}'; \
             RESET session_replication_role;",
            card.approval
        );
        run(&w.su, &early).await;
        let refused = w.approve(by, &card).await;
        assert_eq!(
            (refused.0, &refused.1["status"]),
            (409, &json!("action_args_invalid")),
            "{args}: {refused:?}"
        );
        let waiting = format!(
            "SELECT status::text FROM approval WHERE id = '{}'",
            card.approval
        );
        assert_eq!(w.text(&waiting).await, "pending", "{args}");
    }
    assert_eq!(w.invites_and_uses().await, before, "nothing was made");

    // The longest a screen offers is allowed, by a clock that runs a minute ahead too.
    for (role, longest) in [("member", 30), ("admin", 7)] {
        let asked = days(longest) + 60_000;
        let (status, body) = w
            .make(&w.owner, json!({"role": role, "expiresAtMs": asked}))
            .await;
        assert_eq!(status, 201, "{role}: {body}");
        let row = &body["invite"];
        let stands = row["expiresAtMs"].as_i64().unwrap() - row["createdAtMs"].as_i64().unwrap();
        assert!(stands <= longest * DAY_MS, "{role}: {row}");
        assert!(stands > longest * DAY_MS - 60_000, "{role}: {row}");
    }
}

// ---------------------------------------------------------------------------
// two at once
// ---------------------------------------------------------------------------

/// ADR-0243 D3. An invite is made or used wholly before a change of standing, which then ends it, or wholly after, and
/// is refused. Neither sees the other half done.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_change_of_standing_and_an_invite_never_pass_each_other() {
    use WorkspaceRole::{Admin, Member};
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.ws;
    let reader = w.person("member").await;
    let a_moment = Duration::from_millis(600);

    // The change is under way: whatever needs the old standing waits for it, and then reads the new one.
    let maker = w.person("admin").await;
    let (first, second) = (
        w.made(&maker, "member").await,
        w.made(&maker, "member").await,
    );
    let card = w.card(json!({"role": "member"})).await;
    let before = w.invites_and_uses().await;
    let (changed, is_changed) = tokio::sync::oneshot::channel::<()>();
    let (go, may_go) = tokio::sync::oneshot::channel::<()>();
    let id = maker.id;
    let change = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            momo_settings::lock_membership_mutation(conn, ws).await?;
            set_role(conn, ws, id, Member).await?;
            let (from, to) = (Some(Admin), Some(Member));
            momo_settings::end_invites_beyond_standing_in_tx(conn, ws, id, from, to, id).await?;
            changed.send(()).expect("somebody waits");
            let _ = may_go.await;
            Ok(())
        })
    });
    let doors = async {
        is_changed.await.expect("changed");
        let make = async {
            let made = w.make(&maker, json!({"role": "member"})).await;
            (made, std::time::Instant::now())
        };
        let redeem = async {
            (
                w.redeem(&reader, &first.code).await,
                std::time::Instant::now(),
            )
        };
        let approve = async { (w.approve(&maker, &card).await, std::time::Instant::now()) };
        let release = async {
            // The public join does not hold a connection for it: it says to come back.
            let busy = w.join(&second.code).await;
            tokio::time::sleep(a_moment).await;
            let released = std::time::Instant::now();
            go.send(()).expect("the change waits");
            (busy, released)
        };
        tokio::join!(make, redeem, approve, release)
    };
    let (change, (made, redeemed, approved, (busy, released))) = tokio::join!(change, doors);
    change.expect("the change");
    assert_eq!(busy.0, 503, "{busy:?}");
    for (door, (answer, at), status) in [
        ("make", &made, 403),
        ("use", &redeemed, 400),
        ("approve", &approved, 403),
    ] {
        assert_eq!(answer.0, status, "{door}: {answer:?}");
        assert!(
            *at >= released,
            "{door} answered before the change was over"
        );
    }
    assert_eq!(w.invites_and_uses().await, before);

    // The invite is under way: the change waits for it, and ends it.
    let maker = w.person("admin").await;
    let id = maker.id;
    let (made, is_made) = tokio::sync::oneshot::channel::<Uuid>();
    let (go, may_go) = tokio::sync::oneshot::channel::<()>();
    let making = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let order = momo_settings::InviteOrder {
                role: "member",
                max_uses: 5,
                expires_at_ms: None,
                card: momo_settings::InviteCard::default(),
            };
            let invite = momo_settings::create_invite(conn, ws, id, order).await?;
            made.send(invite.expect("an admin makes it").invite.id)
                .expect("somebody waits");
            let _ = may_go.await;
            Ok(())
        })
    });
    let demoting = async {
        let invite = is_made.await.expect("made");
        let demoted = async {
            (
                w.role(&w.owner, id, "member").await,
                std::time::Instant::now(),
            )
        };
        let release = async {
            tokio::time::sleep(a_moment).await;
            let released = std::time::Instant::now();
            go.send(()).expect("the maker waits");
            released
        };
        let ((demoted, at), released) = tokio::join!(demoted, release);
        assert!(at >= released, "the change did not wait for the invite");
        (invite, demoted)
    };
    let (making, (invite, demoted)) = tokio::join!(making, demoting);
    making.expect("the invite");
    assert_eq!(demoted.0, 200, "{demoted:?}");
    assert!(
        w.listed(invite).await["revokedAtMs"].is_i64(),
        "made just before, ended with it"
    );

    // Five people and one invite for an admin with ten thousand written on it.
    let wide = w
        .planted(w.owner.id, "admin", 10_000, "1 hour", "365 days")
        .await;
    let five = futures::future::join_all((0..5).map(|_| w.join(&wide.code))).await;
    let mut statuses: Vec<u16> = five.iter().map(|answer| answer.0).collect();
    statuses.sort_unstable();
    assert_eq!(statuses, [201, 409, 409, 409, 409], "{five:?}");

    // An approver who is being removed as they approve: one after the other, whichever it is, and never a deadlock.
    assert_eq!(
        w.approve(&w.owner, &card).await.0,
        200,
        "the card waited for somebody who may"
    );
    for turn in 0..8 {
        let approver = w.person("admin").await;
        let card = w.card(json!({"role": "member"})).await;
        let path = format!("/members/{}", approver.id);
        let remove = async {
            tokio::time::sleep(Duration::from_millis(turn * 5)).await;
            w.call(Method::DELETE, &w.owner.token, &path, None).await
        };
        let (approved, removed) = tokio::join!(w.approve(&approver, &card), remove);
        assert!((200..300).contains(&removed.0), "{turn}: {removed:?}");
        // Removed before the answer was written: the card is not theirs to see any more, so it is not there for them.
        assert!(
            [200, 401, 403, 404].contains(&approved.0),
            "{turn}: {approved:?}"
        );
        let open = format!(
            "SELECT count(*) FROM invite_code WHERE created_by = '{}' AND revoked_at IS NULL",
            approver.id
        );
        assert_eq!(w.count(&open).await, 0, "{turn}: {approved:?}");
        if approved.0 != 200 {
            assert_eq!(w.approve(&w.owner, &card).await.0, 200, "{turn}");
        }
    }
}

/// A change of standing takes the membership lock first and rows after it. A door that waited for that lock with a row
/// already held would be waited for in turn, and one of the two would be thrown away. So each of them is stopped at the
/// lock here, and every row a change may want has to be free.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_door_waits_for_a_change_of_standing_with_no_row_in_its_hand() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.ws;
    let reader = w.person("member").await;
    let (own, old) = (
        w.made(&w.owner, "member").await,
        w.made(&w.owner, "member").await,
    );
    let (approved, _) = w.approved(&w.owner, json!({"role": "member"})).await;
    let card = w.card(json!({"role": "member"})).await;
    let mut held: Vec<String> = Vec::new();
    for door in ["make", "make anew", "use", "approve", "collect"] {
        let mut change = w.su.begin().await.expect("begin");
        momo_settings::lock_membership_mutation(&mut change, ws)
            .await
            .expect("the lock");
        let ask = async {
            match door {
                "make" => w.make(&w.owner, json!({"role": "member"})).await,
                "make anew" => w.make_anew(&w.owner, old.id, None).await,
                "use" => w.redeem(&reader, &own.code).await,
                "approve" => w.approve(&w.owner, &card).await,
                _ => w.collect(&approved).await,
            }
        };
        let look = async {
            let waiting = format!(
                "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted \
                    AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('{ws}', 128)"
            );
            let mut looked = 0;
            while w.count(&waiting).await == 0 {
                looked += 1;
                assert!(looked < 500, "{door} does not wait for the lock");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            for table in [
                "member",
                "workspace_membership",
                "membership",
                "invite_code",
                "approval",
                "agent_run",
                "token",
                "hosted_agent_connection",
                "agent_profile",
            ] {
                let rows =
                    format!("SELECT 1 FROM {table} WHERE workspace_id = '{ws}' FOR UPDATE NOWAIT");
                if let Err(error) = sqlx::query(&rows).fetch_all(&w.su).await {
                    held.push(format!("{door} holds a row of {table}: {error}"));
                }
            }
            change.commit().await.expect("the change is over");
        };
        let (answer, ()) = tokio::join!(ask, look);
        assert!((200..300).contains(&answer.0), "{door}: {answer:?}");
        assert!(answer.1.get("error").is_none(), "{door}: {answer:?}");
    }
    assert!(held.is_empty(), "{held:#?}");
}

// ---------------------------------------------------------------------------
// what is written on it
// ---------------------------------------------------------------------------

/// Acceptance 5 and the data contract. The card is this request's two words and nothing else: an app that says nothing
/// writes nothing, a new one made from an old one carries nothing over, and no other key gets in. A row from before
/// the card, on a server that has no page to show, answers with the keys it always had.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_card_says_what_the_request_said_and_an_old_row_answers_as_it_did() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let card = async |invite: Uuid| -> Value {
        let card = format!("SELECT metadata::text FROM invite_code WHERE id = '{invite}'");
        w.text(&card).await.parse().expect("metadata")
    };
    let tokyo = json!({"role": "member", "locale": "ja-JP", "timeZone": "Asia/Tokyo"});
    for (body, written) in [
        (json!({"role": "member"}), json!({})),
        (
            json!({"role": "member", "locale": "", "timeZone": null}),
            json!({}),
        ),
        (
            tokyo.clone(),
            json!({"card": {"locale": "ja-JP", "timeZone": "Asia/Tokyo"}}),
        ),
        (
            json!({"timeZone": "Asia/Seoul"}),
            json!({"card": {"timeZone": "Asia/Seoul"}}),
        ),
        (
            json!({"card": {"locale": "ko-KR"}, "metadata": {"x": 1}, "name": "x"}),
            json!({}),
        ),
    ] {
        let (status, made) = w.make(&w.owner, body.clone()).await;
        assert_eq!(status, 201, "{body}: {made}");
        assert_eq!(card(uuid(&made["invite"]["id"])).await, written, "{body}");
    }
    let before = w.invites_and_uses().await;
    for (body, sentence, name) in [
        (
            json!({"locale": "de-DE"}),
            "locale must be one of ko-KR, en-US, ja-JP, zh-Hans, zh-Hant, es-419, fr-FR",
            Some("invite_locale_unknown"),
        ),
        (
            json!({"timeZone": "Mars/Base"}),
            "timeZone is not a known time zone",
            Some("invite_time_zone_unknown"),
        ),
    ] {
        let refused = w.make(&w.owner, body.clone()).await;
        assert_eq!(
            (refused.0, said(&refused.1), named(&refused.1)),
            (400, sentence, name),
            "{body}"
        );
        let standing = w.made(&w.owner, "member").await;
        let refused = w.make_anew(&w.owner, standing.id, Some(body.clone())).await;
        assert_eq!(
            (refused.0, said(&refused.1), named(&refused.1)),
            (400, sentence, name),
            "{body}"
        );
        assert!(
            w.listed(standing.id).await["revokedAtMs"].is_null(),
            "{body}"
        );
        run(
            &w.su,
            &format!("DELETE FROM invite_code WHERE id = '{}'", standing.id),
        )
        .await;
    }
    assert_eq!(w.invites_and_uses().await, before);

    // An installed app makes one anew without a body; the names of the old card do not come along.
    let french = json!({"locale": "fr-FR"});
    for (body, written) in [
        (None, json!({})),
        (Some(json!({})), json!({})),
        (Some(french), json!({"card": {"locale": "fr-FR"}})),
    ] {
        let (_, old) = w.make(&w.owner, tokyo.clone()).await;
        let (status, made) = w
            .make_anew(&w.owner, uuid(&old["invite"]["id"]), body.clone())
            .await;
        assert_eq!(status, 201, "{made}");
        assert_eq!(card(uuid(&made["invite"]["id"])).await, written, "{body:?}");
    }
    // An approved one and the link the agent collects say nothing: whoever approves is not who hands it out.
    let (raised, approved) = w.approved(&w.owner, json!({"role": "member"})).await;
    assert_eq!(card(approved).await, json!({}));
    assert_eq!(w.collect(&raised).await.0, 200);
    let collected = format!(
        "SELECT string_agg(metadata::text, '') FROM invite_code WHERE workspace_id = '{}' AND id <> '{approved}' \
            AND created_at >= (SELECT created_at FROM invite_code WHERE id = '{approved}')",
        w.ws
    );
    assert_eq!(w.text(&collected).await, "{}");

    // The shapes the installed apps read, to the key.
    let keys = |value: &Value| -> BTreeSet<String> {
        value
            .as_object()
            .expect("an object")
            .keys()
            .cloned()
            .collect()
    };
    let named = |names: &[&str]| -> BTreeSet<String> {
        names.iter().map(|name| name.to_string()).collect()
    };
    let mut open = named(&[
        "id",
        "workspaceId",
        "codePreview",
        "role",
        "maxUses",
        "usedCount",
        "expiresAtMs",
        "createdBy",
        "createdAtMs",
        "updatedAtMs",
    ]);
    let old = w.planted(w.owner.id, "member", 3, "1 day", "6 days").await;
    assert_eq!(keys(&w.listed(old.id).await), open);
    let read = w.get(&w.owner.token, &format!("/invites/{}", old.id)).await;
    assert_eq!(keys(&read), named(&["invite", "redemptions"]));
    assert_eq!(keys(&read["invite"]), open);
    let (status, joined) = w.join(&old.code).await;
    assert_eq!(status, 201, "{joined}");
    assert_eq!(keys(&joined["invite"]), open);
    assert_eq!(joined["invite"]["usedCount"], 1);
    let (status, made) = w.make_anew(&w.owner, old.id, None).await;
    assert_eq!(status, 201, "{made}");
    assert_eq!(keys(&made), named(&["code", "invite"]));
    assert_eq!(keys(&made["invite"]), open);
    let (_, made) = w.make(&w.owner, json!({"role": "member"})).await;
    assert_eq!(keys(&made), named(&["code", "invite"]));
    open.extend(named(&["revokedAtMs", "revokedBy", "revocationReason"]));
    assert_eq!(keys(&w.listed(old.id).await), open);
}

// ---------------------------------------------------------------------------
// copies
// ---------------------------------------------------------------------------

/// Acceptance 6 (I-6, D12). Every shape the app takes for an invite, each in a room and with a code of its own, against
/// every place that hands out a copy of a message and everybody who reads one and is not a person in the app. So is what
/// a connection reads that is no message: the topic of the room, and the title and the description of work in it. A
/// place that stops asking the rule is named at the end, with the shapes it shows.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_persons_invite_is_in_no_copy_of_its_message_in_any_shape() {
    let _guard = test_lock().await;
    let code = || made_up_code(Uuid::new_v4().as_bytes());
    let count = invite_shapes_of(&code()).len();
    let w = World::boot_with(count, |state| state).await;
    let (reader, passer) = (w.person("member").await, w.outsider("member").await);
    let handle = format!("SELECT handle FROM member WHERE id = '{}'", reader.id);
    let handle = w.text(&handle).await;
    let banner = w.http.post(format!("{}/v1/auth/push-fetch-token", w.base));
    let banner = answer(banner.bearer_auth(&reader.token)).await.1;
    let banner = banner["token"].as_str().expect("push token").to_string();
    let ws = w.ws;
    let developer = w.connection(&reader).await;

    // Each shape is said once in the room, with the reader and the agent called.
    let mut pasted = Vec::new();
    for (at, room) in w.rooms.iter().copied().enumerate() {
        let shape = invite_shapes_of(&code()).swap_remove(at);
        let ask = format!(
            "@{handle} @{} 앞말{at:02} {} 뒷말{at:02}",
            w.agent.handle, shape.text
        );
        let note = format!("앞말{at:02} {} 뒷말{at:02}", shape.text);
        let ask = json!({"body": ask, "props": {"note": note}});
        let id = uuid(&w.say(&w.owner, room, ask).await["id"]);
        sqlx::query("UPDATE channel SET topic = $2 WHERE id = $1")
            .bind(room)
            .bind(&note)
            .execute(&w.su)
            .await
            .expect("a topic");
        pasted.push((shape, room, id));
    }
    // And about work in the room, where such words may be written: a title is one line, and neither it nor a
    // description takes a character nobody sees.
    let (mut work, mut titled, mut described) = (Vec::new(), 0, 0);
    for (at, (shape, room, _)) in pasted.iter().enumerate() {
        let words = format!("앞말{at:02} {} 뒷말{at:02}", shape.text);
        let make = async |title: &str| {
            let body = json!({"title": title, "homeChannelId": room});
            w.call(Method::POST, &w.owner.token, "/work-items", Some(body))
                .await
        };
        let mut made = make(&words).await;
        let title = made.0 == 201;
        if !title {
            made = make("맞이하기").await;
        }
        assert_eq!(made.0, 201, "{}: {}", shape.name, made.1);
        let path = format!("/work-items/{}", made.1["workItem"]["number"]);
        let body = Some(json!({"description": words}));
        let edited = w.call(Method::PATCH, &w.owner.token, &path, body).await;
        let description = edited.0 == 200;
        titled += usize::from(title);
        described += usize::from(description);
        work.push((path, title, description));
    }
    assert!(titled >= 25 && described >= 28, "{titled} {described}");
    let home = w
        .get(&reader.token, "/conversations/latest")
        .await
        .to_string();
    // Then in its thread, quoted, and pinned.
    for (at, (shape, room, id)) in pasted.iter().enumerate() {
        let again = format!("앞말{at:02} {} 뒷말{at:02}", shape.text);
        let props = json!({"note": again});
        w.say(
            &w.owner,
            *room,
            json!({"body": again, "rootId": id, "props": props}),
        )
        .await;
        w.say(&reader, *room, json!({"body": "답이에요", "replyToId": id}))
            .await;
        let pin = format!("/messages/{id}/pin");
        assert_eq!(w.call(Method::PUT, &w.owner.token, &pin, None).await.0, 200);
    }
    let mut jobs = String::new();
    for _ in 0..count {
        let (status, taken) = w.tool("oort_jobs_claim", json!({"limit": 10})).await;
        assert_eq!(status, 200, "{taken}");
        let taken = &taken["result"]["structuredContent"]["jobs"];
        if taken.as_array().is_none_or(Vec::is_empty) {
            break;
        }
        jobs.push_str(&taken.to_string());
    }
    let inbox = w.get(&reader.token, "/inbox?limit=100").await.to_string();
    let runs = "SELECT string_agg(input::text, ' ') FROM agent_run WHERE workspace_id = ";
    let runs = w.text(&format!("{runs}'{ws}'")).await;

    let mut shown: BTreeSet<String> = BTreeSet::new();
    let mut places: BTreeSet<String> = BTreeSet::new();
    let bodies = |page: &Value| -> String {
        let all = page["messages"].as_array().expect("messages");
        all.iter()
            .map(|message| format!("{}\n", message["body"]))
            .collect()
    };
    let notes = |page: &Value| -> String {
        let all = page["messages"].as_array().expect("messages");
        all.iter()
            .map(|message| format!("{}\n", message["props"]))
            .collect()
    };
    let rooms = w.get(&developer, "/channels").await;
    let rooms_of_assistant = w.assistant(&developer, "oort_me_channels", json!({})).await;
    let rooms_of_person = w.get(&reader.token, "/channels").await;
    let rooms_to_join = w.get(&passer.token, "/channels/browse?limit=100").await;
    let topic = |list: &Value, room: &Uuid| -> String {
        let id = json!(room.to_string());
        let all = list["channels"].as_array().expect("channels");
        let room = all.iter().find(|channel| channel["id"] == id);
        room.expect("the room")["topic"].to_string()
    };
    let list = "/work-items?limit=100";
    let works = w.get(&developer, list).await;
    let works_of_assistant = json!({"limit": 100});
    let works_of_assistant = w
        .assistant(&developer, "oort_me_work_list", works_of_assistant)
        .await;
    for (at, (shape, room, id)) in pasted.iter().enumerate() {
        let messages = format!("/channels/{room}/messages?limit=200");
        let replies = format!("/channels/{room}/messages/{id}/replies?limit=200");
        // The conversation itself, to a person in it, is as it was written.
        let page = w.get(&reader.token, &messages).await;
        assert!(
            shows_code(&page.to_string(), &shape.code),
            "{}: the original",
            shape.name
        );
        let thread = w.get(&reader.token, &replies).await;
        assert!(
            shows_code(&thread.to_string(), &shape.code),
            "{}: the original",
            shape.name
        );
        let (path, title, description) = &work[at];
        let item = &w.get(&reader.token, path).await["workItem"];
        for (what, original) in [
            ("props", notes(&page)),
            ("the topic", topic(&rooms_of_person, room)),
            ("the title", item["title"].to_string()),
            ("the description", item["description"].to_string()),
        ] {
            let written = match what {
                "the title" => *title,
                "the description" => *description,
                _ => true,
            };
            assert_eq!(
                shows_code(&original, &shape.code),
                written,
                "{}: {what} as it was written",
                shape.name
            );
        }
        let quotes = page["messages"].as_array().expect("messages");
        let quote = quotes.iter().find(|message| message["body"] == "답이에요");
        let search = async |words: &str| {
            let words = words.replace('%', "%25");
            w.get(&reader.token, &format!("/search/messages?q={words}"))
                .await
                .to_string()
        };
        let read = json!({"channelId": room, "limit": 50});
        let run = format!("SELECT id::text FROM agent_run WHERE trigger_message_id = '{id}'");
        let run = format!("/agent-runs/{}", w.text(&run).await);
        let of_developer = w.get(&developer, &messages).await;
        let thread_of_developer = w.get(&developer, &replies).await;
        let of_banner = w.get(&banner, &messages).await;
        let mut about: Vec<(String, String)> = Vec::new();
        let number = json!(path.rsplit('/').next().and_then(|n| n.parse::<i64>().ok()));
        let listed = |list: &Value| -> Value {
            let all = list["workItems"].as_array().expect("work");
            let item = all.iter().find(|item| item["number"] == number);
            item.expect("the item").clone()
        };
        let one = w.get(&developer, path).await["workItem"].take();
        let one_of_assistant = json!({"number": number});
        let one_of_assistant = w
            .assistant(&developer, "oort_me_work_get", one_of_assistant)
            .await["workItem"]
            .take();
        for (door, item) in [
            ("the list of work", listed(&works)),
            ("work", one),
            ("an assistant's list of work", listed(&works_of_assistant)),
            ("work an assistant reads", one_of_assistant),
        ] {
            for (key, written) in [("title", *title), ("description", *description)] {
                if written {
                    about.push((format!("{door}, its {key}"), item[key].to_string()));
                }
            }
        }
        for (place, copy) in [
            ("the inbox", inbox.clone()),
            ("the list of conversations", home.clone()),
            (
                "a quoted line",
                quote.expect("the quoting one")["replyTo"].to_string(),
            ),
            (
                "the pins",
                w.get(&reader.token, &format!("/channels/{room}/pins"))
                    .await
                    .to_string(),
            ),
            (
                "the preview of a room one is not in",
                w.get(&passer.token, &format!("/channels/{room}/preview"))
                    .await["messages"]
                    .to_string(),
            ),
            (
                "the topic of a room one is not in, in its preview",
                w.get(&passer.token, &format!("/channels/{room}/preview"))
                    .await["channel"]["topic"]
                    .to_string(),
            ),
            (
                "the topic of a room one may join",
                topic(&rooms_to_join, room),
            ),
            ("search, before it", search(&format!("앞말{at:02}")).await),
            ("search, after it", search(&format!("뒷말{at:02}")).await),
            ("search, inside the code", search(&shape.code[12..24]).await),
            ("a phone's banner", bodies(&of_banner)),
            ("beside the words, to a phone's banner", notes(&of_banner)),
            ("a developer's connection", bodies(&of_developer)),
            (
                "a developer's connection, in a thread",
                bodies(&thread_of_developer),
            ),
            (
                "beside the words, to a developer's connection",
                notes(&of_developer),
            ),
            (
                "beside the words, to a developer's connection in a thread",
                notes(&thread_of_developer),
            ),
            ("a topic, to a developer's connection", topic(&rooms, room)),
            (
                "a topic an assistant reads",
                topic(&rooms_of_assistant, room),
            ),
            (
                "an agent reading the room",
                w.tool("oort_conversation_read", read).await.1.to_string(),
            ),
            ("an agent's job", jobs.clone()),
            ("what its run keeps", runs.clone()),
            (
                "the page of its run",
                w.get(&reader.token, &run).await.to_string(),
            ),
        ]
        .map(|(place, copy)| (place.to_string(), copy))
        .into_iter()
        .chain(about)
        {
            // It is that message, it says that an invite was there, and not which.
            let its_own = ["앞말", "뒷말"].map(|word| copy.contains(&format!("{word}{at:02}")));
            let its_own = its_own.contains(&true) || place == "search, inside the code";
            assert!(its_own, "{place}, {}: {copy}", shape.name);
            if shows_code(&copy, &shape.code) || !copy.contains(&invite_placeholder()) {
                shown.insert(format!("{place}: {}", shape.name));
            }
            places.insert(place);
        }
    }
    assert!(count >= 30 && places.len() == 30, "{count} × {places:?}");
    assert!(
        shown.is_empty(),
        "a code in a copy:\n{}",
        shown.into_iter().collect::<Vec<_>>().join("\n")
    );
}

/// I-6. Whatever a connection does with work, the answer is the item as a connection reads it. The person in the app
/// reads what was written.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn every_answer_about_work_a_connection_gets_is_without_a_code() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let person = w.person("member").await;
    let connection = w.connection(&person).await;
    let codes: Vec<String> = (0..3)
        .map(|_| made_up_code(Uuid::new_v4().as_bytes()))
        .collect();
    let words = |at: usize| format!("앞말 https://oort.example/join?code={} 뒷말", codes[at]);
    let copy = format!("앞말 {} 뒷말", invite_placeholder());
    let mut wrong: Vec<String> = Vec::new();
    let mut look = |door: &str, item: &Value, keys: &[&str]| {
        for key in keys {
            let said = match *key {
                "toolReport" => &item["toolReport"]["text"],
                key => &item[key],
            };
            if said != &json!(copy) {
                wrong.push(format!("{door}, {key}: {said}"));
            }
        }
    };

    let make = json!({
        "title": words(0), "homeChannelId": w.channel(), "clientRequestId": Uuid::new_v4()
    });
    let (status, made) = w
        .call(Method::POST, &connection, "/work-items", Some(make))
        .await;
    assert_eq!(status, 201, "{made}");
    look("made", &made["workItem"], &["title"]);
    let path = format!("/work-items/{}", made["workItem"]["number"]);
    let describe = Some(json!({"description": words(1)}));
    let (status, edited) = w.call(Method::PATCH, &person.token, &path, describe).await;
    assert_eq!(status, 200, "{edited}");
    let all = ["title", "description", "toolReport"];
    let report = json!({"clientRequestId": Uuid::new_v4(), "text": words(2)});
    let (status, reported) = w
        .call(
            Method::POST,
            &connection,
            &format!("{path}/report"),
            Some(report),
        )
        .await;
    assert_eq!(status, 200, "{reported}");
    look("reported", &reported["workItem"], &all);
    let one = w.get(&connection, &path).await;
    look("read", &one["workItem"], &all);
    let list = w.get(&connection, "/work-items").await;
    look("listed", &list["workItems"][0], &all);
    let original = w.get(&person.token, &path).await["workItem"].take();
    for (at, said) in [
        &original["title"],
        &original["description"],
        &original["toolReport"]["text"],
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(said, &json!(words(at)), "as it was written");
    }
    let done = Some(json!({"state": "done"}));
    let (status, closed) = w
        .call(Method::POST, &connection, &format!("{path}/close"), done)
        .await;
    assert_eq!(status, 200, "{closed}");
    look("closed", &closed["workItem"], &["title", "description"]);
    assert!(wrong.is_empty(), "{wrong:#?}");
}

// ---------------------------------------------------------------------------
// link cards
// ---------------------------------------------------------------------------

/// Remembers every address it was asked for, and answers with a page that has a card.
struct Asked(Arc<Mutex<Vec<String>>>);

#[async_trait::async_trait]
impl momo_unfurl::UnfurlHttp for Asked {
    async fn fetch(
        &self,
        url: &str,
        _kind: momo_unfurl::FetchKind,
    ) -> Result<momo_unfurl::Fetched, momo_unfurl::FetchError> {
        self.0.lock().unwrap().push(url.to_string());
        Ok(momo_unfurl::Fetched {
            final_url: url.to_string(),
            content_type: "text/html".into(),
            body: b"<meta property=\"og:title\" content=\"card\">".to_vec(),
        })
    }
}

/// Acceptance 17 (D12). An invite is not read for a card, whichever server it is of: not while it is typed, for free,
/// and not once it is sent. Nothing of it is kept. (Where a short address leads is `momo-unfurl`'s to test: the
/// redirects are followed in there.)
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_invite_address_is_not_read_for_a_card() {
    let _guard = test_lock().await;
    let asked = Arc::new(Mutex::new(Vec::<String>::new()));
    let http = Arc::new(Asked(asked.clone()));
    let api = http.clone();
    let w = World::boot_with(1, |state| {
        let one = RateLimitConfig {
            per_ip_limit: 0,
            channel_edit_per_member_limit: 0,
            unfurl_preview_per_member_limit: 1,
            ..RateLimitConfig::default()
        };
        state
            .with_rate_limit(one)
            .with_unfurl_enabled(true)
            .with_unfurl_http(api)
    })
    .await;
    let others =
        "UPDATE unfurl_job SET status = 'skipped' WHERE status IN ('pending', 'processing')";
    run(&w.su, others).await;
    let config = momo_unfurl::UnfurlConfig::for_tests(momo_test_support::database_url(), true);
    let worker = momo_unfurl::UnfurlWorker::new(w.su.clone(), http, config);
    let previews = format!("/channels/{}/unfurl-previews", w.channel());
    let code = made_up_code(Uuid::new_v4().as_bytes());
    let mut typed = 0;
    for shape in invite_shapes_of(&code) {
        // Words as the app parts them: U+0085 is a character of the address it stands in.
        let words = shape
            .text
            .split(|c: char| c.is_whitespace() && c != '\u{85}');
        for address in words {
            if !address.to_ascii_lowercase().starts_with("http")
                || address == "https://oort.example"
            {
                continue;
            }
            let body = Some(json!({"url": address}));
            let (status, card) = w.call(Method::POST, &w.owner.token, &previews, body).await;
            // Encoded whole, or with something nobody sees in it, it is no address at all.
            if status != 400 {
                assert_eq!(
                    (status, &card["status"]),
                    (200, &json!("failed")),
                    "{}: {card}",
                    shape.name
                );
                typed += 1;
            }
        }
        let plain = format!("https://plain.example/{}", Uuid::new_v4());
        let body = format!("{} 그리고 {plain}", shape.text);
        w.say(&w.owner, w.channel(), json!({"body": body})).await;
        worker.drain_to_empty().await;
        let went = std::mem::take(&mut *asked.lock().unwrap());
        assert!(
            !went.iter().any(|address| shows_code(address, &code)),
            "{}: {went:?}",
            shape.name
        );
        assert!(
            went.contains(&plain),
            "{}: the other link has its card: {went:?}",
            shape.name
        );
    }
    assert!(typed >= 15, "{typed}");
    for kept in [
        "SELECT string_agg(url_key, ' ') FROM unfurl_url_cache",
        "SELECT string_agg(url_key || source_url, ' ') FROM message_unfurl",
        "SELECT string_agg(payload::text, ' ') FROM outbox WHERE payload->'data'->>'type' = 'message.unfurl'",
    ] {
        assert!(!shows_code(&w.text(kept).await, &code), "{kept}");
    }
    // The one preview this member may ask for is still theirs.
    let body = json!({"url": "https://plain.example/typed"});
    let (status, card) = w
        .call(Method::POST, &w.owner.token, &previews, Some(body))
        .await;
    assert_eq!((status, &card["status"]), (200, &json!("ok")), "{card}");
}
