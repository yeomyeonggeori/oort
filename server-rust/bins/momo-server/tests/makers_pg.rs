//! ADR-0240 D1 (#8158) — `GET …/agents/makers`: which agents have really come back with a picture. The real router on a
//! `momo_app` (NOBYPASSRLS) pool. How the rows come to be is `hosted_door_pg`'s.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `the_read_is_in_no_narrow_route_table` | agents, developer connections and push tokens have no row for it | a row in one of those tables |
//! | `the_handler_refuses_a_narrow_credential_without_the_middleware` | the second check | `FullPersonSession`, `require_human` |
//! | `nothing_but_the_answer_to_people_reads_the_signal` | no judgement in the source names the table or its reader | a caller anywhere else |
//! | `yes_is_only_what_happened_lately_over_this_connection` | the three words, and every way back to `unknown` | a condition of `drew_lately_in_tx`, `expression_road` |
//! | `only_agents_the_caller_may_call_are_named_and_a_guest_is_refused` | the roster, somebody's own agent, suspended and archived ones, guests, agents, connections | the filters of `makers::list` |
//! | `an_app_icon_has_two_roads_and_the_helper_says_whose_connection_draws` | ADR-0240 D1 for `app_icon` | `helper_in_tx`, `helper_drew_lately_in_tx`, the switch |
//!
//! `#[ignore]` — needs a real Postgres (superuser `DATABASE_URL`):
//! `cargo test -p momo-server --test makers_pg -- --include-ignored --test-threads=1`

#[path = "common/apps_pg.rs"]
mod apps_pg;

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use apps_pg::{
    ensure_schema_and_roles, momo_app_pool, seed_cohosted_agent, seed_generic_agent_bearer,
    seed_human, seed_managed_agent, seed_subscription_agent, seed_workspace, start_server,
    superuser_pool, ServerOptions,
};
use axum::extract::{Path as PathOf, Query, State};
use axum::Extension;
use momo_auth::{Principal, PrincipalKind};
use momo_db::{sqlx, PgPool};
use momo_server::auth::FullPersonSession;
use momo_server::routes::makers::{self, MakersQuery};
use momo_server::AppState;
use serde_json::{json, Value};
use uuid::Uuid;

const PATH: &str = "agents/makers";

async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

struct World {
    http: reqwest::Client,
    base: String,
    /// The same server where app icons are made.
    icons: String,
    su: PgPool,
    ws: Uuid,
    admin: (Uuid, String),
    me: (Uuid, String),
}

async fn world() -> World {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su).await;
    World {
        http: reqwest::Client::new(),
        base: start_server(momo_app_pool().await, ServerOptions::default()).await,
        icons: start_server(
            momo_app_pool().await,
            ServerOptions {
                app_icons: true,
                ..ServerOptions::default()
            },
        )
        .await,
        admin: seed_human(&su, ws, "admin", "admin").await,
        me: seed_human(&su, ws, "member", "me").await,
        su,
        ws,
    }
}

impl World {
    async fn get(&self, who: &str, query: &str) -> (u16, Value) {
        let url = format!("{}/v1/workspaces/{}/{PATH}{query}", self.base, self.ws);
        let response = self
            .http
            .get(url)
            .bearer_auth(who)
            .send()
            .await
            .expect("send");
        let status = response.status().as_u16();
        if status == 200 {
            assert_eq!(response.headers()["cache-control"], "no-store");
        }
        (status, response.json().await.unwrap_or(Value::Null))
    }

    /// What `who` is told about `agent`; `Null` when it is not named.
    async fn told(&self, who: &str, agent: Uuid) -> Value {
        let (status, body) = self.get(who, "?for=expression").await;
        assert_eq!(status, 200, "{body}");
        let rows = body["agents"].as_array().expect("agents");
        for row in rows {
            assert_eq!(row.as_object().map(serde_json::Map::len), Some(2), "{row}");
        }
        rows.iter()
            .find(|row| row["agentMemberId"] == json!(agent))
            .map_or(Value::Null, |row| row["makes"].clone())
    }

    /// The row of `agent` for `for=app_icon`; `Null` when it is not named.
    async fn icon(&self, who: &str, agent: Uuid) -> Value {
        let url = format!(
            "{}/v1/workspaces/{}/{PATH}?for=app_icon",
            self.icons, self.ws
        );
        let body: Value = self
            .http
            .get(url)
            .bearer_auth(who)
            .send()
            .await
            .expect("send")
            .json()
            .await
            .expect("json");
        let rows = body["agents"].as_array().expect("agents");
        rows.iter()
            .find(|row| row["agentMemberId"] == json!(agent))
            .cloned()
            .unwrap_or(Value::Null)
    }

    async fn sql(&self, statement: &str) {
        let done = sqlx::query(statement).execute(&self.su).await;
        done.unwrap_or_else(|error| panic!("{statement}: {error}"));
    }

    /// The row as the worker leaves it: how it ended, and how long ago the request began.
    async fn drew(&self, agent: Uuid, outcome: &str, purpose: &str, ago: &str) {
        self.sql(&format!(
            "INSERT INTO agent_drawing (workspace_id, agent_member_id, purpose, outcome, asked_at) \
             VALUES ('{}', '{agent}', '{purpose}', '{outcome}', now() - interval '{ago}') \
             ON CONFLICT (workspace_id, agent_member_id, purpose) DO UPDATE \
                SET outcome = EXCLUDED.outcome, asked_at = EXCLUDED.asked_at",
            self.ws
        ))
        .await;
    }
}

#[test]
fn the_read_is_in_no_narrow_route_table() {
    let ws = Uuid::from_u128(1);
    let concrete = format!("/v1/workspaces/{ws}/{PATH}");
    let template = format!("/v1/workspaces/{{ws}}/{PATH}");
    for method in ["GET", "POST", "PUT", "PATCH", "DELETE"] {
        assert_eq!(momo_auth::required_agent_scope(method, &concrete), None);
        assert_eq!(
            momo_auth::dev_token::required_dev_scope(method, &template),
            None
        );
        assert!(!momo_auth::push_fetch_route_allowed(method, &concrete, ws));
        assert!(!momo_auth::push_action_route_allowed(method, &concrete, ws));
    }
}

#[tokio::test]
async fn the_handler_refuses_a_narrow_credential_without_the_middleware() {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(200))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("never dials");
    let state = AppState::new(pool, "makers".into(), "ws://127.0.0.1:1".to_string());
    let ws = Uuid::from_u128(1);
    for (kind, full, expected) in [
        (PrincipalKind::Human, false, 403),
        (PrincipalKind::Agent, true, 403),
        (PrincipalKind::WorkHost, true, 403),
        // The pair: a person's own session gets as far as the dead database.
        (PrincipalKind::Human, true, 500),
    ] {
        let principal = Principal {
            kind,
            member_id: Uuid::from_u128(2),
            workspace_id: ws,
            token_id: None,
            scopes: Vec::new(),
        };
        let answer = makers::list(
            State(state.clone()),
            Extension(principal),
            full.then_some(Extension(FullPersonSession)),
            PathOf(ws.to_string()),
            Query(MakersQuery {
                purpose: Some("expression".into()),
            }),
        );
        let status = answer.await.map(|_| ()).expect_err("refused").status;
        assert_eq!(status, expected, "{kind:?}");
    }
}

#[test]
fn nothing_but_the_answer_to_people_reads_the_signal() {
    fn walk(dir: &Path, found: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).expect("a source folder").flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, found);
            } else if path.extension().is_some_and(|kind| kind == "rs") {
                let source = std::fs::read_to_string(&path).expect("a source file");
                if ["agent_drawing", "drew_lately_in_tx"]
                    .iter()
                    .any(|name| source.contains(name))
                {
                    found.push(path);
                }
            }
        }
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut found = Vec::new();
    for part in ["bins", "crates"] {
        for package in std::fs::read_dir(root.join(part))
            .expect("packages")
            .flatten()
        {
            let source = package.path().join("src");
            if source.is_dir() {
                walk(&source, &mut found);
            }
        }
    }
    let mut found: Vec<String> = found
        .iter()
        .map(|path| {
            path.strip_prefix(&root)
                .unwrap()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    found.sort();
    assert_eq!(
        found,
        [
            "bins/momo-server/src/routes/makers.rs",
            "crates/momo-agent/src/drawing.rs"
        ],
        "it guides a choice and decides nothing (ADR-0240 D1)"
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0240 D1)"]
async fn yes_is_only_what_happened_lately_over_this_connection() {
    let _guard = test_lock().await;
    let w = world().await;
    let me = &w.me.1;
    let hermes = seed_cohosted_agent(&w.su, w.ws, w.admin.0, "hermes")
        .await
        .id;
    let runner = seed_managed_agent(&w.su, w.ws, w.admin.0, "runner")
        .await
        .id;
    w.sql("UPDATE agent_provider_pin SET updated_at = now() - interval '40 days'")
        .await;
    assert_eq!(w.told(me, hermes).await, "unknown", "nobody asked yet");
    // A road that does not exist stays closed whatever a row says.
    w.drew(runner, "drew", "expression", "1 hour").await;
    assert_eq!(w.told(me, runner).await, "no");

    w.drew(hermes, "drew", "expression", "1 hour").await;
    assert_eq!(w.told(me, hermes).await, "yes");
    for (outcome, ago, why) in [
        ("no_picture", "1 minute", "the last one failed"),
        ("closed", "1 hour", "the door was shut"),
        ("drew", "31 days", "too long ago"),
    ] {
        w.drew(hermes, outcome, "expression", ago).await;
        assert_eq!(w.told(me, hermes).await, "unknown", "{why}");
    }
    w.drew(hermes, "drew", "expression", "29 days").await;
    assert_eq!(w.told(me, hermes).await, "yes");
    // Another connection, or another model over it: nothing has been seen of it.
    w.sql(&format!(
        "UPDATE agent_provider_pin SET updated_at = now() - interval '1 day' WHERE agent_member_id = '{hermes}'"
    ))
    .await;
    assert_eq!(w.told(me, hermes).await, "unknown");
    // What it did for an icon is no proof for an expression.
    w.sql("DELETE FROM agent_drawing").await;
    w.drew(hermes, "drew", "app_icon", "1 minute").await;
    assert_eq!(w.told(me, hermes).await, "unknown");
    // A row of another workspace is that workspace's.
    let elsewhere = seed_workspace(&w.su).await;
    let (_, stranger) = seed_human(&w.su, elsewhere, "admin", "stranger").await;
    assert_eq!(w.get(&stranger, "?for=expression").await.0, 403);

    for query in ["", "?for=", "?for=app_icon", "?for=EXPRESSION"] {
        assert_eq!(w.get(me, query).await.0, 400, "{query}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0240 D1)"]
async fn only_agents_the_caller_may_call_are_named_and_a_guest_is_refused() {
    let _guard = test_lock().await;
    let w = world().await;
    let hermes = seed_cohosted_agent(&w.su, w.ws, w.admin.0, "hermes")
        .await
        .id;
    let mine = seed_subscription_agent(&w.su, w.ws, w.me.0, "mine", true)
        .await
        .id;
    assert_eq!(w.told(&w.me.1, mine).await, "unknown");
    assert_eq!(
        w.told(&w.admin.1, mine).await,
        Value::Null,
        "somebody else's own"
    );
    let (_, body) = w.get(&w.admin.1, "?for=expression").await;
    assert!(!body.to_string().contains(&mine.to_string()), "{body}");

    let set = |to: &str| format!("UPDATE member SET status = '{to}' WHERE id = '{hermes}'");
    w.sql(&set("suspended")).await;
    assert_eq!(w.told(&w.me.1, hermes).await, Value::Null);
    w.sql(&set("active")).await;
    w.sql(&format!(
        "UPDATE agent SET classification_status = 'classified', classification = 'team', \
                classification_source = 'team_registration', classified_at = now() WHERE member_id = '{hermes}'"
    ))
    .await;
    w.sql(&format!(
        "INSERT INTO team_agent_lifecycle (workspace_id, agent_member_id, state, archived_at, archived_by) \
         VALUES ('{}', '{hermes}', 'archived', now(), '{}')",
        w.ws, w.admin.0
    ))
    .await;
    assert_eq!(w.told(&w.me.1, hermes).await, Value::Null);
    w.sql(&format!(
        "DELETE FROM team_agent_lifecycle WHERE agent_member_id = '{hermes}'"
    ))
    .await;
    assert_eq!(w.told(&w.me.1, hermes).await, "unknown");
    // An agent that acts with its owner's apps, and somebody's own outside connection, answer to that person alone
    // whatever their stored scope says (security review of #8158, Low 1).
    for column in ["connector_owner_human_id", "personal_external_owner_id"] {
        w.sql(&format!(
            "UPDATE agent SET classification_status = 'pending', classification = NULL, classification_source = NULL, \
                    classification_pending_reason = 'missing_evidence', classified_at = NULL, {column} = '{}' WHERE member_id = '{hermes}'",
            w.admin.0
        ))
        .await;
        assert_eq!(w.told(&w.me.1, hermes).await, Value::Null, "{column}");
        assert_eq!(w.told(&w.admin.1, hermes).await, "unknown", "{column}");
        w.sql(&format!(
            "UPDATE agent SET {column} = NULL WHERE member_id = '{hermes}'"
        ))
        .await;
    }
    assert_eq!(w.told(&w.me.1, hermes).await, "unknown");

    let (_, guest) = seed_human(&w.su, w.ws, "guest", "guest").await;
    let bearer = seed_generic_agent_bearer(&w.su, w.ws, hermes).await;
    for who in [&guest, &bearer] {
        let (status, body) = w.get(who, "?for=expression").await;
        assert_eq!(status, 403, "{body}");
        assert!(body.get("agents").is_none());
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0240 D1)"]
async fn an_app_icon_has_two_roads_and_the_helper_says_whose_connection_draws() {
    let _guard = test_lock().await;
    let w = world().await;
    let me = &w.me.1;
    let (ws, admin) = (w.ws, w.admin.0);
    let helper = momo_db::with_tenant_tx(&w.su, ws, move |conn| {
        Box::pin(
            async move { momo_workspace_actions::team_ai::enable_in_tx(conn, ws, admin).await },
        )
    })
    .await
    .expect("the helper");
    let outside = seed_managed_agent(&w.su, ws, admin, "runner").await.id;
    assert_eq!(
        w.icon(me, helper).await["makes"],
        "no",
        "nobody to hand it to"
    );
    let hermes = seed_cohosted_agent(&w.su, ws, admin, "hermes").await.id;
    w.sql("UPDATE agent_provider_pin SET updated_at = now() - interval '40 days'")
        .await;
    assert_eq!(w.icon(me, outside).await["makes"], "no");
    assert_eq!(
        w.icon(me, helper).await,
        json!({"agentMemberId": helper, "makes": "unknown", "viaAgentMemberId": hermes})
    );
    assert_eq!(
        w.icon(me, hermes).await,
        json!({"agentMemberId": hermes, "makes": "unknown"})
    );

    // An expression is no proof; each road's own icon is, and only its own.
    w.drew(hermes, "drew", "expression", "1 hour").await;
    assert_eq!(w.icon(me, hermes).await["makes"], "unknown");
    w.drew(hermes, "drew", "app_icon", "1 hour").await;
    assert_eq!(w.icon(me, hermes).await["makes"], "yes");
    assert_eq!(
        w.icon(me, helper).await["makes"],
        "unknown",
        "it never handed one on"
    );
    w.drew(helper, "drew", "app_icon", "1 hour").await;
    assert_eq!(w.icon(me, helper).await["makes"], "yes");
    w.sql(&format!(
        "UPDATE agent_provider_pin SET updated_at = now() - interval '1 minute' WHERE agent_member_id = '{hermes}'"
    ))
    .await;
    for agent in [helper, hermes] {
        assert_eq!(
            w.icon(me, agent).await["makes"],
            "unknown",
            "another connection"
        );
    }
    // A second Hermes: whom it would go to is a guess. The bag switched off: there is no road.
    let second = seed_cohosted_agent(&w.su, ws, admin, "hermes2").await.id;
    assert_eq!(
        w.icon(me, helper).await,
        json!({"agentMemberId": helper, "makes": "no"})
    );
    w.sql(&format!(
        "DELETE FROM agent_provider_pin WHERE agent_member_id = '{second}'"
    ))
    .await;
    w.sql(&format!(
        "UPDATE workspace SET settings = settings || '{{\"team_ai_roles\": {{\"hermes\": false}}}}' WHERE id = '{ws}'"
    ))
    .await;
    assert_eq!(w.icon(me, helper).await["makes"], "no");
}
