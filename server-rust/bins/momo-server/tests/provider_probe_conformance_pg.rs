//! #2960 — 「연결 확인」 dials the provider, through the real route.
//!
//! The link is stored through `PUT /v1/provider/link` exactly as the panel does,
//! pointing at a loopback mock in the OpenAI and Anthropic shapes (storable
//! because this is `local` with the loopback opt-in on — ADR-0004 증보 5 D4),
//! and `POST /v1/provider/link/test` is asserted on what it reports:
//!
//! * success with the provider-stated numbers (model count, rate-limit headers);
//! * a refused key as `provider_auth_failed`, with the mock echoing that key in
//!   its body and a header — the key appears in no response and no audit row;
//! * the per-link throttle (a second check inside the window reuses the report,
//!   the mock is hit once) and the per-operator window (429 + Retry-After).
//!
//! The SSRF, rebinding, redirect and OpenRouter/xAI shapes are the probe crate's
//! own suite (`crates/momo-provider-probe/src/tests.rs`).
//!
//! `#[ignore]`: needs a real Postgres, same harness as `settings_conformance_pg.rs`.

mod common;

use std::sync::Mutex;

use common::{serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::sqlx::Row;
use momo_db::PgPool;
use momo_server::config::SettingsConfig;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// harness (same contract as http_smoke_pg.rs / client_rewire_smoke_pg.rs)
// ---------------------------------------------------------------------------

/// Deliberately different from the app secret, for the same reason B4 split the
/// Centrifugo key: a provider-bearer leak must not become a token-signing leak.
const TEST_PROVIDER_MASTER_KEY: &str = "provider-probe-conformance-provider-master-key";

/// Boot the router with the settings surface CONFIGURED — the deployed shape.
/// `platform_admin_emails` carries the fixture operator, which is the
/// listed-instance-operator path MOMO-583 defines; the fixture never mints a
/// `platform:read` token, so this is the path under test.
async fn start_server(pool: PgPool, operator_email: &str) -> String {
    start_server_for(pool, &[operator_email]).await
}

/// [`start_server`] with several listed instance operators (#3040: two
/// operators of one instance, each in their own workspace).
async fn start_server_for(pool: PgPool, operator_emails: &[&str]) -> String {
    let env_provider = momo_settings::ProviderConfig {
        allow_local_loopback: true,
        ..Default::default()
    };
    start_server_on(pool, operator_emails, env_provider).await
}

/// [`start_server_for`] with what the server's environment holds (#8097: a real
/// key there is a team key too).
async fn start_server_on(
    pool: PgPool,
    operator_emails: &[&str],
    env_provider: momo_settings::ProviderConfig,
) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(SettingsConfig {
        env_provider,
        platform_admin_emails: operator_emails
            .iter()
            .map(|email| email.to_ascii_lowercase())
            .collect(),
        environment: "local".to_string(),
    })
    // The operator opt-in (flag on): physical loopback is admitted, so the
    // mock is reachable through the real guarded client.
    .with_provider_probe(Arc::new(momo_provider_probe::GuardedProviderProbe::new(
        momo_settings::EgressPolicy {
            allow_local: true,
            local_hosts: Vec::new(),
            operator_hosts: Vec::new(),
        },
        std::time::Duration::from_secs(5),
    )));
    serve_state(common::with_real_worker_sealer(state, Some(TEST_PROVIDER_MASTER_KEY)).await).await
}

// ---------------------------------------------------------------------------
// fixtures (superuser → bypass RLS)
// ---------------------------------------------------------------------------

struct Fixture {
    workspace: Uuid,
    email: String,
}

/// One workspace with one **verified-email owner**. Both halves matter: the
/// settings surfaces are owner/admin gated, and the instance-global ones
/// additionally require `human.email_verified = true` before the allow-list is
/// even consulted.
async fn seed(su: &PgPool, slug_hint: &str) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{slug_hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");

    let member = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(member)
    .bind(workspace)
    .bind(member.to_string())
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'owner')",
    )
    .bind(workspace)
    .bind(member)
    .execute(su)
    .await
    .expect("seed workspace_membership");

    let email = format!("{member}@probe.test");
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

    Fixture { workspace, email }
}

async fn login(http: &reqwest::Client, base: &str, fixture: &Fixture) -> String {
    common::login(http, base, fixture.workspace, &fixture.email).await
}

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

const GOOD: &str = "sk-probe-live-good-0001";
const BAD: &str = "sk-probe-live-bad-9999";

fn echo_refusal(key: &str) -> axum::response::Response {
    use axum::response::IntoResponse;
    (
        axum::http::StatusCode::UNAUTHORIZED,
        [("x-echo-key", key.to_string())],
        format!(r#"{{"error":{{"message":"Incorrect API key provided: {key}"}}}}"#),
    )
        .into_response()
}

/// OpenAI-shaped and Anthropic-shaped `/v1/models`, counting every hit.
async fn provider_mock() -> (u16, Arc<AtomicUsize>) {
    use axum::http::HeaderMap;
    use axum::response::IntoResponse;
    use axum::routing::get;
    let hits = Arc::new(AtomicUsize::new(0));
    let (h1, h2) = (hits.clone(), hits.clone());
    let app = axum::Router::new()
        .route(
            "/openai/v1/models",
            get(move |headers: HeaderMap| {
                let hits = h1.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    let key = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.strip_prefix("Bearer "))
                        .unwrap_or("")
                        .to_string();
                    if key != GOOD {
                        return echo_refusal(&key);
                    }
                    (
                        [
                            ("x-ratelimit-limit-requests", "5000"),
                            ("x-ratelimit-remaining-requests", "4999"),
                        ],
                        axum::Json(json!({"object": "list", "data": [{"id": "a"}, {"id": "b"}, {"id": "c"}]})),
                    )
                        .into_response()
                }
            }),
        )
        .route(
            "/anthropic/v1/models",
            get(move |headers: HeaderMap| {
                let hits = h2.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    let key = headers
                        .get("x-api-key")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    if key != GOOD || headers.contains_key("authorization") {
                        return echo_refusal(&key);
                    }
                    (
                        [("anthropic-ratelimit-requests-limit", "50")],
                        axum::Json(json!({"data": [{"id": "claude-a"}, {"id": "claude-b"}], "has_more": false})),
                    )
                        .into_response()
                }
            }),
        )
        // #3009: a list that tries to leak the presented key through its ids.
        .route(
            "/echo-ids/v1/models",
            get(move |headers: HeaderMap| async move {
                let key = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.strip_prefix("Bearer "))
                    .unwrap_or("")
                    .to_string();
                let (head, tail) = key.split_at(key.len() / 2);
                axum::Json(json!({"data": [
                    {"id": key.clone()}, {"id": head}, {"id": tail},
                    {"id": format!("m-{key}")}, {"id": "gpt-real"}, {"id": "bad id"},
                ]}))
                .into_response()
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (port, hits)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_connection_check_dials_the_provider() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let fixture = seed(&su, "probe").await;
    let base = start_server(app_pool, &fixture.email).await;
    let http = reqwest::Client::new();
    sqlx::query("DELETE FROM provider_link")
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("DELETE FROM provider_link_chain")
        .execute(&su)
        .await
        .unwrap();
    let token = login(&http, &base, &fixture).await;
    let (port, hits) = provider_mock().await;

    let put = |body: Value| {
        let request = http
            .put(format!("{base}/v1/provider/link"))
            .bearer_auth(&token)
            .json(&body);
        async move {
            let response = request.send().await.unwrap();
            assert_eq!(response.status(), 200, "{:?}", response.text().await);
        }
    };
    let check = || {
        let request = http
            .post(format!("{base}/v1/provider/link/test"))
            .bearer_auth(&token);
        async move { request.send().await.unwrap() }
    };
    let check_json = || async {
        let response = check().await;
        assert_eq!(response.status(), 200);
        let text = response.text().await.unwrap();
        assert!(
            !text.contains(GOOD) && !text.contains(BAD),
            "a key reached the response: {text}"
        );
        serde_json::from_str::<Value>(&text).unwrap()
    };

    // -- 1. OpenAI shape, good key: dialled, numbers are the provider's -------
    put(json!({"baseUrl": format!("http://127.0.0.1:{port}/openai/v1"), "bearer": GOOD})).await;
    let probe = check_json().await;
    assert_eq!(probe["ok"], json!(true), "{probe}");
    assert_eq!(probe.get("reason"), None, "{probe}");
    assert_eq!(probe["cascadeOk"], json!(true));
    let entry = &probe["entries"][0];
    assert_eq!(entry["disposition"], "ok");
    assert_eq!(entry["probe"]["outcome"], "ok");
    assert_eq!(entry["probe"]["method"], "models");
    assert_eq!(entry["probe"]["httpStatus"], json!(200));
    assert_eq!(entry["probe"]["modelCount"], json!(3));
    // #3009: the ids the list named, sanitized, and no truncation flag.
    assert_eq!(entry["probe"]["modelIds"], json!(["a", "b", "c"]));
    assert_eq!(entry["probe"].get("modelIdsTruncated"), None);
    assert_eq!(entry["probe"]["rateLimit"]["source"], "x-ratelimit");
    assert_eq!(entry["probe"]["rateLimit"]["requestsLimit"], json!(5000));
    assert_eq!(
        entry["probe"]["rateLimit"]["requestsRemaining"],
        json!(4999)
    );
    assert_eq!(entry["probe"]["cached"], json!(false));
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    // -- 2. per-link throttle: the same link inside the window is not re-dialled
    let again = check_json().await;
    assert_eq!(again["ok"], json!(true));
    assert_eq!(
        again["entries"][0]["probe"]["cached"],
        json!(true),
        "{again}"
    );
    assert_eq!(
        hits.load(Ordering::SeqCst),
        1,
        "the provider was dialled twice"
    );

    // -- 3. a refused key, echoed back by the provider, goes nowhere ---------
    put(json!({"baseUrl": format!("http://127.0.0.1:{port}/openai/v1"), "bearer": BAD})).await;
    let refused = check_json().await;
    assert_eq!(refused["ok"], json!(false));
    assert_eq!(refused["entries"][0]["probe"].get("modelIds"), None);
    assert_eq!(refused["reason"], "provider_auth_failed", "{refused}");
    assert_eq!(refused["entries"][0]["probe"]["outcome"], "rejected");
    assert_eq!(refused["entries"][0]["probe"]["httpStatus"], json!(401));
    assert_eq!(refused["entries"][0]["disposition"], "propagate");
    assert_eq!(hits.load(Ordering::SeqCst), 2, "a new key is a new link");

    // -- 4. Anthropic key: the envelope kind picks x-api-key -----------------
    put(json!({
        "baseUrl": format!("http://127.0.0.1:{port}/anthropic/v1"),
        "bearer": GOOD,
        "format": "anthropic",
    }))
    .await;
    let anthropic = check_json().await;
    assert_eq!(anthropic["ok"], json!(true), "{anthropic}");
    assert_eq!(anthropic["entries"][0]["probe"]["modelCount"], json!(2));
    assert_eq!(
        anthropic["entries"][0]["probe"]["modelIds"],
        json!(["claude-a", "claude-b"])
    );
    assert_eq!(
        anthropic["entries"][0]["probe"]["rateLimit"]["source"],
        "anthropic-ratelimit"
    );
    assert_eq!(hits.load(Ordering::SeqCst), 3);

    // No audit row carries either key.
    let leaked: i64 = sqlx::query(
        "SELECT count(*)::bigint FROM audit_log WHERE detail::text LIKE $1 OR detail::text LIKE $2",
    )
    .bind(format!("%{GOOD}%"))
    .bind(format!("%{BAD}%"))
    .fetch_one(&su)
    .await
    .unwrap()
    .get::<i64, _>(0);
    assert_eq!(leaked, 0, "a key reached audit_log");

    // -- 5. per-operator window: 4 checks so far, the limit is 6 per minute --
    assert_eq!(check().await.status(), 200);
    assert_eq!(check().await.status(), 200);
    let limited = check().await;
    assert_eq!(limited.status(), 429, "the seventh check in a minute");
    let retry_after: u64 = limited
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .expect("Retry-After");
    assert!((1..=60).contains(&retry_after), "{retry_after}");
    assert_eq!(
        hits.load(Ordering::SeqCst),
        3,
        "a refused check dials nothing"
    );
}

// ---------------------------------------------------------------------------
// #3009 — model ids in the check, and the 「기본 AI」 operator rows
// ---------------------------------------------------------------------------

async fn reset_provider_tables(su: &PgPool) {
    for table in [
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .unwrap();
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_connection_check_names_model_ids_but_never_the_key() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su, "probe-ids").await;
    let base = start_server(momo_app_pool().await, &fixture.email).await;
    let http = reqwest::Client::new();
    reset_provider_tables(&su).await;
    let token = login(&http, &base, &fixture).await;
    let (port, _) = provider_mock().await;

    let saved = http
        .put(format!("{base}/v1/provider/link"))
        .bearer_auth(&token)
        .json(&json!({"baseUrl": format!("http://127.0.0.1:{port}/echo-ids/v1"), "bearer": GOOD}))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), 200);
    let response = http
        .post(format!("{base}/v1/provider/link/test"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let text = response.text().await.unwrap();
    let (head, tail) = GOOD.split_at(GOOD.len() / 2);
    for piece in [GOOD, head, tail] {
        assert!(
            !text.contains(piece),
            "a piece of the key reached the response: {text}"
        );
    }
    let probe: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(probe["ok"], json!(true), "{probe}");
    assert_eq!(
        probe["entries"][0]["probe"]["modelIds"],
        json!(["gpt-real"]),
        "only the real, well-formed id survives"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_default_ai_rows_are_operator_only_and_never_a_personal_credential() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let operator = seed(&su, "default-ai-op").await;
    // An owner of their own workspace, verified, but not a listed operator.
    let stranger = seed(&su, "default-ai-owner").await;
    let base = start_server(app_pool.clone(), &operator.email).await;
    let http = reqwest::Client::new();
    reset_provider_tables(&su).await;
    let op = login(&http, &base, &operator).await;
    let other = login(&http, &base, &stranger).await;
    let url = format!("{base}/v1/provider/default-ai");

    let put = |token: &str, body: Value| {
        let request = http.put(&url).bearer_auth(token).json(&body);
        async move {
            let response = request.send().await.unwrap();
            let status = response.status().as_u16();
            let text = response.text().await.unwrap();
            (
                status,
                serde_json::from_str::<Value>(&text).unwrap_or(json!(text)),
            )
        }
    };
    let get = |token: &str| {
        let request = http.get(&url).bearer_auth(token);
        async move {
            let response = request.send().await.unwrap();
            let status = response.status().as_u16();
            (
                status,
                response.json::<Value>().await.unwrap_or(Value::Null),
            )
        }
    };

    // -- 1. not an operator: both verbs are 403, and nothing is written -------
    assert_eq!(get(&other).await.0, 403);
    let body = json!({"teamAgent": {"source": "team_link", "linkPosition": 0}});
    assert_eq!(put(&other, body).await.0, 403);

    // -- 2. operator, no team key: nothing answers for either role, guardrail off
    let (status, empty) = get(&op).await;
    assert_eq!(status, 200, "{empty}");
    assert_eq!(empty["schema"], "momo.provider.default_ai.v0");
    assert_eq!(empty["teamAgent"], Value::Null);
    assert_eq!(empty["summary"], Value::Null);
    assert_eq!(
        empty["guardrail"],
        json!({"mode": "off", "available": false})
    );

    // A link and one chain hop to point at.
    let link = http
        .put(format!("{base}/v1/provider/link"))
        .bearer_auth(&op)
        .json(&json!({"baseUrl": "http://127.0.0.1:9/openai/v1", "bearer": GOOD}))
        .send()
        .await
        .unwrap();
    assert_eq!(link.status(), 200);
    let chain = |host: &'static str| {
        let request = http
            .put(format!("{base}/v1/provider/link/chain"))
            .bearer_auth(&op)
            .json(&json!({"entries": [{"position": 1, "baseUrl": host, "bearer": GOOD}]}));
        async move { assert_eq!(request.send().await.unwrap().status(), 200) }
    };
    chain("http://127.0.0.1:10/first/v1").await;

    // Nothing is picked, and the team key answers for both (#8097).
    let head = json!({
        "source": "team_link", "linkPosition": 0,
        "endpointLabel": "http://127.0.0.1:9/openai/v1", "linkResolved": true, "modelId": null,
        "isDefault": true, "updatedBy": null, "updatedAtMs": null,
    });
    let (_, unpicked) = get(&op).await;
    assert_eq!(unpicked["teamAgent"], head);
    assert_eq!(unpicked["summary"], head);

    // -- 3. a personal credential is refused, by the route and by the table ---
    for source in ["profile", "subscription", "personal"] {
        let (status, error) = put(
            &op,
            json!({"teamAgent": {"source": source, "linkPosition": 0}}),
        )
        .await;
        assert_eq!(status, 400, "{source}: {error}");
    }
    let (status, _) = put(
        &op,
        json!({"teamAgent": {"source": "team_link", "linkPosition": 0,
                             "profileDir": "/Users/me/.oort/profiles/work"}}),
    )
    .await;
    assert!(
        (400..500).contains(&status),
        "an extra field rode along: {status}"
    );
    let refused = sqlx::query(
        "INSERT INTO provider_default_ai (role, credential_source, link_position, link_endpoint_label) \
         VALUES ('team_agent', 'profile', 0, 'x')",
    )
    .execute(&su)
    .await
    .expect_err("the table refuses a personal source");
    assert!(
        refused
            .to_string()
            .contains("provider_default_ai_source_ck"),
        "{refused}"
    );
    let refused = sqlx::query(
        "INSERT INTO provider_default_ai (role, link_position, link_endpoint_label, model_id) \
         VALUES ('summary', 0, 'x', 'bad id')",
    )
    .execute(&su)
    .await
    .expect_err("the table refuses a malformed model id");
    assert!(
        refused.to_string().contains("provider_default_ai_model_ck"),
        "{refused}"
    );

    // Unconfigured position, bad model id, guardrail on: all 400.
    for body in [
        json!({"summary": {"source": "team_link", "linkPosition": 7}}),
        json!({"summary": {"source": "team_link", "linkPosition": 0, "modelId": "gpt 5"}}),
        json!({"guardrail": {"mode": "observe"}}),
    ] {
        assert_eq!(put(&op, body.clone()).await.0, 400, "{body}");
    }
    assert_eq!(get(&op).await.1, unpicked, "a refused body wrote nothing");

    // -- 4. set both rows, then patch one: the other is kept -------------------
    let (status, saved) = put(
        &op,
        json!({
            "teamAgent": {"source": "team_link", "linkPosition": 0, "modelId": "gpt-5.4-codex"},
            "summary": {"source": "team_link", "linkPosition": 1},
            "guardrail": {"mode": "off"},
        }),
    )
    .await;
    assert_eq!(status, 200, "{saved}");
    assert_eq!(saved["teamAgent"]["source"], "team_link");
    assert_eq!(saved["teamAgent"]["linkPosition"], json!(0));
    assert_eq!(
        saved["teamAgent"]["endpointLabel"],
        "http://127.0.0.1:9/openai/v1"
    );
    assert_eq!(saved["teamAgent"]["linkResolved"], json!(true));
    assert_eq!(saved["teamAgent"]["modelId"], "gpt-5.4-codex");
    assert_eq!(saved["summary"]["linkPosition"], json!(1));
    assert_eq!(saved["summary"]["modelId"], Value::Null);
    for role in ["teamAgent", "summary"] {
        assert!(saved[role].get("isDefault").is_none(), "picked: {saved}");
        assert!(saved[role]["updatedAtMs"].is_i64(), "picked: {saved}");
    }
    assert!(!saved.to_string().contains(GOOD), "{saved}");

    let (_, patched) = put(&op, json!({"teamAgent": null})).await;
    assert_eq!(patched["teamAgent"], head, "cleared: the team key again");
    assert_eq!(
        patched["summary"]["linkPosition"],
        json!(1),
        "the summary row was kept"
    );

    // -- 5. the chain moves under a saved row: reported, not followed ----------
    chain("http://127.0.0.1:11/second/v1").await;
    let (_, drifted) = get(&op).await;
    assert_eq!(
        drifted["summary"]["linkResolved"],
        json!(false),
        "{drifted}"
    );
    assert_eq!(
        drifted["summary"]["endpointLabel"],
        "http://127.0.0.1:10/first/v1"
    );

    // -- 6. audit: one row per change, carrying no key -------------------------
    let audits: Vec<Value> = sqlx::query(
        "SELECT detail FROM audit_log WHERE action = 'provider_default_ai.updated' \
            AND workspace_id = $1 ORDER BY created_at",
    )
    .bind(operator.workspace)
    .fetch_all(&su)
    .await
    .unwrap()
    .into_iter()
    .map(|row| row.get::<Value, _>(0))
    .collect();
    assert_eq!(audits.len(), 3, "{audits:?}");
    assert!(
        audits.iter().all(|a| !a.to_string().contains(GOOD)),
        "{audits:?}"
    );
    assert_eq!(audits[2]["cleared"], json!(true), "{audits:?}");

    // -- 7. RLS: an ordinary momo_app transaction sees no row ------------------
    let rows_as_superuser: i64 = sqlx::query("SELECT count(*)::bigint FROM provider_default_ai")
        .fetch_one(&su)
        .await
        .unwrap()
        .get(0);
    assert_eq!(rows_as_superuser, 1);
    let mut tx = app_pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(operator.workspace.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let seen: i64 = sqlx::query("SELECT count(*)::bigint FROM provider_default_ai")
        .fetch_one(&mut *tx)
        .await
        .unwrap()
        .get(0);
    assert_eq!(seen, 0, "a tenant transaction reached the operator rows");
    let wrote = sqlx::query(
        "INSERT INTO provider_default_ai (role, link_position, link_endpoint_label) \
         VALUES ('team_agent', 0, 'x')",
    )
    .execute(&mut *tx)
    .await;
    assert!(wrote.is_err(), "a tenant transaction wrote an operator row");
}

// ---------------------------------------------------------------------------
// #8097 — nobody has to pick an AI for the summaries
// ---------------------------------------------------------------------------

/// The worker, the operator's read and the team's notice answer one question — which AI writes this team's
/// summaries — and case by case they give one answer. Of a model nobody picked the notice says nothing, as before:
/// what a team is told of that is settled apart.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_worker_the_operators_read_and_the_teams_notice_name_the_same_summary_ai() {
    use momo_agent_worker::provider::MockChatProvider;
    use momo_agent_worker::summary::SummaryModel;
    use momo_agent_worker::{AgentWorker, WorkerConfig};
    use momo_settings::{redacted_endpoint_label, url_host, DefaultAiRole, ProviderConfig};

    const HEAD: &str = "https://api.openai.com/v1";
    const HOP: &str = "https://hop-gw.example:8443/v1";
    const MOVED: &str = "https://old-gw.example/v1";
    const ENV: &str = "https://env-gw.example/v1";
    /// The model of the company at `HEAD` for whoever has picked none.
    const NOBODY_PICKED: &str = "gpt-6.2-sol";
    /// (position, the address it was picked on, model)
    type Row = (i32, &'static str, Option<&'static str>);
    struct Case {
        name: &'static str,
        /// The server's environment holds a real key.
        env_key: bool,
        /// A team link is stored with this key.
        link_key: Option<&'static str>,
        team: Option<Row>,
        summary: Option<Row>,
        /// The address and the picked model, or why nothing is sent.
        goes: Result<(&'static str, Option<&'static str>), &'static str>,
    }
    let nothing = || Case {
        name: "no team key",
        env_key: false,
        link_key: None,
        team: None,
        summary: None,
        goes: Err("no_team_key"),
    };
    let picked_nothing = || Case {
        name: "a team key, nothing picked",
        link_key: Some(GOOD),
        goes: Ok((HEAD, None)),
        ..nothing()
    };
    let cases = [
        nothing(),
        Case {
            name: "only the server's own environment has a key",
            env_key: true,
            goes: Ok((ENV, None)),
            ..nothing()
        },
        Case {
            name: "the stored key is a placeholder: closed, and the environment does not stand in",
            env_key: true,
            link_key: Some("dev-insecure-hermes-bearer"),
            ..nothing()
        },
        picked_nothing(),
        Case {
            name: "only the team agent's row",
            team: Some((1, HOP, Some("team-model"))),
            goes: Ok((HOP, Some("team-model"))),
            ..picked_nothing()
        },
        Case {
            name: "the team agent's row names no model",
            team: Some((0, HEAD, None)),
            ..picked_nothing()
        },
        Case {
            name: "only the summary's row",
            summary: Some((1, HOP, Some("summary-model"))),
            goes: Ok((HOP, Some("summary-model"))),
            ..picked_nothing()
        },
        Case {
            name: "both rows",
            team: Some((0, HEAD, Some("team-model"))),
            summary: Some((1, HOP, Some("summary-model"))),
            goes: Ok((HOP, Some("summary-model"))),
            ..picked_nothing()
        },
        Case {
            name: "the summary's row moved",
            team: Some((0, HEAD, Some("team-model"))),
            summary: Some((1, MOVED, Some("summary-model"))),
            goes: Err("summary_row_unresolved"),
            ..picked_nothing()
        },
        Case {
            name: "the team agent's row moved",
            team: Some((1, MOVED, Some("team-model"))),
            goes: Err("team_agent_row_unresolved"),
            ..picked_nothing()
        },
    ];

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let operator = seed(&su, "summary-ai").await;
    let ws = operator.workspace;
    let who: Uuid = sqlx::query_scalar("SELECT member_id FROM human WHERE email = $1")
        .bind(&operator.email)
        .fetch_one(&su)
        .await
        .unwrap();
    let env = |key: bool| ProviderConfig {
        mode: momo_settings::ProviderMode::ExternalHermes,
        base_url: ENV.to_string(),
        bearer: if key { "sk-env-8097-0123456789" } else { "" }.to_string(),
        allow_local_loopback: false,
    };
    let emails = [operator.email.as_str()];
    let keyless = start_server_on(app_pool.clone(), &emails, env(false)).await;
    let keyed = start_server_on(app_pool.clone(), &emails, env(true)).await;
    let http = reqwest::Client::new();
    let token = login(&http, &keyless, &operator).await;
    let read = |url: String| {
        let request = http.get(url).bearer_auth(&token);
        async move {
            let response = request.send().await.unwrap();
            assert_eq!(response.status(), 200);
            response.json::<Value>().await.unwrap()["summary"].clone()
        }
    };

    for case in &cases {
        let name = case.name;
        reset_provider_tables(&su).await;
        let mut conn = su.acquire().await.unwrap();
        let seal = |key: &str| momo_settings::seal_bearer(key, TEST_PROVIDER_MASTER_KEY).unwrap();
        if let Some(key) = case.link_key {
            momo_settings::upsert_link(&mut conn, HEAD, &seal(key), "external-hermes", who)
                .await
                .unwrap();
            // What the sealing worker writes down next to the key it seals (#7235).
            sqlx::query("UPDATE provider_link SET bearer_kind = 'bearer', bearer_unsafe = $1")
                .bind(momo_settings::is_unsafe_secret(key))
                .execute(&su)
                .await
                .unwrap();
            let hop = (
                1,
                HOP.to_string(),
                seal(GOOD),
                "external-hermes".to_string(),
                true,
            );
            momo_settings::replace_chain(&mut conn, &[hop], who)
                .await
                .unwrap();
        }
        for (role, row) in [
            (DefaultAiRole::TeamAgent, case.team),
            (DefaultAiRole::Summary, case.summary),
        ] {
            if let Some((position, url, model)) = row {
                let label = redacted_endpoint_label(url);
                momo_settings::upsert_default_ai(&mut conn, role, position, &label, model, who)
                    .await
                    .unwrap();
            }
        }
        drop(conn);

        let mut config = WorkerConfig::for_target("postgres://unused");
        config.provider = env(case.env_key);
        config.provider_link_master_key = Some(TEST_PROVIDER_MASTER_KEY.to_string());
        let servers_model = config.default_model.clone();
        let worker = AgentWorker::new(
            momo_test_support::momo_worker_pool().await,
            Arc::new(MockChatProvider::echo()),
            config,
        );
        let sent = match worker.resolve_summary_model_for_workspace(ws).await {
            SummaryModel::Ready { transport, model } => Ok((transport.endpoint.base_url, model)),
            SummaryModel::NotConfigured { reason, .. } => Err(reason),
            SummaryModel::Transient(error) => panic!("{name}: {error}"),
        };
        let expected = case.goes.map(|(url, model)| {
            // A gateway hears the server's own word; a company, a name it knows.
            let unpicked = if url == HEAD {
                NOBODY_PICKED
            } else {
                &servers_model
            };
            (url.to_string(), model.unwrap_or(unpicked).to_string())
        });
        assert_eq!(sent, expected, "{name}: the worker");

        let base = if case.env_key { &keyed } else { &keyless };
        let answer = read(format!("{base}/v1/provider/default-ai")).await;
        let notice = read(format!("{base}/v1/workspaces/{ws}/memory/notice")).await;
        let Some((url, model)) = case.goes.ok().or(case
            .summary
            .or(case.team)
            .map(|(_, url, model)| (url, model)))
        else {
            assert_eq!(answer, Value::Null, "{name}: the operator's read");
            assert_eq!(
                notice,
                json!({"configured": false}),
                "{name}: the team's notice"
            );
            continue;
        };
        // A row that moved is still named, by the address somebody picked: resolved or not is what differs.
        assert_eq!(
            answer["endpointLabel"],
            json!(redacted_endpoint_label(url)),
            "{name}: {answer}"
        );
        let named = model.or((url == HEAD).then_some(NOBODY_PICKED));
        assert_eq!(answer["modelId"], json!(named), "{name}: {answer}");
        assert_eq!(
            answer["linkResolved"],
            json!(case.goes.is_ok()),
            "{name}: {answer}"
        );
        assert_eq!(
            answer.get("isDefault"),
            case.summary.is_none().then_some(&json!(true)),
            "{name}: {answer}"
        );
        assert_eq!(notice["configured"], json!(true), "{name}: {notice}");
        assert_eq!(
            notice["provider"]["host"],
            json!(url_host(url)),
            "{name}: {notice}"
        );
        assert_eq!(
            notice.get("modelId").and_then(Value::as_str),
            model,
            "{name}: {notice}"
        );
    }

    // A workspace that brought its own key: the notice names that one, though the installation still has a row
    // that answers for everybody else, and nothing once that key may not be used for automated work.
    sqlx::query(
        "INSERT INTO workspace_provider_link (workspace_id, slot_kind, position, provider, \
           provider_format, base_url, billing_org, envelope_body_generation, \
           envelope_wrap_generation, envelope_master_key_ref, sealed_envelope, bearer_kind) \
         VALUES ($1, 'primary', 0, 'openrouter', 'openai', 'https://openrouter.ai/api/v1', \
           'org-8097', 1, 1, 'test', '\\x02'::bytea, 'bearer')",
    )
    .bind(ws)
    .execute(&su)
    .await
    .unwrap();
    let notice_url = format!("{keyless}/v1/workspaces/{ws}/memory/notice");
    assert_eq!(
        read(notice_url.clone()).await,
        json!({
            "configured": true,
            "provider": {"name": "OpenRouter", "host": "openrouter.ai"},
        })
    );
    sqlx::query("UPDATE workspace_provider_link SET use_automated_work = false")
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(read(notice_url).await, json!({"configured": false}));
    reset_provider_tables(&su).await;
}

// ---------------------------------------------------------------------------
// #3040 — a kept chain key never follows its hop to a new origin
// ---------------------------------------------------------------------------

const KEY_A: &str = "sk-3040-operator-a-key-0001";
const KEY_A2: &str = "sk-3040-operator-a-key-0002";
const KEY_B: &str = "sk-3040-operator-b-own-key-9";

/// A provider mock that answers every GET `…/models` with a valid list and
/// records `(path, presented bearer)` for each hit. Two of them on two ports
/// are two origins.
async fn recording_mock() -> (u16, Arc<Mutex<Vec<(String, String)>>>) {
    use axum::http::{HeaderMap, Uri};
    let seen: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let app = axum::Router::new().fallback(move |uri: Uri, headers: HeaderMap| {
        let log = log.clone();
        async move {
            let key = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("Bearer "))
                .unwrap_or("")
                .to_string();
            log.lock().unwrap().push((uri.path().to_string(), key));
            axum::Json(json!({"object": "list", "data": [{"id": "m-1"}]}))
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (port, seen)
}

fn keys_seen(seen: &Arc<Mutex<Vec<(String, String)>>>) -> Vec<String> {
    seen.lock()
        .unwrap()
        .iter()
        .map(|(_, key)| key.clone())
        .collect()
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_kept_chain_key_is_never_sent_to_a_new_origin() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let operator_a = seed(&su, "3040-op-a").await;
    let operator_b = seed(&su, "3040-op-b").await;
    let base = start_server_for(
        momo_app_pool().await,
        &[operator_a.email.as_str(), operator_b.email.as_str()],
    )
    .await;
    let http = reqwest::Client::new();
    reset_provider_tables(&su).await;
    let a = login(&http, &base, &operator_a).await;
    let b = login(&http, &base, &operator_b).await;
    let (port_a, seen_a) = recording_mock().await;
    let (port_b, seen_b) = recording_mock().await;
    let host_a = |path: &str| format!("http://127.0.0.1:{port_a}{path}");
    let host_b = |path: &str| format!("http://127.0.0.1:{port_b}{path}");

    let put_chain = |token: &str, entries: Value| {
        let request = http
            .put(format!("{base}/v1/provider/link/chain"))
            .bearer_auth(token)
            .json(&json!({ "entries": entries }));
        async move {
            let response = request.send().await.unwrap();
            let status = response.status().as_u16();
            let text = response.text().await.unwrap();
            (status, text)
        }
    };
    let check = |token: &str| {
        let request = http
            .post(format!("{base}/v1/provider/link/test"))
            .bearer_auth(token);
        async move {
            let response = request.send().await.unwrap();
            assert_eq!(response.status(), 200);
            response.json::<Value>().await.unwrap()
        }
    };
    let chain = |token: &str| {
        let request = http
            .get(format!("{base}/v1/provider/link/chain"))
            .bearer_auth(token);
        async move { request.send().await.unwrap().json::<Value>().await.unwrap() }
    };

    // -- 0. the head cannot move without a key either (no kept-key path) -----
    let head = http
        .put(format!("{base}/v1/provider/link"))
        .bearer_auth(&b)
        .json(&json!({"baseUrl": host_b("/v1")}))
        .send()
        .await
        .unwrap();
    assert_eq!(head.status(), 400, "the head always takes a fresh key");

    // -- 1. operator A stores two hops, each with its own key ----------------
    let (status, text) = put_chain(
        &a,
        json!([
            {"position": 1, "baseUrl": host_a("/v1"), "bearer": KEY_A},
            {"position": 2, "baseUrl": host_b("/v1"), "bearer": KEY_A2},
        ]),
    )
    .await;
    assert_eq!(status, 200, "{text}");
    check(&a).await;
    assert_eq!(keys_seen(&seen_a), vec![KEY_A.to_string()]);
    assert_eq!(keys_seen(&seen_b), vec![KEY_A2.to_string()]);
    seen_a.lock().unwrap().clear();
    seen_b.lock().unwrap().clear();

    // -- 2. operator B points A's hop at B's host, no key, and checks --------
    let (hijack_status, hijack_text) = put_chain(
        &b,
        json!([
            {"position": 1, "baseUrl": host_b("/steal/v1")},
            {"position": 2, "baseUrl": host_b("/v1")},
        ]),
    )
    .await;
    check(&b).await;
    assert!(
        !keys_seen(&seen_b).contains(&KEY_A.to_string()),
        "operator A's key reached operator B's host: {:?}",
        seen_b.lock().unwrap()
    );
    assert_eq!(hijack_status, 409, "{hijack_text}");
    let error: Value = serde_json::from_str(&hijack_text).unwrap();
    assert_eq!(error["error"]["code"], "key_required_for_new_origin");
    assert!(!hijack_text.contains(KEY_A) && !hijack_text.contains(KEY_A2));
    let kept = chain(&a).await;
    assert_eq!(
        kept["entries"][1]["endpointLabel"],
        json!(host_a("/v1")),
        "a refused PUT wrote nothing: {kept}"
    );

    // -- 3. the reorder variant: swap the two hops' URLs, no keys ------------
    seen_a.lock().unwrap().clear();
    seen_b.lock().unwrap().clear();
    let (status, text) = put_chain(
        &b,
        json!([
            {"position": 1, "baseUrl": host_b("/v1")},
            {"position": 2, "baseUrl": host_a("/v1")},
        ]),
    )
    .await;
    assert_eq!(status, 409, "{text}");
    check(&a).await;
    assert!(!keys_seen(&seen_b).contains(&KEY_A.to_string()));
    assert!(!keys_seen(&seen_a).contains(&KEY_A2.to_string()));

    // -- 4. same origin, new path, parked: the key is kept -------------------
    seen_a.lock().unwrap().clear();
    let (status, text) = put_chain(
        &b,
        json!([
            {"position": 1, "baseUrl": host_a("/v2")},
            {"position": 2, "baseUrl": host_b("/v1"), "enabled": false},
        ]),
    )
    .await;
    assert_eq!(status, 200, "same-origin path change keeps the key: {text}");
    check(&b).await;
    assert_eq!(
        seen_a.lock().unwrap().clone(),
        vec![("/v2/models".to_string(), KEY_A.to_string())],
        "the kept key went to the same origin's new path"
    );

    // -- 5. moving origin WITH a fresh key is fine, and audited --------------
    seen_b.lock().unwrap().clear();
    let (status, text) = put_chain(
        &b,
        json!([
            {"position": 1, "baseUrl": host_b("/mine/v1"), "bearer": KEY_B},
            {"position": 2, "baseUrl": host_b("/v1"), "enabled": false},
        ]),
    )
    .await;
    assert_eq!(status, 200, "{text}");
    check(&b).await;
    assert_eq!(keys_seen(&seen_b), vec![KEY_B.to_string()]);

    let audits: Vec<Value> = sqlx::query(
        "SELECT detail FROM audit_log WHERE action = 'provider_link_chain.updated' \
            AND workspace_id = $1 ORDER BY created_at",
    )
    .bind(operator_b.workspace)
    .fetch_all(&su)
    .await
    .unwrap()
    .into_iter()
    .map(|row| row.get::<Value, _>(0))
    .collect();
    assert_eq!(
        audits.len(),
        2,
        "refused PUTs write no audit row: {audits:?}"
    );
    assert_eq!(audits[0]["origin_changed"], json!([]), "{audits:?}");
    assert_eq!(
        audits[1]["origin_changed"],
        json!([{"position": 1, "from": host_a("/v2"), "to": host_b("/mine/v1")}]),
        "{audits:?}"
    );
    let leaked: i64 = sqlx::query(
        "SELECT count(*)::bigint FROM audit_log \
          WHERE detail::text LIKE $1 OR detail::text LIKE $2 OR detail::text LIKE $3",
    )
    .bind(format!("%{KEY_A}%"))
    .bind(format!("%{KEY_A2}%"))
    .bind(format!("%{KEY_B}%"))
    .fetch_one(&su)
    .await
    .unwrap()
    .get::<i64, _>(0);
    assert_eq!(leaked, 0, "a key reached audit_log");
}

#[tokio::test]
#[ignore = "isolated PostgreSQL"]
async fn expiry_from_manual_checks_follows_only_the_same_stored_key() {
    use momo_provider_probe::{
        KeyCredit, ProbeMethod, ProbeOutcome, ProbeReport, ProbeTarget, ProviderProbe,
        EXPIRY_BASE_URL,
    };

    struct Company;
    #[async_trait::async_trait]
    impl ProviderProbe for Company {
        async fn probe(&self, target: &ProbeTarget) -> ProbeReport {
            assert_eq!(target.base_url, EXPIRY_BASE_URL);
            ProbeReport {
                outcome: ProbeOutcome::Ok,
                reason: None,
                method: ProbeMethod::Key,
                http_status: Some(200),
                latency_ms: 1,
                model_count: None,
                model_ids: None,
                model_ids_truncated: false,
                rate_limit: None,
                retry_after_seconds: None,
                credit: Some(KeyCredit {
                    expires_at_ms: Some(946684800123),
                    ..Default::default()
                }),
                account_credit: None,
                account_credit_needs_management_key: false,
            }
        }
    }

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_provider_tables(&su).await;
    let operator = seed(&su, "expiry-op").await;
    let other = seed(&su, "expiry-owner").await;
    let state = AppState::new(
        momo_app_pool().await,
        TEST_JWT_SECRET.into(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(SettingsConfig {
        env_provider: momo_settings::ProviderConfig::default(),
        platform_admin_emails: vec![operator.email.clone()],
        environment: "local".into(),
    })
    .with_provider_probe(Arc::new(Company));
    let base =
        serve_state(common::with_real_worker_sealer(state, Some(TEST_PROVIDER_MASTER_KEY)).await)
            .await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &operator).await;
    let denied = login(&http, &base, &other).await;
    let link = format!("{base}/v1/provider/link");
    let chain = format!("{link}/chain");
    let request = |req: reqwest::RequestBuilder| {
        let req = req.bearer_auth(&token);
        async move {
            let response = req.send().await.unwrap().error_for_status().unwrap();
            let text = response.text().await.unwrap();
            assert!(!text.contains(GOOD) && !text.contains(KEY_A) && !text.contains(BAD));
            assert!(!text.contains("keyExpiryCheckedAt"));
            serde_json::from_str::<Value>(&text).unwrap()
        }
    };
    let primary = |bearer: &str| {
        http.put(&link)
            .json(&json!({"baseUrl":EXPIRY_BASE_URL,"bearer":bearer}))
    };
    let backup = |extra: Value| {
        let mut entry = json!({"baseUrl":EXPIRY_BASE_URL,"position":1});
        entry
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        http.put(&chain).json(&json!({"entries":[entry]}))
    };
    let before = request(primary(GOOD)).await;
    request(backup(json!({"bearer":KEY_A}))).await;
    let initial = request(http.get(&chain)).await;
    let checked = request(http.post(format!("{link}/test"))).await;
    assert_eq!(checked["entries"].as_array().unwrap().len(), 2);
    let head = request(http.get(&link)).await;
    assert_eq!(head["updatedAtMs"], before["updatedAtMs"]);
    assert_eq!(head["keyExpiresAtMs"], 946684800123_i64);
    let seen = request(http.get(&chain)).await;
    for i in 0..2 {
        assert_eq!(seen["entries"][i]["keyExpiresAtMs"], head["keyExpiresAtMs"]);
        assert_eq!(
            seen["entries"][i]["updatedAtMs"],
            initial["entries"][i]["updatedAtMs"]
        );
    }
    for url in [&link, &chain] {
        assert_eq!(
            http.get(url)
                .bearer_auth(&denied)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    let stamp = || {
        sqlx::query_scalar::<_, String>(
            "SELECT key_expiry_checked_at::text FROM provider_link_chain WHERE position=1",
        )
        .fetch_one(&su)
    };
    let previous = stamp().await.unwrap();
    request(backup(json!({"enabled":false}))).await;
    assert_eq!(stamp().await.unwrap(), previous);
    let kept = request(http.get(&chain)).await;
    assert_eq!(kept["entries"][1]["keyExpiresAtMs"], head["keyExpiresAtMs"]);
    request(primary(BAD)).await;
    request(backup(json!({"bearer":GOOD}))).await;
    let fresh = request(http.get(&chain)).await;
    for i in 0..2 {
        assert!(fresh["entries"][i].get("keyExpiresAtMs").is_none());
    }
    let cleared: bool = sqlx::query_scalar(
        "SELECT bool_and(key_expires_at IS NULL AND key_expiry_checked_at IS NULL) FROM
           (SELECT key_expires_at,key_expiry_checked_at FROM provider_link UNION ALL
            SELECT key_expires_at,key_expiry_checked_at FROM provider_link_chain) AS keys",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(cleared);
    reset_provider_tables(&su).await;
}
