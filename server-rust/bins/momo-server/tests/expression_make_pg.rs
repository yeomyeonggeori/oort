//! #8136 (ADR-0218 §22) — the send request's `expressionMake` field and the server-owned
//! `props.expressionMake` marker, on a real PostgreSQL and a real Axum router (`momo_app`, NOBYPASSRLS).
//!
//! | test | what it proves | revert that makes it red |
//! |---|---|---|
//! | `a_persons_session_marks_the_message_and_nothing_else_can` | a person's session → 201 and the boolean on the echo and the row; an agent bearer → the coded 400 and no row; a forged `props` string is dropped for both; a retry answers the first message | drop the session judgement in `routes::expression_make`; take the key off `is_server_owned_props_key` |
//! | `a_marked_request_is_not_folded_into_a_queued_dm_turn` | an ordinary second DM message joins the queued turn (control), a marked one gets a run of its own with itself as the trigger | drop the `message_is_make_request_in_tx` question from the DM coalescing |
//! | `an_app_icon_request_is_the_same_marker_and_is_refused_while_none_are_made` | ADR-0240 D2 (#8158): 201 with the boolean where they are made, a turn of its own; off, with `expressionMake`, or from an agent → the coded 400 and no row | drop `made_here` or `one_thing` in `judge`, the second key of `message_is_make_request_in_tx` |
//!
//! `#[ignore]` — needs a real PostgreSQL 18 + pgvector (superuser URL); run on an isolated database:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test expression_make_pg -- --ignored --test-threads=1
//! ```

#[path = "common/apps_pg.rs"]
mod apps_pg;

use apps_pg::*;
use momo_db::sqlx;
use momo_db::PgPool;
use serde_json::{json, Value};
use uuid::Uuid;

struct Room {
    su: PgPool,
    url: String,
    person_jwt: String,
    channel: Uuid,
    agent: Uuid,
    agent_bearer: String,
}

/// A person and the co-hosted Hermes in their 1:1 DM.
async fn room() -> Room {
    room_with(ServerOptions::default()).await
}

async fn room_with(options: ServerOptions) -> Room {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let workspace = seed_workspace(&su).await;
    let (person, person_jwt) = seed_human(&su, workspace, "member", "이도현").await;
    let agent = seed_cohosted_agent(&su, workspace, person, "hermes")
        .await
        .id;
    let channel = seed_channel(&su, workspace, "dm", &[person, agent]).await;
    let agent_bearer = seed_generic_agent_bearer(&su, workspace, agent).await;
    let base = start_server(momo_app_pool().await, options).await;
    Room {
        url: format!("{base}/v1/workspaces/{workspace}/channels/{channel}/messages"),
        su,
        person_jwt,
        channel,
        agent,
        agent_bearer,
    }
}

impl Room {
    async fn post(&self, bearer: &str, extra: Value) -> (u16, Value) {
        let mut body =
            json!({ "clientMsgId": Uuid::new_v4(), "body": "이모티콘을 만들어 주세요." });
        for (key, value) in extra.as_object().expect("object") {
            body[key] = value.clone();
        }
        let response = reqwest::Client::new()
            .post(&self.url)
            .bearer_auth(bearer)
            .json(&body)
            .send()
            .await
            .expect("send");
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn stored(&self, echo: &Value) -> Value {
        sqlx::query_scalar("SELECT props FROM message WHERE id = $1::text::uuid")
            .bind(echo["id"].as_str().expect("message id"))
            .fetch_one(&self.su)
            .await
            .expect("stored props")
    }

    async fn messages(&self) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id = $1")
            .bind(self.channel)
            .fetch_one(&self.su)
            .await
            .expect("count messages")
    }

    async fn triggers(&self) -> Vec<Uuid> {
        sqlx::query_scalar(
            "SELECT trigger_message_id FROM agent_run \
              WHERE channel_id = $1 AND agent_member_id = $2 ORDER BY created_at, id",
        )
        .bind(self.channel)
        .bind(self.agent)
        .fetch_all(&self.su)
        .await
        .expect("runs")
    }
}

fn id_of(echo: &Value) -> Uuid {
    echo["id"].as_str().expect("id").parse().expect("uuid")
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#8136)"]
async fn a_persons_session_marks_the_message_and_nothing_else_can() {
    let room = room().await;
    let client_msg_id = Uuid::new_v4();
    let marked = json!({ "clientMsgId": client_msg_id, "expressionMake": true });
    let (status, echo) = room.post(&room.person_jwt, marked).await;
    assert_eq!(status, 201, "{echo}");
    assert_eq!(echo["props"]["expressionMake"], json!(true));
    assert_eq!(room.stored(&echo).await["expressionMake"], json!(true));

    // A retry answers the stored message, whatever the field says now.
    let (status, again) = room
        .post(&room.person_jwt, json!({ "clientMsgId": client_msg_id }))
        .await;
    assert_eq!(status, 201, "{again}");
    assert_eq!(again["id"], echo["id"]);
    assert_eq!(room.stored(&again).await["expressionMake"], json!(true));

    let before = room.messages().await;
    for (label, bearer, extra) in [
        (
            "an agent bearer",
            &room.agent_bearer,
            json!({ "expressionMake": true }),
        ),
        (
            "a request with a photo",
            &room.person_jwt,
            json!({ "expressionMake": true, "attachmentIds": [Uuid::new_v4()] }),
        ),
    ] {
        let (status, body) = room.post(bearer, extra).await;
        assert_eq!(status, 400, "{label}: {body}");
        assert_eq!(
            body["error"]["code"], "expression_make_not_allowed",
            "{label}: {body}"
        );
        assert_eq!(room.messages().await, before, "{label}: nothing is stored");
    }

    // What an app meets on a server that does not know its key yet: refused whole, without our code.
    let (status, body) = room
        .post(&room.person_jwt, json!({ "aKeyFromTomorrow": true }))
        .await;
    assert_eq!(status, 422, "an unknown key: {body}");
    assert!(body["error"]["code"].is_null(), "an unknown key: {body}");
    assert_eq!(
        room.messages().await,
        before,
        "an unknown key: nothing is stored"
    );

    // A forged map entry is dropped and the send answers as it always did.
    for bearer in [&room.person_jwt, &room.agent_bearer] {
        let (status, echo) = room
            .post(
                bearer,
                json!({ "props": { "expressionMake": "true", "note": "kept" } }),
            )
            .await;
        assert_eq!(status, 201, "{echo}");
        let stored = room.stored(&echo).await;
        assert!(stored.get("expressionMake").is_none(), "{stored}");
        assert_eq!(stored["note"], "kept");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#8136)"]
async fn a_marked_request_is_not_folded_into_a_queued_dm_turn() {
    let room = room().await;
    let (_, first) = room.post(&room.person_jwt, json!({ "body": "안녕" })).await;
    let (_, second) = room
        .post(&room.person_jwt, json!({ "body": "반가워" }))
        .await;
    assert!(second["id"].is_string(), "{second}");
    assert_eq!(
        room.triggers().await,
        vec![id_of(&first)],
        "control: the second message joined the queued turn"
    );
    let (status, make) = room
        .post(&room.person_jwt, json!({ "expressionMake": true }))
        .await;
    assert_eq!(status, 201, "{make}");
    assert_eq!(room.triggers().await, vec![id_of(&first), id_of(&make)]);

    // Where the app finds the run it asked for: the agent's history. The conversation's own run list is
    // the work list and never holds a message's run (the composer once waited on it for good).
    let channel = room.url.trim_end_matches("/messages");
    let workspace = channel.split("/channels/").next().expect("workspace url");
    let read = |url: String| async {
        reqwest::Client::new()
            .get(url)
            .bearer_auth(&room.person_jwt)
            .send()
            .await
            .expect("read runs")
            .json::<Value>()
            .await
            .expect("runs json")
    };
    let history = read(format!("{workspace}/agents/{}/runs?limit=50", room.agent)).await;
    assert_eq!(
        history["runs"][0]["triggerMessageId"], make["id"],
        "{history}"
    );
    assert_eq!(history["runs"][0]["status"], "queued");
    let work = read(format!("{channel}/agent-runs?limit=20")).await;
    assert_eq!(work["runs"], json!([]));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#8158)"]
async fn an_app_icon_request_is_the_same_marker_and_is_refused_while_none_are_made() {
    let refused = async |room: &Room, bearer: &str, extra: Value| {
        let before = room.messages().await;
        let (status, body) = room.post(bearer, extra.clone()).await;
        assert_eq!(status, 400, "{extra}: {body}");
        assert_eq!(
            body["error"]["code"], "app_icon_make_not_allowed",
            "{extra}: {body}"
        );
        assert_eq!(room.messages().await, before, "{extra}: nothing is stored");
    };
    let shut = room().await;
    refused(&shut, &shut.person_jwt, json!({ "appIconMake": true })).await;

    let room = room_with(ServerOptions {
        app_icons: true,
        ..ServerOptions::default()
    })
    .await;
    let (_, first) = room.post(&room.person_jwt, json!({ "body": "안녕" })).await;
    let (status, echo) = room
        .post(&room.person_jwt, json!({ "appIconMake": true }))
        .await;
    assert_eq!(status, 201, "{echo}");
    assert_eq!(room.stored(&echo).await["appIconMake"], json!(true));
    assert_eq!(
        room.triggers().await,
        vec![id_of(&first), id_of(&echo)],
        "a turn of its own"
    );
    refused(&room, &room.agent_bearer, json!({ "appIconMake": true })).await;
    refused(
        &room,
        &room.person_jwt,
        json!({ "appIconMake": true, "expressionMake": true }),
    )
    .await;
    // The card's own keys are the server's.
    for bearer in [&room.person_jwt, &room.agent_bearer] {
        let props =
            json!({ "kind": "app_icon", "appIcon": "x", "appIconMake": "true", "note": "kept" });
        let (status, echo) = room.post(bearer, json!({ "props": props })).await;
        assert_eq!(status, 201, "{echo}");
        let stored = room.stored(&echo).await;
        for key in ["kind", "appIcon", "appIconMake"] {
            assert!(stored.get(key).is_none(), "{key}: {stored}");
        }
        assert_eq!(stored["note"], "kept");
    }
}
