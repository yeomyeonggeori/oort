//! #6067 — the agent reaction switch moves only on a person's full app session
//! (ADR-0200 증보 8 L10 · LA5).
//!
//! Both values — the workspace key `agent_reactions` (`PATCH …/settings`) and the agent's own
//! `agentReactions` (`PUT …/agents/{agent}/profile`) — are tried with every credential that is not
//! a person's full app session, and with a person's session that is neither an administrator nor
//! the agent's profile editor. Each cell asserts the status **and that the stored value did not
//! move** (the workspace key absent, the agent column NULL). The owner's full session is the
//! control that does move them, and the profile GET reads the stored agent value back.
//!
//! `a_person_past_every_other_door_still_needs_the_app_session_marker` (#6122) holds the handlers' own
//! "full app session" judgement by itself: a person past every earlier door, with and without the
//! marker.
//!
//! `an_outside_agents_answer_in_a_one_to_one_stands_for_the_check` (증보 9, #8097) is another door: an
//! outside agent takes a turn and ends it over the Agent Port, and the marks on the message that asked
//! are read after each end.
//!
//! The agent's action arguments and the Agent Port's `oort_action_propose` share one judge —
//! `momo_workspace_actions::action_resolve::tests::no_proposal_can_name_the_agent_reaction_switch`.
//!
//! ```text
//! DATABASE_URL=postgres://… cargo test -p momo-server --test status_reaction_doors_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```

#[path = "common/apps_pg.rs"]
mod apps_pg;
mod common;
#[path = "common/modern_wire.rs"]
mod modern_wire;

use common::{login, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool as app_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

const TEST_JWT_SECRET: &str = "status-reaction-6067-doors-secret";

async fn start_server(pool: PgPool) -> String {
    common::start_server_with_secret(pool, TEST_JWT_SECRET).await
}

// ---------------------------------------------------------------------------
// fixtures (superuser → RLS bypassed)
// ---------------------------------------------------------------------------

fn fresh_handle() -> String {
    format!("p6067{}", &Uuid::new_v4().simple().to_string()[..10])
}

#[allow(dead_code)]
struct Person {
    id: Uuid,
    email: String,
    handle: String,
}

async fn seed_workspace(su: &PgPool) -> Uuid {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(workspace.to_string())
        .execute(su)
        .await
        .expect("seed workspace");
    workspace
}

async fn seed_human(su: &PgPool, workspace: Uuid, role: &str, display: &str) -> Person {
    let id = Uuid::new_v4();
    let handle = fresh_handle();
    let email = format!("{id}@doors6067.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(display)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, password_hash) \
         VALUES ($1, $2, $3, momo_password_hash($4))",
    )
    .bind(id)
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
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace membership");
    Person { id, email, handle }
}

/// An agent member with a workspace row (`role` is what its membership says).
async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid, role: &str) -> Person {
    let id = Uuid::new_v4();
    let handle = fresh_handle();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(id)
    .bind(workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, \
                            max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50, $3)",
    )
    .bind(id)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed agent workspace membership");
    Person {
        id,
        email: String::new(),
        handle,
    }
}

async fn seed_profile(su: &PgPool, workspace: Uuid, agent: Uuid, by: Uuid) {
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, instructions, updated_by) \
         VALUES ($1, $2, '', $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(by)
    .execute(su)
    .await
    .expect("seed agent profile");
}

/// (workspace key as stored, agent column as stored)
async fn stored(su: &PgPool, workspace: Uuid, agent: Uuid) -> (Option<Value>, Option<String>) {
    let key: Option<Value> =
        sqlx::query_scalar("SELECT settings->'agent_reactions' FROM workspace WHERE id = $1")
            .bind(workspace)
            .fetch_one(su)
            .await
            .expect("workspace key");
    let column: Option<String> =
        sqlx::query_scalar("SELECT agent_reactions FROM agent WHERE member_id = $1")
            .bind(agent)
            .fetch_one(su)
            .await
            .expect("agent column");
    (key, column)
}

/// The two writes, as one credential presents them. Returns (settings status, profile status).
async fn try_both(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    workspace: Uuid,
    agent: Uuid,
) -> (u16, u16) {
    let settings = http
        .patch(format!("{base}/v1/workspaces/{workspace}/settings"))
        .bearer_auth(token)
        .json(&json!({"agent_reactions": "free"}))
        .send()
        .await
        .expect("settings patch")
        .status()
        .as_u16();
    let profile = http
        .put(format!(
            "{base}/v1/workspaces/{workspace}/agents/{agent}/profile"
        ))
        .bearer_auth(token)
        .json(&json!({"instructions": "", "agentReactions": "free"}))
        .send()
        .await
        .expect("profile put")
        .status()
        .as_u16();
    (settings, profile)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn only_a_persons_full_session_moves_the_agent_reaction_switch() {
    use momo_auth::{issue_dev_card_in_tx, DevTool, NewDevCard, DEV_FIXED_POLICY, DEV_SCOPES};
    use momo_db::{with_tenant_tx, DbError};

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = app_pool().await;
    let ws = seed_workspace(&su).await;
    let owner = seed_human(&su, ws, "owner", "김도현").await;
    let member = seed_human(&su, ws, "member", "강수아").await;
    let agent = seed_agent(&su, ws, owner.id, "member").await;
    seed_profile(&su, ws, agent.id, owner.id).await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let owner_token = login(&http, &base, ws, &owner.email).await;
    let member_token = login(&http, &base, ws, &member.email).await;
    let untouched = (None, None);
    assert_eq!(stored(&su, ws, agent.id).await, untouched);

    let mut cells: Vec<(String, String)> = Vec::new();
    // A person's session, but neither administrator nor the agent's profile editor.
    cells.push(("member's full session".into(), member_token.clone()));
    // The two narrow tokens of the owner.
    for mint in ["/v1/auth/push-action-token", "/v1/auth/push-fetch-token"] {
        let response = http
            .post(format!("{base}{mint}"))
            .bearer_auth(&owner_token)
            .send()
            .await
            .expect("mint a narrow token");
        let body: Value = response.json().await.expect("narrow token body");
        let token = body["token"]
            .as_str()
            .unwrap_or_else(|| panic!("{mint}: {body}"));
        cells.push((mint.to_string(), token.to_string()));
    }
    // The owner's developer card, full scopes.
    let card = {
        let new = NewDevCard {
            label: "도현 맥북 터미널".to_string(),
            tool: DevTool::Cli,
            scopes: DEV_SCOPES.iter().map(|scope| scope.to_string()).collect(),
            channel_ids: None,
            expires_in_days: 30,
        };
        let holder = owner.id;
        with_tenant_tx(&app, ws, move |conn| {
            Box::pin(async move {
                Ok::<_, DbError>(
                    issue_dev_card_in_tx(conn, ws, holder, &new, DEV_FIXED_POLICY).await?,
                )
            })
        })
        .await
        .expect("card transaction")
        .expect("an owner may hold a developer card")
        .secret
    };
    cells.push(("developer card (full)".into(), card.clone()));
    // The agent's own bearer.
    let bearer = momo_auth::mint_agent_bearer(ws).expect("mint agent bearer");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), \
                 ARRAY['agent:port:connect','agent:runs:callback','agent:messages:write'], \
                 'status-reaction-6067')",
    )
    .bind(ws)
    .bind(agent.id)
    .bind(&bearer)
    .execute(&su)
    .await
    .expect("seed agent bearer");
    cells.push(("agent bearer".into(), bearer));

    let mut table = Vec::new();
    for (label, token) in &cells {
        let (settings, profile) = try_both(&http, &base, token, ws, agent.id).await;
        table.push(format!("{label}: settings {settings}, profile {profile}"));
        assert!(
            matches!(settings, 401 | 403),
            "{label}: settings PATCH answered {settings}"
        );
        assert!(
            matches!(profile, 401 | 403),
            "{label}: profile PUT answered {profile}"
        );
        assert_eq!(
            stored(&su, ws, agent.id).await,
            untouched,
            "{label}: a value moved"
        );
    }

    // The person's MCP: its catalog has no tool that writes settings or a profile, and a call
    // by such a name is an error that moves nothing.
    let mcp = |body: Value| {
        http.post(format!("{base}/v1/mcp/me"))
            .bearer_auth(&card)
            .header("Accept", "application/json, text/event-stream")
            .header("MCP-Protocol-Version", "2025-11-25")
            .json(&body)
            .send()
    };
    let listed: Value = mcp(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}))
        .await
        .expect("tools/list")
        .json()
        .await
        .unwrap_or(Value::Null);
    let names: Vec<String> = listed["result"]["tools"]
        .as_array()
        .map(|tools| {
            tools
                .iter()
                .filter_map(|t| t["name"].as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    assert!(!names.is_empty(), "the human MCP lists its tools: {listed}");
    assert!(
        names.iter().all(|name| !name.contains("setting")
            && !name.contains("profile")
            && !name.contains("reaction")),
        "{names:?}"
    );
    let called: Value = mcp(json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": {"name": "oort_me_settings_update", "arguments": {"agent_reactions": "free"}}
    }))
    .await
    .expect("tools/call")
    .json()
    .await
    .unwrap_or(Value::Null);
    assert!(
        called.get("error").is_some() || called["result"]["isError"] == json!(true),
        "an unknown tool is an error: {called}"
    );
    table.push(format!(
        "human MCP: tools {names:?}, unknown settings tool → error"
    ));
    assert_eq!(
        stored(&su, ws, agent.id).await,
        untouched,
        "human MCP: a value moved"
    );
    println!("STATUS-REACTION-6067 DOORS\n{}", table.join("\n"));

    // The control: the owner's full session moves both, and the profile GET reads it back.
    assert_eq!(
        try_both(&http, &base, &owner_token, ws, agent.id).await,
        (200, 200)
    );
    assert_eq!(
        stored(&su, ws, agent.id).await,
        (Some(json!("free")), Some("free".to_string()))
    );
    let profile: Value = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/agents/{}/profile",
            agent.id
        ))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("profile get")
        .json()
        .await
        .expect("profile body");
    assert_eq!(
        profile["profile"]["agentReactions"],
        json!("free"),
        "{profile}"
    );
    // null follows the workspace again; an unknown word is a 400 that stores nothing.
    let cleared = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{}/profile",
            agent.id
        ))
        .bearer_auth(&owner_token)
        .json(&json!({"instructions": "", "agentReactions": null}))
        .send()
        .await
        .expect("clear");
    assert_eq!(cleared.status(), 200);
    let body: Value = cleared.json().await.expect("cleared body");
    assert_eq!(body["profile"]["agentReactions"], Value::Null, "{body}");
    let refused = http
        .patch(format!("{base}/v1/workspaces/{ws}/settings"))
        .bearer_auth(&owner_token)
        .json(&json!({"agent_reactions": true}))
        .send()
        .await
        .expect("bad word");
    assert_eq!(refused.status(), 400);
    assert_eq!(stored(&su, ws, agent.id).await, (Some(json!("free")), None));
}

/// #6122 (review M4 of #6120): the second layer, reached directly. Every cell of the test above is
/// refused by an earlier door (`require_human`, the operator check, the route's narrow-token
/// allow list), so the handler's own "a person's full app session" judgement could be deleted and
/// that test would stay green. Here the request has **passed every earlier door** — the workspace
/// owner, who is an operator and the agent's profile editor — and differs from the control only by
/// the missing `FullPersonSession` marker (a developer token, the two push tokens and the human MCP
/// all arrive that way). The refusal must be the handler's own sentence and nothing may move.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn a_person_past_every_other_door_still_needs_the_app_session_marker() {
    use axum::extract::{Path, Query, State};
    use axum::response::IntoResponse;
    use axum::{Extension, Json};
    use momo_auth::{Principal, PrincipalKind};
    use momo_server::auth::FullPersonSession;
    use momo_server::routes::{agents, workspace_settings};

    async fn answer<R: IntoResponse>(
        result: Result<R, momo_server::error::ApiError>,
    ) -> (u16, String) {
        let response = match result {
            Ok(ok) => ok.into_response(),
            Err(error) => error.into_response(),
        };
        let status = response.status().as_u16();
        let body = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap_or_default();
        (status, String::from_utf8_lossy(&body).into_owned())
    }

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = app_pool().await;
    let ws = seed_workspace(&su).await;
    let owner = seed_human(&su, ws, "owner", "김도현").await;
    let agent = seed_agent(&su, ws, owner.id, "member").await;
    seed_profile(&su, ws, agent.id, owner.id).await;
    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    );
    let person = Principal {
        member_id: owner.id,
        workspace_id: ws,
        token_id: None,
        scopes: Vec::new(),
        kind: PrincipalKind::Human,
    };
    let settings = |marked: bool| {
        workspace_settings::patch(
            State(state.clone()),
            Extension(person.clone()),
            marked.then_some(Extension(FullPersonSession)),
            Path(ws.to_string()),
            Query(serde_json::from_value(json!({})).expect("empty query")),
            Json(json!({"agent_reactions": "free"})),
        )
    };
    let profile = |marked: bool| {
        agents::put_profile(
            State(state.clone()),
            Extension(person.clone()),
            marked.then_some(Extension(FullPersonSession)),
            Path((ws.to_string(), agent.id.to_string())),
            Json(
                serde_json::from_value(json!({"instructions": "", "agentReactions": "free"}))
                    .expect("profile body"),
            ),
        )
    };

    let (status, body) = answer(settings(false).await).await;
    assert_eq!(status, 403, "settings without the marker: {body}");
    assert!(
        body.contains("agent_reactions can only be changed from a person's app session"),
        "the settings handler's own refusal, not another door's: {body}"
    );
    let (status, body) = answer(profile(false).await).await;
    assert_eq!(status, 403, "profile without the marker: {body}");
    assert!(
        body.contains("agentReactions can only be changed from a person's app session"),
        "the profile handler's own refusal, not another door's: {body}"
    );
    assert_eq!(
        stored(&su, ws, agent.id).await,
        (None, None),
        "nothing moved without the marker"
    );

    // The control: the same person, the same bodies, with the marker.
    let (status, body) = answer(settings(true).await).await;
    assert_eq!(status, 200, "settings with the marker: {body}");
    let (status, body) = answer(profile(true).await).await;
    assert_eq!(status, 200, "profile with the marker: {body}");
    assert_eq!(
        stored(&su, ws, agent.id).await,
        (Some(json!("free")), Some("free".to_string()))
    );
}

// ---------------------------------------------------------------------------
// 증보 9 (#8097) — an outside agent ends its turn in a 1:1
// ---------------------------------------------------------------------------

/// How an outside agent ends a turn it took.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum End {
    /// `oort_run_complete` with a body: the server posts it as the answer.
    WithBody,
    /// The answer goes up first, over REST and under the run (`runId`); the end carries no body.
    PostedUnderTheRun,
    /// `oort_message_post`, which ties a post to no run when it stands where the agent was asked
    /// (ADR-0226 D2), and an end with no body: the server cannot tell that it is this run's answer.
    PostedWithNoRun,
    /// An end with no body and nothing said.
    Silent,
}

/// The whole road of an outside agent: a person writes to it, `oort_job_start` takes the turn (the eye
/// goes on), the agent ends it. In a 1:1 the answer that stands under the run takes the check's place;
/// where none does, and in a channel, the check goes on as before.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn an_outside_agents_answer_in_a_one_to_one_stands_for_the_check() {
    const EYE: &str = "\u{1F440}";
    const CHECK: &str = "\u{2705}";
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let base = apps_pg::start_server(app_pool().await, apps_pg::ServerOptions::hosted_open()).await;
    let http = reqwest::Client::new();
    let ws = seed_workspace(&su).await;
    let (person, person_jwt) = apps_pg::seed_human(&su, ws, "member", "이도현").await;
    let channel = apps_pg::seed_channel(&su, ws, "public", &[person]).await;
    let dm = apps_pg::seed_channel(&su, ws, "dm", &[person]).await;
    let agent = apps_pg::seed_hosted_agent(&su, ws, person, "grok", &[channel], true, false).await;
    for room in [channel, dm] {
        apps_pg::join_channel(&su, ws, room, agent.id).await;
    }
    let rest_bearer = apps_pg::seed_generic_agent_bearer(&su, ws, agent.id).await;
    let wire = modern_wire::Wire::new(&base, agent.bearer.as_deref().expect("a live connection"));

    let post = |room: Uuid, token: String, body: Value| {
        let request = http
            .post(format!(
                "{base}/v1/workspaces/{ws}/channels/{room}/messages"
            ))
            .bearer_auth(token)
            .json(&body);
        async move {
            let response = request.send().await.expect("send");
            let status = response.status().as_u16();
            let value: Value = response.json().await.expect("send body");
            assert_eq!(status, 201, "send: {value}");
            Uuid::parse_str(value["id"].as_str().expect("id")).expect("message uuid")
        }
    };
    let marks = |message: Uuid| {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, String>(
                "SELECT emoji FROM reaction WHERE message_id = $1 AND member_id = $2 ORDER BY emoji",
            )
            .bind(message)
            .bind(agent.id)
            .fetch_all(&su)
            .await
            .expect("marks")
        }
    };

    for (room, end, left) in [
        (dm, End::WithBody, None),
        (dm, End::PostedUnderTheRun, None),
        (dm, End::PostedWithNoRun, Some(CHECK)),
        (dm, End::Silent, Some(CHECK)),
        (channel, End::WithBody, Some(CHECK)),
    ] {
        let at = format!("{end:?}, one_to_one={}", room == dm);
        let asked = post(
            room,
            person_jwt.clone(),
            json!({"clientMsgId": Uuid::new_v4(), "body": format!("@{} 정리해줄래요?", agent.handle)}),
        )
        .await;
        let started = wire.job_start().await;
        assert!(started.is_ok(), "{at}: {started:?}");
        let handle = started.structured()["job"]["leaseHandle"]
            .as_str()
            .unwrap_or_else(|| panic!("{at}: the turn is handed over: {started:?}"))
            .to_string();
        let run: Uuid = sqlx::query_scalar(
            "SELECT id FROM agent_run WHERE workspace_id = $1 AND trigger_message_id = $2",
        )
        .bind(ws)
        .bind(asked)
        .fetch_one(&su)
        .await
        .expect("the turn's run");
        assert_eq!(marks(asked).await, [EYE], "{at}: taken");

        let mut complete = json!({"leaseHandle": handle, "status": "succeeded"});
        match end {
            End::WithBody => complete["body"] = json!("정리했어요"),
            End::PostedUnderTheRun => {
                post(
                    room,
                    rest_bearer.clone(),
                    json!({"clientMsgId": Uuid::new_v4(), "body": "정리했어요", "runId": run}),
                )
                .await;
            }
            End::PostedWithNoRun => {
                let posted = wire
                    .tool(
                        "oort_message_post",
                        json!({"channelId": room, "clientMsgId": Uuid::new_v4(),
                               "body": "정리했어요", "leaseHandle": handle}),
                    )
                    .await;
                assert!(posted.is_ok(), "{at}: {posted:?}");
            }
            End::Silent => {}
        }
        // The same completion twice: a retry says the same and leaves the same.
        for time in ["first", "again"] {
            let ended = wire.tool("oort_run_complete", complete.clone()).await;
            assert!(ended.is_ok(), "{at} {time}: {ended:?}");
            assert_eq!(ended.structured()["status"], json!("succeeded"), "{at}");
            assert_eq!(
                marks(asked).await,
                left.into_iter().collect::<Vec<_>>(),
                "{at} {time}"
            );
        }
    }
}
