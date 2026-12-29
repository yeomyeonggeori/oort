//! Shared PG fixtures for approval reads, actual presses and notification recipients.
#![allow(dead_code)]
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use crate::common::TEST_PASSWORD;
use crate::common::{self, approval_rows, start_server};
use momo_agent::actions::{action_by_id, workspace_action_payload, ACTION_TYPE_WORKSPACE_ACTION};
use momo_agent::approval::NewApproval;
use momo_db::sqlx;
use momo_db::PgPool;
use momo_messaging::{MessageType, NewMessage};
use momo_test_support::{ensure_schema_and_roles, momo_app_password, role_pool, superuser_pool};
use momo_workspace_actions::action_resolve::resolve_action_in_tx;
use serde_json::{json, Value};
use uuid::Uuid;

/// One person for every answer a card's condition can give.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Person {
    Owner,
    Admin,
    Member,
    Guest,
    /// A plain member who owns the team agent `pet`.
    PetOwner,
    /// A plain member who owns a personal agent.
    PersonalOwner,
    /// A plain member who owns `asker` and the one member-scoped machine.
    HostOwner,
    /// A plain member who calls `asker`: a card about 「나」 is about them.
    Caller,
}
use Person::*;

pub(super) const PEOPLE: [(Person, &str); 8] = [
    (Owner, "owner"),
    (Admin, "admin"),
    (Member, "member"),
    (Guest, "guest"),
    (PetOwner, "member"),
    (PersonalOwner, "member"),
    (HostOwner, "member"),
    (Caller, "member"),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Bot {
    Asker,
    Pet,
    Personal,
}

#[derive(Clone, Copy)]
pub(super) enum Machine {
    Laptop,
    TeamBox,
}

pub(super) enum Card {
    Tool,
    Action {
        by: Bot,
        id: &'static str,
        /// What the agent asks for, by a number no other card had. The first one the resolver takes is
        /// proposed (a switch card that changes nothing is no proposal).
        args: fn(usize) -> Vec<Value>,
        /// Raised through the team AI's door, the only one that may raise some actions.
        helper: bool,
    },
    Question(Person),
    Spawn(Machine),
}

pub(super) struct World {
    pub(super) su: PgPool,
    pub(super) app: PgPool,
    pub(super) http: reqwest::Client,
    pub(super) base: String,
    pub(super) ws: Uuid,
    pub(super) room: Uuid,
    pub(super) ids: BTreeMap<Person, Uuid>,
    pub(super) tokens: BTreeMap<Person, String>,
    pub(super) bots: BTreeMap<Bot, Uuid>,
    pub(super) laptop: Uuid,
    pub(super) team_box: Uuid,
    pub(super) made: AtomicUsize,
}

impl World {
    pub(super) async fn new() -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = role_pool("momo_app", &momo_app_password()).await;
        let ws = Uuid::new_v4();
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(ws)
            .bind(ws.to_string())
            .execute(&su)
            .await
            .expect("seed workspace");
        let base = start_server(app.clone()).await;
        let http = reqwest::Client::new();
        let mut ids = BTreeMap::new();
        let mut tokens = BTreeMap::new();
        for (person, role) in PEOPLE {
            let (id, email) = seed_human(&su, ws, role, &format!("{person:?}")).await;
            ids.insert(person, id);
            tokens.insert(person, common::login(&http, &base, ws, &email).await);
        }
        seed_tool_profile(&su, ws, ids[&Owner], TOOL).await;
        let mut bots = BTreeMap::new();
        for (bot, handle, owner) in [
            (Bot::Asker, "asker", HostOwner),
            (Bot::Pet, "pet", PetOwner),
            (Bot::Personal, "personal", PersonalOwner),
        ] {
            bots.insert(bot, seed_agent(&su, ws, handle, ids[&owner]).await);
        }
        sqlx::query(
            "UPDATE agent SET classification = 'personal', classification_status = 'classified', \
                    classification_source = 'self_registration', classified_at = now(), \
                    registered_by_member_id = owner_human_id \
              WHERE workspace_id = $1 AND member_id = $2",
        )
        .bind(ws)
        .bind(bots[&Bot::Personal])
        .execute(&su)
        .await
        .expect("one agent is personal");
        let laptop = seed_host(&su, ws, "member", ids[&HostOwner], "app").await;
        let team_box = seed_host(&su, ws, "workspace", ids[&Owner], "workd").await;

        let mut world = World {
            su,
            app,
            http,
            base,
            ws,
            room: Uuid::nil(),
            ids,
            tokens,
            bots,
            laptop,
            team_box,
            made: AtomicUsize::new(0),
        };
        let everybody: Vec<Uuid> = world
            .ids
            .values()
            .chain(world.bots.values())
            .copied()
            .collect();
        world.room = world.channel("private", Some("room"), &everybody).await;
        // Where `channel.member.add` adds people, and the people it adds.
        world
            .channel("public", Some("annex"), &[world.bots[&Bot::Asker]])
            .await;
        for n in 0..SPARES {
            let (id, _) = seed_human(&world.su, ws, "member", "Spare").await;
            sqlx::query("UPDATE member SET handle = $2 WHERE id = $1")
                .bind(id)
                .bind(format!("spare-{n}"))
                .execute(&world.su)
                .await
                .expect("name a spare member");
        }
        world
    }

    pub(super) async fn channel(&self, kind: &str, name: Option<&str>, members: &[Uuid]) -> Uuid {
        let channel = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, name, dm_key) \
             VALUES ($1, $2, $3::channel_kind, $4, CASE WHEN $3 = 'dm' THEN $1::text END)",
        )
        .bind(channel)
        .bind(self.ws)
        .bind(kind)
        .bind(name)
        .execute(&self.su)
        .await
        .expect("seed channel");
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)",
        )
        .bind(channel)
        .bind(self.ws)
        .execute(&self.su)
        .await
        .expect("seed channel_seq");
        for member in members {
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
            )
            .bind(self.ws)
            .bind(channel)
            .bind(member)
            .execute(&self.su)
            .await
            .expect("seed channel membership");
        }
        channel
    }

    /// A run of `agent` that waits for an answer to what [`Caller`] said in the room.
    pub(super) async fn run(&self, agent: Uuid) -> Uuid {
        let (ws, room, caller) = (self.ws, self.room, self.ids[&Caller]);
        let trigger = momo_db::with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                Ok(momo_messaging::send_message_in_tx(
                    conn,
                    ws,
                    NewMessage::text(room, caller, "부탁해요"),
                )
                .await?
                .message
                .id)
            })
        })
        .await
        .expect("the caller speaks");
        let run = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO agent_run \
               (id, workspace_id, agent_member_id, channel_id, trigger_message_id, status, input, \
                idempotency_key) \
             VALUES ($1, $2, $3, $4, $5, 'awaiting_approval', '{}'::jsonb, $1::text)",
        )
        .bind(run)
        .bind(ws)
        .bind(agent)
        .bind(room)
        .bind(trigger)
        .execute(&self.su)
        .await
        .expect("seed agent run");
        run
    }

    /// The payload a producer stores: the arguments as the resolver normalised them and the ids it pinned.
    pub(super) async fn proposal(
        &self,
        agent: Uuid,
        run: Uuid,
        id: &'static str,
        offers: Vec<Value>,
    ) -> Value {
        resolve_proposal(&self.app, self.ws, agent, run, id, offers).await
    }

    pub(super) async fn raise(&self, card: &Card) -> Uuid {
        let n = self.made.fetch_add(1, Ordering::SeqCst);
        let agent = self.bots[match card {
            Card::Action { by, .. } => by,
            _ => &Bot::Asker,
        }];
        let run = self.run(agent).await;
        let (action_type, payload) = match card {
            Card::Tool => (
                "tool_call",
                json!({"run_id": run, "tool_call": {
                    "call_id": "c1", "name": "send_message", "arguments": "{}", "arguments_json": {},
                    "tool_grant": {"tool_name": "send_message", "approval_policy": "always"},
                }}),
            ),
            Card::Question(to) => (
                momo_agent::ACTION_TYPE_QUESTION,
                json!({
                    "origin": "work_item_question",
                    "action": {"pins": {"target": self.ids[to].to_string()}},
                }),
            ),
            Card::Spawn(on) => {
                let on = match on {
                    Machine::Laptop => self.laptop,
                    Machine::TeamBox => self.team_box,
                };
                (
                    "work.spawn",
                    json!({"execution": {
                        "kind": "work_session_spawn", "tool": TOOL, "label": "a job",
                        "requested_host_id": null, "default_host_id": on.to_string(),
                        "host_candidates": [
                            {"host_id": self.laptop.to_string(), "selectable": true},
                            {"host_id": self.team_box.to_string(), "selectable": true},
                        ],
                    }}),
                )
            }
            Card::Action {
                id, args, helper, ..
            } => {
                let mut payload = self.proposal(agent, run, id, args(n)).await;
                if *helper {
                    payload["via_ai"] = json!({
                        "source": "team_ai", "requester_id": self.ids[&Caller].to_string(),
                        "tools": [], "web_searches": 0,
                    });
                }
                (ACTION_TYPE_WORKSPACE_ACTION, payload)
            }
        };
        self.insert(run, agent, self.room, action_type, payload)
            .await
    }

    /// One approval and its card, by the writers the producers use.
    pub(super) async fn insert(
        &self,
        run: Uuid,
        agent: Uuid,
        channel: Uuid,
        action_type: &'static str,
        payload: Value,
    ) -> Uuid {
        let ws = self.ws;
        momo_db::with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                let approval = momo_agent::create_pending_approval_in_tx(
                    conn,
                    ws,
                    NewApproval {
                        run_id: run,
                        channel_id: channel,
                        requested_by: agent,
                        action_type: action_type.to_string(),
                        payload,
                        expires_at: chrono::Utc::now() + chrono::Duration::hours(1),
                    },
                )
                .await?;
                let mut card = NewMessage::text(channel, agent, "승인해도 될까요?");
                card.message_type = MessageType::ApprovalRequest;
                card.run_id = Some(run);
                card.props = json!({"approval_id": approval, "action_type": action_type});
                let card = momo_messaging::send_message_in_tx(conn, ws, card)
                    .await?
                    .message
                    .id;
                momo_agent::attach_request_message_in_tx(conn, ws, approval, card).await?;
                Ok(approval)
            })
        })
        .await
        .expect("raise a card")
    }

    pub(super) async fn get(&self, who: Person, path: &str) -> (u16, Value) {
        let response = self
            .http
            .get(format!("{}/v1/workspaces/{}/{path}", self.base, self.ws))
            .bearer_auth(&self.tokens[&who])
            .send()
            .await
            .expect("read");
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    /// What the reads say to `who` about the only card that waits: `(canDecide, todoCount)`.
    pub(super) async fn told(&self, who: Person, approval: Uuid) -> (Option<bool>, i64) {
        let (list, inbox) = approval_rows(
            &self.http,
            &self.base,
            self.ws,
            &self.tokens[&who],
            approval,
        )
        .await;
        let (list, inbox) = (list.expect("on the list"), inbox.expect("in the inbox"));
        assert_eq!(list["canDecide"], inbox["canDecide"], "{who:?}: one answer");
        let (status, page) = self.get(who, "inbox").await;
        assert_eq!(status, 200);
        let todo = page["todoCount"].as_i64().expect("todoCount");
        (list["canDecide"].as_bool(), todo)
    }

    pub(super) async fn press(
        &self,
        who: Person,
        approval: Uuid,
        approve: bool,
        extra: Value,
    ) -> (u16, Value) {
        let mut body = json!({
            "approvalId": approval, "approve": approve, "clientDecisionId": Uuid::new_v4(),
        });
        for (key, value) in extra.as_object().into_iter().flatten() {
            body[key] = value.clone();
        }
        let response = self
            .http
            .post(format!(
                "{}/v1/workspaces/{}/approvals/{approval}/decision",
                self.base, self.ws
            ))
            .bearer_auth(&self.tokens[&who])
            .json(&body)
            .send()
            .await
            .expect("press");
        let status = response.status().as_u16();
        (status, response.json().await.expect("decision receipt"))
    }

    pub(super) async fn status(&self, approval: Uuid) -> String {
        sqlx::query_scalar("SELECT status::text FROM approval WHERE id = $1")
            .bind(approval)
            .fetch_one(&self.su)
            .await
            .expect("approval status")
    }

    /// Nothing this suite left behind waits for the next card, or for the next suite.
    pub(super) async fn clear(&self) {
        for sql in [
            "UPDATE approval SET status = 'cancelled', decided_at = now() \
              WHERE workspace_id = $1 AND status = 'pending'",
            "UPDATE outbox SET status = 'done', processed_at = now() \
              WHERE workspace_id = $1 AND status IN ('pending', 'processing')",
        ] {
            sqlx::query(sql)
                .bind(self.ws)
                .execute(&self.su)
                .await
                .expect("clear");
        }
    }
}

pub(super) const SPARES: usize = 12;

/// Counts the statements sqlx runs on this thread (it logs each one under `sqlx::query`): the server under
/// test runs on the test's own current-thread runtime.
#[derive(Clone, Default)]
pub(super) struct SqlCount(Arc<AtomicUsize>);

impl SqlCount {
    pub(super) fn take(&self) -> usize {
        self.0.swap(0, Ordering::SeqCst)
    }
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for SqlCount {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _context: tracing_subscriber::layer::Context<'_, S>,
    ) {
        if event.metadata().target() == "sqlx::query" {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }
}

pub(super) const TOOL: &str = "codex";
pub(super) async fn seed_human(
    su: &PgPool,
    workspace: Uuid,
    role: &str,
    name: &str,
) -> (Uuid, String) {
    let human = Uuid::new_v4();
    let email = format!("{human}@audience.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(human)
    .bind(workspace)
    .bind(name)
    .bind(human.to_string())
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, password_hash) \
         VALUES ($1, $2, $3, momo_password_hash($4))",
    )
    .bind(human)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human auth");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(human)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace membership");
    (human, email)
}

pub(super) async fn seed_agent(su: &PgPool, workspace: Uuid, handle: &str, owner: Uuid) -> Uuid {
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, \
                            max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent workspace membership");
    agent
}

pub(super) async fn seed_host(
    su: &PgPool,
    workspace: Uuid,
    scope: &str,
    owner: Uuid,
    kind: &str,
) -> Uuid {
    let host = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO work_host \
           (id, workspace_id, scope, owner_member_id, type, display_name, public_key, \
            capabilities, last_seen_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb, clock_timestamp())",
    )
    .bind(host)
    .bind(workspace)
    .bind(scope)
    .bind(owner)
    .bind(kind)
    .bind(format!("{scope}-host"))
    .bind("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
    .execute(su)
    .await
    .expect("seed work host");
    host
}

pub(super) async fn seed_tool_profile(su: &PgPool, workspace: Uuid, by: Uuid, tool: &str) {
    sqlx::query(
        "INSERT INTO work_tool_profile \
           (workspace_id, tool_key, display_name, launch_template, enabled, created_by, updated_by) \
         VALUES ($1, $2, $2, $3, true, $4, $4) \
         ON CONFLICT (workspace_id, tool_key) \
         DO UPDATE SET enabled = true, launch_template = EXCLUDED.launch_template",
    )
    .bind(workspace)
    .bind(tool)
    .bind(json!({"command": tool, "arguments": []}))
    .bind(by)
    .execute(su)
    .await
    .expect("seed work tool profile");
}

pub(super) async fn seed_device(su: &PgPool, workspace: Uuid, member: Uuid) {
    let device = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO device (id, workspace_id, member_id, platform) \
         VALUES ($1, $2, $3, 'ios'::device_platform)",
    )
    .bind(device)
    .bind(workspace)
    .bind(member)
    .execute(su)
    .await
    .expect("seed device");
    sqlx::query(
        "INSERT INTO push_token (workspace_id, device_id, member_id, apns_token, env, topic) \
         VALUES ($1, $2, $3, $4, 'sandbox'::push_env, 'kim.dawn.momo.e2e')",
    )
    .bind(workspace)
    .bind(device)
    .bind(member)
    .bind(Uuid::new_v4().simple().to_string().repeat(2))
    .execute(su)
    .await
    .expect("seed push token");
}

pub(super) async fn resolve_proposal(
    app: &PgPool,
    ws: Uuid,
    agent: Uuid,
    run: Uuid,
    id: &'static str,
    offers: Vec<Value>,
) -> Value {
    let action = action_by_id(id).expect("a registered action");
    let mut refused = None;
    for offer in offers {
        let taken = momo_db::with_tenant_tx(app, ws, move |conn| {
            Box::pin(async move {
                let now = chrono::Utc::now().timestamp_millis();
                resolve_action_in_tx(conn, ws, agent, Some(run), action, &offer, now).await
            })
        })
        .await
        .expect("resolve the proposal");
        match taken {
            Ok(resolved) => {
                let mut payload =
                    workspace_action_payload(id, &resolved.validated.normalized, None, agent);
                payload["action"]["pins"] = resolved.pins;
                return payload;
            }
            Err(rejection) => refused = Some(rejection.message),
        }
    }
    panic!("{id}: the resolver takes one of the offers, not {refused:?}")
}
