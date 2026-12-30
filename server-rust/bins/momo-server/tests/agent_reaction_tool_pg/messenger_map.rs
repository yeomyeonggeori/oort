//! The two tools of the product's own guide at the Agent Port (ADR-0230 D2 4 · D3 · 증보 2026-12-30, #8097), over real TCP.
//!
//! | test | what turns it red |
//! |---|---|
//! | `an_outside_agent_finds_and_reads_within_one_share` | leave out `answer_in_tx`'s count, or give the turned-off part |
//! | `one_scope_short_or_switched_off_there_is_no_such_tool` | drop the connect scope, or the switch, from the view |
//! | `r58_the_guide_matrix` | a person's session let in at the door, or a run that is over |

use super::*;
use momo_mcp::MAP_TOOLS;
use momo_workspace_actions::messenger_map_switches::MapSettings;

async fn guided(w: World, settings: MapSettings) -> World {
    let base = state(app_pool().await).with_messenger_map(settings);
    let base = serve_state_with_connect_info(base).await;
    World { base, ..w }
}

async fn find(w: &World, bearer: &str, handle: &str, query: &str) -> (u16, Value) {
    call(
        w,
        bearer,
        MAP_TOOLS[0],
        json!({"handle": handle, "query": query}),
    )
    .await
}

async fn page(w: &World, bearer: &str, handle: &str, path: &str) -> (u16, Value) {
    call(
        w,
        bearer,
        MAP_TOOLS[1],
        json!({"handle": handle, "path": path}),
    )
    .await
}

async fn looks(w: &World) -> i64 {
    let sql =
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'messenger_map.call'";
    count(&w.su, sql, &[w.ws]).await
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (DATABASE_URL) + bootstrap_roles.sql"]
async fn an_outside_agent_finds_and_reads_within_one_share() {
    let w = guided(world().await, MapSettings::on_with(&[])).await;
    let bearer = w.agent.bearer.clone();
    let tools = listed(&w, &bearer).await;
    assert!(
        MAP_TOOLS
            .iter()
            .all(|name| tools.iter().any(|tool| tool == name)),
        "{tools:?}"
    );
    let (_, _, handle) = mentioned_run(&w).await;

    let (status, found) = find(&w, &bearer, &handle, "답글로 달아").await;
    let guide = ok(status, &found)["guide"]
        .as_str()
        .expect("the guide")
        .to_owned();
    assert!(guide.contains("help/reply"), "{guide}");
    let (status, read) = page(&w, &bearer, &handle, "help/reply").await;
    assert_eq!(ok(status, &read)["status"], "ok");
    // What this server has switched off is not there, by the same word as what never was.
    let (status, off) = page(&w, &bearer, &handle, "help/bring-assistant").await;
    assert_eq!(ok(status, &off)["status"], "not_found");
    // The fourth, whichever of the two it is.
    for (status, fourth) in [
        find(&w, &bearer, &handle, "답글").await,
        page(&w, &bearer, &handle, "help/reply").await,
    ] {
        let fourth = ok(status, &fourth);
        assert_eq!(
            (&fourth["status"], &fourth["guide"]),
            (&json!("spent"), &json!(""))
        );
    }
    assert_eq!(looks(&w).await, 3);
    let by: i64 = count(
        &w.su,
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'messenger_map.call' \
            AND actor_member_id = $2 AND via_token_id = $3",
        &[w.ws, w.agent.id, w.agent.token],
    )
    .await;
    assert_eq!(by, 3, "each names the agent and its credential");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (DATABASE_URL) + bootstrap_roles.sql"]
async fn one_scope_short_or_switched_off_there_is_no_such_tool() {
    let w = guided(world().await, MapSettings::on_with(&[])).await;
    let bearer = w.agent.bearer.clone();
    let (_, _, handle) = mentioned_run(&w).await;
    // Neither half is ever without the connect scope: the tables refuse it. (What the port would do is measured beside
    // `guide_in_view`.)
    for (table, column, key, kept_by) in [
        (
            "hosted_agent_connection",
            "approved_scopes",
            "agent_member_id",
            "hosted_agent_connection_scopes_ck",
        ),
        (
            "token",
            "scopes",
            "actor_member_id",
            "token_hosted_binding_ck",
        ),
    ] {
        let bare = format!(
            "UPDATE {table} SET {column} = array_remove({column}, 'agent:port:connect') WHERE {key} = $1"
        );
        let bare = sqlx::query(&bare).bind(w.agent.id).execute(&w.su).await;
        let bare = bare.expect_err("a half without its reach").to_string();
        assert!(bare.contains(kept_by), "{bare}");
    }
    let scope = "messages:read";
    for (table, column, key) in [
        (
            "hosted_agent_connection",
            "approved_scopes",
            "agent_member_id",
        ),
        ("token", "scopes", "actor_member_id"),
    ] {
        let set = |to: &str| format!("UPDATE {table} SET {column} = {to} WHERE {key} = $1");
        let gone = set(&format!("array_remove({column}, '{scope}')"));
        exec(&w.su, &gone, &[w.agent.id]).await;
        let why = format!("{table} without {scope}");
        unlisted(&w, &bearer, &why).await;
        for asked in both(&handle) {
            let (status, answer) = wire(&w, &bearer, "tools/call", asked).await;
            assert_ne!(status, 200, "{why}: {answer}");
            assert!(!answer.contains("help/reply"), "{why}: {answer}");
        }
        let back = set(&format!("array_append({column}, '{scope}')"));
        exec(&w.su, &back, &[w.agent.id]).await;
    }
    assert_eq!(looks(&w).await, 0);
    let (status, found) = find(&w, &bearer, &handle, "답글").await;
    assert_eq!(
        ok(status, &found)["status"],
        "ok",
        "with all of them it answers"
    );

    // Off: like a tool that never was, in the list and by name.
    let w = guided(w, MapSettings::default()).await;
    unlisted(&w, &bearer, "switched off").await;
    let (status, off) = find(&w, &bearer, &handle, "답글").await;
    let (_, unknown) = call(&w, &bearer, "oort_no_such_tool", json!({})).await;
    assert_eq!((status, &off["error"]), (400, &unknown["error"]));
    assert_eq!(looks(&w).await, 1);
}

/// `R58`: the agent for the run it holds, and nobody else.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (DATABASE_URL) + bootstrap_roles.sql"]
async fn r58_the_guide_matrix() {
    let w = guided(world().await, MapSettings::on_with(&[])).await;
    let table = include_str!("../../../../../docs/api/permission-matrix.golden.json");
    let table: Value = serde_json::from_str(table).expect("the permission table");
    let mut rows = table["rows"].as_array().expect("rows").iter();
    let row = rows.find(|row| row["id"] == "R58").expect("R58");
    let (_, _, handle) = mentioned_run(&w).await;

    let elsewhere = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1,$2,$2)")
        .bind(elsewhere)
        .bind(format!("map-{}", elsewhere.simple()))
        .execute(&w.su)
        .await
        .expect("another workspace");
    let mut asked = 0;
    for (role, ws, inside, in_channel) in [
        ("workspace_admin", w.ws, "admin", Some("member")),
        ("channel_admin", w.ws, "member", Some("admin")),
        ("member", w.ws, "member", Some("member")),
        ("guest", w.ws, "guest", Some("member")),
        ("operator", elsewhere, "owner", None),
    ] {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
             VALUES($1,$2,'human',$3,$4)",
        )
        .bind(id)
        .bind(ws)
        .bind(role)
        .bind(format!("p-{}", &id.simple().to_string()[..8]))
        .execute(&w.su)
        .await
        .expect("a person");
        sqlx::query(
            "INSERT INTO workspace_membership(workspace_id, member_id, role) \
             VALUES($1,$2,$3::membership_role)",
        )
        .bind(ws)
        .bind(id)
        .bind(inside)
        .execute(&w.su)
        .await
        .expect("their role");
        if let Some(seat) = in_channel {
            sqlx::query(
                "INSERT INTO membership(workspace_id, channel_id, member_id, role) \
                 VALUES($1,$2,$3,$4::membership_role)",
            )
            .bind(ws)
            .bind(w.channel)
            .bind(id)
            .bind(seat)
            .execute(&w.su)
            .await
            .expect("their seat");
        }
        let session = momo_auth::sign_access(id, ws, &[], TEST_JWT_SECRET)
            .expect("sign")
            .token;
        sqlx::query(
            "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
             VALUES($1,'session',$2,digest($3::text,'sha256'),ARRAY[]::text[],'r58')",
        )
        .bind(ws)
        .bind(id)
        .bind(&session)
        .execute(&w.su)
        .await
        .expect("their session");
        refused(&w, &session, &handle, role).await;
        assert_eq!(row["roles"][role], "×");
        asked += 1;
    }
    // Whoever owns the agent, with their own session.
    refused(&w, &w.human_jwt, &handle, "owner").await;
    assert_eq!(row["roles"]["owner"], "×");
    assert_eq!(
        looks(&w).await,
        0,
        "whoever was refused left no look behind"
    );

    let (status, found) = find(&w, &w.agent.bearer, &handle, "답글").await;
    assert_eq!(ok(status, &found)["status"], "ok");
    assert_eq!(row["roles"]["self_agent"], "◐");
    assert_eq!(asked + 2, 7);

    // Its condition: a run of its own that is not over.
    refused(&w, &w.other.bearer, &handle, "somebody else's run").await;
    let done = json!({"leaseHandle": handle, "status": "succeeded", "body": "확인했어요."});
    let (status, done) = call(&w, &w.agent.bearer, "oort_run_complete", done).await;
    ok(status, &done);
    refused(&w, &w.agent.bearer, &handle, "a run that is over").await;
    assert_eq!(looks(&w).await, 1);
}

async fn refused(w: &World, bearer: &str, handle: &str, who: &str) {
    for asked in both(handle) {
        let (status, answer) = wire(w, bearer, "tools/call", asked).await;
        assert!(
            [401, 403, 409].contains(&status),
            "{who}: {status} {answer}"
        );
        assert!(!answer.contains("help/reply"), "{who}: {answer}");
    }
}

/// A call of each of the two that would find something.
fn both(handle: &str) -> [Value; 2] {
    [
        json!({"name": MAP_TOOLS[0], "arguments": {"handle": handle, "query": "답글"}}),
        json!({"name": MAP_TOOLS[1], "arguments": {"handle": handle, "path": "help/reply"}}),
    ]
}

async fn unlisted(w: &World, bearer: &str, why: &str) {
    let (_, list) = wire(w, bearer, "tools/list", json!({})).await;
    assert!(!list.contains("oort_map"), "{why}: {list}");
}

/// The answer as it came: whoever is turned away at the door is given no JSON.
async fn wire(w: &World, bearer: &str, method: &str, params: Value) -> (u16, String) {
    let mut request = w
        .http
        .post(format!("{}{PATH}", w.base))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MODERN_VERSION)
        .header("mcp-method", method)
        .bearer_auth(bearer);
    if let Some(name) = params["name"].as_str() {
        request = request.header("mcp-name", name);
    }
    let response = request.json(&body(method, params)).send().await;
    let response = response.expect("the port");
    (
        response.status().as_u16(),
        response.text().await.expect("a body"),
    )
}
