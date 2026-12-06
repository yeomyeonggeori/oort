//! HD-1 huddle conformance over the real Axum router and PostgreSQL 18.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-server --test huddle_conformance_pg -- --ignored --nocapture
//! ```
//!
//! `DATABASE_URL` is a superuser used for migrations and fixtures. The server
//! itself connects as `momo_app` (NOBYPASSRLS), so lifecycle and cross-tenant
//! assertions exercise the production FORCE-RLS path. Docker/PG execution is
//! intentionally delegated to the orchestrator for #1757.

mod common;

use common::{serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_server::config::LiveKitConfig;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use reqwest::{Client, Method, Response};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_LIVEKIT_KEY: &str = "huddle-conformance-livekit-key";
const TEST_LIVEKIT_SECRET: &str = "huddle-conformance-livekit-secret";

async fn start_server(pool: PgPool, livekit: Option<LiveKitConfig>) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    );
    let state = match livekit {
        Some(config) => state.with_livekit(config),
        None => state,
    };
    serve_state(state).await
}

#[derive(Clone)]
struct Person {
    member: Uuid,
    email: String,
}

struct Fixture {
    workspace: Uuid,
    channel: Uuid,
    alice: Person,
    bob: Person,
    foreign_workspace: Uuid,
    foreign_huddle: Uuid,
}

async fn seed_person(su: &PgPool, workspace: Uuid, label: &str) -> Person {
    let member = Uuid::new_v4();
    let email = format!("{member}@huddle.test");
    sqlx::query(
        "INSERT INTO member \
           (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', $3, $4)",
    )
    .bind(member)
    .bind(workspace)
    .bind(label)
    .bind(format!("huddle-{member}"))
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(member)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human");
    Person { member, email }
}

async fn seed_channel(su: &PgPool, workspace: Uuid, creator: Uuid, members: &[Uuid]) -> Uuid {
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public', $3, $4)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(format!("huddle-{channel}"))
    .bind(creator)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (workspace_id, channel_id, last_seq) VALUES ($1, $2, 0)")
        .bind(workspace)
        .bind(channel)
        .execute(su)
        .await
        .expect("seed channel seq");
    for member in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(workspace)
        .bind(channel)
        .bind(member)
        .execute(su)
        .await
        .expect("seed channel membership");
    }
    channel
}

async fn seed(su: &PgPool) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("huddle-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    let alice = seed_person(su, workspace, "Huddle Alice").await;
    let bob = seed_person(su, workspace, "Huddle Bob").await;
    let channel = seed_channel(su, workspace, alice.member, &[alice.member, bob.member]).await;

    let foreign_workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(foreign_workspace)
        .bind(format!("foreign-{foreign_workspace}"))
        .execute(su)
        .await
        .expect("seed foreign workspace");
    let foreign = seed_person(su, foreign_workspace, "Foreign Huddle").await;
    let foreign_channel =
        seed_channel(su, foreign_workspace, foreign.member, &[foreign.member]).await;
    let foreign_huddle: Uuid = sqlx::query_scalar(
        "INSERT INTO huddle (workspace_id, channel_id, started_by) \
         VALUES ($1, $2, $3) RETURNING id",
    )
    .bind(foreign_workspace)
    .bind(foreign_channel)
    .bind(foreign.member)
    .fetch_one(su)
    .await
    .expect("seed foreign huddle");
    sqlx::query(
        "INSERT INTO huddle_participant (workspace_id, huddle_id, member_id) \
         VALUES ($1, $2, $3)",
    )
    .bind(foreign_workspace)
    .bind(foreign_huddle)
    .bind(foreign.member)
    .execute(su)
    .await
    .expect("seed foreign participant");

    Fixture {
        workspace,
        channel,
        alice,
        bob,
        foreign_workspace,
        foreign_huddle,
    }
}

async fn login(client: &Client, base: &str, workspace: Uuid, person: &Person) -> String {
    common::login(client, base, workspace, &person.email).await
}

async fn api(client: &Client, method: Method, base: &str, path: &str, token: &str) -> Response {
    client
        .request(method, format!("{base}{path}"))
        .bearer_auth(token)
        .send()
        .await
        .expect("huddle request")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn fail_closed_grant_single_active_reentry_and_rls_conformance() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let client = Client::new();

    let closed_base = start_server(app.clone(), None).await;
    let closed_token = login(&client, &closed_base, fixture.workspace, &fixture.alice).await;
    let arbitrary_huddle = Uuid::new_v4();
    for (method, path) in [
        (
            Method::POST,
            format!(
                "/v1/workspaces/{}/channels/{}/huddles",
                fixture.workspace, fixture.channel
            ),
        ),
        (
            Method::GET,
            format!(
                "/v1/workspaces/{}/channels/{}/huddles/active",
                fixture.workspace, fixture.channel
            ),
        ),
        (
            Method::POST,
            format!(
                "/v1/workspaces/{}/huddles/{arbitrary_huddle}/join",
                fixture.workspace
            ),
        ),
        (
            Method::POST,
            format!(
                "/v1/workspaces/{}/huddles/{arbitrary_huddle}/leave",
                fixture.workspace
            ),
        ),
    ] {
        let response = api(&client, method, &closed_base, &path, &closed_token).await;
        assert_eq!(response.status(), 503, "{path} must fail closed");
        let body: Value = response.json().await.expect("503 body");
        assert_eq!(body["error"]["message"], "허들 미구성");
    }

    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let alice_token = login(&client, &base, fixture.workspace, &fixture.alice).await;
    let bob_token = login(&client, &base, fixture.workspace, &fixture.bob).await;
    let start_path = format!(
        "/v1/workspaces/{}/channels/{}/huddles",
        fixture.workspace, fixture.channel
    );
    let (first, second) = tokio::join!(
        api(&client, Method::POST, &base, &start_path, &alice_token),
        api(&client, Method::POST, &base, &start_path, &alice_token),
    );
    let first_status = first.status();
    let second_status = second.status();
    assert!(
        (first_status == 201 && second_status == 200)
            || (first_status == 200 && second_status == 201),
        "concurrent starts must be one create + one idempotent read: {first_status}/{second_status}"
    );
    let first_body: Value = first.json().await.expect("first start body");
    let second_body: Value = second.json().await.expect("second start body");
    let huddle_id = Uuid::parse_str(first_body["huddle"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(second_body["huddle"]["id"], first_body["huddle"]["id"]);
    let active_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM huddle WHERE channel_id = $1 AND ended_at IS NULL",
    )
    .bind(fixture.channel)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(active_count, 1, "partial unique invariant");

    let join_path = format!(
        "/v1/workspaces/{}/huddles/{huddle_id}/join",
        fixture.workspace
    );
    let response = api(&client, Method::POST, &base, &join_path, &alice_token).await;
    assert_eq!(response.status(), 200);
    let joined: Value = response.json().await.expect("join body");
    assert_eq!(joined["livekitUrl"], "ws://127.0.0.1:7880");
    assert_eq!(joined["ttlSeconds"], 600);
    let mut validation = Validation::new(Algorithm::HS256);
    validation.validate_nbf = true;
    let claims = decode::<Value>(
        joined["token"].as_str().unwrap(),
        &DecodingKey::from_secret(TEST_LIVEKIT_SECRET.as_bytes()),
        &validation,
    )
    .expect("LiveKit HS256 signature")
    .claims;
    assert_eq!(claims["iss"], TEST_LIVEKIT_KEY);
    assert_eq!(
        claims["sub"],
        fixture.alice.member.to_string().to_uppercase()
    );
    assert_eq!(
        claims["video"]["room"],
        huddle_id.to_string().to_uppercase()
    );
    assert_eq!(claims["video"]["roomJoin"], true);
    assert_eq!(claims["video"]["canPublish"], true);
    assert_eq!(claims["video"]["canSubscribe"], true);
    assert_eq!(
        claims["exp"].as_i64().unwrap() - claims["nbf"].as_i64().unwrap(),
        600
    );

    assert_eq!(
        api(&client, Method::POST, &base, &join_path, &bob_token)
            .await
            .status(),
        200
    );
    let leave_path = format!(
        "/v1/workspaces/{}/huddles/{huddle_id}/leave",
        fixture.workspace
    );
    assert_eq!(
        api(&client, Method::POST, &base, &leave_path, &alice_token)
            .await
            .status(),
        200
    );
    assert_eq!(
        api(&client, Method::POST, &base, &join_path, &alice_token)
            .await
            .status(),
        200,
        "a member may re-enter after leaving"
    );
    let (history_rows, current_rows): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE left_at IS NULL) \
           FROM huddle_participant WHERE huddle_id = $1 AND member_id = $2",
    )
    .bind(huddle_id)
    .bind(fixture.alice.member)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!((history_rows, current_rows), (2, 1));

    let alice_left = api(&client, Method::POST, &base, &leave_path, &alice_token).await;
    assert_eq!(alice_left.status(), 200);
    assert_eq!(alice_left.json::<Value>().await.unwrap()["ended"], false);
    let bob_left = api(&client, Method::POST, &base, &leave_path, &bob_token).await;
    assert_eq!(bob_left.status(), 200);
    assert_eq!(bob_left.json::<Value>().await.unwrap()["ended"], true);
    let active = api(
        &client,
        Method::GET,
        &base,
        &format!(
            "/v1/workspaces/{}/channels/{}/huddles/active",
            fixture.workspace, fixture.channel
        ),
        &alice_token,
    )
    .await;
    assert_eq!(active.status(), 200);
    assert!(active
        .json::<Value>()
        .await
        .unwrap()
        .get("huddle")
        .is_none());

    let event_counts: Vec<(String, i64)> = sqlx::query_as(
        "SELECT payload->'data'->>'type', count(*) \
           FROM outbox WHERE workspace_id = $1 \
            AND payload->>'channel' LIKE 'ch:%' \
            AND payload->'data'->'payload'->>'huddle_id' ILIKE $2 \
          GROUP BY 1 ORDER BY 1",
    )
    .bind(fixture.workspace)
    .bind(huddle_id.to_string())
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        event_counts,
        vec![
            ("huddle_ended".into(), 1),
            ("huddle_participants_changed".into(), 5),
            ("huddle_started".into(), 1),
        ]
    );
    let audit_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND target_id = $2 \
          AND action IN ('huddle.started','huddle.joined','huddle.left')",
    )
    .bind(fixture.workspace)
    .bind(huddle_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(audit_count, 7);

    let force_rls_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_class WHERE relname IN ('huddle','huddle_participant') \
          AND relrowsecurity AND relforcerowsecurity",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(force_rls_count, 2);
    let foreign_workspace = fixture.foreign_workspace;
    let foreign_huddle = fixture.foreign_huddle;
    let hidden = with_tenant_tx(&app, fixture.workspace, move |conn| {
        Box::pin(async move {
            let huddles: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM huddle WHERE workspace_id = $1 AND id = $2",
            )
            .bind(foreign_workspace)
            .bind(foreign_huddle)
            .fetch_one(&mut *conn)
            .await
            .map_err(DbError::from)?;
            let participants: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM huddle_participant WHERE workspace_id = $1 \
                  AND huddle_id = $2",
            )
            .bind(foreign_workspace)
            .bind(foreign_huddle)
            .fetch_one(&mut *conn)
            .await
            .map_err(DbError::from)?;
            Ok((huddles, participants))
        })
    })
    .await
    .unwrap();
    assert_eq!(hidden, (0, 0), "foreign rows must be invisible under RLS");
}

async fn api_json(
    client: &Client,
    method: Method,
    base: &str,
    path: &str,
    token: &str,
    body: Value,
) -> Response {
    client
        .request(method, format!("{base}{path}"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("huddle record request")
}

/// The record messages of one channel (ADR-0122 증보 D-H5), oldest first: (id, seq, type, state,
/// author, body, props, edited_at is null).
async fn record_messages(
    su: &PgPool,
    channel: Uuid,
) -> Vec<(Uuid, i64, String, String, Uuid, Option<String>, Value, bool)> {
    sqlx::query_as(
        "SELECT id, seq, type::text, state::text, author_member_id, body, props, \
                edited_at IS NULL \
           FROM message WHERE channel_id = $1 AND props ->> 'kind' = 'huddle' ORDER BY seq",
    )
    .bind(channel)
    .fetch_all(su)
    .await
    .expect("record messages")
}

async fn message_frames(su: &PgPool, workspace: Uuid, message: Uuid, frame: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = $3 \
            AND lower(payload->'data'->'payload'->>'id') = lower($2)",
    )
    .bind(workspace)
    .bind(message.to_string())
    .bind(frame)
    .fetch_one(su)
    .await
    .expect("count message frames")
}

/// #2762 / ADR-0122 증보 D-H5 — one record message per huddle, written by the start transaction
/// and turned into the ended line in place by the end transaction.
///
/// * concurrent and retried starts (two people, the same person twice) leave exactly one record
///   message, linked from `huddle.record_message_id`, at the channel's next seq, with one
///   `message.new` frame;
/// * join / leave / re-join write nothing to it; the last leave turns the same id to
///   `state='ended'` with the huddle row's own end time and duration, the distinct participants in
///   first-join order, the older clients' body, one `message.edited` frame, no seq bump and no
///   「수정됨」 (`state` and `edited_at` untouched);
/// * a channel member can reply under it (thread root); a workspace member outside the private
///   channel and another workspace read nothing of it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn record_message_is_one_per_huddle_and_ends_in_place() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let outsider = seed_person(&su, fixture.workspace, "Huddle Outsider").await;
    sqlx::query("UPDATE channel SET kind = 'private' WHERE id = $1")
        .bind(fixture.channel)
        .execute(&su)
        .await
        .expect("make the huddle channel private");
    let client = Client::new();
    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let alice = login(&client, &base, fixture.workspace, &fixture.alice).await;
    let bob = login(&client, &base, fixture.workspace, &fixture.bob).await;
    let outsider_token = login(&client, &base, fixture.workspace, &outsider).await;
    let start_path = format!(
        "/v1/workspaces/{}/channels/{}/huddles",
        fixture.workspace, fixture.channel
    );

    // Concurrent starts by two people and the same person twice, then a retry.
    let (a1, a2, b1) = tokio::join!(
        api(&client, Method::POST, &base, &start_path, &alice),
        api(&client, Method::POST, &base, &start_path, &alice),
        api(&client, Method::POST, &base, &start_path, &bob),
    );
    let mut statuses = vec![a1.status(), a2.status(), b1.status()];
    statuses.sort();
    assert_eq!(statuses, vec![200, 200, 201], "one create, two reads");
    let started: Value = a1.json().await.expect("start body");
    let huddle_id = Uuid::parse_str(started["huddle"]["id"].as_str().unwrap()).unwrap();
    let starter = Uuid::parse_str(started["huddle"]["startedBy"].as_str().unwrap()).unwrap();
    assert_eq!(
        api(&client, Method::POST, &base, &start_path, &alice)
            .await
            .status(),
        200
    );

    let records = record_messages(&su, fixture.channel).await;
    assert_eq!(records.len(), 1, "one record message after retried starts");
    let (record_id, record_seq, kind, state, author, body, props, unedited) = records[0].clone();
    let (linked, started_at, last_seq): (Option<Uuid>, chrono::DateTime<chrono::Utc>, i64) =
        sqlx::query_as(
            "SELECT h.record_message_id, h.started_at, cs.last_seq \
               FROM huddle h JOIN channel_seq cs ON cs.channel_id = h.channel_id \
              WHERE h.id = $1",
        )
        .bind(huddle_id)
        .fetch_one(&su)
        .await
        .expect("huddle row");
    assert_eq!(linked, Some(record_id), "the huddle points at its record");
    assert_eq!(
        (record_seq, last_seq),
        (1, 1),
        "the record took the next seq"
    );
    assert_eq!((kind.as_str(), state.as_str()), ("system", "sent"));
    assert_eq!(author, starter);
    assert_eq!(body.as_deref(), Some("허들을 시작했습니다"));
    assert!(unedited);
    assert_eq!(
        props,
        json!({
            "kind": "huddle",
            "v": 1,
            "huddle_id": huddle_id,
            "state": "live",
            "started_by": starter,
            "started_at": started_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "ended_at": null,
            "duration_s": null,
            "participant_count": 1,
            "participant_ids": [starter],
        })
    );
    assert_eq!(
        message_frames(&su, fixture.workspace, record_id, "message.new").await,
        1
    );

    // Join, leave, re-join: the record is not touched.
    let join_path = format!(
        "/v1/workspaces/{}/huddles/{huddle_id}/join",
        fixture.workspace
    );
    let leave_path = format!(
        "/v1/workspaces/{}/huddles/{huddle_id}/leave",
        fixture.workspace
    );
    for (path, token) in [
        (&join_path, &alice),
        (&join_path, &bob),
        (&leave_path, &alice),
        (&join_path, &alice),
    ] {
        assert_eq!(
            api(&client, Method::POST, &base, path, token)
                .await
                .status(),
            200
        );
    }
    assert_eq!(record_messages(&su, fixture.channel).await, records);
    assert_eq!(
        message_frames(&su, fixture.workspace, record_id, "message.edited").await,
        0
    );

    // A 32-minute huddle ends with the last leave.
    sqlx::query("UPDATE huddle SET started_at = started_at - interval '32 minutes' WHERE id = $1")
        .bind(huddle_id)
        .execute(&su)
        .await
        .expect("age the huddle");
    for token in [&bob, &alice] {
        assert_eq!(
            api(&client, Method::POST, &base, &leave_path, token)
                .await
                .status(),
            200
        );
    }
    let (ended_at, duration_s, last_seq): (chrono::DateTime<chrono::Utc>, i64, i64) =
        sqlx::query_as(
            "SELECT h.ended_at, floor(extract(epoch from (h.ended_at - h.started_at)))::bigint, \
                    cs.last_seq \
               FROM huddle h JOIN channel_seq cs ON cs.channel_id = h.channel_id \
              WHERE h.id = $1",
        )
        .bind(huddle_id)
        .fetch_one(&su)
        .await
        .expect("ended huddle row");
    assert!((32 * 60..33 * 60).contains(&duration_s), "{duration_s}");
    let ended = record_messages(&su, fixture.channel).await;
    assert_eq!(ended.len(), 1, "the end writes no second message");
    let (ended_id, ended_seq, _, ended_state, _, ended_body, ended_props, still_unedited) =
        ended[0].clone();
    assert_eq!((ended_id, ended_seq, last_seq), (record_id, 1, 1));
    assert_eq!(ended_state, "sent", "no 「수정됨」");
    assert!(still_unedited, "no 「수정됨」");
    assert_eq!(ended_body.as_deref(), Some("허들 · 32분"));
    assert_eq!(ended_props["state"], "ended");
    assert_eq!(
        ended_props["ended_at"],
        json!(ended_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
    );
    assert_eq!(ended_props["duration_s"], json!(duration_s));
    assert_eq!(ended_props["participant_count"], json!(2));
    assert_eq!(
        ended_props["participant_ids"],
        json!([fixture.alice.member, fixture.bob.member]),
        "distinct members in first-join order"
    );
    assert_eq!(ended_props["started_at"], props["started_at"]);
    assert_eq!(ended_props["huddle_id"], props["huddle_id"]);
    assert_eq!(
        message_frames(&su, fixture.workspace, record_id, "message.edited").await,
        1
    );
    assert_eq!(
        message_frames(&su, fixture.workspace, record_id, "message.new").await,
        1
    );

    // The record is the huddle's thread root.
    let messages_path = format!(
        "/v1/workspaces/{}/channels/{}/messages",
        fixture.workspace, fixture.channel
    );
    let reply = api_json(
        &client,
        Method::POST,
        &base,
        &messages_path,
        &bob,
        json!({
            "clientMsgId": Uuid::new_v4(),
            "type": "text",
            "body": "회의 메모",
            "rootId": record_id,
        }),
    )
    .await;
    assert_eq!(reply.status(), 201);
    let reply: Value = reply.json().await.expect("reply echo");
    assert_eq!(reply["rootId"], json!(record_id));

    // Reads: a channel member sees it; a workspace member outside the private channel and another
    // workspace see nothing of it.
    let page: Value = api(&client, Method::GET, &base, &messages_path, &alice)
        .await
        .json()
        .await
        .expect("member history");
    assert!(page["messages"]
        .as_array()
        .expect("messages")
        .iter()
        .any(|row| row["id"] == json!(record_id) && row["props"]["state"] == "ended"));
    let refused = api(&client, Method::GET, &base, &messages_path, &outsider_token).await;
    let refused_status = refused.status();
    let refused_body = refused.text().await.unwrap_or_default();
    assert!(
        refused_status == 403 || refused_status == 404,
        "outsider history: {refused_status}"
    );
    assert!(!refused_body.contains(&record_id.to_string()));
    let foreign = with_tenant_tx(&app, fixture.foreign_workspace, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM message WHERE id = $1")
                .bind(record_id)
                .fetch_one(&mut *conn)
                .await
                .map_err(DbError::from)
        })
    })
    .await
    .unwrap();
    assert_eq!(foreign, 0, "another workspace reads nothing of the record");
}

/// #2762 — a failure after the record message and its outbox row are written, inside the start
/// transaction, leaves neither: no huddle, no message, no outbox row, no seq bump. The next start
/// writes exactly one.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn start_failing_after_the_record_write_leaves_no_message_and_no_outbox_row() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let channel = seed_channel(
        &su,
        fixture.workspace,
        fixture.alice.member,
        &[fixture.alice.member],
    )
    .await;
    let function = format!("huddle_record_fail_{}", channel.simple());
    sqlx::query(&format!(
        "CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql AS $f$ \
         BEGIN \
           IF NEW.channel_id = '{channel}'::uuid AND NEW.record_message_id IS NOT NULL THEN \
             RAISE EXCEPTION 'injected failure after the record write'; \
           END IF; \
           RETURN NEW; \
         END $f$"
    ))
    .execute(&su)
    .await
    .expect("failure function");
    sqlx::query(&format!(
        "CREATE TRIGGER {function} BEFORE UPDATE ON huddle \
           FOR EACH ROW EXECUTE FUNCTION {function}()"
    ))
    .execute(&su)
    .await
    .expect("failure trigger");

    let client = Client::new();
    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let alice = login(&client, &base, fixture.workspace, &fixture.alice).await;
    let start_path = format!(
        "/v1/workspaces/{}/channels/{channel}/huddles",
        fixture.workspace
    );
    let failed = api(&client, Method::POST, &base, &start_path, &alice).await;
    let failed_status = failed.status();

    let counts = || async {
        sqlx::query_as::<_, (i64, i64, i64, i64)>(
            "SELECT (SELECT count(*) FROM huddle WHERE channel_id = $1), \
                    (SELECT count(*) FROM message WHERE channel_id = $1), \
                    (SELECT count(*) FROM outbox WHERE partition_key = $1), \
                    (SELECT last_seq FROM channel_seq WHERE channel_id = $1)",
        )
        .bind(channel)
        .fetch_one(&su)
        .await
        .expect("counts")
    };
    let after_failure = counts().await;

    sqlx::query(&format!("DROP TRIGGER {function} ON huddle"))
        .execute(&su)
        .await
        .expect("drop failure trigger");
    sqlx::query(&format!("DROP FUNCTION {function}()"))
        .execute(&su)
        .await
        .expect("drop failure function");

    assert_eq!(failed_status, 500, "the injected failure aborts the start");
    assert_eq!(
        after_failure,
        (0, 0, 0, 0),
        "no huddle, no message, no outbox row, no seq bump"
    );

    let retried = api(&client, Method::POST, &base, &start_path, &alice).await;
    assert_eq!(retried.status(), 201);
    let (huddles, messages, _, last_seq) = counts().await;
    assert_eq!((huddles, messages, last_seq), (1, 1, 1));
    assert_eq!(record_messages(&su, channel).await.len(), 1);
}

async fn workspace_role(su: &PgPool, workspace: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role) \
         ON CONFLICT (workspace_id, member_id) DO UPDATE SET role = EXCLUDED.role",
    )
    .bind(workspace)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace membership");
}

/// The channel's row in the caller's channel list, or `None` when the list does not carry it.
async fn listed_channel(
    client: &Client,
    base: &str,
    workspace: Uuid,
    token: &str,
    channel: Uuid,
    query: &str,
) -> Option<Value> {
    let response = api(
        client,
        Method::GET,
        base,
        &format!("/v1/workspaces/{workspace}/channels{query}"),
        token,
    )
    .await;
    assert_eq!(response.status(), 200, "channel list");
    let body: Value = response.json().await.expect("channel list body");
    body["channels"]
        .as_array()
        .expect("channels array")
        .iter()
        .find(|row| row["id"] == json!(channel.to_string()))
        .cloned()
}

/// The personal-channel rows of one huddle frame, by recipient (ADR-0122 증보 D-H6).
async fn personal_frames(su: &PgPool, huddle_id: Uuid, frame: &str) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT payload->>'channel' FROM outbox \
          WHERE kind = 'broadcast' AND payload->>'channel' LIKE 'user:%' \
            AND payload->'data'->>'type' = $2 \
            AND payload->'data'->'payload'->>'huddle_id' = $1 \
          ORDER BY 1",
    )
    .bind(huddle_id.to_string().to_uppercase())
    .bind(frame)
    .fetch_all(su)
    .await
    .expect("personal huddle frames")
}

fn personal(member: Uuid) -> String {
    format!("user:read-state#{}", member.to_string().to_uppercase())
}

/// ADR-0122 증보 D-H6 (#2763) — the sidebar's live-huddle field and its personal-channel frames.
///
/// Guards: the field before · during · after a huddle; `member_ids` capped at three in join
/// order and never naming someone who has left the channel; no huddle for a caller who cannot
/// read the channel — absent from a non-member's list, `null` in the PATCH answer of an admin
/// outside it, `null` on an archived channel; the frames go to the channel's live people only.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn channel_rows_carry_the_live_huddle_only_to_its_readers() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let (ws, channel) = (fixture.workspace, fixture.channel);
    let carol = seed_person(&su, ws, "Huddle Carol").await;
    let dave = seed_person(&su, ws, "Huddle Dave").await;
    let admin = seed_person(&su, ws, "Huddle Admin").await;
    for person in [&carol, &dave] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(channel)
        .bind(person.member)
        .execute(&su)
        .await
        .expect("seat in the channel");
    }
    for person in [&fixture.alice, &fixture.bob, &carol, &dave] {
        workspace_role(&su, ws, person.member, "member").await;
    }
    workspace_role(&su, ws, admin.member, "admin").await;
    // Open to people, so the admin outside it can PATCH it.
    sqlx::query("UPDATE channel SET browse_listed = true WHERE id = $1")
        .bind(channel)
        .execute(&su)
        .await
        .expect("list the channel in browse");

    let client = Client::new();
    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let alice = login(&client, &base, ws, &fixture.alice).await;
    let bob = login(&client, &base, ws, &fixture.bob).await;
    let carol_token = login(&client, &base, ws, &carol).await;
    let dave_token = login(&client, &base, ws, &dave).await;
    let admin_token = login(&client, &base, ws, &admin).await;

    // Before: the key is there and null.
    let before = listed_channel(&client, &base, ws, &alice, channel, "")
        .await
        .expect("alice lists her channel");
    assert_eq!(before.get("active_huddle"), Some(&Value::Null));

    let started = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{channel}/huddles"),
        &alice,
    )
    .await;
    assert_eq!(started.status(), 201);
    let huddle_id: Uuid = started.json::<Value>().await.unwrap()["huddle"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let join_path = format!("/v1/workspaces/{ws}/huddles/{huddle_id}/join");
    let leave_path = format!("/v1/workspaces/{ws}/huddles/{huddle_id}/leave");
    for token in [&alice, &bob, &carol_token, &dave_token] {
        assert_eq!(
            api(&client, Method::POST, &base, &join_path, token)
                .await
                .status(),
            200
        );
    }
    let started_at: chrono::DateTime<chrono::Utc> =
        sqlx::query_scalar("SELECT started_at FROM huddle WHERE id = $1")
            .bind(huddle_id)
            .fetch_one(&su)
            .await
            .expect("huddle start");

    // During: four seated, three named in join order.
    let during = listed_channel(&client, &base, ws, &bob, channel, "")
        .await
        .expect("bob lists the channel");
    assert_eq!(
        during["active_huddle"],
        json!({
            "huddle_id": huddle_id.to_string(),
            "started_at": started_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "participant_count": 4,
            "member_ids": [
                fixture.alice.member.to_string(),
                fixture.bob.member.to_string(),
                carol.member.to_string(),
            ],
        })
    );

    // Carol leaves the channel but not the huddle: she is no longer counted nor named.
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(channel)
        .bind(carol.member)
        .execute(&su)
        .await
        .expect("carol leaves the channel");
    let carol_left_at: i64 = sqlx::query_scalar("SELECT COALESCE(max(id), 0) FROM outbox")
        .fetch_one(&su)
        .await
        .expect("outbox position");
    let after_carol = listed_channel(&client, &base, ws, &alice, channel, "")
        .await
        .expect("alice lists the channel");
    assert_eq!(after_carol["active_huddle"]["participant_count"], json!(3));
    assert_eq!(
        after_carol["active_huddle"]["member_ids"],
        json!([
            fixture.alice.member.to_string(),
            fixture.bob.member.to_string(),
            dave.member.to_string(),
        ])
    );
    assert!(
        listed_channel(&client, &base, ws, &carol_token, channel, "")
            .await
            .is_none(),
        "a person outside the channel does not list it"
    );

    // An admin outside the channel edits it: the answer is the channel row, without the huddle.
    let patched = client
        .patch(format!("{base}/v1/workspaces/{ws}/channels/{channel}"))
        .bearer_auth(&admin_token)
        .json(&json!({"browseListed": true}))
        .send()
        .await
        .expect("admin PATCH");
    assert_eq!(patched.status(), 200);
    let patched: Value = patched.json().await.expect("PATCH body");
    assert_eq!(patched["channel"]["id"], json!(channel.to_string()));
    assert_eq!(
        patched["channel"].get("active_huddle"),
        Some(&Value::Null),
        "a non-member's channel answer never carries the huddle"
    );

    // An archived channel carries no huddle, even to its members.
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(channel)
        .execute(&su)
        .await
        .expect("archive");
    let archived = listed_channel(
        &client,
        &base,
        ws,
        &alice,
        channel,
        "?include_archived=true",
    )
    .await
    .expect("archived channel listed on request");
    assert_eq!(archived.get("active_huddle"), Some(&Value::Null));
    sqlx::query("UPDATE channel SET archived_at = NULL WHERE id = $1")
        .bind(channel)
        .execute(&su)
        .await
        .expect("unarchive");

    // The frames: the channel's live people at the moment of each change, nobody else.
    let mut seated = vec![
        personal(fixture.alice.member),
        personal(fixture.bob.member),
        personal(carol.member),
        personal(dave.member),
    ];
    seated.sort();
    assert_eq!(
        personal_frames(&su, huddle_id, "huddle_started").await,
        seated
    );

    for token in [&alice, &bob, &dave_token] {
        assert_eq!(
            api(&client, Method::POST, &base, &leave_path, token)
                .await
                .status(),
            200
        );
    }
    // Carol is still seated, so the huddle lives on; leave her seat the way the sweep does.
    assert!(listed_channel(&client, &base, ws, &alice, channel, "")
        .await
        .unwrap()["active_huddle"]
        .is_object());
    sqlx::query(
        "UPDATE huddle_participant SET left_at = now() WHERE huddle_id = $1 AND left_at IS NULL",
    )
    .bind(huddle_id)
    .execute(&su)
    .await
    .expect("vacate");
    sqlx::query("UPDATE huddle SET ended_at = now() WHERE id = $1")
        .bind(huddle_id)
        .execute(&su)
        .await
        .expect("end");

    // After: null again.
    let after = listed_channel(&client, &base, ws, &bob, channel, "")
        .await
        .expect("bob lists the channel");
    assert_eq!(after.get("active_huddle"), Some(&Value::Null));

    let mut stayers = vec![
        personal(fixture.alice.member),
        personal(fixture.bob.member),
        personal(dave.member),
    ];
    stayers.sort();
    let changed = personal_frames(&su, huddle_id, "huddle_participants_changed").await;
    // Four joins reached all four in the channel; three leaves only the three still in it.
    let to_carol = changed
        .iter()
        .filter(|c| **c == personal(carol.member))
        .count();
    assert_eq!(
        to_carol, 4,
        "carol hears the joins, not the leaves after she left the channel"
    );
    for person in &stayers {
        assert_eq!(changed.iter().filter(|c| *c == person).count(), 7);
    }
    assert!(
        !changed.contains(&personal(admin.member)),
        "a workspace admin outside the channel gets no frame"
    );

    // A personal frame names only the participants the channel's list can show: once carol is
    // out of the channel, no personal frame carries her id, though her seat is still taken.
    let (written, naming_carol): (i64, i64) = sqlx::query_as(
        "SELECT count(*), \
                count(*) FILTER (WHERE payload->'data'->'payload'->'participant_member_ids' \
                                       @> jsonb_build_array($3::text)) \
           FROM outbox \
          WHERE id > $1 AND kind = 'broadcast' AND payload->>'channel' LIKE 'user:%' \
            AND payload->'data'->'payload'->>'huddle_id' = $2",
    )
    .bind(carol_left_at)
    .bind(huddle_id.to_string().to_uppercase())
    .bind(carol.member.to_string().to_uppercase())
    .fetch_one(&su)
    .await
    .expect("personal frames after carol left");
    assert_eq!(
        written, 9,
        "three leaves reached the three still in the channel"
    );
    assert_eq!(
        naming_carol, 0,
        "no personal frame names a participant outside the channel"
    );
}

/// ADR-0122 증보 D-H6 (#2763) — a huddle change and a removal from its channel commit in order.
///
/// The change holds the channel's membership rows until it commits, so a removal of someone it
/// addresses waits for it; a removal that committed first leaves that person out of every later
/// change. The change is held open by a test-only audit trigger, scoped to this workspace, that
/// waits on an advisory lock this test holds.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_channel_removal_and_a_huddle_change_commit_in_order() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let (ws, channel) = (fixture.workspace, fixture.channel);
    let carol = seed_person(&su, ws, "Huddle Carol").await;
    let admin = seed_person(&su, ws, "Huddle Admin").await;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(ws)
    .bind(channel)
    .bind(carol.member)
    .execute(&su)
    .await
    .expect("seat carol in the channel");
    for person in [&fixture.alice, &fixture.bob, &carol] {
        workspace_role(&su, ws, person.member, "member").await;
    }
    workspace_role(&su, ws, admin.member, "admin").await;

    let client = Client::new();
    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let alice = login(&client, &base, ws, &fixture.alice).await;
    let bob = login(&client, &base, ws, &fixture.bob).await;
    let admin_token = login(&client, &base, ws, &admin).await;
    let started = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{channel}/huddles"),
        &alice,
    )
    .await;
    assert_eq!(started.status(), 201);
    let huddle_id: Uuid = started.json::<Value>().await.unwrap()["huddle"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    // Hold bob's join open at its audit row, after the change has chosen its audience.
    let key = ((ws.as_u128() as u64) >> 2) as i64;
    let mut holder = su.acquire().await.expect("lock holder connection");
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(key)
        .execute(&mut *holder)
        .await
        .expect("hold the advisory lock");
    let function = format!("huddle_hold_join_{}", ws.simple());
    sqlx::query(&format!(
        "CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql AS $f$ \
         BEGIN \
           IF NEW.workspace_id = '{ws}'::uuid AND NEW.action = 'huddle.joined' THEN \
             PERFORM pg_advisory_xact_lock({key}); \
           END IF; \
           RETURN NEW; \
         END $f$"
    ))
    .execute(&su)
    .await
    .expect("hold function");
    sqlx::query(&format!(
        "CREATE TRIGGER {function} BEFORE INSERT ON audit_log \
           FOR EACH ROW EXECUTE FUNCTION {function}()"
    ))
    .execute(&su)
    .await
    .expect("hold trigger");

    let join = {
        let (client, url, token) = (
            client.clone(),
            format!("{base}/v1/workspaces/{ws}/huddles/{huddle_id}/join"),
            bob.clone(),
        );
        tokio::spawn(async move {
            client
                .post(url)
                .bearer_auth(token)
                .send()
                .await
                .expect("join")
                .status()
        })
    };
    let mut held = false;
    for _ in 0..200 {
        held = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_locks \
              WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1 \
                AND ((classid::bigint << 32) | objid::bigint) = $1)",
        )
        .bind(key)
        .fetch_one(&su)
        .await
        .expect("advisory waiters");
        if held {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    let mut removal = {
        let (client, url, token) = (
            client.clone(),
            format!(
                "{base}/v1/workspaces/{ws}/channels/{channel}/members/{}",
                carol.member
            ),
            admin_token.clone(),
        );
        tokio::spawn(async move {
            client
                .delete(url)
                .bearer_auth(token)
                .send()
                .await
                .expect("removal")
                .status()
        })
    };
    let early = tokio::time::timeout(std::time::Duration::from_millis(1500), &mut removal).await;
    let removal_waited = early.is_err();
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(key)
        .execute(&mut *holder)
        .await
        .expect("release the advisory lock");
    let join_status = join.await.expect("join task");
    let removal_status = match early {
        Ok(status) => status.expect("removal task"),
        Err(_) => removal.await.expect("removal task"),
    };
    sqlx::query(&format!("DROP TRIGGER {function} ON audit_log"))
        .execute(&su)
        .await
        .expect("drop hold trigger");
    sqlx::query(&format!("DROP FUNCTION {function}()"))
        .execute(&su)
        .await
        .expect("drop hold function");
    assert!(held, "the join reached its audit row and waited there");
    assert!(
        removal_waited,
        "a removal of someone an open huddle change addresses waits for that change"
    );
    assert_eq!(join_status, 200);
    assert_eq!(removal_status, 200);
    assert!(
        personal_frames(&su, huddle_id, "huddle_participants_changed")
            .await
            .contains(&personal(carol.member)),
        "the change committed while carol was in the channel"
    );

    // The removal has committed: the next change does not reach carol.
    assert_eq!(
        api(
            &client,
            Method::POST,
            &base,
            &format!("/v1/workspaces/{ws}/huddles/{huddle_id}/leave"),
            &bob,
        )
        .await
        .status(),
        200
    );
    let to_carol: Vec<String> = sqlx::query_scalar(
        "SELECT payload->'data'->>'type' FROM outbox \
          WHERE kind = 'broadcast' AND payload->>'channel' = $2 \
            AND payload->'data'->'payload'->>'huddle_id' = $1 \
          ORDER BY id",
    )
    .bind(huddle_id.to_string().to_uppercase())
    .bind(personal(carol.member))
    .fetch_all(&su)
    .await
    .expect("frames to carol");
    assert_eq!(
        to_carol,
        ["huddle_started", "huddle_participants_changed"],
        "nothing after the removal reaches the removed member"
    );
}

/// #2763 — a suspension is ordered against a huddle change the way a channel removal is: every
/// change of who is in the workspace takes the workspace's membership lock exclusively, and a
/// huddle change shares it from its first statement. So a suspension commits wholly before the
/// change (whose audience read then skips the suspended member) or waits until it has committed —
/// it never lands between the change's audience read and its commit. After the suspension has
/// committed, no huddle frame is addressed to the suspended member's personal channel.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_suspension_and_a_huddle_change_commit_in_order() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let (ws, channel) = (fixture.workspace, fixture.channel);
    let carol = seed_person(&su, ws, "Huddle Carol").await;
    let admin = seed_person(&su, ws, "Huddle Admin").await;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(ws)
    .bind(channel)
    .bind(carol.member)
    .execute(&su)
    .await
    .expect("seat carol in the channel");
    for person in [&fixture.alice, &fixture.bob, &carol] {
        workspace_role(&su, ws, person.member, "member").await;
    }
    workspace_role(&su, ws, admin.member, "admin").await;

    let client = Client::new();
    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let alice = login(&client, &base, ws, &fixture.alice).await;
    let bob = login(&client, &base, ws, &fixture.bob).await;
    let admin_token = login(&client, &base, ws, &admin).await;
    let started = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{channel}/huddles"),
        &alice,
    )
    .await;
    assert_eq!(started.status(), 201);
    let huddle_id: Uuid = started.json::<Value>().await.unwrap()["huddle"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    // Hold bob's join open at its audit row, after the change has chosen its audience.
    let key = ((ws.as_u128() as u64) >> 3) as i64;
    let mut holder = su.acquire().await.expect("lock holder connection");
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(key)
        .execute(&mut *holder)
        .await
        .expect("hold the advisory lock");
    let function = format!("huddle_hold_join_s_{}", ws.simple());
    sqlx::query(&format!(
        "CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql AS $f$ \
         BEGIN \
           IF NEW.workspace_id = '{ws}'::uuid AND NEW.action = 'huddle.joined' THEN \
             PERFORM pg_advisory_xact_lock({key}); \
           END IF; \
           RETURN NEW; \
         END $f$"
    ))
    .execute(&su)
    .await
    .expect("hold function");
    sqlx::query(&format!(
        "CREATE TRIGGER {function} BEFORE INSERT ON audit_log \
           FOR EACH ROW EXECUTE FUNCTION {function}()"
    ))
    .execute(&su)
    .await
    .expect("hold trigger");

    let join = {
        let (client, url, token) = (
            client.clone(),
            format!("{base}/v1/workspaces/{ws}/huddles/{huddle_id}/join"),
            bob.clone(),
        );
        tokio::spawn(async move {
            client
                .post(url)
                .bearer_auth(token)
                .send()
                .await
                .expect("join")
                .status()
        })
    };
    let mut held = false;
    for _ in 0..200 {
        held = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_locks \
              WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1 \
                AND ((classid::bigint << 32) | objid::bigint) = $1)",
        )
        .bind(key)
        .fetch_one(&su)
        .await
        .expect("advisory waiters");
        if held {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    let mut suspension = {
        let (client, url, token) = (
            client.clone(),
            format!("{base}/v1/workspaces/{ws}/members/{}/suspend", carol.member),
            admin_token.clone(),
        );
        tokio::spawn(async move {
            client
                .post(url)
                .bearer_auth(token)
                .send()
                .await
                .expect("suspension")
                .status()
        })
    };
    let early = tokio::time::timeout(std::time::Duration::from_millis(1500), &mut suspension).await;
    let suspension_waited = early.is_err();
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(key)
        .execute(&mut *holder)
        .await
        .expect("release the advisory lock");
    let join_status = join.await.expect("join task");
    let suspension_status = match early {
        Ok(status) => status.expect("suspension task"),
        Err(_) => suspension.await.expect("suspension task"),
    };
    sqlx::query(&format!("DROP TRIGGER {function} ON audit_log"))
        .execute(&su)
        .await
        .expect("drop hold trigger");
    sqlx::query(&format!("DROP FUNCTION {function}()"))
        .execute(&su)
        .await
        .expect("drop hold function");
    assert!(held, "the join reached its audit row and waited there");
    assert!(
        suspension_waited,
        "a suspension of someone an open huddle change addresses waits for that change"
    );
    assert_eq!(join_status, 200);
    assert_eq!(suspension_status, 200);
    let carol_status: String = sqlx::query_scalar("SELECT status::text FROM member WHERE id = $1")
        .bind(carol.member)
        .fetch_one(&su)
        .await
        .expect("carol's status");
    assert_eq!(carol_status, "suspended");

    // The suspension has committed: the next change does not reach carol.
    assert_eq!(
        api(
            &client,
            Method::POST,
            &base,
            &format!("/v1/workspaces/{ws}/huddles/{huddle_id}/leave"),
            &bob,
        )
        .await
        .status(),
        200
    );
    let to_carol: Vec<String> = sqlx::query_scalar(
        "SELECT payload->'data'->>'type' FROM outbox \
          WHERE kind = 'broadcast' AND payload->>'channel' = $2 \
            AND payload->'data'->'payload'->>'huddle_id' = $1 \
          ORDER BY id",
    )
    .bind(huddle_id.to_string().to_uppercase())
    .bind(personal(carol.member))
    .fetch_all(&su)
    .await
    .expect("frames to carol");
    assert_eq!(
        to_carol,
        ["huddle_started", "huddle_participants_changed"],
        "nothing after the suspension reaches the suspended member"
    );
}

/// #2763 — while a membership change holds the workspace's membership lock, a huddle start, join
/// and leave answer 503 with `Retry-After` (the login's and the public join's answer) and write
/// nothing: no huddle row, no record message, no participant change, no outbox row. The sweep's
/// settlement is put off the same way. Once the lock is released the same start succeeds.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_huddle_change_is_refused_while_a_membership_change_holds_the_lock() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let (ws, channel) = (fixture.workspace, fixture.channel);
    let other_channel = seed_channel(
        &su,
        ws,
        fixture.alice.member,
        &[fixture.alice.member, fixture.bob.member],
    )
    .await;
    for person in [&fixture.alice, &fixture.bob] {
        workspace_role(&su, ws, person.member, "member").await;
    }

    let client = Client::new();
    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let alice = login(&client, &base, ws, &fixture.alice).await;
    let bob = login(&client, &base, ws, &fixture.bob).await;
    let started = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{other_channel}/huddles"),
        &alice,
    )
    .await;
    assert_eq!(started.status(), 201);
    let live_huddle: Uuid = started.json::<Value>().await.unwrap()["huddle"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let joined = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/huddles/{live_huddle}/join"),
        &alice,
    )
    .await;
    assert_eq!(joined.status(), 200);

    let open_rows = |member: Uuid| {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM huddle_participant \
                  WHERE huddle_id = $1 AND member_id = $2 AND left_at IS NULL",
            )
            .bind(live_huddle)
            .bind(member)
            .fetch_one(&su)
            .await
            .expect("open participant rows")
        }
    };
    let outbox_rows = || {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM outbox WHERE workspace_id = $1")
                .bind(ws)
                .fetch_one(&su)
                .await
                .expect("outbox rows")
        }
    };
    let outbox_before = outbox_rows().await;

    // A membership change in progress: the workspace's membership lock, held exclusively.
    let mut change = su.begin().await.expect("membership change tx");
    momo_settings::lock_membership_mutation(&mut change, ws)
        .await
        .expect("hold the membership lock");

    let busy = |response: Response, what: &'static str| {
        assert_eq!(
            response.status(),
            503,
            "{what} while a membership change holds the lock"
        );
        let retry_after = response
            .headers()
            .get("retry-after")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok());
        assert_eq!(retry_after, Some(1), "{what} says when to come back");
    };
    busy(
        api(
            &client,
            Method::POST,
            &base,
            &format!("/v1/workspaces/{ws}/channels/{channel}/huddles"),
            &alice,
        )
        .await,
        "start",
    );
    busy(
        api(
            &client,
            Method::POST,
            &base,
            &format!("/v1/workspaces/{ws}/huddles/{live_huddle}/join"),
            &bob,
        )
        .await,
        "join",
    );
    busy(
        api(
            &client,
            Method::POST,
            &base,
            &format!("/v1/workspaces/{ws}/huddles/{live_huddle}/leave"),
            &alice,
        )
        .await,
        "leave",
    );
    let swept = momo_messaging::huddle_sweep::settle_swept_departures(
        &app,
        ws,
        live_huddle,
        Vec::new(),
        true,
        momo_messaging::EditedFrameRefs::OmitWithoutFeatureSwitch,
    )
    .await;
    assert!(
        matches!(swept, Err(momo_messaging::HuddleError::MembershipBusy)),
        "the sweep's settlement is put off: {swept:?}"
    );

    let huddles_in_channel: i64 =
        sqlx::query_scalar("SELECT count(*) FROM huddle WHERE channel_id = $1")
            .bind(channel)
            .fetch_one(&su)
            .await
            .expect("huddle rows");
    assert_eq!(
        huddles_in_channel, 0,
        "a refused start writes no huddle row"
    );
    assert!(
        record_messages(&su, channel).await.is_empty(),
        "a refused start writes no record message"
    );
    assert_eq!(
        open_rows(fixture.bob.member).await,
        0,
        "a refused join seats nobody"
    );
    assert_eq!(
        open_rows(fixture.alice.member).await,
        1,
        "a refused leave leaves the seat"
    );
    assert_eq!(
        outbox_rows().await,
        outbox_before,
        "nothing refused reaches the outbox"
    );

    change.rollback().await.expect("end the membership change");
    assert_eq!(
        api(
            &client,
            Method::POST,
            &base,
            &format!("/v1/workspaces/{ws}/channels/{channel}/huddles"),
            &alice,
        )
        .await
        .status(),
        201,
        "the same start goes through once the lock is free"
    );
}

/// #2762 / ADR-0122 증보 D-H5 — the record message is the server's: the end transaction turns it
/// into the ended line for everyone in the channel, whatever the ending member's own history floor
/// (ADR-0177 증보 D17), and that member's history still holds nothing below the floor.
///
/// The end runs with the requester unbound only around the record write, and the rest of the same
/// transaction speaks as the requester again: a test-only audit trigger, scoped to this workspace,
/// refuses the leave's audit row when the requester value is empty at that point.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn record_message_ends_for_the_channel_whatever_the_ending_members_history_floor() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let dm = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
         VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(dm)
    .bind(fixture.workspace)
    .bind(format!("t2762-{dm}"))
    .bind(fixture.alice.member)
    .execute(&su)
    .await
    .expect("seed dm");
    sqlx::query("INSERT INTO channel_seq (workspace_id, channel_id, last_seq) VALUES ($1, $2, 0)")
        .bind(fixture.workspace)
        .bind(dm)
        .execute(&su)
        .await
        .expect("seed dm seq");
    for member in [fixture.alice.member, fixture.bob.member] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(fixture.workspace)
        .bind(dm)
        .bind(member)
        .execute(&su)
        .await
        .expect("seed dm membership");
    }

    let client = Client::new();
    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let alice = login(&client, &base, fixture.workspace, &fixture.alice).await;
    let bob = login(&client, &base, fixture.workspace, &fixture.bob).await;
    let ws = fixture.workspace;
    let started = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{dm}/huddles"),
        &alice,
    )
    .await;
    assert_eq!(started.status(), 201);
    let started: Value = started.json().await.expect("start body");
    let huddle_id = Uuid::parse_str(started["huddle"]["id"].as_str().unwrap()).unwrap();
    let join_path = format!("/v1/workspaces/{ws}/huddles/{huddle_id}/join");
    let leave_path = format!("/v1/workspaces/{ws}/huddles/{huddle_id}/leave");
    for token in [&alice, &bob] {
        assert_eq!(
            api(&client, Method::POST, &base, &join_path, token)
                .await
                .status(),
            200
        );
    }
    let records = record_messages(&su, dm).await;
    assert_eq!(records.len(), 1);
    let (record_id, record_seq, ..) = records[0].clone();

    // Bob raises his own history floor above the record; his membership and his seat stay.
    let floored = api_json(
        &client,
        Method::PUT,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{dm}/dm-leave"),
        &bob,
        json!({ "seenSeq": record_seq }),
    )
    .await;
    assert_eq!(floored.status(), 204);
    let floor: Option<i64> = sqlx::query_scalar(
        "SELECT history_from_seq FROM membership WHERE channel_id = $1 AND member_id = $2",
    )
    .bind(dm)
    .bind(fixture.bob.member)
    .fetch_one(&su)
    .await
    .expect("bob's floor");
    assert!(floor.is_some_and(|floor| floor > record_seq), "{floor:?}");
    let history_path = format!("/v1/workspaces/{ws}/channels/{dm}/messages");
    let history_ids = |token: String| {
        let client = client.clone();
        let url = format!("{base}{history_path}");
        async move {
            let page: Value = client
                .get(url)
                .bearer_auth(token)
                .send()
                .await
                .expect("history")
                .json()
                .await
                .expect("history body");
            page["messages"]
                .as_array()
                .expect("messages")
                .iter()
                .map(|row| (row["id"].clone(), row["props"]["state"].clone()))
                .collect::<Vec<_>>()
        }
    };
    assert!(!history_ids(bob.clone())
        .await
        .iter()
        .any(|(id, _)| *id == json!(record_id)));

    // The leave's audit row must be written with the requester bound again.
    let function = format!("huddle_requester_back_{}", ws.simple());
    sqlx::query(&format!(
        "CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql AS $f$ \
         BEGIN \
           IF NEW.workspace_id = '{ws}'::uuid AND NEW.action = 'huddle.left' \
              AND NULLIF(current_setting('app.requester_member_id', true), '') IS NULL THEN \
             RAISE EXCEPTION 'requester unbound after the record write'; \
           END IF; \
           RETURN NEW; \
         END $f$"
    ))
    .execute(&su)
    .await
    .expect("requester check function");
    sqlx::query(&format!(
        "CREATE TRIGGER {function} BEFORE INSERT ON audit_log \
           FOR EACH ROW EXECUTE FUNCTION {function}()"
    ))
    .execute(&su)
    .await
    .expect("requester check trigger");
    let alice_left = api(&client, Method::POST, &base, &leave_path, &alice)
        .await
        .status();
    // Pin `started_at` right before the last leave so the fixed `< 60s` body is deterministic
    // without mirroring the implementation's duration formula in the assertion (#6436).
    sqlx::query("UPDATE huddle SET started_at = now() WHERE id = $1")
        .bind(huddle_id)
        .execute(&su)
        .await
        .expect("pin huddle start time");
    let bob_left = api(&client, Method::POST, &base, &leave_path, &bob).await;
    let bob_left_status = bob_left.status();
    let bob_left_body: Value = bob_left.json().await.unwrap_or(json!({}));
    sqlx::query(&format!("DROP TRIGGER {function} ON audit_log"))
        .execute(&su)
        .await
        .expect("drop requester check trigger");
    sqlx::query(&format!("DROP FUNCTION {function}()"))
        .execute(&su)
        .await
        .expect("drop requester check function");
    assert_eq!(alice_left, 200);
    assert_eq!(bob_left_status, 200, "{bob_left_body}");
    assert_eq!(bob_left_body["ended"], json!(true), "{bob_left_body}");

    let ended = record_messages(&su, dm).await;
    assert_eq!(ended.len(), 1, "the end writes no second message");
    let (ended_id, _, _, _, _, ended_body, ended_props, _) = ended[0].clone();
    assert_eq!(ended_id, record_id);
    assert_eq!(ended_props["state"], "ended", "{ended_props}");
    let duration_s = ended_props["duration_s"]
        .as_i64()
        .expect("ended duration_s is an integer");
    assert!((0..60).contains(&duration_s), "{ended_props}");
    assert_eq!(ended_props["participant_count"], json!(2));
    assert_eq!(
        ended_props["participant_ids"],
        json!([fixture.alice.member, fixture.bob.member])
    );
    assert_eq!(ended_body.as_deref(), Some("허들 · 1분 미만"));
    assert_eq!(
        message_frames(&su, ws, record_id, "message.edited").await,
        1
    );
    assert!(history_ids(alice.clone())
        .await
        .contains(&(json!(record_id), json!("ended"))));
    assert!(!history_ids(bob.clone())
        .await
        .iter()
        .any(|(id, _)| *id == json!(record_id)));
}

/// #6235 ③ (ADR-0122 증보 2026-11-30 D-H14): at 15 open participants the api
/// issues no grant and writes no participant row — two of four concurrent
/// joins for the last two seats are refused — while a member who is already in
/// the huddle is re-issued a grant, and a member who left needs a free seat.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_full_huddle_refuses_new_joins_without_a_grant_or_a_row() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("huddle-full-{workspace}"))
        .execute(&su)
        .await
        .expect("seed workspace");
    let mut people = Vec::new();
    for index in 0..17 {
        people.push(seed_person(&su, workspace, &format!("Huddle Member {index}")).await);
    }
    let members: Vec<Uuid> = people.iter().map(|person| person.member).collect();
    let channel = seed_channel(&su, workspace, members[0], &members).await;
    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let client = Client::new();
    let mut tokens = Vec::new();
    for person in &people {
        tokens.push(login(&client, &base, workspace, person).await);
    }
    let started = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{workspace}/channels/{channel}/huddles"),
        &tokens[0],
    )
    .await;
    assert_eq!(started.status(), 201);
    let started: Value = started.json().await.expect("start body");
    let huddle_id = Uuid::parse_str(started["huddle"]["id"].as_str().unwrap()).unwrap();
    let join_path = format!("/v1/workspaces/{workspace}/huddles/{huddle_id}/join");
    let leave_path = format!("/v1/workspaces/{workspace}/huddles/{huddle_id}/leave");
    let open_rows = |member: Option<Uuid>| {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM huddle_participant \
                  WHERE huddle_id = $1 AND left_at IS NULL \
                    AND ($2::uuid IS NULL OR member_id = $2)",
            )
            .bind(huddle_id)
            .bind(member)
            .fetch_one(&su)
            .await
            .unwrap()
        }
    };
    let any_rows = |member: Uuid| {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM huddle_participant WHERE huddle_id = $1 AND member_id = $2",
            )
            .bind(huddle_id)
            .bind(member)
            .fetch_one(&su)
            .await
            .unwrap()
        }
    };

    for token in &tokens[..13] {
        let response = api(&client, Method::POST, &base, &join_path, token).await;
        assert_eq!(response.status(), 200);
    }
    assert_eq!(open_rows(None).await, 13);

    // Four distinct members race for the last two seats.
    let racers: Vec<_> = (13..17)
        .map(|index| {
            let (client, base, path, token) = (
                client.clone(),
                base.clone(),
                join_path.clone(),
                tokens[index].clone(),
            );
            tokio::spawn(async move {
                let response = api(&client, Method::POST, &base, &path, &token).await;
                let status = response.status().as_u16();
                let body: Value = response.json().await.expect("join body");
                (index, status, body)
            })
        })
        .collect();
    let mut admitted = 0;
    let mut refused = Vec::new();
    for racer in racers {
        let (index, status, body) = racer.await.expect("join task");
        match status {
            200 => {
                assert!(body["token"].is_string());
                admitted += 1;
            }
            409 => {
                assert_eq!(body["error"]["code"], "huddle_full");
                assert!(
                    body.get("token").is_none(),
                    "a refused join carries no grant"
                );
                refused.push(index);
            }
            other => panic!("unexpected join status {other}: {body}"),
        }
    }
    assert_eq!((admitted, refused.len()), (2, 2));
    assert_eq!(open_rows(None).await, 15);
    for index in &refused {
        assert_eq!(
            any_rows(members[*index]).await,
            0,
            "a refused join leaves no row"
        );
    }

    // Already in the huddle: a re-issued grant, not a new seat.
    let rejoin = api(&client, Method::POST, &base, &join_path, &tokens[0]).await;
    assert_eq!(rejoin.status(), 200);
    assert!(rejoin.json::<Value>().await.unwrap()["token"].is_string());
    assert_eq!(open_rows(None).await, 15);
    assert_eq!(open_rows(Some(members[0])).await, 1);

    // One leaves: a refused member takes the seat, and the one who left must
    // now wait like anyone else.
    let left = api(&client, Method::POST, &base, &leave_path, &tokens[1]).await;
    assert_eq!(left.status(), 200);
    let seated = api(
        &client,
        Method::POST,
        &base,
        &join_path,
        &tokens[refused[0]],
    )
    .await;
    assert_eq!(seated.status(), 200);
    let back = api(&client, Method::POST, &base, &join_path, &tokens[1]).await;
    assert_eq!(back.status(), 409);
    assert_eq!(
        back.json::<Value>().await.unwrap()["error"]["code"],
        "huddle_full"
    );
    assert_eq!(open_rows(None).await, 15);
    assert_eq!(open_rows(Some(members[1])).await, 0);
}

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'Huddle Agent', $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent row");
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

/// #6262 / ADR-0122 증보 D-H5 — when an agent is the last participant to leave a huddle, the
/// record message still ends in place and the leave commits, even when `dm_agent_read_boundary`
/// (migration 156) hides the record message from that agent.
///
/// The end transaction sets `app.agent_member_id` aside only around the record write and restores
/// it before the leave's audit row; after the leave, the agent's own read boundary still hides the
/// record message while the channel's human member reads it as `ended`.
///
/// Revert: stop clearing `app.agent_member_id` in `close_record_message_in_tx` and the record
/// stays `live` (`outcome.unclosed_record_message_id` becomes `Some(record_id)` and `message.edited`
/// stays 0); stop restoring it and the audit trigger aborts the leave.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn record_message_ends_when_an_agent_with_a_read_boundary_leaves_last() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let ws = fixture.workspace;
    let dm = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
         VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(dm)
    .bind(ws)
    .bind(format!("admitted:t6262-{dm}"))
    .bind(fixture.alice.member)
    .execute(&su)
    .await
    .expect("seed dm");
    sqlx::query("INSERT INTO channel_seq (workspace_id, channel_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ws)
        .bind(dm)
        .execute(&su)
        .await
        .expect("seed dm seq");
    for member in [fixture.alice.member, fixture.bob.member] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws)
        .bind(dm)
        .bind(member)
        .execute(&su)
        .await
        .expect("seed dm human membership");
    }

    let client = Client::new();
    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let alice = login(&client, &base, ws, &fixture.alice).await;

    // Start the huddle before the agent is admitted so the record sits below `admitted_after_seq`.
    let started = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{dm}/huddles"),
        &alice,
    )
    .await;
    assert_eq!(started.status(), 201);
    let started: Value = started.json().await.expect("start body");
    let huddle_id = Uuid::parse_str(started["huddle"]["id"].as_str().unwrap()).unwrap();
    let records = record_messages(&su, dm).await;
    assert_eq!(records.len(), 1);
    let (record_id, record_seq, ..) = records[0].clone();

    // Send a later trigger message and admit the agent after it so `dm_agent_read_boundary` hides
    // the earlier record message from the agent while exposing the trigger message.
    let trigger_res = api_json(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{dm}/messages"),
        &alice,
        json!({
            "clientMsgId": Uuid::new_v4(),
            "type": "text",
            "body": "에이전트 입장 요청",
        }),
    )
    .await;
    assert_eq!(trigger_res.status(), 201);
    let trigger_body: Value = trigger_res.json().await.expect("trigger message");
    let trigger_id = Uuid::parse_str(trigger_body["id"].as_str().unwrap()).unwrap();
    let trigger_seq = trigger_body["seq"].as_i64().unwrap();
    assert!(trigger_seq > record_seq);

    let agent = seed_agent(&su, ws, fixture.alice.member).await;
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(ws)
        .bind(dm)
        .bind(agent)
        .execute(&su)
        .await
        .expect("seed dm agent membership");
    sqlx::query(
        "INSERT INTO dm_agent_admission \
           (workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, \
            required_human_ids, expires_at, admitted_at, admitted_after_seq) \
         VALUES ($1, $2, $3, $4, $5, ARRAY[$4, $6]::uuid[], \
                 now() + interval '1 day', now(), $7)",
    )
    .bind(ws)
    .bind(dm)
    .bind(agent)
    .bind(fixture.alice.member)
    .bind(trigger_id)
    .bind(fixture.bob.member)
    .bind(trigger_seq)
    .execute(&su)
    .await
    .expect("admit agent after huddle record");

    let agent_can_see = |msg_id: Uuid| {
        let app = app.clone();
        async move {
            momo_db::tenant::REQUEST_AGENT_MEMBER
                .scope(
                    agent,
                    with_tenant_tx(&app, ws, move |conn| {
                        Box::pin(async move {
                            sqlx::query_scalar::<_, i64>(
                                "SELECT count(*) FROM message WHERE id = $1",
                            )
                            .bind(msg_id)
                            .fetch_one(&mut *conn)
                            .await
                            .map_err(DbError::from)
                        })
                    }),
                )
                .await
                .expect("agent visibility check")
        }
    };
    assert_eq!(
        agent_can_see(record_id).await,
        0,
        "precondition: dm_agent_read_boundary hides the pre-admission huddle record from the agent"
    );
    assert_eq!(
        agent_can_see(trigger_id).await,
        1,
        "control: the agent sees the trigger message under the same policy"
    );

    // Alice and the agent both join; Alice leaves first so the agent is the last participant.
    let join_path = format!("/v1/workspaces/{ws}/huddles/{huddle_id}/join");
    let leave_path = format!("/v1/workspaces/{ws}/huddles/{huddle_id}/leave");
    assert_eq!(
        api(&client, Method::POST, &base, &join_path, &alice)
            .await
            .status(),
        200
    );
    let agent_actor = momo_messaging::HuddleActor {
        member_id: agent,
        via_token_id: None,
    };
    momo_db::tenant::REQUEST_AGENT_MEMBER
        .scope(
            agent,
            momo_messaging::join_huddle(&app, ws, huddle_id, agent_actor, |_, _, _| Ok(())),
        )
        .await
        .expect("agent joins huddle");
    let alice_left = api(&client, Method::POST, &base, &leave_path, &alice).await;
    assert_eq!(alice_left.status(), 200);
    assert_eq!(alice_left.json::<Value>().await.unwrap()["ended"], false);

    // Guard that `app.agent_member_id` is restored to the exact agent id before the leave's audit row.
    let function = format!("huddle_agent_back_{}", ws.simple());
    sqlx::query(&format!(
        "CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql AS $f$ \
         BEGIN \
           IF NEW.workspace_id = '{ws}'::uuid AND NEW.action = 'huddle.left' \
              AND NEW.actor_member_id = '{agent}'::uuid \
              AND current_setting('app.agent_member_id', true) IS DISTINCT FROM '{agent}' THEN \
             RAISE EXCEPTION 'agent read boundary not restored after the record write'; \
           END IF; \
           RETURN NEW; \
         END $f$"
    ))
    .execute(&su)
    .await
    .expect("agent check function");
    sqlx::query(&format!(
        "CREATE TRIGGER {function} BEFORE INSERT ON audit_log \
           FOR EACH ROW EXECUTE FUNCTION {function}()"
    ))
    .execute(&su)
    .await
    .expect("agent check trigger");

    // Pin `started_at` 2 minutes back right before the last leave so the fixed body `"허들 · 2분"`
    // is asserted as a constant without mirroring the implementation's duration formula (#6436).
    sqlx::query("UPDATE huddle SET started_at = now() - interval '2 minutes' WHERE id = $1")
        .bind(huddle_id)
        .execute(&su)
        .await
        .expect("age huddle to 2 minutes");

    let agent_left = momo_db::tenant::REQUEST_AGENT_MEMBER
        .scope(
            agent,
            momo_messaging::leave_huddle(
                &app,
                ws,
                huddle_id,
                agent_actor,
                momo_messaging::EditedFrameRefs::IncludeIfEnabled(true),
            ),
        )
        .await;

    sqlx::query(&format!("DROP TRIGGER {function} ON audit_log"))
        .execute(&su)
        .await
        .expect("drop agent check trigger");
    sqlx::query(&format!("DROP FUNCTION {function}()"))
        .execute(&su)
        .await
        .expect("drop agent check function");

    let outcome = agent_left.expect("agent leaving last must end the huddle without failing");
    assert!(outcome.ended, "leaving last ends the huddle");
    assert!(outcome.huddle.ended_at_ms.is_some());
    assert_eq!(
        outcome.unclosed_record_message_id, None,
        "agent read boundary cleared around record update so record closed cleanly"
    );

    let ended = record_messages(&su, dm).await;
    assert_eq!(ended.len(), 1, "the end writes no second record message");
    let (ended_id, _, _, ended_state, _, ended_body, ended_props, still_unedited) =
        ended[0].clone();
    assert_eq!(ended_id, record_id);
    assert_eq!(ended_state, "sent");
    assert!(still_unedited);
    assert_eq!(ended_props["state"], "ended", "{ended_props}");
    let duration_s = ended_props["duration_s"]
        .as_i64()
        .expect("ended duration_s is an integer");
    assert!((120..180).contains(&duration_s), "{ended_props}");
    assert_eq!(ended_body.as_deref(), Some("허들 · 2분"));
    assert_eq!(ended_props["participant_count"], json!(2));
    assert_eq!(
        ended_props["participant_ids"],
        json!([fixture.alice.member, agent])
    );
    assert_eq!(
        message_frames(&su, ws, record_id, "message.edited").await,
        1
    );

    // Negative control: the agent's read boundary still hides the ended record.
    assert_eq!(
        agent_can_see(record_id).await,
        0,
        "after ending, the agent still cannot read the pre-admission record"
    );
    // Positive control: the channel's human member reads the ended record.
    let history: Value = api(
        &client,
        Method::GET,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{dm}/messages"),
        &alice,
    )
    .await
    .json()
    .await
    .expect("alice dm history");
    assert!(history["messages"]
        .as_array()
        .expect("messages")
        .iter()
        .any(|row| row["id"] == json!(record_id) && row["props"]["state"] == "ended"));
}

/// #6262 / #6436 / ADR-0122 증보 D-H5 — the two zero-row branches of `write_ended_record_in_tx`:
///
/// * a deleted record message is skipped cleanly: the last leave succeeds (200, `ended: true`),
///   emits `huddle_ended`, leaves the tombstone untouched, emits no `message.edited`, and leaves
///   no `record_message_unclosed` marker in `huddle.left` audit;
/// * any other unexpected 0-row update (here, a live record whose `props` no longer carries
///   `kind = 'huddle'`) STILL ends the huddle (domain `Ok` with `unclosed_record_message_id = Some`
///   and REST 200 `{ ended: true }`) so the channel is never wedged open, records
///   `record_message_unclosed: true` + `record_message_id` in the `huddle.left` audit row, emits
///   `huddle_ended` and 0 `message.edited`, leaves the mutated message untouched, and allows a new
///   huddle to start in the same channel right away.
///
/// Revert: drop the `deleted == Some(true)` branch and Branch 1 stamps `record_message_unclosed`;
/// return `Err(...)` instead of `Ok(RecordCloseOutcome::Unclosed)` and Branch 2/3 fail to end and
/// wedge the channel; stop recording `unclosed_record_message_id` and the outcome + audit assertions
/// fail.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn ending_with_zero_updated_record_rows_skips_deleted_and_records_unclosed_otherwise() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let ws = fixture.workspace;
    let second_channel = seed_channel(
        &su,
        ws,
        fixture.alice.member,
        &[fixture.alice.member, fixture.bob.member],
    )
    .await;
    let third_channel = seed_channel(
        &su,
        ws,
        fixture.alice.member,
        &[fixture.alice.member, fixture.bob.member],
    )
    .await;

    let client = Client::new();
    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let alice = login(&client, &base, ws, &fixture.alice).await;

    // Branch 1: the starter deletes the record message while the huddle is live, then leaves last.
    let started1 = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{}/huddles", fixture.channel),
        &alice,
    )
    .await;
    assert_eq!(started1.status(), 201);
    let huddle1: Uuid = started1.json::<Value>().await.unwrap()["huddle"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        api(
            &client,
            Method::POST,
            &base,
            &format!("/v1/workspaces/{ws}/huddles/{huddle1}/join"),
            &alice,
        )
        .await
        .status(),
        200
    );
    let record1 = record_messages(&su, fixture.channel).await[0].0;
    let deleted = api(
        &client,
        Method::DELETE,
        &base,
        &format!("/v1/workspaces/{ws}/messages/{record1}"),
        &alice,
    )
    .await;
    assert_eq!(deleted.status(), 200);

    let left1 = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/huddles/{huddle1}/leave"),
        &alice,
    )
    .await;
    assert_eq!(left1.status(), 200);
    assert_eq!(left1.json::<Value>().await.unwrap()["ended"], json!(true));

    let (ended1, record1_state, record1_deleted, record1_props_state): (
        bool,
        String,
        bool,
        Option<String>,
    ) = sqlx::query_as(
        "SELECT h.ended_at IS NOT NULL, m.state::text, m.deleted_at IS NOT NULL, \
                m.props ->> 'state' \
           FROM huddle h JOIN message m ON m.id = h.record_message_id \
          WHERE h.id = $1",
    )
    .bind(huddle1)
    .fetch_one(&su)
    .await
    .expect("read deleted-record huddle");
    assert!(ended1, "the huddle ends even when its record was deleted");
    assert_eq!(record1_state, "deleted");
    assert!(record1_deleted);
    assert_eq!(
        record1_props_state.as_deref(),
        Some("live"),
        "the tombstone props are not rewritten"
    );
    assert_eq!(
        message_frames(&su, ws, record1, "message.edited").await,
        0,
        "skipping a deleted record emits no message.edited"
    );
    let huddle1_ended_frames: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 \
            AND payload->>'channel' LIKE 'ch:%' \
            AND payload->'data'->>'type' = 'huddle_ended' \
            AND payload->'data'->'payload'->>'huddle_id' = $2",
    )
    .bind(ws)
    .bind(huddle1.to_string().to_uppercase())
    .fetch_one(&su)
    .await
    .expect("count huddle1 ended frames");
    assert_eq!(huddle1_ended_frames, 1);
    let left1_detail: Value = sqlx::query_scalar(
        "SELECT detail FROM audit_log WHERE workspace_id = $1 \
            AND target_id = $2 AND action = 'huddle.left'",
    )
    .bind(ws)
    .bind(huddle1)
    .fetch_one(&su)
    .await
    .expect("read huddle1 left audit");
    assert!(
        left1_detail.get("record_message_unclosed").is_none(),
        "a deleted record is an expected skip, not an unclosed anomaly: {left1_detail}"
    );

    // Branch 2 (domain): the record is not deleted, yet the ended-line UPDATE matches 0 rows.
    // The huddle still ends, surfaces `unclosed_record_message_id`, writes audit evidence, and
    // frees the channel for a new huddle.
    let started2 = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{second_channel}/huddles"),
        &alice,
    )
    .await;
    assert_eq!(started2.status(), 201);
    let huddle2: Uuid = started2.json::<Value>().await.unwrap()["huddle"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        api(
            &client,
            Method::POST,
            &base,
            &format!("/v1/workspaces/{ws}/huddles/{huddle2}/join"),
            &alice,
        )
        .await
        .status(),
        200
    );
    let records2 = record_messages(&su, second_channel).await;
    assert_eq!(records2.len(), 1);
    let record2 = records2[0].0;

    sqlx::query("UPDATE message SET props = '{}'::jsonb WHERE id = $1")
        .bind(record2)
        .execute(&su)
        .await
        .expect("strip huddle kind without deleting the message");

    let outcome2 = momo_messaging::leave_huddle(
        &app,
        ws,
        huddle2,
        momo_messaging::HuddleActor {
            member_id: fixture.alice.member,
            via_token_id: None,
        },
        momo_messaging::EditedFrameRefs::IncludeIfEnabled(true),
    )
    .await
    .expect("unexpected 0-row record update must not block huddle end");
    assert!(outcome2.ended, "huddle2 ends cleanly");
    assert!(outcome2.huddle.ended_at_ms.is_some());
    assert_eq!(
        outcome2.unclosed_record_message_id,
        Some(record2),
        "outcome surfaces the unclosed record message id"
    );

    let (huddle2_ended, open_seats2, ended_frames2, left2_detail, record2_props): (
        bool,
        i64,
        i64,
        Value,
        Value,
    ) = sqlx::query_as(
        "SELECT h.ended_at IS NOT NULL, \
                (SELECT count(*) FROM huddle_participant \
                  WHERE huddle_id = h.id AND left_at IS NULL), \
                (SELECT count(*) FROM outbox WHERE workspace_id = $1 \
                    AND payload->>'channel' LIKE 'ch:%' \
                    AND payload->'data'->>'type' = 'huddle_ended' \
                    AND payload->'data'->'payload'->>'huddle_id' = $3), \
                (SELECT detail FROM audit_log WHERE workspace_id = $1 \
                    AND target_id = h.id AND action = 'huddle.left'), \
                (SELECT props FROM message WHERE id = $4) \
           FROM huddle h WHERE h.id = $2",
    )
    .bind(ws)
    .bind(huddle2)
    .bind(huddle2.to_string().to_uppercase())
    .bind(record2)
    .fetch_one(&su)
    .await
    .expect("check ended state for huddle2");
    assert!(huddle2_ended, "huddle2 is marked ended");
    assert_eq!(open_seats2, 0, "participant seat is closed");
    assert_eq!(ended_frames2, 1, "huddle_ended broadcast still goes out");
    assert_eq!(
        message_frames(&su, ws, record2, "message.edited").await,
        0,
        "no message.edited frame when record update hit 0 rows"
    );
    assert_eq!(record2_props, json!({}), "mutated message props untouched");
    assert_eq!(left2_detail["ended"], json!(true));
    assert_eq!(left2_detail["record_message_unclosed"], json!(true));
    assert_eq!(
        left2_detail["record_message_id"],
        json!(record2.to_string().to_uppercase())
    );

    // The channel is NOT wedged: a new huddle starts cleanly right afterward.
    let restarted2 = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{second_channel}/huddles"),
        &alice,
    )
    .await;
    assert_eq!(
        restarted2.status(),
        201,
        "second_channel is free for a new huddle"
    );

    // Branch 3 (REST): the HTTP leave endpoint returns 200 `{ ended: true }` and records the same
    // audit evidence instead of 500-blocking the channel.
    let started3 = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{third_channel}/huddles"),
        &alice,
    )
    .await;
    assert_eq!(started3.status(), 201);
    let huddle3: Uuid = started3.json::<Value>().await.unwrap()["huddle"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        api(
            &client,
            Method::POST,
            &base,
            &format!("/v1/workspaces/{ws}/huddles/{huddle3}/join"),
            &alice,
        )
        .await
        .status(),
        200
    );
    let record3 = record_messages(&su, third_channel).await[0].0;
    sqlx::query("UPDATE message SET props = '{}'::jsonb WHERE id = $1")
        .bind(record3)
        .execute(&su)
        .await
        .expect("strip huddle kind on third channel");

    let left3 = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/huddles/{huddle3}/leave"),
        &alice,
    )
    .await;
    assert_eq!(left3.status(), 200);
    assert_eq!(left3.json::<Value>().await.unwrap()["ended"], json!(true));
    let left3_detail: Value = sqlx::query_scalar(
        "SELECT detail FROM audit_log WHERE workspace_id = $1 \
            AND target_id = $2 AND action = 'huddle.left'",
    )
    .bind(ws)
    .bind(huddle3)
    .fetch_one(&su)
    .await
    .expect("read huddle3 left audit");
    assert_eq!(left3_detail["record_message_unclosed"], json!(true));
    assert_eq!(
        left3_detail["record_message_id"],
        json!(record3.to_string().to_uppercase())
    );
    assert_eq!(message_frames(&su, ws, record3, "message.edited").await, 0);
    let restarted3 = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{third_channel}/huddles"),
        &alice,
    )
    .await;
    assert_eq!(
        restarted3.status(),
        201,
        "third_channel is free for a new huddle"
    );
}

/// #6262 / ADR-0122 증보 D-H5 — a huddle record message's body is server-owned over REST too:
///
/// * the starter cannot rewrite it via ordinary `PATCH` or streaming `PATCH`, whether the huddle
///   is live or ended — 403 with no `error.code`, body / `state` / `edited_at` unchanged, no
///   `message.edited` outbox or audit row;
/// * another channel member still gets the authorship 403 (no kind leak);
/// * the starter's ordinary text message is still editable (`PATCH` 200), and deleting the record
///   (`DELETE` 200) stays open.
///
/// Revert: drop `is_huddle_record` from `edit_message_in_tx` or `stream_message_body_in_tx` and
/// the matching `PATCH` below returns 200 and overwrites the server-owned body.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn huddle_record_body_is_server_owned_over_rest() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let (ws, channel) = (fixture.workspace, fixture.channel);

    let client = Client::new();
    let livekit = LiveKitConfig::parse(
        Some(TEST_LIVEKIT_KEY),
        Some(TEST_LIVEKIT_SECRET),
        Some("ws://127.0.0.1:7880"),
    )
    .unwrap();
    let base = start_server(app.clone(), Some(livekit)).await;
    let alice = login(&client, &base, ws, &fixture.alice).await;
    let bob = login(&client, &base, ws, &fixture.bob).await;

    let started = api(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{channel}/huddles"),
        &alice,
    )
    .await;
    assert_eq!(started.status(), 201);
    let huddle_id: Uuid = started.json::<Value>().await.unwrap()["huddle"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let record_id = record_messages(&su, channel).await[0].0;

    let plain_res = api_json(
        &client,
        Method::POST,
        &base,
        &format!("/v1/workspaces/{ws}/channels/{channel}/messages"),
        &alice,
        json!({
            "clientMsgId": Uuid::new_v4(),
            "type": "text",
            "body": "일반 메시지",
        }),
    )
    .await;
    assert_eq!(plain_res.status(), 201);
    let plain_id: Uuid = plain_res.json::<Value>().await.unwrap()["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    let record_path = format!("/v1/workspaces/{ws}/messages/{record_id}");

    // Starter tries ordinary PATCH and streaming PATCH while the huddle is live.
    for (label, payload) in [
        ("ordinary edit", json!({ "body": "내가 바꾼 허들 본문" })),
        (
            "stream edit",
            json!({ "body": "스트림으로 바꾼 본문", "stream": { "rev": 1, "final": true } }),
        ),
    ] {
        let res = api_json(&client, Method::PATCH, &base, &record_path, &alice, payload).await;
        assert_eq!(res.status(), 403, "{label}");
        let body: Value = res.json().await.expect("403 body");
        assert_eq!(
            body["error"]["message"],
            json!("huddle records are written by the server"),
            "{label}: {body}"
        );
        assert!(
            body["error"].get("code").is_none(),
            "{label} must not mint a new error.code: {body}"
        );
    }

    // Non-author gets the authorship refusal, not the server-owned refusal.
    let bob_res = api_json(
        &client,
        Method::PATCH,
        &base,
        &record_path,
        &bob,
        json!({ "body": "남의 허들 글" }),
    )
    .await;
    assert_eq!(bob_res.status(), 403);
    let bob_body: Value = bob_res.json().await.expect("bob 403 body");
    assert_eq!(
        bob_body["error"]["message"],
        json!("only the message author may edit")
    );

    // Nothing on the live record changed, and no edit outbox or audit row was written.
    let live = record_messages(&su, channel).await;
    assert_eq!(live.len(), 1);
    assert_eq!(live[0].3, "sent");
    assert_eq!(live[0].5.as_deref(), Some("허들을 시작했습니다"));
    assert!(live[0].7, "edited_at stays NULL");
    assert_eq!(
        message_frames(&su, ws, record_id, "message.edited").await,
        0
    );
    let edit_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 \
            AND target_id = $2 AND action = 'message.edited'",
    )
    .bind(ws)
    .bind(record_id)
    .fetch_one(&su)
    .await
    .expect("count edit audits");
    assert_eq!(edit_audits, 0);

    // End the huddle and confirm the ended record is still non-editable.
    assert_eq!(
        api(
            &client,
            Method::POST,
            &base,
            &format!("/v1/workspaces/{ws}/huddles/{huddle_id}/join"),
            &alice,
        )
        .await
        .status(),
        200
    );
    assert_eq!(
        api(
            &client,
            Method::POST,
            &base,
            &format!("/v1/workspaces/{ws}/huddles/{huddle_id}/leave"),
            &alice,
        )
        .await
        .status(),
        200
    );
    let ended_body_before = record_messages(&su, channel).await[0].5.clone();
    let after_end = api_json(
        &client,
        Method::PATCH,
        &base,
        &record_path,
        &alice,
        json!({ "body": "끝난 허들 본문 고침" }),
    )
    .await;
    assert_eq!(after_end.status(), 403);
    let after_end_body: Value = after_end.json().await.expect("ended 403 body");
    assert!(after_end_body["error"].get("code").is_none());
    assert_eq!(record_messages(&su, channel).await[0].5, ended_body_before);
    assert_eq!(
        message_frames(&su, ws, record_id, "message.edited").await,
        1,
        "only the server's end frame exists"
    );

    // Positive control 1: the starter's ordinary text message is still editable.
    let plain_edit = api_json(
        &client,
        Method::PATCH,
        &base,
        &format!("/v1/workspaces/{ws}/messages/{plain_id}"),
        &alice,
        json!({ "body": "일반 메시지 고침" }),
    )
    .await;
    assert_eq!(plain_edit.status(), 200);
    assert_eq!(
        plain_edit.json::<Value>().await.unwrap()["body"],
        json!("일반 메시지 고침")
    );

    // Positive control 2: deleting the record stays open.
    let record_delete = api(&client, Method::DELETE, &base, &record_path, &alice).await;
    assert_eq!(record_delete.status(), 200);

    // #6436 — refusal precedence matches approval cards: editing a deleted own huddle record
    // still returns 403 `HuddleRecordOwned` (not 400 `EditDeleted`), while a non-author still
    // receives 403 `NotAuthorForEdit`.
    for (label, payload) in [
        ("deleted ordinary edit", json!({ "body": "지운 뒤 고침" })),
        (
            "deleted stream edit",
            json!({ "body": "지운 뒤 스트림", "stream": { "rev": 1, "final": true } }),
        ),
    ] {
        let res = api_json(&client, Method::PATCH, &base, &record_path, &alice, payload).await;
        assert_eq!(res.status(), 403, "{label}");
        let body: Value = res.json().await.expect("deleted 403 body");
        assert_eq!(
            body["error"]["message"],
            json!("huddle records are written by the server"),
            "{label}: {body}"
        );
        assert!(
            body["error"].get("code").is_none(),
            "{label} must not mint a new error.code: {body}"
        );
    }
    let bob_deleted_res = api_json(
        &client,
        Method::PATCH,
        &base,
        &record_path,
        &bob,
        json!({ "body": "남의 지운 허들 글" }),
    )
    .await;
    assert_eq!(bob_deleted_res.status(), 403);
    let bob_deleted_body: Value = bob_deleted_res.json().await.expect("bob deleted 403 body");
    assert_eq!(
        bob_deleted_body["error"]["message"],
        json!("only the message author may edit")
    );
}
