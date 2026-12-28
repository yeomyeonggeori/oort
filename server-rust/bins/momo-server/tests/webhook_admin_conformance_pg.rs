//! **The two webhook panels' own sequences, replayed against the real server** (#1222 / T13).
//!
//! Organised by *client*, not by server surface — the same discipline as
//! `settings_conformance_pg.rs`. Both panels were landed on 2026-08-09 against a
//! server that had none of these routes, so every call below is one the deployed
//! client already makes and was getting a 404 for.
//!
//! | # | panel | call | client |
//! |---|---|---|---|
//! | 1 | 웹훅 | `GET …/webhooks` | `features/webhooks/api.ts:74` |
//! | 2 | 웹훅 | `POST …/webhooks` | `features/webhooks/api.ts:86` |
//! | 3 | 웹훅 | `POST …/webhooks/{id}/rotate` | `features/webhooks/api.ts:105` |
//! | 4 | 웹훅 | `DELETE …/webhooks/{id}` | `features/webhooks/api.ts:117` |
//! | 5 | 이벤트 구독 | `GET·POST·PUT·DELETE …/event-subscriptions` | `features/settings/eventSubscriptions.ts:465` |
//!
//! Properties asserted here that no single call could show on its own:
//!
//! * **A credential is answered once and is never readable again.** The create
//!   response carries it, the list that follows does not, and the value is not in
//!   Postgres in any form a `LIKE` can find.
//! * **Managing a webhook is not a broadcast.** No route in this batch may append
//!   an `outbox` row; the test counts before and after.
//! * **RLS is what stops a foreign tenant, not a `WHERE` clause.** The second
//!   test runs the same domain reads under another tenant's GUC and requires zero
//!   rows, then re-runs them under the owning tenant's and requires them back —
//!   so a green result cannot come from a query that returns nothing anyway.
//! * **The SSRF guard is enforced by the route, not by the panel.** A private
//!   destination is refused with a 400 even though the client would never send
//!   one.
//!
//! `#[ignore]` because it needs a real Postgres. Run:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-server --test webhook_admin_conformance_pg -- --ignored --nocapture
//! ```

mod common;

use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::sqlx::Row;
use momo_db::PgPool;
use momo_server::config::WebhookSettings;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// harness (same contract as settings_conformance_pg.rs)
// ---------------------------------------------------------------------------

/// Deliberately different from the app secret, for the same reason B4 split the
/// Centrifugo key and MOMO-572 split the provider key: one leak must not be two.
const TEST_OUTBOUND_MASTER_KEY: &str = "webhook-conformance-outbound-master-key";
/// #2066: distinct from the outbound key AND from `TEST_JWT_SECRET`, so a
/// derivation that silently fell back to either one fails these tests.
const TEST_INGRESS_MASTER_KEY: &str = "webhook-conformance-ingress-master-key";

/// Boot the router with the webhook surface configured the way a deployment
/// would: a dedicated outbound master key and HTTPS-only destinations.
async fn start_server(pool: PgPool) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_webhook(WebhookSettings {
        ingress_master_key: TEST_INGRESS_MASTER_KEY.to_string(),
        outbound_master_key: TEST_OUTBOUND_MASTER_KEY.to_string(),
        allow_development_http: false,
        doorbell_enabled: false,
        per_installation_limit: 60,
    });
    serve_state(state).await
}

// ---------------------------------------------------------------------------
// fixtures (superuser → bypass RLS)
// ---------------------------------------------------------------------------

struct Fixture {
    workspace: Uuid,
    owner: Uuid,
    member: Uuid,
    admin: Uuid,
    channel: Uuid,
    owner_email: String,
    member_email: String,
    admin_email: String,
}

/// One workspace, an owner, a plain member (the 403 case), an admin, and one
/// public channel for the installation to bind to.
async fn seed(su: &PgPool, hint: &str) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");

    let mut people = Vec::new();
    for role in ["owner", "member", "admin"] {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'human', $3, $3)",
        )
        .bind(id)
        .bind(workspace)
        .bind(id.to_string())
        .execute(su)
        .await
        .expect("seed member");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, $3::membership_role)",
        )
        .bind(workspace)
        .bind(id)
        .bind(role)
        .execute(su)
        .await
        .expect("seed workspace_membership");
        let email = format!("{id}@webhook.test");
        sqlx::query(
            "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
             VALUES ($1, $2, $3, true, momo_password_hash($4))",
        )
        .bind(id)
        .bind(workspace)
        .bind(&email)
        .bind(TEST_PASSWORD)
        .execute(su)
        .await
        .expect("seed human");
        people.push((id, email));
    }

    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, 'public', 'general', 'webhook target', $3)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(people[0].0)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");

    Fixture {
        workspace,
        owner: people[0].0,
        member: people[1].0,
        admin: people[2].0,
        channel,
        owner_email: people[0].1.clone(),
        member_email: people[1].1.clone(),
        admin_email: people[2].1.clone(),
    }
}

async fn outbox_rows(su: &PgPool) -> i64 {
    sqlx::query("SELECT count(*)::bigint FROM outbox")
        .fetch_one(su)
        .await
        .expect("count outbox")
        .get::<i64, _>(0)
}

async fn audit_rows(su: &PgPool, workspace: Uuid, action: &str) -> i64 {
    sqlx::query("SELECT count(*)::bigint FROM audit_log WHERE workspace_id = $1 AND action = $2")
        .bind(workspace)
        .bind(action)
        .fetch_one(su)
        .await
        .expect("count audit")
        .get::<i64, _>(0)
}

/// Is this exact string anywhere in the two tables that could hold it? The
/// one-time credential must be absent from both, in every column.
async fn secret_is_stored_anywhere(su: &PgPool, secret: &str) -> bool {
    let found: i64 = sqlx::query(
        "SELECT count(*)::bigint FROM webhook_secret_key \
          WHERE COALESCE(secret_ref,'') = $1 OR COALESCE(token_hash,'') = $1",
    )
    .bind(secret)
    .fetch_one(su)
    .await
    .expect("scan webhook_secret_key")
    .get(0);
    let subscriptions: i64 =
        sqlx::query("SELECT count(*)::bigint FROM event_subscription WHERE secret_ref = $1")
            .bind(secret)
            .fetch_one(su)
            .await
            .expect("scan event_subscription")
            .get(0);
    found + subscriptions > 0
}

// ---------------------------------------------------------------------------
// 1. the 웹훅 panel's sequence
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_webhook_panel_installs_rotates_and_revokes() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "webhook").await;
    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let auth = |request: reqwest::RequestBuilder| request.bearer_auth(&token);
    let collection = format!("{base}/v1/workspaces/{}/webhooks", fixture.workspace);
    let outbox_before = outbox_rows(&su).await;

    // -- 1. list: empty before anything is installed -----------------------
    let empty: Value = auth(http.get(&collection))
        .send()
        .await
        .expect("list")
        .json()
        .await
        .expect("list body");
    assert_eq!(
        empty["installations"].as_array().map(Vec::len),
        Some(0),
        "{empty}"
    );

    // -- 2. create: 201, no-store, and the ONE reveal -----------------------
    let response = auth(http.post(&collection))
        .json(&json!({
            "channelId": fixture.channel.to_string(),
            "mode": "native",
            "label": "CI 알림",
        }))
        .send()
        .await
        .expect("create");
    assert_eq!(response.status(), 201);
    assert_eq!(
        response
            .headers()
            .get("cache-control")
            .and_then(|value| value.to_str().ok()),
        Some("no-store"),
        "a one-time credential must not be cacheable"
    );
    let created: Value = response.json().await.expect("create body");
    let installation_id = created["installation"]["id"]
        .as_str()
        .expect("installation id")
        .to_string();
    let secret = created["secret"]
        .as_str()
        .expect("native reveal")
        .to_string();
    assert!(secret.starts_with("momo_whsec_v1."), "{created}");
    assert_eq!(created["signatureVersion"], "v1");
    assert_eq!(created["algorithm"], "HMAC-SHA256");
    assert_eq!(
        created["url"],
        format!("/v1/webhooks/{}/{installation_id}", fixture.workspace),
        "the ingress path is relative so the client resolves it against its own origin"
    );
    assert_eq!(created["installation"]["status"], "active");
    assert_eq!(
        created["installation"]["channelId"],
        fixture.channel.to_string()
    );

    // The four rows ADR-0115 says a create is, and the author that is NOT the
    // installer — the property that stops CI messages from looking like a person.
    let author: Uuid = created["installation"]["authorMemberId"]
        .as_str()
        .expect("author")
        .parse()
        .expect("author uuid");
    assert_ne!(
        author, fixture.owner,
        "an ingress message must not be attributed to whoever installed the hook"
    );
    let author_kind: String = sqlx::query("SELECT kind::text FROM member WHERE id = $1")
        .bind(author)
        .fetch_one(&su)
        .await
        .expect("author member")
        .get(0);
    assert_eq!(author_kind, "agent");
    let author_is_agent: i64 =
        sqlx::query("SELECT count(*)::bigint FROM agent WHERE member_id = $1")
            .bind(author)
            .fetch_one(&su)
            .await
            .expect("agent row")
            .get(0);
    assert_eq!(
        author_is_agent, 0,
        "the service member has no agent row, so nothing can ever run as it"
    );
    assert_eq!(
        audit_rows(&su, fixture.workspace, "webhook.issued").await,
        1
    );

    // -- the reveal is never readable again --------------------------------
    assert!(
        !secret_is_stored_anywhere(&su, &secret).await,
        "the native secret is derived, never persisted"
    );
    let listed: Value = auth(http.get(&collection))
        .send()
        .await
        .expect("list after create")
        .json()
        .await
        .expect("list body");
    let row = &listed["installations"][0];
    assert_eq!(row["id"], installation_id.as_str());
    for forbidden in ["secret", "url", "keyId"] {
        assert!(
            row.get(forbidden).is_none(),
            "the list contract carries no credential material, found {forbidden}: {listed}"
        );
    }

    // -- 3. rotate: a second reveal, a different value ----------------------
    let rotate_url = format!("{collection}/{installation_id}/rotate");
    let rotated: Value = auth(http.post(&rotate_url))
        .json(&json!({ "overlapSeconds": 60 }))
        .send()
        .await
        .expect("rotate")
        .json()
        .await
        .expect("rotate body");
    let rotated_secret = rotated["secret"].as_str().expect("rotate reveal");
    assert_ne!(
        rotated_secret, secret,
        "a rotation that returned the same value would not be a rotation"
    );
    assert_eq!(rotated["overlapSeconds"], 60);
    assert_eq!(
        audit_rows(&su, fixture.workspace, "webhook.rotated").await,
        1
    );

    // The overlap is a DEADLINE on the old key, not a delete: the previous
    // credential must still exist and must now expire.
    let live_keys: i64 = sqlx::query(
        "SELECT count(*)::bigint FROM webhook_secret_key \
          WHERE installation_id = $1::uuid AND revoked_at IS NULL",
    )
    .bind(&installation_id)
    .fetch_one(&su)
    .await
    .expect("count keys")
    .get(0);
    assert_eq!(live_keys, 2, "the previous key survives its overlap window");
    let expiring: i64 = sqlx::query(
        "SELECT count(*)::bigint FROM webhook_secret_key \
          WHERE installation_id = $1::uuid AND valid_until IS NOT NULL",
    )
    .bind(&installation_id)
    .fetch_one(&su)
    .await
    .expect("count expiring")
    .get(0);
    assert_eq!(expiring, 1);

    // Out-of-range overlap is a 400 before anything is written.
    assert_eq!(
        auth(http.post(&rotate_url))
            .json(&json!({ "overlapSeconds": 604_801 }))
            .send()
            .await
            .expect("rotate too long")
            .status(),
        400
    );

    // -- 4. revoke: irreversible, and repeatable ----------------------------
    let revoked: Value = auth(http.delete(format!("{collection}/{installation_id}")))
        .send()
        .await
        .expect("revoke")
        .json()
        .await
        .expect("revoke body");
    assert_eq!(revoked["revoked"], true);
    assert_eq!(revoked["installation"]["status"], "revoked");
    let live_after: i64 = sqlx::query(
        "SELECT count(*)::bigint FROM webhook_secret_key \
          WHERE installation_id = $1::uuid AND revoked_at IS NULL",
    )
    .bind(&installation_id)
    .fetch_one(&su)
    .await
    .expect("count keys after revoke")
    .get(0);
    assert_eq!(live_after, 0, "every credential dies with the installation");

    // A rotate after revoke is a 409, not a new credential for a dead hook.
    assert_eq!(
        auth(http.post(&rotate_url))
            .json(&json!({ "overlapSeconds": 0 }))
            .send()
            .await
            .expect("rotate revoked")
            .status(),
        409
    );
    // DELETE stays safe to repeat and does not write a second audit line.
    assert_eq!(
        auth(http.delete(format!("{collection}/{installation_id}")))
            .send()
            .await
            .expect("revoke twice")
            .status(),
        200
    );
    assert_eq!(
        audit_rows(&su, fixture.workspace, "webhook.revoked").await,
        1
    );

    // -- red proofs: the gates, exercised ----------------------------------
    let member_token = login(&http, &base, fixture.workspace, &fixture.member_email).await;
    assert_eq!(
        http.get(&collection)
            .bearer_auth(&member_token)
            .send()
            .await
            .expect("member list")
            .status(),
        403,
        "a plain member must not read the workspace's ingress installations"
    );
    assert_eq!(
        auth(http.post(&collection))
            .json(&json!({
                "channelId": Uuid::new_v4().to_string(),
                "mode": "native",
                "label": "nope",
            }))
            .send()
            .await
            .expect("create foreign channel")
            .status(),
        404,
        "an installation must bind to an active channel in THIS workspace"
    );
    assert_eq!(
        auth(http.post(&collection))
            .json(&json!({
                "channelId": fixture.channel.to_string(),
                "mode": "discord",
                "label": "nope",
            }))
            .send()
            .await
            .expect("create bad mode")
            .status(),
        400
    );

    // -- managing a webhook is not a broadcast -----------------------------
    assert_eq!(
        outbox_rows(&su).await,
        outbox_before,
        "no route in this batch may append an outbox row"
    );
}

// ---------------------------------------------------------------------------
// 1b. the target channel gate (R79 · ADR-0115 증보 1 · ADR-0235 D2)
// ---------------------------------------------------------------------------

async fn seed_channel(su: &PgPool, f: &Fixture, kind: &str, dm_key: Option<String>) -> Uuid {
    let id = Uuid::new_v4();
    let name = (kind != "dm").then(|| format!("c-{}", id.simple()));
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $6)",
    )
    .bind(id)
    .bind(f.workspace)
    .bind(kind)
    .bind(name)
    .bind(dm_key)
    .bind(f.owner)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(f.workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    id
}

async fn seat(su: &PgPool, f: &Fixture, channel: Uuid, member: Uuid, left: bool) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, left_at) \
         VALUES ($1, $2, $3, CASE WHEN $4 THEN now() ELSE NULL END) \
         ON CONFLICT (channel_id, member_id) \
         DO UPDATE SET left_at = CASE WHEN $4 THEN now() ELSE NULL END",
    )
    .bind(f.workspace)
    .bind(channel)
    .bind(member)
    .bind(left)
    .execute(su)
    .await
    .expect("seat member");
}

/// (installations, dedicated authors) in one workspace — the two things a
/// create writes that a refusal must leave untouched.
async fn install_counts(su: &PgPool, workspace: Uuid) -> (i64, i64) {
    let row = sqlx::query(
        "SELECT (SELECT count(*) FROM webhook_installation WHERE workspace_id = $1)::bigint, \
                (SELECT count(*) FROM member WHERE workspace_id = $1 AND kind = 'agent' \
                    AND handle LIKE 'webhook-%')::bigint",
    )
    .bind(workspace)
    .fetch_one(su)
    .await
    .expect("count installations");
    (row.get(0), row.get(1))
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_ingress_address_binds_only_to_a_channel_its_installer_may_reach() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su, "wh-target").await;
    let foreign = seed(&su, "wh-target-foreign").await;
    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, f.workspace, &f.owner_email).await;
    let admin = login(&http, &base, f.workspace, &f.admin_email).await;
    let member = login(&http, &base, f.workspace, &f.member_email).await;
    let collection = format!("{base}/v1/workspaces/{}/webhooks", f.workspace);
    let create = |token: &str, channel: Uuid| {
        http.post(&collection)
            .bearer_auth(token.to_string())
            .json(&json!({ "channelId": channel.to_string(), "mode": "native", "label": "t" }))
            .send()
    };

    let private = seed_channel(&su, &f, "private", None).await;
    seat(&su, &f, private, f.owner, false).await;
    let dm = seed_channel(&su, &f, "dm", Some(format!("dm:{}", Uuid::new_v4()))).await;
    let group = seed_channel(&su, &f, "dm", Some(format!("group:{}", Uuid::new_v4()))).await;
    // The admin sits in both DMs, so only the kind check can refuse them.
    for room in [dm, group] {
        seat(&su, &f, room, f.owner, false).await;
        seat(&su, &f, room, f.admin, false).await;
    }
    seat(&su, &f, group, f.member, false).await;
    let archived = seed_channel(&su, &f, "public", None).await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(archived)
        .execute(&su)
        .await
        .expect("archive channel");
    // The plain member is IN the public channel and still refused.
    seat(&su, &f, f.channel, f.member, false).await;

    // The 404 a channel that does not exist gets — every refusal below must be it.
    let missing = create(&owner, Uuid::new_v4())
        .await
        .expect("missing channel");
    assert_eq!(missing.status(), 404);
    let missing: Value = missing.json().await.expect("404 body");

    let refused = |label: &'static str, token: String, channel: Uuid| {
        let su = su.clone();
        let missing = missing.clone();
        let create = &create;
        async move {
            let before = install_counts(&su, f.workspace).await;
            let response = create(&token, channel).await.expect(label);
            assert_eq!(response.status(), 404, "{label}");
            let body: Value = response.json().await.expect("refusal body");
            assert_eq!(
                body, missing,
                "{label}: indistinguishable from a missing channel"
            );
            assert_eq!(
                install_counts(&su, f.workspace).await,
                before,
                "{label}: wrote"
            );
        }
    };
    refused("owner → 1:1 DM", owner.clone(), dm).await;
    refused("admin → 1:1 DM", admin.clone(), dm).await;
    refused("owner → group DM", owner.clone(), group).await;
    refused("admin → group DM", admin.clone(), group).await;
    refused("owner → archived", owner.clone(), archived).await;
    refused("owner → other workspace", owner.clone(), foreign.channel).await;
    refused("admin outside private", admin.clone(), private).await;
    seat(&su, &f, private, f.admin, true).await;
    refused("admin who left private", admin.clone(), private).await;

    seat(&su, &f, private, f.member, false).await;
    let before = install_counts(&su, f.workspace).await;
    for channel in [f.channel, private, group] {
        let response = create(&member, channel).await.expect("member create");
        assert_eq!(
            response.status(),
            403,
            "a plain member is refused, even inside"
        );
    }
    assert_eq!(install_counts(&su, f.workspace).await, before);

    // The positive controls: each success writes exactly one address and author.
    let mut expected = before;
    for (label, token, channel) in [
        ("owner → public", &owner, f.channel),
        ("admin → public, not a member", &admin, f.channel),
        ("owner → own private", &owner, private),
    ] {
        let response = create(token, channel).await.expect(label);
        assert_eq!(response.status(), 201, "{label}");
        expected = (expected.0 + 1, expected.1 + 1);
        assert_eq!(install_counts(&su, f.workspace).await, expected, "{label}");
    }
    seat(&su, &f, private, f.admin, false).await;
    assert_eq!(
        create(&admin, private).await.expect("rejoined").status(),
        201
    );
    assert_eq!(
        install_counts(&su, foreign.workspace).await,
        (0, 0),
        "nothing landed in the other workspace"
    );
}

// ---------------------------------------------------------------------------
// 1b'. an archive racing a create (#7134 · R19 · R79)
// ---------------------------------------------------------------------------

/// The backend `holder` is making wait (`waiter`, when given, must be that
/// one), read from the lock manager — the ordering below is a lock wait, never a
/// timer. Panics if `racer` finishes first: it got through without waiting.
async fn blocked_by<T>(
    su: &PgPool,
    holder: i32,
    waiter: Option<i32>,
    racer: &tokio::task::JoinHandle<T>,
    what: &str,
) -> i32 {
    for _ in 0..500 {
        assert!(!racer.is_finished(), "{what}: did not wait");
        let found: Option<i32> = sqlx::query_scalar(
            "SELECT pid FROM pg_stat_activity \
              WHERE $1 = ANY(pg_blocking_pids(pid)) AND ($2::int IS NULL OR pid = $2) LIMIT 1",
        )
        .bind(holder)
        .bind(waiter)
        .fetch_optional(su)
        .await
        .expect("probe pg_blocking_pids");
        if let Some(pid) = found {
            return pid;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("{what}: never waited on the lock it should have");
}

const ARCHIVE: &str =
    "UPDATE channel SET archived_at = COALESCE(archived_at, now()), updated_at = now() WHERE id = $1";

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_archive_and_a_create_on_one_channel_never_interleave() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su, "wh-archive-race").await;
    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let admin = login(&http, &base, f.workspace, &f.admin_email).await;
    let collection = format!("{base}/v1/workspaces/{}/webhooks", f.workspace);
    let create = |channel: Uuid| {
        let request = http
            .post(&collection)
            .bearer_auth(&admin)
            .json(&json!({ "channelId": channel.to_string(), "mode": "native", "label": "t" }));
        tokio::spawn(async move {
            let response = request.send().await.expect("create");
            let status = response.status().as_u16();
            (status, response.json::<Value>().await.expect("create body"))
        })
    };
    let missing = create(Uuid::new_v4()).await.expect("missing channel");
    assert_eq!(missing.0, 404);

    // ① The archive holds the channel first (the weakest archiving write, a bare
    // UPDATE, uncommitted): the create waits for it, then answers the missing
    // channel's 404 and writes neither an address nor an author.
    let target = seed_channel(&su, &f, "public", None).await;
    let before = install_counts(&su, f.workspace).await;
    let mut archive = su.begin().await.expect("archive tx");
    let archiver: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *archive)
        .await
        .expect("archiver pid");
    sqlx::query(ARCHIVE)
        .bind(target)
        .execute(&mut *archive)
        .await
        .expect("archive");
    let racing = create(target);
    blocked_by(&su, archiver, None, &racing, "① create").await;
    archive.commit().await.expect("archive commit");
    let (status, body) = racing.await.expect("create task");
    assert_eq!((status, &body), (404, &missing.1), "① as if missing");
    assert_eq!(install_counts(&su, f.workspace).await, before, "① wrote");

    // ② The create's check comes first: park it between the check and the write
    // on the install lock it takes next, then archive. The archive must wait for
    // the create's transaction; the create lands its one address and author.
    let target = seed_channel(&su, &f, "public", None).await;
    let before = install_counts(&su, f.workspace).await;
    let mut park = su.begin().await.expect("park tx");
    let parker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *park)
        .await
        .expect("parker pid");
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("external-webhook-install:{}", f.workspace))
        .execute(&mut *park)
        .await
        .expect("park the create");
    let racing = create(target);
    let creator = blocked_by(&su, parker, None, &racing, "② create").await;
    let mut archive = su.acquire().await.expect("archive connection");
    let archiver: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *archive)
        .await
        .expect("archiver pid");
    let archiving = tokio::spawn(async move {
        let done = sqlx::query(ARCHIVE)
            .bind(target)
            .execute(&mut *archive)
            .await;
        done.expect("archive").rows_affected()
    });
    blocked_by(&su, creator, Some(archiver), &archiving, "② archive").await;
    assert!(!racing.is_finished(), "② the create is still parked");
    park.commit().await.expect("release the create");
    let (status, body) = racing.await.expect("create task");
    assert_eq!(status, 201, "② checked first → created: {body}");
    assert_eq!(
        install_counts(&su, f.workspace).await,
        (before.0 + 1, before.1 + 1),
        "② checked first → exactly one address and one author"
    );
    assert_eq!(
        archiving.await.expect("archive task"),
        1,
        "② …and then the archive completes"
    );
}

// ---------------------------------------------------------------------------
// 1c. list · rotate · revoke take the same channel gate (#7102 · R79 · R19)
// ---------------------------------------------------------------------------

/// (keys, keys with a deadline, revoked keys) under one installation — what a
/// refused rotate or revoke must leave exactly as it found it.
async fn key_state(su: &PgPool, installation: &str) -> (i64, i64, i64) {
    let row = sqlx::query(
        "SELECT count(*)::bigint, count(valid_until)::bigint, count(revoked_at)::bigint \
           FROM webhook_secret_key WHERE installation_id = $1::uuid",
    )
    .bind(installation)
    .fetch_one(su)
    .await
    .expect("key state");
    (row.get(0), row.get(1), row.get(2))
}

async fn installation_revoked(su: &PgPool, installation: &str) -> bool {
    sqlx::query("SELECT revoked_at IS NOT NULL FROM webhook_installation WHERE id = $1::uuid")
        .bind(installation)
        .fetch_one(su)
        .await
        .expect("installation row")
        .get(0)
}

fn listed_ids(body: &Value) -> Vec<String> {
    let mut ids: Vec<String> = body["installations"]
        .as_array()
        .expect("installations array")
        .iter()
        .map(|row| row["id"].as_str().expect("id").to_string())
        .collect();
    ids.sort();
    ids
}

fn sorted(ids: &[&String]) -> Vec<String> {
    let mut ids: Vec<String> = ids.iter().map(|id| (*id).clone()).collect();
    ids.sort();
    ids
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_admin_outside_a_private_channel_can_neither_see_rotate_nor_revoke_its_address() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su, "wh-manage").await;
    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, f.workspace, &f.owner_email).await;
    let admin = login(&http, &base, f.workspace, &f.admin_email).await;
    let collection = format!("{base}/v1/workspaces/{}/webhooks", f.workspace);

    let private = seed_channel(&su, &f, "private", None).await;
    seat(&su, &f, private, f.owner, false).await;

    let create = |channel: Uuid, label: &'static str| {
        let request = http
            .post(&collection)
            .bearer_auth(&owner)
            .json(&json!({ "channelId": channel.to_string(), "mode": "native", "label": label }));
        async move {
            let response = request.send().await.expect(label);
            assert_eq!(response.status(), 201, "{label}");
            let body: Value = response.json().await.expect("create body");
            body["installation"]["id"].as_str().expect("id").to_string()
        }
    };
    let public_id = create(f.channel, "public").await;
    let private_id = create(private, "private").await;
    let private_revoked_id = create(private, "private, revoked").await;

    let list = |token: &str| {
        let request = http.get(&collection).bearer_auth(token.to_string());
        async move {
            let response = request.send().await.expect("list");
            assert_eq!(response.status(), 200);
            response.json::<Value>().await.expect("list body")
        }
    };
    let rotate = |token: &str, id: &str| {
        let request = http
            .post(format!("{collection}/{id}/rotate"))
            .bearer_auth(token.to_string())
            .json(&json!({ "overlapSeconds": 60 }));
        async move {
            let response = request.send().await.expect("rotate");
            let status = response.status().as_u16();
            (status, response.json::<Value>().await.expect("rotate body"))
        }
    };
    let revoke = |token: &str, id: &str| {
        let request = http
            .delete(format!("{collection}/{id}"))
            .bearer_auth(token.to_string());
        async move {
            let response = request.send().await.expect("revoke");
            let status = response.status().as_u16();
            (status, response.json::<Value>().await.expect("revoke body"))
        }
    };

    let (status, _) = revoke(&owner, &private_revoked_id).await;
    assert_eq!(status, 200, "the seated owner revokes one private address");

    // The owner sits in the private channel and sees all three.
    assert_eq!(
        listed_ids(&list(&owner).await),
        sorted(&[&public_id, &private_id, &private_revoked_id]),
        "a seated owner's list"
    );

    // The answers an address that does not exist gets — every refusal must be them.
    let missing = Uuid::new_v4().to_string();
    let missing_rotate = rotate(&admin, &missing).await;
    assert_eq!(missing_rotate.0, 404);
    let missing_revoke = revoke(&admin, &missing).await;
    assert_eq!(missing_revoke.0, 404);

    let refused = |label: &'static str| {
        let su = su.clone();
        let admin = admin.clone();
        let public_id = public_id.clone();
        let private_id = private_id.clone();
        let private_revoked_id = private_revoked_id.clone();
        let private = private.to_string();
        let missing_rotate = missing_rotate.clone();
        let missing_revoke = missing_revoke.clone();
        let list = &list;
        let rotate = &rotate;
        let revoke = &revoke;
        async move {
            let listed = list(&admin).await;
            assert_eq!(
                listed_ids(&listed),
                vec![public_id.clone()],
                "{label}: the list keeps the public address and nothing private"
            );
            assert!(
                !listed.to_string().contains(&private),
                "{label}: the private channel id is not in the list: {listed}"
            );
            let audits = (
                audit_rows(&su, f.workspace, "webhook.rotated").await,
                audit_rows(&su, f.workspace, "webhook.revoked").await,
            );
            for (which, id) in [("active", &private_id), ("revoked", &private_revoked_id)] {
                let keys = key_state(&su, id).await;
                let was_revoked = installation_revoked(&su, id).await;
                assert_eq!(
                    rotate(&admin, id).await,
                    missing_rotate,
                    "{label}: rotate {which} private address = a missing address"
                );
                assert_eq!(
                    revoke(&admin, id).await,
                    missing_revoke,
                    "{label}: revoke {which} private address = a missing address"
                );
                assert_eq!(
                    key_state(&su, id).await,
                    keys,
                    "{label}: {which} keys moved"
                );
                assert_eq!(
                    installation_revoked(&su, id).await,
                    was_revoked,
                    "{label}: {which} installation state moved"
                );
            }
            assert_eq!(
                (
                    audit_rows(&su, f.workspace, "webhook.rotated").await,
                    audit_rows(&su, f.workspace, "webhook.revoked").await,
                ),
                audits,
                "{label}: a refusal wrote an audit line"
            );
        }
    };
    refused("admin outside private").await;

    // Positive controls: the gate is the channel, not the role or the route.
    let keys = key_state(&su, &public_id).await;
    let (status, _) = rotate(&admin, &public_id).await;
    assert_eq!(
        status, 200,
        "an admin outside private still rotates a public address"
    );
    assert_eq!(key_state(&su, &public_id).await.0, keys.0 + 1);
    let keys = key_state(&su, &private_id).await;
    let (status, _) = rotate(&owner, &private_id).await;
    assert_eq!(status, 200, "the seated owner rotates the private address");
    assert_eq!(key_state(&su, &private_id).await.0, keys.0 + 1);
    let (status, _) = rotate(&owner, &private_revoked_id).await;
    assert_eq!(
        status, 409,
        "inside the channel a revoked address is still a 409"
    );

    // The admin joins: the private addresses appear and answer.
    seat(&su, &f, private, f.admin, false).await;
    assert_eq!(
        listed_ids(&list(&admin).await),
        sorted(&[&public_id, &private_id, &private_revoked_id]),
        "a seated admin's list"
    );
    let (status, _) = rotate(&admin, &private_id).await;
    assert_eq!(status, 200, "a seated admin rotates");

    // …and leaves: hidden again.
    seat(&su, &f, private, f.admin, true).await;
    refused("admin who left private").await;

    seat(&su, &f, private, f.admin, false).await;
    let (status, body) = revoke(&admin, &private_id).await;
    assert_eq!(status, 200, "a re-seated admin revokes");
    assert_eq!(body["revoked"], true);
}

// ---------------------------------------------------------------------------
// 2. the 이벤트 구독 panel's sequence
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_event_subscription_panel_registers_updates_and_deletes() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "evtsub").await;
    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.owner_email).await;
    let auth = |request: reqwest::RequestBuilder| request.bearer_auth(&token);
    let collection = format!(
        "{base}/v1/workspaces/{}/event-subscriptions",
        fixture.workspace
    );

    // -- create: the ONE reveal --------------------------------------------
    let response = auth(http.post(&collection))
        .json(&json!({
            "url": "https://example.com/oort-hook",
            "eventKinds": ["work.status_changed", "mention", "mention"],
        }))
        .send()
        .await
        .expect("create");
    assert_eq!(response.status(), 201);
    let created: Value = response.json().await.expect("create body");
    let subscription_id = created["eventSubscription"]["id"]
        .as_str()
        .expect("subscription id")
        .to_string();
    let secret = created["secret"].as_str().expect("reveal").to_string();
    assert!(secret.starts_with("momo_evtsec_v1."), "{created}");
    assert_eq!(created["signatureVersion"], "v1");
    assert_eq!(
        created["eventSubscription"]["eventKinds"],
        json!(["mention", "work.status_changed"]),
        "kinds are de-duplicated and sorted, so two identical subscriptions read alike"
    );
    assert_eq!(created["eventSubscription"]["enabled"], true);
    assert!(
        !secret_is_stored_anywhere(&su, &secret).await,
        "the signing secret is derived from secret_ref, never stored"
    );

    // The derivation is the deployed one: a subscriber holding a Swift-issued
    // credential must keep verifying, so the value has to be reproducible from
    // (master key, secret_ref) alone.
    let secret_ref: String =
        sqlx::query("SELECT secret_ref FROM event_subscription WHERE id = $1::uuid")
            .bind(&subscription_id)
            .fetch_one(&su)
            .await
            .expect("read secret_ref")
            .get(0);
    assert_eq!(
        secret,
        momo_webhook::outbound_secret(TEST_OUTBOUND_MASTER_KEY, &secret_ref),
        "the revealed secret must be exactly what the sender will recompute"
    );

    // -- list: the same row, without any signing material -------------------
    let listed: Value = auth(http.get(&collection))
        .send()
        .await
        .expect("list")
        .json()
        .await
        .expect("list body");
    let row = &listed["eventSubscriptions"][0];
    assert_eq!(row["id"], subscription_id.as_str());
    for forbidden in ["secret", "secretRef"] {
        assert!(row.get(forbidden).is_none(), "{listed}");
    }
    assert_eq!(
        audit_rows(&su, fixture.workspace, "event_subscription.created").await,
        1
    );

    // -- update: disable, then re-enable and watch the ledger clear ---------
    let item = format!("{collection}/{subscription_id}");
    let disabled: Value = auth(http.put(&item))
        .json(&json!({ "enabled": false }))
        .send()
        .await
        .expect("disable")
        .json()
        .await
        .expect("disable body");
    assert_eq!(disabled["eventSubscription"]["enabled"], false);
    assert_eq!(
        disabled["eventSubscription"]["disabledReason"],
        "disabled_by_admin"
    );
    assert!(disabled["eventSubscription"]["disabledAtMs"].is_i64());

    // Pretend the sender had counted failures before the admin turned it off.
    sqlx::query("UPDATE event_subscription SET delivery_failure_count = 4 WHERE id = $1::uuid")
        .bind(&subscription_id)
        .execute(&su)
        .await
        .expect("seed failures");
    let reenabled: Value = auth(http.put(&item))
        .json(&json!({ "enabled": true, "url": "https://example.org/moved" }))
        .send()
        .await
        .expect("re-enable")
        .json()
        .await
        .expect("re-enable body");
    assert_eq!(reenabled["eventSubscription"]["enabled"], true);
    assert_eq!(
        reenabled["eventSubscription"]["deliveryFailureCount"], 0,
        "re-enabling must clear the ledger, or the next failure re-trips the threshold"
    );
    assert!(reenabled["eventSubscription"].get("disabledAtMs").is_none());
    assert_eq!(
        reenabled["eventSubscription"]["url"],
        "https://example.org/moved"
    );

    // -- red proofs ---------------------------------------------------------
    assert_eq!(
        auth(http.put(&item))
            .json(&json!({}))
            .send()
            .await
            .expect("empty update")
            .status(),
        400,
        "an empty save must not answer 200 for a change that did not happen"
    );
    for destination in [
        "http://example.com/insecure",
        "https://127.0.0.1/hook",
        "https://192.168.0.5/hook",
        "https://169.254.169.254/latest/meta-data",
        "https://user:pw@example.com/hook",
    ] {
        assert_eq!(
            auth(http.post(&collection))
                .json(&json!({ "url": destination, "eventKinds": ["mention"] }))
                .send()
                .await
                .expect("bad destination")
                .status(),
            400,
            "the SSRF/HTTPS guard is the route's, not the panel's: {destination}"
        );
    }
    assert_eq!(
        auth(http.post(&collection))
            .json(&json!({ "url": "https://example.com/x", "eventKinds": ["telepathy"] }))
            .send()
            .await
            .expect("bad kind")
            .status(),
        400
    );
    let member_token = login(&http, &base, fixture.workspace, &fixture.member_email).await;
    assert_eq!(
        http.get(&collection)
            .bearer_auth(&member_token)
            .send()
            .await
            .expect("member list")
            .status(),
        403,
        "only an owner/admin decides what leaves the workspace"
    );

    // -- delete: the row is gone, the audit line is what remains ------------
    let deleted: Value = auth(http.delete(&item))
        .send()
        .await
        .expect("delete")
        .json()
        .await
        .expect("delete body");
    assert_eq!(deleted["eventSubscription"]["id"], subscription_id.as_str());
    assert_eq!(
        auth(http.delete(&item))
            .send()
            .await
            .expect("delete twice")
            .status(),
        404
    );
    assert_eq!(
        audit_rows(&su, fixture.workspace, "event_subscription.deleted").await,
        1
    );
}

// ---------------------------------------------------------------------------
// 3. RLS, proved by running the same read under the wrong tenant
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_foreign_tenants_guc_sees_neither_family() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let owner = seed(&su, "rls-owner").await;
    let stranger = seed(&su, "rls-stranger").await;
    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, owner.workspace, &owner.owner_email).await;

    http.post(format!("{base}/v1/workspaces/{}/webhooks", owner.workspace))
        .bearer_auth(&token)
        .json(&json!({
            "channelId": owner.channel.to_string(),
            "mode": "slack_compatible",
            "label": "slack",
        }))
        .send()
        .await
        .expect("create installation");
    http.post(format!(
        "{base}/v1/workspaces/{}/event-subscriptions",
        owner.workspace
    ))
    .bearer_auth(&token)
    .json(&json!({ "url": "https://example.com/rls", "eventKinds": ["mention"] }))
    .send()
    .await
    .expect("create subscription");

    // The domain reads, run under the NOBYPASSRLS role with each GUC in turn.
    let app_pool = momo_app_pool().await;
    for (workspace, expected, why) in [
        (
            stranger.workspace,
            0usize,
            "a foreign tenant's GUC must see nothing",
        ),
        (
            owner.workspace,
            1usize,
            "…and the owning tenant's must see it, or the zero above proves nothing",
        ),
    ] {
        let counts: (usize, usize) = momo_db::with_tenant_tx(&app_pool, workspace, move |conn| {
            Box::pin(async move {
                let installations = momo_webhook::list_installations(conn, workspace).await?;
                let subscriptions = momo_webhook::list_subscriptions(conn, workspace).await?;
                Ok((installations.len(), subscriptions.len()))
            })
        })
        .await
        .expect("tenant read");
        assert_eq!(counts.0, expected, "webhook_installation: {why}");
        assert_eq!(counts.1, expected, "event_subscription: {why}");
    }

    // And the HTTP path refuses the cross-tenant address outright, before RLS
    // is ever consulted (defence in depth — `workspace_scope`).
    assert_eq!(
        http.get(format!(
            "{base}/v1/workspaces/{}/event-subscriptions",
            stranger.workspace
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("cross-tenant read")
        .status(),
        403
    );
}

/// #7675 (ADR-0115 증보 1 · ADR-0235 D2 · ADR-0229 R19/R79/R80): owner/admin-only controls,
/// 5 refused roles, outside-private 404, revoked 409, idempotent audit with 0 secrets, list fields,
/// DB CHECK constraints, and tenant RLS.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn webhook_controls_enforce_roles_private_channel_revoke_audit_and_db_rls() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su, "wh-ctrl").await;
    let stranger = seed(&su, "wh-ctrl-other").await;

    let seed_person = |ws_role: &'static str| {
        let su = su.clone();
        async move {
            let id = Uuid::new_v4();
            let email = format!("{id}@webhook.test");
            sqlx::query("INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1,$2,'human',$3,$3)")
                .bind(id).bind(f.workspace).bind(id.to_string()).execute(&su).await.unwrap();
            sqlx::query("INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1,$2,$3::membership_role)")
                .bind(f.workspace).bind(id).bind(ws_role).execute(&su).await.unwrap();
            sqlx::query("INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) VALUES ($1,$2,$3,true,momo_password_hash($4))")
                .bind(id).bind(f.workspace).bind(&email).bind(TEST_PASSWORD).execute(&su).await.unwrap();
            (id, email)
        }
    };
    let (ch_admin_id, ch_admin_email) = seed_person("member").await;
    let (guest_id, guest_email) = seed_person("guest").await;
    let (op_id, op_email) = seed_person("member").await;
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id, role) VALUES ($1,$2,$3,'admin')")
        .bind(f.workspace).bind(f.channel).bind(ch_admin_id).execute(&su).await.unwrap();
    for m in [f.member, guest_id, op_id] {
        seat(&su, &f, f.channel, m, false).await;
    }
    let agent_id = Uuid::new_v4();
    sqlx::query("INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1,$2,'agent',$3,$3)")
        .bind(agent_id).bind(f.workspace).bind(agent_id.to_string()).execute(&su).await.unwrap();
    let agent_tok = format!(
        "momo_agent_v1.{}.{}{}",
        f.workspace,
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query("INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, token_hash, scopes, label) VALUES ($1,'agent_bearer',$2,NULL,digest($3::text,'sha256'),ARRAY['messages:write']::text[],'t')")
        .bind(f.workspace).bind(agent_id).bind(&agent_tok).execute(&su).await.unwrap();

    let state = AppState::new(
        momo_app_pool().await,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(momo_server::config::SettingsConfig {
        env_provider: Default::default(),
        platform_admin_emails: vec![op_email.to_ascii_lowercase()],
        environment: "local".to_string(),
    })
    .with_webhook(WebhookSettings {
        ingress_master_key: TEST_INGRESS_MASTER_KEY.into(),
        outbound_master_key: TEST_OUTBOUND_MASTER_KEY.into(),
        allow_development_http: false,
        doorbell_enabled: false,
        per_installation_limit: 60,
    });
    let base = serve_state(state).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, f.workspace, &f.owner_email).await;
    let admin = login(&http, &base, f.workspace, &f.admin_email).await;
    let ch_admin = login(&http, &base, f.workspace, &ch_admin_email).await;
    let member = login(&http, &base, f.workspace, &f.member_email).await;
    let guest = login(&http, &base, f.workspace, &guest_email).await;
    let operator = login(&http, &base, f.workspace, &op_email).await;

    let private = seed_channel(&su, &f, "private", None).await;
    seat(&su, &f, private, f.owner, false).await;
    let coll = format!("{base}/v1/workspaces/{}/webhooks", f.workspace);
    let pub_c: Value = http
        .post(&coll)
        .bearer_auth(&owner)
        .json(&json!({"channelId": f.channel.to_string(), "mode": "native", "label": "pub"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let priv_c: Value = http
        .post(&coll)
        .bearer_auth(&owner)
        .json(
            &json!({"channelId": private.to_string(), "mode": "slack_compatible", "label": "priv"}),
        )
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let pub_id = pub_c["installation"]["id"].as_str().unwrap().to_string();
    let priv_id = priv_c["installation"]["id"].as_str().unwrap().to_string();
    let native_secret = pub_c["secret"].as_str().unwrap().to_string();
    let slack_url = priv_c["url"].as_str().unwrap().to_string();

    // List includes ingressStatus & automationPaused with zero credentials.
    let listed: Value = http
        .get(&coll)
        .bearer_auth(&owner)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        !listed.to_string().contains(&native_secret) && !listed.to_string().contains(&slack_url)
    );
    for item in listed["installations"].as_array().unwrap() {
        assert_eq!(item["ingressStatus"], "active");
        assert_eq!(item["automationPaused"], false);
        for k in ["secret", "url", "keyId"] {
            assert!(item.get(k).is_none());
        }
    }

    // 5 rejected roles: channel admin, member, guest, agent, platform operator -> 403, 0 changes.
    for (who, tok) in [
        ("ch_admin", &ch_admin),
        ("member", &member),
        ("guest", &guest),
        ("agent", &agent_tok),
        ("operator", &operator),
    ] {
        let r = http
            .patch(format!("{coll}/{pub_id}"))
            .bearer_auth(tok)
            .json(&json!({"ingressStatus": "paused"}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403, "{who} must be refused");
    }
    let state_of = |id: &str| {
        let su = su.clone();
        let id = id.to_string();
        async move {
            let row = sqlx::query("SELECT ingress_status, automation_paused FROM webhook_installation WHERE id = $1::uuid")
                .bind(&id).fetch_one(&su).await.unwrap();
            (row.get::<String, _>(0), row.get::<bool, _>(1))
        }
    };
    assert_eq!(state_of(&pub_id).await, ("active".into(), false));
    assert_eq!(audit_rows(&su, f.workspace, "webhook.updated").await, 0);

    // Private channel outside-admin -> same 404 as missing address, 0 changes.
    let missing_resp = http
        .patch(format!("{coll}/{}", Uuid::new_v4()))
        .bearer_auth(&admin)
        .json(&json!({"ingressStatus": "paused"}))
        .send()
        .await
        .unwrap();
    let missing = (
        missing_resp.status().as_u16(),
        missing_resp.json::<Value>().await.unwrap(),
    );
    assert_eq!(missing.0, 404);
    let outside_resp = http
        .patch(format!("{coll}/{priv_id}"))
        .bearer_auth(&admin)
        .json(&json!({"ingressStatus": "paused"}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        (
            outside_resp.status().as_u16(),
            outside_resp.json::<Value>().await.unwrap()
        ),
        missing
    );
    assert_eq!(state_of(&priv_id).await, ("active".into(), false));

    // Positive controls: admin updates public, owner pauses private twice -> 1 audit row, 0 secrets.
    assert_eq!(
        http.patch(format!("{coll}/{pub_id}"))
            .bearer_auth(&admin)
            .json(&json!({"automationPaused": true}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let before = audit_rows(&su, f.workspace, "webhook.updated").await;
    for _ in 0..2 {
        let r = http
            .patch(format!("{coll}/{priv_id}"))
            .bearer_auth(&owner)
            .json(&json!({"ingressStatus": "paused"}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }
    assert_eq!(
        audit_rows(&su, f.workspace, "webhook.updated").await,
        before + 1
    );
    let details: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log WHERE workspace_id = $1 AND action = 'webhook.updated'",
    )
    .bind(f.workspace)
    .fetch_all(&su)
    .await
    .unwrap();
    let joined = serde_json::to_string(&details).unwrap();
    assert!(!joined.contains(&native_secret) && !joined.contains(&slack_url));

    // Revoked cannot resume -> 409, state unchanged.
    let rev: Value = http
        .delete(format!("{coll}/{priv_id}"))
        .bearer_auth(&owner)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rev["installation"]["ingressStatus"], "revoked");
    assert_eq!(
        http.patch(format!("{coll}/{priv_id}"))
            .bearer_auth(&owner)
            .json(&json!({"ingressStatus": "active"}))
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    assert_eq!(state_of(&priv_id).await.0, "revoked");

    // DB CHECK rejects invalid status & un-revoking; RLS returns 0 rows for foreign workspace.
    for bad_sql in [
        "UPDATE webhook_installation SET ingress_status = 'bogus' WHERE id = $1::uuid",
        "UPDATE webhook_installation SET ingress_status = 'active' WHERE id = $1::uuid",
    ] {
        let err = sqlx::query(bad_sql)
            .bind(&priv_id)
            .execute(&su)
            .await
            .unwrap_err();
        assert_eq!(
            err.as_database_error().and_then(|e| e.code()).as_deref(),
            Some("23514")
        );
    }
    let app = momo_app_pool().await;
    let foreign_rows: i64 = momo_db::with_tenant_tx(&app, stranger.workspace, move |conn| {
        let pid = pub_id.clone();
        Box::pin(async move {
            Ok(sqlx::query_scalar::<_, i64>(
                "SELECT count(*)::bigint FROM webhook_installation WHERE id = $1::uuid",
            )
            .bind(pid)
            .fetch_one(&mut *conn)
            .await?)
        })
    })
    .await
    .unwrap();
    assert_eq!(foreign_rows, 0);
}

/// #7729 (ADR-0235 D2 · D6 · S1 · S8 · ADR-0229 R79/R80): 5 signal settings, 4 ineligible-agent
/// rejections, external-agent approved-channel pos/neg, 2-agent rejection, default stage + PR
/// refusal, 5 refused roles + private-channel 404, audit + server-only channel notice + forgery 0,
/// DB CHECK constraints, and tenant RLS.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn webhook_signal_settings_enforce_eligibility_roles_defaults_notice_and_rls() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su, "wh-sig").await;
    let stranger = seed(&su, "wh-sig-other").await;

    let seed_agent = |ws: Uuid, status: &'static str, hosted: bool| {
        let su = su.clone();
        async move {
            let id = Uuid::new_v4();
            let handle = format!("ag-{}", id.simple());
            sqlx::query("INSERT INTO member (id, workspace_id, kind, status, display_name, handle) VALUES ($1,$2,'agent',$3::member_status,$4,$4)")
                .bind(id).bind(ws).bind(status).bind(&handle).execute(&su).await.unwrap();
            let (model, base_url, cfg) = if hosted {
                (
                    "hosted-agent",
                    "https://hosted-agent.invalid/disabled",
                    json!({"execution_mode":"hosted_dial_in"}),
                )
            } else {
                ("test-model", "http://127.0.0.1:9/v1", json!({}))
            };
            sqlx::query("INSERT INTO agent (member_id, workspace_id, model, base_url, config) VALUES ($1,$2,$3,$4,$5)")
                .bind(id).bind(ws).bind(model).bind(base_url).bind(cfg).execute(&su).await.unwrap();
            id
        }
    };
    let active_agent = seed_agent(f.workspace, "active", false).await;
    let suspended_agent = seed_agent(f.workspace, "suspended", false).await;
    let outside_agent = seed_agent(f.workspace, "active", false).await;
    let foreign_agent = seed_agent(stranger.workspace, "active", false).await;
    let hosted_agent = seed_agent(f.workspace, "active", true).await;
    for a in [active_agent, suspended_agent, hosted_agent] {
        seat(&su, &f, f.channel, a, false).await;
    }
    let hc_id = Uuid::new_v4();
    let hc_tok_id = Uuid::new_v4();
    sqlx::query("INSERT INTO hosted_agent_connection (id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, detected_by, approved_channel_ids, approved_scopes, created_by) VALUES ($1,$2,$3,'detected',now(),now(),$4,'{}'::uuid[],ARRAY['agent:port:connect']::text[],$4)")
        .bind(hc_id).bind(f.workspace).bind(hosted_agent).bind(f.owner).execute(&su).await.unwrap();
    sqlx::query("INSERT INTO token (id, workspace_id, kind, credential_class, hosted_connection_id, actor_member_id, audience, token_hash, scopes, label) VALUES ($1,$2,'agent_bearer','hosted_active',$3,$4,'/v1/mcp/agent-port',digest($5::text,'sha256'),ARRAY['agent:port:connect']::text[],'hc')")
        .bind(hc_tok_id).bind(f.workspace).bind(hc_id).bind(hosted_agent).bind(Uuid::new_v4().to_string()).execute(&su).await.unwrap();
    sqlx::query("UPDATE hosted_agent_connection SET status='active', confirmed_by=$2, confirmed_at=now(), proved_by=$2, proved_at=now(), active_token_id=$3 WHERE id=$1")
        .bind(hc_id).bind(f.owner).bind(hc_tok_id).execute(&su).await.unwrap();

    let seed_person = |ws_role: &'static str| {
        let su = su.clone();
        async move {
            let id = Uuid::new_v4();
            let email = format!("{id}@webhook.test");
            sqlx::query("INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1,$2,'human',$3,$3)")
                .bind(id).bind(f.workspace).bind(id.to_string()).execute(&su).await.unwrap();
            sqlx::query("INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1,$2,$3::membership_role)")
                .bind(f.workspace).bind(id).bind(ws_role).execute(&su).await.unwrap();
            sqlx::query("INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) VALUES ($1,$2,$3,true,momo_password_hash($4))")
                .bind(id).bind(f.workspace).bind(&email).bind(TEST_PASSWORD).execute(&su).await.unwrap();
            (id, email)
        }
    };
    let (ch_admin_id, ch_admin_email) = seed_person("member").await;
    let (guest_id, guest_email) = seed_person("guest").await;
    let (op_id, op_email) = seed_person("member").await;
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id, role) VALUES ($1,$2,$3,'admin')")
        .bind(f.workspace).bind(f.channel).bind(ch_admin_id).execute(&su).await.unwrap();
    for m in [f.owner, f.member, guest_id, op_id] {
        seat(&su, &f, f.channel, m, false).await;
    }
    let agent_tok = format!(
        "momo_agent_v1.{}.{}{}",
        f.workspace,
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query("INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, token_hash, scopes, label) VALUES ($1,'agent_bearer',$2,NULL,digest($3::text,'sha256'),ARRAY['messages:write']::text[],'a')")
        .bind(f.workspace).bind(active_agent).bind(&agent_tok).execute(&su).await.unwrap();

    let state = AppState::new(
        momo_app_pool().await,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(momo_server::config::SettingsConfig {
        env_provider: Default::default(),
        platform_admin_emails: vec![op_email.to_ascii_lowercase()],
        environment: "local".to_string(),
    })
    .with_webhook(WebhookSettings {
        ingress_master_key: TEST_INGRESS_MASTER_KEY.into(),
        outbound_master_key: TEST_OUTBOUND_MASTER_KEY.into(),
        allow_development_http: false,
        doorbell_enabled: false,
        per_installation_limit: 60,
    });
    let base = serve_state(state).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, f.workspace, &f.owner_email).await;
    let admin = login(&http, &base, f.workspace, &f.admin_email).await;
    let ch_admin = login(&http, &base, f.workspace, &ch_admin_email).await;
    let member = login(&http, &base, f.workspace, &f.member_email).await;
    let guest = login(&http, &base, f.workspace, &guest_email).await;
    let operator = login(&http, &base, f.workspace, &op_email).await;

    let private = seed_channel(&su, &f, "private", None).await;
    seat(&su, &f, private, f.owner, false).await;
    let coll = format!("{base}/v1/workspaces/{}/webhooks", f.workspace);
    let pub_c: Value = http
        .post(&coll)
        .bearer_auth(&owner)
        .json(&json!({"channelId": f.channel, "mode": "raw_json", "label": "sig-pub"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let priv_c: Value = http
        .post(&coll)
        .bearer_auth(&owner)
        .json(&json!({"channelId": private, "mode": "native", "label": "sig-priv"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let pub_id = pub_c["installation"]["id"].as_str().unwrap().to_string();
    let priv_id = priv_c["installation"]["id"].as_str().unwrap().to_string();

    // Defaults on new address (AC-1).
    let inst = &pub_c["installation"];
    assert!(inst.get("assignedAgentId").is_none());
    assert_eq!(inst["signalType"], "other");
    assert_eq!(inst["signalSeverity"], "normal");
    assert!(inst.get("groupKeyPath").is_none());
    assert_eq!(inst["automationStage"], "notify_only");

    let db_settings = |id: &str| {
        let su = su.clone();
        let id = id.to_string();
        async move {
            let r = sqlx::query("SELECT assigned_agent_id, signal_type, signal_severity, group_key_path, automation_stage FROM webhook_installation WHERE id = $1::uuid")
                .bind(&id).fetch_one(&su).await.unwrap();
            (
                r.get::<Option<Uuid>, _>(0),
                r.get::<String, _>(1),
                r.get::<String, _>(2),
                r.get::<Option<Vec<String>>, _>(3),
                r.get::<String, _>(4),
            )
        }
    };
    let notice_count = |ch: Uuid| {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, i64>("SELECT count(*)::bigint FROM message WHERE channel_id = $1 AND type = 'system' AND props->>'kind' = 'webhook_settings_changed'")
                .bind(ch).fetch_one(&su).await.unwrap()
        }
    };
    let baseline = db_settings(&pub_id).await;

    // 4 ineligible agents + unapproved hosted agent -> 400, 0 DB changes (AC-2, AC-3 neg, AC-11).
    for (why, candidate) in [
        ("foreign workspace agent", foreign_agent),
        ("human member", f.member),
        ("suspended agent", suspended_agent),
        ("agent outside channel", outside_agent),
        ("hosted agent unapproved channel", hosted_agent),
    ] {
        let r = http
            .patch(format!("{coll}/{pub_id}"))
            .bearer_auth(&owner)
            .json(&json!({"assignedAgentId": candidate}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 400, "{why}");
    }
    assert_eq!(db_settings(&pub_id).await, baseline);

    // 2 assigned agents rejected (AC-4), pull_request rejected (AC-5).
    for bad in [
        json!({"assignedAgentId": [active_agent, hosted_agent]}),
        json!({"assignedAgentIds": [active_agent, hosted_agent]}),
        json!({"assignedAgentId": format!("{active_agent},{hosted_agent}")}),
        json!({"assignedAgentId": active_agent, "automationStage": "pull_request"}),
    ] {
        let st = http
            .patch(format!("{coll}/{pub_id}"))
            .bearer_auth(&owner)
            .json(&bad)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16();
        assert!((400..500).contains(&st), "must reject {bad}, got {st}");
    }
    assert_eq!(db_settings(&pub_id).await, baseline);

    // 5 refused roles -> 403; outside admin on private -> 404 (AC-6).
    for (who, tok) in [
        ("ch_admin", &ch_admin),
        ("member", &member),
        ("guest", &guest),
        ("agent", &agent_tok),
        ("operator", &operator),
    ] {
        let r = http
            .patch(format!("{coll}/{pub_id}"))
            .bearer_auth(tok)
            .json(&json!({"assignedAgentId": active_agent}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403, "{who}");
    }
    assert_eq!(
        http.patch(format!("{coll}/{priv_id}"))
            .bearer_auth(&admin)
            .json(&json!({"signalType": "alert"}))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(db_settings(&pub_id).await, baseline);
    assert_eq!(audit_rows(&su, f.workspace, "webhook.updated").await, 0);
    assert_eq!(notice_count(f.channel).await, 0);

    // Hosted agent positive after channel approval (AC-3 pos) + #7987 refuses implicit open_work,
    // while explicit notify_only saves agent/settings + 1 audit & 1 notice (AC-9).
    sqlx::query(
        "UPDATE hosted_agent_connection SET approved_channel_ids = ARRAY[$2]::uuid[] WHERE id = $1",
    )
    .bind(hc_id)
    .bind(f.channel)
    .execute(&su)
    .await
    .unwrap();
    // Approved and attached, but resting or archived: not one to be assigned (#8092). Its connection
    // stays attached meanwhile. RED: either clause out of `hosted_works_in_channel_sql`.
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1, $2, $3, false)",
    )
    .bind(hosted_agent)
    .bind(f.workspace)
    .bind(f.owner)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE agent SET classification = 'team', classification_status = 'classified', \
                classification_source = 'team_registration', classified_at = now() \
          WHERE member_id = $1",
    )
    .bind(hosted_agent)
    .execute(&su)
    .await
    .unwrap();
    let owner_id = f.owner;
    for (why, close, reopen) in [
        (
            "paused",
            format!(
                "UPDATE agent_profile SET paused = true WHERE agent_member_id = '{hosted_agent}'"
            ),
            format!(
                "UPDATE agent_profile SET paused = false WHERE agent_member_id = '{hosted_agent}'"
            ),
        ),
        (
            "archived",
            format!(
                "INSERT INTO team_agent_lifecycle \
                   (workspace_id, agent_member_id, state, archived_at, archived_by, updated_by) \
                 VALUES ('{}', '{hosted_agent}', 'archived', now(), '{owner_id}', '{owner_id}')",
                f.workspace
            ),
            format!("DELETE FROM team_agent_lifecycle WHERE agent_member_id = '{hosted_agent}'"),
        ),
    ] {
        sqlx::query(&close).execute(&su).await.unwrap();
        let refused = http
            .patch(format!("{coll}/{pub_id}"))
            .bearer_auth(&admin)
            .json(&json!({"assignedAgentId": hosted_agent, "automationStage": "notify_only"}))
            .send()
            .await
            .unwrap();
        assert_eq!(refused.status(), 400, "{why}");
        assert_eq!(
            refused.json::<Value>().await.unwrap()["error"]["code"],
            "invalid_assigned_agent",
            "{why}"
        );
        sqlx::query(&reopen).execute(&su).await.unwrap();
    }
    assert_eq!(db_settings(&pub_id).await, baseline);
    let implicit_open = http
        .patch(format!("{coll}/{pub_id}"))
        .bearer_auth(&admin)
        .json(&json!({"assignedAgentId": hosted_agent, "signalType": "feedback", "signalSeverity": "urgent", "groupKeyPath": ["ticket", "id"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(implicit_open.status(), 400);
    assert_eq!(
        implicit_open.json::<Value>().await.unwrap()["error"]["code"],
        "webhook_automation_unavailable"
    );
    assert_eq!(db_settings(&pub_id).await, baseline);
    assert_eq!(audit_rows(&su, f.workspace, "webhook.updated").await, 0);
    assert_eq!(notice_count(f.channel).await, 0);

    let r: Value = http.patch(format!("{coll}/{pub_id}")).bearer_auth(&admin)
        .json(&json!({"assignedAgentId": hosted_agent, "signalType": "feedback", "signalSeverity": "urgent", "groupKeyPath": ["ticket", "id"], "automationStage": "notify_only"}))
        .send().await.unwrap().json().await.unwrap();
    assert_eq!(
        r["installation"]["assignedAgentId"],
        hosted_agent.to_string()
    );
    assert_eq!(r["installation"]["signalType"], "feedback");
    assert_eq!(r["installation"]["signalSeverity"], "urgent");
    assert_eq!(r["installation"]["groupKeyPath"], json!(["ticket", "id"]));
    assert_eq!(r["installation"]["automationStage"], "notify_only");
    assert_eq!(audit_rows(&su, f.workspace, "webhook.updated").await, 1);
    assert_eq!(notice_count(f.channel).await, 1);

    // Re-saving same values -> 0 new audits, 0 new notices (AC-9).
    let same = http.patch(format!("{coll}/{pub_id}")).bearer_auth(&admin)
        .json(&json!({"assignedAgentId": hosted_agent, "signalType": "feedback", "signalSeverity": "urgent", "groupKeyPath": ["ticket", "id"], "automationStage": "notify_only"}))
        .send().await.unwrap();
    assert_eq!(same.status(), 200);
    assert_eq!(audit_rows(&su, f.workspace, "webhook.updated").await, 1);
    assert_eq!(notice_count(f.channel).await, 1);

    // Raising stage to open_work -> 400 webhook_automation_unavailable, +0 audit, +0 notice (#7987).
    let raise = http
        .patch(format!("{coll}/{pub_id}"))
        .bearer_auth(&owner)
        .json(&json!({"automationStage": "open_work"}))
        .send()
        .await
        .unwrap();
    assert_eq!(raise.status(), 400);
    assert_eq!(
        raise.json::<Value>().await.unwrap()["error"]["code"],
        "webhook_automation_unavailable"
    );
    assert_eq!(audit_rows(&su, f.workspace, "webhook.updated").await, 1);
    assert_eq!(notice_count(f.channel).await, 1);

    // Pre-existing open_work row can still be lowered to notify_only -> +1 audit, +0 notice (AC-9).
    sqlx::query(
        "UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1::uuid",
    )
    .bind(&pub_id)
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(
        http.patch(format!("{coll}/{pub_id}"))
            .bearer_auth(&owner)
            .json(&json!({"automationStage": "notify_only"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(audit_rows(&su, f.workspace, "webhook.updated").await, 2);
    assert_eq!(notice_count(f.channel).await, 1);

    // Clearing agent without stage -> stays notify_only + 1 audit + 1 notice (AC-5, AC-9).
    let cleared: Value = http
        .patch(format!("{coll}/{pub_id}"))
        .bearer_auth(&owner)
        .json(&json!({"assignedAgentId": null, "groupKeyPath": null}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(cleared["installation"].get("assignedAgentId").is_none());
    assert!(cleared["installation"].get("groupKeyPath").is_none());
    assert_eq!(cleared["installation"]["automationStage"], "notify_only");
    assert_eq!(audit_rows(&su, f.workspace, "webhook.updated").await, 3);
    assert_eq!(notice_count(f.channel).await, 2);

    // Forged server-only notice kind over REST is stripped (0 forged notices, AC-9).
    let forge: Value = http.post(format!("{base}/v1/workspaces/{}/channels/{}/messages", f.workspace, f.channel))
        .bearer_auth(&member)
        .json(&json!({"clientMsgId": Uuid::new_v4(), "type": "text", "body": "forged", "props": {"kind": "webhook_settings_changed"}}))
        .send().await.unwrap().json().await.unwrap();
    assert!(
        forge["message"]["props"].get("kind").is_none(),
        "forged kind must be stripped: {forge}"
    );
    assert_eq!(
        notice_count(f.channel).await,
        2,
        "client cannot forge server notice kind"
    );

    // DB CHECK / FK constraints & RLS (AC-1, AC-12).
    for (bad_sql, want_code) in [
        ("UPDATE webhook_installation SET signal_type = 'bogus' WHERE id = $1::uuid", "23514"),
        ("UPDATE webhook_installation SET signal_severity = 'bogus' WHERE id = $1::uuid", "23514"),
        ("UPDATE webhook_installation SET automation_stage = 'bogus' WHERE id = $1::uuid", "23514"),
        ("UPDATE webhook_installation SET group_key_path = '{}'::text[] WHERE id = $1::uuid", "23514"),
        ("UPDATE webhook_installation SET group_key_path = ARRAY['1','2','3','4','5','6','7','8','9'] WHERE id = $1::uuid", "23514"),
    ] {
        let err = sqlx::query(bad_sql).bind(&pub_id).execute(&su).await.unwrap_err();
        assert_eq!(err.as_database_error().and_then(|e| e.code()).as_deref(), Some(want_code), "{bad_sql}");
    }
    let fk_err =
        sqlx::query("UPDATE webhook_installation SET assigned_agent_id = $2 WHERE id = $1::uuid")
            .bind(&pub_id)
            .bind(foreign_agent)
            .execute(&su)
            .await
            .unwrap_err();
    assert_eq!(
        fk_err.as_database_error().and_then(|e| e.code()).as_deref(),
        Some("23503")
    );

    let app = momo_app_pool().await;
    let foreign_rows: i64 = momo_db::with_tenant_tx(&app, stranger.workspace, move |conn| {
        let pid = pub_id.clone();
        Box::pin(async move {
            Ok(sqlx::query_scalar::<_, i64>(
                "SELECT count(*)::bigint FROM webhook_installation WHERE id = $1::uuid",
            )
            .bind(pid)
            .fetch_one(&mut *conn)
            .await?)
        })
    })
    .await
    .unwrap();
    assert_eq!(foreign_rows, 0);
}

/// #7762 (ADR-0235 D2 · D8 · S7 · ADR-0229 R79 · R80): per-address PR deny paths preserve
/// server-fixed `.github/**`, stay isolated between addresses, accept only human owner/admin
/// (private outside admin -> 404), resist signal-body & agent tampering, and enforce CHECK + FORCE RLS.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn webhook_pr_deny_paths_enforce_isolation_roles_signal_immutability_and_rls() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su, "wh-deny").await;
    let stranger = seed(&su, "wh-deny-other").await;

    let ch_admin_id = Uuid::new_v4();
    let ch_admin_email = format!("{ch_admin_id}@webhook.test");
    sqlx::query("INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1,$2,'human',$3,$3)")
        .bind(ch_admin_id).bind(f.workspace).bind(ch_admin_id.to_string()).execute(&su).await.unwrap();
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1,$2,'member')",
    )
    .bind(f.workspace)
    .bind(ch_admin_id)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) VALUES ($1,$2,$3,true,momo_password_hash($4))")
        .bind(ch_admin_id).bind(f.workspace).bind(&ch_admin_email).bind(TEST_PASSWORD).execute(&su).await.unwrap();
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id, role) VALUES ($1,$2,$3,'admin')")
        .bind(f.workspace).bind(f.channel).bind(ch_admin_id).execute(&su).await.unwrap();

    let agent_id = Uuid::new_v4();
    let agent_handle = format!("ag-{}", agent_id.simple());
    sqlx::query("INSERT INTO member (id, workspace_id, kind, status, display_name, handle) VALUES ($1,$2,'agent','active',$3,$3)")
        .bind(agent_id).bind(f.workspace).bind(&agent_handle).execute(&su).await.unwrap();
    let agent_bearer = format!(
        "momo_agent_v1.{}.{}{}",
        f.workspace,
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query("INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) VALUES ($1,'agent_bearer',$2,digest($3::text,'sha256'),ARRAY['messages:write']::text[],'ag')")
        .bind(f.workspace).bind(agent_id).bind(&agent_bearer).execute(&su).await.unwrap();

    let private = seed_channel(&su, &f, "private", None).await;
    seat(&su, &f, private, f.owner, false).await;

    let app = momo_app_pool().await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, f.workspace, &f.owner_email).await;
    let admin = login(&http, &base, f.workspace, &f.admin_email).await;
    let member = login(&http, &base, f.workspace, &f.member_email).await;
    let ch_admin = login(&http, &base, f.workspace, &ch_admin_email).await;
    let other_owner = login(&http, &base, stranger.workspace, &stranger.owner_email).await;

    let coll = format!("{base}/v1/workspaces/{}/webhooks", f.workspace);
    let create = |ch: Uuid, label: &str| {
        let (http, coll, owner) = (http.clone(), coll.clone(), owner.clone());
        let label = label.to_string();
        async move {
            let v: Value = http
                .post(&coll)
                .bearer_auth(&owner)
                .json(&json!({"channelId": ch, "mode": "raw_json", "label": label}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            (
                v["installation"]["id"].as_str().unwrap().to_string(),
                v["url"].as_str().unwrap().to_string(),
                v,
            )
        }
    };
    let (a_id, a_url, a_created) = create(f.channel, "deny-a").await;
    let (b_id, _b_url, b_created) = create(f.channel, "deny-b").await;
    let (p_id, _p_url, _) = create(private, "deny-priv").await;
    let (a_uuid, b_uuid, p_uuid) = (
        Uuid::parse_str(&a_id).unwrap(),
        Uuid::parse_str(&b_id).unwrap(),
        Uuid::parse_str(&p_id).unwrap(),
    );

    // AC-1: defaults carry only server-fixed paths.
    for inst in [&a_created["installation"], &b_created["installation"]] {
        assert_eq!(inst["prDenyPaths"], json!([]));
        assert_eq!(
            inst["effectivePrDenyPaths"],
            json!(momo_webhook::SERVER_FIXED_PR_DENY_PATHS)
        );
    }

    let read_paths = |ws: Uuid, id: Uuid| {
        let app = app.clone();
        async move {
            momo_db::with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    momo_webhook::load_installation_pr_deny_paths(conn, ws, id).await
                })
            })
            .await
            .unwrap()
        }
    };

    // AC-1 & AC-4: alternating updates on A and B stay isolated and preserve `.github/**`.
    let ra: Value = http
        .patch(format!("{coll}/{a_id}"))
        .bearer_auth(&owner)
        .json(&json!({"prDenyPaths": ["Infra/**"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ra["installation"]["prDenyPaths"], json!(["infra/**"]));
    assert!(ra["installation"]["effectivePrDenyPaths"]
        .as_array()
        .unwrap()
        .contains(&json!(".github/**")));
    let st_a = read_paths(f.workspace, a_uuid).await.unwrap();
    let st_b = read_paths(f.workspace, b_uuid).await.unwrap();
    assert_eq!(st_a.installation_id, a_uuid);
    assert_eq!(st_a.extra, vec!["infra/**"]);
    assert_eq!(st_b.installation_id, b_uuid);
    assert!(st_b.extra.is_empty());

    let rb: Value = http
        .patch(format!("{coll}/{b_id}"))
        .bearer_auth(&admin)
        .json(&json!({"prDenyPaths": ["**/*.PEM"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rb["installation"]["prDenyPaths"], json!(["**/*.pem"]));
    assert_eq!(
        read_paths(f.workspace, a_uuid).await.unwrap().extra,
        vec!["infra/**"]
    );
    assert_eq!(
        read_paths(f.workspace, b_uuid).await.unwrap().extra,
        vec!["**/*.pem"]
    );

    // Reject malformed paths; clear A -> `.github/**` remains while B keeps its rule.
    for bad in ["../escape", "/abs", "a\\b", "a\0b", "."] {
        assert_eq!(
            http.patch(format!("{coll}/{a_id}"))
                .bearer_auth(&owner)
                .json(&json!({"prDenyPaths": [bad]}))
                .send()
                .await
                .unwrap()
                .status(),
            400
        );
    }
    let cleared: Value = http
        .patch(format!("{coll}/{a_id}"))
        .bearer_auth(&owner)
        .json(&json!({"prDenyPaths": []}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cleared["installation"]["prDenyPaths"], json!([]));
    assert!(cleared["installation"]["effectivePrDenyPaths"]
        .as_array()
        .unwrap()
        .contains(&json!(".github/**")));
    assert_eq!(
        read_paths(f.workspace, b_uuid).await.unwrap().extra,
        vec!["**/*.pem"]
    );
    assert_eq!(
        http.patch(format!("{coll}/{a_id}"))
            .bearer_auth(&owner)
            .json(&json!({"prDenyPaths": ["infra/**"]}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let audits_before = audit_rows(&su, f.workspace, "webhook.updated").await;
    assert_eq!(
        http.patch(format!("{coll}/{a_id}"))
            .bearer_auth(&owner)
            .json(&json!({"prDenyPaths": ["infra/**"]}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        audit_rows(&su, f.workspace, "webhook.updated").await,
        audits_before
    );

    // AC-2 & AC-3: only human owner/admin may edit; private outside admin -> 404; 0 changes.
    for (who, url, tok, want) in [
        ("channel_admin", format!("{coll}/{a_id}"), &ch_admin, 403),
        ("member", format!("{coll}/{a_id}"), &member, 403),
        ("agent", format!("{coll}/{a_id}"), &agent_bearer, 403),
        (
            "foreign_ws_scope",
            format!("{coll}/{a_id}"),
            &other_owner,
            403,
        ),
        (
            "foreign_ws_id",
            format!(
                "{base}/v1/workspaces/{}/webhooks/{a_id}",
                stranger.workspace
            ),
            &other_owner,
            404,
        ),
        (
            "private_outside_admin",
            format!("{coll}/{p_id}"),
            &admin,
            404,
        ),
    ] {
        let st = http
            .patch(&url)
            .bearer_auth(tok)
            .json(&json!({"prDenyPaths": []}))
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(st, want, "{who}");
    }
    assert_eq!(
        audit_rows(&su, f.workspace, "webhook.updated").await,
        audits_before
    );
    assert_eq!(
        read_paths(f.workspace, a_uuid).await.unwrap().extra,
        vec!["infra/**"]
    );
    assert!(read_paths(f.workspace, p_uuid)
        .await
        .unwrap()
        .extra
        .is_empty());
    assert_eq!(
        http.patch(format!("{coll}/{p_id}"))
            .bearer_auth(&owner)
            .json(&json!({"prDenyPaths": ["ops/**"]}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    // AC-3: inbound signal body cannot overwrite admin-added paths.
    assert_eq!(
        http.post(format!("{base}{a_url}"))
            .json(&json!({"text": "alert", "prDenyPaths": [], "effectivePrDenyPaths": []}))
            .send()
            .await
            .unwrap()
            .status(),
        201
    );
    assert_eq!(
        read_paths(f.workspace, a_uuid).await.unwrap().extra,
        vec!["infra/**"]
    );

    // AC-4: list maps each installation id to its own deny paths.
    let list: Value = http
        .get(&coll)
        .bearer_auth(&owner)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let find_row = |id: &str| {
        list["installations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == id)
            .unwrap()
    };
    assert_eq!(find_row(&a_id)["prDenyPaths"], json!(["infra/**"]));
    assert_eq!(find_row(&b_id)["prDenyPaths"], json!(["**/*.pem"]));

    // AC-5: DB CHECK constraints and FORCE RLS cross-tenant 0 read / 0 update.
    let over: Vec<String> = (0..65).map(|i| format!("p{i}")).collect();
    for bad in [vec!["".to_string()], over] {
        let err = sqlx::query("UPDATE webhook_installation SET pr_deny_paths = $2 WHERE id = $1")
            .bind(a_uuid)
            .bind(bad)
            .execute(&su)
            .await
            .unwrap_err();
        assert_eq!(
            err.as_database_error().and_then(|e| e.code()).as_deref(),
            Some("23514")
        );
    }
    let null_err = sqlx::query(
        "UPDATE webhook_installation SET pr_deny_paths = ARRAY[NULL::text] WHERE id = $1",
    )
    .bind(a_uuid)
    .execute(&su)
    .await
    .unwrap_err();
    assert_eq!(
        null_err
            .as_database_error()
            .and_then(|e| e.code())
            .as_deref(),
        Some("23514")
    );

    let (foreign_read, foreign_updated) = momo_db::with_tenant_tx(&app, stranger.workspace, move |conn| {
        Box::pin(async move {
            let r1 = momo_webhook::load_installation_pr_deny_paths(conn, f.workspace, a_uuid).await?;
            let r2 = momo_webhook::load_installation_pr_deny_paths(conn, stranger.workspace, a_uuid).await?;
            let upd = sqlx::query("UPDATE webhook_installation SET pr_deny_paths = ARRAY['evil/**'] WHERE id = $1")
                .bind(a_uuid).execute(&mut *conn).await?.rows_affected();
            Ok((r1.is_some() || r2.is_some(), upd))
        })
    }).await.unwrap();
    assert!(!foreign_read);
    assert_eq!(foreign_updated, 0);
    assert_eq!(
        read_paths(f.workspace, a_uuid).await.unwrap().extra,
        vec!["infra/**"]
    );
}

/// #7987 (끊기 점검, #7675):
/// - Raising `automationStage` (`open_work` / `pull_request`, explicit or implicit via `assignedAgentId`)
///   and resuming automation (`automationPaused: false`) are refused with 400 `webhook_automation_unavailable`
///   and 0 DB/audit/notice changes, while non-admin (403), outside admin on private channel (404), and
///   revoked installations (409) keep their existing gates.
/// - Receive & notify settings (`ingressStatus`, `signalType`, `signalSeverity`, `groupKeyPath`,
///   `automationPaused: true`, `automationStage: notify_only`) continue to save.
/// - Pre-existing stored execution rows (`open_work` / `pull_request`, `automation_paused = false`)
///   still post to the channel with 0 runs/jobs/credits because ingress keeps `switches_on = false`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn webhook_automation_cut_refuses_stage_raise_and_resume_and_blocks_stored_runs() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su, "wh-cut7987").await;

    let agent_id = Uuid::new_v4();
    let handle = format!("ag-{}", agent_id.simple());
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1,$2,'agent','active',$3,$3)",
    )
    .bind(agent_id)
    .bind(f.workspace)
    .bind(&handle)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, config) \
         VALUES ($1,$2,'test-model','http://127.0.0.1:9/v1','{}'::jsonb)",
    )
    .bind(agent_id)
    .bind(f.workspace)
    .execute(&su)
    .await
    .unwrap();
    seat(&su, &f, f.channel, f.owner, false).await;
    seat(&su, &f, f.channel, agent_id, false).await;

    let private = seed_channel(&su, &f, "private", None).await;
    seat(&su, &f, private, f.owner, false).await;

    let app = momo_app_pool().await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let owner = login(&http, &base, f.workspace, &f.owner_email).await;
    let admin = login(&http, &base, f.workspace, &f.admin_email).await;
    let member = login(&http, &base, f.workspace, &f.member_email).await;
    let coll = format!("{base}/v1/workspaces/{}/webhooks", f.workspace);

    let pub_c: Value = http
        .post(&coll)
        .bearer_auth(&owner)
        .json(&json!({"channelId": f.channel, "mode": "raw_json", "label": "cut-pub"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let pub_id = pub_c["installation"]["id"].as_str().unwrap().to_string();
    let pub_url = pub_c["url"].as_str().unwrap().to_string();
    let pub_tok_hash = momo_webhook::token_hash(pub_url.strip_prefix("/hooks/").unwrap());

    let priv_c: Value = http
        .post(&coll)
        .bearer_auth(&owner)
        .json(&json!({"channelId": private, "mode": "raw_json", "label": "cut-priv"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let priv_id = priv_c["installation"]["id"].as_str().unwrap().to_string();

    let rev_c: Value = http
        .post(&coll)
        .bearer_auth(&owner)
        .json(&json!({"channelId": f.channel, "mode": "raw_json", "label": "cut-rev"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rev_id = rev_c["installation"]["id"].as_str().unwrap().to_string();
    assert_eq!(
        http.delete(format!("{coll}/{rev_id}"))
            .bearer_auth(&owner)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    let db_state = |id: &str| {
        let su = su.clone();
        let id = id.to_string();
        async move {
            let r = sqlx::query(
                "SELECT ingress_status, automation_paused, assigned_agent_id, automation_stage \
                   FROM webhook_installation WHERE id = $1::uuid",
            )
            .bind(&id)
            .fetch_one(&su)
            .await
            .unwrap();
            (
                r.get::<String, _>(0),
                r.get::<bool, _>(1),
                r.get::<Option<Uuid>, _>(2),
                r.get::<String, _>(3),
            )
        }
    };
    let baseline = db_state(&pub_id).await;

    // Role / existence / revoked gates still run before automation-cut refusal.
    for payload in [
        json!({"automationStage": "open_work"}),
        json!({"automationStage": "pull_request"}),
        json!({"automationPaused": false}),
    ] {
        assert_eq!(
            http.patch(format!("{coll}/{pub_id}"))
                .bearer_auth(&member)
                .json(&payload)
                .send()
                .await
                .unwrap()
                .status(),
            403,
            "non-admin must still get 403 for {payload}"
        );
        assert_eq!(
            http.patch(format!("{coll}/{priv_id}"))
                .bearer_auth(&admin)
                .json(&payload)
                .send()
                .await
                .unwrap()
                .status(),
            404,
            "outside admin on private channel must still get 404 for {payload}"
        );
        assert_eq!(
            http.patch(format!("{coll}/{rev_id}"))
                .bearer_auth(&owner)
                .json(&payload)
                .send()
                .await
                .unwrap()
                .status(),
            409,
            "revoked address must still get 409 for {payload}"
        );
    }

    // AC-1 negative controls: explicit stage raise, implicit agent->open_work, and resume -> 400.
    for bad in [
        json!({"automationStage": "open_work"}),
        json!({"automationStage": "open_work", "automationPaused": true}),
        json!({"automationStage": "pull_request"}),
        json!({"assignedAgentId": agent_id}),
        json!({"automationPaused": false}),
        json!({"automationStage": "notify_only", "automationPaused": false}),
    ] {
        let resp = http
            .patch(format!("{coll}/{pub_id}"))
            .bearer_auth(&owner)
            .json(&bad)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 400, "must refuse {bad}");
        let body: Value = resp.json().await.unwrap();
        assert_eq!(
            body["error"]["code"], "webhook_automation_unavailable",
            "unexpected code for {bad}: {body}"
        );
    }
    assert_eq!(db_state(&pub_id).await, baseline);
    assert_eq!(audit_rows(&su, f.workspace, "webhook.updated").await, 0);

    // AC-1 positive controls: receive + notify settings + automation pause still save.
    for ok_body in [
        json!({"ingressStatus": "paused"}),
        json!({"ingressStatus": "active"}),
        json!({"signalType": "feedback", "signalSeverity": "urgent", "groupKeyPath": ["ticket", "id"]}),
        json!({"automationPaused": true}),
        json!({"assignedAgentId": agent_id, "automationStage": "notify_only"}),
    ] {
        let resp = http
            .patch(format!("{coll}/{pub_id}"))
            .bearer_auth(&owner)
            .json(&ok_body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "must allow {ok_body}");
    }
    assert_eq!(
        db_state(&pub_id).await,
        ("active".into(), true, Some(agent_id), "notify_only".into())
    );

    // Resuming from paused -> refused (400), paused state unchanged.
    let resume = http
        .patch(format!("{coll}/{pub_id}"))
        .bearer_auth(&owner)
        .json(&json!({"automationPaused": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(resume.status(), 400);
    assert_eq!(
        resume.json::<Value>().await.unwrap()["error"]["code"],
        "webhook_automation_unavailable"
    );
    assert!(db_state(&pub_id).await.1);

    // AC-2: pre-existing stored execution stage (`open_work` and `pull_request`) + unpaused
    // still posts to channel (201) with 0 runs/jobs/credits, and receive/notify/lower edits work.
    for stored_stage in ["open_work", "pull_request"] {
        sqlx::query(
            "UPDATE webhook_installation \
                SET assigned_agent_id = $2, automation_stage = $3, automation_paused = false, \
                    ingress_status = 'active', group_key_path = ARRAY['ticket','id'] \
              WHERE id = $1::uuid",
        )
        .bind(&pub_id)
        .bind(agent_id)
        .bind(stored_stage)
        .execute(&su)
        .await
        .unwrap();

        let post = http
            .post(format!("{base}{pub_url}"))
            .json(&json!({"ticket": {"id": format!("cut-{stored_stage}")}, "text": "stored-stage"}))
            .send()
            .await
            .unwrap();
        assert_eq!(post.status(), 201, "stored {stored_stage} still posts");

        let app_c = app.clone();
        let h_c = pub_tok_hash.clone();
        let ws = f.workspace;
        let group_key = format!("cut-{stored_stage}");
        let (checks, dispatch) = momo_db::with_tenant_tx(&app_c, ws, move |conn| {
            Box::pin(async move {
                let target = momo_webhook::load_url_token_ingress(conn, ws, &h_c)
                    .await?
                    .expect("target");
                let gate = momo_server::routes::webhook_ingress::address_gate_state(&target);
                let checks =
                    momo_server::routes::webhook_ingress::remaining_checks_for_ingress_in_tx(
                        conn,
                        ws,
                        &target,
                        Some(&group_key),
                    )
                    .await?;
                let disp = momo_webhook::decide_signal_job_in_tx(
                    conn,
                    momo_webhook::SignalAddress {
                        workspace_id: ws,
                        address_id: target.installation_id,
                        channel_id: target.channel_id,
                    },
                    &gate,
                    checks,
                )
                .await?;
                Ok((checks, disp))
            })
        })
        .await
        .unwrap();
        assert!(
            checks.assignee_person_valid
                && checks.execution_site_confirmed
                && checks.group_idle
                && !checks.switches_on,
            "stored {stored_stage} checks: {checks:?}"
        );
        assert_eq!(
            dispatch,
            momo_webhook::SignalDispatch::Blocked(momo_webhook::SignalCheck::Switches),
            "stored {stored_stage} must stop at Switches"
        );
    }

    for q in [
        "SELECT count(*)::bigint FROM agent_run WHERE workspace_id = $1",
        "SELECT count(*)::bigint FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'",
        "SELECT count(*)::bigint FROM credit_entry WHERE workspace_id = $1",
    ] {
        let n: i64 = sqlx::query_scalar(q)
            .bind(f.workspace)
            .fetch_one(&su)
            .await
            .unwrap();
        assert_eq!(n, 0, "{q}");
    }

    // Pre-existing execution row still allows receive pause/unpause and lowering to notify_only.
    for ok_stored in [
        json!({"ingressStatus": "paused"}),
        json!({"ingressStatus": "active"}),
        json!({"automationStage": "notify_only"}),
    ] {
        assert_eq!(
            http.patch(format!("{coll}/{pub_id}"))
                .bearer_auth(&owner)
                .json(&ok_stored)
                .send()
                .await
                .unwrap()
                .status(),
            200,
            "stored row must allow {ok_stored}"
        );
    }
    assert_eq!(db_state(&pub_id).await.3, "notify_only");
}
